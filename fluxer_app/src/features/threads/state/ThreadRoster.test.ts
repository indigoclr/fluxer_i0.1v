// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/member/state/GuildMembers', () => ({
	default: {hydrateOrRefresh: vi.fn()},
}));

import ThreadRoster from './ThreadRoster';

describe('ThreadRoster subscription disposal', () => {
	it('disposing one subscription twice does not release another subscriber', () => {
		const releaseA = ThreadRoster.subscribe('guild-1', 'thread-1');
		const releaseB = ThreadRoster.subscribe('guild-1', 'thread-1');
		releaseA();
		releaseA();
		expect(ThreadRoster.subscribedThreadIds('guild-1')).toEqual(['thread-1']);
		releaseB();
		expect(ThreadRoster.subscribedThreadIds('guild-1')).toEqual([]);
	});

	it('reset drops subscriptions and a pre-reset dispose cannot steal a new one', () => {
		const releaseOld = ThreadRoster.subscribe('guild-1', 'thread-2');
		ThreadRoster.reset();
		expect(ThreadRoster.subscribedThreadIds('guild-1')).toEqual([]);
		const releaseNew = ThreadRoster.subscribe('guild-1', 'thread-2');
		releaseOld();
		expect(ThreadRoster.subscribedThreadIds('guild-1')).toEqual(['thread-2']);
		releaseNew();
		expect(ThreadRoster.subscribedThreadIds('guild-1')).toEqual([]);
	});
});
