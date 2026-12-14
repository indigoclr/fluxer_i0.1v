// SPDX-License-Identifier: AGPL-3.0-or-later

import VoiceDevicePermissionState from '@app/features/voice/engine/VoiceDevicePermissionState';
import type VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {resolveEffectiveDeviceId} from '@app/features/voice/utils/VoiceDeviceManager';

// Custom is the only voice-processing profile. The former focused-voice
// and direct-input presets, including their engine paths, were removed;
// processing is the user-configured custom/studio chain only.
export type VoiceProcessingMode = 'custom';

export interface ResolvedVoiceProcessing {
	mode: VoiceProcessingMode;
	// Browser-standard processing is never requested; capture constraints
	// always disable echo cancellation, noise suppression and automatic
	// gain control. Kept on the profile so capture options and diagnostics
	// read one resolved value.
	browserNoiseSuppression: false;
	contentHint: '';
	stereoCapture: boolean;
}

export const DEFAULT_VOICE_PROCESSING_MODE: VoiceProcessingMode = 'custom';

export function resolveVoiceProcessing(stereoPreferred: boolean): ResolvedVoiceProcessing {
	return {
		mode: 'custom',
		browserNoiseSuppression: false,
		contentHint: '',
		stereoCapture: stereoPreferred,
	};
}

export function resolveVoiceProcessingFromState(store: typeof VoiceSettings): ResolvedVoiceProcessing {
	return resolveVoiceProcessing(store.getStereoMicrophone() === true);
}

export function getActiveInputDeviceLabel(store: typeof VoiceSettings): string | null {
	const {inputDevices} = VoiceDevicePermissionState.getState();
	const effectiveId = resolveEffectiveDeviceId(store.inputDeviceId, inputDevices);
	if (!effectiveId) return null;
	const device = inputDevices.find((d) => d.deviceId === effectiveId);
	return device?.label || null;
}

export function buildRecordingAudioConstraints(store: typeof VoiceSettings): MediaTrackConstraints {
	return {
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: false,
		...(store.inputDeviceId === 'default' ? {} : {deviceId: {ideal: store.inputDeviceId}}),
	};
}

export function applyContentHintToTrack(track: MediaStreamTrack, hint: ''): void {
	try {
		(
			track as MediaStreamTrack & {
				contentHint?: string;
			}
		).contentHint = hint;
	} catch {}
}
