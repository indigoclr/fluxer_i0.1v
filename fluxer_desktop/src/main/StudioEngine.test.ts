// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: () => undefined, warn: () => undefined, debug: () => undefined}),
}));

import {audioShareEffectiveEnabled, audioShareProofBlockedState, audioShareProofProvenState, audioShareSendGateLiveState, audioShareSendGateRejection, createShareProofNotEvaluatedTracker, identifyCrashCulprit, mergeLevelsDiagnostics, mergePluginStateIntoProfile, parseEngineEvent, reconcileSuppressionVerdict, retiringDiagnosticsConsistent, runtimeIsolationBlacklist, StudioEngine, suppressionMaterialKeyOf, suppressionSnapshotComplete, withSuppressionFreshness} from '@electron/main/StudioEngine';
import {IDLE_ACTIVITY} from '@electron/studio/Activity';
import {defaultStudioProfile, type StudioProfile} from '@electron/studio/Types';

describe('parseEngineEvent editor diagnostics', () => {
	it('parses editor-opened with visibility and stage diagnostics', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-opened',
					slotId: 'slot-1',
					name: 'Synth EQ',
					hwnd: 123,
					visible: true,
					diagnostics: 'stage=attached separated=true attached=0 size=800x600',
				}),
			),
		).toEqual({
			type: 'editor-opened',
			slotId: 'slot-1',
			name: 'Synth EQ',
			visible: true,
			diagnostics: 'stage=attached separated=true attached=0 size=800x600',
		});
	});

	it('parses editor-failed with its stage, never silently', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-failed',
					slotId: 'slot-1',
					stage: 'create-view',
					message: 'editor failed (stage=create-view): createView returned null',
				}),
			),
		).toEqual({
			type: 'editor-failed',
			slotId: 'slot-1',
			stage: 'create-view',
			message: 'editor failed (stage=create-view): createView returned null',
		});
	});

	it('parses the whole-path latency budget, not just plugin latency', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 0,
				totalMs: 0,
				path: {
					captureRingMs: 10,
					engineBlockMs: 5,
					pluginMs: 0,
					compensationMs: 0,
					bridgeMs: 0,
					workletMs: 20,
					estimatedVoiceMs: 35,
					estimatedLiveMs: 35,
				},
				slots: [],
			}),
		);
		expect(event).toMatchObject({type: 'latency', path: {estimatedLiveMs: 35, bridgeMs: 0}});
	});

	it('parses per-plugin declared latency with chain and bypassed state', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 144,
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
					{slotId: 'voice-1', latencySamples: 96, failed: false, bypassed: false, chain: 'voice'},
					{slotId: 'master-1', latencySamples: 0, failed: false, bypassed: true, chain: 'master'},
				],
			}),
		);
		expect(event).toMatchObject({
			type: 'latency',
			path: {voicePluginMs: 2, masterPluginMs: 1, compensationMs: 12},
			slots: [
				{slotId: 'voice-1', latencySamples: 96, chain: 'voice', bypassed: false},
				{slotId: 'master-1', latencySamples: 0, chain: 'master', bypassed: true},
			],
		});
	});

	it('parses per-slot loading state for the 読込中 badge', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 0,
				totalMs: 0,
				slots: [
					{slotId: 'ext-1', latencySamples: 0, failed: false, loading: true, chain: 'voice'},
					{slotId: 'ext-2', latencySamples: 0, failed: true, loading: false, chain: 'voice'},
				],
			}),
		);
		expect(event).toMatchObject({
			type: 'latency',
			slots: [
				{slotId: 'ext-1', loading: true, failed: false},
				{slotId: 'ext-2', loading: false, failed: true},
			],
		});
	});

	it('parses measured latency-diagnostics events', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'latency-diagnostics',
					tickLateMs: 1.5,
					captureRingMs: 14,
					captureRingMicMs: 8,
					captureRingInputMs: 14,
					engineProcessMsMax: 2.5,
				}),
			),
		).toEqual({
			type: 'latency-diagnostics',
			tickLateMs: 1.5,
			captureRingMs: 14,
			captureRingMicMs: 8,
			captureRingInputMs: 14,
			engineProcessMsMax: 2.5,
			suppressionReportComplete: false,
			suppressionReportPresent: false,
		});
	});

	it('parses cumulative tick-late / editor-latch diagnostics, preserving absence and dropping malformed', () => {
		const base = {
			type: 'latency-diagnostics',
			tickLateMs: 4.7,
			captureRingMs: 14,
			captureRingMicMs: 8,
			captureRingInputMs: 14,
			engineProcessMsMax: 2.5,
		};
		// Present: verbatim (total ms may be fractional).
		expect(
			parseEngineEvent(
				JSON.stringify({
					...base,
					tickLateCount: 7,
					tickLateTotalMs: 15.25,
					tickLateLostTicks: 3,
					editorLoadAttempts: 256,
					editorLoadAttemptEvictions: 2,
				}),
			),
		).toMatchObject({
			tickLateCount: 7,
			tickLateTotalMs: 15.25,
			tickLateLostTicks: 3,
			editorLoadAttempts: 256,
			editorLoadAttemptEvictions: 2,
		});
		// Absent (old engine): unknown, never fabricated zero.
		const absent = parseEngineEvent(JSON.stringify(base)) as Record<string, unknown>;
		for (const key of [
			'tickLateCount',
			'tickLateTotalMs',
			'tickLateLostTicks',
			'editorLoadAttempts',
			'editorLoadAttemptEvictions',
		]) {
			expect(key in absent).toBe(false);
		}
		// Malformed: fractional / negative / string counts and a
		// negative total are dropped field-wise, not defaulted.
		const malformed = parseEngineEvent(
			JSON.stringify({
				...base,
				tickLateCount: 1.5,
				tickLateTotalMs: -5,
				tickLateLostTicks: -1,
				editorLoadAttempts: '256',
				editorLoadAttemptEvictions: null,
			}),
		) as Record<string, unknown>;
		expect(malformed.tickLateMs).toBe(4.7);
		for (const key of [
			'tickLateCount',
			'tickLateTotalMs',
			'tickLateLostTicks',
			'editorLoadAttempts',
			'editorLoadAttemptEvictions',
		]) {
			expect(key in malformed).toBe(false);
		}
		// Zero is a real measured value and survives.
		expect(
			parseEngineEvent(JSON.stringify({...base, tickLateCount: 0, tickLateTotalMs: 0})),
		).toMatchObject({tickLateCount: 0, tickLateTotalMs: 0});
	});

	it('parses fixed-capture stall proof, distinct from silence', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'silence-warning',
					source: 'voice-mic',
					silent: true,
					kind: 'capture-stalled',
					framesCaptured: 123456,
					lastFrameAgeMs: 1505,
					message: 'stalled',
				}),
			),
		).toEqual({
			type: 'silence-warning',
			source: 'voice-mic',
			silent: true,
			message: 'stalled',
			kind: 'capture-stalled',
			framesCaptured: 123456,
			lastFrameAgeMs: 1505,
		});
	});

	it('parses suppression-state proof and drops bad source ids', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'suppression-state',
					screenShareDirect: true,
					audioShareWanted: true,
					audioShareDirectLive: false,
					audioShareSuppressed: true,
					suppressedSourceIds: ['input-1', '', 42],
					suppressedPeakDb: -12.5,
					suppressedRoutes: 1,
					audioShareProofShareable: false,
					audioShareProofCode: 'playback-explicit',
					audioShareProofReason: '直接音声共有を停止しました',
					audioShareProofEvaluations: 42,
					audioShareProofBlockedEvents: 2,
					audioShareProofResumedEvents: 1,
					audioShareProofAgeMs: 125,
					audioShareProofStaleEvents: 3,
					audioShareSpawnAttempts: 5,
					audioShareSpawnFailures: 4,
				}),
			),
		).toEqual({
			type: 'suppression-state',
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: true,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12.5,
			// No episode peak / verdict in the report: peak is
			// silence, and a claimed suppression without a
			// verdict is unproven, never proven.
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 1,
			suppressionVerdict: 'unproven',
			suppressionReason: 'suppression-report-incomplete',
			// Missing episode peak/verdict/seq/generation/counters:
			// partial, discarded whole by the owner (never stored).
			suppressionReportComplete: false,
			audioShareProofShareable: false,
			audioShareProofCode: 'playback-explicit',
			audioShareProofReason: '直接音声共有を停止しました',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 125,
			audioShareProofStaleEvents: 3,
			audioShareSpawnAttempts: 5,
			audioShareSpawnFailures: 4,
			// No send-gate tuple in the report: named rejection,
			// never a live/suppressed claim main may fold.
			audioShareSendGateRejection: 'send-gate-missing',
		});
	});

	it('parses capture/suppression proof counters in latency-diagnostics', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency-diagnostics',
				tickLateMs: 1,
				captureRingMs: 2,
				captureRingMicMs: 2,
				captureRingInputMs: 0,
				engineProcessMsMax: 1,
				fixedCaptureFrames: 999,
				fixedCaptureAgeMs: 12,
				fixedCaptureStalled: false,
				additionalCaptureFrames: 777,
				additionalCaptureAgeMs: 1600,
				additionalCaptureStalled: true,
				shareCaptureFrames: 555,
				shareCaptureAgeMs: null,
				suppressedPeakDb: -20,
				suppressedRoutes: 1,
				screenShareDirect: true,
				audioShareDirectLive: false,
				audioShareSuppressed: true,
			}),
		);
		expect(event).toMatchObject({
			type: 'latency-diagnostics',
			fixedCaptureFrames: 999,
			fixedCaptureAgeMs: 12,
			fixedCaptureStalled: false,
			additionalCaptureFrames: 777,
			additionalCaptureAgeMs: 1600,
			additionalCaptureStalled: true,
			shareCaptureFrames: 555,
			shareCaptureAgeMs: null,
			suppressedPeakDb: -20,
			audioShareSuppressed: true,
		});
	});

	it('parses the full suppression snapshot in latency-diagnostics', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency-diagnostics',
				tickLateMs: 1,
				captureRingMs: 2,
				captureRingMicMs: 2,
				captureRingInputMs: 0,
				engineProcessMsMax: 1,
				suppressedPeakDb: -20,
				suppressedEpisodePeakDb: -9.5,
				suppressedRoutes: 1,
				screenShareDirect: false,
				audioShareWanted: true,
				audioShareDirectLive: true,
				audioShareSuppressed: false,
				suppressedSourceIds: ['input-1'],
				suppressionVerdict: 'signal-proven',
				suppressionReason: 'same-output-excluded-signal',
				suppressionGeneration: 3,
				suppressionReportSeq: 17,
				suppressionStartedEvents: 2,
				suppressionReleasedEvents: 1,
				suppressionUnprovenEvents: 4,
				audioShareProofReason: '',
			}),
		);
		expect(event).toMatchObject({
			type: 'latency-diagnostics',
			suppressedEpisodePeakDb: -9.5,
			audioShareWanted: true,
			suppressedSourceIds: ['input-1'],
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
		});
	});

	it('never fabricates a proven peak or verdict from an incomplete report', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'suppression-state',
				screenShareDirect: true,
				audioShareWanted: false,
				audioShareDirectLive: false,
				audioShareSuppressed: false,
				suppressedSourceIds: ['input-1'],
				// suppressedPeakDb absent: must read silence, not 0 dB.
				suppressedRoutes: -2,
				suppressionVerdict: 'proven-ish',
			}),
		);
		expect(event).toMatchObject({
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'unproven',
			suppressionReason: 'suppression-report-incomplete',
		});
	});

	it('marks an old suppression snapshot stale instead of fresh', () => {
		const state = {
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: true,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven' as const,
			atMs: 10_000,
		};
		expect(withSuppressionFreshness(state, 11_000)).toMatchObject({
			suppressionAgeMs: 1000,
			suppressionStale: false,
		});
		expect(withSuppressionFreshness(state, 20_000)).toMatchObject({
			suppressionAgeMs: 10_000,
			suppressionStale: true,
		});
		expect(withSuppressionFreshness(null, 20_000)).toBeNull();
	});

	it('downgrades a verdict that contradicts its own signal evidence', () => {
		const base = {
			reason: 'same-output-excluded-signal',
			screenShareDirect: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedRoutes: 1,
			suppressedEpisodePeakDb: -12,
		};
		expect(reconcileSuppressionVerdict({verdict: 'signal-proven', ...base}).verdict).toBe(
			'signal-proven',
		);
		// No route, sub-audible peak, or no excluded id: the
		// signal-proven word alone is not proof.
		for (const patch of [
			{suppressedRoutes: 0},
			{suppressedEpisodePeakDb: -100},
			{suppressedEpisodePeakDb: -120},
			{suppressedSourceIds: []},
			{screenShareDirect: false},
		]) {
			expect(
				reconcileSuppressionVerdict({verdict: 'signal-proven', ...base, ...patch}),
			).toEqual({verdict: 'unproven', reason: 'suppression-report-inconsistent'});
		}
		// Structural with nothing excluded, and none coexisting
		// with excluded ids, are likewise unproven.
		expect(
			reconcileSuppressionVerdict({
				verdict: 'structural',
				...base,
				suppressedSourceIds: [],
			}).verdict,
		).toBe('unproven');
		expect(reconcileSuppressionVerdict({verdict: 'none', ...base}).verdict).toBe('unproven');
		expect(
			reconcileSuppressionVerdict({
				verdict: 'none',
				...base,
				suppressedSourceIds: [],
				suppressedRoutes: 0,
				suppressedEpisodePeakDb: -120,
			}).verdict,
		).toBe('none');
	});

	it('overlays the live stale-report discard count on the snapshot', () => {
		const state = {
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: true,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven' as const,
			suppressionStaleReportsDiscarded: 0,
			atMs: 10_000,
		};
		// A discarded report stores no new snapshot; the count
		// must still reach the reader immediately.
		expect(withSuppressionFreshness(state, 11_000, 3)).toMatchObject({
			suppressionStaleReportsDiscarded: 3,
			suppressionStale: false,
		});
	});

	it('expires a Proven tuple past its freshness deadline, never as current proof', () => {
		const proven = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [] as string[],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofAgeMs: 80,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 3,
			atMs: 10_000,
		};
		// Fresh report + in-deadline EFFECTIVE age (reported
		// 80 ms + 500 ms snapshot age): proven stands.
		const fresh = withSuppressionFreshness(proven, 10_500);
		expect(fresh?.audioShareProofAgeMs).toBe(580);
		// Reported age alone in-deadline is not enough: at
		// +1000 ms snapshot age the proof is really 1080 ms
		// old and must expire even though the report itself
		// is inside the 2500 ms freshness window.
		const aged = withSuppressionFreshness(proven, 11_000);
		expect(aged).toMatchObject({audioShareProofShareable: false, audioShareProofCode: 'proof-stale', audioShareProofAgeMs: 1080, suppressionStale: false});
		expect(audioShareProofBlockedState(aged)).toBe(true);
		expect(fresh).toMatchObject({audioShareProofShareable: true, audioShareProofCode: 'proven'});
		expect(audioShareProofBlockedState(fresh)).toBe(false);
		// Report stall past the freshness window: named proof-stale
		// block, generation/discard evidence retained.
		const stalled = withSuppressionFreshness(proven, 20_000);
		expect(stalled).toMatchObject({
			audioShareProofShareable: false,
			audioShareProofCode: 'proof-stale',
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 3,
			suppressionStale: true,
		});
		expect(audioShareProofBlockedState(stalled)).toBe(true);
		// Unmeasured or over-deadline proof age expires at once,
		// even on a fresh report.
		for (const age of [null, -1, 1001]) {
			const expired = withSuppressionFreshness({...proven, audioShareProofAgeMs: age}, 10_100);
			expect(expired?.audioShareProofCode).toBe('proof-stale');
			expect(audioShareProofBlockedState(expired)).toBe(true);
		}
		// Tuple mismatch blocks in either direction; not-evaluated
		// and absent verdicts are not block verdicts (but they are
		// not proof: effective enable stays false, tested below).
		expect(audioShareProofBlockedState({...proven, audioShareProofCode: 'playback-explicit'})).toBe(true);
		expect(audioShareProofBlockedState({...proven, audioShareProofShareable: false})).toBe(true);
		expect(audioShareProofBlockedState({...proven, audioShareProofShareable: false, audioShareProofCode: 'not-evaluated', audioShareProofAgeMs: null})).toBe(false);
		expect(audioShareProofBlockedState(null)).toBe(false);
	});

	it('material key moves on proof flip, generation and discard alone', () => {
		const base = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [] as string[],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none' as const,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofAgeMs: 80,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 3,
			atMs: 10_000,
		};
		const key = suppressionMaterialKeyOf(base);
		// Suppression verdict unchanged in every patch: the old key
		// never broadcast these proof-only changes.
		expect(suppressionMaterialKeyOf({...base, audioShareProofShareable: false, audioShareProofCode: 'proof-stale'})).not.toBe(key);
		expect(suppressionMaterialKeyOf({...base, audioShareProofGeneration: 8})).not.toBe(key);
		// Counter churn is diagnostics only, never material.
		expect(suppressionMaterialKeyOf({...base, audioShareProofDiscardedEvents: 4})).toBe(key);
		expect(suppressionMaterialKeyOf({...base, audioShareCaptureEstablished: true})).not.toBe(key);
		// Identity-refusal counts are diagnostics; last kind is material.
		expect(suppressionMaterialKeyOf({...base, identityRefusals: 9, identityRefusalExited: 4})).toBe(key);
		expect(suppressionMaterialKeyOf({...base, identityRefusalLastKind: 'exited'})).not.toBe(key);
		// Age/evaluations churn alone does not broadcast.
		expect(suppressionMaterialKeyOf({...base, audioShareProofAgeMs: 900})).toBe(key);
	});

	it('parses identity-refusal breakdown, drops invalid counts', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'suppression-state',
				screenShareDirect: false,
				audioShareWanted: true,
				audioShareDirectLive: false,
				audioShareSuppressed: false,
				suppressedSourceIds: [],
				audioShareSeparationProven: false,
				audioShareCaptureEstablished: false,
				audioShareCaptureActivity: 'retrying',
				identityRefusals: 3,
				identityRefusalExited: 2,
				identityRefusalOwnTree: 1,
				identityRefusalPidReused: -1,
				identityRefusalLastKind: 'exited',
				identityRefusalLastErrorCode: '0x80070005',
				identityProbeOk: 5,
				identityProbeWait: 2,
				identityProbeLastStage: 'wait',
				fixedFaderGainDb: -12,
				fixedSendGainDb: 0,
				fixedSendRecentPeakDb: -24.5,
				fixedStripMuted: false,
				additionalToBus: true,
			}),
		);
		expect(event).toMatchObject({
			type: 'suppression-state',
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareCaptureActivity: 'retrying',
			identityRefusals: 3,
			identityRefusalExited: 2,
			identityRefusalOwnTree: 1,
			identityRefusalLastKind: 'exited',
			identityRefusalLastErrorCode: '0x80070005',
			identityProbeOk: 5,
			identityProbeWait: 2,
			identityProbeLastStage: 'wait',
			fixedFaderGainDb: -12,
			fixedSendGainDb: 0,
			fixedSendRecentPeakDb: -24.5,
			fixedStripMuted: false,
			additionalToBus: true,
		});
		if (event?.type === 'suppression-state') {
			expect(event.identityRefusalPidReused).toBeUndefined();
		}
	});

	it('drops invalid proof counters/age at parse instead of fabricating values', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'suppression-state',
				screenShareDirect: false,
				audioShareWanted: true,
				audioShareDirectLive: false,
				audioShareSuppressed: false,
				suppressedSourceIds: [],
				audioShareProofShareable: true,
				audioShareProofCode: 'proven',
				audioShareProofEvaluations: -3,
				audioShareProofGeneration: 1.5,
				audioShareProofDiscardedEvents: 'many',
				audioShareProofAgeMs: -5,
			}),
		);
		expect(event).toMatchObject({type: 'suppression-state', audioShareProofAgeMs: null});
		if (event?.type === 'suppression-state') {
			expect(event).not.toHaveProperty('audioShareProofEvaluations');
			expect(event).not.toHaveProperty('audioShareProofGeneration');
			expect(event).not.toHaveProperty('audioShareProofDiscardedEvents');
		}
	});

	it('requires a complete suppression snapshot, tuple-consistent', () => {
		const complete = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 3,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		expect(suppressionSnapshotComplete(complete)).toBe(true);
		// Any missing field, bad id, tuple mismatch, over-age
		// proven, or live capture under a blocked verdict is
		// partial/contradictory and discarded whole.
		for (const patch of [
			{suppressedSourceIds: undefined},
			{suppressionReportSeq: undefined},
			{suppressionStartedEvents: undefined},
			{audioShareCaptureLive: undefined},
			{suppressedSourceIds: ['input-1', '']},
			{audioShareProofShareable: false},
			{audioShareProofAgeMs: 1001},
			{audioShareProofAgeMs: null},
			{audioShareProofShareable: false, audioShareProofCode: 'playback-explicit'},
			{suppressionVerdict: 'proven-ish'},
			{suppressedPeakDb: 99},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		const event = parseEngineEvent(JSON.stringify({type: 'suppression-state', ...complete}));
		expect(event).toMatchObject({
			type: 'suppression-state',
			suppressionReportComplete: true,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
		});
		// A partial diagnostics report (ids only) is present
		// but incomplete: it must not replace stored state.
		const partial = parseEngineEvent(
			JSON.stringify({
				type: 'latency-diagnostics',
				tickLateMs: 1,
				captureRingMs: 2,
				captureRingMicMs: 2,
				captureRingInputMs: 0,
				engineProcessMsMax: 1,
				suppressedSourceIds: [],
			}),
		);
		expect(partial).toMatchObject({
			type: 'latency-diagnostics',
			suppressionReportPresent: true,
			suppressionReportComplete: false,
		});
	});

	it('spawn classification, WASAPI open stages and wanted definitions sum and pair', () => {
		const complete = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 3,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareSpawnKindUnresolved: 2,
			audioShareSpawnThreadNotStarted: 1,
			audioShareSpawnThreadFinished: 1,
			audioShareSpawnLastFailureReason: 'kind-unresolved',
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareWasapiOpenFailures: 3,
			audioShareWasapiOpenTargetIdentity: 0,
			audioShareWasapiOpenDeviceResolve: 1,
			audioShareWasapiOpenClientActivate: 1,
			audioShareWasapiOpenMixFormat: 0,
			audioShareWasapiOpenStreamInitialize: 1,
			audioShareWasapiOpenCaptureService: 0,
			audioShareWasapiOpenStreamStart: 0,
			audioShareWasapiOpenLastStage: 'stream-initialize',
			audioShareWasapiOpenLastErrorCode: '0x88890004',
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		expect(suppressionSnapshotComplete(complete)).toBe(true);
		for (const patch of [
			// Classification / open stage sums must match totals.
			{audioShareSpawnKindUnresolved: 1},
			{audioShareWasapiOpenDeviceResolve: 2},
			// Last reason/stage must name a shape that happened,
			// with an HRESULT except target-identity.
			{audioShareSpawnLastFailureReason: 'thread-finished', audioShareSpawnThreadFinished: 0, audioShareSpawnKindUnresolved: 3},
			{audioShareWasapiOpenLastStage: 'mix-format'},
			{audioShareWasapiOpenLastErrorCode: ''},
			{audioShareWasapiOpenLastStage: 'target-identity', audioShareWasapiOpenTargetIdentity: 1, audioShareWasapiOpenDeviceResolve: 0},
			// Wanted definitions: intent is legacy wanted,
			// needed is intent && !screen-direct.
			{audioShareEngineWantedIntent: false},
			{audioShareEngineCaptureNeeded: false},
			// Partial tuple is contradictory, never folded.
			{audioShareWasapiOpenFailures: undefined},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		// Screen-suppressed share: intent stays true while
		// capture-needed (main wanted definition) is false.
		const suppressed = {
			...complete,
			screenShareDirect: true,
			audioShareDirectLive: false,
			audioShareSuppressed: true,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'structural',
			suppressionReason: 'audio-share-suppressed-by-screen-direct',
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
			audioShareCaptureLive: false,
			audioShareEngineCaptureNeeded: false,
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'share-not-needed',
			audioShareSendGateLive: false,
		};
		expect(suppressionSnapshotComplete(suppressed)).toBe(true);
		expect(
			suppressionSnapshotComplete({...suppressed, audioShareEngineCaptureNeeded: true}),
		).toBe(false);
		// Error events retain label-shaped stage/openStage/code
		// (the debug-copy readable halves of lastError).
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'error',
					source: 'audio-share',
					stage: 'device-exclusive',
					openStage: 'stream-initialize',
					errorCode: '0x88890004',
					message: "capture 'audio-share' failed",
				}),
			),
		).toMatchObject({
			type: 'error',
			stage: 'device-exclusive',
			openStage: 'stream-initialize',
			errorCode: '0x88890004',
		});
	});

	it('rejects both-direct as a contradictory send-gate tuple, overlap exclusion tuple consistent', () => {
		const base = {
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: true,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'unproven',
			suppressionReason: 'both-direct-tracks-live',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 3,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: false,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'established-without-need' as const,
			audioShareSendGateLive: false,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		// Both-direct contradicts the send gate (needed excludes
		// screen-direct priority, so direct-live beside screen
		// direct is a tuple the gate cannot produce): rejected
		// whole under a named reason, never folded as live or
		// suppressed. Reconcile still names it unproven as a
		// second line of defense, and the PCM gate stays stopped.
		expect(suppressionSnapshotComplete(base)).toBe(false);
		expect(audioShareSendGateRejection(base)).toBe('send-gate-direct-live-mismatch');
		expect(
			reconcileSuppressionVerdict({
				verdict: 'unproven',
				reason: 'both-direct-tracks-live',
				screenShareDirect: true,
				audioShareWanted: true,
				audioShareDirectLive: true,
				audioShareSuppressed: true,
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
				suppressedEpisodePeakDb: -9,
			}),
		).toEqual({verdict: 'unproven', reason: 'both-direct-tracks-live'});
		expect(
			audioShareProofProvenState({
				...base,
				suppressionVerdict: 'unproven' as const,
				atMs: Date.now(),
			}),
		).toBe(false);
		// Same tuple claiming signal-proven is contradictory.
		expect(
			suppressionSnapshotComplete({
				...base,
				suppressionVerdict: 'signal-proven',
				suppressionReason: 'same-output-excluded-signal',
			}),
		).toBe(false);
		// Overlap exclusion: structural with its named reason
		// and balanced started/released counters, audible
		// excluded peak included (never signal-proven).
		const overlap = {
			...base,
			audioShareWanted: false,
			audioShareEngineWantedIntent: false,
			audioShareEngineCaptureNeeded: false,
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'share-not-needed',
			audioShareSendGateLive: false,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressionVerdict: 'structural',
			suppressionReason: 'direct-overlap-unproven-excluded',
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
			audioShareCaptureLive: false,
			overlapExcluded: true,
			overlapExcludedStartedEvents: 3,
			overlapExcludedReleasedEvents: 2,
		};
		expect(suppressionSnapshotComplete(overlap)).toBe(true);
		const event = parseEngineEvent(
			JSON.stringify({type: 'suppression-state', ...overlap}),
		);
		expect(event).toMatchObject({
			suppressionReportComplete: true,
			overlapExcluded: true,
			overlapExcludedStartedEvents: 3,
			overlapExcludedReleasedEvents: 2,
		});
		// Counter imbalance / partial tuple / reason without
		// the exclusion state are contradictory evidence.
		expect(
			suppressionSnapshotComplete({...overlap, overlapExcludedReleasedEvents: 3}),
		).toBe(false);
		expect(
			suppressionSnapshotComplete({...overlap, overlapExcluded: undefined}),
		).toBe(false);
		expect(
			suppressionSnapshotComplete({
				...overlap,
				overlapExcluded: false,
				overlapExcludedStartedEvents: 2,
				overlapExcludedReleasedEvents: 2,
			}),
		).toBe(false);
	});

	it('screen ack waits for engine echo with main seq, deadline named', async () => {
		const engine = new StudioEngine({});
		const desired = {
			liveSharing: true,
			screenShareAudioDirect: true,
			screenShareAudioOutput: {
				inputKind: 'unknown-system-audio',
				inputGroup: null,
				deviceId: null,
				targetProcessId: null,
				targetProcessName: null,
				channelPairStart: null,
			},
		};
		// Engine stopped: ok, not engine-acked (stored tuple
		// ships on spawn before PCM).
		await expect(engine.waitForScreenAck(desired, 1, 50)).resolves.toMatchObject({
			ok: true,
			engineAcked: false,
		});
		const priv = engine as unknown as {
			child: unknown;
			applyEngineEvent: (event: unknown) => void;
		};
		priv.child = {stdin: {destroyed: false, writable: true, write: () => true}};
		engine.noteScreenReportSeq(5);
		// No ack within deadline: named failure + counter.
		await expect(engine.waitForScreenAck(desired, 5, 30)).resolves.toMatchObject({
			ok: false,
			error: 'screen-suppression-ack-timeout',
		});
		// Engine echoes the complete tuple under the main seq.
		const pending = engine.waitForScreenAck(desired, 5, 1_000);
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					type: 'activity-ack',
					gateSeq: 1,
					voiceSendMuted: false,
					pushToTalkGated: false,
					masterSendBlocked: false,
					playbackRoute: 'default',
					screenSeq: 5,
					liveSharing: true,
					screenShareAudioDirect: true,
					screenShareAudioOutput: desired.screenShareAudioOutput,
				}),
			),
		);
		await expect(pending).resolves.toMatchObject({
			ok: true,
			engineAcked: true,
			seq: 5,
		});
		// Exactly-once terminals: the stopped-engine attempt
		// is named engineStopped, never residue that reads
		// as still in flight (attempts = successes +
		// failures + engineStopped).
		expect(engine.getScreenAckCounters()).toMatchObject({
			attempts: 3,
			successes: 1,
			failures: 1,
			engineStopped: 1,
		});
	});

	it('reconcile rejects none/structural contradicting direct state', () => {
		const base = {
			reason: 'x',
			screenShareDirect: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [] as string[],
			suppressedRoutes: 0,
			suppressedEpisodePeakDb: -120,
		};
		// Both direct tracks live can never be none.
		expect(reconcileSuppressionVerdict({verdict: 'none', ...base}).verdict).toBe('unproven');
		// Structural ids with no direct track in force.
		expect(
			reconcileSuppressionVerdict({
				verdict: 'structural',
				...base,
				screenShareDirect: false,
				audioShareDirectLive: false,
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
			}).verdict,
		).toBe('unproven');
		// Routes without excluded ids.
		expect(
			reconcileSuppressionVerdict({
				verdict: 'structural',
				...base,
				audioShareDirectLive: false,
				audioShareSuppressed: true,
				suppressedRoutes: 2,
			}).verdict,
		).toBe('unproven');
	});

	it('drops in-flight share PCM in main while proof is blocked, counts it', () => {
		let shareFrames = 0;
		let discordFrames = 0;
		const engine = new StudioEngine({
			onShareDirectPcm: () => { shareFrames += 1; },
			onDiscordPcm: () => { discordFrames += 1; },
		});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			handlePcmChunk: (chunk: Buffer) => void;
		};
		const completeBlocked = {
			type: 'suppression-state',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: 4,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: false,
			audioShareProofCode: 'designated-is-default',
			audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
			audioShareProofEvaluations: 3,
			audioShareProofBlockedEvents: 1,
			audioShareProofResumedEvents: 0,
			audioShareProofAgeMs: 10,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 2,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 1,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: false,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'neither-proven-nor-established',
			audioShareSendGateLive: false,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 4,
			suppressionReportEmittedAtMs: Date.now(),
		};
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(completeBlocked)));
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			audioShareCaptureLive: false,
			audioShareProofStopEvents: 1,
		});
		const frame = (bus: number, seq: number, episode = 4): Buffer => {
			const buf = Buffer.alloc(16 + 2 * 2 * 4);
			buf.write('FXP2', 0, 'ascii');
			buf[4] = bus;
			buf[5] = 2;
			buf.writeUInt16LE(2, 6);
			buf.writeUInt32LE(seq, 8);
			buf.writeUInt32LE(episode, 12);
			buf.writeFloatLE(0.5, 16);
			return buf;
		};
		// Bus 2 and bus 252 (Discord+share) generated before the
		// flip are dropped+counted; Master-only 253 flows.
		priv.handlePcmChunk(frame(2, 1));
		priv.handlePcmChunk(frame(252, 1));
		priv.handlePcmChunk(frame(253, 2));
		expect(shareFrames).toBe(0);
		expect(discordFrames).toBe(1);
		expect(engine.getSuppressionState()).toMatchObject({
			shareDirectPcmDroppedEvents: 1,
			discordSharePcmDroppedEvents: 1,
		});
		// Partial report does not clear the blocked state or
		// refresh it; it is counted as incomplete.
		const before = engine.getSuppressionState();
		priv.applyEngineEvent(
			parseEngineEvent(JSON.stringify({type: 'suppression-state', suppressedSourceIds: []})),
		);
		const after = engine.getSuppressionState();
		expect(after?.audioShareProofCode).toBe('designated-is-default');
		expect(after?.atMs).toBe(before?.atMs);
		expect(after?.suppressionIncompleteReportsDiscarded).toBe(1);
		// Counter regression with a newer seq is stale evidence:
		// discarded whole, counters never fold/double-count.
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...completeBlocked,
					suppressionReportSeq: 5,
					audioShareProofEvaluations: 1,
					audioShareProofCode: 'proven',
					audioShareProofReason: '',
					audioShareProofShareable: true,
					audioShareDirectLive: true,
					audioShareCaptureLive: true,
					audioShareSeparationProven: true,
					audioShareCaptureEstablished: true,
					audioShareSendGate: 'live',
					audioShareSendGateLive: true,
					audioShareSpawnAttempts: 2,
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			audioShareProofEvaluations: 3,
			suppressionStaleReportsDiscarded: 1,
		});
		engine.shutdownNow();
	});

	it('rejects contradictory suppression tuples and counter relations whole', () => {
		const complete = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 3,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		expect(suppressionSnapshotComplete(complete)).toBe(true);
		for (const patch of [
			// Both direct tracks / suppressed+live / unwanted live.
			{screenShareDirect: true},
			{audioShareSuppressed: true},
			{audioShareWanted: false},
			// Duplicate ids, stopping without live capture.
			{suppressedSourceIds: ['input-1', 'input-1']},
			{audioShareCaptureLive: false, audioShareCaptureStopping: true, audioShareDirectLive: false},
			// Counter relations: failures>attempts, resumed>blocked,
			// evaluations<blocked+resumed, episode imbalance.
			{audioShareSpawnFailures: 6},
			{audioShareProofResumedEvents: 3},
			{audioShareProofEvaluations: 2},
			{suppressionStartedEvents: 1},
			// Reasonless blocked verdict.
			{audioShareProofShareable: false, audioShareProofCode: 'playback-explicit', audioShareDirectLive: false},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		// A stop in progress is complete evidence, not a
		// contradiction: blocked + capture live + stopping +
		// direct not live is exactly the unproven-stop state.
		expect(
			suppressionSnapshotComplete({
				...complete,
				audioShareDirectLive: false,
				audioShareCaptureStopping: true,
				audioShareSeparationProven: false,
				audioShareSendGate: 'established-without-proven',
				audioShareSendGateLive: false,
				audioShareProofShareable: false,
				audioShareProofCode: 'designated-is-default',
				audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
				// Engine-real stop snapshot: direct already out
				// of the mix, so no excluded ids and verdict
				// none (stopping is not direct-in-force).
				suppressedSourceIds: [],
				suppressedRoutes: 0,
				suppressedPeakDb: -120,
				suppressedEpisodePeakDb: -120,
				suppressionVerdict: 'none',
				suppressionReason: 'no-direct-suppression',
				suppressionStartedEvents: 1,
				suppressionReleasedEvents: 1,
			}),
		).toBe(true);
		// Closed code/reason sets and counter relations the
		// engine maintains by construction.
		for (const patch of [
			{audioShareProofCode: 'banana', audioShareProofShareable: false, audioShareProofReason: 'x', audioShareDirectLive: false, audioShareCaptureLive: false},
			{audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。'},
			// Blocked beside unwanted / screen-priority: the
			// engine clears evaluated verdicts to not-evaluated.
			{audioShareWanted: false, audioShareDirectLive: false, audioShareCaptureLive: false, audioShareProofShareable: false, audioShareProofCode: 'designated-is-default', audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。'},
			{screenShareDirect: true, audioShareDirectLive: false, audioShareCaptureLive: false, audioShareProofShareable: false, audioShareProofCode: 'designated-is-default', audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。'},
			// Structural wearing signal evidence; unproven
			// beside ids + direct; verdict/reason mismatch.
			{suppressionVerdict: 'structural', suppressionReason: 'same-output-excluded-structural'},
			{suppressionVerdict: 'unproven', suppressionReason: 'direct-identity-incomplete'},
			{suppressionReason: 'no-direct-suppression'},
			// Stops subset of attempts; episode covers
			// blocked+resumed; current verdict counted.
			{audioShareProofStopEvents: 6},
			{audioShareProofEpisode: 2},
			{audioShareProofShareable: false, audioShareProofCode: 'proof-stale', audioShareProofReason: '期限切れ', audioShareProofStaleEvents: 0, audioShareDirectLive: false, audioShareCaptureLive: false, suppressedSourceIds: [], suppressedRoutes: 0, suppressedPeakDb: -120, suppressedEpisodePeakDb: -120, suppressionVerdict: 'none', suppressionReason: 'no-direct-suppression', suppressionStartedEvents: 1},
			{audioShareProofShareable: false, audioShareProofCode: 'designated-is-default', audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。', audioShareProofBlockedEvents: 0, audioShareProofResumedEvents: 0, audioShareDirectLive: false, audioShareCaptureLive: false, suppressedSourceIds: [], suppressedRoutes: 0, suppressedPeakDb: -120, suppressedEpisodePeakDb: -120, suppressionVerdict: 'none', suppressionReason: 'no-direct-suppression', suppressionStartedEvents: 1},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		// Reconcile: none with an audible peak, structural with
		// both directs, episode below window peak.
		const base = {
			reason: 'x',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [] as string[],
			suppressedRoutes: 0,
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
		};
		expect(reconcileSuppressionVerdict({verdict: 'none', ...base}).verdict).toBe('none');
		expect(
			reconcileSuppressionVerdict({verdict: 'none', ...base, suppressedEpisodePeakDb: -9}).verdict,
		).toBe('unproven');
		expect(
			reconcileSuppressionVerdict({
				verdict: 'signal-proven',
				...base,
				screenShareDirect: true,
				audioShareDirectLive: true,
				suppressedSourceIds: ['input-1'],
				suppressedRoutes: 1,
				suppressedPeakDb: -9,
				suppressedEpisodePeakDb: -20,
			}).verdict,
		).toBe('unproven');
	});

	it('diagnostics snapshot folds proof-stop/episode counters and anchors freshness to emission', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const emittedAtMs = Date.now() - 60_000;
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					type: 'latency-diagnostics',
					tickLateMs: 1,
					captureRingMs: 2,
					captureRingMicMs: 2,
					captureRingInputMs: 0,
					engineProcessMsMax: 1,
					screenShareDirect: false,
					audioShareWanted: true,
					audioShareDirectLive: false,
					audioShareSuppressed: false,
					suppressedSourceIds: [],
					suppressedPeakDb: -120,
					suppressedEpisodePeakDb: -120,
					suppressedRoutes: 0,
					suppressionVerdict: 'none',
					suppressionReason: 'no-direct-suppression',
					suppressionGeneration: 1,
					suppressionReportSeq: 11,
					suppressionStartedEvents: 1,
					suppressionReleasedEvents: 1,
					suppressionUnprovenEvents: 1,
					audioShareProofShareable: false,
					audioShareProofCode: 'designated-is-default',
					audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
					audioShareProofEvaluations: 10,
					audioShareProofBlockedEvents: 2,
					audioShareProofResumedEvents: 1,
					audioShareProofAgeMs: 10,
					audioShareProofStaleEvents: 1,
					audioShareProofGeneration: 2,
					audioShareProofDiscardedEvents: 1,
					audioShareSpawnAttempts: 8,
					audioShareSpawnFailures: 1,
					audioShareCaptureLive: false,
					audioShareCaptureStopping: false,
					audioShareEngineWantedIntent: true,
					audioShareEngineCaptureNeeded: true,
					audioShareSeparationProven: false,
					audioShareCaptureEstablished: false,
					audioShareSendGate: 'neither-proven-nor-established',
					audioShareSendGateLive: false,
					audioShareProofStopEvents: 7,
					audioShareProofEpisode: 11,
					suppressionReportEmittedAtMs: emittedAtMs,
				}),
			),
		);
		// Proof-stop/episode/suppression counters arrive via
		// diagnostics alone (lost suppression-state event), and
		// the minute-old emission reads stale, not fresh.
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofStopEvents: 7,
			audioShareProofEpisode: 11,
			suppressionStartedEvents: 1,
			suppressionStale: true,
			atMs: emittedAtMs,
		});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			audioShareProofStopEvents: 7,
			audioShareProofEpisode: 11,
			suppressionStartedEvents: 1,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 1,
		});
		engine.shutdownNow();
	});

	it('counts Master bus-1 parser drops (non-stereo, duplicate seq), never silent', () => {
		let masterFrames = 0;
		const engine = new StudioEngine({onMasterPcm: () => { masterFrames += 1; }});
		const priv = engine as unknown as {handlePcmChunk: (chunk: Buffer) => void};
		const frame = (seq: number, channels = 2): Buffer => {
			const buf = Buffer.alloc(16 + 2 * channels * 4);
			buf.write('FXP2', 0, 'ascii');
			buf[4] = 1;
			buf[5] = channels;
			buf.writeUInt16LE(2, 6);
			buf.writeUInt32LE(seq, 8);
			buf.writeUInt32LE(0, 12);
			return buf;
		};
		priv.handlePcmChunk(frame(1));
		priv.handlePcmChunk(frame(1)); // duplicate seq
		priv.handlePcmChunk(frame(2, 1)); // non-stereo
		priv.handlePcmChunk(frame(2));
		expect(masterFrames).toBe(2);
		expect(engine.getMasterPcmDroppedFrames()).toBe(2);
		engine.shutdownNow();
	});

	it('forwards share PCM only for the current Proven episode stamp', () => {
		let shareFrames = 0;
		const discord: Array<boolean> = [];
		const engine = new StudioEngine({
			onShareDirectPcm: () => { shareFrames += 1; },
			onDiscordPcm: (_samples, containsShare) => { discord.push(containsShare); },
		});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			handlePcmChunk: (chunk: Buffer) => void;
			profile: unknown;
			activity: Record<string, unknown>;
		};
		// Wanted is main's single snapshot (enabled + designated
		// + live surface): without it the transported wanted
		// overwrites to unknown/false and the PCM gate stops.
		priv.profile = {settings: {audioShareEnabled: true, audioShareOutput: {id: 'out-1'}}};
		priv.activity = {...priv.activity, inCall: true};
		const proven = {
			type: 'suppression-state',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: 6,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 10,
			audioShareProofBlockedEvents: 1,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 10,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 2,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 2,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 6,
			suppressionReportEmittedAtMs: Date.now(),
		};
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(proven)));
		const frame = (bus: number, seq: number, episode: number | null, channels = 2): Buffer => {
			const header = episode == null ? 12 : 16;
			const buf = Buffer.alloc(header + 2 * channels * 4);
			buf.write(episode == null ? 'FXP1' : 'FXP2', 0, 'ascii');
			buf[4] = bus;
			buf[5] = channels;
			buf.writeUInt16LE(2, 6);
			buf.writeUInt32LE(seq, 8);
			if (episode != null) buf.writeUInt32LE(episode, 12);
			return buf;
		};
		// Current episode forwards; superseded episode, legacy
		// unstamped, and non-stereo share frames drop+count.
		priv.handlePcmChunk(frame(2, 1, 6));
		priv.handlePcmChunk(frame(2, 2, 5));
		priv.handlePcmChunk(frame(2, 3, null));
		priv.handlePcmChunk(frame(2, 4, 6, 1));
		priv.handlePcmChunk(frame(252, 1, 6));
		priv.handlePcmChunk(frame(252, 2, 5));
		priv.handlePcmChunk(frame(253, 3, 5));
		// Duplicate share seq: dropped and counted, never replayed.
		priv.handlePcmChunk(frame(2, 3, 6));
		expect(shareFrames).toBe(1);
		expect(discord).toEqual([true, false]);
		expect(engine.getSuppressionState()).toMatchObject({
			shareDirectPcmDroppedEvents: 4,
			discordSharePcmDroppedEvents: 1,
		});
		engine.shutdownNow();
	});

	it('downgrades stored Proven on contradictory report, rejects capture/verdict contradictions', () => {
		const complete = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		expect(suppressionSnapshotComplete(complete)).toBe(true);
		for (const patch of [
			// Live capture not stopping under a blocked verdict:
			// the unproven stop escaped.
			{
				audioShareDirectLive: false,
				audioShareProofShareable: false,
				audioShareProofCode: 'designated-is-default',
				audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
				suppressionVerdict: 'none',
				suppressedSourceIds: [],
				suppressedRoutes: 0,
				suppressedPeakDb: -120,
				suppressedEpisodePeakDb: -120,
				suppressionStartedEvents: 1,
			},
			// Verdict word contradicts its evidence.
			{suppressionVerdict: 'none'},
			{suppressedRoutes: 0},
			{suppressedEpisodePeakDb: -80},
			{suppressedPeakDb: -6},
			// Proven beside an unwanted share: stale designation
			// evidence (proof is only evaluated while wanted).
			{audioShareWanted: false, audioShareDirectLive: false, audioShareCaptureLive: false},
			// Evaluated verdict / live capture with zero
			// evaluations / spawn attempts behind it.
			{audioShareProofEvaluations: 0, audioShareProofBlockedEvents: 0, audioShareProofResumedEvents: 0},
			{audioShareSpawnAttempts: 0, audioShareSpawnFailures: 0},
			{suppressionGeneration: 0},
			{suppressionReportSeq: 0},
			// Proof age/code relation.
			{audioShareProofShareable: false, audioShareProofCode: 'not-evaluated', audioShareDirectLive: false, audioShareCaptureLive: false},
			{
				audioShareProofShareable: false,
				audioShareProofCode: 'playback-explicit',
				audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
				audioShareProofAgeMs: null,
				audioShareDirectLive: false,
				audioShareCaptureLive: false,
			},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		// Stored Proven + contradictory newer report: downgrade
		// at once instead of forwarding on the old tuple until
		// the proof-age deadline expires.
		let shareFrames = 0;
		const engine = new StudioEngine({onShareDirectPcm: () => { shareFrames += 1; }});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			handlePcmChunk: (chunk: Buffer, child?: unknown) => void;
			child: unknown;
		};
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify({type: 'suppression-state', ...complete})));
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					type: 'suppression-state',
					...complete,
					suppressionReportSeq: 18,
					suppressionVerdict: 'none',
					suppressionReportEmittedAtMs: Date.now(),
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			audioShareProofShareable: false,
			suppressionVerdict: 'unproven',
			suppressionIncompleteReportsDiscarded: 1,
			audioShareProofGeneration: 7,
		});
		expect(engine.getSuppressionState()?.audioShareCaptureLive).toBeUndefined();
		const frame = Buffer.alloc(16 + 16);
		frame.write('FXP2', 0, 'ascii');
		frame[4] = 2;
		frame[5] = 2;
		frame.writeUInt16LE(2, 6);
		frame.writeUInt32LE(1, 8);
		frame.writeUInt32LE(9, 12);
		priv.handlePcmChunk(frame);
		expect(shareFrames).toBe(0);
		// PCM chunk from a dead engine process drops whole,
		// counted, even with a colliding episode stamp.
		priv.child = {pid: 2};
		priv.handlePcmChunk(frame, {pid: 1});
		expect(engine.getSuppressionState()).toMatchObject({staleEnginePcmChunksDropped: 1});
		priv.child = null;
		engine.shutdownNow();
	});

	it('discards emitted-time regression and generation advance without episode advance', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const emittedAtMs = Date.now();
		const proven = {
			type: 'suppression-state',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: 6,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 10,
			audioShareProofBlockedEvents: 1,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 10,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 2,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 2,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 6,
			suppressionReportEmittedAtMs: emittedAtMs,
		};
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(proven)));
		// Newer seq, older emission stamp: stale ordering, and
		// newer contradictory evidence downgrades the stored
		// Proven at once instead of forwarding on it until the
		// proof-age deadline expires.
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...proven,
					suppressionReportSeq: 7,
					suppressionReportEmittedAtMs: emittedAtMs - 1000,
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			audioShareProofShareable: false,
			suppressionReportSeq: 6,
			suppressionStaleReportsDiscarded: 1,
		});
		// Identity generation advances, episode does not: old
		// episode frames must not ride the new designation.
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...proven,
					suppressionReportSeq: 8,
					audioShareProofGeneration: 3,
					suppressionReportEmittedAtMs: Date.now(),
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		engine.shutdownNow();
	});

	it('duplicate seq with different content and code flip without episode downgrade Proven', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const proven = {
			type: 'suppression-state',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: 6,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 10,
			audioShareProofBlockedEvents: 1,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 10,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 2,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 2,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 6,
			suppressionReportEmittedAtMs: Date.now(),
		};
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(proven)));
		// Identical duplicate seq is a replay: counted stale,
		// but the stored Proven is not downgraded.
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(proven)));
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			suppressionStaleReportsDiscarded: 1,
		});
		// Same seq, blocked content: contradictory evidence
		// under one sequence number downgrades at once.
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...proven,
					audioShareDirectLive: false,
					audioShareCaptureLive: false,
					audioShareSeparationProven: false,
					audioShareCaptureEstablished: false,
					audioShareSendGate: 'neither-proven-nor-established',
					audioShareSendGateLive: false,
					audioShareProofShareable: false,
					audioShareProofCode: 'designated-is-default',
					audioShareProofReason: '選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
					audioShareProofBlockedEvents: 2,
					audioShareProofEpisode: 6,
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			audioShareProofShareable: false,
			suppressionStaleReportsDiscarded: 2,
		});
		engine.shutdownNow();
	});

	it('rejects proof-stale/reason/generation contradictions, seq gaps and future stamps', () => {
		const complete = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12,
			suppressedEpisodePeakDb: -9,
			suppressedRoutes: 1,
			suppressionVerdict: 'signal-proven',
			suppressionReason: 'same-output-excluded-signal',
			suppressionGeneration: 3,
			suppressionReportSeq: 17,
			suppressionStartedEvents: 2,
			suppressionReleasedEvents: 1,
			suppressionUnprovenEvents: 4,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 42,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 80,
			audioShareProofStaleEvents: 3,
			audioShareProofGeneration: 7,
			audioShareProofDiscardedEvents: 1,
			audioShareSpawnAttempts: 6,
			audioShareSpawnFailures: 4,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: Date.now(),
		};
		expect(suppressionSnapshotComplete(complete)).toBe(true);
		const stale = {
			...complete,
			audioShareDirectLive: false,
			audioShareCaptureLive: false,
			suppressedSourceIds: [],
			suppressedRoutes: 0,
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionStartedEvents: 1,
			audioShareProofShareable: false,
			audioShareProofCode: 'proof-stale',
			audioShareProofReason:
				'音声共有の分離証明が期限切れのため直接音声共有を停止しました。再証明でき次第、自動で再開します。',
			audioShareProofAgeMs: 1001,
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'neither-proven-nor-established',
			audioShareSendGateLive: false,
		};
		expect(suppressionSnapshotComplete(stale)).toBe(true);
		for (const patch of [
			// Proof-stale beside a measured in-deadline age: the
			// engine would still call that Proven.
			{...stale, audioShareProofAgeMs: 10},
			// Blocked code carrying another code's reason.
			{
				...stale,
				audioShareProofCode: 'designated-is-default',
				audioShareProofAgeMs: 10,
			},
			// Generation/episode ahead of the report seq: each
			// forces an emission that increments seq same tick.
			{suppressionGeneration: 18},
			{audioShareProofEpisode: 18},
		]) {
			expect(suppressionSnapshotComplete({...complete, ...patch})).toBe(false);
		}
		// Wall-clock step back: age is unmeasurable, never 0.
		const provenState = {
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofAgeMs: 10,
			atMs: 10_000,
		};
		expect(withSuppressionFreshness(provenState, 9_999)).toMatchObject({
			suppressionStale: true,
			audioShareProofShareable: false,
			audioShareProofCode: 'proof-stale',
		});
		// Seq continuity: duplicate seq with only the proof
		// age changed is contradictory (not a replay), a
		// forward gap discards and resyncs, a future stamp
		// discards, and the next consecutive report recovers.
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const proven = {
			type: 'suppression-state',
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: 6,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofReason: '',
			audioShareProofEvaluations: 10,
			audioShareProofBlockedEvents: 1,
			audioShareProofResumedEvents: 1,
			audioShareProofAgeMs: 10,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 2,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 2,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareProofStopEvents: 1,
			audioShareProofEpisode: 6,
			suppressionReportEmittedAtMs: Date.now(),
		};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, suppressionReportEmittedAtMs: Date.now(), ...patch}),
				),
			);
		apply({});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		apply({audioShareProofAgeMs: 900});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionStaleReportsDiscarded: 1,
		});
		apply({suppressionReportSeq: 8});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionStaleReportsDiscarded: 2,
		});
		apply({suppressionReportSeq: 9});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		apply({suppressionReportSeq: 10, suppressionReportEmittedAtMs: Date.now() + 1000});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		apply({suppressionReportSeq: 11});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		engine.shutdownNow();
	});

	it('retiring reaped counter is cumulative and stale diagnostics cannot regress counters', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			discardEngineProof: (reason: string) => void;
		};
		const diag = (seq: number, reaped: number, frames: number) => ({
			type: 'latency-diagnostics',
			tickLateMs: 1,
			captureRingMs: 2,
			captureRingMicMs: 2,
			captureRingInputMs: 0,
			engineProcessMsMax: 1,
			fixedCaptureFrames: frames,
			fixedCaptureAgeMs: frames,
			fixedCaptureStalled: frames > 50,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: reaped,
			// Mic/mixer retiring stop pending; no share stop
			// is outstanding (captureStopping false below),
			// so the share pending age is null.
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 40,
			screenShareDirect: false,
			audioShareWanted: false,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			suppressionGeneration: 1,
			suppressionReportSeq: seq,
			suppressionStartedEvents: 0,
			suppressionReleasedEvents: 0,
			suppressionUnprovenEvents: 0,
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofReason: '',
			audioShareProofEvaluations: 0,
			audioShareProofBlockedEvents: 0,
			audioShareProofResumedEvents: 0,
			audioShareProofAgeMs: null,
			audioShareProofStaleEvents: 0,
			audioShareProofGeneration: 0,
			audioShareProofDiscardedEvents: 0,
			audioShareSpawnAttempts: 0,
			audioShareSpawnFailures: 0,
			audioShareCaptureLive: false,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: false,
			audioShareEngineCaptureNeeded: false,
			audioShareSeparationProven: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'share-not-needed',
			audioShareSendGateLive: false,
			audioShareProofStopEvents: 0,
			audioShareProofEpisode: 0,
			suppressionReportEmittedAtMs: Date.now(),
		});
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(diag(1, 3, 100))));
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCaptureReapedEvents: 3,
			fixedCaptureFrames: 100,
			fixedCaptureAgeMs: 100,
			fixedCaptureStalled: true,
			retiringCapturePendingMs: 40,
		});
		// Stale duplicate-seq diagnostics with regressed
		// counters: discarded, counters do not move backwards.
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(diag(1, 1, 5))));
		// Discarded diagnostics move neither counters nor the
		// capture age/stalled latch nor retiring pending age.
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCaptureReapedEvents: 3,
			fixedCaptureFrames: 100,
			fixedCaptureAgeMs: 100,
			fixedCaptureStalled: true,
			retiringCapturePendingMs: 40,
		});
		// Engine generation change folds the raw count; the new
		// process reporting 1 publishes 4, never 1.
		priv.discardEngineProof('test restart');
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify(diag(1, 1, 5))));
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCaptureReapedEvents: 4,
		});
		engine.shutdownNow();
	});

	it('keeps slotId on plain error events when present', () => {
		expect(parseEngineEvent(JSON.stringify({type: 'error', slotId: 's', message: 'm'}))).toEqual({
			type: 'error',
			message: 'm',
			slotId: 's',
		});
	});
});

