// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single post-master voice gate calculation and report.
 *
 * Every path that reports the Master OUT gate (Fluxer call
 * adapter, Discord-only sending, PTT/push-to-mute toggles,
 * room connect, no-call mute changes) must go through
 * computeStudioVoiceGateState + reportStudioVoiceGate here.
 * A weaker report (overall mute only) overwriting a stronger
 * one (server/permission/deafen/explicit mute) would open the
 * gate for a user who must stay silent, so there is exactly
 * one calculation and it always includes the effective mute.
 *
 * This module is a leaf (no imports) on purpose: the effective
 * mute source (VoiceEffectiveAudioState) transitively imports
 * VoiceAudioControls (via VoicePermissionUtils -> StageChannels
 * -> VoiceRuntime), so VoiceAudioControls cannot statically
 * import it back. Callers that already have the effective
 * state compute synchronously here; VoiceAudioControls loads
 * it dynamically (preloaded) and still computes here.
 */

export interface StudioVoiceGateInputs {
	/** Self mute, self deafen, or push-to-mute held. Shared
	 * Master OUT state with or without a Fluxer call. */
	readonly overallMuted: boolean;
	/** Effective mute: self/server/permission mute or deafen
	 * (VoiceEffectiveAudioState.effectiveMute). */
	readonly effectiveMute: boolean;
	/** Microphone explicitly disabled (disableMicrophone /
	 * speak-permission enforcement). Defaults to the shared
	 * explicit latch below. */
	readonly explicitMuted?: boolean;
	/** Caller-known publication mute intent (adapter paths).
	 * A mute explained only by PTT is not also a mute gate:
	 * the PTT gate covers it, both land post-master anyway. */
	readonly publicationMuted?: boolean;
	/** PTT active and not held. */
	readonly pushToTalkGated: boolean;
	/** False while PTT state is unknown in this page lifetime
	 * (reload before keybind/transmit-mode hydration: initial
	 * values read as PTT inactive). Unknown PTT is omitted
	 * from reports (partial) and adopted from the owner
	 * snapshot; it never overwrites a held PTT gate. */
	readonly pushToTalkKnown?: boolean;
}

export interface StudioVoiceGateState {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	/**
	 * Standard playback route (single standard-output
	 * setting): 'default' own playback lands on the OS
	 * default render endpoint, 'explicit' a chosen device
	 * whose WASAPI identity cannot be proven. Rides every
	 * gate report so the engine separation-proof owner
	 * re-evaluates output-device audio share on the same
	 * acked hop (Discord-only start included); absent keeps
	 * the last reported route, initially 'unknown' (never
	 * proves separation).
	 */
	readonly playbackRoute?: 'default' | 'explicit' | 'unknown';
	readonly pushToTalkKnown?: boolean;
}

/**
 * The ONE playback-route derivation from the single
 * standard-output setting. Every surface (gate reporter,
 * audio-share shareability mirror) uses this; deriving the
 * route independently per surface is ownership split.
 */
export function studioPlaybackRouteForOutputDeviceId(
	outputDeviceId: string | null | undefined,
): 'default' | 'explicit' {
	return outputDeviceId === 'default' ? 'default' : 'explicit';
}

/**
 * Explicit microphone-disable latch, shared by every gate
 * report. Owned here (not by the media adapter instance) so
 * a Discord-only / PTT / no-call report cannot open the gate
 * while the microphone is explicitly disabled. Cleared only
 * by ensure/enable microphone, exactly as before.
 */
let explicitStudioVoiceMuted = false;
// Unknown until the adapter first sets it (ensure/enable/
// disable). After a renderer reload the main aggregator may
// still hold a mute this latch caused; a computed gate that
// does not know the latch must not clear that mute (the
// report carries explicitGateKnown=false and main keeps a
// held mute until a knowing report arrives).
let explicitStudioVoiceMutedKnown = false;

export function setExplicitStudioVoiceMuted(muted: boolean): void {
	explicitStudioVoiceMuted = muted;
	explicitStudioVoiceMutedKnown = true;
}

export function isExplicitStudioVoiceMuted(): boolean {
	return explicitStudioVoiceMuted;
}

export function computeStudioVoiceGateState(inputs: StudioVoiceGateInputs): StudioVoiceGateState {
	const explicitMuted = inputs.explicitMuted ?? explicitStudioVoiceMuted;
	return {
		voiceSendMuted:
			inputs.overallMuted ||
			inputs.effectiveMute ||
			explicitMuted ||
			(inputs.publicationMuted === true && !inputs.pushToTalkGated),
		pushToTalkGated: inputs.pushToTalkGated,
		pushToTalkKnown: inputs.pushToTalkKnown,
	};
}

