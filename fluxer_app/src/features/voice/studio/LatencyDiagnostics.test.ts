// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	clearStudioLatencyDiagnostics,
	formatStudioLatencyDiagnostics,
	formatStudioPluginLatencyBreakdown,
	getStudioLatencySnapshot,
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
	setStudioLatencyLogSink,
	studioLatencyPathForBus,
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
		expect(lines.join('\n')).toContain('破棄累計 overflow 30 / trim 45フレーム');
		expect(lines.join('\n')).toContain('非有限サンプル 3');
		expect(lines.join('\n')).toContain('再プライム 2回');
		expect(lines.join('\n')).toContain('部分フレーム破棄 4サンプル');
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
			droppedPcmFrames: 3,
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
		expect(text).toContain('アンダーラン累計 12フレーム');
		expect(text).toContain('ネットワーク／Opus／受信側は未計測');
		expect(text).toContain('PCM欠落フレーム累計 3');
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

describe('cumulative engine counters line', () => {
	it('labels loss as since-engine-start cumulative, once, and stays silent when healthy or absent', () => {
		const lost = formatStudioLatencyDiagnostics({
			latency,
			measured: {
				tickLateMs: 4.7,
				tickLateCount: 7,
				tickLateTotalMs: 15.25,
				tickLateLostTicks: 3,
				editorLoadAttempts: 256,
				editorLoadAttemptEvictions: 2,
			},
			snapshot: [],
			nowMs: 1000,
		});
		const cumulative = lost.filter((line) => line.startsWith('エンジン起動後累計'));
		expect(cumulative).toHaveLength(1);
		expect(cumulative[0]).toContain('遅れティック 7回・喪失 15.3ms（約3ティック）');
		expect(cumulative[0]).toContain('エディタ試行ラッチ追い出し 2件（現在 256件）');
		for (const measured of [
			{tickLateMs: 0, tickLateCount: 0, tickLateTotalMs: 0, tickLateLostTicks: 0, editorLoadAttempts: 3, editorLoadAttemptEvictions: 0},
			{tickLateMs: 1.5},
			null,
		]) {
			const lines = formatStudioLatencyDiagnostics({latency, measured, snapshot: [], nowMs: 1000});
			expect(lines.join('\n')).not.toContain('エンジン起動後累計');
		}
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
