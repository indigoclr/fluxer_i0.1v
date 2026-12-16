// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

const mockState = vi.hoisted(() => ({
	metrics: [] as Array<{type: string; sandboxed?: boolean}>,
	metricsError: null as string | null,
	proofWindows: [] as Array<{destroyed: boolean; options: unknown}>,
	mainWindowCreated: null as ((window: unknown) => void) | null,
	mainWindowReady: null as (() => void) | null,
	rendererConfirmed: null as (() => void) | null,
	appOnce: {} as Record<string, () => void>,
}));

vi.mock('electron', () => ({
	app: {
		getAppMetrics: () => {
			if (mockState.metricsError) throw new Error(mockState.metricsError);
			return mockState.metrics;
		},
		once: (event: string, listener: () => void) => {
			mockState.appOnce[event] = listener;
		},
	},
	BrowserWindow: class {
		destroyed = false;
		options: unknown;
		webContents = {getOSProcessId: () => 4242};
		constructor(options: unknown) {
			this.options = options;
			mockState.proofWindows.push(this);
		}
		loadURL(): Promise<void> {
			return Promise.resolve();
		}
		isDestroyed(): boolean {
			return this.destroyed;
		}
		destroy(): void {
			this.destroyed = true;
		}
	},
}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: vi.fn(), warn: vi.fn(), error: vi.fn()}),
}));
vi.mock('@electron/main/ModuleBootHandoff', () => ({
	observeRendererLaunchConfirmed: (listener: () => void) => {
		mockState.rendererConfirmed = listener;
		return () => {};
	},
	onMainWindowCreated: (listener: (window: unknown) => void) => {
		mockState.mainWindowCreated = listener;
	},
	onMainWindowReady: (listener: () => void) => {
		mockState.mainWindowReady = listener;
	},
}));

import {
	armStartupProof,
	buildStartupProofPayload,
	hasNoSandboxSwitch,
	linuxSandboxProbeSatisfied,
	parseProcStatusSandbox,
	probeLinuxRendererSandbox,
	rendererSandboxedFromMetrics,
	startupProofMissingHops,
	startupProofSatisfied,
} from './StartupProof';

