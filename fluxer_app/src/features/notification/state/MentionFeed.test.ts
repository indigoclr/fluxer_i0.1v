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

vi.mock('@app/features/auth/state/Authentication', () => ({default: {currentUserId: 'me'}}));
vi.mock('@app/features/channel/state/Channels', () => ({
	default: {getChannel: (id: string) => ({id, guildId: 'g1', type: 0, recipientIds: []})},
}));
vi.mock('@app/features/guild/state/GuildMatureContentAgree', () => ({default: {shouldShowGate: () => false}}));
vi.mock('@app/features/guild/state/Guilds', () => ({default: {getGuild: () => ({id: 'g1'})}}));
vi.mock('@app/features/navigation/state/SelectedGuild', () => ({default: {selectedGuildId: null}}));
vi.mock('@app/features/platform/utils/StoreInitialization', () => ({initializeStore: vi.fn()}));
vi.mock('@app/features/relationship/state/Relationships', () => ({default: {isBlocked: () => false}}));
vi.mock('@app/features/user/state/SyncedField', () => ({makeSyncedField: vi.fn()}));
vi.mock('@app/features/user/state/UserGuildSettings', () => ({
	default: {isEveryoneMentionSuppressed: () => false, isRoleMentionSuppressed: () => false},
}));
vi.mock('@fluxer/schema/src/gen/fluxer/user/preferences/v1/preferences_pb', () => ({
	RecentMentionsSettingsSchema: {},
}));

import MentionFeed from './MentionFeed';

function wire(id: string): never {
	return {id, channel_id: 'c1', author: {id: 'author-1'}, type: 0} as never;
}
function ids(): Array<string> {
	return MentionFeed.recentMentions.map((message) => message.id);
}

describe('MentionFeed page settlement', () => {
	beforeEach(() => MentionFeed.handleGatewayReady());

	it('a mention and a removal during the first fetch both survive its older snapshot', () => {
		const request = MentionFeed.handleFetchPending();
		MentionFeed.handleMessageCreate(wire('30'));
		MentionFeed.handleMessageDelete('10');
		MentionFeed.handleRecentMentionsFetchSuccess(request, [wire('20'), wire('10')]);
		expect(ids()).toEqual(['30', '20']);
	});

	it('marking read during load-more is not undone by the appended page, with no duplicates', () => {
		const first = MentionFeed.handleFetchPending();
		MentionFeed.handleRecentMentionsFetchSuccess(first, [wire('30')]);
		const more = MentionFeed.handleFetchPending();
		MentionFeed.handleMessagesDelete(['10']);
		MentionFeed.handleRecentMentionsFetchSuccess(more, [wire('30'), wire('20'), wire('10')]);
		expect(ids()).toEqual(['30', '20']);
	});

	it('pagination follows the served page even when a row was removed mid-flight', () => {
		const request = MentionFeed.handleFetchPending();
		MentionFeed.handleMessageDelete('100');
		MentionFeed.handleRecentMentionsFetchSuccess(
			request,
			Array.from({length: 50}, (_, i) => wire(String(100 - i))),
		);
		expect(ids()).not.toContain('100');
		expect(MentionFeed.getHasMore()).toBe(true);
	});
});
