// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Why the input-level meter reads what it reads.
 *
 * Level 0 alone distinguishes nothing: no call, no
 * publication, an ended/disabled/muted track, a suspended
 * analyser context, a closed Master gate (mute / PTT /
 * send-blocked / gate-ack failure), an unmeasured level
 * and genuine silence all pinned the meter at 0 with no
 * reason. Each hop is named here from its own proof
 * signal; `silent` is claimed only when every hop is
 * proven live AND a measurement actually landed at the
 * floor (empty-but-valid), `level-unmeasured` when no
 * measurement has landed yet (unknown, never silence),
 * and `audible` only when the measured level is above
 * the floor.
 */

export type VoiceInputLevelReason =
	| 'audible'
	| 'silent'
	| 'level-unmeasured'
	| 'track-state-unmeasured'
	| 'no-call'
	| 'no-publication'
	| 'no-track'
	| 'track-ended'
	| 'track-disabled'
	| 'track-muted'
	| 'publication-muted'
	| 'context-unavailable'
	| 'context-not-running'
	| 'gate-ack-failed'
	| 'send-blocked'
	| 'voice-muted'
	| 'ptt-gated';

export interface VoiceInputLevelReasonInput {
	readonly hasRoom: boolean;
	readonly hasPublication: boolean;
	readonly hasTrack: boolean;
	readonly trackReadyState: string | null;
	readonly trackEnabled: boolean | null;
	readonly trackMuted: boolean | null;
	readonly publicationMuted: boolean | null;
	/** Analyser AudioContext state; null = unavailable. */
	readonly contextState: string | null;
	readonly gateAckFailed: boolean;
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
	/** Measured RMS level in dBFS; null = not measured yet. */
	readonly levelDb: number | null;
}

/** At/below this the signal itself is silence (meter floor). */
export const VOICE_INPUT_LEVEL_SILENT_DB = -60;

export function evaluateVoiceInputLevelReason(input: VoiceInputLevelReasonInput): VoiceInputLevelReason {
	if (!input.hasRoom) return 'no-call';
	if (!input.hasPublication) return 'no-publication';
	if (!input.hasTrack) return 'no-track';
	// Unknown track state is unmeasured, not proven ended/
	// disabled: conflating them named a failure hop that
	// was never observed.
	if (input.trackReadyState == null || input.trackEnabled == null) {
		return 'track-state-unmeasured';
	}
	if (input.trackReadyState !== 'live') return 'track-ended';
	if (input.trackEnabled !== true) return 'track-disabled';
	if (input.trackMuted === true) return 'track-muted';
	if (input.publicationMuted === true) return 'publication-muted';
	if (input.contextState == null) return 'context-unavailable';
	if (input.contextState !== 'running') return 'context-not-running';
	if (input.gateAckFailed) return 'gate-ack-failed';
	if (input.masterSendBlocked) return 'send-blocked';
	if (input.voiceSendMuted) return 'voice-muted';
	if (input.pushToTalkGated) return 'ptt-gated';
	if (input.levelDb == null || !Number.isFinite(input.levelDb)) {
		return 'level-unmeasured';
	}
	if (input.levelDb <= VOICE_INPUT_LEVEL_SILENT_DB) {
		return 'silent';
	}
	return 'audible';
}

export const VOICE_INPUT_LEVEL_REASON_LABELS: Readonly<Record<VoiceInputLevelReason, string>> = {
	audible: '入力あり',
	silent: '無音（入力なし）',
	'level-unmeasured': '入力レベル未測定',
	'track-state-unmeasured': '入力トラック状態未測定',
	'no-call': '通話に参加していません',
	'no-publication': '送信トラックがありません',
	'no-track': '入力トラックがありません',
	'track-ended': '入力トラックが終了しています',
	'track-disabled': '入力トラックが無効です',
	'track-muted': '入力デバイスがミュートされています',
	'publication-muted': '送信がミュートされています',
	'context-unavailable': 'レベル測定を利用できません',
	'context-not-running': 'レベル測定が停止しています',
	'gate-ack-failed': '送信ゲート未確認（送信停止中）',
	'send-blocked': '送信がブロックされています',
	'voice-muted': 'ミュート中',
	'ptt-gated': 'PTT未押下（送信ゲート閉）',
};

export const VOICE_INPUT_LEVEL_REASONS: ReadonlyArray<VoiceInputLevelReason> = [
	'audible',
	'silent',
	'level-unmeasured',
	'track-state-unmeasured',
	'no-call',
	'no-publication',
	'no-track',
	'track-ended',
	'track-disabled',
	'track-muted',
	'publication-muted',
	'context-unavailable',
	'context-not-running',
	'gate-ack-failed',
	'send-blocked',
	'voice-muted',
	'ptt-gated',
];

/**
 * Per-reason counter evidence (single owner: this module).
 * `entries` counts transitions into a reason, `evaluations`
 * counts every verdict observed for it. The device menu and
 * the bottom bar both record through here; a second surface
 * observing the same current reason adds an evaluation, never
 * a second entry, so entries stay the episode count while
 * evaluations are honestly surface observations, not time.
 * Without this, a level pinned at 0 left only the current
 * label: which hops had failed, and how often, was unprovable
 * after the fact.
 */
