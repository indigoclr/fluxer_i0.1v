// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
	StudioBridgeReconcileCounters,
	StudioGateOpenProofCounters,
	StudioMasterActivationCounters,
	StudioShareDirectState,
	StudioVoiceSendState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import type {StudioBridgePublishCounters} from '@app/features/voice/studio/StudioPcmBridge';
import type {StudioVoiceGateAckState} from '@app/features/voice/engine/StudioVoiceGate';

/**
 * Engine separation-proof state for the designated audio-share
 * output, as carried by engineStatus().suppression (main-owned
 * cumulative counters). Every field is optional because an old
 * engine / a not-yet-reported verdict leaves it absent: absent
 * is 未測定 (unknown), never 0 and never proven.
 * suppressionAgeMs/suppressionStale are main's read-time
 * freshness verdict on the snapshot itself: a stale snapshot's
 * last verdict is old evidence, not current proof, however
 * fresh the proof age frozen inside it looks.
 */
export interface StudioAudioShareProofState {
	readonly audioShareWanted?: boolean;
	readonly audioShareProofShareable?: boolean;
	readonly audioShareProofCode?: string;
	readonly audioShareProofReason?: string;
	readonly audioShareProofEvaluations?: number;
	readonly audioShareProofBlockedEvents?: number;
	readonly audioShareProofResumedEvents?: number;
	readonly audioShareProofAgeMs?: number | null;
	readonly audioShareProofStaleEvents?: number;
	readonly audioShareSpawnAttempts?: number;
	readonly audioShareSpawnFailures?: number;
	readonly audioShareProofGeneration?: number;
	readonly audioShareProofDiscardedEvents?: number;
	/** Main-owned wanted-but-unevaluated continuity: age of
	 * the current episode, episode/expiry counters. Main
	 * observes every accepted engine report, so this age is
	 * already correct when a surface first opens — the
	 * renderer tracker alone started the clock at first
	 * observation and read a long-stuck share as fresh. */
	readonly audioShareNotEvaluatedAgeMs?: number | null;
	readonly audioShareNotEvaluatedEpisodes?: number;
	readonly audioShareNotEvaluatedExpiries?: number;
	/** Main single-owner wanted snapshot identity: seq orders
	 * wanted transitions across surfaces, generation binds it
	 * to the engine generation, state distinguishes measured
	 * idle from unknown (never merged). Absent = legacy tuple. */
	readonly audioShareWantedSeq?: number;
	readonly audioShareWantedGeneration?: number;
	readonly audioShareWantedState?: 'wanted' | 'idle' | 'unknown';
	readonly suppressionIncompleteReportsDiscarded?: number | null;
	readonly engineGeneration?: number;
	readonly suppressionAgeMs?: number | null;
	readonly suppressionStale?: boolean;
	/** Same-output suppression verdict/evidence (screen-share
	 * direct vs additional input / audio share). Absent =
	 * unreported, never proven and never 0. */
	readonly screenShareDirect?: boolean;
	readonly audioShareDirectLive?: boolean;
	readonly audioShareSuppressed?: boolean;
	readonly suppressedSourceIds?: ReadonlyArray<string>;
	readonly suppressedPeakDb?: number | null;
	readonly suppressedEpisodePeakDb?: number | null;
	readonly suppressedRoutes?: number;
	readonly suppressionVerdict?: 'none' | 'structural' | 'signal-proven' | 'unproven';
	readonly suppressionReason?: string;
	readonly suppressionGeneration?: number;
	readonly suppressionReportSeq?: number;
	readonly suppressionStartedEvents?: number;
	readonly suppressionReleasedEvents?: number;
	readonly suppressionUnprovenEvents?: number;
	readonly overlapExcluded?: boolean;
	readonly overlapExcludedStartedEvents?: number;
	readonly overlapExcludedReleasedEvents?: number;
	readonly retiringCaptureCount?: number;
	readonly retiringCaptureReapedEvents?: number;
	readonly retiringCapturePendingMs?: number | null;
	readonly retiringCaptureSource?: string | null;
	readonly retiringNoSendSources?: ReadonlyArray<string>;
	readonly retiringEpisodeEvents?: number;
	readonly retiringExpiryEvents?: number;
	readonly retiringRecoveryEvents?: number;
	readonly retiringDiscardedEvents?: number;
	readonly suppressionStaleReportsDiscarded?: number;
	/** Unproven-stop evidence: share capture actually live /
	 * stop requested but thread not yet joined, proof-loss
	 * stop joins completed, proof episode. Absent = unknown,
	 * never "stopped". */
	readonly audioShareCaptureLive?: boolean;
	readonly audioShareSeparationProven?: boolean | null;
	readonly audioShareCaptureEstablished?: boolean | null;
	readonly audioShareCaptureActivity?: string | null;
	readonly identityRefusals?: number | null;
	readonly identityRefusalNotSelected?: number | null;
	readonly identityRefusalExited?: number | null;
	readonly identityRefusalPidReused?: number | null;
	readonly identityRefusalOwnTree?: number | null;
	readonly identityRefusalUnverified?: number | null;
	readonly identityRefusalNameMismatch?: number | null;
	readonly identityRefusalNameMissing?: number | null;
	readonly identityRefusalOther?: number | null;
	readonly identityRefusalLastKind?: string | null;
	readonly identityRefusalLastErrorCode?: string | null;
	readonly hopPeaks?: Record<string, {
		readonly peakDb: number;
		readonly recentPeakDb: number;
		readonly audibleFrames: number;
		readonly recentAudibleFrames: number;
		readonly frames: number;
		readonly peakBuckets: ReadonlyArray<number>;
	}> | null;
	readonly pcmWriterDroppedBlocks?: number | null;
	readonly audioShareCaptureStopping?: boolean;
	readonly audioShareProofStopEvents?: number;
	readonly audioShareProofEpisode?: number;
	readonly shareDirectPcmDroppedEvents?: number;
	readonly discordSharePcmDroppedEvents?: number;
}

/** The one wanted read on this surface: main's single
 * snapshot state when present, never the transported
 * boolean beside it (main overwrites that boolean from the
 * same snapshot, but a lagging/legacy tuple could carry a
 * disagreeing engine-computed value, and unknown must stay
 * distinct from measured idle). Legacy tuples without the
 * state fall back to their boolean. */
export function studioAudioShareWantedState(
	proof: StudioAudioShareProofState | null | undefined,
): 'wanted' | 'idle' | 'unknown' {
	if (
		proof?.audioShareWantedState === 'wanted' ||
		proof?.audioShareWantedState === 'idle' ||
		proof?.audioShareWantedState === 'unknown'
	) {
		return proof.audioShareWantedState;
	}
	return proof?.audioShareWanted === true
		? 'wanted'
		: proof?.audioShareWanted === false
			? 'idle'
			: 'unknown';
}

/** Engine separation-proof deadline: a Proven verdict is
 * honoured at most this long after its evaluation started
 * (mirrors SHARE_PROOF_MAX_AGE_MS in main / the engine). */
export const STUDIO_SHARE_PROOF_MAX_AGE_MS = 1000;

/** Report freshness window: suppression/proof snapshots arrive
 * on change and at 1 Hz; a report older than this is stale
 * evidence, not current proof (mirrors SUPPRESSION_FRESH_MS
 * in main). The renderer re-derives expiry from the measured
 * ages instead of trusting the stale flag alone: a frozen
 * snapshot (hung IPC poll, throttled timers) keeps its last
 * flag and ages forever, so the time since the renderer
 * received the snapshot (snapshotAgeMs) is added to the
 * report age the snapshot carried. Without that term a hung
 * poll displayed 証明済み indefinitely. */
export const STUDIO_SUPPRESSION_REPORT_FRESH_MS = 2500;

/** Effective age of the report behind a snapshot, or null when
 * the snapshot carries no measured report age. A negative /
 * non-finite snapshot age is clock skew, treated as expired
 * (Infinity), never as fresh. */
export function studioSuppressionReportAgeMs(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): number | null {
	if (proof == null) return null;
	const age = proof.suppressionAgeMs;
	if (age == null || !Number.isFinite(age) || age < 0) return null;
	if (!Number.isFinite(snapshotAgeMs) || snapshotAgeMs < 0) return Number.POSITIVE_INFINITY;
	return age + snapshotAgeMs;
}

/** Whether the report behind a snapshot has expired: main's
 * stale flag, a measured report age past the freshness
 * window (flag absent/false does not resurrect it), or a
 * snapshot held by the renderer past the window. An absent
 * report age is unknown freshness, not expiry by itself —
 * callers that claim proof must require a measured age. */
export function studioSuppressionReportExpired(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): boolean {
	if (proof == null) return false;
	if (proof.suppressionStale === true) return true;
	// A snapshot the renderer itself has held past the window
	// is expired even when the report age frozen inside it is
	// unmeasured: studioSuppressionReportAgeMs returns null
	// for an absent inner age, and the old check read that as
	// "not expired", so a hung poll with an unmeasured age
	// displayed 抑止中/判定 indefinitely. A non-finite or
	// negative held age (unknown receipt time, clock skew) is
	// expired for the same reason, never fresh.
	if (!Number.isFinite(snapshotAgeMs) || snapshotAgeMs < 0) return true;
	if (snapshotAgeMs > STUDIO_SUPPRESSION_REPORT_FRESH_MS) return true;
	const age = studioSuppressionReportAgeMs(proof, snapshotAgeMs);
	return age != null && age > STUDIO_SUPPRESSION_REPORT_FRESH_MS;
}

/** Effective separation-proof age: the age main measured at
 * read time plus how long the renderer has held the snapshot
 * since. The frozen inner age alone kept a hung poll reading
 * 証明済み until the 2500 ms report window, although the
 * proof itself expires at 1000 ms. Null when unmeasured. */
export function studioAudioShareProofAgeMs(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): number | null {
	if (proof == null) return null;
	const age = proof.audioShareProofAgeMs;
	if (age == null || !Number.isFinite(age) || age < 0) return null;
	if (!Number.isFinite(snapshotAgeMs) || snapshotAgeMs < 0) return Number.POSITIVE_INFINITY;
	return age + snapshotAgeMs;
}

/** Proof verdict derived only from the proof signal itself:
 * intent (wanted/enabled) never upgrades a verdict, and a
 * stale snapshot downgrades any verdict to 'stale' — the last
 * proven/blocked word of a hung engine is not the current
 * state. snapshotAgeMs is how long the renderer has held
 * this snapshot since receiving it. */
export type StudioAudioShareProofVerdict =
	| 'proven'
	| 'blocked'
	| 'not-evaluated'
	| 'not-evaluated-expired'
	| 'stale'
	| 'unknown';

/** How long a wanted share may stay not-evaluated before it
 * is a named failure instead of a pending state. The engine
 * watcher re-evaluates every 250 ms, so a wanted share still
 * unevaluated after a full report-freshness window is stuck,
 * not starting: without this deadline the chip read 未評価
 * forever with no warning while nothing was shared. */
export const STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS = 2500;

