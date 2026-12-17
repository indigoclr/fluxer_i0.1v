// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	parseStudioEngineStdinCounters,
	type StudioEngineStdinCounters,
} from '@fluxer/desktop_ipc/src/StudioEngineStdinContract';

/**
 * Settings-only display of main's engine-stdin backpressure
 * evidence (shared contract: StudioEngineStdinContract). The
 * bounded writer counted coalesced/dropped commands with
 * nothing rendering them, so "the engine stopped reading and
 * only the latest fader position is held" versus "the edit
 * never left the UI" was indistinguishable where the user
 * looks. Core sent/backpressure/pending numbers always show
 * in the same position (zero is evidence, and the volatile
 * pending/blocked fields never appear or vanish at tick rate,
 * so the block structure cannot oscillate); rare
 * cumulative sub-counters appear only once nonzero and then
 * stay. Absent (old main) and malformed replies stay distinct
 * named unknowns, never zeros.
 */

export type StudioEngineStdinRead =
	| {readonly kind: 'ok'; readonly counters: StudioEngineStdinCounters}
	| {readonly kind: 'absent'}
	| {readonly kind: 'malformed'};

/** Classify the engine-status `stdinBackpressure` field. */
export function readStudioEngineStdin(raw: unknown): StudioEngineStdinRead {
	if (raw === undefined) return {kind: 'absent'};
	const counters = parseStudioEngineStdinCounters(raw);
	return counters == null ? {kind: 'malformed'} : {kind: 'ok', counters};
}

/** `・labelN` only when the cumulative sub-counter moved. */
function whenMoved(label: string, value: number): string {
	return value > 0 ? `・${label}${value}` : '';
}

/**
 * Concise Japanese lines for the settings diagnostics.
 * `read` undefined = not read yet; `stale` = the snapshot is
 * past the diagnostics freshness window (old evidence, said so).
 */
export function formatStudioEngineStdinDiagnostics(
	read: StudioEngineStdinRead | undefined,
	stale = false,
): string {
	if (read === undefined) return 'engine stdin: 未読込';
	if (read.kind === 'absent') return 'engine stdin: 未取得（mainが未対応）';
	if (read.kind === 'malformed') return 'engine stdin: 未取得（応答不正）';
	const s = read.counters;
	return [
		`engine stdin（起動後累計${stale ? '・古い取得値' : ''}）: 送信${s.linesWritten}行・詰まり${s.backpressureEvents}・回復${s.drainRecoveries}・現在 待機${s.pendingNow}件（${s.pendingCharsNow}文字）・${s.blockedNow ? 'engine未読' : '正常'}`,
		`最新のみ保持 設定${s.configureCoalesced}・活動${s.activityCoalesced}・エディタ${s.editorCoalesced}・最前面${s.alwaysOnTopCoalesced}・ping${s.pingCoalesced}` +
			whenMoved('エディタ上限拒否', s.editorOverflowRejected) +
			whenMoved('書込失敗', s.writeFailures) +
			whenMoved('終了時破棄', s.pendingDiscardedOnShutdown) +
			whenMoved('世代終了破棄', s.pendingDiscardedOnGenerationEnd) +
			whenMoved('終了後拒否', s.rejectedAfterShutdown) +
			whenMoved('engineなし拒否', s.rejectedWithoutEngine),
	].join('\n');
}
