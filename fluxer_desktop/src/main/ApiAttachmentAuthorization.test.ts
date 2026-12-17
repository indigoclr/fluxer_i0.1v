// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {ApiAttachmentAuthorization} from './ApiAttachmentAuthorization';

const ATTACHMENT_URL = 'https://api.example.com/v1/channels/123/attachments/456/file.png';

function headersFor(auth: ApiAttachmentAuthorization, webContentsId: number): Record<string, string> {
	return auth.applyRequestHeaders({topFrameWebContentsId: webContentsId, method: 'GET', url: ATTACHMENT_URL}, {});
}

describe('ApiAttachmentAuthorization child windows', () => {
	it('authorizes a linked child through its parent grant', () => {
		const auth = new ApiAttachmentAuthorization();
		expect(auth.grant(1, 'https://api.example.com', 'token-a')).toBe(true);
		auth.linkChildWindow(2, 1);
		expect(headersFor(auth, 2)).toEqual({Authorization: 'token-a'});
	});

	it('does not resurrect a stale child link when the parent is re-granted after revoke', () => {
		const auth = new ApiAttachmentAuthorization();
		auth.grant(1, 'https://api.example.com', 'token-a');
		auth.linkChildWindow(2, 1);
		expect(headersFor(auth, 2)).toEqual({Authorization: 'token-a'});
		// Parent document goes away, then a new document in the same
		// webContents grants again. The old child was not created by
		// the new document and must not inherit its token.
		auth.revoke(1);
		auth.grant(1, 'https://api.example.com', 'token-b');
		expect(headersFor(auth, 1)).toEqual({Authorization: 'token-b'});
		expect(headersFor(auth, 2)).toEqual({});
		expect(auth.hasGrantFor(2)).toBe(false);
	});

	it('keeps other parents\u2019 child links intact on revoke', () => {
		const auth = new ApiAttachmentAuthorization();
		auth.grant(1, 'https://api.example.com', 'token-a');
		auth.grant(3, 'https://api.example.com', 'token-c');
		auth.linkChildWindow(2, 1);
		auth.linkChildWindow(4, 3);
		auth.revoke(1);
		expect(headersFor(auth, 4)).toEqual({Authorization: 'token-c'});
	});
});