export function studioAudioShareProofVerdict(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
	notEvaluatedAgeMs?: number | null,
	notEvaluatedExpired = false,
): StudioAudioShareProofVerdict {
	if (proof == null) return 'unknown';
	if (studioSuppressionReportExpired(proof, snapshotAgeMs)) return 'stale';
	// A non-string code (partial/legacy tuple) is no verdict,
	// never a named block interpolated into the warning.
	const code =
		typeof proof.audioShareProofCode === 'string' ? proof.audioShareProofCode : undefined;
	if (
		proof.audioShareProofShareable === true &&
		code === 'proven' &&
		// The whole tuple, not the proof word alone: a
		// Proven beside an unwanted share, zero evaluations,
		// or a blocked reason riding it is contradictory
		// evidence, never 証明済み (main discards such
		// reports whole; the renderer must not resurrect
		// them from a partial/legacy tuple).
		studioAudioShareWantedState(proof) !== 'idle' &&
		(proof.audioShareProofEvaluations == null ||
			(Number.isInteger(proof.audioShareProofEvaluations) &&
				proof.audioShareProofEvaluations >= 1)) &&
		(proof.audioShareProofReason == null || proof.audioShareProofReason === '')
	) {
		// Proven needs a measured proof age inside the engine
		// deadline AND a measured report age inside the
		// freshness window: an unmeasured age on either hop
		// is expired/unknown evidence, never 証明済み. A
		// proven tuple with no report age used to read fresh
		// forever.
		const age = studioAudioShareProofAgeMs(proof, snapshotAgeMs);
		const reportAge = studioSuppressionReportAgeMs(proof, snapshotAgeMs);
		return age != null &&
			age <= STUDIO_SHARE_PROOF_MAX_AGE_MS &&
			reportAge != null &&
			reportAge <= STUDIO_SUPPRESSION_REPORT_FRESH_MS
			? 'proven'
			: 'stale';
	}
	const pendingExpired =
		notEvaluatedExpired ||
		(notEvaluatedAgeMs != null &&
			(!Number.isFinite(notEvaluatedAgeMs) ||
				notEvaluatedAgeMs < 0 ||
				notEvaluatedAgeMs > STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS));
	if (
		code === 'not-evaluated' &&
		proof.audioShareProofShareable !== true &&
		// Not-evaluated carries no evaluation timestamp; a
		// measured proof age beside it is another verdict's
		// evidence (blocked contradiction below).
		proof.audioShareProofAgeMs == null
	) {
		// Pending only inside its deadline, measured by the
		// single-owner tracker below. An unmeasured age stays
		// 'not-evaluated' here and reads 継続不明 in the
		// formatter — distinct from unknown and from proven —
		// while every real surface observes the tracker, so
		// the age is measured wherever the state is shown.
		return pendingExpired ? 'not-evaluated-expired' : 'not-evaluated';
	}
	if ((code == null || code === '') && pendingExpired) {
		// Wanted with no verdict fields past the pending
		// deadline is the named timeout, not a timeless
		// unknown.
		return 'not-evaluated-expired';
	}
	// Any named blocked code blocks even if the shareable flag
	// disagrees (partial/merged tuple), shareable=false with
	// a proven code is a contradiction, and shareable=true
	// beside not-evaluated claims shareability with no
	// evaluation behind it: none of these read as proven or
	// as a benign pending state.
	if (code != null && code !== '' && code !== 'not-evaluated') {
		return 'blocked';
	}
	if (
		code === 'not-evaluated' &&
		(proof.audioShareProofShareable === true || proof.audioShareProofAgeMs != null)
	) {
		return 'blocked';
	}
	// Shareable without a proven code, blocked without a named
	// code, or no verdict fields at all: not proof of anything.
	return 'unknown';
}


/**
 * Pending not-evaluated state for a wanted share, as observed
 * by the single-owner tracker. ageMs is how long the current
 * episode has been continuously wanted-but-unevaluated
 * (null = no episode); episodes/expiries are cumulative
 * counter evidence. deadlineAtMs lets a surface schedule its
 * expiry re-render instead of discovering it a poll late.
 */
export interface StudioAudioShareNotEvaluatedPending {
	readonly ageMs: number | null;
	/** Whether the episode is a measured wanted share or an
	 * unknown-wanted / no-report episode. Both expire by name
	 * in diagnostics; only 'wanted' may raise the mixer
	 * warning/chip, so idle never warns from unknown alone. */
	readonly wantedState?: 'wanted' | 'unknown' | null;
	readonly deadlineMs: number;
	readonly expired: boolean;
	readonly episodes?: number;
	readonly expiries?: number;
	readonly deadlineAtMs: number | null;
}

export interface StudioAudioShareNotEvaluatedTracker {
	observe: (
		proof: StudioAudioShareProofState | null | undefined,
		/** Monotonic clock (performance.now on surfaces): wall
		 * steps must neither extend nor pre-expire the deadline. */
		nowMs: number,
		/** Monotonic receipt time of this snapshot on its surface. A
		 * snapshot older than the last applied one (the mixer
		 * and settings diagnostics poll independently) or held
		 * past the report-freshness window is stale evidence:
		 * it must not end, restart or re-anchor the episode
		 * the fresher surface is measuring. */
		snapshotAtMs?: number | null,
	) => StudioAudioShareNotEvaluatedPending;
	reset: () => void;
}

/**
 * Single owner of the not-evaluated deadline. The engine
 * reports the state but no start time (proof age is null
 * until an evaluation lands), so the renderer measures
 * first-seen-wanted-unevaluated continuously, bound to the
 * engine/proof generation: an identity change starts a new
 * episode with its own deadline, an evaluated verdict or
 * unwanted share ends it, and unknown/missing reports while
 * wanted do not reset the clock (alternating unknown and
 * not-evaluated must not postpone the failure forever).
 * Expiry is counted once per episode however many surfaces
 * observe it. Clock skew (now before first-seen, non-finite
 * now) is expired, never a fresh pending state.
 */
