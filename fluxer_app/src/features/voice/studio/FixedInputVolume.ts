// SPDX-License-Identifier: AGPL-3.0-or-later

import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {
	flushDeferredProfileSave,
	PROFILE_SAVED_EVENT,
	saveProfilePatch,
} from '@app/features/voice/studio/ProfilePatch';
import {useEffect, useRef, useState} from 'react';

/**
 * Input-volume unification (Gate 1).
 *
 * The fixed track's input preamp is the one input-volume state.
 * Standard input-volume sliders (settings, voice menu, bottom
 * sheet) are only another entrance to that same state: they read
 * and write the fixed strip's preampPercent through this module,
 * never a separate VoiceSettings gain. The legacy
 * VoiceSettings.inputVolume is folded into the preamp exactly
 * once, so it can never be applied twice and never lost: the
 * fold and a profile-side migration marker
 * (settings.inputVolumeMigratedToFixedTrackV1) are written in
 * the same profile save, a write-ahead pending record
 * (legacy/base/target) is stored before that save, and the
 * legacy value is neutralized only afterwards. A crash or
 * failure between any two steps re-runs idempotently: marker
 * or pending-target already reached means finalize only,
 * pending-base still current means apply the absolute target,
 * and a preamp the user changed meanwhile is never folded
 * again.
 *
 * Slider scale 0-200% maps onto preamp 0-398%: linear up to
 * unity (100% = 100%), then exponential so 200% reaches the
 * preamp ceiling (~+12 dB). Silence and unity are exact.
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

interface StudioProfileApi {
	getProfile(): Promise<unknown>;
	saveProfile(profile: unknown): Promise<unknown>;
	updateProfile?(patch: unknown): Promise<unknown>;
}

function studioProfileApi(): StudioProfileApi | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<StudioProfileApi>}).fluxerStudio;
		if (api != null && typeof api.getProfile === 'function' && typeof api.saveProfile === 'function') {
			return api as StudioProfileApi;
		}
	} catch {
		// No desktop bridge: no fixed track to operate.
	}
	return null;
}

function unwrapProfile(raw: unknown): FixedTrackProfile | null {
	const record = isRecord(raw) ? raw : null;
	const profile = record != null && isRecord(record.profile) ? record.profile : record;
	// Missing sources/strips arrays are materialized on write;
	// they must not make the slider dead.
	return profile != null ? (profile as FixedTrackProfile) : null;
}

const PENDING_MIGRATION_STORAGE_KEY = 'fluxer-fixed-input-volume-migration-pending-v1';

function readPendingMigration(): PendingInputVolumeMigration | null {
	try {
		return parsePendingInputVolumeMigration(window.localStorage.getItem(PENDING_MIGRATION_STORAGE_KEY));
	} catch {
		return null;
	}
}

function writePendingMigration(pending: PendingInputVolumeMigration): void {
	try {
		window.localStorage.setItem(PENDING_MIGRATION_STORAGE_KEY, JSON.stringify(pending));
	} catch {
		// Best-effort: the profile-side marker still proves the
		// fold once the save lands.
	}
}

function clearPendingMigration(): void {
	try {
		window.localStorage.removeItem(PENDING_MIGRATION_STORAGE_KEY);
	} catch {
		// A stale pending record is harmless: the migrated flag
		// and profile marker take precedence on the next run.
	}
}

let migrationInFlight: Promise<number | null> | null = null;

/**
 * Run the one-time legacy migration (idempotent, shared by every
 * entrance). Returns the fixed preamp percent, or null when the
 * desktop bridge/profile is unavailable or the save failed (the
 * pending record and legacy value stay in place so a later
 * entrance retries the same absolute target; the legacy value
 * is never applied as a separate gain meanwhile).
 *
 * Order is crash-safe: write-ahead pending record, then the
 * profile save carrying both the folded preamp and the
 * profile-side marker, then VoiceSettings neutralization,
 * then pending cleanup. Interruption between any two steps
 * re-runs through resolveLegacyInputVolumeMigration without
 * double gain or loss.
 */
