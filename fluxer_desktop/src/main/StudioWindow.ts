// SPDX-License-Identifier: AGPL-3.0-or-later

import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {app, BrowserWindow, globalShortcut} from 'electron';

/**
 * Studio settings entry point.
 *
 * Unified settings (2026-12-14): the separate "Fluxer Studio 設定"
 * window is retired. All studio settings now live in the main app's
 * Settings > スタジオ tab (fluxer_app StudioTab.tsx), talking to main
 * through the same `window.fluxerStudio` preload API. Opening "studio
 * settings" therefore focuses the main window and asks the renderer to
 * open that tab. This also eliminates the "studio window does not open"
 * failure class entirely (no second BrowserWindow, no data: URL HTML,
 * no separate preload to fail).
 */

function studioLog(message: string): void {
	try {
		appendFileSync(join(app.getPath('userData'), 'studio-window.log'), `${new Date().toISOString()} ${message}\n`);
	} catch {
		// Logging must never break opening settings.
	}
}

let shortcutRegistered = false;
function registerStudioShortcut(): void {
	if (shortcutRegistered) return;
	shortcutRegistered = true;
	try {
		globalShortcut.register('CommandOrControl+Shift+S', () => openStudioWindow());
	} catch {
		// Shortcut is a fallback only.
	}
}

export function openStudioWindow(): void {
	registerStudioShortcut();
	if (!app.isReady()) {
		void app.whenReady().then(() => openStudioWindow());
		return;
	}
	const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
	const main = windows[0];
	if (main == null) {
		studioLog('openStudioWindow: no main window yet');
		return;
	}
	if (main.isMinimized()) main.restore();
	main.show();
	main.focus();
	const request = (): void => {
		if (main.isDestroyed()) return;
		// Only this channel: the renderer opens Settings with
		// initialTab="studio". Sending 'open-settings' as well would
		// push the settings modal twice.
		main.webContents.send('open-studio-settings');
		studioLog('studio settings requested in main window');
	};
	if (main.webContents.isLoading()) {
		main.webContents.once('did-finish-load', request);
	} else {
		request();
	}
}
