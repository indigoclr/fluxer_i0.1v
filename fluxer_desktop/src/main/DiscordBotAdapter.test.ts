// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	botCanViewChannel,
	discordChannelPermissionState,
	discordHistoryPermissionError,
	DiscordMessageMutationGate,
	DiscordMessageSendTimeoutError,
	DISCORD_MESSAGE_SEND_TIMEOUT_ERROR,
	evaluateDiscordReceivePlayback,
	noteDiscordReceivePlaybackReport,
	performDiscordAction,
	discordApiErrorCode,
	recordDmResolveByCode,
	DISCORD_DM_RESOLVE_BY_CODE_CAP,
	DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY,
	DiscordDmSendError,
	DiscordDmResolveError,
	discordDmResolveErrorText,
	fetchMemberResult,
	resolveDiscordDmChannel,
	discordDmChannelRecipientMatches,
	sendDiscordDmToMember,
	sendDiscordDmViaResolvedChannel,
	sendDiscordMessage,
	plainDiscordError,
	shouldRefetchDiscordHistoryCache,
	withDiscordHistoryTimeout,
	DISCORD_HISTORY_ABANDON_MS,
	DISCORD_HISTORY_BACKOFF_BASE_MS,
	DISCORD_HISTORY_BACKOFF_MAX_MS,
	DISCORD_HISTORY_FETCH_TIMEOUT_MS,
	DISCORD_HISTORY_MAX_ZOMBIES,
	DISCORD_HISTORY_TOTAL_DEADLINE_MS,
	discordHistoryZombieCount,
	discordHistoryRateLimitError,
	DISCORD_HISTORY_MAX_RATE_LIMIT_WAIT_MS,
	disconnectDiscordBot,
	prefetchDiscordGuild,
	discordChannelGuildMismatch,
	discordSendBacklogDropBytes,
	drainDiscordSendBacklog,
	discordSendBacklogDrainOutcome,
	discordSendResidualSettlement,
	trimDiscordSendBacklog,
	flushDiscordShareBacklog,
	pushDiscordPcm,
	discordSendPrimeBytes,
	evaluateDiscordSendProof,
	discordJoinRemainingMs,
	leaveDiscordVoice,
	setDiscordSending,
	pauseDiscordSendingForGate,
	pauseDiscordSendingForGateAckFailure,
	resumeDiscordSendingIfIntent,
	setDiscordSendRetryGuard,
	DISCORD_INTENT_STAGES,
	DISCORD_SEND_BACKLOG_CAP_BYTES,
	DISCORD_SEND_FRAME_BYTES,
	DISCORD_SEND_PRIME_BYTES,
	isDisallowedIntentsError,
	listDiscordMessages,
	normalizeDiscordMessageLimit,
	plcFrame,
	silenceFadeFrame,
	classifyReceiveStall,
	receiveCatchupFrames,
	receiveConsumeFrames,
	RECEIVE_MAX_CATCHUP_FRAMES,
	discordBotDeafenedFromState,
	discordVoiceBlockReason,
	discordDaveDecryptFixBlockReason,
	installDaveDecryptFix,
	getDiscordBotState,
	invalidateDiscordMessageCache,
	invalidateMembers,
	setDiscordMessageActivitySink,
	discordCollectionValues,
	validateDiscordHistoryFetch,
	mapDiscordAttachments,
	mapDiscordEmbeds,
	mapDiscordReactions,
	mapDiscordHistoryMessages,
	sortDiscordHistoryMessagesForDisplay,
	pcmPeakDb,
	queueReceivedPcm,
	discordSpeakingUserIds,
	discordUserIsSpeaking,
	isReceiveResubscribeCurrent,
	receiveStreamFailureCount,
	RtpReorderBuffer,
	installReceiveReorder,
	rtpSeqDiff,
	RECEIVE_REORDER_WINDOW_MS,
	setDiscordReceivePcmSink,
	discordManagerCacheLimits,
	noteReceiveStreamData,
	noteReceiveStreamFailure,
	receiveResubscribeDelayMs,
	receiveSpeakerQueuedSamples,
	setDiscordReceiving,
	scaleDiscordSendPcm,
	withDiscordJoinTimeout,
	discordChannelKindForType,
	isDiscordForumChannelType,
	parseDiscordDmHistoryTarget,
	withDiscordLoginTimeout,
	getDiscordNotifications,
	emitDiscordNotification,
	setDiscordNotificationSink,
	setDiscordNotificationsEnabled,
	markDiscordNotificationsRead,
	clearDiscordNotificationLedger,
	discordSnowflakeAfter,
	compareDiscordSnowflakes,
	selectDiscordCatchupNotices,
	discordCatchupPageCompleteness,
	discordNotificationLedgerDiagnostics,
	resetDiscordNotificationLedgerForTests,
	runDiscordNotificationCatchup,
	evaluateDiscordReceiveArrival,
	normalizeDiscordReceiveUserVolume,
	setDiscordReceiveUserVolume,
	setDiscordReceiveUserVolumes,
	discordReceiveUserGain,
	discordVoiceOccupantIds,
	noteReceiveSubscribeFailure,
	trySubscribeReceiveUser,
	joinDiscordVoice,
	installDiscordVoiceLoginStateForTests,
	DISCORD_VOICE_PINNED_VERSION,
	scheduleReceiveSubscribeRetry,
	clearReceiveReorderForReconnect,
	registerReceiveSpeakingHandler,
	queueReceiveLossConcealment,
	receiveStallSchedule,
	RECEIVE_QUEUE_CAP_FRAMES,
	RECEIVE_MAX_STALL_DEBT_FRAMES,
	mergeDiscordActiveThreads,
	discordReplyContentError,
	classifyReceiveReleaseHop,
	isReceiveStreamDead,
	isReceiveReconnectBoundary,
	hasReceiveSpeakingHandler,
	resetReceiveHopCounters,
	RECEIVE_MAX_SPEAKERS,
	ReceiveUnknownSsrcHold,
	RECEIVE_UNKNOWN_SSRC_HOLD_MS,
	RECEIVE_UNKNOWN_SSRC_HOLD_CAP_PACKETS,
	planReceiveLossConcealment,
	armReceiveFecToken,
	resolveReceiveFecToken,
	hasReceiveFecToken,
	clearReceiveFecTokens,
	opusDecoderSupportsFec,
	tryDecodeOpusFec,
	sanitizeReceiveSpeakerFrame,
	isRtcpShapedPacket,
	DISCORD_RECEIVE_NACK_AVAILABLE,
	DISCORD_RECEIVE_LOSS_CEILING,
	RECEIVE_REORDER_WINDOW_MAX_MS,
	RECEIVE_REORDER_MAX_PACKETS,
} from './DiscordBotAdapter';

function guildWithMe(): never {
	return {members: {me: {id: '1'}}} as never;
}
function channelWith(perms: Array<string> | null): never {
	return {
		id: '2',
		type: 0,
		permissionsFor: () =>
			perms == null ? null : {has: (p: string) => perms.includes(p), toArray: () => perms},
	} as never;
}

describe('hidden Discord channels', () => {
	it('excludes channels without ViewChannel (incl. overwrites)', () => {
		expect(botCanViewChannel(guildWithMe(), channelWith(['SendMessages']))).toBe(false);
		expect(botCanViewChannel(guildWithMe(), channelWith([]))).toBe(false);
	});
	it('includes viewable and administrator channels', () => {
		expect(botCanViewChannel(guildWithMe(), channelWith(['ViewChannel']))).toBe(true);
		expect(botCanViewChannel(guildWithMe(), channelWith(['Administrator']))).toBe(true);
	});
	it('fails closed when permissions are unknown (hidden must not leak)', () => {
		expect(botCanViewChannel(guildWithMe(), channelWith(null))).toBe(false);
		expect(botCanViewChannel({members: {me: null}} as never, channelWith([]))).toBe(false);
		expect(botCanViewChannel(guildWithMe(), {id: '2', type: 0} as never)).toBe(false);
		expect(
			botCanViewChannel(
				guildWithMe(),
				{id: '2', type: 0, permissionsFor: () => { throw new Error('boom'); }} as never,
			),
		).toBe(false);
		expect(discordChannelPermissionState(guildWithMe(), channelWith(null), 'ViewChannel')).toBe('unknown');
		expect(discordChannelPermissionState(guildWithMe(), channelWith([]), 'ViewChannel')).toBe('missing');
		expect(discordChannelPermissionState(guildWithMe(), channelWith(['ViewChannel']), 'ViewChannel')).toBe('granted');
		// Guild-level Administrator bypasses overwrites even when
		// the channel permission object is unavailable.
		const adminGuild = {
			members: {me: {id: '1', permissions: {has: (perm: string) => perm === 'Administrator', toArray: () => ['Administrator']}}},
		} as never;
		expect(botCanViewChannel(adminGuild, channelWith(null))).toBe(true);
	});
});

describe('Discord voice diagnostics state', () => {
	it('exposes send/receive/player diagnostics with idle defaults', () => {
		const state = getDiscordBotState();
		expect(state.sentPcmBytes).toBe(0);
		expect(state.receivedPcmBytes).toBe(0);
		expect(state.playerStatus).toBe('idle');
		expect(state.sending).toBe(false);
		expect(state.receiving).toBe(false);
	});
});

describe('Discord voice numeric diagnostics', () => {
	it('peak distinguishes silent master from audible send', () => {
		expect(pcmPeakDb(new Float32Array(480))).toBe(-120);
		expect(pcmPeakDb(new Float32Array([0, 0.5, -0.25]))).toBeCloseTo(-6.02, 1);
		expect(pcmPeakDb(new Float32Array([1]))).toBe(0);
	});
	it('server mute/deaf are named as speak/listen blockers', () => {
		const base = {botSelfMute: false, botSelfDeaf: false, botServerMute: false, botServerDeaf: false};
		expect(discordVoiceBlockReason(base)).toBeNull();
		expect(discordVoiceBlockReason({...base, botServerMute: true})).toContain('サーバーミュート');
		expect(discordVoiceBlockReason({...base, botServerDeaf: true})).toContain('サーバースピーカーミュート');
		expect(discordVoiceBlockReason({...base, botSelfDeaf: true})).toContain('自己スピーカーミュート');
	});
	it('bot self/server deafen both silence receive playback', () => {
		expect(discordBotDeafenedFromState({botSelfDeaf: false, botServerDeaf: false})).toBe(false);
		expect(discordBotDeafenedFromState({botSelfDeaf: true, botServerDeaf: false})).toBe(true);
		expect(discordBotDeafenedFromState({botSelfDeaf: false, botServerDeaf: true})).toBe(true);
	});
	it('state exposes counters and bot voice flags', () => {
		const state = getDiscordBotState();
		expect(state.sentFrames).toBe(0);
		expect(state.sendPeakDb).toBe(-120);
		expect(state.receivedPackets).toBe(0);
		expect(state.decodeErrors).toBe(0);
		expect(state.connectionStatus).toBe('none');
		expect(state.botServerMute).toBe(false);
		expect(state.botSelfDeaf).toBe(false);
	});
});

describe('Discord cache/action audit fixes', () => {
	it('member invalidation terminates (no self-recursion)', () => {
		expect(() => invalidateMembers('123456789012345678')).not.toThrow();
	});
	it('cross-guild channels are mismatches, unknown guild is not', () => {
		expect(discordChannelGuildMismatch('111111111111111111', '222222222222222222')).toBe(true);
		expect(discordChannelGuildMismatch('111111111111111111', '111111111111111111')).toBe(false);
		expect(discordChannelGuildMismatch(null, '111111111111111111')).toBe(false);
		expect(discordChannelGuildMismatch(undefined, '111111111111111111')).toBe(false);
	});
});

describe('Discord message embeds/attachments', () => {
	it('maps embed payload instead of dropping it (embed-only messages)', () => {
		const embeds = mapDiscordEmbeds([{
			title: 'Title', description: 'line1\nline2', url: 'https://example.com/a',
			color: 0x123456, author: {name: 'Bot', url: 'https://example.com', iconURL: 'https://cdn.example.com/i.png'},
			footer: {text: 'foot'}, image: {url: 'https://cdn.example.com/big.png'},
			fields: [{name: 'n', value: 'v', inline: true}],
		}]);
		expect(embeds).toHaveLength(1);
		expect(embeds[0]).toMatchObject({title: 'Title', description: 'line1\nline2', color: 0x123456, authorName: 'Bot', footerText: 'foot', imageUrl: 'https://cdn.example.com/big.png'});
		expect(embeds[0]!.fields).toEqual([{name: 'n', value: 'v', inline: true}]);
	});
	it('drops non-https URLs and caps counts', () => {
		const embeds = mapDiscordEmbeds([{title: 'x', url: 'javascript:alert(1)', image: {url: 'http://example.com/a.png'}}]);
		expect(embeds[0]!.url).toBeNull();
		expect(embeds[0]!.imageUrl).toBeNull();
		expect(mapDiscordEmbeds(undefined)).toEqual([]);
		const attachments = mapDiscordAttachments({values: function* () {
			yield {name: 'a.png', url: 'https://cdn.example.com/a.png', contentType: 'image/png', size: 10};
			yield {name: 'b', url: 'file:///etc/passwd'};
		}} as never);
		expect(attachments).toEqual([{name: 'a.png', url: 'https://cdn.example.com/a.png', contentType: 'image/png', size: 10}]);
	});
});

describe('Discord message reactions', () => {
	it('maps reaction chips with count and own highlight, drops nameless', () => {
		// Real discord.js shape: message.reactions is a
		// ReactionManager (no .values()); the Collection is .cache.
		// The old fake {values} shape masked the production throw
		// "…values is not a function" that killed all history.
		const reactions = mapDiscordReactions({cache: new Map([
			['123456789012345678', {emoji: {id: '123456789012345678', name: 'wave', animated: false}, count: 3, me: true}],
			['👍', {emoji: {id: null, name: '👍'}, count: 1, me: false}],
			['x', {emoji: {name: null}, count: 9}],
		])} as never);
		expect(reactions).toEqual([
			{emojiId: '123456789012345678', emojiName: 'wave', animated: false, count: 3, me: true},
			{emojiId: null, emojiName: '👍', animated: false, count: 1, me: false},
		]);
		expect(mapDiscordReactions(undefined)).toEqual([]);
	});
	it('empty ReactionManager (every unreacted message) maps to no chips, never throws', () => {
		expect(mapDiscordReactions({cache: new Map()} as never)).toEqual([]);
		expect(mapDiscordReactions({} as never)).toEqual([]);
	});
});

describe('discordCollectionValues (history shape boundary)', () => {
	it('accepts Collection/Map, Manager, Array and plain-object shapes', () => {
		expect(discordCollectionValues(new Map([['1', 'a'], ['2', 'b']]))).toEqual(['a', 'b']);
		expect(discordCollectionValues({cache: new Map([['1', 'a']])})).toEqual(['a']);
		expect(discordCollectionValues(['a', 'b'])).toEqual(['a', 'b']);
		// Serialized across IPC/cache: prototype stripped to a
		// plain id-keyed object.
		expect(discordCollectionValues({'111': 'a', '222': 'b'})).toEqual(['a', 'b']);
		expect(discordCollectionValues({values: function* () { yield 'a'; }})).toEqual(['a']);
	});
	it('unreadable shapes are null (failure), distinct from empty', () => {
		expect(discordCollectionValues(null)).toBeNull();
		expect(discordCollectionValues(undefined)).toBeNull();
		expect(discordCollectionValues(42)).toBeNull();
		class FakeMessage { id = '1'; }
		expect(discordCollectionValues(new FakeMessage())).toBeNull();
		expect(discordCollectionValues({values: () => { throw new Error('boom'); }})).toBeNull();
		expect(discordCollectionValues(new Map())).toEqual([]);
		expect(discordCollectionValues([])).toEqual([]);
	});
	it('history fetch boundary: valid shapes pass, empty is valid, unreadable is a named failure', () => {
		const message = {id: '111', content: 'hi', reactions: {cache: new Map()}};
		expect(validateDiscordHistoryFetch(new Map([['111', message]]))).toEqual([message]);
		expect(validateDiscordHistoryFetch([message])).toEqual([message]);
		expect(validateDiscordHistoryFetch({'111': message})).toEqual([message]);
		expect(validateDiscordHistoryFetch(new Map())).toEqual([]);
		expect(() => validateDiscordHistoryFetch(null)).toThrow('Discord履歴の形式を読み取れませんでした');
		expect(() => validateDiscordHistoryFetch(42)).toThrow('Discord履歴の形式を読み取れませんでした');
		expect(() => validateDiscordHistoryFetch([message, null])).toThrow('2件目の形式を読み取れませんでした');
		expect(() => validateDiscordHistoryFetch([{content: 'no id'}])).toThrow('1件目の形式を読み取れませんでした');
	});
	it('history display order is oldest-first by snowflake, whatever order the page arrived in', () => {
		// Differing snowflake lengths: numeric order is the
		// opposite of lexical order for the first two, so a
		// string sort (or the old blind reverse) fails here.
		const ids = ['99999999999999999', '100000000000000000', '100000000000000001', '123456789012345678'];
		const page = (order: Array<string>) => order.map((id) => ({id}));
		const shown = (order: Array<string>) =>
			sortDiscordHistoryMessagesForDisplay(page(order)).map((message) => message.id);
		expect(shown([...ids].reverse())).toEqual(ids); // newest-first page
		expect(shown(ids)).toEqual(ids); // oldest-first page: reverse() showed this backwards
		expect(shown([ids[2]!, ids[0]!, ids[3]!, ids[1]!])).toEqual(ids); // shuffled
		expect(shown([])).toEqual([]);
		// Equal ids keep their fetched relative order (stable).
		const duplicates = sortDiscordHistoryMessagesForDisplay([
			{id: ids[1]!, tag: 'a'}, {id: ids[0]!, tag: 'b'}, {id: ids[1]!, tag: 'c'},
		]);
		expect(duplicates.map((message) => message.tag)).toEqual(['b', 'a', 'c']);
	});
	it('sub-field mappers degrade unreadable shapes to [] instead of killing history', () => {
		expect(mapDiscordAttachments({} as never)).toEqual([]);
		expect(mapDiscordAttachments({'1': {name: 'a.png', url: 'https://cdn.example.com/a.png'}} as never))
			.toEqual([{name: 'a.png', url: 'https://cdn.example.com/a.png', contentType: null, size: null}]);
	});
});

