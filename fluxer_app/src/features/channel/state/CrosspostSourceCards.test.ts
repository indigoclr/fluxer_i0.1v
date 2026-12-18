// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	fetchCrosspostSource: vi.fn(),
}));

vi.mock('@app/features/channel/commands/CrosspostSourceCommands', () => ({
	fetchCrosspostSource: mocks.fetchCrosspostSource,
}));

import CrosspostSourceCards from './CrosspostSourceCards';

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return {promise, resolve};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

function card(name: string): never {
	return {guild: {name}} as never;
}

describe('CrosspostSourceCards reset ownership', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		CrosspostSourceCards.reset();
	});

	it('a load started before reset does not repopulate entries after reset', async () => {
		const first = deferred<never>();
		mocks.fetchCrosspostSource.mockReturnValueOnce(first.promise);

		CrosspostSourceCards.ensure('guild-1', 'channel-1', 'message-1');
		CrosspostSourceCards.reset();
		first.resolve(card('stale'));
		await flushMicrotasks();

		expect(CrosspostSourceCards.get('guild-1')).toBeNull();
	});

	it('a pre-reset load neither overwrites nor unmarks the post-reset load', async () => {
		const first = deferred<never>();
		const second = deferred<never>();
		mocks.fetchCrosspostSource.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		CrosspostSourceCards.ensure('guild-1', 'channel-1', 'message-1');
		CrosspostSourceCards.reset();
		CrosspostSourceCards.ensure('guild-1', 'channel-2', 'message-2');

		first.resolve(card('stale'));
		await flushMicrotasks();

		// The stale completion must not publish its card, and must
		// not clear the in-flight marker owned by the second load:
		// a third ensure while the second load runs starts nothing.
		expect(CrosspostSourceCards.get('guild-1')?.status).toBe('loading');
		CrosspostSourceCards.ensure('guild-1', 'channel-3', 'message-3');
		expect(mocks.fetchCrosspostSource).toHaveBeenCalledTimes(2);

		second.resolve(card('fresh'));
		await flushMicrotasks();
		const entry = CrosspostSourceCards.get('guild-1');
		expect(entry?.status).toBe('ready');
		if (entry?.status === 'ready') {
			expect((entry.card as {name: string}).name).toBe('fresh');
		}
	});
});
