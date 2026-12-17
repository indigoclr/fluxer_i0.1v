// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	STUDIO_STDIN_EDITOR_CAP,
	type StudioEngineStdinCounters,
} from '@fluxer/desktop_ipc/src/StudioEngineStdinContract';

export {STUDIO_STDIN_EDITOR_CAP, type StudioEngineStdinCounters};

/**
 * Backpressure owner for the native studio engine's stdin.
 *
 * `child.stdin.write()` returning false was ignored, so Node's
 * stream buffer was an unbounded queue: an engine that stops
 * reading stdin (wedged stdin thread, a plug-in deadlock
 * holding the shared lock the configure handler needs) while
 * the user drags a fader accumulated one full configure JSON
 * per drag tick in Electron main — a profile can carry up to
 * 16 MiB of plug-in state, so minutes of drag were gigabytes,
 * and on recovery the engine had to parse every stale
 * configure before the mute that followed them.
 *
 * Command semantics (judged against the Rust stdin loop, not
 * assumed):
 * - `configure` / `activity` / `editor-always-on-top` are
 *   wholesale state snapshots: the engine replaces the whole
 *   config / activity, gate proof only ever accepts an ack at
 *   or past the newest gateSeq, and configureSequence is
 *   monotonic with skipped values legal. While blocked, only
 *   the latest of each is kept; superseded snapshots are
 *   counted, never delivered late.
 * - `open-editor` / `close-editor` are per-slot final intent:
 *   the engine queues them and judges slot identity against
 *   the NEWEST config at editor time (a configure sent after
 *   an open already wins that race today), and a close cancels
 *   a still-pending open. While blocked, the latest command
 *   per slot is kept, in final-intent order, bounded to
 *   {@link STUDIO_STDIN_EDITOR_CAP} distinct slots (the
 *   displayed surface is at most 3 chains x 16 inserts);
 *   a new slot past the cap is rejected and counted, and the
 *   caller's pending-editor deadline faults it by name
 *   instead of it vanishing silently.
 * - `ping` is one outstanding liveness probe, latest only.
 * - `shutdown` is terminal: pending state for a dying process
 *   is discarded (counted) and the one small line is written
 *   immediately behind whatever Node already accepted, so a
 *   wedged pipe cannot also swallow the shutdown behind a
 *   queue that only a drain would flush. The owner's kill
 *   timer still bounds a process that never reads it. Offers
 *   after shutdown are rejected and counted.
 *
 * Flush order on drain is configure -> activity -> editors ->
 * always-on-top -> ping: the spawn/open invariant (config and
 * gate land before any editor is judged) holds for the queued
 * tail exactly as it does on the unblocked path, and an
 * always-on-top toggle lands after the editors it applies to.
 *
 * Bound: at most one line in Node's buffer past the high-water
 * mark (the write that returned false, plus a possible
 * shutdown line), one pending configure, one activity, one
 * always-on-top, one ping, and the editor cap — independent
 * of how long the engine stops reading or how fast the user
 * drags.
 *
 * Generation safety: the writer is attached per child process
 * and detached on exit. Pending commands die with their
 * generation (counted); they are never replayed into the next
 * process, whose owner re-sends the latest profile/activity
 * and pending editor opens from its own state with dedupe
 * reset. Counters are cumulative across generations, like
 * every other main-owned hop counter.
 */

export type StudioEngineStdinKind =
	| 'configure'
	| 'activity'
	| 'editor'
	| 'editor-always-on-top'
	| 'ping'
	| 'shutdown';

/** One write attempt into the child's stdin. `backpressured`
 * means Node ACCEPTED the line into its buffer and asked us
 * to wait for 'drain' — it is delivered, not lost. */
export type StudioEngineStdinWriteResult = 'written' | 'backpressured' | 'failed';

export interface StudioEngineStdinSink {
	readonly write: (line: string) => StudioEngineStdinWriteResult;
}

// Counter shape and editor cap live in the shared wire contract
// (StudioEngineStdinContract): snapshot() is typed by it, so a
// renamed/dropped counter fails compilation here instead of
// silently vanishing from the settings diagnostics, and the
// renderer parser bounds pending by the same cap.

