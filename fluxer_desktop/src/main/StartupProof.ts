// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync, readlinkSync, renameSync, writeFileSync, writeSync} from 'node:fs';
import {app, BrowserWindow} from 'electron';
import {createChildLogger} from '@electron/common/Logger';
import {appendStartupBreadcrumb} from '@electron/main/StartupBreadcrumb';
import {
	observeRendererLaunchConfirmed,
	onMainWindowCreated,
	onMainWindowReady,
} from '@electron/main/ModuleBootHandoff';

const logger = createChildLogger('StartupProof');

export const STARTUP_PROOF_ENV = 'FLUXER_STARTUP_PROOF_FILE';
const METRICS_DEADLINE_MS = 20_000;
const METRICS_POLL_MS = 250;
const DIAGNOSTIC_DEADLINE_MS = 60_000;
const CDP_STACK_DELAY_MS = 25_000;
const CDP_PAUSE_TIMEOUT_MS = 5_000;

export interface StartupProofHops {
	windowReady: boolean;
	rendererConfirmed: boolean;
	noSandboxSwitch: boolean;
	proofRenderer: boolean;
	rendererSandboxed: boolean;
}

export function startupProofSatisfied(hops: StartupProofHops): boolean {
	return (
		hops.windowReady &&
		hops.rendererConfirmed &&
		!hops.noSandboxSwitch &&
		hops.proofRenderer &&
		hops.rendererSandboxed
	);
}

export function startupProofMissingHops(hops: StartupProofHops): Array<string> {
	const missing: Array<string> = [];
	if (!hops.windowReady) missing.push('windowReady');
	if (!hops.rendererConfirmed) missing.push('rendererConfirmed');
	if (hops.noSandboxSwitch) missing.push('noSandboxSwitch');
	if (!hops.proofRenderer) missing.push('proofRenderer');
	if (!hops.rendererSandboxed) missing.push('rendererSandboxed');
	return missing;
}

export interface StartupProofWindowState {
	isLoading: boolean | null;
	isLoadingMainFrame: boolean | null;
	currentUrl: string | null;
}

export interface StartupCdpFrame {
	functionName: string;
	url: string;
	lineNumber: number;
	columnNumber: number;
}

export interface StartupCdpStack {
	status: 'paused' | 'idle-timeout' | 'error';
	frames: Array<StartupCdpFrame>;
	error: string | null;
	at: string;
}

// Pure extraction of Debugger.paused callFrames (capped): the top
// frame names the compiling/evaluating function and chunk position,
// which is the one-point naming the arm64 stop still lacks after the
// cache hypotheses were all rejected (.62-.64). Unknown shapes yield
// no frames, never a guessed location.
export function formatCdpCallFrames(raw: unknown): Array<StartupCdpFrame> {
	if (!Array.isArray(raw)) return [];
	const frames: Array<StartupCdpFrame> = [];
	for (const entry of raw.slice(0, 30)) {
		if (!entry || typeof entry !== 'object') continue;
		const frame = entry as Record<string, unknown>;
		const location =
			frame.location && typeof frame.location === 'object'
				? (frame.location as Record<string, unknown>)
				: {};
		frames.push({
			functionName: typeof frame.functionName === 'string' ? frame.functionName : '',
			url: typeof frame.url === 'string' ? frame.url : '',
			lineNumber: typeof location.lineNumber === 'number' ? location.lineNumber : -1,
			columnNumber: typeof location.columnNumber === 'number' ? location.columnNumber : -1,
		});
	}
	return frames;
}

export function buildStartupProofDiagnostic(
	hops: StartupProofHops,
	metrics: readonly {type: string; sandboxed?: boolean}[],
	platform: string,
	arch: string,
	status: 'pending' | 'expired',
	elapsedMs: number,
	at: string,
	metricsError: string | null = null,
	windowState: StartupProofWindowState | null = null,
	cdpStack: StartupCdpStack | null = null,
): Record<string, unknown> {
	// Diagnostic only, never proof: written beside the proof file on
	// arm and on every hop transition so a failed CI launch names the
	// exact hop it stopped at instead of silence. The verifier only
	// ever reads the proof file itself.
	return {
		diagnostic: 'fluxer-startup-proof-diagnostic/v1',
		status,
		hops: {...hops},
		missingHops: startupProofMissingHops(hops),
		metrics: metrics.map((metric) => ({type: metric.type, sandboxed: metric.sandboxed ?? null})),
		metricsError,
		// Main-window loading state at write time: on expiry this
		// distinguishes a navigation still in flight (isLoading,
		// blank/current URL) from a committed document whose
		// renderer stopped before confirming (2026.1216.54 arm64).
		windowState,
		cdpStack,
		platform,
		arch,
		elapsedMs,
		at,
	};
}

