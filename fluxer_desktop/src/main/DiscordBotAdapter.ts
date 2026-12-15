// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths} from '@electron/common/UserDataPath';
import {loadStudioProfile} from '@electron/studio/ProfileStore';
import {getStudioSecret} from '@electron/main/StudioSecrets';
import {DISCORD_FIXED_PRESENCE} from '@electron/studio/DiscordSetup';
import {discordRateLimitInfo, normalizeCacheLimit, SerializedLoadGate, SwrCache} from '@electron/studio/DiscordCache';
import {
	discordHierarchyAllows,
	discordMissingPermissionText,
	DISCORD_PERMISSION_LABELS_JA,
	evaluateDiscordCapabilities,
	isDiscordSnowflake,
	type DiscordCapabilityState,
	type DiscordPermissionName,
} from '@electron/studio/DiscordCapabilities';

const logger = createChildLogger('DiscordBotAdapter');
// SWR: instant stale display, background refresh, in-flight dedupe.
// Before: every guild open = channels+members+overview REST (overview
// serial roles/events/webhooks/invites). After: repeat opens within TTL
// = 0 REST; stale opens return instantly with 1 background refresh.
// LRU-capped (256) with pins: guild list, joined-voice guild/
// channel and unread-notification locations are never evicted
// (isDiscordCacheKeyPinned below). The unread map itself lives in
// the renderer and is never capped.
const discordCache = new SwrCache<DiscordActionResult<never>>(Date.now, 256, isDiscordCacheKeyPinned);
/**
 * Member roster (the REST-paginated part) cached separately from the
 * voice/presence overlay, which is read live from the gateway cache
 * on every listing. Previously one cache held the merged list and
 * every voiceStateUpdate/presenceUpdate invalidated it, so the next
 * member read blocked on up to 5 sequential REST pages again.
 * Roster changes (member add/remove/update, own moderation actions)
 * invalidate this; voice/presence changes need no invalidation.
 */
const memberRosterCache = new SwrCache<DiscordActionResult<{rawMembers: Array<RawGuildMember> | null}>>(Date.now, 64, isDiscordCacheKeyPinned);
export function invalidateMembers(guildId: string): void {
	// Roster only: voice/presence overlay is read live per listing.
	memberRosterCache.invalidate(`members:${guildId}`);
}
// REST actually issued by the listing paths (gateway-cache hits do not
// count). Channel loading speed is judged by this counter: a guild
// whose channels are already in the discord.js gateway cache must
// cost 0 REST, however often it is opened.
async function cached<T>(key:string,ttl:number,loader:()=>Promise<DiscordActionResult<T>>):Promise<DiscordActionResult<T>>{
  // Failures ({ok:false}) cache only briefly; successes keep the TTL.
  return discordCache.get(key,ttl,loader as never,{
    isFailure:(data)=> (data as DiscordActionResult<unknown>).ok === false,
    failureTtlMs:3000,
  }) as Promise<DiscordActionResult<T>>;
}
/** Upper bound for one voice-join preparation step (guild/member/
 * channel fetch, library import). A hung REST/import must surface
 * as an explicit, retryable join failure instead of leaving the
 * UI in "joining" forever with no catch ever firing. */
export const DISCORD_JOIN_PREPARE_TIMEOUT_MS = 15_000;
/** Total wall-clock bound for one voice join, all stages
 * combined (prepare fetches + signalling + Ready). Per-stage
 * timeouts alone could stack into minutes of "connecting"
 * with no cancel path; the total deadline ends the attempt
 * in a named, retryable failure. */
export const DISCORD_JOIN_TOTAL_TIMEOUT_MS = 45_000;
export function discordJoinRemainingMs(deadlineMs: number, nowMs: number): number {
	return deadlineMs - nowMs;
}
export async function withDiscordJoinTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number = DISCORD_JOIN_PREPARE_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error('Discordボイス参加が時間切れになりました。再度参加してください。')),
					timeoutMs,
				);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}
/** Upper bound for one history fetch (channel resolve + REST).
 * A hung/rate-limit-queued fetch must surface as an explicit,
 * retryable error instead of "履歴を読み込み中…" forever with the
 * fetch button disabled. */
