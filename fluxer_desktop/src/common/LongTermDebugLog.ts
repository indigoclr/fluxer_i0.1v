// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';

/**
 * Long-term debug log retention (user instruction 2026-12-18 18:17 JST:
 * 「v1になるまでログは長期保存にしていいです」).
 *
 * Bounds (explicit, no unbounded growth):
 * - retention: entries older than 365 days are pruned on append
 *   (v1 is expected well inside that window; revisit at v1).
 * - total size cap: 64 MiB across all files, oldest files pruned first.
 * - per-file cap: 4 MiB, then a numbered segment for the same day.
 * - per-entry cap: 256 KiB, truncated with a marker.
 * Input is the already-sanitized audio-debug copy text; as a second
 * line of defence, lines shaped like credentials are dropped here too.
 * Personal/auth data must never be written.
 */

export const DEBUG_LOG_RETENTION_DAYS = 365;
export const DEBUG_LOG_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const DEBUG_LOG_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEBUG_LOG_MAX_ENTRY_BYTES = 256 * 1024;

const FILE_PATTERN = /^debug-(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.log$/;
const SECRET_LINE = /(token|password|passwd|authorization|cookie|secret|credential|api[_-]?key)/i;

export interface DebugLogStats {
	readonly files: number;
	readonly totalBytes: number;
	readonly retentionDays: number;
	readonly maxTotalBytes: number;
}

function dayStamp(now: number): string {
	return new Date(now).toISOString().slice(0, 10);
}

export function sanitizeDebugLogEntry(text: string): string {
	const kept = text.split('\n').filter((line) => !SECRET_LINE.test(line));
	let entry = kept.join('\n');
	if (Buffer.byteLength(entry, 'utf8') > DEBUG_LOG_MAX_ENTRY_BYTES) {
		entry = Buffer.from(entry, 'utf8').subarray(0, DEBUG_LOG_MAX_ENTRY_BYTES).toString('utf8');
		entry += '\n[truncated: entry size cap]';
	}
	return entry;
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

export function pruneDebugLogs(dir: string, now: number = Date.now()): number {
	let removed = 0;
	const cutoff = now - DEBUG_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
	let files = listLogFiles(dir);
	for (const file of files) {
		if (file.mtimeMs < cutoff) {
			try {
				fs.rmSync(path.join(dir, file.name), {force: true});
				removed += 1;
			} catch {}
		}
	}
	files = listLogFiles(dir);
	let total = files.reduce((sum, file) => sum + file.bytes, 0);
	for (const file of files) {
		if (total <= DEBUG_LOG_MAX_TOTAL_BYTES) break;
		try {
			fs.rmSync(path.join(dir, file.name), {force: true});
			total -= file.bytes;
			removed += 1;
		} catch {}
	}
	return removed;
}

export function appendDebugLogEntry(dir: string, text: string, now: number = Date.now()): boolean {
	if (typeof text !== 'string' || text.length === 0) return false;
	try {
		fs.mkdirSync(dir, {recursive: true});
		pruneDebugLogs(dir, now);
		const entry = `\n===== ${new Date(now).toISOString()} =====\n${sanitizeDebugLogEntry(text)}\n`;
		const entryBytes = Buffer.byteLength(entry, 'utf8');
		const today = dayStamp(now);
		const todays = listLogFiles(dir).filter((file) => file.day === today);
		let target = todays.at(-1);
		if (!target || target.bytes + entryBytes > DEBUG_LOG_MAX_FILE_BYTES) {
			const segment = target ? target.segment + 1 : 0;
			target = {
				name: segment === 0 ? `debug-${today}.log` : `debug-${today}-${segment}.log`,
				day: today,
				segment,
				bytes: 0,
				mtimeMs: now,
			};
		}
		fs.appendFileSync(path.join(dir, target.name), entry, 'utf8');
		pruneDebugLogs(dir, now);
		return true;
	} catch {
		return false;
	}
}

export function clearDebugLogs(dir: string): number {
	let removed = 0;
	for (const file of listLogFiles(dir)) {
		try {
			fs.rmSync(path.join(dir, file.name), {force: true});
			removed += 1;
		} catch {}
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
