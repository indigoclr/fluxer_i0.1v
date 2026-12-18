// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	evaluateStudioSenderProof,
	studioAudioShareEffectiveEnabled,
	studioAudioShareIntentEnabled,
	studioSenderProofAudible,
	studioWorkletReportAgeMs,
	startStudioPcmBridge,
	studioShareDesignationKey,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
	type StudioBridgePublishCounters,
	type StudioMasterSenderProof,
	type StudioWorkletProofCounters,
} from '@app/features/voice/studio/StudioPcmBridge';
import {
	applyStudioVoiceGateAckSnapshot,
	getStudioVoiceGateAckState,
	onStudioVoiceGateAckChange,
	onStudioVoiceGateDesiredChange,
	retryStudioVoiceGateAck,
} from '@app/features/voice/engine/StudioVoiceGate';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {
	getStandardMicSyncState,
	onStandardMicSyncChange,
	verifyStandardMicSync,
} from '@app/features/voice/studio/MicDeviceSync';
import {ensureStudioLocalMonitor} from '@app/features/voice/studio/StudioLocalMonitor';
import {resolveStudioSendMode, VOICE_SEND_GATE, type StudioSendMode} from '@app/features/voice/studio/StudioSendPolicy';
import type {LocalParticipant} from 'livekit-client';

/**
 * Room-lifecycle hook for the studio PCM bridge.
 *
 * Gate 0 foundation: the standard Fluxer microphone is the
 * only Fluxer voice send. Join, disconnect, reconnect, device
 * switching and peer playback do not depend on the studio
 * engine, mixer, plugins, Discord or sharing. This bridge is
 * started only for the existing direct audio-share track; a
 * bridge/engine failure is contained and never changes the
 * standard send or blocks disconnect/receive. The standard
 * send is temporary foundation, not a failure bypass.
 *
 * From Gate 1 the fixed track feeds Master OUT through this
 * same lifecycle seam. The Master track then publishes muted
 * and is enabled only after engine PCM arrives; failure is
 * explicit unavailable no-send, never a raw-microphone
 * fallback. Call mute and PTT gate Master OUT after the
 * master stage in the engine; neither mutes the direct-share
 * publication.
 */

/**
 * Decision clock for this lifecycle (06 audit 2026-12-18):
 * every freshness / deadline / retry / stall / age judgment
 * reads the MONOTONIC clock, so a wall-clock step (NTP,
 * manual change, VM resume) can neither expire a live send
 * nor freeze a dead one as fresh. The only wall-clock reads left
 * in this file stamps display ages (publishedAtMs,
 * proofAtMs, lastProofAtMs) or feeds the worklet-age wall
 * fallback for legacy reports without a mono stamp;
 * diagnostics compare those against a wall now and they
 * decide nothing when a mono stamp exists.
 */
function monoNowMs(): number {
	return performance.now();
}

interface StudioBridgeState {
	readonly activity: {readonly inCall: boolean; readonly liveSharing: boolean};
	readonly settings: StudioBridgeSettings;
}

interface StudioPcmGlobal {
	getState?: () => Promise<StudioBridgeState>;
	onState?: (callback: (state: StudioBridgeState) => void) => () => void;
}

interface StudioActivityGlobal {
	updateActivity?: (activity: unknown) => Promise<unknown>;
}

function studioGlobal(): StudioPcmGlobal | null {
	try {
		return (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm ?? null;
	} catch {
		return null;
	}
}

/**
 * Gate 0: the bridge runs only for a designated direct
 * audio-share output. It must not publish Master or make the
 * standard call depend on the engine. From Gate 1 it also
 * runs for the Master send while in a call / live sharing.
 */
function bridgeWanted(state: StudioBridgeState | null): boolean {
	if (state == null) return false;
	const share = state.settings.audioShare;
	// Intent, not effective enable: the bridge must exist
	// to present the placeholder card + self_stream while
	// the separation proof blocks the audio (fail-open
	// black, fail-closed audio).
	const shareDirectWanted =
		studioAudioShareIntentEnabled(state.settings) && (share?.outputName?.trim() ?? '') !== '';
	if (VOICE_SEND_GATE <= 0) return shareDirectWanted;
	if (state.activity.inCall || state.activity.liveSharing) return true;
	return shareDirectWanted;
}

/**
 * Hop evidence for the join -> activity ack -> bridgeWanted
 * -> bridge start -> bus-1 PCM -> publish-gate -> publication
 * chain. A call that sits at no-publication must name which
 * hop never fired (join seen? activity acked? bridge wanted?
 * bridge started? bus-1 frames? gate refused why? stale
 * publication republished?) instead of one opaque reason.
 * Exposed on the voice-send state diagnostics.
 */
export interface StudioVoiceHopCounters {
	readonly joinAttempts: number;
	readonly activityAckAttempts: number;
	readonly activityAckSuccesses: number;
	readonly activityAckFailures: number;
	readonly activityAckRetries: number;
	readonly bridgeWantedFalse: number;
	readonly bridgeStarts: number;
	readonly bridgeStartSuccesses: number;
	readonly bridgeStartFailures: number;
	/** Bus-1 (Master) PCM frames seen by the current bridge. */
	readonly bus1Frames: number;
	/** Publish/activation gate refusals by named reason. */
	readonly gateRefusalsByReason: Readonly<Record<string, number>>;
	/** Stale publications cleared + republished (bridge). */
	readonly staleRepublishes: number;
	readonly selfRecoveryTicks: number;
	/** Self-recovery ticks where a (muted M1) Master
	 * publication existed but bus-1 PCM was absent/stale:
	 * publication existence must not stop upstream
	 * activity/claim/engine re-drive. */
	readonly pcmStaleSelfRecoveryTicks: number;
	readonly getStateRefetches: number;
	readonly getStateRefetchFailures: number;
	/** Forced bridge restarts after sustained no-publication
	 * or published-but-not-ready Master: replaying deduped
	 * intents (activity re-report, state refetch, same-key
	 * reconcile) cannot revive a wedged bridge/context/
	 * track, so recovery escalates to a fresh bridge
	 * instead of ticking forever. */
	readonly forceBridgeRestarts: number;
	/** Self-recovery ticks where Master was published with
	 * fresh PCM but never became ready (activation proof /
	 * unmute failing) while the gate was open: publication
	 * existence must not stop escalation either. */
	readonly publishedNotReadySelfRecoveryTicks: number;
	/** Forced restarts from the published-but-not-ready
	 * path (subset of forceBridgeRestarts). */
	readonly forceBridgeRestartsPublishedNotReady: number;
	/** Master->publish arrival proof from the bridge. */
	readonly masterPublishAttempts: number;
	readonly gateBypassPublishes: number;
	readonly participantAbsentPublishes: number;
	readonly publishRetryTicks: number;
	readonly masterPublicationPresent: boolean | null;
	/** Claim/activity/consumer consistency (H-3): a resolved
	 * IPC reply is transport, not ownership. Unverified =
	 * old main with no claim echo; refusal/standby/mismatch
	 * are named the moment they are seen and re-election is
	 * requested, never counted as a successful claim. */
	readonly activityClaimGranted: number;
	/** Replies whose FINAL verdict was provisional. A
	 * provisional flag on a later record does not count when
	 * a preceding record already judged refused/standby/
	 * mismatch (precedence in evaluateStudioActivityClaimReply),
	 * and a refusal after a provisional record overrides it:
	 * this counts verdicts, not provisional flags seen. */
	readonly activityClaimProvisionalVerdicts: number;
	readonly activityClaimUnverified: number;
	readonly activityClaimRefusals: number;
	/** Consumer-disqualified automatic refusals: the named
	 * reply that stops the re-assert loop for the episode. */
	readonly activityConsumerDisqualifiedRefusals: number;
	/** Self-recovery ticks suppressed by that latch (no
	 * activity re-assert, no refetch, no forced restart). */
	readonly selfRecoverySuppressedConsumerDisqualifiedTicks: number;
	readonly activityClaimStandby: number;
	readonly activityClaimMismatches: number;
	readonly activityReelectionRequests: number;
	readonly activityConsumerMismatchTicks: number;
	readonly activityDesyncBridgeStarts: number;
	readonly lastActivityClaimVerdict: string | null;
	readonly lastActivityClaimReason: string | null;
}

const hopCounters = {
	joinAttempts: 0,
	activityAckAttempts: 0,
	activityAckSuccesses: 0,
	activityAckFailures: 0,
	activityAckRetries: 0,
	bridgeWantedFalse: 0,
	bridgeStarts: 0,
	bridgeStartSuccesses: 0,
	bridgeStartFailures: 0,
	bus1Frames: 0,
	gateRefusalsByReason: {} as Record<string, number>,
	selfRecoveryTicks: 0,
	pcmStaleSelfRecoveryTicks: 0,
	getStateRefetches: 0,
	getStateRefetchFailures: 0,
	forceBridgeRestarts: 0,
	publishedNotReadySelfRecoveryTicks: 0,
	forceBridgeRestartsPublishedNotReady: 0,
	activityClaimGranted: 0,
	activityClaimProvisionalVerdicts: 0,
	activityClaimUnverified: 0,
	activityClaimRefusals: 0,
	activityConsumerDisqualifiedRefusals: 0,
	selfRecoverySuppressedConsumerDisqualifiedTicks: 0,
	activityClaimStandby: 0,
	activityClaimMismatches: 0,
	activityReelectionRequests: 0,
	activityConsumerMismatchTicks: 0,
	activityDesyncBridgeStarts: 0,
	lastActivityClaimVerdict: null as string | null,
	lastActivityClaimReason: null as string | null,
};
/** Last claim verdict for this window's voice report. */
let lastClaimVerdict: string | null = null;
/** Consumer-disqualified refusal latch for this voice
 * episode: main named claimed:false /
 * pcm-target-consumer-disqualified, so automatic
 * re-assert, immediate re-election, desync re-election,
 * self-recovery refetch and forced bridge restart all
 * stop until an explicit entry (user join, share start,
 * badge one-click recovery) or fresh Master PCM proof
 * clears it. Automatic recovery is prohibited even as
 * sole consumer (04 ruling); ticking against the refusal
 * was the 378-refusal silent loop. */
let consumerDisqualifiedClaimRefused = false;

/** Explicit one-click claim recovery (badge) started a new
 * provisional episode in main: automatic self-recovery may
 * resume; proof still decides validity. Voice kind only. */
export function notifyStudioPcmClaimExplicitRecovery(kind: string): void {
	if (kind !== 'voice') return;
	consumerDisqualifiedClaimRefused = false;
	if (lastClaimVerdict === 'refused') lastClaimVerdict = null;
}
/** Participant present but main activity not wanting the
 * bridge since (desync deadline), and whether the local-
 * truth bridge already started for this episode. */
let activityDesyncSinceMs = 0;
let activityDesyncBridgeActive = false;
/** A joined participant is renderer truth; main activity
 * gets this long to agree before the consumer starts anyway
 * (unless the claim was explicitly refused/standby, where
 * another window owns the send). */
export const STUDIO_ACTIVITY_DESYNC_BRIDGE_MS = 3_000;

/** Main activity, or the local-truth bridge started after
 * the desync deadline. Activation/recovery must use this:
 * starting the consumer and then blocking its activation
 * on the same desynced flag would be a dead end. */
function effectiveBridgeWanted(state: StudioBridgeState | null): boolean {
	return bridgeWanted(state) || (activityDesyncBridgeActive && participant != null);
}

/**
 * Judge an updateActivity reply defensively (old main
 * returns a power plan only; newer main may echo the PCM
 * claim under several shapes). Only booleans/labels are
 * read; window ids are never stored. Pure, for tests.
 *
 * Record precedence is part of the verdict, stated
 * explicitly: records are scanned in shape order (top,
 * claim, pcmClaim, ... activity) and the FIRST record
 * judging refused/standby/mismatch returns at once — a
 * provisional flag on a LATER record never resurrects it,
 * and a refusal after a provisional record overrides the
 * provisional. Provisional is therefore a whole-reply
 * verdict (claimed + provisional on one record and no
 * disqualifying record anywhere), not a flag sighting.
 */
export function evaluateStudioActivityClaimReply(
	reply: unknown,
	desiredInCall: boolean,
): {
	verdict: 'granted' | 'provisional' | 'refused' | 'standby' | 'mismatch' | 'unverified';
	reason: string | null;
	consumerDisqualified: boolean;
	recoverable: boolean;
} {
	const records: Array<Record<string, unknown>> = [];
	const push = (value: unknown): void => {
		if (value != null && typeof value === 'object' && !Array.isArray(value)) {
			records.push(value as Record<string, unknown>);
		}
	};
	push(reply);
	if (reply != null && typeof reply === 'object') {
		const top = reply as Record<string, unknown>;
		for (const key of ['claim', 'pcmClaim', 'claimAck', 'pcmTargetClaim', 'activityAck', 'voiceAck', 'voiceClaim']) {
			push(top[key]);
			const nested = top[key];
			if (nested != null && typeof nested === 'object') {
				push((nested as Record<string, unknown>).voice);
			}
		}
		push(top.activity);
	}
	let sawClaim = false;
	let sawProvisional = false;
	let reason: string | null = null;
	for (const r of records) {
		if (typeof r.reason === 'string' && /^[a-z0-9][a-z0-9:_./-]{0,63}$/i.test(r.reason)) reason = r.reason;
		if (typeof r.error === 'string' && /^[a-z0-9][a-z0-9:_./-]{0,63}$/i.test(r.error)) reason = r.error;
		const status = [r.status, r.state, r.verdict, r.outcome].find((v) => typeof v === 'string') as string | undefined;
		const consumerDisqualified =
			r.consumerDisqualified === true || reason === 'pcm-target-consumer-disqualified';
		if (consumerDisqualified && r.provisional !== true) {
			// Named automatic refusal (or a disqualified
			// claimant serving by promotion): never granted,
			// never re-asserted automatically. Explicit
			// recovery only, even as sole consumer.
			return {
				verdict: 'refused',
				reason: 'pcm-target-consumer-disqualified',
				consumerDisqualified: true,
				recoverable: r.recoverable === true,
			};
		}
		if (r.isStandby === true || r.standby === true || status === 'standby') {
			return {verdict: 'standby', reason: reason ?? 'claim-standby', consumerDisqualified: false, recoverable: false};
		}
		if (
			r.refused === true || r.denied === true ||
			status === 'refused' || status === 'denied' || status === 'conflict' ||
			(desiredInCall && (r.isOwner === false || r.granted === false || r.accepted === false || r.claimed === false))
		) {
			return {verdict: 'refused', reason: reason ?? 'claim-refused', consumerDisqualified: false, recoverable: false};
		}
		if (typeof r.inCall === 'boolean' && r.inCall !== desiredInCall) {
			return {verdict: 'mismatch', reason: 'activity-in-call-mismatch', consumerDisqualified: false, recoverable: false};
		}
		if (
			r.isOwner === true || r.granted === true || r.accepted === true || r.claimed === true ||
			status === 'granted' || status === 'owner' || status === 'accepted' ||
			(typeof r.inCall === 'boolean' && r.inCall === desiredInCall && ('isOwner' in r || 'granted' in r || 'claim' in r))
		) {
			sawClaim = true;
			// Re-elected provisionally: destination wired,
			// validity awaits silent-probe proof (real audio
			// zero). Not granted, not refused.
			if (r.provisional === true) sawProvisional = true;
		}
	}
	if (sawProvisional) {
		return {
			verdict: 'provisional',
			reason: 'explicit-episode-awaiting-consumer-proof',
			consumerDisqualified: true,
			recoverable: false,
		};
	}
	return sawClaim
		? {verdict: 'granted', reason, consumerDisqualified: false, recoverable: false}
		: {verdict: 'unverified', reason, consumerDisqualified: false, recoverable: false};
}
/** Last activation-block reason counted (transition-only). */
let lastGateRefusalReason: string | null = null;

function countGateRefusal(reason: string | null): void {
	if (reason == null) {
		lastGateRefusalReason = null;
		return;
	}
	if (reason === lastGateRefusalReason) return;
	lastGateRefusalReason = reason;
	hopCounters.gateRefusalsByReason[reason] = (hopCounters.gateRefusalsByReason[reason] ?? 0) + 1;
}

export function getStudioVoiceHopCounters(): StudioVoiceHopCounters {
	const content =
		typeof handle?.masterContentCounters === 'function' ? handle.masterContentCounters() : null;
	if (content != null && content.frames > hopCounters.bus1Frames) {
		hopCounters.bus1Frames = content.frames;
	}
	const publish =
		typeof handle?.publishCounters === 'function' ? handle.publishCounters() : null;
	const gateRefusalsByReason: Record<string, number> = {...hopCounters.gateRefusalsByReason};
	for (const [reason, count] of Object.entries(publish?.gateRefusalsByReason ?? {})) {
		gateRefusalsByReason[reason] = (gateRefusalsByReason[reason] ?? 0) + count;
	}
	return {
		...hopCounters,
		bus1Frames: Math.max(hopCounters.bus1Frames, publish?.bus1Frames ?? 0),
		gateRefusalsByReason,
		staleRepublishes: publish?.staleRepublishes ?? 0,
		masterPublishAttempts: publish?.masterPublishAttempts ?? 0,
		gateBypassPublishes: publish?.gateBypassPublishes ?? 0,
		participantAbsentPublishes: publish?.participantAbsentPublishes ?? 0,
		publishRetryTicks: publish?.publishRetryTicks ?? 0,
		masterPublicationPresent: publish?.masterPublicationPresent ?? null,
	};
}

/**
 * Named reason when the bridge is not wanted. Gate 0 is the
 * only gate whose wanted voice send is the standard mic;
 * from Gate 1 a joined call whose activity/share state does
 * not want the bridge is `bridge-not-wanted` explicit
 * no-send, never mislabelled `gate0-standard-send` (that
 * label hid the activity-ack hop behind a foundation send
 * that does not exist at this gate). Pure, for tests.
 */
export function studioBridgeNotWantedReason(
	voiceWanted: boolean,
	gate: number = VOICE_SEND_GATE,
): string {
	if (voiceWanted && gate <= 0) return 'gate0-standard-send';
	return 'bridge-not-wanted';
}

/**
 * Self-recovery decision (pure, for tests): while a room
 * participant exists and no Master publication is live, the
 * 1 s timer re-reports activity and refetches bridge state
 * instead of trusting that the join-time activity report /
 * state broadcast / getState each landed exactly once.
 * `masterPublished: null` = presence unknown (no bridge
 * handle accessor); recover only when the bridge is not
 * even wanted, since a wanted bridge is watchdog-owned.
 *
 * A published-but-PCM-stale Master recovers too: the M1
 * muted pre-publish makes masterPublished true while the
 * broken hop is upstream (activity aggregate, PCM target
 * claim, engine activity), and gating recovery on
 * no-publication alone left that call at explicit no-send
 * forever — the watchdog only names the block, it never
 * re-drives upstream. PCM freshness is the evidence, not
 * publication existence. `masterPcmFresh: null` = unknown
 * (no handle), which keeps the old decision.
 */
export function shouldStudioSelfRecover(input: {
	readonly hasParticipant: boolean;
	readonly masterPublished: boolean | null;
	readonly bridgeWanted: boolean;
	readonly publishMaster?: boolean;
	readonly masterPcmFresh?: boolean | null;
}): boolean {
	if (!input.hasParticipant) return false;
	if (input.publishMaster === true && input.masterPcmFresh === false) return true;
	if (input.masterPublished === false) return true;
	return input.masterPublished === null && !input.bridgeWanted;
}

/** Consecutive unpublished self-recovery ticks (1 s each)
 * before recovery escalates from replaying deduped intents
 * to forcing a fresh bridge (new AudioContext/worklet/track/
 * publication). Re-report + refetch + same-key reconcile all
 * dedupe when nothing changed, so a wedged bridge/context/
 * publish path otherwise ticks forever at no-publication. */
export const STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS = 5;
/** Minimum spacing between forced restarts (bounded
 * churn; each restart re-proves PCM and sender proof). */
export const STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS = 15_000;
/** Consecutive published-but-not-ready ticks (1 s each:
 * Master published, PCM fresh, gate open, masterReady
 * still false) before escalation. Longer than the
 * unpublished bound: activation proof (2 s) plus unmute
 * backoff retries get a real chance on this bridge first. */
export const STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS = 10;
/** Send-active (unmute/proof) failures on this handle that
 * escalate sooner than the tick bound: the proof loop is
 * demonstrably failing, not merely slow. */
export const STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES = 3;

/** Activation blocks a fresh bridge can plausibly clear
 * (its own context/rate measurement). Every other block
 * (gate ack, fixed-input capture, mic sync, not routed,
 * PCM stopped, restart/stop in flight, unknown reasons)
 * is external or already handled elsewhere: forcing a
 * bridge there is churn, never recovery. */
const STUDIO_BRIDGE_LOCAL_ACTIVATION_BLOCKS: ReadonlySet<string> = new Set([
	'master-context-sample-rate-mismatch',
	'master-context-not-running',
	'studio-pcm-rate-invalid',
	'studio-pcm-rate-unmeasured',
]);

/** Send-active failure reasons a fresh bridge can clear.
 * Upstream content silence/residue and adapter timeouts
 * are NOT local: restarting there amplifies the loop
 * (proof fail -> restart -> unmeasured -> proof fail). */
export function isStudioBridgeLocalSendFailureReason(
	reason: string | null | undefined,
): boolean {
	if (reason == null) return false;
	return (
		reason.startsWith('master-context-') ||
		reason.startsWith('studio-pcm-rate-') ||
		reason.startsWith('master-worklet-') ||
		reason.startsWith('master-sender-') ||
		reason === 'master-unmute-failed'
	);
}

/** Capped exponential restart spacing: 15s,30s,60s,120s. */
export function studioForceBridgeRestartIntervalMs(restartCount: number): number {
	return Math.min(120_000, STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS * 2 ** Math.max(0, restartCount));
}

export function isStudioBridgeLocalActivationBlockReason(
	reason: string | null | undefined,
): boolean {
	return reason != null && STUDIO_BRIDGE_LOCAL_ACTIVATION_BLOCKS.has(reason);
}

/** Evidence that one unpublished tick is a bridge-local
 * fault period: Master routed to publish, gate open (silence
 * not intended), PCM fresh (upstream delivering), no
 * external activation block (a named local block is the
 * wedge itself, not external), and no non-local send-active
 * failure latched. Anything else — not routed, gate closed,
 * PCM absent/stale/unknown, gate-ack / mic-sync / fixed-input
 * / claim / stop-in-flight blocks, upstream-content or
 * adapter-timeout failures — is a period a fresh bridge
 * cannot clear. */
export interface StudioUnpublishedTickEvidence {
	readonly bridgeWanted: boolean;
	readonly masterPublished: boolean | null;
	readonly publishMaster?: boolean;
	readonly masterPcmFresh?: boolean | null;
	readonly masterGateClosed?: boolean;
	readonly activationBlockReason?: string | null;
	readonly sendActiveFailureCount?: number;
	readonly sendActiveFailureReason?: string | null;
}

export function isStudioUnpublishedTickEligible(
	input: StudioUnpublishedTickEvidence,
): boolean {
	if (!input.bridgeWanted || input.masterPublished !== false) return false;
	if (input.publishMaster !== true) return false;
	if (input.masterGateClosed !== false) return false;
	if (input.masterPcmFresh !== true) return false;
	if (
		input.activationBlockReason != null &&
		!isStudioBridgeLocalActivationBlockReason(input.activationBlockReason)
	) {
		return false;
	}
	if (
		(input.sendActiveFailureCount ?? 0) > 0 &&
		!isStudioBridgeLocalSendFailureReason(input.sendActiveFailureReason)
	) {
		return false;
	}
	return true;
}

/** Next consecutive-unpublished tick count. Only eligible
 * local-fault ticks accumulate; an ineligible tick resets
 * the count instead of merely pausing it, so a long
 * external/intended-silence period (muted, PCM absent, gate
 * ack failed, …) can never pre-charge the escalation and
 * fire a forced restart on the first eligible tick — the
 * sustained evidence must be sustained *eligible* evidence,
 * exactly like the published-but-not-ready counter. */
export function nextStudioUnpublishedTicks(
	previousTicks: number,
	input: StudioUnpublishedTickEvidence,
): number {
	return isStudioUnpublishedTickEligible(input) ? previousTicks + 1 : 0;
}

/** Unpublished-tick accumulation bound to one bridge handle
 * identity. The evidence is about *this* bridge's publish
 * wedge, so a replacement handle (forced restart, settings /
 * participant / key change, any stop+start between two 1 s
 * self-recovery ticks) must start from zero and accumulate
 * only its own eligible ticks: inheriting the predecessor's
 * count let a fresh bridge be force-restarted on its first
 * eligible tick (or as soon as the restart backoff expired)
 * with no sustained evidence against it. A null handle never
 * accumulates. */
export interface StudioUnpublishedTickState<THandle> {
	readonly handle: THandle | null;
	readonly ticks: number;
}

export function nextStudioUnpublishedTickState<THandle>(
	previous: StudioUnpublishedTickState<THandle>,
	handle: THandle | null,
	input: StudioUnpublishedTickEvidence,
): StudioUnpublishedTickState<THandle> {
	if (handle == null || !isStudioUnpublishedTickEligible(input)) {
		return {handle, ticks: 0};
	}
	return {handle, ticks: previous.handle === handle ? previous.ticks + 1 : 1};
}

export function shouldStudioForceBridgeRestart(input: {
	readonly hasParticipant: boolean;
	readonly hasHandle: boolean;
	readonly bridgeWanted: boolean;
	readonly masterPublished: boolean | null;
	readonly consecutiveUnpublishedTicks: number;
	readonly msSinceLastForceRestart: number | null;
	/** Published-but-not-ready evidence (all optional so
	 * the unpublished decision keeps its old shape). */
	readonly masterReady?: boolean;
	readonly publishMaster?: boolean;
	readonly masterPcmFresh?: boolean | null;
	/** Desired gate intentionally closed (user muted /
	 * PTT-gated / send-blocked): silence is intended. */
	readonly masterGateClosed?: boolean;
	readonly consecutivePublishedNotReadyTicks?: number;
	/** Send-active failures latched against this handle. */
	readonly sendActiveFailureCount?: number;
	readonly sendActiveFailureReason?: string | null;
	readonly activationBlockReason?: string | null;
	readonly forceRestartCount?: number;
}): boolean {
	if (!input.hasParticipant || !input.hasHandle || !input.bridgeWanted) return false;
	if (
		input.msSinceLastForceRestart != null &&
		input.msSinceLastForceRestart <
			studioForceBridgeRestartIntervalMs(input.forceRestartCount ?? 0)
	) {
		return false;
	}
	if (input.masterPublished === false) {
		// Local faults only, same rule as the published
		// branch below. Sustained no-publication alone does
		// not prove a bridge-local wedge: upstream silence /
		// residue (PCM absent or stale, content-silent
		// failure), intended silence (gate closed), an
		// external activation block (gate ack, mic sync,
		// fixed-input, claim refusal, stop in flight) or a
		// non-local send failure (adapter timeout, upstream
		// content) must never restart-churn the bridge —
		// a fresh bridge cannot clear any of them and the
		// restart only re-enters the same state. The local
		// evidence is: Master routed to publish, gate open,
		// PCM fresh (upstream is delivering), no external
		// block, and no non-local failure latched; then a
		// sustained missing publication is this bridge's
		// own publish wedge. Not routed to publish at all
		// is intentional: never churn. Backoff spacing
		// above (15s doubling to the 120s cap) is unchanged.
		// The tick counter accumulates only over this same
		// eligible evidence (nextStudioUnpublishedTicks), so
		// the bound below is sustained eligible time, never
		// pre-charged by an ineligible period.
		if (!isStudioUnpublishedTickEligible(input)) return false;
		return input.consecutiveUnpublishedTicks >= STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS;
	}
	// Published-but-dead Master: a muted/wedged publication
	// with fresh PCM whose activation proof keeps failing
	// used to retry the same bridge forever, because
	// escalation required no-publication. Escalate only on
	// sustained evidence and never against intended
	// silence: gate closed, PCM absent/stale (upstream
	// self-recovery owns that), Master not routed, an
	// external activation block, or a media-adapter
	// listener timeout (a fresh bridge cannot clear it)
	// all stay put.
	if (input.masterPublished !== true) return false;
	if (input.publishMaster !== true || input.masterReady !== false) return false;
	if (input.masterPcmFresh !== true || input.masterGateClosed === true) return false;
	if (
		input.activationBlockReason != null &&
		!isStudioBridgeLocalActivationBlockReason(input.activationBlockReason)
	) {
		return false;
	}
	// Local faults only: a named local block or local
	// send-active failure. Null/unknown/upstream reasons
	// never force a restart.
	const localFault =
		isStudioBridgeLocalActivationBlockReason(input.activationBlockReason) ||
		((input.sendActiveFailureCount ?? 0) > 0 &&
			isStudioBridgeLocalSendFailureReason(input.sendActiveFailureReason));
	if (!localFault) return false;
	const ticks = input.consecutivePublishedNotReadyTicks ?? 0;
	if (ticks >= STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS) return true;
	return (
		ticks >= 1 &&
		(input.sendActiveFailureCount ?? 0) >=
			STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES
	);
}

/** Report call activity to main; contained so it can never break a call. */
function reportCallActivity(inCall: boolean, retry = false, reelection = false, explicitJoin = false): void {
	// Consumer-disqualified latch: automatic retry/re-election
	// re-asserts stop for this episode. A fresh join report
	// (explicit user join or automatic reconnect, retry=false)
	// still goes once and re-latches on the named refusal;
	// leave (inCall:false) always goes.
	if (inCall && (retry || reelection) && !explicitJoin && consumerDisqualifiedClaimRefused) return;
	if (explicitJoin && inCall) consumerDisqualifiedClaimRefused = false;
	// Exactly-once ack terminal: attempts = successes +
	// failures (+ in-flight). A synchronous throw from the
	// bridge call is a failure, not residue; a throw while
	// judging a reply must not count success AND failure.
	let ackAttemptCounted = false;
	let ackResolved = false;
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		if (api?.updateActivity == null) return;
		// The ack is a hop, not fire-and-forget: main applies
		// inCall before replying, so a lost/rejected report
		// leaves activity.inCall false, bridgeWanted false and
		// no publication for the whole call. Count the ack;
		// the self-recovery timer retries while unpublished.
		hopCounters.activityAckAttempts += 1;
		ackAttemptCounted = true;
		if (retry) hopCounters.activityAckRetries += 1;
		void api
			// A retry is a re-drive, not a replay: main/engine
			// dedupe would otherwise swallow it exactly when
			// their applied activity desynced from the call
			// (PCM absent while every local flag says inCall).
			.updateActivity({
				inCall,
				source: 'voice',
				...(retry || reelection ? {forceActivityRedrive: true} : {}),
				...(reelection ? {claimReelectionRequest: true} : {}),
				// C-2: only the join operation itself is an
				// explicit binding; retry/re-election/self-
				// recovery re-reports never carry it, so they
				// cannot undo a consumer disqualification.
				...(explicitJoin && inCall ? {explicitOperation: 'voice-join'} : {}),
			})
			.then((reply: unknown) => {
				// Transport success is not ownership: a denied
				// non-owner report used to count exactly like a
				// granted claim, so this window believed it owned
				// PCM it would never receive. Success counts
				// only after the reply is judged, so a judging
				// throw resolves as failure alone.
				const {verdict, reason, consumerDisqualified} =
					evaluateStudioActivityClaimReply(reply, inCall);
				ackResolved = true;
				hopCounters.activityAckSuccesses += 1;
				lastClaimVerdict = verdict;
				hopCounters.lastActivityClaimVerdict = verdict;
				hopCounters.lastActivityClaimReason = reason;
				if (verdict === 'granted') {
					hopCounters.activityClaimGranted += 1;
					consumerDisqualifiedClaimRefused = false;
				} else if (verdict === 'provisional') {
					hopCounters.activityClaimProvisionalVerdicts += 1;
					consumerDisqualifiedClaimRefused = false;
				} else if (verdict === 'unverified') hopCounters.activityClaimUnverified += 1;
				else if (verdict === 'standby') hopCounters.activityClaimStandby += 1;
				else if (verdict === 'refused') {
					hopCounters.activityClaimRefusals += 1;
					if (consumerDisqualified) {
						hopCounters.activityConsumerDisqualifiedRefusals += 1;
						consumerDisqualifiedClaimRefused = true;
						console.warn(
							'[studio] voice PCM claim refused: consumer-disqualified; automatic re-assert stopped, explicit recovery only',
						);
					}
				} else hopCounters.activityClaimMismatches += 1;
				if (
					inCall &&
					verdict !== 'granted' &&
					verdict !== 'provisional' &&
					verdict !== 'unverified' &&
					!consumerDisqualified &&
					!reelection
				) {
					// Named immediately + one re-election request
					// now (the 1 s self-recovery owns later ones,
					// so a persistent refusal cannot spin IPC).
					hopCounters.activityReelectionRequests += 1;
					console.warn(`[studio] voice activity claim ${verdict} (${reason ?? 'unnamed'}); requesting re-election`);
					reportCallActivity(true, true, true);
				}
			})
			.catch(() => {
				if (!ackResolved) {
					ackResolved = true;
					hopCounters.activityAckFailures += 1;
				}
			});
	} catch {
		// Desktop bridge absent (web): nothing to start.
		// A counted attempt whose bridge call threw
		// synchronously still resolves, as a failure.
		if (ackAttemptCounted && !ackResolved) {
			ackResolved = true;
			hopCounters.activityAckFailures += 1;
		}
	}
}