export interface LinuxSandboxProbe {
	pidNamespaceIsolated: boolean;
	netNamespaceIsolated: boolean;
	userNamespaceIsolated: boolean;
	seccomp: number | null;
	noNewPrivs: number | null;
}

export function linuxSandboxProbeSatisfied(probe: LinuxSandboxProbe | null): boolean {
	// Chromium's Linux sandbox layer 1 (unprivileged namespaces or the
	// SUID helper) puts the renderer in new PID and network namespaces;
	// layer 2 engages a seccomp-bpf filter (Seccomp: 2 in
	// /proc/<pid>/status). An unsandboxed renderer shares the browser
	// process's namespaces and has no seccomp filter. The user
	// namespace differs only on the unprivileged-namespace path (the
	// SUID path keeps the initial user namespace), so it is recorded
	// as evidence but not required.
	return (
		probe !== null &&
		probe.pidNamespaceIsolated &&
		probe.netNamespaceIsolated &&
		probe.seccomp === 2
	);
}

export function parseProcStatusSandbox(status: string): {seccomp: number | null; noNewPrivs: number | null} {
	const field = (name: string): number | null => {
		const match = status.match(new RegExp(`^${name}:\\s*(\\d+)`, 'm'));
		return match ? Number(match[1]) : null;
	};
	return {seccomp: field('Seccomp'), noNewPrivs: field('NoNewPrivs')};
}

export function probeLinuxRendererSandbox(
	pid: number,
	readlink: (path: string) => string = readlinkSync,
	readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): LinuxSandboxProbe | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	try {
		const isolated = (ns: string): boolean =>
			readlink(`/proc/${pid}/ns/${ns}`) !== readlink(`/proc/self/ns/${ns}`);
		const {seccomp, noNewPrivs} = parseProcStatusSandbox(readFile(`/proc/${pid}/status`));
		return {
			pidNamespaceIsolated: isolated('pid'),
			netNamespaceIsolated: isolated('net'),
			userNamespaceIsolated: isolated('user'),
			seccomp,
			noNewPrivs,
		};
	} catch {
		// Unreadable /proc evidence is unknown, never proof.
		return null;
	}
}

export function buildStartupProofPayload(
	metrics: readonly {type: string; sandboxed?: boolean}[],
	platform: string,
	at: string,
	linuxProbe: LinuxSandboxProbe | null = null,
): Record<string, unknown> {
	// Every field the CI verifier requires must be written here; a field
	// required in the workflow but absent from this payload makes the
	// proof unsatisfiable. proofRenderer is only claimed after the
	// proof renderer's own load resolved (see armStartupProof), never
	// from the intent to create it.
	const sandboxedTypes = new Set(
		metrics.filter((metric) => metric.sandboxed === true).map((metric) => metric.type),
	);
	if (linuxSandboxProbeSatisfied(linuxProbe)) sandboxedTypes.add('Tab');
	return {
		proof: 'fluxer-startup-proof/v1',
		windowReady: true,
		rendererConfirmed: true,
		proofRenderer: true,
		rendererSandboxed: true,
		sandboxedProcessTypes: [...sandboxedTypes].sort(),
		...(linuxProbe ? {linuxSandbox: linuxProbe} : {}),
		noSandboxSwitch: false,
		platform,
		at,
	};
}

export function hasNoSandboxSwitch(argv: readonly string[]): boolean {
	return argv.some((arg) => arg === '--no-sandbox' || arg.startsWith('--no-sandbox='));
}

export function rendererSandboxedFromMetrics(
	metrics: readonly {type: string; sandboxed?: boolean}[],
): boolean {
	// Proof, not intent: a renderer process must exist and report OS-level
	// sandboxing. Missing/unknown (undefined) never counts as sandboxed.
	// Electron only populates ProcessMetric.sandboxed on darwin/win32
	// (see electron.d.ts @platform), so on Linux this is always false
	// and the /proc namespace+seccomp probe above is the proof signal.
	return metrics.some((metric) => metric.type === 'Tab' && metric.sandboxed === true);
}

