// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	emptyVst3ScanCache,
	lookupVst3ScanCache,
	mergeVst3ScanCaches,
	parseVst3ScanCache,
	saveVst3ScanCache,
	storeVst3ScanCache,
	vst3RepointedPath,
	type Vst3ScanCache,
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

	it('a rescanned module is newest, not the cap-eviction victim', () => {
		const entries: Record<string, Vst3ScanCache['entries'][string]> = {};
		for (let i = 0; i < 4096; i++) {
			entries[`C:/VST3/M${i}.vst3`] = {path: `C:/VST3/M${i}.vst3`, size: 1, mtimeMs: 1, plugins};
		}
		const full: Vst3ScanCache = {version: 3, entries};
		// Store: rescan the oldest, then one new module.
		const stored = storeVst3ScanCache(
			storeVst3ScanCache(full, 'C:/VST3/M0.vst3', {size: 2, mtimeMs: 2}, plugins),
			'C:/VST3/New.vst3', {size: 1, mtimeMs: 1}, plugins,
		);
		expect(lookupVst3ScanCache(stored, 'C:/VST3/M0.vst3', {size: 2, mtimeMs: 2})).not.toBeNull();
		expect(lookupVst3ScanCache(stored, 'C:/VST3/M1.vst3', {size: 1, mtimeMs: 1})).toBeNull();
		// Merge: same via an overlay that produced M0 + New.
		const overlay = storeVst3ScanCache(
			storeVst3ScanCache(emptyVst3ScanCache(), 'C:/VST3/M0.vst3', {size: 2, mtimeMs: 2}, plugins),
			'C:/VST3/New.vst3', {size: 1, mtimeMs: 1}, plugins,
		);
		const merged = mergeVst3ScanCaches(full, overlay);
		expect(lookupVst3ScanCache(merged, 'C:/VST3/M0.vst3', {size: 2, mtimeMs: 2})).not.toBeNull();
		expect(lookupVst3ScanCache(merged, 'C:/VST3/M1.vst3', {size: 1, mtimeMs: 1})).toBeNull();
	});

	it('save reports failure instead of swallowing it', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vst3-cache-'));
		try {
			expect(saveVst3ScanCache(dir, emptyVst3ScanCache())).toBe(true);
			const file = path.join(dir, 'not-a-dir');
			fs.writeFileSync(file, 'x');
			expect(saveVst3ScanCache(file, emptyVst3ScanCache())).toBe(false);
		} finally {
			fs.rmSync(dir, {recursive: true, force: true});
		}
	});

	it('duplicate classId copies never move a still-catalogued slot', () => {
		const catalog = [
			{classId: 'AAA', path: 'C:/Old/WaveShell.vst3'},
			{classId: 'aaa', path: 'C:/VST3/WaveShell.vst3'},
		];
		expect(vst3RepointedPath({classId: 'aaa', path: 'C:/VST3/WaveShell.vst3'}, catalog)).toBeNull();
		// Vanished path still re-points; unknown/empty stays.
		expect(vst3RepointedPath({classId: 'aaa', path: 'D:/gone.vst3'}, catalog)).toBe('C:/Old/WaveShell.vst3');
		expect(vst3RepointedPath({classId: 'zzz', path: 'D:/gone.vst3'}, catalog)).toBeNull();
		expect(vst3RepointedPath({classId: null, path: 'D:/gone.vst3'}, catalog)).toBeNull();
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
		expect(resolveQualityTier({...settings, qualityTier: 'auto'})).toBe('low');
		expect(resolveQualityTier({...settings, qualityTier: 'auto'}, {cores: 16, totalRamGB: 32, gpuName: 'GeForce RTX', hwEncoder: true})).toBe('high');
		expect(resolveQualityTier({...settings, qualityTier: 'minimum'})).toBe('minimum');
	});

	it('minimum tier caps meter/preview/encode and queue', () => {
		const settings = {...defaultStudioProfile().settings, qualityTier: 'minimum' as const};
		const hooks = lowSpecHooks(settings);
		expect(hooks.effectiveTier).toBe('minimum');
		expect(hooks.meterFps).toBeLessThanOrEqual(10);
		expect(hooks.previewFps).toBe(5);
		expect(hooks.videoWidth).toBeLessThanOrEqual(854);
		expect(hooks.simulcastLayers).toBe(1);
		expect(hooks.pcmQueueCapBatches).toBe(30);
		expect(hooks.animationsEnabled).toBe(false);
	});

	it('meter fps is tier-owned, heavyEffectsOff kills decorative', () => {
		const settings = {
			...defaultStudioProfile().settings,
			qualityTier: 'high' as const,
			heavyEffectsOff: true,
		};
		const hooks = lowSpecHooks(settings, undefined, {cores: 16, totalRamGB: 32, gpuName: 'GeForce RTX', hwEncoder: true});
		// Meter fps is tier-owned fixed caps, not a profile setting.
		expect(hooks.meterFps).toBe(60);
		expect(hooks.animationsEnabled).toBe(false);
		expect(hooks.decorativeEffects).toBe(false);
	});

	it('auto-degraded override wins over resolved tier', () => {
		const settings = {
			...defaultStudioProfile().settings,
			qualityTier: 'high' as const,
		};
		const hw = {cores: 16, totalRamGB: 32, gpuName: 'GeForce RTX', hwEncoder: true};
		expect(lowSpecHooks(settings, 'low', hw).effectiveTier).toBe('low');
		// Software encoder caps balanced/low to minimum (existing rule).
		expect(lowSpecHooks(settings, 'low', {...hw, hwEncoder: false}).effectiveTier).toBe('minimum');
	});
});

