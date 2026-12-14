// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {botCanViewChannel, discordChannelGuildMismatch, discordVoiceBlockReason, getDiscordBotState, invalidateMembers, pcmPeakDb} from './DiscordBotAdapter';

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
