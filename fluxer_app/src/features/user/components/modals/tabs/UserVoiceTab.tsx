// SPDX-License-Identifier: AGPL-3.0-or-later

import {ConfirmModal} from '@app/features/app/components/dialogs/ConfirmModal';
import {SettingsTabSection} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {DESKTOP_DOWNLOAD_URL} from '@app/features/app/config/I18nDisplayConstants';
import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import {
	INSTANCE_WITHOUT_HTTPS_DESCRIPTOR,
	MEDIA_NEEDS_HTTPS_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {getCachedNumberFormat} from '@app/features/i18n/utils/IntlCache';
import {formatKeyCombo} from '@app/features/input/utils/KeybindUtils';
import {ComponentBus} from '@app/features/platform/utils/ComponentBus';
import Keybind from '@app/features/input/state/InputKeybind';
import {openMacPermissionsModal} from '@app/features/permissions/system/commands/MacPermissionsModalCommands';
import {macPermissionNameDescriptor} from '@app/features/permissions/system/components/useMacPermissionControl';
import MacPermissions from '@app/features/permissions/system/state/MacPermissions';
import NativePermission from '@app/features/permissions/system/state/NativePermission';
import {isInsecureBrowserContext} from '@app/features/platform/utils/SecureContext';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {parseNumericInput} from '@app/features/ui/components/form/ComboboxNumericInput';
import type {ComboboxOption} from '@app/features/ui/components/form/FormCombobox';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import {RESET_SLIDER_TO_DEFAULT_VALUE_DESCRIPTOR, Slider} from '@app/features/ui/components/Slider';
import {canResetSliderValue, SliderResetIconButton} from '@app/features/ui/components/slider/SliderResetIconButton';
import {openExternalUrl} from '@app/features/ui/utils/NativeUtils';
import {formatRoundedPercentage} from '@app/features/ui/utils/PercentageFormatting';
import {WarningAlert} from '@app/features/ui/warning_alert/WarningAlert';
import {CompactComboboxRow} from '@app/features/user/components/modals/tabs/components/CompactComboboxRow';
import {EntranceSoundSection} from '@app/features/user/components/modals/tabs/components/EntranceSoundSection';
import {MicTestSection} from '@app/features/user/components/modals/tabs/components/MicTestSection';
import {SystemShortcutsPushToTalkAlert} from '@app/features/user/components/modals/tabs/components/SystemShortcutsSection';
import {useMediaPermission} from '@app/features/user/components/modals/tabs/hooks/useMediaPermission';
import {SystemShortcutRowHint} from '@app/features/user/components/modals/tabs/keybinds_tab/SystemShortcutRowHint';
import styles from '@app/features/user/components/modals/tabs/UserVoiceTab.module.css';
import {getFormattingLocale} from '@app/features/user/utils/LocaleUtils';
import {
	ENTRANCE_SOUND_DESCRIPTOR,
	MIC_TEST_DESCRIPTOR,
	RELEASE_DELAY_DESCRIPTOR,
} from '@app/features/user/utils/UserMessageDescriptors';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import {PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT} from '@app/features/voice/engine/PushToTalkSound';
import {previewPushToTalkSound} from '@app/features/voice/engine/VoiceAudioControls';
import {supportsVoiceOutputDeviceSelection} from '@app/features/voice/engine/VoiceSharedAudioContext';
import type VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {failStandardMicExplicitChange, getStandardMicSyncState, noteStandardMicExplicitChange, onStandardMicSyncChange, verifyStandardMicSync} from '@app/features/voice/studio/MicDeviceSync';
import {useFixedTrackInputVolume} from '@app/features/voice/studio/FixedInputVolume';
import {
	isStandardInputVolumeUiVisible,
	isVoiceActivityThresholdUiVisible,
} from '@app/features/voice/studio/StudioSendPolicy';
import {buildSettingsDeviceOptions} from '@app/features/voice/utils/SettingsDeviceOptions';
import {
	isStoredDeviceIdStale,
	resolveEffectiveDeviceId,
	STALE_OUTPUT_DEVICE_NOTICE,
} from '@app/features/voice/utils/VoiceDeviceManager';
import {
	STEREO_MICROPHONE_DESCRIPTION_DESCRIPTOR,
	STEREO_MICROPHONE_DESCRIPTOR,
	VOICE_INPUT_DEVICE_DESCRIPTOR,
	VOICE_INPUT_VOLUME_DESCRIPTOR,
	VOICE_OUTPUT_DEVICE_DESCRIPTOR,
	VOICE_OUTPUT_VOLUME_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {VOICE_VOLUME_MAX_PERCENT} from '@app/features/voice/utils/VoiceVolumeUtils';
import {msg, ph} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useMemo, useState} from 'react';

const RELEASE_DELAY_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Keep transmitting briefly after release.',
	comment: 'Description for push-to-talk release delay.',
});
const PUSH_TO_TALK_SOUND_DESCRIPTOR = msg({
	message: 'Push-to-talk sound',
	comment: 'Switch label in the voice tab toggling the local push-to-talk on/off tone. Keep it concise.',
});
const PUSH_TO_TALK_SOUND_VOLUME_DESCRIPTOR = msg({
	message: 'Push-to-talk sound volume',
	comment: 'Slider label in the voice tab for the local push-to-talk tone volume. Keep it concise.',
});
const CUSTOM_DESCRIPTOR = msg({
	message: 'Custom',
	context: 'voice-processing-profile',
	comment: 'Voice input processing profile where the user configures processing manually.',
});
const CUSTOM_PROFILE_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Custom processing only. Adjust activity detection and stereo yourself.',
	comment: 'Description for the custom profile option in the voice tab.',
});
const CUSTOM_PROFILE_GATE0_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Custom processing only. Adjust push-to-talk yourself.',
	comment: 'Description for the custom profile option while activity threshold controls are not displayed.',
});
const PUSH_TO_TALK_LIMITED_DESCRIPTOR = msg({
	message: 'Push-to-talk (limited)',
	comment: 'Short label in the voice tab. Keep it concise.',
});
const DOWNLOAD_DESKTOP_APP_DESCRIPTOR = msg({
	message: 'Download desktop app',
	comment: 'Button or menu action label in the voice tab. Keep it concise.',
});
const I_UNDERSTAND_DESCRIPTOR = msg({
	message: 'I understand',
	comment: 'Short label in the voice tab. Keep it concise.',
});
const PUSH_TO_TALK_DESCRIPTOR = msg({
	message: 'Push-to-talk',
	comment: 'Switch label in the voice tab toggling push-to-talk mode. Keep it concise.',
});
const AUTO_SET_ACTIVITY_THRESHOLD_DESCRIPTOR = msg({
	message: 'Auto-set activity threshold',
	comment: 'Short label in the voice tab. Keep it concise.',
});
const ENABLE_PLATFORM_PERMISSION_DESCRIPTOR = msg({
	message: 'Enable {permissionName} permission',
	comment: 'Voice settings CTA label for opening a platform permission prompt.',
});
const PUSH_TO_TALK_BROWSER_LIMITED_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Push-to-talk only works while the browser tab is focused.',
	comment: 'Voice settings warning shown when push-to-talk is enabled in a browser.',
});
const PUSH_TO_TALK_PERMISSION_LIMITED_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Push-to-talk only works while {productName} is focused until {permissionName} is enabled.',
	comment:
		'Voice settings warning shown when macOS Input Monitoring is required for system-wide push-to-talk. {productName} is the app name and {permissionName} is the macOS permission name.',
});
const PRODUCT_NEEDS_MICROPHONE_ACCESS_DESCRIPTOR = msg({
	message: '{productName} needs microphone access to list your devices.',
	comment: 'Voice settings notice shown when microphone permission has not been granted.',
});
const PUSH_TO_TALK_RELEASE_DELAY_OPTIONS = [20, 100, 250, 500, 1000, 1500, 2000] as const;

