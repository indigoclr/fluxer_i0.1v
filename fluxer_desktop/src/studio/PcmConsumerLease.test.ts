// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {Bus2ShareGate, DiscordSendTapCounters, EventLoopStallCounters, firstZeroHop, scopedFirstZeroHops} from '@electron/studio/PcmChainDiagnostics';
import {
	normalizePcmAckOutcome,
	PcmConsumerLease,
	PCM_CONSUMER_LEASE_MS,
	type PcmAckOutcome,
	type PcmKindActivity,
	type PcmRendererBus,
} from '@electron/studio/PcmConsumerLease';
import {PcmCreditGate} from '@electron/studio/PcmCreditGate';
import {PcmTargetClaim, type PcmTargetClaimKind} from '@electron/studio/PcmTargetClaim';

const LEASE = PCM_CONSUMER_LEASE_MS;

function outcome(partial: Partial<PcmAckOutcome> & {count: number}): PcmAckOutcome {
	return {
		accepted: 0,
		unprovenVoid: 0,
		noSubscriber: 0,
		allExceptions: 0,
		allRejected: 0,
		subscriberExceptions: 0,
		...partial,
	};
}

/** Send + ack `frames` frames of one outcome kind across a span. */
function feed(
	lease: PcmConsumerLease,
	id: number,
	bus: PcmRendererBus,
	kind: 'accepted' | 'unprovenVoid' | 'noSubscriber' | 'allExceptions' | 'allRejected',
	startMs: number,
	spanMs: number,
	frames = 30,
): void {
	for (let i = 0; i < frames; i++) {
		const at = startMs + Math.floor((spanMs * i) / Math.max(1, frames - 1));
		lease.noteOffered(bus, at);
		lease.noteIpcSent(id, bus, at);
		lease.noteAck(id, bus, outcome({count: 1, [kind]: 1}), at);
	}
}

function activity(
	partial: Partial<Record<PcmTargetClaimKind, PcmKindActivity>>,
): Record<PcmTargetClaimKind, PcmKindActivity> {
	return {
		voice: {live: false, ownerKnown: true, ownerWebContentsId: null},
		'mic-test': {live: false, ownerKnown: true, ownerWebContentsId: null},
		discord: {live: false, ownerKnown: false, ownerWebContentsId: null},
		...partial,
	};
}

function busOf(lease: PcmConsumerLease, key: string, nowMs: number): Record<string, unknown> {
	return (lease.snapshot(nowMs) as Record<string, Record<string, unknown>>)[key] as Record<
		string,
		unknown
	>;
}

