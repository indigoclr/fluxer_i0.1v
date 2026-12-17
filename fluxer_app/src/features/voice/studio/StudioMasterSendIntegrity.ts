// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Studio-send integrity decisions (renderer; Master bus 1
 * stamped gate + direct-share bus 2 unstamped gate).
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
	/** Named drop/silence reason (unstamped / stale-epoch /
	 * duplicate-or-out-of-order / feed-closed / gate-closed /
	 * muted), null when fed. Reasons stay separated in
	 * counters and diagnostics, never one opaque invalid. */
	readonly reason: string | null;
	/** Flush must be accepted even under a LOWER epoch
	 * (generation change / epoch re-baseline): the worklet
	 * otherwise ignores the flush and drops every envelope
	 * of the new regime as stale, forever. */
	readonly flushForce: boolean;
}

/** Consecutive same-reason invalid Master frames (5 ms each,
 * ~1 s, with no valid frame between) after which a stale
 * epoch / regressed-but-advancing sequence is recognised as
 * the CURRENT stream regime, not a delayed tail: IPC from
 * main is in order, so a delayed tail is followed by the
 * current epoch/sequence, while a main epoch reset or an
 * engine respawn without a generation bump produces ONLY
 * the new regime. Without this bound the stamp killed the
 * publish path forever (every frame invalid, freshness
 * never refreshed, no publish, no rejoin short of a new
 * bridge). Re-baselining flushes the ring and the stamped
 * gateOpen is still enforced per frame, so no pre-mute tail
 * and no gate-closed sample can sound. Unstamped frames are
 * never re-baselined (fail closed); they latch a named
 * stamp failure instead. */
