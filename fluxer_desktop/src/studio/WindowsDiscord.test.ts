// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	DISCORD_FIXED_PRESENCE,
	discordInviteUrl,
	isPlausibleApplicationId,
	isPlausibleBotToken,
	validateDiscordSetup,
} from './DiscordSetup';
import {defaultStudioProfile} from './Types';
import {migrateStudioProfile} from './ProfileStore';
import {applyDawSharePreset, classifyWindowsEndpoint, isLikelyDawProcessName, rankEndpointsForDawShare} from './WindowsAudio';

describe('Windows endpoint classification', () => {
	it('ranks ASIO loopback first and virtual cable last (unsupported)', () => {
		const ranked = rankEndpointsForDawShare([
			{id: 'a', name: 'Stereo Mix (Realtek Audio)', channels: 2},
			{id: 'b', name: 'CABLE Output (VB-Audio Virtual Cable)', channels: 2},
			{id: 'c', name: 'Loopback 1-2 (RME Fireface UCX)', channels: 2},
			{id: 'd', name: 'Microphone (USB)', channels: 1},
		]);
		expect(ranked.map((e) => e.id)).toEqual(['c', 'a', 'd', 'b']);
		expect(ranked[0]?.hearsExclusiveDaw).toBe(true);
		expect(ranked[1]?.hearsExclusiveDaw).toBe(false);
		expect(ranked[3]?.hearsExclusiveDaw).toBe(false);
	});

	it('plain loopback without interface brand does not claim exclusive ASIO', () => {
		const endpoint = classifyWindowsEndpoint({id: 'x', name: 'Loopback (USB Audio Device)', channels: 2});
		expect(endpoint.hearsExclusiveDaw).toBe(false);
		expect(endpoint.kind).toBe('wasapi-loopback');
		const totalmix = classifyWindowsEndpoint({id: 'y', name: 'TotalMix Loopback', channels: 2});
		expect(totalmix.hearsExclusiveDaw).toBe(true);
	});

	it('DAW process heuristic is exact-name, not substring', () => {
		for (const name of ['Cubase14.exe', 'Studio One 6', 'REAPER', 'Ableton Live 12', 'FL64.exe', 'obs64.exe', 'Pro Tools']) {
			expect(isLikelyDawProcessName(name), name).toBe(true);
		}
		for (const name of ['Alive.exe', 'Logical.exe', 'Reasonable.exe', 'Observer.exe', 'LiveWallpaper.exe', 'ResolveDNS.exe']) {
			expect(isLikelyDawProcessName(name), name).toBe(false);
		}
	});

	it('classifies Focusrite loopback as ASIO loopback', () => {
		const endpoint = classifyWindowsEndpoint({id: 'x', name: 'Loopback 1-2 (Focusrite USB Audio)', channels: 2});
		expect(endpoint.kind).toBe('asio-loopback');
		expect(endpoint.stereo).toBe(true);
	});
});

describe('DAW出力共有 preset', () => {
	it('routes DAW share to Live bus -> Out·Live (Master OUT to Fluxer+Discord), never Voice', () => {
		const endpoint = classifyWindowsEndpoint({id: 'c', name: 'Loopback 1-2 (RME Fireface UCX)', channels: 2});
		const profile = applyDawSharePreset(defaultStudioProfile(), endpoint);
		expect(profile.dawShare.deviceId).toBe('c');
		expect(profile.dawShare.inputKind).toBe('asio-loopback');
		// Preset preserves the existing display name (default 'DAW Share');
		// re-selection only updates the device label.
		expect(profile.sources.find((s) => s.id === 'daw-share')?.name).toBe('DAW Share');
		expect(profile.routes.some((r) => r.fromId === 'daw-share' && r.toId === 'fluxer-voice')).toBe(false);
		// No Discord route exists: Master OUT feeds Discord.
		expect(profile.routes.some((r) => r.toId === 'discord-bot')).toBe(false);
		expect(profile.routes).toContainEqual(
			expect.objectContaining({fromId: 'live-bus', toId: 'master-in', masterDestination: 'fluxer-live'}),
		);
		// Idempotent
		const again = applyDawSharePreset(profile, endpoint);
		expect(again.routes).toHaveLength(profile.routes.length);
	});
});

