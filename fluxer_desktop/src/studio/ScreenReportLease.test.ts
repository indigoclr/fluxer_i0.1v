// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';

import {ScreenReportLease} from '@electron/studio/Activity';

describe('ScreenReportLease (main single owner)', () => {
	it('binds reports to the owner window and assigns main seq', () => {
		const lease = new ScreenReportLease();
		expect(lease.accept(1, true, true, 0)).toBe(1);
		expect(lease.accept(1, true, true, 1_000)).toBe(2);
		// Another window cannot silently take over a live lease.
		expect(lease.accept(2, true, false, 1_100)).toBeNull();
		expect(lease.snapshot(1_100).counters.conflicts).toBe(1);
		expect(lease.snapshot(1_100).lastFailure).toBe('screen-report-owner-conflict');
		// Owner clear releases ownership for the next window.
		expect(lease.accept(1, false, false, 1_200)).toBe(3);
		expect(lease.accept(2, true, true, 1_300)).toBe(4);
	});

	it('expires a stale lease with a named counter', () => {
		const lease = new ScreenReportLease();
		lease.accept(1, true, true, 0);
		expect(lease.expireIfStale(ScreenReportLease.LEASE_MS)).toBe(false);
		expect(lease.expireIfStale(ScreenReportLease.LEASE_MS + 1)).toBe(true);
		const snapshot = lease.snapshot(ScreenReportLease.LEASE_MS + 1);
		expect(snapshot.liveSharing).toBe(false);
		expect(snapshot.counters.leaseExpiries).toBe(1);
		expect(snapshot.lastFailure).toBe('screen-report-lease-expired');
		// After expiry another window may own the report.
		expect(lease.accept(2, true, true, ScreenReportLease.LEASE_MS + 2)).not.toBeNull();
	});

	it('a takeover after expiry counts the expiry once, before the watchdog ticks', () => {
		const lease = new ScreenReportLease();
		expect(lease.accept(1, true, true, 0)).toBe(1);
		// Lease expired at LEASE_MS; no expireIfStale ran yet.
		// The takeover is the first observer of the expiry:
		// counted once, and seq stays accepted + expiries +
		// destroyed clears (1 + 1 accepted, 1 expiry).
		expect(lease.accept(2, true, false, ScreenReportLease.LEASE_MS + 1)).toBe(3);
		const snapshot = lease.snapshot(ScreenReportLease.LEASE_MS + 1);
		expect(snapshot.counters.leaseExpiries).toBe(1);
		expect(snapshot.counters.accepted).toBe(2);
		expect(snapshot.ownerWindowId).toBe(2);
		// The watchdog must not count the same expiry again.
		expect(lease.expireIfStale(ScreenReportLease.LEASE_MS + 2)).toBe(false);
		expect(lease.snapshot(ScreenReportLease.LEASE_MS + 2).counters.leaseExpiries).toBe(1);
	});

	it("the owner's late renewal after expiry counts the expiry once", () => {
		const lease = new ScreenReportLease();
		lease.accept(1, true, true, 0);
		expect(lease.accept(1, true, true, ScreenReportLease.LEASE_MS + 500)).toBe(3);
		expect(lease.snapshot(ScreenReportLease.LEASE_MS + 500).counters.leaseExpiries).toBe(1);
		// Renewal inside the new lease counts nothing more.
		expect(lease.accept(1, true, true, ScreenReportLease.LEASE_MS + 1_500)).toBe(4);
		expect(lease.snapshot(ScreenReportLease.LEASE_MS + 1_500).counters.leaseExpiries).toBe(1);
	});

	it('window destruction clears only its own lease', () => {
		const lease = new ScreenReportLease();
		lease.accept(7, true, true, 0);
		expect(lease.windowDestroyed(8)).toBe(false);
		expect(lease.snapshot(0).liveSharing).toBe(true);
		expect(lease.windowDestroyed(7)).toBe(true);
		expect(lease.snapshot(0).counters.windowDestroyedClears).toBe(1);
		expect(lease.snapshot(0).lastFailure).toBe('screen-report-window-destroyed');
	});
});
