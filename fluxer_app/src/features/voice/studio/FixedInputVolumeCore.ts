// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure fixed-track input-volume logic (Gate 1): slider <->
 * preamp mapping, the crash-safe legacy migration plan, and
 * fixed-strip profile access. No React, VoiceSettings, bridge
 * or DOM imports: this module is the unit-testable core, and
 * `FixedInputVolume.ts` (the effectful entrance: migration
 * runner + hook) re-exports it so existing callers keep one
 * import path. Keeping the pure logic importable without the
 * whole voice-settings/boot graph is what lets its tests run
 * in the node test environment at all.
 */

export const FIXED_PREAMP_MIN_PERCENT = 0;
export const FIXED_PREAMP_MAX_PERCENT = 398;
export const INPUT_VOLUME_SLIDER_MAX_PERCENT = 200;

export function clampFixedPreampPercent(value: number): number {
	if (!Number.isFinite(value)) return 100;
	return Math.min(FIXED_PREAMP_MAX_PERCENT, Math.max(FIXED_PREAMP_MIN_PERCENT, value));
}

export function inputVolumeSliderToPreampPercent(sliderPercent: number): number {
	const slider = Math.min(INPUT_VOLUME_SLIDER_MAX_PERCENT, Math.max(0, sliderPercent));
	if (slider <= 100) return slider;
	return clampFixedPreampPercent(100 * Math.pow(4, (slider - 100) / 100));
}

export function preampPercentToInputVolumeSlider(preampPercent: number): number {
	const preamp = clampFixedPreampPercent(preampPercent);
	if (preamp <= 100) return preamp;
	return Math.min(
		INPUT_VOLUME_SLIDER_MAX_PERCENT,
		100 + 50 * Math.log2(preamp / 100),
	);
}

export interface LegacyInputVolumeMigrationPlan {
	readonly preampPercent: number;
	readonly changed: boolean;
}

/**
 * Fold the legacy standard input volume into the fixed preamp
 * once. Multiplicative: if both the old slider and the mixer
 * preamp were set, their combined gain is preserved in the one
 * remaining state (clamped to the preamp range). Already
 * migrated, or a unity legacy value, changes nothing.
 */
export function planLegacyInputVolumeMigration(input: {
	readonly legacyPercent: number;
	readonly migrated: boolean;
	readonly currentPreampPercent: number;
}): LegacyInputVolumeMigrationPlan {
	const current = clampFixedPreampPercent(input.currentPreampPercent);
	if (input.migrated) return {preampPercent: current, changed: false};
	const legacyGain = inputVolumeSliderToPreampPercent(input.legacyPercent) / 100;
	const next = clampFixedPreampPercent(current * legacyGain);
	return {preampPercent: next, changed: next !== current};
}

/** Profile-side migration marker key (settings record). */
export const PROFILE_INPUT_VOLUME_MIGRATED_KEY = 'inputVolumeMigratedToFixedTrackV1';

/**
 * Write-ahead pending record, stored before the profile save
 * that folds the legacy value. It makes the two-store
 * migration (profile + VoiceSettings) re-runnable after a
 * crash at any point without double gain or loss.
 */
export interface PendingInputVolumeMigration {
	readonly legacyPercent: number;
	readonly basePreampPercent: number;
	readonly targetPreampPercent: number;
}

export function parsePendingInputVolumeMigration(
	raw: string | null,
): PendingInputVolumeMigration | null {
	if (raw == null || raw === '') return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		const legacy = record.legacyPercent;
		const base = record.basePreampPercent;
		const target = record.targetPreampPercent;
		if (
			typeof legacy !== 'number' ||
			typeof base !== 'number' ||
			typeof target !== 'number' ||
			!Number.isFinite(legacy) ||
			!Number.isFinite(base) ||
			!Number.isFinite(target)
		) {
			return null;
		}
		return {
			legacyPercent: Math.min(INPUT_VOLUME_SLIDER_MAX_PERCENT, Math.max(0, legacy)),
			basePreampPercent: clampFixedPreampPercent(base),
			targetPreampPercent: clampFixedPreampPercent(target),
		};
	} catch {
		return null;
	}
}

export interface LegacyMigrationResolution {
	/** Preamp percent after this run. */
	readonly preampPercent: number;
	/** True when the profile must be saved (fold + marker). */
	readonly needsProfileSave: boolean;
	/** Pending record to write ahead of the save, if any. */
	readonly pending: PendingInputVolumeMigration | null;
	/** True when the fold is already reflected; finalize only. */
	readonly alreadyMigrated: boolean;
}

function samePercent(a: number, b: number): boolean {
	return Math.abs(a - b) < 1e-6;
}

/**
 * Decide one migration run from every durable witness: the
 * VoiceSettings flag, the profile-side marker, and the
 * write-ahead pending record. Pure and idempotent: applying
 * the decision and re-deciding from the resulting state never
 * folds twice.
 */
