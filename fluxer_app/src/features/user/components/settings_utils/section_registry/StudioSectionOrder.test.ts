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
		// No deleted-function search terms anywhere in the
		// studio search surface; the low-spec preset is a
		// separate, maintained function and stays searchable.
		for (const source of [sections, index, tab]) {
			expect(source).not.toContain('ミキサープリセット');
			expect(source).not.toContain('Wide Meters');
			expect(source).not.toContain('メーターサイズ');
			expect(source).not.toContain('ワイド切替');
			expect(source).not.toContain('testExtras');
		}
		expect(index).toContain('低スペックプリセット');
		expect(tab).toContain('低スペックプリセットを適用');
		// Saved legacy values are preserved by the backend; the
		// renderer neither displays, wires nor rewrites them.
		for (const source of [tab]) {
			expect(source).not.toContain('mixerNarrow');
			expect(source).not.toContain('mixerWideMeters');
			expect(source).not.toContain('mixerPresets');
		}
		// The meter shortcut entry describes only the surviving
		// meter-clear gesture, not the abolished wide toggle.
		const keybind = readFileSync(
			new URL('../../../../input/state/InputKeybind.ts', import.meta.url),
			'utf8',
		);
		expect(keybind).toContain('ミキサー内: メーター消去');
		expect(keybind).not.toContain('ワイド切替');
		expect(keybind).not.toContain('Alt+クリック / Ctrl+クリック');
	});

	// Plugin loading guidance must match the real surfaces:
	// editing/opening happens from the slots of the embedded
	// settings mixer above the audio check, same state as the
	// call mixer; the loading section is scan management only.
	it('plugin guidance points at the embedded mixer slots', () => {
		const tab = readFileSync(
			new URL('../../modals/tabs/StudioTab.tsx', import.meta.url),
			'utf8',
		);
		expect(tab).toContain(
			'編集・開閉は音声チェック上の実ミキサーのスロットから（通話ミキサーと同一状態）',
		);
		expect(tab).not.toContain('編集はミキサー。');
		expect(tab).not.toContain('開閉・前面化はミキサーのスロットから');
	});

	it('has no duplicate section ids', () => {
		expect(new Set(STUDIO_SECTION_ORDER).size).toBe(STUDIO_SECTION_ORDER.length);
	});
});