describe('parseEngineEvent contract preservation', () => {
	it('preserves latency path, gateOpen and in/out dB from the engine', () => {
		const levels = parseEngineEvent(
			JSON.stringify({
				type: 'levels',
				voiceDb: -12,
				liveLeftDb: -9,
				liveRightDb: -10,
				builtinGr: [
					{slotId: 'gate-1', grDb: -3, clip: false, gateOpen: true, inDb: -18.5, outDb: -21.25},
					{slotId: 'comp-1', grDb: -2, clip: true},
				],
			}),
		);
		expect(levels).toMatchObject({
			type: 'levels',
			builtinGr: [
				{slotId: 'gate-1', gateOpen: true, inDb: -18.5, outDb: -21.25},
				{slotId: 'comp-1', clip: true},
			],
		});
		// Absent stays absent: no fabricated gate/meter values.
		if (levels?.type === 'levels') {
			expect(levels.builtinGr?.[1]).not.toHaveProperty('gateOpen');
			expect(levels.builtinGr?.[1]).not.toHaveProperty('inDb');
		}
	});

	it('preserves 1 Hz diagnostics across meter-only levels events', () => {
		const withDiagnostics = mergeLevelsDiagnostics(null, {
			voiceDb: -12,
			liveLeftDb: -9,
			liveRightDb: -10,
			chainSlots: [{slotId: 's1', loaded: true, bypassed: false, failed: false, processed: true, inDb: -18, outDb: -20}],
			tickLateMs: 2.5,
			captureRingMs: 7.5,
			captureRingMicMs: 4,
			captureRingInputMs: 7.5,
			engineProcessMsMax: 1.25,
		});
		const meterOnly = mergeLevelsDiagnostics(withDiagnostics, {
			voiceDb: -6,
			liveLeftDb: -5,
			liveRightDb: -5,
			builtinGr: [{slotId: 'gate-1', grDb: -3, clip: false}],
		});
		expect(meterOnly.voiceDb).toBe(-6);
		expect(meterOnly.chainSlots?.[0]?.slotId).toBe('s1');
		expect(meterOnly.tickLateMs).toBe(2.5);
		expect(meterOnly.captureRingMs).toBe(7.5);
		expect(meterOnly.captureRingMicMs).toBe(4);
		expect(meterOnly.captureRingInputMs).toBe(7.5);
		expect(meterOnly.engineProcessMsMax).toBe(1.25);
		const refreshed = mergeLevelsDiagnostics(meterOnly, {
			voiceDb: -6,
			liveLeftDb: -5,
			liveRightDb: -5,
			chainSlots: [],
			tickLateMs: 0.5,
			captureRingMs: 5,
		});
		expect(refreshed.chainSlots).toEqual([]);
		expect(refreshed.tickLateMs).toBe(0.5);
	});

	it('preserves the plugin path on plugin-loaded', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'plugin-loaded',
					slotId: 'slot-1',
					name: 'Synth EQ',
					classId: 'ABC',
					path: 'C:/VST3/SynthEQ.vst3',
					inputBuses: 1,
					outputBuses: 1,
					inChannels: 2,
					outChannels: 2,
					latencySamples: 64,
					hostContext: 'set',
				}),
			),
		).toMatchObject({type: 'plugin-loaded', path: 'C:/VST3/SynthEQ.vst3', classId: 'ABC'});
	});
});

