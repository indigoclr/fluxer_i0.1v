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
 * once (migration flag + neutralized legacy value), so it can
 * never be applied twice.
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

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

export interface FixedTrackProfile extends PlainRecord {
	revision?: number;
	sources?: Array<PlainRecord>;
	strips?: Array<PlainRecord>;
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
	const strip = fixedTrackStrip(profile);
	if (strip == null) return profile;
	return {
		...profile,
		strips: (profile.strips ?? []).map((candidate) =>
			candidate === strip
				? {...candidate, preampPercent: clampFixedPreampPercent(preampPercent)}
				: candidate,
		),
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
	return profile != null && Array.isArray(profile.strips) ? (profile as FixedTrackProfile) : null;
}

let migrationInFlight: Promise<number | null> | null = null;

/**
 * Run the one-time legacy migration (idempotent, shared by every
 * entrance). Returns the fixed preamp percent, or null when the
 * desktop bridge/profile is unavailable or the save failed (the
 * migration flag stays unset so a later entrance retries; the
 * legacy value is never applied as a separate gain meanwhile).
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
			if (VoiceSettings.inputVolumeMigratedToFixedTrackV1) return current;
			const plan = planLegacyInputVolumeMigration({
				legacyPercent: VoiceSettings.inputVolume,
				migrated: false,
				currentPreampPercent: current,
			});
			if (plan.changed) {
				const result = await saveProfilePatch(
					api,
					profile,
					withFixedTrackPreampPercent(profile, plan.preampPercent),
					{source: 'fixed-input-volume-migration'},
				);
				if (result != null && !result.ok) return null;
			}
			// Neutralize the legacy value only after the fold is
			// saved, so a failed save retries instead of losing it.
			VoiceSettingsCommands.update({
				inputVolume: 100,
				inputVolumeMigratedToFixedTrackV1: true,
			});
			return plan.preampPercent;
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
	const baseProfileRef = useRef<FixedTrackProfile | null>(null);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingPreampRef = useRef<number | null>(null);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const migrated = await ensureFixedTrackInputVolumeMigrated();
			if (cancelled || migrated == null) return;
			const api = studioProfileApi();
			if (api == null) return;
			const profile = unwrapProfile(await api.getProfile().catch(() => null));
			if (cancelled || profile == null) return;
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
					if (result?.ok) baseProfileRef.current = result.profile as FixedTrackProfile;
				})
				.catch(() => undefined);
		}, 80);
	};

	return {
		sliderPercent:
			preampPercent == null ? null : preampPercentToInputVolumeSlider(preampPercent),
		setSliderPercent,
	};
}
