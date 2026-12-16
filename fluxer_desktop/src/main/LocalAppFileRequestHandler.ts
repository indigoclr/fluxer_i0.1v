// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import {buildLocalAppCSP} from '@electron/main/LocalAppCSP';
import {
	type DesktopLocalAppFiles,
	type LocalAppBufferedResponseFile,
	type LocalAppFile,
	LocalAppFileResolution,
	type LocalAppResolvedFile,
} from '@electron/main/LocalAppFileResolver';
import {randomLocalAppCSPNonce, rewriteLocalAppIndexHTML} from '@electron/main/LocalAppIndexHTML';
import {
	rewriteLocalAppStaticMetadata,
	shouldRewriteLocalAppStaticMetadata,
} from '@electron/main/LocalAppStaticMetadata';
import {t} from '@electron/main/MainI18n';
import {HttpStatus, MimeType} from '@fluxer/constants/src/HttpConstants';

export const LOCAL_APP_REWRITTEN_FILE_MAX_BYTES = 4 * 1024 * 1024;

const GET_METHOD = 'GET';
const HEAD_METHOD = 'HEAD';
const TEXT_CONTENT_TYPE = `${MimeType.PLAIN}; charset=utf-8`;
const TEXT_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({'Content-Type': TEXT_CONTENT_TYPE});
const METHOD_NOT_ALLOWED_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	Allow: `${GET_METHOD}, ${HEAD_METHOD}`,
	'Content-Type': TEXT_CONTENT_TYPE,
});

export interface LocalAppIndexContext {
	readonly prebootTheme: string | null;
	readonly productName: string | null;
	readonly bootStateExpectedFor: (declaredFormat: string | null) => boolean;
	readonly bootStatePrewarmed: () => Promise<void>;
	readonly bootSession: () => Promise<boolean | null>;
	readonly instanceOrigins?: ReadonlyArray<string>;
}

interface LocalAppFileRequestLogger {
	readonly info?: (...args: Array<unknown>) => void;
	readonly warn: (...args: Array<unknown>) => void;
	readonly error: (...args: Array<unknown>) => void;
}

// A document (index) request is the one whose response gates the
// renderer entry stage. 2026.1216.54 arm64 never printed entry, so
// receipt, the boot-state/session waits inside the index response,
// and the response status/duration are all recorded: a missing
// receipt means navigation never reached the protocol, a receipt
// without a response names the wait that never settled.
function isDocumentRequest(request: Request): boolean {
	if (request.mode === 'navigate' || request.destination === 'document') return true;
	try {
		const {pathname} = new URL(request.url);
		return pathname === '/' || pathname.endsWith('/index.html');
	} catch {
		return false;
	}
}

interface DesktopLocalAppFileRequestHandlerDependencies {
	readonly files: DesktopLocalAppFiles;
	readonly indexContext: () => LocalAppIndexContext;
	readonly logger: LocalAppFileRequestLogger;
	// Startup-proof mode records every asset request: 2026.1216.55
	// arm64 served the index and finished loading, yet the renderer
	// entry stage never printed, and asset requests were unrecorded,
	// so a failed chunk fetch could not be told from a chunk that
	// never evaluated. Outside proof mode only NOT_FOUND warns.
	readonly proofMode?: () => boolean;
}

function defaultProofMode(): boolean {
	return (process.env.FLUXER_STARTUP_PROOF_FILE ?? '') !== '';
}

function requestPath(request: Request): string {
	try {
		return new URL(request.url).pathname;
	} catch {
		return request.url;
	}
}

interface ResolvedLocalAppFileRequest {
	readonly request: Request;
	readonly resolved: LocalAppFile;
	readonly signal: AbortSignal;
}

interface RewrittenLocalAppFileRequest {
	readonly request: Request;
	readonly headers: Headers;
	readonly file: LocalAppBufferedResponseFile;
}

export class DesktopLocalAppFileRequestHandler {
	private readonly files: DesktopLocalAppFiles;
	private readonly indexContext: () => LocalAppIndexContext;
	private readonly logger: LocalAppFileRequestLogger;
	private readonly proofMode: () => boolean;

	constructor(dependencies: DesktopLocalAppFileRequestHandlerDependencies) {
		this.files = dependencies.files;
		this.indexContext = dependencies.indexContext;
		this.logger = dependencies.logger;
		this.proofMode = dependencies.proofMode ?? defaultProofMode;
	}

	async handle(request: Request, signal: AbortSignal): Promise<Response> {
		const documentRequest = isDocumentRequest(request);
		const receivedAt = Date.now();
		if (documentRequest) {
			this.logger.info?.('[local-app-index] request received', {
				method: request.method,
				url: request.url,
				mode: request.mode,
				destination: request.destination,
			});
		}
		try {
			const response = await this.handleRequest(request, signal);
			if (!documentRequest && this.proofMode()) {
				this.logger.info?.('[local-app-asset] response', {
					method: request.method,
					path: requestPath(request),
					destination: request.destination,
					status: response.status,
					durationMs: Date.now() - receivedAt,
				});
			}
			if (documentRequest) {
				this.logger.info?.('[local-app-index] response', {
					method: request.method,
					url: request.url,
					status: response.status,
					durationMs: Date.now() - receivedAt,
				});
			}
			return response;
		} catch (error) {
			if (!documentRequest && this.proofMode()) {
				this.logger.error('[local-app-asset] request failed', {
					method: request.method,
					path: requestPath(request),
					destination: request.destination,
					durationMs: Date.now() - receivedAt,
					aborted: signal.aborted,
					error,
				});
			}
			if (documentRequest) {
				this.logger.error('[local-app-index] request failed', {
					method: request.method,
					url: request.url,
					durationMs: Date.now() - receivedAt,
					aborted: signal.aborted,
					error,
				});
			}
			throw error;
		}
	}

