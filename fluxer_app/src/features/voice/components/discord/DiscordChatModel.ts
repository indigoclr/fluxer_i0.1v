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
	/** Portion of `count` from live voice (VC join/leave) notices.
	 * Voice badges are non-retained: they are never replayed from
	 * history and are subtracted on channel leave / disconnect
	 * (clearDiscordVoiceUnread) without erasing a mention badge
	 * for the same voice channel's text chat. */
	voiceCount?: number;
	guildId: string | null;
	/** DM author user id when kind is a DM. */
	authorId: string | null;
	/** DM author display name, so a DM row (and its badge) exists
	 * even when the author is not in the selected guild's member
	 * list (startup DM before any guild is opened). */
	authorName?: string | null;
	/** Wall-clock time the newest badged notice was applied in
	 * this renderer. Badge clearing is generation-by-time: a
	 * render proof may only clear notices applied at or before
	 * the fetch proof's landing time, so a notice that arrived
	 * after the fetched snapshot (or after a stale cache copy
	 * was taken) is never erased by that older proof, and a
	 * notice applied before the fetch is not resurrected by it. */
	updatedAt?: number;
}
export type DiscordUnreadMap = ReadonlyMap<string, DiscordUnreadEntry>;

export function addDiscordUnread(
	previous: DiscordUnreadMap,
	channelId: string,
	guildId: string | null,
	authorId: string | null,
	authorName: string | null = null,
	nowMs: number = Date.now(),
	isVoice: boolean = false,
): DiscordUnreadMap {
	const next = new Map(previous);
	const entry = next.get(channelId);
	next.set(channelId, {
		count: (entry?.count ?? 0) + 1,
		voiceCount: (entry?.voiceCount ?? 0) + (isVoice ? 1 : 0),
		guildId: guildId ?? entry?.guildId ?? null,
		authorId: authorId ?? entry?.authorId ?? null,
		authorName: authorName ?? entry?.authorName ?? null,
		updatedAt: Number.isFinite(nowMs) ? nowMs : entry?.updatedAt,
	});
	return next;
}

export interface DiscordNotificationLike {
	kind: string;
	guildId: string | null;
	channelId: string | null;
	authorId?: string | null;
	/** Display name parsed by the caller (DM row label). */
	authorName?: string | null;
	/** True when replayed from main-process notification history
	 * (renderer/app restart, late subscription) rather than a
	 * live Gateway event. Voice notices are non-retained, so a
	 * replayed voice notice must never (re)create a badge. */
	replayedHistory?: boolean;
	/** Persisted read judgment from main's notification ledger:
	 * a read notice never (re)badges, live or replayed. Unread
	 * notices badge until their target is opened — including
	 * notices that arrived while logged out (login catch-up).
	 * Voice notices never carry this (non-retained, separate). */
	read?: boolean;
	/** Voice notices only: 'leave' clears that channel's live
	 * voice badge instead of adding one (the presence it pointed
	 * at is gone); 'join' (or absent, legacy) badges live. */
	voiceAction?: 'join' | 'leave' | null;
	/** Voice move: channel the member left to join `channelId`;
	 * its live voice badge is cleared so it cannot go stale. */
	voicePreviousChannelId?: string | null;
}
export interface DiscordOpenDestination {
	modeOpen: boolean;
	channelId: string | null;
	dmAuthorId: string | null;
	/** Voice channel the Bot is joined to (voice notices for it are
	 * not unread while the mode shows that channel). */
	voiceChannelId?: string | null;
	/** The history list is actually on screen (center open, main
	 * view, display visible). Selected-but-collapsed/settings is
	 * not "already open": a notice for it must badge, or the
	 * unread marker is lost for content never painted. Undefined
	 * keeps the legacy selected-means-open behaviour for callers
	 * that do not track visibility. */
	historyVisible?: boolean;
	/** Sidebar (channel/DM/voice rows) on screen. Voice notices
	 * for the joined channel are suppressed only while it is. */
	sidebarVisible?: boolean;
	/** Channel whose history render proof currently matches its
	 * fetch proof. When supplied (including null), a channel
	 * notice is suppressed only for that rendered channel —
	 * selection or a landed fetch alone does not prove the user
	 * saw the message. */
	renderedChannelId?: string | null;
	/** DM author whose history render proof currently matches. */
	renderedDmAuthorId?: string | null;
}

/**
 * One notification -> one location badge. Mention/DM/guild live
 * events and startup history (notifications that arrived while
 * Discord mode was closed / before the renderer subscribed,
 * replayed from the main process) badge the exact
 * server/category/channel/DM location and stay until that
 * target is opened; the only suppression is the destination
 * already open on screen, and opening Discord mode itself
 * clears nothing.
 *
 * Voice (VC) notices are the exception — non-retained by
 * requirement: only a live voice notice badges (while it is
 * relevant), a history-replayed voice notice never badges, a
 * voice leave clears that channel's voice badge, and
 * clearDiscordVoiceUnread drops voice badges on bot
 * leave/disconnect. A voice notice without a channel id never
 * falls back to a retained guild badge.
 */
export function applyDiscordNotificationUnread(
	previous: DiscordUnreadMap,
	notification: DiscordNotificationLike,
	open: DiscordOpenDestination,
	nowMs: number = Date.now(),
): DiscordUnreadMap {
	const historyShown = open.historyVisible !== false;
	const channelRendered =
		notification.channelId != null &&
		notification.channelId === open.channelId &&
		(open.renderedChannelId === undefined || open.renderedChannelId === notification.channelId);
	const dmRendered =
		notification.kind === 'dm' &&
		notification.authorId != null &&
		notification.authorId === open.dmAuthorId &&
		(open.renderedDmAuthorId === undefined || open.renderedDmAuthorId === notification.authorId);
	const isOpenDestination =
		open.modeOpen &&
		((historyShown && (channelRendered || dmRendered)) ||
			(notification.kind === 'voice' &&
				open.sidebarVisible !== false &&
				notification.channelId != null &&
				notification.channelId === open.voiceChannelId));
	if (notification.kind === 'voice') {
		if (notification.replayedHistory === true) return previous;
		if (notification.channelId == null) return previous;
		if (notification.voiceAction === 'leave') {
			return clearDiscordVoiceUnread(previous, notification.channelId);
		}
		if (notification.voicePreviousChannelId != null &&
			notification.voicePreviousChannelId !== notification.channelId) {
			previous = clearDiscordVoiceUnread(previous, notification.voicePreviousChannelId);
		}
	}
	if (notification.kind !== 'voice' && notification.read === true) return previous;
	if (isOpenDestination) return previous;
	if (notification.channelId != null) {
		return addDiscordUnread(
			previous,
			notification.channelId,
			notification.guildId,
			notification.kind === 'dm' ? notification.authorId ?? null : null,
			notification.kind === 'dm' ? notification.authorName ?? null : null,
			nowMs,
			notification.kind === 'voice',
		);
	}
	if (notification.kind === 'dm' && notification.authorId != null) {
		// DM without a channel id still badges its DM row.
		return addDiscordUnread(previous, `dm:${notification.authorId}`, null, notification.authorId, notification.authorName ?? null, nowMs);
	}
	if (notification.guildId != null) {
		return addDiscordUnread(previous, `guild:${notification.guildId}`, notification.guildId, null, null, nowMs);
	}
	return previous;
}

