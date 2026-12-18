// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	clearStudioLatencyDiagnostics,
	formatStudioLatencyDiagnostics,
	formatStudioLatencyValueLines,
	formatStudioPluginLatencyBreakdown,
	getStudioLatencySnapshot,
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
	claimStudioWorkletPath,
	releaseStudioWorkletPath,
	setStudioLatencyLogSink,
	studioLatencyPathForBus,
	studioWorkletCounterDebugSection,
} from './LatencyDiagnostics';

const latency = {
	totalMs: 3,
	path: {
		captureRingMs: 10,
		engineBlockMs: 5,
		pluginMs: 3,
		voicePluginMs: 2,
		masterPluginMs: 1,
		compensationMs: 12,
		bridgeMs: 0,
		workletMs: 20,
		estimatedVoiceMs: 38,
		estimatedLiveMs: 48,
	},
	slots: [
		{slotId: 'voice-1', latencySamples: 96, chain: 'voice'},
		{slotId: 'master-1', latencySamples: 48, chain: 'master'},
		{slotId: 'master-2', latencySamples: 0, chain: 'master', failed: true},
	],
};

beforeEach(() => {
	clearStudioLatencyDiagnostics();
	setStudioLatencyLogSink(() => undefined);
});
afterEach(() => {
	setStudioLatencyLogSink(null);
});

describe('latency diagnostics recording', () => {
	it('measures main->renderer PCM transfer from the epoch stamp', () => {
		recordStudioPcmReceipt(1, 1000, 1007);
		recordStudioPcmReceipt(1, 2000, 2012);
		const mix = getStudioLatencySnapshot().find((entry) => entry.path === 'mix');
		expect(mix?.pcmIpcMs).toBe(12);
		expect(mix?.pcmIpcMaxMs).toBe(12);
	});

	it('Master OUT is bus 1 for publish, Monitor and mic test (no 254/255 paths)', () => {
		expect(studioLatencyPathForBus(1)).toBe('mix');
		expect(studioLatencyPathForBus(254)).not.toBe('local-monitor');
		expect(studioLatencyPathForBus(255)).not.toBe('mic-test');
		// Local players record their bus-1 receipts under their
		// own path so playback latency stays separable.
		recordStudioPcmReceipt(1, 1000, 1009, 'local-monitor');
		recordStudioPcmReceipt(1, 2000, 2011, 'mic-test');
		const snapshot = getStudioLatencySnapshot();
		expect(snapshot.find((entry) => entry.path === 'local-monitor')?.pcmIpcMs).toBe(9);
		expect(snapshot.find((entry) => entry.path === 'mic-test')?.pcmIpcMs).toBe(11);
		expect(snapshot.find((entry) => entry.path === 'mix')).toBeUndefined();
	});

	it('ignores implausible stamps instead of displaying them', () => {
		recordStudioPcmReceipt(0, undefined, 1000);
		recordStudioPcmReceipt(0, 2000, 1000); // future stamp
		recordStudioPcmReceipt(0, 0, 60000); // stale frame
		expect(getStudioLatencySnapshot()).toEqual([]);
	});

	it('records worklet stats and browser-reported context latency', () => {
		recordStudioWorkletStats(
			'local-monitor',
			{type: 'studio-latency-stats', standingMs: 18, maxStandingMs: 25, underrunFrames: 300},
			5000,
		);
		recordStudioContextLatency('local-monitor', {baseLatency: 0.005, outputLatency: 0.01}, 5000);
		const entry = getStudioLatencySnapshot()[0];
		expect(entry).toMatchObject({
			path: 'local-monitor',
			workletStandingMs: 18,
			workletMaxStandingMs: 25,
			underrunFrames: 300,
			baseLatencyMs: 5,
			outputLatencyMs: 10,
		});
	});

	it('records ring discard counters (overflow/trim/non-finite/reprimes)', () => {
		recordStudioWorkletStats(
			'discord-receive',
			{
				type: 'studio-latency-stats', standingMs: 120, maxStandingMs: 140,
				underrunFrames: 10, reprimes: 2, overflowFrames: 30,
				trimmedFrames: 45, nonFiniteSamples: 3, partialFrameSamples: 4,
			},
			6000,
		);
		const entry = getStudioLatencySnapshot().find((e) => e.path === 'discord-receive');
		expect(entry).toMatchObject({
			reprimes: 2, overflowFrames: 30, trimmedFrames: 45, nonFiniteSamples: 3, partialFrameSamples: 4,
		});
		const lines = formatStudioLatencyDiagnostics({
			latency, measured: null, snapshot: getStudioLatencySnapshot(), nowMs: 6000,
		});
		// 04 ruling: settings latency lines carry no counters;
		// the same counters are the 音声デバッグ section.
		expect(lines.join('\n')).not.toContain('overflow');
		expect(lines.join('\n')).not.toContain('再プライム');
		expect(studioWorkletCounterDebugSection()).toContainEqual(
			expect.objectContaining({
				route: 'discord-receive', underrunFrames: 10, reprimes: 2, overflowFrames: 30,
				trimmedFrames: 45, nonFiniteSamples: 3, partialFrameSamples: 4,
			}),
		);
	});

	it('logs at most once per 10 s per path', () => {
		const lines: Array<string> = [];
		setStudioLatencyLogSink((line) => lines.push(line));
		const stats = {type: 'studio-latency-stats', standingMs: 20, maxStandingMs: 20, underrunFrames: 0};
		recordStudioWorkletStats('mix', stats, 100000);
		recordStudioWorkletStats('mix', stats, 101000);
		recordStudioWorkletStats('mix', stats, 110000);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain('[studio-latency] path=mix');
		expect(lines[0]).toContain('workletStandingMs=20.0');
	});
});

