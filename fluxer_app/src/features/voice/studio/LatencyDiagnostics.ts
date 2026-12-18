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
	/** 'burst-gap-unverified' while the Master reprime premise
	 * awaits a real-device copy; null = unreported. */
	readonly reprimePremise: string | null;
	readonly underrunEpisodesOver480Frames: number | null;
	readonly maxContinuousUnderrunFrames: number | null;
	readonly maxInputChunkFrames: number | null;
	readonly maxFramesBetweenInputChunks: number | null;
	readonly unprimedFramesAfterReprime: number | null;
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
	/** Stats from a superseded worklet node dropped by
	 * node-identity token (.94: multiple processors wrote
	 * one path, last writer won, activation proof read a
	 * dead node's counters). */
	readonly staleWorkletStatsDropped: number;
	/** Change points (.95: a cumulative underrun/trim total
	 * cannot separate one startup outage from crackle still
	 * running at copy time, and short send gaps do not move
	 * RTP bytes enough to name them there). Wall stamps of
	 * the first/last stats report in which each counter
	 * INCREASED, report count, and counter resets (a total
	 * going backwards = a replacement node, whose totals
	 * restart under the same path). */
	readonly workletStatsReports: number;
	readonly workletCounterResets: number;
	readonly firstUnderrunAtMs: number | null;
	readonly lastUnderrunAtMs: number | null;
	readonly firstRingDiscardAtMs: number | null;
	readonly lastRingDiscardAtMs: number | null;
	readonly lastReprimeAtMs: number | null;
}

