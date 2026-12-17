// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	BUILTIN_PLUGIN_DISPLAY_NAMES,
	BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL,
	builtinPluginDisplayName,
} from '@fluxer/desktop_ipc/src/DesktopLabels';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	dbToGain,
	dualPanMatrix,
	downmixToMono,
	effectiveRouteGainDb,
	FEEDBACK_LOOP_GAIN_CAP_DB,
	findFeedbackLoops,
	localMonitorPlaybackEnabled,
	measureStereo,
	mixStrips,
	PAN_DEPTH_DB,
	panGains,
	reachesMaster,
	renderLoopbackSelfCapture,
	validateRouting,
} from '@electron/studio/Mixer';
import {initializeAudioShareForSession, legacyProfileHints, loadStudioProfile, migrateStudioProfile, saveStudioProfile, tryFsyncSync} from '@electron/studio/ProfileStore';
import {
	applyTierToSettings,
	AutoTierController,
	detectInitialTier,
	QUALITY_TIER_LABELS,
	TIER_SETTINGS,
} from '@electron/studio/QualityTier';
import {
	BUILTIN_PLUGIN_DEFS,
	createBuiltinSlot,
	DEFAULT_BUILTIN_PARAMS,
	defaultStudioProfile,
	eqResponseDb,
	isBuiltinSlot,
	normalizeBuiltinParams,
	type StudioProfile,
} from '@electron/studio/Types';
import {
	expandScannedPluginClasses,
	parseVst3ScanOutput,
	pluginAuthorizationInfo,
	isWaveShellModule,
	scanVst3FoldersAsync,
	shouldRestartPendingVst3Scan,
	standardVst3Folders,
	vst3BlacklistKey,
	vst3ModuleFingerprint,
	vst3ScanTreeKillCommand,
	VST3_SCAN_HARD_TIMEOUT_MS,
	VST3_SCAN_RESTARTED_ERROR,
	VST3_SCAN_RETRY_RESTART_AFTER_MS,
	VST3_SCAN_TIMEOUT_ERROR,
} from '@electron/studio/Vst3Host';
import {
	processLoopbackShareInput,
	renderLoopbackShareInput,
} from '@electron/studio/WindowsAudio';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

describe('mixer', () => {
	it('keeps left and right separate through gain and pan', () => {
		const strip = {sourceId: 'a', gainDb: 0, muted: false, solo: false, pan: 0, monitor: false};
		const out = mixStrips([{strip, buffer: new Float32Array([1, 0, 0, 1])}], 2);
		// Fixed -3 dB pan depth: centre strip is 0.707 on both sides.
		expect(out[0]).toBeCloseTo(0.707, 2);
		expect(out[1]).toBe(0);
		expect(out[2]).toBe(0);
		expect(out[3]).toBeCloseTo(0.707, 2);
		expect(PAN_DEPTH_DB).toBe(-3);
		expect(panGains(0).left).toBeCloseTo(0.707, 2);
		expect(panGains(-1)).toEqual({left: 1, right: 0});
		expect(panGains(1)).toEqual({left: 0, right: 1});
		expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
		expect(panGains(0, -3).left).toBeCloseTo(0.707, 2);
		expect(panGains(-1, -6)).toEqual({left: 1, right: 0});
	});

	it('dual pan defaults are identity and legacy balance is preserved', () => {
		expect(dualPanMatrix(-1, 1, 0)).toEqual({ll: 1, lr: 0, rl: 0, rr: 1});
		// Migrated old profile: defaults + legacy pan 0.5 = old balance.
		const m = dualPanMatrix(-1, 1, 0.5);
		expect(m.ll).toBeCloseTo(0.5);
		expect(m.rr).toBeCloseTo(1);
		expect(m.lr).toBe(0);
		expect(m.rl).toBe(0);
		// Narrowing: both knobs centre (fixed depth -3) folds toward mono.
		const narrow = dualPanMatrix(0, 0, 0);
		expect(narrow.ll).toBeCloseTo(0.707, 2);
		expect(narrow.rl).toBeCloseTo(0.707, 2);
		// Migration fills dual defaults on stereo, not voice; pan kept.
		const migrated = migrateStudioProfile({
			version: 1,
			strips: [
				{sourceId: 'voice-mic', gainDb: 0, pan: 0.25, muted: false, solo: false},
				{sourceId: 'input-1', gainDb: 0, pan: -0.5, muted: false, solo: false},
			],
			buses: [{id: 'live-bus', name: 'Live', gainDb: 0, pan: 0.5, muted: false, solo: false}],
		});
		expect(migrated.strips[0]?.panLeft).toBeUndefined();
		expect(migrated.strips[1]).toMatchObject({pan: -0.5, panLeft: -1, panRight: 1});
		expect(migrated.buses[0]).toMatchObject({pan: 0.5, panLeft: -1, panRight: 1});
	});

	it('solo and mute behave, meters report per channel', () => {
		const base = {gainDb: 0, muted: false, solo: false, pan: 0, monitor: false};
		const out = mixStrips(
			[
				{strip: {...base, sourceId: 'a', solo: true}, buffer: new Float32Array([0.5, 0.25])},
				{strip: {...base, sourceId: 'b'}, buffer: new Float32Array([1, 1])},
			],
			1,
		);
		// Solo strip only, centre pan at fixed -3 dB depth (x0.707).
		expect(out[0]).toBeCloseTo(0.5 * 0.707, 2);
		expect(out[1]).toBeCloseTo(0.25 * 0.707, 2);
		const meter = measureStereo(new Float32Array([1, 0.5, -1, 0]));
		expect(meter.peakLeft).toBe(1);
		expect(meter.clipped).toBe(true);
		expect([...downmixToMono(new Float32Array([1, 0, 0, 1]))]).toEqual([0.5, 0.5]);
	});
});