/**
 * Gate ack contract (renderer -> main -> native engine):
 * every gate report carries a page-local gateSeq (diagnostic
 * only: it restarts on reload, so main StudioEngine assigns
 * the monotonic wait token that actually orders reports)
 * and the full
 * desired gate snapshot. Main applies it to the aggregator,
 * forwards it to the engine, and replies with a gateAck
 * echoing the applied values plus the owner latch snapshot.
 *
 * Single owner: the gate-ack failure latch is owned ONLY by
 * main-process StudioEngine (the hop that can prove the
 * engine applied the gate; it survives renderer reload and
 * engine restart and self-recovers on respawn ack). This
 * module keeps a MIRROR of the owner snapshot — applied from
 * gateAck replies and bridge-state pushes, guarded by the
 * owner attempt counter so a stale snapshot never overwrites
 * a newer one — and never sets/clears the latch from its own
 * retry count. The one renderer-owned proof is the IPC
 * transport hop: if no reply arrives at all, the gate is
 * unproven here (`transportUnproven`) and Master fails
 * closed with the same explicit no-send until a later owner
 * snapshot whose desired gate matches ours proves delivery.
 * Timeout/mismatch retries the latest desired snapshot with
 * backoff. A superseded report never retries stale values
 * and never flips the mirror.
 */
export interface StudioVoiceGateSnapshot {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
	readonly playbackRoute: 'default' | 'explicit' | 'unknown';
}

/** Owner (main StudioEngine) proof counters, mirrored. */
export interface StudioVoiceGateAckCounters {
	readonly attempts: number;
	readonly successes: number;
	readonly failures: number;
	/** Attempts resolved engine-stopped (not ack/timeout). */
	readonly engineStopped?: number;
	readonly recoveries: number;
	readonly superseded: number;
	readonly provisionalRollbacks: number;
	readonly staleEngineAcks: number;
	readonly gateSeqRegressions: number;
	readonly coalescedReports: number;
	readonly deadlineExpirations: number;
	readonly proofDiscards: number;
	readonly spawnFailures: number;
	readonly spawnRetries: number;
}

/** Owner latch snapshot as broadcast by main. */
export interface StudioVoiceGateAckSnapshot {
	readonly failed: boolean;
	readonly desired: StudioVoiceGateSnapshot;
	readonly lastEngineAckAtMs: number | null;
	/** Gate values the engine actually acked as applied
	 * (null = none yet). Desired is intent only: a snapshot
	 * whose desired opened but whose lastEngineAck is still
	 * closed must not read as acked-open. Absent (older
	 * main) is NO ack proof: acked stays null, never a
	 * desired+not-failed fallback. */
	readonly lastEngineAck?: StudioVoiceGateSnapshot | null;
	readonly lastError: string | null;
	readonly counters: StudioVoiceGateAckCounters;
}

export interface StudioVoiceGateAckState {
	/** Explicit no-send: owner latch OR IPC transport unproven. */
	readonly failed: boolean;
	/** Owner latch mirror (main StudioEngine). */
	readonly ownerFailed: boolean;
	/** Renderer IPC hop unproven (no owner reply received). */
	readonly transportUnproven: boolean;
	readonly desired: StudioVoiceGateSnapshot;
	/** Last gate snapshot the owner acked as applied
	 * (null = none acked yet). Desired-open is intent;
	 * acked-open is when the engine actually opened. */
	readonly acked: StudioVoiceGateSnapshot | null;
	readonly ackedMonoMs: number | null;
	readonly lastAckAtMs: number | null;
	readonly lastError: string | null;
	/** Renderer report counters for the IPC hop. Episode
	 * equation: reports = successes + failures +
	 * supersededReports (+ in-flight). `attempts` is the
	 * per-try IPC count inside those episodes (retries
	 * included), never an episode terminal, so it does not
	 * enter the equation — unlike the owner counters below,
	 * whose attempts are per-wait. */
	readonly counters: {
		readonly reports: number;
		readonly attempts: number;
		readonly successes: number;
		readonly failures: number;
		/** Episodes abandoned because a newer report owns the
		 * outcome; they neither prove nor latch the gate. */
		readonly supersededReports: number;
		readonly recoveries: number;
		/** Reports omitting a not-yet-known gate field instead
		 * of sending its reload initial value. */
		readonly partialReports: number;
		/** Unknown fields adopted from the owner snapshot. */
		readonly adoptedFields: number;
		/** Voice reports sent while the explicit latch was
		 * still unknown (main must not clear a held mute). */
		readonly unknownExplicitReports: number;
		/** Reports omitting PTT while it was still unknown
		 * (reload; main must not clear a held PTT gate). */
		readonly unknownPushToTalkReports: number;
		/** Adopted-open PTT gates that expired unproven and
		 * were failed closed (reload while PTT held, release
		 * never observed in this page lifetime). */
		readonly adoptedOpenPushToTalkExpirations: number;
		/** Identical reports that joined the in-flight proof
		 * instead of resetting its deadline. */
		readonly coalescedReports: number;
		/** Proof epochs that expired unproven (churn-bounded). */
		readonly deadlineExpirations: number;
		/** Desired-gate close/open transitions (churn
		 * evidence: PTT taps included, counted on the
		 * desired snapshot change, not on ack). */
		readonly gateTransitions: number;
		readonly gateCloses: number;
		readonly gateOpens: number;
	};
	/** Owner counters from the latest applied snapshot. */
	readonly ownerCounters: StudioVoiceGateAckCounters | null;
}

export const STUDIO_GATE_ACK_TIMEOUT_MS = 3_000;
export const STUDIO_GATE_ACK_MAX_ATTEMPTS = 3;

