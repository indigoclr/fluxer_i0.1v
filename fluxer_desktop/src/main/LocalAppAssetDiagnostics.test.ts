// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/main/MainI18n', () => ({t: (key: string) => key}));

import {DesktopLocalAppFileRequestHandler} from '@electron/main/LocalAppFileRequestHandler';
import {LocalAppFileResolution} from '@electron/main/LocalAppFileResolver';
import {rewriteLocalAppIndexHTML} from '@electron/main/LocalAppIndexHTML';

function makeHandler(proofMode: boolean, resolved: unknown) {
	const logger = {info: vi.fn(), warn: vi.fn(), error: vi.fn()};
	const handler = new DesktopLocalAppFileRequestHandler({
		files: {
			resolve: async () => resolved,
			isIndexFile: () => false,
			openStream: async () => new ReadableStream(),
			readForResponse: async () => {
				throw new Error('unused');
			},
		} as never,
		indexContext: () => {
			throw new Error('unused');
		},
		logger,
		proofMode: () => proofMode,
	});
	return {handler, logger};
}

const notFound = {type: LocalAppFileResolution.NOT_FOUND};
const file = {
	type: LocalAppFileResolution.FILE,
	filePath: '/renderer/chunk.js',
	size: 3,
	cacheControl: 'no-cache',
	contentType: 'text/javascript',
};

describe('local app asset diagnostics', () => {
	it('warns on NOT_FOUND even outside proof mode', async () => {
		const {handler, logger} = makeHandler(false, notFound);
		const response = await handler.handle(
			new Request('fluxer-app://app/assets/chunk.js'),
			new AbortController().signal,
		);
		expect(response.status).toBe(404);
		expect(logger.warn).toHaveBeenCalledWith(
			'[local-app-asset] not found',
			expect.objectContaining({path: '/assets/chunk.js'}),
		);
		expect(logger.info).not.toHaveBeenCalled();
	});

	it('records every asset response in proof mode', async () => {
		const {handler, logger} = makeHandler(true, file);
		const response = await handler.handle(
			new Request('fluxer-app://app/assets/chunk.js'),
			new AbortController().signal,
		);
		expect(response.status).toBe(200);
		expect(logger.info).toHaveBeenCalledWith(
			'[local-app-asset] response',
			expect.objectContaining({path: '/assets/chunk.js', status: 200}),
		);
	});

	it('does not record asset responses outside proof mode', async () => {
		const {handler, logger} = makeHandler(false, file);
		await handler.handle(new Request('fluxer-app://app/assets/chunk.js'), new AbortController().signal);
		expect(logger.info).not.toHaveBeenCalled();
	});
});

describe('startup diagnostics inline marker', () => {
	const html = '<html><head><title>Fluxer</title></head><body></body></html>';
	const base = {
		html,
		nonce: 'abc123',
		prebootTheme: null,
		productName: null,
		bootStateExpectedFor: () => false,
		bootSession: null,
	};

	it('stamps the pre-bundle marker with the CSP nonce in proof mode', () => {
		const out = rewriteLocalAppIndexHTML({...base, startupDiagnostics: true});
		expect(out).toContain('<script nonce="abc123">');
		expect(out).toContain("[startup-stage] inline-pre-bundle");
		expect(out).toContain('unhandledrejection');
		expect(out.indexOf('inline-pre-bundle')).toBeLessThan(out.indexOf('<title>'));
	});

	it('leaves the index untouched outside proof mode', () => {
		const out = rewriteLocalAppIndexHTML(base);
		expect(out).not.toContain('inline-pre-bundle');
	});
});
