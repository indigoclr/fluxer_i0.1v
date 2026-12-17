// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {ActivityAggregator} from '@electron/studio/Activity';
import {PcmTargetClaim, ShareOnlyVoiceClaim} from '@electron/studio/PcmTargetClaim';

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

	it('repeated non-claimant reads count once per window, not per poll', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		// Bridge-state reads register the caller every time.
		for (let read = 0; read < 50; read++) hub.noteNonClaimantRegistration(99);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(1);
		// The destination window itself is never counted.
		hub.noteNonClaimantRegistration(20);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(1);
		// Destruction ends the episode: a reused id counts again.
		hub.windowDestroyed(99);
		hub.noteNonClaimantRegistration(99);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(2);
		// Claiming also ends it; after release a registration
		// without a destination is a new counted episode.
		hub.claim('discord', 99);
		hub.releaseKind('discord');
		hub.noteNonClaimantRegistration(99);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(3);
	});

	it('repeated owner claims do not inflate counters', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		hub.claim('voice', 20);
		expect(hub.snapshot().counters.voiceClaims).toBe(1);
		expect(hub.snapshot().counters.targetClaims).toBe(1);
	});

	it('re-claim repeats the live truth: denied/preempted mic test never reads claimed', () => {
		// Voice first: mic test denied, and re-asserting the
		// claim (settings re-register) must stay denied by name
		// without inflating the denial counter per poll.
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		expect(hub.claim('mic-test', 10).claimed).toBe(false);
		const again = hub.claim('mic-test', 10);
		expect(again).toMatchObject({claimed: false, reason: 'pcm-target-voice-priority', denialRepeated: true});
		expect(hub.snapshot().counters.micTestClaimsDeniedVoicePriority).toBe(1);
		expect(hub.destinationFor(1).webContentsId).toBe(20);
		// Adjacent rows: the voice owner re-claims claimed, a
		// discord claimant is untouched, and after voice exit
		// the same mic-test re-claim is the live destination.
		hub.claim('discord', 30);
		expect(hub.claim('voice', 20).claimed).toBe(true);
		expect(hub.claim('discord', 30).claimed).toBe(true);
		hub.release('voice', 20);
		expect(hub.claim('mic-test', 10)).toMatchObject({claimed: true, reason: 'pcm-target-claimed'});
		expect(hub.destinationFor(252).webContentsId).toBe(30);
		// Preempted order (mic test first, voice second) and
		// same-window voice keep their named outcomes.
		const hub2 = new PcmTargetClaim();
		hub2.claim('mic-test', 10);
		hub2.claim('voice', 20);
		expect(hub2.claim('mic-test', 10).claimed).toBe(false);
		const hub3 = new PcmTargetClaim();
		hub3.claim('voice', 7);
		hub3.claim('mic-test', 7);
		expect(hub3.claim('mic-test', 7)).toMatchObject({claimed: true, reason: 'pcm-target-same-window-voice'});
	});

	it('claimant/standby reads are not steals; global voice end counts the restoration', () => {
		const hub = new PcmTargetClaim();
		hub.claim('mic-test', 10);
		hub.claim('voice', 20); // mic test preempted, still claimant
		hub.claim('voice', 21); // standby
		hub.noteNonClaimantRegistration(10);
		hub.noteNonClaimantRegistration(21);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(0);
		hub.noteNonClaimantRegistration(99); // true non-claimant
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(1);
		// Global episode end clears owner+standby and hands bus 1
		// back to the mic test, counted like release/destroy.
		hub.releaseKind('voice');
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'mic-test'});
		expect(hub.snapshot().counters.micTestRestoredAfterVoice).toBe(1);
		expect(hub.snapshot().voiceStandbyId).toBeNull();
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
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8').replace(/\r\n/g, '\n');
		expect(ipc).toContain('pcmTargetClaim.destinationFor(bus)');
		expect(ipc).toContain('deferDiscordPcm(() => handleDiscordPcm(samples, containsShare))');
		// Round 16: deferral + flush-time decisions are the
		// behavior-tested DiscordPcmDeferredQueue, not inline.
		expect(ipc).toContain('new DiscordPcmDeferredQueue({');
		expect(ipc).toContain('handleDeferredDiscordPcmFrame(samples, containsShare, discordPcmFrameDeps)');
		expect(ipc).toContain('applyActivityReport(report, undefined, event.sender.id)');
		expect(ipc).toContain('activityAggregator.windowDestroyed(id)');
		expect(ipc).toContain('bus2ForwardedFrames');
		expect(ipc).toContain('discordPcmDeferredFrames');
		expect(ipc).toContain("registerStudioWindow(event.sender.id, 'discord')");
		expect(ipc).toContain('function pcmRoutingSnapshot(): StudioPcmRoutingSnapshot {');
		// One typed producer, both hops: bridge state and the
		// 1 Hz engine-status read the settings diagnostics use.
		expect(ipc.match(/pcmRouting: pcmRoutingSnapshot\(\),/g)).toHaveLength(2);
		// Round 15: bus-253 parser drops + parser corruption
		// counters reach pcmRouting beside bus 1, and the
		// formerly silent IPC drops/exceptions are counted.
		expect(ipc).toContain('engineDiscordMasterDroppedFrames: studioEngine.getDiscordMasterPcmDroppedFrames()');
		expect(ipc).toContain('enginePcmCorruptHeaderResyncs: pcmParser.pcmCorruptHeaderResyncs');
		expect(ipc).toContain('enginePcmResyncDiscardedBytes: pcmParser.pcmResyncDiscardedBytes');
		expect(ipc).toContain('enginePcmUnknownBusFrames: pcmParser.pcmUnknownBusFrames');
		expect(ipc).toContain('enginePcmCallbackExceptions: pcmParser.pcmCallbackExceptions');
		expect(ipc).toContain('bus2DroppedGateFrames += 1');
		expect(ipc).toContain('discordPcmDroppedNotSendingFrames += 1');
		expect(ipc).toContain('discordPcmDeferredExceptions: deferred.exceptions');
		expect(ipc).toContain('discordPcmDeferredDroppedFrames: deferred.droppedCapFrames');
		// Monitor alone: non-claim fallback registered from the
		// mixer/settings activity report, flagged frames only,
		// arrival counted; reload/gone/destroy unregister it.
		expect(ipc).toContain('pcmTargetClaim.registerMonitorDestination(event.sender.id, report.source)');
		expect(ipc).toContain('pcmTargetClaim.unregisterMonitorDestination(event.sender.id, report.source)');
		expect(ipc).toContain("destination.kind === 'monitor' && options?.localMonitor !== true");
		expect(ipc).toContain('bus1ForwardedMonitorTargetFrames += 1');
		expect(ipc).toContain('pcmTargetClaim.clearMonitorDestinations(webContentsId)');
		// C-4 residual: kind expiry forgets kind-owned ALL buses
		// and the ack flush is stale-guarded by live destination.
		expect(ipc).toContain('forgetKindOwnedCreditLanes(');
		expect(ipc).toContain('pcmTargetClaim.destinationFor(bus).webContentsId !== senderId');
		expect(ipc).toContain("'stale-credit-flush'");
		// Effective share enable is intent AND proven, never
		// unevaluated intent alone.
		expect(ipc).toContain('enabled: audioShareEffectiveEnabled(');
	});
});

