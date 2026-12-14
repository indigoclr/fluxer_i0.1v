// SPDX-License-Identifier: AGPL-3.0-or-later

// Studio tab section order = content order. Audio functions are embedded
// in the standard audio section in input-to-output signal order; video
// functions are embedded in the standard video section in
// source-to-output order. Sidebar, scroll-spy, search and deep links all
// resolve through this single order (SettingsSectionRegistry).
export const STUDIO_SECTION_ORDER = [
	// Audio: input -> processing -> mixer/routing -> output -> test.
	'audio',
	'studio-audio-share',
	'studio-shared-inputs',
	'studio-vst3',
	'studio-mixer',
	'studio-routing',
	'studio-quality',
	'studio-tracks',
	'studio-discord',
	'studio-test',
	// Video: camera/share sources -> scene -> tier -> quality/output.
	'video',
	'studio-screen-share',
	'studio-scene',
	'studio-low-spec',
	// Call behavior last.
	'in-call-behavior',
] as const;