interface MutablePathState {
	pcmIpcMs: number | null;
	pcmIpcMaxMs: number | null;
	lastPcmReceiptAtMs: number;
	workletStandingMs: number | null;
	workletMaxStandingMs: number | null;
	underrunFrames: number | null;
	reprimes: number | null;
	reprimePremise: string | null;
	underrunEpisodesOver480Frames: number | null;
	maxContinuousUnderrunFrames: number | null;
	maxInputChunkFrames: number | null;
	maxFramesBetweenInputChunks: number | null;
	unprimedFramesAfterReprime: number | null;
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
	staleWorkletStatsDropped: number;
	workletStatsReports: number;
	workletCounterResets: number;
	firstUnderrunAtMs: number | null;
	lastUnderrunAtMs: number | null;
	firstRingDiscardAtMs: number | null;
	lastRingDiscardAtMs: number | null;
	lastReprimeAtMs: number | null;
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
			reprimePremise: null,
			underrunEpisodesOver480Frames: null,
			maxContinuousUnderrunFrames: null,
			maxInputChunkFrames: null,
			maxFramesBetweenInputChunks: null,
			unprimedFramesAfterReprime: null,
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
			staleWorkletStatsDropped: 0,
			workletStatsReports: 0,
			workletCounterResets: 0,
			firstUnderrunAtMs: null,
			lastUnderrunAtMs: null,
			firstRingDiscardAtMs: null,
			lastRingDiscardAtMs: null,
			lastReprimeAtMs: null,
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

/** Node-identity ownership per path: exactly one live
 * worklet node may write a path's stats. A replacement
 * claims the path (new token); the old node's late stats
 * are dropped+counted, never overwriting the live node. */
const workletPathOwners = new Map<StudioLatencyPathId, object>();
export function claimStudioWorkletPath(path: StudioLatencyPathId): object {
	const token = {};
	workletPathOwners.set(path, token);
	return token;
}
export function releaseStudioWorkletPath(path: StudioLatencyPathId, token: object): void {
	if (workletPathOwners.get(path) === token) workletPathOwners.delete(path);
}

export function recordStudioWorkletStats(
	path: StudioLatencyPathId,
	stats: unknown,
	nowMs: number = Date.now(),
	token?: object,
): void {
	if (token != null && workletPathOwners.get(path) !== token) {
		stateFor(path).staleWorkletStatsDropped += 1;
		return;
	}
	if (stats == null || typeof stats !== 'object') return;
	const record = stats as Record<string, unknown>;
	if (record.type !== 'studio-latency-stats') return;
	if (!isUsableMs(record.standingMs) || !isUsableMs(record.maxStandingMs)) return;
	const state = stateFor(path);
	state.workletStatsReports += 1;
	// Increase/reset detection against the previous report of
	// THIS path, before the totals below overwrite it. A first
	// report already carrying a total counts as an increase
	// (the loss happened, this report is its first sighting);
	// a backwards total is a replacement node, counted once
	// per report however many counters restarted together.
	{
		const previous = {
			underrun: state.underrunFrames,
			discard:
				state.overflowFrames == null && state.trimmedFrames == null
					? null
					: (state.overflowFrames ?? 0) + (state.trimmedFrames ?? 0),
			reprimes: state.reprimes,
		};
		const discard =
			isUsableMs(record.overflowFrames) || isUsableMs(record.trimmedFrames)
				? (isUsableMs(record.overflowFrames) ? record.overflowFrames : (state.overflowFrames ?? 0)) +
					(isUsableMs(record.trimmedFrames) ? record.trimmedFrames : (state.trimmedFrames ?? 0))
				: null;
		const pairs = [
			[previous.underrun, isUsableMs(record.underrunFrames) ? record.underrunFrames : null],
			[previous.discard, discard],
			[previous.reprimes, isUsableMs(record.reprimes) ? record.reprimes : null],
		] as const;
		if (pairs.some(([before, after]) => before != null && after != null && after < before)) {
			state.workletCounterResets += 1;
		}
		const increased = (before: number | null, after: number | null): boolean =>
			after != null && after > (before ?? 0);
		if (increased(pairs[0][0], pairs[0][1])) {
			state.firstUnderrunAtMs ??= nowMs;
			state.lastUnderrunAtMs = nowMs;
		}
		if (increased(pairs[1][0], pairs[1][1])) {
			state.firstRingDiscardAtMs ??= nowMs;
			state.lastRingDiscardAtMs = nowMs;
		}
		if (increased(pairs[2][0], pairs[2][1])) state.lastReprimeAtMs = nowMs;
	}
	state.workletStandingMs = record.standingMs;
	state.workletMaxStandingMs = record.maxStandingMs;
	if (isUsableMs(record.underrunFrames)) state.underrunFrames = record.underrunFrames;
	if (isUsableMs(record.reprimes)) state.reprimes = record.reprimes;
	if (typeof record.reprimePremise === 'string') state.reprimePremise = record.reprimePremise;
	if (isUsableMs(record.underrunEpisodesOver480Frames)) state.underrunEpisodesOver480Frames = record.underrunEpisodesOver480Frames;
	if (isUsableMs(record.maxContinuousUnderrunFrames)) state.maxContinuousUnderrunFrames = record.maxContinuousUnderrunFrames;
	if (isUsableMs(record.maxInputChunkFrames)) state.maxInputChunkFrames = record.maxInputChunkFrames;
	if (isUsableMs(record.maxFramesBetweenInputChunks)) state.maxFramesBetweenInputChunks = record.maxFramesBetweenInputChunks;
	if (isUsableMs(record.unprimedFramesAfterReprime)) state.unprimedFramesAfterReprime = record.unprimedFramesAfterReprime;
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
				`reprimePremise=${state.reprimePremise ?? 'unmeasured'} ` +
				`underrunEpisodesOver480Frames=${state.underrunEpisodesOver480Frames ?? 'unmeasured'} ` +
				`maxInputChunkFrames=${state.maxInputChunkFrames ?? 'unmeasured'} ` +
				`maxFramesBetweenInputChunks=${state.maxFramesBetweenInputChunks ?? 'unmeasured'} ` +
				`unprimedFramesAfterReprime=${state.unprimedFramesAfterReprime ?? 'unmeasured'} ` +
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
			reprimePremise: state.reprimePremise,
			underrunEpisodesOver480Frames: state.underrunEpisodesOver480Frames,
			maxContinuousUnderrunFrames: state.maxContinuousUnderrunFrames,
			maxInputChunkFrames: state.maxInputChunkFrames,
			maxFramesBetweenInputChunks: state.maxFramesBetweenInputChunks,
			unprimedFramesAfterReprime: state.unprimedFramesAfterReprime,
			overflowFrames: state.overflowFrames,
			trimmedFrames: state.trimmedFrames,
			nonFiniteSamples: state.nonFiniteSamples,
			partialFrameSamples: state.partialFrameSamples,
			outputLatencyMs: state.outputLatencyMs,
			baseLatencyMs: state.baseLatencyMs,
			updatedAtMs: state.updatedAtMs,
			pcmUpdatedAtMs: state.pcmUpdatedAtMs,
			workletUpdatedAtMs: state.workletUpdatedAtMs,
			staleWorkletStatsDropped: state.staleWorkletStatsDropped,
			workletStatsReports: state.workletStatsReports,
			workletCounterResets: state.workletCounterResets,
			firstUnderrunAtMs: state.firstUnderrunAtMs,
			lastUnderrunAtMs: state.lastUnderrunAtMs,
			firstRingDiscardAtMs: state.firstRingDiscardAtMs,
			lastRingDiscardAtMs: state.lastRingDiscardAtMs,
			lastReprimeAtMs: state.lastReprimeAtMs,
		}));
}