describe('share-only liveSharing claim (04)', () => {
	it('share-only claims bus1+2, never steals a live call, releases on share end', () => {
		const hub = new PcmTargetClaim(); const share = new ShareOnlyVoiceClaim();
		expect(share.noteLiveSharing(7, hub.claimantId('voice'), false)).toBe(true);
		expect(hub.claim('voice', 7).claimed).toBe(true);
		expect(hub.destinations().bus2.webContentsId).toBe(7);
		expect(share.holdsDespiteLeave(7, true)).toBe(true);
		// Another window sharing cannot steal/displace.
		expect(share.noteLiveSharing(9, hub.claimantId('voice'), false)).toBe(false);
		expect(hub.claimantId('voice')).toBe(7);
		expect(share.noteShareEnded(9)).toBeNull();
		expect(share.noteShareEnded(7)).toBe(7);
		hub.release('voice', 7); expect(hub.destinations().bus2.webContentsId).toBeNull();
	});
	it('inCall converts, call-end share adopts, inCall elsewhere denied', () => {
		const hub = new PcmTargetClaim(); const share = new ShareOnlyVoiceClaim();
		hub.claim('voice', 3);
		expect(share.noteLiveSharing(4, hub.claimantId('voice'), true)).toBe(false);
		// Same window: call ends, share continues -> adopted.
		expect(share.noteLiveSharing(3, hub.claimantId('voice'), false)).toBe(false);
		expect(share.ownerWindowId).toBe(3);
		share.noteInCall(3); expect(share.ownerWindowId).toBeNull();
		expect(share.noteShareEnded()).toBeNull();
	});
});