export const STUDIO_MASTER_STAMP_REBASELINE_FRAMES = 200;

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
	/** gateOpen flips WITHOUT an epoch change (A-4 bypass:
	 * silence substitution alone left the ring tail sounding). */
	readonly gateOpenTransitionsWithoutEpoch: number;
	readonly flushRequests: number;
	readonly engineGeneration: number | null;
	readonly gateEpoch: number | null;
	readonly lastSeq: number | null;
	/** Finite stamp resolution evidence (see
	 * STUDIO_MASTER_STAMP_REBASELINE_FRAMES). */
	readonly epochRebaselines: number;
	readonly seqRebaselines: number;
	/** Frames stamped with a REGRESSED engine generation
	 * (stale child / replay): dropped, never immediately
	 * adopted; a sustained advancing streak re-baselines. */
	readonly generationRegressionFrames: number;
	readonly generationRebaselines: number;
	/** Sustained unstamped stream: explicit named failure
	 * (never fed), cleared by the next valid frame. */
	readonly stampFailureReason: string | null;
	readonly stampFailureEpisodes: number;
	readonly consecutiveInvalidFrames: number;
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
	private gateOpenTransitionsWithoutEpoch = 0;
	private lastGateOpen: boolean | null = null;
	private flushRequests = 0;
	private epochRebaselines = 0;
	private seqRebaselines = 0;
	private generationRegressionFrames = 0;
	private generationRebaselines = 0;
	private stampFailureReason: string | null = null;
	private stampFailureEpisodes = 0;
	private invalidReason: string | null = null;
	private invalidStreak = 0;
	/** Last seq seen inside a duplicate/out-of-order streak:
	 * only a streak whose seq keeps ADVANCING is a restarted
	 * stream; a replayed duplicate never re-baselines. */
	private invalidStreakSeq: number | null = null;

	/** Count one invalid frame; true when this streak reached
	 * the finite-resolution bound. */
	private noteInvalid(reason: string, seq: number | null): boolean {
		if (this.invalidReason !== reason) {
			this.invalidReason = reason;
			this.invalidStreak = 0;
			this.invalidStreakSeq = null;
		}
		if ((reason === 'duplicate-or-out-of-order' || reason === 'generation-regression') && seq != null) {
			const prev = this.invalidStreakSeq;
			const advancing =
				prev == null || ((seq - prev + 0x80000000) >>> 0) - 0x80000000 > 0;
			if (!advancing) this.invalidStreak = 0;
			this.invalidStreakSeq = seq;
		}
		this.invalidStreak += 1;
		return this.invalidStreak >= STUDIO_MASTER_STAMP_REBASELINE_FRAMES;
	}

	private noteValid(): void {
		this.invalidReason = null;
		this.invalidStreak = 0;
		this.invalidStreakSeq = null;
		this.stampFailureReason = null;
	}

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
			if (this.noteInvalid('unstamped', null) && this.stampFailureReason == null) {
				// Sustained unstamped PCM is an explicit named
				// no-send (activation names it), never a silent
				// forever-invalid stream and never fed.
				this.stampFailureReason = 'unstamped';
				this.stampFailureEpisodes += 1;
			}
			return {action: 'drop', flushGateEpoch: null, valid: false, reason: 'unstamped', flushForce: false};
		}
		let flushGateEpoch: number | null = null;
		let flushForce = false;
		if (this.engineGeneration != null && engineGeneration < this.engineGeneration) {
			// Generation REGRESSION is not a respawn: main's
			// generation only grows within its lifetime, so a
			// lower stamp is a stale child/replay tail. Adopting
			// it at once (the old !== check) let old-engine audio
			// flush and sound as the current stream, then the
			// real stream regressed in turn. Drop it; only a
			// sustained advancing streak (main itself restarted
			// and its generation reset) re-baselines, finite
			// like the epoch/seq resolutions.
			this.generationRegressionFrames += 1;
			if (!this.noteInvalid('generation-regression', seq)) {
				return {
					action: 'drop',
					flushGateEpoch: null,
					valid: false,
					reason: 'generation-regression',
					flushForce: false,
				};
			}
			this.generationRebaselines += 1;
			this.engineGeneration = null;
			this.lastSeq = null;
			this.gateEpoch = null;
			flushGateEpoch = gateEpoch;
			flushForce = true;
		}
		if (this.engineGeneration != null && engineGeneration !== this.engineGeneration) {
			// New engine process: seq restarted and the ring
			// may hold the previous process's tail.
			this.generationChanges += 1;
			this.lastSeq = null;
			// A new engine stream re-adopts the epoch main stamps
			// on it: keeping a higher old epoch made every frame
			// of the new process stale forever when main's epoch
			// had reset. The ring flushes and gateOpen is still
			// enforced per frame.
			this.gateEpoch = null;
			flushGateEpoch = gateEpoch;
			flushForce = true;
		}
		this.engineGeneration = engineGeneration;
		if (this.gateEpoch != null && gateEpoch < this.gateEpoch) {
			this.staleEpochFrames += 1;
			if (!this.noteInvalid('stale-epoch', seq)) {
				return {action: 'drop', flushGateEpoch: null, valid: false, reason: 'stale-epoch', flushForce};
			}
			// Finite resolution: a full bound of only-stale
			// frames is the current epoch regime (main reset),
			// not a tail. Flush, adopt it, and judge this frame
			// on its own stamp below.
			this.epochRebaselines += 1;
			this.gateEpoch = null;
			this.lastSeq = null;
			flushGateEpoch = gateEpoch;
			flushForce = true;
		}
		if (this.gateEpoch != null && gateEpoch !== this.gateEpoch) {
			// Mute/PTT/block transition: the standing ring is
			// pre-transition audio (the audible tail after a
			// mute, or stale silence delaying an onset).
			this.gateEpochChanges += 1;
			flushGateEpoch = gateEpoch;
		}
		this.gateEpoch = gateEpoch;
		if (flushGateEpoch == null && this.lastGateOpen != null && gateOpen !== this.lastGateOpen) {
			// A-4: main should bump the epoch on every gate
			// transition, but a same-epoch gateOpen flip must
			// not bypass the flush: muted silence behind a
			// ringed pre-mute tail still sounds the tail, and
			// an onset behind stale silence is delayed.
			this.gateOpenTransitionsWithoutEpoch += 1;
			flushGateEpoch = gateEpoch;
		}
		this.lastGateOpen = gateOpen;
		if (flushGateEpoch != null) this.flushRequests += 1;
		if (this.lastSeq != null) {
			// Signed u32 difference, same rule as main.
			const diff = ((seq - this.lastSeq + 0x80000000) >>> 0) - 0x80000000;
			if (diff <= 0) {
				this.duplicateOrOutOfOrderFrames += 1;
				if (!this.noteInvalid('duplicate-or-out-of-order', seq)) {
					return {
						action: 'drop',
						flushGateEpoch,
						valid: false,
						reason: 'duplicate-or-out-of-order',
						flushForce,
					};
				}
				// Advancing-but-regressed sequence for a full
				// bound: the engine restarted without a
				// generation bump. Flush and re-baseline instead
				// of dropping until seq catches up (potentially
				// hours). A replayed duplicate never gets here.
				this.seqRebaselines += 1;
				this.lastSeq = null;
				if (flushGateEpoch == null) {
					flushGateEpoch = gateEpoch;
					this.flushRequests += 1;
				}
			}
			if (diff > 1) this.seqGapFrames += diff - 1;
		}
		this.lastSeq = seq;
		this.noteValid();
		if (this.phaseValue === 'closed') {
			this.droppedClosedFrames += 1;
			return {action: 'drop', flushGateEpoch, valid: true, reason: 'feed-closed', flushForce};
		}
		if (this.phaseValue === 'muted' || !gateOpen) {
			this.silenceSubstitutedFrames += 1;
			if (this.phaseValue === 'active' && !gateOpen) this.gateClosedSilenceFrames += 1;
			return {
				action: 'silence',
				flushGateEpoch,
				valid: true,
				reason: this.phaseValue === 'active' && !gateOpen ? 'gate-closed' : 'muted',
				flushForce,
			};
		}
		this.fedFrames += 1;
		return {action: 'feed', flushGateEpoch, valid: true, reason: null, flushForce};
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
			gateOpenTransitionsWithoutEpoch: this.gateOpenTransitionsWithoutEpoch,
			flushRequests: this.flushRequests,
			engineGeneration: this.engineGeneration,
			gateEpoch: this.gateEpoch,
			lastSeq: this.lastSeq,
			epochRebaselines: this.epochRebaselines,
			seqRebaselines: this.seqRebaselines,
			generationRegressionFrames: this.generationRegressionFrames,
			generationRebaselines: this.generationRebaselines,
			stampFailureReason: this.stampFailureReason,
			stampFailureEpisodes: this.stampFailureEpisodes,
			consecutiveInvalidFrames: this.invalidStreak,
		};
	}
}

