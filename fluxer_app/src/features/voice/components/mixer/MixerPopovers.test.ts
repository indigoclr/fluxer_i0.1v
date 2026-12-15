// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {
	CLOSED_MIXER_POPOVERS,
	mixerWarningsShouldReset,
	newlyOpenedMixerPopover,
} from './MixerPopovers';

describe('mixer popover coordination', () => {
	it('detects a selector opening while the warning detail is open', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, warnings: true};
		const next = {...previous, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('insertPicker');
	});

	it('detects the warning detail opening over a selector', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, sendMenu: true};
		const next = {...previous, warnings: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('warnings');
	});

	it('pure closes never trigger coordination (Esc/backdrop/selection)', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, warnings: true, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, CLOSED_MIXER_POPOVERS)).toBeNull();
		expect(newlyOpenedMixerPopover(previous, previous)).toBeNull();
	});

	it('menu-to-picker handoff counts as the picker opening', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, insertMenu: true};
		const next = {...CLOSED_MIXER_POPOVERS, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('insertPicker');
	});

	// Wiring regression: the helpers only help if every popover
	// surface actually coordinates. The panel warning detail
	// used to sit outside the coordination (no close on selector
	// open, no reset when its list emptied), so it could
	// resurrect over an open selector exactly like the strip
	// warning detail did before.
	it('strip and panel warning details both coordinate and reset', () => {
		const strip = readFileSync(new URL('./ChannelStrip.tsx', import.meta.url), 'utf8');
		const panel = readFileSync(new URL('./StudioMixerPanel.tsx', import.meta.url), 'utf8');
		for (const source of [strip, panel]) {
			expect(source).toContain('MIXER_POPOVER_OPEN_EVENT');
			expect(source).toContain('addEventListener(MIXER_POPOVER_OPEN_EVENT');
			expect(source).toContain('mixerWarningsShouldReset(warningsOpen,');
		}
		expect(panel).toContain("kind: 'warnings'");
		expect(strip).toContain('newlyOpenedMixerPopover(');
		expect(strip).toContain('closeMixerPopovers(opened)');
	});

	it('warning detail resets when its list empties so it cannot resurrect', () => {
		expect(mixerWarningsShouldReset(true, 0)).toBe(true);
		expect(mixerWarningsShouldReset(true, 2)).toBe(false);
		expect(mixerWarningsShouldReset(false, 0)).toBe(false);
	});
});
