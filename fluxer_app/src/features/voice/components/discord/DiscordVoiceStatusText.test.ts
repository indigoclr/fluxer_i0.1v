// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {discordVoiceReceiveStatusText, discordVoiceSendStatusText} from './DiscordVoiceStatusText';

describe('Discord voice status (normal UI: state + short reason only)', () => {
	it('send: unavailable and failed are named, proven is just 送信中', () => {
		expect(discordVoiceSendStatusText({sendUnavailable: true, sending: true, sendProof: 'proven'})).toBe('Master無送信');
		expect(discordVoiceSendStatusText({sendUnavailable: false, sending: true, sendProof: 'failed'})).toBe('! 失敗（無送信）');
		expect(discordVoiceSendStatusText({sendUnavailable: false, sending: true, sendProof: 'proven'})).toBe('送信中');
		expect(discordVoiceSendStatusText({sendUnavailable: false, sending: true, sendProof: 'awaiting-opus'})).toBe('確認中…');
		expect(discordVoiceSendStatusText({sendUnavailable: false, sending: false})).toBe('停止');
		expect(discordVoiceSendStatusText({sendUnavailable: false})).toBe('停止');
	});

	it('receive: stall/failure/deafen named, never counters or proof labels', () => {
		expect(discordVoiceReceiveStatusText({receiving: false, receivePlaybackProof: 'proven'})).toBe('停止');
		expect(discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'proven'})).toBe('受信中');
		expect(discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'stalled'})).toBe('! 受信停滞');
		expect(discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'sink-failed'})).toBe('! 再生失敗');
		expect(discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'deafened'})).toBe('スピーカーミュート中（無音）');
		expect(discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'awaiting-sink'})).toBe('確認中…');
		for (const text of [
			discordVoiceSendStatusText({sendUnavailable: false, sending: true, sendProof: 'proven'}),
			discordVoiceReceiveStatusText({receiving: true, receivePlaybackProof: 'proven'}),
		]) {
			expect(text).not.toMatch(/証明|pkt|bytes|frame|UDP|SSRC|\d/);
		}
	});
});
