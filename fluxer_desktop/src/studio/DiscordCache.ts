// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Stale-while-revalidate cache with in-flight dedupe.
 *
 * Two correctness rules beyond plain SWR:
 * - Generation guard: invalidate() during an in-flight load must
 *   not let that load repopulate pre-mutation data afterwards
 *   (send/delete/pin history, member/channel changes). The stale
 *   promise still resolves for its original caller, but is never
 *   stored, and later gets do not dedupe onto it.
 * - Failure TTL: a loader result that represents a failure
 *   ({ok:false}) is cached only briefly, so a transient Discord
 *   error does not stick for the full success TTL.
 */
export interface SwrCacheOptions<T> {
	/** True when the loaded value represents a failure result. */
	isFailure?: (data: T) => boolean;
	/** How long a failure result may be served (default 3 s). */
	failureTtlMs?: number;
}

/** Default entry cap: guild/channel/message keys are unbounded in
 * principle (every channel ever opened), so the cache is LRU-capped
 * instead of growing for the whole session. */
export const SWR_CACHE_DEFAULT_MAX_ENTRIES = 256;

/** Normalize a caller-supplied limit/TTL: non-finite or negative
 * values fall back instead of poisoning keys or freshness checks. */
export function normalizeCacheLimit(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
	return Math.max(min, Math.min(max, n));
}

export class SwrCache<T> {
	private entries = new Map<string, {at: number; ttlMs: number; data: T}>();
	private inflight = new Map<string, Promise<T>>();
	private generations = new Map<string, number>();

	constructor(
		private now: () => number = Date.now,
		private maxEntries: number = SWR_CACHE_DEFAULT_MAX_ENTRIES,
		/** Keys that must never be evicted (selected / joined-voice /
		 * unread locations). The cache may exceed the cap by the pin
		 * set only; pins are bounded by those locations. */
		private isPinned: (key: string) => boolean = () => false,
	) {
		this.maxEntries = normalizeCacheLimit(maxEntries, SWR_CACHE_DEFAULT_MAX_ENTRIES, 1, 100_000);
	}

	/** Entry count (diagnostics/tests). */
	get size(): number {
		return this.entries.size;
	}

	/** Generation bookkeeping size (diagnostics/tests): must not
	 * grow with every invalidated key. */
	get generationCount(): number {
		return this.generations.size;
	}

	private touch(key: string): void {
		const entry = this.entries.get(key);
		if (entry == null) return;
		this.entries.delete(key);
		this.entries.set(key, entry);
	}

	private evictOverflow(keepKey: string): void {
		while (this.entries.size > this.maxEntries) {
			let evicted = false;
			for (const key of this.entries.keys()) {
				if (key === keepKey || this.inflight.has(key) || this.isPinned(key)) continue;
				this.entries.delete(key);
				if (!this.inflight.has(key)) this.generations.delete(key);
				evicted = true;
				break;
			}
			if (!evicted) break;
		}
	}

	async get(
		key: string,
		ttlMs: number,
		loader: () => Promise<T>,
		options: SwrCacheOptions<T> = {},
	): Promise<T> {
		ttlMs = normalizeCacheLimit(ttlMs, 0, 0, 86_400_000);
		const hit = this.entries.get(key);
		if (hit) this.touch(key);
		if (hit && this.now() - hit.at < Math.min(ttlMs, hit.ttlMs)) {
			return hit.data;
		}
		if (hit) {
			void this.load(key, ttlMs, loader, options).catch(() => undefined);
			return hit.data;
		}
		return this.load(key, ttlMs, loader, options);
	}

	private load(
		key: string,
		ttlMs: number,
		loader: () => Promise<T>,
		options: SwrCacheOptions<T>,
	): Promise<T> {
		const existing = this.inflight.get(key);
		if (existing) {
			return existing;
		}
		const generation = this.generations.get(key) ?? 0;
		const promise = loader()
			.then((data) => {
				if ((this.generations.get(key) ?? 0) === generation) {
					const failed = options.isFailure?.(data) === true;
					const failureTtl = normalizeCacheLimit(options.failureTtlMs, 3000, 0, 86_400_000);
					this.entries.delete(key);
					this.entries.set(key, {
						at: this.now(),
						ttlMs: failed ? Math.min(ttlMs, failureTtl) : ttlMs,
						data,
					});
					this.evictOverflow(key);
				}
				return data;
			})
			.finally(() => {
				if (this.inflight.get(key) === promise) this.inflight.delete(key);
				// Generation rows only guard in-flight loads; once the
				// load settles and nothing is stored, drop the row so
				// invalidate() of ever-new keys cannot leak bookkeeping.
				if (!this.inflight.has(key)) this.generations.delete(key);
			});
		this.inflight.set(key, promise);
		return promise;
	}

	invalidate(prefix = ''): void {
		const keys = new Set([...this.entries.keys(), ...this.inflight.keys(), ...this.generations.keys()]);
		for (const key of keys) {
			if (!key.startsWith(prefix)) continue;
			this.entries.delete(key);
			// Only an in-flight load needs a generation bump to stop
			// it storing pre-mutation data; bumping for idle keys
			// leaked one row per key ever invalidated.
			if (this.inflight.delete(key)) {
				this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
			} else {
				this.generations.delete(key);
			}
		}
	}

	/**
	 * Soft invalidation for gateway-driven changes: keep the stale
	 * copy so the next get() still answers instantly (SWR) while a
	 * background refresh runs, instead of deleting it and making the
	 * next UI read block on REST. The generation bump still stops a
	 * pre-change in-flight load from storing its result. Use hard
	 * invalidate() for the user's own mutations, where the next read
	 * must already show the change.
	 */
	expire(prefix = ''): void {
		const keys = new Set([...this.entries.keys(), ...this.inflight.keys(), ...this.generations.keys()]);
		for (const key of keys) {
			if (!key.startsWith(prefix)) continue;
			const entry = this.entries.get(key);
			if (entry != null) entry.at = Number.NEGATIVE_INFINITY;
			if (this.inflight.delete(key)) {
				this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
			} else if (entry == null) {
				this.generations.delete(key);
			}
		}
	}

	peek(key: string): T | undefined {
		const entry = this.entries.get(key);
		if (entry != null) this.touch(key);
		return entry?.data;
	}
}
