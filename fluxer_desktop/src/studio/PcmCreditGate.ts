// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Renderer PCM backpressure gate (main, IPC boundary).
 *
 * webContents.send is an unbounded queue: a renderer stall
 * (GC, layout, a 200 ms hiccup) used to accumulate every 5 ms
 * PCM frame in the Electron IPC queue, then burst the whole
 * backlog into the worklet ring on recovery — standing
 * latency debt the ring then had to trim, with no counter
 * naming the stall. Realtime audio must drop stale frames,
 * never deliver them late.
 *
 * Credit protocol: the preload acks each PCM frame after the
 * renderer subscribers consumed it (one ack per IPC message,
 * batched per bus). Main may have at most `creditFrames`
 * unacked frames in flight per (window, bus); beyond that,
 * frames wait in a `queueFrames`-deep drop-oldest queue, so
 * a stall of any length leaves at most credit+queue frames
 * (default 8+4 = 60 ms) of stale audio to deliver on
 * recovery, and the frames dropped are the oldest, counted.
 * Per-bus queues keep a bus-252 flood from evicting Master.
 *
 * Credit lease: if no ack arrives for `creditExpiryMs`
 * (renderer reload, wedged preload), in-flight credit is
 * reset (counted) and the newest queued frames flush, so a
 * lost ack can never deadlock the send into permanent
 * silence; the stale frames already in the IPC queue are
 * bounded by the credit window.
 */

export interface PcmCreditGateOptions {
	/** Max unacked frames in flight per (window, bus). */
	readonly creditFrames?: number;
	/** Drop-oldest queue depth per (window, bus). */
	readonly queueFrames?: number;
	/** No-ack lease before in-flight credit resets. */
	readonly creditExpiryMs?: number;
}

export interface PcmCreditGateCounters {
	readonly offeredFrames: number;
	readonly sentFrames: number;
	readonly queuedFrames: number;
	readonly droppedOldestFrames: number;
	readonly ackedFrames: number;
	readonly overAckFrames: number;
	readonly creditResets: number;
	readonly expiredInFlightFrames: number;
	readonly inFlightNow: number;
	readonly queuedNow: number;
}

interface GateLane<T> {
	inFlight: number;
	queue: Array<T>;
	/** Last ack (or first send of the current credit epoch). */
	lastProgressMs: number;
}

/** D-2: credit evidence per (window, bus). The aggregate alone
 * could not say WHICH bus stalled, dropped oldest, or reset:
 * a bus-252 flood and a dead Master consumer looked identical.
 * Lane counters survive forget() (window gone) so the episode
 * that died is still readable; live=false marks that. */
export interface PcmCreditLaneCounters {
	readonly webContentsId: number;
	readonly bus: number;
	readonly live: boolean;
	readonly offeredFrames: number;
	readonly sentFrames: number;
	readonly queuedFrames: number;
	readonly droppedOldestFrames: number;
	/** Queued frames dropped by forget(), a subset of droppedOldest. */
	readonly droppedWindowGoneFrames: number;
	readonly ackedFrames: number;
	readonly overAckFrames: number;
	readonly creditResets: number;
	readonly expiredInFlightFrames: number;
	readonly inFlightNow: number;
	readonly queuedNow: number;
}

interface LaneTotals {
	webContentsId: number;
	bus: number;
	offeredFrames: number;
	sentFrames: number;
	queuedFrames: number;
	droppedOldestFrames: number;
	droppedWindowGoneFrames: number;
	ackedFrames: number;
	overAckFrames: number;
	creditResets: number;
	expiredInFlightFrames: number;
}

export const PCM_CREDIT_FRAMES = 8;
export const PCM_CREDIT_QUEUE_FRAMES = 4;
export const PCM_CREDIT_EXPIRY_MS = 250;

export class PcmCreditGate<T> {
	private readonly creditFrames: number;
	private readonly queueFrames: number;
	private readonly creditExpiryMs: number;
	private readonly lanes = new Map<string, GateLane<T>>();
	private readonly totals = new Map<string, LaneTotals>();
	/** Totals of archived lanes evicted for the lane cap, so the
	 * aggregate stays cumulative since main start. */
	private readonly retired = {
		offeredFrames: 0, sentFrames: 0, queuedFrames: 0, droppedOldestFrames: 0,
		ackedFrames: 0, overAckFrames: 0, creditResets: 0, expiredInFlightFrames: 0,
	};

	constructor(options: PcmCreditGateOptions = {}) {
		this.creditFrames = Math.max(1, Math.floor(options.creditFrames ?? PCM_CREDIT_FRAMES));
		this.queueFrames = Math.max(0, Math.floor(options.queueFrames ?? PCM_CREDIT_QUEUE_FRAMES));
		this.creditExpiryMs = Math.max(1, options.creditExpiryMs ?? PCM_CREDIT_EXPIRY_MS);
	}

	private lane(targetId: number, bus: number): GateLane<T> {
		const key = `${targetId}:${bus}`;
		let lane = this.lanes.get(key);
		if (lane == null) {
			lane = {inFlight: 0, queue: [], lastProgressMs: 0};
			this.lanes.set(key, lane);
		}
		return lane;
	}

