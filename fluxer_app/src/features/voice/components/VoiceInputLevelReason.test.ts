// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	evaluateVoiceInputLevelReason,
	formatVoiceInputLevelReasonCounters,
	getVoiceInputLevelReasonCounters,
	isSilenceSendReason,
	isVoiceInputLevelReasonSlotSuppressed,
	recordVoiceInputLevelReason,
	resetVoiceInputLevelReasonCountersForTest,
	shouldShowVoiceInputLevelReason,
	VOICE_INPUT_LEVEL_REASON_LABELS,
	VOICE_INPUT_LEVEL_REASONS,
	type VoiceInputLevelReasonInput,
} from './VoiceInputLevelReason';

const live: VoiceInputLevelReasonInput = {
	hasRoom: true,
	hasPublication: true,
	hasTrack: true,
	trackReadyState: 'live',
	trackEnabled: true,
	trackMuted: false,
	publicationMuted: false,
	contextState: 'running',
	gateAckFailed: false,
	voiceSendMuted: false,
	pushToTalkGated: false,
	masterSendBlocked: false,
	levelDb: -20,
};

describe('evaluateVoiceInputLevelReason (level 0 is never unexplained)', () => {
	it('audible only when every hop is live and level is above floor', () => {
		expect(evaluateVoiceInputLevelReason(live)).toBe('audible');
		expect(evaluateVoiceInputLevelReason({...live, levelDb: -60})).toBe('silent');
		// Unmeasured is unknown, never measured silence.
		expect(evaluateVoiceInputLevelReason({...live, levelDb: null})).toBe('level-unmeasured');
		expect(evaluateVoiceInputLevelReason({...live, levelDb: Number.NaN})).toBe('level-unmeasured');
	});

	it('distinguishes absence, track, context and gate reasons at level 0', () => {
		const zero = {...live, levelDb: -200};
		expect(evaluateVoiceInputLevelReason({...zero, hasRoom: false})).toBe('no-call');
		expect(evaluateVoiceInputLevelReason({...zero, hasPublication: false})).toBe('no-publication');
		expect(evaluateVoiceInputLevelReason({...zero, hasTrack: false})).toBe('no-track');
		expect(evaluateVoiceInputLevelReason({...zero, trackReadyState: 'ended'})).toBe('track-ended');
		expect(evaluateVoiceInputLevelReason({...zero, trackEnabled: false})).toBe('track-disabled');
		expect(evaluateVoiceInputLevelReason({...zero, trackMuted: true})).toBe('track-muted');
		expect(evaluateVoiceInputLevelReason({...zero, publicationMuted: true})).toBe('publication-muted');
		expect(evaluateVoiceInputLevelReason({...zero, contextState: null})).toBe('context-unavailable');
		expect(evaluateVoiceInputLevelReason({...zero, contextState: 'suspended'})).toBe('context-not-running');
		expect(evaluateVoiceInputLevelReason({...zero, gateAckFailed: true})).toBe('gate-ack-failed');
		expect(evaluateVoiceInputLevelReason({...zero, masterSendBlocked: true})).toBe('send-blocked');
		expect(evaluateVoiceInputLevelReason({...zero, voiceSendMuted: true})).toBe('voice-muted');
		expect(evaluateVoiceInputLevelReason({...zero, pushToTalkGated: true})).toBe('ptt-gated');
		expect(evaluateVoiceInputLevelReason(zero)).toBe('silent');
		// Unknown track state is unmeasured, not ended/disabled.
		expect(evaluateVoiceInputLevelReason({...zero, trackReadyState: null})).toBe('track-state-unmeasured');
		expect(evaluateVoiceInputLevelReason({...zero, trackEnabled: null})).toBe('track-state-unmeasured');
		// Every reason has a bottom-bar label.
		for (const label of Object.values(VOICE_INPUT_LEVEL_REASON_LABELS)) {
			expect(label.length).toBeGreaterThan(0);
		}
	});

	it('per-reason counters keep entries and evaluations, deduped across surfaces', () => {
		resetVoiceInputLevelReasonCountersForTest();
		// Every reason starts at zero and is formattable.
		const empty = getVoiceInputLevelReasonCounters();
		expect(VOICE_INPUT_LEVEL_REASONS.every((r) => empty.entries[r] === 0)).toBe(true);
		expect(formatVoiceInputLevelReasonCounters(empty)).toContain('未評価');
		recordVoiceInputLevelReason('silent', 100);
		// Second surface observing the same reason: evaluation
		// only, never a second entry.
		recordVoiceInputLevelReason('silent', 110);
		recordVoiceInputLevelReason('ptt-gated', 200);
		recordVoiceInputLevelReason('silent', 300);
		const counters = getVoiceInputLevelReasonCounters();
		expect(counters.entries.silent).toBe(2);
		expect(counters.evaluations.silent).toBe(3);
		expect(counters.entries['ptt-gated']).toBe(1);
		expect(counters.evaluations.audible).toBe(0);
		expect(counters.totalEntries).toBe(3);
		expect(counters.totalEvaluations).toBe(4);
		expect(counters.lastReason).toBe('silent');
		expect(counters.lastReasonSinceMs).toBe(300);
		const text = formatVoiceInputLevelReasonCounters(counters);
		expect(text).toContain('silent 入口2回・評価3回');
		expect(text).toContain('ptt-gated 入口1回・評価1回');
		expect(text).not.toContain('audible');
		// Snapshot is a copy: mutating it cannot rewrite evidence.
		(counters.entries as Record<string, number>).silent = 99;
		expect(getVoiceInputLevelReasonCounters().entries.silent).toBe(2);
		resetVoiceInputLevelReasonCountersForTest();
	});

	it('bottom bar shows a persistent non-audible reason, not flicker', () => {
		expect(shouldShowVoiceInputLevelReason({reason: 'silent', reasonSinceMs: 0, nowMs: 999})).toBe(false);
		expect(shouldShowVoiceInputLevelReason({reason: 'silent', reasonSinceMs: 0, nowMs: 1000})).toBe(true);
		expect(
			shouldShowVoiceInputLevelReason({
				reason: 'level-unmeasured',
				reasonSinceMs: 0,
				nowMs: 5000,
			}),
		).toBe(true);
		expect(shouldShowVoiceInputLevelReason({reason: 'audible', reasonSinceMs: 0, nowMs: 5000})).toBe(false);
		expect(shouldShowVoiceInputLevelReason({reason: 'silent', reasonSinceMs: null, nowMs: 5000})).toBe(false);
	});

	it('silence send reasons are exactly the Master/output silence class', () => {
		for (const sendReason of [
			'master-content-silent',
			'master-content-residue-silent',
			'master-worklet-not-drawing',
			'master-worklet-content-silent',
			'master-worklet-not-rendering',
			'master-worklet-rendered-silent',
			'master-worklet-counters-reset',
			'master-destination-track-muted',
		]) {
			expect(isSilenceSendReason(sendReason)).toBe(true);
		}
		for (const sendReason of [
			'fixed-input-capture-failed',
			'standard-mic-unresolved',
			'master-content-unproven',
			'master-not-routed',
			'gate-ack-failed',
			'studio-pcm-jitter-invalid',
			'not-connected',
		]) {
			expect(isSilenceSendReason(sendReason)).toBe(false);
		}
	});

	it('mixer slot stays suppressed under any no-send, never double-displays (.95 regression)', () => {
		// Pairs the 45f25654 same-cause narrowing let through:
		// input silence under a non-silence no-send, and a
		// non-silent input reason under a Master-silence
		// no-send, both showed the slot beside the chip.
		const pairs = [
			{sendReason: 'studio-pcm-jitter-invalid', reason: 'silent'},
			{sendReason: 'master-content-silent', reason: 'level-unmeasured'},
			{sendReason: 'master-worklet-not-drawing', reason: 'silent'},
			{sendReason: 'fixed-input-capture-failed', reason: 'audible'},
			{sendReason: 'gate-ack-failed', reason: 'silent'},
			{sendReason: 'master-context-not-running', reason: 'silent'},
		] as const;
		for (const pair of pairs) {
			expect(
				isVoiceInputLevelReasonSlotSuppressed({sendMode: 'unavailable', ...pair}),
			).toBe(true);
		}
		// Not suppressed once sending is not unavailable: the
		// fixed mixer slot is then the silence display.
		for (const sendMode of ['inactive', 'standard', 'master']) {
			expect(
				isVoiceInputLevelReasonSlotSuppressed({
					sendMode,
					sendReason: 'master-content-silent',
					reason: 'silent',
				}),
			).toBe(false);
		}
	});
});