/** Total badge count across every location (mode button). */
export function discordUnreadTotal(unread: DiscordUnreadMap): number {
	let total = 0;
	for (const entry of unread.values()) total += entry.count;
	return total;
}

/** DM authors with unread, for synthesizing DM rows. */
export function discordDmUnreadAuthors(
	unread: DiscordUnreadMap,
): Array<{id: string; displayName: string | null}> {
	const authors = new Map<string, string | null>();
	for (const entry of unread.values()) {
		if (entry.authorId != null && entry.guildId == null) {
			authors.set(entry.authorId, entry.authorName ?? authors.get(entry.authorId) ?? null);
		}
	}
	return [...authors].map(([id, displayName]) => ({id, displayName}));
}

// --- Renderer cache LRU: guild/history caches are keyed by every
// guild/channel ever opened, so they are entry-capped. Pinned keys
// (selected / joined-voice / unread locations) are never evicted;
// the unread map itself is not a cache and is never capped. ---

export function touchDiscordLru<K, V>(map: Map<K, V>, key: K): V | undefined {
	const value = map.get(key);
	if (value !== undefined) {
		map.delete(key);
		map.set(key, value);
	}
	return value;
}

export function setDiscordLru<K, V>(
	map: Map<K, V>,
	key: K,
	value: V,
	cap: number,
	isPinned: (key: K) => boolean = () => false,
): void {
	map.delete(key);
	map.set(key, value);
	const limit = Number.isFinite(cap) ? Math.max(1, Math.floor(cap)) : 1;
	while (map.size > limit) {
		let evicted = false;
		for (const candidate of map.keys()) {
			if (candidate === key || isPinned(candidate)) continue;
			map.delete(candidate);
			evicted = true;
			break;
		}
		// Everything left is pinned: exceeding the cap by the pin
		// set is correct (pins are selected/voice/unread only).
		if (!evicted) break;
	}
}
export function clearDiscordUnread(previous: DiscordUnreadMap, channelId: string): DiscordUnreadMap {
	if (!previous.has(channelId)) return previous;
	const next = new Map(previous);
	next.delete(channelId);
	return next;
}
/** Drop only the voice-notice portion of badge(s): one channel
 * when `channelId` is given, every channel when it is null
 * (bot leave/disconnect). A mention badge sharing the voice
 * channel entry survives with its own count. Returns the
 * previous map unchanged when no voice badge was present. */
