// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Upstream voice connection details (ping / bitrate / packet
 * loss / jitter) for the 音声デバッグ popup (04 ruling
 * 2026-12-18 01:57 JST, ruling 1): the separate
 * connection-details popout is abolished and these values live
 * only here; normal UI shows a short state / reason name only.
 * This is the one explicit exception to "latency values never
 * enter 音声デバッグ" (ruling 2): currentPingMs /
 * averagePingMs / jitterMs are exempted by exact key name in
 * AudioDebugFormat's isLatencyKey, while every other latency
 * value (tick-late totals, Discord adaptive window / jitter
 * p95, …) still strips there and displays in the settings
 * latency lines instead.
 *
 * Pure builder: the caller reads MediaEngineFacade and passes
 * the values in. Identity never enters: no endpoint, no
 * connection id, no URL/host, no candidate address — transport
 * rows carry enum-shaped fields only. Units are in the key
 * names (voiceStats bitrates are kbps, transport available
 * bitrates are bps, packet loss is percent, duration is
 * seconds). An absent / non-finite measurement stays null
 * (rendered なし by the formatter), distinct from a measured
 * 0 and from a missing key.
 */

export interface VoiceConnectionDebugTransportInput {
	readonly localNetworkType?: string | null;
	readonly localCandidateType?: string | null;
	readonly localProtocol?: string | null;
	readonly remoteCandidateType?: string | null;
	readonly remoteProtocol?: string | null;
	readonly candidatePairState?: string | null;
	readonly iceState?: string | null;
	readonly dtlsState?: string | null;
	readonly networkType?: string | null;
	readonly localRelayProtocol?: string | null;
	readonly peerConnectionMode?: string | null;
	readonly selectedCandidatePairChanges?: number | null;
	readonly availableOutgoingBitrate?: number | null;
	readonly availableIncomingBitrate?: number | null;
}

export interface VoiceConnectionDebugInput {
	readonly connected: boolean | null | undefined;
	readonly connecting: boolean | null | undefined;
	readonly currentLatencyMs: number | null | undefined;
	readonly averageLatencyMs: number | null | undefined;
	readonly voiceStats:
		| {
				readonly audioSendBitrate?: number | null;
				readonly audioRecvBitrate?: number | null;
				readonly videoSendBitrate?: number | null;
				readonly videoRecvBitrate?: number | null;
				readonly audioPacketLoss?: number | null;
				readonly videoPacketLoss?: number | null;
				readonly jitter?: number | null;
				readonly participantCount?: number | null;
				readonly duration?: number | null;
		  }
		| null
		| undefined;
	readonly publisherTransport: VoiceConnectionDebugTransportInput | null | undefined;
	readonly subscriberTransport: VoiceConnectionDebugTransportInput | null | undefined;
	/** Per-track RTC counters (.94 send crackle: the aggregate
	 * bitrate/loss%/jitter above cannot separate worklet
	 * underrun from RTP loss/retransmission or receiver PLC).
	 * Aggregated by direction+kind below; ssrc/mid/rid/track
	 * identity never enters. */
	readonly perTrackStats?: ReadonlyArray<VoiceConnectionDebugTrackInput> | null | undefined;
	/** Room reconnections this session: a counter reset or a
	 * gap spanning a reconnect is not a ring/stall verdict. */
	readonly reconnectionCount?: number | null | undefined;
}

