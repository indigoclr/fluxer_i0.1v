// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {formatAudioDebugValue} from './AudioDebugFormat';
import {
	applyStudioVoiceGateAckSnapshot,
	getStudioVoiceGateAckState,
} from '@app/features/voice/engine/StudioVoiceGate';
import {
	createStudioAudioShareNotEvaluatedTracker,
	formatStudioAudioShareProof,
	studioBridgeDiagnosticsReadExpired,
	studioSuppressionReportExpired,
	formatStudioBridgeDiagnostics,
	formatStudioSuppression,
	studioAudioShareProofDebugSection,
	studioAudioShareProofVerdict,
	studioAudioShareProofWarning,
	studioAudioShareWantedState,
} from './StudioBridgeDiagnosticsFormat';

const reconcileCounters = {
	requested: 10,
	coalesced: 3,
	started: 7,
	completed: 5,
	failed: 1,
	listenerTimeouts: 0,
	listenerDeliveryTimeouts: 0,
	listenerDeliveryFailures: 0,
	listenerLateSettles: 0,
	listenerCoalesced: 0,
	activationCoalesced: 0,
	stopFailures: 0,
	deadlineExpiries: 2,
	zombieDiscards: 4,
	zombieLateSettles: 1,
	deadlineDrains: 2,
	waiterReleases: 6,
	orphanRegistrations: 1,
	orphanStopAttempts: 2,
	orphanStopFailures: 0,
	orphanStopSuccesses: 1,
	lastDurationMs: 10000,
	maxDurationMs: 10000,
	runningAgeMs: 123,
	pendingAgeMs: 45,
	orphanedHandles: 1,
};

describe('formatStudioBridgeDiagnostics', () => {
	it('surfaces reconcile stagnation, probe reject, publish timeout and gate counters', () => {
		const text = formatStudioBridgeDiagnostics(
			{
				mode: 'unavailable',
				reason: 'bridge-reconcile-stalled',
				activationCounters: {
					attempts: 3,
					proofs: 1,
					failures: 2,
					aborts: 0,
					lastProofAtMs: null,
					probeTimeouts: 4,
					probeFailures: 5,
					lastProbeFailureReason: 'sender-probe-failed: getStats exploded',
				},
				gateOpenProofCounters: {proofs: 2, failures: 1, lastFailureReason: 'master-worklet-content-silent', quietAlive: 7, churnTransitions: 9, gateCloses: 5, gateOpens: 4, reproofAttempts: 4, accumulatedOpenMismatchMs: 300, totalOpenMs: 5000},
				reconcileCounters,
				publishCounters: {
					masterPublishes: 2,
					masterUnpublishes: 1,
					sharePublishes: 3,
					shareUnpublishes: 2,
					gateRefusals: 0,
					publishFailures: 6,
					publishTimeouts: 2,
					unpublishTimeouts: 1,
					activeTimeouts: 3,
					flipCoalesced: 4,
					lastPublishFailureReason: 'Master-publish-timeout',
					activeCoalesced: 0,
					lastGateReason: null,
				},
			},
			{
				mode: 'failed',
				reason: 'share-sender-unproven',
				senderLocalEgressBytesSent: null,
				senderLocalEgressPacketsSent: null,
				proofAtMs: null,
				pcmFrames: 0,
			},
		);
		expect(text).toContain('bridge-reconcile-stalled');
		expect(text).toContain('期限満了2');
		expect(text).toContain('滞留 実行中123ms/保留45ms');
		expect(text).toContain('reject5');
		expect(text).toContain('getStats exploded');
		expect(text).toContain('publish Master2/共有3');
		expect(text).toContain('Master-publish-timeout');
		expect(text).toContain('無言生存7');
		expect(text).toContain('ゾンビ破棄4');
		expect(text).toContain('開閉遷移9');
		expect(text).toContain('不一致累積300ms');
		// No sender proof yet reads 未証明, never a 0 ms age.
		expect(text).toContain('sender証明 未証明');
	});

	it('fresh owner counters win over a frozen published snapshot', () => {
		// The published voice snapshot froze before the stall:
		// stale ages/counts must not mask the live owner read.
		const text = formatStudioBridgeDiagnostics(
			{
				mode: 'unavailable',
				reason: 'bridge-reconcile-stalled',
				reconcileCounters: {...reconcileCounters, runningAgeMs: 0, pendingAgeMs: 0, deadlineExpiries: 0},
				activationCounters: {
					attempts: 0,
					proofs: 0,
					failures: 0,
					aborts: 0,
					lastProofAtMs: null,
					probeTimeouts: 0,
					probeFailures: 0,
					lastProbeFailureReason: null,
				},
			},
			{
				mode: 'inactive',
				reason: 'not-wanted',
				senderLocalEgressBytesSent: null,
				senderLocalEgressPacketsSent: null,
				proofAtMs: null,
				pcmFrames: 0,
			},
			{
				reconcileCounters,
				activationCounters: {
					attempts: 2,
					proofs: 0,
					failures: 2,
					aborts: 0,
					lastProofAtMs: null,
					probeTimeouts: 1,
					probeFailures: 3,
					lastProbeFailureReason: 'sender-probe-failed: boom',
				},
				gateOpenProofCounters: {proofs: 0, failures: 1, lastFailureReason: 'master-content-silent', quietAlive: 0, churnTransitions: 3, gateCloses: 2, gateOpens: 1, reproofAttempts: 1, accumulatedOpenMismatchMs: 1200, totalOpenMs: 2000},
				shareProof: null,
				nowMs: 100_000,
			},
		);
		expect(text).toContain('滞留 実行中123ms/保留45ms');
		expect(text).toContain('期限満了2');
		expect(text).toContain('Master probe 試行2');
		expect(text).toContain('reject3');
		expect(text).toContain('gate開放証明 成功0・無言生存0・失敗1');
		expect(text).toContain('分離証明 不明（未取得）');
	});

	it('unmeasured counters read 不明, distinct from measured zero', () => {
		const text = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected'},
			{
				mode: 'inactive',
				reason: 'not-wanted',
				senderLocalEgressBytesSent: null,
				senderLocalEgressPacketsSent: null,
				proofAtMs: null,
				pcmFrames: 0,
			},
		);
		expect(text).toContain('reconcile 不明');
		expect(text).toContain('Master probe 不明');
		expect(text).toContain('共有 probe 不明');
		expect(text).toContain('publish 不明');
		expect(text).toContain('gate開放証明 不明');
		expect(text).not.toContain('成功0');
	});

	it('idle reconcile ages read なし, not a 0 ms stagnation', () => {
		const text = formatStudioBridgeDiagnostics(
			{mode: 'master', reason: 'master-proven', senderProofAtMs: 99_000},
			{
				mode: 'proven',
				reason: 'share-sender-proven',
				senderLocalEgressBytesSent: 10,
				senderLocalEgressPacketsSent: 2,
				proofAtMs: 98_500,
				pcmFrames: 10,
			},
			{
				reconcileCounters: {...reconcileCounters, runningAgeMs: 0, pendingAgeMs: 0},
				nowMs: 100_000,
			},
		);
		expect(text).toContain('滞留 実行中なし/保留なし');
		expect(text).toContain('sender証明 1000ms前');
		expect(text).toContain('sender証明 1500ms前');
	});
});

