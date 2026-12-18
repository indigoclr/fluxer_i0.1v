// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/messaging/models/MessagingMessage', () => ({
	Message: class {
		id: string;
		channelId: string;
		author: {id: string};
		constructor(message: {id: string; channel_id: string; author?: {id: string}}) {
			this.id = message.id;
			this.channelId = message.channel_id;
			this.author = message.author ?? {id: 'author-1'};
		}
		withUpdates(): this {
			return this;
		}
	},
	messageMentionsCurrentUser: () => true,
}));
vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));

import SavedMessages from './SavedMessages';

function wire(id: string, channelId = 'c1'): never {
	return {id, channel_id: channelId, author: {id: 'author-1'}} as never;
}
function entry(id: string, channelId = 'c1'): never {
	return {
		id,
		channelId,
		messageId: id,
		status: 'available',
		message: {id, channelId},
		toMissingEntry: () => ({id, channelId, messageId: id}),
	} as never;
}
function ids(): Array<string> {
	return SavedMessages.savedMessages.map((message) => message.id);
}

describe('SavedMessages page settlement', () => {
	beforeEach(() => SavedMessages.handleAccountReset());

	it('a save and a removal during the first fetch both survive its older snapshot', () => {
		const request = SavedMessages.handleFetchPending();
		SavedMessages.handleMessageCreate(wire('30'));
		SavedMessages.handleMessageDelete('10');
		SavedMessages.fetchSuccess(request, [entry('20'), entry('10')], false);
		expect(ids()).toEqual(['30', '20']);
	});

	it('a channel deleted during a fetch is not resurrected, and pagination follows the served page', () => {
		const request = SavedMessages.handleFetchPending();
		SavedMessages.handleChannelDelete({id: 'gone'} as never);
		const page = Array.from({length: 50}, (_, i) => entry(String(100 - i), i === 0 ? 'gone' : 'c1'));
		SavedMessages.fetchSuccess(request, page, false);
		expect(ids()).not.toContain('100');
		expect(SavedMessages.getHasMore()).toBe(true);
		expect(SavedMessages.getCursor()).toBe('51');
	});

	it('a save already in the list is replaced, never duplicated', () => {
		const request = SavedMessages.handleFetchPending();
		SavedMessages.fetchSuccess(request, [entry('20'), entry('10')], false);
		SavedMessages.handleMessageCreate(wire('20'));
		expect(ids()).toEqual(['20', '10']);
	});

	it('bulk-deleted saves are removed and stay out of a page in flight', () => {
		const request = SavedMessages.handleFetchPending();
		SavedMessages.handleMessagesDelete(['20', '10']);
		SavedMessages.fetchSuccess(request, [entry('30'), entry('20'), entry('10')], false);
		expect(ids()).toEqual(['30']);
	});

	it('a removal during load-more keeps the removed row out of the appended page', () => {
		const first = SavedMessages.handleFetchPending();
		SavedMessages.fetchSuccess(first, [entry('30')], false);
		const more = SavedMessages.handleFetchPending();
		SavedMessages.handleMessageDelete('10');
		SavedMessages.fetchSuccess(more, [entry('20'), entry('10')], true);
		expect(ids()).toEqual(['30', '20']);
	});
});