const getNearestPushToTalkReleaseDelay = (value: number): number => {
	let nearest: number = PUSH_TO_TALK_RELEASE_DELAY_OPTIONS[0];
	let nearestDistance = Number.POSITIVE_INFINITY;
	for (const option of PUSH_TO_TALK_RELEASE_DELAY_OPTIONS) {
		const distance = Math.abs(option - value);
		if (distance < nearestDistance) {
			nearest = option;
			nearestDistance = distance;
		}
	}
	return nearest;
};

const resolvePushToTalkReleaseDelayInput = (
	inputValue: string,
	options: ReadonlyArray<ComboboxOption<number>>,
): number | undefined => {
	const normalized = inputValue.trim().toLowerCase();
	const parsedValue = parseNumericInput(normalized);
	if (parsedValue === undefined) return undefined;
	const unitMatch = normalized.match(/[0-9.]\s*([a-z]+)/);
	const unit = unitMatch?.[1] ?? 'ms';
	const valueInMs = unit.startsWith('s') ? parsedValue * 1000 : parsedValue;
	return options.reduce((nearest, option) =>
		Math.abs(option.value - valueInMs) < Math.abs(nearest.value - valueInMs) ? option : nearest,
	).value;
};
const INPUT_DESCRIPTOR = msg({
	message: 'Input',
	comment: 'Subsection title in the voice tab. Keep it concise.',
});
const OUTPUT_DESCRIPTOR = msg({
	message: 'Output',
	comment: 'Subsection title in the voice tab. Keep it concise.',
});

