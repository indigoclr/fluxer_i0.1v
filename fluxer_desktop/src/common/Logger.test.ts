// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import {describe, expect, it, vi} from 'vitest';

const transports = vi.hoisted(() => ({
	file: {
		level: '',
		maxSize: 0,
		resolvePathFn: null as ((variables: {fileName?: string}) => string) | null,
	},
	console: {level: ''},
}));

vi.mock('electron-log', () => ({
	default: {
		transports,
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

import {writeLogFilesUnder} from './Logger';

describe('Logger file cap/rotation', () => {
	it('caps the log file at 2 MiB so electron-log rotates it', () => {
		// electron-log renames main.log -> main.old.log (replacing the
		// previous archive) once size exceeds maxSize, so total log
		// growth is bounded at roughly 2x this cap.
		expect(transports.file.maxSize).toBe(2 * 1024 * 1024);
		expect(transports.file.level).toBe('info');
	});

	it('writes log files under the portable logs directory', () => {
		writeLogFilesUnder(path.join('portable', 'logs'));
		expect(transports.file.resolvePathFn?.({})).toBe(path.join('portable', 'logs', 'main.log'));
		expect(transports.file.resolvePathFn?.({fileName: 'renderer.log'})).toBe(
			path.join('portable', 'logs', 'renderer.log'),
		);
	});
});
