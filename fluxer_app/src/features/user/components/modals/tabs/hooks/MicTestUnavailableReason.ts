// SPDX-License-Identifier: AGPL-3.0-or-later

import type {StudioVoiceGateClosedReason} from '@app/features/voice/engine/StudioVoiceGate';

/**
 * Named mic-test unavailable reasons. Each hop that can stop
 * the Master OUT return names itself; unresolved input, a
 * ready-deadline expiry, a start failure and a post-ready
 * stall must never collapse into one wording (the user and
 * diagnostics could not tell which hop broke).
 */
export type MicTestUnavailableReason =
	| 'mic-test-standard-input-unresolved'
	| 'mic-test-standard-input-unavailable'
	| 'mic-test-bridge-unavailable'
	| 'mic-test-context-not-running'
	| 'mic-test-output-route-failed'
	| 'mic-test-monitor-start-failed'
	| 'mic-test-ready-deadline-expired'
	| 'mic-test-stopped-before-ready'
	| 'mic-test-pcm-stopped'
	| 'mic-test-render-stopped'
	| 'mic-test-start-failed'
	| 'mic-test-claim-consumer-disqualified';

const WORDING: Record<MicTestUnavailableReason, string> = {
	'mic-test-standard-input-unresolved':
		'Master OUT不可（標準入力デバイス未解決）。標準マイクで代替しません（無送信）',
	'mic-test-standard-input-unavailable': '入力不可（マイクを開けません）',
	'mic-test-bridge-unavailable':
		'Master OUT不可（スタジオブリッジ未接続）。標準マイクで代替しません（無送信）',
	'mic-test-context-not-running':
		'Master OUT不可（再生コンテキスト停止）。標準マイクで代替しません（無送信）',
	'mic-test-output-route-failed':
		'Master OUT不可（選択出力へ配線できません）。標準マイクで代替しません（無送信）',
	'mic-test-monitor-start-failed':
		'Master OUT不可（モニター開始失敗）。標準マイクで代替しません（無送信）',
	'mic-test-ready-deadline-expired':
		'Master OUT不可（期限内にPCM未到達：エンジン起動／配線を確認）。標準マイクで代替しません（無送信）',
	'mic-test-stopped-before-ready':
		'Master OUT不可（PCM到達前に停止）。標準マイクで代替しません（無送信）',
	'mic-test-pcm-stopped':
		'Master OUT不可（PCM停止）。標準マイクで代替しません（無送信）',
	'mic-test-render-stopped':
		'Master OUT不可（再生描画停止）。標準マイクで代替しません（無送信）',
	'mic-test-start-failed':
		'Master OUT不可（開始失敗）。標準マイクで代替しません（無送信）',
	'mic-test-claim-consumer-disqualified':
		'Master OUT不可（消費証明なしで停止中。明示回復が必要です）。標準マイクで代替しません（無送信）',
};

const GATE_CLOSED_LABEL: Record<StudioVoiceGateClosedReason, string> = {
	muted: 'ミュート中',
	'push-to-talk': 'PTT未押下',
	'master-send-blocked': '送信ブロック中',
	'gate-ack-failed': 'ゲート未確認',
};

/**
 * The mic-test return is not gated (the engine gate applies
 * only to a live send), so an audible return must not read
 * as "the call sends". Null when no known-closed reason:
 * unknown gate fields never warn.
 */
export function micTestGateClosedWording(
	reasons: ReadonlyArray<StudioVoiceGateClosedReason>,
): string | null {
	if (reasons.length === 0) return null;
	const labels = reasons.map((reason) => GATE_CLOSED_LABEL[reason]).join('・');
	return `返しが聞こえても通話には送信されません（${labels}）`;
}

/** Distinct user wording per named reason (never one bucket). */
export function micTestUnavailableWording(
	reason: MicTestUnavailableReason | string | null,
): string {
	if (reason != null && reason in WORDING) {
		return WORDING[reason as MicTestUnavailableReason];
	}
	return 'Master OUT不可（理由不明）。標準マイクで代替しません（無送信）';
}