export interface VoiceConnectionDebugTrackInput {
	readonly direction?: string | null;
	readonly kind?: string | null;
	readonly active?: boolean | null;
	readonly packetsSent?: number | null;
	readonly packetsReceived?: number | null;
	readonly packetsLost?: number | null;
	readonly packetsDiscarded?: number | null;
	readonly retransmittedPacketsSent?: number | null;
	readonly retransmittedBytesSent?: number | null;
	readonly nackCount?: number | null;
	readonly pliCount?: number | null;
	readonly firCount?: number | null;
	readonly jitterMs?: number | null;
	readonly packetsLossPercent?: number | null;
	readonly concealedSamples?: number | null;
	readonly silentConcealedSamples?: number | null;
	readonly insertedSamplesForDeceleration?: number | null;
	readonly removedSamplesForAcceleration?: number | null;
	readonly jitterBufferEmittedCount?: number | null;
	readonly totalSamplesReceived?: number | null;
	readonly framesDropped?: number | null;
	readonly freezeCount?: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sumOrNull(a: number | null, b: number | null): number | null {
	return a == null || b == null ? null : a + b;
}

function transportSection(
	transport: VoiceConnectionDebugTransportInput | null | undefined,
): Record<string, unknown> | null {
	if (transport == null) return null;
	// Enum fields only: localCandidateUrlHost (host) and
	// currentRoundTripTimeMs (a latency value outside the
	// ruling-1 exception) deliberately never enter.
	return {
		localNetworkType: transport.localNetworkType ?? null,
		localCandidateType: transport.localCandidateType ?? null,
		localProtocol: transport.localProtocol ?? null,
		remoteCandidateType: transport.remoteCandidateType ?? null,
		remoteProtocol: transport.remoteProtocol ?? null,
		candidatePairState: transport.candidatePairState ?? null,
		iceState: transport.iceState ?? null,
		dtlsState: transport.dtlsState ?? null,
		networkType: transport.networkType ?? null,
		localRelayProtocol: transport.localRelayProtocol ?? null,
		peerConnectionMode: transport.peerConnectionMode ?? null,
		selectedCandidatePairChanges: finiteOrNull(transport.selectedCandidatePairChanges),
	};
}

const TRACK_SUM_FIELDS = [
	'packetsSent', 'packetsReceived', 'packetsLost', 'packetsDiscarded',
	'retransmittedPacketsSent', 'retransmittedBytesSent', 'nackCount',
	'pliCount', 'firCount', 'concealedSamples', 'silentConcealedSamples',
	'insertedSamplesForDeceleration', 'removedSamplesForAcceleration',
	'jitterBufferEmittedCount', 'totalSamplesReceived', 'framesDropped',
	'freezeCount',
] as const;

/** Direction+kind sums of the per-track RTC counters: send
 * crackle separates into packetsSent vs retransmitted/nack
 * (network loss), receiver concealed/inserted/removed samples
 * (PLC/time-stretch at the far end is inbound-only evidence),
 * and jitter max. A field no track measured stays null. */
function perTrackSection(
	tracks: ReadonlyArray<VoiceConnectionDebugTrackInput> | null | undefined,
): Record<string, unknown> | null {
	if (tracks == null) return null;
	const groups = new Map<string, Array<VoiceConnectionDebugTrackInput>>();
	for (const track of tracks) {
		const key = `${track.direction ?? 'unknown'}-${track.kind ?? 'unknown'}`;
		groups.set(key, [...(groups.get(key) ?? []), track]);
	}
	const out: Record<string, unknown> = {trackCount: tracks.length};
	for (const [key, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		const sums: Record<string, unknown> = {
			tracks: group.length,
			activeTracks: group.filter((track) => track.active === true).length,
		};
		for (const field of TRACK_SUM_FIELDS) {
			const values = group
				.map((track) => finiteOrNull(track[field]))
				.filter((value): value is number => value != null);
			sums[field] = values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
		}
		const jitters = group
			.map((track) => finiteOrNull(track.jitterMs))
			.filter((value): value is number => value != null);
		sums.jitterMs = jitters.length > 0 ? Math.max(...jitters) : null;
		const losses = group
			.map((track) => finiteOrNull(track.packetsLossPercent))
			.filter((value): value is number => value != null);
		sums.packetsLossPercentMax = losses.length > 0 ? Math.max(...losses) : null;
		out[key] = sums;
	}
	return out;
}

/** Outbound audio rows, one per track, identity-free and
 * sorted by packets sent: the direction+kind sums above merge
 * Master and the direct share into one send-audio total, so
 * loss/retransmission on one could not be told from the
 * other. Rows pair with the per-bus localEgress packet counts
 * in the same copy; no ssrc/mid/rid/track id enters. */
function outboundAudioTracks(
	tracks: ReadonlyArray<VoiceConnectionDebugTrackInput> | null | undefined,
): Array<Record<string, unknown>> | null {
	if (tracks == null) return null;
	return tracks
		.filter((track) => (track.direction === 'send' || track.direction === 'outbound') && track.kind === 'audio')
		.map((track) => ({
			active: track.active ?? null,
			packetsSent: finiteOrNull(track.packetsSent),
			packetsLost: finiteOrNull(track.packetsLost),
			packetsDiscarded: finiteOrNull(track.packetsDiscarded),
			retransmittedPacketsSent: finiteOrNull(track.retransmittedPacketsSent),
			nackCount: finiteOrNull(track.nackCount),
			jitterMs: finiteOrNull(track.jitterMs),
			packetsLossPercent: finiteOrNull(track.packetsLossPercent),
		}))
		.sort((a, b) => (b.packetsSent ?? -1) - (a.packetsSent ?? -1));
}

export function voiceConnectionDebugSection(
	input: VoiceConnectionDebugInput,
): Record<string, unknown> {
	const stats = input.voiceStats ?? null;
	const audioSendKbps = finiteOrNull(stats?.audioSendBitrate);
	const audioRecvKbps = finiteOrNull(stats?.audioRecvBitrate);
	const videoSendKbps = finiteOrNull(stats?.videoSendBitrate);
	const videoRecvKbps = finiteOrNull(stats?.videoRecvBitrate);
	return {
		connected: input.connected ?? null,
		connecting: input.connecting ?? null,
		currentPingMs: finiteOrNull(input.currentLatencyMs),
		averagePingMs: finiteOrNull(input.averageLatencyMs),
		audioSendKbps,
		audioRecvKbps,
		videoSendKbps,
		videoRecvKbps,
		totalSendKbps: sumOrNull(audioSendKbps, videoSendKbps),
		totalRecvKbps: sumOrNull(audioRecvKbps, videoRecvKbps),
		audioPacketLossPercent: finiteOrNull(stats?.audioPacketLoss),
		videoPacketLossPercent: finiteOrNull(stats?.videoPacketLoss),
		jitterMs: finiteOrNull(stats?.jitter),
		// Same fallback the abolished popout used: outgoing
		// capacity from the publisher first, incoming from the
		// subscriber first. Transport available bitrates are bps.
		availableOutgoingBitrateBps: finiteOrNull(
			input.publisherTransport?.availableOutgoingBitrate ??
				input.subscriberTransport?.availableOutgoingBitrate,
		),
		availableIncomingBitrateBps: finiteOrNull(
			input.subscriberTransport?.availableIncomingBitrate ??
				input.publisherTransport?.availableIncomingBitrate,
		),
		durationSeconds: finiteOrNull(stats?.duration),
		participantCount: finiteOrNull(stats?.participantCount),
		publisherTransport: transportSection(input.publisherTransport),
		subscriberTransport: transportSection(input.subscriberTransport),
		perTrackRtc: perTrackSection(input.perTrackStats),
		outboundAudioTracks: outboundAudioTracks(input.perTrackStats),
		reconnectionCount: finiteOrNull(input.reconnectionCount),
	};
}
