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

import ChannelPins from './ChannelPins';

function pin(id: string): never {
	return {message: {id, channel_id: 'c1', timestamp: '2026-12-18T00:00:00Z'}, pinned_at: `t-${id}`} as never;
}
function ids(): Array<string> {
	return ChannelPins.getPins('c1').map((entry) => entry.message.id);
}

describe('ChannelPins fetch ownership', () => {
	beforeEach(() => ChannelPins.handleGatewayReady());

	it('a stale load-more page cannot replace the list a pins update refetched', () => {
		const first = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleChannelPinsFetchSuccess('c1', first, [pin('3')], true, false);
		const stalePage = ChannelPins.handleFetchPending('c1');
		// CHANNEL_PINS_UPDATE clears the channel and the open
		// popout refetches; that fresh page lands first.
		ChannelPins.handleChannelPinsUpdate('c1', 't-4');
		const fresh = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleChannelPinsFetchSuccess('c1', fresh, [pin('4'), pin('3')], false, false);
		ChannelPins.handleChannelPinsFetchSuccess('c1', stalePage, [pin('2'), pin('1')], false, true);
		expect(ids()).toEqual(['4', '3']);
		expect(ChannelPins.isFetched('c1')).toBe(true);
	});

	it('a fetch issued before a reset neither resurrects pins nor collides with the next id', () => {
		const stale = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleGatewayReady();
		const fresh = ChannelPins.handleFetchPending('c1');
		expect(fresh).not.toBe(stale);
		ChannelPins.handleChannelPinsFetchSuccess('c1', stale, [pin('9')], false, false);
		expect(ids()).toEqual([]);
		ChannelPins.handleChannelPinsFetchError('c1', stale);
		expect(ChannelPins.getIsLoading('c1')).toBe(true);
		ChannelPins.handleChannelPinsFetchSuccess('c1', fresh, [pin('5')], false, false);
		expect(ids()).toEqual(['5']);
	});

	it('a message deleted during the first fetch is not resurrected by its older snapshot', () => {
		const request = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleMessageDelete('c1', '2');
		ChannelPins.handleChannelPinsFetchSuccess('c1', request, [pin('3'), pin('2')], false, false);
		expect(ids()).toEqual(['3']);
		expect(ChannelPins.isFetched('c1')).toBe(true);
	});

	it('bulk-deleted messages during load-more stay out of the appended page', () => {
		const first = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleChannelPinsFetchSuccess('c1', first, [pin('4')], true, false);
		const more = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleMessagesDelete('c1', ['2', '4']);
		ChannelPins.handleChannelPinsFetchSuccess('c1', more, [pin('3'), pin('2'), pin('1')], false, true);
		expect(ids()).toEqual(['3', '1']);
	});

	it('append is explicit and exactly-once per message', () => {
		const first = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleChannelPinsFetchSuccess('c1', first, [pin('3'), pin('2')], true, false);
		const more = ChannelPins.handleFetchPending('c1');
		ChannelPins.handleChannelPinsFetchSuccess('c1', more, [pin('2'), pin('1')], false, true);
		expect(ids()).toEqual(['3', '2', '1']);
	});
});