describe('routing validation', () => {
	it('accepts the default profile (mixer input not in the mic path)', () => {
		expect(validateRouting(defaultStudioProfile())).toEqual([]);
	});

	it('MasterIN: defaults route voice to Master OUT; every bus starts empty', () => {
		const profile = defaultStudioProfile();
		expect(profile.settings.masterInMigrated).toBe(true);
		expect(profile.routes).toEqual([
			expect.objectContaining({fromId: 'voice-mic', toId: 'master-in', mainOutput: true}),
		]);
		// No initial routing into or out of any bus track, and the
		// generic input is unrouted until the user assigns it.
		const busIds = new Set(profile.buses.map((bus) => bus.id));
		expect(profile.buses.length).toBeGreaterThan(0);
		for (const route of profile.routes) {
			expect(busIds.has(route.fromId)).toBe(false);
			expect(busIds.has(route.toId)).toBe(false);
		}
		expect(profile.routes.some((route) => route.fromId === 'input-1')).toBe(false);
	});

	it('MasterIN canonicalization: legacy Voice/Live/Discord collapse to one Master', () => {
		const base = defaultStudioProfile();
		const legacy = {
			...base,
			settings: {...base.settings, masterInMigrated: false, audioShareDestination: 'discord' as const},
			routes: [
				{id: 'a', fromId: 'voice-mic', toId: 'fluxer-voice', enabled: true, gainDb: -3, mainOutput: true},
				{id: 'b', fromId: 'live-bus', toId: 'discord-bot', enabled: true, gainDb: -6},
				{id: 'c', fromId: 'voice-mic', toId: 'local-monitor', enabled: true, gainDb: 0},
				{id: 'u', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0},
			],
		};
		const migrated = migrateStudioProfile(legacy);
		expect(migrated.settings.masterInMigrated).toBe(true);
		expect(migrated.routes).toContainEqual(
			expect.objectContaining({id: 'a', toId: 'master-in', gainDb: -3, mainOutput: true}),
		);
		expect(migrated.routes.find((r) => r.id === 'a')?.masterDestination).toBeUndefined();
		// Legacy Discord route is plain Master (Discord hears Master OUT).
		expect(migrated.routes).toContainEqual(
			expect.objectContaining({id: 'b', toId: 'master-in', gainDb: -6}),
		);
		expect(migrated.routes.find((r) => r.id === 'b')?.masterDestination).toBeUndefined();
		expect(migrated.routes).toContainEqual(
			expect.objectContaining({id: 'c', toId: 'master-in', masterDestination: 'local-monitor'}),
		);
		// Plain MasterIN is Master (no unset Out state).
		expect(migrated.routes.find((r) => r.id === 'u')?.masterDestination).toBeUndefined();
		// Audio-share destination/track choices removed and deleted.
		expect('audioShareDestination' in migrated.settings).toBe(false);
		expect('legacyAudioShareDestination' in migrated.settings).toBe(false);
		expect('audioShareTrackName' in migrated.settings).toBe(false);
		// Always canonicalized, even after migration; a converted
		// Discord route next to an existing Live route is dropped
		// instead of doubling into Master OUT.
		const again = migrateStudioProfile({
			...migrated,
			routes: [
				{id: 'd', fromId: 'live-bus', toId: 'discord-bot', enabled: true, gainDb: 0},
				{id: 'e', fromId: 'live-bus', toId: 'fluxer-live', enabled: true, gainDb: 0, mainOutput: true},
			],
		});
		expect(again.routes.some((r) => r.id === 'd')).toBe(false);
		expect(again.routes).toContainEqual(
			expect.objectContaining({id: 'e', toId: 'master-in'}),
		);
	});

	it('Monitor route is a Master OUT playback switch: preserved, never retargeted to Master', () => {
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			routes: [
				{id: 'm', fromId: 'input-1', toId: 'master-in', masterDestination: 'local-monitor', enabled: true, gainDb: -6, pan: -0.5},
			],
		});
		// Stored state survives migration (reversible); the route
		// does not become a Master route, so a cue-only source
		// never starts transmitting.
		expect(migrated.routes).toContainEqual(
			expect.objectContaining({
				id: 'm',
				toId: 'master-in',
				masterDestination: 'local-monitor',
				enabled: true,
				gainDb: -6,
				pan: -0.5,
			}),
		);
		expect(reachesMaster(migrated.routes, 'input-1')).toBe(false);
		expect(localMonitorPlaybackEnabled(migrated.routes)).toBe(true);
		// Muted/disabled switch routes keep local playback off.
		for (const patch of [{muted: true}, {enabled: false}]) {
			expect(
				localMonitorPlaybackEnabled(
					migrated.routes.map((route) => ({...route, ...patch})),
				),
			).toBe(false);
		}
		// Monitor playback is Master OUT itself: a render-loopback
		// input with only a Monitor switch route feeds nothing
		// back, so it is not self-capture (Master route is).
		const source = {
			id: 'input-1',
			kind: 'mixer-input' as const,
			name: 'Input 1',
			enabled: true,
			deviceId: 'dev-1',
			channelPairStart: 0,
			inputKind: 'wasapi-loopback' as const,
		};
		expect(renderLoopbackSelfCapture({routes: migrated.routes, sources: [source]})).toBe(false);
		expect(
			renderLoopbackSelfCapture({
				routes: [{id: 'x', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0}],
				sources: [source],
			}),
		).toBe(true);
	});

	it('audio share designated output: legacy inherits first mixer output, explicit clear stays', () => {
		const base = defaultStudioProfile();
		const {audioShareOutput: _absent, ...legacySettings} = base.settings;
		const legacy = {
			...base,
			settings: {...legacySettings, audioShareEnabled: true},
			dawShare: {
				inputs: [
					{
						id: '{render-1}',
						group: 'render-loopback' as const,
						inputKind: 'wasapi-loopback' as const,
						name: 'Speakers',
						deviceId: '{render-1}',
						targetProcessId: null,
						targetProcessName: null,
					},
				],
			},
		};
		const migrated = migrateStudioProfile(legacy);
		expect(migrated.settings.audioShareOutput).toMatchObject({id: '{render-1}', name: 'Speakers'});
		// Explicitly cleared designation is not re-inherited.
		const cleared = migrateStudioProfile({
			...legacy,
			settings: {...legacy.settings, audioShareOutput: null},
		});
		expect(cleared.settings.audioShareOutput).toBeNull();
		// A saved designation survives independently of mixer inputs.
		const designated = migrateStudioProfile({
			...legacy,
			settings: {
				...legacy.settings,
				audioShareOutput: {
					id: 'process:200:DAW.exe',
					group: 'process-loopback' as const,
					inputKind: 'wasapi-process-loopback' as const,
					name: 'DAW',
					deviceId: null,
					targetProcessId: 200,
					targetProcessName: 'DAW.exe',
				},
			},
		});
		expect(designated.settings.audioShareOutput).toMatchObject({name: 'DAW', targetProcessId: 200});
		// An IF loopback designation keeps its channel pair, or
		// audio share would capture pair 1-2 instead of the
		// designated pair.
		const ifDesignated = migrateStudioProfile({
			...legacy,
			settings: {
				...legacy.settings,
				audioShareOutput: {
					id: '{if-1}',
					group: 'capture' as const,
					inputKind: 'asio-loopback' as const,
					name: 'IF Loopback',
					deviceId: '{if-1}',
					targetProcessId: null,
					targetProcessName: null,
					channelPairStart: 2,
				},
			},
		});
		expect(ifDesignated.settings.audioShareOutput).toMatchObject({id: '{if-1}', channelPairStart: 2});
	});

	it('session boundary: persisted audio-share ON initializes OFF, output preserved', () => {
		const base = defaultStudioProfile();
		const output = {
			id: '{if-1}',
			group: 'capture' as const,
			inputKind: 'asio-loopback' as const,
			name: 'IF Loopback',
			deviceId: '{if-1}',
			targetProcessId: null,
			targetProcessName: null,
			channelPairStart: 2,
		};
		const persistedOn: StudioProfile = {
			...base,
			settings: {...base.settings, audioShareEnabled: true, audioShareOutput: output},
		};
		const initialized = initializeAudioShareForSession(persistedOn);
		expect(initialized.reset).toBe(true);
		expect(initialized.profile.settings.audioShareEnabled).toBe(false);
		// Designation (incl. IF pair) and all else preserved.
		expect(initialized.profile.settings.audioShareOutput).toEqual(output);
		expect(initialized.profile.revision).toBe(persistedOn.revision);
		// Already OFF: same profile, no reset (idempotent).
		const again = initializeAudioShareForSession(initialized.profile);
		expect(again.reset).toBe(false);
		expect(again.profile).toBe(initialized.profile);
	});

	it('flags cycles and duplicates (mixer input to Master is legitimate)', () => {
		const profile: StudioProfile = {
			...defaultStudioProfile(),
			routes: [
				{id: 'r2', fromId: 'bus-1', toId: 'master-in', enabled: true, gainDb: 0},
				{id: 'r3', fromId: 'bus-1', toId: 'master-in', enabled: true, gainDb: 0},
				{id: 'r4', fromId: 'bus-1', toId: 'bus-1', enabled: true, gainDb: 0},
			],
		};
		const kinds = validateRouting(profile).map((problem) => problem.kind);
		expect(kinds).toContain('duplicate-route');
		expect(kinds).toContain('cycle');
	});

	it('output-as-input is legitimate: output loopback / app output / bus output need no warning', () => {
		const base = defaultStudioProfile();
		const profile: StudioProfile = {
			...base,
			sources: [
				...base.sources,
				{...base.sources[0]!, id: 'render-out', kind: 'mixer-input' as const, name: '出力ループバック', inputKind: 'wasapi-loopback' as const},
				{...base.sources[0]!, id: 'app-out', kind: 'mixer-input' as const, name: 'アプリ出力', inputKind: 'wasapi-process-loopback' as const},
			],
			routes: [
				{id: 'r-out', fromId: 'render-out', toId: 'live-bus', enabled: true, gainDb: 3},
				{id: 'r-app', fromId: 'app-out', toId: 'mix-bus', enabled: true, gainDb: 0},
				// Bus output re-assigned as an input (submix), no loop back.
				{id: 'r-bus', fromId: 'mix-bus', toId: 'record-bus', enabled: true, gainDb: 6},
			],
		};
		expect(validateRouting(profile).filter((problem) => problem.kind === 'cycle')).toEqual([]);
		expect(findFeedbackLoops(profile.routes)).toEqual([]);
		expect(effectiveRouteGainDb(profile.routes, profile.routes[0]!)).toBe(3);
	});

	it('feedback loop: path shown, gain capped, assignment preserved (never auto-disabled)', () => {
		const routes = [
			{id: 'r1', fromId: 'live-bus', toId: 'mix-bus', enabled: true, gainDb: 6},
			{id: 'r2', fromId: 'mix-bus', toId: 'live-bus', enabled: true, gainDb: 0},
			{id: 'r3', fromId: 'input-1', toId: 'live-bus', enabled: true, gainDb: 3},
		];
		const loops = findFeedbackLoops(routes);
		expect(loops.map((loop) => loop.routeId).sort()).toEqual(['r1', 'r2']);
		expect(loops.find((loop) => loop.routeId === 'r1')?.path).toEqual(['live-bus', 'mix-bus', 'live-bus']);
		expect(effectiveRouteGainDb(routes, routes[0]!)).toBe(FEEDBACK_LOOP_GAIN_CAP_DB);
		expect(effectiveRouteGainDb(routes, routes[2]!)).toBe(3);
		// Stored intent untouched: assignment and gainDb survive validation.
		const profile: StudioProfile = {...defaultStudioProfile(), routes};
		const problems = validateRouting(profile).filter((problem) => problem.kind === 'cycle');
		expect(problems).toHaveLength(2);
		expect(problems[0]?.loopPath).toContain('live-bus');
		expect(problems[0]?.gainCapDb).toBe(FEEDBACK_LOOP_GAIN_CAP_DB);
		expect(profile.routes.every((route) => route.enabled)).toBe(true);
		expect(profile.routes[0]?.gainDb).toBe(6);
		// One-click mute breaks the loop and restores the stored gain.
		const muted = routes.map((route) => (route.id === 'r2' ? {...route, muted: true} : route));
		expect(findFeedbackLoops(muted)).toEqual([]);
		expect(effectiveRouteGainDb(muted, muted[0]!)).toBe(6);
		// Self-loop is a loop too.
		expect(findFeedbackLoops([{id: 's', fromId: 'live-bus', toId: 'live-bus', enabled: true, gainDb: 12}])[0]?.path)
			.toEqual(['live-bus', 'live-bus']);
	});
});