// Fake engine process: behavior selected by FAKE_ENGINE_MODE, every
// stdin command appended to FAKE_ENGINE_LOG so tests can prove what
// the owner actually sent across respawns.
const FAKE_ENGINE = `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.FAKE_ENGINE_MODE || 'ready-pcm';
const log = process.env.FAKE_ENGINE_LOG;
if (log) { try { fs.appendFileSync(log + '.pids', String(process.pid) + '\\n'); } catch {} }
process.stdin.on('end', () => process.exit(0));
const emit = (obj) => process.stderr.write(JSON.stringify(obj) + '\\n');
let seq = 0;
function pcm() {
	const frames = 480;
	const buf = Buffer.alloc(12 + frames * 2 * 4);
	buf.write('FXP1', 0, 'ascii');
	buf[4] = 1; buf[5] = 2;
	buf.writeUInt16LE(frames, 6);
	buf.writeUInt32LE(seq++, 8);
	process.stdout.write(buf);
}
if (mode !== 'no-ready') emit({type: 'ready', version: 'test', platform: 'test'});
if (mode === 'ready-pcm') setInterval(pcm, 10);
if (mode === 'crash') setTimeout(() => process.exit(3), 150);
if (mode === 'exit-zero') setTimeout(() => process.exit(0), 150);
if (mode === 'error-recover') {
	setTimeout(() => emit({type: 'error', source: 'input-1', message: 'self-capture warning'}), 50);
	setTimeout(() => emit({type: 'capture-recovered', source: 'input-1'}), 400);
}
if (mode === 'fixed-error-recover') {
	// Old device fails, then the rebuilt capture (device
	// change) announces recovery on its first healthy packet.
	setTimeout(() => emit({type: 'error', source: 'voice-mic', message: "capture 'voice-mic' failed (stage=open)"}), 50);
	setTimeout(() => emit({type: 'capture-recovered', source: 'voice-mic'}), 500);
}
let buffer = '';
process.stdin.on('data', (chunk) => {
	buffer += chunk.toString('utf8');
	let at;
	while ((at = buffer.indexOf('\\n')) >= 0) {
		const line = buffer.slice(0, at).trim();
		buffer = buffer.slice(at + 1);
		if (!line) continue;
		if (log) fs.appendFileSync(log, line + '\\n');
		let command;
		try { command = JSON.parse(line); } catch { continue; }
		if (command.type === 'configure') {
			// crash-after-ack: exit only on a reconfigure that
			// arrives after an activity ack was emitted, so the
			// parent establishes gate proof first and then
			// triggers the exit deterministically (no wall-clock
			// race against process start / pipe delivery).
			if (mode === 'crash-after-ack' && globalThis.__activityAcked) process.exit(3);
			const slots = [...(command.profile.voiceFx?.vst3Slots || []), ...(command.profile.masterInserts || [])];
			for (const slot of slots) {
				if (!slot.empty && slot.path && !slot.bypassed) {
					emit({type: 'plugin-loading', slotId: slot.id});
					emit({type: 'plugin-loaded', slotId: slot.id, name: slot.name || 'Fake', classId: slot.classId || '', path: slot.path, inputBuses: 1, outputBuses: 1, inChannels: 2, outChannels: 2, latencySamples: 0, hostContext: 'set'});
				}
			}
		}
		if (command.type === 'open-editor') {
			emit({type: 'editor-opening', slotId: command.slotId});
			if (mode === 'editor-hang') {
				// First attempt hangs in vendor creation (no
				// completion event); the explicit retry opens.
				globalThis.__editorAttempts = (globalThis.__editorAttempts || 0) + 1;
				if (globalThis.__editorAttempts >= 2) emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
			} else if (mode === 'editor-load-slow') {
				// Plug-in load outlasts the editor deadline, then
				// creation starts and completes: the load phase
				// must not fault the editor (its own deadline
				// owns load; creation measures from opening).
				emit({type: 'plugin-loading', slotId: command.slotId});
				setTimeout(() => {
					emit({type: 'plugin-loaded', slotId: command.slotId, name: 'Fake', classId: '', path: '', inputBuses: 1, outputBuses: 1, inChannels: 2, outChannels: 2, latencySamples: 0, hostContext: 'set'});
					emit({type: 'editor-opening', slotId: command.slotId});
					emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
				}, 700);
			} else if (mode === 'editor-slow') {
				// Completes only after the deadline (auth popup).
				setTimeout(() => emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''}), 700);
			} else {
				emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
			}
		}
		if (command.type === 'close-editor') {
			emit({type: 'editor-closed', slotId: command.slotId, x: 1, y: 2});
		}
		if (command.type === 'activity') {
			const ackGate = () => { globalThis.__activityAcked = true; emit({type: 'activity-ack', gateSeq: command.gateSeq, voiceSendMuted: command.voiceSendMuted === true, pushToTalkGated: command.pushToTalkGated === true, masterSendBlocked: command.masterSendBlocked === true, playbackRoute: command.playbackRoute || 'unknown'}); };
			if (mode === 'gate-ack' || !mode.startsWith('gate-')) ackGate();
			else if (mode === 'gate-ack-after-block') {
				if (command.masterSendBlocked === true) globalThis.__gateAckArmed = true;
				if (globalThis.__gateAckArmed) ackGate();
			} else if (mode === 'gate-ack-blocked-only') {
				if (command.masterSendBlocked === true) ackGate();
			} else if (mode === 'gate-ack-stale') {
				// Future/never-sent seq echoing the right values:
				// stale evidence that must never prove the gate.
				emit({type: 'activity-ack', gateSeq: (command.gateSeq || 0) + 1000, voiceSendMuted: command.voiceSendMuted === true, pushToTalkGated: command.pushToTalkGated === true, masterSendBlocked: command.masterSendBlocked === true});
			}
		}
		if (command.type === 'shutdown') {
			// Slow exit: the stopping race window.
			setTimeout(() => process.exit(0), 250);
		}
	}
});
setInterval(() => undefined, 1000);
`;

