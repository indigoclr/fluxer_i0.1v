// SPDX-License-Identifier: AGPL-3.0-or-later
import {readFileSync} from 'node:fs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	installStudioBridgeFakeTime,
	pumpStudioBridgePromise,
	waitForStudioFakeTime,
} from '../../../../test/studio-bridge-fake-time';

const bridgeMock = vi.hoisted(() => ({
	startStudioPcmBridge: vi.fn(),
}));
vi.mock('@app/features/voice/studio/StudioPcmBridge', () => ({
	startStudioPcmBridge: bridgeMock.startStudioPcmBridge,
	studioAudioShareIntentEnabled: (settings: any) =>
		(settings.audioShare?.intentEnabled ?? settings.audioShare?.enabled) === true,
	studioAudioShareEffectiveEnabled: (settings: any) =>
		settings.audioShare?.enabled === true &&
		(settings.audioShare?.intentEnabled ?? settings.audioShare?.enabled) === true,
	studioShareDesignationKey: (settings: any) =>
		[
			(settings.audioShare?.intentEnabled ?? settings.audioShare?.enabled) === true ? '1' : '0',
			settings.audioShare?.outputName?.trim() ?? '',
			settings.audioShare?.outputId ?? '',
			settings.audioShare?.outputGroup ?? '',
			settings.audioShare?.channelPairStart ?? '',
		].join('|'),
	// Real proof evaluation (mirrors StudioPcmBridge): local-egress counters, destination/clock/rendered hops, reset/stale re-baseline. Counters
	// increase with a live unmuted sender, measured-valid
	// rate/jitter, non-silent content (unless gate-closed
	// silence is allowed) and worklet-drawn frames.
	// Real decision-clock age (mirrors StudioPcmBridge).
	studioWorkletReportAgeMs: (worklet: any, wallNowMs: number, monoNowMs?: number | null) => {
		const age = worklet.lastReportMonoMs != null && monoNowMs != null ? monoNowMs - worklet.lastReportMonoMs : wallNowMs - worklet.lastReportAtMs;
		return age < 0 ? Number.POSITIVE_INFINITY : age;
	},
	studioSenderProofAudible: (baseline: any, current: any) =>
		baseline?.content != null &&
		current.content != null &&
		current.content.nonSilentFrames > baseline.content.nonSilentFrames &&
		baseline.worklet != null &&
		current.worklet != null &&
		current.worklet.drawnNonSilentFrames > baseline.worklet.drawnNonSilentFrames &&
		current.worklet.renderedAudibleFrames > baseline.worklet.renderedAudibleFrames,
	evaluateStudioSenderProof: (baseline: any, current: any, options?: {allowSilence?: boolean; requireAudible?: boolean}) => {
		const fail = (reason: string) => ({advanced: false, reason});
		const rebaseline = (reason: string) => ({advanced: false, reason, rebaseline: true});
		if (current.error != null) return fail('sender-proof-error');
		if (!current.publicationPresent || !current.senderPresent) return fail('sender-missing');
		if (current.publicationMuted !== false) return fail('sender-muted');
		if (current.senderTrackState !== 'live') return fail('sender-track-ended');
		if (current.trackEnabled !== true) return fail('sender-track-disabled');
		if (current.destinationTrackState !== 'live') return fail('destination-track-ended');
		if (current.destinationTrackMuted !== false) return fail('destination-track-muted');
		if (current.contextSampleRate !== 48000) return fail('context-sample-rate-mismatch');
		if (current.contextState !== 'running') return fail('context-not-running');
		if (baseline == null) return fail('sender-baseline-missing');
		if (baseline.contextCurrentTimeSec != null && current.contextCurrentTimeSec != null) {
			if (current.contextCurrentTimeSec < baseline.contextCurrentTimeSec) return rebaseline('context-clock-stalled');
			if (current.contextCurrentTimeSec <= baseline.contextCurrentTimeSec) return fail('context-clock-stalled');
		} else if (current.contextCurrentTimeSec == null) return fail('context-clock-stalled');
		if (baseline.content == null || current.content == null) return fail('content-missing');
		if (
			current.content.frames <= baseline.content.frames ||
			current.content.samplesPerChannel - baseline.content.samplesPerChannel < 480 ||
			current.content.lastFrameAtMs <= baseline.content.lastFrameAtMs
		) {
			return fail('content-stalled');
		}
		if (current.content.nonFiniteSamples > baseline.content.nonFiniteSamples) {
			return fail('content-invalid');
		}
		if (current.content.rateValid == null) return fail('pcm-rate-unmeasured');
		if (current.content.rateValid === false) return fail('pcm-rate-invalid');
		if (current.content.jitterValid == null) return fail('pcm-jitter-unmeasured');
		if (current.content.jitterValid === false) return fail('pcm-jitter-invalid');
		if (options?.requireAudible === true && current.content.nonSilentFrames <= baseline.content.nonSilentFrames) {
			return fail('content-silent');
		}
		if (baseline.worklet != null && current.worklet != null && (current.worklet.drawnFrames < baseline.worklet.drawnFrames || current.worklet.renderedFrames < baseline.worklet.renderedFrames || current.worklet.processFrames < baseline.worklet.processFrames)) return rebaseline('worklet-counters-reset');
		if (
			baseline.worklet == null ||
			current.worklet == null ||
			current.atMs - current.worklet.lastReportAtMs > 750 ||
			current.worklet.drawnFrames - baseline.worklet.drawnFrames < 480
		) {
			return fail('worklet-not-drawing');
		}
		if (current.worklet.renderedFrames - baseline.worklet.renderedFrames < 480) return fail('worklet-not-rendering');
		if (
			(current.content.nonSilentFrames > baseline.content.nonSilentFrames || options?.requireAudible === true) &&
			current.worklet.drawnNonSilentFrames <= baseline.worklet.drawnNonSilentFrames
		) {
			return fail('worklet-content-silent');
		}
		if ((current.content.nonSilentFrames > baseline.content.nonSilentFrames || options?.requireAudible === true) && current.worklet.renderedAudibleFrames <= baseline.worklet.renderedAudibleFrames) return fail('worklet-rendered-silent');
		if ((baseline.localEgressBytesSent != null && current.localEgressBytesSent != null && current.localEgressBytesSent < baseline.localEgressBytesSent) || (baseline.localEgressPacketsSent != null && current.localEgressPacketsSent != null && current.localEgressPacketsSent < baseline.localEgressPacketsSent) || (baseline.localEgressStatsTimestampMs != null && current.localEgressStatsTimestampMs != null && current.localEgressStatsTimestampMs < baseline.localEgressStatsTimestampMs)) return rebaseline('sender-counters-reset');
		if (current.localEgressStatsAgeMs == null || current.localEgressStatsAgeMs > 2000 || (baseline.localEgressStatsTimestampMs != null && current.localEgressStatsTimestampMs != null && current.localEgressStatsTimestampMs <= baseline.localEgressStatsTimestampMs)) return rebaseline('sender-stats-stale');
		const advanced =
			(baseline.localEgressBytesSent != null && current.localEgressBytesSent != null && current.localEgressBytesSent > baseline.localEgressBytesSent) ||
			(baseline.localEgressPacketsSent != null && current.localEgressPacketsSent != null && current.localEgressPacketsSent > baseline.localEgressPacketsSent);
		return advanced ? {advanced: true, reason: 'sender-proven'} : fail('sender-counters-stalled');
	},
}));
vi.mock('@app/features/voice/studio/FixedInputVolume', () => ({
	ensureFixedTrackInputVolumeMigrated: async () => undefined,
}));
vi.mock('@app/features/voice/studio/MicDeviceSync', () => ({
	getStandardMicSyncState: () => ({unresolved: false, message: null}),
	onStandardMicSyncChange: () => () => undefined,
	verifyStandardMicSync: async () => ({unresolved: false, message: null}),
}));
vi.mock('@app/features/voice/studio/StudioLocalMonitor', () => ({
	ensureStudioLocalMonitor: () => undefined,
}));
import {reportMasterSendBlocked, reportStudioVoiceGate} from '@app/features/voice/engine/StudioVoiceGate';
import {
	createVoiceConnectionSnapshot,
	transitionVoiceConnectionSnapshot,
} from '@app/features/voice/engine/VoiceConnectionStateMachine';
import {
	evaluateStudioGateOpenAudibleProof,
	evaluateStudioShareDirectProof,
	getStudioBridgeReconcileCounters,
	getStudioMasterActivationCounters,
	getStudioMasterGateOpenProofCounters,
	getStudioShareDirectState,
	getStudioShareActivationCounters,
	getStudioVoiceSendState,
	getStudioVoiceHopCounters,
	shouldStudioSelfRecover,
	shouldStudioForceBridgeRestart,
	isStudioUnpublishedTickEligible,
	nextStudioUnpublishedTicks,
	nextStudioUnpublishedTickState,
	studioVoiceGateSendGuardReason,
	studioForceBridgeRestartIntervalMs,
	STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS,
	STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES,
	STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS,
	STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS,
	studioBridgeNotWantedReason,
	STUDIO_SELF_RECOVERY_INTERVAL_MS,
	isStudioSendActiveRetryBlocked,
	STUDIO_SEND_ACTIVE_MAX_FAILURES,
	studioSendActiveRetryDelayMs,
	isStandardVoiceSendActive,
	isStudioVoiceSendActive,
	armStudioExplicitJoinOrigin,
	ensureStudioRoomConnected,
	notifyStudioRoomConnected,
	onStudioVoiceSendChange,
	notifyStudioRoomDisconnected,
	notifyStudioPcmClaimExplicitRecovery,
	reportStudioScreenShareIntent,
	clearStudioScreenShareReport,
	getStudioScreenShareReportState,
	studioBridgeKey,
	studioBridgeRetryDelayMs,
	withStudioBridgeTimeout,
	evaluateStudioActivityClaimReply,
	shouldStudioReleaseOrphan,
	STUDIO_ORPHAN_BIND_DEADLINE_MS,
	rearmStudioBridgeImportTimersForTest,
} from './StudioBridgeLifecycle';

/**
 * Decision clock is monotonic (performance.now): fake
 * timers must advance it with the timers, and start it
 * away from 0 so the 0 = never sentinel stays distinct
 * (fake performance starts at exactly 0).
 */
function fakeDecisionTimers(): void {
	installStudioBridgeFakeTime();
}

/**
 * Fake-time waitFor: every timer these tests wait on is a
 * product decision timer (100 ms sender-proof poll, 250 ms
 * watchdog, retry/backoff/lease intervals) over in-memory
 * mocks — no real I/O — so the budget is nominal product
 * time, immune to runner CPU starvation (the real-time
 * vi.waitFor budgets here flaked under parallel load while
 * passing alone). Failure carries the send/share state.
 */
function waitForState(assertion: () => void, options?: {timeout?: number}): Promise<void> {
	return waitForStudioFakeTime(assertion, {
		...options,
		state: () => ({send: getStudioVoiceSendState(), share: getStudioShareDirectState()}),
	});
}

describe('studioBridgeKey (restart identity)', () => {
	const base = {
		audioShare: {
			enabled: true,
			destination: 'fluxer' as const,
			trackName: 'Share',
			outputName: 'IF Loopback',
			outputId: '{if-1}',
			outputGroup: 'capture',
			channelPairStart: 0,
		},
	};
	it('same shape keeps the same key (no mid-call restart)', () => {
		expect(studioBridgeKey(base)).toBe(studioBridgeKey(structuredClone(base)));
	});
	it('proof/intent flips are NOT in the key (no bridge restart, Master never drops)', () => {
		expect(studioBridgeKey({...base, masterRouted: false})).toBe(studioBridgeKey(base));
		expect(studioBridgeKey({...base, screenShareAudioDirect: true})).toBe(studioBridgeKey(base));
		const otherPair = structuredClone(base);
		otherPair.audioShare.channelPairStart = 2;
		expect(studioBridgeKey(otherPair)).toBe(studioBridgeKey(base));
		const otherDevice = structuredClone(base);
		otherDevice.audioShare.outputId = '{if-2}'; // same display name
		expect(studioBridgeKey(otherDevice)).toBe(studioBridgeKey(base));
		const otherGroup = structuredClone(base);
		otherGroup.audioShare.outputGroup = 'render-loopback';
		expect(studioBridgeKey(otherGroup)).toBe(studioBridgeKey(base));
		const disabled = structuredClone(base);
		disabled.audioShare.enabled = false;
		expect(studioBridgeKey(disabled)).toBe(studioBridgeKey(base));
	});
	it('publish-options shape is in the key (bitrate/preset restart only)', () => {
		expect(studioBridgeKey({...base, audioBitrateKbps: 128})).not.toBe(studioBridgeKey(base));
		expect(studioBridgeKey({...base, musicPreset: 'music'})).not.toBe(studioBridgeKey(base));
	});
});

describe('bridge retry backoff', () => {
	it('backs off 1s/2s/4s/8s capped at 15s', () => {
		expect([0, 1, 2, 3, 4, 10].map(studioBridgeRetryDelayMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
	});
});

describe('bridge start/stop timeout', () => {
	it('rejects a hung operation and stops a late resolve', async () => {
		fakeDecisionTimers();
		try {
			let lateStopped = false;
			let resolveLate: (value: {stop: () => Promise<void>}) => void = () => undefined;
			const hung = new Promise<{stop: () => Promise<void>}>((resolve) => {
				resolveLate = resolve;
			});
			const assertion = expect(withStudioBridgeTimeout(hung, 10, 'start', (late) => void late.stop())).rejects.toThrow('timed out');
			await vi.advanceTimersByTimeAsync(10);
			await assertion;
			resolveLate({
				stop: async () => {
					lateStopped = true;
				},
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(lateStopped).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('direct share proof (bus 2, independent of Master)', () => {
	const base = {
		wanted: true,
		screenShareDirect: false,
		published: true,
		pcmAgeMs: 10,
		senderAdvancedAgeMs: 100,
		provingAgeMs: 500,
	};
	it('proves only with fresh PCM and advancing sender counters', () => {
		expect(evaluateStudioShareDirectProof(base)).toEqual({
			mode: 'proven',
			reason: 'share-sender-proven',
		});
		// Published but 0-byte / never-advancing sender: failed
		// after the deadline, never claimed as sharing.
		expect(
			evaluateStudioShareDirectProof({
				...base,
				senderAdvancedAgeMs: null,
				provingAgeMs: 2_501,
			}),
		).toEqual({mode: 'failed', reason: 'share-sender-unproven'});
		expect(evaluateStudioShareDirectProof({...base, senderAdvancedAgeMs: null})).toEqual({
			mode: 'proving',
			reason: 'share-sender-waiting',
		});
	});
	it('PCM stall and sender stall are explicit failures with recovery', () => {
		expect(evaluateStudioShareDirectProof({...base, pcmAgeMs: 751})).toEqual({
			mode: 'failed',
			reason: 'share-pcm-stopped',
		});
		expect(evaluateStudioShareDirectProof({...base, senderAdvancedAgeMs: 1_501})).toEqual({
			mode: 'failed',
			reason: 'share-sender-stalled',
		});
		// Fresh PCM + counters advancing again recovers.
		expect(evaluateStudioShareDirectProof(base).mode).toBe('proven');
		expect(evaluateStudioShareDirectProof({...base, pcmAgeMs: null, provingAgeMs: 2_501})).toEqual({
			mode: 'failed',
			reason: 'share-pcm-timeout',
		});
		expect(evaluateStudioShareDirectProof({...base, published: false, provingAgeMs: 2_501})).toEqual({
			mode: 'failed',
			reason: 'share-not-published',
		});
	});
	it('sender abnormality, wrong PCM rate and wrong context rate fail immediately', () => {
		expect(evaluateStudioShareDirectProof({...base, senderAbnormalReason: 'share-sender-muted'})).toEqual({
			mode: 'failed',
			reason: 'share-sender-muted',
		});
		expect(evaluateStudioShareDirectProof({...base, pcmRateValid: false})).toEqual({
			mode: 'failed',
			reason: 'share-pcm-rate-invalid',
		});
		expect(evaluateStudioShareDirectProof({...base, pcmJitterValid: false})).toEqual({
			mode: 'failed',
			reason: 'share-pcm-jitter-invalid',
		});
		// Deadline names the unproven hop, not generic unproven.
		expect(
			evaluateStudioShareDirectProof({
				...base,
				senderAdvancedAgeMs: null,
				provingAgeMs: 2_501,
				contentProofReason: 'content-silent',
			}),
		).toEqual({mode: 'failed', reason: 'share-content-silent'});
		expect(
			evaluateStudioShareDirectProof({
				...base,
				senderAdvancedAgeMs: null,
				provingAgeMs: 2_501,
				contentProofReason: 'worklet-not-drawing',
			}),
		).toEqual({mode: 'failed', reason: 'share-worklet-not-drawing'});
		expect(evaluateStudioShareDirectProof({...base, contextSampleRate: 44100})).toEqual({
			mode: 'failed',
			reason: 'share-context-sample-rate-mismatch',
		});
	});
	it('screen-share direct suppression is named, and unproven suppression fails', () => {
		expect(
			evaluateStudioShareDirectProof({
				...base,
				screenShareDirect: true,
				published: false,
			}),
		).toEqual({mode: 'suppressed', reason: 'screen-share-direct-priority'});
		// Share track still published alongside screen direct:
		// pending inside the deadline, explicit failure after.
		expect(evaluateStudioShareDirectProof({...base, screenShareDirect: true})).toEqual({
			mode: 'proving',
			reason: 'share-suppression-pending',
		});
		expect(
			evaluateStudioShareDirectProof({
				...base,
				screenShareDirect: true,
				provingAgeMs: 2_501,
			}),
		).toEqual({mode: 'failed', reason: 'share-suppression-unproven'});
		expect(evaluateStudioShareDirectProof({...base, wanted: false}).mode).toBe('inactive');
		expect(getStudioShareDirectState().mode).toBe('inactive');
	});
});

describe('gate-open audible re-proof (rendered content, not PCM/drawn alone)', () => {
	const baseline = {
		pcmNonSilentFrames: 100,
		pcmAudibleFrames: 100,
		pcmFrames: 200,
		workletDrawnFrames: 10_000,
		workletDrawnNonSilentFrames: 0,
		workletDrawnAudibleFrames: 0,
		workletRenderedFrames: 10_000,
		workletRenderedAudibleFrames: 0,
		contextCurrentTimeSec: 5,
	};
	const worklet = (over: Record<string, number> = {}) => ({
		processFrames: 20_000,
		drawnFrames: 10_960,
		drawnNonSilentFrames: 960,
		drawnAudibleFrames: 960,
		renderedFrames: 10_960,
		renderedNonSilentFrames: 960,
		renderedAudibleFrames: 960,
		renderedPeak: 0.5,
		renderedPeakSinceReport: 0.5,
		underrunFrames: 0,
		lastReportAtMs: 5_000,
		...over,
	});
	it('proves only when PCM, drawn and drawn-non-silent all advance', () => {
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				worklet: worklet(),
				nowMs: 5_100,
			}),
		).toEqual({proven: true, quietAlive: false, reason: null});
	});
	it('PCM non-silent with drawn silence is worklet-content-silent', () => {
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				worklet: worklet({drawnNonSilentFrames: 0, drawnAudibleFrames: 0}),
				nowMs: 5_100,
			}),
		).toEqual({proven: false, quietAlive: false, reason: 'master-worklet-content-silent'});
	});
	it('undrawn / stale / unreported worklet is worklet-not-drawing', () => {
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				worklet: worklet({drawnFrames: 10_100}),
				nowMs: 5_100,
			}).reason,
		).toBe('master-worklet-not-drawing');
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				worklet: worklet(),
				nowMs: 5_000 + 751,
			}).reason,
		).toBe('master-worklet-not-drawing');
		expect(
			evaluateStudioGateOpenAudibleProof(
				{...baseline, workletDrawnFrames: null, workletDrawnNonSilentFrames: null},
				{pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150, worklet: worklet(), nowMs: 5_100},
			).reason,
		).toBe('master-worklet-not-drawing');
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				worklet: null,
				nowMs: 5_100,
			}).reason,
		).toBe('master-worklet-not-drawing');
	});
	it('quiet-but-live gate open is not a failure (no 2 s silence fail-closed)', () => {
		// PCM frames advance silent, worklet draws silence:
		// the user is simply not speaking. Audible proof
		// stays pending; the claim must not die at 2 s and
		// then demand speech to recover.
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 100,
				pcmAudibleFrames: 100,
				pcmFrames: 600,
				worklet: worklet({drawnNonSilentFrames: 0, drawnAudibleFrames: 0}),
				nowMs: 5_100,
			}),
		).toEqual({proven: false, quietAlive: true, reason: null});
		// Speech after quiet proves against the same baseline.
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 150,
				pcmFrames: 700,
				worklet: worklet(),
				nowMs: 5_200,
			}).proven,
		).toBe(true);
	});
	it('drawn non-silence rendered inaudible / unrendered / muted destination fail by name', () => {
		const at = {pcmNonSilentFrames: 150, pcmAudibleFrames: 150,
				pcmAudibleFrames: 150, nowMs: 5_100, contextCurrentTimeSec: 5.1};
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet({renderedAudibleFrames: 0})}).reason).toBe('master-worklet-rendered-silent');
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet({renderedFrames: 10_100})}).reason).toBe('master-worklet-not-rendering');
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet(), destinationTrackMuted: true}).reason).toBe('master-destination-track-muted');
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet(), contextState: 'suspended'}).reason).toBe('master-context-not-running');
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet(), contextCurrentTimeSec: 5}).reason).toBe('master-context-clock-stalled');
		expect(evaluateStudioGateOpenAudibleProof(baseline, {...at, worklet: worklet({drawnFrames: 100, renderedFrames: 100})}).reason).toBe('master-worklet-counters-reset');
	});
	it('residue-only PCM names itself and never proves audible', () => {
		// Non-silent frames advance, audible frames do not
		// (peak below -80 dBFS, e.g. -115 dB residue):
		// quiet-alive with the named residue reason.
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 150,
				pcmAudibleFrames: 100,
				pcmFrames: 600,
				worklet: worklet({drawnNonSilentFrames: 960, drawnAudibleFrames: 0, renderedAudibleFrames: 0}),
				nowMs: 5_100,
			}),
		).toEqual({proven: false, quietAlive: true, reason: 'master-content-residue-silent'});
	});
	it('no PCM frame advance at all is content-silent (dead input hop)', () => {
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: 100,
				pcmAudibleFrames: 100,
				pcmFrames: 200,
				worklet: worklet({drawnNonSilentFrames: 0, drawnAudibleFrames: 0}),
				nowMs: 5_100,
			}),
		).toEqual({proven: false, quietAlive: false, reason: 'master-content-silent'});
		expect(
			evaluateStudioGateOpenAudibleProof(baseline, {
				pcmNonSilentFrames: null,
				worklet: worklet(),
				nowMs: 5_100,
			}).reason,
		).toBe('master-content-silent');
	});
});

