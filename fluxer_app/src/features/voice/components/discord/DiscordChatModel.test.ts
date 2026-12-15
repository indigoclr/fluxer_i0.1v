// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	addDiscordUnread,
	applyDiscordNotificationUnread,
	clearDiscordDmUnread,
	clearDiscordUnread,
	discordDmUnread,
	discordDmUnreadAuthors,
	discordGuildUnread,
	discordThreadsByParent,
	discordUnreadTotal,
	groupDiscordMembers,
	setDiscordLru,
	splitDiscordEmoji,
	touchDiscordLru,
	type DiscordUnreadMap,
} from './DiscordChatModel';

describe('groupDiscordMembers (Fluxer role groups)', () => {
	const roles = [
		{id: 'everyone', name: '@everyone', position: 0},
		{id: 'mod', name: 'モデレーター', position: 5, hoist: true, color: 0xff0000},
		{id: 'member', name: 'メンバー', position: 1, hoist: false},
	];
	it('groups by hoisted role, then online, then offline', () => {
		const groups = groupDiscordMembers(
			[
				{id: '1', displayName: 'あ', roleIds: ['member', 'everyone'], status: 'online'},
				{id: '2', displayName: 'い', roleIds: ['mod', 'member'], status: 'online'},
				{id: '3', displayName: 'う', roleIds: ['mod'], status: 'offline'},
				{id: '4', displayName: 'え', roleIds: [], status: null},
			],
			roles,
		);
		expect(groups.map((g) => [g.name, g.members.map((m) => m.id)])).toEqual([
			['モデレーター', ['2']],
			['オンライン', ['1', '4']],
			['オフライン', ['3']],
		]);
	});
	it('falls back to highest role when nothing is hoisted', () => {
		const groups = groupDiscordMembers(
			[{id: '1', displayName: 'あ', roleIds: ['member'], status: 'online'}],
			roles.map((r) => ({...r, hoist: false})),
		);
		expect(groups[0].name).toBe('メンバー');
	});
});

describe('unread badge placement', () => {
	it('aggregates channel unread onto guild rail and DM row, clears per destination', () => {
		let unread = addDiscordUnread(new Map(), 'ch1', 'g1', 'u1');
		unread = addDiscordUnread(unread, 'ch1', 'g1', 'u1');
		unread = addDiscordUnread(unread, 'ch2', 'g2', 'u2');
		unread = addDiscordUnread(unread, 'dm1', null, 'u9');
		expect(discordGuildUnread(unread, 'g1')).toBe(2);
		expect(discordGuildUnread(unread, 'g2')).toBe(1);
		expect(discordDmUnread(unread, 'u9')).toBe(1);
		expect(discordDmUnread(unread, 'u1')).toBe(0);
		unread = clearDiscordUnread(unread, 'ch1');
		expect(discordGuildUnread(unread, 'g1')).toBe(0);
		unread = clearDiscordDmUnread(unread, 'u9');
		expect(discordDmUnread(unread, 'u9')).toBe(0);
	});
});

describe('threads and emoji', () => {
	it('attaches threads to parent channels only', () => {
		const map = discordThreadsByParent([
			{id: 't1', kind: 'thread', threadParentId: 'c1'},
			{id: 'c1', kind: 'text', threadParentId: null},
			{id: 't2', kind: 'thread', threadParentId: null},
		]);
		expect(map.get('c1')?.map((t) => t.id)).toEqual(['t1']);
		expect(map.size).toBe(1);
	});
	it('splits custom emoji tokens keeping surrounding markdown/newlines', () => {
		expect(splitDiscordEmoji('やあ <:wave:123>\n<a:dance:456> !')).toEqual([
			{kind: 'text', text: 'やあ '},
			{kind: 'emoji', name: 'wave', id: '123', animated: false},
			{kind: 'text', text: '\n'},
			{kind: 'emoji', name: 'dance', id: '456', animated: true},
			{kind: 'text', text: ' !'},
		]);
	});
});

describe('center panel opens only on a channel-row click', () => {
	it('opens for text/thread/voice/DM row clicks', async () => {
		const {shouldOpenDiscordCenter} = await import('./DiscordChatModel');
		for (const trigger of ['text-channel-row', 'thread-row', 'voice-channel-row', 'dm-row'] as const) {
			expect(shouldOpenDiscordCenter(trigger)).toBe(true);
		}
	});
	it('never opens for entry/guild/notification/keyboard/menu/settings/manual triggers', async () => {
		const {shouldOpenDiscordCenter} = await import('./DiscordChatModel');
		for (const trigger of [
			'entry', 'guild-switch', 'notification', 'keyboard-nav', 'composer-focus',
			'context-menu', 'member-double-click', 'settings-select', 'manual-toggle', 'programmatic',
		] as const) {
			expect(shouldOpenDiscordCenter(trigger)).toBe(false);
		}
	});
});

