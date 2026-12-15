// SPDX-License-Identifier: AGPL-3.0-or-later

import {clearReFetchableHttpCache} from '@electron/main/HttpCacheClear';
import {describe, expect, it, vi} from 'vitest';

describe('clearReFetchableHttpCache', () => {
	it('clears only the HTTP cache and reports the size before', async () => {
		const partition = {
			clearCache: vi.fn(async () => {}),
			getCacheSize: vi.fn(async () => 12345),
			clearStorageData: vi.fn(async () => {}),
		};
		await expect(clearReFetchableHttpCache(partition)).resolves.toEqual({cacheSizeBytesBefore: 12345});
		expect(partition.clearCache).toHaveBeenCalledTimes(1);
		expect(partition.clearStorageData).not.toHaveBeenCalled();
	});

	it('still clears when the size probe fails', async () => {
		const partition = {
			clearCache: vi.fn(async () => {}),
			getCacheSize: vi.fn(async () => {
				throw new Error('unavailable');
			}),
		};
		await expect(clearReFetchableHttpCache(partition)).resolves.toEqual({cacheSizeBytesBefore: null});
		expect(partition.clearCache).toHaveBeenCalledTimes(1);
	});

	it('propagates a clear failure instead of reporting success', async () => {
		const partition = {
			clearCache: vi.fn(async () => {
				throw new Error('locked');
			}),
			getCacheSize: vi.fn(async () => 1),
		};
		await expect(clearReFetchableHttpCache(partition)).rejects.toThrow('locked');
	});
});
