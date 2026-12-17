// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {PcmTargetClaim} from '@electron/studio/PcmTargetClaim';

describe('PcmTargetClaim (voice priority, mic-test alone claims)', () => {
	it('mic test alone claims the target (A8/B5 regression)', () => {
		const claim = new PcmTargetClaim();
		expect(claim.targetWebContentsId).toBeNull();
		const result = claim.claim('mic-test', 10);
		expect(result).toEqual({
			claimed: true,
			reason: 'pcm-target-claimed',
			targetWebContentsId: 10,
			targetKind: 'mic-test',
		});
		expect(claim.snapshot().counters.micTestClaims).toBe(1);
		expect(claim.snapshot().counters.targetClaims).toBe(1);
	});

	it('voice preempts a live mic test and mic test is restored on leave', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		const voice = claim.claim('voice', 20);
		expect(voice.claimed).toBe(true);
		expect(claim.targetWebContentsId).toBe(20);
		expect(claim.targetKind).toBe('voice');
		expect(claim.snapshot().counters.voicePreemptions).toBe(1);
		// Mic test stopping mid-call must not drop the voice target.
		expect(claim.release('mic-test', 10)).toBe(true);
		expect(claim.targetWebContentsId).toBe(20);
	});

	it('voice release restores a still-running mic test in another window', () => {
		const claim = new PcmTargetClaim();
		claim.claim('voice', 20);
		const denied = claim.claim('mic-test', 10);
		expect(denied).toEqual({
			claimed: false,
			reason: 'pcm-target-voice-priority',
			targetWebContentsId: 20,
			targetKind: 'voice',
		});
		expect(claim.snapshot().counters.micTestClaimsDeniedVoicePriority).toBe(1);
		expect(claim.release('voice', 20)).toBe(true);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.targetKind).toBe('mic-test');
		expect(claim.snapshot().counters.micTestRestoredAfterVoice).toBe(1);
	});

	it('same window claiming voice and mic test keeps one target', () => {
		const claim = new PcmTargetClaim();
		claim.claim('voice', 7);
		const mic = claim.claim('mic-test', 7);
		expect(mic.claimed).toBe(true);
		expect(mic.reason).toBe('pcm-target-same-window-voice');
		expect(claim.targetKind).toBe('voice');
		// Leaving the call keeps the same window as mic-test target.
		expect(claim.release('voice', 7)).toBe(true);
		expect(claim.targetWebContentsId).toBe(7);
		expect(claim.targetKind).toBe('mic-test');
		expect(claim.release('mic-test', 7)).toBe(true);
		expect(claim.targetWebContentsId).toBeNull();
	});

	it('non-claimant registrations never steal and are counted', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		claim.noteNonClaimantRegistration(99);
		claim.noteNonClaimantRegistration(10);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.snapshot().counters.targetStealsPrevented).toBe(1);
	});

	it('only the owning window releases; destruction restores the other claimant', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		claim.claim('voice', 20);
		expect(claim.release('voice', 10)).toBe(false);
		expect(claim.release('mic-test', 20)).toBe(false);
		expect(claim.windowDestroyed(99)).toBe(false);
		expect(claim.windowDestroyed(20)).toBe(true);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.snapshot().counters.windowDestroyedClears).toBe(1);
		expect(claim.snapshot().counters.micTestRestoredAfterVoice).toBe(1);
		expect(claim.windowDestroyed(10)).toBe(true);
		expect(claim.targetWebContentsId).toBeNull();
	});

	it('repeated claims from the same owner do not inflate claim counters', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		claim.claim('mic-test', 10);
		claim.claim('voice', 10);
		claim.claim('voice', 10);
		const counters = claim.snapshot().counters;
		expect(counters.micTestClaims).toBe(1);
		expect(counters.voiceClaims).toBe(1);
		expect(counters.voicePreemptions).toBe(0);
	});
});

describe('StudioIpc PCM claim wiring', () => {
	it('mic-test activity claims and releases; voice keeps priority', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8');
		expect(ipc).toContain("registerStudioWindow(event.sender.id, 'mic-test')");
		expect(ipc).toContain("registerStudioWindow(event.sender.id, 'voice')");
		expect(ipc).toContain("releasePcmTargetClaim('mic-test', event.sender.id)");
		expect(ipc).toContain("releasePcmTargetClaim('voice', event.sender.id)");
		expect(ipc).toContain('bus1ForwardedMicTestTargetFrames');
		expect(ipc).toContain('bus1DroppedNoTargetWhileMicTestFrames');
		expect(ipc).toContain('...pcmTargetClaim.snapshot()');
	});
});