describe('H-1 claim refusal is returned, dead consumers expire (entry matrix)', () => {
	it('competition: refusal carries owner, reason and standby', () => {
		const hub = new PcmTargetClaim();
		expect(hub.claim('voice', 20)).toMatchObject({
			claimed: true,
			kind: 'voice',
			ownerWebContentsId: 20,
			standby: false,
		});
		expect(hub.claim('voice', 21)).toMatchObject({
			claimed: false,
			reason: 'pcm-target-same-kind-owner',
			requestedWebContentsId: 21,
			ownerWebContentsId: 20,
			standbyWebContentsId: 21,
			standby: true,
		});
	});

	it('double window: never-started owner (no subscriber) expires, standby promoted, dead re-claim denied', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		const events = lease.evaluate(LEASE);
		expect(events.map((e) => e.reason)).toContain('consumer-not-consuming-any-bus');
		expect(hub.claimantId('voice')).toBe(21);
		expect(hub.expiryCounters()).toMatchObject({leaseExpiries: 1, leaseExpiryPromotions: 1});
		// The dead window re-reporting activity cannot steal it back.
		expect(hub.claim('voice', 20)).toMatchObject({claimed: false, standby: true});
		expect(hub.claimantId('voice')).toBe(21);
	});

	it('ack heartbeat stop: frames sent, no acks, claim expires', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		hub.claim('discord', 31);
		for (let i = 0; i < 30; i++) {
			lease.noteOffered(252, i * 200);
			lease.noteIpcSent(30, 252, i * 200);
		}
		expect(lease.evaluate(LEASE).map((e) => e.reason)).toContain(
			'consumer-ack-heartbeat-stopped',
		);
		expect(hub.claimantId('discord')).toBe(31);
	});

	it('reload: grace from reload, consumer never returns -> expire; returns -> kept', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'accepted', 0, 1000);
		lease.noteReload(20, 2000);
		// Bad frames for less than a lease span: still the owner.
		feed(lease, 20, 1, 'noSubscriber', 2000, 2000);
		expect(lease.evaluate(4000)).toEqual([]);
		expect(hub.claimantId('voice')).toBe(20);
		feed(lease, 20, 1, 'noSubscriber', 4000, 4000);
		expect(lease.evaluate(8000).length).toBeGreaterThan(0);
		expect(hub.claimantId('voice')).toBeNull();

		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('voice', 20);
		lease2.noteReload(20, 0);
		feed(lease2, 20, 1, 'noSubscriber', 0, 2000);
		feed(lease2, 20, 1, 'accepted', 2000, 6000);
		expect(lease2.evaluate(8000)).toEqual([]);
		expect(hub2.claimantId('voice')).toBe(20);
		expect(busOf(lease2, 'bus1', 8000).state).toBe('send-subscriber-accepted-proven');
	});

	it('destroy and renderer-gone promote the standby at once', () => {
		const hub = new PcmTargetClaim();
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		hub.windowDestroyed(20);
		expect(hub.claimantId('voice')).toBe(21);

		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('discord', 30);
		hub2.claim('discord', 31);
		expect(lease2.noteRendererGone(30, 0).map((e) => e.reason)).toEqual([
			'consumer-renderer-process-gone',
		]);
		expect(hub2.claimantId('discord')).toBe(31);
	});

	it('explicit rejection and all-exceptions are non-consumption, not health', () => {
		for (const kind of ['allRejected', 'allExceptions'] as const) {
			const hub = new PcmTargetClaim();
			const lease = new PcmConsumerLease(hub);
			hub.claim('mic-test', 10);
			feed(lease, 10, 1, kind, 0, LEASE);
			expect(lease.evaluate(LEASE).length).toBeGreaterThan(0);
			expect(hub.claimantId('mic-test')).toBeNull();
		}
	});

	it('legacy void: never evicted on suspicion, never called proven', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'unprovenVoid', 0, LEASE * 4, 200);
		expect(lease.evaluate(LEASE * 4)).toEqual([]);
		expect(hub.claimantId('voice')).toBe(20);
		expect(busOf(lease, 'bus1', LEASE * 4)).toMatchObject({
			state: 'send-subscriber-unproven-legacy-void',
			consumerAcceptedFrames: 0,
			unprovenVoidFrames: 200,
		});
	});

	it('speech ending does not evict: spans are frame-measured, not wall clock', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		feed(lease, 30, 252, 'noSubscriber', 0, 1000);
		expect(lease.evaluate(60_000)).toEqual([]);
		expect(hub.claimantId('discord')).toBe(30);
	});

	it('bus lease: dead receive bus re-elects discord standby; proven Master is never churned for a dead share bus', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('discord', 30);
		hub.claim('discord', 31);
		// Discord window only rejects; voice is a different window.
		feed(lease, 20, 1, 'accepted', 0, LEASE);
		feed(lease, 30, 252, 'allRejected', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('discord')).toBe(31);
		expect(hub.claimantId('voice')).toBe(20);

		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('voice', 20);
		hub2.claim('voice', 21);
		for (let i = 0; i <= 10; i++) {
			feed(lease2, 20, 2, 'allRejected', i * 600, 0, 4);
			feed(lease2, 20, 1, 'accepted', i * 600 + 1, 0, 4);
		}
		expect(lease2.evaluate(7000)).toEqual([]);
		expect(hub2.claimantId('voice')).toBe(20);
		expect(busOf(lease2, 'bus2', 7000).state).toBe('no-send-consumer-not-consuming');
	});

	it('acceptance stopped with only bad outcomes names explicit no-playback', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		feed(lease, 30, 252, 'accepted', 0, 1000);
		feed(lease, 30, 252, 'allRejected', 1000, 3000);
		// Bad span not yet a full lease, but acceptance is stale:
		// state must already refuse to claim playback.
		feed(lease, 30, 252, 'allRejected', 6000, 100);
		expect(String(busOf(lease, 'bus252Receive', 6100).state)).toMatch(/^no-playback-/);
	});
});

describe('H-3 claim/activity binding', () => {
	it('activity without claim is repaired; owner differs is re-elected, displaced waits', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		const events = lease.reconcile(
			activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			0,
		);
		expect(events.map((e) => e.reason)).toContain('activity-without-claim-repaired');
		expect(hub.claimantId('voice')).toBe(20);

		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('voice', 99);
		lease2.reconcile(activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}), 0);
		expect(hub2.claimantId('voice')).toBe(20);
		expect(hub2.standbyId('voice')).toBe(99);
		expect(hub2.expiryCounters().forcedReElections).toBe(1);
	});

	it('disqualified activity owner is not force-bound back; standby serving is named', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		lease.reconcile(
			activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			LEASE + 1,
		);
		expect(hub.claimantId('voice')).toBe(21);
		const binding = (lease.snapshot(LEASE + 1) as {binding: Record<string, {state: string}>})
			.binding;
		expect(binding.voice?.state).toBe('activity-owner-consumer-disqualified-standby-serving');
	});

	it('promotion after leave, stale deadline, rejoin: consistent at every step', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		hub.release('voice', 20); // standby 21 promoted, but not in a call
		expect(hub.claimantId('voice')).toBe(21);
		lease.reconcile(activity({}), 0);
		expect(hub.claimantId('voice')).toBe(21); // grace: 21 may re-report
		const events = lease.reconcile(activity({}), 10_000);
		expect(events.map((e) => e.reason)).toContain('claim-without-activity-deadline');
		expect(hub.claimantId('voice')).toBeNull();
		// Rejoin: fresh claim + activity bind cleanly.
		hub.claim('voice', 21);
		lease.reconcile(activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 21}}), 11_000);
		const binding = (lease.snapshot(11_000) as {binding: Record<string, {state: string}>}).binding;
		expect(binding.voice?.state).toBe('bound');
	});

	it('discord is main-owned live; a lost discord claim goes stale, not forever', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		lease.reconcile(
			activity({discord: {live: true, ownerKnown: false, ownerWebContentsId: null}}),
			0,
		);
		expect(hub.claimantId('discord')).toBe(30);
		lease.reconcile(activity({}), 1000);
		lease.reconcile(activity({}), 11_000);
		expect(hub.claimantId('discord')).toBeNull();
	});
});

