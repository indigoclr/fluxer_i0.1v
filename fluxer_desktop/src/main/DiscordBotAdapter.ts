// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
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
				safeTimerUnref(timer);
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
				safeTimerUnref(timer);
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
	retryAfterGlobal: (data) => data.retryAfterGlobal === true,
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
/** Prefetch discards/failures are counted, never silent: the cap
 * drop at login (>64 guilds: the tail was simply never warmed,
 * with no trace), an empty guild id, a session clear below, and
 * a warming load that resolved {ok:false} or rejected all used
 * to vanish. Duplicate queueing is not a discard (the queued
 * entry still runs). Counters surface in DiscordBotState. */
let prefetchDiscardedCount = 0;
let prefetchFailureCount = 0;
export function prefetchDiscordGuild(guildId:string):void{
  if (!guildId) { prefetchDiscardedCount += 1; return; }
  if (prefetchQueued.has(guildId)) return;
  // Bounded: prefetch is best-effort warming, never a backlog
  // that grows with every guild ever mentioned. Opening the
  // guild still loads its channels on demand.
  if (prefetchQueued.size >= PREFETCH_QUEUE_CAP) { prefetchDiscardedCount += 1; return; }
  prefetchQueued.add(guildId);
  const run = (): void => {
    prefetchTimer = null;
    const next = prefetchQueued.values().next().value as string | undefined;
    if (next == null) return;
    prefetchQueued.delete(next);
    void listDiscordChannels(next).then(
      (result) => { if (!result.ok) prefetchFailureCount += 1; },
      () => { prefetchFailureCount += 1; },
    );
    if (prefetchQueued.size > 0) prefetchTimer = setTimeout(run, 250);
  };
  if (prefetchTimer == null) prefetchTimer = setTimeout(run, 0);
}
/** Drop queued warming on session change (disconnect / new
 * login): the queue used to survive into the next session and
 * warm the previous Bot's guilds there (failure-cached under
 * the new session). Cleared entries count as discards. */
function clearDiscordPrefetchQueue(): void {
  prefetchDiscardedCount += prefetchQueued.size;
  prefetchQueued.clear();
  if (prefetchTimer != null) clearTimeout(prefetchTimer);
  prefetchTimer = null;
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
	/** Discord 429 wait the caller must honour before the next
	 * fetch/send (renderer quiet backoff floor). */
	readonly retryAfterMs?: number;
	/** The 429 was a Discord GLOBAL rate limit: the wait binds
	 * every route/channel, not just the one that hit it. */
	readonly retryAfterGlobal?: boolean;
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
	/** User send intent, separate from actual sending:
	 * terminal failure keeps intent and auto-retries;
	 * explicit stop/leave/disconnect clears it. */
	readonly sendingIntent?: boolean;
	readonly sendRetryAttempts?: number;
	readonly sendRetryReason?: string | null;
	/** Capped-backoff not-before for the next send retry
	 * (epoch ms), null when no retry is waiting. Immediate
	 * resume / reconnect / intent re-assertion never move
	 * this earlier; only serving it (or proven egress)
	 * clears it. */
	readonly sendRetryNotBeforeMs?: number | null;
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
	/** DM recipient-resolution proof counters (cumulative for the
	 * process): every resolution entry (dm-send recipient hops and
	 * DM channel resolution for history/actions) counts an attempt;
	 * a terminal named failure counts a failure with its stopped
	 * hop + Discord REST code, so a swallowed member/user/createDM
	 * failure is visible as a counter gap, never silent. Probe
	 * failures that another guild/cache still resolved count
	 * separately instead of being dropped. Failures also count
	 * per Discord REST code (key = code, 'none' = no REST code,
 * 'other' = overflow past the distinct-code cap,
	 * e.g. recipient mismatch): last-failure alone would lose an
	 * earlier 50007 once a 50278 lands. Each by-code map sums to
	 * its total. A resolved channel counts as success only after
	 * its recipient is proven to be the requested user. */
	readonly dmResolveAttempts: number;
	readonly dmResolveSuccesses: number;
	readonly dmResolveFailures: number;
	readonly dmResolveFailuresByCode: Readonly<Record<string, number>>;
	readonly dmResolveProbeFailures: number;
	readonly dmResolveProbeFailuresByCode: Readonly<Record<string, number>>;
	readonly dmResolveLastFailureStage: string | null;
	readonly dmResolveLastFailureCode: number | null;
	/** History sub-field degradation counters (cumulative): a
	 * message whose reactions/attachments/embeds/stickers/thread/
	 * reply/author/createdAt could not be read whole still shows,
	 * but the dropped part is counted per field and named in the
	 * history warning + the message's degradedFields, never
	 * silently indistinguishable from genuinely empty. */
	readonly historyDegradedMessages: number;
	readonly historyDegradedFieldsByField: Readonly<Record<string, number>>;
	readonly historyGlobalRateLimitEvents: number;
	/** Remaining Discord GLOBAL 429 wait (ms, 0 = none). The wait
	 * binds every route, so send paths (channel send, DM send,
	 * message edit) refuse to issue REST inside it instead of
	 * only history honouring it. */
	readonly globalRateLimitRemainingMs: number;
	/** Send attempts refused before any REST because a global
	 * 429 wait was active (cumulative). Proof the wait reached
	 * the send paths, not just the history gate. */
	readonly globalRateLimitBlockedSends: number;
	/** Channel-list prefetch (login/hover/notification warming):
	 * currently queued, cumulative discards (queue cap, empty
	 * id, session clear) and cumulative warming failures
	 * ({ok:false} or rejection). Best-effort warming must not
	 * discard silently. */
	readonly prefetchQueuedCount: number;
	readonly prefetchDiscardedCount: number;
	readonly prefetchFailureCount: number;
	/** History gate retained failure rows (backoff + 429
	 * not-before) and their cap evictions; an evicted active
	 * 429 wait collapses into the gate-wide not-before
	 * (historyRateLimitRowsCollapsed) instead of being dropped
	 * and issued inside retry_after. Collapses are not Discord
	 * GLOBAL 429 events (historyGlobalRateLimitEvents). */
	readonly historyFailureRowsRetained: number;
	readonly historyFailureRowsEvicted: number;
	readonly historyRateLimitRowsCollapsed: number;
	/** SWR stale-hit background refreshes that rejected (both
	 * caches): stale copy answered, failure counted. */
	readonly swrBackgroundRefreshFailures: number;
	readonly lastSpeakerId: string | null;
	/** Numeric voice diagnostics (2026-12-15): distinguish silent
	 * master (sent bytes grow, peak -120) from Discord-side block
	 * (peak present, player playing, still inaudible), and no
	 * receive packets (self/server deaf) from decode/playback loss. */
	readonly sentFrames: number;
	readonly sendPeakDb: number;
	readonly droppedSendBytes: number;
	/** Queued send-backlog bytes discarded because they
	 * contained direct-share audio whose separation proof was
	 * lost (pipe residual must not play out after the flip). */
	readonly shareBacklogDroppedBytes: number;
	readonly receivedPackets: number;
	readonly decodedPackets: number;
	readonly decodeErrors: number;
	/** WAN receive diagnostics (2026-12-15): RTP packets declared
	 * lost by the reorder buffer, packets that arrived out of
	 * order, late/duplicate packets dropped, and tick PLC frames
	 * concealed by the pacing tick (the single PLC layer; decode
	 * inserts no Opus PLC). Same-host/LAN receive shows ~0 here;
	 * remote receive choppiness must show up in these numbers
	 * instead of being invisible. */
	readonly receivedLostPackets: number;
	readonly receivedReorderedPackets: number;
	readonly receivedLatePackets: number;
	readonly receivedPlcFrames: number;
	/** Receive stream lifecycle: per-user stream errors, clean
	 * ends, and resubscribe attempts actually fired (a stale
	 * generation-bound timer that drops itself counts nothing). */
	readonly receiveStreamErrors: number;
	readonly receiveStreamEnds: number;
	readonly receiveStreamResubscribes: number;
	/** Per-speaker queue cap drop-oldest, in interleaved samples. */
	readonly receiveQueueDroppedSamples: number;
	/** Renderer pending-chunk drops (20 ms frames) while the
	 * playback player was starting/stopped, reported over IPC. */
	readonly receivePendingDroppedFrames: number;
	/** Renderer worklet underrun sample-frames and prebuffer
	 * re-primes for Discord receive, reported over IPC. */
	readonly receiveWorkletUnderrunFrames: number;
	readonly receiveWorkletReprimes: number;
	/** Renderer worklet ring discards for Discord receive,
	 * reported over IPC: capacity-overflow frames, gradual
	 * standing-trim frames, sanitized non-finite samples.
	 * These used to stop at the renderer, so a ring eating
	 * timeline was invisible in main's receive state. */
	readonly receiveWorkletOverflowFrames: number;
	readonly receiveWorkletTrimmedFrames: number;
	readonly receiveWorkletNonFiniteSamples: number;
	/** Silence keepalive frames emitted while receiving so the
	 * renderer ring stays primed between utterances. Never
	 * counted as sink/proof frames. */
	readonly receiveSilenceKeepaliveFrames: number;
	readonly receivePeakDb: number;
	/** Arrival hop counters (packet -> subscribe -> decode ->
	 * mix -> playback): UDP RTP packets seen by the reorder
	 * wrapper, packets released to the library receiver,
	 * speaking-start events, per-user subscriptions created,
	 * and reorder resyncs after an utterance gap. The first
	 * hop whose counter stays 0 while its predecessor grows
	 * names the break (e.g. UDP grows, stream data 0 =
	 * decrypt/DAVE or no subscription; speaking grows,
	 * subscriptions 0 = receiving gate closed). */
	readonly receiveUdpPackets: number;
	readonly receiveUdpReleasedPackets: number;
	readonly receiveSpeakingStarts: number;
	readonly receiveSubscriptions: number;
	readonly receiveReorderResyncs: number;
	/** Buffered reorder packets dropped by SSRC-cap eviction
	 * or teardown, and library-handler exceptions during
	 * release delivery (D1/D2: named, never silent; a deliver
	 * exception never re-pushes the current packet). */
	readonly receiveReorderDroppedPackets: number;
	readonly receiveDeliverErrors: number;
	/** B1: per-user subscribe() throws (counted, named, retried
	 * with backoff) and retry timers actually scheduled. A
	 * subscribe failure used to vanish into an empty catch with
	 * no counter and no retry until the next speaking-start
	 * edge, which a continuously speaking user never refires. */
	readonly receiveSubscribeFailures: number;
	readonly receiveSubscribeRetriesScheduled: number;
	/** B2: reorder epoch boundaries cleared on voice
	 * disconnect/reconnect. Buffered pre-disconnect packets and
	 * the old expected sequence must not drop or decrypt-fail
	 * the first packets of the new epoch. */
	readonly receiveReorderReconnectClears: number;
	/** B4: concealment frames inserted into a speaker queue at
	 * the exact declared-loss position (lost minus PLC/silence
	 * the tick already emitted for that gap), and declared-lost
	 * frames that could not be concealed (unknown SSRC->user,
	 * not receiving, deafened). Inserted + skipped + credited
	 * (receiveLossConcealmentCreditedFrames) + FEC-recovered/
	 * skipped + pending-FEC/held-loss levels accounts for
	 * every declared-lost frame, carryover included (see the
	 * closure doc below). */
	readonly receiveLossConcealmentFrames: number;
	readonly receiveLossConcealmentSkippedFrames: number;
	/** B6: stall schedule slots forgiven past the retained-debt
	 * bound, extra catchup frames emitted past the first per
	 * tick, and reorder flushes deferred one loop turn after a
	 * stall so socket-queued packets land before loss is
	 * declared. Forgiven is the only stall timeline discard,
	 * and it is counted, never silent. */
	readonly receiveStallForgivenFrames: number;
	readonly receiveCatchupExtraFrames: number;
	readonly receiveReorderStallFlushDeferred: number;
	/** Distinct RTP SSRCs seen by reorder wrapper; growth
	 * with speakingStarts=0 names SSRC->user mapping absence. */
	readonly receiveUdpSsrcs: number;
	/** Phase-zero hop counters: released packets the library
	 * then dropped because the SSRC has no user mapping, the
	 * user had no subscription at release, or decrypt/DAVE
	 * yielded no stream data (DAVE failure null-drops in
	 * @discordjs/voice 0.19, it does not destroy the stream).
	 * Released alone never proved any of these hops. Also:
	 * mixed frames consumed then dropped at a missing/failing
	 * sink, DAVE transitions (reorder state is kept across
	 * them), stream/speaker cap evictions, and reorder /
	 * speaking-handler install failures. All episode-scoped:
	 * reset on join and on every receiving enable, so the
	 * arrival stage never inherits a previous episode. */
	readonly receiveUnknownSsrcPackets: number;
	/** Unknown-SSRC recovery: packets held briefly while the
	 * SSRC->user mapping races the first RTP packets, packets
	 * recovered (mapping arrived, held packets delivered in
	 * order after a proactive subscribe), and packets whose
	 * hold expired unmapped (also in receiveUnknownSsrcPackets).
	 * Held + receiveEpisodeCarryoverHeldPackets = recovered +
	 * expired + receiveHeldPackets (current level; the
	 * carryover term is packets already held when the
	 * episode reset; see the closure counters below). Held counts every packet taken into
	 * the hold path, including SSRC-cap refusals counted
	 * expired at once. */
	readonly receiveUnknownSsrcHeldPackets: number;
	readonly receiveUnknownSsrcRecoveredPackets: number;
	readonly receiveUnknownSsrcExpiredPackets: number;
	/** Opus in-band FEC for the last frame of a declared-loss
	 * gap, used only when the decoder exposes a FEC decode
	 * (opusscript 0.1.1 does not: decode(buffer) has no
	 * decode_fec argument, so gaps count unavailable and PLC
	 * concealment stands). Recovered = FEC PCM queued at the
	 * exact gap position; plc = deferred frame fell back to
	 * PLC (carrier never produced data / FEC failed);
	 * failed = FEC decode threw or returned empty; skipped =
	 * deferred frame dropped at teardown without concealment. */
	readonly receiveFecRecoveredFrames: number;
	readonly receiveFecUnavailableFrames: number;
	readonly receiveFecPlcFrames: number;
	readonly receiveFecFailedFrames: number;
	readonly receiveFecSkippedFrames: number;
	readonly receiveUnsubscribedPackets: number;
	readonly receiveDecryptDroppedPackets: number;
	readonly receiveSinkDroppedFrames: number;
	readonly receiveDaveTransitions: number;
	/** DAVE decrypt hop, counted inside the patched
	 * DAVESession.decrypt (see installDaveDecryptFix): real
	 * davey decrypt failures, packets dropped because the MLS
	 * session was not ready yet (the library returned the
	 * still-encrypted packet as if it were Opus), plain-Opus
	 * packets davey rejected as UnencryptedWhenPassthroughDisabled
	 * and passed through, and invalid-transition recoveries
	 * actually started (transition 0 included). */
	readonly receiveDaveDecryptFailures: number;
	readonly receiveDaveNotReadyPackets: number;
	readonly receiveDaveUnencryptedPackets: number;
	readonly receiveDaveRecoveries: number;
	/** Whether the DAVE decrypt fix is installed on the loaded
	 * library (false = shape mismatch, library behaviour). */
	readonly receiveDaveDecryptFixInstalled: boolean;
	readonly receiveStreamEvictions: number;
	readonly receiveSpeakerEvictions: number;
	readonly receiveReorderInstallFailures: number;
	readonly receiveSpeakingHandlerMissing: number;
	/** B-1 private-API contract: @discordjs/voice version actually
	 * loaded, the named terminal receive failure when the pinned
	 * version or the receiver shape (onUdpMessage / ssrcMap.get /
	 * subscribe / speaking.on) does not match (receiving is blocked
	 * with this text, never silently degraded), cumulative contract
	 * failures, and ready-state counter-path failures
	 * (networking packetsPlayed; named in voiceError, send proof
	 * unproven, receive itself not killed for a send counter). */
	readonly receiveVoiceLibVersion: string | null;
	readonly receiveContractFailure: string | null;
	readonly receiveContractFailures: number;
	readonly receiveContractCounterFailures: number;
	/** B-2 RTP timestamp (48 kHz): DTX/silence gap frames classified
	 * from a sequence-contiguous timestamp jump (never concealed as
	 * loss), and declared-lost 20 ms frames sized from the timestamp
	 * gap (variable Opus frame duration), distinct from lost packets. */
	readonly receiveDtxGapFrames: number;
	readonly receiveDeclaredLostFrames: number;
	/** .88 crackle evidence split. Decoded packet DURATION was
	 * unrecorded, so 1675 packets could not be told from 20 ms
	 * speech; timeline arithmetic (10830 emitted frames,
	 * declaredLost 414 = 138 lost packets x 3) is CONSISTENT
	 * WITH 60 ms packets playing through a buffer sized for
	 * 20 ms, but that arithmetic is indirect inference, not
	 * proof: no packet length was observed. The 60 ms claim
	 * stands only when these counters observe it in a later
	 * copy — exact decoded-length buckets (a 10 ms packet is
	 * under-20, never rounded into the 20 ms bucket), the
	 * per-speaker ROUNDED maximum decoded length aggregated
	 * over current speakers (sizing evidence only: a 50 ms
	 * packet rounds to 3 frames, so rounded-3 is NOT direct
	 * 60 ms evidence — the exact buckets / exact-60 speaker
	 * count below are), and the RTP timestamp-step
	 * length learned per SSRC (unlearned = the 20 ms default,
	 * counted separately, never read as measured 20 ms).
	 * Tick-vs-inserted PLC, underrun EPISODES (a pause tail
	 * is one episode, not 6 losses), the longest starved
	 * run, retention silence, onset silence and decoded-
	 * decoded-packet queue gaps ride beside them. Those gaps
	 * alone do NOT decide sender DTX chopping vs our
	 * starvation: they are post-decode queue times aggregated
	 * over speakers, and a pause, DTX, loss, reorder wait or
	 * local stall all widen them. The excess counters below
	 * only normalize out the preceding packet's duration;
	 * cause still needs the DTX/lost/PLC/underrun counters
	 * beside them in the same copy. receivePeakDb is the episode MAX; the last packet
	 * (often a silence frame, -120) is separate. */
	readonly receiveDecodedFrames20ms: number;
	readonly receivePacketsUnder20ms: number;
	readonly receivePackets20ms: number;
	readonly receivePackets40ms: number;
	readonly receivePackets60ms: number;
	readonly receivePacketsOver60ms: number;
	readonly receivePacketsOtherDuration: number;
	/** Current speakers by ROUNDED maximum decoded packet
	 * length THIS EPISODE, in 20 ms frames (monotonic per
	 * timeline within the episode, capped at 6; 0 = timeline
	 * exists but nothing decoded yet this episode, e.g.
	 * concealment-only or a timeline carried over the reset).
	 * The sizing maximum behind onset/servo is retained
	 * across the reset (behaviour), but this evidence count
	 * restarts with the episode counters it is read beside.
	 * Rounded-3 includes 50-69 ms packets and must never be
	 * read as observed 60 ms; use
	 * receiveSpeakersExact60msObserved / receivePackets60ms
	 * for the exact-length evidence. */
	readonly receiveSpeakersRoundedMax0Frames: number;
	readonly receiveSpeakersRoundedMax1Frame: number;
	readonly receiveSpeakersRoundedMax2Frames: number;
	readonly receiveSpeakersRoundedMax3Frames: number;
	readonly receiveSpeakersRoundedMaxOtherFrames: number;
	/** Current speakers observed decoding at least one packet
	 * of EXACTLY 2880 samples/channel (60 ms) THIS EPISODE. */
	readonly receiveSpeakersExact60msObserved: number;
	/** Current SSRCs by RTP timestamp-step length actually
	 * learned from contiguous packets THIS EPISODE; unlearned
	 * SSRCs still carry the 20 ms default (or a length learned
	 * before the reset, retained for loss sizing) and prove
	 * nothing this episode. */
	readonly receiveRtpUnlearnedSpeakers: number;
	readonly receiveRtpLearned20msSpeakers: number;
	readonly receiveRtpLearned40msSpeakers: number;
	readonly receiveRtpLearned60msSpeakers: number;
	readonly receiveRtpLearnedOtherSpeakers: number;
	/** Longest consecutive starved ticks on one started
	 * speaker timeline THIS EPISODE (sustained underrun vs
	 * one tick PLC; a run already starving at the reset
	 * counts only its post-reset ticks). */
	readonly receiveMaxMissingTicks: number;
	readonly receiveTickPlcFrames: number;
	/** Tick concealment is silence-fade, not waveform PLC
	 * (.94: DTX gaps repeated the last frame and crackled;
	 * PLC proper runs only for seq-declared loss). */
	readonly receiveTickSilenceFadeFrames?: number;
	/** Upstream-vs-wedge separation (.94d: sink/plc frozen
	 * 216 s while keepalive advanced): last RTP arrival,
	 * last tick, live subscription/speaker/speaking counts
	 * and the named classification. */
	readonly lastReceiveRtpAtMs?: number | null;
	readonly lastReceiveTickAtMs?: number | null;
	readonly receiveTickFrames?: number;
	readonly receiveSubscriptionsActive?: number;
	readonly receiveSpeakersActive?: number;
	readonly receiveSpeakingUsers?: number;
	readonly receiveStallClassification?: string;
	/** Last PLC step before silence tail, declared-loss PLC,
	 * and tick frames deferred by the catchup cap. Heading
	 * receivedPlcFrames = tick + declared-loss. */
	readonly receiveTickPlcTailFrames?: number;
	readonly receiveDeclaredLossPlcFrames?: number;
	readonly receiveTickDeferredFrames?: number;
	readonly receiveUnderrunEpisodes: number;
	readonly receiveSpeakerSilenceFrames: number;
	readonly receiveSpeakerTailDrops: number;
	readonly receiveOnsetSilenceFrames: number;
	/** Post-decode queue gaps per speaker (monotonic clock,
	 * aggregated over speakers; first packet per timeline has
	 * no gap). Raw gap includes the preceding packet's own
	 * duration, so a steady 60 ms sender gaps ~60 ms. Excess
	 * = gap minus preceding packet duration: the part not
	 * explained by packet cadence. Neither names a cause. */
	readonly receiveArrivalGapsOver100Ms: number;
	readonly receiveArrivalGapsOver300Ms: number;
	readonly receiveArrivalGapExcessOver100Ms: number;
	readonly receiveArrivalGapExcessOver300Ms: number;
	readonly receiveArrivalGapExcessMaxMs: number;
	readonly receiveArrivalGapExcessOver20Ms?: number;
	readonly receiveArrivalGapExcessOver50Ms?: number;
	readonly receiveArrivalExcessStreak?: number;
	readonly receiveArrivalExcessStreakMax?: number;
	/** Stage/cause counters (.91: 60 ms packets, queue gaps
	 * >100 ms in 73% of packets, lost 0, yet tick PLC 5327
	 * against 7586 decoded frames; RTP timestamps themselves
	 * jumped 6375 DTX frames, so the missing timeline was
	 * absent at the sender/SFU, not lost here — but the queue
	 * stamp alone could not prove which stage). UDP gaps are
	 * stamped in onUdpMessage before reorder/decrypt/decode;
	 * UDP-to-queue buckets measure the synchronous
	 * reorder+decrypt+decode path; tick PLC is classified
	 * RETROSPECTIVELY by the next RTP release (DTX timestamp
	 * jump / declared loss / contiguous = merely late), so a
	 * future log names the starvation cause uniquely instead
	 * of by arithmetic. Counters only: no buffer/PLC tuning
	 * rides on them (06 ruling 2026-12-18, upstream absence
	 * must be identified before any receive adjustment). */
	readonly receiveUdpGapsMeasured?: number;
	readonly receiveUdpGapsOver100Ms?: number;
	readonly receiveUdpGapsOver300Ms?: number;
	readonly receiveUdpToQueueMeasured?: number;
	readonly receiveUdpToQueueOver20Count?: number;
	readonly receiveUdpToQueueOver50Count?: number;
	readonly receiveDtxGapEvents?: number;
	readonly receiveTickPlcRetroDtxFrames?: number;
	readonly receiveTickPlcRetroLossFrames?: number;
	readonly receiveTickPlcRetroContiguousFrames?: number;
	readonly receiveTickPlcRetroUnresolvedFrames?: number;
	readonly receiveQueueEmptyAtArrivalPackets?: number;
	readonly receiveTickCatchupTicks?: number;
	/** Sender-identity counters (06 .91: 60 ms packets with
	 * ~43% of the timeline absent upstream — is 60 ms a sender
	 * frame length or 3x20 ms bundling, and where does the
	 * timeline vanish?). Seq increments and contiguous-seq RTP
	 * timestamp steps at the UDP socket, datagram size buckets,
	 * and the decrypted Opus TOC (code, frames per packet,
	 * per-frame duration: code 3 + 3 frames + 20 ms = bundled,
	 * code 0 + 60 ms = native 60 ms SILK frame). Stage totals
	 * UDP Opus -> released -> data -> decoded -> queued beside
	 * the existing DAVE/decrypt-drop counters cut socket-before
	 * from decrypt-stage absence. Counts and anonymous totals
	 * only; no SSRC/user identity. */
	readonly receiveUdpOpusPackets?: number;
	readonly receiveQueuedPackets?: number;
	readonly receiveSeqIncrement1?: number;
	readonly receiveSeqIncrement2?: number;
	readonly receiveSeqIncrement3?: number;
	readonly receiveSeqIncrementOver3?: number;
	readonly receiveSeqNonPositive?: number;
	readonly receiveSeqMissingPackets?: number;
	readonly receiveRtpContiguousTsStep960?: number;
	readonly receiveRtpContiguousTsStep1920?: number;
	readonly receiveRtpContiguousTsStep2880?: number;
	readonly receiveRtpContiguousTsStepOver2880?: number;
	readonly receiveRtpContiguousTsStepOther?: number;
	readonly receiveUdpPacketBytesUnder200?: number;
	readonly receiveUdpPacketBytes200To500?: number;
	readonly receiveUdpPacketBytesOver500?: number;
	readonly receiveOpusCode0?: number;
	readonly receiveOpusCode1?: number;
	readonly receiveOpusCode2?: number;
	readonly receiveOpusCode3?: number;
	readonly receiveOpusFramesPerPacket1?: number;
	readonly receiveOpusFramesPerPacket2?: number;
	readonly receiveOpusFramesPerPacket3?: number;
	readonly receiveOpusFramesPerPacketOther?: number;
	readonly receiveOpusFrameDuration20Count?: number;
	readonly receiveOpusFrameDuration60Count?: number;
	readonly receiveOpusFrameDurationOtherCount?: number;
	readonly receiveOpusTocUnparsed?: number;
	readonly receiveDecodedSpeakerCount?: number;
	/** Counting-completeness closure (06 low, 2026-12-18;
	 * reset-boundary carryover 2026-12-18): the terms that
	 * make every stage equation exact within an episode
	 * instead of arithmetic-by-subtraction, INCLUDING when
	 * the reset lands with packets/frames still buffered/held in the
	 * reorder buffer, the unknown-SSRC hold, a speaker queue
	 * or a pending FEC token.Buffered/held state itself is never
	 * discarded or re-tuned by the reset (behaviour); the
	 * carryover counters below name exactly how much of it
	 * the new episode inherited, so resolution events counted
	 * in the new episode (release / late / dropped / expired /
	 * decode / queue / conceal) close against the carryover
	 * term instead of breaking the equation or being seeded
	 * into the episode's own UDP/Opus proof counters. UDP:
	 * receiveUdpPackets = receiveUdpOpusPackets +
	 * receiveUdpNonOpusPackets (RTCP is a subset of non-Opus;
	 * carryover packets were counted in the previous
	 * episode's UDP/Opus, never re-counted here);
	 * Opus + receiveEpisodeCarryoverPackets = released + late
	 * + reorderDropped + unknownSsrcExpired +
	 * receiveDeliverFailedPackets +
	 * receiveUdpBufferedPackets (reorder + unknown-hold,
	 * current level). Seq buckets + receiveSeqFirstPackets =
	 * Opus, and UDP gaps measured = Opus - first (the UDP
	 * seq/mono anchors restart at the reset, so no phantom
	 * increment/gap crosses it). Released = data +
	 * released-unknown/unsubscribed/decrypt-dropped hops +
	 * receiveNotReceivingPackets (synchronous library data).
	 * Data = receiveOpusTocPackets +
	 * receiveDataNoDecoderPackets; TOC = decoded +
	 * receiveDecodeFailedPackets, and each code/frames/
	 * duration bucket sum + unparsed = TOC. Decoded =
	 * queued - fecRecovered +
	 * receiveQueueDeafenedDroppedPackets +
	 * receiveQueueFailedPackets (a decoded packet whose
	 * queueing threw; FEC-recovered PCM queues but is not a
	 * decoded packet, so it moves neither the decoded-length
	 * buckets nor the arrival/UDP-to-queue evidence below:
	 * decoded-length bucket sum = decoded - deafenedDropped
	 * - queueFailed, arrival gaps measured counts only
	 * successfully queued decoded packets with a predecessor
	 * anchor this episode, and UDP-to-queue measured counts
	 * only successfully queued decoded packets carrying a
	 * same-episode UDP stamp). Exception paths close the
	 * same equations: a throw before a packet/frame reaches
	 * its next stage is counted in that stage's named failure
	 * term (deliverFailed / queueFailed / concealment or FEC
	 * skipped), never dropped from both sides and never
	 * counted in two terms.
	 * (a FEC token armed before the reset still closes: its
	 * recovered PCM queues and counts fecRecovered in the
	 * episode that resolves it). Tick PLC = retro
	 * DTX/loss/contiguous/unresolved +
	 * receiveTickPlcRetroPendingFrames (current level;
	 * pending classification restarts at the reset).
	 * Declared loss: receiveDeclaredLostFrames +
	 * receiveEpisodeCarryoverLossFrames =
	 * receiveLossConcealmentFrames +
	 * receiveLossConcealmentSkippedFrames +
	 * receiveLossConcealmentCreditedFrames +
	 * receiveFecRecoveredFrames + receiveFecSkippedFrames +
	 * receivePendingFecFrames + receiveHeldLossFrames
	 * (the last two are current levels: deferred FEC frames
	 * and declared-lost frames still inside the unknown-SSRC
	 * hold). receiveArrivalGapsMeasured is the denominator
	 * of the arrival-gap/excess threshold counts (the
	 * per-speaker queue anchors restart at the reset).
	 * Counters only. */
	readonly receiveUdpNonOpusPackets?: number;
	readonly receiveUdpBufferedPackets?: number;
	readonly receiveDeliverFailedPackets?: number;
	readonly receiveSeqFirstPackets?: number;
	readonly receiveTickPlcRetroPendingFrames?: number;
	readonly receiveOpusTocPackets?: number;
	readonly receiveDataNoDecoderPackets?: number;
	readonly receiveDecodeFailedPackets?: number;
	/** Decoder instances (re)built inside a stream data
	 * handler: after the drop at 50 decode throws with no
	 * successfully queued packet between them (the streak
	 * resets only on a successfully queued packet,
	 * never on decode alone) or after a failed initial
	 * construction. receiveDecoderRebuildFailures counts
	 * those constructions throwing; attempts are at most
	 * one per second per speaker while construction keeps
	 * failing, and a rebuilt instance must throw on 50
	 * further packets before it is dropped again, so
	 * rebuilds are bounded by packets and time, never a
	 * spin. Initial subscribe-time construction is neither. */
	readonly receiveDecoderRebuilds?: number;
	readonly receiveDecoderRebuildFailures?: number;
	readonly receiveQueueDeafenedDroppedPackets?: number;
	readonly receiveQueueFailedPackets?: number;
	readonly receiveNotReceivingPackets?: number;
	/** Released packets whose hop was unknown-SSRC (the
	 * receiveUnknownSsrcPackets total also includes held
	 * packets that expired unreleased, so it cannot close
	 * the released equation). */
	readonly receiveReleasedUnknownSsrcPackets?: number;
	readonly receiveArrivalGapsMeasured?: number;
	/** Reset-boundary carryover, fixed at the last
	 * resetReceiveHopCounters: packets buffered/held in
	 * reorder + unknown-SSRC hold (receiveEpisodeCarryoverPackets, of
	 * which receiveEpisodeCarryoverHeldPackets were in the
	 * hold), declared-lost frames held as hold loss + pending
	 * FEC tokens (receiveEpisodeCarryoverLossFrames), and
	 * decoded/concealment PCM samples queued in speaker queues
	 * (receiveEpisodeCarryoverQueuedSamples; its consumption
	 * counts sink frames in the new episode, gated by the
	 * playback proof's own decoded/recency legs). */
	readonly receiveEpisodeCarryoverPackets?: number;
	readonly receiveEpisodeCarryoverHeldPackets?: number;
	readonly receiveEpisodeCarryoverLossFrames?: number;
	readonly receiveEpisodeCarryoverQueuedSamples?: number;
	/** Declared-lost frames the pacing tick had already
	 * bridged (concealed credit) when concealment was
	 * planned: the credited term of the declared-loss
	 * equation above. Credit earned before a reset and
	 * applied after it counts here when applied. */
	readonly receiveLossConcealmentCreditedFrames?: number;
	/** Current levels: declared-lost frames still inside the
	 * unknown-SSRC hold, and deferred last-lost frames
	 * awaiting a FEC carrier. */
	readonly receiveHeldLossFrames?: number;
	readonly receivePendingFecFrames?: number;
	/** Current unknown-SSRC hold level in packets (including
	 * cap-overflow drops not yet counted expired): the
	 * held-equation level, and the hold share of
	 * receiveUdpBufferedPackets. */
	readonly receiveHeldPackets?: number;
	readonly receiveLastPacketPeakDb: number;
	/** B-4 adaptive jitter: current largest per-SSRC reorder window
	 * (sizing; transit samples retained across an episode reset)
	 * and p95 relative transit delay THIS EPISODE (ms; evidence,
	 * restarted at the reset like the counters it is read beside).
	 * Window starts at the
	 * 80 ms default and adapts 30..200 ms from the measured
	 * distribution once enough timestamped packets exist. */
	readonly receiveAdaptiveWindowMs: number;
	readonly receiveJitterP95Ms: number;
	/** B-3 PLC: whether empty-input decode on a throwaway
	 * decoder instance was non-throwing and returned at least
	 * one frame (the PLC capability probe; null = not
	 * probed), libopus PLC frames actually INSERTED for
	 * declared loss (credited state-only frames are generated
	 * and discarded, not counted), and waveform-fallback
	 * concealment frames when no capable decoder existed. */
	readonly receiveOpusPlcCapable: boolean | null;
	readonly receiveOpusPlcFrames: number;
	readonly receiveOpusPlcFallbackFrames: number;
	/** B-5 NACK availability, researched 2026-12-17 against
	 * primary sources: Discord's official voice docs (gateway
	 * v8) define Select Protocol as address/port/encryption-mode
	 * only — no RTCP feedback, RTX SSRC, or retransmission is
	 * negotiated for Bot voice, and the transport encryption
	 * modes are AEAD rtpsize with no SRTCP keying. The pinned
	 * @discordjs/voice 0.19.2 likewise only ever sends UDP
	 * keepalive / IP-discovery / encrypted audio and its
	 * receiver drops every non-Opus payload type, so there is
	 * no negotiated channel a Generic NACK could ride.
	 * Sending speculative unencrypted RTCP would be an
	 * unnegotiated packet, not retransmission support, so it
	 * is never sent: nackAvailable is false by construction,
	 * nackRequestsSent stays 0, inbound RTCP-shaped packets
	 * (PT 200-207) are counted instead of vanishing, and every
	 * declared-lost frame not recovered by in-band FEC is
	 * unrecoverable (declaredLost + carryoverLoss - fecRecovered) — the loss
	 * ceiling is concealment, specified at
	 * DISCORD_RECEIVE_LOSS_CEILING. */
	readonly receiveNackAvailable: boolean;
	readonly receiveNackRequestsSent: number;
	readonly receiveRtcpPackets: number;
	readonly receiveUnrecoverableLostFrames: number;
	/** B-6 per-speaker sanitize/clip diagnostics, keyed by
	 * userId, episode-scoped: post-gain pre-clip peak (dBFS,
	 * -120 = silent), underrun frames (started timeline with
	 * an empty/short queue at the tick), non-finite samples
	 * zeroed and samples hard-clipped to [-1, 1] BEFORE the
	 * mix sum. Totals are the sums over speakers. */
	readonly receiveSpeakerDiagnostics: Readonly<
		Record<
			string,
			{
				readonly peakDb: number;
				readonly underrunFrames: number;
				readonly nonFiniteSamples: number;
				readonly clippedSamples: number;
				/** Packet-length evidence for this speaker: decoded
				 * packets seen, EXACT 60 ms ones (the direct
				 * evidence), and the ROUNDED maximum decoded
				 * length in 20 ms frames (sizing only; rounded-3
				 * may be a 50 ms packet; 0 = nothing decoded yet
				 * this episode). */
				readonly decodedPackets: number;
				readonly decodedPackets60ms: number;
				readonly roundedMaxPacketFrames: number;
			}
		>
	>;
	readonly receiveSanitizedNonFiniteSamples: number;
	readonly receiveSanitizedClippedSamples: number;
	/** First broken arrival hop, or 'proven' once the renderer
	 * sink accepted frames. See evaluateDiscordReceiveArrival. */
	readonly receiveArrivalStage: DiscordReceiveArrivalStage;
	/** Per-user receive volume percent (0-200, default 100)
	 * actually applied as PCM gain before the mix. Only
	 * non-default entries are listed. */
	readonly receiveUserVolumes: Readonly<Record<string, number>>;
	/** Notification ledger hop evidence (load/save failures,
	 * catch-up scan/skip/failure, lost live deliveries): the
	 * counters existed with no consumer, so a clobbered or
	 * cap-starved ledger looked like "no unread". */
	readonly notificationLedger: Readonly<Record<string, number>>;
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
	/** Sub-fields that arrived unreadable/incomplete and were
	 * degraded (dropped/placeholder) for this message. Absent =
	 * every sub-field read whole; empty arrays then mean empty. */
	readonly degradedFields?: Array<string>;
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
	/** Voice notices only: 'join' badges live in the renderer,
	 * 'leave' clears that channel's live voice badge. */
	readonly voiceAction?: 'join' | 'leave' | null;
	/** Voice move: previous channel, whose badge must clear. */
	readonly voicePreviousChannelId?: string | null;
	readonly createdAt: string;
	/** Read/unread judgment for retained notices (mention/DM/
	 * guild): false = unread badge, true = already seen (target
	 * opened, or arrived while that target was on screen).
	 * Persisted in the notification ledger so the judgment
	 * survives logout, app restart and renderer restart —
	 * including notices that arrived while logged out and were
	 * found by the login catch-up scan. Voice notices are
	 * separate: live-only, never retained, never in the ledger
	 * (VC badge non-retention is unchanged). */
	readonly read?: boolean;
	/** Originating Discord message id (mention/DM), for
	 * catch-up dedupe against live delivery. */
	readonly messageId?: string | null;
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
	/** Newest message snowflake in the channel (gateway cache);
	 * the login catch-up scan compares it with the persisted
	 * per-channel watermark to find logged-out arrivals. */
	lastMessageId?: string | null;
	send?: (content: string) => Promise<{id: string}>;
	messages?: {
		fetch(options: {limit: number; after?: string} | string): Promise<CollectionLike<MessageLike> | MessageLike>;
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
	recipientIds?: ReadonlyArray<string> | null;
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
interface DiscordReactionLike {
	emoji?: {id?: string | null; name?: string | null; animated?: boolean};
	count?: number;
	me?: boolean;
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
	author?: {id?: string; username?: string; tag?: string; globalName?: string | null; bot?: boolean; displayAvatarURL?: () => string};
	member?: {displayName?: string; displayAvatarURL?: () => string} | null;
	delete?: () => Promise<unknown>;
	edit?: (content: string) => Promise<MessageLike | unknown>;
	pin?: (reason?: string) => Promise<unknown>;
	unpin?: (reason?: string) => Promise<unknown>;
	startThread?: (options: unknown) => Promise<{id: string; name?: string}>;
	hasThread?: boolean;
	thread?: {id: string; name?: string; messageCount?: number | null} | null;
	/** discord.js Message.reactions is a ReactionManager, NOT a
	 * Collection: it has no .values(); the Collection lives at
	 * .cache. Typing it as CollectionLike made every history
	 * conversion throw "…values is not a function" on the first
	 * message (chat and DM alike), while posting still worked. */
	reactions?: {cache?: CollectionLike<DiscordReactionLike>};
	react?: (emoji: string) => Promise<unknown>;
	reply?: (content: string) => Promise<{id: string}>;
	editedAt?: Date | null;
	mentions?: {repliedUser?: {globalName?: string | null; username?: string} | null; users?: {has?: (id: string) => boolean}};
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
		/** discord.js GuildChannelManager.fetchActiveThreads:
		 * active threads are NOT in guild.channels.cache until
		 * a gateway thread event caches them, so listing from
		 * cache alone hid every pre-existing thread. */
		fetchActiveThreads?: () => Promise<{threads: CollectionLike<ChannelLike>}>;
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
	/** @discordjs/voice SpeakingMap: an EventEmitter whose
	 * currently-speaking users live in `users` (Map userId ->
	 * speaking-since ms). It has no keys() of its own. */
	speaking: {
		on(event: string, handler: (userId: string) => void): void;
		users?: Map<string, number>;
	};
	subscribe(
		userId: string,
		options?: unknown,
	): {
		on(event: string, handler: (chunk: Buffer) => void): void;
		destroy?: () => void;
		/** Node Readable lifecycle flags: the library returns
		 * the existing subscription until its 'close' fires, so
		 * a resubscribe racing a destroy can be handed the
		 * dying stream itself. */
		destroyed?: boolean;
		closed?: boolean;
		readableEnded?: boolean;
	};
	/** Internal @discordjs/voice UDP entry point. Wrapped (when
	 * present) by the RTP reorder buffer below; the library
	 * registers `receiver.onUdpMessage` on its UDP socket when
	 * networking attaches, so wrapping synchronously right after
	 * joinVoiceChannel returns puts the buffer in front of
	 * decrypt/DAVE/decode. Absent/changed shape = pass-through. */
	onUdpMessage?: (msg: Buffer) => void;
	ssrcMap?: {get(ssrc: number): {userId?: string} | undefined};
}

/**
 * B-1: the receive path depends on @discordjs/voice internals
 * that are not a public contract: `receiver.onUdpMessage` (the
 * UDP entry point the reorder buffer wraps), `receiver.ssrcMap`
 * (SSRC -> user, without which loss concealment and proactive
 * subscribe cannot name a speaker), and the networking
 * `packetsPlayed` counter (send proof). A silent shape change
 * used to degrade to raw-arrival-order decode or unproven
 * counters with at most an install-failure count. Defence, in
 * order: the dependency is exact-pinned in package.json (no
 * caret), the loaded `version` export is checked against the
 * pin at import, the receiver shape is probed synchronously at
 * join before networking attaches, and the counter path is
 * probed at the ready edge (packetsPlayed only exists once the
 * session description lands, so probing it at join would
 * false-fail every healthy connection). Receive-critical
 * mismatch is a NAMED TERMINAL failure: receiving is blocked
 * with the failure text instead of pretending to receive
 * through an API whose behaviour is unknown.
 */
export const DISCORD_VOICE_PINNED_VERSION = '0.19.2';

export interface DiscordVoiceContractResult {
	readonly ok: boolean;
	/** Named mismatches, e.g. 'receiver.ssrcMap.get'. */
	readonly failures: ReadonlyArray<string>;
}

export function probeDiscordVoiceReceiveContract(
	receiver: VoiceReceiverLike | undefined | null,
	version: string | null | undefined,
): DiscordVoiceContractResult {
	const failures: Array<string> = [];
	if (version !== DISCORD_VOICE_PINNED_VERSION) {
		failures.push(`version:${version ?? 'unknown'}!=${DISCORD_VOICE_PINNED_VERSION}`);
	}
	if (receiver == null) {
		failures.push('receiver');
		return {ok: false, failures};
	}
	if (typeof receiver.onUdpMessage !== 'function') failures.push('receiver.onUdpMessage');
	if (typeof receiver.ssrcMap?.get !== 'function') failures.push('receiver.ssrcMap.get');
	if (typeof receiver.subscribe !== 'function') failures.push('receiver.subscribe');
	if (typeof receiver.speaking?.on !== 'function') failures.push('receiver.speaking.on');
	return {ok: failures.length === 0, failures};
}

/** Counter path probe, ready edge only (see above). `state` is
 * the connection state; packetsPlayed must be a finite number. */
export function probeDiscordVoiceCounterContract(
	state: unknown,
): DiscordVoiceContractResult {
	const networking = (state as {networking?: unknown} | null | undefined)?.networking as
		| {state?: {connectionData?: {packetsPlayed?: unknown}}}
		| undefined;
	const packets = networking?.state?.connectionData?.packetsPlayed;
	return typeof packets === 'number' && Number.isFinite(packets)
		? {ok: true, failures: []}
		: {ok: false, failures: ['networking.state.connectionData.packetsPlayed']};
}

export function discordVoiceContractFailureText(failures: ReadonlyArray<string>): string {
	return `Discord音声ライブラリ（@discordjs/voice ${DISCORD_VOICE_PINNED_VERSION}固定）の内部API契約が一致しないため受信を停止しています: ${failures.join('、')}。アプリの更新が必要です。`;
}

/**
 * Upstream DAVE receive defect in the pinned @discordjs/voice
 * 0.19.2 DAVESession.decrypt (verified in the shipped dist,
 * index.js and index.mjs, 2026-12-17; discord.js#11419 and
 * openclaw#81518 report the same real-device silence):
 *
 * 1. `if (this.lastTransitionId) recover...; else throw error`
 *    — transition 0 is the INITIAL transition (prepareTransition
 *    / processCommit / processWelcome all set lastTransitionId=0),
 *    so after 36 consecutive decrypt failures the library THROWS
 *    instead of recovering. VoiceReceiver.onUdpMessage catches
 *    that by destroying the speaker's stream, consecutiveFailures
 *    stays past tolerance, and every resubscribed stream is
 *    destroyed by its first packet: receive is silent for the
 *    rest of the session, with no recovery ever attempted. This
 *    is the "crackle, then nothing at all" real-device shape.
 * 2. A packet arriving before the MLS session is ready is
 *    returned AS-IS — still DAVE-encrypted bytes handed to the
 *    Opus decoder. opusscript 0.1.1 shares one WASM heap whose
 *    PCM views are mis-sized (HEAPU16.subarray by byte pointer),
 *    and garbage input measurably corrupts it (200 random
 *    packets, then decoder construction throws "memory access
 *    out of bounds"), which can kill decode process-wide.
 * 3. davey rejects genuinely unencrypted Opus (transition
 *    windows) with UnencryptedWhenPassthroughDisabled; the
 *    library counts it toward the failure tolerance and drops
 *    it, feeding defect 1 with healthy audio.
 *
 * The library is exact-pinned and shape-probed (B-1), so the
 * fix replaces DAVESession.prototype.decrypt with the same
 * logic corrected: transition 0 recovers, not-ready DAVE
 * packets drop counted (never reach the decoder), unencrypted
 * Opus passes through, and decrypt NEVER throws into the UDP
 * handler. Installed at library import, before any join;
 * shape mismatch leaves the library untouched and named in
 * state (receiveDaveDecryptFixInstalled=false).
 * davey MediaType.AUDIO is 0 (@snazzah/davey const enum; the
 * package is not a direct dependency, so it is not imported).
 */
// WeakSet markers, never properties on the foreign object: a
// non-extensible prototype/receiver/speaking object accepted the
// install but threw on the marker write, so the retry wrapped /
// registered a second time. WeakSet membership cannot throw.
const daveDecryptFixInstalledProtos = new WeakSet<object>();
const DAVE_SILENCE_FRAME = Buffer.from([248, 255, 254]);

interface DaveSessionLike {
	session?: {
		ready?: boolean;
		canPassthrough(userId: string): boolean;
		decrypt(userId: string, mediaType: number, packet: Buffer): Buffer;
	} | null;
	protocolVersion: number;
	lastTransitionId?: number;
	pendingTransitions: Map<number, number>;
	reinitializing: boolean;
	consecutiveFailures: number;
	failureTolerance: number;
	recoverFromInvalidTransition(transitionId: number): void;
	emit(event: string, message: string): unknown;
}

/** Named fail-closed reason when the DAVE decrypt fix is not
 * installed: upstream decrypt can hand still-encrypted bytes
 * to the Opus decoder (heap corruption) and throw on
 * transition 0, so receiving must not continue on the
 * unpatched library. Chat/login and sending are unaffected. */
export const DISCORD_DAVE_DECRYPT_FIX_MISSING_TEXT =
	'Discord受信のDAVE復号修正を音声ライブラリへ適用できないため、受信を停止しています（ライブラリ形状不一致）。ビルドを更新してください。';
export function discordDaveDecryptFixBlockReason(installed: boolean): string | null {
	return installed ? null : DISCORD_DAVE_DECRYPT_FIX_MISSING_TEXT;
}

export function installDaveDecryptFix(voiceLibLike: Record<string, unknown> | null | undefined): boolean {
	const ctor = voiceLibLike?.DAVESession as {prototype?: Record<string, unknown>} | undefined;
	const proto = ctor?.prototype as Record<string, unknown> | undefined;
	if (proto == null || typeof proto.decrypt !== 'function' || typeof proto.recoverFromInvalidTransition !== 'function') {
		receiveDaveDecryptFixInstalled = false;
		return false;
	}
	if (daveDecryptFixInstalledProtos.has(proto)) {
		receiveDaveDecryptFixInstalled = true;
		return true;
	}
	const noteDaveDecryptFailure = (self: DaveSessionLike): void => {
		receiveDaveDecryptFailures += 1;
		let recoveryWindow = false;
		try {
			recoveryWindow = !self.reinitializing && self.pendingTransitions.size === 0;
		} catch {
			recoveryWindow = false;
		}
		if (!recoveryWindow) return;
		try {
			self.consecutiveFailures += 1;
		} catch {
			return;
		}
		if (self.consecutiveFailures <= self.failureTolerance) return;
		// Transition 0 is valid (the upstream falsy check
		// threw here and silenced the session). With no
		// transition yet, reset the streak instead of
		// throwing into the UDP handler.
		if (self.lastTransitionId != null) {
			receiveDaveRecoveries += 1;
			try {
				self.recoverFromInvalidTransition(self.lastTransitionId);
			} catch {
				try { self.consecutiveFailures = 0; } catch { /* shape gone */ }
			}
		} else {
			try { self.consecutiveFailures = 0; } catch { /* shape gone */ }
		}
	};
	const decrypt = function (this: DaveSessionLike, packet: Buffer, userId: string): Buffer | null {
		let canDecrypt: boolean;
		try {
			if (packet.equals(DAVE_SILENCE_FRAME) || this.session == null) return packet;
			canDecrypt =
				this.session.ready === true &&
				(this.protocolVersion !== 0 || this.session.canPassthrough(userId));
		} catch {
			// Shape/session probe threw: a decrypt failure like
			// any other (counted, streak/recovery below), never
			// a throw into the UDP handler and never a silent
			// permanent drop with no recovery path.
			noteDaveDecryptFailure(this);
			return null;
		}
		if (!canDecrypt) {
			// Legacy plain channel keeps its audio; a DAVE channel
			// whose MLS session is not ready holds encrypted bytes,
			// not Opus — drop counted, never feed the decoder.
			if (this.protocolVersion === 0) return packet;
			receiveDaveNotReadyPackets += 1;
			return null;
		}
		try {
			const buffer = this.session.decrypt(userId, 0, packet);
			this.consecutiveFailures = 0;
			return buffer;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes('UnencryptedWhenPassthroughDisabled')) {
				// davey proved there is no DAVE footer: plain Opus
				// from a transition window, not a decrypt failure.
				receiveDaveUnencryptedPackets += 1;
				this.consecutiveFailures = 0;
				return packet;
			}
			noteDaveDecryptFailure(this);
			return null;
		}
	};
	try {
		// Install first, mark after: a frozen prototype used to
		// throw out of join/login with the marker already set.
		proto.decrypt = decrypt;
		daveDecryptFixInstalledProtos.add(proto);
	} catch {
		receiveDaveDecryptFixInstalled = false;
		return false;
	}
	receiveDaveDecryptFixInstalled = true;
	return true;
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
					safeTimerUnref(timer);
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
let sendingIntent = false;
let sendRetryAttempts = 0;
let sendRetryReason: string | null = null;
let sendRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** Capped-backoff deadline (epoch ms, 0 = none). This is
 * the single not-before every restart path obeys: resume,
 * reconnect-ready (via the state sink), gate pause/resume,
 * intent re-assertion and off/on churn may re-arm the
 * timer for the REMAINING wait but never start before it,
 * reset the attempt count, or move it earlier. It survives
 * explicit stop/leave (timer cancelled, so no retry runs
 * while intent is ended) so toggling cannot defeat the
 * backoff; a fresh start after it has been served is
 * immediate again. Proven egress clears it. */
let sendRetryNotBeforeMs = 0;
/** Guard from StudioIpc: gate open AND gate ack proven AND
 * consumer claim not disqualified. Auto-retry never
 * releases disqualification. */
let sendRetryGuard: (() => boolean) | null = null;
export function setDiscordSendRetryGuard(guard: (() => boolean) | null): void {
	sendRetryGuard = guard;
}
function sendRetryDelayMs(attempts: number): number {
	return Math.min(30_000, 1_000 * 2 ** Math.min(attempts, 5));
}
/** Cancel only the timer; the backoff deadline itself is
 * retained (see sendRetryNotBeforeMs). */
function cancelSendRetry(): void {
	if (sendRetryTimer != null) clearTimeout(sendRetryTimer);
	sendRetryTimer = null;
}
/** Record a terminal failure's backoff deadline BEFORE any
 * reset/notify, so a state-sink resume re-entering during
 * resetSending() already sees the not-before and cannot
 * restart immediately. An already-pending deadline is
 * kept (earliest wins): repeated terminal events neither
 * shorten nor postpone the wait. */
function noteSendRetryBackoff(reason: string): void {
	if (!sendingIntent) return;
	sendRetryReason = reason;
	const nowMs = Date.now();
	if (sendRetryNotBeforeMs <= nowMs) {
		sendRetryNotBeforeMs = nowMs + sendRetryDelayMs(sendRetryAttempts);
	}
}
function armSendRetryTimer(): void {
	if (sendRetryTimer != null || !sendingIntent || sending || sendRetryNotBeforeMs <= 0) return;
	const delayMs = Math.max(0, sendRetryNotBeforeMs - Date.now());
	sendRetryTimer = setTimeout(() => {
		sendRetryTimer = null;
		if (!sendingIntent || sending) return;
		// The timer was armed for the remaining wait, so
		// firing means the backoff was served (no wall-clock
		// re-check: a clock step must not extend it).
		sendRetryAttempts += 1;
		if (sendRetryGuard != null && !sendRetryGuard()) {
			// Guard-blocked (gate closed / claim disqualified):
			// count it so backoff grows to the cap instead of
			// polling every second; disqualification itself is
			// never released here, explicit recovery only.
			sendRetryNotBeforeMs = Date.now() + sendRetryDelayMs(sendRetryAttempts);
			armSendRetryTimer();
			return;
		}
		sendRetryNotBeforeMs = 0;
		startDiscordSendingInternal();
	}, delayMs);
	sendRetryTimer.unref?.();
}
function scheduleSendRetry(reason: string): void {
	if (!sendingIntent || sending) return;
	noteSendRetryBackoff(reason);
	armSendRetryTimer();
}
function sendRetryWaitError(): string {
	const seconds = Math.max(1, Math.ceil((sendRetryNotBeforeMs - Date.now()) / 1000));
	return `Mix送信の再試行待機中です（あと約${seconds}秒で自動再試行します）。`;
}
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
	noteSendRetryBackoff(reason);
	resetSending();
	sendProof = 'failed';
	// Intent survives terminal proof failure: auto-retry
	// with capped backoff instead of demanding a manual
	// restart. Claim disqualification is NOT released.
	scheduleSendRetry(reason);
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
			sendRetryAttempts = 0;
			sendRetryReason = null;
			sendRetryNotBeforeMs = 0;
			cancelSendRetry();
			lastOpusIncreaseAtMs = nowMs;
			notifyVoiceStateChanged();
		} else if (result === 'failed') {
			failSendProof(
				'Mix送信の送出を確認できませんでした（DAVE遷移後のOpus送出なし）。無送信にしています。自動で再試行します。',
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
			'Mix送信のOpus送出が停止しました。無送信にしています。自動で再試行します。',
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
/** B2: a disconnect happened on the current connection and
 * the matching reconnect-ready has not landed yet. The ready
 * edge then clears the reorder epoch again (packets held
 * during signalling) and resubscribes speakers whose streams
 * died with the old transport. */
let voiceReconnectPending = false;
let voiceError: string | null = null;
let memberIntentEnabled = false;
let messageContentIntentEnabled = false;
let botCanSpeak = true;
let lastError: string | null = null;
let lastMessageAt = 0;
let receiving = false;
/** Bumped whenever receive state is torn down (receiving off,
 * leave, deafen, destroyed): a resubscribe timer captured under
 * an older generation must not resurrect a subscription. */
let receiveGeneration = 0;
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
let dmResolveAttempts = 0;
let dmResolveSuccesses = 0;
let dmResolveFailures = 0;
const dmResolveFailuresByCode = new Map<string, number>();
let dmResolveProbeFailures = 0;
const dmResolveProbeFailuresByCode = new Map<string, number>();
let dmResolveLastFailureStage: string | null = null;
let dmResolveLastFailureCode: number | null = null;
let globalRateLimitBlockedSends = 0;
let historyDegradedMessages = 0;
const historyDegradedFieldsByField = new Map<string, number>();
function recordHistoryDegradation(degradedByField: Readonly<Record<string, number>>, degradedMessages: number): void {
	if (degradedMessages <= 0) return;
	historyDegradedMessages += degradedMessages;
	for (const [field, count] of Object.entries(degradedByField)) {
		historyDegradedFieldsByField.set(field, (historyDegradedFieldsByField.get(field) ?? 0) + count);
	}
	logger.warn('Discord history sub-fields degraded', {degradedMessages, degradedByField});
}

/** Single owner of DM resolution failure counting: every terminal
 * failure (resolve path, no-shared-server, dm-send recipient hops)
 * goes through here so totals, per-code counts and last-failure
 * can never drift apart. */
/**
 * Distinct-code cap for the by-code maps. The code comes from a
 * server/library error object, so its distinct values are not
 * ours to bound by assumption: unbounded, every new code grew
 * the map, the per-state snapshot sort, and the diagnostics
 * line for the whole session. Real DM-path Discord codes are a
 * handful; 64 distinct codes keep every realistic diagnosis
 * exact. Past the cap a NEW code folds into the named 'other'
 * bucket (the overflow counter, shown as other×N) instead of
 * being dropped: the by-code map still sums to its total, known
 * codes keep counting exactly, and the exact latest code stays
 * in dmResolveLastFailureCode.
 */
export const DISCORD_DM_RESOLVE_BY_CODE_CAP = 64;
export const DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY = 'other';
export function recordDmResolveByCode(map: Map<string, number>, code: number | null): void {
	const key = code == null ? 'none' : String(code);
	if (!map.has(key)) {
		const distinctCodes = map.size - (map.has('none') ? 1 : 0) - (map.has(DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY) ? 1 : 0);
		if (key !== 'none' && distinctCodes >= DISCORD_DM_RESOLVE_BY_CODE_CAP) {
			const overflow = DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY;
			map.set(overflow, (map.get(overflow) ?? 0) + 1);
			return;
		}
	}
	map.set(key, (map.get(key) ?? 0) + 1);
}
function recordDmResolveFailure(stage: string, code: number | null): void {
	dmResolveFailures += 1;
	recordDmResolveByCode(dmResolveFailuresByCode, code);
	dmResolveLastFailureStage = stage;
	dmResolveLastFailureCode = code;
}
function recordDmResolveProbeFailure(code: number | null): void {
	dmResolveProbeFailures += 1;
	recordDmResolveByCode(dmResolveProbeFailuresByCode, code);
}
/** Snapshot copy (numeric codes ascending, 'other' then 'none'
 * last) so state consumers cannot mutate the owner's counters. */
function dmResolveByCodeSnapshot(map: Map<string, number>): Record<string, number> {
	const rank = (key: string): number => (key === 'none' ? 2 : key === DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY ? 1 : 0);
	const keys = [...map.keys()].sort((a, b) => rank(a) - rank(b) || Number(a) - Number(b));
	return Object.fromEntries(keys.map((key) => [key, map.get(key)!]));
}
/** Decoded PCM queued but no sink advance for this long is a
 * named stall, not silence: the pacing tick delivers every
 * 20 ms, so 1 s without a sink frame while audio is queued
 * means the tick/sink/renderer path is broken. A speaker
 * simply stopping drains the queue (PLC tail) and is idle. */
export const DISCORD_RECEIVE_SINK_STALL_MS = 1_000;

export type DiscordReceivePlaybackProof = DiscordBotState['receivePlaybackProof'];

/** First broken hop on the receive arrival path. */
export type DiscordReceiveArrivalStage =
	| 'not-receiving'
	| 'deafened'
	| 'no-udp-packets'
	| 'no-speaking'
	| 'no-subscription'
	| 'no-stream-data'
	| 'decode-failing'
	| 'no-sink'
	| 'proven';

/**
 * Pure arrival evaluation: walk packet -> speaking ->
 * subscription -> stream data (decrypt/DAVE) -> decode ->
 * sink and name the first hop that never advanced while its
 * predecessor did. Downstream evidence wins over an upstream
 * counter that a library shape change could zero (e.g. the
 * reorder wrapper absent leaves UDP counters 0 while data
 * still flows, which must not read as 'no-udp-packets').
 */
export function evaluateDiscordReceiveArrival(input: {
	readonly receiving: boolean;
	readonly deafened: boolean;
	readonly udpPackets: number;
	readonly speakingStarts: number;
	readonly subscriptions: number;
	readonly streamDataPackets: number;
	readonly decodedPackets: number;
	readonly decodeErrors: number;
	readonly sinkFrames: number;
	readonly rendererSinkFrames: number;
}): DiscordReceiveArrivalStage {
	if (input.deafened) return 'deafened';
	if (!input.receiving) return 'not-receiving';
	if (input.rendererSinkFrames > 0) return 'proven';
	if (input.decodedPackets > 0) return 'no-sink';
	if (input.streamDataPackets > 0) {
		return input.decodeErrors > 0 ? 'decode-failing' : 'no-sink';
	}
	if (input.subscriptions > 0) return 'no-stream-data';
	if (input.speakingStarts > 0) return 'no-subscription';
	if (input.udpPackets > 0) return 'no-speaking';
	return 'no-udp-packets';
}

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
	// receivedPcmBytes grows in lockstep with receiveSinkFrames
	// at the sink; resetting one without the other (the call
	// sites used to zero the bytes separately) would break
	// that pair at any future unpaired call site.
	receivedPcmBytes = 0;
	receiveSinkFrames = 0;
	lastReceiveSinkAtMs = null;
	lastDecodedPcmAtMs = null;
	receiveRendererSinkFrames = 0;
	receiveRendererSinkBaseline = null;
	receivePendingDroppedFrames = 0;
	receiveWorkletUnderrunFrames = 0;
	receiveWorkletReprimes = 0;
	receiveWorkletOverflowFrames = 0;
	receiveWorkletTrimmedFrames = 0;
	receiveWorkletNonFiniteSamples = 0;
	for (const key of Object.keys(receiveRendererCounterBaselines)) {
		receiveRendererCounterBaselines[key] = null;
	}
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
	// Renderer cumulative drop/underrun/reprime counters: same
	// baseline rule as sink frames, so a previous join's totals
	// never leak into this one and a renderer restart re-baselines.
	const rendererDelta = (key: string): number | null => {
		const value = record[key];
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
		const capped = Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER);
		const baseline = receiveRendererCounterBaselines[key] ?? null;
		if (baseline == null || capped < baseline) {
			receiveRendererCounterBaselines[key] = capped;
			return 0;
		}
		return capped - baseline;
	};
	const pendingDropped = rendererDelta('pendingDroppedFrames');
	if (pendingDropped != null) {
		receivePendingDroppedFrames = Math.max(receivePendingDroppedFrames, pendingDropped);
	}
	const workletUnderrun = rendererDelta('workletUnderrunFrames');
	if (workletUnderrun != null) {
		receiveWorkletUnderrunFrames = Math.max(receiveWorkletUnderrunFrames, workletUnderrun);
	}
	const workletReprimes = rendererDelta('workletReprimes');
	if (workletReprimes != null) {
		receiveWorkletReprimes = Math.max(receiveWorkletReprimes, workletReprimes);
	}
	const workletOverflow = rendererDelta('workletOverflowFrames');
	if (workletOverflow != null) {
		receiveWorkletOverflowFrames = Math.max(receiveWorkletOverflowFrames, workletOverflow);
	}
	const workletTrimmed = rendererDelta('workletTrimmedFrames');
	if (workletTrimmed != null) {
		receiveWorkletTrimmedFrames = Math.max(receiveWorkletTrimmedFrames, workletTrimmed);
	}
	const workletNonFinite = rendererDelta('workletNonFiniteSamples');
	if (workletNonFinite != null) {
		receiveWorkletNonFiniteSamples = Math.max(receiveWorkletNonFiniteSamples, workletNonFinite);
	}
	if (typeof record.contextState === 'string' && record.contextState.length <= 32) {
		receiveRendererContextState = record.contextState;
	}
	// A running renderer reporting no error clears a previous
	// sink failure even when no non-silent frame has advanced
	// the counter yet (player recovered during silence): the
	// old frame-growth-only clear left 'sink-failed' stuck
	// after a transient start/no-target failure. A still-live
	// main-side failure re-notes itself on the next real tick.
	if (record.error == null && receiveRendererContextState === 'running') {
		receivePlaybackError = null;
	}
	if (typeof record.error === 'string' && record.error !== '') {
		noteReceiveSinkFailure(record.error.slice(0, 300));
	}
}
let sentFrames = 0;
let sendPeakDb = -120;
let droppedSendBytes = 0;
let shareBacklogDroppedBytes = 0;
let receivedPackets = 0;
let decodedPackets = 0;
let decodeErrors = 0;
let receivedLostPackets = 0;
let receivedReorderedPackets = 0;
let receivedLatePackets = 0;
let receivedPlcFrames = 0;
let receiveStreamErrors = 0;
let receiveStreamEnds = 0;
let receiveStreamResubscribes = 0;
let receiveQueueDroppedSamples = 0;
let receivePendingDroppedFrames = 0;
let receiveWorkletUnderrunFrames = 0;
let receiveWorkletReprimes = 0;
let receiveWorkletOverflowFrames = 0;
let receiveWorkletTrimmedFrames = 0;
let receiveWorkletNonFiniteSamples = 0;
let receiveSilenceKeepaliveFrames = 0;
let receiveUdpPackets = 0;
let receiveUdpReleasedPackets = 0;
let receiveSpeakingStarts = 0;
let receiveSubscriptions = 0;
let receiveReorderResyncs = 0;
let receiveReorderDroppedPackets = 0;
let receiveDeliverErrors = 0;
let receiveSubscribeFailures = 0;
let receiveSubscribeRetriesScheduled = 0;
let receiveReorderReconnectClears = 0;
let receiveLossConcealmentFrames = 0;
let receiveLossConcealmentSkippedFrames = 0;
let receiveStallForgivenFrames = 0;
let receiveCatchupExtraFrames = 0;
let receiveReorderStallFlushDeferred = 0;
let receiveUnknownSsrcPackets = 0;
let receiveUnknownSsrcHeldPackets = 0;
let receiveUnknownSsrcRecoveredPackets = 0;
let receiveUnknownSsrcExpiredPackets = 0;
let receiveFecRecoveredFrames = 0;
let receiveFecUnavailableFrames = 0;
let receiveFecPlcFrames = 0;
let receiveFecFailedFrames = 0;
let receiveFecSkippedFrames = 0;
let receiveUnsubscribedPackets = 0;
let receiveDecryptDroppedPackets = 0;
let receiveSinkDroppedFrames = 0;
let receiveDaveTransitions = 0;
let receiveDaveDecryptFailures = 0;
let receiveDaveNotReadyPackets = 0;
let receiveDaveUnencryptedPackets = 0;
let receiveDaveRecoveries = 0;
let receiveDaveDecryptFixInstalled = false;
let receiveStreamEvictions = 0;
let receiveSpeakerEvictions = 0;
let receiveReorderInstallFailures = 0;
let receiveSpeakingHandlerMissing = 0;
let receiveDtxGapFrames = 0;
let receiveDeclaredLostFrames = 0;
let receiveOpusPlcFrames = 0;
let receiveOpusPlcFallbackFrames = 0;
/** B-5: inbound RTCP-shaped UDP packets (PT 200-207). The
 * library drops them; counting them is the evidence channel
 * if Discord ever starts sending receiver feedback to Bots. */
let receiveRtcpPackets = 0;
let receiveDecodedFrames20ms = 0;
let receivePacketsUnder20ms = 0;
let receivePackets20ms = 0;
let receivePackets40ms = 0;
let receivePackets60ms = 0;
let receivePacketsOver60ms = 0;
let receivePacketsOtherDuration = 0;
let receiveMaxMissingTicks = 0;
let receiveTickPlcFrames = 0;
let receiveTickSilenceFadeFrames = 0;
let lastReceiveRtpAtMs: number | null = null;
// True once the UDP reorder hook is installed: then the
// classified-Opus UDP stamp is authoritative and decrypted
// stream data must not re-stamp (a reorder-held packet
// released late would mask arrival stall). Data stamps
// only as fallback when the hook never installed.
let receiveUdpHookInstalled = false;
let lastReceiveTickAtMs: number | null = null;
let receiveTickFrames = 0;
let receiveTickPlcTailFrames = 0;
let receiveDeclaredLossPlcFrames = 0;
let receiveTickDeferredFrames = 0;
let receivePrevRetainedDebtFrames = 0;
let receiveUnderrunEpisodes = 0;
let receiveSpeakerSilenceFrames = 0;
let receiveSpeakerTailDrops = 0;
let receiveOnsetSilenceFrames = 0;
let receiveArrivalGapsOver100Ms = 0;
let receiveArrivalGapsOver300Ms = 0;
let receiveArrivalGapExcessOver100Ms = 0;
let receiveArrivalGapExcessOver300Ms = 0;
let receiveArrivalGapExcessMaxMs = 0;
let receiveArrivalGapExcessOver20Ms = 0;
let receiveArrivalGapExcessOver50Ms = 0;
let receiveArrivalExcessStreakMax = 0;
let receiveLastPacketPeakDb = -120;
let receiveUdpGapsMeasured = 0;
let receiveUdpGapsOver100Ms = 0;
let receiveUdpGapsOver300Ms = 0;
let receiveUdpToQueueMeasured = 0;
let receiveUdpToQueueOver20Count = 0;
let receiveUdpToQueueOver50Count = 0;
let receiveDtxGapEvents = 0;
let receiveTickPlcRetroDtxFrames = 0;
let receiveTickPlcRetroLossFrames = 0;
let receiveTickPlcRetroContiguousFrames = 0;
let receiveTickPlcRetroUnresolvedFrames = 0;
let receiveQueueEmptyAtArrivalPackets = 0;
let receiveTickCatchupTicks = 0;
let receiveUdpOpusPackets = 0;
let receiveQueuedPackets = 0;
let receiveSeqIncrement1 = 0;
let receiveSeqIncrement2 = 0;
let receiveSeqIncrement3 = 0;
let receiveSeqIncrementOver3 = 0;
let receiveSeqNonPositive = 0;
let receiveSeqMissingPackets = 0;
let receiveRtpContiguousTsStep960 = 0;
let receiveRtpContiguousTsStep1920 = 0;
let receiveRtpContiguousTsStep2880 = 0;
let receiveRtpContiguousTsStepOver2880 = 0;
let receiveRtpContiguousTsStepOther = 0;
let receiveUdpPacketBytesUnder200 = 0;
let receiveUdpPacketBytes200To500 = 0;
let receiveUdpPacketBytesOver500 = 0;
let receiveOpusCode0 = 0;
let receiveOpusCode1 = 0;
let receiveOpusCode2 = 0;
let receiveOpusCode3 = 0;
let receiveOpusFramesPerPacket1 = 0;
let receiveOpusFramesPerPacket2 = 0;
let receiveOpusFramesPerPacket3 = 0;
let receiveOpusFramesPerPacketOther = 0;
let receiveOpusFrameDuration20Count = 0;
let receiveOpusFrameDuration60Count = 0;
let receiveOpusFrameDurationOtherCount = 0;
let receiveOpusTocUnparsed = 0;
let receiveUdpNonOpusPackets = 0;
let receiveDeliverFailedPackets = 0;
let receiveSeqFirstPackets = 0;
let receiveOpusTocPackets = 0;
let receiveDataNoDecoderPackets = 0;
let receiveDecodeFailedPackets = 0;
let receiveDecoderRebuilds = 0;
let receiveDecoderRebuildFailures = 0;
let receiveQueueDeafenedDroppedPackets = 0;
let receiveQueueFailedPackets = 0;
let receiveSanitizedNonFiniteTotal = 0;
let receiveSanitizedClippedTotal = 0;
let receiveNotReceivingPackets = 0;
let receiveReleasedUnknownSsrcPackets = 0;
let receiveArrivalGapsMeasured = 0;
/** Reset-boundary carryover (see state field): fixed at each
 * resetReceiveHopCounters from the buffered/held state the
 * new episode inherits; never incremented during an episode. */
let receiveEpisodeCarryoverPackets = 0;
let receiveEpisodeCarryoverHeldPackets = 0;
let receiveEpisodeCarryoverLossFrames = 0;
let receiveEpisodeCarryoverQueuedSamples = 0;
let receiveLossConcealmentCreditedFrames = 0;
/** Episode generation for UDP arrival stamps: a packet
 * buffered before a reset and delivered after it must not
 * inherit a pre-reset stamp as a phantom UDP-to-queue stage
 * duration in the new episode. */
let receiveEpisodeGeneration = 0;
/** Stall-forgiven frames already due at the reset instant:
 * the first tick after the reset subtracts this baseline
 * once, so slots that fell due before the reset are not
 * counted as forgiven in the new episode. */
let receiveStallForgivenCarryoverBaseline = 0;
/** Monotonic UDP stamp of the packet currently being delivered
 * synchronously into the library (null outside that call), so
 * queueReceivedPcm can bucket reorder+decrypt+decode time.
 * A packet the library delivered asynchronously simply goes
 * unmeasured; it can never inherit another packet's stamp
 * because the stamp is cleared in a finally per packet. */
let receiveDeliveringUdpMonoMs: number | null = null;
/** B-6 per-speaker diagnostics (see state field). Bounded
 * like every per-user map; episode-reset with hop counters. */
interface ReceiveSpeakerDiagnostics {
	peak: number;
	underrunFrames: number;
	nonFiniteSamples: number;
	clippedSamples: number;
	decodedPackets: number;
	decodedPackets60ms: number;
	roundedMaxPacketFrames: number;
}
const receiveSpeakerDiagnostics = new Map<string, ReceiveSpeakerDiagnostics>();
function speakerDiagnostics(userId: string): ReceiveSpeakerDiagnostics {
	let entry = receiveSpeakerDiagnostics.get(userId);
	if (entry == null) {
		pruneBoundedMap(receiveSpeakerDiagnostics, RECEIVE_USER_MAP_CAP);
		entry = {peak: 0, underrunFrames: 0, nonFiniteSamples: 0, clippedSamples: 0, decodedPackets: 0, decodedPackets60ms: 0, roundedMaxPacketFrames: 0};
		receiveSpeakerDiagnostics.set(userId, entry);
	}
	return entry;
}
/** B-1: cumulative, NOT episode-reset — a contract failure must
 * stay visible across receiving toggles until a join re-probes. */
let receiveVoiceLibVersion: string | null = null;
let receiveContractFailure: string | null = null;
let receiveContractFailures = 0;
let receiveContractCounterFailures = 0;
const receiveUdpSsrcSet = new Set<number>();
/** Episode scope for every receive hop counter: join and
 * each receiving enable start a fresh arrival proof. The
 * old join-only reset let a re-enabled episode inherit
 * 'proven'/'no-sink' from packets of a previous episode
 * before any new packet arrived. */
export function resetReceiveHopCounters(): void {
	receivedPackets = 0;
	decodedPackets = 0;
	decodeErrors = 0;
	receivedLostPackets = 0;
	receivedReorderedPackets = 0;
	receivedLatePackets = 0;
	receivedPlcFrames = 0;
	receiveStreamErrors = 0;
	receiveStreamEnds = 0;
	receiveStreamResubscribes = 0;
	receiveQueueDroppedSamples = 0;
	receiveSilenceKeepaliveFrames = 0;
	receiveUdpPackets = 0;
	receiveUdpReleasedPackets = 0;
	receiveSpeakingStarts = 0;
	receiveSubscriptions = 0;
	receiveReorderResyncs = 0;
	receiveReorderDroppedPackets = 0;
	receiveDeliverErrors = 0;
	receiveSubscribeFailures = 0;
	receiveSubscribeRetriesScheduled = 0;
	receiveReorderReconnectClears = 0;
	receiveLossConcealmentFrames = 0;
	receiveLossConcealmentSkippedFrames = 0;
	receiveStallForgivenFrames = 0;
	receiveCatchupExtraFrames = 0;
	receiveReorderStallFlushDeferred = 0;
	receiveUnknownSsrcPackets = 0;
	receiveUnknownSsrcHeldPackets = 0;
	receiveUnknownSsrcRecoveredPackets = 0;
	receiveUnknownSsrcExpiredPackets = 0;
	receiveFecRecoveredFrames = 0;
	receiveFecUnavailableFrames = 0;
	receiveFecPlcFrames = 0;
	receiveFecFailedFrames = 0;
	receiveFecSkippedFrames = 0;
	receiveUnsubscribedPackets = 0;
	receiveDecryptDroppedPackets = 0;
	receiveSinkDroppedFrames = 0;
	receiveDaveTransitions = 0;
	receiveDaveDecryptFailures = 0;
	receiveDaveNotReadyPackets = 0;
	receiveDaveUnencryptedPackets = 0;
	receiveDaveRecoveries = 0;
	receiveStreamEvictions = 0;
	receiveSpeakerEvictions = 0;
	receiveReorderInstallFailures = 0;
	receiveSpeakingHandlerMissing = 0;
	receiveDtxGapFrames = 0;
	receiveDeclaredLostFrames = 0;
	receiveOpusPlcFrames = 0;
	receiveOpusPlcFallbackFrames = 0;
	receiveRtcpPackets = 0;
	receiveSpeakerDiagnostics.clear();
	receiveUdpSsrcSet.clear();
	receivePeakDb = -120;
	receiveDecodedFrames20ms = 0;
	receivePacketsUnder20ms = 0;
	receivePackets20ms = 0;
	receivePackets40ms = 0;
	receivePackets60ms = 0;
	receivePacketsOver60ms = 0;
	receivePacketsOtherDuration = 0;
	receiveMaxMissingTicks = 0;
	receiveTickPlcFrames = 0;
	receiveTickSilenceFadeFrames = 0;
	lastReceiveRtpAtMs = null;
	lastReceiveTickAtMs = null;
	receiveTickFrames = 0;
	receiveTickPlcTailFrames = 0;
	receiveDeclaredLossPlcFrames = 0;
	receiveTickDeferredFrames = 0;
	receivePrevRetainedDebtFrames = 0;
	receiveUnderrunEpisodes = 0;
	receiveSpeakerSilenceFrames = 0;
	receiveSpeakerTailDrops = 0;
	receiveOnsetSilenceFrames = 0;
	receiveArrivalGapsOver100Ms = 0;
	receiveArrivalGapsOver300Ms = 0;
	receiveArrivalGapExcessOver100Ms = 0;
	receiveArrivalGapExcessOver300Ms = 0;
	receiveArrivalGapExcessMaxMs = 0;
	receiveArrivalGapExcessOver20Ms = 0;
	receiveArrivalGapExcessOver50Ms = 0;
	receiveArrivalExcessStreakMax = 0;
	receiveLastPacketPeakDb = -120;
	receiveUdpGapsMeasured = 0;
	receiveUdpGapsOver100Ms = 0;
	receiveUdpGapsOver300Ms = 0;
	receiveUdpToQueueMeasured = 0;
	receiveUdpToQueueOver20Count = 0;
	receiveUdpToQueueOver50Count = 0;
	receiveDtxGapEvents = 0;
	receiveTickPlcRetroDtxFrames = 0;
	receiveTickPlcRetroLossFrames = 0;
	receiveTickPlcRetroContiguousFrames = 0;
	receiveTickPlcRetroUnresolvedFrames = 0;
	receiveQueueEmptyAtArrivalPackets = 0;
	receiveTickCatchupTicks = 0;
	receiveUdpOpusPackets = 0;
	receiveQueuedPackets = 0;
	receiveSeqIncrement1 = 0;
	receiveSeqIncrement2 = 0;
	receiveSeqIncrement3 = 0;
	receiveSeqIncrementOver3 = 0;
	receiveSeqNonPositive = 0;
	receiveSeqMissingPackets = 0;
	receiveRtpContiguousTsStep960 = 0;
	receiveRtpContiguousTsStep1920 = 0;
	receiveRtpContiguousTsStep2880 = 0;
	receiveRtpContiguousTsStepOver2880 = 0;
	receiveRtpContiguousTsStepOther = 0;
	receiveUdpPacketBytesUnder200 = 0;
	receiveUdpPacketBytes200To500 = 0;
	receiveUdpPacketBytesOver500 = 0;
	receiveOpusCode0 = 0;
	receiveOpusCode1 = 0;
	receiveOpusCode2 = 0;
	receiveOpusCode3 = 0;
	receiveOpusFramesPerPacket1 = 0;
	receiveOpusFramesPerPacket2 = 0;
	receiveOpusFramesPerPacket3 = 0;
	receiveOpusFramesPerPacketOther = 0;
	receiveOpusFrameDuration20Count = 0;
	receiveOpusFrameDuration60Count = 0;
	receiveOpusFrameDurationOtherCount = 0;
	receiveOpusTocUnparsed = 0;
	receiveUdpNonOpusPackets = 0;
	receiveDeliverFailedPackets = 0;
	receiveSeqFirstPackets = 0;
	receiveOpusTocPackets = 0;
	receiveDataNoDecoderPackets = 0;
	receiveDecodeFailedPackets = 0;
	receiveDecoderRebuilds = 0;
	receiveDecoderRebuildFailures = 0;
	receiveQueueDeafenedDroppedPackets = 0;
	receiveQueueFailedPackets = 0;
	receiveSanitizedNonFiniteTotal = 0;
	receiveSanitizedClippedTotal = 0;
	receiveNotReceivingPackets = 0;
	receiveReleasedUnknownSsrcPackets = 0;
	receiveArrivalGapsMeasured = 0;
	receiveLossConcealmentCreditedFrames = 0;
	receiveDeliveringUdpMonoMs = null;
	receiveEpisodeGeneration += 1;
	// Carryover terms: name exactly what the new episode
	// inherits so every stage equation closes with an
	// explicit carryover term (see the closure doc on the
	// state fields). Buffered/held packets, speaker queues,
	// FEC tokens, reorder expected/gap/learned-length and
	// tick schedule are behaviour state and stay untouched;
	// only counting anchors restart (below). Recomputed from
	// current state at every reset, so a repeated reset
	// re-names the same inheritance instead of doubling it.
	receiveEpisodeCarryoverHeldPackets = receiveUnknownSsrcHold.packetCount;
	receiveEpisodeCarryoverPackets =
		[...reorderBySsrc.values()].reduce((sum, e) => sum + e.buffer.bufferedCount, 0) +
		receiveEpisodeCarryoverHeldPackets;
	receiveEpisodeCarryoverLossFrames =
		receiveUnknownSsrcHold.lostFrameCount + receiveFecTokens.size;
	receiveEpisodeCarryoverQueuedSamples = [...receiveSpeakers.values()].reduce(
		(sum, sp) => sum + sp.buffer.length, 0);
	// Episode boundary for the per-speaker/per-SSRC counting
	// anchors too: pending tick PLC belongs to the old
	// episode's tick counter (reset above), so classifying it
	// into the new episode would inflate retro past tick PLC;
	// a stale UDP seq/mono anchor would manufacture a first
	// gap/increment (and phantom missing packets) across the
	// boundary; a stale per-speaker queue anchor would
	// manufacture an arrival gap/excess (and extend an excess
	// streak) across it; packet-length/learned-length
	// EVIDENCE restarts while the sizing values behind
	// onset/servo/loss-sizing stay (behaviour); the starved-
	// run maximum restarts from the current run length as its
	// baseline while missingTicks itself (PLC step, retention
	// drop) stays. Buffered packets and queued PCM themselves
	// are untouched (counting only, no behaviour change);
	// they stay visible as receiveUdpBufferedPackets and the
	// carryover counters above.
	for (const speaker of receiveSpeakers.values()) {
		speaker.pendingTickPlcFrames = 0;
		speaker.lastQueuedMonoMs = null;
		speaker.lastPacketDurationMs = 0;
		speaker.arrivalExcessStreak = 0;
		speaker.episodeMaxPacketFrames = 0;
		speaker.episodeObservedExact60msPacket = false;
		speaker.missingTicksBaseline = speaker.missingTicks;
	}
	for (const entry of reorderBySsrc.values()) {
		entry.lastUdpMonoMs = null;
		entry.lastUdpSeq = null;
		entry.lastUdpTimestamp = null;
		entry.buffer.resetLearnedFrameEvidence();
	}
	// Tick schedule debt: retained-debt level and forgiven
	// slots already due at the boundary belong to the old
	// episode; seed the counting baselines from the live
	// schedule instead of zeroing them into phantom deferred/
	// forgiven counts on the first tick after the reset. The
	// schedule itself (next tick due time) is behaviour and
	// stays.
	if (receiveTickTimer != null && receiveNextTickAtMs > 0) {
		const schedule = receiveStallSchedule(Date.now() - receiveNextTickAtMs);
		receivePrevRetainedDebtFrames = schedule.retainedDebtFrames;
		receiveStallForgivenCarryoverBaseline = schedule.forgivenFrames;
	} else {
		receiveStallForgivenCarryoverBaseline = 0;
	}
}
/** Renderer cumulative counters (pending drops, worklet
 * underrun/reprimes) never reset on join; the first report
 * after a proof reset is baseline only, like sink frames. */
const receiveRendererCounterBaselines: Record<string, number | null> = {
	pendingDroppedFrames: null,
	workletUnderrunFrames: null,
	workletReprimes: null,
	workletOverflowFrames: null,
	workletTrimmedFrames: null,
	workletNonFiniteSamples: null,
};
let receivePeakDb = -120;
let botSelfMute = false;
let botSelfDeaf = false;
let botVoiceStateFromGateway = false;
let receivingBeforeDeafen = false;
let botServerMute = false;
let botServerDeaf = false;
let lastSpeakerId: string | null = null;
const receiveStreams = new Map<string, {destroy?: () => void; destroyed?: boolean; closed?: boolean; readableEnded?: boolean}>();
/** Rebuilds the send stream+resource (player idle recovery). */
let restartSendResource: (() => number) | null = null;
/** Current send-stream backlog bytes (prime deficit check). */
let sendBacklogBytes: (() => number) | null = null;
/** Drains the send-stream backlog; returns bytes discarded. */
let sendBacklogFlush: (() => number) | null = null;
/** Last accepted send frame contained direct share. Owned
 * here, not by StudioIpc: adapter-internal stops (player
 * error/idle, server mute, disconnect/destroyed, send-proof
 * failure, stream rebuild on rejoin) drain the backlog
 * before StudioIpc's sync could flush it under the share
 * counter, so share bytes vanished into the generic dropped
 * counter and the stale StudioIpc flag then charged the
 * next episode's Master backlog to the share counter. */
let sendBacklogContainsShare = false;
/** The current send resource may hold frames the voice
 * library already consumed from the stream (its encoder /
 * player buffer): draining the stream cannot recall those,
 * and unpausing the same resource on the next send would
 * play a pre-stop (possibly share-containing) frame into
 * the new episode. Any stop/flush marks the resource
 * dirty; the next send start (or a proof-loss flush while
 * sending) plays a fresh resource instead of resuming it. */
let sendResourceDirty = false;
/** Residual backlog bytes a drain measured but could not
 * read out (consumer race): recorded so leave/destroyed,
 * which null the drain handles, can still count them as
 * dropped (under the share counter while the flag is set)
 * instead of losing the share bytes from every counter.
 * Cleared by a proven-empty drain or a fresh resource. */
let sendBacklogResidualBytes = 0;

/** Outcome of one counted backlog drain, pure for tests:
 * only a proven-empty residual clears the share flag; a
 * measured residual is recorded for settlement, and an
 * unknown residual (flush or residual read failed)
 * fabricates no amount. */
export function discordSendBacklogDrainOutcome(input: {
	readonly dropped: number;
	readonly residual: number | null;
	readonly containsShare: boolean;
}): {
	dropped: number;
	shareDropped: number;
	residualBytes: number | null;
	clearShareFlag: boolean;
	dirty: boolean;
} {
	return {
		dropped: input.dropped,
		shareDropped: input.containsShare ? input.dropped : 0,
		residualBytes: input.residual,
		clearShareFlag: input.residual === 0,
		dirty: input.residual !== 0,
	};
}

/** Settlement of a recorded residual when the stream is
 * abandoned (leave/destroyed): the bytes can no longer
 * play or be drained, so they count as dropped here. */
export function discordSendResidualSettlement(
	residualBytes: number,
	containsShare: boolean,
): {dropped: number; shareDropped: number} {
	const dropped = Math.max(0, residualBytes);
	return {dropped, shareDropped: containsShare ? dropped : 0};
}

function settleSendBacklogResidual(): void {
	const settled = discordSendResidualSettlement(
		sendBacklogResidualBytes,
		sendBacklogContainsShare,
	);
	droppedSendBytes += settled.dropped;
	shareBacklogDroppedBytes += settled.shareDropped;
	sendBacklogResidualBytes = 0;
	sendBacklogContainsShare = false;
}

/** Drain the queued send backlog, counting it as dropped
 * send bytes and, when it contains direct share, under the
 * share counter too. Every stop/rebuild path drains through
 * here so the counter evidence cannot depend on which path
 * ended the send. */
function drainSendBacklogCounted(): number {
	if (sendBacklogFlush == null) {
		// No drain handle means the residual is unknown, not
		// proven empty: clearing the share flag here erased
		// the evidence for bytes a residual drain had left
		// behind (leave/destroyed null the handle after a
		// failed drain). The flag clears only on a proven
		// empty drain or when a fresh resource replaces the
		// stream in restartSendResource.
		return 0;
	}
	let dropped = 0;
	let flushFailed = false;
	try {
		dropped = sendBacklogFlush();
	} catch {
		// Stream already gone; the stop still proceeds, but
		// the residual is unknown, so the share flag and the
		// dirty-resource mark stay until a fresh resource
		// replaces this stream.
		flushFailed = true;
	}
	let residual: number | null = null;
	if (!flushFailed) {
		try {
			// No residual reader means unknown, never proven
			// empty: assuming 0 cleared the share flag on
			// evidence nobody measured.
			residual = sendBacklogBytes == null ? null : sendBacklogBytes();
		} catch {
			// Residual unknown: same fail-closed shape as a
			// failed flush (flag + dirty mark stay).
			residual = null;
		}
	}
	const outcome = discordSendBacklogDrainOutcome({
		dropped,
		residual,
		containsShare: sendBacklogContainsShare,
	});
	droppedSendBytes += outcome.dropped;
	shareBacklogDroppedBytes += outcome.shareDropped;
	if (outcome.residualBytes != null) {
		sendBacklogResidualBytes = outcome.residualBytes;
	}
	if (outcome.clearShareFlag) {
		sendBacklogContainsShare = false;
	} else {
		// Residual backlog survived the drain (consumer race
		// / stream error): clearing the flag here let the
		// remaining share-containing bytes play out counted
		// as Master-only, or vanish from the share evidence.
		// The measured residual stays recorded for the
		// leave/destroyed settlement.
		sendResourceDirty = true;
	}
	return dropped;
}
/** Per-speaker receive subscription for the current connection. */
let subscribeReceiveUser: ((userId: string) => void) | null = null;
/** Subscribe attempt that can never throw into its caller
 * (UDP deliver, speaking-start, voice-state, receiving
 * enable): the closure counts its own subscribe failures;
 * an escape is named as a deliver error and the caller's
 * packet/frame accounting proceeds to its named term. */
export function trySubscribeReceiveUser(
	userId: string,
	subscribe: ((userId: string) => void) | null = subscribeReceiveUser,
): void {
	try {
		subscribe?.(userId);
	} catch {
		receiveDeliverErrors += 1;
	}
}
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
	/**
	 * Optional in-band FEC decode (libopus opus_decode with
	 * decode_fec=1): given the packet AFTER a lost frame,
	 * returns the lost frame's PCM. opusscript 0.1.1 does
	 * NOT expose it — its decode(buffer) wraps a 3-argument
	 * _decode with no decode_fec parameter — so production
	 * currently counts FEC unavailable per gap and PLC
	 * concealment stands. A decoder that gains this method
	 * is used automatically; never call decode() twice or
	 * pass a flag the wrapper ignores and call it FEC.
	 */
	decodeFec?(packet: Buffer): Buffer;
	delete(): void;
}

/** Whether this decoder can actually recover a lost frame
 * from the next packet's in-band FEC. Capability is the
 * method's presence, probed per decoder instance. */
export function opusDecoderSupportsFec(
	decoder: OpusDecoderLike | null | undefined,
): boolean {
	return decoder != null && typeof decoder.decodeFec === 'function';
}

export type OpusFecDecodeResult =
	| {status: 'recovered'; pcm: Buffer}
	| {status: 'failed'}
	| {status: 'unsupported'};

/** One FEC decode attempt. Empty output is a failure, not a
 * recovered silence frame. Never throws. */
export function tryDecodeOpusFec(
	decoder: OpusDecoderLike | null | undefined,
	packet: Buffer,
): OpusFecDecodeResult {
	if (!opusDecoderSupportsFec(decoder)) return {status: 'unsupported'};
	try {
		const pcm = decoder!.decodeFec!(packet);
		if (pcm == null || pcm.length < 2) return {status: 'failed'};
		return {status: 'recovered', pcm};
	} catch {
		return {status: 'failed'};
	}
}
let opusDecoderCtor: (new (rate: number, channels: number) => OpusDecoderLike) | null = null;
const receiveDecoders = new Map<string, OpusDecoderLike>();
/** Per-user receive volume: percent 0-200, default 100,
 * applied as real PCM gain to that speaker's frame before
 * the mix sum (never display-only). The renderer persists
 * the map and pushes it here on mount/join/change through
 * the 'receive-user-volume(s)' actions; main is the single
 * owner of the gain actually applied. */
export const DISCORD_RECEIVE_USER_VOLUME_DEFAULT = 100;
export const DISCORD_RECEIVE_USER_VOLUME_MAX = 200;
const receiveUserVolumes = new Map<string, number>();

export function normalizeDiscordReceiveUserVolume(percent: unknown): number {
	if (typeof percent !== 'number' || !Number.isFinite(percent)) {
		return DISCORD_RECEIVE_USER_VOLUME_DEFAULT;
	}
	return Math.max(0, Math.min(DISCORD_RECEIVE_USER_VOLUME_MAX, Math.round(percent)));
}

/** Gain multiplier for one user (1 = default/unity). */
export function discordReceiveUserGain(userId: string): number {
	return (receiveUserVolumes.get(userId) ?? DISCORD_RECEIVE_USER_VOLUME_DEFAULT) / 100;
}

/** Set one user's volume; returns the stored percent. A
 * default value removes the entry so state lists only
 * non-default volumes. Bounded like every per-user map. */
export function setDiscordReceiveUserVolume(userId: string, percent: unknown): number {
	const normalized = normalizeDiscordReceiveUserVolume(percent);
	if (normalized === DISCORD_RECEIVE_USER_VOLUME_DEFAULT) {
		receiveUserVolumes.delete(userId);
	} else {
		if (!receiveUserVolumes.has(userId)) pruneBoundedMap(receiveUserVolumes, RECEIVE_USER_MAP_CAP);
		receiveUserVolumes.set(userId, normalized);
	}
	return normalized;
}

/** Bulk sync from the renderer's persisted map: REPLACE, not
 * merge. The persisted map lists only non-default volumes, so
 * a user returned to 100% (entry removed), cleared storage or
 * a fresh renderer profile arrives as an absent entry — merging
 * kept main applying the old gain while every slider showed
 * 100%. A non-map reply changes nothing. Invalid ids/values are
 * dropped, never stored; returns how many entries were applied. */
export function setDiscordReceiveUserVolumes(volumes: unknown): number {
	if (volumes == null || typeof volumes !== 'object' || Array.isArray(volumes)) return 0;
	receiveUserVolumes.clear();
	let applied = 0;
	for (const [userId, percent] of Object.entries(volumes as Record<string, unknown>)) {
		if (!isSnowflake(userId)) continue;
		if (typeof percent !== 'number' || !Number.isFinite(percent)) continue;
		setDiscordReceiveUserVolume(userId, percent);
		applied += 1;
		if (applied >= RECEIVE_USER_MAP_CAP) break;
	}
	return applied;
}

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

/**
 * B-3 FEC/PLC, measured against the shipped decoder instead of
 * assumed. opusscript 0.1.1 `decode(buffer)` wraps a 3-argument
 * native `_decode(ptr, len, out)` with NO decode_fec parameter,
 * so in-band FEC is genuinely unreachable (counted unavailable
 * above; never faked by decoding the carrier twice). What the
 * wrapper DOES pass through is libopus PLC: a zero-length input
 * reaches opus_decode as a lost packet and returns real
 * pitch/LPC concealment (measured 2026-12-17 on opusscript
 * 0.1.1: empty decode -> 2880 stereo frames = 60 ms, the
 * wrapper's fixed max frame; first-20 ms RMS error vs the true
 * frame 1089 vs 6965 for silence and 12435 for repeating the
 * last frame, and the NEXT real packet also decoded closer
 * (3565 vs 6453) because decoder state advanced through the
 * gap instead of jumping it).
 *
 * Limits, honestly: the wrapper fixes the PLC request at 60 ms,
 * so one call covers up to 3 lost 20 ms frames and decoder
 * state advances 60 ms even for a 20 ms loss (measured above to
 * still beat not advancing it); a longer burst calls again.
 * PLC runs ONLY for declared loss, in decode order before the
 * packets behind the gap — never speculatively from the pacing
 * tick, where the packet may still arrive in order and an
 * advanced decoder would corrupt it. The tick keeps waveform
 * concealment for that undecided window.
 */
let opusPlcCapable: boolean | null = null;

/** Probe PLC on a THROWAWAY decoder (never a live speaker's:
 * an empty decode advances state). This proves ONLY that
 * empty-input decode is non-throwing and returns at least one
 * full 20 ms stereo frame — not concealment quality, which the
 * measurement above covers for the shipped opusscript and a
 * different decoder would need re-measured. */
export function probeOpusPlcCapability(
	ctor: (new (rate: number, channels: number) => OpusDecoderLike) | null | undefined,
): boolean {
	if (ctor == null) return false;
	let probe: OpusDecoderLike | null = null;
	try {
		probe = new ctor(48000, 2);
		return probe.decode(Buffer.alloc(0)).length >= 960 * 2 * 2;
	} catch {
		return false;
	} finally {
		try { probe?.delete(); } catch { /* throwaway */ }
	}
}

/** `frames` 20 ms frames of real libopus PLC from this speaker's
 * decoder, or null (no decoder / short or throwing output) so
 * the caller falls back to waveform concealment. Advances
 * decoder state through the gap even when the caller discards
 * credited frames the tick already played. */
export function decodeOpusPlcFrames(
	decoder: OpusDecoderLike | null | undefined,
	frames: number,
): Float32Array | null {
	if (decoder == null || !Number.isFinite(frames) || frames <= 0) return null;
	const wanted = Math.floor(frames);
	const out = new Float32Array(wanted * RECEIVE_FRAME_FRAMES * 2);
	let filled = 0;
	try {
		while (filled < wanted) {
			const pcm = decoder.decode(Buffer.alloc(0));
			const gotFrames = Math.floor(pcm.length / (RECEIVE_FRAME_FRAMES * 2 * 2));
			if (gotFrames <= 0) return null;
			const take = Math.min(gotFrames, wanted - filled);
			for (let i = 0; i < take * RECEIVE_FRAME_FRAMES * 2; i++) {
				out[filled * RECEIVE_FRAME_FRAMES * 2 + i] = pcm.readInt16LE(i * 2) / 32768;
			}
			filled += take;
		}
	} catch {
		return null;
	}
	return out;
}

/** Per-speaker queue cap. B6: the caps used to mismatch —
 * reorder could release 25 frames, the queue held 15, one tick
 * emitted 12, and stall debt past 12 was forgiven — so one
 * main-process stall discarded the same audio at three layers.
 * The queue now holds a full reorder release plus standing
 * depth, and tick debt is retained (below) instead of forgiven
 * at the per-tick cap. Drop-oldest past this cap is counted in
 * receiveQueueDroppedSamples. */
export const RECEIVE_QUEUE_CAP_FRAMES = 30; // 600 ms per speaker, drop oldest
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
export const RECEIVE_MAX_CATCHUP_FRAMES = 4; // 80 ms per tick: main-load bundle cap, debt retained
/** B6: schedule debt retained across ticks after a stall.
 * Debt past the per-tick catchup cap is retained only up to
 * the renderer ring's prebuffer (DISCORD_RECEIVE_JITTER_MS
 * 120 ms = 6 frames): repayment exists to restore that
 * standing fill, and every slot beyond it is timeline the
 * ring already rendered as underrun silence during the
 * stall. The old 50-frame (1 s) bound repaid far past the
 * ring's 320 ms capacity / 280 ms trim threshold, so a
 * ~400 ms main stall necessarily overflowed the ring and
 * discarded its oldest speech, then left standing ratcheted
 * near the trim threshold (.95 device: underrun 46,460,
 * overflow 22,588, trimmed 15,744 sample-frames, deferred
 * debt 109 frames). Debt beyond this bound is forgiven,
 * counted in receiveStallForgivenFrames; queued speaker
 * audio is not dropped with it — it stays in the 600 ms
 * per-speaker queue and plays at realtime rate (drift servo
 * drains the excess) instead of being discarded in the ring. */
export const RECEIVE_MAX_STALL_DEBT_FRAMES = 6; // 120 ms: renderer ring prebuffer
/** PLC: a missing frame repeats the last frame decaying; after
 * this many concealed frames the timeline continues as retained
 * explicit silence (retention bound below). The sink therefore always
 * receives a continuous 20 ms timeline for short gaps instead of
 * a compressed hole that underruns/reprebuffers the worklet. */
export const RECEIVE_PLC_FRAMES = 3;
/** Missing ticks a started speaker timeline is RETAINED as
 * explicit silence before dropping (500 ms). The old drop
 * after 3 PLC + 2 silence (100 ms) fired inside the reorder
 * window itself (30..200 ms wait + one packet interval,
 * inferred up to 60 ms for some speakers, not yet observed):
 * concealed credit died with the speaker, so declared loss
 * was concealed a second time in full, and every pause over
 * 100 ms re-ran onset prebuffer. Retention emits the same
 * silence keepalive would, but keeps credit/started/lastFrame.
 * This retention bound is the loss-ceiling tail named in
 * DISCORD_RECEIVE_LOSS_CEILING (retainedSilenceTicks). */
export const RECEIVE_SPEAKER_RETENTION_TICKS = 25;
/** Drift servo target standing depth (frames) per speaker. */
export const RECEIVE_TARGET_DEPTH_FRAMES = 2;

interface ReceiveSpeaker {
	/** Interleaved stereo samples not yet played. */
	buffer: Float32Array;
	lastFrame: Float32Array | null;
	/** Consecutive ticks with no real audio (PLC/silence progress). */
	missingTicks: number;
	/** Onset prebuffer: consumption starts only once this many
	 * frames stand queued (or the onset bound passes), so a
	 * packet arriving one tick late is absorbed by standing
	 * depth instead of forcing a PLC frame that lengthens the
	 * timeline (PLC + late real frame = 40 ms for 20 ms of
	 * speech, the crackle/drone cycle). Re-armed whenever the
	 * speaker timeline is dropped after its silence tail. */
	started: boolean;
	firstQueuedAtMs: number;
	/** B4 credit: PLC/silence frames the tick already emitted
	 * while this speaker's queue was empty (e.g. during the
	 * reorder wait). Declared loss inserts only
	 * lost - credit concealment frames, so a gap the tick
	 * already bridged is not lengthened twice and a gap it
	 * never saw (standing depth absorbed the wait) is not
	 * compressed. Capped at the reorder release size. */
	concealedCreditFrames: number;
	/** Largest decoded packet observed for this speaker as a
	 * ROUNDED 20 ms frame count (0 = nothing decoded yet;
	 * receivePacketFrames rounds and caps at 6, so 3 may be
	 * a 50 ms packet — sizing input, never 60 ms evidence).
	 * Onset depth, onset wait and servo target scale with it:
	 * a 2-frame prebuffer is satisfied by ONE 3-frame packet,
	 * so standing headroom was zero and the servo (target 2)
	 * time-compressed away any depth PLC had built. */
	maxPacketFrames: number;
	/** At least one packet of exactly 2880 samples/channel. */
	observedExact60msPacket: boolean;
	/** Episode-scoped copies of the two fields above for the
	 * state evidence counts: sizing (onset/servo) reads the
	 * retained maximum across an episode reset, evidence
	 * must not claim a packet length the new episode has not
	 * decoded. Restarted by resetReceiveHopCounters. */
	episodeMaxPacketFrames: number;
	episodeObservedExact60msPacket: boolean;
	/** missingTicks value at the last episode reset: the
	 * episode starved-run maximum counts only ticks starved
	 * after the boundary, while missingTicks itself (PLC
	 * step / retention drop) is behaviour and continues. */
	missingTicksBaseline: number;
	/** Monotonic queue time of the previous decoded packet
	 * and that packet's duration, for gap/excess counters. */
	lastQueuedMonoMs: number | null;
	lastPacketDurationMs: number;
	/** Consecutive excess>50ms arrivals for THIS speaker. */
	arrivalExcessStreak: number;
	/** Tick PLC frames emitted since the last RTP release,
	 * awaiting retrospective cause classification. */
	pendingTickPlcFrames: number;
}
/** Standing frames required before a speaker starts playing. */
export const RECEIVE_ONSET_PREBUFFER_FRAMES = 2;
/** Onset latency bound: a lone short utterance still plays. */
export const RECEIVE_ONSET_MAX_WAIT_MS = 40;

/** Packet-duration-aware jitter sizing, keyed to the rounded
 * maximum decoded length above. A 1-frame speaker keeps the
 * old numbers exactly; a speaker observed decoding 3-frame
 * packets prebuffers two packets (6 frames, reached when the
 * second packet lands), waits at most two packet intervals,
 * and the drift servo targets 5 standing frames instead of
 * draining to 2. The sizing input is a rounded frame count
 * for jitter policy only; the exact-length counters, not
 * this rounding, are the packet-duration evidence. */
export function receivePacketFrames(samplesPerChannel: number): number {
	if (!Number.isFinite(samplesPerChannel) || samplesPerChannel <= 0) return 1;
	return Math.min(6, Math.max(1, Math.round(samplesPerChannel / RECEIVE_FRAME_FRAMES)));
}
export function receiveOnsetPlan(packetFrames: number): {
	prebufferFrames: number; maxWaitMs: number; targetDepthFrames: number;
} {
	const pf = Math.min(6, Math.max(1, Math.floor(packetFrames) || 1));
	if (pf <= 1) return {prebufferFrames: RECEIVE_ONSET_PREBUFFER_FRAMES, maxWaitMs: RECEIVE_ONSET_MAX_WAIT_MS, targetDepthFrames: RECEIVE_TARGET_DEPTH_FRAMES};
	return {prebufferFrames: 2 * pf, maxWaitMs: pf * 40, targetDepthFrames: 2 * pf - 1};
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

/** B6 stall schedule for one tick firing `lateMs` behind:
 * frames to emit now (per-tick cap), debt frames retained for
 * the following ticks, and frames forgiven past the retained
 * bound. framesDue + retained + forgiven = every slot that
 * fell due; nothing is discarded uncounted. */
export function receiveStallSchedule(lateMs: number): {
	framesDue: number;
	retainedDebtFrames: number;
	forgivenFrames: number;
} {
	const totalDue =
		!Number.isFinite(lateMs) || lateMs < RECEIVE_TICK_MS
			? 1
			: 1 + Math.floor(lateMs / RECEIVE_TICK_MS);
	const framesDue = Math.min(RECEIVE_MAX_CATCHUP_FRAMES, totalDue);
	const debt = totalDue - framesDue;
	const retainedDebtFrames = Math.min(RECEIVE_MAX_STALL_DEBT_FRAMES, debt);
	return {framesDue, retainedDebtFrames, forgivenFrames: debt - retainedDebtFrames};
}

/**
 * Samples (per channel) to consume for one 20 ms output frame at a
 * given standing depth: gradual drift servo. Deep queues consume
 * slightly more (time-compress by resampling, max +5%), shallow
 * queues slightly less (stretch, max -2.5%), so clock drift is
 * absorbed inaudibly instead of by frame drops/repeats.
 */
export function receiveConsumeFrames(depthFrames: number, targetDepthFrames: number = RECEIVE_TARGET_DEPTH_FRAMES): number {
	// Deadband around the target: normal 20 ms jitter oscillates
	// depth 1-3 and must play bit-exact; only sustained drift
	// beyond the band is servoed, gradually.
	if (depthFrames > targetDepthFrames + 1) {
		const adjust = Math.min(48, Math.round((depthFrames - targetDepthFrames - 1) * 12));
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

/** One speculative tick-PLC frame: the last real frame repeated
 * under ONE continuous decay across all PLC steps, head
 * crossfaded from the previous end sample, final step faded
 * to zero. The old frame faded to zero EVERY frame then the
 * next step restarted at lastFrame[0]*0.49 — a click train
 * at 50 Hz on every pause tail (.88: ~2750 tick PLC frames).
 * Declared loss still uses libopus PLC at decode; this only
 * bridges a tick whose packet may yet arrive, so decoder
 * state must not advance here. */
export function plcFrame(lastFrame: Float32Array | null, step: number): Float32Array {
	const out = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	if (lastFrame == null || step >= RECEIVE_PLC_FRAMES) return out;
	const crossfade = 240; // 5 ms
	for (let frame = 0; frame < RECEIVE_FRAME_FRAMES; frame++) {
		const t = (step * RECEIVE_FRAME_FRAMES + frame) / RECEIVE_FRAME_FRAMES;
		let gain = Math.pow(0.55, t);
		if (step === RECEIVE_PLC_FRAMES - 1) gain *= 1 - frame / RECEIVE_FRAME_FRAMES;
		for (let ch = 0; ch < 2; ch++) {
			const repeated = (lastFrame[frame * 2 + ch] ?? 0) * gain;
			if (frame < crossfade) {
				const prevEnd = (lastFrame[(RECEIVE_FRAME_FRAMES - 1) * 2 + ch] ?? 0) *
					Math.pow(0.55, step);
				const a = frame / crossfade;
				out[frame * 2 + ch] = prevEnd * (1 - a) + repeated * a;
			} else {
				out[frame * 2 + ch] = repeated;
			}
		}
	}
	return out;
}

/** Tick concealment frame (.94): fade the previous end
 * sample to silence over 5 ms, then silence. A tick whose
 * packet has not arrived is undecided (DTX pause / late /
 * loss); repeating the last waveform (old plcFrame tick
 * use) droned and crackled on every DTX gap, which is most
 * gaps (retro DTX >> retro loss). Waveform/opus PLC now
 * runs only for seq-declared loss at decode. */
export function silenceFadeFrame(lastFrame: Float32Array | null, step: number): Float32Array {
	const out = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	if (lastFrame == null || step > 0) return out;
	const fade = 240; // 5 ms
	for (let frame = 0; frame < fade; frame++) {
		const gain = 1 - frame / fade;
		for (let ch = 0; ch < 2; ch++) {
			out[frame * 2 + ch] =
				(lastFrame[(RECEIVE_FRAME_FRAMES - 1) * 2 + ch] ?? 0) * gain * gain;
		}
	}
	return out;
}

/** Named receive-stall classification from counters alone:
 * tick dead = our wedge; tick alive + no RTP + speaking
 * users present = subscription/UDP dead; tick alive + no
 * RTP + nobody speaking = upstream silence (DTX/idle);
 * RTP flowing but sink stale = sink wedge. */
export function classifyReceiveStall(input: {
	readonly receiving: boolean;
	readonly lastRtpAgeMs: number | null;
	readonly lastTickAgeMs: number | null;
	readonly lastSinkAgeMs: number | null;
	readonly subscriptionsActive: number;
	readonly speakingUsers: number;
}): string {
	if (!input.receiving) return 'not-receiving';
	// Null ages are not-yet, never proof (06 re-audit stall
	// classification): no tick yet is not a wedge, RTP flowing
	// with no sink frame ever is not flowing, and no RTP ever
	// is not upstream silence after a flow.
	if (input.lastTickAgeMs == null) return 'tick-not-started';
	if (input.lastTickAgeMs > 1000) return 'tick-wedge';
	if (input.lastRtpAgeMs != null && input.lastRtpAgeMs <= 1000) {
		if (input.lastSinkAgeMs == null) return 'sink-not-started';
		return input.lastSinkAgeMs > 5000 ? 'sink-wedge' : 'flowing';
	}
	if (input.subscriptionsActive === 0) return 'no-subscription';
	if (input.speakingUsers > 0) return 'subscription-or-udp-dead';
	return input.lastRtpAgeMs == null ? 'no-rtp-yet' : 'upstream-silence';
}

/** Opus TOC (RFC 6716 section 3.1) of one decrypted packet:
 * config, code, frames per packet and per-frame duration.
 * This is the only place 60 ms-as-sender-frame (SILK config,
 * code 0, one 60 ms frame) is distinguishable from 3x20 ms
 * bundling (code 3, three 20 ms frames); decoded PCM length
 * is 2880 samples either way. Null on an empty packet. */
export function parseOpusToc(packet: Uint8Array): {
	config: number; code: number; frames: number; frameDurationMs: number;
} | null {
	if (packet.length === 0) return null;
	const toc = packet[0] ?? 0;
	const config = toc >> 3;
	const code = toc & 0x03;
	const durations = [
		10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 10, 20,
		2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20,
	];
	const frames = code === 0 ? 1 : code === 3 ? ((packet[1] ?? 0) & 0x3f) : 2;
	// RFC 6716: code 3 carries a frame-count byte M >= 1; a
	// missing/zero count is malformed, not a 0-frame packet
	// bucketed as code 3 + other + a duration.
	if (frames === 0) return null;
	return {config, code, frames, frameDurationMs: durations[config] ?? 0};
}

function noteReceiveOpusToc(packet: Uint8Array): void {
	receiveOpusTocPackets += 1;
	const toc = parseOpusToc(packet);
	if (toc == null) { receiveOpusTocUnparsed += 1; return; }
	if (toc.code === 0) receiveOpusCode0 += 1;
	else if (toc.code === 1) receiveOpusCode1 += 1;
	else if (toc.code === 2) receiveOpusCode2 += 1;
	else receiveOpusCode3 += 1;
	if (toc.frames === 1) receiveOpusFramesPerPacket1 += 1;
	else if (toc.frames === 2) receiveOpusFramesPerPacket2 += 1;
	else if (toc.frames === 3) receiveOpusFramesPerPacket3 += 1;
	else receiveOpusFramesPerPacketOther += 1;
	if (toc.frameDurationMs === 20) receiveOpusFrameDuration20Count += 1;
	else if (toc.frameDurationMs === 60) receiveOpusFrameDuration60Count += 1;
	else receiveOpusFrameDurationOtherCount += 1;
}

/** One RTP release for a known speaker, BEFORE its packets
 * decode/queue: classify the tick PLC emitted while waiting
 * for it (DTX timestamp jump / declared loss / contiguous =
 * merely late). Counting only; concealment is unchanged. A speaker
 * already dropped after retention has no timeline to mark;
 * its pending PLC was counted unresolved at the drop. */
export function noteReceiveRtpRelease(
	userId: string,
	release: {readonly dtxGapFrames: number; readonly lostFrames: number; readonly packets: ReadonlyArray<unknown>},
): void {
	if (release.dtxGapFrames > 0) receiveDtxGapEvents += 1;
	const speaker = receiveSpeakers.get(userId);
	if (speaker == null || release.packets.length === 0) return;
	if (speaker.pendingTickPlcFrames > 0) {
		if (release.dtxGapFrames > 0) receiveTickPlcRetroDtxFrames += speaker.pendingTickPlcFrames;
		else if (release.lostFrames > 0) receiveTickPlcRetroLossFrames += speaker.pendingTickPlcFrames;
		else receiveTickPlcRetroContiguousFrames += speaker.pendingTickPlcFrames;
		speaker.pendingTickPlcFrames = 0;
	}
}

/**
 * B-6: mandatory per-speaker sanitize + clip BEFORE the mix
 * sum. One speaker's anomaly must never reach other speakers:
 * before this, a single NaN sample poisoned the whole mix
 * (soft-knee of NaN is NaN) and a hot speaker (decode fault,
 * 200% user volume) drove the shared limiter for everyone.
 * Non-finite samples become 0, finite samples are gained then
 * hard-clipped to [-1, 1]; peak is post-gain pre-clip so the
 * diagnostic shows the anomaly magnitude the clip removed.
 * Every speaker frame — real, PLC, gain 0 included — passes
 * through here; there is no bypass path into the mix.
 */
export interface SanitizedSpeakerFrame {
	readonly samples: Float32Array;
	readonly peak: number;
	readonly nonFiniteSamples: number;
	readonly clippedSamples: number;
}
export function sanitizeReceiveSpeakerFrame(
	frame: Float32Array,
	gain: number,
): SanitizedSpeakerFrame {
	const samples = new Float32Array(frame.length);
	const safeGain = Number.isFinite(gain) ? gain : 0;
	let peak = 0;
	let nonFiniteSamples = 0;
	let clippedSamples = 0;
	for (let i = 0; i < frame.length; i++) {
		const raw = frame[i] ?? 0;
		if (!Number.isFinite(raw)) {
			nonFiniteSamples += 1;
			continue;
		}
		const gained = raw * safeGain;
		const magnitude = Math.abs(gained);
		if (magnitude > peak) peak = magnitude;
		if (magnitude > 1) {
			clippedSamples += 1;
			samples[i] = Math.sign(gained);
		} else {
			samples[i] = gained;
		}
	}
	return {samples, peak, nonFiniteSamples, clippedSamples};
}

/** Mix one 20 ms frame from every speaker; null when no speaker
 * timeline remains (all dropped after their silence tails). */
/** A speaker timeline ending without a next release (tail
 * drop, eviction, deafen/teardown clear) leaves its pending
 * tick PLC unclassifiable: count it unresolved exactly once
 * so retro + pending always sums to tick PLC. */
function flushPendingTickPlc(speaker: ReceiveSpeaker | undefined): void {
	if (speaker == null) return;
	receiveTickPlcRetroUnresolvedFrames += speaker.pendingTickPlcFrames;
	speaker.pendingTickPlcFrames = 0;
}
function flushAllPendingTickPlc(): void {
	for (const speaker of receiveSpeakers.values()) flushPendingTickPlc(speaker);
}

/** Drop every speaker timeline (deafen / teardown): pending
 * tick PLC counts unresolved and queued PCM counts as queue-
 * dropped samples instead of vanishing from every counter
 * (carryover-queued PCM dropped in a later episode is named
 * by the carryover term it was inherited under). */
function clearReceiveSpeakersCounted(): void {
	flushAllPendingTickPlc();
	for (const speaker of receiveSpeakers.values()) {
		receiveQueueDroppedSamples += speaker.buffer.length;
	}
	receiveSpeakers.clear();
}

function mixOneReceiveFrame(nowMs: number = Date.now()): {frame: Float32Array; real: boolean} | null {
	const mix = new Float32Array(RECEIVE_FRAME_FRAMES * 2);
	let any = false;
	let anyReal = false;
	for (const [userId, speaker] of receiveSpeakers) {
		const availableFrames = Math.floor(speaker.buffer.length / 2);
		const onset = receiveOnsetPlan(speaker.maxPacketFrames);
		if (
			!speaker.started &&
			availableFrames < onset.prebufferFrames * RECEIVE_FRAME_FRAMES &&
			nowMs - speaker.firstQueuedAtMs < onset.maxWaitMs
		) {
			receiveOnsetSilenceFrames += 1;
			// Prebuffering: contribute silence this tick (not a
			// real/proof frame) while standing depth builds.
			any = true;
			continue;
		}
		speaker.started = true;
		let frame: Float32Array;
		let speakerReal = true;
		if (availableFrames >= RECEIVE_FRAME_FRAMES / 2) {
			// Real audio: consume per drift servo (stretch a short
			// remainder up to a full frame instead of holing).
			const depth = availableFrames / RECEIVE_FRAME_FRAMES;
			const consume = Math.min(availableFrames, receiveConsumeFrames(depth, onset.targetDepthFrames));
			frame = resampleStereoToFrame(speaker.buffer, consume);
			// View, not copy: slice copied the whole standing
			// queue every frame on the main thread.
			speaker.buffer = speaker.buffer.subarray(consume * 2);
			// B-6: the PLC source is stored sanitized (pre-gain),
			// so a NaN/hot frame cannot re-enter via concealment;
			// counting happens once, at the mix sanitize below.
			speaker.lastFrame = sanitizeReceiveSpeakerFrame(frame, 1).samples;
			speaker.missingTicks = 0;
		} else {
			// B-6 per-speaker underrun: a started timeline whose
			// queue is empty/short at the tick. Onset prebuffer
			// above is not an underrun (timeline not started).
			// Underrun = starved ticks that still expected audio
			// (the PLC span); retained silence after it is a pause,
			// counted separately, never as more underruns.
			if (speaker.missingTicks === 0) receiveUnderrunEpisodes += 1;
			if (speaker.missingTicks < RECEIVE_PLC_FRAMES) {
				speakerDiagnostics(userId).underrunFrames += 1;
			} else {
				receiveSpeakerSilenceFrames += 1;
				speakerReal = false;
			}
			// Missing/short: keep the 20 ms timeline with PLC then
			// explicit silence; drop the speaker only after the
			// silence tail so a resumed packet lands on-timeline.
			if (availableFrames > 0) {
				// A sub-half-frame remainder is stretched into the
				// PLC frame head rather than discarded.
				frame = silenceFadeFrame(speaker.lastFrame, speaker.missingTicks);
				const head = resampleStereoToFrame(speaker.buffer, availableFrames);
				for (let i = 0; i < frame.length; i++) frame[i] = (frame[i] ?? 0) * 0.5 + (head[i] ?? 0) * 0.5;
				speaker.buffer = new Float32Array(0);
			} else {
				frame = silenceFadeFrame(speaker.lastFrame, speaker.missingTicks);
			}
			// Two concealment layers, one timeline: this tick
			// waveform PLC covers the undecided reorder window;
			// declared loss later runs libopus PLC at decode
			// (B-3), credited by concealedCreditFrames below so
			// a slot the tick already played is generated for
			// decoder state but never lengthened a second time.
			if (speaker.missingTicks < RECEIVE_PLC_FRAMES) {
				receivedPlcFrames += 1;
				receiveTickPlcFrames += 1;
				receiveTickSilenceFadeFrames += 1;
				speaker.pendingTickPlcFrames += 1;
				if (speaker.missingTicks === RECEIVE_PLC_FRAMES - 1) receiveTickPlcTailFrames += 1;
			}
			// B4: this PLC/silence frame already bridges one
			// timeline slot; credit it against a later declared
			// loss so insertion does not double-conceal.
			speaker.concealedCreditFrames = Math.min(25, speaker.concealedCreditFrames + 1);
			// A run starting after the reset counts from zero:
			// the baseline only offsets a run that was already
			// starving at the boundary.
			if (speaker.missingTicks === 0) speaker.missingTicksBaseline = 0;
			speaker.missingTicks += 1;
			const episodeMissingTicks = speaker.missingTicks - speaker.missingTicksBaseline;
			if (episodeMissingTicks > receiveMaxMissingTicks) {
				receiveMaxMissingTicks = episodeMissingTicks;
			}
			if (speaker.missingTicks > RECEIVE_SPEAKER_RETENTION_TICKS) {
				receiveSpeakerTailDrops += 1;
				flushPendingTickPlc(speaker);
				receiveSpeakers.delete(userId);
				continue;
			}
		}
		any = true;
		if (speakerReal) anyReal = true;
		// B-6 mandatory: per-user volume gain, non-finite
		// zeroing and [-1, 1] clip all happen per speaker
		// BEFORE the mix sum (PLC frames included: lastFrame
		// is stored pre-gain), so one speaker's NaN/hot frame
		// is isolated to that speaker and counted by name.
		const sanitized = sanitizeReceiveSpeakerFrame(frame, discordReceiveUserGain(userId));
		const diagnostics = speakerDiagnostics(userId);
		if (sanitized.peak > diagnostics.peak) diagnostics.peak = sanitized.peak;
		diagnostics.nonFiniteSamples += sanitized.nonFiniteSamples;
		diagnostics.clippedSamples += sanitized.clippedSamples;
		receiveSanitizedNonFiniteTotal += sanitized.nonFiniteSamples;
		receiveSanitizedClippedTotal += sanitized.clippedSamples;
		for (let i = 0; i < mix.length; i++) {
			mix[i] = (mix[i] ?? 0) + (sanitized.samples[i] ?? 0);
		}
	}
	if (!any) return null;
	// Soft-knee limiter: below 0.8 unchanged (single-speaker
	// level/volume proof exact), above compresses toward 1.0
	// instead of hard-clipping multi-speaker sums into crackle.
	for (let i = 0; i < mix.length; i++) { const v = mix[i] ?? 0; const a = Math.abs(v); mix[i] = a <= 0.8 ? v : Math.sign(v) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2)); }
	return {frame: mix, real: anyReal};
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
	lastReceiveTickAtMs = Date.now();
	if (discordBotDeafened()) {
		// Drop queued receive audio instead of playing it out
		// after a server/self deafen lands mid-utterance.
		clearReceiveSpeakersCounted();
		receiveKeepaliveArmed = false;
		if (receiveTickTimer != null) clearInterval(receiveTickTimer);
		receiveTickTimer = null;
		receiveNextTickAtMs = 0;
		receiveStallForgivenCarryoverBaseline = 0;
		receivePrevRetainedDebtFrames = 0;
		return;
	}
	const now = Date.now();
	// Repay schedule debt: a tick delayed by a main-process stall
	// emits every frame that fell due meanwhile as ONE chunk, so
	// the renderer ring refills immediately instead of starving at
	// zero standing fill while the backlog drains at realtime
	// rate here. Debt beyond the cap is forgiven (the per-speaker
	// queue cap already dropped the oldest audio).
	const schedule = receiveStallSchedule(now - receiveNextTickAtMs);
	const framesDue = schedule.framesDue;
	// Forgiven slots already due at an episode reset belong
	// to the old episode: subtract that baseline once.
	receiveStallForgivenFrames += Math.max(
		0, schedule.forgivenFrames - receiveStallForgivenCarryoverBaseline);
	receiveStallForgivenCarryoverBaseline = 0;
	if (framesDue > 1) { receiveCatchupExtraFrames += framesDue - 1; receiveTickCatchupTicks += 1; }
	// Count each deferred frame once: retained debt is a
	// level repaid over ticks, summing it per tick would
	// multiply-count the same frames.
	if (schedule.retainedDebtFrames > receivePrevRetainedDebtFrames) {
		receiveTickDeferredFrames += schedule.retainedDebtFrames - receivePrevRetainedDebtFrames;
	}
	receivePrevRetainedDebtFrames = schedule.retainedDebtFrames;
	receiveNextTickAtMs += (framesDue + schedule.forgivenFrames) * RECEIVE_TICK_MS;
	// Retained debt keeps the schedule behind `now`, so the
	// following ticks keep repaying it in catchup bursts
	// instead of the old reset forgiving every slot past the
	// per-tick cap (timeline compression after every stall).
	if (schedule.retainedDebtFrames === 0 && receiveNextTickAtMs <= now) {
		receiveNextTickAtMs = now + RECEIVE_TICK_MS;
	}
	const frames: Array<Float32Array> = [];
	let realFrames = 0;
	receiveTickFrames += framesDue;
	try {
		for (let i = 0; i < framesDue; i++) {
			const mixed = mixOneReceiveFrame(now);
			if (mixed == null) break;
			frames.push(mixed.frame);
			// Onset-prebuffer silence is timeline, not proof.
			if (mixed.real) realFrames += 1;
		}
	} catch (error) {
		// Mix failure: frames already consumed from speaker
		// queues count sink-dropped by name instead of an
		// uncaught interval exception with the audio vanished.
		if (realFrames > 0) receiveSinkDroppedFrames += realFrames;
		receiveDeliverErrors += 1;
		noteReceiveSinkFailure(
			`Discord受信のミックスでエラーが発生しました: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	if (frames.length < framesDue && receiveKeepaliveArmed) {
		// Silence keepalive (chosen over removing the worklet
		// reprime): while receiving, main keeps emitting the
		// 20 ms timeline as silence between utterances so the
		// renderer ring stays primed at its standing fill. The
		// alternative (never reprime + 60 ms prebuffer) leaves
		// the ring at zero standing fill after every gap, so
		// each later IPC/network jitter underruns again; a
		// continuous timeline is also the same contract the
		// tick PLC tail already provides inside an utterance.
		// Keepalive silence is counted separately and never as
		// sink/proof frames (see below and the renderer, which
		// does not count all-zero chunks as proof either).
		while (frames.length < framesDue) {
			frames.push(new Float32Array(RECEIVE_FRAME_FRAMES * 2));
			receiveSilenceKeepaliveFrames += 1;
		}
	}
	if (frames.length === 0) {
		if (receiveTickTimer != null) clearInterval(receiveTickTimer);
		receiveTickTimer = null;
		receiveNextTickAtMs = 0;
		receiveStallForgivenCarryoverBaseline = 0;
		receivePrevRetainedDebtFrames = 0;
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
		// Pure keepalive silence names nothing: it retries every
		// tick and the first real frame names a missing sink.
		if (realFrames > 0) {
			// Mixed frames were already consumed from speaker
			// queues: count the discard, never replay stale.
			receiveSinkDroppedFrames += realFrames;
			noteReceiveSinkFailure(
				'Discord受信の再生sinkが接続されていません。アプリ画面を開いて出力デバイスを確認してください。',
			);
		}
		return;
	}
	try {
		const delivered = receivePcmSink(chunk);
		if (delivered === false) {
			if (realFrames > 0) {
				receiveSinkDroppedFrames += realFrames;
				noteReceiveSinkFailure(
					'Discord受信音声を再生画面へ届けられませんでした。アプリ画面を開いて出力デバイスを確認してください。',
				);
			}
			return;
		}
		// Only real (speech/PLC/silence-tail) frames count as
		// sink delivery; keepalive silence must not inflate the
		// playback proof or the delivered-bytes diagnostic.
		receiveSinkFrames += realFrames;
		// s16-equivalent bytes, matching the pre-proof scale.
		receivedPcmBytes += realFrames * RECEIVE_FRAME_FRAMES * 2 * 2;
		if (realFrames > 0) lastReceiveSinkAtMs = Date.now();
		// Successful real delivery clears a transient sink
		// failure; playback proof itself still requires the
		// renderer worklet report, so this cannot fake proof.
		if (realFrames > 0) receivePlaybackError = null;
	} catch (error) {
		// Playback sink failure must not break the voice
		// connection, but it must be named in state. Keepalive
		// silence alone does not name it (see above).
		if (realFrames > 0) {
			receiveSinkDroppedFrames += realFrames;
			noteReceiveSinkFailure(
				`Discord受信の再生sinkでエラーが発生しました: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/** Silence keepalive armed while receiving (set on receiving
 * start and on first queued audio; cleared by every receive
 * teardown via clearReceiveDecoders / deafen). */
let receiveKeepaliveArmed = false;

function ensureReceiveTick(): void {
	if (receiveTickTimer == null && (receiveSpeakers.size > 0 || receiveKeepaliveArmed)) {
		try {
			receiveNextTickAtMs = Date.now() + RECEIVE_TICK_MS;
			receiveTickTimer = setInterval(receiveTick, RECEIVE_TICK_MS);
		} catch {
			// Timer creation failed: the queued packet stays
			// counted/queued and the next queue retries arming.
			receiveTickTimer = null;
			receiveDeliverErrors += 1;
		}
	}
}

/** Hard cap on simultaneous receive timelines (voice participants
 * are far below this; the cap only stops unbounded growth from
 * SSRC/user churn). Oldest timeline is evicted first. */
export const RECEIVE_MAX_SPEAKERS = 128;

/** Queue one decoded packet (any frame size) for paced mixing.
 * The per-speaker queue is bounded (drop-oldest at
 * RECEIVE_QUEUE_CAP_FRAMES) so a stalled tick cannot accumulate
 * unbounded audio. `fecRecovered` queues FEC-recovered PCM: it
 * counts as a queued packet (the decoded equation's queued
 * term) but is NOT a decoded packet, so it moves neither the
 * decoded-length buckets, per-speaker decoded diagnostics,
 * decoded-bytes proof, arrival-gap/excess evidence nor the
 * UDP-to-queue stage evidence — counting it there inflated
 * every one of those denominators/numerators by one per FEC
 * recovery and reset the carrier packet's arrival anchor.
 * Accounting order is exception-exact: every allocation that
 * can throw happens before the buffer assignment and before
 * any counter for this packet moves, so a throw leaves the
 * packet wholly unqueued for the caller to count in its named
 * failure term (queueFailed / FEC skipped), never half-counted
 * in the evidence and missing from the queue (or vice versa). */
export function queueReceivedPcm(
	userId: string,
	samples: Float32Array,
	options?: {readonly fecRecovered?: boolean},
): boolean {
	const fecRecovered = options?.fecRecovered === true;
	// Deafened Bot: never queue receive audio for playback,
	// even from a stream that outlived the deafen update.
	// Proof reads 'deafened', distinct from stall/failure.
	// FEC PCM is not a decoded packet: its deafened drop is
	// the FEC frame's skipped term, counted by the caller.
	if (discordBotDeafened()) {
		if (!fecRecovered) receiveQueueDeafenedDroppedPackets += 1;
		return false;
	}
	let speaker = receiveSpeakers.get(userId);
	if (speaker == null) {
		while (receiveSpeakers.size >= RECEIVE_MAX_SPEAKERS) {
			const oldest = receiveSpeakers.keys().next().value as string;
			receiveQueueDroppedSamples += receiveSpeakers.get(oldest)?.buffer.length ?? 0;
			receiveSpeakerEvictions += 1;
			flushPendingTickPlc(receiveSpeakers.get(oldest));
			receiveSpeakers.delete(oldest);
		}
		speaker = {buffer: new Float32Array(0), lastFrame: null, missingTicks: 0, started: false, firstQueuedAtMs: Date.now(), concealedCreditFrames: 0, maxPacketFrames: 0, observedExact60msPacket: false, episodeMaxPacketFrames: 0, episodeObservedExact60msPacket: false, missingTicksBaseline: 0, lastQueuedMonoMs: null, lastPacketDurationMs: 0, arrivalExcessStreak: 0, pendingTickPlcFrames: 0};
		receiveSpeakers.set(userId, speaker);
	} else {
		// Real decoded audio ends the gap the tick PLC bridged:
		// its credit must not offset a later, unrelated
		// declared loss (that compressed the later gap by the
		// credited frames). Declared-loss concealment runs
		// before the behind-gap packets decode, so credit for
		// the current gap is still intact when it is applied.
		speaker.concealedCreditFrames = 0;
		// LRU touch: actively speaking users are evicted last.
		receiveSpeakers.delete(userId);
		receiveSpeakers.set(userId, speaker);
	}
	// Capture arrival evidence inputs before the append (the
	// append itself fills the queue the empty-at-arrival test
	// reads); counters move only after the append succeeds.
	const queuedMonoMs = performance.now();
	const prevQueuedMonoMs = speaker.lastQueuedMonoMs;
	const prevPacketDurationMs = speaker.lastPacketDurationMs;
	const queueWasEmpty = speaker.buffer.length === 0;
	const deliveringUdpMonoMs = receiveDeliveringUdpMonoMs;
	const capSamples = RECEIVE_QUEUE_CAP_FRAMES * RECEIVE_FRAME_FRAMES * 2;
	let nextBuffer: Float32Array;
	let droppedSamples = 0;
	if (speaker.buffer.length === 0 && samples.length <= capSamples) {
		// No quadratic concat copy on the common empty-queue path.
		nextBuffer = samples;
	} else {
		const joined = new Float32Array(speaker.buffer.length + samples.length);
		joined.set(speaker.buffer);
		joined.set(samples, speaker.buffer.length);
		if (joined.length > capSamples) {
			droppedSamples = joined.length - capSamples;
			nextBuffer = joined.slice(joined.length - capSamples);
		} else {
			nextBuffer = joined;
		}
	}
	speaker.buffer = nextBuffer;
	receiveQueueDroppedSamples += droppedSamples;
	receiveQueuedPackets += 1;
	if (!fecRecovered) {
		decodedPcmBytes += samples.length * 2;
		lastDecodedPcmAtMs = Date.now();
		const samplesPerChannel = Math.floor(samples.length / 2);
		const pf = receivePacketFrames(samplesPerChannel);
		if (pf > speaker.maxPacketFrames) speaker.maxPacketFrames = pf;
		if (pf > speaker.episodeMaxPacketFrames) speaker.episodeMaxPacketFrames = pf;
		receiveDecodedFrames20ms += samplesPerChannel / RECEIVE_FRAME_FRAMES;
		// Exact decoded-length buckets: the evidence channel
		// for the inferred 60 ms claim. Never bucket by the
		// rounded sizing value — that counted a 10 ms packet
		// as 20 ms and would manufacture the very duration
		// distribution under test.
		if (samplesPerChannel < RECEIVE_FRAME_FRAMES) receivePacketsUnder20ms += 1;
		else if (samplesPerChannel === RECEIVE_FRAME_FRAMES) receivePackets20ms += 1;
		else if (samplesPerChannel === RECEIVE_FRAME_FRAMES * 2) receivePackets40ms += 1;
		else if (samplesPerChannel === RECEIVE_FRAME_FRAMES * 3) receivePackets60ms += 1;
		else if (samplesPerChannel > RECEIVE_FRAME_FRAMES * 3) receivePacketsOver60ms += 1;
		else receivePacketsOtherDuration += 1;
		const diag = speakerDiagnostics(userId);
		diag.decodedPackets += 1;
		if (samplesPerChannel === RECEIVE_FRAME_FRAMES * 3) {
			diag.decodedPackets60ms += 1;
			speaker.observedExact60msPacket = true;
			speaker.episodeObservedExact60msPacket = true;
		}
		if (pf > diag.roundedMaxPacketFrames) diag.roundedMaxPacketFrames = pf;
		if (deliveringUdpMonoMs != null) {
			const stageMs = queuedMonoMs - deliveringUdpMonoMs;
			receiveUdpToQueueMeasured += 1;
			if (stageMs > 20) receiveUdpToQueueOver20Count += 1;
			if (stageMs > 50) receiveUdpToQueueOver50Count += 1;
		}
		// Standing depth at arrival: an empty queue on most
		// packets means no jitter headroom existed to absorb
		// anything (sparse DTX sender), distinct from a deep
		// queue the tick failed to drain. Denominator is
		// receiveArrivalGapsMeasured (same predecessor rule).
		if (prevQueuedMonoMs != null && queueWasEmpty) {
			receiveQueueEmptyAtArrivalPackets += 1;
		}
		if (prevQueuedMonoMs != null) {
			receiveArrivalGapsMeasured += 1;
			// Monotonic, not wall clock: a clock step must not
			// manufacture or erase a queue gap. Excess subtracts
			// the PRECEDING packet's duration (cadence), so a
			// 160 ms gap after a 60 ms packet (100 ms excess) is
			// distinguishable from one after a 20 ms packet
			// (140 ms excess); cause remains unnamed either way.
			const gapMs = queuedMonoMs - prevQueuedMonoMs;
			const excessMs = gapMs - prevPacketDurationMs;
			if (gapMs > 100) receiveArrivalGapsOver100Ms += 1;
			if (gapMs > 300) receiveArrivalGapsOver300Ms += 1;
			if (excessMs > 20) receiveArrivalGapExcessOver20Ms += 1;
			if (excessMs > 50) receiveArrivalGapExcessOver50Ms += 1;
			if (excessMs > 100) receiveArrivalGapExcessOver100Ms += 1;
			if (excessMs > 300) receiveArrivalGapExcessOver300Ms += 1;
			if (excessMs > receiveArrivalGapExcessMaxMs) receiveArrivalGapExcessMaxMs = excessMs;
			// Per-speaker streak: a global counter would let
			// interleaved speakers reset/extend each other. The
			// current-streak state field derives from these.
			if (excessMs > 50) {
				speaker.arrivalExcessStreak += 1;
				if (speaker.arrivalExcessStreak > receiveArrivalExcessStreakMax) {
					receiveArrivalExcessStreakMax = speaker.arrivalExcessStreak;
				}
			} else {
				speaker.arrivalExcessStreak = 0;
			}
		}
		speaker.lastQueuedMonoMs = queuedMonoMs;
		speaker.lastPacketDurationMs = samplesPerChannel / 48;
	}
	speaker.missingTicks = 0;
	receiveKeepaliveArmed = true;
	ensureReceiveTick();
	return true;
}

/** Queued (not yet played) samples for one speaker; diagnostics/tests. */
export function receiveSpeakerQueuedSamples(userId: string): number {
	return receiveSpeakers.get(userId)?.buffer.length ?? 0;
}

/**
 * B4: insert concealment for declared-lost frames at their
 * exact queue position, BEFORE the packets behind the gap are
 * delivered/decoded. The old design inserted nothing and
 * claimed the pacing tick's PLC had already bridged the gap;
 * that is only true when the queue ran empty during the
 * reorder wait. With standing depth (onset prebuffer / servo
 * target) the tick played queued real frames during the wait,
 * emitted no PLC, and the lost 20 ms simply vanished —
 * timeline compression per lost packet, plus a decoder-state
 * discontinuity. A loss burst declared at the reorder cap
 * never waited at all, so nothing bridged it either.
 *
 * Inserted = lost - concealedCreditFrames (PLC/silence the
 * tick already emitted for this speaker), so the total
 * bridged slots always equals the declared loss: never
 * compressed, never double-concealed. Concealment is PLC
 * decay from the last real frame, then silence; it is not
 * decoded audio, so decodedPcmBytes/lastDecodedPcmAtMs (the
 * decode hop counters) do not move. Returns frames inserted.
 */
export interface ReceiveLossConcealmentPlan {
	/** PLC frames inserted into the queue now. */
	readonly inserted: number;
	/** Frames the tick already bridged (credit offset). */
	readonly credited: number;
	/** Last lost frame held for FEC recovery from the next
	 * packet (0 or 1); the caller must arm a FEC token so
	 * the frame ends recovered, PLC, or skipped — never
	 * silently missing from the timeline. */
	readonly deferred: number;
	/** Lost frames not covered by credit (inserted+deferred). */
	readonly remaining: number;
	/** Lost frames counted concealment-skipped by the plan
	 * itself (deafened, or an exception before insertion):
	 * inserted + credited + deferred + skipped = lost, so a
	 * caller never adds a second skipped term for them. */
	readonly skipped: number;
}

export function planReceiveLossConcealment(
	userId: string,
	lostFrames: number,
	deferLastFrameForFec: boolean,
): ReceiveLossConcealmentPlan {
	if (!Number.isFinite(lostFrames) || lostFrames <= 0) {
		return {inserted: 0, credited: 0, deferred: 0, remaining: 0, skipped: 0};
	}
	const lost = Math.floor(lostFrames);
	if (discordBotDeafened()) {
		receiveLossConcealmentSkippedFrames += lost;
		return {inserted: 0, credited: 0, deferred: 0, remaining: 0, skipped: lost};
	}
	// Exception-exact: allocations and PLC generation happen
	// before any counter/credit for this gap moves, so a throw
	// counts the whole gap skipped exactly once (credit stays
	// for a later gap) instead of credited + a caller-added
	// full-lost skipped term double-counting the credited part.
	try {
		let speaker = receiveSpeakers.get(userId);
		if (speaker == null) {
			while (receiveSpeakers.size >= RECEIVE_MAX_SPEAKERS) {
				const oldest = receiveSpeakers.keys().next().value as string;
				receiveQueueDroppedSamples += receiveSpeakers.get(oldest)?.buffer.length ?? 0;
				receiveSpeakerEvictions += 1;
				flushPendingTickPlc(receiveSpeakers.get(oldest));
				receiveSpeakers.delete(oldest);
			}
			// The timeline is already established (packets were
			// lost from it): no onset prebuffer silence in front
			// of the concealment, which would lengthen the gap.
			speaker = {
				buffer: new Float32Array(0),
				lastFrame: null,
				missingTicks: 0,
				started: true,
				firstQueuedAtMs: Date.now(),
				concealedCreditFrames: 0,
				maxPacketFrames: 0,
				observedExact60msPacket: false,
				episodeMaxPacketFrames: 0,
				episodeObservedExact60msPacket: false,
				missingTicksBaseline: 0,
				lastQueuedMonoMs: null,
				lastPacketDurationMs: 0,
				arrivalExcessStreak: 0,
				pendingTickPlcFrames: 0,
			};
			receiveSpeakers.set(userId, speaker);
		}
		const credited = Math.min(speaker.concealedCreditFrames, lost);
		const remaining = lost - credited;
		// Only the LAST lost frame is recoverable from the next
		// packet's in-band FEC; earlier frames conceal now, in
		// order, so a FEC success lands at its exact position.
		const deferred = deferLastFrameForFec && remaining > 0 ? 1 : 0;
		const inserted = remaining - deferred;
		// B-3: declared loss runs the speaker decoder's real libopus
		// PLC in decode order (the packets behind the gap have not
		// decoded yet). Credited frames are generated too and then
		// discarded — the tick already played those slots, but the
		// decoder state must still advance through them or the next
		// real packet decodes across a state jump. The deferred FEC
		// frame is excluded: FEC decode owns that slot. No capable
		// decoder (not subscribed yet / probe failed / PLC threw) =
		// waveform fallback, counted by name.
		const plcWanted = credited + inserted;
		const opusPlc =
			plcWanted > 0 && opusPlcCapable !== false
				? decodeOpusPlcFrames(receiveDecoders.get(userId), plcWanted)
				: null;
		let nextBuffer: Float32Array | null = null;
		let droppedSamples = 0;
		if (inserted > 0) {
			const concealment =
				opusPlc != null
					? opusPlc.slice(credited * RECEIVE_FRAME_FRAMES * 2)
					: new Float32Array(inserted * RECEIVE_FRAME_FRAMES * 2);
			if (opusPlc == null) {
				for (let step = 0; step < inserted; step++) {
					concealment.set(
						plcFrame(speaker.lastFrame, step),
						step * RECEIVE_FRAME_FRAMES * 2,
					);
				}
			}
			const joined = new Float32Array(speaker.buffer.length + concealment.length);
			joined.set(speaker.buffer);
			joined.set(concealment, speaker.buffer.length);
			const capSamples = RECEIVE_QUEUE_CAP_FRAMES * RECEIVE_FRAME_FRAMES * 2;
			if (joined.length > capSamples) {
				droppedSamples = joined.length - capSamples;
				nextBuffer = joined.slice(joined.length - capSamples);
			} else {
				nextBuffer = joined;
			}
		}
		// Point of no throw: apply credit, buffer and counters.
		speaker.concealedCreditFrames -= credited;
		// Credited term of the declared-loss equation: counted
		// when applied, including credit earned before an
		// episode reset and applied after it.
		receiveLossConcealmentCreditedFrames += credited;
		// Inserted frames only: credited frames advanced decoder
		// state but were never played, so they are not PLC output.
		if (opusPlc != null) receiveOpusPlcFrames += inserted;
		else if (inserted > 0) receiveOpusPlcFallbackFrames += inserted;
		if (nextBuffer != null) {
			speaker.buffer = nextBuffer;
			receiveQueueDroppedSamples += droppedSamples;
			receiveLossConcealmentFrames += inserted;
			receivedPlcFrames += inserted;
			receiveDeclaredLossPlcFrames += inserted;
			speaker.missingTicks = 0;
			receiveKeepaliveArmed = true;
			ensureReceiveTick();
		}
		return {inserted, credited, deferred, remaining, skipped: 0};
	} catch {
		receiveLossConcealmentSkippedFrames += lost;
		receiveDeliverErrors += 1;
		return {inserted: 0, credited: 0, deferred: 0, remaining: 0, skipped: lost};
	}
}

export function queueReceiveLossConcealment(userId: string, lostFrames: number): number {
	return planReceiveLossConcealment(userId, lostFrames, false).inserted;
}

/**
 * Pending FEC recovery: one deferred last-lost frame per
 * user, awaiting the next data packet (its FEC carrier).
 * The library emits stream data synchronously from the UDP
 * handler, so the carrier normally consumes the token inside
 * the same deliver() that armed it. A token still pending at
 * the next declared loss means the carrier never produced
 * data (decrypt drop / stream death): it resolves to PLC
 * before that loss is concealed, preserving queue order.
 * The timer bounds the utterance-end case (no next packet).
 */
// Timer bookkeeping must never strand audio state: a throwing
// unref/clear (foreign/fake timer shape) used to orphan armed
// timers before registration or abort per-token isolation.
function safeTimerUnref(timer: {unref?: () => void} | null | undefined): void {
	try { timer?.unref?.(); } catch { /* timer still armed */ }
}
function safeClearTimeout(timer: ReturnType<typeof setTimeout> | null | undefined): void {
	try { if (timer != null) clearTimeout(timer); } catch { /* identity guards own firing */ }
}
/** One deferred FEC frame to its named term: PLC inserted or
 * already credited counts PLC. A skipped plan (deafened, or
 * an exception before insertion) already counted the frame
 * in receiveLossConcealmentSkippedFrames -- the plan's own
 * contract is that a caller never adds a second skipped
 * term, and both terms sit on the same side of the
 * declared-loss equation, so also counting it
 * receiveFecSkippedFrames double-counted one frame and
 * broke that equation by one per skipped FEC resolution.
 * receiveFecSkippedFrames stays what its definition says:
 * a deferred frame dropped without concealment (teardown /
 * not-receiving timer), which never runs a plan. */
function resolveFecFrameToPlc(userId: string): void {
	const plan = planReceiveLossConcealment(userId, 1, false);
	receiveFecPlcFrames += plan.inserted + plan.credited;
}
export const RECEIVE_FEC_TOKEN_TIMEOUT_MS = 120;
const receiveFecTokens = new Map<string, ReturnType<typeof setTimeout> | null>();

export function hasReceiveFecToken(userId: string): boolean {
	return receiveFecTokens.has(userId);
}

export function armReceiveFecToken(userId: string): void {
	// A second arm without resolution would orphan the first
	// deferred frame; resolve it to PLC first (queue order:
	// its gap precedes the new one).
	if (receiveFecTokens.has(userId)) resolveReceiveFecToken(userId, null, null);
	// Timer first, map second: if timer creation throws, no
	// token is pending and the caller counts the deferred
	// frame skipped; the identity guard stops a timer whose
	// token was already resolved/cleared from counting the
	// frame a second time.
	const timer = setTimeout(() => {
		if (receiveFecTokens.get(userId) !== timer) return;
		receiveFecTokens.delete(userId);
		try {
			if (receiving) {
				resolveFecFrameToPlc(userId);
			} else {
				receiveFecSkippedFrames += 1;
			}
		} catch {
			receiveFecSkippedFrames += 1;
			receiveDeliverErrors += 1;
		}
	}, RECEIVE_FEC_TOKEN_TIMEOUT_MS);
	receiveFecTokens.set(userId, timer);
	safeTimerUnref(timer);
}

/**
 * Resolve a pending FEC token. With the carrier packet and a
 * FEC-capable decoder, recovered PCM queues at the gap
 * position (before the carrier's own decode queues). Any
 * other outcome queues the PLC frame instead, so the
 * timeline length never depends on FEC success. Returns
 * 'none' when no token was pending. Never throws: the token
 * is removed before resolution, so any exception here used
 * to vanish the deferred frame from the declared-loss
 * equation (pending level gone, no recovered/PLC/skipped
 * term); now it counts FEC-skipped exactly once.
 */
export function resolveReceiveFecToken(
	userId: string,
	carrierPacket: Buffer | null,
	decoder: OpusDecoderLike | null | undefined,
): 'recovered' | 'plc' | 'none' {
	const timer = receiveFecTokens.get(userId);
	if (timer === undefined) return 'none';
	safeClearTimeout(timer);
	receiveFecTokens.delete(userId);
	try {
		if (carrierPacket != null && decoder != null) {
			const fec = tryDecodeOpusFec(decoder, carrierPacket);
			if (fec.status === 'recovered' && !discordBotDeafened()) {
				const samples = new Float32Array(Math.floor(fec.pcm.length / 2));
				for (let i = 0; i < samples.length; i++) {
					samples[i] = fec.pcm.readInt16LE(i * 2) / 32768;
				}
				if (!queueReceivedPcm(userId, samples, {fecRecovered: true})) {
					// Deafened race: plan counts it skipped by name.
					resolveFecFrameToPlc(userId);
					return 'plc';
				}
				receiveFecRecoveredFrames += 1;
				return 'recovered';
			}
			if (fec.status === 'failed') receiveFecFailedFrames += 1;
		}
		resolveFecFrameToPlc(userId);
		return 'plc';
	} catch {
		// Conversion/queue threw: the timeline still gets its
		// PLC frame (or the plan's named skipped term), never
		// a 'plc' return with nothing inserted.
		receiveDeliverErrors += 1;
		try { resolveFecFrameToPlc(userId); } catch { receiveFecSkippedFrames += 1; }
		return 'plc';
	}
}

/** Drop every pending token at teardown. Deferred frames
 * are counted skipped, never concealed into a dead session;
 * with conceal=true (reconnect epoch boundary, speakers and
 * tick survive) they resolve to PLC instead. Per-token
 * isolation: one token's failure counts it skipped and must
 * not abort clearing (and counting) the remaining tokens. */
export function clearReceiveFecTokens(conceal: boolean): void {
	for (const [userId, timer] of [...receiveFecTokens.entries()]) {
		if (receiveFecTokens.get(userId) !== timer) continue;
		safeClearTimeout(timer);
		receiveFecTokens.delete(userId);
		try {
			if (conceal && receiving) {
				resolveFecFrameToPlc(userId);
			} else {
				receiveFecSkippedFrames += 1;
			}
		} catch {
			receiveFecSkippedFrames += 1;
			receiveDeliverErrors += 1;
		}
	}
}

/** Consecutive stream failures per user (resubscribe backoff). */
const receiveStreamFailures = new Map<string, number>();
/** Start of the current continuous-data run per user. The
 * backoff resets only after RECEIVE_BACKOFF_RESET_MS of
 * continuous data: a single packet after a decrypt failure
 * used to reset the backoff, so a stream that delivered one
 * packet then died again looped at the 50 ms floor forever. */
const receiveStreamDataSinceMs = new Map<string, number>();
export const RECEIVE_BACKOFF_RESET_MS = 1_000;
/** Packet gap beyond this breaks a continuous-data run
 * (packets arrive every 20 ms; 250 ms tolerates jitter). */
export const RECEIVE_DATA_CONTINUITY_GAP_MS = 250;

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
 * stream delivers again. Returns the resubscribe delay, or null
 * when no resubscribe should be scheduled: not receiving, or a
 * clean end from a user who is no longer speaking (normal
 * utterance end; the next speaking-start resubscribes). A clean
 * end while the user is STILL speaking is premature (the
 * library's silence-timeout end cannot fire mid-speech), so it
 * resubscribes with the same backoff as an error instead of
 * abandoning a continuously speaking user until their next
 * utterance.
 */
export function noteReceiveStreamFailure(
	userId: string,
	isError: boolean,
	stillSpeaking = false,
): number | null {
	ensureReceiveTick();
	receiveStreamDataSinceMs.delete(userId);
	if (isError) receiveStreamErrors += 1;
	else receiveStreamEnds += 1;
	if (!isError && !stillSpeaking) return null;
	const failures = (receiveStreamFailures.get(userId) ?? 0) + 1;
	if (!receiveStreamFailures.has(userId)) pruneBoundedMap(receiveStreamFailures, RECEIVE_USER_MAP_CAP);
	receiveStreamFailures.set(userId, failures);
	return receiving ? receiveResubscribeDelayMs(failures) : null;
}

/** Consecutive stream failures for one user; diagnostics/tests. */
export function receiveStreamFailureCount(userId: string): number {
	return receiveStreamFailures.get(userId) ?? 0;
}

/**
 * B1: a per-user subscribe() throw. Counted by name, fed into
 * the same consecutive-failure backoff as a stream error, and
 * answered with a retry delay while receiving. The old empty
 * catch made the failure silent and final: no counter, no
 * retry, and a continuously speaking user never refires the
 * speaking-start edge that was the only other subscribe path,
 * so one transient throw silenced that speaker for the whole
 * utterance (or session). Queued audio is retained exactly
 * like a stream error; the tick PLC-bridges until the retry.
 */
export function noteReceiveSubscribeFailure(userId: string): number | null {
	ensureReceiveTick();
	receiveSubscribeFailures += 1;
	receiveStreamDataSinceMs.delete(userId);
	const failures = (receiveStreamFailures.get(userId) ?? 0) + 1;
	if (!receiveStreamFailures.has(userId)) pruneBoundedMap(receiveStreamFailures, RECEIVE_USER_MAP_CAP);
	receiveStreamFailures.set(userId, failures);
	return receiving ? receiveResubscribeDelayMs(failures) : null;
}

/** Users with a subscribe retry/resubscribe timer already
 * pending: speaking-start edges and error+end pairs must not
 * stack duplicate timers for one speaker. */
const receiveSubscribeRetryPending = new Set<string>();

/**
 * Schedule one generation-bound subscribe retry. Returns
 * false (and schedules nothing) when a retry for this user is
 * already pending. The timer drops itself when `isCurrent`
 * is false at fire time (leave/rejoin, receiving cycled,
 * connection replaced) and always releases the pending slot,
 * so a later failure can schedule again.
 */
export function scheduleReceiveSubscribeRetry(
	userId: string,
	delayMs: number,
	isCurrent: () => boolean,
	subscribe: (userId: string) => void,
): boolean {
	if (receiveSubscribeRetryPending.has(userId)) return false;
	if (!receiveSubscribeRetryPending.has(userId)) {
		// Bounded like every per-user map (evicting the
		// oldest pending entry only past the cap).
		while (receiveSubscribeRetryPending.size >= RECEIVE_USER_MAP_CAP) {
			const oldest = receiveSubscribeRetryPending.values().next().value as string;
			receiveSubscribeRetryPending.delete(oldest);
		}
	}
	// Timer first, pending/counter after: a timer-creation
	// throw used to leave the pending slot occupied forever
	// (blocking every later retry) with a scheduled count for
	// a timer that never existed.
	let timer: ReturnType<typeof setTimeout>;
	try {
		timer = setTimeout(() => {
			receiveSubscribeRetryPending.delete(userId);
			try {
				if (!isCurrent()) return;
				receiveStreamResubscribes += 1;
				subscribe(userId);
			} catch {
				// Subscribe closure counts its own failures; an
				// escape here is named, never an uncaught timer
				// exception that kills the main process.
				receiveDeliverErrors += 1;
			}
		}, Math.max(0, delayMs));
	} catch {
		receiveDeliverErrors += 1;
		return false;
	}
	receiveSubscribeRetryPending.add(userId);
	safeTimerUnref(timer);
	receiveSubscribeRetriesScheduled += 1;
	return true;
}

/**
 * Real decoded data: the failure backoff resets only once data
 * has flowed continuously for RECEIVE_BACKOFF_RESET_MS. A gap
 * beyond RECEIVE_DATA_CONTINUITY_GAP_MS (or a stream failure,
 * which clears the run) restarts the clock.
 */
export function noteReceiveStreamData(userId: string, nowMs: number = Date.now()): void {
	const lastAtMs = lastReceiveDataAtMs.get(userId);
	let sinceMs = receiveStreamDataSinceMs.get(userId);
	if (sinceMs == null || lastAtMs == null || nowMs - lastAtMs > RECEIVE_DATA_CONTINUITY_GAP_MS) {
		sinceMs = nowMs;
		if (!receiveStreamDataSinceMs.has(userId)) {
			pruneBoundedMap(receiveStreamDataSinceMs, RECEIVE_USER_MAP_CAP);
		}
		receiveStreamDataSinceMs.set(userId, sinceMs);
	}
	if (!lastReceiveDataAtMs.has(userId)) pruneBoundedMap(lastReceiveDataAtMs, RECEIVE_USER_MAP_CAP);
	lastReceiveDataAtMs.set(userId, nowMs);
	if (nowMs - sinceMs >= RECEIVE_BACKOFF_RESET_MS) {
		receiveStreamFailures.delete(userId);
	}
}

/**
 * Currently-speaking user ids from a @discordjs/voice
 * SpeakingMap. The library shape is `speaking.users`
 * (Map userId -> since ms); SpeakingMap itself has no keys().
 * The old `speaking.keys()` read therefore always yielded
 * nobody, so enabling receive mid-utterance subscribed no one
 * until the next speaking-start. Compat fallbacks (a Map-like
 * speaking, a Set/array users) keep a library shape change
 * from silently returning to that defect. Never throws.
 */
export function discordSpeakingUserIds(speaking: unknown): Array<string> {
	const ids = new Set<string>();
	const collect = (source: unknown): boolean => {
		try {
			if (source == null || typeof source !== 'object') return false;
			const keys = (source as {keys?: unknown}).keys;
			if (typeof keys === 'function') {
				for (const key of (keys as () => Iterable<unknown>).call(source)) {
					if (typeof key === 'string' && key !== '') ids.add(key);
				}
				return true;
			}
			if (Array.isArray(source)) {
				for (const entry of source) {
					if (typeof entry === 'string' && entry !== '') ids.add(entry);
					else if (Array.isArray(entry) && typeof entry[0] === 'string') ids.add(entry[0]);
				}
				return true;
			}
			return false;
		} catch {
			return false;
		}
	};
	try {
		const users = (speaking as {users?: unknown} | null | undefined)?.users;
		if (!collect(users)) collect(speaking);
	} catch {
		// Best-effort; the next speaking start subscribes.
	}
	return [...ids];
}

/** Whether one user is currently speaking (see above). */
export function discordUserIsSpeaking(speaking: unknown, userId: string): boolean {
	try {
		const users = (speaking as {users?: {has?: unknown}} | null | undefined)?.users;
		if (users != null && typeof users.has === 'function') {
			return (users.has as (id: string) => boolean).call(users, userId) === true;
		}
	} catch {
		// Fall through to the id list.
	}
	return discordSpeakingUserIds(speaking).includes(userId);
}

/**
 * A scheduled resubscribe fires only under the exact join +
 * receive generation it was scheduled in, while still
 * receiving. Leave/rejoin, receiving off/on, deafen and
 * connection destruction all bump a generation, so a stale
 * timer can never resurrect a subscription into a later
 * session (where it would subscribe a possibly silent user
 * and churn a stream/decoder).
 */
export function isReceiveResubscribeCurrent(
	capturedJoinGeneration: number,
	capturedReceiveGeneration: number,
	joinGeneration: number,
	receiveGenerationNow: number,
	receivingNow: boolean,
): boolean {
	return (
		receivingNow &&
		capturedJoinGeneration === joinGeneration &&
		capturedReceiveGeneration === receiveGenerationNow
	);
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
 * Which hop dropped a released packet, from evidence taken
 * around the synchronous library call: the library emits
 * stream 'data' synchronously from onUdpMessage when decrypt
 * yields a packet, so no data advance for a subscribed user
 * while receiving means transport/DAVE decrypt dropped it
 * (DAVE failure returns null in @discordjs/voice 0.19; only
 * transport AEAD failure throws and destroys the stream).
 * `hadStream` is captured before the call because speaking
 * -start subscribes synchronously during it, and that first
 * packet was still dropped for lack of a subscription.
 */
export type ReceiveReleaseHop = 'data' | 'unknown-ssrc' | 'unsubscribed' | 'decrypt-dropped' | 'not-receiving';
export function classifyReceiveReleaseHop(input: {
	readonly userId: string | null | undefined;
	readonly hadStream: boolean;
	readonly receiving: boolean;
	readonly dataAdvanced: boolean;
}): ReceiveReleaseHop {
	if (input.dataAdvanced) return 'data';
	if (input.userId == null) return 'unknown-ssrc';
	if (!input.hadStream) return 'unsubscribed';
	return input.receiving ? 'decrypt-dropped' : 'not-receiving';
}

/** A subscription stream that can never deliver again. The
 * library's subscribe() returns the existing stream until
 * its 'close' event clears the map, so wiring handlers onto
 * a destroyed/ended return value silences that speaker for
 * the session (the has(userId) guard blocks every retry). */
export function isReceiveStreamDead(stream: {
	readonly destroyed?: boolean;
	readonly closed?: boolean;
	readonly readableEnded?: boolean;
} | null | undefined): boolean {
	return stream == null || stream.destroyed === true || stream.closed === true || stream.readableEnded === true;
}

/** Voice reconnect epoch boundary: 'disconnected' is not
 * the only one. A non-4014 networking close goes ready ->
 * signalling -> connecting -> ready with a new transport
 * secret; buffered old-epoch packets flushed into it fail
 * AEAD decrypt and destroy subscriptions. Initial join
 * (voiceStatus not yet ready) is not a boundary. */
export function isReceiveReconnectBoundary(
	voiceStatus: string,
	nextStatus: string | undefined,
): boolean {
	return voiceStatus === 'ready' &&
		(nextStatus === 'signalling' || nextStatus === 'connecting' || nextStatus === 'disconnected');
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
 * outlives the window is declared lost (counted; concealed by
 * the pacing tick's PLC, the single PLC layer — decode inserts
 * no Opus PLC, which used to double-conceal a gap the tick had
 * already bridged during the reorder wait),
 * and late/duplicate packets are dropped instead of decoded out
 * of order. Sequence arithmetic is 16-bit wrap-safe; a jump far
 * beyond the window resyncs (SSRC reuse / new session) instead
 * of declaring thousands of lost frames.
 */
export const RECEIVE_REORDER_WINDOW_MS = 80;
export const RECEIVE_REORDER_MAX_PACKETS = 25; // 500 ms hard cap
/** Arrival gap after which a sequence jump is a new utterance
 * (silence/DTX/mute cycle), not loss: resync immediately
 * instead of holding the onset for the reorder window and
 * declaring the jumped sequences lost (onset crackle). */
export const RECEIVE_REORDER_RESYNC_GAP_MS = 300;

/** Forward distance from `expected` to `seq` in 16-bit RTP space. */
export function rtpSeqDiff(seq: number, expected: number): number {
	return (seq - expected + 0x10000) % 0x10000;
}

/** B-4 adaptive reorder window bounds. The window only ever
 * delays a GAP (in-order packets pass immediately), so adapting
 * it trades loss-declaration latency against late drops, never
 * steady-state latency. Clean LAN (~0 ms spread) lands on the
 * floor instead of paying the old fixed 80 ms before concealment
 * could start; a 150 ms-spread WAN path grows toward the cap
 * instead of declaring merely-late packets lost at 80 ms. */
export const RECEIVE_REORDER_WINDOW_MIN_MS = 30;
export const RECEIVE_REORDER_WINDOW_MAX_MS = 200;
/** Timestamped packets required before adapting (before that the
 * 80 ms default stands; untimestamped callers never adapt). */
export const RECEIVE_JITTER_MIN_SAMPLES = 25;
/** Rolling transit samples kept per SSRC (~5 s at 50 pps). */
export const RECEIVE_JITTER_SAMPLE_CAP = 250;

/** B-5 loss ceiling (normative numbers, tied to the caps
 * by test): with no negotiated NACK/RTX (see
 * receiveNackAvailable), a declared-lost frame is FINAL —
 * recovery is bounded to in-band FEC for the last frame of a
 * gap when the decoder exposes it (opusscript 0.1.1 does
 * not), and everything else is concealment. The ceiling:
 * a gap waits at most the adaptive reorder window (30-200 ms)
 * or 25 buffered packets before loss is declared; declared
 * loss is at most 3 frames per lost packet; concealment
 * inserted + credited + FEC-deferred equals declared loss
 * exactly (never compressed, never double-concealed); the
 * per-speaker queue holds at most 30 frames (600 ms,
 * drop-oldest, counted); a starved timeline plays at most
 * 3 PLC decay frames, then retained explicit silence, and
 * the speaker is dropped only after
 * RECEIVE_SPEAKER_RETENTION_TICKS starved ticks (the old
 * 3 PLC + 2 silence drop contradicted retention and is not
 * the contract). maxLostFramesPerPacket is a concealment
 * CAP (the 60 ms Opus maximum), not an observed packet
 * length. Loss past this ceiling is silence, counted —
 * never recovered audio, and never claimed as such. */
export const DISCORD_RECEIVE_NACK_AVAILABLE = false;
export const DISCORD_RECEIVE_LOSS_CEILING = {
	nackAvailable: DISCORD_RECEIVE_NACK_AVAILABLE,
	maxReorderWaitMs: RECEIVE_REORDER_WINDOW_MAX_MS,
	maxBufferedPackets: RECEIVE_REORDER_MAX_PACKETS,
	maxLostFramesPerPacket: 3,
	queueCapFrames: RECEIVE_QUEUE_CAP_FRAMES,
	plcDecayFrames: RECEIVE_PLC_FRAMES,
	retainedSilenceTicks: RECEIVE_SPEAKER_RETENTION_TICKS,
} as const;

/** Whether a UDP datagram is RTCP-shaped (v2, PT 200-207).
 * Counted for B-5 evidence; never parsed or answered. */
export function isRtcpShapedPacket(msg: Buffer): boolean {
	return msg.length >= 2 && (msg[0]! >> 6) === 2 && msg[1]! >= 200 && msg[1]! <= 207;
}

/** Signed 32-bit RTP timestamp difference (wrap-safe within
 * +-12.4 h at 48 kHz; anchors re-base far inside that). */
export function rtpTimestampDiff(timestamp: number, base: number): number {
	return ((timestamp - base + 0x80000000) % 0x100000000 + 0x100000000) % 0x100000000 - 0x80000000;
}

export interface RtpRelease {
	packets: Array<Buffer>;
	/** Declared-lost PACKETS (sequence count). */
	lost: number;
	/** B-2: declared-lost 20 ms FRAMES, sized from the RTP
	 * timestamp gap when timestamps exist (a lost 60 ms Opus
	 * packet is 3 frames, two lost 10 ms packets are 1), else
	 * equal to `lost`. Concealment uses this, never the packet
	 * count. Bounded to 3 frames per lost packet so a DTX
	 * silence inside the gap cannot inflate concealment. */
	lostFrames: number;
	/** B-2: DTX/silence frames classified from a
	 * sequence-contiguous timestamp jump. Counted, never
	 * concealed: the pause already elapsed in wall clock, and
	 * inserting it again would lengthen the utterance. */
	dtxGapFrames: number;
	droppedLate: number;
	reordered: number;
	/** 1 when this push resynced after an utterance gap. */
	resynced: number;
}

function emptyRtpRelease(): RtpRelease {
	return {packets: [], lost: 0, lostFrames: 0, dtxGapFrames: 0, droppedLate: 0, reordered: 0, resynced: 0};
}

export class RtpReorderBuffer {
	private expected: number | null = null;
	private readonly buffered = new Map<number, {packet: Buffer; timestamp: number | null}>();
	private gapSinceMs: number | null = null;
	/** Missing sequence the gap clock belongs to. The clock is
	 * keyed to this sequence, never to packet arrivals: later
	 * packets piling up behind the SAME missing sequence must
	 * not extend its wait (a continuing stream would postpone
	 * loss declaration indefinitely), and a gap whose missing
	 * sequence CHANGED must not inherit the old gap's clock
	 * (that declared merely-late packets lost under wide jitter;
	 * measured 6 false losses / 300 packets at 150 ms spread). */
	private gapSeq: number | null = null;
	private lastPushAtMs: number | null = null;
	/** B-2 speech timeline: last released sequence/timestamp and
	 * the sender's frame duration learned from contiguous
	 * timestamp steps (960 = 20 ms until measured otherwise). */
	private lastReleasedSeq: number | null = null;
	private lastReleasedTimestamp: number | null = null;
	private frameSamples = 960;
	/** True only after a contiguous timestamp step was actually
	 * observed; before that frameSamples is the 20 ms default
	 * and must not be read as a measured packet length. */
	private frameSamplesLearned = false;

	/** Learned timestamp-step length in samples, or null while
	 * only the 20 ms default exists (unlearned). */
	learnedFrameSamples(): number | null {
		return this.frameSamplesLearned ? this.frameSamples : null;
	}

	/** Episode boundary for the learned-length and jitter
	 * EVIDENCE only: frameSamples itself (loss sizing), the
	 * timeline anchors and the transit samples behind the
	 * adaptive window stay, so behaviour is unchanged; the
	 * length reads unlearned and jitterP95Ms reads 0 until
	 * the new episode re-observes them. (The p95 used to
	 * keep reporting the previous episode's jitter beside
	 * zeroed episode counters.) */
	resetLearnedFrameEvidence(): void {
		this.frameSamplesLearned = false;
		this.episodeTransitsMs = [];
	}
	/** B-2/B-4: timestamp anchor + rolling transit delays
	 * (arrival - timestamp/48, anchor-relative). RTP timestamp
	 * origins are random per SSRC and Discord sends the Bot no
	 * RTCP sender reports, so ABSOLUTE cross-speaker sync is not
	 * recoverable; the anchor+minimum transit is the feasible
	 * speaker offset — each SSRC's speech timeline mapped onto
	 * the local wall clock, origin-independent. */
	private anchorTimestamp: number | null = null;
	private transitsMs: Array<number> = [];
	/** Transit samples since the last episode reset: the
	 * jitterP95Ms evidence denominator. transitsMs above is
	 * the retained sizing distribution for the window. */
	private episodeTransitsMs: Array<number> = [];

	get bufferedCount(): number {
		return this.buffered.size;
	}

	/** Whether this sequence is currently buffered (exception
	 * accounting in the UDP wrapper: a push that threw after
	 * buffering must not also fallback-deliver the packet). */
	hasBuffered(seq: number): boolean {
		return this.buffered.has(seq % 0x10000);
	}

	get hasGap(): boolean {
		return this.gapSinceMs != null && this.buffered.size > 0;
	}

	/** Relative transit delays (ms above the rolling minimum),
	 * sorted. Empty until timestamped packets arrive. */
	private relativeTransitsMs(): Array<number> {
		if (this.transitsMs.length === 0) return [];
		const min = Math.min(...this.transitsMs);
		return this.transitsMs.map((t) => t - min).sort((a, b) => a - b);
	}

	private percentileMs(fraction: number): number {
		const rel = this.relativeTransitsMs();
		if (rel.length === 0) return 0;
		return rel[Math.min(rel.length - 1, Math.floor(fraction * rel.length))] ?? 0;
	}

	/** Measured p95 arrival spread for this SSRC THIS EPISODE
	 * (ms; 0 until this episode has transit samples). */
	jitterP95Ms(): number {
		if (this.episodeTransitsMs.length === 0) return 0;
		const min = Math.min(...this.episodeTransitsMs);
		const rel = this.episodeTransitsMs.map((t) => t - min).sort((a, b) => a - b);
		return rel[Math.min(rel.length - 1, Math.floor(0.95 * rel.length))] ?? 0;
	}

	/**
	 * B-4 target reorder window from the measured distribution:
	 * p98 spread + one frame of margin, clamped 30..200 ms.
	 * The gap clock starts when the NEXT packet lands, so the
	 * wait a merely-late packet needs is at most the spread
	 * minus one frame. p98+20 is a percentile target, NOT a
	 * lossless guarantee: delays past p98, a spread that grows
	 * faster than the rolling sample, or anything beyond the
	 * 200 ms cap can still declare a late packet lost (counted,
	 * concealed). It trades that tail against holding every
	 * real loss for the worst outlier ever seen.
	 */
	adaptiveWindowMs(): number {
		const target = Math.ceil((this.percentileMs(0.98) + RECEIVE_TICK_MS) / 10) * 10;
		// Grow early, shrink only on evidence: before the minimum
		// sample count a wide measured spread already widens past
		// the 80 ms default (warmup packets are not sacrificed to
		// a window the data already refutes), but the window never
		// shrinks below the default until the distribution exists.
		const floor =
			this.transitsMs.length < RECEIVE_JITTER_MIN_SAMPLES
				? RECEIVE_REORDER_WINDOW_MS
				: RECEIVE_REORDER_WINDOW_MIN_MS;
		return Math.max(floor, Math.min(RECEIVE_REORDER_WINDOW_MAX_MS, target));
	}

	/** B-2 speaker offset: wall-clock ms this SSRC's anchor
	 * timestamp maps to at zero jitter (minimum transit), or
	 * null before any timestamped packet. Origin-independent:
	 * two speakers with unrelated random timestamp origins get
	 * offsets differing by their real speech-start difference. */
	speakerOffsetMs(): number | null {
		return this.transitsMs.length === 0 ? null : Math.min(...this.transitsMs);
	}

	/** Wall-clock ms a timestamp of this SSRC maps to. */
	wallTimeForTimestampMs(timestamp: number): number | null {
		const offset = this.speakerOffsetMs();
		if (offset == null || this.anchorTimestamp == null) return null;
		return offset + rtpTimestampDiff(timestamp, this.anchorTimestamp) / 48;
	}

	private noteTransit(timestamp: number, nowMs: number): void {
		if (this.anchorTimestamp == null) this.anchorTimestamp = timestamp;
		let diff = rtpTimestampDiff(timestamp, this.anchorTimestamp);
		if (Math.abs(diff) > 0x40000000) {
			// Half a wrap from the anchor: re-base rather than let
			// signed arithmetic approach its ambiguity.
			this.anchorTimestamp = timestamp;
			this.transitsMs = [];
			this.episodeTransitsMs = [];
			diff = 0;
		}
		this.transitsMs.push(nowMs - diff / 48);
		if (this.transitsMs.length > RECEIVE_JITTER_SAMPLE_CAP) this.transitsMs.shift();
		this.episodeTransitsMs.push(nowMs - diff / 48);
		if (this.episodeTransitsMs.length > RECEIVE_JITTER_SAMPLE_CAP) this.episodeTransitsMs.shift();
	}

	private clearTimeline(): void {
		this.lastReleasedSeq = null;
		this.lastReleasedTimestamp = null;
		this.frameSamples = 960;
		this.frameSamplesLearned = false;
		this.anchorTimestamp = null;
		this.transitsMs = [];
		this.episodeTransitsMs = [];
	}

	/** Release one in-order packet, advancing the speech
	 * timeline: learn frame duration from contiguous steps,
	 * classify a sequence-contiguous timestamp jump as DTX. */
	private releasePacket(
		release: RtpRelease,
		seq: number,
		packet: Buffer,
		timestamp: number | null,
	): void {
		if (
			timestamp != null &&
			this.lastReleasedTimestamp != null &&
			this.lastReleasedSeq != null &&
			seq === (this.lastReleasedSeq + 1) % 0x10000
		) {
			const delta = rtpTimestampDiff(timestamp, this.lastReleasedTimestamp);
			if (delta >= 120 && delta <= 2880) {
				this.frameSamples = delta;
				this.frameSamplesLearned = true;
			} else if (delta - this.frameSamples >= 960) {
				release.dtxGapFrames += Math.round((delta - this.frameSamples) / 960);
			}
		}
		release.packets.push(packet);
		this.lastReleasedSeq = seq;
		if (timestamp != null) this.lastReleasedTimestamp = timestamp;
	}

	/** Ms until the current gap's flush is due (null = no gap).
	 * The flush timer re-arms from this whenever a gap remains
	 * after a flush (a second missing sequence behind the first
	 * released run) or the gap moved while the timer was
	 * pending; without re-arming those buffered packets waited
	 * for a later arrival that might never come. */
	flushDueInMs(nowMs: number): number | null {
		if (!this.hasGap || this.gapSinceMs == null) return null;
		return Math.max(0, this.gapSinceMs + this.adaptiveWindowMs() - nowMs);
	}

	/** Reconcile the gap clock with the current missing sequence:
	 * no buffered packets = no gap; same missing sequence = clock
	 * untouched; new missing sequence = fresh clock from now. */
	private updateGapClock(nowMs: number): void {
		if (this.buffered.size === 0 || this.expected == null) {
			this.gapSinceMs = null;
			this.gapSeq = null;
			this.gapSeq = null;
			return;
		}
		if (this.gapSeq !== this.expected) {
			this.gapSeq = this.expected;
			this.gapSinceMs = nowMs;
		}
	}

	reset(): void {
		this.expected = null;
		this.buffered.clear();
		this.gapSinceMs = null;
		this.gapSeq = null;
		this.lastPushAtMs = null;
		this.clearTimeline();
	}

	private drain(release: RtpRelease): void {
		while (this.expected != null && this.buffered.has(this.expected)) {
			const entry = this.buffered.get(this.expected)!;
			this.buffered.delete(this.expected);
			this.releasePacket(release, this.expected, entry.packet, entry.timestamp);
			this.expected = (this.expected + 1) % 0x10000;
		}
		if (this.buffered.size === 0) { this.gapSinceMs = null; this.gapSeq = null; }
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
		// B-2 gap length from timestamps, not packet count: the
		// samples between the end of the last released frame and
		// the first packet behind the gap. Capped at 60 ms per
		// lost packet (the Opus maximum) so DTX silence that
		// happened to fall inside the gap is not concealed as
		// speech; floored at 1 frame for a real declared loss.
		let frames = lowestDiff;
		const behind = this.buffered.get(lowest);
		if (behind?.timestamp != null && this.lastReleasedTimestamp != null && lowestDiff > 0) {
			const lostSamples =
				rtpTimestampDiff(behind.timestamp, this.lastReleasedTimestamp) - this.frameSamples;
			if (lostSamples > 0) {
				frames = Math.max(1, Math.min(lowestDiff * 3, Math.round(lostSamples / 960)));
			}
		}
		release.lostFrames += frames;
		this.expected = lowest;
		this.drain(release);
		this.updateGapClock(nowMs);
	}

	push(seq: number, packet: Buffer, nowMs: number, timestamp: number | null = null): RtpRelease {
		const release = emptyRtpRelease();
		seq %= 0x10000;
		if (timestamp != null) this.noteTransit(timestamp, nowMs);
		const utteranceGap =
			this.lastPushAtMs != null && nowMs - this.lastPushAtMs > RECEIVE_REORDER_RESYNC_GAP_MS;
		this.lastPushAtMs = nowMs;
		if (this.expected == null) {
			this.expected = (seq + 1) % 0x10000;
			this.releasePacket(release, seq, packet, timestamp);
			return release;
		}
		const diff = rtpSeqDiff(seq, this.expected);
		if (
			utteranceGap &&
			diff !== 0 &&
			// B2: a post-gap sequence behind `expected` (new
			// epoch after reconnect/SSRC reuse) or far ahead of
			// it resyncs even when packets are still buffered.
			// The old buffered-empty condition left `expected`
			// stale forever in that case: every packet of the
			// new epoch read as late and was dropped, silencing
			// the speaker for the session. A post-gap sequence
			// inside the reorder window is a continuation of
			// the buffered run, not a new epoch, and keeps the
			// buffered packets (flush declares the gap lost).
			(this.buffered.size === 0 || diff >= 0x8000 || diff > RECEIVE_REORDER_MAX_PACKETS)
		) {
			// New utterance after silence: the sequence jump is
			// the silence/DTX/mute cycle, not packet loss.
			// Release at once; holding it for the reorder window
			// and declaring the jump lost crackled every onset.
			// Buffered packets belong to the old epoch: counted
			// as dropped, never delivered under the new one.
			release.droppedLate += this.buffered.size;
			this.buffered.clear();
			this.clearTimeline();
			if (timestamp != null) this.noteTransit(timestamp, nowMs);
			this.expected = (seq + 1) % 0x10000;
			this.gapSinceMs = null;
			this.gapSeq = null;
			release.resynced = 1;
			this.releasePacket(release, seq, packet, timestamp);
			return release;
		}
		if (diff === 0) {
			this.releasePacket(release, seq, packet, timestamp);
			this.expected = (this.expected + 1) % 0x10000;
			this.drain(release);
			// Keyed to the missing sequence (updateGapClock): a
			// gap remaining after this drain waits on a different
			// sequence and gets a fresh clock; nothing here can
			// extend a gap whose missing sequence is unchanged.
			this.updateGapClock(nowMs);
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
			this.clearTimeline();
			if (timestamp != null) this.noteTransit(timestamp, nowMs);
			this.gapSinceMs = null;
			this.gapSeq = null;
			this.expected = (seq + 1) % 0x10000;
			this.releasePacket(release, seq, packet, timestamp);
			return release;
		}
		if (this.buffered.has(seq)) {
			release.droppedLate += 1;
			return release;
		}
		this.buffered.set(seq, {packet, timestamp});
		release.reordered += 1;
		// Same missing sequence: clock untouched, however many
		// later packets arrive behind it.
		this.updateGapClock(nowMs);
		if (this.buffered.size >= RECEIVE_REORDER_MAX_PACKETS) {
			this.declareLoss(release, nowMs);
		}
		return release;
	}

	/** Release buffered packets whose missing predecessors have
	 * been awaited past the (adaptive) reorder window. */
	flushExpired(nowMs: number): RtpRelease {
		const release = emptyRtpRelease();
		if (this.gapSinceMs == null || nowMs - this.gapSinceMs < this.adaptiveWindowMs()) {
			return release;
		}
		this.declareLoss(release, nowMs);
		return release;
	}
}

interface ReorderEntry {
	buffer: RtpReorderBuffer;
	timer: ReturnType<typeof setTimeout> | null;
	/** Monotonic stamp of the previous UDP datagram (gap stage). */
	lastUdpMonoMs: number | null;
	lastUdpSeq: number | null;
	lastUdpTimestamp: number | null;
}
/** UDP arrival stamp per datagram, read back at synchronous
 * delivery; WeakMap so dropped packets need no cleanup. */
const receiveUdpStampByPacket = new WeakMap<Buffer, {monoMs: number; generation: number}>();
const reorderBySsrc = new Map<number, ReorderEntry>();

/**
 * Unknown-SSRC recovery hold. The SSRC->user mapping is
 * gateway state (voice-state / speaking updates) and can
 * race the first RTP packets of an utterance: the library
 * drops unmapped packets outright, and speaking-start —
 * the subscribe trigger — never fires for them, so a raced
 * onset lost the whole utterance, not just its first frame.
 * Released packets with no mapping are held briefly
 * (bounded per SSRC and in SSRC count); when the mapping
 * appears they deliver in order after a proactive
 * subscribe, and declared loss in front of them conceals
 * at its position. A mapping that never arrives expires
 * the hold: packets count unknown+expired, loss counts
 * skipped — the old drop, now named and bounded in time.
 */
export const RECEIVE_UNKNOWN_SSRC_HOLD_MS = 300;
export const RECEIVE_UNKNOWN_SSRC_HOLD_POLL_MS = 50;
export const RECEIVE_UNKNOWN_SSRC_HOLD_CAP_PACKETS = 20; // 400 ms at 50 pps
export const RECEIVE_UNKNOWN_SSRC_HOLD_CAP_SSRCS = 32;

export interface UnknownSsrcHoldEntry {
	packets: Array<Buffer>;
	lost: number;
	firstHeldAtMs: number;
	/** Packets dropped past the per-SSRC cap while held. */
	overflowDropped: number;
}

export class ReceiveUnknownSsrcHold {
	private readonly bySsrc = new Map<number, UnknownSsrcHoldEntry>();

	get size(): number {
		return this.bySsrc.size;
	}

	has(ssrc: number): boolean {
		return this.bySsrc.has(ssrc);
	}

	/** Packets currently held, including cap-overflow drops
	 * not yet counted expired (they expire at flush/timeout). */
	get packetCount(): number {
		let total = 0;
		for (const entry of this.bySsrc.values()) total += entry.packets.length + entry.overflowDropped;
		return total;
	}

	/** Declared-lost frames still inside the hold (concealed
	 * on flush, skipped on expiry): the held-loss level of
	 * the declared-loss equation. */
	get lostFrameCount(): number {
		let total = 0;
		for (const entry of this.bySsrc.values()) total += entry.lost;
		return total;
	}

	/** Hold released packets; returns packets accepted and
	 * packets dropped (cap overflow / SSRC-cap refusal).
	 * Dropped packets are the caller's to count expired. */
	push(
		ssrc: number,
		packets: ReadonlyArray<Buffer>,
		lost: number,
		nowMs: number,
	): {accepted: number; dropped: number} {
		let entry = this.bySsrc.get(ssrc);
		if (entry == null) {
			if (this.bySsrc.size >= RECEIVE_UNKNOWN_SSRC_HOLD_CAP_SSRCS) {
				return {accepted: 0, dropped: packets.length};
			}
			entry = {packets: [], lost: 0, firstHeldAtMs: nowMs, overflowDropped: 0};
			this.bySsrc.set(ssrc, entry);
		}
		entry.lost += Math.max(0, Math.floor(lost));
		let accepted = 0;
		for (const packet of packets) {
			if (entry.packets.length >= RECEIVE_UNKNOWN_SSRC_HOLD_CAP_PACKETS) {
				entry.overflowDropped += 1;
			} else {
				entry.packets.push(packet);
				accepted += 1;
			}
		}
		return {accepted, dropped: packets.length - accepted};
	}

	/**
	 * One recovery check: mapping present -> take the entry
	 * for in-order delivery; hold expired -> take it for
	 * counted drop; otherwise keep holding. Taking removes
	 * the entry exactly once.
	 */
	poll(
		ssrc: number,
		userId: string | null | undefined,
		nowMs: number,
	): {action: 'deliver' | 'expired' | 'held' | 'none'; entry: UnknownSsrcHoldEntry | null} {
		const entry = this.bySsrc.get(ssrc);
		if (entry == null) return {action: 'none', entry: null};
		if (userId != null) {
			this.bySsrc.delete(ssrc);
			return {action: 'deliver', entry};
		}
		if (nowMs - entry.firstHeldAtMs >= RECEIVE_UNKNOWN_SSRC_HOLD_MS) {
			this.bySsrc.delete(ssrc);
			return {action: 'expired', entry};
		}
		return {action: 'held', entry: null};
	}

	/** Remove and return every entry (teardown/reconnect). */
	drainAll(): Array<UnknownSsrcHoldEntry> {
		const entries = [...this.bySsrc.values()];
		this.bySsrc.clear();
		return entries;
	}
}

const receiveUnknownSsrcHold = new ReceiveUnknownSsrcHold();
const receiveUnknownSsrcHoldTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** Count a hold entry as expired-unmapped (teardown,
 * reconnect epoch, hold timeout share this accounting). */
function expireUnknownSsrcHoldEntry(entry: UnknownSsrcHoldEntry): void {
	const dropped = entry.packets.length + entry.overflowDropped;
	receiveUnknownSsrcPackets += dropped;
	receiveUnknownSsrcExpiredPackets += dropped;
	receiveLossConcealmentSkippedFrames += entry.lost;
}

function clearUnknownSsrcHolds(): void {
	for (const timer of receiveUnknownSsrcHoldTimers.values()) clearTimeout(timer);
	receiveUnknownSsrcHoldTimers.clear();
	for (const entry of receiveUnknownSsrcHold.drainAll()) {
		expireUnknownSsrcHoldEntry(entry);
	}
}
/** Last decoded-packet time per user (data-continuity clock). */
const lastReceiveDataAtMs = new Map<string, number>();
const lastReceiveResubscribeAtMs = new Map<string, number>();

/** B2: voice disconnect/reconnect epoch boundary. Buffered
 * packets and expected sequences belong to the old transport
 * epoch: delivering them after reconnect decrypt-fails under
 * the new keys (destroying the subscription), and a stale
 * `expected` drops the new epoch's first packets as late.
 * Only the reorder state clears here — stream-failure backoff
 * and data-continuity bookkeeping survive a reconnect, unlike
 * the full teardown in clearReceiveReorder. Dropped buffered
 * packets are counted, and the clear itself is a hop counter. */
export function clearReceiveReorderForReconnect(): void {
	for (const entry of reorderBySsrc.values()) {
		if (entry.timer != null) clearTimeout(entry.timer);
		receiveReorderDroppedPackets += entry.buffer.bufferedCount;
	}
	reorderBySsrc.clear();
	// Held unknown-SSRC packets are old-epoch too: delivering
	// them under new transport keys decrypt-fails. FEC tokens
	// resolve to PLC (speakers/tick survive a reconnect).
	clearUnknownSsrcHolds();
	clearReceiveFecTokens(true);
	receiveReorderReconnectClears += 1;
}

function clearReceiveReorder(): void {
	for (const entry of reorderBySsrc.values()) {
		if (entry.timer != null) clearTimeout(entry.timer);
		receiveReorderDroppedPackets += entry.buffer.bufferedCount;
	}
	reorderBySsrc.clear();
	clearUnknownSsrcHolds();
	clearReceiveFecTokens(false);
	lastReceiveDataAtMs.clear();
	lastReceiveResubscribeAtMs.clear();
	receiveStreamFailures.clear();
	receiveStreamDataSinceMs.clear();
}

/**
 * Wrap the library receiver's UDP entry point with the reorder
 * buffer. Must run synchronously after joinVoiceChannel returns,
 * before networking attaches its UDP socket (it registers
 * `receiver.onUdpMessage` at attach time). Any shape mismatch or
 * wrapper failure falls back to the original handler untouched —
 * receive must never break because of this layer.
 */
const receiveReorderWrappedReceivers = new WeakSet<object>();
export function installReceiveReorder(receiver: VoiceReceiverLike | undefined): boolean {
	if (receiver == null || typeof receiver.onUdpMessage !== 'function') { receiveUdpHookInstalled = false; return false; }
	// B2: idempotent. joinVoiceChannel returns the existing
	// connection (same receiver) for a guild already joined,
	// and a reconnect rebinds the same receiver.onUdpMessage;
	// wrapping the wrapper would run every packet through two
	// reorder layers and double-count every hop.
	if (receiveReorderWrappedReceivers.has(receiver)) { receiveUdpHookInstalled = true; return true; }
	let original: (msg: Buffer) => void;
	try {
		original = receiver.onUdpMessage.bind(receiver);
	} catch {
		return false;
	}
	// B4 + FEC: conceal declared loss at its exact queue
	// position before the packets behind it decode. With a
	// FEC-capable decoder the last lost frame defers to the
	// next packet's in-band FEC (token); without one (the
	// opusscript reality) the gap counts FEC-unavailable and
	// PLC concealment stands in full. Exception-exact: the
	// plan counts its own inserted/credited/skipped terms, so
	// this catch adds skipped only for the part not yet
	// accounted (a token-arm throw after the plan counted
	// inserted+credited used to double-count both under a
	// full-lost skipped term). Never throws.
	const concealLoss = (userId: string, lost: number): void => {
		let accounted = 0;
		try {
			// A token still pending here means its carrier
			// never produced data; resolve to PLC before this
			// gap so queue order is preserved.
			resolveReceiveFecToken(userId, null, null);
			const fecCapable = opusDecoderSupportsFec(receiveDecoders.get(userId));
			const plan = planReceiveLossConcealment(userId, lost, fecCapable);
			accounted = plan.inserted + plan.credited + plan.skipped;
			if (plan.deferred > 0) {
				armReceiveFecToken(userId);
				accounted += plan.deferred;
			} else if (!fecCapable && plan.remaining > 0) receiveFecUnavailableFrames += 1;
		} catch {
			receiveLossConcealmentSkippedFrames += Math.max(0, lost - accounted);
			receiveDeliverErrors += 1;
		}
	};
	// Hand packets to the library, one named outcome each:
	// released (+ its hop term) or deliver-failed. A handler
	// exception AFTER stream data advanced (our data handler
	// or a library step behind it) still released the packet
	// to data: counting it deliver-failed instead broke the
	// released equation (data counted, released not). Never
	// throws, never re-pushes, never discards later packets
	// of the release (B3/D2).
	const deliverPackets = (userId: string | null | undefined, packets: ReadonlyArray<Buffer>): void => {
		for (const packet of packets) {
			const hadStream = userId != null && receiveStreams.has(userId);
			const dataBefore = receivedPackets;
			const stamp = receiveUdpStampByPacket.get(packet);
			// A packet buffered before an episode reset carries
			// a pre-reset stamp: delivering it after the reset
			// must not manufacture a UDP-to-queue stage
			// duration in the new episode.
			receiveDeliveringUdpMonoMs =
				stamp != null && stamp.generation === receiveEpisodeGeneration ? stamp.monoMs : null;
			try {
				original(packet);
				// Released counts packets actually handed to the
				// library, not packets a release intended to
				// hand over (B3: the old pre-count claimed
				// discarded packets as released).
				const hop = classifyReceiveReleaseHop({
					userId,
					hadStream,
					receiving,
					dataAdvanced: receivedPackets > dataBefore,
				});
				receiveUdpReleasedPackets += 1;
				if (hop === 'unknown-ssrc') { receiveUnknownSsrcPackets += 1; receiveReleasedUnknownSsrcPackets += 1; }
				else if (hop === 'unsubscribed') receiveUnsubscribedPackets += 1;
				else if (hop === 'decrypt-dropped') receiveDecryptDroppedPackets += 1;
				else if (hop === 'not-receiving') receiveNotReceivingPackets += 1;
			} catch {
				if (receivedPackets > dataBefore) {
					receiveUdpReleasedPackets += 1;
				} else {
					receiveDeliverFailedPackets += 1;
				}
				receiveDeliverErrors += 1;
			} finally {
				receiveDeliveringUdpMonoMs = null;
			}
		}
	};
	// Fallback delivery for a packet the wrapper could not
	// process (parse/push/entry failure): the library still
	// gets it exactly once, counted released (+ hop) or
	// deliver-failed like any other hand-off, instead of the
	// old uncounted original() call that left the packet in
	// the Opus term with no right-hand term at all.
	const fallbackDeliver = (msg: Buffer, ssrc: number | null): void => {
		let userId: string | null = null;
		if (ssrc != null) {
			try {
				userId = receiver.ssrcMap?.get(ssrc)?.userId ?? null;
			} catch {
				userId = null;
			}
		}
		deliverPackets(userId, [msg]);
	};
	// Unknown-SSRC recovery flush: mapping arrived. Subscribe
	// first (speaking-start never fired for held packets, so
	// without this the first held packet drops unsubscribed),
	// conceal loss declared in front of the hold, then deliver
	// in original order. Exception-exact: the entry is already
	// removed from the hold, so a subscribe/conceal throw used
	// to vanish its packets and held loss from every equation;
	// now unrecovered packets count expired and unaccounted
	// loss counts skipped. Never throws.
	const flushUnknownSsrcHold = (ssrc: number, userId: string): void => {
		const {action, entry} = receiveUnknownSsrcHold.poll(ssrc, userId, Date.now());
		if (action !== 'deliver' || entry == null) return;
		const timer = receiveUnknownSsrcHoldTimers.get(ssrc);
		safeClearTimeout(timer);
		receiveUnknownSsrcHoldTimers.delete(ssrc);
		if (entry.overflowDropped > 0) {
			receiveUnknownSsrcPackets += entry.overflowDropped;
			receiveUnknownSsrcExpiredPackets += entry.overflowDropped;
		}
		let lossAccounted = entry.lost === 0;
		let recoveredAccounted = false;
		try {
			if (!receiveSubscribeRetryPending.has(userId)) trySubscribeReceiveUser(userId);
			if (entry.lost > 0) {
				concealLoss(userId, entry.lost);
				lossAccounted = true;
			}
			receiveUnknownSsrcRecoveredPackets += entry.packets.length;
			recoveredAccounted = true;
			deliverPackets(userId, entry.packets);
		} catch {
			if (!lossAccounted) receiveLossConcealmentSkippedFrames += entry.lost;
			if (!recoveredAccounted) {
				receiveUnknownSsrcPackets += entry.packets.length;
				receiveUnknownSsrcExpiredPackets += entry.packets.length;
			}
			receiveDeliverErrors += 1;
		}
	};
	const armUnknownSsrcHoldPoll = (ssrc: number): void => {
		if (receiveUnknownSsrcHoldTimers.has(ssrc)) return;
		let timer: ReturnType<typeof setTimeout>;
		try {
			timer = setTimeout(() => {
				if (receiveUnknownSsrcHoldTimers.get(ssrc) !== timer) return;
				receiveUnknownSsrcHoldTimers.delete(ssrc);
				try {
					if (!receiving) {
						const {entry} = receiveUnknownSsrcHold.poll(
							ssrc,
							null,
							Number.MAX_SAFE_INTEGER,
						);
						if (entry != null) expireUnknownSsrcHoldEntry(entry);
						return;
					}
					const userId = receiver.ssrcMap?.get(ssrc)?.userId;
					if (userId != null) {
						flushUnknownSsrcHold(ssrc, userId);
						return;
					}
					const {action, entry} = receiveUnknownSsrcHold.poll(ssrc, null, Date.now());
					if (action === 'expired' && entry != null) expireUnknownSsrcHoldEntry(entry);
					else if (action === 'held') armUnknownSsrcHoldPoll(ssrc);
				} catch {
					// Mapping lookup threw: the entry stays held
					// (its level keeps the equations closed) and
					// the poll re-arms instead of an uncaught
					// timer exception stranding it forever.
					receiveDeliverErrors += 1;
					if (receiveUnknownSsrcHold.has(ssrc)) armUnknownSsrcHoldPoll(ssrc);
				}
			}, RECEIVE_UNKNOWN_SSRC_HOLD_POLL_MS);
		} catch {
			// No poll timer: packets stay held (level-counted)
			// until a known release flushes them or teardown
			// expires them; named, never silent.
			receiveDeliverErrors += 1;
			return;
		}
		receiveUnknownSsrcHoldTimers.set(ssrc, timer);
		safeTimerUnref(timer);
	};
	// One reorder release: every packet and lost frame ends in
	// exactly one named term even when the mapping lookup,
	// subscribe or hold push throws (those used to propagate
	// to a catch that counted only a generic deliver error,
	// vanishing the release from the Opus and declared-loss
	// equations). Never throws.
	const deliver = (ssrc: number, release: RtpRelease): void => {
		receivedLostPackets += release.lost;
		receiveDeclaredLostFrames += release.lostFrames;
		receiveDtxGapFrames += release.dtxGapFrames;
		receivedReorderedPackets += release.reordered;
		receivedLatePackets += release.droppedLate;
		receiveReorderResyncs += release.resynced;
		let packetsAccounted = false;
		let lossAccounted = release.lostFrames === 0;
		let dtxEventAccounted = release.dtxGapFrames === 0;
		try {
			const releaseUserId = receiver.ssrcMap?.get(ssrc)?.userId;
			// DTX events count every release carrying a DTX gap,
			// including unknown-SSRC/not-receiving releases that
			// never reach noteReceiveRtpRelease (frames already
			// counted above for all of them; events lagged).
			if (release.dtxGapFrames > 0 && !(releaseUserId != null && receiving)) {
				receiveDtxGapEvents += 1;
				dtxEventAccounted = true;
			}
			if (releaseUserId == null && receiving) {
				// Hold instead of handing to the library to drop:
				// the mapping may land within the hold window.
				const {accepted, dropped} = receiveUnknownSsrcHold.push(
					ssrc,
					release.packets,
					release.lostFrames,
					Date.now(),
				);
				// Held counts every packet taken into the hold
				// path, including per-SSRC cap-overflow drops
				// counted expired at flush and SSRC-cap refusals
				// counted expired at once: held + carryoverHeld =
				// recovered + expired + currently held.
				receiveUnknownSsrcHeldPackets += release.packets.length;
				packetsAccounted = true;
				if (dropped > 0 && accepted === 0 && !receiveUnknownSsrcHold.has(ssrc)) {
					// SSRC-cap refusal: nothing held, count the
					// old drop immediately.
					receiveUnknownSsrcPackets += dropped;
					receiveUnknownSsrcExpiredPackets += dropped;
					receiveLossConcealmentSkippedFrames += release.lostFrames;
					lossAccounted = true;
				} else {
					// Held-loss level carries the lost frames
					// until flush (conceal) or expiry (skipped).
					lossAccounted = true;
					armUnknownSsrcHoldPoll(ssrc);
				}
				return;
			}
			if (releaseUserId != null && receiving) {
				// Held packets precede this release in sequence.
				if (receiveUnknownSsrcHold.has(ssrc)) flushUnknownSsrcHold(ssrc, releaseUserId);
				// Known speaker without a stream (speaking-start
				// race): subscribe now instead of dropping this
				// packet unsubscribed and waiting for the edge.
				// Retry-pending guard: a failing subscribe must
				// back off, not re-attempt at packet rate.
				if (!receiveStreams.has(releaseUserId) && !receiveSubscribeRetryPending.has(releaseUserId)) {
					trySubscribeReceiveUser(releaseUserId);
				}
				noteReceiveRtpRelease(releaseUserId, release);
				dtxEventAccounted = true;
			}
			if (release.lostFrames > 0) {
				if (releaseUserId != null && receiving) {
					// B-2: conceal the timestamp-sized frame gap, not
					// the packet count.
					concealLoss(releaseUserId, release.lostFrames);
				} else {
					receiveLossConcealmentSkippedFrames += release.lostFrames;
				}
				lossAccounted = true;
			}
			deliverPackets(releaseUserId, release.packets);
			packetsAccounted = true;
		} catch {
			if (!dtxEventAccounted) receiveDtxGapEvents += 1;
			if (!lossAccounted) receiveLossConcealmentSkippedFrames += release.lostFrames;
			if (!packetsAccounted) receiveDeliverFailedPackets += release.packets.length;
			receiveDeliverErrors += 1;
		}
	};
	// Flush one expired gap, exception-exact: if flushExpired
	// throws after removing buffered packets into a release
	// that then vanishes, those packets count reorder-dropped
	// (their declared loss was never counted, so the loss
	// equation stays closed) instead of leaving the buffered
	// level with no right-hand term.
	const flushExpiredCounted = (entry: ReorderEntry, ssrc: number): void => {
		const bufferedBefore = entry.buffer.bufferedCount;
		try {
			deliver(ssrc, entry.buffer.flushExpired(Date.now()));
		} catch {
			const vanished = bufferedBefore - entry.buffer.bufferedCount;
			if (vanished > 0) receiveReorderDroppedPackets += vanished;
			receiveDeliverErrors += 1;
		}
	};
	// Flush timer with re-arm: after a flush, a remaining gap
	// (second missing sequence behind the released run) gets a
	// fresh timer for its own window instead of waiting for a
	// later packet arrival that might never come.
	const armFlush = (entry: ReorderEntry, ssrc: number): void => {
		if (entry.timer != null || !entry.buffer.hasGap) return;
		const delayMs = Math.max(
			1,
			entry.buffer.flushDueInMs(Date.now()) ?? RECEIVE_REORDER_WINDOW_MS,
		);
		const dueAtMs = Date.now() + delayMs;
		try {
			entry.timer = setTimeout(() => {
				entry.timer = null;
				// B6: a flush timer firing far past its due time
				// means the main process stalled; the missing
				// packet may already sit in the OS socket queue,
				// unread. Declaring loss now (timers phase, before
				// the poll phase reads the socket) discards that
				// packet as late when it is read a moment later.
				// Defer one loop turn so queued UDP lands first;
				// a genuinely lost packet is declared one turn
				// later, still bounded by the re-armed flush.
				if (Date.now() - dueAtMs > RECEIVE_REORDER_WINDOW_MS && entry.buffer.hasGap) {
					receiveReorderStallFlushDeferred += 1;
					try {
						entry.timer = setTimeout(() => {
							entry.timer = null;
							flushExpiredCounted(entry, ssrc);
							armFlush(entry, ssrc);
						}, 0);
						safeTimerUnref(entry.timer);
					} catch {
						entry.timer = null;
						receiveDeliverErrors += 1;
					}
					return;
				}
				flushExpiredCounted(entry, ssrc);
				armFlush(entry, ssrc);
			}, delayMs);
		} catch {
			// No flush timer: buffered packets stay level-counted
			// and release on later arrivals; named, never silent.
			entry.timer = null;
			receiveDeliverErrors += 1;
			return;
		}
		safeTimerUnref(entry.timer);
	};
	const onUdpMessage = (msg: Buffer): void => {
		receiveUdpPackets += 1;
		// lastReceiveRtpAtMs stamps ONLY classified Opus RTP
		// below (06 re-audit update position): stamping every
		// UDP datagram let RTCP/malformed traffic read as RTP
		// flowing and mask upstream silence in stall class.
		// Accounting flags for the outer catch: classification
		// (Opus vs non-Opus), seq/gap evidence and the packet's
		// final term are each applied exactly once, so a throw
		// at any stage closes UDP = Opus + non-Opus, the seq
		// buckets and Opus + carryover = released + late +
		// dropped + expired + deliverFailed + buffered.
		let classified = false;
		let opus = false;
		let seqEvidenceCounted = false;
		let packetAccounted = false;
		let seq: number | null = null;
		let ssrc: number | null = null;
		let entry: ReorderEntry | null = null;
		try {
			// RTP v2, Opus payload type 120, 12-byte header — the
			// only packets the library itself would accept.
			if (msg.length < 12 || (msg[0]! >> 6) !== 2 || (msg[1]! & 0x7f) !== 120) {
				// B-5: RTCP-shaped datagrams are counted as
				// evidence, then handed to the library untouched
				// (it drops non-Opus payload types). Never
				// answered: no feedback was negotiated. If the
				// library unexpectedly emits stream data for one,
				// released counts it so the released equation
				// still closes against the data term.
				receiveUdpNonOpusPackets += 1;
				classified = true;
				try { if (isRtcpShapedPacket(msg)) receiveRtcpPackets += 1; } catch { receiveDeliverErrors += 1; }
				const dataBefore = receivedPackets;
				try {
					original(msg);
				} catch {
					receiveDeliverErrors += 1;
				}
				if (receivedPackets > dataBefore) receiveUdpReleasedPackets += 1;
				packetAccounted = true;
				return;
			}
			seq = msg.readUInt16BE(2);
			// B-2: RTP timestamp (48 kHz Opus clock), bytes 4..7 —
			// speech timeline, gap length, DTX and jitter all read
			// it; the library exposes none of this.
			const rtpTimestamp = msg.readUInt32BE(4);
			ssrc = msg.readUInt32BE(8);
			opus = true;
			// Opus + datagram-size evidence first, before any
			// entry/eviction step that could throw: the packet
			// is in the Opus term from here on and the outer
			// catch owes it a right-hand term.
			receiveUdpOpusPackets += 1;
			lastReceiveRtpAtMs = Date.now();
			if (msg.length < 200) receiveUdpPacketBytesUnder200 += 1;
			else if (msg.length <= 500) receiveUdpPacketBytes200To500 += 1;
			else receiveUdpPacketBytesOver500 += 1;
			classified = true;
			if (receiveUdpSsrcSet.size < 512) receiveUdpSsrcSet.add(ssrc);
			entry = reorderBySsrc.get(ssrc) ?? null;
			if (entry == null) {
				// Bounded by SSRC churn: evict the oldest entry
				// (its buffered packets are at most 500 ms old).
				while (reorderBySsrc.size >= RECEIVE_USER_MAP_CAP) {
					const oldest = reorderBySsrc.keys().next().value as number;
					const evicted = reorderBySsrc.get(oldest);
					receiveReorderDroppedPackets += evicted?.buffer.bufferedCount ?? 0;
					safeClearTimeout(evicted?.timer);
					reorderBySsrc.delete(oldest);
				}
				entry = {buffer: new RtpReorderBuffer(), timer: null, lastUdpMonoMs: null, lastUdpSeq: null, lastUdpTimestamp: null};
				reorderBySsrc.set(ssrc, entry);
			}
			// LRU touch: eviction must pick a churned SSRC, not
			// the longest-active speaker (creation order did).
			reorderBySsrc.delete(ssrc);
			reorderBySsrc.set(ssrc, entry);
			const current = entry;
			{
				const udpMonoMs = performance.now();
				receiveUdpStampByPacket.set(msg, {monoMs: udpMonoMs, generation: receiveEpisodeGeneration});
				if (current.lastUdpMonoMs != null) {
					const udpGapMs = udpMonoMs - current.lastUdpMonoMs;
					receiveUdpGapsMeasured += 1;
					if (udpGapMs > 100) receiveUdpGapsOver100Ms += 1;
					if (udpGapMs > 300) receiveUdpGapsOver300Ms += 1;
				}
				current.lastUdpMonoMs = udpMonoMs;
				if (current.lastUdpSeq == null) receiveSeqFirstPackets += 1;
				if (current.lastUdpSeq != null) {
					const increment = rtpSeqDiff(seq, current.lastUdpSeq);
					if (increment === 1) {
						receiveSeqIncrement1 += 1;
						// Timestamp step on a contiguous sequence:
						// 2880 = back-to-back 60 ms, over = sender
						// silence between packets (DTX), 960 = 20 ms.
						if (current.lastUdpTimestamp != null) {
							const step = rtpTimestampDiff(rtpTimestamp, current.lastUdpTimestamp);
							if (step === 960) receiveRtpContiguousTsStep960 += 1;
							else if (step === 1920) receiveRtpContiguousTsStep1920 += 1;
							else if (step === 2880) receiveRtpContiguousTsStep2880 += 1;
							else if (step > 2880) receiveRtpContiguousTsStepOver2880 += 1;
							else receiveRtpContiguousTsStepOther += 1;
						}
					} else if (increment === 2) { receiveSeqIncrement2 += 1; receiveSeqMissingPackets += 1; }
					else if (increment === 3) { receiveSeqIncrement3 += 1; receiveSeqMissingPackets += 2; }
					else if (increment > 3 && increment < 0x8000) {
						receiveSeqIncrementOver3 += 1;
						receiveSeqMissingPackets += increment - 1;
					} else receiveSeqNonPositive += 1;
				}
				seqEvidenceCounted = true;
				// Only a forward packet advances the UDP anchor; a
				// reordered/duplicate datagram must not manufacture
				// a second missing run on the next in-order packet.
				if (current.lastUdpSeq == null || (rtpSeqDiff(seq, current.lastUdpSeq) > 0 && rtpSeqDiff(seq, current.lastUdpSeq) < 0x8000)) {
					current.lastUdpSeq = seq;
					current.lastUdpTimestamp = rtpTimestamp;
				}
			}
			const bufferedBefore = current.buffer.bufferedCount;
			let release: RtpRelease;
			try {
				release = current.buffer.push(seq, msg, Date.now(), rtpTimestamp);
			} catch {
				// Push threw mid-release: packets drained into
				// the vanishing release count reorder-dropped;
				// this packet fallback-delivers only if it is
				// not still buffered (buffered level already
				// counts it — delivering it too would double-
				// count and double-play it at flush).
				const stillBuffered = current.buffer.hasBuffered(seq);
				const vanished = bufferedBefore -
					(current.buffer.bufferedCount - (stillBuffered ? 1 : 0));
				if (vanished > 0) receiveReorderDroppedPackets += vanished;
				receiveDeliverErrors += 1;
				if (!stillBuffered) fallbackDeliver(msg, ssrc);
				packetAccounted = true;
				armFlush(current, ssrc);
				return;
			}
			// Deliver outside the fallback catch: if delivery
			// throws, original(msg) here would re-push a packet
			// the buffer may already have released (D2).
			// deliver/armFlush are exception-exact themselves.
			deliver(ssrc, release);
			packetAccounted = true;
			armFlush(current, ssrc);
			return;
		} catch {
			receiveDeliverErrors += 1;
			if (!classified) {
				// Header parse itself threw: the datagram is not
				// proven Opus, so it counts non-Opus and still
				// reaches the library exactly once.
				receiveUdpNonOpusPackets += 1;
				const dataBefore = receivedPackets;
				try {
					original(msg);
				} catch {
					receiveDeliverErrors += 1;
				}
				if (receivedPackets > dataBefore) receiveUdpReleasedPackets += 1;
				return;
			}
			if (opus && !packetAccounted) {
				// Seq/gap evidence never landed (entry/eviction
				// failure): count the packet as a first packet
				// so seq buckets + first = Opus and gaps
				// measured = seq buckets both still close.
				if (!seqEvidenceCounted) receiveSeqFirstPackets += 1;
				if (entry != null && seq != null && entry.buffer.hasBuffered(seq)) return;
				fallbackDeliver(msg, ssrc);
			}
		}
	};
	try {
		receiver.onUdpMessage = onUdpMessage;
	} catch {
		// Frozen receiver shape: wrapper not installed, marker
		// not set, caller counts the install failure by name.
		return false;
	}
	receiveReorderWrappedReceivers.add(receiver);
	receiveUdpHookInstalled = true;
	return true;
}

const receiveSpeakingWrappedObjects = new WeakSet<object>();
/** Whether the speaking-start handler is already registered. */
export function hasReceiveSpeakingHandler(
	receiver: VoiceReceiverLike | undefined,
): boolean {
	if (receiver?.speaking == null || typeof receiver.speaking.on !== 'function') return false;
	return receiveSpeakingWrappedObjects.has(receiver.speaking);
}

/** Speaking-start edge: count, name the speaker, subscribe.
 * Shared by join registration and the receiving-enable retry
 * so a receiver whose speaking shape appeared late still
 * gets exactly one handler (marker-guarded). */
function handleReceiveSpeakingStart(userId: string): void {
	receiveSpeakingStarts += 1;
	lastSpeakerId = userId;
	trySubscribeReceiveUser(userId);
}

/** B2: register the speaking-start handler once per receiver.
 * joinVoiceChannel returns the existing connection/receiver
 * for a guild already joined, so an unguarded registration
 * stacked a handler per rejoin (double speaking-start counts,
 * duplicate subscribe attempts). Returns true when this call
 * registered the handler. */
export function registerReceiveSpeakingHandler(
	receiver: VoiceReceiverLike | undefined,
	handler: (userId: string) => void,
): boolean {
	if (receiver?.speaking == null || typeof receiver.speaking.on !== 'function') return false;
	if (receiveSpeakingWrappedObjects.has(receiver.speaking)) return false;
	try {
		// Register first, mark after: a throwing on() used to
		// leave the marker set with no handler registered, so
		// every retry read as already-installed and the
		// missing-handler counter never fired.
		receiver.speaking.on('start', handler);
	} catch {
		return false;
	}
	receiveSpeakingWrappedObjects.add(receiver.speaking);
	return true;
}

/** Destroy and forget every per-speaker receive stream: the
 * one stream teardown shared by leave, receiving-off, deafen
 * and connection destroyed, so no terminal path can leave a
 * dead stream in the map (clearReceiveDecoders alone never
 * touched the streams, which is how destroyed kept them).
 * Callers set receiving=false FIRST: a stream whose destroy
 * emits close/error synchronously then schedules no
 * resubscribe, and the identity guard makes any late
 * error/end/close after the clear a no-op that moves
 * no counter. */
function destroyReceiveStreams(): void {
	for (const stream of receiveStreams.values()) {
		try { stream.destroy?.(); } catch { /* keep cleaning up */ }
	}
	receiveStreams.clear();
}

function clearReceiveDecoders(): void {
	for (const decoder of receiveDecoders.values()) {
		try { decoder.delete(); } catch { /* already gone */ }
	}
	receiveDecoders.clear();
	if (receiveTickTimer != null) clearInterval(receiveTickTimer);
	receiveTickTimer = null;
	receiveNextTickAtMs = 0;
	receiveStallForgivenCarryoverBaseline = 0;
	receivePrevRetainedDebtFrames = 0;
	clearReceiveSpeakersCounted();
	receiveKeepaliveArmed = false;
	receiveSubscribeRetryPending.clear();
	// Every receive teardown invalidates pending resubscribe
	// timers captured under the old generation.
	receiveGeneration += 1;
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
	// Drain the queued send backlog on every stop: pausing
	// alone retained 60-160 ms of pre-stop audio (Master and,
	// while proven, direct share) that played out on the next
	// unpause, after mute/PTT/proof-loss had already ended
	// that episode. Counted as dropped send bytes, and
	// under the share counter when the backlog contains
	// direct share (adapter-owned flag: internal stops reach
	// here before StudioIpc could flush).
	drainSendBacklogCounted();
	// Frames already consumed into the player/encoder buffer
	// survive the stream drain; never resume this resource.
	if (player != null) sendResourceDirty = true;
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
// --- Notification read/unread ledger (2026-12-17) ---
// Mention/DM/guild notices carry a persisted read flag, and
// per-channel message watermarks + known guilds/DM channels are
// persisted beside them, so read/unread judgment holds across
// logout, app restart and renderer restart, and notices that
// arrived while logged out are found by the login catch-up
// scan (runDiscordNotificationCatchup). This is separate from
// VC (voice) badge non-retention: voice notices are never
// stored here. The ledger lives in the portable data folder;
// writes are atomic (tmp + rename) and best-effort with a named
// failure counter — a ledger write failure must never break
// the bot, but it is never silent either.
//
// Load-failure invariant (2026-12-17 round17 residual): a
// ledger file is NEVER overwritten while its previous content
// is unknown. The previous code latched "loaded" on any read
// or parse failure and started empty, so the next save
// clobbered the persisted unread judgment that had only
// failed to load. Now, by failure kind:
// - corrupt (bytes read, but not a v1 ledger object): the
//   original is quarantined to a unique `.corrupt-…` sibling
//   (ProfileStore precedent) and only then may a fresh ledger
//   be written. Unread inside corrupt bytes is not salvaged
//   by guessing at partial JSON; the bytes stay recoverable
//   by hand. If the quarantine rename itself fails, saves
//   stay blocked.
// - IO error (non-ENOENT read failure: permission, lock,
//   device): saves are blocked and counted until a retry
//   (attempted before every save and at catch-up, not per
//   gateway message) loads the file; in-memory notices
//   gathered meanwhile are merged with the disk ledger, so a
//   transient lock loses neither the old unread nor the new.
// - explicit discard (token clear / notifications OFF) is
//   the one intent that may overwrite an unloaded file, and
//   a later successful load must not resurrect what was
//   discarded.
const DISCORD_NOTIFICATION_LEDGER_FILE = 'discord-notifications.json';
const DISCORD_NOTIFICATION_LEDGER_CAP = 50;
const DISCORD_CATCHUP_CHANNEL_CAP = 200;
// Watermarks/DM channels were the only unbounded ledger maps:
// every channel the Bot ever saw a message in (and every DM
// author) stayed in memory and in the JSON file forever, and
// each save re-serialized all of them; catch-up also fetched
// every remembered DM channel with no cap. LRU caps keep the
// most recently active locations; an evicted channel simply
// re-seeds its baseline at the next catch-up (its logged-out
// span goes unjudged), so evictions are counted and surfaced,
// never silent.
const DISCORD_NOTIFICATION_WATERMARK_CAP = 1000;
const DISCORD_NOTIFICATION_DM_CHANNEL_CAP = 200;
const DISCORD_CATCHUP_FETCH_LIMIT = 20;
let notificationLedgerLoaded = false;
/** Why the on-disk ledger is still unknown, or null. While
 * set, saves are blocked (see invariant above), live
 * watermarks do not advance past an unjudged span, and the
 * catch-up scan is skipped instead of seeding baselines over
 * the unread it could not read. */
let notificationLedgerLoadFailure: 'io' | 'quarantine-failed' | null = null;
/** Clear/OFF requested while the disk ledger was unloaded:
 * the disk content (notices/watermarks/known guilds, and DM
 * channels too for a token clear) must be discarded, never
 * merged back, when it finally loads. */
let notificationLedgerPendingDiscard: {dmChannels: boolean} | null = null;
let notificationLedgerDirty = false;
let notificationWatermarks = new Map<string, string>();
let notificationKnownGuildIds: Set<string> | null = null;
let notificationDmChannels = new Map<string, string>();
const notificationLedgerDiagnostics = {
	loads: 0, loadFailures: 0, saves: 0, saveFailures: 0,
	loadIoFailures: 0, loadCorruptQuarantined: 0,
	loadQuarantineFailures: 0, loadRecoveredAfterFailure: 0,
	savesBlockedUnloaded: 0,
	markedRead: 0, catchupScans: 0, catchupChannelsScanned: 0,
	catchupNotices: 0, catchupFailures: 0, catchupSeededChannels: 0,
	catchupSkippedCapChannels: 0, catchupTruncatedChannels: 0,
	catchupPossiblyTruncatedChannels: 0, catchupSkippedLedgerUnloaded: 0,
	sinkExceptions: 0, watermarkEvictions: 0, dmChannelEvictions: 0,
};
/** LRU-bounded ledger write: re-setting a key makes it newest;
 * overflow evicts oldest-first and counts each eviction. */
function setNotificationLedgerEntry(
	map: Map<string, string>,
	key: string,
	value: string,
	cap: number,
	counter: 'watermarkEvictions' | 'dmChannelEvictions',
): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > cap) {
		const oldest = map.keys().next().value as string;
		map.delete(oldest);
		notificationLedgerDiagnostics[counter] += 1;
		notificationLedgerDirty = true;
	}
}
function setNotificationWatermark(channelId: string, messageId: string): void {
	setNotificationLedgerEntry(
		notificationWatermarks, channelId, messageId,
		DISCORD_NOTIFICATION_WATERMARK_CAP, 'watermarkEvictions',
	);
}
function setNotificationDmChannel(authorId: string, channelId: string): void {
	setNotificationLedgerEntry(
		notificationDmChannels, authorId, channelId,
		DISCORD_NOTIFICATION_DM_CHANNEL_CAP, 'dmChannelEvictions',
	);
}
export function discordNotificationLedgerDiagnostics(): Readonly<typeof notificationLedgerDiagnostics> {
	return {...notificationLedgerDiagnostics};
}
let notificationLedgerPathOverride: string | null = null;
function notificationLedgerPath(): string | null {
	if (notificationLedgerPathOverride != null) return notificationLedgerPathOverride;
	const configured = getConfiguredUserDataPaths();
	return configured == null ? null : path.join(configured.base, DISCORD_NOTIFICATION_LEDGER_FILE);
}
/** Test seam only: point the ledger at a temp file (or back to
 * the configured path with null) and reset the in-memory
 * ledger state, so load-failure handling can be proven
 * against a real file. Production never calls this; the
 * diagnostics counters stay cumulative (tests read deltas). */
export function resetDiscordNotificationLedgerForTests(file: string | null): void {
	notificationLedgerPathOverride = file;
	notificationLedgerLoaded = false;
	notificationLedgerLoadFailure = null;
	notificationLedgerPendingDiscard = null;
	notificationLedgerDirty = false;
	recentNotifications.length = 0;
	notificationWatermarks = new Map();
	notificationKnownGuildIds = null;
	notificationDmChannels = new Map();
}
function isSnowflakeId(value: unknown): value is string {
	return typeof value === 'string' && /^\d{5,25}$/.test(value);
}
/** Snowflake ordering: true when `candidate` is newer than the
 * watermark (or no watermark exists yet). Non-snowflake input
 * never counts as newer — judgment fails closed. */
export function discordSnowflakeAfter(candidate: unknown, watermark: string | null | undefined): boolean {
	if (!isSnowflakeId(candidate)) return false;
	if (watermark == null) return true;
	if (!isSnowflakeId(watermark)) return true;
	try { return BigInt(candidate) > BigInt(watermark); } catch { return false; }
}
/** Total snowflake order (-1/0/1) for explicit sorting. The
 * old catch-up comparator never returned 0, so equal ids had
 * no defined order. Non-snowflake input falls back to string
 * order; callers filter to snowflakes first. */
export function compareDiscordSnowflakes(a: string, b: string): number {
	if (isSnowflakeId(a) && isSnowflakeId(b)) {
		const left = BigInt(a);
		const right = BigInt(b);
		return left < right ? -1 : left > right ? 1 : 0;
	}
	return a < b ? -1 : a > b ? 1 : 0;
}
function noteNotificationLedgerPendingDiscard(dmChannels: boolean): void {
	if (notificationLedgerLoaded) return;
	// A token clear (DM channels too) is never downgraded by a
	// later notifications-OFF while the disk ledger is unknown.
	notificationLedgerPendingDiscard = {
		dmChannels: dmChannels || notificationLedgerPendingDiscard?.dmChannels === true,
	};
}
function markNotificationLedgerLoaded(recoveredDiskLedger = false): void {
	// Only a disk ledger that actually parsed after a failure
	// counts as recovered; an absent, quarantined or discarded
	// file resolved the failure without recovering unread.
	if (recoveredDiskLedger && notificationLedgerLoadFailure != null) {
		notificationLedgerDiagnostics.loadRecoveredAfterFailure += 1;
	}
	notificationLedgerLoaded = true;
	notificationLedgerLoadFailure = null;
	notificationLedgerPendingDiscard = null;
}
/** Merge a parsed disk ledger into memory. Memory is normally
 * empty here (first load); after an IO failure it may hold
 * notices gathered while the disk was unreadable, so disk
 * notices append behind them (newest-first list, deduped by
 * id and message id), watermarks keep the newer side, known
 * guilds union, and a live DM mapping wins over the disk one.
 * Limits, named: a channel marked read or a guild deleted
 * during the unreadable window can reappear unread from the
 * disk copy, and the 50-notice cap still drops the oldest.
 * Entry-level damage (one malformed notice/watermark) skips
 * only that entry and keeps the recoverable rest. */
function mergeNotificationLedger(parsed: Record<string, unknown>): void {
	const discard = notificationLedgerPendingDiscard;
	if (discard == null) {
		const notices = Array.isArray(parsed.notices) ? parsed.notices : [];
		for (const entry of notices.slice(0, DISCORD_NOTIFICATION_LEDGER_CAP)) {
			if (entry == null || typeof entry !== 'object') continue;
			const notice = entry as DiscordNotification;
			if (notice.kind === 'voice') continue;
			if (typeof notice.id !== 'string' || typeof notice.title !== 'string') continue;
			if (recentNotifications.some((kept) => kept.id === notice.id ||
				(notice.messageId != null && kept.messageId === notice.messageId))) continue;
			recentNotifications.push({...notice, read: notice.read === true});
		}
		if (recentNotifications.length > DISCORD_NOTIFICATION_LEDGER_CAP) {
			recentNotifications.length = DISCORD_NOTIFICATION_LEDGER_CAP;
		}
		if (parsed.watermarks != null && typeof parsed.watermarks === 'object') {
			for (const [channelId, messageId] of Object.entries(parsed.watermarks as Record<string, unknown>)) {
				if (isSnowflakeId(channelId) && isSnowflakeId(messageId) &&
					discordSnowflakeAfter(messageId, notificationWatermarks.get(channelId))) {
					setNotificationWatermark(channelId, messageId);
				}
			}
		}
		if (Array.isArray(parsed.knownGuildIds)) {
			notificationKnownGuildIds ??= new Set();
			for (const guildId of parsed.knownGuildIds.filter(isSnowflakeId)) {
				notificationKnownGuildIds.add(guildId);
			}
		}
	}
	if (discard?.dmChannels !== true &&
		parsed.dmChannels != null && typeof parsed.dmChannels === 'object') {
		for (const [authorId, channelId] of Object.entries(parsed.dmChannels as Record<string, unknown>)) {
			if (isSnowflakeId(authorId) && isSnowflakeId(channelId) &&
				!notificationDmChannels.has(authorId)) {
				setNotificationDmChannel(authorId, channelId);
			}
		}
	}
}
/** Rename corrupt ledger bytes to a unique sibling. Returns
 * the quarantine name, or null when the rename failed (the
 * caller then keeps saves blocked rather than overwriting). */
function quarantineCorruptNotificationLedger(file: string): string | null {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const candidate = `${file}.corrupt-${Date.now()}-${process.pid}${attempt === 0 ? '' : `-${attempt}`}`;
		try {
			// Never rename over an earlier quarantine.
			if (fs.existsSync(candidate)) continue;
			fs.renameSync(file, candidate);
			return path.basename(candidate);
		} catch {
			return null;
		}
	}
	return null;
}
function loadNotificationLedger(retryAfterFailure = false): void {
	if (notificationLedgerLoaded) return;
	// A failed load is retried only where it gates a write or
	// a catch-up scan, never per gateway message: a locked or
	// dead disk must not cost a sync read and a log line for
	// every message the Bot can see.
	if (notificationLedgerLoadFailure != null && !retryAfterFailure) return;
	const file = notificationLedgerPath();
	// Not configured yet: retry on the next call instead of
	// latching an empty ledger for the whole session.
	if (file == null) return;
	let raw: string;
	try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
		if ((error as {code?: string} | null)?.code === 'ENOENT') {
			// Absent file = first run (or deleted while a retry
			// was pending): nothing persisted to protect.
			markNotificationLedgerLoaded();
			return;
		}
		// IO error: the persisted judgment may be perfectly
		// intact behind a lock/permission/device failure, so
		// the file stays untouched and saves stay blocked
		// until a retry loads it. Counted per attempt, logged
		// on the transition into failure only.
		notificationLedgerDiagnostics.loadFailures += 1;
		notificationLedgerDiagnostics.loadIoFailures += 1;
		if (notificationLedgerLoadFailure !== 'io') {
			logger.warn('Discord notification ledger unreadable (IO); saves blocked until it loads', {
				message: error instanceof Error ? error.message : String(error),
			});
		}
		notificationLedgerLoadFailure = 'io';
		return;
	}
	let parsed: Record<string, unknown> | null = null;
	let corruptReason: string | null = null;
	try {
		const candidate: unknown = JSON.parse(raw);
		if (candidate == null || typeof candidate !== 'object' || Array.isArray(candidate)) {
			corruptReason = 'not a ledger object';
		} else if ((candidate as Record<string, unknown>).version != null &&
			(candidate as Record<string, unknown>).version !== 1) {
			// A newer ledger must not be read as v1 and then
			// clobbered by a v1 save on downgrade.
			corruptReason = 'unsupported ledger version';
		} else {
			parsed = candidate as Record<string, unknown>;
		}
	} catch (error) {
		corruptReason = error instanceof Error ? error.message : String(error);
	}
	if (parsed == null) {
		notificationLedgerDiagnostics.loadFailures += 1;
		if (notificationLedgerPendingDiscard != null) {
			// Explicitly discarded while unloaded: do not keep
			// a quarantine copy of what the user erased.
			markNotificationLedgerLoaded();
			return;
		}
		const quarantined = quarantineCorruptNotificationLedger(file);
		if (quarantined == null) {
			notificationLedgerDiagnostics.loadQuarantineFailures += 1;
			if (notificationLedgerLoadFailure !== 'quarantine-failed') {
				logger.warn('Discord notification ledger corrupt and quarantine failed; saves blocked', {
					message: corruptReason ?? 'corrupt',
				});
			}
			notificationLedgerLoadFailure = 'quarantine-failed';
			return;
		}
		notificationLedgerDiagnostics.loadCorruptQuarantined += 1;
		logger.warn('Discord notification ledger corrupt; original quarantined, starting fresh', {
			message: corruptReason ?? 'corrupt',
			quarantined,
		});
		markNotificationLedgerLoaded();
		return;
	}
	mergeNotificationLedger(parsed);
	notificationLedgerDiagnostics.loads += 1;
	markNotificationLedgerLoaded(true);
}
function saveNotificationLedger(): void {
	notificationLedgerDirty = true;
	const file = notificationLedgerPath();
	if (file == null) return;
	// The write gate for the load-failure invariant: retry the
	// load here (a transient lock may have cleared, and the
	// merge then keeps the old unread), and refuse to write
	// over a file whose previous content is still unknown —
	// unless the user explicitly discarded it. Dirty stays
	// set, so the next save attempt retries instead of the
	// in-memory ledger being silently dropped.
	if (!notificationLedgerLoaded) loadNotificationLedger(true);
	if (!notificationLedgerLoaded && notificationLedgerPendingDiscard == null) {
		notificationLedgerDiagnostics.savesBlockedUnloaded += 1;
		return;
	}
	try {
		const payload = JSON.stringify({
			version: 1,
			notices: recentNotifications.filter((notice) => notice.kind !== 'voice')
				.slice(0, DISCORD_NOTIFICATION_LEDGER_CAP),
			watermarks: Object.fromEntries(notificationWatermarks),
			knownGuildIds: notificationKnownGuildIds == null ? null : [...notificationKnownGuildIds],
			dmChannels: Object.fromEntries(notificationDmChannels),
		});
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, payload, 'utf8');
		fs.renameSync(tmp, file);
		notificationLedgerDirty = false;
		notificationLedgerDiagnostics.saves += 1;
		// A discard write over an unloaded file makes the disk
		// content known again: it is exactly what was just
		// written, so later saves need no load.
		if (!notificationLedgerLoaded) markNotificationLedgerLoaded();
	} catch (error) {
		notificationLedgerDiagnostics.saveFailures += 1;
		logger.warn('Discord notification ledger save failed', {
			message: error instanceof Error ? error.message : String(error),
		});
	}
}
/** Token replaced/deleted: the old Bot's notices, watermarks
 * and known locations must not judge the new Bot's unread. */
export function clearDiscordNotificationLedger(): void {
	loadNotificationLedger();
	recentNotifications.length = 0;
	notificationWatermarks = new Map();
	notificationKnownGuildIds = null;
	notificationDmChannels = new Map();
	// Erasing does not need the old content, so a clear may
	// overwrite even an unloaded file — and a later load must
	// never resurrect the old Bot's ledger.
	noteNotificationLedgerPendingDiscard(true);
	saveNotificationLedger();
}
export interface DiscordNotificationReadSelector {
	ids?: ReadonlyArray<string>;
	channelId?: string | null;
	/** DM author: marks that author's DM notices read. */
	authorId?: string | null;
	/** Guild-added notices for this guild only (channel notices
	 * in the guild keep their own judgment). */
	guildId?: string | null;
}
/** Mark retained notices read (target opened / already on
 * screen). Returns how many flipped unread -> read. Voice
 * notices are not in the ledger and are unaffected. */
export function markDiscordNotificationsRead(selector: DiscordNotificationReadSelector): number {
	loadNotificationLedger();
	const ids = selector.ids != null ? new Set(selector.ids) : null;
	let changed = 0;
	for (let i = 0; i < recentNotifications.length; i++) {
		const notice = recentNotifications[i]!;
		if (notice.read === true) continue;
		const match =
			(ids != null && ids.has(notice.id)) ||
			(selector.channelId != null && notice.channelId === selector.channelId) ||
			(selector.authorId != null && notice.kind === 'dm' && notice.authorId === selector.authorId) ||
			(selector.guildId != null && notice.kind === 'guild' && notice.guildId === selector.guildId);
		if (match) {
			recentNotifications[i] = {...notice, read: true};
			changed += 1;
		}
	}
	if (changed > 0) {
		notificationLedgerDiagnostics.markedRead += changed;
		saveNotificationLedger();
	}
	return changed;
}
/** Advance a channel watermark (newest message observed live
 * or by catch-up). Watermarks only move forward. */
function noteNotificationWatermark(channelId: string | null | undefined, messageId: string | null | undefined): void {
	if (!isSnowflakeId(channelId) || !isSnowflakeId(messageId)) return;
	loadNotificationLedger();
	// While the disk ledger is unreadable, do not advance a
	// watermark in memory: merged later it would jump over
	// the logged-out span the disk watermark still marks as
	// unjudged, and those mentions would never be judged.
	// Leaving it lets the next catch-up judge the whole span
	// (live notices dedupe by message id).
	if (notificationLedgerLoadFailure != null) return;
	if (discordSnowflakeAfter(messageId, notificationWatermarks.get(channelId))) {
		setNotificationWatermark(channelId, messageId);
		notificationLedgerDirty = true;
	}
}
/**
 * Notifications master switch (profile setting, wired by
 * StudioIpc). While OFF nothing accumulates and nothing is
 * delivered, so the OFF period can never revive as history
 * when notifications are turned back ON.
 */
let discordNotificationsEnabled = true;
export function setDiscordNotificationsEnabled(enabled: boolean): void {
	discordNotificationsEnabled = enabled;
	if (!enabled) {
		// OFF: nothing accumulates and the OFF period never
		// revives. The ledger is emptied and persisted empty,
		// and watermarks/known guilds are dropped so the next
		// catch-up only re-seeds baselines instead of judging
		// OFF-period arrivals as unread.
		loadNotificationLedger();
		recentNotifications.length = 0;
		notificationWatermarks = new Map();
		notificationKnownGuildIds = null;
		// Same discard rule as a token clear, except the DM
		// channel map is kept (in memory, and from disk when
		// the unloaded ledger finally loads).
		noteNotificationLedgerPendingDiscard(false);
		saveNotificationLedger();
	}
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
	loadNotificationLedger();
	// Voice notices are non-retained (see emitDiscordNotification):
	// filter defensively so history replay can never resurrect a
	// stale VC badge after a renderer/app restart.
	return recentNotifications.filter((notice) => notice.kind !== 'voice');
}

/** Drop any retained voice notices (bot voice leave). Voice
 * notices are no longer stored at all; this also purges any
 * entry recorded before that rule within the same session. */
function purgeRetainedVoiceNotifications(): void {
	for (let i = recentNotifications.length - 1; i >= 0; i--) {
		if (recentNotifications[i]?.kind === 'voice') recentNotifications.splice(i, 1);
	}
}

export function emitDiscordNotification(notification: Omit<DiscordNotification, 'id' | 'createdAt'> & {createdAt?: string}): void {
	if (!discordNotificationsEnabled) return;
	loadNotificationLedger();
	// The same Discord message must not badge twice when live
	// delivery and the login catch-up scan overlap.
	if (notification.messageId != null &&
		recentNotifications.some((notice) => notice.messageId === notification.messageId)) return;
	notificationSeq += 1;
	const full: DiscordNotification = {
		...notification,
		id: `discord-notification-${notificationSeq}-${Date.now().toString(36)}`,
		createdAt: notification.createdAt ?? new Date().toISOString(),
		read: notification.kind === 'voice' ? undefined : notification.read === true,
	};
	// VC notification badges are non-retained: a voice notice is
	// delivered live only and never enters the replayable
	// history (memory, disk, localStorage or profile), so it
	// cannot reappear stale after restart, channel leave or
	// disconnect. Mention/DM/guild history is unchanged.
	if (full.kind !== 'voice') {
		recentNotifications.unshift(full);
		if (recentNotifications.length > DISCORD_NOTIFICATION_LEDGER_CAP) {
			recentNotifications.length = DISCORD_NOTIFICATION_LEDGER_CAP;
		}
		saveNotificationLedger();
	}
	try {
		notificationSink?.(full);
	} catch {
		// A broken notification consumer must not affect the
		// bot, but the lost live delivery (a voice notice has
		// no retained copy) is counted, never silent.
		notificationLedgerDiagnostics.sinkExceptions += 1;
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
export type DiscordHistoryDegradedField =
	| 'reactions'
	| 'attachments'
	| 'embeds'
	| 'stickers'
	| 'thread'
	| 'reply'
	| 'author'
	| 'content'
	| 'createdAt';
export const DISCORD_HISTORY_DEGRADED_FIELD_LABELS: Record<DiscordHistoryDegradedField, string> = {
	reactions: 'リアクション',
	attachments: '添付ファイル',
	embeds: '埋め込み',
	stickers: 'スタンプ',
	thread: 'スレッド',
	reply: '返信先',
	author: '投稿者',
	content: '本文',
	createdAt: '投稿時刻',
};
type DegradedSink = (field: DiscordHistoryDegradedField) => void;

export function mapDiscordEmbeds(
	embeds: Array<EmbedLike> | undefined,
	onDegraded?: DegradedSink,
): Array<DiscordEmbedInfo> {
	if (embeds == null) return [];
	if (!Array.isArray(embeds)) {
		onDegraded?.('embeds');
		return [];
	}
	if (embeds.length > 10) onDegraded?.('embeds');
	const mapped: Array<DiscordEmbedInfo> = [];
	for (const embed of embeds.slice(0, 10)) {
		if (embed == null || typeof embed !== 'object') {
			onDegraded?.('embeds');
			continue;
		}
		const url = (value: unknown): string | null => {
			const safe = safeDiscordHttpsUrl(value);
			if (safe == null && typeof value === 'string' && value !== '') onDegraded?.('embeds');
			return safe;
		};
		if (embed.fields != null && !Array.isArray(embed.fields)) onDegraded?.('embeds');
		const rawFields = Array.isArray(embed.fields) ? embed.fields : [];
		if (rawFields.length > 25) onDegraded?.('embeds');
		mapped.push({
			title: cappedText(embed.title, 256),
			description: cappedText(embed.description, 4096),
			url: url(embed.url),
			color: typeof embed.color === 'number' && Number.isFinite(embed.color) ? embed.color & 0xffffff : null,
			authorName: cappedText(embed.author?.name, 256),
			authorUrl: url(embed.author?.url),
			authorIconUrl: url(embed.author?.iconURL),
			footerText: cappedText(embed.footer?.text, 2048),
			footerIconUrl: url(embed.footer?.iconURL),
			imageUrl: url(embed.image?.url),
			thumbnailUrl: url(embed.thumbnail?.url),
			fields: rawFields.slice(0, 25).map((field) => {
				if (field == null || typeof field !== 'object' || cappedText(field.name, 256) == null || cappedText(field.value, 1024) == null) {
					onDegraded?.('embeds');
				}
				return {
					name: cappedText(field?.name, 256) ?? '',
					value: cappedText(field?.value, 1024) ?? '',
					inline: field?.inline === true,
				};
			}),
			timestamp: cappedText(embed.timestamp, 64),
		});
	}
	return mapped;
}
/**
 * Values of a discord.js collection-shaped field, whatever shape
 * it actually arrived in. History conversion crosses several
 * shapes that look alike but are not interchangeable:
 * Collection/Map (has .values()), a Manager such as
 * message.reactions (no .values(); Collection at .cache), an
 * Array, and a plain object after an IPC/cache serialization
 * boundary stripped the prototype. Assuming one shape threw
 * "…values is not a function" and killed the whole 20-message
 * history for one sub-field. Returns null for an unrecognized
 * shape so callers can tell "empty" from "unreadable": sub-field
 * mappers degrade to [], the history fetch itself fails loudly.
 */
export function discordCollectionValues<V>(value: unknown): Array<V> | null {
	if (value == null) return null;
	if (Array.isArray(value)) return [...value] as Array<V>;
	if (typeof value !== 'object') return null;
	const record = value as {values?: unknown; cache?: unknown};
	if (typeof record.values === 'function') {
		try {
			return [...(record.values as () => Iterable<V>).call(value)];
		} catch {
			return null;
		}
	}
	if (record.cache != null) return discordCollectionValues<V>(record.cache);
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) {
		return Object.values(value as Record<string, V>);
	}
	return null;
}

/**
 * Boundary validation for the history fetch response. The REST
 * hop succeeding is not proof the conversion hop can run: an
 * unrecognized container shape or a malformed entry must land in
 * a named failure here, never crash mid-map with a minified
 * "t.values is not a function" and never masquerade as an
 * empty-but-valid history. An actually empty collection is
 * valid and returns [].
 */
export function validateDiscordHistoryFetch(fetched: unknown): Array<MessageLike> {
	const messages = discordCollectionValues<MessageLike>(fetched);
	if (messages == null) {
		throw new Error('Discord履歴の形式を読み取れませんでした（直近20件）。再取得してください。');
	}
	for (let index = 0; index < messages.length; index++) {
		const message: unknown = messages[index];
		if (message == null || typeof message !== 'object' || typeof (message as {id?: unknown}).id !== 'string') {
			throw new Error(`Discord履歴の${index + 1}件目の形式を読み取れませんでした（直近20件）。再取得してください。`);
		}
	}
	return messages;
}

export function mapDiscordAttachments(
	attachments: CollectionLike<AttachmentLike> | undefined,
	onDegraded?: DegradedSink,
): Array<DiscordAttachmentInfo> {
	const values = discordCollectionValues<AttachmentLike>(attachments);
	if (values == null) {
		if (attachments != null) onDegraded?.('attachments');
		return [];
	}
	const mapped: Array<DiscordAttachmentInfo> = [];
	for (const attachment of values) {
		if (mapped.length >= 10) {
			onDegraded?.('attachments');
			break;
		}
		const url = attachment != null && typeof attachment === 'object'
			? safeDiscordHttpsUrl(attachment.url)
			: null;
		if (url == null) {
			// Dropped (unreadable / non-https): named degradation,
			// never silently the same as "no attachment".
			onDegraded?.('attachments');
			continue;
		}
		mapped.push({
			name: cappedText(attachment.name, 256) ?? '添付ファイル',
			url,
			contentType: cappedText(attachment.contentType, 128),
			size: typeof attachment.size === 'number' && Number.isFinite(attachment.size) ? attachment.size : null,
		});
	}
	return mapped;
}

/** Reaction chips (Fluxer shape: emoji + count + own highlight). */
export function mapDiscordReactions(
	reactions: MessageLike['reactions'],
	onDegraded?: DegradedSink,
): Array<DiscordReactionInfo> {
	// ReactionManager: the Collection is reactions.cache, and it
	// exists (empty) on every message, reacted to or not.
	const values = discordCollectionValues<DiscordReactionLike>(reactions);
	if (values == null) {
		if (reactions != null) onDegraded?.('reactions');
		return [];
	}
	const mapped: Array<DiscordReactionInfo> = [];
	for (const reaction of values) {
		if (mapped.length >= 20) {
			onDegraded?.('reactions');
			break;
		}
		const name = reaction != null && typeof reaction === 'object'
			? cappedText(reaction.emoji?.name, 64)
			: null;
		if (name == null) {
			onDegraded?.('reactions');
			continue;
		}
		if (typeof reaction.count !== 'number' || !Number.isFinite(reaction.count)) {
			onDegraded?.('reactions');
		}
		mapped.push({
			emojiId: typeof reaction.emoji?.id === 'string' && /^\d+$/.test(reaction.emoji.id) ? reaction.emoji.id : null,
			emojiName: name,
			animated: reaction.emoji?.animated === true,
			count: typeof reaction.count === 'number' && Number.isFinite(reaction.count) ? Math.max(0, Math.floor(reaction.count)) : 0,
			me: reaction.me === true,
		});
	}
	return mapped;
}

/**
 * Convert validated history messages, tracking every sub-field
 * that could not be read whole. The message still shows (one bad
 * sub-field must not kill the 20), but the degradation is named
 * per message (degradedFields), summarised in the result warning
 * and counted in state — an unreadable reactions/attachments/
 * embeds field is never silently the same as an empty one.
 */
export function mapDiscordHistoryMessages(
	fetchedMessages: Array<MessageLike>,
	ownUserId: string | null | undefined,
): {
	messages: Array<DiscordMessageInfo>;
	degradedByField: Record<string, number>;
	degradedMessages: number;
	warning: string | null;
} {
	const degradedByField: Record<string, number> = {};
	let degradedMessages = 0;
	const messages = fetchedMessages.map((message) => {
		const degraded = new Set<DiscordHistoryDegradedField>();
		const sink: DegradedSink = (field) => {
			if (!degraded.has(field)) {
				degraded.add(field);
				degradedByField[field] = (degradedByField[field] ?? 0) + 1;
			}
		};
		const read = <T>(field: DiscordHistoryDegradedField, fn: () => T, fallback: T): T => {
			try {
				return fn();
			} catch {
				sink(field);
				return fallback;
			}
		};
		const reactions = read('reactions', () => mapDiscordReactions(message.reactions, sink), []);
		const embeds = read('embeds', () => mapDiscordEmbeds(message.embeds, sink), []);
		const attachments = read('attachments', () => mapDiscordAttachments(message.attachments, sink), []);
		const stickers = read('stickers', () => {
			const values = discordCollectionValues<{name?: string | null}>(message.stickers);
			if (values == null) {
				if (message.stickers != null) sink('stickers');
				return [];
			}
			if (values.length > 10) sink('stickers');
			return values.slice(0, 10).map((sticker) => {
				const name = sticker != null && typeof sticker === 'object' ? cappedText(sticker.name, 100) : null;
				if (name == null) sink('stickers');
				return name ?? 'スタンプ';
			});
		}, []);
		const thread = read('thread', () => {
			if (message.thread == null) return null;
			if (typeof message.thread.id !== 'string' || message.thread.id === '') {
				sink('thread');
				return null;
			}
			const name = cappedText(message.thread.name, 100);
			if (name == null) sink('thread');
			return {id: message.thread.id, name: name ?? 'スレッド', messageCount: message.thread.messageCount ?? null};
		}, null);
		const replyTo = read('reply', () => {
			if (message.reference?.messageId == null) return null;
			const author = message.mentions?.repliedUser?.globalName ?? message.mentions?.repliedUser?.username ?? null;
			if (author == null) sink('reply');
			return {author: author ?? 'メンバー', content: ''};
		}, null);
		const author = read('author', () => {
			const name = message.member?.displayName ?? message.author?.globalName ?? message.author?.username ?? null;
			if (name == null || message.author?.id == null) sink('author');
			return name ?? '(不明)';
		}, '(不明)');
		const content = read('content', () => {
			if (message.content == null) return '';
			if (typeof message.content !== 'string') {
				sink('content');
				return '';
			}
			return message.content;
		}, '');
		const createdAt = read('createdAt', () => {
			if (message.createdAt instanceof Date && Number.isFinite(message.createdAt.getTime())) {
				return message.createdAt.toISOString();
			}
			sink('createdAt');
			return '';
		}, '');
		if (degraded.size > 0) degradedMessages += 1;
		return {
			edited: message.editedAt != null,
			replyTo,
			reactions,
			thread,
			embeds,
			attachments,
			stickers,
			id: message.id,
			author,
			authorUsername: message.author?.username ?? null,
			authorAvatarUrl: safeAvatarUrl(message.member) ?? safeAvatarUrl(message.author),
			authorId: message.author?.id ?? null,
			own: message.author?.id != null && message.author.id === ownUserId,
			pinned: message.pinned ?? false,
			content,
			createdAt,
			...(degraded.size > 0 ? {degradedFields: [...degraded]} : {}),
		};
	});
	const warning = degradedMessages > 0
		? `履歴の一部を表示できませんでした（${degradedMessages}件: ${Object.entries(degradedByField)
				.map(([field, count]) => `${DISCORD_HISTORY_DEGRADED_FIELD_LABELS[field as DiscordHistoryDegradedField] ?? field} ${count}件`)
				.join('、')}）。再取得すると直る場合があります。`
		: null;
	return {messages, degradedByField, degradedMessages, warning};
}

/**
 * History display order: oldest first, by snowflake. The fetch
 * used to be reversed on the assumption that discord.js returns
 * newest first, but that order is promised nowhere in the
 * installed contract (see selectDiscordCatchupNotices: the REST
 * array is copied into a Collection in array order, unsorted),
 * so an oldest-first or shuffled page would have displayed
 * backwards or scrambled. Sorting explicitly makes every page
 * order land the same; the sort is stable, so equal ids keep
 * their fetched relative order.
 */
export function sortDiscordHistoryMessagesForDisplay<T extends {id: string}>(
	messages: Array<T>,
): Array<T> {
	return messages.sort((a, b) => compareDiscordSnowflakes(a.id, b.id));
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
	// B-1 terminal: unknown private-API shape never receives.
	if (receiveContractFailure != null) return receiveContractFailure;
	// DAVE fix not installed on the loaded library: fail
	// closed for receive (named), never decode on the
	// defective upstream path. Before login voiceLib is null
	// and setDiscordReceiving already refuses (no connection).
	if (voiceLib != null) {
		const daveBlock = discordDaveDecryptFixBlockReason(receiveDaveDecryptFixInstalled);
		if (daveBlock != null) return daveBlock;
	}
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

/** Drain every queued byte from a readable backlog. Pure
 * over the read() shape so tests can prove the residual is
 * actually discarded, not merely flagged. */
export function drainDiscordSendBacklog(stream: {
	read: () => Buffer | null;
}): number {
	let dropped = 0;
	for (;;) {
		const chunk = stream.read();
		if (chunk == null || chunk.length === 0) break;
		dropped += chunk.length;
	}
	return dropped;
}

/**
 * Discard queued Discord send audio that contains direct
 * share whose separation proof was lost. The send stream
 * holds 60-160 ms of standing backlog; without this flush a
 * proof flip only stopped NEW share frames while the queued
 * share-containing mix played out to Discord. Master frames
 * queued in the same backlog drop with it (a short hole is
 * the fail-closed cost; the next Master-only frame follows
 * immediately). Returns bytes discarded, counted in state.
 */
/**
 * Over-cap trim of the send backlog, counted: the oldest
 * bytes drop first, and while the backlog contains direct
 * share those oldest bytes are share-containing, so they
 * count under the share counter too (previously only the
 * generic dropped counter moved, understating how much
 * share audio was discarded unplayed). Pure over the
 * read()/readableLength shape for tests.
 */
export function trimDiscordSendBacklog(
	stream: {read: (size: number) => Buffer | null; readonly readableLength: number},
	containsShare: boolean,
): {dropped: number; shareDropped: number} {
	let drop = discordSendBacklogDropBytes(stream.readableLength);
	let dropped = 0;
	while (drop > 0) {
		const chunk = stream.read(Math.min(drop, DISCORD_SEND_FRAME_BYTES));
		if (chunk == null || chunk.length === 0) break;
		dropped += chunk.length;
		drop -= chunk.length;
	}
	return {dropped, shareDropped: containsShare ? dropped : 0};
}

export function flushDiscordShareBacklog(): number {
	try {
		return flushDiscordShareBacklogInner();
	} catch (error) {
		// Callers include a 250 ms watchdog interval and PCM /
		// event callbacks: a throwing resource rebuild (player
		// .play on a dead player) escaped as an uncaught main
		// -process exception instead of a named send stop. The
		// backlog drain inside the rebuild already counted its
		// dropped bytes; stop sending with the reason named
		// rather than queue Master frames behind a resource
		// whose state is unknown.
		voiceError = `Mix送信を停止しました（送信リソース再構築失敗: ${plainDiscordError(error)}）。自動で再試行します。`;
		noteSendRetryBackoff(voiceError);
		resetSending();
		scheduleSendRetry(voiceError);
		return 0;
	}
}

function flushDiscordShareBacklogInner(): number {
	// Share bytes count under the share counter only when
	// the adapter's own flag says the queued backlog actually
	// contains share: a stale StudioIpc flag must not charge
	// a Master-only backlog to it.
	if (sending && restartSendResource != null) {
		// Proof loss while Master keeps sending: draining the
		// stream alone left share frames already consumed
		// into the player/encoder buffer to play out. Play a
		// fresh resource (which drains+counts the stream
		// backlog first) and re-prime with silence; the short
		// hole is the fail-closed cost, Master-only frames
		// queue behind the prime.
		const dropped = restartSendResource();
		const primeBytes = discordSendPrimeBytes(sendBacklogBytes?.() ?? 0);
		if (primeBytes > 0) pcmPush?.(Buffer.alloc(primeBytes));
		// Re-prime silence must not prove Master egress: an
		// awaiting proof re-baselines behind the prime, so
		// only Master frames queued after the flush count.
		if (sendProof === 'awaiting-opus') armSendProof(primeBytes);
		return dropped;
	}
	const dropped = drainSendBacklogCounted();
	if (player != null) sendResourceDirty = true;
	return dropped;
}

/** Feed Master OUT audio (interleaved stereo float32, 48 kHz).
 * No-op unless sending; returns whether the frame was queued.
 * `containsShare` marks bus-252 frames (Master + direct share)
 * so every backlog drain can count share bytes under the
 * share counter without depending on StudioIpc flushing first. */
export function pushDiscordPcm(samples: Float32Array, containsShare = false): boolean {
	if (!sending || voiceStatus !== 'ready') {
		// A share frame arriving after the send already
		// stopped (player error / server mute / disconnect
		// raced the engine tap) is dropped share audio:
		// count it under the share counter instead of
		// vanishing, and never set the backlog flag for a
		// frame that queued nothing.
		if (containsShare) {
			const dropped = samples.length * 2;
			droppedSendBytes += dropped;
			shareBacklogDroppedBytes += dropped;
		}
		return false;
	}
	// Opus baseline at first Master PCM after arming: packets
	// dispatched before this (silence prime) cannot prove
	// that Master audio egresses.
	if (sendProof === 'awaiting-opus' && sendProofBaselineOpus == null) {
		sendProofBaselineOpus = readOpusPacketsSent();
	}
	const chunk = float32ToS16le(samples);
	sendPeakDb = pcmPeakDb(samples);
	if (pcmPush == null) {
		droppedSendBytes += chunk.length;
		if (containsShare) shareBacklogDroppedBytes += chunk.length;
		return false;
	}
	try {
		pcmPush(chunk);
		// Counted only after hand-off: dropped PCM must not
		// satisfy the egress proof's PCM leg.
		sentPcmBytes += chunk.length;
		sentFrames += 1;
		// OR until drained, never last-frame-wins: consumer
		// consumption is unobservable here, so a Master frame
		// queued behind share frames (e.g. after a residual
		// drain) must not clear the flag while share bytes
		// may still be queued. StudioIpc flushes on the
		// 252->253 transition, so the flag normally clears
		// by drain before Master-only frames queue.
		sendBacklogContainsShare = sendBacklogContainsShare || containsShare;
		return true;
	} catch {
		droppedSendBytes += chunk.length;
		if (containsShare) shareBacklogDroppedBytes += chunk.length;
		return false;
	}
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
		sendingIntent,
		sendRetryAttempts,
		sendRetryReason,
		sendRetryNotBeforeMs: sendRetryNotBeforeMs > 0 ? sendRetryNotBeforeMs : null,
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
		dmResolveAttempts,
		dmResolveSuccesses,
		dmResolveFailures,
		dmResolveFailuresByCode: dmResolveByCodeSnapshot(dmResolveFailuresByCode),
		dmResolveProbeFailures,
		dmResolveProbeFailuresByCode: dmResolveByCodeSnapshot(dmResolveProbeFailuresByCode),
		dmResolveLastFailureStage,
		dmResolveLastFailureCode,
		historyDegradedMessages,
		historyDegradedFieldsByField: Object.fromEntries(
			[...historyDegradedFieldsByField.entries()].sort(([a], [b]) => a.localeCompare(b)),
		),
		historyGlobalRateLimitEvents: discordHistoryGate.globalRateLimitCount,
		globalRateLimitRemainingMs: discordHistoryGate.globalRateLimitRemainingMs(),
		globalRateLimitBlockedSends,
		prefetchQueuedCount: prefetchQueued.size,
		prefetchDiscardedCount,
		prefetchFailureCount,
		historyFailureRowsRetained: discordHistoryGate.failureRowCount,
		historyFailureRowsEvicted: discordHistoryGate.failureRowEvictions,
		historyRateLimitRowsCollapsed: discordHistoryGate.rateLimitRowCollapses,
		swrBackgroundRefreshFailures:
			discordCache.backgroundRefreshFailureCount +
			memberRosterCache.backgroundRefreshFailureCount,
		lastSpeakerId,
		sentFrames,
		sendPeakDb: Math.round(sendPeakDb * 10) / 10,
		droppedSendBytes,
		shareBacklogDroppedBytes,
		receivedPackets,
		decodedPackets,
		decodeErrors,
		receivedLostPackets,
		receivedReorderedPackets,
		receivedLatePackets,
		receivedPlcFrames,
		receiveStreamErrors,
		receiveStreamEnds,
		receiveStreamResubscribes,
		receiveQueueDroppedSamples,
		receivePendingDroppedFrames,
		receiveWorkletUnderrunFrames,
		receiveWorkletReprimes,
		receiveWorkletOverflowFrames,
		receiveWorkletTrimmedFrames,
		receiveWorkletNonFiniteSamples,
		receiveSilenceKeepaliveFrames,
		receivePeakDb: Math.round(receivePeakDb * 10) / 10,
		receiveUdpPackets,
		receiveUdpReleasedPackets,
		receiveSpeakingStarts,
		receiveSubscriptions,
		receiveReorderResyncs,
		receiveReorderDroppedPackets,
		receiveDeliverErrors,
		receiveSubscribeFailures,
		receiveSubscribeRetriesScheduled,
		receiveReorderReconnectClears,
		receiveLossConcealmentFrames,
		receiveLossConcealmentSkippedFrames,
		receiveStallForgivenFrames,
		receiveCatchupExtraFrames,
		receiveReorderStallFlushDeferred,
		receiveUdpSsrcs: receiveUdpSsrcSet.size,
		receiveUnknownSsrcPackets,
		receiveUnknownSsrcHeldPackets,
		receiveUnknownSsrcRecoveredPackets,
		receiveUnknownSsrcExpiredPackets,
		receiveFecRecoveredFrames,
		receiveFecUnavailableFrames,
		receiveFecPlcFrames,
		receiveFecFailedFrames,
		receiveFecSkippedFrames,
		receiveUnsubscribedPackets,
		receiveDecryptDroppedPackets,
		receiveSinkDroppedFrames,
		receiveDaveTransitions,
		receiveDaveDecryptFailures,
		receiveDaveNotReadyPackets,
		receiveDaveUnencryptedPackets,
		receiveDaveRecoveries,
		receiveDaveDecryptFixInstalled,
		receiveStreamEvictions,
		receiveSpeakerEvictions,
		receiveReorderInstallFailures,
		receiveSpeakingHandlerMissing,
		receiveVoiceLibVersion,
		receiveContractFailure,
		receiveContractFailures,
		receiveContractCounterFailures,
		receiveDtxGapFrames,
		receiveDeclaredLostFrames,
		receiveDecodedFrames20ms,
		receivePacketsUnder20ms,
		receivePackets20ms,
		receivePackets40ms,
		receivePackets60ms,
		receivePacketsOver60ms,
		receivePacketsOtherDuration,
		receiveSpeakersRoundedMax0Frames: [...receiveSpeakers.values()].filter((s) => s.episodeMaxPacketFrames === 0).length,
		receiveSpeakersRoundedMax1Frame: [...receiveSpeakers.values()].filter((s) => s.episodeMaxPacketFrames === 1).length,
		receiveSpeakersRoundedMax2Frames: [...receiveSpeakers.values()].filter((s) => s.episodeMaxPacketFrames === 2).length,
		receiveSpeakersRoundedMax3Frames: [...receiveSpeakers.values()].filter((s) => s.episodeMaxPacketFrames === 3).length,
		receiveSpeakersRoundedMaxOtherFrames: [...receiveSpeakers.values()].filter((s) => s.episodeMaxPacketFrames > 3).length,
		receiveSpeakersExact60msObserved: [...receiveSpeakers.values()].filter((s) => s.episodeObservedExact60msPacket).length,
		receiveRtpUnlearnedSpeakers: [...reorderBySsrc.values()].filter((e) => e.buffer.learnedFrameSamples() == null).length,
		receiveRtpLearned20msSpeakers: [...reorderBySsrc.values()].filter((e) => e.buffer.learnedFrameSamples() === 960).length,
		receiveRtpLearned40msSpeakers: [...reorderBySsrc.values()].filter((e) => e.buffer.learnedFrameSamples() === 1920).length,
		receiveRtpLearned60msSpeakers: [...reorderBySsrc.values()].filter((e) => e.buffer.learnedFrameSamples() === 2880).length,
		receiveRtpLearnedOtherSpeakers: [...reorderBySsrc.values()].filter((e) => { const v = e.buffer.learnedFrameSamples(); return v != null && v !== 960 && v !== 1920 && v !== 2880; }).length,
		receiveMaxMissingTicks,
		receiveTickPlcFrames,
		receiveTickSilenceFadeFrames,
		lastReceiveRtpAtMs,
		lastReceiveTickAtMs,
		receiveTickFrames,
		receiveSubscriptionsActive: receiveStreams.size,
		receiveSpeakersActive: receiveSpeakers.size,
		receiveSpeakingUsers: (() => {
			try { return discordSpeakingUserIds(connection?.receiver?.speaking).length; }
			catch { return 0; }
		})(),
		receiveStallClassification: classifyReceiveStall({
			receiving,
			lastRtpAgeMs: lastReceiveRtpAtMs == null ? null : Date.now() - lastReceiveRtpAtMs,
			lastTickAgeMs: lastReceiveTickAtMs == null ? null : Date.now() - lastReceiveTickAtMs,
			lastSinkAgeMs: lastReceiveSinkAtMs == null ? null : Date.now() - lastReceiveSinkAtMs,
			subscriptionsActive: receiveStreams.size,
			speakingUsers: (() => {
				try { return discordSpeakingUserIds(connection?.receiver?.speaking).length; }
				catch { return 0; }
			})(),
		}),
		receiveTickPlcTailFrames,
		receiveDeclaredLossPlcFrames,
		receiveTickDeferredFrames,
		receiveUnderrunEpisodes,
		receiveSpeakerSilenceFrames,
		receiveSpeakerTailDrops,
		receiveOnsetSilenceFrames,
		receiveArrivalGapsOver100Ms,
		receiveArrivalGapsOver300Ms,
		receiveArrivalGapExcessOver100Ms,
		receiveArrivalGapExcessOver300Ms,
		receiveArrivalGapExcessMaxMs: Math.round(receiveArrivalGapExcessMaxMs * 10) / 10,
		receiveArrivalGapExcessOver20Ms,
		receiveArrivalGapExcessOver50Ms,
		// Current streak is a level over CURRENT speakers, derived
		// at read time: a stored global stayed stale after the
		// streaking speaker tail-dropped / was evicted / cleared.
		receiveArrivalExcessStreak: Math.max(
			0, ...[...receiveSpeakers.values()].map((sp) => sp.arrivalExcessStreak)),
		receiveArrivalExcessStreakMax,
		receiveUdpGapsMeasured,
		receiveUdpGapsOver100Ms,
		receiveUdpGapsOver300Ms,
		receiveUdpToQueueMeasured,
		receiveUdpToQueueOver20Count,
		receiveUdpToQueueOver50Count,
		receiveDtxGapEvents,
		receiveTickPlcRetroDtxFrames,
		receiveTickPlcRetroLossFrames,
		receiveTickPlcRetroContiguousFrames,
		receiveTickPlcRetroUnresolvedFrames,
		receiveQueueEmptyAtArrivalPackets,
		receiveTickCatchupTicks,
		receiveUdpOpusPackets,
		receiveQueuedPackets,
		receiveSeqIncrement1,
		receiveSeqIncrement2,
		receiveSeqIncrement3,
		receiveSeqIncrementOver3,
		receiveSeqNonPositive,
		receiveSeqMissingPackets,
		receiveRtpContiguousTsStep960,
		receiveRtpContiguousTsStep1920,
		receiveRtpContiguousTsStep2880,
		receiveRtpContiguousTsStepOver2880,
		receiveRtpContiguousTsStepOther,
		receiveUdpPacketBytesUnder200,
		receiveUdpPacketBytes200To500,
		receiveUdpPacketBytesOver500,
		receiveOpusCode0,
		receiveOpusCode1,
		receiveOpusCode2,
		receiveOpusCode3,
		receiveOpusFramesPerPacket1,
		receiveOpusFramesPerPacket2,
		receiveOpusFramesPerPacket3,
		receiveOpusFramesPerPacketOther,
		receiveOpusFrameDuration20Count,
		receiveOpusFrameDuration60Count,
		receiveOpusFrameDurationOtherCount,
		receiveOpusTocUnparsed,
		// Speakers that actually decoded this episode: the
		// diagnostics map also holds PLC/concealment-only entries
		// (created by the mix), which must not read as decoded.
		receiveDecodedSpeakerCount: [...receiveSpeakerDiagnostics.values()]
			.filter((d) => d.decodedPackets > 0).length,
		receiveUdpNonOpusPackets,
		receiveUdpBufferedPackets:
			[...reorderBySsrc.values()].reduce((sum, e) => sum + e.buffer.bufferedCount, 0) +
			receiveUnknownSsrcHold.packetCount,
		receiveDeliverFailedPackets,
		receiveSeqFirstPackets,
		receiveTickPlcRetroPendingFrames: [...receiveSpeakers.values()].reduce(
			(sum, sp) => sum + sp.pendingTickPlcFrames, 0),
		receiveOpusTocPackets,
		receiveDataNoDecoderPackets,
		receiveDecodeFailedPackets,
		receiveDecoderRebuilds,
		receiveDecoderRebuildFailures,
		receiveQueueDeafenedDroppedPackets,
		receiveQueueFailedPackets,
		receiveNotReceivingPackets,
		receiveReleasedUnknownSsrcPackets,
		receiveArrivalGapsMeasured,
		receiveEpisodeCarryoverPackets,
		receiveEpisodeCarryoverHeldPackets,
		receiveEpisodeCarryoverLossFrames,
		receiveEpisodeCarryoverQueuedSamples,
		receiveLossConcealmentCreditedFrames,
		receiveHeldLossFrames: receiveUnknownSsrcHold.lostFrameCount,
		receivePendingFecFrames: receiveFecTokens.size,
		receiveHeldPackets: receiveUnknownSsrcHold.packetCount,
		receiveLastPacketPeakDb: Math.round(receiveLastPacketPeakDb * 10) / 10,
		receiveAdaptiveWindowMs:
			reorderBySsrc.size === 0
				? RECEIVE_REORDER_WINDOW_MS
				: Math.max(...[...reorderBySsrc.values()].map((e) => e.buffer.adaptiveWindowMs())),
		receiveJitterP95Ms: Math.round(
			Math.max(0, ...[...reorderBySsrc.values()].map((e) => e.buffer.jitterP95Ms())) * 10,
		) / 10,
		receiveOpusPlcCapable: opusPlcCapable,
		receiveOpusPlcFrames,
		receiveOpusPlcFallbackFrames,
		receiveNackAvailable: DISCORD_RECEIVE_NACK_AVAILABLE,
		receiveNackRequestsSent: 0,
		receiveRtcpPackets,
		receiveUnrecoverableLostFrames: Math.max(
			0,
			receiveDeclaredLostFrames + receiveEpisodeCarryoverLossFrames -
				receiveFecRecoveredFrames,
		),
		receiveSpeakerDiagnostics: Object.fromEntries(
			[...receiveSpeakerDiagnostics].map(([userId, d]) => [
				userId,
				{
					peakDb: d.peak > 0 ? Math.round(20 * Math.log10(d.peak) * 10) / 10 : -120,
					underrunFrames: d.underrunFrames,
					nonFiniteSamples: d.nonFiniteSamples,
					clippedSamples: d.clippedSamples,
					decodedPackets: d.decodedPackets,
					decodedPackets60ms: d.decodedPackets60ms,
					roundedMaxPacketFrames: d.roundedMaxPacketFrames,
				},
			]),
		),
		// Episode totals, not sums over the bounded diagnostics
		// map: evicting a speaker's entry past the map cap used
		// to move these totals backwards mid-episode.
		receiveSanitizedNonFiniteSamples: receiveSanitizedNonFiniteTotal,
		receiveSanitizedClippedSamples: receiveSanitizedClippedTotal,
		receiveArrivalStage: evaluateDiscordReceiveArrival({
			receiving,
			deafened: discordBotDeafened(),
			udpPackets: receiveUdpPackets,
			speakingStarts: receiveSpeakingStarts,
			subscriptions: receiveSubscriptions,
			streamDataPackets: receivedPackets,
			decodedPackets,
			decodeErrors,
			sinkFrames: receiveSinkFrames,
			rendererSinkFrames: receiveRendererSinkFrames,
		}),
		receiveUserVolumes: Object.fromEntries(receiveUserVolumes),
		notificationLedger: discordNotificationLedgerDiagnostics(),
		connectionStatus: connection?.state?.status ?? 'none',
		rejoinAttempts: (connection as {rejoinAttempts?: number} | null)?.rejoinAttempts ?? 0,
		botSelfMute,
		botSelfDeaf,
		botServerMute,
		botServerDeaf,
		error: lastError,
	};
}

/**
 * Discord REST JSON error code (DiscordAPIError.code), or null.
 * The code is not part of error.message, so message-only matching
 * cannot tell 50007 (DM closed / blocked) from 50278 (no mutual
 * guilds): both messages start "Cannot send messages to this
 * user". Diagnosis needs the code itself, displayed and logged.
 */
export function discordApiErrorCode(error: unknown): number | null {
	if (error == null || typeof error !== 'object') return null;
	const code = (error as {code?: unknown}).code;
	// A Discord REST code is a non-negative safe integer. Anything
	// else (fraction, negative, 1e21, or a digit string so long
	// Number() becomes Infinity) is not a code: accepting it put
	// keys like 'Infinity'/'1e+21' in the by-code maps and showed
	// a fabricated code in the UI instead of 'no REST code'.
	if (typeof code === 'number' && Number.isSafeInteger(code) && code >= 0) return code;
	if (typeof code === 'string' && /^\d+$/.test(code)) {
		const parsed = Number(code);
		if (Number.isSafeInteger(parsed)) return parsed;
	}
	return null;
}

/**
 * Plain-language error reasons; raw library text only as a suffix.
 * The Discord REST code is always shown when present (50007,
 * 50278, 10007, ...): a mapped reason without its code, or an
 * unmapped code dropped entirely, makes distinct failures look
 * identical in the UI and in logs.
 */
export function plainDiscordError(error: unknown): string {
	const text = plainDiscordErrorText(error);
	const code = discordApiErrorCode(error);
	if (code != null && !text.includes(String(code))) {
		return `${text}（Discordエラー ${code}）`;
	}
	return text;
}

function plainDiscordErrorText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const code = discordApiErrorCode(error);
	if (code === 50278 || /no mutual guilds|50278/i.test(message)) {
		return 'DMを送れません。Botと相手に共通サーバーがありません（Discordエラー 50278）。相手がいるサーバーにBotを招待してから再送してください。';
	}
	if (code === 50007) {
		return 'DMを送れません。相手がサーバーメンバーからのDMを閉じているか、Botをブロックしている可能性があります（Discordエラー 50007）。';
	}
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
	if (code === 10007 || /unknown member/i.test(message)) return 'そのユーザーはこのサーバーのメンバーではありません。Botと共通サーバーにいるユーザーのみ対象です。';
	if (code === 10013 || /unknown user/i.test(message)) return 'そのユーザーを解決できませんでした（存在しないか削除済みです）。一覧を更新して再送してください。';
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
		return 'DMを送れません。相手がサーバーメンバーからのDMを閉じているか、Botをブロックしている可能性があります（Discordエラー 50007）。';
	}
	return message;
}

/** Named refusal for a send issued inside a Discord GLOBAL 429
 * wait. The wait is learned on whichever route hit it (history,
 * DM resolution, a send) and stored in the history gate as the
 * single owner; every send path checks it before issuing REST,
 * so a global limit learned from history also stops channel
 * sends, DM sends and edits (and vice versa via fail()). The
 * result carries retryAfterMs + retryAfterGlobal so the caller
 * keeps the draft and can name the wait; nothing was sent. */
export function discordGlobalRateLimitBlock<T = Record<string, never>>(): DiscordActionResult<T> | null {
	const remainingMs = discordHistoryGate.globalRateLimitRemainingMs();
	if (remainingMs <= 0) return null;
	globalRateLimitBlockedSends += 1;
	const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
	lastError = `Discordの全体レート制限に達しました。約${seconds}秒待ってから再送してください（送信は行われていません）。`;
	logger.warn('Discord send blocked by global rate limit', {remainingMs, globalRateLimitBlockedSends});
	return {ok: false, error: lastError, retryAfterMs: remainingMs, retryAfterGlobal: true};
}

function fail<T>(error: unknown): DiscordActionResult<T> {
	const rateLimit = discordRateLimitInfo(error);
	if (rateLimit?.global) discordHistoryGate.noteGlobalRateLimit(rateLimit.retryAfterMs);
	lastError = plainDiscordError(error);
	logger.warn('Discord bot action failed', {message: lastError});
	// Carry the 429 wait (+global) on every failure result, not
	// only DM/history: a channel send or edit that hit the limit
	// must tell its caller how long to honour, and a global wait
	// binds the other send paths through the gate above.
	return {
		ok: false,
		error: lastError,
		...(rateLimit != null
			? {retryAfterMs: rateLimit.retryAfterMs, retryAfterGlobal: rateLimit.global}
			: {}),
	};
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
		// B-1: the library's own version export, checked against
		// the exact pin at join (a caret-resolved or hand-swapped
		// build must name itself, not silently change internals).
		receiveVoiceLibVersion = typeof voiceLib.version === 'string' ? voiceLib.version : null;
		// Upstream 0.19.2 DAVE decrypt defect (transition-0 throw /
		// encrypted-as-Opus / unencrypted counted as failure):
		// patched before any join can create a session. A shape
		// mismatch is named in state, never silently assumed fixed.
		if (!installDaveDecryptFix(voiceLib)) {
			// Named + fail-closed for receive (see
			// discordReceiveBlockReason); login/chat continue.
			voiceError = DISCORD_DAVE_DECRYPT_FIX_MISSING_TEXT;
			logger.warn('Discord DAVE decrypt fix could not be installed (library shape mismatch); receive blocked');
		}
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
			clearDiscordPrefetchQueue();
			client = next;
			applyInvisiblePresence(next);
			// Gateway ready already populated the guild/channel caches;
			// only pay REST when they are empty, then warm every guild's
			// channel list (staggered, channels only).
			if (collectionSize(next.guilds.cache) === 0) { await next.guilds.fetch().catch(() => null); }
			for (const g of [...next.guilds.cache.values()]) prefetchDiscordGuild(g.id);
			// Judge logged-out arrivals (mentions/DM/guild adds)
			// as unread; never blocks or fails the login itself.
			void runDiscordNotificationCatchup(next).catch(() => null);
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
	id?: string;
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

export interface DiscordCatchupMessageLike {
	id: string;
	authorId: string | null;
	authorName: string;
	authorBot: boolean;
	mentionsBot: boolean;
	content: string;
	createdAt: string | null;
}
/**
 * Pure catch-up judgment for one channel: messages newer than
 * the watermark that would have notified live (DM: any author;
 * guild: mentions the Bot) become unread notices, oldest
 * first. Returns the advanced watermark (newest message seen,
 * notified or not) so the same span is never judged twice.
 *
 * Order independence is by construction, not by trusting the
 * fetch: the installed discord.js 14.28.1
 * (src/managers/MessageManager.js, _fetchMany) copies the
 * REST array into a Collection in array order with no sorting,
 * and neither its typings nor the installed discord-api-types
 * query type promise a return order, or which end of the span
 * a limited `after` page is anchored to. So the page is
 * deduped by id and sorted here by snowflake before anything
 * is selected, and the watermark is the maximum fetched id —
 * a shuffled, reversed or duplicate-carrying page judges
 * exactly the same, and no mention is lost to ordering.
 * What a 20-message cap can still lose is named separately by
 * discordCatchupPageCompleteness, never folded into "done".
 */
export function selectDiscordCatchupNotices(
	messages: ReadonlyArray<DiscordCatchupMessageLike>,
	watermark: string | null,
	botId: string | null,
	isDm: boolean,
): {notices: Array<DiscordCatchupMessageLike>; watermark: string | null} {
	const byId = new Map<string, DiscordCatchupMessageLike>();
	for (const message of messages) {
		if (discordSnowflakeAfter(message.id, watermark) && !byId.has(message.id)) {
			byId.set(message.id, message);
		}
	}
	const fresh = [...byId.values()]
		.sort((a, b) => compareDiscordSnowflakes(a.id, b.id));
	let next = watermark;
	for (const message of fresh) {
		if (discordSnowflakeAfter(message.id, next)) next = message.id;
	}
	const notices = fresh.filter((message) =>
		!message.authorBot &&
		(botId == null || message.authorId !== botId) &&
		(isDm || message.mentionsBot));
	return {notices, watermark: next};
}

/**
 * Honest cap judgment for one catch-up page, given that the
 * installed discord.js contract guarantees neither order nor
 * page anchor (see selectDiscordCatchupNotices):
 * - 'complete': a short page, so everything after the
 *   watermark was in it.
 * - 'truncated': a full page whose maximum is still behind
 *   the channel's lastMessageId. More newer messages provably
 *   remain; the watermark advances only to the maximum
 *   fetched, so the next login resumes after it instead of
 *   skipping the rest. Delayed, not lost, and counted.
 * - 'possibly-truncated': a full page that reaches (or cannot
 *   be compared with) lastMessageId. Exactly one page of
 *   arrivals and a newest-anchored page hiding a gap below
 *   its minimum are indistinguishable under the installed
 *   contract. The watermark still advances to the maximum
 *   fetched (holding it would rescan the same page at every
 *   login and never progress), so a hidden gap, if one
 *   existed, is not re-judged — counted in the ledger
 *   diagnostics as that limit, never reported as complete.
 */
export type DiscordCatchupPageCompleteness = 'complete' | 'truncated' | 'possibly-truncated';
export function discordCatchupPageCompleteness(
	fetchedCount: number,
	limit: number,
	maxFetched: string | null,
	lastMessageId: string | null,
): DiscordCatchupPageCompleteness {
	if (fetchedCount < limit) return 'complete';
	if (maxFetched != null && discordSnowflakeAfter(lastMessageId, maxFetched)) return 'truncated';
	return 'possibly-truncated';
}

/**
 * Login catch-up: judge what arrived while logged out.
 * Guilds added meanwhile become guild notices; text channels
 * whose lastMessageId passed the persisted watermark are
 * fetched (bounded) and new Bot mentions become unread
 * notices; known DM channels are fetched the same way.
 * First sight of a channel/guild only seeds the baseline —
 * history from before judgment existed is never flooded as
 * unread. Failures are counted per channel and never block
 * login. Voice notices are not part of this (non-retained).
 */
export async function runDiscordNotificationCatchup(active: ClientLike): Promise<void> {
	if (!discordNotificationsEnabled) return;
	// Login is a retry point for a failed ledger load. If the
	// disk ledger is still unreadable, skip the scan entirely:
	// with no watermarks in memory every channel would only
	// seed a baseline at its last message, jumping over the
	// very logged-out span the unread disk watermark marks as
	// unjudged. Counted, and the next login retries.
	loadNotificationLedger(true);
	if (notificationLedgerLoadFailure != null) {
		notificationLedgerDiagnostics.catchupSkippedLedgerUnloaded += 1;
		logger.warn('Discord notification catch-up skipped; ledger unloaded', {
			reason: notificationLedgerLoadFailure,
		});
		return;
	}
	notificationLedgerDiagnostics.catchupScans += 1;
	const botId = active.user?.id ?? null;
	let scanned = 0;
	const scanChannel = async (
		channel: ChannelLike, guildId: string | null, isDm: boolean, dmAuthorId: string | null,
	): Promise<void> => {
		const watermark = notificationWatermarks.get(channel.id) ?? null;
		const lastMessageId = channel.lastMessageId ?? null;
		if (watermark == null) {
			// Baseline seed only.
			if (isSnowflakeId(lastMessageId)) {
				setNotificationWatermark(channel.id, lastMessageId);
				notificationLedgerDiagnostics.catchupSeededChannels += 1;
				notificationLedgerDirty = true;
			}
			return;
		}
		if (lastMessageId != null && !discordSnowflakeAfter(lastMessageId, watermark)) return;
		if (typeof channel.messages?.fetch !== 'function') return;
		if (scanned >= DISCORD_CATCHUP_CHANNEL_CAP) {
			// Watermark stays, so a later login retries this
			// channel; counted so a guild set that never fits
			// the cap is evidence, not silently unjudged unread.
			notificationLedgerDiagnostics.catchupSkippedCapChannels += 1;
			return;
		}
		scanned += 1;
		notificationLedgerDiagnostics.catchupChannelsScanned += 1;
		try {
			const fetched = await channel.messages.fetch({limit: DISCORD_CATCHUP_FETCH_LIMIT, after: watermark});
			const list = fetched != null && typeof (fetched as CollectionLike<MessageLike>).values === 'function'
				? [...(fetched as CollectionLike<MessageLike>).values()]
				: [];
			const mapped: Array<DiscordCatchupMessageLike> = list.map((message) => ({
				id: message.id,
				authorId: message.author?.id ?? null,
				authorName: message.author?.globalName ?? message.author?.username ?? '不明なユーザー',
				authorBot: message.author?.bot === true,
				mentionsBot: botId != null && (message.mentions?.users?.has?.(botId) ?? false),
				content: message.content ?? '',
				createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : null,
			}));
			const {notices, watermark: next} = selectDiscordCatchupNotices(mapped, watermark, botId, isDm);
			// Cap honesty: a full 20-message page is never
			// silently "caught up" (see
			// discordCatchupPageCompleteness). `next` is the
			// maximum fetched id, or the old watermark when the
			// page held nothing fresh.
			const completeness = discordCatchupPageCompleteness(
				list.length, DISCORD_CATCHUP_FETCH_LIMIT, next, lastMessageId);
			if (completeness === 'truncated') {
				notificationLedgerDiagnostics.catchupTruncatedChannels += 1;
			} else if (completeness === 'possibly-truncated') {
				notificationLedgerDiagnostics.catchupPossiblyTruncatedChannels += 1;
			}
			for (const notice of notices) {
				notificationLedgerDiagnostics.catchupNotices += 1;
				emitDiscordNotification({
					kind: isDm ? 'dm' : 'mention',
					title: isDm ? `Discord DM: ${notice.authorName}` : `Discord メンション: ${notice.authorName}`,
					body: notice.content !== '' ? notice.content.slice(0, 200)
						: messageContentIntentEnabled ? '（本文なし）'
						: '（本文はMessageContentインテント未許可のため表示できません。Developer Portalで有効化するか、Discordモードでチャンネルを開いてください）',
					guildId,
					channelId: channel.id,
					authorId: notice.authorId ?? dmAuthorId,
					messageId: notice.id,
					createdAt: notice.createdAt ?? undefined,
				});
			}
			if (next != null && discordSnowflakeAfter(next, watermark)) {
				setNotificationWatermark(channel.id, next);
				notificationLedgerDirty = true;
			}
		} catch (error) {
			notificationLedgerDiagnostics.catchupFailures += 1;
			logger.warn('Discord notification catch-up channel failed', {
				channelId: channel.id,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};
	try {
		const guilds = [...active.guilds.cache.values()];
		const firstGuildBaseline = notificationKnownGuildIds == null;
		notificationKnownGuildIds ??= new Set();
		for (const guild of guilds) {
			if (!firstGuildBaseline && !notificationKnownGuildIds.has(guild.id)) {
				notificationLedgerDiagnostics.catchupNotices += 1;
				emitDiscordNotification({
					kind: 'guild',
					title: 'Discord: サーバーへ追加されました',
					body: guild.name ?? 'サーバー',
					guildId: guild.id,
					channelId: null,
				});
			}
			notificationKnownGuildIds.add(guild.id);
			for (const channel of guild.channels.cache.values()) {
				if (channel == null) continue;
				const textBased = typeof channel.isTextBased === 'function'
					? channel.isTextBased()
					: channel.type === 0 || channel.type === 5 || channel.type === 11 || channel.type === 12;
				if (!textBased) continue;
				if (!botCanViewChannel(guild, channel)) continue;
				await scanChannel(channel, guild.id, false, null);
			}
		}
		for (const [authorId, channelId] of notificationDmChannels) {
			try {
				const channel = await active.channels.fetch(channelId);
				if (channel != null) await scanChannel(channel, null, true, authorId);
			} catch {
				notificationLedgerDiagnostics.catchupFailures += 1;
			}
		}
	} catch (error) {
		notificationLedgerDiagnostics.catchupFailures += 1;
		logger.warn('Discord notification catch-up failed', {
			message: error instanceof Error ? error.message : String(error),
		});
	}
	if (notificationLedgerDirty) saveNotificationLedger();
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
		if (isSnowflakeId(guild.id)) {
			loadNotificationLedger();
			notificationKnownGuildIds ??= new Set();
			notificationKnownGuildIds.add(guild.id);
			// Persist now: an unsaved known-guild would make the
			// next catch-up re-notify this guild addition.
			saveNotificationLedger();
		}
		prefetchDiscordGuild(guild.id ?? '');
		emitDiscordNotification({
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
		// Watermark every observed message so the login catch-up
		// scan only judges arrivals after this point.
		noteNotificationWatermark(message.channelId ?? message.channel?.id ?? null, message.id ?? null);
		const botId = active.user?.id;
		if (message.author?.bot || (botId != null && message.author?.id === botId)) return;
		const isDm = message.guildId == null || message.channel?.type === 1;
		if (isDm && message.author?.id != null && message.author.id !== botId) {
			// Remember the DM channel so a logged-out DM from a
			// known author can be found by catch-up. A first-ever
			// DM from a new author while logged out cannot be
			// enumerated through the Bot API (documented limit).
			const dmChannelId = message.channelId ?? message.channel?.id ?? null;
			if (isSnowflakeId(message.author.id) && isSnowflakeId(dmChannelId)) {
				loadNotificationLedger();
				if (notificationDmChannels.get(message.author.id) !== dmChannelId) {
					setNotificationDmChannel(message.author.id, dmChannelId);
					saveNotificationLedger();
				}
			}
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
		emitDiscordNotification({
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
			messageId: message.id ?? null,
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
	// A deleted channel/thread can never receive again: drop
	// its watermark instead of retaining it (and re-saving it)
	// for the life of the ledger. Load first so an unloaded
	// disk copy cannot resurrect it on merge.
	const onChannelDeleted = (channel: {guild?: {id?: string}; guildId?: string; id?: string}): void => {
		invalidateFor('channels')(channel);
		if (isSnowflakeId(channel?.id)) {
			loadNotificationLedger();
			if (notificationWatermarks.delete(channel.id)) saveNotificationLedger();
		}
	};
	active.on('channelDelete', onChannelDeleted as never);
	active.on('threadDelete', onChannelDeleted as never);
	active.on('channelUpdate', invalidateFor('channels') as never);
	active.on('guildUpdate', (() => discordCache.invalidate('guilds')) as never);
	active.on('guildDelete', ((guild: {id?: string}) => {
		discordCache.invalidate();
		memberRosterCache.invalidate();
		// Notices for a guild the Bot left can no longer be opened;
		// drop them so history replay cannot resurrect dead badges.
		if (guild?.id != null) {
			// Load first: saving an unloaded ledger from here
			// used to clobber the disk copy, and merging it
			// after the splice would resurrect these notices.
			loadNotificationLedger();
			for (let i = recentNotifications.length - 1; i >= 0; i--) {
				if (recentNotifications[i]?.guildId === guild.id) recentNotifications.splice(i, 1);
			}
			notificationKnownGuildIds?.delete(guild.id);
			saveNotificationLedger();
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
			botVoiceStateFromGateway = true;
			botSelfMute = newState.selfMute ?? false;
			botSelfDeaf = newState.selfDeaf ?? false;
			botServerMute = newState.serverMute ?? false;
			botServerDeaf = newState.serverDeaf ?? false;
			if (voiceStatus === 'ready') refreshBotVoiceBlockError();
			// A server mute/deaf landing mid-send/receive stops the
			// local gate too: state must not keep claiming success.
			if (sending && discordSendBlockReason() != null) { const block = discordSendBlockReason() ?? 'send-blocked'; noteSendRetryBackoff(block); resetSending(); scheduleSendRetry(block); }
			if (discordReceiveBlockReason() == null && receivingBeforeDeafen && voiceStatus === 'ready') {
				// Deafen lifted: resume receive automatically if
				// it was on before deafen (manual toggle not needed).
				receivingBeforeDeafen = false;
				setDiscordReceiving(true);
			}
			if (discordReceiveBlockReason() != null) {
				if (receiving) receivingBeforeDeafen = true;
				// Deafen silences receive playback even when the
				// receive toggle was already off but PCM is still
				// queued: drop streams/queue, not just the flag.
				receiving = false;
				destroyReceiveStreams();
				clearReceiveDecoders();
			}
			notifyVoiceStateChanged();
			return;
		}
		if (newState.member?.user?.bot) return;
		// A user joining the channel the Bot is receiving in
		// gets a subscription immediately, before they speak.
		if (
			receiving &&
			voiceChannelId != null &&
			newState.channelId === voiceChannelId &&
			typeof newState.id === 'string'
		) {
			trySubscribeReceiveUser(newState.id);
		}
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
		emitDiscordNotification({
			kind: 'voice',
			voiceAction: newState.channelId == null ? 'leave' : 'join',
			voicePreviousChannelId: oldState.channelId ?? null,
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

/** Merge fetched active threads into the cached channel
 * set by id (cache wins: it is gateway-live). Pure so the
 * thread-listing contract is testable without a client. */
export function mergeDiscordActiveThreads<T extends {id: string}>(
	cached: Iterable<T>,
	activeThreads: Iterable<T>,
): Map<string, T> {
	const byId = new Map<string, T>();
	for (const channel of cached) byId.set(channel.id, channel);
	for (const thread of activeThreads) {
		if (!byId.has(thread.id)) byId.set(thread.id, thread);
	}
	return byId;
}

/** Reply body validation shared by the action branch. */
export function discordReplyContentError(content: unknown): string | null {
	if (typeof content !== 'string' || content.trim() === '') {
		return '返信本文を入力してください。';
	}
	if (content.length > MAX_MESSAGE_LENGTH) {
		return `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`;
	}
	return null;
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
		// Active threads (text/forum/voice parents): fetched
		// explicitly and merged by id, because the gateway
		// cache only holds threads seen since login. A fetch
		// failure degrades to cache-only listing with the
		// degradation named in the warning, never a silent
		// thread-less list. Archived threads stay out (they
		// reopen on post; active is the readable set).
		let channelById = mergeDiscordActiveThreads(guild.channels.cache.values(), []);
		let threadFetchFailed = false;
		if (typeof guild.channels.fetchActiveThreads === 'function') {
			try {
				const activeThreads = await guild.channels.fetchActiveThreads();
				channelById = mergeDiscordActiveThreads(
					guild.channels.cache.values(),
					activeThreads.threads.values(),
				);
			} catch {
				threadFetchFailed = true;
			}
		}
		const channels: Array<DiscordChannelInfo> = [];
		let viewUnknownCount = 0;
		for (const channel of channelById.values()) {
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
			...(viewUnknownCount > 0 || threadFetchFailed
				? {
						warning: [
							viewUnknownCount > 0
								? `権限「チャンネルを見る」を判定できないチャンネル${viewUnknownCount}件を隠しています。一覧を更新するか、ログインし直してください。Discord側でBotのロール／チャンネルの権限上書きも確認してください。`
								: null,
							threadFetchFailed
								? 'アクティブなスレッド一覧を取得できませんでした（キャッシュ済みスレッドのみ表示）。一覧を更新してください。'
								: null,
						].filter(Boolean).join(' '),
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

/** Test seam only: install the module state a completed
 * login leaves behind (client with gateway handlers
 * registered, loaded voice library + its version, and
 * optionally a decoder constructor; pass null for the
 * constructor to make join import the shipped opusscript
 * itself), or clear it with null. Everything after this
 * boundary is production code: tests call the real
 * joinDiscordVoice, so the receive closure it installs,
 * trySubscribeReceiveUser's default argument, the stream
 * handlers, reorder/DAVE/speaking wiring and the
 * stateChange edges are the shipped ones, never an
 * injected stand-in. Production never calls this; it is
 * not exposed over IPC. What it cannot prove is the login
 * call sites themselves (dynamic discord.js/@discordjs/
 * voice import, registerGatewayHandlers at login) and the
 * real library/network behaviour behind the fakes. */
export function installDiscordVoiceLoginStateForTests(
	state: {
		client: ClientLike;
		voiceLib: Record<string, unknown>;
		opusDecoderCtor?: (new (rate: number, channels: number) => OpusDecoderLike) | null;
	} | null,
): void {
	if (state == null) {
		client = null;
		voiceLib = null;
		receiveVoiceLibVersion = null;
		opusDecoderCtor = null;
		opusPlcCapable = null;
		receiveDaveDecryptFixInstalled = false;
		receiveContractFailure = null;
		botVoiceStateFromGateway = false;
		return;
	}
	client = state.client;
	voiceLib = state.voiceLib;
	receiveVoiceLibVersion = typeof state.voiceLib.version === 'string' ? state.voiceLib.version : null;
	if ('opusDecoderCtor' in state) {
		opusDecoderCtor = state.opusDecoderCtor ?? null;
		opusPlcCapable = null;
	}
	registerGatewayHandlers(state.client);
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
			// Drain the previous stream before replacing it: its
			// backlog belongs to the previous send episode and
			// must neither play out under the new resource nor
			// vanish uncounted (share-containing backlog counts
			// under the share counter here too).
			const dropped = drainSendBacklogCounted();
			const stream = new Readable({read() {}, highWaterMark: DISCORD_SEND_BACKLOG_CAP_BYTES});
			// Play first, reassign handles after: a throwing
			// createAudioResource/play previously left
			// pcmPush/flush pointing at the new unplayed
			// stream, so the stop path drained that empty
			// stream, cleared the share flag, and the old
			// residual backlog's share evidence vanished
			// uncounted. On failure the old handles, flag
			// and dirty mark stay for the next drain/retry.
			player?.play(createAudioResource(stream, {inputType: StreamType.Raw}));
			pcmPush = (chunk) => {
				const trimmed = trimDiscordSendBacklog(stream, sendBacklogContainsShare);
				droppedSendBytes += trimmed.dropped;
				shareBacklogDroppedBytes += trimmed.shareDropped;
				stream.push(chunk);
			};
			sendBacklogBytes = () => stream.readableLength;
			sendBacklogFlush = () => drainDiscordSendBacklog(stream);
			// Fresh resource: nothing pre-stop can play out of
			// it, and the drained stream's share flag is clear
			// (a residual drain failure belonged to the old
			// stream, which this resource replaced).
			sendBacklogContainsShare = false;
			sendResourceDirty = false;
			sendBacklogResidualBytes = 0;
			return dropped;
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
		// Generation guard, same as the connection handlers
		// below: a retired player (previous join, stopped by
		// leave) can still emit error/idle after its successor
		// started sending, and the unguarded handlers reset the
		// NEW send, drained its backlog and paused its player.
		const currentPlayer = player;
		player.on?.('error', ((error: Error) => {
			if (player !== currentPlayer) return;
			voiceError = plainDiscordError(error);
			noteSendRetryBackoff(voiceError);
			resetSending();
			scheduleSendRetry(voiceError);
			logger.warn('Discord voice player error', {message: voiceError});
		}) as never);
		player.on?.('stateChange', ((_old: {status?: string}, next: {status?: string}) => {
			if (player !== currentPlayer) return;
			if (next.status === 'idle' && sending) {
				// Player stopped under an active send (long stall /
				// resource end): say so instead of a silent "sending".
				voiceError = 'Mix送信が停止しました（音声が途切れました）。自動で再試行します。';
				noteSendRetryBackoff(voiceError);
				resetSending();
				scheduleSendRetry(voiceError);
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
		// droppedSendBytes / shareBacklogDroppedBytes are NOT
		// reset on join: they are cumulative stop/drain proof
		// counters, and resetting them here made the published
		// evidence go backwards across a rejoin (a proof-loss
		// backlog drain before the leave read as never having
		// happened after it).
		resetReceiveHopCounters();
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
				if (typeof ctor === 'function') {
					opusDecoderCtor = ctor;
					// B-3: capability-detect real libopus PLC once, on a
					// throwaway instance, before any speaker decodes.
					opusPlcCapable = probeOpusPlcCapability(ctor);
				}
			} catch {
				logger.warn('Discord receive: opusscript unavailable, receive playback disabled');
			}
		}
		if (joinStale()) return {ok: false, error: 'ボイス参加が取り消されました。'};
		voiceStatus = 'connecting';
		voiceError = null;
		// Re-probe the DAVE fix at join (library may have been
		// swapped since login): auto-receive below is blocked
		// by name when it is not installed.
		if (voiceLib != null && !installDaveDecryptFix(voiceLib)) {
			voiceError = DISCORD_DAVE_DECRYPT_FIX_MISSING_TEXT;
			logger.warn('Discord DAVE decrypt fix not installed at join; receive blocked');
		}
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
		// B-1 startup shape contract, before any wrapping: pinned
		// version + receiver.onUdpMessage/ssrcMap.get/subscribe/
		// speaking.on. Mismatch is terminal for receive (named in
		// voiceError and state, receiving blocked); the reorder
		// wrapper is NOT installed into an unknown shape.
		receiveContractFailure = null;
		const receiveContract = probeDiscordVoiceReceiveContract(
			connection.receiver,
			receiveVoiceLibVersion,
		);
		if (!receiveContract.ok) {
			receiveContractFailures += 1;
			receiveContractFailure = discordVoiceContractFailureText(receiveContract.failures);
			voiceError = receiveContractFailure;
			logger.warn('Discord receive private-API contract failure', {
				failures: receiveContract.failures,
				version: receiveVoiceLibVersion,
			});
		} else if (!installReceiveReorder(connection.receiver)) {
			// Synchronous, before networking attaches UDP: reorder/
			// loss layer in front of decrypt/DAVE/decode (remote-peer
			// choppiness; same-host traffic passes through untouched).
			receiveReorderInstallFailures += 1;
		}
		const current = connection;
		// Library debug is the ONLY place DAVE/MLS failures were
		// ever reported, and nothing listened. Classify known
		// DAVE strings into counters/logs only: raw debug text is
		// never logged (the voice WS debug prints whole packets,
		// secret_key and token included).
		current.on?.('debug', ((message: unknown) => {
			if (connection !== current || typeof message !== 'string') return;
			if (/MLS (commit|welcome) errored|Invalidating transition/.test(message)) {
				logger.warn('Discord DAVE MLS transition failure', {
					kind: message.includes('commit') ? 'commit' : message.includes('welcome') ? 'welcome' : 'invalidate',
				});
			}
		}) as never);
		current.on?.('error', ((error: Error) => {
			if (connection !== current) return;
			voiceError = plainDiscordError(error);
			if (voiceStatus !== 'ready') voiceStatus = 'error';
			logger.warn('Discord voice connection error', {message: voiceError});
		}) as never);
		current.on?.('transitioned', ((transitionId: number) => {
			if (connection !== current) return;
			daveTransitionId = typeof transitionId === 'number' ? transitionId : daveTransitionId;
			daveTransitionedAtMs = Date.now();
			// Keep reorder state across a DAVE transition:
			// transport decrypt still succeeds and DAVE failure
			// null-drops the packet in @discordjs/voice 0.19
			// (only transport AEAD failure destroys a stream).
			// Clearing reset every SSRC's expected sequence, so
			// in-flight earlier packets were dropped as late
			// after every participant join/leave, and wiped
			// resubscribe backoff bookkeeping with it.
			receiveDaveTransitions += 1;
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
			if (next.status === 'ready') {
				voiceStatus = 'ready';
				voiceError =
					receiveContractFailure ??
					(voiceLib != null
						? discordDaveDecryptFixBlockReason(receiveDaveDecryptFixInstalled)
						: null);
				// B-1 counter contract: packetsPlayed exists only from
				// the session description on, so this is the first
				// moment it can be probed without false-failing a
				// healthy join. Missing = send proof can never prove;
				// named and counted, receive is not killed for it.
				const counterContract = probeDiscordVoiceCounterContract(current.state);
				if (!counterContract.ok) {
					receiveContractCounterFailures += 1;
					voiceError ??= `Discord音声ライブラリの送出カウンタ契約が一致しません: ${counterContract.failures.join('、')}（送信証明は未証明のままになります）。`;
					logger.warn('Discord voice counter contract failure', {failures: counterContract.failures});
				}
				if (voiceReconnectPending) {
					// B2 reconnect-ready: packets held during
					// signalling belong to neither epoch cleanly;
					// clear the reorder boundary again and
					// resubscribe anyone speaking/present whose
					// stream died with the old transport (the
					// subscribe guard dedupes survivors).
					voiceReconnectPending = false;
					clearReceiveReorderForReconnect();
					if (receiving) {
						for (const userId of discordSpeakingUserIds(current.receiver?.speaking)) {
							trySubscribeReceiveUser(userId);
						}
						subscribeCurrentVoiceOccupants();
					}
				}
				notifyVoiceStateChanged();
			}
			else if (next.status === 'disconnected') {
				voiceStatus = 'disconnected';
				// B2: epoch boundary at disconnect, not at the
				// next packet: buffered old-epoch packets must
				// not flush into the reconnected transport.
				voiceReconnectPending = true;
				clearReceiveReorderForReconnect();
				// Sending stops on disconnect; intent survives and
				// auto-retries (ready edge also resumes via the
				// state sink). Leave/destroy timeout clears intent.
				noteSendRetryBackoff('voice-disconnected');
				resetSending();
				scheduleSendRetry('voice-disconnected');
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
			} else if (
				(next.status === 'signalling' || next.status === 'connecting') &&
				isReceiveReconnectBoundary(voiceStatus, next.status)
			) {
				// Reconnect cycle (non-4014 close / server move):
				// epoch boundary here, not only on 'disconnected'.
				// The ready edge resubscribes occupants/speakers.
				voiceStatus = 'connecting';
				voiceReconnectPending = true;
				clearReceiveReorderForReconnect();
				notifyVoiceStateChanged();
			} else if (next.status === 'destroyed') {
				if (connection === current) {
					voiceReconnectPending = false;
					// Destroyed is terminal for this episode: no
					// auto-rejoin, so intent ends here too (the
					// existing rule, unchanged). Only the retry
					// TIMER is cancelled: a pending backoff
					// deadline stays recorded, and the
					// StudioIpc claim-disqualification guard is
					// never touched here, so neither wait nor
					// disqualification can be reset by a destroy.
					sendingIntent = false;
					cancelSendRetry();
					// Receive ends with the episode, under the
					// same discipline as leave. BEHAVIOUR CHANGE
					// (2026-12-18): destroyed used to clear only
					// the decoders, leaving state idle with
					// receiving=true and every dead per-speaker
					// stream in the map, plus the deafen
					// auto-resume flag, Bot mute/deaf flags and
						// DAVE transition of the dead connection.
					// receiving=false lands before resetSending's
					// notify and before the streams are
					// destroyed, so no sink re-entry and no
					// synchronous close/error can resubscribe.
					// Hop counters and playback evidence survive
					// exactly as on leave (proof reads idle while
					// not receiving); join / receiving enable
					// reset both scopes before any new packet.
					// Deliberate differences from leave:
					// voiceJoinGeneration is NOT bumped, so a
					// join still in flight keeps its own error
					// path instead of reading as cancelled
					// (pending resubscribes die by receive
					// generation + connection identity);
					// resetSending keeps a failed send proof
					// visible; the already-destroyed connection
					// is not destroy()ed again; and the state
					// sink is always notified, because this
					// terminal edge is async, not a user action.
					receiving = false;
					receivingBeforeDeafen = false;
					resetSending();
					// The stream is abandoned here: settle any
					// recorded residual into the counters
					// before the drain handles are nulled.
					settleSendBacklogResidual();
					purgeRetainedVoiceNotifications();
					daveTransitionId = null;
					daveTransitionedAtMs = null;
					botSelfMute = false;
					botSelfDeaf = false;
					botServerMute = false;
					botServerDeaf = false;
					botCanSpeak = true;
					voiceStatus = 'idle';
					voiceGuildId = null;
					voiceChannelId = null;
					pcmPush = null;
					restartSendResource = null;
					sendBacklogBytes = null;
					sendBacklogFlush = null;
					sendResourceDirty = false;
					subscribeReceiveUser = null;
					destroyReceiveStreams();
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
			// Manual-end streams persist across silence, so bound
			// them against occupant churn: evict the oldest.
			while (receiveStreams.size >= RECEIVE_MAX_SPEAKERS) {
				const oldest = receiveStreams.keys().next().value as string;
				receiveStreamEvictions += 1;
				try { receiveStreams.get(oldest)?.destroy?.(); } catch { /* already gone */ }
				receiveStreams.delete(oldest);
				const staleDecoder = receiveDecoders.get(oldest);
				if (staleDecoder != null) {
					receiveDecoders.delete(oldest);
					try { staleDecoder.delete(); } catch { /* already gone */ }
				}
			}
			// Generation-bound resubscribe/retry: the timer fires
			// only in the join + receive generation that
			// scheduled it, on this same connection, while
			// still receiving. Defined before the subscribe try
			// so a subscribe throw (B1) schedules through the
			// exact same path as a stream error/end.
			const scheduleResubscribe = (delay: number): void => {
				pruneBoundedMap(lastReceiveResubscribeAtMs, RECEIVE_USER_MAP_CAP);
				lastReceiveResubscribeAtMs.set(userId, Date.now());
				const capturedJoinGeneration = voiceJoinGeneration;
				const capturedReceiveGeneration = receiveGeneration;
				const subscribe = subscribeReceiveUser;
				scheduleReceiveSubscribeRetry(
					userId,
					delay,
					() =>
						connection === current &&
						isReceiveResubscribeCurrent(
							capturedJoinGeneration,
							capturedReceiveGeneration,
							voiceJoinGeneration,
							receiveGeneration,
							receiving,
						),
					(id) => subscribe?.(id),
				);
			};
			let partialStream: ReturnType<VoiceReceiverLike['subscribe']> | null = null;
			let partialDecoder: OpusDecoderLike | null = null;
			try {
				// Manual end (0), not AfterSilence: occupants are
				// subscribed proactively (below) and the stream
				// must survive silence between utterances. The
				// old silence-timeout end destroyed the stream +
				// decoder 1 s after every utterance, so each new
				// utterance depended on the single speaking-start
				// edge re-subscribing in time; a missed/raced edge
				// lost the whole utterance. Teardown is explicit
				// (leave / receiving off / deafen / destroyed).
				const userStream = connection.receiver.subscribe(userId, {end: {behavior: 0}});
				partialStream = userStream;
				if (isReceiveStreamDead(userStream)) {
					// Library handed back the dying previous
					// subscription (its map clears on 'close'):
					// counted subscribe failure + backoff retry,
					// never handlers on a dead stream.
					throw new Error('Discord receive subscription stream already closed');
				}
				receiveStreams.set(userId, userStream);
				let decoder: OpusDecoderLike | null = null;
				let decoderRetryAtMs = 0;
				let decodeErrorStreak = 0;
				if (opusDecoderCtor != null) {
					try {
						decoder = new opusDecoderCtor(48000, 2);
						receiveDecoders.set(userId, decoder);
					} catch {
						// B1: decoder construction failure is named
						// now, not discovered silently on the first
						// packet. The stream stays (retrying the
						// subscribe cannot fix the ctor); the data
						// handler keeps naming the missing decoder.
						decoder = null;
						receiveSubscribeFailures += 1;
						noteReceiveSinkFailure(
							'Discord受信音声のデコーダ（opusscript）を初期化できないため再生できません。',
						);
					}
					partialDecoder = decoder;
				}
				userStream.on('data', (chunk: Buffer) => {
					if (receiveStreams.get(userId) !== userStream) return;
					// LRU touch: cap eviction picks the least
					// recently active stream, not a speaking one
					// subscribed long ago (speaking-start would
					// not refire for it after eviction).
					receiveStreams.delete(userId);
					receiveStreams.set(userId, userStream);
					// A packet racing receiving-off/destroy must not
					// queue audio or re-arm the silence keepalive
					// into a session that already tore down.
					if (!receiving) return;
					receivedBytes += chunk.length;
					receivedPackets += 1;
					if (!receiveUdpHookInstalled) lastReceiveRtpAtMs = Date.now();
					noteReceiveStreamData(userId);
					if (decoder == null && opusDecoderCtor != null && Date.now() >= decoderRetryAtMs) {
						// Construction can fail transiently (opusscript's
						// shared WASM heap after garbage input); the old
						// code kept decoder=null for the whole session,
						// silencing this speaker forever. Retry at most
						// once per second instead.
						decoderRetryAtMs = Date.now() + 1000;
						try {
							decoder = new opusDecoderCtor(48000, 2);
							receiveDecoders.set(userId, decoder);
							receiveDecoderRebuilds += 1;
						} catch {
							// Named, not silent: the packet below also
							// counts no-decoder, but only this term
							// says reconstruction itself threw (the
							// 1 s retry deadline above bounds it).
							receiveDecoderRebuildFailures += 1;
							decoder = null;
						}
					}
					if (decoder == null) {
						receiveDataNoDecoderPackets += 1;
						// A deferred FEC frame falls back to PLC
						// even when this packet cannot decode.
						resolveReceiveFecToken(userId, null, null);
						noteReceiveSinkFailure(
							'Discord受信音声のデコーダ（opusscript）が無いため再生できません。',
						);
						return;
					}
					// In-band FEC: this packet carries recovery
					// data for the deferred last-lost frame.
					// Resolve before decoding it so recovered
					// PCM queues at the exact gap position.
					// No token (the opusscript norm) = no-op.
					resolveReceiveFecToken(userId, chunk, decoder);
					noteReceiveOpusToc(chunk);
					let pcm: Buffer;
					try {
						// Single PLC layer: no PLC insertion HERE.
						// Declared loss was concealed exactly once, at
						// its queue position before this packet was
						// delivered (libopus PLC when the decoder
						// passed the empty-input probe, waveform fallback otherwise,
						// credited against tick PLC); inserting more
						// frames at decode would lengthen the same gap
						// a second time (double concealment/drone).
						pcm = decoder.decode(chunk);
					} catch {
						// One bad packet must not drop receive; count it
						// so DAVE/decode loss is visible numerically.
						receiveDecodeFailedPackets += 1;
						decodeErrors += 1;
						decodeErrorStreak += 1;
						// A long streak means this decoder instance (or
						// the shared WASM heap behind it) is poisoned:
						// drop it so the next packet rebuilds one
						// instead of failing every frame forever.
						if (decodeErrorStreak >= 50) {
							decodeErrorStreak = 0;
							if (receiveDecoders.get(userId) === decoder) receiveDecoders.delete(userId);
							try { decoder.delete(); } catch { /* already gone */ }
							decoder = null;
							decoderRetryAtMs = 0;
						}
						return;
					}
					// The streak is NOT reset here: decode returning
					// is not recovery while conversion/queueing can
					// still throw on every packet. It resets only
					// once a packet is actually queued (below), so
					// 50 decode throws with queue failures between
					// them still drop the poisoned instance.
					// Decode is not playback: receivedPcmBytes
					// only grows at the sink (receiveTick).
					decodedPackets += 1;
					try {
						const samples = new Float32Array(Math.floor(pcm.length / 2));
						for (let i = 0; i < samples.length; i++) {
							samples[i] = pcm.readInt16LE(i * 2) / 32768;
						}
						receiveLastPacketPeakDb = pcmPeakDb(samples);
						// Episode max, not last packet: Discord ends an
						// utterance with silence frames, so last-packet
						// read -120 dB beside a 0 dB speaker peak (.88).
						if (receiveLastPacketPeakDb > receivePeakDb) receivePeakDb = receiveLastPacketPeakDb;
						if (queueReceivedPcm(userId, samples)) decodeErrorStreak = 0;
					} catch {
						// Decoded but not queued (conversion/queue
						// throw): its own named term of the decoded
						// equation. The old single catch also counted
						// it decode-failed, so one packet sat in both
						// decoded and decodeFailed and TOC no longer
						// equalled their sum.
						receiveQueueFailedPackets += 1;
						receiveDeliverErrors += 1;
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
					// The FEC carrier will never arrive on this
					// stream; PLC-bridge the deferred frame so
					// the retained queue keeps its timeline.
					if (receiving) resolveReceiveFecToken(userId, null, null);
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
					if (delay != null) scheduleResubscribe(delay);
				});
				userStream.on('end', () => {
					if (!releaseStream()) return;
					// Clean end: same queue/PLC retention. If the
					// user is still speaking this end is premature
					// (the silence-timeout end cannot fire
					// mid-speech) and resubscribes with backoff;
					// otherwise the next speaking-start does.
					const stillSpeaking = discordUserIsSpeaking(
						current.receiver?.speaking,
						userId,
					);
					const delay = noteReceiveStreamFailure(userId, false, stillSpeaking);
					if (delay != null) scheduleResubscribe(delay);
				});
				userStream.on('close', () => {
					// Destroy without error/end (library teardown)
					// previously left a dead entry in the map and
					// no resubscribe: the has(userId) guard then
					// silenced the speaker for the session. After
					// error/end/teardown the identity guard makes
					// this a no-op, so recovery fires exactly once.
					if (!releaseStream()) return;
					const delay = noteReceiveStreamFailure(userId, true);
					if (delay != null) scheduleResubscribe(delay);
				});
				// Counted only once the stream + handlers are
				// fully registered: a throw above is a subscribe
				// failure (B1), not a subscription.
				receiveSubscriptions += 1;
			} catch (error) {
				// B1: a failed per-user subscribe must not drop
				// the voice connection, but it must not vanish
				// either. Clean up any partial stream/decoder so
				// the retry is not blocked by the has(userId)
				// guard, count it by name, and retry with the
				// stream-failure backoff while receiving.
				if (partialStream != null && receiveStreams.get(userId) === partialStream) {
					receiveStreams.delete(userId);
					try { partialStream.destroy?.(); } catch { /* already gone */ }
				}
				if (partialDecoder != null && receiveDecoders.get(userId) === partialDecoder) {
					receiveDecoders.delete(userId);
					try { partialDecoder.delete(); } catch { /* already gone */ }
				}
				const delay = noteReceiveSubscribeFailure(userId);
				logger.warn('Discord receive subscribe failed', {
					message: error instanceof Error ? error.message : String(error),
				});
				if (delay != null) scheduleResubscribe(delay);
			}
		};
		if (
			!registerReceiveSpeakingHandler(current.receiver, handleReceiveSpeakingStart) &&
			!hasReceiveSpeakingHandler(current.receiver)
		) {
			receiveSpeakingHandlerMissing += 1;
		}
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
		// Gateway voiceStateUpdate is authoritative; a stale
		// member cache must not overwrite it and block the
		// auto-receive below with a phantom deafen.
		if (!botVoiceStateFromGateway) {
			botSelfMute = guild.members.me?.voice?.selfMute ?? false;
			botSelfDeaf = guild.members.me?.voice?.selfDeaf ?? false;
			botServerMute = guild.members.me?.voice?.serverMute ?? false;
			botServerDeaf = guild.members.me?.voice?.serverDeaf ?? false;
		}
		botCanSpeak = channelPerms == null || channelPerms.has('Speak') || channelPerms.has('Administrator');
		refreshBotVoiceBlockError();
		// Joining a voice channel means hearing it: receiving
		// turns on with the join (the toggle can still stop
		// it). Before this, join left receiving=false and
		// every speaking-start was silently dropped at the
		// subscribe gate until a second, separate toggle —
		// "joined but no receive audio" with no counter
		// naming the closed gate. A deafened Bot stays off
		// with the block reason already surfaced above.
		if (discordReceiveBlockReason() == null) {
			setDiscordReceiving(true);
		}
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
	sendingIntent = false;
	cancelSendRetry();
	voiceJoinGeneration += 1;
	voiceReconnectPending = false;
	// Non-retained VC badges: leaving voice drops any retained
	// voice notice so none can replay stale afterwards.
	purgeRetainedVoiceNotifications();
	const wasSending = sending;
	sending = false;
	// Drain the queued send backlog before dropping the flush
	// handle: leave/disconnect used to null it undrained, so
	// the queued share-containing mix vanished uncounted (and
	// StudioIpc's share flag stayed set into the next join,
	// where a later flush would charge the new stream's
	// Master backlog to the share counter).
	drainSendBacklogCounted();
	// The stream is abandoned here: settle any recorded
	// residual into the counters before the drain handles
	// are nulled below.
	settleSendBacklogResidual();
	stopSendProofTimer();
	sendProof = 'idle';
	sendProofBaselineOpus = null;
	daveTransitionId = null;
	daveTransitionedAtMs = null;
	voiceStatus = 'idle';
	receiving = false;
	receivingBeforeDeafen = false;
	// Evidence retention: do NOT reset playback proof here.
	// Hop counters already survive leave, so resetting only
	// sink/decoded bytes made every post-leave debug copy name
	// mainSinkFrames as the first zero of an episode that had
	// in fact forwarded 10431 bus-252 frames (.88). Proof
	// reads 'idle' while not receiving, and join / receiving
	// enable reset BOTH scopes together before any new packet.
	botSelfMute = false;
	botSelfDeaf = false;
	botServerMute = false;
	botServerDeaf = false;
	botCanSpeak = true;
	destroyReceiveStreams();
	clearReceiveDecoders();
	pcmPush = null;
	restartSendResource = null;
	sendBacklogBytes = null;
	sendBacklogFlush = null;
	sendResourceDirty = false;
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
		// Intent ends: no retry runs while ended (timer
		// cancelled). The backoff deadline is retained so an
		// immediate off/on cannot defeat it.
		sendingIntent = false;
		cancelSendRetry();
		resetSending();
		return {ok: true, data: getDiscordBotState()};
	}
	const intentSurvived = sendingIntent;
	sendingIntent = true;
	if (sending) return {ok: true, data: getDiscordBotState()};
	if (sendRetryNotBeforeMs > Date.now()) {
		// Intent re-assertion (or off/on churn) during the
		// capped backoff: keep waiting, attempts untouched.
		armSendRetryTimer();
		return {ok: false, error: sendRetryWaitError()};
	}
	cancelSendRetry();
	if (sendRetryNotBeforeMs > 0 && intentSurvived) {
		// Due retry whose timer was cancelled (gate pause):
		// this start IS the retry attempt, count it so a
		// failure backs off further instead of restarting
		// the ladder.
		sendRetryAttempts += 1;
	} else if (!intentSurvived) {
		// Fresh intent after any backoff was served.
		sendRetryAttempts = 0;
	}
	sendRetryNotBeforeMs = 0;
	return startDiscordSendingInternal();
}

/** Gate-closed pause: actual sending stops, intent kept.
 * Only the timer is cancelled; a pending backoff deadline
 * survives, so gate churn cannot restart sending early.
 * (Pausing a healthy send has no deadline, so the normal
 * PTT/mute resume stays immediate.) */
export function pauseDiscordSendingForGate(): void {
	cancelSendRetry();
	resetSending();
}

/** Gate-ack failure: actual sending stops fail-closed (the
 * mute/PTT/block gate is unproven, so no Master audio may
 * egress), but the send intent is NOT erased. Callers are
 * exactly the two ack-failure edges: an explicit start
 * attempt while the ack latch is failed (the attempt itself
 * asserts the intent) and a live send whose latest gate
 * report failed its ack. Intent ends only on explicit stop
 * (setDiscordSending(false)), leave, or destroyed — never
 * on this transient proof failure, which used to route
 * through setDiscordSending(false) and silently drop the
 * user's send until they toggled it again by hand.
 *
 * Recovery is the ordinary capped-backoff retry: the
 * not-before deadline is recorded BEFORE resetSending()
 * (whose notify can re-enter resume via the state sink),
 * an already-pending deadline is kept (earliest wins, so
 * repeated ack failures neither shorten nor postpone the
 * wait), and the retry timer obeys sendRetryNotBeforeMs
 * like every other restart path. The StudioIpc retry guard
 * additionally requires the gate ack to be proven again,
 * so the timer can never restart into an unproven gate;
 * guard-blocked retries count and back off to the cap.
 * This never touches consumer-claim disqualification: a
 * disqualified claim stays refused by the guard until
 * explicit recovery, exactly as before. */
export function pauseDiscordSendingForGateAckFailure(): void {
	const intentSurvived = sendingIntent;
	sendingIntent = true;
	if (!intentSurvived && sendRetryNotBeforeMs <= Date.now()) {
		// Fresh explicit start attempt after any earlier
		// backoff was served: restart the ladder, mirroring
		// setDiscordSending(true). A surviving intent or a
		// pending deadline keeps its attempt count.
		sendRetryAttempts = 0;
	}
	noteSendRetryBackoff('gate-ack-failed');
	resetSending();
	scheduleSendRetry('gate-ack-failed');
}

/** Resume after gate opens when intent survives. The retry
 * guard (gate + ack proven + claim not disqualified)
 * applies here too:
 * resume must never bypass disqualification, and neither
 * resume nor a reconnect-ready state-sink call may bypass
 * a pending capped backoff. */
export function resumeDiscordSendingIfIntent(): void {
	if (!sendingIntent || sending) return;
	if (sendRetryNotBeforeMs > Date.now()) {
		armSendRetryTimer();
		return;
	}
	if (sendRetryGuard != null && !sendRetryGuard()) {
		if (sendRetryNotBeforeMs > 0) {
			// Due retry blocked by the guard: count the block
			// now (same accounting as a timer-fired block)
			// and back off further; disqualification itself
			// is never released here.
			sendRetryAttempts += 1;
			sendRetryNotBeforeMs = Date.now() + sendRetryDelayMs(sendRetryAttempts);
			armSendRetryTimer();
		} else {
			scheduleSendRetry(sendRetryReason ?? 'guard-blocked');
		}
		return;
	}
	cancelSendRetry();
	if (sendRetryNotBeforeMs > 0) {
		// Due retry whose timer was cancelled (gate pause):
		// count this attempt like a timer-fired retry.
		sendRetryAttempts += 1;
		sendRetryNotBeforeMs = 0;
	}
	startDiscordSendingInternal();
}

function startDiscordSendingInternal(): DiscordActionResult<DiscordBotState> {
	if (sendRetryNotBeforeMs > Date.now()) {
		// Defense in depth: no caller (resume, reconnect,
		// re-assertion, future paths) starts before the
		// capped-backoff deadline.
		armSendRetryTimer();
		return {ok: false, error: sendRetryWaitError()};
	}
	if (connection == null || player == null || voiceStatus !== 'ready') {
		noteSendRetryBackoff('voice-not-ready');
		resetSending();
		scheduleSendRetry('voice-not-ready');
		return {ok: false, error: voiceError ?? 'ボイスチャンネルに参加していません。先に参加してください。'};
	}
	const sendBlock = discordSendBlockReason();
	if (sendBlock != null) {
		noteSendRetryBackoff(sendBlock);
		resetSending();
		voiceError = sendBlock;
		scheduleSendRetry(sendBlock);
		return {ok: false, error: sendBlock};
	}
	try {
		// Idle player (stopped after a long stall / error) cannot
		// unpause: play a fresh resource. Paused resumes in place.
		const status = player.state?.status;
		if (status === 'idle' || pcmPush == null || sendResourceDirty) {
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
		sendRetryNotBeforeMs = 0;
		cancelSendRetry();
		// Intent only: UI claims sending after Opus proof.
		armSendProof(primeBytes);
	} catch (error) {
		noteSendRetryBackoff(plainDiscordError(error));
		resetSending();
		scheduleSendRetry(plainDiscordError(error));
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
	const blocked = discordGlobalRateLimitBlock<{messageId: string}>();
	if (blocked != null) return blocked;
	try {
		return await discordMessageMutationGate.run(() => sendDiscordMessageInner(channelId, content));
	} catch (error) {
		return fail(error);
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
		// A global 429 may have been learned (history/DM) while
		// this send was resolving: re-check at the REST hop.
		const blockedBeforeSend = discordGlobalRateLimitBlock<{messageId: string}>();
		if (blockedBeforeSend != null) return blockedBeforeSend;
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
			if ('error' in resolved) {
				// A 429 inside DM resolution (member/createDM hop)
				// keeps its retry_after (+global): without it the
				// gate treated the failure as deterministic and the
				// next fetch re-issued inside the wait.
				return {
					ok: false,
					error: resolved.error,
					...(resolved.retryAfterMs != null
						? {
								transientFailure: true,
								retryAfterMs: resolved.retryAfterMs,
								retryAfterGlobal: resolved.retryAfterGlobal === true,
							}
						: {}),
				};
			}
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
		const fetched: unknown = await channel.messages.fetch({limit: capped});
		const staleAfterFetch = sessionStale();
		if (staleAfterFetch != null) return staleAfterFetch;
		const fetchedMessages = validateDiscordHistoryFetch(fetched);
		const mapped = mapDiscordHistoryMessages(
			fetchedMessages,
			(active.user as {id?: string} | null)?.id,
		);
		recordHistoryDegradation(mapped.degradedByField, mapped.degradedMessages);
		const messages = sortDiscordHistoryMessagesForDisplay(mapped.messages);
		return {
			ok: true,
			data: messages,
			...(mapped.warning != null ? {warning: mapped.warning} : {}),
		};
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
				retryAfterGlobal: rateLimit.global,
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

/**
 * DM recipient resolution hops. Every hop failure is a named,
 * coded failure (stage + Discord REST code), counted and logged;
 * none is collapsed into "not a member" or "no shared server".
 * The only valid-empty outcome is a proven non-member (10007)
 * while probing other guilds, and it stays distinct from a
 * fetch failure (50001/429/network/...). Callers return
 * {ok:false,error} for every terminal failure, which is what
 * lets the renderer keep/restore the DM draft instead of
 * treating the send as done.
 */
export type DiscordDmResolveStage =
	| 'guild-fetch'
	| 'member-fetch'
	| 'user-resolve'
	| 'create-dm'
	| 'recipient-mismatch'
	| 'no-path';

export const DISCORD_DM_RESOLVE_STAGE_LABELS: Record<DiscordDmResolveStage, string> = {
	'guild-fetch': 'サーバー取得で失敗',
	'member-fetch': 'メンバー取得で失敗',
	'user-resolve': 'ユーザー解決で失敗',
	'create-dm': 'DMチャンネル作成で失敗',
	'recipient-mismatch': 'DM宛先照合で失敗',
	'no-path': 'DM経路なし',
};

/** Named DM resolution failure: stopped hop + REST code + text. */
export class DiscordDmResolveError extends Error {
	readonly stage: DiscordDmResolveStage;
	readonly code: number | null;
	/** 429 wait carried by the stopped hop, when it was rate
	 * limited. Callers (history gate, dm-send) must honour it
	 * instead of re-issuing inside retry_after; global binds
	 * every route. */
	readonly retryAfterMs: number | null;
	readonly retryAfterGlobal: boolean;
	constructor(stage: DiscordDmResolveStage, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = 'DiscordDmResolveError';
		this.stage = stage;
		this.code = discordApiErrorCode(cause);
		const rateLimit = cause instanceof DiscordDmResolveError
			? (cause.retryAfterMs != null
					? {retryAfterMs: cause.retryAfterMs, global: cause.retryAfterGlobal}
					: null)
			: discordRateLimitInfo(cause);
		this.retryAfterMs = rateLimit?.retryAfterMs ?? null;
		this.retryAfterGlobal = rateLimit?.global === true;
	}
}

/** Terminal DM resolution failure as a result value, carrying
 * any 429 wait so gates/callers honour it. */
export interface DiscordDmResolveFailure {
	error: string;
	retryAfterMs?: number;
	retryAfterGlobal?: boolean;
	/** Stopped hop + REST code, so a caller that owns the terminal
	 * count (dm-send: resolve + send is one attempt) records the
	 * same stage/code the resolve-only path would have. */
	stage?: DiscordDmResolveStage;
	code?: number | null;
}
function dmResolveFailureResult(
	error: DiscordDmResolveError,
	countTerminal = true,
): DiscordDmResolveFailure {
	const text = noteDmResolveFailure(error, countTerminal);
	return {
		error: text,
		stage: error.stage,
		code: error.code,
		...(error.retryAfterMs != null
			? {retryAfterMs: error.retryAfterMs, retryAfterGlobal: error.retryAfterGlobal}
			: {}),
	};
}

/** Display text for a resolution failure: reason (with code)
 * plus the hop that stopped, never a blanket guess. */
export function discordDmResolveErrorText(error: DiscordDmResolveError): string {
	const reason = plainDiscordError(error);
	const stageLabel = DISCORD_DM_RESOLVE_STAGE_LABELS[error.stage];
	return reason.startsWith('DMを送れません')
		? `${reason}（${stageLabel}）`
		: `DM宛先解決で失敗しました（${stageLabel}）。（${reason}）`;
}

/** Count + log a terminal resolution failure and surface it as
 * the adapter's last error. Returns the display text. */
function noteDmResolveFailure(error: DiscordDmResolveError, countTerminal = true): string {
	const text = discordDmResolveErrorText(error);
	if (countTerminal) recordDmResolveFailure(error.stage, error.code);
	if (error.retryAfterGlobal && error.retryAfterMs != null) {
		discordHistoryGate.noteGlobalRateLimit(error.retryAfterMs);
	}
	lastError = text;
	logger.warn('Discord DM recipient resolution failed', {
		stage: error.stage,
		code: error.code,
		message: error.message,
	});
	return text;
}

/** A probe-hop failure another guild/cache may still resolve:
 * counted and logged, never silently dropped. */
function noteDmResolveProbeFailure(error: DiscordDmResolveError): void {
	recordDmResolveProbeFailure(error.code);
	if (error.retryAfterGlobal && error.retryAfterMs != null) {
		discordHistoryGate.noteGlobalRateLimit(error.retryAfterMs);
	}
	logger.warn('Discord DM recipient probe failed (continuing)', {
		stage: error.stage,
		code: error.code,
		message: error.message,
	});
}

/** Recipient proof for a DM channel: type 1, a real channel id,
	 * and positive evidence the other end is exactly the requested
	 * user (recipientId / recipient.id / recipientIds), with no
	 * conflicting id. createDM() resolving is not proof by itself:
	 * a stale/wrong channel must never receive history reads or a
	 * send meant for someone else. discord.js DMChannel.recipientId
	 * is a getter over recipientIds and throws on a partial channel
	 * without them, so every access is guarded; unprovable = false. */
export function discordDmChannelRecipientMatches(
	channel: ChannelLike | null | undefined,
	userId: string,
): boolean {
	if (channel == null || channel.type !== 1) return false;
	if (typeof channel.id !== 'string' || channel.id === '') return false;
	let proven = false;
	try {
		if (channel.recipientId != null) {
			if (channel.recipientId !== userId) return false;
			proven = true;
		}
	} catch { /* partial channel: fall through to other evidence */ }
	try {
		const recipientId = channel.recipient?.id;
		if (recipientId != null) {
			if (recipientId !== userId) return false;
			proven = true;
		}
	} catch { /* as above */ }
	try {
		if (channel.recipientIds != null && channel.recipientIds.includes(userId)) {
			proven = true;
		}
	} catch { /* as above */ }
	return proven;
}

/** Member identity proof: the member (and its user, when present)
	 * must be the requested user before any DM hop runs on it. A
	 * cache entry keyed by one id but carrying another must not
	 * silently redirect the DM. */
export function discordDmMemberMatches(
	member: {id: string; user?: {id?: string} | null},
	userId: string,
): boolean {
	return member.id === userId && (member.user?.id == null || member.user.id === userId);
}

const DM_RECIPIENT_MISMATCH_TEXT =
	'DM宛先を確認できませんでした（相手が一致しません）。一覧を更新して再送してください。';

/** Resolve the Bot DM channel with a user, proving shared-guild
 * membership first (the same rule as dm-send): the named guild's
 * member, else a cached member of any joined guild, else a bounded
 * REST member probe, else an already-open DM channel in cache.
 * Never opens a DM with a user sharing no server with the Bot.
 * A proven member whose createDM/user resolution fails is a
 * terminal named failure (50007/50278/...), not a probe miss. */
export async function resolveDiscordDmChannel(
	active: ClientLike,
	guildId: string | null,
	userId: string,
	options?: {readonly countTerminal?: boolean},
): Promise<ChannelLike | DiscordDmResolveFailure> {
	// countTerminal=false: the caller (dm-send) owns the one
	// terminal count for resolve+send together, so a resolved
	// channel whose send then fails is one failure, not a success
	// plus a failure. Attempts and probe failures always count.
	const countTerminal = options?.countTerminal !== false;
	dmResolveAttempts += 1;
	const succeed = (channel: ChannelLike): ChannelLike => {
		if (countTerminal) dmResolveSuccesses += 1;
		return channel;
	};
	const openFrom = async (
		member: MemberLike,
	): Promise<{channel: ChannelLike} | {failure: DiscordDmResolveError}> => {
		if (!discordDmMemberMatches(member, userId)) {
			return {
				failure: new DiscordDmResolveError(
					'recipient-mismatch',
					new Error(DM_RECIPIENT_MISMATCH_TEXT),
				),
			};
		}
		const create = async (
			createDM: () => Promise<ChannelLike>,
		): Promise<{channel: ChannelLike} | {failure: DiscordDmResolveError}> => {
			let channel: ChannelLike;
			try {
				// Bound call on the owner object: extracting createDM
				// unbound throws before any REST request.
				channel = await createDM();
			} catch (error) {
				return {failure: new DiscordDmResolveError('create-dm', error)};
			}
			if (!discordDmChannelRecipientMatches(channel, userId)) {
				return {
					failure: new DiscordDmResolveError(
						'recipient-mismatch',
						new Error(DM_RECIPIENT_MISMATCH_TEXT),
					),
				};
			}
			return {channel};
		};
		if (member.createDM != null) return create(() => member.createDM!());
		if (member.user?.createDM != null) {
			// The user object is the DM owner here: its id must be
			// proven, not merely non-conflicting.
			if (member.user.id !== userId) {
				return {
					failure: new DiscordDmResolveError(
						'recipient-mismatch',
						new Error(DM_RECIPIENT_MISMATCH_TEXT),
					),
				};
			}
			return create(() => member.user!.createDM!());
		}
		// Member object carries no DM path (partial member/user):
		// resolve the user explicitly instead of giving up unnamed.
		if (active.users?.fetch != null) {
			let user: {id: string; createDM?: () => Promise<ChannelLike>};
			try {
				user = await active.users.fetch(userId);
			} catch (error) {
				return {failure: new DiscordDmResolveError('user-resolve', error)};
			}
			if (user == null || user.id !== userId) {
				return {
					failure: new DiscordDmResolveError(
						'user-resolve',
						new Error('ユーザー解決結果を確認できません。一覧を更新して再送してください。'),
					),
				};
			}
			if (user.createDM != null) return create(() => user.createDM!());
		}
		return {
			failure: new DiscordDmResolveError(
				'no-path',
				new Error('DMチャンネルを開く経路がありません（メンバー／ユーザー解決不可）。一覧を更新して再送してください。'),
			),
		};
	};
	// A named guild is a hint, not proof of the only shared
	// server: a notification DM opened while another guild (or
	// none) is selected names a guild the author may not be in.
	// Proven non-membership (10007) there falls through to the
	// shared-guild probe below instead of failing the DM; every
	// other failure (50001/429/network) stays terminal and named.
	let excludedGuildId: string | null = null;
	if (guildId != null) {
		let guild: GuildLike;
		try {
			guild = await fetchGuild(active, guildId);
		} catch (error) {
			return dmResolveFailureResult(new DiscordDmResolveError('guild-fetch', error), countTerminal);
		}
		const fetched = await fetchMemberResult(guild, userId);
		if (fetched.member == null) {
			if (!fetched.notMember) {
				return dmResolveFailureResult(
					new DiscordDmResolveError('member-fetch', fetched.error),
					countTerminal,
				);
			}
			excludedGuildId = guildId;
		} else {
			const opened = await openFrom(fetched.member);
			if ('failure' in opened) return dmResolveFailureResult(opened.failure, countTerminal);
			return succeed(opened.channel);
		}
	}
	for (const guild of active.guilds.cache.values()) {
		if (guild.id === excludedGuildId) continue;
		const cached = collectionGet(guild.members.cache, userId);
		if (cached == null) continue;
		// Cached membership proves a shared server: a createDM /
		// user-resolution failure here is terminal and named.
		const opened = await openFrom(cached);
		if ('failure' in opened) return dmResolveFailureResult(opened.failure, countTerminal);
		return succeed(opened.channel);
	}
	// Notification DM before any guild is opened: the author shares
	// a server with the Bot, but the member may not be cached
	// (GuildMembers intent off). Bounded REST probe to prove it.
	// 10007 (not a member of that guild) is a valid probe miss;
	// any other failure is recorded and, if nothing proves
	// membership, surfaced instead of the generic no-shared text.
	let probed = 0;
	let firstProbeFailure: DiscordDmResolveError | null = null;
	for (const guild of active.guilds.cache.values()) {
		if (guild.id === excludedGuildId) continue;
		if (probed >= 25) break;
		probed += 1;
		const fetched = await fetchMemberResult(guild, userId);
		if (fetched.member == null) {
			if (!fetched.notMember) {
				const failure = new DiscordDmResolveError('member-fetch', fetched.error);
				noteDmResolveProbeFailure(failure);
				firstProbeFailure ??= failure;
				// A GLOBAL 429 binds every route: probing the
				// remaining guilds cannot succeed inside
				// retry_after and only multiplies REST + probe
				// failures. Stop; the cached-DM check below may
				// still resolve without REST, else this failure
				// is terminal with its wait named.
				if (failure.retryAfterGlobal) break;
			}
			continue;
		}
		const opened = await openFrom(fetched.member);
		if ('failure' in opened) return dmResolveFailureResult(opened.failure, countTerminal);
		return succeed(opened.channel);
	}
	if (active.channels.cache != null) {
		for (const channel of active.channels.cache.values()) {
			if (discordDmChannelRecipientMatches(channel, userId)) {
				return succeed(channel);
			}
		}
	}
	if (firstProbeFailure != null) {
		// Membership could not be proven because member fetches
		// failed, not because no guild is shared: name that.
		return dmResolveFailureResult(firstProbeFailure, countTerminal);
	}
	if (countTerminal) recordDmResolveFailure('member-fetch', 10007);
	const noShared = '共通サーバーを確認できないためDMを送れません／履歴を読めません（そのユーザーはBotと共通サーバーのメンバーではありません。Discordエラー 10007）。相手がいるサーバーにBotを招待してから再試行してください。';
	lastError = noShared;
	logger.warn('Discord DM recipient resolution failed', {
		stage: 'member-fetch',
		code: 10007,
		message: 'no shared guild proven',
	});
	return {error: noShared, stage: 'member-fetch', code: 10007};
}

export interface DiscordDmMemberLike {
	id: string;
	createDM?: () => Promise<ChannelLike>;
	user?: {id?: string; createDM?: () => Promise<ChannelLike>};
}

/**
 * Send one Bot DM to a proven same-server member. Every hop is a
 * bound method call on its owner: discord.js GuildMember.send is
 * TextBasedChannel.send applied to the class and dereferences
 * `this` (this.createDM()), so extracting it into a variable and
 * calling it unbound throws before any REST request — DM failed
 * for every recipient, open or closed, while channel posts
 * (channel.send bound) succeeded. Prefer the explicit hops the
 * history path already proves: createDM() then channel.send(),
 * with the sent message id as proof. The member identity and the
 * DM channel recipient are both verified against the requested
 * user before send() runs, so a wrong/stale channel can never
 * receive the message. There is deliberately no member.send()
 * fallback: it hides the channel, so its recipient cannot be
 * proven before the message leaves (real discord.js members
 * always carry createDM). Throws a named error when no proven
 * path exists.
 */
/** DM send failure tagged with the hop that stopped and the
 * Discord REST error code, so display/log can name both instead
 * of one blanket reason. Message keeps the original text. */
export class DiscordDmSendError extends Error {
	readonly stage: 'create-dm' | 'send' | 'recipient-mismatch' | 'no-path';
	readonly code: number | null;
	constructor(stage: 'create-dm' | 'send' | 'recipient-mismatch' | 'no-path', cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = 'DiscordDmSendError';
		this.stage = stage;
		this.code = discordApiErrorCode(cause);
	}
}

export async function sendDiscordDmToMember(
	member: DiscordDmMemberLike,
	content: string,
	expectedUserId: string = member.id,
): Promise<{id: string}> {
	if (!discordDmMemberMatches(member, expectedUserId)) {
		throw new DiscordDmSendError(
			'recipient-mismatch',
			new Error(DM_RECIPIENT_MISMATCH_TEXT),
		);
	}
	let dmChannel: ChannelLike | null = null;
	try {
		if (member.createDM != null) dmChannel = await member.createDM();
		else if (member.user?.createDM != null) {
			if (member.user.id !== expectedUserId) {
				throw new DiscordDmSendError(
					'recipient-mismatch',
					new Error(DM_RECIPIENT_MISMATCH_TEXT),
				);
			}
			dmChannel = await member.user.createDM();
		}
	} catch (error) {
		if (error instanceof DiscordDmSendError) throw error;
		throw new DiscordDmSendError('create-dm', error);
	}
	if (dmChannel == null) {
		throw new DiscordDmSendError(
			'no-path',
			new Error('DMチャンネルを開けませんでした。ログインし直して再送してください。'),
		);
	}
	if (!discordDmChannelRecipientMatches(dmChannel, expectedUserId)) {
		throw new DiscordDmSendError(
			'recipient-mismatch',
			new Error(DM_RECIPIENT_MISMATCH_TEXT),
		);
	}
	if (typeof dmChannel.send !== 'function') {
		throw new DiscordDmSendError(
			'send',
			new Error('DMチャンネルを開けましたが送信できませんでした。一覧を更新して再送してください。'),
		);
	}
	let sent: {id: string};
	try {
		sent = await dmChannel.send(content);
	} catch (error) {
		throw new DiscordDmSendError('send', error);
	}
	if (sent == null || typeof sent.id !== 'string' || sent.id === '') {
		throw new DiscordDmSendError(
			'send',
			new Error('DM送信結果を確認できません。履歴を確認してから再送してください。'),
		);
	}
	return sent;
}

/**
 * One Bot DM send end to end: resolve the proven DM channel
 * (named guild as hint, else shared-guild probe — a notification
 * DM has no guild of its own) and send on it. Resolve + send is
 * ONE counted attempt with exactly one terminal: the resolver
 * counts the attempt (and probe failures) but not the terminal;
 * this function counts success only after Discord returns the
 * sent message id, and a named failure (stage + REST code) for
 * every other outcome, so the renderer keeps the draft.
 * A global 429 wait blocks before resolution and again at the
 * send hop; a blocked send counts as the attempt's failure only
 * when resolution already counted the attempt.
 */
export async function sendDiscordDmViaResolvedChannel(
	active: ClientLike,
	guildId: string | null,
	userId: string,
	content: string,
): Promise<DiscordActionResult<{messageId: string; userId: string}>> {
	const blocked = discordGlobalRateLimitBlock<{messageId: string; userId: string}>();
	if (blocked != null) return blocked;
	const now = Date.now();
	if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
		return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
	}
	const sessionChanged = (): boolean => client != null && client !== active;
	if (sessionChanged()) {
		return {ok: false, error: 'Discord接続が終了したためDM送信を取り消しました。ログイン後に再送してください。'};
	}
	const resolved = await resolveDiscordDmChannel(active, guildId, userId, {countTerminal: false});
	if ('error' in resolved) {
		recordDmResolveFailure(resolved.stage ?? 'member-fetch', resolved.code ?? null);
		return {
			ok: false,
			error: resolved.error,
			...(resolved.retryAfterMs != null
				? {retryAfterMs: resolved.retryAfterMs, retryAfterGlobal: resolved.retryAfterGlobal === true}
				: {}),
		};
	}
	const failSend = (error: unknown): DiscordActionResult<{messageId: string; userId: string}> => {
		const reason = plainDiscordError(error);
		const code = discordApiErrorCode(error);
		const detail = code != null && !reason.includes(String(code)) ? `Discordエラー ${code}` : null;
		const text = reason.startsWith('DMを送れません')
			? detail
				? `${reason}（DM送信で失敗、${detail}）`
				: `${reason}（DM送信で失敗）`
			: `DMを送れませんでした。（${reason}${detail ? `／DM送信で失敗、${detail}` : '／DM送信で失敗'}）`;
		lastError = text;
		recordDmResolveFailure('send', code);
		logger.warn('Discord DM send failed', {
			stage: 'send',
			code,
			message: error instanceof Error ? error.message : String(error),
		});
		const rateLimit = discordRateLimitInfo(error);
		if (rateLimit?.global) discordHistoryGate.noteGlobalRateLimit(rateLimit.retryAfterMs);
		return {
			ok: false,
			error: text,
			...(rateLimit != null
				? {retryAfterMs: rateLimit.retryAfterMs, retryAfterGlobal: rateLimit.global}
				: {}),
		};
	};
	if (typeof resolved.send !== 'function') {
		return failSend(new Error('DMチャンネルを開けましたが送信できませんでした。一覧を更新して再送してください。'));
	}
	const blockedBeforeSend = discordGlobalRateLimitBlock<{messageId: string; userId: string}>();
	if (blockedBeforeSend != null) {
		recordDmResolveFailure('send', null);
		return blockedBeforeSend;
	}
	if (sessionChanged()) {
		recordDmResolveFailure('send', null);
		return {ok: false, error: 'Discord接続が終了したためDM送信を取り消しました。ログイン後に再送してください。'};
	}
	lastMessageAt = Date.now();
	let sent: {id: string};
	try {
		sent = await resolved.send(content);
	} catch (error) {
		return failSend(error);
	}
	if (sent == null || typeof sent.id !== 'string' || sent.id === '') {
		return failSend(new Error('DM送信結果を確認できません。履歴を確認してから再送してください。'));
	}
	// Sent-message id is the success proof; count it even if the
	// session then changed before the caller could be told.
	dmResolveSuccesses += 1;
	if (sessionChanged()) {
		return {
			ok: false,
			error: 'Discord接続が終了したためDM送信結果を確認できません。ログイン後に履歴を確認してから再送してください。',
		};
	}
	lastError = null;
	discordCache.invalidate('messages:dm:');
	return {ok: true, data: {messageId: sent.id, userId}};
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

export type DiscordMemberFetchResult =
	| {member: MemberLike; error: null; notMember: false}
	| {member: null; error: unknown; notMember: boolean};

/**
 * Cache-first member resolution that never swallows the REST
 * failure: 10007 is the proven not-a-member outcome, every
 * other error (50001, 429, network, malformed result) travels
 * with its code so callers name it instead of guessing
 * "not a member". Discord still enforces permission/hierarchy
 * server-side on the action itself.
 */
export async function fetchMemberResult(
	guild: GuildLike,
	memberId: string,
): Promise<DiscordMemberFetchResult> {
	const hit = collectionGet(guild.members.cache, memberId);
	// A cache entry keyed by memberId but carrying another id is
	// not this member: fall through to REST instead of acting on
	// the wrong person (DM recipient, kick/ban target, ...).
	if (hit != null && hit.id === memberId) return {member: hit, error: null, notMember: false};
	let fetched: MemberLike | null;
	try {
		fetched = await (guild.members.fetch(memberId) as Promise<MemberLike>);
	} catch (error) {
		// Gateway may have filled the cache while REST failed.
		const lateHit = collectionGet(guild.members.cache, memberId);
		if (lateHit != null && lateHit.id === memberId) return {member: lateHit, error: null, notMember: false};
		return {member: null, error, notMember: discordApiErrorCode(error) === 10007};
	}
	if (fetched != null && fetched.id === memberId) {
		return {member: fetched, error: null, notMember: false};
	}
	const lateHit = collectionGet(guild.members.cache, memberId);
	if (lateHit != null && lateHit.id === memberId) return {member: lateHit, error: null, notMember: false};
	return {
		member: null,
		error: new Error('メンバー取得結果を確認できません。一覧を更新して再送してください。'),
		notMember: false,
	};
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

/** Current occupants of the joined voice channel (Bot
 * excluded) from the gateway member cache. Receive
 * subscribes them proactively so no utterance depends on
 * the speaking-start edge; newcomers are subscribed from
 * voiceStateUpdate, and speaking-start remains a fallback
 * for anyone the cache missed. */
export function discordVoiceOccupantIds(
	members: Iterable<{id: string; voice?: {channelId?: string | null} | null}>,
	voiceChannelId: string | null,
	botId: string | null,
): Array<string> {
	if (voiceChannelId == null) return [];
	const ids: Array<string> = [];
	for (const member of members) {
		if (member.id === botId) continue;
		if (member.voice?.channelId === voiceChannelId) ids.push(member.id);
	}
	return ids;
}

function subscribeCurrentVoiceOccupants(): void {
	if (!receiving || subscribeReceiveUser == null || client == null) return;
	try {
		const guild = voiceGuildId != null
			? collectionGet(client.guilds.cache, voiceGuildId)
			: undefined;
		if (guild == null) return;
		for (const userId of discordVoiceOccupantIds(
			guild.members.cache.values(),
			voiceChannelId,
			client.user?.id ?? null,
		)) {
			trySubscribeReceiveUser(userId);
		}
	} catch {
		// Speaking-start fallback still subscribes on speech;
		// the occupant-collection failure itself is named.
		receiveDeliverErrors += 1;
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
	const wasReceiving = receiving;
	receiving = enabled === true;
	if (!receiving) {
		// Manual off cancels deafen auto-resume: the deafen
		// path sets the flag directly, never through here.
		receivingBeforeDeafen = false;
	}
	if (receiving && !wasReceiving) {
		// New episode only: a redundant enable while already
		// receiving must not restart the arrival proof.
		resetReceivePlaybackProof();
		resetReceiveHopCounters();
		receivedPcmBytes = 0;
		// Retry one-time wiring that may have failed at join
		// (receiver/speaking shape absent then). Marker guards
		// keep both exactly-once; failures stay counted.
		if (connection?.receiver != null) {
			if (!installReceiveReorder(connection.receiver)) {
				receiveReorderInstallFailures += 1;
			}
			if (
				!registerReceiveSpeakingHandler(connection.receiver, handleReceiveSpeakingStart) &&
				!hasReceiveSpeakingHandler(connection.receiver)
			) {
				receiveSpeakingHandlerMissing += 1;
			}
		}
	}
	if (!receiving) {
		destroyReceiveStreams();
		clearReceiveDecoders();
	} else {
		// Subscribe to anyone already speaking: speaking 'start'
		// only fires on the next utterance otherwise. The
		// library shape is speaking.users (a Map); SpeakingMap
		// itself has no keys() — reading it subscribed nobody.
		for (const userId of discordSpeakingUserIds(connection?.receiver?.speaking)) {
			trySubscribeReceiveUser(userId);
		}
		// Proactive occupant subscriptions: hearing must not
		// depend on catching the next speaking-start edge.
		subscribeCurrentVoiceOccupants();
		// Prime the renderer ring with silence keepalive before
		// the first utterance, so it never pays the prebuffer
		// hold (or a reprime) on speech onset.
		receiveKeepaliveArmed = true;
		ensureReceiveTick();
		if (opusDecoderCtor == null) {
			voiceError = '受信音声のデコーダ（opusscript）がビルドに含まれていないため、受信音声を再生できません。';
			noteReceiveSinkFailure(voiceError);
		}
	}
	return {ok: true, data: getDiscordBotState()};
}

export type DiscordBotAction =
	| 'receive-user-volume'
	| 'receive-user-volumes'
	| 'message-reply'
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
	if (action === 'dm-send' || action === 'message-edit' || action === 'message-reply') {
		try {
			return await discordMessageMutationGate.run(() =>
				performDiscordActionInner(action, rawPayload),
			);
		} catch (error) {
			return fail(error);
		}
	}
	return performDiscordActionInner(action, rawPayload);
}

async function performDiscordActionInner(
	action: unknown,
	rawPayload: unknown,
): Promise<DiscordActionResult<Record<string, unknown>>> {
	const payload: Payload =
		rawPayload != null && typeof rawPayload === 'object' ? (rawPayload as Payload) : {};
	const guildId = payloadId(payload, 'guildId');
	const rawChannelId = typeof payload.channelId === 'string' ? payload.channelId.trim() : null;
	const dmChannelTarget =
		rawChannelId != null && /^dm:\d{17,20}$/.test(rawChannelId)
			? {guildId, userId: rawChannelId.slice(3)}
			: parseDiscordDmHistoryTarget(rawChannelId);
	// Per-user receive volume: local PCM gain only, no REST,
	// no guild/login requirement (the renderer pushes its
	// persisted map on mount, before any join). Applied in
	// the mix, so the returned percent is the gain in force.
	if (action === 'receive-user-volume') {
		const userId = payloadId(payload, 'userId') ?? payloadId(payload, 'memberId');
		if (userId == null) return {ok: false, error: '音量を変更するユーザーを選択してください。'};
		const percent = payloadNumber(payload, 'volumePercent');
		if (percent == null) return {ok: false, error: '音量（0〜200%）を指定してください。'};
		const stored = setDiscordReceiveUserVolume(userId, percent);
		return {ok: true, data: {userId, volumePercent: stored, gain: stored / 100}};
	}
	if (action === 'receive-user-volumes') {
		const applied = setDiscordReceiveUserVolumes(payload.volumes);
		return {ok: true, data: {applied, volumes: Object.fromEntries(receiveUserVolumes)}};
	}
	// DM send: a notification DM has no guild of its own, and the
	// selected guild may not contain the author, so guildId is a
	// hint for recipient resolution, never a requirement. The
	// resolver proves a shared guild (hint, else probe) before
	// any send. Validate the draft before any resolution hop so
	// an invalid draft never counts as a resolution attempt.
	if (action === 'dm-send') {
		if (typeof payload.content === 'string' && payload.content.length > MAX_MESSAGE_LENGTH) {
			return {ok: false, error: `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`};
		}
		const content = payloadText(payload, 'content', MAX_MESSAGE_LENGTH);
		if (content == null) return {ok: false, error: 'DM本文を入力してください（2000文字まで）。'};
		const userId =
			payloadId(payload, 'memberId') ?? payloadId(payload, 'userId') ?? dmChannelTarget?.userId ?? null;
		if (userId == null) {
			dmResolveAttempts += 1;
			return {
				ok: false,
				error: noteDmResolveFailure(
					new DiscordDmResolveError('member-fetch', new Error('DMの宛先が選択されていません。')),
				),
			};
		}
		if (dmChannelTarget != null && dmChannelTarget.userId !== userId) {
			dmResolveAttempts += 1;
			return {
				ok: false,
				error: noteDmResolveFailure(
					new DiscordDmResolveError('recipient-mismatch', new Error(DM_RECIPIENT_MISMATCH_TEXT)),
				),
			};
		}
		const blocked = discordGlobalRateLimitBlock<Record<string, unknown>>();
		if (blocked != null) return blocked;
		const active = requireClient<Record<string, unknown>>();
		if (!('guilds' in active)) return active;
		return sendDiscordDmViaResolvedChannel(active, guildId, userId, content);
	}
	// Message actions on a DM channel likewise need no selected
	// guild (notification DM); every other action operates on a
	// guild and still requires one.
	const dmMessageAction =
		dmChannelTarget != null &&
		(action === 'message-reply' ||
			action === 'message-edit' ||
			action === 'message-delete' ||
			action === 'message-pin' ||
			action === 'message-unpin' ||
			action === 'message-react' ||
			action === 'message-unreact');
	if (guildId == null && !dmMessageAction) {
		return {ok: false, error: 'サーバーを選択してください。'};
	}
	// A global 429 binds every route: no action issues REST
	// inside the wait, whichever route learned it.
	const blocked = discordGlobalRateLimitBlock<Record<string, unknown>>();
	if (blocked != null) return blocked;
	const active = requireClient<Record<string, unknown>>();
	if (!('guilds' in active)) return active;
	try {
		// Invariant: guild is fetched whenever guildId is present;
		// the only guildless path is a DM message action, whose
		// branches touch guild only for non-DM channels (impossible
		// guildless) — custom-emoji react is guarded below.
		const guild: GuildLike =
			guildId != null ? await fetchGuild(active, guildId) : (null as unknown as GuildLike);
		const channelId = dmChannelTarget != null ? rawChannelId : payloadId(payload, 'channelId');
		let channel: ChannelLike | null = null;
		if (dmChannelTarget != null) {
			const resolved = await resolveDiscordDmChannel(active, guildId, dmChannelTarget.userId);
			if ('error' in resolved) return {ok: false, ...resolved};
			channel = resolved;
		} else if (channelId != null) {
			channel = await resolveChannel(active, channelId).catch(() => null);
		}
		if (channel != null && guildId != null && discordChannelGuildMismatch(channel.guildId, guildId)) {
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
			if (memberId == null) {
				return {ok: false, error: 'メンバーを選択してください。'};
			}
			const fetched = await fetchMemberResult(guild, memberId);
			if (fetched.member != null) return fetched.member;
			// Named, coded failure (10007 not-a-member vs 50001/429/
			// network fetch failure), never one blanket guess.
			const failure = new DiscordDmResolveError('member-fetch', fetched.error);
			const text = `メンバー取得で失敗しました。（${plainDiscordError(failure)}）`;
			lastError = text;
			logger.warn('Discord member fetch failed', {
				stage: failure.stage,
				code: failure.code,
				message: failure.message,
			});
			return {ok: false, error: text};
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
				const blockedBeforeEdit = discordGlobalRateLimitBlock<Record<string, unknown>>();
				if (blockedBeforeEdit != null) return blockedBeforeEdit;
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
					if (guildId == null) {
						return {ok: false, error: 'カスタム絵文字のサーバーを確認できません。サーバーを選択してから再試行してください。'};
					}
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
			case 'message-reply': {
				// Reply in place (text / thread / voice in-chat /
				// DM): same send permission, cooldown and cache
				// invalidation as a plain post, with the reply
				// reference carried by message.reply itself.
				const contentError = discordReplyContentError(payload.content);
				if (contentError != null) return {ok: false, error: contentError};
				const content = payload.content as string;
				if (dmChannelTarget == null) {
					const denied = missingPermission(guild, 'SendMessages', channel);
					if (denied) return denied;
				}
				const now = Date.now();
				if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
					return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
				}
				const message = await fetchMessage();
				if (!('id' in message)) return message;
				if (message.reply == null) return missingMethod('返信');
				const blockedBeforeReply = discordGlobalRateLimitBlock<Record<string, unknown>>();
				if (blockedBeforeReply != null) return blockedBeforeReply;
				if (client !== active) {
					return {ok: false, error: 'Discord接続が終了したため返信を取り消しました。ログイン後に履歴を確認してください。'};
				}
				lastMessageAt = Date.now();
				const sent = await message.reply(content);
				if (client !== active) {
					return {
						ok: false,
						error: 'Discord接続が終了したため返信結果を確認できません。ログイン後に履歴を確認してから再送してください。',
					};
				}
				if (channelId != null) discordCache.invalidate(channelId.startsWith('dm:') ? 'messages:dm:' : `messages:${channelId}:`);
				return {ok: true, data: {messageId: sent.id, replyToMessageId: message.id}};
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
				invalidateMembers(guildId!);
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
				invalidateMembers(guildId!);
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
						discordChannelGuildMismatch(destinationChannel.guildId, guildId!) ||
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
				invalidateMembers(guildId!);
				return {ok: true, data: {memberId: member.id}};
			}
			default:
				return {ok: false, error: '未対応のBotアクションです。'};
		}
	} catch (error) {
		return fail<Record<string, unknown>>(error);
	}
}

/** Full disconnect: leave voice and log out. Fluxer call is untouched. */
export function disconnectDiscordBot(): void {
	sessionGeneration += 1;
	memberIntentEnabled = false;
	messageContentIntentEnabled = false;
	loginInFlight = null;
	// Logout/disconnect keeps the notification ledger: read/
	// unread judgment must survive the logged-out period, and
	// the next login's catch-up scan judges what arrived
	// meanwhile. Only token replace/delete and notifications
	// OFF empty it. Flush any watermark-only updates now.
	if (notificationLedgerDirty) saveNotificationLedger();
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
	clearDiscordPrefetchQueue();
	leaveDiscordVoice();
	const active = client;
	client = null;
	if (active != null) void active.destroy().catch(() => null);
}