describe('Discord voice buffering', () => {
	afterEach(() => { vi.useRealTimers(); setDiscordReceivePcmSink(null); });
	it('send backlog drift correction is gradual: at most one frame per push', () => {
		expect(discordSendBacklogDropBytes(DISCORD_SEND_FRAME_BYTES)).toBe(0);
		expect(discordSendBacklogDropBytes(DISCORD_SEND_BACKLOG_CAP_BYTES)).toBe(0);
		// 200 ms queued: walk down one 20 ms frame per push instead
		// of chopping straight to the 80 ms target in one hole.
		expect(discordSendBacklogDropBytes(DISCORD_SEND_FRAME_BYTES * 10)).toBe(DISCORD_SEND_FRAME_BYTES);
	});
	it('drains the whole queued share backlog on proof loss, counted', () => {
		const chunks = [Buffer.alloc(960), Buffer.alloc(3840), Buffer.alloc(960)];
		const stream = {read: () => chunks.shift() ?? null};
		expect(drainDiscordSendBacklog(stream)).toBe(5760);
		expect(chunks).toEqual([]);
		expect(drainDiscordSendBacklog(stream)).toBe(0);
		// No live send stream: flush is a counted no-op, and the
		// state counter is readable (never undefined).
		expect(flushDiscordShareBacklog()).toBe(0);
		expect(getDiscordBotState().shareBacklogDroppedBytes).toBeGreaterThanOrEqual(0);
		// Not sending: a share frame queues nothing and reports
		// not-accepted, so no flag can charge the next
		// episode's Master backlog to the share counter. The
		// dropped share bytes still reach the share counter
		// (2 samples s16 = 4 bytes) instead of vanishing.
		const shareDroppedBefore = getDiscordBotState().shareBacklogDroppedBytes;
		expect(pushDiscordPcm(new Float32Array([0.5, -0.5]), true)).toBe(false);
		expect(getDiscordBotState().shareBacklogDroppedBytes).toBe(shareDroppedBefore + 4);
		// A rejected Master-only frame charges nothing there.
		expect(pushDiscordPcm(new Float32Array([0.5, -0.5]), false)).toBe(false);
		expect(getDiscordBotState().shareBacklogDroppedBytes).toBe(shareDroppedBefore + 4);
	});
	it('over-cap backlog trim counts share bytes under the share counter', () => {
		// 10 frames queued (200 ms): one frame trims per push,
		// and while the backlog contains direct share the
		// trimmed oldest bytes are share-dropped, not only
		// generic dropped.
		const makeStream = () => {
			let queued = DISCORD_SEND_FRAME_BYTES * 10;
			return {
				get readableLength() { return queued; },
				read: (size: number) => {
					if (queued === 0) return null;
					const n = Math.min(size, queued);
					queued -= n;
					return Buffer.alloc(n);
				},
			};
		};
		expect(trimDiscordSendBacklog(makeStream(), true)).toEqual({
			dropped: DISCORD_SEND_FRAME_BYTES,
			shareDropped: DISCORD_SEND_FRAME_BYTES,
		});
		expect(trimDiscordSendBacklog(makeStream(), false)).toEqual({
			dropped: DISCORD_SEND_FRAME_BYTES,
			shareDropped: 0,
		});
	});
	it('residual backlog after a drain stays counted evidence until settled', () => {
		// Drain read 1000 B but 3840 B survived (consumer race):
		// the share flag must stay, the resource is dirty, and
		// the residual amount is recorded so leave/destroyed
		// can count it instead of nulling the handles and
		// losing the share bytes from every counter.
		expect(
			discordSendBacklogDrainOutcome({dropped: 1000, residual: 3840, containsShare: true}),
		).toEqual({
			dropped: 1000,
			shareDropped: 1000,
			residualBytes: 3840,
			clearShareFlag: false,
			dirty: true,
		});
		// Proven-empty drain clears flag and residual record.
		expect(
			discordSendBacklogDrainOutcome({dropped: 3840, residual: 0, containsShare: true}),
		).toEqual({
			dropped: 3840,
			shareDropped: 3840,
			residualBytes: 0,
			clearShareFlag: true,
			dirty: false,
		});
		// Unknown residual (flush/residual read failed): flag
		// and dirty stay, no residual amount is fabricated.
		expect(
			discordSendBacklogDrainOutcome({dropped: 0, residual: null, containsShare: true}),
		).toEqual({
			dropped: 0,
			shareDropped: 0,
			residualBytes: null,
			clearShareFlag: false,
			dirty: true,
		});
		// Settling a recorded residual at leave/destroyed
		// counts it as dropped, under the share counter while
		// the flag says the backlog contained direct share.
		expect(discordSendResidualSettlement(3840, true)).toEqual({
			dropped: 3840,
			shareDropped: 3840,
		});
		expect(discordSendResidualSettlement(3840, false)).toEqual({
			dropped: 3840,
			shareDropped: 0,
		});
		expect(discordSendResidualSettlement(0, true)).toEqual({dropped: 0, shareDropped: 0});
	});
	it('send prime fills only the deficit below 60 ms', () => {
		expect(discordSendPrimeBytes(0)).toBe(DISCORD_SEND_PRIME_BYTES);
		expect(discordSendPrimeBytes(DISCORD_SEND_FRAME_BYTES)).toBe(DISCORD_SEND_PRIME_BYTES - DISCORD_SEND_FRAME_BYTES);
		expect(discordSendPrimeBytes(DISCORD_SEND_PRIME_BYTES)).toBe(0);
		expect(discordSendPrimeBytes(DISCORD_SEND_PRIME_BYTES * 2)).toBe(0);
	});
	it('Gate 4 send gain is the only post-Master difference and is clamped', () => {
		const master = new Float32Array([0.5, -0.25]);
		// 0 dB: identical signal, same buffer.
		expect(scaleDiscordSendPcm(master, 0)).toBe(master);
		const louder = scaleDiscordSendPcm(master, 6);
		expect(louder[0]).toBeCloseTo(0.5 * 10 ** (6 / 20), 6);
		expect(louder[1]).toBeCloseTo(-0.25 * 10 ** (6 / 20), 6);
		// Out-of-range saved values clamp to the displayed range.
		expect(scaleDiscordSendPcm(master, 24)[0]).toBeCloseTo(0.5 * 10 ** (12 / 20), 6);
		expect(scaleDiscordSendPcm(master, Number.NaN)).toBe(master);
	});
	it('receive drift servo consumes gradually by depth', () => {
		expect(receiveConsumeFrames(1)).toBe(960); // jitter deadband: bit-exact
		expect(receiveConsumeFrames(2)).toBe(960);
		expect(receiveConsumeFrames(3)).toBe(960);
		expect(receiveConsumeFrames(5)).toBe(984); // deep: gradual compress
		expect(receiveConsumeFrames(0)).toBe(936); // shallow: stretch
		expect(receiveConsumeFrames(100)).toBe(1008); // capped +5%
	});
	it('PLC frame decays and fades to zero, then silence', () => {
		const last = new Float32Array(960 * 2).fill(1);
		const plc = plcFrame(last, 0);
		// Continuous decay: head continues the previous end
		// sample, frame does NOT fade to zero then restart
		// (the old 50 Hz click train on every pause tail).
		expect(plc[0]).toBeCloseTo(1, 6);
		expect(plc[plc.length - 2]).toBeGreaterThan(0.4);
		expect(plcFrame(last, 1)[0]).toBeCloseTo(plc[plc.length - 2]!, 2);
		expect(plcFrame(last, 2)[plc.length - 2]).toBeLessThan(0.001);
		expect(plcFrame(last, 3).every((v) => v === 0)).toBe(true);
		expect(plcFrame(null, 0).every((v) => v === 0)).toBe(true);
	});
	it('receive frames from one speaker stay sequential, never overlapped', () => {
		vi.useFakeTimers();
		const keepaliveBefore = getDiscordBotState().receiveSilenceKeepaliveFrames;
		const sinkBefore = getDiscordBotState().receiveSinkFrames;
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		// Two packets arrive back-to-back (burst): old code summed
		// them into one window; they must play as two 20 ms frames.
		queueReceivedPcm('user-a', frame(0.25));
		queueReceivedPcm('user-a', frame(0.5));
		queueReceivedPcm('user-b', frame(0.125));
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		// a has 2 standing frames and plays; b (1 frame) is in
		// its onset prebuffer this tick, so b1 is not summed
		// early and cannot be PLC-lengthened by a late b2.
		expect(out[0]![0]).toBeCloseTo(0.25, 6);
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(2);
		expect(out[1]![0]).toBeCloseTo(0.5 + 0.125, 6); // a2 + b1 mixed, not overlapped
		// Short gap: PLC + explicit silence keep the 20 ms timeline
		// (3 PLC + 2 silence frames) instead of a compressed hole.
		vi.advanceTimersByTime(100);
		expect(out).toHaveLength(2 + 5);
		expect(out[2]![0]).toBeGreaterThan(0); // PLC decay of last frames
		expect(out[2]![0]).toBeLessThanOrEqual(0.625); // head continues prev end sample, decay follows
		expect(out[out.length - 1]!.every((v) => v === 0)).toBe(true); // silence tail
		// Silence keepalive: the 20 ms timeline continues as
		// silence so the renderer ring stays primed between
		// utterances instead of draining and re-priming (a
		// prebuffer of silence) on the next speech onset.
		vi.advanceTimersByTime(100);
		expect(out).toHaveLength(12);
		expect(out.slice(7).every((chunk) => chunk.every((v) => v === 0))).toBe(true);
		// Retained-speaker silence (500 ms) is not keepalive and
		// never counts as sink/proof: only 2 real + 3 PLC did.
		expect(getDiscordBotState().receiveSinkFrames).toBe(sinkBefore + 5);
		expect(getDiscordBotState().receiveSpeakerSilenceFrames).toBeGreaterThan(0);
		// Past retention the speaker drops and keepalive resumes.
		vi.advanceTimersByTime(600);
		expect(getDiscordBotState().receiveSilenceKeepaliveFrames)
			.toBeGreaterThan(keepaliveBefore);
		expect(getDiscordBotState().receiveSpeakerTailDrops).toBeGreaterThan(0);
		setDiscordReceiving(false); // stop the keepalive tick
	});
	it('late receive tick repays schedule debt as one burst chunk', () => {
		// Pure schedule math: on-time/short-late ticks emit one
		// frame; each whole missed 20 ms slot adds one, capped.
		expect(receiveCatchupFrames(0)).toBe(1);
		expect(receiveCatchupFrames(19)).toBe(1);
		expect(receiveCatchupFrames(20)).toBe(2);
		expect(receiveCatchupFrames(160)).toBe(RECEIVE_MAX_CATCHUP_FRAMES); // bundle cap, debt retained
		expect(receiveCatchupFrames(60_000)).toBe(RECEIVE_MAX_CATCHUP_FRAMES);
		expect(receiveCatchupFrames(Number.NaN)).toBe(1);

		// Fake only the interval; Date.now is stubbed separately so
		// the tick can fire LATE (a blocked main process coalesces
		// missed interval slots into one late callback, which fake
		// timers would otherwise replay as on-time ticks).
		vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
		let nowMs = 1_000_000;
		const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		// Ten sequential frames queue while the main process is
		// stalled (tick cannot fire), then the tick runs 160 ms
		// behind schedule. It must emit the due frames in ONE
		// chunk so the renderer ring refills at once; releasing
		// one frame per tick left the ring at zero standing fill
		// and receive severely choppy thereafter.
		for (let i = 0; i < 10; i++) {
			queueReceivedPcm('user-late', new Float32Array(960 * 2).fill((i + 1) / 100));
		}
		nowMs += 180; // tick was due at +20, fires at +180
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		const chunk = out[0]!;
		// Bundle cap: 4 frames now, retained debt repaid over
		// following ticks (main-load throttle, no discard).
		expect(chunk.length).toBe(4 * 960 * 2);
		for (let i = 0; i < 4; i++) {
			expect(chunk[i * 960 * 2]).toBeCloseTo((i + 1) / 100, 6);
		}
		nowMs += 20;
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(2);
		expect(out[1]!.length).toBe(4 * 960 * 2);
		expect(out[1]![0]).toBeCloseTo(0.05, 6);
		nowMs += 20;
		vi.advanceTimersByTime(20);
		dateSpy.mockRestore();
		expect(out).toHaveLength(3);
		expect(out[2]![0]).toBeCloseTo(0.09, 6);
	});
	it('intent stages try both privileged, each alone, then base', () => {
		expect(DISCORD_INTENT_STAGES.map((stage) => [stage.messageContent, stage.guildMembers])).toEqual([
			[true, true], [true, false], [false, true], [false, false],
		]);
		expect(isDisallowedIntentsError(new Error('Used disallowed intents'))).toBe(true);
		expect(isDisallowedIntentsError(new Error('invalid token'))).toBe(false);
		const state = getDiscordBotState();
		expect(state.messageContentEnabled).toBe(false);
		expect(state.guildMembersEnabled).toBe(false);
	});
	it('message limit normalization is shared and bounded', () => {
		expect(normalizeDiscordMessageLimit(20)).toBe(20);
		expect(normalizeDiscordMessageLimit(20.9)).toBe(20);
		expect(normalizeDiscordMessageLimit(1000)).toBe(20); // latest 20 by requirement, never widened
		expect(normalizeDiscordMessageLimit(0)).toBe(1);
		expect(normalizeDiscordMessageLimit('20')).toBe(20);
		expect(normalizeDiscordMessageLimit(undefined)).toBe(20);
		expect(normalizeDiscordMessageLimit(Number.NaN)).toBe(20);
	});
	it('message activity invalidates history cache and wakes the open channel', () => {
		const seen: Array<string> = [];
		setDiscordMessageActivitySink((channelId) => seen.push(channelId));
		try {
			invalidateDiscordMessageCache('123456789012345678');
			invalidateDiscordMessageCache(null);
			invalidateDiscordMessageCache(undefined);
			invalidateDiscordMessageCache('');
			expect(seen).toEqual(['123456789012345678']);
		} finally {
			setDiscordMessageActivitySink(null);
		}
	});
	it('history permission error names the missing permission, fails closed when unknown', () => {
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(['ViewChannel']))).toContain('メッセージ履歴を読む');
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(['ReadMessageHistory']))).toContain('チャンネルを見る');
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(['ViewChannel', 'ReadMessageHistory']))).toBeNull();
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(['Administrator']))).toBeNull();
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(null))).toContain('判定できない');
		expect(discordHistoryPermissionError(guildWithMe(), channelWith(null))).toContain('チャンネルを見る');
		expect(discordHistoryPermissionError({members: {me: null}} as never, channelWith([]))).toContain('判定できない');
	});
	it('empty/failed cached history is refetched, non-empty stale copy is not', () => {
		expect(shouldRefetchDiscordHistoryCache(undefined)).toBe(false);
		expect(shouldRefetchDiscordHistoryCache({ok: false, error: 'x'})).toBe(true);
		expect(shouldRefetchDiscordHistoryCache({ok: true, data: []})).toBe(true);
		expect(shouldRefetchDiscordHistoryCache({ok: true, data: [{id: '1'} as never]})).toBe(false);
	});
	it('history fetch timeout is a retryable history error, not a voice error', async () => {
		await expect(withDiscordHistoryTimeout(new Promise(() => undefined), 5)).rejects.toThrow(/history fetch timed out/);
		expect(plainDiscordError(new Error('Discord history fetch timed out after 15000ms'))).toContain('履歴の取得が時間内に終わりませんでした');
		await expect(withDiscordHistoryTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
	});
	it('history gate bounds are ordered: waiter timeout < abandon, backoff capped, zombies capped', () => {
		expect(DISCORD_HISTORY_FETCH_TIMEOUT_MS).toBe(15_000);
		expect(DISCORD_HISTORY_ABANDON_MS).toBeGreaterThan(DISCORD_HISTORY_FETCH_TIMEOUT_MS);
		// Total deadline (queue + backoff + fetch) sits between the
		// running-fetch waiter timeout and the abandon deadline.
		expect(DISCORD_HISTORY_TOTAL_DEADLINE_MS).toBe(20_000);
		expect(DISCORD_HISTORY_TOTAL_DEADLINE_MS).toBeGreaterThan(DISCORD_HISTORY_FETCH_TIMEOUT_MS);
		expect(DISCORD_HISTORY_TOTAL_DEADLINE_MS).toBeLessThan(DISCORD_HISTORY_ABANDON_MS);
		expect(DISCORD_HISTORY_MAX_ZOMBIES).toBeGreaterThan(0);
		expect(DISCORD_HISTORY_BACKOFF_BASE_MS).toBeGreaterThan(0);
		expect(DISCORD_HISTORY_BACKOFF_MAX_MS).toBeGreaterThanOrEqual(DISCORD_HISTORY_BACKOFF_BASE_MS);
		// Disconnect with nothing running abandons cleanly and
		// leaves no zombie REST behind.
		disconnectDiscordBot();
		expect(discordHistoryZombieCount()).toBe(0);
	});
	it('429 errors name the retry_after wait; bounded explicit queue window fits the guarantee', () => {
		const rateLimited = Object.assign(new Error('You are being rate limited.'), {
			name: 'RateLimitError', timeToReset: 12_500, global: false,
		});
		expect(plainDiscordError(rateLimited)).toContain('約13秒');
		expect(discordHistoryRateLimitError(12_500)).toContain('約13秒');
		expect(discordHistoryRateLimitError(12_500)).toContain('未取得');
		// 45 s queued wait + 15 s waiter window = renderer explicit window.
		expect(DISCORD_HISTORY_MAX_RATE_LIMIT_WAIT_MS + DISCORD_HISTORY_FETCH_TIMEOUT_MS).toBe(60_000);
	});
	it('explicit history fetch (force) is accepted and never fakes success', async () => {
		// No login in this suite: both paths must report the real
		// failure instead of serving a cached empty history as ok.
		const plain = await listDiscordMessages('123456789012345678', 20);
		const forced = await listDiscordMessages('123456789012345678', 20, true);
		const explicit = await listDiscordMessages('123456789012345678', 20, true, true);
		expect(plain.ok).toBe(false);
		expect(forced.ok).toBe(false);
		expect(forced.error).toBeTruthy();
		// Explicit (button/retry) likewise answers with the real
		// error + retry path, never a silent empty success.
		expect(explicit.ok).toBe(false);
		expect(explicit.error).toBeTruthy();
		expect(typeof explicit.historySessionGeneration).toBe('number');
		expect(explicit.historyStale).toBe(false);
	});
	it('D2: deliver exception never re-pushes the current packet', () => {
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => {
				seen.push(msg.readUInt16BE(2));
				throw new Error('library handler failed');
			},
		};
		installReceiveReorder(receiver as never);
		const pkt = (seq: number) => {
			const b = Buffer.alloc(12);
			b[0] = 0x80;
			b[1] = 120;
			b.writeUInt16BE(seq, 2);
			b.writeUInt32BE(4242, 8);
			return b;
		};
		receiver.onUdpMessage(pkt(10));
		receiver.onUdpMessage(pkt(11));
		// Exactly once each: the old catch re-pushed msg after a
		// deliver throw, double-delivering into decode.
		expect(seen).toEqual([10, 11]);
	});
	it('RTP reorder: in-order passes immediately, reordered waits for the gap', () => {
		// Same-host/LAN case must add zero latency: every in-order
		// packet releases in the same call.
		const buffer = new RtpReorderBuffer();
		const pkt = (seq: number) => Buffer.from([seq]);
		expect(buffer.push(10, pkt(10), 0).packets).toEqual([pkt(10)]);
		expect(buffer.push(11, pkt(11), 20).packets).toEqual([pkt(11)]);
		// WAN reorder: 13 arrives before 12; 13 is held, then both
		// release in sequence order when 12 lands inside the window.
		const held = buffer.push(13, pkt(13), 40);
		expect(held.packets).toEqual([]);
		expect(held.reordered).toBe(1);
		expect(buffer.hasGap).toBe(true);
		const filled = buffer.push(12, pkt(12), 55);
		expect(filled.packets).toEqual([pkt(12), pkt(13)]);
		expect(filled.lost).toBe(0);
		expect(buffer.hasGap).toBe(false);
	});
	it('RTP reorder: expired gap declares loss, late packet is dropped', () => {
		const buffer = new RtpReorderBuffer();
		const pkt = (seq: number) => Buffer.from([seq]);
		buffer.push(20, pkt(20), 0);
		buffer.push(22, pkt(22), 20);
		buffer.push(23, pkt(23), 40);
		// Window not yet expired: nothing released, nothing lost.
		expect(buffer.flushExpired(20 + RECEIVE_REORDER_WINDOW_MS - 1).packets).toEqual([]);
		const flushed = buffer.flushExpired(20 + RECEIVE_REORDER_WINDOW_MS);
		expect(flushed.lost).toBe(1); // seq 21
		expect(flushed.packets).toEqual([pkt(22), pkt(23)]);
		// The lost packet arriving late must not decode out of order.
		const late = buffer.push(21, pkt(21), 200);
		expect(late.packets).toEqual([]);
		expect(late.droppedLate).toBe(1);
		// Duplicate of a buffered packet is dropped too.
		buffer.push(25, pkt(25), 220);
		expect(buffer.push(25, pkt(25), 225).droppedLate).toBe(1);
	});
	it('RTP reorder: sequence wrap and far-future resync', () => {
		const buffer = new RtpReorderBuffer();
		const pkt = (seq: number) => Buffer.from([seq & 0xff]);
		expect(rtpSeqDiff(0, 65535)).toBe(1);
		expect(rtpSeqDiff(65535, 0)).toBe(65535);
		buffer.push(65534, pkt(65534), 0);
		expect(buffer.push(0, pkt(0), 20).packets).toEqual([]); // 65535 missing
		expect(buffer.push(65535, pkt(65535), 30).packets).toEqual([pkt(65535), pkt(0)]);
		// A jump far beyond the window resyncs instead of declaring
		// thousands of lost frames (SSRC reuse / new session).
		const resync = buffer.push(5000, pkt(5000), 1000);
		expect(resync.packets).toEqual([pkt(5000)]);
		expect(resync.lost).toBe(0);
	});
	it('reorder flush re-arms when a second gap remains behind the first', () => {
		const buffer = new RtpReorderBuffer();
		const pkt = (seq: number) => Buffer.from([seq]);
		buffer.push(10, pkt(10), 0);
		buffer.push(12, pkt(12), 20); // 11 missing
		buffer.push(14, pkt(14), 40); // 13 also missing
		expect(buffer.flushDueInMs(20)).toBe(RECEIVE_REORDER_WINDOW_MS);
		// First flush releases 12 and declares 11 lost; 14 stays
		// buffered behind the second gap, with a fresh due time
		// for the re-armed flush timer (previously it waited
		// for a later arrival that might never come).
		const first = buffer.flushExpired(20 + RECEIVE_REORDER_WINDOW_MS);
		expect(first.lost).toBe(1);
		expect(first.packets).toEqual([pkt(12)]);
		expect(buffer.hasGap).toBe(true);
		expect(buffer.flushDueInMs(100)).toBe(RECEIVE_REORDER_WINDOW_MS);
		expect(buffer.flushExpired(179).packets).toEqual([]);
		const second = buffer.flushExpired(180);
		expect(second.lost).toBe(1); // seq 13
		expect(second.packets).toEqual([pkt(14)]);
		expect(buffer.hasGap).toBe(false);
		expect(buffer.flushDueInMs(180)).toBeNull();
	});
	it('already-speaking users read from speaking.users (SpeakingMap shape)', () => {
		// @discordjs/voice SpeakingMap: users is a Map, the map
		// object itself has no keys() — the old read found nobody.
		const speaking = {users: new Map([['user-a', 1000], ['user-b', 2000]])};
		expect(discordSpeakingUserIds(speaking)).toEqual(['user-a', 'user-b']);
		expect(discordUserIsSpeaking(speaking, 'user-a')).toBe(true);
		expect(discordUserIsSpeaking(speaking, 'user-c')).toBe(false);
		// Compat fallbacks and hostile shapes never throw.
		expect(discordSpeakingUserIds({keys: () => ['user-c']})).toEqual(['user-c']);
		expect(discordSpeakingUserIds({users: new Set(['user-d'])})).toEqual(['user-d']);
		expect(discordSpeakingUserIds(null)).toEqual([]);
		expect(discordSpeakingUserIds(undefined)).toEqual([]);
		expect(discordSpeakingUserIds({})).toEqual([]);
		expect(discordSpeakingUserIds({users: {keys: () => { throw new Error('x'); }}}))
			.toEqual([]);
	});
	it('resubscribe timer is bound to its join + receive generation', () => {
		expect(isReceiveResubscribeCurrent(3, 5, 3, 5, true)).toBe(true);
		expect(isReceiveResubscribeCurrent(3, 5, 4, 5, true)).toBe(false); // rejoined
		expect(isReceiveResubscribeCurrent(3, 5, 3, 6, true)).toBe(false); // receiving cycled
		expect(isReceiveResubscribeCurrent(3, 5, 3, 5, false)).toBe(false); // stopped
	});
	it('speak permission loss is a named send blocker', () => {
		const base = {botSelfMute: false, botSelfDeaf: false, botServerMute: false, botServerDeaf: false};
		expect(discordVoiceBlockReason({...base, botCanSpeak: false})).toContain('発言');
		expect(discordVoiceBlockReason({...base, botCanSpeak: true})).toBeNull();
	});
});

describe('receive stream error queue retention', () => {
	afterEach(() => { vi.useRealTimers(); setDiscordReceivePcmSink(null); });
	it('error/end keeps queued audio and PLC/fade tail instead of discarding', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false); // reset timelines/tick leaked by earlier tests
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		queueReceivedPcm('user-err', frame(0.25));
		queueReceivedPcm('user-err', frame(0.5));
		expect(receiveSpeakerQueuedSamples('user-err')).toBe(960 * 2 * 2);
		// Stream error (decrypt failure): queue must survive.
		noteReceiveStreamFailure('user-err', true);
		expect(receiveSpeakerQueuedSamples('user-err')).toBe(960 * 2 * 2);
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		expect(out[0]![0]).toBeCloseTo(0.25, 6); // queued frame 1 still plays
		vi.advanceTimersByTime(20);
		expect(out[1]![0]).toBeCloseTo(0.5, 6); // queued frame 2 still plays
		// Then PLC decay + silence tail keeps the timeline (no hole).
		vi.advanceTimersByTime(100);
		expect(out.length).toBe(2 + 5);
		expect(out[2]![0]).toBeGreaterThan(0);
		expect(out[2]![0]).toBeLessThanOrEqual(0.5); // head continues prev end sample, decay follows
		expect(out[out.length - 1]!.every((v) => v === 0)).toBe(true);
	});
	it('resubscribe backoff grows, caps, and resets on real data', () => {
		expect(receiveResubscribeDelayMs(1)).toBe(50);
		expect(receiveResubscribeDelayMs(2)).toBe(100);
		expect(receiveResubscribeDelayMs(3)).toBe(200);
		expect(receiveResubscribeDelayMs(100)).toBe(5000);
		expect(receiveResubscribeDelayMs(Number.NaN)).toBe(50);
		// Not receiving in this suite: no resubscribe is scheduled,
		// but failure bookkeeping still tracks consecutive errors.
		expect(noteReceiveStreamFailure('user-backoff', true)).toBeNull();
		// One packet does not reset the backoff any more.
		noteReceiveStreamData('user-backoff', 10_000);
		expect(receiveStreamFailureCount('user-backoff')).toBe(1);
		expect(noteReceiveStreamFailure('user-backoff', false)).toBeNull();
	});
	it('backoff resets only after 1 s of continuous data; end-while-speaking counts', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		setDiscordReceivePcmSink(() => undefined);
		const before = getDiscordBotState();
		// Clean end, not speaking: normal utterance end, no failure.
		expect(noteReceiveStreamFailure('user-end', false, false)).toBeNull();
		expect(receiveStreamFailureCount('user-end')).toBe(0);
		// Clean end while still speaking: premature, backoff applies.
		expect(noteReceiveStreamFailure('user-end', false, true)).toBeNull(); // not receiving
		expect(receiveStreamFailureCount('user-end')).toBe(1);
		expect(noteReceiveStreamFailure('user-end', true)).toBeNull();
		expect(receiveStreamFailureCount('user-end')).toBe(2);
		const after = getDiscordBotState();
		expect(after.receiveStreamEnds).toBe(before.receiveStreamEnds + 2);
		expect(after.receiveStreamErrors).toBe(before.receiveStreamErrors + 1);
		// Continuous data: a >250 ms gap restarts the 1 s clock,
		// so reset lands 1 s after the gap, not after first data.
		noteReceiveStreamData('user-end', 20_000);
		noteReceiveStreamData('user-end', 20_500); // gap: restart
		for (const atMs of [20_700, 20_900, 21_100, 21_300]) {
			noteReceiveStreamData('user-end', atMs);
		}
		expect(receiveStreamFailureCount('user-end')).toBe(2); // 800 ms continuous
		noteReceiveStreamData('user-end', 21_500); // 1 s continuous
		expect(receiveStreamFailureCount('user-end')).toBe(0);
	});
	it('per-speaker queue is bounded drop-oldest', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		setDiscordReceivePcmSink(() => undefined);
		const droppedBefore = getDiscordBotState().receiveQueueDroppedSamples;
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		for (let i = 0; i < 40; i++) queueReceivedPcm('user-cap', frame(i / 100));
		// B6: 30-frame cap (600 ms, a full reorder release plus
		// standing depth), never 40 frames of backlog, and the
		// 10 dropped frames are counted in samples.
		expect(RECEIVE_QUEUE_CAP_FRAMES).toBe(30);
		expect(receiveSpeakerQueuedSamples('user-cap')).toBe(30 * 960 * 2);
		expect(getDiscordBotState().receiveQueueDroppedSamples)
			.toBe(droppedBefore + 10 * 960 * 2);
		vi.advanceTimersByTime(1000);
		setDiscordReceiving(false);
	});
});

