// SPDX-License-Identifier: AGPL-3.0-or-later

import {wrapDesktopLocalUploadURL} from '@app/features/messaging/utils/DesktopResourceUrl';
import {resolveRetryAfterMs} from '@app/features/messaging/utils/RetryAfterUtils';
import {http} from '@app/features/platform/transport/RestTransport';
import {HttpError} from '@app/features/platform/types/EndpointError';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {isAbortError} from '@app/features/platform/utils/PlatformHelpers';
import {ExponentialBackoff} from '@app/features/platform/utils/RetryScheduler';

const logger = new Logger('ChunkedAttachmentUploader');
const MAX_CONCURRENT_PARTS = 4;
const PART_MAX_ATTEMPTS = 8;
const PART_RETRY_MIN_DELAY_MS = 500;
const PART_RETRY_MAX_DELAY_MS = 8000;
const PART_RETRY_HARD_CAP_MS = 30_000;
const PART_STALL_TIMEOUT_MS = 30_000;
const PART_RESPONSE_TIMEOUT_MS = 300_000;

export interface ChunkedUploadPart {
	partNumber: number;
	uploadUrl: string;
}

export interface ChunkedUploadPlan {
	file: File;
	contentType: string;
	partSize: number;
	parts: Array<ChunkedUploadPart>;
}

export interface ChunkedUploadHooks {
	signal: AbortSignal;
	onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}

class PartStalledError extends Error {
	constructor() {
		super('Upload part made no progress');
		this.name = 'PartStalledError';
	}
}

function isTransientError(error: unknown): boolean {
	if (error instanceof PartStalledError) return true;
	if (error instanceof DOMException && error.name === 'TimeoutError') return true;
	if (error instanceof HttpError) {
		const status = error.status;
		if (typeof status !== 'number') return true;
		return status === 408 || status === 425 || status === 429 || status >= 500;
	}
	if (error instanceof Error && error.message === 'Network error during request') return true;
	return false;
}

interface PartAttemptResult {
	partNumber: number;
}

class ConcurrencyGate {
	private active = 0;
	private waiters: Array<() => void> = [];

	constructor(private readonly limit: number) {}

	async acquire(): Promise<void> {
		if (this.active < this.limit) {
			this.active++;
			return;
		}
		await new Promise<void>((resolve) => this.waiters.push(resolve));
		this.active++;
	}

	release(): void {
		this.active--;
		const next = this.waiters.shift();
		if (next) next();
	}
}

function assertChunkedUploadPartEquation(plan: ChunkedUploadPlan): void {
	// Part numbers are 1-indexed and their order is required for
	// completion (AttachmentUploadSchemas), so the plan must satisfy
	// the equation exactly: part numbers are precisely {1..N} and
	// the parts cover the file with no gap and no part past EOF.
	// Deriving a chunk from its array position instead silently
	// assembled a corrupted file whenever the server returned the
	// parts out of order, and a short plan uploaded a truncated
	// file that completion then finalized.
	const {file, partSize, parts} = plan;
	if (parts.length === 0) {
		throw new Error('Chunked upload plan has no parts');
	}
	if (!Number.isSafeInteger(partSize) || partSize < 0 || (file.size > 0 && partSize === 0)) {
		throw new Error(`Chunked upload plan has an invalid part size ${partSize} for a ${file.size}-byte file`);
	}
	const seenPartNumbers = new Set<number>();
	for (const part of parts) {
		if (
			!Number.isSafeInteger(part.partNumber) ||
			part.partNumber < 1 ||
			part.partNumber > parts.length ||
			seenPartNumbers.has(part.partNumber)
		) {
			throw new Error(
				`Chunked upload plan part numbers must be exactly 1..${parts.length}, got ${part.partNumber}`,
			);
		}
		seenPartNumbers.add(part.partNumber);
	}
	if (file.size === 0) {
		if (parts.length !== 1) {
			throw new Error(`Chunked upload plan has ${parts.length} parts for an empty file`);
		}
		return;
	}
	const coveredBytes = parts.length * partSize;
	const bytesBeforeLastPart = (parts.length - 1) * partSize;
	if (file.size > coveredBytes || file.size <= bytesBeforeLastPart) {
		throw new Error(
			`Chunked upload plan of ${parts.length} parts of ${partSize} bytes does not cover a ${file.size}-byte file`,
		);
	}
}

