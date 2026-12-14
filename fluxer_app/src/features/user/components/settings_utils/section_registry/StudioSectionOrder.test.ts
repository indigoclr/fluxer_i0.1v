// SPDX-License-Identifier: AGPL-3.0-or-later

import {STUDIO_SECTION_ORDER} from '@app/features/user/components/settings_utils/section_registry/StudioSectionOrder';
import {describe, expect, it} from 'vitest';

describe('studio settings section order', () => {
	it('embeds audio input-to-output, then video source-to-output', () => {
		expect([...STUDIO_SECTION_ORDER]).toEqual([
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
			'video',
			'studio-screen-share',
			'studio-scene',
			'studio-low-spec',
			'in-call-behavior',
		]);
	});

	it('has no duplicate section ids', () => {
		expect(new Set(STUDIO_SECTION_ORDER).size).toBe(STUDIO_SECTION_ORDER.length);
	});
});
