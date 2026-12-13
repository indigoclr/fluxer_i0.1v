// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';

/**
 * Portable-mode data handling that does not depend on Electron, so it can be
 * unit tested directly. The Electron-facing wiring lives in UserDataPath.ts.
 *
 * Design rules (see fluxer_desktop/PORTABLE.md):
 * - Portable mode must not write to the host OS by default: no protocol
 *   handler registration, no desktop entry, temp files stay inside the
 *   portable data directory.
 * - If the portable data directory cannot be used, the user is told why and
 *   chooses what happens next. We never silently fall back to the standard
 *   per-user data directory.
 */

export const PORTABLE_MIN_FREE_BYTES = 256 * 1024 * 1024;
export const PORTABLE_TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type PortableDataIssueKind = 'read-only' | 'not-writable' | 'insufficient-space' | 'path-too-long' | 'unknown';

export interface PortableDataIssue {
	readonly kind: PortableDataIssueKind;
	/** The portable data directory that could not be used as-is. */
	readonly base: string;
	/** OS error code (for example EROFS), when one is available. */
	readonly code: string | null;
	/** Free bytes on the volume, when they could be measured. */
	readonly freeBytes: number | null;
	readonly message: string;
}

export type PortableDataCheck =
	| {readonly ok: true; readonly base: string; readonly freeBytes: number | null}
	| {readonly ok: false; readonly issue: PortableDataIssue};

/**
 * What to do when the portable data directory cannot be used. Returned by
 * the UI layer; `custom` carries a user-chosen replacement directory.
 */
export type PortableDataDecision =
	| {readonly action: 'continue'}
	| {readonly action: 'standard'}
	| {readonly action: 'custom'; readonly base: string}
	| {readonly action: 'quit'};

export class PortableDataUnavailableError extends Error {
	public readonly issue: PortableDataIssue;

	public constructor(issue: PortableDataIssue) {
		super(`Portable data directory is not usable (${issue.kind}): ${issue.base}`);
		this.name = 'PortableDataUnavailableError';
		this.issue = issue;
	}
}

function errorCode(error: unknown): string | null {
	if (error != null && typeof error === 'object' && 'code' in error) {
		const code = (error as {code?: unknown}).code;
		return typeof code === 'string' ? code : null;
	}
	return null;
}

export function classifyPortableDataError(error: unknown): PortableDataIssueKind {
	switch (errorCode(error)) {
		case 'EROFS':
			return 'read-only';
		case 'EACCES':
		case 'EPERM':
		case 'ENOTDIR':
		case 'EISDIR':
			return 'not-writable';
		case 'ENOSPC':
		case 'EDQUOT':
			return 'insufficient-space';
		case 'ENAMETOOLONG':
			return 'path-too-long';
		default:
			return 'unknown';
	}
}

function freeBytesFor(base: string): number | null {
	try {
		const stats = fs.statfsSync(base);
		return stats.bavail * stats.bsize;
	} catch {
		return null;
	}
}

export interface PortableDataCheckOptions {
	readonly minFreeBytes?: number;
}

/**
 * Creates the portable data directory if needed and verifies that it is
 * actually writable (a real probe file, because access checks lie on some
 * removable / network filesystems) and has enough free space.
 */
