// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	requestGuildCounts: vi.fn(),
}));

vi.mock('@app/features/gateway/transport/GatewaySessionPool', () => ({
	default: {
		foregroundConnection: {
			socket: {requestGuildCounts: mocks.requestGuildCounts},
		},
	},
}));

import GuildCount from './GuildCount';

describe('GuildCount unsent request accounting', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		GuildCount.handleSessionInvalidated();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('a request the socket did not send does not block re-request as in-flight', () => {
		mocks.requestGuildCounts.mockReturnValue(false);

		GuildCount.requestCounts('guild-1');
		vi.advanceTimersByTime(100);
		expect(mocks.requestGuildCounts).toHaveBeenCalledTimes(1);

		// Nothing was sent, so nothing is in flight: the next
		// request must go out instead of waiting out the
		// in-flight timeout for a reply that cannot come.
		GuildCount.requestCounts('guild-1');
		vi.advanceTimersByTime(100);
		expect(mocks.requestGuildCounts).toHaveBeenCalledTimes(2);
	});

	it('a request the socket sent stays in-flight until its reply', () => {
		mocks.requestGuildCounts.mockReturnValue(true);

		GuildCount.requestCounts('guild-1');
		vi.advanceTimersByTime(100);
		expect(mocks.requestGuildCounts).toHaveBeenCalledTimes(1);

		GuildCount.requestCounts('guild-1');
		vi.advanceTimersByTime(100);
		expect(mocks.requestGuildCounts).toHaveBeenCalledTimes(1);

		GuildCount.handleCountsResponse([{guild_id: 'guild-1', member_count: 3, online_count: 1}]);
		expect(GuildCount.getCounts('guild-1')).toMatchObject({memberCount: 3, onlineCount: 1});
	});
});
