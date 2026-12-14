// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {BRAND_PRESSED_RATIO, brandTintMix, getThemePalette} from './ColorSystemPalette';
import {ThemeTypes} from '@fluxer/constants/src/UserConstants';

// Regression: scripts/GenerateColorSystem.ts imports these during codegen.
// Removing them as "unused" broke the Windows build (run 49401573284) with a
// missing-export SyntaxError before the renderer bundle could start.
describe('color system palette codegen exports', () => {
	it('keeps the pressed-brand ratio used by the generator', () => {
		expect(BRAND_PRESSED_RATIO).toBe(90);
	});

	it('mixes brand tint for rest and hover', () => {
		const tint = getThemePalette(ThemeTypes.DARK).brandTint;
		expect(brandTintMix(tint, 'rest')).toBe(
			'color-mix(in srgb, var(--brand-primary) 36%, var(--background-secondary) 64%)',
		);
		expect(brandTintMix(tint, 'hover')).toBe(
			'color-mix(in srgb, var(--brand-primary) 48%, var(--background-secondary) 52%)',
		);
	});
});
