// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const fetchEmoji = vi.fn();
const fetchSticker = vi.fn();
vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));
vi.mock('@app/features/expressions/commands/ExpressionMetadataCommands', () => ({
	fetchEmojiMetadata: (...args: Array<unknown>) => fetchEmoji(...args),
	fetchStickerMetadata: (...args: Array<unknown>) => fetchSticker(...args),
}));

import ExpressionMetadata from './ExpressionMetadata';

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, resolve, reject};
}
function metadata(name: string): never {
	return {id: 'e1', guildId: 'g1', name, animated: false, allowCloning: true} as never;
}

describe('ExpressionMetadata reset ownership', () => {
	beforeEach(() => {
		ExpressionMetadata.reset();
		fetchEmoji.mockReset();
		fetchSticker.mockReset();
	});

	it('a pre-reset emoji fetch settling after reset does not repopulate the cache', async () => {
		const stale = deferred<never>();
		fetchEmoji.mockReturnValueOnce(stale.promise);
		const pending = ExpressionMetadata.fetchEmojiMetadata('e1');
		ExpressionMetadata.reset();
		stale.resolve(metadata('stale'));
		await pending;
		expect(ExpressionMetadata.getEmojiMetadata('e1')).toEqual({loading: false, error: null, data: null});
	});

	it('a pre-reset fetch does not evict or overwrite the post-reset fetch for the same id', async () => {
		const stale = deferred<never>();
		const fresh = deferred<never>();
		fetchEmoji.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
		const stalePending = ExpressionMetadata.fetchEmojiMetadata('e1');
		ExpressionMetadata.reset();
		const freshPending = ExpressionMetadata.fetchEmojiMetadata('e1');
		stale.resolve(metadata('stale'));
		await stalePending;
		// Fresh fetch is still the pending owner: a third call joins it
		// instead of issuing a new request.
		void ExpressionMetadata.fetchEmojiMetadata('e1');
		expect(fetchEmoji).toHaveBeenCalledTimes(2);
		expect(ExpressionMetadata.getEmojiMetadata('e1').loading).toBe(true);
		fresh.resolve(metadata('fresh'));
		await freshPending;
		expect(ExpressionMetadata.getEmojiMetadata('e1').data?.name).toBe('fresh');
	});

	it('a pre-reset sticker fetch error does not poison the post-reset state', async () => {
		const stale = deferred<never>();
		fetchSticker.mockReturnValueOnce(stale.promise);
		const pending = ExpressionMetadata.fetchStickerMetadata('s1');
		ExpressionMetadata.reset();
		stale.reject(new Error('stale failure'));
		await expect(pending).rejects.toThrow('stale failure');
		expect(ExpressionMetadata.getStickerMetadata('s1')).toEqual({loading: false, error: null, data: null});
	});
});