describe('formatStudioLatencyDiagnostics', () => {
	it('labels measured, declared, configured and estimated fragments honestly', () => {
		recordStudioPcmReceipt(0, 10000, 10004);
		recordStudioWorkletStats(
			'voice',
			{type: 'studio-latency-stats', standingMs: 19, maxStandingMs: 24, underrunFrames: 12},
			10004,
		);
		const lines = formatStudioLatencyDiagnostics({
			latency,
			measured: {
				tickLateMs: 1.5,
				captureRingMs: 14,
				captureRingMicMs: 8,
				captureRingInputMs: 14,
				engineProcessMsMax: 2.5,
			},
			snapshot: getStudioLatencySnapshot(),
			slotNameFor: (slotId) => ({'voice-1': 'Voice EQ', 'master-1': 'Master Limiter'})[slotId],
			nowMs: 10004,
		});
		const text = lines.join('\n');
		expect(text).toContain('推定合計（設計値ベース');
		expect(text).toContain('固定 約38ms / Master OUT 約48ms');
		expect(text).toContain('キャプチャ滞留実測(マイク) 8.0ms');
		expect(text).toContain('入力 14.0ms');
		expect(text).toContain('ブロック推定 5ms');
		expect(text).toContain('処理時間実測最大 2.5ms');
		expect(text).toContain('ティック遅れ実測最大 1.5ms');
		expect(text).toContain('プラグイン申告 最長経路');
		expect(text).toContain('補正遅延 12.0ms（追加入力を遅らせて固定チェーンと揃える。固定直行と固定→Bus1経由の時間差は表示のみで補正対象外）');
		expect(text).toContain('PCM転送実測(main→renderer) 4.0ms');
		expect(text).toContain('ワークレット滞留実測 19.0ms');
		expect(text).not.toContain('アンダーラン累計');
		expect(text).toContain('ネットワーク／Opus／受信側は未計測');
		expect(text).not.toContain('PCM欠落');
		// Per-plugin breakdown with names and ms.
		expect(text).toContain('固定チェーン: Voice EQ 2.00ms（96 samples）');
		expect(text).toContain('旧Master（保存のみ・未配線）: Master Limiter 1.00ms（48 samples）');
		expect(text).toContain('master-2 0.00ms（0 samples）・読み込み失敗（このトラック無音）');
	});

	it('shows unmeasured segments as unmeasured, never as zero', () => {
		const lines = formatStudioLatencyDiagnostics({
			latency: {...latency, path: null, slots: []},
			measured: null,
			snapshot: [],
			nowMs: 1000,
		});
		const text = lines.join('\n');
		expect(text).toContain('キャプチャ滞留 未計測（設計推定 約10ms）');
		expect(text).toContain('PCM転送 未計測');
		expect(text).toContain('ワークレット滞留 未計測（設計目標 約20ms）');
		expect(text).toContain('プラグイン内訳: スロットなし（申告 0.00ms）');
	});

	it('treats stale snapshot data as unmeasured', () => {
		recordStudioWorkletStats(
			'mix',
			{type: 'studio-latency-stats', standingMs: 20, maxStandingMs: 20, underrunFrames: 0},
			1000,
		);
		const lines = formatStudioLatencyDiagnostics({
			latency,
			measured: null,
			snapshot: getStudioLatencySnapshot(),
			nowMs: 1000 + 60000,
		});
		expect(lines.join('\n')).toContain('ワークレット滞留 未計測');
	});

	it('does not let fresh PCM receipts make stale worklet data look current', () => {
		recordStudioWorkletStats(
			'voice',
			{type: 'studio-latency-stats', standingMs: 20, maxStandingMs: 20, underrunFrames: 0},
			1000,
		);
		recordStudioPcmReceipt(0, 100000, 100004);
		const lines = formatStudioLatencyDiagnostics({
			latency,
			measured: null,
			snapshot: getStudioLatencySnapshot(),
			nowMs: 100004,
		});
		const text = lines.join('\n');
		expect(text).toContain('PCM転送実測(main→renderer) 4.0ms');
		expect(text).toContain('ワークレット滞留 未計測');
	});
});

