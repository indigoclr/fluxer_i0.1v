// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	AUDIO_DEBUG_KNOWN_HOPS,
	audioDebugAgeNowMs,
	audioDebugDiscordChainColumns,
	audioDebugEngineUpstreamColumns,
	audioDebugFirstZeroHop,
	audioDebugLabel,
	audioDebugWindowIdentity,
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
		// Copy evidence carries its capture instant.
		expect(text).toContain('取得時刻: 1970-01-01T00:00:06.000Z');
	});

	it('share spawn/open failures and wanted definitions stay readable, free text drops', () => {
		const text = formatAudioDebugValue(
			{
				lastError: "capture 'audio-share' failed for Analog (1+2)",
				audioShareLastError: 'デバイスが排他使用されています',
				audioShareLastErrorStage: 'device-exclusive',
				audioShareLastErrorOpenStage: 'stream-initialize',
				audioShareLastErrorCode: '0x88890004',
				audioShareProofReason: '分離を証明できません',
				audioShareProofCode: 'designated-is-default',
				audioShareSpawnFailures: 4,
				audioShareSpawnKindUnresolved: 2,
				audioShareSpawnThreadNotStarted: 1,
				audioShareSpawnThreadFinished: 1,
				audioShareSpawnLastFailureReason: 'kind-unresolved',
				audioShareWasapiOpenFailures: 3,
				audioShareWasapiOpenDeviceResolve: 1,
				audioShareWasapiOpenStreamInitialize: 2,
				audioShareWasapiOpenLastStage: 'stream-initialize',
				audioShareWasapiOpenLastErrorCode: '0x88890004',
				audioShareMainWanted: false,
				audioShareEngineWantedIntent: true,
				audioShareEngineCaptureNeeded: false,
			},
			6_000,
		);
		for (const readable of [
			'audioShareLastErrorStage=device-exclusive',
			'audioShareLastErrorOpenStage=stream-initialize',
			'audioShareLastErrorCode=0x88890004',
			'audioShareProofCode=designated-is-default',
			'audioShareSpawnLastFailureReason=kind-unresolved',
			'audioShareWasapiOpenFailures=3',
			'audioShareWasapiOpenLastStage=stream-initialize',
			'audioShareMainWanted=false',
			'audioShareEngineWantedIntent=true',
			'audioShareEngineCaptureNeeded=false',
		]) {
			expect(text).toContain(readable);
		}
		expect(text).not.toContain('Analog');
		expect(text).not.toContain('排他');
		expect(text).not.toContain('lastError=');
		expect(text).not.toContain('=other');
	});

	it('source-id lists without an Id suffix render as counts, never entries', () => {
		// retiringNoSendSources/activeSources leaked verbatim
		// beside the count-only suppressedSourceIds.
		const text = formatAudioDebugValue(
			{
				suppression: {
					suppressedSourceIds: ['fixed-track'],
					retiringCaptureSource: 'voice-mic',
					retiringNoSendSources: ['voice-mic', 'additional-1'],
					suppressedRoutes: 1,
				},
				activeSources: ['voice-mic'],
				loadSource: 'profile',
			},
			6_000,
		);
		expect(text).toContain('suppressedSourceIds件数=1');
		expect(text).toContain('retiringNoSendSources件数=2');
		expect(text).toContain('activeSources件数=1');
		expect(text).toContain('suppressedRoutes=1');
		// Scalar source enums are labels, not ids.
		expect(text).toContain('loadSource=profile');
		expect(text).not.toContain('voice-mic');
		expect(text).not.toContain('fixed-track');
		expect(text).not.toContain('additional-1');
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

describe('sanitizer shape probes (path / 18-digit / token / GUID must not pass)', () => {
	const probes = [
		'a/b/c',
		'../secret',
		'Users/io/engine.exe',
		'123456789012345678',
		'550e8400-e29b-41d4-a716-446655440000',
		'Ab3dEf6hIjKlMnOpQrStUvWx',
		'xoxb-1234567890-AbCdEfGhIjKl',
		'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
		'deadbeefdeadbeefdeadbeefdeadbeef',
	];
	it('rejects every probe as a label value', () => {
		for (const probe of probes) expect(audioDebugLabel(probe)).toBe('other');
		// Legit internal labels survive.
		for (const label of ['no-publication', 'pcm-stale', 'running', 'bus252', 'activity-owner-consumer-disqualified-no-standby', 'voice:3']) {
			expect(audioDebugLabel(label)).toBe(label);
		}
	});
	it('rejects probes as values, record keys and numbers in sections', () => {
		const text = formatAudioDebug({
			...base,
			sections: [{
				title: 'probe',
				value: {
					note: 'a/b/c',
					owner: '123456789012345678',
					sessionRef: '550e8400-e29b-41d4-a716-446655440000',
					bearer: 'Ab3dEf6hIjKlMnOpQrStUvWx',
					snowflake: 123456789012345678,
					byKey: {
						'a/b/c': 1,
						'123456789012345678': 2,
						'550e8400-e29b-41d4-a716-446655440000': 3,
						Ab3dEf6hIjKlMnOpQrStUvWx: 4,
						bus252: 5,
						'pcm-stale': 6,
					},
					frames: 42,
				},
			}],
		});
		for (const probe of probes) expect(text).not.toContain(probe);
		expect(text).toContain('frames=42');
		expect(text).toContain('bus252=5');
		expect(text).toContain('pcm-stale=6');
		// Anonymized keys keep their counts.
		expect(text).toContain('#1=1');
		expect(text).toContain('#4=4');
	});
});

describe('first-zero summary across all columns', () => {
	it('computes each column, subscriber zero included', () => {
		expect(audioDebugFirstZeroHop([['subscriber', 0], ['accepted', 0]])).toBeNull();
		expect(audioDebugFirstZeroHop([['subscriber', 0, true], ['accepted', 0]])).toBe('subscriber');
		expect(audioDebugFirstZeroHop([['subscriber', 2], ['accepted', 0]])).toBeNull();
		expect(audioDebugFirstZeroHop([['subscriber', 5], ['accepted', null], ['consumed', 0]])).toBe('consumed');
		expect(audioDebugFirstZeroHop([['subscriber', 5], ['accepted', 5]])).toBeNull();
		expect(audioDebugFirstZeroHop([['subscriber', null]])).toBeNull();
		const text = formatAudioDebug({
			...base,
			firstZeroColumns: [
				{label: 'Master送信', hops: [['subscriber', 0, true], ['accepted', 0], ['consumed', 0]]},
				{label: '共有送信', hops: [['subscriber', 9], ['accepted', 9], ['consumed', 0]]},
				{label: 'Monitor再生', hops: [['subscriber', 9], ['accepted', 9]]},
				{label: 'Discord受信main', hops: [['udpPackets', null]]},
			],
		});
		expect(text).toContain('最初の0: Master送信=subscriber 共有送信=consumed Monitor再生=なし Discord受信main=不明');
	});
	it('absent columns read unknown, never none', () => {
		expect(formatAudioDebug(base)).toContain('最初の0: 不明（列未取得）');
	});
});

describe('version / HEAD SHA / window identity in copy', () => {
	const sha = '7cd37da9'.padEnd(40, '0');
	it('renders stamped version and full SHA', () => {
		const text = formatAudioDebug({...base, buildVersion: '2026.1216.86', sourceSha: sha});
		expect(text).toContain(`版: 2026.1216.86 HEAD: ${sha}`);
	});
	it('probe shapes in version/SHA fields render unknown', () => {
		for (const bad of ['a/b/c', '123456789012345678', 'Ab3dEf6hIjKlMnOpQrStUvWx', '550e8400-e29b-41d4-a716-446655440000']) {
			const text = formatAudioDebug({...base, buildVersion: bad, sourceSha: bad});
			expect(text).toContain('版: 不明 HEAD: 不明');
			expect(text).not.toContain(bad);
		}
		expect(formatAudioDebug(base)).toContain('版: 不明 HEAD: 不明');
	});
	it('window identity is booleans only, ids never render', () => {
		const same = audioDebugWindowIdentity({claimWindowId: 42, activityWindowId: 42, consumerWindowId: 42});
		expect(same).toEqual({claimEqualsActivity: true, claimEqualsConsumer: true, activityEqualsConsumer: true, allEqual: true});
		const split = audioDebugWindowIdentity({claimWindowId: 42, activityWindowId: 43, consumerWindowId: 42});
		expect(split.allEqual).toBe(false);
		expect(split.claimEqualsConsumer).toBe(true);
		const absent = audioDebugWindowIdentity({claimWindowId: 42, activityWindowId: null, consumerWindowId: undefined});
		expect(absent).toEqual({claimEqualsActivity: null, claimEqualsConsumer: null, activityEqualsConsumer: null, allEqual: null});
		const text = formatAudioDebug({...base, windowIdentity: split});
		expect(text).toContain('window同一性（claim=activity=consumer）: 不一致（claim=activity:不一致 claim=consumer:一致 activity=consumer:不一致）');
		expect(text).not.toContain('42');
		expect(formatAudioDebug(base)).toContain('window同一性（claim=activity=consumer）: 不明');
	});
});

describe('known hop names never render as other (audit 高3)', () => {
	it('every emitted hop constant survives the sanitizer', () => {
		for (const hop of AUDIO_DEBUG_KNOWN_HOPS) expect(audioDebugLabel(hop)).toBe(hop);
		// Word-shaped field names the old length rule also ate.
		for (const label of [
			'bus1ForwardedVoiceTargetFrames',
			'bus252DroppedTargetDestroyedFrames',
			'inputVolumeMigratedToFixedTrackV1',
			'screenShareAv1OptOutMigratedV1',
			'lastOpusSentAgeMs',
			'token-missing',
			'error-0x80070005',
			'sha256',
		]) {
			expect(audioDebugLabel(label)).toBe(label);
		}
	});
	it('summary and owner verdicts name the bus-252 hops', () => {
		for (const hop of ['bus252RoutingOffered', 'bus252PreloadAcked', 'bus252ConsumerAccepted']) {
			const text = formatAudioDebug({
				...base,
				firstZeroColumns: [{label: 'Discord受信main（episode）', hops: [['udpPackets', 9], [hop, 0]]}],
				sections: [{title: 'owner', value: {firstZeroHop: hop, firstZeroByScope: {episode: hop, 'cumulative-main': 'bus252ConsumerAcceptedCumulative'}}}],
			});
			expect(text).toContain(`Discord受信main（episode）=${hop}`);
			expect(text).toContain(`firstZeroHop=${hop}`);
			expect(text).toContain('bus252ConsumerAcceptedCumulative');
			expect(text).not.toContain('=other');
		}
	});
});

describe('embedded secret shapes (prefix/separator smuggling)', () => {
	const embedded = [
		'user-123456789012345678',
		'id123456789012345678',
		'user:123456789012345678',
		'tel-09012345678',
		'device-550e8400-e29b-41d4-a716-446655440000',
		'dev-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
		'key-deadbeefdeadbeefdeadbeef',
		'hash_abcdefabcdefabcdefab',
		'tok-Ab3dEf6hIjKlMnOpQrStUvWx',
		'xAb3dEf6hIjKlMnOpQrStUvWx',
		'a-Ab3dEf6hIjKlMn',
		'Bearer-AbCdEfGhIjKlMnOpQrSt',
		`sk-${'Ab3dEf6hIjKlMnOp'}`,
		`ghp_${'Ab3dEf6hIjKlMnOpQrStUv'}`,
		'abc3def6ghi9jklmno',
		'AbCdEfGhIjKlMnOpQrStUv',
		'090-1234-5678',
		'1234-5678-9012-3456',
		'aa-bb-cc-dd-ee-ff',
		'kJ8s9dF2hG5jK1lM4nB7vC',
	];
	it('rejects every embedded probe as a label', () => {
		for (const probe of embedded) expect(audioDebugLabel(probe), probe).toBe('other');
	});
	it('rejects them as section values, array entries and record keys, counts stay', () => {
		const byKey: Record<string, number> = {};
		embedded.forEach((probe, index) => {
			byKey[probe] = index + 1;
		});
		const text = formatAudioDebug({
			...base,
			sections: [{title: 'probe', value: {notes: embedded, byKey, frames: 42, stateBase64: 'Ab3dEf6hIjKl'}}],
		});
		for (const probe of embedded) expect(text).not.toContain(probe);
		expect(text).not.toContain('123456789012345678');
		expect(text).not.toContain('stateBase64');
		expect(text).toContain('frames=42');
		expect(text).toContain(`#${embedded.length}=${embedded.length}`);
	});
});

describe('latency stays in settings (stripped at any depth)', () => {
	it('drops latency values, keeps capture/proof/age evidence', () => {
		const text = formatAudioDebug({
			...base,
			engine: okRead({
				running: true,
				latency: {totalSamples: 481, totalMs: 10, path: {captureRingMs: 8, bridgeMs: 5, estimatedVoiceMs: 30}, slots: [{latencySamples: 240, failed: false}]},
				levels: {voiceDb: -9, tickLateMs: 3, captureRingMs: 8, captureRingMicMs: 7, captureRingInputMs: 6, engineProcessMsMax: 2},
				latencyDiagnostics: {
					tickLateMs: 3,
					tickLateCount: 4,
					tickLateTotalMs: 12,
					tickLateLostTicks: 2,
					captureRingMs: 8,
					engineProcessMsMax: 2,
					fixedCaptureFrames: 777,
					fixedCaptureAgeMs: 40,
					fixedCaptureStalled: false,
					audioShareProofCode: 'proven',
				},
				slotFaults: [{reason: 'load-failed'}],
				// engineStatus.discordReceiveLatency (ruling 2
				// wiring): values strip here, state stays.
				discordReceiveLatency: {adaptiveWindowMs: 137, jitterP95Ms: 42, receiving: true, voiceStatus: 'ready'},
			}),
			// Discord snapshot: adaptive-jitter window + jitter
			// p95 are latency (settings/mixer placement) and must
			// not leak into the debug copy; the receive hop
			// counters beside them are problem evidence and stay.
			discord: okRead({
				receiving: true,
				receiveAdaptiveWindowMs: 137,
				receiveJitterP95Ms: 42,
				receiveDeclaredLostFrames: 9,
				receiveDtxGapFrames: 4,
				nested: {receiveAdaptiveWindowMs: 88, receiveJitterP95Ms: 7, decodedPackets: 123},
			}),
			sections: [{
				title: 'renderer',
				value: {
					workletStandingMs: 25,
					workletMaxStandingMs: 40,
					jitterBufferDelayMs: 60,
					currentRoundTripTimeMs: 31,
					outputLatencyMs: 10,
					latencyCompensationMs: 120,
					workletDrawnFrames: 55,
					lastAcceptedAgeMs: 90,
					leaseMs: 3000,
				},
			}],
		});
		for (const gone of [
			'totalSamples', 'totalMs', 'captureRing', 'bridgeMs', 'estimatedVoiceMs', 'latencySamples',
			'tickLateMs', 'tickLateTotalMs', 'engineProcessMsMax', 'StandingMs', 'jitterBuffer', 'roundTrip',
			'outputLatencyMs', 'latencyCompensationMs', 'latency=',
			'receiveAdaptiveWindowMs', 'receiveJitterP95Ms', '137', 'AdaptiveWindow', 'JitterP95', 'adaptiveWindowMs', 'jitterP95Ms',
		]) {
			expect(text).not.toContain(gone);
		}
		// Non-latency evidence in the same snapshots survives.
		expect(text).toContain('fixedCaptureFrames=777');
		expect(text).toContain('fixedCaptureAgeMs=40');
		expect(text).toContain('audioShareProofCode=proven');
		expect(text).toContain('voiceDb=-9');
		expect(text).toContain('reason=load-failed');
		expect(text).toContain('workletDrawnFrames=55');
		expect(text).toContain('lastAcceptedAgeMs=90');
		expect(text).toContain('leaseMs=3000');
		expect(text).toContain('receiveDeclaredLostFrames=9');
		expect(text).toContain('receiveDtxGapFrames=4');
		expect(text).toContain('decodedPackets=123');
		// Late-tick counts are problem evidence (settings no
		// longer carries cumulative counters); durations strip.
		expect(text).toContain('receiving=true');
		expect(text).toContain('voiceStatus=ready');
		expect(text).toContain('tickLateCount=4');
		expect(text).toContain('tickLateLostTicks=2');
	});
	it('drops gap/buffered durations at any depth, keeps gap/buffer counts and stamps', () => {
		const text = formatAudioDebug({
			...base,
			engine: okRead({
				pcmContent: {
					frames: 6161,
					maxGapMs: 9871,
					lastGapMs: 9872,
					gapsOver50Ms: 5151,
					invalidJitterGaps: 5252,
					lastCountedGapAtMs: 5_000,
				},
				// Per-bus gap map: values must not leak under
				// anonymized record keys either.
				pcmGapMaxMsByBus: {1: 9873, 2: 9874},
				bridge: {
					maxFrameArrivalGapMs: 9875,
					maxFrameTimestampGapMs: 9876,
					maxBufferedDurationMs: 9877,
					bufferedDurationUs: 9878,
					pendingBufferedDurationUs: 9879,
					bufferedCount: 5353,
					maxBufferedPackets: 5454,
					rebufferCount: 5555,
				},
			}),
			discord: okRead({receiveDtxGapFrames: 5656, decodedPackets: 6262, receiveArrivalGapExcessOver20Ms: 5959, receiveArrivalGapExcessMaxMs: 9890, receiveUdpGapsOver100Ms: 6060, receiveOpusCode3: 6162}),
			sections: [{
				title: 'renderer',
				value: {
					gapMs: 9881,
					pcmMaxGapMs: 9882,
					pcmLastGapMs: 9883,
					outgoingAudioMaxFrameGapMs: 9884,
					windowGapExcessMs: 9885,
					pcmGapsOver50Ms: 5757,
					pcmInvalidJitterGaps: 5858,
					nested: [{maxGapMs: 9886, maxBufferedDurationMs: 9887, workletDrawnFrames: 6363}],
				},
			}],
		});
		for (const gone of [
			'maxGapMs', 'lastGapMs', 'pcmGapMaxMsByBus', 'ArrivalGapMs', 'TimestampGapMs',
			'gapMs=', 'pcmMaxGapMs', 'pcmLastGapMs', 'outgoingAudioMaxFrameGapMs', 'GapExcessMs',
			'BufferedDuration', 'bufferedDurationUs', '987', '988',
		]) {
			expect(text).not.toContain(gone);
		}
		// Gap/buffer counts and stamps beside the durations are
		// problem evidence and survive.
		expect(text).toContain('frames=6161');
		expect(text).toContain('gapsOver50Ms=5151');
		expect(text).toContain('invalidJitterGaps=5252');
		expect(text).toContain('lastCountedGapAtMs=5000');
		expect(text).toContain('bufferedCount=5353');
		expect(text).toContain('maxBufferedPackets=5454');
		expect(text).toContain('rebufferCount=5555');
		expect(text).toContain('receiveDtxGapFrames=5656');
		// .91: cadence-normalized excess COUNTS survive; the
		// MaxMs duration beside them does not.
		expect(text).toContain('receiveArrivalGapExcessOver20Ms=5959');
		expect(text).not.toContain('receiveArrivalGapExcessMaxMs');
		expect(text).toContain('receiveUdpGapsOver100Ms=6060');
		expect(text).toContain('receiveOpusCode3=6162');
		expect(text).toContain('pcmGapsOver50Ms=5757');
		expect(text).toContain('pcmInvalidJitterGaps=5858');
		expect(text).toContain('workletDrawnFrames=6363');
	});
	it('every Discord receive counter survives the debug copy (no sanitizer eats a count)', () => {
		// Counting completeness: each counter gets a distinct
		// value; a latency/sensitive pattern silently eating
		// any one of them fails by name. Durations beside the
		// counts (…MaxMs, adaptive window, jitter p95) still strip.
		const counters: Record<string, number> = {};
		const keys = [
			'receiveUdpGapsMeasured', 'receiveUdpGapsOver100Ms', 'receiveUdpGapsOver300Ms',
			'receiveUdpToQueueMeasured', 'receiveUdpToQueueOver20Count', 'receiveUdpToQueueOver50Count',
			'receiveDtxGapEvents', 'receiveTickPlcRetroDtxFrames', 'receiveTickPlcRetroLossFrames',
			'receiveTickPlcRetroContiguousFrames', 'receiveTickPlcRetroUnresolvedFrames', 'receiveQueueEmptyAtArrivalPackets',
			'receiveTickCatchupTicks', 'receiveUdpOpusPackets', 'receiveQueuedPackets',
			'receiveSeqIncrement1', 'receiveSeqIncrement2', 'receiveSeqIncrement3',
			'receiveSeqIncrementOver3', 'receiveSeqNonPositive', 'receiveSeqMissingPackets',
			'receiveRtpContiguousTsStep960', 'receiveRtpContiguousTsStep1920', 'receiveRtpContiguousTsStep2880',
			'receiveRtpContiguousTsStepOver2880', 'receiveRtpContiguousTsStepOther', 'receiveUdpPacketBytesUnder200',
			'receiveUdpPacketBytes200To500', 'receiveUdpPacketBytesOver500', 'receiveOpusCode0',
			'receiveOpusCode1', 'receiveOpusCode2', 'receiveOpusCode3',
			'receiveOpusFramesPerPacket1', 'receiveOpusFramesPerPacket2', 'receiveOpusFramesPerPacket3',
			'receiveOpusFramesPerPacketOther', 'receiveOpusFrameDuration20Count', 'receiveOpusFrameDuration60Count',
			'receiveOpusFrameDurationOtherCount', 'receiveOpusTocUnparsed', 'receiveDecodedSpeakerCount',
			'receiveUdpNonOpusPackets', 'receiveUdpBufferedPackets', 'receiveDeliverFailedPackets',
			'receiveSeqFirstPackets', 'receiveTickPlcRetroPendingFrames', 'receiveOpusTocPackets',
			'receiveDataNoDecoderPackets', 'receiveDecodeFailedPackets', 'receiveQueueDeafenedDroppedPackets',
			// Decoder rebuild / rebuild-failure counts (2026-12-18):
			// the Discord snapshot is dumped whole, so these pin that
			// no sanitizer or latency pattern eats them either.
			'receiveDecoderRebuilds', 'receiveDecoderRebuildFailures',
			'receiveQueueFailedPackets',
			'receiveNotReceivingPackets', 'receiveReleasedUnknownSsrcPackets', 'receiveArrivalGapsMeasured',
			'receiveArrivalGapsOver100Ms', 'receiveArrivalGapsOver300Ms', 'receiveArrivalGapExcessOver20Ms',
			'receiveArrivalGapExcessOver50Ms', 'receiveArrivalGapExcessOver100Ms', 'receiveArrivalGapExcessOver300Ms',
			'receiveUdpPackets', 'receiveUdpReleasedPackets', 'receivedPackets',
			'decodedPackets', 'receivedLatePackets', 'receiveReorderDroppedPackets',
			'receiveUnknownSsrcExpiredPackets', 'receiveUnsubscribedPackets', 'receiveDecryptDroppedPackets',
			'receiveRtcpPackets', 'receiveTickPlcFrames', 'receiveDtxGapFrames',
			'receiveFecRecoveredFrames',
		];
		keys.forEach((key, index) => { counters[key] = 710000 + index; });
		const text = formatAudioDebug({
			...base,
			discord: okRead({...counters, receiveArrivalGapExcessMaxMs: 719901, receiveAdaptiveWindowMs: 719902, receiveJitterP95Ms: 719903}),
		});
		keys.forEach((key, index) => {
			expect(text, key).toContain(`${key}=${710000 + index}`);
		});
		expect(text).not.toContain('receiveArrivalGapExcessMaxMs');
		expect(text).not.toContain('71990');
		// A measured 0 renders too, never omitted as absent:
		// no rebuild yet is evidence, distinct from 不明.
		const zero = formatAudioDebug({
			...base,
			discord: okRead({receiveDecoderRebuilds: 0, receiveDecoderRebuildFailures: 0}),
		});
		expect(zero).toContain('receiveDecoderRebuilds=0');
		expect(zero).toContain('receiveDecoderRebuildFailures=0');
	});
	it('drops prebuffer durations/targets at any depth, keeps counts/booleans/stamps', () => {
		const text = formatAudioDebug({
			...base,
			// Native capture bridge stats shape (shared.ts):
			// prebufferTargetMs rides beside the hop counters.
			engine: okRead({
				bridgeStats: {
					prebufferTargetMs: 731201,
					rebufferCount: 741201,
					frames: 741202,
				},
				nested: [{prebufferTargetUs: 731202, decodedPackets: 741203}],
			}),
			sections: [{
				title: 'renderer',
				value: {
					prebufferTargetMs: 731101,
					prebufferTargetUs: 731102,
					prebufferMs: 731103,
					prebufferUs: 731104,
					prebuffer_ms: 731105,
					prebuffer_us: 731106,
					prebuffer_target_ms: 731107,
					maxPrebufferMs: 731108,
					max_prebuffer_us: 731109,
					MAX_PREBUFFER_MS: 731110,
					bridgePrebufferTargetMs: 731111,
					preBufferTargetMs: 731112,
					'pre-buffer-ms': 731113,
					prebufferTarget: 731114,
					prebuffer_target: 731115,
					prebufferDurationMs: 731116,
					prebufferDuration: 731117,
					prebufferTimeoutMs: 731118,
					prebuffer_timeout: 731119,
					prebufferStepUs: 731120,
					prebufferWindowMs: 731121,
					maxPrebufferTargetFrames: 731122,
					prebufferTargetFrames: 731123,
					targetPrebuffer: 731124,
					targetPrebufferFrames: 731130,
					prebuffer: 731125,
					maxPrebuffer: 731126,
					// Container survives for its counts; its
					// duration/target children do not.
					bridgePrebuffer: {
						targetMs: 731127,
						duration: 731128,
						ms: 731129,
						targetFrames: 731131,
						durationFrames: 731132,
						atMs: 5_000,
						count: 741127,
						ready: true,
						targetCount: 741128,
						frames: 741129,
					},
					// Evidence: counts, booleans, frame counts,
					// threshold counts and stamps/freshness stay.
					rebufferCount: 741101,
					prebufferCount: 741102,
					prebufferReprimeCount: 741103,
					prebufferReprimes: 741104,
					prebufferTargetChangeCount: 741105,
					prebuffered: true,
					prebufferTargeted: true,
					prebuffering: false,
					isPrebuffered: true,
					prebufferedAtMs: 5_000,
					lastPrebufferAgeMs: 741106,
					prebuffersOver50Ms: 741107,
					prebufferFrames: 741108,
				},
			}],
		});
		for (const gone of [
			'prebufferTargetMs', 'prebufferTargetUs', 'prebufferMs', 'prebufferUs',
			'prebuffer_ms', 'prebuffer_us', 'prebuffer_target', 'maxPrebufferMs',
			'max_prebuffer_us', 'MAX_PREBUFFER_MS', 'bridgePrebufferTargetMs',
			'preBufferTargetMs', 'pre-buffer-ms', 'prebufferTarget=', 'prebufferDuration',
			'prebufferTimeoutMs', 'prebuffer_timeout', 'prebufferStepUs',
			'prebufferWindowMs', 'maxPrebufferTargetFrames', 'prebufferTargetFrames',
			'targetPrebuffer', 'prebuffer=731', 'maxPrebuffer=731',
			'targetMs', 'targetFrames', 'durationFrames', 'duration=', ' ms=', '7311', '7312',
		]) {
			expect(text).not.toContain(gone);
		}
		for (const kept of [
			'rebufferCount=741201',
			'frames=741202',
			'decodedPackets=741203',
			'atMs=5000',
			'count=741127',
			'ready=true',
			'targetCount=741128',
			'frames=741129',
			'rebufferCount=741101',
			'prebufferCount=741102',
			'prebufferReprimeCount=741103',
			'prebufferReprimes=741104',
			'prebufferTargetChangeCount=741105',
			'prebuffered=true',
			'prebufferTargeted=true',
			'prebuffering=false',
			'isPrebuffered=true',
			'prebufferedAtMs=5000',
			'lastPrebufferAgeMs=741106',
			'prebuffersOver50Ms=741107',
			'prebufferFrames=741108',
		]) {
			expect(text).toContain(kept);
		}
		// Bare prebuffer container: counts/booleans stay,
		// duration children strip.
		const container = formatAudioDebugValue(
			{prebuffer: {count: 741301, ready: true, targetUs: 731301}},
			6_000,
		);
		expect(container).toContain('count=741301');
		expect(container).toContain('ready=true');
		expect(container).not.toContain('targetUs');
		expect(container).not.toContain('731301');
	});
});

describe('capture/engine upstream columns (audit 高5)', () => {
	const snapshot = {
		latencyDiagnostics: {fixedCaptureFrames: 100, additionalCaptureFrames: 0, additionalCaptureAgeMs: 1600, shareCaptureFrames: 50, audioShareProofShareable: true},
		pcmConsumerDebug: {
			bus1: {routingOfferedFrames: 90, ipcSentFrames: 0, preloadAckedFrames: 0, consumerAcceptedFrames: 0},
			bus2: {routingOfferedFrames: 0, ipcSentFrames: 0, preloadAckedFrames: 0, consumerAcceptedFrames: 0},
		},
	};
	it('names capture and engine-to-main first zeros, scopes labelled', () => {
		const text = formatAudioDebug({...base, firstZeroColumns: audioDebugEngineUpstreamColumns(snapshot)});
		expect(text).toContain(
			'最初の0: 固定捕捉（エンジン累積）=なし 追加捕捉（エンジン累積）=additionalCaptureFrames ' +
				'共有捕捉（エンジン累積）=なし Master上流main（累積）=bus1IpcSent 共有上流main（累積）=bus2RoutingOffered',
		);
	});
	it('capture dead is named, absent snapshot/diagnostics stay unknown', () => {
		const dead = formatAudioDebug({
			...base,
			firstZeroColumns: audioDebugEngineUpstreamColumns({latencyDiagnostics: {fixedCaptureFrames: 0}}),
		});
		expect(dead).toContain('固定捕捉（エンジン累積）=fixedCaptureFrames');
		expect(dead).toContain('Master上流main（累積）=不明');
		for (const absent of [undefined, null, {}, {latencyDiagnostics: null, pcmConsumerDebug: 'x'}, {latencyDiagnostics: {fixedCaptureFrames: '9'}}]) {
			const text = formatAudioDebug({...base, firstZeroColumns: audioDebugEngineUpstreamColumns(absent)});
			expect(text).toContain('固定捕捉（エンジン累積）=不明');
			expect(text).toContain('共有上流main（累積）=不明');
			expect(text).not.toContain('fixedCaptureFrames=');
		}
	});
});

describe('Discord columns are scope-pure (audit 高4)', () => {
	it('previous-episode cumulative frames never mask this episode zero', () => {
		const snapshot = {
			pcmConsumerDebug: {
				bus252Receive: {
					routingOfferedFrames: 9999,
					ipcSentFrames: 9999,
					preloadAckedFrames: 9999,
					consumerAcceptedFrames: 9999,
					episode: {routingOfferedFrames: 10, ipcSentFrames: 0, preloadAckedFrames: 0, consumerAcceptedFrames: 0},
				},
				discordChain: {
					activityDiscordSending: true,
					receive: {udpPackets: 10, reorderReleasedPackets: 10, decodedPackets: 10, mainSinkFrames: 10, rendererWorkletSinkFrames: 0},
					sendBus253: {
						generatedFrames: 8888,
						adapterPushAttemptedFrames: 8888,
						adapterAcceptedFrames: 8888,
						adapterSentFrames: 0,
						opusPacketsSent: 7777,
						episode: {generatedFrames: 0, adapterPushAttemptedFrames: 0, adapterAcceptedFrames: 0},
					},
				},
			},
		};
		const text = formatAudioDebug({...base, firstZeroColumns: audioDebugDiscordChainColumns(snapshot)});
		expect(text).toContain(
			'最初の0: Discord受信main（episode）=bus252IpcSent Discord送信main（episode）=engineTapGenerated Discord送信opus（接続累積）=なし',
		);
	});
	it('episode moved but connection Opus zero names Opus in its own column only', () => {
		const columns = audioDebugDiscordChainColumns({
			pcmConsumerDebug: {
				discordChain: {
					sendBus253: {
						adapterSentFrames: 5,
						opusPacketsSent: 0,
						episode: {generatedFrames: 5, adapterPushAttemptedFrames: 5, adapterAcceptedFrames: 5},
					},
				},
			},
		});
		const text = formatAudioDebug({...base, firstZeroColumns: columns});
		expect(text).toContain('Discord送信main（episode）=なし');
		expect(text).toContain('Discord送信opus（接続累積）=opusPacketsSent');
		expect(text).toContain('Discord受信main（episode）=不明');
	});
	it('absent snapshot reads unknown, never zero', () => {
		const text = formatAudioDebug({...base, firstZeroColumns: audioDebugDiscordChainColumns(undefined)});
		expect(text).toContain(
			'最初の0: Discord受信main（episode）=不明 Discord送信main（episode）=不明 Discord送信opus（接続累積）=不明',
		);
	});
});

describe('displayed ages on the monotonic clock (wall-step injection)', () => {
	it('a wall step moves no age: read age is the monotonic difference, stamp ages use the anchored clock', () => {
		const anchor = {wallMs: 1_000_000, monoMs: 5_000};
		// 5 s of monotonic time; the wall clock stepped +1 h
		// (and, in the second copy, -1 h) meanwhile.
		expect(audioDebugAgeNowMs(anchor, 10_000)).toBe(1_005_000);
		for (const wallNow of [1_005_000 + 3_600_000, 1_005_000 - 3_600_000]) {
			const text = formatAudioDebug({
				...base,
				voicePublishedAtMs: 1_000_000,
				engine: {...okRead({running: true, lastAckAtMs: 1_002_000}), lastReadAtMs: 1_003_000, lastReadMonoMs: 8_000},
				sections: [{title: 's', value: {proofAtMs: 1_004_000}}],
				nowMs: wallNow,
				nowMonoMs: 10_000,
				ageNowMs: audioDebugAgeNowMs(anchor, 10_000),
			});
			// Read: 10_000-8_000 monotonic = 2 s, never the wall age.
			expect(text).toContain('エンジン取得: 取得済み 最終2秒前');
			// Owner wall stamps against the anchored now.
			expect(text).toContain('状態5秒前');
			expect(text).toContain('lastAckAtMs=1002000（3秒前）');
			expect(text).toContain('proofAtMs=1004000（1秒前）');
			expect(text).not.toContain('3605秒前');
			expect(text).not.toContain('時刻ずれ');
		}
	});

	it('Discord SSRC counters survive the sanitizer; SSRC values and the DAVE id do not', () => {
		const text = formatAudioDebug({
			...base,
			discord: okRead({
				receiving: true,
				receiveUnknownSsrcPackets: 11,
				receiveUnknownSsrcHeldPackets: 7,
				receiveUnknownSsrcRecoveredPackets: 5,
				receiveUnknownSsrcExpiredPackets: 2,
				receiveUdpSsrcs: 3,
				daveTransitionId: 42,
				ssrc: 123456,
			}),
		});
		expect(text).toContain('receiveUnknownSsrcHeldPackets=7');
		expect(text).toContain('receiveUnknownSsrcRecoveredPackets=5');
		expect(text).toContain('receiveUnknownSsrcExpiredPackets=2');
		expect(text).toContain('receiveUdpSsrcs=3');
		expect(text).not.toContain('daveTransitionId');
		expect(text).not.toContain('123456');
	});
});

describe('change-point stamps (.95 long run)', () => {
	it('keeps gap/jitter positions and main loop evidence, strips durations, fabricates no mono age', () => {
		const now = 1_800_000_000_000;
		const text = formatAudioDebugValue({
			pcmContent: {
				gapsOver250Ms: 2, gapsOver750Ms: 1,
				firstGapOver50MonoMs: 1120, lastGapOver50MonoMs: 7_000_000,
				firstJitterInvalidMonoMs: 500, lastJitterInvalidMonoMs: 600,
				jitterInvalidWindows: 3, maxConsecutiveJitterInvalidWindows: 2,
				invalidRateWindowsLow: 4, invalidRateWindowsHigh: 0, lastSeqGapMonoMs: 700,
				lastFrameAtMs: 7_000_000, maxGapMs: 800, lastGapMs: 800,
			},
			pcmFedContent: {frames: 10},
			mainProcess: {
				mainStartedAtMs: now - 7_200_000,
				eventLoop: {over50: 5, maxDelayMs: 320, lastOver50AtMs: now - 60_000},
				machineLoad: {mainCpuPercent: 12.5, rssMB: 400},
				machineLoadAgeMs: 800, suspends: 0,
			},
		}, now);
		for (const kept of ['gapsOver250Ms=2', 'firstGapOver50MonoMs=1120', 'lastJitterInvalidMonoMs=600',
			'jitterInvalidWindows=3', 'invalidRateWindowsLow=4', 'lastSeqGapMonoMs=700',
			'pcmFedContent=', 'maxDelayMs=320', 'mainCpuPercent=12.5', 'machineLoadAgeMs=800']) {
			expect(text, kept).toContain(kept);
		}
		expect(text).not.toContain('maxGapMs');
		expect(text).not.toContain('lastGapMs');
		// Monotonic lastFrameAtMs carries no wall age; the epoch
		// main stamps still do.
		expect(text).toContain('lastFrameAtMs=7000000 ');
		expect(text).toContain('秒前');
	});
});
