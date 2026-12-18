// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

/**
 * UI-state persistence failure discipline: a layout change is
 * confirmed only when main says so, an unread profile is never
 * overwritten, and unconfirmed changes survive backoff,
 * exhaustion and restart. Timing: 400 ms debounce (2 s max
 * wait), load retries at +1 s/+2 s, write backoff 1/2/4/8 s,
 * 5 write attempts per episode, 5 s IPC deadline.
 */

const JOURNAL_KEY = 'fluxer-studio-ui-state-pending-v1';

function memoryStorage(seed: Record<string, string> = {}) {
	const store = new Map(Object.entries(seed));
	const state = {failJournalSet: false};
	return {
		store,
		state,
		get length() {
			return store.size;
		},
		key: (index: number) => [...store.keys()][index] ?? null,
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => {
			if (state.failJournalSet && key === JOURNAL_KEY) throw new Error('QuotaExceededError');
			store.set(key, value);
		},
		removeItem: (key: string) => void store.delete(key),
	};
}

type Storage = ReturnType<typeof memoryStorage>;
type Bridge = {
	getProfile?: ReturnType<typeof vi.fn>;
	updateProfile?: ReturnType<typeof vi.fn>;
};

function profileResponse(uiState?: unknown, source = 'profile') {
	return {profile: {settings: uiState === undefined ? {} : {uiState}}, source, error: null};
}

const OK = {ok: true, profile: {settings: {}}, problems: [], revision: 2, persisted: true};

function bridgeWith(uiState?: unknown): Required<Bridge> {
	return {
		getProfile: vi.fn(async () => profileResponse(uiState)),
		updateProfile: vi.fn(async () => OK),
	};
}

let pageHide: (() => void) | null = null;

async function fresh(storage: Storage, bridge: Bridge | null) {
	vi.resetModules();
	pageHide = null;
	(globalThis as {window?: unknown}).window = {
		localStorage: storage,
		...(bridge == null ? {} : {fluxerStudio: bridge}),
		addEventListener: (type: string, handler: () => void) => {
			if (type === 'pagehide') pageHide = handler;
		},
	};
	return import('./StudioUiState');
}

function writtenPatches(bridge: Required<Bridge>): Array<Record<string, unknown>> {
	return bridge.updateProfile.mock.calls.map(
		(call) => (call[0] as {patch: {settings: {uiState: Record<string, unknown>}}}).patch.settings.uiState,
	);
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	delete (globalThis as {window?: unknown}).window;
});

