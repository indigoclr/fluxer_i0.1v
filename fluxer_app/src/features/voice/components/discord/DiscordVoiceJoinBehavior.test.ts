// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {resolveDiscordVoiceActivation, type DiscordVoiceActivationState} from './DiscordVoiceJoinBehavior';

const state = (patch: Partial<DiscordVoiceActivationState> = {}): DiscordVoiceActivationState => ({
	joined: false,
	connecting: false,
	requiresDoubleClick: false,
	confirmBeforeJoining: false,
	...patch,
});

describe('resolveDiscordVoiceActivation (Fluxer voice channel behavior)', () => {
	it('joins on primary activation by default (single click / Enter / Space)', () => {
		expect(resolveDiscordVoiceActivation('primary', state())).toBe('join');
	});

	it('honors the Fluxer double-click and confirm accessibility settings', () => {
		expect(resolveDiscordVoiceActivation('primary', state({requiresDoubleClick: true}))).toBe('select');
		expect(resolveDiscordVoiceActivation('double', state({requiresDoubleClick: true}))).toBe('join');
		expect(resolveDiscordVoiceActivation('primary', state({confirmBeforeJoining: true}))).toBe('confirm-join');
		expect(resolveDiscordVoiceActivation('explicit', state({confirmBeforeJoining: true}))).toBe('confirm-join');
		// Double click and context-menu join are already explicit in Fluxer.
		expect(resolveDiscordVoiceActivation('double', state({confirmBeforeJoining: true}))).toBe('join');
		expect(resolveDiscordVoiceActivation('context', state({confirmBeforeJoining: true}))).toBe('join');
		// The explicit join button still works when double click is required.
		expect(resolveDiscordVoiceActivation('explicit', state({requiresDoubleClick: true}))).toBe('join');
	});

	it('never rejoins the joined channel or queues a join while connecting', () => {
		expect(resolveDiscordVoiceActivation('primary', state({joined: true}))).toBe('open-joined');
		expect(resolveDiscordVoiceActivation('double', state({joined: true}))).toBe('open-joined');
		expect(resolveDiscordVoiceActivation('primary', state({connecting: true}))).toBe('wait');
		expect(resolveDiscordVoiceActivation('explicit', state({connecting: true}))).toBe('wait');
	});
});
