// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';

import {GlobalKeyHookLease} from './GlobalKeyHookLease';

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return {promise, resolve};
}

describe('GlobalKeyHookLease (exactly-once main refcount)', () => {
	it('concurrent starts acquire once and subscribe once; one stop releases once', async () => {
		const gate = deferred<boolean>();
		const start = vi.fn(() => gate.promise);
		const stop = vi.fn(async () => undefined);
		const onStarted = vi.fn();
		const onStopped = vi.fn();
		const lease = new GlobalKeyHookLease({start, stop, onStarted, onStopped});
		const first = lease.start();
		const second = lease.start();
		gate.resolve(true);
		await expect(first).resolves.toBe(true);
		await expect(second).resolves.toBe(true);
		expect(start).toHaveBeenCalledTimes(1);
		expect(onStarted).toHaveBeenCalledTimes(1);
		await expect(lease.start()).resolves.toBe(true);
		expect(start).toHaveBeenCalledTimes(1);
		lease.stop();
		lease.stop();
		expect(onStopped).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(lease.isStarted).toBe(false);
	});

	it('a stop during the start flight releases the acquired reference and never subscribes', async () => {
		const gate = deferred<boolean>();
		const start = vi.fn(() => gate.promise);
		const stop = vi.fn(async () => undefined);
		const onStarted = vi.fn();
		const lease = new GlobalKeyHookLease({start, stop, onStarted});
		const flight = lease.start();
		lease.stop();
		gate.resolve(true);
		await expect(flight).resolves.toBe(false);
		expect(onStarted).not.toHaveBeenCalled();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(lease.isStarted).toBe(false);
	});

	it('a start after a mid-flight stop queues a fresh flight instead of joining the abandoned one', async () => {
		const gates = [deferred<boolean>(), deferred<boolean>()];
		let call = 0;
		const start = vi.fn(() => gates[call++].promise);
		const stop = vi.fn(async () => undefined);
		const onStarted = vi.fn();
		const lease = new GlobalKeyHookLease({start, stop, onStarted});
		const abandoned = lease.start();
		lease.stop();
		const fresh = lease.start();
		gates[0].resolve(true);
		await expect(abandoned).resolves.toBe(false);
		// The fresh flight starts only after the abandoned
		// reference was released.
		await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
		expect(stop).toHaveBeenCalledTimes(1);
		gates[1].resolve(true);
		await expect(fresh).resolves.toBe(true);
		expect(onStarted).toHaveBeenCalledTimes(1);
		lease.stop();
		expect(stop).toHaveBeenCalledTimes(2);
	});

	it('a failed start acquires nothing, releases nothing, and may retry', async () => {
		const start = vi
			.fn<() => Promise<boolean>>()
			.mockResolvedValueOnce(false)
			.mockRejectedValueOnce(new Error('ipc gone'))
			.mockResolvedValueOnce(true);
		const stop = vi.fn(async () => undefined);
		const onStarted = vi.fn();
		const lease = new GlobalKeyHookLease({start, stop, onStarted});
		await expect(lease.start()).resolves.toBe(false);
		await expect(lease.start()).resolves.toBe(false);
		expect(stop).not.toHaveBeenCalled();
		await expect(lease.start()).resolves.toBe(true);
		expect(onStarted).toHaveBeenCalledTimes(1);
		lease.stop();
		expect(stop).toHaveBeenCalledTimes(1);
	});
});
