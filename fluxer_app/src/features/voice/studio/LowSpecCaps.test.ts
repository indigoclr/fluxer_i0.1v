// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {
	capBitrateBps,
	capCaptureDimensions,
	capVideoQualityCaps,
	parseLowSpecHooks,
	type LowSpecHooks,
} from './LowSpecCaps';

const minimum: LowSpecHooks = {
	tier: 'minimum',
	effectiveTier: 'minimum',
	softwareCapped: false,
	videoWidth: 854,
	videoHeight: 480,
	videoFps: 15,
	videoBitrateKbps: 1200,
	meterFps: 15,
	previewFps: 5,
	animationsEnabled: false,
	decorativeEffects: false,
	simulcastLayers: 1,
	thumbnailCacheCapMB: 16,
	pcmQueueCapFrames: 20,
	maxPluginsWarn: 4,
	heavyEffectsOff: true,
};

describe('LowSpecCaps', () => {
	it('tier caps entitlement caps (share + camera height/fps)', () => {
		const capped = capVideoQualityCaps(
			{screenShareMaxHeight: 2160, screenShareMaxFrameRate: 60, cameraMaxHeight: 1080},
			minimum,
		);
		expect(capped).toEqual({screenShareMaxHeight: 480, screenShareMaxFrameRate: 15, cameraMaxHeight: 480});
	});

	it('tier caps bitrate ceiling and camera capture box', () => {
		expect(capBitrateBps(20_000_000, minimum)).toBe(1_200_000);
		expect(capCaptureDimensions({width: 1920, height: 1080, frameRate: 30}, minimum)).toEqual({
			width: 854,
			height: 480,
			frameRate: 15,
		});
	});

	it('no hooks (web) leaves caps untouched', () => {
		const caps = {screenShareMaxHeight: 1080, screenShareMaxFrameRate: 30, cameraMaxHeight: 720};
		expect(capVideoQualityCaps(caps, null)).toBe(caps);
		expect(capBitrateBps(5_000_000, null)).toBe(5_000_000);
	});

	it('parses bridge hooks defensively', () => {
		expect(parseLowSpecHooks(null)).toBeNull();
		expect(parseLowSpecHooks({effectiveTier: 'low', videoHeight: 720})?.videoHeight).toBe(720);
		expect(parseLowSpecHooks({videoHeight: 720})).toBeNull();
	});
});

describe('LowSpecCaps bridge race', () => {
	it('a late getState snapshot never rewinds a pushed state', async () => {
		vi.resetModules();
		let push: ((state: unknown) => void) | null = null;
		let resolveSnapshot: ((state: unknown) => void) | null = null;
		vi.stubGlobal('window', {
			fluxerStudioPcm: {
				onState: (callback: (state: unknown) => void) => {
					push = callback;
					return () => undefined;
				},
				getState: () => new Promise((resolve) => (resolveSnapshot = resolve)),
			},
		});
		try {
			const fresh = await import('./LowSpecCaps');
			expect(fresh.getLowSpecHooks()).toBeNull();
			// Auto-degradation pushed while the snapshot is in flight.
			push?.({settings: {lowSpec: {effectiveTier: 'minimum', videoHeight: 480}}});
			expect(fresh.getLowSpecHooks()?.videoHeight).toBe(480);
			// The older snapshot lands late and must not rewind it.
			resolveSnapshot?.({settings: {lowSpec: {effectiveTier: 'high', videoHeight: 1080}}});
			await Promise.resolve();
			await Promise.resolve();
			expect(fresh.getLowSpecHooks()?.effectiveTier).toBe('minimum');
			expect(fresh.getLowSpecHooks()?.videoHeight).toBe(480);
		} finally {
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	});
});