describe('load', () => {
	it('a known profile is authoritative, sanitized, and never migrated over', async () => {
		const storage = memoryStorage({'fluxer-studio-mixer-open': '0'});
		const bridge = bridgeWith({
			mixerOpen: true,
			discordCollapsedCategories: ['g:c', 7],
			discordDetailsOpen: {a: true, b: 'yes'},
		});
		const mod = await fresh(storage, bridge);
		expect(await mod.loadStudioUiState()).toEqual({
			mixerOpen: true,
			discordCollapsedCategories: ['g:c'],
			discordDetailsOpen: {a: true},
		});
		await advance(5_000);
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({loadState: 'known', loadSource: 'profile'});
	});

	it('migration runs only when uiState is positively absent', async () => {
		const storage = memoryStorage({
			'fluxer-studio-mixer-open': '1',
			'fluxer-discord-collapsed-categories': '["g:c"]',
			'fluxer-discord-details-a': '1',
		});
		const bridge = bridgeWith(undefined);
		const mod = await fresh(storage, bridge);
		await mod.loadStudioUiState();
		await advance(400);
		expect(writtenPatches(bridge)).toEqual([
			{mixerOpen: true, discordCollapsedCategories: ['g:c'], discordDetailsOpen: {a: true}},
		]);
		expect(mod.getStudioUiStateDiagnostics().counters).toMatchObject({migrations: 1, writeSuccesses: 1});
		expect(storage.store.has(JOURNAL_KEY)).toBe(false);
	});

	it('a failed read stays unknown: no migration clobber, later recovery adopts the profile', async () => {
		const storage = memoryStorage({'fluxer-studio-mixer-open': '0'});
		const bridge = bridgeWith({mixerOpen: true});
		bridge.getProfile.mockRejectedValue(new Error('IPC channel gone'));
		const mod = await fresh(storage, bridge);
		const loading = mod.loadStudioUiState();
		await advance(3_000); // attempts at 0 / +1 s / +2 s
		expect(await loading).toEqual({mixerOpen: false}); // startup cache only
		await advance(10_000);
		expect(bridge.getProfile).toHaveBeenCalledTimes(3); // finite
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({
			loadState: 'unknown',
			lastLoadError: 'IPC channel gone',
		});
		// Render-path reads do not restart the failed episode.
		mod.getStudioUiState();
		await advance(5_000);
		expect(bridge.getProfile).toHaveBeenCalledTimes(3);
		bridge.getProfile.mockImplementation(async () => profileResponse({mixerOpen: true}));
		expect(await mod.loadStudioUiState()).toEqual({mixerOpen: true});
		await advance(5_000);
		expect(bridge.updateProfile).not.toHaveBeenCalled(); // stale mirror never pushed
	});

	it('malformed responses are unknown; a main-reported backup is known', async () => {
		const bridge = bridgeWith();
		bridge.getProfile.mockImplementation(async () => profileResponse('corrupt-shape'));
		const mod = await fresh(memoryStorage(), bridge);
		const loading = mod.loadStudioUiState();
		await advance(3_000);
		await loading;
		expect(mod.getStudioUiStateDiagnostics().loadState).toBe('unknown');
		expect(bridge.updateProfile).not.toHaveBeenCalled();

		// Disk corruption is main-owned (quarantine + .bak); the
		// well-formed backup it reports is known, source named.
		const backup = bridgeWith();
		backup.getProfile.mockImplementation(async () => profileResponse({mixerOpen: true}, 'backup'));
		const mod2 = await fresh(memoryStorage(), backup);
		expect(await mod2.loadStudioUiState()).toEqual({mixerOpen: true});
		expect(mod2.getStudioUiStateDiagnostics()).toMatchObject({loadState: 'known', loadSource: 'backup'});
	});

	it('a hung load hits its deadline and the next attempt can succeed', async () => {
		const bridge = bridgeWith({mixerOpen: true});
		bridge.getProfile.mockImplementationOnce(() => new Promise(() => undefined));
		const mod = await fresh(memoryStorage(), bridge);
		const loading = mod.loadStudioUiState();
		await advance(5_000 + 1_000);
		expect(await loading).toEqual({mixerOpen: true});
		expect(mod.getStudioUiStateDiagnostics().counters).toMatchObject({
			loadTimeouts: 1,
			loadFailures: 1,
			loadsKnown: 1,
		});
	});

	it('a change made before load neither blocks the load nor loses profile details', async () => {
		const bridge = bridgeWith({mixerOpen: true, discordDetailsOpen: {old: true}});
		const mod = await fresh(memoryStorage(), bridge);
		mod.patchStudioUiState({discordDetailsOpen: {fresh: true}});
		expect(await mod.loadStudioUiState()).toEqual({
			mixerOpen: true,
			discordDetailsOpen: {old: true, fresh: true},
		});
		await advance(400);
		expect(writtenPatches(bridge)).toEqual([{discordDetailsOpen: {fresh: true}}]);
	});
});

