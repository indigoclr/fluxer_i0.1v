// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: () => undefined, warn: () => undefined, debug: () => undefined}),
}));

import {parseEngineEvent, StudioEngine} from '@electron/main/StudioEngine';

/**
 * Snapshot-entrance clock: with the engine monotonic stamp,
 * no wall-clock gate decides suppression/proof acceptance.
 * A backwards system-clock step used to lock acceptance for
 * the whole step (every later report regressed against the
 * pre-step wall stamp); a forwards step aged a young
 * snapshot stale at receipt. Wall is display only.
 */
describe('suppression snapshot monotonic entrance', () => {
	afterEach(() => vi.restoreAllMocks());

	function harness() {
		const engine = new StudioEngine({});
		const priv = engine as unknown as {applyEngineEvent: (event: unknown) => void};
		let seq = 5;
		let evaluations = 9;
		const apply = (patch: Record<string, unknown>) => {
			seq += 1;
			evaluations += 1;
			priv.applyEngineEvent(
				parseEngineEvent(
					JSON.stringify({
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
						suppressionReportSeq: seq,
						suppressionStartedEvents: 0,
						suppressionReleasedEvents: 0,
						suppressionUnprovenEvents: 0,
						audioShareProofShareable: true,
						audioShareProofCode: 'proven',
						audioShareProofReason: '',
						audioShareProofEvaluations: evaluations,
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
						...patch,
					}),
				),
			);
		};
		return {engine, apply};
	}

	it('wall step backwards 1 h: next mono report accepted fresh, not regression-locked', () => {
		const {engine, apply} = harness();
		apply({suppressionReportEmittedMonoMs: 1_000});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// System clock stepped back an hour between reports:
		// the wall stamp regresses by the whole step.
		apply({
			suppressionReportEmittedMonoMs: 2_000,
			suppressionReportEmittedAtMs: Date.now() - 3_600_000,
		});
		const state = engine.getSuppressionState();
		expect(state).toMatchObject({audioShareProofCode: 'proven', suppressionStale: false});
		expect(state?.suppressionAgeMs ?? Infinity).toBeLessThan(1_000);
		engine.shutdownNow();
	});

	it('wall step forwards 1 h: young mono report neither future-rejected nor aged stale', () => {
		const {engine, apply} = harness();
		apply({suppressionReportEmittedMonoMs: 1_000});
		// Wall stamp an hour in the future (step forwards
		// before emission, main wall read pre-step in the old
		// gate's terms) and then an hour old: mono decides.
		apply({
			suppressionReportEmittedMonoMs: 2_000,
			suppressionReportEmittedAtMs: Date.now() + 3_600_000,
		});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proven',
			suppressionStale: false,
		});
		engine.shutdownNow();
	});

	it('queued snapshot: mono transit calibration ages it stale, wall freshness cannot rescue it', () => {
		let monoNow = 50_000;
		vi.spyOn(performance, 'now').mockImplementation(() => monoNow);
		const {engine, apply} = harness();
		apply({suppressionReportEmittedMonoMs: 1_000});
		expect(engine.getSuppressionState()).toMatchObject({audioShareProofCode: 'proven'});
		// Emitted 1 s after the first, received 10 s later
		// (stalled main loop / full pipe): 9 s of queue delay
		// past the calibrated transit, however fresh the wall
		// stamp looks.
		monoNow += 10_000;
		apply({suppressionReportEmittedMonoMs: 2_000, suppressionReportEmittedAtMs: Date.now()});
		expect(engine.getSuppressionState()).toMatchObject({
			audioShareProofCode: 'proof-stale',
			suppressionStale: true,
		});
		engine.shutdownNow();
	});

	it('mono regression is still contradictory ordering, discarded and downgraded', () => {
		const {engine, apply} = harness();
		apply({suppressionReportEmittedMonoMs: 2_000});
		apply({suppressionReportEmittedMonoMs: 1_000});
		expect(engine.getSuppressionState()?.audioShareProofCode).not.toBe('proven');
		engine.shutdownNow();
	});
});
