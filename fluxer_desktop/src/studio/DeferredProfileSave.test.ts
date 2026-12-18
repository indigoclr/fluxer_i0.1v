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

	it('scheduling newer edits during backoff does not cancel or shorten the retry', () => {
		vi.useFakeTimers();
		let attempts = 0;
		const persisted: Array<number> = [];
		const saver = new DeferredProfileSave<{revision: number}>({
			delayMs: 100, maxWaitMs: 30_000,
			persist: (profile) => {
				attempts += 1;
				if (attempts < 7) throw new Error('disk busy');
				persisted.push(profile.revision);
				return profile;
			},
		});
		saver.schedule({revision: 1});
		vi.advanceTimersByTime(100);
		expect(attempts).toBe(1);
		expect(saver.failureCount).toBe(1);
		// Drag ticks keep scheduling every 80 ms while the disk
		// write keeps failing: no extra persist attempt may fire
		// before the 1 s backoff elapses.
		for (let tick = 0; tick < 10; tick += 1) {
			saver.schedule({revision: 2 + tick});
			vi.advanceTimersByTime(80);
		}
		expect(attempts).toBe(1);
		// Retry lands 1 s after the failure.
		vi.advanceTimersByTime(200);
		expect(attempts).toBe(2);
		expect(saver.failureCount).toBe(2);
		// Ride the backoff ladder (2/4/8/16 s) past maxWait.
		vi.advanceTimersByTime(2000 + 4000 + 8000 + 16000);
		expect(attempts).toBe(6);
		// Now past maxWait with a 30 s capped retry armed:
		// scheduling must not compute a 0 ms wait and flush
		// per tick (the old tight loop).
		for (let tick = 0; tick < 10; tick += 1) {
			saver.schedule({revision: 100 + tick});
			vi.advanceTimersByTime(80);
		}
		expect(attempts).toBe(6);
		// The capped retry flushes the latest pending edit, not
		// the one that first failed, and clears the failure state.
		vi.advanceTimersByTime(30_000 - 800);
		expect(attempts).toBe(7);
		expect(persisted).toEqual([109]);
		expect(saver.pending).toBeNull();
		expect(saver.failureCount).toBe(0);
	});

	it('retry interval stays capped at 30 s across repeated failures and schedules', () => {
		vi.useFakeTimers();
		let attempts = 0;
		const saver = new DeferredProfileSave<{revision: number}>({
			delayMs: 100, maxWaitMs: 30_000,
			persist: () => {
				attempts += 1;
				throw new Error('read-only folder');
			},
		});
		saver.schedule({revision: 1});
		vi.advanceTimersByTime(100);
		// 1, 2, 4, 8, 16, then 30 s cap: one attempt per interval
		// even though a schedule lands inside every interval.
		for (const delay of [1000, 2000, 4000, 8000, 16000, 30_000, 30_000]) {
			const before = attempts;
			saver.schedule({revision: before});
			vi.advanceTimersByTime(delay - 1);
			expect(attempts).toBe(before);
			vi.advanceTimersByTime(1);
			expect(attempts).toBe(before + 1);
		}
		expect(saver.pending).not.toBeNull();
	});
});

describe('DeferredProfileSave reentrant schedule', () => {
	it('an edit scheduled from inside persist is not wiped by the outer success', () => {
		vi.useFakeTimers();
		const persisted: Array<number> = [];
		let saver: DeferredProfileSave<{revision: number}>;
		saver = new DeferredProfileSave<{revision: number}>({
			delayMs: 100, maxWaitMs: 30_000,
			persist: (profile) => {
				persisted.push(profile.revision);
				if (profile.revision === 1) saver.schedule({revision: 2});
				return profile;
			},
		});
		saver.schedule({revision: 1});
		vi.advanceTimersByTime(100);
		expect(persisted).toEqual([1]);
		expect(saver.pending).toEqual({revision: 2});
		vi.advanceTimersByTime(100);
		expect(persisted).toEqual([1, 2]);
		expect(saver.pending).toBeNull();
	});
});