export const DISCORD_HISTORY_FETCH_TIMEOUT_MS = 15_000;
export async function withDiscordHistoryTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number = DISCORD_HISTORY_FETCH_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Discord history fetch timed out after ${timeoutMs}ms`)),
					timeoutMs,
				);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}
/**
 * History REST gate (zombie / poll-storm guard). SWR invalidation
 * detaches an in-flight loader, so without this every gateway
 * message, force poll and explicit fetch issued a parallel REST
 * request while the previous one was still running, and the 15 s
 * waiter timeout freed callers while the underlying discord.js
 * fetch (no AbortSignal on messages.fetch) kept running — a 10 s
 * poll stacked a new zombie every cycle, and disconnect left REST
 * running against a destroyed client. The gate serializes actual
 * history REST per channel (plain joins, force queues one
 * coalesced trailing load), holds the slot past the waiter
 * timeout until settle or the abandon deadline, caps zombies
 * globally with an explicit fail-fast, backs off actual starts
 * after transient failures, and abandonAll() on disconnect drops
 * queued loads and discards late results. Deterministic local
 * failures (not logged in / permission) never back off, so fixing
 * the cause and retrying is not delayed.
 */
export const DISCORD_HISTORY_ABANDON_MS = 45_000;
/** Total deadline for one history request end to end (gate queue
 * + failure backoff + fetch), not just the running fetch: a force
 * queued behind a hung load would otherwise wait abandon (45 s) +
 * backoff + its own waiter timeout (15 s) in loading with no
 * error. 20 s matches the renderer's per-fetch flight timeout, so
 * no slow success the renderer would still paint is cut off, and
 * expiry surfaces the same explicit timeout error + retry while
 * freeing the queued gate slot for a fresh fetch. */
export const DISCORD_HISTORY_TOTAL_DEADLINE_MS = 20_000;
export const DISCORD_HISTORY_MAX_ZOMBIES = 4;
export const DISCORD_HISTORY_BACKOFF_BASE_MS = 5_000;
export const DISCORD_HISTORY_BACKOFF_MAX_MS = 30_000;
type DiscordHistoryLoadResult = DiscordActionResult<Array<DiscordMessageInfo>> & {
	/** Transient REST failure: back off the next actual start. */
	transientFailure?: boolean;
};
/** Longest Discord 429 retry_after an explicit history fetch
 * queues through in the gate. Beyond it the fetch is answered
 * at once with the remaining wait named, instead of issuing
 * early or loading past the renderer's explicit window
 * (45 s wait + 15 s waiter window = the 60 s guarantee). */
export const DISCORD_HISTORY_MAX_RATE_LIMIT_WAIT_MS = 45_000;
export function discordHistoryRateLimitError(retryAfterMs: number): string {
	const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
	return `Discordのレート制限に達しました（直近20件の履歴は未取得です）。約${seconds}秒待ってから再取得してください。`;
}
const discordHistoryGate = new SerializedLoadGate<DiscordHistoryLoadResult>({
	waiterTimeoutMs: DISCORD_HISTORY_FETCH_TIMEOUT_MS,
	totalDeadlineMs: DISCORD_HISTORY_TOTAL_DEADLINE_MS,
	abandonMs: DISCORD_HISTORY_ABANDON_MS,
	maxZombies: DISCORD_HISTORY_MAX_ZOMBIES,
	backoffBaseMs: DISCORD_HISTORY_BACKOFF_BASE_MS,
	backoffMaxMs: DISCORD_HISTORY_BACKOFF_MAX_MS,
	isTransientFailure: (data) => data.transientFailure === true,
	// 429 retry_after is a hard not-before in the gate: explicit
	// fetch queues through it (bounded) or is answered with the
	// remaining wait; it never bypasses it like generic backoff.
	retryAfterMs: (data) => data.retryAfterMs,
	maxRateLimitWaitMs: DISCORD_HISTORY_MAX_RATE_LIMIT_WAIT_MS,
	onRateLimited: (retryAfterMs) => ({
		ok: false,
		error: discordHistoryRateLimitError(retryAfterMs),
		transientFailure: true,
		retryAfterMs,
	}),
	onTimeout: () => ({
		ok: false,
		error: '履歴の取得が時間内に終わりませんでした（直近20件）。ネットワーク／Discord側の混雑を確認して再取得してください。',
		transientFailure: true,
	}),
	onBusy: () => ({
		ok: false,
		error: '履歴の取得が混雑しています（直近20件）。少し待ってから再取得してください。',
		transientFailure: true,
	}),
	onAbandoned: () => ({
		ok: false,
		error: 'Discord接続が終了したため履歴の取得を取り消しました（直近20件）。ログイン後に再取得してください。',
	}),
});
/** Diagnostics/tests: abandoned history REST still running. */
export function discordHistoryZombieCount(): number {
	return discordHistoryGate.zombieCount;
}
const prefetchQueued = new Set<string>();
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
/** Login must never hang forever (auto-login included): a stuck
 * Gateway handshake surfaces as a plain failure in state.error. */
export const DISCORD_LOGIN_TIMEOUT_MS = 30_000;
export async function withDiscordLoginTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number = DISCORD_LOGIN_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error('Discord login timed out')), timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}

/**
 * Prefetch channels only (notifications/login/hover): members and
 * overview are lazy and never prefetched, so warming a guild stays
 * cheap. Requests are queued per guild and staggered instead of the
 * old global 2s throttle that silently dropped every guild but the
 * first; the SWR cache dedupes repeats.
 */
const PREFETCH_QUEUE_CAP = 64;
export function prefetchDiscordGuild(guildId:string):void{
  if (!guildId || prefetchQueued.has(guildId)) return;
  // Bounded: prefetch is best-effort warming, never a backlog
  // that grows with every guild ever mentioned.
  if (prefetchQueued.size >= PREFETCH_QUEUE_CAP) return;
  prefetchQueued.add(guildId);
  const run = (): void => {
    prefetchTimer = null;
    const next = prefetchQueued.values().next().value as string | undefined;
    if (next == null) return;
    prefetchQueued.delete(next);
    void listDiscordChannels(next).catch(()=>undefined);
    if (prefetchQueued.size > 0) prefetchTimer = setTimeout(run, 250);
  };
  if (prefetchTimer == null) prefetchTimer = setTimeout(run, 0);
}

/**
 * Discord official-Bot adapter: login, guild/channel/member listing,
 * voice join/leave, Mix-audio sending and text messages, all driven
 * from the Fluxer studio tab.
 *
 * Rules:
 * - Official Bot API only (discord.js + @discordjs/voice, which
 *   bundles the DAVE E2EE implementation Discord requires). No
 *   self-bot / user-account token path exists.
 * - The token comes from encrypted storage (StudioSecrets), is used
 *   only for login, and is never logged or returned over IPC.
 * - Join/send/post actions happen only on explicit user clicks;
 *   nothing auto-joins voice or auto-posts. The one automatic part is
 *   the Gateway login itself when a token is saved and notifications
 *   are enabled, so mention/DM/voice notifications arrive while the
 *   app runs (token-only, no hosting: closing the app takes the bot
 *   offline). Listing guilds/channels/members is read-only.
 * - Presence is FIXED invisible (offline display), no activity, not a
 *   setting. It is set in the client options, re-applied after login
 *   and on every Gateway ready/resume. Events, REST actions and voice
 *   all keep working while invisible.
 * - A bot cannot see the account owner's friend list or DMs: the
 *   Bot API only exposes guilds the bot was invited to and their
 *   members. The UI states this instead of faking a friend list.
 * - Intents: base Guilds/GuildVoiceStates/GuildMessages/
 *   DirectMessages, plus staged privileged fallbacks. Login tries
 *   MessageContent+GuildMembers, then each alone, then base only,
 *   so whichever the Developer Portal has approved is used and an
 *   unapproved one never blocks login. GuildPresences is never
 *   requested. Which privileged intents actually landed is exposed
 *   as memberSync/messageContentEnabled in state and shown in the
 *   UI/docs instead of pretending completeness.
 * - Actions are permission- and hierarchy-checked before calling
 *   Discord; missing permission / above-hierarchy returns the reason
 *   and remedy, never a silent failure. Destructive actions are
 *   confirmed in the UI with the target named, and carry an audit
 *   reason. No temporary/private channel or dedicated-server chat is
 *   created: 1:1 contact is a direct Bot DM to a same-server user.
 * - Discord failures are isolated: nothing here touches the Fluxer
 *   call, and every entry point returns {ok:false,error} instead of
 *   throwing across IPC.
 *
 * Audio: the live bus feeds interleaved 48 kHz stereo float32 PCM via
 * `pushDiscordPcm`; it is converted to s16le for @discordjs/voice and
 * only flows while sending is explicitly enabled.
 */

export interface DiscordActionResult<T = Record<string, never>> {
	readonly ok: boolean;
	readonly error?: string;
	/** Non-fatal named degradation alongside data (e.g. channels
	 * hidden because ViewChannel could not be determined). The
	 * data is still usable; the warning must be shown, never
	 * silently dropped with the hidden entries. */
	readonly warning?: string;
	readonly data?: T;
	/** History only: Discord 429 wait the caller must honour
	 * before the next fetch (renderer quiet backoff floor). */
	readonly retryAfterMs?: number;
	/** History only: when the returned messages actually landed
	 * from Discord (SWR entry time; null = unknown). A stale
	 * cache answer carries its original landing time, never the
	 * answer time, so the UI cannot claim it as a fresh fetch. */
	readonly historyFetchedAt?: number | null;
	readonly historyFromCache?: boolean;
	readonly historyStale?: boolean;
	/** History only: main session generation that produced the
	 * answer; a changed generation means a different login. */
	readonly historySessionGeneration?: number;
}

export interface DiscordBotState {
	readonly loggedIn: boolean;
	readonly botTag: string | null;
	/** Human-readable bot identity for user rows (never show raw IDs). */
	readonly botDisplayName: string | null;
	readonly botUsername: string | null;
	readonly botAvatarUrl: string | null;
	/** Bot user id = client/application id used for the invite URL. */
	readonly botId: string | null;
	readonly applicationId: string | null;
	readonly guildCount: number;
	/** Fixed: the bot always displays offline/invisible. Not a setting. */
	readonly presence: 'invisible';
	readonly voiceGuildId: string | null;
	/** Voice connection lifecycle; joined only counts at 'ready'. */
	readonly voiceStatus: 'idle' | 'connecting' | 'ready' | 'disconnected' | 'error';
	readonly voiceError: string | null;
	/** Member list sync source: gateway events or REST pagination. */
	readonly memberSync: 'gateway' | 'rest';
	/** MessageContent privileged intent actually granted at login:
	 * false = message bodies/mention text may be empty. */
	readonly messageContentEnabled: boolean;
	/** GuildMembers privileged intent actually granted at login. */
	readonly guildMembersEnabled: boolean;
	readonly voiceChannelId: string | null;
	/** Send intent armed (PCM gate open). NOT proof of egress:
	 * claim "sending" only when sendProof is 'proven'. */
	readonly sending: boolean;
	/** Opus egress proof: 'awaiting-opus' until DAVE transition
	 * + Opus packets actually dispatched to UDP + Master PCM
	 * entered the stream; 'failed' is explicit no-send. */
	readonly sendProof: 'idle' | 'awaiting-opus' | 'proven' | 'failed';
	/** @discordjs/voice packetsPlayed: Opus packets dispatched
	 * (DAVE-encrypted) to UDP on this connection. */
	readonly opusPacketsSent: number;
	readonly lastOpusSentAtMs: number | null;
	readonly daveTransitionId: number | null;
	readonly daveTransitionedAtMs: number | null;
	readonly receiving: boolean;
	readonly receivedBytes: number;
	/** Diagnostics (2026-12-15): PCM bytes handed to the voice player
	 * since join; 0 while sending means the engine/master tap is
	 * silent, not Discord. */
	readonly sentPcmBytes: number;
	/** @discordjs/voice AudioPlayer status (idle/buffering/playing/paused/autopaused). */
	readonly playerStatus: string;
	/** Receive PCM bytes (s16-equivalent) handed to the playback
	 * sink successfully. Decode alone never increments this:
	 * "再生" is a claim about the sink, not the decoder. */
	readonly receivedPcmBytes: number;
	/** Decoded receive PCM bytes queued for pacing (pre-sink). */
	readonly decodedPcmBytes: number;
	/** 20 ms frames handed to the main-process playback sink. */
	readonly receiveSinkFrames: number;
	readonly lastReceiveSinkAtMs: number | null;
	readonly lastDecodedPcmAtMs: number | null;
	/** Frames the renderer worklet player actually accepted
	 * (reported back over IPC); main-sink delivery alone does
	 * not prove the playback sink sounded. */
	readonly receiveRendererSinkFrames: number;
	readonly lastReceiveRendererSinkAtMs: number | null;
	readonly receiveRendererContextState: string | null;
	/** Receive playback proof: 'proven' only after decoded PCM
	 * reached the renderer worklet sink; 'stalled' = decoded
	 * PCM queued but the sink stopped advancing; 'sink-failed'
	 * = sink missing/throwing/reporting failure; 'deafened' =
	 * intentional Bot self/server deafen silence, never merged
	 * with a failure. */
	readonly receivePlaybackProof:
		| 'idle'
		| 'awaiting-sink'
		| 'proven'
		| 'stalled'
		| 'sink-failed'
		| 'deafened';
	readonly receivePlaybackError: string | null;
	readonly receiveSinkFailures: number;
	readonly lastSpeakerId: string | null;
	/** Numeric voice diagnostics (2026-12-15): distinguish silent
	 * master (sent bytes grow, peak -120) from Discord-side block
	 * (peak present, player playing, still inaudible), and no
	 * receive packets (self/server deaf) from decode/playback loss. */
	readonly sentFrames: number;
	readonly sendPeakDb: number;
	readonly droppedSendBytes: number;
	readonly receivedPackets: number;
	readonly decodedPackets: number;
	readonly decodeErrors: number;
	/** WAN receive diagnostics (2026-12-15): RTP packets declared
	 * lost by the reorder buffer, packets that arrived out of
	 * order, late/duplicate packets dropped, and Opus PLC frames
	 * inserted at the loss position. Same-host/LAN receive shows
	 * ~0 here; remote receive choppiness must show up in these
	 * numbers instead of being invisible. */
	readonly receivedLostPackets: number;
	readonly receivedReorderedPackets: number;
	readonly receivedLatePackets: number;
	readonly receivedPlcFrames: number;
	readonly receivePeakDb: number;
	readonly connectionStatus: string;
	readonly rejoinAttempts: number;
	/** Bot's own voice state as Discord reports it. Server mute/deaf
	 * blocks speak/listen no matter what the mixer does. */
	readonly botSelfMute: boolean;
	readonly botSelfDeaf: boolean;
	readonly botServerMute: boolean;
	readonly botServerDeaf: boolean;
	readonly error: string | null;
}

export interface DiscordGuildInfo {
	readonly id: string;
	readonly name: string;
	readonly iconUrl: string | null;
	readonly memberCount: number | null;
}

export interface DiscordChannelInfo {
	readonly id: string;
	readonly name: string;
	readonly kind: 'text' | 'voice' | 'category' | 'thread' | 'forum' | 'media' | 'other';
	/** Raw Discord channel type: 5 announcement is text-like
	 * (post/history/topic/slowmode all work); 15 forum / 16 media
	 * are not (posts are threads under them). */
	readonly channelType?: number | null;
	/** Thread parent text channel id (kind='thread' only). */
	readonly threadParentId?: string | null;
	readonly messageCount?: number | null;
	readonly topic: string | null;
	readonly slowmodeSeconds: number | null;
	readonly parentId: string | null;
	readonly position: number | null;
	/** Always true in adapter output: channels the Bot cannot view
	 * are excluded entirely (Discord/Fluxer convention). The flag
	 * lets the renderer filter defensively. */
	readonly viewable: boolean;
}

export interface DiscordRoleInfo {
	readonly id: string;
	readonly name: string;
	readonly position: number;
	/** Hoisted roles form member-list groups (Fluxer/Discord). */
	readonly hoist: boolean;
	readonly color: number | null;
	readonly memberCount: number | null;
	readonly managed: boolean;
}

export interface DiscordGuildOverview {
	readonly guildId: string;
	readonly botPermissions: Array<string>;
	readonly capabilities: Array<DiscordCapabilityState>;
	readonly roles: Array<DiscordRoleInfo>;
	readonly emojis: Array<{id: string; name: string; animated: boolean; url: string}>;
	/** True when events/webhooks/invites were actually fetched;
	 * a core overview must never render them as なし. */
	readonly full?: boolean;
	readonly events: Array<{id: string; name: string; startsAt: string | null; channelId: string | null; channelName: string | null}>;
	readonly eventsError?: string | null;
	readonly webhooks: Array<{id: string; name: string; channelId: string | null; channelName: string | null}>;
	readonly webhooksError: string | null;
	readonly invites: Array<{code: string; channelId: string | null; channelName: string | null; uses: number | null; expiresAt: string | null}>;
	readonly invitesError: string | null;
}

export interface DiscordMemberInfo {
	readonly id: string;
	readonly displayName: string;
	readonly username: string | null;
	readonly avatarUrl: string | null;
	/** Presence status when available (privileged intent not requested, so often null). */
	readonly status: string | null;
	readonly nickname: string | null;
	readonly bot: boolean;
	readonly roleIds: Array<string>;
	readonly topRolePosition: number | null;
	readonly isOwner: boolean;
	readonly timeoutUntil: string | null;
	readonly voiceChannelId: string | null;
	readonly voiceChannelName: string | null;
	readonly selfMute: boolean;
	readonly selfDeaf: boolean;
	readonly serverMute: boolean;
	readonly serverDeaf: boolean;
}

export interface DiscordReactionInfo {
	readonly emojiId: string | null;
	readonly emojiName: string;
	readonly animated: boolean;
	readonly count: number;
	/** Bot itself reacted (Fluxer highlighted chip). */
	readonly me: boolean;
}
export interface DiscordEmbedInfo {
	readonly title: string | null;
	readonly description: string | null;
	readonly url: string | null;
	readonly color: number | null;
	readonly authorName: string | null;
	readonly authorUrl: string | null;
	readonly authorIconUrl: string | null;
	readonly footerText: string | null;
	readonly footerIconUrl: string | null;
	readonly imageUrl: string | null;
	readonly thumbnailUrl: string | null;
	readonly fields: Array<{name: string; value: string; inline: boolean}>;
	readonly timestamp: string | null;
}
export interface DiscordAttachmentInfo {
	readonly name: string;
	readonly url: string;
	readonly contentType: string | null;
	readonly size: number | null;
}
export interface DiscordMessageInfo {
	readonly id: string;
	readonly author: string;
	readonly authorUsername: string | null;
	readonly authorAvatarUrl: string | null;
	readonly authorId: string | null;
	readonly own: boolean;
	readonly pinned: boolean;
	readonly content: string;
	readonly createdAt: string;
	/** Embeds/attachments/stickers: embed-only messages (link
	 * previews, bot posts) have empty content and were previously
	 * shown as （本文表示不可） with the payload dropped here. */
	readonly edited: boolean;
	readonly replyTo: {author: string; content: string} | null;
	readonly reactions: Array<DiscordReactionInfo>;
	/** Started thread on this message, when present. */
	readonly thread: {id: string; name: string; messageCount: number | null} | null;
	readonly embeds: Array<DiscordEmbedInfo>;
	readonly attachments: Array<DiscordAttachmentInfo>;
	readonly stickers: Array<string>;
}

/** Gateway event surfaced to the renderer as an in-app notification. */
export interface DiscordNotification {
	readonly id: string;
	readonly kind: 'mention' | 'dm' | 'voice' | 'guild';
	readonly title: string;
	readonly body: string;
	readonly guildId: string | null;
	readonly channelId: string | null;
	/** Author user id for DM/mention badge placement (never a label). */
	readonly authorId?: string | null;
	readonly createdAt: string;
}

// Minimal structural types for the dynamically imported libraries, so
// the app still builds/runs when the optional packages are absent.
interface CollectionLike<V> {
	values(): IterableIterator<V>;
	/** discord.js Collection is a Map: O(1) lookup/size when present. */
	get?(id: string): V | undefined;
	readonly size?: number;
}
interface PermissionsLike {
	has(permission: string): boolean;
	toArray(): Array<string>;
}
interface ChannelLike {
	id: string;
	guildId?: string | null;
	name?: string;
	type: number;
	topic?: string | null;
	rateLimitPerUser?: number;
	parentId?: string | null;
	position?: number;
	isTextBased?: () => boolean;
	send?: (content: string) => Promise<{id: string}>;
	messages?: {
		fetch(options: {limit: number} | string): Promise<CollectionLike<MessageLike> | MessageLike>;
	};
	threads?: {create(options: unknown): Promise<{id: string; name?: string}>};
	setName?: (name: string, reason?: string) => Promise<unknown>;
	setTopic?: (topic: string, reason?: string) => Promise<unknown>;
	setRateLimitPerUser?: (seconds: number, reason?: string) => Promise<unknown>;
	delete?: (reason?: string) => Promise<unknown>;
	createInvite?: (options: unknown) => Promise<{code: string; url?: string}>;
	createWebhook?: (options: unknown) => Promise<{id: string; url?: string}>;
	permissionsFor?: (member: MemberLike) => PermissionsLike | null;
	recipientId?: string | null;
	recipient?: {id?: string} | null;
	userLimit?: number;
	messageCount?: number | null;
	archived?: boolean;
}
interface EmbedLike {
	title?: string | null;
	description?: string | null;
	url?: string | null;
	color?: number | null;
	author?: {name?: string | null; url?: string | null; iconURL?: string | null} | null;
	footer?: {text?: string | null; iconURL?: string | null} | null;
	image?: {url?: string | null} | null;
	thumbnail?: {url?: string | null} | null;
	fields?: Array<{name?: string; value?: string; inline?: boolean}>;
	timestamp?: string | null;
}
interface AttachmentLike {
	name?: string | null;
	url?: string | null;
	contentType?: string | null;
	size?: number | null;
}
interface MessageLike {
	id: string;
	content?: string;
	pinned?: boolean;
	embeds?: Array<EmbedLike>;
	attachments?: CollectionLike<AttachmentLike>;
	stickers?: CollectionLike<{name?: string | null}>;
	createdAt?: Date;
	author?: {id?: string; username?: string; tag?: string; globalName?: string | null; displayAvatarURL?: () => string};
	member?: {displayName?: string; displayAvatarURL?: () => string} | null;
	delete?: () => Promise<unknown>;
	edit?: (content: string) => Promise<MessageLike | unknown>;
	pin?: (reason?: string) => Promise<unknown>;
	unpin?: (reason?: string) => Promise<unknown>;
	startThread?: (options: unknown) => Promise<{id: string; name?: string}>;
	hasThread?: boolean;
	thread?: {id: string; name?: string; messageCount?: number | null} | null;
	reactions?: CollectionLike<{emoji?: {id?: string | null; name?: string | null; animated?: boolean}; count?: number; me?: boolean}>;
	react?: (emoji: string) => Promise<unknown>;
	editedAt?: Date | null;
	mentions?: {repliedUser?: {globalName?: string | null; username?: string} | null};
	reference?: {messageId?: string} | null;
	fetchReference?: () => Promise<MessageLike>;
}
interface RoleLike {
	id: string;
	name: string;
	position: number;
	hoist?: boolean;
	color?: number;
	managed?: boolean;
	members?: CollectionLike<MemberLike>;
}
interface MemberLike {
	id: string;
	displayName?: string;
	displayAvatarURL?: () => string;
	presence?: {status?: string} | null;
	nickname?: string | null;
	communicationDisabledUntil?: Date | null;
	permissions?: PermissionsLike;
	roles?: {
		cache: CollectionLike<RoleLike>;
		highest?: RoleLike;
		add(roleId: string, reason?: string): Promise<unknown>;
		remove(roleId: string, reason?: string): Promise<unknown>;
	};
	user?: {
		id?: string;
		username?: string;
		globalName?: string | null;
		displayAvatarURL?: () => string;
		bot?: boolean;
		createDM?: () => Promise<ChannelLike>;
	};
	send?: (content: string) => Promise<{id: string}>;
	createDM?: () => Promise<ChannelLike>;
	kick?: (reason?: string) => Promise<unknown>;
	ban?: (options: unknown) => Promise<unknown>;
	timeout?: (ms: number | null, reason?: string) => Promise<unknown>;
	voice?: {
		channelId?: string | null;
		channel?: {name?: string} | null;
		selfMute?: boolean;
		selfDeaf?: boolean;
		serverMute?: boolean;
		serverDeaf?: boolean;
		setChannel?: (channelId: string | null, reason?: string) => Promise<unknown>;
		disconnect?: (reason?: string) => Promise<unknown>;
		setMute?: (mute: boolean, reason?: string) => Promise<unknown>;
	};
}
interface GuildLike {
	id: string;
	name: string;
	iconURL?: () => string | null;
	ownerId?: string;
	memberCount?: number;
	voiceAdapterCreator: unknown;
	channels: {
		cache: CollectionLike<ChannelLike>;
		fetch(id?: string): Promise<CollectionLike<ChannelLike | null> | ChannelLike | null>;
		create(options: unknown): Promise<ChannelLike>;
	};
	members: {
		cache: CollectionLike<MemberLike>;
		me?: MemberLike | null;
		fetch(options?: {limit?: number} | string): Promise<CollectionLike<MemberLike> | MemberLike>;
	};
	roles: {cache: CollectionLike<RoleLike>; fetch(): Promise<CollectionLike<RoleLike | null>>};
	emojis: {cache: CollectionLike<{id: string; name?: string; animated?: boolean}>};
	scheduledEvents: {
		cache: CollectionLike<{id: string; name: string; scheduledStartAt?: Date | null; channelId?: string | null}>;
		fetch(): Promise<unknown>;
	};
	fetchWebhooks?: () => Promise<
		CollectionLike<{id: string; name?: string; channelId?: string; delete?: (reason?: string) => Promise<unknown>}>
	>;
	invites?: {
		fetch(): Promise<
			CollectionLike<{code: string; channelId?: string; uses?: number; expiresAt?: Date | null}>
		>;
	};
}
interface ClientLike {
	login(token: string): Promise<string>;
	destroy(): Promise<void>;
	on(event: string, handler: (...args: Array<never>) => void): void;
	user?: {
		id?: string;
		tag?: string;
		username?: string;
		globalName?: string | null;
		displayAvatarURL?: () => string;
		setPresence?: (presence: unknown) => unknown;
	} | null;
	guilds: {
		cache: CollectionLike<GuildLike>;
		fetch(id?: string): Promise<GuildLike | CollectionLike<GuildLike>>;
	};
	channels: {
		cache?: CollectionLike<ChannelLike>;
		fetch(id: string): Promise<ChannelLike | null>;
	};
	users?: {
		fetch(id: string): Promise<{id: string; createDM?: () => Promise<ChannelLike>}>;
	};
	rest?: {get(route: string, options?: {query?: URLSearchParams}): Promise<unknown>};
}
interface VoiceReceiverLike {
	speaking: {on(event: string, handler: (userId: string) => void): void};
	subscribe(
		userId: string,
		options?: unknown,
	): {on(event: string, handler: (chunk: Buffer) => void): void; destroy?: () => void};
	/** Internal @discordjs/voice UDP entry point. Wrapped (when
	 * present) by the RTP reorder buffer below; the library
	 * registers `receiver.onUdpMessage` on its UDP socket when
	 * networking attaches, so wrapping synchronously right after
	 * joinVoiceChannel returns puts the buffer in front of
	 * decrypt/DAVE/decode. Absent/changed shape = pass-through. */
	onUdpMessage?: (msg: Buffer) => void;
	ssrcMap?: {get(ssrc: number): {userId?: string} | undefined};
}
interface VoiceConnectionLike {
	destroy(): void;
	subscribe(player: unknown): unknown;
	receiver?: VoiceReceiverLike;
	state?: {status?: string};
	on?(event: string, handler: (...args: Array<never>) => void): void;
}
interface AudioPlayerLike {
	play(resource: unknown): void;
	stop(): void;
	pause(): boolean;
	unpause(): boolean;
	state?: {status?: string};
	on?(event: string, handler: (...args: Array<never>) => void): void;
}

// Guilds (1) + GuildVoiceStates (128) + GuildMessages (512) +
// DirectMessages (4096, for Bot DM notifications).
// Privileged intents are staged, not all-or-nothing: login tries
// MessageContent (32768) + GuildMembers (2), then MessageContent
// alone, then GuildMembers alone, then base only. Whichever
// combination the Developer Portal approved lands; an unapproved
// intent ("disallowed intents") falls through to the next stage
// instead of failing login or silently dropping the other intent
// that WAS approved. GuildPresences (256) is never requested.
const DISCORD_INTENTS = 1 + 128 + 512 + 4096;
export const DISCORD_INTENT_GUILD_MEMBERS = 2;
export const DISCORD_INTENT_MESSAGE_CONTENT = 32768;
export interface DiscordIntentStage {
	readonly intents: number;
	readonly guildMembers: boolean;
	readonly messageContent: boolean;
}
/** Login attempt order: both privileged, each alone, then base. */
export const DISCORD_INTENT_STAGES: ReadonlyArray<DiscordIntentStage> = [
	{intents: DISCORD_INTENTS + DISCORD_INTENT_MESSAGE_CONTENT + DISCORD_INTENT_GUILD_MEMBERS, guildMembers: true, messageContent: true},
	{intents: DISCORD_INTENTS + DISCORD_INTENT_MESSAGE_CONTENT, guildMembers: false, messageContent: true},
	{intents: DISCORD_INTENTS + DISCORD_INTENT_GUILD_MEMBERS, guildMembers: true, messageContent: false},
	{intents: DISCORD_INTENTS, guildMembers: false, messageContent: false},
];
export function isDisallowedIntentsError(error: unknown): boolean {
	return /disallowed intents/i.test(error instanceof Error ? error.message : String(error));
}
/** Fixed invisible presence: offline display, no activity. Not a setting. */
export const DISCORD_PRESENCE = DISCORD_FIXED_PRESENCE;
const SEND_MESSAGE_COOLDOWN_MS = 1500;
export const DISCORD_MESSAGE_MAX_LENGTH = 2000;
const MAX_MESSAGE_LENGTH = DISCORD_MESSAGE_MAX_LENGTH;
/** Caller deadline for one message send/edit (channel resolve +
 * REST). discord.js has no AbortSignal for these calls, so a
 * hung/rate-limit-queued request cannot be cancelled; the
 * deadline bounds the caller's pending state, the late result
 * is discarded (never reported as a late success), and the
 * mutation slot stays held by the zombie until it settles or
 * the abandon bound passes, so a retry cannot silently
 * duplicate a send that may still land. */
export const DISCORD_MESSAGE_SEND_TIMEOUT_MS = 15_000;
export const DISCORD_MESSAGE_SEND_ABANDON_MS = 45_000;
export const DISCORD_MESSAGE_SEND_TIMEOUT_ERROR =
	'メッセージの送信／編集が時間内に完了しませんでした。Discord側に届いた可能性があるため、履歴を確認してから再送してください。';
export const DISCORD_MESSAGE_SEND_BUSY_ERROR =
	'前回のメッセージ送信／編集の結果を確認中です。完了するか時間切れになるまで待ってから再送してください（重複送信防止）。';

export class DiscordMessageSendTimeoutError extends Error {
	constructor() {
		super(DISCORD_MESSAGE_SEND_TIMEOUT_ERROR);
		this.name = 'DiscordMessageSendTimeoutError';
	}
}

/**
 * Single-flight gate for message send/edit with a caller
 * deadline and a zombie slot. One mutation at a time (the
 * existing global send cooldown already serializes intent);
 * a concurrent attempt fails explicitly instead of racing
 * two REST calls past the cooldown check. Generation: every
 * accepted mutation gets a monotonic generation; only the
 * current generation may report success — a result landing
 * after its deadline (or after a newer mutation was accepted
 * past the abandon bound) is discarded by the race and can
 * never flip the UI to a late success.
 */
export class DiscordMessageMutationGate {
	private generation = 0;
	private busyUntilSettle: Promise<unknown> | null = null;
	private busySinceMs = 0;

	get currentGeneration(): number {
		return this.generation;
	}
	get busy(): boolean {
		return this.busyUntilSettle != null;
	}

	async run<T>(
		operation: (generation: number) => Promise<T>,
		options?: {readonly timeoutMs?: number; readonly abandonMs?: number; readonly nowMs?: () => number},
	): Promise<T> {
		const nowMs = options?.nowMs ?? Date.now;
		const abandonMs = options?.abandonMs ?? DISCORD_MESSAGE_SEND_ABANDON_MS;
		if (this.busyUntilSettle != null && nowMs() - this.busySinceMs < abandonMs) {
			throw new Error(DISCORD_MESSAGE_SEND_BUSY_ERROR);
		}
		const generation = ++this.generation;
		this.busySinceMs = nowMs();
		let operationPromise: Promise<T>;
		try {
			operationPromise = Promise.resolve(operation(generation));
		} catch (error) {
			operationPromise = Promise.reject(error);
		}
		this.busyUntilSettle = operationPromise;
		const release = (): void => {
			if (this.busyUntilSettle === operationPromise) this.busyUntilSettle = null;
		};
		// The slot is held until the underlying REST settles,
		// even past the caller deadline (zombie), so a retry
		// cannot duplicate a send that may still land. Past
		// the abandon bound a new mutation may take the slot;
		// the zombie's late settle then releases nothing.
		void operationPromise.then(release, release);
		const timeoutMs = options?.timeoutMs ?? DISCORD_MESSAGE_SEND_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | null = null;
		try {
			return await Promise.race([
				operationPromise,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new DiscordMessageSendTimeoutError()), timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer != null) clearTimeout(timer);
		}
	}
}
const discordMessageMutationGate = new DiscordMessageMutationGate();
export function discordMessageMutationBusy(): boolean {
	return discordMessageMutationGate.busy;
}

let client: ClientLike | null = null;
// Login/join generations: disconnect (or a newer join) invalidates
// any in-flight attempt, so a slow Gateway/voice handshake can
// never resurrect a session the user already cancelled, and a
// stale attempt's cleanup can never tear down its successor.
let sessionGeneration = 0;
let loginInFlight: Promise<DiscordActionResult<DiscordBotState>> | null = null;
let voiceJoinGeneration = 0;
let voiceLib: Record<string, unknown> | null = null;
let connection: VoiceConnectionLike | null = null;
let player: AudioPlayerLike | null = null;
let pcmPush: ((chunk: Buffer) => void) | null = null;
let sending = false;
/** Opus egress proof state (see DiscordBotState.sendProof). */
let sendProof: DiscordBotState['sendProof'] = 'idle';
let sendProofArmedAtMs = 0;
let sendProofBaselineOpus: number | null = null;
let sendProofBaselinePcmBytes = 0;
/** Silence-prime frames queued before the gate opened: their
 * Opus packets dispatch after the baseline and must not prove
 * Master egress, so proof requires packets beyond them. */
let sendProofPrimeFrames = 0;
let sendProofTimer: ReturnType<typeof setInterval> | null = null;
let lastOpusPacketsSent = 0;
let lastOpusSentAtMs: number | null = null;
let lastOpusIncreaseAtMs = 0;
let daveTransitionId: number | null = null;
let daveTransitionedAtMs: number | null = null;
export const DISCORD_SEND_PROOF_TIMEOUT_MS = 8_000;
export const DISCORD_SEND_PROOF_STALL_MS = 6_000;
export const DISCORD_SEND_PROOF_POLL_MS = 250;

/**
 * Pure send-proof evaluation. Proven only when the DAVE
 * transition executed, Opus packets dispatched past the
 * baseline taken at first Master PCM, and Master PCM bytes
 * entered the stream past the arm baseline. Prime silence
 * alone, PCM pushes alone, or packets before the DAVE
 * transition never prove egress. Past the deadline without
 * proof is explicit failure, not "sending".
 */
export function evaluateDiscordSendProof(input: {
	readonly armedAtMs: number;
	readonly nowMs: number;
	readonly timeoutMs?: number;
	readonly daveTransitionedAtMs: number | null;
	readonly baselineOpusPackets: number | null;
	readonly opusPacketsSent: number;
	readonly baselinePcmBytes: number;
	readonly sentPcmBytes: number;
	/** Prime-silence Opus frames to exclude past the baseline. */
	readonly primeFrames?: number;
}): 'proven' | 'awaiting-opus' | 'failed' {
	const proven =
		input.daveTransitionedAtMs != null &&
		input.baselineOpusPackets != null &&
		input.opusPacketsSent > input.baselineOpusPackets + (input.primeFrames ?? 0) &&
		input.sentPcmBytes > input.baselinePcmBytes;
	if (proven) return 'proven';
	if (input.nowMs - input.armedAtMs > (input.timeoutMs ?? DISCORD_SEND_PROOF_TIMEOUT_MS)) {
		return 'failed';
	}
	return 'awaiting-opus';
}

/** Live Opus dispatch counter from @discordjs/voice networking
 * state (packetsPlayed increments at UDP send, after DAVE
 * encryption). Defensive: shape changes read as 0/unproven. */
function readOpusPacketsSent(): number {
	try {
		const networking = (connection?.state as {networking?: unknown} | undefined)?.networking as
			| {state?: {connectionData?: {packetsPlayed?: unknown}; dave?: {lastTransitionId?: unknown}}}
			| undefined;
		const packets = networking?.state?.connectionData?.packetsPlayed;
		// DAVE transition fallback: if the 'transitioned' event
		// fired before our listener attached, the executed
		// transition id on the session still proves it.
		const lastTransition = networking?.state?.dave?.lastTransitionId;
		if (daveTransitionedAtMs == null && typeof lastTransition === 'number') {
			daveTransitionId = lastTransition;
			// Discovery time is not transition time: packets/PCM
			// from before discovery cannot prove egress under
			// this epoch, so an in-flight proof re-baselines
			// (and a proven claim drops back to awaiting).
			daveTransitionedAtMs = Date.now();
			if (sending && sendProof !== 'idle' && sendProof !== 'failed') {
				sendProof = 'awaiting-opus';
				sendProofArmedAtMs = Date.now();
				sendProofBaselineOpus = null;
				sendProofBaselinePcmBytes = sentPcmBytes;
			}
		}
		return typeof packets === 'number' && Number.isFinite(packets) ? packets : 0;
	} catch {
		return 0;
	}
}

function stopSendProofTimer(): void {
	if (sendProofTimer != null) clearInterval(sendProofTimer);
	sendProofTimer = null;
}

function failSendProof(reason: string): void {
	stopSendProofTimer();
	voiceError = reason;
	resetSending();
	sendProof = 'failed';
	notifyVoiceStateChanged();
}

function pollSendProof(): void {
	if (!sending) {
		stopSendProofTimer();
		return;
	}
	const nowMs = Date.now();
	const opusPacketsSent = readOpusPacketsSent();
	if (opusPacketsSent < lastOpusPacketsSent) {
		// Counter went backwards: a new connection/epoch replaced
		// the old one. Old proof never carries over.
		lastOpusPacketsSent = opusPacketsSent;
		lastOpusIncreaseAtMs = 0;
		if (sendProof === 'proven') {
			sendProof = 'awaiting-opus';
			sendProofArmedAtMs = nowMs;
			sendProofBaselineOpus = null;
			sendProofBaselinePcmBytes = sentPcmBytes;
		}
	}
	if (opusPacketsSent > lastOpusPacketsSent) {
		lastOpusPacketsSent = opusPacketsSent;
		lastOpusSentAtMs = nowMs;
		lastOpusIncreaseAtMs = nowMs;
	}
	if (sendProof === 'awaiting-opus') {
		const result = evaluateDiscordSendProof({
			armedAtMs: sendProofArmedAtMs,
			nowMs,
			daveTransitionedAtMs,
			baselineOpusPackets: sendProofBaselineOpus,
			opusPacketsSent,
			baselinePcmBytes: sendProofBaselinePcmBytes,
			sentPcmBytes,
			primeFrames: sendProofPrimeFrames,
		});
		if (result === 'proven') {
			sendProof = 'proven';
			lastOpusIncreaseAtMs = nowMs;
			notifyVoiceStateChanged();
		} else if (result === 'failed') {
			failSendProof(
				'Mix送信の送出を確認できませんでした（DAVE遷移後のOpus送出なし）。無送信にしています。再度「Mix送信を開始」してください。',
			);
		}
		return;
	}
	if (
		sendProof === 'proven' &&
		lastOpusIncreaseAtMs > 0 &&
		nowMs - lastOpusIncreaseAtMs > DISCORD_SEND_PROOF_STALL_MS
	) {
		failSendProof(
			'Mix送信のOpus送出が停止しました。無送信にしています。再度「Mix送信を開始」してください。',
		);
	}
}

/** Arm proof tracking at send start; baselines exclude the
 * silence prime (PCM baseline) and pre-PCM packets (Opus
 * baseline is taken at the first Master PCM push). */
function armSendProof(primeBytes = 0): void {
	stopSendProofTimer();
	sendProof = 'awaiting-opus';
	sendProofArmedAtMs = Date.now();
	sendProofBaselineOpus = null;
	sendProofBaselinePcmBytes = sentPcmBytes;
	sendProofPrimeFrames = Math.ceil(primeBytes / DISCORD_SEND_FRAME_BYTES);
	lastOpusPacketsSent = readOpusPacketsSent();
	lastOpusIncreaseAtMs = 0;
	sendProofTimer = setInterval(pollSendProof, DISCORD_SEND_PROOF_POLL_MS);
	sendProofTimer.unref?.();
}
let voiceGuildId: string | null = null;
let voiceChannelId: string | null = null;
let voiceStatus: DiscordBotState['voiceStatus'] = 'idle';
let voiceError: string | null = null;
let memberIntentEnabled = false;
let messageContentIntentEnabled = false;
let botCanSpeak = true;
let lastError: string | null = null;
let lastMessageAt = 0;
let receiving = false;
let receivedBytes = 0;
let sentPcmBytes = 0;
let receivedPcmBytes = 0;
let decodedPcmBytes = 0;
let receiveSinkFrames = 0;
let lastReceiveSinkAtMs: number | null = null;
let lastDecodedPcmAtMs: number | null = null;
let receiveRendererSinkFrames = 0;
/** Renderer sink counter is cumulative for the renderer's
 * lifetime and never resets on join/leave. The first report
 * after a proof reset only establishes this baseline; frames
 * at or below it are a previous join's and prove nothing. */
let receiveRendererSinkBaseline: number | null = null;
let lastReceiveRendererSinkAtMs: number | null = null;
let receiveRendererContextState: string | null = null;
let receivePlaybackError: string | null = null;
let receiveSinkFailures = 0;
/** Decoded PCM queued but no sink advance for this long is a
 * named stall, not silence: the pacing tick delivers every
 * 20 ms, so 1 s without a sink frame while audio is queued
 * means the tick/sink/renderer path is broken. A speaker
 * simply stopping drains the queue (PLC tail) and is idle. */
export const DISCORD_RECEIVE_SINK_STALL_MS = 1_000;

export type DiscordReceivePlaybackProof = DiscordBotState['receivePlaybackProof'];

/** Pure receive-playback proof evaluation (see state fields). */
export function evaluateDiscordReceivePlayback(input: {
	readonly receiving: boolean;
	readonly deafened: boolean;
	readonly nowMs: number;
	readonly decodedPcmBytes: number;
	readonly lastDecodedPcmAtMs: number | null;
	readonly receiveSinkFrames: number;
	readonly lastReceiveSinkAtMs: number | null;
	readonly receiveRendererSinkFrames: number;
	readonly lastReceiveRendererSinkAtMs: number | null;
	readonly queuedSamples: number;
	readonly sinkError: string | null;
	readonly rendererContextState: string | null;
	readonly stallMs?: number;
}): {proof: DiscordReceivePlaybackProof; error: string | null} {
	if (!input.receiving) return {proof: 'idle', error: null};
	// Intentional deafen silence is its own state: queued audio
	// is dropped by design and must never read as a stall.
	if (input.deafened) return {proof: 'deafened', error: null};
	if (input.sinkError != null) return {proof: 'sink-failed', error: input.sinkError};
	if (input.rendererContextState === 'suspended' && input.decodedPcmBytes > 0) {
		return {
			proof: 'sink-failed',
			error: 'Discord受信の再生が一時停止中です（AudioContext suspended）。画面をクリックするか出力デバイスを確認してください。',
		};
	}
	if (input.decodedPcmBytes === 0 || input.lastDecodedPcmAtMs == null) {
		return {proof: 'awaiting-sink', error: null};
	}
	const stallMs = input.stallMs ?? DISCORD_RECEIVE_SINK_STALL_MS;
	const sinkAt = input.lastReceiveRendererSinkAtMs ?? input.lastReceiveSinkAtMs;
	const sinkFrames = input.receiveRendererSinkFrames > 0
		? input.receiveRendererSinkFrames
		: input.receiveSinkFrames;
	// Audio is decoded and still queued, but nothing reached
	// the sink within the stall bound: name the broken hop.
	if (
		input.queuedSamples > 0 &&
		input.nowMs - input.lastDecodedPcmAtMs > stallMs &&
		(sinkAt == null || input.nowMs - sinkAt > stallMs)
	) {
		return {
			proof: 'stalled',
			error: 'Discord受信音声が復号できても再生sinkへ届いていません（停滞）。出力デバイスと再生状態を確認してください。',
		};
	}
	// Proven only when the renderer worklet accepted frames at
	// or after the latest decoded PCM (within one stall bound
	// of it, so an old utterance cannot prove a new one).
	if (
		input.receiveRendererSinkFrames > 0 &&
		input.lastReceiveRendererSinkAtMs != null &&
		input.lastReceiveRendererSinkAtMs >= input.lastDecodedPcmAtMs - stallMs
	) {
		return {proof: 'proven', error: null};
	}
	if (sinkFrames > 0 && sinkAt != null && input.nowMs - sinkAt > stallMs && input.queuedSamples > 0) {
		return {
			proof: 'stalled',
			error: 'Discord受信の再生sinkが停滞しています。出力デバイスと再生状態を確認してください。',
		};
	}
	return {proof: 'awaiting-sink', error: null};
}

function resetReceivePlaybackProof(): void {
	decodedPcmBytes = 0;
	receiveSinkFrames = 0;
	lastReceiveSinkAtMs = null;
	lastDecodedPcmAtMs = null;
	receiveRendererSinkFrames = 0;
	receiveRendererSinkBaseline = null;
	lastReceiveRendererSinkAtMs = null;
	receiveRendererContextState = null;
	receivePlaybackError = null;
	receiveSinkFailures = 0;
}

function noteReceiveSinkFailure(message: string): void {
	receiveSinkFailures += 1;
	receivePlaybackError = message;
}

/** Renderer worklet sink report (IPC): frames actually posted
 * to the playback worklet, its AudioContext state, and any
 * start failure. Validated/capped here; a stale report from
 * a previous join cannot prove the current one because the
 * counters reset on join/leave and only grow. */
export function noteDiscordReceivePlaybackReport(report: unknown): void {
	if (report == null || typeof report !== 'object') return;
	const record = report as Record<string, unknown>;
	const frames = record.frames;
	let framesThisJoin = 0;
	if (typeof frames === 'number' && Number.isFinite(frames) && frames >= 0) {
		const capped = Math.min(Math.floor(frames), Number.MAX_SAFE_INTEGER);
		if (receiveRendererSinkBaseline == null || capped < receiveRendererSinkBaseline) {
			// First report after reset (or renderer restarted and
			// its counter went backwards): baseline only.
			receiveRendererSinkBaseline = capped;
		}
		framesThisJoin = capped - receiveRendererSinkBaseline;
		if (framesThisJoin > receiveRendererSinkFrames) {
			receiveRendererSinkFrames = framesThisJoin;
			lastReceiveRendererSinkAtMs = Date.now();
			// A live renderer sink clears a previous sink failure.
			if (receivePlaybackError != null && record.error == null) receivePlaybackError = null;
		}
	}
	// Error/context reports are accepted fail-closed: a stale
	// one can name a failure, but suppressing it could hide a
	// real sink failure before any frame this join. Frames
	// themselves never carry over (baseline above).
	if (typeof record.contextState === 'string' && record.contextState.length <= 32) {
		receiveRendererContextState = record.contextState;
	}
	if (typeof record.error === 'string' && record.error !== '') {
		noteReceiveSinkFailure(record.error.slice(0, 300));
	}
}
let sentFrames = 0;
let sendPeakDb = -120;
let droppedSendBytes = 0;
let receivedPackets = 0;
let decodedPackets = 0;
let decodeErrors = 0;
let receivedLostPackets = 0;
let receivedReorderedPackets = 0;
let receivedLatePackets = 0;
let receivedPlcFrames = 0;
let receivePeakDb = -120;
let botSelfMute = false;
let botSelfDeaf = false;
let botServerMute = false;
let botServerDeaf = false;
let lastSpeakerId: string | null = null;
const receiveStreams = new Map<string, {destroy?: () => void}>();
/** Rebuilds the send stream+resource (player idle recovery). */
let restartSendResource: (() => void) | null = null;
/** Current send-stream backlog bytes (prime deficit check). */
let sendBacklogBytes: (() => number) | null = null;
/** Per-speaker receive subscription for the current connection. */
let subscribeReceiveUser: ((userId: string) => void) | null = null;
/** Decoded receive PCM (interleaved stereo float32 48 kHz) sink:
 * StudioIpc forwards it to the renderer output-device player.
 * Before 2026-12-15 received audio was only byte-counted and
 * never played, so Discord peers were inaudible. */
let receivePcmSink: ((samples: Float32Array) => boolean | void) | null = null;

export function setDiscordReceivePcmSink(
	sink: ((samples: Float32Array) => boolean | void) | null,
): void {
	receivePcmSink = sink;
}

interface OpusDecoderLike {
	decode(packet: Buffer): Buffer;
	delete(): void;
}
let opusDecoderCtor: (new (rate: number, channels: number) => OpusDecoderLike) | null = null;
const receiveDecoders = new Map<string, OpusDecoderLike>();
/** Receive pacing (2026-12-15 choppy-audio fix): decoded 20 ms
 * frames queue per speaker and a 20 ms tick mixes exactly one
 * frame per speaker. The previous design summed every packet
 * arriving inside a 15 ms window at offset 0, so an early packet
 * overlapped the previous frame (time-compressed garble) and the
 * following window then had a gap; flush cadence also followed
 * packet jitter straight into the playback ring, whose standing
 * fill hit zero at every chunk boundary. Per-speaker FIFOs keep
 * frames sequential; the renderer ring adds the jitter buffer. */
export const RECEIVE_FRAME_FRAMES = 960; // 20 ms at 48 kHz
export const RECEIVE_TICK_MS = 20;
const RECEIVE_QUEUE_CAP_FRAMES = 15; // 300 ms per speaker, drop oldest
/** Max frames one late tick may emit to repay schedule debt.
 * A main-process stall (engine IPC, encode, GC) delays the 20 ms
 * tick while packets keep queueing here; emitting only one frame
 * per tick afterwards releases the backlog at exactly realtime
 * rate, so the renderer ring — drained during the stall — stays
 * at zero standing fill forever and every later jitter underruns
 * (severely choppy, unintelligible receive while send, which has
 * its own player/server buffers, stays smooth). Repaying the
 * debt as one burst chunk moves the backlog into the playback
 * ring where it belongs and restores its jitter headroom. */
export const RECEIVE_MAX_CATCHUP_FRAMES = 12; // 240 ms per tick
/** PLC: a missing frame repeats the last frame decaying; after
 * this many concealed frames the timeline continues as explicit
 * silence, then the speaker is dropped. The sink therefore always
 * receives a continuous 20 ms timeline for short gaps instead of
 * a compressed hole that underruns/reprebuffers the worklet. */
export const RECEIVE_PLC_FRAMES = 3;
export const RECEIVE_SILENCE_FRAMES = 2;
/** Drift servo target standing depth (frames) per speaker. */
export const RECEIVE_TARGET_DEPTH_FRAMES = 2;

interface ReceiveSpeaker {
	/** Interleaved stereo samples not yet played. */
	buffer: Float32Array;
	lastFrame: Float32Array | null;
	/** Consecutive ticks with no real audio (PLC/silence progress). */
	missingTicks: number;
}
const receiveSpeakers = new Map<string, ReceiveSpeaker>();
let receiveTickTimer: ReturnType<typeof setInterval> | null = null;
/** Wall-clock time the next receive tick is due (schedule debt). */
let receiveNextTickAtMs = 0;

/** Frames a tick that fired `lateMs` behind schedule must emit:
 * the frame due now plus one per whole missed 20 ms slot,
 * capped so a long stall cannot dump unbounded audio at once. */
export function receiveCatchupFrames(lateMs: number): number {
	if (!Number.isFinite(lateMs) || lateMs < RECEIVE_TICK_MS) return 1;
	return Math.min(RECEIVE_MAX_CATCHUP_FRAMES, 1 + Math.floor(lateMs / RECEIVE_TICK_MS));
}

/**
 * Samples (per channel) to consume for one 20 ms output frame at a
 * given standing depth: gradual drift servo. Deep queues consume
 * slightly more (time-compress by resampling, max +5%), shallow
 * queues slightly less (stretch, max -2.5%), so clock drift is
 * absorbed inaudibly instead of by frame drops/repeats.
 */
export function receiveConsumeFrames(depthFrames: number): number {
	// Deadband around the target: normal 20 ms jitter oscillates
	// depth 1-3 and must play bit-exact; only sustained drift
	// beyond the band is servoed, gradually.
	if (depthFrames > RECEIVE_TARGET_DEPTH_FRAMES + 1) {
		const adjust = Math.min(48, Math.round((depthFrames - RECEIVE_TARGET_DEPTH_FRAMES - 1) * 12));
		return RECEIVE_FRAME_FRAMES + adjust;
	}
	if (depthFrames < 1) {
		const adjust = Math.max(-24, Math.round((depthFrames - 1) * 24));
		return RECEIVE_FRAME_FRAMES + adjust;
	}
	return RECEIVE_FRAME_FRAMES;
}

/** Linear-resample interleaved stereo `inputFrames` -> 960 frames. */
export function resampleStereoToFrame(input: Float32Array, inputFrames: number): Float32Array {
	const out = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	if (inputFrames <= 0) return out;
	if (inputFrames === RECEIVE_FRAME_FRAMES) {
		out.set(input.subarray(0, RECEIVE_FRAME_FRAMES * 2));
		return out;
	}
	for (let frame = 0; frame < RECEIVE_FRAME_FRAMES; frame++) {
		const pos = (frame * inputFrames) / RECEIVE_FRAME_FRAMES;
		const base = Math.min(inputFrames - 1, Math.floor(pos));
		const frac = pos - base;
		const next = Math.min(inputFrames - 1, base + 1);
		for (let ch = 0; ch < 2; ch++) {
			const a = input[base * 2 + ch] ?? 0;
			const b = input[next * 2 + ch] ?? 0;
			out[frame * 2 + ch] = a + (b - a) * frac;
		}
	}
	return out;
}

/** One PLC frame: last real frame decaying (0.7^n) with a fade to
 * zero across the frame, so concealment never clicks or drones. */
export function plcFrame(lastFrame: Float32Array | null, step: number): Float32Array {
	const out = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	if (lastFrame == null || step >= RECEIVE_PLC_FRAMES) return out;
	const decay = Math.pow(0.7, step + 1);
	for (let frame = 0; frame < RECEIVE_FRAME_FRAMES; frame++) {
		const gain = decay * (1 - frame / RECEIVE_FRAME_FRAMES);
		out[frame * 2] = (lastFrame[frame * 2] ?? 0) * gain;
		out[frame * 2 + 1] = (lastFrame[frame * 2 + 1] ?? 0) * gain;
	}
	return out;
}

/** Mix one 20 ms frame from every speaker; null when no speaker
 * timeline remains (all dropped after their silence tails). */
function mixOneReceiveFrame(): Float32Array | null {
	const mix = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	let any = false;
	for (const [userId, speaker] of receiveSpeakers) {
		const availableFrames = Math.floor(speaker.buffer.length / 2);
		let frame: Float32Array;
		if (availableFrames >= RECEIVE_FRAME_FRAMES / 2) {
			// Real audio: consume per drift servo (stretch a short
			// remainder up to a full frame instead of holing).
			const depth = availableFrames / RECEIVE_FRAME_FRAMES;
			const consume = Math.min(availableFrames, receiveConsumeFrames(depth));
			frame = resampleStereoToFrame(speaker.buffer, consume);
			speaker.buffer = speaker.buffer.slice(consume * 2);
			speaker.lastFrame = frame;
			speaker.missingTicks = 0;
		} else {
			// Missing/short: keep the 20 ms timeline with PLC then
			// explicit silence; drop the speaker only after the
			// silence tail so a resumed packet lands on-timeline.
			if (availableFrames > 0) {
				// A sub-half-frame remainder is stretched into the
				// PLC frame head rather than discarded.
				frame = plcFrame(speaker.lastFrame, speaker.missingTicks);
				const head = resampleStereoToFrame(speaker.buffer, availableFrames);
				for (let i = 0; i < frame.length; i++) frame[i] = (frame[i] ?? 0) * 0.5 + (head[i] ?? 0) * 0.5;
				speaker.buffer = new Float32Array(0);
			} else {
				frame = plcFrame(speaker.lastFrame, speaker.missingTicks);
			}
			speaker.missingTicks += 1;
			if (speaker.missingTicks > RECEIVE_PLC_FRAMES + RECEIVE_SILENCE_FRAMES) {
				receiveSpeakers.delete(userId);
				continue;
			}
		}
		any = true;
		for (let i = 0; i < mix.length; i++) mix[i] = (mix[i] ?? 0) + (frame[i] ?? 0);
	}
	if (!any) return null;
	for (let i = 0; i < mix.length; i++) mix[i] = Math.max(-1, Math.min(1, mix[i] ?? 0));
	return mix;
}

/** Bot self/server deafen: Discord receive playback must be
 * silent, including PCM already queued here or in the renderer
 * ring (the renderer gain follows the same state). */
export function discordBotDeafenedFromState(state: {
	readonly botSelfDeaf: boolean;
	readonly botServerDeaf: boolean;
}): boolean {
	return state.botSelfDeaf || state.botServerDeaf;
}

function discordBotDeafened(): boolean {
	return discordBotDeafenedFromState({botSelfDeaf, botServerDeaf});
}

function receiveTick(): void {
	if (discordBotDeafened()) {
		// Drop queued receive audio instead of playing it out
		// after a server/self deafen lands mid-utterance.
		receiveSpeakers.clear();
		if (receiveTickTimer != null) clearInterval(receiveTickTimer);
		receiveTickTimer = null;
		receiveNextTickAtMs = 0;
		return;
	}
	const now = Date.now();
	// Repay schedule debt: a tick delayed by a main-process stall
	// emits every frame that fell due meanwhile as ONE chunk, so
	// the renderer ring refills immediately instead of starving at
	// zero standing fill while the backlog drains at realtime
	// rate here. Debt beyond the cap is forgiven (the per-speaker
	// queue cap already dropped the oldest audio).
	const framesDue = receiveCatchupFrames(now - receiveNextTickAtMs);
	receiveNextTickAtMs += framesDue * RECEIVE_TICK_MS;
	if (receiveNextTickAtMs <= now) receiveNextTickAtMs = now + RECEIVE_TICK_MS;
	const frames: Array<Float32Array> = [];
	for (let i = 0; i < framesDue; i++) {
		const frame = mixOneReceiveFrame();
		if (frame == null) break;
		frames.push(frame);
	}
	if (frames.length === 0) {
		if (receiveTickTimer != null) clearInterval(receiveTickTimer);
		receiveTickTimer = null;
		receiveNextTickAtMs = 0;
		return;
	}
	let chunk: Float32Array;
	if (frames.length === 1) {
		chunk = frames[0]!;
	} else {
		chunk = new Float32Array(frames.length * RECEIVE_FRAME_FRAMES * 2);
		frames.forEach((frame, index) => {
			chunk.set(frame, index * RECEIVE_FRAME_FRAMES * 2);
		});
	}
	if (receivePcmSink == null) {
		// Decoded audio with nowhere to play is a named sink
		// failure, never silent drop (the old optional-call
		// discarded every frame while state claimed 再生).
		noteReceiveSinkFailure(
			'Discord受信の再生sinkが接続されていません。アプリ画面を開いて出力デバイスを確認してください。',
		);
		return;
	}
	try {
		const delivered = receivePcmSink(chunk);
		if (delivered === false) {
			noteReceiveSinkFailure(
				'Discord受信音声を再生画面へ届けられませんでした。アプリ画面を開いて出力デバイスを確認してください。',
			);
			return;
		}
		receiveSinkFrames += frames.length;
		// s16-equivalent bytes, matching the pre-proof scale.
		receivedPcmBytes += chunk.length * 2;
		lastReceiveSinkAtMs = Date.now();
		if (receiveRendererSinkFrames > 0) receivePlaybackError = null;
	} catch (error) {
		// Playback sink failure must not break the voice
		// connection, but it must be named in state.
		noteReceiveSinkFailure(
			`Discord受信の再生sinkでエラーが発生しました: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function ensureReceiveTick(): void {
	if (receiveTickTimer == null && receiveSpeakers.size > 0) {
		receiveNextTickAtMs = Date.now() + RECEIVE_TICK_MS;
		receiveTickTimer = setInterval(receiveTick, RECEIVE_TICK_MS);
	}
}

