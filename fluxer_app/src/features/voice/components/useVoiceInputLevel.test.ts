// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';

// The hook module pulls the media engine graph (window at
// import); the no-track evaluator under test is pure timer
// logic, so stub the graph out.
vi.mock('@app/features/voice/engine/MediaEngineFacade', () => ({
	default: {room: null},
	useMediaEngineVersion: () => 0,
}));
vi.mock('@app/features/voice/engine/StudioVoiceGate', () => ({
	getStudioVoiceGateAckState: () => ({
		failed: false,
		desired: {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false},
	}),
}));
vi.mock('@app/features/voice/engine/VoiceSharedAudioContext', () => ({
	resolveAudioContextConstructor: () => null,
}));
vi.mock('@app/features/voice/engine/VoiceTrackPublicationUtils', () => ({
	getLocalPublicationMediaStreamTrack: () => null,
	getPrimaryLocalMicrophonePublication: () => null,
}));
import {
	startVoiceInputLevelNoTrackEvaluation,
	VOICE_INPUT_LEVEL_NO_TRACK_INTERVAL_MS,
} from './useVoiceInputLevel';

describe('useVoiceInputLevel no-track evaluation', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('evaluates immediately and on the sample interval without a track, until stopped', () => {
		vi.useFakeTimers();
		let evaluations = 0;
		const stop = startVoiceInputLevelNoTrackEvaluation(() => {
			evaluations += 1;
		}, 500);
		expect(evaluations).toBe(1);
		vi.advanceTimersByTime(1_500);
		expect(evaluations).toBe(4);
		stop();
		vi.advanceTimersByTime(2_000);
		expect(evaluations).toBe(4);
	});

	it('falls back to the default interval in rAF (null) mode', () => {
		vi.useFakeTimers();
		let evaluations = 0;
		const stop = startVoiceInputLevelNoTrackEvaluation(() => {
			evaluations += 1;
		}, null);
		vi.advanceTimersByTime(VOICE_INPUT_LEVEL_NO_TRACK_INTERVAL_MS * 3);
		expect(evaluations).toBe(4);
		stop();
	});
});
