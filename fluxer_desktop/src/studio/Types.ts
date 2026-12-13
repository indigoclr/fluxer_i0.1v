// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared data model for the portable "studio" feature set: OBS-style
 * scenes/sources, a virtual stereo mixer with routing, Voice FX, DAW
 * Share and the Discord Bot bridge.
 *
 * Everything here is plain serializable data. The profile that holds it is
 * stored in the portable data directory (see ProfileStore.ts), never in a
 * host OS location, and secrets are referenced by name only — a bot token
 * or plugin licence must never be written into the profile as plain text.
 */

import type {QualityTier} from '@electron/studio/QualityTier';

export const STUDIO_PROFILE_VERSION = 1;

export type StudioSourceKind =
	'voice-mic' | 'daw-share' | 'display' | 'window' | 'application-audio' | 'system-audio' | 'camera' | 'microphone';

export type StudioDestinationId = 'fluxer-voice' | 'fluxer-live' | 'discord-bot' | 'local-monitor';

export interface StudioSource {
	readonly id: string;
	readonly kind: StudioSourceKind;
	readonly name: string;
	readonly enabled: boolean;
	/** Device / window / application identifier, when the kind needs one. */
	readonly deviceId: string | null;
	readonly channelPairStart: number;
	readonly mono: boolean;
	readonly silenceThresholdDb: number;
	readonly latencyCompensationMs: number;
	readonly shareDestination: 'fluxer-mix' | 'discord' | 'both' | 'none';
	/** How this source is captured (DAW/app share inputs). */
	readonly inputKind?: DawShareInputKind;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	/** Receiver-visible track name when published as its own track. */
	readonly trackName: string;
	readonly trackEnabled: boolean;
}

export interface ChannelStrip {
	readonly sourceId: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	/** -1 (full left) .. 0 (centre) .. 1 (full right). */
	readonly pan: number;
	readonly monitor: boolean;
	readonly monitorGainDb: number;
	readonly busAssignment: 'voice' | 'mix' | 'discord' | 'monitor';
	/**
	 * Built-in input preamp (always present, not removable): linear
	 * gain 0-200%, default/unity 100% (50%=-6.0 dB, 150%=+3.5 dB,
	 * 200%=+6.0 dB, 0%=silence), at the strip input before inserts.
	 * Signal order: input -> input preamp -> inserts -> pre-fader
	 * sends (ungated, for monitoring) -> mute -> fader -> gate ->
	 * post-fader sends (gated, before the output preamp) -> output
	 * preamp -> output. Gate threshold references the post-fader
	 * level before the output preamp.
	 */
	readonly preampPercent?: number;
	/**
	 * Built-in output preamp: same 0-200% range, final trim after the
	 * gate/post-fader sends, just before the output assignment. Trims
	 * the main output only; send levels are unchanged.
	 */
	readonly outputPreampPercent?: number;
	/**
	 * Per-strip gate enable (input/bus strips only; master has no gate).
	 * Gate parameters are the shared settings.gate* values. Default:
	 * voice strip on, other input strips off.
	 */
	readonly gateEnabled?: boolean;
	/** Linked-fader group ('A' | 'B' | 'C'); absent/null = ungrouped. */
	readonly groupId?: string | null;
}

export interface StereoBus {
	readonly id: string;
	readonly name: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	readonly pan: number;
	/** Solo Safe: stays audible while other strips are soloed. */
	readonly soloSafe?: boolean;
	/** Per-bus gate enable (after the bus fader). Default off. */
	readonly gateEnabled?: boolean;
	/** Built-in input preamp percent 0-200 (default/unity 100). */
	readonly preampPercent?: number;
	/** Built-in output preamp percent 0-200 (default/unity 100). */
	readonly outputPreampPercent?: number;
}

/**
 * A single send: source or bus -> bus or destination.
 * Send semantics follow the mixer UI: a newly created send starts at
 * -inf (gainDb <= -60); pre-fader sends tap before mute/fader/gate
 * (ungated), post-fader sends tap after the gate and before the
 * output preamp (gated, unaffected by the output trim); send pan may
 * follow main pan.
 */
export interface Route {
	readonly id: string;
	readonly fromId: string;
	readonly toId: string;
	readonly enabled: boolean;
	readonly gainDb: number;
	readonly preFader?: boolean;
	readonly followMainPan?: boolean;
	/** -1 (full left) .. 0 (centre) .. 1 (full right). */
	readonly pan?: number;
	readonly muted?: boolean;
}