function profileWithSlot(): StudioProfile {
	const profile = defaultStudioProfile();
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: [
				{
					id: 'slot-1',
					classId: 'ABC',
					name: 'Fake EQ',
					path: 'C:/VST3/FakeEQ.vst3',
					enabled: true,
					bypassed: false,
					stateBase64: null,
				},
			],
		},
	};
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(10);
	}
	throw new Error('waitFor timed out');
}

// Cumulative-wait discipline (06 re-audit): waitFor caps at
// 4 s per call (8 s where stated) and the calls are
// sequential, so a test with several waits has a worst
// named total far above the default 5 s test timeout.
// Every lifecycle test below carries an explicit outer of
// at least its cumulative waitFor+sleep total + 10 s
// margin (minimum 15 s, rounded up to 5 s steps).
describe('StudioEngine lifecycle (fake engine process)', () => {
	const engines: Array<StudioEngine> = [];
	const dirs: Array<string> = [];

	// Windows cannot exec a shebang script, so the fake engine is a
	// .cmd wrapper around the same Node script there; POSIX keeps
	// the executable script. The path is known before the file
	// exists so the spawn-failure test can create it later.
	function fakeEnginePath(dir: string): string {
		return path.join(dir, process.platform === 'win32' ? 'studio-engine.cmd' : 'studio-engine');
	}

	function writeFakeEngine(dir: string): string {
		const binary = fakeEnginePath(dir);
		if (process.platform === 'win32') {
			fs.writeFileSync(path.join(dir, 'fake-engine.cjs'), FAKE_ENGINE);
			fs.writeFileSync(binary, `@echo off\r\n"${process.execPath}" "%~dp0fake-engine.cjs" %*\r\n`);
		} else {
			fs.writeFileSync(binary, FAKE_ENGINE, {mode: 0o755});
		}
		return binary;
	}

	function makeEngine(mode: string, options = {}, callbacks = {}): {engine: StudioEngine; logPath: string} {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-engine-'));
		dirs.push(dir);
		const binary = writeFakeEngine(dir);
		const logPath = path.join(dir, 'commands.log');
		process.env.FLUXER_STUDIO_ENGINE = binary;
		process.env.FAKE_ENGINE_MODE = mode;
		process.env.FAKE_ENGINE_LOG = logPath;
		const engine = new StudioEngine(callbacks, {powerGraceMs: 50, ...options});
		engines.push(engine);
		return {engine, logPath};
	}

	function commands(logPath: string): Array<{type: string; slotId?: string; x?: number; y?: number; alwaysOnTop?: boolean; configureSequence?: number; masterSendBlocked?: boolean; profile?: StudioProfile}> {
		try {
			return fs
				.readFileSync(logPath, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line) as {type: string; slotId?: string; x?: number; y?: number; alwaysOnTop?: boolean; configureSequence?: number; masterSendBlocked?: boolean; profile?: StudioProfile});
		} catch {
			return [];
		}
	}

	afterEach(async () => {
		for (const engine of engines.splice(0)) engine.shutdownNow();
		// Tree-termination proof (.83 orphan lesson): on Windows
		// the spawned child is only the .cmd wrapper, so a kill
		// can orphan the node grandchild, which then keeps pipes
		// and files and pollutes later tests. Every fake engine
		// records its real pid; after shutdown each recorded pid
		// must be gone (tree-killed if it survived), never merely
		// assumed dead. EPERM counts as alive.
		const alive = (pid: number): boolean => {
			try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
		};
		for (const dir of dirs.splice(0)) {
			let pids: Array<number> = [];
			try {
				pids = fs.readFileSync(path.join(dir, 'commands.log.pids'), 'utf8').split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 0);
			} catch { /* engine never spawned */ }
			const deadline = Date.now() + 3000;
			for (const pid of pids) {
				while (alive(pid) && Date.now() < deadline) await sleep(25);
				if (alive(pid)) {
					if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {stdio: 'ignore', timeout: 3_000, killSignal: 'SIGTERM'}); // bounded: hung taskkill must not hang the hook
					else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
					const killDeadline = Date.now() + 3000;
					while (alive(pid) && Date.now() < killDeadline) await sleep(25);
				}
				expect(alive(pid), `fake engine pid ${pid} orphaned`).toBe(false);
			}
			fs.rmSync(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});
		}
		delete process.env.FLUXER_STUDIO_ENGINE;
		delete process.env.FAKE_ENGINE_MODE;
		delete process.env.FAKE_ENGINE_LOG;
		// Cumulative hook arithmetic: per staged dir a 3 s
		// death wait, then per recorded pid a 3 s taskkill
		// cap + 3 s kill wait, all sequential. A crash-
		// budget test records 6+ pids (3 + 6 x 6 = 39 s
		// worst), above the default 10 s hook timeout, so
		// the hook carries an explicit 60 s outer.
	}, 60_000);

	it('holds the engine while an editor is open, past the idle grace', async () => {
		const {engine} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => engine.getStatus().ready);
		// Idle activity with a 50 ms grace must not kill the open editor.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await sleep(400);
		expect(engine.getStatus().running).toBe(true);
		// Closing the editor releases the hold; idle shutdown follows.
		engine.closeEditor('slot-1');
		await waitFor(() => !engine.getStatus().running);
	}, 20_000);

	it('editor-open hang surfaces a named timeout, keeps the engine held, and retry opens', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-hang',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		// Deadline expiry: named failure, not an eternal "opening".
		await waitFor(() =>
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		);
		expect(engine.getStatus().lastError).toContain('editor-open-timeout');
		// Idle activity must not shut the engine down while the
		// (possibly popup-waiting) creation is still in flight.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await sleep(400);
		expect(engine.getStatus().running).toBe(true);
		// Explicit retry is possible and opens; the failure clears.
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		await waitFor(() => engine.getStatus().lastError == null);
	}, 25_000);

	it('late editor-opened after the deadline recovers instead of staying failed', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-slow',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() =>
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		await waitFor(() => engine.getStatus().lastError == null);
		expect(engine.getStatus().running).toBe(true);
	}, 25_000);

	it('slow plug-in load does not consume the editor-creation deadline', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-load-slow',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		expect(
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		).toBe(false);
		expect(engine.getStatus().lastError).toBeNull();
	}, 15_000);

	it('sends the saved per-slot editor position on open-editor', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			settings: {...base.settings, pluginEditorPositions: {'slot-1': {x: -120, y: 340}, other: {x: 1, y: 2}}},
		};
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => commands(logPath).some((command) => command.type === 'open-editor'));
		const open = commands(logPath).find((command) => command.type === 'open-editor');
		expect(open).toMatchObject({slotId: 'slot-1', x: -120, y: 340});
	}, 15_000);

	it('applies an always-on-top toggle to open editors on profile save', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const base = profileWithSlot();
		expect(engine.openEditor('slot-1', base).ok).toBe(true);
		await waitFor(() => commands(logPath).some((command) => command.type === 'open-editor'));
		// Toggling the setting while the editor is open sends the
		// live command; an unchanged save does not resend it.
		const on: StudioProfile = {...base, settings: {...base.settings, pluginEditorAlwaysOnTop: true}};
		engine.configure(on);
		engine.configure(on);
		await waitFor(() => commands(logPath).some((command) => command.type === 'editor-always-on-top'));
		await sleep(100);
		const toggles = commands(logPath).filter((command) => command.type === 'editor-always-on-top');
		expect(toggles).toEqual([{type: 'editor-always-on-top', alwaysOnTop: true}]);
	}, 20_000);

	it('queues an editor open during shutdown and replays it after respawn', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		// Go idle: shutdown is sent after the grace, exit takes 250 ms.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await waitFor(() => commands(logPath).some((command) => command.type === 'shutdown'));
		// Open during the stopping window: queued, not lost, not an error.
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(
			() =>
				engine.getStatus().running &&
				commands(logPath).filter((command) => command.type === 'open-editor').length >= 1,
		);
		await sleep(300);
		expect(engine.getStatus().running).toBe(true);
	}, 25_000);

	it('re-activation during shutdown respawns instead of staying stopped', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		engine.setActivity(IDLE_ACTIVITY, profile);
		await waitFor(() => commands(logPath).some((command) => command.type === 'shutdown'));
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		// A second configure in the log proves a fresh process spawned
		// (the dying one was still reporting ready until it exited).
		await waitFor(
			() => commands(logPath).filter((command) => command.type === 'configure').length >= 2,
		);
		await waitFor(() => engine.getStatus().running && engine.getStatus().ready);
		await sleep(350);
		expect(engine.getStatus().running).toBe(true);
		expect(engine.getStatus().ready).toBe(true);
	}, 30_000);

	it('recovery event clears the sticky engine warning', async () => {
		const {engine} = makeEngine('error-recover');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('self-capture'));
		await waitFor(() => engine.getStatus().lastError == null);
	}, 20_000);

	it('fixed-input capture recovery clears the error and the Master no-send block', async () => {
		const {engine, logPath} = makeEngine('fixed-error-recover');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true, discordSending: true}, profile);
		// Failure: explicit error + Master blocked in the
		// activity sent to the engine (no-send, no bypass).
		await waitFor(() => engine.getFixedInputError() != null);
		await waitFor(() =>
			commands(logPath).some(
				(command) => command.type === 'activity' && command.masterSendBlocked === true,
			),
		);
		// The rebuilt capture's recovery announcement clears
		// both, so the same send resumes without a rejoin.
		await waitFor(() => engine.getFixedInputError() == null);
		await waitFor(() => {
			const activities = commands(logPath).filter((command) => command.type === 'activity');
			return activities.length > 0 && activities[activities.length - 1]?.masterSendBlocked === false;
		});
		expect(engine.getStatus().fixedInputError).toBeNull();
	}, 30_000);

	it('kills and restarts an engine that never becomes ready', async () => {
		const {engine} = makeEngine('no-ready', {startupTimeoutMs: 200, pcmWatchdogMs: 60000});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('ready'));
		// Restart budget/backoff: it keeps retrying while in call.
		await waitFor(() => engine.getStatus().restartCount >= 1);
	}, 20_000);

	it('PCM watchdog restarts a ready engine that emits no audio in call', async () => {
		const {engine} = makeEngine('ready-no-pcm', {startupTimeoutMs: 5000, pcmWatchdogMs: 300});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('PCM watchdog'));
		await waitFor(() => engine.getStatus().restartCount >= 1);
	}, 25_000);

	it('strikes the sole enabled external slot when the engine crashes, then restarts', async () => {
		const strikes: Array<Array<string>> = [];
		const profile = profileWithSlot();
		const {engine} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return {...profile, vst3Blacklist: ['abc|fakeeq.vst3']};
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => strikes.length >= 1);
		expect(strikes[0]).toEqual(['slot-1']);
		await waitFor(() => engine.getStatus().restartCount >= 1);
	}, 20_000);

	it('never strikes when several external slots could have crashed', async () => {
		const strikes: Array<Array<string>> = [];
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
		const {engine} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().restartCount >= 1);
		expect(strikes).toEqual([]);
	}, 15_000);

	it('configure sequence bumps on same-revision drag edits and flush, dedupes identical', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		// Drag tick: same revision, changed content.
		const drag = {...profile, settings: {...profile.settings, voiceGainDb: -3}};
		engine.configure(drag);
		// Flush: revision bump.
		const flushed = {...drag, revision: (drag.revision ?? 0) + 1};
		engine.configure(flushed);
		engine.configure(flushed);
		await sleep(150);
		const seqs = commands(logPath)
			.filter((command) => command.type === 'configure')
			.map((command) => command.configureSequence);
		expect(seqs).toEqual([1, 2, 3]);
	}, 15_000);

	it('clean exit 0 never strikes', async () => {
		const strikes: Array<Array<string>> = [];
		const profile = profileWithSlot();
		const {engine} = makeEngine('exit-zero', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().restartCount >= 1);
		expect(strikes).toEqual([]);
	}, 15_000);

	it('repeated unknown crashes isolate suspects at runtime without blacklist', async () => {
		const strikes: Array<Array<string>> = [];
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
		const {engine, logPath} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().isolatedSlotIds.length === 2, 8000);
		expect(strikes).toEqual([]);
		// Next configure faults both suspects via the runtime
		// blacklist only (track silence, never dry bypass); the
		// profile itself is untouched.
		await waitFor(() =>
			commands(logPath).some(
				(command) =>
					command.type === 'configure' &&
					command.profile?.voiceFx.vst3Slots.every((slot) => !slot.bypassed) &&
					(command.profile?.vst3Blacklist.length ?? 0) >= 2,
			),
		);
		expect(profile.voiceFx.vst3Slots.every((slot) => !slot.bypassed)).toBe(true);
		expect(profile.vst3Blacklist).toEqual([]);
	}, 25_000);

	it('spawn failure retries with backoff and strikes nobody', async () => {
		const strikes: Array<Array<string>> = [];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-engine-missing-'));
		dirs.push(dir);
		const binary = fakeEnginePath(dir);
		process.env.FLUXER_STUDIO_ENGINE = binary;
		process.env.FAKE_ENGINE_MODE = 'ready-pcm';
		process.env.FAKE_ENGINE_LOG = path.join(dir, 'commands.log');
		const engine = new StudioEngine(
			{
				onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
					strikes.push([...slotIds]);
					return null;
				},
			},
			{powerGraceMs: 50, pcmWatchdogMs: 60000},
		);
		engines.push(engine);
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profileWithSlot());
		// Spawn failure is counted separately from the crash
		// restart budget and retries without a budget stop.
		await waitFor(() => engine.getStatus().spawnRetries >= 1);
		expect(engine.getStatus().spawnFailures).toBeGreaterThanOrEqual(1);
		expect(engine.getStatus().restartCount).toBe(0);
		// Binary appears; the scheduled retry (locate cache <= 2 s
		// + backoff) picks it up without user action.
		expect(writeFakeEngine(dir)).toBe(binary);
		await waitFor(() => engine.getStatus().ready, 8000);
		expect(strikes).toEqual([]);
	}, 25_000);

	// Real timers + repeated fake-process spawns: the inner
	// waitFor budget is 15 s, so the test itself needs a
	// larger explicit budget than the default 5 s or CPU
	// load times it out before the waitFor can succeed.
	it('crash restart budget exhaustion retries at capped delay while wanted, never latches dead', async () => {
		const {engine} = makeEngine('crash', {pcmWatchdogMs: 60000, restartMaxDelayMs: 100});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profileWithSlot());
		// Fast budget (5) exhausts, then capped retries continue:
		// a live call must not sit at permanent no-send until rejoin.
		await waitFor(() => engine.getStatus().restartBudgetRetries >= 1, 15000);
		expect(engine.getStatus().restartCount).toBeGreaterThanOrEqual(5);
		expect(engine.getStatus().lastError).toContain('再試行中');
		// And it really respawns after the capped delay.
		await waitFor(() => engine.getStatus().running, 5000);
	}, 30_000);

	it('PCM watchdog does not fire while PCM is flowing', async () => {
		const {engine} = makeEngine('ready-pcm', {startupTimeoutMs: 5000, pcmWatchdogMs: 300});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		await sleep(900);
		expect(engine.getStatus().running).toBe(true);
		expect(engine.getStatus().restartCount).toBe(0);
	}, 15_000);
	it('gate ack counters: engine-stopped attempts resolve exactly once, never residue', async () => {
		const engine = new StudioEngine({});
		const gate = {
			voiceSendMuted: false,
			pushToTalkGated: false,
			masterSendBlocked: false,
			playbackRoute: 'unknown' as const,
		};
		// Stopped + unlatched: accepted, not engine-acked.
		await expect(engine.waitForGateAck(gate, 100)).resolves.toMatchObject({
			ok: true,
			engineAcked: false,
			failed: false,
		});
		const counters = engine.getGateAckSnapshot().counters;
		expect(counters).toMatchObject({attempts: 1, successes: 0, failures: 0, engineStopped: 1});
		expect(counters.attempts).toBe(
			counters.successes +
				counters.failures +
				counters.superseded +
				counters.coalescedReports +
				counters.engineStopped,
		);
	});

	it('gate ack: engine ack proves the desired gate with counters', async () => {
		const {engine} = makeEngine('gate-ack');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			1000,
		);
		expect(ack).toMatchObject({ok: true, engineAcked: true, failed: false});
		expect(ack.counters.attempts).toBeGreaterThanOrEqual(1);
		expect(ack.counters.successes).toBe(1);
		expect(ack.counters.failures).toBe(0);
		expect(engine.getGateAckSnapshot().failed).toBe(false);
	}, 15_000);

	it('gate ack latch: owner self-recovers two-phase after blocked ack, no renderer report needed', async () => {
		const changes: Array<boolean> = [];
		const {engine, logPath} = makeEngine(
			'gate-ack-after-block',
			{gateAckRecoveryTimeoutMs: 1000},
			{onGateAckChange: (snapshot: {failed: boolean}) => changes.push(snapshot.failed)},
		);
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		// Engine never acks the unblocked gate until it has seen
		// the latch block: first attempt times out fail-closed.
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			300,
		);
		expect(ack).toMatchObject({ok: false, engineAcked: false, failed: true});
		expect(ack.counters.failures).toBe(1);
		// Blocked ack triggers owner self-recovery: provisional
		// lift, unblocked activity, its ack counts recovery.
		await waitFor(() => engine.getGateAckSnapshot().failed === false);
		const snapshot = engine.getGateAckSnapshot();
		expect(snapshot.counters.recoveries).toBe(1);
		expect(snapshot.counters.successes).toBeGreaterThanOrEqual(1);
		expect(changes).toEqual([true, false]);
		const blocks = commands(logPath)
			.filter((command) => command.type === 'activity')
			.map((command) => command.masterSendBlocked);
		expect(blocks).toContain(true);
		expect(blocks[blocks.length - 1]).toBe(false);
	}, 20_000);

	it('gate ack latch: blocked-only ack never falsely recovers an unblocked gate', async () => {
		const {engine, logPath} = makeEngine('gate-ack-blocked-only', {
			gateAckRecoveryTimeoutMs: 300,
		});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			300,
		);
		expect(ack.failed).toBe(true);
		// Self-recovery phase 2 (unblocked) is never acked, so
		// the latch re-sets: still explicit no-send, no recovery.
		await sleep(900);
		const snapshot = engine.getGateAckSnapshot();
		expect(snapshot.failed).toBe(true);
		expect(snapshot.counters.recoveries).toBe(0);
		expect(snapshot.counters.failures).toBeGreaterThanOrEqual(2);
		const blocks = commands(logPath)
			.filter((command) => command.type === 'activity')
			.map((command) => command.masterSendBlocked);
		expect(blocks[blocks.length - 1]).toBe(true);
	}, 15_000);

	it('gateSeq regression (renderer reload) never wedges the latest report', async () => {
		const {engine} = makeEngine('gate-ack');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const gate = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown' as const};
		// Pre-reload page reached seq 50; the reloaded page
		// restarts at 1. Main's wait token orders reports, so
		// the regressed seq still proves instead of being
		// superseded forever behind the old high-water mark.
		await expect(engine.waitForGateAck(gate, 1000, () => true, 50)).resolves.toMatchObject({
			ok: true,
			superseded: false,
		});
		const reloaded = await engine.waitForGateAck(gate, 1000, () => true, 1);
		expect(reloaded).toMatchObject({ok: true, engineAcked: true, failed: false, superseded: false});
		expect(reloaded.counters.gateSeqRegressions).toBe(1);
		expect(reloaded.counters.superseded).toBe(0);
	}, 15_000);

	it('stale/future engine ack never proves the gate', async () => {
		const {engine} = makeEngine('gate-ack-stale', {gateAckRecoveryTimeoutMs: 200});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			300,
		);
		expect(ack).toMatchObject({ok: false, engineAcked: false, failed: true});
		expect(ack.counters.successes).toBe(0);
		expect(ack.counters.failures).toBe(1);
		expect(ack.counters.staleEngineAcks).toBeGreaterThanOrEqual(1);
		expect(engine.getGateAckSnapshot().lastEngineAck).toBeNull();
	}, 15_000);

	it('parallel waits: newer wait supersedes a provisional lift, snapshot never claims recovery', async () => {
		const {engine, logPath} = makeEngine('gate-ack-blocked-only', {
			gateAckRecoveryTimeoutMs: 2000,
		});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const gate = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown' as const};
		const latched = await engine.waitForGateAck(gate, 200);
		expect(latched.failed).toBe(true);
		// Wait A enters phase 2 (blocked ack proves responsive,
		// lift is provisional, unblocked ack never arrives).
		// The owner snapshot must still report failed mid-lift.
		const waitA = engine.waitForGateAck(gate, 1500);
		await waitFor(() =>
			commands(logPath).some(
				(command, index, all) =>
					command.type === 'activity' &&
					command.masterSendBlocked === false &&
					all.slice(0, index).some((c) => c.type === 'activity' && c.masterSendBlocked === true),
			),
		);
		expect(engine.getGateAckSnapshot().failed).toBe(true);
		// Wait B (newer report) supersedes A promptly: A rolls
		// its lift back before B runs, B re-proves phase 1 and
		// times out in phase 2, re-latching. Neither claims
		// recovery and B's outcome is not clobbered by A.
		// A DIFFERENT desired gate supersedes (identical churn
		// coalesces into the pending proof instead).
		const waitB = engine.waitForGateAck({...gate, voiceSendMuted: true}, 400);
		// Proof by poll count, not wall-clock elapsed: A must
		// settle as superseded promptly (within a few 50 ms
		// polls), not by waiting out its own 1500 ms budget
		// (~30 polls). The bound is load headroom (settle
		// observation crosses engine IPC, so load can raise
		// the poll count); the cap below is the finite proof
		// that A settles at all.
		let ackASettled = false;
		void waitA.then(
			() => {
				ackASettled = true;
			},
			() => {
				ackASettled = true;
			},
		);
		let settledAtPoll: number | null = null;
		for (let i = 0; i < 80; i++) {
			if (ackASettled) {
				settledAtPoll = i;
				break;
			}
			await sleep(50);
		}
		expect(settledAtPoll).not.toBeNull();
		expect(settledAtPoll).toBeLessThanOrEqual(12);
		const ackA = await waitA;
		expect(ackA).toMatchObject({ok: false, failed: true, superseded: true});
		const ackB = await waitB;
		expect(ackB).toMatchObject({ok: false, failed: true, superseded: false});
		const snapshot = engine.getGateAckSnapshot();
		expect(snapshot.failed).toBe(true);
		expect(snapshot.counters.recoveries).toBe(0);
		expect(snapshot.counters.superseded).toBeGreaterThanOrEqual(1);
		expect(snapshot.counters.provisionalRollbacks).toBeGreaterThanOrEqual(1);
		// (No last-wire assertion: owner self-recovery may
		// legitimately start its own provisional lift right
		// after B re-latches; snapshot.failed above is the
		// proof that no recovery was claimed.)
	}, 20_000);

	it('gate ack latch: engine stop does not clear the latch (no false recovery)', async () => {
		const {engine} = makeEngine('gate-no-ack');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			200,
		);
		expect(ack.failed).toBe(true);
		engine.setActivity(IDLE_ACTIVITY, profile);
		await waitFor(() => !engine.getStatus().running);
		// Stopped engine + set latch: still failed/explicit,
		// never ok-claimed; recovery waits for spawn + ack.
		const stopped = await engine.waitForGateAck(
			{voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'unknown'},
			200,
		);
		expect(stopped).toMatchObject({ok: false, engineAcked: false, failed: true});
		expect(engine.getGateAckSnapshot().counters.recoveries).toBe(0);
		expect(engine.getGateAckSnapshot().counters.engineStopped).toBeGreaterThanOrEqual(1);
	}, 20_000);


	it('gate churn cannot extend the proof epoch: identical coalesces, alternating latches by deadline', async () => {
		const {engine} = makeEngine('gate-no-ack', {gateAckRecoveryTimeoutMs: 200});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true, playbackRoute: 'default'}, profile);
		await waitFor(() => engine.getStatus().ready);
		const gate = {
			voiceSendMuted: false,
			pushToTalkGated: false,
			masterSendBlocked: false,
			playbackRoute: 'default' as const,
		};
		const waits = [engine.waitForGateAck(gate, 300)];
		waits.push(engine.waitForGateAck(gate, 300));
		// Proof by latch order, not wall-clock elapsed: keep
		// alternating churn (100 ms apart, each report asking
		// for a fresh 300 ms) until the fail-closed latch is
		// observed. The epoch anchored by the first report
		// expires 300 ms after it, so the latch must appear
		// after roughly 300/100 = 3 churns. If churn extended
		// the epoch, each report would push the deadline
		// 300 ms past itself and the latch could never appear
		// while churn continues: the loop would run to its
		// cap unlatched and fail here — that cap, not the
		// bound below, is the proof. The bound is load
		// headroom only: latch observation crosses engine
		// IPC, so full-suite CPU load CAN raise the churn
		// count at latch (observed 17 at a 50 ms interval,
		// 2026-12-18 full desktop suite, epoch discipline
		// intact); the 100 ms interval keeps that same delay
		// inside the bound. The old elapsed assert (<900 ms
		// for a nominal 700 ms) measured scheduler speed
		// instead and flaked under load.
		let latchedAtChurn: number | null = null;
		for (let i = 0; i < 24; i++) {
			await sleep(100);
			if (engine.getGateAckSnapshot().failed) {
				latchedAtChurn = i;
				break;
			}
			waits.push(engine.waitForGateAck({...gate, voiceSendMuted: i % 2 === 0}, 300));
		}
		expect(latchedAtChurn).not.toBeNull();
		expect(latchedAtChurn).toBeLessThanOrEqual(12);
		const results = await Promise.all(waits);
		expect(engine.getGateAckSnapshot().failed).toBe(true);
		const counters = engine.getGateAckSnapshot().counters;
		expect(counters.coalescedReports).toBeGreaterThanOrEqual(1);
		expect(counters.deadlineExpirations).toBeGreaterThanOrEqual(1);
		expect(
			results.some(
				(result) =>
					result.failed &&
					!result.superseded &&
					(result.error ?? '').includes('gate-ack-deadline-expired'),
			),
		).toBe(true);
	}, 15_000);

	it('playbackRoute is part of the ack proof: route mismatch never proves', async () => {
		const {engine} = makeEngine('gate-ack');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true, playbackRoute: 'default'}, profile);
		// Ready is not ack proof: establish that the engine
		// actually acked the 'default' route before asking for
		// 'explicit', so the failure below is a proven route
		// mismatch, not merely an ack still in flight (slow
		// runner pipe delivery made lastEngineAck null here).
		await waitFor(
			() =>
				engine.getStatus().ready &&
				engine.getGateAckSnapshot().lastEngineAck?.playbackRoute === 'default',
		);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'explicit'},
			300,
		);
		expect(ack).toMatchObject({ok: false, failed: true});
		expect(engine.getGateAckSnapshot().desired.playbackRoute).toBe('default');
		expect(engine.getGateAckSnapshot().lastEngineAck?.playbackRoute).toBe('default');
	}, 15_000);

	it('engine exit in a live send discards gate proof and latches named no-send', async () => {
		// Capture latch snapshots as they are broadcast: the
		// latch is transient (respawn + owner self-recovery
		// legitimately clears it), so polling the current
		// snapshot can miss the named no-send state entirely.
		const gateSnapshots: Array<{
			failed: boolean;
			lastError: string | null;
			counters: {proofDiscards: number};
			engineGeneration: number;
		}> = [];
		const {engine} = makeEngine(
			'crash-after-ack',
			{pcmWatchdogMs: 60000},
			{
				onGateAckChange: (snapshot: (typeof gateSnapshots)[number]) =>
					gateSnapshots.push(snapshot),
			},
		);
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true, playbackRoute: 'default'}, profile);
		// Establish proof first (ready alone is not proof);
		// the fake exits only on the reconfigure below, never
		// on a wall-clock timer racing proof delivery.
		await waitFor(
			() =>
				engine.getStatus().ready &&
				engine.getGateAckSnapshot().lastEngineAck?.playbackRoute === 'default',
		);
		const ack = await engine.waitForGateAck(
			{voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'default'},
			1000,
		);
		expect(ack.ok).toBe(true);
		engine.configure({...profile, settings: {...profile.settings, masterGainDb: -3}});
		await waitFor(() =>
			gateSnapshots.some(
				(snapshot) =>
					snapshot.failed && (snapshot.lastError ?? '').includes('engine-proof-discarded'),
			),
		);
		const snapshot = gateSnapshots.find(
			(candidate) =>
				candidate.failed && (candidate.lastError ?? '').includes('engine-proof-discarded'),
		)!;
		expect(snapshot.counters.proofDiscards).toBeGreaterThanOrEqual(1);
		expect(snapshot.lastError).toContain('engine-proof-discarded');
		expect(snapshot.engineGeneration).toBeGreaterThanOrEqual(1);
		// The discard counter is cumulative evidence and must
		// survive the respawn/recovery that clears the latch.
		expect(engine.getGateAckSnapshot().counters.proofDiscards).toBeGreaterThanOrEqual(1);
	}, 20_000);

});

