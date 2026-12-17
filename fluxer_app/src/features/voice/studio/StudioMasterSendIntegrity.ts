// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Master-send integrity decisions (renderer, bus 1 only).
 *
 * One pure owner for the questions the PCM bridge used to
 * answer implicitly, and wrongly:
 *
 * - May these samples enter the publish ring at all?
 *   LiveKit wraps a raw MediaStreamTrack in a LocalTrack
 *   whose isMuted starts false and whose async track setup
 *   re-enables the MediaStreamTrack, so
 *   `enabled=false -> publishTrack -> mute()` issued an
 *   AddTrack with muted:false and a live, enabled sender
 *   for the whole publish window. The bridge now pre-mutes
 *   a LocalAudioTrack before publishing, but the ring must
 *   not depend on that alone: Master PCM is DROPPED until
 *   the publication's muted state is confirmed, silence of
 *   the same duration is substituted while muted (the ring
 *   clock and drawn proof keep moving, with zero energy),
 *   and real samples flow only while the send is active
 *   AND the main-stamped mute/PTT/block gate is open.
 *   A mute that fails therefore cannot leak: the gate
 *   closes synchronously, the ring is flushed, and no
 *   further samples are accepted until a later confirmed
 *   mute (silence) or confirmed unmute (active).
 *
 * - Is this frame the next frame of the current stream?
 *   Main stamps every Master frame with the native
 *   engine's per-bus sequence, the engine generation and
 *   a main-owned gate epoch (bumped on every effective
 *   mute/PTT/block change). Unstamped, stale-epoch,
 *   duplicate and out-of-order frames are dropped and
 *   counted; sequence gaps and generation/epoch changes
 *   are counted, and a generation or epoch change asks
 *   the worklet to flush its ring so pre-mute / previous-
 *   engine audio cannot play out as a tail.
 *
 * - Is the Master AudioContext still a usable clock?
 *   A context that closed, was interrupted, stayed
 *   suspended after having run, or reports 'running'
 *   with a frozen currentTime renders nothing while
 *   DTX-off packets keep flowing. That is a regeneration
 *   verdict, not a resume retry forever. A context that
 *   never ran (autoplay policy) is NOT regenerated: a
 *   fresh context starts in the same state, so gesture/
 *   timer resume owns it. A wrong sample rate is explicit
 *   no-send after one regeneration attempt: 48 kHz PCM is
 *   never rendered at the wrong pitch, and the worklet's
 *   +-500 ppm clock servo is not a 44.1/48 kHz converter.
 */

export interface StudioMasterPcmStamp {
	/** Native engine per-bus sequence (u32, wraps). */
	readonly seq?: number;
	/** Main-owned engine generation; seq restarts per process. */
	readonly engineGeneration?: number;
	/** Main-owned gate epoch: bumped on every effective
	 * mute/PTT/block tuple change. */
	readonly gateEpoch?: number;
	/** Effective Master gate at main forward time. */
	readonly gateOpen?: boolean;
}

export type StudioMasterFeedPhase = 'closed' | 'muted' | 'active';
export type StudioMasterFeedAction = 'drop' | 'silence' | 'feed';

export interface StudioMasterFeedDecision {
	readonly action: StudioMasterFeedAction;
	/** Flush the worklet ring under this gate epoch BEFORE
	 * applying the action, or null. */
	readonly flushGateEpoch: number | null;
	/** False for unstamped/stale/duplicate frames: they must
	 * not refresh PCM freshness or content proof either.
	 * A valid frame dropped by a closed feed still proves
	 * the engine path (the publish gate needs it). */
	readonly valid: boolean;
}

export interface StudioMasterFeedCounters {
	readonly phase: StudioMasterFeedPhase;
	/** Frames dropped because no confirmed muted/active
	 * publication owned the ring (pre-mute window, mute
	 * failure, flip/restart). This is the A-1 evidence:
	 * publish-window PCM lands here, never in the ring. */
	readonly droppedClosedFrames: number;
	/** Frames whose samples were replaced by same-duration
	 * silence (muted publication or closed gate). */
	readonly silenceSubstitutedFrames: number;
	readonly gateClosedSilenceFrames: number;
	readonly fedFrames: number;
	readonly unstampedFrames: number;
	readonly staleEpochFrames: number;
	readonly duplicateOrOutOfOrderFrames: number;
	/** Missing sequence numbers observed (engine -> main ->
	 * renderer loss), never fabricated across generations. */
	readonly seqGapFrames: number;
	readonly generationChanges: number;
	readonly gateEpochChanges: number;
	readonly flushRequests: number;
	readonly engineGeneration: number | null;
	readonly gateEpoch: number | null;
	readonly lastSeq: number | null;
}

function isStampInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export class StudioMasterFeedGate {
	private phaseValue: StudioMasterFeedPhase = 'closed';
	private engineGeneration: number | null = null;
	private gateEpoch: number | null = null;
	private lastSeq: number | null = null;
	private droppedClosedFrames = 0;
	private silenceSubstitutedFrames = 0;
	private gateClosedSilenceFrames = 0;
	private fedFrames = 0;
	private unstampedFrames = 0;
	private staleEpochFrames = 0;
	private duplicateOrOutOfOrderFrames = 0;
	private seqGapFrames = 0;
	private generationChanges = 0;
	private gateEpochChanges = 0;
	private flushRequests = 0;

	public get phase(): StudioMasterFeedPhase {
		return this.phaseValue;
	}

	/** No confirmed publication state owns the ring: drop
	 * everything. Callers flush the worklet alongside. */
	public close(): void {
		this.phaseValue = 'closed';
	}

	/** Publication verified muted + track disabled: the ring
	 * may carry silence, never samples. */
	public noteMutedConfirmed(): void {
		this.phaseValue = 'muted';
	}

	/** Unmute verified for the current activation: real
	 * samples may flow while the stamped gate is open. */
	public noteActive(): void {
		this.phaseValue = 'active';
	}

	public currentGateEpoch(): number | null {
		return this.gateEpoch;
	}

	public decide(stamp: StudioMasterPcmStamp): StudioMasterFeedDecision {
		const {seq, engineGeneration, gateEpoch, gateOpen} = stamp;
		if (
			!isStampInt(seq) ||
			seq > 0xffffffff ||
			!isStampInt(engineGeneration) ||
			!isStampInt(gateEpoch) ||
			typeof gateOpen !== 'boolean'
		) {
			// Same-build main stamps every Master frame; an
			// unstamped frame cannot prove which engine, gate
			// or position it belongs to, so it never sounds.
			this.unstampedFrames += 1;
			return {action: 'drop', flushGateEpoch: null, valid: false};
		}
		let flushGateEpoch: number | null = null;
		if (this.engineGeneration != null && engineGeneration !== this.engineGeneration) {
			// New engine process: seq restarted and the ring
			// may hold the previous process's tail.
			this.generationChanges += 1;
			this.lastSeq = null;
			flushGateEpoch = gateEpoch;
		}
		this.engineGeneration = engineGeneration;
		if (this.gateEpoch != null && gateEpoch < this.gateEpoch) {
			this.staleEpochFrames += 1;
			return {action: 'drop', flushGateEpoch: null, valid: false};
		}
		if (this.gateEpoch != null && gateEpoch !== this.gateEpoch) {
			// Mute/PTT/block transition: the standing ring is
			// pre-transition audio (the audible tail after a
			// mute, or stale silence delaying an onset).
			this.gateEpochChanges += 1;
			flushGateEpoch = gateEpoch;
		}
		this.gateEpoch = gateEpoch;
		if (flushGateEpoch != null) this.flushRequests += 1;
		if (this.lastSeq != null) {
			// Signed u32 difference, same rule as main.
			const diff = ((seq - this.lastSeq + 0x80000000) >>> 0) - 0x80000000;
			if (diff <= 0) {
				this.duplicateOrOutOfOrderFrames += 1;
				return {action: 'drop', flushGateEpoch, valid: false};
			}
			if (diff > 1) this.seqGapFrames += diff - 1;
		}
		this.lastSeq = seq;
		if (this.phaseValue === 'closed') {
			this.droppedClosedFrames += 1;
			return {action: 'drop', flushGateEpoch, valid: true};
		}
		if (this.phaseValue === 'muted' || !gateOpen) {
			this.silenceSubstitutedFrames += 1;
			if (this.phaseValue === 'active' && !gateOpen) this.gateClosedSilenceFrames += 1;
			return {action: 'silence', flushGateEpoch, valid: true};
		}
		this.fedFrames += 1;
		return {action: 'feed', flushGateEpoch, valid: true};
	}

	public counters(): StudioMasterFeedCounters {
		return {
			phase: this.phaseValue,
			droppedClosedFrames: this.droppedClosedFrames,
			silenceSubstitutedFrames: this.silenceSubstitutedFrames,
			gateClosedSilenceFrames: this.gateClosedSilenceFrames,
			fedFrames: this.fedFrames,
			unstampedFrames: this.unstampedFrames,
			staleEpochFrames: this.staleEpochFrames,
			duplicateOrOutOfOrderFrames: this.duplicateOrOutOfOrderFrames,
			seqGapFrames: this.seqGapFrames,
			generationChanges: this.generationChanges,
			gateEpochChanges: this.gateEpochChanges,
			flushRequests: this.flushRequests,
			engineGeneration: this.engineGeneration,
			gateEpoch: this.gateEpoch,
			lastSeq: this.lastSeq,
		};
	}
}

