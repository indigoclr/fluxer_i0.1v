// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceDevicePermissionState from '@app/features/voice/engine/VoiceDevicePermissionState';
import type VoiceSettings from '@app/features/voice/state/VoiceSettings';
import NoiseSuppressionAvailability from '@app/features/voice/utils/noise_suppression/NoiseSuppressionAvailability';
import type {VoiceNoiseSuppressionBackend} from '@app/features/voice/utils/noise_suppression/NoiseSuppressionBackends';
import {resolveStereoCapture} from '@app/features/voice/utils/noise_suppression/NoiseSuppressionSelection';
import {resolveEffectiveDeviceId} from '@app/features/voice/utils/VoiceDeviceManager';

export type VoiceProcessingMode = 'voice' | 'studio' | 'custom';

export interface VoiceProcessingSettingsLike {
	voiceProcessingMode: VoiceProcessingMode;
	autoGainControl: boolean;
}

export interface ResolvedVoiceProcessing {
	mode: VoiceProcessingMode;
	// Browser-standard noise suppression is never requested; the capture
	// constraint is always false. Kept on the profile so capture options and
	// diagnostics read one resolved value.
	browserNoiseSuppression: boolean;
	autoGainControl: boolean;
	contentHint: '' | 'speech' | 'music';
	noiseSuppressionBackend: VoiceNoiseSuppressionBackend;
	stereoCapture: boolean;
}

export const DEFAULT_VOICE_PROCESSING_MODE: VoiceProcessingMode = 'voice';

function resolveBaseVoiceProcessing(settings: VoiceProcessingSettingsLike): ResolvedVoiceProcessing {
	switch (settings.voiceProcessingMode) {
		case 'studio':
			return {
				mode: 'studio',
				browserNoiseSuppression: false,
				autoGainControl: false,
				contentHint: 'music',
				noiseSuppressionBackend: 'none',
				stereoCapture: false,
			};
		case 'custom':
			return {
				mode: 'custom',
				browserNoiseSuppression: false,
				autoGainControl: settings.autoGainControl,
				contentHint: '',
				noiseSuppressionBackend: 'none',
				stereoCapture: false,
			};
		default:
			return {
				mode: 'voice',
				browserNoiseSuppression: false,
				autoGainControl: settings.autoGainControl,
				contentHint: 'speech',
				// The focused-voice profile gates background noise with the
				// in-house noise gate; it falls back to passthrough when the
				// gate cannot run.
				noiseSuppressionBackend: NoiseSuppressionAvailability.resolveEffectiveBackend('gate'),
				stereoCapture: false,
			};
	}
}

export function resolveVoiceProcessing(
	settings: VoiceProcessingSettingsLike,
	stereoPreferred: boolean,
): ResolvedVoiceProcessing {
	const profile = resolveBaseVoiceProcessing(settings);
	return {...profile, stereoCapture: resolveStereoCapture(profile, stereoPreferred)};
}

export function resolveVoiceProcessingFromStateForDeviceLabel(
	store: typeof VoiceSettings,
	label: string | null | undefined,
): ResolvedVoiceProcessing {
	return resolveVoiceProcessing(
		{
			voiceProcessingMode: store.getVoiceProcessingModeForDeviceLabel(label),
			autoGainControl: store.autoGainControl,
		},
		store.getStereoMicrophone() === true,
	);
}

export function getActiveInputDeviceLabel(store: typeof VoiceSettings): string | null {
	const {inputDevices} = VoiceDevicePermissionState.getState();
	const effectiveId = resolveEffectiveDeviceId(store.inputDeviceId, inputDevices);
	if (!effectiveId) return null;
	const device = inputDevices.find((d) => d.deviceId === effectiveId);
	return device?.label || null;
}

export function getActiveVoiceProcessingMode(store: typeof VoiceSettings): VoiceProcessingMode {
	return store.getVoiceProcessingModeForDeviceLabel(getActiveInputDeviceLabel(store));
}

export function buildRecordingAudioConstraints(store: typeof VoiceSettings): MediaTrackConstraints {
	const profile = resolveVoiceProcessingFromStateForDeviceLabel(store, getActiveInputDeviceLabel(store));
	return {
		// Built-in echo cancellation is removed; never request it.
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: profile.autoGainControl,
		...(store.inputDeviceId === 'default' ? {} : {deviceId: {ideal: store.inputDeviceId}}),
	};
}

export function applyContentHintToTrack(track: MediaStreamTrack, hint: '' | 'speech' | 'music'): void {
	try {
		(
			track as MediaStreamTrack & {
				contentHint?: string;
			}
		).contentHint = hint;
	} catch {}
}
