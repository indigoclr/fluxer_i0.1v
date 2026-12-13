// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {defaultDawShareInputKind, validateDawShareConfig} from '@electron/studio/DawShare';
import {DiscordBridge, missingDiscordPermissions, type DiscordVoiceAdapter} from '@electron/studio/DiscordBridge';
import {dbToGain, downmixToMono, measureStereo, mixStrips, panGains, validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {
	applyTierToSettings,
	AutoTierController,
	DEGRADATION_ORDER,
	detectInitialTier,
	pluginLoadWarning,
	PROTECTED_FROM_DEGRADATION,
	QUALITY_TIER_LABELS,
	TIER_SETTINGS,
} from '@electron/studio/QualityTier';
import {createScene, livePlacements, switchScene, upsertPlacement} from '@electron/studio/Scenes';
import {classifyLeftOnlyResult, stereoTestSignal} from '@electron/studio/StereoCheck';
import {defaultStudioProfile, type StudioProfile} from '@electron/studio/Types';
import {GateProcessor} from '@electron/studio/VoiceFx';
import {
	expandScannedPluginClasses,
	isWaveShellModule,
	resolvePluginSlots,
	scanVst3Folders,
	standardVst3Folders,
	Vst3Blacklist,
	Vst3ChainController,
	type Vst3HelperTransport,
} from '@electron/studio/Vst3Host';
import {
	applyMultipleShareInputs,
	processLoopbackShareInput,
	renderLoopbackShareInput,
} from '@electron/studio/WindowsAudio';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

describe('mixer', () => {
	it('keeps left and right separate through gain and pan', () => {
		const strip = {sourceId: 'a', gainDb: 0, muted: false, solo: false, pan: 0, monitor: false};
		const out = mixStrips([{strip, buffer: new Float32Array([1, 0, 0, 1])}], 2);
		expect([...out]).toEqual([1, 0, 0, 1]);
		expect(panGains(-1)).toEqual({left: 1, right: 0});
		expect(panGains(1)).toEqual({left: 0, right: 1});
		expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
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
		expect([...out]).toEqual([0.5, 0.25]);
		const meter = measureStereo(new Float32Array([1, 0.5, -1, 0]));
		expect(meter.peakLeft).toBe(1);
		expect(meter.clipped).toBe(true);
		expect([...downmixToMono(new Float32Array([1, 0, 0, 1]))]).toEqual([0.5, 0.5]);
	});
});

describe('routing validation', () => {
	it('accepts the default profile (DAW Share not in the mic path)', () => {
		expect(validateRouting(defaultStudioProfile())).toEqual([]);
	});

	it('flags cycles, duplicates and DAW into the voice destination', () => {
		const profile: StudioProfile = {
			...defaultStudioProfile(),
			routes: [
				{id: 'r1', fromId: 'daw-share', toId: 'live-bus', enabled: true, gainDb: 0},
				{id: 'r2', fromId: 'live-bus', toId: 'fluxer-voice', enabled: true, gainDb: 0},
				{id: 'r3', fromId: 'live-bus', toId: 'fluxer-voice', enabled: true, gainDb: 0},
				{id: 'r4', fromId: 'live-bus', toId: 'live-bus', enabled: true, gainDb: 0},
			],
		};
		const kinds = validateRouting(profile).map((problem) => problem.kind);
		expect(kinds).toContain('daw-into-voice-mic');
		expect(kinds).toContain('duplicate-route');
		expect(kinds).toContain('cycle');
	});
});

describe('gate (only built-in processor)', () => {
	it('opens above threshold and closes below it, keeping stereo', () => {
		const gate = new GateProcessor(48000);
		const chain = {
			inputDeviceId: null,
			dryWet: 1,
			bypassed: false,
			vst3Slots: [],
			processors: [
				{id: 'gate', kind: 'gate' as const, enabled: true, params: {thresholdDb: -20, attackMs: 1, holdMs: 10, releaseMs: 10}},
			],
		};
		const loud = new Float32Array(4800).fill(0.5);
		const out = gate.process(chain, loud);
		expect(Math.abs(out[out.length - 1]!)).toBeGreaterThan(0.4);
		const quiet = new Float32Array(48000).fill(0.001);
		const out2 = gate.process(chain, quiet);
		expect(Math.abs(out2[out2.length - 1]!)).toBeLessThan(0.0005);
	});

	it('bypass returns the dry signal untouched', () => {
		const gate = new GateProcessor(48000);
		const chain = {inputDeviceId: null, dryWet: 1, bypassed: true, vst3Slots: [], processors: []};
		expect([...gate.process(chain, new Float32Array([0.25, -0.25]))]).toEqual([0.25, -0.25]);
	});
});

describe('scenes', () => {
	it('switches scenes without touching sources and lists live placements', () => {
		let profile = defaultStudioProfile();
		profile = createScene(profile, 'scene-2', 'Second');
		profile = upsertPlacement(profile, 'scene-2', {
			sourceId: 'daw-share',
			visible: true,
			x: 0,
			y: 0,
			width: 1920,
			height: 1080,
		});
		profile = switchScene(profile, 'scene-2');
		expect(profile.activeSceneId).toBe('scene-2');
		expect(livePlacements(profile).map((placement) => placement.sourceId)).toEqual(['daw-share']);
	});
});

describe('stereo check', () => {
	it('classifies preserved, swapped, duplicated and silent paths', () => {
		expect(classifyLeftOnlyResult(stereoTestSignal(480, 'left')).verdict).toBe('stereo-preserved');
		expect(classifyLeftOnlyResult(stereoTestSignal(480, 'right')).verdict).toBe('channels-swapped');
		const duplicated = new Float32Array(960);
		for (let frame = 0; frame < 480; frame += 1) duplicated[frame * 2] = duplicated[frame * 2 + 1] = 0.5;
		expect(classifyLeftOnlyResult(duplicated).verdict).toBe('duplicated');
		expect(classifyLeftOnlyResult(new Float32Array(960)).verdict).toBe('silent');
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
		const renamed = {...defaultStudioProfile(), sampleRate: 44100};
		saveStudioProfile(root, renamed);
		expect(loadStudioProfile(root).profile.sampleRate).toBe(44100);
		fs.writeFileSync(path.join(root, 'studio-profile.json'), '{broken');
		const recovered = loadStudioProfile(root);
		expect(recovered.source).toBe('backup');
		expect(recovered.profile.sampleRate).toBe(48000);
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
	it('scans bundles and re-resolves slots by class id after a move', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-vst3-test-'));
		try {
			const bundle = path.join(root, 'MyEq.vst3', 'Contents', 'Resources');
			fs.mkdirSync(bundle, {recursive: true});
			fs.writeFileSync(
				path.join(bundle, 'moduleinfo.json'),
				JSON.stringify({Classes: [{CID: 'ABC123', Category: 'Audio Module Class'}]}),
			);
			const discovered = scanVst3Folders([root]);
			expect(discovered).toHaveLength(1);
			expect(discovered[0].classId).toBe('ABC123');
			const resolved = resolvePluginSlots(
				[
					{
						id: 's1',
						classId: 'ABC123',
						name: 'MyEq',
						path: '/old/place/MyEq.vst3',
						enabled: true,
						bypassed: false,
						stateBase64: null,
					},
				],
				discovered,
			);
			expect(resolved[0].path).toBe(path.join(root, 'MyEq.vst3'));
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
		const blacklist = new Vst3Blacklist();
		blacklist.add(slot('AAA'));
		expect(blacklist.has(slot('AAA'))).toBe(true);
		expect(blacklist.has(slot('BBB'))).toBe(false);
		expect(new Vst3Blacklist([shellPath]).has(slot('BBB'))).toBe(false);
		// A classId-pinned slot never resolves to a different shell class.
		const resolved = resolvePluginSlots([slot('ZZZ')], expanded);
		expect(resolved[0].enabled).toBe(false);
	});

	it('falls back to dry bypass when a plugin fails to load', () => {
		let listener: ((event: {type: 'load-failed'; slotId: string; reason: string}) => void) | null = null;
		const transport: Vst3HelperTransport = {
			send: vi.fn(),
			onEvent: (fn) => {
				listener = fn as typeof listener;
			},
			dispose: vi.fn(),
		};
		const controller = new Vst3ChainController(transport, {timeoutMs: 1000});
		controller.loadChain([
			{id: 's1', classId: null, name: 'X', path: '/x.vst3', enabled: true, bypassed: false, stateBase64: null},
		]);
		expect(controller.getState().status).toBe('loading');
		listener?.({type: 'load-failed', slotId: 's1', reason: 'bad binary'});
		expect(controller.getState().status).toBe('dry-bypass');
		controller.dispose();
	});
});

describe('daw share', () => {
	it('defaults differ per OS and mono channel pairs are rejected', () => {
		expect(defaultDawShareInputKind('win32')).toBe('asio-loopback');
		expect(defaultDawShareInputKind('darwin')).toBe('screen-capture-kit');
		expect(defaultDawShareInputKind('linux')).toBe('pipewire-monitor');
		expect(
			validateDawShareConfig({inputKind: 'asio-loopback', deviceId: null, channelPair: [2, 2]}, 'win32'),
		).toHaveLength(1);
	});
});

describe('discord bridge', () => {
	function fakeAdapter(supportsDave = true): DiscordVoiceAdapter & {sent: Array<Float32Array>} {
		const sent: Array<Float32Array> = [];
		return {
			supportsDave,
			sent,
			connect: vi.fn(async () => undefined),
			joinVoiceChannel: vi.fn(async () => undefined),
			sendAudio: (buffer) => sent.push(buffer),
			leaveVoiceChannel: vi.fn(async () => undefined),
			disconnect: vi.fn(async () => undefined),
			onDisconnect: vi.fn(),
		};
	}

	it('connects, joins and sends only while sending', async () => {
		const adapter = fakeAdapter();
		const bridge = new DiscordBridge(adapter, {readSecret: async () => 'bot-token'});
		bridge.sendAudio(new Float32Array(2));
		expect(adapter.sent).toHaveLength(0);
		await bridge.connectAndJoin({
			guildId: 'g',
			voiceChannelId: 'c',
			tokenSecretName: 'discord-bot-token',
			gainDb: 0,
		});
		expect(bridge.getState().status).toBe('sending');
		bridge.sendAudio(new Float32Array(2));
		expect(adapter.sent).toHaveLength(1);
		await bridge.disconnect();
		expect(bridge.getState().status).toBe('disconnected');
	});

	it('refuses adapters without DAVE and missing tokens', async () => {
		const config = {guildId: 'g', voiceChannelId: 'c', tokenSecretName: 't', gainDb: 0};
		await expect(
			new DiscordBridge(fakeAdapter(false), {readSecret: async () => 'x'}).connectAndJoin(config),
		).rejects.toThrow(/DAVE/);
		await expect(
			new DiscordBridge(fakeAdapter(), {readSecret: async () => null}).connectAndJoin(config),
		).rejects.toThrow(/not available/);
		expect(missingDiscordPermissions(['Connect'])).toEqual(['Speak']);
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
			expect(lower.sceneWidth).toBeLessThanOrEqual(upper.sceneWidth);
			expect(lower.sceneFps).toBeLessThanOrEqual(upper.sceneFps);
			expect(lower.videoBitrateKbps).toBeLessThan(upper.videoBitrateKbps);
			expect(lower.meterFps).toBeLessThanOrEqual(upper.meterFps);
			expect(lower.thumbnailCacheCapMB).toBeLessThan(upper.thumbnailCacheCapMB);
			expect(lower.pcmQueueCapFrames).toBeLessThan(upper.pcmQueueCapFrames);
			expect(lower.maxPluginsWarn).toBeLessThan(upper.maxPluginsWarn);
		}
		expect(TIER_SETTINGS.low.animationsEnabled).toBe(false);
		expect(TIER_SETTINGS.minimum.decorativeEffects).toBe(false);
	});

	it('sheds decorative load first and protects audio/mixer/call', () => {
		expect(DEGRADATION_ORDER).toEqual([
			'decorative-animation-effects',
			'preview-meter-refresh',
			'share-fps-resolution',
			'optional-processing',
		]);
		expect(PROTECTED_FROM_DEGRADATION).toEqual(['voice-audio', 'mixer-control', 'call-stability']);
	});

	it('caps scene/meter values at the tier, keeping lower user values', () => {
		const user = {sceneWidth: 3840, sceneHeight: 2160, sceneFps: 60, videoBitrateKbps: 20000, meterFps: 60};
		const balanced = applyTierToSettings(user, 'balanced', {hwEncoder: true});
		expect(balanced).toMatchObject({
			sceneWidth: 1920,
			sceneHeight: 1080,
			sceneFps: 30,
			videoBitrateKbps: 6000,
			meterFps: 20,
			effectiveTier: 'balanced',
			softwareCapped: false,
		});
		const small = {sceneWidth: 1280, sceneHeight: 720, sceneFps: 24, videoBitrateKbps: 2000, meterFps: 12};
		expect(applyTierToSettings(small, 'high', {hwEncoder: true})).toMatchObject(small);
	});

	it('software-only encoding preemptively caps one tier lower', () => {
		const user = {sceneWidth: 1920, sceneHeight: 1080, sceneFps: 30, videoBitrateKbps: 6000, meterFps: 30};
		const capped = applyTierToSettings(user, 'balanced', {hwEncoder: false});
		expect(capped.effectiveTier).toBe('low');
		expect(capped.softwareCapped).toBe(true);
		expect(capped).toMatchObject({sceneWidth: 1280, sceneHeight: 720, videoBitrateKbps: 2500, meterFps: 15});
		// No step below minimum: minimum caps apply as-is.
		const floor = applyTierToSettings(user, 'minimum', {hwEncoder: false});
		expect(floor.effectiveTier).toBe('minimum');
		expect(floor.softwareCapped).toBe(false);
		expect(floor).toMatchObject({sceneWidth: 854, sceneHeight: 480, sceneFps: 15});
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

	it('warns (only) when the plugin chain exceeds the tier expectation', () => {
		expect(pluginLoadWarning(8, 'low')).toBeNull();
		expect(pluginLoadWarning(16, 'high')).toBeNull();
		const warning = pluginLoadWarning(12, 'low');
		expect(warning).toContain('12段');
		expect(warning).toContain('8段');
		expect(warning).toContain('自動では無効化されません');
		expect(pluginLoadWarning(5, 'minimum')).not.toBeNull();
	});

	it('old profiles gain low-spec defaults through the settings merge', () => {
		const migrated = migrateStudioProfile({version: 1, settings: {meterFps: 24}});
		expect(migrated.settings.meterFps).toBe(24);
		expect(migrated.settings).toMatchObject({
			qualityTier: 'auto',
			qualityTierLocked: false,
			heavyEffectsOff: false,
			detectedCores: 0,
			detectedRamGB: 0,
			detectedGpu: '',
			detectedHwEncoder: false,
			machineDetected: false,
			currentTierReason: '',
		});
	});
});

describe('DAW output as input (three groups)', () => {
	it('selects render loopback and app process loopback across groups', () => {
		const render = renderLoopbackShareInput({id: '{render-1}', name: 'Speakers (IF Out 1-2)', channels: 2});
		const app = processLoopbackShareInput({pid: 4242, name: 'Cubase13.exe'});
		expect(render.group).toBe('render-loopback');
		expect(render.inputKind).toBe('wasapi-loopback');
		expect(render.hearsExclusiveDaw).toBe(false);
		expect(app.group).toBe('process-loopback');
		expect(app.inputKind).toBe('wasapi-process-loopback');
		expect(app.targetProcessId).toBe(4242);
		const profile = applyMultipleShareInputs(defaultStudioProfile(), [app, render]);
		expect(profile.dawShare.inputs?.map((input) => input.group)).toEqual(['process-loopback', 'render-loopback']);
		expect(profile.dawShare.targetProcessId).toBe(4242);
		expect(profile.sources.find((s) => s.id === 'daw-share')?.targetProcessId).toBe(4242);
		expect(profile.sources.find((s) => s.id === 'daw-share-2')?.deviceId).toBe('{render-1}');
	});
});
