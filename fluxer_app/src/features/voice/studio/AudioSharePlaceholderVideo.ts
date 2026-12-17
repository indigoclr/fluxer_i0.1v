// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	AUDIO_SHARE_PLACEHOLDER_HEIGHT,
	AUDIO_SHARE_PLACEHOLDER_WIDTH,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {VoiceTrackSource} from '@app/features/voice/engine/VoiceTrackSource';
import type {TrackPublishOptions} from 'livekit-client';

export {AUDIO_SHARE_PLACEHOLDER_HEIGHT, AUDIO_SHARE_PLACEHOLDER_WIDTH};

/**
 * Black placeholder video for the audio share.
 *
 * Peers require a ScreenShare video publication before they
 * present or let anyone watch a stream, so an audio-only
 * ScreenShareAudio publication never became a card on the
 * receiving side. The share therefore publishes a real
 * ScreenShare video track whose picture is black at ~0 fps:
 * a canvas captured with captureStream(0), one frame
 * requested at publish, then re-requested on a slow timer
 * so a peer subscribing later (or an SFU keyframe request)
 * still gets a frame instead of a frozen/absent picture.
 * The track publishes under the audio-share name marker at
 * distinctive placeholder dimensions (see AudioShareOutput)
 * so every side can tell it from a real share's video even
 * if the name is rewritten; a real
 * share withdraws it before publishing (priority, no
 * duplicate ScreenShare source) and it stops with the
 * audio share.
 */

/** Slow frame re-request cadence (~0.5 fps): enough for
 * late subscribers/keyframe recovery, negligible bitrate. */
export const AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS = 2_000;
/** Black placeholder at ~0 fps needs almost nothing; the cap
 * keeps a misbehaving encoder from spending real bitrate. */
export const AUDIO_SHARE_PLACEHOLDER_MAX_BITRATE_BPS = 50_000;

interface CanvasCaptureTrack extends MediaStreamTrack {
	requestFrame?: () => void;
}

export interface AudioSharePlaceholderVideo {
	readonly track: MediaStreamTrack;
	/** Request one black frame now (publish / keyframe). */
	requestFrame(): void;
	/** Stop the frame timer and the track. Idempotent. */
	stop(): void;
}

/**
 * Create the black placeholder track. Throws a named error
 * when canvas capture is unavailable; per the 04 ruling the
 * caller counts/retries the card and never stops proven
 * share audio for it (audio fail-closed, card fail-open).
 */
export function createAudioSharePlaceholderVideo(
	createCanvas: () => HTMLCanvasElement = () => document.createElement('canvas'),
): AudioSharePlaceholderVideo {
	const canvas = createCanvas();
	canvas.width = AUDIO_SHARE_PLACEHOLDER_WIDTH;
	canvas.height = AUDIO_SHARE_PLACEHOLDER_HEIGHT;
	const context = canvas.getContext('2d');
	if (context == null) {
		throw new Error('audio-share placeholder video unavailable (no 2d canvas context)');
	}
	context.fillStyle = '#000000';
	context.fillRect(0, 0, canvas.width, canvas.height);
	if (typeof canvas.captureStream !== 'function') {
		throw new Error('audio-share placeholder video unavailable (canvas.captureStream missing)');
	}
	const stream = canvas.captureStream(0);
	const track = stream.getVideoTracks()[0] as CanvasCaptureTrack | undefined;
	if (track == null) {
		throw new Error('audio-share placeholder video unavailable (capture produced no track)');
	}
	if (typeof track.requestFrame !== 'function') {
		// captureStream(0) emits nothing on its own: without
		// requestFrame the published placeholder would stay
		// frameless forever (peers get a card with no picture,
		// silently). Fail closed by name like every other
		// capture-unavailable case, and do not leak the track.
		track.stop();
		throw new Error('audio-share placeholder video unavailable (track.requestFrame missing)');
	}
	try {
		track.contentHint = 'detail';
	} catch {
		// Content hint is advisory only.
	}
	let stopped = false;
	let timer: ReturnType<typeof setInterval> | null = null;
	const requestFrame = (): void => {
		if (stopped) return;
		if (track.readyState === 'ended') {
			// Ended outside stop() (SFU/browser): the frame timer
			// must not keep firing until an unrelated teardown.
			if (timer != null) clearInterval(timer);
			timer = null;
			return;
		}
		// Repaint before requesting: a resized/cleared canvas
		// must never send a transparent or stale picture.
		context.fillStyle = '#000000';
		context.fillRect(0, 0, canvas.width, canvas.height);
		track.requestFrame?.();
	};
	timer = setInterval(requestFrame, AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS);
	return {
		track,
		requestFrame,
		stop(): void {
			if (stopped) return;
			stopped = true;
			if (timer != null) clearInterval(timer);
			timer = null;
			track.stop();
		},
	};
}

/** Publish options for the placeholder: ScreenShare source
 * in the screen_share stream (same stream tag as the share
 * audio, so peers group them as one stream), marker name,
 * no simulcast layers for a black ~0 fps picture. */
export function buildAudioSharePlaceholderPublishOptions(name: string): TrackPublishOptions {
	return {
		name,
		source: VoiceTrackSource.ScreenShare as TrackPublishOptions['source'],
		stream: VoiceTrackSource.ScreenShare,
		simulcast: false,
		videoEncoding: {
			maxBitrate: AUDIO_SHARE_PLACEHOLDER_MAX_BITRATE_BPS,
			maxFramerate: 1,
			priority: 'low',
		},
		screenShareEncoding: {
			maxBitrate: AUDIO_SHARE_PLACEHOLDER_MAX_BITRATE_BPS,
			maxFramerate: 1,
			priority: 'low',
		},
		degradationPreference: 'maintain-resolution',
	};
}