describe('history load application guard', () => {
	it('applies only the current channel at the current generation', async () => {
		const {shouldApplyDiscordHistory} = await import('./DiscordChatModel');
		expect(shouldApplyDiscordHistory('c1', 'c1', 2, 2)).toBe(true);
		expect(shouldApplyDiscordHistory('c1', 'c2', 2, 2)).toBe(false);
		expect(shouldApplyDiscordHistory('c1', 'c1', 1, 2)).toBe(false);
		expect(shouldApplyDiscordHistory('', '', 0, 0)).toBe(false);
	});
});

describe('startup/live notification badges (module store)', () => {
	const closed = {modeOpen: false, channelId: null, dmAuthorId: null, voiceChannelId: null};
	it('history replay badges exact locations and survives mode opening', () => {
		// Notifications that arrived while Discord mode was closed /
		// at startup, replayed from main-process history.
		let unread: DiscordUnreadMap = new Map();
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1', authorId: 'u1'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc1'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9', authorName: '相手'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'guild', guildId: 'g2', channelId: null}, closed);
		expect(unread.get('ch1')?.count).toBe(1);
		expect(unread.get('vc1')?.count).toBe(1);
		expect(discordGuildUnread(unread, 'g1')).toBe(2); // server rail
		expect(discordGuildUnread(unread, 'g2')).toBe(1);
		expect(discordDmUnread(unread, 'u9')).toBe(1); // DM row
		expect(discordDmUnreadAuthors(unread)).toEqual([{id: 'u9', displayName: '相手'}]);
		expect(discordUnreadTotal(unread)).toBe(4); // mode button
		// Opening the mode (no target opened) clears nothing: the
		// store simply keeps the map. Clearing is per target only.
		unread = clearDiscordUnread(unread, 'ch1');
		expect(discordUnreadTotal(unread)).toBe(3);
		expect(unread.get('vc1')?.count).toBe(1);
		unread = clearDiscordDmUnread(unread, 'u9');
		expect(discordUnreadTotal(unread)).toBe(2);
		unread = clearDiscordUnread(unread, 'guild:g2');
		expect(discordGuildUnread(unread, 'g2')).toBe(0);
		expect(discordUnreadTotal(unread)).toBe(1); // voice badge remains
	});
	it('suppresses only the destination already open on screen', () => {
		const open = {modeOpen: true, channelId: 'ch1', dmAuthorId: 'u9', voiceChannelId: 'vc1'};
		let unread: DiscordUnreadMap = new Map();
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc1'}, open);
		expect(discordUnreadTotal(unread)).toBe(0);
		// Other locations still badge while the mode is open, and a
		// mention in the joined voice channel's text chat badges.
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch2'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'vc1'}, open);
		expect(discordUnreadTotal(unread)).toBe(2);
		// Mode closed: even the last-open destination badges again.
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1'}, {...open, modeOpen: false});
		expect(unread.get('ch1')?.count).toBe(1);
	});
	it('DM without a channel id still badges its DM row', () => {
		const unread = applyDiscordNotificationUnread(new Map(), {kind: 'dm', guildId: null, channelId: null, authorId: 'u7', authorName: '七'}, closed);
		expect(discordDmUnread(unread, 'u7')).toBe(1);
		expect(clearDiscordDmUnread(unread, 'u7').size).toBe(0);
	});
});

describe('renderer cache LRU with pins', () => {
	it('evicts LRU beyond cap but never pinned (selected/voice/unread)', () => {
		const map = new Map<string, number>();
		const pinned = new Set(['sel', 'unread-ch']);
		const isPinned = (key: string) => pinned.has(key);
		setDiscordLru(map, 'sel', 1, 3, isPinned);
		setDiscordLru(map, 'unread-ch', 2, 3, isPinned);
		setDiscordLru(map, 'a', 3, 3, isPinned);
		expect(touchDiscordLru(map, 'a')).toBe(3);
		setDiscordLru(map, 'b', 4, 3, isPinned); // evicts LRU unpinned = a? a was touched, sel/unread pinned
		expect([...map.keys()].sort()).toEqual(['b', 'sel', 'unread-ch']);
		setDiscordLru(map, 'c', 5, 3, isPinned);
		expect(map.has('sel')).toBe(true);
		expect(map.has('unread-ch')).toBe(true);
		expect(map.size).toBe(3);
	});
	it('all-pinned overflow is bounded by the pin set, not eviction', () => {
		const map = new Map<string, number>();
		for (const key of ['p1', 'p2', 'p3']) setDiscordLru(map, key, 1, 2, () => true);
		expect(map.size).toBe(3);
	});
});
