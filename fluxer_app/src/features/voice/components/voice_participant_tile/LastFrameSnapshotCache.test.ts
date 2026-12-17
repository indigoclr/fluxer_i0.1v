// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
import cache from './LastFrameSnapshotCache';

describe('LastFrameSnapshotCache', () => {
	afterEach(() => {
		cache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('retaining the same blob url again does not revoke the live snapshot', () => {
		const revoke = vi.fn();
		vi.stubGlobal('URL', {...URL, revokeObjectURL: revoke});
		cache.retainSnapshot('tile-a', 'blob:live');
		cache.retainSnapshot('tile-a', 'blob:live');
		expect(cache.getSnapshotUrl('tile-a')).toBe('blob:live');
		expect(revoke).not.toHaveBeenCalledWith('blob:live');
	});

	it('replacing a snapshot revokes only the replaced url', () => {
		const revoke = vi.fn();
		vi.stubGlobal('URL', {...URL, revokeObjectURL: revoke});
		cache.retainSnapshot('tile-a', 'blob:old');
		cache.retainSnapshot('tile-a', 'blob:new');
		expect(revoke).toHaveBeenCalledTimes(1);
		expect(revoke).toHaveBeenCalledWith('blob:old');
	});
});
