// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {discordSendUnavailableText} from './DiscordVoiceSendState';

describe('Gate 4 Discord send failure display', () => {
	it('is silent when not sending or Master OUT is ready', () => {
		expect(discordSendUnavailableText(false, {running: false, ready: false})).toBeNull();
		expect(discordSendUnavailableText(true, {running: true, ready: true})).toBeNull();
		expect(discordSendUnavailableText(true, null)).toBeNull();
	});
	it('shows explicit no-send on engine/Master failure, never a bypass', () => {
		expect(discordSendUnavailableText(true, {running: false, ready: false, lastError: 'boom'})).toContain('無送信');
		expect(discordSendUnavailableText(true, {running: true, ready: true, fixedInputError: 'gone'})).toContain('無送信');
	});
});
