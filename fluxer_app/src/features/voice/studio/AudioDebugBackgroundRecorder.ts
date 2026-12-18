// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Background long-term debug recording (user instruction
 * 2026-12-18 21:42 JST: 「デバッグ欄を開いている間のみの記録では
 * それまでの捜査過程の原因等が切り分け不能では」).
 *
 * The popup-only 60 s append meant everything before the popup was
 * first opened — exactly the investigation window — left no trace.
 * This recorder runs from app start whether or not the popup is
 * open, appending the same full snapshot text the popup shows
 * (one shared builder, no subset drift) every 60 s.
 *
 * Capacity / load management:
 * - While the popup is open its own 60 s append covers the cadence,
 *   so the background tick skips (no double entries); the log
 *   header gap/trigger fields name which path wrote each entry.
 * - An unchanged snapshot (idle app: cumulative counters frozen)
 *   is appended at most once per 30 min heartbeat instead of every
 *   minute; the comparison key normalizes only volatile fields
 *   (snapshotChangeKey below: clock readings, ages, elapsed,
 *   heap/load measurements, self-sampling counters, diagnostic
 *   read attempts). Any real counter or state movement appends
 *   on the next 60 s tick, so change points keep 60 s resolution
 *   while idle overnight runs do not burn the size cap on bodies
 *   that differ only by the passage of time.
 * - Storage bounds live main-side (retention / total cap / prune);
 *   this module only decides when an entry is worth writing.
 * - One in-flight build/append at a time; a slow snapshot build
 *   skips ticks instead of stacking, and the skipped count rides
 *   the next entry's trigger line via the returned stats.
 */

export const BACKGROUND_RECORD_INTERVAL_MS = 60_000;
export const BACKGROUND_UNCHANGED_HEARTBEAT_MS = 30 * 60_000;

export interface BackgroundRecorderStats {
	readonly ticks: number;
	readonly appended: number;
	readonly skippedPopupOpen: number;
	readonly skippedUnchanged: number;
	readonly skippedInFlight: number;
	readonly buildFailures: number;
	readonly lastAppendAtMs: number | null;
}

export interface BackgroundRecorderDeps {
	/** Build the full snapshot text (same builder as the popup). */
	readonly buildSnapshot: () => Promise<string>;
	/** Append one entry to the long-term log. */
	readonly append: (text: string) => Promise<boolean>;
	readonly isPopupOpen: () => boolean;
	readonly nowMs?: () => number;
	readonly setTimer?: (fn: () => void, ms: number) => unknown;
	readonly clearTimer?: (handle: unknown) => void;
}

