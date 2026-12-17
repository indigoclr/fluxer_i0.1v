// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Per-path latency diagnostics for the studio audio paths
 * (capture -> engine -> PCM transfer -> worklet -> output).
 *
 * Honesty rules, enforced by the labels this module produces:
 * - "実測" only for values actually measured on this machine:
 *   capture-ring standing fill and engine tick/process timing
 *   (native engine), main->renderer PCM transfer time (epoch
 *   stamp on each PCM frame), and worklet ring standing fill /
 *   underrun frames (reported by the worklet itself).
 * - Plugin latency is "プラグイン申告" (the value the plug-in
 *   reports to the host), compensation is a configured delay,
 *   the engine block / capture / worklet figures in the path
 *   budget are design estimates ("推定"), and AudioContext
 *   baseLatency/outputLatency are "ブラウザ報告", not a device
 *   measurement.
 * - Measured fragments overlap (e.g. tick lateness is inside the
 *   block period), so they are never summed into a fake measured
 *   total. The only total shown is the design estimate, labelled
 *   as such. Network / Opus / receiver latency is out of scope
 *   and stated as unmeasured.
 *
 * Recording is cheap: PCM receipts update two numbers, worklet
 * stats arrive at 1 Hz per path, and the console log line is
 * throttled to once per 10 s per path. Nothing here touches the
 * audio signal, routing, gain or buffer sizes.
 */

import {STEREO_BUS_DISPLAY_NAME} from '@fluxer/desktop_ipc/src/DesktopLabels';

export type StudioLatencyPathId = string;

export const STUDIO_LATENCY_PATH_LABELS: Readonly<Record<string, string>> = {
	voice: '固定',
	mix: 'Master OUT',
	'local-monitor': 'ローカルモニター',
	'mic-test': 'マイクテスト返し',
	'discord-receive': 'Discord受信再生',
};

/**
 * Engine PCM bus -> diagnostic path id. Master OUT is bus 1 for
 * every listener (publish, local Monitor playback, mic test);
 * the local players pass their own path id explicitly so their
 * playback latency stays separable from the publish path.
 */
export function studioLatencyPathForBus(bus: number): StudioLatencyPathId {
	switch (bus) {
		case 0:
			return 'voice';
		case 1:
			return 'mix';
		case 252:
			return 'discord-receive';
		default:
			return `extra-${bus}`;
	}
}

export function studioLatencyPathLabel(path: StudioLatencyPathId): string {
	return STUDIO_LATENCY_PATH_LABELS[path] ?? path;
}

export interface StudioWorkletLatencyStats {
	readonly standingMs: number;
	readonly maxStandingMs: number;
	readonly underrunFrames: number;
	readonly underrunFramesDelta?: number;
	readonly reprimes?: number;
	/** Ring timeline discards: capacity-overflow drops,
	 * gradual standing-trim drops, sanitized non-finite
	 * input samples. Totals per player instance. */
	readonly overflowFrames?: number;
	readonly trimmedFrames?: number;
	readonly nonFiniteSamples?: number;
	/** Partial-frame tail samples discarded on write. */
	readonly partialFrameSamples?: number;
}

export interface StudioPathLatencySnapshot {
	readonly path: StudioLatencyPathId;
	readonly label: string;
	/** Measured main->renderer PCM transfer, latest / recent max. */
	readonly pcmIpcMs: number | null;
	readonly pcmIpcMaxMs: number | null;
	/** Measured worklet ring standing fill, latest / interval max. */
	readonly workletStandingMs: number | null;
	readonly workletMaxStandingMs: number | null;
	readonly underrunFrames: number | null;
	readonly reprimes: number | null;
	readonly overflowFrames: number | null;
	readonly trimmedFrames: number | null;
	readonly nonFiniteSamples: number | null;
	readonly partialFrameSamples: number | null;
	/** Browser-reported AudioContext latencies (not device-measured). */
	readonly outputLatencyMs: number | null;
	readonly baseLatencyMs: number | null;
	readonly updatedAtMs: number;
	/** Per-fragment freshness: a live PCM stream must not make a
	 * dead worklet's standing fill look current, or vice versa. */
	readonly pcmUpdatedAtMs: number;
	readonly workletUpdatedAtMs: number;
}

