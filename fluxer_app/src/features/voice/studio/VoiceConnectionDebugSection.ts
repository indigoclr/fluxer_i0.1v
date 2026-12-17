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
	};
}
