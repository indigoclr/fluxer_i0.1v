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
			{sourceId: 'input-1', gainDb: 6, muted: false, solo: true, pan: 0, preampPercent: 398},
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

	it('projects only the fixed-track local Monitor switch', () => {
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
		const runtime = projectRuntimeProfile(withFixedMonitor, 1);
		expect(runtime.routes.map((route) => route.id)).toEqual(['route-mic-master', 'route-fixed-monitor']);
		expect(runtime.routes[1]).toMatchObject({enabled: true, gainDb: 0, muted: false});
	});
});
