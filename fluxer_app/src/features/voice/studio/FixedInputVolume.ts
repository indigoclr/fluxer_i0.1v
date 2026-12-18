// SPDX-License-Identifier: AGPL-3.0-or-later

import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {
	flushDeferredProfileSave,
	PROFILE_SAVED_EVENT,
	saveProfilePatch,
	saveRetryDelayMs,
} from '@app/features/voice/studio/ProfilePatch';
import {useEffect, useRef, useState} from 'react';
import {
	fixedTrackPreampPercent,
	FixedPreampSaveOwner,
	inputVolumeSliderToPreampPercent,
	parsePendingInputVolumeMigration,
	preampPercentToInputVolumeSlider,
	profileInputVolumeMigrated,
	resolveLegacyInputVolumeMigration,
	withFixedTrackMigration,
	withFixedTrackPreampPercent,
	type FixedTrackProfile,
	type PendingInputVolumeMigration,
} from './FixedInputVolumeCore';

export {
	clampFixedPreampPercent,
	FixedPreampSaveOwner,
	FIXED_PREAMP_MAX_PERCENT,
	FIXED_PREAMP_MIN_PERCENT,
	fixedTrackPreampPercent,
	INPUT_VOLUME_SLIDER_MAX_PERCENT,
	inputVolumeSliderToPreampPercent,
	parsePendingInputVolumeMigration,
	planLegacyInputVolumeMigration,
	preampPercentToInputVolumeSlider,
	PROFILE_INPUT_VOLUME_MIGRATED_KEY,
	profileInputVolumeMigrated,
	resolveLegacyInputVolumeMigration,
	withFixedTrackMigration,
	withFixedTrackPreampPercent,
} from './FixedInputVolumeCore';
export type {
	FixedTrackProfile,
	LegacyInputVolumeMigrationPlan,
	LegacyMigrationResolution,
	PendingInputVolumeMigration,
} from './FixedInputVolumeCore';

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}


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
/** Migration deadline: a hung profile IPC must not poison
 * the single flight forever (every reconcile then serially
 * burned its own 10 s timeout joining the same hang). On
 * expiry the flight is abandoned counted, the caller gets
 * the named unavailable result, and the next entrance
 * retries; a late landing is idempotent by the pending
 * record / profile marker and never double-applies. */
export const FIXED_INPUT_VOLUME_MIGRATION_TIMEOUT_MS = 10_000;
let migrationTimeouts = 0;
export function getFixedInputVolumeMigrationTimeouts(): number {
	return migrationTimeouts;
}
function withMigrationTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	return Promise.race([
		promise.finally(() => {
			if (timer != null) clearTimeout(timer);
		}),
		new Promise<T>((resolve) => {
			timer = setTimeout(() => resolve(fallback), FIXED_INPUT_VOLUME_MIGRATION_TIMEOUT_MS);
		}),
	]);
}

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
	const inner = (async (): Promise<number | null> => {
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
		}
	})();
	let migrationTimer: ReturnType<typeof setTimeout> | null = null;
	const bounded = Promise.race([
		inner.finally(() => {
			if (migrationTimer != null) clearTimeout(migrationTimer);
		}),
		new Promise<null>((resolve) => {
			migrationTimer = setTimeout(() => {
				migrationTimeouts += 1;
				if (migrationInFlight === bounded) migrationInFlight = null;
				resolve(null);
			}, FIXED_INPUT_VOLUME_MIGRATION_TIMEOUT_MS);
		}),
	]);
	migrationInFlight = bounded;
	void inner.finally(() => {
		if (migrationInFlight === bounded) migrationInFlight = null;
	});
	return bounded;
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
	// Pending-save owner: a change still inside the debounce
	// at unmount, or retained after a failed save, gets its
	// terminal attempt instead of being dropped with the
	// cleared timer (the slider reverted on the next mount).
	const saveOwnerRef = useRef<FixedPreampSaveOwner | null>(null);
	if (saveOwnerRef.current == null || saveOwnerRef.current.isDisposed) {
		saveOwnerRef.current = new FixedPreampSaveOwner({
			delayMs: 80,
			retryDelayMs: saveRetryDelayMs,
			save: async (pending, terminal) => {
				const api = studioProfileApi();
				const base = baseProfileRef.current;
				if (api == null || base == null) return false;
				try {
					const result = await saveProfilePatch(
						api,
						base,
						withFixedTrackPreampPercent(base, pending),
						{deferPersist: !terminal, source: 'fixed-input-volume'},
					);
					if (result == null || result.ok) {
						if (result != null) {
							baseProfileRef.current = result.profile as FixedTrackProfile;
						}
						setError(null);
						return true;
					}
					setError(`入力音量の保存に失敗しました: ${result.error ?? '不明なエラー'}`);
					return false;
				} catch (saveError) {
					setError(
						`入力音量の保存に失敗しました: ${saveError instanceof Error ? saveError.message : String(saveError)}`,
					);
					return false;
				}
			},
		});
	}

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
			const profile = unwrapProfile(
				await withMigrationTimeout(api.getProfile().catch(() => null), null),
			);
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
			// Terminal attempt for a change main never received
			// yet, then flush whatever main deferred from an
			// earlier save. Chained so the deferred flush cannot
			// bump the revision under the terminal patch.
			void saveOwnerRef.current?.dispose().then(() => {
				const api = studioProfileApi();
				const base = baseProfileRef.current;
				if (api != null && base != null) {
					return flushDeferredProfileSave(api, base, 'fixed-input-volume').catch(
						() => undefined,
					);
				}
				return undefined;
			});
		};
	}, []);

	const setSliderPercent = (sliderPercent: number): void => {
		const nextPreamp = inputVolumeSliderToPreampPercent(sliderPercent);
		setPreampPercent(nextPreamp);
		saveOwnerRef.current?.schedule(nextPreamp);
	};

	return {
		sliderPercent:
			preampPercent == null ? null : preampPercentToInputVolumeSlider(preampPercent),
		error,
		setSliderPercent,
	};
}
