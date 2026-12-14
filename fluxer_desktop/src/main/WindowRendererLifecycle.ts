// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MainWindowRendererGoneContext {
	isQuitting: boolean;
	reloadedRecently: boolean;
}

export type MainWindowRendererGoneAction = 'reload' | 'ignore' | 'quit';

// Portable build: there is no close-to-tray hidden main window to
// keep alive, so a gone renderer either reloads, is ignored while
// quitting / after a clean exit, or quits after a kill or a repeat.
export function getMainWindowRendererGoneAction(
	details: Electron.RenderProcessGoneDetails,
	context: MainWindowRendererGoneContext,
): MainWindowRendererGoneAction {
	if (context.isQuitting) {
		return 'ignore';
	}
	if (details.reason === 'killed' || context.reloadedRecently) {
		return 'quit';
	}
	if (details.reason === 'clean-exit') {
		return 'ignore';
	}
	return 'reload';
}