describe('studio audio-share separation proof UI', () => {
	const proven = {
		audioShareWanted: true,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofReason: '',
		audioShareProofEvaluations: 120,
		audioShareProofBlockedEvents: 1,
		audioShareProofResumedEvents: 1,
		audioShareProofAgeMs: 80,
		audioShareProofStaleEvents: 0,
		audioShareSpawnAttempts: 2,
		audioShareSpawnFailures: 0,
		audioShareProofGeneration: 7,
		audioShareProofDiscardedEvents: 3,
		engineGeneration: 2,
		suppressionAgeMs: 120,
		suppressionStale: false,
	};

	it('proven state is readable with generation/discard counters and never warns', () => {
		expect(studioAudioShareProofVerdict(proven)).toBe('proven');
		expect(studioAudioShareProofWarning(proven)).toBeNull();
		// Aggregation: verdict/generation live in the debug section.
		expect(studioAudioShareProofDebugSection(proven).proofVerdict).toBe('proven');
		expect(studioAudioShareProofDebugSection(proven).proofGeneration).toBe(7);
		const text = formatStudioAudioShareProof(proven);
		expect(text).toContain('分離証明 証明済み');
		expect(text).toContain('評価120回・停止1回・再開1回');
		expect(text).toContain('鮮度80ms');
		expect(text).toContain('証明世代7・世代破棄3回');
		expect(text).toContain('エンジン世代2');
	});

	it('aggregated proof judgment stays readable through the debug sanitizer, without leaks', () => {
		// Executing the aggregation destination path: chip/proof/
		// suppression Japanese lines collapsed to `other` there.
		const text = formatAudioDebugValue(
			studioAudioShareProofDebugSection({
				...proven,
				suppressionVerdict: 'signal-proven',
				suppressionReason: 'same-output-excluded-signal',
				suppressedSourceIds: ['fixed-track'],
				suppressedRoutes: 1,
				suppressedPeakDb: -9,
				suppressedEpisodePeakDb: -9,
				retiringCaptureSource: 'voice-mic',
				retiringNoSendSources: ['voice-mic'],
			}),
			6_000,
		);
		expect(text).toContain('proofVerdict=proven');
		expect(text).toContain('proofCode=proven');
		expect(text).toContain('proofEvaluations=120');
		expect(text).toContain('suppressionVerdict=signal-proven');
		expect(text).toContain('suppressionUnproven=false');
		expect(text).toContain('suppressedCount=1');
		expect(text).toContain('retiringNoSendCount=1');
		expect(text).not.toContain('=other');
		expect(text).not.toContain('fixed-track');
		expect(text).not.toContain('voice-mic');
		// Blocked: the code names the stop; the free-text reason
		// (device names ride it) never enters the section.
		const blockedText = formatAudioDebugValue(
			studioAudioShareProofDebugSection({
				audioShareWanted: true,
				audioShareProofShareable: false,
				audioShareProofCode: 'designated-is-default',
				audioShareProofReason: '既定出力 Analog (1+2) のため停止しました',
				suppressionAgeMs: 10,
			}),
			6_000,
		);
		expect(blockedText).toContain('proofVerdict=blocked');
		expect(blockedText).toContain('proofCode=designated-is-default');
		expect(blockedText).not.toContain('Analog');
		expect(blockedText).not.toContain('=other');
		// Absent report: unknown stays named, never proven/zero.
		const absentText = formatAudioDebugValue(studioAudioShareProofDebugSection(null), 6_000);
		expect(absentText).toContain('proofVerdict=unknown');
		expect(absentText).toContain('suppressionVerdict=なし');
		expect(absentText).not.toContain('proofEvaluations=');
	});

	it('stop-in-progress evidence reaches the proof line, never as stopped', () => {
		const stopping = {
			...proven,
			audioShareProofShareable: false,
			audioShareProofCode: 'designated-is-default',
			audioShareProofReason: '停止しました',
			audioShareCaptureLive: true,
			audioShareCaptureStopping: true,
			audioShareProofStopEvents: 2,
			audioShareProofEpisode: 9,
			shareDirectPcmDroppedEvents: 3,
			discordSharePcmDroppedEvents: 1,
		};
		const text = formatStudioAudioShareProof(stopping);
		expect(text).toContain('共有キャプチャ停止中（未完了）');
		expect(text).toContain('証明喪失停止2回・証明世代9');
		expect(text).toContain('直接PCM破棄3・Discord共有PCM破棄1');
		expect(text).not.toContain('停止済み');
		const stopped = formatStudioAudioShareProof({
			...stopping,
			audioShareCaptureLive: false,
			audioShareCaptureStopping: false,
		});
		expect(stopped).toContain('共有キャプチャ停止済み');
		// Absent capture state is unknown, not stopped.
		expect(formatStudioAudioShareProof(proven)).toContain('共有キャプチャ不明');
	});

	it('blocked verdict warns even without a reason or counters', () => {
		const blocked = {
			audioShareWanted: true,
			audioShareProofShareable: false,
			audioShareProofCode: 'engine-proof-discarded',
		};
		expect(studioAudioShareProofVerdict(blocked)).toBe('blocked');
		const warning = studioAudioShareProofWarning(blocked);
		expect(warning).toContain('音声共有停止: engine-proof-discarded');
		// Reason only on the badge; counters/ages aggregate
		// to the debug section, absent stays undefined there.
		expect(warning).not.toContain('評価');
		expect(studioAudioShareProofDebugSection(blocked).proofEvaluations).toBeUndefined();
	});

	it('intent alone never proves: not-evaluated and unknown stay distinct', () => {
		const notEvaluated = {
			audioShareWanted: true,
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
		};
		expect(studioAudioShareProofVerdict(notEvaluated)).toBe('not-evaluated');
		expect(studioAudioShareProofWarning(notEvaluated)).toBeNull();
		expect(studioAudioShareProofDebugSection(notEvaluated).proofVerdict).toBe('not-evaluated');
		expect(formatStudioAudioShareProof(notEvaluated)).toContain('分離証明 未評価');
		expect(formatStudioAudioShareProof(notEvaluated)).toContain('鮮度未測定');

		expect(studioAudioShareProofVerdict(null)).toBe('unknown');
		expect(studioAudioShareProofVerdict({audioShareWanted: true})).toBe('unknown');
		// Shareable flag without the proven code is not proof.
		expect(
			studioAudioShareProofVerdict({audioShareWanted: true, audioShareProofShareable: true}),
		).toBe('unknown');
		expect(formatStudioAudioShareProof(null)).toContain('不明');
		expect(studioAudioShareProofDebugSection(null).proofVerdict).toBe('unknown');
	});
	it('proven needs a measured in-deadline age; tuple mismatch blocks', () => {
		const base = {audioShareWanted: true, audioShareProofShareable: true, audioShareProofCode: 'proven', suppressionAgeMs: 100, suppressionStale: false};
		// Unmeasured / over-deadline / negative age is expired
		// evidence, never 証明済み.
		for (const age of [null, undefined, -1, 1001]) {
			expect(studioAudioShareProofVerdict({...base, audioShareProofAgeMs: age})).toBe('stale');
			expect(studioAudioShareProofDebugSection({...base, audioShareProofAgeMs: age}).proofVerdict).not.toBe('proven');
		}
		expect(studioAudioShareProofVerdict({...base, audioShareProofAgeMs: 1000})).toBe('proven');
		// Shareable flag disagreeing with a named blocked code
		// (partial/merged tuple) still blocks and warns.
		const mismatch = {audioShareWanted: true, audioShareProofShareable: true, audioShareProofCode: 'playback-explicit', audioShareProofAgeMs: 10};
		expect(studioAudioShareProofVerdict(mismatch)).toBe('blocked');
		expect(studioAudioShareProofWarning(mismatch)).toContain('音声共有停止');
		expect(
			studioAudioShareProofVerdict({audioShareWanted: true, audioShareProofShareable: false, audioShareProofCode: 'proven', audioShareProofAgeMs: 10}),
		).toBe('blocked');
	});

});

describe('diagnostics freshness and read-hop failures', () => {
	const voice = {mode: 'master' as const, reason: 'master-proven', senderProofAtMs: 99_000, publishedAtMs: 95_000};
	const share = {
		mode: 'proven' as const,
		reason: 'share-sender-proven',
		senderLocalEgressBytesSent: 10,
		senderLocalEgressPacketsSent: 2,
		proofAtMs: 98_500,
		pcmFrames: 10,
		publishedAtMs: 90_000,
	};

	it('a stale snapshot never reads as current proof, however fresh its frozen age', () => {
		const staleProven = {
			audioShareWanted: true,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofAgeMs: 80,
			audioShareProofEvaluations: 120,
			suppressionAgeMs: 60_000,
			suppressionStale: true,
		};
		expect(studioAudioShareProofVerdict(staleProven)).toBe('stale');
		expect(studioAudioShareProofDebugSection(staleProven).proofVerdict).toBe('stale');
		const text = formatStudioAudioShareProof(staleProven);
		expect(text).toContain('分離証明 不明（報告が古い）');
		expect(text).toContain('報告鮮度60000ms（古い）');
		expect(text).not.toContain('証明済み');
		expect(studioAudioShareProofWarning(staleProven)).toContain('分離証明未証明: 報告が古い');
		// A stale blocked verdict is likewise not the current stop.
		const staleBlocked = {...staleProven, audioShareProofShareable: false, audioShareProofCode: 'x'};
		expect(studioAudioShareProofVerdict(staleBlocked)).toBe('stale');
		expect(studioAudioShareProofWarning(staleBlocked)).not.toContain('音声共有停止');
		// Fresh report keeps the proven verdict and shows report age.
		const fresh = {...staleProven, suppressionAgeMs: 120, suppressionStale: false};
		expect(studioAudioShareProofVerdict(fresh)).toBe('proven');
		expect(formatStudioAudioShareProof(fresh)).toContain('報告鮮度120ms');
		expect(studioAudioShareProofWarning(fresh)).toBeNull();
		// Absent report age is unknown, not fresh.
		expect(formatStudioAudioShareProof({audioShareProofCode: 'proven', audioShareProofShareable: true})).toContain('報告鮮度不明');
	});

	it('partial counters read 不明, never undefined, なし or a fabricated 0', () => {
		const text = formatStudioBridgeDiagnostics(voice, share, {
			// Legacy/partial shapes reaching the formatter at runtime.
			reconcileCounters: {requested: 1} as never,
			activationCounters: {attempts: 2} as never,
			shareActivationCounters: {attempts: 3, probeFailures: Number.NaN} as never,
			gateOpenProofCounters: {proofs: 1} as never,
			publishCounters: {masterPublishes: 1, publishTimeouts: -1} as never,
			shareProof: {audioShareProofAgeMs: -5},
			nowMs: 100_000,
		});
		expect(text).not.toContain('undefined');
		expect(text).not.toContain('NaN');
		expect(text).toContain('滞留 実行中不明/保留不明');
		expect(text).toContain('直近不明・最大不明・孤児不明');
		expect(text).toContain('Master probe 試行2=証明不明');
		expect(text).toContain('共有 probe 試行3');
		expect(text).toContain('reject不明');
		expect(text).toContain('publish Master1/共有不明');
		expect(text).toContain('期限満了 publish不明');
		expect(text).toContain('gate開放証明 成功1・無言生存不明');
		expect(text).toContain('鮮度未測定');
	});

	it('fresh publish/share counters win; a dead handle does not resurrect frozen counters', () => {
		const frozenPublish = {
			masterPublishes: 9, masterUnpublishes: 0, sharePublishes: 9, shareUnpublishes: 0,
			gateRefusals: 0, publishFailures: 0, publishTimeouts: 0, unpublishTimeouts: 0,
			activeTimeouts: 0, flipCoalesced: 0, lastPublishFailureReason: null,
			activeCoalesced: 0, lastGateReason: null,
		};
		const dead = formatStudioBridgeDiagnostics(
			{...voice, publishCounters: frozenPublish},
			{...share, publishCounters: frozenPublish},
			{publishCounters: null, shareProof: null, nowMs: 100_000},
		);
		expect(dead).toContain('publish 不明（ブリッジ未起動）');
		expect(dead).not.toContain('publish Master9');
		const live = formatStudioBridgeDiagnostics(voice, share, {
			shareActivationCounters: {
				attempts: 4, proofs: 1, failures: 3, aborts: 0, lastProofAtMs: null,
				probeTimeouts: 0, probeFailures: 2, lastProbeFailureReason: 'share-boom',
			},
			shareProof: null,
			nowMs: 100_000,
		});
		expect(live).toContain('共有 probe 試行4');
		expect(live).toContain('share-boom');
	});

	it('snapshot ages and future timestamps are named, not fresh-looking', () => {
		const text = formatStudioBridgeDiagnostics(
			{...voice, senderProofAtMs: 101_000},
			share,
			{shareProof: null, nowMs: 100_000},
		);
		expect(text).toContain('sender証明 不明（時刻ずれ）');
		expect(text).toContain('状態5000ms前更新');
		expect(text).toContain('状態10000ms前更新');
		const unpublished = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected', publishedAtMs: null},
			{...share, publishedAtMs: null},
			{shareProof: null, nowMs: 100_000},
		);
		expect(unpublished).toContain('状態更新時刻不明');
	});

	it('read-hop states stay distinct and last-known values are labelled', () => {
		const base = {lastReadAtMs: 98_000, attempts: 5, failures: 1, timeouts: 2, discardedLate: 1};
		const timeout = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: {audioShareWanted: true, audioShareProofShareable: true, audioShareProofCode: 'proven', audioShareProofAgeMs: 50, suppressionAgeMs: 100, suppressionStale: false},
			shareProofRead: {...base, status: 'timeout', lastError: 'engine-status-timeout'},
			nowMs: 100_000,
		});
		expect(timeout).toContain('（最終取得値・現在値ではない）');
		expect(timeout).toContain('診断取得 期限満了（engine-status-timeout）・最終取得2000ms前・試行5・失敗1・期限満了2・遅延破棄1');
		const pending = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: undefined,
			shareProofRead: {...base, status: 'pending', lastReadAtMs: null, attempts: 0, failures: 0, timeouts: 0, discardedLate: 0},
			nowMs: 100_000,
		});
		expect(pending).toContain('分離証明 不明（未取得）');
		expect(pending).toContain('診断取得 未取得・最終取得なし');
		const absent = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: undefined,
			shareProofRead: {...base, status: 'absent-bridge', lastReadAtMs: null},
			nowMs: 100_000,
		});
		expect(absent).toContain('分離証明 不明（ブリッジ不在）');
		const failed = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: null,
			shareProofRead: {...base, status: 'failed', lastError: 'ipc exploded'},
			nowMs: 100_000,
		});
		expect(failed).toContain('分離証明 不明（取得失敗: ipc exploded）');
		expect(failed).toContain('診断取得 取得失敗（ipc exploded）');
	});
});