export function createStudioAudioShareNotEvaluatedTracker(): StudioAudioShareNotEvaluatedTracker {
	let episodeKey: string | null = null;
	let firstSeenAtMs: number | null = null;
	/** Start of the continuous wanted-but-unevaluated stretch
	 * across generation changes: generation churn (engine
	 * restarts, re-designation) restarts the episode clock but
	 * must not postpone the named failure forever, so expiry
	 * is capped at twice the deadline from here. */
	let continuousSinceMs: number | null = null;
	let expiryCounted = false;
	let episodes = 0;
	let expiries = 0;
	/** Main expiry counter value when this episode began: only
	 * an increase during the episode means main counted THIS
	 * expiry. A past episode's count used to suppress local
	 * counting of every later expiry when main stopped
	 * reporting counters. */
	let mainExpiriesBaseline: number | null = null;
	/** Main counted THIS episode's expiry (its counter rose
	 * during the episode): expired even when this surface's
	 * local deadline (late open, generation churn) is later. */
	let mainExpiryCounted = false;
	/** Receipt time of the last applied snapshot: ordering
	 * token across surfaces polling independently. */
	let lastSnapshotAtMs: number | null = null;
	/** Receipt time of the last applied explicit wanted=false.
	 * A surface with no snapshot at all (mixer poll missing)
	 * observing only its local enabled fallback must not
	 * restart an episode the fresher surface just ended as
	 * idle: alternating fallback-start / idle-end reset the
	 * deadline forever and inflated episodes while the share
	 * was simply not wanted. The idle evidence ages out with
	 * the report-freshness window. */
	let explicitIdleAtMs: number | null = null;
	/** Measured idle latch: after an explicit wanted=false,
	 * unknown/no-report observations do not restart an
	 * unknown episode (idle must not expire as a timeout).
	 * Only a measured wanted=true clears it. Initial unknown
	 * (never measured idle) does start an episode. */
	let idleLatched = false;
	let episodeWantedState: 'wanted' | 'unknown' | null = null;
	/** Main wanted-snapshot ordering (seq within a generation):
	 * a duplicate/older snapshot only advances expiry. */
	let lastWantedSeq: number | null = null;
	let lastWantedGeneration: number | null = null;
	const deadlineAtMs = (): number | null =>
		firstSeenAtMs == null
			? null
			: Math.min(
					firstSeenAtMs + STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
					(continuousSinceMs ?? firstSeenAtMs) +
						2 * STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
				);
	const snapshot = (nowMs: number): StudioAudioShareNotEvaluatedPending => {
		if (firstSeenAtMs == null) {
			return {
				ageMs: null,
				wantedState: null,
				deadlineMs: STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
				expired: false,
				episodes,
				expiries,
				deadlineAtMs: null,
			};
		}
		const ageMs =
			!Number.isFinite(nowMs) || nowMs < firstSeenAtMs
				? Number.POSITIVE_INFINITY
				: nowMs - firstSeenAtMs;
		const deadline = deadlineAtMs();
		const expired =
			mainExpiryCounted ||
			ageMs === Number.POSITIVE_INFINITY ||
			(deadline != null && nowMs > deadline);
		if (expired && !expiryCounted) {
			expiryCounted = true;
			if (!mainExpiryCounted) expiries += 1;
		}
		return {
			ageMs,
			wantedState: episodeWantedState,
			deadlineMs: STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
			expired,
			episodes,
			expiries,
			deadlineAtMs: deadline,
		};
	};
	const countExpiryIfDue = (nowMs: number): void => {
		// An episode that crossed its deadline while no
		// surface was observing still expired: count it when
		// the next observation ends/replaces the episode,
		// instead of erasing the evidence on recovery.
		const deadline = deadlineAtMs();
		if (
			firstSeenAtMs != null &&
			!expiryCounted &&
			(!Number.isFinite(nowMs) ||
				nowMs < firstSeenAtMs ||
				(deadline != null && nowMs > deadline))
		) {
			expiryCounted = true;
			expiries += 1;
		}
	};
	/** Main counters are cumulative evidence on every report
	 * shape (recovery/idle included), never only on pending
	 * reports: adopting them only in the pending branch lost
	 * an expiry main counted while no surface observed, the
	 * moment the recovery report ended the episode. */
	const adoptMainCounters = (
		proof: StudioAudioShareProofState | null | undefined,
		nowMs: number | undefined,
		// Episodes are adopted only on paths that do not start
		// a pending episode: main's count already includes the
		// current episode, and the pending branch maxes after
		// its local increment instead of double-counting it.
		includeEpisodes = true,
	): void => {
		if (
			includeEpisodes &&
			proof?.audioShareNotEvaluatedEpisodes != null &&
			Number.isInteger(proof.audioShareNotEvaluatedEpisodes) &&
			proof.audioShareNotEvaluatedEpisodes >= 0
		) {
			episodes = Math.max(episodes, proof.audioShareNotEvaluatedEpisodes);
		}
		if (
			proof?.audioShareNotEvaluatedExpiries != null &&
			Number.isInteger(proof.audioShareNotEvaluatedExpiries) &&
			proof.audioShareNotEvaluatedExpiries >= 0
		) {
			// Main's counter rising during this episode (or
			// first appearing past its deadline above the local
			// count) already includes this expiry: adopting the
			// number without marking it counted let the local
			// snapshot/endEpisode count it a second time on the
			// recovery and inner-stale paths.
			if (firstSeenAtMs != null && !expiryCounted) {
				const deadline = deadlineAtMs();
				const pastDeadline =
					nowMs != null &&
					(!Number.isFinite(nowMs) ||
						nowMs < firstSeenAtMs ||
						(deadline != null && nowMs > deadline));
				if (
					(mainExpiriesBaseline != null &&
						proof.audioShareNotEvaluatedExpiries > mainExpiriesBaseline) ||
					(mainExpiriesBaseline == null &&
						proof.audioShareNotEvaluatedExpiries > expiries &&
						pastDeadline)
				) {
					expiryCounted = true;
					mainExpiryCounted = true;
				}
			}
			expiries = Math.max(expiries, proof.audioShareNotEvaluatedExpiries);
		}
	};
	const endEpisode = (nowMs: number): StudioAudioShareNotEvaluatedPending => {
		countExpiryIfDue(nowMs);
		episodeKey = null;
		firstSeenAtMs = null;
		continuousSinceMs = null;
		expiryCounted = false;
		mainExpiriesBaseline = null;
		mainExpiryCounted = false;
		episodeWantedState = null;
		return snapshot(nowMs);
	};
	return {
		observe: (proof, nowMs, snapshotAtMs) => {
			// Anchor base for a first observation: normally
			// now, but a snapshot held past the freshness
			// window anchors at its receipt time (below).
			let anchorBaseMs = nowMs;
			let heldStaleAnchor = false;
			// Main wanted-snapshot seq: the same snapshot polled
			// by two surfaces (or an older one landing late) must
			// not re-apply its transitions; only expiry advances.
			const wantedSeq =
				proof?.audioShareWantedSeq != null &&
				Number.isInteger(proof.audioShareWantedSeq) &&
				proof.audioShareWantedSeq >= 0
					? proof.audioShareWantedSeq
					: null;
			const wantedGeneration =
				proof?.audioShareWantedGeneration != null &&
				Number.isInteger(proof.audioShareWantedGeneration) &&
				proof.audioShareWantedGeneration >= 0
					? proof.audioShareWantedGeneration
					: null;
			if (wantedSeq != null) {
				// Seq is main-owned monotonic across engine
				// generations: an older seq from a previous
				// generation is stale exactly like a replay.
				// Generation equality let a held pre-restart
				// idle/wanted word apply after the restart.
				if (lastWantedSeq != null && wantedSeq <= lastWantedSeq) {
					return snapshot(nowMs);
				}
				lastWantedSeq = wantedSeq;
				lastWantedGeneration = wantedGeneration;
			}
			if (snapshotAtMs == null && lastSnapshotAtMs != null && proof != null) {
				// An unordered snapshot (no receipt time) after
				// ordered ones applied cannot be placed against
				// them: applying it let a held copy end/restart
				// the episode a fresher surface owns. Only the
				// expiry clock advances. (Proof absent with a
				// local wanted fallback is current local intent,
				// not a snapshot, and still applies below.)
				return snapshot(nowMs);
			}
			if (snapshotAtMs != null) {
				if (
					!Number.isFinite(snapshotAtMs) ||
					!Number.isFinite(nowMs) ||
					snapshotAtMs > nowMs ||
					nowMs - snapshotAtMs > STUDIO_SUPPRESSION_REPORT_FRESH_MS ||
					// Equal receipt times cannot order two
					// surfaces' reads either: the second copy
					// (possibly the older read landing in the
					// same millisecond) must not end/restart
					// what the first applied. Re-observing the
					// same snapshot only advances expiry.
					(lastSnapshotAtMs != null && snapshotAtMs <= lastSnapshotAtMs)
				) {
					// First observation is a snapshot held past
					// the freshness window (surface opens after
					// the poll already hung): no episode exists
					// for it to end or resurrect, and rejecting
					// it left the wanted-but-unevaluated share
					// with no episode, no deadline and no
					// expiry counter — only a stale word. Start
					// the episode anchored at receipt (plus any
					// main age), so it expires by name with
					// counters. Out-of-order/equal copies and
					// stale idle/evaluated words still apply
					// nothing.
					const heldStale =
						Number.isFinite(snapshotAtMs) &&
						Number.isFinite(nowMs) &&
						snapshotAtMs <= nowMs &&
						nowMs - snapshotAtMs > STUDIO_SUPPRESSION_REPORT_FRESH_MS &&
						(lastSnapshotAtMs == null || snapshotAtMs > lastSnapshotAtMs);
					const heldCode =
						typeof proof?.audioShareProofCode === 'string'
							? proof.audioShareProofCode
							: undefined;
					const heldPending =
						heldCode === 'not-evaluated' ||
						heldCode == null ||
						heldCode === '' ||
						heldCode === 'suppression-report-incomplete' ||
						heldCode === 'engine-proof-discarded';
					if (
						heldStale &&
						firstSeenAtMs == null &&
						proof != null &&
						heldPending &&
						proof.audioShareProofShareable !== true &&
						proof.audioShareProofAgeMs == null &&
						studioAudioShareWantedState(proof) !== 'idle' &&
						(studioAudioShareWantedState(proof) === 'wanted' || !idleLatched)
					) {
						anchorBaseMs = snapshotAtMs;
						heldStaleAnchor = true;
						lastSnapshotAtMs = snapshotAtMs;
					} else {
						// Stale / out-of-order surface snapshot: its
						// wanted=false ended the live episode and its
						// frozen not-evaluated age resurrected a dead
						// one, alternating with the fresher surface
						// so the deadline reset forever and episodes
						// inflated. Only the expiry clock advances.
						return snapshot(nowMs);
					}
				} else {
					lastSnapshotAtMs = snapshotAtMs;
				}
			}
			const code =
				typeof proof?.audioShareProofCode === 'string' ? proof.audioShareProofCode : undefined;
			const evaluated = code != null && code !== '' && code !== 'not-evaluated';
			// Main-synthesized unknown states (incomplete report,
			// discarded generation) are not an evaluation: they
			// keep the clock like any unknown report.
			const unknownCode =
				code === 'suppression-report-incomplete' || code === 'engine-proof-discarded';
			adoptMainCounters(proof, nowMs, false);
			// A fresh receipt carrying a stale report inside it
			// (engine hung; main keeps serving the last snapshot
			// with a growing report age) is old evidence: its
			// evaluated/idle word must not end or restart the
			// episode, and its pending word anchors at emission,
			// not at receipt. The held-snapshot path above
			// already anchored at receipt for the same reason.
			if (
				proof != null &&
				!heldStaleAnchor &&
				studioSuppressionReportExpired(proof, 0)
			) {
				const pendingCode =
					code === 'not-evaluated' || code == null || code === '' || unknownCode;
				const canStartStalePending =
					firstSeenAtMs == null &&
					pendingCode &&
					proof.audioShareProofShareable !== true &&
					proof.audioShareProofAgeMs == null &&
					studioAudioShareWantedState(proof) !== 'idle' &&
					(studioAudioShareWantedState(proof) === 'wanted' || !idleLatched);
				if (!canStartStalePending) {
					adoptMainCounters(proof, nowMs);
					return snapshot(nowMs);
				}
				const reportAgeMs = proof.suppressionAgeMs;
				const mainAge = proof.audioShareNotEvaluatedAgeMs;
				if (
					(mainAge == null || !Number.isFinite(mainAge) || mainAge < 0) &&
					reportAgeMs != null &&
					Number.isFinite(reportAgeMs) &&
					reportAgeMs >= 0 &&
					Number.isFinite(nowMs)
				) {
					anchorBaseMs = nowMs - reportAgeMs;
				}
			}
			/** Explicit idle evidence, whatever code carries it:
			 * an evaluated verdict with wanted=false is measured
			 * idle exactly like not-evaluated idle. Recording it
			 * only in the not-evaluated branch let the local
			 * enabled fallback restart (and expire) an idle
			 * share after a proven/blocked idle report. */
			const noteExplicitIdle = (): void => {
				if (studioAudioShareWantedState(proof) === 'idle') {
					idleLatched = true;
					explicitIdleAtMs =
						snapshotAtMs != null && Number.isFinite(snapshotAtMs)
							? snapshotAtMs
							: Number.isFinite(nowMs)
								? nowMs
								: explicitIdleAtMs;
				} else if (studioAudioShareWantedState(proof) === 'wanted') {
					explicitIdleAtMs = null;
					idleLatched = false;
				}
			};
			if (evaluated && !unknownCode) {
				noteExplicitIdle();
				adoptMainCounters(proof, nowMs);
				return endEpisode(nowMs);
			}
			// not-evaluated beside shareable=true (or carrying
			// a measured proof age) is a named blocked
			// contradiction, not a pending state: the episode
			// ends instead of expiring underneath the blocked
			// warning and pre-expiring the next one. A partial
			// tuple with no code at all beside shareable=true
			// is unknown evidence, not a contradiction: it
			// must not end (and thereby reset) a live episode
			// alternating with not-evaluated reports.
			if (
				(code === 'not-evaluated' || unknownCode) &&
				proof?.audioShareProofShareable === true
			) {
				noteExplicitIdle();
				adoptMainCounters(proof, nowMs);
				return endEpisode(nowMs);
			}
			if (code === 'not-evaluated' && proof?.audioShareProofAgeMs != null) {
				noteExplicitIdle();
				adoptMainCounters(proof, nowMs);
				return endEpisode(nowMs);
			}
			// An explicit engine wanted=false is measured idle
			// and wins over the local enabled fallback: enabled
			// but not in a call used to run the deadline and
			// expire a share nobody asked to send. (Main's
			// tracker keeps the true continuity and re-anchors
			// this one if the false was a stale held snapshot.)
			if (studioAudioShareWantedState(proof) === 'idle') {
				noteExplicitIdle();
				adoptMainCounters(proof, nowMs);
				return endEpisode(nowMs);
			}
			// Wanted is the main single snapshot only
			// (designated + enabled + live send surface, with
			// generation/seq): no local enabled fallback. A
			// measured wanted=true is a wanted episode; wanted
			// absent (initial unknown / no report / partial
			// tuple) is an unknown episode with the same named
			// deadline and counters, unless measured idle has
			// latched — idle stopping must not expire later as
			// a timeout when reports simply cease.
			const wanted = studioAudioShareWantedState(proof) === 'wanted';
			if (!wanted && idleLatched) {
				adoptMainCounters(proof, nowMs);
				return snapshot(nowMs);
			}
			// Wanted with no evaluated verdict — not-evaluated,
			// a missing/empty code, or a main-synthesized
			// unknown placeholder (incomplete/discarded) — is
			// one pending state with one deadline. Starting
			// the episode only on the literal not-evaluated
			// code let a wanted share stuck on unknown
			// placeholders read 未評価/不明 forever with no
			// expiry counter, although nothing was shared.
			const pendingUnevaluated =
				code === 'not-evaluated' ||
				code == null ||
				code === '' ||
				unknownCode;
			if (pendingUnevaluated && proof?.audioShareProofShareable !== true) {
				if (wanted) {
					explicitIdleAtMs = null;
					idleLatched = false;
					episodeWantedState = 'wanted';
				} else if (episodeWantedState == null) {
					episodeWantedState = 'unknown';
				}
				const generationPart = (value: number | undefined): string | null =>
					value != null && Number.isInteger(value) && value >= 0 ? String(value) : null;
				const enginePart = generationPart(proof?.engineGeneration);
				const proofPart = generationPart(proof?.audioShareProofGeneration);
				const key =
					enginePart != null && proofPart != null ? `${enginePart}:${proofPart}` : null;
				// Main-owned age anchors the episode even when
				// this surface opens late: first-seen is moved
				// back by the measured age, never restarted.
				const mainAgeMs = proof?.audioShareNotEvaluatedAgeMs;
				const mainAnchorMs =
					mainAgeMs != null &&
					Number.isFinite(mainAgeMs) &&
					mainAgeMs >= 0 &&
					Number.isFinite(anchorBaseMs)
						? anchorBaseMs - mainAgeMs
						: null;
				if (mainAnchorMs == null && !Number.isFinite(nowMs)) {
					// No finite clock to anchor on: anchoring at
					// NaN made age/deadline NaN and the episode
					// could never expire.
					return snapshot(nowMs);
				}
				if (firstSeenAtMs == null) {
					episodeKey = key;
					firstSeenAtMs = mainAnchorMs ?? anchorBaseMs;
					continuousSinceMs = firstSeenAtMs;
					expiryCounted = false;
					mainExpiryCounted = false;
					mainExpiriesBaseline =
						proof?.audioShareNotEvaluatedExpiries != null &&
						Number.isInteger(proof.audioShareNotEvaluatedExpiries) &&
							proof.audioShareNotEvaluatedExpiries >= 0
							? proof.audioShareNotEvaluatedExpiries
							: null;
					// First seen already expired with a main count
					// present: main counted this expiry before the
					// surface opened; do not count it again.
					if (
						mainAgeMs != null &&
						mainAgeMs > STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS &&
						mainExpiriesBaseline != null &&
						mainExpiriesBaseline > 0
					) {
						expiryCounted = true;
						mainExpiryCounted = true;
					}
					episodes += 1;
				} else if (key != null && episodeKey != null && episodeKey !== key) {
					// Known generation change: a new evaluation is
					// owed with its own episode deadline, under
					// the continuous-stretch cap.
					countExpiryIfDue(nowMs);
					episodeKey = key;
					firstSeenAtMs = mainAnchorMs != null ? Math.min(anchorBaseMs, mainAnchorMs) : anchorBaseMs;
					// A main anchor older than the local
					// continuous stretch moves the cap back
					// with it: keeping the later local start
					// let the next generation churn regain
					// time past the true 2x cap.
					if (continuousSinceMs == null || firstSeenAtMs < continuousSinceMs) {
						continuousSinceMs = firstSeenAtMs;
					}
					expiryCounted = false;
					mainExpiryCounted = false;
					mainExpiriesBaseline =
						proof?.audioShareNotEvaluatedExpiries != null &&
						Number.isInteger(proof.audioShareNotEvaluatedExpiries) &&
							proof.audioShareNotEvaluatedExpiries >= 0
							? proof.audioShareNotEvaluatedExpiries
							: null;
					// First seen already expired with a main count
					// present: main counted this expiry before the
					// surface opened; do not count it again.
					if (
						mainAgeMs != null &&
						mainAgeMs > STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS &&
						mainExpiriesBaseline != null &&
						mainExpiriesBaseline > 0
					) {
						expiryCounted = true;
						mainExpiryCounted = true;
					}
					episodes += 1;
				} else {
					// Same generation, or generation unknown in
					// either report: adopt a known key without
					// restarting. Alternating present/absent
					// generations used to restart the clock on
					// every flip.
					if (key != null) episodeKey = key;
					if (mainAnchorMs != null && mainAnchorMs < firstSeenAtMs) {
						firstSeenAtMs = mainAnchorMs;
						if (continuousSinceMs == null || mainAnchorMs < continuousSinceMs) {
							continuousSinceMs = mainAnchorMs;
						}
					}
				}
				// Main counters are cumulative evidence: never
				// read below them.
				if (
					proof?.audioShareNotEvaluatedEpisodes != null &&
					Number.isInteger(proof.audioShareNotEvaluatedEpisodes) &&
					proof.audioShareNotEvaluatedEpisodes >= 0
				) {
					episodes = Math.max(episodes, proof.audioShareNotEvaluatedEpisodes);
				}
				if (
					proof?.audioShareNotEvaluatedExpiries != null &&
					Number.isInteger(proof.audioShareNotEvaluatedExpiries) &&
					proof.audioShareNotEvaluatedExpiries >= 0
				) {
					if (mainExpiriesBaseline == null && firstSeenAtMs != null) {
						// The counter first appears mid-episode. If
						// the episode is already past its deadline,
						// main's count already includes this expiry:
						// counting it again locally reported two
						// expiries for one episode. Before the
						// deadline it is the baseline a later
						// increase is measured against.
						const deadline = deadlineAtMs();
						const alreadyExpired =
							(mainAgeMs != null &&
								mainAgeMs > STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS) ||
							!Number.isFinite(nowMs) ||
							nowMs < firstSeenAtMs ||
							(deadline != null && nowMs > deadline);
						mainExpiriesBaseline = proof.audioShareNotEvaluatedExpiries;
						if (alreadyExpired && proof.audioShareNotEvaluatedExpiries > 0) {
							expiryCounted = true;
							mainExpiryCounted = true;
						}
					}
					expiries = Math.max(expiries, proof.audioShareNotEvaluatedExpiries);
					// Main already counted THIS episode's expiry
					// (its counter rose during the episode): do
					// not count it again locally. A baseline from
					// a past episode must not suppress counting.
					if (
						mainExpiriesBaseline != null &&
						proof.audioShareNotEvaluatedExpiries > mainExpiriesBaseline
					) {
						// Main's continuous cap can expire the
						// episode before this surface's local
						// deadline (late open after generation
						// churn): the counter increase is the
						// expiry proof, not a hint to wait for
						// the local clock.
						expiryCounted = true;
						mainExpiryCounted = true;
					}
				}
			}
			// Unknown/missing report while wanted: keep any
			// running episode's clock; start none. Counter
			// evidence still adopts whole on this path.
			if (!(pendingUnevaluated && proof?.audioShareProofShareable !== true)) {
				adoptMainCounters(proof, nowMs);
			}
			return snapshot(nowMs);
		},
		reset: () => {
			episodeKey = null;
			firstSeenAtMs = null;
			continuousSinceMs = null;
			expiryCounted = false;
			mainExpiriesBaseline = null;
			mainExpiryCounted = false;
			lastSnapshotAtMs = null;
			explicitIdleAtMs = null;
			idleLatched = false;
			episodeWantedState = null;
			lastWantedSeq = null;
			lastWantedGeneration = null;
			episodes = 0;
			expiries = 0;
		},
	};
}