export class StudioEngineStdinWriter {
	private sink: StudioEngineStdinSink | null = null;
	private blocked = false;
	private terminal = false;
	private pendingConfigure: string | null = null;
	private pendingActivity: string | null = null;
	private pendingAlwaysOnTop: string | null = null;
	private pendingPing: string | null = null;
	/** Latest editor command per slot, final-intent order. */
	private readonly pendingEditors = new Map<string, string>();
	private linesWritten = 0;
	private backpressureEvents = 0;
	private drainRecoveries = 0;
	private configureCoalesced = 0;
	private activityCoalesced = 0;
	private editorCoalesced = 0;
	private alwaysOnTopCoalesced = 0;
	private pingCoalesced = 0;
	private editorOverflowRejected = 0;
	private pendingDiscardedOnShutdown = 0;
	private pendingDiscardedOnGenerationEnd = 0;
	private rejectedAfterShutdown = 0;
	private rejectedWithoutEngine = 0;
	private writeFailures = 0;

	/** Bind to a fresh child process. Anything still pending
	 * belongs to the previous generation and is discarded,
	 * never replayed into the new process. */
	attach(sink: StudioEngineStdinSink): void {
		this.pendingDiscardedOnGenerationEnd += this.pendingCount();
		this.clearPending();
		this.sink = sink;
		this.blocked = false;
		this.terminal = false;
	}

	/** The child exited: its pending tail dies with it. */
	detach(): void {
		this.pendingDiscardedOnGenerationEnd += this.pendingCount();
		this.clearPending();
		this.sink = null;
		this.blocked = false;
		this.terminal = false;
	}

	/**
	 * Offer one serialized command (no trailing newline).
	 * Returns true when the command was written or is held as
	 * the latest pending intent — the caller may record its
	 * dedupe state — and false only when it was rejected
	 * (no engine, after shutdown, editor cap, shutdown write
	 * failure), so a retry is never deduped away.
	 */
	offer(kind: StudioEngineStdinKind, json: string, editorSlotId?: string): boolean {
		if (this.sink == null) {
			this.rejectedWithoutEngine += 1;
			return false;
		}
		if (this.terminal) {
			this.rejectedAfterShutdown += 1;
			return false;
		}
		if (kind === 'shutdown') {
			this.pendingDiscardedOnShutdown += this.pendingCount();
			this.clearPending();
			this.terminal = true;
			// Bypass the queue even while blocked: one small
			// terminal line behind what Node already accepted.
			return this.writeLine(json) !== 'failed';
		}
		if (!this.enqueue(kind, json, editorSlotId)) return false;
		if (!this.blocked) this.flush();
		return true;
	}

	/** Stream drained: resume flushing the coalesced tail. */
	drain(): void {
		if (this.sink == null || !this.blocked) return;
		this.blocked = false;
		this.drainRecoveries += 1;
		this.flush();
	}

	private enqueue(kind: Exclude<StudioEngineStdinKind, 'shutdown'>, json: string, editorSlotId?: string): boolean {
		switch (kind) {
			case 'configure':
				if (this.pendingConfigure != null) this.configureCoalesced += 1;
				this.pendingConfigure = json;
				return true;
			case 'activity':
				if (this.pendingActivity != null) this.activityCoalesced += 1;
				this.pendingActivity = json;
				return true;
			case 'editor-always-on-top':
				if (this.pendingAlwaysOnTop != null) this.alwaysOnTopCoalesced += 1;
				this.pendingAlwaysOnTop = json;
				return true;
			case 'ping':
				if (this.pendingPing != null) this.pingCoalesced += 1;
				this.pendingPing = json;
				return true;
			case 'editor': {
				const slotId = editorSlotId ?? '';
				if (this.pendingEditors.has(slotId)) {
					this.editorCoalesced += 1;
					// Re-insert: order is by final intent, so a
					// close-then-reopen lands where the reopen
					// happened, not where the close did.
					this.pendingEditors.delete(slotId);
				} else if (this.pendingEditors.size >= STUDIO_STDIN_EDITOR_CAP) {
					this.editorOverflowRejected += 1;
					return false;
				}
				this.pendingEditors.set(slotId, json);
				return true;
			}
		}
	}

