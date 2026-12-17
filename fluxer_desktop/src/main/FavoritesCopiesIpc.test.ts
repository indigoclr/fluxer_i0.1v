// SPDX-License-Identifier: AGPL-3.0-or-later

import {EventEmitter} from 'node:events';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

class FakeChild extends EventEmitter {
	public readonly stdout = new EventEmitter();
	public readonly stderr = new EventEmitter();
	public readonly postMessage = vi.fn();
}

const handlers = new Map<string, (event: unknown, value: unknown) => Promise<unknown>>();
let child: FakeChild | null = null;

vi.mock('electron', () => ({
	app: {getPath: () => '/tmp', on: vi.fn()},
	BrowserWindow: {getAllWindows: () => [], fromWebContents: () => null},
	dialog: {showOpenDialog: async () => ({canceled: true, filePaths: []})},
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, value: unknown) => Promise<unknown>) => {
			handlers.set(channel, handler);
		},
		on: vi.fn(),
	},
	shell: {openPath: async () => '', showItemInFolder: vi.fn()},
	utilityProcess: {
		fork: () => {
			child = new FakeChild();
			return child;
		},
	},
}));
vi.mock('electron-log', () => ({default: {info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn()}}));
vi.mock('@electron/main/DesktopDistributionPath', () => ({getDesktopDistributionPath: () => '/tmp/copier.cjs'}));
vi.mock('@electron/main/PrivilegedRendererDocuments', () => ({
	isPrivilegedRendererDocumentSender: () => true,
	requirePrivilegedRendererDocumentSender: () => undefined,
}));

import {favoritesCopiesStatusWaiterCountForTests, registerFavoritesCopiesHandlers} from './FavoritesCopiesIpc';

describe('FavoritesCopiesIpc status waiters', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('removes timed-out status waiters instead of retaining them forever', async () => {
		registerFavoritesCopiesHandlers();
		const configure = [...handlers.entries()].find(([channel]) => channel.includes('configure'))?.[1];
		expect(configure).toBeDefined();
		// Child never posts a status: each configure times out.
		for (let index = 0; index < 5; index++) {
			const waiting = configure!({}, {accountId: '123', enabled: true, folder: '/tmp/favorites'});
			await vi.advanceTimersByTimeAsync(30_000);
			await waiting;
		}
		expect(child).not.toBeNull();
		expect(favoritesCopiesStatusWaiterCountForTests()).toBe(0);
	});
});
