// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ResolvedVoiceProcessing} from '@app/features/voice/utils/VoiceProcessingProfile';

export function supportsStereoCapture(profile: ResolvedVoiceProcessing): boolean {
	if (profile.echoCancellation || profile.autoGainControl) return false;
	// No processing at all keeps both input channels; the noise gate is mono.
	return profile.noiseSuppressionBackend === 'none';
}

export function resolveStereoCapture(profile: ResolvedVoiceProcessing, stereoPreferred: boolean): boolean {
	if (!supportsStereoCapture(profile)) return false;
	if (profile.mode === 'voice') return false;
	return stereoPreferred;
}