describe('cumulative engine counters (音声デバッグ only)', () => {
	it('settings latency lines carry the tick-late total VALUE (ruling 2), never the counters', () => {
		const lost = formatStudioLatencyDiagnostics({
			latency,
			measured: {tickLateMs: 4.7, tickLateCount: 7, tickLateTotalMs: 15.25, tickLateLostTicks: 3, editorLoadAttempts: 256, editorLoadAttemptEvictions: 2},
			snapshot: [], nowMs: 1000,
		}).join('\n');
		// tickLateTotalMs is a latency value: this display group
		// is its home (it strips from 音声デバッグ). The count
		// beside it stays debug evidence only.
		expect(lost).toContain('エンジン ティック遅れ累積 15.3ms（エンジン起動後）');
		expect(lost).not.toContain('遅れティック 7回');
		expect(lost).not.toContain('tickLateCount');
		expect(lost).not.toContain('追い出し');
		const healthy = formatStudioLatencyDiagnostics({
			latency,
			measured: {tickLateMs: 0, tickLateCount: 0, tickLateTotalMs: 0, tickLateLostTicks: 0, editorLoadAttempts: 3, editorLoadAttemptEvictions: 0},
			snapshot: [], nowMs: 1000,
		}).join('\n');
		expect(healthy).toContain('エンジン ティック遅れ累積 0.0ms（エンジン起動後）');
		const unmeasured = formatStudioLatencyDiagnostics({latency, measured: null, snapshot: [], nowMs: 1000}).join('\n');
		expect(unmeasured).toContain('エンジン ティック遅れ累積 未計測');
	});
});

describe('Discord receive latency lines (ruling 2: display destination in settings)', () => {
	it('shows adaptive window and jitter p95 while receiving', () => {
		const lines = formatStudioLatencyValueLines({
			measured: {tickLateTotalMs: 15.25},
			discordReceive: {adaptiveWindowMs: 137, jitterP95Ms: 42.4, receiving: true, voiceStatus: 'ready'},
		});
		expect(lines[0]).toBe('Discord受信レイテンシ: 適応窓 137.0ms・jitter p95 42.4ms');
		expect(lines[1]).toContain('ティック遅れ累積 15.3ms');
	});

	it('distinguishes 未接続 from 未計測 and never shows the default window as measured', () => {
		expect(formatStudioLatencyValueLines({
			discordReceive: {adaptiveWindowMs: 80, jitterP95Ms: 0, receiving: false, voiceStatus: 'idle'},
		})[0]).toBe('Discord受信レイテンシ: 未接続（受信なし・idle）');
		expect(formatStudioLatencyValueLines({discordReceive: null})[0])
			.toBe('Discord受信レイテンシ: 未計測（状態未取得）');
		expect(formatStudioLatencyValueLines({
			discordReceive: {adaptiveWindowMs: null, jitterP95Ms: null, receiving: true, voiceStatus: 'ready'},
		})[0]).toBe('Discord受信レイテンシ: 適応窓 未計測・jitter p95 未計測');
	});

	it('keeps its destination inside the full latency lines too', () => {
		const text = formatStudioLatencyDiagnostics({
			latency,
			measured: {tickLateTotalMs: 3},
			discordReceive: {adaptiveWindowMs: 90, jitterP95Ms: 12, receiving: true, voiceStatus: 'ready'},
			snapshot: [], nowMs: 1000,
		}).join('\n');
		expect(text).toContain('Discord受信レイテンシ: 適応窓 90.0ms・jitter p95 12.0ms');
		expect(text).toContain('エンジン ティック遅れ累積 3.0ms（エンジン起動後）');
	});
});

