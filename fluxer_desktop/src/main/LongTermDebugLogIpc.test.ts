// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

type Handler = (event: unknown, ...args: Array<unknown>) => unknown;

const handlers = new Map<string, Handler>();
let trustedSender = true;
let logsRoot = '';
let willQuitHandler: (() => void) | null = null;

vi.mock('electron', () => ({
	app: {
		getPath: () => logsRoot,
		getVersion: () => '2026.1216.97',
		once: (event: string, fn: () => void) => {
			if (event === 'will-quit') willQuitHandler = fn;
		},
	},
	ipcMain: {
		handle: (channel: string, handler: Handler) => {
			handlers.set(channel, handler);
		},
	},
}));
vi.mock('@electron/main/PrivilegedRendererDocuments', () => ({
	isPrivilegedRendererDocumentSender: () => trustedSender,
}));

import {registerLongTermDebugLogIpc} from './LongTermDebugLogIpc';

const EVENT = {senderFrame: {url: 'fluxer://app/', parent: null, detached: false}};

function handler(channel: string): Handler {
	const found = handlers.get(channel);
	if (!found) throw new Error(`no handler for ${channel}`);
	return found;
}

function logFiles(): Array<string> {
	const dir = path.join(logsRoot, 'debug-longterm');
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function logBody(): string {
	return logFiles()
		.map((name) => fs.readFileSync(path.join(logsRoot, 'debug-longterm', name), 'utf8'))
		.join('');
}

function rejectedEntriesInLastHeader(): number {
	const headers = [...logBody().matchAll(/rejectedEntries=(\d+)/g)];
	return Number(headers.at(-1)?.[1]);
}

// The token buckets read performance.now(); drive it by hand so rate
// limits are deterministic and each test can refill every bucket.
let monoMs = 1_000_000;

describe('LongTermDebugLogIpc boundary', () => {
	beforeAll(() => {
		vi.spyOn(performance, 'now').mockImplementation(() => monoMs);
		registerLongTermDebugLogIpc();
	});

	beforeEach(() => {
		trustedSender = true;
		logsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-debug-log-ipc-'));
		monoMs += 60 * 60 * 1000;
	});

	afterEach(() => {
		fs.rmSync(logsRoot, {recursive: true, force: true});
	});

	afterAll(() => {
		vi.restoreAllMocks();
	});

	it('appends for a privileged sender with a renderer trigger', () => {
		expect(handler('debug-log-append')(EVENT, 'hop=ok', 'background')).toBe(true);
		expect(logBody()).toContain('hop=ok');
		expect(logBody()).toContain('trigger=background');
	});

	it('refuses append, clear and stats from an untrusted sender without touching disk', () => {
		expect(handler('debug-log-append')(EVENT, 'hop=ok', 'open')).toBe(true);
		trustedSender = false;
		expect(handler('debug-log-append')(EVENT, 'forged=1', 'open')).toBe(false);
		expect(handler('debug-log-clear')(EVENT)).toBe(0);
		expect(handler('debug-log-stats')(EVENT)).toMatchObject({files: 0, totalBytes: 0});
		// The one legitimate entry is still there, nothing was added.
		expect(logFiles()).toHaveLength(1);
		expect(logBody()).toContain('hop=ok');
		expect(logBody()).not.toContain('forged=1');
	});

	it('rejects oversized, mistyped and session-end appends whole, counted in the next header', () => {
		const append = handler('debug-log-append');
		expect(append(EVENT, 'first=1', 'open')).toBe(true);
		const rejectedBefore = rejectedEntriesInLastHeader();
		expect(append(EVENT, 'x'.repeat(256 * 1024 + 1), 'background')).toBe(false);
		expect(append(EVENT, 42, 'open')).toBe(false);
		expect(append(EVENT, 'hop=ok', 'session-end')).toBe(false);
		expect(append(EVENT, 'hop=ok', undefined)).toBe(false);
		// Nothing from the rejected appends reached the file: no
		// truncated giant entry, no forged clean-quit marker.
		expect(logBody()).not.toContain('x'.repeat(1024));
		expect(logBody()).not.toContain('trigger=session-end');
		expect(append(EVENT, 'second=1', 'periodic')).toBe(true);
		expect(rejectedEntriesInLastHeader()).toBe(rejectedBefore + 4);
	});

	it('rate-limits append floods and refills over time', () => {
		const append = handler('debug-log-append');
		for (let index = 0; index < 8; index += 1) {
			expect(append(EVENT, `burst=${index}`, 'background')).toBe(true);
		}
		expect(append(EVENT, 'burst=overflow', 'background')).toBe(false);
		expect(logBody()).not.toContain('burst=overflow');
		monoMs += 15_000;
		expect(append(EVENT, 'after-refill=1', 'background')).toBe(true);
	});

	it('rate-limits clear so a loop cannot keep wiping the log', () => {
		const append = handler('debug-log-append');
		const clear = handler('debug-log-clear');
		expect(append(EVENT, 'hop=ok', 'open')).toBe(true);
		expect(clear(EVENT)).toBe(1);
		expect(logFiles()).toHaveLength(0);
		expect(append(EVENT, 'hop=again', 'open')).toBe(true);
		expect(clear(EVENT)).toBe(0);
		expect(logBody()).toContain('hop=again');
		monoMs += 10_000;
		expect(clear(EVENT)).toBe(1);
		expect(logFiles()).toHaveLength(0);
	});

	// Order matters: the session is shared across this file, so
	// the paused-after-clear case runs after the plain marker
	// case and re-arms with an open before returning.
	it('will-quit writes the session-end marker for a logged session', () => {
		// 'open' also re-arms after the clear rate-limit test above.
		expect(handler('debug-log-append')(EVENT, 'hop=ok', 'open')).toBe(true);
		willQuitHandler?.();
		expect(logBody()).toContain('trigger=session-end');
		expect(logBody()).toContain('session end (clean quit)');
	});

	it('will-quit after a manual clear does not resurrect the deleted log', () => {
		expect(handler('debug-log-append')(EVENT, 'hop=ok', 'open')).toBe(true);
		expect(handler('debug-log-clear')(EVENT)).toBe(1);
		expect(logFiles()).toHaveLength(0);
		willQuitHandler?.();
		expect(logFiles()).toHaveLength(0);
		// Re-arm for any later test sharing this session.
		expect(handler('debug-log-append')(EVENT, 'hop=again', 'open')).toBe(true);
	});

	it('rate-limits stats and reports real counts inside the limit', () => {
		const stats = handler('debug-log-stats');
		expect(handler('debug-log-append')(EVENT, 'hop=ok', 'open')).toBe(true);
		for (let index = 0; index < 10; index += 1) {
			expect(stats(EVENT)).toMatchObject({files: 1});
		}
		expect(stats(EVENT)).toMatchObject({files: 0, totalBytes: 0});
		monoMs += 500;
		expect(stats(EVENT)).toMatchObject({files: 1});
	});
});
