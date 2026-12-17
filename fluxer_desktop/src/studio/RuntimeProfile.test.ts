// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {fixedTrackRoutedToMaster, projectRuntimeProfile} from './RuntimeProfile';
import {defaultStudioProfile, MASTER_IN_ID, type StudioProfile} from './Types';

function pollutedProfile(): StudioProfile {
	const base = defaultStudioProfile();
	return {
		...base,
		sources: [
			{...base.sources[0]!, enabled: false, deviceId: 'mic-1', deviceName: 'Mic 1'},
			{
				id: 'input-1',
				kind: 'mixer-input',
				name: 'DAW',
				enabled: true,
				deviceId: 'loopback-1',
				channelPairStart: 0,
			},
		],
		strips: [
			{
				sourceId: 'voice-mic',
				gainDb: -3,
				muted: false,
				solo: false,
				soloSafe: true,
				pan: 0.25,
				panLeft: -1,
				panRight: 1,
				preampPercent: 150,
				inactive: true,
			},
			{
				sourceId: 'input-1',
				gainDb: 6,
				muted: false,
				solo: true,
				pan: 0.75,
				preampPercent: 398,
				inserts: [
					{
						id: 'input-slot',
						name: 'iCOMP',
						path: '',
						classId: '',
						enabled: true,
						bypassed: false,
						builtinKind: 'compressor',
					} as never,
				],
			},
		],
		buses: [
			{
				...base.buses[0]!,
				pan: -0.5,
				inserts: [
					{
						id: 'bus-slot',
						name: 'iLIMIT',
						path: '',
						classId: '',
						enabled: true,
						bypassed: false,
						builtinKind: 'gain',
					} as never,
				],
			},
			{
				id: 'bus-hidden',
				name: 'HiddenBus',
				gainDb: 0,
				muted: false,
				solo: false,
				pan: 0,
				inserts: [
					{
						id: 'hidden-bus-slot',
						name: 'Hidden',
						path: '',
						classId: '',
						enabled: true,
						bypassed: false,
						builtinKind: 'eq',
					} as never,
				],
			},
		],
		routes: [
			{id: 'route-mic-master', fromId: 'voice-mic', toId: 'bus-1', enabled: false, gainDb: -60, muted: true, mainOutput: true},
			{id: 'route-input-master', fromId: 'input-1', toId: MASTER_IN_ID, enabled: true, gainDb: 12, mainOutput: true},
			{id: 'route-bus-master', fromId: 'bus-1', toId: MASTER_IN_ID, enabled: true, gainDb: 12, mainOutput: true},
			{id: 'route-monitor', fromId: 'input-1', toId: MASTER_IN_ID, enabled: true, gainDb: 0, masterDestination: 'local-monitor'},
		],
		voiceFx: {
			inputDeviceId: 'mic-1',
			bypassed: false,
			vst3Slots: [
				{
					id: 'voice-slot',
					name: 'Hidden EQ',
					path: '',
					classId: '',
					enabled: true,
					bypassed: false,
					builtinKind: 'eq',
				} as never,
			],
		},
		masterInserts: [
			{
				id: 'master-slot',
				name: 'Hidden Master',
				path: '',
				classId: '',
				enabled: true,
				bypassed: false,
				builtinKind: 'gain',
			} as never,
		],
		discord: {...base.discord, gainDb: 24},
		settings: {
			...base.settings,
			masterGainDb: -24,
			masterMuted: true,
			masterSoloSafe: true,
			voiceInputChannel: 'right',
			latencyCompensationMs: 250,
			mixerFrozenInsertEnabled: {'voice-slot': true},
			audioShareEnabled: true,
			audioShareOutput: {id: 'out-1', name: 'IF Loopback', group: 'capture'} as never,
		},
	};
}