export function resolveLegacyInputVolumeMigration(input: {
	readonly legacyPercent: number;
	readonly voiceSettingsMigrated: boolean;
	readonly profileMigrated: boolean;
	readonly pending: PendingInputVolumeMigration | null;
	readonly currentPreampPercent: number;
}): LegacyMigrationResolution {
	const current = clampFixedPreampPercent(input.currentPreampPercent);
	if (input.voiceSettingsMigrated || input.profileMigrated) {
		return {preampPercent: current, needsProfileSave: false, pending: null, alreadyMigrated: true};
	}
	if (input.pending != null) {
		if (samePercent(current, input.pending.basePreampPercent)) {
			// The profile save did not land (or was reverted):
			// apply the absolute target, never a second fold.
			return {
				preampPercent: input.pending.targetPreampPercent,
				needsProfileSave: !samePercent(input.pending.targetPreampPercent, current),
				pending: input.pending,
				alreadyMigrated: false,
			};
		}
		// Target already reached, or the user changed the
		// preamp after the interrupted run: their value wins
		// and the legacy gain is never folded a second time.
		return {preampPercent: current, needsProfileSave: false, pending: null, alreadyMigrated: true};
	}
	const plan = planLegacyInputVolumeMigration({
		legacyPercent: input.legacyPercent,
		migrated: false,
		currentPreampPercent: current,
	});
	return {
		preampPercent: plan.preampPercent,
		needsProfileSave: plan.changed,
		pending: plan.changed
			? {
					legacyPercent: input.legacyPercent,
					basePreampPercent: current,
					targetPreampPercent: plan.preampPercent,
				}
			: null,
		alreadyMigrated: false,
	};
}

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

export interface FixedTrackProfile extends PlainRecord {
	revision?: number;
	sources?: Array<PlainRecord>;
	strips?: Array<PlainRecord>;
	settings?: PlainRecord;
}

/** True when the profile itself records the fold as done. */
export function profileInputVolumeMigrated(profile: FixedTrackProfile | null): boolean {
	return profile?.settings?.[PROFILE_INPUT_VOLUME_MIGRATED_KEY] === true;
}

export function fixedTrackPreampPercent(profile: FixedTrackProfile | null): number {
	const strip = fixedTrackStrip(profile);
	const value = strip?.preampPercent;
	return typeof value === 'number' ? clampFixedPreampPercent(value) : 100;
}

function fixedTrackStrip(profile: FixedTrackProfile | null): PlainRecord | null {
	if (profile == null || !Array.isArray(profile.strips)) return null;
	const sources = Array.isArray(profile.sources) ? profile.sources : [];
	const fixedSource =
		sources.find((source) => source.id === 'voice-mic') ??
		sources.find((source) => source.kind === 'voice-mic' || source.kind === 'microphone');
	const fixedId = typeof fixedSource?.id === 'string' ? fixedSource.id : 'voice-mic';
	return profile.strips.find((strip) => strip.sourceId === fixedId) ?? null;
}

export function withFixedTrackPreampPercent(
	profile: FixedTrackProfile,
	preampPercent: number,
): FixedTrackProfile {
	// Materialize the fixed source/strip first: a profile
	// without them must still receive the folded/slider value
	// in the same save (never marker-only, never lost).
	const sources = Array.isArray(profile.sources) ? profile.sources : [];
	const strips = Array.isArray(profile.strips) ? profile.strips : [];
	const fixedSource =
		sources.find((source) => source.id === 'voice-mic') ??
		sources.find((source) => source.kind === 'voice-mic' || source.kind === 'microphone');
	const fixedId = typeof fixedSource?.id === 'string' ? fixedSource.id : 'voice-mic';
	const voiceFx = isRecord(profile.voiceFx) ? profile.voiceFx : {};
	const nextSources =
		fixedSource != null
			? sources
			: [
					{
						id: fixedId,
						kind: 'voice-mic',
						name: 'Mic',
						enabled: true,
						deviceId: typeof voiceFx.inputDeviceId === 'string' ? voiceFx.inputDeviceId : null,
						channelPairStart: 0,
					},
					...sources,
				];
	const strip = strips.find((candidate) => candidate.sourceId === fixedId);
	const value = clampFixedPreampPercent(preampPercent);
	const nextStrips =
		strip != null
			? strips.map((candidate) =>
					candidate === strip ? {...candidate, preampPercent: value} : candidate,
				)
			: [
					{
						sourceId: fixedId,
						gainDb: 0,
						muted: false,
						solo: false,
						pan: 0,
						preampPercent: value,
					},
					...strips,
				];
	return {...profile, sources: nextSources, strips: nextStrips};
}

/**
 * The migration save: folded preamp and the profile-side
 * marker in one profile write, so the profile alone proves
 * the fold happened even if VoiceSettings neutralization
 * never ran.
 */
export function withFixedTrackMigration(
	profile: FixedTrackProfile,
	preampPercent: number,
): FixedTrackProfile {
	const next = withFixedTrackPreampPercent(profile, preampPercent);
	return {
		...next,
		settings: {
			...(isRecord(next.settings) ? next.settings : {}),
			[PROFILE_INPUT_VOLUME_MIGRATED_KEY]: true,
		},
	};
}
