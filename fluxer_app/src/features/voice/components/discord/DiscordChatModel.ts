// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure Fluxer-shaped chat model for Discord mode: member-list role
 * groups, notification badge placement (rail / channel / DM), thread
 * attachment under parent channels, and custom-emoji token splitting
 * for inline display. IDs are keys only, never labels.
 */

export interface DiscordRoleLike {
	id: string;
	name: string;
	position: number;
	hoist?: boolean;
	color?: number | null;
}
export interface DiscordMemberLike {
	id: string;
	displayName: string;
	roleIds?: Array<string>;
	status?: string | null;
}
export interface DiscordMemberGroup<T extends DiscordMemberLike> {
	/** Role id, 'online' or 'offline'. */
	id: string;
	name: string;
	color: number | null;
	members: Array<T>;
}

/**
 * Fluxer member list: hoisted-role groups in role order, then
 * オンライン, then オフライン. When the guild hoists nothing, the
 * highest role still groups (role groups are the point of the list);
 * @everyone (position 0) never forms a group.
 */
export function groupDiscordMembers<T extends DiscordMemberLike>(
	members: ReadonlyArray<T>,
	roles: ReadonlyArray<DiscordRoleLike>,
): Array<DiscordMemberGroup<T>> {
	const usable = roles.filter((role) => role.position > 0 && role.name !== '@everyone');
	const hoisted = usable.filter((role) => role.hoist === true);
	const grouping = (hoisted.length > 0 ? hoisted : usable).slice().sort((a, b) => b.position - a.position);
	const byId = new Map(grouping.map((role) => [role.id, role]));
	const groups = new Map<string, DiscordMemberGroup<T>>();
	for (const role of grouping) groups.set(role.id, {id: role.id, name: role.name, color: role.color ?? null, members: []});
	const presenceKnown = members.some((member) => member.status != null);
	const online: DiscordMemberGroup<T> = {id: 'online', name: presenceKnown ? 'オンライン' : 'メンバー', color: null, members: []};
	const offline: DiscordMemberGroup<T> = {id: 'offline', name: 'オフライン', color: null, members: []};
	for (const member of members) {
		if (member.status === 'offline') {
			offline.members.push(member);
			continue;
		}
		let best: DiscordRoleLike | null = null;
		for (const roleId of member.roleIds ?? []) {
			const role = byId.get(roleId);
			if (role != null && (best == null || role.position > best.position)) best = role;
		}
		(best != null ? groups.get(best.id)! : online).members.push(member);
	}
	const byName = (a: T, b: T) => a.displayName.localeCompare(b.displayName, 'ja');
	return [...groups.values(), online, offline]
		.filter((group) => group.members.length > 0)
		.map((group) => ({...group, members: group.members.slice().sort(byName)}));
}

/** Highest coloured role colour for a member name (Fluxer role colour). */
export function discordMemberRoleColor(
	member: DiscordMemberLike,
	roles: ReadonlyArray<DiscordRoleLike>,
): number | null {
	let best: DiscordRoleLike | null = null;
	for (const role of roles) {
		if (role.color == null || !(member.roleIds ?? []).includes(role.id)) continue;
		if (best == null || role.position > best.position) best = role;
	}
	return best?.color ?? null;
}

// --- Unread badges: one entry per destination, aggregated where the
// badge belongs (channel row, category, server rail, DM row). ---

export interface DiscordUnreadEntry {
	count: number;
	guildId: string | null;
	/** DM author user id when kind is a DM. */
	authorId: string | null;
}
export type DiscordUnreadMap = ReadonlyMap<string, DiscordUnreadEntry>;

export function addDiscordUnread(
	previous: DiscordUnreadMap,
	channelId: string,
	guildId: string | null,
	authorId: string | null,
): DiscordUnreadMap {
	const next = new Map(previous);
	const entry = next.get(channelId);
	next.set(channelId, {count: (entry?.count ?? 0) + 1, guildId: guildId ?? entry?.guildId ?? null, authorId: authorId ?? entry?.authorId ?? null});
	return next;
}
export function clearDiscordUnread(previous: DiscordUnreadMap, channelId: string): DiscordUnreadMap {
	if (!previous.has(channelId)) return previous;
	const next = new Map(previous);
	next.delete(channelId);
	return next;
}
export function clearDiscordDmUnread(previous: DiscordUnreadMap, authorId: string): DiscordUnreadMap {
	let changed = false;
	const next = new Map(previous);
	for (const [channelId, entry] of next) {
		if (entry.authorId === authorId) {
			next.delete(channelId);
			changed = true;
		}
	}
	return changed ? next : previous;
}
/** Server-rail badge total for one guild. */
export function discordGuildUnread(unread: DiscordUnreadMap, guildId: string): number {
	let total = 0;
	for (const entry of unread.values()) if (entry.guildId === guildId) total += entry.count;
	return total;
}
/** DM-row badge total for one author. */
export function discordDmUnread(unread: DiscordUnreadMap, authorId: string): number {
	let total = 0;
	for (const entry of unread.values()) if (entry.authorId === authorId && entry.guildId == null) total += entry.count;
	return total;
}