/** A running context whose render clock has not advanced
 * for this long is dead, not slow (the health check runs
 * every 250 ms; a live clock advances every quantum). */
export const STUDIO_MASTER_CONTEXT_CLOCK_STALL_MS = 1_000;
/** A context that ran, then suspended/interrupted, gets
 * this long to resume before it is regenerated. */
export const STUDIO_MASTER_CONTEXT_RESUME_GRACE_MS = 1_500;
/** Minimum spacing between context regenerations. */
export const STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS = 5_000;

export type StudioMasterContextHealth =
	| 'ok'
	| 'resume'
	| 'regenerate-closed'
	| 'regenerate-interrupted'
	| 'regenerate-suspended'
	| 'regenerate-clock-stalled'
	| 'regenerate-rate'
	| 'no-send-rate';

/**
 * Pure Master AudioContext health verdict. Recovery choice,
 * recorded here: regenerate the dedicated Master context +
 * worklet track and republish muted (activation re-proves),
 * rather than a MediaStreamTrackGenerator/Insertable-Streams
 * rewrite of the proven worklet path. The share bus keeps
 * its own context, so Master recovery never drops it.
 */
export function evaluateStudioMasterContextHealth(input: {
	readonly state: string;
	readonly sampleRate: number;
	readonly requiredSampleRate: number;
	/** This context instance has been observed running. */
	readonly everRan: boolean;
	/** How long the current non-running state has persisted. */
	readonly nonRunningForMs: number;
	/** How long currentTime has not advanced while running. */
	readonly clockStalledForMs: number;
	/** Regenerations already attempted for sample rate. */
	readonly rateRegenerations: number;
}): StudioMasterContextHealth {
	if (input.state === 'closed') return 'regenerate-closed';
	if (input.sampleRate !== input.requiredSampleRate) {
		// One fresh context may land on a 48 kHz clock; a
		// second wrong rate is the machine's answer, and
		// wrong-pitch audio is worse than explicit no-send.
		return input.rateRegenerations < 1 ? 'regenerate-rate' : 'no-send-rate';
	}
	if (input.state === 'interrupted') {
		return input.nonRunningForMs >= STUDIO_MASTER_CONTEXT_RESUME_GRACE_MS
			? 'regenerate-interrupted'
			: 'resume';
	}
	if (input.state !== 'running') {
		// Suspended. Never-ran = autoplay policy (gesture
		// resume owns it); ran-then-suspended past the grace
		// = device loss / OS interruption that resume()
		// is not healing.
		return input.everRan && input.nonRunningForMs >= STUDIO_MASTER_CONTEXT_RESUME_GRACE_MS
			? 'regenerate-suspended'
			: 'resume';
	}
	if (input.clockStalledForMs >= STUDIO_MASTER_CONTEXT_CLOCK_STALL_MS) {
		return 'regenerate-clock-stalled';
	}
	return 'ok';
}
