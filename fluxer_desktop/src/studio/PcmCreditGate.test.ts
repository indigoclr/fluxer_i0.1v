// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {forgetKindOwnedCreditLanes, PcmCreditGate} from './PcmCreditGate';

describe('PcmCreditGate (A-9 renderer backpressure)', () => {
	it('200ms stall: bounded stale delivery, oldest dropped, clean recovery', () => {
		const gate = new PcmCreditGate<number>();
		const sent: Array<number> = [];
		// 200 ms at 5 ms/frame = 40 frames, renderer acks none.
		for (let seq = 0; seq < 40; seq++) {
			sent.push(...gate.offer(1, 1, seq, seq * 5));
		}
		// Only the credit window (8) entered the IPC queue; the
		// drop-oldest queue holds the newest 4 (36..39); the
		// other 28 were dropped oldest-first, counted.
		expect(sent).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(gate.snapshot()).toMatchObject({
			offeredFrames: 40,
			sentFrames: 8,
			droppedOldestFrames: 28,
			inFlightNow: 8,
			queuedNow: 4,
		});
		// Recovery at 200 ms: renderer consumes the 8 in flight
		// and acks; the queued newest 4 flush, then live frames
		// send immediately. Total stale delivered = 12 frames
		// (60 ms), never the 200 ms backlog.
		const flushed = gate.ack(1, 1, 8, 200);
		expect(flushed).toEqual([36, 37, 38, 39]);
		expect(gate.offer(1, 1, 40, 205)).toEqual([40]);
		expect(gate.snapshot()).toMatchObject({ackedFrames: 8, inFlightNow: 5, queuedNow: 0});
	});

	it('steady state with prompt acks never queues or drops', () => {
		const gate = new PcmCreditGate<number>();
		for (let seq = 0; seq < 100; seq++) {
			expect(gate.offer(1, 1, seq, seq * 5)).toEqual([seq]);
			expect(gate.ack(1, 1, 1, seq * 5 + 2)).toEqual([]);
		}
		expect(gate.snapshot()).toMatchObject({droppedOldestFrames: 0, queuedFrames: 0, sentFrames: 100});
	});

	it('per-bus lanes: a bus-252 stall cannot evict Master bus 1', () => {
		const gate = new PcmCreditGate<number>();
		for (let seq = 0; seq < 40; seq++) gate.offer(1, 252, seq, seq * 5);
		expect(gate.offer(1, 1, 1000, 200)).toEqual([1000]);
		expect(gate.snapshot().droppedOldestFrames).toBe(28);
	});

	it('credit lease expiry recovers from lost acks instead of deadlocking', () => {
		const gate = new PcmCreditGate<number>();
		for (let seq = 0; seq < 20; seq++) gate.offer(1, 1, seq, seq * 5);
		// No acks at all (reload/wedge). After the 250 ms lease
		// the next offer resets credit and flushes newest queued.
		const send = gate.offer(1, 1, 20, 300);
		expect(send).toEqual([16, 17, 18, 19, 20]);
		expect(gate.snapshot()).toMatchObject({creditResets: 1, expiredInFlightFrames: 8});
	});

	it('over-acks are clamped and counted; forget drops queued frames', () => {
		const gate = new PcmCreditGate<number>();
		for (let seq = 0; seq < 12; seq++) gate.offer(7, 1, seq, seq * 5);
		expect(gate.ack(7, 1, 100, 100)).toEqual([8, 9, 10, 11]);
		expect(gate.snapshot()).toMatchObject({ackedFrames: 8, overAckFrames: 92});
		for (let seq = 12; seq < 24; seq++) gate.offer(7, 1, seq, 100 + seq * 5);
		const before = gate.snapshot().droppedOldestFrames;
		gate.forget(7);
		expect(gate.snapshot().queuedNow).toBe(0);
		expect(gate.snapshot().droppedOldestFrames).toBeGreaterThan(before);
		// Exactly-once frame resolution: forgotten in-flight
		// frames expire counted, never residue.
		const snap = gate.snapshot();
		expect(snap.inFlightNow).toBe(0);
		expect(snap.sentFrames).toBe(snap.ackedFrames + snap.expiredInFlightFrames + snap.inFlightNow);
	});

	it('acks that release nothing are not lease progress', () => {
		const gate = new PcmCreditGate<number>();
		for (let seq = 0; seq < 20; seq++) gate.offer(1, 1, seq, seq * 5);
		// Fractional acks (IPC count 0.5 passed the >0 check)
		// used to stamp progress, holding the 250 ms lease open
		// forever for a wedged renderer.
		for (let at = 100; at <= 400; at += 50) expect(gate.ack(1, 1, 0.5, at)).toEqual([]);
		expect(gate.snapshot().ackedFrames).toBe(0);
		const send = gate.offer(1, 1, 20, 405);
		expect(send).toEqual([16, 17, 18, 19, 20]);
		expect(gate.snapshot()).toMatchObject({creditResets: 1, expiredInFlightFrames: 8});
	});

	it('acks for unknown/forgotten lanes are over-ack evidence, not silent', () => {
		const gate = new PcmCreditGate<number>();
		expect(gate.ack(9, 1, 3, 0)).toEqual([]); // never sent
		gate.offer(7, 1, 0, 0);
		gate.forget(7);
		expect(gate.ack(7, 1, 2, 10)).toEqual([]); // reload race
		expect(gate.snapshot()).toMatchObject({overAckFrames: 5, ackedFrames: 0});
		// Invalid counts stay no-ops (nothing claimed to release).
		expect(gate.ack(9, 1, Number.NaN, 20)).toEqual([]);
		expect(gate.snapshot().overAckFrames).toBe(5);
	});
});

