// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/features/platform/utils/AppLogger';
import {getSharedVoiceAudioContext} from '@app/features/voice/engine/VoiceSharedAudioContext';
import {
	advancePostSendSpeaking,
	clearLocalSpeakingDiagnostics,
	INITIAL_POST_SEND_SPEAKING,
	noteLocalSpeakingDiagnostics,
	POST_SEND_ATTACK_PEAK_DB,
	POST_SEND_RELEASE_HOLD_MS,
	POST_SEND_REPORT_STALE_MS,
	POST_SEND_SUSTAIN_PEAK_DB,
	speakingLevelDb,
	type PostSendSpeakingState,
	type PostSendWorkletSample,
} from '@app/features/voice/engine/VoiceLocalSpeakingEvidence';
import {
	advanceSpeakingHysteresis,
	SILENT_SPEAKING_HYSTERESIS,
	SPEAKING_AUDIBLE_RMS,
	SPEAKING_REMOTE_RELEASE_MS,
	type SpeakingHysteresis,
} from '@app/features/voice/engine/VoiceSpeakingThreshold';

const logger = new Logger('VoiceSpeakingDetection');
export const SPEAKING_ANALYSER_INTERVAL_MS = 50;
const SPEAKING_ANALYSER_FFT_SIZE = 512;
const SPEAKING_ANALYSER_SMOOTHING = 0.2;

export function computeTimeDomainRms(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sumSquares = 0;
	for (let i = 0; i < samples.length; i++) {
		const sample = samples[i]!;
		sumSquares += sample * sample;
	}
	return Math.sqrt(sumSquares / samples.length);
}

export function createSpeakingAnalyser(context: BaseAudioContext): AnalyserNode {
	const analyser = context.createAnalyser();
	analyser.fftSize = SPEAKING_ANALYSER_FFT_SIZE;
	analyser.smoothingTimeConstant = SPEAKING_ANALYSER_SMOOTHING;
	return analyser;
}

export function createSpeakingSamples(): Float32Array<ArrayBuffer> {
	return new Float32Array(new ArrayBuffer(SPEAKING_ANALYSER_FFT_SIZE * Float32Array.BYTES_PER_ELEMENT));
}

/** Current Studio send surface, resolved fresh every tick
 * (never a closure over the track that happened to exist
 * at detector start: an ended/replaced Master track used
 * to stay green). Present iff a Studio bridge publication
 * track exists in the participant right now. */
export interface LocalSpeakingStudioSurface {
	readonly track: MediaStreamTrack;
	readonly sample: PostSendWorkletSample | null;
	readonly masterPublished: boolean | null;
	readonly destinationMuted: boolean | null;
	readonly contextState: string | null;
}

export interface LocalSpeakingDetectorDeps {
	readonly readStudio: () => LocalSpeakingStudioSurface | null;
	readonly readStandardTrack: () => MediaStreamTrack | null;
	readonly readContext: () => {
		readonly suppressionReason: string | null;
		readonly sfuSpeaking: boolean | null;
	};
	readonly onChange: () => void;
}

interface SpeakingMeterTap {
	context: BaseAudioContext;
	source: MediaStreamAudioSourceNode;
	analyser: AnalyserNode;
}

/**
 * The local green, from send evidence only (04 ruling
 * 2026-12-18; thresholds and limits in
 * VoiceLocalSpeakingEvidence). One detector re-resolves
 * the current send every 50 ms tick:
 * - Studio publication present: the publish worklet's
 *   rendered-output delta + interval peak decide, after
 *   mixer mute/fader/input volume and the post-master
 *   call-mute/PTT gate. No analyser, no fixed-open gate,
 *   no saved VAD threshold. A stale standard track beside
 *   it is never consulted.
 * - Standard mic only (no Studio publication): an
 *   analyser on the ACTUAL published track, re-resolved
 *   and re-attached whenever the current track changes,
 *   live+enabled+running-context required, existing RMS
 *   hysteresis (audible RMS 0.0003, 220 ms release). This
 *   measures the very track the sender encodes — there is
 *   no mixer or worklet hop behind it to count — and
 *   publication mute / call mute / PTT suppress outright.
 * - Neither: dark.
 * Suppression always extinguishes immediately; the Studio
 * baseline keeps consuming reports while suppressed so
 * unmute needs one fresh audible report, not a re-baseline,
 * but the pre-mute hold is stripped so it cannot relight
 * without new audio.
 */