describe('formatStudioSuppression', () => {
	it('shows verdict, routes, peaks, generation and counters', () => {
		const text = formatStudioSuppression({
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionAgeMs: 120,
			suppressionStale: false,
			suppressedSourceIds: ['input-1'],
			suppressedRoutes: 1,
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -9.5,
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			suppressionStaleReportsDiscarded: 5,
		});
		expect(text).toContain('画面共有抑止 signal-proven');
		expect(text).toContain('経路1');
		expect(text).toContain('直近無音（測定）/エピソード-9.5dB');
		expect(text).toContain('世代3・報告17');
		expect(text).toContain('古い報告破棄5回');
	});

	it('absent peak/counters read 不明, never silence or 0', () => {
		const text = formatStudioSuppression({suppressionVerdict: 'unproven'});
		expect(text).toContain('直近不明/エピソード不明');
		expect(text).toContain('経路不明');
		expect(formatStudioSuppression(null)).toContain('不明');
		expect(
			formatStudioSuppression({suppressionVerdict: 'structural', suppressionStale: true}),
		).toContain('報告が古い');
	});
});

describe('chip/report expiry by effective age', () => {
	const freshProven = {
		audioShareWanted: true,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofAgeMs: 80,
		audioShareProofGeneration: 3,
		audioShareProofStaleEvents: 2,
		suppressionAgeMs: 200,
		suppressionStale: false,
	};

	it('a frozen snapshot expires by held age even with a fresh-looking flag', () => {
		// Hung poll: flag/ages frozen at receipt, renderer-held
		// age carries the proof past its own 1000 ms deadline
		// first (80 + held), long before the 2500 ms report
		// window: the frozen inner age alone read 証明済み for
		// up to a full report window after the proof expired.
		expect(studioAudioShareProofVerdict(freshProven, 920)).toBe('proven');
		expect(studioAudioShareProofVerdict(freshProven, 921)).toBe('stale');
		expect(studioAudioShareProofVerdict(freshProven, 2300)).toBe('stale');
		expect(studioAudioShareProofDebugSection(freshProven, 5000).proofVerdict).toBe('stale');
		expect(studioAudioShareProofWarning(freshProven, 5000)).toContain('proof-report-stale');
		expect(formatStudioAudioShareProof(freshProven, 5000)).toContain('報告鮮度5200ms（古い）');
		expect(formatStudioAudioShareProof(freshProven, 5000)).toContain('鮮度5080ms');
		expect(formatStudioAudioShareProof(freshProven, 5000)).toContain('失効2回');
	});

	it('report age past the window expires even when the stale flag is false/absent', () => {
		expect(studioSuppressionReportExpired({...freshProven, suppressionAgeMs: 2501})).toBe(true);
		expect(studioAudioShareProofVerdict({...freshProven, suppressionAgeMs: 2501, suppressionStale: undefined})).toBe('stale');
		expect(studioSuppressionReportExpired({...freshProven, suppressionAgeMs: 2500})).toBe(false);
	});

	it('proven without a measured report age is stale, never fresh', () => {
		const {suppressionAgeMs: _age, suppressionStale: _stale, ...noAge} = freshProven;
		expect(studioAudioShareProofVerdict(noAge)).toBe('stale');
		expect(formatStudioAudioShareProof(noAge)).toContain('報告鮮度不明');
		expect(formatStudioAudioShareProof(noAge)).not.toContain('証明済み');
	});

	it('held age alone expires an unmeasured-age report', () => {
		// No inner report age: the old expiry check read null
		// as "not expired", so a hung poll froze 抑止中 forever.
		const unmeasured = {suppressionVerdict: 'signal-proven' as const, suppressedSourceIds: ['input-1']};
		expect(studioSuppressionReportExpired(unmeasured, 2500)).toBe(false);
		expect(studioSuppressionReportExpired(unmeasured, 2501)).toBe(true);
		expect(studioSuppressionReportExpired(unmeasured, Number.POSITIVE_INFINITY)).toBe(true);
		expect(studioSuppressionReportExpired(unmeasured, -1)).toBe(true);
		expect(formatStudioSuppression(unmeasured, 3000)).toContain('unproven（古い報告・最終判定 signal-proven）');
	});

	it('proven/structural with unmeasured report age downgrades even when just received', () => {
		const text = formatStudioSuppression({suppressionVerdict: 'structural', suppressedSourceIds: []});
		expect(text).toContain('unproven（鮮度未測定・最終判定 structural）');
		expect(text).toContain('報告鮮度不明');
	});

	it('wanted with no report keeps a named unknown verdict and warning', () => {
		expect(studioAudioShareProofDebugSection(null).proofVerdict).toBe('unknown');
		expect(studioAudioShareProofWarning(null, 0)).toBeNull();
		expect(studioAudioShareProofWarning(null)).toBeNull();
	});

	it('expired suppression downgrades signal-proven to unproven with last verdict as evidence', () => {
		const text = formatStudioSuppression(
			{
				suppressionVerdict: 'signal-proven',
				suppressionAgeMs: 100,
				suppressionStale: false,
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
			},
			3000,
		);
		expect(text).toContain('画面共有抑止 unproven（古い報告・最終判定 signal-proven）');
		expect(text).toContain('報告鮮度3100ms');
		expect(text).toContain('現在値ではない');
	});

	it('an ok diagnostics read expires by age and downgrades the proof line', () => {
		const read = {
			status: 'ok' as const,
			lastReadAtMs: 90_000,
			attempts: 9,
			failures: 1,
			timeouts: 2,
			discardedLate: 1,
			absentChecks: 3,
			staleReads: 1,
		};
		expect(studioBridgeDiagnosticsReadExpired(read, 92_500)).toBe(false);
		expect(studioBridgeDiagnosticsReadExpired(read, 92_501)).toBe(true);
		const text = formatStudioBridgeDiagnostics(
			{mode: 'master', reason: 'master-proven', senderProofAtMs: 99_000, publishedAtMs: 99_000},
			{mode: 'proven', reason: 'share-sender-proven', senderLocalEgressBytesSent: 1, senderLocalEgressPacketsSent: 1, proofAtMs: 99_000, pcmFrames: 1, publishedAtMs: 99_000},
			{shareProof: freshProven, shareProofRead: read, nowMs: 100_000},
		);
		expect(text).toContain('分離証明 不明（報告が古い）');
		expect(text).not.toContain('分離証明 証明済み');
		expect(text).toContain('最終取得値・現在値ではない');
		expect(text).toContain('diagnostics-read-stale');
		expect(text).toContain('ブリッジ不在確認3・古い取得1');
	});

	it('read ok but nothing reported is 報告なし, distinct from 未取得', () => {
		const text = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected'},
			{mode: 'inactive', reason: 'not-wanted', senderLocalEgressBytesSent: null, senderLocalEgressPacketsSent: null, proofAtMs: null, pcmFrames: 0},
			{
				shareProof: null,
				shareProofRead: {status: 'ok', lastReadAtMs: 99_500, attempts: 2, failures: 0, timeouts: 0, discardedLate: 0},
				nowMs: 100_000,
			},
		);
		expect(text).toContain('分離証明 不明（報告なし）');
		expect(text).toContain('画面共有抑止 不明（報告なし）');
	});
});

