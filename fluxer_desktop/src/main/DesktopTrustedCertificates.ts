// SPDX-License-Identifier: AGPL-3.0-or-later

import {X509Certificate} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {createChildLogger} from '@electron/common/Logger';
import {readWindowsIntermediateStoreRoots} from '@electron/main/GatewaySocketNativeBoundary';

declare const __FLUXER_CERTIFICATE_WORKER_SOURCE__: string;

const logger = createChildLogger('DesktopTrustedCertificates');

interface DesktopCertificates {
	readonly trusted: ReadonlyArray<string>;
	readonly gateway: ReadonlyArray<string>;
	readonly platformAnchors: ReadonlyArray<string>;
}

type CertificateStores = Pick<DesktopCertificates, 'trusted' | 'platformAnchors'>;

interface CertificateStoreRead {
	readonly stores: CertificateStores;
	/** False when the worker timed out, failed or answered malformed
	 * data: callers proceed without its certificates (Node's default
	 * roots still apply), but the failure is not cached forever. */
	readonly ok: boolean;
}

const EMPTY_CERTIFICATES: DesktopCertificates = {trusted: [], gateway: [], platformAnchors: []};
const FAILED_READ: CertificateStoreRead = {stores: EMPTY_CERTIFICATES, ok: false};
// The worker reads the OS store plus, on Linux, distro anchor files
// with synchronous fs calls. A hung store or filesystem (blocked
// tls.getCACertificates, a FIFO bundle, a dead NFS anchor directory)
// must never wedge every caller awaiting certificates: bound the
// read, terminate the worker and continue without its certificates.
const CERTIFICATE_WORKER_TIMEOUT_MS = 15_000;
const CERTIFICATE_WORKER_TERMINATE_TIMEOUT_MS = 2_000;
const TRUST_REREAD_INTERVAL_MS = 10_000;

let certificateStores: Promise<CertificateStoreRead> | null = null;
let certificates: Promise<DesktopCertificates> | null = null;
let storesRetryAt = 0;
let lastForgotten = 0;
let closing = false;

interface ActiveCertificateRead {
	readonly worker: Worker;
	readonly finish: (read: CertificateStoreRead) => void;
	termination: Promise<number> | null;
}

let activeRead: ActiveCertificateRead | null = null;

function isStringArray(value: unknown): value is ReadonlyArray<string> {
	return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** A failed read may be retried once the reread interval passes, so
 * a transient store failure does not lose locally trusted CAs until
 * restart, while immediate callers share the bounded failure instead
 * of each waiting out a fresh worker timeout. */
function resetFailedReadIfRetryDue(): void {
	if (activeRead !== null || storesRetryAt === 0 || Date.now() < storesRetryAt) return;
	certificateStores = null;
	certificates = null;
	storesRetryAt = 0;
}

function readCertificateStores(): Promise<CertificateStoreRead> {
	if (closing) return Promise.resolve(FAILED_READ);
	resetFailedReadIfRetryDue();
	certificateStores ??= new Promise((resolve) => {
		let settled = false;
		let worker: Worker | null = null;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = (read: CertificateStoreRead): void => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			storesRetryAt = read.ok ? 0 : Date.now() + TRUST_REREAD_INTERVAL_MS;
			if (worker !== null) {
				if (activeRead?.worker === worker) {
					// Terminate even after a successful answer: the
					// worker has nothing left to do, and a thread
					// that fails to exit on its own must not linger
					// as an orphan no cleanup can reach.
					activeRead.termination = worker.terminate().catch(() => 0);
					activeRead = null;
				} else {
					void worker.terminate().catch(() => undefined);
				}
			}
			resolve(read);
		};

		try {
			worker = new Worker(__FLUXER_CERTIFICATE_WORKER_SOURCE__, {eval: true});
		} catch (error) {
			logger.warn('Could not start the certificate store reader, continuing without its certificates', error);
			finish(FAILED_READ);
			return;
		}
		activeRead = {worker, finish, termination: null};
		timer = setTimeout(() => {
			logger.warn('The certificate store reader timed out, continuing without its certificates', {
				timeoutMs: CERTIFICATE_WORKER_TIMEOUT_MS,
			});
			finish(FAILED_READ);
		}, CERTIFICATE_WORKER_TIMEOUT_MS);
		timer.unref();
		worker.on('message', (message: unknown) => {
			if (typeof message !== 'object' || message === null) return;
			const {type, store, error, trusted, platformAnchors} = message as Record<string, unknown>;
			if (type === 'warning') {
				logger.warn('Could not read a certificate store, continuing without it', {store, error});
			} else if (type === 'certificates') {
				if (isStringArray(trusted) && isStringArray(platformAnchors)) {
					finish({stores: {trusted, platformAnchors}, ok: true});
				} else {
					logger.warn('The certificate store reader answered malformed data, continuing without it');
					finish(FAILED_READ);
				}
			}
		});
		worker.once('error', (error) => {
			logger.warn('The certificate store reader failed, continuing without its certificates', error);
			finish(FAILED_READ);
		});
		worker.once('exit', (code) => {
			if (!settled) {
				logger.warn('The certificate store reader exited before answering, continuing without it', {code});
			}
			finish(FAILED_READ);
		});
		worker.unref();
	});
	return certificateStores;
}

