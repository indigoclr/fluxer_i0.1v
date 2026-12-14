// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import log from 'electron-log';

const DEFAULT_LOG_FILE_NAME = 'main.log';

// Stable-only build: the canary/development debug log level is gone.
log.transports.file.level = 'info';
// Bound portable data growth (electron-log rotates at maxSize).
log.transports.file.maxSize = 2 * 1024 * 1024;

log.transports.console.level = 'info';

export const Logger = {
	debug: (...args: Array<unknown>) => log.debug(...args),
	info: (...args: Array<unknown>) => log.info(...args),
	warn: (...args: Array<unknown>) => log.warn(...args),
	error: (...args: Array<unknown>) => log.error(...args),
};

export function createChildLogger(componentName: string): typeof Logger {
	const prefix = `[${componentName}]`;
	return {
		debug: (...args: Array<unknown>) => log.debug(prefix, ...args),
		info: (...args: Array<unknown>) => log.info(prefix, ...args),
		warn: (...args: Array<unknown>) => log.warn(prefix, ...args),
		error: (...args: Array<unknown>) => log.error(prefix, ...args),
	};
}

export function writeLogFilesUnder(logsPath: string): void {
	log.transports.file.resolvePathFn = (variables) => path.join(logsPath, variables.fileName ?? DEFAULT_LOG_FILE_NAME);
}
