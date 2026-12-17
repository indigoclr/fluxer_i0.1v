// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	clampRegionToFrame,
	createRegionCroppedTrack,
	formatRegionCropDiagnostics,
	getRegionCropDiagnostics,
	RegionCropFrameGate,
	REGION_CROP_BLACK_BADGE_AFTER_MS,
	regionCropBlackBadgeText,
} from './RegionCrop';

describe('drag-framed region crop', () => {
	it('maps normalized fractions onto native and downscaled frames alike', () => {
		const region = {
			enabled: true,
			x: 150,
			y: 75,
			width: 960,
			height: 540,
			normalized: {x: 0.078125, y: 75 / 1080, width: 0.5, height: 0.5},
		};
		expect(clampRegionToFrame(region, 1920, 1080)).toEqual({x: 150, y: 75, width: 960, height: 540});
		expect(clampRegionToFrame(region, 960, 540)).toEqual({x: 75, y: 37, width: 480, height: 270});
	});

	it('legacy numeric regions stay in frame pixels and fail closed outside', () => {
		const legacy = {enabled: true, x: 10, y: 20, width: 640, height: 360};
		expect(clampRegionToFrame(legacy, 1920, 1080)).toEqual({x: 10, y: 20, width: 640, height: 360});
		expect(clampRegionToFrame({...legacy, x: 5000}, 1920, 1080)).toBeNull();
	});

	it('intersects a negative origin instead of shifting into unselected area', () => {
		// Selected x -100..540 / y -20..340: only the part inside
		// the frame may be shared. Clamping the origin alone kept
		// the full 640x360 and broadcast 100 px the user never
		// framed on the right (and 20 px below).
		expect(clampRegionToFrame({enabled: true, x: -100, y: -20, width: 640, height: 360}, 1920, 1080)).toEqual({
			x: 0,
			y: 0,
			width: 540,
			height: 340,
		});
		// Entirely off-frame on the negative side fails closed,
		// never a full-size region pinned to the edge.
		expect(clampRegionToFrame({enabled: true, x: -640, y: 0, width: 640, height: 360}, 1920, 1080)).toBeNull();
		expect(clampRegionToFrame({enabled: true, x: 0, y: -400, width: 640, height: 360}, 1920, 1080)).toBeNull();
		// Same intersection through normalized fractions.
		expect(
			clampRegionToFrame(
				{enabled: true, x: 0, y: 0, width: 960, height: 540, normalized: {x: -0.1, y: 0, width: 0.5, height: 0.5}},
				1920,
				1080,
			),
		).toEqual({x: 0, y: 0, width: 768, height: 540});
	});

	it('fails closed on non-finite region numbers', () => {
		// NaN < 16 is false, so the old minimum check let a NaN
		// rectangle through as if it were a valid crop.
		const base = {enabled: true, x: 0, y: 0, width: 640, height: 360};
		expect(clampRegionToFrame({...base, x: Number.NaN}, 1920, 1080)).toBeNull();
		expect(clampRegionToFrame({...base, width: Number.NaN}, 1920, 1080)).toBeNull();
		expect(clampRegionToFrame({...base, height: Number.POSITIVE_INFINITY}, 1920, 1080)).toBeNull();
	});
});

/** Fake DOM/track harness for the cropped canvas pipeline. */
function fakeRegionShare(frameWidth = 1920, frameHeight = 1080) {
	const rafCallbacks = new Map<number, () => void>();
	let nextRaf = 1;
	vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
		const id = nextRaf++;
		rafCallbacks.set(id, cb);
		return id;
	});
	vi.stubGlobal('cancelAnimationFrame', (id: number) => rafCallbacks.delete(id));
	vi.stubGlobal(
		'MediaStream',
		class {
			constructor(readonly tracks: unknown[]) {}
		},
	);
	const makeTrack = () => {
		const track = new EventTarget() as EventTarget & Record<string, unknown>;
		track.readyState = 'live';
		track.muted = false;
		track.contentHint = '';
		track.getSettings = () => ({width: frameWidth, height: frameHeight});
		track.stop = vi.fn(() => {
			track.readyState = 'ended';
		});
		return track;
	};
	const source = makeTrack();
	const cropped = makeTrack();
	const context = {fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn()};
	const canvas = {
		width: 0,
		height: 0,
		getContext: vi.fn(() => context),
		captureStream: vi.fn(() => ({getVideoTracks: () => [cropped]})),
	};
	const video = {
		muted: false,
		playsInline: false,
		srcObject: null as unknown,
		readyState: 4,
		videoWidth: frameWidth,
		videoHeight: frameHeight,
		play: vi.fn(() => Promise.resolve()),
		pause: vi.fn(),
	};
	vi.stubGlobal('document', {
		createElement: (tag: string) => (tag === 'video' ? video : canvas),
	});
	const tick = () => {
		const pending = [...rafCallbacks.values()];
		rafCallbacks.clear();
		for (const cb of pending) cb();
	};
	return {source, cropped, context, canvas, video, tick};
}