describe('H-2/D-2 hop counters', () => {
	it('offered/IPC/ack/accepted/bad/void and drops by reason stay separate per bus', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		lease.noteOffered(1, 0);
		lease.noteDrop(1, 'activity-gate');
		lease.noteOffered(1, 0);
		lease.noteDrop(1, 'no-target');
		feed(lease, 20, 1, 'accepted', 0, 100, 5);
		feed(lease, 20, 1, 'noSubscriber', 200, 100, 3);
		lease.noteIpcSent(20, 1, 300);
		lease.noteIpcSent(20, 1, 300);
		lease.noteAck(20, 1, outcome({count: 2, allExceptions: 2, subscriberExceptions: 4}), 400);
		feed(lease, 20, 252, 'unprovenVoid', 0, 100, 7);
		expect(busOf(lease, 'bus1', 500)).toMatchObject({
			routingOfferedFrames: 10,
			ipcSentFrames: 10,
			preloadAckedFrames: 10,
			consumerAcceptedFrames: 5,
			noSubscriberFrames: 3,
			allExceptionFrames: 2,
			subscriberExceptions: 4,
			workletConsumedFrames: null,
		});
		expect(
			(busOf(lease, 'bus1', 500).droppedByReason as Record<string, number>)['activity-gate'],
		).toBe(1);
		expect(busOf(lease, 'bus252Receive', 500)).toMatchObject({
			routingOfferedFrames: 7,
			unprovenVoidFrames: 7,
			consumerAcceptedFrames: 0,
		});
	});

	it('ack normalization: old preload is unproven, surplus cannot fabricate acceptance', () => {
		expect(normalizePcmAckOutcome({bus: 1, count: 4}, 4)).toMatchObject({
			accepted: 0,
			unprovenVoid: 4,
		});
		expect(
			normalizePcmAckOutcome({accepted: 99, noSubscriber: 3}, 4),
		).toMatchObject({noSubscriber: 3, accepted: 1, unprovenVoid: 0});
		expect(normalizePcmAckOutcome({accepted: -1, allRejected: 'x'}, 2)).toMatchObject({
			accepted: 0,
			unprovenVoid: 2,
		});
	});

	it('credit is per window+bus and archived lanes stay readable', () => {
		const gate = new PcmCreditGate<number>();
		for (let i = 0; i < 40; i++) gate.offer(20, 252, i, i * 5);
		gate.offer(20, 1, 100, 0);
		gate.ack(20, 1, 1, 10);
		gate.offer(21, 1, 200, 0);
		const lanes = gate.laneCounters();
		expect(lanes.find((l) => l.bus === 252)).toMatchObject({
			webContentsId: 20,
			offeredFrames: 40,
			sentFrames: 8,
			droppedOldestFrames: 28,
			ackedFrames: 0,
		});
		expect(lanes.find((l) => l.bus === 1 && l.webContentsId === 20)).toMatchObject({
			offeredFrames: 1,
			ackedFrames: 1,
			droppedOldestFrames: 0,
		});
		gate.forget(20);
		expect(gate.laneCounters().find((l) => l.bus === 252)).toMatchObject({
			live: false,
			droppedWindowGoneFrames: 4,
		});
		// Aggregate is still the sum, cumulative.
		expect(gate.snapshot().offeredFrames).toBe(42);
	});
});