/** Hard cap on simultaneous receive timelines (voice participants
 * are far below this; the cap only stops unbounded growth from
 * SSRC/user churn). Oldest timeline is evicted first. */
export const RECEIVE_MAX_SPEAKERS = 128;

/** Queue one decoded packet (any frame size) for paced mixing.
 * The per-speaker queue is bounded (drop-oldest at
 * RECEIVE_QUEUE_CAP_FRAMES) so a stalled tick cannot accumulate
 * unbounded audio. */
export function queueReceivedPcm(userId: string, samples: Float32Array): void {
	// Deafened Bot: never queue receive audio for playback,
	// even from a stream that outlived the deafen update.
	// Proof reads 'deafened', distinct from stall/failure.
	if (discordBotDeafened()) return;
	decodedPcmBytes += samples.length * 2;
	lastDecodedPcmAtMs = Date.now();
	let speaker = receiveSpeakers.get(userId);
	if (speaker == null) {
		while (receiveSpeakers.size >= RECEIVE_MAX_SPEAKERS) {
			const oldest = receiveSpeakers.keys().next().value as string;
			receiveSpeakers.delete(oldest);
		}
		speaker = {buffer: new Float32Array(0), lastFrame: null, missingTicks: 0};
		receiveSpeakers.set(userId, speaker);
	} else {
		// LRU touch: actively speaking users are evicted last.
		receiveSpeakers.delete(userId);
		receiveSpeakers.set(userId, speaker);
	}
	const joined = new Float32Array(speaker.buffer.length + samples.length);
	joined.set(speaker.buffer);
	joined.set(samples, speaker.buffer.length);
	const capSamples = RECEIVE_QUEUE_CAP_FRAMES * RECEIVE_FRAME_FRAMES * 2;
	speaker.buffer = joined.length > capSamples ? joined.slice(joined.length - capSamples) : joined;
	speaker.missingTicks = 0;
	ensureReceiveTick();
}

/** Queued (not yet played) samples for one speaker; diagnostics/tests. */
export function receiveSpeakerQueuedSamples(userId: string): number {
	return receiveSpeakers.get(userId)?.buffer.length ?? 0;
}

/** Consecutive stream failures per user (resubscribe backoff). */
const receiveStreamFailures = new Map<string, number>();

/** Resubscribe delay after the n-th consecutive stream failure:
 * 50 ms first (decrypt ratchet usually recovers at once), then
 * exponential backoff capped at 5 s so a persistent failure
 * cannot spin, but recovery is never abandoned while receiving. */
export function receiveResubscribeDelayMs(consecutiveFailures: number): number {
	if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 1) return 50;
	return Math.min(5000, 50 * 2 ** Math.min(7, Math.floor(consecutiveFailures) - 1));
}

/**
 * A receive stream error/end must not discard the speaker's
 * queued audio or kill playback: the queue and last frame stay,
 * the pacing tick plays the queue out, then PLC/fade + silence
 * tail (mixOneReceiveFrame) bridges until the resubscribed
 * stream delivers again. Returns the resubscribe delay for an
 * error (null for a clean end / when not receiving).
 */
export function noteReceiveStreamFailure(userId: string, isError: boolean): number | null {
	ensureReceiveTick();
	if (!isError) return null;
	const failures = (receiveStreamFailures.get(userId) ?? 0) + 1;
	if (!receiveStreamFailures.has(userId)) pruneBoundedMap(receiveStreamFailures, RECEIVE_USER_MAP_CAP);
	receiveStreamFailures.set(userId, failures);
	return receiving ? receiveResubscribeDelayMs(failures) : null;
}

/** Real decoded data resets the failure backoff. */
export function noteReceiveStreamData(userId: string): void {
	receiveStreamFailures.delete(userId);
}

/** Drop oldest entries until a per-user bookkeeping map fits. */
export const RECEIVE_USER_MAP_CAP = 256;
function pruneBoundedMap<K, V>(map: Map<K, V>, cap: number): void {
	while (map.size >= cap) {
		const oldest = map.keys().next().value as K;
		map.delete(oldest);
	}
}

/**
 * RTP reorder/loss layer (2026-12-15, "only same-host send/receive
 * is stable"): @discordjs/voice's receiver pushes Opus packets in
 * raw UDP arrival order — no sequence/timestamp is exposed, no
 * reordering, no loss detection, and a decrypt failure destroys
 * the speaker's stream. On the same host/LAN packets arrive
 * in-order and lossless, so receive sounded fine; from a remote
 * peer, WAN reordering decoded frames out of order (garble),
 * loss silently compressed the timeline by 20 ms per packet with
 * a decoder-state discontinuity, and DAVE decrypt of a reordered
 * frame could kill the subscription until the next >100 ms
 * silence gap. This buffer sits in front of the library's UDP
 * handler: in-order packets pass immediately (zero added latency
 * in the stable case), out-of-order packets wait up to
 * RECEIVE_REORDER_WINDOW_MS for the missing sequence, a gap that
 * outlives the window is declared lost (counted, and concealed
 * with Opus PLC at the correct position by the decode handler),
 * and late/duplicate packets are dropped instead of decoded out
 * of order. Sequence arithmetic is 16-bit wrap-safe; a jump far
 * beyond the window resyncs (SSRC reuse / new session) instead
 * of declaring thousands of lost frames.
 */
export const RECEIVE_REORDER_WINDOW_MS = 80;
export const RECEIVE_REORDER_MAX_PACKETS = 25; // 500 ms hard cap
export const RECEIVE_MAX_PLC_INSERT_FRAMES = 5;
/** Pending PLC older than this is stale (utterance already over). */
export const RECEIVE_PLC_PENDING_TTL_MS = 500;

/** Forward distance from `expected` to `seq` in 16-bit RTP space. */
export function rtpSeqDiff(seq: number, expected: number): number {
	return (seq - expected + 0x10000) % 0x10000;
}

export interface RtpRelease {
	packets: Array<Buffer>;
	lost: number;
	droppedLate: number;
	reordered: number;
}

export class RtpReorderBuffer {
	private expected: number | null = null;
	private readonly buffered = new Map<number, Buffer>();
	private gapSinceMs: number | null = null;

	get hasGap(): boolean {
		return this.gapSinceMs != null && this.buffered.size > 0;
	}

	reset(): void {
		this.expected = null;
		this.buffered.clear();
		this.gapSinceMs = null;
	}

	private drain(release: RtpRelease): void {
		while (this.expected != null && this.buffered.has(this.expected)) {
			release.packets.push(this.buffered.get(this.expected)!);
			this.buffered.delete(this.expected);
			this.expected = (this.expected + 1) % 0x10000;
		}
		if (this.buffered.size === 0) this.gapSinceMs = null;
	}

	/** Declare every sequence before the lowest buffered one lost
	 * and release the consecutive run behind it. */
	private declareLoss(release: RtpRelease, nowMs: number): void {
		if (this.expected == null || this.buffered.size === 0) return;
		let lowest = -1;
		let lowestDiff = Number.POSITIVE_INFINITY;
		for (const seq of this.buffered.keys()) {
			const diff = rtpSeqDiff(seq, this.expected);
			if (diff < lowestDiff) {
				lowestDiff = diff;
				lowest = seq;
			}
		}
		if (lowest < 0) return;
		release.lost += lowestDiff;
		this.expected = lowest;
		this.drain(release);
		this.gapSinceMs = this.buffered.size > 0 ? nowMs : null;
	}

	push(seq: number, packet: Buffer, nowMs: number): RtpRelease {
		const release: RtpRelease = {packets: [], lost: 0, droppedLate: 0, reordered: 0};
		seq %= 0x10000;
		if (this.expected == null) {
			this.expected = (seq + 1) % 0x10000;
			release.packets.push(packet);
			return release;
		}
		const diff = rtpSeqDiff(seq, this.expected);
		if (diff === 0) {
			release.packets.push(packet);
			this.expected = (this.expected + 1) % 0x10000;
			this.drain(release);
			if (this.buffered.size > 0 && this.gapSinceMs == null) this.gapSinceMs = nowMs;
			return release;
		}
		if (diff >= 0x8000) {
			// Already played or declared lost: decoding it now
			// would insert out-of-order audio.
			release.droppedLate += 1;
			return release;
		}
		if (diff > RECEIVE_REORDER_MAX_PACKETS) {
			// Far-future jump: new session/SSRC reuse, not a
			// 500 ms+ loss burst. Resync on this packet.
			release.droppedLate += this.buffered.size;
			this.buffered.clear();
			this.gapSinceMs = null;
			this.expected = (seq + 1) % 0x10000;
			release.packets.push(packet);
			return release;
		}
		if (this.buffered.has(seq)) {
			release.droppedLate += 1;
			return release;
		}
		this.buffered.set(seq, packet);
		release.reordered += 1;
		if (this.gapSinceMs == null) this.gapSinceMs = nowMs;
		if (this.buffered.size >= RECEIVE_REORDER_MAX_PACKETS) {
			this.declareLoss(release, nowMs);
		}
		return release;
	}

	/** Release buffered packets whose missing predecessors have
	 * been awaited past the reorder window. */
	flushExpired(nowMs: number): RtpRelease {
		const release: RtpRelease = {packets: [], lost: 0, droppedLate: 0, reordered: 0};
		if (this.gapSinceMs == null || nowMs - this.gapSinceMs < RECEIVE_REORDER_WINDOW_MS) {
			return release;
		}
		this.declareLoss(release, nowMs);
		return release;
	}
}

/** PLC frames to insert before the next real packet for a user:
 * capped, and zero when the loss is stale (utterance ended). */
export function receivePlcFramesToInsert(pending: number, ageMs: number): number {
	if (!Number.isFinite(pending) || pending <= 0) return 0;
	if (!Number.isFinite(ageMs) || ageMs > RECEIVE_PLC_PENDING_TTL_MS) return 0;
	return Math.min(Math.floor(pending), RECEIVE_MAX_PLC_INSERT_FRAMES);
}

interface ReorderEntry {
	buffer: RtpReorderBuffer;
	timer: ReturnType<typeof setTimeout> | null;
}
const reorderBySsrc = new Map<number, ReorderEntry>();
/** Declared-lost frames awaiting PLC insertion, per user. */
const pendingPlcByUser = new Map<string, {frames: number; atMs: number}>();
/** Last decoded-packet time per user (error resubscribe gate). */
const lastReceiveDataAtMs = new Map<string, number>();
const lastReceiveResubscribeAtMs = new Map<string, number>();

function clearReceiveReorder(): void {
	for (const entry of reorderBySsrc.values()) {
		if (entry.timer != null) clearTimeout(entry.timer);
	}
	reorderBySsrc.clear();
	pendingPlcByUser.clear();
	lastReceiveDataAtMs.clear();
	lastReceiveResubscribeAtMs.clear();
	receiveStreamFailures.clear();
}

/**
 * Wrap the library receiver's UDP entry point with the reorder
 * buffer. Must run synchronously after joinVoiceChannel returns,
 * before networking attaches its UDP socket (it registers
 * `receiver.onUdpMessage` at attach time). Any shape mismatch or
 * wrapper failure falls back to the original handler untouched —
 * receive must never break because of this layer.
 */
