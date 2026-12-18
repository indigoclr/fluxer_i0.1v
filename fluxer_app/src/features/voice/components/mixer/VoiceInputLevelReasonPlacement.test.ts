// SPDX-License-Identifier: AGPL-3.0-or-later
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('input-level reason placement (2026-12-18)', () => {
	it('is not in the call control bar, where it shifted buttons', () => {
		const bar = read('../VoiceControlBar.tsx');
		expect(bar).not.toContain('VoiceInputLevelReasonChip');
		expect(bar).not.toContain('input-level-reason-chip');
		// .95 regression (45f25654): silence-named faces on
		// the bar. Silence reasons face as ！無送信 only;
		// the silence display is the mixer slot below.
		expect(bar).not.toContain("'！Master無音'");
		expect(bar).not.toContain("'！出力段無音'");
		expect(bar).toContain('isSilenceSendReason(studioSendState.reason)');
		expect(bar).toContain("'！無送信'");
	});
	it('mixer slot suppression is blanket under no-send, not same-cause only', () => {
		const panel = read('./StudioMixerPanel.tsx');
		expect(panel).toContain('isVoiceInputLevelReasonSlotSuppressed({');
		// The narrowed same-cause pair logic must not return.
		expect(panel).not.toContain("sendReason === 'master-content-silent'");
	});
	it('lives in a fixed in-flow footer slot on the mixer right side, never over strips', () => {
		const panel = read('./StudioMixerPanel.tsx');
		expect(panel).toContain('VoiceInputLevelReasonSlot');
		expect(panel).toContain("visibility: 'hidden'");
		// Footer row after the strip bank body: the right side
		// carries the right-pinned Master strip, so an absolute
		// bottom-right frame overlapped it and its neighbour.
		const bodyAt = panel.indexOf('data-flx="voice.mixer.body"');
		const slotAt = panel.lastIndexOf('<VoiceInputLevelReasonSlot />');
		expect(bodyAt).toBeGreaterThan(-1);
		expect(slotAt).toBeGreaterThan(bodyAt);
		const css = read('./StudioMixerPanel.module.css');
		const slot = css.slice(css.indexOf('.inputReasonSlot'), css.indexOf('.inputReasonChip'));
		expect(slot).not.toContain('position: absolute');
		expect(slot).not.toContain('bottom:');
		expect(slot).toContain('flex: none');
		// Geometry (label width, 80px floor, overlap) is proven by
		// rendered measurement, not CSS strings: see
		// fluxer_desktop/docs/ACTIVE-SURFACE-AUDIT-2026-12-18.md.
		expect(slot).toContain('justify-content: flex-end');
		expect(slot).toContain('padding-inline-end: 0.75rem');
	});
});
