// SPDX-License-Identifier: AGPL-3.0-or-later

import {EventEmitter} from 'node:events';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

class FakeWorker extends EventEmitter {
	public static instances: Array<FakeWorker> = [];
	public readonly terminate = vi.fn(async () => 0);
	public readonly unref = vi.fn();

	public constructor() {
		super();
		FakeWorker.instances.push(this);
	}
}

vi.mock('node:worker_threads', () => ({Worker: FakeWorker}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}),
}));
vi.mock('@electron/main/GatewaySocketNativeBoundary', () => ({
	readWindowsIntermediateStoreRoots: () => [],
}));

async function loadModule(): Promise<typeof import('./DesktopTrustedCertificates')> {
	vi.resetModules();
	FakeWorker.instances = [];
	(globalThis as Record<string, unknown>).__FLUXER_CERTIFICATE_WORKER_SOURCE__ = 'fake-worker-source';
	return await import('./DesktopTrustedCertificates');
}

describe('DesktopTrustedCertificates worker bounds', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('settles with no certificates when the worker never answers, and terminates it', async () => {
		const mod = await loadModule();
		let settled = false;
		const pending = mod.resolveDesktopTrustedCertificates().then((certificates) => {
			settled = true;
			return certificates;
		});
		expect(FakeWorker.instances).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toEqual([]);
		expect(FakeWorker.instances[0]!.terminate).toHaveBeenCalledTimes(1);
	});

	it('does not cache a timed-out read forever: a later call retries after the reread interval', async () => {
		const mod = await loadModule();
		const first = mod.resolveDesktopTrustedCertificates();
		await vi.advanceTimersByTimeAsync(15_000);
		await expect(first).resolves.toEqual([]);
		// Immediate callers reuse the bounded failure instead of each
		// waiting for a fresh worker timeout.
		await expect(mod.resolveDesktopTrustedCertificates()).resolves.toEqual([]);
		expect(FakeWorker.instances).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(10_000);
		const retry = mod.resolveDesktopTrustedCertificates();
		expect(FakeWorker.instances).toHaveLength(2);
		FakeWorker.instances[1]!.emit('message', {
			type: 'certificates',
			trusted: ['pem-a'],
			platformAnchors: ['pem-b'],
		});
		await expect(retry).resolves.toEqual(['pem-a']);
		// The worker only sends platform anchors on Linux; on win32 the
		// anchors come from the Windows intermediate store instead (the
		// mocked reader returns none), so the worker's pem-b is replaced,
		// not unioned, there.
		if (process.platform === 'win32') {
			await expect(mod.resolveDesktopGatewayTrustedCertificates()).resolves.toEqual(['pem-a']);
			await expect(mod.resolveDesktopPlatformTrustAnchors()).resolves.toEqual([]);
		} else {
			await expect(mod.resolveDesktopGatewayTrustedCertificates()).resolves.toEqual(['pem-a', 'pem-b']);
		}
	});

	it('forgetting during an in-flight read settles waiters and leaves no orphan worker', async () => {
		const mod = await loadModule();
		const pending = mod.resolveDesktopTrustedCertificates();
		expect(FakeWorker.instances).toHaveLength(1);
		expect(mod.forgetDesktopTrustedCertificates()).toBe(true);
		await expect(pending).resolves.toEqual([]);
		expect(FakeWorker.instances[0]!.terminate).toHaveBeenCalledTimes(1);
		// The next read starts exactly one fresh worker.
		const next = mod.resolveDesktopTrustedCertificates();
		expect(FakeWorker.instances).toHaveLength(2);
		FakeWorker.instances[1]!.emit('message', {type: 'certificates', trusted: ['pem-a'], platformAnchors: []});
		await expect(next).resolves.toEqual(['pem-a']);
	});

	it('cleanup settles a pending read even if terminate never resolves', async () => {
		const mod = await loadModule();
		const pending = mod.resolveDesktopTrustedCertificates();
		FakeWorker.instances[0]!.terminate.mockImplementation(() => new Promise<number>(() => undefined));
		const cleanup = mod.cleanupDesktopTrustedCertificates();
		await expect(pending).resolves.toEqual([]);
		await vi.advanceTimersByTimeAsync(2_000);
		await expect(cleanup).resolves.toBeUndefined();
		await expect(mod.resolveDesktopTrustedCertificates()).resolves.toEqual([]);
		expect(FakeWorker.instances).toHaveLength(1);
	});

	it('treats a malformed certificates message as a named failure, not a crash', async () => {
		const mod = await loadModule();
		const pending = mod.resolveDesktopGatewayTrustedCertificates();
		FakeWorker.instances[0]!.emit('message', {type: 'certificates', trusted: 'nope', platformAnchors: []});
		await expect(pending).resolves.toEqual([]);
	});
});
