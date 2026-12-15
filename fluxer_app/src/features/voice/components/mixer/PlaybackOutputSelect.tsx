// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mixer-side playback output selector.
 *
 * This is the standard playback device (remote voice, Discord
 * receive, Monitor / mic-test return, PTT SE) — the same single
 * state as the standard settings output device
 * (`VoiceSettings.outputDeviceId`). There is no mixer-side copy:
 * changing it here updates the standard setting, and changing
 * the standard setting re-renders this selector (MobX), so the
 * two surfaces can never disagree. It is NOT the Master OUT
 * send destination (Master OUT is the transmitted stereo
 * signal) and NOT the audio-share designated output (the
 * separate Audio selector beside it).
 *
 * Display parity with the standard settings / voice menu is by
 * construction, not by re-implementation: the device list comes
 * from the same shaped `VoiceDeviceManager` state (default /
 * communications rows folded, labels normalized), the options
 * and labels come from the same `buildSettingsDeviceOptions`
 * (`formatVoiceAudioDeviceLabel` formatting, empty-label and
 * no-device fallback to the single Default option), the
 * effective value resolves the same way
 * (`resolveEffectiveDeviceId`, so a stored id missing from the
 * list shows the same default route the settings show), and
 * output selection is disabled with the Default option exactly
 * when the standard settings disable it
 * (`supportsVoiceOutputDeviceSelection`). A stored id missing
 * from the enumeration is never rewritten to Default: the
 * selection is preserved, playback uses the default route
 * effectively, and every surface shows the shared
 * `STALE_OUTPUT_DEVICE_NOTICE` until the device reconnects or
 * the user picks another output.
 */

import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import {supportsVoiceOutputDeviceSelection} from '@app/features/voice/engine/VoiceSharedAudioContext';
import {useMediaDevices} from '@app/features/voice/hooks/useMediaDevices';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {buildSettingsDeviceOptions} from '@app/features/voice/utils/SettingsDeviceOptions';
import {
	isStoredDeviceIdStale,
	resolveEffectiveDeviceId,
	STALE_OUTPUT_DEVICE_NOTICE,
} from '@app/features/voice/utils/VoiceDeviceManager';
import {formatVoiceAudioDeviceLabel} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {DEFAULT_3_DESCRIPTOR, SPEAKER_2_DESCRIPTOR} from '@app/features/voice/utils/VoiceSharedMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import {useMemo} from 'react';

export const PlaybackOutputSelect = observer(({className}: {className?: string}) => {
	const {i18n} = useLingui();
	const deviceState = useMediaDevices();
	const canSelectOutputDevice = supportsVoiceOutputDeviceSelection();
	// Single truth: the standard output device setting. Reading
	// it inside observer() makes standard-side changes reflect
	// here immediately; writing goes through the same command
	// the standard settings use, so playback switching
	// (VoiceOutputDeviceSync, Monitor, mic test) follows.
	const storedDeviceId = VoiceSettings.outputDeviceId;
	const effectiveDeviceId = canSelectOutputDevice
		? (resolveEffectiveDeviceId(storedDeviceId, deviceState.outputDevices) ?? 'default')
		: 'default';
	const options = useMemo(
		() =>
			buildSettingsDeviceOptions(
				canSelectOutputDevice ? deviceState : {...deviceState, outputDevices: []},
				'audiooutput',
				i18n,
			),
		// deviceState identity changes on every enumeration
		// update, matching the settings tab's option rebuild.
		[canSelectOutputDevice, deviceState, i18n, i18n.locale],
	);
	// Stale stored selection: the effective default-route row
	// carries the shared not-detected notice (same wording as
	// the standard settings / voice menu) so the fallback is
	// explicit; the stored selection itself is preserved.
	const staleSelection =
		canSelectOutputDevice && isStoredDeviceIdStale(storedDeviceId, deviceState.outputDevices);
	// Defensive parity: should the effective id ever fall
	// outside the option list, show it with the same label the
	// voice menu hint uses for that state (formatted device
	// label, or the Default descriptor when no such device is
	// detected).
	const effectiveInOptions = options.some((option) => option.value === effectiveDeviceId);
	const effectiveDevice = deviceState.outputDevices.find((device) => device.deviceId === effectiveDeviceId);
	const effectiveFallbackLabel = effectiveDevice
		? formatVoiceAudioDeviceLabel(i18n, effectiveDevice, i18n._(SPEAKER_2_DESCRIPTOR))
		: i18n._(DEFAULT_3_DESCRIPTOR);
	return (
		<select
			className={className}
			aria-label="再生アウトプット（標準出力デバイスと同期）"
			title={
				staleSelection
					? `再生アウトプット: ${STALE_OUTPUT_DEVICE_NOTICE}。再接続すれば自動で戻ります。選び直すと選択が置き換わります`
					: '再生アウトプット: 相手の声・Discord受信・モニター／マイクテスト返しの再生先。標準設定の出力デバイスと同一状態で双方向に同期します（Master OUT送信先・音声共有アウトプットとは別）'
			}
			value={effectiveDeviceId}
			disabled={!canSelectOutputDevice}
			onChange={(event) => VoiceSettingsCommands.update({outputDeviceId: event.target.value})}
			data-flx="voice.mixer.playback-output"
		>
			{!effectiveInOptions && (
				<option value={effectiveDeviceId} data-flx="voice.mixer.playback-output-option">
					{effectiveFallbackLabel}
				</option>
			)}
			{options.map((option) => (
				<option key={option.value} value={option.value} data-flx="voice.mixer.playback-output-option">
					{staleSelection && option.value === effectiveDeviceId
						? `${option.label}（${STALE_OUTPUT_DEVICE_NOTICE}）`
						: option.label}
				</option>
			))}
		</select>
	);
});
