// SPDX-License-Identifier: AGPL-3.0-or-later

import {VoiceTrackSource} from '@app/features/voice/engine/VoiceTrackSource';
import type {ScreenShareCaptureOptions, TrackPublishOptions} from 'livekit-client';

const OPUS_MAX_AUDIO_BITRATE_BPS = 510000;
const VOICE_CHANNEL_MIN_AUDIO_BITRATE_BPS = 8000;
const STEREO_VOICE_MIN_AUDIO_BITRATE_BPS = 64000;
const SCREEN_SHARE_AUDIO_BITRATE_BPS = 128000;

export const SCREEN_SHARE_AUDIO_CAPTURE_CONSTRAINTS = {
	channelCount: 2,
	sampleRate: 48000,
	echoCancellation: false,
	noiseSuppression: false,
	autoGainControl: false,
} as const satisfies MediaTrackConstraints;

function normaliseAudioBitrateBps(value: number | null | undefined): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
	const rounded = Math.round(value);
	// Below the 8 kbps floor a value can only be kbps; clamp, don't cliff.
	const bitsPerSecond = rounded < VOICE_CHANNEL_MIN_AUDIO_BITRATE_BPS ? rounded * 1000 : rounded;
	return Math.min(Math.max(bitsPerSecond, VOICE_CHANNEL_MIN_AUDIO_BITRATE_BPS), OPUS_MAX_AUDIO_BITRATE_BPS);
}

export function sendsStereoMicrophone(channelBitrate: number | null | undefined, stereoCapture: boolean): boolean {
	const maxBitrate = normaliseAudioBitrateBps(channelBitrate);
	return stereoCapture && maxBitrate !== undefined && maxBitrate >= STEREO_VOICE_MIN_AUDIO_BITRATE_BPS;
}

export function buildMicrophonePublishOptions(
	channelBitrate: number | null | undefined,
	stereoCapture = false,
): TrackPublishOptions | undefined {
	const maxBitrate = normaliseAudioBitrateBps(channelBitrate);
	if (!maxBitrate) return undefined;
	return {
		audioPreset: {
			maxBitrate,
			priority: 'high',
		},
		dtx: false,
		red: true,
		forceStereo: sendsStereoMicrophone(maxBitrate, stereoCapture),
	};
}

export const SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS: TrackPublishOptions = {
	audioPreset: {
		maxBitrate: SCREEN_SHARE_AUDIO_BITRATE_BPS,
		priority: 'high',
	},
	dtx: false,
	forceStereo: true,
	red: true,
	source: VoiceTrackSource.ScreenShareAudio as TrackPublishOptions['source'],
	stream: 'screen_share',
};

/**
 * Studio Master OUT publish plan.
 *
 * Master OUT is one stereo signal published as a single track
 * (Microphone source, forceStereo, DTX off, music preset, APM
 * off): no Voice/Mix split, so receivers never hear it twice.
 * The direct audio-share track reuses the same audio options
 * with the ScreenShareAudio source (buildStudioMixPublishOptions
 * below, kept name for the share path).
 */
/** Shape mirrors the relevant StudioSettings fields (fluxer_desktop). */
export interface StudioMixPublishSettings {
	readonly musicPreset?: boolean;
	/** Studio profile audio bitrate, kbps (default 320). */
	readonly audioBitrateKbps?: number | null;
	/**
	 * Voice-channel audio bitrate cap, bps (channel bitrate
	 * clamped by guild features, the same cap the standard mic
	 * obeys). Null/absent = no channel known (share-only /
	 * pre-join): the desired plan stands. When present it is a
	 * hard wire budget for the Opus payload including RED
	 * redundancy, never a target to exceed silently.
	 */
	readonly channelBitrateCapBps?: number | null;
}

const STUDIO_MIX_DEFAULT_MUSIC_BITRATE_BPS = 320000;
/**
 * RED carries one redundant copy of each Opus packet
 * (fmtp opus/opus), so its payload cost models as +100% of
 * the primary bitrate. DTX stays off in every plan (spec:
 * constant-rate music send), so the budget is spent at the
 * full rate even in silence.
 */
export const STUDIO_RED_PAYLOAD_OVERHEAD_FACTOR = 2;

export type StudioPublishDegradation = 'red' | 'bitrate' | 'stereo';

export interface StudioPublishPlan {
	/** Desired primary bitrate before the channel cap. */
	readonly desiredBitrateBps: number;
	/** Channel cap applied, or null when no channel is known. */
	readonly channelCapBps: number | null;
	/** Primary Opus maxBitrate actually published. */
	readonly maxBitrateBps: number;
	readonly red: boolean;
	readonly forceStereo: boolean;
	/** DTX is off in every plan; named so diagnostics show it. */
	readonly dtx: false;
	/** Estimated Opus payload wire rate incl. RED redundancy. */
	readonly estimatedWireBitrateBps: number;
	/** Sacrifices made for the cap, in the order they were made. */
	readonly degraded: ReadonlyArray<StudioPublishDegradation>;
}

