// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {ActivityAggregator} from '@electron/studio/Activity';
import {PcmTargetClaim} from '@electron/studio/PcmTargetClaim';

describe('PCM destination hub entry matrix (per-bus, Fluxer priority)', () => {
	it('row1 voice alone: bus1+bus2 voice, bus252 voice fallback', () => {
		const hub = new PcmTargetClaim();
		expect(hub.claim('voice', 20).claimed).toBe(true);
		expect(hub.destinations()).toEqual({
			bus1: {webContentsId: 20, kind: 'voice'},
			bus2: {webContentsId: 20, kind: 'voice'},
			bus252: {webContentsId: 20, kind: 'voice'},
		});
	});

	it('row2 mic-test alone: bus1 mic-test, bus2/252 unclaimed', () => {
		const hub = new PcmTargetClaim();
		expect(hub.claim('mic-test', 10).claimed).toBe(true);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'mic-test'});
		expect(hub.destinationFor(2).webContentsId).toBeNull();
		expect(hub.destinationFor(252).webContentsId).toBeNull();
	});

	it('row3 discord alone: bus252 only, never decides bus1/bus2', () => {
		const hub = new PcmTargetClaim();
		expect(hub.claim('discord', 30).claimed).toBe(true);
		expect(hub.destinationFor(252)).toEqual({webContentsId: 30, kind: 'discord'});
		expect(hub.destinationFor(1).webContentsId).toBeNull();
		expect(hub.destinationFor(2).webContentsId).toBeNull();
		expect(hub.targetWebContentsId).toBeNull();
	});

	it('row4 voice+discord different windows: simultaneous, no absorption', () => {
		const hub = new PcmTargetClaim();
		hub.claim('discord', 30);
		expect(hub.claim('voice', 20).claimed).toBe(true);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 20, kind: 'voice'});
		expect(hub.destinationFor(2)).toEqual({webContentsId: 20, kind: 'voice'});
		expect(hub.destinationFor(252)).toEqual({webContentsId: 30, kind: 'discord'});
		expect(hub.snapshot().counters.simultaneousBusClaims).toBe(1);
		// Voice exit: bus1/2 clear, discord receive untouched.
		hub.release('voice', 20);
		expect(hub.destinationFor(1).webContentsId).toBeNull();
		expect(hub.destinationFor(252).webContentsId).toBe(30);
	});

	it('row5 mic-test+discord different windows: both live on own buses', () => {
		const hub = new PcmTargetClaim();
		hub.claim('discord', 30);
		expect(hub.claim('mic-test', 10).claimed).toBe(true);
		expect(hub.destinationFor(1).webContentsId).toBe(10);
		expect(hub.destinationFor(252).webContentsId).toBe(30);
		hub.releaseKind('discord');
		expect(hub.destinationFor(1).webContentsId).toBe(10);
		expect(hub.destinationFor(252).webContentsId).toBeNull();
	});

	it('row6 voice+mic-test different windows: voice bus1, mic-test standby denied by name', () => {
		const hub = new PcmTargetClaim();
		hub.claim('mic-test', 10);
		hub.claim('voice', 20);
		expect(hub.destinationFor(1).webContentsId).toBe(20);
		expect(hub.snapshot().counters.voicePreemptions).toBe(1);
		hub.release('voice', 20);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'mic-test'});
		expect(hub.snapshot().counters.micTestRestoredAfterVoice).toBe(1);
		const hub2 = new PcmTargetClaim();
		hub2.claim('voice', 20);
		const denied = hub2.claim('mic-test', 10);
		expect(denied.claimed).toBe(false);
		expect(denied.reason).toBe('pcm-target-voice-priority');
		expect(hub2.destinationFor(1).webContentsId).toBe(20);
		hub2.release('voice', 20);
		expect(hub2.destinationFor(1).webContentsId).toBe(10);
	});

	it('row7 same-kind second window: denied standby, no unconditional replace', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		const denied = hub.claim('voice', 21);
		expect(denied.claimed).toBe(false);
		expect(denied.reason).toBe('pcm-target-same-kind-owner');
		expect(hub.destinationFor(1).webContentsId).toBe(20);
		expect(hub.snapshot().voiceStandbyId).toBe(21);
		expect(hub.snapshot().counters.sameKindClaimsDenied).toBe(1);
		// Repeat standby claim does not inflate.
		hub.claim('voice', 21);
		expect(hub.snapshot().counters.sameKindClaimsDenied).toBe(1);
		hub.release('voice', 20);
		expect(hub.destinationFor(1).webContentsId).toBe(21);
		expect(hub.snapshot().counters.standbyRestored).toBe(1);
	});

	it('row8 discord same-kind standby; global exit clears standby too', () => {
		const hub = new PcmTargetClaim();
		hub.claim('discord', 30);
		expect(hub.claim('discord', 31).claimed).toBe(false);
		expect(hub.destinationFor(252).webContentsId).toBe(30);
		hub.releaseKind('discord');
		expect(hub.destinationFor(252).webContentsId).toBeNull();
		expect(hub.snapshot().discordStandbyId).toBeNull();
	});

	it('row9 same window all kinds; exits keep remaining buses', () => {
		const hub = new PcmTargetClaim();
		hub.claim('discord', 7);
		expect(hub.claim('mic-test', 7).claimed).toBe(true);
		hub.claim('voice', 7);
		expect(hub.destinations().bus252).toEqual({webContentsId: 7, kind: 'discord'});
		hub.release('voice', 7);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 7, kind: 'mic-test'});
		expect(hub.destinationFor(252).webContentsId).toBe(7);
		hub.releaseKind('discord');
		expect(hub.destinationFor(252).webContentsId).toBeNull();
	});

	it('row10 non-claimant never steals; destruction promotes standby only', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		hub.claim('discord', 30);
		hub.noteNonClaimantRegistration(99);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(1);
		expect(hub.release('voice', 99)).toBe(false);
		expect(hub.windowDestroyed(20)).toBe(true);
		expect(hub.destinationFor(1).webContentsId).toBe(21);
		expect(hub.destinationFor(252).webContentsId).toBe(30);
		expect(hub.windowDestroyed(30)).toBe(true);
		expect(hub.destinationFor(252).webContentsId).toBe(21);
	});

	it('repeated owner claims do not inflate counters', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		hub.claim('voice', 20);
		expect(hub.snapshot().counters.voiceClaims).toBe(1);
		expect(hub.snapshot().counters.targetClaims).toBe(1);
	});
});

