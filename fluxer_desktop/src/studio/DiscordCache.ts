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

/**
 * Freshness proof for one SWR answer. `fetchedAt` is the
 * WALL-CLOCK time the data actually landed from the loader
 * (null when unknown, e.g. after expire()) — a display/
 * ordering stamp only. The fresh/stale DECISION is aged on
 * a monotonic clock, so a wall-clock step backwards cannot
 * extend freshness and a step forwards cannot stale a copy
 * that is actually young. `fromCache`/`stale` say whether
 * the answer is a cache copy and whether it was already
 * past its freshness window. Callers that report "fetched"
 * to the user must use this instead of the answer time: a
 * stale SWR answer claimed as a new fetch is a false proof.
 */
export interface SwrFreshness<T> {
	data: T;
	fetchedAt: number | null;
	fromCache: boolean;
	stale: boolean;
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
	private entries = new Map<string, {at: number; monoAt: number; ttlMs: number; data: T}>();
	private inflight = new Map<string, Promise<SwrFreshness<T>>>();
	private generations = new Map<string, number>();
	// Loads still running per key, including ones invalidate()
	// detached from `inflight`. A generation row may only be
	// dropped when this reaches zero: dropping it while an older
	// detached load is still running resets the generation to the
	// default 0 that load started with, so its slow pre-mutation
	// result would pass the guard and overwrite the newer entry
	// stored in the meantime.
	private pendingLoads = new Map<string, number>();
	/** Background (stale-hit) refreshes that rejected: the stale
	 * copy answered, so without this counter the failure was
	 * silent and every later get retried invisibly. Foreground
	 * load rejections propagate to their caller and do not
	 * count here. */
	private backgroundRefreshFailures = 0;

	private readonly monoNow: () => number;