interface VoiceTabProps {
	voiceSettings: typeof VoiceSettings;
	/** Studio audio sections embedded at their signal-flow stage (desktop). */
	inputExtras?: React.ReactNode;
	processingExtras?: React.ReactNode;
	outputExtras?: React.ReactNode;
	mixerExtras?: React.ReactNode;
}

export const VoiceChannelSettingsSection: React.FC<{voiceSettings: typeof VoiceSettings}> = observer(
	({voiceSettings}) => (
		<SettingsTabSection title={<Trans>Voice channels</Trans>} data-flx="user.voice-tab.voice-channels-section">
			<Switch
				label={<Trans>Show connection IDs</Trans>}
				description={
					<Trans>
						Show the ID of each voice connection next to people in calls and in voice channels. With it off, each
						device shows its type.
					</Trans>
				}
				value={voiceSettings.showVoiceConnectionId}
				onChange={(value) => VoiceSettingsCommands.update({showVoiceConnectionId: value})}
				data-flx="user.voice-tab.voice-channels-section.switch.show-connection-ids"
			/>
		</SettingsTabSection>
	),
);

export const VoiceTab: React.FC<VoiceTabProps> = observer(
	({voiceSettings, inputExtras, processingExtras, outputExtras, mixerExtras}) => {
	const {i18n} = useLingui();
	const formatPercentage = useCallback(
		(value: number) => formatRoundedPercentage(getFormattingLocale(), value),
		[i18n, i18n.locale],
	);
	const {
		inputDeviceId,
		outputDeviceId,
		outputVolume,
		vadThreshold,
		vadAutoSensitivity,
	} = voiceSettings;
	const {devices, deviceState, status: permissionStatus, requestPermission} = useMediaPermission('audio');
	const isNativeDesktop = NativePermission.isDesktop;
	const isNativeMac = NativePermission.isMacOS;
	const inputMonitoringGranted = MacPermissions.statuses['input-monitoring'] === 'granted';
	const inputDevices = useMemo(() => devices.filter((d) => d.kind === 'audioinput'), [devices]);
	const outputDevices = useMemo(() => devices.filter((d) => d.kind === 'audiooutput'), [devices]);
	const transmitMode = Keybind.transmitMode;
	const isPushToTalk = transmitMode === 'voice_push_to_talk';
	// Resolved combo: custom assignment, else the default
	// (right Ctrl on Windows), else unassigned.
	const pttCombo = Keybind.getByAction('voice_push_to_talk').combo;
	const pttReleaseDelay = Keybind.pushToTalkReleaseDelay;
	const pttSoundEnabled = voiceSettings.pushToTalkSoundEnabled;
	const pttSoundVolume = voiceSettings.pushToTalkSoundVolume;
	const selectedPttReleaseDelay = getNearestPushToTalkReleaseDelay(pttReleaseDelay);
	const pttReleaseDelayOptions: ReadonlyArray<ComboboxOption<number>> = useMemo(() => {
		const formatter = getCachedNumberFormat(getFormattingLocale(), {
			style: 'unit',
			unit: 'millisecond',
			unitDisplay: 'narrow',
			maximumFractionDigits: 0,
		});
		return PUSH_TO_TALK_RELEASE_DELAY_OPTIONS.map((value) => ({value, label: formatter.format(value)}));
	}, [i18n.locale]);
	const isPttLimited = !isNativeDesktop || (isNativeMac && !inputMonitoringGranted);
	const effectiveInputDeviceId = resolveEffectiveDeviceId(inputDeviceId, inputDevices) ?? 'default';
	const canSelectOutputDevice = supportsVoiceOutputDeviceSelection();
	const effectiveOutputDeviceId = canSelectOutputDevice
		? (resolveEffectiveDeviceId(outputDeviceId, outputDevices) ?? 'default')
		: 'default';
	// Stale stored output: preserved, effective default only,
	// explicit notice (same wording as mixer / voice menu).
	const staleOutputSelection = canSelectOutputDevice && isStoredDeviceIdStale(outputDeviceId, outputDevices);
	useEffect(() => {
		if (pttReleaseDelay !== selectedPttReleaseDelay) Keybind.setPushToTalkReleaseDelay(selectedPttReleaseDelay);
	}, [pttReleaseDelay, selectedPttReleaseDelay]);
	const [micSyncBadge, setMicSyncBadge] = useState<string | null>(
		() => getStandardMicSyncState().message,
	);
	useEffect(
		() => onStandardMicSyncChange((state) => setMicSyncBadge(state.message)),
		[],
	);
	const fixedInputVolume = useFixedTrackInputVolume();
	const handleInputDeviceChange = (value: string) => {
		// Provisional guard first: the settings write can trigger
		// bridge reconciles synchronously, and verification must
		// already know this explicit selection supersedes any
		// older mixer guard / in-flight sync.
		const syncGeneration = noteStandardMicExplicitChange(value);
		try {
			VoiceSettingsCommands.update({inputDeviceId: value});
		} catch (error) {
			// The write threw after the provisional guard was
			// raised: demote it to explicit no-send with the
			// reason instead of leaving "syncing" up forever.
			failStandardMicExplicitChange(
				syncGeneration,
				`入力デバイスの変更に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。入力デバイスを選び直してください`,
			);
			return;
		}
		// Standard (browser) and studio (WASAPI) IDs are unrelated; sync
		// the studio mic by device name. Ambiguous/no-match devices are
		// never guessed: explicit badge + no-send until reselected.
		void verifyStandardMicSync().catch(() => undefined);
	};
	const inputDeviceOptions = useMemo(
		() => buildSettingsDeviceOptions(deviceState, 'audioinput', i18n),
		[deviceState, i18n.locale],
	);
	const outputDeviceOptions = useMemo(
		() =>
			buildSettingsDeviceOptions(
				canSelectOutputDevice ? deviceState : {...deviceState, outputDevices: []},
				'audiooutput',
				i18n,
			),
		[canSelectOutputDevice, deviceState, i18n.locale],
	);
	const resetSliderLabel = i18n._(RESET_SLIDER_TO_DEFAULT_VALUE_DESCRIPTOR);
	const setPushToTalkEnabled = (enabled: boolean) => {
		const mode = enabled ? 'voice_push_to_talk' : 'voice_activity';
		if (enabled && !isNativeDesktop) {
			ModalCommands.push(
				modal(() => (
					<ConfirmModal
						title={i18n._(PUSH_TO_TALK_LIMITED_DESCRIPTOR)}
						description={
							<p data-flx="user.voice-tab.set-push-to-talk-enabled.p">
								<Trans>
									In a browser, push-to-talk only works while the {ph({PRODUCT_NAME: RuntimeConfig.productName})} tab is
									focused. Install the desktop app for system-wide push-to-talk.
								</Trans>
							</p>
						}
						primaryText={i18n._(DOWNLOAD_DESKTOP_APP_DESCRIPTOR)}
						primaryVariant="primary"
						secondaryText={i18n._(I_UNDERSTAND_DESCRIPTOR)}
						onPrimary={() => {
							void openExternalUrl(DESKTOP_DOWNLOAD_URL);
						}}
						onSecondary={() => {
							Keybind.setTransmitMode(mode);
							MediaEngine.handlePushToTalkModeChange();
						}}
						data-flx="user.voice-tab.set-push-to-talk-enabled.confirm-modal"
					/>
				)),
			);
			return;
		}
		if (enabled && isNativeMac && !inputMonitoringGranted) {
			openMacPermissionsModal('input-monitoring');
		}
		Keybind.setTransmitMode(mode);
		MediaEngine.handlePushToTalkModeChange();
	};
	const handleOpenInputMonitoringModal = () => {
		openMacPermissionsModal('input-monitoring');
	};
	const showPttDetails = isPushToTalk;
	const renderPttControls = () => (
		<>
			<Switch
				label={<Trans>Push-to-talk</Trans>}
				value={isPushToTalk}
				onChange={setPushToTalkEnabled}
				ariaLabel={i18n._(PUSH_TO_TALK_DESCRIPTOR)}
				data-flx="user.voice-tab.render-ptt-controls.switch.set-push-to-talk-enabled"
			/>
			{showPttDetails && (
				<div className={styles.pttSettings} data-flx="user.voice-tab.render-ptt-controls.ptt-settings">
					<p className={styles.pttSettingDescription} data-flx="user.voice-tab.render-ptt-controls.ptt-mute-note">
						<Trans>
							While push-to-talk is on, your keybind controls your microphone, so the mute button is disabled.
						</Trans>
					</p>
					<div className={styles.pttSettingRow} data-flx="user.voice-tab.render-ptt-controls.ptt-setting-row">
						<span data-flx="user.voice-tab.ptt-keybind-display">
							<Trans>Keybind</Trans>: {pttCombo.key ? formatKeyCombo(i18n, pttCombo) : <Trans>Unassigned</Trans>}
						</span>
						<Button variant="secondary" small onClick={() => ComponentBus.dispatch('USER_SETTINGS_TAB_SELECT', {tab: 'keybinds'})} data-flx="user.voice-tab.ptt-open-keybinds">
							<Trans>Edit in Keybinds</Trans>
						</Button>
						<SystemShortcutRowHint
							action="voice_push_to_talk"
							variant="voice-tab"
							data-flx="user.voice-tab.render-ptt-controls.system-shortcut-row-hint"
						/>
					</div>
					<div className={styles.pttSettingRow} data-flx="user.voice-tab.render-ptt-controls.ptt-setting-row--2">
						<CompactComboboxRow<number>
							label={i18n._(RELEASE_DELAY_DESCRIPTOR)}
							description={i18n._(RELEASE_DELAY_DESCRIPTION_DESCRIPTOR)}
							value={selectedPttReleaseDelay}
							options={pttReleaseDelayOptions}
							onChange={(value) => Keybind.setPushToTalkReleaseDelay(value)}
							autoSelectValueFromInput={resolvePushToTalkReleaseDelayInput}
							controlWidth="small"
							dataFlx="user.voice-tab.render-ptt-controls.select.release-delay"
							data-flx="user.user-voice-tab.render-ptt-controls.compact-combobox-row.set-push-to-talk-release-delay"
						/>
					</div>
					<Switch
						label={<Trans>Push-to-talk sound</Trans>}
						description={<Trans>A short tone when push-to-talk starts and stops. Only you hear it.</Trans>}
						value={pttSoundEnabled}
						onChange={(value) => {
							VoiceSettingsCommands.update({pushToTalkSoundEnabled: value});
							if (value) previewPushToTalkSound();
						}}
						ariaLabel={i18n._(PUSH_TO_TALK_SOUND_DESCRIPTOR)}
						data-flx="user.voice-tab.render-ptt-controls.switch.push-to-talk-sound"
					/>
					{pttSoundEnabled && (
						<div className={styles.pttSettingRow} data-flx="user.voice-tab.render-ptt-controls.ptt-sound-volume-row">
							<div className={styles.sliderLabelRow} data-flx="user.voice-tab.render-ptt-controls.slider-label-row">
								<div className={styles.sliderLabel} data-flx="user.voice-tab.render-ptt-controls.slider-label">
									<Trans>Sound volume</Trans>
								</div>
								<SliderResetIconButton
									canReset={canResetSliderValue(pttSoundVolume, PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT)}
									onReset={() => {
										VoiceSettingsCommands.update({
											pushToTalkSoundVolume: PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT,
										});
										previewPushToTalkSound();
									}}
									ariaLabel={resetSliderLabel}
									dataFlx="user.voice-tab.render-ptt-controls.reset-button.push-to-talk-sound-volume"
									data-flx="user.user-voice-tab.render-ptt-controls.slider-reset-icon-button"
								/>
							</div>
							<Slider
								value={pttSoundVolume}
								defaultValue={pttSoundVolume}
								factoryDefaultValue={PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT}
								minValue={0}
								maxValue={100}
								step={1}
								markers={[0, 50, 100]}
								stickToMarkers={false}
								onMarkerRender={formatPercentage}
								onValueRender={formatPercentage}
								asValueChanges={(value) => VoiceSettingsCommands.update({pushToTalkSoundVolume: value})}
								onValueChange={(value) => {
									VoiceSettingsCommands.update({pushToTalkSoundVolume: value});
									previewPushToTalkSound();
								}}
								ariaLabel={i18n._(PUSH_TO_TALK_SOUND_VOLUME_DESCRIPTOR)}
								data-flx="user.voice-tab.render-ptt-controls.slider.push-to-talk-sound-volume"
							/>
						</div>
					)}
				</div>
			)}
			{isPushToTalk && isPttLimited && (
				<WarningAlert
					actions={
						!isNativeDesktop ? (
							<Button
								variant="primary"
								small={true}
								onClick={() => void openExternalUrl(DESKTOP_DOWNLOAD_URL)}
								data-flx="user.voice-tab.render-ptt-controls.button.download-desktop-app"
							>
								{i18n._(DOWNLOAD_DESKTOP_APP_DESCRIPTOR)}
							</Button>
						) : (
							<Button
								variant="primary"
								small={true}
								onClick={handleOpenInputMonitoringModal}
								data-flx="user.voice-tab.render-ptt-controls.button.open-input-monitoring-modal"
							>
								{i18n._(ENABLE_PLATFORM_PERMISSION_DESCRIPTOR, {
									permissionName: i18n._(macPermissionNameDescriptor('input-monitoring')),
								})}
							</Button>
						)
					}
					data-flx="user.voice-tab.render-ptt-controls.warning-alert"
				>
					{!isNativeDesktop
						? i18n._(PUSH_TO_TALK_BROWSER_LIMITED_DESCRIPTION_DESCRIPTOR)
						: i18n._(PUSH_TO_TALK_PERMISSION_LIMITED_DESCRIPTION_DESCRIPTOR, {
								productName: RuntimeConfig.productName,
								permissionName: i18n._(macPermissionNameDescriptor('input-monitoring')),
							})}
				</WarningAlert>
			)}
			{isPushToTalk && !isPttLimited && (
				<SystemShortcutsPushToTalkAlert data-flx="user.voice-tab.render-ptt-controls.system-shortcuts-ptt-alert" />
			)}
		</>
	);
	const renderStereoMicrophoneSwitch = (dataFlx: string) => (
			<Switch
				label={i18n._(STEREO_MICROPHONE_DESCRIPTOR)}
				description={i18n._(STEREO_MICROPHONE_DESCRIPTION_DESCRIPTOR)}
				value={voiceSettings.getStereoMicrophone() === true}
				onChange={(value) => VoiceSettingsCommands.update({stereoMicrophone: value})}
				ariaLabel={i18n._(STEREO_MICROPHONE_DESCRIPTOR)}
				data-flx={dataFlx}
			/>
		);
	const renderCustomProfile = () => (
		<div className={styles.profileSubSection} data-flx="user.voice-tab.render-custom-profile.profile-sub-section">
			{renderPttControls()}
			{isVoiceActivityThresholdUiVisible() && (
				<>
			<Switch
				label={<Trans>Auto-set activity threshold</Trans>}
				value={vadAutoSensitivity}
				onChange={(value) => VoiceSettingsCommands.update({vadAutoSensitivity: value})}
				ariaLabel={i18n._(AUTO_SET_ACTIVITY_THRESHOLD_DESCRIPTOR)}
				data-flx="user.voice-tab.render-custom-profile.switch.update"
			/>
			{!vadAutoSensitivity && (
				<div
					className={styles.sensitivitySliderWrapper}
					data-flx="user.voice-tab.render-custom-profile.sensitivity-slider-wrapper"
				>
					<div className={styles.sliderLabelRow} data-flx="user.voice-tab.render-custom-profile.slider-label-row">
						<div className={styles.sliderLabel} data-flx="user.voice-tab.render-custom-profile.slider-label">
							<Trans>Activity threshold</Trans>
						</div>
						<SliderResetIconButton
							canReset={canResetSliderValue(vadThreshold, 50)}
							onReset={() => VoiceSettingsCommands.update({vadThreshold: 50})}
							ariaLabel={resetSliderLabel}
							dataFlx="user.voice-tab.render-custom-profile.reset-button.vad-threshold"
							data-flx="user.user-voice-tab.render-custom-profile.slider-reset-icon-button"
						/>
					</div>
					<Slider
						value={vadThreshold}
						defaultValue={vadThreshold}
						factoryDefaultValue={50}
						minValue={0}
						maxValue={100}
						step={1}
						onValueRender={formatPercentage}
						asValueChanges={(value) => VoiceSettingsCommands.update({vadThreshold: value})}
						onValueChange={(value) => VoiceSettingsCommands.update({vadThreshold: value})}
						data-flx="user.voice-tab.render-custom-profile.slider"
					/>
				</div>
			)}
				</>
			)}
			{!isNativeDesktop &&
				renderStereoMicrophoneSwitch('user.voice-tab.render-custom-profile.switch.set-stereo-microphone')}
		</div>
	);
	const mediaBlocked = isInsecureBrowserContext();
	let deviceNotice: React.ReactNode = null;
	if (inputDevices.length === 0 && permissionStatus !== 'loading') {
		const noticeClassName = styles.deviceNotice;
		const noticeTextClassName = styles.deviceNoticeText;
		const noticeTitle = (
			<div className={styles.deviceNoticeTitle} data-flx="user.voice-tab.device-notice-title">
				{mediaBlocked ? i18n._(INSTANCE_WITHOUT_HTTPS_DESCRIPTOR) : <Trans>No microphone found</Trans>}
			</div>
		);
		const descriptionClassName = styles.deviceNoticeDescription;
		let noticeDescription: React.ReactNode;
		if (mediaBlocked) {
			noticeDescription = i18n._(MEDIA_NEEDS_HTTPS_DESCRIPTOR);
		} else if (permissionStatus === 'denied' && isNativeDesktop) {
			noticeDescription = (
				<Trans comment="Shown in voice settings on the macOS app when microphone access is denied. {ph({PRODUCT_NAME: RuntimeConfig.productName})} is the app name. Keep 'System Settings', 'Privacy & Security' and the permission name as macOS shows them in this language.">
					Allow {ph({PRODUCT_NAME: RuntimeConfig.productName})} to access your microphone in System Settings → Privacy &
					Security → Microphone.
				</Trans>
			);
		} else if (permissionStatus === 'denied') {
			noticeDescription = (
				<Trans>
					Allow {ph({PRODUCT_NAME: RuntimeConfig.productName})} to access your microphone. Check your browser's address
					bar or settings.
				</Trans>
			);
		} else if (permissionStatus === 'granted') {
			noticeDescription = <Trans>Connect a microphone and try again.</Trans>;
		} else {
			noticeDescription = i18n._(PRODUCT_NEEDS_MICROPHONE_ACCESS_DESCRIPTOR, {productName: RuntimeConfig.productName});
		}
		deviceNotice = (
			<div className={noticeClassName} data-flx="user.voice-tab.device-notice">
				<div className={noticeTextClassName} data-flx="user.voice-tab.device-notice-text">
					{noticeTitle}
					<p className={descriptionClassName} data-flx="user.voice-tab.device-notice-description">
						{noticeDescription}
					</p>
				</div>
				{permissionStatus !== 'granted' && !mediaBlocked ? (
					<Button
						variant="secondary"
						small={true}
						onClick={() => {
							void requestPermission();
						}}
						data-flx="user.voice-tab.button"
					>
						<Trans>Allow microphone</Trans>
					</Button>
				) : null}
			</div>
		);
	}
	return (
		<>
			{/* Signal flow: input -> processing -> mixer/routing -> output -> test. */}
			<SettingsTabSection title={i18n._(INPUT_DESCRIPTOR)} data-flx="user.voice-tab.input-section">
				{deviceNotice}
				<CompactComboboxRow
					label={i18n._(VOICE_INPUT_DEVICE_DESCRIPTOR)}
					value={effectiveInputDeviceId}
					options={inputDeviceOptions}
					onChange={handleInputDeviceChange}
					controlWidth="wide"
					menuMinWidth={280}
					dataFlx="user.voice-tab.select.input-device-change"
					data-flx="user.user-voice-tab.voice-tab.compact-combobox-row.input-device-change"
				/>
				{micSyncBadge && (
					<WarningAlert data-flx="user.voice-tab.mic-sync-ambiguous">{micSyncBadge}</WarningAlert>
				)}
				{fixedInputVolume.error && (
					<WarningAlert data-flx="user.voice-tab.fixed-input-volume-error">{fixedInputVolume.error}</WarningAlert>
				)}
				{isStandardInputVolumeUiVisible() && fixedInputVolume.sliderPercent != null && (
				<div data-flx="user.voice-tab.div--3">
					<div className={styles.sliderLabelRow} data-flx="user.voice-tab.slider-label-row">
						<div className={styles.sliderLabel} data-flx="user.voice-tab.slider-label">
							{i18n._(VOICE_INPUT_VOLUME_DESCRIPTOR)}
						</div>
						<SliderResetIconButton
							canReset={canResetSliderValue(fixedInputVolume.sliderPercent, 100)}
							onReset={() => fixedInputVolume.setSliderPercent(100)}
							ariaLabel={resetSliderLabel}
							dataFlx="user.voice-tab.reset-button.input-volume"
							data-flx="user.user-voice-tab.voice-tab.slider-reset-icon-button"
						/>
					</div>
					<Slider
						value={fixedInputVolume.sliderPercent}
						defaultValue={fixedInputVolume.sliderPercent}
						factoryDefaultValue={100}
						minValue={0}
						maxValue={VOICE_VOLUME_MAX_PERCENT}
						step={1}
						markers={[0, 50, 100, 150, 200]}
						stickToMarkers={false}
						onMarkerRender={formatPercentage}
						onValueRender={formatPercentage}
						onValueChange={(value) => fixedInputVolume.setSliderPercent(value)}
						data-flx="user.voice-tab.slider"
					/>
				</div>
				)}
			</SettingsTabSection>
			{inputExtras}
			<SettingsTabSection title={<Trans>Voice processing</Trans>} data-flx="user.voice-tab.voice-processing-section">
				<div className={styles.audioProcessing} data-flx="user.voice-tab.audio-processing">
					<div className={styles.audioProcessingCard} data-flx="user.voice-tab.audio-processing-card">
						<div data-flx="user.voice-tab.custom-processing">
							<div>{i18n._(CUSTOM_DESCRIPTOR)}</div>
							<p>{i18n._(isVoiceActivityThresholdUiVisible() ? CUSTOM_PROFILE_DESCRIPTION_DESCRIPTOR : CUSTOM_PROFILE_GATE0_DESCRIPTION_DESCRIPTOR)}</p>
						</div>
						{renderCustomProfile()}
					</div>
				</div>
			</SettingsTabSection>
			{processingExtras}
			<SettingsTabSection title={i18n._(OUTPUT_DESCRIPTOR)} data-flx="user.voice-tab.output-section">
				<CompactComboboxRow
					label={i18n._(VOICE_OUTPUT_DEVICE_DESCRIPTOR)}
					description={
						!canSelectOutputDevice ? (
							<Trans>Voice uses your system output device in this browser. Change it in your system settings.</Trans>
						) : staleOutputSelection ? (
							`${STALE_OUTPUT_DEVICE_NOTICE}。再接続すれば自動で戻ります。`
						) : null
					}
					value={effectiveOutputDeviceId}
					options={outputDeviceOptions}
					disabled={!canSelectOutputDevice}
					onChange={(value) => VoiceSettingsCommands.update({outputDeviceId: value})}
					controlWidth="wide"
					menuMinWidth={280}
					dataFlx="user.voice-tab.select.update"
					data-flx="user.user-voice-tab.voice-tab.compact-combobox-row.update"
				/>
				<div data-flx="user.voice-tab.div--4">
					<div className={styles.sliderLabelRow} data-flx="user.voice-tab.slider-label-row--2">
						<div className={styles.sliderLabel} data-flx="user.voice-tab.slider-label--2">
							{i18n._(VOICE_OUTPUT_VOLUME_DESCRIPTOR)}
						</div>
						<SliderResetIconButton
							canReset={canResetSliderValue(outputVolume, 100)}
							onReset={() => VoiceSettingsCommands.update({outputVolume: 100})}
							ariaLabel={resetSliderLabel}
							dataFlx="user.voice-tab.reset-button.output-volume"
							data-flx="user.user-voice-tab.voice-tab.slider-reset-icon-button--2"
						/>
					</div>
					<Slider
						value={outputVolume}
						defaultValue={outputVolume}
						factoryDefaultValue={100}
						minValue={0}
						maxValue={VOICE_VOLUME_MAX_PERCENT}
						step={1}
						markers={[0, 50, 100, 150, 200]}
						stickToMarkers={false}
						onMarkerRender={formatPercentage}
						onValueRender={formatPercentage}
						onValueChange={(value) => VoiceSettingsCommands.update({outputVolume: value})}
						data-flx="user.voice-tab.slider--2"
					/>
				</div>
			</SettingsTabSection>
			<SettingsTabSection
				title={i18n._(ENTRANCE_SOUND_DESCRIPTOR)}
				data-flx="user.voice-tab.entrance-sound-section-wrapper"
			>
				<EntranceSoundSection data-flx="user.voice-tab.entrance-sound-section" />
			</SettingsTabSection>
			{outputExtras}
			{mixerExtras}
			<SettingsTabSection title={i18n._(MIC_TEST_DESCRIPTOR)} data-flx="user.voice-tab.mic-test-section-wrapper">
				<MicTestSection
					settings={{
						inputDeviceId: effectiveInputDeviceId,
						outputDeviceId: effectiveOutputDeviceId,
						inputVolume: 100,
						outputVolume,
						stereoMicrophone: voiceSettings.getStereoMicrophone() === true,
					}}
					data-flx="user.voice-tab.mic-test-section"
				/>
			</SettingsTabSection>
		</>
	);
	},
);
