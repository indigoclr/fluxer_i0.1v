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
 * Single voice send: the studio voice track publishes muted. Only
 * after engine PCM actually arrives does this module declare the
 * studio send active; the media adapter then unpublishes the
 * standard mic before the studio track is unmuted, so exactly one
 * voice send is audible at any moment. Bridge failure, missing
 * bridge, a plan that publishes no studio voice, or PCM that does
 * not arrive in time all declare an explicit standard-mic
 * fallback (with reason) instead of silently doubling or dropping
 * the voice. Late PCM after a timeout still switches over.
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
export function notifyStudioScreenShareActive(active: boolean, audioDirect = false): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api
			?.updateActivity?.({
				liveSharing: active,
				screenShareAudioDirect: active && audioDirect,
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

export function getStudioVoiceSendState(): StudioVoiceSendState {
	return voiceSendState;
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
	started.setVoiceSendMuted(voiceMutedProvider?.() ?? false);
}

function watchVoicePcm(started: StudioBridgeHandle, gen: number): void {
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		if (handle === started && gen === generation) {
			void setVoiceSendState({mode: 'standard-fallback', reason: 'studio-pcm-timeout'});
		}
	}, 2500);
	void started.firstVoicePcm.then((arrived) => {
		clearTimeout(timer);
		if (!arrived) return;
		if (timedOut) {
			console.info('[studio] studio PCM arrived after fallback; switching voice send');
		}
		void activateStudioVoice(started, gen);
	});
}

function bridgeKey(state: StudioBridgeState): string {
	// Only settings that change the published track shape may
	// restart the bridge. The bridge state also carries low-spec
	// hooks and the tier-change reason, which change under load
	// during a call; restarting on those unpublishes Voice/Live
	// mid-call for no audio reason.
	const settings = state.settings;
	try {
		return JSON.stringify({
			audioBitrateKbps: settings.audioBitrateKbps ?? null,
			musicPreset: settings.musicPreset ?? null,
			audioShareEnabled: settings.audioShare?.enabled === true,
			audioShareOutputName: settings.audioShare?.outputName ?? null,
			trackAssignments: settings.trackAssignments ?? [],
		});
	} catch {
		return '';
	}
}

async function reconcileNow(): Promise<void> {
	const state = latestState;
	const gen = generation;
	const want = participant != null && bridgeWanted(state);
	if (!want || state == null || participant == null) {
		if (handle != null) {
			const current = handle;
			handle = null;
			handleKey = null;
			handleParticipant = null;
			await current.stop().catch(() => undefined);
		}
		await setVoiceSendState({mode: 'inactive', reason: 'bridge-not-wanted'});
		return;
	}
	const key = bridgeKey(state);
	if (handle != null && handleKey === key && handleParticipant === participant) return;
	if (handle != null) {
		// Settings or participant changed: restart with the new shape.
		const current = handle;
		handle = null;
		handleKey = null;
		handleParticipant = null;
		await current.stop().catch(() => undefined);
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
			await started.stop().catch(() => undefined);
			// A newer desired state arrived while starting; apply it now.
			void reconcile(latestState);
			return;
		}
		handle = started;
		handleKey = key;
		handleParticipant = target;
		watchVoicePcm(started, gen);
	} catch (error) {
		// Contained: studio bridge failure must not affect the call,
		// but it must be visible in logs instead of silently dead.
		// The standard mic is the explicit fallback send.
		console.warn('[studio] PCM bridge start failed', error);
		await setVoiceSendState({mode: 'standard-fallback', reason: 'bridge-start-failed'});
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
