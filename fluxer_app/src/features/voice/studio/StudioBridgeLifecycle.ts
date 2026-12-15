// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	startStudioPcmBridge,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
} from '@app/features/voice/studio/StudioPcmBridge';
import {ensureStudioLocalMonitor} from '@app/features/voice/studio/StudioLocalMonitor';
import {resolveStudioSendMode, type StudioSendMode} from '@app/features/voice/studio/StudioSendPolicy';
import type {LocalParticipant} from 'livekit-client';

/**
 * Room-lifecycle hook for the studio PCM bridge.
 *
 * The voice engine calls notifyStudioRoomConnected/Disconnected from its
 * connection state transitions. Connecting REPORTS inCall to the main
 * process (source 'voice'), which starts the native studio engine;
 * disconnecting clears only that flag. (Before 2026-12-14 nothing
 * reported inCall on join, so the engine stayed stopped in calls
 * unless the manual test toggle or monitor mode happened to run it.)
 * The PCM bridge then starts while a room is connected; activity
 * changes while connected start/stop it live.
 * All failures are contained: a bridge error never breaks the call.
 *
 * Single voice send: the Master OUT stereo track is the only
 * send. The standard Fluxer mic path is abolished as a send
 * path (permission/device/UI state flows one-way into Master);
 * it may publish only in the explicit bypass fallback the user
 * deliberately enables in the call bar (off by default, reset
 * on disconnect). The Master track publishes muted and is
 * enabled only after engine PCM actually arrives. Bridge
 * failure, missing bridge, nothing routed to Master, or PCM
 * that does not arrive in time resolve to `bypass-required`:
 * no send, shown in the call bar, never a silent standard-mic
 * fallback. Late PCM still switches to Master (unless the
 * user has chosen bypass, which stays until turned off).
 *
 * Call mute and PTT both gate Master OUT after the master
 * stage in the engine (reported by the media adapter as
 * activity); neither mutes the Master/direct-share
 * publication. This lifecycle only owns send activation.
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
 * The bridge should run while in a call / live sharing, or while
 * the audio-share slot is on. Share/screen audio is a direct
 * output bypassing mixer routing and the master; every other
 * audio exits through Master OUT.
 */