	constructor(
		private now: () => number = Date.now,
		private maxEntries: number = SWR_CACHE_DEFAULT_MAX_ENTRIES,
		/** Keys that must never be evicted (selected / joined-voice /
		 * unread locations). The cache may exceed the cap by the pin
		 * set only; pins are bounded by those locations. */
		private isPinned: (key: string) => boolean = () => false,
		/** Monotonic clock for freshness AGE (never for the
		 * fetchedAt stamp). Defaults to performance.now beside
		 * the default wall clock; an injected `now` (tests)
		 * doubles as the age clock unless one is given. */
		monoNow?: () => number,
	) {
		this.maxEntries = normalizeCacheLimit(maxEntries, SWR_CACHE_DEFAULT_MAX_ENTRIES, 1, 100_000);
		this.monoNow = monoNow ?? (now === Date.now ? () => performance.now() : now);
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

	/** Rejected stale-hit background refreshes (diagnostics). */
	get backgroundRefreshFailureCount(): number {
		return this.backgroundRefreshFailures;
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
				if (!this.inflight.has(key) && !this.pendingLoads.has(key)) this.generations.delete(key);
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
		return (await this.getWithFreshness(key, ttlMs, loader, options)).data;
	}

	/** get() plus the freshness proof of the answer (see
	 * SwrFreshness). A stale hit answers instantly with
	 * stale=true and its original fetchedAt while the background
	 * refresh runs; it is never dressed up as a new fetch. */
	async getWithFreshness(
		key: string,
		ttlMs: number,
		loader: () => Promise<T>,
		options: SwrCacheOptions<T> = {},
	): Promise<SwrFreshness<T>> {
		ttlMs = normalizeCacheLimit(ttlMs, 0, 0, 86_400_000);
		const hit = this.entries.get(key);
		if (hit) this.touch(key);
		// Age on the monotonic clock; a negative age (clock
		// fault / injected regression) proves nothing, so the
		// copy is stale rather than fresh-forever.
		const ageMs = hit == null ? Number.POSITIVE_INFINITY : this.monoNow() - hit.monoAt;
		if (hit && ageMs >= 0 && ageMs < Math.min(ttlMs, hit.ttlMs)) {
			return {data: hit.data, fetchedAt: hit.at, fromCache: true, stale: false};
		}
		if (hit) {
			void this.load(key, ttlMs, loader, options).catch(() => {
				this.backgroundRefreshFailures += 1;
			});
			return {
				data: hit.data,
				fetchedAt: Number.isFinite(hit.at) ? hit.at : null,
				fromCache: true,
				stale: true,
			};
		}
		return this.load(key, ttlMs, loader, options);
	}

	private load(
		key: string,
		ttlMs: number,
		loader: () => Promise<T>,
		options: SwrCacheOptions<T>,
	): Promise<SwrFreshness<T>> {
		const existing = this.inflight.get(key);
		if (existing) {
			return existing;
		}
		const generation = this.generations.get(key) ?? 0;
		this.pendingLoads.set(key, (this.pendingLoads.get(key) ?? 0) + 1);
		// A loader that throws synchronously (not an async fn)
		// must become a rejection: escaping here skipped the
		// finally below, leaking the pendingLoads row forever,
		// and made a stale hit throw instead of answering.
		const promise = (async () => loader())()
			.then((data): SwrFreshness<T> => {
				const landedAt = this.now();
				if ((this.generations.get(key) ?? 0) === generation) {
					const failed = options.isFailure?.(data) === true;
					const failureTtl = normalizeCacheLimit(options.failureTtlMs, 3000, 0, 86_400_000);
					this.entries.delete(key);
					this.entries.set(key, {
						at: landedAt,
						monoAt: this.monoNow(),
						ttlMs: failed ? Math.min(ttlMs, failureTtl) : ttlMs,
						data,
					});
					this.evictOverflow(key);
				}
				// Even when invalidate() detached this load and it
				// is not stored, the data itself just landed:
				// fetchedAt is the landing time, not a cache time.
				return {data, fetchedAt: landedAt, fromCache: false, stale: false};
			})
			.finally(() => {
				if (this.inflight.get(key) === promise) this.inflight.delete(key);
				// Enforce the cap again once this load is no longer
				// inflight-protected: many concurrent distinct-key
				// loads each stored while every other entry was
				// inflight, so insert-time eviction could evict
				// nothing and the overflow stayed retained until
				// some unrelated later insert. Settling is the
				// moment entries become evictable (pins aside).
				this.evictOverflow(key);
				const pending = (this.pendingLoads.get(key) ?? 1) - 1;
				if (pending > 0) {
					this.pendingLoads.set(key, pending);
				} else {
					this.pendingLoads.delete(key);
					// Generation rows only guard running loads; once
					// the last one settles, drop the row so
					// invalidate() of ever-new keys cannot leak
					// bookkeeping. Dropping it any earlier would
					// reset the generation under a still-running
					// detached load (see pendingLoads above).
					if (!this.inflight.has(key)) this.generations.delete(key);
				}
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
			} else if (!this.pendingLoads.has(key)) {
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
			if (entry != null) {
				entry.at = Number.NEGATIVE_INFINITY;
				entry.monoAt = Number.NEGATIVE_INFINITY;
			}
			if (this.inflight.delete(key)) {
				this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
			} else if (entry == null && !this.pendingLoads.has(key)) {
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

/** Exponential backoff delay: base, 2x, 4x, ... capped. A failure
 * count of 0 (no failure yet / just succeeded) means no delay. */
export function exponentialBackoffMs(
	consecutiveFailures: number,
	baseMs: number,
	maxMs: number,
): number {
	if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return 0;
	const base = normalizeCacheLimit(baseMs, 0, 0, 3_600_000);
	const max = Math.max(base, normalizeCacheLimit(maxMs, base, 0, 3_600_000));
	const exponent = Math.min(30, Math.floor(consecutiveFailures) - 1);
	return Math.min(max, base * 2 ** exponent);
}

/**
 * Discord 429 retry_after extraction, across the shapes the
 * stack actually produces: discord.js RateLimitError
 * (retryAfter / timeToReset in ms, global flag), DiscordAPIError
 * rawError.retry_after (seconds), REST response bodies, and
 * Retry-After / X-RateLimit-Reset-After headers (seconds or an
 * HTTP date). Returns null when the error carries no usable
 * rate-limit wait, so callers never invent one. The wait is
 * capped at one hour; anything longer is answered as an
 * explicit rate-limit error instead of being waited out.
 */
export interface DiscordRateLimitInfo {
	retryAfterMs: number;
	global: boolean;
}

function rateLimitMsFromSeconds(value: unknown): number | null {
	const seconds = typeof value === 'string' ? Number(value) : value;
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
	return Math.min(3_600_000, Math.ceil(seconds * 1000));
}
function rateLimitMsFromMs(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
	return Math.min(3_600_000, Math.ceil(value));
}

export function discordRateLimitInfo(error: unknown): DiscordRateLimitInfo | null {
	if (error == null || typeof error !== 'object') return null;
	const seen = new Set<object>();
	const queue: Array<Record<string, unknown>> = [error as Record<string, unknown>];
	let global = false;
	let looksRateLimited = false;
	let retryAfterMs: number | null = null;
	// Scan the whole (bounded) error graph before answering: the
	// wait and the global flag routinely live on different nodes
	// (discord.js RateLimitError carries retryAfter, the API body
	// under rawError carries global/retry_after, headers carry
	// x-ratelimit-global). Returning at the first wait found used
	// to drop a nested global:true, so a global 429 was honoured
	// only for the one channel/route that hit it.
	while (queue.length > 0) {
		const node = queue.shift()!;
		if (seen.has(node)) continue;
		seen.add(node);
		if (node.global === true) global = true;
		const status = node.status ?? node.statusCode ?? node.code;
		if (status === 429 || status === '429') looksRateLimited = true;
		if (typeof node.name === 'string' && /rate.?limit/i.test(node.name)) looksRateLimited = true;
		if (typeof node.message === 'string' && /rate limit|\b429\b/i.test(node.message)) {
			looksRateLimited = true;
		}
		if (retryAfterMs == null) {
			// Millisecond fields (discord.js RateLimitError).
			for (const field of ['retryAfterMs', 'timeToReset', 'retryAfter']) {
				const ms = rateLimitMsFromMs(node[field]);
				if (ms != null) { retryAfterMs = ms; break; }
			}
		}
		if (retryAfterMs == null) {
			// Second fields (Discord API body).
			for (const field of ['retry_after', 'retryAfterSeconds']) {
				const ms = rateLimitMsFromSeconds(node[field]);
				if (ms != null) { retryAfterMs = ms; break; }
			}
		}
		// Headers: Headers instance or a plain record.
		const headers = node.headers;
		if (headers != null && typeof headers === 'object') {
			const get =
				typeof (headers as {get?: unknown}).get === 'function'
					? (name: string) => (headers as {get: (n: string) => unknown}).get(name)
					: (name: string) =>
							(headers as Record<string, unknown>)[name] ??
							(headers as Record<string, unknown>)[name.toLowerCase()];
			const globalHeader = get('x-ratelimit-global');
			if (globalHeader === true || globalHeader === 'true') global = true;
			if (retryAfterMs == null) {
				for (const name of ['retry-after', 'x-ratelimit-reset-after']) {
					const raw = get(name);
					const ms = rateLimitMsFromSeconds(raw);
					if (ms != null) { retryAfterMs = ms; break; }
					if (typeof raw === 'string') {
						const at = Date.parse(raw);
						if (Number.isFinite(at)) {
							retryAfterMs = Math.min(3_600_000, Math.max(0, at - Date.now()));
							break;
						}
					}
				}
			}
		}
		for (const field of ['rawError', 'body', 'data', 'response', 'cause']) {
			const child = node[field];
			if (child != null && typeof child === 'object') queue.push(child as Record<string, unknown>);
		}
		if (seen.size > 16) break;
	}
	if (retryAfterMs != null) return {retryAfterMs, global};
	// A bare 429 with no wait value: still a rate limit, with a
	// conservative floor so the next start is not immediate.
	return looksRateLimited ? {retryAfterMs: 1_000, global} : null;
}

export interface SerializedLoadGateOptions<T> {
	/** Waiters stop waiting after this long and receive onTimeout().
	 * The underlying load keeps its slot (it may still be holding a
	 * real REST request); see abandonMs. */
	waiterTimeoutMs: number;
	/** Total deadline per waiter, from run() acceptance to answer,
	 * covering queueing behind a running load, the failure-backoff
	 * wait and the load itself. waiterTimeoutMs alone only bounds
	 * the running phase: a force waiter queued behind a hung load
	 * (slot held until abandonMs) plus backoff plus its own load
	 * could wait far past every individual bound with loading
	 * showing and no error. On expiry the waiter receives
	 * onTimeout() (explicit error + retry); a queued load whose
	 * waiters all expired is dropped without issuing REST, and a
	 * running load whose waiters all expired is marked timed out
	 * (slot still held until settle/abandon, late result
	 * discarded, so it can never overwrite a newer cache entry).
	 * 0 disables (tests only; production always sets it). */
	totalDeadlineMs: number;
	/** Hard abandonment deadline from load start: a load still
	 * running then is declared a zombie, its slot is freed for the
	 * queued trailing load, and its late result is discarded.
	 * discord.js exposes no AbortSignal for messages.fetch, so a
	 * zombie cannot be killed — it is counted and capped instead. */
	abandonMs: number;
	/** Global cap on abandoned-but-still-running loads. At the cap,
	 * new loads fail fast with onBusy() instead of issuing more
	 * REST on top of zombies that may never settle. */
	maxZombies: number;
	/** Failure backoff between actual load starts for one key:
	 * after a transient failure the next start waits
	 * exponentialBackoffMs(failures, backoffBaseMs, backoffMaxMs)
	 * from the failure. Waiters queue (loading stays visible);
	 * they are never answered with a stale success. */
	backoffBaseMs: number;
	backoffMaxMs: number;
	/** True when a settled result is a transient failure that
	 * should back off the next start. Deterministic local failures
	 * (not logged in, missing permission) return false so fixing
	 * the cause and retrying is never delayed. */
	isTransientFailure?: (data: T) => boolean;
	/** Discord 429 wait carried by a settled result. Unlike the
	 * generic failure backoff, this is a hard not-before: no
	 * load for the key starts before it expires, and an explicit
	 * fetch does not bypass it (it queues for the remaining
	 * wait, or is answered with onRateLimited when the wait is
	 * longer than maxRateLimitWaitMs). */
	retryAfterMs?: (data: T) => number | null | undefined;
	/** True when the settled result's 429 is a Discord GLOBAL
	 * rate limit: its retry_after is a not-before for EVERY key
	 * in this gate, not just the key that hit it. Without this a
	 * global 429 on one channel let the next channel issue REST
	 * inside the global wait (discord.js queues it underneath,
	 * so it surfaced as a hang/zombie instead of a named wait). */
	retryAfterGlobal?: (data: T) => boolean;
	/** Longest 429 wait an explicit fetch will queue through.
	 * Beyond it the waiter is answered at once with
	 * onRateLimited (explicit reason + remaining wait) instead
	 * of loading past its deadline or issuing early. Quiet
	 * waiters are additionally bounded by totalDeadlineMs. */
	maxRateLimitWaitMs?: number;
	onTimeout: () => T;
	onBusy: () => T;
	onAbandoned: () => T;
	onRateLimited?: (retryAfterMs: number) => T;
	now?: () => number;
}

interface GateWaiter<T> {
	resolve: (data: T) => void;
	reject: (error: unknown) => void;
	/** Total-deadline timer (see totalDeadlineMs); cleared the
	 * moment the waiter is answered by any path. */
	deadlineTimer: ReturnType<typeof setTimeout> | null;
	/** Wall-clock total deadline (0 = none). The timer alone is
	 * not the deadline: a blocked main-process event loop can
	 * delay it past expiry, so run()/pump() sweep expired
	 * waiters synchronously instead of letting a new explicit
	 * fetch queue behind a waiter that should already have
	 * ended in its explicit timeout/rate-limit answer. */
	deadlineAtMs: number;
	answered: boolean;
}

interface GateRunning<T> {
	waiters: Array<GateWaiter<T>>;
	/** Waiters already answered with onTimeout(); the load itself
	 * still owns the slot until it settles or is abandoned. */
	timedOut: boolean;
	/** Slot freed by abandonment; late settle is discarded. */
	zombie: boolean;
	/** Gate epoch at start. abandonAll() (new session) bumps the
	 * epoch so a zombie settling afterwards cannot record its
	 * failure/429 wait into the new session. A zombie from a
	 * mere timeout/abandonment in the same epoch still records
	 * a 429 wait it carried, so the next start honours it. */
	epoch: number;
	discardFailure: boolean;
	waiterTimer: ReturnType<typeof setTimeout> | null;
	abandonTimer: ReturnType<typeof setTimeout> | null;
}

interface GateState<T> {
	running: GateRunning<T> | null;
	trailing: {waiters: Array<GateWaiter<T>>; loader: () => Promise<T>; explicit: boolean} | null;
	/** Pending backoff-delayed start (no load running yet). */
	startTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Per-key serialized load gate with abandonment — the main-process
 * counterpart of the renderer's history single flight.
 *
 * Why this exists: SWR invalidation detaches an in-flight loader
 * so the next get() starts a fresh one in parallel. For Discord
 * history that meant every gateway message / force poll / explicit
 * fetch issued another REST request while the previous (possibly
 * rate-limit-queued) one was still running, and the 15 s waiter
 * timeout freed callers without stopping the underlying fetch, so
 * a 10 s poll stacked a new zombie REST every cycle. Disconnect
 * likewise left REST running against a destroyed client.
 *
 * Rules:
 * - At most one actual load per key runs at a time. A plain
 *   request joins the running load; a force request queues exactly
 *   one trailing load (further forces coalesce into it, newest
 *   loader wins, snapshot taken when it starts).
 * - Waiters time out with an explicit failure value, but the slot
 *   is held until the load settles or the abandon deadline frees
 *   it as a counted zombie. Zombies are globally capped; at the
 *   cap new loads fail fast instead of piling REST onto hangs.
 * - Every waiter also has a total deadline from run() (queueing +
 *   backoff + running), so no caller can sit in loading past it
 *   however the phases stack: expiry answers onTimeout(), drops a
 *   queued load nobody waits for anymore, and frees the key for a
 *   fresh retry once the running slot settles/is abandoned.
 * - Transient failures back off the next actual start for the key
 *   (exponential, capped); success resets. Quiet queued waiters
 *   simply wait. An explicit fetch (history button / retry) is
 *   distinguished from a quiet force: it bypasses the generic
 *   backoff (waking a pending backoff start at once) and its
 *   total deadline covers queueing behind a hung load until
 *   abandonment plus its own waiter window, so backoff /
 *   queueing / the total deadline can never drop it unissued —
 *   it either issues and is answered, or ends in the explicit
 *   busy/timeout/abandoned value. A Discord 429 retry_after is
 *   the one wait explicit does not bypass: it queues for the
 *   remaining wait (deadline covers the longest queued wait)
 *   or, beyond that bound, is answered at once with the
 *   explicit rate-limit value naming the remaining wait —
 *   never issued early, never silently dropped, never retried
 *   in a loop. Coalescing into a quiet trailing load keeps the
 *   explicit flag, so a poll can neither steal nor downgrade it.
 * - abandon()/abandonAll() (disconnect / disable / token replace)
 *   answer every waiter with an explicit failure, drop queued
 *   trailing loads without issuing them, and zombie-count the
 *   running load so its late result is discarded and bounded.
 * - State is deleted when a key goes idle; failure bookkeeping is
 *   bounded and cleared on success / abandonAll.
 */
/** Retained per-key failure rows (backoff count + 429
 * not-before). Bounded: see recordFailure for how an active
 * 429 row is evicted without losing its wait. */
export const SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP = 256;

export class SerializedLoadGate<T> {
	private states = new Map<string, GateState<T>>();
	private failures = new Map<string, {count: number; at: number; notBefore: number}>();
	/** Failure rows evicted by the retained-row cap (cumulative). */
	private failureRowsEvicted = 0;
	/** Evicted rows whose active 429 wait was collapsed into the
	 * gate-wide not-before instead of being dropped (cumulative).
	 * Distinct from Discord GLOBAL 429 events: the wait was
	 * per-route, the collapse is our bounded-memory conservatism. */
	private rateLimitRowsCollapsed = 0;
	private zombies = 0;
	private epoch = 0;
	/** Global-429 not-before shared by every key (see
	 * retryAfterGlobal) + how many global waits were recorded. */
	private globalNotBefore = 0;
	private globalRateLimitEvents = 0;
	private readonly now: () => number;

	constructor(private options: SerializedLoadGateOptions<T>) {
		// Durations only (deadlines, backoff, 429 not-before):
		// monotonic, never wall clock. Date.now granularity and
		// clock adjustments on Windows let a 120 ms retry_after
		// measure 92 ms elapsed (arm64 CI) and could equally jump
		// forward and issue inside the wait.
		this.now = options.now ?? (() => performance.now());
	}

	/** Abandoned loads still running underneath (diagnostics/tests). */
	get zombieCount(): number {
		return this.zombies;
	}

	/** Global 429 waits recorded (diagnostics/tests). */
	get globalRateLimitCount(): number {
		return this.globalRateLimitEvents;
	}

	/** Retained per-key failure rows (diagnostics/tests). */
	get failureRowCount(): number {
		return this.failures.size;
	}

	/** Failure rows evicted by the cap (diagnostics/tests). */
	get failureRowEvictions(): number {
		return this.failureRowsEvicted;
	}

	/** Active 429 rows collapsed gate-wide on eviction. */
	get rateLimitRowCollapses(): number {
		return this.rateLimitRowsCollapsed;
	}

	/** Remaining global-429 wait in ms (0 = none). */
	globalRateLimitRemainingMs(): number {
		return Math.max(0, this.globalNotBefore - this.now());
	}

	/** Record a global 429 learned outside this gate (DM send /
	 * member hops): the wait binds history loads too. Counted
	 * once per episode; re-recording the same wait (probe +
	 * terminal, loader result + caller note) does not inflate. */
	noteGlobalRateLimit(retryAfterMs: number): void {
		if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
		this.recordGlobalNotBefore(retryAfterMs);
	}

	private recordGlobalNotBefore(retryAfterMs: number): void {
		const now = this.now();
		const notBefore = now + Math.min(3_600_000, Math.ceil(retryAfterMs));
		if (this.globalNotBefore <= now || notBefore > this.globalNotBefore + 1_000) {
			this.globalRateLimitEvents += 1;
		}
		this.globalNotBefore = Math.max(this.globalNotBefore, notBefore);
	}

	private rateNotBefore(key: string): number {
		return Math.max(this.failures.get(key)?.notBefore ?? 0, this.globalNotBefore);
	}

	isPending(key: string): boolean {
		return this.states.has(key);
	}

	run(key: string, force: boolean, loader: () => Promise<T>, explicit = false): Promise<T> {
		// Wall-clock deadline sweep first: expired waiters end in
		// their explicit answer now, and a queued load nobody
		// waits for is dropped before this request can coalesce
		// into it and inherit its corpse.
		const existingState = this.states.get(key);
		if (existingState != null) this.sweepExpiredWaiters(key, existingState);
		const state = this.states.get(key);
		if (state == null) {
			const next: GateState<T> = {running: null, trailing: null, startTimer: null};
			this.states.set(key, next);
			return new Promise<T>((resolve, reject) => {
				next.trailing = {
					waiters: [this.makeWaiter(key, next, resolve, reject, explicit)],
					loader,
					explicit,
				};
				this.pump(key, next);
			});
		}
		// An explicit fetch never joins a load that started before
		// the click; it queues/coalesces the trailing load whose
		// snapshot is after the click.
		if (!force && !explicit && state.running != null && !state.running.timedOut) {
			const running = state.running;
			return new Promise<T>((resolve, reject) => {
				running.waiters.push(this.makeWaiter(key, state, resolve, reject));
			});
		}
		// Force (or a plain request behind a timed-out load, whose
		// waiters were already answered): queue/coalesce the one
		// trailing load. Its snapshot is taken when it starts, so
		// it is after every coalesced caller.
		if (state.trailing == null) state.trailing = {waiters: [], loader, explicit: false};
		state.trailing.loader = loader;
		if (explicit) state.trailing.explicit = true;
		const trailing = state.trailing;
		const promise = new Promise<T>((resolve, reject) => {
			trailing.waiters.push(this.makeWaiter(key, state, resolve, reject, explicit));
		});
		if (explicit && state.startTimer != null) {
			// Waiting out the failure backoff: the explicit fetch
			// bypasses the generic backoff, so re-pump now instead
			// of letting it (up to 30 s) outlive its deadline. A
			// 429 not-before is not bypassed: pump() re-arms the
			// timer for the remaining retry_after wait only.
			clearTimeout(state.startTimer);
			state.startTimer = null;
			this.pump(key, state);
		}
		return promise;
	}

	private makeWaiter(
		key: string,
		state: GateState<T>,
		resolve: (data: T) => void,
		reject: (error: unknown) => void,
		explicit = false,
	): GateWaiter<T> {
		const waiter: GateWaiter<T> = {resolve, reject, deadlineTimer: null, deadlineAtMs: 0, answered: false};
		let totalDeadlineMs = normalizeCacheLimit(this.options.totalDeadlineMs, 0, 0, 3_600_000);
		if (explicit) {
			// Cover the worst legitimate queue: a hung running load
			// holds the slot until abandonment, then this fetch gets
			// its full waiter window. The plain total deadline is
			// shorter than that sum and used to drop an explicit
			// fetch unissued behind a hang (retrying could repeat
			// it). Generic backoff adds nothing (explicit bypasses
			// it), but a 429 retry_after wait does: cover the
			// longest wait pump() will queue through, plus the
			// fetch's own waiter window.
			const guaranteedMs =
				Math.max(
					normalizeCacheLimit(this.options.abandonMs, 0, 0, 3_600_000),
					normalizeCacheLimit(this.options.maxRateLimitWaitMs, 0, 0, 3_600_000),
				) + normalizeCacheLimit(this.options.waiterTimeoutMs, 0, 0, 3_600_000);
			totalDeadlineMs = Math.max(totalDeadlineMs, guaranteedMs);
		}
		if (totalDeadlineMs > 0) {
			waiter.deadlineAtMs = this.now() + totalDeadlineMs;
			waiter.deadlineTimer = setTimeout(() => this.expireWaiter(key, state, waiter), totalDeadlineMs);
			waiter.deadlineTimer.unref?.();
		}
		return waiter;
	}

	/** Expire every waiter of one key whose wall-clock deadline
	 * has passed (timer delayed or not). Bounded by the waiter
	 * lists; each expiry removes its waiter. */
	private sweepExpiredWaiters(key: string, state: GateState<T>): void {
		const now = this.now();
		const waiters = [
			...(state.running?.waiters ?? []),
			...(state.trailing?.waiters ?? []),
		];
		for (const waiter of waiters) {
			if (!waiter.answered && waiter.deadlineAtMs > 0 && now >= waiter.deadlineAtMs) {
				this.expireWaiter(key, state, waiter);
			}
		}
	}

	/** Answer one waiter exactly once, clearing its total deadline. */
	private answerWaiter(waiter: GateWaiter<T>, data: T | null, error: unknown): void {
		if (waiter.answered) return;
		waiter.answered = true;
		if (waiter.deadlineTimer != null) clearTimeout(waiter.deadlineTimer);
		waiter.deadlineTimer = null;
		if (error != null) waiter.reject(error);
		else waiter.resolve(data as T);
	}

	private answerWaiters(waiters: Array<GateWaiter<T>>, data: T | null, error: unknown = null): void {
		for (const waiter of waiters) this.answerWaiter(waiter, data, error);
	}

	/**
	 * Total deadline reached: the waiter gets the explicit timeout
	 * value instead of waiting out queue + backoff + load. A queued
	 * load left with no waiters is dropped unissued (nobody is
	 * waiting for its snapshot; a retry re-queues fresh), and a
	 * running load left with no waiters is marked timed out exactly
	 * like the waiter timeout — slot held, failure recorded once,
	 * late result discarded in settle().
	 */
	private expireWaiter(key: string, state: GateState<T>, waiter: GateWaiter<T>): void {
		if (waiter.answered) return;
		// Combined queue (hung load abandonment + a 429 not-before
		// extending past it) can outlive even the explicit
		// deadline. That ending must name the remaining
		// retry_after wait, not a bare timeout: the fetch was
		// not issued inside retry_after, and the retry guidance
		// is "wait this long", which a timeout text cannot say.
		const rateWaitMs = this.rateNotBefore(key) - this.now();
		if (rateWaitMs > 0 && this.options.onRateLimited != null) {
			this.answerWaiter(waiter, this.options.onRateLimited(rateWaitMs), null);
		} else {
			this.answerWaiter(waiter, this.options.onTimeout(), null);
		}
		if (state.trailing != null) {
			const index = state.trailing.waiters.indexOf(waiter);
			if (index >= 0) {
				state.trailing.waiters.splice(index, 1);
				if (state.trailing.waiters.length === 0) state.trailing = null;
			}
		}
		const running = state.running;
		if (running != null) {
			const index = running.waiters.indexOf(waiter);
			if (index >= 0) {
				running.waiters.splice(index, 1);
				if (running.waiters.length === 0 && !running.timedOut && !running.zombie) {
					running.timedOut = true;
					this.recordFailure(key);
				}
			}
		}
		if (state.running == null && state.trailing == null) {
			if (state.startTimer != null) clearTimeout(state.startTimer);
			state.startTimer = null;
			if (this.states.get(key) === state) this.states.delete(key);
		}
	}

	/** Drop one key: queued loads never issue, waiters get the
	 * explicit abandoned value, the running load becomes a
	 * counted zombie whose late result is discarded. */
	abandon(key: string): boolean {
		const state = this.states.get(key);
		if (state == null) return false;
		this.states.delete(key);
		this.dropState(state);
		return true;
	}

	abandonAll(): void {
		const states = [...this.states.values()];
		this.states.clear();
		// A new session must not inherit the old session's failure
		// backoff or 429 wait; zombies stay counted until they
		// actually settle, and the epoch bump stops a zombie
		// settling later from recording either into the new
		// session.
		this.epoch += 1;
		this.failures.clear();
		this.globalNotBefore = 0;
		for (const state of states) this.dropState(state);
	}

	private dropState(state: GateState<T>): void {
		if (state.startTimer != null) clearTimeout(state.startTimer);
		const abandoned = this.options.onAbandoned();
		if (state.trailing != null) {
			this.answerWaiters(state.trailing.waiters, abandoned);
			state.trailing = null;
		}
		const running = state.running;
		if (running != null) {
			if (running.waiterTimer != null) clearTimeout(running.waiterTimer);
			if (running.abandonTimer != null) clearTimeout(running.abandonTimer);
			if (!running.timedOut) {
				this.answerWaiters(running.waiters, abandoned);
			}
			running.waiters = [];
			running.discardFailure = true;
			if (!running.zombie) {
				running.zombie = true;
				this.zombies += 1;
			}
		}
	}

	/** Start the trailing load if the slot is free, honouring the
	 * failure backoff window, the 429 not-before and the zombie
	 * cap. A 429 wait longer than the waiter may queue through
	 * is answered at once with onRateLimited (reason + remaining
	 * wait) instead of issuing early or loading past deadline. */
	private pump(key: string, state: GateState<T>): void {
		if (this.states.get(key) !== state) return;
		// A start timer delayed past a waiter's deadline must not
		// issue its load late as if the deadline had not passed.
		this.sweepExpiredWaiters(key, state);
		if (state.running != null || state.trailing == null || state.startTimer != null) return;
		if (this.states.get(key) !== state) return;
		const failure = this.failures.get(key);
		const now = this.now();
		const backoffDelay =
			failure == null || state.trailing.explicit
				? 0
				: failure.at +
					exponentialBackoffMs(failure.count, this.options.backoffBaseMs, this.options.backoffMaxMs) -
					now;
		// retry_after is a hard not-before for every caller,
		// explicit included; only the generic backoff is bypassed.
		const rateDelay = this.rateNotBefore(key) - now;
		const delay = Math.max(backoffDelay, rateDelay);
		if (rateDelay > 0 && this.options.onRateLimited != null) {
			const maxWait = normalizeCacheLimit(this.options.maxRateLimitWaitMs, 60_000, 0, 3_600_000);
			const totalDeadline = normalizeCacheLimit(this.options.totalDeadlineMs, 0, 0, 3_600_000);
			const queueLimit = state.trailing.explicit
				? maxWait
				: totalDeadline > 0
					? Math.min(maxWait, totalDeadline)
					: maxWait;
			// Only the retry_after wait itself is bounded here; a
			// longer generic backoff (quiet only) queues normally
			// and is bounded by the waiter's total deadline, whose
			// expiry then names any remaining rate wait.
			if (rateDelay > queueLimit) {
				const trailing = state.trailing;
				state.trailing = null;
				this.answerWaiters(trailing.waiters, this.options.onRateLimited(rateDelay));
				if (state.running == null && state.trailing == null) this.states.delete(key);
				return;
			}
		}
		if (delay > 0) {
			state.startTimer = setTimeout(() => {
				state.startTimer = null;
				this.pump(key, state);
			}, delay);
			state.startTimer.unref?.();
			return;
		}
		const trailing = state.trailing;
		state.trailing = null;
		if (this.zombies >= Math.max(1, Math.floor(this.options.maxZombies) || 1)) {
			// Fail fast and explicit: issuing more REST on top of
			// capped zombies is how a hang becomes a storm. The
			// caller shows error + retry; poll backoff spaces it.
			const busy = this.options.onBusy();
			this.answerWaiters(trailing.waiters, busy);
			if (state.running == null && state.trailing == null) this.states.delete(key);
			return;
		}
		this.start(key, state, trailing);
	}

	private start(
		key: string,
		state: GateState<T>,
		trailing: {waiters: Array<GateWaiter<T>>; loader: () => Promise<T>; explicit: boolean},
	): void {
		const running: GateRunning<T> = {
			waiters: trailing.waiters,
			timedOut: false,
			zombie: false,
			epoch: this.epoch,
			discardFailure: false,
			waiterTimer: null,
			abandonTimer: null,
		};
		state.running = running;
		const waiterTimeoutMs = normalizeCacheLimit(this.options.waiterTimeoutMs, 0, 0, 3_600_000);
		if (waiterTimeoutMs > 0) {
			running.waiterTimer = setTimeout(() => {
				if (running.zombie || state.running !== running) return;
				running.timedOut = true;
				this.recordFailure(key);
				const timeout = this.options.onTimeout();
				this.answerWaiters(running.waiters, timeout);
				running.waiters = [];
			}, waiterTimeoutMs);
			running.waiterTimer.unref?.();
		}
		const abandonMs = normalizeCacheLimit(this.options.abandonMs, 0, 0, 3_600_000);
		if (abandonMs > 0) {
			running.abandonTimer = setTimeout(() => {
				if (running.zombie || state.running !== running) return;
				// Free the slot so a hung load cannot wedge the key
				// forever; the zombie stays counted/capped and its
				// late result is discarded in settle().
				running.zombie = true;
				this.zombies += 1;
				if (running.waiterTimer != null) clearTimeout(running.waiterTimer);
				if (!running.timedOut) {
					running.timedOut = true;
					this.recordFailure(key);
					const timeout = this.options.onTimeout();
					this.answerWaiters(running.waiters, timeout);
					running.waiters = [];
				}
				state.running = null;
				this.pump(key, state);
				if (state.running == null && state.trailing == null && state.startTimer == null) {
					this.states.delete(key);
				}
			}, abandonMs);
			running.abandonTimer.unref?.();
		}
		let promise: Promise<T>;
		try {
			promise = trailing.loader();
		} catch (error) {
			promise = Promise.reject(error);
		}
		promise.then(
			(data) => this.settle(key, state, running, data, null),
			(error: unknown) => this.settle(key, state, running, null, error),
		);
	}

	private settle(
		key: string,
		state: GateState<T>,
		running: GateRunning<T>,
		data: T | null,
		error: unknown,
	): void {
		if (running.zombie) {
			// Abandoned earlier: discard the late result. The one
			// exception is a 429 wait it carried in the same
			// session epoch: recording the not-before stops the
			// next start from issuing inside retry_after just
			// because this load timed out before the 429 landed.
			this.zombies = Math.max(0, this.zombies - 1);
			if (!running.discardFailure && running.epoch === this.epoch && data != null) {
				const retryAfterMs = this.options.retryAfterMs?.(data);
				if (retryAfterMs != null && retryAfterMs > 0) {
					this.recordFailure(key, retryAfterMs, false, this.options.retryAfterGlobal?.(data) === true);
				}
			}
			return;
		}
		if (running.waiterTimer != null) clearTimeout(running.waiterTimer);
		if (running.abandonTimer != null) clearTimeout(running.abandonTimer);
		if (state.running === running) state.running = null;
		if (error != null) {
			// Symmetric with the data path: a waiter/total
			// timeout already recorded this failure once.
			this.recordFailure(key, undefined, !running.timedOut);
			if (!running.timedOut) {
				this.answerWaiters(running.waiters, null, error);
			}
		} else if (data != null) {
			const retryAfterMs = this.options.retryAfterMs?.(data);
			if (this.options.isTransientFailure?.(data) === true || (retryAfterMs != null && retryAfterMs > 0)) {
				// A waiter timeout already recorded this failure;
				// do not double-count it, but still learn the 429
				// not-before the timeout could not know.
				this.recordFailure(key, retryAfterMs, !running.timedOut, this.options.retryAfterGlobal?.(data) === true);
			} else if (!running.timedOut) {
				this.failures.delete(key);
			}
			if (!running.timedOut) {
				this.answerWaiters(running.waiters, data);
			}
		}
		running.waiters = [];
		this.pump(key, state);
		if (state.running == null && state.trailing == null && state.startTimer == null) {
			if (this.states.get(key) === state) this.states.delete(key);
		}
	}

	private recordFailure(
		key: string,
		retryAfterMs?: number | null,
		countFailure = true,
		global = false,
	): void {
		const previous = this.failures.get(key);
		const now = this.now();
		if (global && retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
			this.recordGlobalNotBefore(retryAfterMs);
		}
		const notBefore =
			retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > 0
				? Math.max(previous?.notBefore ?? 0, now + Math.min(3_600_000, Math.ceil(retryAfterMs)))
				: (previous?.notBefore ?? 0);
		this.failures.delete(key);
		this.failures.set(key, {
			count: (previous?.count ?? 0) + (countFailure ? 1 : 0),
			at: countFailure ? now : (previous?.at ?? now),
			notBefore,
		});
		// Bounded bookkeeping: failure rows for channels ever
		// opened must not accumulate for the whole session.
		// Eviction must never silently drop an ACTIVE 429
		// not-before: the blind oldest-first eviction lost the
		// wait once >256 distinct channels had failed, and the
		// next explicit fetch for the evicted channel issued
		// inside retry_after. Prefer rows whose wait already
		// expired (LRU first); only when every retained row is
		// still inside its 429 wait, evict the earliest-expiring
		// one and collapse its wait into the gate-wide
		// not-before — over-blocking other keys until it expires
		// is the bounded-memory price of never issuing early,
		// and it is counted, not silent. (Keeping every active
		// row instead would grow without bound in a session
		// that 429s on ever-new channels.)
		while (this.failures.size > SERIALIZED_LOAD_GATE_FAILURE_ROW_CAP) {
			const evictNow = this.now();
			let victim: string | null = null;
			let victimNotBefore = Number.POSITIVE_INFINITY;
			for (const [candidate, row] of this.failures) {
				if (row.notBefore <= evictNow) {
					victim = candidate;
					victimNotBefore = row.notBefore;
					break;
				}
				if (row.notBefore < victimNotBefore) {
					victim = candidate;
					victimNotBefore = row.notBefore;
				}
			}
			if (victim == null) break;
			this.failures.delete(victim);
			this.failureRowsEvicted += 1;
			if (victimNotBefore > evictNow) {
				this.globalNotBefore = Math.max(this.globalNotBefore, victimNotBefore);
				this.rateLimitRowsCollapsed += 1;
			}
		}
	}
}
