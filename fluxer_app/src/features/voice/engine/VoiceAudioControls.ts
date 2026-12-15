// SPDX-License-Identifier: AGPL-3.0-or-later

import Keybind from '@app/features/input/state/InputKeybind';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {PushToTalkSoundPlayer} from '@app/features/voice/engine/PushToTalkSound';
import {resolveAudioContextConstructor} from '@app/features/voice/engine/VoiceSharedAudioContext';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import type {VoiceEngineV2AudioControls, VoiceEngineV2AudioMode} from '@fluxer/voice_engine_v2/src/protocol/types';

export function isPushToTalkActiveFromAppState(): boolean {
	if (Keybind.isPushToTalkRequired()) return true;
	return Keybind.isPushToTalkEffective();
}

export function isPushToTalkGatedFromAppState(): boolean {
	return isPushToTalkActiveFromAppState() && !Keybind.pushToTalkHeld;
}

/**
 * Report the post-master PTT gate to the studio engine. Like
 * call mute it gates the whole Master OUT (Fluxer Master track
 * and Discord) behind the master stage. Discord-only sending
 * reports this on start so it never depends on a Fluxer call
 * having reported first.
 */
export function reportPushToTalkGateToStudio(): void {
	reportStudioVoiceGateState();
}

/**
 * Overall (non-PTT) mute from app state: self mute, deafen, or
 * push-to-mute held. This is shared Master OUT state — it gates
 * Fluxer and Discord sending alike, with or without a Fluxer
 * call. Server/permission mute is added by the voice adapter
 * while actually in a call.
 */
export function isOverallVoiceMutedFromAppState(): boolean {
	return (
		LocalVoiceState.getSelfMute() ||
		LocalVoiceState.getSelfDeaf() ||
		(Keybind.isPushToMuteEffective() && Keybind.pushToMuteHeld)
	);
}

/**
 * Report the current overall mute + PTT gate to the studio
 * engine regardless of Fluxer call state. Discord-only sending
 * calls this on start and on every mute change so it never
 * depends on a Fluxer call having reported first, and leaving
 * a Fluxer call never unmutes Discord.
 */
export function reportStudioVoiceGateState(): void {
	try {
		const api = (
			window as unknown as {
				fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
			}
		).fluxerStudio;
		void api
			?.updateActivity({
				source: 'voice',
				voiceSendMuted: isOverallVoiceMutedFromAppState(),
				pushToTalkGated: isPushToTalkGatedFromAppState(),
			})
			.catch(() => undefined);
	} catch {
		// Desktop bridge absent (web): no Master; bypass only.
	}
}

const pushToTalkSoundLogger = new Logger('PushToTalkSound');

/**
 * Local-only PTT feedback tones on the selected output device.
 * Dedicated context: never the studio master, a share, or a
 * Fluxer/Discord send path, and not gated by mute/deafen/master.
 */
const pushToTalkSoundPlayer = new PushToTalkSoundPlayer({
	createContext: () => {
		const Ctor = resolveAudioContextConstructor();
		return Ctor ? new Ctor({latencyHint: 'interactive'}) : null;
	},
	getSettings: () => ({
		enabled: VoiceSettings.getPushToTalkSoundEnabled(),
		volumePercent: VoiceSettings.getPushToTalkSoundVolume(),
		outputDeviceId: VoiceSettings.getOutputDeviceId(),
	}),
	onError: (error) => pushToTalkSoundLogger.debug('Push-to-talk sound failed', {error}),
});

export function playPushToTalkSound(held: boolean): void {
	pushToTalkSoundPlayer.play(held ? 'on' : 'off');
}

/** Settings preview at the current volume. */
export function previewPushToTalkSound(): void {
	pushToTalkSoundPlayer.play('on', {force: true});
}

/** Warm the tone context/output device before the first press. */
export function preparePushToTalkSound(): void {
	pushToTalkSoundPlayer.prepare();
}

export function isPushToMuteActiveFromAppState(): boolean {
	return Keybind.isPushToMuteEffective();
}

function getVoiceAudioModeFromAppState(): VoiceEngineV2AudioMode {
	if (isPushToTalkActiveFromAppState()) return 'pushToTalk';
	if (isPushToMuteActiveFromAppState()) return 'pushToMute';
	return 'voiceActivity';
}

export function getVoiceAudioControlsFromAppState(): VoiceEngineV2AudioControls {
	return {
		mode: getVoiceAudioModeFromAppState(),
		locallyMuted: LocalVoiceState.getSelfMute(),
		preferredLocallyMuted: LocalVoiceState.getSelfMute(),
		locallyDeafened: LocalVoiceState.getSelfDeaf(),
		mutedByPermission: false,
		hasUserSetMute: LocalVoiceState.getHasUserSetMute(),
		hasUserSetDeaf: LocalVoiceState.getHasUserSetDeaf(),
		shouldUnmuteOnUndeafen: LocalVoiceState.shouldUnmuteOnUndeafen,
		pushToTalkActive: isPushToTalkActiveFromAppState() && Keybind.pushToTalkHeld,
		pushToMuteActive: isPushToMuteActiveFromAppState() && Keybind.pushToMuteHeld,
		inputVolume: VoiceSettings.inputVolume,
		outputVolume: VoiceSettings.outputVolume,
	};
}
