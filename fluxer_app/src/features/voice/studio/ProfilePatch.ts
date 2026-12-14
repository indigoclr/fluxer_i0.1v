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

export interface StudioSaveResult<P> {
	ok: boolean;
	profile: P;
	problems: Array<string>;
	revision: number;
	error?: string;
}

interface StudioSaveApi {
	saveProfile(profile: unknown): Promise<unknown>;
	updateProfile?(patch: unknown): Promise<unknown>;
}

/**
 * Save only what changed between `base` and `next`. Falls back to a
 * whole-profile save only when the bridge predates updateProfile.
 * Returns null when there is nothing to save.
 */
export async function saveProfilePatch<P extends {revision?: number}>(
	api: StudioSaveApi,
	base: P,
	next: P,
): Promise<StudioSaveResult<P> | null> {
	const patch = profilePatch(base, next);
	if (patch == null) return null;
	const raw =
		typeof api.updateProfile === 'function'
			? await api.updateProfile({patch, baseRevision: base.revision ?? 0})
			: await api.saveProfile(next);
	const record = (raw ?? {}) as Record<string, unknown>;
	const profile = (record.profile ?? next) as P;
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
	};
}