export class VoiceLocalSpeakingDetector {
	private postSend: PostSendSpeakingState = INITIAL_POST_SEND_SPEAKING;
	private hysteresis: SpeakingHysteresis = SILENT_SPEAKING_HYSTERESIS;
	private track: MediaStreamTrack | null = null;
	private tap: SpeakingMeterTap | null = null;
	private speakingNow = false;
	private readonly samples = createSpeakingSamples();
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(private readonly deps: LocalSpeakingDetectorDeps) {
		this.timer = setInterval(() => this.tick(), SPEAKING_ANALYSER_INTERVAL_MS);
	}

	get speaking(): boolean {
		return this.speakingNow;
	}

	tick(nowMs: number = Date.now(), monoNowMs: number = performance.now()): void {
		const context = this.deps.readContext();
		const suppressed = context.suppressionReason != null;
		const studio = this.deps.readStudio();
		let diagnostics: Parameters<typeof noteLocalSpeakingDiagnostics>[0];
		if (studio != null) {
			this.closeTap();
			this.hysteresis = SILENT_SPEAKING_HYSTERESIS;
			const trackLive = studio.track.readyState === 'live';
			const live =
				trackLive &&
				studio.track.enabled &&
				studio.masterPublished === true &&
				studio.destinationMuted === false &&
				studio.contextState === 'running';
			this.postSend = advancePostSendSpeaking(this.postSend, studio.sample, live, nowMs, monoNowMs);
			if (suppressed) this.postSend = {...this.postSend, speaking: false, lastAboveAtMs: null};
			const state = this.postSend;
			diagnostics = {
				detectorActive: true,
				source: 'studio-post-send',
				localSpeaking: state.speaking,
				sfuSpeaking: context.sfuSpeaking,
				suppressed,
				suppressionReason: context.suppressionReason,
				trackLive,
				trackCurrent: true,
				trackEnabled: studio.track.enabled,
				publicationPresent: studio.masterPublished,
				destinationMuted: studio.destinationMuted,
				contextState: studio.contextState,
				renderedFrames: state.renderedFrames,
				audibleFrames: state.audibleFrames,
				nonSilentFrames: state.nonSilentFrames,
				audibleDelta: state.audibleDelta,
				nonSilentDelta: state.nonSilentDelta,
				// Peak basis only: no RMS exists on this path.
				levelBasis: 'studio-master-out-peak',
				masterOutIntervalPeakDb: speakingLevelDb(state.intervalPeak),
				masterOutPeakAttackThresholdDb: POST_SEND_ATTACK_PEAK_DB,
				masterOutPeakSustainThresholdDb: POST_SEND_SUSTAIN_PEAK_DB,
				standardAnalyserRmsDb: null,
				standardRmsThresholdDb: null,
				releaseHoldMs: POST_SEND_RELEASE_HOLD_MS,
				reportStaleMs: POST_SEND_REPORT_STALE_MS,
				lastReportAgeMs:
					studio.sample == null
						? null
						: studio.sample.lastReportMonoMs != null
							? monoNowMs - studio.sample.lastReportMonoMs
							: nowMs - studio.sample.lastReportAtMs,
				lastAboveAgeMs:
					state.lastAboveAtMs == null
						? null
						: (studio.sample?.lastReportMonoMs != null ? monoNowMs : nowMs) - state.lastAboveAtMs,
				rebaselines: state.rebaselines,
				updatedAtMs: nowMs,
			};
		} else {
			// Leaving the Studio surface drops its baseline: a
			// later Master must prove a fresh delta.
			this.postSend = {...INITIAL_POST_SEND_SPEAKING, rebaselines: this.postSend.rebaselines};
			const candidate = this.deps.readStandardTrack();
			const tap = this.syncTap(candidate);
			const trackLive = candidate?.readyState === 'live';
			const running = tap?.context.state === 'running';
			let rms = 0;
			if (!suppressed && tap && running && candidate?.enabled) {
				tap.analyser.getFloatTimeDomainData(this.samples);
				rms = computeTimeDomainRms(this.samples);
				this.hysteresis = advanceSpeakingHysteresis(this.hysteresis, rms, nowMs);
			} else {
				this.hysteresis = SILENT_SPEAKING_HYSTERESIS;
			}
			diagnostics = {
				detectorActive: true,
				source: candidate == null ? 'none' : 'standard-track',
				localSpeaking: this.hysteresis.speaking,
				sfuSpeaking: context.sfuSpeaking,
				suppressed,
				suppressionReason: context.suppressionReason,
				trackLive,
				trackCurrent: candidate != null,
				trackEnabled: candidate?.enabled ?? null,
				publicationPresent: candidate != null,
				destinationMuted: null,
				contextState: tap?.context.state ?? null,
				renderedFrames: null,
				audibleFrames: null,
				nonSilentFrames: null,
				audibleDelta: null,
				nonSilentDelta: null,
				// Standard track: RMS hysteresis basis, kept in
				// its own fields — never written into the Studio
				// Master OUT peak fields above.
				levelBasis: candidate == null ? 'none' : 'standard-analyser-rms',
				masterOutIntervalPeakDb: null,
				masterOutPeakAttackThresholdDb: null,
				masterOutPeakSustainThresholdDb: null,
				standardAnalyserRmsDb: speakingLevelDb(rms),
				standardRmsThresholdDb: speakingLevelDb(SPEAKING_AUDIBLE_RMS),
				releaseHoldMs: SPEAKING_REMOTE_RELEASE_MS,
				reportStaleMs: POST_SEND_REPORT_STALE_MS,
				lastReportAgeMs: null,
				lastAboveAgeMs: null,
				rebaselines: this.postSend.rebaselines,
				updatedAtMs: nowMs,
			};
		}
		noteLocalSpeakingDiagnostics(diagnostics);
		const changed = diagnostics.localSpeaking !== this.speakingNow;
		this.speakingNow = diagnostics.localSpeaking;
		if (changed) this.deps.onChange();
	}

	dispose(): void {
		clearInterval(this.timer);
		this.closeTap();
		this.speakingNow = false;
		clearLocalSpeakingDiagnostics(Date.now());
	}

	private syncTap(candidate: MediaStreamTrack | null): SpeakingMeterTap | null {
		const track = candidate?.readyState === 'live' ? candidate : null;
		if (track === this.track) return this.tap;
		this.closeTap();
		this.track = track;
		// A replaced track starts dark: the old track's hold
		// is not evidence about the new send.
		this.hysteresis = SILENT_SPEAKING_HYSTERESIS;
		const context = track ? getSharedVoiceAudioContext() : null;
		if (!track || !context) return null;
		try {
			const source = context.createMediaStreamSource(new MediaStream([track]));
			const analyser = createSpeakingAnalyser(context);
			source.connect(analyser);
			this.tap = {context, source, analyser};
		} catch (error) {
			logger.warn('Failed to attach the local speaking analyser', {error});
		}
		return this.tap;
	}

	private closeTap(): void {
		const tap = this.tap;
		this.track = null;
		this.tap = null;
		if (!tap) return;
		tap.source.disconnect();
		tap.analyser.disconnect();
	}
}
