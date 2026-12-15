// SPDX-License-Identifier: AGPL-3.0-or-later

import {STEREO_BUS_DISPLAY_NAME} from '@fluxer/desktop_ipc/src/DesktopLabels';

/**
 * Latency readout shown at the top of the master strip, in the
 * section where input/bus strips carry their input preamp.
 * Formatting is fixed-width (tabular digits are applied in CSS) so
 * changing values never move neighbouring strip sections.
 */
export interface MixerLatencyInfo {
	/** Whole send-path estimate, excluding network/Opus/receiver. */
	estimatedMs: number | null;
	/** Declared insert latency of the longest audible path
	 * (fixed / fixed+Bus / additional / additional+Bus). */
	pluginMs: number | null;
	/** Compensation delay applied to the additional input so it
	 * aligns with the fixed chain. It is not added to the send
	 * estimate, and the Bus-path time difference is display-only. */
	compensationMs: number | null;
	/** Measured capture-ring standing fill, when reported. */
	measuredCaptureMs?: number | null;
	/** Measured worst engine tick delay in the report window. */
	tickLateMs?: number | null;
	captureMs?: number | null;
	engineBlockMs?: number | null;
	workletMs?: number | null;
	/** Non-zero per-plugin declared latency, for the tooltip. */
	pluginBreakdown?: string | null;
	/** Raw per-slot declared latency; names resolved by the strip bank. */
	pluginSlots?: ReadonlyArray<{
		slotId: string;
		latencySamples: number;
		failed?: boolean;
		reason?: string;
		/** External VST3 load/reload in flight: slot face shows
		 * 読込中 (distinct from the fault ! badge); its track is
		 * silent, never dry-passed. */
		loading?: boolean;
	}>;
}

const finite = (value: number | null | undefined): value is number =>
	value != null && Number.isFinite(value);

/** One-decimal fixed width: `  7.5`, `123.4`, ` --.-` when absent. */
export function formatLatencyMs1(value: number | null | undefined): string {
	if (!finite(value)) return ' --.-';
	return Math.max(0, value).toFixed(1).padStart(5, ' ');
}

/** Integer fixed width for the headline estimate: ` 35`, `---`. */
export function formatLatencyMs0(value: number | null | undefined): string {
	if (!finite(value)) return '---';
	return String(Math.round(Math.max(0, value))).padStart(3, ' ');
}

export interface MasterLatencyRow {
	label: string;
	value: string;
}

export interface MasterLatencyLines {
	headline: string;
	/** Detail rows for the Master strip's empty insert area:
	 * one label/value per row at readable size, instead of
	 * cramming every value into the top preamp section. */
	rows: Array<MasterLatencyRow>;
	pluginLine: string;
	measuredLine: string;
	/** Narrow-strip variants: same fixed-width digits, shorter
	 * labels, so the group fits the 6rem master strip without
	 * clipping or jitter. Full text stays in `detail`. */
	pluginLineCompact: string;
	measuredLineCompact: string;
	detail: string;
}

export function masterLatencyLines(info: MixerLatencyInfo | null | undefined): MasterLatencyLines {
	const headline = `約${formatLatencyMs0(info?.estimatedMs)}ms`;
	const pluginLine = `PLG ${formatLatencyMs1(info?.pluginMs)} 補正 ${formatLatencyMs1(info?.compensationMs)}`;
	const measuredLine = `実測 CAP ${formatLatencyMs1(info?.measuredCaptureMs)}ms`;
	const pluginLineCompact = `P${formatLatencyMs1(info?.pluginMs)} C${formatLatencyMs1(info?.compensationMs)}`;
	const measuredLineCompact = `CAP${formatLatencyMs1(info?.measuredCaptureMs)}ms`;
	const detailParts = [
		finite(info?.estimatedMs)
			? `送信経路レイテンシ推定 約${info.estimatedMs.toFixed(0)}ms（ネットワーク／Opus／受信側除く）`
			: '送信経路レイテンシ推定 未取得',
		`内訳 キャプチャ約${formatLatencyMs1(info?.captureMs).trim()}＋ブロック${formatLatencyMs1(info?.engineBlockMs).trim()}＋プラグイン最長経路${formatLatencyMs1(info?.pluginMs).trim()}＋再生約${formatLatencyMs1(info?.workletMs).trim()}ms`,
		`補正${formatLatencyMs1(info?.compensationMs).trim()}msは追加入力を遅らせて固定チェーンと揃える遅延で、送信経路推定には加算しない。固定直行と固定→${STEREO_BUS_DISPLAY_NAME}経由の時間差は表示のみで補正対象外`,
		finite(info?.measuredCaptureMs) || finite(info?.tickLateMs)
			? `実測 キャプチャ滞留${formatLatencyMs1(info?.measuredCaptureMs).trim()}ms／ティック遅れ最大${formatLatencyMs1(info?.tickLateMs).trim()}ms`
			: '実測 未取得',
	];
	if (info?.pluginBreakdown) detailParts.push(`プラグイン内訳 ${info.pluginBreakdown}`);
	const row = (label: string, value: number | null | undefined): MasterLatencyRow => ({
		label,
		value: `${formatLatencyMs1(value).trim()}ms`,
	});
	const rows = [
		row('PLG', info?.pluginMs),
		row('補正', info?.compensationMs),
		row('CAP実測', info?.measuredCaptureMs),
		row('ティック遅れ', info?.tickLateMs),
		row('CAP推定', info?.captureMs),
		row('ブロック', info?.engineBlockMs),
		row('再生', info?.workletMs),
	];
	return {headline, rows, pluginLine, measuredLine, pluginLineCompact, measuredLineCompact, detail: detailParts.join('。')};
}
