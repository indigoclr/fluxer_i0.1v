// SPDX-License-Identifier: AGPL-3.0-or-later

import {saveRetryDelayMs} from '@app/features/voice/studio/ProfilePatch';

/**
 * Studio UI state (mixer open, Discord layout) lives in
 * the portable profile (`settings.uiState`), not only in
 * localStorage: moving the portable folder keeps the layout, and
 * localStorage is just the synchronous startup cache/mirror.
 * Existing localStorage values migrate into the profile on first
 * load when the profile has no uiState yet. Writes are debounced
 * partial patches; UI never blocks on persistence.
 *
 * Failure discipline (2026-12-17 round18 residual): the old write
 * path cleared the pending patch BEFORE the IPC and discarded
 * both the rejection and a resolved `{ok: false}` /
 * `{persisted: false}`, so a layout change that main never
 * received (bridge/channel failure, profile unavailable, hung
 * IPC) was silently dropped — and on the next start the stale
 * authoritative profile reverted even the localStorage mirror.
 * A disk failure inside main is already retained and retried by
 * its deferred save, but the renderer cannot tell that case from
 * "never received", so it must not claim saved either way. Now:
 *
 * - A patch is confirmed only by a well-formed response that is
 *   not `ok: false` and not `persisted: false`. Anything else
 *   (rejection, malformed/empty response, missing method,
 *   deadline) keeps the patch, merged UNDER any newer change,
 *   and retries with the shared exponential backoff for a finite
 *   number of attempts. Exhaustion retains the patch and names
 *   the reason; the next user change or an explicit flush starts
 *   a fresh episode. New changes during backoff only coalesce —
 *   they never shorten it into a tight loop.
 * - Unconfirmed changes are also journaled synchronously to
 *   localStorage, so quitting during backoff (or after
 *   exhaustion) replays them on the next start instead of letting
 *   the stale profile revert the layout. The journal is cleared
 *   only on confirmation, and only while it still holds the bytes
 *   this window wrote (another window's journal is left alone).
 *   A journal write failure (quota) is counted and named; the
 *   in-memory patch still retries.
 * - Load-failure invariant, mirroring the Discord notification
 *   ledger: while the persisted profile is UNKNOWN (IPC threw,
 *   hung, or answered something that is not a profile), nothing
 *   is written. The old code latched any read failure as "no
 *   uiState" and pushed the stale localStorage mirror over the
 *   profile it had failed to read. Migration now runs only when
 *   a well-formed profile positively has no uiState; explicit
 *   user changes wait, journaled, until a load succeeds. Disk
 *   corruption itself is main-owned (ProfileStore quarantines an
 *   unreadable original and falls back to .bak/default, reported
 *   as the load source), so a well-formed response is known.
 * - No desktop bridge at all (web) is its own named state, not a
 *   failure: the local mirror is the storage there, no retry
 *   timer runs, and a bridge that appears later is picked up by
 *   the next load/change.
 *
 * State is module-level, so component unmount neither cancels a
 * pending write nor resets the counters; `pagehide` flushes the
 * debounce/backoff into one last attempt (delivery during
 * teardown is not guaranteed — the journal covers that gap).
 * Counters and the last reason are shown on the existing studio
 * diagnostics surface; field names only, never layout values.
 */

export interface StudioUiState {
	mixerOpen?: boolean;
	discordCollapsedCategories?: Array<string>;
	discordDetailsOpen?: Record<string, boolean>;
}

export const STUDIO_UI_STATE_DEBOUNCE_MS = 400;
/** A continuous stream of toggles still reaches disk. */
export const STUDIO_UI_STATE_MAX_WAIT_MS = 2_000;
/** Profile IPC has no bound of its own; a hung call must not
 * poison the single load/write flight for the whole session. A
 * write that lands after its deadline is resent idempotently
 * (partial merge of the same fields) and the late settle counted. */
export const STUDIO_UI_STATE_IPC_DEADLINE_MS = 5_000;
/** Finite attempts per episode (initial + retries); exhaustion
 * retains the state, it never spins forever. */
export const STUDIO_UI_STATE_LOAD_ATTEMPTS = 3;
export const STUDIO_UI_STATE_WRITE_ATTEMPTS = 5;

