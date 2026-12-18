// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type CopierConfig, type CopierOutbound, FavoritesCopier} from './FavoritesCopierMain';

const item = {
	id: 'fav-1',
	kind: 'image' as const,
	name: 'pic',
	tags: [],
	alt_text: null,
	file: 'files/pic.png',
	sha256: null,
	size: null,
	width: null,
	height: null,
	duration: null,
	content_type: 'image/png',
	url: 'https://example.invalid/pic.png',
	source: {
		channel_id: null,
		message_id: null,
		attachment_id: null,
		embed_index: null,
		provider: null,
		slug: null,
		url: null,
	},
	send_as: 'attachment' as const,
	favorited_at: '2026-12-17T00:00:00.000Z',
};

describe('FavoritesCopier reconfigure during an in-flight copy', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	// Inner waits 1 s + 5 s: the 5 s wait alone equals the
	// default 5 s test timeout, so the outer budget is
	// explicit and larger than every inner budget.
	it('requeues an item whose copy was discarded by a same-folder reconfigure', {timeout: 15_000}, async () => {
		const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'favorites-copier-'));
		try {
			let releaseFirstFetch: (() => void) | null = null;
			let fetchCount = 0;
			vi.stubGlobal('fetch', () => {
				fetchCount += 1;
				if (fetchCount === 1) {
					return new Promise<Response>((resolve) => {
						releaseFirstFetch = () => resolve(new Response('first'));
					});
				}
				return Promise.resolve(new Response('second'));
			});
			const sent: Array<CopierOutbound> = [];
			const copier = new FavoritesCopier((message) => sent.push(message));
			const config: CopierConfig = {
				accountId: 'account-1',
				enabled: true,
				folder,
				createFolder: true,
				paused: false,
			};
			await copier.handle({type: 'configure', config});
			await copier.handle({type: 'sync', items: [{item, fetchUrl: item.url}]});
			await vi.waitFor(() => expect(fetchCount).toBe(1));
			// Same folder/account (e.g. retry or a settings save): bumps the
			// generation while the copy is in flight, so its result is discarded.
			await copier.handle({type: 'configure', config});
			releaseFirstFetch!();
			await vi.waitFor(() => expect(copier.status().localIds).toContain('fav-1'), {timeout: 5_000});
			expect(fetchCount).toBe(2);
			expect(await fs.readFile(path.join(folder, 'files', 'pic.png'), 'utf8')).toBe('second');
		} finally {
			await fs.rm(folder, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
		}
	});

	it('counts an unsafe-path terminal failure in batch done', async () => {
		const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'favorites-copier-'));
		try {
			vi.stubGlobal('fetch', () => Promise.resolve(new Response('bytes')));
			const copier = new FavoritesCopier(() => undefined);
			await copier.handle({
				type: 'configure',
				config: {accountId: 'account-1', enabled: true, folder, createFolder: true, paused: false},
			});
			// file without the files/ prefix is rejected by
			// safeRelativePath: terminal failed, never fetched.
			// done + queue + active must still equal total.
			await copier.handle({type: 'sync', items: [{item: {...item, file: 'pic.png'}, fetchUrl: item.url}]});
			await vi.waitFor(() => expect(copier.status().failedIds).toContain('fav-1'), {timeout: 5_000});
			expect(copier.status().done).toBe(1);
			expect(copier.status().total).toBe(1);
		} finally {
			await fs.rm(folder, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
		}
	});
});