describe('not-evaluated deadline', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofShareable: false,
		audioShareProofCode: 'not-evaluated',
		audioShareProofAgeMs: null,
		audioShareProofGeneration: 4,
		engineGeneration: 2,
		suppressionAgeMs: 100,
		suppressionStale: false,
	};

	it('wanted-but-unevaluated expires by name after the deadline, counted once', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const start = tracker.observe(wanted, 10_000);
		expect(start.ageMs).toBe(0);
		expect(start.expired).toBe(false);
		expect(start.episodes).toBe(1);
		expect(studioAudioShareProofVerdict(wanted, 0, start.ageMs)).toBe('not-evaluated');
		expect(studioAudioShareProofWarning(wanted, 0, start)).toBeNull();
		expect(studioAudioShareProofDebugSection(wanted, 0, tracker.observe(wanted, 11_200)).notEvaluatedAgeMs).toBe(1200);
		// Two surfaces observing past the deadline count one expiry.
		const expired = tracker.observe(wanted, 12_501);
		const expiredAgain = tracker.observe(wanted, 13_000);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		expect(expiredAgain.expiries).toBe(1);
		expect(studioAudioShareProofVerdict(wanted, 0, expired.ageMs)).toBe('not-evaluated-expired');
		expect(studioAudioShareProofDebugSection(wanted, 0, expired).proofVerdict).toBe('not-evaluated-expired');
		const warning = studioAudioShareProofWarning(wanted, 0, expired);
		expect(warning).toContain('proof-not-evaluated-timeout');
		expect(warning).not.toContain('未評価満了1回');
		expect(studioAudioShareProofDebugSection(wanted, 0, expired).notEvaluatedExpiries).toBe(1);
		expect(warning).not.toContain('証明済み');
		// Recovery keeps the expiry counter evidence readable.
		const recovered = tracker.observe(
			{...wanted, audioShareProofShareable: true, audioShareProofCode: 'proven', audioShareProofAgeMs: 50},
			14_000,
		);
		expect(recovered.ageMs).toBeNull();
		expect(recovered.expiries).toBe(1);
	});

	it('idle not-evaluated never expires; generation change restarts the episode', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const idle = {...wanted, audioShareWanted: false};
		expect(tracker.observe(idle, 0).ageMs).toBeNull();
		expect(tracker.observe(idle, 60_000).expired).toBe(false);
		tracker.observe(wanted, 100_000);
		// Identity/generation change: a new evaluation is owed,
		// with its own deadline — not the old episode's expiry.
		const next = tracker.observe({...wanted, audioShareProofGeneration: 5}, 103_000);
		expect(next.ageMs).toBe(0);
		expect(next.episodes).toBe(2);
		expect(next.expired).toBe(false);
		// Unknown/missing reports while wanted do not reset the clock.
		tracker.observe(null, 104_000);
		const kept = tracker.observe({...wanted, audioShareProofGeneration: 5}, 105_501);
		expect(kept.ageMs).toBe(2501);
		expect(kept.expired).toBe(true);
		// Unwanted ends the episode.
		expect(tracker.observe(idle, 106_000).ageMs).toBeNull();
	});

	it('clock skew is expired, unobserved age reads 継続不明, shareable contradiction blocks', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 50_000);
		const skewed = tracker.observe(wanted, 49_000);
		expect(skewed.expired).toBe(true);
		expect(formatStudioAudioShareProof(wanted, 0, skewed)).toContain('未評価継続不明（時刻ずれ）');
		// No tracker observation: distinct from unknown/proven.
		const unobserved = formatStudioAudioShareProof(wanted);
		expect(unobserved).toContain('分離証明 未評価');
		expect(unobserved).toContain('未評価継続不明・未評価期限2500ms');
		expect(unobserved).not.toContain('証明済み');
		// Shareable=true with no evaluation is a contradiction,
		// never a benign pending state.
		expect(
			studioAudioShareProofVerdict({...wanted, audioShareProofShareable: true}),
		).toBe('blocked');
		// Non-string code is unknown, not a named block.
		expect(
			studioAudioShareProofVerdict({audioShareWanted: true, audioShareProofCode: 42 as never}),
		).toBe('unknown');
	});
});

describe('not-evaluated deadline reach (surface/unknown/generation churn)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofShareable: false,
		audioShareProofCode: 'not-evaluated',
		audioShareProofAgeMs: null,
		audioShareProofGeneration: 4,
		engineGeneration: 2,
		suppressionAgeMs: 100,
		suppressionStale: false,
	};

	it('unknown wanted from another surface does not reset the clock', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000);
		// Diagnostics surface with a failed read (proof null, no
		// local fallback) and a partial tuple without wanted:
		// neither may clear the episode the mixer started.
		tracker.observe(null, 11_000);
		tracker.observe({audioShareProofCode: 'not-evaluated'}, 11_500);
		tracker.observe(undefined, 12_000);
		const expired = tracker.observe(wanted, 12_501);
		expect(expired.ageMs).toBe(2501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		// Explicitly unwanted still ends the episode.
		expect(tracker.observe({...wanted, audioShareWanted: false}, 13_000).ageMs).toBeNull();
	});

	it('alternating absent generations and generation churn cannot postpone expiry', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 0);
		// Generation fields flicker absent: no restart.
		tracker.observe({...wanted, engineGeneration: undefined, audioShareProofGeneration: undefined}, 1000);
		expect(tracker.observe(wanted, 2000).ageMs).toBe(2000);
		// Known generation change restarts the episode clock…
		const next = tracker.observe({...wanted, audioShareProofGeneration: 5}, 2400);
		expect(next.ageMs).toBe(0);
		expect(next.expired).toBe(false);
		// …but the continuous-stretch cap (2x deadline from 0)
		// expires it at 5000, not 2400+2500.
		tracker.observe({...wanted, audioShareProofGeneration: 6}, 4800);
		const capped = tracker.observe({...wanted, audioShareProofGeneration: 6}, 5001);
		expect(capped.expired).toBe(true);
		expect(capped.expiries).toBe(1);
		expect(
			studioAudioShareProofVerdict({...wanted, audioShareProofGeneration: 6}, 0, capped.ageMs, capped.expired),
		).toBe('not-evaluated-expired');
	});

	it('main-owned age anchors a late-opening surface already expired', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// No surface observed while main measured 9 s of
		// wanted-but-unevaluated: first observation is expired
		// with main counters, not fresh pending.
		const late = tracker.observe(
			{...wanted, audioShareNotEvaluatedAgeMs: 9000, audioShareNotEvaluatedEpisodes: 3, audioShareNotEvaluatedExpiries: 1},
			100_000,
		);
		expect(late.ageMs).toBe(9000);
		expect(late.expired).toBe(true);
		expect(late.episodes).toBe(3);
		expect(late.expiries).toBe(1);
		const warning = studioAudioShareProofWarning(
			{...wanted, audioShareNotEvaluatedAgeMs: 9000},
			0,
			late,
		);
		expect(warning).toContain('proof-not-evaluated-timeout');
		expect(warning).not.toContain('未評価満了1回');
	});

	it('expired pending reaches warning/diagnostics even when the proof snapshot is missing', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 0);
		const expired = tracker.observe(wanted, 3000);
		expect(studioAudioShareProofDebugSection(null, 0, expired).notEvaluatedExpired).toBe(true);
		const warning = studioAudioShareProofWarning(null, 0, expired);
		expect(warning).toContain('proof-not-evaluated-timeout');
		expect(warning).toContain('proof-report-missing');
		expect(warning).not.toContain('未評価満了1回');
		const text = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected'},
			{mode: 'inactive', reason: 'not-wanted', senderLocalEgressBytesSent: null, senderLocalEgressPacketsSent: null, proofAtMs: null, pcmFrames: 0},
			{shareProof: null, notEvaluatedPending: expired, nowMs: 3000},
		);
		expect(text).toContain('未評価満了1回');
		expect(text).toContain('未評価エピソード1回');
	});
});

describe('not-evaluated deadline reach (explicit idle / contradiction / counter baseline)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
	};

	it('explicit wanted=false wins over the enabled fallback and never warns idle', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000);
		const idle = tracker.observe({...wanted, audioShareWanted: false}, 11_000);
		expect(idle.ageMs).toBeNull();
		expect(idle.expired).toBe(false);
		expect(tracker.observe({...wanted, audioShareWanted: false}, 60_000).expiries).toBe(0);
		expect(
			studioAudioShareProofWarning({...wanted, audioShareWanted: false}, 0, idle),
		).toBeNull();
	});

	it('shareable beside not-evaluated ends the episode instead of expiring under blocked', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000);
		const blocked = tracker.observe({...wanted, audioShareProofShareable: true}, 11_000);
		expect(blocked.ageMs).toBeNull();
		const again = tracker.observe(wanted, 20_000);
		expect(again.ageMs).toBe(0);
		expect(again.expired).toBe(false);
		expect(again.expiries).toBe(0);
	});

	it('a past main expiry count does not suppress counting the next expiry', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Episode begins with main already at 1 expiry (past).
		tracker.observe({...wanted, audioShareNotEvaluatedExpiries: 1}, 10_000);
		const expired = tracker.observe({...wanted, audioShareNotEvaluatedExpiries: 1}, 12_600);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(2);
	});
});

