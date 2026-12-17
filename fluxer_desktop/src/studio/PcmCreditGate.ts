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

export const PCM_CREDIT_FRAMES = 8;
export const PCM_CREDIT_QUEUE_FRAMES = 4;
export const PCM_CREDIT_EXPIRY_MS = 250;

export class PcmCreditGate<T> {
	private readonly creditFrames: number;
	private readonly queueFrames: number;
	private readonly creditExpiryMs: number;
	private readonly lanes = new Map<string, GateLane<T>>();
	private offeredFrames = 0;
	private sentFrames = 0;
	private queuedFrames = 0;
	private droppedOldestFrames = 0;
	private ackedFrames = 0;
	private overAckFrames = 0;
	private creditResets = 0;
	private expiredInFlightFrames = 0;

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

	/** Send queued frames while credit allows; returns them in order. */
	private flush(lane: GateLane<T>, nowMs: number): Array<T> {
		const send: Array<T> = [];
		while (lane.inFlight < this.creditFrames && lane.queue.length > 0) {
			const next = lane.queue.shift() as T;
			if (lane.inFlight === 0) lane.lastProgressMs = nowMs;
			lane.inFlight += 1;
			this.sentFrames += 1;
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
		this.offeredFrames += 1;
		const lane = this.lane(targetId, bus);
		const send: Array<T> = [];
		if (lane.inFlight > 0 && nowMs - lane.lastProgressMs > this.creditExpiryMs) {
			// Lease expired: acks stopped (reload/wedge). Reset
			// credit and flush the newest queued frames first so
			// recovery delivers fresh audio, not a deadlock.
			this.creditResets += 1;
			this.expiredInFlightFrames += lane.inFlight;
			lane.inFlight = 0;
			lane.lastProgressMs = nowMs;
			send.push(...this.flush(lane, nowMs));
		}
		if (lane.inFlight < this.creditFrames && lane.queue.length === 0) {
			if (lane.inFlight === 0) lane.lastProgressMs = nowMs;
			lane.inFlight += 1;
			this.sentFrames += 1;
			send.push(payload);
			return send;
		}
		lane.queue.push(payload);
		this.queuedFrames += 1;
		while (lane.queue.length > this.queueFrames) {
			lane.queue.shift();
			this.droppedOldestFrames += 1;
		}
		// Credit may have freed via the reset flush above while
		// the queue was non-empty; drain in order.
		send.push(...this.flush(lane, nowMs));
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
			// it is over-ack evidence, not a silent no-op.
			this.overAckFrames += Math.floor(count);
			return [];
		}
		const applied = Math.min(Math.floor(count), lane.inFlight);
		this.overAckFrames += Math.floor(count) - applied;
		// An ack that releases nothing (fractional count, or
		// nothing in flight) is not progress: stamping it let
		// repeated bogus acks hold the credit lease open
		// forever, so a wedged renderer never reset.
		if (applied === 0) return [];
		this.ackedFrames += applied;
		lane.inFlight -= applied;
		lane.lastProgressMs = nowMs;
		return this.flush(lane, nowMs);
	}

	/** Window gone: drop its lanes (queued frames counted dropped). */
	forget(targetId: number): void {
		for (const [key, lane] of [...this.lanes]) {
			if (key.startsWith(`${targetId}:`)) {
				this.droppedOldestFrames += lane.queue.length;
				this.lanes.delete(key);
			}
		}
	}

	snapshot(): PcmCreditGateCounters {
		let inFlightNow = 0;
		let queuedNow = 0;
		for (const lane of this.lanes.values()) {
			inFlightNow += lane.inFlight;
			queuedNow += lane.queue.length;
		}
		return {
			offeredFrames: this.offeredFrames,
			sentFrames: this.sentFrames,
			queuedFrames: this.queuedFrames,
			droppedOldestFrames: this.droppedOldestFrames,
			ackedFrames: this.ackedFrames,
			overAckFrames: this.overAckFrames,
			creditResets: this.creditResets,
			expiredInFlightFrames: this.expiredInFlightFrames,
			inFlightNow,
			queuedNow,
		};
	}
}