const PENDING_JOURNAL_KEY = 'fluxer-studio-ui-state-pending-v1';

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

function localStorageOrNull(): Storage | null {
	try {
		return window.localStorage ?? null;
	} catch {
		return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Only well-typed fields survive, whatever the source was. */
function sanitizeUiState(raw: Record<string, unknown>): StudioUiState {
	const state: StudioUiState = {};
	if (typeof raw.mixerOpen === 'boolean') state.mixerOpen = raw.mixerOpen;
	if (Array.isArray(raw.discordCollapsedCategories)) {
		state.discordCollapsedCategories = raw.discordCollapsedCategories.filter(
			(entry): entry is string => typeof entry === 'string',
		);
	}
	if (isRecord(raw.discordDetailsOpen)) {
		const details = Object.fromEntries(
			Object.entries(raw.discordDetailsOpen).filter(
				(entry): entry is [string, boolean] => typeof entry[1] === 'boolean',
			),
		);
		if (Object.keys(details).length > 0) state.discordDetailsOpen = details;
	}
	return state;
}

/** `over` wins per field; details merge per key, so one section
 * toggle never drops the sections another change carried. */
function mergeUiState(base: StudioUiState, over: StudioUiState): StudioUiState {
	const merged: StudioUiState = {...base, ...over};
	if (base.discordDetailsOpen != null || over.discordDetailsOpen != null) {
		merged.discordDetailsOpen = {...base.discordDetailsOpen, ...over.discordDetailsOpen};
		if (Object.keys(merged.discordDetailsOpen).length === 0) delete merged.discordDetailsOpen;
	}
	return merged;
}

function isEmptyUiState(state: StudioUiState): boolean {
	return (
		state.mixerOpen === undefined &&
		state.discordCollapsedCategories === undefined &&
		(state.discordDetailsOpen == null || Object.keys(state.discordDetailsOpen).length === 0)
	);
}

function uiStateFieldNames(state: StudioUiState): Array<string> {
	const names: Array<string> = [];
	if (state.mixerOpen !== undefined) names.push('mixerOpen');
	if (state.discordCollapsedCategories !== undefined) names.push('collapsedCategories');
	if (state.discordDetailsOpen != null && Object.keys(state.discordDetailsOpen).length > 0) {
		names.push(`detailsOpen(${Object.keys(state.discordDetailsOpen).length})`);
	}
	return names;
}

let cached: StudioUiState | null = null;
let seeded = false;
let localMigration: StudioUiState = {};
let loadKnown = false;
let loadSource: string | null = null;
let bridgeAbsent = false;
let loadEverStarted = false;
let loadPromise: Promise<StudioUiState> | null = null;
let pendingPatch: StudioUiState = {};
let inFlightPatch: StudioUiState | null = null;
let writeRunPromise: Promise<void> | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let writeTimerKind: 'debounce' | 'retry' | null = null;
let firstPendingAtMs: number | null = null;
let consecutiveWriteFailures = 0;
let writeExhausted = false;
let lastError: string | null = null;
let lastLoadError: string | null = null;
/** Exact journal bytes this window last read or wrote. */
let journalContents: string | null = null;
let pageHideInstalled = false;

const counters = {
	loadAttempts: 0,
	loadFailures: 0,
	loadTimeouts: 0,
	loadsKnown: 0,
	migrations: 0,
	journalRestored: 0,
	journalCorrupt: 0,
	journalWriteFailures: 0,
	writeAttempts: 0,
	writeSuccesses: 0,
	writeFailures: 0,
	writeTimeouts: 0,
	writesBlockedLoadUnknown: 0,
	writeEpisodesExhausted: 0,
	discardedLateLoads: 0,
	discardedLateWrites: 0,
};

export interface StudioUiStateDiagnostics {
	readonly loadState: 'unloaded' | 'loading' | 'known' | 'unknown' | 'bridge-absent';
	readonly loadSource: string | null;
	readonly pendingFields: ReadonlyArray<string>;
	readonly inFlight: boolean;
	readonly exhausted: boolean;
	readonly consecutiveWriteFailures: number;
	readonly lastError: string | null;
	readonly lastLoadError: string | null;
	readonly counters: Readonly<typeof counters>;
}

export function getStudioUiStateDiagnostics(): StudioUiStateDiagnostics {
	// Seed (mirror + journal) so a diagnostics-first surface
	// still shows an unconfirmed change from the last session;
	// seeding itself starts no load or write.
	ensureSeeded();
	return {
		loadState: loadKnown
			? 'known'
			: bridgeAbsent
				? 'bridge-absent'
				: loadPromise != null
					? 'loading'
					: loadEverStarted
						? 'unknown'
						: 'unloaded',
		loadSource,
		pendingFields: uiStateFieldNames(
			inFlightPatch == null ? pendingPatch : mergeUiState(inFlightPatch, pendingPatch),
		),
		inFlight: inFlightPatch != null,
		exhausted: writeExhausted,
		consecutiveWriteFailures,
		lastError,
		lastLoadError,
		counters: {...counters},
	};
}

/** One line for the existing diagnostics surface. Names and
 * counts only — category/detail ids are layout values. */
export function formatStudioUiStateDiagnostics(
	diagnostics: StudioUiStateDiagnostics = getStudioUiStateDiagnostics(),
): string {
	const c = diagnostics.counters;
	const pending = diagnostics.pendingFields.length > 0 ? diagnostics.pendingFields.join(',') : 'なし';
	return (
		`UI状態保存: 読込=${diagnostics.loadState}` +
		`${diagnostics.loadSource != null ? `(${diagnostics.loadSource})` : ''}` +
		` 読込試行=${c.loadAttempts} 読込失敗=${c.loadFailures} 移行=${c.migrations}` +
		` 書込試行=${c.writeAttempts} 成功=${c.writeSuccesses} 失敗=${c.writeFailures}` +
		` 未確認=${pending}${diagnostics.inFlight ? '(送信中)' : ''}` +
		`${diagnostics.exhausted ? ' 再試行上限到達(保持中)' : ''}` +
		` 読込不明で保留=${c.writesBlockedLoadUnknown} ジャーナル復元=${c.journalRestored}` +
		` ジャーナル失敗=${c.journalWriteFailures} 破損=${c.journalCorrupt}` +
		` 期限切れ=読込${c.loadTimeouts}/書込${c.writeTimeouts}` +
		`${diagnostics.lastError != null ? ` 最終エラー=${diagnostics.lastError}` : ''}` +
		`${diagnostics.lastLoadError != null ? ` 最終読込エラー=${diagnostics.lastLoadError}` : ''}`
	);
}

function readLocalMigration(): StudioUiState {
	const migrated: StudioUiState = {};
	try {
		const storage = window.localStorage;
		if (storage.getItem('fluxer-studio-mixer-open') != null) {
			migrated.mixerOpen = storage.getItem('fluxer-studio-mixer-open') === '1';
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

function readPendingJournal(): StudioUiState {
	const storage = localStorageOrNull();
	if (storage == null) return {};
	let raw: string | null;
	try {
		raw = storage.getItem(PENDING_JOURNAL_KEY);
	} catch {
		return {};
	}
	if (raw == null) return {};
	journalContents = raw;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.patch)) {
			throw new Error('not a v1 pending journal');
		}
		const patch = sanitizeUiState(parsed.patch);
		if (isEmptyUiState(patch)) return {};
		counters.journalRestored += 1;
		return patch;
	} catch (error) {
		// Corrupt bytes are not guessed at and not deleted here:
		// they stay until a new change journals over them.
		// Forgetting the bytes is what keeps the empty-pending
		// journal sync from clearing them as if they were ours.
		journalContents = null;
		counters.journalCorrupt += 1;
		lastError = `pending journal corrupt: ${errorText(error)}`;
		return {};
	}
}

/** Journal exactly the unconfirmed changes, or clear the journal
 * once none remain — but never clear bytes another window wrote
 * after us. A quota/denied write is named, never silent. */
function syncPendingJournal(): void {
	const storage = localStorageOrNull();
	if (storage == null) return;
	const unconfirmed =
		inFlightPatch == null ? pendingPatch : mergeUiState(inFlightPatch, pendingPatch);
	try {
		if (isEmptyUiState(unconfirmed)) {
			if (journalContents != null && storage.getItem(PENDING_JOURNAL_KEY) === journalContents) {
				storage.removeItem(PENDING_JOURNAL_KEY);
			}
			journalContents = null;
			return;
		}
		const contents = JSON.stringify({version: 1, patch: unconfirmed});
		if (contents === journalContents) return;
		storage.setItem(PENDING_JOURNAL_KEY, contents);
		journalContents = contents;
	} catch (error) {
		counters.journalWriteFailures += 1;
		lastError = `pending journal write failed: ${errorText(error)}`;
	}
}

function ensureSeeded(): void {
	if (seeded) return;
	seeded = true;
	localMigration = readLocalMigration();
	pendingPatch = readPendingJournal();
	if (!isEmptyUiState(pendingPatch)) firstPendingAtMs = Date.now();
	// Startup cache only: the mirror plus any unconfirmed change
	// from the last session. Neither makes the profile known.
	cached = mergeUiState(localMigration, pendingPatch);
	if (!pageHideInstalled) {
		pageHideInstalled = true;
		try {
			window.addEventListener?.('pagehide', () => {
				void flushStudioUiState();
			});
		} catch {
			// No window events (tests): the journal still covers exit.
		}
	}
}

/** Deadline for one IPC call; a settle after it is discarded and
 * counted by the caller-named counter, never adopted late. */
function withDeadline(
	call: Promise<unknown>,
	kind: 'load' | 'write',
): Promise<unknown> {
	return new Promise<unknown>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			if (kind === 'load') counters.loadTimeouts += 1;
			else counters.writeTimeouts += 1;
			reject(new Error(`${kind} timeout after ${STUDIO_UI_STATE_IPC_DEADLINE_MS}ms`));
		}, STUDIO_UI_STATE_IPC_DEADLINE_MS);
		call.then(
			(value) => {
				if (settled) {
					if (kind === 'load') counters.discardedLateLoads += 1;
					else counters.discardedLateWrites += 1;
					return;
				}
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) {
					if (kind === 'load') counters.discardedLateLoads += 1;
					else counters.discardedLateWrites += 1;
					return;
				}
				settled = true;
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(errorText(error)));
			},
		);
	});
}