// Fail-closed until each field's owner has reported it in
// this page lifetime. A reload resets this module while
// main keeps the last gate (mute/block included), so the
// initial values are UNKNOWN, not open: reports omit
// unknown fields (partial report, main preserves its held
// values) and adopt the owner snapshot's values for them.
// Sending the initial false/false/false used to overwrite
// a held mute/block on the first report after reload
// (e.g. the playback-route autorun at module load).
let desiredGate: StudioVoiceGateSnapshot = {
	voiceSendMuted: true,
	pushToTalkGated: true,
	masterSendBlocked: true,
	playbackRoute: 'unknown',
};
// Each field's known-ness is separate: mute, PTT, block and
// playback route hydrate/report independently after reload,
// and an unknown field is omitted + adopted, never sent as
// its initial value over main's held state.
let voiceSendMutedKnown = false;
let pushToTalkGatedKnown = false;
let masterSendBlockedKnown = false;
let playbackRouteKnown = false;
let desiredPlaybackRoute: 'default' | 'explicit' | 'unknown' = 'unknown';
let gateSeq = 0;
/** An adopted OPEN PTT gate (key held across reload) is not
 * proof the key is still held: the release may land in a
 * page lifetime whose hold sources never saw the press and
 * be discarded. It is adopted only under this deadline; a
 * knowing PTT report (hydration / fresh press / release)
 * must arrive inside it, else the gate fails closed named
 * ptt-adopted-open-expired instead of staying open fixed. */
export const STUDIO_PTT_ADOPTED_OPEN_DEADLINE_MS = 2_000;
let pushToTalkAdoptedOpen = false;
let pushToTalkAdoptedOpenTimer: ReturnType<typeof setTimeout> | null = null;

function clearPushToTalkAdoptedOpenDeadline(): void {
	pushToTalkAdoptedOpen = false;
	if (pushToTalkAdoptedOpenTimer != null) {
		clearTimeout(pushToTalkAdoptedOpenTimer);
		pushToTalkAdoptedOpenTimer = null;
	}
}

function armPushToTalkAdoptedOpenDeadline(): void {
	if (pushToTalkAdoptedOpenTimer != null) return; // anchored, never extended
	pushToTalkAdoptedOpen = true;
	pushToTalkAdoptedOpenTimer = setTimeout(() => {
		pushToTalkAdoptedOpenTimer = null;
		if (pushToTalkGatedKnown) return;
		pushToTalkAdoptedOpen = false;
		const previousDesired = desiredGate;
		desiredGate = {...desiredGate, pushToTalkGated: true};
		notifyGateDesiredChange(previousDesired);
		pushToTalkGatedKnown = true;
		reportCounters.adoptedOpenPushToTalkExpirations += 1;
		lastGateAckError = 'ptt-adopted-open-expired';
		console.warn(
			'[studio] adopted-open PTT gate expired unproven; failing closed (explicit no-send)',
			{desired: desiredGate, counters: {...reportCounters}},
		);
		void reportGateSnapshot();
	}, STUDIO_PTT_ADOPTED_OPEN_DEADLINE_MS);
}
let ownerGateAckFailed = false;
let transportUnproven = false;
let lastGateAckAtMs: number | null = null;
let ackedGate: StudioVoiceGateSnapshot | null = null;
let ackedGateMonoMs: number | null = null;
let lastGateAckError: string | null = null;
let ownerCounters: StudioVoiceGateAckCounters | null = null;
let lastOwnerAttemptCount = -1;
const reportCounters = {
	reports: 0,
	attempts: 0,
	successes: 0,
	failures: 0,
	supersededReports: 0,
	recoveries: 0,
	partialReports: 0,
	adoptedFields: 0,
	unknownExplicitReports: 0,
	unknownPushToTalkReports: 0,
	adoptedOpenPushToTalkExpirations: 0,
	coalescedReports: 0,
	deadlineExpirations: 0,
	gateTransitions: 0,
	gateCloses: 0,
	gateOpens: 0,
};
const gateAckListeners = new Set<(failed: boolean) => void>();
const gateDesiredListeners = new Set<(desired: StudioVoiceGateSnapshot) => void>();

function desiredGateClosed(desired: StudioVoiceGateSnapshot): boolean {
	return desired.voiceSendMuted || desired.pushToTalkGated || desired.masterSendBlocked;
}

/**
 * Desired-gate change hook: fires synchronously when the
 * desired snapshot's closed/open state flips (mute, PTT,
 * master-send block), before the ack round-trip. Lifecycle
 * uses it to re-arm audible re-proof on close and start
 * it immediately on open, including PTT taps shorter than
 * any polling tick; ack failure remains the separate
 * fail-closed latch above. Desired is intent, not proof:
 * listeners must still prove by real signal.
 */
export function onStudioVoiceGateDesiredChange(
	listener: (desired: StudioVoiceGateSnapshot) => void,
): () => void {
	gateDesiredListeners.add(listener);
	return () => gateDesiredListeners.delete(listener);
}

/** Count + broadcast a desired closed/open flip. Callers
 * pass the snapshot from before their mutation. */
