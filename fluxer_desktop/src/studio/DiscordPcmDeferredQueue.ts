// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord send-tap deferral (main, Fluxer priority).
 *
 * Within one engine PCM chunk, bus 1/2 forward to the renderer
 * synchronously while the Discord tap queues here and flushes
 * one microtask later, so Fluxer frames from a chunk are always
 * handed over before Discord frames from the same chunk —
 * whatever order the parser saw them in. Master is not
 * duplicated: the tap is the same engine master stage, only the
 * displayed Discord send gain applies in the handler.
 *
 * Semantics kept from the inline StudioIpc queue this replaced:
 * order preserved, the cap drops the incoming frame (counted,
 * never the queued oldest), one flush per microtask, frames
 * queued during a flush schedule the next microtask, and one
 * throwing frame never loses the rest of the spliced queue or
 * escapes the microtask uncaught. The exception reporter is
 * isolated too: a throwing logger must not undo that guarantee.
 */

export const DISCORD_PCM_DEFERRED_CAP_FRAMES = 1000;

export interface DiscordPcmDeferredCounters {
	readonly deferredFrames: number;
	readonly flushes: number;
	readonly droppedCapFrames: number;
	readonly exceptions: number;
}

export interface DiscordPcmDeferredQueueOptions {
	readonly capFrames?: number;
	/** Injectable for behavior tests; production is queueMicrotask. */
	readonly schedule?: (run: () => void) => void;
	readonly onException?: (error: unknown) => void;
}

export class DiscordPcmDeferredQueue {
	private readonly queue: Array<() => void> = [];
	private scheduled = false;
	private deferredFrames = 0;
	private flushes = 0;
	private droppedCapFrames = 0;
	private exceptions = 0;
	private readonly capFrames: number;
	private readonly schedule: (run: () => void) => void;
	private readonly onException: ((error: unknown) => void) | null;

	constructor(options: DiscordPcmDeferredQueueOptions = {}) {
		this.capFrames = Math.max(
			1,
			Math.floor(options.capFrames ?? DISCORD_PCM_DEFERRED_CAP_FRAMES),
		);
		this.schedule = options.schedule ?? queueMicrotask;
		this.onException = options.onException ?? null;
	}

	/** Queue one frame; false = cap reached, incoming dropped. */
	public defer(frame: () => void): boolean {
		if (this.queue.length >= this.capFrames) {
			this.droppedCapFrames += 1;
			return false;
		}
		this.queue.push(frame);
		this.deferredFrames += 1;
		if (this.scheduled) return true;
		this.scheduled = true;
		this.schedule(() => this.flush());
		return true;
	}

	private flush(): void {
		// Un-schedule before running frames: a frame that queues
		// more Discord PCM schedules the next microtask instead
		// of waiting for an unrelated arrival.
		this.scheduled = false;
		this.flushes += 1;
		for (const run of this.queue.splice(0)) {
			try {
				run();
			} catch (error) {
				this.exceptions += 1;
				try {
					this.onException?.(error);
				} catch {
					// Reporting must not lose the remaining frames.
				}
			}
		}
	}

	public counters(): DiscordPcmDeferredCounters {
		return {
			deferredFrames: this.deferredFrames,
			flushes: this.flushes,
			droppedCapFrames: this.droppedCapFrames,
			exceptions: this.exceptions,
		};
	}
}

/** State and effects the deferred Discord frame handler needs;
 * StudioIpc owns the state, this module owns the decision, so
 * the flush-time rechecks are behavior-testable. */
export interface DiscordPcmFrameDeps {
	/** Send gate AND activity, evaluated per frame at flush time
	 * (never captured at queue time): sending may have ended
	 * while the frame waited out its microtask. */
	readonly isSending: () => boolean;
	/** Flush the queued share-containing backlog + clear its flag. */
	readonly flushQueuedShareBacklog: () => void;
	/** Flush the adapter's share-containing send backlog. */
	readonly flushShareBacklog: () => void;
	readonly lastContainedShare: () => boolean;
	readonly setLastContainedShare: (containsShare: boolean) => void;
	/** Queue to the adapter (send gain applied by the owner);
	 * false = adapter rejected, nothing queued. */
	readonly push: (samples: Float32Array, containsShare: boolean) => boolean;
	readonly noteDroppedNotSending: () => void;
}

/**
 * One engine Discord tap frame: Master-only, or Master +
 * designated-output direct share (proof-gated in StudioEngine by
 * episode stamp). Screen-share direct audio is never added.
 */
export function handleDeferredDiscordPcmFrame(
	samples: Float32Array,
	containsShare: boolean,
	deps: DiscordPcmFrameDeps,
): void {
	if (!deps.isSending()) {
		// Sending already ended (gate closed / activity off) but
		// a frame still arrived: the queued share-containing
		// backlog must not survive into the next send episode,
		// and the flag must not stay set to charge its Master
		// backlog to the share counter.
		deps.flushQueuedShareBacklog();
		deps.noteDroppedNotSending();
		return;
	}
	if (!containsShare && deps.lastContainedShare()) {
		// Share left the Discord mix (proof flip): discard the
		// queued share-containing backlog instead of letting it
		// play out, then queue Master-only.
		deps.flushShareBacklog();
	}
	const accepted = deps.push(samples, containsShare);
	// Only a queued frame moves the flag: a frame the adapter
	// rejected (not sending / not ready) queued nothing, and
	// flagging it would charge the next episode's Master
	// backlog to the share counter.
	if (accepted) deps.setLastContainedShare(containsShare);
}
