// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {botCanViewChannel, getDiscordBotState} from './DiscordBotAdapter';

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
