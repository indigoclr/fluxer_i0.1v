// SPDX-License-Identifier: AGPL-3.0-or-later

import {beforeEach, describe, expect, it, vi} from 'vitest';

const downloadFile = vi.fn();

vi.mock('electron', () => ({
	ipcMain: {handle: vi.fn(), on: vi.fn()},
	shell: {openPath: vi.fn(), showItemInFolder: vi.fn()},
}));
vi.mock('@electron/main/FileDownloads', () => ({
	downloadFile: (...args: Array<unknown>) => downloadFile(...args),
}));
vi.mock('@electron/main/PrivilegedRendererDocuments', () => ({
	isPrivilegedRendererDocumentSender: () => true,
	requirePrivilegedRendererDocumentSender: () => undefined,
}));

import {downloadTrackedFile} from './TrackedDownloads';

function fakeOwner(): never {
	return {
		isDestroyed: () => false,
		send: vi.fn(),
		once: vi.fn(),
	} as never;
}

describe('downloadTrackedFile concurrency bounds', () => {
	beforeEach(() => {
		downloadFile.mockReset();
	});

	it('rejects a second in-progress download to the same path', async () => {
		let release!: () => void;
		downloadFile.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		const owner = fakeOwner();
		const first = downloadTrackedFile(owner, 'https://example.com/a.bin', '/tmp/fluxer-dl-same.bin', null);
		await expect(
			downloadTrackedFile(owner, 'https://example.com/b.bin', '/tmp/fluxer-dl-same.bin', null),
		).rejects.toThrow('already in progress');
		expect(downloadFile).toHaveBeenCalledTimes(1);
		release();
		await expect(first).resolves.toBe('completed');
		// Once finished, the same path may be downloaded again.
		downloadFile.mockResolvedValue(undefined);
		await expect(
			downloadTrackedFile(owner, 'https://example.com/b.bin', '/tmp/fluxer-dl-same.bin', null),
		).resolves.toBe('completed');
	});

	it('bounds the number of simultaneous downloads', async () => {
		const releases: Array<() => void> = [];
		downloadFile.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releases.push(resolve);
				}),
		);
		const owner = fakeOwner();
		const pending = Array.from({length: 10}, (_unused, index) =>
			downloadTrackedFile(owner, 'https://example.com/a.bin', `/tmp/fluxer-dl-cap-${index}.bin`, null),
		);
		await expect(
			downloadTrackedFile(owner, 'https://example.com/a.bin', '/tmp/fluxer-dl-cap-overflow.bin', null),
		).rejects.toThrow('Too many downloads');
		expect(downloadFile).toHaveBeenCalledTimes(10);
		for (const release of releases) release();
		await expect(Promise.all(pending)).resolves.toEqual(Array(10).fill('completed'));
	});
});