describe('Gate 1 Master lifecycle', () => {
	it('is explicit no-send when the studio bridge is absent (no raw bypass)', () => {
		notifyStudioRoomConnected({} as never);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'bridge-unavailable'});
		expect(isStandardVoiceSendActive()).toBe(false);
		expect(isStudioVoiceSendActive()).toBe(false);
	});

	it('disconnect is idempotent and clears the send state', () => {
		notifyStudioRoomDisconnected();
		notifyStudioRoomDisconnected();
		expect(getStudioVoiceSendState().mode).toBe('inactive');
		expect(isStandardVoiceSendActive()).toBe(false);
	});
});

describe('batch A: hung initial getState', () => {
	it('times out into explicit unavailable no-send', async () => {
		fakeDecisionTimers();
		try {
			(globalThis as Record<string, unknown>).window = {
				fluxerStudioPcm: {
					getState: () => new Promise(() => undefined),
					onState: () => () => undefined,
				},
			};
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'bridge-state-timeout',
			});
			expect(isStandardVoiceSendActive()).toBe(false);
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
});

describe('Master unmute failure retry (explicit no-send, no flapping)', () => {
	it('backs off 1s/2s/4s/8s capped at 15s', () => {
		expect([1, 2, 3, 4, 5, 9].map(studioSendActiveRetryDelayMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
	});

	it('blocks re-activation during backoff, but exhaustion never latches forever', () => {
		expect(isStudioSendActiveRetryBlocked({failureCount: 1, retryAtMs: 2000, nowMs: 1999})).toBe(true);
		expect(isStudioSendActiveRetryBlocked({failureCount: 1, retryAtMs: 2000, nowMs: 2000})).toBe(false);
		// Past the cap the delay stays capped, yet once the
		// backoff instant passes a retry may recover: failure
		// count alone must not fix the call in no-send.
		expect(
			isStudioSendActiveRetryBlocked({
				failureCount: STUDIO_SEND_ACTIVE_MAX_FAILURES + 10,
				retryAtMs: 2000,
				nowMs: 1999,
			}),
		).toBe(true);
		expect(
			isStudioSendActiveRetryBlocked({
				failureCount: STUDIO_SEND_ACTIVE_MAX_FAILURES + 10,
				retryAtMs: 2000,
				nowMs: 2000,
			}),
		).toBe(false);
		expect(isStudioSendActiveRetryBlocked({failureCount: 0, retryAtMs: 0, nowMs: 0})).toBe(false);
	});
});

describe('Master claim ordering and parallel unmute latch', () => {
	const state = {
		activity: {inCall: true, liveSharing: false},
		settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}},
	};
	let onState: ((next: typeof state) => void) | null = null;

	function installBridge(
		setSendActive: (active: boolean) => Promise<void>,
		probeBytes: () => number = (() => {
			let bytes = 0;
			return () => (bytes += 100);
		})(),
		options: {
			readonly lastMasterPcmMonoMs?: () => number;
			readonly stop?: () => Promise<void>;
			readonly updateSettings?: (settings: never) => Promise<void>;
		} = {},
	) {
		let contentSeq = 0;
		const content = () => {
			contentSeq += 1;
			return {
				frames: contentSeq,
				samplesPerChannel: contentSeq * 960,
				silentFrames: 0,
				nonSilentFrames: contentSeq,
				lastNonSilentFrameAtMs: Date.now(),
				nonFiniteSamples: 0,
				peak: 0.5,
				lastFrameAtMs: Date.now() + contentSeq,
				maxGapMs: 5,
				gapsOver50Ms: 0,
				lastGapMs: 5,
				invalidJitterGaps: 0,
				jitterValid: true,
				measuredRateHz: 48000,
				rateWindows: 1,
				invalidRateWindows: 0,
				rateValid: true,
				windowCompletedAtMs: Date.now(),
			};
		};
		const handle = {
			stop: options.stop ?? (async () => undefined),
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			lastMasterPcmMonoMs: options.lastMasterPcmMonoMs ?? (() => performance.now()),
			setSendActive,
			updateSettings: options.updateSettings ?? (async () => undefined),
			masterContentCounters: content,
			contextSampleRate: () => 48000,
			contextState: () => 'running',
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				localEgressBytesSent: probeBytes(),
				localEgressPacketsSent: null,
				localEgressStatsTimestampMs: Date.now(),
				localEgressStatsAgeMs: 0,
				atMs: Date.now(),
				contextState: 'running',
				contextSampleRate: 48000,
				contextCurrentTimeSec: Date.now() / 1000,
				destinationTrackState: 'live',
				destinationTrackMuted: false,
				trackEnabled: true,
				content: content(),
				worklet: {
					processFrames: contentSeq * 960,
					drawnFrames: contentSeq * 960,
					drawnNonSilentFrames: contentSeq * 960,
					renderedFrames: contentSeq * 960,
					renderedNonSilentFrames: contentSeq * 960,
					renderedAudibleFrames: contentSeq * 960,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.5,
					underrunFrames: 0,
					lastReportAtMs: Date.now(),
				},
				audioEnergy: null,
				samplesDurationSec: null,
				error: null,
			}),
		};
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockResolvedValue(handle);
		(globalThis as Record<string, unknown>).window = {
			fluxerStudioPcm: {
				getState: async () => state,
				onState: (callback: (next: typeof state) => void) => {
					onState = callback;
					return () => undefined;
				},
			},
		};
		return handle;
	}

	afterEach(() => {
		notifyStudioRoomDisconnected();
		delete (globalThis as Record<string, unknown>).window;
		onState = null;
		vi.useRealTimers();
	});

	it('real LiveKit order: Connected lands before roomReady, and the room holder still starts the bridge once', async () => {
		fakeDecisionTimers();
		// Vendored livekit-client emits RoomEvent.Connected
		// synchronously inside room.connect(); the adapter
		// dispatches connection.roomReady from the connect
		// promise afterwards. Drive the REAL state machine in
		// that order: at Connected time there is no room in
		// connection state, which is exactly why a studio
		// notify gated on connectionState.room never fired on
		// a normal join (no activity, no claim, no bridge, no
		// send track). The room holders (Connected handler's
		// ensureMicrophone, then roomReady) must start it.
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'voiceServer.accepted',
			guildId: 'guild-1',
			channelId: 'channel-1',
			endpoint: 'wss://example.invalid',
			connectionId: 'conn-1',
			isChannelMove: false,
		});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.connected'});
		expect(snapshot.context.connected).toBe(true);
		expect(snapshot.context.room).toBeNull();

		installBridge(async () => undefined);
		const updateActivity = vi.fn(async () => ({}));
		((globalThis as Record<string, any>).window as Record<string, unknown>).fluxerStudio = {updateActivity};
		const localParticipant = {} as never;
		// Explicit user join arms the origin at
		// startConnection; the first room holder consumes it.
		armStudioExplicitJoinOrigin(true);
		// Connected handler holds the room even though state does not.
		expect(ensureStudioRoomConnected(localParticipant, 64000)).toBe(true);
		expect(updateActivity).toHaveBeenCalledWith(
			expect.objectContaining({inCall: true, source: 'voice', explicitOperation: 'voice-join'}),
		);
		await waitForState(() => expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalledTimes(1));
		expect(bridgeMock.startStudioPcmBridge.mock.calls[0]?.[0]).toBe(localParticipant);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));

		// roomReady lands next and ensures again: same
		// participant is already owned, never a restart.
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.roomReady',
			room: {localParticipant},
			attemptId: snapshot.context.connectionAttemptId,
		});
		expect(snapshot.context.room).not.toBeNull();
		expect(ensureStudioRoomConnected(localParticipant, 64000)).toBe(false);
		expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalledTimes(1);
		expect(getStudioVoiceHopCounters().joinAttempts).toBeGreaterThan(0);
	});

	it('C-2: automatic reconnect/AFK-move notify carries no explicit voice-join; armed explicit fires once', async () => {
		installBridge(async () => undefined);
		const updateActivity = vi.fn(async (_activity: Record<string, unknown>) => ({}));
		((globalThis as Record<string, any>).window as Record<string, unknown>).fluxerStudio = {updateActivity};
		// LiveKit Reconnected / hot-swap / server move /
		// AFK automatic move shape: notify with
		// explicitJoin false (or unarmed ensure).
		armStudioExplicitJoinOrigin(false);
		notifyStudioRoomConnected({} as never, 64000, {explicitJoin: false});
		const auto = updateActivity.mock.calls.map((c) => c[0] as Record<string, unknown>);
		expect(auto.length).toBeGreaterThan(0);
		for (const activity of auto) expect(activity).not.toHaveProperty('explicitOperation');
		notifyStudioRoomDisconnected();
		updateActivity.mockClear();
		// Armed explicit join: first notify consumes it, a
		// second (reconnect-shaped) notify does not re-fire.
		armStudioExplicitJoinOrigin(true);
		notifyStudioRoomConnected({} as never, 64000);
		notifyStudioRoomConnected({} as never, 64000, {explicitJoin: false});
		const explicit = updateActivity.mock.calls
			.map((c) => c[0] as Record<string, unknown>)
			.filter((a) => a.explicitOperation === 'voice-join');
		expect(explicit).toHaveLength(1);
	});

	it('join wiring: roomReady and microphone ensure/enable both start the bridge from the room they hold', () => {
		const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const connection = read('../engine/v2/VoiceEngineV2AppConnectionHostAdapter.ts');
		const roomReadyAt = connection.indexOf("type: 'connection.roomReady'");
		expect(roomReadyAt).toBeGreaterThan(-1);
		// The ensure must be in the roomReady landing itself,
		// not only in markConnected (room still null there).
		expect(connection.slice(roomReadyAt, roomReadyAt + 1600)).toContain('this.ensureStudioConnectedSafely(room)');
		const media = read('../engine/v2/VoiceEngineV2AppMediaExecutionAdapter.tsx');
		// ensureMicrophone + enableMicrophoneNow + voice-state
		// reconcile: every "Master is the send" return starts
		// Master instead of assuming another caller did.
		expect(media.match(/this\.ensureStudioBridgeForRoom\(room,/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
		expect(media).toContain('room.state !== ConnectionState.Connected');
		// C-2 origin threading: explicit only from the user's
		// join; automatic reconnect paths arm/pass false.
		expect(connection).toContain('armStudioExplicitJoinOrigin(options?.explicitJoin === true)');
		expect(connection).toContain('this.notifyStudioConnectedSafely(this.connectionState.room, false)');
		const facade = read('../engine/MediaEngineFacade.ts');
		expect(facade).toContain('explicitJoin: options.explicitJoin !== false');
		// AFK automatic move: the tick reaches
		// moveToAfkChannel, which must pass explicitJoin
		// false so the default above cannot arm explicit
		// voice-join for an automatic move.
		const afkTickAt = facade.indexOf('void this.moveToAfkChannel();');
		expect(afkTickAt).toBeGreaterThan(-1);
		const moveToAfkAt = facade.indexOf('async moveToAfkChannel()');
		expect(moveToAfkAt).toBeGreaterThan(-1);
		expect(facade.slice(moveToAfkAt, moveToAfkAt + 700)).toContain(
			'this.connectToVoiceChannel(guildId, guild.afkChannelId, {explicitJoin: false})',
		);
		expect(facade).toContain('await this.claimStudioScreenSuppression(true, false)');
		// P2P-refusal retry (including the skip-confirm
		// immediate retry in VoiceChannelConnector) keeps
		// its automatic origin: explicitJoin false, never
		// a disqualification-release trigger.
		const p2pRefusalAt = facade.indexOf('private handleP2pRefusal(');
		expect(p2pRefusalAt).toBeGreaterThan(-1);
		const p2pRefusal = facade.slice(p2pRefusalAt, p2pRefusalAt + 900);
		expect(p2pRefusal).toContain(
			'this.connectToVoiceChannel(target.guildId, target.channelId, {explicitJoin: false})',
		);
		expect(p2pRefusal).not.toContain('this.connectToVoiceChannel(target.guildId, target.channelId);');
		const connector = read('../engine/VoiceChannelConnector.tsx');
		expect(connector).toContain('getSkipP2pJoinConfirm()');
		const reconnection = read('../components/VoiceReconnectionManager.tsx');
		expect(reconnection).toContain('explicitJoin: false');
	});

	it('does not claim Master before the unmute succeeds', async () => {
		fakeDecisionTimers();
		let resolveUnmute: () => void = () => undefined;
		const calls: Array<boolean> = [];
		installBridge((active) => {
			calls.push(active);
			if (!active) return Promise.resolve();
			return new Promise<void>((resolve) => {
				resolveUnmute = resolve;
			});
		});
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(calls).toEqual([true]));
		// Unmute still in flight: explicit non-Master state.
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		expect(isStudioVoiceSendActive()).toBe(false);
		resolveUnmute();
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('parallel reconciles join one unmute; its failure counts once and later recovers', async () => {
		fakeDecisionTimers();
		let rejectUnmute: (error: Error) => void = () => undefined;
		let unmuteCalls = 0;
		let failUnmute = true;
		installBridge((active) => {
			if (!active) return Promise.resolve();
			unmuteCalls += 1;
			if (!failUnmute) return Promise.resolve();
			return new Promise<void>((_resolve, reject) => {
				rejectUnmute = reject;
			});
		});
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(0);
		expect(unmuteCalls).toBe(1);
		// State pushes + watchdog ticks while the unmute is in
		// flight must not issue parallel unmutes.
		onState?.(state);
		onState?.(state);
		await vi.advanceTimersByTimeAsync(1500);
		expect(unmuteCalls).toBe(1);
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		rejectUnmute(new Error('unmute failed'));
		await vi.advanceTimersByTimeAsync(0);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'master-unmute-failed'});
		// One failure = 1 s backoff (not multiplied by the
		// parallel reconciles): the watchdog retry after it
		// recovers once unmute succeeds again.
		failUnmute = false;
		await vi.advanceTimersByTimeAsync(2000);
		expect(unmuteCalls).toBe(2);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('restart drops the Master claim until the new unmute succeeds', async () => {
		fakeDecisionTimers();
		installBridge(async () => undefined);
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		// Settings change restarts the bridge; the replacement
		// publication's unmute hangs.
		let resolveUnmute: () => void = () => undefined;
		const second = {
			stop: async () => undefined,
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			lastMasterPcmMonoMs: () => performance.now(),
			setSendActive: (active: boolean) =>
				active
					? new Promise<void>((resolve) => {
							resolveUnmute = resolve;
						})
					: Promise.resolve(),
			updateSettings: async () => undefined,
			masterContentCounters: () => ({
				frames: ++secondContentSeq,
				samplesPerChannel: secondContentSeq * 960,
				silentFrames: 0,
				nonSilentFrames: secondContentSeq,
				lastNonSilentFrameAtMs: Date.now(),
				nonFiniteSamples: 0,
				peak: 0.5,
				lastFrameAtMs: Date.now() + secondContentSeq,
				maxGapMs: 5,
				gapsOver50Ms: 0,
				lastGapMs: 5,
				invalidJitterGaps: 0,
				jitterValid: true,
				measuredRateHz: 48000,
				rateWindows: 1,
				invalidRateWindows: 0,
				rateValid: true,
				windowCompletedAtMs: Date.now(),
			}),
			contextSampleRate: () => 48000,
			contextState: () => 'running',
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				localEgressBytesSent: (secondBytes += 100),
				localEgressPacketsSent: null,
				localEgressStatsTimestampMs: Date.now(),
				localEgressStatsAgeMs: 0,
				atMs: Date.now(),
				contextState: 'running',
				contextSampleRate: 48000,
				contextCurrentTimeSec: Date.now() / 1000,
				destinationTrackState: 'live',
				destinationTrackMuted: false,
				trackEnabled: true,
				content: second.masterContentCounters(),
				worklet: {
					processFrames: secondContentSeq * 960,
					drawnFrames: secondContentSeq * 960,
					drawnNonSilentFrames: secondContentSeq * 960,
					renderedFrames: secondContentSeq * 960,
					renderedNonSilentFrames: secondContentSeq * 960,
					renderedAudibleFrames: secondContentSeq * 960,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.5,
					underrunFrames: 0,
					lastReportAtMs: Date.now(),
				},
				audioEnergy: null,
				samplesDurationSec: null,
				error: null,
			}),
		};
		let secondBytes = 0;
		let secondContentSeq = 0;
		bridgeMock.startStudioPcmBridge.mockResolvedValue(second);
		onState?.({
			...state,
			settings: {
				...state.settings,
				audioBitrateKbps: 128,
				audioShare: {
					enabled: true,
					destination: 'fluxer',
					trackName: 'Share',
					outputName: 'IF Loopback',
					outputId: '{if-1}',
					outputGroup: 'capture',
					channelPairStart: 0,
				},
			},
		} as never);
		await waitForState(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'master-activation-proving',
			}),
		);
		resolveUnmute();
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('0-byte sender never claims Master: explicit unproven no-send', async () => {
		fakeDecisionTimers();
		installBridge(
			async () => undefined,
			() => 0,
		);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(2_100);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-sender-unproven',
		});
		expect(isStudioVoiceSendActive()).toBe(false);
	});

	it('gate ack failure deactivates claimed Master; ack recovery re-proves and resumes', async () => {
		fakeDecisionTimers();
		installBridge(async () => undefined);
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const windowRecord = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
		windowRecord.fluxerStudio = {
			updateActivity: async () => ({
				gateAck: {
					ok: false,
					error: 'engine ack timeout',
					failed: true,
					snapshot: {
						failed: true,
						desired: {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false},
						lastEngineAckAtMs: null,
						lastEngineAck: null,
						lastError: 'engine ack timeout',
						counters: {attempts: 1000, successes: 0, failures: 1, recoveries: 0, superseded: 0},
					},
				},
			}),
		};
		await expect(
			reportStudioVoiceGate(
				{voiceSendMuted: true, pushToTalkGated: false},
				{timeoutMs: 50, maxAttempts: 1, retryDelayMs: () => 1},
			),
		).resolves.toBe(false);
		await waitForState(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'gate-ack-failed',
			}),
		);
		windowRecord.fluxerStudio = {
			updateActivity: async (activity: Record<string, unknown>) => ({
				gateAck: {
					ok: true,
					engineAcked: true,
					error: null,
					voiceSendMuted: activity.voiceSendMuted,
					pushToTalkGated: activity.pushToTalkGated,
					masterSendBlocked: activity.masterSendBlocked,
					playbackRoute: activity.playbackRoute,
					failed: false,
					snapshot: {
						failed: false,
						desired: {
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							playbackRoute: activity.playbackRoute,
						},
						lastEngineAckAtMs: Date.now(),
						lastEngineAck: {
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							playbackRoute: activity.playbackRoute,
						},
						lastError: null,
						counters: {attempts: 1001, successes: 1, failures: 1, recoveries: 1, superseded: 0},
					},
				},
			}),
		};
		await expect(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false})).resolves.toBe(true);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});
	it('voice gate acked-closed blocks the send guard (counted, no unmute) until a real ack opens', async () => {
		fakeDecisionTimers();
		const calls: Array<boolean> = [];
		installBridge(async (active) => {
			calls.push(active);
		});
		const gateReply = (attempts: number, ackedMuted: boolean) => ({
			updateActivity: async (activity: Record<string, unknown>) => ({
				gateAck: {
					ok: true,
					engineAcked: true,
					error: null,
					voiceSendMuted: activity.voiceSendMuted,
					pushToTalkGated: activity.pushToTalkGated,
					masterSendBlocked: activity.masterSendBlocked,
					playbackRoute: activity.playbackRoute,
					failed: false,
					snapshot: {
						failed: false,
						desired: {
							voiceSendMuted: activity.voiceSendMuted ?? false,
							pushToTalkGated: activity.pushToTalkGated ?? false,
							masterSendBlocked: activity.masterSendBlocked ?? false,
							playbackRoute: activity.playbackRoute,
						},
						lastEngineAckAtMs: Date.now(),
						// Engine gate still closed while desired
						// opened: guard must block, not pass.
						lastEngineAck: {
							voiceSendMuted: ackedMuted,
							pushToTalkGated: false,
							masterSendBlocked: false,
							playbackRoute: activity.playbackRoute,
						},
						lastError: null,
						counters: {attempts, successes: attempts, failures: 0, recoveries: 0, superseded: 0},
					},
				},
			}),
		});
		const windowRecord = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
		windowRecord.fluxerStudio = gateReply(1500, true);
		await reportMasterSendBlocked(false);
		await expect(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false})).resolves.toBe(true);
		const refusalsBefore =
			getStudioVoiceHopCounters().gateRefusalsByReason['voice-gate-closed'] ?? 0;
		notifyStudioRoomConnected({} as never);
		await waitForState(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'voice-gate-closed',
			}),
		);
		// Blocked before any unmute, and counted by reason.
		expect(calls).not.toContain(true);
		expect(
			getStudioVoiceHopCounters().gateRefusalsByReason['voice-gate-closed'] ?? 0,
		).toBeGreaterThan(refusalsBefore);
		// A real acked-open engine gate lets the same guard
		// pass; watchdog re-activation claims Master.
		windowRecord.fluxerStudio = gateReply(1501, false);
		await expect(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false})).resolves.toBe(true);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		expect(calls).toContain(true);
	});

	it('fixed-input failure during proving fails closed synchronously, then recovers', async () => {
		fakeDecisionTimers();
		let resolveUnmute: () => void = () => undefined;
		const calls: Array<boolean> = [];
		installBridge((active) => {
			calls.push(active);
			if (!active) return Promise.resolve();
			return new Promise<void>((resolve) => {
				resolveUnmute = resolve;
			});
		});
		const abortsBefore = getStudioMasterActivationCounters().aborts;
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(calls).toEqual([true]));
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-activation-proving',
		});
		// State push lands while unmute/proof is in flight:
		// explicit no-send + track disable NOW, not after the
		// reconcile chain or the proof deadline.
		onState?.({
			...state,
			settings: {...state.settings, fixedInputError: 'capture died'},
		} as never);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'fixed-input-capture-failed',
		});
		expect(calls).toEqual([true, false]);
		expect(getStudioMasterActivationCounters().aborts).toBeGreaterThan(abortsBefore);
		// The hung unmute resolving late must not claim Master.
		resolveUnmute();
		await vi.advanceTimersByTimeAsync(300);
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		// Error cleared: activation re-proves and recovers.
		onState?.(state);
		await waitForState(() => expect(calls.filter(Boolean)).toHaveLength(2));
		resolveUnmute();
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		expect(getStudioVoiceSendState().activationCounters?.proofs).toBe(getStudioMasterActivationCounters().proofs);
	});

	// Activation-counter invariant, both signs:
	// attempts = proofs + failures + aborts + inProgress with
	// inProgress >= 0 AND no positive residue once every
	// activation has settled. Counters accumulate across this
	// file, so every assertion is a delta.
	it('activation counters: cancelling a blocked pre-attempt activation never drives inProgress negative', async () => {
		fakeDecisionTimers();
		let resolveMute: () => void = () => undefined;
		const calls: Array<boolean> = [];
		const handle = installBridge((active) => {
			calls.push(active);
			if (active) return Promise.resolve();
			return new Promise<void>((resolve) => {
				resolveMute = resolve;
			});
		});
		// Blocked before the attempt is counted (sample-rate
		// mismatch): the activation entry exists and its mute
		// is in flight, but attempts must not move.
		(handle as {contextSampleRate: () => number}).contextSampleRate = () => 44100;
		const before = getStudioMasterActivationCounters();
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(calls).toEqual([false]));
		expect(getStudioMasterActivationCounters().attempts).toBe(before.attempts);
		// Disconnect lands inside the pre-attempt window.
		notifyStudioRoomDisconnected();
		resolveMute();
		await vi.advanceTimersByTimeAsync(300);
		const after = getStudioMasterActivationCounters();
		expect(after.attempts - before.attempts).toBe(0);
		expect(after.aborts - before.aborts).toBe(0);
		expect((after.outsideAborts ?? 0) - (before.outsideAborts ?? 0)).toBe(1);
		expect(after.inProgress).toBe(before.inProgress);
	});

	it('activation counters: cancelling during claim publish after proof is outside, not a second terminal', async () => {
		fakeDecisionTimers();
		installBridge(async () => undefined);
		let resolveClaim: () => void = () => undefined;
		const unsubscribe = onStudioVoiceSendChange((sendState) =>
			sendState.mode === 'master'
				? new Promise<void>((resolve) => {
						resolveClaim = resolve;
					})
				: undefined,
		);
		try {
			const before = getStudioMasterActivationCounters();
			notifyStudioRoomConnected({} as never);
			await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
			// Proof already counted; claim delivery still hung,
			// so the activation entry is still in flight.
			expect(getStudioMasterActivationCounters().proofs).toBe(before.proofs + 1);
			onState?.({
				...state,
				settings: {...state.settings, fixedInputError: 'capture died'},
			} as never);
			resolveClaim();
			await vi.advanceTimersByTimeAsync(300);
			const after = getStudioMasterActivationCounters();
			expect(after.attempts - before.attempts).toBe(1);
			expect(after.proofs - before.proofs).toBe(1);
			expect(after.failures - before.failures).toBe(0);
			expect(after.aborts - before.aborts).toBe(0);
			expect((after.outsideAborts ?? 0) - (before.outsideAborts ?? 0)).toBe(1);
			expect(after.inProgress).toBe(before.inProgress);
		} finally {
			unsubscribe();
		}
	});

	it('activation counters: restart superseding a proving attempt resolves it once, no positive residue', async () => {
		fakeDecisionTimers();
		let resolveUnmute: () => void = () => undefined;
		let unmutes = 0;
		let pcmFresh = false;
		const handle = installBridge(
			(active) => {
				if (!active) return Promise.resolve();
				unmutes += 1;
				return unmutes === 1
					? new Promise<void>((resolve) => {
							resolveUnmute = resolve;
						})
					: Promise.resolve();
			},
			undefined,
			{
				lastMasterPcmMonoMs: () =>
					pcmFresh ? performance.now() : performance.now() - 10_000,
			},
		);
		// Activation must come from the watchdog, not the
		// reconcile chain: a reconcile-awaited activation
		// serializes the restart behind itself, while a
		// watchdog activation can be superseded mid-proof.
		(handle as {firstMasterPcm: Promise<boolean>}).firstMasterPcm =
			new Promise<boolean>(() => undefined);
		const before = getStudioMasterActivationCounters();
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(100);
		pcmFresh = true;
		await waitForState(() => expect(unmutes).toBe(1));
		// Publish-shape flip restarts the bridge while the
		// first attempt is still proving; the replacement
		// activation queues behind it.
		onState?.({
			...state,
			settings: {...state.settings, audioBitrateKbps: 128},
		} as never);
		await vi.advanceTimersByTimeAsync(50);
		resolveUnmute();
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const after = getStudioMasterActivationCounters();
		expect(after.attempts - before.attempts).toBe(2);
		expect(after.proofs - before.proofs).toBe(1);
		expect(after.aborts - before.aborts).toBe(1);
		expect(after.inProgress).toBe(before.inProgress);
	});

	it('gate ack failure during proving disables the unmuted track immediately', async () => {
		fakeDecisionTimers();
		let resolveUnmute: () => void = () => undefined;
		const calls: Array<boolean> = [];
		installBridge((active) => {
			calls.push(active);
			if (!active) return Promise.resolve();
			return new Promise<void>((resolve) => {
				resolveUnmute = resolve;
			});
		});
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(calls).toEqual([true]));
		const windowRecord = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
		windowRecord.fluxerStudio = {
			updateActivity: async () => ({
				gateAck: {
					ok: false,
					error: 'engine ack timeout',
					failed: true,
					snapshot: {
						failed: true,
						desired: {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false},
						lastEngineAckAtMs: null,
						lastEngineAck: null,
						lastError: 'engine ack timeout',
						counters: {attempts: 2000, successes: 0, failures: 1, recoveries: 0, superseded: 0},
					},
				},
			}),
		};
		await expect(
			reportStudioVoiceGate(
				{voiceSendMuted: true, pushToTalkGated: false},
				{timeoutMs: 50, maxAttempts: 1, retryDelayMs: () => 1},
			),
		).resolves.toBe(false);
		// Proving (already unmuted) is cancelled at once.
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'gate-ack-failed',
		});
		expect(calls).toEqual([true, false]);
		resolveUnmute();
		await vi.advanceTimersByTimeAsync(300);
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		// Ack recovery re-proves and resumes.
		windowRecord.fluxerStudio = {
			updateActivity: async (activity: Record<string, unknown>) => ({
				gateAck: {
					ok: true,
					engineAcked: true,
					error: null,
					voiceSendMuted: activity.voiceSendMuted,
					pushToTalkGated: activity.pushToTalkGated,
					masterSendBlocked: activity.masterSendBlocked,
					playbackRoute: activity.playbackRoute,
					failed: false,
					snapshot: {
						failed: false,
						desired: {
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							playbackRoute: activity.playbackRoute,
						},
						lastEngineAckAtMs: Date.now(),
						lastEngineAck: {
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							playbackRoute: activity.playbackRoute,
						},
						lastError: null,
						counters: {attempts: 2001, successes: 1, failures: 1, recoveries: 1, superseded: 0},
					},
				},
			}),
		};
		await expect(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false})).resolves.toBe(true);
		await waitForState(() => expect(calls.filter(Boolean)).toHaveLength(2));
		resolveUnmute();
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('sender counters advancing over a stopped PCM feed never claim Master', async () => {
		fakeDecisionTimers();
		let pcmAdvancing = false;
		const fixedPcmAtMs = performance.now();
		installBridge(async () => undefined, undefined, {
			lastMasterPcmMonoMs: () => (pcmAdvancing ? performance.now() : fixedPcmAtMs),
		});
		notifyStudioRoomConnected({} as never);
		// Silence packets advance sender bytes, but no new PCM
		// frame arrives: still explicit proving no-send, then
		// the 750 ms PCM deadline fails closed by name.
		await vi.advanceTimersByTimeAsync(500);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-activation-proving',
		});
		pcmAdvancing = true;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('wall-clock steps neither expire a live Master nor freeze a dead PCM feed as fresh', async () => {
		// 06 audit 2026-12-18: freshness/stall/retry decisions
		// read the monotonic clock. A +1 h wall step used to
		// expire every wall stamp at once; a -2 h step froze
		// a stopped feed as fresh forever.
		fakeDecisionTimers();
		let pcmLive = true;
		installBridge(async () => undefined, undefined, {
			lastMasterPcmMonoMs: () => (pcmLive ? performance.now() : performance.now() - 10_000),
		});
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		vi.setSystemTime(Date.now() + 3_600_000);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		vi.setSystemTime(Date.now() - 7_200_000);
		pcmLive = false;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'studio-pcm-stopped',
		});
	});

	it('reconnect drops the stale Master claim synchronously and re-proves; watchdog survives', async () => {
		fakeDecisionTimers();
		let pcmLive = true;
		installBridge(async () => undefined, undefined, {
			lastMasterPcmMonoMs: () => (pcmLive ? performance.now() : performance.now() - 10_000),
		});
		const participant = {} as never;
		notifyStudioRoomConnected(participant);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const proofsBefore = getStudioMasterActivationCounters().proofs;
		// Same-participant reconnect: old claim is stale
		// evidence and must not span re-proof.
		notifyStudioRoomConnected(participant);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-activation-proving',
		});
		expect(isStudioVoiceSendActive()).toBe(false);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		expect(getStudioMasterActivationCounters().proofs).toBeGreaterThan(proofsBefore);
		// Watchdog still supervises this handle after the
		// generation bump: PCM cessation deactivates, PCM
		// recovery reactivates through proof.
		pcmLive = false;
		await waitForState(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'studio-pcm-stopped',
			}),
		);
		pcmLive = true;
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('failed bridge stop retires the handle: watchdog never reactivates the old shape', async () => {
		fakeDecisionTimers();
		const calls: Array<boolean> = [];
		let stopFailures = 1;
		installBridge(
			async (active) => {
				calls.push(active);
			},
			undefined,
			{
				stop: async () => {
					if (stopFailures > 0) {
						stopFailures -= 1;
						throw new Error('unpublish failed');
					}
				},
			},
		);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		const unmutesBefore = calls.filter(Boolean).length;
		onState?.({
			...state,
			settings: {
				...state.settings,
				audioBitrateKbps: 128,
				audioShare: {
					enabled: true,
					destination: 'fluxer',
					trackName: 'Share',
					outputName: 'IF Loopback',
					outputId: '{if-1}',
					outputGroup: 'capture',
					channelPairStart: 0,
				},
			},
		} as never);
		await vi.advanceTimersByTimeAsync(500);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'bridge-stop-failed',
		});
		// Watchdog ticks during the stop-retry backoff must
		// not unmute/claim the retired old handle.
		await vi.advanceTimersByTimeAsync(400);
		expect(calls.filter(Boolean)).toHaveLength(unmutesBefore);
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		// Retry stops it, starts the replacement and re-proves.
		await vi.advanceTimersByTimeAsync(3_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('proof flips apply per track without bridge restart or Master drop', async () => {
		fakeDecisionTimers();
		const flips: Array<Record<string, unknown>> = [];
		const handle = installBridge(async () => undefined, undefined, {
			updateSettings: async (settings: never) => {
				flips.push(settings as Record<string, unknown>);
				// Mirror the real bridge getter: routing flip
				// changes publishMaster in place.
				(handle as {publishMaster: boolean}).publishMaster =
					(settings as {masterRouted?: boolean}).masterRouted !== false;
			},
		});
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const startsBefore = bridgeMock.startStudioPcmBridge.mock.calls.length;
		// Share designation + screen-share suppression flips:
		// Master claim and bridge survive untouched.
		onState?.({
			...state,
			settings: {
				...state.settings,
				screenShareAudioDirect: true,
				audioShare: {
					enabled: true,
					destination: 'fluxer',
					trackName: 'Share',
					outputName: 'IF Loopback',
					outputId: '{if-1}',
					outputGroup: 'capture',
					channelPairStart: 0,
				},
			},
		} as never);
		await waitForState(() => expect(flips.length).toBeGreaterThan(0));
		expect(bridgeMock.startStudioPcmBridge.mock.calls.length).toBe(startsBefore);
		expect(getStudioVoiceSendState().mode).toBe('master');
		// Routing flip off: explicit no-send, still no restart.
		onState?.({
			...state,
			settings: {...state.settings, masterRouted: false},
		} as never);
		await waitForState(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'master-not-routed',
			}),
		);
		expect(bridgeMock.startStudioPcmBridge.mock.calls.length).toBe(startsBefore);
		// Routing flip back on: re-proves on the same bridge.
		onState?.(state);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		expect(bridgeMock.startStudioPcmBridge.mock.calls.length).toBe(startsBefore);
	});

	// Inner budgets (1 s + 2 s + 5 s) are fake product time;
	// the outer real timeout only bounds host load.
	it('claimed Master sender abnormality fails closed on the probe, not the stall deadline', {timeout: 15_000}, async () => {
		fakeDecisionTimers();
		let abnormal = false;
		const handle = installBridge(async () => undefined);
		const probe = handle.probeMasterSender;
		(handle as {probeMasterSender: () => Promise<unknown>}).probeMasterSender = async () => {
			const proof = (await probe()) as Record<string, unknown>;
			return abnormal ? {...proof, publicationMuted: true, error: 'Master sender muted'} : proof;
		};
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const failuresBefore = getStudioMasterActivationCounters().outsideFailures ?? 0;
		abnormal = true;
		// Watchdog probe is 250 ms: named failure well inside
		// the old 6 s stall deadline.
		await waitForState(
			() =>
				expect(getStudioVoiceSendState()).toMatchObject({
					mode: 'unavailable',
					reason: 'master-sender-muted',
				}),
			{timeout: 2_000},
		);
		expect(getStudioMasterActivationCounters().outsideFailures ?? 0).toBeGreaterThan(failuresBefore);
		abnormal = false;
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'), {
			timeout: 5_000,
		});
	});

	it('hung sender probe during proving still hits the proof deadline (explicit unproven)', async () => {
		fakeDecisionTimers();
		const calls: Array<boolean> = [];
		const handle = installBridge(async (active) => {
			calls.push(active);
		});
		// getStats never settles: the proof deadline and the
		// fail-closed re-checks must not wait on it.
		(handle as {probeMasterSender: () => Promise<unknown>}).probeMasterSender = () =>
			new Promise<never>(() => undefined);
		const timeoutsBefore = getStudioMasterActivationCounters().probeTimeouts;
		notifyStudioRoomConnected({} as never);
		await waitForState(
			() =>
				expect(getStudioVoiceSendState()).toMatchObject({
					mode: 'unavailable',
					reason: 'master-sender-unproven',
				}),
			{timeout: 4_000},
		);
		expect(isStudioVoiceSendActive()).toBe(false);
		expect(calls).toContain(false);
		expect(getStudioMasterActivationCounters().probeTimeouts).toBeGreaterThan(timeoutsBefore);
	});

	// Inner budgets (1 s + 4 s + 6 s) are fake product time;
	// the outer real timeout only bounds host load.
	it('hung sender probe after claim still hits the stall deadline, then recovers', {timeout: 20_000}, async () => {
		fakeDecisionTimers();
		let hang = false;
		const handle = installBridge(async () => undefined);
		const probe = handle.probeMasterSender;
		(handle as {probeMasterSender: () => Promise<unknown>}).probeMasterSender = () =>
			hang ? new Promise<never>(() => undefined) : probe();
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const timeoutsBefore = getStudioMasterActivationCounters().probeTimeouts;
		hang = true;
		// Stall is watchdog-tick owned: ~1.5 s after the last
		// counter advance, hung probes notwithstanding.
		await waitForState(
			() =>
				expect(getStudioVoiceSendState()).toMatchObject({
					mode: 'unavailable',
					reason: 'master-sender-stalled',
				}),
			{timeout: 4_000},
		);
		expect(getStudioMasterActivationCounters().probeTimeouts).toBeGreaterThan(timeoutsBefore);
		hang = false;
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'), {
			timeout: 6_000,
		});
	});

	it('state-push churn coalesces to one running + one pending reconcile', async () => {
		fakeDecisionTimers();
		let hangUpdate = false;
		let releaseUpdate: () => void = () => undefined;
		installBridge(
			(active) => {
				console.log('DEBUG setSendActive', active, hangUpdate);
				return hangUpdate && active ? new Promise<void>(() => undefined) : Promise.resolve();
			},
			undefined,
			{
				updateSettings: () =>
					hangUpdate
						? new Promise<void>((resolve) => {
								releaseUpdate = resolve;
							})
						: Promise.resolve(),
			},
		);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		const before = getStudioBridgeReconcileCounters();
		// Each step is bounded (update 9 s + send-active 5 s)
		// but their sum exceeds the 10 s overall deadline.
		hangUpdate = true;
		// Twenty pushes while the first reconcile is stuck in
		// updateSettings: exactly one pending reconcile may
		// accumulate, the rest coalesce latest-wins instead
		// of queueing twenty full reconciles.
		for (let i = 0; i < 20; i += 1) onState?.({...state, activity: {inCall: true, liveSharing: true}} as never);
		await vi.advanceTimersByTimeAsync(100);
		const during = getStudioBridgeReconcileCounters();
		expect(during.requested - before.requested).toBe(20);
		expect(during.started - before.started).toBe(1);
		expect(during.coalesced - before.coalesced).toBeGreaterThanOrEqual(18);
		hangUpdate = false;
		releaseUpdate();
		await vi.advanceTimersByTimeAsync(1_000);
		const after = getStudioBridgeReconcileCounters();
		// The pending latest state reconciles exactly once.
		expect(after.started - before.started).toBe(2);
		expect(after.completed - before.completed).toBe(2);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('hung voice-send listener is deadline-bounded: delivery moves on, disconnect lands, recovery re-proves', async () => {
		fakeDecisionTimers();
		installBridge(async () => undefined);
		let hang = true;
		let releaseListener: () => void = () => undefined;
		const seen: Array<string> = [];
		const unsubscribe = onStudioVoiceSendChange((next) => {
			seen.push(next.reason);
			if (hang) {
				return new Promise<void>((resolve) => {
					releaseListener = resolve;
				});
			}
			return undefined;
		});
		try {
			const timeoutsBefore = getStudioBridgeReconcileCounters().listenerTimeouts;
			const deliveryTimeoutsBefore = getStudioBridgeReconcileCounters().listenerDeliveryTimeouts;
			notifyStudioRoomConnected({} as never);
			// Past the 2 s listener deadline: activation fails
			// closed by name instead of awaiting the hung
			// standard-mic removal forever, and the timeout is
			// counted as evidence.
			await vi.advanceTimersByTimeAsync(5_500);
			expect(getStudioVoiceSendState().mode).toBe('unavailable');
			expect(getStudioBridgeReconcileCounters().listenerTimeouts).toBeGreaterThan(timeoutsBefore);
			expect(getStudioBridgeReconcileCounters().listenerCoalesced).toBeGreaterThan(0);
			// Per-listener delivery deadline: the hung listener
			// does not block later states forever — delivery
			// attempts move on latest-wins and each missed
			// deadline is counted as evidence.
			expect(getStudioBridgeReconcileCounters().listenerDeliveryTimeouts).toBeGreaterThan(deliveryTimeoutsBefore);
			expect(seen.length).toBeGreaterThan(1);
			// Disconnect reconcile completes despite the hung
			// listener (chain not stalled).
			const completedBefore = getStudioBridgeReconcileCounters().completed;
			notifyStudioRoomDisconnected();
			// Bounded by the 2 s listener deadline, not the hang.
			await vi.advanceTimersByTimeAsync(3_000);
			expect(getStudioVoiceSendState().mode).toBe('inactive');
			expect(getStudioBridgeReconcileCounters().completed).toBeGreaterThan(completedBefore);
		} finally {
			hang = false;
			releaseListener();
			await vi.advanceTimersByTimeAsync(100);
			unsubscribe();
		}
		// Recovery: a fresh join re-proves Master normally.
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('reconcile overall deadline abandons a hung reconcile and drains the latest state', async () => {
		fakeDecisionTimers();
		let hangUpdate = false;
		let releaseUpdate: () => void = () => undefined;
		// Each step bounded (update 9 s + send-active 5 s),
		// sum past the 10 s overall deadline.
		installBridge(
			(active) => (hangUpdate && active ? new Promise<void>(() => undefined) : Promise.resolve()),
			undefined,
			{
			updateSettings: () =>
				hangUpdate
					? new Promise<void>((resolve) => {
							releaseUpdate = resolve;
						})
					: Promise.resolve(),
			},
		);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		const before = getStudioBridgeReconcileCounters();
		hangUpdate = true;
		onState?.({...state, activity: {inCall: true, liveSharing: true}} as never);
		await vi.advanceTimersByTimeAsync(100);
		// Stagnation is visible while it runs.
		expect(getStudioBridgeReconcileCounters().runningAgeMs).toBeGreaterThan(0);
		onState?.({...state, activity: {inCall: true, liveSharing: true}} as never);
		await vi.advanceTimersByTimeAsync(100);
		expect(getStudioBridgeReconcileCounters().pendingAgeMs).toBeGreaterThan(0);
		// Past the overall deadline the chain abandons the
		// hung reconcile (counted) and runs the pending
		// latest state instead of滞留 behind it forever.
		await vi.advanceTimersByTimeAsync(10_500);
		const during = getStudioBridgeReconcileCounters();
		expect(during.deadlineExpiries).toBeGreaterThan(before.deadlineExpiries);
		expect(during.maxDurationMs).toBeGreaterThanOrEqual(10_000);
		expect(during.started - before.started).toBeGreaterThanOrEqual(2);
		hangUpdate = false;
		releaseUpdate();
		// Drain pending + zombie reconciles/activations so
		// they cannot pollute the next test's episode.
		await vi.advanceTimersByTimeAsync(15_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});


	it('deadline zombie landing late cannot overwrite the drain state or claim', async () => {
		fakeDecisionTimers();
		let hangFirstUpdate = false;
		let hangApplyTrue = false;
		const handle = installBridge(
			(active) => (hangApplyTrue && active ? new Promise<void>(() => undefined) : Promise.resolve()),
			undefined,
			{
				updateSettings: (settings: never) => {
					(handle as {publishMaster: boolean}).publishMaster =
						(settings as {masterRouted?: boolean}).masterRouted !== false;
					if (hangFirstUpdate) {
						hangFirstUpdate = false;
						return new Promise<void>(() => undefined);
					}
					return Promise.resolve();
				},
			},
		);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
		const before = getStudioBridgeReconcileCounters();
		// Episode 1 hangs in updateSettings; the latest
		// state (routing off) is pending behind it.
		// Update flip (9 s bound) + unmute (5 s bound) sum
		// past the 10 s overall reconcile deadline.
		hangFirstUpdate = true;
		hangApplyTrue = true;
		onState?.({...state, activity: {inCall: true, liveSharing: true}} as never);
		await vi.advanceTimersByTimeAsync(100);
		onState?.({...state, settings: {...state.settings, masterRouted: false}} as never);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'master-not-routed'});
		// Past the 10 s deadline the drain executes the
		// latest state; its waiter and the zombie's waiter
		// are both released at their episode boundary.
		await vi.advanceTimersByTimeAsync(10_500);
		const drained = getStudioBridgeReconcileCounters();
		expect(drained.deadlineExpiries).toBeGreaterThan(before.deadlineExpiries);
		expect(drained.deadlineDrains).toBeGreaterThan(before.deadlineDrains);
		expect(drained.waiterReleases).toBeGreaterThan(before.waiterReleases);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'master-not-routed'});
		// The zombie lands late: discarded by episode, it
		// must not resurrect the claim or overwrite the
		// drain's reason, and its late settle is counted
		// instead of completed.
		await vi.advanceTimersByTimeAsync(5_000);
		const after = getStudioBridgeReconcileCounters();
		expect(after.zombieDiscards).toBeGreaterThan(drained.zombieDiscards);
		expect(after.zombieLateSettles).toBeGreaterThan(drained.zombieLateSettles);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'master-not-routed'});
		expect(getStudioVoiceSendState().reconcileCounters?.zombieDiscards).toBe(after.zombieDiscards);
		// Recovery through the latest state still works.
		hangApplyTrue = false;
		onState?.(state);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('activity ack counters: synchronous bridge throw resolves as one failure', async () => {
		fakeDecisionTimers();
		installBridge(async () => undefined);
		// Keep the bridge unwanted: this test isolates the ack
		// counters and must not leave a start/orphan in flight
		// for the next test.
		((globalThis as Record<string, any>).window as Record<string, any>).fluxerStudioPcm.getState = async () => ({
			...state,
			activity: {inCall: false, liveSharing: false},
		});
		((globalThis as Record<string, any>).window as Record<string, unknown>).fluxerStudio = {
			updateActivity: () => {
				throw new Error('bridge torn down injected');
			},
		};
		const before = getStudioVoiceHopCounters();
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(0);
		const after = getStudioVoiceHopCounters();
		expect(after.activityAckAttempts).toBeGreaterThan(before.activityAckAttempts);
		expect(after.activityAckAttempts - before.activityAckAttempts).toBe(
			after.activityAckSuccesses -
				before.activityAckSuccesses +
				(after.activityAckFailures - before.activityAckFailures),
		);
		expect(after.activityAckSuccesses).toBe(before.activityAckSuccesses);
	});

	it('superseded start becomes a bounded-retry orphan; no double claim beside it', async () => {
		fakeDecisionTimers();
		const hopBefore = getStudioVoiceHopCounters();
		const handle = installBridge(async () => undefined);
		let resolveFirstStart: (value: unknown) => void = () => undefined;
		bridgeMock.startStudioPcmBridge.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveFirstStart = resolve;
				}),
		);
		bridgeMock.startStudioPcmBridge.mockResolvedValue(handle);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(100);
		// Newer shape pending behind the hung first start;
		// the deadline drain starts the replacement.
		onState?.({
			...state,
			settings: {...state.settings, audioBitrateKbps: 128},
		} as never);
		await vi.advanceTimersByTimeAsync(10_500);
		expect(getStudioVoiceSendState().mode).toBe('master');
		const before = getStudioBridgeReconcileCounters();
		// The superseded start lands late. Its stop fails
		// once: it registers as an orphan (never assigned
		// as the current handle), Master fails closed
		// beside it, and stop retries are single-flight
		// with backoff despite state-push churn.
		let orphanStops = 0;
		resolveFirstStart({
			stop: async () => {
				orphanStops += 1;
				if (orphanStops === 1) throw new Error('unpublish failed');
			},
		});
		await vi.advanceTimersByTimeAsync(300);
		expect(orphanStops).toBe(1);
		// Exactly-once start terminals: the timed-out first
		// start is a failure and the replacement a success;
		// neither is residue, neither double-counted.
		const hop = getStudioVoiceHopCounters();
		expect(hop.bridgeStarts - hopBefore.bridgeStarts).toBe(
			hop.bridgeStartSuccesses -
				hopBefore.bridgeStartSuccesses +
				(hop.bridgeStartFailures - hopBefore.bridgeStartFailures),
		);
		expect(hop.bridgeStartFailures).toBeGreaterThan(hopBefore.bridgeStartFailures);
		expect(getStudioBridgeReconcileCounters().orphanedHandles).toBe(1);
		expect(getStudioBridgeReconcileCounters().orphanRegistrations).toBeGreaterThan(before.orphanRegistrations);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'bridge-stop-failed'});
		onState?.({...state, settings: {...state.settings, audioBitrateKbps: 128}} as never);
		onState?.({...state, settings: {...state.settings, audioBitrateKbps: 128}} as never);
		await vi.advanceTimersByTimeAsync(300);
		expect(orphanStops).toBe(1);
		// Backoff retry stops the orphan; the latest state
		// re-reconciles and Master re-proves.
		await vi.advanceTimersByTimeAsync(2_500);
		expect(orphanStops).toBe(2);
		expect(getStudioBridgeReconcileCounters().orphanedHandles).toBe(0);
		expect(getStudioBridgeReconcileCounters().orphanStopSuccesses).toBeGreaterThan(before.orphanStopSuccesses);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('gate churn accumulates mismatch across PTT taps until fail-closed', async () => {
		fakeDecisionTimers();
		const handle = installBridge(async () => undefined);
		// Quiet PCM (frames advance, content silent) keeps
		// sender liveness; the gate-open worklet report is
		// frozen undrawn, so every gate-open stretch is a
		// worklet-not-drawing mismatch.
		let seq = 0;
		const content = () => {
			seq += 1;
			return {
				frames: seq,
				samplesPerChannel: seq * 960,
				silentFrames: seq,
				nonSilentFrames: 0,
				lastNonSilentFrameAtMs: 0,
				nonFiniteSamples: 0,
				peak: 0,
				lastFrameAtMs: Date.now() + seq,
				maxGapMs: 5,
				gapsOver50Ms: 0,
				lastGapMs: 5,
				invalidJitterGaps: 0,
				jitterValid: true,
				measuredRateHz: 48000,
				rateWindows: 1,
				invalidRateWindows: 0,
				rateValid: true,
				windowCompletedAtMs: Date.now(),
			};
		};
		let bytes = 0;
		Object.assign(handle, {
			masterContentCounters: content,
			masterWorkletCounters: () => ({
				processFrames: 10_000,
				drawnFrames: 10_000,
				drawnNonSilentFrames: 0,
				renderedFrames: 10_000,
				renderedNonSilentFrames: 0,
				renderedAudibleFrames: 0,
				renderedPeak: 0,
				renderedPeakSinceReport: 0,
				underrunFrames: 0,
				lastReportAtMs: Date.now(),
			}),
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				localEgressBytesSent: (bytes += 100),
				localEgressPacketsSent: null,
				localEgressStatsTimestampMs: Date.now(),
				localEgressStatsAgeMs: 0,
				atMs: Date.now(),
				contextState: 'running',
				contextSampleRate: 48000,
				contextCurrentTimeSec: Date.now() / 1000,
				destinationTrackState: 'live',
				destinationTrackMuted: false,
				trackEnabled: true,
				content: content(),
				worklet: {
					processFrames: seq * 960,
					drawnFrames: seq * 960,
					drawnNonSilentFrames: seq * 960,
					renderedFrames: seq * 960,
					renderedNonSilentFrames: seq * 960,
					renderedAudibleFrames: seq * 960,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.5,
					underrunFrames: 0,
					lastReportAtMs: Date.now(),
				},
				audioEnergy: null,
				samplesDurationSec: null,
				error: null,
			}),
		});
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(getStudioVoiceSendState().mode).toBe('master');
			const before = getStudioMasterGateOpenProofCounters();
			// Two 900 ms open taps separated by closes: each
			// tap alone is inside the 2 s deadline, but the
			// mismatch must accumulate across churn instead
			// of resetting on every close/open.
			for (let tap = 0; tap < 2; tap += 1) {
				await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
				await vi.advanceTimersByTimeAsync(900);
				expect(getStudioVoiceSendState().mode).toBe('master');
				await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
				await vi.advanceTimersByTimeAsync(100);
			}
			const accumulated = getStudioMasterGateOpenProofCounters();
			expect(accumulated.churnTransitions).toBeGreaterThanOrEqual(before.churnTransitions + 4);
			expect(accumulated.gateOpens).toBeGreaterThanOrEqual(before.gateOpens + 2);
			expect(accumulated.reproofAttempts).toBeGreaterThanOrEqual(before.reproofAttempts + 2);
			expect(accumulated.accumulatedOpenMismatchMs).toBeGreaterThanOrEqual(1_700);
			expect(getStudioVoiceSendState().gateOpenProofCounters?.accumulatedOpenMismatchMs).toBeGreaterThanOrEqual(1_700);
			// Third open crosses the accumulated deadline:
			// fail closed naming the undrawn hop.
			await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
			await vi.advanceTimersByTimeAsync(500);
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'master-worklet-not-drawing',
			});
			expect(getStudioMasterGateOpenProofCounters().failures).toBeGreaterThan(before.failures);
			expect(getStudioMasterGateOpenProofCounters().lastFailureReason).toBe('master-worklet-not-drawing');
		} finally {
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
		}
	});

	it('disconnect ends the gate-open episode: mismatch and open time do not accrue offline', async () => {
		fakeDecisionTimers();
		const handle = installBridge(async () => undefined);
		let seq = 0;
		const content = () => {
			seq += 1;
			return {
				frames: seq,
				samplesPerChannel: seq * 960,
				silentFrames: seq,
				nonSilentFrames: 0,
				lastNonSilentFrameAtMs: 0,
				nonFiniteSamples: 0,
				peak: 0,
				lastFrameAtMs: Date.now() + seq,
				maxGapMs: 5,
				gapsOver50Ms: 0,
				lastGapMs: 5,
				invalidJitterGaps: 0,
				jitterValid: true,
				measuredRateHz: 48000,
				rateWindows: 1,
				invalidRateWindows: 0,
				rateValid: true,
				windowCompletedAtMs: Date.now(),
			};
		};
		let bytes = 0;
		Object.assign(handle, {
			masterContentCounters: content,
			masterWorkletCounters: () => ({
				processFrames: 10_000,
				drawnFrames: 10_000,
				drawnNonSilentFrames: 0,
				renderedFrames: 10_000,
				renderedNonSilentFrames: 0,
				renderedAudibleFrames: 0,
				renderedPeak: 0,
				renderedPeakSinceReport: 0,
				underrunFrames: 0,
				lastReportAtMs: Date.now(),
			}),
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				localEgressBytesSent: (bytes += 100),
				localEgressPacketsSent: null,
				localEgressStatsTimestampMs: Date.now(),
				localEgressStatsAgeMs: 0,
				atMs: Date.now(),
				contextState: 'running',
				contextSampleRate: 48000,
				contextCurrentTimeSec: Date.now() / 1000,
				destinationTrackState: 'live',
				destinationTrackMuted: false,
				trackEnabled: true,
				content: content(),
				worklet: {
					processFrames: seq * 960,
					drawnFrames: seq * 960,
					drawnNonSilentFrames: seq * 960,
					renderedFrames: seq * 960,
					renderedNonSilentFrames: seq * 960,
					renderedAudibleFrames: seq * 960,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.5,
					underrunFrames: 0,
					lastReportAtMs: Date.now(),
				},
				audioEnergy: null,
				samplesDurationSec: null,
				error: null,
			}),
		});
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(getStudioVoiceSendState().mode).toBe('master');
			await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
			await vi.advanceTimersByTimeAsync(900);
			expect(getStudioMasterGateOpenProofCounters().accumulatedOpenMismatchMs).toBeGreaterThanOrEqual(800);
			notifyStudioRoomDisconnected();
			const atDisconnect = getStudioMasterGateOpenProofCounters();
			expect(atDisconnect.accumulatedOpenMismatchMs).toBe(0);
			await vi.advanceTimersByTimeAsync(5_000);
			const offline = getStudioMasterGateOpenProofCounters();
			expect(offline.accumulatedOpenMismatchMs).toBe(0);
			expect(offline.totalOpenMs).toBe(atDisconnect.totalOpenMs);
		} finally {
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
		}
	});

	it('rejecting sender probe is counted and named, not silent no-proof', async () => {
		fakeDecisionTimers();
		// Flush zombie reconciles/activations from prior tests.
		await vi.advanceTimersByTimeAsync(15_000);
		const handle = installBridge(async () => undefined);
		(handle as {probeMasterSender: () => Promise<unknown>}).probeMasterSender = async () => {
			throw new Error('getStats exploded');
		};
		const failuresBefore = getStudioMasterActivationCounters().probeFailures;
		notifyStudioRoomConnected({} as never);
		// Step past proof deadline + any latch left by a
		// previous test: a retry cycle must land on the
		// named probe failure, never proving forever.
		let reason = '';
		for (let i = 0; i < 24 && reason !== 'master-sender-probe-failed'; i += 1) {
			await vi.advanceTimersByTimeAsync(500);
			reason = getStudioVoiceSendState().reason;
		}
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-sender-probe-failed',
		});
		expect(getStudioMasterActivationCounters().probeFailures).toBeGreaterThan(failuresBefore);
		expect(getStudioMasterActivationCounters().lastProbeFailureReason).toContain('getStats exploded');
	});

	// Inner budgets are fake product time; the outer real
	// timeout only bounds host load.
	it('share activation in flight does not resurrect after a suppression flip', {timeout: 20_000}, async () => {
		// Fake time, via the import-timer seam: the 250 ms
		// share-proof interval (like mic-reverify / gate-ack
		// retry) is armed once at module import, so installing
		// fake timers alone leaves it ticking in wall time and
		// proof ticks never land inside a pumped fake budget
		// (verified: stuck 'share-sender-waiting'). Re-arming
		// moves all three onto the fake clock; the finally
		// restores real timers and re-arms again so later
		// real-time tests keep a live watcher. Budgets are
		// nominal product time, immune to runner load; the
		// 600 ms negative check spans two proof ticks exactly.
		fakeDecisionTimers();
		rearmStudioBridgeImportTimersForTest();
		try {
			const handle = installBridge(async () => undefined);
			let shareSeq = 0;
			let resolveShareActivate: () => void = () => undefined;
			let shareActivateCalls = 0;
			let sharePublished = true;
			const shareContent = () => {
				shareSeq += 1;
				return {
					frames: shareSeq,
					samplesPerChannel: shareSeq * 960,
					silentFrames: 0,
					nonSilentFrames: shareSeq,
					lastNonSilentFrameAtMs: Date.now(),
					nonFiniteSamples: 0,
					peak: 0.5,
					lastFrameAtMs: Date.now() + shareSeq,
					maxGapMs: 5,
					gapsOver50Ms: 0,
					lastGapMs: 5,
					invalidJitterGaps: 0,
					jitterValid: true,
					measuredRateHz: 48000,
					rateWindows: 1,
					invalidRateWindows: 0,
					rateValid: true,
					windowCompletedAtMs: Date.now(),
				};
			};
			Object.assign(handle, {
				publishShareDirect: true,
				lastShareDirectPcmMonoMs: () => performance.now(),
				shareDirectPcmFrames: () => shareSeq,
				shareDirectPublished: () => sharePublished,
				shareDirectContentCounters: shareContent,
				contextSampleRate: () => 48000,
				setShareDirectActive: (active: boolean) => {
					if (!active) {
						sharePublished = false;
						return Promise.resolve();
					}
					sharePublished = true;
					shareActivateCalls += 1;
					return new Promise<void>((resolve) => {
						resolveShareActivate = resolve;
					});
				},
				probeShareDirectSender: async () => ({
					publicationPresent: true,
					senderPresent: true,
					publicationMuted: false,
					senderTrackState: 'live',
					localEgressBytesSent: shareSeq * 100 + 100,
					localEgressPacketsSent: null,
					localEgressStatsTimestampMs: Date.now(),
					localEgressStatsAgeMs: 0,
					atMs: Date.now(),
					contextState: 'running',
					contextSampleRate: 48000,
					contextCurrentTimeSec: Date.now() / 1000,
					destinationTrackState: 'live',
					destinationTrackMuted: false,
					trackEnabled: true,
					content: shareContent(),
					worklet: {
						processFrames: shareSeq * 960,
						drawnFrames: shareSeq * 960,
						drawnNonSilentFrames: shareSeq * 960,
						renderedFrames: shareSeq * 960,
						renderedNonSilentFrames: shareSeq * 960,
						renderedAudibleFrames: shareSeq * 960,
						renderedPeak: 0.5,
						renderedPeakSinceReport: 0.5,
						underrunFrames: 0,
						lastReportAtMs: Date.now(),
					},
					audioEnergy: null,
					samplesDurationSec: null,
					error: null,
				}),
			});
			const shareState = {
				...state,
				settings: {
					...state.settings,
					audioShare: {
						enabled: true,
						destination: 'fluxer',
						trackName: 'Share',
						outputName: 'IF Loopback',
						outputId: '{if-1}',
						outputGroup: 'capture',
						channelPairStart: 0,
					},
				},
			};
			// Initial getState returns the base state; push share on.
			notifyStudioRoomConnected({} as never);
			await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'), {timeout: 8_000});
			onState?.(shareState as never);
			await waitForState(() => expect(shareActivateCalls).toBe(1), {timeout: 4_000});
			// Suppression flip lands while activation is in flight.
			onState?.({
				...shareState,
				settings: {...shareState.settings, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			// The old activation resolving late must not resurrect
			// shareActive for the suppressed episode.
			resolveShareActivate();
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('suppressed');
			// Lifting suppression re-activates fresh and proves.
			onState?.(shareState as never);
			await waitForState(() => expect(shareActivateCalls).toBe(2), {timeout: 4_000});
			resolveShareActivate();
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
		} finally {
			vi.useRealTimers();
			rearmStudioBridgeImportTimersForTest();
		}
	});

	// Share activation-counter invariant, both signs, mirroring
	// the Master tests above: attempts = proofs + failures +
	// aborts + inProgress, inProgress >= 0, no positive residue
	// once settled, and post-proof interruptions/failures are
	// outside evidence, never a second terminal (which would
	// drive inProgress negative). Counters accumulate across
	// this file, so every assertion is a delta.
	function installShareBridge(options: {
		readonly probeAdvances?: () => boolean;
		readonly pcmFresh?: () => boolean;
		readonly activate?: (call: number) => Promise<void>;
		readonly updateSettings?: (settings: never) => Promise<void>;
	} = {}) {
		const handle = installBridge(async () => undefined, undefined, {
			updateSettings: options.updateSettings,
		});
		let shareSeq = 0;
		let shareBytes = 0;
		let activateCalls = 0;
		let sharePublished = true;
		const shareContent = () => {
			shareSeq += 1;
			return {
				frames: shareSeq,
				samplesPerChannel: shareSeq * 960,
				silentFrames: 0,
				nonSilentFrames: shareSeq,
				lastNonSilentFrameAtMs: Date.now(),
				nonFiniteSamples: 0,
				peak: 0.5,
				lastFrameAtMs: Date.now() + shareSeq,
				maxGapMs: 5,
				gapsOver50Ms: 0,
				lastGapMs: 5,
				invalidJitterGaps: 0,
				jitterValid: true,
				measuredRateHz: 48000,
				rateWindows: 1,
				invalidRateWindows: 0,
				rateValid: true,
				windowCompletedAtMs: Date.now(),
			};
		};
		Object.assign(handle, {
			publishShareDirect: true,
			lastShareDirectPcmMonoMs: () =>
				options.pcmFresh?.() === false ? performance.now() - 10_000 : performance.now(),
			shareDirectPcmFrames: () => shareSeq,
			shareDirectPublished: () => sharePublished,
			shareDirectContentCounters: shareContent,
			setShareDirectActive: (active: boolean) => {
				if (!active) {
					sharePublished = false;
					return Promise.resolve();
				}
				sharePublished = true;
				activateCalls += 1;
				return options.activate?.(activateCalls) ?? Promise.resolve();
			},
			probeShareDirectSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				localEgressBytesSent:
					options.probeAdvances?.() === false ? shareBytes : (shareBytes += 100),
				localEgressPacketsSent: null,
				localEgressStatsTimestampMs: Date.now(),
				localEgressStatsAgeMs: 0,
				atMs: Date.now(),
				contextState: 'running',
				contextSampleRate: 48000,
				contextCurrentTimeSec: Date.now() / 1000,
				destinationTrackState: 'live',
				destinationTrackMuted: false,
				trackEnabled: true,
				content: shareContent(),
				worklet: {
					processFrames: shareSeq * 960,
					drawnFrames: shareSeq * 960,
					drawnNonSilentFrames: shareSeq * 960,
					renderedFrames: shareSeq * 960,
					renderedNonSilentFrames: shareSeq * 960,
					renderedAudibleFrames: shareSeq * 960,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.5,
					underrunFrames: 0,
					lastReportAtMs: Date.now(),
				},
				audioEnergy: null,
				samplesDurationSec: null,
				error: null,
			}),
		});
		const shareState = {
			...state,
			settings: {
				...state.settings,
				audioShare: {
					enabled: true,
					destination: 'fluxer',
					trackName: 'Share',
					outputName: 'IF Loopback',
					outputId: '{if-1}',
					outputGroup: 'capture',
					channelPairStart: 0,
				},
			},
		};
		return {handle, shareState, activateCalls: () => activateCalls};
	}

	async function shareCounterTest(run: () => Promise<void>): Promise<void> {
		fakeDecisionTimers();
		rearmStudioBridgeImportTimersForTest();
		try {
			await run();
		} finally {
			vi.useRealTimers();
			rearmStudioBridgeImportTimersForTest();
		}
	}

	async function startShare(shareState: unknown): Promise<void> {
		notifyStudioRoomConnected({} as never);
		await waitForState(() => expect(getStudioVoiceSendState().mode).toBe('master'), {timeout: 8_000});
		onState?.(shareState as never);
	}

	// End the episode and reset failure backoff/designation so
	// the next test's fake clock (same epoch) inherits neither.
	async function endShare(shareState: any): Promise<void> {
		onState?.({
			...shareState,
			settings: {
				...shareState.settings,
				screenShareAudioDirect: false,
				audioShare: {...shareState.settings.audioShare, enabled: false, outputId: '{if-2}'},
			},
		} as never);
		await vi.advanceTimersByTimeAsync(300);
	}

	function shareDelta(before: ReturnType<typeof getStudioShareActivationCounters>) {
		const after = getStudioShareActivationCounters();
		expect(after.inProgress ?? -1).toBeGreaterThanOrEqual(0);
		return {
			attempts: after.attempts - before.attempts,
			proofs: after.proofs - before.proofs,
			failures: after.failures - before.failures,
			aborts: after.aborts - before.aborts,
			outsideFailures: (after.outsideFailures ?? 0) - (before.outsideFailures ?? 0),
			outsideAborts: (after.outsideAborts ?? 0) - (before.outsideAborts ?? 0),
			inProgress: (after.inProgress ?? 0) - (before.inProgress ?? 0),
			failuresByReason: after.failuresByReason,
			abortsByReason: after.abortsByReason,
			outsideAbortsByReason: after.outsideAbortsByReason,
		};
	}

	it('share counters: pre-proof decision failure resolves the attempt in-attempt, no residue', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState, activateCalls} = installShareBridge({probeAdvances: () => false});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(activateCalls()).toBe(1), {timeout: 4_000});
			// Active but unproven: sender counters never advance.
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('failed'), {timeout: 6_000});
			const delta = shareDelta(before);
			expect(delta).toMatchObject({
				attempts: 1,
				proofs: 0,
				failures: 1,
				aborts: 0,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			expect(delta.failuresByReason?.['share-sender-unproven']).toBe(
				(before.failuresByReason?.['share-sender-unproven'] ?? 0) + 1,
			);
			await endShare(shareState);
		});
	});

	it('share counters: pre-proof suppression abort resolves in-attempt, no residue', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState, activateCalls} = installShareBridge({probeAdvances: () => false});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(activateCalls()).toBe(1), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			onState?.({
				...shareState,
				settings: {...shareState.settings, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 1,
				proofs: 0,
				failures: 0,
				aborts: 1,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('share counters: post-proof suppression abort is outside, not a second terminal', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState} = installShareBridge();
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
			onState?.({
				...shareState,
				settings: {...shareState.settings, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 1,
				proofs: 1,
				failures: 0,
				aborts: 0,
				outsideFailures: 0,
				outsideAborts: 1,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('share counters: post-proof PCM-stopped failure is outside, no negative', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			let pcmFresh = true;
			const {shareState} = installShareBridge({pcmFresh: () => pcmFresh});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
			pcmFresh = false;
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('failed'), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(shareDelta(before)).toMatchObject({
				attempts: 1,
				proofs: 1,
				failures: 0,
				aborts: 0,
				outsideFailures: 1,
				outsideAborts: 0,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('share counters: stale sender evidence mints no proof for the next attempt before it activates', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			let resolveSecondActivate: () => void = () => undefined;
			const {shareState, activateCalls} = installShareBridge({
				activate: (call) =>
					call === 1
						? Promise.resolve()
						: new Promise<void>((resolve) => {
								resolveSecondActivate = resolve;
							}),
			});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
			onState?.({
				...shareState,
				settings: {...shareState.settings, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			// Re-wanted: second attempt counted, activation held.
			// The proven episode's sender-advance evidence must
			// not prove this attempt before it even activates.
			onState?.(shareState as never);
			await waitForState(() => expect(activateCalls()).toBe(2), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			expect(shareDelta(before)).toMatchObject({
				attempts: 2,
				proofs: 1,
				failures: 0,
				aborts: 0,
				outsideAborts: 1,
				inProgress: 1,
			});
			resolveSecondActivate();
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 2,
				proofs: 2,
				failures: 0,
				aborts: 0,
				outsideAborts: 1,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('share counters: activation rejection resolves in-attempt failure once', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState} = installShareBridge({
				activate: () => Promise.reject(new Error('share unmute exploded')),
			});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(
				() => expect(getStudioShareActivationCounters().failures).toBe(before.failures + 1),
				{timeout: 4_000},
			);
			expect(shareDelta(before)).toMatchObject({
				attempts: 1,
				proofs: 0,
				failures: 1,
				aborts: 0,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('share counters: disconnect during pre-proof active resolves in-attempt abort', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState, activateCalls} = installShareBridge({probeAdvances: () => false});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(activateCalls()).toBe(1), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			notifyStudioRoomDisconnected();
			const delta = shareDelta(before);
			expect(delta).toMatchObject({
				attempts: 1,
				proofs: 0,
				failures: 0,
				aborts: 1,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			expect(delta.abortsByReason?.['room-disconnected']).toBe(
				(before.abortsByReason?.['room-disconnected'] ?? 0) + 1,
			);
		});
	});

	it('share counters: reconnect after proof counts one outside abort, disconnect adds none', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {shareState} = installShareBridge();
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('proven'), {timeout: 8_000});
			// Synchronous reset: assert before the async restart
			// can start a replacement attempt.
			notifyStudioRoomConnected({} as never);
			const delta = shareDelta(before);
			expect(delta).toMatchObject({
				attempts: 1,
				proofs: 1,
				failures: 0,
				aborts: 0,
				outsideFailures: 0,
				outsideAborts: 1,
				inProgress: 0,
			});
			expect(delta.outsideAbortsByReason?.['room-connected']).toBe(
				(before.outsideAbortsByReason?.['room-connected'] ?? 0) + 1,
			);
			notifyStudioRoomDisconnected();
			expect(shareDelta(before).outsideAborts).toBe(1);
			expect(shareDelta(before).aborts).toBe(0);
		});
	});

	it('share counters: bridge restart handle change resolves pre-proof attempt, replacement settles', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			const {handle, shareState, activateCalls} = installShareBridge({probeAdvances: () => false});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(activateCalls()).toBe(1), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			// Publish-shape flip restarts onto a new handle object.
			bridgeMock.startStudioPcmBridge.mockResolvedValue({...handle});
			onState?.({
				...shareState,
				settings: {...shareState.settings, audioBitrateKbps: 128},
			} as never);
			await waitForState(() => expect(activateCalls()).toBe(2), {timeout: 8_000});
			const mid = shareDelta(before);
			expect(mid).toMatchObject({
				attempts: 2,
				proofs: 0,
				failures: 0,
				aborts: 1,
				outsideAborts: 0,
				inProgress: 1,
			});
			expect(mid.abortsByReason?.['bridge-handle-changed']).toBe(
				(before.abortsByReason?.['bridge-handle-changed'] ?? 0) + 1,
			);
			onState?.({
				...shareState,
				settings: {...shareState.settings, audioBitrateKbps: 128, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 2,
				proofs: 0,
				failures: 0,
				aborts: 2,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			await endShare({
				...shareState,
				settings: {...shareState.settings, audioBitrateKbps: 128},
			});
		});
	});

	it('share counters: bridge update failure during pre-proof active resolves in-attempt', {timeout: 20_000}, async () => {
		await shareCounterTest(async () => {
			let updateFails = false;
			const {shareState, activateCalls} = installShareBridge({
				probeAdvances: () => false,
				updateSettings: async () => {
					if (updateFails) throw new Error('settings flip exploded');
				},
			});
			const before = getStudioShareActivationCounters();
			await startShare(shareState);
			await waitForState(() => expect(activateCalls()).toBe(1), {timeout: 4_000});
			await vi.advanceTimersByTimeAsync(600);
			expect(getStudioShareDirectState().mode).toBe('proving');
			updateFails = true;
			// Material change, same bridge key: same-handle flip.
			onState?.({
				...shareState,
				settings: {
					...shareState.settings,
					audioShare: {...shareState.settings.audioShare, trackName: 'Share 2'},
				},
			} as never);
			// Failure deactivates; the same reconcile re-drives a
			// replacement attempt (no backoff on this path).
			await waitForState(() => expect(activateCalls()).toBe(2), {timeout: 8_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 2,
				proofs: 0,
				failures: 1,
				aborts: 0,
				outsideFailures: 0,
				inProgress: 1,
			});
			updateFails = false;
			onState?.({
				...shareState,
				settings: {...shareState.settings, screenShareAudioDirect: true},
			} as never);
			await waitForState(() => expect(getStudioShareDirectState().mode).toBe('suppressed'), {timeout: 4_000});
			expect(shareDelta(before)).toMatchObject({
				attempts: 2,
				proofs: 0,
				failures: 1,
				aborts: 1,
				outsideFailures: 0,
				outsideAborts: 0,
				inProgress: 0,
			});
			await endShare(shareState);
		});
	});

	it('import timers re-arm onto the installed clock: share snapshot advances only on fake ticks', async () => {
		fakeDecisionTimers();
		rearmStudioBridgeImportTimersForTest();
		try {
			// Flush zombie reconciles/activations from prior
			// tests so only the periodic timers remain.
			await vi.advanceTimersByTimeAsync(15_000);
			const before = getStudioShareDirectState().publishedAtMs;
			expect(before).not.toBeNull();
			// No wall-time tick leaks in: 249 ms of fake time
			// leaves the snapshot untouched, the 250 ms tick
			// republishes it at the fake now.
			await vi.advanceTimersByTimeAsync(249);
			expect(getStudioShareDirectState().publishedAtMs).toBe(before);
			await vi.advanceTimersByTimeAsync(1);
			expect(getStudioShareDirectState().publishedAtMs).toBe(Date.now());
		} finally {
			vi.useRealTimers();
			rearmStudioBridgeImportTimersForTest();
		}
	});
});

describe('screen suppression report owner (intent -> engine ack)', () => {
	afterEach(() => vi.useRealTimers());
	it('acks only on complete echo with main seq; mismatch/deadline are named failures', async () => {
		fakeDecisionTimers();
		let seq = 0;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ({
					screenAck: {
						ok: true,
						engineAcked: true,
						error: null,
						seq: ++seq,
						liveSharing: activity.liveSharing,
						screenShareAudioDirect: activity.screenShareAudioDirect,
						screenShareAudioOutput: activity.screenShareAudioOutput,
					},
				}),
			},
		};
		try {
			const ack = await reportStudioScreenShareIntent(true, true, null);
			expect(ack).toMatchObject({ok: true, engineAcked: true, seq: 1});
			expect(getStudioScreenShareReportState().counters.successes).toBeGreaterThan(0);
			// Echo mismatch: named failure, counted, not swallowed.
			((globalThis as Record<string, unknown>).window as Record<string, unknown>).fluxerStudio = {
				updateActivity: async () => ({
					screenAck: {
						ok: true,
						engineAcked: true,
						error: null,
						seq: 99,
						liveSharing: false,
						screenShareAudioDirect: false,
						screenShareAudioOutput: null,
					},
				}),
			};
			const before = getStudioScreenShareReportState().counters;
			const bad = await reportStudioScreenShareIntent(true, true, null);
			expect(bad).toMatchObject({ok: false, error: 'screen-suppression-ack-echo-mismatch'});
			expect(getStudioScreenShareReportState().counters.echoMismatches).toBe(
				before.echoMismatches + 1,
			);
			expect(getStudioScreenShareReportState().lastFailure).toBe(
				'screen-suppression-ack-echo-mismatch',
			);
			// Deadline: hung IPC expires named + counted.
			((globalThis as Record<string, unknown>).window as Record<string, unknown>).fluxerStudio = {
				updateActivity: () => new Promise(() => undefined),
			};
			const {value: hung} = await pumpStudioBridgePromise(reportStudioScreenShareIntent(true, true, null, 30));
			expect(hung).toMatchObject({ok: false, error: 'screen-suppression-ack-deadline'});
			expect(getStudioScreenShareReportState().counters.deadlineExpirations).toBeGreaterThan(0);
			await pumpStudioBridgePromise(clearStudioScreenShareReport(30));
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});

	it('C-2: automatic share restore transition carries no explicit share-start', async () => {
		const activities: Array<Record<string, unknown>> = [];
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					activities.push(activity);
					return {
						screenAck: {
							ok: true,
							engineAcked: true,
							error: null,
							seq: activities.length,
							liveSharing: activity.liveSharing,
							screenShareAudioDirect: activity.screenShareAudioDirect,
							screenShareAudioOutput: activity.screenShareAudioOutput,
						},
					};
				},
			},
		};
		try {
			// Disconnect cleared the intent; restore after
			// reconnect transitions false->true with no
			// explicitShareStart option.
			await clearStudioScreenShareReport();
			activities.length = 0;
			await reportStudioScreenShareIntent(true, true, null);
			expect(activities[0]).toMatchObject({liveSharing: true});
			expect(activities[0]).not.toHaveProperty('explicitOperation');
			await clearStudioScreenShareReport();
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});

	it('re-reports periodically while live to renew the main lease', async () => {
		fakeDecisionTimers();
		let calls = 0;
		const activities: Array<Record<string, unknown>> = [];
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					calls += 1;
					activities.push(activity);
					return {
						screenAck: {
							ok: true,
							engineAcked: true,
							error: null,
							seq: calls,
							liveSharing: activity.liveSharing,
							screenShareAudioDirect: activity.screenShareAudioDirect,
							screenShareAudioOutput: activity.screenShareAudioOutput,
						},
					};
				},
			},
		};
		try {
			await reportStudioScreenShareIntent(true, false, null, 2_500, {explicitShareStart: true});
			expect(getStudioScreenShareReportState().periodicTimerArmed).toBe(true);
			// C-2: the user's share-start operation carries the
			// explicit binding; lease-renewal re-reports never do.
			expect(activities[0]).toMatchObject({explicitOperation: 'share-start'});
			const afterFirst = calls;
			await waitForState(() => expect(calls).toBeGreaterThan(afterFirst), {
				timeout: 3_000,
			});
			expect(getStudioScreenShareReportState().counters.periodicReports).toBeGreaterThan(0);
			for (const activity of activities.slice(afterFirst)) {
				expect(activity).not.toHaveProperty('explicitOperation');
			}
			await clearStudioScreenShareReport();
			// Stopping disarms the 1 s interval instead of leaving
			// it waking (guarded to a no-op) for the session.
			expect(getStudioScreenShareReportState().periodicTimerArmed).toBe(false);
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});

	it('periodic lease renewal is serialized with explicit reports (no stale tuple overwrite)', async () => {
		fakeDecisionTimers();
		const activities: Array<Record<string, unknown>> = [];
		let releasePeriodic: (() => void) | null = null;
		let seq = 0;
		const ackFor = (activity: Record<string, unknown>) => ({
			screenAck: {
				ok: true,
				engineAcked: true,
				error: null,
				seq: ++seq,
				liveSharing: activity.liveSharing,
				screenShareAudioDirect: activity.screenShareAudioDirect,
				screenShareAudioOutput: activity.screenShareAudioOutput,
			},
		});
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: (activity: Record<string, unknown>) => {
					activities.push(activity);
					if (activities.length === 2) {
						// The periodic renewal hangs in main.
						return new Promise((resolve) => {
							releasePeriodic = () => resolve(ackFor(activity));
						});
					}
					return Promise.resolve(ackFor(activity));
				},
			},
		};
		try {
			await reportStudioScreenShareIntent(true, false, null);
			expect(activities).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(activities).toHaveLength(2); // periodic renewal in flight
			const explicit = reportStudioScreenShareIntent(true, true, null);
			await Promise.resolve();
			await Promise.resolve();
			// Serialized behind the renewal: the newer explicit
			// tuple must not race it into main.
			expect(activities).toHaveLength(2);
			releasePeriodic!();
			const ack = await explicit;
			expect(ack.ok).toBe(true);
			expect(activities).toHaveLength(3);
			expect(activities[2]).toMatchObject({liveSharing: true, screenShareAudioDirect: true});
			const counters = getStudioScreenShareReportState().counters;
			expect(counters.attempts).toBe(counters.successes + counters.failures);
			await clearStudioScreenShareReport();
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});
});

describe('voice publication self-recovery (no-publication latch)', () => {
	it('names bridge-not-wanted from Gate 1, gate0 only at Gate 0', () => {
		expect(studioBridgeNotWantedReason(true, 5)).toBe('bridge-not-wanted');
		expect(studioBridgeNotWantedReason(true, 1)).toBe('bridge-not-wanted');
		expect(studioBridgeNotWantedReason(true, 0)).toBe('gate0-standard-send');
		expect(studioBridgeNotWantedReason(false, 5)).toBe('bridge-not-wanted');
	});

	it('recovers only while a participant exists without a Master publication', () => {
		expect(STUDIO_SELF_RECOVERY_INTERVAL_MS).toBe(1_000);
		expect(shouldStudioSelfRecover({hasParticipant: true, masterPublished: false, bridgeWanted: false})).toBe(true);
		expect(shouldStudioSelfRecover({hasParticipant: true, masterPublished: false, bridgeWanted: true})).toBe(true);
		expect(shouldStudioSelfRecover({hasParticipant: true, masterPublished: true, bridgeWanted: true})).toBe(false);
		expect(shouldStudioSelfRecover({hasParticipant: false, masterPublished: false, bridgeWanted: false})).toBe(false);
		expect(shouldStudioSelfRecover({hasParticipant: true, masterPublished: null, bridgeWanted: false})).toBe(true);
		expect(shouldStudioSelfRecover({hasParticipant: true, masterPublished: null, bridgeWanted: true})).toBe(false);
		// M1 muted existence is not arrival: published but
		// PCM absent/stale keeps upstream re-drive alive.
		expect(
			shouldStudioSelfRecover({
				hasParticipant: true,
				masterPublished: true,
				bridgeWanted: true,
				publishMaster: true,
				masterPcmFresh: false,
			}),
		).toBe(true);
		expect(
			shouldStudioSelfRecover({
				hasParticipant: true,
				masterPublished: true,
				bridgeWanted: false,
				publishMaster: true,
				masterPcmFresh: false,
			}),
		).toBe(true);
		// Fresh PCM claimed, or Master not desired: no churn.
		expect(
			shouldStudioSelfRecover({
				hasParticipant: true,
				masterPublished: true,
				bridgeWanted: true,
				publishMaster: true,
				masterPcmFresh: true,
			}),
		).toBe(false);
		expect(
			shouldStudioSelfRecover({
				hasParticipant: true,
				masterPublished: true,
				bridgeWanted: true,
				publishMaster: false,
				masterPcmFresh: false,
			}),
		).toBe(false);
	});

	it('retries activity ack + refetches getState at 1 s and starts the bridge when activity lands', async () => {
		fakeDecisionTimers();
		const before = getStudioVoiceHopCounters();
		let activityReports = 0;
		let getStateCalls = 0;
		let inCall = false;
		const notWanted = {
			activity: {inCall: false, liveSharing: false},
			settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}},
		};
		const wanted = {...notWanted, activity: {inCall: true, liveSharing: false}};
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockResolvedValue({
			stop: async () => undefined,
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(false),
			lastMasterPcmMonoMs: () => 0,
			setSendActive: async () => undefined,
			updateSettings: async () => undefined,
			masterPublished: () => false,
		});
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => {
					activityReports += 1;
					return {};
				},
			},
			fluxerStudioPcm: {
				getState: async () => {
					getStateCalls += 1;
					return inCall ? wanted : notWanted;
				},
				// No state push ever arrives: the lost-broadcast latch.
				onState: () => () => undefined,
			},
		};
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(0);
			// Joined but activity not applied: named bridge-not-wanted,
			// no bridge, no publication.
			expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'bridge-not-wanted'});
			expect(bridgeMock.startStudioPcmBridge).not.toHaveBeenCalled();
			const afterJoin = getStudioVoiceHopCounters();
			expect(afterJoin.joinAttempts).toBe(before.joinAttempts + 1);
			expect(afterJoin.bridgeWantedFalse).toBeGreaterThan(before.bridgeWantedFalse);
			// Main applies inCall late; only the 1 s self-recovery
			// timer (activity retry + getState refetch) can see it.
			inCall = true;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(activityReports).toBeGreaterThanOrEqual(2);
			expect(getStateCalls).toBeGreaterThanOrEqual(2);
			expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalledTimes(1);
			const after = getStudioVoiceHopCounters();
			expect(after.activityAckAttempts).toBeGreaterThan(before.activityAckAttempts);
			expect(after.activityAckSuccesses).toBeGreaterThan(before.activityAckSuccesses);
			expect(after.activityAckRetries).toBeGreaterThan(before.activityAckRetries);
			expect(after.selfRecoveryTicks).toBeGreaterThan(before.selfRecoveryTicks);
			expect(after.getStateRefetches).toBeGreaterThan(before.getStateRefetches);
			expect(after.bridgeStarts).toBe(before.bridgeStarts + 1);
			expect(after.bridgeStartSuccesses).toBe(before.bridgeStartSuccesses + 1);
			expect(getStudioVoiceSendState().hopCounters?.bridgeStarts).toBe(after.bridgeStarts);
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
});