function installReceiveReorder(receiver: VoiceReceiverLike | undefined): void {
	if (receiver == null || typeof receiver.onUdpMessage !== 'function') return;
	const original = receiver.onUdpMessage.bind(receiver);
	const deliver = (ssrc: number, release: RtpRelease): void => {
		receivedLostPackets += release.lost;
		receivedReorderedPackets += release.reordered;
		receivedLatePackets += release.droppedLate;
		if (release.lost > 0 && receiving) {
			// Conceal at the exact timeline position: the decode
			// handler inserts PLC frames before this user's next
			// real packet.
			try {
				const userId = receiver.ssrcMap?.get(ssrc)?.userId;
				if (userId != null) {
					if (!pendingPlcByUser.has(userId)) pruneBoundedMap(pendingPlcByUser, RECEIVE_USER_MAP_CAP);
					const pending = pendingPlcByUser.get(userId);
					pendingPlcByUser.set(userId, {
						frames: Math.min(
							(pending?.frames ?? 0) + release.lost,
							RECEIVE_MAX_PLC_INSERT_FRAMES,
						),
						atMs: Date.now(),
					});
				}
			} catch {
				// SSRC map shape changed: loss is still counted.
			}
		}
		for (const packet of release.packets) original(packet);
	};
	receiver.onUdpMessage = (msg: Buffer): void => {
		try {
			// RTP v2, Opus payload type 120, 12-byte header — the
			// only packets the library itself would accept.
			if (msg.length < 12 || (msg[0]! >> 6) !== 2 || (msg[1]! & 0x7f) !== 120) {
				original(msg);
				return;
			}
			const seq = msg.readUInt16BE(2);
			const ssrc = msg.readUInt32BE(8);
			let entry = reorderBySsrc.get(ssrc);
			if (entry == null) {
				// Bounded by SSRC churn: evict the oldest entry
				// (its buffered packets are at most 500 ms old).
				while (reorderBySsrc.size >= RECEIVE_USER_MAP_CAP) {
					const oldest = reorderBySsrc.keys().next().value as number;
					const evicted = reorderBySsrc.get(oldest);
					if (evicted?.timer != null) clearTimeout(evicted.timer);
					reorderBySsrc.delete(oldest);
				}
				entry = {buffer: new RtpReorderBuffer(), timer: null};
				reorderBySsrc.set(ssrc, entry);
			}
			const current = entry;
			deliver(ssrc, current.buffer.push(seq, msg, Date.now()));
			if (current.buffer.hasGap && current.timer == null) {
				current.timer = setTimeout(() => {
					current.timer = null;
					try {
						deliver(ssrc, current.buffer.flushExpired(Date.now()));
					} catch {
						// Flush failure must not break the connection;
						// buffered packets release on later arrivals.
					}
				}, RECEIVE_REORDER_WINDOW_MS);
				current.timer.unref?.();
			}
		} catch {
			original(msg);
		}
	};
}

function clearReceiveDecoders(): void {
	for (const decoder of receiveDecoders.values()) {
		try { decoder.delete(); } catch { /* already gone */ }
	}
	receiveDecoders.clear();
	if (receiveTickTimer != null) clearInterval(receiveTickTimer);
	receiveTickTimer = null;
	receiveNextTickAtMs = 0;
	receiveSpeakers.clear();
	clearReceiveReorder();
}
let notificationSink: ((notification: DiscordNotification) => void) | null = null;
let voiceStateSink: (() => void) | null = null;
/** Lightweight message-activity bridge: every Gateway
 * messageCreate/Update/Delete reports its channel id so an open
 * Discord-mode channel refreshes immediately instead of waiting
 * for the renderer's 10 s history poll (new messages used to
 * appear up to ~10 s late). Channel id only: no body, no badge,
 * no toast, and it is not stored in notification history, so a
 * busy guild cannot evict real notifications. */
let messageActivitySink: ((channelId: string) => void) | null = null;
export function setDiscordMessageActivitySink(
	sink: ((channelId: string) => void) | null,
): void {
	messageActivitySink = sink;
}
/** Invalidate cached history for one channel and notify the
 * renderer activity bridge. Exported for tests / own mutations. */
export function invalidateDiscordMessageCache(channelId: string | null | undefined): void {
	if (channelId == null || channelId === '') return;
	discordCache.invalidate(`messages:${channelId}:`);
	try {
		messageActivitySink?.(channelId);
	} catch {
		// A broken activity consumer must not affect the bot.
	}
}

/** Async voice/sending changes (disconnect, player error) notify
 * StudioIpc so engine activity never keeps a stale sending flag. */
export function setDiscordVoiceStateSink(sink: (() => void) | null): void {
	voiceStateSink = sink;
}

function notifyVoiceStateChanged(): void {
	try {
		voiceStateSink?.();
	} catch {
		// Activity sync must never break the bot.
	}
}

/** Stop sending unconditionally; never throws, always notifies. */
function resetSending(): void {
	const was = sending;
	sending = false;
	stopSendProofTimer();
	// A proof failure stays visible until the next arm/join;
	// every other stop returns to idle.
	if (sendProof !== 'failed') sendProof = 'idle';
	sendProofBaselineOpus = null;
	try {
		player?.pause();
	} catch {
		// Player already gone; sending is still off.
	}
	if (was) notifyVoiceStateChanged();
}
const recentNotifications: Array<DiscordNotification> = [];
let notificationSeq = 0;
/**
 * Notifications master switch (profile setting, wired by
 * StudioIpc). While OFF nothing accumulates and nothing is
 * delivered, so the OFF period can never revive as history
 * when notifications are turned back ON.
 */
let discordNotificationsEnabled = true;
export function setDiscordNotificationsEnabled(enabled: boolean): void {
	discordNotificationsEnabled = enabled;
	if (!enabled) recentNotifications.length = 0;
}
export function discordNotificationsAreEnabled(): boolean {
	return discordNotificationsEnabled;
}

/**
 * SWR pin rule: the guild list, the joined-voice guild/channel,
 * and every location with a recent (potentially unread)
 * notification keep their cache entries under LRU pressure, so
 * opening a badged target never pays a cold REST round-trip and
 * voice occupants/history stay warm. Pins are bounded by the
 * 50-entry notification history plus the one voice location.
 */
function isDiscordCacheKeyPinned(key: string): boolean {
	if (key === 'guilds') return true;
	const guildScoped = (guildId: string | null): boolean =>
		guildId != null &&
		(key === `channels:${guildId}` ||
			key === `members:${guildId}` ||
			key.startsWith(`overview:${guildId}:`));
	if (guildScoped(voiceGuildId)) return true;
	if (voiceChannelId != null && key.startsWith(`messages:${voiceChannelId}:`)) return true;
	for (const notice of recentNotifications) {
		if (guildScoped(notice.guildId)) return true;
		if (notice.channelId != null && key.startsWith(`messages:${notice.channelId}:`)) return true;
	}
	return false;
}

/** Renderer notification bridge (StudioIpc broadcasts to all windows). */
export function setDiscordNotificationSink(
	sink: ((notification: DiscordNotification) => void) | null,
): void {
	notificationSink = sink;
}

export function getDiscordNotifications(): Array<DiscordNotification> {
	return [...recentNotifications];
}

function emitNotification(notification: Omit<DiscordNotification, 'id' | 'createdAt'>): void {
	if (!discordNotificationsEnabled) return;
	notificationSeq += 1;
	const full: DiscordNotification = {
		...notification,
		id: `discord-notification-${notificationSeq}`,
		createdAt: new Date().toISOString(),
	};
	recentNotifications.unshift(full);
	if (recentNotifications.length > 50) recentNotifications.length = 50;
	try {
		notificationSink?.(full);
	} catch {
		// A broken notification consumer must not affect the bot.
	}
}

/** Re-apply the fixed invisible presence (login / ready / resume). */
function applyInvisiblePresence(active: ClientLike): void {
	try {
		void active.user?.setPresence?.({...DISCORD_PRESENCE, activities: []});
	} catch {
		// Presence failure must not break events/REST/voice.
	}
}

function float32ToS16le(samples: Float32Array): Buffer {
	const buffer = Buffer.alloc(samples.length * 2);
	for (let i = 0; i < samples.length; i++) {
		const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
		buffer.writeInt16LE(Math.round(clamped * 32767), i * 2);
	}
	return buffer;
}

/** Peak level of interleaved float samples in dBFS (-120 = silence). */
export function pcmPeakDb(samples: Float32Array): number {
	let peak = 0;
	for (let i = 0; i < samples.length; i++) {
		const v = Math.abs(samples[i] ?? 0);
		if (v > peak) peak = v;
	}
	return peak > 0 ? Math.max(-120, 20 * Math.log10(peak)) : -120;
}

/** https-only URL for embed/attachment payloads crossing to the renderer. */
export function safeDiscordHttpsUrl(value: unknown): string | null {
	if (typeof value !== 'string' || value === '' || value.length > 2048) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' ? url.toString() : null;
	} catch {
		return null;
	}
}
function cappedText(value: unknown, max: number): string | null {
	return typeof value === 'string' && value !== '' ? value.slice(0, max) : null;
}
export function mapDiscordEmbeds(embeds: Array<EmbedLike> | undefined): Array<DiscordEmbedInfo> {
	if (!Array.isArray(embeds)) return [];
	return embeds.slice(0, 10).map((embed) => ({
		title: cappedText(embed.title, 256),
		description: cappedText(embed.description, 4096),
		url: safeDiscordHttpsUrl(embed.url),
		color: typeof embed.color === 'number' && Number.isFinite(embed.color) ? embed.color & 0xffffff : null,
		authorName: cappedText(embed.author?.name, 256),
		authorUrl: safeDiscordHttpsUrl(embed.author?.url),
		authorIconUrl: safeDiscordHttpsUrl(embed.author?.iconURL),
		footerText: cappedText(embed.footer?.text, 2048),
		footerIconUrl: safeDiscordHttpsUrl(embed.footer?.iconURL),
		imageUrl: safeDiscordHttpsUrl(embed.image?.url),
		thumbnailUrl: safeDiscordHttpsUrl(embed.thumbnail?.url),
		fields: (Array.isArray(embed.fields) ? embed.fields : []).slice(0, 25).map((field) => ({
			name: cappedText(field.name, 256) ?? '',
			value: cappedText(field.value, 1024) ?? '',
			inline: field.inline === true,
		})),
		timestamp: cappedText(embed.timestamp, 64),
	}));
}
export function mapDiscordAttachments(
	attachments: CollectionLike<AttachmentLike> | undefined,
): Array<DiscordAttachmentInfo> {
	if (attachments == null) return [];
	const mapped: Array<DiscordAttachmentInfo> = [];
	for (const attachment of attachments.values()) {
		const url = safeDiscordHttpsUrl(attachment.url);
		if (url == null) continue;
		mapped.push({
			name: cappedText(attachment.name, 256) ?? '添付ファイル',
			url,
			contentType: cappedText(attachment.contentType, 128),
			size: typeof attachment.size === 'number' && Number.isFinite(attachment.size) ? attachment.size : null,
		});
		if (mapped.length >= 10) break;
	}
	return mapped;
}

/** Reaction chips (Fluxer shape: emoji + count + own highlight). */
export function mapDiscordReactions(
	reactions: MessageLike['reactions'],
): Array<DiscordReactionInfo> {
	if (reactions == null) return [];
	const mapped: Array<DiscordReactionInfo> = [];
	for (const reaction of reactions.values()) {
		const name = cappedText(reaction.emoji?.name, 64);
		if (name == null) continue;
		mapped.push({
			emojiId: typeof reaction.emoji?.id === 'string' && /^\d+$/.test(reaction.emoji.id) ? reaction.emoji.id : null,
			emojiName: name,
			animated: reaction.emoji?.animated === true,
			count: typeof reaction.count === 'number' && Number.isFinite(reaction.count) ? Math.max(0, Math.floor(reaction.count)) : 0,
			me: reaction.me === true,
		});
		if (mapped.length >= 20) break;
	}
	return mapped;
}

/** Why Discord voice cannot speak/listen despite a Ready connection. */
export function discordVoiceBlockReason(state: {
	botSelfMute: boolean;
	botSelfDeaf: boolean;
	botServerMute: boolean;
	botServerDeaf: boolean;
	/** False when the Bot lacks Speak in the joined channel. */
	botCanSpeak?: boolean;
}): string | null {
	if (state.botCanSpeak === false && !state.botServerMute && !state.botSelfMute) {
		return discordMissingPermissionText(['Speak'], 'Mix音声を送信できません。');
	}
	if (state.botServerMute && state.botServerDeaf) {
		return 'Botがサーバーミュート＋サーバースピーカーミュートされています。Discord側で解除してください（送信・受信とも届きません）。';
	}
	if (state.botServerMute) return 'Botがサーバーミュートされています。Discord側で解除してください（Mix送信が届きません）。';
	if (state.botServerDeaf) return 'Botがサーバースピーカーミュートされています。Discord側で解除してください（受信音声が届きません）。';
	if (state.botSelfMute) return 'Botが自己ミュート状態です。再度参加し直してください（Mix送信が届きません）。';
	if (state.botSelfDeaf) return 'Botが自己スピーカーミュート状態です。再度参加し直してください（受信音声が届きません）。';
	return null;
}

function refreshBotVoiceBlockError(): void {
	const reason = discordVoiceBlockReason({botSelfMute, botSelfDeaf, botServerMute, botServerDeaf, botCanSpeak});
	if (reason != null) voiceError = reason;
	else if (voiceError != null && /ミュート|発言/.test(voiceError)) voiceError = null;
}

/** Why sending cannot start right now, or null. Checked before
 * reporting success: a server-muted / Speak-less Bot must never
 * report "sending" while Discord discards the audio. */
export function discordSendBlockReason(): string | null {
	if (botServerMute) return 'Botがサーバーミュートされています。Discord側で解除してください（Mix送信が届きません）。';
	if (botSelfMute) return 'Botが自己ミュート状態です。再度参加し直してください（Mix送信が届きません）。';
	if (!botCanSpeak) return discordMissingPermissionText(['Speak'], 'Mix音声を送信できません。');
	return null;
}
/** Why receiving cannot start right now, or null. */
export function discordReceiveBlockReason(): string | null {
	if (botServerDeaf) return 'Botがサーバースピーカーミュートされています。Discord側で解除してください（受信音声が届きません）。';
	if (botSelfDeaf) return 'Botが自己スピーカーミュート状態です。再度参加し直してください（受信音声が届きません）。';
	return null;
}

/** s16le stereo 48 kHz = 192 bytes/ms; one Opus frame = 20 ms. */
export const DISCORD_SEND_FRAME_BYTES = 3840;
export const DISCORD_SEND_PRIME_BYTES = DISCORD_SEND_FRAME_BYTES * 3; // 60 ms
export const DISCORD_SEND_BACKLOG_CAP_BYTES = DISCORD_SEND_FRAME_BYTES * 8; // 160 ms
export const DISCORD_SEND_BACKLOG_TARGET_BYTES = DISCORD_SEND_FRAME_BYTES * 4; // 80 ms
/**
 * Bytes to discard from an over-cap backlog: gradual drift
 * correction, at most one 20 ms frame per push, instead of
 * jumping straight to target (which chopped up to 80 ms of audio
 * in one audible hole). Repeated pushes walk the backlog down.
 */
export function discordSendBacklogDropBytes(readableLength: number): number {
	if (readableLength <= DISCORD_SEND_BACKLOG_CAP_BYTES) return 0;
	const excess = readableLength - DISCORD_SEND_BACKLOG_TARGET_BYTES;
	return Math.min(DISCORD_SEND_FRAME_BYTES, Math.ceil(excess / DISCORD_SEND_FRAME_BYTES) * DISCORD_SEND_FRAME_BYTES);
}
/**
 * Silence prime bytes for send start: only the deficit below the
 * 60 ms prime, rounded up to a 5 ms producer chunk. Re-priming a
 * stream that already holds audio used to insert a fresh 60 ms
 * hole mid-send.
 */
export function discordSendPrimeBytes(readableLength: number): number {
	const deficit = DISCORD_SEND_PRIME_BYTES - Math.max(0, readableLength);
	if (deficit <= 0) return 0;
	const chunk = DISCORD_SEND_FRAME_BYTES / 4; // 5 ms
	return Math.ceil(deficit / chunk) * chunk;
}

/**
 * The displayed Discord send gain is the one deliberate
 * post-Master difference between the Fluxer and Discord
 * copies: it applies in main to the engine's Discord tap
 * (gated Master OUT plus designated-output direct audio
 * share) and to nothing else. Clamped to the UI range so a
 * saved out-of-range value cannot become a hidden gain.
 */
export function scaleDiscordSendPcm(samples: Float32Array, gainDb: number): Float32Array {
	const clamped = Math.max(-60, Math.min(12, Number.isFinite(gainDb) ? gainDb : 0));
	if (clamped === 0) return samples;
	const gain = 10 ** (clamped / 20);
	const scaled = new Float32Array(samples.length);
	for (let i = 0; i < samples.length; i++) scaled[i] = (samples[i] ?? 0) * gain;
	return scaled;
}

/** Feed Master OUT audio (interleaved stereo float32, 48 kHz). No-op unless sending. */
export function pushDiscordPcm(samples: Float32Array): void {
	if (!sending || voiceStatus !== 'ready') return;
	// Opus baseline at first Master PCM after arming: packets
	// dispatched before this (silence prime) cannot prove
	// that Master audio egresses.
	if (sendProof === 'awaiting-opus' && sendProofBaselineOpus == null) {
		sendProofBaselineOpus = readOpusPacketsSent();
	}
	const chunk = float32ToS16le(samples);
	sendPeakDb = pcmPeakDb(samples);
	if (pcmPush == null) { droppedSendBytes += chunk.length; return; }
	try {
		pcmPush(chunk);
		// Counted only after hand-off: dropped PCM must not
		// satisfy the egress proof's PCM leg.
		sentPcmBytes += chunk.length;
		sentFrames += 1;
	} catch { droppedSendBytes += chunk.length; }
}

/** Avatar URL if the library object offers one; never throws into state reads. */
function safeAvatarUrl(source: {displayAvatarURL?: () => string} | null | undefined): string | null {
	try {
		const url = source?.displayAvatarURL?.();
		return typeof url === 'string' && url !== '' ? url : null;
	} catch {
		return null;
	}
}

export function getDiscordBotState(): DiscordBotState {
	let queuedSamples = 0;
	for (const speaker of receiveSpeakers.values()) queuedSamples += speaker.buffer.length;
	const playback = evaluateDiscordReceivePlayback({
		receiving,
		deafened: discordBotDeafened(),
		nowMs: Date.now(),
		decodedPcmBytes,
		lastDecodedPcmAtMs,
		receiveSinkFrames,
		lastReceiveSinkAtMs,
		receiveRendererSinkFrames,
		lastReceiveRendererSinkAtMs,
		queuedSamples,
		sinkError: receivePlaybackError,
		rendererContextState: receiveRendererContextState,
	});
	return {
		loggedIn: client != null,
		botTag: client?.user?.tag ?? client?.user?.username ?? null,
		botDisplayName: client?.user?.globalName ?? client?.user?.username ?? null,
		botUsername: client?.user?.username ?? null,
		botAvatarUrl: safeAvatarUrl(client?.user),
		botId: client?.user?.id ?? null,
		applicationId: client?.user?.id ?? null,
		guildCount: client != null ? collectionSize(client.guilds.cache) : 0,
		presence: 'invisible',
		voiceGuildId,
		voiceChannelId,
		voiceStatus,
		voiceError,
		memberSync: memberIntentEnabled ? 'gateway' : 'rest',
		messageContentEnabled: messageContentIntentEnabled,
		guildMembersEnabled: memberIntentEnabled,
		sending,
		sendProof,
		opusPacketsSent: readOpusPacketsSent(),
		lastOpusSentAtMs,
		daveTransitionId,
		daveTransitionedAtMs,
		receiving,
		receivedBytes,
		sentPcmBytes,
		playerStatus: player?.state?.status ?? 'idle',
		receivedPcmBytes,
		decodedPcmBytes,
		receiveSinkFrames,
		lastReceiveSinkAtMs,
		lastDecodedPcmAtMs,
		receiveRendererSinkFrames,
		lastReceiveRendererSinkAtMs,
		receiveRendererContextState,
		receivePlaybackProof: playback.proof,
		receivePlaybackError: playback.error,
		receiveSinkFailures,
		lastSpeakerId,
		sentFrames,
		sendPeakDb: Math.round(sendPeakDb * 10) / 10,
		droppedSendBytes,
		receivedPackets,
		decodedPackets,
		decodeErrors,
		receivedLostPackets,
		receivedReorderedPackets,
		receivedLatePackets,
		receivedPlcFrames,
		receivePeakDb: Math.round(receivePeakDb * 10) / 10,
		connectionStatus: connection?.state?.status ?? 'none',
		rejoinAttempts: (connection as {rejoinAttempts?: number} | null)?.rejoinAttempts ?? 0,
		botSelfMute,
		botSelfDeaf,
		botServerMute,
		botServerDeaf,
		error: lastError,
	};
}

/** Plain-language error reasons; raw library text only as a suffix. */
export function plainDiscordError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes('Cannot find')) {
		return 'Discord連携ライブラリ（discord.js / @discordjs/voice）が含まれていません。';
	}
	if (/disallowed intents|Used disallowed intents/i.test(message)) {
		return '特権インテントが未許可のためログインできません。Developer Portal の Bot 設定で必要なインテントを有効化するか、このアプリの非特権インテント構成のまま再試行してください。';
	}
	if (/invalid token|token.*invalid|\b401\b|Unauthorized/i.test(message)) {
		return 'Botトークンが無効です。Developer Portal でトークンを再発行し、設定＞スタジオで貼り直してください（トークンは外部に送信されません）。';
	}
	if (/missing access|50001/i.test(message)) {
		return 'そのサーバー／チャンネルへBotがアクセスできません。招待済みか、チャンネルの権限上書きでBotが見えるか確認してください。';
	}
	if (/missing permissions|50013/i.test(message)) {
		return 'Botに必要な権限がありません。Discord側でBotのロール／チャンネルの権限上書きに権限を足してください。';
	}
	if (/unknown guild|10004/i.test(message)) return 'サーバーが見つかりません（Bot未参加か削除済みです）。招待URLからBotを追加してください。';
	if (/unknown channel|10003/i.test(message)) return 'チャンネルが見つかりません（削除済みかBotに見えません）。一覧を更新してください。';
	if (/unknown message|10008/i.test(message)) return 'メッセージが見つかりません（削除済みの可能性があります）。一覧を更新してください。';
	if (/invalid form|50035/i.test(message)) return '入力値がDiscordの制限に合っていません（名前・長さ・範囲を確認してください）。';
	const rateLimit = discordRateLimitInfo(error);
	if (rateLimit != null) {
		const seconds = Math.max(1, Math.ceil(rateLimit.retryAfterMs / 1000));
		return `Discordのレート制限に達しました。約${seconds}秒待ってから再試行してください。`;
	}
	if (/rate limit|\b429\b/i.test(message)) return 'Discordのレート制限に達しました。少し待ってから再試行してください。';
	if (/channel.*full|50040|user limit/i.test(message)) return 'ボイスチャンネルが満員です。空きが出てから参加してください。';
	if (/login timed out/i.test(message)) return 'Discordへのログインが時間内に完了しませんでした。ネットワークを確認して再試行してください。';
	if (/history fetch timed out/i.test(message)) return '履歴の取得が時間内に終わりませんでした（直近20件）。ネットワーク／Discord側の混雑を確認して再取得してください。';
	if (error instanceof DiscordMessageSendTimeoutError) return DISCORD_MESSAGE_SEND_TIMEOUT_ERROR;
	if (message === DISCORD_MESSAGE_SEND_BUSY_ERROR) return DISCORD_MESSAGE_SEND_BUSY_ERROR;
	if (/abort|timed out|timeout/i.test(message)) return 'ボイス接続が時間内に完了しませんでした。Botの「接続」権限、チャンネルの権限上書き、ネットワーク（UDP）を確認して再試行してください。';
	if (/cannot send messages to this user|50007/i.test(message)) {
		return 'DMを送れません。相手がサーバーメンバーからのDMを閉じている可能性があります。';
	}
	return message;
}

function fail<T>(error: unknown): DiscordActionResult<T> {
	lastError = plainDiscordError(error);
	logger.warn('Discord bot action failed', {message: lastError});
	return {ok: false, error: lastError};
}

/** Dead-action guard: a missing library method must return
 * failure, never fall through optional chaining to {ok:true}. */
function missingMethod<T = Record<string, unknown>>(what: string): DiscordActionResult<T> {
	return {ok: false, error: `${what}を実行できませんでした（対象が操作可能な状態ではありません。一覧を更新してください）。`};
}

function requireClient<T>(): ClientLike | DiscordActionResult<T> {
	if (client == null) return {ok: false, error: 'Botにログインしていません。先に「Botにログイン」を押してください。'};
	return client;
}

function isSnowflake(value: unknown): value is string {
	return typeof value === 'string' && /^\d{17,20}$/.test(value.trim());
}

/**
 * discord.js manager cache caps. By default only MessageManager
 * is capped (200/channel, unbounded channels); members, users,
 * reactions, presences and voice states grow for the whole
 * session. Every manager this adapter reads is capped here;
 * keepOverLimit pins the Bot itself and anyone in voice so
 * occupants/permissions never vanish under pressure. Structural
 * managers discord.js does not allow limiting (guilds, channels,
 * roles) are bounded by Discord itself (joined guilds, 500
 * channels / 250 roles per guild). Emoji/sticker caps sit above
 * Discord's own per-guild maxima so listings stay complete.
 */
export function discordManagerCacheLimits(): Record<string, unknown> {
	const selfOrInVoice = (member: {
		id?: string;
		client?: {user?: {id?: string} | null};
		voice?: {channelId?: string | null};
	}): boolean =>
		member.id != null &&
		(member.id === member.client?.user?.id || member.voice?.channelId != null);
	return {
		MessageManager: 50,
		GuildMessageManager: 50,
		DMMessageManager: 50,
		GuildMemberManager: {maxSize: 1000, keepOverLimit: selfOrInVoice},
		UserManager: {
			maxSize: 1000,
			keepOverLimit: (user: {id?: string; client?: {user?: {id?: string} | null}}) =>
				user.id != null && user.id === user.client?.user?.id,
		},
		VoiceStateManager: {
			maxSize: 1000,
			keepOverLimit: (state: {channelId?: string | null}) => state.channelId != null,
		},
		PresenceManager: 500,
		ReactionManager: 20,
		ReactionUserManager: 100,
		ThreadManager: 500,
		GuildTextThreadManager: 500,
		GuildForumThreadManager: 200,
		ThreadMemberManager: 200,
		GuildEmojiManager: 600,
		BaseGuildEmojiManager: 600,
		ApplicationEmojiManager: 100,
		GuildStickerManager: 100,
		GuildInviteManager: 100,
		GuildScheduledEventManager: 100,
		StageInstanceManager: 50,
		GuildBanManager: 0,
		ApplicationCommandManager: 0,
		AutoModerationRuleManager: 0,
		EntitlementManager: 0,
	};
}