describe('discord.js manager cache caps', () => {
	it('caps every manager the adapter reads, pinning self/voice', () => {
		const limits = discordManagerCacheLimits();
		for (const name of [
			'MessageManager', 'GuildMessageManager', 'DMMessageManager',
			'GuildMemberManager', 'UserManager', 'VoiceStateManager',
			'PresenceManager', 'ReactionManager', 'ReactionUserManager',
			'ThreadManager', 'GuildEmojiManager', 'GuildStickerManager',
			'GuildInviteManager', 'GuildScheduledEventManager',
		]) {
			expect(limits[name], name).toBeDefined();
		}
		const memberLimit = limits.GuildMemberManager as {
			maxSize: number;
			keepOverLimit: (m: unknown) => boolean;
		};
		expect(memberLimit.maxSize).toBe(1000);
		expect(memberLimit.keepOverLimit({id: 'bot', client: {user: {id: 'bot'}}})).toBe(true);
		expect(memberLimit.keepOverLimit({id: 'u1', client: {user: {id: 'bot'}}, voice: {channelId: 'vc1'}})).toBe(true);
		expect(memberLimit.keepOverLimit({id: 'u2', client: {user: {id: 'bot'}}, voice: {channelId: null}})).toBe(false);
		const voiceLimit = limits.VoiceStateManager as {keepOverLimit: (s: unknown) => boolean};
		expect(voiceLimit.keepOverLimit({channelId: 'vc1'})).toBe(true);
		expect(voiceLimit.keepOverLimit({channelId: null})).toBe(false);
	});
});

