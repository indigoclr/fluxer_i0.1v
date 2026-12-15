// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {STUDIO_SECTION_ORDER} from '@app/features/user/components/settings_utils/section_registry/StudioSectionOrder';
import {describe, expect, it} from 'vitest';

describe('studio settings section order', () => {
	it('embeds audio input-to-output, then video source-to-output', () => {
		expect([...STUDIO_SECTION_ORDER]).toEqual([
			'audio',
			'studio-mixer-inputs',
			'studio-vst3',
			'studio-mixer',
			'studio-tracks',
			'studio-discord',
			'video',
			'studio-screen-share',
			'studio-low-spec',
			'in-call-behavior',
		]);
	});

	// Deleted functions leave no dead path or search terms:
	// mixer presets, Wide/Narrow and the manual call-test panel
	// must not reappear as a section, search entry or keyword,
	// and the mixer guidance must point at the embedded
	// settings mixer (same state as the call mixer).
	it('deleted functions have no section, search entry or keywords', () => {
		const sections = readFileSync(new URL('./StudioSections.ts', import.meta.url), 'utf8');
		const index = readFileSync(new URL('../search_index/StudioIndex.ts', import.meta.url), 'utf8');
		const tab = readFileSync(
			new URL('../../modals/tabs/StudioTab.tsx', import.meta.url),
			'utf8',
		);
		for (const source of [sections, index, tab]) {
			expect(source).not.toContain('studio-test');
			expect(source).not.toContain('通話テスト');
		}
		for (const source of [sections, index]) {
			expect(source).not.toContain("'Narrow'");
			expect(source).not.toContain("'Wide'");
			expect(source).not.toContain('プリセット保存');
			expect(source).not.toContain('編集はミキサー側');
		}
		expect(sections).toContain('音声チェック上のミキサーで直接編集');
		expect(index).toContain('音声チェック上のミキサーで直接編集');
	});

	it('has no duplicate section ids', () => {
		expect(new Set(STUDIO_SECTION_ORDER).size).toBe(STUDIO_SECTION_ORDER.length);
	});
});
