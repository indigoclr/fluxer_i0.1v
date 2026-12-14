// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Studio UI state (mixer open, guide seen, Discord layout) lives in
 * the portable profile (`settings.uiState`), not only in
 * localStorage: moving the portable folder keeps the layout, and
 * localStorage is just the synchronous startup cache/mirror.
 * Existing localStorage values migrate into the profile on first
 * load when the profile has no uiState yet. Writes are debounced
 * partial patches; UI never blocks on persistence.
 */

export interface StudioUiState {
	mixerOpen?: boolean;
	studioSeen?: boolean;
	discordCollapsedCategories?: Array<string>;
	discordDetailsOpen?: Record<string, boolean>;
}

interface StudioApiLike {
	getProfile?: () => Promise<unknown>;
	updateProfile?: (patch: unknown) => Promise<unknown>;
}

function studioApi(): StudioApiLike | null {
	try {
		return (window as unknown as {fluxerStudio?: StudioApiLike}).fluxerStudio ?? null;
	} catch {
		return null;
	}
}

let cached: StudioUiState | null = null;
let loadPromise: Promise<StudioUiState> | null = null;
let pendingPatch: StudioUiState = {};
let writeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(state: StudioUiState) => void>();

function notify(): void {
	if (cached != null) for (const listener of listeners) listener(cached);
}

function readLocalMigration(): StudioUiState {
	const migrated: StudioUiState = {};
	try {
		const storage = window.localStorage;
		if (storage.getItem('fluxer-studio-mixer-open') != null) {
			migrated.mixerOpen = storage.getItem('fluxer-studio-mixer-open') === '1';
		}
		if (storage.getItem('fluxer-studio-tab-seen') != null) {
			migrated.studioSeen = storage.getItem('fluxer-studio-tab-seen') === '1';
		}
		const collapsed = storage.getItem('fluxer-discord-collapsed-categories');
		if (collapsed != null) {
			const parsed = JSON.parse(collapsed) as unknown;
			if (Array.isArray(parsed)) {
				migrated.discordCollapsedCategories = parsed.filter(
					(entry): entry is string => typeof entry === 'string',
				);
			}
		}
		const details: Record<string, boolean> = {};
		for (let index = 0; index < storage.length; index++) {
			const key = storage.key(index);
			if (key != null && key.startsWith('fluxer-discord-details-')) {
				details[key.slice('fluxer-discord-details-'.length)] = storage.getItem(key) === '1';
			}
		}
		if (Object.keys(details).length > 0) migrated.discordDetailsOpen = details;
	} catch {
		// localStorage unavailable: nothing to migrate.
	}
	return migrated;
}

function unwrapUiState(raw: unknown): StudioUiState | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	const profile =
		record.profile != null && typeof record.profile === 'object'
			? (record.profile as Record<string, unknown>)
			: record;
	const settings = profile.settings;
	if (settings == null || typeof settings !== 'object') return null;
	const uiState = (settings as Record<string, unknown>).uiState;
	if (uiState == null || typeof uiState !== 'object') return null;
	return uiState as StudioUiState;
}

/** Load profile uiState once (migrating localStorage if absent). */
export function loadStudioUiState(): Promise<StudioUiState> {
	if (cached != null) return Promise.resolve(cached);
	if (loadPromise != null) return loadPromise;
	loadPromise = (async () => {
		const api = studioApi();
		let fromProfile: StudioUiState | null = null;
		try {
			fromProfile = unwrapUiState(await api?.getProfile?.());
		} catch {
			fromProfile = null;
		}
		if (fromProfile != null) {
			cached = {...fromProfile, ...pendingPatch};
		} else {
			cached = {...readLocalMigration(), ...pendingPatch};
			if (Object.keys(cached).length > 0) {
				pendingPatch = {...cached};
				scheduleWrite();
			}
		}
		notify();
		return cached;
	})();
	return loadPromise;
}

export function getStudioUiState(): StudioUiState | null {
	void loadStudioUiState();
	return cached;
}

export function subscribeStudioUiState(listener: (state: StudioUiState) => void): () => void {
	listeners.add(listener);
	void loadStudioUiState();
	return () => listeners.delete(listener);
}

function scheduleWrite(): void {
	if (writeTimer != null) clearTimeout(writeTimer);
	writeTimer = setTimeout(() => {
		writeTimer = null;
		const patch = pendingPatch;
		pendingPatch = {};
		if (Object.keys(patch).length === 0) return;
		const api = studioApi();
		void api
			?.updateProfile?.({patch: {settings: {uiState: patch}}})
			.catch(() => undefined);
	}, 400);
}

/** Merge a UI-state change into cache + profile (debounced). */
export function patchStudioUiState(partial: StudioUiState): void {
	cached = {
		...(cached ?? {}),
		...partial,
		...(partial.discordDetailsOpen != null
			? {discordDetailsOpen: {...(cached?.discordDetailsOpen ?? {}), ...partial.discordDetailsOpen}}
			: {}),
	};
	pendingPatch = {
		...pendingPatch,
		...partial,
		...(partial.discordDetailsOpen != null
			? {
					discordDetailsOpen: {
						...(pendingPatch.discordDetailsOpen ?? {}),
						...partial.discordDetailsOpen,
					},
				}
			: {}),
	};
	notify();
	scheduleWrite();
}
