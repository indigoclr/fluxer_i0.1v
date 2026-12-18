// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	appendDebugLogEntry,
	clearDebugLogs,
	debugLogStats,
	DEBUG_LOG_MAX_ENTRY_BYTES,
	pruneDebugLogs,
	sanitizeDebugLogEntry,
} from './LongTermDebugLog';

describe('LongTermDebugLog', () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-debug-log-'));
	});
	afterEach(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});

	it('appends sanitized entries and drops credential-shaped lines', () => {
		const now = Date.UTC(2026, 11, 18, 9, 0, 0);
		expect(appendDebugLogEntry(dir, 'hop=ok\ntoken: abc\npeak=-3', now)).toBe(true);
		const files = fs.readdirSync(dir);
		expect(files).toEqual(['debug-2026-12-18.log']);
		const body = fs.readFileSync(path.join(dir, files[0]), 'utf8');
		expect(body).toContain('hop=ok');
		expect(body).toContain('peak=-3');
		expect(body).not.toContain('abc');
		expect(debugLogStats(dir).files).toBe(1);
	});

	it('truncates oversized entries', () => {
		const entry = sanitizeDebugLogEntry('x'.repeat(DEBUG_LOG_MAX_ENTRY_BYTES + 100));
		expect(Buffer.byteLength(entry, 'utf8')).toBeLessThanOrEqual(DEBUG_LOG_MAX_ENTRY_BYTES + 64);
		expect(entry).toContain('[truncated: entry size cap]');
	});

	it('prunes files older than retention and clears on demand', () => {
		const old = path.join(dir, 'debug-2020-01-01.log');
		fs.writeFileSync(old, 'old');
		const longAgo = Date.now() - 400 * 24 * 60 * 60 * 1000;
		fs.utimesSync(old, new Date(longAgo), new Date(longAgo));
		expect(pruneDebugLogs(dir)).toBe(1);
		expect(fs.existsSync(old)).toBe(false);
		appendDebugLogEntry(dir, 'fresh');
		expect(clearDebugLogs(dir)).toBe(1);
		expect(debugLogStats(dir).totalBytes).toBe(0);
	});

	it('rejects empty entries', () => {
		expect(appendDebugLogEntry(dir, '')).toBe(false);
	});
});
