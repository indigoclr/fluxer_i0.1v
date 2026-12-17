// SPDX-License-Identifier: AGPL-3.0-or-later
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {formatAudioDebugValue} from '../studio/AudioDebugFormat';
import {localSpeakingSuppressionReason} from './VoiceLocalSpeakingGate';
import {
	advancePostSendSpeaking,
	getLocalSpeakingDiagnostics,
	INITIAL_POST_SEND_SPEAKING,
	POST_SEND_ATTACK_PEAK,
	POST_SEND_RELEASE_HOLD_MS,
	POST_SEND_REPORT_STALE_MS,
	POST_SEND_SUSTAIN_PEAK,
	type PostSendSpeakingState,
	type PostSendWorkletSample,
} from './VoiceLocalSpeakingEvidence';
import {VoiceLocalSpeakingDetector, type LocalSpeakingStudioSurface} from './VoiceSpeakingDetection';
import {advanceSpeakingHysteresis, SILENT_SPEAKING_HYSTERESIS} from './VoiceSpeakingThreshold';
import {isVoiceEngineV2AppParticipantSpeaking} from './v2/VoiceEngineV2AppSelectors';
import {resolveVoiceParticipantSpeaking} from '../components/VoiceParticipantDisplayState';

/** 100 ms worklet report: 4800 rendered frames per step. */
function report(
	atMs: number,
	steps: number,
	audible: number,
	peak: number,
	nonSilent = audible,
): PostSendWorkletSample {
	return {
		renderedFrames: steps * 4800,
		renderedAudibleFrames: audible,
		renderedNonSilentFrames: nonSilent,
		renderedPeakSinceReport: peak,
		lastReportAtMs: atMs,
	};
}

const LOUD = 0.2;
function lit(): PostSendSpeakingState {
	let state = advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, report(1000, 1, 0, 0), true, 1000);
	state = advancePostSendSpeaking(state, report(1100, 2, 4000, LOUD), true, 1100);
	expect(state.speaking).toBe(true);
	return state;
}