describe('voice join preparation timeout', () => {
	it('rejects a hung preparation step instead of waiting forever', async () => {
		await expect(withDiscordJoinTimeout(new Promise<never>(() => undefined), 5)).rejects.toThrow(
			/時間切れ/,
		);
	});
	it('passes through a step that completes in time', async () => {
		await expect(withDiscordJoinTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
	});
});

describe('Discord fix regressions (function first)', () => {
	it('forum/media are not text; announcement is text-like', () => {
		expect(discordChannelKindForType(15)).toBe('forum');
		expect(discordChannelKindForType(16)).toBe('media');
		expect(discordChannelKindForType(5)).toBe('text');
		expect(discordChannelKindForType(0)).toBe('text');
		expect(discordChannelKindForType(2)).toBe('voice');
		expect(isDiscordForumChannelType(15)).toBe(true);
		expect(isDiscordForumChannelType(5)).toBe(false);
	});
	it('DM history target parses guild proof segment, rejects raw ids', () => {
		expect(parseDiscordDmHistoryTarget('dm:111111111111111111:222222222222222222'))
			.toEqual({guildId: '111111111111111111', userId: '222222222222222222'});
		expect(parseDiscordDmHistoryTarget('dm::222222222222222222'))
			.toEqual({guildId: null, userId: '222222222222222222'});
		expect(parseDiscordDmHistoryTarget('222222222222222222')).toBeNull();
		expect(parseDiscordDmHistoryTarget('dm:evil')).toBeNull();
		expect(parseDiscordDmHistoryTarget(undefined)).toBeNull();
	});
	it('login timeout rejects a hung handshake with a plain login error', async () => {
		await expect(withDiscordLoginTimeout(new Promise(() => undefined), 5))
			.rejects.toThrow('login timed out');
		expect(plainDiscordError(new Error('Discord login timed out'))).toContain('ログインが時間内');
		await expect(withDiscordLoginTimeout(Promise.resolve('ok'), 1000)).resolves.toBe('ok');
	});
	it('disconnect keeps read/unread judgment across the logged-out span', () => {
		clearDiscordNotificationLedger();
		setDiscordNotificationsEnabled(true);
		emitDiscordNotification({kind: 'mention', title: 'Discord メンション', body: '未読分', guildId: 'g1', channelId: 'ch1', authorId: 'u1', messageId: '100000000000000001'});
		emitDiscordNotification({kind: 'dm', title: 'Discord DM: 相手', body: '既読分', guildId: null, channelId: 'dm1', authorId: 'u9', messageId: '100000000000000002'});
		expect(markDiscordNotificationsRead({authorId: 'u9'})).toBe(1);
		disconnectDiscordBot();
		// Logout does not erase judgment: unread stays unread,
		// read stays read (VC non-retention is separate).
		const notices = getDiscordNotifications();
		expect(notices.map((notice) => [notice.kind, notice.read])).toEqual([['dm', true], ['mention', false]]);
		expect(getDiscordBotState().error).toBeNull();
		expect(getDiscordBotState().loggedIn).toBe(false);
		// Same message re-found by catch-up never duplicates.
		emitDiscordNotification({kind: 'mention', title: 'Discord メンション', body: '未読分', guildId: 'g1', channelId: 'ch1', authorId: 'u1', messageId: '100000000000000001'});
		expect(getDiscordNotifications()).toHaveLength(2);
		// Opening the channel flips only its notices.
		expect(markDiscordNotificationsRead({channelId: 'ch1'})).toBe(1);
		expect(getDiscordNotifications().every((notice) => notice.read === true)).toBe(true);
		clearDiscordNotificationLedger();
		expect(getDiscordNotifications()).toEqual([]);
	});
	it('catch-up judgment selects only logged-out arrivals that would have notified', () => {
		const msg = (id: string, over: Partial<{authorId: string; authorBot: boolean; mentionsBot: boolean}> = {}) => ({
			id, authorId: over.authorId ?? 'u1', authorName: '相手',
			authorBot: over.authorBot ?? false, mentionsBot: over.mentionsBot ?? false,
			content: 'x', createdAt: null,
		});
		expect(discordSnowflakeAfter('100000000000000010', '100000000000000009')).toBe(true);
		expect(discordSnowflakeAfter('100000000000000009', '100000000000000010')).toBe(false);
		expect(discordSnowflakeAfter('not-a-snowflake', null)).toBe(false);
		// Guild: only post-watermark Bot mentions, watermark
		// advances past every fresh message (judged once).
		const guild = selectDiscordCatchupNotices([
			msg('100000000000000001', {mentionsBot: true}),
			msg('100000000000000003', {mentionsBot: true}),
			msg('100000000000000004'),
			msg('100000000000000005', {mentionsBot: true, authorBot: true}),
			msg('100000000000000006', {mentionsBot: true, authorId: 'bot1'}),
		], '100000000000000002', 'bot1', false);
		expect(guild.notices.map((notice) => notice.id)).toEqual(['100000000000000003']);
		expect(guild.watermark).toBe('100000000000000006');
		// DM: any human author after the watermark notifies.
		const dm = selectDiscordCatchupNotices([
			msg('100000000000000003'), msg('100000000000000004', {authorBot: true}),
		], '100000000000000002', 'bot1', true);
		expect(dm.notices.map((notice) => notice.id)).toEqual(['100000000000000003']);
	});
	it('ledger evidence reaches bot state: sink exceptions and catch-up cap skips counted', async () => {
		clearDiscordNotificationLedger();
		setDiscordNotificationsEnabled(true);
		const before = getDiscordBotState().notificationLedger;
		setDiscordNotificationSink(() => { throw new Error('consumer gone'); });
		try {
			emitDiscordNotification({kind: 'mention', title: 'Discord メンション', body: 'x', guildId: 'g1', channelId: 'ch1', authorId: 'u1', messageId: '100000000000000099'});
		} finally { setDiscordNotificationSink(null); }
		// Lost live delivery counted; retained history intact.
		expect(getDiscordBotState().notificationLedger.sinkExceptions).toBe((before.sinkExceptions ?? 0) + 1);
		expect(getDiscordNotifications()).toHaveLength(1);
		// 205 changed channels against the 200 cap: first login
		// seeds baselines, second scans 200 and counts 5 skipped
		// (watermarks stay, so a later login retries them).
		clearDiscordNotificationLedger();
		let lastMessageId = '100000000000000001';
		const channels = new Map(Array.from({length: 205}, (_, i) => {
			const id = `10000000000000${String(i).padStart(4, '0')}`;
			return [id, {id, type: 0, get lastMessageId() { return lastMessageId; },
				messages: {fetch: async () => new Map()}}] as const;
		}));
		const guild = {id: '123456789012345678', name: 'g',
			members: {me: {permissions: {has: () => true}}}, channels: {cache: channels}};
		const client = {user: {id: '111111111111111111'},
			guilds: {cache: new Map([[guild.id, guild]])}, channels: {fetch: async () => null}};
		await runDiscordNotificationCatchup(client as never);
		const seeded = getDiscordBotState().notificationLedger;
		lastMessageId = '100000000000000002';
		await runDiscordNotificationCatchup(client as never);
		const after = getDiscordBotState().notificationLedger;
		expect((after.catchupChannelsScanned ?? 0) - (seeded.catchupChannelsScanned ?? 0)).toBe(200);
		expect((after.catchupSkippedCapChannels ?? 0) - (seeded.catchupSkippedCapChannels ?? 0)).toBe(5);
		clearDiscordNotificationLedger();
	});
	it('voice (VC) notifications are live-only and never retained in replayable history', () => {
		disconnectDiscordBot();
		clearDiscordNotificationLedger();
		setDiscordNotificationsEnabled(true);
		const delivered: Array<string> = [];
		setDiscordNotificationSink((notice) => delivered.push(notice.kind));
		try {
			emitDiscordNotification({kind: 'voice', voiceAction: 'join', title: 'Discord ボイス', body: '参加', guildId: 'g1', channelId: 'vc1'});
			emitDiscordNotification({kind: 'mention', title: 'Discord メンション', body: '本文', guildId: 'g1', channelId: 'ch1', authorId: 'u1'});
			// Both delivered live; only the mention is retained for
			// history replay after a renderer/app restart.
			expect(delivered).toEqual(['voice', 'mention']);
			expect(getDiscordNotifications().map((notice) => notice.kind)).toEqual(['mention']);
			// Leaving voice does not resurrect or retain the VC
			// notice. Disconnect keeps the mention's read/unread
			// judgment (separate from VC non-retention); only
			// ledger clear (token replace/delete) empties it.
			leaveDiscordVoice();
			expect(getDiscordNotifications().map((notice) => notice.kind)).toEqual(['mention']);
			disconnectDiscordBot();
			expect(getDiscordNotifications().map((notice) => [notice.kind, notice.read]))
				.toEqual([['mention', false]]);
			clearDiscordNotificationLedger();
			expect(getDiscordNotifications()).toEqual([]);
		} finally {
			setDiscordNotificationSink(null);
			disconnectDiscordBot();
			clearDiscordNotificationLedger();
		}
	});
});

describe('notification ledger load failure + catch-up page order (round17 residual)', () => {
	const snow = (n: number): string => String(100000000000000000n + BigInt(n));
	const BOT = '111111111111111111';
	const CHANNEL = '300000000000000001';
	const tmpDirs: Array<string> = [];
	const ledgerFile = (): {dir: string; file: string} => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-ledger-'));
		tmpDirs.push(dir);
		return {dir, file: path.join(dir, 'discord-notifications.json')};
	};
	const oldLedger = (): string => JSON.stringify({
		version: 1,
		notices: [{id: 'old-notice', kind: 'mention', title: 'Discord メンション', body: '旧未読',
			guildId: '123456789012345678', channelId: CHANNEL, authorId: '400000000000000001',
			messageId: snow(0), createdAt: '2026-12-17T00:00:00.000Z', read: false}],
		watermarks: {[CHANNEL]: snow(5)},
		knownGuildIds: ['123456789012345678'],
		dmChannels: {'400000000000000001': '300000000000000002'},
	});
	const emitMention = (n: number): void => emitDiscordNotification({
		kind: 'mention', title: 'Discord メンション', body: `m${n}`,
		guildId: '123456789012345678', channelId: CHANNEL,
		authorId: '400000000000000001', messageId: snow(n),
	});
	const catchupMessage = (n: number) => ({
		id: snow(n), content: `m${n}`, createdAt: new Date(1_700_000_000_000 + n * 1000),
		author: {id: '400000000000000001', username: '相手', bot: false},
		mentions: {users: {has: (id: string) => id === BOT}},
	});
	const clientWith = (channel: unknown) => {
		const guild = {id: '123456789012345678', name: 'g',
			members: {me: {permissions: {has: () => true}}},
			channels: {cache: new Map([[CHANNEL, channel]])}};
		return {user: {id: BOT}, guilds: {cache: new Map([[guild.id, guild]])},
			channels: {fetch: async () => null}};
	};
	afterEach(() => {
		resetDiscordNotificationLedgerForTests(null);
		setDiscordNotificationsEnabled(true);
		setDiscordNotificationSink(null);
		for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	it('corrupt ledger is quarantined with its bytes intact; the fresh save never overwrites them', () => {
		const {dir, file} = ledgerFile();
		fs.writeFileSync(file, '{"notices":[unread bytes', 'utf8');
		resetDiscordNotificationLedgerForTests(file);
		const before = discordNotificationLedgerDiagnostics();
		expect(getDiscordNotifications()).toEqual([]);
		const quarantined = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'));
		expect(quarantined).toHaveLength(1);
		expect(fs.existsSync(file)).toBe(false);
		emitMention(1);
		// Fresh ledger written beside the quarantine, whose
		// original bytes survive for hand recovery.
		expect(JSON.parse(fs.readFileSync(file, 'utf8')).notices).toHaveLength(1);
		expect(fs.readFileSync(path.join(dir, quarantined[0]!), 'utf8')).toBe('{"notices":[unread bytes');
		const after = discordNotificationLedgerDiagnostics();
		expect(after.loadCorruptQuarantined - before.loadCorruptQuarantined).toBe(1);
		expect(after.loadIoFailures - before.loadIoFailures).toBe(0);
		expect(after.savesBlockedUnloaded - before.savesBlockedUnloaded).toBe(0);
	});
	it('non-object, empty and newer-version ledgers are corrupt too, not empty v1', () => {
		for (const raw of ['[]', '', JSON.stringify({version: 2, notices: []})]) {
			const {dir, file} = ledgerFile();
			fs.writeFileSync(file, raw, 'utf8');
			resetDiscordNotificationLedgerForTests(file);
			const before = discordNotificationLedgerDiagnostics();
			expect(getDiscordNotifications()).toEqual([]);
			expect(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toHaveLength(1);
			expect(discordNotificationLedgerDiagnostics().loadCorruptQuarantined -
				before.loadCorruptQuarantined).toBe(1);
		}
	});
	it('IO read failure blocks saves and leaves the file alone; recovery merges old unread with new', () => {
		const {file} = ledgerFile();
		fs.mkdirSync(file); // readFileSync fails non-ENOENT (EISDIR/EPERM)
		resetDiscordNotificationLedgerForTests(file);
		const before = discordNotificationLedgerDiagnostics();
		emitMention(1);
		// In memory, counted as blocked, and nothing written
		// over the unreadable ledger.
		expect(getDiscordNotifications().map((notice) => notice.messageId)).toEqual([snow(1)]);
		expect(fs.statSync(file).isDirectory()).toBe(true);
		const blocked = discordNotificationLedgerDiagnostics();
		expect(blocked.loadIoFailures - before.loadIoFailures).toBeGreaterThan(0);
		expect(blocked.loadCorruptQuarantined - before.loadCorruptQuarantined).toBe(0);
		expect(blocked.savesBlockedUnloaded - before.savesBlockedUnloaded).toBe(1);
		// The disk comes back with the old unread intact: the
		// next save retries the load and merges, losing neither.
		fs.rmdirSync(file);
		fs.writeFileSync(file, oldLedger(), 'utf8');
		emitMention(2);
		const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(saved.notices.map((notice: {messageId: string}) => notice.messageId).sort())
			.toEqual([snow(0), snow(1), snow(2)]);
		expect(saved.notices.find((notice: {id: string}) => notice.id === 'old-notice').read).toBe(false);
		expect(saved.watermarks[CHANNEL]).toBe(snow(5));
		expect(discordNotificationLedgerDiagnostics().loadRecoveredAfterFailure -
			before.loadRecoveredAfterFailure).toBe(1);
	});
	it('explicit clear while IO-blocked is not resurrected by the later successful load', () => {
		const {file} = ledgerFile();
		fs.mkdirSync(file);
		resetDiscordNotificationLedgerForTests(file);
		emitMention(1);
		clearDiscordNotificationLedger();
		fs.rmdirSync(file);
		fs.writeFileSync(file, oldLedger(), 'utf8');
		emitMention(2);
		const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(saved.notices.map((notice: {messageId: string}) => notice.messageId)).toEqual([snow(2)]);
		expect(saved.watermarks).toEqual({});
		expect(saved.dmChannels).toEqual({});
	});
	it('notifications OFF while IO-blocked discards notices but keeps the disk DM map', () => {
		const {file} = ledgerFile();
		fs.mkdirSync(file);
		resetDiscordNotificationLedgerForTests(file);
		emitMention(1);
		setDiscordNotificationsEnabled(false);
		fs.rmdirSync(file);
		fs.writeFileSync(file, oldLedger(), 'utf8');
		setDiscordNotificationsEnabled(true);
		emitMention(2);
		const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(saved.notices.map((notice: {messageId: string}) => notice.messageId)).toEqual([snow(2)]);
		expect(saved.dmChannels).toEqual({'400000000000000001': '300000000000000002'});
	});
	it('oversized on-disk watermarks/DM channels load LRU-capped, evictions counted, newest kept', () => {
		const {file} = ledgerFile();
		const channelId = (i: number): string => String(300000000000000000n + BigInt(i));
		const authorId = (i: number): string => String(400000000000000000n + BigInt(i));
		fs.writeFileSync(file, JSON.stringify({
			version: 1,
			notices: [],
			watermarks: Object.fromEntries(
				Array.from({length: 1005}, (_, i) => [channelId(i), snow(5)]),
			),
			knownGuildIds: [],
			dmChannels: Object.fromEntries(
				Array.from({length: 205}, (_, i) => [authorId(i), channelId(i)]),
			),
		}), 'utf8');
		resetDiscordNotificationLedgerForTests(file);
		const before = discordNotificationLedgerDiagnostics();
		expect(getDiscordNotifications()).toEqual([]);
		// A save persists the capped maps, not the oversized file.
		emitMention(1);
		const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(Object.keys(saved.watermarks)).toHaveLength(1000);
		expect(Object.keys(saved.dmChannels)).toHaveLength(200);
		// Oldest evicted, newest retained.
		expect(saved.watermarks[channelId(0)]).toBeUndefined();
		expect(saved.watermarks[channelId(1004)]).toBe(snow(5));
		expect(saved.dmChannels[authorId(0)]).toBeUndefined();
		expect(saved.dmChannels[authorId(204)]).toBe(channelId(204));
		const after = discordNotificationLedgerDiagnostics();
		expect(after.watermarkEvictions - before.watermarkEvictions).toBe(5);
		expect(after.dmChannelEvictions - before.dmChannelEvictions).toBe(5);
	});
	it('catch-up is skipped, counted, while the ledger is unloaded (no baseline seeded over unread)', async () => {
		const {file} = ledgerFile();
		fs.mkdirSync(file);
		resetDiscordNotificationLedgerForTests(file);
		let fetches = 0;
		const channel = {id: CHANNEL, type: 0, lastMessageId: snow(25),
			messages: {fetch: async () => { fetches += 1; return new Map(); }}};
		const before = discordNotificationLedgerDiagnostics();
		await runDiscordNotificationCatchup(clientWith(channel) as never);
		const after = discordNotificationLedgerDiagnostics();
		expect(fetches).toBe(0);
		expect(after.catchupSkippedLedgerUnloaded - before.catchupSkippedLedgerUnloaded).toBe(1);
		expect(after.catchupScans - before.catchupScans).toBe(0);
		expect(after.catchupSeededChannels - before.catchupSeededChannels).toBe(0);
	});
	it('shuffled, reversed and duplicate-carrying pages judge identically', () => {
		expect(compareDiscordSnowflakes(snow(3), snow(3))).toBe(0);
		// Numeric, not lexical: 17 digits below 18.
		expect(compareDiscordSnowflakes('99999999999999999', '100000000000000000')).toBe(-1);
		const page = Array.from({length: 10}, (_, i) => ({
			id: snow(i + 1), authorId: '400000000000000001', authorName: '相手',
			authorBot: i === 7, mentionsBot: i % 2 === 0 || i === 7,
			content: `m${i + 1}`, createdAt: null,
		}));
		const expected = selectDiscordCatchupNotices(page, snow(0), BOT, false);
		expect(expected.notices.map((notice) => notice.id))
			.toEqual([snow(1), snow(3), snow(5), snow(7), snow(9)]);
		expect(expected.watermark).toBe(snow(10));
		const permutations = [
			[...page].reverse(),
			[4, 9, 0, 7, 2, 5, 8, 1, 6, 3].map((i) => page[i]!),
			[...page].reverse().flatMap((message) => [message, message]),
		];
		for (const shuffled of permutations) {
			const judged = selectDiscordCatchupNotices(shuffled, snow(0), BOT, false);
			expect(judged.notices.map((notice) => notice.id))
				.toEqual(expected.notices.map((notice) => notice.id));
			expect(judged.watermark).toBe(snow(10));
		}
		expect(discordCatchupPageCompleteness(19, 20, snow(19), snow(25))).toBe('complete');
		expect(discordCatchupPageCompleteness(20, 20, snow(20), snow(25))).toBe('truncated');
		expect(discordCatchupPageCompleteness(20, 20, snow(25), snow(25))).toBe('possibly-truncated');
		expect(discordCatchupPageCompleteness(20, 20, snow(25), null)).toBe('possibly-truncated');
	});
	it('>20 arrivals, oldest page: truncated is counted and the next login resumes at the max fetched', async () => {
		const {file} = ledgerFile();
		resetDiscordNotificationLedgerForTests(file);
		let lastMessageId = snow(0);
		const afters: Array<string | undefined> = [];
		const all = Array.from({length: 25}, (_, i) => catchupMessage(i + 1));
		const channel = {id: CHANNEL, type: 0, get lastMessageId() { return lastMessageId; },
			messages: {fetch: async (options: {limit: number; after?: string}) => {
				afters.push(options.after);
				// Oldest-anchored page, delivered newest-first:
				// order must not matter.
				const page = all.filter((m) => discordSnowflakeAfter(m.id, options.after))
					.slice(0, options.limit).reverse();
				return new Map(page.map((m) => [m.id, m]));
			}}};
		await runDiscordNotificationCatchup(clientWith(channel) as never); // baseline seed
		lastMessageId = snow(25);
		const before = discordNotificationLedgerDiagnostics();
		await runDiscordNotificationCatchup(clientWith(channel) as never);
		const truncated = discordNotificationLedgerDiagnostics();
		expect(truncated.catchupTruncatedChannels - before.catchupTruncatedChannels).toBe(1);
		expect(truncated.catchupPossiblyTruncatedChannels -
			before.catchupPossiblyTruncatedChannels).toBe(0);
		expect(getDiscordNotifications()).toHaveLength(20);
		await runDiscordNotificationCatchup(clientWith(channel) as never);
		// Resumed exactly after the maximum fetched, judged the
		// remaining 5, duplicated none, short page = complete.
		expect(afters).toEqual([snow(0), snow(20)]);
		const ids = getDiscordNotifications().map((notice) => notice.messageId);
		expect(new Set(ids).size).toBe(25);
		expect(discordNotificationLedgerDiagnostics().catchupTruncatedChannels -
			truncated.catchupTruncatedChannels).toBe(0);
	});
	it('>20 arrivals, newest page: possibly-truncated is counted, page mentions kept, gap not claimed', async () => {
		const {file} = ledgerFile();
		resetDiscordNotificationLedgerForTests(file);
		let lastMessageId = snow(0);
		let fetches = 0;
		const all = Array.from({length: 25}, (_, i) => catchupMessage(i + 1));
		const channel = {id: CHANNEL, type: 0, get lastMessageId() { return lastMessageId; },
			messages: {fetch: async (options: {limit: number; after?: string}) => {
				fetches += 1;
				const page = all.filter((m) => discordSnowflakeAfter(m.id, options.after))
					.slice(-options.limit).reverse();
				return new Map(page.map((m) => [m.id, m]));
			}}};
		await runDiscordNotificationCatchup(clientWith(channel) as never); // baseline seed
		lastMessageId = snow(25);
		const before = discordNotificationLedgerDiagnostics();
		await runDiscordNotificationCatchup(clientWith(channel) as never);
		const after = discordNotificationLedgerDiagnostics();
		// A full page reaching lastMessageId cannot be told from
		// exactly-20 under the installed discord.js contract:
		// named as possibly-truncated, never as complete.
		expect(after.catchupPossiblyTruncatedChannels -
			before.catchupPossiblyTruncatedChannels).toBe(1);
		expect(after.catchupTruncatedChannels - before.catchupTruncatedChannels).toBe(0);
		const ids = getDiscordNotifications().map((notice) => notice.messageId);
		expect(ids).toHaveLength(20);
		expect(ids).toContain(snow(6));
		expect(ids).toContain(snow(25));
		expect(ids).not.toContain(snow(5)); // the unprovable gap, counted above
		// Watermark advanced to the maximum fetched: no rescan
		// of the same page at the next login.
		await runDiscordNotificationCatchup(clientWith(channel) as never);
		expect(fetches).toBe(1);
	});
});

describe('evaluateDiscordSendProof (Opus egress proof)', () => {
	const base = {
		armedAtMs: 1_000,
		nowMs: 2_000,
		daveTransitionedAtMs: 500,
		baselineOpusPackets: 10,
		opusPacketsSent: 11,
		baselinePcmBytes: 100,
		sentPcmBytes: 200,
	};
	it('proves only DAVE transition + Opus dispatch + Master PCM together', () => {
		expect(evaluateDiscordSendProof(base)).toBe('proven');
	});
	it('prime silence / PCM pushes alone never prove egress', () => {
		// PCM entered but no Opus dispatched past baseline.
		expect(evaluateDiscordSendProof({...base, opusPacketsSent: 10})).toBe('awaiting-opus');
		// Opus dispatched (prime) but no Master PCM entered.
		expect(evaluateDiscordSendProof({...base, sentPcmBytes: 100})).toBe('awaiting-opus');
		// No first-PCM baseline yet.
		expect(evaluateDiscordSendProof({...base, baselineOpusPackets: null})).toBe('awaiting-opus');
	});
	it('prime-silence packets past the baseline never prove egress', () => {
		// 3 prime frames dispatch after the first-PCM baseline:
		// packets 11..13 are prime, only 14+ is Master audio.
		expect(evaluateDiscordSendProof({...base, primeFrames: 3, opusPacketsSent: 13})).toBe('awaiting-opus');
		expect(evaluateDiscordSendProof({...base, primeFrames: 3, opusPacketsSent: 14})).toBe('proven');
	});
	it('join total deadline budget shrinks across stages', () => {
		expect(discordJoinRemainingMs(45_000, 0)).toBe(45_000);
		expect(discordJoinRemainingMs(45_000, 44_000)).toBe(1_000);
		expect(discordJoinRemainingMs(45_000, 46_000)).toBeLessThanOrEqual(0);
	});
	it('packets before the DAVE transition never prove egress', () => {
		expect(evaluateDiscordSendProof({...base, daveTransitionedAtMs: null})).toBe('awaiting-opus');
	});
	it('deadline without proof is explicit failure, not sending', () => {
		expect(
			evaluateDiscordSendProof({...base, opusPacketsSent: 10, nowMs: 1_000 + 8_001}),
		).toBe('failed');
		expect(evaluateDiscordSendProof({...base, nowMs: 1_000 + 60_000})).toBe('proven');
	});
});

describe('message send/edit deadline gate', () => {
	it('deadline ends pending; late success is discarded, slot held by zombie', async () => {
		vi.useFakeTimers();
		try {
			const gate = new DiscordMessageMutationGate();
			let resolveLate: (value: string) => void = () => undefined;
			const pending = gate.run(
				() => new Promise<string>((resolve) => { resolveLate = resolve; }),
				{timeoutMs: 1000, abandonMs: 5000},
			);
			const assertion = expect(pending).rejects.toBeInstanceOf(DiscordMessageSendTimeoutError);
			await vi.advanceTimersByTimeAsync(1000);
			await assertion;
			// Zombie still holds the slot: a retry cannot duplicate
			// a send that may still land.
			await expect(gate.run(async () => 'retry', {timeoutMs: 1000})).rejects.toThrow(/確認中/);
			resolveLate('late-success');
			await Promise.resolve();
			await Promise.resolve();
			expect(gate.busy).toBe(false);
			await expect(gate.run(async () => 'next', {timeoutMs: 1000})).resolves.toBe('next');
		} finally {
			vi.useRealTimers();
		}
	});
	it('concurrent mutation is refused explicitly; generation only grows', async () => {
		const gate = new DiscordMessageMutationGate();
		let release: () => void = () => undefined;
		const first = gate.run(
			() => new Promise<string>((resolve) => { release = () => resolve('one'); }),
			{timeoutMs: 5000},
		);
		await expect(gate.run(async () => 'two', {timeoutMs: 5000})).rejects.toThrow(/確認中/);
		const generation = gate.currentGeneration;
		release();
		await expect(first).resolves.toBe('one');
		await expect(gate.run(async (gen) => gen, {timeoutMs: 5000})).resolves.toBe(generation + 1);
	});
	it('timeout error names the possible delivery and history check', () => {
		expect(DISCORD_MESSAGE_SEND_TIMEOUT_ERROR).toContain('届いた可能性');
		expect(plainDiscordError(new DiscordMessageSendTimeoutError())).toContain('履歴を確認');
	});
	it('send/edit validation: 2000 chars, empty, not logged in are named failures', async () => {
		const tooLong = await sendDiscordMessage('123456789012345678', 'x'.repeat(2001));
		expect(tooLong.ok).toBe(false);
		expect(tooLong.error).toContain('2000文字');
		const empty = await sendDiscordMessage('123456789012345678', '   ');
		expect(empty.ok).toBe(false);
		const editTooLong = await performDiscordAction('message-edit', {
			guildId: '123456789012345678',
			channelId: '123456789012345678',
			messageId: '123456789012345678',
			content: 'x'.repeat(2001),
		});
		// Not logged in in this suite: named failure, never ok.
		expect(editTooLong.ok).toBe(false);
		expect(editTooLong.error).toBeTruthy();
	});
});

describe('Bot DM send (dm-send hops)', () => {
	// discord.js GuildMember.send is TextBasedChannel.send applied
	// to the class: it dereferences `this` (this.createDM()).
	// Extracting it unbound threw before any REST request, so DM
	// failed for every recipient while bound channel.send worked.
	function thisBoundMember(sent: Array<string>) {
		return {
			id: '123456789012345678',
			dmChannel: {
				id: '223456789012345678',
				type: 1,
				recipientId: '123456789012345678',
				async send(this: {id: string}, content: string) {
					if (this == null || this.id !== '223456789012345678') {
						throw new TypeError("Cannot read properties of undefined (reading 'createDM')");
					}
					sent.push(content);
					return {id: '323456789012345678'};
				},
			},
			async createDM(this: {dmChannel: unknown}) {
				if (this == null || this.dmChannel == null) {
					throw new TypeError("Cannot read properties of undefined (reading 'user')");
				}
				return this.dmChannel;
			},
			async send(this: {createDM: () => Promise<{send: (c: string) => Promise<{id: string}>}>}, content: string) {
				const dm = await this.createDM();
				return dm.send(content);
			},
		};
	}
	it('sends via bound createDM + channel.send and returns the message id proof', async () => {
		const sent: Array<string> = [];
		const member = thisBoundMember(sent);
		await expect(sendDiscordDmToMember(member as never, 'hello')).resolves.toEqual({
			id: '323456789012345678',
		});
		expect(sent).toEqual(['hello']);
	});
	it('member.send without a provable DM channel is a named no-path failure, never sent', async () => {
		// member.send hides the channel, so its recipient cannot be
		// verified before the message leaves; real discord.js
		// members always carry createDM, so this path must not send.
		let sendCalls = 0;
		const member = {
			id: '123456789012345678',
			async send() {
				sendCalls += 1;
				return {id: '423456789012345678'};
			},
		};
		const error = await sendDiscordDmToMember(member as never, 'hi').catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(DiscordDmSendError);
		expect((error as DiscordDmSendError).stage).toBe('no-path');
		expect(sendCalls).toBe(0);
	});
	it('wrong-recipient DM channel is refused before send (recipient-mismatch)', async () => {
		let sendCalls = 0;
		const member = {
			id: '123456789012345678',
			async createDM() {
				return {
					id: '223456789012345678',
					type: 1,
					recipientId: '999999999999999999',
					async send() { sendCalls += 1; return {id: '323456789012345678'}; },
				};
			},
		};
		const error = await sendDiscordDmToMember(member as never, 'hi').catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(DiscordDmSendError);
		expect((error as DiscordDmSendError).stage).toBe('recipient-mismatch');
		expect((error as DiscordDmSendError).code).toBeNull();
		expect(sendCalls).toBe(0);
	});
	it('member/user identity mismatch is refused before createDM', async () => {
		let createCalls = 0;
		const wrongUser = {
			id: '123456789012345678',
			user: {id: '999999999999999999', async createDM() { createCalls += 1; return {}; }},
		};
		const userError = await sendDiscordDmToMember(wrongUser as never, 'hi').catch(
			(e: unknown) => e,
		);
		expect((userError as DiscordDmSendError).stage).toBe('recipient-mismatch');
		const member = {
			id: '123456789012345678',
			async createDM() { createCalls += 1; return {}; },
		};
		const expectedError = await sendDiscordDmToMember(
			member as never, 'hi', '999999999999999999',
		).catch((e: unknown) => e);
		expect((expectedError as DiscordDmSendError).stage).toBe('recipient-mismatch');
		expect(createCalls).toBe(0);
	});
	it('recipient proof: type/id/evidence/conflict/partial-getter rules', () => {
		const userId = '123456789012345678';
		expect(discordDmChannelRecipientMatches({id: '2', type: 1, recipientId: userId} as never, userId)).toBe(true);
		expect(discordDmChannelRecipientMatches({id: '2', type: 1, recipient: {id: userId}} as never, userId)).toBe(true);
		expect(discordDmChannelRecipientMatches({id: '2', type: 1, recipientIds: [userId]} as never, userId)).toBe(true);
		expect(discordDmChannelRecipientMatches({id: '2', type: 1} as never, userId)).toBe(false);
		expect(discordDmChannelRecipientMatches({id: '2', type: 0, recipientId: userId} as never, userId)).toBe(false);
		expect(discordDmChannelRecipientMatches({id: '', type: 1, recipientId: userId} as never, userId)).toBe(false);
		expect(discordDmChannelRecipientMatches(
			{id: '2', type: 1, recipientId: '999999999999999999', recipient: {id: userId}} as never, userId,
		)).toBe(false);
		// discord.js partial DMChannel: recipientId getter throws
		// without recipientIds; other evidence still proves it.
		const partial = {id: '2', type: 1, recipientIds: [userId], get recipientId(): string { throw new TypeError('partial'); }};
		expect(discordDmChannelRecipientMatches(partial as never, userId)).toBe(true);
	});
	it('closed-DM rejection (50007) surfaces named, never swallowed or retried', async () => {
		let sendCalls = 0;
		const member = {
			id: '123456789012345678',
			async createDM() {
				return {
					id: '223456789012345678',
					type: 1,
					recipientId: '123456789012345678',
					async send() {
						sendCalls += 1;
						throw new Error('Cannot send messages to this user');
					},
				};
			},
			async send() {
				sendCalls += 1;
				return {id: 'should-not-happen'};
			},
		};
		await expect(sendDiscordDmToMember(member as never, 'hi')).rejects.toThrow(
			'Cannot send messages to this user',
		);
		expect(sendCalls).toBe(1);
		expect(plainDiscordError(new Error('Cannot send messages to this user'))).toContain(
			'DMを閉じている',
		);
	});
	it('no DM path is a named failure, not a silent success', async () => {
		await expect(
			sendDiscordDmToMember({id: '123456789012345678'} as never, 'hi'),
		).rejects.toThrow('DMチャンネルを開けませんでした');
	});
	it('50007 and 50278 are distinguished by REST code, not message prefix', () => {
		const closed = Object.assign(new Error('Cannot send messages to this user'), {code: 50007});
		const noMutual = Object.assign(
			new Error('Cannot send messages to this user due to having no mutual guilds'),
			{code: 50278},
		);
		expect(discordApiErrorCode(closed)).toBe(50007);
		expect(discordApiErrorCode(noMutual)).toBe(50278);
		expect(discordApiErrorCode(new Error('x'))).toBeNull();
		expect(plainDiscordError(closed)).toContain('50007');
		expect(plainDiscordError(closed)).toContain('DMを閉じている');
		expect(plainDiscordError(noMutual)).toContain('50278');
		expect(plainDiscordError(noMutual)).toContain('共通サーバーがありません');
		expect(plainDiscordError(noMutual)).not.toContain('DMを閉じている');
	});
	it('non-code error codes are no REST code, never Infinity/fraction keys', () => {
		expect(discordApiErrorCode({code: '9'.repeat(400)})).toBeNull();
		expect(discordApiErrorCode({code: 50007.5})).toBeNull();
		expect(discordApiErrorCode({code: -1})).toBeNull();
		expect(discordApiErrorCode({code: 1e21})).toBeNull();
		expect(discordApiErrorCode({code: '50007'})).toBe(50007);
		expect(discordApiErrorCode({code: 0})).toBe(0);
	});
	it('by-code map caps distinct codes into the named overflow bucket, sum preserved', () => {
		const map = new Map<string, number>();
		for (let code = 0; code < DISCORD_DM_RESOLVE_BY_CODE_CAP + 5; code++) {
			recordDmResolveByCode(map, 10000 + code);
		}
		recordDmResolveByCode(map, null);
		recordDmResolveByCode(map, 10000);
		expect(map.get(DISCORD_DM_RESOLVE_BY_CODE_OVERFLOW_KEY)).toBe(5);
		expect(map.get('10000')).toBe(2);
		expect(map.get('none')).toBe(1);
		expect(map.size).toBe(DISCORD_DM_RESOLVE_BY_CODE_CAP + 2);
		expect([...map.values()].reduce((a, b) => a + b, 0)).toBe(DISCORD_DM_RESOLVE_BY_CODE_CAP + 7);
	});
	it('failure carries the stopped hop and code (create-dm vs send)', async () => {
		const createFails = {
			id: '123456789012345678',
			async createDM() {
				throw Object.assign(new Error('Cannot send messages to this user'), {code: 50007});
			},
		};
		const createError = await sendDiscordDmToMember(createFails as never, 'hi').catch(
			(error: unknown) => error,
		);
		expect(createError).toBeInstanceOf(DiscordDmSendError);
		expect((createError as DiscordDmSendError).stage).toBe('create-dm');
		expect((createError as DiscordDmSendError).code).toBe(50007);
		const sendFails = {
			id: '123456789012345678',
			async createDM() {
				return {
					id: '223456789012345678',
					type: 1,
					recipientId: '123456789012345678',
					async send() {
						throw Object.assign(
							new Error('Cannot send messages to this user due to having no mutual guilds'),
							{code: 50278},
						);
					},
				};
			},
		};
		const sendError = await sendDiscordDmToMember(sendFails as never, 'hi').catch(
			(error: unknown) => error,
		);
		expect(sendError).toBeInstanceOf(DiscordDmSendError);
		expect((sendError as DiscordDmSendError).stage).toBe('send');
		expect((sendError as DiscordDmSendError).code).toBe(50278);
		expect(plainDiscordError(sendError)).toContain('共通サーバーがありません');
	});
});

describe('DM recipient resolution failures are named, coded, counted', () => {
	const guildId = '111111111111111111';
	const userId = '222222222222222222';
	const coded = (message: string, code: number) => Object.assign(new Error(message), {code});
	function fakeGuild(options: {
		id?: string;
		cachedMember?: unknown;
		fetchMember?: () => Promise<unknown>;
	}) {
		const cache = new Map<string, unknown>();
		if (options.cachedMember != null) cache.set(userId, options.cachedMember);
		return {
			id: options.id ?? guildId,
			name: 'guild',
			members: {
				cache,
				fetch: options.fetchMember ?? (async () => { throw coded('Unknown Member', 10007); }),
			},
			channels: {cache: new Map()},
		};
	}
	function fakeClient(guilds: Array<unknown>, extra: Record<string, unknown> = {}) {
		return {
			guilds: {
				cache: new Map(guilds.map((guild) => [(guild as {id: string}).id, guild])),
				fetch: async () => { throw coded('Unknown Guild', 10004); },
			},
			channels: {cache: new Map()},
			...extra,
		};
	}
	const dmChannel = {id: '333333333333333333', type: 1, recipientId: userId};

	it('createDM 50007 in the named guild is terminal named, not "not a member"', async () => {
		const member = {
			id: userId,
			async createDM() { throw coded('Cannot send messages to this user', 50007); },
		};
		const client = fakeClient([fakeGuild({fetchMember: async () => member})]);
		const before = getDiscordBotState();
		const resolved = await resolveDiscordDmChannel(client as never, guildId, userId);
		expect('error' in resolved).toBe(true);
		const error = (resolved as {error: string}).error;
		expect(error).toContain('50007');
		expect(error).toContain('DMチャンネル作成で失敗');
		expect(error).toContain('DMを閉じている');
		expect(error).not.toContain('メンバーとして確認できません');
		const after = getDiscordBotState();
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
		expect(after.dmResolveLastFailureStage).toBe('create-dm');
		expect(after.dmResolveLastFailureCode).toBe(50007);
		expect(after.dmResolveFailuresByCode['50007']).toBe((before.dmResolveFailuresByCode['50007'] ?? 0) + 1);
		expect(Object.values(after.dmResolveFailuresByCode).reduce((a, b) => a + b, 0)).toBe(after.dmResolveFailures);
		expect(after.error).toBe(error);
	});

	it('member fetch failure (50001) is distinct from proven non-member (10007)', async () => {
		const denied = fakeClient([fakeGuild({
			fetchMember: async () => { throw coded('Missing Access', 50001); },
		})]);
		const deniedResult = await resolveDiscordDmChannel(denied as never, guildId, userId);
		expect('error' in deniedResult).toBe(true);
		expect((deniedResult as {error: string}).error).toContain('メンバー取得で失敗');
		expect((deniedResult as {error: string}).error).toContain('50001');
		expect(getDiscordBotState().dmResolveLastFailureCode).toBe(50001);

		const absent = fakeClient([fakeGuild({})]);
		const absentResult = await resolveDiscordDmChannel(absent as never, guildId, userId);
		expect('error' in absentResult).toBe(true);
		expect((absentResult as {error: string}).error).toContain('メンバーではありません');
		expect((absentResult as {error: string}).error).toContain('10007');
		expect(getDiscordBotState().dmResolveLastFailureStage).toBe('member-fetch');
		expect(getDiscordBotState().dmResolveLastFailureCode).toBe(10007);
	});

	it('guild fetch failure names the guild hop with its code', async () => {
		const client = fakeClient([]);
		const resolved = await resolveDiscordDmChannel(client as never, guildId, userId);
		expect('error' in resolved).toBe(true);
		expect((resolved as {error: string}).error).toContain('サーバー取得で失敗');
		expect((resolved as {error: string}).error).toContain('10004');
		expect(getDiscordBotState().dmResolveLastFailureStage).toBe('guild-fetch');
	});

	it('member without a DM path resolves the user; user failure is named (10013)', async () => {
		const member = {id: userId};
		const failing = fakeClient(
			[fakeGuild({fetchMember: async () => member})],
			{users: {fetch: async () => { throw coded('Unknown User', 10013); }}},
		);
		const failed = await resolveDiscordDmChannel(failing as never, guildId, userId);
		expect('error' in failed).toBe(true);
		expect((failed as {error: string}).error).toContain('ユーザー解決で失敗');
		expect((failed as {error: string}).error).toContain('10013');
		expect(getDiscordBotState().dmResolveLastFailureStage).toBe('user-resolve');

		const before = getDiscordBotState();
		const resolving = fakeClient(
			[fakeGuild({fetchMember: async () => member})],
			{users: {fetch: async () => ({id: userId, createDM: async () => dmChannel})}},
		);
		const resolved = await resolveDiscordDmChannel(resolving as never, guildId, userId);
		expect(resolved).toEqual(dmChannel);
		expect(getDiscordBotState().dmResolveSuccesses).toBe(before.dmResolveSuccesses + 1);
	});

	it('probe: hard member-fetch failure surfaces instead of generic no-shared-server', async () => {
		const client = fakeClient([
			fakeGuild({id: guildId, fetchMember: async () => { throw coded('Missing Access', 50001); }}),
			fakeGuild({id: '444444444444444444'}),
		]);
		const before = getDiscordBotState();
		const resolved = await resolveDiscordDmChannel(client as never, null, userId);
		expect('error' in resolved).toBe(true);
		expect((resolved as {error: string}).error).toContain('メンバー取得で失敗');
		expect((resolved as {error: string}).error).toContain('50001');
		expect((resolved as {error: string}).error).not.toContain('共通サーバーを確認できない');
		const after = getDiscordBotState();
		expect(after.dmResolveProbeFailures).toBe(before.dmResolveProbeFailures + 1);
		expect(after.dmResolveProbeFailuresByCode['50001']).toBe((before.dmResolveProbeFailuresByCode['50001'] ?? 0) + 1);
		expect(Object.values(after.dmResolveProbeFailuresByCode).reduce((a, b) => a + b, 0)).toBe(after.dmResolveProbeFailures);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
		expect(after.dmResolveFailuresByCode['50001']).toBe((before.dmResolveFailuresByCode['50001'] ?? 0) + 1);
	});

	it('probe: cached DM channel still resolves, probe failure counted not dropped', async () => {
		const openDm = {id: '333333333333333333', type: 1, recipientId: userId};
		const client = fakeClient(
			[fakeGuild({fetchMember: async () => { throw coded('Missing Access', 50001); }})],
			{channels: {cache: new Map([[openDm.id, openDm]])}},
		);
		const before = getDiscordBotState();
		const resolved = await resolveDiscordDmChannel(client as never, null, userId);
		expect(resolved).toEqual(openDm);
		const after = getDiscordBotState();
		expect(after.dmResolveProbeFailures).toBe(before.dmResolveProbeFailures + 1);
		expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures);
	});

	it('probe: all 10007 is the distinct no-shared-server state', async () => {
		const client = fakeClient([fakeGuild({})]);
		const resolved = await resolveDiscordDmChannel(client as never, null, userId);
		expect('error' in resolved).toBe(true);
		expect((resolved as {error: string}).error).toContain('共通サーバーを確認できない');
		expect(getDiscordBotState().dmResolveLastFailureCode).toBe(10007);
	});

	it('createDM returning a wrong/unprovable recipient is a named mismatch, not success', async () => {
		for (const channel of [
			{id: '333333333333333333', type: 1, recipientId: '999999999999999999'},
			{id: '333333333333333333', type: 1},
			{id: '333333333333333333', type: 0, recipientId: userId},
		]) {
			const member = {id: userId, async createDM() { return channel; }};
			const client = fakeClient([fakeGuild({fetchMember: async () => member})]);
			const before = getDiscordBotState();
			const resolved = await resolveDiscordDmChannel(client as never, guildId, userId);
			expect('error' in resolved).toBe(true);
			expect((resolved as {error: string}).error).toContain('DM宛先照合で失敗');
			const after = getDiscordBotState();
			expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses);
			expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
			expect(after.dmResolveFailuresByCode['none']).toBe((before.dmResolveFailuresByCode['none'] ?? 0) + 1);
			expect(after.dmResolveLastFailureStage).toBe('recipient-mismatch');
			expect(after.dmResolveLastFailureCode).toBeNull();
		}
	});

	it('member whose user id differs is refused before createDM', async () => {
		let createCalls = 0;
		const member = {
			id: userId,
			user: {id: '999999999999999999', async createDM() { createCalls += 1; return dmChannel; }},
		};
		const client = fakeClient([fakeGuild({fetchMember: async () => member})]);
		const resolved = await resolveDiscordDmChannel(client as never, guildId, userId);
		expect('error' in resolved).toBe(true);
		expect((resolved as {error: string}).error).toContain('DM宛先照合で失敗');
		expect(createCalls).toBe(0);
	});

	it('fetchMemberResult distinguishes not-member, failure, cache hit, bad shape', async () => {
		const absent = await fetchMemberResult(fakeGuild({}) as never, userId);
		expect(absent.member).toBeNull();
		expect(absent.notMember).toBe(true);
		const denied = await fetchMemberResult(fakeGuild({
			fetchMember: async () => { throw coded('Missing Access', 50001); },
		}) as never, userId);
		expect(denied.member).toBeNull();
		expect(denied.notMember).toBe(false);
		expect(discordApiErrorCode(denied.error)).toBe(50001);
		let fetchCalls = 0;
		const cached = await fetchMemberResult(fakeGuild({
			cachedMember: {id: userId},
			fetchMember: async () => { fetchCalls += 1; return {id: userId}; },
		}) as never, userId);
		expect(cached.member?.id).toBe(userId);
		expect(fetchCalls).toBe(0);
		// Cache entry keyed by userId but carrying another id must
		// not be returned as this member; REST decides instead.
		let mismatchFetchCalls = 0;
		const mismatch = await fetchMemberResult(fakeGuild({
			cachedMember: {id: '999999999999999999'},
			fetchMember: async () => { mismatchFetchCalls += 1; return {id: userId}; },
		}) as never, userId);
		expect(mismatch.member?.id).toBe(userId);
		expect(mismatchFetchCalls).toBe(1);
		const malformed = await fetchMemberResult(fakeGuild({
			fetchMember: async () => null,
		}) as never, userId);
		expect(malformed.member).toBeNull();
		expect(malformed.notMember).toBe(false);
	});

	it('unmapped REST codes still display; resolve text names stage + code', () => {
		expect(plainDiscordError(coded('Something odd', 59999))).toContain('Discordエラー 59999');
		expect(plainDiscordError(coded('Missing Access', 50001))).toContain('50001');
		const text = discordDmResolveErrorText(
			new DiscordDmResolveError('create-dm', coded('Cannot send messages to this user due to having no mutual guilds', 50278)),
		);
		expect(text).toContain('50278');
		expect(text).toContain('共通サーバーがありません');
		expect(text).toContain('DMチャンネル作成で失敗');
	});
});

describe('receive playback proof', () => {
	const base = {
		receiving: true,
		deafened: false,
		nowMs: 10_000,
		decodedPcmBytes: 3840,
		lastDecodedPcmAtMs: 9_900,
		receiveSinkFrames: 1,
		lastReceiveSinkAtMs: 9_950,
		receiveRendererSinkFrames: 1,
		lastReceiveRendererSinkAtMs: 9_960,
		queuedSamples: 0,
		sinkError: null,
		rendererContextState: 'running',
	};
	it('proven only when renderer sink accepted frames after decode', () => {
		expect(evaluateDiscordReceivePlayback(base).proof).toBe('proven');
		expect(
			evaluateDiscordReceivePlayback({...base, receiveRendererSinkFrames: 0, lastReceiveRendererSinkAtMs: null}).proof,
		).toBe('awaiting-sink');
		expect(evaluateDiscordReceivePlayback({...base, decodedPcmBytes: 0, lastDecodedPcmAtMs: null}).proof)
			.toBe('awaiting-sink');
	});
	it('deafen silence is distinct from stall and failure', () => {
		const deafened = evaluateDiscordReceivePlayback({
			...base, deafened: true, queuedSamples: 9600, nowMs: 99_000, sinkError: 'x',
		});
		expect(deafened.proof).toBe('deafened');
		expect(deafened.error).toBeNull();
	});
	it('queued decoded audio without sink advance is a named stall', () => {
		const stalled = evaluateDiscordReceivePlayback({
			...base,
			nowMs: 20_000,
			lastDecodedPcmAtMs: 15_000,
			lastReceiveSinkAtMs: 10_000,
			lastReceiveRendererSinkAtMs: 10_000,
			queuedSamples: 9600,
		});
		expect(stalled.proof).toBe('stalled');
		expect(stalled.error).toContain('停滞');
		// Speaker stopped (queue drained): not a stall.
		expect(evaluateDiscordReceivePlayback({...stalledInput(), queuedSamples: 0}).proof).not.toBe('stalled');
		function stalledInput() {
			return {...base, nowMs: 20_000, lastDecodedPcmAtMs: 15_000, lastReceiveSinkAtMs: 10_000, lastReceiveRendererSinkAtMs: 10_000};
		}
	});
	it('sink error and suspended context are named failures', () => {
		expect(evaluateDiscordReceivePlayback({...base, sinkError: 'sink down'}))
			.toEqual({proof: 'sink-failed', error: 'sink down'});
		const suspended = evaluateDiscordReceivePlayback({...base, rendererContextState: 'suspended'});
		expect(suspended.proof).toBe('sink-failed');
		expect(suspended.error).toContain('一時停止');
		expect(evaluateDiscordReceivePlayback({...base, receiving: false}).proof).toBe('idle');
	});
	it('sink delivery counts frames/bytes; missing sink is a named failure', () => {
		vi.useFakeTimers();
		try {
			setDiscordReceiving(false);
			const before = getDiscordBotState();
			const out: Array<Float32Array> = [];
			setDiscordReceivePcmSink((samples) => { out.push(samples); });
			queueReceivedPcm('user-proof', new Float32Array(960 * 2).fill(0.25));
			// Onset prebuffer: first tick is timeline silence
			// (not a sink/proof frame); the frame itself lands
			// on the next tick within the 40 ms onset bound.
			vi.advanceTimersByTime(20);
			expect(getDiscordBotState().receiveSinkFrames).toBe(before.receiveSinkFrames);
			vi.advanceTimersByTime(20);
			const delivered = getDiscordBotState();
			expect(out).toHaveLength(2);
			expect(out[0]!.every((v) => v === 0)).toBe(true);
			expect(out[1]![0]).toBeCloseTo(0.25, 6);
			expect(delivered.receiveSinkFrames).toBe(before.receiveSinkFrames + 1);
			expect(delivered.receivedPcmBytes).toBe(before.receivedPcmBytes + 960 * 2 * 2);
			expect(delivered.lastReceiveSinkAtMs).not.toBeNull();
			// Renderer counter is cumulative across joins: the
			// first report after a reset is baseline only and
			// proves nothing; only growth past it counts.
			leaveDiscordVoice();
			noteDiscordReceivePlaybackReport({frames: 999_001, contextState: 'running', error: null});
			expect(getDiscordBotState().receiveRendererSinkFrames).toBe(0);
			expect(getDiscordBotState().lastReceiveRendererSinkAtMs).toBeNull();
			// A stale repeat of the same cumulative value (previous
			// join) still proves nothing.
			noteDiscordReceivePlaybackReport({frames: 999_001, contextState: 'running', error: null});
			expect(getDiscordBotState().receiveRendererSinkFrames).toBe(0);
			expect(getDiscordBotState().lastReceiveRendererSinkAtMs).toBeNull();
			noteDiscordReceivePlaybackReport({frames: 999_003, contextState: 'running', error: null});
			expect(getDiscordBotState().receiveRendererSinkFrames).toBe(2);
			expect(getDiscordBotState().lastReceiveRendererSinkAtMs).not.toBeNull();
			// Missing sink: frames drop with a named failure, and
			// receivedPcmBytes does not grow on decode alone.
			setDiscordReceivePcmSink(null);
			const bytesBefore = getDiscordBotState().receivedPcmBytes;
			const failuresBefore = getDiscordBotState().receiveSinkFailures;
			queueReceivedPcm('user-proof', new Float32Array(960 * 2).fill(0.5));
			vi.advanceTimersByTime(200);
			const failed = getDiscordBotState();
			expect(failed.receivedPcmBytes).toBe(bytesBefore);
			expect(failed.receiveSinkFailures).toBeGreaterThan(failuresBefore);
			// Not receiving in this suite: proof is idle, but the
			// failure was counted instead of silently dropped.
			expect(failed.receivePlaybackProof).toBe('idle');
		} finally {
			setDiscordReceivePcmSink(null);
			vi.useRealTimers();
		}
	});
	it('renderer pending-drop/underrun/reprime counters baseline then delta', () => {
		leaveDiscordVoice(); // proof + renderer counters reset
		// First report is baseline only (previous join's totals).
		noteDiscordReceivePlaybackReport({
			frames: 500,
			contextState: 'running',
			error: null,
			pendingDroppedFrames: 10,
			workletUnderrunFrames: 1000,
			workletReprimes: 3,
			workletOverflowFrames: 40,
			workletTrimmedFrames: 50,
			workletNonFiniteSamples: 6,
		});
		let state = getDiscordBotState();
		expect(state.receivePendingDroppedFrames).toBe(0);
		expect(state.receiveWorkletUnderrunFrames).toBe(0);
		expect(state.receiveWorkletReprimes).toBe(0);
		expect(state.receiveWorkletOverflowFrames).toBe(0);
		expect(state.receiveWorkletTrimmedFrames).toBe(0);
		expect(state.receiveWorkletNonFiniteSamples).toBe(0);
		noteDiscordReceivePlaybackReport({
			frames: 502,
			contextState: 'running',
			error: null,
			pendingDroppedFrames: 15,
			workletUnderrunFrames: 1480,
			workletReprimes: 4,
			workletOverflowFrames: 47,
			workletTrimmedFrames: 61,
			workletNonFiniteSamples: 8,
		});
		state = getDiscordBotState();
		expect(state.receivePendingDroppedFrames).toBe(5);
		expect(state.receiveWorkletUnderrunFrames).toBe(480);
		expect(state.receiveWorkletReprimes).toBe(1);
		// Ring discards reach main, baseline-delta like the rest.
		expect(state.receiveWorkletOverflowFrames).toBe(7);
		expect(state.receiveWorkletTrimmedFrames).toBe(11);
		expect(state.receiveWorkletNonFiniteSamples).toBe(2);
	});
});

describe('history sub-field degradation is named and counted, never silent empty', () => {
	it('unreadable/dropped sub-fields degrade per message with a warning', () => {
		class Unreadable { values() { throw new Error('boom'); } }
		const good = {
			id: '111111111111111111', content: 'hi', createdAt: new Date('2026-12-16T00:00:00Z'),
			author: {id: '222222222222222222', username: 'a'},
			reactions: {cache: new Map()}, embeds: [], attachments: new Map(), stickers: new Map(),
		};
		const degraded = {
			id: '333333333333333333', content: 42, createdAt: new Date(Number.NaN),
			author: null,
			reactions: new Unreadable(),
			embeds: [null, {title: 'x', image: {url: 'http://example.com/a.png'}}],
			attachments: new Map([['1', {name: 'b', url: 'file:///etc/passwd'}]]),
			stickers: new Map([['1', {name: null}]]),
			thread: {name: 'no id'},
			reference: {messageId: '444444444444444444'},
			mentions: {repliedUser: null},
		};
		const mapped = mapDiscordHistoryMessages([good, degraded] as never, null);
		expect(mapped.messages[0]!.degradedFields).toBeUndefined();
		expect(mapped.messages[0]!.reactions).toEqual([]);
		const fields = mapped.messages[1]!.degradedFields ?? [];
		for (const field of ['reactions', 'attachments', 'embeds', 'stickers', 'thread', 'reply', 'author', 'content', 'createdAt']) {
			expect(fields).toContain(field);
		}
		// The message still shows; only the unreadable parts degrade.
		expect(mapped.messages[1]!.id).toBe('333333333333333333');
		expect(mapped.messages[1]!.reactions).toEqual([]);
		expect(mapped.messages[1]!.thread).toBeNull();
		expect(mapped.degradedMessages).toBe(1);
		expect(mapped.degradedByField.reactions).toBe(1);
		expect(mapped.warning).toContain('履歴の一部を表示できませんでした');
		expect(mapped.warning).toContain('リアクション');
	});
	it('genuinely empty sub-fields are not degradation', () => {
		const mapped = mapDiscordHistoryMessages([{
			id: '111111111111111111', content: '', createdAt: new Date(),
			author: {id: '222222222222222222', username: 'a'},
			reactions: {cache: new Map()}, embeds: [], attachments: new Map(), stickers: new Map(),
		}] as never, null);
		expect(mapped.degradedMessages).toBe(0);
		expect(mapped.warning).toBeNull();
		expect(mapped.messages[0]!.degradedFields).toBeUndefined();
	});
});

describe('DM resolution global 429 + accounting terminals', () => {
	const guildId = '111111111111111111';
	const userId = '222222222222222222';
	const global429 = () => Object.assign(new Error('You are being rate limited.'), {
		status: 429, retryAfter: 30_000, rawError: {global: true, retry_after: 30},
	});
	function fakeGuild(id: string, fetchMember: () => Promise<unknown>) {
		return {id, name: 'guild', members: {cache: new Map(), fetch: fetchMember}, channels: {cache: new Map()}};
	}
	it('probe stops at a global 429 instead of probing every guild, wait carried', async () => {
		let probes = 0;
		const guilds = [guildId, '444444444444444444', '555555555555555555'].map((id) =>
			fakeGuild(id, async () => { probes += 1; throw global429(); }),
		);
		const client = {
			guilds: {cache: new Map(guilds.map((g) => [g.id, g])), fetch: async () => { throw new Error('no'); }},
			channels: {cache: new Map()},
		};
		const before = getDiscordBotState();
		const resolved = await resolveDiscordDmChannel(client as never, null, userId);
		expect('error' in resolved).toBe(true);
		expect(probes).toBe(1); // global wait binds every route: no probe storm
		if ('error' in resolved) {
			expect(resolved.retryAfterMs).toBe(30_000);
			expect(resolved.retryAfterGlobal).toBe(true);
			expect(resolved.error).toContain('レート制限');
		}
		const after = getDiscordBotState();
		// Exactly one attempt, exactly one terminal failure.
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
		expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses);
		expect(after.dmResolveProbeFailures).toBe(before.dmResolveProbeFailures + 1);
	});
	it('createDM global 429 in the named guild carries retry_after + global', async () => {
		const member = {id: userId, async createDM() { throw global429(); }};
		const guild = fakeGuild(guildId, async () => member);
		const client = {
			guilds: {cache: new Map([[guildId, guild]]), fetch: async () => guild},
			channels: {cache: new Map()},
		};
		const before = getDiscordBotState();
		const resolved = await resolveDiscordDmChannel(client as never, guildId, userId);
		expect('error' in resolved).toBe(true);
		if ('error' in resolved) {
			expect(resolved.retryAfterMs).toBe(30_000);
			expect(resolved.retryAfterGlobal).toBe(true);
		}
		const after = getDiscordBotState();
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
		expect(after.dmResolveLastFailureStage).toBe('create-dm');
	});
});