export function ensureFixedTrackInputVolumeMigrated(): Promise<number | null> {
	if (migrationInFlight != null) return migrationInFlight;
	migrationInFlight = (async (): Promise<number | null> => {
		const api = studioProfileApi();
		if (api == null) return null;
		try {
			const profile = unwrapProfile(await api.getProfile());
			if (profile == null) return null;
			const current = fixedTrackPreampPercent(profile);
			const resolution = resolveLegacyInputVolumeMigration({
				legacyPercent: VoiceSettings.inputVolume,
				voiceSettingsMigrated: VoiceSettings.inputVolumeMigratedToFixedTrackV1,
				profileMigrated: profileInputVolumeMigrated(profile),
				pending: readPendingMigration(),
				currentPreampPercent: current,
			});
			if (resolution.needsProfileSave) {
				if (resolution.pending != null) writePendingMigration(resolution.pending);
				const result = await saveProfilePatch(
					api,
					profile,
					withFixedTrackMigration(profile, resolution.preampPercent),
					{source: 'fixed-input-volume-migration'},
				);
				if (result != null && !result.ok) return null;
			}
			// Neutralize the legacy value only after the fold is
			// saved (or proven already saved), so a failed save
			// retries instead of losing it.
			if (!VoiceSettings.inputVolumeMigratedToFixedTrackV1 || VoiceSettings.inputVolume !== 100) {
				VoiceSettingsCommands.update({
					inputVolume: 100,
					inputVolumeMigratedToFixedTrackV1: true,
				});
			}
			clearPendingMigration();
			return resolution.preampPercent;
		} catch {
			return null;
		} finally {
			migrationInFlight = null;
		}
	})();
	return migrationInFlight;
}

export interface FixedTrackInputVolume {
	/** Slider-scale percent, or null while loading/unavailable. */
	readonly sliderPercent: number | null;
	/** Explicit failure (bridge/profile/save), never silent. */
	readonly error: string | null;
	readonly setSliderPercent: (value: number) => void;
}

/**
 * Shared hook for every standard input-volume slider. All of
 * them show and change the fixed track's preamp; profile saves
 * from the mixer/settings surfaces update the slider through
 * PROFILE_SAVED_EVENT, so entrances never disagree.
 */
export function useFixedTrackInputVolume(): FixedTrackInputVolume {
	const [preampPercent, setPreampPercent] = useState<number | null>(null);
	const [error, setError] = useState<string | null>(null);
	const baseProfileRef = useRef<FixedTrackProfile | null>(null);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingPreampRef = useRef<number | null>(null);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const migrated = await ensureFixedTrackInputVolumeMigrated();
			if (cancelled) return;
			if (migrated == null) {
				setError('入力音量（固定トラック）を取得できませんでした。デスクトップ版で開き直してください。');
				return;
			}
			const api = studioProfileApi();
			if (api == null) {
				setError('入力音量（固定トラック）を取得できませんでした。デスクトップ版で開き直してください。');
				return;
			}
			const profile = unwrapProfile(await api.getProfile().catch(() => null));
			if (cancelled) return;
			if (profile == null) {
				setError('入力音量（固定トラック）のプロファイルを取得できませんでした。');
				return;
			}
			setError(null);
			baseProfileRef.current = profile;
			setPreampPercent(fixedTrackPreampPercent(profile));
		})();
		const onProfileSaved = (event: Event): void => {
			const detail = (event as CustomEvent<{profile?: unknown; source?: string}>).detail;
			if (detail?.source === 'fixed-input-volume') return;
			const profile = unwrapProfile(detail?.profile);
			if (profile == null) return;
			baseProfileRef.current = profile;
			setPreampPercent(fixedTrackPreampPercent(profile));
		};
		window.addEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
		return () => {
			cancelled = true;
			window.removeEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
			if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
			const api = studioProfileApi();
			const base = baseProfileRef.current;
			if (api != null && base != null) {
				void flushDeferredProfileSave(api, base, 'fixed-input-volume').catch(() => undefined);
			}
		};
	}, []);

	const setSliderPercent = (sliderPercent: number): void => {
		const nextPreamp = inputVolumeSliderToPreampPercent(sliderPercent);
		setPreampPercent(nextPreamp);
		pendingPreampRef.current = nextPreamp;
		if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
		saveTimerRef.current = setTimeout(() => {
			saveTimerRef.current = null;
			const api = studioProfileApi();
			const base = baseProfileRef.current;
			const pending = pendingPreampRef.current;
			if (api == null || base == null || pending == null) return;
			pendingPreampRef.current = null;
			void saveProfilePatch(api, base, withFixedTrackPreampPercent(base, pending), {
				deferPersist: true,
				source: 'fixed-input-volume',
			})
				.then((result) => {
					if (result?.ok) {
						baseProfileRef.current = result.profile as FixedTrackProfile;
						setError(null);
					} else if (result != null) {
						setError(`入力音量の保存に失敗しました: ${result.error ?? '不明なエラー'}`);
					}
				})
				.catch((saveError: unknown) => {
					setError(
						`入力音量の保存に失敗しました: ${saveError instanceof Error ? saveError.message : String(saveError)}`,
					);
				});
		}, 80);
	};

	return {
		sliderPercent:
			preampPercent == null ? null : preampPercentToInputVolumeSlider(preampPercent),
		error,
		setSliderPercent,
	};
}
