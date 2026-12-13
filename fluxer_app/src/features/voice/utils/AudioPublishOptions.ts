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
 * Studio Mix (native engine live bus) publish plan.
 *
 * Intended topology: the voice mic stays its own (mono) track via
 * buildMicrophonePublishOptions, and the studio Mix is a separate
 * stereo track with APM fully off, forceStereo, DTX off and the music
 * preset bitrate from the studio profile settings. If separate tracks
 * prove impossible, the fallback is a single stereo bus published with
 * these same options.
 *
 * Limitation (honest state): the renderer cannot read the studio
 * profile yet and engine PCM is not bridged into the renderer, so
 * nothing calls this builder in the live call path today. When the
 * bridge lands, the Mix should ride the screen-share-audio source
 * track (hence `source`/`stream` below) until a dedicated studio-mix
 * track source exists server-side. Do not wire this into the mic path:
 * forceStereo/DTX-off on the voice track would change call behaviour.
 */
export const STUDIO_MIX_CAPTURE_CONSTRAINTS = {
	channelCount: 2,
	sampleRate: 48000,
	echoCancellation: false,
	noiseSuppression: false,
	autoGainControl: false,
} as const satisfies MediaTrackConstraints;

/** Shape mirrors the relevant StudioSettings fields (fluxer_desktop). */
export interface StudioMixPublishSettings {
	readonly musicPreset?: boolean;
	/** Studio profile audio bitrate, kbps (default 320). */
	readonly audioBitrateKbps?: number | null;
}

const STUDIO_MIX_DEFAULT_MUSIC_BITRATE_BPS = 320000;

export function buildStudioMixPublishOptions(settings: StudioMixPublishSettings = {}): TrackPublishOptions {
	const requested =
		typeof settings.audioBitrateKbps === 'number' && Number.isFinite(settings.audioBitrateKbps)
			? Math.min(Math.max(Math.round(settings.audioBitrateKbps), 8), 510) * 1000
			: undefined;
	const maxBitrate =
		settings.musicPreset === false
			? Math.min(requested ?? SCREEN_SHARE_AUDIO_BITRATE_BPS, SCREEN_SHARE_AUDIO_BITRATE_BPS)
			: (requested ?? STUDIO_MIX_DEFAULT_MUSIC_BITRATE_BPS);
	return {
		audioPreset: {
			maxBitrate,
			priority: 'high',
		},
		dtx: false,
		forceStereo: true,
		red: true,
		source: VoiceTrackSource.ScreenShareAudio as TrackPublishOptions['source'],
		stream: 'screen_share',
	};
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
