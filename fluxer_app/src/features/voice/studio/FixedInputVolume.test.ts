// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {
	fixedTrackPreampPercent,
	FixedPreampSaveOwner,
	inputVolumeSliderToPreampPercent,
	parsePendingInputVolumeMigration,
	planLegacyInputVolumeMigration,
	preampPercentToInputVolumeSlider,
	profileInputVolumeMigrated,
	resolveLegacyInputVolumeMigration,
	withFixedTrackMigration,
	withFixedTrackPreampPercent,
} from './FixedInputVolumeCore';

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

describe('legacy migration crash safety (profile marker + pending record)', () => {
	const pending = {legacyPercent: 50, basePreampPercent: 200, targetPreampPercent: 100};
	it('first run folds once and writes ahead the pending record', () => {
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: false,
				profileMigrated: false,
				pending: null,
				currentPreampPercent: 200,
			}),
		).toEqual({preampPercent: 100, needsProfileSave: true, pending, alreadyMigrated: false});
	});
	it('crash after profile save, before neutralization: no double fold', () => {
		// Profile marker landed with the fold.
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: false,
				profileMigrated: true,
				pending,
				currentPreampPercent: 100,
			}),
		).toEqual({preampPercent: 100, needsProfileSave: false, pending: null, alreadyMigrated: true});
		// Even if the marker did not survive, the pending
		// target already reached proves the fold.
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: false,
				profileMigrated: false,
				pending,
				currentPreampPercent: 100,
			}).needsProfileSave,
		).toBe(false);
	});
	it('crash before profile save: retry applies the absolute target, not a re-fold', () => {
		const retry = resolveLegacyInputVolumeMigration({
			legacyPercent: 50,
			voiceSettingsMigrated: false,
			profileMigrated: false,
			pending,
			currentPreampPercent: 200,
		});
		expect(retry).toEqual({
			preampPercent: 100,
			needsProfileSave: true,
			pending,
			alreadyMigrated: false,
		});
		// Re-running after that save lands is a no-op.
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: false,
				profileMigrated: true,
				pending,
				currentPreampPercent: retry.preampPercent,
			}).preampPercent,
		).toBe(100);
	});
	it('preamp changed by the user after an interrupted run is never re-folded', () => {
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: false,
				profileMigrated: false,
				pending,
				currentPreampPercent: 150,
			}),
		).toEqual({preampPercent: 150, needsProfileSave: false, pending: null, alreadyMigrated: true});
	});
	it('VoiceSettings flag alone finalizes without touching the preamp', () => {
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 50,
				voiceSettingsMigrated: true,
				profileMigrated: false,
				pending,
				currentPreampPercent: 100,
			}).needsProfileSave,
		).toBe(false);
	});
	it('unity legacy needs no save and no pending record', () => {
		expect(
			resolveLegacyInputVolumeMigration({
				legacyPercent: 100,
				voiceSettingsMigrated: false,
				profileMigrated: false,
				pending: null,
				currentPreampPercent: 150,
			}),
		).toEqual({preampPercent: 150, needsProfileSave: false, pending: null, alreadyMigrated: false});
	});
	it('pending record parses strictly and clamps', () => {
		expect(parsePendingInputVolumeMigration(JSON.stringify(pending))).toEqual(pending);
		expect(parsePendingInputVolumeMigration(null)).toBeNull();
		expect(parsePendingInputVolumeMigration('not json')).toBeNull();
		expect(parsePendingInputVolumeMigration('{"legacyPercent":50}')).toBeNull();
		expect(
			parsePendingInputVolumeMigration(
				'{"legacyPercent":999,"basePreampPercent":999,"targetPreampPercent":-5}',
			),
		).toEqual({legacyPercent: 200, basePreampPercent: 398, targetPreampPercent: 0});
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
	it('migration save carries preamp and profile marker together', () => {
		const withSettings = {...profile, settings: {mixerNarrow: true}};
		expect(profileInputVolumeMigrated(withSettings)).toBe(false);
		const next = withFixedTrackMigration(withSettings, 75);
		expect(fixedTrackPreampPercent(next)).toBe(75);
		expect(profileInputVolumeMigrated(next)).toBe(true);
		// Other settings and hidden strips are preserved.
		expect(next.settings?.mixerNarrow).toBe(true);
		expect(next.strips?.[1]?.preampPercent).toBe(398);
		expect(profileInputVolumeMigrated(null)).toBe(false);
	});
});

