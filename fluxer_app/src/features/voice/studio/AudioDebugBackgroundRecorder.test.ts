// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	BACKGROUND_UNCHANGED_HEARTBEAT_MS,
	createBackgroundRecorder,
	snapshotChangeKey,
} from './AudioDebugBackgroundRecorder';

describe('AudioDebugBackgroundRecorder', () => {
	it('appends immediately on start and every tick while popup closed', async () => {
		let builds = 0;
		const appended: Array<string> = [];
		const recorder = createBackgroundRecorder({
			buildSnapshot: async () => `取得時刻: t${builds}\ncounters=${builds++}`,
			append: async (text) => {
				appended.push(text);
				return true;
			},
			isPopupOpen: () => false,
			setTimer: () => 1,
			clearTimer: () => undefined,
		});
		recorder.start();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		await recorder.tickNow();
		expect(appended).toHaveLength(2);
		expect(recorder.stats().appended).toBe(2);
	});

	it('skips while popup open (popup cadence covers it)', async () => {
		const recorder = createBackgroundRecorder({
			buildSnapshot: async () => 'x',
			append: async () => true,
			isPopupOpen: () => true,
		});
		await recorder.tickNow();
		expect(recorder.stats()).toMatchObject({appended: 0, skippedPopupOpen: 1});
	});

	it('thins unchanged snapshots to heartbeat, appends on change', async () => {
		let now = 0;
		let value = 1;
		const appended: Array<string> = [];
		const recorder = createBackgroundRecorder({
			buildSnapshot: async () => `取得時刻: ${now}\ncounters=${value}`,
			append: async (text) => {
				appended.push(text);
				return true;
			},
			isPopupOpen: () => false,
			nowMs: () => now,
		});
		await recorder.tickNow();
		now += 60_000;
		await recorder.tickNow(); // unchanged: thinned
		expect(appended).toHaveLength(1);
		expect(recorder.stats().skippedUnchanged).toBe(1);
		value = 2;
		now += 60_000;
		await recorder.tickNow(); // changed: appends
		expect(appended).toHaveLength(2);
		now += BACKGROUND_UNCHANGED_HEARTBEAT_MS;
		await recorder.tickNow(); // heartbeat even unchanged
		expect(appended).toHaveLength(3);
	});

	it('change key ignores only the timestamp line', () => {
		expect(snapshotChangeKey('取得時刻: a\nx=1')).toBe(snapshotChangeKey('取得時刻: b\nx=1'));
		expect(snapshotChangeKey('取得時刻: a\nx=1')).not.toBe(snapshotChangeKey('取得時刻: a\nx=2'));
	});

	// Real snapshot shape (formatAudioDebug + builder sections):
	// one idle minute later only volatile fields moved.
	const idleSnapshot = (tick: number): string =>
		[
			'音声デバッグ（全ホップ・省略なし）',
			`取得時刻: 2026-12-18T12:0${tick}:00.000Z`,
			'版: 2026.1216.97 HEAD: abc',
			'送信状態: idle/none（状態不明・sender証明不明）',
			'publish: 試行3 成功2',
			`エンジン取得: 取得済み 最終${tick}秒前 試行${100 + tick} 失敗1 期限切れ0 遅延破棄0 ブリッジ不在確認0`,
			`Discord取得: 取得済み 最終${tick}秒前 試行${100 + tick} 失敗0 期限切れ0 遅延破棄0 ブリッジ不在確認2`,
			`エンジン: mainUptimeMs=${600_000 + tick * 60_000} machineLoadAgeMs=${tick * 1000} machineLoad=cpuPercent=${3 + tick} memoryRssMb=${200 + tick} samples=${12_000 + tick * 1200} lastDelayMs=${tick}.5 avgDelayMs=1.${tick} over50=2 fixedCaptureFrames=5000 fixedCaptureAgeMs=${tick * 60_000} suppressedPeakDb=-40 fixedSendRecentPeakDb=${-50 - tick}`,
			`[接続詳細（ping/bitrate/ロス/jitter）] connected=false currentPingMs=なし jitterMs=なし durationSeconds=${tick * 60} audioSendKbps=${tick} availableOutgoingBitrateBps=${1_000_000 + tick} packetsLost=4`,
			`[デバッグ計測（完全性優先）] rendererUptimeMs=${600_000 + tick * 60_000} wallClockStepMs=${tick} currentOpenMs=0 totalOpenMs=${tick * 60_000} samples=${12_000 + tick * 1200} lastSampleAgeMs=${tick * 10} frames=${36_000 + tick * 3600} totalCount=${12_000 + tick * 1200} retainedCount=600 evictedCount=${tick * 1200} avgMs=1.${tick} maxMs=80 over50=2 retainedP95Ms=2.${tick} recentMs=[1, ${tick}] heapSamples=${12_000 + tick * 1200} heapUsedMb=${50 + tick} heapUsedMaxMb=${60 + tick} existingContextChecks=${12_000 + tick * 1200} existingContextMissingChecks=${12_000 + tick * 1200} recentEvents=[type=visibilitychange ageMs=${tick * 60_000} detail=hidden]`,
			`[非音声（エラー・可視・ヒープ・ストレージ）] errors=1 jsHeapUsedBytes=${50_000_000 + tick * 1000} jsHeapTotalBytes=${60_000_000 + tick} storage=usageBytes=${1_000_000 + tick * 500} quotaBytes=999999999 readAtMs=${1_700_000_000_000 + tick * 60_000} failures=0 resourceCount=42`,
			`[分離証明・抑止] proofAgeMs=${tick * 60_000} reportAgeMs=${tick * 60_000} suppressedPeakDb=-40 proofEvaluations=7`,
		].join('\n');

	it('idle snapshots one minute apart share a change key', () => {
		expect(snapshotChangeKey(idleSnapshot(1))).toBe(snapshotChangeKey(idleSnapshot(2)));
	});

	it('real counter or state movement changes the key', () => {
		const base = idleSnapshot(1);
		const variants = [
			base.replace('publish: 試行3', 'publish: 試行4'),
			base.replace('失敗1', '失敗2'),
			base.replace('ブリッジ不在確認2', 'ブリッジ不在確認3'),
			base.replace('取得済み 最終1秒前 試行101 失敗1', '取得失敗 最終1秒前 試行101 失敗1'),
			base.replace('fixedCaptureFrames=5000', 'fixedCaptureFrames=5001'),
			base.replace('over50=2 fixedCaptureFrames', 'over50=3 fixedCaptureFrames'),
			base.replace('suppressedPeakDb=-40 fixedSendRecentPeakDb', 'suppressedPeakDb=-30 fixedSendRecentPeakDb'),
			base.replace('packetsLost=4', 'packetsLost=5'),
			base.replace('maxMs=80', 'maxMs=90'),
			base.replace('errors=1', 'errors=2'),
			base.replace('failures=0', 'failures=1'),
			base.replace('resourceCount=42', 'resourceCount=43'),
			base.replace('proofEvaluations=7', 'proofEvaluations=8'),
			base.replace('detail=hidden', 'detail=visible'),
			// Presence is state: numeric age -> なし must move.
			base.replace('proofAgeMs=60000', 'proofAgeMs=なし'),
			base.replace('currentPingMs=なし', 'currentPingMs=30'),
		];
		for (const variant of variants) {
			expect(snapshotChangeKey(variant)).not.toBe(snapshotChangeKey(base));
		}
	});

	it('stamps stay in the key: a new event stamp is a change', () => {
		const a = '[x] lastFrameAtMs=1700000000000（60秒前） count=1';
		const b = '[x] lastFrameAtMs=1700000060000（0秒前） count=1';
		const c = '[x] lastFrameAtMs=1700000000000（120秒前） count=1';
		expect(snapshotChangeKey(a)).not.toBe(snapshotChangeKey(b));
		expect(snapshotChangeKey(a)).toBe(snapshotChangeKey(c));
	});

	it('generic key names stay evidence outside their volatile section', () => {
		// frames/totalCount/avgMs are sampling drift only inside
		// the デバッグ計測 section; elsewhere they are counters.
		expect(snapshotChangeKey('[Monitor再生] frames=10')).not.toBe(
			snapshotChangeKey('[Monitor再生] frames=11'),
		);
		expect(snapshotChangeKey('[x] totalCount=10 avgMs=1')).not.toBe(
			snapshotChangeKey('[x] totalCount=11 avgMs=1'),
		);
		expect(snapshotChangeKey('[非音声（エラー・可視・ヒープ・ストレージ）] readAtMs=1')).toBe(
			snapshotChangeKey('[非音声（エラー・可視・ヒープ・ストレージ）] readAtMs=2'),
		);
		expect(snapshotChangeKey('[x] readAtMs=1')).not.toBe(snapshotChangeKey('[x] readAtMs=2'));
	});

	it('build failure counts and does not wedge later ticks', async () => {
		let fail = true;
		const recorder = createBackgroundRecorder({
			buildSnapshot: async () => {
				if (fail) throw new Error('boom');
				return 'ok';
			},
			append: async () => true,
			isPopupOpen: () => false,
		});
		await recorder.tickNow();
		fail = false;
		await recorder.tickNow();
		expect(recorder.stats()).toMatchObject({buildFailures: 1, appended: 1});
	});
});