	private async handleRequest(request: Request, signal: AbortSignal): Promise<Response> {
		signal.throwIfAborted();
		if (request.method !== GET_METHOD && request.method !== HEAD_METHOD) {
			return new Response('Method not allowed', {
				status: HttpStatus.METHOD_NOT_ALLOWED,
				headers: METHOD_NOT_ALLOWED_HEADERS,
			});
		}
		let resolved: LocalAppResolvedFile;
		try {
			resolved = await this.files.resolve(request.url);
		} catch (error) {
			this.logger.error('Failed to resolve a local app renderer request', error);
			return new Response(t('desktop.localApp.rendererUnavailable'), {
				status: HttpStatus.SERVICE_UNAVAILABLE,
				headers: TEXT_RESPONSE_HEADERS,
			});
		}
		signal.throwIfAborted();
		if (resolved.type === LocalAppFileResolution.BLOCKED) {
			this.logger.warn('Rejected a local app renderer request', resolved.reason);
			return notFoundResponse();
		}
		if (resolved.type === LocalAppFileResolution.NOT_FOUND) {
			// Always warn, proof mode or not: a missing chunk is a
			// renderer that can never reach its entry stage, and it
			// must not be silent in the main log.
			this.logger.warn('[local-app-asset] not found', {
				method: request.method,
				path: requestPath(request),
				destination: request.destination,
			});
			return notFoundResponse();
		}
		try {
			return await this.serveFile({request, resolved, signal});
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			this.logger.error('Failed to read a local app renderer file', error);
			return new Response(t('desktop.localApp.rendererFileUnavailable'), {
				status: HttpStatus.INTERNAL_SERVER_ERROR,
				headers: TEXT_RESPONSE_HEADERS,
			});
		}
	}

	private async serveFile({request, resolved, signal}: ResolvedLocalAppFileRequest): Promise<Response> {
		const fileName = path.basename(resolved.filePath);
		const staticMetadata = shouldRewriteLocalAppStaticMetadata(fileName);
		const index = this.files.isIndexFile(resolved.filePath);
		const headers = new Headers({
			'Cache-Control': resolved.cacheControl,
			'Content-Type': resolved.contentType,
		});
		if (!staticMetadata && !index) {
			headers.set('Content-Length', String(resolved.size));
			if (request.method === HEAD_METHOD) {
				return new Response(null, {status: HttpStatus.OK, headers});
			}
			const body = await this.files.openStream(resolved.filePath, resolved.size, signal);
			return new Response(body, {status: HttpStatus.OK, headers});
		}
		const file = await this.files.readForResponse(resolved.filePath, LOCAL_APP_REWRITTEN_FILE_MAX_BYTES, signal);
		try {
			if (index) {
				return await this.buildIndexResponse({request, headers, file});
			}
			return buildRewrittenResponse(
				request,
				headers,
				file,
				rewriteLocalAppStaticMetadata(fileName, file.contents.toString('utf8')),
			);
		} finally {
			file.release();
		}
	}

	private async buildIndexResponse({request, headers, file}: RewrittenLocalAppFileRequest): Promise<Response> {
		const context = this.indexContext();
		// Each wait is recorded as it settles: Promise.all alone
		// cannot name which of bootStatePrewarmed / bootSession is
		// still pending when the index response never arrives.
		const waitStartedAt = Date.now();
		const bootStatePrewarmed = context.bootStatePrewarmed().then(() => {
			this.logger.info?.('[local-app-index] bootStatePrewarmed settled', {
				durationMs: Date.now() - waitStartedAt,
			});
		});
		const bootSessionWait = context.bootSession().then((bootSession) => {
			this.logger.info?.('[local-app-index] bootSession settled', {
				durationMs: Date.now() - waitStartedAt,
				bootSession,
			});
			return bootSession;
		});
		const [, bootSession] = await Promise.all([bootStatePrewarmed, bootSessionWait]);
		const nonce = randomLocalAppCSPNonce();
		const html = rewriteLocalAppIndexHTML({
			html: file.contents.toString('utf8'),
			nonce,
			prebootTheme: context.prebootTheme,
			productName: context.productName,
			bootStateExpectedFor: context.bootStateExpectedFor,
			bootSession,
			startupDiagnostics: this.proofMode(),
		});
		headers.set('Content-Security-Policy', buildLocalAppCSP({nonce, instanceOrigins: context.instanceOrigins}));
		return buildRewrittenResponse(request, headers, file, html);
	}
}

function buildRewrittenResponse(
	request: Request,
	headers: Headers,
	file: LocalAppBufferedResponseFile,
	body: string,
): Response {
	const prepared = file.prepareResponseBody(body, request.method !== HEAD_METHOD);
	headers.set('Content-Length', String(prepared.byteLength));
	return new Response(prepared.body, {status: HttpStatus.OK, headers});
}

function notFoundResponse(): Response {
	return new Response(t('desktop.localApp.notFound'), {status: HttpStatus.NOT_FOUND, headers: TEXT_RESPONSE_HEADERS});
}