function notifyGateDesiredChange(previous: StudioVoiceGateSnapshot): void {
	const wasClosed = desiredGateClosed(previous);
	const isClosed = desiredGateClosed(desiredGate);
	if (wasClosed === isClosed) return;
	reportCounters.gateTransitions += 1;
	if (isClosed) reportCounters.gateCloses += 1;
	else reportCounters.gateOpens += 1;
	for (const listener of [...gateDesiredListeners]) {
		try {
			listener(desiredGate);
		} catch {
			// A listener fault must not break gate reporting.
		}
	}
}

function gateAckFailed(): boolean {
	return ownerGateAckFailed || transportUnproven;
}

export function getStudioVoiceGateAckState(): StudioVoiceGateAckState {
	return {
		failed: gateAckFailed(),
		ownerFailed: ownerGateAckFailed,
		transportUnproven,
		desired: desiredGate,
		acked: ackedGate,
		ackedMonoMs: ackedGateMonoMs,
		lastAckAtMs: lastGateAckAtMs,
		lastError: lastGateAckError,
		counters: {...reportCounters},
		ownerCounters: ownerCounters == null ? null : {...ownerCounters},
	};
}

/**
 * Why a live send would currently be silent, for honest
 * surfaces whose own audio is NOT gated (the settings mic
 * test return is audible while the gate is closed: the
 * engine applies this gate only to send_live). A reason is
 * named only when its field is KNOWN in this page lifetime:
 * the reload initials are fail-closed true/true/true but
 * unknown, and naming them would false-alarm before any
 * owner/report has spoken. Gate-ack failure is named on its
 * own latch (initially clear, so no false alarm either).
 */
export type StudioVoiceGateClosedReason =
	| 'muted'
	| 'push-to-talk'
	| 'master-send-blocked'
	| 'gate-ack-failed';

export interface StudioVoiceGateKnownFlags {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
}

export interface StudioVoiceGateKnownState {
	readonly desired: StudioVoiceGateSnapshot;
	readonly known: StudioVoiceGateKnownFlags;
	readonly ackFailed: boolean;
	readonly closedReasons: ReadonlyArray<StudioVoiceGateClosedReason>;
}

/** Pure closed-reason derivation (exported for tests). */
export function studioVoiceGateClosedReasons(input: {
	readonly desired: Pick<
		StudioVoiceGateSnapshot,
		'voiceSendMuted' | 'pushToTalkGated' | 'masterSendBlocked'
	>;
	readonly known: StudioVoiceGateKnownFlags;
	readonly ackFailed: boolean;
}): Array<StudioVoiceGateClosedReason> {
	const reasons: Array<StudioVoiceGateClosedReason> = [];
	if (input.known.voiceSendMuted && input.desired.voiceSendMuted) reasons.push('muted');
	if (input.known.pushToTalkGated && input.desired.pushToTalkGated) {
		reasons.push('push-to-talk');
	}
	if (input.known.masterSendBlocked && input.desired.masterSendBlocked) {
		reasons.push('master-send-blocked');
	}
	if (input.ackFailed) reasons.push('gate-ack-failed');
	return reasons;
}

/** Current desired gate with per-field known-ness. */
export function getStudioVoiceGateKnownState(): StudioVoiceGateKnownState {
	const known: StudioVoiceGateKnownFlags = {
		voiceSendMuted: voiceSendMutedKnown,
		pushToTalkGated: pushToTalkGatedKnown,
		masterSendBlocked: masterSendBlockedKnown,
	};
	const ackFailed = gateAckFailed();
	return {
		desired: desiredGate,
		known,
		ackFailed,
		closedReasons: studioVoiceGateClosedReasons({desired: desiredGate, known, ackFailed}),
	};
}

/** Fail-closed hook: lifecycle deactivates Master on failure. */
export function onStudioVoiceGateAckChange(listener: (failed: boolean) => void): () => void {
	gateAckListeners.add(listener);
	return () => gateAckListeners.delete(listener);
}

function notifyGateAckChange(wasFailed: boolean): void {
	const failed = gateAckFailed();
	if (wasFailed === failed) return;
	if (!failed) reportCounters.recoveries += 1;
	for (const listener of [...gateAckListeners]) {
		try {
			listener(failed);
		} catch {
			// A listener fault must not break gate reporting.
		}
	}
}

function isGateSnapshot(value: unknown): value is StudioVoiceGateSnapshot {
	if (value == null || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.voiceSendMuted === 'boolean' &&
		typeof record.pushToTalkGated === 'boolean' &&
		typeof record.masterSendBlocked === 'boolean'
	);
}

function gateSnapshotsEqual(a: StudioVoiceGateSnapshot, b: StudioVoiceGateSnapshot): boolean {
	return (
		a.voiceSendMuted === b.voiceSendMuted &&
		a.pushToTalkGated === b.pushToTalkGated &&
		a.masterSendBlocked === b.masterSendBlocked &&
		(a.playbackRoute ?? 'unknown') === (b.playbackRoute ?? 'unknown')
	);
}

/**
 * Apply an owner latch snapshot (gateAck reply or bridge
 * state). This is the ONLY way the mirrored latch changes.
 * Stale snapshots (owner attempt counter behind the last
 * applied one) are discarded. A non-failed snapshot whose
 * desired gate matches ours also proves IPC delivery, so it
 * clears transport-unproven; a mismatched desired does not.
 * Returns true when the snapshot was applied.
 */
