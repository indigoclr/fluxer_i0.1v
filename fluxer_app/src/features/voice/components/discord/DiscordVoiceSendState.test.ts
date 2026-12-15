// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {discordSendGateClosedText, discordSendUnavailableText} from './DiscordVoiceSendState';

describe('Gate 4 Discord send failure display', () => {
	it('is silent when not sending or Master OUT is ready', () => {
		expect(discordSendUnavailableText(false, {running: false, ready: false})).toBeNull();
		expect(discordSendUnavailableText(true, {running: true, ready: true})).toBeNull();
		expect(discordSendUnavailableText(true, null)).toBeNull();
	});
	it('shows explicit no-send on engine/Master failure, never a bypass', () => {
		expect(discordSendUnavailableText(true, {running: false, ready: false, lastError: 'boom'})).toContain('無送信');
		const fixed = discordSendUnavailableText(true, {running: true, ready: true, fixedInputError: 'gone'});
		expect(fixed).toContain('Master無送信');
		// Direct audio share is a separate path and keeps flowing.
		expect(fixed).toContain('直接音声共有のみ');
	});
	it('names the Master gate reason while sending (overall/server/PTT/bot mute)', () => {
		expect(discordSendGateClosedText(true, {overallMuted: true})).toContain('全体ミュート');
		expect(discordSendGateClosedText(true, {serverMute: true})).toContain('サーバーミュート');
		expect(discordSendGateClosedText(true, {pushToTalkGated: true})).toContain('プッシュ・トゥ・トーク');
		expect(discordSendGateClosedText(false, {botServerMute: true})).toContain('サーバーミュート');
		expect(discordSendGateClosedText(false, {overallMuted: true})).toBeNull();
		expect(discordSendGateClosedText(true, {})).toBeNull();
		expect(discordSendGateClosedText(true, null)).toBeNull();
	});
});
