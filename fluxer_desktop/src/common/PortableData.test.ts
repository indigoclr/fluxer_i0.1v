// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	checkPortableDataDirectory,
	classifyPortableDataError,
	cleanupStalePortableTemp,
	isPortableProtocolRegistrationOptedIn,
	portableTempEnv,
	resolvePortableDataOverride,
	resolvePortablePaths,
	shouldRegisterProtocolClient,
} from '@electron/common/PortableData';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-portable-test-'));
});

afterEach(() => {
	fs.rmSync(root, {recursive: true, force: true});
});

describe('checkPortableDataDirectory', () => {
	it('creates the directory and reports it usable', () => {
		const base = path.join(root, 'data', 'fluxer');
		const result = checkPortableDataDirectory(base, {minFreeBytes: 0});
		expect(result.ok).toBe(true);
		expect(fs.statSync(base).isDirectory()).toBe(true);
		// The write probe must not be left behind.
		expect(fs.readdirSync(base)).toEqual([]);
	});

	it('reports insufficient space without treating the folder as unwritable', () => {
		const result = checkPortableDataDirectory(path.join(root, 'data'), {
			minFreeBytes: Number.MAX_SAFE_INTEGER,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.issue.kind).toBe('insufficient-space');
			expect(result.issue.freeBytes).not.toBeNull();
		}
	});

	it('reports a path blocked by an existing file as not writable', () => {
		const blocker = path.join(root, 'blocker');
		fs.writeFileSync(blocker, 'not a directory');
		const result = checkPortableDataDirectory(path.join(blocker, 'data'), {minFreeBytes: 0});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.issue.kind).toBe('not-writable');
	});
});

describe('classifyPortableDataError', () => {
	it('maps OS error codes to user-facing issue kinds', () => {
		expect(classifyPortableDataError({code: 'EROFS'})).toBe('read-only');
		expect(classifyPortableDataError({code: 'EACCES'})).toBe('not-writable');
		expect(classifyPortableDataError({code: 'ENOSPC'})).toBe('insufficient-space');
		expect(classifyPortableDataError({code: 'ENAMETOOLONG'})).toBe('path-too-long');
		expect(classifyPortableDataError(new Error('boom'))).toBe('unknown');
	});
});

describe('portable paths and temp handling', () => {
	it('keeps session, logs, crash dumps and temp inside the data directory', () => {
		const paths = resolvePortablePaths(path.join(root, 'data'));
		for (const value of [paths.session, paths.logs, paths.crashDumps, paths.temp]) {
			expect(value.startsWith(paths.base + path.sep)).toBe(true);
		}
	});

	it('points child-process temp variables at the portable temp directory', () => {
		expect(portableTempEnv('/portable/tmp')).toEqual({
			TMPDIR: '/portable/tmp',
			TEMP: '/portable/tmp',
			TMP: '/portable/tmp',
		});
	});

	it('removes only stale temp entries', () => {
		const temp = path.join(root, 'tmp');
		fs.mkdirSync(temp);
		const stale = path.join(temp, 'stale');
		const fresh = path.join(temp, 'fresh');
		fs.writeFileSync(stale, 'old');
		fs.writeFileSync(fresh, 'new');
		const now = Date.now();
		fs.utimesSync(stale, new Date(now - 10_000), new Date(now - 10_000));
		expect(cleanupStalePortableTemp(temp, {maxAgeMs: 5_000, now})).toBe(1);
		expect(fs.existsSync(stale)).toBe(false);
		expect(fs.existsSync(fresh)).toBe(true);
	});
});

describe('protocol registration opt-in', () => {
	it('does not register the protocol handler in portable mode by default', () => {
		expect(shouldRegisterProtocolClient({portable: true, optedIn: false})).toBe(false);
		expect(shouldRegisterProtocolClient({portable: true, optedIn: true})).toBe(true);
		expect(shouldRegisterProtocolClient({portable: false, optedIn: false})).toBe(true);
	});

	it('accepts the flag or the environment variable as opt-in', () => {
		expect(isPortableProtocolRegistrationOptedIn(['--fluxer-register-protocol'], {})).toBe(true);
		expect(isPortableProtocolRegistrationOptedIn([], {FLUXER_PORTABLE_REGISTER_PROTOCOL: '1'})).toBe(true);
		expect(isPortableProtocolRegistrationOptedIn([], {FLUXER_PORTABLE_REGISTER_PROTOCOL: '0'})).toBe(false);
		expect(isPortableProtocolRegistrationOptedIn([], {})).toBe(false);
	});
});

describe('resolvePortableDataOverride', () => {
	it('reads --fluxer-portable-data in both forms and the environment', () => {
		expect(resolvePortableDataOverride(['--fluxer-portable-data=/usb/data'], {})).toBe(path.resolve('/usb/data'));
		expect(resolvePortableDataOverride(['--fluxer-portable-data', '/usb/data'], {})).toBe(path.resolve('/usb/data'));
		expect(resolvePortableDataOverride([], {FLUXER_PORTABLE_DATA_DIR: '/usb/data'})).toBe(path.resolve('/usb/data'));
		expect(resolvePortableDataOverride([], {})).toBeNull();
		expect(resolvePortableDataOverride(['--fluxer-portable-data'], {})).toBeNull();
	});
});
