// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ReadStateAckQueue} from './ReadStateAckQueue';

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, resolve, reject};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

function createQueue(postAckEntries: ReturnType<typeof vi.fn>) {
	const states = new Map<string, {ackMessageId: string | null; inFlightAckMessageId: string | null}>();
	return new ReadStateAckQueue({
		isPreviewChannel: () => false,
		currentUserId: () => 'user-1',
		getState: (channelId) => {
			let state = states.get(channelId);
			if (!state) {
				state = {ackMessageId: null, inFlightAckMessageId: null};
				states.set(channelId, state);
			}
			return state;
		},
		postAckEntries,
		applyResponse: vi.fn(),
		reportError: vi.fn(),
	});
}

describe('ReadStateAckQueue flush terminal', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('flush(all) during an in-flight due flush waits and sends entries enqueued meanwhile', async () => {
		vi.useFakeTimers();
		const first = deferred<never>();
		const second = deferred<never>();
		const postAckEntries = vi
			.fn()
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		const queue = createQueue(postAckEntries);

		queue.enqueue('channel-1', '100', {immediate: true});
		const dueFlush = queue.flush('due');
		expect(postAckEntries).toHaveBeenCalledTimes(1);

		// Not due yet (batch delay): only an explicit flush-all covers it.
		queue.enqueue('channel-2', '200', {});
		let allSettled = false;
		const allFlush = queue.flush('all').then(() => {
			allSettled = true;
		});
		await flushMicrotasks();
		expect(allSettled).toBe(false);
		expect(postAckEntries).toHaveBeenCalledTimes(1);

		first.resolve(undefined as never);
		await flushMicrotasks();
		// The queued flush-all must now send the meanwhile entry, and
		// must not resolve before that send settles.
		expect(postAckEntries).toHaveBeenCalledTimes(2);
		expect(postAckEntries.mock.calls[1][0]).toEqual([{channel_id: 'channel-2', message_id: '200'}]);
		expect(allSettled).toBe(false);

		second.resolve(undefined as never);
		await allFlush;
		await dueFlush;
		expect(allSettled).toBe(true);
		expect(queue.capture()).toEqual([]);
	});

	it('a failed in-flight chunk is retried once by the queued flush(all), not forever', async () => {
		vi.useFakeTimers();
		const postAckEntries = vi.fn().mockRejectedValue(new Error('offline'));
		const queue = createQueue(postAckEntries);

		queue.enqueue('channel-1', '100', {immediate: true});
		const dueFlush = queue.flush('due');
		const allFlush = queue.flush('all');
		await dueFlush;
		await allFlush;
		expect(postAckEntries).toHaveBeenCalledTimes(2);
		// Still pending for the backoff timer, not dropped.
		expect(queue.capture()).toHaveLength(1);
	});
});
