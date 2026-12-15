// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	masterSenderProofAdvanced,
	startStudioPcmBridge,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
	type StudioMasterSenderProof,
} from '@app/features/voice/studio/StudioPcmBridge';
import {onStudioVoiceGateAckChange} from '@app/features/voice/engine/StudioVoiceGate';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {
	getStandardMicSyncState,
	onStandardMicSyncChange,
	verifyStandardMicSync,
} from '@app/features/voice/studio/MicDeviceSync';
import {ensureStudioLocalMonitor} from '@app/features/voice/studio/StudioLocalMonitor';
import {
	resolveStudioSendMode,
	VOICE_SEND_GATE,
	type StudioSendMode,
} from '@app/features/voice/studio/StudioSendPolicy';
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
	const shareDirectWanted = share?.enabled === true && (share.outputName?.trim() ?? '') !== '';
	if (VOICE_SEND_GATE <= 0) return shareDirectWanted;
	if (state.activity.inCall || state.activity.liveSharing) return true;
	return shareDirectWanted;
}

/** Report call activity to main; contained so it can never break a call. */
function reportCallActivity(inCall: boolean): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api?.updateActivity?.({inCall, source: 'voice'}).catch(() => undefined);
	} catch {
		// Desktop bridge absent (web): nothing to start.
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

/** Report real screen-share publish state (source 'screen'). */
export function notifyStudioScreenShareActive(
	active: boolean,
	audioDirect = false,
	audioOutput?: {
		inputKind: string;
		inputGroup?: string | null;
		deviceId?: string | null;
		targetProcessId?: number | null;
		targetProcessName?: string | null;
		channelPairStart?: number | null;
	} | null,
): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api
			?.updateActivity?.({
				liveSharing: active,
				screenShareAudioDirect: active && audioDirect,
				// Same-output identity: only the mixer input
				// capturing this output is suppressed. A live
				// direct share with unknown identity is
				// unknown-system (render/process suppressed),
				// never absent: doubling is worse.
				screenShareAudioOutput:
					active && audioDirect
						? (audioOutput ?? {
								inputKind: 'unknown-system-audio',
								inputGroup: null,
								deviceId: null,
								targetProcessId: null,
								targetProcessName: null,
								channelPairStart: null,
							})
						: null,
				source: 'screen',
			})
			.catch(() => undefined);
	} catch {
		// Desktop bridge absent (web).
	}
}

let participant: LocalParticipant | null = null;
let handle: StudioBridgeHandle | null = null;
let handleKey: string | null = null;
let handleParticipant: LocalParticipant | null = null;
let generation = 0;
let unsubscribeState: (() => void) | null = null;
// Reconciles are serialized: a stop fully completes before a start,
// and the latest desired state always wins (activity-off arriving
// during a start stops the just-started bridge instead of leaking it).
let reconcileChain: Promise<void> = Promise.resolve();
let latestState: StudioBridgeState | null = null;

export interface StudioVoiceSendState {
	readonly mode: StudioSendMode;
	readonly reason: string;
	/** LiveKit sender proof counters at last proof (Master
	 * claim requires these to have increased; 0/unreadable is
	 * never claimed as sending). Diagnostics only. */
	readonly senderBytesSent?: number | null;
	readonly senderPacketsSent?: number | null;
	readonly senderProofAtMs?: number | null;
}

let voiceSendState: StudioVoiceSendState = {mode: 'inactive', reason: 'not-connected'};
/** Engine PCM arrived for the current handle: Master can send. */
let masterReady = false;
/** Why Master is not the send (shown with unavailable). */
let unavailableReason = 'not-connected';
const voiceSendListeners = new Set<(state: StudioVoiceSendState) => Promise<void> | void>();
let startRetryTimer: ReturnType<typeof setTimeout> | null = null;
let startRetryAttempts = 0;
const START_RETRY_MAX_ATTEMPTS = 5;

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
export const STUDIO_BRIDGE_START_TIMEOUT_MS = 10_000;
export const STUDIO_BRIDGE_STOP_TIMEOUT_MS = 5_000;
export const STUDIO_BRIDGE_GET_STATE_TIMEOUT_MS = 5_000;
export const STUDIO_BRIDGE_SEND_ACTIVE_TIMEOUT_MS = 5_000;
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

export function isStudioVoiceSendActive(): boolean {
	return voiceSendState.mode === 'master';
}

export function isStandardVoiceSendActive(): boolean {
	return voiceSendState.mode === 'standard';
}