/** Explicit user action: log the bot in (does not join voice or send anything). */
export function loginDiscordBot(): Promise<DiscordActionResult<DiscordBotState>> {
	if (client != null) return Promise.resolve({ok: true, data: getDiscordBotState()});
	// Concurrent callers (auto-login + validate + manual click) share
	// one attempt; two Gateway clients must never race to own `client`.
	loginInFlight ??= loginDiscordBotOnce(sessionGeneration).finally(() => { loginInFlight = null; });
	return loginInFlight;
}

async function loginDiscordBotOnce(generation: number): Promise<DiscordActionResult<DiscordBotState>> {
	const configured = getConfiguredUserDataPaths();
	if (configured == null) return {ok: false, error: 'データフォルダが未設定です。'};
	const profile = loadStudioProfile(configured.base).profile;
	const token = getStudioSecret(configured.base, profile.discord.tokenSecretName);
	if (token == null) {
		lastError = 'Botトークンが未保存か、このPCで復号できません。再入力してください。';
		return {ok: false, error: lastError};
	}
	try {
		const discordJs = (await import(/* @vite-ignore */ 'discord.js')) as Record<string, unknown>;
		voiceLib = (await import(/* @vite-ignore */ '@discordjs/voice')) as Record<string, unknown>;
		const Client = discordJs.Client as new (options: unknown) => ClientLike;
		const Options = discordJs.Options as
			| {cacheWithLimits?: (settings: Record<string, unknown>) => unknown;
				DefaultSweeperSettings?: Record<string, unknown>}
			| undefined;
		// Partials.Channel lets DM channels (uncached) emit messageCreate.
		const partials = discordJs.Partials as {Channel?: unknown} | undefined;
		let next: ClientLike | null = null;
		const attempt = async (intents: number): Promise<ClientLike> => {
			const candidate = new Client({
				intents: [intents],
				partials: partials?.Channel != null ? [partials.Channel] : [],
				// Fixed invisible from the very first Gateway identify.
				presence: {...DISCORD_PRESENCE, activities: []},
				// Entry-capped manager caches + lifetime sweeping
				// (messages/invites expire; archived threads keep
				// the library default). Shape-guarded: a library
				// without Options falls back to its defaults.
				...(typeof Options?.cacheWithLimits === 'function'
					? {makeCache: Options.cacheWithLimits(discordManagerCacheLimits())}
					: {}),
				sweepers: {
					...(Options?.DefaultSweeperSettings ?? {}),
					messages: {interval: 900, lifetime: 3600},
					invites: {interval: 3600, lifetime: 86400},
				},
			});
			registerGatewayHandlers(candidate);
			try {
				await withDiscordLoginTimeout(candidate.login(token));
				return candidate;
			} catch (error) {
				void candidate.destroy().catch(() => null);
				throw error;
			}
		};
		try {
			// Staged privileged-intent fallback (see
			// DISCORD_INTENT_STAGES): both, each alone, base. Only a
			// disallowed-intents failure falls through; any other
			// login error (bad token, network) aborts immediately
			// instead of retrying every stage.
			let landedStage: DiscordIntentStage = DISCORD_INTENT_STAGES[DISCORD_INTENT_STAGES.length - 1]!;
			for (const stage of DISCORD_INTENT_STAGES) {
				try {
					next = await attempt(stage.intents);
					landedStage = stage;
					break;
				} catch (error) {
					if (!isDisallowedIntentsError(error) || stage === DISCORD_INTENT_STAGES[DISCORD_INTENT_STAGES.length - 1]) throw error;
					logger.info('Discord privileged intent not approved; trying next stage', {
						guildMembers: stage.guildMembers,
						messageContent: stage.messageContent,
					});
				}
			}
			if (next == null) throw new Error('Discord login produced no client');
			if (generation !== sessionGeneration) {
				// Disconnected / token replaced while logging in: this
				// session must not resurrect.
				void next.destroy().catch(() => null);
				next = null;
				return {ok: false, error: 'ログインが取り消されました。'};
			}
			memberIntentEnabled = landedStage.guildMembers;
			messageContentIntentEnabled = landedStage.messageContent;
			// A (re)login may be a different Bot: no cache entry,
			// queued history load or 429/backoff state from the
			// previous session may answer in this one. Disconnect
			// already cleared these on the token-replace path;
			// clearing again here covers login after a failure
			// where no disconnect ran.
			discordHistoryGate.abandonAll();
			discordCache.invalidate();
			memberRosterCache.invalidate();
			client = next;
			applyInvisiblePresence(next);
			// Gateway ready already populated the guild/channel caches;
			// only pay REST when they are empty, then warm every guild's
			// channel list (staggered, channels only).
			if (collectionSize(next.guilds.cache) === 0) { await next.guilds.fetch().catch(() => null); }
			for (const g of [...next.guilds.cache.values()]) prefetchDiscordGuild(g.id);
			lastError = null;
			logger.info('Discord bot logged in (invisible presence)');
			return {ok: true, data: getDiscordBotState()};
		} catch (error) {
			// Do not leak a half-open gateway session on login failure.
			if (next != null) void next.destroy().catch(() => null);
			throw error;
		}
	} catch (error) {
		// A superseded attempt must not clear its successor's client.
		if (generation === sessionGeneration) client = null;
		return fail(error);
	}
}

interface GatewayMessageLike {
	author?: {id?: string; username?: string; tag?: string; globalName?: string | null; bot?: boolean};
	guildId?: string | null;
	channelId?: string;
	channel?: {id?: string; type?: number; name?: string};
	guild?: unknown;
	mentions?: {users?: {has?: (id: string) => boolean}};
	content?: string;
}
interface GatewayVoiceStateLike {
	id?: string;
	channelId?: string | null;
	channel?: {name?: string} | null;
	guild?: {id?: string; name?: string} | null;
	selfMute?: boolean;
	selfDeaf?: boolean;
	serverMute?: boolean;
	serverDeaf?: boolean;
	member?: {displayName?: string; user?: {id?: string; username?: string; bot?: boolean}};
}

/**
 * Always-on Gateway listeners (registered before login): invisible
 * presence re-apply on ready/resume, and notifications for mentions,
 * Bot DMs and voice join/leave/move. These fire whether or not the
 * Discord mode screen is open; StudioIpc broadcasts them to the
 * renderer, which badges/toasts and opens Discord mode on click.
 */
function registerGatewayHandlers(active: ClientLike): void {
	const reapply = (): void => applyInvisiblePresence(active);
	active.on('ready', reapply as never);
	active.on('clientReady', reapply as never);
	active.on('shardResume', reapply as never);
	active.on('shardReconnecting', reapply as never);
	active.on('error', ((error: unknown) => {
		lastError = plainDiscordError(error);
		logger.warn('Discord gateway error', {message: lastError});
	}) as never);
	active.on('guildCreate', ((guild: {id?: string; name?: string}) => {
		discordCache.invalidate('guilds');
		prefetchDiscordGuild(guild.id ?? '');
		emitNotification({
			kind: 'guild',
			title: 'Discord: サーバーへ追加されました',
			body: guild.name ?? 'サーバー',
			guildId: guild.id ?? null,
			channelId: null,
		});
	}) as never);
	active.on('messageCreate', ((message: GatewayMessageLike) => {
		// Every new message (any author, mention or not) makes
		// the cached history stale and wakes an open channel:
		// previously only delete/update invalidated, so a plain
		// guild message waited for the 10 s poll / cache TTL.
		invalidateDiscordMessageCache(message.channelId ?? message.channel?.id ?? null);
		const botId = active.user?.id;
		if (message.author?.bot || (botId != null && message.author?.id === botId)) return;
		const isDm = message.guildId == null || message.channel?.type === 1;
		if (isDm && message.author?.id != null && message.author.id !== botId) {
			// DM history is keyed dm:<guild>:<user>; drop every DM
			// history copy and wake an open DM for this author.
			discordCache.invalidate('messages:dm:');
			try { messageActivitySink?.(`dm:${message.author.id}`); } catch { /* consumer must not break the bot */ }
		}
		const mentioned = botId != null && (message.mentions?.users?.has?.(botId) ?? false);
		if (!isDm && !mentioned) return;
		// Fail closed: a mention notification must not surface a
		// channel the Bot cannot (or cannot prove it can) view.
		if (!isDm && message.guild != null && message.channel != null &&
			!botCanViewChannel(message.guild as never, message.channel as never)) return;
if(message.guildId) prefetchDiscordGuild(message.guildId);
		const author = message.author?.globalName ?? message.author?.username ?? '不明なユーザー';
		emitNotification({
			kind: isDm ? 'dm' : 'mention',
			title: isDm ? `Discord DM: ${author}` : `Discord メンション: ${author}`,
			// Body may be empty without the privileged MessageContent
			// intent; say so (only when it is actually off) instead of
			// showing a blank notification.
			body:
				message.content != null && message.content !== ''
					? message.content.slice(0, 200)
					: messageContentIntentEnabled
						? '（本文なし）'
						: '（本文はMessageContentインテント未許可のため表示できません。Developer Portalで有効化するか、Discordモードでチャンネルを開いてください）',
			guildId: message.guildId ?? null,
			channelId: message.channelId ?? null,
			authorId: message.author?.id ?? null,
		});
	}) as never);
	// Cache invalidation so lists never serve pre-change data: member
	// events only arrive with the GuildMembers intent, channel/guild
	// events arrive under the base Guilds intent.
	const invalidateFor = (prefix: string) => (arg: {guild?: {id?: string}; guildId?: string; id?: string}) => {
		const guildId = arg?.guild?.id ?? arg?.guildId ?? null;
		if (prefix === 'members' && guildId != null) invalidateMembers(guildId);
		else discordCache.invalidate(guildId != null ? `${prefix}:${guildId}` : prefix);
		// Overview embeds channels/members/roles: keep it in step.
		// Soft-expire only: the full overview costs 3 REST calls, so
		// the next read serves stale instantly and refreshes behind
		// it instead of blocking (own mutations still hard-invalidate).
		if (guildId != null) discordCache.expire(`overview:${guildId}:`);
	};
	const invalidateMessages = (arg: {channelId?: string; channel?: {id?: string}}) => {
		invalidateDiscordMessageCache(arg?.channelId ?? arg?.channel?.id ?? null);
	};
	active.on('messageDelete', invalidateMessages as never);
	active.on('messageUpdate', invalidateMessages as never);
	active.on('messageDeleteBulk', ((messages: {first?: () => {channelId?: string}}) => {
		invalidateDiscordMessageCache(messages?.first?.()?.channelId ?? null);
	}) as never);
	active.on('guildMemberAdd', invalidateFor('members') as never);
	active.on('guildMemberRemove', invalidateFor('members') as never);
	active.on('guildMemberUpdate', invalidateFor('members') as never);
	// presenceUpdate: status is overlaid live per listing, nothing to invalidate.
	active.on('channelCreate', invalidateFor('channels') as never);
	active.on('channelDelete', invalidateFor('channels') as never);
	active.on('channelUpdate', invalidateFor('channels') as never);
	active.on('guildUpdate', (() => discordCache.invalidate('guilds')) as never);
	active.on('guildDelete', ((guild: {id?: string}) => {
		discordCache.invalidate();
		memberRosterCache.invalidate();
		// Notices for a guild the Bot left can no longer be opened;
		// drop them so history replay cannot resurrect dead badges.
		if (guild?.id != null) {
			for (let i = recentNotifications.length - 1; i >= 0; i--) {
				if (recentNotifications[i]?.guildId === guild.id) recentNotifications.splice(i, 1);
			}
		}
	}) as never);
	active.on('voiceStateUpdate', ((
		oldState: GatewayVoiceStateLike,
		newState: GatewayVoiceStateLike,
	) => {
		// The Bot's own mute/deaf state decides whether speak/listen
		// can work at all; track it (and surface the block reason)
		// instead of silently sending into a server mute.
		if (active.user?.id != null && (newState.id === active.user.id || newState.member?.user?.id === active.user.id)) {
			botSelfMute = newState.selfMute ?? false;
			botSelfDeaf = newState.selfDeaf ?? false;
			botServerMute = newState.serverMute ?? false;
			botServerDeaf = newState.serverDeaf ?? false;
			if (voiceStatus === 'ready') refreshBotVoiceBlockError();
			// A server mute/deaf landing mid-send/receive stops the
			// local gate too: state must not keep claiming success.
			if (sending && discordSendBlockReason() != null) resetSending();
			if (discordReceiveBlockReason() != null) {
				// Deafen silences receive playback even when the
				// receive toggle was already off but PCM is still
				// queued: drop streams/queue, not just the flag.
				receiving = false;
				for (const stream of receiveStreams.values()) {
					try { stream.destroy?.(); } catch { /* keep cleaning up */ }
				}
				receiveStreams.clear();
				clearReceiveDecoders();
			}
			notifyVoiceStateChanged();
			return;
		}
		if (newState.member?.user?.bot) return;
		// Voice state is overlaid live per listing; no invalidation
		// (it used to force a full REST member re-pagination).
		if ((oldState.channelId ?? null) === (newState.channelId ?? null)) return;
		const name =
			newState.member?.displayName ?? newState.member?.user?.username ?? 'メンバー';
		const guildName = newState.guild?.name ?? '';
		// Fail closed: never name a voice channel the Bot cannot
		// (or cannot prove it can) view in a notification.
		const channelName =
			newState.guild != null && newState.channel != null &&
			botCanViewChannel(newState.guild as never, newState.channel as never)
				? (newState.channel.name ?? 'ボイスチャンネル')
				: 'ボイスチャンネル';
		const body =
			newState.channelId == null
				? `${name} がボイスから退出しました${guildName ? `（${guildName}）` : ''}`
				: `${name} が ${channelName} に参加しました${guildName ? `（${guildName}）` : ''}`;
		emitNotification({
			kind: 'voice',
			title: 'Discord ボイス',
			body,
			guildId: newState.guild?.id ?? null,
			channelId: newState.channelId ?? oldState.channelId ?? null,
		});
	}) as never);
}

/**
 * Connection test (explicit user action): validate the saved token by
 * logging in, then report bot info + joined-server count. The invite
 * URL is built from applicationId in the returned state. Does not
 * join voice or send anything.
 */
export async function validateDiscordToken(): Promise<
	DiscordActionResult<DiscordBotState & {guildNames: Array<string>}>
> {
	const login = await loginDiscordBot();
	if (!login.ok || login.data == null) return {ok: false, error: login.error};
	const guilds = await listDiscordGuilds();
	return {
		ok: true,
		data: {...getDiscordBotState(), guildNames: (guilds.data ?? []).map((guild) => guild.name)},
	};
}


export async function listDiscordGuilds(){return cached('guilds',10_000,()=>listDiscordGuildsUncached());}
export async function listDiscordChannels(guildId:unknown){return cached(`channels:${String(guildId)}`,10_000,()=>listDiscordChannelsUncached(guildId));}
export async function listDiscordMembers(guildId:unknown){return listDiscordMembersWithOverlay(guildId);}
/** Message-history limit normalized once (1-20, default 20) so
 * equivalent limits share one cache key and junk limits cannot
 * mint unbounded keys. History is the latest 20 by requirement;
 * no caller may widen it. */
export const DISCORD_HISTORY_LIMIT = 20;
export function normalizeDiscordMessageLimit(limit: unknown): number {
	return normalizeCacheLimit(typeof limit === 'number' ? limit : Number.NaN, DISCORD_HISTORY_LIMIT, 1, DISCORD_HISTORY_LIMIT);
}
/** An empty or failed cached history must never answer a later
 * open: it is indistinguishable from "history did not load" and
 * used to stick until the poll/force path happened to run. A
 * non-empty stale copy still serves instantly (SWR) while the
 * activity bridge / poll force-refreshes it. */
export function shouldRefetchDiscordHistoryCache(
	cachedResult: DiscordActionResult<Array<DiscordMessageInfo>> | undefined,
): boolean {
	return cachedResult != null && (!cachedResult.ok || (cachedResult.data ?? []).length === 0);
}
export async function listDiscordMessages(channelId:unknown,limit:unknown,force=false,explicit=false):Promise<DiscordActionResult<Array<DiscordMessageInfo>>>{
  const capped=normalizeDiscordMessageLimit(limit);
  const key=`messages:${String(channelId)}:${capped}`;
  // Explicit history fetch (the UI button) must reach Discord: the
  // SWR stale copy (empty/failed first load) used to answer it, so
  // history stayed invisible no matter how often it was requested.
  // The same applies to a plain reopen over an empty/failed copy.
  // Invalidation only detaches the SWR loader; the gate below is
  // what serializes the actual REST, so a force/poll/activity
  // burst can never stack parallel (zombie) fetches for a channel.
  // Explicit (history button / retry) is not just force: it must
  // reach Discord (never the SWR stale/empty/failed copy) and the
  // gate guarantees it against backoff/queue/total-deadline drops.
  // A quiet force (poll/activity) keeps the pacing bounds.
  const refetch=force===true||explicit===true||shouldRefetchDiscordHistoryCache(discordCache.peek(key) as DiscordActionResult<Array<DiscordMessageInfo>>|undefined);
  if(refetch) discordCache.invalidate(`messages:${String(channelId)}:`);
  // Freshness proof travels with the answer: a plain open may be
  // served a fresh or stale SWR copy, and the renderer must
  // report that copy's original landing time as cache, never
  // claim it as a fetch that just happened. The session
  // generation pins the answer to this login; if the session
  // changed while awaiting (disconnect/token replace/new
  // login), the old session's answer is discarded here too,
  // not only in the renderer.
  const generation=sessionGeneration;
  const freshness=await discordCache.getWithFreshness(key,10_000,()=>discordHistoryGate.run(String(channelId),refetch,()=>listDiscordMessagesUncached(channelId,capped),explicit===true) as Promise<DiscordActionResult<never>>,{
    isFailure:(data)=> (data as DiscordActionResult<unknown>).ok === false,
    failureTtlMs:3000,
  });
  if(generation!==sessionGeneration){
    return {ok:false,error:'Discord接続が終了したため履歴の取得を取り消しました（直近20件）。ログイン後に再取得してください。',historySessionGeneration:sessionGeneration};
  }
  // Strip the gate-internal backoff tag before IPC/cache consumers
  // beyond this module see the result shape.
  const {transientFailure:_transientFailure,...rest}=freshness.data as DiscordHistoryLoadResult;
  return {
    ...rest,
    historyFetchedAt:freshness.fetchedAt,
    historyFromCache:freshness.fromCache,
    historyStale:freshness.stale,
    historySessionGeneration:generation,
  };
}
export async function getDiscordGuildOverview(guildId:unknown,full=false){return cached(`overview:${String(guildId)}:${full?'full':'core'}`,10_000,()=>getDiscordGuildOverviewUncached(guildId,full));}

/** Guilds (servers) the bot has been invited to. Read-only. */
async function listDiscordGuildsUncached(): Promise<DiscordActionResult<Array<DiscordGuildInfo>>> {
	const active = requireClient<Array<DiscordGuildInfo>>();
	if (!('guilds' in active)) return active;
	try {
		// Gateway guildCreate keeps the cache current; REST only when empty.
		if (collectionSize(active.guilds.cache) === 0) {
			// A failed fetch must not cache as "joined no servers".
			await active.guilds.fetch();
		}
		const guilds = [...active.guilds.cache.values()].map((guild) => ({
			id: guild.id,
			name: guild.name,
			iconUrl: (() => { try { return guild.iconURL?.() ?? null; } catch { return null; } })(),
			memberCount: guild.memberCount ?? null,
		}));
		guilds.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
		return {ok: true, data: guilds};
	} catch (error) {
		return fail(error);
	}
}

/** Discord channel type -> UI kind. Announcement (5) is a real
 * text channel (post/history/topic/slowmode/webhook/thread all
 * work, labelled アナウンス in the UI); forum (15) / media (16)
 * accept no direct post and have no history — their posts are
 * threads — so they must never classify as text. */
export function discordChannelKindForType(
	type: number,
): DiscordChannelInfo['kind'] {
	switch (type) {
		case 4: return 'category';
		case 10:
		case 11:
		case 12: return 'thread';
		case 0:
		case 5: return 'text';
		case 15: return 'forum';
		case 16: return 'media';
		case 2:
		case 13: return 'voice';
		default: return 'other';
	}
}
export function isDiscordForumChannelType(type: number): boolean {
	return type === 15 || type === 16;
}
export const DISCORD_FORUM_CHANNEL_ERROR =
	'フォーラム／メディアチャンネル自体へは投稿できず履歴もありません。投稿（スレッド）を開いてください。';

/** DM history target encoded by the renderer as dm:<guildId>:<userId>
 * (guild segment may be empty for a notification DM). The guild is
 * the shared-membership proof checked before resolving the DM
 * channel; a raw DM channel id is never accepted from the UI. */
export function parseDiscordDmHistoryTarget(
	value: unknown,
): {guildId: string | null; userId: string} | null {
	if (typeof value !== 'string') return null;
	const match = /^dm:(\d{17,20})?:(\d{17,20})$/.exec(value.trim());
	if (match == null) return null;
	return {guildId: match[1] ?? null, userId: match[2]!};
}

/**
 * Channel permission state, three-valued. 'unknown' (Bot member
 * not cached, permissionsFor missing/null/throwing) is NOT
 * permission: hidden channels (no ViewChannel) must never
 * surface because the check failed. Every consumer fails
 * closed on 'unknown' and names the reason; Administrator
 * (guild-level, bypasses overwrites) is the only shortcut.
 */
export type DiscordChannelPermissionState = 'granted' | 'missing' | 'unknown';
export function discordChannelPermissionState(
	guild: GuildLike,
	channel: ChannelLike,
	permission: DiscordPermissionName,
): DiscordChannelPermissionState {
	const me = guild.members.me;
	if (me == null) return 'unknown';
	try {
		if (me.permissions?.has('Administrator')) return 'granted';
	} catch {
		return 'unknown';
	}
	if (channel.permissionsFor == null) return 'unknown';
	let perms: PermissionsLike | null;
	try {
		perms = channel.permissionsFor(me);
	} catch {
		return 'unknown';
	}
	if (perms == null) return 'unknown';
	try {
		return perms.has('Administrator') || perms.has(permission) ? 'granted' : 'missing';
	} catch {
		return 'unknown';
	}
}

export const DISCORD_VIEW_UNKNOWN_ERROR =
	'Botの「チャンネルを見る」権限を判定できないため、そのチャンネルを隠しています。一覧を更新するか、ログインし直してください。Discord側でBotのロール／チャンネルの権限上書きも確認してください。';

/** Can the Bot view this channel (ViewChannel incl. overwrites)?
 * Fail-closed: unknown hides the channel (see above). */
export function botCanViewChannel(guild: GuildLike, channel: ChannelLike): boolean {
	return discordChannelPermissionState(guild, channel, 'ViewChannel') === 'granted';
}

/**
 * History needs ViewChannel + ReadMessageHistory on this channel
 * (overwrites included). Name the missing permission instead of
 * letting REST fail generically — or worse, rendering an empty
 * list. Unknown permissions fail closed with the reason named:
 * a hidden channel's history must not load because the check
 * itself failed.
 */
export function discordHistoryPermissionError(guild: GuildLike, channel: ChannelLike): string | null {
	for (const permission of ['ViewChannel', 'ReadMessageHistory'] as const) {
		const state = discordChannelPermissionState(guild, channel, permission);
		if (state === 'missing') {
			return discordMissingPermissionText([permission], '履歴を読めません。') + '再取得してください。';
		}
		if (state === 'unknown') {
			return permission === 'ViewChannel'
				? DISCORD_VIEW_UNKNOWN_ERROR
				: 'Botの「メッセージ履歴を読む」権限を判定できないため履歴を読めません。一覧を更新するか、ログインし直して再取得してください。';
		}
	}
	return null;
}

/** Fetch the Bot's own guild member once when the cache misses
 * it (GuildMembers intent off), so permission checks judge
 * real overwrites instead of 'unknown'. Bounded; failure
 * leaves 'unknown' and consumers fail closed with a reason. */
async function ensureBotGuildMember(active: ClientLike, guild: GuildLike): Promise<void> {
	if (guild.members.me != null || active.user?.id == null) return;
	await withDiscordJoinTimeout(
		guild.members.fetch(active.user.id).catch(() => null),
		5_000,
	).catch(() => null);
}

/**
 * Direct channel access (history / send / actions) must honour the
 * same hiding as the channel list, and a channel from another guild
 * must never be acted on under this guild's permission checks.
 * DM channels are reachable only through the dm-send action
 * (same-server member check), never by raw channel id.
 */
export function discordChannelGuildMismatch(channelGuildId: string | null | undefined, guildId: string): boolean {
	return channelGuildId != null && channelGuildId !== guildId;
}
async function channelAccessError(active: ClientLike, channel: ChannelLike): Promise<string | null> {
	if (isDiscordForumChannelType(channel.type)) return DISCORD_FORUM_CHANNEL_ERROR;
	if (channel.type === 1 || channel.guildId == null) {
		return 'そのチャンネルには直接投稿／閲覧できません（DMはメンバーから送信してください）。';
	}
	try {
		const guild = await fetchGuild(active, channel.guildId);
		await ensureBotGuildMember(active, guild);
		const view = discordChannelPermissionState(guild, channel, 'ViewChannel');
		if (view === 'unknown') return DISCORD_VIEW_UNKNOWN_ERROR;
		if (view === 'missing') {
			return discordMissingPermissionText(['ViewChannel'], 'そのチャンネルはBotに見えません。');
		}
	} catch {
		return 'チャンネルのサーバーを確認できませんでした。一覧を更新してください。';
	}
	return null;
}