export async function uploadFileInChunks(plan: ChunkedUploadPlan, hooks: ChunkedUploadHooks): Promise<void> {
	assertChunkedUploadPartEquation(plan);
	const {file, contentType, partSize, parts} = plan;
	const {signal, onProgress} = hooks;
	if (signal.aborted) {
		throw new DOMException('Upload aborted', 'AbortError');
	}
	const totalBytes = file.size;
	const loadedBytesByPart = new Array<number>(parts.length).fill(0);
	const reportProgress = () => {
		if (!onProgress) return;
		let sum = 0;
		for (const bytes of loadedBytesByPart) sum += bytes;
		onProgress(Math.min(sum, totalBytes), totalBytes);
	};
	const gate = new ConcurrencyGate(MAX_CONCURRENT_PARTS);
	let firstError: unknown;
	const groupAbort = new AbortController();
	const externalAbortHandler = () => groupAbort.abort();
	if (signal.aborted) {
		groupAbort.abort();
	} else {
		signal.addEventListener('abort', externalAbortHandler, {once: true});
	}
	try {
		await Promise.all(
			parts.map(async (part, index): Promise<PartAttemptResult> => {
				const offset = (part.partNumber - 1) * partSize;
				const end = Math.min(offset + partSize, file.size);
				const chunk = file.slice(offset, end);
				await gate.acquire();
				try {
					if (groupAbort.signal.aborted) {
						throw new DOMException('Upload aborted', 'AbortError');
					}
					const backoff = new ExponentialBackoff({
						minDelay: PART_RETRY_MIN_DELAY_MS,
						maxDelay: PART_RETRY_MAX_DELAY_MS,
					});
					let attempt = 0;
					while (true) {
						attempt++;
						const attemptAbort = new AbortController();
						const abortAttempt = () => attemptAbort.abort();
						groupAbort.signal.addEventListener('abort', abortAttempt, {once: true});
						let stalled = false;
						let stallTimer = 0;
						const armStallTimer = (timeoutMs: number) => {
							window.clearTimeout(stallTimer);
							stallTimer = window.setTimeout(() => {
								stalled = true;
								attemptAbort.abort();
							}, timeoutMs);
						};
						try {
							armStallTimer(PART_STALL_TIMEOUT_MS);
							await http.put(wrapDesktopLocalUploadURL(part.uploadUrl), {
								body: chunk,
								auth: 'none',
								headers: {
									'Content-Type': contentType,
								},
								signal: attemptAbort.signal,
								onProgress: (event) => {
									const loaded = Math.min(chunk.size, event.loaded);
									armStallTimer(loaded < chunk.size ? PART_STALL_TIMEOUT_MS : PART_RESPONSE_TIMEOUT_MS);
									if (loaded > loadedBytesByPart[index]) {
										loadedBytesByPart[index] = loaded;
										reportProgress();
									}
								},
							});
							loadedBytesByPart[index] = chunk.size;
							reportProgress();
							return {partNumber: part.partNumber};
						} catch (caught) {
							const error = stalled && !groupAbort.signal.aborted ? new PartStalledError() : caught;
							if (isAbortError(error)) {
								throw error;
							}
							if (attempt >= PART_MAX_ATTEMPTS || !isTransientError(error)) {
								logger.warn(
									`Part ${part.partNumber} failed after ${attempt} ${attempt === 1 ? 'attempt' : 'attempts'}; giving up`,
									error,
								);
								throw error;
							}
							const backoffDelay = backoff.next();
							const hinted = error instanceof HttpError ? resolveRetryAfterMs(error) : null;
							const retryAfter = hinted === null ? null : Math.min(hinted, PART_RETRY_HARD_CAP_MS);
							const delay = retryAfter !== null ? Math.max(retryAfter, backoffDelay) : backoffDelay;
							logger.debug(
								`Part ${part.partNumber} attempt ${attempt} failed, retrying in ${Math.round(delay)}ms${
									retryAfter !== null ? ' (server hint)' : ''
								}`,
								error,
							);
							loadedBytesByPart[index] = 0;
							reportProgress();
							await sleepOrAbort(delay, groupAbort.signal);
							await waitUntilOnline(groupAbort.signal);
						} finally {
							window.clearTimeout(stallTimer);
							groupAbort.signal.removeEventListener('abort', abortAttempt);
						}
					}
				} catch (error) {
					if (!firstError) {
						firstError = error;
						if (!isAbortError(error)) {
							groupAbort.abort();
						}
					}
					throw error;
				} finally {
					gate.release();
				}
			}),
		);
	} finally {
		signal.removeEventListener('abort', externalAbortHandler);
	}
	if (firstError) {
		throw firstError;
	}
}

function sleepOrAbort(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new DOMException('Upload aborted', 'AbortError'));
			return;
		}
		const timer = window.setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			window.clearTimeout(timer);
			reject(new DOMException('Upload aborted', 'AbortError'));
		};
		signal.addEventListener('abort', onAbort, {once: true});
	});
}

function waitUntilOnline(signal: AbortSignal): Promise<void> {
	if (navigator.onLine) {
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const onOnline = () => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		};
		const onAbort = () => {
			window.removeEventListener('online', onOnline);
			reject(new DOMException('Upload aborted', 'AbortError'));
		};
		window.addEventListener('online', onOnline, {once: true});
		signal.addEventListener('abort', onAbort, {once: true});
	});
}
