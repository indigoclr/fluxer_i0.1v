// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {buildScreenRegionSelection, normalizeDragRect} from './RegionSelectGeometry';

describe('screenshot drag region geometry', () => {
	it('normalizes a reverse drag and clamps to the display', () => {
		expect(normalizeDragRect(900, 700, -50, 100, 1920, 1080)).toEqual({x: 0, y: 100, width: 900, height: 600});
		expect(normalizeDragRect(10, 10, 10, 10, 1920, 1080)).toBeNull();
	});

	it('applies DPI once and keeps normalized fractions', () => {
		const selection = buildScreenRegionSelection('42', {x: 100, y: 50, width: 640, height: 360}, 1280, 720, 1.5);
		expect(selection?.native).toEqual({x: 150, y: 75, width: 960, height: 540});
		expect(selection?.normalized).toEqual({x: 0.078125, y: 50 / 720, width: 0.5, height: 0.5});
	});

	it('rejects regions below the native minimum', () => {
		expect(buildScreenRegionSelection('1', {x: 0, y: 0, width: 10, height: 100}, 1920, 1080, 1)).toBeNull();
		expect(buildScreenRegionSelection('', {x: 0, y: 0, width: 100, height: 100}, 1920, 1080, 1)).toBeNull();
	});
});