export interface StudioShareFeedCounters {
	readonly phase: StudioMasterFeedPhase;
	/** Frames dropped because no confirmed muted/active
	 * publication owned the ring (publish window, mute
	 * failure, flip/restart, proof-blocked episode).
	 * Publish-window bus-2 PCM lands here, never in the
	 * ring: the bus-2 analogue of the Master A-1 evidence. */
	readonly droppedClosedFrames: number;
	/** Frames whose samples were replaced by same-duration
	 * silence while the publication was verified muted. */
	readonly silenceSubstitutedFrames: number;
	readonly fedFrames: number;
}

/**
 * Direct-share (bus 2) publish-ring feed gate. Bus-2 PCM
 * carries no main stamp (no seq/gate epoch: main already
 * forwards it only under a fresh separation-proof tuple),
 * so this gate owns only the publication-state question
 * the Master gate also answers: samples enter the ring
 * only while the send is verified active, same-duration
 * silence while verified muted, and nothing at all while
 * closed (pre-mute publish window, mute failure, flip,
 * restart, stop). The bridge pre-mutes a LocalAudioTrack
 * before publishing bus 2 exactly like Master; either
 * layer alone is not the guarantee, so a raw-track
 * publish window or a failed mute cannot leak samples
 * that were ringed before the mute landed. Callers flush
 * the worklet ring alongside close().
 */
