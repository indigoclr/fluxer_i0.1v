// SPDX-License-Identifier: AGPL-3.0-or-later

import {renameSync, writeFileSync} from 'node:fs';
import {app} from 'electron';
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
	rendererSandboxed: boolean;
}

export function startupProofSatisfied(hops: StartupProofHops): boolean {
	return hops.windowReady && hops.rendererConfirmed && !hops.noSandboxSwitch && hops.rendererSandboxed;
}

export function hasNoSandboxSwitch(argv: readonly string[]): boolean {
	return argv.some((arg) => arg === '--no-sandbox' || arg.startsWith('--no-sandbox='));
}

export function rendererSandboxedFromMetrics(
	metrics: readonly {type: string; sandboxed?: boolean}[],
): boolean {
	// Proof, not intent: a renderer process must exist and report OS-level
	// sandboxing. Missing/unknown (undefined) never counts as sandboxed.
	return metrics.some((metric) => metric.type === 'Tab' && metric.sandboxed === true);
}

/**
 * CI launch proof (opt-in via FLUXER_STARTUP_PROOF_FILE). Staying alive or
 * exiting 0 is not proof of a sandboxed startup: the main window must have
 * been shown, the renderer must have confirmed launch over IPC, no
 * --no-sandbox switch may be present, and a renderer process must report
 * OS-level sandboxing. Only then is the proof file written.
 */
export function armStartupProof(env: NodeJS.ProcessEnv = process.env): void {
	const proofFile = env[STARTUP_PROOF_ENV];
	if (!proofFile) return;
	const hops: StartupProofHops = {
		windowReady: false,
		rendererConfirmed: false,
		noSandboxSwitch: hasNoSandboxSwitch(process.argv),
		rendererSandboxed: false,
	};
	let written = false;
	let polling: NodeJS.Timeout | null = null;
	const deadline = Date.now() + METRICS_DEADLINE_MS;
	const tryWrite = (): void => {
		if (written) return;
		hops.rendererSandboxed = rendererSandboxedFromMetrics(app.getAppMetrics());
		if (!startupProofSatisfied(hops)) return;
		written = true;
		if (polling) clearInterval(polling);
		const payload = JSON.stringify({
			proof: 'fluxer-startup-proof/v1',
			windowReady: true,
			rendererConfirmed: true,
			rendererSandboxed: true,
			noSandboxSwitch: false,
			platform: process.platform,
			at: new Date().toISOString(),
		});
		try {
			writeFileSync(`${proofFile}.tmp`, payload);
			renameSync(`${proofFile}.tmp`, proofFile);
			logger.info(`Startup proof written: ${payload}`);
		} catch (error) {
			logger.error('Failed to write startup proof file', error);
		}
	};
	const maybePoll = (): void => {
		tryWrite();
		if (written || polling || !hops.windowReady || !hops.rendererConfirmed) return;
		polling = setInterval(() => {
			tryWrite();
			if (!written && Date.now() > deadline && polling) {
				clearInterval(polling);
				polling = null;
				logger.error('Startup proof deadline expired without a sandboxed renderer', {...hops});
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