export function getStudioVoiceSendState(): StudioVoiceSendState {
	return voiceSendState;
}

/** Media adapter registers here to enable/remove the standard mic. */
export function onStudioVoiceSendChange(
	listener: (state: StudioVoiceSendState) => Promise<void> | void,
): () => void {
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
export type StudioShareDirectMode =
	| 'inactive'
	| 'proving'
	| 'proven'
	| 'failed'
	| 'suppressed';

export interface StudioShareDirectState {
	readonly mode: StudioShareDirectMode;
	readonly reason: string;
	readonly senderBytesSent: number | null;
	readonly senderPacketsSent: number | null;
	readonly proofAtMs: number | null;
	readonly pcmFrames: number;
}

export const STUDIO_SHARE_PROOF_TIMEOUT_MS = 4_000;
export const STUDIO_SHARE_PCM_STALL_MS = 2_500;
export const STUDIO_SHARE_SENDER_STALL_MS = 6_000;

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
}

/** Pure share-proof decision (exported for tests). */
export function evaluateStudioShareDirectProof(
	input: StudioShareDirectProofInput,
): {mode: StudioShareDirectMode; reason: string} {
	if (!input.wanted) return {mode: 'inactive', reason: 'not-wanted'};
	if (input.screenShareDirect) {
		if (!input.published) {
			return {mode: 'suppressed', reason: 'screen-share-direct-priority'};
		}
		return input.provingAgeMs > STUDIO_SHARE_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'share-suppression-unproven'}
			: {mode: 'proving', reason: 'share-suppression-pending'};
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
		return input.provingAgeMs > STUDIO_SHARE_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'share-sender-unproven'}
			: {mode: 'proving', reason: 'share-sender-waiting'};
	}
	if (input.senderAdvancedAgeMs > STUDIO_SHARE_SENDER_STALL_MS) {
		return {mode: 'failed', reason: 'share-sender-stalled'};
	}
	return {mode: 'proven', reason: 'share-sender-proven'};
}

let shareDirectState: StudioShareDirectState = {
	mode: 'inactive',
	reason: 'not-wanted',
	senderBytesSent: null,
	senderPacketsSent: null,
	proofAtMs: null,
	pcmFrames: 0,
};
const shareDirectListeners = new Set<(state: StudioShareDirectState) => void>();

export function getStudioShareDirectState(): StudioShareDirectState {
	return shareDirectState;
}

export function onStudioShareDirectChange(
	listener: (state: StudioShareDirectState) => void,
): () => void {
	shareDirectListeners.add(listener);
	return () => shareDirectListeners.delete(listener);
}

