// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Voice-channel join failure reasons: the single vocabulary
 * every join path reports to the UI.
 *
 * Reachability contract: a join action either reaches the
 * connected proof (LiveKit RoomEvent.Connected for the
 * current attempt) within its hop deadlines, or lands in one
 * of these named failure states shown to the user with a
 * retry affordance. No join path may return silently, hang
 * in "connecting", or claim "connected" before the proof.
 */

export type VoiceJoinFailureReason =
	| 'runtime-load-failed'
	| 'runtime-load-timeout'
	| 'no-current-user'
	| 'gateway-socket-missing'
	| 'channel-unavailable'
	| 'timed-out-member'
	| 'account-gate'
	| 'channel-full'
	| 'permission-denied'
	| 'connection-limit'
	| 'throttled'
	| 'teardown-timeout'
	| 'voice-server-timeout'
	| 'gateway-error'
	| 'missing-endpoint-or-token'
	| 'e2ee-setup-failed'
	| 'room-connect-failed'
	| 'room-connect-timeout'
	| 'connected-proof-timeout'
	| 'transport'
	| 'unknown';

const MESSAGES: Record<VoiceJoinFailureReason, string> = {
	'runtime-load-failed': '音声ランタイムの読み込みに失敗しました',
	'runtime-load-timeout': '音声ランタイムの読み込みが時間切れになりました',
	'no-current-user': 'ログイン状態を確認できませんでした',
	'gateway-socket-missing': 'サーバーへ接続されていません（ゲートウェイ未接続）',
	'channel-unavailable': 'このボイスチャンネルは利用できなくなりました',
	'timed-out-member': 'タイムアウト中は参加できません',
	'account-gate': 'アカウント確認が必要です',
	'channel-full': 'チャンネルが満員です',
	'permission-denied': 'このチャンネルへ参加する権限がありません',
	'connection-limit': '同時接続数の上限に達しています',
	throttled: '接続が制限されています。少し待ってからもう一度お試しください',
	'teardown-timeout': '前回の通話の終了処理が時間切れになりました',
	'voice-server-timeout': 'ボイスサーバーから応答がありませんでした（時間切れ）',
	'gateway-error': 'サーバーが参加を拒否しました',
	'missing-endpoint-or-token': 'ボイスサーバーの接続情報が不足しています',
	'e2ee-setup-failed': '暗号化（E2EE）の初期化に失敗しました',
	'room-connect-failed': 'ボイスサーバーへの接続に失敗しました',
	'room-connect-timeout': 'ボイスサーバーへの接続が時間切れになりました',
	'connected-proof-timeout': '接続完了を確認できませんでした（時間切れ）',
	transport: '音声接続が切断されました',
	unknown: '不明なエラーが発生しました',
};

export function voiceJoinFailureMessage(reason: VoiceJoinFailureReason | null | undefined): string {
	return MESSAGES[reason ?? 'unknown'] ?? MESSAGES.unknown;
}

/** Full user-facing sentence for a failed join. */
export function voiceJoinFailureText(
	reason: VoiceJoinFailureReason | null | undefined,
	detail?: string | null,
): string {
	const base = `通話に参加できませんでした（${voiceJoinFailureMessage(reason)}）。`;
	return detail ? `${base} ${detail}` : `${base}もう一度お試しください。`;
}

/** Classify an arbitrary join error into a named reason. */
export function classifyVoiceJoinError(error: unknown): VoiceJoinFailureReason {
	const message = error instanceof Error ? error.message : String(error ?? '');
	if (/E2EE/iu.test(message)) return 'e2ee-setup-failed';
	if (/timed out|timeout/iu.test(message)) {
		if (/runtime|load/iu.test(message)) return 'runtime-load-timeout';
		return 'room-connect-timeout';
	}
	if (/endpoint or token/iu.test(message)) return 'missing-endpoint-or-token';
	if (/socket|gateway/iu.test(message)) return 'gateway-socket-missing';
	if (/permission/iu.test(message)) return 'permission-denied';
	return 'unknown';
}