/**
 * 音声デバッグ section for the per-path worklet counters
 * (underrun / overflow / trim / non-finite / reprimes /
 * partial-frame). The settings latency lines carry latency
 * values only (04 ruling 2026-12-18: counters to 音声デバッグ),
 * and these renderer path counters rode no debug section
 * before, so this is their aggregation home. Route ids are
 * the fixed path enums / bus numbers, never device or user
 * identity; unmeasured stays null.
 */
export function studioWorkletCounterDebugSection(): ReadonlyArray<Record<string, unknown>> {
	return getStudioLatencySnapshot().map((entry) => ({
		route: entry.path,
		underrunFrames: entry.underrunFrames,
		reprimes: entry.reprimes,
		reprimePremise: entry.reprimePremise,
		underrunEpisodesOver480Frames: entry.underrunEpisodesOver480Frames,
		maxContinuousUnderrunFrames: entry.maxContinuousUnderrunFrames,
		maxInputChunkFrames: entry.maxInputChunkFrames,
		maxFramesBetweenInputChunks: entry.maxFramesBetweenInputChunks,
		unprimedFramesAfterReprime: entry.unprimedFramesAfterReprime,
		overflowFrames: entry.overflowFrames,
		trimmedFrames: entry.trimmedFrames,
		nonFiniteSamples: entry.nonFiniteSamples,
		partialFrameSamples: entry.partialFrameSamples,
		workletUpdatedAtMs: entry.workletUpdatedAtMs,
		staleWorkletStatsDropped: entry.staleWorkletStatsDropped,
		// Freshness of the PCM fragment beside the worklet one
		// (a live ring under a dead feed read current before),
		// plus the increase change points and node resets.
		pcmUpdatedAtMs: entry.pcmUpdatedAtMs,
		workletStatsReports: entry.workletStatsReports,
		workletCounterResets: entry.workletCounterResets,
		firstUnderrunAtMs: entry.firstUnderrunAtMs,
		lastUnderrunAtMs: entry.lastUnderrunAtMs,
		firstRingDiscardAtMs: entry.firstRingDiscardAtMs,
		lastRingDiscardAtMs: entry.lastRingDiscardAtMs,
		lastReprimeAtMs: entry.lastReprimeAtMs,
		// Signed ring balance: discards (overflow+trim, input
		// fast) minus underrun silence (input slow/starved).
		// Derivable from the totals above, stated because the
		// SIGN is the drift verdict and a copy reader should
		// not have to reconstruct which totals pair. Null
		// until both sides were reported.
		signedRingBalanceFrames:
			entry.underrunFrames == null || (entry.overflowFrames == null && entry.trimmedFrames == null)
				? null
				: (entry.overflowFrames ?? 0) + (entry.trimmedFrames ?? 0) - entry.underrunFrames,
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
	// Latency values only: underrun/discard/reprime counters
	// are in 音声デバッグ (studioWorkletCounterDebugSection).
	return (
		`ワークレット滞留実測 ${ms1(entry.workletStandingMs)}` +
		`（区間最大 ${ms1(entry.workletMaxStandingMs ?? entry.workletStandingMs)}）`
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

/**
 * Discord receive latency values (04 ruling 2026-12-18
 * 01:57 JST ruling 2): the adaptive reorder window and jitter
 * p95 are latency values, so their home is this settings
 * latency display group — never 音声デバッグ (the sanitizer
 * strips adaptiveWindowMs / jitterP95Ms there) and never
 * without a display destination. Wired from main through
 * engineStatus.discordReceiveLatency; receiving / voiceStatus
 * distinguish 未接続 from 未計測 so the adapter's default
 * window is never shown as a measurement.
 */
export interface DiscordReceiveLatencyDisplay {
	readonly adaptiveWindowMs?: number | null;
	readonly jitterP95Ms?: number | null;
	readonly receiving?: boolean | null;
	readonly voiceStatus?: string | null;
}

function discordReceiveLatencyLine(
	discordReceive: DiscordReceiveLatencyDisplay | null | undefined,
): string {
	if (discordReceive == null) {
		return 'Discord受信レイテンシ: 未計測（状態未取得）';
	}
	if (discordReceive.receiving !== true) {
		const status = discordReceive.voiceStatus ? `・${discordReceive.voiceStatus}` : '';
		return `Discord受信レイテンシ: 未接続（受信なし${status}）`;
	}
	const window =
		discordReceive.adaptiveWindowMs == null || !Number.isFinite(discordReceive.adaptiveWindowMs)
			? '未計測'
			: ms1(discordReceive.adaptiveWindowMs);
	const jitterP95 =
		discordReceive.jitterP95Ms == null || !Number.isFinite(discordReceive.jitterP95Ms)
			? '未計測'
			: ms1(discordReceive.jitterP95Ms);
	return `Discord受信レイテンシ: 適応窓 ${window}・jitter p95 ${jitterP95}`;
}

/**
 * Latency-value lines that must keep a display destination
 * even when the engine latency object is absent (engine
 * stopped / not yet reported): Discord receive adaptive
 * window + jitter p95 and the cumulative tick-late total
 * (ruling 2). Values only — the tick-late COUNT stays in
 * 音声デバッグ (tickLateCount evidence there), so no counter
 * rides this line.
 */
export function formatStudioLatencyValueLines(args: {
	readonly measured?: StudioEngineMeasuredDisplay | null;
	readonly discordReceive?: DiscordReceiveLatencyDisplay | null;
}): ReadonlyArray<string> {
	const tickLateTotal = args.measured?.tickLateTotalMs;
	return [
		discordReceiveLatencyLine(args.discordReceive),
		tickLateTotal == null || !Number.isFinite(tickLateTotal)
			? 'エンジン ティック遅れ累積 未計測'
			: `エンジン ティック遅れ累積 ${ms1(tickLateTotal)}（エンジン起動後）`,
	];
}

export function formatStudioLatencyDiagnostics(args: {
	readonly latency: StudioEngineLatencyDisplay;
	readonly measured?: StudioEngineMeasuredDisplay | null;
	readonly discordReceive?: DiscordReceiveLatencyDisplay | null;
	readonly snapshot: ReadonlyArray<StudioPathLatencySnapshot>;
	readonly slotNameFor?: (slotId: string) => string | undefined;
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
			`固定 約${(path?.estimatedVoiceMs ?? latency.totalMs).toFixed(0)}ms / Master OUT 約${(path?.estimatedLiveMs ?? latency.totalMs).toFixed(0)}ms`,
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
	// Cumulative engine counters (late-tick count, editor
	// latch evictions, dropped PCM) are in 音声デバッグ, whose
	// engine snapshot carries them; settings keeps latency
	// values, including the ruling-2 Discord receive window /
	// jitter p95 and the tick-late total (value only).
	lines.push(
		...formatStudioLatencyValueLines({measured, discordReceive: args.discordReceive}),
	);
	lines.push(formatStudioPluginLatencyBreakdown(latency.slots, args.slotNameFor));
	return lines;
}
