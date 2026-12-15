// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Standalone clear for the Chromium HTTP cache (images, emoji and
 * other re-fetchable responses). This deliberately touches nothing
 * else: no storage data, cookies, local storage or sessions, so the
 * user stays signed in and settings survive. There is no app-owned
 * disk cache and no agreed size cap yet; Chromium manages eviction
 * until a cap value is decided in the requirements.
 */
export interface HttpCachePartition {
	clearCache(): Promise<void>;
	getCacheSize(): Promise<number>;
}

export interface HttpCacheClearResult {
	/** Cache size before clearing, or null when it could not be read. */
	cacheSizeBytesBefore: number | null;
}

export async function clearReFetchableHttpCache(partition: HttpCachePartition): Promise<HttpCacheClearResult> {
	let cacheSizeBytesBefore: number | null = null;
	try {
		const size = await partition.getCacheSize();
		cacheSizeBytesBefore = Number.isFinite(size) && size >= 0 ? size : null;
	} catch {
		// Size is reporting only; a failed probe must not block clearing.
		cacheSizeBytesBefore = null;
	}
	await partition.clearCache();
	return {cacheSizeBytesBefore};
}