describe('global 429 propagation to send paths + notification DM send', () => {
	const guildA = '111111111111111111';
	const guildB = '444444444444444444';
	const userId = '222222222222222222';
	const global429 = () => Object.assign(new Error('You are being rate limited.'), {
		status: 429, retryAfter: 30_000, rawError: {global: true, retry_after: 30},
	});
	beforeEach(() => { disconnectDiscordBot(); });
	afterEach(() => { vi.useRealTimers(); disconnectDiscordBot(); });
	function dmMember(sent: Array<string>, sendImpl?: () => Promise<{id: string}>) {
		return {
			id: userId,
			async createDM() {
				return {
					id: '333333333333333333', type: 1, recipientId: userId,
					async send(content: string) {
						if (sendImpl) return sendImpl();
						sent.push(content);
						return {id: '555555555555555555'};
					},
				};
			},
		};
	}
	function guildWith(id: string, member: unknown, fetchMember?: () => Promise<unknown>) {
		return {
			id, name: 'guild',
			members: {
				cache: new Map(member == null ? [] : [[userId, member]]),
				fetch: fetchMember ?? (async () => member),
			},
			channels: {cache: new Map()},
		};
	}
	function clientWith(guilds: Array<ReturnType<typeof guildWith>>) {
		return {
			guilds: {
				cache: new Map(guilds.map((g) => [g.id, g])),
				fetch: async (id: string) => guilds.find((g) => g.id === id),
			},
			channels: {cache: new Map()},
		};
	}
	// Send cooldown is module state: jump the clock past it.
	let clockMs = Date.now();
	function passCooldown(): void {
		clockMs += 20_000;
		vi.useFakeTimers();
		vi.setSystemTime(clockMs);
	}

	it('notification DM (no guild) sends via shared-guild probe, one attempt one success', async () => {
		passCooldown();
		const sent: Array<string> = [];
		const client = clientWith([guildWith(guildB, dmMember(sent))]);
		const before = getDiscordBotState();
		const result = await sendDiscordDmViaResolvedChannel(client as never, null, userId, 'hello');
		expect(result.ok).toBe(true);
		expect(sent).toEqual(['hello']);
		const after = getDiscordBotState();
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures);
	});

	it('wrong-guild hint (10007) falls through to the shared guild instead of failing', async () => {
		passCooldown();
		const sent: Array<string> = [];
		const notMember = Object.assign(new Error('Unknown Member'), {code: 10007});
		const client = clientWith([
			guildWith(guildA, null, async () => { throw notMember; }),
			guildWith(guildB, dmMember(sent)),
		]);
		const before = getDiscordBotState();
		const result = await sendDiscordDmViaResolvedChannel(client as never, guildA, userId, 'hi');
		expect(result.ok).toBe(true);
		expect(sent).toEqual(['hi']);
		const after = getDiscordBotState();
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures);
	});

	it('DM send failure is exactly one terminal failure with its code', async () => {
		passCooldown();
		const closed = Object.assign(new Error('Cannot send messages to this user'), {code: 50007});
		const member = {id: userId, async createDM() { throw closed; }};
		const client = clientWith([guildWith(guildB, member)]);
		const before = getDiscordBotState();
		const result = await sendDiscordDmViaResolvedChannel(client as never, null, userId, 'hi');
		expect(result.ok).toBe(false);
		expect(result.error).toContain('50007');
		const after = getDiscordBotState();
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts + 1);
		expect(after.dmResolveFailures).toBe(before.dmResolveFailures + 1);
		expect(after.dmResolveSuccesses).toBe(before.dmResolveSuccesses);
	});

	it('global 429 learned from DM resolution blocks channel/DM/edit/action sends before REST', async () => {
		const guild = guildWith(guildA, null, async () => { throw global429(); });
		const client = clientWith([guild]);
		const resolved = await resolveDiscordDmChannel(client as never, null, userId);
		expect('error' in resolved && resolved.retryAfterGlobal).toBe(true);
		const before = getDiscordBotState();
		expect(before.globalRateLimitRemainingMs).toBeGreaterThan(0);

		const channelSend = await sendDiscordMessage('666666666666666666', 'hello');
		expect(channelSend.ok).toBe(false);
		expect(channelSend.error).toContain('全体レート制限');
		expect(channelSend.error).toContain('送信は行われていません');
		expect(channelSend.retryAfterGlobal).toBe(true);
		expect(channelSend.retryAfterMs).toBeGreaterThan(0);

		const dmSend = await performDiscordAction('dm-send', {userId, content: 'hello'});
		expect(dmSend.ok).toBe(false);
		expect(dmSend.error).toContain('全体レート制限');
		expect(dmSend.retryAfterGlobal).toBe(true);

		const edit = await performDiscordAction('message-edit', {
			channelId: `dm:${userId}`, messageId: '777777777777777777', content: 'edited',
		});
		expect(edit.ok).toBe(false);
		expect(edit.error).toContain('全体レート制限');

		const kick = await performDiscordAction('member-kick', {guildId: guildA, memberId: userId});
		expect(kick.ok).toBe(false);
		expect(kick.error).toContain('全体レート制限');

		const after = getDiscordBotState();
		// Four blocked sends counted; no DM resolution attempt was
		// spent inside the wait.
		expect(after.globalRateLimitBlockedSends).toBe(before.globalRateLimitBlockedSends + 4);
		expect(after.dmResolveAttempts).toBe(before.dmResolveAttempts);

		disconnectDiscordBot();
		expect(getDiscordBotState().globalRateLimitRemainingMs).toBe(0);
		const afterClear = await sendDiscordMessage('666666666666666666', 'hello');
		expect(afterClear.error).not.toContain('全体レート制限');
	});

	it('global 429 at the DM send hop propagates to channel sends', async () => {
		passCooldown();
		const sent: Array<string> = [];
		const client = clientWith([guildWith(guildB, dmMember(sent, async () => { throw global429(); }))]);
		const result = await sendDiscordDmViaResolvedChannel(client as never, null, userId, 'hi');
		expect(result.ok).toBe(false);
		expect(result.retryAfterGlobal).toBe(true);
		expect(result.retryAfterMs).toBe(30_000);
		const before = getDiscordBotState();
		expect(before.globalRateLimitRemainingMs).toBeGreaterThan(0);
		const channelSend = await sendDiscordMessage('666666666666666666', 'hello');
		expect(channelSend.ok).toBe(false);
		expect(channelSend.retryAfterGlobal).toBe(true);
		expect(getDiscordBotState().globalRateLimitBlockedSends)
			.toBe(before.globalRateLimitBlockedSends + 1);
	});
});

describe('receive arrival hops + per-user volume (items 4/5)', () => {
	afterEach(() => { vi.useRealTimers(); setDiscordReceivePcmSink(null); setDiscordReceiving(false); });
	const arrival = (patch: Record<string, unknown> = {}) => evaluateDiscordReceiveArrival({
		receiving: true, deafened: false, udpPackets: 0, speakingStarts: 0,
		subscriptions: 0, streamDataPackets: 0, decodedPackets: 0, decodeErrors: 0,
		sinkFrames: 0, rendererSinkFrames: 0, ...patch,
	} as never);
	it('names the first broken arrival hop', () => {
		expect(arrival({receiving: false})).toBe('not-receiving');
		expect(arrival({deafened: true})).toBe('deafened');
		expect(arrival()).toBe('no-udp-packets');
		expect(arrival({udpPackets: 10})).toBe('no-speaking');
		expect(arrival({udpPackets: 10, speakingStarts: 1})).toBe('no-subscription');
		// Subscribed but no stream data: decrypt/DAVE/no-subscription loss.
		expect(arrival({udpPackets: 10, speakingStarts: 1, subscriptions: 1})).toBe('no-stream-data');
		expect(arrival({subscriptions: 1, streamDataPackets: 5, decodeErrors: 5})).toBe('decode-failing');
		expect(arrival({subscriptions: 1, streamDataPackets: 5, decodedPackets: 5})).toBe('no-sink');
		expect(arrival({decodedPackets: 5, sinkFrames: 5, rendererSinkFrames: 5})).toBe('proven');
		// Downstream evidence wins over a zeroed UDP counter
		// (library shape change must not read as no packets).
		expect(arrival({decodedPackets: 5, rendererSinkFrames: 5})).toBe('proven');
	});
	it('occupant ids exclude the Bot and other channels', () => {
		const members = [
			{id: 'bot', voice: {channelId: 'vc1'}},
			{id: 'a', voice: {channelId: 'vc1'}},
			{id: 'b', voice: {channelId: 'vc2'}},
			{id: 'c', voice: null},
		];
		expect(discordVoiceOccupantIds(members, 'vc1', 'bot')).toEqual(['a']);
		expect(discordVoiceOccupantIds(members, null, 'bot')).toEqual([]);
	});
	it('reorder resyncs at utterance onset instead of declaring the jump lost', () => {
		const buffer = new RtpReorderBuffer();
		const pkt = (seq: number) => Buffer.from([seq & 0xff]);
		buffer.push(10, pkt(10), 0);
		buffer.push(11, pkt(11), 20);
		// Silence gap, then sequence jumped by the DTX cycle:
		// released immediately, no loss declared, counted.
		const onset = buffer.push(17, pkt(17), 1000);
		expect(onset.packets).toEqual([pkt(17)]);
		expect(onset.lost).toBe(0);
		expect(onset.resynced).toBe(1);
		expect(buffer.push(18, pkt(18), 1020).packets).toEqual([pkt(18)]);
		// A jump inside an utterance still waits as reorder.
		const held = buffer.push(20, pkt(20), 1040);
		expect(held.packets).toEqual([]);
		expect(held.resynced).toBe(0);
	});
	it('per-user volume normalizes, defaults to unity, bulk-syncs valid entries only', () => {
		expect(normalizeDiscordReceiveUserVolume(150)).toBe(150);
		expect(normalizeDiscordReceiveUserVolume(999)).toBe(200);
		expect(normalizeDiscordReceiveUserVolume(-5)).toBe(0);
		expect(normalizeDiscordReceiveUserVolume(Number.NaN)).toBe(100);
		expect(normalizeDiscordReceiveUserVolume('50')).toBe(100);
		const userId = '123456789012345678';
		expect(discordReceiveUserGain(userId)).toBe(1);
		expect(setDiscordReceiveUserVolume(userId, 50)).toBe(50);
		expect(discordReceiveUserGain(userId)).toBe(0.5);
		expect(getDiscordBotState().receiveUserVolumes[userId]).toBe(50);
		// Bulk sync drops invalid ids/values, applies the rest.
		expect(setDiscordReceiveUserVolumes({[userId]: 200, bad: 10, '234567890123456789': 'x'})).toBe(1);
		expect(discordReceiveUserGain(userId)).toBe(2);
		// Back to default removes the entry.
		setDiscordReceiveUserVolume(userId, 100);
		expect(getDiscordBotState().receiveUserVolumes[userId]).toBeUndefined();
		expect(discordReceiveUserGain(userId)).toBe(1);
		// Bulk sync REPLACES: an absent entry is the persisted
		// map's way of saying 100%, so merging kept main applying
		// the old gain while the slider showed 100%. A non-map
		// reply changes nothing.
		setDiscordReceiveUserVolume(userId, 25);
		expect(setDiscordReceiveUserVolumes(null)).toBe(0);
		expect(discordReceiveUserGain(userId)).toBe(0.25);
		expect(setDiscordReceiveUserVolumes({})).toBe(0);
		expect(discordReceiveUserGain(userId)).toBe(1);
		expect(getDiscordBotState().receiveUserVolumes[userId]).toBeUndefined();
	});
	it('volume is real PCM gain before the mix (0% silent, 200% doubled)', () => {
		vi.useFakeTimers();
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		setDiscordReceiveUserVolume('vol-user', 0);
		queueReceivedPcm('vol-user', frame(0.4));
		queueReceivedPcm('vol-user', frame(0.4));
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		expect(out[0]![0]).toBe(0); // muted by volume, not display-only
		setDiscordReceiveUserVolume('vol-user', 200);
		vi.advanceTimersByTime(20);
		expect(out[1]![0]).toBeCloseTo(0.8, 6); // 0.4 * 2, pre-mix gain
		setDiscordReceiveUserVolume('vol-user', 100);
		setDiscordReceiving(false);
	});
	it('receive-user-volume action needs no guild/login and reports the gain in force', async () => {
		const userId = '345678901234567890';
		const result = await performDiscordAction('receive-user-volume', {userId, volumePercent: 25});
		expect(result.ok).toBe(true);
		expect(result.data).toEqual({userId, volumePercent: 25, gain: 0.25});
		expect(discordReceiveUserGain(userId)).toBe(0.25);
		const bad = await performDiscordAction('receive-user-volume', {volumePercent: 25});
		expect(bad.ok).toBe(false);
		setDiscordReceiveUserVolume(userId, 100);
	});
});