export function applyStudioVoiceGateAckSnapshot(snapshot: unknown): boolean {
	if (snapshot == null || typeof snapshot !== 'object') return false;
	const record = snapshot as Record<string, unknown>;
	if (typeof record.failed !== 'boolean' || !isGateSnapshot(record.desired)) return false;
	const counters =
		record.counters != null && typeof record.counters === 'object'
			? (record.counters as Record<string, unknown>)
			: null;
	const attemptCount = typeof counters?.attempts === 'number' ? counters.attempts : null;
	if (attemptCount != null && attemptCount < lastOwnerAttemptCount) return false;
	const wasFailed = gateAckFailed();
	if (attemptCount != null) lastOwnerAttemptCount = attemptCount;
	ownerGateAckFailed = record.failed;
	if (counters != null && attemptCount != null) {
		ownerCounters = {
			attempts: attemptCount,
			successes: typeof counters.successes === 'number' ? counters.successes : 0,
			failures: typeof counters.failures === 'number' ? counters.failures : 0,
			engineStopped: typeof counters.engineStopped === 'number' ? counters.engineStopped : 0,
			recoveries: typeof counters.recoveries === 'number' ? counters.recoveries : 0,
			superseded: typeof counters.superseded === 'number' ? counters.superseded : 0,
			provisionalRollbacks:
				typeof counters.provisionalRollbacks === 'number' ? counters.provisionalRollbacks : 0,
			staleEngineAcks:
				typeof counters.staleEngineAcks === 'number' ? counters.staleEngineAcks : 0,
			gateSeqRegressions:
				typeof counters.gateSeqRegressions === 'number' ? counters.gateSeqRegressions : 0,
			coalescedReports:
				typeof counters.coalescedReports === 'number' ? counters.coalescedReports : 0,
			deadlineExpirations:
				typeof counters.deadlineExpirations === 'number' ? counters.deadlineExpirations : 0,
			proofDiscards: typeof counters.proofDiscards === 'number' ? counters.proofDiscards : 0,
			spawnFailures: typeof counters.spawnFailures === 'number' ? counters.spawnFailures : 0,
			spawnRetries: typeof counters.spawnRetries === 'number' ? counters.spawnRetries : 0,
		};
	}
	if (typeof record.lastError === 'string' || record.lastError === null) {
		lastGateAckError = record.lastError;
	}
	const previousDesired = desiredGate;
	// Adopt owner-held values for fields this page has not
	// reported yet (reload): preserved mute/PTT/block/route
	// become our desired instead of being overwritten by
	// initials. Each field adopts independently.
	const ownerDesired: StudioVoiceGateSnapshot = {
		...record.desired,
		playbackRoute:
			record.desired.playbackRoute === 'default' || record.desired.playbackRoute === 'explicit'
				? record.desired.playbackRoute
				: 'unknown',
	};
	if (!voiceSendMutedKnown) {
		desiredGate = {...desiredGate, voiceSendMuted: ownerDesired.voiceSendMuted};
		voiceSendMutedKnown = true;
		reportCounters.adoptedFields += 1;
	}
	if (!pushToTalkGatedKnown) {
		desiredGate = {...desiredGate, pushToTalkGated: ownerDesired.pushToTalkGated};
		if (ownerDesired.pushToTalkGated) {
			// Adopted closed is fail-closed and safe to own.
			pushToTalkGatedKnown = true;
			clearPushToTalkAdoptedOpenDeadline();
			reportCounters.adoptedFields += 1;
		} else if (!pushToTalkAdoptedOpen) {
			// Adopted open is unproven physical state: keep it
			// unknown (reports omit PTT, main preserves it) only
			// under the expiry deadline above.
			reportCounters.adoptedFields += 1;
			armPushToTalkAdoptedOpenDeadline();
		}
	}
	if (!masterSendBlockedKnown) {
		desiredGate = {...desiredGate, masterSendBlocked: ownerDesired.masterSendBlocked};
		masterSendBlockedKnown = true;
		reportCounters.adoptedFields += 1;
	}
	if (!playbackRouteKnown) {
		desiredPlaybackRoute = ownerDesired.playbackRoute;
		desiredGate = {...desiredGate, playbackRoute: ownerDesired.playbackRoute};
		playbackRouteKnown = true;
		reportCounters.adoptedFields += 1;
	}
	notifyGateDesiredChange(previousDesired);
	// Engine-acked values are the ONLY acked proof. A
	// snapshot without lastEngineAck (older main) or with
	// a malformed one proves no engine application, so
	// acked clears to null: desired / not-failed / echo
	// must never stand in for a real engine ack.
	const engineAcked: StudioVoiceGateSnapshot | null =
		'lastEngineAck' in record && isGateSnapshot(record.lastEngineAck)
			? {
					...record.lastEngineAck,
					playbackRoute:
						record.lastEngineAck.playbackRoute === 'default' ||
						record.lastEngineAck.playbackRoute === 'explicit'
							? record.lastEngineAck.playbackRoute
							: 'unknown',
				}
			: null;
	if (
		(engineAcked == null) !== (ackedGate == null) ||
		(engineAcked != null && ackedGate != null && !gateSnapshotsEqual(ackedGate, engineAcked))
	) {
		ackedGate = engineAcked;
		ackedGateMonoMs = engineAcked == null ? null : performance.now();
	}
	if (gateSnapshotsEqual(ownerDesired, desiredGate)) {
		// A matching owner snapshot proves IPC delivery even
		// when the owner latch is set (that latch is main's,
		// transport-unproven is this hop's separate proof).
		transportUnproven = false;
		gateProofEpochDeadlineMs = null;
		if (typeof record.lastEngineAckAtMs === 'number') {
			lastGateAckAtMs = record.lastEngineAckAtMs;
		}
	}
	notifyGateAckChange(wasFailed);
	return true;
}

