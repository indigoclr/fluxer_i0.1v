// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';

async function loadOwner(listShareInputs: (() => Promise<unknown>) | null) {
	vi.resetModules();
	(globalThis as {window?: unknown}).window =
		listShareInputs == null ? {} : {fluxerStudio: {listShareInputs}};
	return import('./ShareInputsEnumeration');
}

afterEach(() => {
	delete (globalThis as {window?: unknown}).window;
	vi.resetModules();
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
		// Settled: a later caller re-enumerates (no stale cache).
		resolveList = () => undefined;
		const again = enumerateShareInputs();
		expect(again).not.toBe(first);
		resolveList({capture: [], render: [], processes: []});
		await again;
		expect(listShareInputs).toHaveBeenCalledTimes(2);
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