const sharedNotEvaluatedTracker = createStudioAudioShareNotEvaluatedTracker();

/** Observe through the shared single owner (mixer chip and
 * settings diagnostics are surfaces of the same state). */
export function observeStudioAudioShareNotEvaluated(
	proof: StudioAudioShareProofState | null | undefined,
	/** Monotonic now (performance.now). */
	nowMs: number,
	/** Monotonic snapshot receipt time. */
	snapshotAtMs?: number | null,
): StudioAudioShareNotEvaluatedPending {
	return sharedNotEvaluatedTracker.observe(proof, nowMs, snapshotAtMs);
}

/** Test isolation for the shared tracker. */
export function resetStudioAudioShareNotEvaluatedTracker(): void {
	sharedNotEvaluatedTracker.reset();
}

/** A measured counter, or 不明. Absent / non-finite / negative
 * values are unknown, never rendered as 0 or "undefined". */
function counterText(value: number | null | undefined): string {
	return value != null && Number.isInteger(value) && value >= 0 ? String(value) : '不明';
}

/** A measured duration, or 不明 (distinct from a measured 0ms). */
function msText(value: number | null | undefined): string {
	return value != null && Number.isFinite(value) && value >= 0 ? `${Math.round(value)}ms` : '不明';
}

/** Stagnation age: measured 0 reads なし, absent reads 不明 —
 * an unreported age must not pose as "not stagnating". */
function stagnationText(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value) || value < 0) return '不明';
	return value > 0 ? `${Math.round(value)}ms` : 'なし';
}

/**
 * One-line separation-proof diagnostics: verdict (証明済み /
 * 停止+理由 / 未評価 / 不明（報告が古い） / 不明), generation,
 * discard / evaluation / blocked / resumed / stale / spawn
 * counters, proof age and report age. Absent counters read
 * 不明, distinct from a measured 0; a null/invalid age is
 * 未測定, distinct from a fresh 0 ms.
 */
function hopPeaksText(
	hopPeaks: StudioAudioShareProofState['hopPeaks'],
): string {
	if (hopPeaks == null) return '・ホップpeak不明';
	// Canonical hop names (.94 表記統一): busStrip /
	// masterOut, with legacy bus1 / engineBus1 read as
	// fallback for older engines.
	const labels: ReadonlyArray<readonly [string, string, string?]> = [
		['fixedCapture', '固定捕捉'],
		['additionalCapture', '追加捕捉'],
		['busStrip', 'Busストリップ', 'bus1'],
		['masterBus', 'Masterバス'],
		['masterOut', 'Master OUT送出', 'engineBus1'],
	];
	return (
		'・ホップpeak ' +
		labels
			.map(([key, label, legacyKey]) => {
				const hop = hopPeaks[key] ?? (legacyKey != null ? hopPeaks[legacyKey] : undefined);
				return hop == null
					? `${label}不明`
					: `${label} ${hop.peakDb.toFixed(1)}dB/直近${hop.recentPeakDb.toFixed(1)}dB・有音${hop.audibleFrames}/直近${hop.recentAudibleFrames}・bucket[${hop.peakBuckets.join(',')}]`;
			})
			.join('・')
	);
}

export function formatStudioAudioShareProof(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
	notEvaluatedPending?: StudioAudioShareNotEvaluatedPending | null,
): string {
	if (proof == null) return '分離証明 不明（エンジン状態未取得）';
	const verdict = studioAudioShareProofVerdict(
		proof,
		snapshotAgeMs,
		notEvaluatedPending?.ageMs,
		notEvaluatedPending?.expired === true,
	);
	const code =
		typeof proof.audioShareProofCode === 'string' ? proof.audioShareProofCode : undefined;
	const reason =
		typeof proof.audioShareProofReason === 'string' ? proof.audioShareProofReason : undefined;
	const verdictText =
		verdict === 'proven'
			? '証明済み'
			: verdict === 'blocked'
				? `停止（${reason || code}）`
				: verdict === 'not-evaluated'
					? '未評価'
					: verdict === 'not-evaluated-expired'
						? '未評価（期限満了・proof-not-evaluated-timeout）'
						: verdict === 'stale'
							? '不明（報告が古い）'
							: '不明';
	const effectiveReportAgeMs = studioSuppressionReportAgeMs(proof, snapshotAgeMs);
	const reportAge =
		effectiveReportAgeMs != null && Number.isFinite(effectiveReportAgeMs)
			? `${Math.round(effectiveReportAgeMs)}ms${studioSuppressionReportExpired(proof, snapshotAgeMs) ? '（古い）' : ''}`
			: '不明';
	const effectiveProofAgeMs = studioAudioShareProofAgeMs(proof, snapshotAgeMs);
	const proofAge =
		effectiveProofAgeMs == null
			? '未測定'
			: Number.isFinite(effectiveProofAgeMs)
				? `${Math.round(effectiveProofAgeMs)}ms`
				: '期限切れ（保持時刻不明）';
	return (
		`分離証明 ${verdictText}` +
		`・評価${counterText(proof.audioShareProofEvaluations)}回` +
		`・停止${counterText(proof.audioShareProofBlockedEvents)}回` +
		`・再開${counterText(proof.audioShareProofResumedEvents)}回` +
		`・鮮度${proofAge}` +
		`・報告鮮度${reportAge}` +
		`・失効${counterText(proof.audioShareProofStaleEvents)}回` +
		`・spawn試行${counterText(proof.audioShareSpawnAttempts)}回` +
		`・失敗${counterText(proof.audioShareSpawnFailures)}回` +
		`・証明世代${counterText(proof.audioShareProofGeneration)}` +
		`・世代破棄${counterText(proof.audioShareProofDiscardedEvents)}回` +
		(proof.engineGeneration != null ? `・エンジン世代${counterText(proof.engineGeneration)}` : '') +
		`・共有キャプチャ${proof.audioShareCaptureLive == null ? '不明' : proof.audioShareCaptureLive ? (proof.audioShareCaptureStopping === true ? '停止中（未完了）' : '動作中') : '停止済み'}` +
		`・証明喪失停止${counterText(proof.audioShareProofStopEvents)}回` +
		`・証明世代${counterText(proof.audioShareProofEpisode)}` +
		`・直接PCM破棄${counterText(proof.shareDirectPcmDroppedEvents)}・Discord共有PCM破棄${counterText(proof.discordSharePcmDroppedEvents)}` +
		`・分離証明${proof.audioShareSeparationProven == null ? '不明' : proof.audioShareSeparationProven ? '成立' : '不成立'}・捕捉成立${proof.audioShareCaptureEstablished == null ? '不明' : proof.audioShareCaptureEstablished ? '成立' : '不成立'}（${proof.audioShareCaptureActivity ?? '不明'}）` +
		`・identity拒否${counterText(proof.identityRefusals ?? undefined)}（未選択${counterText(proof.identityRefusalNotSelected ?? undefined)}/終了${counterText(proof.identityRefusalExited ?? undefined)}/PID再利用${counterText(proof.identityRefusalPidReused ?? undefined)}/自ツリー${counterText(proof.identityRefusalOwnTree ?? undefined)}/未検証${counterText(proof.identityRefusalUnverified ?? undefined)}/名前不一致${counterText(proof.identityRefusalNameMismatch ?? undefined)}/名前欠落${counterText(proof.identityRefusalNameMissing ?? undefined)}/他${counterText(proof.identityRefusalOther ?? undefined)}・直近${proof.identityRefusalLastKind ?? 'なし'} ${proof.identityRefusalLastErrorCode ?? ''}）` +
		hopPeaksText(proof.hopPeaks) +
		`・PCM writer破棄${counterText(proof.pcmWriterDroppedBlocks ?? undefined)}` +
		notEvaluatedPendingText(verdict, notEvaluatedPending)
	);
}

