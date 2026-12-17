// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	audioDebugLabel,
	formatAudioDebug,
	formatAudioDebugValue,
	type AudioDebugInput,
	type AudioDebugReadState,
} from './AudioDebugFormat';

const okRead = (snapshot: unknown): AudioDebugReadState => ({
	read: 'ok',
	attempts: 3,
	failures: 1,
	timeouts: 1,
	discardedLate: 1,
	absentChecks: 0,
	lastReadAtMs: 5_000,
	snapshot,
});

const base: AudioDebugInput = {
	voiceMode: 'unavailable',
	voiceReason: 'no-publication',
	voicePublishedAtMs: 1_000,
	masterPublicationPresent: false,
	bus1Frames: 1234,
	masterPublishAttempts: 0,
	masterPublishes: 0,
	gateRefusals: 6,
	lastGateReason: 'pcm-stale',
	gateRefusalsByReason: {'pcm-stale': 3, 'context-suspended': 2, 'gate-ack-failed': 1},
	activationAttempts: 2,
	activationProofs: 0,
	activationFailures: 2,
	senderLocalEgressBytesSent: null,
	senderLocalEgressPacketsSent: null,
	senderProofAtMs: null,
	shareMode: 'inactive',
	shareReason: 'not-designated',
	sharePublishedAtMs: null,
	sharePcmFrames: 0,
	sharePublishes: 0,
	shareVideoPublishes: 0,
	shareSenderLocalEgressBytesSent: null,
	shareSenderLocalEgressPacketsSent: null,
	shareProofAtMs: null,
	engine: okRead({running: true, ready: true, restartCount: 1}),
	discord: okRead({loggedIn: false, voiceStatus: 'idle'}),
	sections: [{title: 'ホップ計数', value: {joinAttempts: 1, bus1Frames: 1234}}],
	nowMs: 6_000,
};

describe('formatAudioDebug', () => {
	it('names track, Master arrival, publish, activation, engine, Discord and share hops', () => {
		const text = formatAudioDebug(base);
		expect(text).toContain('送信トラック: なし');
		expect(text).toContain('Master OUT到達: PCM 1234f');
		expect(text).toContain('publish: 試行0 成功0');
		expect(text).toContain('活性化: 試行2 証明0 失敗2');
		expect(text).toContain('送信状態: unavailable/no-publication（状態5秒前・sender証明不明）');
		expect(text).toContain('gate拒否: 6 最終pcm-stale');
		// All refusal reasons, never a top-N omission.
		expect(text).toContain('拒否内訳（全件）: pcm-stale×3 context-suspended×2 gate-ack-failed×1');
		expect(text).toContain('localEgress: 不明B/不明pkt（SFU確認ではない）');
		expect(text).toContain('エンジン取得: 取得済み 最終1秒前 試行3 失敗1 期限切れ1 遅延破棄1');
		expect(text).toContain('エンジン: running=true ready=true restartCount=1');
		expect(text).toContain('Discord: loggedIn=false voiceStatus=idle');
		expect(text).toContain('[ホップ計数] joinAttempts=1 bus1Frames=1234');
		expect(text).toContain('共有: inactive/not-designated');
	});

	it('keeps unknown distinct from zero/absent', () => {
		const text = formatAudioDebug({
			...base,
			masterPublicationPresent: null,
			bus1Frames: null,
			voicePublishedAtMs: null,
			engine: {...okRead(undefined), read: 'timeout', snapshot: undefined},
			sections: [{title: '未取得', value: undefined}],
		});
		expect(text).toContain('送信トラック: 不明');
		expect(text).toContain('Master OUT到達: PCM 不明f');
		expect(text).toContain('状態不明');
		expect(text).toContain('エンジン取得: 取得期限切れ');
		expect(text).toContain('[未取得] 不明');
	});

	it('never renders personal/auth data, names, ids, paths or raw errors', () => {
		expect(audioDebugLabel('Analog (1+2) (RME Babyface Pro)')).toBe('other');
		expect(audioDebugLabel('C:\\Users\\someone\\engine.exe failed')).toBe('other');
		expect(audioDebugLabel('no-publication')).toBe('no-publication');
		expect(audioDebugLabel(null)).toBe('なし');
		const text = formatAudioDebug({
			...base,
			voiceReason: 'device Analog (1+2) missing',
			engine: okRead({
				binaryPath: 'C:\\Users\\io\\engine.exe',
				lastError: 'failed for Analog (1+2)',
				slotFaults: [{slotId: 'voice:3', reason: 'load-failed'}],
				suppression: {suppressedSourceIds: ['src-1', 'src-2'], suppressedRoutes: 2},
				pcmRouting: {destinations: {bus1: {kind: 'voice', webContentsId: 42}}},
				droppedPcmFrames: 7,
			}),
			discord: okRead({
				botTag: 'someone#1234',
				botDisplayName: 'Someone',
				botId: '123456789012345678',
				voiceGuildId: '123456789012345679',
				voiceChannelId: '123456789012345680',
				tokenSecretName: 'discord-token',
				receiveUserVolumes: {'123456789012345681': 50},
				receiveSpeakerDiagnostics: {'123456789012345682': {peakDb: -6, underrunFrames: 2}},
				receiveUdpPackets: 99,
			}),
			sections: [
				{
					title: '捕捉',
					value: {
						devices: [{name: 'Analog (1+2)', deviceId: 'abc', sessions: [{processName: 'DAW'}]}],
						frames: 12,
					},
				},
			],
		});
		for (const forbidden of [
			'Analog',
			'C:\\Users',
			'someone',
			'Someone',
			'123456789012345678',
			'123456789012345681',
			'discord-token',
			'src-1',
			'DAW',
			'voice:3',
		]) {
			expect(text).not.toContain(forbidden);
		}
		expect(text).toContain('unavailable/other');
		// Evidence survives sanitization: counts, reasons, kinds.
		expect(text).toContain('reason=load-failed');
		expect(text).toContain('suppressedRoutes=2');
		expect(text).toContain('suppressedSourceIds件数=2');
		expect(text).toContain('kind=voice');
		expect(text).toContain('droppedPcmFrames=7');
		expect(text).toContain('receiveUdpPackets=99');
		// Id-keyed per-user evidence is anonymized, not dropped.
		expect(text).toContain('receiveUserVolumes=#1=50');
		expect(text).toContain('peakDb=-6');
		expect(text).toContain('frames=12');
	});

	it('renders nested counters, ages and label arrays without omission', () => {
		const text = formatAudioDebugValue(
			{
				publishDegraded: ['red', 'bitrate'],
				lastAckAtMs: 4_000,
				gateAck: {failed: true, counters: {attempts: 5, successes: 0}},
				peakDb: -6.25,
				missing: null,
			},
			6_000,
		);
		expect(text).toContain('publishDegraded=[red, bitrate]');
		expect(text).toContain('lastAckAtMs=4000（2秒前）');
		expect(text).toContain('gateAck=failed=true counters=attempts=5 successes=0');
		expect(text).toContain('peakDb=-6.25');
		expect(text).toContain('missing=なし');
	});
});