/**
 * Volatile fields: values that move every 60 s build even when
 * nothing happened, so keying on them verbatim made the
 * heartbeat thinning never engage on a real snapshot (06
 * re-audit 2026-12-18). Only these are normalized, and only
 * their numeric value — a field going numeric -> なし/不明 (or
 * appearing/disappearing) still changes the key, and every
 * event counter, state label, stamp (*AtMs/*MonoMs: a new
 * stamp is a new event) and threshold count stays verbatim,
 * so a real change can never be normalized away. No magnitude
 * thresholds anywhere: a field is volatile by what it
 * measures, not by how much it moved.
 *
 * Global, by key shape (the flattened `key=value` text is what
 * formatAudioDebug emits; nested owners lose their prefix, so
 * a rule must be safe for every owner using that key name):
 * - ages: `ageMs` and any `*AgeMs`/`*AgeSec` (now minus a
 *   stamp; the stamp itself stays), plus the Japanese
 *   `N秒前` age annotations.
 * - elapsed/clock readings: `*ElapsedMs`/`*ElapsedSec`,
 *   `*UptimeMs`/`*UptimeSec`, `nowMs`, `wallClockStepMs`,
 *   `currentOpenMs`/`totalOpenMs` (popup open duration),
 *   `contextClockAdvanceSec`/`monotonicAdvanceSec`.
 * - current measurements, not counters: heap
 *   (`jsHeapUsedBytes`/`jsHeapTotalBytes`/`heapUsedMb`/
 *   `heapTotalMb` and the sampled extrema
 *   `heapUsedMinMb`/`heapUsedMaxMb`), main memory/load
 *   (`memoryRssMb`/`memoryHeapUsedMb`/`memoryHeapTotalMb`/
 *   `memoryExternalMb`/`systemMemoryFreeMb`, `cpuPercent`/
 *   `systemCpuPercent`/`appTreeCpuPercent`/`mainCpuPercent`/
 *   `memoryPressure01`/`rssMB`), connection ping/jitter
 *   (`currentPingMs`/`averagePingMs`/`jitterMs`; packet-loss
 *   counters beside them stay), and recent/interval peaks
 *   (`*RecentPeakDb`/`*IntervalPeakDb`; cumulative peaks like
 *   `suppressedPeakDb` stay — a new maximum is an event).
 * - self-sampling counters that count the measuring itself:
 *   `heapSamples`/`heapUnavailableSamples` and the
 *   existing-context probe checks (one per 50 ms sample while
 *   no context exists), `lastDelayMs`/`avgDelayMs` of the
 *   main event-loop sampler (its over-threshold counts and
 *   max stay).
 *
 * Section-scoped, for generic key names that are volatile in
 * one section and evidence in another (the section title
 * prefixes its line, which is what scopes the rule):
 * - diagnostic read lines (`エンジン取得:`/`Discord取得:`):
 *   `試行N` — the background build itself is a read attempt,
 *   so it increments every tick by construction. Status and
 *   失敗/期限切れ/遅延破棄/ブリッジ不在確認 stay.
 * - デバッグ計測 section: `samples`/`frames` (50 ms sampler /
 *   rAF counts) and the event-loop/frame-interval
 *   distribution drift (`totalCount`/`retainedCount`/
 *   `evictedCount`/`avgMs`/`retainedAvgMs`/`retainedP50Ms`/
 *   `retainedP95Ms`/`retainedP99Ms`/`retainedMaxMs`/
 *   `recentMs`); `maxMs` and the over-threshold counts stay.
 * - エンジン snapshot line: `samples` (main event-loop
 *   sampler, same reasoning).
 * - 非音声 section: storage `usageBytes` and its refresh
 *   stamp `readAtMs` (refreshed every tick); quota and
 *   failure count stay.
 * - 接続詳細 section: `durationSeconds` (connection elapsed)
 *   and bitrate measurements (`*Kbps`, `*BitrateBps`); loss
 *   percentages derive from counters that stay.
 */
const VOLATILE_KEYS: ReadonlySet<string> = new Set([
	'ageMs',
	'nowMs',
	'wallClockStepMs',
	'currentOpenMs',
	'totalOpenMs',
	'contextClockAdvanceSec',
	'monotonicAdvanceSec',
	'jsHeapUsedBytes',
	'jsHeapTotalBytes',
	'heapUsedMb',
	'heapTotalMb',
	'heapUsedMinMb',
	'heapUsedMaxMb',
	'memoryRssMb',
	'memoryHeapUsedMb',
	'memoryHeapTotalMb',
	'memoryExternalMb',
	'systemMemoryFreeMb',
	'cpuPercent',
	'systemCpuPercent',
	'appTreeCpuPercent',
	'mainCpuPercent',
	'memoryPressure01',
	'rssMB',
	'currentPingMs',
	'averagePingMs',
	'jitterMs',
	'heapSamples',
	'heapUnavailableSamples',
	'existingContextChecks',
	'existingContextFoundChecks',
	'existingContextMissingChecks',
	'lastDelayMs',
	'avgDelayMs',
]);

const VOLATILE_KEY_SHAPE =
	/(?:Age(?:Ms|Sec|Seconds)|Elapsed(?:Ms|Sec|Seconds)|Uptime(?:Ms|Sec|Seconds)|RecentPeakDb|IntervalPeakDb)$/;

const SECTION_VOLATILE_KEYS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
	[
		'[デバッグ計測（完全性優先）]',
		new Set([
			'samples',
			'frames',
			'totalCount',
			'retainedCount',
			'evictedCount',
			'avgMs',
			'retainedAvgMs',
			'retainedP50Ms',
			'retainedP95Ms',
			'retainedP99Ms',
			'retainedMaxMs',
			'recentMs',
		]),
	],
	['エンジン: ', new Set(['samples'])],
	['[非音声（エラー・可視・ヒープ・ストレージ）]', new Set(['usageBytes', 'readAtMs'])],
];

const CONNECTION_SECTION_PREFIX = '[接続詳細（ping/bitrate/ロス/jitter）]';