describe('Gate 1 runtime profile projection', () => {
	it('keeps only the fixed track and canonical Master route audible', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 1);
		expect(runtime.sources.map((source) => source.id)).toEqual(['voice-mic']);
		expect(runtime.sources[0]?.enabled).toBe(true);
		expect(runtime.strips).toHaveLength(1);
		expect(runtime.strips[0]).toMatchObject({
			sourceId: 'voice-mic',
			gainDb: -3,
			pan: 0.25,
			preampPercent: 150,
			inactive: false,
			soloSafe: false,
		});
		expect(runtime.strips[0]?.panLeft).toBeUndefined();
		expect(runtime.buses).toEqual([]);
		expect(runtime.routes).toEqual([
			{
				id: 'route-mic-master',
				fromId: 'voice-mic',
				toId: MASTER_IN_ID,
				enabled: true,
				gainDb: 0,
				mainOutput: true,
			},
		]);
		expect(fixedTrackRoutedToMaster(1)).toBe(true);
	});

	it('hidden plugins and Master controls cannot shape Gate 1 audio', () => {
		const runtime = projectRuntimeProfile(pollutedProfile(), 1);
		expect(runtime.voiceFx.vst3Slots).toEqual([]);
		expect(runtime.masterInserts).toEqual([]);
		expect(runtime.settings.masterGainDb).toBe(0);
		expect(runtime.settings.masterMuted).toBe(false);
		expect(runtime.settings.masterSoloSafe).toBe(false);
		expect(runtime.settings.latencyCompensationMs).toBe(0);
		expect(runtime.settings.mixerFrozenInsertEnabled).toBeNull();
		expect(runtime.discord.gainDb).toBe(0);
	});

	it('preserves saved later-gate assignments and direct audio share', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 1);
		expect(saved.sources).toHaveLength(2);
		expect(saved.buses.length).toBeGreaterThan(0);
		expect(saved.voiceFx.vst3Slots).toHaveLength(1);
		expect(saved.settings.masterGainDb).toBe(-24);
		expect(runtime.settings.audioShareEnabled).toBe(true);
		expect(runtime.settings.audioShareOutput?.id).toBe('out-1');
	});

	it('projects only the fixed-track local Monitor switch; muted switch is OFF', () => {
		const saved = pollutedProfile();
		const withFixedMonitor: StudioProfile = {
			...saved,
			routes: [
				...saved.routes,
				{
					id: 'route-fixed-monitor',
					fromId: 'voice-mic',
					toId: MASTER_IN_ID,
					enabled: true,
					gainDb: -60,
					muted: true,
					masterDestination: 'local-monitor',
				},
			],
		};
		// Displayed Monitor is enabled && !muted: this saved
		// muted switch shows OFF and must not play locally.
		const runtime = projectRuntimeProfile(withFixedMonitor, 1);
		expect(runtime.routes.map((route) => route.id)).toEqual(['route-mic-master']);
		const unmuted: StudioProfile = {
			...withFixedMonitor,
			routes: withFixedMonitor.routes.map((route) =>
				route.id === 'route-fixed-monitor' ? {...route, muted: false} : route,
			),
		};
		const runtimeOn = projectRuntimeProfile(unmuted, 1);
		expect(runtimeOn.routes.map((route) => route.id)).toEqual(['route-mic-master', 'route-fixed-monitor']);
		expect(runtimeOn.routes[1]).toMatchObject({enabled: true, gainDb: 0, muted: false});
	});
});