type ParsedProfile =
	| {known: true; uiState: StudioUiState | null; source: string | null}
	| {known: false; reason: string};

/** Known means a well-formed profile came back. A profile whose
 * uiState is absent is positively absent (migration may run);
 * anything else is unknown and must not be overwritten. */
function parseProfileResponse(raw: unknown): ParsedProfile {
	if (!isRecord(raw)) return {known: false, reason: 'getProfile response is not an object'};
	const profile = 'profile' in raw ? raw.profile : raw;
	if (!isRecord(profile)) return {known: false, reason: 'getProfile profile is not an object'};
	if (!isRecord(profile.settings)) {
		return {known: false, reason: 'getProfile profile has no settings object'};
	}
	const source = typeof raw.source === 'string' ? raw.source : null;
	const uiState = profile.settings.uiState;
	if (uiState == null) return {known: true, uiState: null, source};
	if (!isRecord(uiState)) return {known: false, reason: 'profile uiState is not an object'};
	return {known: true, uiState: sanitizeUiState(uiState), source};
}

function applyKnownProfile(uiState: StudioUiState | null, source: string | null): void {
	loadKnown = true;
	bridgeAbsent = false;
	loadSource = source;
	lastLoadError = null;
	counters.loadsKnown += 1;
	if (uiState == null) {
		// Positively absent: the one case migration may write.
		// Journaled/user changes win over the mirror per field.
		if (!isEmptyUiState(localMigration)) {
			counters.migrations += 1;
			pendingPatch = mergeUiState(localMigration, pendingPatch);
			if (firstPendingAtMs == null) firstPendingAtMs = Date.now();
		}
		cached = mergeUiState(localMigration, pendingPatch);
	} else {
		// The profile is authoritative; only unconfirmed user
		// changes (journal / this session) ride on top of it.
		cached = mergeUiState(uiState, pendingPatch);
	}
	syncPendingJournal();
	scheduleWrite();
}