describe('identifyCrashCulprit', () => {
	const twoSlots = (): StudioProfile => {
		const base = profileWithSlot();
		return {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
	};
	const state = (over: Partial<Parameters<typeof identifyCrashCulprit>[1]> = {}) => ({
		loadedSlotIds: new Set<string>(),
		loadingSlotIds: new Set<string>(),
		editorOpeningSlotIds: new Set<string>(),
		openEditorSlotIds: new Set<string>(),
		failedSlotIds: new Set<string>(),
		...over,
	});

	it('sole loaded suspect is the culprit; not-loaded is not', () => {
		expect(identifyCrashCulprit(profileWithSlot(), state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: 'slot-1',
			suspects: ['slot-1'],
		});
		expect(identifyCrashCulprit(profileWithSlot(), state()).culprit).toBeNull();
	});

	it('bypassed, blacklisted and failed slots are never suspects', () => {
		const baseBypassed = profileWithSlot();
		const bypassed: StudioProfile = {
			...baseBypassed,
			voiceFx: {
				...baseBypassed.voiceFx,
				vst3Slots: baseBypassed.voiceFx.vst3Slots.map((slot) => ({...slot, bypassed: true})),
			},
		};
		expect(identifyCrashCulprit(bypassed, state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: null,
			suspects: [],
		});
		const blacklisted = {...profileWithSlot(), vst3Blacklist: ['abc|fakeeq.vst3']};
		expect(identifyCrashCulprit(blacklisted, state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: null,
			suspects: [],
		});
		expect(
			identifyCrashCulprit(
				profileWithSlot(),
				state({loadedSlotIds: new Set(['slot-1']), failedSlotIds: new Set(['slot-1'])}),
			).culprit,
		).toBeNull();
	});

	it('single editor-opening / loading breadcrumb identifies among many', () => {
		const profile = twoSlots();
		expect(
			identifyCrashCulprit(
				profile,
				state({
					loadedSlotIds: new Set(['slot-1', 'slot-2']),
					editorOpeningSlotIds: new Set(['slot-2']),
				}),
			).culprit,
		).toBe('slot-2');
		expect(
			identifyCrashCulprit(
				profile,
				state({
					loadedSlotIds: new Set(['slot-1']),
					loadingSlotIds: new Set(['slot-2']),
				}),
			).culprit,
		).toBe('slot-2');
		expect(
			identifyCrashCulprit(profile, state({loadedSlotIds: new Set(['slot-1', 'slot-2'])})),
		).toEqual({culprit: null, suspects: ['slot-1', 'slot-2']});
	});
});

describe('plugin-state capture plumbing', () => {
	it('parses plugin-state and rejects oversize/invalid state', () => {
		expect(
			parseEngineEvent(JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'RlhTMQ=='})),
		).toEqual({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'RlhTMQ=='});
		expect(
			parseEngineEvent(
				JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'A'.repeat(23_000_001)}),
			),
		).toBeNull();
		expect(
			parseEngineEvent(JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: '!!'})),
		).toBeNull();
		expect(parseEngineEvent(JSON.stringify({type: 'plugin-loading', slotId: 'slot-1'}))).toEqual({
			type: 'plugin-loading',
			slotId: 'slot-1',
		});
		expect(parseEngineEvent(JSON.stringify({type: 'editor-opening', slotId: 'slot-1'}))).toEqual({
			type: 'editor-opening',
			slotId: 'slot-1',
		});
	});

	it('merges state into a pending profile copy, no-op when unchanged/invalid', () => {
		const pending = profileWithSlot();
		const merged = mergePluginStateIntoProfile(pending, 'slot-1', 'RlhTMQ==');
		expect(merged?.voiceFx.vst3Slots[0]?.stateBase64).toBe('RlhTMQ==');
		expect(pending.voiceFx.vst3Slots[0]?.stateBase64).toBeNull();
		expect(mergePluginStateIntoProfile(merged!, 'slot-1', 'RlhTMQ==')).toBeNull();
		expect(mergePluginStateIntoProfile(pending, 'missing', 'RlhTMQ==')).toBeNull();
		expect(mergePluginStateIntoProfile(pending, 'slot-1', 'A'.repeat(23_000_001))).toBeNull();
	});
});