/**
 * Visible-channel lookup built once per member listing. The old
 * per-member channel scan was O(members x channels) plus a
 * permission evaluation per member in voice — the dominant cost of
 * listing a large guild. Permission checks now run once per channel.
 */
function visibleChannelRefs(
	guild: GuildLike,
): Map<string, {channelId: string; channelName: string | null}> {
	const refs = new Map<string, {channelId: string; channelName: string | null}>();
	for (const channel of guild.channels.cache.values()) {
		if (botCanViewChannel(guild, channel)) {
			refs.set(channel.id, {channelId: channel.id, channelName: channel.name ?? null});
		}
	}
	return refs;
}

/** Text/voice channels of one guild. Read-only. */
async function listDiscordChannelsUncached(
	guildId: unknown,
): Promise<DiscordActionResult<Array<DiscordChannelInfo>>> {
	const active = requireClient<Array<DiscordChannelInfo>>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId)) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		const guild = await fetchGuild(active, guildId);
		await ensureBotGuildMember(active, guild);
		// The Guilds intent keeps guild.channels.cache live over the
		// gateway (create/update/delete), so a populated cache needs
		// no REST at all; fetch only fills an empty cache.
		if (collectionSize(guild.channels.cache) === 0) {
			await guild.channels.fetch();
		}
		const channels: Array<DiscordChannelInfo> = [];
		let viewUnknownCount = 0;
		for (const channel of guild.channels.cache.values()) {
			// discord.js ChannelType: 0 GuildText, 2 GuildVoice,
			// 4 Category, 5 Announcement, 13 StageVoice, 15 Forum,
			// 16 Media. Categories ship too: the renderer groups by
			// parentId exactly like the Fluxer channel list. Threads
			// are not action targets and stay out.
			// 10 announcement thread, 11 public thread, 12 private
			// thread: listed under their parent text channel and
			// readable/postable like one (Fluxer thread list).
			const kind = discordChannelKindForType(channel.type);
			if (kind === 'other') continue;
			// Hidden channels do not appear at all (2026-12-15):
			// no name, no placeholder. Categories are decided
			// after children below.
			if (kind !== 'category') {
				const view = discordChannelPermissionState(guild, channel, 'ViewChannel');
				if (view === 'unknown') viewUnknownCount += 1;
				// Fail-closed: missing AND unknown both hide.
				if (view !== 'granted') continue;
			}
			channels.push({
				id: channel.id,
				name: channel.name ?? 'チャンネル',
				kind,
				channelType: channel.type,
				topic: channel.topic ?? null,
				slowmodeSeconds: channel.rateLimitPerUser ?? null,
				parentId: kind === 'thread' ? null : channel.parentId ?? null,
				threadParentId: kind === 'thread' ? channel.parentId ?? null : null,
				messageCount: kind === 'thread' ? channel.messageCount ?? null : null,
				position: channel.position ?? null,
				viewable: true,
			});
		}
		// Category rule (Discord behavior): a category header shows
		// when the Bot can view the category itself OR at least one
		// visible child sits under it; otherwise it is hidden too,
		// so an all-hidden category leaks nothing.
		const visibleParentIds = new Set(
			channels.filter((c) => c.kind !== 'category' && c.parentId != null).map((c) => c.parentId),
		);
		const visibleChannels = channels.filter((c) => {
			if (c.kind !== 'category') return true;
			if (visibleParentIds.has(c.id)) return true;
			const raw = collectionGet(guild.channels.cache, c.id);
			return raw != null && botCanViewChannel(guild, raw);
		});
		// Threads inherit parent visibility: a thread whose parent
		// text channel is hidden must not surface anywhere either.
		const visibleIds = new Set(visibleChannels.map((c) => c.id));
		const finalChannels = visibleChannels.filter(
			(c) => c.kind !== 'thread' || (c.threadParentId != null && visibleIds.has(c.threadParentId)),
		);
		channels.length = 0;
		channels.push(...finalChannels);
		// Discord order is position, not kind/name: the renderer groups
		// root -> categories, exact position order inside each group.
		channels.sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name, 'ja'));
		return {
			ok: true,
			data: channels,
			// Hidden-by-unknown is named (count only, never the
			// channel names) instead of a silently shorter list.
			...(viewUnknownCount > 0
				? {
						warning: `権限「チャンネルを見る」を判定できないチャンネル${viewUnknownCount}件を隠しています。一覧を更新するか、ログインし直してください。Discord側でBotのロール／チャンネルの権限上書きも確認してください。`,
					}
				: {}),
		};
	} catch (error) {
		return fail(error);
	}
}

interface RawGuildMember {
	nick?: string | null;
	avatar?: string | null;
	roles?: Array<string>;
	communication_disabled_until?: string | null;
	user?: {id: string; username?: string; global_name?: string | null; avatar?: string | null; bot?: boolean};
}

/**
 * Guild members with voice state. Sync source: with the GuildMembers
 * intent the gateway cache is live; without it, members.fetch() is a
 * gateway member request that needs that intent and silently returns
 * a partial cache, so the list is read over REST pagination
 * (GET /guilds/{id}/members, 1000/page, after-cursor) and overlaid
 * with cached voice/presence state. Presence needs the privileged
 * GuildPresences intent (unrequested), so status is often null and
 * the UI labels it instead of faking it. Never account friends.
 */
async function loadMemberRoster(
	active: ClientLike,
	guildId: string,
): Promise<DiscordActionResult<{rawMembers: Array<RawGuildMember> | null}>> {
	try {
		const guild = await fetchGuild(active, guildId);
		let rawMembers: Array<RawGuildMember> | null = null;
		if (!memberIntentEnabled && active.rest != null) {
			rawMembers = [];
			let after = '0';
			for (let page = 0; page < 5; page++) {
				const query = new URLSearchParams({limit: '1000', after});
				let batch: Array<RawGuildMember> | null;
				try {
					batch = (await active.rest.get(`/guilds/${guildId}/members`, {query})) as Array<RawGuildMember> | null;
				} catch (error) {
					// First-page failure falls back to the gateway cache;
					// a later page must not present a partial roster as
					// complete (it would cache for the full TTL).
					if (rawMembers.length > 0) throw error;
					batch = null;
				}
				if (!Array.isArray(batch) || batch.length === 0) break;
				rawMembers.push(...batch);
				after = batch[batch.length - 1]?.user?.id ?? after;
				if (batch.length < 1000) break;
			}
			if (rawMembers.length === 0) rawMembers = null;
		}
		if (rawMembers == null && collectionSize(guild.members.cache) <= 1) {
			await (guild.members.fetch({limit: 100}) as Promise<unknown>).catch(() => null);
		}
		return {ok: true, data: {rawMembers}};
	} catch (error) {
		return fail(error);
	}
}

