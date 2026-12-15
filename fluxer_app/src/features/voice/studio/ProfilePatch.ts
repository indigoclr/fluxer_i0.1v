// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Partial profile updates (renderer side).
 *
 * Every studio surface (settings tab, mixer panel, Discord settings,
 * share picker) used to save the WHOLE profile, so whichever surface
 * saved last silently reverted the others' edits made since it
 * loaded. Now a surface diffs its draft against the base profile it
 * loaded (at a known revision) and sends only the changed fields;
 * the main process merges the patch onto the current profile.
 */

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
	}
	if (isPlainRecord(a) && isPlainRecord(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		return (
			keysA.length === keysB.length &&
			keysA.every((key) => key in b && deepEqual(a[key], b[key]))
		);
	}
	return false;
}

/**
 * Diff `next` against `base`: plain objects recurse, arrays and
 * scalars replace wholesale, removed keys become null (profile
 * migration refills defaults / treats null as unset for optionals).
 * Returns null when nothing changed. `revision`/`version` are owned
 * by the main process and never patched.
 */
export function profilePatch(base: unknown, next: unknown): PlainRecord | null {
	if (!isPlainRecord(base) || !isPlainRecord(next)) {
		return deepEqual(base, next) ? null : {value: next};
	}
	const patch: PlainRecord = {};
	for (const key of Object.keys(next)) {
		if (key === 'revision' || key === 'version') continue;
		const before = base[key];
		const after = next[key];
		if (deepEqual(before, after)) continue;
		if (isPlainRecord(before) && isPlainRecord(after)) {
			const nested = profilePatch(before, after);
			if (nested != null) patch[key] = nested;
		} else {
			patch[key] = after;
		}
	}
	for (const key of Object.keys(base)) {
		if (key === 'revision' || key === 'version') continue;
		if (!(key in next)) patch[key] = null;
	}
	return Object.keys(patch).length === 0 ? null : patch;
}

/** Apply a patch produced by profilePatch onto a profile copy. */
export function applyProfilePatch<T>(base: T, patch: PlainRecord | null): T {
	if (patch == null) return base;
	const merge = (current: unknown, change: unknown): unknown => {
		if (isPlainRecord(current) && isPlainRecord(change)) {
			const out: PlainRecord = {...current};
			for (const [key, value] of Object.entries(change)) {
				out[key] = merge(current[key], value);
			}
			return out;
		}
		return change;
	};
	return merge(base, patch) as T;
}

/** Exponential save-retry delay for attempt 1, 2, 3, ... (cap 30 s). */
export function saveRetryDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** Math.max(0, attempt - 1), 30_000);
}

export interface StudioSaveResult<P> {
	ok: boolean;
	profile: P;
	problems: Array<string>;
	revision: number;
	error?: string;
	/**
	 * False when main accepted the edit and configured the engine
	 * but deferred the disk write (continuous drag): revision is
	 * still the last persisted one until the drag-end flush lands.
	 * Absent on older bridges = persisted.
	 */
	persisted?: boolean;
	/** Original reason of an earlier deferred persist failure. */
	persistError?: string;
}

/**
 * Cross-surface sync for audio share: the screen-share picker
 * and the mixer header edit the same profile fields, so a save
 * that touches them is announced with the confirmed profile and
 * the other surface adopts those fields instead of showing its
 * stale copy. Detail: `{profile}` (main-confirmed).
 */
export const AUDIO_SHARE_PROFILE_EVENT = 'fluxer-studio:audio-share-profile';

export function patchTouchesAudioShare(patch: PlainRecord | null): boolean {
	if (patch == null) return false;
	const settings = patch.settings;
	return (
		isPlainRecord(settings) && ('audioShareEnabled' in settings || 'audioShareOutput' in settings)
	);
}

function announceAudioShareProfile(patch: PlainRecord | null, profile: unknown): void {
	if (!patchTouchesAudioShare(patch)) return;
	try {
		window.dispatchEvent(new CustomEvent(AUDIO_SHARE_PROFILE_EVENT, {detail: {profile}}));
	} catch {
		// Sync announcement must never break the save itself.
	}
}

/**
 * Cross-surface sync for every profile save: surfaces that stay
 * mounted together (mixer panel + settings tab, picker, Discord
 * settings) otherwise keep showing the profile they loaded, and a
 * later array-valued patch from the stale copy (sources/strips/
 * routes replace wholesale) silently reverts the other surface's
 * edits. Every confirmed save is announced with its source tag;
 * an idle surface adopts the confirmed profile, a surface with
 * unsaved edits ignores it (its patch diff still merges in main).
 * Detail: `{profile, source}` (main-confirmed).
 */