describe('C-4 residual: kind-owned all-bus forget (Med-high2)', () => {
	it('voice expiry forgets bus1+2+252 lanes; stale ack flushes nothing, fresh sends fresh', () => {
		const gate = new PcmCreditGate<string>({creditFrames: 1, queueFrames: 4});
		// Expired voice window 20: every bus lane exhausted with
		// a stale queued frame behind the in-flight one.
		for (const bus of [1, 2, 252] as const) {
			expect(gate.offer(20, bus, `inflight-${bus}`, 0)).toEqual([`inflight-${bus}`]);
			expect(gate.offer(20, bus, `stale-${bus}`, 1)).toEqual([]);
		}
		// Standby 21 promoted on bus1/2, discord 30 owns bus252.
		const forgotten = forgetKindOwnedCreditLanes(gate, 'voice', 20, {
			1: {webContentsId: 21},
			2: {webContentsId: 21},
			252: {webContentsId: 30},
		});
		expect(forgotten).toEqual([1, 2, 252]);
		for (const bus of [1, 2, 252] as const) {
			expect(gate.laneCounters().find((l) => l.webContentsId === 20 && l.bus === bus)).toMatchObject({
				live: false,
				queuedNow: 0,
				droppedWindowGoneFrames: 1,
			});
			// Stale-send reproduction: the expired window's ack
			// must not flush the queued stale frame anywhere.
			expect(gate.ack(20, bus, 1, 10)).toEqual([]);
		}
		// Re-claim sends fresh audio only, never the stale queue.
		expect(gate.offer(20, 2, 'fresh-share', 20)).toEqual(['fresh-share']);
	});

	it('same-window other kind keeps its lane: voice expiry beside discord/mic-test', () => {
		const gate = new PcmCreditGate<string>({creditFrames: 1, queueFrames: 4});
		gate.offer(20, 1, 'master', 0);
		gate.offer(20, 2, 'share-stale', 0);
		gate.offer(20, 2, 'share-queued', 1);
		gate.offer(20, 252, 'discord-receive', 0);
		// Voice expires; mic-test (same window) owns bus1 and
		// discord (same window) owns bus252, bus2 has no owner.
		const forgotten = forgetKindOwnedCreditLanes(gate, 'voice', 20, {
			1: {webContentsId: 20},
			2: {webContentsId: null},
			252: {webContentsId: 20},
		});
		expect(forgotten).toEqual([2]);
		expect(gate.laneCounters().find((l) => l.bus === 1)?.live).toBe(true);
		expect(gate.laneCounters().find((l) => l.bus === 252)?.live).toBe(true);
		expect(gate.ack(20, 2, 1, 10)).toEqual([]);
	});

	it('mic-test/discord kinds forget only their own bus', () => {
		const gate = new PcmCreditGate<string>({creditFrames: 1, queueFrames: 4});
		gate.offer(10, 1, 'mic', 0);
		gate.offer(10, 252, 'receive', 0);
		expect(
			forgetKindOwnedCreditLanes(gate, 'mic-test', 10, {
				1: {webContentsId: 11},
				2: {webContentsId: null},
				252: {webContentsId: 10},
			}),
		).toEqual([1]);
		expect(gate.laneCounters().find((l) => l.bus === 252)?.live).toBe(true);
		expect(
			forgetKindOwnedCreditLanes(gate, 'discord', 10, {
				1: {webContentsId: 11},
				2: {webContentsId: null},
				252: {webContentsId: 11},
			}),
		).toEqual([252]);
	});
});