/** Pending-age evidence for the proof line: measured age,
 * deadline and episode/expiry counters. An unobserved
 * not-evaluated state reads 継続不明 (never a fabricated
 * fresh age, never merged into 不明), and past episodes'
 * expiry counters stay readable after recovery. */
function notEvaluatedPendingExpired(
	pending: StudioAudioShareNotEvaluatedPending | null | undefined,
): boolean {
	if (pending == null) return false;
	if (pending.expired === true) return true;
	// Age past the deadline is expiry even when a held
	// pending object was captured before its expired flag
	// flipped: the missing-report warning/chip read it as
	// merely unreported instead of the named timeout.
	const deadlineMs =
		Number.isFinite(pending.deadlineMs) && pending.deadlineMs > 0
			? pending.deadlineMs
			: STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS;
	return (
		pending.ageMs != null &&
		(!Number.isFinite(pending.ageMs) || pending.ageMs < 0 || pending.ageMs > deadlineMs)
	);
}

function notEvaluatedPendingText(
	verdict: StudioAudioShareProofVerdict,
	pending: StudioAudioShareNotEvaluatedPending | null | undefined,
): string {
	const isPendingVerdict = verdict === 'not-evaluated' || verdict === 'not-evaluated-expired';
	if (pending == null) {
		return isPendingVerdict
			? `・未評価継続不明・未評価期限${STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS}ms`
			: '';
	}
	if (!isPendingVerdict && pending.ageMs == null && (pending.episodes ?? 0) === 0 && (pending.expiries ?? 0) === 0) return '';
	const ageText =
		pending.ageMs == null
			? 'なし'
			: Number.isFinite(pending.ageMs)
				? `${Math.round(pending.ageMs)}ms`
				: '不明（時刻ずれ）';
	return (
		`・未評価継続${ageText}・未評価期限${pending.deadlineMs}ms` +
		`・未評価満了${counterText(pending.expiries)}回・未評価エピソード${counterText(pending.episodes)}回`
	);
}

/** Suppression verdict judged against its own evidence,
 * for every surface: the verdict word alone is not proof.
 * Signal-proven needs excluded ids, a would-have-sounded
 * route, an audible episode peak and a direct track in
 * force; structural needs an exclusion in force; none must
 * deny every exclusion and audible peak; an absent/invalid
 * verdict beside suppression evidence is unproven. A stale
 * or age-unmeasured report downgrades every claim (none
 * included: an old "none" hides a suppression that started
 * since) to unproven with the last verdict as evidence.
 * Main already reconciles complete reports; this keeps a
 * partial/legacy tuple from reading proven on any surface. */
export function studioSuppressionVerdictState(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): {verdict: string; unproven: boolean; expired: boolean; ageUnmeasured: boolean} {
	if (proof == null) {
		return {verdict: '不明', unproven: true, expired: false, ageUnmeasured: true};
	}
	const expired = studioSuppressionReportExpired(proof, snapshotAgeMs);
	const ageUnmeasured = studioSuppressionReportAgeMs(proof, snapshotAgeMs) == null;
	if (proof.suppressionReason === 'suppression-report-missing') {
		// Main-synthesized no-report placeholder carrying the
		// wanted/not-evaluated episode: suppression itself is
		// unknown (no engine report), never a none claim and
		// never an unproven doubling warning on its own.
		return {verdict: '不明（報告なし）', unproven: true, expired, ageUnmeasured};
	}
	const reported = proof.suppressionVerdict;
	const ids = proof.suppressedSourceIds ?? [];
	const routes = proof.suppressedRoutes;
	const episodePeak = proof.suppressedEpisodePeakDb;
	const windowPeak = proof.suppressedPeakDb;
	// Absent evidence is unknown (partial/legacy tuple),
	// explicit contradictory evidence is inconsistency:
	// only the latter downgrades on evidence grounds.
	const directKnownAbsent =
		proof.screenShareDirect === false &&
		proof.audioShareDirectLive === false &&
		proof.audioShareSuppressed === false;
	// A proven verdict also needs MEASURED in-force evidence:
	// a legacy tuple with the exclusion lists unreported
	// (absent) is unproven, never proven on the word alone
	// (06 audit 2026-12-18: it read 抑止中 with no evidence).
	const inForceMeasured = proof.audioShareSuppressed === true || ids.length > 0;
	const evidenceConsistent =
		reported === 'signal-proven'
			? inForceMeasured &&
				!(proof.suppressedSourceIds != null && ids.length === 0) &&
				!(routes != null && routes <= 0) &&
				!(episodePeak != null && episodePeak <= -70) &&
				!directKnownAbsent
			: reported === 'structural'
				? inForceMeasured &&
					!directKnownAbsent &&
					!(
						proof.suppressedSourceIds != null &&
						ids.length === 0 &&
						proof.audioShareSuppressed === false
					)
				: reported === 'none'
					? ids.length === 0 &&
						proof.audioShareSuppressed !== true &&
						(routes ?? 0) === 0 &&
						(episodePeak == null || episodePeak <= -70) &&
						(windowPeak == null || windowPeak <= -70)
					: reported === 'unproven';
	if (!evidenceConsistent || expired || ageUnmeasured) {
		const why = expired
			? '古い報告'
			: ageUnmeasured
				? '鮮度未測定'
				: '証拠矛盾';
		return {
			verdict: `unproven（${why}・最終判定 ${reported ?? '不明'}）`,
			unproven: true,
			expired,
			ageUnmeasured,
		};
	}
	return {verdict: reported as string, unproven: reported === 'unproven', expired, ageUnmeasured};
}

/**
 * Whether the normal-UI 抑止中 chip may show (04 ruling
 * 2026-12-18): only a suppression whose verdict is proven
 * against its own evidence AND in force. The old chip also
 * fired on the unproven branch and on any non-'none' verdict
 * word, so an unproven/stale/contradictory tuple read
 * 抑止中 — a false claim. Unproven suppression is a warning
 * badge reason instead, never this chip; 'none' and an
 * absent report show nothing.
 */
export function studioSuppressionChipVisible(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): boolean {
	if (proof == null) return false;
	const {verdict, unproven} = studioSuppressionVerdictState(proof, snapshotAgeMs);
	if (unproven) return false;
	if (verdict !== 'signal-proven' && verdict !== 'structural') return false;
	// In force must be measured, never inferred from absence:
	// a legacy tuple whose exclusion lists are unreported
	// (absent, not measured-empty) beside a proven verdict
	// used to read 抑止中 on no in-force evidence at all
	// (06 audit 2026-12-18). Absent evidence shows nothing;
	// unproven suppression is the warning badge's reason.
	return proof.audioShareSuppressed === true || (proof.suppressedSourceIds?.length ?? 0) > 0;
}

/**
 * One-line same-output suppression diagnostics for settings:
 * the verdict previously reached only the mixer chip title,
 * so with the mixer hidden there was no surface showing
 * proven vs unproven doubling prevention. Absent peak reads
 * 不明 (unmeasured), -120 reads measured silence; a stale
 * snapshot names its verdict as old evidence.
 */
export function formatStudioSuppression(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
): string {
	if (proof == null) return '画面共有抑止 不明（エンジン状態未取得）';
	const peakText = (value: number | null | undefined): string =>
		value == null || !Number.isFinite(value)
			? '不明'
			: value <= -120
				? '無音（測定）'
				: `${value.toFixed(1)}dB`;
	const {verdict, expired} = studioSuppressionVerdictState(proof, snapshotAgeMs);
	const effectiveReportAgeMs = studioSuppressionReportAgeMs(proof, snapshotAgeMs);
	return (
		`画面共有抑止 ${verdict}${proof.suppressionReason ? `（${proof.suppressionReason}）` : ''}` +
		(expired ? '・報告が古い（現在値ではない）' : '') +
		`・報告鮮度${effectiveReportAgeMs != null && Number.isFinite(effectiveReportAgeMs) ? `${Math.round(effectiveReportAgeMs)}ms` : '不明'}` +
		`・対象${proof.suppressedSourceIds == null ? '不明' : proof.suppressedSourceIds.length > 0 ? proof.suppressedSourceIds.join('・') : 'なし'}` +
		`・経路${counterText(proof.suppressedRoutes)}` +
		`・ピーク 直近${peakText(proof.suppressedPeakDb)}/エピソード${peakText(proof.suppressedEpisodePeakDb)}` +
		`・世代${counterText(proof.suppressionGeneration)}・報告${counterText(proof.suppressionReportSeq)}` +
		`・開始${counterText(proof.suppressionStartedEvents)}回・解除${counterText(proof.suppressionReleasedEvents)}回・未証明${counterText(proof.suppressionUnprovenEvents)}回・重なり除外${proof.overlapExcluded == null ? '不明' : proof.overlapExcluded ? '停止中' : '解除'}（開始${counterText(proof.overlapExcludedStartedEvents)}回・解除${counterText(proof.overlapExcludedReleasedEvents)}回）・retiring source ${proof.retiringCaptureSource ?? 'なし'}・件数${counterText(proof.retiringCaptureCount)}・reaped${counterText(proof.retiringCaptureReapedEvents)}回・pending${proof.retiringCapturePendingMs == null ? 'なし' : `${Math.round(proof.retiringCapturePendingMs / 1000)}秒`}・無送信${(proof.retiringNoSendSources ?? []).join('・') || 'なし'}・episode${counterText(proof.retiringEpisodeEvents)}・満了${counterText(proof.retiringExpiryEvents)}・回復${counterText(proof.retiringRecoveryEvents)}・旧世代破棄${counterText(proof.retiringDiscardedEvents)}件・古い報告破棄${counterText(proof.suppressionStaleReportsDiscarded)}回・不完全報告破棄${counterText(proof.suppressionIncompleteReportsDiscarded)}回`
	);
}

