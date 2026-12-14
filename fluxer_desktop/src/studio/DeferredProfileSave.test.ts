// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
import {DeferredProfileSave, saveRetryDelayMs} from '@electron/studio/DeferredProfileSave';

describe('DeferredProfileSave retry backoff', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('retry delay doubles and caps at 30 s', () => {
		expect(saveRetryDelayMs(1)).toBe(1000);
		expect(saveRetryDelayMs(2)).toBe(2000);
		expect(saveRetryDelayMs(3)).toBe(4000);
		expect(saveRetryDelayMs(10)).toBe(30_000);
	});

	it('failed persist retries with exponential backoff; success clears', () => {
		vi.useFakeTimers();
		let attempts = 0;
		const saver = new DeferredProfileSave<{revision: number}>({
			delayMs: 100, maxWaitMs: 30_000,
			persist: (profile) => {
				attempts += 1;
				if (attempts < 3) throw new Error('disk busy');
				return profile;
			},
		});
		saver.schedule({revision: 1});
		vi.advanceTimersByTime(100);
		expect(attempts).toBe(1);
		expect(saver.pending).toEqual({revision: 1});
		expect(saver.failureCount).toBe(1);
		// First retry after 1 s, not immediately.
		vi.advanceTimersByTime(999);
		expect(attempts).toBe(1);
		vi.advanceTimersByTime(1);
		expect(attempts).toBe(2);
		expect(saver.failureCount).toBe(2);
		// Second retry after 2 s; succeeds and clears state.
		vi.advanceTimersByTime(2000);
		expect(attempts).toBe(3);
		expect(saver.pending).toBeNull();
		expect(saver.failureCount).toBe(0);
		expect(saver.lastError).toBeNull();
	});

	it('explicit flush failure arms the retry and rethrows the original error', () => {
		vi.useFakeTimers();
		let attempts = 0;
		const saver = new DeferredProfileSave<{revision: number}>({
			delayMs: 100, maxWaitMs: 30_000,
			persist: (profile) => {
				attempts += 1;
				if (attempts === 1) throw new Error('read-only folder');
				return profile;
			},
		});
		saver.schedule({revision: 2});
		expect(() => saver.flush()).toThrow('read-only folder');
		expect(saver.pending).toEqual({revision: 2});
		vi.advanceTimersByTime(1000);
		expect(attempts).toBe(2);
		expect(saver.pending).toBeNull();
		expect(saver.failureCount).toBe(0);
	});
});
