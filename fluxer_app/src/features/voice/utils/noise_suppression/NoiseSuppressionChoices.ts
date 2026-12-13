// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {supportsStereoCapture} from '@app/features/voice/utils/noise_suppression/NoiseSuppressionSelection';
import {resolveVoiceProcessingFromStateForDeviceLabel} from '@app/features/voice/utils/VoiceProcessingProfile';

export function isStereoMicrophoneChoiceAvailable(deviceLabel: string | null): boolean {
	return supportsStereoCapture(resolveVoiceProcessingFromStateForDeviceLabel(VoiceSettings, deviceLabel));
}

export function isStereoMicrophoneEnabled(): boolean {
	return VoiceSettings.getStereoMicrophone() === true;
}