describe('audit B receive structural fixes', () => {
	afterEach(() => { vi.useRealTimers(); setDiscordReceivePcmSink(null); setDiscordReceiving(false); });
	const rtpPkt = (seq: number, ssrc: number) => {
		const b = Buffer.alloc(12);
		b[0] = 0x80;
		b[1] = 120;
		b.writeUInt16BE(seq, 2);
		b.writeUInt32BE(ssrc, 8);
		return b;
	};

	it('subscribe wrapper invokes the connection closure exactly once, never itself', () => {
		const before = getDiscordBotState().receiveDeliverErrors;
		const subscribed: Array<string> = [];
		trySubscribeReceiveUser('user-subscribe-wrapper', (id) => subscribed.push(id));
		expect(subscribed).toEqual(['user-subscribe-wrapper']);
		expect(getDiscordBotState().receiveDeliverErrors).toBe(before);
		// A throwing closure is contained and named exactly once;
		// a missing closure (not joined) is a silent no-op.
		trySubscribeReceiveUser('user-subscribe-wrapper', () => { throw new Error('boom'); });
		expect(getDiscordBotState().receiveDeliverErrors).toBe(before + 1);
		trySubscribeReceiveUser('user-subscribe-wrapper', null);
		expect(getDiscordBotState().receiveDeliverErrors).toBe(before + 1);
	});

	it('B1: subscribe failure is counted, backs off, and retry is deduped + generation-bound', () => {
		vi.useFakeTimers();
		const before = getDiscordBotState();
		// Not receiving: counted and tracked, no retry scheduled.
		expect(noteReceiveSubscribeFailure('user-sub-fail')).toBeNull();
		expect(receiveStreamFailureCount('user-sub-fail')).toBe(1);
		expect(getDiscordBotState().receiveSubscribeFailures)
			.toBe(before.receiveSubscribeFailures + 1);
		// Retry scheduling: one pending timer per user, fired once.
		const subscribed: Array<string> = [];
		expect(scheduleReceiveSubscribeRetry('user-sub-fail', 50, () => true, (id) => subscribed.push(id))).toBe(true);
		expect(scheduleReceiveSubscribeRetry('user-sub-fail', 50, () => true, (id) => subscribed.push(id))).toBe(false);
		expect(getDiscordBotState().receiveSubscribeRetriesScheduled)
			.toBe(before.receiveSubscribeRetriesScheduled + 1);
		vi.advanceTimersByTime(50);
		expect(subscribed).toEqual(['user-sub-fail']);
		expect(getDiscordBotState().receiveStreamResubscribes)
			.toBe(before.receiveStreamResubscribes + 1);
		// Stale generation drops itself and releases the slot.
		expect(scheduleReceiveSubscribeRetry('user-sub-fail', 50, () => false, (id) => subscribed.push(id))).toBe(true);
		vi.advanceTimersByTime(50);
		expect(subscribed).toEqual(['user-sub-fail']);
		expect(scheduleReceiveSubscribeRetry('user-sub-fail', 50, () => true, (id) => subscribed.push(id))).toBe(true);
		vi.advanceTimersByTime(50);
		expect(subscribed).toEqual(['user-sub-fail', 'user-sub-fail']);
	});

	it('B2: post-gap new epoch resyncs even with buffered packets; continuation keeps them', () => {
		const pkt = (seq: number) => Buffer.from([seq & 0xff]);
		const buffer = new RtpReorderBuffer();
		buffer.push(100, pkt(100), 0);
		buffer.push(102, pkt(102), 20); // 101 missing, buffered
		// Reconnect epoch: sequence restarted behind expected.
		// Old code dropped every new-epoch packet as late.
		const onset = buffer.push(7, pkt(7), 1000);
		expect(onset.resynced).toBe(1);
		expect(onset.packets).toEqual([pkt(7)]);
		expect(onset.droppedLate).toBe(1); // buffered 102, counted
		expect(buffer.push(8, pkt(8), 1020).packets).toEqual([pkt(8)]);
		// Continuation inside the window after a gap keeps the
		// buffered run; flush declares only the missing frame.
		const cont = new RtpReorderBuffer();
		cont.push(100, pkt(100), 0);
		cont.push(102, pkt(102), 20);
		const held = cont.push(103, pkt(103), 1000);
		expect(held.resynced).toBe(0);
		expect(held.packets).toEqual([]);
		const flushed = cont.flushExpired(1000 + RECEIVE_REORDER_WINDOW_MS);
		expect(flushed.lost).toBe(1);
		expect(flushed.packets).toEqual([pkt(102), pkt(103)]);
	});

	it('B2: reorder install and speaking handler are idempotent per receiver', () => {
		const seen: Array<number> = [];
		const receiver = {onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); }};
		const before = getDiscordBotState();
		installReceiveReorder(receiver as never);
		const wrapped = receiver.onUdpMessage;
		installReceiveReorder(receiver as never); // rejoin same receiver
		expect(receiver.onUdpMessage).toBe(wrapped);
		receiver.onUdpMessage(rtpPkt(50, 777001));
		expect(seen).toEqual([50]); // once, not through two layers
		expect(getDiscordBotState().receiveUdpPackets).toBe(before.receiveUdpPackets + 1);
		let speakingHandler: ((userId: string) => void) | null = null;
		const speakingReceiver = {
			speaking: {on: (_event: string, handler: (userId: string) => void) => { speakingHandler = handler; }},
		};
		const starts: Array<string> = [];
		expect(registerReceiveSpeakingHandler(speakingReceiver as never, (id) => starts.push(id))).toBe(true);
		expect(registerReceiveSpeakingHandler(speakingReceiver as never, (id) => starts.push(id))).toBe(false);
		speakingHandler!('user-x');
		expect(starts).toEqual(['user-x']);
	});

	it('install markers survive non-extensible foreign objects (no double wrap/register)', () => {
		// Sealed receiver: onUdpMessage is writable, adding a
		// marker property would throw after the wrap landed.
		const seen: Array<number> = [];
		const receiver = Object.seal({
			onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); },
		});
		expect(installReceiveReorder(receiver as never)).toBe(true);
		const wrapped = receiver.onUdpMessage;
		expect(installReceiveReorder(receiver as never)).toBe(true);
		expect(receiver.onUdpMessage).toBe(wrapped);
		receiver.onUdpMessage(rtpPkt(60, 777010));
		expect(seen).toEqual([60]);
		// Sealed speaking object: on() registers, marker write
		// would throw and a retry would register a second handler.
		const starts: Array<string> = [];
		let registrations = 0;
		const speakingReceiver = {
			speaking: Object.seal({
				on: (_event: string, _handler: (userId: string) => void) => { registrations += 1; },
			}),
		};
		expect(registerReceiveSpeakingHandler(speakingReceiver as never, (id) => starts.push(id))).toBe(true);
		expect(registerReceiveSpeakingHandler(speakingReceiver as never, (id) => starts.push(id))).toBe(false);
		expect(registrations).toBe(1);
		expect(hasReceiveSpeakingHandler(speakingReceiver as never)).toBe(true);
		// Sealed DAVE prototype: decrypt is writable, marker
		// write would throw and report not-installed.
		const proto = Object.seal({
			decrypt: (_packet: Buffer, _userId: string) => null,
			recoverFromInvalidTransition: (_id: number) => undefined,
		});
		expect(installDaveDecryptFix({DAVESession: {prototype: proto}})).toBe(true);
		const installedDecrypt = proto.decrypt;
		expect(installDaveDecryptFix({DAVESession: {prototype: proto}})).toBe(true);
		expect(proto.decrypt).toBe(installedDecrypt);
	});

	it('B2: reconnect boundary clears buffered epoch and counts the drop', () => {
		const seen: Array<number> = [];
		const receiver = {onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); }};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtpPkt(200, 777002));
		receiver.onUdpMessage(rtpPkt(202, 777002)); // 201 missing, held
		expect(seen).toEqual([200]);
		const before = getDiscordBotState();
		clearReceiveReorderForReconnect();
		const after = getDiscordBotState();
		expect(after.receiveReorderReconnectClears).toBe(before.receiveReorderReconnectClears + 1);
		expect(after.receiveReorderDroppedPackets).toBeGreaterThan(before.receiveReorderDroppedPackets);
		// New epoch sequence behind the old expected is accepted.
		receiver.onUdpMessage(rtpPkt(9, 777002));
		expect(seen).toEqual([200, 9]);
	});

	it('B3: deliver exception does not discard subsequent packets of the release', () => {
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => {
				const seq = msg.readUInt16BE(2);
				seen.push(seq);
				if (seq === 31) throw new Error('library handler failed');
			},
		};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtpPkt(29, 777003));
		receiver.onUdpMessage(rtpPkt(31, 777003)); // held
		receiver.onUdpMessage(rtpPkt(32, 777003)); // held
		const before = getDiscordBotState();
		receiver.onUdpMessage(rtpPkt(30, 777003)); // releases 30,31,32
		// 32 still delivered after 31 threw; released counts
		// only packets actually handed over (30 and 32).
		expect(seen).toEqual([29, 30, 31, 32]);
		const after = getDiscordBotState();
		expect(after.receiveDeliverErrors).toBe(before.receiveDeliverErrors + 1);
		expect(after.receiveUdpReleasedPackets).toBe(before.receiveUdpReleasedPackets + 2);
	});

	it('B4: declared loss inserts concealment at queue position, credited by tick PLC', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		const before = getDiscordBotState();
		queueReceivedPcm('user-loss', frame(0.25));
		queueReceivedPcm('user-loss', frame(0.5));
		vi.advanceTimersByTime(20); // plays 0.25, lastFrame set, 0.5 standing
		expect(out[0]![0]).toBeCloseTo(0.25, 6);
		// Standing depth absorbed the reorder wait: tick emitted
		// no PLC, so both lost frames are inserted, in order
		// behind the standing 0.5 frame.
		expect(queueReceiveLossConcealment('user-loss', 2)).toBe(2);
		expect(receiveSpeakerQueuedSamples('user-loss')).toBe(3 * 960 * 2);
		expect(getDiscordBotState().receiveLossConcealmentFrames)
			.toBe(before.receiveLossConcealmentFrames + 2);
		// Concealment is not decoded audio: decode hop unchanged.
		expect(getDiscordBotState().decodedPcmBytes)
			.toBe(before.decodedPcmBytes + 2 * 960 * 2 * 2);
		vi.advanceTimersByTime(20);
		expect(out[1]![0]).toBeCloseTo(0.5, 6); // standing real frame first
		vi.advanceTimersByTime(20);
		expect(out[2]![0]).toBeGreaterThan(0); // PLC decay concealment
		expect(out[2]![0]).toBeLessThanOrEqual(0.25); // head continues prev end sample, decay follows
		vi.advanceTimersByTime(20);
		expect(out[3]![0]).toBeGreaterThan(0);
		expect(out[3]![0]).toBeLessThan(out[2]![0]!); // decaying
		// Credit: queue empty, tick PLC bridges two slots; a
		// declared loss of 2 then inserts nothing (no double
		// concealment), and the next loss inserts in full.
		vi.advanceTimersByTime(40); // two tick PLC/silence frames
		expect(queueReceiveLossConcealment('user-loss', 2)).toBe(0);
		expect(queueReceiveLossConcealment('user-loss', 1)).toBe(1);
	});

	it('B6: stall schedule retains debt only to the ring prebuffer, forgives past it, counted', () => {
		expect(receiveStallSchedule(0)).toEqual({framesDue: 1, retainedDebtFrames: 0, forgivenFrames: 0});
		expect(receiveStallSchedule(160)).toEqual({framesDue: 4, retainedDebtFrames: 5, forgivenFrames: 0});
		// .95 regression: a ~400 ms main stall repaid 21 slots
		// into the 320 ms renderer ring (120 ms prebuffer,
		// 280 ms trim threshold), overflowing it and discarding
		// oldest speech (overflow 22,588 / trimmed 15,744
		// sample-frames). Retained debt is capped at the
		// prebuffer (6 frames); the rest is forgiven counted,
		// and queued speaker audio plays at realtime rate.
		expect(receiveStallSchedule(400)).toEqual({framesDue: 4, retainedDebtFrames: 6, forgivenFrames: 11});
		// 1 s stall: 51 slots due, 4 now (bundle cap), 6 retained.
		expect(receiveStallSchedule(1000)).toEqual({framesDue: 4, retainedDebtFrames: 6, forgivenFrames: 41});
		const huge = receiveStallSchedule(60_000);
		expect(huge.framesDue).toBe(4);
		expect(huge.retainedDebtFrames).toBe(RECEIVE_MAX_STALL_DEBT_FRAMES);
		expect(huge.framesDue + huge.retainedDebtFrames + huge.forgivenFrames).toBe(3001);
		// Invariant: one stall episode never repays more than
		// bundle cap + prebuffer (10 frames = 200 ms), inside
		// the ring capacity with headroom for a max chunk.
		for (const lateMs of [0, 20, 60, 100, 160, 200, 400, 1000, 60_000]) {
			const schedule = receiveStallSchedule(lateMs);
			expect(schedule.framesDue + schedule.retainedDebtFrames).toBeLessThanOrEqual(10);
		}
	});

	it('B6: tick after a stall repays bounded debt, forgives the stale excess counted', () => {
		vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
		setDiscordReceiving(false);
		let nowMs = 2_000_000;
		const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		for (let i = 0; i < 30; i++) {
			queueReceivedPcm('user-stall', new Float32Array(960 * 2).fill((i + 1) / 100));
		}
		const before = getDiscordBotState();
		nowMs += 1000; // main stall: tick due at +20 fires at +1000
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		expect(out[0]!.length).toBe(4 * 960 * 2); // per-tick bundle cap
		// Next tick is still repaying retained debt (old code
		// reset the schedule and emitted a single frame).
		nowMs += 20;
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(2);
		expect(out[1]!.length).toBe(4 * 960 * 2);
		expect(out[1]![0]).toBeCloseTo(0.05, 6); // sequential, no discard
		// Debt past the ring prebuffer is forgiven counted
		// (50 due at late 980 ms - 4 now - 6 retained), not
		// repaid into ring overflow; queued audio remains
		// for realtime playback.
		expect(getDiscordBotState().receiveStallForgivenFrames)
			.toBe(before.receiveStallForgivenFrames + 40);
		expect(getDiscordBotState().receiveCatchupExtraFrames)
			.toBeGreaterThan(before.receiveCatchupExtraFrames);
		// Deferred frames counted once, not per repayment tick.
		expect(getDiscordBotState().receiveTickDeferredFrames)
			.toBeLessThanOrEqual((before.receiveTickDeferredFrames ?? 0) + 6);
		dateSpy.mockRestore();
	});

	it('B6: reorder flush firing after a stall defers one turn for socket-queued packets', () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		let nowMs = 3_000_000;
		const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
		const seen: Array<number> = [];
		const receiver = {onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); }};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtpPkt(40, 777004));
		receiver.onUdpMessage(rtpPkt(42, 777004)); // 41 missing, flush armed
		const before = getDiscordBotState();
		nowMs += 1000; // stall: flush timer fires 920 ms late
		vi.advanceTimersByTime(80);
		// Deferred, not yet declared lost: 42 not delivered.
		expect(seen).toEqual([40]);
		expect(getDiscordBotState().receiveReorderStallFlushDeferred)
			.toBe(before.receiveReorderStallFlushDeferred + 1);
		// The missing packet was in the socket queue: it lands
		// during the defer turn and fills the gap, no loss.
		receiver.onUdpMessage(rtpPkt(41, 777004));
		expect(seen).toEqual([40, 41, 42]);
		vi.advanceTimersByTime(0);
		expect(getDiscordBotState().receivedLostPackets).toBe(before.receivedLostPackets);
		dateSpy.mockRestore();
	});
});

describe('phase-zero Discord receive critical fixes', () => {
	afterEach(() => { vi.useRealTimers(); setDiscordReceivePcmSink(null); setDiscordReceiving(false); });
	const rtpPkt = (seq: number, ssrc: number) => {
		const b = Buffer.alloc(12);
		b[0] = 0x80;
		b[1] = 120;
		b.writeUInt16BE(seq, 2);
		b.writeUInt32BE(ssrc, 8);
		return b;
	};

	it('C4: release hop classification names unknown-ssrc/unsubscribed/decrypt drops', () => {
		expect(classifyReceiveReleaseHop({userId: null, hadStream: false, receiving: true, dataAdvanced: false})).toBe('unknown-ssrc');
		expect(classifyReceiveReleaseHop({userId: 'u', hadStream: false, receiving: true, dataAdvanced: false})).toBe('unsubscribed');
		// DAVE null-drop: subscribed, receiving, no stream data.
		expect(classifyReceiveReleaseHop({userId: 'u', hadStream: true, receiving: true, dataAdvanced: false})).toBe('decrypt-dropped');
		expect(classifyReceiveReleaseHop({userId: 'u', hadStream: true, receiving: false, dataAdvanced: false})).toBe('not-receiving');
		expect(classifyReceiveReleaseHop({userId: 'u', hadStream: true, receiving: true, dataAdvanced: true})).toBe('data');
		// Wired through installReceiveReorder: unknown SSRC and
		// known-but-unsubscribed releases are counted by name,
		// not hidden inside the released total.
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); },
			ssrcMap: {get: (ssrc: number) => (ssrc === 888002 ? {userId: 'user-known'} : undefined)},
		};
		expect(installReceiveReorder(receiver as never)).toBe(true);
		const before = getDiscordBotState();
		receiver.onUdpMessage(rtpPkt(1, 888001)); // unknown SSRC
		receiver.onUdpMessage(rtpPkt(1, 888002)); // known, no subscription
		const after = getDiscordBotState();
		expect(seen).toEqual([1, 1]);
		expect(after.receiveUnknownSsrcPackets).toBe(before.receiveUnknownSsrcPackets + 1);
		expect(after.receiveUnsubscribedPackets).toBe(before.receiveUnsubscribedPackets + 1);
		expect(after.receiveDecryptDroppedPackets).toBe(before.receiveDecryptDroppedPackets);
	});

	it('C3: dead subscription streams are detected before wiring', () => {
		expect(isReceiveStreamDead(null)).toBe(true);
		expect(isReceiveStreamDead({destroyed: true})).toBe(true);
		expect(isReceiveStreamDead({closed: true})).toBe(true);
		expect(isReceiveStreamDead({readableEnded: true})).toBe(true);
		expect(isReceiveStreamDead({destroyed: false, closed: false})).toBe(false);
	});

	it('C2: signalling/connecting after ready is a reconnect epoch boundary', () => {
		expect(isReceiveReconnectBoundary('ready', 'signalling')).toBe(true);
		expect(isReceiveReconnectBoundary('ready', 'connecting')).toBe(true);
		expect(isReceiveReconnectBoundary('ready', 'disconnected')).toBe(true);
		expect(isReceiveReconnectBoundary('connecting', 'signalling')).toBe(false); // initial join
		expect(isReceiveReconnectBoundary('ready', 'ready')).toBe(false);
		expect(isReceiveReconnectBoundary('idle', 'connecting')).toBe(false);
	});

	it('C12: install/speaking wiring reports failure instead of vanishing', () => {
		expect(installReceiveReorder(undefined)).toBe(false);
		expect(installReceiveReorder({} as never)).toBe(false);
		expect(hasReceiveSpeakingHandler(undefined)).toBe(false);
		const receiver = {
			speaking: {on: (_event: string, _handler: (userId: string) => void) => undefined},
		};
		expect(hasReceiveSpeakingHandler(receiver as never)).toBe(false);
		expect(registerReceiveSpeakingHandler(receiver as never, () => undefined)).toBe(true);
		expect(hasReceiveSpeakingHandler(receiver as never)).toBe(true);
	});

	it('C7: hop counters are episode-scoped', () => {
		const receiver = {onUdpMessage: (_msg: Buffer) => undefined};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtpPkt(3, 888003));
		expect(getDiscordBotState().receiveUdpPackets).toBeGreaterThan(0);
		resetReceiveHopCounters();
		const state = getDiscordBotState();
		expect(state.receiveUdpPackets).toBe(0);
		expect(state.receiveUdpReleasedPackets).toBe(0);
		expect(state.receiveUnknownSsrcPackets).toBe(0);
		expect(state.receiveArrivalStage).toBe('not-receiving');
	});

	it('C5: tick PLC credit expires on real audio, never offsets a later loss', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		queueReceivedPcm('user-credit', frame(0.25));
		queueReceivedPcm('user-credit', frame(0.5));
		vi.advanceTimersByTime(40); // both real frames play
		vi.advanceTimersByTime(40); // two tick PLC frames: credit 2
		// Real audio resumes (jitter gap, no declared loss):
		// the credit dies with that gap.
		queueReceivedPcm('user-credit', frame(0.25));
		// A later declared loss inserts in full.
		expect(queueReceiveLossConcealment('user-credit', 1)).toBe(1);
	});

	it('C6: sink-dropped real frames are counted, not just failures', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		setDiscordReceivePcmSink(null);
		const before = getDiscordBotState();
		queueReceivedPcm('user-sinkdrop', new Float32Array(960 * 2).fill(0.5));
		queueReceivedPcm('user-sinkdrop', new Float32Array(960 * 2).fill(0.5));
		vi.advanceTimersByTime(60);
		const after = getDiscordBotState();
		expect(after.receiveSinkDroppedFrames).toBeGreaterThan(before.receiveSinkDroppedFrames);
		expect(after.receiveSinkFrames).toBe(before.receiveSinkFrames);
	});

	it('C8: speaker cap eviction is counted with its dropped samples', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false); // clear timelines from earlier tests
		setDiscordReceivePcmSink(() => undefined);
		const before = getDiscordBotState();
		for (let i = 0; i < RECEIVE_MAX_SPEAKERS + 1; i++) {
			queueReceivedPcm(`user-evict-${i}`, new Float32Array(960 * 2).fill(0.1));
		}
		const after = getDiscordBotState();
		expect(after.receiveSpeakerEvictions).toBe(before.receiveSpeakerEvictions + 1);
		expect(after.receiveQueueDroppedSamples)
			.toBeGreaterThanOrEqual(before.receiveQueueDroppedSamples + 960 * 2);
	});
});

