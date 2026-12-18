// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/expressions/utils/AnimatedImageUtils', () => ({
	inspectImageFile: vi.fn(async () => ({format: 'unknown'})),
}));
vi.mock('@app/features/platform/state/PersistentStorage', () => ({
	default: {getItem: () => null, setItem: () => undefined},
}));
vi.mock('@app/features/platform/utils/ImageDecoderInterop', () => ({
	AVIF_ALPHA_PROBE_BASE64: 'AAAA',
}));

import {canCropFormat} from './MediaCapabilities';

describe('MediaCapabilities probe rejection', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('a rejected probe does not poison every later probe', async () => {
		let fail = true;
		class FakeImage {
			naturalWidth = 1;
			src = '';
			constructor() {
				if (fail) throw new Error('image constructor unavailable');
			}
			async decode(): Promise<void> {}
		}
		vi.stubGlobal('window', {});
		vi.stubGlobal('Image', FakeImage);
		vi.stubGlobal('navigator', {userAgent: 'test'});

		await expect(canCropFormat('image/webp')).rejects.toThrow('image constructor unavailable');
		fail = false;
		// The failed attempt settled: a later call must probe
		// again instead of returning the same rejected promise
		// for the life of the page.
		await expect(canCropFormat('image/webp')).resolves.toBe(true);
	});
});