export function clearDiscordVoiceUnread(
	previous: DiscordUnreadMap,
	channelId: string | null = null,
): DiscordUnreadMap {
	let changed = false;
	const next = new Map(previous);
	for (const [id, entry] of next) {
		if (channelId != null && id !== channelId) continue;
		const voiceCount = entry.voiceCount ?? 0;
		if (voiceCount <= 0) continue;
		changed = true;
		const count = entry.count - voiceCount;
		if (count <= 0) next.delete(id);
		else next.set(id, {...entry, count, voiceCount: 0});
	}
	return changed ? next : previous;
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
/**
 * Render-proof badge clear, bounded by the fetch proof's landing
 * time: only a badge whose newest notice was applied at or
 * before `throughMs` (the moment the rendered snapshot landed
 * from Discord) may clear. A notice applied after that snapshot
 * — while the fetch was in flight, after it landed but before
 * paint, or after a stale cache copy was taken — keeps its
 * badge until a newer rendered proof covers it. An unknown
 * landing time or an entry without an applied time never
 * clears: freshness that cannot be proved must not erase
 * unread state. Returns the previous map unchanged when the
 * badge is kept, so callers can tell cleared from kept.
 */
export function clearDiscordUnreadThrough(
	previous: DiscordUnreadMap,
	channelId: string,
	throughMs: number | null | undefined,
): DiscordUnreadMap {
	const entry = previous.get(channelId);
	if (entry == null) return previous;
	if (throughMs == null || !Number.isFinite(throughMs)) return previous;
	if (entry.updatedAt == null || entry.updatedAt > throughMs) return previous;
	const next = new Map(previous);
	next.delete(channelId);
	return next;
}
export function clearDiscordDmUnreadThrough(
	previous: DiscordUnreadMap,
	authorId: string,
	throughMs: number | null | undefined,
): DiscordUnreadMap {
	if (throughMs == null || !Number.isFinite(throughMs)) return previous;
	let changed = false;
	const next = new Map(previous);
	for (const [channelId, entry] of next) {
		if (entry.authorId === authorId && entry.updatedAt != null && entry.updatedAt <= throughMs) {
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

// --- Center panel opening rule (function-first audit fix):
// The center starts collapsed, but every explicit action whose
// result lives in the center must reveal it: a channel-row click,
// a context-menu open/history/DM/voice action, a notification
// jump, an explicit history fetch, and the always-visible
// 「操作を開く」 toggle. Otherwise a successful history fetch can
// land in a hidden panel and look like it never happened.
// Entry, guild switch, keyboard navigation, member double-click,
// settings selects and programmatic selection still never open
// it on their own; collapsing stays possible, and the collapsed
// header still shows history success/failure.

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
	| 'history-fetch'
	| 'programmatic';

const CENTER_OPEN_TRIGGERS: ReadonlySet<DiscordCenterOpenTrigger> = new Set([
	'text-channel-row',
	'thread-row',
	'voice-channel-row',
	'dm-row',
	'notification',
	'context-menu',
	'manual-toggle',
	'history-fetch',
]);

export function shouldOpenDiscordCenter(trigger: DiscordCenterOpenTrigger): boolean {
	return CENTER_OPEN_TRIGGERS.has(trigger);
}

/**
 * History proof, split into fetch / store / render hops
 * (functional_assurance_design): the UI never claims "loaded"
 * from the click, and never claims a cache copy is a fresh
 * fetch. Fetch proof carries the moment the data actually
 * landed from Discord (main-process SWR entry time), whether
 * the answer was a cache copy, and whether that copy was
 * already stale when served; a stale-while-revalidate answer
 * therefore reads as cache with its original fetch time, not
 * as newly fetched. Render proof is recorded only after the
 * open center has actually painted rows (DOM count + newest
 * message id read back from the list), and "rendered" is
 * claimed only when it matches the fetch proof's count and
 * newest id for the same channel and session generation.
 * Opening the panel alone proves nothing. Empty-but-valid,
 * blocked (error), stale and unknown (never fetched) stay
 * distinct states.
 */
export interface DiscordHistoryFetchProof {
	channelId: string;
	count: number;
	newestId: string | null;
	/** Full rendered-row id sequence (oldest first, at most the
	 * latest 20). Count + newest id alone cannot distinguish a
	 * same-size snapshot whose older rows differ (delete/edit
	 * churn), so when both proofs carry ids they must match
	 * exactly for a "rendered" claim or a badge clear. */
	messageIds?: ReadonlyArray<string>;
	/** When the data landed from Discord; null = unknown (the
	 * UI must not claim freshness it cannot prove). */
	fetchedAt: number | null;
	/** Served from a cache copy instead of a just-landed fetch. */
	fromCache?: boolean;
	/** The cache copy was past its freshness window when served. */
	stale?: boolean;
	/** Renderer session/guild generation that owns this proof. */
	sessionGeneration?: number;
}
export interface DiscordHistoryRenderProof {
	channelId: string;
	count: number;
	newestId: string | null;
	/** DOM row ids read back after paint (see fetch proof). */
	messageIds?: ReadonlyArray<string>;
	renderedAt: number;
	sessionGeneration?: number;
}
/** A fetch proof older than this is stale at display time even
 * if it was fresh when served: the stale flag is a snapshot,
 * so age must be re-judged when the proof is shown (matches
 * the main SWR freshness window and the renderer cache rule). */
export const DISCORD_HISTORY_PROOF_FRESH_MS = 10_000;
/** Exact render/fetch proof match: same channel and generation,
 * same count and newest id, and — when either side carries the
 * id sequence — the identical sequence. A proof without a
 * generation never matches a caller that names one. */
export function discordHistoryProofsMatch(
	proof: DiscordHistoryFetchProof | null | undefined,
	renderProof: DiscordHistoryRenderProof | null | undefined,
	sessionGeneration?: number,
): boolean {
	if (proof == null || renderProof == null) return false;
	if (proof.channelId !== renderProof.channelId) return false;
	if (sessionGeneration != null && (proof.sessionGeneration !== sessionGeneration || renderProof.sessionGeneration !== sessionGeneration)) return false;
	if (proof.count !== renderProof.count || proof.newestId !== renderProof.newestId) return false;
	if (proof.messageIds != null || renderProof.messageIds != null) {
		if (proof.messageIds == null || renderProof.messageIds == null) return false;
		if (proof.messageIds.length !== renderProof.messageIds.length) return false;
		for (let i = 0; i < proof.messageIds.length; i += 1) {
			if (proof.messageIds[i] !== renderProof.messageIds[i]) return false;
		}
	}
	return true;
}
export type DiscordHistoryProofKind =
	| 'unknown' | 'loading' | 'blocked' | 'empty' | 'fetched-unrendered' | 'stale' | 'rendered';
export interface DiscordHistoryProofState {
	kind: DiscordHistoryProofKind;
	text: string;
	/** True when an explicit re-fetch should be offered beside
	 * the proof line (blocked, stale, or open-but-mismatched). */
	showRetry: boolean;
}
export function discordHistoryProofState(input: {
	historyKey: string;
	centerOpen: boolean;
	loading: boolean;
	error: string | null;
	proof: DiscordHistoryFetchProof | null;
	renderProof: DiscordHistoryRenderProof | null;
	sessionGeneration?: number;
	/** Display-time clock: a proof fresh when served ages into
	 * stale, and an unknown landing time is never fresh. When
	 * omitted, only the served stale flag is judged. */
	nowMs?: number;
	/** Channel the painted history state actually belongs to.
	 * When supplied and different from historyKey, a previous
	 * visit's render proof for this channel must not claim the
	 * rows currently on screen are this channel's. */
	historyChannelId?: string;
}): DiscordHistoryProofState {
	if (input.historyKey === '') return {kind: 'unknown', text: '', showRetry: false};
	if (input.loading) return {kind: 'loading', text: '履歴を取得中…（直近20件）', showRetry: false};
	if (input.error != null) return {kind: 'blocked', text: input.error, showRetry: true};
	const generation = input.sessionGeneration;
	// A proof without a generation is not proof for a named
	// generation: it may predate the session/guild switch.
	const proof =
		input.proof != null &&
		input.proof.channelId === input.historyKey &&
		(generation == null || input.proof.sessionGeneration === generation)
			? input.proof
			: null;
	if (proof == null) {
		return {kind: 'unknown', text: '履歴はまだ取得していません（直近20件）。', showRetry: true};
	}
	const renderProof =
		input.renderProof != null &&
		input.renderProof.channelId === input.historyKey &&
		(generation == null || input.renderProof.sessionGeneration === generation)
			? input.renderProof
			: null;
	const paintedChannelCurrent =
		input.historyChannelId === undefined || input.historyChannelId === input.historyKey;
	const rendered =
		input.centerOpen && paintedChannelCurrent && discordHistoryProofsMatch(proof, renderProof, generation);
	const fetchedAtKnown = proof.fetchedAt != null && Number.isFinite(proof.fetchedAt);
	const agedStale =
		input.nowMs != null &&
		(!fetchedAtKnown || input.nowMs - (proof.fetchedAt as number) > DISCORD_HISTORY_PROOF_FRESH_MS);
	const stale = proof.stale === true || agedStale;
	const fetchedLabel = !fetchedAtKnown
		? '取得時刻不明'
		: `${new Date(proof.fetchedAt as number).toLocaleTimeString('ja-JP', {hour: '2-digit', minute: '2-digit', second: '2-digit'})}に取得`;
	const sourceLabel = stale
		? `キャッシュ（${fetchedLabel}・最新ではない可能性があります）`
		: proof.fromCache
			? `キャッシュ（${fetchedLabel}）`
			: fetchedLabel;
	if (proof.count === 0) {
		if (stale) {
			return {
				kind: 'stale',
				text: `履歴は空の${sourceLabel}です（直近20件）。最新とは主張しません。再取得してください。`,
				showRetry: true,
			};
		}
		return rendered
			? {kind: 'empty', text: `履歴は空です（${sourceLabel}・表示中・直近20件）。`, showRetry: false}
			: {
					kind: 'empty',
					text: input.centerOpen
						? `履歴は空です（${sourceLabel}・表示を確認中・直近20件）。`
						: `履歴は空です（${sourceLabel}・直近20件）。「操作を開く」で表示します。`,
					showRetry: false,
				};
	}
	if (rendered) {
		return stale
			? {
					kind: 'stale',
					text: `履歴${proof.count}件の${sourceLabel}を表示中です（直近20件）。再取得で最新化できます。`,
					showRetry: true,
				}
			: {
					kind: 'rendered',
					text: `履歴${proof.count}件を表示中（${sourceLabel}・直近20件）。`,
					showRetry: false,
				};
	}
	if (input.centerOpen && renderProof != null && paintedChannelCurrent) {
		// Open, painted, but not what was fetched: name the gap
		// instead of claiming the fetched history is on screen.
		return {
			kind: 'fetched-unrendered',
			text: `履歴${proof.count}件を取得済み（${sourceLabel}・直近20件）ですが、表示（${renderProof.count}件）と一致していません。再取得してください。`,
			showRetry: true,
		};
	}
	if (stale) {
		return {
			kind: 'stale',
			text: input.centerOpen
				? `履歴${proof.count}件の${sourceLabel}です（直近20件）。表示を確認中です。再取得で最新化できます。`
				: `履歴${proof.count}件の${sourceLabel}です（直近20件）。「操作を開く」で表示し、再取得で最新化できます。`,
			showRetry: true,
		};
	}
	return {
		kind: 'fetched-unrendered',
		text: input.centerOpen
			? `履歴${proof.count}件を取得済み（${sourceLabel}・直近20件）。表示を確認中です。`
			: `履歴${proof.count}件を取得済み（${sourceLabel}・直近20件）。「操作を開く」で表示します。`,
		showRetry: false,
	};
}

/** A history result/proof may only land in the session/guild
 * generation that requested it. Login, disconnect, token
 * change and guild switch bump the generation; a late result
 * from the old generation is discarded, never painted, cached
 * or used as proof in the new one. */
export function isDiscordHistoryGenerationCurrent(captured: number, current: number): boolean {
	return captured === current;
}

/** Renderer quiet-refresh backoff after a failed history load:
 * the exponential poll delay, but never shorter than a
 * Discord 429 retry_after the result carried. */
export function discordHistoryFailureBackoffUntilMs(
	nowMs: number,
	consecutiveFailures: number,
	retryAfterMs: number | null | undefined,
): number {
	const pollDelay = discordHistoryPollDelayMs(consecutiveFailures);
	const retryDelay =
		retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0
			? Math.min(3_600_000, Math.floor(retryAfterMs))
			: 0;
	return nowMs + Math.max(pollDelay, retryDelay);
}

// --- Context menus: a disabled item is shown with its reason,
// never silently omitted and never reasonless. Omitting it made
// "why can't I do this" unanswerable (and a menu of only
// disabled items did not open at all); the reason is rendered
// inside the item and in its aria-label, and the item stays
// keyboard-focusable (aria-disabled) so the reason is reachable
// without a pointer. ---

export interface DiscordContextMenuItemLike {
	label: string;
	disabled?: boolean;
	disabledReason?: string;
}

export const DISCORD_CONTEXT_MENU_FALLBACK_REASON = '現在は実行できません。';

export function normalizeDiscordContextMenuItems<T extends DiscordContextMenuItemLike>(
	items: ReadonlyArray<T>,
): Array<T> {
	return items.map((item) =>
		item.disabled && (item.disabledReason == null || item.disabledReason.trim() === '')
			? {...item, disabledReason: DISCORD_CONTEXT_MENU_FALLBACK_REASON}
			: item,
	);
}

export function discordContextMenuItemAriaLabel(item: DiscordContextMenuItemLike): string {
	return item.disabled && item.disabledReason ? `${item.label}（${item.disabledReason}）` : item.label;
}

/**
 * Single-flight history loading, one channel at a time.
 *
 * The generation guard this replaces discarded a slow fetch
 * whenever any newer forced load had merely *started* — the quiet
 * 10 s poll, a message-activity refresh, or an explicit fetch
 * queued behind it — even when that newer load was still pending
 * or went on to fail. The successful result in hand was thrown
 * away from both display and cache, leaving an empty list or a
 * bare error. Parallel fetches for one channel also raced each
 * other to Discord for no benefit.
 *
 * Instead, fetches for a channel run strictly in sequence:
 * - A plain (non-force) request joins the fetch already running.
 * - A force request (explicit fetch button, message activity,
 *   quiet poll) never joins a fetch that started before it: it
 *   queues exactly one trailing force fetch, which starts the
 *   moment the running fetch settles, so an explicit fetch always
 *   reaches Discord with a snapshot taken after the click and a
 *   new-message refresh always sees that message. Further force
 *   requests arriving while the trailing fetch is still queued
 *   coalesce into it (its snapshot is after all of them); force
 *   requests arriving once it has started queue the next one.
 * - Every fetch's result is delivered to its waiters and may be
 *   painted/cached when it lands, however slow it was. Because
 *   fetches never overlap, a landed result can never overwrite a
 *   newer one: the trailing fetch, when it lands, overwrites it.
 * - `retry` in the outcome is the trailing fetch's outcome when
 *   one was queued behind this fetch, so a caller can hold its
 *   loading state (and defer a failure banner) across the retry
 *   instead of flashing an error the retry is about to replace.
 *   `attempt` counts fetches within one continuous flight so
 *   repeated failures still surface instead of deferring forever.
 *
 * State exists only while a flight is running, so bookkeeping
 * cannot accumulate per channel ever opened. The loader must
 * resolve (callers convert IPC failures into a failure result);
 * a rejection is still propagated to that fetch's waiters and
 * does not strand a queued trailing fetch.
 *
 * Abandonment: a loader that never settles (hung IPC) must not
 * wedge the channel forever — every later open joins it and every
 * force queues behind it, so history would stay in loading with
 * no error and no retry. Each fetch therefore has a timeout
 * (default above the main-process 15 s history timeout, so a
 * merely slow fetch still lands and is painted): on timeout the
 * fetch is abandoned, its waiters reject with
 * DiscordHistoryFlightTimeoutError (the caller shows error +
 * retry, never a silent empty), the queued trailing fetch starts,
 * and the abandoned loader's late result is discarded — the
 * loader receives isAbandoned() so its cache write can skip a
 * result that a newer fetch may already have superseded.
 * abandon() does the same on demand (disconnect / disable).
 *
 * Total deadline: the per-fetch timeout alone does not bound one
 * continuous flight — force requests (10 s poll / activity) that
 * keep arriving while a fetch runs queue the next trailing fetch,
 * so under a hang or extreme slowness the flight (and the loading
 * state held across its retry) could chain fetch after fetch
 * without ever retiring. A flight therefore also has a total
 * deadline from its first fetch (default twice the per-fetch
 * timeout: the running fetch plus one trailing retry, matching
 * the loading hold across that retry). On expiry the running
 * fetch is abandoned (isAbandoned() discards its late result, so
 * it cannot overwrite a newer cache entry), queued waiters reject
 * with the same timeout error, and the flight is freed so the
 * caller shows error + retry and a fresh request starts a new
 * flight. A slow success landing inside the deadline is still
 * delivered and painted as before. Both deadlines are also
 * enforced synchronously on request(): a delayed timer
 * (background throttling, blocked event loop) must not let a new
 * waiter join/queue behind an already-expired flight and wait
 * for the late timer.
 *
 * Explicit guarantee: an explicit fetch (history button / retry,
 * as opposed to a quiet poll/activity force) must never be the
 * waiter a deadline drops unissued. It therefore carries its own
 * fetch window (DISCORD_HISTORY_EXPLICIT_TIMEOUT_MS, covering the
 * main gate's queue-behind-a-hung-load abandonment + its waiter
 * timeout, so the main-side answer is still painted instead of
 * being abandoned renderer-side first), and queueing one extends
 * the flight's total deadline enough for the running fetch to
 * settle/abandon and the explicit trailing fetch to run its full
 * window. Coalescing with a quiet trailing fetch keeps the
 * explicit flag (snapshot still after the click); a quiet force
 * never extends anything. The explicit waiter still ends in
 * exactly one of: its fetch issued and answered, or an explicit
 * timeout/abandoned error the caller shows with retry.
 */
export interface DiscordHistoryLoadOutcome<T> {
	result: T;
	attempt: number;
	retry: Promise<DiscordHistoryLoadOutcome<T>> | null;
}

type DiscordHistoryLoader<T> = (force: boolean, isAbandoned: () => boolean, explicit: boolean) => Promise<T>;

export class DiscordHistoryFlightTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`Discord history flight timed out after ${timeoutMs}ms`);
		this.name = 'DiscordHistoryFlightTimeoutError';
	}
}

export class DiscordHistoryFlightAbandonedError extends Error {
	constructor() {
		super('Discord history flight abandoned');
		this.name = 'DiscordHistoryFlightAbandonedError';
	}
}

/** Above the main-process 15 s history waiter timeout: a slow but
 * live fetch lands and paints; only a truly hung one is abandoned. */
export const DISCORD_HISTORY_FLIGHT_TIMEOUT_MS = 20_000;

/** Total deadline for one continuous flight (running fetch + one
 * trailing retry). Bounds the flight however many force requests
 * queue behind a hung/extremely slow fetch. */
export const DISCORD_HISTORY_FLIGHT_TOTAL_DEADLINE_MS = 40_000;

/** Explicit-fetch window: main gate abandonment (45 s, slot held
 * by a hung load the explicit fetch queues behind) + main waiter
 * timeout (15 s) + IPC margin. Shorter would abandon the explicit
 * fetch renderer-side while main still guarantees its answer. */
export const DISCORD_HISTORY_EXPLICIT_TIMEOUT_MS = 65_000;

interface DiscordHistoryWaiter<T> {
	resolve: (outcome: DiscordHistoryLoadOutcome<T>) => void;
	reject: (error: unknown) => void;
}

interface DiscordHistoryFlightState<T> {
	attempt: number;
	current: Promise<DiscordHistoryLoadOutcome<T>>;
	trailing: {waiters: Array<DiscordHistoryWaiter<T>>; loader: DiscordHistoryLoader<T>; explicit: boolean} | null;
	/** Settles the running fetch as abandoned (timeout / abandon()). */
	abandonCurrent: ((error: Error) => void) | null;
	/** Total-deadline timer for the whole flight; cleared on retire. */
	totalTimer: ReturnType<typeof setTimeout> | null;
	/** Wall-clock total deadline. The timer alone is not the
	 * deadline: a throttled/background renderer or a blocked event
	 * loop can delay it past expiry, and a request arriving after
	 * expiry must not join/queue behind the dead flight and wait
	 * for the late timer. request() enforces this synchronously. */
	deadlineAtMs: number;
	/** Wall-clock per-fetch abandonment deadline, enforced the
	 * same way when a request arrives after it. */
	fetchDeadlineAtMs: number;
}

export class DiscordHistoryFlight<T> {
	private flights = new Map<string, DiscordHistoryFlightState<T>>();
	private readonly timeoutMs: number;
	private readonly totalDeadlineMs: number;
	private readonly explicitTimeoutMs: number;

	constructor(
		timeoutMs: number = DISCORD_HISTORY_FLIGHT_TIMEOUT_MS,
		totalDeadlineMs?: number,
		explicitTimeoutMs?: number,
	) {
		this.timeoutMs =
			Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DISCORD_HISTORY_FLIGHT_TIMEOUT_MS;
		// Default total is two per-fetch windows (40 s in
		// production: DISCORD_HISTORY_FLIGHT_TOTAL_DEADLINE_MS);
		// a custom per-fetch timeout scales it unless overridden.
		this.totalDeadlineMs =
			totalDeadlineMs != null && Number.isFinite(totalDeadlineMs) && totalDeadlineMs > 0
				? Math.floor(totalDeadlineMs)
				: this.timeoutMs * 2;
		// An explicit fetch never gets a shorter window than a
		// quiet one; tests scale it with the per-fetch timeout.
		this.explicitTimeoutMs = Math.max(
			this.timeoutMs,
			explicitTimeoutMs != null && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0
				? Math.floor(explicitTimeoutMs)
				: DISCORD_HISTORY_EXPLICIT_TIMEOUT_MS,
		);
	}

	/**
	 * Abandon the running fetch and drop any queued trailing fetch
	 * for a channel (disconnect / disable). Waiters reject with
	 * DiscordHistoryFlightAbandonedError; the abandoned loader's
	 * late result is discarded via its isAbandoned() probe. The
	 * next request starts a fresh flight. Returns false when no
	 * flight was pending.
	 */
	abandon(channelId: string): boolean {
		const state = this.flights.get(channelId);
		if (state == null) return false;
		if (state.totalTimer != null) clearTimeout(state.totalTimer);
		state.totalTimer = null;
		const trailing = state.trailing;
		state.trailing = null;
		if (trailing != null) {
			const error = new DiscordHistoryFlightAbandonedError();
			for (const waiter of trailing.waiters) waiter.reject(error);
		}
		// Rejecting the current fetch advances the flight; with the
		// trailing queue already dropped it retires the state.
		state.abandonCurrent?.(new DiscordHistoryFlightAbandonedError());
		if (this.flights.get(channelId) === state && state.trailing == null) {
			this.flights.delete(channelId);
		}
		return true;
	}

	/**
	 * Abandon every channel's flight (login / disconnect / token
	 * change / guild switch): no waiter from the old session or
	 * guild may land in the new one. Returns how many channels
	 * had a flight pending.
	 */
	abandonAll(): number {
		const channelIds = [...this.flights.keys()];
		for (const channelId of channelIds) this.abandon(channelId);
		return channelIds.length;
	}

	/** True while a fetch (or queued trailing fetch) is outstanding. */
	isPending(channelId: string): boolean {
		return this.flights.has(channelId);
	}

	/**
	 * Enforce every flight's deadlines against the wall clock now,
	 * without waiting for a new request or a throttled timer.
	 * Background throttling / a blocked event loop can delay the
	 * abandonment and total-deadline timers past expiry, leaving
	 * an explicit fetch in loading with no error and no retry;
	 * the caller invokes this when the display becomes visible
	 * again (and request() enforces its own channel the same
	 * way). Returns how many flights were expired/abandoned.
	 */
	enforceDeadlines(): number {
		let enforced = 0;
		for (const [channelId, state] of [...this.flights]) {
			if (this.flights.get(channelId) !== state) continue;
			const now = Date.now();
			if (now >= state.deadlineAtMs) {
				this.expireFlight(channelId, state);
				enforced += 1;
			} else if (now >= state.fetchDeadlineAtMs && state.abandonCurrent != null) {
				state.abandonCurrent(new DiscordHistoryFlightTimeoutError(this.timeoutMs));
				enforced += 1;
			}
		}
		return enforced;
	}

	request(
		channelId: string,
		force: boolean,
		loader: DiscordHistoryLoader<T>,
		explicit = false,
	): Promise<DiscordHistoryLoadOutcome<T>> {
		// Enforce deadlines synchronously before joining/queueing:
		// if the timers were delayed (background throttling, blocked
		// event loop) the flight may already be past its total
		// deadline, or its running fetch past the abandonment
		// deadline, while still looking pending. Joining it would
		// make this waiter wait for the late timer instead of the
		// deadline. Expiring/abandoning here settles the old
		// waiters with the timeout error and frees/advances the
		// flight; the loop then re-evaluates against the new state
		// (a trailing fetch started by the abandonment, or no
		// flight). Bounded: each pass either retires the flight or
		// starts a fetch whose deadlines are in the future.
		for (let pass = 0; pass < 4; pass += 1) {
			const state = this.flights.get(channelId);
			if (state == null) {
				const next: DiscordHistoryFlightState<T> = {
					attempt: 0,
					// Replaced by start() below before the loader
					// runs, so no caller can observe this placeholder.
					current: Promise.resolve({result: undefined as T, attempt: 0, retry: null}),
					trailing: null,
					abandonCurrent: null,
					totalTimer: null,
					deadlineAtMs:
						Date.now() + (explicit ? Math.max(this.totalDeadlineMs, this.explicitTimeoutMs) : this.totalDeadlineMs),
					fetchDeadlineAtMs: 0,
				};
				this.flights.set(channelId, next);
				next.totalTimer = setTimeout(
					() => this.expireFlight(channelId, next),
					Math.max(0, next.deadlineAtMs - Date.now()),
				);
				return this.start(channelId, next, force || explicit, loader, explicit);
			}
			const now = Date.now();
			if (now >= state.deadlineAtMs) {
				this.expireFlight(channelId, state);
				continue;
			}
			if (now >= state.fetchDeadlineAtMs && state.abandonCurrent != null) {
				state.abandonCurrent(new DiscordHistoryFlightTimeoutError(this.timeoutMs));
				continue;
			}
			if (!force && !explicit) return state.current;
			if (state.trailing == null) state.trailing = {waiters: [], loader, explicit: false};
			if (explicit) {
				// The explicit trailing fetch must actually issue:
				// extend the inherited total deadline so the running
				// fetch can settle/abandon (one per-fetch window)
				// and the explicit fetch then runs its full window,
				// instead of the total deadline dropping it unissued
				// because a quiet flight started long before the click.
				state.trailing.explicit = true;
				// The running fetch may itself be explicit (longer
				// window), so anchor on its actual abandonment
				// deadline, not the quiet per-fetch window.
				const needed = Math.max(
					now + this.timeoutMs + this.explicitTimeoutMs,
					state.fetchDeadlineAtMs + this.explicitTimeoutMs,
				);
				if (needed > state.deadlineAtMs) {
					state.deadlineAtMs = needed;
					if (state.totalTimer != null) clearTimeout(state.totalTimer);
					state.totalTimer = setTimeout(() => this.expireFlight(channelId, state), needed - now);
				}
			}
			// The trailing snapshot must use the newest caller's loader
			// (freshest API closure); earlier queued callers share it.
			// Queueing never extends the flight's total deadline.
			state.trailing.loader = loader;
			const trailing = state.trailing;
			return new Promise<DiscordHistoryLoadOutcome<T>>((resolve, reject) => {
				trailing.waiters.push({resolve, reject});
			});
		}
		// Unreachable in practice (see loop bound); fail explicit
		// rather than joining a flight of unknown age.
		return Promise.reject(new DiscordHistoryFlightTimeoutError(this.totalDeadlineMs));
	}

	private start(
		channelId: string,
		state: DiscordHistoryFlightState<T>,
		force: boolean,
		loader: DiscordHistoryLoader<T>,
		explicit = false,
	): Promise<DiscordHistoryLoadOutcome<T>> {
		state.attempt += 1;
		const attempt = state.attempt;
		const fetchTimeoutMs = explicit ? this.explicitTimeoutMs : this.timeoutMs;
		state.fetchDeadlineAtMs = Date.now() + fetchTimeoutMs;
		let abandoned = false;
		let settled = false;
		let resolveOutcome: (outcome: DiscordHistoryLoadOutcome<T>) => void = () => undefined;
		let rejectOutcome: (error: unknown) => void = () => undefined;
		const promise = new Promise<DiscordHistoryLoadOutcome<T>>((resolve, reject) => {
			resolveOutcome = resolve;
			rejectOutcome = reject;
		});
		// Publish the running fetch before invoking the loader: a
		// loader that synchronously re-enters request() (plain join)
		// must join this fetch, never observe a placeholder outcome
		// with an undefined result.
		state.current = promise;
		const finish = (settle: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (state.abandonCurrent === abandon) state.abandonCurrent = null;
			settle();
		};
		const abandon = (error: Error): void => {
			// Already settled: the result was delivered; flipping
			// the probe now would retroactively mark a landed
			// result abandoned.
			if (settled) return;
			abandoned = true;
			finish(() => {
				// The queued trailing fetch still runs; only
				// this fetch's waiters see the abandonment.
				this.advance(channelId, state);
				rejectOutcome(error);
			});
		};
		const timer = setTimeout(
			() => abandon(new DiscordHistoryFlightTimeoutError(fetchTimeoutMs)),
			fetchTimeoutMs,
		);
		state.abandonCurrent = abandon;
		let loading: Promise<T>;
		try {
			// Promise.resolve also normalizes a thenable whose
			// .then throws, which would otherwise strand the
			// flight until the abandonment timer.
			loading = Promise.resolve(loader(force, () => abandoned, explicit));
		} catch (error) {
			loading = Promise.reject(error);
		}
		loading.then(
			(result) =>
				finish(() => {
					const retry = this.advance(channelId, state);
					resolveOutcome({result, attempt, retry});
				}),
			(error: unknown) =>
				finish(() => {
					this.advance(channelId, state);
					rejectOutcome(error);
				}),
		);
		return promise;
	}

	/**
	 * The running fetch settled: start the queued trailing fetch
	 * (always forced) or retire the flight. Returns the trailing
	 * outcome promise, or null when nothing was queued.
	 */
	/**
	 * Total deadline reached: drop the queued trailing fetch
	 * unissued, abandon the running fetch (its late result is
	 * discarded via isAbandoned()), and free the flight. Every
	 * waiter rejects with the timeout error, so the caller shows
	 * error + retry instead of loading forever, and the next
	 * request starts a fresh flight.
	 */
	private expireFlight(channelId: string, state: DiscordHistoryFlightState<T>): void {
		if (this.flights.get(channelId) !== state) return;
		state.totalTimer = null;
		const trailing = state.trailing;
		state.trailing = null;
		if (trailing != null) {
			const error = new DiscordHistoryFlightTimeoutError(this.totalDeadlineMs);
			for (const waiter of trailing.waiters) waiter.reject(error);
		}
		if (state.abandonCurrent != null) {
			// Rejecting the current fetch advances the flight; with
			// the trailing queue already dropped it retires the state.
			state.abandonCurrent(new DiscordHistoryFlightTimeoutError(this.totalDeadlineMs));
		} else if (this.flights.get(channelId) === state) {
			this.flights.delete(channelId);
		}
	}

	private advance(
		channelId: string,
		state: DiscordHistoryFlightState<T>,
	): Promise<DiscordHistoryLoadOutcome<T>> | null {
		const trailing = state.trailing;
		state.trailing = null;
		if (trailing == null) {
			if (state.totalTimer != null) clearTimeout(state.totalTimer);
			state.totalTimer = null;
			if (this.flights.get(channelId) === state) this.flights.delete(channelId);
			return null;
		}
		const retry = this.start(channelId, state, true, trailing.loader, trailing.explicit);
		retry.then(
			(outcome) => { for (const waiter of trailing.waiters) waiter.resolve(outcome); },
			(error: unknown) => { for (const waiter of trailing.waiters) waiter.reject(error); },
		);
		return retry;
	}
}

/**
 * Without the privileged MessageContent intent, history bodies
 * come back empty (except the Bot's own / mentioning messages).
 * The reason must show whenever that is the landed state for the
 * channel on screen — not only when every loaded body happens to
 * be empty, which hid the cause behind a few readable rows, and
 * not before any load for this channel has been applied.
 */
export function shouldShowDiscordMessageContentNote(
	messageContentEnabled: boolean | undefined,
	historyChannelId: string,
	chatChannelId: string,
): boolean {
	return messageContentEnabled === false && chatChannelId !== '' && historyChannelId === chatChannelId;
}

/**
 * A failed history load is never silent: with nothing loaded it
 * replaces the empty state; with a stale list on screen it still
 * shows as a banner (with retry) above that list instead of
 * leaving the old messages looking current.
 */
export function discordHistoryErrorPlacement(
	error: string | null,
	visibleCount: number,
): 'empty' | 'banner' | null {
	if (error == null) return null;
	return visibleCount === 0 ? 'empty' : 'banner';
}

// --- Quiet history refresh pacing: the 10 s poll and gateway
// activity refresh are fallbacks, not a hammer. Repeated failures
// (403, timeout, rate limit) back the poll off exponentially to a
// cap instead of issuing a force fetch every 10 s forever, and
// quiet refreshes are spaced so a busy channel's message flood
// cannot drive back-to-back force fetches. An explicit fetch
// always bypasses both; success resets the backoff. ---

export const DISCORD_HISTORY_POLL_BASE_MS = 10_000;
export const DISCORD_HISTORY_POLL_MAX_MS = 120_000;
export const DISCORD_HISTORY_QUIET_MIN_INTERVAL_MS = 1_000;

/** Poll delay after `consecutiveFailures` failed loads (0 = base). */
export function discordHistoryPollDelayMs(consecutiveFailures: number): number {
	if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) {
		return DISCORD_HISTORY_POLL_BASE_MS;
	}
	const exponent = Math.min(30, Math.floor(consecutiveFailures));
	return Math.min(DISCORD_HISTORY_POLL_MAX_MS, DISCORD_HISTORY_POLL_BASE_MS * 2 ** exponent);
}