describe('region crop mid-share fail-closed (no frozen frame)', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('start invalid throws instead of publishing anything', () => {
		const {source, canvas} = fakeRegionShare();
		expect(() =>
			createRegionCroppedTrack(source as never, {enabled: true, x: 5000, y: 0, width: 640, height: 360}, 30),
		).toThrow(/範囲取り込みを適用できません/);
		expect(canvas.captureStream).not.toHaveBeenCalled();
	});

	it('crop null mid-share paints black, persists named, then auto-recovers', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, cropped, context, canvas, video, tick} = fakeRegionShare();
		const track = createRegionCroppedTrack(
			source as never,
			{enabled: true, x: 1000, y: 0, width: 640, height: 360},
			30,
		);
		expect(track).toBe(cropped);
		// Explicit black before the first real frame.
		expect(context.fillRect).toHaveBeenCalledWith(0, 0, 640, 360);
		tick();
		expect(context.drawImage).toHaveBeenCalledTimes(1);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'live', liveFrameCount: 1});

		// Display shrinks under the legacy-pixel region: crop null.
		video.videoWidth = 800;
		video.videoHeight = 600;
		context.drawImage.mockClear();
		context.fillRect.mockClear();
		tick();
		// Black painted, no draw, geometry kept, track stays live.
		expect(context.drawImage).not.toHaveBeenCalled();
		expect(context.fillRect).toHaveBeenCalledWith(0, 0, 640, 360);
		expect(canvas.width).toBe(640);
		expect(cropped.readyState).toBe('live');
		expect(getRegionCropDiagnostics()).toMatchObject({
			state: 'black-crop-invalid',
			invalidEntryCount: 1,
			blackFrameCount: 1,
			lastInvalidReason: 'crop-out-of-frame',
		});
		// Persistent invalid: black every frame, entry counted once.
		tick();
		expect(context.fillRect).toHaveBeenCalledTimes(2);
		expect(getRegionCropDiagnostics()).toMatchObject({invalidEntryCount: 1, blackFrameCount: 2});

		// Valid again: same share recovers by itself.
		video.videoWidth = 1920;
		video.videoHeight = 1080;
		tick();
		expect(context.drawImage).toHaveBeenCalledTimes(1);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'live', recoveryCount: 1});
		track.stop();
	});

	it('source frame unavailable (muted / no frame) paints black, never frozen', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, context, video, tick} = fakeRegionShare();
		const track = createRegionCroppedTrack(source as never, {enabled: true, x: 0, y: 0, width: 640, height: 360}, 30);
		video.readyState = 0;
		video.videoWidth = 0;
		context.fillRect.mockClear();
		tick();
		expect(context.drawImage).not.toHaveBeenCalled();
		expect(context.fillRect).toHaveBeenCalledWith(0, 0, 640, 360);
		expect(getRegionCropDiagnostics()).toMatchObject({
			state: 'black-source-unavailable',
			lastInvalidReason: 'source-frame-unavailable',
			recoveryCount: 0,
		});
		video.readyState = 4;
		video.videoWidth = 1920;
		tick();
		expect(context.drawImage).toHaveBeenCalledTimes(1);
		// First live frame is not a "recovery".
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'live', recoveryCount: 0});
		source.muted = true;
		context.drawImage.mockClear();
		tick();
		expect(context.drawImage).not.toHaveBeenCalled();
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'black-source-unavailable'});
		source.muted = false;
		tick();
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'live', recoveryCount: 1});
		track.stop();
	});

	it('NaN region mid-share fails closed to black', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, context, tick} = fakeRegionShare();
		const region = {enabled: true, x: 0, y: 0, width: 640, height: 360};
		const track = createRegionCroppedTrack(source as never, region, 30);
		tick();
		expect(context.drawImage).toHaveBeenCalledTimes(1);
		region.x = Number.NaN;
		context.drawImage.mockClear();
		context.fillRect.mockClear();
		tick();
		expect(context.drawImage).not.toHaveBeenCalled();
		expect(context.fillRect).toHaveBeenCalledWith(0, 0, 640, 360);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'black-crop-invalid'});
		track.stop();
	});

	it('display change to a still-valid size re-crops without black', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, context, canvas, video, tick} = fakeRegionShare();
		const track = createRegionCroppedTrack(
			source as never,
			{enabled: true, x: 0, y: 0, width: 960, height: 540, normalized: {x: 0, y: 0, width: 0.5, height: 0.5}},
			30,
		);
		tick();
		expect(canvas.width).toBe(960);
		video.videoWidth = 1280;
		video.videoHeight = 720;
		context.fillRect.mockClear();
		tick();
		expect(canvas.width).toBe(640);
		expect(canvas.height).toBe(360);
		expect(context.fillRect).not.toHaveBeenCalled();
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'live', blackFrameCount: 0});
		track.stop();
	});

	it('source ended during invalid ends the share explicitly', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, cropped, context, video, tick} = fakeRegionShare();
		const track = createRegionCroppedTrack(
			source as never,
			{enabled: true, x: 1000, y: 0, width: 640, height: 360},
			30,
		);
		tick();
		video.videoWidth = 800;
		tick();
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'black-crop-invalid'});
		const ended = vi.fn();
		cropped.addEventListener('ended', ended);
		source.readyState = 'ended';
		source.dispatchEvent(new Event('ended'));
		expect(cropped.readyState).toBe('ended');
		expect(ended).toHaveBeenCalledTimes(1);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'ended-source', sourceEndedCount: 1});
		context.fillRect.mockClear();
		context.drawImage.mockClear();
		tick();
		expect(context.fillRect).not.toHaveBeenCalled();
		expect(context.drawImage).not.toHaveBeenCalled();
		expect(track.readyState).toBe('ended');
	});

	it('stop during invalid stops source and loop; late source end does not flip state', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, context, video, tick} = fakeRegionShare();
		const track = createRegionCroppedTrack(
			source as never,
			{enabled: true, x: 1000, y: 0, width: 640, height: 360},
			30,
		);
		tick();
		video.videoWidth = 800;
		tick();
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'black-crop-invalid'});
		track.stop();
		expect(source.stop).toHaveBeenCalledTimes(1);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'stopped', sourceEndedCount: 0});
		context.fillRect.mockClear();
		tick();
		expect(context.fillRect).not.toHaveBeenCalled();
		source.dispatchEvent(new Event('ended'));
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'stopped', sourceEndedCount: 0});
	});

	it('published track ending outside stop() releases the source', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const {source, cropped, tick} = fakeRegionShare();
		createRegionCroppedTrack(source as never, {enabled: true, x: 0, y: 0, width: 640, height: 360}, 30);
		tick();
		cropped.readyState = 'ended';
		tick();
		expect(source.stop).toHaveBeenCalledTimes(1);
		expect(getRegionCropDiagnostics()).toMatchObject({state: 'stopped'});
	});
});