async function runLoadLoop(): Promise<StudioUiState> {
	for (let attempt = 1; attempt <= STUDIO_UI_STATE_LOAD_ATTEMPTS; attempt += 1) {
		const api = studioApi();
		if (api == null) {
			bridgeAbsent = true;
			return cached ?? {};
		}
		bridgeAbsent = false;
		counters.loadAttempts += 1;
		try {
			if (typeof api.getProfile !== 'function') {
				throw new Error('studio bridge has no getProfile');
			}
			const parsed = parseProfileResponse(await withDeadline(api.getProfile(), 'load'));
			if (!parsed.known) throw new Error(parsed.reason);
			applyKnownProfile(parsed.uiState, parsed.source);
			return cached ?? {};
		} catch (error) {
			counters.loadFailures += 1;
			lastLoadError = errorText(error);
			if (attempt < STUDIO_UI_STATE_LOAD_ATTEMPTS) {
				await new Promise((resolve) => setTimeout(resolve, saveRetryDelayMs(attempt)));
			}
		}
	}
	// Unknown, not empty: callers get the startup cache, writes
	// stay blocked, and a later explicit load/change tries again.
	console.warn('[studio] UI state profile load failed; persisted layout unknown, writes held', {
		error: lastLoadError,
	});
	return cached ?? {};
}