	/** Next line in flush order, removed only once accepted. */
	private peek(): {readonly take: () => void; readonly json: string} | null {
		if (this.pendingConfigure != null) {
			return {json: this.pendingConfigure, take: () => { this.pendingConfigure = null; }};
		}
		if (this.pendingActivity != null) {
			return {json: this.pendingActivity, take: () => { this.pendingActivity = null; }};
		}
		const editor = this.pendingEditors.entries().next();
		if (!editor.done) {
			const [slotId, json] = editor.value;
			return {json, take: () => { this.pendingEditors.delete(slotId); }};
		}
		if (this.pendingAlwaysOnTop != null) {
			return {json: this.pendingAlwaysOnTop, take: () => { this.pendingAlwaysOnTop = null; }};
		}
		if (this.pendingPing != null) {
			return {json: this.pendingPing, take: () => { this.pendingPing = null; }};
		}
		return null;
	}

	private flush(): void {
		while (!this.blocked && !this.terminal) {
			const next = this.peek();
			if (next == null) return;
			const result = this.writeLine(next.json);
			if (result === 'failed') {
				// Keep the line pending and stay unblocked: a
				// synchronous failure produces no 'drain', so
				// the next offer (or exit/respawn, which resets
				// the owner's dedupe) is the recovery path.
				// Latching blocked here would wedge the tail
				// behind a drain that never comes.
				return;
			}
			next.take();
			// writeLine set blocked on 'backpressured'; the
			// loop condition stops there.
		}
	}

	private writeLine(json: string): StudioEngineStdinWriteResult {
		const result = (this.sink as StudioEngineStdinSink).write(`${json}\n`);
		if (result === 'failed') {
			this.writeFailures += 1;
			return result;
		}
		this.linesWritten += 1;
		if (result === 'backpressured' && !this.blocked) {
			this.blocked = true;
			this.backpressureEvents += 1;
		}
		return result;
	}

	private pendingCount(): number {
		return (
			(this.pendingConfigure != null ? 1 : 0) +
			(this.pendingActivity != null ? 1 : 0) +
			(this.pendingAlwaysOnTop != null ? 1 : 0) +
			(this.pendingPing != null ? 1 : 0) +
			this.pendingEditors.size
		);
	}

	private clearPending(): void {
		this.pendingConfigure = null;
		this.pendingActivity = null;
		this.pendingAlwaysOnTop = null;
		this.pendingPing = null;
		this.pendingEditors.clear();
	}

	snapshot(): StudioEngineStdinCounters {
		let pendingCharsNow =
			(this.pendingConfigure?.length ?? 0) +
			(this.pendingActivity?.length ?? 0) +
			(this.pendingAlwaysOnTop?.length ?? 0) +
			(this.pendingPing?.length ?? 0);
		for (const json of this.pendingEditors.values()) pendingCharsNow += json.length;
		return {
			linesWritten: this.linesWritten,
			backpressureEvents: this.backpressureEvents,
			drainRecoveries: this.drainRecoveries,
			configureCoalesced: this.configureCoalesced,
			activityCoalesced: this.activityCoalesced,
			editorCoalesced: this.editorCoalesced,
			alwaysOnTopCoalesced: this.alwaysOnTopCoalesced,
			pingCoalesced: this.pingCoalesced,
			editorOverflowRejected: this.editorOverflowRejected,
			pendingDiscardedOnShutdown: this.pendingDiscardedOnShutdown,
			pendingDiscardedOnGenerationEnd: this.pendingDiscardedOnGenerationEnd,
			rejectedAfterShutdown: this.rejectedAfterShutdown,
			rejectedWithoutEngine: this.rejectedWithoutEngine,
			writeFailures: this.writeFailures,
			pendingNow: this.pendingCount(),
			pendingCharsNow,
			blockedNow: this.blocked,
		};
	}
}