describe('not-evaluated deadline reach (stale surface snapshots)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
	};

	it('a stale or out-of-order snapshot cannot end or resurrect the episode', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Mixer surface applies a fresh snapshot at t=10000.
		tracker.observe(wanted, 10_000, 10_000);
		// Diagnostics holds an older wanted=false snapshot:
		// it must not end the episode the mixer is measuring.
		const kept = tracker.observe(
			{...wanted, audioShareWanted: false},
			11_000,
			9_000,
		);
		expect(kept.ageMs).toBe(1000);
		expect(kept.episodes).toBe(1);
		// A snapshot held past the freshness window is stale
		// evidence even with no newer one applied.
		const stillKept = tracker.observe(
			{...wanted, audioShareWanted: false},
			13_000,
			10_000,
		);
		expect(stillKept.expired).toBe(true);
		expect(stillKept.expiries).toBe(1);
		// Fresh evaluated verdict ends it…
		expect(
			tracker.observe(
				{...wanted, audioShareProofCode: 'proven', audioShareProofShareable: true},
				14_000,
				14_000,
			).ageMs,
		).toBeNull();
		// …and the other surface's frozen not-evaluated
		// snapshot cannot resurrect a dead episode.
		const notResurrected = tracker.observe(wanted, 14_500, 10_000);
		expect(notResurrected.ageMs).toBeNull();
		expect(notResurrected.episodes).toBe(1);
	});

	it('main expiry counter increase expires before the local deadline', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Late open after generation churn: local age is small,
		// but main's continuous cap already expired the
		// episode and its counter rises during observation.
		tracker.observe(
			{...wanted, audioShareNotEvaluatedAgeMs: 100, audioShareNotEvaluatedExpiries: 0},
			10_000,
		);
		const expired = tracker.observe(
			{...wanted, audioShareNotEvaluatedAgeMs: 600, audioShareNotEvaluatedExpiries: 1},
			10_500,
		);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		expect(
			studioAudioShareProofWarning(wanted, 0, expired),
		).toContain('proof-not-evaluated-timeout');
	});

	it('a non-finite clock never anchors an episode that cannot expire', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const unanchored = tracker.observe(wanted, Number.NaN);
		expect(unanchored.ageMs).toBeNull();
		expect(unanchored.episodes).toBe(0);
		const started = tracker.observe(wanted, 10_000);
		expect(started.ageMs).toBe(0);
		expect(tracker.observe(wanted, 12_501).expired).toBe(true);
	});
});

describe('audit round: unknown pending / ordering / suppression evidence', () => {
	const wantedUnknown = {
		audioShareWanted: true,
		audioShareProofShareable: false,
		suppressionAgeMs: 100,
		suppressionStale: false,
	};

	it('wanted with missing/unknown verdict starts the deadline and warns by name', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const start = tracker.observe(wantedUnknown, 10_000, 10_000);
		expect(start.ageMs).toBe(0);
		expect(start.episodes).toBe(1);
		expect(studioAudioShareProofWarning(wantedUnknown, 0, start)).toContain(
			'proof-report-incomplete',
		);
		const expired = tracker.observe(wantedUnknown, 12_501, 12_501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		expect(studioAudioShareProofVerdict(wantedUnknown, 0, expired.ageMs, true)).toBe(
			'not-evaluated-expired',
		);
		// Unknown placeholder codes are the same pending state.
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		const placeholder = {...wantedUnknown, audioShareProofCode: 'suppression-report-incomplete'};
		expect(tracker2.observe(placeholder, 20_000, 20_000).episodes).toBe(1);
		expect(tracker2.observe(placeholder, 22_501, 22_501).expired).toBe(true);
	});

	it('equal-time and unordered snapshots cannot end or restart the episode', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const wanted = {...wantedUnknown, audioShareProofCode: 'not-evaluated', audioShareProofAgeMs: null};
		tracker.observe(wanted, 10_000, 10_000);
		// Same receipt millisecond, contradictory idle copy:
		// ordering is unknowable, the episode survives.
		const equal = tracker.observe({...wanted, audioShareWanted: false}, 10_500, 10_000);
		expect(equal.ageMs).toBe(500);
		// No receipt time after ordered snapshots applied.
		const unordered = tracker.observe({...wanted, audioShareWanted: false}, 11_000);
		expect(unordered.ageMs).toBe(1_000);
		// A genuinely newer idle snapshot ends it.
		const ended = tracker.observe({...wanted, audioShareWanted: false}, 11_500, 11_500);
		expect(ended.ageMs).toBeNull();
	});

	it('explicitly contradictory proven/suppression tuples never read proven', () => {
		const provenBase = {
			audioShareWanted: true,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 5,
			audioShareProofAgeMs: 10,
			suppressionAgeMs: 10,
			suppressionStale: false,
		};
		expect(studioAudioShareProofVerdict(provenBase)).toBe('proven');
		expect(studioAudioShareProofVerdict({...provenBase, audioShareWanted: false})).toBe('blocked');
		expect(studioAudioShareProofVerdict({...provenBase, audioShareProofEvaluations: 0})).toBe('blocked');
		expect(studioAudioShareProofVerdict({...provenBase, audioShareProofReason: '停止'})).toBe('blocked');
		// Not-evaluated carrying a measured age is a contradiction.
		expect(
			studioAudioShareProofVerdict({
				...wantedUnknown,
				audioShareProofCode: 'not-evaluated',
				audioShareProofAgeMs: 10,
			}),
		).toBe('blocked');
		// Suppression word contradicting its evidence.
		const fresh = {suppressionAgeMs: 10, suppressionStale: false};
		expect(
			formatStudioSuppression({
				...fresh,
				suppressionVerdict: 'signal-proven',
				suppressedSourceIds: [],
				suppressedRoutes: 0,
				suppressedEpisodePeakDb: -120,
				screenShareDirect: false,
				audioShareDirectLive: false,
				audioShareSuppressed: false,
			}),
		).toContain('unproven（証拠矛盾・最終判定 signal-proven）');
		expect(
			formatStudioSuppression({
				...fresh,
				suppressionVerdict: 'none',
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
			}),
		).toContain('unproven（証拠矛盾・最終判定 none）');
		expect(
			formatStudioSuppression({
				...fresh,
				suppressionVerdict: 'structural',
				suppressedSourceIds: [],
				audioShareSuppressed: false,
				screenShareDirect: false,
				audioShareDirectLive: false,
			}),
		).toContain('unproven（証拠矛盾・最終判定 structural）');
		// Consistent fresh tuples still read as themselves.
		expect(
			formatStudioSuppression({
				...fresh,
				suppressionVerdict: 'signal-proven',
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
				suppressedEpisodePeakDb: -9,
				screenShareDirect: true,
			}),
		).toContain('画面共有抑止 signal-proven');
	});
});

describe('not-evaluated deadline reach (idle churn / held snapshot / placeholder)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		audioShareProofAgeMs: null,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
	};

	it('local fallback does not restart an episode explicit idle just ended', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000, 10_000);
		const idle = tracker.observe({...wanted, audioShareWanted: false}, 11_000, 11_000);
		expect(idle.ageMs).toBeNull();
		expect(idle.episodes).toBe(1);
		// Mixer surface with no snapshot of its own observes
		// only the enabled fallback, repeatedly: no restart,
		// no episode inflation, no deadline reset churn.
		for (const nowMs of [11_100, 12_000, 13_400]) {
			const kept = tracker.observe(null, nowMs);
			expect(kept.ageMs).toBeNull();
			expect(kept.episodes).toBe(1);
			expect(kept.expiries).toBe(0);
		}
		// Measured idle latches: unknown/no-report alone never
		// restarts or expires the idle share, however long
		// reports cease. Only measured wanted starts fresh.
		const keptIdle = tracker.observe(null, 13_501);
		expect(keptIdle.ageMs).toBeNull();
		expect(keptIdle.episodes).toBe(1);
		expect(tracker.observe(null, 60_000).expired).toBe(false);
		const restarted = tracker.observe(wanted, 61_000, 61_000);
		expect(restarted.ageMs).toBe(0);
		expect(restarted.wantedState).toBe('wanted');
		expect(restarted.episodes).toBe(2);
	});

	it('first observation of a held stale snapshot expires with counters', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Surface opens after the poll already hung: the only
		// snapshot was received 9 s ago saying wanted +
		// not-evaluated. Rejecting it left no episode and no
		// expiry counter, only a stale word.
		const held = tracker.observe(wanted, 19_000, 10_000);
		expect(held.ageMs).toBe(9_000);
		expect(held.expired).toBe(true);
		expect(held.episodes).toBe(1);
		expect(held.expiries).toBe(1);
		// A stale idle word still starts nothing.
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		const staleIdle = tracker2.observe(
			{...wanted, audioShareWanted: false},
			19_000,
			10_000,
		);
		expect(staleIdle.ageMs).toBeNull();
		expect(staleIdle.episodes).toBe(0);
	});

	it('unknown placeholder keeps its named stop and expiry counters, partial shareable keeps the clock', () => {
		const placeholder = {...wanted, audioShareProofCode: 'suppression-report-incomplete'};
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const start = tracker.observe(placeholder, 10_000, 10_000);
		// The placeholder is already a named stop; the
		// pending deadline additionally bounds it and its
		// expiry counters reach the warning text.
		expect(studioAudioShareProofVerdict(placeholder, 0, start.ageMs, start.expired)).toBe(
			'blocked',
		);
		const expired = tracker.observe(placeholder, 12_501, 12_501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		const warning = studioAudioShareProofWarning(placeholder, 0, expired);
		expect(warning).toContain('音声共有停止: suppression-report-incomplete');
		expect(warning).not.toContain('未評価満了1回');
		// Partial tuple (no code) beside shareable=true is
		// unknown evidence: it neither ends nor resets a
		// live episode.
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		tracker2.observe(wanted, 20_000);
		const kept = tracker2.observe(
			{audioShareWanted: true, audioShareProofShareable: true, suppressionAgeMs: 0},
			21_000,
		);
		expect(kept.ageMs).toBe(1_000);
		expect(tracker2.observe(wanted, 22_501).expired).toBe(true);
		// Not-evaluated carrying a measured age is the blocked
		// contradiction: episode ends instead of expiring
		// underneath the blocked warning.
		const tracker3 = createStudioAudioShareNotEvaluatedTracker();
		tracker3.observe(wanted, 30_000);
		const blocked = tracker3.observe({...wanted, audioShareProofAgeMs: 10}, 31_000);
		expect(blocked.ageMs).toBeNull();
		expect(blocked.expiries).toBe(0);
	});
});

