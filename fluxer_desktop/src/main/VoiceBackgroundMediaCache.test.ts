// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

let userDataDir = '';
const handlers = new Map<string, (event: unknown, arg: never) => Promise<unknown>>();

vi.mock('electron', () => ({
	app: {getPath: () => userDataDir},
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, arg: never) => Promise<unknown>) => {
			handlers.set(channel, handler);
		},
	},
}));

import {registerVoiceBackgroundMediaCacheHandlers} from './VoiceBackgroundMediaCache';

function write(options: {id: string; mimeType: string; data: ArrayBuffer}): Promise<unknown> {
	return handlers.get('voice-background-media-cache:write')!(null, options as never);
}

function read(id: string): Promise<{dataUrl: string} | null> {
	return handlers.get('voice-background-media-cache:read')!(null, id as never) as Promise<{dataUrl: string} | null>;
}

describe('VoiceBackgroundMediaCache format changes', () => {
	beforeEach(async () => {
		userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxer-bg-cache-'));
		handlers.clear();
		registerVoiceBackgroundMediaCacheHandlers();
	});

	afterEach(async () => {
		await fs.rm(userDataDir, {recursive: true, force: true});
	});

	it('returns the newest format after re-caching the same id as another type', async () => {
		await write({id: 'bg-1', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]).buffer});
		await write({id: 'bg-1', mimeType: 'image/jpeg', data: new Uint8Array([9, 8]).buffer});
		const result = await read('bg-1');
		expect(result?.dataUrl).toBe(`data:image/jpeg;base64,${Buffer.from([9, 8]).toString('base64')}`);
		const files = await fs.readdir(path.join(userDataDir, 'voice-background-media'));
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/\.jpg$/);
	});

	it('ignores an oversize stale file instead of loading it', async () => {
		await write({id: 'bg-2', mimeType: 'image/png', data: new Uint8Array([4, 5]).buffer});
		const cacheDir = path.join(userDataDir, 'voice-background-media');
		const [cached] = await fs.readdir(cacheDir);
		const stalePath = path.join(cacheDir, cached!.replace(/\.png$/, '.jpg'));
		await fs.writeFile(stalePath, Buffer.alloc(10 * 1024 * 1024 + 1));
		const future = new Date(Date.now() + 60_000);
		await fs.utimes(stalePath, future, future);
		const result = await read('bg-2');
		expect(result?.dataUrl).toBe(`data:image/png;base64,${Buffer.from([4, 5]).toString('base64')}`);
	});
});
