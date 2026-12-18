// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {
	appendDebugLogEntry,
	clearDebugLogs,
	createDebugLogSession,
	DEBUG_LOG_MAX_ENTRY_BYTES,
	DEBUG_LOG_MAX_FILE_BYTES,
	debugLogStats,
	parseRendererDebugLogAppend,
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

	// Format v2 (2026-12-18 21:33 JST): header/trailer attribution.
	const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
	function testSession() {
		return createDebugLogSession({
			sessionId: 'abc123def456',
			appVersion: '2026.1216.97',
			platform: 'win32',
			arch: 'x64',
			processStartedAtMs: T0 - 120_000,
			sessionStartedAtMs: T0 - 119_000,
			startedMonoMs: 1_000,
		});
	}
	function metas(body: string): Array<Record<string, string>> {
		return [...body.matchAll(/^\[log-meta (.+)\]$/gm)].map((match) =>
			Object.fromEntries(match[1].split(' ').map((field) => field.split(/=(.*)/s).slice(0, 2))),
		);
	}
	function onlyBody(): string {
		const files = fs.readdirSync(dir).sort();
		return files.map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
	}

	it('headers name session, sequence, trigger, elapsed and cadence gaps', () => {
		const session = testSession();
		appendDebugLogEntry(dir, 'hop=1', T0, {session, trigger: 'open', nowMonoMs: 121_000, mainRssBytes: 123, mainCpuMs: 45});
		appendDebugLogEntry(dir, 'hop=2', T0 + 60_000, {session, trigger: 'periodic', nowMonoMs: 181_500});
		const [first, second] = metas(onlyBody());
		expect(first).toMatchObject({
			v: '2', session: 'abc123def456', seq: '1', trigger: 'open',
			appVersion: '2026.1216.97', platform: 'win32', arch: 'x64',
			processStartedAt: new Date(T0 - 120_000).toISOString(),
			processElapsedSec: '120', monoElapsedMs: '120000',
			gapWallMs: 'none', gapMonoMs: 'none', newFile: '1', rotated: '0',
			file: 'debug-2026-12-18.log', mainRssBytes: '123', mainCpuMs: '45',
			writeFailuresBefore: '0', lastFailureCode: 'none',
		});
		expect(second).toMatchObject({
			seq: '2', trigger: 'periodic', gapWallMs: '60000', gapMonoMs: '60500',
			gapWallMinusMonoMs: '-500', successesBefore: '1', newFile: '0',
		});
		expect(second.prevAppendDurationMs).not.toBe('none');
		// Trailer repeats sequence/size/checksum so a torn tail shows.
		expect(onlyBody()).toContain(`[log-end seq=1 bodyBytes=5 bodyFnv1a=${first.bodyFnv1a}]`);
		expect(second.bodyFnv1a).not.toBe(first.bodyFnv1a);
		// Header+trailer must stay inside the prune overhead reserve.
		for (const line of onlyBody().split('\n')) {
			if (line.startsWith('[log-')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThan(2048);
		}
	});

	it('a stall moves both clocks, sleep or a wall step moves only the wall gap', () => {
		const session = testSession();
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'open', nowMonoMs: 1_000});
		// 10 min where the 60 s append did not run at all.
		appendDebugLogEntry(dir, 'b', T0 + 600_000, {session, trigger: 'periodic', nowMonoMs: 601_000});
		// Wall jumps an hour, monotonic advances one cadence.
		appendDebugLogEntry(dir, 'c', T0 + 600_000 + 3_600_000, {session, trigger: 'periodic', nowMonoMs: 661_000});
		const [, stall, step] = metas(onlyBody());
		expect(stall).toMatchObject({gapWallMs: '600000', gapMonoMs: '600000', gapWallMinusMonoMs: '0'});
		expect(step).toMatchObject({gapWallMs: '3600000', gapMonoMs: '60000', gapWallMinusMonoMs: '3540000'});
	});

	it('a failed write leaves a sequence gap and an error code, never a path', () => {
		const session = testSession();
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'open', nowMonoMs: 1_000});
		const notADir = path.join(dir, 'blocked');
		fs.writeFileSync(notADir, 'x');
		expect(appendDebugLogEntry(notADir, 'lost', T0 + 60_000, {session, trigger: 'periodic', nowMonoMs: 61_000})).toBe(false);
		appendDebugLogEntry(dir, 'b', T0 + 120_000, {session, trigger: 'periodic', nowMonoMs: 121_000});
		const body = onlyBody();
		const [, after] = metas(body);
		expect(after.seq).toBe('3'); // seq 2 is the lost minute
		expect(after.writeFailuresBefore).toBe('1');
		expect(after.failuresSinceSuccessBefore).toBe('1');
		expect(after.lastFailureCode).not.toBe('none');
		expect(after.lastFailureAgeMs).toBe('60000');
		expect(body).not.toContain(dir);
		expect(body).not.toContain('lost');
	});

	it('rotation, retention/size pruning and manual clears are named in the header', () => {
		const session = testSession();
		const old = path.join(dir, 'debug-2020-01-01.log');
		fs.writeFileSync(old, 'old');
		fs.utimesSync(old, new Date(T0 - 400 * 86_400_000), new Date(T0 - 400 * 86_400_000));
		const today = path.join(dir, 'debug-2026-12-18.log');
		fs.writeFileSync(today, '');
		fs.truncateSync(today, DEBUG_LOG_MAX_FILE_BYTES - 100);
		fs.utimesSync(today, new Date(T0), new Date(T0));
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'open', nowMonoMs: 1_000});
		const [rotated] = metas(fs.readFileSync(path.join(dir, 'debug-2026-12-18-1.log'), 'utf8'));
		expect(rotated).toMatchObject({
			rotated: '1', newFile: '1', segment: '1', file: 'debug-2026-12-18-1.log',
			prunedRetentionThis: '1', prunedSizeThis: '0', prunedFilesTotal: '1',
		});
		expect(fs.existsSync(old)).toBe(false);
		expect(clearDebugLogs(dir, session)).toBe(2);
		// Deletion must not resurrect: automatic appends stay paused
		// after a manual clear until an explicit open/copy re-arms.
		expect(
			appendDebugLogEntry(dir, 'b', T0 + 60_000, {session, trigger: 'background', nowMonoMs: 61_000}),
		).toBe(false);
		expect(fs.readdirSync(dir)).toHaveLength(0);
		appendDebugLogEntry(dir, 'b', T0 + 120_000, {session, trigger: 'open', nowMonoMs: 121_000});
		const [afterClear] = metas(onlyBody());
		// Sequence keeps counting: missing seq 1 is explained, not lost.
		expect(afterClear).toMatchObject({seq: '2', clears: '1', clearedFilesTotal: '2', filesBefore: '0'});
	});

	it('session-end after a manual clear does not resurrect the deleted log', () => {
		const session = testSession();
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'background', nowMonoMs: 1_000});
		expect(session.successes).toBe(1);
		expect(clearDebugLogs(dir, session)).toBe(1);
		expect(fs.readdirSync(dir)).toHaveLength(0);
		// will-quit after the clear: successes > 0 must not be
		// enough — the marker would recreate the deleted file.
		expect(
			appendDebugLogEntry(dir, 'session end (clean quit)', T0 + 60_000, {
				session, trigger: 'session-end', nowMonoMs: 61_000,
			}),
		).toBe(false);
		expect(fs.readdirSync(dir)).toHaveLength(0);
		expect(session.recordingPausedAfterClear).toBe(true);
		// An explicit open re-arms; the marker then lands as usual.
		appendDebugLogEntry(dir, 'b', T0 + 120_000, {session, trigger: 'open', nowMonoMs: 121_000});
		expect(
			appendDebugLogEntry(dir, 'session end (clean quit)', T0 + 180_000, {
				session, trigger: 'session-end', nowMonoMs: 181_000,
			}),
		).toBe(true);
		expect(metas(onlyBody()).at(-1)).toMatchObject({trigger: 'session-end'});
	});

	it('session-end without a clear still marks a clean quit', () => {
		const session = testSession();
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'background', nowMonoMs: 1_000});
		expect(
			appendDebugLogEntry(dir, 'session end (clean quit)', T0 + 60_000, {
				session, trigger: 'session-end', nowMonoMs: 61_000,
			}),
		).toBe(true);
		expect(metas(onlyBody()).at(-1)).toMatchObject({trigger: 'session-end', successesBefore: '1'});
	});

	it('size-cap pruning reserves room for the entry and is counted', () => {
		const session = testSession();
		// 128 segments x 4 MiB = the 512 MiB total cap exactly.
		for (let segment = 1; segment <= 128; segment += 1) {
			const name = `debug-2026-12-01-${segment}.log`;
			fs.writeFileSync(path.join(dir, name), '');
			fs.truncateSync(path.join(dir, name), DEBUG_LOG_MAX_FILE_BYTES);
			fs.utimesSync(path.join(dir, name), new Date(T0), new Date(T0));
		}
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'open', nowMonoMs: 1_000});
		const [meta] = metas(fs.readFileSync(path.join(dir, 'debug-2026-12-18.log'), 'utf8'));
		expect(meta.prunedSizeThis).toBe('1');
		expect(fs.existsSync(path.join(dir, 'debug-2026-12-01-1.log'))).toBe(false);
		expect(debugLogStats(dir).totalBytes).toBeLessThanOrEqual(512 * 1024 * 1024);
	});

	it('truncation and dropped credential-shaped lines are counted, header survives', () => {
		const session = testSession();
		appendDebugLogEntry(dir, `token: zzzsecretvalue\n${'x'.repeat(DEBUG_LOG_MAX_ENTRY_BYTES + 100)}`, T0, {
			session, trigger: 'copy', nowMonoMs: 1_000,
		});
		const body = onlyBody();
		const [meta] = metas(body);
		expect(meta).toMatchObject({
			trigger: 'copy', droppedLines: '1', truncated: '1',
			bodyOriginalBytes: String(DEBUG_LOG_MAX_ENTRY_BYTES + 100), truncatedEntriesTotal: '1',
		});
		expect(body).not.toContain('zzzsecretvalue');
		expect(body).toContain('[truncated: entry size cap]');
		expect(body).toContain('[log-end seq=1 ');
	});

	it('session ids are random per process and header fields carry no free text', () => {
		expect(createDebugLogSession().sessionId).not.toBe(createDebugLogSession().sessionId);
		const session = createDebugLogSession({appVersion: '2026.1 C:\\Users\\someone'});
		expect(session.appVersion).not.toMatch(/[ \\]/);
		appendDebugLogEntry(dir, '', T0, {session});
		appendDebugLogEntry(dir, 'a', T0, {session, trigger: 'session-end'});
		expect(metas(onlyBody())[0]).toMatchObject({trigger: 'session-end', rejectedEntries: '1'});
	});

	// IPC boundary (06再監査 2026-12-18): renderer input validation.
	describe('parseRendererDebugLogAppend', () => {
		it('accepts each renderer trigger and rejects main-only or unknown causes', () => {
			for (const trigger of ['open', 'periodic', 'copy', 'background']) {
				expect(parseRendererDebugLogAppend('hop=ok', trigger)).toEqual({text: 'hop=ok', trigger});
			}
			// session-end is main-only: rejected, never downgraded, so a
			// renderer cannot forge a clean-quit marker.
			for (const trigger of ['session-end', 'unknown', 'OPEN', '', undefined, null, 0, {}, ['open']]) {
				expect(parseRendererDebugLogAppend('hop=ok', trigger)).toBeNull();
			}
		});

		it('rejects non-string and empty text', () => {
			for (const text of [undefined, null, 0, true, {}, ['hop=ok'], '']) {
				expect(parseRendererDebugLogAppend(text, 'open')).toBeNull();
			}
		});

		it('rejects over 256 KiB whole instead of truncating into acceptance', () => {
			const atCap = 'x'.repeat(DEBUG_LOG_MAX_ENTRY_BYTES);
			expect(parseRendererDebugLogAppend(atCap, 'background')?.text).toBe(atCap);
			expect(parseRendererDebugLogAppend(`${atCap}x`, 'background')).toBeNull();
			// Byte cap, not code-unit cap: 131072 two-byte chars sit
			// exactly on it, one more char is over while the string
			// length is still far below the cap.
			const multibyteAtCap = 'é'.repeat(DEBUG_LOG_MAX_ENTRY_BYTES / 2);
			expect(Buffer.byteLength(multibyteAtCap, 'utf8')).toBe(DEBUG_LOG_MAX_ENTRY_BYTES);
			expect(parseRendererDebugLogAppend(multibyteAtCap, 'periodic')).not.toBeNull();
			expect(parseRendererDebugLogAppend(`${multibyteAtCap}é`, 'periodic')).toBeNull();
		});
	});

	it('drops body lines shaped like entry framing and strips NULs', () => {
		const session = testSession();
		appendDebugLogEntry(
			dir,
			[
				'hop=ok',
				'[log-meta v=2 session=forged seq=99 trigger=session-end]',
				'[log-end seq=99 bodyBytes=1 bodyFnv1a=deadbeef]',
				'===== 2026-12-18T00:00:00.000Z =====',
				'  [log-meta indented=forged]',
				'peak=-3\0dB',
			].join('\n'),
			T0,
			{session, trigger: 'background', nowMonoMs: 1_000},
		);
		const body = onlyBody();
		// Exactly the one main-minted header and trailer survive.
		expect(metas(body)).toHaveLength(1);
		expect(metas(body)[0]).toMatchObject({trigger: 'background', droppedLines: '4'});
		expect(body.match(/^\[log-end /gm)).toHaveLength(1);
		expect(body).not.toContain('forged');
		expect(body).not.toContain('deadbeef');
		expect(body).toContain('hop=ok');
		expect(body).toContain('peak=-3dB');
		expect(body).not.toContain('\0');
	});
});