function readCertificates(): Promise<DesktopCertificates> {
	if (closing) return Promise.resolve(EMPTY_CERTIFICATES);
	resetFailedReadIfRetryDue();
	certificates ??= readCertificateStores().then(({stores, ok}) => {
		if (closing || !ok) {
			return EMPTY_CERTIFICATES;
		}
		let platformAnchors = stores.platformAnchors;
		if (process.platform === 'win32') {
			try {
				platformAnchors = readWindowsIntermediateStoreRoots().flatMap((anchor) => {
					try {
						return [new X509Certificate(anchor).toString()];
					} catch {
						return [];
					}
				});
			} catch (error) {
				logger.warn('Could not read the Windows intermediate store, continuing without it', error);
				platformAnchors = [];
			}
		}
		return {
			trusted: stores.trusted,
			gateway: [...new Set([...stores.trusted, ...platformAnchors])],
			platformAnchors,
		};
	});
	return certificates;
}

export function forgetDesktopTrustedCertificates(): boolean {
	if (
		closing ||
		(certificates === null && certificateStores === null) ||
		Date.now() - lastForgotten < TRUST_REREAD_INTERVAL_MS
	) {
		return false;
	}
	lastForgotten = Date.now();
	// Settle and terminate an in-flight read instead of orphaning
	// its worker: waiters proceed without certificates and the next
	// read starts exactly one fresh worker.
	activeRead?.finish(FAILED_READ);
	certificateStores = null;
	certificates = null;
	storesRetryAt = 0;
	return true;
}

export function prewarmSystemCertificateStore(): void {
	void readCertificateStores();
}

export async function resolveDesktopTrustedCertificates(): Promise<ReadonlyArray<string>> {
	return (await readCertificates()).trusted;
}

export async function resolveDesktopGatewayTrustedCertificates(): Promise<ReadonlyArray<string>> {
	return (await readCertificates()).gateway;
}

export async function resolveDesktopPlatformTrustAnchors(): Promise<ReadonlyArray<string>> {
	return (await readCertificates()).platformAnchors;
}

export async function cleanupDesktopTrustedCertificates(): Promise<void> {
	closing = true;
	const active = activeRead;
	// Settle pending waiters immediately; do not rely on the
	// worker's exit event, and bound the termination wait so a
	// wedged worker cannot hold shutdown open.
	active?.finish(FAILED_READ);
	certificateStores = null;
	certificates = null;
	storesRetryAt = 0;
	if (active?.termination != null) {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const terminated = await Promise.race([
			active.termination.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), CERTIFICATE_WORKER_TERMINATE_TIMEOUT_MS);
				timer.unref();
			}),
		]);
		if (timer !== null) clearTimeout(timer);
		if (!terminated) {
			logger.warn('The certificate store reader did not terminate in time', {
				timeoutMs: CERTIFICATE_WORKER_TERMINATE_TIMEOUT_MS,
			});
		}
	}
}
