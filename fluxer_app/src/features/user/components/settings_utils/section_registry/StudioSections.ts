// SPDX-License-Identifier: AGPL-3.0-or-later

import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import type {SectionDefinition} from '@app/features/user/components/settings_utils/section_registry/SectionRegistryTypes';
import {msg} from '@lingui/core/macro';

// Studio settings (DAW Share / mixer / VST3 / scenes / Discord Bot) live in
// the main settings modal as the スタジオ tab (unified settings, 2026-12-14;
// the separate Electron studio window was retired). Desktop-only: the tab
// talks to the main process through the `fluxerStudio` preload bridge.
const STUDIO_DESCRIPTOR = msg({
	message: 'Studio',
	comment: 'User settings tab for studio audio: DAW share, mixer, VST3 chain, scenes and Discord Bot.',
});
const STUDIO_DESCRIPTION_DESCRIPTOR = msg({
	message: 'DAW output sharing, mixer, routing, VST3 chain, scenes, gate and Discord Bot.',
	comment: 'Settings section description. One-line summary of what the settings section controls.',
});

export const studioSections: ReadonlyArray<SectionDefinition> = [
	{
		id: 'studio',
		tabType: 'voice_video',
		label: STUDIO_DESCRIPTOR,
		description: STUDIO_DESCRIPTION_DESCRIPTOR,
		keywords: ['スタジオ', 'DAW', 'VST3', 'ミキサー', 'mixer', 'Discord Bot', 'シーン', 'scene', 'ゲート', 'gate'],
		isAdvanced: false,
		isVisible: isDesktop,
		tags: ['voice', 'desktop'],
		addedAt: '2026-12-14',
	},
];