describe('not-evaluated deadline reach (evaluated idle / baseline / inner stale)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		audioShareProofAgeMs: null,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
		suppressionStale: false,
	};

	it('evaluated idle wins over the fallback; partial tuples cannot restart it', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000, 10_000);
		// Idle arrives as an evaluated verdict (proven code,
		// wanted=false), not as not-evaluated idle.
		const idle = tracker.observe(
			{...wanted, audioShareWanted: false, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10},
			11_000,
			11_000,
		);
		expect(idle.ageMs).toBeNull();
		// The mixer fallback alone, and a partial tuple with
		// no wanted field beside the fallback, must not
		// restart the episode explicit idle just ended.
		expect(tracker.observe(null, 11_100).ageMs).toBeNull();
		const partial = tracker.observe(
			{audioShareProofCode: 'not-evaluated', audioShareProofShareable: false, suppressionAgeMs: 0},
			11_200,
			11_200,
		);
		expect(partial.ageMs).toBeNull();
		expect(partial.episodes).toBe(1);
	});

	it('main expiry counter first appearing after expiry is not counted twice', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Main age anchors the episode; its expiry counter is
		// absent at first observation.
		tracker.observe({...wanted, audioShareNotEvaluatedAgeMs: 2_000}, 10_000);
		// Main counted this expiry (counter appears at 1) as
		// the age crossed the deadline: local counting on top
		// would report 2 expiries for one episode.
		const expired = tracker.observe(
			{...wanted, audioShareNotEvaluatedAgeMs: 2_600, audioShareNotEvaluatedExpiries: 1},
			10_600,
		);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
	});

	it('main counters reach the tracker on the recovery report', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000);
		// Main counted the expiry while this surface was not
		// observing; the recovery report carries the counter.
		const recovered = tracker.observe(
			{
				...wanted,
				audioShareProofCode: 'proven',
				audioShareProofShareable: true,
				audioShareProofAgeMs: 10,
				audioShareNotEvaluatedEpisodes: 1,
				audioShareNotEvaluatedExpiries: 1,
			},
			11_000,
		);
		expect(recovered.ageMs).toBeNull();
		expect(recovered.episodes).toBe(1);
		expect(recovered.expiries).toBe(1);
	});

	it('an inner-stale report cannot end the episode; stale pending anchors by report age', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000, 10_000);
		// Fresh receipt, but the report inside is stale: its
		// evaluated/idle word is old evidence and must not
		// end (and thereby reset) the running episode.
		const kept = tracker.observe(
			{...wanted, audioShareWanted: false, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10, suppressionAgeMs: 9_000, suppressionStale: true},
			11_000,
			11_000,
		);
		expect(kept.ageMs).toBe(1_000);
		expect(tracker.observe(wanted, 12_501, 12_501).expired).toBe(true);
		// First observation is inner-stale pending with no
		// main age: anchor at emission (now - report age),
		// already expired with counters, not fresh pending.
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		const held = tracker2.observe(
			{...wanted, suppressionAgeMs: 9_000, suppressionStale: true},
			19_000,
			19_000,
		);
		expect(held.ageMs).toBe(9_000);
		expect(held.expired).toBe(true);
		expect(held.expiries).toBe(1);
	});
});

describe('diagnostics read / mixer poll ownership wiring', () => {
	it('deadline counters survive unmount and poll ownership is not per-effect', async () => {
		const {readFileSync} = await import('node:fs');
		const diagnostics = readFileSync(
			new URL('../../ui/action_menu/items/AudioDebugMenuSection.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		// Internal debug lives in the 音声デバッグ popup only:
		// read counters persist across popup close, a hung read
		// left by an unmount still counts its named timeout, and
		// the copy button copies exactly the shown text.
		expect(diagnostics).toContain('persistedDiagnosticReads');
		expect(diagnostics).toContain('timeouts: prev.timeouts + 1');
		expect(diagnostics).toContain('writeClipboardText(shownText)');
		expect(diagnostics).toContain('ModalCommands.pushAfterBottomSheetClose');
		const panel = readFileSync(
			new URL('../components/mixer/StudioMixerPanel.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		// Poll in-flight/generation live in the counters ref
		// (component lifetime), not in the visibility effect
		// whose hide/show spawned concurrent polls.
		expect(panel).toContain('pollInFlight: false');
		expect(panel).not.toContain('let pollInFlight = false');
		expect(panel).not.toContain('let pollGeneration = 0');
		// Poll ownership survives panel unmount/remount too:
		// counters, snapshot and the in-flight token live in
		// the module owner, written through without a React
		// updater an unmounted panel would never run.
		expect(panel).toContain('const mixerStatusPollOwner = {');
		expect(panel).toContain('mixerStatusPollOwner.poll = update(mixerStatusPollOwner.poll)');
		expect(panel).toContain('useRef(mixerStatusPollOwner.counters)');
	});
});

describe('not-evaluated deadline reach (recovery counter adoption / idle skew)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		audioShareProofAgeMs: null,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
		suppressionStale: false,
	};

	it('recovery past the deadline adopts main expiry without counting it again', () => {
		// Baseline known (main expiries 0 at episode start).
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe({...wanted, audioShareNotEvaluatedExpiries: 0, audioShareNotEvaluatedEpisodes: 1}, 10_000);
		const recovered = tracker.observe(
			{...wanted, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10, audioShareNotEvaluatedEpisodes: 1, audioShareNotEvaluatedExpiries: 1},
			13_000,
		);
		expect(recovered.ageMs).toBeNull();
		expect(recovered.expiries).toBe(1);
		// Baseline unknown (counter first appears on recovery).
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		tracker2.observe(wanted, 10_000);
		const recovered2 = tracker2.observe(
			{...wanted, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10, audioShareNotEvaluatedEpisodes: 1, audioShareNotEvaluatedExpiries: 1},
			13_000,
		);
		expect(recovered2.expiries).toBe(1);
		// Inner-stale report past the deadline carrying the main
		// count: episode kept, expiry counted once (main's).
		const tracker3 = createStudioAudioShareNotEvaluatedTracker();
		tracker3.observe({...wanted, audioShareNotEvaluatedExpiries: 0}, 10_000, 10_000);
		const stale = tracker3.observe(
			{...wanted, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10, suppressionAgeMs: 9_000, suppressionStale: true, audioShareNotEvaluatedExpiries: 1},
			13_000,
			13_000,
		);
		expect(stale.ageMs).toBe(3_000);
		expect(stale.expired).toBe(true);
		expect(stale.expiries).toBe(1);
	});

	it('explicit idle still wins over the fallback after a clock step back', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000, 10_000);
		tracker.observe(
			{...wanted, audioShareWanted: false, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10},
			11_000,
			11_000,
		);
		// Clock steps back before the idle stamp: the fallback
		// must not restart (and later expire) the idle share.
		expect(tracker.observe(null, 10_500).ageMs).toBeNull();
		expect(tracker.observe(null, 10_600).episodes).toBe(1);
	});
});