describe('write confirmation', () => {
	it('resolved ok:false is not saved: retained, journaled, coalesced backoff, then confirmed', async () => {
		const storage = memoryStorage();
		const bridge = bridgeWith({});
		bridge.updateProfile.mockImplementationOnce(async () => ({
			ok: false,
			error: 'profile is not available',
			persisted: false,
		}));
		const mod = await fresh(storage, bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		await advance(400);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(1);
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({
			pendingFields: ['mixerOpen'],
			lastError: 'profile is not available',
		});
		expect(JSON.parse(storage.store.get(JOURNAL_KEY) ?? '{}')).toEqual({
			version: 1,
			patch: {mixerOpen: true},
		});
		// A newer change coalesces but never shortens the backoff.
		mod.patchStudioUiState({discordDetailsOpen: {a: true}});
		await advance(999);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(1);
		await advance(1);
		expect(writtenPatches(bridge)[1]).toEqual({mixerOpen: true, discordDetailsOpen: {a: true}});
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({pendingFields: [], lastError: null});
		expect(storage.store.has(JOURNAL_KEY)).toBe(false);
	});

	it('rejection, persisted:false and an empty response are all unconfirmed', async () => {
		const bridge = bridgeWith({});
		bridge.updateProfile
			.mockRejectedValueOnce(new Error('IPC gone'))
			.mockImplementationOnce(async () => ({ok: true, persisted: false, persistError: 'ENOSPC'}))
			.mockImplementationOnce(async () => undefined);
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({discordCollapsedCategories: []}); // [] is a real change
		await advance(400 + 1_000 + 2_000);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(3);
		expect(mod.getStudioUiStateDiagnostics().pendingFields).toEqual(['collapsedCategories']);
		await advance(4_000);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(4);
		expect(mod.getStudioUiStateDiagnostics().counters).toMatchObject({
			writeAttempts: 4,
			writeFailures: 3,
			writeSuccesses: 1,
		});
	});

	it('a write held by an unknown profile lands after the profile is read', async () => {
		const bridge = bridgeWith({mixerOpen: false, discordDetailsOpen: {old: true}});
		bridge.getProfile
			.mockRejectedValueOnce(new Error('down'))
			.mockRejectedValueOnce(new Error('down'))
			.mockRejectedValueOnce(new Error('down'));
		const mod = await fresh(memoryStorage(), bridge);
		mod.patchStudioUiState({mixerOpen: true});
		await advance(400 + 3_000); // debounce, then the failed load episode
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		expect(mod.getStudioUiStateDiagnostics().counters.writesBlockedLoadUnknown).toBe(1);
		await advance(1_000); // write backoff; load now succeeds first
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: true}]);
		expect(mod.getStudioUiState()).toEqual({mixerOpen: true, discordDetailsOpen: {old: true}});
	});

	it('rapid toggles coalesce into one write, bounded by the max wait', async () => {
		const bridge = bridgeWith({});
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		for (let step = 0; step < 8; step += 1) {
			mod.patchStudioUiState({discordDetailsOpen: {[`k${step}`]: true}});
			await advance(300);
		}
		// Toggles every 300 ms: the 2 s max wait fired
		// despite the debounce never going quiet.
		expect(bridge.updateProfile).toHaveBeenCalledTimes(1);
		await advance(400);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(2); // the tail toggle
		const all = Object.assign({}, ...writtenPatches(bridge).map((p) => p.discordDetailsOpen));
		expect(Object.keys(all)).toHaveLength(8);
	});

	it('a failed in-flight snapshot returns under newer changes', async () => {
		const bridge = bridgeWith({});
		let rejectWrite: (error: Error) => void = () => undefined;
		bridge.updateProfile.mockImplementationOnce(
			() => new Promise((_resolve, reject) => (rejectWrite = reject)),
		);
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true, discordDetailsOpen: {a: true}});
		await advance(400);
		expect(mod.getStudioUiStateDiagnostics().inFlight).toBe(true);
		mod.patchStudioUiState({mixerOpen: false});
		rejectWrite(new Error('dropped'));
		await advance(0);
		await advance(1_000);
		expect(writtenPatches(bridge)[1]).toEqual({mixerOpen: false, discordDetailsOpen: {a: true}});
	});

	it('changes during a successful flight are the next write, not lost or doubled', async () => {
		const bridge = bridgeWith({});
		let resolveWrite: (value: unknown) => void = () => undefined;
		bridge.updateProfile.mockImplementationOnce(() => new Promise((resolve) => (resolveWrite = resolve)));
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		await advance(400);
		mod.patchStudioUiState({discordDetailsOpen: {a: true}});
		resolveWrite(OK);
		await advance(0);
		await advance(400);
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: true}, {discordDetailsOpen: {a: true}}]);
	});

	it('a hung write times out, its late settle is discarded, the retry confirms', async () => {
		const bridge = bridgeWith({});
		let resolveWrite: (value: unknown) => void = () => undefined;
		bridge.updateProfile.mockImplementationOnce(() => new Promise((resolve) => (resolveWrite = resolve)));
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		await advance(400 + 5_000);
		expect(mod.getStudioUiStateDiagnostics().counters.writeTimeouts).toBe(1);
		expect(mod.getStudioUiStateDiagnostics().pendingFields).toEqual(['mixerOpen']);
		resolveWrite(OK); // late: not adopted as confirmation
		await advance(0);
		expect(mod.getStudioUiStateDiagnostics().counters).toMatchObject({
			discardedLateWrites: 1,
			writeSuccesses: 0,
		});
		await advance(1_000);
		expect(mod.getStudioUiStateDiagnostics().counters.writeSuccesses).toBe(1);
	});

	it('retries are finite: exhaustion retains, a new change starts a fresh episode', async () => {
		const storage = memoryStorage();
		const bridge = bridgeWith({});
		bridge.updateProfile.mockRejectedValue(new Error('read-only folder'));
		const mod = await fresh(storage, bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		await advance(60_000);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(5);
		await advance(60_000);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(5); // no infinite retry
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({
			exhausted: true,
			pendingFields: ['mixerOpen'],
			lastError: 'read-only folder',
		});
		expect(storage.store.has(JOURNAL_KEY)).toBe(true);
		bridge.updateProfile.mockImplementation(async () => OK);
		mod.patchStudioUiState({discordDetailsOpen: {a: true}});
		await advance(400);
		expect(writtenPatches(bridge)[5]).toEqual({mixerOpen: true, discordDetailsOpen: {a: true}});
		expect(mod.getStudioUiStateDiagnostics().exhausted).toBe(false);
	});

	it('pagehide flushes the debounce at once; module state needs no component', async () => {
		const bridge = bridgeWith({});
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		pageHide?.();
		await advance(0);
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: true}]);
	});

	it('an empty patch is a no-op and a missing updateProfile is named', async () => {
		const bridge = bridgeWith({});
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({});
		mod.patchStudioUiState({discordDetailsOpen: {}});
		await advance(5_000);
		expect(bridge.updateProfile).not.toHaveBeenCalled();

		const old = {getProfile: vi.fn(async () => profileResponse({}))};
		const mod2 = await fresh(memoryStorage(), old);
		await mod2.loadStudioUiState();
		mod2.patchStudioUiState({mixerOpen: true});
		await advance(400);
		expect(mod2.getStudioUiStateDiagnostics()).toMatchObject({
			pendingFields: ['mixerOpen'],
			lastError: 'studio bridge has no updateProfile',
		});
	});
});