export interface SceneSourcePlacement {
	readonly sourceId: string;
	readonly visible: boolean;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface Scene {
	readonly id: string;
	readonly name: string;
	readonly placements: ReadonlyArray<SceneSourcePlacement>;
}

/** Gate only: other built-in processors were removed for lightness (2026-12-14). */
export type VoiceFxProcessorKind = 'gate';

export interface VoiceFxProcessor {
	readonly id: string;
	readonly kind: VoiceFxProcessorKind;
	readonly enabled: boolean;
	readonly params: Readonly<Record<string, number>>;
}

export interface Vst3PluginSlot {
	readonly id: string;
	/** VST3 class id when known; survives the plugin folder moving. */
	readonly classId: string | null;
	readonly name: string;
	/** Last known path. May be stale after moving the portable folder. */
	readonly path: string;
	readonly enabled: boolean;
	readonly bypassed: boolean;
	/** Opaque plugin state, base64. Never contains licence secrets. */
	readonly stateBase64: string | null;
}

export interface VoiceFxChain {
	readonly inputDeviceId: string | null;
	readonly processors: ReadonlyArray<VoiceFxProcessor>;
	readonly vst3Slots: ReadonlyArray<Vst3PluginSlot>;
	readonly dryWet: number;
	readonly bypassed: boolean;
}

export type DawShareInputKind =
	// Interface loopback input pair captured via WASAPI (the supported
	// path for an ASIO-output DAW).
	| 'asio-loopback'
	// WASAPI process loopback of a target app (children included, own
	// process tree always excluded). Cannot hear exclusive-ASIO DAWs.
	| 'wasapi-process-loopback'
	| 'wasapi-loopback'
	| 'screen-capture-kit'
	| 'pipewire-monitor'
	| 'jack'
	// Detected only so the UI can mark it unsupported; never recommended or required.
	| 'virtual-device'
	| 'hardware-loopback'
	| 'daw-send-plugin';

export type ShareInputGroup = 'capture' | 'render-loopback' | 'process-loopback';

/** One selectable DAW/app output taken as a mixer input. */
export interface ShareInputSelection {
	/** Stable selection id: WASAPI endpoint id, or `process:<pid>:<exe>`. */
	readonly id: string;
	readonly group: ShareInputGroup;
	readonly inputKind: DawShareInputKind;
	readonly name: string;
	/** WASAPI endpoint id for capture / render-loopback; null for process. */
	readonly deviceId: string | null;
	/** Target pid for WASAPI process loopback (children included). */
	readonly targetProcessId: number | null;
	readonly targetProcessName: string | null;
}

export interface DawShareConfig {
	readonly inputKind: DawShareInputKind;
	readonly deviceId: string | null;
	/** All simultaneously selected DAW/app inputs (multi-select). */
	readonly inputDeviceIds: ReadonlyArray<string>;
	readonly channelPair: readonly [number, number];
	/** Primary process-loopback target (first selected app), if any. */
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	/** Full multi-select across capture / render / process groups. */
	readonly inputs?: ReadonlyArray<ShareInputSelection>;
}

export interface DiscordBridgeConfig {
	readonly applicationId: string | null;
	readonly guildId: string | null;
	readonly voiceChannelId: string | null;
	/** Name of the secret in the OS credential store / encrypted backup. */
	readonly tokenSecretName: string;
	readonly gainDb: number;
}

export interface StudioSettings {
	/** Internal processing is always 48 kHz stereo; this is the device rate preference. */
	readonly deviceSampleRate: 'auto' | 44100 | 48000 | 96000;
	readonly publishSeparateTracks: boolean;
	readonly musicPreset: boolean;
	readonly latencyCompensationMs: number;
	readonly silenceWarningEnabled: boolean;
	readonly silenceThresholdDb: number;
	readonly silenceWarnAfterMs: number;
	readonly powerGraceMs: number;
	readonly meterFps: number;
	readonly sceneWidth: number;
	readonly sceneHeight: number;
	readonly sceneFps: number;
	readonly videoBitrateKbps: number;
	readonly audioBitrateKbps: number;
	readonly dawChannelPairStart: number;
	readonly discordGainDb: number;
	readonly voiceFxDryWet: number;
	readonly voiceFxBypassed: boolean;
	readonly gateEnabled: boolean;
	readonly gateThresholdDb: number;
	readonly gateAttackMs: number;
	readonly gateHoldMs: number;
	readonly gateReleaseMs: number;
	readonly masterGainDb: number;
	readonly masterMuted: boolean;
	/** -1 (full left) .. 0 (centre) .. 1 (full right). */
	readonly masterPan: number;
	/** Master Solo Safe: master stays audible while strips are soloed. */
	readonly masterSoloSafe: boolean;
	/** Master output preamp percent 0-200 (master has no input preamp/gate). */
	readonly masterOutputPreampPercent: number;
	/** Mixer view (Mix Window Views style), shared by panel and settings tab. */
	readonly mixerShowInserts: boolean;
	readonly mixerShowSends: boolean;
	readonly mixerShowIo: boolean;
	readonly mixerShowState: boolean;
	readonly mixerNarrow: boolean;
	/** Metering point: 'pre' = post-insert/pre-fader, 'post' = what the output receives. */
	readonly mixerMeterMode: 'pre' | 'post';
	readonly mixerPeakHold: '3s' | 'infinite' | 'none';
	readonly mixerPresets: ReadonlyArray<{name: string; stripsJson: string}>;
	readonly maxTracks: number;
	readonly trackFallback: 'mix' | 'none';
	readonly stereoTestLeftHz: number;
	readonly stereoTestRightHz: number;
	readonly stereoTestLevel: number;
	readonly stereoSeparationDb: number;
	/** Screen share (one-window): OBS-style region crop + app audio. */
	readonly screenShareRegionEnabled: boolean;
	readonly screenShareRegionX: number;
	readonly screenShareRegionY: number;
	readonly screenShareRegionWidth: number;
	readonly screenShareRegionHeight: number;
	readonly screenShareAppAudio: boolean;
	readonly screenShareSceneSource: boolean;
	/** Audio share: separate slot from screen share (audio-only). */
	readonly audioShareEnabled: boolean;
	readonly audioShareDestination: 'fluxer' | 'discord' | 'both';
	readonly audioShareTrackName: string;
	/**
	 * Low-spec operation (QualityTier.ts): 'auto' = detected tier with
	 * automatic degradation under pressure; a fixed tier is the ceiling.
	 */
	readonly qualityTier: 'auto' | QualityTier;
	/** Manual lock: automatic degradation never changes the tier. */
	readonly qualityTierLocked: boolean;
	/** Low-spec preset: decorative/heavy effects off regardless of tier. */
	readonly heavyEffectsOff: boolean;
	/** First-run machine detection, shown in settings; 0/'' = not detected. */
	readonly detectedCores: number;
	readonly detectedRamGB: number;
	readonly detectedGpu: string;
	readonly detectedHwEncoder: boolean;
	readonly machineDetected: boolean;
	/** Why the current tier is in effect (user-visible, may be ''). */
	readonly currentTierReason: string;
}

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
	deviceSampleRate: 'auto',
	publishSeparateTracks: true,
	musicPreset: true,
	latencyCompensationMs: 0,
	silenceWarningEnabled: true,
	silenceThresholdDb: -70,
	silenceWarnAfterMs: 3000,
	powerGraceMs: 10000,
	meterFps: 30,
	sceneWidth: 1920,
	sceneHeight: 1080,
	sceneFps: 30,
	videoBitrateKbps: 6000,
	audioBitrateKbps: 320,
	dawChannelPairStart: 0,
	discordGainDb: 0,
	voiceFxDryWet: 1,
	voiceFxBypassed: false,
	gateEnabled: true,
	gateThresholdDb: -45,
	gateAttackMs: 2,
	gateHoldMs: 100,
	gateReleaseMs: 150,
	masterGainDb: 0,
	masterMuted: false,
	masterPan: 0,
	masterSoloSafe: true,
	masterOutputPreampPercent: 100,
	mixerShowInserts: true,
	mixerShowSends: true,
	mixerShowIo: true,
	mixerShowState: true,
	mixerNarrow: false,
	mixerMeterMode: 'post',
	mixerPeakHold: '3s',
	mixerPresets: [],
	maxTracks: 8,
	trackFallback: 'mix',
	stereoTestLeftHz: 440,
	stereoTestRightHz: 660,
	stereoTestLevel: 0.2,
	stereoSeparationDb: 6,
	screenShareRegionEnabled: false,
	screenShareRegionX: 0,
	screenShareRegionY: 0,
	screenShareRegionWidth: 1280,
	screenShareRegionHeight: 720,
	screenShareAppAudio: true,
	screenShareSceneSource: false,
	audioShareEnabled: false,
	audioShareDestination: 'fluxer',
	audioShareTrackName: 'オーディオ共有',
	qualityTier: 'auto',
	qualityTierLocked: false,
	heavyEffectsOff: false,
	detectedCores: 0,
	detectedRamGB: 0,
	detectedGpu: '',
	detectedHwEncoder: false,
	machineDetected: false,
	currentTierReason: '',
};