describe('not-evaluated deadline reach (continuous cap anchor / counter adoption)', () => {
	const wanted = {
		audioShareWanted: true,
		audioShareProofCode: 'not-evaluated',
		audioShareProofShareable: false,
		audioShareProofAgeMs: null,
		engineGeneration: 1,
		audioShareProofGeneration: 1,
		suppressionAgeMs: 0,
		suppressionStale: false,
	};

	it('generation change with an older main anchor moves the continuous cap back', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		tracker.observe(wanted, 10_000);
		// Main says this generation has already been pending
		// 8 s (anchor 6_000), before the local continuous
		// stretch began: the 2x cap is 11_000, not 15_000.
		const churned = tracker.observe(
			{...wanted, audioShareProofGeneration: 2, audioShareNotEvaluatedAgeMs: 8_000},
			14_000,
		);
		expect(churned.expired).toBe(true);
		// Next generation churn must not regain time until
		// the stale cap: it is already past the true cap.
		const next = tracker.observe({...wanted, audioShareProofGeneration: 3}, 14_100);
		expect(next.expired).toBe(true);
		expect(next.deadlineAtMs).toBe(11_000);
	});

	it('main episode counter is adopted on paths that start no episode', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		// Wanted unknown (partial tuple): an unknown episode
		// starts under the named deadline, and main counter
		// evidence must not read below main.
		const partial = tracker.observe(
			{
				audioShareProofCode: 'not-evaluated',
				audioShareProofShareable: false,
				audioShareProofAgeMs: null,
				audioShareNotEvaluatedEpisodes: 7,
				audioShareNotEvaluatedExpiries: 3,
				suppressionAgeMs: 0,
				suppressionStale: false,
			},
			10_000,
		);
		expect(partial.ageMs).toBe(0);
		expect(partial.wantedState).toBe('unknown');
		expect(partial.episodes).toBe(7);
		expect(partial.expiries).toBe(3);
	});

	it('expiry counter evidence shows even when episodes read zero', () => {
		const text = formatStudioAudioShareProof(
			{...wanted, audioShareProofCode: 'proven', audioShareProofShareable: true, audioShareProofAgeMs: 10},
			0,
			{ageMs: null, deadlineMs: 2_500, expired: false, episodes: 0, expiries: 2, deadlineAtMs: null},
		);
		expect(text).toContain('未評価満了2回');
	});

	it('missing report with pending age past the deadline names the timeout', () => {
		const pending = {
			wantedState: 'wanted' as const,
			ageMs: 9_000,
			deadlineMs: 2_500,
			expired: false,
			episodes: 1,
			expiries: 1,
			deadlineAtMs: 1_000,
		};
		expect(studioAudioShareProofWarning(null, 0, pending)).toContain(
			'proof-not-evaluated-timeout',
		);
		expect(studioAudioShareProofDebugSection(null, 0, pending).notEvaluatedAgeMs).toBe(9000);
	});
});

describe('audit core: diagnostics reach + wanted single snapshot', () => {
	it('every PCM/worklet/sender/gate-ack/coalesced/stop/incomplete counter reaches settings diagnostics with unique nonzero values', () => {
		const text = formatStudioBridgeDiagnostics(
			{
				mode: 'master', reason: 'master-proven', senderProofAtMs: 99_000, publishedAtMs: 99_500,
				senderLocalEgressBytesSent: 101, senderLocalEgressPacketsSent: 102,
				pcmFrames: 103, pcmSilentFrames: 104, pcmNonSilentFrames: 105, pcmNonFiniteSamples: 106,
				pcmRateHz: 48001, pcmRateValid: true, contextSampleRate: 48002,
				pcmJitterValid: false, pcmInvalidJitterGaps: 107, pcmGapsOver50Ms: 108, pcmMaxGapMs: 109, pcmLastGapMs: 110,
				workletProcessFrames: 111, workletDrawnFrames: 112, workletDrawnNonSilentFrames: 113, workletRenderedFrames: 115, workletRenderedAudibleFrames: 116, workletRenderedPeak: 0.125, workletUnderrunFrames: 114, destinationTrackMuted: false, contextCurrentTimeSec: 12.34,
				gateOpenProofCounters: {proofs: 2, failures: 1, lastFailureReason: 'gate-fail-x', quietAlive: 7, churnTransitions: 9, gateCloses: 5, gateOpens: 4, reproofAttempts: 4, accumulatedOpenMismatchMs: 300, totalOpenMs: 5000, lastMismatchReason: 'master-worklet-content-silent'},
			},
			{
				mode: 'proven', reason: 'share-sender-proven', proofAtMs: 98_500, publishedAtMs: 99_000,
				senderLocalEgressBytesSent: 201, senderLocalEgressPacketsSent: 202,
				pcmFrames: 203, pcmSilentFrames: 204, pcmNonSilentFrames: 205, pcmNonFiniteSamples: 206,
				pcmRateHz: 47901, pcmRateValid: false, contextSampleRate: 47902,
				pcmJitterValid: true, pcmInvalidJitterGaps: 207, pcmGapsOver50Ms: 208, pcmMaxGapMs: 209, pcmLastGapMs: 210,
				workletProcessFrames: 211, workletDrawnFrames: 212, workletDrawnNonSilentFrames: 213, workletRenderedFrames: 215, workletRenderedAudibleFrames: 216, workletRenderedPeak: 0.25, workletUnderrunFrames: 214, destinationTrackMuted: true, contextCurrentTimeSec: 56.78,
			},
			{
				reconcileCounters: {...reconcileCounters, coalesced: 301, listenerCoalesced: 302, activationCoalesced: 303, stopFailures: 304, orphanStopFailures: 305},
				publishCounters: {
					masterPublishes: 2, masterUnpublishes: 1, sharePublishes: 3, shareUnpublishes: 2,
					gateRefusals: 0, publishFailures: 6, publishTimeouts: 2, unpublishTimeouts: 1,
					activeTimeouts: 3, flipCoalesced: 306, lastPublishFailureReason: null,
					activeCoalesced: 307, lastGateReason: null,
				},
				gateAckState: {
					failed: true, ownerFailed: true, transportUnproven: false,
					desired: {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: true, playbackRoute: 'explicit'},
					lastAckAtMs: 97_000, lastError: 'gate-ack-boom',
					counters: {reports: 400, attempts: 401, successes: 402, failures: 403, supersededReports: 415, recoveries: 404, partialReports: 405, adoptedFields: 406, unknownExplicitReports: 407, unknownPushToTalkReports: 408, adoptedOpenPushToTalkExpirations: 409, coalescedReports: 410, deadlineExpirations: 411, gateTransitions: 412, gateCloses: 413, gateOpens: 414},
					ownerCounters: {attempts: 501, successes: 502, failures: 503, engineStopped: 514, recoveries: 504, superseded: 505, provisionalRollbacks: 506, staleEngineAcks: 507, gateSeqRegressions: 508, coalescedReports: 509, deadlineExpirations: 510, proofDiscards: 511, spawnFailures: 512, spawnRetries: 513},
				},
				shareProof: {
					audioShareWanted: true, audioShareProofCode: 'not-evaluated', audioShareProofShareable: false,
					audioShareProofAgeMs: null, suppressionAgeMs: 10, suppressionStale: false,
					suppressionIncompleteReportsDiscarded: 601,
					suppressionVerdict: 'none', suppressedSourceIds: [], suppressedRoutes: 0,
				},
				nowMs: 100_000,
			},
		);
		for (const needle of [
			'MasterPCM フレーム103・無音104・非無音105・有音不明', 'rate 48001Hz（正常）・context 48002Hz',
			'jitter 異常・不正gap107・50ms超gap108・最大gap109ms・直近gap110ms',
			'worklet process111・drawn112・drawn非無音113・drawn有音不明・drawnPeak不明・rendered115・rendered有音116・renderedPeak0.125・underrun114', 'destination live・contextClock 12.34s', 'sender local-egress bytes101・packets102（SFU受信確認ではない）',
			'共有PCM フレーム203・無音204・非無音205・有音不明', 'rate 47901Hz（異常）・context 47902Hz',
			'jitter 正常・不正gap207・50ms超gap208・最大gap209ms・直近gap210ms',
			'worklet process211・drawn212・drawn非無音213・drawn有音不明・drawnPeak不明・rendered215・rendered有音216・renderedPeak0.250・underrun214', 'destination muted・contextClock 56.78s', 'sender local-egress bytes201・packets202（SFU受信確認ではない）',
			'listener合流302・activation合流303・stop失敗304',
			`合流総数${301 + 302 + 303 + 306 + 307}`, `stop失敗総数${304 + 305}`,
			'フリップ合流306・active合流307',
			'lastMismatchReason master-worklet-content-silent',
			'gate ack 失敗（無送信）', '最終ack 3000ms前', 'lastError gate-ack-boom',
			'renderer 報告400・IPC試行401・成功402・失敗403・置換415・回復404・部分報告405・採用field406・explicit不明報告407・PTT不明報告408・採用開PTT期限満了409・合流報告410・期限満了411・gate遷移412（閉413/開414）',
			'owner 試行501・成功502・失敗503・engine停止514・回復504・置換505・暫定巻戻し506・古いengine ack507・gateSeq逆行508・合流報告509・期限満了510・証明破棄511・spawn失敗512・spawn再試行513',
			'不完全報告破棄601回',
		]) {
			expect(text).toContain(needle);
		}
		// Absent gate ack / PCM evidence reads 不明, never 0.
		const missing = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected'},
			{mode: 'inactive', reason: 'not-wanted', senderLocalEgressBytesSent: null, senderLocalEgressPacketsSent: null, proofAtMs: null, pcmFrames: 0},
			{shareProof: null, nowMs: 100_000},
		);
		expect(missing).toContain('gate ack 不明');
		expect(missing).toContain('MasterPCM フレーム不明');
		expect(missing).toContain('sender local-egress bytes不明・packets不明（SFU受信確認ではない）');
		expect(missing).toContain('rendered不明・rendered有音不明・renderedPeak不明');
		expect(missing).toContain('destination 不明・contextClock 不明');
		expect(missing).toContain('worklet process不明');
	});

	it('initial unknown / no report expires by name in diagnostics only; idle latch never warns', () => {
		// Settings diagnostics only, no report ever: unknown
		// episode starts, expires with counters, named in the
		// diagnostics line, but raises no mixer warning/chip.
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const start = tracker.observe(null, 10_000, null);
		expect(start.wantedState).toBe('unknown');
		expect(start.ageMs).toBe(0);
		const expired = tracker.observe(null, 12_501, null);
		expect(expired.expired).toBe(true);
		expect(expired.episodes).toBe(1);
		expect(expired.expiries).toBe(1);
		expect(studioAudioShareProofWarning(null, 0, expired)).toBeNull();
		const text = formatStudioBridgeDiagnostics(
			{mode: 'inactive', reason: 'not-connected'},
			{mode: 'inactive', reason: 'not-wanted', senderLocalEgressBytesSent: null, senderLocalEgressPacketsSent: null, proofAtMs: null, pcmFrames: 0},
			{shareProof: null, notEvaluatedPending: expired, nowMs: 12_501},
		);
		expect(text).toContain('proof-not-evaluated-timeout');
		expect(text).toContain('未評価満了1回・未評価エピソード1回');
		// Idle stop, then reports cease: no restart, no expiry.
		const idleTracker = createStudioAudioShareNotEvaluatedTracker();
		idleTracker.observe({audioShareWanted: false, audioShareProofCode: 'not-evaluated', audioShareProofShareable: false, suppressionAgeMs: 0}, 10_000, 10_000);
		expect(idleTracker.observe(null, 60_000, null).ageMs).toBeNull();
		expect(idleTracker.observe(null, 120_000, null).expiries).toBe(0);
	});

	it('main wanted seq orders transitions; monotonic ages ignore wall steps', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const wanted = {audioShareWanted: true, audioShareProofCode: 'not-evaluated', audioShareProofShareable: false, audioShareProofAgeMs: null, suppressionAgeMs: 0, audioShareWantedSeq: 5, audioShareWantedGeneration: 2};
		tracker.observe(wanted, 10_000, 10_000);
		// Duplicate/older seq idle word cannot end the episode.
		const kept = tracker.observe({...wanted, audioShareWanted: false, audioShareWantedSeq: 5}, 11_000, 11_000);
		expect(kept.ageMs).toBe(1_000);
		expect(kept.wantedState).toBe('wanted');
		// Newer seq idle ends and latches.
		const ended = tracker.observe({...wanted, audioShareWanted: false, audioShareWantedSeq: 6}, 11_500, 11_500);
		expect(ended.ageMs).toBeNull();
		expect(tracker.observe(null, 60_000, null).expiries).toBe(0);
	});
});

