// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	STUDIO_PCM_CLAIM_COUNTER_KEYS,
	STUDIO_PCM_CREDIT_COUNTER_KEYS,
	STUDIO_PCM_ROUTING_COUNTER_KEYS,
	type StudioPcmRoutingSnapshot,
} from '@fluxer/desktop_ipc/src/StudioPcmRoutingContract';
import {describe, expect, it} from 'vitest';

import {
	formatStudioPcmRoutingDiagnostics,
	readStudioPcmRouting,
} from '@app/features/voice/studio/StudioPcmRoutingDiagnostics';
import {engineMaterialKey} from '@app/features/voice/components/mixer/MixerRenderStability';

function zeros<K extends string>(keys: ReadonlyArray<K>): Record<K, number> {
	return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

function snapshot(
	overrides: Partial<StudioPcmRoutingSnapshot> = {},
): StudioPcmRoutingSnapshot {
	return {
		...zeros(STUDIO_PCM_ROUTING_COUNTER_KEYS),
		targetWebContentsId: null,
		targetKind: null,
		destinations: {
			bus1: {webContentsId: null, kind: null},
			bus2: {webContentsId: null, kind: null},
			bus252: {webContentsId: null, kind: null},
		},
		voiceClaimantId: null,
		discordClaimantId: null,
		micTestClaimantId: null,
		voiceStandbyId: null,
		discordStandbyId: null,
		micTestStandbyId: null,
		monitorDestinationId: null,
		counters: zeros(STUDIO_PCM_CLAIM_COUNTER_KEYS),
		activityOwners: {
			voiceOwnerWindowId: null,
			micTestOwnerWindowId: null,
			counters: {
				voiceOwnerConflicts: 0,
				micTestOwnerConflicts: 0,
				activityWindowDestroyedClears: 0,
			},
		},
		pcmCredit: zeros(STUDIO_PCM_CREDIT_COUNTER_KEYS),
		...overrides,
	};
}

describe('readStudioPcmRouting', () => {
	it('absent, malformed and ok stay distinct', () => {
		expect(readStudioPcmRouting(undefined)).toEqual({kind: 'absent'});
		expect(readStudioPcmRouting(null)).toEqual({kind: 'malformed'});
		expect(readStudioPcmRouting({})).toEqual({kind: 'malformed'});
		const ok = readStudioPcmRouting(snapshot());
		expect(ok.kind).toBe('ok');
	});

	it('a missing, negative or NaN counter is malformed, never zero-filled', () => {
		const missing = {...snapshot()} as Record<string, unknown>;
		delete missing.bus1ForwardedFrames;
		expect(readStudioPcmRouting(missing).kind).toBe('malformed');
		expect(readStudioPcmRouting(snapshot({bus1ForwardedFrames: -1})).kind).toBe(
			'malformed',
		);
		expect(readStudioPcmRouting(snapshot({bus1ForwardedFrames: Number.NaN})).kind).toBe(
			'malformed',
		);
	});

	it('half destinations and unknown kinds are malformed', () => {
		const half = snapshot();
		expect(
			readStudioPcmRouting({
				...half,
				destinations: {...half.destinations, bus1: {webContentsId: 20, kind: null}},
			}).kind,
		).toBe('malformed');
		expect(
			readStudioPcmRouting({
				...half,
				destinations: {...half.destinations, bus1: {webContentsId: 20, kind: 'settings'}},
			}).kind,
		).toBe('malformed');
	});

	it('impossible bus kinds, fractional counters and disagreeing compat fields are malformed', () => {
		const live = snapshot({
			targetWebContentsId: 20, targetKind: 'voice',
			destinations: {
				bus1: {webContentsId: 20, kind: 'voice'},
				bus2: {webContentsId: 20, kind: 'voice'},
				bus252: {webContentsId: 30, kind: 'discord'},
			},
		});
		expect(readStudioPcmRouting(live).kind).toBe('ok');
		// Entry matrix: each bus accepts only the kinds the hub
		// routes there; adjacent legal rows stay ok.
		for (const destinations of [
			{...live.destinations, bus1: {webContentsId: 30, kind: 'discord' as const}},
			{...live.destinations, bus2: {webContentsId: 10, kind: 'mic-test' as const}},
			{...live.destinations, bus2: {webContentsId: 30, kind: 'discord' as const}},
			{...live.destinations, bus252: {webContentsId: 10, kind: 'mic-test' as const}},
		]) {
			expect(readStudioPcmRouting({...live, destinations}).kind).toBe('malformed');
		}
		// Monitor alone: non-claim bus-1 destination is a legal
		// row; monitor on bus2/252 is impossible and malformed.
		expect(readStudioPcmRouting(snapshot({
			targetWebContentsId: 10, targetKind: 'monitor', monitorDestinationId: 10,
			bus1ForwardedMonitorTargetFrames: 42,
			destinations: {bus1: {webContentsId: 10, kind: 'monitor'},
				bus2: {webContentsId: null, kind: null},
				bus252: {webContentsId: null, kind: null}},
		})).kind).toBe('ok');
		for (const destinations of [
			{...live.destinations, bus2: {webContentsId: 10, kind: 'monitor' as const}},
			{...live.destinations, bus252: {webContentsId: 10, kind: 'monitor' as const}},
		]) {
			expect(readStudioPcmRouting({...live, destinations}).kind).toBe('malformed');
		}
		expect(readStudioPcmRouting(snapshot({
			targetWebContentsId: 10, targetKind: 'mic-test',
			destinations: {bus1: {webContentsId: 10, kind: 'mic-test'},
				bus2: {webContentsId: null, kind: null},
				bus252: {webContentsId: 20, kind: 'voice'}},
		})).kind).toBe('ok');
		expect(readStudioPcmRouting(snapshot({bus1ForwardedFrames: 1.5})).kind).toBe('malformed');
		// Compat copy disagreeing with bus1 (or half) trusts neither.
		expect(readStudioPcmRouting({...live, targetWebContentsId: 99}).kind).toBe('malformed');
		expect(readStudioPcmRouting({...live, targetKind: null}).kind).toBe('malformed');
	});

	it('extra future fields do not break the read', () => {
		expect(readStudioPcmRouting({...snapshot(), futureCounter: 7}).kind).toBe('ok');
	});
});

describe('formatStudioPcmRoutingDiagnostics', () => {
	it('unknowns are named, not zeros', () => {
		expect(formatStudioPcmRoutingDiagnostics(undefined)).toContain('未読込');
		expect(formatStudioPcmRoutingDiagnostics({kind: 'absent'})).toContain('未取得');
		expect(formatStudioPcmRoutingDiagnostics({kind: 'malformed'})).toContain('応答不正');
	});

	it('idle zeros show core hops and hide rare sub-counters', () => {
		const text = formatStudioPcmRoutingDiagnostics({kind: 'ok', snapshot: snapshot()});
		expect(text).toContain('宛先 Master=なし・共有=なし・Discord受信=なし');
		expect(text).toContain('Master 転送0');
		expect(text).toContain('Discord受信 転送0');
		expect(text).toContain('parser 破損再同期0');
		expect(text).not.toContain('異常');
		expect(text).not.toContain('例外');
		expect(text).not.toContain('横取り防止');
		expect(text).not.toContain('古い取得値');
	});

	it('live destinations, per-bus hops and moved anomalies all name themselves', () => {
		const text = formatStudioPcmRoutingDiagnostics(
			{
				kind: 'ok',
				snapshot: snapshot({
					destinations: {
						bus1: {webContentsId: 20, kind: 'voice'},
						bus2: {webContentsId: 20, kind: 'voice'},
						bus252: {webContentsId: 30, kind: 'discord'},
					},
					bus1ForwardedFrames: 1200,
					bus1ForwardedVoiceTargetFrames: 1200,
					bus1DroppedNoTargetFrames: 5,
					bus2DroppedGateFrames: 9,
					bus252ForwardedFrames: 800,
					bus252ForwardedDiscordTargetFrames: 800,
					discordPcmDeferredFrames: 1100,
					discordPcmDeferredFlushes: 550,
					discordPcmDeferredExceptions: 2,
					engineDiscordMasterDroppedFrames: 3,
					enginePcmCorruptHeaderResyncs: 1,
					enginePcmResyncDiscardedBytes: 64,
					enginePcmUnknownBusFrames: 4,
					counters: {...zeros(STUDIO_PCM_CLAIM_COUNTER_KEYS), targetStealsPrevented: 2},
					pcmCredit: {
						...zeros(STUDIO_PCM_CREDIT_COUNTER_KEYS),
						droppedOldestFrames: 28,
						inFlightNow: 8,
						creditResets: 1,
					},
				}),
			},
			true,
		);
		expect(text).toContain('古い取得値');
		expect(text).toContain('Master=通話#20');
		expect(text).toContain('Discord受信=Discord#30');
		expect(text).toContain('横取り防止2');
		expect(text).toContain('Master 転送1200（通話1200・マイクテスト0・Monitor0）・宛先なし5');
		expect(text).toContain('gate9');
		expect(text).toContain('Discord受信 転送800');
		expect(text).toContain('Discord送信 遅延1100・flush550');
		expect(text).toContain('例外2');
		expect(text).toContain('engine破棄3');
		expect(text).toContain('転送credit 破棄28・未ack8');
		expect(text).toContain('lease再設定1');
		expect(text).toContain('破損再同期1・再同期破棄bytes64・不明bus4');
	});

	it('hub-invariant violations surface as anomalies', () => {
		const text = formatStudioPcmRoutingDiagnostics({
			kind: 'ok',
			snapshot: snapshot({
				bus1ForwardedDiscordTargetFrames: 7,
				bus252ForwardedMicTestTargetFrames: 6,
			}),
		});
		expect(text).toContain('Discord宛先（異常）7');
		expect(text).toContain('マイクテスト宛先（異常）6');
	});
	it('moving pcmRouting counters never move the settings material key (がたつき)', () => {
		// pcmRouting rides engine status, which the settings tab
		// also polls: the material key is an explicit field list,
		// so per-second counter motion cannot re-render the tab.
		const base = {running: true, ready: true};
		const a = {...base, pcmRouting: snapshot()};
		const b = {...base, pcmRouting: snapshot({bus1ForwardedFrames: 99999})};
		expect(engineMaterialKey(a)).toBe(engineMaterialKey(b));
	});
});