/** `key=<number>` or `key=[<number>, ...]` at a token
 * boundary. `=` is a boundary because the formatter flattens
 * a nested object as `parent=firstKey=value rest=value`,
 * gluing the first child key to its parent. The array form
 * is numeric-only on purpose: an array of objects
 * (`recentEvents=[type=... ageMs=...]`) must not be swallowed
 * whole, or the volatile keys inside it would never be
 * reached. Non-numeric values (なし/不明/labels/booleans)
 * never match, so presence and state changes always move
 * the key. */
const KEY_VALUE =
	/(^|[\s[(,=])([A-Za-z][A-Za-z0-9_-]*)=(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\[(?:-?\d+(?:\.\d+)?(?:,\s*-?\d+(?:\.\d+)?)*)?\])/g;

function normalizeLine(line: string): string {
	let normalized = line.replace(/\d+秒前/g, 'N秒前');
	if (normalized.startsWith('エンジン取得:') || normalized.startsWith('Discord取得:')) {
		normalized = normalized.replace(/試行\d+/, '試行N');
	}
	const sectionKeys = SECTION_VOLATILE_KEYS.find(([prefix]) => normalized.startsWith(prefix))?.[1];
	const inConnectionSection = normalized.startsWith(CONNECTION_SECTION_PREFIX);
	return normalized.replace(KEY_VALUE, (match, boundary: string, key: string) => {
		const volatile =
			VOLATILE_KEYS.has(key) ||
			VOLATILE_KEY_SHAPE.test(key) ||
			(sectionKeys?.has(key) ?? false) ||
			(inConnectionSection &&
				(key === 'durationSeconds' || key.endsWith('Kbps') || key.endsWith('BitrateBps')));
		return volatile ? `${boundary}${key}=~` : match;
	});
}

/** Change detection key: the snapshot with only volatile
 * fields normalized (see above) and the 取得時刻 stamp line
 * dropped. Equal keys mean no counter or state moved. */
export function snapshotChangeKey(text: string): string {
	return text
		.split('\n')
		.filter((line) => !line.startsWith('取得時刻:'))
		.map(normalizeLine)
		.join('\n');
}

export interface BackgroundRecorder {
	readonly start: () => void;
	readonly stop: () => void;
	readonly tickNow: () => Promise<void>;
	readonly stats: () => BackgroundRecorderStats;
}

export function createBackgroundRecorder(deps: BackgroundRecorderDeps): BackgroundRecorder {
	const nowMs = deps.nowMs ?? (() => Date.now());
	const setTimer = deps.setTimer ?? ((fn, ms) => window.setInterval(fn, ms));
	const clearTimer = deps.clearTimer ?? ((handle) => window.clearInterval(handle as number));
	let timer: unknown = null;
	let inFlight = false;
	let lastKey: string | null = null;
	let lastAppendAtMs: number | null = null;
	const counters = {
		ticks: 0,
		appended: 0,
		skippedPopupOpen: 0,
		skippedUnchanged: 0,
		skippedInFlight: 0,
		buildFailures: 0,
	};

	const tickNow = async (): Promise<void> => {
		counters.ticks += 1;
		if (deps.isPopupOpen()) {
			// The popup's own 60 s append is the cadence while open;
			// recording here too would double every minute.
			counters.skippedPopupOpen += 1;
			return;
		}
		if (inFlight) {
			counters.skippedInFlight += 1;
			return;
		}
		inFlight = true;
		try {
			let text: string;
			try {
				text = await deps.buildSnapshot();
			} catch {
				counters.buildFailures += 1;
				return;
			}
			const key = snapshotChangeKey(text);
			const now = nowMs();
			if (
				key === lastKey &&
				lastAppendAtMs != null &&
				now - lastAppendAtMs < BACKGROUND_UNCHANGED_HEARTBEAT_MS
			) {
				counters.skippedUnchanged += 1;
				return;
			}
			const ok = await deps.append(text).catch(() => false);
			if (ok) {
				counters.appended += 1;
				lastKey = key;
				lastAppendAtMs = now;
			}
		} finally {
			inFlight = false;
		}
	};

	return {
		start: () => {
			if (timer != null) return;
			// Immediate first entry: the pre-popup window starts at
			// app start, not one minute after it.
			void tickNow();
			timer = setTimer(() => void tickNow(), BACKGROUND_RECORD_INTERVAL_MS);
		},
		stop: () => {
			if (timer == null) return;
			clearTimer(timer);
			timer = null;
		},
		tickNow,
		stats: () => ({...counters, lastAppendAtMs}),
	};
}