describe('H-6/H-7 chain diagnostics', () => {
	it('bus2: five conditions individually, simultaneous causes both visible', () => {
		const gate = new Bus2ShareGate();
		const all = {
			inCallOrSharing: true,
			audioShareEnabled: true,
			outputDesignated: true,
			proofProven: true,
			screenDirectAbsent: true,
		};
		expect(gate.evaluate(all, 0)).toBe(true);
		for (const key of Object.keys(all)) {
			expect(gate.evaluate({...all, [key]: false}, 1)).toBe(false);
		}
		expect(gate.evaluate({...all, proofProven: false, outputDesignated: false}, 2)).toBe(false);
		const snap = gate.snapshot(2) as {
			failedFramesByCondition: Record<string, number>;
			lastFailingConditions: Array<string>;
			passedFrames: number;
			droppedFrames: number;
		};
		expect(snap.failedFramesByCondition).toEqual({
			inCallOrSharing: 1,
			audioShareEnabled: 1,
			outputDesignated: 2,
			proofProven: 2,
			screenDirectAbsent: 1,
		});
		expect(snap.lastFailingConditions).toEqual(['outputDesignated', 'proofProven']);
		expect(snap).toMatchObject({passedFrames: 1, droppedFrames: 6});
	});

	it('discord send tap: generated/gate/activity/adapter hops and first zero', () => {
		const tap = new DiscordSendTapCounters();
		tap.noteGenerated(false, 0);
		tap.noteGenerated(true, 0);
		tap.noteDroppedNotSending(false, true);
		tap.noteDroppedNotSending(true, false);
		tap.noteAdapterPush(true, 1);
		tap.noteAdapterPush(false, 1);
		expect(tap.snapshot(1)).toMatchObject({
			generatedFrames: 2,
			generatedMasterOnlyFrames: 1,
			generatedWithShareFrames: 1,
			droppedGateClosedFrames: 1,
			droppedActivityOffFrames: 1,
			adapterAcceptedFrames: 1,
			adapterRejectedFrames: 1,
		});
	expect(firstZeroHop([['udp', 5], ['decode', 0], ['sink', 0]])).toBe('decode');
		expect(firstZeroHop([['udp', 5], ['peer', null], ['sink', 2]])).toBeNull();
		// .94 strict: first-hop zero needs expected evidence,
	// downstream zero needs sustained upstream.
		expect(firstZeroHop([['udp', 0], ['decode', 0]])).toBeNull();
		expect(firstZeroHop([['udp', 0, true], ['decode', 0]])).toBe('udp');
		expect(firstZeroHop([['udp', 2], ['decode', 0]])).toBeNull();
	});

	it('wiring: truthful preload ack, claim in replies, one debug body, forwarded after send', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8').replace(/\r\n/g, '\n');
		const preload = readFileSync(join(here, '../preload/index.ts'), 'utf8').replace(/\r\n/g, '\n');
		// Outcome classification lives in the identity-bound
		// registry the preload dispatches through.
		const ackRegistry = readFileSync(join(here, 'PcmSubscriberAck.ts'), 'utf8').replace(/\r\n/g, '\n');
		expect(preload).toContain('studioPcmSubscribers.dispatch(frame)');
		expect(ackRegistry).toContain("'noSubscriber'");
		expect(ackRegistry).toContain("'allExceptions'");
		expect(ackRegistry).toContain("'allRejected'");
		expect(ackRegistry).toContain("'unprovenVoid'");
		expect(ipc).toContain('pcmConsumerDebug: pcmConsumerDebugSnapshot(discord)');
		expect(ipc).toContain('return {...plan, pcmClaim};');
		expect(ipc).toContain("pcmTargetClaim.status('discord', event.sender.id)");
		expect(ipc).toContain('bus2ShareGate.evaluate(');
		expect(ipc).toContain('armPcmConsumerWatchdog();');
		expect(ipc).toContain('peer-real-device-evidence-required');
		// Forwarded increments live in sendPcmFrame, after send().
		const sendAt = ipc.indexOf('target.webContents.send(PCM_FORWARD_CHANNEL, frame);');
		const forwardedAt = ipc.indexOf('pcmForwardedFrames += 1;');
		expect(sendAt).toBeGreaterThan(-1);
		expect(forwardedAt).toBeGreaterThan(sendAt);
		expect(ipc.match(/pcmForwardedFrames \+= 1;/g)).toHaveLength(1);
	});
});

describe('audit mediums: other-kind proof / bus ack-stop / over-ack / disqualify guard / scopes', () => {
	it('other-kind proof does not block bus re-election; same window keeps the proven kind', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('discord', 20);
		hub.claim('discord', 31);
		// Same window: Master (voice) proven, receive (discord) dead.
		for (let i = 0; i <= 10; i++) {
			feed(lease, 20, 252, 'allRejected', i * 600, 0, 4);
			feed(lease, 20, 1, 'accepted', i * 600 + 1, 0, 4);
		}
		const events = lease.evaluate(7000);
		expect(events.map((e) => e.reason)).toContain('consumer-not-consuming-bus252');
		expect(hub.claimantId('discord')).toBe(31);
		expect(hub.claimantId('voice')).toBe(20);
	});

	it('bus ack-stop re-elects even while another bus acks keep the window alive', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('discord', 20);
		hub.claim('discord', 31);
		for (let i = 0; i < 30; i++) {
			lease.noteOffered(252, i * 200);
			lease.noteIpcSent(20, 252, i * 200);
			feed(lease, 20, 1, 'accepted', i * 200 + 1, 0, 1);
		}
		const events = lease.evaluate(LEASE);
		expect(events.map((e) => e.reason)).toContain('consumer-ack-heartbeat-stopped-bus252');
		expect(hub.claimantId('discord')).toBe(31);
		expect(hub.claimantId('voice')).toBe(20);
	});

	it('unbound over-ack fabricates no acceptance and re-qualifies nobody', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		feed(lease, 30, 252, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('discord')).toBeNull();
		expect(lease.isDisqualified('discord', 30)).toBe(true);
		// Ack for frames never sent (lane expired): counted, inert.
		lease.noteAck(30, 252, outcome({count: 999, accepted: 999}), LEASE + 1);
		expect(busOf(lease, 'bus252Receive', LEASE + 1)).toMatchObject({
			consumerAcceptedFrames: 0,
			overAckFrames: 999,
		});
		expect(lease.isDisqualified('discord', 30)).toBe(true);
		// Automatic re-claim refused+counted; explicit opens a
		// provisional episode only (still disqualified, not
		// valid) until primary-bus accepted proof.
		lease.noteAutomaticClaimRefused('discord', 30, LEASE + 2);
		expect((lease.snapshot(LEASE + 2) as {automaticClaimRefusals: number}).automaticClaimRefusals).toBe(1);
		expect(lease.beginExplicitEpisode('discord', 30, 'discord-receiving-on', LEASE + 3)).toMatchObject({
			provisional: true,
			started: true,
		});
		expect(lease.isDisqualified('discord', 30)).toBe(true);
		expect(lease.isProvisional('discord', 30)).toBe(true);
	});

	it('partial ack releases only what it acks', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		for (let i = 0; i < 8; i++) lease.noteIpcSent(20, 1, 0);
		lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), 10);
		const current = busOf(lease, 'bus1', 10).currentConsumer as {sentSinceAck: number};
		expect(current.sentSinceAck).toBe(7);
	});

	it('episode hops reset apart from cumulative; first zero is per scope', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('discord', 30);
		feed(lease, 30, 252, 'accepted', 0, 100, 5);
		lease.resetBusEpisode(252);
		lease.noteOffered(252, 200);
		const bus = busOf(lease, 'bus252Receive', 200);
		expect(bus.consumerAcceptedFrames).toBe(5);
		expect(bus.episode).toMatchObject({routingOfferedFrames: 1, ipcSentFrames: 0, consumerAcceptedFrames: 0});
		expect(
			scopedFirstZeroHops([
				['udp', 30, 'episode'],
				['bus252IpcSent', 0, 'episode'],
				['bus252IpcSentCumulative', 500, 'cumulative-main'],
			]),
		).toEqual({episode: 'bus252IpcSent', 'cumulative-main': null});
		const tap = new DiscordSendTapCounters();
		tap.noteGenerated(false, 0);
		tap.resetEpisode();
		expect(tap.snapshot(0).generatedFrames).toBe(1);
		expect(tap.snapshot(0).episode.generatedFrames).toBe(0);
	});
});