async function listDiscordMembersWithOverlay(
	guildId: unknown,
): Promise<DiscordActionResult<Array<DiscordMemberInfo>>> {
	const active = requireClient<Array<DiscordMemberInfo>>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId)) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		// Roster: SWR-cached (30 s; stale answers instantly). Overlay:
		// voice/presence read live from the gateway cache below, so
		// joining/leaving voice shows on the very next listing with
		// zero REST — no invalidation needed for voice changes.
		const roster = await memberRosterCache.get(
			`members:${guildId}`,
			30_000,
			() => loadMemberRoster(active, guildId),
			{isFailure: (data) => data.ok === false, failureTtlMs: 3000},
		);
		if (!roster.ok || roster.data == null) {
			return {ok: false, error: roster.error ?? 'メンバーを取得できませんでした。'};
		}
		const rawMembers = roster.data.rawMembers;
		const guild = await fetchGuild(active, guildId);
		const cachedById = new Map<string, MemberLike>();
		for (const member of guild.members.cache.values()) cachedById.set(member.id, member);
		const rolePosition = new Map<string, number>();
		for (const role of guild.roles.cache.values()) rolePosition.set(role.id, role.position);
		const visibleRefs = visibleChannelRefs(guild);
		const voiceRef = (channelId: string | null | undefined) => {
			const ref = channelId != null ? visibleRefs.get(channelId) : undefined;
			// Hidden voice channels leak neither id nor name.
			return {voiceChannelId: ref?.channelId ?? null, voiceChannelName: ref?.channelName ?? null};
		};
		const members = rawMembers != null
			? rawMembers.filter((raw) => raw.user != null).map((raw) => {
				const user = raw.user!;
				const cached = cachedById.get(user.id);
				let topRolePosition = 0;
				for (const roleId of raw.roles ?? []) {
					topRolePosition = Math.max(topRolePosition, rolePosition.get(roleId) ?? 0);
				}
				return {
					id: user.id,
					displayName: raw.nick ?? user.global_name ?? user.username ?? 'メンバー',
					username: user.username ?? null,
					avatarUrl: raw.avatar
						? `https://cdn.discordapp.com/guilds/${guildId}/users/${user.id}/avatars/${raw.avatar}.png?size=64`
						: user.avatar
							? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`
							: safeAvatarUrl(cached) ?? safeAvatarUrl(cached?.user),
					status: cached?.presence?.status ?? null,
					nickname: raw.nick ?? null,
					bot: user.bot ?? false,
					roleIds: raw.roles ?? [],
					topRolePosition,
					isOwner: guild.ownerId === user.id,
					timeoutUntil: raw.communication_disabled_until ?? null,
					...voiceRef(cached?.voice?.channelId),
					selfMute: cached?.voice?.selfMute ?? false,
					selfDeaf: cached?.voice?.selfDeaf ?? false,
					serverMute: cached?.voice?.serverMute ?? false,
					serverDeaf: cached?.voice?.serverDeaf ?? false,
				};
			})
			: [...cachedById.values()].map((member) => ({
				id: member.id,
				displayName: member.displayName ?? member.user?.globalName ?? member.user?.username ?? 'メンバー',
				username: member.user?.username ?? null,
				avatarUrl: safeAvatarUrl(member) ?? safeAvatarUrl(member.user),
				status: member.presence?.status ?? null,
				nickname: member.nickname ?? null,
				bot: member.user?.bot ?? false,
				roleIds: member.roles ? [...member.roles.cache.values()].map((role) => role.id) : [],
				topRolePosition: member.roles?.highest?.position ?? null,
				isOwner: guild.ownerId === member.id,
				timeoutUntil:
					member.communicationDisabledUntil instanceof Date
						? member.communicationDisabledUntil.toISOString()
						: null,
				...voiceRef(member.voice?.channelId),
				selfMute: member.voice?.selfMute ?? false,
				selfDeaf: member.voice?.selfDeaf ?? false,
				serverMute: member.voice?.serverMute ?? false,
				serverDeaf: member.voice?.serverDeaf ?? false,
			}));
		members.sort(
			(a, b) =>
				Number(b.voiceChannelId != null) - Number(a.voiceChannelId != null) ||
				a.displayName.localeCompare(b.displayName, 'ja'),
		);
		return {ok: true, data: members};
	} catch (error) {
		return fail(error);
	}
}

/** Explicit user action (UI confirms first): join a voice channel. Does not start sending. */
export async function joinDiscordVoice(
	guildId: unknown,
	channelId: unknown,
): Promise<DiscordActionResult<DiscordBotState>> {
	const active = requireClient<DiscordBotState>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
		return {ok: false, error: 'サーバーとボイスチャンネルを選択してください。'};
	}
	if (voiceStatus === 'connecting') return {ok: false, error: 'ボイスチャンネルへ参加中です。完了を待ってください。'};
	if (voiceLib == null) return {ok: false, error: 'Discord音声ライブラリが読み込まれていません。再ログインしてください。'};
	// Dependency diagnostics first: a missing DAVE/encryption/opus
	// library stalls the handshake in signalling with no error, which
	// reads as "cannot connect". Name it instead.
	const report = (() => {
		try {
			const fn = voiceLib.generateDependencyReport as (() => string) | undefined;
			return typeof fn === 'function' ? fn() : '';
		} catch { return ''; }
	})();
	if (report) logger.info('Discord voice dependency report', {report});
	const missingDeps = ['@snazzah/davey', 'prism-media']
		.filter((name) => new RegExp(`${name.replace('/', '\\/')}: not found`).test(report));
	if (missingDeps.length > 0) {
		voiceStatus = 'error';
		voiceError = `Discord音声ライブラリ（${missingDeps.join('、')}）がビルドに含まれていません。`;
		return {ok: false, error: voiceError};
	}
	let joinGeneration = voiceJoinGeneration;
	const joinStale = (): boolean => joinGeneration !== voiceJoinGeneration || client !== active;
	// One total deadline for the whole attempt: every stage
	// gets only the remaining budget, so stacked per-stage
	// timeouts cannot stretch "connecting" for minutes.
	const joinDeadlineMs = Date.now() + DISCORD_JOIN_TOTAL_TIMEOUT_MS;
	const joinStage = <T,>(promise: Promise<T>, stageMs = DISCORD_JOIN_PREPARE_TIMEOUT_MS): Promise<T> => {
		const remaining = discordJoinRemainingMs(joinDeadlineMs, Date.now());
		if (remaining <= 0) {
			return Promise.reject(new Error('Discordボイス参加が時間切れになりました。再度参加してください。'));
		}
		return withDiscordJoinTimeout(promise, Math.min(stageMs, remaining));
	};
	try {
		leaveDiscordVoice();
		joinGeneration = voiceJoinGeneration;
		// Connecting from the preparation stage on: state polls show
		// it, and any preparation failure/timeout lands in the catch
		// below as voiceStatus 'error' (retryable), never stuck.
		voiceStatus = 'connecting';
		voiceError = null;
		const guild = await joinStage(fetchGuild(active, guildId));
		if (joinStale()) return {ok: false, error: 'ボイス参加が取り消されました。'};
		// discord.js forwards Gateway VOICE_STATE_UPDATE to the
		// @discordjs/voice adapter only when the Bot's own member is
		// in guild.members.cache. Without the privileged
		// GuildMembers intent that cache can be empty until a member
		// listing happens, and the join then stalls in signalling
		// until the Ready timeout. Fetching the Bot member once
		// (REST, cached afterwards) makes the forwarding — and the
		// permission checks below — real instead of skipped.
		if (guild.members.me == null && active.user?.id != null) {
			await joinStage(guild.members.fetch(active.user.id).catch(() => null));
		}
		if (collectionSize(guild.channels.cache) === 0) { await joinStage(guild.channels.fetch().catch(() => null)); }
		if (joinStale()) return {ok: false, error: 'ボイス参加が取り消されました。'};
		const channel = [...guild.channels.cache.values()].find((entry) => entry.id === channelId);
		if (channel == null) {
			voiceStatus = 'error';
			voiceError = 'チャンネルが見つかりません（削除済みかBotに見えません）。一覧を更新してください。';
			return {ok: false, error: voiceError};
		}
		if (channel.type !== 2 && channel.type !== 13) {
			voiceStatus = 'error';
			voiceError = `「${channel.name ?? 'チャンネル'}」はボイスチャンネルではありません。ボイスチャンネルを選択してください。`;
			return {ok: false, error: voiceError};
		}
		const me = guild.members.me;
		const channelPerms = me != null ? channel.permissionsFor?.(me) ?? null : null;
		for (const permission of ['ViewChannel', 'Connect'] as const) {
			const state = discordChannelPermissionState(guild, channel, permission);
			if (state === 'unknown') {
				voiceStatus = 'error';
				voiceError = DISCORD_VIEW_UNKNOWN_ERROR;
				return {ok: false, error: voiceError};
			}
			if (state === 'missing') {
				voiceStatus = 'error';
				voiceError = discordMissingPermissionText([permission], `「${channel.name ?? 'ボイスチャンネル'}」へ参加できません。`);
				return {ok: false, error: voiceError};
			}
		}
		if (channel.userLimit != null && channel.userLimit > 0) {
			const occupants = [...guild.members.cache.values()].filter((m) => m.voice?.channelId === channelId).length;
			if (occupants >= channel.userLimit && !(channelPerms?.has('MoveMembers') ?? false)) {
				voiceStatus = 'error';
				voiceError = `「${channel.name ?? 'ボイスチャンネル'}」は満員です（上限${channel.userLimit}人）。`;
				return {ok: false, error: voiceError};
			}
		}
		const joinVoiceChannel = voiceLib.joinVoiceChannel as (options: unknown) => VoiceConnectionLike;
		const createAudioPlayer = voiceLib.createAudioPlayer as (options?: unknown) => AudioPlayerLike;
		const createAudioResource = voiceLib.createAudioResource as (stream: unknown, options: unknown) => unknown;
		const StreamType = voiceLib.StreamType as {Raw: unknown};
		const entersState = voiceLib.entersState as
			| ((connection: VoiceConnectionLike, status: unknown, timeout: number) => Promise<unknown>)
			| undefined;
		const readyStatus = (voiceLib.VoiceConnectionStatus as {Ready?: unknown} | undefined)?.Ready ?? 'ready';
		const {Readable} = await joinStage(import('node:stream'));
		// Send jitter buffer (2026-12-15 choppy-audio fix): the
		// engine produces 5 ms chunks, @discordjs/voice consumes
		// one 20 ms Opus frame per tick at an unrelated phase.
		// Capping the backlog at one frame (the previous 3840 B)
		// meant a tick landing before the 4th chunk found <20 ms
		// (missed frame = silence chop) and any consumer delay
		// made the next pushes discard 10 ms. Standing headroom
		// is now primed with silence on send start (below) and
		// the backlog may hold 160 ms before oldest frames drop
		// to an 80 ms target; normal standing stays ~60-80 ms.
		// (Re)build the send stream+resource. A stopped player
		// (idle) can never unpause, so re-enabling sending after
		// any stop must play a fresh resource; before 2026-12-15
		// unpause() silently did nothing and sending stayed
		// "on" with no audio ever reaching Discord.
		restartSendResource = () => {
			const stream = new Readable({read() {}, highWaterMark: DISCORD_SEND_BACKLOG_CAP_BYTES});
			pcmPush = (chunk) => {
				let drop = discordSendBacklogDropBytes(stream.readableLength);
				while (drop > 0) {
					const dropped = stream.read(Math.min(drop, DISCORD_SEND_FRAME_BYTES)) as Buffer | null;
					if (dropped == null || dropped.length === 0) break;
					droppedSendBytes += dropped.length;
					drop -= dropped.length;
				}
				stream.push(chunk);
			};
			sendBacklogBytes = () => stream.readableLength;
			player?.play(createAudioResource(stream, {inputType: StreamType.Raw}));
		};
		// maxMissedFrames: the library default (5 = 100 ms) stops
		// the player permanently on any PCM stall (engine spawn,
		// plugin load, capture restart). Tolerate 5 s of silence
		// frames instead; a longer stall stops and is surfaced
		// via stateChange below. noSubscriber Play: never
		// auto-pause just because the connection is reconnecting.
		const noSubscriberPlay =
			(voiceLib.NoSubscriberBehavior as {Play?: unknown} | undefined)?.Play ?? 'play';
		player = createAudioPlayer({behaviors: {noSubscriber: noSubscriberPlay, maxMissedFrames: 250}});
		player.on?.('error', ((error: Error) => {
			voiceError = plainDiscordError(error);
			resetSending();
			logger.warn('Discord voice player error', {message: voiceError});
		}) as never);
		player.on?.('stateChange', ((_old: {status?: string}, next: {status?: string}) => {
			if (next.status === 'idle' && sending) {
				// Player stopped under an active send (long stall /
				// resource end): say so instead of a silent "sending".
				voiceError = 'Mix送信が停止しました（音声が途切れました）。再度「Mix送信を開始」してください。';
				resetSending();
				notifyVoiceStateChanged();
			}
		}) as never);
		sentPcmBytes = 0;
		receivedPcmBytes = 0;
		resetReceivePlaybackProof();
		sentFrames = 0;
		stopSendProofTimer();
		sendProof = 'idle';
		sendProofBaselineOpus = null;
		lastOpusPacketsSent = 0;
		lastOpusSentAtMs = null;
		lastOpusIncreaseAtMs = 0;
		daveTransitionId = null;
		daveTransitionedAtMs = null;
		sendPeakDb = -120;
		droppedSendBytes = 0;
		receivedPackets = 0;
		decodedPackets = 0;
		decodeErrors = 0;
		receivedLostPackets = 0;
		receivedReorderedPackets = 0;
		receivedLatePackets = 0;
		receivedPlcFrames = 0;
		receivePeakDb = -120;
		// Opus decoder for receive playback (direct dependency,
		// shipped in the portable build). Missing decoder degrades
		// to byte-count only with a named error, never a crash.
		if (opusDecoderCtor == null) {
			try {
				const opusModule = (await joinStage(import(/* @vite-ignore */ 'opusscript'))) as {
					default?: unknown;
				};
				const ctor = (opusModule.default ?? opusModule) as
					| (new (rate: number, channels: number) => OpusDecoderLike)
					| undefined;
				if (typeof ctor === 'function') opusDecoderCtor = ctor;
			} catch {
				logger.warn('Discord receive: opusscript unavailable, receive playback disabled');
			}
		}
		if (joinStale()) return {ok: false, error: 'ボイス参加が取り消されました。'};
		voiceStatus = 'connecting';
		voiceError = null;
		connection = joinVoiceChannel({
			channelId,
			guildId,
			adapterCreator: guild.voiceAdapterCreator,
			// Not self-deafened: a deafened bot receives no voice audio,
			// which would silently break the receive/speaker display.
			selfDeaf: false,
			selfMute: false,
			// DAVE is enforced by Discord; never opt out.
			daveEncryption: true,
		});
		// Synchronous, before networking attaches UDP: reorder/
		// loss layer in front of decrypt/DAVE/decode (remote-peer
		// choppiness; same-host traffic passes through untouched).
		installReceiveReorder(connection.receiver);
		const current = connection;
		current.on?.('error', ((error: Error) => {
			voiceError = plainDiscordError(error);
			if (voiceStatus !== 'ready') voiceStatus = 'error';
			logger.warn('Discord voice connection error', {message: voiceError});
		}) as never);
		current.on?.('transitioned', ((transitionId: number) => {
			if (connection !== current) return;
			daveTransitionId = typeof transitionId === 'number' ? transitionId : daveTransitionId;
			daveTransitionedAtMs = Date.now();
			// Packets/PCM from before this transition do not
			// prove egress under the new DAVE epoch: re-baseline
			// an awaiting proof.
			if (sending && (sendProof === 'awaiting-opus' || sendProof === 'proven')) {
				// New DAVE epoch: previous proof is void until
				// packets dispatch under this transition.
				sendProof = 'awaiting-opus';
				sendProofArmedAtMs = Date.now();
				sendProofBaselineOpus = null;
				sendProofBaselinePcmBytes = sentPcmBytes;
				notifyVoiceStateChanged();
			}
		}) as never);
		current.on?.('stateChange', ((_old: {status?: string}, next: {status?: string}) => {
			if (connection !== current) return;
			if (next.status === 'ready') { voiceStatus = 'ready'; voiceError = null; notifyVoiceStateChanged(); }
			else if (next.status === 'disconnected') {
				voiceStatus = 'disconnected';
				// Sending stops on disconnect and does not resume by
				// itself after a reconnect: explicit re-enable only.
				resetSending();
				// Standard @discordjs/voice recovery: a move/reconnect
				// re-enters signalling/connecting within seconds; if it
				// does not, destroy so the next join starts fresh
				// instead of reusing a half-open connection.
				void (async () => {
					try {
						if (entersState == null) throw new Error('no entersState');
						await Promise.race([
							entersState(current, (voiceLib!.VoiceConnectionStatus as {Signalling?: unknown}).Signalling ?? 'signalling', 5_000),
							entersState(current, (voiceLib!.VoiceConnectionStatus as {Connecting?: unknown}).Connecting ?? 'connecting', 5_000),
						]);
					} catch {
						if (connection === current) {
							voiceError = 'ボイス接続が切断されました。再度参加してください。';
							leaveDiscordVoice();
							voiceStatus = 'error';
						}
					}
				})();
			} else if (next.status === 'destroyed') {
				if (connection === current) {
					resetSending();
					voiceStatus = 'idle';
					voiceGuildId = null;
					voiceChannelId = null;
					pcmPush = null;
					restartSendResource = null;
					sendBacklogBytes = null;
					subscribeReceiveUser = null;
					clearReceiveDecoders();
					try { player?.stop(); } catch { /* already gone */ }
					player = null;
					connection = null;
					notifyVoiceStateChanged();
				}
			} else if (voiceStatus !== 'ready') voiceStatus = 'connecting';
		}) as never);
		current.subscribe(player);
		receiving = false;
		receivedBytes = 0;
		lastSpeakerId = null;
		clearReceiveDecoders();
		// Receive: subscribe per speaker, decode Opus to stereo
		// PCM and play it on the selected output device via the
		// sink. selfDeaf is false above, so Discord actually
		// sends us audio. (Byte-count-only receive was the
		// "no output audio" defect.)
		subscribeReceiveUser = (userId: string) => {
			if (!receiving || connection?.receiver == null || receiveStreams.has(userId)) return;
			try {
				const userStream = connection.receiver.subscribe(userId, {end: {behavior: 1, duration: 1000}});
				receiveStreams.set(userId, userStream);
				let decoder: OpusDecoderLike | null = null;
				if (opusDecoderCtor != null) {
					try {
						decoder = new opusDecoderCtor(48000, 2);
						receiveDecoders.set(userId, decoder);
					} catch {
						decoder = null;
					}
				}
				userStream.on('data', (chunk: Buffer) => {
					if (receiveStreams.get(userId) !== userStream) return;
					receivedBytes += chunk.length;
					receivedPackets += 1;
					noteReceiveStreamData(userId);
					pruneBoundedMap(lastReceiveDataAtMs, RECEIVE_USER_MAP_CAP);
					lastReceiveDataAtMs.set(userId, Date.now());
					if (decoder == null) {
						noteReceiveSinkFailure(
							'Discord受信音声のデコーダ（opusscript）が無いため再生できません。',
						);
						return;
					}
					try {
						// Declared-lost frames before this packet:
						// Opus PLC (empty payload) keeps the 20 ms
						// timeline and decoder state continuous
						// instead of compressing the gap into a
						// discontinuity. opusscript returns a 60 ms
						// buffer; only the first 20 ms is the frame.
						const pending = pendingPlcByUser.get(userId);
						if (pending != null) {
							pendingPlcByUser.delete(userId);
							const insert = receivePlcFramesToInsert(
								pending.frames,
								Date.now() - pending.atMs,
							);
							for (let i = 0; i < insert; i++) {
								const plcPcm = decoder.decode(Buffer.alloc(0)).subarray(
									0,
									RECEIVE_FRAME_FRAMES * 2 * 2,
								);
								const plcSamples = new Float32Array(
									Math.floor(plcPcm.length / 2),
								);
								for (let s = 0; s < plcSamples.length; s++) {
									plcSamples[s] = plcPcm.readInt16LE(s * 2) / 32768;
								}
								receivedPlcFrames += 1;
								queueReceivedPcm(userId, plcSamples);
							}
						}
						const pcm = decoder.decode(chunk);
						// Decode is not playback: receivedPcmBytes
						// only grows at the sink (receiveTick).
						decodedPackets += 1;
						const samples = new Float32Array(Math.floor(pcm.length / 2));
						for (let i = 0; i < samples.length; i++) {
							samples[i] = pcm.readInt16LE(i * 2) / 32768;
						}
						receivePeakDb = pcmPeakDb(samples);
						queueReceivedPcm(userId, samples);
					} catch {
						// One bad packet must not drop receive; count it
						// so DAVE/decode loss is visible numerically.
						decodeErrors += 1;
					}
				});
				// An 'error' event without a listener throws in the
				// main process; a decrypt/stream failure must only
				// end this speaker's subscription. Identity guards:
				// a stale stream's late error/end must not delete
				// the resubscribed stream/decoder that replaced it.
				const releaseStream = (): boolean => {
					if (receiveStreams.get(userId) !== userStream) return false;
					receiveStreams.delete(userId);
					if (decoder != null && receiveDecoders.get(userId) === decoder) {
						receiveDecoders.delete(userId);
						try { decoder.delete(); } catch { /* already gone */ }
					}
					return true;
				};
				userStream.on('error', () => {
					if (!releaseStream()) return;
					decodeErrors += 1;
					// Keep the queued audio + last frame: playback
					// drains the queue, then PLC/fade + silence
					// bridges the gap instead of a compressed hole
					// that underruns/reprebuffers the worklet. The
					// library destroys this stream on a decrypt
					// failure (WAN reorder/DAVE epoch); resubscribe
					// with backoff while receiving — speaking-start
					// does not refire for a continuously speaking
					// user, and gating on recent data abandoned
					// recovery exactly when decrypt kept failing.
					const delay = noteReceiveStreamFailure(userId, true);
					if (delay != null) {
						pruneBoundedMap(lastReceiveResubscribeAtMs, RECEIVE_USER_MAP_CAP);
						lastReceiveResubscribeAtMs.set(userId, Date.now());
						setTimeout(() => subscribeReceiveUser?.(userId), delay).unref?.();
					}
				});
				userStream.on('end', () => {
					if (!releaseStream()) return;
					// Clean end (silence timeout): same queue/PLC
					// retention; next speaking-start resubscribes.
					noteReceiveStreamFailure(userId, false);
				});
			} catch {
				// A failed per-user stream must not drop the voice connection.
			}
		};
		current.receiver?.speaking.on('start', (userId) => {
			lastSpeakerId = userId;
			subscribeReceiveUser?.(userId);
		});
		restartSendResource();
		// No pause() here: right after play() the player is
		// Buffering and pause() is a no-op in @discordjs/voice.
		// Sending is gated by pushDiscordPcm until explicitly
		// enabled; the first PCM makes the resource readable.
		sending = false;
		// Joined means Ready (voice gateway + DAVE handshake done),
		// not merely "joinVoiceChannel returned". Before this wait the
		// UI reported success for connections that never completed.
		if (entersState != null) await joinStage(entersState(current, readyStatus, 20_000), 20_000);
		else if (current.state?.status !== 'ready') throw new Error('Discordボイス接続が完了しませんでした。再度参加してください。');
		if (joinStale() || connection !== current) {
			// Cancelled while connecting: tear down this attempt's
			// connection (never a successor's) so a cancelled join
			// cannot resurrect as a live, unowned connection.
			if (connection === current) leaveDiscordVoice();
			return {ok: false, error: 'ボイス参加が取り消されました。'};
		}
		voiceStatus = 'ready';
		voiceGuildId = guildId;
		voiceChannelId = channelId;
		lastError = null;
		botSelfMute = guild.members.me?.voice?.selfMute ?? false;
		botSelfDeaf = guild.members.me?.voice?.selfDeaf ?? false;
		botServerMute = guild.members.me?.voice?.serverMute ?? false;
		botServerDeaf = guild.members.me?.voice?.serverDeaf ?? false;
		botCanSpeak = channelPerms == null || channelPerms.has('Speak') || channelPerms.has('Administrator');
		refreshBotVoiceBlockError();
		logger.info('Discord bot joined voice channel');
		return {ok: true, data: getDiscordBotState()};
	} catch (error) {
		// A superseded join must not leave/error its successor.
		if (joinStale()) return {ok: false, error: 'ボイス参加が取り消されました。'};
		leaveDiscordVoice();
		voiceStatus = 'error';
		voiceError = plainDiscordError(error);
		return {ok: false, error: voiceError};
	}
}

/** Leave voice (stops sending). Login stays, so listing/actions remain available. */
export function leaveDiscordVoice(): DiscordBotState {
	voiceJoinGeneration += 1;
	const wasSending = sending;
	sending = false;
	stopSendProofTimer();
	sendProof = 'idle';
	sendProofBaselineOpus = null;
	daveTransitionId = null;
	daveTransitionedAtMs = null;
	voiceStatus = 'idle';
	receiving = false;
	resetReceivePlaybackProof();
	receivedPcmBytes = 0;
	botSelfMute = false;
	botSelfDeaf = false;
	botServerMute = false;
	botServerDeaf = false;
	botCanSpeak = true;
	for (const stream of receiveStreams.values()) {
		try { stream.destroy?.(); } catch { /* keep cleaning up */ }
	}
	receiveStreams.clear();
	clearReceiveDecoders();
	pcmPush = null;
	restartSendResource = null;
	subscribeReceiveUser = null;
	// Each cleanup step is isolated: one throwing must not skip
	// the rest (a half-left connection kept sending before).
	try { player?.stop(); } catch { /* keep cleaning up */ }
	player = null;
	try { connection?.destroy(); } catch { /* keep cleaning up */ }
	connection = null;
	voiceGuildId = null;
	voiceChannelId = null;
	if (wasSending) notifyVoiceStateChanged();
	return getDiscordBotState();
}

/** Explicit user action: start/stop sending Mix (live-bus) audio to the joined channel. */
export function setDiscordSending(enabled: unknown): DiscordActionResult<DiscordBotState> {
	if (enabled !== true) {
		// Stop always succeeds, whatever state voice is in.
		resetSending();
		return {ok: true, data: getDiscordBotState()};
	}
	if (connection == null || player == null || voiceStatus !== 'ready') {
		resetSending();
		return {ok: false, error: voiceError ?? 'ボイスチャンネルに参加していません。先に参加してください。'};
	}
	const sendBlock = discordSendBlockReason();
	if (sendBlock != null) {
		// No false success: Discord would discard this audio.
		resetSending();
		voiceError = sendBlock;
		return {ok: false, error: sendBlock};
	}
	try {
		// Idle player (stopped after a long stall / error) cannot
		// unpause: play a fresh resource. Paused resumes in place.
		const status = player.state?.status;
		if (status === 'idle' || pcmPush == null) {
			if (restartSendResource == null) throw new Error('送信ストリームがありません。再度参加してください。');
			restartSendResource();
		} else if (status === 'paused' || status === 'autopaused') {
			player.unpause();
		}
		// Prime only the deficit below 60 ms of silence so the
		// consumer tick always finds a full 20 ms frame despite
		// producer/consumer phase and jitter. A stream already
		// holding audio gets no fresh silence hole. Gate opens
		// after, so real audio queues behind the prime.
		const primeBytes = discordSendPrimeBytes(sendBacklogBytes?.() ?? 0);
		if (primeBytes > 0) pcmPush?.(Buffer.alloc(primeBytes));
		sending = true;
		// Intent only: UI claims sending after Opus proof.
		armSendProof(primeBytes);
	} catch (error) {
		resetSending();
		return {ok: false, error: plainDiscordError(error)};
	}
	notifyVoiceStateChanged();
	return {ok: true, data: getDiscordBotState()};
}

/** Explicit user action (UI confirms first): post a text message as the bot.
 * Deadline + generation + single-flight via the mutation gate:
 * pending always ends (success, named failure, or timeout),
 * a late REST success after the deadline is never reported,
 * and a session change mid-send is a named cancellation. */
export async function sendDiscordMessage(
	channelId: unknown,
	content: unknown,
): Promise<DiscordActionResult<{messageId: string}>> {
	if (!isSnowflake(channelId)) return {ok: false, error: 'テキストチャンネルを選択してください。'};
	if (typeof content !== 'string' || content.trim() === '') return {ok: false, error: 'メッセージを入力してください。'};
	if (content.length > MAX_MESSAGE_LENGTH) {
		return {ok: false, error: `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`};
	}
	try {
		return await discordMessageMutationGate.run(() => sendDiscordMessageInner(channelId, content));
	} catch (error) {
		return {ok: false, error: plainDiscordError(error)};
	}
}

async function sendDiscordMessageInner(
	channelId: string,
	content: string,
): Promise<DiscordActionResult<{messageId: string}>> {
	const active = requireClient<{messageId: string}>();
	if (!('guilds' in active)) return active;
	const generation = sessionGeneration;
	const sessionStale = (): DiscordActionResult<{messageId: string}> | null =>
		client !== active || generation !== sessionGeneration
			? {
					ok: false,
					error: 'Discord接続が終了したため送信結果を確認できません。ログイン後に履歴を確認してから再送してください。',
				}
			: null;
	const now = Date.now();
	if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
		return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
	}
	try {
		const channel = await resolveChannel(active, channelId);
		const staleAfterResolve = sessionStale();
		if (staleAfterResolve != null) return staleAfterResolve;
		if (channel == null || typeof channel.send !== 'function') {
			return {ok: false, error: discordMissingPermissionText(['ViewChannel', 'SendMessages'], 'そのチャンネルには投稿できません。')};
		}
		const accessError = await channelAccessError(active, channel);
		const staleAfterAccess = sessionStale();
		if (staleAfterAccess != null) return staleAfterAccess;
		if (accessError != null) return {ok: false, error: accessError};
		// SendMessages on this channel (overwrites): unknown
		// fails closed with the permission named, like hidden.
		if (channel.guildId != null) {
			const guild = await fetchGuild(active, channel.guildId).catch(() => null);
			if (guild == null) {
				return {ok: false, error: 'チャンネルのサーバーを確認できないため投稿できません。一覧を更新してください。'};
			}
			await ensureBotGuildMember(active, guild);
			const sendState = discordChannelPermissionState(guild, channel, 'SendMessages');
			if (sendState === 'unknown') {
				return {
					ok: false,
					error: 'Botの「メッセージを送信」権限を判定できないため投稿できません。一覧を更新するか、ログインし直してください。Discord側でBotのロール／チャンネルの権限上書きも確認してください。',
				};
			}
			if (sendState === 'missing') {
				return {ok: false, error: discordMissingPermissionText(['SendMessages'], 'そのチャンネルには投稿できません。')};
			}
		}
		const staleBeforeSend = sessionStale();
		if (staleBeforeSend != null) return staleBeforeSend;
		lastMessageAt = Date.now();
		const sent = await channel.send(content);
		const staleAfterSend = sessionStale();
		if (staleAfterSend != null) return staleAfterSend;
		lastError = null;
		discordCache.invalidate(`messages:${channelId}:`);
		return {ok: true, data: {messageId: sent.id}};
	} catch (error) {
		return fail(error);
	}
}

/**
 * Recent messages in a text channel. Needs Read Message History
 * permission; bodies may be empty when the MessageContent intent
 * was not approved (state.messageContentEnabled reports which).
 */
async function listDiscordMessagesUncached(
	channelId: unknown,
	limit: unknown,
): Promise<DiscordHistoryLoadResult> {
	const active = requireClient<Array<DiscordMessageInfo>>();
	if (!('guilds' in active)) return active;
	const dmTarget = parseDiscordDmHistoryTarget(channelId);
	if (!isSnowflake(channelId) && dmTarget == null) return {ok: false, error: 'テキストチャンネルを選択してください。'};
	const capped = normalizeDiscordMessageLimit(limit);
	// Session discard: if disconnect/token-replace swapped the
	// client while this load was queued or awaiting, do not issue
	// the next REST step against the destroyed session. The one
	// already-issued fetch cannot be aborted (no AbortSignal in
	// discord.js); the gate zombie-counts and discards it.
	const sessionStale = (): DiscordHistoryLoadResult | null =>
		client !== active
			? {ok: false, error: 'Discord接続が終了したため履歴の取得を取り消しました（直近20件）。ログイン後に再取得してください。'}
			: null;
	try {
		// DM history: resolve the DM channel through shared-guild
		// membership instead of rejecting DM channels outright, so
		// an opened DM shows its latest 20 like any channel.
		let channel: ChannelLike | null;
		if (dmTarget != null) {
			const resolved = await resolveDiscordDmChannel(active, dmTarget.guildId, dmTarget.userId);
			if ('error' in resolved) return {ok: false, error: resolved.error};
			channel = resolved;
		} else {
			channel = await resolveChannel(active, channelId as string);
		}
		const staleAfterResolve = sessionStale();
		if (staleAfterResolve != null) return staleAfterResolve;
		if (channel == null || channel.messages == null) {
			return {ok: false, error: discordMissingPermissionText(['ViewChannel', 'ReadMessageHistory'], '履歴を読めません。')};
		}
		const accessError = dmTarget != null ? null : await channelAccessError(active, channel);
		const staleAfterAccess = sessionStale();
		if (staleAfterAccess != null) return staleAfterAccess;
		if (accessError != null) return {ok: false, error: accessError};
		// Name a missing history permission up front (channelAccessError
		// only proved the channel is not hidden/DM). Guild lookup is
		// cache-first here; a failure fails open to the REST verdict.
		if (channel.guildId != null) {
			const guild = await fetchGuild(active, channel.guildId).catch(() => null);
			if (guild == null) {
				return {ok: false, error: 'チャンネルのサーバーを確認できないため履歴を読めません。一覧を更新して再取得してください。'};
			}
			await ensureBotGuildMember(active, guild);
			const permissionError = discordHistoryPermissionError(guild, channel);
			if (permissionError != null) return {ok: false, error: permissionError};
		}
		const staleBeforeFetch = sessionStale();
		if (staleBeforeFetch != null) return staleBeforeFetch;
		const fetched = (await channel.messages.fetch({limit: capped})) as CollectionLike<MessageLike>;
		const staleAfterFetch = sessionStale();
		if (staleAfterFetch != null) return staleAfterFetch;
		const messages = [...fetched.values()].map((message) => ({
			edited: message.editedAt != null,
			replyTo: message.reference?.messageId != null
				? {author: message.mentions?.repliedUser?.globalName ?? message.mentions?.repliedUser?.username ?? 'メンバー', content: ''}
				: null,
			reactions: mapDiscordReactions(message.reactions),
			thread: message.thread != null ? {id: message.thread.id, name: cappedText(message.thread.name, 100) ?? 'スレッド', messageCount: message.thread.messageCount ?? null} : null,
			embeds: mapDiscordEmbeds(message.embeds),
			attachments: mapDiscordAttachments(message.attachments),
			stickers: message.stickers == null ? [] : [...message.stickers.values()].map((sticker) => sticker.name ?? 'スタンプ').slice(0, 10),
			id: message.id,
			author: message.member?.displayName ?? message.author?.globalName ?? message.author?.username ?? '(不明)',
			authorUsername: message.author?.username ?? null,
			authorAvatarUrl: safeAvatarUrl(message.member) ?? safeAvatarUrl(message.author),
			authorId: message.author?.id ?? null,
			own: message.author?.id != null && message.author.id === (active.user as {id?: string} | null)?.id,
			pinned: message.pinned ?? false,
			content: message.content ?? '',
			createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : '',
		}));
		messages.reverse();
		return {ok: true, data: messages};
	} catch (error) {
		// A REST-layer failure (rate limit, network, 5xx) backs off
		// the next actual start; local/permission failures above
		// return untagged and never delay a fixed-cause retry. A
		// 429 additionally carries its retry_after: the gate
		// records it as a hard not-before (explicit fetch queues
		// through it or is answered with the wait named), and the
		// renderer floors its quiet backoff at it.
		const rateLimit = discordRateLimitInfo(error);
		if (rateLimit != null) {
			lastError = discordHistoryRateLimitError(rateLimit.retryAfterMs);
			logger.warn('Discord history rate limited', {retryAfterMs: rateLimit.retryAfterMs, global: rateLimit.global});
			return {
				ok: false,
				error: lastError,
				transientFailure: true,
				retryAfterMs: rateLimit.retryAfterMs,
			};
		}
		return {...fail<Array<DiscordMessageInfo>>(error), transientFailure: true};
	}
}

const AUDIT_REASON = 'Fluxer studio Bot action (explicit user operation)';

type Payload = Record<string, unknown>;

function payloadId(payload: Payload, key: string): string | null {
	const value = payload[key];
	return isDiscordSnowflake(value) ? value.trim() : null;
}
function payloadText(payload: Payload, key: string, max: number): string | null {
	const value = payload[key];
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed === '' || trimmed.length > max ? null : trimmed;
}
function payloadNumber(payload: Payload, key: string): number | null {
	const value = payload[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** O(1) Map lookup when available; linear scan only for fakes. */
function collectionGet<V extends {id: string}>(cache: CollectionLike<V>, id: string): V | undefined {
	if (typeof cache.get === 'function') return cache.get(id);
	for (const value of cache.values()) if (value.id === id) return value;
	return undefined;
}

function collectionSize<V>(cache: CollectionLike<V>): number {
	if (typeof cache.size === 'number') return cache.size;
	let count = 0;
	for (const _value of cache.values()) count++;
	return count;
}

/**
 * Cache-first channel resolution: channels.fetch(id) is a REST
 * round-trip even when the gateway cache already holds the channel
 * (kept live by the Guilds intent), and it used to sit in front of
 * every message send, history load and action. REST only on a miss
 * (e.g. an uncached DM channel).
 */
async function resolveChannel(active: ClientLike, channelId: string): Promise<ChannelLike | null> {
	const hit = active.channels.cache != null ? collectionGet(active.channels.cache, channelId) : undefined;
	if (hit != null) return hit;
	return active.channels.fetch(channelId);
}

async function fetchGuild(active: ClientLike, guildId: string): Promise<GuildLike> {
	// Cache-first: guilds.fetch(id) is a REST round-trip even when the
	// gateway cache already holds the guild.
	const hit = collectionGet(active.guilds.cache, guildId);
	if (hit != null) return hit;
	return (await active.guilds.fetch(guildId)) as GuildLike;
}

/** Resolve the Bot DM channel with a user, proving shared-guild
 * membership first (the same rule as dm-send): the named guild's
 * member, else a cached member of any joined guild, else a bounded
 * REST member probe, else an already-open DM channel in cache.
 * Never opens a DM with a user sharing no server with the Bot. */
async function resolveDiscordDmChannel(
	active: ClientLike,
	guildId: string | null,
	userId: string,
): Promise<ChannelLike | {error: string}> {
	const openFrom = async (member: MemberLike | null): Promise<ChannelLike | null> => {
		if (member == null) return null;
		try {
			if (member.createDM != null) return await member.createDM();
			if (member.user?.createDM != null) return await member.user.createDM();
		} catch {
			return null;
		}
		return null;
	};
	if (guildId != null) {
		const guild = await fetchGuild(active, guildId).catch(() => null);
		const channel = guild == null ? null : await openFrom(await fetchMember(guild, userId));
		if (channel != null) return channel;
		return {error: 'そのユーザーはこのサーバーのメンバーとして確認できません（Botと共通サーバーにいるユーザーのみ対象です）。'};
	}
	for (const guild of active.guilds.cache.values()) {
		const cached = collectionGet(guild.members.cache, userId);
		const channel = await openFrom(cached ?? null);
		if (channel != null) return channel;
	}
	// Notification DM before any guild is opened: the author shares
	// a server with the Bot, but the member may not be cached
	// (GuildMembers intent off). Bounded REST probe to prove it.
	let probed = 0;
	for (const guild of active.guilds.cache.values()) {
		if (probed >= 25) break;
		probed += 1;
		const channel = await openFrom(await fetchMember(guild, userId));
		if (channel != null) return channel;
	}
	if (active.channels.cache != null) {
		for (const channel of active.channels.cache.values()) {
			if (channel.type === 1 && (channel.recipientId === userId || channel.recipient?.id === userId)) {
				return channel;
			}
		}
	}
	return {error: '共通サーバーを確認できないためDM履歴を読めません。サーバーを選択してからDMを開いてください。'};
}

function botPermissions(guild: GuildLike): Array<string> {
	return guild.members.me?.permissions?.toArray() ?? [];
}

function missingPermission<T = Record<string, never>>(
	guild: GuildLike,
	permission: DiscordPermissionName,
	channel?: ChannelLike | null,
): DiscordActionResult<T> | null {
	const me = guild.members.me;
	if (me?.permissions == null) {
		return {ok: false, error: 'Botの権限を取得できませんでした。ログインし直してください。'};
	}
	if (me.permissions.has('Administrator')) return null;
	if (channel != null) {
		const state = discordChannelPermissionState(guild, channel, permission);
		if (state === 'granted') return null;
		if (state === 'unknown') {
			return {
				ok: false,
				error: `Botの権限を判定できないため実行できません。一覧を更新するか、ログインし直してください。Discord側でBotのロール／チャンネルの権限上書きに権限「${DISCORD_PERMISSION_LABELS_JA[permission]}」があるか確認してください。`,
			};
		}
		return {ok: false, error: discordMissingPermissionText([permission])};
	}
	if (me.permissions.has(permission)) return null;
	return {
		ok: false,
		error: discordMissingPermissionText([permission]),
	};
}

async function fetchMember(guild: GuildLike, memberId: string): Promise<MemberLike | null> {
	// Cache-first (was REST-first): member actions paid a round-trip
	// even for members already in the gateway cache. Discord still
	// enforces permission/hierarchy server-side on the action itself.
	const hit = collectionGet(guild.members.cache, memberId);
	if (hit != null) return hit;
	const fetched = await (guild.members.fetch(memberId) as Promise<MemberLike>).catch(() => null);
	return fetched ?? collectionGet(guild.members.cache, memberId) ?? null;
}

function hierarchyGuard<T = Record<string, never>>(guild: GuildLike, target: MemberLike): DiscordActionResult<T> | null {
	const check = discordHierarchyAllows({
		botTopRolePosition: guild.members.me?.roles?.highest?.position ?? 0,
		targetTopRolePosition: target.roles?.highest?.position ?? 0,
		targetIsOwner: guild.ownerId === target.id,
		targetIsBotSelf: client?.user?.id === target.id,
	});
	return check.allowed ? null : {ok: false, error: check.reasonJa};
}

/**
 * Per-guild overview: bot permissions + evaluated capability matrix,
 * roles, emojis, events, webhooks and invites. Sections the bot may
 * not read return an error string instead of failing the whole call.
 */
async function getDiscordGuildOverviewUncached(
	guildId: unknown,
	full = false,
): Promise<DiscordActionResult<DiscordGuildOverview>> {
	const active = requireClient<DiscordGuildOverview>();
	if (!('guilds' in active)) return active;
	if (!isDiscordSnowflake(guildId)) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		const guild = await fetchGuild(active, guildId);
		// Core overview (roles/capabilities) needs no extra REST beyond
		// roles; events/webhooks/invites are lazy (full=true, on open)
		// and fetched in parallel, not serially.
		if (collectionSize(guild.roles.cache) === 0) { await guild.roles.fetch().catch(() => null); }
		const permissions = botPermissions(guild);
		// One permission evaluation per channel for all refs below.
		const visibleRefs = visibleChannelRefs(guild);
		const refOf = (channelId: string | null | undefined) =>
			(channelId != null ? visibleRefs.get(channelId) : undefined) ?? {channelId: null, channelName: null};
		const notFetched = '未取得（概要を開くと取得）';
		let webhooks: DiscordGuildOverview['webhooks'] = [];
		let webhooksError: string | null = full ? null : notFetched;
		let invites: DiscordGuildOverview['invites'] = [];
		let invitesError: string | null = full ? null : notFetched;
		let eventsError: string | null = full ? null : notFetched;
		if (full) {
			const [eventsR, hooksR, invitesR] = await Promise.allSettled([
				guild.scheduledEvents.fetch(),
				guild.fetchWebhooks != null ? guild.fetchWebhooks() : Promise.reject(new Error('unavailable')),
				guild.invites != null ? guild.invites.fetch() : Promise.reject(new Error('unavailable')),
			]);
			if (eventsR.status === 'rejected') eventsError = 'イベント一覧を取得できませんでした（権限／取得失敗）。更新してください。';
			if (hooksR.status === 'fulfilled') webhooks = [...hooksR.value.values()].map((hook) => ({id: hook.id, name: hook.name ?? 'ウェブフック', ...refOf(hook.channelId)}));
			else webhooksError = discordMissingPermissionText(['ManageWebhooks'], 'ウェブフック一覧を読めません。');
			if (invitesR.status === 'fulfilled') invites = [...invitesR.value.values()].map((invite) => ({code: invite.code, ...refOf(invite.channelId), uses: invite.uses ?? null, expiresAt: invite.expiresAt instanceof Date ? invite.expiresAt.toISOString() : null}));
			else invitesError = discordMissingPermissionText(['ManageGuild'], '招待一覧を読めません。');
		}
		return {
			ok: true,
			data: {
				full,
				guildId: guild.id,
				botPermissions: permissions,
				capabilities: evaluateDiscordCapabilities(permissions),
				roles: [...guild.roles.cache.values()]
					.map((role) => ({
						id: role.id,
						name: role.name,
						position: role.position,
						hoist: role.hoist === true,
						color: typeof role.color === 'number' && role.color !== 0 ? role.color & 0xffffff : null,
						memberCount: role.members ? collectionSize(role.members) : null,
						managed: role.managed ?? false,
					}))
					.sort((a, b) => b.position - a.position),
				emojis: [...guild.emojis.cache.values()].map((emoji) => ({
					id: emoji.id,
					name: emoji.name ?? '絵文字',
					animated: emoji.animated ?? false,
					url: `https://cdn.discordapp.com/emojis/${emoji.id}.${emoji.animated ? 'gif' : 'png'}?size=64`,
				})),
				events: [...guild.scheduledEvents.cache.values()].map((event) => ({
					id: event.id,
					name: event.name,
					startsAt: event.scheduledStartAt instanceof Date ? event.scheduledStartAt.toISOString() : null,
					...refOf(event.channelId),
				})),
				eventsError,
				webhooks,
				webhooksError,
				invites,
				invitesError,
			},
		};
	} catch (error) {
		return fail(error);
	}
}