/**
 * How long a quiet refresh (poll/activity) must wait before it may
 * issue: 0 when it may run now. `backoffUntilMs` is the failure
 * backoff deadline; the minimum interval spaces quiet starts.
 */
export function discordHistoryQuietWaitMs(
	nowMs: number,
	lastQuietStartMs: number,
	backoffUntilMs: number,
): number {
	const backoffWait = Math.max(0, backoffUntilMs - nowMs);
	const spacingWait =
		lastQuietStartMs > 0
			? Math.max(0, lastQuietStartMs + DISCORD_HISTORY_QUIET_MIN_INTERVAL_MS - nowMs)
			: 0;
	return Math.max(backoffWait, spacingWait);
}

// --- Message delete permission: the Bot's own messages need no
// ManageMessages (guild or DM); other people's guild messages do,
// and other people's DM messages can never be deleted by the Bot. ---
export function canDeleteDiscordMessage(
	own: boolean | undefined,
	manageMessagesAvailable: boolean,
	isDm = false,
): boolean {
	if (own === true) return true;
	return !isDm && manageMessagesAvailable;
}

// --- Message edit: Bot's own messages only, ever. ManageMessages
// does not allow editing another user's message; the entry stays
// visible with that reason instead of disappearing or failing
// generically. Empty content (MessageContent not granted) also
// blocks editing: replacing a body the UI cannot read would be
// a blind overwrite. ---
export const DISCORD_MESSAGE_MAX_LENGTH = 2000;
export function discordMessageEditDisabledReason(input: {
	readonly own: boolean | undefined;
	readonly content: string;
	readonly messageContentEnabled?: boolean;
}): string | null {
	if (input.own !== true) {
		return '他者のメッセージは編集できません（Bot自身のメッセージのみ編集できます。権限があっても編集できません）。';
	}
	if (input.content === '') {
		return input.messageContentEnabled === false
			? '本文を読めないため編集できません（MessageContentインテントが未許可です。Developer Portalで有効化してください）。'
			: '本文が空のため編集できません（埋め込み／添付のみのメッセージです）。';
	}
	return null;
}
export function canEditDiscordMessage(input: {
	readonly own: boolean | undefined;
	readonly content: string;
	readonly messageContentEnabled?: boolean;
}): boolean {
	return discordMessageEditDisabledReason(input) == null;
}
/** Edit/send content guard shared by composer and inline editor. */
export function discordMessageContentError(content: string): string | null {
	if (content.trim() === '') return 'メッセージを入力してください。';
	if (content.length > DISCORD_MESSAGE_MAX_LENGTH) {
		return `メッセージは${DISCORD_MESSAGE_MAX_LENGTH}文字までです。`;
	}
	return null;
}

