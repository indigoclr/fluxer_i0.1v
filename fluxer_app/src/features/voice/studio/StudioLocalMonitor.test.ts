// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	isLocalPlaybackDeafened,
	isMicTestMonitorActive,
	localPlaybackGain,
	setMicTestMonitorActive,
} from './StudioLocalMonitor';

const NONE = {
	fluxerSelfDeaf: false,
	fluxerServerDeaf: false,
	discordSelfDeaf: false,
	discordServerDeaf: false,
};

describe('local playback deafen (Discord receive / Monitor / mic test)', () => {
	it('every deafen source silences local playback', () => {
		expect(isLocalPlaybackDeafened(NONE)).toBe(false);
		expect(isLocalPlaybackDeafened({...NONE, fluxerSelfDeaf: true})).toBe(true);
		expect(isLocalPlaybackDeafened({...NONE, fluxerServerDeaf: true})).toBe(true);
		expect(isLocalPlaybackDeafened({...NONE, discordSelfDeaf: true})).toBe(true);
		// The reported leak: Discord server-deafen left Discord
		// receive and Monitor audible.
		expect(isLocalPlaybackDeafened({...NONE, discordServerDeaf: true})).toBe(true);
	});

	it('deafened gain is exactly zero at any output volume', () => {
		expect(localPlaybackGain(100, true)).toBe(0);
		expect(localPlaybackGain(200, true)).toBe(0);
		expect(localPlaybackGain(100, false)).toBeGreaterThan(0);
	});

	it('mic-test monitor flag toggles Monitor suppression', () => {
		expect(isMicTestMonitorActive()).toBe(false);
		setMicTestMonitorActive(true);
		expect(isMicTestMonitorActive()).toBe(true);
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
	});

	it('mic-test suppression is reference-counted across overlapping monitors', () => {
		setMicTestMonitorActive(true);
		setMicTestMonitorActive(true);
		// One monitor stopping must not re-enable Monitor playback
		// while the other still plays Master OUT (double playback).
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(true);
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
		// Extra release never goes negative / stuck.
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
	});
});
