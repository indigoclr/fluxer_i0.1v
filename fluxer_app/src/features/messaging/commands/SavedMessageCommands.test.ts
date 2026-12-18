// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({get: vi.fn()}));

vi.mock('@app/features/app/components/alerts/MaxBookmarksModal', () => ({MaxBookmarksModal: () => null}));
vi.mock('@app/features/app/constants/Endpoints', () => ({
	Endpoints: {
		USER_SAVED_MESSAGES: '/saved',
		USER_SAVED_MESSAGE: (id: string) => `/saved/${id}`,
		CHANNEL_MESSAGE: (channelId: string, messageId: string) => `/channels/${channelId}/messages/${messageId}`,
	},
}));
vi.mock('@app/features/inbox/commands/InboxCommands', () => ({revealBookmarksPopoutForFirstSave: vi.fn()}));
vi.mock('@app/features/messaging/models/MessagingMessage', () => ({
	Message: class {
		id: string;
		channelId: string;
		constructor(message: {id: string; channel_id: string}) {
			this.id = message.id;
			this.channelId = message.channel_id;
		}
		withUpdates(): this {
			return this;
		}
	},
	messageMentionsCurrentUser: () => true,
}));
vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));
vi.mock('@app/features/messaging/state/MessageReferences', () => ({
	default: {handleMessagesFetchSuccess: vi.fn()},
}));
vi.mock('@app/features/messaging/state/SavedMessageState', () => ({
	default: {beginRead: vi.fn(), takeMessage: vi.fn(), setOptimistic: vi.fn(), rollback: vi.fn(), needsRefresh: vi.fn()},
}));
vi.mock('@app/features/platform/transport/RestTransport', () => ({
	http: {get: mocks.get, post: vi.fn(), delete: vi.fn()},
}));
vi.mock('@app/features/platform/utils/AppLogger', () => ({
	Logger: class {
		debug(): void {}
		error(): void {}
		warn(): void {}
	},
}));
vi.mock('@app/features/platform/utils/ResponseInspection', () => ({failureCode: () => null}));
vi.mock('@app/features/threads/commands/ThreadCommands', () => ({loadThreadsForMessages: vi.fn()}));
vi.mock('@app/features/threads/state/ThreadGuilds', () => ({default: {anyActive: false}}));
vi.mock('@app/features/ui/commands/ModalCommands', () => ({push: vi.fn(), modal: (fn: unknown) => fn}));
vi.mock('@app/features/ui/commands/ToastCommands', () => ({createToast: vi.fn()}));
vi.mock('@app/features/user/state/Users', () => ({default: {currentUser: null}}));

import SavedMessages from '@app/features/messaging/state/SavedMessages';

import * as SavedMessageCommands from './SavedMessageCommands';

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

function page(ids: Array<string>): {body: Array<unknown>} {
	return {
		body: ids.map((id) => ({
			id,
			channel_id: 'c1',
			message_id: id,
			status: 'available',
			message: {id, channel_id: 'c1'},
		})),
	};
}

function fullPage(firstId: number): {body: Array<unknown>} {
	return page(Array.from({length: 50}, (_, i) => String(firstId - i)));
}

describe('SavedMessageCommands.ensureAllLoaded', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		SavedMessages.handleAccountReset();
	});

	it('waits for a load-more issued elsewhere instead of reading its guard as the end', async () => {
		mocks.get.mockResolvedValueOnce(fullPage(100));
		await SavedMessageCommands.fetch();
		expect(SavedMessages.getHasMore()).toBe(true);

		// The bookmarks popout starts the next page; while it is
		// in flight, ensureAllLoaded must not resolve early (a
		// bookmark toggle would then re-save an already saved
		// message from the not-yet-loaded page).
		const secondPage = deferred<{body: Array<unknown>}>();
		mocks.get.mockReturnValueOnce(secondPage.promise);
		const popoutLoad = SavedMessageCommands.loadMore();

		let ensured = false;
		const ensuring = SavedMessageCommands.ensureAllLoaded().then(() => {
			ensured = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(ensured).toBe(false);
		expect(mocks.get).toHaveBeenCalledTimes(2);

		secondPage.resolve(page(['50', '49']));
		await popoutLoad;
		await ensuring;
		expect(ensured).toBe(true);
		expect(SavedMessages.isSaved('49')).toBe(true);
		expect(SavedMessages.getHasMore()).toBe(false);
		// No duplicate page was issued while waiting.
		expect(mocks.get).toHaveBeenCalledTimes(2);
	});

	it('does not supersede a first fetch issued elsewhere', async () => {
		const firstPage = deferred<{body: Array<unknown>}>();
		mocks.get.mockReturnValueOnce(firstPage.promise);
		const popoutFetch = SavedMessageCommands.fetch();

		const ensuring = SavedMessageCommands.ensureAllLoaded();
		await Promise.resolve();
		expect(mocks.get).toHaveBeenCalledTimes(1);

		firstPage.resolve(page(['10']));
		await popoutFetch;
		await ensuring;
		expect(SavedMessages.isSaved('10')).toBe(true);
		expect(mocks.get).toHaveBeenCalledTimes(1);
	});
});
