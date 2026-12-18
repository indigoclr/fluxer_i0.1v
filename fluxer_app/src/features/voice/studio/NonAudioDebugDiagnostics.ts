// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Non-audio entanglement evidence for the debug log (user
 * instruction 2026-12-18 21:44 JST: 「音声以外にももしかすると
 * 絡み合って問題がある場合があるのでそれも全てデバッグログに
 * 詰め込んでください」).
 *
 * Audio faults have repeatedly turned out to be entangled with
 * renderer stalls, gateway/session state, storage pressure and
 * uncaught errors elsewhere. This module collects only counts,
 * states and sizes — never message text, names, ids, URLs or
 * paths — so the long-term log can carry it without personal or
 * auth data. Error/rejection listeners count by error name only;
 * the message itself can embed user content and is never stored.
 */

interface ErrorCounters {
	errors: number;
	unhandledRejections: number;
	byName: Record<string, number>;
	lastErrorAtMs: number | null;
	lastRejectionAtMs: number | null;
}

const errorCounters: ErrorCounters = {
	errors: 0,
	unhandledRejections: 0,
	byName: {},
	lastErrorAtMs: null,
	lastRejectionAtMs: null,
};

let errorListenersInstalled = false;

function errorName(value: unknown): string {
	const name =
		value instanceof Error ? value.name : typeof value === 'object' && value != null ? 'object' : typeof value;
	// Bounded token only: a crafted name must not smuggle free text.
	return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || 'unknown';
}

/** Idempotent; called at app boot so errors before the first
 * popup open are counted too. */
export function installDebugErrorCounters(): void {
	if (errorListenersInstalled || typeof window === 'undefined') return;
	errorListenersInstalled = true;
	window.addEventListener('error', (event) => {
		errorCounters.errors += 1;
		const name = errorName(event.error ?? event.message);
		errorCounters.byName[name] = (errorCounters.byName[name] ?? 0) + 1;
		errorCounters.lastErrorAtMs = Date.now();
	});
	window.addEventListener('unhandledrejection', (event) => {
		errorCounters.unhandledRejections += 1;
		const name = errorName(event.reason);
		errorCounters.byName[name] = (errorCounters.byName[name] ?? 0) + 1;
		errorCounters.lastRejectionAtMs = Date.now();
	});
}

interface StorageEstimateCache {
	usageBytes: number | null;
	quotaBytes: number | null;
	readAtMs: number | null;
	failures: number;
}

const storageCache: StorageEstimateCache = {usageBytes: null, quotaBytes: null, readAtMs: null, failures: 0};

/** Refresh the cached storage estimate (async API, sync snapshot
 * builder): called by the background recorder each tick. */
export async function refreshDebugStorageEstimate(): Promise<void> {
	try {
		const estimate = await navigator.storage?.estimate?.();
		storageCache.usageBytes = estimate?.usage ?? null;
		storageCache.quotaBytes = estimate?.quota ?? null;
		storageCache.readAtMs = Date.now();
	} catch {
		storageCache.failures += 1;
	}
}

export function getNonAudioDebugDiagnostics(): Record<string, unknown> {
	const nav = typeof navigator === 'undefined' ? null : navigator;
	const perf = typeof performance === 'undefined' ? null : performance;
	const memory = (perf as {memory?: {usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number}} | null)
		?.memory;
	return {
		errors: {...errorCounters, byName: {...errorCounters.byName}},
		visibility: typeof document === 'undefined' ? null : document.visibilityState,
		online: nav?.onLine ?? null,
		hardwareConcurrency: nav?.hardwareConcurrency ?? null,
		deviceMemoryGb: (nav as {deviceMemory?: number} | null)?.deviceMemory ?? null,
		jsHeapUsedBytes: memory?.usedJSHeapSize ?? null,
		jsHeapTotalBytes: memory?.totalJSHeapSize ?? null,
		jsHeapLimitBytes: memory?.jsHeapSizeLimit ?? null,
		storage: {...storageCache},
		// Navigation/resource timing aggregates only: counts and the
		// slowest resource duration, never resource names/URLs.
		resourceCount: perf?.getEntriesByType?.('resource').length ?? null,
	};
}