describe('Gate 2 runtime profile projection', () => {
	it('fresh profile additional input is unassigned and unrouted', () => {
		const runtime = projectRuntimeProfile(defaultStudioProfile(), 5);
		const additional = runtime.sources.find((source) => source.kind === 'mixer-input');
		expect(additional?.deviceId).toBeNull();
		expect(additional?.targetProcessId ?? null).toBeNull();
		expect(additional?.inputKind).toBeUndefined();
		expect(additional?.inputGroup).toBeUndefined();
		expect(runtime.routes.some((route) => route.fromId === additional?.id && route.mainOutput)).toBe(false);
	});

	it('runtime Bus carries the unified Bus1 display name, saved profile preserved', () => {
		const base = pollutedProfile();
		const saved: StudioProfile = {
			...base,
			buses: base.buses.map((bus, index) => (index === 0 ? {...bus, name: 'My Mix'} : bus)),
		};
		const runtime = projectRuntimeProfile(saved, 5);
		expect(runtime.buses.map((bus) => bus.name)).toEqual(['Bus1']);
		expect(runtime.buses[0]?.id).toBe('bus-1');
		expect(saved.buses[0]?.name).toBe('My Mix');
	});

	it('wires fixed + additional + Bus minimal configuration only', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 2);
		expect(runtime.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-1']);
		expect(runtime.strips.map((strip) => strip.sourceId)).toEqual(['voice-mic', 'input-1']);
		expect(runtime.buses.map((bus) => bus.id)).toEqual(['bus-1']);
		// Additional stereo preserved with dual pan.
		expect(runtime.strips[1]).toMatchObject({gainDb: 6, panLeft: -1, panRight: 1});
		// Legacy single pan is hidden balance: neutralized in
		// projection, preserved in the saved profile.
		expect(runtime.strips[1]?.pan).toBe(0);
		expect(runtime.buses[0]?.pan).toBe(0);
		expect(runtime.routes.map((route) => `${route.fromId}->${route.toId}`)).toEqual([
			'voice-mic->master-in',
			'voice-mic->bus-1',
			'input-1->master-in',
			'bus-1->master-in',
			'input-1->master-in',
		]);
		// Fixed send starts silent; additional main gain normalized.
		expect(runtime.routes[1]).toMatchObject({gainDb: -60, muted: false, enabled: true});
		expect(runtime.routes[1]?.mainOutput).toBeUndefined();
		expect(runtime.routes[2]).toMatchObject({gainDb: 0, mainOutput: true});
		// Monitor switch for the additional track only.
		expect(runtime.routes[4]?.masterDestination).toBe('local-monitor');
	});

	it('additional output Bus and OFF are exclusive', () => {
		const saved = pollutedProfile();
		const toBus: StudioProfile = {
			...saved,
			routes: saved.routes.map((route) =>
				route.id === 'route-input-master' ? {...route, toId: 'bus-1'} : route,
			),
		};
		const busRuntime = projectRuntimeProfile(toBus, 2);
		expect(
			busRuntime.routes.filter((route) => route.fromId === 'input-1' && route.mainOutput),
		).toEqual([expect.objectContaining({toId: 'bus-1'})]);
		const off: StudioProfile = {
			...saved,
			routes: saved.routes.filter((route) => route.id !== 'route-input-master'),
		};
		const offRuntime = projectRuntimeProfile(off, 2);
		expect(
			offRuntime.routes.some((route) => route.fromId === 'input-1' && route.mainOutput),
		).toBe(false);
	});

	it('saved fixed send level/pan/mute are wired post-fader', () => {
		const saved = pollutedProfile();
		const withSend: StudioProfile = {
			...saved,
			routes: [
				...saved.routes,
				{
					id: 'my-send',
					fromId: 'voice-mic',
					toId: 'bus-1',
					enabled: true,
					gainDb: -9,
					pan: 0.5,
					muted: false,
				},
			],
		};
		const runtime = projectRuntimeProfile(withSend, 2);
		expect(runtime.routes.find((route) => route.id === 'my-send')).toMatchObject({
			gainDb: -9,
			pan: 0.5,
		});
	});

	it('hidden plugins, Master controls and extra tracks cannot shape Gate 2 audio', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 2);
		expect(runtime.voiceFx.vst3Slots).toEqual([]);
		expect(runtime.masterInserts).toEqual([]);
		expect(runtime.settings.masterGainDb).toBe(0);
		expect(runtime.settings.masterMuted).toBe(false);
		expect(runtime.discord.gainDb).toBe(0);
		// Saved profile untouched: hidden assignments preserved.
		expect(saved.buses.length).toBeGreaterThan(1);
		expect(saved.voiceFx.vst3Slots).toHaveLength(1);
		expect(runtime.settings.audioShareEnabled).toBe(true);
	});

	it('saved additional enabled=false is treated as enabled, saved value preserved', () => {
		// No In on/off is displayed, so enabled=false must not
		// be a hidden silence factor; display (MinimalMixer.ts)
		// and projection agree, and the profile keeps the value.
		const saved = pollutedProfile();
		const disabled: StudioProfile = {
			...saved,
			sources: saved.sources.map((source) =>
				source.kind === 'mixer-input' ? {...source, enabled: false} : source,
			),
		};
		const runtime = projectRuntimeProfile(disabled, 5);
		expect(runtime.sources.map((source) => source.enabled)).toEqual([true, true]);
		expect(disabled.sources[1]?.enabled).toBe(false);
	});

	it('synthesizes additional/Bus/send for a fresh profile', () => {
		const runtime = projectRuntimeProfile(defaultStudioProfile(), 2);
		expect(runtime.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-1']);
		expect(runtime.buses.map((bus) => bus.id)).toEqual(['bus-1']);
		// No input selected and no main route: additional is OFF.
		expect(
			runtime.routes.some((route) => route.fromId === 'input-1' && route.mainOutput),
		).toBe(false);
		expect(runtime.routes.find((route) => route.id === 'route-fixed-bus-send')?.gainDb).toBe(-60);
	});
});

