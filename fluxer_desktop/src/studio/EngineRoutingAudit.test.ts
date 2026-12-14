// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {effectiveRouteGainsDb, FEEDBACK_LOOP_GAIN_CAP_DB, mixStrips, validateRouting} from './Mixer';
import {migrateStudioProfile} from './ProfileStore';
import {defaultStudioProfile, type ChannelStrip} from './Types';
import {isWaveShellModule, vst3BlacklistKey, Vst3Blacklist} from './Vst3Host';

const route = (id: string, fromId: string, toId: string, gainDb: number) => ({
	id,
	fromId,
	toId,
	enabled: true,
	gainDb,
});

describe('feedback cap: longer cycles and parallel routes (TS mirror)', () => {
	it('caps a square cycle hidden by silent chords', () => {
		const routes = [
			route('ab', 'a', 'b', 12),
			route('bc', 'b', 'c', 12),
			route('cd', 'c', 'd', 12),
			route('da', 'd', 'a', 12),
			route('bd', 'b', 'd', -60),
			route('db', 'd', 'b', -60),
		];
		const buses = ['a', 'b', 'c', 'd'].map((id) => ({id, gainDb: 12, preampPercent: 200}));
		const gains = effectiveRouteGainsDb(routes, {strips: [], buses});
		// Each leg tap is +18 dB (200% preamp + 12 dB fader).
		const squareTotal = ['ab', 'bc', 'cd', 'da'].reduce(
			(sum, id) => sum + (gains.get(id) ?? 0) + 18,
			0,
		);
		expect(squareTotal).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);
	});

	it('caps parallel sends by their coherent sum', () => {
		const routes = [route('p1', 'a', 'b', 12), route('p2', 'a', 'b', 12), route('back', 'b', 'a', 12)];
		const buses = [
			{id: 'a', gainDb: 12, preampPercent: 200},
			{id: 'b', gainDb: 12, preampPercent: 200},
		];
		const gains = effectiveRouteGainsDb(routes, {strips: [], buses});
		const parallelLinear = ['p1', 'p2'].reduce(
			(sum, id) => sum + 10 ** ((gains.get(id) ?? -120) / 20),
			0,
		);
		const total = 20 * Math.log10(parallelLinear) + 18 + (gains.get('back') ?? 0) + 18;
		expect(total).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);
	});

	it('self-capture cap covers downstream bus and master stages', () => {
		const routes = [route('r1', 'daw-share', 'live-bus', 12), route('r2', 'live-bus', 'fluxer-live', 12)];
		const gains = effectiveRouteGainsDb(routes, {
			strips: [{sourceId: 'daw-share', gainDb: 0, preampPercent: 100}],
			buses: [{id: 'live-bus', gainDb: 12, preampPercent: 200}],
			dawShare: {
				inputKind: 'wasapi-loopback',
				inputs: [{inputKind: 'wasapi-loopback'}],
			},
			settings: {masterGainDb: 12}, // legacy output preamp ignored
		});
		const downstream = 18 + 12 + 12; // legacy output preamp ignored
		expect((gains.get('r1') ?? 0) + downstream).toBeLessThanOrEqual(
			FEEDBACK_LOOP_GAIN_CAP_DB + 0.01,
		);
	});
});

describe('mixStrips track-off / solo-safe parity', () => {
	const strip = (over: Partial<ChannelStrip>): ChannelStrip =>
		({
			sourceId: 'x',
			gainDb: 0,
			muted: false,
			solo: false,
			pan: 0,
			monitor: false,
			monitorGainDb: 0,
			busAssignment: 'mix',
			...over,
		}) as ChannelStrip;
	const buf = new Float32Array([0.5, 0.5]);

	it('inactive strip is silent and does not trigger solo', () => {
		const out = mixStrips(
			[
				{strip: strip({sourceId: 'off', solo: true, inactive: true}), buffer: buf},
				{strip: strip({sourceId: 'on'}), buffer: buf},
			],
			1,
		);
		expect(out[0]).toBeCloseTo(0.5);
	});

	it('solo-safe strip stays audible under solo', () => {
		const out = mixStrips(
			[
				{strip: strip({sourceId: 'solo', solo: true}), buffer: buf},
				{strip: {...strip({sourceId: 'safe'}), soloSafe: true}, buffer: buf},
				{strip: strip({sourceId: 'other'}), buffer: buf},
			],
			1,
		);
		expect(out[0]).toBeCloseTo(1.0);
	});
});

