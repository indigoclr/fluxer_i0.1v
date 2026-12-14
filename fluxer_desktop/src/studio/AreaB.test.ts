// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	emptyVst3ScanCache,
	lookupVst3ScanCache,
	mergeVst3ScanCaches,
	parseVst3ScanCache,
	storeVst3ScanCache,
} from './Vst3Host';
import {lowSpecHooks, resolveQualityTier} from './QualityTier';
import {defaultStudioProfile} from './Types';
import {
	effectiveRouteGainsDb,
	renderLoopbackSelfCapture,
	validateRouting,
} from './Mixer';
import {DriftController, StereoResampler} from './Resampler';

describe('vst3 scan cache (path+size+mtime)', () => {
	const plugins = [
		{
			id: 'vst3:C:/VST3/WaveShell.vst3:aaa',
			name: 'Waves A',
			path: 'C:/VST3/WaveShell.vst3',
			classId: 'aaa',
			isWaveShell: true,
		},
		{
			id: 'vst3:C:/VST3/WaveShell.vst3:bbb',
			name: 'Waves B',
			path: 'C:/VST3/WaveShell.vst3',
			classId: 'bbb',
			isWaveShell: true,
		},
	];

	it('hits on identical fingerprint and keeps WaveShell classes', () => {
		const cache = storeVst3ScanCache(
			emptyVst3ScanCache(),
			'C:/VST3/WaveShell.vst3',
			{size: 1000, mtimeMs: 42},
			plugins,
		);
		const hit = lookupVst3ScanCache(cache, 'C:/VST3/WaveShell.vst3', {size: 1000, mtimeMs: 42});
		expect(hit?.plugins).toHaveLength(2);
		expect(hit?.plugins[1]?.classId).toBe('bbb');
	});

	it('misses on size or mtime change', () => {
		const cache = storeVst3ScanCache(
			emptyVst3ScanCache(),
			'C:/VST3/WaveShell.vst3',
			{size: 1000, mtimeMs: 42},
			plugins,
		);
		expect(lookupVst3ScanCache(cache, 'C:/VST3/WaveShell.vst3', {size: 1001, mtimeMs: 42})).toBeNull();
		expect(lookupVst3ScanCache(cache, 'C:/VST3/WaveShell.vst3', {size: 1000, mtimeMs: 43})).toBeNull();
		expect(lookupVst3ScanCache(cache, 'C:/VST3/Other.vst3', {size: 1000, mtimeMs: 42})).toBeNull();
		expect(lookupVst3ScanCache(cache, 'C:/VST3/WaveShell.vst3', null)).toBeNull();
	});

	it('merge keeps concurrent entries and lets the overlay win per module', () => {
		const base = storeVst3ScanCache(
			storeVst3ScanCache(emptyVst3ScanCache(), 'C:/VST3/A.vst3', {size: 1, mtimeMs: 1}, plugins),
			'C:/VST3/B.vst3',
			{size: 2, mtimeMs: 2},
			plugins,
		);
		// A concurrent scan that only produced B (newer fingerprint)
		// must not erase A when it persists.
		const overlay = storeVst3ScanCache(
			emptyVst3ScanCache(),
			'C:/VST3/B.vst3',
			{size: 3, mtimeMs: 3},
			plugins,
		);
		const merged = mergeVst3ScanCaches(base, overlay);
		expect(lookupVst3ScanCache(merged, 'C:/VST3/A.vst3', {size: 1, mtimeMs: 1})).not.toBeNull();
		expect(lookupVst3ScanCache(merged, 'C:/VST3/B.vst3', {size: 3, mtimeMs: 3})).not.toBeNull();
		expect(lookupVst3ScanCache(merged, 'C:/VST3/B.vst3', {size: 2, mtimeMs: 2})).toBeNull();
	});

	it('corrupt cache parses to empty', () => {
		expect(parseVst3ScanCache(null).entries).toEqual({});
		expect(parseVst3ScanCache('nope').entries).toEqual({});
		expect(parseVst3ScanCache({version: 99, entries: {}}).entries).toEqual({});
		expect(parseVst3ScanCache({version: 1, entries: {x: {bad: true}}}).entries).toEqual({});
	});
});