describe('built-in insert plugins (EQ / compressor / gate / gain+limiter)', () => {
	it('createBuiltinSlot makes a zero-latency slot with neutral defaults and no file', () => {
		const eq = createBuiltinSlot('eq', 'builtin-1');
		expect(eq).toMatchObject({
			id: 'builtin-1',
			classId: null,
			name: 'iEQ',
			path: '',
			enabled: true,
			bypassed: false,
			stateBase64: null,
			builtinKind: 'eq',
		});
		expect(eq.builtinParams).toEqual(DEFAULT_BUILTIN_PARAMS.eq);
		// Exactly three type-selectable sections (0=HP, 1=peaking, 2=LP),
		// defaulting HP -> peaking -> LP, plus output trim.
		expect(eq.builtinParams).toEqual({
			section1Type: 0,
			section1Enabled: false,
			section1Freq: 80,
			section1GainDb: 0,
			section1Q: 0.707,
			section1Slope: 12,
			section2Type: 1,
			section2Enabled: true,
			section2Freq: 1000,
			section2GainDb: 0,
			section2Q: 0.707,
			section2Slope: 12,
			section3Type: 2,
			section3Enabled: false,
			section3Freq: 18000,
			section3GainDb: 0,
			section3Q: 0.707,
			section3Slope: 12,
			outputTrimDb: 0,
		});
		expect(BUILTIN_PLUGIN_DEFS.eq.description).toContain('各セクションHP／ピーキング／LP切替');
		expect(BUILTIN_PLUGIN_DEFS.eq.description).toContain('既定HP→ピーキング→LP');
		expect(createBuiltinSlot('compressor', 'c1').name).toBe('iCOMP');
		expect(createBuiltinSlot('compressor', 'c1').builtinParams).toEqual({
			rms: false,
			thresholdDb: -18,
			ratio: 3,
			kneeDb: 6,
			attackMs: 10,
			releaseMs: 120,
			makeupDb: 0,
		});
		expect(Object.keys(DEFAULT_BUILTIN_PARAMS.compressor).sort()).toEqual(
			['attackMs', 'kneeDb', 'makeupDb', 'ratio', 'releaseMs', 'rms', 'thresholdDb'].sort(),
		);
		// No standalone limiter kind remains.
		expect(Object.keys(BUILTIN_PLUGIN_DEFS).sort()).toEqual(['compressor', 'eq', 'gain', 'gate']);
		// Gate is a built-in insert (not an always-on strip
		// processor), with the former strip gate's defaults plus range.
		const gate = createBuiltinSlot('gate', 'g1');
		expect(gate).toMatchObject({
			id: 'g1',
			classId: null,
			name: 'iGATE',
			path: '',
			enabled: true,
			bypassed: false,
			stateBase64: null,
			builtinKind: 'gate',
		});
		expect(gate.builtinParams).toEqual({
			thresholdDb: -45,
			attackMs: 2,
			holdMs: 100,
			releaseMs: 150,
			rangeDb: -60,
		});
		expect(Object.keys(DEFAULT_BUILTIN_PARAMS.gate).sort()).toEqual(
			['attackMs', 'holdMs', 'rangeDb', 'releaseMs', 'thresholdDb'].sort(),
		);
		expect(BUILTIN_PLUGIN_DEFS.gate.label).toBe('iGATE');
		// Unified display names, no prefix: shared constant is
		// the single source (native engine mirrors it).
		expect(BUILTIN_PLUGIN_DISPLAY_NAMES).toEqual({
			gate: 'iGATE',
			eq: 'iEQ',
			compressor: 'iCOMP',
			gain: 'iLIMIT',
		});
		expect(BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL).toBe('iEQ／iGATE／iCOMP／iLIMIT');
		for (const [kind, def] of Object.entries(BUILTIN_PLUGIN_DEFS)) {
			expect(def.label).toBe(builtinPluginDisplayName(kind));
			expect(def.label).not.toContain('内蔵');
		}
		expect(builtinPluginDisplayName('limiter')).toBeUndefined();
		expect(builtinPluginDisplayName(null)).toBeUndefined();
		expect(isBuiltinSlot(gate)).toBe(true);
		// Gain (iLIMIT): -inf to +48 dB, 0 dB default, limiter off, attack 0.01ms.
		const gain = createBuiltinSlot('gain', 'gain-1');
		expect(gain).toMatchObject({
			id: 'gain-1',
			classId: null,
			name: 'iLIMIT',
			path: '',
			enabled: true,
			bypassed: false,
			stateBase64: null,
			builtinKind: 'gain',
		});
		expect(gain.builtinParams).toEqual({gainDb: 0, limiterEnabled: false, limiterCeilingDb: -1, limiterThresholdDb: -3, limiterAttackMs: 0.01, limiterReleaseMs: 100});
		expect(BUILTIN_PLUGIN_DEFS.gain.description).toContain('アタック最短0.01ms・リリース最短1ms');
		expect(BUILTIN_PLUGIN_DEFS.gain.description).not.toContain('トゥルーピーク');
		expect(BUILTIN_PLUGIN_DEFS.gain.label).toBe('iLIMIT');
		expect(isBuiltinSlot(gain)).toBe(true);
		for (const def of Object.values(BUILTIN_PLUGIN_DEFS)) {
			expect(def.latencySamples).toBe(0);
			expect(def.description.length).toBeGreaterThan(0);
		}
		expect(isBuiltinSlot(eq)).toBe(true);
		expect(isBuiltinSlot({builtinKind: null})).toBe(false);
		expect(isBuiltinSlot({})).toBe(false);
		expect(isBuiltinSlot(null)).toBe(false);
		// Mutating a slot's params must not touch the shared defaults.
		(eq.builtinParams as Record<string, number>).section2GainDb = 9;
		expect(DEFAULT_BUILTIN_PARAMS.eq.section2GainDb).toBe(0);
	});

	it('normalizeBuiltinParams fills defaults, clamps ranges and drops unknown keys', () => {
		const eq = normalizeBuiltinParams('eq', {
			section1Enabled: 'yes',
			section1Type: -2,
			section2Type: 1.6,
			section3Type: 99,
			section1Freq: 5,
			section1Slope: 24,
			section3Slope: 13,
			section2Freq: 999999,
			section2GainDb: 40,
			section2Q: 0,
			outputTrimDb: Number.NaN,
			bogusKey: 123,
		});
		expect(eq.section1Enabled).toBe(false);
		// Types snap to integers 0..2 (0=HP, 1=peaking, 2=LP).
		expect(eq.section1Type).toBe(0);
		expect(eq.section2Type).toBe(2);
		expect(eq.section3Type).toBe(2);
		expect(normalizeBuiltinParams('eq', {section2Type: 0.4}).section2Type).toBe(0);
		expect(eq.section1Freq).toBe(20);
		expect(eq.section1Slope).toBe(24);
		expect(eq.section3Slope).toBe(12);
		expect(eq.section2Freq).toBe(20000);
		expect(eq.section2GainDb).toBe(15);
		expect(eq.section2Q).toBe(0.3);
		expect(eq.outputTrimDb).toBe(0);
		expect(eq).not.toHaveProperty('bogusKey');
		expect(Object.keys(eq).sort()).toEqual(Object.keys(DEFAULT_BUILTIN_PARAMS.eq).sort());

		const comp = normalizeBuiltinParams('compressor', {ratio: 100, attackMs: 0, makeupDb: 99, bogusKey: 1});
		expect(comp.ratio).toBe(20);
		expect(comp.attackMs).toBe(1);
		expect(comp.makeupDb).toBe(24);
		expect(comp.thresholdDb).toBe(-18);
		expect(Object.keys(comp).sort()).toEqual(Object.keys(DEFAULT_BUILTIN_PARAMS.compressor).sort());

		const gainLim = normalizeBuiltinParams('gain', {
			gainDb: 12,
			limiterEnabled: true,
			limiterTruePeak: true,
			limiterCeilingDb: 3,
			limiterThresholdDb: -99,
			limiterAttackMs: 999999,
			limiterReleaseMs: 99999,
			upwardMaxBoostDb: 18,
		});
		expect(gainLim).toEqual({gainDb: 12, limiterEnabled: true, limiterCeilingDb: 0, limiterThresholdDb: -24, limiterAttackMs: 100, limiterReleaseMs: 1000});
		expect(gainLim).not.toHaveProperty('limiterTruePeak');
		// Legacy microsecond times convert to ms once and clamp
		// to the Gate 3 minimums (attack 0.01ms, release 1ms).
		expect(normalizeBuiltinParams('gain', {limiterReleaseMs: 250}).limiterReleaseMs).toBe(250);
		expect(normalizeBuiltinParams('gain', {limiterAttackUs: 0, limiterReleaseUs: 0})).toMatchObject({limiterAttackMs: 0.01, limiterReleaseMs: 1});
		expect(normalizeBuiltinParams('gain', {limiterAttackUs: 500, limiterReleaseUs: 250000})).toMatchObject({limiterAttackMs: 0.5, limiterReleaseMs: 250});
		expect(normalizeBuiltinParams('gain', {limiterAttackMs: -1, limiterReleaseMs: -1})).toMatchObject({limiterAttackMs: 0.01, limiterReleaseMs: 1});
		expect(normalizeBuiltinParams('compressor', {attackMs: 0, releaseMs: 0})).toMatchObject({attackMs: 1, releaseMs: 1});
		expect(gainLim).not.toHaveProperty('upwardMaxBoostDb');
		expect(normalizeBuiltinParams('eq', undefined)).toEqual(DEFAULT_BUILTIN_PARAMS.eq);

		const gate = normalizeBuiltinParams('gate', {
			thresholdDb: -999,
			attackMs: 999,
			holdMs: -5,
			releaseMs: 0,
			rangeDb: 12,
			bogusKey: 1,
		});
		expect(gate).toEqual({thresholdDb: -90, attackMs: 500, holdMs: 0, releaseMs: 1, rangeDb: 0});
		expect(gate).not.toHaveProperty('bogusKey');
		expect(normalizeBuiltinParams('gate', {thresholdDb: 3, attackMs: -1, holdMs: 99999, releaseMs: 99999, rangeDb: -999})).toEqual({
			thresholdDb: 0,
			attackMs: 0.1,
			holdMs: 2000,
			releaseMs: 2000,
			// Range bottom is the -90 dB -inf sentinel (exact
			// silence), matching the editor knob.
			rangeDb: -90,
		});
		expect(normalizeBuiltinParams('gate', null)).toEqual(DEFAULT_BUILTIN_PARAMS.gate);
		expect(normalizeBuiltinParams('gate', {thresholdDb: Number.NaN}).thresholdDb).toBe(-45);
		expect(normalizeBuiltinParams('gate', {rangeDb: -90}).rangeDb).toBe(-90);
		// Gain: -inf sentinel to +48 dB, unknown keys dropped.
		expect(normalizeBuiltinParams('gain', {gainDb: 999, bogusKey: 1})).toEqual({...DEFAULT_BUILTIN_PARAMS.gain, gainDb: 48});
		expect(normalizeBuiltinParams('gain', {gainDb: -999})).toEqual({...DEFAULT_BUILTIN_PARAMS.gain, gainDb: -90});
		expect(normalizeBuiltinParams('gain', {gainDb: Number.NaN})).toEqual(DEFAULT_BUILTIN_PARAMS.gain);
		expect(normalizeBuiltinParams('gain', null)).toEqual(DEFAULT_BUILTIN_PARAMS.gain);
	});

	it('eqResponseDb is flat at defaults, three peaking sections boost, and HP/LP attenuate', () => {
		for (const freq of [20, 100, 1000, 8000, 16000]) {
			expect(eqResponseDb(DEFAULT_BUILTIN_PARAMS.eq, freq)).toBeCloseTo(0, 6);
		}
		expect(eqResponseDb(null, 1000)).toBeCloseTo(0, 6);

		const boosted = {...DEFAULT_BUILTIN_PARAMS.eq, section2GainDb: 6};
		expect(eqResponseDb(boosted, 1000)).toBeCloseTo(6, 1);
		expect(eqResponseDb(boosted, 100)).toBeLessThan(1);
		const cut = {...DEFAULT_BUILTIN_PARAMS.eq, section2GainDb: -6, section2Enabled: false};
		expect(eqResponseDb(cut, 1000)).toBeCloseTo(0, 6);

		// All three sections switched to peaking: each bell boosts at its
		// centre (200 Hz / 1 kHz / 5 kHz, +6 dB each).
		const threeBells = {
			...DEFAULT_BUILTIN_PARAMS.eq,
			section1Type: 1,
			section1Enabled: true,
			section1Freq: 200,
			section1GainDb: 6,
			section2GainDb: 6,
			section3Type: 1,
			section3Enabled: true,
			section3Freq: 5000,
			section3GainDb: 6,
		};
		for (const freq of [200, 1000, 5000]) {
			expect(eqResponseDb(threeBells, freq)).toBeGreaterThan(5);
			expect(eqResponseDb(threeBells, freq)).toBeLessThan(10);
		}

		const hp = {...DEFAULT_BUILTIN_PARAMS.eq, section1Enabled: true};
		expect(eqResponseDb(hp, 20)).toBeLessThan(-12);
		expect(eqResponseDb(hp, 1000)).toBeCloseTo(0, 1);
		const hp24 = {...hp, section1Slope: 24};
		expect(eqResponseDb(hp24, 20)).toBeLessThan(eqResponseDb(hp, 20));

		const lp = {...DEFAULT_BUILTIN_PARAMS.eq, section3Enabled: true, section3Freq: 8000};
		expect(eqResponseDb(lp, 16000)).toBeLessThan(-6);
		// Types are selectable in any position, not tied to the defaults:
		// section 1 as LP and section 3 as HP behave the same way.
		const swappedLp = {...DEFAULT_BUILTIN_PARAMS.eq, section1Type: 2, section1Enabled: true, section1Freq: 8000};
		expect(eqResponseDb(swappedLp, 16000)).toBeLessThan(-6);
		const swappedHp = {...DEFAULT_BUILTIN_PARAMS.eq, section3Type: 0, section3Enabled: true, section3Freq: 80};
		expect(eqResponseDb(swappedHp, 20)).toBeLessThan(-12);
		expect(eqResponseDb({...DEFAULT_BUILTIN_PARAMS.eq, outputTrimDb: -3}, 1000)).toBeCloseTo(-3, 6);
		// Sample-rate aware: same shape at 44.1 kHz.
		expect(eqResponseDb(boosted, 1000, 44100)).toBeCloseTo(6, 1);
	});

	it('profile migration preserves built-in slots and params, path stays empty', () => {
		// EQ migration: partial/foreign params normalize to the 3-section
		// type-selectable model (default HP -> peaking -> LP), unknown
		// keys dropped.
		const eqMigrated = migrateStudioProfile({
			...defaultStudioProfile(),
			voiceFx: {
				...defaultStudioProfile().voiceFx,
				vst3Slots: [
					{
						...createBuiltinSlot('eq', 'builtin-eq-mig'),
						builtinParams: {section1Enabled: true, section2GainDb: 3, bogusKey: 1},
						path: '/somewhere/Eq.vst3',
					},
				],
			},
		});
		expect(eqMigrated.voiceFx.vst3Slots[0]).toMatchObject({builtinKind: 'eq', path: '', classId: null});
		expect(eqMigrated.voiceFx.vst3Slots[0]!.builtinParams).toEqual({
			...DEFAULT_BUILTIN_PARAMS.eq,
			section1Enabled: true,
			section2GainDb: 3,
		});
		// Gain on the master chain (A-E) survives migration with
		// params clamped to -inf..+48, and a mixer preset that
		// references it by slot id keeps its enabled/bypassed state.
		const gainBase = defaultStudioProfile();
		const gainMigrated = migrateStudioProfile({
			...gainBase,
			masterInserts: [
				{...createBuiltinSlot('gain', 'master-gain'), builtinParams: {gainDb: 999}},
				{...createBuiltinSlot('gate', 'master-gate'), builtinParams: {rangeDb: -90}},
			],
			settings: {
				...gainBase.settings,
				mixerPresets: [{
					name: 'gain preset',
					stripsJson: '[]',
					mixerJson: JSON.stringify({
						version: 2,
						master: {insertSlots: [{id: 'master-gain', enabled: true, bypassed: true}]},
					}),
				}],
			},
		});
		expect(gainMigrated.masterInserts[0]).toMatchObject({builtinKind: 'gain', path: '', classId: null});
		expect(gainMigrated.masterInserts[0]!.builtinParams).toEqual({...DEFAULT_BUILTIN_PARAMS.gain, gainDb: 48});
		expect(gainMigrated.masterInserts[1]!.builtinParams).toMatchObject({rangeDb: -90});
		const presetJson = JSON.parse(gainMigrated.settings.mixerPresets[0]!.mixerJson!);
		expect(presetJson.master.insertSlots).toEqual([{id: 'master-gain', enabled: true, bypassed: true}]);
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					{
						...createBuiltinSlot('compressor', 'builtin-comp'),
						builtinParams: {thresholdDb: -24, ratio: 4},
						// Stale file fields on a built-in are cleared.
						path: '/somewhere/Comp.vst3',
						classId: 'ABC',
						stateBase64: 'AAAA',
					},
					{
						id: 'builtin-limiter',
						name: '内蔵リミッター',
						path: '',
						classId: null,
						enabled: true,
						bypassed: true,
						stateBase64: null,
						builtinKind: 'limiter',
						builtinParams: {ceilingDb: -2, thresholdDb: -6, releaseMs: 250, upwardThresholdDb: -30, upwardMaxBoostDb: 6, bogusKey: 1},
					},
					{
						id: 'vst-1',
						classId: 'XYZ',
						name: 'External',
						path: '/plugins/External.vst3',
						enabled: true,
						bypassed: false,
						stateBase64: null,
					},
					{
						id: 'future-1',
						classId: null,
						name: 'Future',
						path: '',
						enabled: true,
						bypassed: false,
						stateBase64: null,
						builtinKind: 'reverb',
						builtinParams: {wet: 50},
					},
				],
			},
		});
		const [comp, limiter, vst, future] = migrated.voiceFx.vst3Slots;
		// Former limiter migrates to gain+limiter on, upward dropped.
		expect(comp).toMatchObject({builtinKind: 'compressor', path: '', classId: null, stateBase64: null});
		expect(comp!.builtinParams).toEqual({...DEFAULT_BUILTIN_PARAMS.compressor, thresholdDb: -24, ratio: 4});
		expect(limiter).toMatchObject({id: 'builtin-limiter', name: 'iLIMIT', builtinKind: 'gain', path: '', classId: null, stateBase64: null, bypassed: true});
		expect(limiter!.builtinParams).toEqual({
			gainDb: 0,
			limiterEnabled: true,
			limiterCeilingDb: -2,
			limiterThresholdDb: -6,
			limiterAttackMs: 0.01,
			limiterReleaseMs: 250,
		});
		expect(vst).toMatchObject({path: '/plugins/External.vst3', classId: 'XYZ'});
		// Unknown kind: slot kept, kind dropped to null, params removed.
		expect(future).toMatchObject({id: 'future-1', builtinKind: null});
		expect(future).not.toHaveProperty('builtinParams');
	});

	it('built-in slots survive a save/load round trip with path empty', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-builtin-test-'));
		try {
			const base = defaultStudioProfile();
			const profile: StudioProfile = {
				...base,
				voiceFx: {
					...base.voiceFx,
					vst3Slots: [
						{...createBuiltinSlot('eq', 'builtin-eq'), builtinParams: {...DEFAULT_BUILTIN_PARAMS.eq, section2GainDb: 3}},
					],
				},
			};
			saveStudioProfile(root, profile);
			const stored = JSON.parse(fs.readFileSync(path.join(root, 'studio-profile.json'), 'utf8')) as StudioProfile;
			expect(stored.voiceFx.vst3Slots[0]!.path).toBe('');
			const loaded = loadStudioProfile(root).profile;
			expect(loaded.voiceFx.vst3Slots[0]).toMatchObject({builtinKind: 'eq', path: '', name: 'iEQ'});
			expect(loaded.voiceFx.vst3Slots[0]!.builtinParams?.section2GainDb).toBe(3);
		} finally {
			fs.rmSync(root, {recursive: true, force: true});
		}
	});

	it('new default profile has no gate insert and is born migrated', () => {
		const profile = defaultStudioProfile();
		expect(profile.settings.gateInsertMigrated).toBe(true);
		expect(profile.voiceFx.vst3Slots.some((slot) => slot.builtinKind === 'gate')).toBe(false);
		// Legacy fields are not generated in new profiles.
		expect('processors' in profile.voiceFx).toBe(false);
		expect(profile.voiceFx.inputDeviceId).toBeUndefined();
		expect('sampleRate' in profile).toBe(false);
		for (const key of ['mixerShowInserts', 'deviceSampleRate', 'gateThresholdDb', 'screenShareAppAudio', 'mixerWindowConfigs', 'audioShareDestination', 'audioShareTrackName', 'detectedCores', 'machineDetected', 'currentTierReason']) {
			expect(key in profile.settings, key).toBe(false);
		}
		// Loading it back must not auto-add a gate either.
		const migrated = migrateStudioProfile(profile);
		expect(migrated.voiceFx.vst3Slots).toEqual([]);
		expect(migrated.settings.gateInsertMigrated).toBe(true);
	});

	it('master pan removal deletes the field and master inserts start empty', () => {
		const base = defaultStudioProfile();
		expect(base.masterInserts).toEqual([]);
		expect('legacyMasterPan' in base.settings).toBe(false);
		const legacy = {
			...base,
			masterInserts: undefined,
			settings: {...base.settings, masterPan: -0.75},
		};
		const migrated = migrateStudioProfile(legacy);
		expect(migrated.masterInserts).toEqual([]);
		expect('legacyMasterPan' in migrated.settings).toBe(false);
		expect((migrated.settings as unknown as Record<string, unknown>).masterPan).toBeUndefined();
		// Idempotent: neither field returns.
		const again = migrateStudioProfile(migrated);
		expect('legacyMasterPan' in again.settings).toBe(false);
		// Master inserts normalize with capacity exactly 5.
		const withMaster = migrateStudioProfile({
			...base,
			masterInserts: [
				{id: 'm-limiter', name: '内蔵リミッター', path: '', classId: null, enabled: true, bypassed: false, stateBase64: null, builtinKind: 'limiter', builtinParams: {ceilingDb: -1, thresholdDb: -3, releaseMs: 100}},
				...Array.from({length: 6}, (_, i) => ({
					id: `m-${i}`,
					classId: null,
					name: `P${i}`,
					path: `C:/VST3/P${i}.vst3`,
					enabled: true,
					bypassed: false,
					stateBase64: null,
				})),
			],
		});
		expect(withMaster.masterInserts).toHaveLength(7); // legacy preserved, unrouted
		expect(withMaster.masterInserts[0]).toMatchObject({builtinKind: 'gain', path: ''});
		expect(withMaster.masterInserts[0]!.builtinParams).toMatchObject({limiterEnabled: true});
	});


	it('output preamp removal deletes the fields; input preamp extends to 398%', () => {
		const base = defaultStudioProfile();
		expect('legacyMasterOutputPreampPercent' in base.settings).toBe(false);
		expect(base.strips.every((strip) => strip.preampPercent === 100)).toBe(true);
		const legacy = {
			...base,
			strips: [...base.strips, {...base.strips[0]!, sourceId: 'input-1'}].map((strip, i) => ({...strip, preampPercent: i === 0 ? 398 : 999, outputPreampPercent: 25})),
			buses: base.buses.map((bus, i) => (i === 0 ? {...bus, preampPercent: 200, outputPreampPercent: 0} : bus)),
			settings: {...base.settings, masterOutputPreampPercent: 50, gateInsertMigrated: true},
		};
		const migrated = migrateStudioProfile(legacy);
		// Current gain preserved: 398% kept, over-range clamped to 398.
		expect(migrated.strips[0]?.preampPercent).toBe(398);
		expect(migrated.strips[1]?.preampPercent).toBe(398);
		expect(migrated.buses[0]?.preampPercent).toBe(200);
		// Legacy output values deleted with the live fields.
		expect('legacyOutputPreampPercent' in migrated.strips[0]!).toBe(false);
		expect('legacyOutputPreampPercent' in migrated.buses[0]!).toBe(false);
		expect('legacyMasterOutputPreampPercent' in migrated.settings).toBe(false);
		expect((migrated.strips[0] as unknown as Record<string, unknown>).outputPreampPercent).toBeUndefined();
		expect((migrated.buses[0] as unknown as Record<string, unknown>).outputPreampPercent).toBeUndefined();
		expect((migrated.settings as unknown as Record<string, unknown>).masterOutputPreampPercent).toBeUndefined();
		// Idempotent.
		const again = migrateStudioProfile(migrated);
		expect('legacyMasterOutputPreampPercent' in again.settings).toBe(false);
		expect('legacyOutputPreampPercent' in again.strips[0]!).toBe(false);
	});

	it('Pre/Post and Window-config removal deletes taps and configs', () => {
		const base = defaultStudioProfile();
		expect('legacyMixerMeterMode' in base.settings).toBe(false);
		const legacy = {
			...base,
			routes: base.routes.map((route, i) => (i === 0 ? {...route, preFader: true} : route)),
			settings: {
				...base.settings,
				mixerMeterMode: 'pre' as const,
				mixerWindowConfigs: [
					{narrow: true, wideMeters: false, meterMode: 'pre' as const, peakHold: '3s' as const, heightPx: 300, bottomCollapsed: true},
				],
			},
		};
		const migrated = migrateStudioProfile(legacy);
		// Deleted; live fields never return (sends/meters post-fader).
		expect('legacyPreFader' in migrated.routes[0]!).toBe(false);
		expect((migrated.routes[0] as unknown as Record<string, unknown>).preFader).toBeUndefined();
		expect('legacyMixerMeterMode' in migrated.settings).toBe(false);
		expect((migrated.settings as unknown as Record<string, unknown>).mixerMeterMode).toBeUndefined();
		expect('mixerWindowConfigs' in migrated.settings).toBe(false);
		// Idempotent.
		const again = migrateStudioProfile(migrated);
		expect('legacyPreFader' in again.routes[0]!).toBe(false);
		expect('mixerWindowConfigs' in again.settings).toBe(false);
	});

	it('legacy pan depth folds into balance trim + gain and is deleted', () => {
		const base = defaultStudioProfile();
		const legacy = {
			...base,
			strips: [
				...base.strips,
				{...base.strips[0]!, sourceId: 'input-1', gainDb: -3, pan: 0.5, panLeft: -1, panRight: 1, legacyPanDepthDb: -3},
			],
		};
		const migrated = migrateStudioProfile(legacy);
		const strip = migrated.strips.find((entry) => entry.sourceId === 'input-1')!;
		expect('legacyPanDepthDb' in strip).toBe(false);
		// Effective matrix (fader gain x dual matrix) is preserved.
		const before = dualPanMatrix(-1, 1, 0);
		const bal = panGains(0.5, -3);
		const expected = {ll: before.ll * bal.left, lr: before.lr * bal.right, rl: before.rl * bal.left, rr: before.rr * bal.right};
		const after = dualPanMatrix(strip.panLeft!, strip.panRight!, strip.pan);
		const gainRatio = dbToGain(strip.gainDb - -3);
		for (const key of ['ll', 'lr', 'rl', 'rr'] as const) {
			expect(after[key] * gainRatio).toBeCloseTo(expected[key], 6);
		}
		// Second migration is stable (no refold).
		const again = migrateStudioProfile(migrated);
		const againStrip = again.strips.find((entry) => entry.sourceId === 'input-1')!;
		expect(againStrip.gainDb).toBeCloseTo(strip.gainDb, 9);
		expect(againStrip.pan).toBeCloseTo(strip.pan, 9);
	});

	it('settings panDepthDb is ignored and deleted (fixed -3 dB)', () => {
		const base = defaultStudioProfile();
		expect('panDepthDb' in base.settings).toBe(false);
		const migrated = migrateStudioProfile({
			...base,
			settings: {...base.settings, panDepthDb: -6},
		});
		expect('panDepthDb' in migrated.settings).toBe(false);
		const again = migrateStudioProfile(migrated);
		expect('panDepthDb' in again.settings).toBe(false);
	});

	it('abolished preset saved data is preserved exactly and unwired', () => {
		const base = defaultStudioProfile();
		const preset = {
			name: 'old',
			stripsJson: JSON.stringify([
				{sourceId: 'input-1', gainDb: 0, pan: 0, panLeft: -1, panRight: 1, legacyPanDepthDb: -6, legacyGroupId: 'A', legacyOutputPreampPercent: 50},
			]),
			mixerJson: JSON.stringify({
				version: 2,
				strips: [{sourceId: 'input-1', gainDb: 0, pan: 0, panLeft: -1, panRight: 1, legacyPanDepthDb: -6}],
				routes: [{id: 'r', fromId: 'input-1', toId: 'live-bus', legacyPreFader: true}],
				master: {gainDb: 0, legacyMasterPan: 0.5, panDepthDb: -6},
			}),
		};
		const migrated = migrateStudioProfile({
			...base,
			settings: {...base.settings, mixerPresets: [preset]},
		});
		// No truncation, scrubbing or rewriting of saved presets.
		expect(migrated.settings.mixerPresets[0]).toEqual(preset);
	});

	it('legacy app-audio / machine facts become runtime hints, not stored fields', () => {
		const raw = {
			...defaultStudioProfile(),
			settings: {
				...defaultStudioProfile().settings,
				screenShareAppAudio: false,
				detectedCores: 8,
				detectedRamGB: 16,
				detectedGpu: 'GeForce RTX',
				detectedHwEncoder: true,
				machineDetected: true,
				currentTierReason: 'old reason',
			},
		};
		expect(legacyProfileHints(raw)).toEqual({
			legacyScreenShareAppAudio: false,
			legacyMachineDetection: {cores: 8, totalRamGB: 16, gpuName: 'GeForce RTX', hwEncoder: true},
		});
		const migrated = migrateStudioProfile(raw);
		for (const key of ['screenShareAppAudio', 'detectedCores', 'machineDetected', 'currentTierReason']) {
			expect(key in migrated.settings, key).toBe(false);
		}
		expect(legacyProfileHints(migrated)).toEqual({});
	});

	it('existing profile migrates its strip gate to a gate insert at the chain end', () => {
		const base = defaultStudioProfile();
		const {gateInsertMigrated: _absent, ...legacySettings} = base.settings;
		const legacy = {
			...base,
			settings: {
				...legacySettings,
				gateEnabled: true,
				gateThresholdDb: -38,
				gateAttackMs: 5,
				gateHoldMs: 200,
				gateReleaseMs: 300,
			},
			strips: base.strips.map((strip) =>
				strip.sourceId === 'voice-mic' ? {...strip, gateEnabled: true} : {...strip, gateEnabled: false},
			),
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					createBuiltinSlot('eq', 'builtin-eq-legacy'),
					{
						id: 'vst-legacy',
						classId: 'XYZ',
						name: 'External',
						path: '/plugins/External.vst3',
						enabled: true,
						bypassed: false,
						stateBase64: null,
					},
				],
			},
		};
		const migrated = migrateStudioProfile(legacy);
		expect(migrated.settings.gateInsertMigrated).toBe(true);
		expect(migrated.voiceFx.vst3Slots.map((slot) => slot.id)).toEqual([
			'builtin-eq-legacy',
			'vst-legacy',
			'builtin-gate-migrated',
		]);
		const gate = migrated.voiceFx.vst3Slots[2]!;
		expect(gate).toMatchObject({
			name: 'iGATE',
			path: '',
			classId: null,
			stateBase64: null,
			enabled: true,
			bypassed: false,
			builtinKind: 'gate',
		});
		// Legacy settings.gate* params carry over; rangeDb is the new default.
		expect(gate.builtinParams).toEqual({
			thresholdDb: -38,
			attackMs: 5,
			holdMs: 200,
			releaseMs: 300,
			rangeDb: -60,
		});
	});

	it('migrated gate is bypassed when the old voice-strip gate was off', () => {
		const base = defaultStudioProfile();
		const legacy = {
			...base,
			settings: {...base.settings, gateInsertMigrated: false, gateThresholdDb: -50},
			strips: base.strips.map((strip) =>
				strip.sourceId === 'voice-mic' ? {...strip, gateEnabled: false} : strip,
			),
		};
		const migrated = migrateStudioProfile(legacy);
		const gate = migrated.voiceFx.vst3Slots.at(-1)!;
		expect(gate.builtinKind).toBe('gate');
		// Present and enabled in the chain, but bypassed: sound preserved.
		expect(gate.enabled).toBe(true);
		expect(gate.bypassed).toBe(true);
		expect(gate.builtinParams?.thresholdDb).toBe(-50);
		expect(migrated.settings.gateInsertMigrated).toBe(true);
	});

	it('gate migration is idempotent and never re-adds a deleted gate', () => {
		const base = defaultStudioProfile();
		const legacy: StudioProfile = {
			...base,
			settings: {...base.settings, gateInsertMigrated: false},
			strips: base.strips.map((strip) =>
				strip.sourceId === 'voice-mic' ? {...strip, gateEnabled: true} : strip,
			),
		};
		const once = migrateStudioProfile(legacy);
		expect(once.voiceFx.vst3Slots.filter((slot) => slot.builtinKind === 'gate')).toHaveLength(1);
		const twice = migrateStudioProfile(once);
		expect(twice.voiceFx.vst3Slots).toEqual(once.voiceFx.vst3Slots);
		expect(twice.settings.gateInsertMigrated).toBe(true);
		// User deletes the gate insert: the flag keeps it deleted.
		const deleted: StudioProfile = {
			...once,
			voiceFx: {...once.voiceFx, vst3Slots: once.voiceFx.vst3Slots.filter((slot) => slot.builtinKind !== 'gate')},
		};
		expect(migrateStudioProfile(deleted).voiceFx.vst3Slots.some((slot) => slot.builtinKind === 'gate')).toBe(false);
		// A gate insert already present (flag not yet set) is not duplicated.
		const alreadyHasGate: StudioProfile = {
			...base,
			settings: {...base.settings, gateInsertMigrated: false},
			voiceFx: {...base.voiceFx, vst3Slots: [createBuiltinSlot('gate', 'my-gate')]},
		};
		const marked = migrateStudioProfile(alreadyHasGate);
		expect(marked.voiceFx.vst3Slots.map((slot) => slot.id)).toEqual(['my-gate']);
		expect(marked.settings.gateInsertMigrated).toBe(true);
	});
});