describe('Discord setup', () => {
	it('builds a minimal-permission invite URL (view/send/history/connect/speak)', () => {
		const url = discordInviteUrl('123456789012345678');
		expect(url).toContain('client_id=123456789012345678');
		expect(url).toContain('permissions=3214336');
		expect(url).toContain('scope=bot');
	});

	it('validates ids and token shape', () => {
		expect(isPlausibleApplicationId('123456789012345678')).toBe(true);
		expect(isPlausibleApplicationId('abc')).toBe(false);
		expect(isPlausibleBotToken(`${'A'.repeat(24)}.${'b'.repeat(6)}.${'c'.repeat(38)}`)).toBe(true);
		expect(isPlausibleBotToken('not-a-token')).toBe(false);
	});

	it('fixes presence invisible (not a setting) and defaults notifications on', () => {
		expect(DISCORD_FIXED_PRESENCE).toEqual({status: 'invisible', activities: []});
		const profile = defaultStudioProfile();
		expect(profile.discord.notificationsEnabled).toBe(true);
		expect('autoLoginEnabled' in profile.discord).toBe(false);
		// No presence field exists in the profile: it cannot be changed.
		expect('presence' in profile.discord).toBe(false);
	});

	it('merges notification delivery and auto-login, notifications primary', () => {
		const legacy = migrateStudioProfile({version: 1, discord: {notificationsEnabled: false}});
		expect(legacy.discord.notificationsEnabled).toBe(false);
		expect('autoLoginEnabled' in legacy.discord).toBe(false);
		// Notifications wins over a conflicting legacy auto-login value.
		const split = migrateStudioProfile({
			version: 1,
			discord: {notificationsEnabled: false, autoLoginEnabled: true},
		});
		expect(split.discord.notificationsEnabled).toBe(false);
		const split2 = migrateStudioProfile({
			version: 1,
			discord: {notificationsEnabled: true, autoLoginEnabled: false},
		});
		expect(split2.discord.notificationsEnabled).toBe(true);
		// Auto-login is only a fallback when notifications was absent.
		const fallback = migrateStudioProfile({version: 1, discord: {autoLoginEnabled: false}});
		expect(fallback.discord.notificationsEnabled).toBe(false);
	});

	it('reports missing setup pieces', () => {
		const result = validateDiscordSetup({hasToken: false, applicationId: null, guildId: null, voiceChannelId: null});
		expect(result.ready).toBe(false);
		expect(result.problems.length).toBeGreaterThanOrEqual(1);
		// Token-only: guild/channel IDs are optional.
		expect(validateDiscordSetup({hasToken: true, applicationId: null, guildId: null, voiceChannelId: null}).ready).toBe(true);
		const ok = validateDiscordSetup({
			hasToken: true,
			applicationId: '123456789012345678',
			guildId: '123456789012345678',
			voiceChannelId: '123456789012345678',
		});
		expect(ok.ready).toBe(true);
	});
});

import {addVst3Slot, duplicateVst3Slot, MAX_VST3_CHAIN_SLOTS, moveVst3Slot, Vst3ChainController} from './Vst3Host';
import type {Vst3HelperEvent, Vst3HelperRequest} from './Vst3Host';
import type {Vst3PluginSlot} from './Types';

