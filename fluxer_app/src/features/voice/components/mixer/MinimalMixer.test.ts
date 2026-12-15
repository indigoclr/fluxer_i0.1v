// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	additionalSelfCaptureGain,
	applyAdditionalOutput,
	additionalSelfCaptures,
	type MixerInsertSlotLike,
	type MixerProfileLike,
	ensureMinimalMixerEntities,
	minimalMixerProfileView,
	resolveAdditionalOutput,
	selectMinimalMixer,
	busInputSummaryNames,
	chainSilent,
	countExternalVst3Slots,
	defaultAdditionalSource,
	fixedSendAudible,
	selectedInputWarning,
} from './MinimalMixer';

function profile(): MixerProfileLike {
	return {
		sources: [
			{id: 'voice-mic', kind: 'voice-mic', name: 'Mic', enabled: true, deviceId: 'mic-1'},
			{
				id: 'input-2',
				kind: 'mixer-input',
				name: 'DAW',
				enabled: true,
				deviceId: 'loop-1',
				inputKind: 'wasapi-loopback',
				inputGroup: 'render-loopback',
				channelPairStart: 2,
			},
			{id: 'input-3', kind: 'mixer-input', name: 'Extra', enabled: true, deviceId: 'x'},
		],
		strips: [
			{sourceId: 'voice-mic', gainDb: 0, muted: false, solo: false, pan: 0, preampPercent: 100},
			{sourceId: 'input-2', gainDb: -3, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
			{sourceId: 'input-3', gainDb: 12, muted: false, solo: true, pan: 0},
		],
		buses: [
			{id: 'bus-1', name: 'Bus1', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
			{id: 'bus-2', name: 'Bus2', gainDb: 12, muted: false, solo: true, pan: 0},
		],
		routes: [
			{id: 'r1', fromId: 'voice-mic', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'r2', fromId: 'input-2', toId: 'bus-1', enabled: true, gainDb: 12, mainOutput: true},
			{id: 'r3', fromId: 'input-3', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'r4', fromId: 'bus-2', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
		],
		voiceFx: {inputDeviceId: 'mic-1'},
	};
}

describe('Gate 2/3 minimal mixer selection', () => {
	it('additional input starts unassigned: no device, no kind/group invented', () => {
		const source = defaultAdditionalSource();
		expect(source.deviceId).toBeNull();
		expect(source.targetProcessId).toBeNull();
		expect(source.inputKind).toBeUndefined();
		expect(source.inputGroup).toBeUndefined();
		const empty: MixerProfileLike = {
			sources: [{id: 'voice-mic', kind: 'voice-mic', name: 'Mic', enabled: true, deviceId: 'mic-1'}],
			strips: [{sourceId: 'voice-mic', gainDb: 0, muted: false, solo: false, pan: 0}],
			buses: [],
			routes: [],
			voiceFx: {},
		};
		const selection = selectMinimalMixer(empty);
		expect(selection.additionalSource.deviceId).toBeNull();
		expect(selection.additionalSource.inputKind).toBeUndefined();
		expect(selection.additionalOutput).toBe('off');
	});

	it('selects fixed + first additional + first bus only', () => {
		const view = minimalMixerProfileView(profile());
		expect(view.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-2']);
		expect(view.strips.map((strip) => strip.sourceId)).toEqual(['voice-mic', 'input-2']);
		expect(view.buses.map((bus) => bus.id)).toEqual(['bus-1']);
	});

	it('fixed send starts silent when no saved send exists', () => {
		const selection = selectMinimalMixer(profile());
		expect(selection.fixedSend).toMatchObject({
			fromId: 'voice-mic',
			toId: 'bus-1',
			gainDb: -60,
			muted: false,
			enabled: true,
		});
		expect(selection.fixedSend.mainOutput).toBeUndefined();
	});

	it('additional output is exactly Master, Bus or OFF', () => {
		const saved = profile();
		expect(selectMinimalMixer(saved).additionalOutput).toBe('bus');
		const toMaster = {
			...saved,
			routes: saved.routes.map((route) =>
				route.id === 'r2' ? {...route, toId: 'master-in'} : route,
			),
		};
		expect(selectMinimalMixer(toMaster).additionalOutput).toBe('master');
		const toHiddenBus = {
			...saved,
			routes: saved.routes.map((route) =>
				route.id === 'r2' ? {...route, toId: 'bus-2'} : route,
			),
		};
		expect(selectMinimalMixer(toHiddenBus).additionalOutput).toBe('off');
		expect(resolveAdditionalOutput([], 'input-2', 'bus-1')).toBe('off');
		const mutedMain = saved.routes.map((route) =>
			route.id === 'r2' ? {...route, muted: true} : route,
		);
		expect(resolveAdditionalOutput(mutedMain, 'input-2', 'bus-1')).toBe('off');
	});

	it('view routes are only the wired minimal routes', () => {
		const view = minimalMixerProfileView(profile());
		expect(view.routes.map((route) => `${route.fromId}->${route.toId}`)).toEqual([
			'voice-mic->master-in',
			'voice-mic->bus-1',
			'input-2->bus-1',
			'bus-1->master-in',
		]);
		// Hidden saved main-route gain cannot boost the output.
		expect(view.routes.find((route) => route.fromId === 'input-2')?.gainDb).toBe(0);
	});

	it('synthesizes additional/bus/send for a fresh profile and materializes on edit', () => {
		const fresh: MixerProfileLike = {
			sources: [{id: 'voice-mic', kind: 'voice-mic', name: 'Mic', enabled: true, deviceId: null}],
			strips: [{sourceId: 'voice-mic', gainDb: 0, muted: false, solo: false, pan: 0}],
			buses: [],
			routes: [],
			voiceFx: {},
		};
		const selection = selectMinimalMixer(fresh);
		expect(selection.additionalSource.id).toBe('input-1');
		expect(selection.bus.id).toBe('bus-1');
		expect(selection.additionalOutput).toBe('off');
		ensureMinimalMixerEntities(fresh);
		expect(fresh.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-1']);
		expect(fresh.buses.map((bus) => bus.id)).toEqual(['bus-1']);
		expect(fresh.routes).toHaveLength(1);
		expect(fresh.routes[0]?.gainDb).toBe(-60);
		// Idempotent: a second edit does not duplicate entities.
		ensureMinimalMixerEntities(fresh);
		expect(fresh.sources).toHaveLength(2);
		expect(fresh.routes).toHaveLength(1);
	});

	it('saved enabled=false never silently silences the displayed tracks', () => {
		// No In on/off is displayed: the displayed fixed and
		// additional tracks are treated as enabled (matching
		// the runtime projection), while the saved values are
		// preserved untouched in the profile.
		const saved = profile();
		saved.sources[0] = {...saved.sources[0]!, enabled: false};
		saved.sources[1] = {...saved.sources[1]!, enabled: false};
		const selection = selectMinimalMixer(saved);
		expect(selection.fixedSource.enabled).toBe(true);
		expect(selection.additionalSource.enabled).toBe(true);
		const view = minimalMixerProfileView(saved);
		expect(view.sources.map((source) => source.enabled)).toEqual([true, true]);
		// Self-capture warning follows the audible reality.
		expect(additionalSelfCaptures(selection)).toBe(true);
		// Saved assignments are not rewritten or deleted.
		expect(saved.sources[0]?.enabled).toBe(false);
		expect(saved.sources[1]?.enabled).toBe(false);
		ensureMinimalMixerEntities(saved);
		expect(saved.sources[1]?.enabled).toBe(false);
	});

	it('render-loopback additional reaching Master self-captures; process loopback does not', () => {
		expect(additionalSelfCaptures(selectMinimalMixer(profile()))).toBe(true);
		const process = profile();
		process.sources[1] = {
			...process.sources[1]!,
			inputKind: 'wasapi-process-loopback',
			inputGroup: 'process-loopback',
			deviceId: null,
			targetProcessId: 42,
		};
		expect(additionalSelfCaptures(selectMinimalMixer(process))).toBe(false);
		const off = profile();
		off.routes = off.routes.filter((route) => route.id !== 'r2');
		expect(additionalSelfCaptures(selectMinimalMixer(off))).toBe(false);
	});

	it('self-capture gain shows the -12 dB cap and the current effective value', () => {
		// Additional fader -3 dB through Bus (0 dB): saved -3, capped -12.
		expect(additionalSelfCaptureGain(selectMinimalMixer(profile()))).toEqual({
			savedDb: -3,
			effectiveDb: -12,
			capDb: -12,
			externalGuarded: false,
		});
		// Built-in insert gain is part of the displayed path gain
		// (iLIMIT +48 on the additional track, iCOMP makeup +10
		// on the Bus): omitting it understated the loop by 58 dB.
		// An enabled external slot flags the engine guard instead
		// of adding an invented number.
		const inserts = profile();
		inserts.strips[1] = {
			...inserts.strips[1]!,
			inserts: [
				{id: 'lim', name: 'iLIMIT', enabled: true, bypassed: false, builtinKind: 'gain', builtinParams: {gainDb: 48}},
				{id: 'ext', name: 'Boost', enabled: true, bypassed: false, builtinKind: null},
				{id: 'off', name: 'iLIMIT', enabled: true, bypassed: true, builtinKind: 'gain', builtinParams: {gainDb: 48}},
			],
		};
		inserts.buses[0] = {
			...inserts.buses[0]!,
			inserts: [
				{id: 'comp', name: 'iCOMP', enabled: true, bypassed: false, builtinKind: 'compressor', builtinParams: {makeupDb: 10}},
			],
		};
		expect(additionalSelfCaptureGain(selectMinimalMixer(inserts))).toEqual({
			savedDb: 55,
			effectiveDb: -12,
			capDb: -12,
			externalGuarded: true,
		});
		// Below the cap the effective value is the path total itself
		// (preamp 50% = -6.02 dB, fader -10 dB, Bus fader -2 dB).
		const quiet = profile();
		quiet.strips[1] = {...quiet.strips[1]!, gainDb: -10, preampPercent: 50};
		quiet.buses[0] = {...quiet.buses[0]!, gainDb: -2};
		const gain = additionalSelfCaptureGain(selectMinimalMixer(quiet));
		expect(gain?.savedDb).toBeCloseTo(-18.02, 2);
		expect(gain?.effectiveDb).toBeCloseTo(-18.02, 2);
		// No self-capture, no warning value.
		const off = profile();
		off.routes = off.routes.filter((route) => route.id !== 'r2');
		expect(additionalSelfCaptureGain(selectMinimalMixer(off))).toBeNull();
	});
});

describe('Gate 3 insert chains in the minimal view', () => {
	it('shows fixed/additional/Bus inserts, hidden chains stay out', () => {
		const saved = profile();
		saved.voiceFx.vst3Slots = [
			{id: 'fixed-1', name: 'iEQ', enabled: true, bypassed: false, builtinKind: 'eq'},
		];
		saved.strips[1]!.inserts = [
			{id: 'input-1-slot', name: 'iCOMP', enabled: true, bypassed: false, builtinKind: 'compressor'},
		];
		saved.strips[2]!.inserts = [
			{id: 'hidden-slot', name: 'Hidden', enabled: true, bypassed: false},
		];
		saved.buses[0]!.inserts = [
			{id: 'bus-slot', name: 'iLIMIT', enabled: true, bypassed: false, builtinKind: 'gain'},
		];
		saved.buses[1]!.inserts = [
			{id: 'hidden-bus-slot', name: 'Hidden', enabled: true, bypassed: false},
		];
		const view = minimalMixerProfileView(saved);
		expect(view.voiceFx.vst3Slots?.map((slot) => slot.id)).toEqual(['fixed-1']);
		expect(view.strips[1]?.inserts?.map((slot) => slot.id)).toEqual(['input-1-slot']);
		expect(view.buses[0]?.inserts?.map((slot) => slot.id)).toEqual(['bus-slot']);
		// Saved hidden assignments are preserved untouched.
		expect(saved.strips[2]?.inserts).toHaveLength(1);
		expect(saved.buses[1]?.inserts).toHaveLength(1);
	});
});

describe('batch A: additional output + bus selection', () => {
	it('selecting Master/Bus unmutes a legacy muted main and demotes extras', () => {
		const routes = [
			{id: 'm1', fromId: 'input-1', toId: 'bus-1', enabled: false, gainDb: 0, muted: true, mainOutput: true},
			{id: 'm2', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0, muted: false, mainOutput: true},
		];
		applyAdditionalOutput(routes, 'input-1', 'master-in');
		expect(resolveAdditionalOutput(routes, 'input-1', 'bus-1')).toBe('master');
		expect(routes.filter((r) => r.mainOutput)).toHaveLength(1);
		expect(routes[0]).toMatchObject({enabled: true, muted: false, toId: 'master-in'});
	});

	it('OFF disables every saved main so none revives', () => {
		const routes = [
			{id: 'm1', fromId: 'input-1', toId: 'bus-1', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'm2', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
		];
		applyAdditionalOutput(routes, 'input-1', null);
		expect(resolveAdditionalOutput(routes, 'input-1', 'bus-1')).toBe('off');
		expect(routes.every((r) => !r.enabled)).toBe(true);
		// Exactly one disabled main remains for saving; extras
		// are demoted so multiple mains never persist.
		expect(routes.filter((r) => r.mainOutput)).toHaveLength(1);
	});

	it('legacy group-less wasapi on a capture endpoint is not self-capture', () => {
		const saved = profile();
		const additional = saved.sources[1]!;
		delete additional.inputGroup;
		additional.name = 'In1';
		additional.deviceName = 'Loopback 1-2 (TotalMix)';
		expect(additionalSelfCaptures(selectMinimalMixer(saved))).toBe(false);
		additional.deviceName = 'Speakers';
		expect(additionalSelfCaptures(selectMinimalMixer(saved))).toBe(true);
	});

	it('stereo Bus display name is unified to Bus1, saved name/id preserved', () => {
		const saved = profile();
		saved.buses[0] = {...saved.buses[0]!, id: 'bus-9', name: 'My Mix'};
		saved.routes = saved.routes.map((route) =>
			route.toId === 'bus-1' ? {...route, toId: 'bus-9'} : route,
		);
		const selection = selectMinimalMixer(saved);
		expect(selection.bus.id).toBe('bus-9');
		expect(selection.bus.name).toBe('Bus1');
		expect(minimalMixerProfileView(saved).buses.map((bus) => bus.name)).toEqual(['Bus1']);
		// Display copy only: the saved profile is never rewritten.
		expect(saved.buses[0]?.name).toBe('My Mix');
		ensureMinimalMixerEntities(saved);
		expect(saved.buses[0]?.name).toBe('My Mix');
	});

	it('reserved bus ids are skipped like the engine', () => {
		const p = profile();
		p.buses = [
			{id: 'local-monitor', name: 'Reserved', gainDb: 0, muted: false, solo: false, pan: 0},
			{id: 'input-2', name: 'AdditionalId', gainDb: 0, muted: false, solo: false, pan: 0},
			{id: 'bus-9', name: 'Bus9', gainDb: 0, muted: false, solo: false, pan: 0},
		];
		expect(selectMinimalMixer(p).bus.id).toBe('bus-9');
	});
});

describe('selected input warning badge', () => {
	it('normal selections with informational notes do not warn', () => {
		// Every enumerated input carries a note; the badge must
		// stay off in the normal state.
		expect(selectedInputWarning({
			inputKind: 'wasapi-loopback',
			note: '出力デバイスのループバック（WASAPI共有モード）。ASIO排他出力のDAWは聞こえません（無音警告対象）。',
		})).toBeNull();
		expect(selectedInputWarning({
			inputKind: 'hardware-loopback',
			note: 'マルチチャンネル入力（8ch）。IFのループバック入力ペアの候補です。',
		})).toBeNull();
		expect(selectedInputWarning({
			inputKind: 'wasapi-process-loopback',
			note: 'アプリ出力のプロセスループバック。',
		})).toBeNull();
		expect(selectedInputWarning(null)).toBeNull();
		expect(selectedInputWarning(undefined)).toBeNull();
	});

	it('unsupported virtual device warns with its reason', () => {
		expect(selectedInputWarning({
			inputKind: 'virtual-device',
			note: '仮想デバイスは非対応です。',
		})).toBe('仮想デバイスは非対応です。');
		expect(selectedInputWarning({inputKind: 'virtual-device', note: null}))
			.toContain('非対応');
	});
});

describe('fixed send audible warning state', () => {
	it('only audible when send, fixed strip and Bus1 all pass', () => {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		expect(fixedSendAudible(selection)).toBe(true);
		selection.bus.muted = true;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.bus.muted = false;
		selection.fixedStrip.muted = true;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.fixedStrip.muted = false;
		selection.fixedSend.gainDb = -60;
		expect(fixedSendAudible(selection)).toBe(false);
	});

	it('does not light for 0% preamps or a disabled fixed source', () => {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		selection.fixedStrip.preampPercent = 0;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.fixedStrip.preampPercent = 100;
		selection.bus.preampPercent = 0;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.bus.preampPercent = 100;
		selection.fixedSource.enabled = false;
		expect(fixedSendAudible(selection)).toBe(false);
	});

	it('does not light while solo-in-place gates the fixed track', () => {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		// Soloed Bus1: send still feeds it, but the Master-direct
		// copy is gated, so the copies do not sum.
		selection.bus.solo = true;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.bus.solo = false;
		selection.additionalStrip.solo = true;
		selection.additionalOutput = 'master';
		expect(fixedSendAudible(selection)).toBe(false);
		// A muted / unrouted solo gates nothing.
		selection.additionalStrip.muted = true;
		expect(fixedSendAudible(selection)).toBe(true);
		selection.additionalStrip.muted = false;
		selection.additionalOutput = 'off';
		expect(fixedSendAudible(selection)).toBe(true);
		// Solo Safe / soloed fixed track stays audible.
		selection.additionalOutput = 'master';
		selection.fixedStrip.soloSafe = true;
		expect(fixedSendAudible(selection)).toBe(true);
	});

	// Engine solo condition (graph.rs is_solo_node) is
	// solo && !muted && !inactive only: a soloed additional
	// input parked at -60 dB or 0% preamp still gates the
	// fixed track, so the warning must stay off there too.
	it('solo at -60 dB / 0% preamp still gates the fixed track', () => {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		selection.additionalStrip.solo = true;
		selection.additionalOutput = 'master';
		selection.additionalStrip.gainDb = -60;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.additionalStrip.gainDb = 0;
		selection.additionalStrip.preampPercent = 0;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.additionalStrip.preampPercent = 100;
		selection.additionalSource.enabled = false;
		expect(fixedSendAudible(selection)).toBe(false);
		selection.additionalSource.enabled = true;
		// Muted / inactive solo gates nothing in the engine.
		selection.additionalStrip.inactive = true;
		expect(fixedSendAudible(selection)).toBe(true);
	});

	it('does not light while a fixed/Bus1 insert chain is faulted', () => {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		expect(fixedSendAudible(selection)).toBe(true);
		expect(fixedSendAudible(selection, true)).toBe(false);
	});
});

describe('Bus1 input summary', () => {
	function audibleSelection() {
		const selection = selectMinimalMixer(profile());
		selection.fixedSend.enabled = true;
		selection.fixedSend.muted = false;
		selection.fixedSend.gainDb = -12;
		return selection;
	}

	it('lists only sources actually feeding Bus1', () => {
		const selection = audibleSelection();
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド', 'DAW']);
		// Bus1 mute / -60 dB / 0% preamp silence Master, not its inputs.
		selection.bus.muted = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド', 'DAW']);
		expect(fixedSendAudible(selection)).toBe(false);
		selection.bus.muted = false;
		// Additional leg silent in any real-state factor drops out.
		selection.additionalStrip.muted = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		selection.additionalStrip.muted = false;
		selection.additionalStrip.gainDb = -60;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		selection.additionalStrip.gainDb = 0;
		selection.additionalStrip.preampPercent = 0;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		selection.additionalStrip.preampPercent = 100;
		selection.additionalStrip.inactive = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		selection.additionalStrip.inactive = false;
		selection.additionalOutput = 'master';
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		// Fixed leg silent drops out the same way.
		selection.additionalOutput = 'bus';
		selection.fixedSend.muted = true;
		expect(busInputSummaryNames(selection)).toEqual(['DAW']);
		selection.fixedSend.muted = false;
		selection.fixedStrip.preampPercent = 0;
		expect(busInputSummaryNames(selection)).toEqual(['DAW']);
	});

	it('follows engine solo gating per leg', () => {
		const selection = audibleSelection();
		// Soloed Bus1: both feeders stay listed (exempt), but
		// the Master-direct copy is gated so no doubling.
		selection.bus.solo = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド', 'DAW']);
		expect(fixedSendAudible(selection)).toBe(false);
		selection.bus.solo = false;
		// Soloed fixed track gates the additional input.
		selection.fixedStrip.solo = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド']);
		selection.additionalStrip.soloSafe = true;
		expect(busInputSummaryNames(selection)).toEqual(['Micセンド', 'DAW']);
		selection.fixedStrip.solo = false;
		selection.additionalStrip.soloSafe = false;
		// Soloed additional input gates the fixed send only.
		selection.additionalStrip.solo = true;
		expect(busInputSummaryNames(selection)).toEqual(['DAW']);
		expect(fixedSendAudible(selection)).toBe(false);
	});

	// A faulted or still-loading insert chain silences its
	// whole track (never dry), so that feeder delivers
	// nothing to Bus1 and leaves the summary. Bus1's own
	// chain state is not a summary input: the feeders still
	// arrive, Bus1 goes silent, and its own badge shows the
	// state (same rule as Bus1 mute / -60 dB / 0% preamp
	// above). fixedSendAudible is the Master-reach question
	// and does include the Bus1 chain state.
	it('drops silent (faulted or loading) feeder chains from the summary', () => {
		const selection = audibleSelection();
		expect(busInputSummaryNames(selection, {fixedChainSilent: true})).toEqual(['DAW']);
		expect(busInputSummaryNames(selection, {additionalChainSilent: true})).toEqual(['Micセンド']);
		expect(
			busInputSummaryNames(selection, {fixedChainSilent: true, additionalChainSilent: true}),
		).toEqual([]);
		expect(busInputSummaryNames(selection, {})).toEqual(['Micセンド', 'DAW']);
		// Bus1-side silence keeps its inputs listed, while the
		// doubling warning (Master reach) stays off.
		selection.bus.muted = true;
		expect(busInputSummaryNames(selection, {})).toEqual(['Micセンド', 'DAW']);
		expect(fixedSendAudible(selection, true)).toBe(false);
	});

	// Engine solo node (graph.rs is_solo_node) ignores chain
	// state: a silent-but-soloed feeder still solo-gates
	// the other leg, so both entries leave the summary.
	it('silent solo feeder still gates the other leg', () => {
		const selection = audibleSelection();
		selection.fixedStrip.solo = true;
		expect(busInputSummaryNames(selection, {fixedChainSilent: true})).toEqual([]);
		selection.fixedStrip.solo = false;
		selection.additionalStrip.solo = true;
		expect(busInputSummaryNames(selection, {additionalChainSilent: true})).toEqual([]);
	});

	describe('chainSilent (fault and plugin loading)', () => {
		const slot = (patch: Partial<MixerInsertSlotLike> = {}): MixerInsertSlotLike => ({
			id: 'slot-1',
			name: 'VST3',
			enabled: true,
			bypassed: false,
			builtinKind: null,
			...patch,
		});

		it('loading external slot silences its track like a fault', () => {
			expect(chainSilent([slot()], [{slotId: 'slot-1', loading: true}])).toBe(true);
			expect(chainSilent([slot()], [{slotId: 'slot-1', failed: true}])).toBe(true);
			expect(chainSilent([slot()], [{slotId: 'slot-1'}])).toBe(false);
			expect(chainSilent([slot()], [])).toBe(false);
			expect(chainSilent([slot()], null)).toBe(false);
		});

		it('bypassed, inactive and built-in slots do not silence on loading', () => {
			expect(chainSilent([slot({bypassed: true})], [{slotId: 'slot-1', loading: true}])).toBe(false);
			expect(chainSilent([slot({enabled: false})], [{slotId: 'slot-1', loading: true}])).toBe(false);
			expect(
				chainSilent([slot({builtinKind: 'eq'})], [{slotId: 'slot-1', loading: true}]),
			).toBe(false);
			// A faulted built-in still silences its track.
			expect(
				chainSilent([slot({builtinKind: 'eq'})], [{slotId: 'slot-1', failed: true}]),
			).toBe(true);
			// Another slot's state never silences this chain.
			expect(chainSilent([slot()], [{slotId: 'other', loading: true}])).toBe(false);
		});

		it('loading feeder leaves the summary and kills the doubling warning', () => {
			const selection = audibleSelection();
			const loading = chainSilent([slot()], [{slotId: 'slot-1', loading: true}]);
			expect(busInputSummaryNames(selection, {fixedChainSilent: loading})).toEqual(['DAW']);
			expect(busInputSummaryNames(selection, {additionalChainSilent: loading})).toEqual([
				'Micセンド',
			]);
			expect(fixedSendAudible(selection, loading)).toBe(false);
		});
	});
});

describe('external VST3 slot count for the load warning', () => {
	it('counts only enabled external slots on fixed / In1 / Bus1', () => {
		const saved = profile();
		const slot = (id: string, extra: Partial<MixerInsertSlotLike> = {}): MixerInsertSlotLike => ({
			id,
			name: id,
			enabled: true,
			bypassed: false,
			...extra,
		});
		saved.voiceFx.vst3Slots = [
			slot('fixed-vst'),
			slot('fixed-builtin', {builtinKind: 'eq'}),
			slot('fixed-empty', {empty: true}),
			slot('fixed-off', {enabled: false}),
			slot('fixed-bypassed', {bypassed: true}),
		];
		saved.strips[1]!.inserts = [slot('in1-vst'), slot('in1-builtin', {builtinKind: 'gain'})];
		saved.strips[2]!.inserts = [slot('legacy-track-vst')];
		saved.buses[0]!.inserts = [slot('bus1-vst')];
		saved.buses[1]!.inserts = [slot('legacy-bus-vst')];
		expect(countExternalVst3Slots(saved)).toBe(4);
	});
});
