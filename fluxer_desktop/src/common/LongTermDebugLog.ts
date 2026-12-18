// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Long-term debug log retention (user instruction 2026-12-18 18:17 JST:
 * 「v1になるまでログは長期保存にしていいです」).
 *
 * Bounds (explicit, no unbounded growth):
 * - retention: entries older than 365 days are pruned on append
 *   (v1 is expected well inside that window; revisit at v1).
 * - total size cap: 512 MiB across all files, oldest files pruned first.
 *   Raised from 64 MiB when closed-popup background recording
 *   (2026-12-18 21:42 JST) made the 60 s full-snapshot cadence
 *   always-on: at a few tens of KiB per entry 64 MiB held barely
 *   a day, so the pre-popup investigation window would prune
 *   itself away. 512 MiB holds roughly one to two weeks at full
 *   cadence (idle unchanged snapshots are heartbeat-thinned
 *   renderer-side); retention stays 365 days, revisit at v1.
 *   Pruning happens before the write with room reserved for the entry,
 *   so the entry header can name what this append pruned and no file is
 *   deleted behind the just-written entry's back.
 * - per-file cap: 4 MiB, then a numbered segment for the same day.
 * - per-entry cap: 256 KiB. Renderer input over the cap is rejected
 *   whole at the IPC boundary (parseRendererDebugLogAppend) before
 *   any truncation; the truncation below remains only as a second
 *   line of defence for direct main-side callers.
 * Input is the already-sanitized audio-debug copy text; as a second
 * line of defence, lines shaped like credentials are dropped here too,
 * as are lines shaped like the entry framing itself (a body must not
 * forge a header, trailer or timestamp delimiter).
 * Personal/auth data must never be written.
 *
 * Entry format v2 (2026-12-18 21:33 JST 「足りないログ項目等はありま
 * せんか？」): the v1 entry was a wall timestamp plus the counter body,
 * so a cumulative counter could not be attributed — startup transient
 * vs unrecovered tail, same run vs restart, a 60 s cadence vs a stall,
 * a missing minute vs a failed write, and a complete entry vs a torn
 * last write were all indistinguishable. Each entry now carries one
 * main-side `[log-meta ...]` header line and a `[log-end ...]` trailer:
 * - identity: random per-process session id (no personal data, not
 *   persisted anywhere else), app version, platform/arch, process and
 *   session start instants. A restart is a new session id with its own
 *   process start; sessions are countable from the log itself, so no
 *   extra counter file is kept.
 * - position: attempt sequence number (a failed write leaves a gap),
 *   trigger (open / periodic / copy / session-end), wall and monotonic
 *   elapsed, and the gap since the previous attempt on both clocks
 *   plus their difference (main/renderer stall, system sleep and wall
 *   clock steps separate here; the periodic cadence is 60 s, so a
 *   longer monotonic gap is time the append did not run).
 * - loss accounting: write failures before this entry with the last
 *   OS error code only (never a path or message), failures since the
 *   last success, rejected empty entries, dropped lines, truncation
 *   with original size, files pruned by this append split by retention
 *   vs size cap, manual clears, and the previous append's synchronous
 *   main-process duration.
 * - placement: file, segment, rotation/new-file flags, sizes before
 *   the write, main-process RSS and cumulative CPU (overnight leak /
 *   spin evidence), body bytes and an FNV-1a body checksum repeated in
 *   the trailer, so a torn or corrupted tail entry is detectable
 *   instead of looking like a short snapshot.
 * The counter body itself is unchanged and still owned by the debug
 * popup; its own 取得時刻/版 lines stay, the header adds only what the
 * body cannot know (main-side session, cadence and storage facts).
 * Header field names avoid credential-shaped words on purpose: the
 * sanitizer above must never be able to drop the header line.
 */

export const DEBUG_LOG_RETENTION_DAYS = 365;
export const DEBUG_LOG_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEBUG_LOG_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEBUG_LOG_MAX_ENTRY_BYTES = 256 * 1024;
/** Header + trailer + delimiters are a few hundred bytes (every field
 * is capped); reserving this much keeps the total cap strict without
 * knowing the exact header before pruning decides its prune counts. */
const ENTRY_OVERHEAD_RESERVE_BYTES = 4096;

