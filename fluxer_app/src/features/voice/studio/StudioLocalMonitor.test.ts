// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	discordReceiveReportDue,
	discordReceiveSinkFrameCount,
	isLocalPlaybackDeafened,
	noteDiscordReceiveSinkChunk,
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

describe('Discord receive sink proof reporting', () => {
	it('reports are throttled except forced/error/state-change', () => {
		expect(discordReceiveReportDue(1000, 1200, false)).toBe(false);
		expect(discordReceiveReportDue(1000, 1500, false)).toBe(true);
		expect(discordReceiveReportDue(1000, 1001, true)).toBe(true);
	});
	it('sink chunks count 20 ms frames (catch-up chunk counts each frame)', () => {
		const before = discordReceiveSinkFrameCount();
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2), 'running');
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2 * 9), 'running');
		expect(discordReceiveSinkFrameCount()).toBe(before + 10);
	});
});

describe('Monitor playback proof (Master OUT return)', () => {
	const base = {
		wanted: true,
		micTestActive: false,
		frameAgeMs: 10,
		contextState: 'running',
		renderedAgeMs: 100,
		provingAgeMs: 500,
		episodeAgeMs: 500,
	};
	it('playing only with fresh frames, running context and rendering', async () => {
		const {evaluateStudioMonitorProof} = await import('./StudioLocalMonitor');
		expect(evaluateStudioMonitorProof(base)).toEqual({
			mode: 'playing',
			reason: 'monitor-playing',
		});
		expect(evaluateStudioMonitorProof({...base, frameAgeMs: 751})).toEqual({
			mode: 'stalled',
			reason: 'monitor-pcm-stopped',
		});
		expect(
			evaluateStudioMonitorProof({
				...base,
				contextState: 'suspended',
				provingAgeMs: 2_001,
			}),
		).toEqual({mode: 'failed', reason: 'monitor-context-not-running'});
		expect(evaluateStudioMonitorProof({...base, renderedAgeMs: 2_001})).toEqual({
			mode: 'stalled',
			reason: 'monitor-render-stopped',
		});
		expect(
			evaluateStudioMonitorProof({...base, frameAgeMs: null, provingAgeMs: 2_001}),
		).toEqual({mode: 'failed', reason: 'monitor-pcm-timeout'});
		expect(
			evaluateStudioMonitorProof({...base, contextSampleRate: 44100}),
		).toEqual({mode: 'failed', reason: 'monitor-context-sample-rate-mismatch'});
		expect(evaluateStudioMonitorProof({...base, pcmRateValid: false})).toEqual({
			mode: 'failed',
			reason: 'monitor-pcm-rate-invalid',
		});
		expect(
			evaluateStudioMonitorProof({...base, contextSampleRate: 48000, pcmRateValid: true}),
		).toEqual({mode: 'playing', reason: 'monitor-playing'});
	});
	it('mic-test suppression and off are named, not failures; recovery plays', async () => {
		const {evaluateStudioMonitorProof} = await import('./StudioLocalMonitor');
		expect(evaluateStudioMonitorProof({...base, micTestActive: true}).mode).toBe(
			'suppressed',
		);
		expect(evaluateStudioMonitorProof({...base, wanted: false}).mode).toBe('inactive');
		expect(evaluateStudioMonitorProof(base).mode).toBe('playing');
	});
});