describe('batch A: crash isolation is a fault, never dry bypass', () => {
	it('runtime blacklist gains the isolated slot key; saved profile untouched', () => {
		const profile = defaultStudioProfile();
		const strip = profile.strips[0]! as {inserts?: Array<{bypassed: boolean}>};
		strip.inserts = [
			{
				id: 'slot-1',
				name: 'Suspect',
				path: 'C:\\VST3\\Suspect.vst3',
				classId: 'ABC123',
				enabled: true,
				bypassed: false,
			} as never,
		];
		const before = [...profile.vst3Blacklist];
		const runtime = runtimeIsolationBlacklist(profile, new Set(['slot-1']));
		expect(runtime).toContain('ABC123|suspect.vst3');
		expect(profile.vst3Blacklist).toEqual(before);
		expect(strip.inserts[0]!.bypassed).toBe(false);
	});
});

describe('parseEngineEvent activity-ack (gate ack)', () => {
	it('parses the engine gate ack echo', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'activity-ack',
					gateSeq: 7,
					voiceSendMuted: true,
					pushToTalkGated: false,
					masterSendBlocked: true,
					playbackRoute: 'explicit',
				}),
			),
		).toEqual({
			type: 'activity-ack',
			gateSeq: 7,
			voiceSendMuted: true,
			pushToTalkGated: false,
			masterSendBlocked: true,
			playbackRoute: 'explicit',
			// Screen suppression echo defaults when absent
			// (old engine): seq 0, not live, no identity.
			screenSeq: 0,
			liveSharing: false,
			screenShareAudioDirect: false,
			screenShareAudioOutput: null,
		});
	});
});

describe('share proof not-evaluated tracker (main owner)', () => {
	const wantedState = (overrides: Record<string, unknown> = {}) =>
		({
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
			audioShareProofGeneration: 4,
			engineGeneration: 2,
			atMs: 0,
			...overrides,
		}) as never;

	it('measures continuity with no renderer surface watching and counts expiry once', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		tracker.observe(wantedState(), 11_000);
		// Unknown placeholders keep the clock.
		tracker.observe(wantedState({audioShareProofCode: 'suppression-report-incomplete'}), 12_000);
		const expired = tracker.snapshot(12_501);
		expect(expired.ageMs).toBe(2501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		expect(tracker.snapshot(20_000).expiries).toBe(1);
		// Recovery keeps the counter evidence.
		tracker.observe(wantedState({audioShareProofCode: 'proven', audioShareProofShareable: true}), 21_000);
		const recovered = tracker.snapshot(21_000);
		expect(recovered.ageMs).toBeNull();
		expect(recovered.expiries).toBe(1);
		expect(recovered.episodes).toBe(1);
	});

	it('idle never expires; generation churn is capped at twice the deadline', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState({audioShareWanted: false}), 0);
		expect(tracker.snapshot(60_000).expired).toBe(false);
		tracker.observe(wantedState(), 100_000);
		tracker.observe(wantedState({audioShareProofGeneration: 5}), 102_400);
		tracker.observe(wantedState({audioShareProofGeneration: 6}), 104_800);
		const capped = tracker.snapshot(105_001);
		expect(capped.expired).toBe(true);
		expect(capped.expiries).toBe(1);
		expect(capped.episodes).toBe(3);
	});
	it('null and unknown-code idle do not reset or pre-expire the clock', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		// Engine-restart null interlude: unknown, clock kept.
		tracker.observe(null, 11_000);
		const expired = tracker.snapshot(12_501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		// Explicit idle under an unknown placeholder ends it.
		tracker.observe(
			wantedState({audioShareWanted: false, audioShareProofCode: 'engine-proof-discarded'}),
			13_000,
		);
		expect(tracker.snapshot(13_000).ageMs).toBeNull();
		// A fresh wanted episode is not pre-expired by idle time.
		tracker.observe(wantedState(), 60_000);
		const fresh = tracker.snapshot(60_100);
		expect(fresh.ageMs).toBe(100);
		expect(fresh.expired).toBe(false);
		expect(fresh.expiries).toBe(1);
		// Clock skew reads expired, never fresh.
		expect(tracker.snapshot(59_000).expired).toBe(true);
	});

	it('absent wanted keeps the clock; a non-finite clock anchors nothing', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		// Alternating present/absent wanted fields must not
		// reset the deadline (absent is unknown, not idle).
		tracker.observe(wantedState({audioShareWanted: undefined}), 11_000);
		tracker.observe(wantedState(), 11_500);
		tracker.observe(wantedState({audioShareWanted: undefined}), 12_000);
		const expired = tracker.snapshot(12_501);
		expect(expired.ageMs).toBe(2501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		// Explicit idle still ends it.
		tracker.observe(wantedState({audioShareWanted: false}), 13_000);
		expect(tracker.snapshot(13_000).ageMs).toBeNull();
		// A NaN clock starts no episode that can never expire.
		tracker.observe(wantedState(), Number.NaN);
		expect(tracker.snapshot(20_000).ageMs).toBeNull();
		expect(tracker.snapshot(20_000).episodes).toBe(1);
		tracker.observe(wantedState(), 30_000);
		expect(tracker.snapshot(32_501).expired).toBe(true);
	});
});

describe('audit round: main not-evaluated unknown start / id fingerprint', () => {
	const wantedState = (overrides: Record<string, unknown> = {}) =>
		({
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			audioShareProofShareable: false,
			audioShareProofAgeMs: null,
			audioShareProofGeneration: 4,
			engineGeneration: 2,
			atMs: 0,
			...overrides,
		}) as never;

	it('wanted stuck on unknown placeholders starts and expires the episode', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState({audioShareProofCode: 'suppression-report-incomplete'}), 10_000);
		const pending = tracker.snapshot(11_000);
		expect(pending.ageMs).toBe(1_000);
		expect(pending.episodes).toBe(1);
		tracker.observe(wantedState({audioShareProofCode: 'engine-proof-discarded'}), 12_000);
		const expired = tracker.snapshot(12_501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		// Missing code is the same pending state; explicit
		// idle still ends it and recovery keeps counters.
		tracker.observe(wantedState({audioShareWanted: false}), 13_000);
		tracker.observe(wantedState({audioShareProofCode: undefined}), 20_000);
		expect(tracker.snapshot(20_100).ageMs).toBe(100);
		expect(tracker.snapshot(22_501).expiries).toBe(2);
	});

	it('out-of-order observations cannot end, restart or pre-expire the episode', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		// Older idle/evaluated words arriving after a newer
		// pending report are stale evidence: they must not end
		// the episode or count an expiry by clock skew.
		tracker.observe(wantedState({audioShareWanted: false}), 9_000);
		tracker.observe(
			wantedState({audioShareProofCode: 'proven', audioShareProofShareable: true}),
			9_500,
		);
		const kept = tracker.snapshot(11_000);
		expect(kept.ageMs).toBe(1_000);
		expect(kept.episodes).toBe(1);
		expect(kept.expiries).toBe(0);
		// A genuinely newer idle report still ends it.
		tracker.observe(wantedState({audioShareWanted: false}), 11_500);
		expect(tracker.snapshot(11_500).ageMs).toBeNull();
	});

	it('not-evaluated carrying a measured age ends as the blocked contradiction', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		tracker.observe(wantedState({audioShareProofCode: 'not-evaluated', audioShareProofAgeMs: 10}), 11_000);
		const ended = tracker.snapshot(11_000);
		expect(ended.ageMs).toBeNull();
		expect(ended.expiries).toBe(0);
		// The next genuine pending episode is not pre-expired.
		tracker.observe(wantedState({audioShareProofCode: 'not-evaluated'}), 20_000);
		expect(tracker.snapshot(20_100).ageMs).toBe(100);
	});

	it('material key distinguishes comma-bearing excluded ids', () => {
		const base = {
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedPeakDb: -120,
			suppressedRoutes: 1,
			suppressionVerdict: 'structural' as const,
			atMs: 10_000,
		};
		expect(
			suppressionMaterialKeyOf({...base, suppressedSourceIds: ['a,b', 'c']}),
		).not.toBe(suppressionMaterialKeyOf({...base, suppressedSourceIds: ['a', 'b,c']}));
	});
});

describe('audit round: transition counters / retiring tuple / spawn success', () => {
	// Freeze both clocks the engine reads for every test in
	// this describe (timers stay real: setTimeout/setInterval
	// are not faked). The shared fixture reports a fixed
	// proof age (10 ms) while each apply stamps a fresh
	// emission time, so on the real wall clock a later
	// report whose evaluations did not advance reads as
	// proof-age rejuvenation once execution crosses the
	// 10 ms skew allowance in acceptSuppressionReport and
	// is discarded as incomplete instead of accepted. That
	// discard is correct engine discipline; the tuple
	// verdicts under test must not depend on the whole
	// sequence executing inside the allowance. The
	// monotonic clock needs the same freeze: receipt,
	// freshness anchoring and effective-age reads derive
	// from performance.now(), so a real mono clock would
	// still let execution speed move those reads while the
	// wall clock stood still. Faking performance pins
	// performance.now() at its install origin (0) until
	// fake timers are advanced, which these tests never
	// do; setSystemTime moves only the wall clock. Nothing
	// here depends on the absolute mono value: the fixture
	// carries no emitted-mono stamp and the engine compares
	// mono deltas, which stay zero frozen. Same freeze as
	// the main-send-gate contradictory-report test.
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'performance']});
		vi.setSystemTime(1_700_000_000_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	const blockedReason =
		'選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。';
	const proven = {
		type: 'suppression-state',
		screenShareDirect: false,
		audioShareWanted: true,
		audioShareDirectLive: true,
		audioShareSuppressed: false,
		suppressedSourceIds: [] as string[],
		suppressedPeakDb: -120,
		suppressedEpisodePeakDb: -120,
		suppressedRoutes: 0,
		suppressionVerdict: 'none',
		suppressionReason: 'no-direct-suppression',
		suppressionGeneration: 1,
		suppressionReportSeq: 10,
		suppressionStartedEvents: 0,
		suppressionReleasedEvents: 0,
		suppressionUnprovenEvents: 1,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofReason: '',
		audioShareProofEvaluations: 10,
		audioShareProofBlockedEvents: 1,
		audioShareProofResumedEvents: 1,
		audioShareProofAgeMs: 10,
		audioShareProofStaleEvents: 0,
		audioShareProofGeneration: 2,
		audioShareProofDiscardedEvents: 0,
		audioShareSpawnAttempts: 2,
		audioShareSpawnFailures: 0,
		audioShareCaptureLive: true,
		audioShareCaptureStopping: false,
		audioShareEngineWantedIntent: true,
		audioShareEngineCaptureNeeded: true,
		audioShareSeparationProven: true,
		audioShareCaptureEstablished: true,
		audioShareSendGate: 'live',
		audioShareSendGateLive: true,
		audioShareProofStopEvents: 1,
		audioShareProofEpisode: 5,
		suppressionReportEmittedAtMs: Date.now(),
	};
	const blocked = {
		...proven,
		audioShareDirectLive: false,
		audioShareCaptureStopping: true,
		audioShareSeparationProven: false,
		audioShareSendGate: 'established-without-proven',
		audioShareSendGateLive: false,
		audioShareProofShareable: false,
		audioShareProofCode: 'designated-is-default',
		audioShareProofReason: blockedReason,
	};

	it('rejects live capture / proof stops beyond successful spawns', () => {
		expect(suppressionSnapshotComplete(proven)).toBe(true);
		// Every attempt failed, yet a capture claims live.
		expect(
			suppressionSnapshotComplete({...proven, audioShareSpawnFailures: 2}),
		).toBe(false);
		// Two proof-loss stops but only one successful spawn.
		expect(
			suppressionSnapshotComplete({
				...proven,
				audioShareSpawnAttempts: 3,
				audioShareSpawnFailures: 2,
				audioShareProofStopEvents: 2,
			}),
		).toBe(false);
	});

	it('discards proof/verdict flips whose named counter never moved', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, ...patch, suppressionReportEmittedAtMs: Date.now()}),
				),
			);
		apply({});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Blocked flip with blocked/evaluations unchanged:
		// discarded whole and the stored Proven downgrades
		// at once instead of forwarding on the old tuple.
		apply({...blocked, suppressionReportSeq: 11, audioShareProofEpisode: 6});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		// The same flip with its counters moved is accepted.
		apply({
			...blocked,
			suppressionReportSeq: 12,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 11,
			audioShareProofBlockedEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
		});
		// Resume with resumed/evaluations unchanged: the
		// blocked state stays, no fresh Proven is folded.
		apply({
			suppressionReportSeq: 13,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 11,
			audioShareProofBlockedEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			suppressionIncompleteReportsDiscarded: 2,
		});
		apply({
			suppressionReportSeq: 14,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 3,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Unproven verdict entry with the unproven counter
		// unchanged (history alone satisfied the old check).
		// The identity-incomplete flip moves the suppression
		// generation in the engine, as in both reports here.
		apply({
			suppressionReportSeq: 15,
			audioShareProofEpisode: 7,
			suppressionVerdict: 'unproven',
			suppressionReason: 'direct-identity-incomplete',
			suppressionGeneration: 2,
			suppressionStartedEvents: 1,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 3,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 3,
		});
		apply({
			suppressionReportSeq: 16,
			audioShareProofEpisode: 7,
			suppressionVerdict: 'unproven',
			suppressionReason: 'direct-identity-incomplete',
			suppressionGeneration: 2,
			suppressionStartedEvents: 1,
			suppressionUnprovenEvents: 2,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 3,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			suppressionVerdict: 'unproven',
			suppressionUnprovenEvents: 2,
		});
		engine.shutdownNow();
	});

	it('discards capture appearing without a spawn attempt and failures outrunning attempts', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, ...patch, suppressionReportEmittedAtMs: Date.now()}),
				),
			);
		apply({
			...blocked,
			audioShareCaptureLive: false,
			audioShareCaptureStopping: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'neither-proven-nor-established',
			audioShareProofResumedEvents: 0,
			audioShareSpawnFailures: 1,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
		});
		// Capture live again with no new spawn attempt.
		apply({
			suppressionReportSeq: 11,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 11,
			audioShareProofResumedEvents: 1,
			audioShareSpawnFailures: 1,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			suppressionIncompleteReportsDiscarded: 1,
		});
		apply({
			suppressionReportSeq: 12,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 11,
			audioShareProofResumedEvents: 1,
			audioShareSpawnAttempts: 3,
			audioShareSpawnFailures: 1,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Failures +2 on attempts +1: a failure is an attempt.
		apply({
			suppressionReportSeq: 13,
			audioShareProofEpisode: 6,
			audioShareDirectLive: false,
			audioShareCaptureLive: false,
			audioShareCaptureEstablished: false,
			audioShareSendGate: 'proven-without-established',
			audioShareSendGateLive: false,
			audioShareSpawnAttempts: 4,
			audioShareSpawnFailures: 3,
			audioShareProofEvaluations: 11,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 2,
		});
		engine.shutdownNow();
	});

	it('retiring diagnostics tuple must be complete and consistent', () => {
		expect(retiringDiagnosticsConsistent({})).toBe(true);
		expect(
			retiringDiagnosticsConsistent({
				retiringCaptureCount: 1,
				retiringCaptureReapedEvents: 2,
				shareCaptureStopPendingMs: 40,
				retiringCapturePendingMs: 40,
				audioShareCaptureStopping: true,
			}),
		).toBe(true);
		for (const patch of [
			{retiringCaptureCount: 0},
			{shareCaptureStopPendingMs: null},
			{retiringCapturePendingMs: 39},
			{audioShareCaptureStopping: false},
			{retiringCaptureReapedEvents: undefined},
		]) {
			expect(
				retiringDiagnosticsConsistent({
					retiringCaptureCount: 1,
					retiringCaptureReapedEvents: 2,
					shareCaptureStopPendingMs: 40,
					retiringCapturePendingMs: 40,
					audioShareCaptureStopping: true,
					...patch,
				}),
			).toBe(false);
		}
		// A contradictory retiring tuple riding diagnostics
		// discards the whole report and downgrades Proven;
		// a regressing reaped counter does the same and the
		// published join evidence never moves backwards.
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const diag = (patch: Record<string, unknown>) => ({
			...proven,
			type: 'latency-diagnostics',
			tickLateMs: 1,
			captureRingMs: 2,
			captureRingMicMs: 2,
			captureRingInputMs: 0,
			engineProcessMsMax: 1,
			suppressionReportEmittedAtMs: Date.now(),
			...patch,
		});
		priv.applyEngineEvent(parseEngineEvent(JSON.stringify({...proven, suppressionReportEmittedAtMs: Date.now()})));
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify(
					diag({
						suppressionReportSeq: 11,
						retiringCaptureCount: 0,
						retiringCaptureReapedEvents: 0,
						shareCaptureStopPendingMs: null,
						retiringCapturePendingMs: 40,
					}),
				),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify(
					diag({
						suppressionReportSeq: 12,
						retiringCaptureCount: 1,
						retiringCaptureReapedEvents: 1,
						shareCaptureStopPendingMs: null,
						retiringCapturePendingMs: 40,
					}),
				),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCaptureReapedEvents: 1,
			retiringCapturePendingMs: 40,
		});
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify(
					diag({
						suppressionReportSeq: 13,
						retiringCaptureCount: 1,
						retiringCaptureReapedEvents: 0,
						shareCaptureStopPendingMs: null,
						retiringCapturePendingMs: 1040,
					}),
				),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
		});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCaptureReapedEvents: 1,
			retiringCapturePendingMs: 40,
		});
		engine.shutdownNow();
	});

	it('discards proof-age rejuvenation without evaluation and episode jumps no transition produced', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const now = Date.now();
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(parseEngineEvent(JSON.stringify({...proven, ...patch})));
		apply({audioShareProofAgeMs: 300, suppressionReportEmittedAtMs: now - 600});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Emission clock advanced 500 ms, evaluations unmoved,
		// but the proof age only grew 50 ms: fabricated
		// freshness extending the Proven deadline.
		apply({
			suppressionReportSeq: 11,
			audioShareProofAgeMs: 350,
			suppressionReportEmittedAtMs: now - 100,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		// A new evaluation may legitimately reset the age.
		apply({
			suppressionReportSeq: 12,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 11,
			suppressionReportEmittedAtMs: now - 90,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Episode +4 on one evaluation: no verdict/generation
		// transition produced those episodes.
		apply({
			suppressionReportSeq: 13,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 12,
			audioShareProofEpisode: 9,
			suppressionReportEmittedAtMs: now - 80,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 2,
		});
		// Episode +1 funded only by same-verdict
		// re-evaluations (code/generation/transition counters
		// all unmoved) is likewise no transition: discarded.
		apply({
			suppressionReportSeq: 14,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 12,
			audioShareProofEpisode: 6,
			suppressionReportEmittedAtMs: now - 70,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 3,
		});
		apply({
			suppressionReportSeq: 15,
			audioShareProofAgeMs: 10,
			audioShareProofEvaluations: 12,
			audioShareProofEpisode: 5,
			suppressionReportEmittedAtMs: now - 60,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			audioShareProofEpisode: 5,
		});
		engine.shutdownNow();
	});

	it('retiring tuple rejects proof stops beyond reaped joins and malformed values', () => {
		const base = {
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 2,
			shareCaptureStopPendingMs: 40,
			retiringCapturePendingMs: 40,
			audioShareCaptureStopping: true,
		};
		expect(retiringDiagnosticsConsistent({...base, audioShareProofStopEvents: 2})).toBe(true);
		// Proof-loss stops count only from a reap that also
		// counts as a reaped join: 3 stops on 2 joins is stop
		// proof without a join behind it.
		expect(retiringDiagnosticsConsistent({...base, audioShareProofStopEvents: 3})).toBe(false);
		expect(retiringDiagnosticsConsistent({...base, retiringCaptureCount: -1})).toBe(false);
		expect(
			retiringDiagnosticsConsistent({...base, retiringCapturePendingMs: Number.NaN}),
		).toBe(false);
		// Extended retiring tuple (source/no-send/counters):
		// complete tuple accepted, partial or contradictory
		// (source without pending, recovery beyond expiry)
		// rejected.
		const extended = {
			...base,
			retiringCaptureSource: 'voice-mic',
			retiringNoSendSources: ['voice-mic'],
			retiringEpisodeEvents: 2,
			retiringExpiryEvents: 1,
			retiringRecoveryEvents: 1,
			retiringDiscardedEvents: 3,
		};
		expect(retiringDiagnosticsConsistent(extended)).toBe(true);
		expect(
			retiringDiagnosticsConsistent({...extended, retiringDiscardedEvents: undefined}),
		).toBe(false);
		expect(
			retiringDiagnosticsConsistent({...extended, retiringCaptureSource: null}),
		).toBe(false);
		expect(
			retiringDiagnosticsConsistent({...extended, retiringRecoveryEvents: 2}),
		).toBe(false);
	});

	it('rejects live-plus-stops beyond successful spawns and stale beyond evaluations', () => {
		// One successful spawn cannot be both proof-stop
		// counted and the live direct capture.
		expect(
			suppressionSnapshotComplete({
				...proven,
				audioShareSpawnAttempts: 1,
				audioShareProofStopEvents: 1,
			}),
		).toBe(false);
		expect(
			suppressionSnapshotComplete({
				...proven,
				audioShareProofStaleEvents: 11,
			}),
		).toBe(false);
	});

	it('discards direct-live after stopping without a replacement spawn, and proof-stop jumps no reap produced', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, ...patch, suppressionReportEmittedAtMs: Date.now()}),
				),
			);
		const diag = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({
						...proven,
						type: 'latency-diagnostics',
						tickLateMs: 1,
						captureRingMs: 2,
						captureRingMicMs: 2,
						captureRingInputMs: 0,
						engineProcessMsMax: 1,
						suppressionReportEmittedAtMs: Date.now(),
						...patch,
					}),
				),
			);
		apply({});
		// Blocked + stopping: the capture is retiring.
		apply({
			...blocked,
			suppressionReportSeq: 11,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 11,
			audioShareProofBlockedEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			audioShareCaptureStopping: true,
		});
		// Proven + direct-live again with no new spawn
		// attempt: the retiring capture cannot become the
		// direct capture, so this live claim is fabricated.
		apply({
			suppressionReportSeq: 12,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
		});
		// Stored blocked state is untouched; only the
		// discard counter moves.
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			suppressionIncompleteReportsDiscarded: 1,
		});
		apply({
			suppressionReportSeq: 13,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 3,
			audioShareProofStopEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Diagnostics baseline: reaped slack (mic joins)
		// above proof stops.
		diag({
			suppressionReportSeq: 14,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 12,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 3,
			audioShareProofStopEvents: 2,
			retiringCaptureCount: 0,
			retiringCaptureReapedEvents: 5,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: null,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Proof stops +1 while reaped joins unmoved: the
		// stop increment must coincide with a reap, so this
		// spends slack no join produced.
		diag({
			suppressionReportSeq: 15,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 13,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 4,
			audioShareProofStopEvents: 3,
			retiringCaptureCount: 0,
			retiringCaptureReapedEvents: 5,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: null,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 2,
		});
		// Same stop with its reap counted is accepted.
		const diagStamp = Date.now();
		diag({
			suppressionReportEmittedAtMs: diagStamp,
			suppressionReportSeq: 16,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 13,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 4,
			audioShareProofStopEvents: 3,
			retiringCaptureCount: 0,
			retiringCaptureReapedEvents: 6,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: null,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Duplicate seq differing only in retiring evidence
		// is contradictory, not a replay: downgrade.
		diag({
			suppressionReportEmittedAtMs: diagStamp,
			suppressionReportSeq: 16,
			audioShareProofEpisode: 7,
			audioShareProofEvaluations: 13,
			audioShareProofBlockedEvents: 2,
			audioShareProofResumedEvents: 2,
			audioShareSpawnAttempts: 4,
			audioShareProofStopEvents: 3,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 6,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 40,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
		});
		engine.shutdownNow();
	});
});

describe('audit round: main not-evaluated absent-code shareable / null ordering', () => {
	const wantedState = (overrides: Record<string, unknown> = {}) =>
		({
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedRoutes: 0,
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
			audioShareProofGeneration: 4,
			engineGeneration: 2,
			atMs: 0,
			...overrides,
		}) as never;

	it('absent code beside shareable=true keeps the clock (renderer agrees)', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		// Partial tuple: no verdict code, shareable flag set.
		// The renderer treats this as unknown evidence and
		// keeps the episode; main ending it reset the main
		// deadline and split the counter evidence.
		tracker.observe(
			wantedState({audioShareProofCode: undefined, audioShareProofShareable: true}),
			11_000,
		);
		tracker.observe(wantedState(), 11_500);
		const expired = tracker.snapshot(12_501);
		expect(expired.ageMs).toBe(2501);
		expect(expired.expired).toBe(true);
		expect(expired.expiries).toBe(1);
		expect(expired.episodes).toBe(1);
	});

	it('a null observation does not advance the ordering token', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(wantedState(), 10_000);
		// Engine-restart null stamped with wall-clock now,
		// ahead of the next report's emission time: the next
		// report must still apply instead of reading as
		// out-of-order stale evidence.
		tracker.observe(null, 20_000);
		tracker.observe(wantedState({audioShareWanted: false}), 11_000);
		expect(tracker.snapshot(11_000).ageMs).toBeNull();
		const tracker2 = createShareProofNotEvaluatedTracker();
		tracker2.observe(null, 20_000);
		tracker2.observe(wantedState(), 10_000);
		expect(tracker2.snapshot(10_500).ageMs).toBe(500);
		expect(tracker2.snapshot(10_500).episodes).toBe(1);
	});
});