export class StudioShareFeedGate {
	private phaseValue: StudioMasterFeedPhase = 'closed';
	private droppedClosedFrames = 0;
	private silenceSubstitutedFrames = 0;
	private fedFrames = 0;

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

	/** Unmute verified for the current activation (and, for
	 * the share, the placeholder presented): real samples
	 * may flow. */
	public noteActive(): void {
		this.phaseValue = 'active';
	}

	public decide(): {readonly action: StudioMasterFeedAction; readonly reason: string | null} {
		if (this.phaseValue === 'closed') {
			this.droppedClosedFrames += 1;
			return {action: 'drop', reason: 'feed-closed'};
		}
		if (this.phaseValue === 'muted') {
			this.silenceSubstitutedFrames += 1;
			return {action: 'silence', reason: 'muted'};
		}
		this.fedFrames += 1;
		return {action: 'feed', reason: null};
	}

	public counters(): StudioShareFeedCounters {
		return {
			phase: this.phaseValue,
			droppedClosedFrames: this.droppedClosedFrames,
			silenceSubstitutedFrames: this.silenceSubstitutedFrames,
			fedFrames: this.fedFrames,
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
/** Consecutive regenerations without one healthy ('ok')
 * observation after which regeneration stops: a context that
 * dies immediately every time (device/driver fault) must end
 * in named no-send, not unpublish/republish churn every
 * spacing interval for the whole call. A healthy observation
 * resets the streak, so isolated faults over a long call
 * each still recover. */
export const STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY = 3;

export type StudioMasterContextHealth =
	| 'ok'
	| 'resume'
	| 'regenerate-closed'
	| 'regenerate-interrupted'
	| 'regenerate-suspended'
	| 'regenerate-clock-stalled'
	| 'regenerate-rate'
	| 'no-send-rate'
	| 'no-send-regeneration-exhausted';

/**
 * Pure Master AudioContext health verdict. Recovery choice,
 * recorded here: regenerate the dedicated Master context +
 * worklet track and republish muted (activation re-proves),
 * rather than a MediaStreamTrackGenerator/Insertable-Streams
 * rewrite of the proven worklet path. The share bus keeps
 * its own context, so Master recovery never drops it.
 */
/** A regenerated context counts healthy (resetting the
 * finite regeneration cap) only after its clock has
 * PROVEN sustained advance. Resetting health state at
 * regeneration made the very next check 'ok' (stall 0 by
 * construction), so a context that froze again 1 s later
 * bypassed the 3-regeneration cap forever (A-3). */
export const STUDIO_CONTEXT_HEALTHY_CLOCK_ADVANCE_SEC = 10;
export function studioContextHealthyProven(input: {
	readonly state: string;
	readonly clockAdvanceSec: number;
	readonly clockStalledForMs: number;
}): boolean {
	return (
		input.state === 'running' &&
		Number.isFinite(input.clockAdvanceSec) &&
		input.clockAdvanceSec >= STUDIO_CONTEXT_HEALTHY_CLOCK_ADVANCE_SEC &&
		input.clockStalledForMs < STUDIO_MASTER_CONTEXT_CLOCK_STALL_MS
	);
}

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
	/** Regenerations since the last healthy observation. */
	readonly regenerationsSinceHealthy?: number;
}): StudioMasterContextHealth {
	const verdict = evaluateContextHealthVerdict(input);
	if (
		verdict.startsWith('regenerate-') &&
		verdict !== 'regenerate-rate' &&
		(input.regenerationsSinceHealthy ?? 0) >=
			STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY
	) {
		return 'no-send-regeneration-exhausted';
	}
	return verdict;
}

function evaluateContextHealthVerdict(input: {
	readonly state: string;
	readonly sampleRate: number;
	readonly requiredSampleRate: number;
	readonly everRan: boolean;
	readonly nonRunningForMs: number;
	readonly clockStalledForMs: number;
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
