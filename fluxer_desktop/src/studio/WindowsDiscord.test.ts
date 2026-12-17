// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	DISCORD_FIXED_PRESENCE,
	discordInviteUrl,
	isPlausibleApplicationId,
	isPlausibleBotToken,
} from './DiscordSetup';
import {defaultStudioProfile} from './Types';
import {migrateStudioProfile} from './ProfileStore';
import {canonicalCaptureSelection, classifyWindowsEndpoint, isLikelyDawProcessName, rankShareInputEndpoints} from './WindowsAudio';

describe('Windows endpoint classification', () => {
	it('ranks ASIO loopback first and virtual cable last (unsupported)', () => {
		const ranked = rankShareInputEndpoints([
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
		// Capture endpoint: plain capture kind, not render loopback.
		expect(endpoint.inputKind).toBe('hardware-loopback');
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

	it('canonicalizes legacy kind/group pairs (group wins, missing half inferred)', () => {
		// Capture endpoint mislabeled wasapi-loopback: never render.
		expect(canonicalCaptureSelection({inputKind: 'wasapi-loopback', inputGroup: 'capture'}))
			.toEqual({inputKind: 'hardware-loopback', inputGroup: 'capture'});
		// Group-only process save opens as process loopback.
		expect(canonicalCaptureSelection({inputGroup: 'process-loopback', targetProcessId: 42}))
			.toEqual({inputKind: 'wasapi-process-loopback', inputGroup: 'process-loopback'});
		// Kind-only render stays render; name-marked capture does not.
		expect(canonicalCaptureSelection({inputKind: 'wasapi-loopback', name: 'Speakers'}))
			.toEqual({inputKind: 'wasapi-loopback', inputGroup: 'render-loopback'});
		expect(canonicalCaptureSelection({inputKind: 'wasapi-loopback', name: 'Stereo Mix (Realtek)'}))
			.toEqual({inputKind: 'hardware-loopback', inputGroup: 'capture'});
		expect(canonicalCaptureSelection({inputKind: 'wasapi-loopback', deviceName: 'Loopback 1-2'}))
			.toEqual({inputKind: 'hardware-loopback', inputGroup: 'capture'});
	});

	it('multichannel capture endpoint is an IF pair candidate; mic name is not', () => {
		const multi = classifyWindowsEndpoint({id: 'm', name: 'Analog In (USB Audio)', channels: 8});
		expect(multi.inputKind).toBe('hardware-loopback');
		expect(multi.kind).toBe('wasapi-loopback');
		const mic = classifyWindowsEndpoint({id: 'mic', name: 'Microphone Array', channels: 4});
		expect(mic.kind).toBe('microphone');
	});

	it('classifies Focusrite loopback as ASIO loopback', () => {
		const endpoint = classifyWindowsEndpoint({id: 'x', name: 'Loopback 1-2 (Focusrite USB Audio)', channels: 2});
		expect(endpoint.kind).toBe('asio-loopback');
		expect(endpoint.stereo).toBe(true);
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
});

import {ActivityAggregator, IDLE_ACTIVITY, powerPlanFor, PowerManager} from './Activity';

describe('activity power management', () => {
	it('keeps everything inactive while not in a call', () => {
		const plan = powerPlanFor(IDLE_ACTIVITY);
		expect(plan.vst3Active).toBe(false);
		expect(plan.voiceFxActive).toBe(false);
		expect(plan.inputCaptureActive).toBe(false);
		expect(plan).not.toHaveProperty('sceneCompositingActive');
		expect(plan.discordAdapterActive).toBe(false);
		expect(plan.meterFps).toBe(0);
	});

	it('wakes only what the activity needs', () => {
		const call = powerPlanFor({...IDLE_ACTIVITY, inCall: true});
		expect(call.vst3Active).toBe(true);
		expect(call.inputCaptureActive).toBe(true);
		const share = powerPlanFor({...IDLE_ACTIVITY, inCall: true, liveSharing: true, discordSending: true});
		expect(share.inputCaptureActive).toBe(true);
		expect(share.discordAdapterActive).toBe(true);
		// Discord-only / share-only sending runs voice + master
		// inserts too; never report them bypassed.
		for (const activity of [
			{...IDLE_ACTIVITY, discordSending: true},
			{...IDLE_ACTIVITY, liveSharing: true},
		]) {
			const plan = powerPlanFor(activity);
			expect(plan.vst3Active).toBe(true);
			expect(plan.voiceFxActive).toBe(true);
			expect(plan.inputCaptureActive).toBe(true);
		}
	});

	it('monitor mode (studio UI visible) captures for meters outside a call', () => {
		const monitor = powerPlanFor({...IDLE_ACTIVITY, studioUiVisible: true, metersVisible: true});
		expect(monitor.inputCaptureActive).toBe(true);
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
		expect(hidden.inputCaptureActive).toBe(true);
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
		// The deleted manual call-test source is unknown now:
		// it neither ends nor starts the real call.
		expect(agg.update({source: 'test', inCall: false}).inCall).toBe(true);
		// Leaving the channel clears only the voice flag.
		expect(agg.update({source: 'voice', inCall: false}).inCall).toBe(false);
	});

	it('monitor visibility is independent per surface; deleted test source is ignored', () => {
		const agg = new ActivityAggregator();
		// No manual test toggles exist anymore: 'test' cannot
		// put the aggregator in a call by itself.
		expect(agg.update({source: 'test', inCall: true, liveSharing: true, discordSending: true})).toMatchObject({
			inCall: false,
			liveSharing: false,
			discordSending: false,
		});
		agg.update({source: 'voice', inCall: true});
		agg.update({source: 'settings', studioUiVisible: true});
		agg.update({source: 'mixer', studioUiVisible: true});
		// Settings closes while mixer stays open: still visible.
		expect(agg.update({source: 'settings', studioUiVisible: false}).studioUiVisible).toBe(true);
		expect(agg.update({source: 'voice', inCall: false}).inCall).toBe(false);
		expect(agg.reset()).toEqual(IDLE_ACTIVITY);
	});

	it('activates immediately but deactivates after the grace period', () => {
		const manager = new PowerManager({graceMs: 10000});
		expect(manager.update({...IDLE_ACTIVITY, inCall: true}, 0).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 1000).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 5000).vst3Active).toBe(true);
		expect(manager.update(IDLE_ACTIVITY, 11001).vst3Active).toBe(false);
	});
});

import {fromPortableRelative, toPortableRelative} from './AudioPolicy';
import {StereoResampler} from './Resampler';

describe('portable plugin paths', () => {
	it('keeps plugin paths portable-relative', () => {
		expect(toPortableRelative('E:/FluxerPortable/plugins/A.vst3', 'E:/FluxerPortable')).toBe('plugins/A.vst3');
		expect(fromPortableRelative('plugins/A.vst3', 'F:/Moved')).toBe('F:/Moved/plugins/A.vst3');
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
	discordMissingPermissionText,
	discordBasicInvitePermissions,
	DISCORD_BASIC_INVITE_PERMISSIONS,
	DISCORD_CAPABILITY_MATRIX,
	evaluateDiscordCapabilities,
} from './DiscordCapabilities';

describe('Discord Bot capabilities', () => {
	it('invite URL is fixed to basic least-privilege and never Administrator', () => {
		expect(DISCORD_BASIC_INVITE_PERMISSIONS).toEqual([
			'ViewChannel',
			'SendMessages',
			'ReadMessageHistory',
			'Connect',
			'Speak',
		]);
		expect(discordBasicInvitePermissions()).toBe(3214336n);
		expect(discordBasicInvitePermissions() & (1n << 3n)).toBe(0n);
		expect(discordInviteUrl('123456789012345678')).toContain('permissions=3214336');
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
		// Fixed basic invite does not request PinMessages; grant it via role if needed.
		expect(discordBasicInvitePermissions() & (1n << 51n)).toBe(0n);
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

	it('missing-permission wording is one sentence on every surface', () => {
		expect(discordMissingPermissionText(['ReadMessageHistory'], '履歴を読めません。')).toBe(
			'履歴を読めません。Botに権限「メッセージ履歴を読む」がありません。Discord側でBotのロール／チャンネルの権限上書きに権限を足してください。',
		);
		const kick = evaluateDiscordCapabilities([]).find((cap) => cap.id === 'kick');
		expect(kick?.reasonJa).toBe(discordMissingPermissionText(['KickMembers']));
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

describe('brand-unknown IF candidate (04)', () => {
	it('stereo ordinary pair warns, mono/mic/virtual impossible', () => {
		const unknown = classifyWindowsEndpoint({id: 'u', name: 'Analog 1+2 (XYZ Interface)', channels: 2});
		expect(unknown.kind).toBe('other');
		expect(unknown.shareCandidateWarning).toBeTruthy();
		expect(unknown.hearsExclusiveDaw).toBe(false);
		expect(classifyWindowsEndpoint({id: 'm', name: 'Analog 1 (XYZ)', channels: 1}).shareCandidateWarning).toBeUndefined();
		expect(classifyWindowsEndpoint({id: 'mic', name: 'Microphone (XYZ)', channels: 2}).shareCandidateWarning).toBeUndefined();
		expect(classifyWindowsEndpoint({id: 'v', name: 'VB-Cable Output', channels: 2}).shareCandidateWarning).toBeUndefined();
	});
});