describe('threads + voice in-chat + reply (items 7/8)', () => {
	it('active threads merge by id, gateway cache wins', () => {
		const cached = [{id: 't1', name: 'cached'}, {id: 'c1', name: 'text'}];
		const active = [{id: 't1', name: 'fetched'}, {id: 't2', name: 'thread'}];
		const merged = mergeDiscordActiveThreads(cached, active);
		expect([...merged.keys()].sort()).toEqual(['c1', 't1', 't2']);
		expect(merged.get('t1')!.name).toBe('cached');
		expect(merged.get('t2')!.name).toBe('thread');
	});
	it('thread and voice channel types classify for chat destinations', () => {
		expect(discordChannelKindForType(11)).toBe('thread');
		expect(discordChannelKindForType(12)).toBe('thread');
		expect(discordChannelKindForType(10)).toBe('thread');
		// Voice in-chat: kind voice, history/send key off the
		// channel id whether or not the Bot joined voice.
		expect(discordChannelKindForType(2)).toBe('voice');
		expect(discordChannelKindForType(13)).toBe('voice');
	});
	it('reply content validation matches post limits', () => {
		expect(discordReplyContentError('hello')).toBeNull();
		expect(discordReplyContentError('')).toContain('返信本文');
		expect(discordReplyContentError('   ')).toContain('返信本文');
		expect(discordReplyContentError(undefined)).toContain('返信本文');
		expect(discordReplyContentError('x'.repeat(2001))).toContain('2000');
	});
	it('message-reply without login is a named failure, never ok', async () => {
		const result = await performDiscordAction('message-reply', {
			guildId: '111111111111111111',
			channelId: '222222222222222222',
			messageId: '333333333333333333',
			content: 'hi',
		});
		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
	});
});

describe('Discord receive residuals: unknown-SSRC hold + Opus FEC', () => {
	afterEach(() => {
		vi.useRealTimers();
		setDiscordReceivePcmSink(null);
		setDiscordReceiving(false);
		clearReceiveFecTokens(false);
	});
	const pkt = (seq: number) => {
		const b = Buffer.alloc(12);
		b[0] = 0x80;
		b[1] = 120;
		b.writeUInt16BE(seq, 2);
		return b;
	};

	it('hold delivers in order once the mapping arrives, exactly once', () => {
		const hold = new ReceiveUnknownSsrcHold();
		expect(hold.push(111, [pkt(1), pkt(2)], 1, 1000)).toEqual({accepted: 2, dropped: 0});
		expect(hold.push(111, [pkt(3)], 0, 1020)).toEqual({accepted: 1, dropped: 0});
		expect(hold.poll(111, null, 1100).action).toBe('held');
		const {action, entry} = hold.poll(111, 'user-late', 1150);
		expect(action).toBe('deliver');
		expect(entry?.packets.map((p) => p.readUInt16BE(2))).toEqual([1, 2, 3]);
		expect(entry?.lost).toBe(1);
		expect(hold.poll(111, 'user-late', 1160).action).toBe('none');
	});

	it('hold expires unmapped and caps per-SSRC packets', () => {
		const hold = new ReceiveUnknownSsrcHold();
		hold.push(222, [pkt(1)], 2, 0);
		expect(hold.poll(222, null, RECEIVE_UNKNOWN_SSRC_HOLD_MS - 1).action).toBe('held');
		const expired = hold.poll(222, null, RECEIVE_UNKNOWN_SSRC_HOLD_MS);
		expect(expired.action).toBe('expired');
		expect(expired.entry?.lost).toBe(2);
		const many = Array.from({length: RECEIVE_UNKNOWN_SSRC_HOLD_CAP_PACKETS + 5}, (_, i) => pkt(i));
		const capped = hold.push(333, many, 0, 0);
		expect(capped.accepted).toBe(RECEIVE_UNKNOWN_SSRC_HOLD_CAP_PACKETS);
		expect(capped.dropped).toBe(5);
		expect(hold.poll(333, 'u', 10).entry?.overflowDropped).toBe(5);
	});

	it('FEC capability is the decodeFec method, absent on opusscript shape', () => {
		const opusscriptShaped = {decode: (_p: Buffer) => Buffer.alloc(0), delete: () => undefined};
		expect(opusDecoderSupportsFec(opusscriptShaped as never)).toBe(false);
		expect(tryDecodeOpusFec(opusscriptShaped as never, pkt(1)).status).toBe('unsupported');
		expect(opusDecoderSupportsFec(null)).toBe(false);
		const fecDecoder = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer) => Buffer.alloc(960 * 2 * 2, 1),
			delete: () => undefined,
		};
		expect(opusDecoderSupportsFec(fecDecoder as never)).toBe(true);
		expect(tryDecodeOpusFec(fecDecoder as never, pkt(1)).status).toBe('recovered');
		const failing = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer): Buffer => { throw new Error('bad fec'); },
			delete: () => undefined,
		};
		expect(tryDecodeOpusFec(failing as never, pkt(1)).status).toBe('failed');
	});

	it('loss plan defers only the last frame; token recovery queues PCM at the gap', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		const before = getDiscordBotState();
		const plan = planReceiveLossConcealment('user-fec', 3, true);
		expect(plan).toEqual({inserted: 2, credited: 0, deferred: 1, remaining: 3, skipped: 0});
		expect(receiveSpeakerQueuedSamples('user-fec')).toBe(2 * 960 * 2);
		armReceiveFecToken('user-fec');
		expect(hasReceiveFecToken('user-fec')).toBe(true);
		const fecDecoder = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer) => Buffer.alloc(960 * 2 * 2, 2),
			delete: () => undefined,
		};
		expect(resolveReceiveFecToken('user-fec', pkt(9), fecDecoder as never)).toBe('recovered');
		expect(receiveSpeakerQueuedSamples('user-fec')).toBe(3 * 960 * 2);
		expect(getDiscordBotState().receiveFecRecoveredFrames)
			.toBe(before.receiveFecRecoveredFrames + 1);
		expect(resolveReceiveFecToken('user-fec', pkt(10), fecDecoder as never)).toBe('none');
	});

	it('token falls back to PLC when carrier never produces data or FEC fails', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		const before = getDiscordBotState();
		planReceiveLossConcealment('user-fec-plc', 1, true);
		armReceiveFecToken('user-fec-plc');
		expect(resolveReceiveFecToken('user-fec-plc', null, null)).toBe('plc');
		expect(receiveSpeakerQueuedSamples('user-fec-plc')).toBe(960 * 2);
		planReceiveLossConcealment('user-fec-plc', 1, true);
		armReceiveFecToken('user-fec-plc');
		const failing = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer): Buffer => Buffer.alloc(0),
			delete: () => undefined,
		};
		expect(resolveReceiveFecToken('user-fec-plc', pkt(3), failing as never)).toBe('plc');
		const after = getDiscordBotState();
		expect(after.receiveFecFailedFrames).toBe(before.receiveFecFailedFrames + 1);
		expect(after.receiveFecPlcFrames).toBe(before.receiveFecPlcFrames + 2);
	});

	it('hop counters reset includes hold/FEC counters', () => {
		resetReceiveHopCounters();
		const state = getDiscordBotState();
		expect(state.receiveUnknownSsrcHeldPackets).toBe(0);
		expect(state.receiveUnknownSsrcRecoveredPackets).toBe(0);
		expect(state.receiveUnknownSsrcExpiredPackets).toBe(0);
		expect(state.receiveFecRecoveredFrames).toBe(0);
		expect(state.receiveFecUnavailableFrames).toBe(0);
	});
});

describe('Discord receive B-5 NACK ceiling + B-6 per-speaker sanitize', () => {
	afterEach(() => {
		vi.useRealTimers();
		setDiscordReceivePcmSink(null);
		setDiscordReceiving(false);
		resetReceiveHopCounters();
	});

	it('B-5: NACK is unavailable by construction and the loss ceiling is pinned to the caps', () => {
		expect(DISCORD_RECEIVE_NACK_AVAILABLE).toBe(false);
		expect(DISCORD_RECEIVE_LOSS_CEILING).toEqual({
			nackAvailable: false,
			maxReorderWaitMs: RECEIVE_REORDER_WINDOW_MAX_MS,
			maxBufferedPackets: RECEIVE_REORDER_MAX_PACKETS,
			maxLostFramesPerPacket: 3,
			queueCapFrames: RECEIVE_QUEUE_CAP_FRAMES,
			plcDecayFrames: 3,
			retainedSilenceTicks: 25,
		});
		const state = getDiscordBotState();
		expect(state.receiveNackAvailable).toBe(false);
		expect(state.receiveNackRequestsSent).toBe(0);
		// Unrecoverable = declared lost minus FEC-recovered.
		expect(state.receiveUnrecoverableLostFrames).toBe(
			Math.max(0, state.receiveDeclaredLostFrames - state.receiveFecRecoveredFrames),
		);
	});

	it('B-5: inbound RTCP-shaped packets are counted, handed to the library, never answered', () => {
		const seen: Array<number> = [];
		const receiver = {onUdpMessage: (msg: Buffer) => { seen.push(msg[1] ?? -1); }};
		installReceiveReorder(receiver as never);
		const rtcp = Buffer.alloc(32);
		rtcp[0] = 0x81; // v2, RC=1
		rtcp[1] = 201; // receiver report
		expect(isRtcpShapedPacket(rtcp)).toBe(true);
		const opus = Buffer.alloc(12);
		opus[0] = 0x80;
		opus[1] = 120;
		expect(isRtcpShapedPacket(opus)).toBe(false);
		const before = getDiscordBotState().receiveRtcpPackets;
		const rtpBefore = getDiscordBotState().lastReceiveRtpAtMs;
		receiver.onUdpMessage(rtcp);
		expect(seen).toEqual([201]); // library still receives it (and drops it)
		expect(getDiscordBotState().receiveRtcpPackets).toBe(before + 1);
		// 06 re-audit update position: RTCP must not stamp RTP
		// arrival (it masked upstream silence as flowing);
		// classified Opus RTP does.
		expect(getDiscordBotState().lastReceiveRtpAtMs).toBe(rtpBefore);
		receiver.onUdpMessage(opus);
		expect(getDiscordBotState().lastReceiveRtpAtMs).not.toBeNull();
		expect(getDiscordBotState().receiveNackRequestsSent).toBe(0);
	});

	it('B-6: sanitize zeroes non-finite, gains, clips to [-1, 1], reports pre-clip peak', () => {
		const out = sanitizeReceiveSpeakerFrame(
			new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, 0.25, -3, 0.6]),
			2,
		);
		expect([...out.samples]).toEqual([0, 0, 0.5, -1, 1]);
		expect(out.nonFiniteSamples).toBe(2);
		expect(out.clippedSamples).toBe(2);
		expect(out.peak).toBe(6);
		const muted = sanitizeReceiveSpeakerFrame(new Float32Array([Number.NaN, 5]), 0);
		expect([...muted.samples]).toEqual([0, 0]);
		expect(muted.nonFiniteSamples).toBe(1); // counted even at gain 0: no bypass
	});

	it('B-6: one anomalous speaker cannot poison or drive the mix for others', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const bad = new Float32Array(960 * 2);
		for (let i = 0; i < 960; i++) {
			bad[i * 2] = Number.NaN;
			bad[i * 2 + 1] = 5;
		}
		const good = new Float32Array(960 * 2).fill(0.25);
		queueReceivedPcm('user-bad', bad);
		queueReceivedPcm('user-bad', bad);
		queueReceivedPcm('user-good', good);
		queueReceivedPcm('user-good', good);
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(1);
		const mix = out[0]!;
		expect(mix.every((v) => Number.isFinite(v))).toBe(true);
		// Left: bad NaN isolated to 0, good speaker exact.
		expect(mix[0]).toBeCloseTo(0.25, 6);
		// Right: bad clipped to 1 before the sum, so the shared
		// soft-knee sees 1.25, not 5.25.
		expect(mix[1]).toBeGreaterThan(0.8);
		expect(mix[1]).toBeLessThan(1);
		const state = getDiscordBotState();
		expect(state.receiveSpeakerDiagnostics['user-bad']).toMatchObject({
			nonFiniteSamples: 960,
			clippedSamples: 960,
			underrunFrames: 0,
		});
		expect(state.receiveSpeakerDiagnostics['user-bad']!.peakDb).toBeCloseTo(14, 0);
		expect(state.receiveSpeakerDiagnostics['user-good']).toMatchObject({
			nonFiniteSamples: 0,
			clippedSamples: 0,
		});
		expect(state.receiveSpeakerDiagnostics['user-good']!.peakDb).toBeCloseTo(-12, 0);
		expect(state.receiveSanitizedNonFiniteSamples).toBe(960);
		expect(state.receiveSanitizedClippedSamples).toBe(960);
		// Drain + starve: per-speaker underrun frames accrue
		// for both, and PLC from the sanitized last frame
		// stays finite (no NaN re-entry via concealment).
		vi.advanceTimersByTime(20 * 6);
		const starved = getDiscordBotState();
		expect(starved.receiveSpeakerDiagnostics['user-bad']!.underrunFrames).toBeGreaterThan(0);
		expect(starved.receiveSpeakerDiagnostics['user-good']!.underrunFrames).toBeGreaterThan(0);
		expect(out.every((chunk) => chunk.every((v) => Number.isFinite(v)))).toBe(true);
	});
});

describe('Discord channel prefetch discards are counted, never silent', () => {
	it('cap, empty id and session clear count as discards; duplicates do not', () => {
		vi.useFakeTimers();
		try {
			const before = getDiscordBotState();
			prefetchDiscordGuild('');
			for (let i = 0; i < 65; i++) prefetchDiscordGuild(`guild-${i}`);
			// Already queued: dedupe, not a discard.
			prefetchDiscordGuild('guild-0');
			const queued = getDiscordBotState();
			expect(queued.prefetchQueuedCount).toBe(64);
			expect(queued.prefetchDiscardedCount).toBe(before.prefetchDiscardedCount + 2);
			// Session clear drops the queue by name instead of
			// warming the previous session's guilds later.
			disconnectDiscordBot();
			const cleared = getDiscordBotState();
			expect(cleared.prefetchQueuedCount).toBe(0);
			expect(cleared.prefetchDiscardedCount).toBe(before.prefetchDiscardedCount + 66);
			vi.advanceTimersByTime(60_000);
			expect(getDiscordBotState().prefetchFailureCount).toBe(before.prefetchFailureCount);
		} finally {
			vi.useRealTimers();
		}
	});
	it('a warming load that fails counts as a prefetch failure', async () => {
		const before = getDiscordBotState();
		// No Bot logged in: the warming load resolves {ok:false}.
		prefetchDiscordGuild('guild-prefetch-failure');
		await new Promise((resolve) => setTimeout(resolve, 50));
		const after = getDiscordBotState();
		expect(after.prefetchQueuedCount).toBe(0);
		expect(after.prefetchFailureCount).toBe(before.prefetchFailureCount + 1);
	});
});

describe('DAVE decrypt fix fail-closed', () => {
	it('not installed is a named receive block; installed clears it', () => {
		expect(discordDaveDecryptFixBlockReason(false)).toContain('DAVE');
		expect(discordDaveDecryptFixBlockReason(true)).toBeNull();
		// Shape mismatch installs nothing and reports false.
		expect(installDaveDecryptFix(null)).toBe(false);
		expect(installDaveDecryptFix({})).toBe(false);
		expect(installDaveDecryptFix({DAVESession: {prototype: {}}})).toBe(false);
	});
});

describe('Discord send intent auto-retry (audit high-8)', () => {
	it('terminal failure keeps intent, guard blocks with backoff, explicit stop clears', () => {
		vi.useFakeTimers();
		try {
			// Serve any backoff deadline retained from a prior
			// fake-clock test (deadline survives stop by design;
			// fake-clock reinstall would otherwise revive it).
			const retained = getDiscordBotState().sendRetryNotBeforeMs;
			if (retained != null) vi.setSystemTime(retained + 60_000);
			let guardOpen = false;
			setDiscordSendRetryGuard(() => guardOpen);
			// Not joined: start fails terminally but intent survives.
			const result = setDiscordSending(true);
			expect(result.ok).toBe(false);
			let state = getDiscordBotState();
			expect(state.sending).toBe(false);
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryReason).toBe('voice-not-ready');
			// Guard closed (e.g. claim disqualified): retry is
			// blocked and counted, backoff grows, intent kept.
			vi.advanceTimersByTime(1_000);
			state = getDiscordBotState();
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(1);
			vi.advanceTimersByTime(1_000);
			expect(getDiscordBotState().sendRetryAttempts).toBe(1);
			vi.advanceTimersByTime(1_000);
			expect(getDiscordBotState().sendRetryAttempts).toBe(2);
			// Gate pause keeps intent; resume re-attempts (still
			// not joined, so it fails and reschedules).
			pauseDiscordSendingForGate();
			expect(getDiscordBotState().sendingIntent).toBe(true);
			guardOpen = true;
			resumeDiscordSendingIfIntent();
			expect(getDiscordBotState().sendingIntent).toBe(true);
			// Explicit stop clears intent and cancels retry.
			setDiscordSending(false);
			state = getDiscordBotState();
			expect(state.sendingIntent).toBe(false);
			const attempts = state.sendRetryAttempts;
			vi.advanceTimersByTime(120_000);
			expect(getDiscordBotState().sendRetryAttempts).toBe(attempts);
			// Leave also clears a re-armed intent.
			setDiscordSending(true);
			expect(getDiscordBotState().sendingIntent).toBe(true);
			leaveDiscordVoice();
			expect(getDiscordBotState().sendingIntent).toBe(false);
		} finally {
			setDiscordSendRetryGuard(null);
			setDiscordSending(false);
			// Expire the retained backoff deadline: it survives
			// stop/leave by design and must not leak into the
			// next fake-clock test.
			vi.advanceTimersByTime(120_000);
			vi.useRealTimers();
		}
	});
	it('immediate resume/re-assert/pause-resume cannot bypass the backoff deadline', () => {
		vi.useFakeTimers();
		try {
			const retained = getDiscordBotState().sendRetryNotBeforeMs;
			if (retained != null) vi.setSystemTime(retained + 60_000);
			setDiscordSendRetryGuard(() => true);
			// Terminal failure (not joined): intent kept, 1 s backoff.
			expect(setDiscordSending(true).ok).toBe(false);
			let state = getDiscordBotState();
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(0);
			const notBefore = state.sendRetryNotBeforeMs;
			expect(notBefore).not.toBeNull();
			// Every immediate-restart path before the deadline:
			// resume (gate open / reconnect-ready sink), intent
			// re-assertion, gate pause+resume. None may retry,
			// reset attempts, or move the deadline.
			resumeDiscordSendingIfIntent();
			const reassert = setDiscordSending(true);
			expect(reassert.ok).toBe(false);
			if (!reassert.ok) expect(reassert.error).toContain('再試行待機中');
			pauseDiscordSendingForGate();
			resumeDiscordSendingIfIntent();
			vi.advanceTimersByTime(999);
			resumeDiscordSendingIfIntent();
			expect(setDiscordSending(true).ok).toBe(false);
			state = getDiscordBotState();
			expect(state.sending).toBe(false);
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(0);
			expect(state.sendRetryNotBeforeMs).toBe(notBefore);
			// Deadline served: the retry runs (fails again, not
			// joined), counts one attempt, backs off to 2 s.
			// (+2 ms: fake-timer clock and Date.now can skew 1 ms.)
			vi.advanceTimersByTime(2);
			state = getDiscordBotState();
			expect(state.sendRetryAttempts).toBe(1);
			expect(state.sendRetryReason).toBe('voice-not-ready');
			expect(state.sendRetryNotBeforeMs).toBeGreaterThanOrEqual((notBefore ?? 0) + 2_000);
			expect(state.sendRetryNotBeforeMs).toBeLessThanOrEqual((notBefore ?? 0) + 2_002);
			// Pause cancels only the timer; resuming after the
			// deadline is the due retry and counts as an attempt.
			pauseDiscordSendingForGate();
			vi.advanceTimersByTime(2_002);
			expect(getDiscordBotState().sendRetryAttempts).toBe(1);
			resumeDiscordSendingIfIntent();
			state = getDiscordBotState();
			expect(state.sendRetryAttempts).toBe(2);
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryNotBeforeMs).toBeGreaterThanOrEqual((notBefore ?? 0) + 2_000 + 4_000);
			expect(state.sendRetryNotBeforeMs).toBeLessThanOrEqual((notBefore ?? 0) + 2_004 + 4_000);
		} finally {
			setDiscordSendRetryGuard(null);
			setDiscordSending(false);
			vi.advanceTimersByTime(120_000);
			vi.useRealTimers();
		}
	});
	it('intent end stops retries; off/on churn still serves the backoff', () => {
		vi.useFakeTimers();
		try {
			const retained = getDiscordBotState().sendRetryNotBeforeMs;
			if (retained != null) vi.setSystemTime(retained + 60_000);
			setDiscordSendRetryGuard(() => true);
			expect(setDiscordSending(true).ok).toBe(false);
			const notBefore = getDiscordBotState().sendRetryNotBeforeMs;
			expect(notBefore).not.toBeNull();
			// Explicit stop ends intent: no retry at/after deadline.
			setDiscordSending(false);
			expect(getDiscordBotState().sendingIntent).toBe(false);
			vi.advanceTimersByTime(500);
			// Off/on before the deadline cannot defeat it.
			const restart = setDiscordSending(true);
			expect(restart.ok).toBe(false);
			let state = getDiscordBotState();
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(0);
			expect(state.sendRetryNotBeforeMs).toBe(notBefore);
			// Ending intent again before the deadline: the
			// deadline passing retries nothing.
			setDiscordSending(false);
			vi.advanceTimersByTime(120_000);
			state = getDiscordBotState();
			expect(state.sendingIntent).toBe(false);
			expect(state.sendRetryAttempts).toBe(0);
			// Fresh intent after the backoff was served starts
			// immediately (and fails terminally again here).
			expect(setDiscordSending(true).ok).toBe(false);
			state = getDiscordBotState();
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryReason).toBe('voice-not-ready');
			expect(state.sendRetryAttempts).toBe(0);
		} finally {
			setDiscordSendRetryGuard(null);
			setDiscordSending(false);
			vi.advanceTimersByTime(120_000);
			vi.useRealTimers();
		}
	});
	it('gate-ack failure keeps intent, retries capped-backoff only after ack proven', () => {
		vi.useFakeTimers();
		try {
			const retained = getDiscordBotState().sendRetryNotBeforeMs;
			if (retained != null) vi.setSystemTime(retained + 60_000);
			// StudioIpc guard shape: gate open + ack proven +
			// claim not disqualified. Here the ack latch is
			// the failing term; a disqualified claim blocks
			// identically and is never released by retry.
			let ackProven = false;
			setDiscordSendRetryGuard(() => ackProven);
			setDiscordSending(false);
			expect(getDiscordBotState().sendingIntent).toBe(false);
			// Explicit start attempt while the ack latch is
			// failed: sending stays fail-closed, but the
			// intent is recorded instead of erased.
			pauseDiscordSendingForGateAckFailure();
			let state = getDiscordBotState();
			expect(state.sending).toBe(false);
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryReason).toBe('gate-ack-failed');
			expect(state.sendRetryAttempts).toBe(0);
			const notBefore = state.sendRetryNotBeforeMs;
			expect(notBefore).not.toBeNull();
			// Repeated ack failure, resume and re-assertion
			// before the deadline move nothing: earliest
			// deadline wins, attempts untouched.
			pauseDiscordSendingForGateAckFailure();
			resumeDiscordSendingIfIntent();
			expect(setDiscordSending(true).ok).toBe(false);
			vi.advanceTimersByTime(999);
			state = getDiscordBotState();
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(0);
			expect(state.sendRetryNotBeforeMs).toBe(notBefore);
			// Deadline served but ack still unproven: the
			// guard blocks the restart, counts it, and the
			// backoff grows (1s -> 2s -> 4s) with intent kept.
			vi.advanceTimersByTime(2);
			state = getDiscordBotState();
			expect(state.sending).toBe(false);
			expect(state.sendingIntent).toBe(true);
			expect(state.sendRetryAttempts).toBe(1);
			expect(state.sendRetryReason).toBe('gate-ack-failed');
			vi.advanceTimersByTime(2_000);
			state = getDiscordBotState();
			expect(state.sendRetryAttempts).toBe(2);
			expect(state.sendingIntent).toBe(true);
			// Ack proven again: no restart before the served
			// deadline, then the retry runs (fails here only
			// because not joined) and reschedules capped.
			ackProven = true;
			vi.advanceTimersByTime(3_900);
			expect(getDiscordBotState().sendRetryAttempts).toBe(2);
			vi.advanceTimersByTime(200);
			state = getDiscordBotState();
			expect(state.sendRetryAttempts).toBe(3);
			expect(state.sendRetryReason).toBe('voice-not-ready');
			expect(state.sendingIntent).toBe(true);
			// Only explicit stop ends the intent; no retry
			// runs afterwards however long the clock runs.
			setDiscordSending(false);
			expect(getDiscordBotState().sendingIntent).toBe(false);
			vi.advanceTimersByTime(120_000);
			expect(getDiscordBotState().sendRetryAttempts).toBe(3);
			// Leave likewise ends a re-armed intent.
			pauseDiscordSendingForGateAckFailure();
			expect(getDiscordBotState().sendingIntent).toBe(true);
			leaveDiscordVoice();
			expect(getDiscordBotState().sendingIntent).toBe(false);
		} finally {
			setDiscordSendRetryGuard(null);
			setDiscordSending(false);
			vi.advanceTimersByTime(120_000);
			vi.useRealTimers();
		}
	});
});

