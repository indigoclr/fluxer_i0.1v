// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ProfileStore / Types / Mixer differential audit (2026-12-15):
 * closed-record normalization, measured caps with warn/clamp,
 * cross-chain slot-id uniqueness, soloSafe validation, and the
 * TS/Rust self-capture differentials (render-loopback group,
 * monitor terminal, unset Out, coherent count per input).
 */

import {describe, expect, it, vi} from 'vitest';
import {
	anyRouteReachesMaster,
	effectiveRouteGainsDb,
	FEEDBACK_LOOP_GAIN_CAP_DB,
	renderLoopbackSelfCapture,
	validateRouting,
} from './Mixer';
import {migrateStudioProfile} from './ProfileStore';
import {
	defaultStudioProfile,
	MAX_BLACKLIST_ENTRIES,
	MAX_BUSES,
	MAX_MIXER_INPUTS,
	MAX_PLUGIN_STATE_BASE64_CHARS,
	MAX_ROUTES,
	MAX_SOURCES,
	MAX_STRIPS,
	VOICE_INSERT_CAPACITY,
	type StudioDestinationId,
} from './Types';

function rawProfile(mutate: (raw: Record<string, any>) => void): Record<string, any> {
	const raw = structuredClone(defaultStudioProfile()) as unknown as Record<string, any>;
	mutate(raw);
	return raw;
}

describe('closed-record normalization', () => {
	it('unknown keys do not survive in source/strip/bus/route/slot/settings/voiceFx/preset', () => {
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.sources[0].bogusKey = 1;
			raw.sources[0].mono = true;
			raw.sources[0].trackName = 'legacy';
			raw.strips[0].bogusKey = 2;
			raw.buses[0].bogusKey = 3;
			raw.routes[0].bogusKey = 4;
			raw.routes[0].tap = 'pre';
			raw.settings.bogusKey = 5;
			raw.voiceFx.bogusKey = 6;
			raw.voiceFx.dryWet = 0.5;
			raw.settings.mixerPresets = [{name: 'p', stripsJson: '[]', bogusKey: 7}];
			raw.voiceFx.vst3Slots = [{
				id: 's1', name: 'Plug', enabled: true, bypassed: false,
				classId: 'abc', path: 'C:/p.vst3', stateBase64: null, bogusKey: 8,
			}];
		}));
		expect(migrated.sources[0]).not.toHaveProperty('bogusKey');
		expect(migrated.sources[0]).not.toHaveProperty('mono');
		expect(migrated.sources[0]).not.toHaveProperty('trackName');
		expect(migrated.strips[0]).not.toHaveProperty('bogusKey');
		expect(migrated.buses[0]).not.toHaveProperty('bogusKey');
		expect(migrated.routes[0]).not.toHaveProperty('bogusKey');
		expect(migrated.routes[0]).not.toHaveProperty('tap');
		expect(migrated.settings).not.toHaveProperty('bogusKey');
		expect(migrated.voiceFx).not.toHaveProperty('bogusKey');
		expect(migrated.voiceFx).not.toHaveProperty('dryWet');
		// Abolished presets: saved data preserved exactly, unwired.
		expect(migrated.settings.mixerPresets?.[0]).toEqual({name: 'p', stripsJson: '[]', bogusKey: 7});
		expect(migrated.voiceFx.vst3Slots[0]).not.toHaveProperty('bogusKey');
	});

	it('standardMicSync proof survives closed-record normalization; malformed proof is dropped to null', () => {
		const proof = {standardDeviceId: 'browser-1', studioDeviceId: 'wasapi-1', groupId: 'group-1'};
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.voiceFx.inputDeviceId = 'wasapi-1';
			raw.voiceFx.standardMicSync = {...proof, bogusKey: 9};
		}));
		expect(migrated.voiceFx.standardMicSync).toEqual(proof);
		const malformed = migrateStudioProfile(rawProfile((raw) => {
			raw.voiceFx.standardMicSync = {standardDeviceId: '', studioDeviceId: 'wasapi-1', groupId: 3};
		}));
		expect(malformed.voiceFx.standardMicSync).toBeNull();
		const absent = migrateStudioProfile(rawProfile(() => undefined));
		expect(absent.voiceFx).not.toHaveProperty('standardMicSync');
		// A proof naming a different studio device than the
		// current voiceFx.inputDeviceId is stale evidence
		// (device changed without rewriting the proof, e.g. a
		// mixer pick or a stale-draft whole save): dropped to
		// null so no passive verification can fall back on it.
		const stale = migrateStudioProfile(rawProfile((raw) => {
			raw.voiceFx.inputDeviceId = 'wasapi-2';
			raw.voiceFx.standardMicSync = proof;
		}));
		expect(stale.voiceFx.standardMicSync).toBeNull();
		const unset = migrateStudioProfile(rawProfile((raw) => {
			raw.voiceFx.inputDeviceId = null;
			raw.voiceFx.standardMicSync = proof;
		}));
		expect(unset.voiceFx.standardMicSync).toBeNull();
	});

	it('multiple saved mains normalize to one; extras demoted and disabled', () => {
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.routes = [
				{id: 'm1', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
				{id: 'm2', fromId: 'input-1', toId: 'bus-1', enabled: true, gainDb: -3, mainOutput: true},
			];
		}));
		const mains = migrated.routes.filter((route) => route.fromId === 'input-1' && route.mainOutput);
		expect(mains).toHaveLength(1);
		expect(migrated.routes.find((route) => route.id === 'm2')).toMatchObject({
			mainOutput: false,
			enabled: false,
			gainDb: -3,
		});
	});

	it('soloSafe validates as strict boolean', () => {
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.strips[0].soloSafe = 'yes';
			raw.buses[0].soloSafe = true;
		}));
		expect(migrated.strips[0]?.soloSafe).toBe(false);
		expect(migrated.buses[0]?.soloSafe).toBe(true);
	});
});