/** Load profile uiState (migrating localStorage only when the
 * profile positively has none). Finite retries per call; a
 * failure resolves with the startup cache and stays unknown. */
export function loadStudioUiState(): Promise<StudioUiState> {
	ensureSeeded();
	if (loadKnown) return Promise.resolve(cached ?? {});
	if (loadPromise != null) return loadPromise;
	if (bridgeAbsent && studioApi() == null) return Promise.resolve(cached ?? {});
	loadEverStarted = true;
	loadPromise = (async () => {
		try {
			return await runLoadLoop();
		} finally {
			loadPromise = null;
		}
	})();
	return loadPromise;
}

export function getStudioUiState(): StudioUiState | null {
	ensureSeeded();
	// Render-path reads start the first load only; they must not
	// restart a failed episode on every render.
	if (!loadEverStarted) void loadStudioUiState();
	return cached;
}

function clearWriteTimer(): void {
	if (writeTimer != null) clearTimeout(writeTimer);
	writeTimer = null;
	writeTimerKind = null;
}

function armWriteTimer(kind: 'debounce' | 'retry', delayMs: number): void {
	clearWriteTimer();
	writeTimerKind = kind;
	writeTimer = setTimeout(() => {
		writeTimer = null;
		writeTimerKind = null;
		void startWriteRun();
	}, delayMs);
}

function scheduleWrite(): void {
	if (isEmptyUiState(pendingPatch) || writeRunPromise != null || writeExhausted) return;
	if (bridgeAbsent && studioApi() == null) return;
	// Backoff is never shortened by newer changes; the armed
	// retry carries the coalesced latest patch.
	if (writeTimerKind === 'retry') return;
	if (firstPendingAtMs == null) firstPendingAtMs = Date.now();
	const elapsed = Date.now() - firstPendingAtMs;
	const wait = Math.max(
		0,
		Math.min(STUDIO_UI_STATE_DEBOUNCE_MS, STUDIO_UI_STATE_MAX_WAIT_MS - elapsed),
	);
	armWriteTimer('debounce', wait);
}

function noteWriteFailure(reason: string): void {
	consecutiveWriteFailures += 1;
	syncPendingJournal();
	// After the journal sync, so a quota error there cannot
	// replace the save failure the user actually needs named.
	lastError = reason;
	if (consecutiveWriteFailures >= STUDIO_UI_STATE_WRITE_ATTEMPTS) {
		writeExhausted = true;
		counters.writeEpisodesExhausted += 1;
		console.warn('[studio] UI state save failed; retries exhausted, change retained', {
			error: reason,
			pending: uiStateFieldNames(pendingPatch),
		});
		return;
	}
	armWriteTimer('retry', saveRetryDelayMs(consecutiveWriteFailures));
}

/** Confirmation, per the main save contract: a returned object
 * that is not `ok: false` and not `persisted: false` (absent
 * flags are the legacy success shape). Returns the failure
 * reason, or null when confirmed. */
function writeFailureReason(raw: unknown): string | null {
	if (!isRecord(raw)) return 'updateProfile response is not an object';
	if (raw.ok === false) {
		return typeof raw.error === 'string' && raw.error !== '' ? raw.error : 'updateProfile ok:false';
	}
	if (raw.persisted === false) {
		return typeof raw.persistError === 'string' && raw.persistError !== ''
			? raw.persistError
			: 'updateProfile persisted:false';
	}
	return null;
}