/**
 * Warning text for a wanted share whose separation proof
 * actually evaluated and blocked, or whose proof report went
 * stale while wanted (named unproven, never dressed as the
 * last verdict). A missing reason still warns (named by code)
 * instead of hiding the stop; a proven / not-evaluated /
 * unknown verdict never warns here (unknown stays readable in
 * diagnostics, not a badge).
 */
export function studioAudioShareProofWarning(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
	notEvaluatedPending?: StudioAudioShareNotEvaluatedPending | null,
): string | null {
	// Wanted comes from the main single snapshot only; no
	// local enabled fallback. Measured idle never warns
	// (fresh report). Unknown-wanted episodes expire by name
	// in diagnostics, never as a mixer idle warning.
	// Measured idle never warns, fresh or stale: a report
	// that aged out while the share was idle (engine stopped
	// with the call) is not a wanted share losing proof.
	// The stale branch below used to warn proof-report-stale
	// for exactly that idle stop.
	if (studioAudioShareWantedState(proof) === 'idle') {
		return null;
	}
	if (proof == null) {
		if (
			notEvaluatedPendingExpired(notEvaluatedPending) &&
			notEvaluatedPending?.wantedState === 'wanted'
		) {
			return '分離証明未証明: 未評価が期限満了（proof-not-evaluated-timeout）・エンジン状態未取得（proof-report-missing）';
		}
		return null;
	}
	const verdict = studioAudioShareProofVerdict(proof, snapshotAgeMs, notEvaluatedPending?.ageMs, notEvaluatedPending?.expired === true);
	if (verdict === 'stale') {
		return '分離証明未証明: 報告が古い（proof-report-stale）';
	}
	if (verdict === 'not-evaluated-expired') {
		if (
			studioAudioShareWantedState(proof) !== 'wanted' &&
			notEvaluatedPending?.wantedState !== 'wanted'
		) {
			return null;
		}
		return '分離証明未証明: 未評価が期限満了（proof-not-evaluated-timeout）';
	}
	if (verdict === 'unknown') {
		if (studioAudioShareWantedState(proof) !== 'wanted') return null;
		// Wanted but no verdict fields at all (partial
		// tuple): named unproven, never silent. The
		// tracker deadline above bounds how long this
		// pending state may last before the timeout name.
		return '分離証明未証明: 判定報告が不完全（proof-report-incomplete）';
	}
	if (verdict !== 'blocked') return null;
	const reason =
		typeof proof.audioShareProofReason === 'string' && proof.audioShareProofReason !== ''
			? proof.audioShareProofReason
			: typeof proof.audioShareProofCode === 'string'
				? proof.audioShareProofCode
				: '理由不明';
	return `音声共有停止: ${reason}`;
}

/**
 * Structured 音声デバッグ section for the aggregated proof
 * labels (2026-12-18 aggregation): verdicts/codes/counters/
 * ages only, so the popup sanitizer renders the judgment
 * verbatim instead of collapsing preformatted Japanese lines
 * (chip/proof/suppression) to `other`. Free-text proof
 * reason and source ids never enter: the blocked code names
 * the stop, suppressed/retiring sources ride as counts.
 * Absent counters stay undefined (dropped, never a
 * fabricated 0); unmeasured ages stay null.
 */
export function studioAudioShareProofDebugSection(
	proof: StudioAudioShareProofState | null | undefined,
	snapshotAgeMs = 0,
	notEvaluatedPending?: StudioAudioShareNotEvaluatedPending | null,
): Record<string, unknown> {
	const suppression = studioSuppressionVerdictState(proof, snapshotAgeMs);
	const roundAge = (ageMs: number | null): number | null =>
		ageMs == null ? null : Number.isFinite(ageMs) ? Math.round(ageMs) : Number.POSITIVE_INFINITY;
	return {
		proofVerdict: studioAudioShareProofVerdict(
			proof,
			snapshotAgeMs,
			notEvaluatedPending?.ageMs,
			notEvaluatedPending?.expired === true,
		),
		proofCode: proof?.audioShareProofCode ?? null,
		proofShareable: proof?.audioShareProofShareable ?? null,
		wantedState:
			proof == null ? (notEvaluatedPending?.wantedState ?? 'unknown') : studioAudioShareWantedState(proof),
		proofEvaluations: proof?.audioShareProofEvaluations,
		proofBlockedEvents: proof?.audioShareProofBlockedEvents,
		proofResumedEvents: proof?.audioShareProofResumedEvents,
		proofAgeMs: roundAge(studioAudioShareProofAgeMs(proof, snapshotAgeMs)),
		reportAgeMs: roundAge(studioSuppressionReportAgeMs(proof, snapshotAgeMs)),
		proofStaleEvents: proof?.audioShareProofStaleEvents,
		spawnAttempts: proof?.audioShareSpawnAttempts,
		spawnFailures: proof?.audioShareSpawnFailures,
		proofGeneration: proof?.audioShareProofGeneration,
		proofDiscardedEvents: proof?.audioShareProofDiscardedEvents,
		engineGeneration: proof?.engineGeneration,
		captureLive: proof?.audioShareCaptureLive ?? null,
		captureStopping: proof?.audioShareCaptureStopping ?? null,
		proofStopEvents: proof?.audioShareProofStopEvents,
		proofEpisode: proof?.audioShareProofEpisode,
		directPcmDroppedEvents: proof?.shareDirectPcmDroppedEvents,
		discordSharePcmDroppedEvents: proof?.discordSharePcmDroppedEvents,
		notEvaluatedAgeMs: roundAge(notEvaluatedPending?.ageMs ?? null),
		notEvaluatedDeadlineMs: notEvaluatedPending?.deadlineMs,
		notEvaluatedExpired: notEvaluatedPending?.expired ?? null,
		notEvaluatedEpisodes: notEvaluatedPending?.episodes,
		notEvaluatedExpiries: notEvaluatedPending?.expiries,
		suppressionVerdict: proof?.suppressionVerdict ?? null,
		suppressionUnproven: suppression.unproven,
		suppressionReportExpired: suppression.expired,
		suppressionAgeUnmeasured: suppression.ageUnmeasured,
		suppressionReason: proof?.suppressionReason ?? null,
		screenShareDirect: proof?.screenShareDirect ?? null,
		audioShareDirectLive: proof?.audioShareDirectLive ?? null,
		audioShareSuppressed: proof?.audioShareSuppressed ?? null,
		suppressedCount: proof?.suppressedSourceIds?.length ?? null,
		suppressedRoutes: proof?.suppressedRoutes,
		suppressedPeakDb: proof?.suppressedPeakDb ?? null,
		suppressedEpisodePeakDb: proof?.suppressedEpisodePeakDb ?? null,
		suppressionGeneration: proof?.suppressionGeneration,
		suppressionReportSeq: proof?.suppressionReportSeq,
		suppressionStartedEvents: proof?.suppressionStartedEvents,
		suppressionReleasedEvents: proof?.suppressionReleasedEvents,
		suppressionUnprovenEvents: proof?.suppressionUnprovenEvents,
		overlapExcluded: proof?.overlapExcluded ?? null,
		overlapExcludedStartedEvents: proof?.overlapExcludedStartedEvents,
		overlapExcludedReleasedEvents: proof?.overlapExcludedReleasedEvents,
		retiringCount: proof?.retiringCaptureCount,
		retiringReapedEvents: proof?.retiringCaptureReapedEvents,
		retiringPendingMs: proof?.retiringCapturePendingMs ?? null,
		retiringNoSendCount: proof?.retiringNoSendSources?.length ?? null,
		retiringEpisodeEvents: proof?.retiringEpisodeEvents,
		retiringExpiryEvents: proof?.retiringExpiryEvents,
		retiringRecoveryEvents: proof?.retiringRecoveryEvents,
		retiringDiscardedEvents: proof?.retiringDiscardedEvents,
		suppressionStaleReportsDiscarded: proof?.suppressionStaleReportsDiscarded,
		suppressionIncompleteReportsDiscarded: proof?.suppressionIncompleteReportsDiscarded ?? null,
		snapshotAgeMs: Number.isFinite(snapshotAgeMs) ? Math.round(snapshotAgeMs) : null,
	};
}

/**
 * Outcome of the diagnostics read hop itself (engineStatus
 * IPC). The read has its own owner, deadline and counters:
 * a hung/failed read is a named state, and a last-known proof
 * shown under it is labelled as such instead of posing as
 * current. 'pending' (never read) and 'absent-bridge' (no
 * desktop bridge) are distinct from a failed read.
 */
export interface StudioBridgeDiagnosticsReadState {
	readonly status: 'pending' | 'ok' | 'absent-bridge' | 'failed' | 'timeout';
	readonly lastReadAtMs: number | null;
	/** Monotonic receipt time of the last successful read:
	 * freshness is judged on this clock, so wall steps
	 * neither extend nor pre-expire a held snapshot.
	 * Absent = legacy read state (wall fallback). */
	readonly lastReadMonoMs?: number | null;
	readonly lastError?: string | null;
	readonly attempts: number;
	readonly failures: number;
	readonly timeouts: number;
	readonly discardedLate: number;
	/** Ticks that found no desktop bridge at all. */
	readonly absentChecks?: number;
	/** Times a previously-ok read crossed the freshness
	 * window without a newer successful read. */
	readonly staleReads?: number;
}

/** A read that succeeded once does not stay fresh: past the
 * report freshness window (or with a missing/future success
 * timestamp) it is expired evidence with a named state, even
 * if no later read has failed yet (throttled timers, hung
 * in-flight read behind the last success). */
/** Age of the last successful read on the monotonic clock
 * when both stamps exist; wall only as the legacy fallback.
 * Null = unmeasured; Infinity = clock skew (expired). */
export function studioBridgeDiagnosticsReadAgeMs(
	read: StudioBridgeDiagnosticsReadState | null | undefined,
	nowMs: number,
	nowMonoMs?: number,
): number | null {
	if (read == null) return null;
	if (read.lastReadMonoMs != null && nowMonoMs != null) {
		const age = nowMonoMs - read.lastReadMonoMs;
		return Number.isFinite(age) && age >= 0 ? age : Number.POSITIVE_INFINITY;
	}
	const at = read.lastReadAtMs;
	if (at == null || !Number.isFinite(at) || at <= 0) return null;
	return at > nowMs ? Number.POSITIVE_INFINITY : nowMs - at;
}

export function studioBridgeDiagnosticsReadExpired(
	read: StudioBridgeDiagnosticsReadState | null | undefined,
	nowMs: number,
	nowMonoMs?: number,
): boolean {
	if (read == null || read.status !== 'ok') return false;
	const age = studioBridgeDiagnosticsReadAgeMs(read, nowMs, nowMonoMs);
	return age == null || age > STUDIO_SUPPRESSION_REPORT_FRESH_MS;
}

/**
 * Fresh counter reads that bypass the published state
 * snapshots. The voice-send snapshot only refreshes on publish
 * transitions and (while Master is claimed) the watchdog, so
 * during exactly the stalls diagnostics exist for — reconcile
 *滞留, probe reject before any claim, gate-open failure — the
 * snapshot froze and the settings line showed stale ages and
 * counts. The module counters are the owner; read them live.
 * A fresh publish read of null (no live handle) wins over a
 * frozen snapshot's counters for the same reason.
 */