function setShareDirectState(next: StudioShareDirectState): void {
	if (
		shareDirectState.mode === next.mode &&
		shareDirectState.reason === next.reason &&
		shareDirectState.senderBytesSent === next.senderBytesSent &&
		shareDirectState.pcmFrames === next.pcmFrames
	) {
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

let shareProofHandle: StudioBridgeHandle | null = null;
let shareWantedSinceMs = 0;
let shareBaselineProof: StudioMasterSenderProof | null = null;
let shareLastProof: StudioMasterSenderProof | null = null;
let shareLastAdvancedAtMs = 0;
let shareProbeInFlight = false;

function publishShareDirectProof(nowMs: number): void {
	const settings = latestState?.settings;
	const designated =
		settings?.audioShare?.enabled === true &&
		(settings.audioShare.outputName?.trim() ?? '') !== '';
	const live =
		latestState?.activity.inCall === true || latestState?.activity.liveSharing === true;
	const wanted = participant != null && designated && live;
	if (handle !== shareProofHandle) {
		shareProofHandle = handle;
		shareBaselineProof = null;
		shareLastProof = null;
		shareLastAdvancedAtMs = 0;
		shareWantedSinceMs = wanted ? nowMs : 0;
	}
	if (wanted && shareWantedSinceMs === 0) shareWantedSinceMs = nowMs;
	if (!wanted) shareWantedSinceMs = 0;
	const lastPcmAtMs = handle?.lastShareDirectPcmAtMs?.() ?? 0;
	const decision = evaluateStudioShareDirectProof({
		wanted,
		screenShareDirect: settings?.screenShareAudioDirect === true,
		published: handle?.publishShareDirect === true,
		pcmAgeMs: lastPcmAtMs > 0 ? nowMs - lastPcmAtMs : null,
		senderAdvancedAgeMs:
			shareLastAdvancedAtMs > 0 ? nowMs - shareLastAdvancedAtMs : null,
		provingAgeMs: shareWantedSinceMs > 0 ? nowMs - shareWantedSinceMs : 0,
	});
	setShareDirectState({
		mode: decision.mode,
		reason: decision.reason,
		senderBytesSent: shareLastProof?.bytesSent ?? null,
		senderPacketsSent: shareLastProof?.packetsSent ?? null,
		proofAtMs: shareLastAdvancedAtMs > 0 ? shareLastAdvancedAtMs : null,
		pcmFrames: handle?.shareDirectPcmFrames?.() ?? 0,
	});
	// Probe bus-2 sender counters while wanted and published.
	// Optional-chained: a handle without the share surface
	// simply never proves (explicit failed after deadline).
	if (
		!wanted ||
		settings?.screenShareAudioDirect === true ||
		handle?.publishShareDirect !== true ||
		shareProbeInFlight ||
		typeof handle.probeShareDirectSender !== 'function'
	) {
		return;
	}
	const probing = handle;
	shareProbeInFlight = true;
	void probing
		.probeShareDirectSender()
		.then((proof) => {
			if (handle !== probing) return;
			shareLastProof = proof;
			if (shareBaselineProof == null) {
				if (proof.senderPresent && proof.publicationMuted === false && proof.error == null) {
					shareBaselineProof = proof;
				}
			} else if (masterSenderProofAdvanced(shareBaselineProof, proof)) {
				shareBaselineProof = proof;
				shareLastAdvancedAtMs = Date.now();
			}
			publishShareDirectProof(Date.now());
		})
		.catch(() => undefined)
		.finally(() => {
			shareProbeInFlight = false;
		});
}

async function setVoiceSendState(next: StudioVoiceSendState): Promise<void> {
	if (voiceSendState.mode === next.mode && voiceSendState.reason === next.reason) return;
	voiceSendState = next;
	console.info('[studio] voice send:', next.mode, next.reason);
	for (const listener of [...voiceSendListeners]) {
		try {
			await listener(next);
		} catch (error) {
			console.warn('[studio] voice-send listener failed', error);
		}
	}
}

/**
 * Recompute the send mode and notify listeners. Listeners run
 * before this returns, so on `master` the standard mic is
 * unpublished before the caller enables the Master track.
 */
async function publishSendMode(wanted: boolean, reason: string): Promise<void> {
	const mode = resolveStudioSendMode({wanted, masterReady});
	await setVoiceSendState({
		mode,
		reason: mode === 'standard' ? 'gate0-standard-send' : reason,
		senderBytesSent: lastSenderProof?.bytesSent ?? null,
		senderPacketsSent: lastSenderProof?.packetsSent ?? null,
		senderProofAtMs: lastSenderProof?.atMs ?? null,
	});
}

/** Last LiveKit sender proof read for the current handle. */
let lastSenderProof: StudioMasterSenderProof | null = null;
let lastSenderProofHandle: StudioBridgeHandle | null = null;
/** When sender counters last actually increased. */
let lastSenderAdvancedAtMs = 0;
let senderProbeInFlight = false;
/** Gate ack failure latch (StudioVoiceGate): while set, Master
 * is explicit no-send — an unacknowledged mute/PTT/block gate
 * is never claimed applied, and sending fails closed. */
let gateAckFailed = false;

/** Deadline for sender counters to increase after unmute. */
export const STUDIO_SENDER_PROOF_TIMEOUT_MS = 3_000;
export const STUDIO_SENDER_PROOF_POLL_MS = 150;
/** Claimed Master whose counters stop increasing this long
 * (PCM still fresh) is downgraded to explicit no-send. */
export const STUDIO_SENDER_STALL_MS = 6_000;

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
	readonly promise: Promise<boolean>;
} | null = null;

function applySendActive(
	started: StudioBridgeHandle,
	active: boolean,
	gen: number,
): Promise<boolean> {
	if (
		sendActiveInFlight != null &&
		sendActiveInFlight.handle === started &&
		sendActiveInFlight.active === active
	) {
		return sendActiveInFlight.promise;
	}
	const promise = applySendActiveOnce(started, active, gen);
	sendActiveInFlight = {handle: started, active, promise};
	void promise.finally(() => {
		if (sendActiveInFlight?.promise === promise) sendActiveInFlight = null;
	});
	return promise;
}

async function applySendActiveOnce(
	started: StudioBridgeHandle,
	active: boolean,
	gen: number,
): Promise<boolean> {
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
		if (active) resetSendActiveFailure();
		return true;
	} catch (error) {
		if (handle !== started || gen !== generation) return false;
		console.warn(
			active
				? '[studio] Master unmute failed; explicit no-send, will retry'
				: '[studio] Master mute failed; track disabled, explicit no-send state kept',
			error,
		);
		if (active) {
			sendActiveFailureHandle = started;
			sendActiveFailureCount += 1;
			sendActiveRetryAtMs = Date.now() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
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

/**
 * Prove the Master publication is really sending: sender
 * present, publication unmuted, sender track live, and
 * outbound bytes/packets increase past a post-unmute
 * baseline within the deadline. Publication existence or a
 * successful unmute alone never proves sending (a 0-byte
 * publication was the silent-call defect class).
 */
async function proveMasterSender(
	started: StudioBridgeHandle,
	gen: number,
): Promise<StudioMasterSenderProof | null> {
	const deadlineMs = Date.now() + STUDIO_SENDER_PROOF_TIMEOUT_MS;
	let baseline: StudioMasterSenderProof | null = null;
	for (;;) {
		if (handle !== started || gen !== generation) return null;
		const proof = await started.probeMasterSender().catch(() => null);
		if (proof != null) {
			lastSenderProof = proof;
			lastSenderProofHandle = started;
			if (baseline == null) {
				// A baseline is only meaningful once the sender
				// exists and is unmuted; keep polling for it
				// until the deadline instead of failing fast on
				// a sender that is still being created.
				if (proof.senderPresent && proof.publicationMuted === false && proof.error == null) {
					baseline = proof;
				}
			} else if (masterSenderProofAdvanced(baseline, proof)) {
				lastSenderAdvancedAtMs = Date.now();
				return proof;
			}
		}
		if (Date.now() >= deadlineMs) return null;
		await new Promise((resolve) => setTimeout(resolve, STUDIO_SENDER_PROOF_POLL_MS));
	}
}

let activateInFlightHandle: StudioBridgeHandle | null = null;

async function activateStudioVoice(started: StudioBridgeHandle, gen: number): Promise<void> {
	if (handle !== started || gen !== generation) return;
	if (activateInFlightHandle === started) return;
	activateInFlightHandle = started;
	try {
		await activateStudioVoiceOnce(started, gen);
	} finally {
		if (activateInFlightHandle === started) activateInFlightHandle = null;
	}
}

async function activateStudioVoiceOnce(started: StudioBridgeHandle, gen: number): Promise<void> {
	if (handle !== started || gen !== generation) return;
	if (gateAckFailed) {
		masterReady = false;
		unavailableReason = 'gate-ack-failed';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	if (latestState?.settings.fixedInputError != null) {
		masterReady = false;
		unavailableReason = 'fixed-input-capture-failed';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	if (getStandardMicSyncState().unresolved) {
		masterReady = false;
		unavailableReason = 'standard-mic-unresolved';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	if (
		sendActiveFailureHandle === started &&
		isStudioSendActiveRetryBlocked({
			failureCount: sendActiveFailureCount,
			retryAtMs: sendActiveRetryAtMs,
			nowMs: Date.now(),
		})
	) {
		// Unmute failed recently / repeatedly: stay in explicit
		// no-send until the backoff passes (watchdog retries),
		// instead of flapping Master on/off every watchdog tick.
		masterReady = false;
		unavailableReason = sendActiveFailureReason;
		await publishSendMode(true, unavailableReason);
		return;
	}
	// Unmute BEFORE claiming Master: masterReady / the
	// 'master' send mode are only asserted after the
	// publication unmute actually succeeds. Claiming first
	// showed Master as the live send (and unpublished the
	// standard mic) for a track that might never unmute.
	// Gate >= 1 never publishes the standard mic, so there
	// is no double-send window to protect by claiming early.
	// Call mute/PTT are post-master engine gates, never a
	// publication mute.
	const unmuted = await applySendActive(started, true, gen);
	if (!unmuted) return; // failure already published explicit unavailable
	if (handle !== started || gen !== generation || participant == null) return;
	// Conditions may have changed while the unmute was in
	// flight (a deactivation superseding it in the bridge
	// resolves as success there): re-check before claiming,
	// so a superseded activation cannot resurrect Master
	// behind an explicit no-send.
	if (
		!started.publishMaster ||
		!bridgeWanted(latestState) ||
		latestState?.settings.fixedInputError != null ||
		getStandardMicSyncState().unresolved ||
		Date.now() - started.lastMasterPcmAtMs() > 2500
	) {
		masterReady = false;
		unavailableReason =
			latestState?.settings.fixedInputError != null
				? 'fixed-input-capture-failed'
				: getStandardMicSyncState().unresolved
					? 'standard-mic-unresolved'
					: !started.publishMaster
						? 'master-not-routed'
						: 'studio-pcm-stopped';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	// Sender proof before claiming Master: unmute success is
	// not sending. On failure stay explicit no-send, force
	// the track off, and retry activation with the same
	// backoff latch as unmute failures (watchdog-driven).
	const proof = await proveMasterSender(started, gen);
	if (handle !== started || gen !== generation || participant == null) return;
	if (proof == null) {
		if (gateAckFailed) {
			masterReady = false;
			unavailableReason = 'gate-ack-failed';
			await applySendActive(started, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
		console.warn('[studio] Master sender proof failed; explicit no-send, will retry', {
			proof: lastSenderProof,
		});
		sendActiveFailureHandle = started;
		sendActiveFailureCount += 1;
		sendActiveRetryAtMs = Date.now() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
		sendActiveFailureReason = 'master-sender-unproven';
		masterReady = false;
		unavailableReason = 'master-sender-unproven';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	if (
		gateAckFailed ||
		latestState?.settings.fixedInputError != null ||
		getStandardMicSyncState().unresolved ||
		Date.now() - started.lastMasterPcmAtMs() > 2500
	) {
		masterReady = false;
		unavailableReason = gateAckFailed
			? 'gate-ack-failed'
			: latestState?.settings.fixedInputError != null
				? 'fixed-input-capture-failed'
				: getStandardMicSyncState().unresolved
					? 'standard-mic-unresolved'
					: 'studio-pcm-stopped';
		await applySendActive(started, false, gen);
		await publishSendMode(true, unavailableReason);
		return;
	}
	masterReady = true;
	unavailableReason = started.voiceSend;
	await publishSendMode(true, started.voiceSend);
}

function watchVoicePcm(started: StudioBridgeHandle, gen: number): void {
	// Mid-call watchdog: PCM cessation or a fixed-input capture
	// failure deactivates Master and shows explicit no-send;
	// recovery (fresh PCM, error cleared) reactivates it. The
	// standard mic is never substituted.
	const watchdog = setInterval(() => {
		if (handle !== started || gen !== generation || participant == null) {
			clearInterval(watchdog);
			return;
		}
		const fixedError = latestState?.settings.fixedInputError ?? null;
		const pcmFresh = Date.now() - started.lastMasterPcmAtMs() <= 2500;
		if (gateAckFailed) {
			if (masterReady || voiceSendState.mode === 'master') {
				masterReady = false;
				unavailableReason = 'gate-ack-failed';
				void applySendActive(started, false, gen);
				void publishSendMode(true, unavailableReason);
			}
			return;
		}
		if (fixedError != null || getStandardMicSyncState().unresolved || !pcmFresh) {
			if (masterReady || voiceSendState.mode === 'master') {
				masterReady = false;
				unavailableReason =
					fixedError != null
						? 'fixed-input-capture-failed'
						: getStandardMicSyncState().unresolved
							? 'standard-mic-unresolved'
							: 'studio-pcm-stopped';
				void applySendActive(started, false, gen);
				void publishSendMode(true, unavailableReason);
			}
			return;
		}
		if (!masterReady && started.publishMaster) {
			void activateStudioVoice(started, gen);
			return;
		}
		// Claimed Master: sender counters must keep increasing.
		// PCM fresh + counters stalled = publication exists but
		// nothing leaves; downgrade to explicit no-send and let
		// the backoff latch retry activation (re-unmute+proof).
		if (masterReady && !senderProbeInFlight) {
			senderProbeInFlight = true;
			void started
				.probeMasterSender()
				.then((proof) => {
					if (handle !== started || gen !== generation || !masterReady) return;
					const previous =
						lastSenderProofHandle === started ? lastSenderProof : null;
					lastSenderProof = proof;
					lastSenderProofHandle = started;
					if (masterSenderProofAdvanced(previous, proof)) {
						lastSenderAdvancedAtMs = Date.now();
						return;
					}
					if (
						lastSenderAdvancedAtMs > 0 &&
						Date.now() - lastSenderAdvancedAtMs > STUDIO_SENDER_STALL_MS
					) {
						console.warn('[studio] Master sender stalled; explicit no-send, will retry', {
							proof,
						});
						sendActiveFailureHandle = started;
						sendActiveFailureCount += 1;
						sendActiveRetryAtMs =
							Date.now() + studioSendActiveRetryDelayMs(sendActiveFailureCount);
						sendActiveFailureReason = 'master-sender-stalled';
						masterReady = false;
						unavailableReason = 'master-sender-stalled';
						void applySendActive(started, false, gen);
						void publishSendMode(true, unavailableReason);
					}
				})
				.catch(() => undefined)
				.finally(() => {
					senderProbeInFlight = false;
				});
		}
	}, 500);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (
			handle === started &&
			gen === generation &&
			!masterReady &&
			unavailableReason !== sendActiveFailureReason
		) {
			unavailableReason = 'studio-pcm-timeout';
			void publishSendMode(true, unavailableReason);
		}
	}, 2500);
	void started.firstMasterPcm.then((arrived) => {
		clearTimeout(timer);
		if (!arrived) return;
		if (timedOut) {
			console.info('[studio] studio PCM arrived after unavailable; switching voice send');
		}
		void activateStudioVoice(started, gen);
	});
}

/** Restart identity of a bridge shape (exported for tests). */
export function studioBridgeKey(settings: StudioBridgeSettings): string {
	try {
		return JSON.stringify({
			masterRouted: settings.masterRouted !== false,
			audioBitrateKbps: settings.audioBitrateKbps ?? null,
			musicPreset: settings.musicPreset ?? null,
			audioShareEnabled: settings.audioShare?.enabled === true,
			// Direct-audio handoff: screen direct live drops the
			// audio-share track, mute/stop brings it back.
			screenShareAudioDirect: settings.screenShareAudioDirect === true,
			// Output identity, not just its display name: a
			// same-named different device, another group, or
			// another IF channel pair is a different capture.
			audioShareOutputId: settings.audioShare?.outputId ?? null,
			audioShareOutputGroup: settings.audioShare?.outputGroup ?? null,
			audioShareOutputName: settings.audioShare?.outputName ?? null,
			audioShareChannelPairStart: settings.audioShare?.channelPairStart ?? null,
		});
	} catch {
		return '';
	}
}

function bridgeKey(state: StudioBridgeState): string {
	// Only settings that change the published track shape may
	// restart the bridge. The bridge state also carries low-spec
	// hooks and the tier-change reason, which change under load
	// during a call; restarting on those unpublishes Master
	// mid-call for no audio reason. masterRouted is in the key:
	// fixing dead-end routing live must publish Master.
	return studioBridgeKey(state.settings);
}

/** Schedule one retry of the latest desired state (start or stop
 * failure) with backoff; a newer state/disconnect supersedes it. */
function scheduleRetry(gen: number): void {
	if (startRetryAttempts >= START_RETRY_MAX_ATTEMPTS) return;
	clearStartRetry();
	const delay = studioBridgeRetryDelayMs(startRetryAttempts);
	startRetryAttempts += 1;
	startRetryTimer = setTimeout(() => {
		startRetryTimer = null;
		if (gen !== generation || participant == null) return;
		void reconcile(latestState);
	}, delay);
}

/**
 * Stop the current handle. Returns false when stop failed: the
 * handle stays registered (its tracks may still be published) and
 * the caller must not start a replacement — that would double
 * publish Master/share. A retry is scheduled instead.
 */
async function stopCurrentHandle(gen: number): Promise<boolean> {
	if (handle == null) return true;
	const current = handle;
	try {
		await withStudioBridgeTimeout(current.stop(), STUDIO_BRIDGE_STOP_TIMEOUT_MS, 'stop');
	} catch (error) {
		console.warn('[studio] PCM bridge stop failed; keeping handle, will retry', error);
		scheduleRetry(gen);
		return false;
	}
	if (handle === current) {
		handle = null;
		handleKey = null;
		handleParticipant = null;
	}
	return true;
}

async function reconcileNow(): Promise<void> {
	const state = latestState;
	const gen = generation;
	if (VOICE_SEND_GATE >= 1 && participant != null && state != null) {
		// One-time legacy input-volume fold and standard-device
		// verification land before Master can publish, so the
		// first audible frame already uses the unified state
		// and the selected device.
		await withStudioBridgeTimeout(
			ensureFixedTrackInputVolumeMigrated(),
			STUDIO_BRIDGE_START_TIMEOUT_MS,
			'input-volume-migration',
		).catch(() => null);
		await withStudioBridgeTimeout(
			verifyStandardMicSync(),
			STUDIO_BRIDGE_START_TIMEOUT_MS,
			'mic-sync-verify',
		).catch(() => getStandardMicSyncState());
		if (gen !== generation) return;
	}
	const voiceWanted = participant != null;
	const wantBridge = voiceWanted && bridgeWanted(state);
	if (!wantBridge || state == null || participant == null) {
		clearStartRetry();
		startRetryAttempts = 0;
		if (!(await stopCurrentHandle(gen))) {
			// A share track may still be live; keep retrying its
			// stop. The Gate 0 standard send is unaffected.
			if (voiceWanted) await publishSendMode(true, unavailableReason);
			return;
		}
		masterReady = false;
		unavailableReason = voiceWanted ? 'gate0-standard-send' : 'bridge-not-wanted';
		await publishSendMode(voiceWanted, unavailableReason);
		return;
	}
	const effectiveSettings: StudioBridgeSettings =
		VOICE_SEND_GATE >= 1 && getStandardMicSyncState().unresolved
			? {...state.settings, masterRouted: false}
			: state.settings;
	const key = bridgeKey({...state, settings: effectiveSettings});
	if (handle != null && handleKey === key && handleParticipant === participant) {
		clearStartRetry();
		startRetryAttempts = 0;
		if (VOICE_SEND_GATE <= 0) {
			await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (state.settings.fixedInputError != null) {
			masterReady = false;
			unavailableReason = 'fixed-input-capture-failed';
			await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (getStandardMicSyncState().unresolved) {
			masterReady = false;
			unavailableReason = 'standard-mic-unresolved';
			await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (!handle.publishMaster) {
			masterReady = false;
			unavailableReason = 'master-not-routed';
			await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (masterReady) {
			await applySendActive(handle, true, gen);
		} else if (Date.now() - handle.lastMasterPcmAtMs() <= 2500 && handle.lastMasterPcmAtMs() > 0) {
			await activateStudioVoice(handle, gen);
		} else {
			await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
		}
		return;
	}
	// Captured before the restart drops the Master claim:
	// the new publication may only re-claim Master after its
	// own unmute succeeds.
	const restartWasMaster = voiceSendState.mode === 'master';
	if (handle != null) {
		// Settings or participant changed: restart with the new
		// shape, but only after the old tracks are really gone.
		// Nothing sends while restarting, so the Master claim
		// is dropped up front instead of spanning the gap.
		if (restartWasMaster) {
			masterReady = false;
			unavailableReason = 'bridge-restarting';
			await publishSendMode(true, unavailableReason);
		}
		if (!(await stopCurrentHandle(gen))) {
			// A hung/failed stop is explicit unavailable no-send
			// (retry scheduled), never silent muted rejoin.
			masterReady = false;
			unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-stop-failed';
			if (handle != null) await applySendActive(handle, false, gen);
			await publishSendMode(true, unavailableReason);
			return;
		}
	}
	const target = participant;
	try {
		const started = await withStudioBridgeTimeout(
			startStudioPcmBridge(target, effectiveSettings),
			STUDIO_BRIDGE_START_TIMEOUT_MS,
			'start',
			// A start that resolves after the timeout must not
			// leak a published Master/share track.
			(late) => void late.stop().catch(() => undefined),
		);
		const stillWanted =
			gen === generation &&
			participant === target &&
			bridgeWanted(latestState) &&
			latestState != null &&
			bridgeKey({
				...latestState,
				settings:
					VOICE_SEND_GATE >= 1 && getStandardMicSyncState().unresolved
						? {...latestState.settings, masterRouted: false}
						: latestState.settings,
			}) === key;
		if (!stillWanted) {
			// A newer desired state arrived while starting. Stop
			// this one first; if that fails keep it registered so
			// the retry stops it before any replacement publishes.
			try {
				await withStudioBridgeTimeout(started.stop(), STUDIO_BRIDGE_STOP_TIMEOUT_MS, 'stop');
			} catch {
				handle = started;
				handleKey = null;
				handleParticipant = target;
				scheduleRetry(gen);
				if (VOICE_SEND_GATE <= 0 && participant != null) {
					await publishSendMode(true, unavailableReason);
				}
				return;
			}
			void reconcile(latestState);
			return;
		}
		handle = started;
		handleKey = key;
		handleParticipant = target;
		clearStartRetry();
		startRetryAttempts = 0;
		if (VOICE_SEND_GATE <= 0) {
			// Share-only bridge: Master is not published and the
			// standard foundation send remains the only voice send.
			masterReady = false;
			unavailableReason = 'gate0-standard-send';
			await applySendActive(started, false, gen);
			await publishSendMode(true, unavailableReason);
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
			unavailableReason = getStandardMicSyncState().unresolved
				? 'standard-mic-unresolved'
				: 'master-not-routed';
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (state.settings.fixedInputError != null) {
			masterReady = false;
			unavailableReason = 'fixed-input-capture-failed';
			await applySendActive(started, false, gen);
			await publishSendMode(true, unavailableReason);
		} else if (getStandardMicSyncState().unresolved) {
			masterReady = false;
			unavailableReason = 'standard-mic-unresolved';
			await applySendActive(started, false, gen);
			await publishSendMode(true, unavailableReason);
		} else if (restartWasMaster && Date.now() - started.lastMasterPcmAtMs() <= 2500 && started.lastMasterPcmAtMs() > 0) {
			// PCM already flowing into the new bridge: activate
			// now (unmute + sender proof inside). Otherwise the
			// first-PCM/watchdog path below activates it; Master
			// stays explicitly unclaimed until proof lands.
			await activateStudioVoice(started, gen);
		}
		watchVoicePcm(started, gen);
	} catch (error) {
		// Contained: studio bridge failure must not break the
		// call. Gate 0 keeps the standard send; from Gate 1 it
		// is explicit unavailable. The start is retried with
		// backoff while still wanted (for direct share / Master).
		console.warn('[studio] PCM bridge start failed', error);
		masterReady = false;
		unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-start-failed';
		await publishSendMode(true, unavailableReason);
		if (gen === generation && participant === target) scheduleRetry(gen);
	}
}

function reconcile(state: StudioBridgeState | null): Promise<void> {
	latestState = state;
	reconcileChain = reconcileChain.then(reconcileNow, reconcileNow);
	return reconcileChain;
}

export function notifyStudioRoomConnected(localParticipant: LocalParticipant): void {
	participant = localParticipant;
	generation++;
	const gen = generation;
	reportCallActivity(true);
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
	void withStudioBridgeTimeout(
		globalPcm.getState(),
		STUDIO_BRIDGE_GET_STATE_TIMEOUT_MS,
		'get-state',
		(state) => {
			if (gen === generation && participant === localParticipant) void reconcile(state);
		},
	)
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
					VOICE_SEND_GATE <= 0
						? 'gate0-standard-send'
						: timedOut
							? 'bridge-state-timeout'
							: 'bridge-unavailable';
				void publishSendMode(true, unavailableReason);
			}
		});
}

export function notifyStudioRoomDisconnected(): void {
	participant = null;
	shareWantedSinceMs = 0;
	shareBaselineProof = null;
	shareLastProof = null;
	shareLastAdvancedAtMs = 0;
	setShareDirectState({
		mode: 'inactive',
		reason: 'disconnected',
		senderBytesSent: null,
		senderPacketsSent: null,
		proofAtMs: null,
		pcmFrames: 0,
	});
	generation++;
	clearStartRetry();
	startRetryAttempts = 0;
	resetSendActiveFailure();
	lastSenderProof = null;
	lastSenderProofHandle = null;
	lastSenderAdvancedAtMs = 0;
	masterReady = false;
	unavailableReason = 'disconnected';
	void publishSendMode(false, unavailableReason);
	reportCallActivity(false);
	notifyStudioScreenShareActive(false);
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
	if (participant != null && latestState != null) void reconcile(latestState);
});

// Gate ack failure fails closed: an unacknowledged mute/PTT/
// masterSendBlocked change deactivates the Master publication
// and shows explicit no-send until a gate report is acked by
// main/engine again, when activation (with sender proof)
// resumes. Direct audio share is a separate path, untouched.
onStudioVoiceGateAckChange((failed) => {
	gateAckFailed = failed;
	if (handle == null || participant == null) return;
	if (failed) {
		if (masterReady || voiceSendState.mode === 'master') {
			masterReady = false;
			unavailableReason = 'gate-ack-failed';
			void applySendActive(handle, false, generation);
			void publishSendMode(true, unavailableReason);
		}
	} else if (!masterReady && handle.publishMaster) {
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

// Direct-share proof watchdog: independent of the Master
// watchdog (share must prove/fail even when Master is not
// routed or already claimed). 500 ms is well inside every
// share deadline; idle ticks are a few field reads.
let shareProofTimer: ReturnType<typeof setInterval> | null = null;
function ensureShareProofTimer(): void {
	if (shareProofTimer != null) return;
	shareProofTimer = setInterval(() => publishShareDirectProof(Date.now()), 500);
	(shareProofTimer as {unref?: () => void}).unref?.();
}
ensureShareProofTimer();
