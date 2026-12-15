// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {classifyVoiceJoinError, voiceJoinFailureMessage, voiceJoinFailureText} from './VoiceJoinFailure';

describe('voice join failure reasons', () => {
	it('every reason renders a Japanese explanation', () => {
		for (const reason of [
			'runtime-load-timeout',
			'gateway-socket-missing',
			'permission-denied',
			'voice-server-timeout',
			'connected-proof-timeout',
			'teardown-timeout',
			'throttled',
		] as const) {
			expect(voiceJoinFailureMessage(reason)).toMatch(/[\u3040-\u30ff]/u);
			expect(voiceJoinFailureText(reason)).toContain('通話に参加できませんでした');
		}
		expect(voiceJoinFailureText(null)).toContain('不明なエラー');
	});

	it('classifies hop errors into named reasons', () => {
		expect(classifyVoiceJoinError(new Error('LiveKit room connect timed out'))).toBe('room-connect-timeout');
		expect(classifyVoiceJoinError(new Error('E2EE setup timed out'))).toBe('e2ee-setup-failed');
		expect(classifyVoiceJoinError(new Error('Missing endpoint or token'))).toBe('missing-endpoint-or-token');
		expect(classifyVoiceJoinError(new Error('whatever'))).toBe('unknown');
	});
});