interface MutablePathState {
	pcmIpcMs: number | null;
	pcmIpcMaxMs: number | null;
	lastPcmReceiptAtMs: number;
	workletStandingMs: number | null;
	workletMaxStandingMs: number | null;
	underrunFrames: number | null;
	reprimes: number | null;
	overflowFrames: number | null;
	trimmedFrames: number | null;
	nonFiniteSamples: number | null;
	partialFrameSamples: number | null;
	outputLatencyMs: number | null;
	baseLatencyMs: number | null;
	updatedAtMs: number;
	pcmUpdatedAtMs: number;
	workletUpdatedAtMs: number;
	lastLogAtMs: number;
}

const pathStates = new Map<StudioLatencyPathId, MutablePathState>();
const LOG_INTERVAL_MS = 10000;
/** Snapshot fragments older than this are shown as unmeasured. */
export const STUDIO_LATENCY_STALE_MS = 5000;

type LogSink = (line: string) => void;
let logSink: LogSink = (line) => console.info(line);

/** Test seam; production logs to the renderer console. */
export function setStudioLatencyLogSink(sink: LogSink | null): void {
	logSink = sink ?? ((line) => console.info(line));
}

function stateFor(path: StudioLatencyPathId): MutablePathState {
	let state = pathStates.get(path);
	if (state == null) {
		state = {
			pcmIpcMs: null,
			pcmIpcMaxMs: null,
			lastPcmReceiptAtMs: 0,
			workletStandingMs: null,
			workletMaxStandingMs: null,
			underrunFrames: null,
			reprimes: null,
			overflowFrames: null,
			trimmedFrames: null,
			nonFiniteSamples: null,
			partialFrameSamples: null,
			outputLatencyMs: null,
			baseLatencyMs: null,
			updatedAtMs: 0,
			pcmUpdatedAtMs: 0,
			workletUpdatedAtMs: 0,
			lastLogAtMs: 0,
		};
		pathStates.set(path, state);
	}
	return state;
}