describe('profile migration corruption hardening', () => {
	it('dedupes strips/buses, renames duplicate slot/route ids, clamps numbers', () => {
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			strips: [
				{...base.strips[0], gainDb: 9999, pan: 'loud', muted: 'yes'},
				{...base.strips[0], gainDb: -6},
			],
			buses: [base.buses[0], base.buses[0]],
			routes: [
				{id: 'r', fromId: 'voice-mic', toId: 'fluxer-voice', enabled: true, gainDb: 999},
				{id: 'r', fromId: 'daw-share', toId: 'live-bus', enabled: 'yes', gainDb: Number.NaN},
				{id: 'bad', fromId: '', toId: 'live-bus', enabled: true, gainDb: 0},
			],
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					{
						id: 's',
						name: 'A',
						path: 'C:/a.vst3',
						classId: 'AAA',
						enabled: true,
						bypassed: false,
						stateBase64: null,
					},
					{
						id: 's',
						name: 'B',
						path: 'C:/b.vst3',
						classId: 'BBB',
						enabled: 'yes',
						bypassed: 'yes',
						stateBase64: null,
					},
				],
			},
			settings: {...base.settings, gateInsertMigrated: true},
		});
		expect(migrated.strips).toHaveLength(1);
		expect(migrated.strips[0]?.gainDb).toBe(12);
		expect(migrated.strips[0]?.pan).toBe(0);
		expect(migrated.strips[0]?.muted).toBe(false);
		expect(migrated.buses).toHaveLength(1);
		expect(migrated.routes.map((r) => r.id)).toEqual(['r', 'r-2']);
		expect(migrated.routes[0]?.gainDb).toBe(12);
		expect(migrated.routes[1]?.gainDb).toBe(0);
		expect(migrated.voiceFx.vst3Slots.map((slot) => slot.id)).toEqual(['s', 's-2']);
		expect(migrated.voiceFx.vst3Slots[1]?.enabled).toBe(true);
		expect(migrated.voiceFx.vst3Slots[1]?.bypassed).toBe(false);
	});
});

describe('WaveShell blacklist keying', () => {
	it('keys by class + module for Windows paths on any host', () => {
		const shell = 'C:\\Program Files\\Common Files\\VST3\\WaveShell1-VST3 15.0_x64.vst3';
		expect(isWaveShellModule(shell)).toBe(true);
		expect(vst3BlacklistKey({classId: 'BAD', path: shell})).toBe(
			'BAD|waveshell1-vst3 15.0_x64.vst3',
		);
		const blacklist = new Vst3Blacklist(['BAD|waveshell1-vst3 15.0_x64.vst3']);
		const slot = (classId: string) =>
			({
				id: classId,
				name: classId,
				path: shell,
				classId,
				enabled: true,
				bypassed: false,
				stateBase64: null,
			}) as never;
		expect(blacklist.has(slot('BAD'))).toBe(true);
		expect(blacklist.has(slot('GOOD'))).toBe(false);
	});
});

describe('validateRouting destination-as-source', () => {
	it('flags a route starting at a destination instead of dropping it silently', () => {
		const base = defaultStudioProfile();
		const problems = validateRouting({
			...base,
			routes: [
				...base.routes,
				{id: 'x', fromId: 'fluxer-live', toId: 'live-bus', enabled: true, gainDb: 0},
			],
		});
		expect(problems.some((problem) => problem.routeId === 'x')).toBe(true);
	});
});
