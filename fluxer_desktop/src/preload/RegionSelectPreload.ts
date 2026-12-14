// SPDX-License-Identifier: AGPL-3.0-or-later

import {contextBridge, ipcRenderer} from 'electron';

/**
 * Minimal bridge for the screenshot-style region overlay. It can only
 * report the finished rectangle (DIP, display-relative) or a cancel;
 * the main process validates the sender window and the numbers.
 */
contextBridge.exposeInMainWorld('fluxerRegionSelect', {
	complete(rect: unknown): void {
		ipcRenderer.send('fluxer-studio:region-select-complete', rect);
	},
	cancel(): void {
		ipcRenderer.send('fluxer-studio:region-select-cancel');
	},
});
