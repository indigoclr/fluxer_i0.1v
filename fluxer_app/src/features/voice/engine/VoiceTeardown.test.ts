// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {runBoundedTeardown, withVoiceTimeout} from './VoiceTeardown';

describe('runBoundedTeardown', () => {
	it('clears state after successful teardown', async () => {
		const clear = vi.fn();
		await expect(runBoundedTeardown({timeoutMs: 100, teardown: async () => undefined, clear})).resolves.toBe(
			'completed',
		);
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it('clears state after teardown rejection', async () => {
		const clear = vi.fn();
		const onError = vi.fn();
		await expect(
			runBoundedTeardown({
				timeoutMs: 100,
				teardown: async () => {
					throw new Error('room teardown failed');
				},
				clear,
				onError,
			}),
		).resolves.toBe('failed');
		expect(onError).toHaveBeenCalledTimes(1);
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it('clears state after a synchronous teardown throw', async () => {
		const clear = vi.fn();
		await expect(
			runBoundedTeardown({
				timeoutMs: 100,
				teardown: () => {
					throw new Error('sync failure');
				},
				clear,
			}),
		).resolves.toBe('failed');
		expect(clear).toHaveBeenCalledTimes(1);
	});

	it('times out a hanging teardown, clears once, and late completion cannot clear again', async () => {
		vi.useFakeTimers();
		try {
			let finishTeardown: () => void = () => undefined;
			const clear = vi.fn();
			const onTimeout = vi.fn();
			const result = runBoundedTeardown({
				timeoutMs: 2500,
				teardown: () =>
					new Promise<void>((resolve) => {
						finishTeardown = resolve;
					}),
				clear,
				onTimeout,
			});
			await vi.advanceTimersByTimeAsync(2500);
			await expect(result).resolves.toBe('timeout');
			expect(onTimeout).toHaveBeenCalledTimes(1);
			expect(clear).toHaveBeenCalledTimes(1);
			finishTeardown();
			await vi.advanceTimersByTimeAsync(0);
			expect(clear).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('a late teardown rejection after timeout is observed', async () => {
		vi.useFakeTimers();
		try {
			let rejectTeardown: (error: Error) => void = () => undefined;
			const clear = vi.fn();
			const onError = vi.fn();
			const result = runBoundedTeardown({
				timeoutMs: 10,
				teardown: () =>
					new Promise<void>((_resolve, reject) => {
						rejectTeardown = reject;
					}),
				clear,
				onError,
			});
			await vi.advanceTimersByTimeAsync(10);
			await expect(result).resolves.toBe('timeout');
			rejectTeardown(new Error('late failure'));
			await vi.advanceTimersByTimeAsync(0);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(clear).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('withVoiceTimeout', () => {
	it('rejects a hanging join operation instead of leaving it connecting', async () => {
		vi.useFakeTimers();
		try {
			const result = withVoiceTimeout(new Promise<void>(() => undefined), 1000, 'join timed out');
			const assertion = expect(result).rejects.toThrow('join timed out');
			await vi.advanceTimersByTimeAsync(1000);
			await assertion;
		} finally {
			vi.useRealTimers();
		}
	});
});