describe('VST3 chain of 10+ plugins', () => {
	const slot = (n: number): Vst3PluginSlot => ({
		id: `slot-${n}`,
		classId: null,
		name: `Plugin ${n}`,
		path: `C:/Program Files/Common Files/VST3/Plugin${n}.vst3`,
		enabled: true,
		bypassed: false,
		stateBase64: null,
	});

	it('holds at least 10 slots and caps at 16', () => {
		let slots: ReadonlyArray<Vst3PluginSlot> = [];
		for (let i = 0; i < 12; i++) slots = addVst3Slot(slots, slot(i));
		expect(slots).toHaveLength(12);
		expect(MAX_VST3_CHAIN_SLOTS).toBeGreaterThanOrEqual(10);
		for (let i = 12; i < MAX_VST3_CHAIN_SLOTS; i++) slots = addVst3Slot(slots, slot(i));
		expect(() => addVst3Slot(slots, slot(99))).toThrow();
	});

	it('reorders and duplicates slots', () => {
		const slots = [slot(0), slot(1), slot(2)];
		expect(moveVst3Slot(slots, 'slot-2', -1).map((s) => s.id)).toEqual(['slot-0', 'slot-2', 'slot-1']);
		expect(duplicateVst3Slot(slots, 'slot-1', 'slot-1-copy')).toHaveLength(4);
	});

	it('keeps a 12-plugin chain active when one plugin fails', () => {
		const sent: Array<Vst3HelperRequest> = [];
		let listener: ((event: Vst3HelperEvent) => void) | null = null;
		const controller = new Vst3ChainController(
			{
				send: (request) => sent.push(request),
				onEvent: (l) => {
					listener = l;
				},
				dispose: () => {},
			},
			{timeoutMs: 1000},
		);
		const slots = Array.from({length: 12}, (_, i) => slot(i));
		controller.loadChain(slots);
		expect(sent.filter((r) => r.type === 'load')).toHaveLength(12);
		for (const s of slots) {
			(listener as unknown as (event: Vst3HelperEvent) => void)(
				s.id === 'slot-5'
					? {type: 'load-failed', slotId: s.id, reason: 'broken'}
					: {type: 'loaded', slotId: s.id, classId: 'x', latencySamples: 64},
			);
		}
		const state = controller.getState();
		expect(state.status).toBe('active');
		expect(state.failedSlotIds).toEqual(['slot-5']);
		expect(state.totalLatencySamples).toBe(11 * 64);
		controller.dispose();
	});
});

import {CircuitBreaker, HeartbeatWatchdog, reconnectDelayMs} from './Stability';

describe('stability helpers', () => {
	it('backs off reconnect attempts with a cap', () => {
		expect(reconnectDelayMs(0, {jitter: 0})).toBe(1000);
		expect(reconnectDelayMs(3, {jitter: 0})).toBe(8000);
		expect(reconnectDelayMs(20, {jitter: 0})).toBe(60000);
	});

	it('opens the circuit after repeated failures and cools down', () => {
		const breaker = new CircuitBreaker({threshold: 3, cooldownMs: 30000});
		breaker.recordFailure(0);
		breaker.recordFailure(1);
		expect(breaker.canAttempt(2)).toBe(true);
		breaker.recordFailure(2);
		expect(breaker.isOpen).toBe(true);
		expect(breaker.canAttempt(1000)).toBe(false);
		expect(breaker.canAttempt(40000)).toBe(true);
		breaker.recordSuccess();
		expect(breaker.isOpen).toBe(false);
	});

	it('watchdog detects a dead helper', () => {
		const watchdog = new HeartbeatWatchdog(3000, 0);
		watchdog.beat(1000);
		expect(watchdog.isAlive(3999)).toBe(true);
		expect(watchdog.isAlive(4001)).toBe(false);
	});
});

import {ActivityAggregator, IDLE_ACTIVITY, powerPlanFor, PowerManager} from './Activity';