describe('removed scene feature', () => {
	it('ignores legacy scenes and scene caps on migration', () => {
		const migrated = migrateStudioProfile({
			...defaultStudioProfile(),
			scenes: [{id: 'legacy', name: 'Legacy', placements: []}],
			activeSceneId: 'legacy',
			settings: {
				...defaultStudioProfile().settings,
				sceneWidth: 640,
				sceneHeight: 360,
				sceneFps: 12,
				screenShareSceneSource: true,
			},
		});
		expect(migrated).not.toHaveProperty('scenes');
		expect(migrated).not.toHaveProperty('activeSceneId');
		for (const key of ['sceneWidth', 'sceneHeight', 'sceneFps', 'screenShareSceneSource']) {
			expect(key in migrated.settings, key).toBe(false);
		}
		expect('legacyFixedSettings' in migrated.settings).toBe(false);
		expect(defaultStudioProfile()).not.toHaveProperty('scenes');
	});
});

describe('profile store', () => {
	let root: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-studio-test-'));
	});
	afterEach(() => {
		fs.rmSync(root, {recursive: true, force: true});
	});

	it('saves atomically, keeps a backup and recovers from corruption', () => {
		saveStudioProfile(root, defaultStudioProfile());
		const renamed = {...defaultStudioProfile(), settings: {...defaultStudioProfile().settings, masterGainDb: -7}};
		saveStudioProfile(root, renamed);
		expect(loadStudioProfile(root).profile.settings.masterGainDb).toBe(-7);
		fs.writeFileSync(path.join(root, 'studio-profile.json'), '{broken');
		const recovered = loadStudioProfile(root);
		expect(recovered.source).toBe('backup');
		// Backup is the first (default) save.
		expect(recovered.profile.settings.masterGainDb).toBe(0);
	});

	it('fsync EPERM/EINVAL/ENOTSUP does not fail the save', () => {
		for (const code of ['EPERM', 'EINVAL', 'ENOTSUP']) {
			const failing = () => {
				throw Object.assign(new Error(`operation not permitted, fsync`), {code});
			};
			expect(tryFsyncSync(0, failing)).toBe(false);
		}
		expect(tryFsyncSync(0, () => {})).toBe(true);
		expect(() =>
			tryFsyncSync(0, () => {
				throw Object.assign(new Error('io'), {code: 'EIO'});
			}),
		).toThrow();
		// Rapid successive saves (mixer drags) all land, latest wins.
		for (let i = 0; i < 5; i += 1) {
			const profile = {...defaultStudioProfile(), settings: {...defaultStudioProfile().settings, masterGainDb: -i}};
			saveStudioProfile(root, profile);
		}
		expect(loadStudioProfile(root).profile.settings.masterGainDb).toBe(-4);
	});

	it('strips any plain-text token and rejects newer versions', () => {
		const migrated = migrateStudioProfile({
			...defaultStudioProfile(),
			discord: {...defaultStudioProfile().discord, token: 'secret'},
		});
		expect(JSON.stringify(migrated)).not.toContain('secret');
		expect(() => migrateStudioProfile({version: 999})).toThrow();
	});
});

