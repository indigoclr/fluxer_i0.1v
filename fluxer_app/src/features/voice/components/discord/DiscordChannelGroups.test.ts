// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {groupDiscordChannels, groupUnreadCount, type DiscordChannelLike} from './DiscordChannelGroups';

const ch = (
	id: string,
	kind: DiscordChannelLike['kind'],
	position: number,
	parentId: string | null = null,
): DiscordChannelLike => ({id, name: id, kind, position, parentId});

describe('groupDiscordChannels (Fluxer channel grouping)', () => {
	it('orders root first, categories by position, exact position inside', () => {
		const groups = groupDiscordChannels([
			ch('voice-b', 'voice', 1, 'cat2'),
			ch('cat2', 'category', 5),
			ch('text-b', 'text', 2, 'cat2'),
			ch('root-voice', 'voice', 0),
			ch('cat1', 'category', 3),
			ch('text-a', 'text', 1, 'cat1'),
			ch('root-text', 'text', 1),
			ch('voice-a', 'voice', 0, 'cat1'),
		]);
		expect(groups.map((group) => group.id)).toEqual(['', 'cat1', 'cat2']);
		expect(groups[0].name).toBeNull();
		expect(groups[0].textChannels.map((c) => c.id)).toEqual(['root-text']);
		expect(groups[0].voiceChannels.map((c) => c.id)).toEqual(['root-voice']);
		expect(groups[1].channels.map((c) => c.id)).toEqual(['voice-a', 'text-a']);
		expect(groups[2].channels.map((c) => c.id)).toEqual(['voice-b', 'text-b']);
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

	it('aggregates unread per group', () => {
		const groups = groupDiscordChannels([ch('cat', 'category', 0), ch('a', 'text', 0, 'cat'), ch('b', 'text', 1, 'cat')]);
		expect(groupUnreadCount(groups[1], new Map([['a', 2], ['b', 3]]))).toBe(5);
		expect(groupUnreadCount(groups[0], new Map([['a', 2]]))).toBe(0);
	});
});
