// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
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
	sceneWidth: 854,
	sceneHeight: 480,
	sceneFps: 15,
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
		expect(parseLowSpecHooks({effectiveTier: 'low', sceneHeight: 720})?.sceneHeight).toBe(720);
		expect(parseLowSpecHooks({sceneHeight: 720})).toBeNull();
	});
});