// --- Message send/edit deadline + generation (renderer side).
// Main enforces its own 15 s deadline; the renderer bound is
// wider so main's named error surfaces first, and only an IPC
// hang hits this one. Pending UI always ends; a result landing
// after the deadline or after a newer send for the same
// destination (generation moved) is discarded, never shown as
// a late success and never clears a newer draft. ---
export const DISCORD_MESSAGE_SEND_RENDERER_TIMEOUT_MS = 20_000;
export const DISCORD_MESSAGE_SEND_TIMEOUT_TEXT =
	'メッセージの送信／編集が時間内に完了しませんでした。Discord側に届いた可能性があるため、履歴を確認してから再送してください。';
export class DiscordMessageSendTimeoutError extends Error {
	constructor() {
		super(DISCORD_MESSAGE_SEND_TIMEOUT_TEXT);
		this.name = 'DiscordMessageSendTimeoutError';
	}
}
export async function withDiscordMessageSendDeadline<T>(
	promise: Promise<T>,
	timeoutMs: number = DISCORD_MESSAGE_SEND_RENDERER_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new DiscordMessageSendTimeoutError()), timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}
/** Per-destination send generation: begin() claims the slot
 * (false = already pending, duplicate send refused), isCurrent
 * tells a landing result whether it may still paint, finish()
 * releases only its own generation. */