describe('formatStudioPluginLatencyBreakdown', () => {
	it('marks bypassed slots and unknown chains', () => {
		const text = formatStudioPluginLatencyBreakdown([
			{slotId: 'a', latencySamples: 0, bypassed: true},
			{slotId: 'b', latencySamples: 240, chain: 'voice'},
		]);
		expect(text).toContain('a 0.00ms（0 samples）・バイパス中（0ms扱い）');
		expect(text).toContain('固定チェーン: b 5.00ms（240 samples）');
	});
});

describe('.94 worklet node ownership', () => {
	it('stale node stats are dropped+counted, live node wins', () => {
		const stats = (standingMs: number) => ({
			type: 'studio-latency-stats',
			standingMs,
			maxStandingMs: standingMs,
		});
		const oldToken = claimStudioWorkletPath('mix');
		recordStudioWorkletStats('mix', stats(10), 1000, oldToken);
		const newToken = claimStudioWorkletPath('mix');
		recordStudioWorkletStats('mix', stats(99), 2000, oldToken);
		recordStudioWorkletStats('mix', stats(20), 3000, newToken);
		const mix = getStudioLatencySnapshot().find((e) => e.path === 'mix');
		expect(mix?.workletStandingMs).toBe(20);
		expect(mix?.staleWorkletStatsDropped).toBe(1);
		releaseStudioWorkletPath('mix', newToken);
		recordStudioWorkletStats('mix', stats(77), 4000, newToken);
		const after = getStudioLatencySnapshot().find((e) => e.path === 'mix');
		expect(after?.workletStandingMs).toBe(20);
		expect(after?.staleWorkletStatsDropped).toBe(2);
	});
});

describe('worklet change points (.95 long run)', () => {
	it('dates first/last increases, counts node resets and signs the ring balance', () => {
		const stats = (over: Record<string, number>) => ({
			type: 'studio-latency-stats', standingMs: 20, maxStandingMs: 30,
			underrunFrames: 0, overflowFrames: 0, trimmedFrames: 0, reprimes: 0, ...over,
		});
		recordStudioWorkletStats('voice', stats({}), 1000);
		recordStudioWorkletStats('voice', stats({underrunFrames: 480, reprimes: 1}), 2000);
		recordStudioWorkletStats('voice', stats({underrunFrames: 480, reprimes: 1, trimmedFrames: 960}), 3000);
		recordStudioWorkletStats('voice', stats({underrunFrames: 960, reprimes: 1, trimmedFrames: 960}), 9000);
		let section = studioWorkletCounterDebugSection()[0];
		expect(section).toMatchObject({
			workletStatsReports: 4, workletCounterResets: 0,
			firstUnderrunAtMs: 2000, lastUnderrunAtMs: 9000,
			firstRingDiscardAtMs: 3000, lastRingDiscardAtMs: 3000,
			lastReprimeAtMs: 2000, signedRingBalanceFrames: 0,
		});
		// Replacement node: totals restart, counted once.
		recordStudioWorkletStats('voice', stats({underrunFrames: 10}), 10000);
		section = studioWorkletCounterDebugSection()[0];
		expect(section?.workletCounterResets).toBe(1);
		expect(section?.signedRingBalanceFrames).toBe(-10);
	});
});