describe('audit round: episode funding / suppression generation / retiring pending anchor', () => {
	// Same clock freeze as the transition-counters describe
	// above, for the same reason: the shared fixture's
	// fixed 10 ms proof age plus a fresh Date.now()
	// emission stamp per apply reads as proof-age
	// rejuvenation past the 10 ms skew allowance, so
	// acceptance would depend on execution speed. Both
	// clocks the engine reads (Date, performance) are
	// frozen; timers stay real, and afterEach restores
	// both clocks via vi.useRealTimers().
	beforeEach(() => {
		vi.useFakeTimers({toFake: ['Date', 'performance']});
		vi.setSystemTime(1_700_000_000_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	const blockedReason =
		'選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。';
	const proven = {
		type: 'suppression-state',
		screenShareDirect: false,
		audioShareWanted: true,
		audioShareDirectLive: true,
		audioShareSuppressed: false,
		suppressedSourceIds: [] as string[],
		suppressedPeakDb: -120,
		suppressedEpisodePeakDb: -120,
		suppressedRoutes: 0,
		suppressionVerdict: 'none',
		suppressionReason: 'no-direct-suppression',
		suppressionGeneration: 1,
		suppressionReportSeq: 10,
		suppressionStartedEvents: 0,
		suppressionReleasedEvents: 0,
		suppressionUnprovenEvents: 1,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofReason: '',
		audioShareProofEvaluations: 10,
		audioShareProofBlockedEvents: 1,
		audioShareProofResumedEvents: 1,
		audioShareProofAgeMs: 10,
		audioShareProofStaleEvents: 0,
		audioShareProofGeneration: 2,
		audioShareProofDiscardedEvents: 0,
		audioShareSpawnAttempts: 2,
		audioShareSpawnFailures: 0,
		audioShareCaptureLive: true,
		audioShareCaptureStopping: false,
		audioShareEngineWantedIntent: true,
		audioShareEngineCaptureNeeded: true,
		audioShareSeparationProven: true,
		audioShareCaptureEstablished: true,
		audioShareSendGate: 'live',
		audioShareSendGateLive: true,
		audioShareProofStopEvents: 1,
		audioShareProofEpisode: 5,
		suppressionReportEmittedAtMs: Date.now(),
	};
	const blocked = {
		...proven,
		audioShareDirectLive: false,
		audioShareCaptureStopping: true,
		audioShareSeparationProven: false,
		audioShareSendGate: 'established-without-proven',
		audioShareSendGateLive: false,
		audioShareProofShareable: false,
		audioShareProofCode: 'designated-is-default',
		audioShareProofReason: blockedReason,
	};
	const make = () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, ...patch, suppressionReportEmittedAtMs: Date.now()}),
				),
			);
		const diag = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({
						...proven,
						type: 'latency-diagnostics',
						tickLateMs: 1,
						captureRingMs: 2,
						captureRingMicMs: 2,
						captureRingInputMs: 0,
						engineProcessMsMax: 1,
						suppressionReportEmittedAtMs: Date.now(),
						...patch,
					}),
				),
			);
		return {engine, apply, diag};
	};

	it('same-verdict re-evaluations and discarded verdicts do not fund an episode jump', () => {
		const {engine, apply} = make();
		apply({});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// One real transition (proven -> blocked, blocked +1)
		// plus ten same-verdict re-evaluations cannot produce
		// four episode advances: re-evaluations that keep the
		// verdict do not bump the episode in the engine.
		apply({
			...blocked,
			suppressionReportSeq: 11,
			audioShareProofEpisode: 9,
			audioShareProofEvaluations: 20,
			audioShareProofBlockedEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		// The same flip with the one episode advance the
		// transition actually produces is accepted.
		apply({
			...blocked,
			suppressionReportSeq: 12,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 20,
			audioShareProofBlockedEvents: 2,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'designated-is-default',
			audioShareProofEpisode: 6,
		});
		engine.shutdownNow();

		// Discarded-verdict churn (watcher verdicts for a dead
		// generation) likewise produces no episode advance
		// while code and proof generation stand still.
		const second = make();
		second.apply({});
		second.apply({
			suppressionReportSeq: 11,
			audioShareProofEpisode: 8,
			audioShareProofEvaluations: 14,
			audioShareProofDiscardedEvents: 5,
		});
		expect(second.engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		second.engine.shutdownNow();
	});

	it('suppression episode churn without a suppression generation advance is contradictory', () => {
		const {engine, apply} = make();
		apply({});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// A suppression episode started and released between
		// reports, yet the suppression generation (identity /
		// route set) never moved: entering and leaving a
		// non-none verdict changes the base key each time, so
		// the counter churn has no transition behind it.
		apply({
			suppressionReportSeq: 11,
			suppressionStartedEvents: 1,
			suppressionReleasedEvents: 1,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		// The same churn with the generation advance the
		// identity flips produce is accepted.
		apply({
			suppressionReportSeq: 12,
			suppressionStartedEvents: 1,
			suppressionReleasedEvents: 1,
			suppressionGeneration: 3,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			suppressionStartedEvents: 1,
			suppressionReleasedEvents: 1,
		});
		engine.shutdownNow();
	});

	it('retiring pending age cannot rejuvenate while no join was reaped', () => {
		const {engine, diag} = make();
		diag({
			suppressionReportSeq: 10,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 1,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 4000,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCapturePendingMs: 4000,
		});
		// Oldest pending stop reads 10 ms one report later with
		// the reaped counter unmoved: the wedged thread did
		// not get younger, and resetting the age evades the
		// unproven-stop deadline evidence. Discard whole and
		// downgrade; published pending evidence stands.
		diag({
			suppressionReportSeq: 11,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 1,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 10,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			suppressionIncompleteReportsDiscarded: 1,
		});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCapturePendingMs: 4000,
			retiringCaptureReapedEvents: 1,
		});
		// Genuine growth of the same pending stop is accepted.
		diag({
			suppressionReportSeq: 12,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 1,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 5000,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCapturePendingMs: 5000,
		});
		// A younger oldest pending after a reaped join is the
		// next-oldest stop surfacing: accepted.
		diag({
			suppressionReportSeq: 13,
			retiringCaptureCount: 1,
			retiringCaptureReapedEvents: 2,
			shareCaptureStopPendingMs: null,
			retiringCapturePendingMs: 100,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			retiringCapturePendingMs: 100,
			retiringCaptureReapedEvents: 2,
		});
		engine.shutdownNow();
	});
});

describe('audit core: wanted single snapshot / initial unknown deadline', () => {
	it('state=null unknown and wanted start named episodes; idle latches; seq orders', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(null, 10_000, {wanted: null, generation: 1, seq: 1, receivedMonoMs: 10_000});
		let snap = tracker.snapshot(12_501);
		expect(snap.wantedState).toBe('unknown');
		expect(snap.expired).toBe(true);
		expect(snap.episodes).toBe(1);
		expect(snap.expiries).toBe(1);
		expect(snap.wantedSeq).toBe(1);
		// Duplicate seq idle cannot end it; newer idle latches.
		tracker.observe(null, 13_000, {wanted: false, generation: 1, seq: 1, receivedMonoMs: 13_000});
		expect(tracker.snapshot(13_000).ageMs).not.toBeNull();
		tracker.observe(null, 13_100, {wanted: false, generation: 1, seq: 2, receivedMonoMs: 13_100});
		expect(tracker.snapshot(13_100).wantedState).toBe('idle');
		tracker.observe(null, 60_000, {wanted: null, generation: 1, seq: 3, receivedMonoMs: 60_000});
		snap = tracker.snapshot(120_000);
		expect(snap.ageMs).toBeNull();
		expect(snap.expiries).toBe(1);
		// Wanted with no report starts a wanted episode.
		tracker.observe(null, 121_000, {wanted: true, generation: 1, seq: 4, receivedMonoMs: 121_000});
		snap = tracker.snapshot(123_501);
		expect(snap.wantedState).toBe('wanted');
		expect(snap.expired).toBe(true);
		expect(snap.episodes).toBe(2);
		expect(snap.expiries).toBe(2);
	});
});

describe('audit residual 5: wanted single-owner transport', () => {
	const engineState = (overrides: Record<string, unknown> = {}) =>
		({
			screenShareDirect: false,
			audioShareWanted: true,
			audioShareDirectLive: true,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'no-direct-suppression',
			audioShareProofShareable: true,
			audioShareProofCode: 'proven',
			audioShareProofAgeMs: 10,
			audioShareCaptureLive: true,
			audioShareCaptureStopping: false,
			audioShareEngineWantedIntent: true,
			audioShareEngineCaptureNeeded: true,
			audioShareSeparationProven: true,
			audioShareCaptureEstablished: true,
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			atMs: 10_000,
			...overrides,
		}) as never;
	const overlay = (wantedState: 'wanted' | 'idle' | 'unknown') => ({
		notEvaluated: {
			ageMs: null,
			episodes: 3,
			expiries: 2,
			expired: false,
			wantedState,
			wantedSeq: 9,
			wantedGeneration: 4,
		},
	});

	it('transported wanted is overwritten by the main snapshot on mismatch', () => {
		// Engine boolean true, main snapshot idle (settings lag /
		// stopped engine serving its last report): idle wins.
		const idle = withSuppressionFreshness(engineState(), 10_100, 0, overlay('idle'));
		expect(idle?.audioShareWanted).toBe(false);
		expect(idle?.audioShareWantedState).toBe('idle');
		expect(audioShareProofProvenState(idle)).toBe(false);
		// Engine boolean false, main snapshot wanted: wanted wins.
		const wanted = withSuppressionFreshness(
			engineState({audioShareWanted: false}),
			10_100,
			0,
			overlay('wanted'),
		);
		expect(wanted?.audioShareWanted).toBe(true);
		expect(wanted?.audioShareWantedState).toBe('wanted');
		expect(audioShareProofProvenState(wanted)).toBe(true);
		// Unknown overwrites fail-closed but stays distinct.
		const unknown = withSuppressionFreshness(engineState(), 10_100, 0, overlay('unknown'));
		expect(unknown?.audioShareWanted).toBe(false);
		expect(unknown?.audioShareWantedState).toBe('unknown');
	});

	it('suppression null still transports the episode and counters', () => {
		const placeholder = withSuppressionFreshness(null, 20_000, 5, {
			incompleteReportsDiscarded: 6,
			notEvaluated: {
				ageMs: 2_600,
				episodes: 1,
				expiries: 1,
				expired: true,
				wantedState: 'wanted',
				wantedSeq: 7,
				wantedGeneration: 2,
			},
		});
		expect(placeholder).toMatchObject({
			audioShareWanted: true,
			audioShareWantedState: 'wanted',
			audioShareWantedSeq: 7,
			audioShareProofCode: 'not-evaluated',
			audioShareNotEvaluatedAgeMs: 2_600,
			audioShareNotEvaluatedEpisodes: 1,
			audioShareNotEvaluatedExpiries: 1,
			suppressionReason: 'suppression-report-missing',
			suppressionIncompleteReportsDiscarded: 6,
		});
		// No engine report: report age unmeasured, never fresh.
		expect(placeholder?.suppressionAgeMs).toBeUndefined();
		expect(audioShareProofProvenState(placeholder)).toBe(false);
	});

	it('old seq from a previous generation cannot end the episode', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(null, 10_000, {wanted: true, generation: 2, seq: 5, receivedMonoMs: 10_000});
		// Held pre-restart idle word: newer generation, older seq.
		tracker.observe(null, 11_000, {wanted: false, generation: 3, seq: 5, receivedMonoMs: 11_000});
		expect(tracker.snapshot(11_000).ageMs).toBe(1_000);
		expect(tracker.snapshot(11_000).wantedState).toBe('wanted');
		tracker.observe(null, 11_500, {wanted: false, generation: 3, seq: 4, receivedMonoMs: 11_500});
		expect(tracker.snapshot(11_500).ageMs).toBe(1_500);
		// Genuinely newer seq idle ends and latches.
		tracker.observe(null, 12_000, {wanted: false, generation: 3, seq: 6, receivedMonoMs: 12_000});
		expect(tracker.snapshot(12_000).ageMs).toBeNull();
		expect(tracker.snapshot(12_000).wantedState).toBe('idle');
	});

	it('evaluated verdict still records the snapshot wanted state', () => {
		const tracker = createShareProofNotEvaluatedTracker();
		tracker.observe(engineState(), 10_000, {
			wanted: true,
			generation: 1,
			seq: 1,
			receivedMonoMs: 10_000,
		});
		expect(tracker.snapshot(10_000).wantedState).toBe('wanted');
		tracker.observe(engineState(), 11_000, {
			wanted: false,
			generation: 1,
			seq: 2,
			receivedMonoMs: 11_000,
		});
		expect(tracker.snapshot(11_000).wantedState).toBe('idle');
	});
});