/**
 * Validate a main-process gateAck reply against the sent
 * snapshot. Pure, exported for tests: anything but an exact
 * echo with ok:true is unproven.
 */
export function studioVoiceGateAckMatches(
	result: unknown,
	sent: Partial<StudioVoiceGateSnapshot>,
): boolean {
	if (result == null || typeof result !== 'object') return false;
	const ack = (result as {gateAck?: unknown}).gateAck;
	if (ack == null || typeof ack !== 'object') return false;
	const record = ack as Record<string, unknown>;
	// Only fields actually sent must echo: an omitted unknown
	// field echoes main's preserved value, which the owner
	// snapshot adoption above already took as desired.
	return (
		record.ok === true &&
		(sent.voiceSendMuted === undefined || record.voiceSendMuted === sent.voiceSendMuted) &&
		(sent.pushToTalkGated === undefined || record.pushToTalkGated === sent.pushToTalkGated) &&
		(sent.masterSendBlocked === undefined ||
			record.masterSendBlocked === sent.masterSendBlocked) &&
		(sent.playbackRoute === undefined || record.playbackRoute === sent.playbackRoute)
	);
}

interface GateReportOptions {
	readonly timeoutMs?: number;
	readonly maxAttempts?: number;
	readonly retryDelayMs?: (attempt: number) => number;
	/** Bypass identical-report coalescing: an explicit-selection
	 * guard is a new generation even when the desired snapshot
	 * text is unchanged, and joining a stale in-flight report
	 * (started before the guard, possibly against a previous
	 * bridge/engine epoch) would leave the guard with no IPC
	 * report of its own. The forced report takes a new gateSeq
	 * and supersedes the joined one. */
	readonly force?: boolean;
}

let gateReportsInFlight = 0;
/** Anchored IPC proof epoch deadline (renderer hop): the
 * first unproven report sets it; identical churn joins the
 * in-flight proof and alternating churn shares the epoch,
 * so neither can defer transport-unproven forever. */
let gateProofEpochDeadlineMs: number | null = null;
let pendingGateReport: {readonly key: string; readonly promise: Promise<boolean>} | null = null;

function gateReportKey(): string {
	return JSON.stringify({
		desiredGate,
		voiceSendMutedKnown,
		pushToTalkGatedKnown,
		masterSendBlockedKnown,
		playbackRouteKnown,
		explicitStudioVoiceMutedKnown,
	});
}

async function reportGateSnapshot(options?: GateReportOptions): Promise<boolean> {
	const key = gateReportKey();
	if (!options?.force && pendingGateReport?.key === key) {
		reportCounters.coalescedReports += 1;
		return pendingGateReport.promise;
	}
	gateReportsInFlight += 1;
	const holder: {promise: Promise<boolean> | null} = {promise: null};
	holder.promise = (async () => {
		try {
			return await reportGateSnapshotOnce(options);
		} finally {
			gateReportsInFlight -= 1;
			if (pendingGateReport?.promise === holder.promise) pendingGateReport = null;
		}
	})();
	pendingGateReport = {key, promise: holder.promise};
	return holder.promise;
}