describe('region crop sender badge + fixed diagnostics line', () => {
	it('badge waits for sustained black, names the reason, and clears on recovery/end', () => {
		let now = 0;
		const gate = new RegionCropFrameGate(() => now);
		const crop = {x: 0, y: 0, width: 640, height: 360};
		// Start transient: black-source-unavailable before the
		// first live frame must not flash the badge.
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		now += REGION_CROP_BLACK_BADGE_AFTER_MS;
		// Still never live after the threshold: receivers really
		// see black, so the sender is told.
		expect(regionCropBlackBadgeText(gate.snapshot())).toBe('範囲共有 黒画面（映像なし）');
		gate.observe(crop, true);
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		// Mid-share crop invalid: badge only once sustained.
		gate.observe(null, true);
		expect(gate.snapshot().state).toBe('black-crop-invalid');
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		now += REGION_CROP_BLACK_BADGE_AFTER_MS - 1;
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		now += 1;
		expect(regionCropBlackBadgeText(gate.snapshot())).toBe('範囲共有 黒画面（範囲外）');
		// Recovery and end both clear it; no share, no badge.
		gate.observe(crop, true);
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		gate.observe(null, false);
		now += REGION_CROP_BLACK_BADGE_AFTER_MS;
		expect(regionCropBlackBadgeText(gate.snapshot())).toBe('範囲共有 黒画面（映像なし）');
		gate.markSourceEnded();
		now += REGION_CROP_BLACK_BADGE_AFTER_MS;
		expect(regionCropBlackBadgeText(gate.snapshot())).toBeNull();
		expect(regionCropBlackBadgeText(null)).toBeNull();
	});

	it('diagnostics line is one fixed row in every state with counters named', () => {
		let now = 0;
		const gate = new RegionCropFrameGate(() => now);
		const crop = {x: 0, y: 0, width: 640, height: 360};
		const lines = [
			formatRegionCropDiagnostics(null),
			formatRegionCropDiagnostics(gate.snapshot()),
		];
		gate.observe(crop, true);
		lines.push(formatRegionCropDiagnostics(gate.snapshot()));
		gate.observe(null, true);
		lines.push(formatRegionCropDiagnostics(gate.snapshot()));
		gate.markStopped();
		lines.push(formatRegionCropDiagnostics(gate.snapshot()));
		// Fixed row count: exactly one line whatever the state.
		for (const line of lines) expect(line.split('\n')).toHaveLength(1);
		expect(lines[0]).toBe('範囲共有: 未実施');
		expect(lines[2]).toContain('正常（live）');
		expect(lines[3]).toContain('黒画面（範囲外）（black-crop-invalid）');
		expect(lines[3]).toContain('黒画面1フレーム・範囲外遷移1回・復帰0回・ソース終了0回');
		expect(lines[4]).toContain('停止（stopped）');
	});
});