async function runWrite(): Promise<void> {
	clearWriteTimer();
	if (isEmptyUiState(pendingPatch)) return;
	if (!loadKnown) {
		// Never overwrite a profile we could not read: load first
		// (its own finite episode), then judge.
		await loadStudioUiState();
		if (bridgeAbsent) return;
		if (!loadKnown) {
			counters.writesBlockedLoadUnknown += 1;
			noteWriteFailure(`profile load unknown: ${lastLoadError ?? 'unloaded'}`);
			return;
		}
		if (isEmptyUiState(pendingPatch)) return;
	}
	const api = studioApi();
	if (api == null) {
		bridgeAbsent = true;
		return;
	}
	if (typeof api.updateProfile !== 'function') {
		counters.writeAttempts += 1;
		counters.writeFailures += 1;
		noteWriteFailure('studio bridge has no updateProfile');
		return;
	}
	const snapshot = pendingPatch;
	pendingPatch = {};
	inFlightPatch = snapshot;
	counters.writeAttempts += 1;
	let failure: string | null;
	try {
		failure = writeFailureReason(
			await withDeadline(api.updateProfile({patch: {settings: {uiState: snapshot}}}), 'write'),
		);
	} catch (error) {
		failure = errorText(error);
	}
	inFlightPatch = null;
	if (failure != null) {
		counters.writeFailures += 1;
		// The failed snapshot goes back UNDER anything the user
		// changed while it was in flight.
		pendingPatch = mergeUiState(snapshot, pendingPatch);
		noteWriteFailure(failure);
		return;
	}
	counters.writeSuccesses += 1;
	consecutiveWriteFailures = 0;
	writeExhausted = false;
	lastError = null;
	if (isEmptyUiState(pendingPatch)) firstPendingAtMs = null;
	syncPendingJournal();
	// Changes that arrived in flight are scheduled by
	// startWriteRun once this run has fully cleared.
}

function startWriteRun(): Promise<void> {
	if (writeRunPromise != null) return writeRunPromise;
	writeRunPromise = (async () => {
		try {
			await runWrite();
		} finally {
			writeRunPromise = null;
			// No-op unless a change arrived in flight: a failure
			// already armed its backoff, exhaustion/absence/empty
			// all refuse in scheduleWrite itself.
			scheduleWrite();
		}
	})();
	return writeRunPromise;
}

/** Attempt any unconfirmed change now (pagehide, explicit
 * commit): skips debounce/backoff, and an exhausted episode gets
 * one fresh episode. A run already in flight is joined. */
export async function flushStudioUiState(): Promise<void> {
	ensureSeeded();
	if (writeExhausted && !isEmptyUiState(pendingPatch)) {
		writeExhausted = false;
		consecutiveWriteFailures = 0;
	}
	// Join an in-flight run, then keep flushing while a
	// change that arrived in flight is still pending: flush
	// resolving must mean everything pending at the join was
	// attempted, not left to the debounce timer (pagehide).
	// A failed attempt keeps its backoff/exhaustion
	// discipline and stops the loop.
	while (writeRunPromise != null || !isEmptyUiState(pendingPatch)) {
		if (writeRunPromise == null) clearWriteTimer();
		await startWriteRun();
		if (bridgeAbsent || writeExhausted || consecutiveWriteFailures > 0) return;
	}
}

/** Merge a UI-state change into cache + profile (debounced,
 * journaled until main confirms it). */
export function patchStudioUiState(partial: StudioUiState): void {
	ensureSeeded();
	const change = sanitizeUiState(partial as Record<string, unknown>);
	if (isEmptyUiState(change)) return;
	cached = mergeUiState(cached ?? {}, change);
	if (firstPendingAtMs == null) firstPendingAtMs = Date.now();
	pendingPatch = mergeUiState(pendingPatch, change);
	if (writeExhausted) {
		// A new user change is a new episode; the retained older
		// fields ride along in the same patch.
		writeExhausted = false;
		consecutiveWriteFailures = 0;
	}
	syncPendingJournal();
	scheduleWrite();
}
