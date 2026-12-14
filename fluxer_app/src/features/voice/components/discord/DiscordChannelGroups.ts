// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fluxer-style channel grouping for Discord mode, mirroring
 * `organizeChannels` in the main channel list: the uncategorised
 * root group first, then each category in Discord position order.
 * Inside every group (root included) text channels come before
 * voice channels, matching Fluxer; within each kind the Discord
 * position order is reflected exactly. Names only ever reach the
 * UI; ids are grouping keys, never labels.
 */

export interface DiscordChannelLike {
	id: string;
	name: string;
	kind: 'text' | 'voice' | 'category' | 'thread' | 'other';
	threadParentId?: string | null;
	parentId?: string | null;
	position?: number | null;
}

export interface DiscordChannelGroup<T extends DiscordChannelLike> {
	/** Category id, or '' for the uncategorised root group. */
	id: string;
	/** Category display name; null for the root group (no header). */
	name: string | null;
	/** Fluxer order: text channels first, then voice; Discord position within each kind. */
	channels: Array<T>;
	textChannels: Array<T>;
	voiceChannels: Array<T>;
}

function byPosition<T extends DiscordChannelLike>(a: T, b: T): number {
	return (
		(a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
		a.name.localeCompare(b.name, 'ja')
	);
}

export function groupDiscordChannels<T extends DiscordChannelLike>(
	channels: ReadonlyArray<T>,
): Array<DiscordChannelGroup<T>> {
	const categories = channels.filter((channel) => channel.kind === 'category').sort(byPosition);
	const categoryIds = new Set(categories.map((category) => category.id));
	const groups = new Map<string, DiscordChannelGroup<T>>();
	const root: DiscordChannelGroup<T> = {id: '', name: null, channels: [], textChannels: [], voiceChannels: []};
	groups.set('', root);
	for (const category of categories) {
		groups.set(category.id, {id: category.id, name: category.name, channels: [], textChannels: [], voiceChannels: []});
	}
	for (const channel of [...channels].sort(byPosition)) {
		if (channel.kind !== 'text' && channel.kind !== 'voice') continue;
		// A parent that is not a shipped category (deleted category,
		// thread parent) falls back to the root group, never dropped.
		const group =
			channel.parentId != null && categoryIds.has(channel.parentId)
				? groups.get(channel.parentId)!
				: root;
		if (channel.kind === 'text') group.textChannels.push(channel);
		else group.voiceChannels.push(channel);
	}
	for (const group of groups.values()) {
		group.channels = [...group.textChannels, ...group.voiceChannels];
	}
	return [root, ...categories.map((category) => groups.get(category.id)!)];
}

/** Unread total for one group (collapsed category header dot/badge). */
export function groupUnreadCount<T extends DiscordChannelLike>(
	group: DiscordChannelGroup<T>,
	unread: ReadonlyMap<string, number>,
): number {
	let total = 0;
	// Voice channels carry badges too (voice join/leave notices):
	// the category total must include them, not just text.
	for (const channel of group.channels) total += unread.get(channel.id) ?? 0;
	return total;
}
