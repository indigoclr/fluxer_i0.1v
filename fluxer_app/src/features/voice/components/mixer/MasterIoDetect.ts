// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * I/O detection aggregated at the top of the master strip, in the
 * same fixed-height section as the latency readout (where input/bus
 * strips carry their input preamp). One button re-enumerates all
 * three input groups through the same `listShareInputs` API the
 * per-strip I/O selectors read: ① input devices, ② output-device
 * loopback, ③ app (DAW) output. The per-strip refresh buttons are
 * gone; this is the single detection entry point in the mixer.
 * Formatting is fixed-shape so status changes never shift layout.
 */
export interface MixerIoDetectCounts {
	/** ① Input devices (capture endpoints). */
	inputs: number;
	/** ② Output devices usable as loopback inputs (render endpoints). */
	outputs: number;
	/** ③ Running apps / DAW outputs (process loopback). */
	apps: number;
}

export interface MixerIoDetectStatus {
	loading: boolean;
	/** Null until the first enumeration finishes. */
	counts: MixerIoDetectCounts | null;
	/** Enumeration failure detail; previous counts stay visible. */
	error: string | null;
	onDetect: () => void;
}

export interface MasterIoDetectLine {
	/** Full counts for the wide master strip: `IN6 OUT4 APP12`. */
	full: string;
	/** Compact counts for the narrow master strip: `6/4/12`. */
	compact: string;
	/** Complete explanation for title / aria-label. */
	detail: string;
	isError: boolean;
}

export function masterIoDetectLine(
	status: Pick<MixerIoDetectStatus, 'loading' | 'counts' | 'error'> | null | undefined,
): MasterIoDetectLine {
	const counts = status?.counts ?? null;
	const error = status?.error ?? null;
	const countsDetail =
		counts == null
			? '未検出'
			: `入力デバイス${counts.inputs}件／出力デバイスのループバック${counts.outputs}件／アプリ出力${counts.apps}件`;
	if (status?.loading === true) {
		return {
			full: '検出中…',
			compact: '検出中…',
			detail: `入力デバイス・出力デバイスのループバック・アプリ出力を検出中（前回: ${countsDetail}）`,
			isError: false,
		};
	}
	if (error != null && error !== '') {
		return {
			full: counts == null ? '! エラー' : `! IN${counts.inputs} OUT${counts.outputs} APP${counts.apps}`,
			compact: counts == null ? '! エラー' : `! ${counts.inputs}/${counts.outputs}/${counts.apps}`,
			detail: `I/O検出エラー: ${error}（${countsDetail}、現在の入力は保持されます）`,
			isError: true,
		};
	}
	if (counts == null) {
		return {
			full: '未検出',
			compact: '未検出',
			detail: 'I/O未検出。I/O検出で入力デバイス・出力デバイスのループバック・アプリ出力を列挙します',
			isError: false,
		};
	}
	return {
		full: `IN${counts.inputs} OUT${counts.outputs} APP${counts.apps}`,
		compact: `${counts.inputs}/${counts.outputs}/${counts.apps}`,
		detail: `I/O検出済み: ${countsDetail}`,
		isError: false,
	};
}

/**
 * IO-detect result merge: a failed/empty enumeration (thrown
 * error, error payload, null response) retains the previous
 * counts/list instead of wiping them; only a successful
 * enumeration replaces. `next == null` means failure/empty-error.
 */
export function retainPreviousOnIoDetectError<T>(previous: T | null, next: T | null): T | null {
	return next ?? previous;
}

/** True when a listShareInputs payload is an error/empty response
 * whose (empty) lists must not replace the previous enumeration. */
export function isIoDetectErrorResponse(raw: unknown, parsedCount: number): boolean {
	if (raw == null || typeof raw !== 'object') return true;
	const error = (raw as {error?: unknown}).error;
	return parsedCount === 0 && error != null && error !== '';
}
