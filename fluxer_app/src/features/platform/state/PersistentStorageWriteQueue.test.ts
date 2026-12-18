// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {PersistentStorageWriteQueue} from './PersistentStorageWriteQueue';

function backend() {
	return {
		kind: 'memory' as const,
		load: vi.fn(async () => new Map()),
		get: vi.fn(async () => null),
		set: vi.fn(async () => undefined),
		delete: vi.fn(async () => undefined),
		clearAllForScope: vi.fn(async () => undefined),
		clearAllExcept: vi.fn(async () => undefined),
		setMany: vi.fn(async () => undefined),
	};
}

describe('PersistentStorageWriteQueue callback exception', () => {
	it('a throwing onCommitted does not strand or falsely fail the rest of the batch', async () => {
		const committed: Array<string> = [];
		const failed: Array<string> = [];
		const queue = new PersistentStorageWriteQueue({
			resolveBackend: () => backend() as never,
			onCommitted: (write) => {
				if (write.key === 'a') throw new Error('listener blew up');
				committed.push(write.key);
			},
			onFailed: (write) => failed.push(write.key),
		});
		queue.enqueue([
			{scope: 's', key: 'a', value: '1'},
			{scope: 's', key: 'b', value: '2'},
		]);
		await queue.flush();
		// Both writes reached the backend: 'b' settles as
		// committed, and neither is reported failed or left
		// outstanding by the callback throw.
		expect(committed).toEqual(['b']);
		expect(failed).toEqual([]);
		expect(queue.hasOutstanding('s', 'a')).toBe(false);
		expect(queue.hasOutstanding('s', 'b')).toBe(false);
		expect(queue.hasFailure('s', 'a')).toBe(false);
	});

	it('a throwing onFailed does not strand the remaining failures', async () => {
		const failed: Array<string> = [];
		const queue = new PersistentStorageWriteQueue({
			resolveBackend: () => {
				throw new Error('no backend');
			},
			onCommitted: () => undefined,
			onFailed: (write) => {
				if (write.key === 'a') throw new Error('listener blew up');
				failed.push(write.key);
			},
		});
		queue.enqueue([
			{scope: 's', key: 'a', value: '1'},
			{scope: 's', key: 'b', value: '2'},
		]);
		await queue.flush();
		expect(failed).toEqual(['b']);
		expect(queue.hasOutstanding('s', 'a')).toBe(false);
		expect(queue.hasOutstanding('s', 'b')).toBe(false);
		expect(queue.hasFailure('s', 'a')).toBe(true);
		expect(queue.hasFailure('s', 'b')).toBe(true);
	});
});