async function reportGateSnapshotOnce(options?: GateReportOptions): Promise<boolean> {
	const seq = ++gateSeq;
	const timeoutMs = options?.timeoutMs ?? STUDIO_GATE_ACK_TIMEOUT_MS;
	const maxAttempts = options?.maxAttempts ?? STUDIO_GATE_ACK_MAX_ATTEMPTS;
	const retryDelayMs = options?.retryDelayMs ?? ((attempt: number) => 500 * 2 ** attempt);
	let api: {updateActivity(activity: unknown): Promise<unknown>} | undefined;
	try {
		api = (
			window as unknown as {
				fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
			}
		).fluxerStudio;
	} catch {
		api = undefined;
	}
	if (api == null) {
		// Desktop bridge absent (web): no studio Master exists
		// to gate, and no raw-microphone send is substituted.
		return true;
	}
	if (voiceSendMutedKnown && !explicitStudioVoiceMutedKnown) {
		reportCounters.unknownExplicitReports += 1;
	}
	if (!pushToTalkGatedKnown) reportCounters.unknownPushToTalkReports += 1;
	// Open the proof epoch on the first unproven report.
	// Budget = all attempts + retry delays of THIS report;
	// later churn reports inherit the remaining budget.
	if (gateProofEpochDeadlineMs == null) {
		let budgetMs = timeoutMs * maxAttempts;
		for (let i = 0; i + 1 < maxAttempts; i++) budgetMs += retryDelayMs(i);
		gateProofEpochDeadlineMs = Date.now() + budgetMs;
	}
	// One counted episode per bridge-present report; exactly
	// one terminal (success / failure / superseded) resolves
	// it, so reports never leaves an unexplained residue.
	reportCounters.reports += 1;
	let terminalCounted = false;
	const countTerminal = (kind: 'successes' | 'failures' | 'supersededReports'): void => {
		if (terminalCounted) return;
		terminalCounted = true;
		reportCounters[kind] += 1;
	};
	let lastError = 'gate ack missing';
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		if (seq !== gateSeq) {
			countTerminal('supersededReports'); // newer report owns the outcome
			return false;
		}
		const sent: Partial<StudioVoiceGateSnapshot> = {
			...(voiceSendMutedKnown ? {voiceSendMuted: desiredGate.voiceSendMuted} : {}),
			...(pushToTalkGatedKnown ? {pushToTalkGated: desiredGate.pushToTalkGated} : {}),
			...(masterSendBlockedKnown ? {masterSendBlocked: desiredGate.masterSendBlocked} : {}),
			...(playbackRouteKnown ? {playbackRoute: desiredPlaybackRoute} : {}),
		};
		if (
			!voiceSendMutedKnown ||
			!pushToTalkGatedKnown ||
			!masterSendBlockedKnown ||
			!playbackRouteKnown
		) {
			reportCounters.partialReports += 1;
		}
		const epochRemainingMs =
			gateProofEpochDeadlineMs == null ? timeoutMs : gateProofEpochDeadlineMs - Date.now();
		if (epochRemainingMs <= 0) {
			lastError = 'gate ack proof epoch expired (churn-bounded deadline)';
			break;
		}
		const attemptTimeoutMs = Math.min(timeoutMs, epochRemainingMs);
		reportCounters.attempts += 1;
		try {
			const result = await Promise.race([
				api.updateActivity({
					source: 'voice',
					gateSeq: seq,
					...sent,
					...(voiceSendMutedKnown
						? {explicitGateKnown: explicitStudioVoiceMutedKnown}
						: {}),
					pushToTalkGateKnown: pushToTalkGatedKnown,
				}),
				new Promise<never>((_resolve, reject) => {
					setTimeout(
						() => reject(new Error(`gate ack timed out after ${attemptTimeoutMs}ms`)),
						attemptTimeoutMs,
					);
				}),
			]);
			const ack =
				result != null && typeof result === 'object'
					? ((result as {gateAck?: unknown}).gateAck as Record<string, unknown> | undefined)
					: undefined;
			if (seq === gateSeq && ack != null && typeof ack === 'object') {
				// Mirror the owner latch from its snapshot. A
				// reply without a snapshot (older main) still
				// carries the owner's ok verdict: apply that,
				// never a renderer-side retry-count decision.
				if (!applyStudioVoiceGateAckSnapshot(ack.snapshot)) {
					const wasFailed = gateAckFailed();
					ownerGateAckFailed = ack.ok !== true;
					if (ack.ok === true) transportUnproven = false;
					notifyGateAckChange(wasFailed);
				}
			}
			if (studioVoiceGateAckMatches(result, sent) && !ownerGateAckFailed) {
				if (seq === gateSeq) {
					lastGateAckAtMs = Date.now();
					// Acked is set ONLY from the snapshot's
					// lastEngineAck (applyStudioVoiceGateAckSnapshot
					// above). A no-snapshot / no-lastEngineAck
					// reply (older main) is an IPC echo, not an
					// engine ack: acked clears instead of
					// falling back to the echoed desired values.
					const snapshotRecord =
						ack?.snapshot != null && typeof ack.snapshot === 'object'
							? (ack.snapshot as Record<string, unknown>)
							: null;
					if (snapshotRecord == null || !('lastEngineAck' in snapshotRecord)) {
						ackedGate = null;
						ackedGateMonoMs = null;
					}
					lastGateAckError = null;
					countTerminal('successes');
					gateProofEpochDeadlineMs = null;
				} else {
					// Ack proved a snapshot a newer report has
					// already replaced: this episode is superseded,
					// not a success of the current desired gate.
					countTerminal('supersededReports');
				}
				return true;
			}
			const ackError = ack?.error;
			lastError =
				typeof ackError === 'string' && ackError !== ''
					? ackError
					: ownerGateAckFailed
						? 'gate ack latch failed in main (explicit no-send)'
						: 'gate ack did not echo the applied gate values';
			if (ack != null && typeof ack === 'object' && ack.snapshot != null && ownerGateAckFailed) {
				// Owner already latched fail-closed (e.g. engine
				// stopped with the latch set): immediate retries
				// cannot prove more; the periodic re-report and
				// owner self-recovery on respawn own recovery.
				break;
			}
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		if (attempt + 1 < maxAttempts) {
			try {
				await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
			} catch (error) {
				// A throwing retry-delay must still resolve the
				// episode through the failure terminal below,
				// never escape leaving reports unaccounted.
				lastError = error instanceof Error ? error.message : String(error);
				break;
			}
		}
	}
	if (seq !== gateSeq) {
		countTerminal('supersededReports');
	} else {
		countTerminal('failures');
		// The proof epoch ended unproven (attempts exhausted
		// inside it or churn carried it past its deadline).
		if (gateProofEpochDeadlineMs != null) {
			reportCounters.deadlineExpirations += 1;
		}
		gateProofEpochDeadlineMs = null;
		lastGateAckError = lastError;
		if (!ownerGateAckFailed) {
			// No owner verdict arrived: the IPC hop itself is
			// unproven, so fail closed here until an owner
			// snapshot matching our desired gate proves it.
			const wasFailed = gateAckFailed();
			transportUnproven = true;
			notifyGateAckChange(wasFailed);
		}
		console.warn('[studio] voice gate ack failed; failing closed (explicit no-send)', {
			error: lastError,
			desired: desiredGate,
			counters: {...reportCounters},
			ownerCounters,
		});
	}
	return false;
}