describe('post-send speaking delta (green = send evidence)', () => {
	it('first report only baselines; an interval peak with no delta never lights', () => {
		const state = advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, report(1000, 5, 20000, LOUD), true, 1000);
		expect(state.speaking).toBe(false);
		expect(state.audibleDelta).toBeNull();
		// Peak field loud but audible counter did not advance.
		const next = advancePostSendSpeaking(state, report(1100, 6, 20000, LOUD), true, 1100);
		expect(next.speaking).toBe(false);
		expect(next.audibleDelta).toBe(0);
	});

	it('silent reports stay dark; advancing audible frames at meter floor light', () => {
		let state = advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, report(1000, 1, 0, 0), true, 1000);
		state = advancePostSendSpeaking(state, report(1100, 2, 0, 0), true, 1100);
		expect(state.speaking).toBe(false);
		state = advancePostSendSpeaking(state, report(1200, 3, 10, POST_SEND_ATTACK_PEAK), true, 1200);
		expect(state.speaking).toBe(true);
		expect(state.audibleDelta).toBe(10);
	});

	it('peak boundary acceptance is explicit: exactly -60 attacks, just below does not; exactly -66 sustains, just below does not refresh', () => {
		const base = () =>
			advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, report(1000, 1, 0, 0), true, 1000);
		// Exactly at the attack boundary: accepted.
		expect(
			advancePostSendSpeaking(base(), report(1100, 2, 4000, POST_SEND_ATTACK_PEAK), true, 1100)
				.speaking,
		).toBe(true);
		// One epsilon below: rejected, however close.
		expect(
			advancePostSendSpeaking(
				base(),
				report(1100, 2, 4000, POST_SEND_ATTACK_PEAK * (1 - Number.EPSILON * 4)),
				true,
				1100,
			).speaking,
		).toBe(false);
		// Exactly at sustain while lit: hold refreshes.
		let state = lit();
		state = advancePostSendSpeaking(state, report(1200, 3, 8000, POST_SEND_SUSTAIN_PEAK), true, 1200);
		state = advancePostSendSpeaking(
			state,
			report(1200, 3, 8000, POST_SEND_SUSTAIN_PEAK),
			true,
			1200 + POST_SEND_RELEASE_HOLD_MS - 1,
		);
		expect(state.speaking).toBe(true);
		// Just below sustain while lit: no refresh, so the hold
		// from the 1100 attack expires on schedule.
		state = lit();
		state = advancePostSendSpeaking(
			state,
			report(1200, 3, 8000, POST_SEND_SUSTAIN_PEAK * (1 - Number.EPSILON * 4)),
			true,
			1200,
		);
		state = advancePostSendSpeaking(
			state,
			report(1200, 3, 8000, 0),
			true,
			1100 + POST_SEND_RELEASE_HOLD_MS,
		);
		expect(state.speaking).toBe(false);
	});

	it('below the -60 dBFS meter floor does not attack (stated limit)', () => {
		let state = advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, report(1000, 1, 0, 0), true, 1000);
		state = advancePostSendSpeaking(state, report(1100, 2, 4000, POST_SEND_ATTACK_PEAK / 2), true, 1100);
		expect(state.speaking).toBe(false);
	});

	it('mixer mute / input volume 0 (no delta) extinguishes inside the bound', () => {
		let state = lit();
		// Mute lands: rendered frames keep flowing, audible stops.
		state = advancePostSendSpeaking(state, report(1200, 3, 4000, 0), true, 1200);
		expect(state.speaking).toBe(true); // release hold, not yet expired
		state = advancePostSendSpeaking(state, report(1200, 3, 4000, 0), true, 1100 + POST_SEND_RELEASE_HOLD_MS);
		expect(state.speaking).toBe(false);
		// And stays dark however long silence continues.
		state = advancePostSendSpeaking(state, report(2000, 11, 4000, 0), true, 2000);
		expect(state.speaking).toBe(false);
	});

	it('hysteresis: sustain-level audio holds without flicker, dark stays dark', () => {
		let state = lit();
		let audible = 4000;
		for (let step = 3; step <= 12; step += 1) {
			audible += 500;
			// Between sustain and attack: would never attack,
			// must never drop a lit green either.
			state = advancePostSendSpeaking(
				state,
				report(1000 + step * 100, step, audible, POST_SEND_SUSTAIN_PEAK),
				true,
				1000 + step * 100,
			);
			expect(state.speaking).toBe(true);
		}
	});

	it('frozen counters / stale report extinguishes outright', () => {
		const state = lit();
		const frozen = advancePostSendSpeaking(
			state,
			report(1100, 2, 4000, LOUD),
			true,
			1100 + POST_SEND_REPORT_STALE_MS + 1,
		);
		expect(frozen.speaking).toBe(false);
		expect(frozen.audibleFrames).toBeNull(); // recovery must re-prove a delta
	});

	it('counter reset (worklet/track restart) re-baselines dark, then relights on delta', () => {
		let state = lit();
		state = advancePostSendSpeaking(state, report(1300, 1, 3000, LOUD), true, 1300);
		expect(state.speaking).toBe(false);
		expect(state.rebaselines).toBe(1);
		state = advancePostSendSpeaking(state, report(1400, 2, 7000, LOUD), true, 1400);
		expect(state.speaking).toBe(true);
	});

	it('dead surface or absent counters are dark, never assumed', () => {
		expect(advancePostSendSpeaking(lit(), report(1200, 3, 8000, LOUD), false, 1200).speaking).toBe(false);
		expect(advancePostSendSpeaking(lit(), null, true, 1200).speaking).toBe(false);
	});
});

