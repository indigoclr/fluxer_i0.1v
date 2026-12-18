// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	requestChannelMemberCounts: vi.fn(),
	isReady: true,
}));

vi.mock('@app/features/gateway/transport/GatewaySessionPool', () => ({
	default: {
		foregroundConnection: {
			get socket() {
				return {requestChannelMemberCounts: mocks.requestChannelMemberCounts};
			},
			get isReady() {
				return mocks.isReady;
			},
		},
	},
}));

import ChannelMemberCount from './ChannelMemberCount';

describe('ChannelMemberCount unsent request accounting', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		mocks.isReady = true;
		ChannelMemberCount.handleSessionInvalidated();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('a request the socket did not send stays pending for the next flush', () => {
		mocks.requestChannelMemberCounts.mockReturnValue(false);
		ChannelMemberCount.requestCounts('guild-1', 'channel-1', {force: true});
		vi.advanceTimersByTime(50);
		expect(mocks.requestChannelMemberCounts).toHaveBeenCalledTimes(1);

		// Unsent is not sent: the pending entry must survive
		// so a later request flushes it once sending works,
		// instead of the count silently never being fetched.
		mocks.requestChannelMemberCounts.mockReturnValue(true);
		ChannelMemberCount.requestCounts('guild-1', 'channel-2', {force: true});
		vi.advanceTimersByTime(50);
		expect(mocks.requestChannelMemberCounts).toHaveBeenLastCalledWith({
			guildId: 'guild-1',
			channelIds: ['channel-1', 'channel-2'],
		});
	});

	it('a flush while the socket is not ready keeps the request pending', () => {
		mocks.isReady = false;
		ChannelMemberCount.requestCounts('guild-1', 'channel-1', {force: true});
		vi.advanceTimersByTime(50);
		expect(mocks.requestChannelMemberCounts).not.toHaveBeenCalled();

		mocks.isReady = true;
		mocks.requestChannelMemberCounts.mockReturnValue(true);
		ChannelMemberCount.requestCounts('guild-1', 'channel-1', {force: true});
		vi.advanceTimersByTime(50);
		expect(mocks.requestChannelMemberCounts).toHaveBeenCalledTimes(1);
	});
});
