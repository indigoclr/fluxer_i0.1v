// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	fixedTrackPreampPercent,
	inputVolumeSliderToPreampPercent,
	planLegacyInputVolumeMigration,
	preampPercentToInputVolumeSlider,
	withFixedTrackPreampPercent,
} from './FixedInputVolume';

describe('input volume slider <-> fixed preamp mapping', () => {
	it('silence and unity are exact, ceiling reaches the preamp max', () => {
		expect(inputVolumeSliderToPreampPercent(0)).toBe(0);
		expect(inputVolumeSliderToPreampPercent(50)).toBe(50);
		expect(inputVolumeSliderToPreampPercent(100)).toBe(100);
		expect(inputVolumeSliderToPreampPercent(200)).toBe(398);
		expect(preampPercentToInputVolumeSlider(0)).toBe(0);
		expect(preampPercentToInputVolumeSlider(100)).toBe(100);
		expect(preampPercentToInputVolumeSlider(398)).toBeCloseTo(199.64, 1);
	});
	it('round-trips across the range', () => {
		for (const slider of [0, 25, 75, 100, 125, 150, 175, 199]) {
			expect(preampPercentToInputVolumeSlider(inputVolumeSliderToPreampPercent(slider))).toBeCloseTo(slider, 5);
		}
	});
});

describe('legacy input volume migration (once, no double gain)', () => {
	it('folds a legacy slider value into a unity preamp', () => {
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 50, migrated: false, currentPreampPercent: 100}),
		).toEqual({preampPercent: 50, changed: true});
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 150, migrated: false, currentPreampPercent: 100})
				.preampPercent,
		).toBe(200);
	});
	it('preserves combined gain when the mixer preamp was also set', () => {
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 50, migrated: false, currentPreampPercent: 200}),
		).toEqual({preampPercent: 100, changed: true});
	});
	it('unity legacy and already-migrated change nothing', () => {
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 100, migrated: false, currentPreampPercent: 150}),
		).toEqual({preampPercent: 150, changed: false});
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 50, migrated: true, currentPreampPercent: 150}),
		).toEqual({preampPercent: 150, changed: false});
	});
	it('clamps to the preamp ceiling instead of stacking past it', () => {
		expect(
			planLegacyInputVolumeMigration({legacyPercent: 200, migrated: false, currentPreampPercent: 398})
				.preampPercent,
		).toBe(398);
	});
});

describe('fixed track profile access', () => {
	const profile = {
		revision: 3,
		sources: [
			{id: 'voice-mic', kind: 'voice-mic'},
			{id: 'input-1', kind: 'mixer-input'},
		],
		strips: [
			{sourceId: 'voice-mic', preampPercent: 150},
			{sourceId: 'input-1', preampPercent: 398},
		],
	};
	it('reads and writes only the fixed strip preamp', () => {
		expect(fixedTrackPreampPercent(profile)).toBe(150);
		const next = withFixedTrackPreampPercent(profile, 50);
		expect(fixedTrackPreampPercent(next)).toBe(50);
		expect(next.strips?.[1]?.preampPercent).toBe(398);
		expect(profile.strips[0]?.preampPercent).toBe(150);
	});
});