describe('batch A: fixed strip materialization', () => {
	it('no source/no strip: value and marker land on a materialized strip', () => {
		const next = withFixedTrackMigration({sources: [], strips: [], settings: {}}, 50);
		expect(next.sources?.[0]).toMatchObject({id: 'voice-mic', kind: 'voice-mic'});
		expect(next.strips?.[0]).toMatchObject({sourceId: 'voice-mic', preampPercent: 50});
		expect(profileInputVolumeMigrated(next)).toBe(true);
		expect(fixedTrackPreampPercent(next)).toBe(50);
	});

	it('missing arrays and source-without-strip materialize', () => {
		const bare = withFixedTrackPreampPercent({}, 150);
		expect(bare.strips?.[0]).toMatchObject({sourceId: 'voice-mic', preampPercent: 150});
		const sourceOnly = withFixedTrackPreampPercent(
			{sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: 'mic-1'}], strips: []},
			75,
		);
		expect(sourceOnly.sources).toHaveLength(1);
		expect(sourceOnly.strips?.[0]).toMatchObject({sourceId: 'voice-mic', preampPercent: 75});
	});
});


describe('FixedPreampSaveOwner (pending terminal exactly once)', () => {
	it('dispose inside the debounce makes one terminal attempt with the latest value', async () => {
		vi.useFakeTimers();
		try {
			const save = vi.fn(async () => true);
			const owner = new FixedPreampSaveOwner({save, delayMs: 80});
			owner.schedule(50);
			owner.schedule(75);
			await owner.dispose();
			await owner.dispose();
			expect(save).toHaveBeenCalledTimes(1);
			expect(save).toHaveBeenCalledWith(75, true);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(save).toHaveBeenCalledTimes(1);
			expect(owner.counters()).toMatchObject({
				scheduled: 2,
				attempts: 1,
				successes: 1,
				failures: 0,
				pending: false,
				inFlight: false,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('a failed save retains the value, retries finite times, and dispose still tries once', async () => {
		vi.useFakeTimers();
		try {
			const save = vi.fn(async () => false);
			const owner = new FixedPreampSaveOwner({
				save,
				delayMs: 80,
				maxAttempts: 2,
				retryDelayMs: () => 1_000,
			});
			owner.schedule(50);
			await vi.advanceTimersByTimeAsync(80);
			expect(save).toHaveBeenCalledTimes(1);
			expect(owner.counters().pending).toBe(true);
			// A newer change coalesces into the armed retry and
			// does not shorten the backoff.
			owner.schedule(60);
			await vi.advanceTimersByTimeAsync(80);
			expect(save).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(920);
			expect(save).toHaveBeenCalledTimes(2);
			expect(save).toHaveBeenLastCalledWith(60, false);
			expect(owner.counters()).toMatchObject({attempts: 2, successes: 0, failures: 2, exhausted: true});
			// Exhausted: no further timer attempts, but the
			// retained value still gets its terminal attempt.
			await vi.advanceTimersByTimeAsync(10_000);
			expect(save).toHaveBeenCalledTimes(2);
			await owner.dispose();
			expect(save).toHaveBeenCalledTimes(3);
			expect(save).toHaveBeenLastCalledWith(60, true);
			await owner.dispose();
			expect(save).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it('saves are serialized: a value arriving in flight is saved after, in order', async () => {
		vi.useFakeTimers();
		try {
			const gates: Array<(ok: boolean) => void> = [];
			const save = vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						gates.push(resolve);
					}),
			);
			const owner = new FixedPreampSaveOwner({save, delayMs: 80});
			owner.schedule(50);
			await vi.advanceTimersByTimeAsync(80);
			expect(save).toHaveBeenCalledTimes(1);
			owner.schedule(75);
			await vi.advanceTimersByTimeAsync(80);
			// Debounce fired into the chained flush; the second
			// save must not start until the first settles.
			expect(save).toHaveBeenCalledTimes(1);
			gates[0](true);
			await vi.advanceTimersByTimeAsync(0);
			expect(save).toHaveBeenCalledTimes(2);
			expect(save).toHaveBeenLastCalledWith(75, false);
			gates[1](true);
			await vi.advanceTimersByTimeAsync(0);
			expect(owner.counters()).toMatchObject({attempts: 2, successes: 2, failures: 0, pending: false});
		} finally {
			vi.useRealTimers();
		}
	});
});
