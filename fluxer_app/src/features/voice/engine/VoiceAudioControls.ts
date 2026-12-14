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
 * Report the post-master PTT gate to the studio engine. PTT is
 * separate from the voice-mic mute gate: while gated, the whole
 * Master OUT (Fluxer Voice+Live and Discord) is silent, not just
 * the voice strip. Discord-only sending reports this on start so
 * it never depends on a Fluxer call having reported first.
 */
export function reportPushToTalkGateToStudio(): void {
	try {
		const api = (
			window as unknown as {
				fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
			}
		).fluxerStudio;
		void api
			?.updateActivity({source: 'voice', pushToTalkGated: isPushToTalkGatedFromAppState()})
			.catch(() => undefined);
	} catch {
		// Desktop bridge absent (web): standard mic only.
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
