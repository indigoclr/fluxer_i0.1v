// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {
	resolveWaylandPortalDisplayMedia,
	WAYLAND_PORTAL_PREFERENCE_TTL_MS,
	WaylandPortalPreferenceSlot,
} from './DisplayMediaPortal';

describe('Wayland portal preference slot', () => {
	it('hands the preference to the next request only', () => {
		const slot = new WaylandPortalPreferenceSlot();
		slot.set('window', 1_000);
		expect(slot.consume(1_001)).toBe('window');
		expect(slot.consume(1_002)).toBeNull();
	});

	it('expires a preference whose start never reached the portal', () => {
		const slot = new WaylandPortalPreferenceSlot();
		slot.set('monitor', 1_000);
		expect(slot.consume(1_000 + WAYLAND_PORTAL_PREFERENCE_TTL_MS + 1)).toBeNull();
		// Expired or not, it is gone: no leak into a later share.
		expect(slot.consume(1_000)).toBeNull();
	});
});

describe('Wayland portal resolution', () => {
	it('returns the portal-chosen source', async () => {
		const notify = vi.fn();
		const result = await resolveWaylandPortalDisplayMedia({
			requestId: 'r1',
			preference: 'window',
			getSources: async () => [{id: 'window:1'}],
			notifyUnavailable: notify,
		});
		expect(result).toEqual({video: {id: 'window:1'}});
		expect(notify).not.toHaveBeenCalled();
	});

	it('names empty and error outcomes instead of sharing nothing silently', async () => {
		const notify = vi.fn();
		await expect(
			resolveWaylandPortalDisplayMedia({
				requestId: 'r2',
				preference: null,
				getSources: async () => [],
				notifyUnavailable: notify,
			}),
		).resolves.toBeNull();
		await expect(
			resolveWaylandPortalDisplayMedia({
				requestId: 'r3',
				preference: null,
				getSources: async () => {
					throw new Error('portal backend missing');
				},
				notifyUnavailable: notify,
			}),
		).resolves.toBeNull();
		expect(notify.mock.calls).toEqual([
			['r2', 'empty'],
			['r3', 'error'],
		]);
	});

	it('discards a source that arrives after the deadline', async () => {
		const notify = vi.fn();
		let release: (sources: Array<{id: string}>) => void = () => undefined;
		const pending = new Promise<Array<{id: string}>>((resolve) => {
			release = resolve;
		});
		const result = await resolveWaylandPortalDisplayMedia({
			requestId: 'r4',
			preference: 'monitor',
			getSources: () => pending,
			notifyUnavailable: notify,
			timeoutMs: 10,
		});
		expect(result).toBeNull();
		expect(notify).toHaveBeenCalledWith('r4', 'timeout');
		// Late portal success must not resurrect the share.
		release([{id: 'screen:1'}]);
		await pending;
		expect(notify).toHaveBeenCalledTimes(1);
	});
});
