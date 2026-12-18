// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	requestForumUnreads: vi.fn(),
}));

vi.mock('@app/features/app/state/ResettableStates', () => ({
	ResettableStates: {register: vi.fn()},
}));
vi.mock('@app/features/auth/state/Authentication', () => ({
	default: {currentUserId: 'user-1'},
}));
vi.mock('@app/features/gateway/transport/GatewaySessionPool', () => ({
	default: {
		foregroundConnection: {
			socket: {
				isConnected: () => true,
				requestForumUnreads: mocks.requestForumUnreads,
			},
		},
	},
}));
vi.mock('@app/features/read_state/state/ReadStates', () => ({
	default: {
		getIfExists: () => ({ackMessageId: '100'}),
		get: () => ({ackMessageId: '100', ackTimestamp: 0}),
		hasUnread: () => false,
		version: 0,
	},
}));
vi.mock('@app/features/threads/state/ThreadGuilds', () => ({
	default: {isActive: () => true},
}));
vi.mock('@app/features/threads/state/ThreadMemberships', () => ({
	default: {isMember: () => false},
}));
vi.mock('@app/features/user/commands/UserGuildSettingsCommands', () => ({
	updateChannelOverride: vi.fn(),
}));
vi.mock('@app/features/user/state/UserGuildSettings', () => ({
	default: {getChannelOverride: () => null},
}));

import ForumReadState from './ForumReadState';

describe('ForumReadState unsent request accounting', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ForumReadState.reset();
	});

	it('a request the socket did not send is not marked sent or awaiting', () => {
		mocks.requestForumUnreads.mockReturnValue(false);

		ForumReadState.requestPostUnreads('guild-1', 'forum-1', ['post-1']);
		expect(mocks.requestForumUnreads).toHaveBeenCalledTimes(1);

		// Nothing was sent, so the same ack must be requestable
		// again immediately instead of being suppressed as
		// already-sent until the awaiting entry lazily expires.
		ForumReadState.requestPostUnreads('guild-1', 'forum-1', ['post-1']);
		expect(mocks.requestForumUnreads).toHaveBeenCalledTimes(2);
	});

	it('a request the socket sent suppresses duplicate requests for the same ack', () => {
		mocks.requestForumUnreads.mockReturnValue(true);

		ForumReadState.requestPostUnreads('guild-1', 'forum-1', ['post-1']);
		ForumReadState.requestPostUnreads('guild-1', 'forum-1', ['post-1']);
		expect(mocks.requestForumUnreads).toHaveBeenCalledTimes(1);
	});
});
