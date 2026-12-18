// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import {app, ipcMain} from 'electron';
import {appendDebugLogEntry, clearDebugLogs, debugLogStats} from '@electron/common/LongTermDebugLog';

/** Long-term debug log (v1まで長期保存, 2026-12-18 18:17 JST).
 * Stored under the portable logs directory (app logs path is
 * redirected there in portable mode). Bounds live in
 * common/LongTermDebugLog.ts. */
function debugLogDir(): string {
	return path.join(app.getPath('logs'), 'debug-longterm');
}

export function registerLongTermDebugLogIpc(): void {
	ipcMain.handle('debug-log-append', (_event, text: unknown): boolean =>
		typeof text === 'string' ? appendDebugLogEntry(debugLogDir(), text) : false,
	);
	ipcMain.handle('debug-log-clear', (): number => clearDebugLogs(debugLogDir()));
	ipcMain.handle('debug-log-stats', () => debugLogStats(debugLogDir()));
}