describe('vst3 host', () => {
	it('scans bundles and reads class ids from moduleinfo', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-vst3-test-'));
		try {
			const bundle = path.join(root, 'MyEq.vst3', 'Contents', 'Resources');
			fs.mkdirSync(bundle, {recursive: true});
			fs.writeFileSync(
				path.join(bundle, 'moduleinfo.json'),
				JSON.stringify({Classes: [{CID: 'ABC123', Category: 'Audio Module Class'}]}),
			);
			const discovered = await scanVst3FoldersAsync([root]);
			expect(discovered).toHaveLength(1);
			expect(discovered[0].classId).toBe('ABC123');
		} finally {
			fs.rmSync(root, {recursive: true, force: true});
		}
	});

	it('discovers plain .so modules and bundle .so fingerprints on Linux', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-vst3-linux-test-'));
		try {
			fs.writeFileSync(path.join(root, 'PlainEq.so'), 'elf');
			const inner = path.join(root, 'BundleEq.vst3', 'Contents', 'x86_64-linux');
			fs.mkdirSync(inner, {recursive: true});
			fs.writeFileSync(path.join(inner, 'BundleEq.so'), 'elf-bundle');
			const discovered = await scanVst3FoldersAsync([root], 3, 'linux');
			expect(discovered.map((plugin) => plugin.name).sort()).toEqual(['BundleEq', 'PlainEq']);
			// Windows discovery must not pick up stray .so files.
			const windows = await scanVst3FoldersAsync([root], 3, 'win32');
			expect(windows.map((plugin) => plugin.name)).toEqual(['BundleEq']);
			// The bundle fingerprint follows the inner .so, so an
			// update invalidates the scan cache.
			const bundlePath = path.join(root, 'BundleEq.vst3');
			const before = vst3ModuleFingerprint(bundlePath);
			fs.writeFileSync(path.join(inner, 'BundleEq.so'), 'elf-bundle-v2-longer');
			const after = vst3ModuleFingerprint(bundlePath);
			expect(before).not.toBeNull();
			expect(after?.size).toBeGreaterThan(before?.size ?? 0);
			expect(standardVst3Folders('linux', {HOME: '/home/tester'})).toContain('/home/tester/.vst3');
			expect(standardVst3Folders('linux', {})).not.toContain('/.vst3');
		} finally {
			fs.rmSync(root, {recursive: true, force: true});
		}
	});

	it('expands a WaveShell into individual Waves plugins', () => {
		const shellPath = 'C:/Program Files/Common Files/VST3/WaveShell1-VST3 15.0_x64.vst3';
		expect(isWaveShellModule(shellPath)).toBe(true);
		expect(standardVst3Folders('win32').some((folder) => folder.includes('Waves'))).toBe(true);
		const expanded = expandScannedPluginClasses(
			{name: 'WaveShell1-VST3 15.0_x64', path: shellPath, classId: null},
			[
				{classId: 'AAA', name: 'CLA-2A Stereo', category: 'Audio Module Class'},
				{classId: 'BBB', name: 'CLA-2A Mono', category: 'Audio Module Class'},
				{classId: 'CCC', name: 'Controller', category: 'Component Controller Class'},
				{classId: 'AAA', name: 'CLA-2A Stereo', category: 'Audio Module Class'},
			],
		);
		expect(expanded.map((plugin) => plugin.name)).toEqual(['CLA-2A Mono', 'CLA-2A Stereo']);
		expect(expanded.every((plugin) => plugin.isWaveShell && plugin.path === shellPath)).toBe(true);
		// Authorization: VST3 has no license API, so Waves is honestly
		// 'unknown' with Waves Central guidance, never claimed authorized.
		expect(expanded[0]?.authorization?.status).toBe('unknown');
		expect(expanded[0]?.authorization?.guidance).toContain('Waves Central');
		expect(pluginAuthorizationInfo({name: 'X', scanError: 'license expired'}).status).toBe('unauthorized');
		// Zero-class WaveShell = authorization hint; popup wait is its
		// own state; neither blacklists.
		expect(pluginAuthorizationInfo({name: 'WaveShell', isWaveShell: true, scanError: 'WaveShellがプラグインを1件も返しませんでした（zero classes）'}).status).toBe('error');
		expect(pluginAuthorizationInfo({name: 'WaveShell', isWaveShell: true, scanError: 'popup-pending: 認証待ち'}).status).toBe('popup-pending');
		// Standard folders resolve from the environment (Windows not
		// always on C:) and dedupe against the C: fallbacks.
		const folders = standardVst3Folders('win32', {
			CommonProgramFiles: 'D:\\Program Files\\Common Files',
			'CommonProgramFiles(x86)': 'D:\\Program Files (x86)\\Common Files',
			ProgramFiles: 'D:\\Program Files',
			'ProgramFiles(x86)': 'D:\\Program Files (x86)',
		});
		expect(folders[0]).toContain('D:');
		expect(folders.some((folder) => folder.endsWith('Waves'))).toBe(true);
		expect(new Set(folders.map((folder) => folder.toLowerCase())).size).toBe(folders.length);
		// Vendor banner noise before the JSON must not hide a shell.
		expect(parseVst3ScanOutput('Waves banner\n{"classes":[{"classId":"AAA","name":"CLA-2A","category":"Audio Module Class"}]}')?.classes?.length).toBe(1);
		expect(parseVst3ScanOutput('not json')).toBeNull();
		// Scan hang recovery: a finite hard timeout, and an
		// explicit/force retry restarts a stale pending scan
		// instead of rejoining a possibly-hung process. Catalog
		// reads never spawn or kill; a fresh pending scan (vendor
		// popup may be open) is rejoined, not restarted.
		expect(VST3_SCAN_HARD_TIMEOUT_MS).toBeGreaterThan(VST3_SCAN_RETRY_RESTART_AFTER_MS);
		expect(VST3_SCAN_TIMEOUT_ERROR).toContain('再スキャン');
		const startedAtMs = 1_000_000;
		expect(shouldRestartPendingVst3Scan({startedAtMs, nowMs: startedAtMs + VST3_SCAN_RETRY_RESTART_AFTER_MS - 1, mode: 'explicit'})).toBe(false);
		expect(shouldRestartPendingVst3Scan({startedAtMs, nowMs: startedAtMs + VST3_SCAN_RETRY_RESTART_AFTER_MS, mode: 'explicit'})).toBe(true);
		expect(shouldRestartPendingVst3Scan({startedAtMs, nowMs: startedAtMs + VST3_SCAN_RETRY_RESTART_AFTER_MS, mode: 'force'})).toBe(true);
		expect(shouldRestartPendingVst3Scan({startedAtMs, nowMs: startedAtMs + VST3_SCAN_HARD_TIMEOUT_MS, mode: 'catalog'})).toBe(false);
		// The IPC wiring actually applies both bounds.
		const ipc = fs.readFileSync(new URL('../main/StudioIpc.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(ipc).toContain('timeout: VST3_SCAN_HARD_TIMEOUT_MS');
		expect(ipc).toContain('shouldRestartPendingVst3Scan({startedAtMs: pendingEntry.startedAtMs');
		expect(ipc).toContain('entry.kill()');
		expect(ipc).not.toContain('timeout: 0');
		// Hard timeout settles the pending scan itself (the
		// execFile callback can be delayed past the deadline by a
		// vendor helper holding stdout) and kills the process
		// tree, not only the direct child; a retry restart waits
		// for the old process to exit before respawning, and a
		// replaced module supersedes its old pending scan.
		expect(ipc).toContain('settle(errorResult(VST3_SCAN_TIMEOUT_ERROR))');
		expect(ipc).toContain('vst3ScanTreeKillCommand(pid)');
		expect(ipc).toContain("process.kill(-pid, 'SIGKILL')");
		expect(ipc).toContain('await endPendingScan(pendingKey, pendingEntry)');
		expect(ipc).toContain('entry.path === plugin.path && key !== pendingKey');
		// Catalog reads never spawn or kill: the placeholder/cache
		// decision returns before any pending-scan handling, and
		// the restart predicate refuses catalog mode (above).
		expect(ipc.indexOf("decision.action === 'placeholder'")).toBeLessThan(ipc.indexOf('const pendingKey'));
		// Tree-kill command: Windows walks the tree with taskkill,
		// POSIX uses the scan's own process group (no command),
		// and a bogus pid never signals anything.
		expect(vst3ScanTreeKillCommand(4242, 'win32')).toEqual({file: 'taskkill', args: ['/PID', '4242', '/T', '/F']});
		expect(vst3ScanTreeKillCommand(4242, 'linux')).toBeNull();
		expect(vst3ScanTreeKillCommand(0, 'win32')).toBeNull();
		expect(vst3ScanTreeKillCommand(-1, 'win32')).toBeNull();
		// Ended scans surface an explicit retryable error and the
		// popup-pending guidance states the real bounds instead
		// of claiming no limit.
		expect(VST3_SCAN_RESTARTED_ERROR).toContain('再スキャン');
		const popup = pluginAuthorizationInfo({name: 'X', scanError: 'popup-pending: 認証待ち'});
		expect(popup.guidance).toContain('上限10分');
		expect(popup.guidance).toContain('60秒');
		expect(popup.guidance).not.toContain('上限は設けず');
		// Blacklisting one Waves plugin must not blacklist the whole shell.
		const slot = (classId: string) => ({
			id: classId,
			classId,
			name: classId,
			path: shellPath,
			enabled: true,
			bypassed: false,
			stateBase64: null,
		});
		const blacklist = new Set([vst3BlacklistKey(slot('AAA'))]);
		expect(blacklist.has(vst3BlacklistKey(slot('AAA')))).toBe(true);
		expect(blacklist.has(vst3BlacklistKey(slot('BBB')))).toBe(false);
		expect(new Set([shellPath]).has(vst3BlacklistKey(slot('BBB')))).toBe(false);
	});

	it('discards legacy false-positive blacklist entries on migration', () => {
		// Old builds blacklisted every enabled plugin on load failure /
		// unconfirmed engine exit, so authorized plugins all failed.
		// Only entries backed by repeated confirmed crashes survive.
		const migrated = migrateStudioProfile({
			...defaultStudioProfile(),
			vst3Blacklist: ['AAA|synth.vst3', 'BBB|synth.vst3', 'C:/plugins/Old.vst3'],
			vst3CrashStrikes: {'AAA|synth.vst3': 2, 'BBB|synth.vst3': 1},
		});
		expect(migrated.vst3Blacklist).toEqual(['AAA|synth.vst3']);
		expect(migrated.vst3CrashStrikes).toEqual({'AAA|synth.vst3': 2, 'BBB|synth.vst3': 1});
	});
});