export interface StudioProfile {
	readonly version: typeof STUDIO_PROFILE_VERSION;
	readonly sources: ReadonlyArray<StudioSource>;
	readonly strips: ReadonlyArray<ChannelStrip>;
	readonly buses: ReadonlyArray<StereoBus>;
	readonly routes: ReadonlyArray<Route>;
	readonly scenes: ReadonlyArray<Scene>;
	readonly activeSceneId: string | null;
	readonly voiceFx: VoiceFxChain;
	readonly dawShare: DawShareConfig;
	readonly discord: DiscordBridgeConfig;
	readonly sampleRate: number;
	/** Crashed-plugin blacklist (classId|module keys; legacy classId/path), persisted. */
	readonly vst3Blacklist: ReadonlyArray<string>;
	readonly settings: StudioSettings;
}

export function defaultStudioProfile(): StudioProfile {
	const voiceMic: StudioSource = {
		id: 'voice-mic',
		kind: 'voice-mic',
		name: 'Voice Mic',
		enabled: true,
		deviceId: null,
		channelPairStart: 0,
		mono: false,
		silenceThresholdDb: -70,
		latencyCompensationMs: 0,
		shareDestination: 'both',
		trackName: '',
		trackEnabled: true,
	};
	const dawShare: StudioSource = {
		id: 'daw-share',
		kind: 'daw-share',
		name: 'DAW Share',
		enabled: true,
		deviceId: null,
		channelPairStart: 0,
		mono: false,
		silenceThresholdDb: -70,
		latencyCompensationMs: 0,
		shareDestination: 'both',
		trackName: '',
		trackEnabled: true,
	};
	const liveBus: StereoBus = {id: 'live-bus', name: 'Live', gainDb: 0, muted: false, solo: false, pan: 0};
	const extraBuses: Array<StereoBus> = [
		{id: 'voice-bus', name: '声', gainDb: 0, muted: false, solo: false, pan: 0},
		{id: 'mix-bus', name: 'Mix', gainDb: 0, muted: false, solo: false, pan: 0},
		{id: 'discord-bus', name: 'Discord', gainDb: 0, muted: false, solo: false, pan: 0},
		{id: 'monitor-bus', name: 'モニター', gainDb: 0, muted: false, solo: false, pan: 0},
		{id: 'record-bus', name: '録音', gainDb: 0, muted: false, solo: false, pan: 0},
	];
	return {
		version: STUDIO_PROFILE_VERSION,
		sources: [voiceMic, dawShare],
		strips: [
			{sourceId: voiceMic.id, gainDb: 0, muted: false, solo: false, pan: 0, monitor: false, monitorGainDb: 0, busAssignment: 'mix', preampPercent: 100, outputPreampPercent: 100, gateEnabled: true},
			{sourceId: dawShare.id, gainDb: 0, muted: false, solo: false, pan: 0, monitor: false, monitorGainDb: 0, busAssignment: 'mix', preampPercent: 100, outputPreampPercent: 100, gateEnabled: false},
		],
		buses: [liveBus, ...extraBuses],
		// Voice Mic goes to the Fluxer call only. DAW Share goes to the live
		// bus only and is never mixed into the voice mic bus by default.
		routes: [
			{id: 'route-voice-mic-call', fromId: voiceMic.id, toId: 'fluxer-voice', enabled: true, gainDb: 0},
			{id: 'route-daw-live', fromId: dawShare.id, toId: liveBus.id, enabled: true, gainDb: 0},
			{id: 'route-live-fluxer', fromId: liveBus.id, toId: 'fluxer-live', enabled: true, gainDb: 0},
			{id: 'route-live-discord', fromId: liveBus.id, toId: 'discord-bot', enabled: false, gainDb: 0},
		],
		scenes: [{id: 'scene-main', name: 'Main', placements: []}],
		activeSceneId: 'scene-main',
		voiceFx: {
			inputDeviceId: null,
			processors: [
				{
					id: 'gate',
					kind: 'gate',
					enabled: true,
					params: {thresholdDb: -45, attackMs: 2, holdMs: 100, releaseMs: 150},
				},
			],
			vst3Slots: [],
			dryWet: 1,
			bypassed: false,
		},
		dawShare: {inputDeviceIds: [], inputKind: 'asio-loopback', deviceId: null, channelPair: [0, 1], targetProcessId: null, targetProcessName: null, inputs: []},
		discord: {applicationId: null, guildId: null, voiceChannelId: null, tokenSecretName: 'discord-bot-token', gainDb: 0},
		sampleRate: 48000,
		vst3Blacklist: [],
		settings: DEFAULT_STUDIO_SETTINGS,
	};
}