describe('voice-gate send guard (guard consults StudioVoiceGate)', () => {
	const open = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false};
	const closed = {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false};
	it('desired-open passes only on a real acked-open engine gate', () => {
		expect(studioVoiceGateSendGuardReason({desired: open, acked: open, failed: false})).toBeNull();
		// Engine gate still closed (mute/PTT/block acked):
		// the guard blocks instead of passing audible proof
		// against a closed gate.
		expect(studioVoiceGateSendGuardReason({desired: open, acked: closed, failed: false})).toBe(
			'voice-gate-closed',
		);
		expect(
			studioVoiceGateSendGuardReason({
				desired: open,
				acked: {...open, pushToTalkGated: true},
				failed: false,
			}),
		).toBe('voice-gate-closed');
		expect(
			studioVoiceGateSendGuardReason({
				desired: open,
				acked: {...open, masterSendBlocked: true},
				failed: false,
			}),
		).toBe('voice-gate-closed');
		// No real ack at all never passes desired-open.
		expect(studioVoiceGateSendGuardReason({desired: open, acked: null, failed: false})).toBe(
			'voice-gate-unacked',
		);
		// Ack failure latch keeps its own name.
		expect(studioVoiceGateSendGuardReason({desired: open, acked: open, failed: true})).toBe(
			'gate-ack-failed',
		);
		// Desired-closed is intended silence: silent-path
		// claim allowed whatever the acked state.
		expect(studioVoiceGateSendGuardReason({desired: closed, acked: open, failed: false})).toBeNull();
		expect(studioVoiceGateSendGuardReason({desired: closed, acked: null, failed: false})).toBeNull();
	});
});