export class DiscordMessageSendTracker {
	private readonly generations = new Map<string, number>();
	private counter = 0;
	begin(key: string): number | null {
		if (this.generations.has(key)) return null;
		const generation = ++this.counter;
		this.generations.set(key, generation);
		return generation;
	}
	isCurrent(key: string, generation: number): boolean {
		return this.generations.get(key) === generation;
	}
	isPending(key: string): boolean {
		return this.generations.has(key);
	}
	finish(key: string, generation: number): void {
		if (this.generations.get(key) === generation) this.generations.delete(key);
	}
}

// --- DM destination keys. The composer draft, the manual-ID entry
// and the send path must agree on one key per user, and a residual
// manual ID must never hijack the open DM's composer. ---
export function discordDmDraftKey(userId: string): string {
	return `dm:${userId}`;
}
/** History target key carrying the guild whose shared membership
 * the adapter verifies before resolving the DM channel. An empty
 * guild segment means "resolve from a cached shared guild / the
 * existing DM channel" (notification DM before a guild is opened). */
export function discordDmHistoryKey(guildId: string, userId: string): string {
	return `dm:${guildId}:${userId}`;
}
export function resolveDiscordDmSendTarget(input: {
	activeDm: string;
	manualUserId: string;
	selMember: string;
	/** True only for the explicit manual-ID entry in 設定＞操作. */
	manualEntry: boolean;
}): string {
	if (input.manualEntry) return input.manualUserId.trim() || input.selMember;
	return input.activeDm;
}

