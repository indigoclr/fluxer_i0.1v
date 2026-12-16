// SPDX-License-Identifier: AGPL-3.0-or-later

// Studio tab section order = content order. Audio functions are embedded
// in the standard audio section in input-to-output signal order; video
// functions are embedded in the standard video section in
// source-to-output order. Sidebar, scroll-spy, search and deep links all
// resolve through this single order (SettingsSectionRegistry).
export const STUDIO_SECTION_ORDER = [
	// Audio: input -> processing -> mixer -> output.
	'audio',
	'studio-mixer-inputs',
	'studio-vst3',
	'studio-mixer',
	'studio-tracks',
	'studio-discord',
	// Video: camera/share sources -> tier -> quality/output.
	'video',
	'studio-screen-share',
	'studio-low-spec',
	// Diagnostics after the surfaces they measure.
	'studio-bridge-diagnostics',
	// Call behavior last.
	'in-call-behavior',
] as const;
