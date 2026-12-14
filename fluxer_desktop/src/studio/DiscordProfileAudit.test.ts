// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {migrateStudioProfile, sanitizePluginEditorPositions} from './ProfileStore';
import {defaultStudioProfile} from './Types';

describe('Discord/profile migration audit hardening', () => {
	it('preserves finite editor positions exactly, drops impossible ones', () => {
		expect(
			sanitizePluginEditorPositions({
				'slot-1': {x: -120, y: 340},
				'slot-2': {x: '10', y: 20},
				'slot-3': {x: Number.NaN, y: 0},
				__proto__: {x: 1, y: 2},
				'slot-4': {x: 1e9, y: 0},
			}),
		).toEqual({'slot-1': {x: -120, y: 340}});
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			settings: {...base.settings, pluginEditorPositions: {'slot-1': {x: -120, y: 340}}},
		});
		expect(migrated.settings.pluginEditorPositions).toEqual({'slot-1': {x: -120, y: 340}});
	});

	it('closes the discord config set and validates ids/secret name', () => {
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			discord: {
				applicationId: '123456789012345678',
				guildId: 'not-a-snowflake',
				voiceChannelId: 42,
				tokenSecretName: '__proto__',
				gainDb: 'loud',
				notificationsEnabled: 'yes',
				token: 'must-not-survive',
				bridgeMappings: [{from: 'a'}],
				autoLoginEnabled: false,
				unknownField: 'x',
			},
		});
		expect(migrated.discord).toEqual({
			applicationId: '123456789012345678',
			guildId: null,
			voiceChannelId: null,
			tokenSecretName: 'discord-bot-token',
			gainDb: 0,
			// Invalid primary falls back to the legacy autoLogin value once.
			notificationsEnabled: false,
		});
	});

	it('sanitizes core settings, sources, slots and presets without dropping valid data', () => {
		const base = defaultStudioProfile();
		const migrated = migrateStudioProfile({
			...base,
			sources: [
				{
					id: 'input-1', kind: 'bogus', name: 7, enabled: 'yes', deviceId: 9,
					channelPairStart: 999, mono: 'yes', latencyCompensationMs: 'x',
					inputKind: 'bogus', inputGroup: 'bogus', targetProcessId: -3,
					targetProcessName: 5, trackName: '', trackEnabled: true,
				},
			],
			voiceFx: {
				bypassed: false,
				vst3Slots: [
					{
						id: 'slot-1', classId: 'ABC', name: 'Plug', path: 'C:/Plug.vst3',
						enabled: true, bypassed: false, stateBase64: 123,
						builtinKind: null, builtinParams: {thresholdDb: -1},
					},
				],
			},
			settings: {
				...base.settings,
				masterGainDb: 'loud',
				masterMuted: 'yes',
				qualityTier: 'bogus',
				mixerPeakHold: 'bogus',
				mixerPresets: [
					{name: 'keep', stripsJson: '[]'},
					{name: 'drop', stripsJson: 42},
					'junk',
				],
			},
			vst3Blacklist: ['ABC|plug.vst3', 'ABC|plug.vst3', ''],
			vst3CrashStrikes: {'ABC|plug.vst3': 2.9, bad: -1},
		});
		expect(migrated.sources[0]).toMatchObject({
			kind: 'mixer-input', name: 'input-1', enabled: true, deviceId: null,
			channelPairStart: 62, mono: false, latencyCompensationMs: 0,
			targetProcessId: null, targetProcessName: null,
		});
		expect(migrated.voiceFx.vst3Slots[0]?.stateBase64).toBeNull();
		expect(migrated.voiceFx.vst3Slots[0]).not.toHaveProperty('builtinParams');
		expect(migrated.settings.masterGainDb).toBe(0);
		expect(migrated.settings.masterMuted).toBe(false);
		expect(migrated.settings.qualityTier).toBe('auto');
		expect(migrated.settings.mixerPeakHold).toBe('3s');
		expect(migrated.settings.mixerPresets).toEqual([{name: 'keep', stripsJson: '[]'}]);
		expect(migrated.vst3Blacklist).toEqual(['ABC|plug.vst3']);
		expect(migrated.vst3CrashStrikes).toEqual({'ABC|plug.vst3': 2});
		// Migration stays idempotent after hardening.
		expect(migrateStudioProfile(migrated)).toEqual(migrated);
	});
});