export interface StudioBridgeDiagnosticsFresh {
	readonly reconcileCounters?: StudioBridgeReconcileCounters;
	readonly activationCounters?: StudioMasterActivationCounters;
	readonly shareActivationCounters?: StudioMasterActivationCounters;
	readonly gateOpenProofCounters?: StudioGateOpenProofCounters;
	readonly publishCounters?: StudioBridgePublishCounters | null;
	/** Separation proof from engineStatus(); undefined = not
	 * read yet, null = read but no suppression state reported. */
	readonly shareProof?: StudioAudioShareProofState | null;
	readonly shareProofRead?: StudioBridgeDiagnosticsReadState;
	/** Tracker observation for the wanted-but-unevaluated
	 * deadline; absent reads 継続不明, never fresh. */
	readonly notEvaluatedPending?: StudioAudioShareNotEvaluatedPending | null;
	/** Gate-ack owner+renderer counters read live from
	 * StudioVoiceGate; absent/null = 不明, never zero-filled. */
	readonly gateAckState?: StudioVoiceGateAckState | null;
	readonly nowMs?: number;
	/** Monotonic now for snapshot/read freshness. */
	readonly nowMonoMs?: number;
}

function ageText(atMs: number | null | undefined, nowMs: number): string {
	if (atMs == null || !Number.isFinite(atMs) || atMs <= 0) return '未証明';
	// A future timestamp is clock skew, not a fresh 0 ms proof.
	if (atMs > nowMs) return '不明（時刻ずれ）';
	return `${nowMs - atMs}ms前`;
}

/** Age of a published snapshot: frozen mode/reason lines carry
 * their update age so an old claim cannot pose as current. */
function snapshotAgeText(publishedAtMs: number | null | undefined, nowMs: number): string {
	if (publishedAtMs == null || !Number.isFinite(publishedAtMs) || publishedAtMs <= 0) {
		return '状態更新時刻不明';
	}
	if (publishedAtMs > nowMs) return '状態更新不明（時刻ずれ）';
	return `状態${nowMs - publishedAtMs}ms前更新`;
}

function activationText(
	label: string,
	counters: StudioMasterActivationCounters | undefined,
): string {
	return counters != null
		? `${label} 試行${counterText(counters.attempts)}=証明${counterText(counters.proofs)}+試行内失敗${counterText(counters.failures)}+中断${counterText(counters.aborts)}+進行中${counterText(counters.inProgress)}` +
				`・試行外失敗${counterText(counters.outsideFailures)}・試行外中断${counterText(counters.outsideAborts)}` +
				(counters.failuresByReason != null && Object.keys(counters.failuresByReason).length > 0
					? `・失敗内訳[${Object.entries(counters.failuresByReason).map(([k, v]) => `${k}:${v}`).join(',')}]`
					: '') +
				(counters.outsideFailuresByReason != null && Object.keys(counters.outsideFailuresByReason).length > 0
					? `・試行外内訳[${Object.entries(counters.outsideFailuresByReason).map(([k, v]) => `${k}:${v}`).join(',')}]`
					: '') +
				(counters.abortsByReason != null && Object.keys(counters.abortsByReason).length > 0
					? `・中断内訳[${Object.entries(counters.abortsByReason).map(([k, v]) => `${k}:${v}`).join(',')}]`
					: '') +
				(counters.outsideAbortsByReason != null && Object.keys(counters.outsideAbortsByReason).length > 0
					? `・試行外中断内訳[${Object.entries(counters.outsideAbortsByReason).map(([k, v]) => `${k}:${v}`).join(',')}]`
					: '') +
				`・probe timeout${counterText(counters.probeTimeouts)}・reject${counterText(counters.probeFailures)}` +
				(counters.lastProbeFailureReason ? `（${counters.lastProbeFailureReason}）` : '')
		: `${label} 不明`;
}

function validText(value: boolean | null | undefined): string {
	return value === true ? '正常' : value === false ? '異常' : '不明';
}

function rateText(value: number | null | undefined): string {
	return value != null && Number.isFinite(value) && value > 0 ? `${Math.round(value)}Hz` : '不明';
}

/** PCM/worklet/sender actuals for one bus: the .40
 * crackle/no-send/input-0 split needs frames, silence,
 * rate/jitter/gap, worklet draw/render/underrun, destination
 * and sender LOCAL-egress bytes (not SFU receipt) on the
 * settings surface, not only sender-proof age.
 * Absent reads 不明, distinct from measured 0. */
function pcmEvidenceText(
	label: string,
	state: {
		readonly pcmFrames?: number;
		readonly pcmSilentFrames?: number;
		readonly pcmNonSilentFrames?: number;
		readonly pcmAudibleFrames?: number;
		readonly pcmPeak?: number;
		readonly pcmRecentPeak?: number;
		readonly pcmPeakBuckets?: ReadonlyArray<number>;
		readonly fedAudibleFrames?: number;
		readonly fedPeak?: number;
		readonly fedPeakBuckets?: ReadonlyArray<number>;
		readonly workletDrawnAudibleFrames?: number | null;
		readonly workletDrawnPeak?: number | null;
		readonly pcmNonFiniteSamples?: number;
		readonly pcmRateHz?: number | null;
		readonly pcmRateValid?: boolean | null;
		readonly pcmJitterValid?: boolean | null;
		readonly pcmInvalidJitterGaps?: number;
		readonly pcmGapsOver50Ms?: number;
		readonly pcmMaxGapMs?: number;
		readonly pcmLastGapMs?: number;
		readonly workletDrawnFrames?: number | null;
		readonly workletDrawnNonSilentFrames?: number | null;
		readonly workletRenderedFrames?: number | null;
		readonly workletRenderedAudibleFrames?: number | null;
		readonly workletRenderedPeak?: number | null;
		readonly workletUnderrunFrames?: number | null;
		readonly workletProcessFrames?: number | null;
		readonly destinationTrackMuted?: boolean | null;
		readonly contextCurrentTimeSec?: number | null;
		readonly contextSampleRate?: number | null;
		readonly senderMeasuredBitrateBps?: number | null;
		readonly senderRedNegotiated?: boolean | null;
		readonly publishChannelCapBps?: number | null;
		readonly publishMaxBitrateBps?: number | null;
		readonly publishRed?: boolean | null;
		readonly publishForceStereo?: boolean | null;
		readonly publishDegraded?: ReadonlyArray<string> | null;
	},
	senderLocalEgressBytesSent: number | null | undefined,
	senderLocalEgressPacketsSent: number | null | undefined,
): string {
	return (
		`${label}PCM フレーム${counterText(state.pcmFrames)}・無音${counterText(state.pcmSilentFrames)}・非無音${counterText(state.pcmNonSilentFrames)}・有音${counterText(state.pcmAudibleFrames)}・peak${state.pcmPeak == null ? '不明' : state.pcmPeak.toFixed(4)}・直近peak${state.pcmRecentPeak == null ? '不明' : state.pcmRecentPeak.toFixed(4)}・peakバケット[${state.pcmPeakBuckets?.join('/') ?? '不明'}]・fed有音${counterText(state.fedAudibleFrames)}・fedPeak${state.fedPeak == null ? '不明' : state.fedPeak.toFixed(4)}・fedバケット[${state.fedPeakBuckets?.join('/') ?? '不明'}]・非有限${counterText(state.pcmNonFiniteSamples)}` +
		`・rate ${rateText(state.pcmRateHz)}（${validText(state.pcmRateValid)}）・context ${rateText(state.contextSampleRate)}` +
		`・jitter ${validText(state.pcmJitterValid)}・不正gap${counterText(state.pcmInvalidJitterGaps)}・50ms超gap${counterText(state.pcmGapsOver50Ms)}・最大gap${msText(state.pcmMaxGapMs)}・直近gap${msText(state.pcmLastGapMs)}` +
		`・worklet process${counterText(state.workletProcessFrames ?? undefined)}・drawn${counterText(state.workletDrawnFrames ?? undefined)}・drawn非無音${counterText(state.workletDrawnNonSilentFrames ?? undefined)}・drawn有音${counterText(state.workletDrawnAudibleFrames ?? undefined)}・drawnPeak${state.workletDrawnPeak == null ? '不明' : state.workletDrawnPeak.toFixed(4)}・rendered${counterText(state.workletRenderedFrames ?? undefined)}・rendered有音${counterText(state.workletRenderedAudibleFrames ?? undefined)}・renderedPeak${state.workletRenderedPeak == null ? '不明' : state.workletRenderedPeak.toFixed(3)}・underrun${counterText(state.workletUnderrunFrames ?? undefined)}` +
		`・destination ${state.destinationTrackMuted == null ? '不明' : state.destinationTrackMuted ? 'muted' : 'live'}・contextClock ${state.contextCurrentTimeSec == null ? '不明' : `${state.contextCurrentTimeSec.toFixed(2)}s`}` +
		`・sender local-egress bytes${counterText(senderLocalEgressBytesSent ?? undefined)}・packets${counterText(senderLocalEgressPacketsSent ?? undefined)}（SFU受信確認ではない）` +
		(state.publishMaxBitrateBps === undefined
			? ''
			: `・送信plan 上限${state.publishChannelCapBps == null ? '不明' : `${Math.round(state.publishChannelCapBps / 1000)}kbps`}・maxBitrate${state.publishMaxBitrateBps == null ? '不明' : `${Math.round(state.publishMaxBitrateBps / 1000)}kbps`}・RED要求${state.publishRed == null ? '不明' : state.publishRed ? 'ON' : 'OFF'}・RED実態${state.senderRedNegotiated == null ? '不明' : state.senderRedNegotiated ? 'ON' : 'OFF'}・stereo${state.publishForceStereo == null ? '不明' : state.publishForceStereo ? 'ON' : 'OFF'}・劣化${state.publishDegraded == null || state.publishDegraded.length === 0 ? 'なし' : state.publishDegraded.join('>')}・実測${state.senderMeasuredBitrateBps == null ? '不明' : `${Math.round(state.senderMeasuredBitrateBps / 1000)}kbps`}`)
	);
}

function totalText(values: ReadonlyArray<number | null | undefined>): string {
	return values.every((value) => value != null && Number.isInteger(value) && value >= 0)
		? String(values.reduce<number>((sum, value) => sum + (value as number), 0))
		: '不明';
}

/** Gate ack: renderer IPC-hop counters (14) + main owner
 * counters (13), last ack age, lastError and the desired
 * snapshot. These existed in StudioVoiceGate/main but
 * reached no settings surface, so a gate stuck closed
 * (no-send) could not be split from PCM/sender failure. */
