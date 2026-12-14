// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {clampRegionToFrame} from './RegionCrop';

describe('drag-framed region crop', () => {
	it('maps normalized fractions onto native and downscaled frames alike', () => {
		const region = {
			enabled: true,
			x: 150,
			y: 75,
			width: 960,
			height: 540,
			normalized: {x: 0.078125, y: 75 / 1080, width: 0.5, height: 0.5},
		};
		expect(clampRegionToFrame(region, 1920, 1080)).toEqual({x: 150, y: 75, width: 960, height: 540});
		expect(clampRegionToFrame(region, 960, 540)).toEqual({x: 75, y: 37, width: 480, height: 270});
	});

	it('legacy numeric regions stay in frame pixels and fail closed outside', () => {
		const legacy = {enabled: true, x: 10, y: 20, width: 640, height: 360};
		expect(clampRegionToFrame(legacy, 1920, 1080)).toEqual({x: 10, y: 20, width: 640, height: 360});
		expect(clampRegionToFrame({...legacy, x: 5000}, 1920, 1080)).toBeNull();
	});
});
