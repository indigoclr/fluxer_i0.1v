// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {applyCustomOnlyVoiceProcessingMigration} from './VoiceProcessingMigration';

describe('custom-only voice processing migration', () => {
	it('moves legacy selections to a verbatim backup and keeps custom settings', () => {
		const parsed: Record<string, unknown> = {
			voiceProcessingMode: 'voice',
			voiceProcessingModeByDeviceLabel: {Mic: 'studio', Headset: 'custom'},
			vadThreshold: 42,
			vadAutoSensitivity: false,
			stereoMicrophonePrefV1: true,
		};
		expect(applyCustomOnlyVoiceProcessingMigration(parsed)).toBe(true);
		expect(parsed.voiceProcessingMode).toBeUndefined();
		expect(parsed.voiceProcessingModeByDeviceLabel).toBeUndefined();
		expect(parsed.voiceProcessingLegacyBackupV1).toEqual({
			voiceProcessingMode: 'voice',
			voiceProcessingModeByDeviceLabel: {Mic: 'studio', Headset: 'custom'},
		});
		expect(parsed.vadThreshold).toBe(42);
		expect(parsed.vadAutoSensitivity).toBe(false);
		expect(parsed.stereoMicrophonePrefV1).toBe(true);
	});

	it('is a no-op without legacy keys and never overwrites an existing backup', () => {
		const clean: Record<string, unknown> = {voiceProcessingLegacyBackupV1: {voiceProcessingMode: 'studio'}};
		expect(applyCustomOnlyVoiceProcessingMigration(clean)).toBe(false);
		const parsed: Record<string, unknown> = {
			voiceProcessingMode: 'custom',
			voiceProcessingLegacyBackupV1: {voiceProcessingMode: 'voice'},
		};
		expect(applyCustomOnlyVoiceProcessingMigration(parsed)).toBe(true);
		expect(parsed.voiceProcessingLegacyBackupV1).toEqual({voiceProcessingMode: 'voice'});
	});
});
