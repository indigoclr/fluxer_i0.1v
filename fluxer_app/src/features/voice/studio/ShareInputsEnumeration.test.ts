// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';

async function loadOwner(listShareInputs: (() => Promise<unknown>) | null) {
	vi.resetModules();
	(globalThis as {window?: unknown}).window = listShareInputs == null ? {} : {fluxerStudio: {listShareInputs}};
	return import('./ShareInputsEnumeration');
}

afterEach(() => {
	delete (globalThis as {window?: unknown}).window;
	vi.resetModules();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('enumerateShareInputs (single enumeration owner)', () => {
	it('concurrent callers share one in-flight enumeration', async () => {
		let resolveList: (value: unknown) => void = () => undefined;
		const listShareInputs = vi.fn(
			() =>
				new Promise<unknown>((resolve) => {
					resolveList = resolve;
				}),
		);
		const {enumerateShareInputs} = await loadOwner(listShareInputs);
		const first = enumerateShareInputs();
		const second = enumerateShareInputs();
		const third = enumerateShareInputs();
		expect(second).toBe(first);
		expect(third).toBe(first);
		resolveList({capture: [{id: 'c1', name: 'Mic'}], render: [], processes: []});
		const result = await first;
		expect(listShareInputs).toHaveBeenCalledTimes(1);
		expect(result.error).toBeNull();
		expect(result.raw?.capture).toEqual([{id: 'c1', name: 'Mic'}]);
	});

	it('sequential mounts share the settled success briefly, explicit detect re-enumerates', async () => {
		let now = 1_000_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now);
		const listShareInputs = vi
			.fn()
			.mockResolvedValueOnce({capture: [{id: 'c1', name: 'Mic'}], render: [], processes: []})
			.mockResolvedValueOnce({
				capture: [
					{id: 'c1', name: 'Mic'},
					{id: 'c2', name: 'New Mic'},
				],
				render: [],
				processes: [],
			})
			.mockResolvedValue({capture: [], render: [], processes: []});
		const {enumerateShareInputs, SHARE_INPUTS_SUCCESS_CACHE_MS} = await loadOwner(listShareInputs);
		const first = await enumerateShareInputs();
		// A second surface mounting right after reuses the one
		// result instead of enumerating again.
		const second = await enumerateShareInputs();
		expect(second).toBe(first);
		expect(listShareInputs).toHaveBeenCalledTimes(1);
		// Explicit I/O detect always re-enumerates, so a newly
		// plugged device is never hidden by the shared result.
		const forced = await enumerateShareInputs({force: true});
		expect(listShareInputs).toHaveBeenCalledTimes(2);
		expect(forced.raw?.capture).toHaveLength(2);
		// After the short success TTL a plain mount re-enumerates
		// on its own (new devices are not missed indefinitely).
		now += SHARE_INPUTS_SUCCESS_CACHE_MS + 1;
		await enumerateShareInputs();
		expect(listShareInputs).toHaveBeenCalledTimes(3);
	});

	it('sequential mounts share one failure instead of re-enumerating per surface', async () => {
		let now = 2_000_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now);
		const listShareInputs = vi
			.fn()
			.mockRejectedValueOnce(new Error('engine down'))
			.mockResolvedValue({capture: [{id: 'c1', name: 'Mic'}], render: [], processes: []});
		const {enumerateShareInputs, SHARE_INPUTS_FAILURE_CACHE_MS} = await loadOwner(listShareInputs);
		const first = await enumerateShareInputs();
		expect(first.error).toContain('engine down');
		// Fixed strip / additional strip / share picker mounting
		// in sequence all see the same one failure object; the
		// bridge is not hit again per surface.
		const second = await enumerateShareInputs();
		const third = await enumerateShareInputs();
		expect(second).toBe(first);
		expect(third).toBe(first);
		expect(listShareInputs).toHaveBeenCalledTimes(1);
		// Explicit I/O detect retries immediately despite the
		// shared failure.
		const forced = await enumerateShareInputs({force: true});
		expect(listShareInputs).toHaveBeenCalledTimes(2);
		expect(forced.error).toBeNull();
		expect(forced.raw?.capture).toEqual([{id: 'c1', name: 'Mic'}]);
		// And a plain mount after the failure TTL would have
		// retried on its own as well.
		now += SHARE_INPUTS_FAILURE_CACHE_MS + 1;
		await enumerateShareInputs();
		expect(listShareInputs).toHaveBeenCalledTimes(3);
	});

	it('a hung enumeration times out into the one error and does not poison later calls', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		let resolveHung: (value: unknown) => void = () => undefined;
		const listShareInputs = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<unknown>((resolve) => {
						resolveHung = resolve;
					}),
			)
			.mockResolvedValue({capture: [{id: 'c1', name: 'Mic'}], render: [], processes: []});
		const {enumerateShareInputs, SHARE_INPUTS_ENUMERATION_TIMEOUT_MS} = await loadOwner(listShareInputs);
		const hung = enumerateShareInputs();
		// Concurrent callers (even explicit detect) join the one
		// flight instead of starting parallel enumerations.
		expect(enumerateShareInputs({force: true})).toBe(hung);
		await vi.advanceTimersByTimeAsync(SHARE_INPUTS_ENUMERATION_TIMEOUT_MS);
		const timedOut = await hung;
		expect(timedOut.raw).toBeNull();
		expect(timedOut.error).toContain('タイムアウト');
		// Explicit detect after the timeout re-enumerates: the
		// hung flight does not block recovery forever.
		const recovered = await enumerateShareInputs({force: true});
		expect(listShareInputs).toHaveBeenCalledTimes(2);
		expect(recovered.error).toBeNull();
		expect(recovered.raw?.capture).toEqual([{id: 'c1', name: 'Mic'}]);
		// The hung call resolving late must not overwrite the
		// newer settled result (generation check).
		resolveHung({capture: [{id: 'stale', name: 'Stale Mic'}], render: [], processes: []});
		await Promise.resolve();
		const after = await enumerateShareInputs();
		expect(after).toBe(recovered);
		expect(listShareInputs).toHaveBeenCalledTimes(2);
	});


	it('api disappearing supersedes a hung flight; the same bridge returning enumerates fresh', async () => {
		let resolveHung: (value: unknown) => void = () => undefined;
		const listShareInputs = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<unknown>((resolve) => {
						resolveHung = resolve;
					}),
			)
			.mockResolvedValue({capture: [{id: 'c1', name: 'Mic'}], render: [], processes: []});
		const {enumerateShareInputs} = await loadOwner(listShareInputs);
		const hung = enumerateShareInputs();
		// Bridge disappears mid-flight: explicit api-null result,
		// and the hung flight is superseded.
		(globalThis as {window?: unknown}).window = {};
		const missing = await enumerateShareInputs();
		expect(missing.error).toContain('入力一覧APIを利用できません');
		// The same bridge object returns: it must enumerate fresh,
		// never rejoin the superseded hung flight.
		(globalThis as {window?: unknown}).window = {fluxerStudio: {listShareInputs}};
		const fresh = enumerateShareInputs({force: true});
		expect(fresh).not.toBe(hung);
		const recovered = await fresh;
		expect(listShareInputs).toHaveBeenCalledTimes(2);
		expect(recovered.error).toBeNull();
		// The superseded flight resolving late must not overwrite
		// the newer settled result or leave a settled flight in
		// the single-flight slot.
		resolveHung({capture: [{id: 'stale', name: 'Stale Mic'}], render: [], processes: []});
		await hung;
		const after = await enumerateShareInputs();
		expect(after).toBe(recovered);
		const forced = await enumerateShareInputs({force: true});
		expect(listShareInputs).toHaveBeenCalledTimes(3);
		expect(forced.error).toBeNull();
	});

	it('bridge replacement supersedes a hung flight; its late settle clears nothing newer', async () => {
		let resolveHung: (value: unknown) => void = () => undefined;
		const oldList = vi.fn(
			() =>
				new Promise<unknown>((resolve) => {
					resolveHung = resolve;
				}),
		);
		const newList = vi.fn(async () => ({capture: [{id: 'c2', name: 'New Mic'}], render: [], processes: []}));
		const {enumerateShareInputs} = await loadOwner(oldList);
		const hung = enumerateShareInputs();
		(globalThis as {window?: unknown}).window = {fluxerStudio: {listShareInputs: newList}};
		const fresh = enumerateShareInputs();
		expect(fresh).not.toBe(hung);
		const recovered = await fresh;
		expect(recovered.raw?.capture).toEqual([{id: 'c2', name: 'New Mic'}]);
		resolveHung({capture: [{id: 'stale', name: 'Stale Mic'}], render: [], processes: []});
		await hung;
		// Settled result is still the new bridge's, and an
		// explicit detect re-enumerates instead of joining a
		// settled superseded flight.
		expect(await enumerateShareInputs()).toBe(recovered);
		await enumerateShareInputs({force: true});
		expect(newList).toHaveBeenCalledTimes(2);
		expect(oldList).toHaveBeenCalledTimes(1);
	});

	it('normalizes bridge-missing, payload error and thrown error once', async () => {
		const missing = await loadOwner(null);
		const missingResult = await missing.enumerateShareInputs();
		expect(missingResult.raw).toBeNull();
		expect(missingResult.error).toContain('入力一覧APIを利用できません');

		const payload = await loadOwner(async () => ({capture: [], error: 'engine down'}));
		const payloadResult = await payload.enumerateShareInputs();
		expect(payloadResult.error).toBe('engine down');
		expect(payloadResult.raw?.capture).toEqual([]);

		const thrown = await loadOwner(async () => {
			throw new Error('ipc closed');
		});
		const thrownResult = await thrown.enumerateShareInputs();
		expect(thrownResult.raw).toBeNull();
		expect(thrownResult.error).toContain('ipc closed');
	});

	it('partial failure keeps the lists alongside the one error', async () => {
		const {enumerateShareInputs} = await loadOwner(async () => ({
			capture: [{id: 'c1', name: 'Mic'}],
			error: 'process list failed',
		}));
		const result = await enumerateShareInputs();
		expect(result.error).toBe('process list failed');
		expect(result.raw?.capture).toEqual([{id: 'c1', name: 'Mic'}]);
	});
});
