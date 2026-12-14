// SPDX-License-Identifier: AGPL-3.0-or-later

// Pre-custom-only processing selection, preserved verbatim by migration so
// the change is reversible from the saved profile. It is never read by the
// engine or UI; custom is the only active profile.
export interface VoiceProcessingLegacyBackupV1 {
	voiceProcessingMode?: string;
	voiceProcessingModeByDeviceLabel?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Custom is the only voice-processing profile. Move any saved focused-voice
// / direct-input / per-device selection into a verbatim backup (reversible
// from the profile data) and remove the active selection keys. Custom
// settings themselves (VAD threshold/auto sensitivity, stereo microphone,
// push-to-talk keybinds) are untouched.
export function applyCustomOnlyVoiceProcessingMigration(parsed: Record<string, unknown>): boolean {
	const hasMode = Object.hasOwn(parsed, 'voiceProcessingMode');
	const hasByDevice = Object.hasOwn(parsed, 'voiceProcessingModeByDeviceLabel');
	if (!hasMode && !hasByDevice) return false;
	if (!isRecord(parsed.voiceProcessingLegacyBackupV1)) {
		const backup: VoiceProcessingLegacyBackupV1 = {};
		if (typeof parsed.voiceProcessingMode === 'string') {
			backup.voiceProcessingMode = parsed.voiceProcessingMode;
		}
		if (isRecord(parsed.voiceProcessingModeByDeviceLabel)) {
			const byDevice: Record<string, string> = {};
			for (const [label, mode] of Object.entries(parsed.voiceProcessingModeByDeviceLabel)) {
				if (typeof mode === 'string') byDevice[label] = mode;
			}
			backup.voiceProcessingModeByDeviceLabel = byDevice;
		}
		parsed.voiceProcessingLegacyBackupV1 = backup;
	}
	delete parsed.voiceProcessingMode;
	delete parsed.voiceProcessingModeByDeviceLabel;
	return true;
}