describe('caps warn and clamp consistently', () => {
	it('voice inserts clamp to 16 with warnings; legacy master inserts preserved unrouted', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const slot = (id: string) => ({
				id, name: 'Plug', enabled: true, bypassed: false,
				classId: 'abc', path: 'C:/p.vst3', stateBase64: null,
			});
			const migrated = migrateStudioProfile(rawProfile((raw) => {
				raw.voiceFx.vst3Slots = Array.from({length: 20}, (_, i) => slot(`v${i}`));
				raw.masterInserts = Array.from({length: 8}, (_, i) => slot(`m${i}`));
			}));
			expect(migrated.voiceFx.vst3Slots).toHaveLength(VOICE_INSERT_CAPACITY);
			expect(migrated.masterInserts).toHaveLength(8); // preserved, never displayed/routed
			expect(warn).toHaveBeenCalled();
			const problems = validateRouting(migrated);
			expect(problems.some((p) => p.kind === 'cap-exceeded')).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	it('mixer inputs, sources, strips, buses, routes, blacklist, presets clamp', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const migrated = migrateStudioProfile(rawProfile((raw) => {
				raw.sources = Array.from({length: MAX_SOURCES + 10}, (_, i) => ({
					id: `input-${i}`, kind: 'mixer-input', name: `In ${i}`,
					enabled: true, deviceId: null, channelPairStart: 0,
				}));
				raw.strips = Array.from({length: MAX_STRIPS + 5}, (_, i) => ({
					sourceId: `input-${i}`, gainDb: 0, muted: false, solo: false, pan: 0,
				}));
				raw.buses = Array.from({length: MAX_BUSES + 5}, (_, i) => ({
					id: `bus-${i}`, name: `Bus ${i}`, gainDb: 0, muted: false, solo: false, pan: 0,
				}));
				raw.routes = Array.from({length: MAX_ROUTES + 5}, (_, i) => ({
					id: `r${i}`, fromId: 'input-0', toId: 'master-in', enabled: true,
					gainDb: 0, masterDestination: 'fluxer-voice',
				}));
				raw.vst3Blacklist = Array.from({length: MAX_BLACKLIST_ENTRIES + 5}, (_, i) => `plug-${i}|C:/p.vst3`);
				raw.vst3CrashStrikes = Object.fromEntries(
					raw.vst3Blacklist.map((key: string) => [key, 2]),
				);
				raw.settings.mixerPresets = Array.from({length: 69}, (_, i) => ({
					name: `p${i}`, stripsJson: '[]',
				}));
			}));
			expect(migrated.sources.filter((s) => s.kind === 'mixer-input').length).toBeLessThanOrEqual(MAX_MIXER_INPUTS);
			expect(migrated.sources.length).toBeLessThanOrEqual(MAX_SOURCES);
			expect(migrated.strips).toHaveLength(MAX_STRIPS);
			expect(migrated.buses).toHaveLength(MAX_BUSES);
			// 261 parallel legacy Voice routes collapse to one Master route.
			expect(migrated.routes).toHaveLength(1);
			expect(migrated.routes.length).toBeLessThanOrEqual(MAX_ROUTES);
			expect(migrated.vst3Blacklist).toHaveLength(MAX_BLACKLIST_ENTRIES);
			// Saved presets are never truncated.
		// 69 exceeds the abolished preset cap: saved data is never truncated.
		expect(migrated.settings.mixerPresets).toHaveLength(69);
			expect(warn).toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it('oversized plugin state drops whole to null, slot kept', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const migrated = migrateStudioProfile(rawProfile((raw) => {
				raw.voiceFx.vst3Slots = [{
					id: 'big', name: 'Plug', enabled: true, bypassed: false,
					classId: 'abc', path: 'C:/p.vst3',
					stateBase64: 'A'.repeat(MAX_PLUGIN_STATE_BASE64_CHARS + 4),
				}];
			}));
			expect(migrated.voiceFx.vst3Slots).toHaveLength(1);
			expect(migrated.voiceFx.vst3Slots[0]?.stateBase64).toBeNull();
			expect(warn).toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

describe('insert slot ids unique across all chains', () => {
	it('duplicate master id is renamed, both slots preserved', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const slot = (id: string) => ({
				id, name: 'Plug', enabled: true, bypassed: false,
				classId: 'abc', path: 'C:/p.vst3', stateBase64: null,
			});
			const migrated = migrateStudioProfile(rawProfile((raw) => {
				raw.voiceFx.vst3Slots = [slot('x')];
				raw.masterInserts = [slot('x'), slot('x')];
			}));
			expect(migrated.voiceFx.vst3Slots[0]?.id).toBe('x');
			const ids = ['x', ...(migrated.masterInserts?.map((s) => s.id) ?? [])];
			expect(new Set(ids).size).toBe(3);
			expect(migrated.masterInserts).toHaveLength(2);
		} finally {
			warn.mockRestore();
		}
	});

	it('additional/Bus inserts migrate, clamp to 16 and uniquify', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const slot = (id: string) => ({
				id, name: 'Plug', enabled: true, bypassed: false,
				classId: 'abc', path: 'C:/p.vst3', stateBase64: null,
			});
			const migrated = migrateStudioProfile(rawProfile((raw) => {
				raw.voiceFx.vst3Slots = [slot('x')];
				raw.strips = [
					{sourceId: 'voice-mic', gainDb: 0, muted: false, solo: false, pan: 0},
					{
						sourceId: 'input-1', gainDb: 0, muted: false, solo: false, pan: 0,
						inserts: [slot('x'), ...Array.from({length: 20}, (_, i) => slot(`i${i}`))],
					},
				];
				raw.buses = [{
					id: 'bus-1', name: 'Bus1', gainDb: 0, muted: false, solo: false, pan: 0,
					inserts: [slot('x')],
				}];
			}));
			expect(migrated.strips[1]?.inserts).toHaveLength(16);
			const ids = [
				'x',
				...(migrated.strips[1]?.inserts?.map((slot) => slot.id) ?? []),
				...(migrated.buses[0]?.inserts?.map((slot) => slot.id) ?? []),
			];
			expect(new Set(ids).size).toBe(ids.length);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('self-capture differentials vs Rust', () => {
	const route = (id: string, fromId: string, toId: string, masterDestination?: StudioDestinationId) => ({
		id, fromId, toId, enabled: true, muted: false, gainDb: 0, masterDestination,
	});
	const context = (sources: Array<Record<string, unknown>>, masterGainDb = 0, masterMuted = false) => ({
		strips: sources.map((s) => ({sourceId: s.id as string, gainDb: 0, preampPercent: 100})),
		buses: [],
		sources: sources as never,
		settings: {masterGainDb, masterMuted},
	});

	it('group-only render-loopback source self-captures', () => {
		const sources = [{id: 'in-1', kind: 'mixer-input', inputGroup: 'render-loopback'}];
		const routes = [route('r1', 'in-1', 'master-in', 'fluxer-live')];
		expect(renderLoopbackSelfCapture({routes, sources: sources as never})).toBe(true);
	});

	it('plain Master route self-captures (no unset Out state)', () => {
		const sources = [{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'}];
		const routes = [route('r1', 'in-1', 'master-in')];
		expect(renderLoopbackSelfCapture({routes, sources: sources as never})).toBe(true);
	});

	it('monitor switch terminal carries no signal and caps nothing', () => {
		const sources = [{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'}];
		const routes = [
			route('r1', 'in-1', 'bus-1'),
			route('r2', 'bus-1', 'master-in', 'local-monitor'),
		];
		// No cue mix exists: Monitor playback is Master OUT itself
		// and this input never reaches Master, so there is no
		// self-capture loop and no gain cap (mirrors Rust).
		expect(renderLoopbackSelfCapture({routes, sources: sources as never})).toBe(false);
		const gains = effectiveRouteGainsDb(routes, context(sources, 12, true));
		expect(gains.get('r1')).toBe(0);
	});

	it('self-capture cap includes built-in insert gain (mirrors Rust)', () => {
		// iLIMIT +48 on the render-loopback input: the effective
		// route gain must drop by the full insert gain so the
		// loop total stays at the -12 dB cap.
		const sources = [{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'}];
		const routes = [route('r1', 'in-1', 'master-in')];
		const gains = effectiveRouteGainsDb(routes, {
			strips: [{
				sourceId: 'in-1',
				gainDb: 0,
				preampPercent: 100,
				inserts: [
					{enabled: true, bypassed: false, builtinKind: 'gain', builtinParams: {gainDb: 48}},
					{enabled: true, bypassed: false, builtinKind: null},
				],
			}],
			buses: [],
			sources: sources as never,
			settings: {masterGainDb: 0, masterMuted: false},
		});
		expect((gains.get('r1') ?? 0) + 48).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);
	});

	it('coherent count is per input, not global', () => {
		const sources = [
			{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'},
			{id: 'in-2', kind: 'mixer-input', inputKind: 'wasapi-loopback'},
		];
		// Legacy Live and plain Master are the same destination:
		// both inputs self-capture through Master OUT playback.
		const routes = [
			route('r1', 'in-1', 'master-in', 'fluxer-live'),
			route('r2', 'in-2', 'master-in'),
		];
		const gains = effectiveRouteGainsDb(routes, context(sources));
		expect(gains.get('r1')).toBeCloseTo(FEEDBACK_LOOP_GAIN_CAP_DB - 20 * Math.log10(2), 6);
		expect(gains.get('r2')).toBeCloseTo(FEEDBACK_LOOP_GAIN_CAP_DB - 20 * Math.log10(2), 6);
	});
});


describe('single Master OUT defaults and migration', () => {
	it('default profile is Mic + Bus1..Bus6, Mic routed to Master', () => {
		const profile = defaultStudioProfile();
		expect(profile.sources.map((source) => source.name)).toEqual(['Mic']);
		expect(profile.buses.map((bus) => bus.name)).toEqual(['Bus1', 'Bus2', 'Bus3', 'Bus4', 'Bus5', 'Bus6']);
		expect(profile.routes).toHaveLength(1);
		expect(profile.routes[0]).toMatchObject({fromId: 'voice-mic', toId: 'master-in', mainOutput: true});
		expect(profile.routes[0]?.masterDestination).toBeUndefined();
	});

	it('factory bus names migrate to BusN, user names and routing survive', () => {
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.sources[0].name = 'Voice Mic';
			raw.buses = [
				{id: 'live-bus', name: 'Live', gainDb: 0, muted: false, solo: false, pan: 0},
				{id: 'voice-bus', name: '声', gainDb: 0, muted: false, solo: false, pan: 0},
				{id: 'mix-bus', name: 'My Mix', gainDb: 0, muted: false, solo: false, pan: 0},
			];
			raw.routes = [
				{id: 'r1', fromId: 'voice-mic', toId: 'voice-bus', enabled: true, gainDb: 0, mainOutput: true},
				{id: 'r2', fromId: 'voice-bus', toId: 'master-in', enabled: true, gainDb: 0, masterDestination: 'fluxer-voice'},
				{id: 'r3', fromId: 'voice-bus', toId: 'master-in', enabled: true, gainDb: 0, masterDestination: 'fluxer-live'},
			];
		}));
		expect(migrated.sources[0]?.name).toBe('Mic');
		expect(migrated.buses.map((bus) => bus.name)).toEqual(['Bus1', 'Bus2', 'My Mix']);
		// Voice + Live parallel routes collapse to one Master route.
		const masterRoutes = migrated.routes.filter((route) => route.toId === 'master-in');
		expect(masterRoutes).toHaveLength(1);
		expect(masterRoutes[0]?.masterDestination).toBeUndefined();
		expect(anyRouteReachesMaster(migrated.routes, ['voice-mic'])).toBe(true);
	});

	it('dead-end bus and empty bus to Master do not count as routed', () => {
		const deadEnd = [
			{id: 'r1', fromId: 'voice-mic', toId: 'bus-1', enabled: true, muted: false, gainDb: 0},
		];
		expect(anyRouteReachesMaster(deadEnd as never, ['voice-mic'])).toBe(false);
		const emptyBus = [
			{id: 'r2', fromId: 'bus-1', toId: 'master-in', enabled: true, muted: false, gainDb: 0},
		];
		expect(anyRouteReachesMaster(emptyBus as never, ['voice-mic'])).toBe(false);
		const monitorOnly = [
			{id: 'r3', fromId: 'voice-mic', toId: 'master-in', enabled: true, muted: false, gainDb: 0, masterDestination: 'local-monitor'},
		];
		expect(anyRouteReachesMaster(monitorOnly as never, ['voice-mic'])).toBe(false);
	});
});