describe('Monitor alone non-claim destination (High1)', () => {
	it('monitor alone arrival: bus1 monitor destination, bus2/252 unclaimed, no claim held', () => {
		const hub = new PcmTargetClaim();
		expect(hub.destinationFor(1).webContentsId).toBeNull();
		expect(hub.registerMonitorDestination(10, 'mixer')).toBe(true);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
		expect(hub.destinationFor(2).webContentsId).toBeNull();
		expect(hub.destinationFor(252).webContentsId).toBeNull();
		// Non-claim: no kind claimant, snapshot names the fallback.
		expect(hub.claimantId('voice')).toBeNull();
		expect(hub.claimantId('mic-test')).toBeNull();
		expect(hub.snapshot()).toMatchObject({
			targetWebContentsId: 10,
			targetKind: 'monitor',
			monitorDestinationId: 10,
		});
		expect(hub.snapshot().counters.monitorRegistrations).toBe(1);
		// Re-report (displayVisible churn) does not re-register.
		hub.registerMonitorDestination(10, 'mixer');
		expect(hub.snapshot().counters.monitorRegistrations).toBe(1);
		// Monitor window bridge-state reads are not steal attempts.
		hub.noteNonClaimantRegistration(10);
		expect(hub.snapshot().counters.targetStealsPrevented).toBe(0);
	});

	it('voice priority + voice return: voice displaces monitor, leave hands bus1 back', () => {
		const hub = new PcmTargetClaim();
		hub.registerMonitorDestination(10, 'mixer');
		hub.claim('voice', 20);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 20, kind: 'voice'});
		// Monitor re-report while voice live cannot steal.
		expect(hub.registerMonitorDestination(10, 'mixer')).toBe(false);
		expect(hub.destinationFor(1).webContentsId).toBe(20);
		// Voice return: still-registered Monitor is destination again.
		hub.release('voice', 20);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
		// Same through a global voice episode end.
		hub.claim('voice', 20);
		hub.releaseKind('voice');
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
	});

	it('mic-test and share-only claim outrank monitor; their end returns to monitor', () => {
		const hub = new PcmTargetClaim();
		hub.registerMonitorDestination(10, 'settings');
		hub.claim('mic-test', 11);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 11, kind: 'mic-test'});
		hub.release('mic-test', 11);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
		// Share-only still requires its voice claim (proof gates
		// sounding in StudioIpc); the claim outranks Monitor and
		// share end returns bus 1 to Monitor, bus 2 to nobody.
		const share = new ShareOnlyVoiceClaim();
		expect(share.noteLiveSharing(12, hub.claimantId('voice'), false)).toBe(true);
		hub.claim('voice', 12);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 12, kind: 'voice'});
		expect(hub.destinationFor(2)).toEqual({webContentsId: 12, kind: 'voice'});
		const released = share.noteShareEnded(12);
		hub.release('voice', released as number);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
		expect(hub.destinationFor(2).webContentsId).toBeNull();
	});

	it('discord alone + monitor: discord keeps bus252, monitor keeps bus1', () => {
		const hub = new PcmTargetClaim();
		hub.claim('discord', 30);
		expect(hub.registerMonitorDestination(10, 'mixer')).toBe(true);
		expect(hub.destinationFor(252)).toEqual({webContentsId: 30, kind: 'discord'});
		expect(hub.destinationFor(1)).toEqual({webContentsId: 10, kind: 'monitor'});
		hub.releaseKind('discord');
		expect(hub.destinationFor(1).webContentsId).toBe(10);
	});

	it('second monitor window cannot steal; close/destroy/reload promotes the next', () => {
		const hub = new PcmTargetClaim();
		hub.registerMonitorDestination(10, 'mixer');
		expect(hub.registerMonitorDestination(11, 'mixer')).toBe(false);
		expect(hub.destinationFor(1).webContentsId).toBe(10);
		// Same window, second surface: closing mixer keeps the
		// settings registration of the same window live.
		hub.registerMonitorDestination(10, 'settings');
		hub.unregisterMonitorDestination(10, 'mixer');
		expect(hub.destinationFor(1).webContentsId).toBe(10);
		hub.unregisterMonitorDestination(10, 'settings');
		expect(hub.destinationFor(1)).toEqual({webContentsId: 11, kind: 'monitor'});
		// Destroy promotes/clears; reload clear does the same.
		hub.registerMonitorDestination(12, 'mixer');
		expect(hub.windowDestroyed(11)).toBe(true);
		expect(hub.destinationFor(1).webContentsId).toBe(12);
		expect(hub.clearMonitorDestinations(12)).toBe(true);
		expect(hub.destinationFor(1).webContentsId).toBeNull();
		expect(hub.snapshot().monitorDestinationId).toBeNull();
	});

	it('denied mic-test occupancy is explicit: named, counted once, forwards nothing, restored on voice release', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 99);
		const denied = hub.claim('mic-test', 20);
		// The residual: claimed:false used to arrive with
		// ownerWebContentsId === self and nothing naming the
		// occupancy the denial had taken.
		expect(denied).toMatchObject({
			claimed: false,
			reason: 'pcm-target-voice-priority',
			ownerWebContentsId: 20,
			occupancy: 'claimant-denied-voice-priority',
			displacedStandbyWebContentsId: null,
		});
		expect(hub.destinationFor(1)).toEqual({webContentsId: 99, kind: 'voice'});
		// Re-assert repeats the named occupancy without
		// inflating the occupancy count; a second mic-test
		// window meets the named owner as standby.
		expect(hub.claim('mic-test', 20)).toMatchObject({occupancy: 'claimant-denied-voice-priority'});
		expect(hub.claim('mic-test', 21)).toMatchObject({
			claimed: false,
			reason: 'pcm-target-same-kind-owner',
			ownerWebContentsId: 20,
			occupancy: 'standby',
		});
		expect(hub.snapshot().counters).toMatchObject({
			micTestClaimsDeniedVoicePriority: 1,
			micTestDeniedClaimantOccupancies: 1,
		});
		// Occupancy is deliberate: voice release restores it.
		hub.release('voice', 99);
		expect(hub.destinationFor(1)).toEqual({webContentsId: 20, kind: 'mic-test'});
		expect(hub.claim('mic-test', 20)).toMatchObject({claimed: true, occupancy: 'claimant'});
	});

	it('standby displacement and forced-displaced drop are named and counted, never vanished', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		expect(hub.claim('voice', 21)).toMatchObject({occupancy: 'standby', displacedStandbyWebContentsId: null});
		// Third window: latest standby wins, 21 named + counted.
		expect(hub.claim('voice', 22)).toMatchObject({
			claimed: false,
			occupancy: 'standby',
			displacedStandbyWebContentsId: 21,
		});
		// Repeat standby claim displaces nobody.
		expect(hub.claim('voice', 22).displacedStandbyWebContentsId).toBeNull();
		expect(hub.snapshot().counters.standbyDisplacements).toBe(1);
		// Forced re-election while 22 waits: holder 20 cannot
		// become standby and drops out, counted.
		expect(hub.forceClaim('voice', 23)).toBe(true);
		expect(hub.snapshot().counters.forcedDisplacedDropped).toBe(1);
		expect(hub.claimantId('voice')).toBe(23);
		expect(hub.standbyId('voice')).toBe(22);
	});
});