// --- Guild overview full sections (events/webhooks/invites) are
// fetched lazily; a later core refresh must not downgrade a full
// overview back to "not fetched" (rendered as なし before). ---
export interface DiscordOverviewSectionsLike {
	full?: boolean;
	events: ReadonlyArray<unknown>;
	eventsError?: string | null;
	webhooks: ReadonlyArray<unknown>;
	webhooksError: string | null;
	invites: ReadonlyArray<unknown>;
	invitesError: string | null;
}
export function mergeDiscordOverview<T extends DiscordOverviewSectionsLike>(
	previous: T | null | undefined,
	next: T,
): T {
	if (previous == null || previous.full !== true || next.full === true) return next;
	return {
		...next,
		full: true,
		events: previous.events,
		eventsError: previous.eventsError ?? null,
		webhooks: previous.webhooks,
		webhooksError: previous.webhooksError,
		invites: previous.invites,
		invitesError: previous.invitesError,
	};
}

/** Settings-only notification-ledger evidence: '' while healthy
 * (no new text), otherwise the moved failure/skip counters from
 * main's `notificationLedger`, so a clobbered or cap-starved
 * ledger never looks like plain "no unread". Non-finite or
 * absent fields are unknown, never rendered as zeros. */
export function formatDiscordNotificationLedgerDiagnostics(
	ledger: Readonly<Record<string, number>> | null | undefined,
): string {
	if (ledger == null) return '';
	const parts: Array<string> = [];
	const whenMoved = (label: string, value: number | undefined): void => {
		if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
			parts.push(`${label}${value}`);
		}
	};
	whenMoved('読込失敗', ledger.loadFailures);
	whenMoved('保存失敗', ledger.saveFailures);
	whenMoved('追いつき失敗', ledger.catchupFailures);
	whenMoved('上限で未判定チャンネル', ledger.catchupSkippedCapChannels);
	whenMoved('上限で破棄した判定位置', ledger.watermarkEvictions);
	whenMoved('上限で破棄したDM位置', ledger.dmChannelEvictions);
	whenMoved('配信例外', ledger.sinkExceptions);
	return parts.length === 0 ? '' : `通知台帳: ${parts.join('・')}`;
}