export interface VoiceInputLevelReasonCounters {
	readonly entries: Readonly<Record<VoiceInputLevelReason, number>>;
	readonly evaluations: Readonly<Record<VoiceInputLevelReason, number>>;
	readonly totalEntries: number;
	readonly totalEvaluations: number;
	readonly lastReason: VoiceInputLevelReason | null;
	readonly lastReasonSinceMs: number | null;
}

function zeroReasonCounts(): Record<VoiceInputLevelReason, number> {
	return Object.fromEntries(VOICE_INPUT_LEVEL_REASONS.map((reason) => [reason, 0])) as Record<
		VoiceInputLevelReason,
		number
	>;
}

const reasonCounterState = {
	entries: zeroReasonCounts(),
	evaluations: zeroReasonCounts(),
	totalEntries: 0,
	totalEvaluations: 0,
	lastReason: null as VoiceInputLevelReason | null,
	lastReasonSinceMs: null as number | null,
};

export function recordVoiceInputLevelReason(
	reason: VoiceInputLevelReason,
	nowMs: number,
): VoiceInputLevelReasonCounters {
	reasonCounterState.evaluations[reason] += 1;
	reasonCounterState.totalEvaluations += 1;
	if (reasonCounterState.lastReason !== reason) {
		reasonCounterState.entries[reason] += 1;
		reasonCounterState.totalEntries += 1;
		reasonCounterState.lastReason = reason;
		reasonCounterState.lastReasonSinceMs = nowMs;
	}
	return getVoiceInputLevelReasonCounters();
}

export function getVoiceInputLevelReasonCounters(): VoiceInputLevelReasonCounters {
	return {
		entries: {...reasonCounterState.entries},
		evaluations: {...reasonCounterState.evaluations},
		totalEntries: reasonCounterState.totalEntries,
		totalEvaluations: reasonCounterState.totalEvaluations,
		lastReason: reasonCounterState.lastReason,
		lastReasonSinceMs: reasonCounterState.lastReasonSinceMs,
	};
}

export function resetVoiceInputLevelReasonCountersForTest(): void {
	reasonCounterState.entries = zeroReasonCounts();
	reasonCounterState.evaluations = zeroReasonCounts();
	reasonCounterState.totalEntries = 0;
	reasonCounterState.totalEvaluations = 0;
	reasonCounterState.lastReason = null;
	reasonCounterState.lastReasonSinceMs = null;
}

/** Compact per-reason evidence for UI: only reasons actually
 * observed, each with its entry (episode) and evaluation
 * counts, so the counter state is readable where the reason
 * itself is shown instead of living only in code. */
export function formatVoiceInputLevelReasonCounters(
	counters: VoiceInputLevelReasonCounters,
): string {
	const parts = VOICE_INPUT_LEVEL_REASONS.filter(
		(reason) => counters.evaluations[reason] > 0,
	).map(
		(reason) =>
			`${reason} 入口${counters.entries[reason]}回・評価${counters.evaluations[reason]}回`,
	);
	return parts.length === 0
		? '入力レベル理由カウンタ: 未評価'
		: `入力レベル理由カウンタ: ${parts.join(' / ')}`;
}

/** How long a non-audible reason must persist before the
 * bottom control bar shows it: speech pauses must not
 * flicker a chip, but a level pinned at 0 must name its
 * reason where the user actually looks (the bottom mic),
 * not only inside the device menu. */
export const VOICE_INPUT_LEVEL_REASON_SHOW_AFTER_MS = 1_000;

export function shouldShowVoiceInputLevelReason(input: {
	readonly reason: VoiceInputLevelReason;
	/** When this reason first became current; null = now. */
	readonly reasonSinceMs: number | null;
	readonly nowMs: number;
}): boolean {
	if (input.reason === 'audible') return false;
	if (input.reasonSinceMs == null) return false;
	return input.nowMs - input.reasonSinceMs >= VOICE_INPUT_LEVEL_REASON_SHOW_AFTER_MS;
}

/**
 * Send-state reasons whose face named silence on the call
 * control bar (！Master無音 / ！出力段無音). The confirmed
 * design (2026-12-18 01:12) puts the silence display only
 * in the mixer's fixed-occupancy right-side slot; the call
 * bar keeps the explicit no-send chip (！無送信, one-click
 * retry, full reason in tooltip/aria) without naming
 * silence or varying its width by reason. Regression:
 * 45f25654 (2026-12-18 04:30 JST, interference loops)
 * added those silence faces to the bar.
 */
export function isSilenceSendReason(sendReason: string): boolean {
	return (
		sendReason === 'master-content-silent' ||
		sendReason === 'master-content-residue-silent' ||
		sendReason.startsWith('master-worklet-') ||
		sendReason === 'master-destination-track-muted'
	);
}

/**
 * The mixer slot is suppressed while the explicit no-send
 * chip is up, whatever the send/input reason pair: the
 * chip already names the failure state, and a second
 * silence display beside it is the annoying double display
 * reported on .95 (2026-12-18 19:26). Regression:
 * 45f25654 narrowed this blanket suppression to exact
 * same-cause pairs, so e.g. input-silent under a jitter
 * no-send, or a non-silent input reason under a Master
 * silence no-send, showed the slot again. Distinct input
 * evidence remains in 音声デバッグ counters and the
 * device menu, not on the active surface.
 */
export function isVoiceInputLevelReasonSlotSuppressed(input: {
	readonly sendMode: string;
	readonly sendReason: string;
	readonly reason: VoiceInputLevelReason;
}): boolean {
	void input.sendReason;
	void input.reason;
	return input.sendMode === 'unavailable';
}
