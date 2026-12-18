// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({get: vi.fn()}));

vi.mock('@app/features/messaging/utils/ApiAttachmentUrl', () => ({
	apiAttachmentRequestPath: () => '/channels/1/attachments/2/file.png',
	isApiAttachmentUrl: () => true,
	withoutAttachmentToken: (url: string) => url,
}));
vi.mock('@app/features/messaging/utils/DesktopLocalResourceTarget', () => ({
	unwrapDesktopLocalResourceURL: (url: string) => url,
}));
vi.mock('@app/features/platform/transport/RestTransport', () => ({
	http: {get: mocks.get},
}));

import ApiAttachmentMedia from './ApiAttachmentMedia';

describe('ApiAttachmentMedia notify exception', () => {
	afterEach(() => {
		ApiAttachmentMedia.reset();
		vi.unstubAllGlobals();
	});

	it('a throwing listener neither fails a ready load nor starves other listeners', async () => {
		mocks.get.mockResolvedValue({body: new Blob(['x'])});
		vi.stubGlobal('URL', {
			...URL,
			createObjectURL: () => 'blob:test',
			revokeObjectURL: () => undefined,
		});
		const good = vi.fn();
		const offBad = ApiAttachmentMedia.subscribe(() => {
			throw new Error('listener blew up');
		});
		const offGood = ApiAttachmentMedia.subscribe(good);
		const release = ApiAttachmentMedia.retain('https://api.example/file.png');
		await vi.waitFor(() => expect(ApiAttachmentMedia.read('https://api.example/file.png').status).toBe('ready'));
		expect(good).toHaveBeenCalled();
		offBad();
		offGood();
		release();
	});
});