describe('Gate 3 runtime profile projection', () => {
	it('wires fixed/additional/Bus chains, Master inserts stay silent', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 3);
		expect(runtime.voiceFx.vst3Slots.map((slot) => slot.id)).toEqual(['voice-slot']);
		expect(runtime.voiceFx.bypassed).toBe(false);
		expect(runtime.strips[1]?.inserts?.map((slot) => slot.id)).toEqual(['input-slot']);
		expect(runtime.buses).toHaveLength(1);
		expect(runtime.buses[0]?.inserts?.map((slot) => slot.id)).toEqual(['bus-slot']);
		// Master meter-only and Discord send (Gate 4) stay inert.
		expect(runtime.masterInserts).toEqual([]);
		expect(runtime.settings.masterGainDb).toBe(0);
		expect(runtime.settings.masterMuted).toBe(false);
		expect(runtime.discord.gainDb).toBe(0);
		// Latency compensation and freeze are Gate 3 controls.
		expect(runtime.settings.latencyCompensationMs).toBe(250);
		expect(runtime.settings.mixerFrozenInsertEnabled).toEqual({'voice-slot': true});
		// Saved profile untouched: hidden/Master assignments preserved.
		expect(saved.masterInserts).toHaveLength(1);
		expect(saved.buses).toHaveLength(2);
		expect(saved.buses[1]?.inserts).toHaveLength(1);
	});

	it('Gate 2 still hides every chain', () => {
		const runtime = projectRuntimeProfile(pollutedProfile(), 2);
		expect(runtime.voiceFx.vst3Slots).toEqual([]);
		expect(runtime.strips[1]?.inserts).toBeUndefined();
		expect(runtime.buses[0]?.inserts).toBeUndefined();
		expect(runtime.settings.latencyCompensationMs).toBe(0);
		expect(runtime.settings.mixerFrozenInsertEnabled).toBeNull();
	});
});

describe('Gate 4 runtime profile projection', () => {
	it('keeps the Gate 3 minimal graph and returns only the displayed Discord send gain', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 4);
		// Same minimal configuration as Gate 3: Discord send does
		// not resurrect hidden tracks/buses/routes or Master inserts.
		expect(runtime.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-1']);
		expect(runtime.buses.map((bus) => bus.id)).toEqual(['bus-1']);
		expect(runtime.voiceFx.vst3Slots.map((slot) => slot.id)).toEqual(['voice-slot']);
		expect(runtime.masterInserts).toEqual([]);
		expect(runtime.settings.masterGainDb).toBe(0);
		expect(runtime.settings.masterMuted).toBe(false);
		// Saved +24 dB is clamped to the displayed UI range.
		expect(runtime.discord.gainDb).toBe(12);
		// Direct audio share settings survive for the Discord tap.
		expect(runtime.settings.audioShareEnabled).toBe(true);
		// Saved profile untouched.
		expect(saved.discord.gainDb).toBe(24);
		expect(saved.buses).toHaveLength(2);
	});
});

