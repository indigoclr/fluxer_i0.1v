// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import {
	appendDebugLogEntry,
	clearDebugLogs,
	createDebugLogSession,
	DEBUG_LOG_MAX_TOTAL_BYTES,
	DEBUG_LOG_RETENTION_DAYS,
	type DebugLogStats,
	debugLogStats,
	parseRendererDebugLogAppend,
} from '@electron/common/LongTermDebugLog';
import {isPrivilegedRendererDocumentSender} from '@electron/main/PrivilegedRendererDocuments';
import {app, type IpcMainInvokeEvent, ipcMain} from 'electron';

/** Long-term debug log (v1まで長期保存, 2026-12-18 18:17 JST).
 * Stored under the portable logs directory (app logs path is
 * redirected there in portable mode). Bounds and the entry header
 * format live in common/LongTermDebugLog.ts.
 *
 * IPC boundary (06再監査 2026-12-18, 中高「長期ログIPC境界」): these
 * channels write and delete files and run synchronous fs work in
 * main, so every handler applies the same gates before touching
 * disk, in this order:
 * 1. Sender: only a privileged top-level renderer document
 *    (isPrivilegedRendererDocumentSender, the existing作法 for
 *    privileged IPC) may append, clear or read stats. A subframe,
 *    a detached frame or an untrusted origin gets the inert answer
 *    (false / 0 / zeroed stats) and no file is read or written.
 *    Within that document the append text is still arbitrary, so
 *    the remaining gates bound what it can do: size, cause, rate,
 *    and the sanitizer in common (credential- and framing-shaped
 *    lines dropped).
 * 2. Input (append): parseRendererDebugLogAppend — string only,
 *    at most 256 KiB of UTF-8 rejected whole before truncation,
 *    trigger exactly one of open/periodic/copy/background
 *    (`session-end` stays main-only and is rejected, not
 *    downgraded).
 * 3. Rate: a token bucket per channel, so a renderer loop (bug or
 *    compromise) cannot flood main with synchronous writes, prune
 *    the retained history away, clear repeatedly, or spin stats.
 *    Legitimate cadence is background 1/60 s plus periodic 1/60 s
 *    while the popup is open, with open/copy on user action, so
 *    the append bucket (burst 8, refill 1/15 s = 4/min sustained)
 *    is headroom, not a throttle on real use. Clear is a rare
 *    user action (burst 1, refill 1/10 s); stats may poll
 *    (burst 10, refill 1/500 ms). Rejected appends are counted in
 *    the session so the next written header shows the loss.
 */
function debugLogDir(): string {
	return path.join(app.getPath('logs'), 'debug-longterm');
}

/** Monotonic token bucket: wall-clock steps (sleep, NTP) must not
 * pause or refill the limiter, so it reads performance.now(). */
class TokenBucket {
	private tokens: number;
	private lastRefillMonoMs: number;

	public constructor(
		private readonly capacity: number,
		private readonly refillIntervalMs: number,
	) {
		this.tokens = capacity;
		this.lastRefillMonoMs = performance.now();
	}

	public tryTake(): boolean {
		const nowMonoMs = performance.now();
		const elapsedMs = nowMonoMs - this.lastRefillMonoMs;
		if (elapsedMs > 0) {
			this.tokens = Math.min(this.capacity, this.tokens + elapsedMs / this.refillIntervalMs);
			this.lastRefillMonoMs = nowMonoMs;
		}
		if (this.tokens < 1) return false;
		this.tokens -= 1;
		return true;
	}
}

const APPEND_BURST = 8;
const APPEND_REFILL_INTERVAL_MS = 15_000;
const CLEAR_BURST = 1;
const CLEAR_REFILL_INTERVAL_MS = 10_000;
const STATS_BURST = 10;
const STATS_REFILL_INTERVAL_MS = 500;

/** Stats answer for an untrusted or rate-limited caller: the real
 * shape, but no file counts disclosed and no directory read. */
function zeroedStats(): DebugLogStats {
	return {
		files: 0,
		totalBytes: 0,
		retentionDays: DEBUG_LOG_RETENTION_DAYS,
		maxTotalBytes: DEBUG_LOG_MAX_TOTAL_BYTES,
	};
}

export function registerLongTermDebugLogIpc(): void {
	// One session per main process: the random id plus process start in
	// every header is what separates a restart from a counter reset.
	// BUILD_VERSION is embedded at shell build time (same anchor the
	// renderer proof uses); app version is the dev fallback.
	const session = createDebugLogSession({
		appVersion: process.env.BUILD_VERSION || app.getVersion(),
		platform: process.platform,
		arch: process.arch,
	});
	const appendBucket = new TokenBucket(APPEND_BURST, APPEND_REFILL_INTERVAL_MS);
	const clearBucket = new TokenBucket(CLEAR_BURST, CLEAR_REFILL_INTERVAL_MS);
	const statsBucket = new TokenBucket(STATS_BURST, STATS_REFILL_INTERVAL_MS);
	ipcMain.handle('debug-log-append', (event: IpcMainInvokeEvent, text: unknown, trigger: unknown): boolean => {
		if (!isPrivilegedRendererDocumentSender(event)) return false;
		const parsed = parseRendererDebugLogAppend(text, trigger);
		if (parsed === null || !appendBucket.tryTake()) {
			// Counted, not silent: the next written header's
			// rejectedEntries shows that appends were turned away.
			session.rejectedEntries += 1;
			return false;
		}
		return appendDebugLogEntry(debugLogDir(), parsed.text, Date.now(), {session, trigger: parsed.trigger});
	});
	ipcMain.handle('debug-log-clear', (event: IpcMainInvokeEvent): number => {
		if (!isPrivilegedRendererDocumentSender(event) || !clearBucket.tryTake()) return 0;
		return clearDebugLogs(debugLogDir(), session);
	});
	ipcMain.handle('debug-log-stats', (event: IpcMainInvokeEvent): DebugLogStats => {
		if (!isPrivilegedRendererDocumentSender(event) || !statsBucket.tryTake()) return zeroedStats();
		return debugLogStats(debugLogDir());
	});
	app.once('will-quit', () => {
		// Clean-quit marker. Background recording logs from app
		// start, so a session with no marker after its last entry
		// is a crash/kill, which is exactly the overnight question.
		// Paused-after-clear is the exception: the user deleted
		// the log and never re-armed it, so the marker must not
		// recreate the file at quit (appendDebugLogEntry also
		// rejects it; this guard keeps the intent at the call
		// site and the rejection out of the counters).
		if (session.successes === 0 || session.recordingPausedAfterClear) return;
		appendDebugLogEntry(debugLogDir(), 'session end (clean quit)', Date.now(), {session, trigger: 'session-end'});
	});
}
