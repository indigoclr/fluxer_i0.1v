// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MainWindowCloseContext {
	platform: NodeJS.Platform;
	isQuitting: boolean;
	closingForUpdate: boolean;
	keepInTray: boolean;
	externalCloseRequest: boolean;
}

export type MainWindowCloseAction = 'hide' | 'close' | 'quit';

/**
 * Portable build (2026-12-14): closing the main window always quits.
 * There is no system-tray residence and no macOS hide-on-close; the
 * keepInTray/platform inputs are retained only for call-site compatibility
 * and are ignored.
 */
export function getMainWindowCloseAction(context: MainWindowCloseContext): MainWindowCloseAction {
	if (context.isQuitting || context.closingForUpdate) {
		return 'close';
	}
	return 'quit';
}