describe('journal and absence', () => {
	it('an unconfirmed change replays after restart instead of reverting', async () => {
		const storage = memoryStorage();
		const first = bridgeWith({mixerOpen: false});
		first.updateProfile.mockRejectedValue(new Error('gone'));
		const mod = await fresh(storage, first);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		await advance(400); // failed, in backoff — then the app quits

		const second = bridgeWith({mixerOpen: false, discordDetailsOpen: {old: true}});
		const restarted = await fresh(storage, second);
		expect(await restarted.loadStudioUiState()).toEqual({
			mixerOpen: true,
			discordDetailsOpen: {old: true},
		});
		await advance(400);
		expect(writtenPatches(second)).toEqual([{mixerOpen: true}]);
		expect(restarted.getStudioUiStateDiagnostics().counters.journalRestored).toBe(1);
		expect(storage.store.has(JOURNAL_KEY)).toBe(false);
	});

	it('a corrupt journal is counted and left until a new change journals over it', async () => {
		const storage = memoryStorage({[JOURNAL_KEY]: '{not json'});
		const bridge = bridgeWith({mixerOpen: false});
		const mod = await fresh(storage, bridge);
		expect(await mod.loadStudioUiState()).toEqual({mixerOpen: false});
		await advance(5_000);
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		expect(storage.store.get(JOURNAL_KEY)).toBe('{not json');
		expect(mod.getStudioUiStateDiagnostics().counters.journalCorrupt).toBe(1);
		mod.patchStudioUiState({mixerOpen: true});
		expect(JSON.parse(storage.store.get(JOURNAL_KEY) ?? '{}').patch).toEqual({mixerOpen: true});
	});

	it('journal quota failure is named and the in-memory patch still lands', async () => {
		const storage = memoryStorage();
		storage.state.failJournalSet = true;
		const bridge = bridgeWith({});
		const mod = await fresh(storage, bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		expect(mod.getStudioUiStateDiagnostics().counters.journalWriteFailures).toBeGreaterThan(0);
		expect(mod.getStudioUiStateDiagnostics().lastError).toContain('QuotaExceededError');
		await advance(400);
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: true}]);
	});

	it("confirmation never clears another window's journal", async () => {
		const storage = memoryStorage();
		const bridge = bridgeWith({});
		const mod = await fresh(storage, bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		const other = JSON.stringify({version: 1, patch: {discordDetailsOpen: {x: true}}});
		storage.store.set(JOURNAL_KEY, other);
		await advance(400);
		expect(mod.getStudioUiStateDiagnostics().counters.writeSuccesses).toBe(1);
		expect(storage.store.get(JOURNAL_KEY)).toBe(other);
	});

	it('no bridge is a named state with no timers; a later bridge is picked up', async () => {
		const storage = memoryStorage({'fluxer-studio-mixer-open': '1'});
		const mod = await fresh(storage, null);
		expect(await mod.loadStudioUiState()).toEqual({mixerOpen: true});
		mod.patchStudioUiState({mixerOpen: false});
		await advance(60_000);
		expect(mod.getStudioUiStateDiagnostics()).toMatchObject({
			loadState: 'bridge-absent',
			pendingFields: ['mixerOpen'],
		});
		expect(mod.getStudioUiStateDiagnostics().counters).toMatchObject({
			loadFailures: 0,
			writeFailures: 0,
		});
		const bridge = bridgeWith({mixerOpen: true});
		(window as {fluxerStudio?: unknown}).fluxerStudio = bridge;
		mod.patchStudioUiState({discordDetailsOpen: {a: true}});
		await advance(400);
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: false, discordDetailsOpen: {a: true}}]);
	});

	it('diagnostics name fields and reasons, never layout values', async () => {
		const bridge = bridgeWith({});
		bridge.updateProfile.mockRejectedValue(new Error('read-only folder'));
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({discordCollapsedCategories: ['guild-123:cat-456']});
		await advance(400);
		const line = mod.formatStudioUiStateDiagnostics();
		expect(line).toContain('未確認=collapsedCategories');
		expect(line).toContain('read-only folder');
		expect(line).not.toContain('guild-123');
	});
});

describe('flush joining an in-flight write', () => {
	it('flush also attempts a change that arrived while the joined write was in flight', async () => {
		const bridge = bridgeWith({});
		let resolveWrite: ((value: unknown) => void) | null = null;
		bridge.updateProfile.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveWrite = resolve;
				}),
		);
		const mod = await fresh(memoryStorage(), bridge);
		await mod.loadStudioUiState();
		mod.patchStudioUiState({mixerOpen: true});
		const first = mod.flushStudioUiState();
		await advance(0);
		expect(bridge.updateProfile).toHaveBeenCalledTimes(1);
		mod.patchStudioUiState({discordDetailsOpen: {a: true}});
		const joined = mod.flushStudioUiState();
		resolveWrite?.(OK);
		await first;
		await joined;
		// Flush means attempt now: the in-flight arrival must
		// not be left to the debounce timer after flush
		// resolved (pagehide relies on this).
		expect(writtenPatches(bridge)).toEqual([{mixerOpen: true}, {discordDetailsOpen: {a: true}}]);
		expect(mod.getStudioUiStateDiagnostics().pendingFields).toEqual([]);
	});
});
