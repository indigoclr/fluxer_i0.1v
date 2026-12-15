// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	startStudioPcmBridge,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
} from '@app/features/voice/studio/StudioPcmBridge';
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
	await setVoiceSendState({mode, reason: mode === 'standard' ? 'gate0-standard-send' : reason});
}

async function activateStudioVoice(started: StudioBridgeHandle, gen: number): Promise<void> {
	if (handle !== started || gen !== generation) return;
	if (latestState?.settings.fixedInputError != null) {
		masterReady = false;
		unavailableReason = 'fixed-input-capture-failed';
		started.setSendActive(false);
		await publishSendMode(true, unavailableReason);
		return;
	}
	if (getStandardMicSyncState().unresolved) {
		masterReady = false;
		unavailableReason = 'standard-mic-unresolved';
		started.setSendActive(false);
		await publishSendMode(true, unavailableReason);
		return;
	}
	masterReady = true;
	unavailableReason = started.voiceSend;
	// Listeners (media adapter) unpublish the standard mic
	// first; only then is the Master track enabled. Call
	// mute/PTT are post-master engine gates, never a
	// publication mute.
	await publishSendMode(true, started.voiceSend);
	if (handle !== started || gen !== generation) return;
	if (voiceSendState.mode === 'master') started.setSendActive(true);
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
		if (fixedError != null || getStandardMicSyncState().unresolved || !pcmFresh) {
			if (masterReady || voiceSendState.mode === 'master') {
				masterReady = false;
				unavailableReason =
					fixedError != null
						? 'fixed-input-capture-failed'
						: getStandardMicSyncState().unresolved
							? 'standard-mic-unresolved'
							: 'studio-pcm-stopped';
				started.setSendActive(false);
				void publishSendMode(true, unavailableReason);
			}
			return;
		}
		if (!masterReady && started.publishMaster) {
			void activateStudioVoice(started, gen);
		}
	}, 500);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (handle === started && gen === generation && !masterReady) {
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
			handle.setSendActive(false);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (state.settings.fixedInputError != null) {
			masterReady = false;
			unavailableReason = 'fixed-input-capture-failed';
			handle.setSendActive(false);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (getStandardMicSyncState().unresolved) {
			masterReady = false;
			unavailableReason = 'standard-mic-unresolved';
			handle.setSendActive(false);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (!handle.publishMaster) {
			masterReady = false;
			unavailableReason = 'master-not-routed';
			handle.setSendActive(false);
			await publishSendMode(true, unavailableReason);
			return;
		}
		if (masterReady) {
			handle.setSendActive(true);
		} else if (Date.now() - handle.lastMasterPcmAtMs() <= 2500 && handle.lastMasterPcmAtMs() > 0) {
			await activateStudioVoice(handle, gen);
		} else {
			handle.setSendActive(false);
			await publishSendMode(true, unavailableReason);
		}
		return;
	}
	if (handle != null) {
		// Settings or participant changed: restart with the new
		// shape, but only after the old tracks are really gone.
		if (!(await stopCurrentHandle(gen))) {
			// A hung/failed stop is explicit unavailable no-send
			// (retry scheduled), never silent muted rejoin.
			masterReady = false;
			unavailableReason = VOICE_SEND_GATE <= 0 ? 'gate0-standard-send' : 'bridge-stop-failed';
			handle?.setSendActive(false);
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
			started.setSendActive(false);
			await publishSendMode(true, unavailableReason);
			return;
		}
		// Restart while Master is already the send: enable at
		// once so the new Master track sends as soon as PCM
		// lands. A first start stays muted until PCM activation.
		masterReady = voiceSendState.mode === 'master';
		if (masterReady) started.setSendActive(true);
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
			started.setSendActive(false);
			await publishSendMode(true, unavailableReason);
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
	generation++;
	clearStartRetry();
	startRetryAttempts = 0;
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