describe('quality tiers (low-spec operation)', () => {
	it('detects the initial tier from numeric thresholds', () => {
		expect(detectInitialTier({cores: 16, totalRamGB: 32, gpuName: 'NVIDIA GeForce RTX 4070', hwEncoder: true})).toBe('high');
		expect(detectInitialTier({cores: 8, totalRamGB: 16, gpuName: 'Intel Iris Xe Graphics', hwEncoder: true})).toBe('high');
		expect(detectInitialTier({cores: 6, totalRamGB: 16, gpuName: 'Intel Iris Xe Graphics', hwEncoder: true})).toBe('balanced');
		expect(detectInitialTier({cores: 6, totalRamGB: 8, gpuName: 'Intel UHD Graphics 620', hwEncoder: true})).toBe('low');
		expect(detectInitialTier({cores: 4, totalRamGB: 8, gpuName: 'Intel UHD Graphics', hwEncoder: true})).toBe('low');
		expect(detectInitialTier({cores: 6, totalRamGB: 8, gpuName: 'AMD Radeon Graphics', hwEncoder: false})).toBe('low');
		expect(detectInitialTier({cores: 2, totalRamGB: 4, gpuName: 'Intel HD Graphics 520', hwEncoder: false})).toBe('minimum');
		expect(detectInitialTier({cores: 4, totalRamGB: 3, gpuName: '', hwEncoder: false})).toBe('minimum');
		// Detection failure starts conservative, never assuming a fast machine.
		expect(detectInitialTier({cores: 0, totalRamGB: 0, gpuName: '', hwEncoder: false})).toBe('low');
	});

	it('tier sets are coherent and monotonic, labels are Japanese', () => {
		expect(QUALITY_TIER_LABELS).toEqual({high: '高', balanced: 'バランス', low: '低', minimum: '最低'});
		const order = ['high', 'balanced', 'low', 'minimum'] as const;
		for (let i = 1; i < order.length; i++) {
			const upper = TIER_SETTINGS[order[i - 1]];
			const lower = TIER_SETTINGS[order[i]];
			expect(lower.videoWidth).toBeLessThanOrEqual(upper.videoWidth);
			expect(lower.videoFps).toBeLessThanOrEqual(upper.videoFps);
			expect(lower.videoBitrateKbps).toBeLessThan(upper.videoBitrateKbps);
			expect(lower.meterFps).toBeLessThanOrEqual(upper.meterFps);
			expect(lower.thumbnailCacheCapMB).toBeLessThan(upper.thumbnailCacheCapMB);
			expect(lower.pcmQueueCapFrames).toBeLessThan(upper.pcmQueueCapFrames);
			expect(lower.maxPluginsWarn).toBeLessThan(upper.maxPluginsWarn);
		}
		expect(TIER_SETTINGS.low.animationsEnabled).toBe(false);
		expect(TIER_SETTINGS.minimum.decorativeEffects).toBe(false);
	});

	it('caps video/meter values at the tier, keeping lower user values', () => {
		const user = {videoWidth: 3840, videoHeight: 2160, videoFps: 60, videoBitrateKbps: 20000, meterFps: 60};
		const balanced = applyTierToSettings(user, 'balanced', {hwEncoder: true});
		expect(balanced).toMatchObject({
			videoWidth: 1920,
			videoHeight: 1080,
			videoFps: 30,
			videoBitrateKbps: 6000,
			meterFps: 30,
			effectiveTier: 'balanced',
			softwareCapped: false,
		});
		const small = {videoWidth: 1280, videoHeight: 720, videoFps: 24, videoBitrateKbps: 2000, meterFps: 12};
		// Video values below the cap are kept; meter fps is tier-owned
		// (stored 12 from an older table must not pin the meters).
		expect(applyTierToSettings(small, 'high', {hwEncoder: true})).toMatchObject({...small, meterFps: 60});
	});

	it('software-only encoding preemptively caps one tier lower', () => {
		const user = {videoWidth: 1920, videoHeight: 1080, videoFps: 30, videoBitrateKbps: 6000, meterFps: 30};
		const capped = applyTierToSettings(user, 'balanced', {hwEncoder: false});
		expect(capped.effectiveTier).toBe('low');
		expect(capped.softwareCapped).toBe(true);
		// Encode caps step down; meter fps stays at the balanced tier
		// rate (transform-only drawing is not encode load).
		expect(capped).toMatchObject({videoWidth: 1280, videoHeight: 720, videoBitrateKbps: 2500, meterFps: 30});
		// No step below minimum: minimum caps apply as-is.
		const floor = applyTierToSettings(user, 'minimum', {hwEncoder: false});
		expect(floor.effectiveTier).toBe('minimum');
		expect(floor.softwareCapped).toBe(false);
		expect(floor).toMatchObject({videoWidth: 854, videoHeight: 480, videoFps: 15});
	});

	it('steps down under sustained pressure and recovers after a clear period', () => {
		const controller = new AutoTierController('balanced', {pressureSamplesToDegrade: 3, clearSamplesToRecover: 2});
		const hot = {cpuPercent: 95, memoryPressure01: 0.5, encodeOverload: false};
		expect(controller.sample(hot)).toMatchObject({tier: 'balanced', changed: false});
		expect(controller.sample(hot).changed).toBe(false);
		const degraded = controller.sample(hot);
		expect(degraded).toMatchObject({tier: 'low', changed: true});
		expect(degraded.reason).toContain('低');
		// One step at a time: another sustained burst reaches minimum, then holds.
		controller.sample(hot);
		controller.sample(hot);
		expect(controller.sample(hot)).toMatchObject({tier: 'minimum', changed: true});
		controller.sample(hot);
		controller.sample(hot);
		expect(controller.sample(hot)).toMatchObject({tier: 'minimum', changed: false});
		const cool = {cpuPercent: 30, memoryPressure01: 0.4, encodeOverload: false};
		expect(controller.sample(cool).changed).toBe(false);
		expect(controller.sample(cool)).toMatchObject({tier: 'low', changed: true});
		controller.sample(cool);
		expect(controller.sample(cool)).toMatchObject({tier: 'balanced', changed: true});
		// Recovery never rises above the starting/manual ceiling.
		controller.sample(cool);
		expect(controller.sample(cool)).toMatchObject({tier: 'balanced', changed: false});
	});

	it('encode overload and memory pressure also degrade; neutral samples reset streaks', () => {
		const controller = new AutoTierController('high', {pressureSamplesToDegrade: 2, clearSamplesToRecover: 2});
		expect(controller.sample({cpuPercent: 40, memoryPressure01: 0.4, encodeOverload: true}).changed).toBe(false);
		expect(controller.sample({cpuPercent: 70, memoryPressure01: 0.75, encodeOverload: false}).changed).toBe(false);
		expect(controller.sample({cpuPercent: 40, memoryPressure01: 0.95, encodeOverload: false}).changed).toBe(false);
		expect(controller.sample({cpuPercent: 40, memoryPressure01: 0.95, encodeOverload: false})).toMatchObject({
			tier: 'balanced',
			changed: true,
		});
	});

	it('manual lock blocks automatic changes and manual choice sets the ceiling', () => {
		const controller = new AutoTierController('low', {pressureSamplesToDegrade: 1, clearSamplesToRecover: 1, locked: true});
		const hot = {cpuPercent: 99, memoryPressure01: 0.99, encodeOverload: true};
		expect(controller.sample(hot)).toMatchObject({tier: 'low', changed: false});
		controller.setLocked(false);
		expect(controller.sample(hot)).toMatchObject({tier: 'minimum', changed: true});
		expect(controller.setTierManual('high')).toMatchObject({tier: 'high', changed: true});
		const cool = {cpuPercent: 10, memoryPressure01: 0.2, encodeOverload: false};
		expect(controller.sample(cool)).toMatchObject({tier: 'high', changed: false});
	});

	it('locking after automatic degradation restores the ceiling; unlocking resumes auto', () => {
		const controller = new AutoTierController('high', {pressureSamplesToDegrade: 2, clearSamplesToRecover: 2});
		const hot = {cpuPercent: 99, memoryPressure01: 0.5, encodeOverload: false};
		controller.sample(hot);
		expect(controller.sample(hot)).toMatchObject({tier: 'balanced', changed: true});
		// Lock after degradation: back to the ceiling immediately,
		// and pressure no longer moves it.
		expect(controller.setLocked(true)).toMatchObject({tier: 'high', changed: true});
		expect(controller.sample(hot)).toMatchObject({tier: 'high', changed: false});
		expect(controller.sample(hot)).toMatchObject({tier: 'high', changed: false});
		// Unlock: tier stays at the ceiling, automatic degradation
		// resumes only after a fresh pressure streak.
		expect(controller.setLocked(false)).toMatchObject({tier: 'high', changed: false});
		expect(controller.sample(hot)).toMatchObject({tier: 'high', changed: false});
		expect(controller.sample(hot)).toMatchObject({tier: 'balanced', changed: true});
		// Locking again restores again (not a one-shot).
		expect(controller.setLocked(true)).toMatchObject({tier: 'high', changed: true});
	});

	it('old profiles gain low-spec defaults through the settings merge', () => {
		const migrated = migrateStudioProfile({version: 1, settings: {meterFps: 24, musicPreset: false, maxTracks: 2}});
		expect('meterFps' in migrated.settings).toBe(false);
		expect('legacyFixedSettings' in migrated.settings).toBe(false);
		expect(migrated.settings).toMatchObject({
			qualityTier: 'auto',
			qualityTierLocked: false,
			heavyEffectsOff: false,
		});
		// Machine detection / tier reason are runtime state, not stored.
		for (const key of ['detectedCores', 'detectedRamGB', 'detectedGpu', 'detectedHwEncoder', 'machineDetected', 'currentTierReason']) {
			expect(key in migrated.settings, key).toBe(false);
		}
	});
});