/** Report encoder overload from share stats (auto-tier input). */
export function notifyStudioEncodeOverload(overload: boolean): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api?.updateActivity?.({encodeOverload: overload, source: 'screen'}).catch(() => undefined);
	} catch {
		// Desktop bridge absent (web).
	}
}

export interface StudioScreenShareIdentity {
	readonly inputKind: string;
	readonly inputGroup?: string | null;
	readonly deviceId?: string | null;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	readonly channelPairStart?: number | null;
}

export interface StudioScreenShareIntent {
	readonly liveSharing: boolean;
	readonly screenShareAudioDirect: boolean;
	readonly screenShareAudioOutput: StudioScreenShareIdentity | null;
}

export interface StudioScreenShareReportAck {
	readonly ok: boolean;
	readonly engineAcked: boolean;
	readonly error: string | null;
	/** Main seq echoed by the engine ack (null on web). */
	readonly seq: number | null;
	readonly echo: StudioScreenShareIntent | null;
}

export interface StudioScreenShareReportState {
	readonly intent: StudioScreenShareIntent | null;
	readonly lastAckSeq: number | null;
	readonly lastFailure: string | null;
	/** Lease-renewal interval armed (live intent only). */
	readonly periodicTimerArmed: boolean;
	readonly counters: {
		readonly attempts: number;
		readonly successes: number;
		readonly failures: number;
		readonly deadlineExpirations: number;
		readonly echoMismatches: number;
		readonly periodicReports: number;
	};
}

const UNKNOWN_SCREEN_IDENTITY: StudioScreenShareIdentity = {
	inputKind: 'unknown-system-audio',
	inputGroup: null,
	deviceId: null,
	targetProcessId: null,
	targetProcessName: null,
	channelPairStart: null,
};

/**
 * Single owner of the screen-share suppression report in
 * the renderer. Every start/stop/restore/teardown/
 * disconnect report goes through here: intent is sent to
 * main, main binds it to this window under a lease, the
 * engine acks applying the complete tuple with the main
 * seq, and only then may a direct track publish. Failures
 * are named, counted and kept in state (never swallowed);
 * while live, the intent is re-reported periodically to
 * renew the main lease.
 */
let screenIntent: StudioScreenShareIntent | null = null;
let screenReportSeq = 0;
let screenLastAckSeq: number | null = null;
let screenLastFailure: string | null = null;
let screenReportInFlight = false;
let screenPeriodicQueued = false;
let screenPeriodicTimer: ReturnType<typeof setInterval> | null = null;
const screenCounters = {
	attempts: 0,
	successes: 0,
	failures: 0,
	deadlineExpirations: 0,
	echoMismatches: 0,
	periodicReports: 0,
};
let screenReportQueue: Promise<unknown> = Promise.resolve();

export function getStudioScreenShareReportState(): StudioScreenShareReportState {
	return {
		intent: screenIntent,
		lastAckSeq: screenLastAckSeq,
		lastFailure: screenLastFailure,
		periodicTimerArmed: screenPeriodicTimer != null,
		counters: {...screenCounters},
	};
}

function normalizeScreenIntent(
	active: boolean,
	audioDirect: boolean,
	audioOutput?: StudioScreenShareIdentity | null,
): StudioScreenShareIntent {
	return {
		liveSharing: active,
		screenShareAudioDirect: active && audioDirect,
		// Same-output identity: only the mixer input
		// capturing this output is suppressed. A live
		// direct share with unknown identity is
		// unknown-system (render/process suppressed),
		// never absent: doubling is worse.
		screenShareAudioOutput:
			active && audioDirect ? (audioOutput ?? UNKNOWN_SCREEN_IDENTITY) : null,
	};
}

function screenIdentityMatches(
	desired: StudioScreenShareIdentity | null,
	echo: StudioScreenShareIdentity | null,
): boolean {
	if (desired == null || echo == null) return desired == null && echo == null;
	return (
		desired.inputKind === echo.inputKind &&
		(desired.inputGroup ?? null) === (echo.inputGroup ?? null) &&
		(desired.deviceId ?? null) === (echo.deviceId ?? null) &&
		(desired.targetProcessId ?? null) === (echo.targetProcessId ?? null) &&
		(desired.targetProcessName ?? null) === (echo.targetProcessName ?? null) &&
		(desired.channelPairStart ?? null) === (echo.channelPairStart ?? null)
	);
}

async function sendScreenIntentOnce(
	intent: StudioScreenShareIntent,
	deadlineMs: number,
	explicitShareStart = false,
): Promise<StudioScreenShareReportAck> {
	screenCounters.attempts += 1;
	screenReportSeq += 1;
	const fail = (error: string): StudioScreenShareReportAck => {
		screenCounters.failures += 1;
		screenLastFailure = error;
		console.warn(`[studio] screen suppression report failed: ${error}`);
		return {ok: false, engineAcked: false, error, seq: null, echo: null};
	};
	let api: StudioActivityGlobal | undefined;
	try {
		api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
	} catch {
		api = undefined;
	}
	if (api?.updateActivity == null) {
		// Web: no studio engine / Master OUT exists, so no
		// suppression hop to prove.
		screenCounters.successes += 1;
		screenLastFailure = null;
		return {ok: true, engineAcked: false, error: null, seq: null, echo: intent};
	}
	screenReportInFlight = true;
	try {
		const reply = await Promise.race([
			api.updateActivity({
				...intent,
				screenReportSeq,
				source: 'screen',
				// C-2: share-start transition only; the 1 s
				// lease renewal and mute/state re-reports
				// never carry the explicit binding.
				...(explicitShareStart && intent.liveSharing ? {explicitOperation: 'share-start'} : {}),
			}),
			new Promise<never>((_resolve, reject) => {
				setTimeout(
					() => reject(new Error('screen-suppression-ack-deadline')),
					deadlineMs,
				);
			}),
		]);
		const ack = (reply as {screenAck?: Record<string, unknown>} | null)?.screenAck;
		if (ack == null || typeof ack.seq !== 'number') {
			screenCounters.echoMismatches += 1;
			return fail('screen-suppression-ack-missing-echo');
		}
		const echo: StudioScreenShareIntent = {
			liveSharing: ack.liveSharing === true,
			screenShareAudioDirect: ack.screenShareAudioDirect === true,
			screenShareAudioOutput:
				(ack.screenShareAudioOutput as StudioScreenShareIdentity | null) ?? null,
		};
		if (
			echo.liveSharing !== intent.liveSharing ||
			echo.screenShareAudioDirect !== intent.screenShareAudioDirect ||
			!screenIdentityMatches(intent.screenShareAudioOutput, echo.screenShareAudioOutput)
		) {
			screenCounters.echoMismatches += 1;
			return fail('screen-suppression-ack-echo-mismatch');
		}
		if (ack.ok !== true) {
			return fail(
				typeof ack.error === 'string'
					? ack.error
					: 'screen-suppression-ack-failed',
			);
		}
		// Share entry matrix: explicit share-start may open a
		// provisional voice episode (clears the refusal latch);
		// a named consumer-disqualified refusal on any screen
		// report latches automatic voice re-assert. The 1 s
		// lease renewal itself must continue (suppression),
		// main dedupes its refusal count/log per episode.
		const screenClaim = (reply as {pcmClaim?: Record<string, unknown>} | null)?.pcmClaim;
		if (screenClaim != null) {
			if (
				screenClaim.reason === 'pcm-target-consumer-disqualified' ||
				(screenClaim.consumerDisqualified === true && screenClaim.provisional !== true)
			) {
				if (participant != null) consumerDisqualifiedClaimRefused = true;
			} else if (explicitShareStart && screenClaim.claimed === true) {
				consumerDisqualifiedClaimRefused = false;
			}
		}
		screenCounters.successes += 1;
		screenLastAckSeq = ack.seq;
		screenLastFailure = null;
		return {
			ok: true,
			engineAcked: ack.engineAcked === true,
			error: null,
			seq: ack.seq,
			echo,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message === 'screen-suppression-ack-deadline') {
			screenCounters.deadlineExpirations += 1;
		}
		return fail(message);
	} finally {
		screenReportInFlight = false;
	}
}

function armScreenPeriodicReport(): void {
	if (screenPeriodicTimer != null) return;
	screenPeriodicTimer = setInterval(() => {
		if (screenIntent?.liveSharing !== true || screenReportInFlight || screenPeriodicQueued) return;
		// Lease renewal rides the same owner queue as explicit
		// reports: sending it beside the queue let a stale
		// periodic tuple land in main after a newer explicit
		// intent and overwrite its suppression until the next
		// tick. The intent is read at execution, so a queued
		// renewal never re-sends a superseded tuple (and a
		// clear queued ahead of it cancels the renewal).
		screenPeriodicQueued = true;
		const run = screenReportQueue.then(async () => {
			try {
				const intent = screenIntent;
				if (intent?.liveSharing !== true) return;
				screenCounters.periodicReports += 1;
				await sendScreenIntentOnce(intent, 2_500);
			} finally {
				screenPeriodicQueued = false;
			}
		});
		screenReportQueue = run.catch(() => undefined);
	}, 1_000);
}

function disarmScreenPeriodicReport(): void {
	if (screenPeriodicTimer == null) return;
	clearInterval(screenPeriodicTimer);
	screenPeriodicTimer = null;
}

/**
 * Report a screen-share suppression intent and wait for the
 * engine-applied ack (complete echo + main seq) within the
 * deadline. Serialized through the single owner queue so
 * start/stop/restore/teardown reports cannot interleave.
 */
export function reportStudioScreenShareIntent(
	active: boolean,
	audioDirect = false,
	audioOutput?: StudioScreenShareIdentity | null,
	deadlineMs = 2_500,
	options?: {readonly explicitShareStart?: boolean},
): Promise<StudioScreenShareReportAck> {
	const intent = normalizeScreenIntent(active, audioDirect, audioOutput);
	// C-2: a liveSharing transition alone is NOT an explicit
	// operation: automatic share restore after reconnect /
	// mesh conversion / startup also transitions false->true
	// (disconnect cleared the intent). Only a caller bound to
	// the user's share-start operation may pass
	// explicitShareStart; restore/refine/renewal never do.
	const explicitShareStart = options?.explicitShareStart === true && intent.liveSharing;
	screenIntent = intent;
	// The 1 s lease-renewal interval exists only while live:
	// it used to stay armed (waking every second, guarded to
	// a no-op) for the rest of the session after first share.
	if (intent.liveSharing) armScreenPeriodicReport();
	else disarmScreenPeriodicReport();
	const run = screenReportQueue.then(() => sendScreenIntentOnce(intent, deadlineMs, explicitShareStart));
	screenReportQueue = run.catch(() => undefined);
	return run;
}

/** Clear the screen intent through the owner (disconnect /
 * teardown finally paths). */
export function clearStudioScreenShareReport(
	deadlineMs = 2_500,
): Promise<StudioScreenShareReportAck> {
	return reportStudioScreenShareIntent(false, false, null, deadlineMs);
}

/** Fire-and-forget wrapper for legacy callers: still the
 * single owner, failures named + counted in state. */
export function notifyStudioScreenShareActive(
	active: boolean,
	audioDirect = false,
	audioOutput?: StudioScreenShareIdentity | null,
): void {
	void reportStudioScreenShareIntent(active, audioDirect, audioOutput);
}

let participant: LocalParticipant | null = null;
let handle: StudioBridgeHandle | null = null;
let handleKey: string | null = null;
let handleParticipant: LocalParticipant | null = null;
let generation = 0;
let unsubscribeState: (() => void) | null = null;
/** Self-recovery escalation state: consecutive unpublished
 * ticks (bound to the handle they were observed against, so
 * a replacement bridge never inherits them), last forced
 * restart, and the pending force flag the next reconcile
 * consumes (same-key handle is stopped and a fresh bridge
 * started instead of reusing the wedged one). */
let unpublishedTickState: StudioUnpublishedTickState<StudioBridgeHandle> = {handle: null, ticks: 0};
/** Consecutive published-but-not-ready ticks against one
 * handle (reset on handle change so a fresh bridge never
 * inherits its predecessor's escalation evidence). */
let consecutivePublishedNotReadyTicks = 0;
let publishedNotReadyHandle: StudioBridgeHandle | null = null;
let lastForceBridgeRestartAtMs = 0;
let forceBridgeRestartCount = 0;
let forceBridgeRestartPending = false;
// Reconciles are serialized AND coalesced by one owner: at
// most one reconcile runs and at most one more is pending,
// always against the latest desired state. The previous
// unbounded promise chain appended a full reconcile (each
// re-running migration/verification/start/stop timeouts)
// per state push, so under churn the queue — and with it a
// disconnect stop or a fail-closed flip — could lag without
// bound behind stale work. Latest-state-wins coalescing
// bounds the lag to one running + one pending reconcile.
let reconcileRunning = false;
let reconcilePending = false;
let reconcilePendingPromise: Promise<void> | null = null;
let reconcilePendingResolve: (() => void) | null = null;
let latestState: StudioBridgeState | null = null;

/**
 * Voice-channel audio bitrate cap (bps) for the current call,
 * resolved by the connection/media adapters from the channel
 * + guild features (the same cap the standard mic obeys).
 * A-7: the studio publish plan degrades RED -> bitrate ->
 * stereo against this cap instead of publishing 320 kbps +
 * RED + DTX-off into a 64-384 kbps channel. Null = no channel
 * known yet (share-only/pre-join): desired plan stands.
 * Part of the bridge key: a cap change republishes under the
 * new plan rather than silently keeping the old wire rate.
 */
let channelBitrateCapBps: number | null = null;

function withChannelCap(settings: StudioBridgeSettings): StudioBridgeSettings {
	return {...settings, channelBitrateCapBps};
}

export function getStudioChannelBitrateCapBps(): number | null {
	return channelBitrateCapBps;
}

/** Channel cap changed (join / channel bitrate edit): re-drive
 * reconcile so the bridge restarts under the new publish plan. */
export function notifyStudioChannelBitrateCap(capBps: number | null): void {
	const next = typeof capBps === 'number' && Number.isFinite(capBps) && capBps > 0 ? Math.round(capBps) : null;
	if (next === channelBitrateCapBps) return;
	channelBitrateCapBps = next;
	if (participant != null && latestState != null) void reconcile(latestState);
}

/**
 * Reconcile-chain evidence counters. `coalesced` counts
 * state pushes that replaced an already-pending reconcile
 * instead of queueing behind it; `listenerTimeouts` counts
 * voice-send callers released at their deadline;
 * `listenerDeliveryTimeouts` counts individual listeners
 * that missed the per-listener delivery deadline (delivery
 * then moves on latest-wins instead of blocking every
 * later state behind one hang); `listenerDeliveryFailures`
 * counts listeners that threw/rejected inside the deadline;
 * `listenerLateSettles` counts timed-out listeners that
 * settled afterwards (discarded, never proof of delivery).
 * Diagnostics read these through
 * getStudioBridgeReconcileCounters / voice-send state.
 */
export interface StudioBridgeReconcileCounters {
	readonly requested: number;
	readonly materialSkipped?: number;
	readonly coalesced: number;
	readonly started: number;
	readonly completed: number;
	readonly failed: number;
	readonly listenerTimeouts: number;
	readonly listenerDeliveryTimeouts: number;
	readonly listenerDeliveryFailures: number;
	readonly listenerLateSettles: number;
	readonly listenerCoalesced: number;
	readonly activationCoalesced: number;
	readonly stopFailures: number;
	/** Reconciles abandoned at the overall deadline: the
	 * chain moved on to the latest state instead of letting
	 * one slow reconcile (migration/verify/update/start/
	 * activation steps each bounded, sum unbounded)滞留
	 * disconnect and fail-closed flips behind it. */
	readonly deadlineExpiries: number;
	/** Decision points where a deadline-abandoned (zombie)
	 * reconcile reached a publish/start/stop/activation
	 * mutation and was discarded by episode instead of
	 * overwriting or resurrecting newer state. */
	readonly zombieDiscards: number;
	/** Abandoned reconciles whose promise settled after
	 * their deadline (discarded, never counted completed). */
	readonly zombieLateSettles: number;
	/** Deadline expiries that drained the latest state
	 * (pending drain, or bounded-backoff retry when the
	 * latest state had no pending waiter). */
	readonly deadlineDrains: number;
	/** Reconcile callers released when the episode covering
	 * their state completed or hit its deadline, instead
	 * of waiting through unbounded later churn. */
	readonly waiterReleases: number;
	/** Orphaned handles registered for bounded stop retry
	 * (late/superseded starts), and their stop outcomes. */
	readonly orphanRegistrations: number;
	readonly orphanStopAttempts: number;
	readonly orphanStopFailures: number;
	readonly orphanStopSuccesses: number;
	/** Orphans released at the bind deadline / on rejoin
	 * after acoustic stop evidence (stopped, unsubscribed,
	 * tracks silent): a hung unpublish cannot bind forever. */
	readonly orphanDeadlineReleases: number;
	readonly orphanRejoinClears: number;
	/** Evidence the LAST orphan release actually rested on
	 * (reason, age, stop attempts, and the full stop-evidence
	 * tuple incl. contextsClosed, which the release verdict
	 * records but does not gate on): a release counter alone
	 * could not prove the orphan was silent when released. */
	readonly lastOrphanRelease: {
		readonly reason: 'deadline' | 'rejoin';
		readonly ageMs: number;
		readonly stopAttempts: number;
		readonly stopped: boolean;
		readonly subscribed: boolean;
		readonly tracksSilent: boolean;
		readonly contextsClosed: boolean | null;
		readonly publicationsEndedOrAbsent: boolean | null;
		readonly feedsClosed: boolean | null;
	} | null;
	readonly lastDurationMs: number;
	readonly maxDurationMs: number;
	/** Age of the currently running reconcile (滞留), 0 idle. */
	readonly runningAgeMs: number;
	/** Age of the pending latest-state reconcile, 0 none. */
	readonly pendingAgeMs: number;
	/** Orphaned bridge handles awaiting stop retry. */
	readonly orphanedHandles: number;
}

const reconcileCounters = {
	requested: 0,
	materialSkipped: 0,
	coalesced: 0,
	started: 0,
	completed: 0,
	failed: 0,
	listenerTimeouts: 0,
	listenerDeliveryTimeouts: 0,
	listenerDeliveryFailures: 0,
	listenerLateSettles: 0,
	listenerCoalesced: 0,
	activationCoalesced: 0,
	stopFailures: 0,
	deadlineExpiries: 0,
	zombieDiscards: 0,
	zombieLateSettles: 0,
	deadlineDrains: 0,
	waiterReleases: 0,
	orphanRegistrations: 0,
	orphanStopAttempts: 0,
	orphanStopFailures: 0,
	orphanStopSuccesses: 0,
	orphanDeadlineReleases: 0,
	orphanRejoinClears: 0,
	lastOrphanRelease: null as StudioBridgeReconcileCounters['lastOrphanRelease'],
	lastDurationMs: 0,
	maxDurationMs: 0,
};

let reconcileRunningSinceMs = 0;
let reconcilePendingSinceMs = 0;
const orphanedHandles = new Set<StudioBridgeHandle>();

export function getStudioBridgeReconcileCounters(): StudioBridgeReconcileCounters {
	const nowMs = monoNowMs();
	return {
		...reconcileCounters,
		runningAgeMs: reconcileRunningSinceMs > 0 ? nowMs - reconcileRunningSinceMs : 0,
		pendingAgeMs: reconcilePendingSinceMs > 0 ? nowMs - reconcilePendingSinceMs : 0,
		orphanedHandles: orphanedHandles.size,
	};
}

/**
 * Master activation evidence counters. A Master claim is
 * only ever the result of a counted proof (unmute + fresh
 * advancing PCM + sender counters increasing); attempts that
 * fail or are cancelled by a fail-closed condition are
 * counted separately so diagnostics can tell "never tried",
 * "tried and unproven" and "cancelled while proving" apart.
 */
export interface StudioMasterActivationCounters {
	readonly attempts: number;
	readonly proofs: number;
	readonly failures: number;
	readonly aborts: number;
	readonly lastProofAtMs: number | null;
	/** Sender probes (getStats) that never settled inside
	 * STUDIO_SENDER_PROBE_TIMEOUT_MS and were discarded.
	 * A hung probe must never disable a fail-closed
	 * deadline; this counter is the evidence it happened. */
	readonly probeTimeouts: number;
	/** Sender probes that rejected/threw (not timeout):
	 * counted and named, never silently read as no-proof. */
	readonly probeFailures: number;
	readonly lastProbeFailureReason: string | null;
	/** Proof baselines discarded and re-taken after a sender/
	 * worklet counter reset or stale stats report: recovery
	 * evidence, distinct from a stall failure. */
	readonly proofRebaselines?: number;
	/** attempts = proofs + failures + aborts + inProgress.
	 * Failures/aborts here are IN-attempt only; failures
	 * after a proof (gate-open, sender stall/abnormal)
	 * count outside, never breaking the equation. */
	readonly inProgress?: number;
	readonly failuresByReason?: Readonly<Record<string, number>>;
	readonly outsideFailures?: number;
	readonly outsideFailuresByReason?: Readonly<Record<string, number>>;
	/** Aborts of an already-active/proven send (designation
	 * flip, suppression, orphan stop) are outside-attempt:
	 * they must not enter the attempts equation. */
	readonly outsideAborts?: number;
	readonly outsideAbortsByReason?: Readonly<Record<string, number>>;
	readonly abortsByReason?: Readonly<Record<string, number>>;
}

export interface StudioVoiceSendState {
	readonly mode: StudioSendMode;
	readonly reason: string;
	/** When this snapshot was published/refreshed; null =
	 * never published. Diagnostics show its age so a frozen
	 * claim cannot pose as current. */
	readonly publishedAtMs?: number | null;
	/** LiveKit sender LOCAL-egress counters at last proof
	 * (Master claim requires these to have increased with
	 * every content hop; local egress is not an SFU ack and
	 * 0/unreadable is never claimed as sending). */
	readonly senderLocalEgressBytesSent?: number | null;
	readonly senderLocalEgressPacketsSent?: number | null;
	readonly senderProofAtMs?: number | null;
	/** A-7: measured wire bitrate + negotiated RED + publish
	 * plan cap/degradation at last sender proof (real values,
	 * not the configured 320 kbps). */
	readonly senderMeasuredBitrateBps?: number | null;
	readonly senderRedNegotiated?: boolean | null;
	readonly senderNegotiatedMimeType?: string | null;
	readonly publishChannelCapBps?: number | null;
	readonly publishMaxBitrateBps?: number | null;
	readonly publishRed?: boolean | null;
	readonly publishForceStereo?: boolean | null;
	readonly publishDegraded?: ReadonlyArray<string> | null;
	readonly activationCounters?: StudioMasterActivationCounters;
	/** Master PCM content evidence at last publish. */
	readonly pcmFrames?: number;
	readonly pcmRateHz?: number | null;
	readonly pcmSilentFrames?: number;
	readonly pcmNonSilentFrames?: number;
	readonly pcmAudibleFrames?: number;
	readonly pcmPeak?: number;
	readonly pcmRecentPeak?: number;
	readonly pcmPeakBuckets?: ReadonlyArray<number>;
	readonly fedAudibleFrames?: number;
	readonly fedPeak?: number;
	readonly fedPeakBuckets?: ReadonlyArray<number>;
	readonly workletDrawnFrames?: number | null;
	readonly workletDrawnNonSilentFrames?: number | null;
	readonly workletDrawnAudibleFrames?: number | null;
	readonly workletDrawnPeak?: number | null;
	/** Rendered-output hop: frames written to the worklet
	 * output, audible rendered frames, rendered peak. */
	readonly workletRenderedFrames?: number | null;
	readonly workletRenderedAudibleFrames?: number | null;
	readonly workletRenderedPeak?: number | null;
	readonly workletUnderrunFrames?: number | null;
	readonly workletProcessFrames?: number | null;
	/** Destination track muted + context render clock at
	 * last proof (rendered frames reach the sender only
	 * while both are live/advancing). */
	readonly destinationTrackMuted?: boolean | null;
	readonly contextCurrentTimeSec?: number | null;
	readonly pcmNonFiniteSamples?: number;
	/** Jitter/rate evidence, refreshed on the watchdog tick
	 * while claimed (not only at publish transitions), so
	 * counted gaps actually reach external diagnostics/UI
	 * instead of dying inside the bridge meter. */
	readonly pcmRateValid?: boolean | null;
	readonly pcmJitterValid?: boolean | null;
	readonly pcmInvalidJitterGaps?: number;
	readonly pcmGapsOver50Ms?: number;
	readonly pcmMaxGapMs?: number;
	readonly pcmLastGapMs?: number;
	readonly gateOpenProofCounters?: StudioGateOpenProofCounters;
	readonly contextSampleRate?: number | null;
	readonly publishCounters?: StudioBridgePublishCounters | null;
	/** Reconcile-chain evidence (coalescing/deadlines). */
	readonly reconcileCounters?: StudioBridgeReconcileCounters;
	/** Join/activity/bridge/PCM/gate hop evidence. */
	readonly hopCounters?: StudioVoiceHopCounters;
}

let voiceSendState: StudioVoiceSendState = {mode: 'inactive', reason: 'not-connected', publishedAtMs: null};
/** Engine PCM arrived for the current handle: Master can send. */
let masterReady = false;
const activationCounters = {
	failuresByReason: {} as Record<string, number>,
	outsideFailures: 0,
	outsideFailuresByReason: {} as Record<string, number>,
	abortsByReason: {} as Record<string, number>,
	outsideAborts: 0,
	outsideAbortsByReason: {} as Record<string, number>,
	attempts: 0,
	proofs: 0,
	failures: 0,
	aborts: 0,
	lastProofAtMs: null as number | null,
	probeTimeouts: 0,
	probeFailures: 0,
	lastProbeFailureReason: null as string | null,
	proofRebaselines: 0,
};

function activationCountersSnapshot(
	counters: typeof activationCounters,
): StudioMasterActivationCounters {
	return {
		...counters,
		failuresByReason: {...counters.failuresByReason},
		outsideFailuresByReason: {...counters.outsideFailuresByReason},
		abortsByReason: {...counters.abortsByReason},
		outsideAbortsByReason: {...counters.outsideAbortsByReason},
		// Raw difference, never clamped: a negative value is
		// evidence the equation broke, not a tidy zero.
		inProgress: counters.attempts - counters.proofs - counters.failures - counters.aborts,
	};
}

function noteActivationFailure(
	counters: typeof activationCounters,
	reason: string,
	outside = false,
): void {
	if (outside) {
		counters.outsideFailures += 1;
		counters.outsideFailuresByReason[reason] =
			(counters.outsideFailuresByReason[reason] ?? 0) + 1;
	} else {
		counters.failures += 1;
		counters.failuresByReason[reason] =
			(counters.failuresByReason[reason] ?? 0) + 1;
	}
}

function noteActivationAbort(
	counters: typeof activationCounters,
	reason: string,
	outside = false,
): void {
	if (outside) {
		counters.outsideAborts += 1;
		counters.outsideAbortsByReason[reason] =
			(counters.outsideAbortsByReason[reason] ?? 0) + 1;
	} else {
		counters.aborts += 1;
		counters.abortsByReason[reason] = (counters.abortsByReason[reason] ?? 0) + 1;
	}
}

/**
 * One Master activation entry and its counter resolution.
 * The entry exists before the attempt is counted: a blocked
 * or backoff activation never counts an attempt, so
 * cancelling it is an outside abort, never an in-attempt
 * one. A counted attempt resolves exactly once
 * (proof/failure/abort); cancelling after a proof is an
 * outside abort, and a superseded counted attempt resolves
 * as an abort at its stale exit. Without this, aborts
 * counted before the attempt or after a terminal drove
 * inProgress negative, and superseded attempts nobody
 * resolved left it positive after settling.
 */