describe('suppression and display governance', () => {
	it('names each suppression; mixer state is not a suppression input', () => {
		const base = {selfDeaf: false, effectiveSelfMute: false, hasMicrophonePublication: true, microphonePublicationMuted: false};
		expect(localSpeakingSuppressionReason(base)).toBeNull();
		expect(localSpeakingSuppressionReason({...base, selfDeaf: true})).toBe('self-deaf');
		expect(localSpeakingSuppressionReason({...base, effectiveSelfMute: true})).toBe('effective-self-mute');
		expect(localSpeakingSuppressionReason({...base, hasMicrophonePublication: false})).toBe('no-publication');
		expect(localSpeakingSuppressionReason({...base, microphonePublicationMuted: true})).toBe('publication-muted');
	});

	it('local green ignores stale SFU; remote keeps the union', () => {
		expect(isVoiceEngineV2AppParticipantSpeaking({isLocal: true, isSpeaking: true, isAudioLevelSpeaking: false})).toBe(false);
		expect(isVoiceEngineV2AppParticipantSpeaking({isLocal: true, isSpeaking: false, isAudioLevelSpeaking: true})).toBe(true);
		expect(isVoiceEngineV2AppParticipantSpeaking({isLocal: false, isSpeaking: true, isAudioLevelSpeaking: false})).toBe(true);
		const args = {voiceState: null, localSelfMute: false, permissionMuted: false};
		expect(
			resolveVoiceParticipantSpeaking({
				...args,
				participant: {isSpeaking: true, isAudioLevelSpeaking: false},
				isLocalConnection: true,
			}),
		).toBe(false);
		expect(
			resolveVoiceParticipantSpeaking({
				...args,
				participant: {isSpeaking: true, isAudioLevelSpeaking: false, isMicrophoneEnabled: true},
				isLocalConnection: false,
			}),
		).toBe(true);
	});

	it('standard-track RMS hysteresis: audible lights, silence releases', () => {
		let state = advanceSpeakingHysteresis(SILENT_SPEAKING_HYSTERESIS, 0.05, 1000);
		expect(state.speaking).toBe(true);
		state = advanceSpeakingHysteresis(state, 0, 1100);
		expect(state.speaking).toBe(true);
		state = advanceSpeakingHysteresis(state, 0, 1400);
		expect(state.speaking).toBe(false);
	});
});