describe('C-1/C-2/C-4 primary bus, kind-exact re-qualification, credit lanes', () => {
	it('C-1: dead Master bus 1 re-elects standby despite proven share bus 2', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		for (let i = 0; i <= 10; i++) {
			feed(lease, 20, 1, 'allRejected', i * 600, 0, 4);
			feed(lease, 20, 2, 'accepted', i * 600 + 1, 0, 4);
		}
		const events = lease.evaluate(7000);
		expect(events).toContainEqual(
			expect.objectContaining({scope: 'kind', kind: 'voice', bus: 1, webContentsId: 20}),
		);
		expect(hub.claimantId('voice')).toBe(21);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
	});

	it('C-2: mic-test acceptance on bus 1 does not re-qualify disqualified voice', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		hub.release('voice', 21);
		hub.claim('mic-test', 20);
		feed(lease, 20, 1, 'accepted', LEASE + 100, 100, 5);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
	});

	it('C-2: ack re-qualifies the send-time kind only, never the ack-time destination kind', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('mic-test', 20);
		hub.claim('mic-test', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		hub.release('mic-test', 21);
		// Frame routed to window 20 as VOICE; mic-test takes
		// bus 1 in the same window before the ack lands. The
		// voice acceptance must not clear mic-test.
		hub.claim('voice', 20);
		lease.noteIpcSent(20, 1, LEASE + 100);
		hub.release('voice', 20);
		hub.claim('mic-test', 20);
		lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), LEASE + 110);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		// Mixed-kind unacked pool (voice + mic-test frames,
		// one aggregate ack): ambiguous, clears nobody.
		hub.release('mic-test', 20);
		hub.claim('voice', 20);
		lease.noteIpcSent(20, 1, LEASE + 200);
		hub.release('voice', 20);
		hub.claim('mic-test', 20);
		lease.noteIpcSent(20, 1, LEASE + 210);
		lease.noteAck(20, 1, outcome({count: 2, accepted: 2}), LEASE + 220);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		// A fresh frame routed AND acked as mic-test in this
		// window is the proven recovery: it clears exactly
		// mic-test.
		feed(lease, 20, 1, 'accepted', LEASE + 300, 0, 1);
		expect(lease.isDisqualified('mic-test', 20)).toBe(false);
	});

	it('C-2: promotion/binding alone never re-qualifies; proven acceptance does, named until then', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		// Disqualified window becomes standby, then claimant
		// by promotion: wiring alone must not clear it or
		// hide it as bound.
		hub.claim('voice', 20);
		hub.release('voice', 21);
		expect(hub.claimantId('voice')).toBe(20);
		lease.reconcile(
			activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			LEASE + 1,
		);
		let binding = (lease.snapshot(LEASE + 1) as {binding: Record<string, {state: string}>}).binding;
		expect(binding.voice?.state).toBe('activity-owner-consumer-disqualified-claimant-serving');
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		feed(lease, 20, 1, 'accepted', LEASE + 100, 0, 1);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
		lease.reconcile(
			activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			LEASE + 200,
		);
		binding = (lease.snapshot(LEASE + 200) as {binding: Record<string, {state: string}>}).binding;
		expect(binding.voice?.state).toBe('bound');

		// Main-owned discord mirrors it: promoted disqualified
		// claimant is named, acceptance for discord clears it.
		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('discord', 30);
		hub2.claim('discord', 31);
		feed(lease2, 30, 252, 'noSubscriber', 0, LEASE);
		lease2.evaluate(LEASE);
		expect(lease2.isDisqualified('discord', 30)).toBe(true);
		hub2.claim('discord', 30);
		hub2.release('discord', 31);
		expect(hub2.claimantId('discord')).toBe(30);
		lease2.reconcile(activity({discord: {live: true, ownerKnown: false, ownerWebContentsId: null}}), LEASE + 1);
		const binding2 = (lease2.snapshot(LEASE + 1) as {binding: Record<string, {state: string}>}).binding;
		expect(binding2.discord?.state).toBe('consumer-disqualified-claimant-serving');
		expect(lease2.isDisqualified('discord', 30)).toBe(true);
		feed(lease2, 30, 252, 'accepted', LEASE + 100, 0, 1);
		expect(lease2.isDisqualified('discord', 30)).toBe(false);
	});

	it('C-4: forgetLane drops only the dead lane; unknown ack creates no lane', () => {
		const gate = new PcmCreditGate<string>({creditFrames: 1, queueFrames: 4});
		gate.offer(20, 1, 'a', 0);
		gate.offer(20, 1, 'stale', 1);
		gate.offer(20, 2, 'b', 0);
		gate.forgetLane(20, 1);
		expect(gate.laneCounters().find((l) => l.bus === 1)).toMatchObject({
			live: false,
			queuedNow: 0,
			droppedWindowGoneFrames: 1,
		});
		expect(gate.laneCounters().find((l) => l.bus === 2)?.live).toBe(true);
		// Fresh offer sends fresh audio, never the stale queue.
		expect(gate.offer(20, 1, 'fresh', 10_000)).toEqual(['fresh']);
		for (let id = 100; id < 300; id++) gate.ack(id, 252, 3, 10_000);
		expect(gate.laneCounters().length).toBe(2);
		expect(gate.snapshot().overAckFrames).toBe(600);
	});
});