describe('Gate 5 runtime profile projection', () => {
	it('keeps the minimal graph and direct audio share; legacy graph never revives', () => {
		const saved = pollutedProfile();
		const runtime = projectRuntimeProfile(saved, 5);
		expect(runtime.sources.map((source) => source.id)).toEqual(['voice-mic', 'input-1']);
		expect(runtime.buses.map((bus) => bus.id)).toEqual(['bus-1']);
		expect(runtime.masterInserts).toEqual([]);
		expect(runtime.settings.masterGainDb).toBe(0);
		expect(runtime.settings.audioShareEnabled).toBe(true);
		expect(runtime.settings.audioShareOutput?.id).toBe('out-1');
		expect(saved.buses).toHaveLength(2);
	});
	it('production gate is 5 and projects by default', () => {
		const runtime = projectRuntimeProfile(pollutedProfile());
		expect(runtime.sources).toHaveLength(2);
		expect(runtime.buses).toHaveLength(1);
	});
});

describe('batch A runtime fixes', () => {
	it('muted Monitor switch stays off in the projection', () => {
		const saved = pollutedProfile();
		const muted: StudioProfile = {
			...saved,
			routes: saved.routes.map((route) =>
				route.id === 'route-monitor' ? {...route, muted: true} : route,
			),
		};
		const runtime = projectRuntimeProfile(muted, 5);
		expect(runtime.routes.some((route) => route.masterDestination === 'local-monitor')).toBe(false);
	});

	it('reserved bus ids are skipped like the engine', () => {
		const saved = pollutedProfile();
		const reserved: StudioProfile = {
			...saved,
			buses: [
				{...saved.buses[0]!, id: 'local-monitor', name: 'Reserved'},
				{...saved.buses[0]!, id: 'input-1', name: 'AdditionalId'},
				{...saved.buses[1]!},
			],
		};
		const runtime = projectRuntimeProfile(reserved, 5);
		expect(runtime.buses.map((bus) => bus.id)).toEqual(['bus-hidden']);
	});

	it('group-only process additional input canonicalizes; PID keeps exe name for engine validation', () => {
		const saved = pollutedProfile();
		const processProfile: StudioProfile = {
			...saved,
			sources: saved.sources.map((source) =>
				source.kind === 'mixer-input'
					? {
							...source,
							inputKind: undefined,
							inputGroup: 'process-loopback' as const,
							targetProcessId: 1234,
							targetProcessName: 'DAW.exe',
						}
					: source,
			),
		};
		const runtime = projectRuntimeProfile(processProfile, 5);
		expect(runtime.sources[1]?.inputKind).toBe('wasapi-process-loopback');
		expect(runtime.sources[1]?.inputGroup).toBe('process-loopback');
		// Exe name MUST ride with the PID: engine validation
		// (PID-reuse) refuses every spawn without it.
		expect(runtime.sources[1]?.targetProcessName).toBe('DAW.exe');
		expect(processProfile.sources[1]?.targetProcessName).toBe('DAW.exe');
	});

	it('process audio-share designation keeps exe name with PID (spawn-failure regression)', () => {
		const saved = pollutedProfile();
		const profile: StudioProfile = {
			...saved,
			settings: {
				...saved.settings,
				audioShareOutput: {
					id: 'process:1234:DAW.exe', name: 'DAW.exe', group: 'process-loopback',
					inputKind: 'wasapi-process-loopback', targetProcessId: 1234, targetProcessName: 'DAW.exe',
				} as never,
			},
		};
		const runtime = projectRuntimeProfile(profile, 5);
		expect(runtime.settings.audioShareOutput?.targetProcessId).toBe(1234);
		expect(runtime.settings.audioShareOutput?.targetProcessName).toBe('DAW.exe');
	});
});
