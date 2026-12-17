// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord-mode voice status, normal UI only (04 ruling
 * 2026-12-18): state and a short reason name, nothing else.
 * The old always-on line carried the whole send/receive
 * counter chain (UDP/reorder/PLC/FEC/NACK/SSRC/ring/bytes/
 * peaks, proof labels and the raw DAVE transition id) on the
 * active screen. Every one of those counters rides the same
 * getDiscordBotState snapshot into 音声デバッグ
 * (discordDebugState), so nothing is lost by naming only the
 * state here; the contract-failure reason already reaches
 * the user as the voiceError alert under this line.
 */

export interface DiscordVoiceSendStatusInput {
	readonly sendUnavailable: boolean;
	readonly sending?: boolean | null;
	readonly sendProof?: string | null;
}

export function discordVoiceSendStatusText(input: DiscordVoiceSendStatusInput): string {
	if (input.sendUnavailable) return 'Master無送信';
	if (input.sendProof === 'failed') return '! 失敗（無送信）';
	if (input.sending && input.sendProof === 'proven') return '送信中';
	if (input.sending) return '確認中…';
	return '停止';
}

export interface DiscordVoiceReceiveStatusInput {
	readonly receiving?: boolean | null;
	readonly receivePlaybackProof?: string | null;
}

export function discordVoiceReceiveStatusText(input: DiscordVoiceReceiveStatusInput): string {
	if (!input.receiving) return '停止';
	if (input.receivePlaybackProof === 'deafened') return 'スピーカーミュート中（無音）';
	if (input.receivePlaybackProof === 'stalled') return '! 受信停滞';
	if (input.receivePlaybackProof === 'sink-failed') return '! 再生失敗';
	if (input.receivePlaybackProof === 'proven') return '受信中';
	return '確認中…';
}