	private totalsFor(targetId: number, bus: number): LaneTotals {
		const key = `${targetId}:${bus}`;
		let totals = this.totals.get(key);
		if (totals == null) {
			// Bound archived lanes: windows are few, but a long
			// session of popouts must not grow diagnostics forever.
			// Only non-live lanes are evicted, oldest first.
			while (this.totals.size >= 48) {
				for (const [oldKey, old] of this.totals) {
					if (!this.lanes.has(oldKey)) {
						this.retired.offeredFrames += old.offeredFrames;
						this.retired.sentFrames += old.sentFrames;
						this.retired.queuedFrames += old.queuedFrames;
						this.retired.droppedOldestFrames += old.droppedOldestFrames;
						this.retired.ackedFrames += old.ackedFrames;
						this.retired.overAckFrames += old.overAckFrames;
						this.retired.creditResets += old.creditResets;
						this.retired.expiredInFlightFrames += old.expiredInFlightFrames;
						this.totals.delete(oldKey);
						break;
					}
				}
				// All archived lanes live: real windows may exceed
				// the cap (bounded by actual destinations), but
				// do not spin.
				if ([...this.totals.keys()].every((key) => this.lanes.has(key))) break;
			}
			totals = {
				webContentsId: targetId,
				bus,
				offeredFrames: 0,
				sentFrames: 0,
				queuedFrames: 0,
				droppedOldestFrames: 0,
				droppedWindowGoneFrames: 0,
				ackedFrames: 0,
				overAckFrames: 0,
				creditResets: 0,
				expiredInFlightFrames: 0,
			};
			this.totals.set(key, totals);
		}
		return totals;
	}

	/** Send queued frames while credit allows; returns them in order. */
	private flush(lane: GateLane<T>, totals: LaneTotals, nowMs: number): Array<T> {
		const send: Array<T> = [];
		while (lane.inFlight < this.creditFrames && lane.queue.length > 0) {
			const next = lane.queue.shift() as T;
			if (lane.inFlight === 0) lane.lastProgressMs = nowMs;
			lane.inFlight += 1;
			totals.sentFrames += 1;
			send.push(next);
		}
		return send;
	}

	/**
	 * Offer one frame. Returns the payloads to send now, in
	 * order (usually [payload], [] while credit is exhausted,
	 * or queued-newest + payload after a credit-lease reset).
	 */
	offer(targetId: number, bus: number, payload: T, nowMs: number): Array<T> {
		const totals = this.totalsFor(targetId, bus);
		totals.offeredFrames += 1;
		const lane = this.lane(targetId, bus);
		const send: Array<T> = [];
		if (lane.inFlight > 0 && nowMs - lane.lastProgressMs > this.creditExpiryMs) {
			// Lease expired: acks stopped (reload/wedge). Reset
			// credit and flush the newest queued frames first so
			// recovery delivers fresh audio, not a deadlock.
			totals.creditResets += 1;
			totals.expiredInFlightFrames += lane.inFlight;
			lane.inFlight = 0;
			lane.lastProgressMs = nowMs;
			send.push(...this.flush(lane, totals, nowMs));
		}
		if (lane.inFlight < this.creditFrames && lane.queue.length === 0) {
			if (lane.inFlight === 0) lane.lastProgressMs = nowMs;
			lane.inFlight += 1;
			totals.sentFrames += 1;
			send.push(payload);
			return send;
		}
		lane.queue.push(payload);
		totals.queuedFrames += 1;
		while (lane.queue.length > this.queueFrames) {
			lane.queue.shift();
			totals.droppedOldestFrames += 1;
		}
		// Credit may have freed via the reset flush above while
		// the queue was non-empty; drain in order.
		send.push(...this.flush(lane, totals, nowMs));
		return send;
	}

	/** Renderer consumed `count` frames: release credit, flush queue. */
	ack(targetId: number, bus: number, count: number, nowMs: number): Array<T> {
		if (!Number.isFinite(count) || count <= 0) return [];
		const lane = this.lanes.get(`${targetId}:${bus}`);
		if (lane == null) {
			// Ack for a lane that never sent or was forgotten
			// (window gone / reload racing the preload): the
			// frames it claims to release do not exist here, so
			// it is over-ack evidence, not a silent no-op. C-4:
			// never CREATE a totals lane for it -- ack spam from
			// ever-new windows accumulated archived lanes the
			// cap could not evict while real lanes were live;
			// unknown-lane over-ack lands in the retired total.
			const known = this.totals.get(`${targetId}:${bus}`);
			if (known != null) known.overAckFrames += Math.floor(count);
			else this.retired.overAckFrames += Math.floor(count);
			return [];
		}
		const totals = this.totalsFor(targetId, bus);
		const applied = Math.min(Math.floor(count), lane.inFlight);
		totals.overAckFrames += Math.floor(count) - applied;
		// An ack that releases nothing (fractional count, or
		// nothing in flight) is not progress: stamping it let
		// repeated bogus acks hold the credit lease open
		// forever, so a wedged renderer never reset.
		if (applied === 0) return [];
		totals.ackedFrames += applied;
		lane.inFlight -= applied;
		lane.lastProgressMs = nowMs;
		return this.flush(lane, totals, nowMs);
	}