/**
 * Explicit Master OUT no-send latch report (source 'voice'):
 * input-sync unresolved (incl. explicit-selection guards) or
 * fixed-input capture failure. Screen-independent: the sync
 * state owner reports every change, so closing Discord mode
 * (or any surface) never re-opens the Master portion of a
 * live Discord send from the previously synced device. The
 * engine gates only the Master OUT portion; the designated-
 * output direct audio share is a separate path and is not
 * gated here. Resolution/recovery reports false and the same
 * send resumes without a fresh toggle. Resolves true only
 * when main/engine acked the applied gate (see ack contract).
 */
export function reportMasterSendBlocked(
	blocked: boolean,
	options?: GateReportOptions,
): Promise<boolean> {
	const previousDesired = desiredGate;
	desiredGate = {...desiredGate, masterSendBlocked: blocked};
	masterSendBlockedKnown = true;
	notifyGateDesiredChange(previousDesired);
	return reportGateSnapshot(options);
}

/** The one gate report to the studio engine (source 'voice').
 * Resolves true only on an ack echoing the applied values. */
export function reportStudioVoiceGate(
	gate: StudioVoiceGateState,
	options?: GateReportOptions,
): Promise<boolean> {
	const previousDesired = desiredGate;
	desiredGate = {...desiredGate, voiceSendMuted: gate.voiceSendMuted};
	voiceSendMutedKnown = true;
	if (gate.pushToTalkKnown === false) {
		// Unknown PTT (reload, not hydrated): keep the last
		// known/adopted desired value and omit the field;
		// the initial inactive value must not open main's
		// held PTT gate. An adopted-open gate stays open only
		// until its expiry deadline; otherwise fail closed.
		if (!pushToTalkGatedKnown && !pushToTalkAdoptedOpen) {
			desiredGate = {...desiredGate, pushToTalkGated: true};
		}
	} else {
		desiredGate = {...desiredGate, pushToTalkGated: gate.pushToTalkGated};
		pushToTalkGatedKnown = true;
		clearPushToTalkAdoptedOpenDeadline();
	}
	if (gate.playbackRoute != null) {
		desiredPlaybackRoute = gate.playbackRoute;
		desiredGate = {...desiredGate, playbackRoute: gate.playbackRoute};
		playbackRouteKnown = true;
	}
	notifyGateDesiredChange(previousDesired);
	return reportGateSnapshot(options);
}

/**
 * Playback-route change report (standard output selection):
 * same acked snapshot hop, gate values unchanged. The
 * engine proof owner stops an output-device direct share
 * whose separation the new route no longer proves, and
 * restarts it when the default route returns.
 */
export function reportStudioPlaybackRoute(
	route: 'default' | 'explicit' | 'unknown',
	options?: GateReportOptions,
): Promise<boolean> {
	if (playbackRouteKnown && route === desiredPlaybackRoute) return Promise.resolve(true);
	desiredPlaybackRoute = route;
	desiredGate = {...desiredGate, playbackRoute: route};
	playbackRouteKnown = true;
	return reportGateSnapshot(options);
}

/** Minimum spacing between fail-closed gate ack re-reports. */
export const STUDIO_GATE_ACK_RETRY_INTERVAL_MS = 5_000;
let lastGateAckRetryAtMs = 0;

/**
 * Self-recovery re-report: while the owner latch mirror (or
 * transport-unproven) is set, periodically re-report the
 * current desired
 * snapshot so a transient main/engine ack failure (engine
 * restart, IPC stall at join) cannot fix the call into
 * permanent explicit no-send until the user happens to toggle
 * mute/PTT or rejoins. No-op when acked, when a gate report
 * is already in flight (that report owns the outcome), or
 * inside the retry interval. Returns the report promise when
 * a re-report was issued, else null.
 */
export function retryStudioVoiceGateAck(
	nowMs: number = Date.now(),
	options?: GateReportOptions,
): Promise<boolean> | null {
	if (!gateAckFailed() || gateReportsInFlight > 0) return null;
	if (nowMs - lastGateAckRetryAtMs < STUDIO_GATE_ACK_RETRY_INTERVAL_MS) return null;
	lastGateAckRetryAtMs = nowMs;
	return reportGateSnapshot(options);
}
