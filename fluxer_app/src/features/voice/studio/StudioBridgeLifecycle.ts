// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	startStudioPcmBridge,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
} from '@app/features/voice/studio/StudioPcmBridge';
import {ensureStudioLocalMonitor} from '@app/features/voice/studio/StudioLocalMonitor';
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
 * Single voice send: the Master track publishes muted. Only
 * after engine PCM actually arrives does this module declare the
 * studio send active; the media adapter then unpublishes the
 * standard mic before the Master track is unmuted, so exactly
 * one send is audible at any moment. Bridge failure, missing
 * bridge, nothing routed to Master, or PCM that does not arrive
 * in time all declare an explicit standard-mic fallback (with
 * reason) instead of silently doubling or dropping the voice.
 * Late PCM after a timeout still switches over.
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
	readonly mode: 'studio' | 'standard-fallback' | 'inactive';
	readonly reason: string;
}

let voiceSendState: StudioVoiceSendState = {mode: 'inactive', reason: 'not-connected'};
const voiceSendListeners = new Set<(state: StudioVoiceSendState) => Promise<void> | void>();
let voiceMutedProvider: (() => boolean) | null = null;
/** Last mute pushed through setStudioVoiceMuted; applied to the
 * running handle and guaranteed onto any handle that activates
 * later (mute toggled before/during bridge start is not lost). */
let lastVoiceMuted: boolean | null = null;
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
	return voiceSendState.mode === 'studio';
}

/** Media adapter registers here to remove/restore the standard mic. */
export function onStudioVoiceSendChange(
	listener: (state: StudioVoiceSendState) => Promise<void> | void,
): () => void {
	voiceSendListeners.add(listener);
	return () => voiceSendListeners.delete(listener);
}

/** Effective call mute incl. PTT (publication state only;
 * the engine receives voice-mic mute and PTT gate separately). */
export function setStudioVoiceMutedProvider(provider: (() => boolean) | null): void {
	voiceMutedProvider = provider;
}

/**
 * Push the effective call mute into the lifecycle. Guaranteed:
 * stored even with no bridge running, applied to the current
 * handle immediately, and re-applied when a handle activates or
 * restarts, so no ordering of mute vs bridge start can leave the
 * studio voice track in the wrong state.
 */
export function setStudioVoiceMuted(muted: boolean): void {
	lastVoiceMuted = muted;
	handle?.setVoiceSendMuted(muted);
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

async function activateStudioVoice(started: StudioBridgeHandle, gen: number): Promise<void> {
	if (handle !== started || gen !== generation) return;
	// Listeners (media adapter) remove the standard mic first;
	// only then is the studio track unmuted to the effective
	// mute state. Single audible send throughout.
	await setVoiceSendState({mode: 'studio', reason: started.voiceSend});
	if (handle !== started || gen !== generation) return;
	started.setVoiceSendMuted(lastVoiceMuted ?? voiceMutedProvider?.() ?? false);
}

function watchVoicePcm(started: StudioBridgeHandle, gen: number): void {
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (handle === started && gen === generation) {
			void setVoiceSendState({mode: 'standard-fallback', reason: 'studio-pcm-timeout'});
		}
	}, 2500);
	void started.firstMasterPcm.then((arrived) => {
		clearTimeout(timer);
		if (!arrived) return;
		if (timedOut) {
			console.info('[studio] studio PCM arrived after fallback; switching voice send');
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
			trackAssignments: settings.trackAssignments ?? [],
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
		await setVoiceSendState({mode: 'inactive', reason: 'bridge-not-wanted'});
		return;
	}
	const key = bridgeKey(state);
	if (handle != null && handleKey === key && handleParticipant === participant) {
		clearStartRetry();
		startRetryAttempts = 0;
		// Re-assert mute on the surviving handle (restart-free path).
		if (lastVoiceMuted != null) handle.setVoiceSendMuted(lastVoiceMuted);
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
		if (lastVoiceMuted != null) started.setVoiceSendMuted(lastVoiceMuted);
		if (!started.publishMaster) {
			// Nothing reaches Master (dead-end routing): the
			// standard mic is the send, immediately. An
			// audio-share track may still be publishing.
			await setVoiceSendState({mode: 'standard-fallback', reason: 'master-not-routed'});
			return;
		}
		watchVoicePcm(started, gen);
	} catch (error) {
		// Contained: studio bridge failure must not affect the call,
		// but it must be visible in logs instead of silently dead.
		// The standard mic is the explicit fallback send, and the
		// start is retried with backoff while still wanted (a
		// transient publish/context failure used to stay dead
		// until the next settings change).
		console.warn('[studio] PCM bridge start failed', error);
		await setVoiceSendState({mode: 'standard-fallback', reason: 'bridge-start-failed'});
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
		// No desktop bridge (web / bridge missing): standard mic
		// is the explicit, only voice send.
		void setVoiceSendState({mode: 'standard-fallback', reason: 'bridge-unavailable'});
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
	lastVoiceMuted = null;
	void setVoiceSendState({mode: 'inactive', reason: 'disconnected'});
	reportCallActivity(false);
	notifyStudioScreenShareActive(false);
	unsubscribeState?.();
	unsubscribeState = null;
	void reconcile(null);
}

// Local-monitor playback is independent of room lifecycle: routes
// into local-monitor must be audible while setting up in the
// mixer/settings too. Subscribing is free; playback starts lazily
// on the first bus-254 frame.
ensureStudioLocalMonitor();