describe('C-2 explicit operation binding: new episode -> re-election -> proof then valid', () => {
	/** Disqualify `kind` in window `id` (dead consumer, no standby). */
	function disqualify(kind: PcmTargetClaimKind, id: number, primary: PcmRendererBus) {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim(kind, id);
		feed(lease, id, primary, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified(kind, id)).toBe(true);
		expect(hub.claimantId(kind)).toBeNull();
		return {hub, lease};
	}

	it.each([
		['voice', 'voice-join', 1],
		['voice', 'share-start', 1],
		['mic-test', 'mic-test-start', 1],
		['discord', 'discord-join', 252],
		['discord', 'discord-receiving-on', 252],
	] as const)(
		'%s via %s: explicit re-elects provisionally, forwarding zero counted before proof, proof validates',
		(kind, operation, primary) => {
			const {hub, lease} = disqualify(kind, 20, primary);
			const episode = lease.beginExplicitEpisode(kind, 20, operation, LEASE + 10);
			expect(episode).toMatchObject({provisional: true, started: true, episode: 1});
			// Re-election: claim succeeds again, but wiring is
			// not validity.
			expect(hub.claim(kind, 20).claimed).toBe(true);
			expect(lease.isDisqualified(kind, 20)).toBe(true);
			// Before proof: non-primary buses and in-interval
			// primary frames drop counted; one silent probe
			// per interval may cross.
			const secondary = primary === 1 ? 2 : 1;
			expect(lease.forwardingDecision(secondary as PcmRendererBus, kind, 20, LEASE + 10)).toBe('drop-pre-proof');
			expect(lease.forwardingDecision(primary, kind, 20, LEASE + 10)).toBe('probe');
			expect(lease.forwardingDecision(primary, kind, 20, LEASE + 11)).toBe('drop-pre-proof');
			const busKey = primary === 1 ? 'bus1' : 'bus252Receive';
			expect(busOf(lease, busKey, LEASE + 11)).toMatchObject({
				state: `no-${primary === 252 ? 'playback' : 'send'}-explicit-episode-awaiting-consumer-proof`,
				preProofDroppedFrames: 1,
				droppedByReason: expect.objectContaining({'pre-proof': 1}),
			});
			// Repeated explicit flag in the same episode is
			// idempotent: no new episode, throttle not reset.
			expect(lease.beginExplicitEpisode(kind, 20, operation, LEASE + 12)).toMatchObject({
				provisional: true,
				started: false,
				episode: 1,
			});
			expect(lease.forwardingDecision(primary, kind, 20, LEASE + 12)).toBe('drop-pre-proof');
			// Probe sent + accepted ack = proof -> valid, and
			// normal forwarding opens.
			lease.noteIpcSent(20, primary, LEASE + 120, {probe: true});
			expect(busOf(lease, busKey, LEASE + 120)).toMatchObject({probeIpcSentFrames: 1});
			lease.noteAck(20, primary, outcome({count: 1, accepted: 1}), LEASE + 121);
			expect(lease.isProvisional(kind, 20)).toBe(false);
			expect(lease.isDisqualified(kind, 20)).toBe(false);
			expect(lease.forwardingDecision(primary, kind, 20, LEASE + 122)).toBe('forward');
			const snap = lease.snapshot(LEASE + 122) as {
				provisionalProofs: number;
				provisionalEpisodes: number;
				provisionalEpisodeEnds: number;
			};
			// Proof is a named subset of exactly-once ends.
			expect(snap).toMatchObject({provisionalProofs: 1, provisionalEpisodes: 1, provisionalEpisodeEnds: 1});
		},
	);

	it('secondary-bus acceptance never validates a provisional voice consumer', () => {
		const {hub, lease} = disqualify('voice', 20, 1);
		lease.beginExplicitEpisode('voice', 20, 'voice-join', LEASE + 10);
		hub.claim('voice', 20);
		// Share bus 2 and Discord-fallback bus 252 acceptance
		// (e.g. in-flight frames from before the episode)
		// must not validate the Master consumer.
		feed(lease, 20, 2, 'accepted', LEASE + 20, 0, 1);
		feed(lease, 20, 252, 'accepted', LEASE + 30, 0, 1);
		expect(lease.isProvisional('voice', 20)).toBe(true);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		feed(lease, 20, 1, 'accepted', LEASE + 40, 0, 1);
		expect(lease.isProvisional('voice', 20)).toBe(false);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
	});

	it('provisional counters: forget and reconcile ends resolve exactly once, never residue', () => {
		const snapOf = (lease: PcmConsumerLease, nowMs: number) =>
			lease.snapshot(nowMs) as {provisionalEpisodes: number; provisionalEpisodeEnds: number};

		const forgotten = disqualify('voice', 20, 1).lease;
		forgotten.beginExplicitEpisode('voice', 20, 'voice-join', LEASE + 10);
		expect(snapOf(forgotten, LEASE + 10)).toMatchObject({provisionalEpisodes: 1, provisionalEpisodeEnds: 0});
		forgotten.forgetWindow(20);
		expect(forgotten.isProvisional('voice', 20)).toBe(false);
		expect(snapOf(forgotten, LEASE + 11)).toMatchObject({provisionalEpisodes: 1, provisionalEpisodeEnds: 1});
		// A second forget cannot recount the same end.
		forgotten.forgetWindow(20);
		expect(snapOf(forgotten, LEASE + 12).provisionalEpisodeEnds).toBe(1);

		const reconciled = disqualify('voice', 21, 1).lease;
		reconciled.beginExplicitEpisode('voice', 21, 'voice-join', LEASE + 10);
		reconciled.reconcile(activity({}), LEASE + 11);
		expect(reconciled.isProvisional('voice', 21)).toBe(false);
		expect(snapOf(reconciled, LEASE + 11)).toMatchObject({provisionalEpisodes: 1, provisionalEpisodeEnds: 1});
	});

	it('re-election: explicit activity owner displaces promoted standby, named until proof, then bound', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('voice')).toBe(21);
		// Automatic reconcile must NOT re-elect the dead owner.
		lease.reconcile(activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}), LEASE + 1);
		expect(hub.claimantId('voice')).toBe(21);
		// Explicit join opens the episode; reconcile re-elects.
		lease.beginExplicitEpisode('voice', 20, 'voice-join', LEASE + 2);
		const events = lease.reconcile(
			activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			LEASE + 3,
		);
		expect(events).toContainEqual(
			expect.objectContaining({reason: 'explicit-episode-re-election', displacedWebContentsId: 21}),
		);
		expect(hub.claimantId('voice')).toBe(20);
		let binding = (lease.snapshot(LEASE + 3) as {binding: Record<string, {state: string}>}).binding;
		expect(binding.voice?.state).toBe('explicit-episode-awaiting-consumer-proof');
		feed(lease, 20, 1, 'accepted', LEASE + 100, 0, 1);
		lease.reconcile(activity({voice: {live: true, ownerKnown: true, ownerWebContentsId: 20}}), LEASE + 200);
		binding = (lease.snapshot(LEASE + 200) as {binding: Record<string, {state: string}>}).binding;
		expect(binding.voice?.state).toBe('bound');
	});

	it('provisional consumer still dead: lease expiry ends episode, standby promoted, retry needs new explicit', () => {
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('mic-test', 20);
		hub.claim('mic-test', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('mic-test')).toBe(21);
		lease.beginExplicitEpisode('mic-test', 20, 'mic-test-start', LEASE + 10);
		lease.reconcile(
			activity({'mic-test': {live: true, ownerKnown: true, ownerWebContentsId: 20}}),
			LEASE + 11,
		);
		expect(hub.claimantId('mic-test')).toBe(20);
		// Probes keep acking bad over a full lease span.
		feed(lease, 20, 1, 'noSubscriber', LEASE + 100, LEASE);
		lease.evaluate(LEASE + 100 + LEASE);
		expect(hub.claimantId('mic-test')).toBe(21);
		expect(lease.isProvisional('mic-test', 20)).toBe(false);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		// A fresh explicit start is a new episode (seq grows).
		expect(lease.beginExplicitEpisode('mic-test', 20, 'mic-test-start', LEASE * 3)).toMatchObject({
			provisional: true,
			started: true,
			episode: 2,
		});
	});

	it('episode end clears provisional + disqualification; non-disqualified explicit is not provisional', () => {
		const {lease} = disqualify('voice', 20, 1);
		lease.beginExplicitEpisode('voice', 20, 'share-start', LEASE + 10);
		expect(lease.isProvisional('voice', 20)).toBe(true);
		lease.reconcile(activity({}), LEASE + 20);
		expect(lease.isProvisional('voice', 20)).toBe(false);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
		// Healthy window explicit join: no provisional gate.
		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.claim('voice', 30);
		expect(lease2.beginExplicitEpisode('voice', 30, 'voice-join', 0)).toMatchObject({
			provisional: false,
			started: true,
		});
		expect(lease2.forwardingDecision(1, 'voice', 30, 0)).toBe('forward');
		expect(lease2.forwardingDecision(2, 'voice', 30, 0)).toBe('forward');
	});

	it('credit flush recheck: queued real frames drop counted when proof lost before flush', () => {
		// Healthy destination: queued frame flushes.
		const hub = new PcmTargetClaim();
		const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		expect(lease.creditFlushDecision(1, {claimKind: 'voice'}, 20)).toBe('send');
		expect(lease.creditFlushDecision(2, {claimKind: 'voice'}, 20)).toBe('send');
		// Kind changed in the same window / destination moved:
		// the queued frame must not flush to the new consumer.
		expect(lease.creditFlushDecision(1, {claimKind: 'mic-test'}, 20)).toBe('drop-no-target');
		expect(lease.creditFlushDecision(1, {claimKind: 'voice'}, 21)).toBe('drop-no-target');
		// Disqualified + provisional re-election: up to 4 queued
		// real frames drop pre-proof counted; only the silent
		// primary-bus probe may cross.
		const dead = disqualify('voice', 20, 1);
		dead.lease.beginExplicitEpisode('voice', 20, 'voice-join', LEASE + 10);
		dead.hub.claim('voice', 20);
		for (let i = 0; i < 4; i++) {
			expect(dead.lease.creditFlushDecision(1, {claimKind: 'voice'}, 20)).toBe('drop-pre-proof');
		}
		expect(dead.lease.creditFlushDecision(2, {claimKind: 'voice'}, 20)).toBe('drop-pre-proof');
		expect(
			dead.lease.creditFlushDecision(1, {claimKind: 'voice', preProofProbe: true}, 20),
		).toBe('send');
		expect(
			dead.lease.creditFlushDecision(2, {claimKind: 'voice', preProofProbe: true}, 20),
		).toBe('drop-pre-proof');
		expect(busOf(dead.lease, 'bus1', LEASE + 11)).toMatchObject({
			preProofDroppedFrames: expect.any(Number),
			droppedByReason: expect.objectContaining({'pre-proof': 4}),
		});
		// Probe after proof landed: dropped, never sent as audio.
		dead.lease.noteIpcSent(20, 1, LEASE + 120, {probe: true});
		dead.lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), LEASE + 121);
		expect(
			dead.lease.creditFlushDecision(1, {claimKind: 'voice', preProofProbe: true}, 20),
		).toBe('drop-pre-proof');
		expect(dead.lease.creditFlushDecision(1, {claimKind: 'voice'}, 20)).toBe('send');
		// Monitor fallback: only flagged frames, never probes.
		const hub2 = new PcmTargetClaim();
		const lease2 = new PcmConsumerLease(hub2);
		hub2.registerMonitorDestination(30, 'mixer');
		expect(lease2.creditFlushDecision(1, {claimKind: 'monitor', localMonitor: true}, 30)).toBe('send');
		expect(lease2.creditFlushDecision(1, {claimKind: 'monitor'}, 30)).toBe('drop-no-target');
		expect(
			lease2.creditFlushDecision(1, {claimKind: 'monitor', localMonitor: true, preProofProbe: true}, 30),
		).toBe('drop-no-target');
	});

	it('StudioIpc wiring: explicit operations bound, probe silent + unforwarded, clearScreen forgets lanes', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8').replace(/\r\n/g, '\n');
		// Explicit only from the operations themselves.
		expect(ipc).toContain("{explicitOperation: 'discord-join'}");
		expect(ipc).toContain("{explicitOperation: 'discord-receiving-on'}");
		expect(ipc).toContain("report.explicitOperation === 'voice-join'");
		expect(ipc).toContain("report.explicitOperation === 'mic-test-start'");
		expect(ipc).toContain("report.explicitOperation === 'share-start'");
		expect(ipc).not.toContain('clearDisqualification');
		expect(ipc).not.toContain('{explicit: true}');
		// Pre-proof gate + silent probe + forwarded exclusion.
		expect(ipc).toContain('pcmConsumerLease.forwardingDecision(bus, destination.kind, target.webContents.id, leaseNowMs())');
		expect(ipc).toContain("if (forwarding === 'drop-pre-proof') return false;");
		expect(ipc).toContain('samples: probe ? new Float32Array(samples.length) : samples');
		expect(ipc).toContain('if (frame.preProofProbe === true) return;');
		// clearScreenReportContribution must not bypass lane
		// forget (max 4 queued frames per displaced lane).
		const clearAt = ipc.indexOf('function clearScreenReportContribution');
		const clearBody = ipc.slice(clearAt, ipc.indexOf('function screenReportBridgeSnapshot', clearAt));
		expect(clearBody).toContain("releasePcmTargetClaim('voice', shareOnlyReleased)");
		expect(clearBody).toContain('pcmCreditGate.forgetLane(destinationsBeforeClear.bus2.webContentsId, 2)');
		expect(clearBody).not.toContain("pcmTargetClaim.release('voice'");
		// Credit flush recheck on BOTH flush sites (ack flush
		// and credit-lease-reset flush in offer), with lease
		// evaluation before the ack flush.
		expect(ipc).toContain('pcmConsumerLease.creditFlushDecision(bus, frame, target.webContents.id)');
		expect(ipc.match(/creditFlushAllowed\(target, bus, frame\)/g)).toHaveLength(2);
		const ackAt = ipc.indexOf('function handlePcmAck');
		const ackBody = ipc.slice(ackAt, ipc.indexOf('function applyPcmLeaseEvents', ackAt));
		expect(ackBody.indexOf('pcmConsumerLease.evaluate')).toBeLessThan(
			ackBody.indexOf('pcmCreditGate.ack'),
		);
	});
});

describe('EventLoopStallCounters (main stall evidence, .95)', () => {
	it('buckets delays with first/last/max positions', () => {
		const counters = new EventLoopStallCounters();
		counters.note(2, 1000);
		counters.note(80, 2000);
		counters.note(320, 3000);
		counters.note(60, 9000);
		counters.note(Number.NaN, 10000);
		expect(counters.snapshot(100)).toMatchObject({
			sampleIntervalMs: 100, samples: 4, over50: 3, over100: 1, over250: 1, over1000: 0,
			maxDelayMs: 320, maxDelayAtMs: 3000, firstOver50AtMs: 2000, lastOver50AtMs: 9000,
			lastDelayMs: 60,
		});
		expect(new EventLoopStallCounters().snapshot(100).avgDelayMs).toBeNull();
	});
});
