// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS,
	AUDIO_SHARE_PLACEHOLDER_HEIGHT,
	AUDIO_SHARE_PLACEHOLDER_WIDTH,
	buildAudioSharePlaceholderPublishOptions,
	createAudioSharePlaceholderVideo,
} from './AudioSharePlaceholderVideo';

function fakeCanvas() {
	const track = {
		readyState: 'live',
		enabled: true,
		contentHint: '',
		requestFrame: vi.fn(),
		stop: vi.fn(function (this: {readyState: string}) {
			this.readyState = 'ended';
		}),
	};
	const context = {fillStyle: '', fillRect: vi.fn()};
	const canvas = {
		width: 0,
		height: 0,
		getContext: vi.fn(() => context),
		captureStream: vi.fn(() => ({getVideoTracks: () => [track]})),
	};
	return {canvas, context, track};
}

describe('createAudioSharePlaceholderVideo', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('captures a black canvas at 0 fps and re-requests frames slowly', () => {
		vi.useFakeTimers();
		const {canvas, context, track} = fakeCanvas();
		const placeholder = createAudioSharePlaceholderVideo(() => canvas as never);
		expect(canvas.width).toBe(AUDIO_SHARE_PLACEHOLDER_WIDTH);
		expect(canvas.height).toBe(AUDIO_SHARE_PLACEHOLDER_HEIGHT);
		expect(context.fillStyle).toBe('#000000');
		expect(context.fillRect).toHaveBeenCalledWith(0, 0, AUDIO_SHARE_PLACEHOLDER_WIDTH, AUDIO_SHARE_PLACEHOLDER_HEIGHT);
		expect(canvas.captureStream).toHaveBeenCalledWith(0);
		expect(placeholder.track).toBe(track);

		placeholder.requestFrame();
		expect(track.requestFrame).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS);
		expect(track.requestFrame).toHaveBeenCalledTimes(2);

		placeholder.stop();
		expect(track.stop).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS * 3);
		expect(track.requestFrame).toHaveBeenCalledTimes(2);
		placeholder.stop();
		expect(track.stop).toHaveBeenCalledTimes(1);
	});

	it('stops the frame timer when the track ends outside stop()', () => {
		vi.useFakeTimers();
		const {canvas, track} = fakeCanvas();
		createAudioSharePlaceholderVideo(() => canvas as never);
		expect(vi.getTimerCount()).toBe(1);
		track.readyState = 'ended';
		vi.advanceTimersByTime(AUDIO_SHARE_PLACEHOLDER_FRAME_INTERVAL_MS);
		expect(vi.getTimerCount()).toBe(0);
		expect(track.requestFrame).not.toHaveBeenCalled();
	});

	it('fails named when canvas capture is unavailable', () => {
		const {canvas} = fakeCanvas();
		canvas.captureStream = undefined as never;
		expect(() => createAudioSharePlaceholderVideo(() => canvas as never)).toThrow(
			/audio-share placeholder video unavailable/,
		);
		const noContext = fakeCanvas();
		noContext.canvas.getContext = vi.fn(() => null) as never;
		expect(() => createAudioSharePlaceholderVideo(() => noContext.canvas as never)).toThrow(
			/audio-share placeholder video unavailable/,
		);
	});

	it('fails closed when requestFrame is missing (captureStream(0) would stay frameless)', () => {
		const {canvas, track} = fakeCanvas();
		track.requestFrame = undefined as never;
		expect(() => createAudioSharePlaceholderVideo(() => canvas as never)).toThrow(
			/requestFrame missing/,
		);
		// The unusable track is not leaked live.
		expect(track.stop).toHaveBeenCalledTimes(1);
	});
});

describe('buildAudioSharePlaceholderPublishOptions', () => {
	it('publishes as ScreenShare in the screen_share stream under the marker name', () => {
		const options = buildAudioSharePlaceholderPublishOptions('音声共有: Speakers');
		expect(options.name).toBe('音声共有: Speakers');
		expect(options.source).toBe('screen_share');
		expect(options.stream).toBe('screen_share');
		expect(options.simulcast).toBe(false);
		expect(options.videoEncoding?.maxFramerate).toBe(1);
		expect(options.screenShareEncoding?.maxBitrate).toBeLessThanOrEqual(50_000);
	});
});