interface MasterActivationEntry {
	readonly handle: StudioBridgeHandle;
	readonly epoch: number;
	readonly episode: number | null;
	readonly promise: Promise<void>;
	attemptCounted: boolean;
	resolution: 'proof' | 'failure' | 'abort' | null;
	outsideAbortCounted: boolean;
}

function resolveMasterActivationAbort(entry: MasterActivationEntry, reason: string): void {
	if (entry.resolution === 'proof') {
		if (!entry.outsideAbortCounted) {
			entry.outsideAbortCounted = true;
			noteActivationAbort(activationCounters, reason, true);
		}
		return;
	}
	if (entry.resolution != null) return;
	entry.resolution = 'abort';
	noteActivationAbort(activationCounters, reason, !entry.attemptCounted);
}

function resolveMasterActivationFailure(entry: MasterActivationEntry, reason: string): void {
	if (entry.resolution != null) return;
	entry.resolution = 'failure';
	noteActivationFailure(activationCounters, reason, !entry.attemptCounted);
}

function resolveMasterActivationProof(entry: MasterActivationEntry): void {
	if (entry.resolution != null) return;
	entry.resolution = 'proof';
	activationCounters.proofs += 1;
	activationCounters.lastProofAtMs = Date.now();
}

export function getStudioMasterActivationCounters(): StudioMasterActivationCounters {
	return activationCountersSnapshot(activationCounters);
}

/** Gate-open audible re-proof evidence: a claim proven
 * silent behind a closed gate must re-prove DRAWN
 * non-silent content after the gate opens. */
export interface StudioGateOpenProofCounters {
	readonly proofs: number;
	readonly failures: number;
	readonly lastFailureReason: string | null;
	/** Gate-open episodes proven quiet-but-live (PCM and
	 * drawn frames advancing, content silent): the claim
	 * stands, audible proof stays pending for speech. */
	readonly quietAlive: number;
	/** Desired-gate close/open transitions observed
	 * synchronously (PTT taps shorter than the watchdog
	 * tick included), split by direction. */
	readonly churnTransitions: number;
	readonly gateCloses: number;
	readonly gateOpens: number;
	/** Gate-open re-proof episodes started on an open
	 * transition (immediate evaluation or activation). */
	readonly reproofAttempts: number;
	/** Accumulated gate-open mismatch time (ms) toward
	 * the re-proof deadline, preserved across close/open
	 * churn; quiet-but-live does not add to it. */
	readonly accumulatedOpenMismatchMs: number;
	/** Total desired-gate open time (ms) observed. */
	readonly totalOpenMs: number;
	/** Most recent gate-open mismatch hop, if any. */
	readonly lastMismatchReason?: StudioGateOpenProofReason | null;
}

const gateOpenProofCounters = {
	proofs: 0,
	failures: 0,
	lastFailureReason: null as string | null,
	quietAlive: 0,
	churnTransitions: 0,
	gateCloses: 0,
	gateOpens: 0,
	reproofAttempts: 0,
};

export function getStudioMasterGateOpenProofCounters(): StudioGateOpenProofCounters {
	const nowMs = monoNowMs();
	return {
		...gateOpenProofCounters,
		accumulatedOpenMismatchMs:
			masterGateOpenAccumulatedMs +
			(masterGateMismatchSinceMs != null ? Math.max(0, nowMs - masterGateMismatchSinceMs) : 0),
		totalOpenMs:
			masterGateTotalOpenMs +
			(masterGateOpenSinceMs != null ? Math.max(0, nowMs - masterGateOpenSinceMs) : 0),
		lastMismatchReason: masterGateLastMismatchReason,
	};
}

/**
 * Activation epoch: bumped by every fail-closed cancellation
 * (gate ack failure, fixed-input failure, unresolved sync,
 * PCM stall, participant change, disconnect, bridge restart
 * or retirement). An activation whose epoch no longer
 * matches must never claim Master, latch a sender failure,
 * or overwrite the explicit no-send reason that cancelled
 * it — its unmute/proof may still be in flight, but the
 * cancellation already disabled the track and published
 * the named reason synchronously.
 */
let activationEpoch = 0;
/** Handle being stopped/retired: never (re)activated, even
 * if its stop failed and it stays registered for retry. */
let retiredHandle: StudioBridgeHandle | null = null;
/** Why Master is not the send (shown with unavailable). */
let unavailableReason = 'not-connected';
const voiceSendListeners = new Set<(state: StudioVoiceSendState) => Promise<void> | void>();
let startRetryTimer: ReturnType<typeof setTimeout> | null = null;
let startRetryAttempts = 0;

function clearStartRetry(): void {
	if (startRetryTimer != null) clearTimeout(startRetryTimer);
	startRetryTimer = null;
}

/** Backoff for bridge start/stop retries: 1s, 2s, 4s, 8s, 15s cap. */
export function studioBridgeRetryDelayMs(attempt: number): number {
	return Math.min(15_000, 1000 * Math.pow(2, Math.max(0, attempt)));
}

/** Bridge start/stop upper bounds: a hang must surface as
 * explicit unavailable and release the reconcile chain, never
 * leave a rejoined call silently muted with no indication. */
export const STUDIO_BRIDGE_START_TIMEOUT_MS = 7_000;
export const STUDIO_BRIDGE_VERIFY_TIMEOUT_MS = 3_000;
export const STUDIO_BRIDGE_STOP_TIMEOUT_MS = 5_000;
export const STUDIO_BRIDGE_GET_STATE_TIMEOUT_MS = 5_000;
export const STUDIO_BRIDGE_SEND_ACTIVE_TIMEOUT_MS = 5_000;
/** Per-track flip bound: unpublish + publish are each
 * bounded inside the bridge (2.5 s); the caller bound
 * covers both plus queueing behind a prior flip. */
export const STUDIO_BRIDGE_UPDATE_SETTINGS_TIMEOUT_MS = 9_000;
/** Overall reconcile deadline. Each step is bounded, but
 * their sum was not: migration + verify + flip + start +
 * activation could滞留 the latest state (disconnect,
 * fail-closed flip) for tens of seconds. At the deadline
 * the chain abandons the stale reconcile (its late
 * results are episode-guarded) and drains the latest. */
export const STUDIO_RECONCILE_DEADLINE_MS = 10_000;
/** Voice-send listener delivery deadline for the CALLER.
 * The media-adapter listener awaits LiveKit publish/
 * unpublish with no bound of its own; awaiting it inline
 * let one hung listener stall the reconcile chain,
 * activation and disconnect indefinitely. The caller is
 * released at this deadline and activation treats a missed
 * delivery as named fail-closed no-send instead of
 * claiming Master behind an unproven standard-mic removal. */
export const STUDIO_VOICE_SEND_LISTENER_TIMEOUT_MS = 2_000;
/** Per-listener DELIVERY deadline, shorter than the caller
 * deadline so the delivery verdict lands first. Delivery
 * itself was previously unbounded: one hung listener
 * blocked every later state (fail-closed, disconnect,
 * recovery) behind it forever, latest-wins coalescing
 * only bounding the queue, not the wait. Now each listener
 * gets this bound, delivery moves on to the latest pending
 * state, and a late settle is counted and discarded. */
export const STUDIO_VOICE_SEND_LISTENER_DELIVERY_TIMEOUT_MS = 1_500;
/** Consecutive Master unmute failures at which the retry
 * backoff reaches its cap. Retries do NOT stop there: the
 * watchdog keeps retrying at the capped interval, so a
 * transient publication failure recovers without a
 * republish/rejoin instead of latching explicit no-send
 * for the rest of the call. */
export const STUDIO_SEND_ACTIVE_MAX_FAILURES = 5;

/** Backoff before the next Master unmute retry: 1s/2s/4s/8s/15s. */
export function studioSendActiveRetryDelayMs(failureCount: number): number {
	return studioBridgeRetryDelayMs(Math.max(0, failureCount - 1));
}

/**
 * True only while a Master unmute retry is backing off.
 * Failure count alone never blocks permanently: past
 * STUDIO_SEND_ACTIVE_MAX_FAILURES the delay is already at
 * its cap, and the next retry after retryAtMs may recover.
 */
export function isStudioSendActiveRetryBlocked(input: {
	readonly failureCount: number;
	readonly retryAtMs: number;
	readonly nowMs: number;
}): boolean {
	return input.failureCount > 0 && input.nowMs < input.retryAtMs;
}