const FILE_PATTERN = /^debug-(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.log$/;
const SECRET_LINE = /(token|password|passwd|authorization|cookie|secret|credential|api[_-]?key)/i;
/** Lines that would forge the entry framing (header, trailer or the
 * timestamp delimiter) if a body carried them verbatim. The body is
 * renderer-supplied text; only main may mint framing lines, so a
 * body line shaped like one is dropped and counted like a
 * credential-shaped line. */
const FRAMING_LINE = /^\s*(?:\[log-(?:meta|end)\b|=====)/;

export interface DebugLogStats {
	readonly files: number;
	readonly totalBytes: number;
	readonly retentionDays: number;
	readonly maxTotalBytes: number;
}

/** Why an entry exists. `session-end` is main-side only (clean quit,
 * written only when the session actually logged and recording is not
 * paused after a manual clear, so neither a run that never opened
 * the debug popup nor a just-deleted log is recreated at quit); its
 * absence after a session's last entry is what marks a crash, a
 * kill, or a deliberate clear. */
export type DebugLogTrigger = 'open' | 'periodic' | 'copy' | 'background' | 'session-end' | 'unknown';

/** Append causes a renderer may name. `session-end` and `unknown` are
 * main-side only: a renderer naming either is rejected outright at
 * the IPC boundary (not silently downgraded), so it can never forge
 * a clean-quit marker or smuggle an unlisted cause into the header. */
export type RendererDebugLogTrigger = Extract<DebugLogTrigger, 'open' | 'periodic' | 'copy' | 'background'>;

export interface RendererDebugLogAppend {
	readonly text: string;
	readonly trigger: RendererDebugLogTrigger;
}

/**
 * IPC-boundary validation for a renderer append, run before any
 * sanitizing, truncation or file work in main:
 * - `text` must be a non-empty string of at most
 *   DEBUG_LOG_MAX_ENTRY_BYTES UTF-8 bytes. Oversized input is
 *   rejected whole, never truncated into acceptance: truncating
 *   first would make main split/filter/encode an unbounded string
 *   (sync CPU/memory) just to keep 256 KiB of it. The code-unit
 *   length check runs first and is O(1); UTF-8 bytes are never
 *   fewer than code units, so it alone rejects every huge input,
 *   and the byte-length scan that follows is bounded by the cap.
 * - `trigger` must be exactly one renderer cause (see above).
 * Returns null for anything else; the caller counts the rejection.
 */
export function parseRendererDebugLogAppend(text: unknown, trigger: unknown): RendererDebugLogAppend | null {
	if (typeof text !== 'string' || text.length === 0 || text.length > DEBUG_LOG_MAX_ENTRY_BYTES) {
		return null;
	}
	if (Buffer.byteLength(text, 'utf8') > DEBUG_LOG_MAX_ENTRY_BYTES) {
		return null;
	}
	if (trigger !== 'open' && trigger !== 'periodic' && trigger !== 'copy' && trigger !== 'background') {
		return null;
	}
	return {text, trigger};
}

export interface DebugLogSession {
	readonly sessionId: string;
	readonly appVersion: string;
	readonly platform: string;
	readonly arch: string;
	readonly processStartedAtMs: number;
	readonly sessionStartedAtMs: number;
	readonly startedMonoMs: number;
	attempts: number;
	successes: number;
	writeFailures: number;
	failuresSinceSuccess: number;
	rejectedEntries: number;
	truncatedEntries: number;
	prunedFiles: number;
	clears: number;
	clearedFiles: number;
	/** After a manual clear, every append except an explicit
	 * open/copy stays paused — session-end included — until
	 * that explicit action re-arms recording: deletion must
	 * not resurrect within a minute, and the clean-quit
	 * marker must not resurrect it at quit either (06 audit
	 * 2026-12-18, 削除復活; session-end exception removed in
	 * the re-audit — a marker for a log the user just deleted
	 * recreates exactly the file they deleted). */
	recordingPausedAfterClear: boolean;
	lastAttemptAtMs: number | null;
	lastAttemptMonoMs: number | null;
	lastSuccessAtMs: number | null;
	lastFailureAtMs: number | null;
	lastFailureCode: string | null;
	lastAppendDurationMs: number | null;
}

export interface DebugLogSessionOptions {
	readonly sessionId?: string;
	readonly appVersion?: string;
	readonly platform?: string;
	readonly arch?: string;
	readonly processStartedAtMs?: number;
	readonly sessionStartedAtMs?: number;
	readonly startedMonoMs?: number;
}

export interface DebugLogAppendOptions {
	readonly session?: DebugLogSession;
	readonly trigger?: DebugLogTrigger;
	readonly nowMonoMs?: number;
	readonly mainRssBytes?: number;
	readonly mainCpuMs?: number;
}

/** One header field: bounded, space-free, never a path or free text. */
function metaToken(value: string | null | undefined, fallback = 'unknown'): string {
	const cleaned = (value ?? '').replace(/[^A-Za-z0-9._+-]/g, '_').slice(0, 64);
	return cleaned.length > 0 ? cleaned : fallback;
}

export function createDebugLogSession(options: DebugLogSessionOptions = {}): DebugLogSession {
	const now = Date.now();
	return {
		// Random per process: distinguishes runs inside the log without
		// identifying a person, machine or account.
		sessionId: metaToken(options.sessionId, randomBytes(6).toString('hex')),
		appVersion: metaToken(options.appVersion),
		platform: metaToken(options.platform, process.platform),
		arch: metaToken(options.arch, process.arch),
		processStartedAtMs: options.processStartedAtMs ?? now - process.uptime() * 1000,
		sessionStartedAtMs: options.sessionStartedAtMs ?? now,
		startedMonoMs: options.startedMonoMs ?? performance.now(),
		attempts: 0,
		successes: 0,
		writeFailures: 0,
		failuresSinceSuccess: 0,
		rejectedEntries: 0,
		truncatedEntries: 0,
		prunedFiles: 0,
		clears: 0,
		clearedFiles: 0,
		recordingPausedAfterClear: false,
		lastAttemptAtMs: null,
		lastAttemptMonoMs: null,
		lastSuccessAtMs: null,
		lastFailureAtMs: null,
		lastFailureCode: null,
		lastAppendDurationMs: null,
	};
}

let defaultSession: DebugLogSession | null = null;
function sessionOrDefault(session: DebugLogSession | undefined): DebugLogSession {
	if (session) return session;
	defaultSession ??= createDebugLogSession();
	return defaultSession;
}

function dayStamp(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

interface SanitizedEntry {
	readonly text: string;
	readonly droppedLines: number;
	readonly truncated: boolean;
	readonly originalBytes: number;
}

function sanitizeWithStats(text: string): SanitizedEntry {
	const lines = text.split('\n');
	const kept = lines.filter((line) => !SECRET_LINE.test(line) && !FRAMING_LINE.test(line));
	// NULs have no place in a text log; strip them so the file stays
	// parseable as text end to end.
	let entry = kept.join('\n').replaceAll('\0', '');
	const originalBytes = Buffer.byteLength(entry, 'utf8');
	const truncated = originalBytes > DEBUG_LOG_MAX_ENTRY_BYTES;
	if (truncated) {
		entry = Buffer.from(entry, 'utf8').subarray(0, DEBUG_LOG_MAX_ENTRY_BYTES).toString('utf8');
		entry += '\n[truncated: entry size cap]';
	}
	return {text: entry, droppedLines: lines.length - kept.length, truncated, originalBytes};
}

export function sanitizeDebugLogEntry(text: string): string {
	return sanitizeWithStats(text).text;
}

/** FNV-1a 32-bit over the body bytes: torn/corruption detection for a
 * log tail, not a security checksum. */
function bodyChecksum(body: Buffer): string {
	let hash = 0x811c9dc5;
	for (const byte of body) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

interface LogFile {
	readonly name: string;
	readonly day: string;
	readonly segment: number;
	readonly bytes: number;
	readonly mtimeMs: number;
}

function listLogFiles(dir: string): Array<LogFile> {
	let names: Array<string>;
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const files: Array<LogFile> = [];
	for (const name of names) {
		const match = FILE_PATTERN.exec(name);
		if (!match) continue;
		try {
			const stat = fs.statSync(path.join(dir, name));
			files.push({name, day: match[1], segment: match[2] ? Number(match[2]) : 0, bytes: stat.size, mtimeMs: stat.mtimeMs});
		} catch {
			// Vanished mid-listing; skip.
		}
	}
	return files.sort((a, b) => a.day.localeCompare(b.day) || a.segment - b.segment);
}

interface PruneCounts {
	readonly retention: number;
	readonly size: number;
}

function pruneWithCounts(dir: string, now: number, reserveBytes: number): PruneCounts {
	let retention = 0;
	let size = 0;
	const cutoff = now - DEBUG_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
	let files = listLogFiles(dir);
	for (const file of files) {
		if (file.mtimeMs < cutoff) {
			try {
				fs.rmSync(path.join(dir, file.name), {force: true});
				retention += 1;
			} catch {}
		}
	}
	files = listLogFiles(dir);
	let total = files.reduce((sum, file) => sum + file.bytes, 0);
	const cap = Math.max(0, DEBUG_LOG_MAX_TOTAL_BYTES - Math.max(0, reserveBytes));
	for (const file of files) {
		if (total <= cap) break;
		try {
			fs.rmSync(path.join(dir, file.name), {force: true});
			total -= file.bytes;
			size += 1;
		} catch {}
	}
	return {retention, size};
}

export function pruneDebugLogs(dir: string, now: number = Date.now()): number {
	const counts = pruneWithCounts(dir, now, 0);
	return counts.retention + counts.size;
}

function gapText(value: number | null): string {
	return value == null || !Number.isFinite(value) ? 'none' : String(Math.round(value));
}

export function appendDebugLogEntry(
	dir: string,
	text: string,
	now: number = Date.now(),
	options: DebugLogAppendOptions = {},
): boolean {
	const session = sessionOrDefault(options.session);
	const trigger = options.trigger ?? 'unknown';
	if (session.recordingPausedAfterClear) {
		if (trigger === 'open' || trigger === 'copy') {
			session.recordingPausedAfterClear = false;
		} else {
			// session-end included: after a manual clear the
			// will-quit marker would recreate the deleted log
			// as a one-entry file. A session that logged and
			// was never cleared still gets its marker below.
			session.rejectedEntries += 1;
			return false;
		}
	}
	if (typeof text !== 'string' || text.length === 0) {
		session.rejectedEntries += 1;
		return false;
	}
	const startedMono = performance.now();
	const nowMonoMs = options.nowMonoMs ?? startedMono;
	// Sequence counts attempts, not successes: a failed write is a
	// visible gap in the next entry, not a silently renumbered minute.
	session.attempts += 1;
	const seq = session.attempts;
	const wallGapMs = session.lastAttemptAtMs == null ? null : now - session.lastAttemptAtMs;
	const monoGapMs = session.lastAttemptMonoMs == null ? null : nowMonoMs - session.lastAttemptMonoMs;
	const failuresBefore = session.writeFailures;
	const failuresSinceSuccessBefore = session.failuresSinceSuccess;
	session.lastAttemptAtMs = now;
	session.lastAttemptMonoMs = nowMonoMs;
	const body = sanitizeWithStats(text);
	if (body.truncated) session.truncatedEntries += 1;
	const bodyBuffer = Buffer.from(body.text, 'utf8');
	const checksum = bodyChecksum(bodyBuffer);
	try {
		fs.mkdirSync(dir, {recursive: true});
		const pruned = pruneWithCounts(dir, now, bodyBuffer.length + ENTRY_OVERHEAD_RESERVE_BYTES);
		session.prunedFiles += pruned.retention + pruned.size;
		const files = listLogFiles(dir);
		const totalBytesBefore = files.reduce((sum, file) => sum + file.bytes, 0);
		const today = dayStamp(now);
		const todays = files.filter((file) => file.day === today);
		let target = todays.at(-1);
		let rotated = false;
		let newFile = false;
		const nextSegment = (): LogFile => {
			const segment = target ? target.segment + 1 : 0;
			return {
				name: segment === 0 ? `debug-${today}.log` : `debug-${today}-${segment}.log`,
				day: today,
				segment,
				bytes: 0,
				mtimeMs: now,
			};
		};
		if (!target) {
			target = nextSegment();
			newFile = true;
		}
		const cpu = process.cpuUsage();
		const mainRssBytes = Math.round(options.mainRssBytes ?? process.memoryUsage().rss);
		const mainCpuMs = Math.round(options.mainCpuMs ?? (cpu.user + cpu.system) / 1000);
		const buildEntry = (file: LogFile): string => {
			const meta = [
				'v=2',
				`session=${session.sessionId}`,
				`seq=${seq}`,
				// Tokenized like every other header field: even a
				// main-side caller cannot inject spaces or a newline
				// into the header line through this value.
				`trigger=${metaToken(options.trigger)}`,
				`appVersion=${session.appVersion}`,
				`platform=${session.platform}`,
				`arch=${session.arch}`,
				`processStartedAt=${new Date(session.processStartedAtMs).toISOString()}`,
				`sessionStartedAt=${new Date(session.sessionStartedAtMs).toISOString()}`,
				`tzOffsetMin=${-new Date(now).getTimezoneOffset()}`,
				`processElapsedSec=${Math.round((now - session.processStartedAtMs) / 1000)}`,
				`monoElapsedMs=${Math.round(nowMonoMs - session.startedMonoMs)}`,
				`gapWallMs=${gapText(wallGapMs)}`,
				`gapMonoMs=${gapText(monoGapMs)}`,
				// Sleep and wall steps move the wall gap without the
				// monotonic one; a plain stall moves both together.
				`gapWallMinusMonoMs=${gapText(wallGapMs == null || monoGapMs == null ? null : wallGapMs - monoGapMs)}`,
				`successesBefore=${session.successes}`,
				`writeFailuresBefore=${failuresBefore}`,
				`failuresSinceSuccessBefore=${failuresSinceSuccessBefore}`,
				`lastFailureCode=${session.lastFailureCode ?? 'none'}`,
				`lastFailureAgeMs=${gapText(session.lastFailureAtMs == null ? null : now - session.lastFailureAtMs)}`,
				`rejectedEntries=${session.rejectedEntries}`,
				`prevAppendDurationMs=${gapText(session.lastAppendDurationMs)}`,
				`droppedLines=${body.droppedLines}`,
				`truncated=${body.truncated ? 1 : 0}`,
				`bodyOriginalBytes=${body.originalBytes}`,
				`truncatedEntriesTotal=${session.truncatedEntries}`,
				`prunedRetentionThis=${pruned.retention}`,
				`prunedSizeThis=${pruned.size}`,
				`prunedFilesTotal=${session.prunedFiles}`,
				`clears=${session.clears}`,
				`clearedFilesTotal=${session.clearedFiles}`,
				`file=${file.name}`,
				`segment=${file.segment}`,
				`rotated=${rotated ? 1 : 0}`,
				`newFile=${newFile ? 1 : 0}`,
				`fileBytesBefore=${file.bytes}`,
				`filesBefore=${files.length}`,
				`totalBytesBefore=${totalBytesBefore}`,
				`mainRssBytes=${mainRssBytes}`,
				`mainCpuMs=${mainCpuMs}`,
				`bodyBytes=${bodyBuffer.length}`,
				`bodyFnv1a=${checksum}`,
			].join(' ');
			return (
				`\n===== ${new Date(now).toISOString()} =====\n[log-meta ${meta}]\n${body.text}\n` +
				`[log-end seq=${seq} bodyBytes=${bodyBuffer.length} bodyFnv1a=${checksum}]\n`
			);
		};
		let entry = buildEntry(target);
		if (!newFile && target.bytes + Buffer.byteLength(entry, 'utf8') > DEBUG_LOG_MAX_FILE_BYTES) {
			// Rebuild once for the fresh segment so the header names the
			// file the entry actually lands in; an empty segment always
			// fits (entry cap is far below the file cap).
			target = nextSegment();
			rotated = true;
			newFile = true;
			entry = buildEntry(target);
		}
		fs.appendFileSync(path.join(dir, target.name), entry, 'utf8');
		session.successes += 1;
		session.failuresSinceSuccess = 0;
		session.lastSuccessAtMs = now;
		session.lastAppendDurationMs = performance.now() - startedMono;
		return true;
	} catch (error) {
		session.writeFailures += 1;
		session.failuresSinceSuccess += 1;
		session.lastFailureAtMs = now;
		// OS error code only: messages carry the portable folder path.
		session.lastFailureCode = metaToken((error as {code?: string} | null)?.code, 'unknown');
		session.lastAppendDurationMs = performance.now() - startedMono;
		return false;
	}
}

export function clearDebugLogs(dir: string, session?: DebugLogSession): number {
	let removed = 0;
	for (const file of listLogFiles(dir)) {
		try {
			fs.rmSync(path.join(dir, file.name), {force: true});
			removed += 1;
		} catch {}
	}
	if (session) {
		// The next header explains why earlier sequence numbers are
		// gone instead of looking like lost writes.
		session.clears += 1;
		session.clearedFiles += removed;
		session.recordingPausedAfterClear = true;
	}
	return removed;
}

export function debugLogStats(dir: string): DebugLogStats {
	const files = listLogFiles(dir);
	return {
		files: files.length,
		totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
		retentionDays: DEBUG_LOG_RETENTION_DAYS,
		maxTotalBytes: DEBUG_LOG_MAX_TOTAL_BYTES,
	};
}