describe('mixer input / audio-share output selections (three groups)', () => {
	it('builds render-loopback and app process-loopback selections', () => {
		const render = renderLoopbackShareInput({id: '{render-1}', name: 'Speakers (IF Out 1-2)', channels: 2});
		const app = processLoopbackShareInput({pid: 4242, name: 'Cubase13.exe'});
		expect(render.group).toBe('render-loopback');
		expect(render.inputKind).toBe('wasapi-loopback');
		expect(render.hearsExclusiveDaw).toBe(false);
		expect(app.group).toBe('process-loopback');
		expect(app.inputKind).toBe('wasapi-process-loopback');
		expect(app.targetProcessId).toBe(4242);
	});

	it('legacy group-less wasapi-loopback migrates by endpoint name, not hardcoded render', () => {
		const base = defaultStudioProfile();
		// Capture-endpoint loopback (TotalMix pair) saved with only
		// the legacy kind: must migrate to capture, never render
		// loopback (wrong endpoint + self-capture).
		const captureLegacy = {
			...base,
			settings: {...base.settings, audioShareOutput: null},
			dawShare: {
				inputKind: 'wasapi-loopback',
				deviceId: '{cap-1}',
				deviceName: 'Loopback 1-2 (TotalMix)',
			},
		};
		const migratedCapture = migrateStudioProfile(captureLegacy);
		expect(migratedCapture.sources.find((source) => source.kind === 'mixer-input')).toMatchObject({
			inputGroup: 'capture',
			inputKind: 'hardware-loopback',
			deviceId: '{cap-1}',
		});
		// Render endpoint name stays render loopback.
		const renderLegacy = {
			...base,
			settings: {...base.settings, audioShareOutput: null},
			dawShare: {
				inputKind: 'wasapi-loopback',
				deviceId: '{render-1}',
				deviceName: 'Speakers',
			},
		};
		const migratedRender = migrateStudioProfile(renderLegacy);
		expect(migratedRender.sources.find((source) => source.kind === 'mixer-input')).toMatchObject({
			inputGroup: 'render-loopback',
			inputKind: 'wasapi-loopback',
			deviceId: '{render-1}',
		});
		// Generic track name + deviceName identity on a saved
		// mixer-input source (no dawShare): same canonicalization.
		const genericName = migrateStudioProfile({
			...base,
			sources: [
				base.sources[0]!,
				{id: 'input-1', kind: 'mixer-input', name: 'In1', enabled: true, deviceId: '{cap-1}', deviceName: 'Stereo Mix (Realtek)', inputKind: 'wasapi-loopback'},
			],
		});
		expect(genericName.sources.find((source) => source.id === 'input-1')).toMatchObject({
			inputGroup: 'capture',
			inputKind: 'hardware-loopback',
		});
	});

	it('legacy dawShare migrates to generic mixer inputs and is not re-saved', () => {
		const base = defaultStudioProfile();
		const legacy = {
			...base,
			sources: [
				base.sources[0]!,
				{id: 'daw-share', kind: 'daw-share', name: 'DAW Share', enabled: true, deviceId: null, channelPairStart: 0, mono: false, latencyCompensationMs: 0, trackName: '', trackEnabled: true},
				{id: 'daw-share-2', kind: 'daw-share', name: 'Speakers', enabled: true, deviceId: '{render-1}', inputKind: 'wasapi-loopback', channelPairStart: 0, mono: false, latencyCompensationMs: 0, trackName: '', trackEnabled: true},
			],
			strips: [
				base.strips[0]!,
				{sourceId: 'daw-share', gainDb: -3, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1, preampPercent: 100},
				{sourceId: 'daw-share-2', gainDb: -6, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1, preampPercent: 100},
			],
			routes: [
				base.routes[0]!,
				{id: 'route-daw-live', fromId: 'daw-share', toId: 'live-bus', enabled: true, gainDb: 0, mainOutput: true},
				{id: 'route-daw-share-2-live', fromId: 'daw-share-2', toId: 'live-bus', enabled: true, gainDb: -2, mainOutput: true},
			],
			settings: {...base.settings, dawChannelPairStart: 4, audioShareOutput: null},
			dawShare: {
				inputKind: 'wasapi-process-loopback',
				deviceId: null,
				inputDeviceIds: ['process:4242:Cubase13.exe', '{render-1}'],
				channelPair: [4, 5],
				targetProcessId: 4242,
				targetProcessName: 'Cubase13.exe',
				inputs: [
					{id: 'process:4242:Cubase13.exe', group: 'process-loopback', inputKind: 'wasapi-process-loopback', name: 'Cubase', deviceId: null, targetProcessId: 4242, targetProcessName: 'Cubase13.exe'},
					{id: '{render-1}', group: 'render-loopback', inputKind: 'wasapi-loopback', name: 'Speakers', deviceId: '{render-1}', targetProcessId: null, targetProcessName: null},
				],
			},
		};
		const migrated = migrateStudioProfile(legacy);
		expect(migrated).not.toHaveProperty('dawShare');
		expect(migrated.settings).not.toHaveProperty('dawChannelPairStart');
		expect(migrated.sources.find((source) => source.id === 'input-1')).toMatchObject({
			kind: 'mixer-input', name: 'In1', inputGroup: 'process-loopback', targetProcessId: 4242, channelPairStart: 4,
		});
		expect(migrated.sources.find((source) => source.id === 'input-2')).toMatchObject({
			kind: 'mixer-input', inputGroup: 'render-loopback', deviceId: '{render-1}', channelPairStart: 4,
		});
		expect(migrated.strips.find((strip) => strip.sourceId === 'input-1')?.gainDb).toBe(-3);
		// User routing into the old Live bus is preserved (bus renamed Bus1).
		expect(migrated.routes).toContainEqual(expect.objectContaining({fromId: 'input-1', toId: 'live-bus'}));
		expect(migrated.routes.some((route) => route.fromId.startsWith('daw-share'))).toBe(false);
		// Idempotent: migrating the migrated profile changes nothing.
		expect(migrateStudioProfile(migrated)).toEqual(migrated);
	});
});