/**
 * Resolve the studio publish plan against the channel cap.
 * Degradation order is fixed: RED first (redundancy is the
 * most expensive, least audible layer), then primary bitrate,
 * then stereo (below the stereo floor a mono send at the cap
 * sounds better than starved stereo). The result never
 * exceeds the cap in estimated payload wire rate.
 */
export function resolveStudioPublishPlan(settings: StudioMixPublishSettings = {}): StudioPublishPlan {
	const requested =
		typeof settings.audioBitrateKbps === 'number' && Number.isFinite(settings.audioBitrateKbps)
			? Math.min(Math.max(Math.round(settings.audioBitrateKbps), 8), 510) * 1000
			: undefined;
	const desiredBitrateBps =
		settings.musicPreset === false
			? Math.min(requested ?? SCREEN_SHARE_AUDIO_BITRATE_BPS, SCREEN_SHARE_AUDIO_BITRATE_BPS)
			: (requested ?? STUDIO_MIX_DEFAULT_MUSIC_BITRATE_BPS);
	const channelCapBps = normaliseAudioBitrateBps(settings.channelBitrateCapBps) ?? null;
	if (channelCapBps == null) {
		return {
			desiredBitrateBps,
			channelCapBps: null,
			maxBitrateBps: desiredBitrateBps,
			red: true,
			forceStereo: true,
			dtx: false,
			estimatedWireBitrateBps: desiredBitrateBps * STUDIO_RED_PAYLOAD_OVERHEAD_FACTOR,
			degraded: [],
		};
	}
	const degraded: Array<StudioPublishDegradation> = [];
	// 1. RED: keep only when primary + redundancy fits the cap.
	let red = true;
	if (desiredBitrateBps * STUDIO_RED_PAYLOAD_OVERHEAD_FACTOR > channelCapBps) {
		red = false;
		degraded.push('red');
	}
	// 2. Bitrate: primary rate clamps to the cap (with RED kept
	// the desired rate already fits, so this is RED-off only).
	let maxBitrateBps = desiredBitrateBps;
	if (maxBitrateBps > channelCapBps) {
		maxBitrateBps = channelCapBps;
		degraded.push('bitrate');
	}
	// 3. Stereo: below the stereo floor, send mono at the cap.
	let forceStereo = true;
	if (maxBitrateBps < STEREO_VOICE_MIN_AUDIO_BITRATE_BPS) {
		forceStereo = false;
		degraded.push('stereo');
	}
	return {
		desiredBitrateBps,
		channelCapBps,
		maxBitrateBps,
		red,
		forceStereo,
		dtx: false,
		estimatedWireBitrateBps: maxBitrateBps * (red ? STUDIO_RED_PAYLOAD_OVERHEAD_FACTOR : 1),
		degraded,
	};
}

export function buildStudioMixPublishOptions(settings: StudioMixPublishSettings = {}): TrackPublishOptions {
	const plan = resolveStudioPublishPlan(settings);
	return {
		audioPreset: {
			maxBitrate: plan.maxBitrateBps,
			priority: 'high',
		},
		dtx: plan.dtx,
		forceStereo: plan.forceStereo,
		red: plan.red,
		source: VoiceTrackSource.ScreenShareAudio as TrackPublishOptions['source'],
		stream: 'screen_share',
	};
}

/**
 * Master OUT as the call's one studio send: same high-fidelity
 * stereo options, but Microphone source and no screen-share
 * stream tag, so mute/PTT/server-mute handling matches the
 * standard mic it replaces.
 */
export function buildStudioMasterPublishOptions(
	settings: StudioMixPublishSettings = {},
): TrackPublishOptions {
	const {stream: _stream, ...options} = buildStudioMixPublishOptions(settings);
	return {...options, source: VoiceTrackSource.Microphone as TrackPublishOptions['source']};
}

export function withScreenShareAudioCaptureConstraints(options: ScreenShareCaptureOptions): ScreenShareCaptureOptions {
	if (!options.audio) return options;
	const baseAudio = typeof options.audio === 'object' ? options.audio : {};
	return {...options, audio: {...baseAudio, ...SCREEN_SHARE_AUDIO_CAPTURE_CONSTRAINTS}};
}

export function prepareHighFidelityScreenShareAudioTrack(track: MediaStreamTrack | undefined): void {
	if (!track) return;
	try {
		(
			track as MediaStreamTrack & {
				contentHint?: string;
			}
		).contentHint = 'music';
	} catch {}
	if (typeof track.applyConstraints === 'function') {
		void track.applyConstraints(SCREEN_SHARE_AUDIO_CAPTURE_CONSTRAINTS).catch(() => undefined);
	}
}
