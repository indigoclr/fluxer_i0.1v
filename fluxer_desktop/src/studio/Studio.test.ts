// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {defaultDawShareInputKind, validateDawShareConfig} from '@electron/studio/DawShare';
import {DiscordBridge, missingDiscordPermissions, type DiscordVoiceAdapter} from '@electron/studio/DiscordBridge';
import {dbToGain, downmixToMono, measureStereo, mixStrips, panGains, validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {createScene, livePlacements, switchScene, upsertPlacement} from '@electron/studio/Scenes';
import {classifyLeftOnlyResult, stereoTestSignal} from '@electron/studio/StereoCheck';
import {defaultStudioProfile, type StudioProfile} from '@electron/studio/Types';
import {GateProcessor} from '@electron/studio/VoiceFx';
import {
	resolvePluginSlots,
	scanVst3Folders,
	Vst3ChainController,
	type Vst3HelperTransport,
} from '@electron/studio/Vst3Host';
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
