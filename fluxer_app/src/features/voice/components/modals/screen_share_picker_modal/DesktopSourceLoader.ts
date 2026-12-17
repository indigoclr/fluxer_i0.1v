// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI, isLinuxWaylandDesktopSession} from '@app/features/ui/utils/NativeUtils';
import {
	DESKTOP_SOURCE_PRELOAD_TTL_MS,
	normaliseDesktopSource,
} from '@app/features/voice/components/modals/screen_share_picker_modal/shared';
import type {DesktopSource} from '@app/types/electron.d';

/**
 * Deadline for one getDesktopSources IPC call. Thumbnail capture
 * over many windows is slow, but a hung main-process capture must
 * surface as a named load failure the picker can show/retry —
 * previously the preload promise latched forever, so every later
 * load (force included) joined the same hung promise and the
 * picker stayed empty/loading for the session; the listOnly poll
 * latched its in-flight flag the same way and never polled again.
 */
export const DESKTOP_SOURCE_LOAD_TIMEOUT_MS = 15_000;

let preloadedDesktopSources: Array<DesktopSource> | null = null;
let preloadedDesktopSourcesAt = 0;
let desktopSourcePreloadPromise: Promise<Array<DesktopSource>> | null = null;
/** Bumped by every new load: a superseded or timed-out load that
 * settles late must not overwrite the newer load's cache. */
let desktopSourceLoadGeneration = 0;

async function withDesktopSourceDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`Desktop source ${label} timed out after ${DESKTOP_SOURCE_LOAD_TIMEOUT_MS}ms`));
				}, DESKTOP_SOURCE_LOAD_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}

export async function loadScreenShareDesktopSourceList(): Promise<Array<DesktopSource>> {
	if (await isLinuxWaylandDesktopSession()) {
		return [];
	}
	const electronApi = getElectronAPI();
	if (!electronApi) {
		throw new Error('Desktop screen share picker is unavailable outside the desktop app');
	}
	const sources = await withDesktopSourceDeadline(
		electronApi.getDesktopSources(['window', 'screen'], undefined, {listOnly: true}),
		'list load',
	);
	return sources.map(normaliseDesktopSource);
}

export async function loadScreenShareDesktopSources(options: {force?: boolean} = {}): Promise<Array<DesktopSource>> {
	if (await isLinuxWaylandDesktopSession()) {
		desktopSourceLoadGeneration += 1;
		desktopSourcePreloadPromise = null;
		preloadedDesktopSources = [];
		preloadedDesktopSourcesAt = Date.now();
		return [];
	}
	const now = Date.now();
	if (
		!options.force &&
		preloadedDesktopSources &&
		now - preloadedDesktopSourcesAt >= 0 &&
		now - preloadedDesktopSourcesAt <= DESKTOP_SOURCE_PRELOAD_TTL_MS
	) {
		return preloadedDesktopSources;
	}
	// A forced load (the poll saw a new source) must not join an
	// in-flight load that started before that source existed: it
	// supersedes it, and the older load's late result is discarded
	// by the generation check instead of overwriting the cache.
	if (desktopSourcePreloadPromise && !options.force) {
		return desktopSourcePreloadPromise;
	}
	if (options.force) {
		preloadedDesktopSources = null;
		preloadedDesktopSourcesAt = 0;
	}
	const electronApi = getElectronAPI();
	if (!electronApi) {
		throw new Error('Desktop screen share picker is unavailable outside the desktop app');
	}
	const generation = ++desktopSourceLoadGeneration;
	const loadPromise = withDesktopSourceDeadline(
		electronApi.getDesktopSources(['window', 'screen']),
		'load',
	).then((sources) => {
		const normalisedSources = sources.map(normaliseDesktopSource);
		if (generation === desktopSourceLoadGeneration) {
			preloadedDesktopSources = normalisedSources;
			preloadedDesktopSourcesAt = Date.now();
		}
		return normalisedSources;
	});
	desktopSourcePreloadPromise = loadPromise;
	void loadPromise
		.finally(() => {
			if (desktopSourcePreloadPromise === loadPromise) {
				desktopSourcePreloadPromise = null;
			}
		})
		.catch(() => {});
	return loadPromise;
}
