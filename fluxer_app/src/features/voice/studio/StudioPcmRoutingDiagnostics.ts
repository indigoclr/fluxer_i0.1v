// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	parseStudioPcmRoutingSnapshot,
	type StudioPcmHubDestination,
	type StudioPcmRoutingSnapshot,
} from '@fluxer/desktop_ipc/src/StudioPcmRoutingContract';

/**
 * Settings-only display of main's PCM routing hop evidence
 * (shared contract: StudioPcmRoutingContract). This is the
 * typed UI consumer the counters lacked: they rode bridge state
 * with nothing rendering them, so "Master forwarded 0" versus
 * "forwarded, renderer lost it" was indistinguishable where the
 * user looks. Core forwarded/dropped numbers always show (zero
 * is evidence); rare sub-counters appear only when nonzero, so
 * a healthy idle line stays short. Absent (old main) and
 * malformed replies stay distinct named unknowns, never zeros.
 */

export type StudioPcmRoutingRead =
	| {readonly kind: 'ok'; readonly snapshot: StudioPcmRoutingSnapshot}
	| {readonly kind: 'absent'}
	| {readonly kind: 'malformed'};

/** Classify the engine-status `pcmRouting` field. */
export function readStudioPcmRouting(raw: unknown): StudioPcmRoutingRead {
	if (raw === undefined) return {kind: 'absent'};
	const snapshot = parseStudioPcmRoutingSnapshot(raw);
	return snapshot == null ? {kind: 'malformed'} : {kind: 'ok', snapshot};
}

const KIND_LABELS = {voice: '通話', discord: 'Discord', 'mic-test': 'マイクテスト', monitor: 'Monitor'} as const;

function destinationText(destination: StudioPcmHubDestination): string {
	return destination.webContentsId == null || destination.kind == null
		? 'なし'
		: `${KIND_LABELS[destination.kind]}#${destination.webContentsId}`;
}

/** `・labelN` only when the sub-counter moved. */
function whenMoved(label: string, value: number): string {
	return value > 0 ? `・${label}${value}` : '';
}

/**
 * Concise Japanese lines for the settings diagnostics.
 * `read` undefined = not read yet; `stale` = the snapshot is
 * past the diagnostics freshness window (old evidence, said so).
 */
export function formatStudioPcmRoutingDiagnostics(
	read: StudioPcmRoutingRead | undefined,
	stale = false,
): string {
	if (read === undefined) return 'PCM経路（main）: 未読込';
	if (read.kind === 'absent') return 'PCM経路（main）: 未取得（mainが未対応）';
	if (read.kind === 'malformed') return 'PCM経路（main）: 未取得（応答不正）';
	const s = read.snapshot;
	const credit = s.pcmCredit;
	const conflicts =
		s.activityOwners.counters.voiceOwnerConflicts +
		s.activityOwners.counters.micTestOwnerConflicts;
	const lines = [
		`PCM経路（main、起動後累計${stale ? '・古い取得値' : ''}）: 音が止まった区間の特定用。転送0や宛先なしの増加が停止区間。`,
		`宛先 Master=${destinationText(s.destinations.bus1)}・共有=${destinationText(s.destinations.bus2)}・Discord受信=${destinationText(s.destinations.bus252)}` +
			whenMoved('横取り防止', s.counters.targetStealsPrevented) +
			whenMoved('同種競合拒否', s.counters.sameKindClaimsDenied) +
			whenMoved('所有競合', conflicts),
		`Master 転送${s.bus1ForwardedFrames}（通話${s.bus1ForwardedVoiceTargetFrames}・マイクテスト${s.bus1ForwardedMicTestTargetFrames}・Monitor${s.bus1ForwardedMonitorTargetFrames}）・宛先なし${s.bus1DroppedNoTargetFrames}・活動gate${s.bus1DroppedActivityGateFrames}・engine破棄${s.engineMasterDroppedFrames}` +
			whenMoved('テスト中宛先なし', s.bus1DroppedNoTargetWhileMicTestFrames) +
			whenMoved('Discord宛先（異常）', s.bus1ForwardedDiscordTargetFrames),
		`共有 転送${s.bus2ForwardedFrames}・宛先なし${s.bus2DroppedNoTargetFrames}・gate${s.bus2DroppedGateFrames}／Discord受信 転送${s.bus252ForwardedFrames}（Discord${s.bus252ForwardedDiscordTargetFrames}・通話${s.bus252ForwardedVoiceTargetFrames}）・宛先なし${s.bus252DroppedNoTargetFrames}` +
			whenMoved('宛先消滅', s.bus252DroppedTargetDestroyedFrames) +
			whenMoved('マイクテスト宛先（異常）', s.bus252ForwardedMicTestTargetFrames),
		`Discord送信 遅延${s.discordPcmDeferredFrames}・flush${s.discordPcmDeferredFlushes}・未送信破棄${s.discordPcmDroppedNotSendingFrames}・engine破棄${s.engineDiscordMasterDroppedFrames}` +
			whenMoved('上限破棄', s.discordPcmDeferredDroppedFrames) +
			whenMoved('例外', s.discordPcmDeferredExceptions),
		`転送credit 破棄${credit.droppedOldestFrames}・未ack${credit.inFlightNow}・待機${credit.queuedNow}` +
			whenMoved('lease再設定', credit.creditResets) +
			whenMoved('過剰ack', credit.overAckFrames) +
			`／parser 破損再同期${s.enginePcmCorruptHeaderResyncs}` +
			whenMoved('再同期破棄bytes', s.enginePcmResyncDiscardedBytes) +
			whenMoved('不明bus', s.enginePcmUnknownBusFrames) +
			whenMoved('callback例外', s.enginePcmCallbackExceptions),
	];
	return lines.join('\n');
}