	/** Drop one lane, resolving every frame exactly once:
	 * queued frames drop counted, in-flight frames expire
	 * counted (sent = acked + expired + inFlightNow; a
	 * forgotten lane's unacked frames must not stay as
	 * residue indistinguishable from still in flight). */
	private dropLane(key: string, lane: GateLane<T>): void {
		const totals = this.totals.get(key);
		if (totals != null) {
			totals.droppedOldestFrames += lane.queue.length;
			totals.droppedWindowGoneFrames += lane.queue.length;
			totals.expiredInFlightFrames += lane.inFlight;
		}
		this.lanes.delete(key);
	}

	/** C-4: one lane dead (kind-scope lease expiry): drop only
	 * that (window, bus) lane. Leaving it kept stale queued
	 * frames + exhausted credit that flushed as old audio /
	 * stalled the lane when the window later re-claimed, while
	 * the window's other proven buses must keep flowing. */
	forgetLane(targetId: number, bus: number): void {
		const key = `${targetId}:${bus}`;
		const lane = this.lanes.get(key);
		if (lane == null) return;
		this.dropLane(key, lane);
	}

	/** Window gone: drop its lanes (queued frames counted dropped). */
	forget(targetId: number): void {
		for (const [key, lane] of [...this.lanes]) {
			if (key.startsWith(`${targetId}:`)) this.dropLane(key, lane);
		}
	}

	snapshot(): PcmCreditGateCounters {
		const aggregate = {
			...this.retired,
			inFlightNow: 0,
			queuedNow: 0,
		};
		for (const totals of this.totals.values()) {
			aggregate.offeredFrames += totals.offeredFrames;
			aggregate.sentFrames += totals.sentFrames;
			aggregate.queuedFrames += totals.queuedFrames;
			aggregate.droppedOldestFrames += totals.droppedOldestFrames;
			aggregate.ackedFrames += totals.ackedFrames;
			aggregate.overAckFrames += totals.overAckFrames;
			aggregate.creditResets += totals.creditResets;
			aggregate.expiredInFlightFrames += totals.expiredInFlightFrames;
		}
		for (const lane of this.lanes.values()) {
			aggregate.inFlightNow += lane.inFlight;
			aggregate.queuedNow += lane.queue.length;
		}
		return aggregate;
	}

	/** Per-(window, bus) credit evidence, archived lanes included. */
	laneCounters(): Array<PcmCreditLaneCounters> {
		return [...this.totals.entries()]
			.map(([key, totals]) => {
				const lane = this.lanes.get(key);
				return {
					...totals,
					live: lane != null,
					inFlightNow: lane?.inFlight ?? 0,
					queuedNow: lane?.queue.length ?? 0,
				};
			})
			.sort((a, b) => a.bus - b.bus || a.webContentsId - b.webContentsId);
	}
}

/** Buses a claim kind can own (PcmTargetClaim BUS_KINDS):
 * voice decides bus 1/2 and is the bus-252 fallback player,
 * mic-test only bus 1, discord only bus 252. */
export type PcmCreditClaimKind = 'voice' | 'discord' | 'mic-test';
export const PCM_CREDIT_KIND_BUSES: Readonly<
	Record<PcmCreditClaimKind, ReadonlyArray<1 | 2 | 252>>
> = {
	voice: [1, 2, 252],
	'mic-test': [1],
	discord: [252],
};

/**
 * C-4 residual: a kind-scope lease expiry must forget EVERY
 * lane that kind owned, not only the dead bus that tripped
 * the lease. Forgetting only bus 1 left the expired voice
 * window's bus-2 (share) and bus-252 lanes queued with
 * exhausted credit; a later ack from that window flushed the
 * stale queued frames to a window that no longer owned the
 * bus (stale send), and a re-claim inherited the dead lane.
 * A lane is kept only when the same window is still the live
 * destination for that bus under another kind (voice+discord
 * in one window: voice expiry must not kill Discord receive;
 * voice+mic-test: bus 1 stays with the mic test). Returns
 * the buses forgotten, for evidence/tests.
 */
export function forgetKindOwnedCreditLanes<T>(
	gate: PcmCreditGate<T>,
	kind: PcmCreditClaimKind,
	webContentsId: number,
	destinations: Readonly<
		Record<1 | 2 | 252, {readonly webContentsId: number | null}>
	>,
): Array<1 | 2 | 252> {
	const forgotten: Array<1 | 2 | 252> = [];
	for (const bus of PCM_CREDIT_KIND_BUSES[kind]) {
		if (destinations[bus].webContentsId === webContentsId) continue;
		gate.forgetLane(webContentsId, bus);
		forgotten.push(bus);
	}
	return forgotten;
}
