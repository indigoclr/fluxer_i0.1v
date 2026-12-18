// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {formatAudioDebugValue} from './AudioDebugFormat';
import {voiceConnectionDebugSection} from './VoiceConnectionDebugSection';

const NOW = 6_000;

describe('voiceConnectionDebugSection (04 ruling 1: connection details only in 音声デバッグ)', () => {
	it('carries every ping/bitrate/loss/jitter value through the sanitizer into the copy', () => {
		const section = voiceConnectionDebugSection({
			connected: true,
			connecting: false,
			currentLatencyMs: 23,
			averageLatencyMs: 31,
			voiceStats: {
				audioSendBitrate: 64,
				audioRecvBitrate: 58,
				videoSendBitrate: 1200,
				videoRecvBitrate: 900,
				audioPacketLoss: 1.5,
				videoPacketLoss: 0.5,
				jitter: 4,
				participantCount: 3,
				duration: 3725,
			},
			publisherTransport: {
				localNetworkType: 'ethernet',
				localCandidateType: 'host',
				localProtocol: 'udp',
				remoteCandidateType: 'srflx',
				remoteProtocol: 'udp',
				candidatePairState: 'succeeded',
				iceState: 'connected',
				dtlsState: 'connected',
				networkType: 'ethernet',
				localRelayProtocol: 'udp',
				peerConnectionMode: 'publisher',
				selectedCandidatePairChanges: 2,
				availableOutgoingBitrate: 5_000_000,
				availableIncomingBitrate: 4_000_000,
			},
			subscriberTransport: {
				localNetworkType: 'wifi',
				localCandidateType: 'relay',
				localProtocol: 'udp',
				remoteCandidateType: 'host',
				remoteProtocol: 'udp',
				candidatePairState: 'succeeded',
				iceState: 'completed',
				dtlsState: 'connected',
				availableOutgoingBitrate: 3_000_000,
				availableIncomingBitrate: 6_000_000,
			},
		});
		const text = formatAudioDebugValue(section, NOW);
		for (const expected of [
			'connected=true',
			'connecting=false',
			'currentPingMs=23',
			'averagePingMs=31',
			'audioSendKbps=64',
			'audioRecvKbps=58',
			'videoSendKbps=1200',
			'videoRecvKbps=900',
			'totalSendKbps=1264',
			'totalRecvKbps=958',
			'audioPacketLossPercent=1.5',
			'videoPacketLossPercent=0.5',
			'jitterMs=4',
			'availableOutgoingBitrateBps=5000000',
			'availableIncomingBitrateBps=6000000',
			'durationSeconds=3725',
			'participantCount=3',
			'localNetworkType=ethernet',
			'localCandidateType=host',
			'remoteCandidateType=srflx',
			'candidatePairState=succeeded',
			'iceState=completed',
			'dtlsState=connected',
			'peerConnectionMode=publisher',
			'selectedCandidatePairChanges=2',
		]) {
			expect(text).toContain(expected);
		}
		// Nothing collapsed to the sanitizer's unreadable bucket.
		expect(text).not.toContain('other');
	});

	it('never carries endpoint / connection id / URL / secret shapes, even if the owner object has them', () => {
		const section = voiceConnectionDebugSection({
			connected: true,
			connecting: false,
			currentLatencyMs: 23,
			averageLatencyMs: null,
			voiceStats: {audioSendBitrate: 64, jitter: 4},
			// Extra owner fields must not ride along: the builder
			// picks named fields only.
			publisherTransport: {
				localCandidateType: 'host',
				...({
					localCandidateUrlHost: 'voice.example.invalid',
					currentRoundTripTimeMs: 99,
					endpoint: 'wss://voice.example.invalid:443',
					connectionId: '123456789012345678',
					token: 'sk-secretsecretsecret',
				} as Record<string, unknown>),
			},
			subscriberTransport: null,
		});
		const text = formatAudioDebugValue(section, NOW);
		for (const gone of [
			'voice.example.invalid',
			'wss',
			'123456789012345678',
			'sk-secret',
			'endpoint',
			'connectionId',
			'localCandidateUrlHost',
			'currentRoundTripTimeMs',
			'99',
		]) {
			expect(text).not.toContain(gone);
		}
		expect(text).toContain('currentPingMs=23');
		expect(text).toContain('subscriberTransport=なし');
	});

	it('aggregates per-track RTC send/receive counters for send-crackle judgment, identity-free', () => {
		const section = voiceConnectionDebugSection({
			connected: true,
			connecting: false,
			currentLatencyMs: 23,
			averageLatencyMs: 31,
			voiceStats: {audioSendBitrate: 64, jitter: 4},
			publisherTransport: null,
			subscriberTransport: null,
			perTrackStats: [
				{direction: 'send', kind: 'audio', active: true, packetsSent: 1000, retransmittedPacketsSent: 30, retransmittedBytesSent: 4000, nackCount: 25, jitterMs: 6},
				{direction: 'recv', kind: 'audio', active: true, packetsReceived: 900, packetsLost: 40, packetsDiscarded: 5, concealedSamples: 9600, silentConcealedSamples: 4800, insertedSamplesForDeceleration: 960, removedSamplesForAcceleration: 480, jitterBufferEmittedCount: 950, jitterMs: 9},
			],
		});
		const text = formatAudioDebugValue(section, NOW);
		for (const expected of [
			'trackCount=2', 'send-audio', 'packetsSent=1000',
			'retransmittedPacketsSent=30', 'nackCount=25',
			'recv-audio', 'packetsLost=40', 'concealedSamples=9600',
			'insertedSamplesForDeceleration=960', 'jitterBufferEmittedCount=950',
		]) expect(text).toContain(expected);
		expect(text).not.toContain('other');
	});

	it('keeps unmeasured null distinct from a measured zero', () => {
		const section = voiceConnectionDebugSection({
			connected: false,
			connecting: true,
			currentLatencyMs: null,
			averageLatencyMs: undefined,
			voiceStats: {audioSendBitrate: 0, audioPacketLoss: 0, jitter: 0},
			publisherTransport: null,
			subscriberTransport: undefined,
		});
		const text = formatAudioDebugValue(section, NOW);
		expect(text).toContain('currentPingMs=なし');
		expect(text).toContain('averagePingMs=なし');
		expect(text).toContain('audioSendKbps=0');
		expect(text).toContain('audioPacketLossPercent=0');
		expect(text).toContain('jitterMs=0');
		// A total with an unmeasured leg is unmeasured, not partial.
		expect(text).toContain('totalSendKbps=なし');
		expect(text).toContain('availableOutgoingBitrateBps=なし');
		expect(text).toContain('durationSeconds=なし');
		expect(text).toContain('participantCount=なし');
	});

	it('the ruling-1 exception is exact-key only: other latency values still strip beside it', () => {
		const text = formatAudioDebugValue(
			{
				connection: voiceConnectionDebugSection({
					connected: true,
					connecting: false,
					currentLatencyMs: 23,
					averageLatencyMs: 31,
					voiceStats: {jitter: 4},
					publisherTransport: null,
					subscriberTransport: null,
				}),
				tickLateTotalMs: 987,
				receiveAdaptiveWindowMs: 137,
				receiveJitterP95Ms: 42,
				discordReceiveLatency: {
					adaptiveWindowMs: 137,
					jitterP95Ms: 42,
					receiving: true,
					voiceStatus: 'ready',
				},
				workletJitterMs: 55,
				pingMs: 66,
			},
			NOW,
		);
		expect(text).toContain('currentPingMs=23');
		expect(text).toContain('averagePingMs=31');
		expect(text).toContain('jitterMs=4');
		// Ruling 2 values belong to the settings latency lines;
		// the debug copy must not carry them (state beside them
		// is evidence and stays).
		for (const gone of ['tickLateTotalMs', '987', '137', '42', 'adaptiveWindowMs', 'jitterP95Ms', 'workletJitterMs', '55', 'pingMs=66']) {
			expect(text).not.toContain(gone);
		}
		expect(text).toContain('receiving=true');
		expect(text).toContain('voiceStatus=ready');
	});
});

describe('outbound audio rows + reconnections (.95)', () => {
	it('separates Master from share loss without identity', () => {
		const section = voiceConnectionDebugSection({
			connected: true, connecting: false, currentLatencyMs: 10, averageLatencyMs: 10,
			voiceStats: null, publisherTransport: null, subscriberTransport: null,
			reconnectionCount: 2,
			perTrackStats: [
				{direction: 'send', kind: 'audio', active: true, packetsSent: 500, packetsLost: 40, nackCount: 30},
				{direction: 'send', kind: 'audio', active: true, packetsSent: 9000, packetsLost: 0, nackCount: 0},
				{direction: 'send', kind: 'video', active: true, packetsSent: 700},
				{direction: 'recv', kind: 'audio', active: true, packetsReceived: 800},
			],
		});
		expect(section.reconnectionCount).toBe(2);
		const rows = section.outboundAudioTracks as Array<Record<string, unknown>>;
		expect(rows.map((row) => row.packetsSent)).toEqual([9000, 500]);
		expect(rows[1]).toMatchObject({packetsLost: 40, nackCount: 30});
		expect(formatAudioDebugValue(section, NOW)).toContain('reconnectionCount=2');
	});
});
