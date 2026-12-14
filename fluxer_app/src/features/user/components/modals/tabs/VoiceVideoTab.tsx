// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer, SettingsTabContent} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {AUDIO_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import MediaPermission from '@app/features/permissions/system/state/MediaPermission';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import inlineStyles from '@app/features/user/components/modals/tabs/TabInline.module.css';
import {VideoTab} from '@app/features/user/components/modals/tabs/UserVideoTab';
import {VoiceChannelSettingsSection, VoiceTab} from '@app/features/user/components/modals/tabs/UserVoiceTab';
import {
	IN_CALL_BEHAVIOR_DESCRIPTOR,
	VIDEO_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/section_registry/SharedDescriptors';
import VoicePrompts from '@app/features/voice/state/VoicePrompts';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {MediaDeviceRefreshType, refreshMediaDeviceLists} from '@app/features/voice/utils/MediaDeviceRefresh';
import {
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTION_DESCRIPTOR,
	VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useEffect} from 'react';

export interface AudioSettingsSectionProps {
	inputExtras?: React.ReactNode;
	processingExtras?: React.ReactNode;
	outputExtras?: React.ReactNode;
	testExtras?: React.ReactNode;
}

/** Standard audio settings; studio audio embeds at each signal-flow stage. */
export const AudioSettingsSection: React.FC<AudioSettingsSectionProps> = observer((props) => {
	const {i18n} = useLingui();
	return (
		<SettingsSection id="audio" title={i18n._(AUDIO_DESCRIPTOR)} data-flx="user.voice-video-tab.audio">
			<VoiceTab voiceSettings={VoiceSettings} {...props} data-flx="user.voice-video-tab.voice-tab" />
		</SettingsSection>
	);
});

export interface VideoSettingsSectionProps {
	sourceExtras?: React.ReactNode;
	qualityExtras?: React.ReactNode;
}

/** Standard video settings; studio video embeds at each flow stage. */
export const VideoSettingsSection: React.FC<VideoSettingsSectionProps> = observer((props) => {
	const {i18n} = useLingui();
	return (
		<SettingsSection id="video" title={i18n._(VIDEO_DESCRIPTOR)} data-flx="user.voice-video-tab.video">
			<VideoTab voiceSettings={VoiceSettings} {...props} data-flx="user.voice-video-tab.video-tab" />
		</SettingsSection>
	);
});

export const InCallSettingsSection: React.FC = observer(() => {
	const {i18n} = useLingui();
	return (
		<SettingsSection
			id="in-call-behavior"
			title={i18n._(IN_CALL_BEHAVIOR_DESCRIPTOR)}
			data-flx="user.voice-video-tab.in-call-behavior"
		>
			<Switch
				label={i18n._(VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTOR)}
				description={i18n._(VOICE_P2P_ALWAYS_AGREE_SETTING_DESCRIPTION_DESCRIPTOR)}
				value={VoicePrompts.skipP2pJoinConfirm}
				onChange={(value) => VoicePrompts.setSkipP2pJoinConfirm(value)}
				data-flx="user.voice-video-tab.in-call-behavior.switch.skip-p2p-join-confirm"
			/>
			<VoiceChannelSettingsSection
				voiceSettings={VoiceSettings}
				data-flx="user.voice-video-tab.in-call-behavior.voice-channels"
			/>
		</SettingsSection>
	);
});

export const VoiceVideoSections = observer(() => (
	<>
		<AudioSettingsSection data-flx="user.voice-video-tab.audio-section" />
		<VideoSettingsSection data-flx="user.voice-video-tab.video-section" />
		<InCallSettingsSection data-flx="user.voice-video-tab.in-call-section" />
	</>
));
const VoiceVideoTab: React.FC = observer(() => {
	return (
		<SettingsTabContainer data-flx="user.voice-video-tab.settings-tab-container">
			<SettingsTabContent data-flx="user.voice-video-tab.settings-tab-content">
				<VoiceVideoSections data-flx="user.voice-video-tab.voice-video-sections" />
			</SettingsTabContent>
		</SettingsTabContainer>
	);
});

export default VoiceVideoTab;

export const VoiceVideoInlineContent = observer(() => {
	useEffect(() => {
		if (MediaPermission.microphoneExplicitlyDenied && MediaPermission.cameraExplicitlyDenied) {
			return;
		}
		void refreshMediaDeviceLists({type: MediaDeviceRefreshType.audio});
	}, []);
	return (
		<div className={inlineStyles.container} data-flx="user.voice-video-tab.voice-video-inline-content.div">
			<VoiceVideoSections data-flx="user.voice-video-tab.voice-video-inline-content.voice-video-sections" />
		</div>
	);
});