describe('activity power management', () => {
	it('keeps everything inactive while not in a call', () => {
		const plan = powerPlanFor(IDLE_ACTIVITY);
		expect(plan.vst3Active).toBe(false);
		expect(plan.voiceFxActive).toBe(false);
		expect(plan.dawCaptureActive).toBe(false);
		expect(plan).not.toHaveProperty('sceneCompositingActive');
		expect(plan.discordAdapterActive).toBe(false);
		expect(plan.meterFps).toBe(0);
	});

	it('wakes only what the activity needs', () => {
		const call = powerPlanFor({...IDLE_ACTIVITY, inCall: true});
		expect(call.vst3Active).toBe(true);
		expect(call.dawCaptureActive).toBe(false);
		const share = powerPlanFor({...IDLE_ACTIVITY, inCall: true, liveSharing: true, discordSending: true});
		expect(share.dawCaptureActive).toBe(true);
		expect(share.discordAdapterActive).toBe(true);
	});

	it('monitor mode (studio UI visible) captures for meters outside a call', () => {
		const monitor = powerPlanFor({...IDLE_ACTIVITY, studioUiVisible: true, metersVisible: true});
		expect(monitor.dawCaptureActive).toBe(true);
		expect(monitor.voiceFxActive).toBe(true);
		expect(monitor.meterFps).toBeGreaterThan(0);
		expect(monitor.discordAdapterActive).toBe(false);
	});

	it('invisible meters stop display only; audio processing continues', () => {
		// Minimized/background/stored: studio UI still open (monitor
		// capture + chain keep running) but no meter on screen.
		const hidden = powerPlanFor({...IDLE_ACTIVITY, inCall: true, studioUiVisible: true, metersVisible: false});
		expect(hidden.meterFps).toBe(0);
		expect(hidden.vst3Active).toBe(true);
		expect(hidden.voiceFxActive).toBe(true);
		expect(hidden.dawCaptureActive).toBe(true);
		const agg = new ActivityAggregator();
		agg.update({source: 'mixer', studioUiVisible: true, metersVisible: true});
		expect(agg.state.metersVisible).toBe(true);
		// Background: meters off, monitor/audio ownership unchanged.
		const background = agg.update({source: 'mixer', metersVisible: false});
		expect(background.metersVisible).toBe(false);
		expect(background.studioUiVisible).toBe(true);
		// Another visible surface keeps meters running.
		agg.update({source: 'settings', studioUiVisible: true, metersVisible: true});
		expect(agg.update({source: 'mixer', studioUiVisible: false}).metersVisible).toBe(true);
		// Closing the last surface stops its meters too.
		expect(agg.update({source: 'settings', studioUiVisible: false}).metersVisible).toBe(false);
	});

	it('voice connection owns inCall; UI surfaces cannot clear it', () => {
		const agg = new ActivityAggregator();
		// Joining a voice channel starts the engine (regression:
		// nothing reported inCall on join, engine stayed stopped).
		expect(agg.update({source: 'voice', inCall: true}).inCall).toBe(true);
		expect(agg.activeSources()).toContain('voice-channel');
		// Closing mixer/settings (monitor mode off) keeps the call.
		agg.update({source: 'mixer', studioUiVisible: true});
		expect(agg.update({source: 'mixer', studioUiVisible: false}).inCall).toBe(true);
		expect(agg.state.studioUiVisible).toBe(false);
		// Manual test toggle off does not end the real call either.
		expect(agg.update({source: 'test', inCall: false}).inCall).toBe(true);
		// Leaving the channel clears only the voice flag.
		expect(agg.update({source: 'voice', inCall: false}).inCall).toBe(false);
	});

	it('manual test and monitor visibility are independent per surface', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'test', inCall: true});
		agg.update({source: 'settings', studioUiVisible: true});
		agg.update({source: 'mixer', studioUiVisible: true});
		// Settings closes while mixer stays open: still visible.
		expect(agg.update({source: 'settings', studioUiVisible: false}).studioUiVisible).toBe(true);
		// Voice disconnect does not clear the manual test call.
		expect(agg.update({source: 'voice', inCall: false}).inCall).toBe(true);
		expect(agg.reset()).toEqual(IDLE_ACTIVITY);
	});

	it('activates immediately but deactivates after the grace period', () => {
		const manager = new PowerManager({graceMs: 10000});
		expect(manager.update({...IDLE_ACTIVITY, inCall: true}, 0).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 1000).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 5000).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 11001).vst3Active).toBe(false);
	});

	it('bypasses and unloads all plugins when deactivated, reloads on wake', () => {
		const sent: Array<Vst3HelperRequest> = [];
		const controller = new Vst3ChainController(
			{send: (r) => sent.push(r), onEvent: () => {}, dispose: () => {}},
			{timeoutMs: 1000},
		);
		const slots = Array.from({length: 12}, (_, i) => ({
			id: `slot-${i}`,
			classId: null,
			name: `Plugin ${i}`,
			path: `/vst3/${i}.vst3`,
			enabled: true,
			bypassed: false,
			stateBase64: null,
		}));
		controller.loadChain(slots);
		sent.length = 0;
		controller.setActive(false);
		expect(sent.filter((r) => r.type === 'unload')).toHaveLength(12);
		expect(controller.getState().status).toBe('idle');
		sent.length = 0;
		controller.setActive(true);
		expect(sent.filter((r) => r.type === 'load')).toHaveLength(12);
		controller.dispose();
	});
});

import {
	asioBlindSpotWarning,
	fromPortableRelative,
	LatencyCompensator,
	processLoopbackRequest,
	publishPlan,
	SilenceDetector,
	toPortableRelative,
} from './AudioPolicy';
import {StereoResampler} from './Resampler';
import {Vst3Blacklist} from './Vst3Host';