describe('feedback cap across all gain stages (TS mirror)', () => {
	const route = (id: string, fromId: string, toId: string, gainDb: number) => ({
		id,
		fromId,
		toId,
		gainDb,
		enabled: true,
		muted: false,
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

	it('preFader tap no longer exists: fader gain counts in the loop total', () => {
		const routes = [
			{...route('r1', 'a', 'b', 0), preFader: true},
			{...route('r2', 'b', 'a', 0), preFader: true},
		];
		const gains = effectiveRouteGainsDb(routes, context);
		const tap = 12 + 20 * Math.log10(2);
		const total = (gains.get('r1') ?? 0) + (gains.get('r2') ?? 0) + 2 * tap;
		expect(total).toBeCloseTo(-12, 5);
	});
});

describe('render-loopback self-capture', () => {
	const routes = [
		{id: 'r1', fromId: 'input-1', toId: 'live-bus', gainDb: 0, enabled: true, muted: false},
		{id: 'r2', fromId: 'live-bus', toId: 'fluxer-live', gainDb: 0, enabled: true, muted: false},
	];
	const source = (inputKind: 'wasapi-loopback' | 'wasapi-process-loopback') => ({
		id: 'input-1',
		kind: 'mixer-input' as const,
		name: 'Input 1',
		enabled: true,
		deviceId: 'dev-1',
		channelPairStart: 0,
		inputKind,
	});

	it('detects wasapi-loopback reaching a destination, not process loopback', () => {
		expect(
			renderLoopbackSelfCapture({routes, sources: [source('wasapi-loopback')]}),
		).toBe(true);
		expect(
			renderLoopbackSelfCapture({routes, sources: [source('wasapi-process-loopback')]}),
		).toBe(false);
		// A render-loopback source whose routes never reach a
		// destination is not self-capture.
		expect(
			renderLoopbackSelfCapture({
				routes: [routes[0] as (typeof routes)[number]],
				sources: [source('wasapi-loopback')],
			}),
		).toBe(false);
	});

	it('legacy group-less wasapi on a capture endpoint is not self-capture', () => {
		expect(
			renderLoopbackSelfCapture({
				routes,
				sources: [{...source('wasapi-loopback'), name: 'In1', deviceName: 'Stereo Mix'}],
			}),
		).toBe(false);
		expect(
			renderLoopbackSelfCapture({
				routes,
				sources: [{...source('wasapi-loopback'), name: 'In1', deviceName: 'Speakers'}],
			}),
		).toBe(true);
	});

	it('validateRouting reports it and keeps the assignment', () => {
		const profile = defaultStudioProfile();
		const problems = validateRouting({
			...profile,
			sources: [...profile.sources, source('wasapi-loopback')],
			routes: routes.map((r) => ({...r, followMainPan: true, pan: 0})),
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