describe('Discord PLC separation counters (audit mid-13)', () => {
	it('tick PLC, tail, and declared-loss PLC sum to the heading', () => {
		vi.useFakeTimers();
		try {
			setDiscordReceiving(false);
			resetReceiveHopCounters();
			setDiscordReceivePcmSink(() => {});
			const frame = new Float32Array(960 * 2).fill(0.25);
			queueReceivedPcm('user-plc-tail', frame);
			queueReceivedPcm('user-plc-tail', frame);
			vi.advanceTimersByTime(20 * 5); // 2 real + 3 tick PLC
			let state = getDiscordBotState();
			expect(state.receiveTickPlcFrames).toBe(3);
			expect(state.receiveTickPlcTailFrames).toBe(1);
			expect(state.receiveDeclaredLossPlcFrames).toBe(0);
			expect(state.receivedPlcFrames).toBe(3);
			expect(queueReceiveLossConcealment('user-plc-declared', 2)).toBe(2);
			state = getDiscordBotState();
			expect(state.receiveDeclaredLossPlcFrames).toBe(2);
			expect(state.receivedPlcFrames)
				.toBe(state.receiveTickPlcFrames + (state.receiveDeclaredLossPlcFrames ?? 0));
		} finally {
			setDiscordReceiving(false);
			vi.useRealTimers();
		}
	});
});

describe('production join receive wiring (audit: subscribe closure + decoder rebuild)', () => {
	// Only the library/network boundary is faked (discord.js
	// client caches, @discordjs/voice connection/receiver).
	// joinDiscordVoice itself, the receive closure it
	// installs, trySubscribeReceiveUser's default argument,
	// the stream handlers and every counter are production.
	// The earlier wrapper test injected a closure, so a
	// self-recursive default, a null default or a join that
	// never installed the closure all stayed green.
	const GUILD = '111111111111111111';
	const CHANNEL = '222222222222222222';
	const BOT = '333333333333333333';
	type Handler = (...args: Array<never>) => void;
	interface FakeStream {
		handlers: Map<string, Handler>;
		on(event: string, handler: Handler): void;
		destroy(): void;
		destroyed: boolean;
	}
	function makeVoiceFakes(occupants: Array<string>) {
		const subscriptions: Array<{userId: string; options: unknown; stream: FakeStream}> = [];
		const speakingHandlers = new Map<string, Handler>();
		const connectionHandlers = new Map<string, Handler>();
		const gatewayHandlers = new Map<string, Handler>();
		const speakingUsers = new Map<string, number>();
		const originalUdp = (_msg: Buffer): void => undefined;
		const receiver = {
			speaking: {
				on: (event: string, handler: Handler) => { speakingHandlers.set(event, handler); },
				users: speakingUsers,
			},
			subscribe: (userId: string, options?: unknown) => {
				const stream: FakeStream = {
					handlers: new Map(),
					on(event, handler) { this.handlers.set(event, handler); },
					destroy() { this.destroyed = true; },
					destroyed: false,
				};
				subscriptions.push({userId, options, stream});
				return stream;
			},
			onUdpMessage: originalUdp as (msg: Buffer) => void,
			ssrcMap: {get: (_ssrc: number) => undefined},
		};
		const connection = {
			destroy: () => undefined,
			subscribe: (_player: unknown) => undefined,
			receiver,
			state: {status: 'ready', networking: {state: {connectionData: {packetsPlayed: 0}}}},
			on: (event: string, handler: Handler) => { connectionHandlers.set(event, handler); },
		};
		class FakeDaveSession {
			decrypt(): Buffer { throw new Error('upstream decrypt'); }
			recoverFromInvalidTransition(): void { /* library */ }
		}
		const originalDecrypt = FakeDaveSession.prototype.decrypt;
		const voiceLib: Record<string, unknown> = {
			version: DISCORD_VOICE_PINNED_VERSION,
			DAVESession: FakeDaveSession,
			joinVoiceChannel: () => connection,
			createAudioPlayer: () => ({
				play: () => undefined, stop: () => undefined,
				pause: () => true, unpause: () => true,
				state: {status: 'idle'}, on: () => undefined,
			}),
			createAudioResource: () => ({}),
			StreamType: {Raw: 'raw'},
			NoSubscriberBehavior: {Play: 'play'},
			VoiceConnectionStatus: {Ready: 'ready', Signalling: 'signalling', Connecting: 'connecting'},
			entersState: async () => undefined,
			generateDependencyReport: () => '',
		};
		const me = {id: BOT, voice: {channelId: CHANNEL}};
		const members = new Map<string, unknown>([[BOT, me]]);
		for (const id of occupants) members.set(id, {id, voice: {channelId: CHANNEL}});
		const channel = {
			id: CHANNEL, name: 'vc', type: 2,
			permissionsFor: () => ({has: (perm: string) => ['ViewChannel', 'Connect', 'Speak'].includes(perm)}),
		};
		const guild = {
			id: GUILD, name: 'g', voiceAdapterCreator: () => undefined,
			channels: {cache: new Map([[CHANNEL, channel]]), fetch: async () => channel},
			members: {cache: members, me, fetch: async () => me},
			roles: {cache: new Map(), fetch: async () => new Map()},
			emojis: {cache: new Map()},
			scheduledEvents: {cache: new Map(), fetch: async () => undefined},
		};
		const client = {
			user: {id: BOT, username: 'bot'},
			guilds: {cache: new Map([[GUILD, guild]]), fetch: async () => guild},
			channels: {cache: new Map(), fetch: async () => null},
			on: (event: string, handler: Handler) => { gatewayHandlers.set(event, handler); },
			login: async () => '', destroy: async () => undefined,
		};
		const emit = (stream: FakeStream, event: string, chunk?: Buffer): void => {
			(stream.handlers.get(event) as ((c?: Buffer) => void) | undefined)?.(chunk);
		};
		return {
			client, voiceLib, receiver, originalUdp, originalDecrypt,
			daveProto: FakeDaveSession.prototype, subscriptions,
			speakingHandlers, connectionHandlers, gatewayHandlers, speakingUsers, emit,
			subscribedIds: () => subscriptions.map((entry) => entry.userId),
			latestStream: (userId: string) => [...subscriptions].reverse().find((e) => e.userId === userId)!.stream,
		};
	}
	afterEach(() => {
		leaveDiscordVoice();
		installDiscordVoiceLoginStateForTests(null);
		setDiscordReceivePcmSink(null);
		vi.useRealTimers();
	});

	it('join installs the closure: occupants, speaking, gateway, reconnect and stream recovery all subscribe through it', async () => {
		const f = makeVoiceFakes(['user-join-a']);
		// No decoder ctor: join imports the shipped opusscript
		// and runs its PLC probe itself.
		installDiscordVoiceLoginStateForTests({client: f.client as never, voiceLib: f.voiceLib, opusDecoderCtor: null});
		setDiscordReceivePcmSink(() => true);
		const joined = await joinDiscordVoice(GUILD, CHANNEL);
		expect(joined.ok).toBe(true);
		// subscribe(3) audit: subscriptions alone do not prove
		// the wrapper stayed clean -- the self-recursive
		// trySubscribeReceiveUser swallowed its RangeError in
		// its own catch, whose ONLY trace was
		// receiveDeliverErrors moving. The episode counters
		// reset at join/enable, so every subscribe path below
		// (occupants, speaking-start, gateway voice-state,
		// reconnect ready edge, stream recovery, post-leave
		// default) must leave it at exactly zero. Checked
		// BEFORE each subscribed-ids assert so a recursion
		// regression fails on this term, not a later one.
		const expectNoDeliverErrors = (): void => {
			expect(getDiscordBotState().receiveDeliverErrors).toBe(0);
		};
		expectNoDeliverErrors();
		// Auto-receive subscribed the occupant through
		// trySubscribeReceiveUser(userId) with NO second
		// argument: the default is the closure join installed.
		expect(f.subscribedIds()).toEqual(['user-join-a']);
		expect(f.subscriptions[0]!.options).toEqual({end: {behavior: 0}});
		let state = getDiscordBotState();
		expect(state.receiving).toBe(true);
		expect(state.receiveSubscriptions).toBe(1);
		expect(state.receiveOpusPlcCapable).toBe(true); // real opusscript, probed at join
		expect(f.daveProto.decrypt).not.toBe(f.originalDecrypt); // DAVE fix installed at join
		expect(f.receiver.onUdpMessage).not.toBe(f.originalUdp); // reorder wrapped at join
		const udpBefore = state.receiveUdpPackets;
		const rtp = Buffer.alloc(12);
		rtp[0] = 0x80; rtp[1] = 120; rtp.writeUInt16BE(50, 2); rtp.writeUInt32BE(777099, 8);
		f.receiver.onUdpMessage(rtp);
		expect(getDiscordBotState().receiveUdpPackets).toBe(udpBefore + 1);
		// Real stream data handler + real decoder: a DAVE
		// silence frame decodes and queues.
		f.emit(f.latestStream('user-join-a'), 'data', Buffer.from([248, 255, 254]));
		state = getDiscordBotState();
		expect(state.decodedPackets).toBe(1);
		expect(state.receiveDecodeFailedPackets).toBe(0);
		// Default argument again, deduped by the closure guard.
		trySubscribeReceiveUser('user-join-a');
		expect(f.subscribedIds()).toEqual(['user-join-a']);
		// Speaking-start handler join registered (not injected).
		(f.speakingHandlers.get('start') as (id: string) => void)('user-join-b');
		expectNoDeliverErrors();
		expect(f.subscribedIds()).toEqual(['user-join-a', 'user-join-b']);
		// Gateway voiceStateUpdate newcomer (production handler;
		// only its login call site is outside this seam).
		(f.gatewayHandlers.get('voiceStateUpdate') as (o: unknown, n: unknown) => void)(
			{channelId: CHANNEL},
			{id: 'user-join-c', channelId: CHANNEL, member: {user: {id: 'user-join-c'}}},
		);
		expectNoDeliverErrors();
		expect(f.subscribedIds()).toEqual(['user-join-a', 'user-join-b', 'user-join-c']);
		// Reconnect cycle: signalling boundary, then the ready
		// edge resubscribes speaking users + occupants (deduped).
		f.speakingUsers.set('user-join-d', Date.now());
		const stateChange = f.connectionHandlers.get('stateChange') as (o: unknown, n: unknown) => void;
		stateChange({status: 'ready'}, {status: 'signalling'});
		stateChange({status: 'signalling'}, {status: 'ready'});
		expectNoDeliverErrors();
		expect(f.subscribedIds()).toEqual(['user-join-a', 'user-join-b', 'user-join-c', 'user-join-d']);
		// Stream recovery through the closure's own
		// generation-bound scheduleResubscribe: error and
		// close retry with backoff, a clean end while silent
		// does not (the next speaking-start does).
		vi.useFakeTimers();
		f.emit(f.latestStream('user-join-b'), 'error');
		vi.advanceTimersByTime(50);
		expect(f.subscribedIds().at(-1)).toBe('user-join-b');
		f.emit(f.latestStream('user-join-c'), 'close');
		vi.advanceTimersByTime(50);
		expect(f.subscribedIds().at(-1)).toBe('user-join-c');
		f.speakingUsers.delete('user-join-d');
		const countBeforeEnd = f.subscriptions.length;
		f.emit(f.latestStream('user-join-d'), 'end');
		vi.advanceTimersByTime(5_000);
		expect(f.subscriptions).toHaveLength(countBeforeEnd);
		(f.speakingHandlers.get('start') as (id: string) => void)('user-join-d');
		expectNoDeliverErrors();
		expect(f.subscribedIds().at(-1)).toBe('user-join-d');
		// Leave tears the closure down: the default-argument
		// path subscribes nobody afterwards.
		leaveDiscordVoice();
		const countAfterLeave = f.subscriptions.length;
		trySubscribeReceiveUser('user-join-e');
		expectNoDeliverErrors();
		expect(f.subscriptions).toHaveLength(countAfterLeave);
	});

	it('decoder rebuild: 50 decode throws (queue failure between) drop the instance, next packet rebuilds counted', async () => {
		interface FakeDecoder {deleted: boolean; decode(packet: Buffer): Buffer; delete(): void}
		const instances: Array<FakeDecoder> = [];
		class ScriptedDecoder implements FakeDecoder {
			deleted = false;
			constructor() { instances.push(this); }
			decode(packet: Buffer): Buffer {
				if (packet[0] === 0xff) throw new Error('Decode error: Invalid packet');
				if (packet[0] === 0xfe) {
					// Decodes, but conversion throws: queue failure.
					return {length: 4, readInt16LE: () => { throw new Error('bad pcm'); }} as unknown as Buffer;
				}
				return Buffer.alloc(3840);
			}
			delete(): void { this.deleted = true; }
		}
		const f = makeVoiceFakes(['user-rebuild-a']);
		installDiscordVoiceLoginStateForTests({
			client: f.client as never, voiceLib: f.voiceLib,
			opusDecoderCtor: ScriptedDecoder as never,
		});
		setDiscordReceivePcmSink(() => true);
		expect((await joinDiscordVoice(GUILD, CHANNEL)).ok).toBe(true);
		const stream = f.latestStream('user-rebuild-a');
		const bad = Buffer.from([0xff]);
		const queueBad = Buffer.from([0xfe]);
		const good = Buffer.from([0xf8, 0xff, 0xfe]);
		for (let i = 0; i < 49; i++) f.emit(stream, 'data', bad);
		f.emit(stream, 'data', queueBad); // decode ok, queue throws: streak must NOT reset
		let state = getDiscordBotState();
		expect(state.receiveQueueFailedPackets).toBe(1);
		expect(instances).toHaveLength(1);
		expect(instances[0]!.deleted).toBe(false);
		f.emit(stream, 'data', bad); // 50th throw with nothing queued between
		expect(instances[0]!.deleted).toBe(true);
		f.emit(stream, 'data', good); // next packet rebuilds and queues
		state = getDiscordBotState();
		expect(instances).toHaveLength(2);
		expect(state.receiveDecoderRebuilds).toBe(1);
		expect(state.receiveDecoderRebuildFailures).toBe(0);
		expect(state.receiveDecodeFailedPackets).toBe(50);
		// A queued packet DOES reset the streak: 49 + good + 49
		// throws never drop the rebuilt instance.
		for (let i = 0; i < 49; i++) f.emit(stream, 'data', bad);
		f.emit(stream, 'data', good);
		for (let i = 0; i < 49; i++) f.emit(stream, 'data', bad);
		expect(instances[1]!.deleted).toBe(false);
		expect(getDiscordBotState().receiveDecoderRebuilds).toBe(1);
	});

	it('decoder rebuild failure is named and bounded to one attempt per second', async () => {
		let constructions = 0;
		class FlakyDecoder {
			constructor() {
				constructions += 1;
				if (constructions === 2) throw new Error('memory access out of bounds');
			}
			decode(packet: Buffer): Buffer {
				if (packet[0] === 0xff) throw new Error('Decode error: Invalid packet');
				return Buffer.alloc(3840);
			}
			delete(): void { /* gone */ }
		}
		const f = makeVoiceFakes(['user-rebuild-b']);
		installDiscordVoiceLoginStateForTests({
			client: f.client as never, voiceLib: f.voiceLib,
			opusDecoderCtor: FlakyDecoder as never,
		});
		setDiscordReceivePcmSink(() => true);
		expect((await joinDiscordVoice(GUILD, CHANNEL)).ok).toBe(true);
		const stream = f.latestStream('user-rebuild-b');
		vi.useFakeTimers();
		for (let i = 0; i < 50; i++) f.emit(stream, 'data', Buffer.from([0xff]));
		f.emit(stream, 'data', Buffer.from([0xf8])); // rebuild throws
		let state = getDiscordBotState();
		expect(constructions).toBe(2);
		expect(state.receiveDecoderRebuildFailures).toBe(1);
		expect(state.receiveDecoderRebuilds).toBe(0);
		expect(state.receiveDataNoDecoderPackets).toBe(1);
		f.emit(stream, 'data', Buffer.from([0xf8])); // inside 1 s: no new attempt
		expect(constructions).toBe(2);
		expect(getDiscordBotState().receiveDataNoDecoderPackets).toBe(2);
		vi.advanceTimersByTime(1_000);
		f.emit(stream, 'data', Buffer.from([0xf8])); // retry succeeds and queues
		state = getDiscordBotState();
		expect(constructions).toBe(3);
		expect(state.receiveDecoderRebuilds).toBe(1);
		expect(state.decodedPackets).toBe(1);
	});

	it('connection destroyed tears receive down like leave: no idle+receiving, no dead stream, intent ends, backoff kept', async () => {
		const f = makeVoiceFakes(['user-destroyed-a', 'user-destroyed-b']);
		installDiscordVoiceLoginStateForTests({client: f.client as never, voiceLib: f.voiceLib, opusDecoderCtor: null});
		setDiscordReceivePcmSink(() => true);
		expect((await joinDiscordVoice(GUILD, CHANNEL)).ok).toBe(true);
		expect(f.subscribedIds()).toEqual(['user-destroyed-a', 'user-destroyed-b']);
		// Episode evidence + dead-connection state that used to
		// survive destroyed: a decoded packet, a DAVE
		// transition and the Bot's own mute flag (gateway).
		f.emit(f.latestStream('user-destroyed-a'), 'data', Buffer.from([248, 255, 254]));
		(f.connectionHandlers.get('transitioned') as (id: number) => void)(7);
		(f.gatewayHandlers.get('voiceStateUpdate') as (o: unknown, n: unknown) => void)(
			{channelId: CHANNEL},
			{id: BOT, channelId: CHANNEL, selfMute: true, member: {user: {id: BOT}}},
		);
		let state = getDiscordBotState();
		expect(state.receiving).toBe(true);
		expect(state.decodedPackets).toBe(1);
		expect(state.daveTransitionId).toBe(7);
		expect(state.botSelfMute).toBe(true);
		vi.useFakeTimers();
		// A pending resubscribe (stream error, 50 ms backoff) and
		// a pending send backoff with live intent (gate-ack
		// failure) both ride into the destroy.
		f.emit(f.latestStream('user-destroyed-b'), 'error');
		pauseDiscordSendingForGateAckFailure();
		state = getDiscordBotState();
		expect(state.sendingIntent).toBe(true);
		expect(state.sendRetryNotBeforeMs).not.toBeNull();
		const backoffDeadline = state.sendRetryNotBeforeMs;
		const retryAttempts = state.sendRetryAttempts;
		const streamErrors = state.receiveStreamErrors;
		const decodeErrors = state.decodeErrors;
		const subscriptionsBefore = f.subscriptions.length;
		const stateChange = f.connectionHandlers.get('stateChange') as (o: unknown, n: unknown) => void;
		stateChange({status: 'ready'}, {status: 'destroyed'});
		state = getDiscordBotState();
		// The inconsistency itself: terminal idle must not claim
		// receiving, and the surviving speaker stream is
		// destroyed, not left dead in the map.
		expect(state.voiceStatus).toBe('idle');
		expect(state.receiving).toBe(false);
		expect(f.latestStream('user-destroyed-a').destroyed).toBe(true);
		expect(state.voiceGuildId).toBeNull();
		expect(state.voiceChannelId).toBeNull();
		expect(state.connectionStatus).toBe('none');
		expect(state.daveTransitionId).toBeNull();
		expect(state.daveTransitionedAtMs).toBeNull();
		expect(state.botSelfMute).toBe(false);
		expect(state.botSelfDeaf).toBe(false);
		expect(state.botServerMute).toBe(false);
		expect(state.botServerDeaf).toBe(false);
		// Existing send rule unchanged: destroyed ends intent and
		// actual sending, but the recorded backoff deadline is
		// NOT reset (timer cancelled only), so a destroy cannot
		// shorten the wait.
		expect(state.sending).toBe(false);
		expect(state.sendingIntent).toBe(false);
		expect(state.sendRetryNotBeforeMs).toBe(backoffDeadline);
		// Evidence retention, as on leave: hop counters survive
		// for the debug copy, proof reads idle while not receiving.
		expect(state.decodedPackets).toBe(1);
		expect(state.receivePlaybackProof).toBe('idle');
		// Map really cleared, not merely destroy()ed: a late
		// library error/close on the dead stream fails the
		// identity guard and moves no counter (a residual entry
		// would count both).
		f.emit(f.latestStream('user-destroyed-a'), 'error');
		f.emit(f.latestStream('user-destroyed-a'), 'close');
		state = getDiscordBotState();
		expect(state.receiveStreamErrors).toBe(streamErrors);
		expect(state.decodeErrors).toBe(decodeErrors);
		// Nothing resurrects the episode: speaking-start and the
		// default-argument subscribe path subscribe nobody, the
		// pending resubscribe timer dies by generation, and the
		// cancelled send-retry timer never fires an attempt.
		(f.speakingHandlers.get('start') as (id: string) => void)('user-destroyed-c');
		trySubscribeReceiveUser('user-destroyed-c');
		vi.advanceTimersByTime(60_000);
		expect(f.subscriptions).toHaveLength(subscriptionsBefore);
		state = getDiscordBotState();
		expect(state.sending).toBe(false);
		expect(state.sendRetryAttempts).toBe(retryAttempts);
		expect(state.receiving).toBe(false);
	});
});

describe('.94 receive DTX silence fade + stall classification', () => {
	it('tick concealment fades to silence, never repeats waveform', () => {
		const last = new Float32Array(960 * 2).fill(0.5);
		const faded = silenceFadeFrame(last, 0);
		expect(faded.length).toBe(960 * 2);
		expect(Math.abs(faded[0] ?? 0)).toBeGreaterThan(0.4);
		// After the 5 ms fade the frame is exact silence,
		// unlike plcFrame which repeats the waveform.
		expect(faded[480]).toBe(0);
		expect(faded[1919]).toBe(0);
		expect(silenceFadeFrame(last, 1).every((v) => v === 0)).toBe(true);
		expect(silenceFadeFrame(null, 0).every((v) => v === 0)).toBe(true);
		const plc = plcFrame(last, 0);
		expect(plc[480]).not.toBe(0);
	});
	it('classifies upstream silence vs subscription death vs wedges', () => {
		const base = {
			receiving: true,
			lastRtpAgeMs: 216_000,
			lastTickAgeMs: 10,
			lastSinkAgeMs: 216_000,
			subscriptionsActive: 1,
			speakingUsers: 0,
		};
		// .94d shape: tick alive (keepalive advanced), RTP/sink
		// frozen, nobody speaking => upstream silence.
		expect(classifyReceiveStall(base)).toBe('upstream-silence');
		expect(classifyReceiveStall({...base, speakingUsers: 1})).toBe(
			'subscription-or-udp-dead',
		);
		expect(classifyReceiveStall({...base, subscriptionsActive: 0})).toBe(
			'no-subscription',
		);
		expect(classifyReceiveStall({...base, lastTickAgeMs: 60_000})).toBe('tick-wedge');
		expect(
			classifyReceiveStall({...base, lastRtpAgeMs: 10, lastSinkAgeMs: 60_000}),
		).toBe('sink-wedge');
		expect(
			classifyReceiveStall({...base, lastRtpAgeMs: 10, lastSinkAgeMs: 10}),
		).toBe('flowing');
		expect(classifyReceiveStall({...base, receiving: false})).toBe('not-receiving');
		// Null ages are not-yet, never proof of wedge/flowing/silence.
		expect(classifyReceiveStall({...base, lastTickAgeMs: null})).toBe('tick-not-started');
		expect(
			classifyReceiveStall({...base, lastRtpAgeMs: 10, lastSinkAgeMs: null}),
		).toBe('sink-not-started');
		expect(classifyReceiveStall({...base, lastRtpAgeMs: null})).toBe('no-rtp-yet');
		expect(
			classifyReceiveStall({...base, lastRtpAgeMs: null, speakingUsers: 1}),
		).toBe('subscription-or-udp-dead');
	});
});