describe('mandatory audio policy', () => {
	it('process loopback always excludes own process and includes children', () => {
		const request = processLoopbackRequest(1234);
		expect(request.excludeOwnProcess).toBe(true);
		expect(request.includeChildProcesses).toBe(true);
	});

	it('warns on silence for WASAPI loopback (ASIO blind spot)', () => {
		const detector = new SilenceDetector({warnAfterMs: 3000});
		const silence = new Float32Array(960);
		expect(detector.observe(silence, 0)).toBe(false);
		expect(detector.observe(silence, 3001)).toBe(true);
		expect(asioBlindSpotWarning('wasapi-loopback')).toContain('ASIO');
		expect(asioBlindSpotWarning('asio-loopback')).toBeNull();
	});

	it('publish plan is 48kHz stereo, forceStereo, DTX off, APM off on mix', () => {
		const plan = publishPlan();
		expect(plan.sampleRate).toBe(48000);
		expect(plan.forceStereo).toBe(true);
		expect(plan.dtx).toBe(false);
		expect(plan.mixTrackConstraints.echoCancellation).toBe(false);
		expect(plan.mixTrackConstraints.noiseSuppression).toBe(false);
		expect(plan.mixTrackConstraints.autoGainControl).toBe(false);
		expect(plan.trackLayout).toBe('separate');
	});

	it('keeps plugin paths portable-relative', () => {
		expect(toPortableRelative('E:/FluxerPortable/plugins/A.vst3', 'E:/FluxerPortable')).toBe('plugins/A.vst3');
		expect(fromPortableRelative('plugins/A.vst3', 'F:/Moved')).toBe('F:/Moved/plugins/A.vst3');
	});

	it('latency compensator delays by the declared amount', () => {
		const comp = new LatencyCompensator(4800);
		comp.setDelaySamples(2);
		const out = comp.process(new Float32Array([1, 1, 0, 0, 0, 0, 0, 0]));
		expect(out[4]).toBe(1);
		expect(out[5]).toBe(1);
	});

	it('blacklists crashed plugins by classId', () => {
		const blacklist = new Vst3Blacklist();
		const slot = {id: 's', classId: 'ABC', name: 'X', path: '/x.vst3', enabled: true, bypassed: false, stateBase64: null};
		blacklist.add(slot);
		expect(blacklist.has({...slot, path: '/moved/x.vst3'})).toBe(true);
		blacklist.clear(slot);
		expect(blacklist.has(slot)).toBe(false);
	});
});

describe('48kHz resampling policy', () => {
	function tone(rate: number, freq: number, seconds: number): Float32Array {
		const frames = Math.floor(rate * seconds);
		const out = new Float32Array(frames * 2);
		for (let i = 0; i < frames; i++) {
			const v = Math.sin((2 * Math.PI * freq * i) / rate) * 0.5;
			out[i * 2] = v;
			out[i * 2 + 1] = v;
		}
		return out;
	}
	function zeroCrossings(samples: Float32Array): number {
		let count = 0;
		for (let i = 2; i < samples.length; i += 2) {
			if ((samples[i - 2] ?? 0) < 0 && (samples[i] ?? 0) >= 0) count++;
		}
		return count;
	}

	it.each([44100, 96000])('resamples %iHz to 48kHz without pitch shift', (rate) => {
		const resampler = new StereoResampler(rate);
		const out = resampler.process(tone(rate, 440, 1));
		const frames = out.length / 2;
		expect(frames).toBeGreaterThan(46000);
		expect(frames).toBeLessThan(49000);
		const crossings = zeroCrossings(out);
		expect(crossings).toBeGreaterThan(420);
		expect(crossings).toBeLessThan(460);
		const peak = Math.max(...Array.from(out.filter((_, i) => i % 97 === 0)).map(Math.abs));
		expect(peak).toBeGreaterThan(0.3);
	});

	it('follows a mid-stream rate change without dropping', () => {
		const resampler = new StereoResampler(96000);
		expect(resampler.process(tone(96000, 440, 0.5)).length).toBeGreaterThan(0);
		resampler.setInputRate(44100);
		expect(resampler.process(tone(44100, 440, 0.5)).length).toBeGreaterThan(0);
		resampler.setInputRate(48000);
		expect(resampler.process(tone(48000, 440, 0.5)).length).toBe(48000);
	});
});

import {
	discordHierarchyAllows,
	discordPresetPermissions,
	DISCORD_CAPABILITY_MATRIX,
	evaluateDiscordCapabilities,
} from './DiscordCapabilities';