describe('detector wiring (current surface every tick)', () => {
	it('studio delta lights, suppression kills at once, ended track stays dark, debug survives sanitizer', () => {
		let sample: PostSendWorkletSample | null = report(1000, 1, 0, 0);
		let suppression: string | null = null;
		let readyState = 'live';
		const surface = (): LocalSpeakingStudioSurface => ({
			track: {readyState, enabled: true} as MediaStreamTrack,
			sample,
			masterPublished: true,
			destinationMuted: false,
			contextState: 'running',
		});
		const changes: Array<boolean> = [];
		const detector = new VoiceLocalSpeakingDetector({
			readStudio: surface,
			readStandardTrack: () => {
				throw new Error('standard track must not be consulted beside Studio');
			},
			readContext: () => ({suppressionReason: suppression, sfuSpeaking: true}),
			onChange: () => changes.push(detector.speaking),
		});
		try {
			detector.tick(1000);
			expect(detector.speaking).toBe(false);
			sample = report(1100, 2, 4000, LOUD);
			detector.tick(1100);
			expect(detector.speaking).toBe(true);
			// Call mute / PTT: immediate, and the pre-mute hold
			// cannot relight without new audio.
			suppression = 'effective-self-mute';
			detector.tick(1150);
			expect(detector.speaking).toBe(false);
			suppression = null;
			detector.tick(1160);
			expect(detector.speaking).toBe(false);
			sample = report(1200, 3, 8000, LOUD);
			detector.tick(1200);
			expect(detector.speaking).toBe(true);
			// Ended Master track: dark whatever counters say.
			readyState = 'ended';
			sample = report(1300, 4, 12000, LOUD);
			detector.tick(1300);
			expect(detector.speaking).toBe(false);
			expect(changes).toEqual([true, false, true, false]);
			const debug = getLocalSpeakingDiagnostics();
			expect(debug?.source).toBe('studio-post-send');
			expect(debug?.sfuSpeaking).toBe(true);
			expect(debug?.localSpeaking).toBe(false);
			const text = formatAudioDebugValue(
				{...debug, audibleDelta: 4000, masterOutIntervalPeakDb: -14, lastAboveAgeMs: 50, lastReportAgeMs: 10},
				1400,
			);
			for (const key of [
				'source=studio-post-send',
				'localSpeaking=false',
				'sfuSpeaking=true',
				'suppressed=false',
				'trackLive=false',
				'trackCurrent=true',
				'contextState=running',
				'audibleDelta=4000',
				'levelBasis=studio-master-out-peak',
				'masterOutIntervalPeakDb=-14',
				'masterOutPeakAttackThresholdDb=-60',
				'masterOutPeakSustainThresholdDb=-66',
				'standardAnalyserRmsDb=なし',
				'standardRmsThresholdDb=なし',
				'releaseHoldMs=180',
				'lastReportAgeMs=10',
				'lastAboveAgeMs=50',
				'rebaselines=0',
			]) {
				expect(text).toContain(key);
			}
		} finally {
			detector.dispose();
		}
		expect(getLocalSpeakingDiagnostics()?.detectorActive).toBe(false);
	});

	it('no fixed-open gate and no saved VAD threshold in the detector path', () => {
		const read = (name: string): string =>
			readFileSync(join(__dirname, name), 'utf8').replace(/\r\n/g, '\n');
		const adapter = read('v2/VoiceEngineV2AppMediaExecutionAdapter.tsx');
		const detection = read('VoiceSpeakingDetection.ts');
		const evidence = read('VoiceLocalSpeakingEvidence.ts');
		expect(adapter).not.toContain('open: true');
		expect(detection).not.toContain('LocalTransmitGate');
		expect(detection).not.toContain('gate.open');
		for (const source of [detection, evidence]) {
			expect(source).not.toContain('getLocalSpeakingThresholdRms');
			expect(source).not.toContain('vadThreshold');
			expect(source).not.toContain('getVadThreshold');
		}
		expect(adapter).toContain('getStudioMasterPostSendEvidence()');
		expect(adapter).toContain('new VoiceLocalSpeakingDetector({');
	});
});

describe('post-send speaking monotonic freshness (wall steps)', () => {
	const monoReport = (wallMs: number, monoMs: number, steps: number, audible: number, peak: number) => ({
		...report(wallMs, steps, audible, peak),
		lastReportMonoMs: monoMs,
	});
	it('wall step forwards does not extinguish a live green; step backwards does not extend a dead one', () => {
		let state = advancePostSendSpeaking(INITIAL_POST_SEND_SPEAKING, monoReport(1_000_000, 1_000, 1, 0, 0), true, 1_000_000, 1_000);
		state = advancePostSendSpeaking(state, monoReport(1_000_100, 1_100, 2, 4000, LOUD), true, 1_000_100, 1_100);
		expect(state.speaking).toBe(true);
		// Wall +1 h at the next tick, mono +50 ms: still lit
		// (wall freshness read the report an hour stale).
		state = advancePostSendSpeaking(state, monoReport(1_000_100, 1_100, 2, 4000, LOUD), true, 1_000_100 + 3_600_000, 1_150);
		expect(state.speaking).toBe(true);
		// Wall -1 h, mono past the stale deadline: dark
		// (wall freshness kept the dead hop fresh).
		state = advancePostSendSpeaking(
			state,
			monoReport(1_000_100, 1_100, 2, 4000, LOUD),
			true,
			1_000_100 - 3_600_000,
			1_100 + POST_SEND_REPORT_STALE_MS + 1,
		);
		expect(state.speaking).toBe(false);
	});
});