function gateAckText(
	state: StudioVoiceGateAckState | null | undefined,
	nowMs: number,
): string {
	if (state == null) return 'gate ack 不明';
	const c = state.counters;
	const o = state.ownerCounters;
	const ackAge =
		state.lastAckAtMs == null
			? 'なし'
			: !Number.isFinite(state.lastAckAtMs) || state.lastAckAtMs <= 0
				? '不明'
				: state.lastAckAtMs > nowMs
					? '不明（時刻ずれ）'
					: `${nowMs - state.lastAckAtMs}ms前`;
	return (
		`gate ack ${state.failed ? '失敗（無送信）' : '正常'}・owner失敗${state.ownerFailed ? 'あり' : 'なし'}・transport未証明${state.transportUnproven ? 'あり' : 'なし'}` +
		`・最終ack ${ackAge}・lastError ${state.lastError ?? 'なし'}` +
		`・desired mute${state.desired.voiceSendMuted ? '閉' : '開'}/PTT${state.desired.pushToTalkGated ? '閉' : '開'}/block${state.desired.masterSendBlocked ? '閉' : '開'}/再生経路${state.desired.playbackRoute}` +
		(state.acked == null
			? '・acked なし'
			: `・acked mute${state.acked.voiceSendMuted ? '閉' : '開'}/PTT${state.acked.pushToTalkGated ? '閉' : '開'}/block${state.acked.masterSendBlocked ? '閉' : '開'}`) +
		`・renderer 報告${counterText(c.reports)}・IPC試行${counterText(c.attempts)}・成功${counterText(c.successes)}・失敗${counterText(c.failures)}・置換${counterText(c.supersededReports)}・回復${counterText(c.recoveries)}・部分報告${counterText(c.partialReports)}・採用field${counterText(c.adoptedFields)}・explicit不明報告${counterText(c.unknownExplicitReports)}・PTT不明報告${counterText(c.unknownPushToTalkReports)}・採用開PTT期限満了${counterText(c.adoptedOpenPushToTalkExpirations)}・合流報告${counterText(c.coalescedReports)}・期限満了${counterText(c.deadlineExpirations)}・gate遷移${counterText(c.gateTransitions)}（閉${counterText(c.gateCloses)}/開${counterText(c.gateOpens)}）` +
		(o == null
			? '・owner 不明'
			: `・owner 試行${counterText(o.attempts)}・成功${counterText(o.successes)}・失敗${counterText(o.failures)}・engine停止${counterText(o.engineStopped)}・回復${counterText(o.recoveries)}・置換${counterText(o.superseded)}・暫定巻戻し${counterText(o.provisionalRollbacks)}・古いengine ack${counterText(o.staleEngineAcks)}・gateSeq逆行${counterText(o.gateSeqRegressions)}・合流報告${counterText(o.coalescedReports)}・期限満了${counterText(o.deadlineExpirations)}・証明破棄${counterText(o.proofDiscards)}・spawn失敗${counterText(o.spawnFailures)}・spawn再試行${counterText(o.spawnRetries)}`)
	);
}

function readStateText(read: StudioBridgeDiagnosticsReadState, nowMs: number, nowMonoMs?: number): string {
	const statusText =
		read.status === 'ok'
			? studioBridgeDiagnosticsReadExpired(read, nowMs, nowMonoMs)
				? '期限満了（古い取得値・diagnostics-read-stale）'
				: '取得済み'
			: read.status === 'pending'
				? '未取得'
				: read.status === 'absent-bridge'
					? 'ブリッジ不在'
					: read.status === 'timeout'
						? '期限満了（engine-status-timeout）'
						: `取得失敗${read.lastError ? `（${read.lastError}）` : ''}`;
	const readAgeMs = studioBridgeDiagnosticsReadAgeMs(read, nowMs, nowMonoMs);
	const lastRead =
		readAgeMs == null
			? 'なし'
			: Number.isFinite(readAgeMs)
				? `${Math.round(readAgeMs)}ms前`
				: '不明（時刻ずれ）';
	return (
		`診断取得 ${statusText}・最終取得${lastRead}` +
		`・試行${counterText(read.attempts)}・失敗${counterText(read.failures)}` +
		`・期限満了${counterText(read.timeouts)}・遅延破棄${counterText(read.discardedLate)}` +
		`・ブリッジ不在確認${counterText(read.absentChecks)}・古い取得${counterText(read.staleReads)}`
	);
}

/**
 * Bridge diagnostics formatting for settings: reconcile
 * stagnation/deadline, probe timeout/reject, publish
 * timeout, gate-open proof and separation-proof counters.
 * These counters existed in state but reached no UI, so a
 * stalled reconcile or a rejecting sender probe was invisible
 * exactly when the user needed the reason. Unmeasured values
 * read 不明/未証明, never 0; success words come only from
 * counted proof signals, never from intent; stale snapshots
 * and failed reads are named, never shown as fresh.
 */
export function formatStudioBridgeDiagnostics(
	voice: StudioVoiceSendState,
	share: StudioShareDirectState,
	fresh?: StudioBridgeDiagnosticsFresh,
): string {
	const nowMs = fresh?.nowMs ?? Date.now();
	const reconcile = fresh?.reconcileCounters ?? share.reconcileCounters ?? voice.reconcileCounters;
	const publish =
		fresh != null && 'publishCounters' in fresh
			? fresh.publishCounters
			: (share.publishCounters ?? voice.publishCounters);
	const activation = fresh?.activationCounters ?? voice.activationCounters;
	const shareActivation = fresh?.shareActivationCounters ?? share.activationCounters;
	const gate = fresh?.gateOpenProofCounters ?? voice.gateOpenProofCounters;
	const read = fresh?.shareProofRead;
	// How long the renderer has held the proof snapshot since
	// the last successful read: added to the report age inside
	// it, so a frozen snapshot expires instead of posing fresh.
	// Held-snapshot age on the monotonic clock: wall steps
	// used to freeze a stale proof as fresh (step back) or
	// expire a fresh one (step forward).
	const readAgeMs = studioBridgeDiagnosticsReadAgeMs(read, nowMs, fresh?.nowMonoMs);
	const snapshotAgeMs =
		read == null ? 0 : (readAgeMs ?? (fresh?.shareProof != null ? Number.POSITIVE_INFINITY : 0));
	const readExpired = studioBridgeDiagnosticsReadExpired(read, nowMs, fresh?.nowMonoMs);
	const lastKnownSuffix =
		read != null &&
		(readExpired || (read.status !== 'ok' && read.status !== 'pending'))
			? '（最終取得値・現在値ではない）'
			: '';
	let proofPart: string;
	let suppressionPart: string;
	if (fresh == null || !('shareProof' in fresh)) {
		proofPart = '分離証明 不明（未取得）';
		suppressionPart = '画面共有抑止 不明（未取得）';
	} else if (fresh.shareProof == null) {
		// No proof value at all: name why (never read / no
		// bridge / read failed / read ok but nothing reported)
		// instead of one merged unknown.
		const why =
			read == null || read.status === 'pending'
				? '未取得'
				: read.status === 'absent-bridge'
					? 'ブリッジ不在'
					: read.status === 'timeout'
						? '取得期限満了'
						: read.status === 'failed'
							? `取得失敗${read.lastError ? `: ${read.lastError}` : ''}`
							: readExpired
								? '取得期限満了（古い取得値）'
								: '報告なし';
		proofPart =
			`分離証明 不明（${why}）` +
			(notEvaluatedPendingExpired(fresh.notEvaluatedPending)
				? '・未評価期限満了（proof-not-evaluated-timeout）'
				: fresh.notEvaluatedPending?.ageMs != null
					? '・未評価継続中'
					: '') +
			// Pending-episode counters must reach diagnostics
			// even when the proof snapshot itself is missing:
			// otherwise the expiry evidence vanished exactly
			// when reads started failing.
			notEvaluatedPendingText(
				notEvaluatedPendingExpired(fresh.notEvaluatedPending) ? 'not-evaluated-expired' : 'unknown',
				fresh.notEvaluatedPending,
			);
		suppressionPart = `画面共有抑止 不明（${why}）`;
	} else {
		proofPart =
			formatStudioAudioShareProof(fresh.shareProof, snapshotAgeMs, fresh.notEvaluatedPending) +
			lastKnownSuffix;
		suppressionPart = formatStudioSuppression(fresh.shareProof, snapshotAgeMs) + lastKnownSuffix;
	}
	const parts = [
		`Master ${voice.mode}/${voice.reason}・sender証明 ${ageText(voice.senderProofAtMs, nowMs)}・${snapshotAgeText(voice.publishedAtMs, nowMs)}`,
		`共有 ${share.mode}/${share.reason}・sender証明 ${ageText(share.proofAtMs, nowMs)}・${snapshotAgeText(share.publishedAtMs, nowMs)}`,
		pcmEvidenceText('Master', voice, voice.senderLocalEgressBytesSent, voice.senderLocalEgressPacketsSent),
		pcmEvidenceText('共有', share, share.senderLocalEgressBytesSent, share.senderLocalEgressPacketsSent),
		reconcile != null
			? `reconcile 要求${counterText(reconcile.requested)}・実行${counterText(reconcile.started)}・完了${counterText(reconcile.completed)}・失敗${counterText(reconcile.failed)}・合流${counterText(reconcile.coalesced)}・期限満了${counterText(reconcile.deadlineExpiries)}` +
					`・滞留 実行中${stagnationText(reconcile.runningAgeMs)}/保留${stagnationText(reconcile.pendingAgeMs)}` +
					`・直近${msText(reconcile.lastDurationMs)}・最大${msText(reconcile.maxDurationMs)}・孤児${counterText(reconcile.orphanedHandles)}` +
					`・ゾンビ破棄${counterText(reconcile.zombieDiscards)}/遅延決着${counterText(reconcile.zombieLateSettles)}・期限ドレイン${counterText(reconcile.deadlineDrains)}・待機解放${counterText(reconcile.waiterReleases)}` +
					`・孤児登録${counterText(reconcile.orphanRegistrations)}/停止試行${counterText(reconcile.orphanStopAttempts)}/停止失敗${counterText(reconcile.orphanStopFailures)}/停止成功${counterText(reconcile.orphanStopSuccesses)}` +
					`・listener期限満了${counterText(reconcile.listenerTimeouts)}/配送期限満了${counterText(reconcile.listenerDeliveryTimeouts)}/配送失敗${counterText(reconcile.listenerDeliveryFailures)}/遅延破棄${counterText(reconcile.listenerLateSettles)}` +
					`・listener合流${counterText(reconcile.listenerCoalesced)}・activation合流${counterText(reconcile.activationCoalesced)}・stop失敗${counterText(reconcile.stopFailures)}` +
					`・合流総数${totalText([reconcile.coalesced, reconcile.listenerCoalesced, reconcile.activationCoalesced, publish?.flipCoalesced, publish?.activeCoalesced])}・stop失敗総数${totalText([reconcile.stopFailures, reconcile.orphanStopFailures])}`
			: 'reconcile 不明',
		activationText('Master probe', activation),
		activationText('共有 probe', shareActivation),
		publish != null
			? `publish Master${counterText(publish.masterPublishes)}/共有${counterText(publish.sharePublishes)}・unpublish Master${counterText(publish.masterUnpublishes)}/共有${counterText(publish.shareUnpublishes)}・失敗${counterText(publish.publishFailures)}・期限満了 publish${counterText(publish.publishTimeouts)}/unpublish${counterText(publish.unpublishTimeouts)}/active${counterText(publish.activeTimeouts)}・フリップ合流${counterText(publish.flipCoalesced)}・active合流${counterText(publish.activeCoalesced)}・gate拒否${counterText(publish.gateRefusals)}${publish.lastGateReason ? `（${publish.lastGateReason}）` : ''}${publish.lastPublishFailureReason ? `（${publish.lastPublishFailureReason}）` : ''}`
			: 'publish 不明（ブリッジ未起動）',
		gate != null
			? `gate開放証明 成功${counterText(gate.proofs)}・無言生存${counterText(gate.quietAlive)}・失敗${counterText(gate.failures)}` +
					`・開閉遷移${counterText(gate.churnTransitions)}（閉${counterText(gate.gateCloses)}/開${counterText(gate.gateOpens)}）` +
					`・再証明試行${counterText(gate.reproofAttempts)}・不一致累積${msText(gate.accumulatedOpenMismatchMs)}・開放累積${msText(gate.totalOpenMs)}` +
					`・lastMismatchReason ${gate.lastMismatchReason ?? 'なし'}` +
					(gate.lastFailureReason ? `（${gate.lastFailureReason}）` : '')
			: 'gate開放証明 不明',
		gateAckText(fresh?.gateAckState, nowMs),
		proofPart,
		suppressionPart,
		...(read != null ? [readStateText(read, nowMs, fresh?.nowMonoMs)] : []),
	];
	return parts.join('\n');
}