/** Explicit user action: start/stop receiving voice (speaker + byte count). */
export function setDiscordReceiving(enabled: unknown): DiscordActionResult<DiscordBotState> {
	if (connection == null && enabled === true) {
		return {ok: false, error: 'ボイスチャンネルに参加していません。先に参加してください。'};
	}
	if (enabled === true) {
		const receiveBlock = discordReceiveBlockReason();
		if (receiveBlock != null) {
			voiceError = receiveBlock;
			return {ok: false, error: receiveBlock};
		}
	}
	receiving = enabled === true;
	if (receiving) {
		resetReceivePlaybackProof();
		receivedPcmBytes = 0;
	}
	if (!receiving) {
		for (const stream of receiveStreams.values()) {
			try { stream.destroy?.(); } catch { /* keep cleaning up */ }
		}
		receiveStreams.clear();
		clearReceiveDecoders();
	} else {
		// Subscribe to anyone already speaking: speaking 'start'
		// only fires on the next utterance otherwise.
		const speaking = connection?.receiver?.speaking as
			| {keys?: () => Iterable<string>}
			| undefined;
		try {
			for (const userId of speaking?.keys?.() ?? []) subscribeReceiveUser?.(userId);
		} catch {
			// Best-effort; the next speaking start subscribes.
		}
		if (opusDecoderCtor == null) {
			voiceError = '受信音声のデコーダ（opusscript）がビルドに含まれていないため、受信音声を再生できません。';
			noteReceiveSinkFailure(voiceError);
		}
	}
	return {ok: true, data: getDiscordBotState()};
}

export type DiscordBotAction =
	| 'message-edit'
	| 'message-delete'
	| 'message-pin'
	| 'message-unpin'
	| 'message-react'
	| 'message-unreact'
	| 'thread-create'
	| 'member-kick'
	| 'member-ban'
	| 'member-timeout'
	| 'role-add'
	| 'role-remove'
	| 'channel-create'
	| 'channel-edit'
	| 'channel-delete'
	| 'invite-create'
	| 'webhook-create'
	| 'webhook-delete'
	| 'member-move'
	| 'member-disconnect'
	| 'member-server-mute'
	| 'dm-send';

/**
 * One dispatcher for the action panel. Every branch validates IDs,
 * checks permission + hierarchy first, and returns {ok:false,error}
 * with reason + remedy. The UI confirms destructive actions with the
 * target named before calling this.
 */
export async function performDiscordAction(
	action: unknown,
	rawPayload: unknown,
): Promise<DiscordActionResult<Record<string, unknown>>> {
	// Message send (DM) and edit share the send deadline /
	// generation / single-flight gate with channel sends.
	if (action === 'dm-send' || action === 'message-edit') {
		try {
			return await discordMessageMutationGate.run(() =>
				performDiscordActionInner(action, rawPayload),
			);
		} catch (error) {
			return {ok: false, error: plainDiscordError(error)};
		}
	}
	return performDiscordActionInner(action, rawPayload);
}

async function performDiscordActionInner(
	action: unknown,
	rawPayload: unknown,
): Promise<DiscordActionResult<Record<string, unknown>>> {
	const active = requireClient<Record<string, unknown>>();
	if (!('guilds' in active)) return active;
	const payload: Payload =
		rawPayload != null && typeof rawPayload === 'object' ? (rawPayload as Payload) : {};
	const guildId = payloadId(payload, 'guildId');
	if (guildId == null) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		const guild = await fetchGuild(active, guildId);
		const rawChannelId = typeof payload.channelId === 'string' ? payload.channelId.trim() : null;
		const dmChannelTarget =
			rawChannelId != null && /^dm:\d{17,20}$/.test(rawChannelId)
				? {guildId, userId: rawChannelId.slice(3)}
				: parseDiscordDmHistoryTarget(rawChannelId);
		const channelId = dmChannelTarget != null ? rawChannelId : payloadId(payload, 'channelId');
		let channel: ChannelLike | null = null;
		if (dmChannelTarget != null) {
			const resolved = await resolveDiscordDmChannel(active, guildId, dmChannelTarget.userId);
			if ('error' in resolved) return {ok: false, error: resolved.error};
			channel = resolved;
		} else if (channelId != null) {
			channel = await resolveChannel(active, channelId).catch(() => null);
		}
		if (channel != null && discordChannelGuildMismatch(channel.guildId, guildId)) {
			return {ok: false, error: 'そのチャンネルは選択中のサーバーのものではありません。一覧を更新してください。'};
		}
		if (channel != null && channel.guildId != null) {
			await ensureBotGuildMember(active, guild);
			const view = discordChannelPermissionState(guild, channel, 'ViewChannel');
			if (view === 'unknown') return {ok: false, error: DISCORD_VIEW_UNKNOWN_ERROR};
			if (view === 'missing') {
				return {ok: false, error: discordMissingPermissionText(['ViewChannel'], 'そのチャンネルはBotに見えません。')};
			}
		}
		const memberId = payloadId(payload, 'memberId') ?? payloadId(payload, 'userId');
		const reason = payloadText(payload, 'reason', 400) ?? AUDIT_REASON;

		const needChannel = (): ChannelLike | DiscordActionResult<Record<string, unknown>> =>
			channel ?? {ok: false, error: 'チャンネルを選択してください（Botに見えるチャンネルのみ操作できます）。'};
		const needMember = async (): Promise<MemberLike | DiscordActionResult<Record<string, unknown>>> => {
			if (memberId == null) return {ok: false, error: 'メンバーを選択してください。'};
			const member = await fetchMember(guild, memberId);
			return (
				member ?? {
					ok: false,
					error: 'そのユーザーはこのサーバーのメンバーとして確認できません（Botと共通サーバーにいるユーザーのみ対象です）。',
				}
			);
		};
		const fetchMessage = async (): Promise<MessageLike | DiscordActionResult<Record<string, unknown>>> => {
			const target = needChannel();
			if (!('id' in target)) return target;
			const messageId = payloadId(payload, 'messageId');
			if (messageId == null || target.messages == null) {
				return {ok: false, error: '対象メッセージを選択してください。'};
			}
			const message = (await target.messages.fetch(messageId).catch(() => null)) as MessageLike | null;
			return message ?? {ok: false, error: 'メッセージが見つかりません（削除済みか権限不足です）。'};
		};

		switch (action as DiscordBotAction) {
			case 'message-edit': {
				// Bot's own messages only. ManageMessages never
				// allows editing another user's message (Discord
				// API rule); name that instead of a generic fail.
				const content = typeof payload.content === 'string' ? payload.content : null;
				if (content == null || content.trim() === '') {
					return {ok: false, error: '編集後の本文を入力してください。'};
				}
				if (content.length > MAX_MESSAGE_LENGTH) {
					return {ok: false, error: `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`};
				}
				const now = Date.now();
				if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
					return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
				}
				const message = await fetchMessage();
				if (!('id' in message)) return message;
				const own = message.author?.id != null && message.author.id === active.user?.id;
				if (!own) {
					return {
						ok: false,
						error: '他者のメッセージは編集できません（Bot自身のメッセージのみ編集できます。権限があっても編集できません）。',
					};
				}
				if (message.edit == null) return missingMethod('メッセージ編集');
				if (client !== active) {
					return {ok: false, error: 'Discord接続が終了したため編集を取り消しました。ログイン後に履歴を確認してください。'};
				}
				lastMessageAt = Date.now();
				const edited = (await message.edit(content)) as MessageLike | null;
				if (client !== active) {
					return {
						ok: false,
						error: 'Discord接続が終了したため編集結果を確認できません。ログイン後に履歴を確認してください。',
					};
				}
				if (channelId != null) discordCache.invalidate(channelId.startsWith('dm:') ? 'messages:dm:' : `messages:${channelId}:`);
				return {
					ok: true,
					data: {
						messageId: edited?.id ?? message.id,
						content: typeof edited?.content === 'string' ? edited.content : content,
						edited: true,
					},
				};
			}
			case 'message-delete':
			case 'message-pin':
			case 'message-unpin': {
				const message = await fetchMessage();
				if (!('id' in message)) return message;
				const own = message.author?.id != null && message.author.id === active.user?.id;
				if (action !== 'message-delete') {
					// Since 2026-02-23 pinning needs PIN_MESSAGES (1<<51);
					// ManageMessages alone no longer suffices (Discord
					// change log 2025-11-24 permission split).
					if (dmChannelTarget == null) {
						const denied = missingPermission(guild, 'PinMessages', channel);
						if (denied) return denied;
					}
				} else if (!own) {
					if (dmChannelTarget != null) {
						return {ok: false, error: 'DMでは相手のメッセージを削除できません（自分のメッセージのみ削除できます）。'};
					}
					const denied = missingPermission(guild, 'ManageMessages', channel);
					if (denied) return denied;
				}
				if (action === 'message-delete') {
					if (message.delete == null) return missingMethod('メッセージ削除');
					await message.delete();
				} else if (action === 'message-pin') {
					if (message.pin == null) return missingMethod('ピン留め');
					await message.pin(reason);
				} else {
					if (message.unpin == null) return missingMethod('ピン解除');
					await message.unpin(reason);
				}
				if (channelId != null) discordCache.invalidate(channelId.startsWith('dm:') ? 'messages:dm:' : `messages:${channelId}:`);
				return {ok: true, data: {messageId: message.id}};
			}
			case 'message-react':
			case 'message-unreact': {
				if (dmChannelTarget == null) {
					const denied = missingPermission(guild, 'AddReactions', channel);
					if (denied) return denied;
				}
				const message = await fetchMessage();
				if (!('id' in message)) return message;
				// Custom emoji: name:id from this guild only; unicode
				// emoji: short capped string. Never arbitrary markup.
				const emojiId = payloadId(payload, 'emojiId');
				const emojiName = payloadText(payload, 'emojiName', 64);
				let emoji: string | null = null;
				if (emojiId != null && emojiName != null && /^[A-Za-z0-9_]+$/.test(emojiName)) {
					const known = [...guild.emojis.cache.values()].some((entry) => entry.id === emojiId);
					if (!known) return {ok: false, error: 'その絵文字はこのサーバーのものではありません。'};
					emoji = `${emojiName}:${emojiId}`;
				} else if (emojiName != null && !/[<>@#:]/.test(emojiName)) {
					emoji = emojiName;
				}
				if (emoji == null) return {ok: false, error: 'リアクション絵文字を選択してください。'};
				if (action === 'message-react') {
					if (message.react == null) return missingMethod('リアクション');
					await message.react(emoji);
				}
				else {
					const reactions = message.reactions as unknown as {cache?: Map<string, {users?: {remove?: (id: string) => Promise<unknown>}}> } | undefined;
					const key = emojiId ?? emojiName!;
					const reaction = reactions?.cache?.get(key);
					if (reaction?.users?.remove == null || active.user?.id == null) {
						return {ok: false, error: 'リアクションを解除できませんでした。履歴を更新してください。'};
					}
					await reaction.users.remove(active.user.id);
				}
				if (channelId != null) discordCache.invalidate(channelId.startsWith('dm:') ? 'messages:dm:' : `messages:${channelId}:`);
				return {ok: true, data: {messageId: message.id}};
			}
			case 'thread-create': {
				if (dmChannelTarget != null) return {ok: false, error: 'DMではスレッドを作成できません。'};
				if (channel != null && isDiscordForumChannelType(channel.type)) {
					return {ok: false, error: 'フォーラム／メディアの投稿作成は未対応です（既存の投稿スレッドは開けます）。'};
				}
				const denied = missingPermission(guild, 'CreatePublicThreads', channel);
				if (denied) return denied;
				const name = payloadText(payload, 'name', 100);
				if (name == null) return {ok: false, error: 'スレッド名を入力してください（100文字まで）。'};
				if (payloadId(payload, 'messageId') != null) {
					const message = await fetchMessage();
					if (!('id' in message)) return message;
					if (message.startThread == null) return missingMethod('スレッド作成');
					const thread = await message.startThread({name, autoArchiveDuration: 1440, reason});
					if (thread == null || typeof thread.id !== 'string' || thread.id === '') {
						return missingMethod('スレッド作成');
					}
					discordCache.invalidate(`channels:${guildId}`);
					if (channelId != null) discordCache.invalidate(channelId.startsWith('dm:') ? 'messages:dm:' : `messages:${channelId}:`);
					return {ok: true, data: {threadId: thread.id, name}};
				}
				const target = needChannel();
				if (!('id' in target) || target.threads == null) {
					return {ok: false, error: 'スレッドを作れるテキストチャンネルを選択してください。'};
				}
				const thread = await target.threads.create({name, autoArchiveDuration: 1440, reason});
				if (thread == null || typeof thread.id !== 'string' || thread.id === '') {
					return missingMethod('スレッド作成');
				}
				discordCache.invalidate(`channels:${guildId}`);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {threadId: thread.id, name}};
			}
			case 'member-kick':
			case 'member-ban':
			case 'member-timeout': {
				const permission: DiscordPermissionName =
					action === 'member-kick' ? 'KickMembers' : action === 'member-ban' ? 'BanMembers' : 'ModerateMembers';
				const denied = missingPermission(guild, permission);
				if (denied) return denied;
				const member = await needMember();
				if (!('id' in member)) return member;
				const blocked = hierarchyGuard(guild, member);
				if (blocked) return blocked;
				if (action === 'member-kick') {
					if (member.kick == null) return missingMethod('キック');
					await member.kick(reason);
				} else if (action === 'member-ban') {
					if (member.ban == null) return missingMethod('BAN');
					const days = payloadNumber(payload, 'deleteMessageDays') ?? 0;
					await member.ban({reason, deleteMessageSeconds: Math.max(0, Math.min(7, days)) * 86400});
				} else {
					const minutes = payloadNumber(payload, 'minutes');
					if (minutes == null || minutes < 0 || minutes > 28 * 24 * 60) {
						return {ok: false, error: 'タイムアウトは0（解除）〜40320分（28日）で指定してください。'};
					}
					if (member.timeout == null) return missingMethod('タイムアウト');
					await member.timeout(minutes === 0 ? null : minutes * 60000, reason);
				}
				invalidateMembers(guildId);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {memberId: member.id}};
			}
			case 'role-add':
			case 'role-remove': {
				const denied = missingPermission(guild, 'ManageRoles');
				if (denied) return denied;
				const member = await needMember();
				if (!('id' in member)) return member;
				const blocked = hierarchyGuard(guild, member);
				if (blocked) return blocked;
				const roleId = payloadId(payload, 'roleId');
				const role =
					roleId != null ? [...guild.roles.cache.values()].find((entry) => entry.id === roleId) : null;
				if (role == null) return {ok: false, error: 'ロールを選択してください。'};
				if (role.id === guild.id) {
					return {ok: false, error: '@everyone ロールは付与／剥奪できません。'};
				}
				if (role.position >= (guild.members.me?.roles?.highest?.position ?? 0)) {
					return {
						ok: false,
						error: 'そのロールはBotの最上位ロール以上です。Discord側でBotのロールを上げてください。',
					};
				}
				if (action === 'role-add') {
					if (member.roles?.add == null) return missingMethod('ロール付与');
					await member.roles.add(role.id, reason);
				} else {
					if (member.roles?.remove == null) return missingMethod('ロール剥奪');
					await member.roles.remove(role.id, reason);
				}
				invalidateMembers(guildId);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {memberId: member.id, roleId: role.id}};
			}
			case 'channel-create': {
				const denied = missingPermission(guild, 'ManageChannels');
				if (denied) return denied;
				const name = payloadText(payload, 'name', 100);
				if (name == null) return {ok: false, error: 'チャンネル名を入力してください（100文字まで）。'};
				const kind = payload.kind === 'voice' ? 2 : 0;
				const created = await guild.channels.create({
					name,
					type: kind,
					topic: kind === 0 ? (payloadText(payload, 'topic', 1024) ?? undefined) : undefined,
					reason,
				});
				discordCache.invalidate(`channels:${guildId}`);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {channelId: created.id, name: created.name ?? name}};
			}
			case 'channel-edit': {
				const target = needChannel();
				if (!('id' in target)) return target;
				const denied = missingPermission(guild, 'ManageChannels', target);
				if (denied) return denied;
				// Validate everything before mutating, so a bad slowmode
				// value cannot leave a half-applied rename behind.
				const slowmode = payloadNumber(payload, 'slowmodeSeconds');
				if (slowmode != null && (slowmode < 0 || slowmode > 21600)) {
					return {ok: false, error: '低速モードは0〜21600秒で指定してください。'};
				}
				const name = payloadText(payload, 'name', 100);
				const topic = typeof payload.topic === 'string' ? payload.topic.slice(0, 1024) : null;
				if (topic != null && target.type !== 0 && target.type !== 5) {
					return {ok: false, error: 'このチャンネル種別にはトピックを設定できません。'};
				}
				const applyTopic = topic != null;
				if (name == null && !applyTopic && slowmode == null) {
					return {ok: false, error: '変更する項目（名前・トピック・低速モード）を指定してください。'};
				}
				// Verify every needed method exists before mutating,
				// so a dead action cannot half-apply then report ok.
				if (name != null && target.setName == null) return missingMethod('チャンネル名変更');
				if (applyTopic && target.setTopic == null) return missingMethod('トピック変更');
				if (slowmode != null && target.setRateLimitPerUser == null) return missingMethod('低速モード変更');
				if (name != null) await target.setName!(name, reason);
				if (applyTopic) await target.setTopic!(topic, reason);
				if (slowmode != null) {
					await target.setRateLimitPerUser!(Math.floor(slowmode), reason);
				}
				discordCache.invalidate(`channels:${guildId}`);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {channelId: target.id}};
			}
			case 'channel-delete': {
				const target = needChannel();
				if (!('id' in target)) return target;
				const denied = missingPermission(guild, 'ManageChannels', target);
				if (denied) return denied;
				if (target.delete == null) return missingMethod('チャンネル削除');
				await target.delete(reason);
				discordCache.invalidate(`channels:${guildId}`);
				discordCache.invalidate(`overview:${guildId}:`);
				discordCache.invalidate(`messages:${target.id}:`);
				return {ok: true, data: {channelId: target.id}};
			}
			case 'invite-create': {
				const target = needChannel();
				if (!('id' in target) || target.createInvite == null) {
					return {ok: false, error: '招待を作れるチャンネルを選択してください。'};
				}
				const denied = missingPermission(guild, 'CreateInstantInvite', target);
				if (denied) return denied;
				const hours = payloadNumber(payload, 'maxAgeHours') ?? 24;
				const maxUses = payloadNumber(payload, 'maxUses') ?? 0;
				const invite = await target.createInvite({
					maxAge: Math.floor(Math.max(0, Math.min(168, hours)) * 3600),
					maxUses: Math.max(0, Math.min(100, Math.floor(maxUses))),
					unique: true,
					reason,
				});
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {code: invite.code, url: invite.url ?? `https://discord.gg/${invite.code}`}};
			}
			case 'webhook-create': {
				if (channel != null && channel.type !== 0 && channel.type !== 5) {
					return {ok: false, error: 'ウェブフックはテキスト／アナウンスチャンネルに作成してください。'};
				}
				const target = needChannel();
				if (!('id' in target) || target.createWebhook == null) {
					return {ok: false, error: 'ウェブフックを作れるテキストチャンネルを選択してください。'};
				}
				const denied = missingPermission(guild, 'ManageWebhooks', target);
				if (denied) return denied;
				const name = payloadText(payload, 'name', 80) ?? 'Fluxer';
				const hook = await target.createWebhook({name, reason});
				// URL is a secret: returned once for display, never stored/logged.
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {webhookId: hook.id, url: hook.url ?? null}};
			}
			case 'webhook-delete': {
				const denied = missingPermission(guild, 'ManageWebhooks');
				if (denied) return denied;
				const webhookId = payloadId(payload, 'webhookId');
				if (webhookId == null || guild.fetchWebhooks == null) {
					return {ok: false, error: '削除するウェブフックを選択してください。'};
				}
				const hooks = await guild.fetchWebhooks();
				const hook = [...hooks.values()].find((entry) => entry.id === webhookId);
				if (hook == null) return {ok: false, error: 'ウェブフックが見つかりません。'};
				if (hook.delete == null) return missingMethod('ウェブフック削除');
				await hook.delete(reason);
				discordCache.invalidate(`overview:${guildId}:`);
				return {ok: true, data: {webhookId}};
			}
			case 'member-move':
			case 'member-disconnect':
			case 'member-server-mute': {
				const permission: DiscordPermissionName =
					action === 'member-server-mute' ? 'MuteMembers' : 'MoveMembers';
				const denied = missingPermission(guild, permission);
				if (denied) return denied;
				const member = await needMember();
				if (!('id' in member)) return member;
				if (member.voice?.channelId == null) {
					return {ok: false, error: '対象メンバーはボイスチャンネルに参加していません。'};
				}
				if (action === 'member-move') {
					const destination = payloadId(payload, 'destinationChannelId');
					if (destination == null) return {ok: false, error: '移動先ボイスチャンネルを選択してください。'};
					const destinationChannel = await resolveChannel(active, destination).catch(() => null);
					if (
						destinationChannel == null ||
						discordChannelGuildMismatch(destinationChannel.guildId, guildId) ||
						(destinationChannel.type !== 2 && destinationChannel.type !== 13)
					) {
						return {ok: false, error: '移動先はこのサーバーのボイスチャンネルを選択してください。'};
					}
					if (member.voice.setChannel == null) return missingMethod('メンバー移動');
					await member.voice.setChannel(destination, reason);
				} else if (action === 'member-disconnect') {
					if (member.voice.disconnect == null) return missingMethod('メンバー切断');
					await member.voice.disconnect(reason);
				} else {
					if (member.voice.setMute == null) return missingMethod('サーバーミュート');
					await member.voice.setMute(payload.muted === true, reason);
				}
				invalidateMembers(guildId);
				return {ok: true, data: {memberId: member.id}};
			}
			case 'dm-send': {
				// 1:1 only: direct Bot DM to a user sharing this server.
				// No dedicated/temporary server or channel is created.
				const member = await needMember();
				if (!('id' in member)) return member;
				if (typeof payload.content === 'string' && payload.content.length > MAX_MESSAGE_LENGTH) {
					return {ok: false, error: `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`};
				}
				const content = payloadText(payload, 'content', MAX_MESSAGE_LENGTH);
				if (content == null) return {ok: false, error: 'DM本文を入力してください（2000文字まで）。'};
				const now = Date.now();
				if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
					return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
				}
				if (client !== active) {
					return {ok: false, error: 'Discord接続が終了したためDM送信を取り消しました。ログイン後に再送してください。'};
				}
				lastMessageAt = Date.now();
				try {
					const sendDm: ((content: string) => Promise<{id: string}>) | undefined = member.send;
					const dmChannel = sendDm ? null : await member.user?.createDM?.();
					const sent = sendDm ? await sendDm(content) : await dmChannel?.send?.(content);
					if (sent == null) throw new Error('DMチャンネルを開けませんでした。');
					if (client !== active) {
						return {
							ok: false,
							error: 'Discord接続が終了したためDM送信結果を確認できません。ログイン後に履歴を確認してから再送してください。',
						};
					}
					discordCache.invalidate('messages:dm:');
					return {ok: true, data: {messageId: sent.id, userId: member.id}};
				} catch (error) {
					return {
						ok: false,
						error:
							'DMを送れませんでした。相手がサーバーメンバーからのDMを閉じている可能性があります。' +
							(error instanceof Error ? `（${error.message}）` : ''),
					};
				}
			}
			default:
				return {ok: false, error: '未対応のBotアクションです。'};
		}
	} catch (error) {
		return fail(error);
	}
}

/** Full disconnect: leave voice and log out. Fluxer call is untouched. */
export function disconnectDiscordBot(): void {
	sessionGeneration += 1;
	memberIntentEnabled = false;
	messageContentIntentEnabled = false;
	loginInFlight = null;
	recentNotifications.length = 0;
	lastError = null;
	voiceError = null;
	botSelfMute = false;
	botSelfDeaf = false;
	botServerMute = false;
	botServerDeaf = false;
	botCanSpeak = true;
	// History: queued loads are dropped without issuing REST,
	// waiters get an explicit cancelled failure (never a silent
	// empty), and a running fetch becomes a capped zombie whose
	// late result is discarded instead of repopulating anything.
	discordHistoryGate.abandonAll();
	discordCache.invalidate();
	memberRosterCache.invalidate();
	leaveDiscordVoice();
	const active = client;
	client = null;
	if (active != null) void active.destroy().catch(() => null);
}