function bridgeWanted(state: StudioBridgeState | null): boolean {
	if (state == null) return false;
	if (state.activity.inCall || state.activity.liveSharing) return true;
	const share = state.settings.audioShare;
	return share?.enabled === true;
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
				// capturing this output is suppressed. Unknown
				// identity suppresses nothing.
				screenShareAudioOutput: active && audioDirect ? (audioOutput ?? null) : null,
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
/** Deliberate user choice; never set by failure handling. */
let bypassEnabled = false;
/** Why Master is not the send (shown with bypass-required). */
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

export function isStudioVoiceSendActive(): boolean {
	return voiceSendState.mode === 'master';
}

export function isStudioBypassActive(): boolean {
	return voiceSendState.mode === 'bypass';
}

export function getStudioVoiceSendState(): StudioVoiceSendState {
	return voiceSendState;
}

/** Media adapter registers here to remove/enable the bypass mic. */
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
 * Recompute the send mode from masterReady/bypassEnabled and
 * notify listeners. Listeners run before this returns, so on
 * `master` the bypass mic is unpublished before the caller
 * enables the Master track, and on `bypass` the caller has
 * already deactivated Master before the standard mic enables.
 */
async function publishSendMode(wanted: boolean, reason: string): Promise<void> {
	const mode = resolveStudioSendMode({wanted, masterReady, bypassEnabled});
	await setVoiceSendState({mode, reason: mode === 'bypass' ? 'user-bypass' : reason});
}

/**
 * The explicit bypass fallback: the only way the standard mic
 * may publish. Deliberate and user-visible (call-bar toggle),
 * off by default and reset on disconnect. Turning it on
 * deactivates Master first; turning it off unpublishes the
 * standard mic (via listeners) before Master re-enables, or
 * lands in bypass-required when Master is still unavailable.
 */
export async function setStudioBypassEnabled(enabled: boolean): Promise<void> {
	// Per-call choice only: enabling outside a call must not
	// carry into the next call as a silent standard send.
	if (enabled && participant == null) return;
	if (bypassEnabled === enabled) return;
	bypassEnabled = enabled;
	const wanted = participant != null;
	if (enabled) {
		handle?.setSendActive(false);
		await publishSendMode(wanted, unavailableReason);
		return;
	}
	await publishSendMode(wanted, unavailableReason);
	if (voiceSendState.mode === 'master') handle?.setSendActive(true);
}

async function activateStudioVoice(started: StudioBridgeHandle, gen: number): Promise<void> {
	if (handle !== started || gen !== generation) return;
	masterReady = true;
	unavailableReason = started.voiceSend;
	// Listeners (media adapter) unpublish the bypass mic first;
	// only then is the Master track enabled. In deliberate
	// bypass Master stays deactivated until the user turns
	// bypass off. Call mute/PTT are post-master engine gates,
	// never a publication mute.
	await publishSendMode(true, started.voiceSend);
	if (handle !== started || gen !== generation) return;
	if (voiceSendState.mode === 'master') started.setSendActive(true);
}

function watchVoicePcm(started: StudioBridgeHandle, gen: number): void {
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
			console.info('[studio] studio PCM arrived after bypass-required; switching voice send');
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
		await current.stop();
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
	const want = participant != null && bridgeWanted(state);
	if (!want || state == null || participant == null) {
		clearStartRetry();
		startRetryAttempts = 0;
		if (!(await stopCurrentHandle(gen))) {
			// Tracks may still be live; do not claim inactive yet.
			return;
		}
		masterReady = false;
		unavailableReason = 'bridge-not-wanted';
		await publishSendMode(false, unavailableReason);
		return;
	}
	const key = bridgeKey(state);
	if (handle != null && handleKey === key && handleParticipant === participant) {
		clearStartRetry();
		startRetryAttempts = 0;
		// Re-assert send activation on the surviving handle
		// (restart-free path): active only in Master mode; a
		// pending/bypass-required/bypass bridge stays muted.
		handle.setSendActive(voiceSendState.mode === 'master');
		return;
	}
	if (handle != null) {
		// Settings or participant changed: restart with the new
		// shape, but only after the old tracks are really gone.
		if (!(await stopCurrentHandle(gen))) return;
	}
	const target = participant;
	try {
		const started = await startStudioPcmBridge(target, state.settings);
		const stillWanted =
			gen === generation &&
			participant === target &&
			bridgeWanted(latestState) &&
			latestState != null &&
			bridgeKey(latestState) === key;
		if (!stillWanted) {
			// A newer desired state arrived while starting. Stop
			// this one first; if that fails keep it registered so
			// the retry stops it before any replacement publishes.
			try {
				await started.stop();
			} catch {
				handle = started;
				handleKey = null;
				handleParticipant = target;
				scheduleRetry(gen);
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
		// Restart while Master is already the send: enable at
		// once so the new Master track sends as soon as PCM
		// lands. A first start stays muted until PCM activation;
		// the standard mic is never the interim send.
		masterReady = voiceSendState.mode === 'master';
		if (masterReady) started.setSendActive(true);
		if (!started.publishMaster) {
			// Nothing reaches Master (dead-end routing): no send
			// until routing is fixed or the user chooses bypass.
			// An audio-share track may still be publishing.
			masterReady = false;
			unavailableReason = 'master-not-routed';
			await publishSendMode(true, unavailableReason);
			return;
		}
		watchVoicePcm(started, gen);
	} catch (error) {
		// Contained: studio bridge failure must not break the
		// call, but it must be visible (bypass-required in the
		// call bar), never a silent standard-mic send. The start
		// is retried with backoff while still wanted.
		console.warn('[studio] PCM bridge start failed', error);
		masterReady = false;
		unavailableReason = 'bridge-start-failed';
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
		// No desktop bridge (web / bridge missing): Master is
		// unavailable. No silent standard send; the user may
		// deliberately enable bypass in the call bar.
		masterReady = false;
		unavailableReason = 'bridge-unavailable';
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
	void globalPcm
		.getState()
		.then((state) => {
			if (gen === generation && participant === localParticipant) return reconcile(state);
			return undefined;
		})
		.catch(() => undefined);
}

export function notifyStudioRoomDisconnected(): void {
	participant = null;
	generation++;
	clearStartRetry();
	startRetryAttempts = 0;
	// Bypass is a per-call deliberate choice, never carried
	// into the next call as a silent standard send.
	bypassEnabled = false;
	masterReady = false;
	unavailableReason = 'disconnected';
	void publishSendMode(false, unavailableReason);
	reportCallActivity(false);
	notifyStudioScreenShareActive(false);
	unsubscribeState?.();
	unsubscribeState = null;
	void reconcile(null);
}

// Local Monitor playback is independent of room lifecycle: the
// Monitor switch must be audible while setting up in the
// mixer/settings too. Subscribing is free; playback starts
// lazily on the first flagged Master OUT frame.
ensureStudioLocalMonitor();