describe('audioShareEffectiveEnabled = intent && proven (Med-high1)', () => {
	const proven = {
		screenShareDirect: false,
		audioShareWanted: true,
		audioShareDirectLive: true,
		audioShareCaptureLive: true,
		audioShareCaptureStopping: false,
		audioShareSuppressed: false,
		suppressedSourceIds: [] as string[],
		suppressedPeakDb: -120,
		suppressedRoutes: 0,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofAgeMs: 80,
		audioShareEngineWantedIntent: true,
		audioShareEngineCaptureNeeded: true,
		audioShareSeparationProven: true,
		audioShareCaptureEstablished: true,
		audioShareSendGate: 'live' as const,
		audioShareSendGateLive: true,
		atMs: 10_000,
	};

	it('unevaluated intent never reads enabled=true', () => {
		expect(audioShareEffectiveEnabled(true, null)).toBe(false);
		expect(audioShareEffectiveEnabled(true, undefined)).toBe(false);
		expect(
			audioShareEffectiveEnabled(true, {
				...proven,
				audioShareProofShareable: false,
				audioShareProofCode: 'not-evaluated',
				audioShareProofAgeMs: null,
			}),
		).toBe(false);
		// Proven word beside a not-yet-live capture is still
		// unevaluated as a tuple: disabled until capture live.
		expect(
			audioShareEffectiveEnabled(true, {...proven, audioShareCaptureLive: false}),
		).toBe(false);
	});

	it('proven tuple with intent enables; intent off never enables', () => {
		expect(audioShareEffectiveEnabled(true, proven)).toBe(true);
		expect(audioShareEffectiveEnabled(false, proven)).toBe(false);
	});

	it('blocked or stale proof disables despite intent', () => {
		expect(
			audioShareEffectiveEnabled(true, {
				...proven,
				audioShareProofShareable: false,
				audioShareProofCode: 'designated-is-default',
			}),
		).toBe(false);
		expect(
			audioShareEffectiveEnabled(true, {...proven, audioShareProofAgeMs: 5_000}),
		).toBe(false);
		expect(
			audioShareEffectiveEnabled(true, {...proven, audioShareProofShareable: false}),
		).toBe(false);
	});
});

describe('main send gate: engine verdict AND, contradictory tuples rejected', () => {
	afterEach(() => {
		vi.useRealTimers();
	});
	const gateReport = (
		needed: boolean,
		proven: boolean,
		established: boolean,
		gate: string,
	): Record<string, unknown> => {
		const gateLive = gate === 'live';
		return {
			screenShareDirect: false,
			audioShareWanted: needed,
			audioShareEngineWantedIntent: needed,
			audioShareEngineCaptureNeeded: needed,
			audioShareSeparationProven: proven,
			audioShareCaptureEstablished: established,
			audioShareSendGate: gate,
			audioShareSendGateLive: gateLive,
			audioShareDirectLive: gateLive,
			audioShareSuppressed: false,
			audioShareProofShareable: proven,
			audioShareCaptureLive: established,
			audioShareCaptureStopping: false,
		};
	};
	const completeLive: Record<string, unknown> = {
		type: 'suppression-state',
		screenShareDirect: false,
		audioShareWanted: true,
		audioShareDirectLive: true,
		audioShareSuppressed: false,
		suppressedSourceIds: [],
		suppressedPeakDb: -120,
		suppressedEpisodePeakDb: -120,
		suppressedRoutes: 0,
		suppressionVerdict: 'none',
		suppressionReason: 'no-direct-suppression',
		suppressionGeneration: 1,
		suppressionReportSeq: 6,
		suppressionStartedEvents: 0,
		suppressionReleasedEvents: 0,
		suppressionUnprovenEvents: 0,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofReason: '',
		audioShareProofEvaluations: 10,
		audioShareProofBlockedEvents: 1,
		audioShareProofResumedEvents: 1,
		audioShareProofAgeMs: 10,
		audioShareProofStaleEvents: 0,
		audioShareProofGeneration: 2,
		audioShareProofDiscardedEvents: 0,
		audioShareSpawnAttempts: 2,
		audioShareSpawnFailures: 0,
		audioShareCaptureLive: true,
		audioShareCaptureStopping: false,
		audioShareEngineWantedIntent: true,
		audioShareEngineCaptureNeeded: true,
		audioShareSeparationProven: true,
		audioShareCaptureEstablished: true,
		audioShareSendGate: 'live',
		audioShareSendGateLive: true,
		audioShareProofStopEvents: 1,
		audioShareProofEpisode: 6,
		suppressionReportEmittedAtMs: Date.now(),
	};

	it('truth table: only needed && proven && established is live', () => {
		const rows: Array<[boolean, boolean, boolean, string]> = [
			[true, true, true, 'live'],
			[true, true, false, 'proven-without-established'],
			[true, false, true, 'established-without-proven'],
			[true, false, false, 'neither-proven-nor-established'],
			[false, true, true, 'established-without-need'],
			[false, false, true, 'established-without-need'],
			[false, true, false, 'proven-without-need'],
			[false, false, false, 'share-not-needed'],
		];
		for (const [needed, proven, established, gate] of rows) {
			const report = gateReport(needed, proven, established, gate);
			expect(audioShareSendGateRejection(report)).toBeNull();
			const state = {
				...report,
				suppressedSourceIds: [],
				suppressedPeakDb: -120,
				suppressedRoutes: 0,
				audioShareProofCode: proven ? 'proven' : 'not-evaluated',
				audioShareProofAgeMs: proven ? 10 : null,
				atMs: 10_000,
			} as never;
			const live = needed && proven && established;
			expect(audioShareSendGateLiveState(state)).toBe(live);
			expect(audioShareProofProvenState(state)).toBe(live);
			expect(audioShareEffectiveEnabled(true, state)).toBe(live);
			if (!live) {
				expect(report.audioShareSendGateLive).toBe(false);
				expect(report.audioShareDirectLive).toBe(false);
				expect(report.audioShareSuppressed).toBe(false);
			}
		}
		// Screen-direct priority is the one consistent
		// suppressed shape: needed=false, gate rejected,
		// direct-live false, suppression true.
		const suppressed = {
			...gateReport(false, true, false, 'proven-without-need'),
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareEngineWantedIntent: true,
			audioShareSuppressed: true,
		};
		expect(audioShareSendGateRejection(suppressed)).toBeNull();
		expect(audioShareSendGateLiveState(suppressed as never)).toBe(false);
	});

	it('contradictory tuples are named and never complete', () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{audioShareSendGate: undefined}, 'send-gate-missing'],
			[{audioShareSendGateLive: undefined}, 'send-gate-missing'],
			[{audioShareSendGate: 'live-ish'}, 'send-gate-malformed'],
			[{audioShareSendGateLive: 'true'}, 'send-gate-malformed'],
			[{audioShareCaptureEstablished: undefined}, 'send-gate-legs-missing'],
			[{audioShareSeparationProven: 'yes'}, 'send-gate-legs-malformed'],
			[{audioShareSuppressed: undefined}, 'send-gate-tuple-missing'],
			[{audioShareCaptureLive: 'yes'}, 'send-gate-tuple-malformed'],
			[
				{
					audioShareCaptureEstablished: false,
					audioShareCaptureLive: false,
					audioShareSendGate: 'proven-without-established',
					audioShareSendGateLive: true,
				},
				'send-gate-live-mismatch',
			],
			// Proven alone claiming direct-live.
			[
				{
					audioShareCaptureEstablished: false,
					audioShareCaptureLive: false,
					audioShareSendGate: 'proven-without-established',
					audioShareSendGateLive: false,
				},
				'send-gate-direct-live-mismatch',
			],
			// Live verdict word beside a false established leg.
			[{audioShareCaptureEstablished: false}, 'send-gate-legs-mismatch'],
			[{audioShareProofShareable: false}, 'send-gate-proven-mismatch'],
			[{audioShareWanted: false}, 'send-gate-wanted-mismatch'],
			[
				{screenShareDirect: true, audioShareSuppressed: true},
				'send-gate-wanted-mismatch',
			],
			[{audioShareSuppressed: true}, 'send-gate-suppressed-mismatch'],
			[{audioShareCaptureLive: false}, 'send-gate-capture-mismatch'],
			[{audioShareCaptureStopping: true}, 'send-gate-capture-mismatch'],
		];
		expect(suppressionSnapshotComplete(completeLive)).toBe(true);
		for (const [patch, reason] of cases) {
			const report = {...completeLive, ...patch};
			expect(audioShareSendGateRejection(report)).toBe(reason);
			expect(suppressionSnapshotComplete(report)).toBe(false);
		}
	});

	it('counts a contradictory report, falls false, then accepts a consistent rejected gate uncounted', () => {
		// Freeze both clocks the engine reads (timers stay
		// real: setTimeout/setInterval are not faked). The
		// fixture reports a fixed proof age while each apply
		// stamps a fresh emission time, so on the real wall
		// clock the consistent third report reads as proof-age
		// rejuvenation once execution crosses the 10 ms skew
		// allowance in acceptSuppressionReport and is
		// discarded as incomplete instead of accepted. That
		// discard is correct engine discipline; the gate
		// verdict under test must not depend on the whole
		// sequence executing inside the allowance. The
		// monotonic clock needs the same freeze:
		// acceptSuppressionReport stamps receipt,
		// setSuppression anchors freshness, and
		// getSuppressionState derives effective age and the
		// not-evaluated deadline from performance.now(), so a
		// real mono clock would still let execution speed
		// move those reads while the wall clock stood still.
		// Faking performance pins performance.now() at its
		// install origin (0) until fake timers are advanced,
		// which this test never does; setSystemTime below
		// moves only the wall clock and does not shift the
		// fake mono reading. Nothing here depends on the
		// absolute mono value: the fixture carries no
		// emitted-mono stamp and the engine compares mono
		// deltas (anchor vs read), which stay zero frozen.
		// The describe-level afterEach restores both clocks
		// via vi.useRealTimers().
		vi.useFakeTimers({toFake: ['Date', 'performance']});
		vi.setSystemTime(1_700_000_000_000);
		let shareFrames = 0;
		const engine = new StudioEngine({
			onShareDirectPcm: () => {
				shareFrames += 1;
			},
		});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			handlePcmChunk: (chunk: Buffer) => void;
			profile: unknown;
			activity: Record<string, unknown>;
		};
		priv.profile = {settings: {audioShareEnabled: true, audioShareOutput: {id: 'out-1'}}};
		priv.activity = {...priv.activity, inCall: true};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({
						...completeLive,
						...patch,
						suppressionReportEmittedAtMs: Date.now(),
					}),
				),
			);
		const frame = (seq: number): Buffer => {
			const buf = Buffer.alloc(16 + 2 * 2 * 4);
			buf.write('FXP2', 0, 'ascii');
			buf[4] = 2;
			buf[5] = 2;
			buf.writeUInt16LE(2, 6);
			buf.writeUInt32LE(seq, 8);
			buf.writeUInt32LE(6, 12);
			return buf;
		};

		apply({});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareSendGate: 'live',
			audioShareSendGateLive: true,
			audioShareDirectLive: true,
			audioShareSendGateRejectedEvents: 0,
			audioShareSendGateLastRejection: null,
		});
		priv.handlePcmChunk(frame(1));
		expect(shareFrames).toBe(1);

		// Proven alone, but direct-live still claimed.
		apply({
			suppressionReportSeq: 7,
			audioShareCaptureEstablished: false,
			audioShareCaptureLive: false,
			audioShareSendGate: 'proven-without-established',
			audioShareSendGateLive: false,
		});
		const rejected = engine.getSuppressionState();
		expect(rejected).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			audioShareSendGateLive: false,
			audioShareSendGateRejectedEvents: 1,
			audioShareSendGateLastRejection: 'send-gate-direct-live-mismatch',
			suppressionIncompleteReportsDiscarded: 1,
		});
		expect(rejected?.audioShareSendGate).toBeUndefined();
		expect(audioShareProofProvenState(rejected)).toBe(false);
		priv.handlePcmChunk(frame(2));
		expect(shareFrames).toBe(1);
		expect(engine.getSuppressionState()).toMatchObject({shareDirectPcmDroppedEvents: 1});

		// The same rejected gate, consistently reported, is
		// accepted as the named stopped state and does not
		// move the contradiction counter.
		apply({
			suppressionReportSeq: 8,
			audioShareDirectLive: false,
			audioShareCaptureEstablished: false,
			audioShareCaptureLive: false,
			audioShareSendGate: 'proven-without-established',
			audioShareSendGateLive: false,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			audioShareSendGate: 'proven-without-established',
			audioShareSendGateLive: false,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			audioShareSendGateRejectedEvents: 1,
			audioShareSendGateLastRejection: 'send-gate-direct-live-mismatch',
		});
		priv.handlePcmChunk(frame(3));
		expect(shareFrames).toBe(1);
		engine.shutdownNow();
	});

	it('proof expiry and material key carry the gate false side', () => {
		const state = {
			...completeLive,
			suppressionReportEmittedAtMs: undefined,
			atMs: 10_000,
		} as never;
		const expired = withSuppressionFreshness(state, 20_000, 0);
		expect(expired).toMatchObject({
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			audioShareSeparationProven: false,
			audioShareSendGateLive: false,
		});
		expect(expired?.audioShareSendGate).toBeUndefined();
		const base = suppressionMaterialKeyOf(state);
		expect(
			suppressionMaterialKeyOf({
				...(state as Record<string, unknown>),
				audioShareSendGate: 'proven-without-established',
				audioShareSendGateLive: false,
			} as never),
		).not.toBe(base);
		expect(
			suppressionMaterialKeyOf({
				...(state as Record<string, unknown>),
				audioShareSendGateLastRejection: 'send-gate-live-mismatch',
			} as never),
		).not.toBe(base);
	});
});

describe('.94 suppression discard reasons, anchor resync, diag separation', () => {
	const proven = {
		type: 'suppression-state',
		screenShareDirect: false,
		audioShareWanted: true,
		audioShareDirectLive: true,
		audioShareSuppressed: false,
		suppressedSourceIds: [] as string[],
		suppressedPeakDb: -120,
		suppressedEpisodePeakDb: -120,
		suppressedRoutes: 0,
		suppressionVerdict: 'none',
		suppressionReason: 'no-direct-suppression',
		suppressionGeneration: 1,
		suppressionReportSeq: 10,
		suppressionStartedEvents: 0,
		suppressionReleasedEvents: 0,
		suppressionUnprovenEvents: 1,
		audioShareProofShareable: true,
		audioShareProofCode: 'proven',
		audioShareProofReason: '',
		audioShareProofEvaluations: 10,
		audioShareProofBlockedEvents: 1,
		audioShareProofResumedEvents: 1,
		audioShareProofAgeMs: 10,
		audioShareProofStaleEvents: 0,
		audioShareProofGeneration: 2,
		audioShareProofDiscardedEvents: 0,
		audioShareSpawnAttempts: 2,
		audioShareSpawnFailures: 0,
		audioShareCaptureLive: true,
		audioShareCaptureStopping: false,
		audioShareEngineWantedIntent: true,
		audioShareEngineCaptureNeeded: true,
		audioShareSeparationProven: true,
		audioShareCaptureEstablished: true,
		audioShareSendGate: 'live',
		audioShareSendGateLive: true,
		audioShareProofStopEvents: 1,
		audioShareProofEpisode: 5,
	};
	it('unfunded generation advance is reason-counted, resyncs after 3, proof stays fail-closed until a clean report', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		const apply = (patch: Record<string, unknown>) =>
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({...proven, ...patch, suppressionReportEmittedAtMs: Date.now()}),
				),
			);
		apply({});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Engine generation advanced with discarded unmoved
		// (the .94 verdict=None funding gap): discarded with a
		// named reason, never silently.
		for (const seq of [11, 12, 13]) {
			apply({
				suppressionReportSeq: seq,
				audioShareProofGeneration: 3,
				audioShareProofEpisode: 6,
				audioShareProofEvaluations: 11,
			});
		}
		const discarded = engine.getSuppressionState() as unknown as Record<string, unknown>;
		expect(discarded.audioShareProofCode).toBe('suppression-report-incomplete');
		expect(discarded.suppressionDiscardLastReason).toBeTruthy();
		const counts = discarded.suppressionDiscardReasonCounts as Record<string, number>;
		expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(3);
		expect(discarded.suppressionAnchorResyncEvents).toBe(1);
		// Next clean report against the resynced anchor is
		// accepted and proof can be proven again.
		apply({
			suppressionReportSeq: 14,
			audioShareProofGeneration: 3,
			audioShareProofEpisode: 6,
			audioShareProofEvaluations: 12,
		});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		engine.shutdownNow();
	});
	it('latency diagnostics fold while suppression report is discarded (no freeze)', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		priv.applyEngineEvent(
			parseEngineEvent(JSON.stringify({...proven, suppressionReportEmittedAtMs: Date.now()})),
		);
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...proven,
					type: 'latency-diagnostics',
					tickLateMs: 1,
					captureRingMs: 2,
					captureRingMicMs: 2,
					captureRingInputMs: 0,
					engineProcessMsMax: 1,
					suppressionReportSeq: 11,
					audioShareProofGeneration: 3,
					audioShareProofEpisode: 6,
					audioShareProofEvaluations: 11,
					fixedCaptureFrames: 424242,
					busMuted: true,
					additionalSendGainDb: -6,
					discordMasterOnlyFallbackFrames: 77,
					suppressionReportEmittedAtMs: Date.now(),
				}),
			),
		);
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'suppression-report-incomplete',
		});
		expect(engine.getStatus().latencyDiagnostics).toMatchObject({
			fixedCaptureFrames: 424242,
			busMuted: true,
			additionalSendGainDb: -6,
			discordMasterOnlyFallbackFrames: 77,
		});
		engine.shutdownNow();
	});
	it('Bus recent expires past the freshness window; fallback stays with explicit age/stale', () => {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {
			applyEngineEvent: (event: unknown) => void;
			sendDiagFoldMonoMs: number | null;
		};
		priv.applyEngineEvent(
			parseEngineEvent(
				JSON.stringify({
					...proven,
					type: 'latency-diagnostics',
					tickLateMs: 1, captureRingMs: 2, captureRingMicMs: 2,
					captureRingInputMs: 0, engineProcessMsMax: 1,
					fixedSendRecentPeakDb: -9,
					fixedSendRecentWindowMs: 1000,
					additionalSendRecentPeakDb: -12,
					additionalSendRecentWindowMs: 1000,
					additionalSendPeakDb: -3,
					busFaderGainDb: -3,
					discordMasterOnlyFallbackFrames: 77,
					suppressionReportEmittedAtMs: Date.now(),
				}),
			),
		);
		const fresh = engine.getLatencyDiagnostics();
		expect(fresh).toMatchObject({
			fixedSendRecentPeakDb: -9,
			fixedSendRecentWindowMs: 1000,
			additionalSendRecentPeakDb: -12,
			additionalSendRecentWindowMs: 1000,
			additionalSendPeakDb: -3,
			discordMasterOnlyFallbackFrames: 77,
			sendDiagStale: false,
		});
		expect(typeof fresh?.sendDiagAtMs).toBe('number');
		// No fresh fold for >2500 ms: recent (windowed) drops,
		// cumulative fallback remains beside age + stale flag.
		priv.sendDiagFoldMonoMs = performance.now() - 60_000;
		const stale = engine.getLatencyDiagnostics();
		expect(stale?.fixedSendRecentPeakDb).toBeUndefined();
		expect(stale?.fixedSendRecentWindowMs).toBeUndefined();
		// additional recent expires with fixed; cumulative stays.
		expect(stale?.additionalSendRecentPeakDb).toBeUndefined();
		expect(stale?.additionalSendRecentWindowMs).toBeUndefined();
		expect(stale?.additionalSendPeakDb).toBe(-3);
		expect(stale).toMatchObject({
			discordMasterOnlyFallbackFrames: 77,
			sendDiagStale: true,
		});
		expect(stale?.sendDiagAgeMs).toBeGreaterThan(2500);
		engine.shutdownNow();
	});
});