describe('Discord Bot capabilities', () => {
	it('invite presets are least-privilege and never Administrator', () => {
		expect(discordPresetPermissions('basic')).toBe(3214336n);
		for (const preset of ['basic', 'moderation', 'management'] as const) {
			expect(discordPresetPermissions(preset) & (1n << 3n)).toBe(0n);
		}
		expect(discordPresetPermissions('moderation')).toBeGreaterThan(discordPresetPermissions('basic'));
		expect(discordInviteUrl('123456789012345678', 'moderation')).toContain(
			`permissions=${discordPresetPermissions('moderation').toString()}`,
		);
	});

	it('pinning requires PinMessages (1<<51), not ManageMessages, since 2026-02-23', () => {
		const pin = DISCORD_CAPABILITY_MATRIX.find((cap) => cap.id === 'message-pin');
		expect(pin?.permission).toBe('PinMessages');
		const manageOnly = evaluateDiscordCapabilities(['ManageMessages']);
		expect(manageOnly.find((cap) => cap.id === 'message-pin')?.available).toBe(false);
		expect(manageOnly.find((cap) => cap.id === 'message-delete')?.available).toBe(true);
		const pinOnly = evaluateDiscordCapabilities(['PinMessages']);
		expect(pinOnly.find((cap) => cap.id === 'message-pin')?.available).toBe(false);
		const withPin = evaluateDiscordCapabilities(['ViewChannel', 'PinMessages']);
		expect(withPin.find((cap) => cap.id === 'message-pin')?.available).toBe(true);
		expect(discordPresetPermissions('basic') & (1n << 51n)).toBe(0n);
		expect(discordPresetPermissions('moderation') & (1n << 51n)).toBe(1n << 51n);
		expect(discordPresetPermissions('management') & (1n << 51n)).toBe(1n << 51n);
	});

	it('matrix classifies friends/group DM honestly and has no temp channel', () => {
		const byId = new Map(DISCORD_CAPABILITY_MATRIX.map((cap) => [cap.id, cap]));
		expect(byId.get('friend-list')?.klass).toBe('approval');
		expect(byId.get('group-dm')?.klass).toBe('impossible');
		expect(byId.get('user-guild-list')?.klass).toBe('oauth2');
		expect(byId.get('dm-same-server')?.klass).toBe('bot');
		expect([...byId.keys()].some((id) => id.includes('temp'))).toBe(false);
	});

	it('evaluates availability from granted permissions with remedy', () => {
		const basic = evaluateDiscordCapabilities(['ViewChannel', 'SendMessages', 'Connect', 'Speak']);
		expect(basic.find((cap) => cap.id === 'message-send')?.available).toBe(true);
		const kick = basic.find((cap) => cap.id === 'kick');
		expect(kick?.available).toBe(false);
		expect(kick?.reasonJa).toContain('キック');
		expect(basic.find((cap) => cap.id === 'friend-list')?.available).toBe(false);
		const admin = evaluateDiscordCapabilities(['Administrator']);
		expect(admin.find((cap) => cap.id === 'kick')?.available).toBe(true);
		// Voice sending needs Speak as well as Connect/ViewChannel.
		const noSpeak = evaluateDiscordCapabilities(['ViewChannel', 'Connect']);
		expect(noSpeak.find((cap) => cap.id === 'voice-join-send')?.available).toBe(false);
		expect(noSpeak.find((cap) => cap.id === 'voice-join-send')?.reasonJa).toContain('発言');
		expect(noSpeak.find((cap) => cap.id === 'voice-receive')?.available).toBe(true);
	});

	it('hierarchy guard blocks owner, self and equal/higher roles', () => {
		expect(
			discordHierarchyAllows({botTopRolePosition: 5, targetTopRolePosition: 3, targetIsOwner: false}).allowed,
		).toBe(true);
		expect(
			discordHierarchyAllows({botTopRolePosition: 5, targetTopRolePosition: 5, targetIsOwner: false}).allowed,
		).toBe(false);
		expect(
			discordHierarchyAllows({botTopRolePosition: 5, targetTopRolePosition: 1, targetIsOwner: true}).allowed,
		).toBe(false);
		expect(
			discordHierarchyAllows({
				botTopRolePosition: 5,
				targetTopRolePosition: 1,
				targetIsOwner: false,
				targetIsBotSelf: true,
			}).allowed,
		).toBe(false);
	});
});