export function checkPortableDataDirectory(base: string, options: PortableDataCheckOptions = {}): PortableDataCheck {
	const minFreeBytes = options.minFreeBytes ?? PORTABLE_MIN_FREE_BYTES;
	try {
		fs.mkdirSync(base, {recursive: true});
		const probe = path.join(base, `.fluxer-write-probe-${process.pid}`);
		const fd = fs.openSync(probe, 'w');
		try {
			fs.writeSync(fd, 'fluxer-portable');
			try {
				fs.fsyncSync(fd);
			} catch (error) {
				// fsync unsupported (EPERM/EINVAL/ENOTSUP on some removable
				// or network volumes) does not mean "not writable".
				const code = (error as NodeJS.ErrnoException | null)?.code;
				if (code !== 'EPERM' && code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error;
			}
		} finally {
			fs.closeSync(fd);
			fs.rmSync(probe, {force: true});
		}
	} catch (error) {
		return {
			ok: false,
			issue: {
				kind: classifyPortableDataError(error),
				base,
				code: errorCode(error),
				freeBytes: freeBytesFor(path.dirname(base)),
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}
	const freeBytes = freeBytesFor(base);
	if (freeBytes != null && freeBytes < minFreeBytes) {
		return {
			ok: false,
			issue: {
				kind: 'insufficient-space',
				base,
				code: null,
				freeBytes,
				message: `Only ${freeBytes} bytes free, ${minFreeBytes} bytes wanted`,
			},
		};
	}
	return {ok: true, base, freeBytes};
}

export interface PortablePaths {
	readonly base: string;
	readonly session: string;
	readonly logs: string;
	readonly crashDumps: string;
	readonly temp: string;
}

export function resolvePortablePaths(base: string): PortablePaths {
	return {
		base,
		session: path.join(base, 'session'),
		logs: path.join(base, 'logs'),
		crashDumps: path.join(base, 'crash-dumps'),
		temp: path.join(base, 'tmp'),
	};
}

/** Environment overrides so child processes keep temp files portable too. */
export function portableTempEnv(tempPath: string): Record<string, string> {
	return {TMPDIR: tempPath, TEMP: tempPath, TMP: tempPath};
}

/**
 * Removes temp entries older than maxAgeMs. Fresh entries are left alone so
 * a second copy of the portable app sharing the folder is not disturbed.
 * Returns how many entries were removed.
 */
export function cleanupStalePortableTemp(
	tempPath: string,
	options: {readonly maxAgeMs?: number; readonly now?: number} = {},
): number {
	const maxAgeMs = options.maxAgeMs ?? PORTABLE_TEMP_MAX_AGE_MS;
	const now = options.now ?? Date.now();
	let removed = 0;
	let entries: Array<string>;
	try {
		entries = fs.readdirSync(tempPath);
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const entryPath = path.join(tempPath, entry);
		try {
			if (now - fs.statSync(entryPath).mtimeMs > maxAgeMs) {
				fs.rmSync(entryPath, {recursive: true, force: true});
				removed += 1;
			}
		} catch {
			// Best effort only; a locked temp file must not block startup.
		}
	}
	return removed;
}

function truthy(value: string | undefined): boolean {
	return value != null && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * Registering the fluxer:// protocol handler writes to the host OS
 * (registry / LaunchServices / desktop entry), so in portable mode it is
 * opt-in only: --fluxer-register-protocol or
 * FLUXER_PORTABLE_REGISTER_PROTOCOL=1.
 */
export function isPortableProtocolRegistrationOptedIn(
	argv: ReadonlyArray<string> = process.argv,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return argv.includes('--fluxer-register-protocol') || truthy(env.FLUXER_PORTABLE_REGISTER_PROTOCOL);
}

export function shouldRegisterProtocolClient(options: {
	readonly portable: boolean;
	readonly optedIn: boolean;
}): boolean {
	return !options.portable || options.optedIn;
}

/**
 * Explicit portable data location: --fluxer-portable-data=<path> (or the
 * next argument) or FLUXER_PORTABLE_DATA_DIR. The value is the data root;
 * the per-channel directory name is appended by the caller.
 */
export function resolvePortableDataOverride(
	argv: ReadonlyArray<string> = process.argv,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--fluxer-portable-data') {
			const next = argv[index + 1];
			if (next && !next.startsWith('--')) return path.resolve(next);
		}
		if (arg.startsWith('--fluxer-portable-data=')) {
			const value = arg.slice('--fluxer-portable-data='.length);
			if (value) return path.resolve(value);
		}
	}
	const fromEnv = env.FLUXER_PORTABLE_DATA_DIR?.trim();
	return fromEnv ? path.resolve(fromEnv) : null;
}