export const PROFILE_SAVED_EVENT = 'fluxer-studio:profile-saved';

export function announceProfileSaved(profile: unknown, source?: string): void {
	try {
		window.dispatchEvent(new CustomEvent(PROFILE_SAVED_EVENT, {detail: {profile, source}}));
	} catch {
		// Sync announcement must never break the save itself.
	}
}

interface StudioSaveApi {
	saveProfile(profile: unknown): Promise<unknown>;
	updateProfile?(patch: unknown): Promise<unknown>;
}

function parseSaveResult<P extends {revision?: number}>(raw: unknown, fallback: P): StudioSaveResult<P> {
	const record = (raw ?? {}) as Record<string, unknown>;
	const profile = (record.profile ?? fallback) as P;
	return {
		// Legacy main returned {profile, problems} without ok; a
		// returned profile with no explicit ok:false is a success.
		ok: record.ok !== false,
		profile,
		problems: Array.isArray(record.problems)
			? record.problems.filter((p): p is string => typeof p === 'string')
			: [],
		revision: typeof record.revision === 'number' ? record.revision : (profile.revision ?? 0),
		error: typeof record.error === 'string' ? record.error : undefined,
		persisted: typeof record.persisted === 'boolean' ? record.persisted : undefined,
		persistError: typeof record.persistError === 'string' ? record.persistError : undefined,
	};
}

/**
 * Save only what changed between `base` and `next`. Falls back to a
 * whole-profile save only when the bridge predates updateProfile.
 * Returns null when there is nothing to save.
 *
 * `deferPersist` is for continuous drag edits: main configures the
 * engine immediately but coalesces the disk write into one save at
 * drag end (flushDeferredProfileSave / quiet-period timer), so a
 * drag no longer writes+fsyncs the profile every tick.
 */
export async function saveProfilePatch<P extends {revision?: number}>(
	api: StudioSaveApi,
	base: P,
	next: P,
	options: {deferPersist?: boolean; source?: string} = {},
): Promise<StudioSaveResult<P> | null> {
	const patch = profilePatch(base, next);
	if (patch == null) return null;
	const raw =
		typeof api.updateProfile === 'function'
			? await api.updateProfile({
					patch,
					baseRevision: base.revision ?? 0,
					...(options.deferPersist ? {deferPersist: true} : {}),
				})
			: await api.saveProfile(next);
	const result = parseSaveResult(raw, next);
	if (result.ok) {
		announceAudioShareProfile(patch, result.profile);
		announceProfileSaved(result.profile, options.source);
	}
	return result;
}

/**
 * Commit any deferred drag edit now (drag end, unmount, screen
 * transition). Returns null when the bridge cannot flush (older
 * main persisted every save anyway). A failed flush returns
 * ok:false with the original save failure reason; main retains
 * the pending edit for the next flush/exit.
 */
export async function flushDeferredProfileSave<P extends {revision?: number}>(
	api: StudioSaveApi,
	fallback: P,
	source?: string,
): Promise<StudioSaveResult<P> | null> {
	if (typeof api.updateProfile !== 'function') return null;
	const raw = await api.updateProfile({flush: true});
	const result = parseSaveResult(raw, fallback);
	if (result.ok) announceProfileSaved(result.profile, source);
	return result;
}

/**
 * Clear the region-share flag after a share stops (geometry is
 * preserved). A leftover flag would crop the next ordinary
 * share started from another entry point. No-op when the flag
 * is already off or the desktop bridge is absent.
 */
export async function clearScreenShareRegionFlag(): Promise<boolean> {
	try {
		const api = (
			window as unknown as {
				fluxerStudio?: StudioSaveApi & {getProfile?: () => Promise<unknown>};
			}
		).fluxerStudio;
		if (api == null || typeof api.getProfile !== 'function') return false;
		const raw = await api.getProfile();
		const profile = ((raw as {profile?: unknown} | null)?.profile ?? raw) as
			| (PlainRecord & {revision?: number; settings?: PlainRecord})
			| null;
		if (profile == null || typeof profile !== 'object') return false;
		if (profile.settings?.screenShareRegionEnabled !== true) return true;
		const next = structuredClone(profile);
		next.settings = {...(next.settings ?? {}), screenShareRegionEnabled: false};
		const result = await saveProfilePatch(api, profile, next, {source: 'region-clear'});
		return result == null || result.ok;
	} catch {
		return false;
	}
}
