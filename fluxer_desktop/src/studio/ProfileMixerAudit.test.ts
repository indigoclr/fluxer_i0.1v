// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ProfileStore / Types / Mixer differential audit (2026-12-15):
 * closed-record normalization, measured caps with warn/clamp,
 * cross-chain slot-id uniqueness, soloSafe validation, and the
 * TS/Rust self-capture differentials (render-loopback group,
 * monitor terminal, unset Out, coherent count per input).
 */

import {describe, expect, it, vi} from 'vitest';
import {effectiveRouteGainsDb, FEEDBACK_LOOP_GAIN_CAP_DB, renderLoopbackSelfCapture, validateRouting} from './Mixer';
import {migrateStudioProfile} from './ProfileStore';
import {
	defaultStudioProfile,
	MAX_BLACKLIST_ENTRIES,
	MAX_BUSES,
	MAX_MIXER_INPUTS,
	MAX_MIXER_PRESETS,
	MAX_PLUGIN_STATE_BASE64_CHARS,
	MAX_ROUTES,
	MAX_SOURCES,
	MAX_STRIPS,
	VOICE_INSERT_CAPACITY,
	type MasterDestinationId,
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
		expect(migrated.settings.mixerPresets?.[0]).toEqual({name: 'p', stripsJson: '[]'});
		expect(migrated.voiceFx.vst3Slots[0]).not.toHaveProperty('bogusKey');
	});

	it('soloSafe validates as strict boolean', () => {
		const migrated = migrateStudioProfile(rawProfile((raw) => {
			raw.strips[0].soloSafe = 'yes';
			raw.strips[1].soloSafe = true;
		}));
		expect(migrated.strips[0]?.soloSafe).toBe(false);
		expect(migrated.strips[1]?.soloSafe).toBe(true);
	});
});

describe('caps warn and clamp consistently', () => {
	it('voice inserts clamp to 16, master to 5, with warnings', () => {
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
			expect(migrated.masterInserts).toHaveLength(5);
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
				raw.settings.mixerPresets = Array.from({length: MAX_MIXER_PRESETS + 5}, (_, i) => ({
					name: `p${i}`, stripsJson: '[]',
				}));
			}));
			expect(migrated.sources.filter((s) => s.kind === 'mixer-input').length).toBeLessThanOrEqual(MAX_MIXER_INPUTS);
			expect(migrated.sources.length).toBeLessThanOrEqual(MAX_SOURCES);
			expect(migrated.strips).toHaveLength(MAX_STRIPS);
			expect(migrated.buses).toHaveLength(MAX_BUSES);
			expect(migrated.routes).toHaveLength(MAX_ROUTES);
			expect(migrated.vst3Blacklist).toHaveLength(MAX_BLACKLIST_ENTRIES);
			expect(migrated.settings.mixerPresets).toHaveLength(MAX_MIXER_PRESETS);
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

describe('insert slot ids unique across voice + master', () => {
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
});

describe('self-capture differentials vs Rust', () => {
	const route = (id: string, fromId: string, toId: string, masterDestination?: MasterDestinationId) => ({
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

	it('unset Out alone does not self-capture', () => {
		const sources = [{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'}];
		const routes = [route('r1', 'in-1', 'master-in')];
		expect(renderLoopbackSelfCapture({routes, sources: sources as never})).toBe(false);
	});

	it('monitor terminal does not count master gain/mute', () => {
		const sources = [{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'}];
		const routes = [
			route('r1', 'in-1', 'bus-1'),
			route('r2', 'bus-1', 'master-in', 'local-monitor'),
		];
		// Master muted + hot: monitor playback bypasses the master
		// fader, so the cap is computed from the 0 dB terminal.
		const gains = effectiveRouteGainsDb(routes, context(sources, 12, true));
		expect(gains.get('r1')).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB);
		expect(gains.get('r1')).toBe(FEEDBACK_LOOP_GAIN_CAP_DB);
	});

	it('coherent count is per input, not global', () => {
		const sources = [
			{id: 'in-1', kind: 'mixer-input', inputKind: 'wasapi-loopback'},
			{id: 'in-2', kind: 'mixer-input', inputKind: 'wasapi-loopback'},
		];
		// in-1 self-captures via Live; in-2 only reaches unset Out.
		const routes = [
			route('r1', 'in-1', 'master-in', 'fluxer-live'),
			route('r2', 'in-2', 'master-in'),
		];
		const gains = effectiveRouteGainsDb(routes, context(sources));
		// Coherent count = all render inputs (2) x in-1's own
		// outgoing routes (1); in-2 reaches no destination, untouched.
		expect(gains.get('r1')).toBeCloseTo(FEEDBACK_LOOP_GAIN_CAP_DB - 20 * Math.log10(2), 6);
		expect(gains.get('r2')).toBe(0);
	});
});