describe('activity window ownership', () => {
	it('non-owner voice leave/gate cannot clear owner circuit', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', inCall: true}, 20);
		const denied = agg.update({source: 'voice', inCall: false, voiceSendMuted: true}, 99);
		expect(denied.inCall).toBe(true);
		expect(denied.voiceSendMuted).toBe(false);
		expect(agg.activityOwners().counters.voiceOwnerConflicts).toBe(1);
		expect(agg.update({source: 'voice', inCall: false}, 20).inCall).toBe(false);
		expect(agg.activityOwners().voiceOwnerWindowId).toBeNull();
	});

	it('gate-only pre-call report accepted without acquiring ownership', () => {
		const agg = new ActivityAggregator();
		expect(agg.update({source: 'voice', voiceSendMuted: true}, 99).voiceSendMuted).toBe(true);
		expect(agg.activityOwners().voiceOwnerWindowId).toBeNull();
		agg.update({source: 'voice', inCall: true}, 20);
		expect(agg.state.voiceSendMuted).toBe(true);
	});

	it('mic-test owner only stops; destroyed owner clears flags', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'mic-test', micTestMonitor: true}, 10);
		expect(agg.update({source: 'mic-test', micTestMonitor: false}, 99).micTestMonitor).toBe(true);
		expect(agg.activityOwners().counters.micTestOwnerConflicts).toBe(1);
		agg.update({source: 'voice', inCall: true}, 20);
		expect(agg.windowDestroyed(20)).toBe(true);
		expect(agg.state.inCall).toBe(false);
		expect(agg.state.micTestMonitor).toBe(true);
		expect(agg.windowDestroyed(10)).toBe(true);
		expect(agg.state.micTestMonitor).toBe(false);
	});

	it('ui visibility is per window', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'mixer', studioUiVisible: true}, 10);
		agg.update({source: 'mixer', studioUiVisible: true}, 20);
		agg.update({source: 'mixer', studioUiVisible: false}, 10);
		expect(agg.state.studioUiVisible).toBe(true);
		agg.windowDestroyed(20);
		expect(agg.state.studioUiVisible).toBe(false);
	});
});

describe('StudioIpc hub wiring', () => {
	it('per-bus destination, Fluxer-first discord defer, activity owner', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8');
		expect(ipc).toContain('pcmTargetClaim.destinationFor(bus)');
		expect(ipc).toContain('deferDiscordPcm(() => handleDiscordPcm(samples, containsShare))');
		expect(ipc).toContain('queueMicrotask');
		expect(ipc).toContain('applyActivityReport(report, undefined, event.sender.id)');
		expect(ipc).toContain('activityAggregator.windowDestroyed(id)');
		expect(ipc).toContain('bus2ForwardedFrames');
		expect(ipc).toContain('discordPcmDeferredFrames');
		expect(ipc).toContain("registerStudioWindow(event.sender.id, 'discord')");
		expect(ipc).toContain('...pcmTargetClaim.snapshot()');
	});
});
