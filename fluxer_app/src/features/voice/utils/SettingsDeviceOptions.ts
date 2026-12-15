// SPDX-License-Identifier: AGPL-3.0-or-later

import {CAMERA_DESCRIPTOR as CAMERA_DEVICE_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import type {ComboboxOption} from '@app/features/ui/components/form/FormCombobox';
import {buildDeviceOptions, type DeviceOptionKind} from '@app/features/voice/utils/DeviceOptionModel';
import type {VoiceDeviceState} from '@app/features/voice/utils/VoiceDeviceManager';
import {formatVoiceAudioDeviceLabel} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {
	DEFAULT_3_DESCRIPTOR as DEFAULT_DEVICE_DESCRIPTOR,
	MICROPHONE_DESCRIPTOR as MICROPHONE_DEVICE_DESCRIPTOR,
	SPEAKER_2_DESCRIPTOR as SPEAKER_DEVICE_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceSharedMessageDescriptors';
import type {I18n} from '@lingui/core';

export type SettingsDeviceKind = DeviceOptionKind;

/**
 * Localized wrapper over the pure DeviceOptionModel shaping:
 * the standard settings, the voice menu and the mixer
 * playback-output selector all build their options here, so
 * rows, order and empty-label fallback cannot drift apart.
 */
export function buildSettingsDeviceOptions(
	deviceState: VoiceDeviceState,
	kind: SettingsDeviceKind,
	i18n: I18n,
): Array<ComboboxOption> {
	return buildDeviceOptions(deviceState, kind, {
		defaultLabel: i18n._(DEFAULT_DEVICE_DESCRIPTOR),
		cameraLabel: i18n._(CAMERA_DEVICE_DESCRIPTOR),
		microphoneLabel: i18n._(MICROPHONE_DEVICE_DESCRIPTOR),
		speakerLabel: i18n._(SPEAKER_DEVICE_DESCRIPTOR),
		formatAudioLabel: (device, fallbackLabel) => formatVoiceAudioDeviceLabel(i18n, device, fallbackLabel),
	});
}
