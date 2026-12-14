// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer, SettingsTabContent} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import inlineStyles from '@app/features/user/components/modals/tabs/TabInline.module.css';
import StudioTab from '@app/features/user/components/modals/tabs/StudioTab';
import {VoiceVideoSections} from '@app/features/user/components/modals/tabs/VoiceVideoTab';
import {observer} from 'mobx-react-lite';
import type React from 'react';

// Single studio home (2026-12-14 correction): standard Fluxer audio/video
// settings and related functions (devices, mic test with final-output
// monitor, camera, screen-share quality, in-call behavior) live inside the
// studio tab, not the other way round. Conflicts keep the more stable side:
// standard settings own device/volume, sample rate follows the device.
// Fluxer design system throughout; only the mixer console is Pro Tools.
const StudioSettingsSections = observer(() => (
	<>
		<VoiceVideoSections data-flx="user.studio-settings-tab.voice-video-sections" />
		{isDesktop() && (
			<SettingsSection id="studio" title="スタジオ" data-flx="user.studio-settings-tab.studio">
				<StudioTab embedded data-flx="user.studio-settings-tab.studio-tab" />
			</SettingsSection>
		)}
	</>
));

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
