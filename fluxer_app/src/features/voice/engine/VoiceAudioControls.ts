// SPDX-License-Identifier: AGPL-3.0-or-later

import Keybind from '@app/features/input/state/InputKeybind';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {PushToTalkSoundPlayer} from '@app/features/voice/engine/PushToTalkSound';
import {
	computeStudioVoiceGateState,
	reportStudioPlaybackRoute,
	reportStudioVoiceGate,
	studioPlaybackRouteForOutputDeviceId,
} from '@app/features/voice/engine/StudioVoiceGate';
import {autorun, reaction} from 'mobx';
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
	void reportStudioVoiceGateState();
}

/**
 * Overall (non-PTT) mute from app state: self mute, deafen, or
 * push-to-mute held. This is shared Master OUT state — it gates
 * Fluxer and Discord sending alike, with or without a Fluxer
 * call. Server/permission/deafen and explicit mute are added
 * by the single gate calculation (StudioVoiceGate) on every
 * report path, never by one path only.
 */
export function isOverallVoiceMutedFromAppState(): boolean {
	return (
		LocalVoiceState.getSelfMute() ||
		LocalVoiceState.getSelfDeaf() ||
		(Keybind.isPushToMuteEffective() && Keybind.pushToMuteHeld)
	);
}

/**
 * The effective-mute module cannot be statically imported
 * here: it transitively imports this module
 * (VoicePermissionUtils -> StageChannels -> VoiceRuntime ->
 * VoiceAudioControls), so a static import would be a cycle.
 * It is preloaded dynamically instead; once loaded, gate
 * reports compute and send synchronously. Before that (or if
 * loading fails) the report waits for the module and fails
 * closed — it never sends a weaker overall-mute-only gate
 * that could overwrite a server/permission/deafen/explicit
 * mute reported by the call adapter.
 */
type EffectiveAudioStateModule = typeof import('@app/features/voice/engine/VoiceEffectiveAudioState');

let effectiveAudioStateModule: EffectiveAudioStateModule | null = null;
let effectiveAudioStateLoad: Promise<EffectiveAudioStateModule> | null = null;

function loadEffectiveAudioStateModule(): Promise<EffectiveAudioStateModule> {
	effectiveAudioStateLoad ??= import('@app/features/voice/engine/VoiceEffectiveAudioState').then(
		(module) => {
			effectiveAudioStateModule = module;
			return module;
		},
		(error: unknown) => {
			// Allow the next report to retry the load.
			effectiveAudioStateLoad = null;
			throw error;
		},
	);
	return effectiveAudioStateLoad;
}

// Preload so the first Discord-only / PTT report is already
// synchronous; a load failure is handled fail-closed at
// report time, not here.
void loadEffectiveAudioStateModule().catch(() => undefined);

/**
 * Standard playback route for the engine separation-proof
 * owner: the single standard-output setting, 'default' only
 * on the default route. Reported on module load and on
 * every selection change (mixer/settings/menu all write the
 * same setting), so a saved enabled output-device share is
 * re-judged after restart, on Discord-only sending, and
 * when playback moves during the share. The renderer start
 * gate is a display mirror; this report feeds the owner.
 */
export function studioPlaybackRoute(): 'default' | 'explicit' {
	return studioPlaybackRouteForOutputDeviceId(VoiceSettings.outputDeviceId);
}

autorun(() => {
	void reportStudioPlaybackRoute(studioPlaybackRoute());
});

/** PTT state known only after keybind/transmit-mode
 * hydration; before that a computed gate is partial
 * (PTT omitted/adopted, held gate preserved in main). */
export function isPushToTalkGateKnownFromAppState(): boolean {
	return Keybind.isPushToTalkStateKnown();
}

// Hydration completes after reload: re-report the now-known
// PTT gate at once instead of leaving main's held gate (or
// an adopted value) in place until the next toggle/press.
reaction(
	() => Keybind.isPushToTalkStateKnown(),
	(known) => {
		if (known) void reportStudioVoiceGateState();
	},
	// This module may load after hydration already finished;
	// without fireImmediately the knowing re-report would
	// never fire and an adopted gate could stay as-is.
	{fireImmediately: true},
);

let studioVoiceGateReportSeq = 0;

/**
 * Report the single post-master gate (overall + effective +
 * explicit mute, PTT gate) to the studio engine regardless of
 * Fluxer call state. Discord-only sending calls this on start
 * and on every mute change so it never depends on a Fluxer
 * call having reported first, leaving a Fluxer call never
 * unmutes Discord, and no path can open the gate for a
 * server/permission/deafened/explicitly-muted user. Room
 * connect uses the same report so a stale closed gate kept
 * by the main aggregator across calls cannot silence a fresh
 * unmuted call. Resolves after the report is sent (or fails
 * closed); callers that start sending await it.
 */
export async function reportStudioVoiceGateState(): Promise<void> {
	const seq = ++studioVoiceGateReportSeq;
	if (effectiveAudioStateModule == null) {
		try {
			await loadEffectiveAudioStateModule();
		} catch {
			// Effective state unknown: fail closed (explicit
			// no-send) instead of reporting a weaker gate.
			if (seq === studioVoiceGateReportSeq) {
				await reportStudioVoiceGate({
					voiceSendMuted: true,
					pushToTalkGated: isPushToTalkGatedFromAppState(),
					pushToTalkKnown: isPushToTalkGateKnownFromAppState(),
					playbackRoute: studioPlaybackRoute(),
				});
			}
			return;
		}
		// A newer report superseded this one while loading; it
		// computes from fresh state, so this stale one must
		// not land after it.
		if (seq !== studioVoiceGateReportSeq) return;
	}
	// Compute from fresh state at send time: even if another
	// path reported while this one waited, this report is
	// never weaker than the current state.
	// Await the main/engine gate ack: callers that start
	// sending must not proceed on an unacknowledged gate.
	await reportStudioVoiceGate({
		...computeStudioVoiceGateState({
			overallMuted: isOverallVoiceMutedFromAppState(),
			effectiveMute: effectiveAudioStateModule?.getEffectiveAudioState().effectiveMute ?? true,
			pushToTalkGated: isPushToTalkGatedFromAppState(),
			pushToTalkKnown: isPushToTalkGateKnownFromAppState(),
		}),
		playbackRoute: studioPlaybackRoute(),
	});
}

/** Same single gate report; kept name for the room-connect path. */
export async function reportEffectiveStudioVoiceGateState(): Promise<void> {
	await reportStudioVoiceGateState();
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
