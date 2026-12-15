// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	addDiscordUnread,
	clearDiscordDmUnread,
	clearDiscordUnread,
	discordDmUnread,
	discordGuildUnread,
	discordThreadsByParent,
	groupDiscordMembers,
	splitDiscordEmoji,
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
