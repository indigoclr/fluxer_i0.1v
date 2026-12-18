// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {Queue} from './ListQueue';

class ManualQueue extends Queue<string> {
	readonly started: Array<string> = [];
	private readonly completions = new Map<
		string,
		(retry: {retryAfter?: number} | null, result?: void, error?: unknown) => void
	>();

	protected drain(
		message: string,
		complete: (retry: {retryAfter?: number} | null, result?: void, error?: unknown) => void,
	): undefined {
		this.started.push(message);
		this.completions.set(message, complete);
		return undefined;
	}

	complete(message: string): void {
		this.completions.get(message)?.(null);
	}
}

describe('Queue clear during drain', () => {
	it('clearing queued entries does not start a parallel drain', async () => {
		vi.useFakeTimers();
		try {
			const queue = new ManualQueue();
			queue.enqueue('a', () => undefined);
			queue.enqueue('b', () => undefined);
			expect(queue.started).toEqual(['a']);
			queue.clear();
			queue.enqueue('c', () => undefined);
			// 'a' is still draining: serial invariant says 'c'
			// must wait for its completion, not run beside it.
			expect(queue.started).toEqual(['a']);
			queue.complete('a');
			vi.advanceTimersByTime(0);
			expect(queue.started).toEqual(['a', 'c']);
			queue.complete('c');
		} finally {
			vi.useRealTimers();
		}
	});
});