function isUsableMs(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Record one PCM frame receipt. `sentAtMs` is the main-process
 * epoch stamp (Date.now) placed on the frame when forwarded;
 * both processes share the machine clock. Implausible values
 * (clock steps, stale frames) are ignored, never displayed.
 */
export function recordStudioPcmReceipt(
	bus: number,
	sentAtMs: unknown,
	nowMs: number = Date.now(),
	pathOverride?: StudioLatencyPathId,
): void {
	if (!isUsableMs(sentAtMs)) return;
	const ipcMs = nowMs - sentAtMs;
	if (ipcMs < 0 || ipcMs > 5000) return;
	const state = stateFor(pathOverride ?? studioLatencyPathForBus(bus));
	if (nowMs - state.lastPcmReceiptAtMs > STUDIO_LATENCY_STALE_MS) {
		state.pcmIpcMaxMs = null;
	}
	state.pcmIpcMs = ipcMs;
	state.pcmIpcMaxMs = Math.max(state.pcmIpcMaxMs ?? 0, ipcMs);
	state.lastPcmReceiptAtMs = nowMs;
	state.pcmUpdatedAtMs = nowMs;
	state.updatedAtMs = nowMs;
}

export function recordStudioWorkletStats(
	path: StudioLatencyPathId,
	stats: unknown,
	nowMs: number = Date.now(),
): void {
	if (stats == null || typeof stats !== 'object') return;
	const record = stats as Record<string, unknown>;
	if (record.type !== 'studio-latency-stats') return;
	if (!isUsableMs(record.standingMs) || !isUsableMs(record.maxStandingMs)) return;
	const state = stateFor(path);
	state.workletStandingMs = record.standingMs;
	state.workletMaxStandingMs = record.maxStandingMs;
	if (isUsableMs(record.underrunFrames)) state.underrunFrames = record.underrunFrames;
	if (isUsableMs(record.reprimes)) state.reprimes = record.reprimes;
	if (isUsableMs(record.overflowFrames)) state.overflowFrames = record.overflowFrames;
	if (isUsableMs(record.trimmedFrames)) state.trimmedFrames = record.trimmedFrames;
	if (isUsableMs(record.nonFiniteSamples)) state.nonFiniteSamples = record.nonFiniteSamples;
	if (isUsableMs(record.partialFrameSamples)) state.partialFrameSamples = record.partialFrameSamples;
	state.workletUpdatedAtMs = nowMs;
	state.updatedAtMs = nowMs;
	if (nowMs - state.lastLogAtMs >= LOG_INTERVAL_MS) {
		state.lastLogAtMs = nowMs;
		logSink(
			`[studio-latency] path=${path} pcmIpcMs=${state.pcmIpcMs == null ? 'unmeasured' : state.pcmIpcMs.toFixed(1)} ` +
				`pcmIpcMaxMs=${state.pcmIpcMaxMs == null ? 'unmeasured' : state.pcmIpcMaxMs.toFixed(1)} ` +
				`workletStandingMs=${state.workletStandingMs.toFixed(1)} workletMaxStandingMs=${state.workletMaxStandingMs.toFixed(1)} ` +
				`underrunFramesTotal=${state.underrunFrames ?? 'unmeasured'} ` +
				`reprimesTotal=${state.reprimes ?? 'unmeasured'} ` +
				`overflowFramesTotal=${state.overflowFrames ?? 'unmeasured'} ` +
				`trimmedFramesTotal=${state.trimmedFrames ?? 'unmeasured'} ` +
				`nonFiniteSamplesTotal=${state.nonFiniteSamples ?? 'unmeasured'} ` +
				`outputLatencyMs=${state.outputLatencyMs == null ? 'unreported' : state.outputLatencyMs.toFixed(1)} ` +
				`baseLatencyMs=${state.baseLatencyMs == null ? 'unreported' : state.baseLatencyMs.toFixed(1)}`,
		);
	}
}

/** Browser-reported context latencies; absent stays unmeasured. */
export function recordStudioContextLatency(
	path: StudioLatencyPathId,
	context: {readonly baseLatency?: number; readonly outputLatency?: number},
	nowMs: number = Date.now(),
): void {
	const state = stateFor(path);
	state.baseLatencyMs = isUsableMs(context.baseLatency) ? context.baseLatency * 1000 : null;
	state.outputLatencyMs = isUsableMs(context.outputLatency) ? context.outputLatency * 1000 : null;
	state.updatedAtMs = nowMs;
}

const PATH_ORDER = ['voice', 'mix', 'local-monitor', 'mic-test', 'discord-receive'];

export function getStudioLatencySnapshot(): ReadonlyArray<StudioPathLatencySnapshot> {
	return [...pathStates.entries()]
		.sort(([a], [b]) => {
			const rank = (path: string): number => {
				const index = PATH_ORDER.indexOf(path);
				return index === -1 ? PATH_ORDER.length : index;
			};
			return rank(a) - rank(b) || a.localeCompare(b);
		})
		.map(([path, state]) => ({
			path,
			label: studioLatencyPathLabel(path),
			pcmIpcMs: state.pcmIpcMs,
			pcmIpcMaxMs: state.pcmIpcMaxMs,
			workletStandingMs: state.workletStandingMs,
			workletMaxStandingMs: state.workletMaxStandingMs,
			underrunFrames: state.underrunFrames,
			reprimes: state.reprimes,
			overflowFrames: state.overflowFrames,
			trimmedFrames: state.trimmedFrames,
			nonFiniteSamples: state.nonFiniteSamples,
			partialFrameSamples: state.partialFrameSamples,
			outputLatencyMs: state.outputLatencyMs,
			baseLatencyMs: state.baseLatencyMs,
			updatedAtMs: state.updatedAtMs,
			pcmUpdatedAtMs: state.pcmUpdatedAtMs,
			workletUpdatedAtMs: state.workletUpdatedAtMs,
		}));
}

/** Test seam: forget every recorded path. */
export function clearStudioLatencyDiagnostics(): void {
	pathStates.clear();
}

// ---- Display formatting (pure; StudioTab supplies engine data) ----

export interface StudioEngineLatencySlotDisplay {
	readonly slotId: string;
	readonly latencySamples?: number;
	readonly failed?: boolean;
	readonly bypassed?: boolean;
	readonly chain?: string;
}

export interface StudioEngineLatencyDisplay {
	readonly totalMs: number;
	readonly path?: {
		readonly captureRingMs: number;
		readonly engineBlockMs?: number;
		readonly pluginMs?: number;
		readonly voicePluginMs?: number;
		readonly masterPluginMs?: number;
		readonly compensationMs: number;
		readonly bridgeMs?: number;
		readonly workletMs: number;
		readonly estimatedVoiceMs: number;
		readonly estimatedLiveMs: number;
	} | null;
	readonly slots: ReadonlyArray<StudioEngineLatencySlotDisplay>;
}

export interface StudioEngineMeasuredDisplay {
	readonly tickLateMs?: number;
	/** Cumulative since engine start (tickLateMs is the window
	 * maximum). editorLoadAttempts is the current latch size. */
	readonly tickLateCount?: number;
	readonly tickLateTotalMs?: number;
	readonly tickLateLostTicks?: number;
	readonly editorLoadAttempts?: number;
	readonly editorLoadAttemptEvictions?: number;
	readonly captureRingMs?: number;
	readonly captureRingMicMs?: number;
	readonly captureRingInputMs?: number;
	readonly engineProcessMsMax?: number;
}

const ms1 = (value: number): string => `${value.toFixed(1)}ms`;
const ms2 = (value: number): string => `${value.toFixed(2)}ms`;

function freshEntry(
	snapshot: ReadonlyArray<StudioPathLatencySnapshot>,
	path: string,
	nowMs: number,
): StudioPathLatencySnapshot | null {
	const entry = snapshot.find((candidate) => candidate.path === path);
	if (entry == null || nowMs - entry.updatedAtMs > STUDIO_LATENCY_STALE_MS) return null;
	return entry;
}

function pcmSegment(entry: StudioPathLatencySnapshot | null, nowMs: number): string {
	if (entry?.pcmIpcMs == null || nowMs - entry.pcmUpdatedAtMs > STUDIO_LATENCY_STALE_MS) {
		return 'PCM転送 未計測';
	}
	return `PCM転送実測(main→renderer) ${ms1(entry.pcmIpcMs)}（最近最大 ${ms1(entry.pcmIpcMaxMs ?? entry.pcmIpcMs)}）`;
}

function workletSegment(
	entry: StudioPathLatencySnapshot | null,
	designMs: number,
	nowMs: number,
): string {
	if (
		entry?.workletStandingMs == null ||
		nowMs - entry.workletUpdatedAtMs > STUDIO_LATENCY_STALE_MS
	) {
		return `ワークレット滞留 未計測（設計目標 約${designMs.toFixed(0)}ms）`;
	}
	const discards =
		entry.overflowFrames == null && entry.trimmedFrames == null && entry.nonFiniteSamples == null
			? ''
			: `・破棄累計 overflow ${entry.overflowFrames ?? '未計測'} / trim ${entry.trimmedFrames ?? '未計測'}フレーム` +
				`・非有限サンプル ${entry.nonFiniteSamples ?? '未計測'}` +
				`${entry.reprimes == null ? '' : `・再プライム ${entry.reprimes}回`}` +
				`${entry.partialFrameSamples ? `・部分フレーム破棄 ${entry.partialFrameSamples}サンプル` : ''}`;
	return (
		`ワークレット滞留実測 ${ms1(entry.workletStandingMs)}` +
		`（区間最大 ${ms1(entry.workletMaxStandingMs ?? entry.workletStandingMs)}` +
		`${entry.underrunFrames == null ? '' : `・アンダーラン累計 ${entry.underrunFrames}フレーム`}${discards}）`
	);
}

function outputSegment(entry: StudioPathLatencySnapshot | null, publish: boolean): string {
	const reported =
		entry?.outputLatencyMs == null && entry?.baseLatencyMs == null
			? null
			: `ブラウザ報告 output ${entry?.outputLatencyMs == null ? '未報告' : ms1(entry.outputLatencyMs)}` +
				` / base ${entry?.baseLatencyMs == null ? '未報告' : ms1(entry.baseLatencyMs)}（デバイス実測ではない）`;
	if (publish) {
		return `出力 LiveKit送信（${reported ?? 'ブラウザ報告なし'}。ネットワーク／Opus／受信側は未計測・対象外）`;
	}
	return `出力 ${reported ?? '未計測（ブラウザ報告なし）'}`;
}

function engineSegment(measured: StudioEngineMeasuredDisplay | null, blockMs: number): string {
	const process =
		measured?.engineProcessMsMax == null
			? '処理時間 未計測'
			: `処理時間実測最大 ${ms1(measured.engineProcessMsMax)}（ブロック内）`;
	const tick =
		measured?.tickLateMs == null
			? 'ティック遅れ 未計測'
			: `ティック遅れ実測最大 ${ms1(measured.tickLateMs)}`;
	return `エンジン ブロック推定 ${blockMs.toFixed(0)}ms・${process}・${tick}`;
}

function captureSegment(
	measured: StudioEngineMeasuredDisplay | null,
	estimateMs: number,
	kind: 'voice' | 'mix',
): string {
	if (kind === 'voice' && measured?.captureRingMicMs != null) {
		return `キャプチャ滞留実測(マイク) ${ms1(measured.captureRingMicMs)}`;
	}
	if (kind === 'mix' && (measured?.captureRingMicMs != null || measured?.captureRingInputMs != null)) {
		const mic = measured.captureRingMicMs == null ? '未計測' : ms1(measured.captureRingMicMs);
		const input = measured.captureRingInputMs == null ? '未計測' : ms1(measured.captureRingInputMs);
		return `キャプチャ滞留実測 マイク ${mic} / 入力 ${input}`;
	}
	if (measured?.captureRingMs != null) {
		return `キャプチャ滞留実測(最大) ${ms1(measured.captureRingMs)}`;
	}
	return `キャプチャ滞留 未計測（設計推定 約${estimateMs.toFixed(0)}ms）`;
}

/** Per-plugin declared-latency breakdown, grouped by chain. */
export function formatStudioPluginLatencyBreakdown(
	slots: ReadonlyArray<StudioEngineLatencySlotDisplay>,
	slotNameFor?: (slotId: string) => string | undefined,
): string {
	if (slots.length === 0) return 'プラグイン内訳: スロットなし（申告 0.00ms）';
	const describe = (slot: StudioEngineLatencySlotDisplay): string => {
		const name = slotNameFor?.(slot.slotId)?.trim() || slot.slotId;
		const declared =
			slot.latencySamples == null
				? '申告不明'
				: `${ms2(slot.latencySamples / 48)}（${slot.latencySamples} samples）`;
		const state = slot.failed
			? '・読み込み失敗（このトラック無音）'
			: slot.bypassed
				? '・バイパス中（0ms扱い）'
				: '';
		return `${name} ${declared}${state}`;
	};
	// Displayed chains only: fixed ('voice'), additional and Bus
	// (node ids). Master has no chain; a legacy 'master' slot is
	// shown as preserved-but-unwired, never as a live chain.
	const otherChains = [...new Set(slots.map((slot) => slot.chain).filter((chain) => chain !== 'voice'))];
	const groups: Array<[string, ReadonlyArray<StudioEngineLatencySlotDisplay>]> = [
		['固定チェーン', slots.filter((slot) => slot.chain === 'voice')],
		...otherChains.map(
			(chain): [string, ReadonlyArray<StudioEngineLatencySlotDisplay>] => [
				chain === 'master' ? '旧Master（保存のみ・未配線）' : `${chain}チェーン`,
				slots.filter((slot) => slot.chain === chain),
			],
		),
	];
	const parts = groups
		.filter(([, group]) => group.length > 0)
		.map(([label, group]) => `${label}: ${group.map(describe).join(' / ')}`);
	return `プラグイン申告レイテンシ内訳: ${parts.join(' ｜ ')}`;
}

export function formatStudioLatencyDiagnostics(args: {
	readonly latency: StudioEngineLatencyDisplay;
	readonly measured?: StudioEngineMeasuredDisplay | null;
	readonly snapshot: ReadonlyArray<StudioPathLatencySnapshot>;
	readonly slotNameFor?: (slotId: string) => string | undefined;
	readonly droppedPcmFrames?: number;
	readonly nowMs?: number;
}): ReadonlyArray<string> {
	const {latency} = args;
	const measured = args.measured ?? null;
	const nowMs = args.nowMs ?? Date.now();
	const path = latency.path ?? null;
	const captureEstimateMs = path?.captureRingMs ?? 10;
	const blockMs = path?.engineBlockMs ?? 5;
	const workletDesignMs = path?.workletMs ?? 20;
	const voiceEntry = freshEntry(args.snapshot, 'voice', nowMs);
	const mixEntry = freshEntry(args.snapshot, 'mix', nowMs);
	const voicePlugin =
		path?.voicePluginMs != null
			? `プラグイン申告 最長経路 ${ms2(latency.totalMs)}（固定 ${ms2(path.voicePluginMs)}）`
			: `プラグイン申告 最長経路 ${ms2(latency.totalMs)}（チェーン内訳は未報告）`;
	const mixPlugin =
		path == null
			? `補正遅延 未報告・プラグイン申告 最長経路 ${ms2(latency.totalMs)}`
			: `補正遅延 ${ms1(path.compensationMs)}（追加入力を遅らせて固定チェーンと揃える。固定直行と固定→${STEREO_BUS_DISPLAY_NAME}経由の時間差は表示のみで補正対象外）`;
	const lines = [
		`レイテンシ推定合計（設計値ベース。実測断片は重なるため単純加算不可）: ` +
			`固定 約${(path?.estimatedVoiceMs ?? latency.totalMs).toFixed(0)}ms / Master OUT 約${(path?.estimatedLiveMs ?? latency.totalMs).toFixed(0)}ms` +
			`${args.droppedPcmFrames == null ? '' : ` / PCM欠落フレーム累計 ${args.droppedPcmFrames}`}`,
		`固定経路: ${captureSegment(measured, captureEstimateMs, 'voice')} → ${engineSegment(measured, blockMs)} → ` +
			`${voicePlugin} → ${pcmSegment(voiceEntry, nowMs)} → ${workletSegment(voiceEntry, workletDesignMs, nowMs)} → ${outputSegment(voiceEntry, true)}`,
		`Master OUT経路: ${captureSegment(measured, captureEstimateMs, 'mix')} → ${engineSegment(measured, blockMs)} → ` +
			`${mixPlugin} → ${pcmSegment(mixEntry, nowMs)} → ${workletSegment(mixEntry, workletDesignMs, nowMs)} → ${outputSegment(mixEntry, true)}`,
	];
	for (const monitorPath of ['local-monitor', 'mic-test', 'discord-receive']) {
		const entry = freshEntry(args.snapshot, monitorPath, nowMs);
		if (entry == null) continue;
		lines.push(
			`${entry.label}経路: ${pcmSegment(entry, nowMs)} → ${workletSegment(entry, workletDesignMs, nowMs)} → ${outputSegment(entry, false)}` +
				(monitorPath === 'mic-test'
					? '（意図的な返し遅延はマイクテスト欄の表示値を別途加算）'
					: ''),
		);
	}
	for (const entry of args.snapshot) {
		if (!entry.path.startsWith('extra-')) continue;
		if (nowMs - entry.updatedAtMs > STUDIO_LATENCY_STALE_MS) continue;
		lines.push(
			`追加トラック(${entry.path})経路: ${pcmSegment(entry, nowMs)} → ${workletSegment(entry, workletDesignMs, nowMs)} → ${outputSegment(entry, true)}`,
		);
	}
	// Cumulative engine counters, one line only when something
	// was actually lost / evicted: healthy or unreported stays
	// silent (settings concise; these volatile numbers are not
	// in the material key, so they refresh on the cadence only).
	// Since engine start, never the per-second window above.
	const cumulativeParts: Array<string> = [];
	if ((measured?.tickLateCount ?? 0) > 0) {
		cumulativeParts.push(
			`遅れティック ${measured?.tickLateCount}回` +
				(measured?.tickLateTotalMs == null ? '' : `・喪失 ${ms1(measured.tickLateTotalMs)}`) +
				(measured?.tickLateLostTicks == null ? '' : `（約${measured.tickLateLostTicks}ティック）`),
		);
	}
	if ((measured?.editorLoadAttemptEvictions ?? 0) > 0) {
		cumulativeParts.push(
			`エディタ試行ラッチ追い出し ${measured?.editorLoadAttemptEvictions}件` +
				(measured?.editorLoadAttempts == null ? '' : `（現在 ${measured.editorLoadAttempts}件）`),
		);
	}
	if (cumulativeParts.length > 0) {
		lines.push(`エンジン起動後累計: ${cumulativeParts.join('・')}`);
	}
	lines.push(formatStudioPluginLatencyBreakdown(latency.slots, args.slotNameFor));
	return lines;
}