describe('audit residual 5: wanted single-owner consumption', () => {
	it('renderer consumes wantedState only on boolean mismatch', () => {
		// Boolean says wanted, main snapshot says idle: idle wins.
		const idle = {
			audioShareWanted: true,
			audioShareWantedState: 'idle' as const,
			audioShareProofCode: 'not-evaluated',
			audioShareProofShareable: false,
			audioShareProofAgeMs: null,
			suppressionAgeMs: 0,
		};
		expect(studioAudioShareWantedState(idle)).toBe('idle');
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		expect(tracker.observe(idle, 10_000, 10_000).ageMs).toBeNull();
		expect(tracker.observe(null, 60_000, null).expiries).toBe(0);
		// Boolean says idle, main snapshot says wanted: wanted wins.
		const wanted = {...idle, audioShareWanted: false, audioShareWantedState: 'wanted' as const};
		expect(studioAudioShareWantedState(wanted)).toBe('wanted');
		const tracker2 = createStudioAudioShareNotEvaluatedTracker();
		const pending = tracker2.observe(wanted, 10_000, 10_000);
		expect(pending.wantedState).toBe('wanted');
		expect(pending.ageMs).toBe(0);
		expect(tracker2.observe(wanted, 12_501, 12_501).expired).toBe(true);
	});

	it('measured idle past the freshness window warns and chips nothing', () => {
		const staleIdle = {
			audioShareWanted: true,
			audioShareWantedState: 'idle' as const,
			audioShareProofCode: 'proven',
			audioShareProofShareable: true,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 4,
			suppressionAgeMs: 9_000,
			suppressionStale: true,
		};
		expect(studioAudioShareProofVerdict(staleIdle)).toBe('stale');
		expect(studioAudioShareProofWarning(staleIdle)).toBeNull();
		expect(studioAudioShareProofDebugSection(staleIdle).proofVerdict).toBe('stale');
		// Same stale report while wanted still warns by name.
		const staleWanted = {...staleIdle, audioShareWantedState: 'wanted' as const};
		expect(studioAudioShareProofWarning(staleWanted)).toContain('proof-report-stale');
		expect(studioAudioShareProofDebugSection(staleWanted).proofVerdict).toBe('stale');
	});

	it('wall-clock steps do not move read freshness (monotonic)', () => {
		const read = {
			status: 'ok' as const,
			lastReadAtMs: 10_000,
			lastReadMonoMs: 10_000,
			attempts: 1,
			failures: 0,
			timeouts: 0,
			discardedLate: 0,
		};
		// Wall stepped far forward, monotonic age fresh: not expired.
		expect(studioBridgeDiagnosticsReadExpired(read, 999_000, 11_000)).toBe(false);
		// Wall stepped back (fresh-looking), monotonic age stale: expired.
		expect(studioBridgeDiagnosticsReadExpired(read, 10_100, 13_000)).toBe(true);
		const voice = {mode: 'inactive' as const, reason: 'not-connected'};
		const share = {
			mode: 'inactive' as const,
			reason: 'not-wanted',
			senderLocalEgressBytesSent: null,
			senderLocalEgressPacketsSent: null,
			proofAtMs: null,
			pcmFrames: 0,
		};
		const proof = {
			audioShareWantedState: 'wanted' as const,
			audioShareProofCode: 'proven',
			audioShareProofShareable: true,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 2,
			suppressionAgeMs: 0,
			suppressionStale: false,
		};
		const fresh = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: proof,
			shareProofRead: read,
			nowMs: 999_000,
			nowMonoMs: 10_500,
		});
		expect(fresh).toContain('分離証明 証明済み');
		expect(fresh).toContain('最終取得500ms前');
		const stale = formatStudioBridgeDiagnostics(voice, share, {
			shareProof: proof,
			shareProofRead: read,
			nowMs: 10_100,
			nowMonoMs: 13_000,
		});
		expect(stale).toContain('不明（報告が古い）');
		expect(stale).toContain('diagnostics-read-stale');
	});

	it('old seq from a previous generation cannot end the episode', () => {
		const tracker = createStudioAudioShareNotEvaluatedTracker();
		const wanted = {
			audioShareWanted: false,
			audioShareWantedState: 'wanted' as const,
			audioShareProofCode: 'not-evaluated',
			audioShareProofShareable: false,
			audioShareProofAgeMs: null,
			suppressionAgeMs: 0,
			audioShareWantedSeq: 5,
			audioShareWantedGeneration: 2,
		};
		tracker.observe(wanted, 10_000, 10_000);
		const kept = tracker.observe(
			{...wanted, audioShareWantedState: 'idle' as const, audioShareWantedGeneration: 3},
			11_000,
			11_000,
		);
		expect(kept.ageMs).toBe(1_000);
		expect(kept.wantedState).toBe('wanted');
		const ended = tracker.observe(
			{
				...wanted,
				audioShareWantedState: 'idle' as const,
				audioShareWantedGeneration: 3,
				audioShareWantedSeq: 6,
			},
			11_500,
			11_500,
		);
		expect(ended.ageMs).toBeNull();
		expect(tracker.observe(null, 60_000, null).expiries).toBe(0);
	});
});

describe('hop peaks + gate acked evidence (Master level disappearance hops)', () => {
	it('fixed/additional/Bus1/Master hop peak and audible frames are readable in debug copy', () => {
		const hop = (peakDb: number, audibleFrames: number) => ({
			peakDb,
			recentPeakDb: peakDb - 3,
			audibleFrames,
			recentAudibleFrames: 7,
			frames: 1000,
			peakBuckets: [10, 20, 30, 40, 50],
		});
		const text = formatStudioAudioShareProof({
			audioShareProofCode: 'proven',
			audioShareProofShareable: true,
			hopPeaks: {
				fixedCapture: hop(-12.3, 900),
				additionalCapture: hop(-115, 0),
				bus1: hop(-20, 800),
				masterBus: hop(-115, 0),
				engineBus1: hop(-21, 700),
			},
		});
		expect(text).toContain('ホップpeak');
		expect(text).toContain('固定捕捉 -12.3dB');
		expect(text).toContain('追加捕捉 -115.0dB');
		expect(text).toContain('Busストリップ -20.0dB');
		expect(text).toContain('Masterバス -115.0dB');
		expect(text).toContain('有音900');
		expect(text).toContain('bucket[10,20,30,40,50]');
		// Missing hop data is unknown, never a measured zero.
		expect(formatStudioAudioShareProof({audioShareProofCode: 'proven'})).toContain('ホップpeak不明');
	});

	it('acked gate comes from lastEngineAck, never from desired alone', () => {
		const open = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'default'};
		const closed = {...open, voiceSendMuted: true};
		// Desired opened, engine still acked closed: acked
		// must stay closed (measurement starts at acked-open).
		expect(
			applyStudioVoiceGateAckSnapshot({
				failed: false,
				desired: open,
				lastEngineAckAtMs: 1000,
				lastEngineAck: closed,
				lastError: null,
			}),
		).toBe(true);
		expect(getStudioVoiceGateAckState().acked?.voiceSendMuted).toBe(true);
		expect(
			applyStudioVoiceGateAckSnapshot({
				failed: false,
				desired: open,
				lastEngineAckAtMs: 2000,
				lastEngineAck: open,
				lastError: null,
			}),
		).toBe(true);
		expect(getStudioVoiceGateAckState().acked?.voiceSendMuted).toBe(false);
		expect(getStudioVoiceGateAckState().ackedMonoMs).not.toBeNull();
	});
});
