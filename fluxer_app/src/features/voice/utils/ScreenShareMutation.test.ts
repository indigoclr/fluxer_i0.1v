// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	isScreenShareMutationSupersededError,
	isScreenShareMutationTimeoutError,
	ScreenShareMutationScheduler,
	withScreenShareDeadline,
} from './ScreenShareMutation';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, resolve, reject};
}

describe('ScreenShareMutationScheduler', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('runs mutations one at a time in intent order', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const first = deferred<boolean>();
		const order: Array<string> = [];
		const p1 = scheduler.schedule(
			async () => {
				order.push('start-begin');
				const result = await first.promise;
				order.push('start-end');
				return result;
			},
			{kind: 'start', timeoutMs: 10_000},
		);
		const p2 = scheduler.schedule(
			async () => {
				order.push('stop');
				return true;
			},
			{kind: 'stop', timeoutMs: 10_000},
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(order).toEqual(['start-begin']);
		first.resolve(true);
		await expect(p1).resolves.toBe(true);
		await expect(p2).resolves.toBe(true);
		expect(order).toEqual(['start-begin', 'start-end', 'stop']);
	});

	it('superseded pending intent settles explicitly, never as success', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const first = deferred<boolean>();
		const p1 = scheduler.schedule(() => first.promise, {kind: 'start', timeoutMs: 10_000});
		const p2 = scheduler.schedule(async () => true, {kind: 'switch', timeoutMs: 10_000});
		const p3 = scheduler.schedule(async () => true, {kind: 'stop', timeoutMs: 10_000});
		const p2Assertion = expect(p2).rejects.toSatisfy(isScreenShareMutationSupersededError);
		first.resolve(true);
		await p2Assertion;
		await expect(p1).resolves.toBe(true);
		await expect(p3).resolves.toBe(true);
	});

	it('hanging start hits its deadline, unblocks stop, and late success is rolled back', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const rollback = vi.fn(async () => undefined);
		const pStart = scheduler.schedule(() => hanging.promise, {
			kind: 'start',
			timeoutMs: 5_000,
			rollbackLateStart: rollback,
		});
		const startAssertion = expect(pStart).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		await vi.advanceTimersByTimeAsync(5_000);
		await startAssertion;
		// Stop is not blocked by the abandoned start.
		const pStop = scheduler.schedule(async () => true, {kind: 'stop', timeoutMs: 5_000});
		await expect(pStop).resolves.toBe(true);
		// The abandoned start finally publishes: rollback stops it.
		hanging.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(rollback).toHaveBeenCalledTimes(1);
	});

	it('stop queued behind a hanging start runs at the start deadline and wins over late start', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const rollback = vi.fn(async () => undefined);
		const pStart = scheduler.schedule(() => hanging.promise, {
			kind: 'start',
			timeoutMs: 3_000,
			rollbackLateStart: rollback,
		});
		const startAssertion = expect(pStart).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		const stopExecute = vi.fn(async () => true);
		const pStop = scheduler.schedule(stopExecute, {kind: 'stop', timeoutMs: 10_000});
		await vi.advanceTimersByTimeAsync(3_000);
		await startAssertion;
		await expect(pStop).resolves.toBe(true);
		expect(stopExecute).toHaveBeenCalledTimes(1);
		hanging.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(rollback).toHaveBeenCalledTimes(1);
	});

	it('late start success after a newer start intent is not rolled back', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const rollback = vi.fn(async () => undefined);
		const p1 = scheduler.schedule(() => hanging.promise, {
			kind: 'start',
			timeoutMs: 2_000,
			rollbackLateStart: rollback,
		});
		const p1Assertion = expect(p1).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		await vi.advanceTimersByTimeAsync(2_000);
		await p1Assertion;
		const p2 = scheduler.schedule(async () => true, {kind: 'start', timeoutMs: 5_000});
		await expect(p2).resolves.toBe(true);
		hanging.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(rollback).not.toHaveBeenCalled();
	});

	it('pending mutation deadline includes queue wait', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const p1 = scheduler.schedule(() => hanging.promise, {kind: 'start', timeoutMs: 60_000});
		const stopExecute = vi.fn(async () => true);
		const pStop = scheduler.schedule(stopExecute, {kind: 'stop', timeoutMs: 4_000});
		const stopAssertion = expect(pStop).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		await vi.advanceTimersByTimeAsync(4_000);
		await stopAssertion;
		expect(stopExecute).not.toHaveBeenCalled();
		hanging.resolve(false);
		await expect(p1).resolves.toBe(false);
	});

	it('execution failure propagates and frees the scheduler', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const p1 = scheduler.schedule(
			async () => {
				throw new Error('capture failed');
			},
			{kind: 'start', timeoutMs: 5_000},
		);
		await expect(p1).rejects.toThrow('capture failed');
		const p2 = scheduler.schedule(async () => true, {kind: 'stop', timeoutMs: 5_000});
		await expect(p2).resolves.toBe(true);
		expect(scheduler.busy).toBe(false);
	});

	it('generations increase monotonically', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		await scheduler.schedule(async () => true, {kind: 'start', timeoutMs: 5_000});
		const first = scheduler.generation;
		await scheduler.schedule(async () => true, {kind: 'stop', timeoutMs: 5_000});
		expect(scheduler.generation).toBeGreaterThan(first);
	});

	it('rollback failure is reported via onRollbackError, never silent', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const onRollbackError = vi.fn();
		const pStart = scheduler.schedule(() => hanging.promise, {
			kind: 'start',
			timeoutMs: 5_000,
			rollbackLateStart: async () => {
				throw new Error('stop failed');
			},
			onRollbackError,
		});
		const startAssertion = expect(pStart).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		await vi.advanceTimersByTimeAsync(5_000);
		await startAssertion;
		hanging.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(onRollbackError).toHaveBeenCalledTimes(1);
		expect(onRollbackError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
	});

	it('late start with no rollback path is reported, never silent', async () => {
		const scheduler = new ScreenShareMutationScheduler();
		const hanging = deferred<boolean>();
		const onRollbackError = vi.fn();
		const pStart = scheduler.schedule(() => hanging.promise, {
			kind: 'start',
			timeoutMs: 5_000,
			onRollbackError,
		});
		const startAssertion = expect(pStart).rejects.toSatisfy(isScreenShareMutationTimeoutError);
		await vi.advanceTimersByTimeAsync(5_000);
		await startAssertion;
		hanging.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(onRollbackError).toHaveBeenCalledTimes(1);
	});

	it('hop deadline rejects a hanging hop and discards its late result', async () => {
		const hanging = deferred<string>();
		const promise = withScreenShareDeadline(hanging.promise, 1_000, '範囲指定が時間切れになりました。');
		const assertion = expect(promise).rejects.toThrow('範囲指定が時間切れになりました。');
		await vi.advanceTimersByTimeAsync(1_000);
		await assertion;
		hanging.resolve('late');
		await vi.advanceTimersByTimeAsync(0);
	});
});