/**
 * CI launch proof (opt-in via FLUXER_STARTUP_PROOF_FILE). Staying alive or
 * exiting 0 is not proof of a sandboxed startup: the main window must have
 * been shown, the renderer must have confirmed launch over IPC, no
 * --no-sandbox switch may be present, and a renderer process must report
 * OS-level sandboxing. Only then is the proof file written.
 *
 * The main window renderer is intentionally unsandboxed upstream
 * (webPreferences.sandbox: false in Window.ts; its preload relies on
 * process.argv/platform), so it can never supply that hop. Instead, when
 * the proof is armed, a hidden proof renderer with sandbox: true is
 * created solely to prove the shipped binary's Chromium sandbox
 * machinery (namespace/SUID/AppArmor userns path) actually engages on
 * this machine. It loads about:blank, has no preload and no Node, and
 * is destroyed once the proof is written or the deadline expires. This
 * does not change the main window's sandbox posture.
 *
 * Without FLUXER_STARTUP_PROOF_FILE this returns immediately and normal
 * launch (Windows included) is untouched: no window, no polling, no
 * listeners. With it set, the sandbox-hop deadline runs from main
 * window ready + renderer confirmed (not process start, so a slow
 * Windows cold start cannot expire it before the proof renderer
 * exists), and the proof window is destroyed when the main window
 * closes or quit begins so it never keeps the app alive invisibly.
 * On win32/darwin the sandbox hop is ProcessMetric.sandboxed; on
 * Linux it is the /proc namespace+seccomp probe.
 */
