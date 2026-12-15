// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	botCanViewChannel,
	discordChannelGuildMismatch,
	discordSendBacklogDropBytes,
	discordSendPrimeBytes,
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
	it('fails open only when permissions are genuinely unknown', () => {
		expect(botCanViewChannel(guildWithMe(), channelWith(null))).toBe(true);
		expect(botCanViewChannel({members: {me: null}} as never, channelWith([]))).toBe(true);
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
		setDiscordReceivePcmSink((samples) => out.push(samples));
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
		setDiscordReceivePcmSink((samples) => out.push(samples));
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
		expect(normalizeDiscordMessageLimit(1000)).toBe(50);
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
	it('explicit history fetch (force) is accepted and never fakes success', async () => {
		// No login in this suite: both paths must report the real
		// failure instead of serving a cached empty history as ok.
		const plain = await listDiscordMessages('123456789012345678', 20);
		const forced = await listDiscordMessages('123456789012345678', 20, true);
		expect(plain.ok).toBe(false);
		expect(forced.ok).toBe(false);
		expect(forced.error).toBeTruthy();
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
		setDiscordReceivePcmSink((samples) => out.push(samples));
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
			/timed out/,
		);
	});
	it('passes through a step that completes in time', async () => {
		await expect(withDiscordJoinTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
	});
});
