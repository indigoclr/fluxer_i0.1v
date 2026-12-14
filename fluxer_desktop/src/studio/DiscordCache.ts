// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Stale-while-revalidate cache with in-flight dedupe + metrics.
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
export interface DiscordCacheStats {
	hits: number;
	staleHits: number;
	misses: number;
	deduped: number;
	loads: number;
	loadMs: number;
}

export interface SwrCacheOptions<T> {
	/** True when the loaded value represents a failure result. */
	isFailure?: (data: T) => boolean;
	/** How long a failure result may be served (default 3 s). */
	failureTtlMs?: number;
}

export class SwrCache<T> {
	private entries = new Map<string, {at: number; ttlMs: number; data: T}>();
	private inflight = new Map<string, Promise<T>>();
	private generations = new Map<string, number>();
	readonly stats: DiscordCacheStats = {hits: 0, staleHits: 0, misses: 0, deduped: 0, loads: 0, loadMs: 0};

	constructor(private now: () => number = Date.now) {}

	async get(
		key: string,
		ttlMs: number,
		loader: () => Promise<T>,
		options: SwrCacheOptions<T> = {},
	): Promise<T> {
		const hit = this.entries.get(key);
		if (hit && this.now() - hit.at < Math.min(ttlMs, hit.ttlMs)) {
			this.stats.hits++;
			return hit.data;
		}
		if (hit) {
			this.stats.staleHits++;
			void this.load(key, ttlMs, loader, options).catch(() => undefined);
			return hit.data;
		}
		this.stats.misses++;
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
			this.stats.deduped++;
			return existing;
		}
		const generation = this.generations.get(key) ?? 0;
		const started = this.now();
		this.stats.loads++;
		const promise = loader()
			.then((data) => {
				if ((this.generations.get(key) ?? 0) === generation) {
					const failed = options.isFailure?.(data) === true;
					this.entries.set(key, {
						at: this.now(),
						ttlMs: failed ? Math.min(ttlMs, options.failureTtlMs ?? 3000) : ttlMs,
						data,
					});
				}
				return data;
			})
			.finally(() => {
				this.stats.loadMs += this.now() - started;
				if (this.inflight.get(key) === promise) this.inflight.delete(key);
			});
		this.inflight.set(key, promise);
		return promise;
	}

	invalidate(prefix = ''): void {
		const keys = new Set([...this.entries.keys(), ...this.inflight.keys(), ...this.generations.keys()]);
		for (const key of keys) {
			if (!key.startsWith(prefix)) continue;
			this.entries.delete(key);
			this.inflight.delete(key);
			this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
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
			this.inflight.delete(key);
			this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
		}
	}

	peek(key: string): T | undefined {
		return this.entries.get(key)?.data;
	}
}