describe('startup proof hops', () => {
	const full = {
		windowReady: true,
		rendererConfirmed: true,
		noSandboxSwitch: false,
		proofRenderer: true,
		rendererSandboxed: true,
	};
	it('requires every hop', () => {
		expect(startupProofSatisfied(full)).toBe(true);
		expect(startupProofSatisfied({...full, windowReady: false})).toBe(false);
		expect(startupProofSatisfied({...full, rendererConfirmed: false})).toBe(false);
		expect(startupProofSatisfied({...full, proofRenderer: false})).toBe(false);
		expect(startupProofSatisfied({...full, rendererSandboxed: false})).toBe(false);
		expect(startupProofSatisfied({...full, noSandboxSwitch: true})).toBe(false);
	});
	it('writes every field the CI verifier requires', () => {
		// Mirrors the required dict in portable-linux.yml: a field
		// required there but missing here makes CI proof unsatisfiable.
		const payload = buildStartupProofPayload(
			[
				{type: 'Tab', sandboxed: true},
				{type: 'Tab', sandboxed: false},
				{type: 'GPU', sandboxed: true},
			],
			'linux',
			'2026-12-16T00:00:00.000Z',
		);
		expect(payload).toMatchObject({
			proof: 'fluxer-startup-proof/v1',
			windowReady: true,
			rendererConfirmed: true,
			rendererSandboxed: true,
			proofRenderer: true,
			noSandboxSwitch: false,
		});
		expect(payload.sandboxedProcessTypes).toEqual(['GPU', 'Tab']);
	});
	it('detects --no-sandbox switch forms', () => {
		expect(hasNoSandboxSwitch(['fluxer', '--no-sandbox'])).toBe(true);
		expect(hasNoSandboxSwitch(['fluxer', '--no-sandbox=true'])).toBe(true);
		expect(hasNoSandboxSwitch(['fluxer'])).toBe(false);
	});
	it('linux proof requires pid+net namespace isolation and seccomp filter', () => {
		// ProcessMetric.sandboxed is darwin/win32-only in Electron, so
		// Linux proof comes from /proc namespace + seccomp evidence.
		const sandboxed = {
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		};
		expect(linuxSandboxProbeSatisfied(sandboxed)).toBe(true);
		// SUID path keeps the initial user namespace; still proof.
		expect(linuxSandboxProbeSatisfied({...sandboxed, userNamespaceIsolated: false})).toBe(true);
		expect(linuxSandboxProbeSatisfied({...sandboxed, pidNamespaceIsolated: false})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, netNamespaceIsolated: false})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, seccomp: 0})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, seccomp: null})).toBe(false);
		expect(linuxSandboxProbeSatisfied(null)).toBe(false);
	});
	it('probes linux renderer sandbox from /proc evidence', () => {
		const links: Record<string, string> = {
			'/proc/4242/ns/pid': 'pid:[4026533001]',
			'/proc/self/ns/pid': 'pid:[4026531836]',
			'/proc/4242/ns/net': 'net:[4026533002]',
			'/proc/self/ns/net': 'net:[4026531833]',
			'/proc/4242/ns/user': 'user:[4026533000]',
			'/proc/self/ns/user': 'user:[4026531837]',
		};
		const probe = probeLinuxRendererSandbox(
			4242,
			(path) => links[path],
			() => 'Name:\tfluxer\nNoNewPrivs:\t1\nSeccomp:\t2\n',
		);
		expect(probe).toEqual({
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		});
		expect(linuxSandboxProbeSatisfied(probe)).toBe(true);
		// Unreadable evidence and invalid pid are unknown, never proof.
		expect(
			probeLinuxRendererSandbox(
				4242,
				() => {
					throw new Error('ENOENT');
				},
				() => '',
			),
		).toBeNull();
		expect(probeLinuxRendererSandbox(0)).toBeNull();
		expect(parseProcStatusSandbox('Seccomp:\t0\n')).toEqual({seccomp: 0, noNewPrivs: null});
	});
	it('linux payload records probe evidence and Tab type', () => {
		const payload = buildStartupProofPayload([], 'linux', '2026-12-16T00:00:00.000Z', {
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		});
		expect(payload).toMatchObject({rendererSandboxed: true, proofRenderer: true});
		expect(payload.sandboxedProcessTypes).toEqual(['Tab']);
		expect(payload.linuxSandbox).toMatchObject({seccomp: 2, pidNamespaceIsolated: true});
	});
	it('only a Tab reporting sandboxed=true proves sandboxing', () => {
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: true}])).toBe(true);
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: false}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Tab'}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Browser', sandboxed: true}])).toBe(false);
		expect(rendererSandboxedFromMetrics([])).toBe(false);
	});
});

