// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {discordChannelKindLabel, groupDiscordChannels, groupUnreadCount, isDiscordForumLike, type DiscordChannelLike} from './DiscordChannelGroups';

const ch = (
	id: string,
	kind: DiscordChannelLike['kind'],
	position: number,
	parentId: string | null = null,
): DiscordChannelLike => ({id, name: id, kind, position, parentId});

describe('groupDiscordChannels (Fluxer channel grouping)', () => {
	it('orders root first, categories by position, text before voice inside', () => {
		const groups = groupDiscordChannels([
			ch('voice-b2', 'voice', 4, 'cat2'),
			ch('cat2', 'category', 5),
			ch('text-b2', 'text', 3, 'cat2'),
			ch('root-voice2', 'voice', 2),
			ch('cat1', 'category', 3),
			ch('text-a2', 'text', 2, 'cat1'),
			ch('root-text2', 'text', 3),
			ch('voice-a2', 'voice', 3, 'cat1'),
			ch('voice-b1', 'voice', 1, 'cat2'),
			ch('text-b1', 'text', 2, 'cat2'),
			ch('root-voice1', 'voice', 0),
			ch('text-a1', 'text', 1, 'cat1'),
			ch('root-text1', 'text', 1),
			ch('voice-a1', 'voice', 0, 'cat1'),
		]);
		expect(groups.map((group) => group.id)).toEqual(['', 'cat1', 'cat2']);
		expect(groups[0].name).toBeNull();
		expect(groups[0].textChannels.map((c) => c.id)).toEqual(['root-text1', 'root-text2']);
		expect(groups[0].voiceChannels.map((c) => c.id)).toEqual(['root-voice1', 'root-voice2']);
		expect(groups[0].channels.map((c) => c.id)).toEqual([
			'root-text1',
			'root-text2',
			'root-voice1',
			'root-voice2',
		]);
		expect(groups[1].channels.map((c) => c.id)).toEqual(['text-a1', 'text-a2', 'voice-a1', 'voice-a2']);
		expect(groups[2].channels.map((c) => c.id)).toEqual(['text-b1', 'text-b2', 'voice-b1', 'voice-b2']);
	});

	it('keeps empty categories and orphan parents land in root', () => {
		const groups = groupDiscordChannels([
			ch('empty', 'category', 0),
			ch('orphan', 'text', 0, 'deleted-category'),
		]);
		expect(groups.map((group) => group.id)).toEqual(['', 'empty']);
		expect(groups[0].textChannels.map((c) => c.id)).toEqual(['orphan']);
		expect(groups[1].textChannels).toEqual([]);
	});

	it('aggregates unread per group including voice channels', () => {
		const groups = groupDiscordChannels([
			ch('cat', 'category', 0), ch('a', 'text', 0, 'cat'),
			ch('b', 'text', 1, 'cat'), ch('v', 'voice', 2, 'cat'),
		]);
		expect(groupUnreadCount(groups[1], new Map([['a', 2], ['b', 3], ['v', 4]]))).toBe(9);
		expect(groupUnreadCount(groups[0], new Map([['a', 2]]))).toBe(0);
	});
});

describe('forum/media classification', () => {
	it('lists forum/media on the text side, never as text/voice', () => {
		const groups = groupDiscordChannels([
			ch('v', 'voice', 0), ch('f', 'forum', 2), ch('t', 'text', 1), ch('m', 'media', 3),
		]);
		expect(groups[0].channels.map((c) => c.id)).toEqual(['t', 'f', 'm', 'v']);
		expect(isDiscordForumLike('forum')).toBe(true);
		expect(isDiscordForumLike('media')).toBe(true);
		expect(isDiscordForumLike('text')).toBe(false);
		expect(discordChannelKindLabel({kind: 'forum'})).toBe('フォーラム');
		expect(discordChannelKindLabel({kind: 'text', channelType: 5})).toBe('アナウンス');
		expect(discordChannelKindLabel({kind: 'text', channelType: 0})).toBe('テキストチャンネル');
	});
});
