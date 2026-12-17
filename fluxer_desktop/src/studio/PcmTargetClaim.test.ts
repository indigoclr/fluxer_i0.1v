// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {PcmTargetClaim} from '@electron/studio/PcmTargetClaim';

describe('PcmTargetClaim entry matrix (voice > discord > mic-test)', () => {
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
	it('row 3: discord alone claims bus 252 destination (receive zero regression)', () => {
		const claim = new PcmTargetClaim();
		const result = claim.claim('discord', 30);
		expect(result).toEqual({
			claimed: true,
			reason: 'pcm-target-claimed',
			targetWebContentsId: 30,
			targetKind: 'discord',
		});
		expect(claim.snapshot().discordClaimantId).toBe(30);
		expect(claim.snapshot().counters.discordClaims).toBe(1);
	});

	it('row 5: mic test cannot steal from discord; discord exit restores mic test', () => {
		const claim = new PcmTargetClaim();
		claim.claim('discord', 30);
		const denied = claim.claim('mic-test', 10);
		expect(denied).toEqual({
			claimed: false,
			reason: 'pcm-target-discord-priority',
			targetWebContentsId: 30,
			targetKind: 'discord',
		});
		expect(claim.snapshot().counters.micTestClaimsDeniedDiscordPriority).toBe(1);
		// Global discord exit from any window restores mic test.
		expect(claim.releaseKind('discord')).toBe(true);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.targetKind).toBe('mic-test');
		expect(claim.snapshot().counters.micTestRestoredAfterDiscord).toBe(1);
		expect(claim.snapshot().counters.discordReleases).toBe(1);
	});

	it('row 5: discord preempts a live mic test and restores it on leave', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		expect(claim.claim('discord', 30).claimed).toBe(true);
		expect(claim.targetKind).toBe('discord');
		expect(claim.snapshot().counters.discordPreemptions).toBe(1);
		// Mic test stopping while discord receives: no change.
		expect(claim.release('mic-test', 10)).toBe(true);
		expect(claim.targetWebContentsId).toBe(30);
	});

	it('row 4: voice exit restores discord before mic test (exit-release regression)', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		claim.claim('discord', 30);
		claim.claim('voice', 20);
		expect(claim.targetKind).toBe('voice');
		expect(claim.snapshot().counters.voicePreemptions).toBe(1);
		expect(claim.release('voice', 20)).toBe(true);
		// Not the settings-window mic test: bus 252 stays with discord.
		expect(claim.targetWebContentsId).toBe(30);
		expect(claim.targetKind).toBe('discord');
		expect(claim.snapshot().counters.discordRestoredAfterVoice).toBe(1);
		expect(claim.snapshot().counters.micTestRestoredAfterVoice).toBe(0);
		expect(claim.releaseKind('discord')).toBe(true);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.targetKind).toBe('mic-test');
	});

	it('row 4: discord claim during voice is denied by name and restored on voice exit', () => {
		const claim = new PcmTargetClaim();
		claim.claim('voice', 20);
		const denied = claim.claim('discord', 30);
		expect(denied.claimed).toBe(false);
		expect(denied.reason).toBe('pcm-target-voice-priority');
		expect(claim.snapshot().counters.discordClaimsDeniedVoicePriority).toBe(1);
		expect(claim.release('voice', 20)).toBe(true);
		expect(claim.targetWebContentsId).toBe(30);
		expect(claim.targetKind).toBe('discord');
	});

	it('same window voice+discord+mic-test keeps one target through exits', () => {
		const claim = new PcmTargetClaim();
		claim.claim('discord', 7);
		expect(claim.claim('mic-test', 7).reason).toBe('pcm-target-same-window-discord');
		expect(claim.claim('voice', 7).claimed).toBe(true);
		expect(claim.targetKind).toBe('voice');
		expect(claim.release('voice', 7)).toBe(true);
		expect(claim.targetKind).toBe('discord');
		expect(claim.targetWebContentsId).toBe(7);
		expect(claim.releaseKind('discord')).toBe(true);
		expect(claim.targetKind).toBe('mic-test');
		expect(claim.release('mic-test', 7)).toBe(true);
		expect(claim.targetWebContentsId).toBeNull();
	});

	it('discord owner destruction restores mic test; replacement is counted', () => {
		const claim = new PcmTargetClaim();
		claim.claim('mic-test', 10);
		claim.claim('discord', 30);
		claim.claim('discord', 31);
		expect(claim.targetWebContentsId).toBe(31);
		expect(claim.snapshot().counters.claimantReplacements).toBe(1);
		expect(claim.windowDestroyed(31)).toBe(true);
		expect(claim.targetWebContentsId).toBe(10);
		expect(claim.snapshot().counters.micTestRestoredAfterDiscord).toBe(1);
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
		expect(ipc).toContain("registerStudioWindow(event.sender.id, 'discord')");
		expect(ipc).toContain("releasePcmTargetClaimKind('discord')");
		expect(ipc).toContain('bus252ForwardedDiscordTargetFrames');
		expect(ipc).toContain('bus252DroppedNoTargetFrames');
		expect(ipc).toContain('bus1ForwardedMicTestTargetFrames');
		expect(ipc).toContain('bus1DroppedNoTargetWhileMicTestFrames');
		expect(ipc).toContain('...pcmTargetClaim.snapshot()');
	});
});
