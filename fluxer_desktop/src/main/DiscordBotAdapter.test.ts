// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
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
	discordChannelGuildMismatch,
	discordSendBacklogDropBytes,
	discordSendPrimeBytes,
	evaluateDiscordSendProof,
	discordJoinRemainingMs,
	leaveDiscordVoice,
	DISCORD_INTENT_STAGES,
	DISCORD_SEND_BACKLOG_CAP_BYTES,
	DISCORD_SEND_FRAME_BYTES,
	DISCORD_SEND_PRIME_BYTES,
	isDisallowedIntentsError,
	listDiscordMessages,
	normalizeDiscordMessageLimit,
	plcFrame,
	receiveCatchupFrames,
	receiveConsumeFrames,
	RECEIVE_MAX_CATCHUP_FRAMES,
	discordBotDeafenedFromState,
	discordVoiceBlockReason,
	getDiscordBotState,
	invalidateDiscordMessageCache,
	invalidateMembers,
	setDiscordMessageActivitySink,
	mapDiscordAttachments,
	mapDiscordEmbeds,
	mapDiscordReactions,
	pcmPeakDb,
	queueReceivedPcm,
	receivePlcFramesToInsert,
	RtpReorderBuffer,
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
		const reactions = mapDiscordReactions({values: function* () {
			yield {emoji: {id: '123456789012345678', name: 'wave', animated: false}, count: 3, me: true};
			yield {emoji: {id: null, name: '👍'}, count: 1, me: false};
			yield {emoji: {name: null}, count: 9};
		}} as never);
		expect(reactions).toEqual([
			{emojiId: '123456789012345678', emojiName: 'wave', animated: false, count: 3, me: true},
			{emojiId: null, emojiName: '👍', animated: false, count: 1, me: false},
		]);
		expect(mapDiscordReactions(undefined)).toEqual([]);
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
		expect(plc[0]).toBeCloseTo(0.7, 6);
		expect(plc[plc.length - 2]).toBeLessThan(0.001);
		expect(plcFrame(last, 3).every((v) => v === 0)).toBe(true);
		expect(plcFrame(null, 0).every((v) => v === 0)).toBe(true);
	});
	it('receive frames from one speaker stay sequential, never overlapped', () => {
		vi.useFakeTimers();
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
		expect(out[0]![0]).toBeCloseTo(0.375, 6); // a1 + b1 mixed
		vi.advanceTimersByTime(20);
		expect(out).toHaveLength(2);
		expect(out[1]![0]).toBeCloseTo(0.5 + 0.125 * 0.7, 6); // a2 + b PLC tail, not overlapped
		// Short gap: PLC + explicit silence keep the 20 ms timeline
		// (3 PLC + 2 silence frames) instead of a compressed hole.
		vi.advanceTimersByTime(100);
		expect(out).toHaveLength(2 + 5);
		expect(out[2]![0]).toBeGreaterThan(0); // PLC decay of last frames
		expect(out[2]![0]).toBeLessThan(0.5);
		expect(out[out.length - 1]!.every((v) => v === 0)).toBe(true); // silence tail
		vi.advanceTimersByTime(100);
		expect(out).toHaveLength(7); // then the timer stops
	});
	it('late receive tick repays schedule debt as one burst chunk', () => {
		// Pure schedule math: on-time/short-late ticks emit one
		// frame; each whole missed 20 ms slot adds one, capped.
		expect(receiveCatchupFrames(0)).toBe(1);
		expect(receiveCatchupFrames(19)).toBe(1);
		expect(receiveCatchupFrames(20)).toBe(2);
		expect(receiveCatchupFrames(160)).toBe(9);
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
		expect(chunk.length).toBe(9 * 960 * 2);
		for (let i = 0; i < 9; i++) {
			expect(chunk[i * 960 * 2]).toBeCloseTo((i + 1) / 100, 6);
		}
		// Next tick is back on schedule: exactly one frame (the
		// tenth queued frame), no lingering debt burst.
		nowMs += 20;
		vi.advanceTimersByTime(20);
		dateSpy.mockRestore();
		expect(out).toHaveLength(2);
		expect(out[1]!.length).toBe(960 * 2);
		expect(out[1]![0]).toBeCloseTo(0.1, 6);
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
	it('PLC insertion is capped and stale loss inserts nothing', () => {
		expect(receivePlcFramesToInsert(1, 0)).toBe(1);
		expect(receivePlcFramesToInsert(3, 100)).toBe(3);
		expect(receivePlcFramesToInsert(50, 0)).toBe(5);
		expect(receivePlcFramesToInsert(3, 10_000)).toBe(0);
		expect(receivePlcFramesToInsert(0, 0)).toBe(0);
		const state = getDiscordBotState();
		expect(state.receivedLostPackets).toBe(0);
		expect(state.receivedPlcFrames).toBe(0);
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
		expect(out[2]![0]).toBeLessThan(0.5);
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
		noteReceiveStreamData('user-backoff');
		expect(noteReceiveStreamFailure('user-backoff', false)).toBeNull();
	});
	it('per-speaker queue is bounded drop-oldest', () => {
		vi.useFakeTimers();
		setDiscordReceiving(false);
		setDiscordReceivePcmSink(() => undefined);
		const frame = (value: number) => new Float32Array(960 * 2).fill(value);
		for (let i = 0; i < 40; i++) queueReceivedPcm('user-cap', frame(i / 100));
		// 15-frame cap (300 ms), never 40 frames of backlog.
		expect(receiveSpeakerQueuedSamples('user-cap')).toBe(15 * 960 * 2);
		vi.advanceTimersByTime(1000);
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
	it('disconnect clears notification history and last error', () => {
		disconnectDiscordBot();
		expect(getDiscordNotifications()).toEqual([]);
		expect(getDiscordBotState().error).toBeNull();
		expect(getDiscordBotState().loggedIn).toBe(false);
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
			vi.advanceTimersByTime(20);
			const delivered = getDiscordBotState();
			expect(out).toHaveLength(1);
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
});
