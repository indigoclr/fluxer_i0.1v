// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import NoiseSuppressionAvailability from '@app/features/voice/utils/noise_suppression/NoiseSuppressionAvailability';
import type {VoiceNoiseSuppressionBackend} from '@app/features/voice/utils/noise_suppression/NoiseSuppressionBackends';
import {
	getActiveInputDeviceLabel,
	getActiveVoiceProcessingMode,
	resolveVoiceProcessingFromStateForDeviceLabel,
} from '@app/features/voice/utils/VoiceProcessingProfile';

export function readRequestedNoiseSuppressionBackend(): VoiceNoiseSuppressionBackend {
	// Only the focused-voice profile applies processing (the noise gate);
	// studio and custom send the microphone without suppression.
	return getActiveVoiceProcessingMode(VoiceSettings) === 'voice' ? 'gate' : 'none';
}

export function readEffectiveNoiseSuppressionBackend(): VoiceNoiseSuppressionBackend {
	return (
		NoiseSuppressionAvailability.runningBackend ??
		resolveVoiceProcessingFromStateForDeviceLabel(VoiceSettings, getActiveInputDeviceLabel(VoiceSettings))
			.noiseSuppressionBackend
	);
}

export function readVoiceInputDiagnostics() {
	const profile = resolveVoiceProcessingFromStateForDeviceLabel(
		VoiceSettings,
		getActiveInputDeviceLabel(VoiceSettings),
	);
	const capture = NoiseSuppressionAvailability.captureSettings;
	return {
		// Readback of the actual capture setting; AEC is never requested.
		echoCancellation: capture?.echoCancellation === undefined ? false : Boolean(capture.echoCancellation),
		browserNoiseSuppression: capture?.noiseSuppression ?? false,
		// Automatic gain control is removed and never requested; the field
		// stays for the stats diagnostics shape, always false.
		autoGainControl: false,
		noiseSuppressionBackend: readEffectiveNoiseSuppressionBackend(),
		requestedNoiseSuppressionBackend: readRequestedNoiseSuppressionBackend(),
		processingMode: profile.mode,
		voiceInputGraphUnavailable: NoiseSuppressionAvailability.voiceInputGraphUnavailable,
	};
}