// --- Threads under their parent text channel (Fluxer thread list). ---

export interface DiscordThreadLike {
	id: string;
	kind: string;
	threadParentId?: string | null;
}
export function discordThreadsByParent<T extends DiscordThreadLike>(
	channels: ReadonlyArray<T>,
): Map<string, Array<T>> {
	const map = new Map<string, Array<T>>();
	for (const channel of channels) {
		if (channel.kind !== 'thread' || channel.threadParentId == null) continue;
		const list = map.get(channel.threadParentId) ?? [];
		list.push(channel);
		map.set(channel.threadParentId, list);
	}
	return map;
}

// --- Custom emoji display: split <:name:id> / <a:name:id> tokens out
// of the markdown so they render as inline images like Fluxer. ---

export type DiscordContentPart =
	| {kind: 'text'; text: string}
	| {kind: 'emoji'; name: string; id: string; animated: boolean};

export function splitDiscordEmoji(content: string): Array<DiscordContentPart> {
	const parts: Array<DiscordContentPart> = [];
	const pattern = /<(a)?:([A-Za-z0-9_]{2,32}):(\d+)>/g;
	let last = 0;
	for (const match of content.matchAll(pattern)) {
		const index = match.index ?? 0;
		if (index > last) parts.push({kind: 'text', text: content.slice(last, index)});
		parts.push({kind: 'emoji', name: match[2]!, id: match[3]!, animated: match[1] === 'a'});
		last = index + match[0].length;
	}
	if (last < content.length) parts.push({kind: 'text', text: content.slice(last)});
	return parts.length > 0 ? parts : [{kind: 'text', text: content}];
}

export function discordEmojiUrl(id: string, animated: boolean): string {
	return `https://cdn.discordapp.com/emojis/${id}.${animated ? 'gif' : 'png'}?size=64`;
}

// --- Center panel opening rule (2026-12-15 user instruction):
// 「中央部UIは各チャンネルをクリックしたときにのみ開く」. Only a
// click on a channel row itself (text / thread / voice / DM row in
// the sidebar; Enter/Space on the row fire the same click) opens
// the center panel. Entry, guild switch, notification jump,
// keyboard navigation, context menus, member double-click,
// settings selects and any manual toggle must never open it;
// closing stays possible, and reopening is the next channel click.

export type DiscordCenterOpenTrigger =
	| 'text-channel-row'
	| 'thread-row'
	| 'voice-channel-row'
	| 'dm-row'
	| 'entry'
	| 'guild-switch'
	| 'notification'
	| 'keyboard-nav'
	| 'composer-focus'
	| 'context-menu'
	| 'member-double-click'
	| 'settings-select'
	| 'manual-toggle'
	| 'programmatic';

const CENTER_OPEN_TRIGGERS: ReadonlySet<DiscordCenterOpenTrigger> = new Set([
	'text-channel-row',
	'thread-row',
	'voice-channel-row',
	'dm-row',
]);

export function shouldOpenDiscordCenter(trigger: DiscordCenterOpenTrigger): boolean {
	return CENTER_OPEN_TRIGGERS.has(trigger);
}

/**
 * A history load may only paint when it still targets the channel
 * on screen and no newer (forced) load superseded it. The old code
 * compared against a ref updated in a later effect, so a load
 * started in the same tick as the selection (context-menu refresh,
 * notification jump) was silently discarded and the list stayed
 * empty with no error and no visible retry.
 */
export function shouldApplyDiscordHistory(
	requestedChannelId: string,
	currentChannelId: string,
	requestGeneration: number,
	currentGeneration: number,
): boolean {
	return requestedChannelId !== '' && requestedChannelId === currentChannelId && requestGeneration === currentGeneration;
}