describe('profile robustness (bug hunt 2026-12-14)', () => {
	it('migrates corrupt array fields instead of throwing', () => {
		const migrated = migrateStudioProfile({
			version: 1,
			sources: 'nope',
			strips: [null, 42],
			buses: null,
			routes: 'x',
			scenes: [null],
		activeSceneId: 42,
			vst3Blacklist: ['a', 7, null],
			voiceFx: {vst3Slots: [null, 'x']},
			discord: {token: 'secret', botToken: 'secret2', bridgeMappings: [{id: 'legacy-bridge'}]},
		});
		expect(migrated.sources.length).toBeGreaterThan(0);
		expect(migrated.strips).toEqual([]);
		expect(migrated.buses.length).toBeGreaterThan(0);
		expect(migrated.routes.length).toBeGreaterThan(0);
		expect(migrated).not.toHaveProperty('scenes');
		expect(migrated).not.toHaveProperty('activeSceneId');
		// Blacklist entries without >=2 confirmed crash strikes are
		// discarded on migration (false-positive cleanup), so the
		// corrupt-array entry 'a' does not survive.
		expect(migrated.vst3Blacklist).toEqual([]);
		expect(migrated.voiceFx.vst3Slots.every((slot) => slot.builtinKind === 'gate')).toBe(true);
		expect(JSON.stringify(migrated)).not.toContain('secret');
		// Removed Discord-Fluxer bridge: legacy mappings are dropped.
		expect(migrated.discord).not.toHaveProperty('bridgeMappings');
	});

	it('never writes a token to disk on save', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-profile-'));
		try {
			const profile = defaultStudioProfile() as unknown as Record<string, unknown>;
			profile.discord = {...(profile.discord as Record<string, unknown>), token: 'do-not-write'};
			saveStudioProfile(dir, profile as unknown as StudioProfile);
			const raw = fs.readFileSync(path.join(dir, 'studio-profile.json'), 'utf8');
			expect(raw).not.toContain('do-not-write');
			expect(loadStudioProfile(dir).source).toBe('profile');
		} finally {
			fs.rmSync(dir, {recursive: true, force: true});
		}
	});
});

describe('activity ownership (bug hunt 2026-12-14)', () => {
	it('unknown/test source cannot clear discord/settings flags', async () => {
		const {ActivityAggregator} = await import('@electron/studio/Activity');
		const agg = new ActivityAggregator();
		agg.update({source: 'discord', discordSending: true});
		agg.update({source: 'settings', studioUiVisible: true});
		agg.update({source: 'test', inCall: false, liveSharing: false, discordSending: false, studioUiVisible: false});
		expect(agg.state.discordSending).toBe(true);
		expect(agg.state.studioUiVisible).toBe(true);
		agg.update({source: 'mixer', inCall: true, discordSending: false});
		expect(agg.state.inCall).toBe(false);
		agg.update({source: 'bogus', inCall: true});
		expect(agg.state.inCall).toBe(false);
		agg.update({source: 'voice', inCall: true});
		expect(agg.state.inCall).toBe(true);
		agg.update({source: 'mixer', studioUiVisible: false});
		expect(agg.state.inCall).toBe(true);
	});

	it('audio-share enabled alone is direct state, not a live send', async () => {
		const {ActivityAggregator} = await import('@electron/studio/Activity');
		const agg = new ActivityAggregator();
		agg.update({source: 'share', shareAudioDirect: true});
		// No call / screen share / Discord send: nothing captures
		// or publishes just because audio share is armed.
		expect(agg.state.liveSharing).toBe(false);
		expect(agg.state.shareAudioDirect).toBe(true);
		expect(agg.activeSources()).toContain('audio-share');
		// A real send going live is owned by the screen
		// surface alone; the deleted test source cannot
		// start or stop it.
		agg.update({source: 'test', liveSharing: true});
		expect(agg.state.liveSharing).toBe(false);
		agg.update({source: 'screen', liveSharing: true});
		expect(agg.state.liveSharing).toBe(true);
		agg.update({source: 'share', shareAudioDirect: false});
		expect(agg.state.liveSharing).toBe(true);
		expect(agg.state.shareAudioDirect).toBe(false);
		agg.update({source: 'test', liveSharing: false});
		expect(agg.state.liveSharing).toBe(true);
		agg.update({source: 'screen', liveSharing: false});
		expect(agg.state.liveSharing).toBe(false);
	});

	it('real screen share owns liveSharing independently', async () => {
		const {ActivityAggregator} = await import('@electron/studio/Activity');
		const agg = new ActivityAggregator();
		agg.update({source: 'screen', liveSharing: true});
		expect(agg.state.liveSharing).toBe(true);
		expect(agg.activeSources()).toContain('screen-share');
		agg.update({source: 'share', liveSharing: false});
		agg.update({source: 'test', liveSharing: false});
		expect(agg.state.liveSharing).toBe(true);
		agg.update({source: 'screen', liveSharing: false});
		expect(agg.state.liveSharing).toBe(false);
	});

	it('direct share/screen audio flags are owned independently', async () => {
		const {ActivityAggregator} = await import('@electron/studio/Activity');
		const agg = new ActivityAggregator();
		agg.update({source: 'share', shareAudioDirect: true});
		expect(agg.state.shareAudioDirect).toBe(true);
		expect(agg.state.screenShareAudioDirect).toBe(false);
		agg.update({source: 'screen', liveSharing: true, screenShareAudioDirect: true});
		expect(agg.state.screenShareAudioDirect).toBe(true);
		// Stopping the audio-share slot must not clear screen direct.
		agg.update({source: 'share', shareAudioDirect: false});
		expect(agg.state.shareAudioDirect).toBe(true);
		// Screen video without audio is not direct share audio.
		agg.update({source: 'screen', liveSharing: true, screenShareAudioDirect: false});
		expect(agg.state.liveSharing).toBe(true);
		expect(agg.state.shareAudioDirect).toBe(false);
		agg.update({source: 'screen', liveSharing: false});
		expect(agg.state.liveSharing).toBe(false);
	});
});

describe('bug hunt regressions 2026-12-14 (desktop core)', () => {
	it('resampler conserves frame count in small blocks', async () => {
		const {StereoResampler} = await import('@electron/studio/Resampler');
		const resampler = new StereoResampler(96000, 48000);
		let outFrames = 0;
		for (let block = 0; block < 960; block += 1) {
			outFrames += resampler.process(new Float32Array(10 * 2)).length / 2;
		}
		expect(Math.abs(outFrames - 4800)).toBeLessThan(40);
	});

	it('portable paths: UNC/root/empty stay absolute', async () => {
		const {fromPortableRelative} = await import('@electron/studio/AudioPolicy');
		expect(fromPortableRelative('\\\\NAS\\plugins\\X.vst3', 'C:/Fluxer')).toBe('\\\\NAS\\plugins\\X.vst3');
		expect(fromPortableRelative('\\plugins\\X.vst3', 'C:/Fluxer')).toBe('\\plugins\\X.vst3');
		expect(fromPortableRelative('', 'C:/Fluxer')).toBe('');
		expect(fromPortableRelative('plugins/X.vst3', 'C:/Fluxer')).toBe('C:/Fluxer/plugins/X.vst3');
	});

	it('virtual devices rank last; IF brand pair is a loopback candidate (TotalMix keeps the ordinary WDM name)', async () => {
		const {rankShareInputEndpoints, classifyWindowsEndpoint} = await import('@electron/studio/WindowsAudio');
		const ranked = rankShareInputEndpoints([
			{id: 'vb', name: 'CABLE Output (VB-Audio Virtual Cable)', channels: 2},
			{id: 'mic', name: 'Microphone (USB)', channels: 1},
		]);
		expect(ranked[ranked.length - 1]?.id).toBe('vb');
		// TotalMix loopback feeds this same 2ch pair under its
		// ordinary name; 'other' dropped it from share candidates.
		const rme = classifyWindowsEndpoint({id: 'rme', name: 'Analog 1/2 (RME Babyface)', channels: 2});
		expect(rme.kind).toBe('wasapi-loopback');
		expect(rme.inputKind).toBe('hardware-loopback');
		expect(rme.hearsExclusiveDaw).toBe(false);
		expect(classifyWindowsEndpoint({id: 'usb', name: 'Line In (USB Audio)', channels: 2}).kind).toBe('other');
		expect(classifyWindowsEndpoint({id: 'lb', name: 'Loopback (RME Babyface)', channels: 2}).kind).toBe('asio-loopback');
	});

	it('mixer input routed to Master is legitimate (no hazard kind)', () => {
		const profile = defaultStudioProfile();
		const withRoute = {
			...profile,
			sources: [...profile.sources, {...profile.sources[0]!, id: 'input-1', kind: 'mixer-input' as const, name: 'In1'}],
			routes: [...profile.routes, {id: 'r-x', fromId: 'input-1', toId: 'master-in', enabled: true, gainDb: 0, muted: false}],
		};
		expect(validateRouting(withRoute)).toEqual([]);
	});
});
