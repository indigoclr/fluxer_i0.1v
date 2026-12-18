// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {putMock} = vi.hoisted(() => ({putMock: vi.fn()}));

vi.mock('@app/features/platform/transport/RestTransport', () => ({
	http: {put: putMock},
}));
vi.mock('@app/features/messaging/utils/DesktopResourceUrl', () => ({
	wrapDesktopLocalUploadURL: (url: string) => url,
}));
vi.mock('@app/features/messaging/utils/RetryAfterUtils', () => ({
	resolveRetryAfterMs: () => null,
}));
vi.mock('@app/features/platform/types/EndpointError', () => ({
	HttpError: class HttpError extends Error {
		status: number | undefined;
	},
}));
vi.mock('@app/features/platform/utils/AppLogger', () => ({
	Logger: class Logger {
		debug(): void {}
		warn(): void {}
	},
}));
vi.mock('@app/features/platform/utils/PlatformHelpers', () => ({
	isAbortError: (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
}));
vi.mock('@app/features/platform/utils/RetryScheduler', () => ({
	ExponentialBackoff: class ExponentialBackoff {
		next(): number {
			return 0;
		}
	},
}));

import {uploadFileInChunks} from './ChunkedAttachmentUploader';

describe('uploadFileInChunks part equation', () => {
	beforeEach(() => {
		putMock.mockReset();
		putMock.mockResolvedValue(undefined);
		vi.stubGlobal('window', globalThis);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('uploads each chunk to the URL of its own part number, not its array position', async () => {
		const bodies = new Map<string, string>();
		putMock.mockImplementation(async (url: string, options: {body: Blob}) => {
			bodies.set(url, await options.body.text());
		});
		await uploadFileInChunks(
			{
				file: new File(['abcdefghij'], 'x.bin'),
				contentType: 'application/octet-stream',
				partSize: 4,
				parts: [
					{partNumber: 3, uploadUrl: 'https://uploads.example.test/part-3'},
					{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1'},
					{partNumber: 2, uploadUrl: 'https://uploads.example.test/part-2'},
				],
			},
			{signal: new AbortController().signal},
		);
		expect(bodies.get('https://uploads.example.test/part-1')).toBe('abcd');
		expect(bodies.get('https://uploads.example.test/part-2')).toBe('efgh');
		expect(bodies.get('https://uploads.example.test/part-3')).toBe('ij');
	});

	it('rejects duplicate part numbers before uploading anything', async () => {
		await expect(
			uploadFileInChunks(
				{
					file: new File(['abcdefgh'], 'x.bin'),
					contentType: 'application/octet-stream',
					partSize: 4,
					parts: [
						{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1a'},
						{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1b'},
					],
				},
				{signal: new AbortController().signal},
			),
		).rejects.toThrow(/part/i);
		expect(putMock).not.toHaveBeenCalled();
	});

	it('rejects a plan whose parts do not cover the whole file', async () => {
		await expect(
			uploadFileInChunks(
				{
					file: new File(['abcdefghij'], 'x.bin'),
					contentType: 'application/octet-stream',
					partSize: 4,
					parts: [
						{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1'},
						{partNumber: 2, uploadUrl: 'https://uploads.example.test/part-2'},
					],
				},
				{signal: new AbortController().signal},
			),
		).rejects.toThrow(/part/i);
		expect(putMock).not.toHaveBeenCalled();
	});

	it('rejects a plan with a part beyond end of file', async () => {
		await expect(
			uploadFileInChunks(
				{
					file: new File(['abcdefgh'], 'x.bin'),
					contentType: 'application/octet-stream',
					partSize: 4,
					parts: [
						{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1'},
						{partNumber: 2, uploadUrl: 'https://uploads.example.test/part-2'},
						{partNumber: 3, uploadUrl: 'https://uploads.example.test/part-3'},
					],
				},
				{signal: new AbortController().signal},
			),
		).rejects.toThrow(/part/i);
		expect(putMock).not.toHaveBeenCalled();
	});

	it('still uploads an empty single-part file', async () => {
		await uploadFileInChunks(
			{
				file: new File([], 'empty.bin'),
				contentType: 'application/octet-stream',
				partSize: 0,
				parts: [{partNumber: 1, uploadUrl: 'https://uploads.example.test/part-1'}],
			},
			{signal: new AbortController().signal},
		);
		expect(putMock).toHaveBeenCalledTimes(1);
	});
});