describe('armStartupProof (Windows path)', () => {
	const dirs: Array<string> = [];
	const realPlatform = process.platform;

	afterEach(() => {
		vi.useRealTimers();
		Object.defineProperty(process, 'platform', {value: realPlatform});
		mockState.metrics = [];
		mockState.metricsError = null;
		mockState.proofWindows = [];
		mockState.mainWindowCreated = null;
		mockState.mainWindowReady = null;
		mockState.rendererConfirmed = null;
		mockState.appOnce = {};
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function proofFilePath(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-proof-'));
		dirs.push(dir);
		return path.join(dir, 'proof.json');
	}

	function fakeMainWindow(): {emitClosed: () => void} {
		let closed: (() => void) | null = null;
		const window = {
			once: (event: string, listener: () => void) => {
				if (event === 'closed') closed = listener;
			},
			isDestroyed: () => false,
			webContents: {
				isLoading: () => true,
				isLoadingMainFrame: () => true,
				getURL: () => 'fluxer-app://app/',
			},
		};
		mockState.mainWindowCreated?.(window);
		return {emitClosed: () => closed?.()};
	}

	async function flushLoad(): Promise<void> {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	}

	it('does nothing on normal launch without the env opt-in', () => {
		armStartupProof({});
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: ''});
		expect(mockState.mainWindowCreated).toBeNull();
		expect(mockState.mainWindowReady).toBeNull();
		expect(mockState.rendererConfirmed).toBeNull();
		expect(mockState.proofWindows).toEqual([]);
	});

	it('win32: slow cold start does not expire the sandbox-hop deadline', async () => {
		Object.defineProperty(process, 'platform', {value: 'win32'});
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));
		const proofFile = proofFilePath();
		mockState.metrics = [
			{type: 'Tab', sandboxed: false},
			{type: 'Tab', sandboxed: true},
		];
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: proofFile});
		fakeMainWindow();
		// 60s of startup (AV scan / splash) before the hops land: the
		// 20s deadline must run from ready+confirmed, not arm time.
		vi.advanceTimersByTime(60_000);
		mockState.mainWindowReady?.();
		mockState.rendererConfirmed?.();
		await flushLoad();
		const payload = JSON.parse(fs.readFileSync(proofFile, 'utf8')) as Record<string, unknown>;
		expect(payload).toMatchObject({
			proof: 'fluxer-startup-proof/v1',
			proofRenderer: true,
			rendererSandboxed: true,
			noSandboxSwitch: false,
			platform: 'win32',
		});
		expect(mockState.proofWindows).toHaveLength(1);
		expect(mockState.proofWindows[0]?.destroyed).toBe(true);
	});

	it('win32: main window close destroys the proof window and stops polling', async () => {
		Object.defineProperty(process, 'platform', {value: 'win32'});
		vi.useFakeTimers();
		const proofFile = proofFilePath();
		mockState.metrics = [{type: 'Tab', sandboxed: false}];
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: proofFile});
		const main = fakeMainWindow();
		mockState.mainWindowReady?.();
		mockState.rendererConfirmed?.();
		await flushLoad();
		expect(mockState.proofWindows).toHaveLength(1);
		expect(mockState.proofWindows[0]?.destroyed).toBe(false);
		main.emitClosed();
		expect(mockState.proofWindows[0]?.destroyed).toBe(true);
		// Even if sandbox evidence appears later, no proof is written
		// and no new proof window keeps the app alive.
		mockState.metrics = [{type: 'Tab', sandboxed: true}];
		mockState.rendererConfirmed?.();
		vi.advanceTimersByTime(30_000);
		await flushLoad();
		expect(mockState.proofWindows).toHaveLength(1);
		expect(fs.existsSync(proofFile)).toBe(false);
	});

	it('win32: a transient proof-file write failure retries until the deadline', async () => {
		Object.defineProperty(process, 'platform', {value: 'win32'});
		vi.useFakeTimers();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-proof-'));
		dirs.push(dir);
		const proofFile = path.join(dir, 'late', 'proof.json');
		mockState.metrics = [{type: 'Tab', sandboxed: true}];
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: proofFile});
		fakeMainWindow();
		mockState.mainWindowReady?.();
		mockState.rendererConfirmed?.();
		await flushLoad();
		expect(fs.existsSync(proofFile)).toBe(false);
		fs.mkdirSync(path.dirname(proofFile), {recursive: true});
		await vi.advanceTimersByTimeAsync(300);
		expect(fs.existsSync(proofFile)).toBe(true);
		expect(mockState.proofWindows[0]?.destroyed).toBe(true);
	});

	it('win32: early stop before rendererConfirmed leaves a diagnostic naming the missing hop', async () => {
		Object.defineProperty(process, 'platform', {value: 'win32'});
		vi.useFakeTimers();
		const proofFile = proofFilePath();
		mockState.metrics = [{type: 'Tab', sandboxed: false}];
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: proofFile});
		fakeMainWindow();
		mockState.mainWindowReady?.();
		// rendererConfirmed never lands: no proof, but the diagnostic
		// must name the stopped hop instead of silence.
		vi.advanceTimersByTime(61_000);
		await flushLoad();
		expect(fs.existsSync(proofFile)).toBe(false);
		const diagnostic = JSON.parse(
			fs.readFileSync(`${proofFile}.diagnostic.json`, 'utf8'),
		) as Record<string, unknown>;
		expect(diagnostic).toMatchObject({
			diagnostic: 'fluxer-startup-proof-diagnostic/v1',
			status: 'expired',
			platform: 'win32',
		});
		expect(diagnostic.missingHops).toContain('rendererConfirmed');
		expect(diagnostic.missingHops).not.toContain('windowReady');
		// Expiry diagnostic carries the main-window loading state so a
		// navigation still in flight is distinguishable from a
		// committed document whose renderer stopped (2026.1216.54).
		expect(diagnostic.windowState).toEqual({
			isLoading: true,
			isLoadingMainFrame: true,
			currentUrl: 'fluxer-app://app/',
		});
		expect(startupProofMissingHops({
			windowReady: true,
			rendererConfirmed: true,
			noSandboxSwitch: false,
			proofRenderer: true,
			rendererSandboxed: true,
		})).toEqual([]);
	});

	it('win32: getAppMetrics throwing still leaves a diagnostic and breadcrumb', async () => {
		Object.defineProperty(process, 'platform', {value: 'win32'});
		vi.useFakeTimers();
		const proofFile = proofFilePath();
		mockState.metricsError = 'metrics exploded';
		armStartupProof({FLUXER_STARTUP_PROOF_FILE: proofFile});
		fakeMainWindow();
		mockState.mainWindowReady?.();
		vi.advanceTimersByTime(61_000);
		await flushLoad();
		expect(fs.existsSync(proofFile)).toBe(false);
		const diagnostic = JSON.parse(
			fs.readFileSync(`${proofFile}.diagnostic.json`, 'utf8'),
		) as Record<string, unknown>;
		expect(diagnostic).toMatchObject({status: 'expired', metricsError: 'metrics exploded'});
		expect(diagnostic.missingHops).toContain('rendererConfirmed');
		const stages = fs
			.readFileSync(`${proofFile}.breadcrumb.log`, 'utf8')
			.trim()
			.split('\n')
			.map((line) => (JSON.parse(line) as {stage: string}).stage);
		expect(stages).toEqual(['windowReady', 'cdp-stack', 'expired']);
	});
});