export async function withStudioBridgeTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
	onLateResolve?: (value: T) => void,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timedOut = false;
	try {
		return await Promise.race([
			promise.then((value) => {
				if (timedOut) onLateResolve?.(value);
				return value;
			}),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					reject(new Error(`studio bridge ${label} timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}

/** One sender probe (RTCRtpSender.getStats) must settle
 * inside this bound. 500 ms is well under the 2 s proof
 * deadline and the 1.5 s stall deadline, so a hung probe
 * is discarded and counted instead of disabling every
 * fail-closed deadline that was evaluated after its await
 * (proof loop, claimed-Master stall check, share proof). */
export const STUDIO_SENDER_PROBE_TIMEOUT_MS = 500;

/**
 * Probe a sender with a hard deadline. Timeout or failure
 * yields null (no proof — never success); a late settle is
 * discarded by the race and can never overwrite newer
 * proof state. Callers keep their own deadlines: the proof
 * loop passes its remaining budget so the whole proof is
 * bounded by STUDIO_SENDER_PROOF_TIMEOUT_MS even when
 * every probe hangs.
 */
async function probeSenderBounded(
	probe: () => Promise<StudioMasterSenderProof>,
	timeoutMs: number,
	counters: {probeTimeouts: number; probeFailures: number; lastProbeFailureReason: string | null},
): Promise<StudioMasterSenderProof | null> {
	try {
		return await withStudioBridgeTimeout(probe(), Math.max(1, timeoutMs), 'sender-probe');
	} catch (error) {
		if (error instanceof Error && error.message.includes('timed out')) {
			counters.probeTimeouts += 1;
			counters.lastProbeFailureReason = 'sender-probe-timeout';
		} else {
			// A rejecting probe is evidence, not absence of
			// evidence: count and name it so diagnostics and
			// the proof deadline can tell a broken stats path
			// from a merely silent sender.
			counters.probeFailures += 1;
			counters.lastProbeFailureReason =
				error instanceof Error ? `sender-probe-failed: ${error.message}` : 'sender-probe-failed';
			console.warn('[studio] sender probe failed', error);
		}
		return null;
	}
}

export function isStudioVoiceSendActive(): boolean {
	return voiceSendState.mode === 'master';
}

export function isStandardVoiceSendActive(): boolean {
	return voiceSendState.mode === 'standard';
}

export function getStudioVoiceSendState(): StudioVoiceSendState {
	return voiceSendState;
}

/**
 * Fresh Master post-send evidence for the local speaking
 * indicator, read straight from the current bridge handle
 * — never the interval-refreshed voice-send snapshot,
 * whose 250 ms counter tick would blur the green's
 * bounded extinction. The worklet counters are the
 * publish hop itself (rendered toward the destination
 * track, after mixer mute/fader and the post-master
 * call-mute/PTT gate; 100 ms reports). Null worklet =
 * no report yet / no bridge (unknown, never assumed
 * silent-or-sounding proof). Test fakes may lack the
 * optional accessors; those fields stay null.
 */
export interface StudioMasterPostSendEvidence {
	readonly worklet: StudioWorkletProofCounters | null;
	readonly masterPublished: boolean | null;
	readonly destinationTrackMuted: boolean | null;
	readonly contextState: string | null;
}

export function getStudioMasterPostSendEvidence(): StudioMasterPostSendEvidence {
	const current = handle;
	return {
		worklet:
			typeof current?.masterWorkletCounters === 'function' ? current.masterWorkletCounters() : null,
		masterPublished:
			typeof current?.masterPublished === 'function' ? current.masterPublished() : null,
		destinationTrackMuted:
			typeof current?.masterDestinationTrackMuted === 'function'
				? current.masterDestinationTrackMuted()
				: null,
		contextState: typeof current?.contextState === 'function' ? current.contextState() : null,
	};
}

/** Media adapter registers here to enable/remove the standard mic. */
export function onStudioVoiceSendChange(listener: (state: StudioVoiceSendState) => Promise<void> | void): () => void {
	voiceSendListeners.add(listener);
	return () => voiceSendListeners.delete(listener);
}

/**
 * Direct audio-share (bus 2) reachability state, proven
 * independently of Master: publication present + fresh bus-2
 * PCM + bus-2 sender counters increasing. Enabled/designated
 * alone never claims sharing; unproven or stalled is an
 * explicit failed state, and screen-share direct audio
 * suppressing the share is its own named state (not failure,
 * not sharing). Master proof never substitutes for this.
 */
export type StudioShareDirectMode = 'inactive' | 'proving' | 'proven' | 'failed' | 'suppressed';

export interface StudioShareDirectState {
	readonly mode: StudioShareDirectMode;
	readonly reason: string;
	/** When this snapshot was published/refreshed; null =
	 * never published (see StudioVoiceSendState). */
	readonly publishedAtMs?: number | null;
	readonly senderLocalEgressBytesSent: number | null;
	readonly senderLocalEgressPacketsSent: number | null;
	readonly proofAtMs: number | null;
	readonly pcmFrames: number;
	/** Activation evidence counters (attempts/proofs/
	 * failures/aborts), same contract as Master. */
	readonly activationCounters?: StudioMasterActivationCounters;
	/** Measured bus-2 PCM rate / actual context rate. */
	readonly pcmRateHz?: number | null;
	readonly contextSampleRate?: number | null;
	readonly pcmSilentFrames?: number;
	readonly pcmNonSilentFrames?: number;
	readonly pcmAudibleFrames?: number;
	readonly pcmPeak?: number;
	readonly pcmRecentPeak?: number;
	readonly pcmPeakBuckets?: ReadonlyArray<number>;
	readonly fedAudibleFrames?: number;
	readonly fedPeak?: number;
	readonly fedPeakBuckets?: ReadonlyArray<number>;
	readonly pcmNonFiniteSamples?: number;
	/** Bus-2 jitter/rate + worklet evidence (external). */
	readonly pcmRateValid?: boolean | null;
	readonly pcmJitterValid?: boolean | null;
	readonly pcmInvalidJitterGaps?: number;
	readonly pcmGapsOver50Ms?: number;
	readonly pcmMaxGapMs?: number;
	readonly pcmLastGapMs?: number;
	readonly workletDrawnFrames?: number | null;
	readonly workletDrawnNonSilentFrames?: number | null;
	readonly workletDrawnAudibleFrames?: number | null;
	readonly workletDrawnPeak?: number | null;
	readonly workletRenderedFrames?: number | null;
	readonly workletRenderedAudibleFrames?: number | null;
	readonly workletRenderedPeak?: number | null;
	readonly workletUnderrunFrames?: number | null;
	readonly workletProcessFrames?: number | null;
	readonly destinationTrackMuted?: boolean | null;
	readonly contextCurrentTimeSec?: number | null;
	/** Reconcile stagnation + publish deadline evidence,
	 * same counters as the Master voice-send state. */
	readonly reconcileCounters?: StudioBridgeReconcileCounters;
	readonly publishCounters?: StudioBridgePublishCounters | null;
}

export const STUDIO_SHARE_PROOF_TIMEOUT_MS = 2_500;
/** PCM/sender fail-closed deadlines: 5 ms PCM frames and
 * 20 ms packets make multi-second stalls proof of a dead
 * path, not jitter. 750 ms PCM / 1.5 s sender bounds the
 * claimed-but-silent window to about a second. */
export const STUDIO_SHARE_PCM_STALL_MS = 750;
export const STUDIO_SHARE_SENDER_STALL_MS = 1_500;

export interface StudioShareDirectProofInput {
	/** Designated + enabled + a live send surface. */
	readonly wanted: boolean;
	/** Screen-share direct audio live (share must suppress). */
	readonly screenShareDirect: boolean;
	readonly published: boolean;
	/** Age of latest bus-2 PCM frame; null = none yet. */
	readonly pcmAgeMs: number | null;
	/** Age of last bus-2 sender counter increase; null = never. */
	readonly senderAdvancedAgeMs: number | null;
	/** How long this wanted episode has been proving. */
	readonly provingAgeMs: number;
	/** Named sender abnormality (missing/muted/ended/context
	 * wrong-rate or suspended): immediate failure, never a
	 * stall-deadline wait while claiming sharing. */
	readonly senderAbnormalReason?: string | null;
	/** Measured PCM rate verdict; false = proven wrong rate. */
	readonly pcmRateValid?: boolean | null;
	/** Measured PCM jitter verdict; false = sustained/severe
	 * jitter (named share-pcm-jitter-invalid failure). A
	 * single counted >50 ms gap never flips this. */
	readonly pcmJitterValid?: boolean | null;
	/** Last sender content-proof failure reason (silent /
	 * worklet-not-drawing / unmeasured), named at deadline. */
	readonly contentProofReason?: string | null;
	/** Actual bridge context sampleRate; non-48k = wrong pitch. */
	readonly contextSampleRate?: number | null;
}

/** Pure share-proof decision (exported for tests). */
export function evaluateStudioShareDirectProof(input: StudioShareDirectProofInput): {
	mode: StudioShareDirectMode;
	reason: string;
} {
	if (!input.wanted) return {mode: 'inactive', reason: 'not-wanted'};
	if (input.screenShareDirect) {
		if (!input.published) {
			return {mode: 'suppressed', reason: 'screen-share-direct-priority'};
		}
		return input.provingAgeMs > STUDIO_SHARE_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'share-suppression-unproven'}
			: {mode: 'proving', reason: 'share-suppression-pending'};
	}
	if (input.contextSampleRate != null && input.contextSampleRate !== 48_000) {
		return {mode: 'failed', reason: 'share-context-sample-rate-mismatch'};
	}
	if (input.pcmRateValid === false) {
		return {mode: 'failed', reason: 'share-pcm-rate-invalid'};
	}
	if (input.pcmJitterValid === false) {
		return {mode: 'failed', reason: 'share-pcm-jitter-invalid'};
	}
	if (input.senderAbnormalReason != null) {
		return {mode: 'failed', reason: input.senderAbnormalReason};
	}
	if (!input.published) {
		return input.provingAgeMs > STUDIO_SHARE_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'share-not-published'}
			: {mode: 'proving', reason: 'share-publishing'};
	}
	if (input.pcmAgeMs != null && input.pcmAgeMs > STUDIO_SHARE_PCM_STALL_MS) {
		return {mode: 'failed', reason: 'share-pcm-stopped'};
	}
	if (input.pcmAgeMs == null) {
		return input.provingAgeMs > STUDIO_SHARE_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'share-pcm-timeout'}
			: {mode: 'proving', reason: 'share-pcm-waiting'};
	}
	if (input.senderAdvancedAgeMs == null) {
		if (input.provingAgeMs <= STUDIO_SHARE_PROOF_TIMEOUT_MS) {
			return {mode: 'proving', reason: 'share-sender-waiting'};
		}
		// Name the hop that never proved (all-silence, undrawn
		// worklet, unmeasured rate/jitter) instead of a generic
		// sender-unproven that hides which proof failed.
		const specific = input.contentProofReason;
		return {
			mode: 'failed',
			reason:
				specific != null &&
				specific !== 'sender-counters-stalled' &&
				specific !== 'sender-counters-reset' &&
				specific !== 'worklet-counters-reset' &&
				specific !== 'sender-stats-stale' &&
				specific !== 'sender-baseline-missing'
					? `share-${specific}`
					: 'share-sender-unproven',
		};
	}
	if (input.senderAdvancedAgeMs > STUDIO_SHARE_SENDER_STALL_MS) {
		return {mode: 'failed', reason: 'share-sender-stalled'};
	}
	return {mode: 'proven', reason: 'share-sender-proven'};
}

const shareActivationCounters = {
	failuresByReason: {} as Record<string, number>,
	outsideFailures: 0,
	outsideFailuresByReason: {} as Record<string, number>,
	abortsByReason: {} as Record<string, number>,
	outsideAborts: 0,
	outsideAbortsByReason: {} as Record<string, number>,
	attempts: 0,
	proofs: 0,
	failures: 0,
	aborts: 0,
	lastProofAtMs: null as number | null,
	probeTimeouts: 0,
	probeFailures: 0,
	lastProbeFailureReason: null as string | null,
	proofRebaselines: 0,
};
let shareDirectState: StudioShareDirectState = {
	mode: 'inactive',
	reason: 'not-wanted',
	publishedAtMs: null,
	senderLocalEgressBytesSent: null,
	senderLocalEgressPacketsSent: null,
	proofAtMs: null,
	pcmFrames: 0,
	activationCounters: activationCountersSnapshot(shareActivationCounters),
	pcmRateHz: null,
	contextSampleRate: null,
};
const shareDirectListeners = new Set<(state: StudioShareDirectState) => void>();

export function getStudioShareDirectState(): StudioShareDirectState {
	return shareDirectState;
}

/** Fresh share activation counters from the owner, bypassing
 * the published share snapshot (which freezes exactly when
 * its proof timer stalls). Diagnostics only. */
export function getStudioShareActivationCounters(): StudioMasterActivationCounters {
	return activationCountersSnapshot(shareActivationCounters);
}

/** Fresh publish counters from the live bridge handle, or
 * null when no handle is live. Diagnostics must not fall
 * back to a frozen snapshot's counters once the handle is
 * gone. A throwing accessor reads unknown, never crashes
 * the diagnostics surface. */
export function getStudioBridgePublishCounters(): StudioBridgePublishCounters | null {
	try {
		return typeof handle?.publishCounters === 'function' ? handle.publishCounters() : null;
	} catch {
		return null;
	}
}

export function onStudioShareDirectChange(listener: (state: StudioShareDirectState) => void): () => void {
	shareDirectListeners.add(listener);
	return () => shareDirectListeners.delete(listener);
}

function setShareDirectState(nextIn: StudioShareDirectState): void {
	const next: StudioShareDirectState = {...nextIn, publishedAtMs: Date.now()};
	if (
		shareDirectState.mode === next.mode &&
		shareDirectState.reason === next.reason &&
		shareDirectState.senderLocalEgressBytesSent === next.senderLocalEgressBytesSent &&
		shareDirectState.pcmFrames === next.pcmFrames &&
		shareDirectState.activationCounters?.attempts === next.activationCounters?.attempts &&
		shareDirectState.activationCounters?.proofs === next.activationCounters?.proofs &&
		shareDirectState.activationCounters?.failures === next.activationCounters?.failures &&
		shareDirectState.activationCounters?.probeTimeouts === next.activationCounters?.probeTimeouts &&
		shareDirectState.activationCounters?.probeFailures === next.activationCounters?.probeFailures &&
		shareDirectState.pcmInvalidJitterGaps === next.pcmInvalidJitterGaps &&
		shareDirectState.workletDrawnNonSilentFrames === next.workletDrawnNonSilentFrames
	) {
		shareDirectState = next;
		return;
	}
	shareDirectState = next;
	console.info('[studio] direct share:', next.mode, next.reason);
	for (const listener of [...shareDirectListeners]) {
		try {
			listener(next);
		} catch (error) {
			console.warn('[studio] share-direct listener failed', error);
		}
	}
}

/**
 * Named sender abnormality from a proof snapshot, or null.
 * Abnormal means the sender cannot be carrying the claimed
 * content right now (missing/muted/ended/disabled, context
 * suspended or wrong-rate, stats unreadable): fail closed
 * immediately instead of waiting out a stall deadline while
 * the UI still claims sending. `expectActive` distinguishes
 * a claimed/proving sender (muted/disabled is abnormal)
 * from a merely published one awaiting activation.
 */
export function studioSenderAbnormalReason(
	proof: StudioMasterSenderProof | null,
	options: {readonly expectActive: boolean; readonly prefix: 'master' | 'share'},
): string | null {
	if (proof == null) return null;
	const p = options.prefix;
	if (proof.contextSampleRate != null && proof.contextSampleRate !== 48_000) {
		return `${p}-context-sample-rate-mismatch`;
	}
	if (proof.contextState != null && proof.contextState !== 'running') {
		return `${p}-context-not-running`;
	}
	if (!proof.publicationPresent || !proof.senderPresent) {
		return `${p}-sender-missing`;
	}
	if (proof.senderTrackState !== 'live') return `${p}-sender-track-ended`;
	if (options.expectActive && proof.destinationTrackState !== 'live') {
		return `${p}-destination-track-ended`;
	}
	if (options.expectActive && proof.destinationTrackMuted !== false) {
		return `${p}-destination-track-muted`;
	}
	if (options.expectActive && proof.publicationMuted !== false) {
		return `${p}-sender-muted`;
	}
	if (options.expectActive && proof.trackEnabled === false) {
		return `${p}-sender-track-disabled`;
	}
	if (proof.content?.rateValid === false) return `${p}-pcm-rate-invalid`;
	// Master jitter is quality evidence, not reachability:
	// drawn frames + sender bytes + advancing content prove
	// arrival, and cancelling a claimed Master for one
	// severe IPC gap turned a ~10 ms ring underrun into
	// seconds of no-send + re-proof. Share keeps the named
	// jitter failure (its claim has no gate-open re-proof).
	if (p === 'share' && proof.content?.jitterValid === false) return `${p}-pcm-jitter-invalid`;
	if (options.expectActive && (proof.worklet == null || studioWorkletReportAgeMs(proof.worklet, proof.atMs, proof.monoAtMs) > 750)) {
		return `${p}-worklet-not-drawing`;
	}
	if (proof.error != null) return `${p}-sender-abnormal`;
	return null;
}

let shareProofHandle: StudioBridgeHandle | null = null;
let shareWantedSinceMs = 0;
let shareBaselineProof: StudioMasterSenderProof | null = null;
let shareLastProof: StudioMasterSenderProof | null = null;
let shareLastAdvancedAtMs = 0;
let shareLastAdvancedMonoMs = 0;
let shareProbeInFlight = false;
/** Generation of the in-flight share probe/activation: a
 * result settling after its deadline (or after a newer
 * attempt started) is discarded, never applied. */
let shareProbeGeneration = 0;
let shareActivateGeneration = 0;
let shareActive = false;
let shareActivateInFlight = false;
let shareFailureCount = 0;
let shareRetryAtMs = 0;
let shareProvenCounted = false;
/** Audible (non-silent, drawn) share content proven once for
 * this activation; afterwards quiet output is liveness, not
 * a new audible claim. Reset on deactivate/handle change. */
let shareAudibleProven = false;
let shareContentProofReason: string | null = null;
/** Designation identity the current share proof belongs to.
 * A same-name output change is a new episode: old PCM/
 * sender proof must not claim the new output. */
let shareDesignationKey: string | null = null;

/**
 * One share activation entry and its counter resolution,
 * mirroring MasterActivationEntry. The attempt is counted
 * when setShareDirectActive(true) starts; the entry then
 * spans activation AND proving (shareActive but unproven
 * included) and, after a proof, the rest of the episode
 * until deactivate/handle-change/room reset ends it. A
 * counted attempt resolves exactly once (proof/failure/
 * abort): terminating a pre-proof episode is in-attempt
 * even when activation already settled, and interrupting
 * or failing a proven episode is outside evidence, never
 * a second terminal. Without this, pre-proof active
 * terminations counted outside and left inProgress
 * positive after settling, and handle/room resets dropped
 * the attempt uncounted.
 */
interface ShareActivationEntry {
	readonly handle: StudioBridgeHandle;
	resolution: 'proof' | 'failure' | 'abort' | null;
	outsideAbortCounted: boolean;
}
let shareActivationEntry: ShareActivationEntry | null = null;

function resolveShareActivationAbort(reason: string): void {
	const entry = shareActivationEntry;
	if (entry == null) {
		noteActivationAbort(shareActivationCounters, reason, true);
		return;
	}
	if (entry.resolution === 'proof') {
		if (!entry.outsideAbortCounted) {
			entry.outsideAbortCounted = true;
			noteActivationAbort(shareActivationCounters, reason, true);
		}
		return;
	}
	if (entry.resolution != null) return;
	entry.resolution = 'abort';
	noteActivationAbort(shareActivationCounters, reason, false);
}

function resolveShareActivationFailure(reason: string): void {
	const entry = shareActivationEntry;
	if (entry == null || entry.resolution === 'proof') {
		noteActivationFailure(shareActivationCounters, reason, true);
		return;
	}
	if (entry.resolution != null) return;
	entry.resolution = 'failure';
	noteActivationFailure(shareActivationCounters, reason, false);
}

function resolveShareActivationProof(): void {
	const entry = shareActivationEntry;
	// A proof counts only against the unresolved counted
	// attempt that earned it: sender-advance evidence
	// surviving an episode end can never mint a proof
	// without an attempt (inProgress negative).
	if (entry == null || entry.resolution != null) return;
	entry.resolution = 'proof';
	shareActivationCounters.proofs += 1;
	shareActivationCounters.lastProofAtMs = Date.now();
}

function deactivateShareDirect(reason: string): void {
	// Invalidate in-flight activation/probe even when not
	// yet active: a flip/suppression/failure landing while
	// activation was in flight used to let that activation
	// resolve afterwards and resurrect shareActive for the
	// old designation/episode.
	const wasActiveOrActivating = shareActive || shareActivateInFlight;
	shareActivateGeneration += 1;
	shareProbeGeneration += 1;
	shareActivateInFlight = false;
	shareProbeInFlight = false;
	if (!wasActiveOrActivating) return;
	shareActivationEntry = null;
	shareActive = false;
	shareBaselineProof = null;
	shareLastAdvancedAtMs = 0;
	shareLastAdvancedMonoMs = 0;
	shareProvenCounted = false;
	shareAudibleProven = false;
	shareContentProofReason = null;
	if (handle != null && typeof handle.setShareDirectActive === 'function') {
		void handle.setShareDirectActive(false).catch(() => undefined);
	}
	console.info('[studio] direct share deactivated:', reason);
}

function publishShareDirectProof(nowMs: number): void {
	const settings = latestState?.settings;
	// Audio activation/proof follows effective enable
	// (proof-blocked = not wanted, deactivate fail-closed);
	// the card follows intent inside the bridge.
	const designated =
		settings != null &&
		studioAudioShareEffectiveEnabled(settings) &&
		(settings.audioShare?.outputName?.trim() ?? '') !== '';
	const live = latestState?.activity.inCall === true || latestState?.activity.liveSharing === true;
	const wanted = participant != null && designated && live;
	const suppressed = settings?.screenShareAudioDirect === true;
	const designationKey = settings != null ? studioShareDesignationKey(settings) : null;
	if (shareDesignationKey !== null && designationKey !== shareDesignationKey) {
		// Designation flip (incl. same-name identity change):
		// drop the old claim/proof and re-prove from fresh
		// PCM; the bridge likewise unpublishes + resets its
		// publish-proof episode for bus 2 only.
		if (shareActive || shareActivateInFlight) {
			resolveShareActivationAbort('share-designation-changed');
			deactivateShareDirect('share-designation-changed');
		}
		shareBaselineProof = null;
		shareLastProof = null;
		shareLastAdvancedAtMs = 0;
		shareLastAdvancedMonoMs = 0;
		shareAudibleProven = false;
		shareContentProofReason = null;
		shareProvenCounted = false;
		shareFailureCount = 0;
		shareRetryAtMs = 0;
		shareWantedSinceMs = wanted ? nowMs : 0;
	}
	shareDesignationKey = designationKey;
	if (handle !== shareProofHandle) {
		if (shareActivationEntry != null) {
			resolveShareActivationAbort('bridge-handle-changed');
			shareActivationEntry = null;
		}
		shareProofHandle = handle;
		shareBaselineProof = null;
		shareLastProof = null;
		shareLastAdvancedAtMs = 0;
		shareLastAdvancedMonoMs = 0;
		shareActive = false;
		shareAudibleProven = false;
		shareContentProofReason = null;
		shareFailureCount = 0;
		shareRetryAtMs = 0;
		shareProvenCounted = false;
		shareWantedSinceMs = wanted ? nowMs : 0;
	}
	if (wanted && shareWantedSinceMs === 0) shareWantedSinceMs = nowMs;
	if (!wanted) shareWantedSinceMs = 0;
	const lastPcmMonoMs = handle?.lastShareDirectPcmMonoMs?.() ?? 0;
	const pcmAgeMs = lastPcmMonoMs > 0 ? nowMs - lastPcmMonoMs : null;
	const content = typeof handle?.shareDirectContentCounters === 'function' ? handle.shareDirectContentCounters() : null;
	const contextSampleRate = typeof handle?.contextSampleRate === 'function' ? handle.contextSampleRate() : null;
	const shareWorklet =
		typeof handle?.shareDirectWorkletCounters === 'function'
			? handle.shareDirectWorkletCounters()
			: (shareLastProof?.worklet ?? null);
	const published =
		typeof handle?.shareDirectPublished === 'function'
			? handle.shareDirectPublished()
			: handle?.publishShareDirect === true;
	// Abnormality only condemns an activated/proving sender;
	// a muted unpublished share awaiting PCM is proving.
	const abnormal =
		shareActive && shareLastProof != null
			? studioSenderAbnormalReason(shareLastProof, {
					expectActive: true,
					prefix: 'share',
				})
			: null;
	const decision = evaluateStudioShareDirectProof({
		wanted,
		screenShareDirect: suppressed,
		published,
		pcmAgeMs,
		senderAdvancedAgeMs: shareLastAdvancedMonoMs > 0 ? nowMs - shareLastAdvancedMonoMs : null,
		provingAgeMs: shareWantedSinceMs > 0 ? nowMs - shareWantedSinceMs : 0,
		senderAbnormalReason: abnormal,
		pcmRateValid: content?.rateValid ?? null,
		pcmJitterValid: content?.jitterValid ?? null,
		contentProofReason: shareContentProofReason,
		contextSampleRate,
	});
	if (decision.mode === 'proven' && !shareProvenCounted) {
		shareProvenCounted = true;
		resolveShareActivationProof();
		shareFailureCount = 0;
	}
	setShareDirectState({
		mode: decision.mode,
		reason: decision.reason,
		senderLocalEgressBytesSent: shareLastProof?.localEgressBytesSent ?? null,
		senderLocalEgressPacketsSent: shareLastProof?.localEgressPacketsSent ?? null,
		proofAtMs: shareLastAdvancedAtMs > 0 ? shareLastAdvancedAtMs : null,
		pcmFrames: handle?.shareDirectPcmFrames?.() ?? 0,
		activationCounters: activationCountersSnapshot(shareActivationCounters),
		pcmRateHz: content?.measuredRateHz ?? null,
		contextSampleRate,
		pcmSilentFrames: content?.silentFrames ?? 0,
		pcmNonSilentFrames: content?.nonSilentFrames ?? 0,
		pcmAudibleFrames: content?.audibleFrames ?? 0,
		pcmPeak: content?.peak ?? 0,
		pcmRecentPeak: content?.recentPeak ?? 0,
		pcmPeakBuckets: content?.peakBuckets ?? [],
		fedAudibleFrames: handle?.shareDirectFedContentCounters?.().audibleFrames ?? 0,
		fedPeak: handle?.shareDirectFedContentCounters?.().peak ?? 0,
		fedPeakBuckets: handle?.shareDirectFedContentCounters?.().peakBuckets ?? [],
		pcmNonFiniteSamples: content?.nonFiniteSamples ?? 0,
		pcmRateValid: content?.rateValid ?? null,
		pcmJitterValid: content?.jitterValid ?? null,
		pcmInvalidJitterGaps: content?.invalidJitterGaps ?? 0,
		pcmGapsOver50Ms: content?.gapsOver50Ms ?? 0,
		pcmMaxGapMs: content?.maxGapMs ?? 0,
		pcmLastGapMs: content?.lastGapMs ?? 0,
		workletDrawnFrames: shareWorklet?.drawnFrames ?? null,
		workletDrawnNonSilentFrames: shareWorklet?.drawnNonSilentFrames ?? null,
		workletDrawnAudibleFrames: shareWorklet?.drawnAudibleFrames ?? null,
		workletDrawnPeak: shareWorklet?.drawnPeak ?? null,
		workletRenderedFrames: shareWorklet?.renderedFrames ?? null,
		workletRenderedAudibleFrames: shareWorklet?.renderedAudibleFrames ?? null,
		workletRenderedPeak: shareWorklet?.renderedPeak ?? null,
		destinationTrackMuted: shareLastProof?.destinationTrackMuted ?? null,
		contextCurrentTimeSec: shareLastProof?.contextCurrentTimeSec ?? null,
		workletUnderrunFrames: shareWorklet?.underrunFrames ?? null,
		workletProcessFrames: shareWorklet?.processFrames ?? null,
		reconcileCounters: getStudioBridgeReconcileCounters(),
		publishCounters: typeof handle?.publishCounters === 'function' ? handle.publishCounters() : null,
	});
	// An orphaned superseded handle still stopping beside
	// this share is a double-publish risk: explicit share
	// no-send until its bounded stop retry lands.
	if (orphanedHandles.size > 0 && (shareActive || shareActivateInFlight)) {
		resolveShareActivationAbort('bridge-stop-failed');
		deactivateShareDirect('bridge-stop-failed');
		setShareDirectState({
			mode: wanted && !suppressed ? 'failed' : decision.mode,
			reason: wanted && !suppressed ? 'bridge-stop-failed' : decision.reason,
			senderLocalEgressBytesSent: shareLastProof?.localEgressBytesSent ?? null,
			senderLocalEgressPacketsSent: shareLastProof?.localEgressPacketsSent ?? null,
			proofAtMs: shareLastAdvancedAtMs > 0 ? shareLastAdvancedAtMs : null,
			pcmFrames: handle?.shareDirectPcmFrames?.() ?? 0,
			activationCounters: activationCountersSnapshot(shareActivationCounters),
			pcmRateHz: content?.measuredRateHz ?? null,
			contextSampleRate,
			pcmSilentFrames: content?.silentFrames ?? 0,
			pcmNonSilentFrames: content?.nonSilentFrames ?? 0,
			pcmAudibleFrames: content?.audibleFrames ?? 0,
			pcmPeak: content?.peak ?? 0,
			pcmRecentPeak: content?.recentPeak ?? 0,
			pcmPeakBuckets: content?.peakBuckets ?? [],
			fedAudibleFrames: handle?.shareDirectFedContentCounters?.().audibleFrames ?? 0,
			fedPeak: handle?.shareDirectFedContentCounters?.().peak ?? 0,
			fedPeakBuckets: handle?.shareDirectFedContentCounters?.().peakBuckets ?? [],
			pcmNonFiniteSamples: content?.nonFiniteSamples ?? 0,
			pcmRateValid: content?.rateValid ?? null,
			pcmJitterValid: content?.jitterValid ?? null,
			pcmInvalidJitterGaps: content?.invalidJitterGaps ?? 0,
			pcmGapsOver50Ms: content?.gapsOver50Ms ?? 0,
			pcmMaxGapMs: content?.maxGapMs ?? 0,
			pcmLastGapMs: content?.lastGapMs ?? 0,
			workletDrawnFrames: shareWorklet?.drawnFrames ?? null,
			workletDrawnNonSilentFrames: shareWorklet?.drawnNonSilentFrames ?? null,
			workletDrawnAudibleFrames: shareWorklet?.drawnAudibleFrames ?? null,
			workletDrawnPeak: shareWorklet?.drawnPeak ?? null,
			workletRenderedFrames: shareWorklet?.renderedFrames ?? null,
			workletRenderedAudibleFrames: shareWorklet?.renderedAudibleFrames ?? null,
			workletRenderedPeak: shareWorklet?.renderedPeak ?? null,
			destinationTrackMuted: shareLastProof?.destinationTrackMuted ?? null,
			contextCurrentTimeSec: shareLastProof?.contextCurrentTimeSec ?? null,
			workletUnderrunFrames: shareWorklet?.underrunFrames ?? null,
			workletProcessFrames: shareWorklet?.processFrames ?? null,
			reconcileCounters: getStudioBridgeReconcileCounters(),
			publishCounters: typeof handle?.publishCounters === 'function' ? handle.publishCounters() : null,
		});
		return;
	}
	// Fail closed on a proven-bad share: deactivate the track
	// now (not merely label it failed while it keeps sending
	// silence/wrong content) and retry activation with
	// backoff. PCM-stopped recovers as soon as frames resume.
	if (decision.mode === 'failed' && shareActive) {
		resolveShareActivationFailure(decision.reason);
		shareFailureCount += 1;
		shareRetryAtMs =
			nowMs + (decision.reason === 'share-pcm-stopped' ? 0 : studioSendActiveRetryDelayMs(shareFailureCount));
		deactivateShareDirect(decision.reason);
		shareWantedSinceMs = nowMs;
	}
	if (!wanted || suppressed) {
		if (shareActive || shareActivateInFlight) {
			resolveShareActivationAbort(suppressed ? 'screen-share-direct-priority' : 'not-wanted');
			deactivateShareDirect(suppressed ? 'screen-share-direct-priority' : 'not-wanted');
		}
		return;
	}
	// Drive activation: publish happens inside the bridge
	// only after bus-2 PCM proof; unmute here, claim only
	// after sender+content counters advance (above).
	if (
		!shareActive &&
		!shareActivateInFlight &&
		orphanedHandles.size === 0 &&
		handle != null &&
		!orphanedHandles.has(handle) &&
		typeof handle.setShareDirectActive === 'function' &&
		pcmAgeMs != null &&
		pcmAgeMs <= STUDIO_SHARE_PCM_STALL_MS &&
		content?.rateValid === true &&
		content?.jitterValid === true &&
		(contextSampleRate == null || contextSampleRate === 48_000) &&
		nowMs >= shareRetryAtMs
	) {
		const activating = handle;
		shareActivateInFlight = true;
		const activateGeneration = ++shareActivateGeneration;
		shareActivationEntry = {handle: activating, resolution: null, outsideAbortCounted: false};
		shareActivationCounters.attempts += 1;
		// Bounded like Master unmute: a hung activation must
		// not latch shareActivateInFlight (no retry, no
		// deactivation) for the rest of the call.
		void withStudioBridgeTimeout(
			activating.setShareDirectActive(true),
			STUDIO_BRIDGE_SEND_ACTIVE_TIMEOUT_MS,
			'share-direct-activate',
		)
			.then(() => {
				if (handle !== activating || activateGeneration !== shareActivateGeneration) return;
				shareActive = true;
				shareBaselineProof = null;
				shareLastAdvancedAtMs = 0;
				shareLastAdvancedMonoMs = 0;
				shareProvenCounted = false;
				shareAudibleProven = false;
				shareContentProofReason = null;
				publishShareDirectProof(monoNowMs());
			})
			.catch((error: unknown) => {
				if (handle !== activating || activateGeneration !== shareActivateGeneration) return;
				resolveShareActivationFailure('share-activation-failed');
				shareActivationEntry = null;
				shareFailureCount += 1;
				shareRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(shareFailureCount);
				console.warn('[studio] direct share activation failed; explicit no-send', error);
			})
			.finally(() => {
				if (activateGeneration === shareActivateGeneration) {
					shareActivateInFlight = false;
				}
			});
	}
	// Probe bus-2 sender+content counters while active.
	if (!shareActive || shareProbeInFlight || handle == null || typeof handle.probeShareDirectSender !== 'function') {
		return;
	}
	const probing = handle;
	shareProbeInFlight = true;
	const probeGeneration = ++shareProbeGeneration;
	void probeSenderBounded(
		() => probing.probeShareDirectSender(),
		STUDIO_SENDER_PROBE_TIMEOUT_MS,
		shareActivationCounters,
	)
		.then((proof) => {
			// Hung probe discarded at its deadline (counted);
			// the periodic decision above still fails the
			// share closed on sender-advance age, and the
			// next tick may probe again.
			if (proof == null || handle !== probing || probeGeneration !== shareProbeGeneration) return;
			shareLastProof = proof;
			if (shareBaselineProof == null) {
				if (
					proof.senderPresent &&
					proof.publicationMuted === false &&
					proof.error == null &&
					proof.trackEnabled !== false &&
					proof.worklet != null &&
					proof.content != null
				) {
					shareBaselineProof = proof;
				}
			} else {
				const evaluation = evaluateStudioSenderProof(shareBaselineProof, proof);
				shareContentProofReason = evaluation.advanced ? null : evaluation.reason;
				if (evaluation.rebaseline === true) {
					// Sender/worklet counter reset or stale stats:
					// re-baseline and grant one stall window to
					// re-prove; a dead replacement still fails
					// closed on sender-advance age after it.
					shareActivationCounters.proofRebaselines += 1;
					shareBaselineProof = proof;
					if (shareLastAdvancedAtMs > 0) {
						shareLastAdvancedAtMs = Date.now();
						shareLastAdvancedMonoMs = monoNowMs();
					}
				} else if (evaluation.advanced) {
					if (studioSenderProofAudible(shareBaselineProof, proof)) {
						shareAudibleProven = true;
					}
					shareBaselineProof = proof;
					shareLastAdvancedAtMs = Date.now();
					shareLastAdvancedMonoMs = monoNowMs();
				}
			}
			publishShareDirectProof(monoNowMs());
		})
		.finally(() => {
			if (probeGeneration === shareProbeGeneration) {
				shareProbeInFlight = false;
			}
		});
}

/**
 * Voice-send listener delivery, single owner, latest-wins.
 * States run serialized in publish order, but only the
 * latest undelivered state is kept: a state superseded
 * while an earlier delivery is still running is never
 * delivered stale. Each LISTENER delivery is bounded by
 * STUDIO_VOICE_SEND_LISTENER_DELIVERY_TIMEOUT_MS and
 * listeners run concurrently, so one hung listener can
 * neither stall the reconcile chain/activation nor block
 * later states (fail-closed, disconnect, recovery) behind
 * it. The caller waits at most
 * STUDIO_VOICE_SEND_LISTENER_TIMEOUT_MS and learns whether
 * delivery of its state (or a superseding one) actually
 * completed inside the deadline; timeouts, failures and
 * late settles are counted, never treated as delivered.
 */
let voiceSendDeliveryRunning = false;
interface VoiceSendDeliveryWaiter {
	settled: boolean;
	fire: (delivered: boolean) => void;
}
let voiceSendDeliveryPending: {
	readonly state: StudioVoiceSendState;
	readonly waiters: Array<VoiceSendDeliveryWaiter>;
} | null = null;

async function deliverVoiceSendState(state: StudioVoiceSendState): Promise<boolean> {
	const results = await Promise.all(
		[...voiceSendListeners].map(
			(listener) =>
				new Promise<boolean>((resolve) => {
					let settled = false;
					const timer = setTimeout(() => {
						if (settled) return;
						settled = true;
						reconcileCounters.listenerDeliveryTimeouts += 1;
						console.warn('[studio] voice-send listener delivery deadline missed; moving on latest-wins', {
							mode: state.mode,
							reason: state.reason,
						});
						resolve(false);
					}, STUDIO_VOICE_SEND_LISTENER_DELIVERY_TIMEOUT_MS);
					let outcome: Promise<void> | void;
					try {
						outcome = listener(state);
					} catch (error) {
						settled = true;
						clearTimeout(timer);
						reconcileCounters.listenerDeliveryFailures += 1;
						console.warn('[studio] voice-send listener failed', error);
						resolve(false);
						return;
					}
					Promise.resolve(outcome).then(
						() => {
							if (settled) {
								// Late settle after the deadline:
								// counted, discarded, never proof
								// the state was observed in time.
								reconcileCounters.listenerLateSettles += 1;
								return;
							}
							settled = true;
							clearTimeout(timer);
							resolve(true);
						},
						(error: unknown) => {
							if (settled) {
								reconcileCounters.listenerLateSettles += 1;
								return;
							}
							settled = true;
							clearTimeout(timer);
							reconcileCounters.listenerDeliveryFailures += 1;
							console.warn('[studio] voice-send listener failed', error);
							resolve(false);
						},
					);
				}),
		),
	);
	return results.every(Boolean);
}

function enqueueVoiceSendDelivery(state: StudioVoiceSendState): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const waiter: VoiceSendDeliveryWaiter = {
			settled: false,
			fire: (delivered: boolean) => {
				if (waiter.settled) return;
				waiter.settled = true;
				clearTimeout(timer);
				resolve(delivered);
			},
		};
		const timer = setTimeout(() => {
			if (waiter.settled) return;
			waiter.settled = true;
			reconcileCounters.listenerTimeouts += 1;
			console.warn('[studio] voice-send listener delivery timed out; caller released, delivery continues latest-wins', {
				mode: state.mode,
				reason: state.reason,
			});
			resolve(false);
		}, STUDIO_VOICE_SEND_LISTENER_TIMEOUT_MS);
		if (voiceSendDeliveryPending != null) {
			// Superseded before delivery: its waiters are
			// satisfied by the superseding delivery (the
			// listener observes the newer state, never the
			// stale one), counted as coalesced.
			reconcileCounters.listenerCoalesced += 1;
			voiceSendDeliveryPending = {
				state,
				// Drop deadline-expired waiters so a hung
				// listener plus publish churn cannot
				// accumulate callbacks without bound.
				waiters: [...voiceSendDeliveryPending.waiters.filter((w) => !w.settled), waiter],
			};
		} else {
			voiceSendDeliveryPending = {state, waiters: [waiter]};
		}
		if (voiceSendDeliveryRunning) return;
		voiceSendDeliveryRunning = true;
		void (async () => {
			try {
				while (voiceSendDeliveryPending != null) {
					const current = voiceSendDeliveryPending;
					voiceSendDeliveryPending = null;
					const delivered = await deliverVoiceSendState(current.state);
					for (const pendingWaiter of current.waiters) {
						pendingWaiter.fire(delivered);
					}
				}
			} finally {
				voiceSendDeliveryRunning = false;
			}
		})();
	});
}

/**
 * Publish a voice-send state. The state assignment lands
 * synchronously (fail-closed reasons are visible before any
 * await); listener delivery is bounded as above. Returns
 * true only when listeners actually observed this state or
 * a superseding one inside the deadline.
 */
async function setVoiceSendState(nextIn: StudioVoiceSendState): Promise<boolean> {
	const next: StudioVoiceSendState = {...nextIn, publishedAtMs: Date.now()};
	if (
		voiceSendState.mode === next.mode &&
		voiceSendState.reason === next.reason &&
		voiceSendState.senderLocalEgressBytesSent === next.senderLocalEgressBytesSent &&
		voiceSendState.senderLocalEgressPacketsSent === next.senderLocalEgressPacketsSent &&
		voiceSendState.activationCounters?.attempts === next.activationCounters?.attempts &&
		voiceSendState.activationCounters?.proofs === next.activationCounters?.proofs &&
		voiceSendState.activationCounters?.failures === next.activationCounters?.failures &&
		voiceSendState.activationCounters?.aborts === next.activationCounters?.aborts &&
		voiceSendState.activationCounters?.probeTimeouts === next.activationCounters?.probeTimeouts &&
		voiceSendState.activationCounters?.probeFailures === next.activationCounters?.probeFailures &&
		voiceSendState.reconcileCounters?.deadlineExpiries === next.reconcileCounters?.deadlineExpiries &&
		voiceSendState.reconcileCounters?.zombieDiscards === next.reconcileCounters?.zombieDiscards &&
		voiceSendState.reconcileCounters?.orphanedHandles === next.reconcileCounters?.orphanedHandles &&
		voiceSendState.gateOpenProofCounters?.churnTransitions === next.gateOpenProofCounters?.churnTransitions &&
		voiceSendState.gateOpenProofCounters?.accumulatedOpenMismatchMs ===
			next.gateOpenProofCounters?.accumulatedOpenMismatchMs
	) {
		// Same claim already published. It counts as
		// delivered only if no delivery is still pending
		// behind a hung listener; otherwise re-enqueue so
		// the caller gets a real deadline verdict instead
		// of inheriting an unproven delivery.
		// Refresh evidence counters on the published state
		// without re-delivering an unchanged claim.
		voiceSendState = {...voiceSendState, ...next, mode: voiceSendState.mode, reason: voiceSendState.reason};
		if (!voiceSendDeliveryRunning && voiceSendDeliveryPending == null) {
			return true;
		}
		return enqueueVoiceSendDelivery(voiceSendState);
	}
	voiceSendState = next;
	console.info('[studio] voice send:', next.mode, next.reason);
	return enqueueVoiceSendDelivery(next);
}

/** Current Master evidence counters for the external
 * voice-send state. Worklet counters come from the bridge
 * accessor (fresh), falling back to the last sender probe. */
function masterCounterFields(): Partial<StudioVoiceSendState> {
	const content =
		typeof handle?.masterContentCounters === 'function'
			? handle.masterContentCounters()
			: (lastSenderProof?.content ?? null);
	const worklet: StudioWorkletProofCounters | null =
		typeof handle?.masterWorkletCounters === 'function'
			? handle.masterWorkletCounters()
			: (lastSenderProof?.worklet ?? null);
	const fed =
		typeof handle?.masterFedContentCounters === 'function'
			? handle.masterFedContentCounters()
			: null;
	return {
		fedAudibleFrames: fed?.audibleFrames ?? 0,
		fedPeak: fed?.peak ?? 0,
		fedPeakBuckets: fed?.peakBuckets ?? [],
		pcmFrames: content?.frames ?? 0,
		pcmRateHz: content?.measuredRateHz ?? null,
		pcmSilentFrames: content?.silentFrames ?? 0,
		pcmNonSilentFrames: content?.nonSilentFrames ?? 0,
		pcmAudibleFrames: content?.audibleFrames ?? 0,
		pcmPeak: content?.peak ?? 0,
		pcmRecentPeak: content?.recentPeak ?? 0,
		pcmPeakBuckets: content?.peakBuckets ?? [],
		workletDrawnFrames: worklet?.drawnFrames ?? null,
		workletDrawnNonSilentFrames: worklet?.drawnNonSilentFrames ?? null,
		workletDrawnAudibleFrames: worklet?.drawnAudibleFrames ?? null,
		workletDrawnPeak: worklet?.drawnPeak ?? null,
		workletRenderedFrames: worklet?.renderedFrames ?? null,
		workletRenderedAudibleFrames: worklet?.renderedAudibleFrames ?? null,
		workletRenderedPeak: worklet?.renderedPeak ?? null,
		destinationTrackMuted:
			typeof handle?.masterDestinationTrackMuted === 'function'
				? handle.masterDestinationTrackMuted()
				: (lastSenderProof?.destinationTrackMuted ?? null),
		contextCurrentTimeSec:
			typeof handle?.contextCurrentTimeSec === 'function'
				? handle.contextCurrentTimeSec()
				: (lastSenderProof?.contextCurrentTimeSec ?? null),
		workletUnderrunFrames: worklet?.underrunFrames ?? null,
		workletProcessFrames: worklet?.processFrames ?? null,
		pcmNonFiniteSamples: content?.nonFiniteSamples ?? 0,
		pcmRateValid: content?.rateValid ?? null,
		pcmJitterValid: content?.jitterValid ?? null,
		pcmInvalidJitterGaps: content?.invalidJitterGaps ?? 0,
		pcmGapsOver50Ms: content?.gapsOver50Ms ?? 0,
		pcmMaxGapMs: content?.maxGapMs ?? 0,
		pcmLastGapMs: content?.lastGapMs ?? 0,
		gateOpenProofCounters: getStudioMasterGateOpenProofCounters(),
		contextSampleRate:
			typeof handle?.contextSampleRate === 'function'
				? handle.contextSampleRate()
				: (lastSenderProof?.contextSampleRate ?? null),
		publishCounters: typeof handle?.publishCounters === 'function' ? handle.publishCounters() : null,
	};
}

/** Refresh external counters without re-delivering an
 * unchanged claim to listeners (the media adapter must not
 * churn publish/unpublish on a 250 ms counter tick).
 * getStudioVoiceSendState() readers see fresh jitter/
 * worklet evidence while claimed; the next real publish
 * delivers the same fields to listeners. */
function refreshVoiceSendCounters(): void {
	voiceSendState = {
		...voiceSendState,
		publishedAtMs: Date.now(),
		...masterCounterFields(),
		activationCounters: getStudioMasterActivationCounters(),
		reconcileCounters: getStudioBridgeReconcileCounters(),
		hopCounters: getStudioVoiceHopCounters(),
		senderLocalEgressBytesSent: lastSenderProof?.localEgressBytesSent ?? voiceSendState.senderLocalEgressBytesSent ?? null,
		senderLocalEgressPacketsSent: lastSenderProof?.localEgressPacketsSent ?? voiceSendState.senderLocalEgressPacketsSent ?? null,
		senderProofAtMs: lastSenderProof?.atMs ?? voiceSendState.senderProofAtMs ?? null,
		senderMeasuredBitrateBps: lastSenderProof?.measuredBitrateBps ?? voiceSendState.senderMeasuredBitrateBps ?? null,
		senderRedNegotiated: lastSenderProof?.redNegotiated ?? voiceSendState.senderRedNegotiated ?? null,
		senderNegotiatedMimeType: lastSenderProof?.negotiatedMimeType ?? voiceSendState.senderNegotiatedMimeType ?? null,
		publishChannelCapBps: lastSenderProof?.publishPlan?.channelCapBps ?? channelBitrateCapBps,
		publishMaxBitrateBps: lastSenderProof?.publishPlan?.maxBitrateBps ?? voiceSendState.publishMaxBitrateBps ?? null,
		publishRed: lastSenderProof?.publishPlan?.red ?? voiceSendState.publishRed ?? null,
		publishForceStereo: lastSenderProof?.publishPlan?.forceStereo ?? voiceSendState.publishForceStereo ?? null,
		publishDegraded: lastSenderProof?.publishPlan?.degraded ?? voiceSendState.publishDegraded ?? null,
	};
}

/** Count a zombie discard and refresh the evidence
 * counters riding the published voice-send state, so
 * diagnostics see it without waiting for a claim flip. */
function countZombieDiscard(): void {
	reconcileCounters.zombieDiscards += 1;
	if (participant != null) refreshVoiceSendCounters();
}

/**
 * Recompute the send mode and notify listeners. Returns
 * the bounded delivery verdict: on `master` a true result
 * means the standard mic removal was actually observed by
 * the media adapter before the caller claims/enables
 * Master; false is a named fail-closed condition for
 * activation, never a silent proceed.
 */
async function publishSendMode(
	wanted: boolean,
	reason: string,
	episode: number | null = null,
): Promise<boolean> {
	if (episode != null && reconcileStale(episode)) {
		// Deadline zombie publish: never overwrite the
		// drain's claim/reason/counters with stale state.
		countZombieDiscard();
		return false;
	}
	const mode = resolveStudioSendMode({wanted, masterReady});
	return setVoiceSendState({
		mode,
		reason: mode === 'standard' ? 'gate0-standard-send' : reason,
		senderLocalEgressBytesSent: lastSenderProof?.localEgressBytesSent ?? null,
		senderLocalEgressPacketsSent: lastSenderProof?.localEgressPacketsSent ?? null,
		senderProofAtMs: lastSenderProof?.atMs ?? null,
		activationCounters: getStudioMasterActivationCounters(),
		reconcileCounters: getStudioBridgeReconcileCounters(),
		hopCounters: getStudioVoiceHopCounters(),
		...masterCounterFields(),
	});
}

/** Last LiveKit sender proof read for the current handle. */
let lastSenderProof: StudioMasterSenderProof | null = null;
let lastSenderProofHandle: StudioBridgeHandle | null = null;
/** When sender counters last actually increased. */
let lastSenderAdvancedMonoMs = 0;
let senderProbeInFlight = false;
let senderProbeGeneration = 0;
/** Gate ack failure state: read from the StudioVoiceGate
 * mirror of the main-process owner latch (plus IPC transport
 * proof) — never a second latch copy here. While set, Master
 * is explicit no-send and sending fails closed. */
function gateAckFailed(): boolean {
	return getStudioVoiceGateAckState().failed;
}

/** Silence is intentional only while the single gate owner
 * says Master OUT is gated (mute / PTT / send-blocked).
 * Sender proof may then prove the silent path; with the
 * gate open it must prove audible drawn content. */
function masterGateClosed(): boolean {
	const desired = getStudioVoiceGateAckState().desired;
	return desired.voiceSendMuted || desired.pushToTalkGated || desired.masterSendBlocked;
}

/** Acked gate actually open in the engine. Desired-open
 * alone must not start the re-proof deadline: the engine
 * is still gated until the ack round-trip lands, and the
 * silent PCM in between accumulated mismatch and failed
 * a healthy send closed. */
function masterGateAckedOpen(): boolean {
	const state = getStudioVoiceGateAckState();
	const acked = state.acked;
	return (
		!state.failed &&
		acked != null &&
		!acked.voiceSendMuted &&
		!acked.pushToTalkGated &&
		!acked.masterSendBlocked
	);
}

/**
 * Send guard vs the voice gate (StudioVoiceGate), pure
 * and exported for tests. The activation/unmute guard
 * used to consult only the gate-ack FAILURE latch, so it
 * passed while the engine gate was still closed (desired
 * open, lastEngineAck closed) or never acked at all:
 * activation unmuted and sender proof then demanded
 * audible content the closed engine gate could not
 * deliver, failing a healthy bridge closed and feeding
 * the restart loop. Now: desired-open requires a real
 * acked-open engine gate; acked-closed blocks as
 * 'voice-gate-closed' and no real ack blocks as
 * 'voice-gate-unacked' (both counted by the guard's
 * gate-refusal accounting). Desired-closed is intended
 * silence: the silent-path claim stays allowed and the
 * engine/feed gates keep it silent, so it is not a
 * guard refusal.
 */
export function studioVoiceGateSendGuardReason(input: {
	readonly desired: {
		readonly voiceSendMuted: boolean;
		readonly pushToTalkGated: boolean;
		readonly masterSendBlocked: boolean;
	};
	readonly acked: {
		readonly voiceSendMuted: boolean;
		readonly pushToTalkGated: boolean;
		readonly masterSendBlocked: boolean;
	} | null;
	readonly failed: boolean;
}): 'gate-ack-failed' | 'voice-gate-closed' | 'voice-gate-unacked' | null {
	if (input.failed) return 'gate-ack-failed';
	const desiredClosed =
		input.desired.voiceSendMuted ||
		input.desired.pushToTalkGated ||
		input.desired.masterSendBlocked;
	if (desiredClosed) return null;
	if (input.acked == null) return 'voice-gate-unacked';
	const ackedClosed =
		input.acked.voiceSendMuted || input.acked.pushToTalkGated || input.acked.masterSendBlocked;
	return ackedClosed ? 'voice-gate-closed' : null;
}

/** Current voice-gate send-guard refusal, if any. */
function voiceGateSendGuardReason(): string | null {
	const state = getStudioVoiceGateAckState();
	return studioVoiceGateSendGuardReason({
		desired: state.desired,
		acked: state.acked,
		failed: state.failed,
	});
}

/** Audible drawn Master content proven for this claim. A
 * claim proven while the gate was closed must re-prove
 * audible DRAWN content within the deadline once the gate
 * opens, or fail closed with the named hop. PCM non-silent
 * frames alone never prove it: the ring/worklet can draw
 * silence (starved, unprimed, wrong bus) while PCM arrives
 * non-silent, and peers hear the drawn signal, not the PCM
 * counter. */
let masterAudibleProven = false;
export const STUDIO_MASTER_GATE_OPEN_PROOF_MS = 2_000;
/** Drawn frames that must advance after gate open (10 ms),
 * mirroring sender proof. */
export const STUDIO_GATE_OPEN_MIN_DRAWN_ADVANCE_FRAMES = 480;
/** Worklet report older than this is not a live render path. */
export const STUDIO_GATE_OPEN_WORKLET_FRESH_MS = 750;

export interface StudioGateOpenProofBaseline {
	readonly pcmNonSilentFrames: number;
	readonly pcmAudibleFrames?: number;
	readonly workletDrawnAudibleFrames?: number | null;
	/** Total PCM frames at baseline: quiet-but-live proof
	 * needs frames (silent ones included) advancing. */
	readonly pcmFrames?: number;
	/** Null = no worklet report yet at baseline capture;
	 * filled from the first fresh report after gate open,
	 * never zero-filled (cumulative counters from before
	 * the gate opened must not prove drawn content). */
	readonly workletDrawnFrames: number | null;
	readonly workletDrawnNonSilentFrames: number | null;
	/** Rendered-output baseline (same null contract):
	 * audible proof requires rendered audible frames to
	 * advance, not only drawn non-silence. */
	readonly workletRenderedFrames?: number | null;
	readonly workletRenderedAudibleFrames?: number | null;
	/** Context render clock at baseline capture. */
	readonly contextCurrentTimeSec?: number | null;
}

export type StudioGateOpenProofReason =
	| 'master-content-silent'
	| 'master-content-residue-silent'
	| 'master-worklet-not-drawing'
	| 'master-worklet-content-silent'
	| 'master-worklet-not-rendering'
	| 'master-worklet-rendered-silent'
	| 'master-worklet-counters-reset'
	| 'master-destination-track-muted'
	| 'master-context-not-running'
	| 'master-context-clock-stalled';

/**
 * Pure gate-open audible proof (exported for tests).
 * Proven only when ALL hops advance past the gate-open
 * baseline: PCM non-silent frames, worklet drawn frames
 * (fresh report), worklet drawn NON-SILENT frames, and
 * rendered AUDIBLE frames at the worklet output, with the
 * destination track unmuted and the context running on an
 * advancing render clock. Pending names the first hop that
 * has not proven, so the deadline failure distinguishes
 * dead input, undrawn ring, drawn silence, unrendered /
 * inaudible output and a muted destination instead of one
 * generic silent. A worklet counter reset names itself so
 * the caller re-baselines instead of accumulating mismatch
 * against a baseline that can never be crossed again.
 */
export function evaluateStudioGateOpenAudibleProof(
	baseline: StudioGateOpenProofBaseline,
	current: {
		readonly pcmNonSilentFrames: number | null;
		readonly pcmAudibleFrames?: number | null;
		readonly pcmFrames?: number | null;
		readonly worklet: StudioWorkletProofCounters | null;
		/** Wall read stamp (fallback base only). */
		readonly nowMs: number;
		/** Monotonic read stamp: worklet freshness decides on
		 * this when the report carries its mono stamp. */
		readonly monoNowMs?: number;
		readonly destinationTrackMuted?: boolean | null;
		readonly contextState?: string | null;
		readonly contextCurrentTimeSec?: number | null;
	},
): {proven: boolean; quietAlive: boolean; reason: StudioGateOpenProofReason | null} {
	if (current.contextState != null && current.contextState !== 'running') {
		return {proven: false, quietAlive: false, reason: 'master-context-not-running'};
	}
	if (current.destinationTrackMuted === true) {
		return {proven: false, quietAlive: false, reason: 'master-destination-track-muted'};
	}
	if (
		current.worklet != null &&
		((baseline.workletDrawnFrames != null && current.worklet.drawnFrames < baseline.workletDrawnFrames) ||
			(baseline.workletRenderedFrames != null &&
				current.worklet.renderedFrames < baseline.workletRenderedFrames))
	) {
		return {proven: false, quietAlive: false, reason: 'master-worklet-counters-reset'};
	}
	// Audible basis unified: residue-only PCM (non-silent
	// but below -80 dBFS) never proves; it names itself.
	// Missing audible counters are unproven, never a
	// non-silent fallback.
	const pcmAudibleAdvanced =
		current.pcmAudibleFrames != null &&
		baseline.pcmAudibleFrames != null &&
		current.pcmAudibleFrames > baseline.pcmAudibleFrames;
	const pcmNonSilentAdvanced = pcmAudibleAdvanced;
	const pcmResidueOnly =
		current.pcmAudibleFrames != null &&
		baseline.pcmAudibleFrames != null &&
		!pcmAudibleAdvanced &&
		current.pcmNonSilentFrames != null &&
		current.pcmNonSilentFrames > baseline.pcmNonSilentFrames;
	const workletDrawing =
		baseline.workletDrawnFrames != null &&
		baseline.workletDrawnNonSilentFrames != null &&
		current.worklet != null &&
		studioWorkletReportAgeMs(current.worklet, current.nowMs, current.monoNowMs) <= STUDIO_GATE_OPEN_WORKLET_FRESH_MS &&
		current.worklet.drawnFrames - baseline.workletDrawnFrames >= STUDIO_GATE_OPEN_MIN_DRAWN_ADVANCE_FRAMES;
	if (!workletDrawing) {
		return {proven: false, quietAlive: false, reason: 'master-worklet-not-drawing'};
	}
	const workletRendering =
		baseline.workletRenderedFrames != null &&
		current.worklet != null &&
		current.worklet.renderedFrames - baseline.workletRenderedFrames >=
			STUDIO_GATE_OPEN_MIN_DRAWN_ADVANCE_FRAMES;
	if (!workletRendering) {
		return {proven: false, quietAlive: false, reason: 'master-worklet-not-rendering'};
	}
	// Clock consistency after drawn/rendered advance: a
	// baseline captured this same tick has not advanced yet
	// and already failed not-drawing above, so a frozen
	// clock here means the counters and the context disagree.
	if (
		baseline.contextCurrentTimeSec != null &&
		current.contextCurrentTimeSec != null &&
		current.contextCurrentTimeSec <= baseline.contextCurrentTimeSec
	) {
		return {proven: false, quietAlive: false, reason: 'master-context-clock-stalled'};
	}
	const drawnNonSilentAdvanced =
		current.worklet != null &&
		baseline.workletDrawnAudibleFrames != null &&
		current.worklet.drawnAudibleFrames != null &&
		current.worklet.drawnAudibleFrames > baseline.workletDrawnAudibleFrames;
	const renderedAudibleAdvanced =
		current.worklet != null &&
		baseline.workletRenderedAudibleFrames != null &&
		current.worklet.renderedAudibleFrames > baseline.workletRenderedAudibleFrames;
	if (pcmNonSilentAdvanced && drawnNonSilentAdvanced && renderedAudibleAdvanced) {
		return {proven: true, quietAlive: false, reason: null};
	}
	if (pcmNonSilentAdvanced && drawnNonSilentAdvanced) {
		// Drawn non-silence rendered below audible level:
		// peers hear the rendered output, not the ring.
		return {proven: false, quietAlive: false, reason: 'master-worklet-rendered-silent'};
	}
	if (pcmNonSilentAdvanced) {
		// Real content entered the bridge but the track drew
		// silence: the ring/worklet hop is broken.
		return {proven: false, quietAlive: false, reason: 'master-worklet-content-silent'};
	}
	// No non-silent PCM yet. If PCM frames (silent ones
	// included) and drawn frames both advance, the path is
	// live and the user is simply quiet: empty-but-valid.
	// The old rule failed this closed at 2 s
	// (master-content-silent) and then required speech to
	// re-prove, so a healthy send died for not speaking and
	// speech onset during backoff was lost. Audible proof
	// stays pending against this same baseline.
	const pcmFramesAdvanced =
		current.pcmFrames != null && baseline.pcmFrames != null && current.pcmFrames > baseline.pcmFrames;
	if (pcmResidueOnly) {
		return {proven: false, quietAlive: true, reason: 'master-content-residue-silent'};
	}
	if (pcmFramesAdvanced) {
		return {proven: false, quietAlive: true, reason: null};
	}
	return {proven: false, quietAlive: false, reason: 'master-content-silent'};
}

/** Baseline captured on the last gate-closed watchdog tick,
 * so speech starting between ticks is measured from before
 * the gate opened, not from after it. */
let masterGateClosedBaseline: StudioGateOpenProofBaseline | null = null;
let masterGateOpenBaseline: StudioGateOpenProofBaseline | null = null;
/** Start of the current desired-gate open stretch. */
let masterGateOpenSinceMs: number | null = null;
/** Gate-open MISMATCH time folded from earlier open
 * stretches. Close/open churn (PTT taps shorter than the
 * deadline) must not reset it: previously the close and
 * open transition handlers both zeroed this accumulator,
 * so repeated short taps kept a broken drawn-content hop
 * claimed forever and fail-closed never fired. Only
 * proven audible content, a quiet-but-live verdict that
 * refutes the accumulated reason, a gate-open failure
 * consuming it, or a full claim cancellation clears it. */
let masterGateOpenAccumulatedMs = 0;
/** Start of the current continuous mismatch stretch
 * (null while quiet-but-live, proven, or gate closed). */
let masterGateMismatchSinceMs: number | null = null;
let masterGateLastMismatchReason: StudioGateOpenProofReason | null = null;
let masterGateTotalOpenMs = 0;
/** Last observed gate state for transition detection:
 * closing re-arms audible re-proof, opening starts a fresh
 * re-proof episode and immediately re-proves a latch left
 * by a gate-open failure (no waiting out backoff with no
 * proof attempt after the user releases mute/PTT).
 * Transitions are noted synchronously on desired-gate
 * change (taps between watchdog ticks included); the
 * watchdog tick re-notes as a backstop. */
let masterGateWasClosed: boolean | null = null;
let masterGateQuietAliveCounted = false;

/** Fold the current mismatch stretch into the accumulator. */
function foldMasterGateMismatch(nowMs: number): void {
	if (masterGateMismatchSinceMs != null) {
		masterGateOpenAccumulatedMs += Math.max(0, nowMs - masterGateMismatchSinceMs);
		masterGateMismatchSinceMs = null;
	}
}

/** Baselines only: churn re-arms re-proof from a fresh
 * closed-gate baseline without erasing accumulated
 * mismatch evidence. */
function resetMasterGateOpenBaselines(): void {
	masterGateClosedBaseline = null;
	masterGateOpenBaseline = null;
	masterGateQuietAliveCounted = false;
}

function clearMasterGateOpenAccumulation(): void {
	masterGateOpenAccumulatedMs = 0;
	masterGateMismatchSinceMs = null;
	masterGateLastMismatchReason = null;
}

function resetMasterGateOpenProof(): void {
	resetMasterGateOpenBaselines();
	clearMasterGateOpenAccumulation();
}

/**
 * End the gate-open proof episode at a transport boundary
 * (disconnect or (re)connect/hot-swap): fold the observed
 * open stretch into the cumulative total, then drop the
 * accumulated mismatch, baselines and audible-proven flag.
 * Leaving mismatchSince/openSince installed across the
 * boundary let both counters accrue offline time and made
 * the next call inherit a deadline it never observed.
 * Cumulative counters (proofs/failures/churn/totalOpenMs)
 * are preserved; only episode state resets.
 */
function endMasterGateOpenEpisode(): void {
	if (masterGateOpenSinceMs != null) {
		masterGateTotalOpenMs += Math.max(0, monoNowMs() - masterGateOpenSinceMs);
		masterGateOpenSinceMs = null;
	}
	masterAudibleProven = false;
	resetMasterGateOpenProof();
}

function captureGateOpenBaseline(started: StudioBridgeHandle): StudioGateOpenProofBaseline {
	const content = typeof started.masterContentCounters === 'function' ? started.masterContentCounters() : null;
	const worklet =
		typeof started.masterWorkletCounters === 'function'
			? started.masterWorkletCounters()
			: lastSenderProofHandle === started
				? (lastSenderProof?.worklet ?? null)
				: null;
	return {
		pcmNonSilentFrames: content?.nonSilentFrames ?? 0,
		pcmAudibleFrames: content?.audibleFrames ?? 0,
		pcmFrames: content?.frames ?? 0,
		workletDrawnFrames: worklet?.drawnFrames ?? null,
		workletDrawnNonSilentFrames: worklet?.drawnNonSilentFrames ?? null,
		workletDrawnAudibleFrames: worklet?.drawnAudibleFrames ?? null,
		workletRenderedFrames: worklet?.renderedFrames ?? null,
		workletRenderedAudibleFrames: worklet?.renderedAudibleFrames ?? null,
		contextCurrentTimeSec:
			typeof started.contextCurrentTimeSec === 'function'
				? started.contextCurrentTimeSec()
				: (lastSenderProofHandle === started ? (lastSenderProof?.contextCurrentTimeSec ?? null) : null),
	};
}

/** PCM older than this is not a live Master feed. */
/** 750 ms = 150 missed 5 ms frames: past IPC jitter, inside
 * a second of fail-closed. Mirrors STUDIO_PCM_FRESH_MS. */
export const STUDIO_MASTER_PCM_FRESH_MS = 750;

/**
 * Named fail-closed reason blocking Master activation right
 * now, or null when activation may proceed. Checked before
 * unmute, after unmute, on every sender-proof poll and
 * again before claiming, so a condition that turns bad
 * while proving (gate ack lost, capture failed, sync
 * unresolved, PCM stopped) stops the send inside the
 * proving window instead of after it.
 */
function masterActivationBlockReasonInner(
	started: StudioBridgeHandle,
	options: {readonly requirePcmFresh: boolean},
): string | null {
	if (started === retiredHandle || orphanedHandles.has(started)) return 'bridge-restarting';
	// A superseded/late bridge handle is still stopping:
	// claiming Master (or share) beside it could double
	// publish. Explicit no-send until its bounded stop
	// retry lands; the orphan owner re-reconciles then.
	if (orphanedHandles.size > 0) return 'bridge-stop-failed';
	// Voice gate itself, not only its ack-failure latch:
	// desired-open with an acked-closed / unacked engine
	// gate is a guard refusal (counted by the wrapper).
	const voiceGateBlock = voiceGateSendGuardReason();
	if (voiceGateBlock != null) return voiceGateBlock;
	if (gateAckFailed()) return 'gate-ack-failed';
	if (latestState?.settings.fixedInputError != null) {
		return 'fixed-input-capture-failed';
	}
	if (getStandardMicSyncState().unresolved) return 'standard-mic-unresolved';
	if (!started.publishMaster) return 'master-not-routed';
	if (!effectiveBridgeWanted(latestState)) {
		return lastClaimVerdict === 'refused' || lastClaimVerdict === 'standby'
			? 'activity-claim-refused'
			: 'bridge-not-wanted';
	}
	if (typeof started.contextSampleRate === 'function' && started.contextSampleRate() !== 48_000) {
		return 'master-context-sample-rate-mismatch';
	}
	if (typeof started.contextState === 'function' && started.contextState() !== 'running') {
		return 'master-context-not-running';
	}
	if (typeof started.masterContentCounters === 'function') {
		const content = started.masterContentCounters();
		if (content.rateValid === false) return 'studio-pcm-rate-invalid';
		if (content.rateValid == null) return 'studio-pcm-rate-unmeasured';
		// Jitter invalid/unmeasured does not block Master
		// activation: sustained main-thread/IPC gaps (the
		// settings-jank symptom) otherwise pin a PCM-flowing
		// call at no-send while drawn+sender proof could
		// prove arrival. Jitter stays counted/exposed
		// (invalidJitterGaps, pcmJitterValid) as quality
		// evidence; rate validity still gates (wrong rate
		// is wrong pitch, not degraded Master).
	}
	if (options.requirePcmFresh) {
		const lastPcmMonoMs = started.lastMasterPcmMonoMs();
		if (lastPcmMonoMs <= 0 || monoNowMs() - lastPcmMonoMs > STUDIO_MASTER_PCM_FRESH_MS) {
			// PCM is arriving but every stamp is invalid is a
			// different hop from PCM absent: name it.
			const stampFailure =
				typeof started.publishCounters === 'function'
					? started.publishCounters().masterFeed?.stampFailureReason
					: null;
			return stampFailure != null ? `master-stamp-${stampFailure}` : 'studio-pcm-stopped';
		}
	}
	return null;
}

function masterActivationBlockReason(
	started: StudioBridgeHandle,
	options: {readonly requirePcmFresh: boolean},
): string | null {
	const reason = masterActivationBlockReasonInner(started, options);
	countGateRefusal(reason);
	return reason;
}

/** Block reason knowable from bridge state alone (no handle
 * needed): used to fail closed synchronously on a state
 * push, before the serialized reconcile chain — which may
 * be queued behind migration/verification/start timeouts —
 * gets to deactivate a claimed or proving Master. */
function stateBlockReason(state: StudioBridgeState | null): string | null {
	if (gateAckFailed()) return 'gate-ack-failed';
	if (state?.settings.fixedInputError != null) return 'fixed-input-capture-failed';
	if (getStandardMicSyncState().unresolved) return 'standard-mic-unresolved';
	return null;
}

/**
 * Fail closed NOW: cancel any in-flight activation, drop
 * the Master claim, disable the track and publish the
 * explicit named no-send reason, all synchronously (the
 * state assignment lands before any listener await). This
 * is the single cancellation path for every fail-closed
 * condition, claimed or merely proving — a proving Master
 * is already unmuted, so waiting for proof to finish
 * before muting would send stale/gated audio for seconds.
 */
function cancelMasterActivation(reason: string): void {
	if (participant == null) return;
	const wasClaimed = masterReady || voiceSendState.mode === 'master';
	const wasProving = activateInFlight != null;
	// Count each cancelled activation once: after the first
	// cancellation bumps the epoch, the in-flight entry's
	// epoch no longer matches and later cancels don't recount.
	// The entry resolution decides in-attempt vs outside
	// (pre-attempt and post-proof cancels are outside).
	const entry = activateInFlight;
	if (entry != null && entry.epoch === activationEpoch) {
		resolveMasterActivationAbort(entry, reason);
	}
	activationEpoch += 1;
	masterReady = false;
	masterAudibleProven = false;
	resetMasterGateOpenProof();
	unavailableReason = reason;
	// Publish before deactivating so a mute failure cannot
	// overwrite the more specific fail-closed reason.
	void publishSendMode(true, reason);
	if (handle != null && (wasClaimed || wasProving || voiceSendState.mode === 'unavailable')) {
		void applySendActive(handle, false, generation);
	}
}

/** Deadline for sender counters to increase after unmute. */
export const STUDIO_SENDER_PROOF_TIMEOUT_MS = 2_000;
export const STUDIO_SENDER_PROOF_POLL_MS = 100;
/** Claimed Master whose counters stop increasing this long
 * (PCM still fresh) is downgraded to explicit no-send. */
export const STUDIO_SENDER_STALL_MS = 1_500;

/** Master publication unmute failure latch for one handle. */
let sendActiveFailureHandle: StudioBridgeHandle | null = null;
let sendActiveFailureCount = 0;
/** Reason of the latched activation failure (unmute vs
 * sender proof vs stall), preserved through backoff. */
let sendActiveFailureReason = 'master-unmute-failed';
let sendActiveRetryAtMs = 0;

function resetSendActiveFailure(): void {
	sendActiveFailureHandle = null;
	sendActiveFailureCount = 0;
	sendActiveFailureReason = 'master-unmute-failed';
	sendActiveRetryAtMs = 0;
}

/**
 * One-click explicit recovery from the no-send chip:
 * clears the activation backoff latch and re-drives
 * activation (or reconcile when no handle yet) now
 * instead of waiting out backoff/watchdog. This never
 * bypasses a consumer-disqualified claim refusal — that
 * recovery is the claim badge's main-side operation —
 * and proof still decides the claim. Returns whether a
 * retry was actually driven.
 */
export function retryStudioVoiceSendExplicit(): boolean {
	if (participant == null || consumerDisqualifiedClaimRefused) return false;
	resetSendActiveFailure();
	if (handle != null && handle !== retiredHandle && !orphanedHandles.has(handle) && handle.publishMaster) {
		void activateStudioVoice(handle, generation);
		return true;
	}
	if (latestState != null) {
		void reconcile(latestState);
		return true;
	}
	return false;
}

/**
 * Apply a Master send-active transition and surface failure.
 * Unmute failure/timeout: Master is NOT claimed live —
 * explicit unavailable no-send (`master-unmute-failed`), the
 * track is force-disabled, and the PCM watchdog retries
 * activation with backoff (a republished bridge or rejoin
 * resets the latch). Mute failure is likewise surfaced
 * (logged, and downgrades a claimed Master): the bridge
 * disables the track immediately, so silence holds even if
 * the publication stays unmuted, and every deactivation
 * caller already publishes an explicit non-Master state
 * whose more specific reason is kept.
 */
/**
 * The one in-flight send-active transition. Parallel
 * reconciles (watchdog tick, first-PCM, state push) asking
 * for the same transition on the same handle join it
 * instead of issuing parallel unmutes whose failures each
 * incremented the latch — a single slow/failing unmute
 * could otherwise burn the whole retry budget at once.
 * An opposite transition supersedes (the bridge sequence
 * owns the track flag) and replaces the in-flight entry,
 * so a later activation never joins a superseded unmute.
 */
let sendActiveInFlight: {
	readonly handle: StudioBridgeHandle;
	readonly active: boolean;
	readonly epoch: number;
	readonly episode: number | null;
	readonly promise: Promise<boolean>;
} | null = null;

function applySendActive(
	started: StudioBridgeHandle,
	active: boolean,
	gen: number,
	epoch: number = activationEpoch,
	episode: number | null = null,
): Promise<boolean> {
	// Join only within the same activation epoch and only
	// a non-zombie transition: episode is a discard token,
	// not an identity, so watchdog/reconcile callers in
	// the same epoch still join one transition instead of
	// queueing a second unmute behind the claim.
	if (
		sendActiveInFlight != null &&
		sendActiveInFlight.handle === started &&
		sendActiveInFlight.active === active &&
		sendActiveInFlight.epoch === epoch &&
		(episode == null || !reconcileStale(episode)) &&
		(sendActiveInFlight.episode == null || !reconcileStale(sendActiveInFlight.episode))
	) {
		return sendActiveInFlight.promise;
	}
	const promise = applySendActiveOnce(started, active, gen, epoch, episode);
	sendActiveInFlight = {handle: started, active, epoch, episode, promise};
	void promise.finally(() => {
		if (sendActiveInFlight?.promise === promise) sendActiveInFlight = null;
	});
	return promise;
}

async function applySendActiveOnce(
	started: StudioBridgeHandle,
	active: boolean,
	gen: number,
	epoch: number,
	episode: number | null = null,
): Promise<boolean> {
	if (episode != null && reconcileStale(episode)) {
		countZombieDiscard();
		return false;
	}
	if (active && epoch !== activationEpoch) {
		// Issued by a superseded episode/epoch (deadline
		// zombie or cancelled activation): never unmute,
		// never touch the failure latch.
		countZombieDiscard();
		return false;
	}
	if (active) {
		// Send-guard backstop at the unmute choke point:
		// reconcile's claimed-Master re-unmute does not pass
		// the activation guard, so a desired-open send
		// whose engine voice gate is acked-closed / unacked
		// must refuse here too — counted, explicit no-send,
		// no unmute issued, no failure-latch backoff (the
		// watchdog reactivates once a real ack opens).
		const voiceGateBlock = voiceGateSendGuardReason();
		if (voiceGateBlock != null) {
			countGateRefusal(voiceGateBlock);
			masterReady = false;
			unavailableReason = voiceGateBlock;
			await publishSendMode(true, unavailableReason, episode);
			return false;
		}
	}
	if (active && sendActiveFailureHandle != null && sendActiveFailureHandle !== started) {
		// Republished bridge: fresh publication, fresh retries.
		resetSendActiveFailure();
	}
	try {
		await withStudioBridgeTimeout(
			started.setSendActive(active),
			STUDIO_BRIDGE_SEND_ACTIVE_TIMEOUT_MS,
			active ? 'send-active-unmute' : 'send-active-mute',
		);
		if (episode != null && reconcileStale(episode)) {
			countZombieDiscard();
			return false;
		}
		if (active && epoch !== activationEpoch) {
			// Superseded while unmuting: the canceller/drain
			// owns the track flag and the latch now. A late
			// success must not clear a newer failure latch,
			// and issuing a compensating mute here could
			// mute a newer activation's unmute (bridge calls
			// are sequenced by issue order; the canceller's
			// disable was already issued after this unmute).
			countZombieDiscard();
			return false;
		}
		if (active) resetSendActiveFailure();
		return true;
	} catch (error) {
		if (episode != null && reconcileStale(episode)) {
			countZombieDiscard();
			return false;
		}
		if (handle !== started || gen !== generation) {
			countZombieDiscard();
			return false;
		}
		if (active && epoch !== activationEpoch) {
			// Cancelled while unmuting (fail-closed condition,
			// restart, participant change, reconcile
			// deadline): the cancellation already disabled
			// the track and published its named reason. A
			// late unmute failure/timeout must not latch a
			// sender failure, overwrite that reason, or
			// issue a mute that could land after a newer
			// activation's unmute.
			countZombieDiscard();
			return false;
		}
		if (active && error instanceof Error && error.message.includes('not proven')) {
			// Publish gate refused (PCM/context unproven at the
			// activation instant): named PCM no-send without
			// the unmute backoff latch, so fresh PCM reactivates
			// immediately through the watchdog.
			masterReady = false;
			unavailableReason = 'studio-pcm-stopped';
			await publishSendMode(true, unavailableReason);
			return false;
		}
		console.warn(
			active
				? '[studio] Master unmute failed; explicit no-send, will retry'
				: '[studio] Master mute failed; track disabled, explicit no-send state kept',
			error,
		);
		if (active) {
			sendActiveFailureHandle = started;
			sendActiveFailureCount += 1;
			sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
			sendActiveFailureReason = 'master-unmute-failed';
			masterReady = false;
			unavailableReason = 'master-unmute-failed';
			// Force-disable now (also covers a hung unmute that
			// resolves late: the newer deactivation owns the
			// track flag in the bridge).
			void started.setSendActive(false).catch(() => undefined);
			await publishSendMode(true, unavailableReason);
		} else if (voiceSendState.mode === 'master') {
			masterReady = false;
			unavailableReason = 'master-mute-failed';
			await publishSendMode(true, unavailableReason);
		}
		return false;
	}
}

type MasterProofResult =
	| {
			readonly status: 'proven';
			readonly proof: StudioMasterSenderProof;
			/** Non-silent drawn content proven (gate was open). */
			readonly audible: boolean;
	  }
	| {readonly status: 'unproven'; readonly reason: string}
	| {readonly status: 'aborted'; readonly reason: string};

/**
 * Prove the Master publication is really sending: sender
 * present, publication unmuted, sender + destination tracks
 * live/unmuted, context clock advancing, worklet drawn AND
 * rendered-audible content advancing, local-egress bytes/
 * packets increase past a post-unmute baseline, AND new
 * Master PCM frames arrive during the proof — all within
 * the deadline. Local egress is not an SFU ack. Publication
 * existence or a successful unmute alone never proves
 * sending (a 0-byte publication was the silent-call defect
 * class), and sender counters alone do not either: with
 * DTX off a dead PCM feed still emits silence packets, so
 * counters advancing over a stopped feed must not claim.
 * A fail-closed condition turning bad mid-proof aborts
 * immediately with its named reason instead of running
 * the deadline out while sending stale/gated audio.
 */
async function proveMasterSender(
	started: StudioBridgeHandle,
	gen: number,
	epoch: number,
	episode: number | null = null,
): Promise<MasterProofResult> {
	const deadlineMs = monoNowMs() + STUDIO_SENDER_PROOF_TIMEOUT_MS;
	const probeFailuresAtStart = activationCounters.probeFailures;
	const pcmAtProofStartMonoMs = started.lastMasterPcmMonoMs();
	let baseline: StudioMasterSenderProof | null = null;
	let senderAdvanced = false;
	let localEgressAdvancedOnly = false;
	let lastProofReason: string | null = null;
	for (;;) {
		if (handle !== started || gen !== generation || participant == null) {
			return {status: 'aborted', reason: 'bridge-restarting'};
		}
		if (epoch !== activationEpoch || (episode != null && reconcileStale(episode))) {
			if (episode != null && reconcileStale(episode)) countZombieDiscard();
			return {status: 'aborted', reason: unavailableReason};
		}
		const block = masterActivationBlockReason(started, {requirePcmFresh: true});
		if (block != null) return {status: 'aborted', reason: block};
		// Bounded by the remaining proof budget: a hung
		// getStats can neither stretch the deadline nor
		// skip the fail-closed block re-check above.
		const proof = await probeSenderBounded(
			() => started.probeMasterSender(),
			Math.min(STUDIO_SENDER_PROBE_TIMEOUT_MS, deadlineMs - monoNowMs()),
			activationCounters,
		);
		if (proof != null) {
			if (epoch !== activationEpoch || (episode != null && reconcileStale(episode))) {
				countZombieDiscard();
				return {status: 'aborted', reason: unavailableReason};
			}
			lastSenderProof = proof;
			lastSenderProofHandle = started;
			// Sender abnormality after a baseline (muted/ended/
			// disabled/context lost) aborts now with its name,
			// never runs the deadline out while unmuted.
			if (baseline != null) {
				const abnormal = studioSenderAbnormalReason(proof, {
					expectActive: true,
					prefix: 'master',
				});
				if (abnormal != null) return {status: 'aborted', reason: abnormal};
				if (
					proof.content != null &&
					baseline.content != null &&
					proof.content.nonFiniteSamples > baseline.content.nonFiniteSamples
				) {
					return {status: 'aborted', reason: 'studio-pcm-content-invalid'};
				}
				if (
					(baseline.localEgressBytesSent != null && proof.localEgressBytesSent != null && proof.localEgressBytesSent > baseline.localEgressBytesSent) ||
					(baseline.localEgressPacketsSent != null && proof.localEgressPacketsSent != null && proof.localEgressPacketsSent > baseline.localEgressPacketsSent)
				) {
					localEgressAdvancedOnly = true;
				}
			}
			if (baseline == null) {
				// A baseline is only meaningful once the sender
				// exists and is unmuted; keep polling for it
				// until the deadline instead of failing fast on
				// a sender that is still being created.
				if (
					proof.senderPresent &&
					proof.publicationMuted === false &&
					proof.error == null &&
					proof.trackEnabled !== false &&
					proof.content != null &&
					proof.worklet != null
				) {
					baseline = proof;
				}
			} else {
				const evaluation = evaluateStudioSenderProof(baseline, proof, {allowJitterInvalid: true});
				if (evaluation.rebaseline === true) {
					// Counter reset / stale stats epoch: the old
					// baseline can never be crossed again.
					// Re-baseline to this proof and re-prove
					// inside the same deadline instead of
					// failing a healthy sender as stalled.
					activationCounters.proofRebaselines += 1;
					baseline = proof;
					lastProofReason = evaluation.reason;
				} else {
				lastProofReason = evaluation.advanced ? null : evaluation.reason;
				if (evaluation.advanced) {
					senderAdvanced = true;
					lastSenderAdvancedMonoMs = monoNowMs();
					if (started.lastMasterPcmMonoMs() > pcmAtProofStartMonoMs) {
						// Audible only when drawn non-silent
						// content actually advanced; a quiet
						// gate-open path claims as live with
						// audible re-proof pending, never as
						// proven-audible and never failed for
						// silence alone.
						return {
							status: 'proven',
							proof,
							audible: !masterGateClosed() && studioSenderProofAudible(baseline, proof),
						};
					}
				}
				}
				// Counters moved but no new PCM frame yet: keep
				// polling until PCM advances or the deadline
				// names it studio-pcm-stopped.
			}
		}
		if (monoNowMs() >= deadlineMs) {
			// Name the hop that never proved: all-silence,
			// undrawn worklet and unmeasured rate/jitter are
			// distinct failures, not generic content-unproven.
			const specific =
				lastProofReason != null &&
				lastProofReason !== 'sender-counters-stalled' &&
				lastProofReason !== 'sender-counters-reset' &&
				lastProofReason !== 'worklet-counters-reset' &&
				lastProofReason !== 'sender-stats-stale' &&
				lastProofReason !== 'sender-baseline-missing'
					? `master-${lastProofReason}`
					: null;
			return {
				status: 'unproven',
				reason:
					started.lastMasterPcmMonoMs() <= pcmAtProofStartMonoMs
						? 'studio-pcm-stopped'
						: (specific ??
							(lastProofReason == null && activationCounters.probeFailures > probeFailuresAtStart
								? 'master-sender-probe-failed'
								: localEgressAdvancedOnly && !senderAdvanced
									? 'master-content-unproven'
									: 'master-sender-unproven')),
			};
		}
		await new Promise((resolve) => setTimeout(resolve, STUDIO_SENDER_PROOF_POLL_MS));
	}
}

/**
 * The one in-flight Master activation. Parallel callers
 * (watchdog, first-PCM, reconcile, gate recovery) for the
 * same handle+epoch JOIN it and await its outcome instead
 * of returning early as if activation had finished. A
 * caller arriving after a cancellation (new epoch) or for
 * a replacement handle serializes behind the cancelled
 * activation, so its late mute/proof-abort can never land
 * after the new activation's unmute.
 */
let activateInFlight: MasterActivationEntry | null = null;
/** At most one pending activation behind the in-flight one,
 * latest request wins. The previous per-caller
 * previous.then(...) chaining let every watchdog tick
 * during a cancelled activation append another link, so
 * the chain (and the reconcile awaiting it) grew without
 * bound while the first activation was still settling. */
let activatePending: {
	handle: StudioBridgeHandle;
	gen: number;
	episode: number | null;
	readonly promise: Promise<void>;
	readonly resolve: () => void;
} | null = null;

function activateStudioVoice(
	started: StudioBridgeHandle,
	gen: number,
	episode: number | null = null,
): Promise<void> {
	if (episode != null && reconcileStale(episode)) {
		countZombieDiscard();
		return Promise.resolve();
	}
	if (handle !== started || gen !== generation || participant == null) {
		return Promise.resolve();
	}
	const epoch = activationEpoch;
	if (activateInFlight != null) {
		if (
			activateInFlight.handle === started &&
			activateInFlight.epoch === epoch &&
			(activateInFlight.episode == null || !reconcileStale(activateInFlight.episode))
		) {
			return activateInFlight.promise;
		}
		if (activatePending != null) {
			reconcileCounters.activationCoalesced += 1;
			activatePending.handle = started;
			activatePending.gen = gen;
			activatePending.episode = episode;
			return activatePending.promise;
		}
		let resolvePending: () => void = () => undefined;
		const promise = new Promise<void>((resolve) => {
			resolvePending = resolve;
		});
		activatePending = {handle: started, gen, episode, promise, resolve: resolvePending};
		return promise;
	}
	// The entry (with its deferred promise) is installed
	// before the activation body runs, so a synchronous
	// re-entrant cancel/join during its first segment sees
	// the real entry and its counter resolution state.
	let resolvePromise: () => void = () => undefined;
	let rejectPromise: (error: unknown) => void = () => undefined;
	const promise = new Promise<void>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	const entry: MasterActivationEntry = {
		handle: started,
		epoch,
		episode,
		promise,
		attemptCounted: false,
		resolution: null,
		outsideAbortCounted: false,
	};
	activateInFlight = entry;
	const settle = (): void => {
		if (activateInFlight === entry) activateInFlight = null;
		const pending = activatePending;
		activatePending = null;
		if (pending != null) {
			void activateStudioVoice(pending.handle, pending.gen, pending.episode).then(
				() => pending.resolve(),
				() => pending.resolve(),
			);
		}
	};
	void activateStudioVoiceOnce(started, gen, epoch, episode, entry).then(
		() => {
			// Backstop: a counted attempt must never settle
			// unresolved (positive inProgress residue), even
			// if a future exit path forgets to resolve it.
			if (entry.attemptCounted && entry.resolution == null) {
				resolveMasterActivationAbort(entry, 'activation-unresolved');
			}
			settle();
			resolvePromise();
		},
		(error: unknown) => {
			resolveMasterActivationFailure(entry, 'master-activation-failed');
			settle();
			rejectPromise(error);
		},
	);
	return promise;
}

/** True when this activation was superseded/cancelled and
 * must neither claim nor publish over the newer state. */
function activationStale(
	started: StudioBridgeHandle,
	gen: number,
	epoch: number,
	episode: number | null = null,
): boolean {
	return (
		handle !== started ||
		gen !== generation ||
		participant == null ||
		epoch !== activationEpoch ||
		(episode != null && reconcileStale(episode))
	);
}

async function activateStudioVoiceOnce(
	started: StudioBridgeHandle,
	gen: number,
	epoch: number,
	episode: number | null,
	entry: MasterActivationEntry,
): Promise<void> {
	if (activationStale(started, gen, epoch, episode)) return;
	const block = masterActivationBlockReason(started, {requirePcmFresh: true});
	if (block != null) {
		masterReady = false;
		unavailableReason = block;
		await applySendActive(started, false, gen, epoch, episode);
		if (activationStale(started, gen, epoch, episode)) {
			resolveMasterActivationAbort(entry, 'activation-superseded');
		} else {
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	if (
		sendActiveFailureHandle === started &&
		isStudioSendActiveRetryBlocked({
			failureCount: sendActiveFailureCount,
			retryAtMs: sendActiveRetryAtMs,
			nowMs: monoNowMs(),
		})
	) {
		// Unmute/proof failed recently: stay in explicit
		// no-send until the backoff passes (watchdog retries),
		// instead of flapping Master on/off every watchdog tick.
		masterReady = false;
		unavailableReason = sendActiveFailureReason;
		await publishSendMode(true, unavailableReason, episode);
		if (activationStale(started, gen, epoch, episode)) {
			resolveMasterActivationAbort(entry, 'activation-superseded');
		}
		return;
	}
	// Explicit no-send BEFORE unmute: from activation start
	// until sender+PCM proof lands, the published state is
	// unavailable/master-activation-proving, never a stale
	// previous reason, inactive/not-connected inside a call,
	// or a Master claim. The claim is asserted only after
	// proof (below); claiming first showed Master as the
	// live send for a track that might never send.
	// Gate >= 1 never publishes the standard mic, so there
	// is no double-send window to protect by claiming early.
	// Call mute/PTT are post-master engine gates, never a
	// publication mute.
	activationCounters.attempts += 1;
	entry.attemptCounted = true;
	masterReady = false;
	unavailableReason = 'master-activation-proving';
	const provingDelivered = await publishSendMode(true, unavailableReason, episode);
	if (activationStale(started, gen, epoch, episode)) {
		resolveMasterActivationAbort(entry, 'activation-superseded');
		return;
	}
	if (!provingDelivered) {
		// The media adapter never observed the explicit
		// no-send state inside the deadline (hung standard-
		// mic publish/unpublish): unmuting Master behind it
		// could double-send or claim over a stale send.
		// Fail closed named, backoff, watchdog retries —
		// the bounded delivery releases this activation
		// instead of stalling it (and the chain) forever.
		// In-attempt: attempts was already counted above and
		// this failure resolves that attempt (unlike claim
		// delivery failure after a proof, which is outside).
		resolveMasterActivationFailure(entry, 'voice-send-listener-timeout');
		sendActiveFailureHandle = started;
		sendActiveFailureCount += 1;
		sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
		sendActiveFailureReason = 'voice-send-listener-timeout';
		masterReady = false;
		unavailableReason = 'voice-send-listener-timeout';
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			void publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	const unmuted = await applySendActive(started, true, gen, epoch, episode);
	if (!unmuted) {
		// Failure already published explicit unavailable,
		// unless this activation was cancelled meanwhile
		// (then the cancelling reason owns the state).
		if (!activationStale(started, gen, epoch, episode)) {
			resolveMasterActivationFailure(entry, unavailableReason);
			await publishSendMode(true, unavailableReason, episode);
		} else {
			resolveMasterActivationAbort(entry, 'activation-superseded');
		}
		return;
	}
	if (activationStale(started, gen, epoch, episode)) {
		// Cancelled/superseded while unmuting: the canceller
		// already disabled the track and published its
		// reason; re-disable defensively, publish nothing.
		resolveMasterActivationAbort(entry, 'activation-superseded');
		void started.setSendActive(false).catch(() => undefined);
		return;
	}
	// Conditions may have changed while the unmute was in
	// flight (a deactivation superseding it in the bridge
	// resolves as success there): re-check, gate ack
	// included, so a superseded activation cannot resurrect
	// Master behind an explicit no-send.
	const postUnmuteBlock = masterActivationBlockReason(started, {requirePcmFresh: true});
	if (postUnmuteBlock != null) {
		resolveMasterActivationAbort(entry, postUnmuteBlock);
		masterReady = false;
		unavailableReason = postUnmuteBlock;
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	// Sender+PCM proof before claiming Master: unmute
	// success is not sending.
	const result = await proveMasterSender(started, gen, epoch, episode);
	if (activationStale(started, gen, epoch, episode)) {
		resolveMasterActivationAbort(entry, 'activation-superseded');
		void started.setSendActive(false).catch(() => undefined);
		return;
	}
	if (result.status === 'aborted') {
		resolveMasterActivationAbort(entry, result.reason);
		masterReady = false;
		unavailableReason = result.reason;
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	if (result.status === 'unproven') {
		resolveMasterActivationFailure(entry, result.reason);
		console.warn('[studio] Master sender proof failed; explicit no-send, will retry', {
			reason: result.reason,
			proof: lastSenderProof,
			activationCounters: getStudioMasterActivationCounters(),
		});
		masterReady = false;
		unavailableReason = result.reason;
		if (result.reason !== 'studio-pcm-stopped') {
			// Backoff latch as for unmute failures
			// (watchdog-driven retry, never permanent).
			// studio-pcm-stopped gets no latch: the watchdog
			// reactivates as soon as PCM frames resume.
			sendActiveFailureHandle = started;
			sendActiveFailureCount += 1;
			sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
			sendActiveFailureReason = result.reason;
		}
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	const finalBlock = masterActivationBlockReason(started, {requirePcmFresh: true});
	if (finalBlock != null) {
		resolveMasterActivationAbort(entry, finalBlock);
		masterReady = false;
		unavailableReason = finalBlock;
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	masterAudibleProven = result.audible;
	// A silent/quiet claim does not erase accumulated
	// gate-open mismatch evidence from churn before the
	// claim; proven audible content does.
	resetMasterGateOpenBaselines();
	if (result.audible) clearMasterGateOpenAccumulation();
	masterReady = true;
	forceBridgeRestartCount = 0;
	unavailableReason = started.voiceSend;
	// Sender proof resolves the attempt; claim delivery
	// failure afterwards is an outside-attempt failure,
	// never proof+in-attempt-failure double counting.
	resolveMasterActivationProof(entry);
	const claimDelivered = await publishSendMode(true, started.voiceSend, episode);
	if (!claimDelivered && !activationStale(started, gen, epoch, episode)) {
		// Sender proof landed but the media adapter never
		// observed the Master claim inside the deadline, so
		// standard-mic removal is unproven: drop the claim
		// to named explicit no-send with backoff instead of
		// claiming Master over a possibly-live second send.
		noteActivationFailure(activationCounters, 'voice-send-listener-timeout', true);
		sendActiveFailureHandle = started;
		sendActiveFailureCount += 1;
		sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
		sendActiveFailureReason = 'voice-send-listener-timeout';
		masterReady = false;
		masterAudibleProven = false;
		unavailableReason = 'voice-send-listener-timeout';
		await applySendActive(started, false, gen, epoch, episode);
		if (!activationStale(started, gen, epoch, episode)) {
			void publishSendMode(true, unavailableReason, episode);
		}
	}
}


/**
 * Gate-open audible re-proof evaluation (watchdog tick and
 * synchronously on gate open). Returns true when it failed
 * Master closed. Mismatch time accumulates across
 * close/open churn in masterGateOpenAccumulatedMs;
 * quiet-but-live (empty-but-valid) ends the current
 * mismatch stretch without adding silence time and keeps
 * the claim, audible proof pending against the baseline.
 */
function evaluateMasterGateOpenProof(started: StudioBridgeHandle): boolean {
	if (!masterReady || masterAudibleProven) return false;
	// Gate-open durations/deadline decide on the monotonic
	// clock; only the worklet-age wall fallback reads Date.
	const nowMs = monoNowMs();
	if (masterGateClosed()) {
		foldMasterGateMismatch(nowMs);
		if (masterGateOpenSinceMs != null) {
			masterGateTotalOpenMs += Math.max(0, nowMs - masterGateOpenSinceMs);
			masterGateOpenSinceMs = null;
		}
		masterGateOpenBaseline = null;
		masterGateClosedBaseline = captureGateOpenBaseline(started);
		return false;
	}
	if (!masterGateAckedOpen()) {
		// Desired open, engine not yet acked open: keep
		// refreshing the closed baseline so measurement
		// starts at acked-open, not desired-open.
		foldMasterGateMismatch(nowMs);
		masterGateOpenBaseline = null;
		masterGateClosedBaseline = captureGateOpenBaseline(started);
		return false;
	}
	if (masterGateOpenSinceMs == null) masterGateOpenSinceMs = nowMs;
	if (masterGateOpenBaseline == null) {
		masterGateOpenBaseline = masterGateClosedBaseline ?? captureGateOpenBaseline(started);
	}
	const baseline = masterGateOpenBaseline;
	const content = typeof started.masterContentCounters === 'function' ? started.masterContentCounters() : null;
	const worklet =
		typeof started.masterWorkletCounters === 'function'
			? started.masterWorkletCounters()
			: lastSenderProofHandle === started
				? (lastSenderProof?.worklet ?? null)
				: null;
	// First fresh worklet report after gate open becomes
	// the drawn baseline (advance must happen after it,
	// never from cumulative pre-open drawing).
	if (
		baseline.workletDrawnFrames == null &&
		worklet != null &&
		studioWorkletReportAgeMs(worklet, Date.now(), nowMs) <= STUDIO_GATE_OPEN_WORKLET_FRESH_MS
	) {
		masterGateOpenBaseline = {
			...baseline,
			workletDrawnFrames: worklet.drawnFrames,
			workletDrawnNonSilentFrames: worklet.drawnNonSilentFrames,
			workletDrawnAudibleFrames: worklet.drawnAudibleFrames ?? null,
			workletRenderedFrames: worklet.renderedFrames,
			workletRenderedAudibleFrames: worklet.renderedAudibleFrames,
		};
	}
	const evaluation = evaluateStudioGateOpenAudibleProof(masterGateOpenBaseline, {
		pcmNonSilentFrames: content?.nonSilentFrames ?? null,
		pcmAudibleFrames: content?.audibleFrames ?? null,
		pcmFrames: content?.frames ?? null,
		worklet,
		nowMs: Date.now(),
		monoNowMs: nowMs,
		destinationTrackMuted:
			typeof started.masterDestinationTrackMuted === 'function'
				? started.masterDestinationTrackMuted()
				: (lastSenderProofHandle === started ? (lastSenderProof?.destinationTrackMuted ?? null) : null),
		contextState: typeof started.contextState === 'function' ? started.contextState() : null,
		contextCurrentTimeSec:
			typeof started.contextCurrentTimeSec === 'function'
				? started.contextCurrentTimeSec()
				: (lastSenderProofHandle === started ? (lastSenderProof?.contextCurrentTimeSec ?? null) : null),
	});
	if (evaluation.reason === 'master-worklet-counters-reset') {
		// Fresh worklet under a claimed Master: re-baseline
		// to the current counters and re-prove from there.
		// Accumulating mismatch against the pre-reset
		// baseline would fail a healthy send closed.
		activationCounters.proofRebaselines += 1;
		masterGateOpenBaseline = captureGateOpenBaseline(started);
		foldMasterGateMismatch(nowMs);
		return false;
	}
	if (evaluation.proven) {
		masterAudibleProven = true;
		gateOpenProofCounters.proofs += 1;
		resetMasterGateOpenBaselines();
		clearMasterGateOpenAccumulation();
		refreshVoiceSendCounters();
		return false;
	}
	if (evaluation.quietAlive) {
		// Quiet-but-live: claim stands, audible proof stays
		// pending against the same baseline, and silence
		// itself adds no mismatch time. Mismatch folded
		// from earlier churn stretches is preserved: a
		// quiet tick does not erase a broken-hop history,
		// it only stops the clock while content is silent.
		foldMasterGateMismatch(nowMs);
		if (evaluation.reason != null) {
			gateOpenProofCounters.lastFailureReason = evaluation.reason;
		}
		if (!masterGateQuietAliveCounted) {
			masterGateQuietAliveCounted = true;
			gateOpenProofCounters.quietAlive += 1;
		}
		refreshVoiceSendCounters();
		return false;
	}
	if (masterGateMismatchSinceMs == null) masterGateMismatchSinceMs = nowMs;
	masterGateLastMismatchReason = evaluation.reason;
	if (
		evaluation.reason != null &&
		masterGateOpenAccumulatedMs + (nowMs - masterGateMismatchSinceMs) >= STUDIO_MASTER_GATE_OPEN_PROOF_MS
	) {
		const reason = evaluation.reason;
		noteActivationFailure(activationCounters, reason, true);
		gateOpenProofCounters.failures += 1;
		gateOpenProofCounters.lastFailureReason = reason;
		sendActiveFailureHandle = started;
		sendActiveFailureCount += 1;
		sendActiveRetryAtMs = nowMs + studioSendActiveRetryDelayMs(sendActiveFailureCount);
		sendActiveFailureReason = reason;
		// The failure consumes the accumulated evidence;
		// the next open re-proves immediately from zero.
		cancelMasterActivation(reason);
		return true;
	}
	return false;
}

/**
 * Note a desired-gate transition synchronously. Closing
 * re-arms audible re-proof (fresh closed baseline,
 * audible proof dropped) while PRESERVING accumulated
 * mismatch time; opening starts re-proof immediately
 * (evaluation for a claimed Master, activation for a
 * latched/unclaimed one) instead of waiting for the next
 * watchdog tick or a backoff expiry. Called from the
 * desired-gate subscription (PTT taps between ticks are
 * seen) and re-noted on the watchdog tick as a backstop.
 */
function noteMasterGateTransition(): void {
	const gateClosedNow = masterGateClosed();
	const nowMs = monoNowMs();
	if (masterGateWasClosed == null) {
		masterGateWasClosed = gateClosedNow;
		// acked-open starts measurement in evaluate; desired alone does not.
		if (gateClosedNow && handle != null && handle !== retiredHandle) {
			masterGateClosedBaseline = captureGateOpenBaseline(handle);
		}
		return;
	}
	if (gateClosedNow === masterGateWasClosed) return;
	masterGateWasClosed = gateClosedNow;
	gateOpenProofCounters.churnTransitions += 1;
	const started = handle != null && handle !== retiredHandle && !orphanedHandles.has(handle) ? handle : null;
	if (gateClosedNow) {
		gateOpenProofCounters.gateCloses += 1;
		foldMasterGateMismatch(nowMs);
		if (masterGateOpenSinceMs != null) {
			masterGateTotalOpenMs += Math.max(0, nowMs - masterGateOpenSinceMs);
			masterGateOpenSinceMs = null;
		}
		masterAudibleProven = false;
		masterGateOpenBaseline = null;
		masterGateQuietAliveCounted = false;
		if (started != null) masterGateClosedBaseline = captureGateOpenBaseline(started);
	} else {
		gateOpenProofCounters.gateOpens += 1;
		// Open-since/baseline start at acked-open in
		// evaluateMasterGateOpenProof, not desired-open.
		masterGateOpenSinceMs = null;
		masterGateOpenBaseline = null;
		masterGateQuietAliveCounted = false;
		if (started != null && participant != null && started.publishMaster) {
			gateOpenProofCounters.reproofAttempts += 1;
			if (
				sendActiveFailureHandle === started &&
				(sendActiveFailureReason === 'master-content-silent' ||
					sendActiveFailureReason === 'master-worklet-not-drawing' ||
					sendActiveFailureReason === 'master-worklet-content-silent')
			) {
				resetSendActiveFailure();
			}
			if (!masterReady) {
				void activateStudioVoice(started, generation);
			} else if (masterActivationBlockReason(started, {requirePcmFresh: true}) == null) {
				evaluateMasterGateOpenProof(started);
			}
		}
	}
	if (participant != null) refreshVoiceSendCounters();
}

/** Handle that already owns a watchdog (one per handle). */
let watchdogHandle: StudioBridgeHandle | null = null;

function watchVoicePcm(started: StudioBridgeHandle): void {
	// One watchdog per handle, owned by the handle — not by
	// the room generation. A reconnect/hot-swap bumps the
	// generation without restarting the bridge; tying the
	// watchdog to the generation killed stall/PCM-cessation
	// detection and reactivation for the rest of the call
	// while Master stayed claimed. It dies only when the
	// handle is replaced/retired or the call ends.
	if (watchdogHandle === started) return;
	watchdogHandle = started;
	// Mid-call watchdog: PCM cessation, gate ack loss or a
	// fixed-input capture failure deactivates Master (claimed
	// or merely proving) and shows explicit no-send; recovery
	// (fresh PCM, error cleared) reactivates it through the
	// same proof. The standard mic is never substituted.
	const watchdog = setInterval(() => {
		if (handle !== started || participant == null || started === retiredHandle || orphanedHandles.has(started)) {
			clearInterval(watchdog);
			if (watchdogHandle === started) watchdogHandle = null;
			return;
		}
		noteMasterGateTransition();
		const block = masterActivationBlockReason(started, {requirePcmFresh: true});
		if (block != null) {
			// Fail closed for a claimed OR proving Master.
			// When neither, the explicit reason already
			// published stands (no repeated mute calls).
			if (masterReady || voiceSendState.mode === 'master' || activateInFlight?.handle === started) {
				cancelMasterActivation(block);
			} else if (unavailableReason !== block) {
				// Named block (rate/jitter unmeasured or invalid)
				// is the published no-send reason, not a stale one.
				unavailableReason = block;
				void publishSendMode(true, block);
			}
			return;
		}
		if (!masterReady && started.publishMaster) {
			void activateStudioVoice(started, generation);
			return;
		}
		// Gate-open audible re-proof (see
		// evaluateMasterGateOpenProof): accumulated across
		// churn, quiet-but-live keeps the claim.
		if (evaluateMasterGateOpenProof(started)) return;
		// External counter evidence stays fresh while claimed
		// (jitter gaps, drawn/underrun frames), without
		// re-delivering an unchanged claim to listeners.
		if (masterReady) refreshVoiceSendCounters();
		// Claimed Master: sender counters must keep increasing.
		// PCM fresh + counters stalled = publication exists but
		// nothing leaves; downgrade to explicit no-send and let
		// the backoff latch retry activation (re-unmute+proof).
		// The stall deadline is evaluated HERE, on the watchdog
		// tick — never inside probe completion — so a hung
		// getStats cannot disable it: counters that stop
		// advancing fail closed at STUDIO_SENDER_STALL_MS
		// whether probes hang, fail, or return frozen values.
		if (masterReady && lastSenderAdvancedMonoMs > 0 && monoNowMs() - lastSenderAdvancedMonoMs > STUDIO_SENDER_STALL_MS) {
			console.warn('[studio] Master sender stalled; explicit no-send, will retry', {
				proof: lastSenderProof,
				activationCounters: getStudioMasterActivationCounters(),
			});
			noteActivationFailure(activationCounters, 'master-sender-stalled', true);
			sendActiveFailureHandle = started;
			sendActiveFailureCount += 1;
			sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
			sendActiveFailureReason = 'master-sender-stalled';
			cancelMasterActivation('master-sender-stalled');
			return;
		}
		if (masterReady && !senderProbeInFlight) {
			senderProbeInFlight = true;
			const probeGeneration = ++senderProbeGeneration;
			void probeSenderBounded(() => started.probeMasterSender(), STUDIO_SENDER_PROBE_TIMEOUT_MS, activationCounters)
				.then((proof) => {
					if (
						proof == null ||
						probeGeneration !== senderProbeGeneration ||
						handle !== started ||
						participant == null ||
						!masterReady
					) {
						return;
					}
					const previous = lastSenderProofHandle === started ? lastSenderProof : null;
					lastSenderProof = proof;
					lastSenderProofHandle = started;
					// Abnormal sender (muted/ended/disabled/
					// context lost or wrong-rate/stats dead)
					// fails closed on this probe, not after
					// the stall deadline.
					const abnormal = studioSenderAbnormalReason(proof, {
						expectActive: true,
						prefix: 'master',
					});
					const contentInvalid =
						previous?.content != null &&
						proof.content != null &&
						proof.content.nonFiniteSamples > previous.content.nonFiniteSamples
							? 'studio-pcm-content-invalid'
							: null;
					const failReason = abnormal ?? contentInvalid;
					if (failReason != null) {
						console.warn('[studio] Master sender abnormal; explicit no-send, will retry', {
							reason: failReason,
							proof,
							activationCounters: getStudioMasterActivationCounters(),
						});
						noteActivationFailure(activationCounters, failReason, true);
						sendActiveFailureHandle = started;
						sendActiveFailureCount += 1;
						sendActiveRetryAtMs = monoNowMs() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
						sendActiveFailureReason = failReason;
						cancelMasterActivation(failReason);
						return;
					}
					// Liveness after the audible claim: quiet is
					// valid, drawn/rendered/rate/counters must move.
					const evaluation = evaluateStudioSenderProof(previous, proof, {allowJitterInvalid: true});
					if (evaluation.advanced) {
						lastSenderAdvancedMonoMs = monoNowMs();
						if (!masterGateClosed() && studioSenderProofAudible(previous, proof)) {
							masterAudibleProven = true;
						}
					} else if (evaluation.rebaseline === true) {
						// Counter reset / stale stats epoch under a
						// claimed Master: lastSenderProof already
						// rolled to the new epoch above; grant one
						// stall window to re-prove advance from it.
						// A dead replacement still fails closed at
						// the stall deadline, never claimed forever.
						activationCounters.proofRebaselines += 1;
						lastSenderAdvancedMonoMs = monoNowMs();
					}
					// Frozen counters need no action here: the
					// watchdog tick owns the stall deadline.
				})
				.finally(() => {
					if (probeGeneration === senderProbeGeneration) {
						senderProbeInFlight = false;
					}
				});
		}
	}, 250);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (
			handle === started &&
			participant != null &&
			started !== retiredHandle &&
			!masterReady &&
			activateInFlight?.handle !== started &&
			unavailableReason !== sendActiveFailureReason
		) {
			unavailableReason = 'studio-pcm-timeout';
			void publishSendMode(true, unavailableReason);
		}
	}, STUDIO_MASTER_PCM_FRESH_MS);
	void started.firstMasterPcm.then((arrived) => {
		clearTimeout(timer);
		if (!arrived) return;
		if (handle !== started || participant == null || started === retiredHandle || orphanedHandles.has(started)) return;
		if (timedOut) {
			console.info('[studio] studio PCM arrived after unavailable; switching voice send');
		}
		void activateStudioVoice(started, generation);
	});
}

/** Restart identity of a bridge shape (exported for tests).
 * Only publish-options shape (bitrate/preset) restarts the
 * bridge. Proof/intent flips — Master routing, share
 * designation/output identity, screen-share suppression —
 * are applied per track by updateSettings: restarting the
 * whole bridge for a flip dropped the claimed Master (and
 * the share) for a stop/start/re-proof gap, which is the
 * proof-flip Master-drop defect. */
export function studioBridgeKey(settings: StudioBridgeSettings): string {
	try {
		return JSON.stringify({
			audioBitrateKbps: settings.audioBitrateKbps ?? null,
			musicPreset: settings.musicPreset ?? null,
			channelBitrateCapBps: settings.channelBitrateCapBps ?? null,
		});
	} catch {
		return '';
	}
}

function bridgeKey(state: StudioBridgeState): string {
	return studioBridgeKey(withChannelCap(state.settings));
}

/** Schedule one retry of the latest desired state (start or stop
 * failure) with backoff; a newer state/disconnect supersedes it. */
function scheduleRetry(gen: number): void {
	// Retries never exhaust: the delay caps at 15 s, but a
	// hung stop/start must keep retrying (counted) instead
	// of abandoning a retired handle that blocks every
	// replacement bridge until the next state push. A
	// disconnect cleanup (participant null, latestState
	// null) is still a live retry target; only a newer
	// generation supersedes it.
	clearStartRetry();
	const delay = studioBridgeRetryDelayMs(startRetryAttempts);
	startRetryAttempts += 1;
	startRetryTimer = setTimeout(() => {
		startRetryTimer = null;
		if (gen !== generation) return;
		if (participant == null && latestState != null) return;
		void reconcile(latestState);
	}, delay);
}

/** Reconcile episode: bumped per reconcile start and at
 * deadline abandonment. A reconcile abandoned at the
 * overall deadline keeps running in the background, but
 * every publish/start/stop/activation decision it makes
 * afterwards is stale and discarded (counted as
 * zombieDiscards); the latest-state reconcile owns the
 * send, the handle, the claim and the counters. */
let reconcileEpisode = 0;
let inputVolumeMigrationDone = false;

function reconcileStale(episode: number): boolean {
	return episode !== reconcileEpisode;
}

/** True (counted) when this episode is a deadline zombie
 * and its pending mutation must be discarded. */
function discardZombie(episode: number): boolean {
	if (!reconcileStale(episode)) return false;
	countZombieDiscard();
	return true;
}

/**
 * Single-flight bounded stop per handle, shared by the
 * current-handle stop and orphan stop retries: concurrent
 * callers (zombie + drain, reconcile + orphan timer) join
 * one stop() instead of issuing duplicates. Failures are
 * counted once per actual attempt.
 */
const stopInFlight = new Map<StudioBridgeHandle, Promise<boolean>>();

function stopHandleOnce(target: StudioBridgeHandle): Promise<boolean> {
	const existing = stopInFlight.get(target);
	if (existing != null) return existing;
	let promise: Promise<boolean> = Promise.resolve(false);
	promise = (async (): Promise<boolean> => {
		try {
			await withStudioBridgeTimeout(target.stop(), STUDIO_BRIDGE_STOP_TIMEOUT_MS, 'stop');
			return true;
		} catch (error) {
			reconcileCounters.stopFailures += 1;
			console.warn('[studio] PCM bridge stop failed; handle stays registered, will retry', error);
			return false;
		} finally {
			if (stopInFlight.get(target) === promise) stopInFlight.delete(target);
		}
	})();
	stopInFlight.set(target, promise);
	return promise;
}

/**
 * Orphaned handles: superseded/late starts that are not
 * the current handle but may still hold published tracks.
 * Their stop retries are single-flight, backoff-bounded
 * (1s/2s/4s/8s/15s cap, timer-driven even without a next
 * reconcile), and counted. While any orphan remains,
 * Master/share activation is blocked (bridge-stop-failed)
 * so a replacement never double-publishes beside it; when
 * the last orphan stops, the latest state re-reconciles.
 */
/** An orphan may block a replacement at most this long once
 * it provably cannot sound. */
export const STUDIO_ORPHAN_BIND_DEADLINE_MS = 10_000;
/** Pure orphan-release verdict, exported for tests. */
export function shouldStudioReleaseOrphan(input: {
	readonly ageMs: number;
	readonly rejoin: boolean;
	readonly evidence: {
		readonly stopped: boolean;
		readonly subscribed: boolean;
		readonly tracksSilent: boolean;
		readonly contextsClosed?: boolean;
		readonly publicationsEndedOrAbsent?: boolean;
		readonly feedsClosed?: boolean;
	} | null;
}): boolean {
	if (input.evidence == null) return false;
	// Structural silence only: stopped+unsubscribed+disabled
	// tracks is true at stop START (unpublish hung, contexts
	// open, old publication live). Require closed contexts,
	// closed feeds, and every publication ended/absent --
	// reachable via cleanup's forced track end after two
	// failed unpublishes, so the deadline still resolves.
	if (
		!input.evidence.stopped ||
		input.evidence.subscribed ||
		!input.evidence.tracksSilent ||
		input.evidence.contextsClosed !== true ||
		input.evidence.publicationsEndedOrAbsent !== true ||
		input.evidence.feedsClosed !== true
	) {
		return false;
	}
	return input.rejoin || input.ageMs >= STUDIO_ORPHAN_BIND_DEADLINE_MS;
}
function orphanStopEvidence(orphan: StudioBridgeHandle) {
	try {
		return typeof orphan.stopEvidence === 'function' ? orphan.stopEvidence() : null;
	} catch {
		return null;
	}
}
/** Release silent orphans (deadline, or all of them on
 * rejoin to a new participant). Returns how many went. */
function releaseSilentOrphans(rejoin: boolean): number {
	let released = 0;
	for (const orphan of [...orphanedHandles]) {
		const state = orphanStopState.get(orphan);
		const ageMs = state == null ? 0 : monoNowMs() - state.registeredAtMs;
		const evidence = orphanStopEvidence(orphan);
		if (!shouldStudioReleaseOrphan({ageMs, rejoin, evidence})) {
			continue;
		}
		reconcileCounters.lastOrphanRelease = {
			reason: rejoin ? 'rejoin' : 'deadline',
			ageMs,
			stopAttempts: state?.attempts ?? 0,
			stopped: evidence?.stopped === true,
			subscribed: evidence?.subscribed === true,
			tracksSilent: evidence?.tracksSilent === true,
			contextsClosed: evidence?.contextsClosed ?? null,
			publicationsEndedOrAbsent: evidence?.publicationsEndedOrAbsent ?? null,
			feedsClosed: evidence?.feedsClosed ?? null,
		};
		orphanedHandles.delete(orphan);
		orphanStopState.delete(orphan);
		if (retiredHandle === orphan) retiredHandle = null;
		released += 1;
		if (rejoin) reconcileCounters.orphanRejoinClears += 1;
		else reconcileCounters.orphanDeadlineReleases += 1;
	}
	if (released > 0) {
		console.warn(`[studio] released ${released} silent orphan bridge(s) (${rejoin ? 'rejoin' : 'bind deadline'})`);
		scheduleOrphanStopTimer();
		if (!rejoin && orphanedHandles.size === 0 && participant != null && latestState != null) {
			void reconcile(latestState);
		}
	}
	return released;
}
const orphanStopState = new Map<
	StudioBridgeHandle,
	{attempts: number; nextAttemptAtMs: number; registeredAtMs: number}
>();
let orphanStopTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleOrphanStopTimer(): void {
	if (orphanStopTimer != null) clearTimeout(orphanStopTimer);
	orphanStopTimer = null;
	if (orphanedHandles.size === 0) return;
	const nowMs = monoNowMs();
	let earliest = Number.POSITIVE_INFINITY;
	for (const orphan of orphanedHandles) {
		const state = orphanStopState.get(orphan);
		if (state != null) {
			// Wake at the bind deadline too, not only at the
			// (15 s-capped) stop backoff.
			earliest = Math.min(earliest, state.registeredAtMs + STUDIO_ORPHAN_BIND_DEADLINE_MS);
			if (!stopInFlight.has(orphan)) earliest = Math.min(earliest, state.nextAttemptAtMs);
		}
	}
	if (!Number.isFinite(earliest)) return;
	orphanStopTimer = setTimeout(
		() => {
			orphanStopTimer = null;
			stopOrphanedHandles();
		},
		Math.max(0, earliest - nowMs),
	);
	(orphanStopTimer as {unref?: () => void}).unref?.();
}

function registerOrphanedHandle(orphan: StudioBridgeHandle): void {
	if (orphan === handle) return; // owned by the current-handle path
	if (!orphanedHandles.has(orphan)) {
		orphanedHandles.add(orphan);
		orphanStopState.set(orphan, {attempts: 0, nextAttemptAtMs: 0, registeredAtMs: monoNowMs()});
		reconcileCounters.orphanRegistrations += 1;
		if (participant != null) refreshVoiceSendCounters();
	}
	stopOrphanedHandles();
}

function stopOrphanedHandles(): void {
	releaseSilentOrphans(false);
	const nowMs = monoNowMs();
	for (const orphan of [...orphanedHandles]) {
		if (orphan === handle) {
			// Became the current handle: its stop is owned
			// by stopCurrentHandle, not the orphan retry.
			orphanedHandles.delete(orphan);
			orphanStopState.delete(orphan);
			continue;
		}
		if (stopInFlight.has(orphan)) continue;
		const state = orphanStopState.get(orphan) ?? {attempts: 0, nextAttemptAtMs: 0, registeredAtMs: monoNowMs()};
		orphanStopState.set(orphan, state);
		if (nowMs < state.nextAttemptAtMs) continue;
		state.attempts += 1;
		reconcileCounters.orphanStopAttempts += 1;
		void stopHandleOnce(orphan).then((stopped) => {
			if (stopped) {
				reconcileCounters.orphanStopSuccesses += 1;
				if (participant != null) refreshVoiceSendCounters();
				orphanedHandles.delete(orphan);
				orphanStopState.delete(orphan);
				if (retiredHandle === orphan) retiredHandle = null;
				scheduleOrphanStopTimer();
				// Last orphan gone: the blocked latest state
				// (start/claim/share) can proceed now.
				if (orphanedHandles.size === 0 && participant != null && latestState != null) {
					void reconcile(latestState);
				}
			} else {
				reconcileCounters.orphanStopFailures += 1;
				if (participant != null) refreshVoiceSendCounters();
				state.nextAttemptAtMs = monoNowMs() + studioBridgeRetryDelayMs(state.attempts - 1);
				scheduleOrphanStopTimer();
			}
		});
	}
	scheduleOrphanStopTimer();
}

/**
 * Stop the current handle. Returns false when stop failed: the
 * handle stays registered (its tracks may still be published) and
 * the caller must not start a replacement — that would double
 * publish Master/share. A retry is scheduled instead. A
 * deadline-zombie episode never stops the (possibly
 * replacement) current handle.
 */
async function stopCurrentHandle(gen: number, episode: number | null = null): Promise<boolean> {
	if (episode != null && discardZombie(episode)) return false;
	if (handle == null) return true;
	const current = handle;
	// Retire before stopping: a proving/claimed Master on
	// this handle is cancelled now, and if the stop fails
	// the handle stays registered only so its stop can be
	// retried — the watchdog must never reactivate the old
	// shape/participant behind the explicit no-send.
	retiredHandle = current;
	activationEpoch += 1;
	masterReady = false;
	const stopped = await stopHandleOnce(current);
	if (!stopped) {
		if (handle !== current) {
			// A replacement owns `handle` now: this handle
			// becomes an orphan with bounded stop retries,
			// never a resurrected current handle.
			registerOrphanedHandle(current);
		} else if (episode == null || !reconcileStale(episode)) {
			scheduleRetry(gen);
		}
		return false;
	}
	if (handle === current) {
		handle = null;
		handleKey = null;
		handleParticipant = null;
		// The stopped handle's unpublished evidence dies
		// with it; a replacement starts from zero.
		if (unpublishedTickState.handle === current) {
			unpublishedTickState = {handle: null, ticks: 0};
		}
	}
	if (retiredHandle === current) retiredHandle = null;
	return true;
}

async function reconcileNow(episode: number): Promise<void> {
	if (discardZombie(episode)) return;
	const state = latestState;
	const gen = generation;
	stopOrphanedHandles();
	if (VOICE_SEND_GATE >= 1 && participant != null && state != null) {
		// One-time legacy input-volume fold and standard-device
		// verification land before Master can publish, so the
		// first audible frame already uses the unified state
		// and the selected device.
		if (!inputVolumeMigrationDone) {
			// One-time fold: re-running it on every state push
			// only added滞留 to the chain. A timeout leaves it
			// undone for the next reconcile.
			await withStudioBridgeTimeout(
				ensureFixedTrackInputVolumeMigrated(),
				STUDIO_BRIDGE_VERIFY_TIMEOUT_MS,
				'input-volume-migration',
			).then(
				() => {
					// A zombie landing late must not mark the
					// one-time fold done for the drain.
					if (!reconcileStale(episode)) inputVolumeMigrationDone = true;
					else countZombieDiscard();
				},
				() => null,
			);
		}
		await withStudioBridgeTimeout(verifyStandardMicSync(), STUDIO_BRIDGE_VERIFY_TIMEOUT_MS, 'mic-sync-verify').catch(
			() => getStandardMicSyncState(),
		);
		if (gen !== generation || discardZombie(episode)) return;
	}
	const voiceWanted = participant != null;
	let wanted = bridgeWanted(state);
	if (wanted || !voiceWanted) {
		activityDesyncSinceMs = 0;
		if (!voiceWanted) activityDesyncBridgeActive = false;
	} else if (state != null && VOICE_SEND_GATE >= 1) {
		// H-3/H-4 finite resolution: this window holds a real
		// joined participant, so main activity disagreeing
		// past the deadline is a desync, not a reason to have
		// no PCM consumer / no muted Master for the whole
		// call. An explicit refusal/standby is different:
		// another window owns the send, so never override it.
		if (activityDesyncSinceMs === 0) activityDesyncSinceMs = monoNowMs();
		if (
			monoNowMs() - activityDesyncSinceMs >= STUDIO_ACTIVITY_DESYNC_BRIDGE_MS &&
			lastClaimVerdict !== 'refused' &&
			lastClaimVerdict !== 'standby'
		) {
			if (!activityDesyncBridgeActive) {
				activityDesyncBridgeActive = true;
				hopCounters.activityDesyncBridgeStarts += 1;
				hopCounters.activityReelectionRequests += 1;
				console.warn('[studio] participant joined but main activity desynced past deadline; starting bridge from local truth, re-election requested');
				reportCallActivity(true, true, true);
			}
			wanted = true;
		}
	}
	if (voiceWanted && state != null && !wanted) hopCounters.bridgeWantedFalse += 1;
	const wantBridge = voiceWanted && wanted;
	if (!wantBridge || state == null || participant == null) {
		if (discardZombie(episode)) return;
		clearStartRetry();
		startRetryAttempts = 0;
		if (!(await stopCurrentHandle(gen, episode))) {
			// A share track may still be live; keep retrying its
			// stop. The Gate 0 standard send is unaffected.
			if (voiceWanted && !discardZombie(episode)) {
				unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-stop-failed';
				await publishSendMode(true, unavailableReason, episode);
			}
			return;
		}
		if (discardZombie(episode)) return;
		masterReady = false;
		unavailableReason =
			voiceWanted && (lastClaimVerdict === 'refused' || lastClaimVerdict === 'standby')
				? 'activity-claim-refused'
				: studioBridgeNotWantedReason(voiceWanted);
		await publishSendMode(voiceWanted, unavailableReason, episode);
		return;
	}
	// Orphan gate: a superseded/late handle is still
	// stopping beside the desired bridge. Starting or
	// claiming beside it could double-publish, so this is
	// explicit bridge-stop-failed no-send with bounded
	// orphan stop retries; the orphan owner re-reconciles
	// the latest state when the last orphan stops.
	if (orphanedHandles.size > 0) {
		if (masterReady || voiceSendState.mode === 'master' || activateInFlight != null) {
			cancelMasterActivation('bridge-stop-failed');
		} else {
			masterReady = false;
			unavailableReason = 'bridge-stop-failed';
			await publishSendMode(true, unavailableReason, episode);
		}
		if (shareActive || shareActivateInFlight) {
			resolveShareActivationAbort('bridge-stop-failed');
			deactivateShareDirect('bridge-stop-failed');
		}
		scheduleRetry(gen);
		return;
	}
	// Sync-unresolved is a Master block reason, not a routing
	// rewrite: rewriting masterRouted flipped the bridge key
	// and restarted/dropped Master on every sync flip. The
	// track stays published muted; activation is blocked.
	const effectiveSettings: StudioBridgeSettings = withChannelCap(state.settings);
	const key = bridgeKey({...state, settings: effectiveSettings});
	// Forced-restart escalation: consume the flag here so the
	// same-key handle is stopped and a fresh bridge started
	// below, instead of the same-handle branch replaying
	// deduped updateSettings/activation against a wedged
	// bridge/context/track forever.
	const forceRestart = forceBridgeRestartPending && handle != null;
	if (forceRestart) forceBridgeRestartPending = false;
	if (
		!forceRestart &&
		handle != null &&
		handle !== retiredHandle &&
		handleKey === key &&
		handleParticipant === participant
	) {
		const current = handle;
		if (discardZombie(episode)) return;
		clearStartRetry();
		startRetryAttempts = 0;
		// Apply proof/intent flips per track first, even while
		// Master is blocked: share suppression/designation and
		// Master routing must take effect without a bridge
		// restart and without dropping the other send. A flip
		// failure is explicit share no-send + retry; it never
		// drops a claimed Master.
		if (typeof current.updateSettings === 'function') {
			try {
				await withStudioBridgeTimeout(
					current.updateSettings(effectiveSettings),
					STUDIO_BRIDGE_UPDATE_SETTINGS_TIMEOUT_MS,
					'update-settings',
				);
			} catch (error) {
				if (discardZombie(episode)) return;
				console.warn('[studio] bridge settings flip failed; share explicit no-send, retrying', error);
				resolveShareActivationFailure('bridge-update-failed');
				deactivateShareDirect('bridge-update-failed');
				scheduleRetry(gen);
			}
			if (gen !== generation || participant == null || handle !== current || discardZombie(episode)) return;
		}
		if (discardZombie(episode)) return;
		publishShareDirectProof(monoNowMs());
		if (VOICE_SEND_GATE <= 0) {
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		// Re-ensure the watchdog: a reconnect generation bump
		// must not leave this handle unsupervised.
		watchVoicePcm(current);
		if (gateAckFailed()) {
			masterReady = false;
			unavailableReason = 'gate-ack-failed';
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (state.settings.fixedInputError != null) {
			masterReady = false;
			unavailableReason = 'fixed-input-capture-failed';
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (getStandardMicSyncState().unresolved) {
			masterReady = false;
			unavailableReason = 'standard-mic-unresolved';
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (!current.publishMaster) {
			masterReady = false;
			unavailableReason = 'master-not-routed';
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (
			masterReady &&
			(current.lastMasterPcmMonoMs() <= 0 || monoNowMs() - current.lastMasterPcmMonoMs() > STUDIO_MASTER_PCM_FRESH_MS)
		) {
			// Claimed but PCM stopped: do not re-unmute a dead
			// feed on a state push; fail closed now instead of
			// waiting for the watchdog tick.
			cancelMasterActivation('studio-pcm-stopped');
		} else if (masterReady) {
			await applySendActive(current, true, gen, activationEpoch, episode);
		} else if (
			monoNowMs() - current.lastMasterPcmMonoMs() <= STUDIO_MASTER_PCM_FRESH_MS &&
			current.lastMasterPcmMonoMs() > 0
		) {
			await activateStudioVoice(current, gen, episode);
		} else {
			// Explicit named no-send, never a stale reason:
			// PCM arrived before and stopped, or none yet.
			unavailableReason = current.lastMasterPcmMonoMs() > 0 ? 'studio-pcm-stopped' : 'master-activation-proving';
			await applySendActive(current, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
		}
		return;
	}
	// The new publication may only claim Master through its
	// own activation proof.
	if (handle != null) {
		if (discardZombie(episode)) return;
		// Settings or participant changed: restart with the new
		// shape, but only after the old tracks are really gone.
		// Nothing is claimed while restarting: the Master claim
		// (or proving state) is dropped up front instead of
		// spanning the stop/start/proof gap, whatever the
		// previous state was.
		activationEpoch += 1;
		masterReady = false;
		unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : (stateBlockReason(state) ?? 'bridge-restarting');
		await publishSendMode(true, unavailableReason, episode);
		if (discardZombie(episode)) return;
		if (!(await stopCurrentHandle(gen, episode))) {
			// A hung/failed stop is explicit unavailable no-send
			// (retry scheduled), never silent muted rejoin.
			if (discardZombie(episode)) return;
			masterReady = false;
			unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-stop-failed';
			if (handle != null) await applySendActive(handle, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (discardZombie(episode)) return;
	}
	const target = participant;
	if (discardZombie(episode)) return;
	if (handle != null) {
		// A newer episode already owns a handle: this
		// episode must not start a second bridge beside it.
		countZombieDiscard();
		return;
	}
	if (VOICE_SEND_GATE >= 1) {
		masterReady = false;
		unavailableReason =
			stateBlockReason(state) ??
			(effectiveSettings.masterRouted === false ? 'master-not-routed' : 'master-activation-proving');
		await publishSendMode(true, unavailableReason, episode);
		if (gen !== generation || participant !== target || discardZombie(episode)) return;
		if (handle != null) {
			countZombieDiscard();
			return;
		}
	}
	// Exactly-once start terminal: bridgeStarts =
	// bridgeStartSuccesses + bridgeStartFailures
	// (+ in-flight). A superseded start still resolves
	// (success -> orphan, failure/timeout -> failure);
	// a post-start throw never recounts a started bridge
	// as a start failure.
	let bridgeStartResolved = false;
	try {
		hopCounters.bridgeStarts += 1;
		const started = await withStudioBridgeTimeout(
			startStudioPcmBridge(target, effectiveSettings),
			STUDIO_BRIDGE_START_TIMEOUT_MS,
			'start',
			// A start that resolves after the timeout must not
			// leak a published Master/share track: register
			// it as an orphan for single-flight, backoff-
			// bounded stop retries (a fire-and-forget stop
			// whose failure was swallowed leaked it live).
			(late) => registerOrphanedHandle(late),
		);
		bridgeStartResolved = true;
		hopCounters.bridgeStartSuccesses += 1;
		const stillWanted =
			gen === generation &&
			!reconcileStale(episode) &&
			participant === target &&
			handle == null &&
			orphanedHandles.size === 0 &&
			effectiveBridgeWanted(latestState) &&
			latestState != null &&
			bridgeKey(latestState) === key;
		if (!stillWanted) {
			// A newer desired state (or the deadline drain)
			// superseded this start while it was in flight.
			// The started handle is an orphan: bounded stop
			// retries own it, it is never assigned as the
			// current handle (zombie resurrection), never
			// overwrites a replacement, and this episode
			// publishes/schedules nothing further — the
			// drain/latest state owns recovery, and the
			// orphan gate blocks any replacement claim
			// until its stop lands.
			if (reconcileStale(episode)) countZombieDiscard();
			registerOrphanedHandle(started);
			return;
		}
		handle = started;
		handleKey = key;
		handleParticipant = target;
		// Fresh handle, fresh escalation evidence: never
		// inherit the predecessor's unpublished ticks.
		unpublishedTickState = {handle: started, ticks: 0};
		clearStartRetry();
		startRetryAttempts = 0;
		// Flips that arrived while starting apply per track;
		// the watchdog supervises from the start even when
		// Master is initially unrouted/blocked, so a later
		// flip-on activates through proof without a restart.
		if (latestState != null && typeof started.updateSettings === 'function') {
			await withStudioBridgeTimeout(
				started.updateSettings(withChannelCap(latestState.settings)),
				STUDIO_BRIDGE_SEND_ACTIVE_TIMEOUT_MS,
				'update-settings',
			).catch((error: unknown) => {
				if (reconcileStale(episode)) {
					countZombieDiscard();
					return;
				}
				console.warn('[studio] bridge settings flip after start failed', error);
				resolveShareActivationFailure('bridge-update-failed');
				scheduleRetry(gen);
			});
		}
		// Deadline may have abandoned this episode while
		// updateSettings ran: the handle assignment above
		// was current when made (the drain adopts or stops
		// it), but watchdog/share/activation/publish
		// decisions from here are the drain's, not ours.
		if (discardZombie(episode)) return;
		if (handle !== started) return;
		if (VOICE_SEND_GATE >= 1) watchVoicePcm(started);
		publishShareDirectProof(monoNowMs());
		if (discardZombie(episode)) return;
		if (VOICE_SEND_GATE <= 0) {
			// Share-only bridge: Master is not published and the
			// standard foundation send remains the only voice send.
			masterReady = false;
			unavailableReason = 'gate0-standard-send';
			await applySendActive(started, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		// Restart while Master was already the send: the new
		// publication claims Master only through the same
		// activation as a first start (PCM fresh + unmute +
		// sender-counter proof). Unmute success alone on a
		// fresh publication never re-claims Master. A fixed-
		// input failure or unresolved sync is checked before
		// any unmute, never claimed then torn down.
		masterReady = false;
		if (!started.publishMaster) {
			// Nothing reaches Master: explicit unavailable no-send
			// until routing is fixed. An audio-share track may
			// still be publishing.
			masterReady = false;
			unavailableReason = getStandardMicSyncState().unresolved ? 'standard-mic-unresolved' : 'master-not-routed';
			await publishSendMode(true, unavailableReason, episode);
			return;
		}
		if (state.settings.fixedInputError != null) {
			masterReady = false;
			unavailableReason = 'fixed-input-capture-failed';
			await applySendActive(started, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
		} else if (getStandardMicSyncState().unresolved) {
			masterReady = false;
			unavailableReason = 'standard-mic-unresolved';
			await applySendActive(started, false, gen, activationEpoch, episode);
			await publishSendMode(true, unavailableReason, episode);
		} else {
			// Watchdog supervises the proving window too.
			watchVoicePcm(started);
			if (monoNowMs() - started.lastMasterPcmMonoMs() <= STUDIO_MASTER_PCM_FRESH_MS && started.lastMasterPcmMonoMs() > 0) {
				// PCM already flowing into the new bridge:
				// activate now (unmute + sender/PCM proof
				// inside), first start or restart alike.
				await activateStudioVoice(started, gen, episode);
			} else {
				// First-PCM/watchdog activates when PCM lands;
				// until proof the state is explicit no-send.
				unavailableReason = 'master-activation-proving';
				await publishSendMode(true, unavailableReason, episode);
			}
		}
	} catch (error) {
		// Contained: studio bridge failure must not break the
		// call. Gate 0 keeps the standard send; from Gate 1 it
		// is explicit unavailable. The start is retried with
		// backoff while still wanted (for direct share / Master).
		if (!bridgeStartResolved) hopCounters.bridgeStartFailures += 1;
		if (gen !== generation || participant !== target || discardZombie(episode)) return;
		console.warn('[studio] PCM bridge start failed', error);
		masterReady = false;
		unavailableReason =
			VOICE_SEND_GATE <= 0
				? 'gate0-standard-send'
				: error instanceof Error && error.message.includes('sampleRate mismatch')
					? 'master-context-sample-rate-mismatch'
					: error instanceof Error && error.message.includes('AudioContext not running')
						? 'master-context-not-running'
						: 'bridge-start-failed';
		await publishSendMode(true, unavailableReason, episode);
		scheduleRetry(gen);
	}
}

/** Material key of bridge state: counters/ages/seq churn
 * excluded. Counter-only pushes drove reconcile into the
 * thousands (main load <-> reconcile storm loop); only
 * material changes reconcile. Exported for tests. */
export function studioBridgeStateMaterialKey(state: StudioBridgeState | null): string {
	if (state == null) return 'null';
	return JSON.stringify(state, (key, value) =>
		/(counters|Counters|AgeMs|AtMs|Events|Evaluations|ReportSeq|proofAgeMs|suppressedPeakDb|suppressedEpisodePeakDb|lastEngineAckAtMs)$/.test(key)
			? undefined
			: value,
	);
}

let lastReconcileMaterialKey: string | null = null;
let lastCompletedReconcileMaterialKey: string | null = null;
let identicalReconcilePushStreak = 0;

function reconcile(state: StudioBridgeState | null): Promise<void> {
	latestState = state;
	// Owner latch snapshot rides bridge state: a reloaded
	// renderer or an owner-side respawn recovery updates the
	// mirror before any activation decision below.
	if (state?.settings.gateAck != null) {
		applyStudioVoiceGateAckSnapshot(state.settings.gateAck);
	}
	// Fail closed synchronously on a state push: the
	// serialized chain below may be queued behind
	// migration/verification/start/stop timeouts, and a
	// claimed or proving Master must not keep sending
	// gated/stale audio until the chain reaches it.
	if (participant != null && state != null) {
		const block = stateBlockReason(state);
		if (block != null && (masterReady || voiceSendState.mode === 'master' || activateInFlight != null)) {
			cancelMasterActivation(block);
		}
		// Routing/suppression flips fail closed synchronously
		// too: the per-track unpublish happens on the chain,
		// but a claimed Master/share must not keep sending
		// behind a flip that already landed.
		if (
			state.settings.masterRouted === false &&
			(masterReady || voiceSendState.mode === 'master' || activateInFlight != null)
		) {
			cancelMasterActivation('master-not-routed');
		}
		if (state.settings.screenShareAudioDirect === true && (shareActive || shareActivateInFlight)) {
			resolveShareActivationAbort('screen-share-direct-priority');
			deactivateShareDirect('screen-share-direct-priority');
		}
	}
	reconcileCounters.requested += 1;
	const materialKey = studioBridgeStateMaterialKey(state);
	if (
		materialKey === lastCompletedReconcileMaterialKey &&
		identicalReconcilePushStreak < 50 &&
		masterReady &&
		!reconcileRunning &&
		!forceBridgeRestartPending &&
		(handle != null || !bridgeWanted(state))
	) {
		identicalReconcilePushStreak += 1;
		reconcileCounters.materialSkipped += 1;
		return Promise.resolve();
	}
	lastReconcileMaterialKey = materialKey;
	if (reconcileRunning) {
		// Coalesce: one pending reconcile against the
		// latest state replaces any earlier pending one.
		// Callers resolve when the drain reaches the
		// latest state, never behind an unbounded queue
		// of stale full reconciles.
		if (reconcilePending) reconcileCounters.coalesced += 1;
		if (!reconcilePending) reconcilePendingSinceMs = monoNowMs();
		reconcilePending = true;
		// One shared waiter promise for the pending
		// episode: churn cannot accumulate callbacks.
		if (reconcilePendingPromise == null) {
			reconcilePendingPromise = new Promise<void>((resolve) => {
				reconcilePendingResolve = resolve;
			});
		}
		return reconcilePendingPromise;
	}
	reconcileRunning = true;
	// The first caller gets its own waiter, released when
	// the episode covering its state completes or hits the
	// deadline — never held through later churn drains.
	let firstWaiterResolve: (() => void) | null = null;
	const firstWaiter = new Promise<void>((resolve) => {
		firstWaiterResolve = resolve;
	});
	void (async () => {
		try {
			let iterationWaiterResolve: (() => void) | null = firstWaiterResolve;
			for (;;) {
				reconcilePending = false;
				reconcilePendingSinceMs = 0;
				reconcileCounters.started += 1;
				const episode = ++reconcileEpisode;
				const startedAtMs = monoNowMs();
				reconcileRunningSinceMs = startedAtMs;
				let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
				let deadlineFired = false;
				let outcome: 'completed' | 'deadline' | {failed: unknown};
				try {
					outcome = await Promise.race([
						reconcileNow(episode).then(
							() => {
								if (deadlineFired) {
									// Zombie late settle: counted,
									// never completed, never applied.
									reconcileCounters.zombieLateSettles += 1;
									if (participant != null) refreshVoiceSendCounters();
								}
								return 'completed' as const;
							},
							(error: unknown) => {
								if (deadlineFired) reconcileCounters.zombieLateSettles += 1;
									if (participant != null) refreshVoiceSendCounters();
								return {failed: error} as const;
							},
						),
						new Promise<'deadline'>((resolve) => {
							deadlineTimer = setTimeout(() => {
								deadlineFired = true;
								resolve('deadline');
							}, STUDIO_RECONCILE_DEADLINE_MS);
						}),
					]);
					const durationMs = monoNowMs() - startedAtMs;
					reconcileCounters.lastDurationMs = durationMs;
					if (durationMs > reconcileCounters.maxDurationMs) {
						reconcileCounters.maxDurationMs = durationMs;
					}
					if (outcome === 'deadline') {
						// Overall deadline: abandon this reconcile
						// as a fully invalidated zombie and drain
						// the latest state. Episode + activation
						// epoch + sender/share probe generations
						// all bump NOW, so no late landing can
						// overwrite state, claim, handle, latch
						// or counters; in-flight flags are
						// cleared with their generations so the
						// drain/watchdog can re-prove instead of
						// joining zombie work. A claimed Master
						// keeps its claim (sync fail-closed
						// already handled flips); a proving one
						// gets the named stalled state.
						reconcileCounters.deadlineExpiries += 1;
						reconcileEpisode += 1;
						if (activateInFlight != null && activateInFlight.epoch === activationEpoch) {
							resolveMasterActivationAbort(activateInFlight, 'bridge-reconcile-stalled');
						}
						activationEpoch += 1;
						senderProbeGeneration += 1;
						senderProbeInFlight = false;
						if (shareActivateInFlight) {
							resolveShareActivationAbort('bridge-reconcile-stalled');
							deactivateShareDirect('bridge-reconcile-stalled');
						} else {
							shareProbeGeneration += 1;
							shareProbeInFlight = false;
						}
						console.warn('[studio] bridge reconcile deadline expired; draining latest state', {
							durationMs,
							reconcileCounters: getStudioBridgeReconcileCounters(),
						});
						if (participant != null && VOICE_SEND_GATE >= 1 && !masterReady) {
							unavailableReason = 'bridge-reconcile-stalled';
							void publishSendMode(true, unavailableReason);
						} else if (masterReady) {
							refreshVoiceSendCounters();
						}
						// Drain the latest state for real: a
						// pending waiter drains immediately in
						// the next iteration; with nothing
						// pending the latest state was never
						// executed to completion, so a bounded-
						// backoff retry re-executes it instead
						// of relying on a future state push.
						reconcileCounters.deadlineDrains += 1;
						if (!reconcilePending) scheduleRetry(generation);
					} else if (outcome === 'completed') {
						reconcileCounters.completed += 1;
						lastCompletedReconcileMaterialKey =
							studioBridgeStateMaterialKey(latestState);
						identicalReconcilePushStreak = 0;
					} else {
						// A reconcile failure must never wedge the
						// owner: counted, logged, and the latest
						// pending state still gets its reconcile.
						reconcileCounters.failed += 1;
						console.warn('[studio] bridge reconcile failed', outcome.failed);
					}
				} finally {
					if (deadlineTimer != null) clearTimeout(deadlineTimer);
					reconcileRunningSinceMs = 0;
				}
				// Release this episode's waiters now, whether
				// it completed, failed or hit the deadline.
				if (iterationWaiterResolve != null) {
					reconcileCounters.waiterReleases += 1;
					iterationWaiterResolve();
					iterationWaiterResolve = null;
				}
				if (!reconcilePending) {
					// Invalidate any late async work from the
					// finished episode even with nothing
					// pending; recovery runs through the
					// deadline retry/watchdog/state pushes,
					// which start a fresh episode.
					reconcileEpisode += 1;
					break;
				}
				// Drain: take the pending waiters for THIS
				// next episode only. Callers arriving during
				// it get a fresh shared waiter, so no caller
				// waits through unbounded churn.
				iterationWaiterResolve = reconcilePendingResolve;
				reconcilePendingPromise = null;
				reconcilePendingResolve = null;
			}
		} finally {
			reconcileRunning = false;
			reconcileRunningSinceMs = 0;
			// Safety net: no waiter is ever left unreleased.
			const resolvePending = reconcilePendingResolve;
			reconcilePendingPromise = null;
			reconcilePendingResolve = null;
			if (resolvePending != null) {
				reconcileCounters.waiterReleases += 1;
				resolvePending();
			}
			// Already released per-episode above in every
			// normal path; resolving again is a no-op.
			(firstWaiterResolve as (() => void) | null)?.();
		}
	})();
	return firstWaiter;
}

/** C-2 one-shot join-origin arm: the connection adapter
 * arms this at startConnection (true only for the user's
 * explicit join; false for automatic reconnect / server
 * move / controller-driven starts). Whichever room holder
 * first ensures/notifies the studio bridge for the attempt
 * (Connected-handler microphone ensure, roomReady ensure,
 * markConnected) consumes it, so the explicit binding
 * neither fires on automatic reconnect nor is lost when a
 * different holder starts the bridge first. */
let explicitJoinArmed = false;
export function armStudioExplicitJoinOrigin(explicitJoin: boolean): void {
	explicitJoinArmed = explicitJoin;
}

export function notifyStudioRoomConnected(
	localParticipant: LocalParticipant,
	channelCapBps?: number | null,
	options?: {readonly explicitJoin?: boolean},
): void {
	if (channelCapBps !== undefined) {
		channelBitrateCapBps =
			typeof channelCapBps === 'number' && Number.isFinite(channelCapBps) && channelCapBps > 0
				? Math.round(channelCapBps)
				: null;
	}
	hopCounters.joinAttempts += 1;
	activityDesyncSinceMs = 0;
	activityDesyncBridgeActive = false;
	lastClaimVerdict = null;
	consumerDisqualifiedClaimRefused = false;
	ensureSelfRecoveryTimer();
	unpublishedTickState = {handle: null, ticks: 0};
	consecutivePublishedNotReadyTicks = 0;
	publishedNotReadyHandle = null;
	forceBridgeRestartPending = false;
	const previousParticipant = participant;
	participant = localParticipant;
	lastCompletedReconcileMaterialKey = null;
	// Rejoin/hot-swap clears the old binding: a silent orphan
	// of the previous transport must not block this one.
	if (previousParticipant !== localParticipant) releaseSilentOrphans(true);
	generation++;
	const gen = generation;
	// A (re)connect or hot-swap is a new transport: any
	// Master/share claim from the previous participant or
	// connection is stale evidence. Drop it synchronously —
	// explicit proving no-send, old track disabled, sender
	// proof and failure latch reset — instead of letting
	// the old claim span getState/migration/verification/
	// restart/proof. Re-proof on this participant is the
	// only way back to a Master claim.
	if (activateInFlight != null && activateInFlight.epoch === activationEpoch) {
		resolveMasterActivationAbort(activateInFlight, 'room-connected');
	}
	activationEpoch += 1;
	masterReady = false;
	endMasterGateOpenEpisode();
	unavailableReason = 'master-activation-proving';
	resetSendActiveFailure();
	lastSenderProof = null;
	lastSenderProofHandle = null;
	lastSenderAdvancedMonoMs = 0;
	if (shareActivationEntry != null) {
		resolveShareActivationAbort('room-connected');
		shareActivationEntry = null;
	}
	shareProofHandle = null;
	shareWantedSinceMs = 0;
	shareBaselineProof = null;
	shareLastProof = null;
	shareLastAdvancedAtMs = 0;
	shareLastAdvancedMonoMs = 0;
	shareActive = false;
	shareProvenCounted = false;
	setShareDirectState({
		mode: 'inactive',
		reason: 'bridge-restarting',
		senderLocalEgressBytesSent: null,
		senderLocalEgressPacketsSent: null,
		proofAtMs: null,
		pcmFrames: 0,
		activationCounters: activationCountersSnapshot(shareActivationCounters),
		pcmRateHz: null,
		contextSampleRate: null,
	});
	void publishSendMode(true, unavailableReason);
	if (handle != null) void applySendActive(handle, false, gen);
	// C-2: explicit voice-join only when this connect is the
	// user's join operation. Automatic reconnect (LiveKit
	// Reconnected, auto-reconnect manager, server channel
	// move, region hot-swap) re-proves on the new transport
	// without the explicit binding, so it cannot undo a
	// consumer disqualification.
	const explicitJoin = options?.explicitJoin ?? explicitJoinArmed;
	explicitJoinArmed = false;
	reportCallActivity(true, false, false, explicitJoin);
	// Re-report the current mute/PTT gate on join: the main
	// aggregator keeps the last reported gate across calls
	// (Discord sharing), so a stale closed gate from an earlier
	// state must never silence a fresh call whose UI shows
	// unmuted / PTT off. Dynamic import avoids a cycle with
	// the voice-controls module.
	void import('@app/features/voice/engine/VoiceAudioControls')
		.then(({reportEffectiveStudioVoiceGateState}) => reportEffectiveStudioVoiceGateState())
		.catch(() => undefined);
	ensureStudioLocalMonitor();
	const globalPcm = studioGlobal();
	if (globalPcm?.getState == null) {
		// No desktop bridge (web / bridge missing). Gate 0 still
		// uses the standard foundation send; from Gate 1 Master
		// is unavailable and nothing sends.
		masterReady = false;
		unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-unavailable';
		void publishSendMode(true, unavailableReason);
		return;
	}
	unsubscribeState?.();
	unsubscribeState =
		globalPcm.onState?.((state) => {
			// Ignore state pushes for a superseded room (hot-swap /
			// reconnect): only the latest participant drives the bridge.
			if (gen === generation && participant === localParticipant) void reconcile(state);
		}) ?? null;
	// Initial getState is bounded: a hang must surface as
	// explicit unavailable no-send, never silent inactivity.
	// A late resolve still reconciles so recovery is possible.
	void withStudioBridgeTimeout(globalPcm.getState(), STUDIO_BRIDGE_GET_STATE_TIMEOUT_MS, 'get-state', (state) => {
		if (gen === generation && participant === localParticipant) void reconcile(state);
	})
		.then((state) => {
			if (gen === generation && participant === localParticipant) return reconcile(state);
			return undefined;
		})
		.catch((error: unknown) => {
			// Bridge state failure never blocks the Gate 0
			// standard send, disconnect or peer receive.
			console.warn('[studio] PCM bridge state failed', error);
			if (gen === generation && participant === localParticipant) {
				masterReady = false;
				const timedOut = error instanceof Error && error.message.includes('timed out');
				unavailableReason =
					VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : timedOut ? 'bridge-state-timeout' : 'bridge-unavailable';
				void publishSendMode(true, unavailableReason);
			}
		});
}

/**
 * Idempotent join entry for callers that hold the actual
 * connected room (roomReady after the Connected event, and
 * the media adapter's ensure/enable microphone, which is
 * where upstream published the standard mic).
 *
 * This exists because LiveKit emits RoomEvent.Connected
 * synchronously INSIDE room.connect(), before that promise
 * resolves (pkgs/livekit-client Room.attemptConnection:
 * `emit(RoomEvent.Connected)` precedes the connect future
 * resolving), while the connection state machine only
 * learns the room object in `connection.roomReady`, which
 * the adapter dispatches from the connect promise. So at
 * markConnected time `connectionState.room` is still null
 * on every normal join (the adapter even names that case
 * `connectedEventAlreadyApplied`), and a studio notify
 * gated on that room silently never fired: no activity
 * report, no PCM claim, no bridge, no self-recovery timer,
 * no send track for the whole call. Callers holding the
 * room itself must therefore drive the bridge from the
 * room, not from connection state.
 *
 * Same participant = already owned, no restart (mic
 * enable/refresh churn must not re-prove Master); a
 * different participant is a new transport and goes
 * through the full notify. Reconnect re-proof keeps using
 * notifyStudioRoomConnected directly, on purpose.
 * Returns true when this call started the lifecycle.
 */
export function ensureStudioRoomConnected(
	localParticipant: LocalParticipant,
	channelCapBps?: number | null,
	options?: {readonly explicitJoin?: boolean},
): boolean {
	if (participant === localParticipant) return false;
	notifyStudioRoomConnected(localParticipant, channelCapBps, options);
	return true;
}

export function notifyStudioRoomDisconnected(): void {
	consumerDisqualifiedClaimRefused = false;
	// Restart backoff is per call episode: a new call must
	// not inherit the previous call's 30-120 s spacing.
	forceBridgeRestartCount = 0;
	lastForceBridgeRestartAtMs = 0;
	if (selfRecoveryTimer != null) clearInterval(selfRecoveryTimer);
	selfRecoveryTimer = null;
	// A refetch abandoned by disconnect must not block the
	// next join's self-recovery until its deadline.
	selfRecoveryRefetchInFlight = false;
	unpublishedTickState = {handle: null, ticks: 0};
	consecutivePublishedNotReadyTicks = 0;
	publishedNotReadyHandle = null;
	forceBridgeRestartPending = false;
	if (activateInFlight != null && activateInFlight.epoch === activationEpoch) {
		resolveMasterActivationAbort(activateInFlight, 'room-disconnected');
	}
	activationEpoch += 1;
	participant = null;
	lastCompletedReconcileMaterialKey = null;
	channelBitrateCapBps = null;
	if (shareActivationEntry != null) {
		resolveShareActivationAbort('room-disconnected');
		shareActivationEntry = null;
	}
	shareWantedSinceMs = 0;
	shareBaselineProof = null;
	shareLastProof = null;
	shareLastAdvancedAtMs = 0;
	shareLastAdvancedMonoMs = 0;
	shareActive = false;
	shareProvenCounted = false;
	setShareDirectState({
		mode: 'inactive',
		reason: 'disconnected',
		senderLocalEgressBytesSent: null,
		senderLocalEgressPacketsSent: null,
		proofAtMs: null,
		pcmFrames: 0,
		activationCounters: activationCountersSnapshot(shareActivationCounters),
		pcmRateHz: null,
		contextSampleRate: null,
	});
	generation++;
	clearStartRetry();
	startRetryAttempts = 0;
	resetSendActiveFailure();
	lastSenderProof = null;
	lastSenderProofHandle = null;
	lastSenderAdvancedMonoMs = 0;
	masterReady = false;
	endMasterGateOpenEpisode();
	unavailableReason = 'disconnected';
	void publishSendMode(false, unavailableReason);
	reportCallActivity(false);
	void clearStudioScreenShareReport();
	unsubscribeState?.();
	unsubscribeState = null;
	void reconcile(null);
}

// Discord receive playback is independent of room lifecycle.
// Gate 0 ignores flagged Master OUT monitor frames because the
// mixer/Monitor surface is not displayed or wired to the
// standard send; subscribing itself is free.
ensureStudioLocalMonitor();

// Standard-device resolution changes (settings/menu selection)
// re-reconcile the bridge: unresolved stops Master, resolved
// republishes it. No raw-microphone substitution either way.
onStandardMicSyncChange(() => {
	// Unresolved sync fails closed immediately, claimed or
	// proving, without waiting for the reconcile chain.
	if (participant != null && getStandardMicSyncState().unresolved) {
		cancelMasterActivation('standard-mic-unresolved');
	}
	if (participant != null && latestState != null) void reconcile(latestState);
});

// Gate ack failure fails closed: an unacknowledged mute/PTT/
// masterSendBlocked change deactivates the Master publication
// and shows explicit no-send until a gate report is acked by
// main/engine again, when activation (with sender proof)
// resumes. Direct audio share is a separate path, untouched.
// Desired-gate transitions are noted synchronously so
// PTT/mute churn shorter than the watchdog tick still
// re-arms on close, re-proves immediately on open, and
// accumulates mismatch time instead of resetting it.
onStudioVoiceGateDesiredChange(() => {
	noteMasterGateTransition();
});

onStudioVoiceGateAckChange((failed) => {
	if (participant == null) return;
	if (failed) {
		// Claimed or merely proving: a proving Master is
		// already unmuted, so gate ack loss must disable it
		// now, not when proof finishes.
		cancelMasterActivation('gate-ack-failed');
	} else if (handle != null && handle !== retiredHandle && !masterReady && handle.publishMaster) {
		void activateStudioVoice(handle, generation);
	}
});

// An unresolved sync at join must not fix the call into
// permanent no-send: verification failures are often transient
// (enumeration still warming up, permission labels arriving
// late), and nothing else re-runs verification while the state
// message stays the same. Re-verify periodically while in a
// call and unresolved; resolution republishes Master through
// the change listener above.
export const STANDARD_MIC_REVERIFY_INTERVAL_MS = 5_000;
let micReverifyTimer: ReturnType<typeof setInterval> | null = null;
function ensureMicReverifyTimer(): void {
	if (micReverifyTimer != null) return;
	micReverifyTimer = setInterval(() => {
		if (participant == null) return;
		if (!getStandardMicSyncState().unresolved) return;
		void verifyStandardMicSync().catch(() => undefined);
	}, STANDARD_MIC_REVERIFY_INTERVAL_MS);
	(micReverifyTimer as {unref?: () => void}).unref?.();
}
ensureMicReverifyTimer();

// Same liveness rule for the fail-closed gate ack state: a
// transient ack failure at join must recover by itself once
// main/engine ack again, not stay explicit no-send until a
// mute/PTT toggle or rejoin. The gate module throttles and
// no-ops while acked or while a report is in flight; the
// ack-change listener above reactivates Master on recovery.
let gateAckRetryTimer: ReturnType<typeof setInterval> | null = null;
function ensureGateAckRetryTimer(): void {
	if (gateAckRetryTimer != null) return;
	gateAckRetryTimer = setInterval(() => {
		if (!gateAckFailed()) return;
		void retryStudioVoiceGateAck()?.catch(() => undefined);
	}, STANDARD_MIC_REVERIFY_INTERVAL_MS);
	(gateAckRetryTimer as {unref?: () => void}).unref?.();
}
ensureGateAckRetryTimer();

// Direct-share proof watchdog: independent of the Master
// watchdog (share must prove/fail even when Master is not
// routed or already claimed). 250 ms is well inside every
// share deadline. Idle ticks still publish a fresh share
// snapshot (publishedAtMs + counters) every tick, wanted or
// not: diagnostics read that freshness as proof the watcher
// itself is alive, so gating the tick on wanted/debug-open
// would change the published state, not just save wakeups.
let shareProofTimer: ReturnType<typeof setInterval> | null = null;
function ensureShareProofTimer(): void {
	if (shareProofTimer != null) return;
	shareProofTimer = setInterval(() => publishShareDirectProof(monoNowMs()), 250);
	(shareProofTimer as {unref?: () => void}).unref?.();
}
ensureShareProofTimer();

/**
 * Test seam only; product code never calls this. The three
 * timers above are armed once at module import, so a test
 * that installs fake timers afterwards cannot move them onto
 * the fake clock (they keep ticking in wall time and proof
 * ticks never land inside a pumped fake budget). Re-arming
 * clears and re-creates all three under whatever clock is
 * currently installed; call it again after restoring real
 * timers so later real-time tests keep a live watcher. Each
 * re-arm resets the tick phase, so call it only at a clock
 * switch, never to hurry a deadline.
 */
export function rearmStudioBridgeImportTimersForTest(): void {
	if (micReverifyTimer != null) clearInterval(micReverifyTimer);
	micReverifyTimer = null;
	if (gateAckRetryTimer != null) clearInterval(gateAckRetryTimer);
	gateAckRetryTimer = null;
	if (shareProofTimer != null) clearInterval(shareProofTimer);
	shareProofTimer = null;
	ensureMicReverifyTimer();
	ensureGateAckRetryTimer();
	ensureShareProofTimer();
}

// Self-recovery reconcile timer: join is not a single-shot
// chain (activity report -> main aggregate -> state
// broadcast -> getState -> reconcile -> bridge start ->
// PCM -> publish). Any one lost hop used to pin the call at
// no-publication with no further trigger: no state push
// arrives because nothing changed, and the watchdog only
// exists once a bridge handle does. While a participant
// exists and no Master publication is live, re-report the
// activity (ack counted) and refetch bridge state every
// second and reconcile it; reconcile coalescing and the
// single-flight refetch bound the work. A muted M1
// publication with absent/stale PCM keeps recovering:
// existence is not arrival, and the upstream hops
// (activity, PCM claim, engine) only re-drive from here.
// A published Master with fresh PCM that never becomes
// ready (activation proof failing, gate open) is tracked
// on the same tick and escalates to a forced fresh bridge
// on sustained evidence; intended silence (muted / PTT /
// send-blocked), absent PCM and external blocks reset the
// tracking instead of churning restarts.
export const STUDIO_SELF_RECOVERY_INTERVAL_MS = 1_000;
let selfRecoveryTimer: ReturnType<typeof setInterval> | null = null;
let selfRecoveryRefetchInFlight = false;
function ensureSelfRecoveryTimer(): void {
	if (selfRecoveryTimer != null) return;
	selfRecoveryTimer = setInterval(() => {
		if (participant == null) return;
		const masterPublished =
			handle == null
				? false
				: typeof handle.masterPublished === 'function'
					? handle.masterPublished()
					: masterReady
						? true
						: null;
		const masterPcmFresh =
			handle == null
				? null
				: handle.lastMasterPcmMonoMs() > 0 &&
					monoNowMs() - handle.lastMasterPcmMonoMs() <= STUDIO_MASTER_PCM_FRESH_MS;
		if (consumerDisqualifiedClaimRefused) {
			// Fresh Master PCM is consumption proof an explicit
			// episode (badge click / share start) succeeded:
			// clear the latch and resume normal self-recovery.
			// Without it, the whole automatic loop stops for
			// this episode: no activity re-assert, no getState
			// refetch, no forced bridge restart against a
			// refusal only explicit recovery can lift.
			if (masterPcmFresh === true) {
				consumerDisqualifiedClaimRefused = false;
				lastClaimVerdict = null;
			} else {
				hopCounters.selfRecoverySuppressedConsumerDisqualifiedTicks += 1;
				unpublishedTickState = {handle: null, ticks: 0};
				consecutivePublishedNotReadyTicks = 0;
				return;
			}
		}
		const wanted = effectiveBridgeWanted(latestState);
		const gateClosed = masterGateClosed();
		const activationBlockReason =
			handle != null && handle.publishMaster
				? masterActivationBlockReasonInner(handle, {requirePcmFresh: true})
				: null;
		const failureCount =
			handle != null && sendActiveFailureHandle === handle ? sendActiveFailureCount : 0;
		// Published-but-not-ready tracking: only ticks where
		// Master should be sending (wanted, routed, gate
		// open, PCM fresh, no external block) count toward
		// escalation; anything else resets, so unmuting /
		// PTT press / PCM return / block clearing each get
		// a fresh grace period on this bridge.
		if (handle !== publishedNotReadyHandle) {
			publishedNotReadyHandle = handle;
			consecutivePublishedNotReadyTicks = 0;
		}
		const publishedNotReadyQualifying =
			wanted &&
			handle != null &&
			masterPublished === true &&
			handle.publishMaster &&
			!masterReady &&
			masterPcmFresh === true &&
			!gateClosed &&
			(activationBlockReason == null ||
				isStudioBridgeLocalActivationBlockReason(activationBlockReason)) &&
			!(failureCount > 0 && sendActiveFailureReason === 'voice-send-listener-timeout');
		consecutivePublishedNotReadyTicks = publishedNotReadyQualifying
			? consecutivePublishedNotReadyTicks + 1
			: 0;
		if (publishedNotReadyQualifying) {
			hopCounters.publishedNotReadySelfRecoveryTicks += 1;
		}
		// Unpublished tracking, same discipline: only ticks
		// in an eligible local-fault period (routed, gate
		// open, PCM fresh, no external block, no non-local
		// failure) accumulate; every ineligible tick resets
		// the count. Counting every unpublished tick let a
		// long muted / PCM-absent / gate-ack-failed period
		// pre-charge the bound, so the first eligible tick
		// forced a restart with no sustained eligible
		// evidence behind it. The count is bound to the
		// current handle identity: a bridge replaced
		// between ticks (forced restart, settings /
		// participant / key change) starts from zero
		// instead of inheriting its predecessor's ticks.
		unpublishedTickState = nextStudioUnpublishedTickState(unpublishedTickState, handle, {
			bridgeWanted: wanted,
			masterPublished,
			publishMaster: handle?.publishMaster === true,
			masterPcmFresh,
			masterGateClosed: gateClosed,
			activationBlockReason,
			sendActiveFailureCount: failureCount,
			sendActiveFailureReason: failureCount > 0 ? sendActiveFailureReason : null,
		});
		// Escalation: sustained no-publication despite replayed
		// intents, or a sustained published-but-not-ready
		// Master, means a hop is wedged (bridge/context/
		// track/publish/proof), not merely lost. Force a
		// fresh bridge via the next reconcile; also reconcile
		// the latest state directly so escalation never
		// depends on the refetch below landing.
		const maybeForceBridgeRestart = (): void => {
			if (
				!shouldStudioForceBridgeRestart({
					hasParticipant: true,
					hasHandle: handle != null,
					bridgeWanted: wanted,
					masterPublished,
					consecutiveUnpublishedTicks: unpublishedTickState.ticks,
					msSinceLastForceRestart:
						lastForceBridgeRestartAtMs > 0 ? monoNowMs() - lastForceBridgeRestartAtMs : null,
					masterReady,
					publishMaster: handle?.publishMaster === true,
					masterPcmFresh,
					masterGateClosed: gateClosed,
					consecutivePublishedNotReadyTicks,
					sendActiveFailureCount: failureCount,
					sendActiveFailureReason: failureCount > 0 ? sendActiveFailureReason : null,
					activationBlockReason,
					// Capped exponential backoff spacing
					// (15s→30s→60s→120s) actually wired:
					// without the count every restart
					// re-armed at the 15 s floor.
					forceRestartCount: forceBridgeRestartCount,
				})
			) {
				return;
			}
			lastForceBridgeRestartAtMs = monoNowMs();
			forceBridgeRestartCount += 1;
			forceBridgeRestartPending = true;
			hopCounters.forceBridgeRestarts += 1;
			if (masterPublished === true) {
				hopCounters.forceBridgeRestartsPublishedNotReady += 1;
			}
			resetSendActiveFailure();
			console.warn(
				masterPublished === true
					? '[studio] sustained published-but-not-ready Master; forcing fresh bridge restart'
					: '[studio] sustained no-publication; forcing fresh bridge restart',
				{
					consecutiveUnpublishedTicks: unpublishedTickState.ticks,
					consecutivePublishedNotReadyTicks,
					sendActiveFailureCount: failureCount,
					sendActiveFailureReason: failureCount > 0 ? sendActiveFailureReason : null,
					activationBlockReason,
					forceBridgeRestarts: hopCounters.forceBridgeRestarts,
					forceBridgeRestartsPublishedNotReady:
						hopCounters.forceBridgeRestartsPublishedNotReady,
					hopCounters: getStudioVoiceHopCounters(),
				},
			);
			consecutivePublishedNotReadyTicks = 0;
			// The escalation evidence is consumed by this
			// restart: neither the replacement handle nor a
			// retained handle whose stop fails may re-fire
			// on the old count once the backoff expires —
			// a fresh sustained eligible run is required
			// (the 15 s-doubling-to-120 s spacing dominates
			// the tick bound, so this adds no delay).
			unpublishedTickState = {handle: null, ticks: 0};
			if (latestState != null) void reconcile(latestState);
		};
		if (
			!shouldStudioSelfRecover({
				hasParticipant: true,
				masterPublished,
				bridgeWanted: wanted,
				publishMaster: handle?.publishMaster === true,
				masterPcmFresh,
			})
		) {
			// Unpublished ticks were already reset above:
			// this branch is published/unknown, never an
			// eligible unpublished tick.
			// Published + PCM fresh is not self-recovery
			// (no activity/refetch churn), but it can still
			// escalate: that was the wedged-forever gap.
			maybeForceBridgeRestart();
			return;
		}
		hopCounters.selfRecoveryTicks += 1;
		if (masterPublished === true && masterPcmFresh === false) {
			hopCounters.pcmStaleSelfRecoveryTicks += 1;
		}
		// (Unpublished tick accumulation happens above,
		// gated on local-fault eligibility.)
		// Claim believed held (granted, or unverified on old
		// main) but no consumer handle / no fresh PCM: the
		// claim-activity-consumer triple disagrees. Name it
		// per tick and ask for re-election, not a plain replay.
		const consumerMismatch =
			(lastClaimVerdict === 'granted' || lastClaimVerdict === 'unverified' || lastClaimVerdict == null) &&
			(handle == null || (handle.publishMaster && masterPcmFresh === false));
		if (consumerMismatch) {
			hopCounters.activityConsumerMismatchTicks += 1;
			hopCounters.activityReelectionRequests += 1;
		}
		reportCallActivity(true, true, consumerMismatch);
		maybeForceBridgeRestart();
		if (selfRecoveryRefetchInFlight) return;
		const globalPcm = studioGlobal();
		if (globalPcm?.getState == null) return;
		const target = participant;
		const gen = generation;
		selfRecoveryRefetchInFlight = true;
		hopCounters.getStateRefetches += 1;
		void withStudioBridgeTimeout(globalPcm.getState(), STUDIO_BRIDGE_GET_STATE_TIMEOUT_MS, 'get-state')
			.then((state) => {
				if (gen === generation && participant === target) return reconcile(state);
				return undefined;
			})
			.catch(() => {
				hopCounters.getStateRefetchFailures += 1;
			})
			.finally(() => {
				selfRecoveryRefetchInFlight = false;
			});
	}, STUDIO_SELF_RECOVERY_INTERVAL_MS);
	(selfRecoveryTimer as {unref?: () => void}).unref?.();
}