describe('forced bridge restart escalation (sustained no-publication)', () => {
	it('decision: only sustained unpublished + wanted + handle, spaced', () => {
		// Local-fault evidence: routed, gate open, PCM fresh.
		const base = {
			hasParticipant: true,
			hasHandle: true,
			bridgeWanted: true,
			masterPublished: false as boolean | null,
			consecutiveUnpublishedTicks: STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS,
			msSinceLastForceRestart: null as number | null,
			publishMaster: true,
			masterPcmFresh: true as boolean | null,
			masterGateClosed: false,
		};
		expect(shouldStudioForceBridgeRestart(base)).toBe(true);
		// Not routed to publish is intentional no-publication:
		// never restart-churn against it.
		expect(shouldStudioForceBridgeRestart({...base, publishMaster: false})).toBe(false);
		// Local faults only: upstream silence (PCM absent/
		// stale/unknown), intended silence (gate closed),
		// external activation blocks and non-local failures
		// (upstream content/residue, adapter timeout) never
		// force a restart — a fresh bridge cannot clear them.
		expect(shouldStudioForceBridgeRestart({...base, masterPcmFresh: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, masterPcmFresh: null})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, masterGateClosed: true})).toBe(false);
		for (const activationBlockReason of [
			'studio-pcm-stopped',
			'gate-ack-failed',
			'voice-gate-closed',
			'voice-gate-unacked',
			'fixed-input-capture-failed',
			'standard-mic-unresolved',
			'bridge-stop-failed',
			'activity-claim-refused',
		]) {
			expect(shouldStudioForceBridgeRestart({...base, activationBlockReason})).toBe(false);
		}
		for (const sendActiveFailureReason of [
			'master-content-silent',
			'master-content-residue-silent',
			'voice-send-listener-timeout',
			'studio-pcm-stopped',
		]) {
			expect(
				shouldStudioForceBridgeRestart({
					...base,
					sendActiveFailureCount: 3,
					sendActiveFailureReason,
				}),
			).toBe(false);
		}
		// Named local faults still escalate.
		expect(
			shouldStudioForceBridgeRestart({...base, activationBlockReason: 'master-context-not-running'}),
		).toBe(true);
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				sendActiveFailureCount: 3,
				sendActiveFailureReason: 'master-sender-unproven',
			}),
		).toBe(true);
		// Backoff cap holds on the unpublished path too:
		// count 9 still waits the 120 s cap, not 15 s.
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				forceRestartCount: 9,
				msSinceLastForceRestart: 119_999,
			}),
		).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				forceRestartCount: 9,
				msSinceLastForceRestart: 120_000,
			}),
		).toBe(true);
		// Capped exponential spacing: 15s, 30s, 60s, 120s cap.
		expect([0, 1, 2, 3, 9].map(studioForceBridgeRestartIntervalMs)).toEqual([
			15_000, 30_000, 60_000, 120_000, 120_000,
		]);
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				consecutiveUnpublishedTicks: STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS - 1,
			}),
		).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, masterPublished: true})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, masterPublished: null})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, hasHandle: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...base, bridgeWanted: false})).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				msSinceLastForceRestart: STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS - 1,
			}),
		).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...base,
				msSinceLastForceRestart: STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS,
			}),
		).toBe(true);
	});

	it('unpublished ticks accumulate only in eligible local-fault periods', () => {
		// Eligible: wanted, unpublished, routed, gate open,
		// PCM fresh, no external block, no non-local failure.
		const eligible = {
			bridgeWanted: true,
			masterPublished: false as boolean | null,
			publishMaster: true,
			masterPcmFresh: true as boolean | null,
			masterGateClosed: false,
			activationBlockReason: null as string | null,
			sendActiveFailureCount: 0,
			sendActiveFailureReason: null as string | null,
		};
		expect(isStudioUnpublishedTickEligible(eligible)).toBe(true);
		// A named local block / local failure is the wedge
		// itself, still eligible.
		expect(
			isStudioUnpublishedTickEligible({
				...eligible,
				activationBlockReason: 'master-context-not-running',
			}),
		).toBe(true);
		expect(
			isStudioUnpublishedTickEligible({
				...eligible,
				sendActiveFailureCount: 3,
				sendActiveFailureReason: 'master-sender-unproven',
			}),
		).toBe(true);
		// Every ineligible period: not wanted, published /
		// unknown, not routed, gate closed (intended
		// silence), PCM absent/stale/unknown, external
		// activation blocks, non-local failures.
		const ineligible = [
			{...eligible, bridgeWanted: false},
			{...eligible, masterPublished: true},
			{...eligible, masterPublished: null},
			{...eligible, publishMaster: false},
			{...eligible, masterGateClosed: true},
			{...eligible, masterPcmFresh: false},
			{...eligible, masterPcmFresh: null},
			{...eligible, activationBlockReason: 'gate-ack-failed'},
			{...eligible, activationBlockReason: 'fixed-input-capture-failed'},
			{...eligible, activationBlockReason: 'activity-claim-refused'},
			{...eligible, activationBlockReason: 'bridge-stop-failed'},
			{
				...eligible,
				sendActiveFailureCount: 3,
				sendActiveFailureReason: 'master-content-silent',
			},
			{
				...eligible,
				sendActiveFailureCount: 3,
				sendActiveFailureReason: 'voice-send-listener-timeout',
			},
			{...eligible, sendActiveFailureCount: 1, sendActiveFailureReason: null},
		];
		for (const evidence of ineligible) {
			expect(isStudioUnpublishedTickEligible(evidence)).toBe(false);
			// Ineligible ticks never accumulate and reset any
			// count already built up.
			expect(nextStudioUnpublishedTicks(0, evidence)).toBe(0);
			expect(nextStudioUnpublishedTicks(4, evidence)).toBe(0);
		}
		// A long ineligible period cannot pre-charge the
		// bound: after 60 muted/PCM-absent ticks the first
		// eligible tick counts 1, and escalation still needs
		// the full sustained eligible run.
		let ticks = 0;
		for (let i = 0; i < 60; i += 1) {
			ticks = nextStudioUnpublishedTicks(ticks, {...eligible, masterGateClosed: true});
		}
		expect(ticks).toBe(0);
		for (let i = 0; i < STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS - 1; i += 1) {
			ticks = nextStudioUnpublishedTicks(ticks, eligible);
		}
		expect(ticks).toBe(STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS - 1);
		expect(
			shouldStudioForceBridgeRestart({
				hasParticipant: true,
				hasHandle: true,
				consecutiveUnpublishedTicks: ticks,
				msSinceLastForceRestart: null,
				...eligible,
			}),
		).toBe(false);
		// One ineligible tick mid-run resets the grace period.
		ticks = nextStudioUnpublishedTicks(ticks, {...eligible, masterPcmFresh: false});
		expect(ticks).toBe(0);
		for (let i = 0; i < STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS; i += 1) {
			ticks = nextStudioUnpublishedTicks(ticks, eligible);
		}
		expect(ticks).toBe(STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS);
		// Sustained eligible evidence escalates, with the
		// 15s-doubling-to-120s backoff spacing unchanged.
		const decision = {
			hasParticipant: true,
			hasHandle: true,
			consecutiveUnpublishedTicks: ticks,
			msSinceLastForceRestart: null as number | null,
			...eligible,
		};
		expect(shouldStudioForceBridgeRestart(decision)).toBe(true);
		expect(
			shouldStudioForceBridgeRestart({
				...decision,
				forceRestartCount: 9,
				msSinceLastForceRestart: 119_999,
			}),
		).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...decision,
				forceRestartCount: 9,
				msSinceLastForceRestart: 120_000,
			}),
		).toBe(true);
	});

	it('unpublished ticks are bound to handle identity and never inherited', () => {
		const eligible = {
			bridgeWanted: true,
			masterPublished: false as boolean | null,
			publishMaster: true,
			masterPcmFresh: true as boolean | null,
			masterGateClosed: false,
			activationBlockReason: null as string | null,
			sendActiveFailureCount: 0,
			sendActiveFailureReason: null as string | null,
		};
		const decisionFor = (ticks: number, msSinceLastForceRestart: number | null = null) =>
			shouldStudioForceBridgeRestart({
				hasParticipant: true,
				hasHandle: true,
				consecutiveUnpublishedTicks: ticks,
				msSinceLastForceRestart,
				forceRestartCount: 9,
				...eligible,
			});
		const oldHandle = {id: 'old'};
		const newHandle = {id: 'new'};
		// Same handle: eligible ticks accumulate to the bound.
		let state = nextStudioUnpublishedTickState({handle: null, ticks: 0}, oldHandle, eligible);
		expect(state).toEqual({handle: oldHandle, ticks: 1});
		for (let i = 1; i < STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS; i += 1) {
			state = nextStudioUnpublishedTickState(state, oldHandle, eligible);
		}
		expect(state.ticks).toBe(STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS);
		expect(decisionFor(state.ticks)).toBe(true);
		// Handle replaced between ticks (forced restart /
		// settings / participant change): the fresh bridge
		// starts from zero, so its first eligible tick is 1
		// — never the inherited bound — and even an expired
		// 120 s-cap backoff cannot fire on the old evidence.
		state = nextStudioUnpublishedTickState(state, newHandle, eligible);
		expect(state).toEqual({handle: newHandle, ticks: 1});
		expect(decisionFor(state.ticks)).toBe(false);
		expect(decisionFor(state.ticks, 120_000)).toBe(false);
		// The new handle needs its own full sustained
		// eligible run; backoff spacing is unchanged.
		for (let i = 1; i < STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS - 1; i += 1) {
			state = nextStudioUnpublishedTickState(state, newHandle, eligible);
			expect(decisionFor(state.ticks, 120_000)).toBe(false);
		}
		state = nextStudioUnpublishedTickState(state, newHandle, eligible);
		expect(state.ticks).toBe(STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS);
		expect(decisionFor(state.ticks, 119_999)).toBe(false);
		expect(decisionFor(state.ticks, 120_000)).toBe(true);
		// Replacement observed through a null-handle tick:
		// no accumulation while handle-less, next handle
		// still starts at 1.
		state = nextStudioUnpublishedTickState(state, null, eligible);
		expect(state).toEqual({handle: null, ticks: 0});
		state = nextStudioUnpublishedTickState(state, oldHandle, eligible);
		expect(state).toEqual({handle: oldHandle, ticks: 1});
		// Ineligible tick on the new handle resets, and a
		// further swap during the ineligible period does
		// not resurrect the old count either.
		for (let i = 1; i < STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS; i += 1) {
			state = nextStudioUnpublishedTickState(state, oldHandle, eligible);
		}
		expect(state.ticks).toBe(STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS);
		state = nextStudioUnpublishedTickState(state, newHandle, {...eligible, masterGateClosed: true});
		expect(state).toEqual({handle: newHandle, ticks: 0});
		state = nextStudioUnpublishedTickState(state, newHandle, eligible);
		expect(state).toEqual({handle: newHandle, ticks: 1});
		expect(decisionFor(state.ticks, 120_000)).toBe(false);
	});

	it('decision: sustained published-but-not-ready escalates, intended silence does not', () => {
		const published = {
			hasParticipant: true,
			hasHandle: true,
			bridgeWanted: true,
			masterPublished: true as boolean | null,
			consecutiveUnpublishedTicks: 0,
			msSinceLastForceRestart: null as number | null,
			masterReady: false,
			publishMaster: true,
			masterPcmFresh: true as boolean | null,
			masterGateClosed: false,
			consecutivePublishedNotReadyTicks:
				STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS,
			sendActiveFailureCount: 0,
			sendActiveFailureReason: null as string | null,
			activationBlockReason: null as string | null,
		};
		// Local faults only: sustained ticks with no named
		// local fault never restart (upstream/unknown).
		expect(shouldStudioForceBridgeRestart(published)).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				activationBlockReason: 'master-context-not-running',
			}),
		).toBe(true);
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				consecutivePublishedNotReadyTicks:
					STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS - 1,
			}),
		).toBe(false);
		// Repeated send-active/proof failures escalate sooner.
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				consecutivePublishedNotReadyTicks: 1,
				sendActiveFailureCount: STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES,
				sendActiveFailureReason: 'master-sender-unproven',
			}),
		).toBe(true);
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				consecutivePublishedNotReadyTicks: 1,
				sendActiveFailureCount: STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES - 1,
				sendActiveFailureReason: 'master-sender-unproven',
			}),
		).toBe(false);
		// Intended silence / not actually expected to send: no churn.
		expect(shouldStudioForceBridgeRestart({...published, masterGateClosed: true})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, masterReady: true})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, publishMaster: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, bridgeWanted: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, hasHandle: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, hasParticipant: false})).toBe(false);
		// PCM absent/stale is upstream self-recovery's job.
		expect(shouldStudioForceBridgeRestart({...published, masterPcmFresh: false})).toBe(false);
		expect(shouldStudioForceBridgeRestart({...published, masterPcmFresh: null})).toBe(false);
		// External blocks and adapter timeouts cannot be
		// cleared by a fresh bridge; bridge-local blocks can.
		for (const activationBlockReason of [
			'gate-ack-failed',
			'fixed-input-capture-failed',
			'standard-mic-unresolved',
			'master-not-routed',
			'bridge-not-wanted',
			'studio-pcm-stopped',
			'bridge-stop-failed',
		]) {
			expect(shouldStudioForceBridgeRestart({...published, activationBlockReason})).toBe(false);
		}
		for (const activationBlockReason of [
			'master-context-not-running',
			'master-context-sample-rate-mismatch',
			'studio-pcm-rate-invalid',
			'studio-pcm-rate-unmeasured',
		]) {
			expect(shouldStudioForceBridgeRestart({...published, activationBlockReason})).toBe(true);
		}
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				sendActiveFailureCount: STUDIO_FORCE_BRIDGE_RESTART_AFTER_SEND_ACTIVE_FAILURES,
				sendActiveFailureReason: 'voice-send-listener-timeout',
			}),
		).toBe(false);
		// Bounded churn: same minimum interval as unpublished.
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				msSinceLastForceRestart: STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS - 1,
			}),
		).toBe(false);
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				activationBlockReason: 'master-context-not-running',
				msSinceLastForceRestart: STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS,
			}),
		).toBe(true);
		// Capped backoff: second restart waits 30 s.
		expect(
			shouldStudioForceBridgeRestart({
				...published,
				activationBlockReason: 'master-context-not-running',
				forceRestartCount: 1,
				msSinceLastForceRestart: STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS,
			}),
		).toBe(false);
	});

	it('escalates to a fresh bridge when replayed intents never publish', async () => {
		fakeDecisionTimers();
		const before = getStudioVoiceHopCounters();
		let stops = 0;
		const wanted = {
			activity: {inCall: true, liveSharing: false},
			settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}},
		};
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockImplementation(async () => ({
			stop: async () => {
				stops += 1;
			},
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			// PCM fresh (upstream delivering) but never
			// publishes, with a named bridge-local fault
			// (context not running): the local publish wedge.
			lastMasterPcmMonoMs: () => performance.now(),
			contextSampleRate: () => 48_000,
			contextState: () => 'suspended',
			setSendActive: async () => undefined,
			updateSettings: async () => undefined,
			masterPublished: () => false,
		}));
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ({
					gateAck: {
						ok: true,
						engineAcked: true,
						error: null,
						voiceSendMuted: activity.voiceSendMuted ?? false,
						pushToTalkGated: activity.pushToTalkGated ?? false,
						masterSendBlocked: activity.masterSendBlocked ?? false,
						playbackRoute: activity.playbackRoute,
						failed: false,
						snapshot: {
							failed: false,
							desired: {
								voiceSendMuted: activity.voiceSendMuted ?? false,
								pushToTalkGated: activity.pushToTalkGated ?? false,
								masterSendBlocked: activity.masterSendBlocked ?? false,
								playbackRoute: activity.playbackRoute,
							},
							lastEngineAckAtMs: Date.now(),
							lastEngineAck: {
								voiceSendMuted: activity.voiceSendMuted ?? false,
								pushToTalkGated: activity.pushToTalkGated ?? false,
								masterSendBlocked: activity.masterSendBlocked ?? false,
								playbackRoute: activity.playbackRoute,
							},
							lastError: null,
							counters: {attempts: 3000, successes: 1, failures: 0, recoveries: 0, superseded: 0},
						},
					},
				}),
			},
			fluxerStudioPcm: {
				getState: async () => wanted,
				onState: () => () => undefined,
			},
		};
		// Gate open with a real ack: silence is not intended,
		// so sustained unpublished is a local wedge.
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(0);
			expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalledTimes(1);
			// Wedged bridge: wanted, handle exists, never publishes.
			// Replayed intents dedupe; escalation must restart it.
			await vi.advanceTimersByTimeAsync(
				STUDIO_SELF_RECOVERY_INTERVAL_MS * STUDIO_FORCE_BRIDGE_RESTART_AFTER_TICKS,
			);
			expect(stops).toBeGreaterThanOrEqual(1);
			expect(bridgeMock.startStudioPcmBridge.mock.calls.length).toBeGreaterThanOrEqual(2);
			const after = getStudioVoiceHopCounters();
			expect(after.forceBridgeRestarts).toBeGreaterThan(before.forceBridgeRestarts);
		} finally {
			notifyStudioRoomDisconnected();
			vi.useRealTimers();
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
			delete (globalThis as Record<string, unknown>).window;
		}
	});

	it('escalates to a fresh bridge when published Master never becomes ready', async () => {
		const before = getStudioVoiceHopCounters();
		let stops = 0;
		const wanted = {
			activity: {inCall: true, liveSharing: false},
			settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}},
		};
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockImplementation(async () => ({
			stop: async () => {
				stops += 1;
			},
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			// PCM fresh, publication present, but unmute/proof
			// keeps failing: the published-but-dead gap.
			lastMasterPcmMonoMs: () => performance.now(),
			setSendActive: async (active: boolean) => {
				if (active) throw new Error('unmute wedged');
			},
			updateSettings: async () => undefined,
			masterPublished: () => true,
		}));
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				// Echo a successful gate ack so activation is
				// not blocked by gate-ack-failed.
				updateActivity: async (activity: Record<string, unknown>) => ({
					gateAck: {
						ok: true,
						engineAcked: true,
						error: null,
						voiceSendMuted: activity.voiceSendMuted ?? false,
						pushToTalkGated: activity.pushToTalkGated ?? false,
						masterSendBlocked: activity.masterSendBlocked ?? false,
						playbackRoute: activity.playbackRoute,
						failed: false,
						snapshot: {
							failed: false,
							desired: {
								voiceSendMuted: activity.voiceSendMuted ?? false,
								pushToTalkGated: activity.pushToTalkGated ?? false,
								masterSendBlocked: activity.masterSendBlocked ?? false,
								playbackRoute: activity.playbackRoute,
							},
							lastEngineAckAtMs: Date.now(),
							lastEngineAck: {
								voiceSendMuted: activity.voiceSendMuted ?? false,
								pushToTalkGated: activity.pushToTalkGated ?? false,
								masterSendBlocked: activity.masterSendBlocked ?? false,
								playbackRoute: activity.playbackRoute,
							},
							lastError: null,
							counters: {attempts: 3001, successes: 1, failures: 0, recoveries: 0, superseded: 0},
						},
					},
				}),
			},
			fluxerStudioPcm: {
				getState: async () => wanted,
				onState: () => () => undefined,
			},
		};
		// Gate open: silence is not intended.
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
		fakeDecisionTimers();
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(0);
			expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalledTimes(1);
			// Advance past both the published-not-ready tick
			// bound and the shared forced-restart minimum
			// interval (a prior test's forced restart shares
			// the module clock).
			await vi.advanceTimersByTimeAsync(
				STUDIO_FORCE_BRIDGE_RESTART_MIN_INTERVAL_MS +
					STUDIO_SELF_RECOVERY_INTERVAL_MS *
						STUDIO_FORCE_BRIDGE_RESTART_PUBLISHED_NOT_READY_AFTER_TICKS,
			);
			expect(stops).toBeGreaterThanOrEqual(1);
			expect(bridgeMock.startStudioPcmBridge.mock.calls.length).toBeGreaterThanOrEqual(2);
			const after = getStudioVoiceHopCounters();
			expect(after.publishedNotReadySelfRecoveryTicks).toBeGreaterThan(
				before.publishedNotReadySelfRecoveryTicks,
			);
			expect(after.forceBridgeRestartsPublishedNotReady).toBeGreaterThan(
				before.forceBridgeRestartsPublishedNotReady,
			);
			expect(after.forceBridgeRestarts).toBeGreaterThan(before.forceBridgeRestarts);
		} finally {
			notifyStudioRoomDisconnected();
			vi.useRealTimers();
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
			delete (globalThis as Record<string, unknown>).window;
		}
	});
});