describe('CDP stack capture formatting', () => {
	it('extracts paused call frames naming function and chunk position', async () => {
		const {formatCdpCallFrames, buildStartupProofDiagnostic} = await import('./StartupProof');
		const frames = formatCdpCallFrames([
			{functionName: 'compileChunk', url: 'fluxer-app://app/assets/index-abc.js', location: {lineNumber: 12, columnNumber: 345}},
			{functionName: '', url: '', location: {}},
			'junk',
		]);
		expect(frames).toEqual([
			{functionName: 'compileChunk', url: 'fluxer-app://app/assets/index-abc.js', lineNumber: 12, columnNumber: 345},
			{functionName: '', url: '', lineNumber: -1, columnNumber: -1},
		]);
		expect(formatCdpCallFrames(undefined)).toEqual([]);
		const diagnostic = buildStartupProofDiagnostic(
			{windowReady: true, rendererConfirmed: false, noSandboxSwitch: false, proofRenderer: false, rendererSandboxed: false},
			[], 'win32', 'arm64', 'pending', 25000, '2026-12-17T00:00:00.000Z', null, null,
			{status: 'paused', frames, error: null, at: '2026-12-17T00:00:25.000Z'},
		);
		expect(diagnostic.cdpStack).toMatchObject({status: 'paused'});
	});
});
