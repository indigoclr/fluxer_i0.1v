// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	studioSuppressionChipVisible,
	studioSuppressionVerdictState,
	type StudioAudioShareProofState,
} from './StudioBridgeDiagnosticsFormat';

/**
 * 04 ruling B: 抑止中 only when proven and in force; unproven
 * suppression is the warning badge's reason, never the chip.
 * The old chip fired on the unproven branch and on any
 * non-'none' verdict word.
 */
const fresh = {suppressionAgeMs: 100, suppressionStale: false} as const;
const proven: StudioAudioShareProofState = {
	...fresh,
	suppressionVerdict: 'signal-proven',
	suppressedSourceIds: ['input-1'],
	suppressedRoutes: 1,
	suppressedEpisodePeakDb: -12,
	screenShareDirect: true,
	audioShareDirectLive: false,
	audioShareSuppressed: false,
};

describe('studioSuppressionChipVisible', () => {
	it('proven suppression in force shows', () => {
		expect(studioSuppressionChipVisible(proven)).toBe(true);
		expect(
			studioSuppressionChipVisible({
				...fresh,
				suppressionVerdict: 'structural',
				suppressedSourceIds: [],
				audioShareSuppressed: true,
				screenShareDirect: true,
			}),
		).toBe(true);
	});

	it('unproven never reads 抑止中, whatever the evidence fields say', () => {
		// Reported unproven beside a live direct track and ids:
		// exactly the old false chip.
		expect(studioSuppressionChipVisible({...proven, suppressionVerdict: 'unproven'})).toBe(false);
		// Stale proven (hung poll).
		expect(studioSuppressionChipVisible(proven, 5000)).toBe(false);
		// Contradictory tuple: proven word, measured-empty ids.
		expect(studioSuppressionChipVisible({...proven, suppressedSourceIds: []})).toBe(false);
		// Age unmeasured.
		const {suppressionAgeMs: _age, suppressionStale: _stale, ...noAge} = proven;
		expect(studioSuppressionChipVisible(noAge)).toBe(false);
		// Absent verdict beside suppression evidence.
		const {suppressionVerdict: _v, ...noVerdict} = proven;
		expect(studioSuppressionChipVisible(noVerdict)).toBe(false);
	});

	it('legacy absent evidence never reads 抑止中', () => {
		// Proven verdict word, exclusion lists unreported
		// (absent): no measured in-force evidence, no chip.
		const {suppressedSourceIds: _ids, audioShareSuppressed: _sup, ...legacy} = proven;
		expect(studioSuppressionChipVisible(legacy)).toBe(false);
		// And it judges unproven, so the warning badge carries
		// 抑止未証明 instead of silence (04 ruling B).
		expect(studioSuppressionVerdictState(legacy).unproven).toBe(true);
		expect(
			studioSuppressionChipVisible({...fresh, suppressionVerdict: 'structural'}),
		).toBe(false);
		// One measured in-force field is enough beside a
		// proven verdict; the other may stay unreported.
		expect(studioSuppressionChipVisible({...legacy, audioShareSuppressed: true})).toBe(true);
		expect(studioSuppressionChipVisible({...legacy, suppressedSourceIds: ['input-1']})).toBe(true);
		// Measured-empty / measured-false beside a proven
		// verdict stays hidden (contradiction downgrade).
		expect(
			studioSuppressionChipVisible({...legacy, suppressedSourceIds: [], audioShareSuppressed: false}),
		).toBe(false);
	});

	it('none and absent show nothing', () => {
		expect(
			studioSuppressionChipVisible({
				...fresh,
				suppressionVerdict: 'none',
				suppressedSourceIds: [],
				suppressedRoutes: 0,
				audioShareSuppressed: false,
			}),
		).toBe(false);
		expect(studioSuppressionChipVisible(null)).toBe(false);
		expect(studioSuppressionChipVisible(undefined)).toBe(false);
	});
});