describe('claim/activity/consumer + orphan finite resolution (H-3/H-4)', () => {
	it('claim reply: old main unverified, granted/refused/standby/mismatch separated, no ids kept', () => {
		expect(evaluateStudioActivityClaimReply({}, true).verdict).toBe('unverified');
		expect(evaluateStudioActivityClaimReply({claim: {isOwner: true}}, true).verdict).toBe('granted');
		expect(evaluateStudioActivityClaimReply({pcmClaim: {isOwner: false, ownerWebContentsId: 9}}, true).verdict).toBe('refused');
		expect(evaluateStudioActivityClaimReply({claimAck: {isStandby: true}}, true).verdict).toBe('standby');
		expect(evaluateStudioActivityClaimReply({activity: {inCall: false}}, true).verdict).toBe('mismatch');
		expect(evaluateStudioActivityClaimReply({claim: {isOwner: false}}, false).verdict).not.toBe('refused');
		// Named consumer-disqualified automatic refusal: not
		// unverified (the pcmClaim:null silent loop), not
		// granted, recoverable carried through.
		expect(
			evaluateStudioActivityClaimReply(
				{
					pcmClaim: {
						claimed: false,
						reason: 'pcm-target-consumer-disqualified',
						consumerDisqualified: true,
						provisional: false,
						recoverable: true,
						explicitRecoveryRequired: true,
					},
				},
				true,
			),
		).toEqual({
			verdict: 'refused',
			reason: 'pcm-target-consumer-disqualified',
			consumerDisqualified: true,
			recoverable: true,
		});
		// Provisional re-election is neither granted nor refused.
		expect(
			evaluateStudioActivityClaimReply(
				{pcmClaim: {claimed: true, consumerDisqualified: true, provisional: true}},
				true,
			).verdict,
		).toBe('provisional');
		// Precedence: a preceding refused record wins over a
		// later provisional one, and a later refusal overrides
		// an earlier provisional — provisional is a verdict,
		// not a flag sighting.
		expect(
			evaluateStudioActivityClaimReply(
				{claim: {claimed: false}, pcmClaim: {claimed: true, provisional: true}},
				true,
			).verdict,
		).toBe('refused');
		expect(
			evaluateStudioActivityClaimReply(
				{claim: {claimed: true, provisional: true}, pcmClaim: {claimed: false}},
				true,
			).verdict,
		).toBe('refused');
		// Disqualified claimant serving by promotion is refused,
		// never granted by wiring.
		expect(
			evaluateStudioActivityClaimReply(
				{pcmClaim: {claimed: true, consumerDisqualified: true, provisional: false}},
				true,
			).verdict,
		).toBe('refused');
	});
	it('orphan releases only silent, at deadline or rejoin', () => {
		const silent = {stopped: true, subscribed: false, tracksSilent: true, contextsClosed: true, publicationsEndedOrAbsent: true, feedsClosed: true};
		expect(shouldStudioReleaseOrphan({ageMs: STUDIO_ORPHAN_BIND_DEADLINE_MS, rejoin: false, evidence: silent})).toBe(true);
		expect(shouldStudioReleaseOrphan({ageMs: 0, rejoin: true, evidence: silent})).toBe(true);
		expect(shouldStudioReleaseOrphan({ageMs: 0, rejoin: false, evidence: silent})).toBe(false);
		expect(shouldStudioReleaseOrphan({ageMs: 99999, rejoin: true, evidence: {...silent, tracksSilent: false}})).toBe(false);
		expect(shouldStudioReleaseOrphan({ageMs: 99999, rejoin: true, evidence: null})).toBe(false);
		// Stop-START evidence (disabled tracks, hung unpublish,
		// open contexts / live old publication) never releases.
		for (const weak of [{contextsClosed: false}, {publicationsEndedOrAbsent: false}, {feedsClosed: false}, {subscribed: true}, {stopped: false}]) {
			expect(shouldStudioReleaseOrphan({ageMs: 99999, rejoin: true, evidence: {...silent, ...weak}})).toBe(false);
		}
		expect(shouldStudioReleaseOrphan({ageMs: 99999, rejoin: true, evidence: {stopped: true, subscribed: false, tracksSilent: true}})).toBe(false);
	});
	const install = (reply: unknown) => {
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockResolvedValue({
			stop: async () => undefined, voiceSend: 'master', publishMaster: true,
			firstMasterPcm: Promise.resolve(false), lastMasterPcmMonoMs: () => 0,
			setSendActive: async () => undefined, updateSettings: async () => undefined,
			masterPublished: () => false,
		});
		const notWanted = {activity: {inCall: false, liveSharing: false}, settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}}};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {updateActivity: async () => reply},
			fluxerStudioPcm: {getState: async () => notWanted, onState: () => () => undefined},
		};
	};
	it('joined participant + desynced activity starts the bridge at the deadline', async () => {
		fakeDecisionTimers(); install({});
		const before = getStudioVoiceHopCounters();
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(0);
			expect(bridgeMock.startStudioPcmBridge).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(4_000);
			expect(bridgeMock.startStudioPcmBridge).toHaveBeenCalled();
			const after = getStudioVoiceHopCounters();
			expect(after.activityDesyncBridgeStarts).toBe(before.activityDesyncBridgeStarts + 1);
			expect(after.activityConsumerMismatchTicks).toBeGreaterThan(before.activityConsumerMismatchTicks);
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
	it('explicitly refused claim is never overridden by local truth', async () => {
		fakeDecisionTimers(); install({claim: {isOwner: false, reason: 'claim-refused'}});
		const before = getStudioVoiceHopCounters();
		try {
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(6_000);
			expect(bridgeMock.startStudioPcmBridge).not.toHaveBeenCalled();
			const after = getStudioVoiceHopCounters();
			expect(after.activityClaimRefusals).toBeGreaterThan(before.activityClaimRefusals);
			expect(after.activityReelectionRequests).toBeGreaterThan(before.activityReelectionRequests);
			expect(after.lastActivityClaimVerdict).toBe('refused');
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
	it('consumer-disqualified refusal stops automatic re-assert loop; explicit entries resume', async () => {
		fakeDecisionTimers();
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockResolvedValue({
			stop: async () => undefined, voiceSend: 'master', publishMaster: true,
			firstMasterPcm: Promise.resolve(false), lastMasterPcmMonoMs: () => 0,
			setSendActive: async () => undefined, updateSettings: async () => undefined,
			masterPublished: () => false,
		});
		const refusal = {
			pcmClaim: {
				claimed: false,
				reason: 'pcm-target-consumer-disqualified',
				consumerDisqualified: true,
				provisional: false,
				recoverable: true,
				explicitRecoveryRequired: true,
			},
		};
		let reply: unknown = refusal;
		const activities: Array<Record<string, unknown>> = [];
		let getStateCalls = 0;
		const notWanted = {activity: {inCall: false, liveSharing: false}, settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}}};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					activities.push(activity);
					return reply;
				},
			},
			fluxerStudioPcm: {
				getState: async () => {
					getStateCalls += 1;
					return notWanted;
				},
				onState: () => () => undefined,
			},
		};
		const inCallReports = () => activities.filter((a) => a.inCall === true);
		const before = getStudioVoiceHopCounters();
		try {
			// Automatic reconnect report: one named refusal,
			// no immediate re-election, no 1 s re-assert loop,
			// no getState refetch churn while latched.
			notifyStudioRoomConnected({} as never, undefined, {explicitJoin: false});
			await vi.advanceTimersByTimeAsync(0);
			expect(inCallReports()).toHaveLength(1);
			const getStateAfterJoin = getStateCalls;
			await vi.advanceTimersByTimeAsync(5_000);
			expect(inCallReports()).toHaveLength(1);
			expect(getStateCalls).toBe(getStateAfterJoin);
			const latched = getStudioVoiceHopCounters();
			expect(latched.activityConsumerDisqualifiedRefusals).toBe(
				before.activityConsumerDisqualifiedRefusals + 1,
			);
			expect(latched.selfRecoverySuppressedConsumerDisqualifiedTicks).toBeGreaterThanOrEqual(5);
			expect(latched.lastActivityClaimVerdict).toBe('refused');
			expect(latched.lastActivityClaimReason).toBe('pcm-target-consumer-disqualified');
			// Badge one-click explicit recovery resumes
			// self-recovery (proof still decides in main).
			reply = {pcmClaim: {claimed: true, reason: 'pcm-target-claimed'}};
			notifyStudioPcmClaimExplicitRecovery('voice');
			await vi.advanceTimersByTimeAsync(1_000);
			expect(inCallReports().length).toBeGreaterThanOrEqual(2);
			expect(inCallReports().at(-1)).not.toHaveProperty('explicitOperation');
			// Explicit user join entry is not blocked by a
			// fresh refusal latch and carries the binding;
			// provisional reply is named, not granted.
			reply = refusal;
			notifyStudioRoomConnected({} as never, undefined, {explicitJoin: false});
			await vi.advanceTimersByTimeAsync(0);
			const beforeExplicit = inCallReports().length;
			await vi.advanceTimersByTimeAsync(3_000);
			expect(inCallReports()).toHaveLength(beforeExplicit);
			reply = {
				pcmClaim: {claimed: true, reason: 'pcm-target-claimed', consumerDisqualified: true, provisional: true},
			};
			notifyStudioRoomConnected({} as never, undefined, {explicitJoin: true});
			await vi.advanceTimersByTimeAsync(0);
			expect(inCallReports().length).toBe(beforeExplicit + 1);
			expect(inCallReports().at(-1)).toMatchObject({explicitOperation: 'voice-join'});
			expect(getStudioVoiceHopCounters().lastActivityClaimVerdict).toBe('provisional');
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});

});
