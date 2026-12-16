// SPDX-License-Identifier: AGPL-3.0-or-later

import MediaEngine, {useMediaEngineVersion} from '@app/features/voice/engine/MediaEngineFacade';
import {getStudioVoiceGateAckState} from '@app/features/voice/engine/StudioVoiceGate';
import {
	evaluateVoiceInputLevelReason,
	getVoiceInputLevelReasonCounters,
	recordVoiceInputLevelReason,
	type VoiceInputLevelReason,
	type VoiceInputLevelReasonCounters,
} from '@app/features/voice/components/VoiceInputLevelReason';
import {resolveAudioContextConstructor} from '@app/features/voice/engine/VoiceSharedAudioContext';
import {
	getLocalPublicationMediaStreamTrack,
	getPrimaryLocalMicrophonePublication,
} from '@app/features/voice/engine/VoiceTrackPublicationUtils';
import {useEffect, useState} from 'react';

/** Fallback re-evaluation period when no sample interval is
 * set (menu rAF mode): without a track there is nothing to
 * animate, but the reason must keep being re-evaluated. */
export const VOICE_INPUT_LEVEL_NO_TRACK_INTERVAL_MS = 250;

/**
 * Evaluate now and on an interval until stopped. Used when
 * there is no mic track / no AudioContext: previously the
 * hook evaluated exactly once, so a no-publication call
 * froze the reason (and its counters) at the first verdict
 * for the whole call — gate/room/publication changes that
 * arrived without a track change never re-named the hop.
 * Exported for mechanical tests.
 */
export function startVoiceInputLevelNoTrackEvaluation(
	evaluate: () => void,
	sampleIntervalMs: number | null,
): () => void {
	evaluate();
	const timer = setInterval(
		evaluate,
		sampleIntervalMs ?? VOICE_INPUT_LEVEL_NO_TRACK_INTERVAL_MS,
	);
	return () => clearInterval(timer);
}

/**
 * Single owner of the local input-level measurement: the
 * device menu meter and the bottom control-bar reason both
 * read Master OUT (the published mic track) through this
 * hook, so the reason named at the bottom is the same hop
 * proof the menu shows — never a second analyser opinion.
 * `levelDb: null` (no sample yet) is `level-unmeasured`,
 * distinct from measured silence.
 */
export function useVoiceInputLevel(options?: {
	/** Track the normalized level for a meter (menu). The
	 * bottom bar only needs the reason; skipping level
	 * state avoids re-rendering it on every sample. */
	readonly trackLevel?: boolean;
	/** Sample period; null = requestAnimationFrame (menu
	 * meter smoothness). Bottom bar samples slowly. */
	readonly sampleIntervalMs?: number | null;
}): {level: number; reason: VoiceInputLevelReason; reasonCounters: VoiceInputLevelReasonCounters} {
	const trackLevel = options?.trackLevel ?? true;
	const sampleIntervalMs = options?.sampleIntervalMs ?? null;
	useMediaEngineVersion();
	const room = MediaEngine.room;
	const micPublication = room ? getPrimaryLocalMicrophonePublication(room.localParticipant) : null;
	const micTrack = micPublication ? getLocalPublicationMediaStreamTrack(micPublication) : null;
	const publicationMuted = micPublication?.isMuted ?? null;
	const [level, setLevel] = useState(0);
	const [reason, setReason] = useState<VoiceInputLevelReason>('level-unmeasured');
	useEffect(() => {
		const evaluate = (contextState: string | null, levelDb: number | null) => {
			const gate = getStudioVoiceGateAckState();
			const next = evaluateVoiceInputLevelReason({
				hasRoom: room != null,
				hasPublication: micPublication != null,
				hasTrack: micTrack != null,
				trackReadyState: micTrack?.readyState ?? null,
				trackEnabled: micTrack?.enabled ?? null,
				trackMuted: micTrack?.muted ?? null,
				publicationMuted,
				contextState,
				gateAckFailed: gate.failed,
				voiceSendMuted: gate.desired.voiceSendMuted,
				pushToTalkGated: gate.desired.pushToTalkGated,
				masterSendBlocked: gate.desired.masterSendBlocked,
				levelDb,
			});
			// Per-reason counter evidence: every verdict is
			// recorded at the single counter owner, so a level
			// pinned at 0 keeps which hop failed and how often,
			// not only the current label.
			recordVoiceInputLevelReason(next, Date.now());
			setReason((previous) => (previous === next ? previous : next));
		};
		if (!micTrack) {
			if (trackLevel) setLevel(0);
			return startVoiceInputLevelNoTrackEvaluation(
				() => evaluate(null, null),
				sampleIntervalMs,
			);
		}
		const AudioContextClass = resolveAudioContextConstructor();
		if (!AudioContextClass) {
			if (trackLevel) setLevel(0);
			return startVoiceInputLevelNoTrackEvaluation(
				() => evaluate(null, null),
				sampleIntervalMs,
			);
		}
		const audioContext = new AudioContextClass();
		const source = audioContext.createMediaStreamSource(new MediaStream([micTrack]));
		const analyser = audioContext.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.2;
		source.connect(analyser);
		const timeDomain = new Float32Array(analyser.fftSize);
		let disposed = false;
		let frame = 0;
		let timer: ReturnType<typeof setInterval> | null = null;
		void audioContext.resume().catch(() => undefined);
		// A suspended analyser context reads level 0 forever
		// even while Master OUT is live (device change /
		// autoplay policy): resume on every state change so
		// the meter recovers by itself instead of pinning at
		// 0. The reason names the suspended hop while it lasts.
		const resumeIfSuspended = () => {
			if (!disposed && audioContext.state === 'suspended') {
				void audioContext.resume().catch(() => undefined);
			}
		};
		audioContext.addEventListener('statechange', resumeIfSuspended);
		const sampleLevel = () => {
			if (disposed) return;
			analyser.getFloatTimeDomainData(timeDomain);
			let sumOfSquares = 0;
			for (let i = 0; i < timeDomain.length; i++) {
				sumOfSquares += timeDomain[i] * timeDomain[i];
			}
			const rms = Math.sqrt(sumOfSquares / timeDomain.length);
			const decibels = 20 * Math.log10(Math.max(rms, 1e-10));
			if (trackLevel) {
				const normalized = Math.max(0, Math.min(1, (decibels + 60) / 60));
				setLevel(normalized);
			}
			evaluate(audioContext.state, decibels);
			if (sampleIntervalMs == null) frame = requestAnimationFrame(sampleLevel);
		};
		// First verdict is unmeasured until a sample lands:
		// name it instead of inheriting a stale reason.
		evaluate(audioContext.state, null);
		if (sampleIntervalMs == null) {
			frame = requestAnimationFrame(sampleLevel);
		} else {
			timer = setInterval(sampleLevel, sampleIntervalMs);
		}
		return () => {
			disposed = true;
			cancelAnimationFrame(frame);
			if (timer != null) clearInterval(timer);
			audioContext.removeEventListener('statechange', resumeIfSuspended);
			source.disconnect();
			analyser.disconnect();
			void audioContext.close().catch(() => undefined);
		};
	}, [micTrack, micPublication, publicationMuted, room, trackLevel, sampleIntervalMs]);
	return {level, reason, reasonCounters: getVoiceInputLevelReasonCounters()};
}
