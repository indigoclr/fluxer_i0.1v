// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync, readlinkSync, renameSync, writeFileSync} from 'node:fs';
import {app, BrowserWindow} from 'electron';
import {createChildLogger} from '@electron/common/Logger';
import {observeRendererLaunchConfirmed, onMainWindowReady} from '@electron/main/ModuleBootHandoff';

const logger = createChildLogger('StartupProof');

export const STARTUP_PROOF_ENV = 'FLUXER_STARTUP_PROOF_FILE';
const METRICS_DEADLINE_MS = 20_000;
const METRICS_POLL_MS = 250;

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
	let polling: NodeJS.Timeout | null = null;
	let proofWindow: BrowserWindow | null = null;
	let linuxProbe: LinuxSandboxProbe | null = null;
	const destroyProofWindow = (): void => {
		if (proofWindow && !proofWindow.isDestroyed()) proofWindow.destroy();
		proofWindow = null;
		if (!written) hops.proofRenderer = false;
	};
	const ensureProofWindow = (): void => {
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
	const deadline = Date.now() + METRICS_DEADLINE_MS;
	const tryWrite = (): void => {
		if (written) return;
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
			hops.rendererSandboxed = rendererSandboxedFromMetrics(app.getAppMetrics());
		}
		if (!startupProofSatisfied(hops)) return;
		written = true;
		if (polling) clearInterval(polling);
		// Build the payload before destroying the proof renderer so its
		// evidence is still present in the metrics snapshot.
		const payload = JSON.stringify(
			buildStartupProofPayload(
				app.getAppMetrics(),
				process.platform,
				new Date().toISOString(),
				linuxProbe,
			),
		);
		destroyProofWindow();
		try {
			writeFileSync(`${proofFile}.tmp`, payload);
			renameSync(`${proofFile}.tmp`, proofFile);
			logger.info(`Startup proof written: ${payload}`);
		} catch (error) {
			logger.error('Failed to write startup proof file', error);
		}
	};
	const maybePoll = (): void => {
		if (hops.windowReady && hops.rendererConfirmed && !hops.noSandboxSwitch) ensureProofWindow();
		tryWrite();
		if (written || polling || !hops.windowReady || !hops.rendererConfirmed) return;
		polling = setInterval(() => {
			tryWrite();
			if (!written && Date.now() > deadline && polling) {
				clearInterval(polling);
				polling = null;
				logger.error('Startup proof deadline expired without a sandboxed renderer', {
					...hops,
					linuxProbe,
					metrics: app.getAppMetrics().map((metric) => ({type: metric.type, sandboxed: metric.sandboxed})),
				});
				destroyProofWindow();
			}
		}, METRICS_POLL_MS);
		polling.unref();
	};
	onMainWindowReady(() => {
		hops.windowReady = true;
		maybePoll();
	});
	observeRendererLaunchConfirmed(() => {
		hops.rendererConfirmed = true;
		maybePoll();
	});
}