describe('low-spec hooks', () => {
	it('undetected auto starts low, fixed tier wins', () => {
		const settings = defaultStudioProfile().settings;
		expect(resolveQualityTier({...settings, qualityTier: 'auto', machineDetected: false})).toBe('low');
		expect(resolveQualityTier({...settings, qualityTier: 'minimum', machineDetected: false})).toBe('minimum');
	});

	it('minimum tier caps meter/preview/encode and queue', () => {
		const settings = {...defaultStudioProfile().settings, qualityTier: 'minimum' as const};
		const hooks = lowSpecHooks(settings);
		expect(hooks.effectiveTier).toBe('minimum');
		expect(hooks.meterFps).toBeLessThanOrEqual(10);
		expect(hooks.previewFps).toBe(5);
		expect(hooks.sceneWidth).toBeLessThanOrEqual(854);
		expect(hooks.simulcastLayers).toBe(1);
		expect(hooks.pcmQueueCapBatches).toBe(30);
		expect(hooks.animationsEnabled).toBe(false);
	});

	it('meter fps is tier-owned, heavyEffectsOff kills decorative', () => {
		const settings = {
			...defaultStudioProfile().settings,
			qualityTier: 'high' as const,
			meterFps: 5,
			heavyEffectsOff: true,
		};
		const hooks = lowSpecHooks(settings);
		// Stored 5 (older slower table / hand edit) does not pin the
		// meters: the high tier rate applies, tier is the CPU guard.
		expect(hooks.meterFps).toBe(60);
		expect(hooks.animationsEnabled).toBe(false);
		expect(hooks.decorativeEffects).toBe(false);
	});

	it('auto-degraded override wins over resolved tier', () => {
		const settings = {
			...defaultStudioProfile().settings,
			qualityTier: 'high' as const,
			detectedHwEncoder: true,
		};
		expect(lowSpecHooks(settings, 'low').effectiveTier).toBe('low');
		// Software encoder caps balanced/low to minimum (existing rule).
		expect(
			lowSpecHooks({...settings, detectedHwEncoder: false}, 'low').effectiveTier,
		).toBe('minimum');
	});
});

describe('feedback cap across all gain stages (TS mirror)', () => {
	const route = (id: string, fromId: string, toId: string, gainDb: number, preFader = false) => ({
		id,
		fromId,
		toId,
		gainDb,
		enabled: true,
		muted: false,
		preFader,
	});
	const context = {
		strips: [
			{sourceId: 'a', gainDb: 12, preampPercent: 200},
			{sourceId: 'b', gainDb: 12, preampPercent: 200},
		],
		buses: [],
	};

	it('total loop gain stays <= -12 dB with +12 faders and 200% preamps', () => {
		const routes = [route('r1', 'a', 'b', 12), route('r2', 'b', 'a', 12)];
		const gains = effectiveRouteGainsDb(routes, context);
		const tap = 12 + 20 * Math.log10(2);
		const total = (gains.get('r1') ?? 0) + (gains.get('r2') ?? 0) + 2 * tap;
		expect(total).toBeLessThanOrEqual(-12 + 1e-9);
	});

	it('pre-fader sends exclude fader gain from the loop total', () => {
		const routes = [route('r1', 'a', 'b', 0, true), route('r2', 'b', 'a', 0, true)];
		const gains = effectiveRouteGainsDb(routes, context);
		const tap = 20 * Math.log10(2);
		const total = (gains.get('r1') ?? 0) + (gains.get('r2') ?? 0) + 2 * tap;
		expect(total).toBeCloseTo(-12, 5);
	});
});

describe('render-loopback self-capture', () => {
	const routes = [
		{id: 'r1', fromId: 'daw-share', toId: 'live-bus', gainDb: 0, enabled: true, muted: false},
		{id: 'r2', fromId: 'live-bus', toId: 'fluxer-live', gainDb: 0, enabled: true, muted: false},
	];

	it('detects wasapi-loopback reaching a destination, not process loopback', () => {
		expect(
			renderLoopbackSelfCapture({routes, dawShare: {inputKind: 'wasapi-loopback'}}),
		).toBe(true);
		expect(
			renderLoopbackSelfCapture({routes, dawShare: {inputKind: 'process-loopback'}}),
		).toBe(false);
	});

	it('validateRouting reports it and keeps the assignment', () => {
		const profile = defaultStudioProfile();
		const problems = validateRouting({
			...profile,
			routes: routes.map((r) => ({...r, preFader: false, followMainPan: true, pan: 0})),
			dawShare: {...profile.dawShare, inputKind: 'wasapi-loopback'},
		});
		expect(problems.some((p) => p.kind === 'render-loopback-self-capture')).toBe(true);
	});
});

describe('clock drift correction (TS mirror)', () => {
	it('controller primes then corrects both directions', () => {
		const drift = new DriftController(960);
		expect(drift.update(100)).toBe(0);
		expect(drift.update(960)).toBe(0);
		let ppm = 0;
		for (let i = 0; i < 200; i++) ppm = drift.update(1200);
		expect(ppm).toBeGreaterThan(500);
		for (let i = 0; i < 400; i++) ppm = drift.update(720);
		expect(ppm).toBeLessThan(-500);
	});

	it('resampler drift changes frame count at 48 kHz', () => {
		const input = new Float32Array(48000 * 2);
		const plain = new StereoResampler(48000).process(input);
		const drifted = new StereoResampler(48000);
		drifted.setDriftPpm(2000);
		const corrected = drifted.process(input);
		expect(plain.length).toBe(input.length);
		expect(corrected.length).toBeLessThan(plain.length);
	});
});
