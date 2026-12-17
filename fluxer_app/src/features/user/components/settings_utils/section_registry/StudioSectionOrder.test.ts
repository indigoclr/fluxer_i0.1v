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

	// Internal debug is consolidated in the 音声デバッグ popup
	// (2026-12-17 user instruction; latency alone stays in
	// settings): no diagnostics section, search entry or
	// rendered counter panel may return to settings.
	it('internal diagnostics are not a settings section', () => {
		const sections = readFileSync(new URL('./StudioSections.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const index = readFileSync(new URL('../search_index/StudioIndex.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const tab = readFileSync(
			new URL('../../modals/tabs/StudioTab.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		for (const source of [sections, index, tab]) {
			expect(source).not.toContain('studio-bridge-diagnostics');
			expect(source).not.toContain('音声ブリッジ診断');
		}
		// Latency stays user-visible in settings.
		expect(tab).toContain('formatStudioLatencyDiagnostics');
	});

	// Deleted functions leave no dead path or search terms:
	// mixer presets, Wide/Narrow and the manual call-test panel
	// must not reappear as a section, search entry or keyword,
	// and the mixer guidance must point at the embedded
	// settings mixer (same state as the call mixer).
	it('deleted functions have no section, search entry or keywords', () => {
		const sections = readFileSync(new URL('./StudioSections.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const index = readFileSync(new URL('../search_index/StudioIndex.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const tab = readFileSync(
			new URL('../../modals/tabs/StudioTab.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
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
		).replace(/\r\n/g, '\n');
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
		).replace(/\r\n/g, '\n');
		expect(tab).toContain(
			'編集・開閉は音声チェック上の実ミキサーのスロットから（通話ミキサーと同一状態）',
		);
		expect(tab).not.toContain('編集はミキサー。');
		expect(tab).not.toContain('開閉・前面化はミキサーのスロットから');
	});

	// Reach: sidebar/deep-link/search navigation must open a
	// collapsed diagnostics section (children unmount while
	// collapsed) on desktop, mobile and in search results,
	// with bounded retry instead of a single dropped frame.
	it('section navigation opens collapsed sections on every surface', () => {
		const desktop = readFileSync(
			new URL('../../../../app/components/dialogs/components/DesktopSettingsView.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		const mobile = readFileSync(
			new URL('../../../../app/components/dialogs/components/MobileSettingsView.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		const search = readFileSync(
			new URL('../../../../app/components/dialogs/components/AllSettingsRenderer.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		const scrollSpy = readFileSync(new URL('../../../hooks/useScrollSpy.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(scrollSpy).toContain('fluxer:settings-open-section');
		// Mobile/search dispatch through the shared reach owner,
		// which carries the open event, deadline and named
		// failure; every surface shows the failure, not only logs.
		expect(mobile).toContain('dispatchSettingsSectionOpen');
		expect(search).toContain('dispatchSettingsSectionOpen');
		expect(desktop).toContain('section navigation deadline expired');
		expect(mobile).toContain('section navigation deadline expired');
		expect(desktop).toContain('section-reach-failure');
		expect(mobile).toContain('section-reach-failure');
		expect(search).toContain('section-reach-failure');
		// Reach proof on every surface: a reachable (expanded,
		// visibly rendered) copy, not the first duplicate.
		expect(desktop).toContain('findReachableSettingsSectionElement');
		expect(mobile).toContain('findReachableSettingsSectionElement');
		expect(search).toContain('findReachableSettingsSectionElement');
		expect(desktop).toContain('isSettingsSectionInScrollView');
		expect(mobile).toContain('isSettingsSectionInScrollView');
		expect(search).toContain('isSettingsSectionInScrollView');
		// Mobile content receives the parent-owned intent
		// (shared gate/generation/deadline), not a fresh clock.
		expect(mobile).toContain('reachStartedAtMs={reachIntent?.startedAtMs}');
		expect(mobile).toContain('reachGate={reachOwner}');
	});

	it('has no duplicate section ids', () => {
		expect(new Set(STUDIO_SECTION_ORDER).size).toBe(STUDIO_SECTION_ORDER.length);
	});
});