export function armStartupProof(env: NodeJS.ProcessEnv = process.env): void {
	const proofFile = env[STARTUP_PROOF_ENV];
	if (!proofFile) return;
	const hops: StartupProofHops = {
		windowReady: false,
		rendererConfirmed: false,
		noSandboxSwitch: hasNoSandboxSwitch(process.argv),
		proofRenderer: false,
		rendererSandboxed: false,
	};
	let written = false;
	const armedAt = Date.now();
	let diagnosticTimer: NodeJS.Timeout | null = null;
	let mainWindow: BrowserWindow | null = null;
	let cdpStack: StartupCdpStack | null = null;
	let cdpTimer: NodeJS.Timeout | null = null;
	const snapshotWindowState = (): StartupProofWindowState | null => {
		try {
			if (!mainWindow || mainWindow.isDestroyed()) return null;
			const webContents = mainWindow.webContents;
			return {
				isLoading: webContents.isLoading(),
				isLoadingMainFrame: webContents.isLoadingMainFrame(),
				currentUrl: webContents.getURL() || null,
			};
		} catch {
			return {isLoading: null, isLoadingMainFrame: null, currentUrl: null};
		}
	};
	const writeDiagnostic = (status: 'pending' | 'expired'): void => {
		if (written) return;
		// Metrics are evidence, not a precondition: a getAppMetrics
		// throw/hang must not silence the diagnostic itself.
		let metrics: ReturnType<typeof app.getAppMetrics> = [];
		let metricsError: string | null = null;
		try {
			metrics = app.getAppMetrics();
		} catch (error) {
			metricsError = error instanceof Error ? error.message : String(error);
		}
		try {
			const payload = JSON.stringify(
				buildStartupProofDiagnostic(
					hops,
					metrics,
					process.platform,
					process.arch,
					status,
					Date.now() - armedAt,
					new Date().toISOString(),
					metricsError,
					snapshotWindowState(),
					cdpStack,
				),
			);
			writeFileSync(`${proofFile}.diagnostic.json.tmp`, payload);
			renameSync(`${proofFile}.diagnostic.json.tmp`, `${proofFile}.diagnostic.json`);
		} catch (error) {
			// The logger may have no file sink yet; fd 2 is captured
			// by CI as stderr.log.
			try {
				writeSync(
					2,
					`[startup-proof] failed to write diagnostic: ${
						error instanceof Error ? error.message : String(error)
					}\n`,
				);
			} catch {
				// Never break startup for diagnosis.
			}
			logger.error('Failed to write startup proof diagnostic', error);
		}
	};
	let stopped = false;
	let writeErrorLogged = false;
	let polling: NodeJS.Timeout | null = null;
	let proofWindow: BrowserWindow | null = null;
	let linuxProbe: LinuxSandboxProbe | null = null;
	const destroyProofWindow = (): void => {
		if (proofWindow && !proofWindow.isDestroyed()) proofWindow.destroy();
		proofWindow = null;
		if (!written) hops.proofRenderer = false;
	};
	const stop = (): void => {
		// The hidden proof window must never keep the app alive after
		// the main window closes (window-all-closed would not fire),
		// nor survive into quit as a focusable about:blank window.
		stopped = true;
		if (cdpTimer) clearTimeout(cdpTimer);
		cdpTimer = null;
		if (diagnosticTimer) clearTimeout(diagnosticTimer);
		diagnosticTimer = null;
		if (polling) clearInterval(polling);
		polling = null;
		destroyProofWindow();
	};
	const ensureProofWindow = (): void => {
		if (stopped || written) return;
		if (proofWindow && !proofWindow.isDestroyed()) return;
		try {
			proofWindow = new BrowserWindow({
				show: false,
				webPreferences: {sandbox: true, contextIsolation: true, nodeIntegration: false},
			});
			const created = proofWindow;
			void created
				.loadURL('about:blank')
				.then(() => {
					// The proofRenderer hop is proven by the proof
					// renderer's own load resolving while it is still
					// alive, not by the intent to create it.
					if (proofWindow === created && !created.isDestroyed()) {
						hops.proofRenderer = true;
						appendStartupBreadcrumb('proofRenderer', env);
						writeDiagnostic('pending');
						tryWrite();
					}
				})
				.catch((error: unknown) => {
					hops.proofRenderer = false;
					logger.error('Startup proof renderer failed to load', error);
				});
		} catch (error) {
			logger.error('Startup proof renderer could not be created', error);
		}
	};
	// The sandbox-hop deadline starts when polling starts (main window
	// ready + renderer confirmed), not at process start: a slow cold
	// start (Windows first launch, AV scan, module splash) must not
	// make the proof unsatisfiable before the proof renderer exists.
	let deadline: number | null = null;
	const tryWrite = (): void => {
		if (written || stopped) return;
		if (process.platform === 'linux') {
			// ProcessMetric.sandboxed is darwin/win32-only in Electron,
			// so Linux proof is the proof renderer's own /proc evidence:
			// PID+network namespace isolation from the browser process
			// plus an engaged seccomp-bpf filter.
			const pid =
				proofWindow && !proofWindow.isDestroyed() ? proofWindow.webContents.getOSProcessId() : 0;
			linuxProbe = probeLinuxRendererSandbox(pid);
			hops.rendererSandboxed = linuxSandboxProbeSatisfied(linuxProbe);
		} else {
			// A metrics throw is unknown, never proof, and must not
			// break the hop handlers that called tryWrite.
			try {
				hops.rendererSandboxed = rendererSandboxedFromMetrics(app.getAppMetrics());
			} catch {
				hops.rendererSandboxed = false;
			}
		}
		if (!startupProofSatisfied(hops)) return;
		// Build the payload before destroying the proof renderer so its
		// evidence is still present in the metrics snapshot.
		let payloadMetrics: ReturnType<typeof app.getAppMetrics> = [];
		try {
			payloadMetrics = app.getAppMetrics();
		} catch {
			payloadMetrics = [];
		}
		const payload = JSON.stringify(
			buildStartupProofPayload(
				payloadMetrics,
				process.platform,
				new Date().toISOString(),
				linuxProbe,
			),
		);
		try {
			writeFileSync(`${proofFile}.tmp`, payload);
			renameSync(`${proofFile}.tmp`, proofFile);
		} catch (error) {
			// Not written yet: keep polling until the deadline so a
			// transient failure (missing directory created late, AV
			// lock on Windows) can still land the proof.
			if (!writeErrorLogged) {
				writeErrorLogged = true;
				logger.error('Failed to write startup proof file; retrying until deadline', error);
			}
			return;
		}
		written = true;
		if (diagnosticTimer) clearTimeout(diagnosticTimer);
		diagnosticTimer = null;
		if (polling) clearInterval(polling);
		polling = null;
		destroyProofWindow();
		logger.info(`Startup proof written: ${payload}`);
	};
	const maybePoll = (): void => {
		if (stopped || written) return;
		if (hops.windowReady && hops.rendererConfirmed && !hops.noSandboxSwitch) ensureProofWindow();
		tryWrite();
		if (written || polling || !hops.windowReady || !hops.rendererConfirmed) return;
		deadline = Date.now() + METRICS_DEADLINE_MS;
		polling = setInterval(() => {
			tryWrite();
			if (!written && deadline !== null && Date.now() > deadline) {
				logger.error('Startup proof deadline expired without a sandboxed renderer', {
					...hops,
					linuxProbe,
					metrics: (() => { try { return app.getAppMetrics().map((metric) => ({type: metric.type, sandboxed: metric.sandboxed})); } catch { return []; } })(),
				});
				stop();
			}
		}, METRICS_POLL_MS);
		polling.unref();
	};
	onMainWindowCreated((window) => {
		mainWindow = window;
		window?.once('closed', () => {
			if (mainWindow === window) mainWindow = null;
			if (!written) stop();
		});
	});
	app.once('before-quit', () => {
		if (!written) stop();
	});
	onMainWindowReady(() => {
		hops.windowReady = true;
		appendStartupBreadcrumb('windowReady', env);
		writeDiagnostic('pending');
		maybePoll();
	});
	observeRendererLaunchConfirmed(() => {
		hops.rendererConfirmed = true;
		appendStartupBreadcrumb('rendererConfirmed', env);
		writeDiagnostic('pending');
		maybePoll();
	});
	// CDP stack capture (proof mode only): if the renderer still has
	// not confirmed 25s after arming, pause it over the debugger
	// protocol and record the call frames into the diagnostic. A
	// paused stack names the compiling/evaluating function and chunk
	// position (specific syntax/scale); no paused event within the
	// timeout proves the renderer is idle on an unresolved promise
	// instead. Either outcome is the pre-registered falsification
	// observation after the cache hypotheses were rejected (.62-.64);
	// the renderer is always resumed and detached afterwards.
	const captureCdpStack = async (): Promise<void> => {
		if (stopped || written || hops.rendererConfirmed || cdpStack) return;
		const window = mainWindow;
		if (!window || window.isDestroyed()) return;
		const dbg = window.webContents.debugger;
		let attachedHere = false;
		try {
			if (!dbg.isAttached()) {
				dbg.attach('1.3');
				attachedHere = true;
			}
			await dbg.sendCommand('Debugger.enable');
			const paused = new Promise<unknown>((resolve) => {
				const timer = setTimeout(() => resolve(null), CDP_PAUSE_TIMEOUT_MS);
				timer.unref();
				const onMessage = (_event: unknown, method: string, params: unknown): void => {
					if (method !== 'Debugger.paused') return;
					clearTimeout(timer);
					dbg.removeListener('message', onMessage);
					resolve(params);
				};
				dbg.on('message', onMessage);
			});
			await dbg.sendCommand('Debugger.pause');
			const params = (await paused) as {callFrames?: unknown} | null;
			cdpStack = params
				? {
						status: 'paused',
						frames: formatCdpCallFrames(params.callFrames),
						error: null,
						at: new Date().toISOString(),
					}
				: {
						status: 'idle-timeout',
						frames: [],
						error: null,
						at: new Date().toISOString(),
					};
			try {
				await dbg.sendCommand('Debugger.resume');
			} catch {
				// Detach below also resumes a paused renderer.
			}
		} catch (error) {
			cdpStack = {
				status: 'error',
				frames: [],
				error: error instanceof Error ? error.message : String(error),
				at: new Date().toISOString(),
			};
		} finally {
			if (attachedHere) {
				try {
					dbg.detach();
				} catch {
					// Already detached (window gone) is fine.
				}
			}
		}
		appendStartupBreadcrumb('cdp-stack', env);
		logger.error('Startup proof CDP stack captured', {...cdpStack});
		writeDiagnostic('pending');
	};
	cdpTimer = setTimeout(() => {
		cdpTimer = null;
		void captureCdpStack();
	}, CDP_STACK_DELAY_MS);
	cdpTimer.unref();
	// Early-stop diagnosis: even if windowReady/rendererConfirmed
	// never land (so the sandbox-hop deadline never arms), the
	// diagnostic names the missing hops. Expiry does not stop the
	// proof itself; a slower launch can still land it.
	writeDiagnostic('pending');
	diagnosticTimer = setTimeout(() => {
		diagnosticTimer = null;
		appendStartupBreadcrumb('expired', env);
		writeDiagnostic('expired');
		logger.error('Startup proof diagnostic deadline expired', {
			...hops,
			missingHops: startupProofMissingHops(hops),
			windowState: snapshotWindowState(),
		});
	}, DIAGNOSTIC_DEADLINE_MS);
	diagnosticTimer.unref();
}
