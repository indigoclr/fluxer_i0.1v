// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsTabContainer, SettingsTabContent} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import inlineStyles from '@app/features/user/components/modals/tabs/TabInline.module.css';
import StudioTab from '@app/features/user/components/modals/tabs/StudioTab';
import {VoiceVideoSections} from '@app/features/user/components/modals/tabs/VoiceVideoTab';
import {observer} from 'mobx-react-lite';
import type React from 'react';

// Single studio home (2026-12-14 correction): standard Fluxer audio/video
// settings and related functions live inside the studio tab, not the other
// way round. StudioTab embeds its audio sections into the standard audio
// section in input-to-output order and its video sections into the
// standard video section in source-to-output order, sharing one profile.
// Non-desktop keeps the conventional audio/video sections only.
const StudioSettingsSections = observer(() =>
	isDesktop() ? (
		<StudioTab embedded data-flx="user.studio-settings-tab.studio-tab" />
	) : (
		<VoiceVideoSections data-flx="user.studio-settings-tab.voice-video-sections" />
	),
);

const StudioSettingsTab: React.FC = observer(() => (
	<SettingsTabContainer data-flx="user.studio-settings-tab.settings-tab-container">
		<SettingsTabContent data-flx="user.studio-settings-tab.settings-tab-content">
			<StudioSettingsSections data-flx="user.studio-settings-tab.sections" />
		</SettingsTabContent>
	</SettingsTabContainer>
));

export default StudioSettingsTab;

export const StudioInlineContent = observer(() => (
	<div className={inlineStyles.container} data-flx="user.studio-settings-tab.inline.div">
		<StudioSettingsSections data-flx="user.studio-settings-tab.inline.sections" />
	</div>
));
