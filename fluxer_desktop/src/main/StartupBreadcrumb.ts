// SPDX-License-Identifier: AGPL-3.0-or-later

import {appendFileSync, writeSync} from 'node:fs';

// Earliest startup breadcrumb (opt-in via FLUXER_STARTUP_PROOF_FILE).
// This module deliberately depends on node:fs only: no Electron, no
// logger, no portable-storage configuration. LaunchEntry appends the
// 'entry' stage before importing Bootstrap, so even a stop during
// Bootstrap import evaluation (or before the logger has a file sink)
// leaves a named stage beside the proof file instead of silence.
// Breadcrumbs are diagnosis only, never proof; the CI verifier only
// reads the proof file itself.
export const STARTUP_PROOF_ENV = 'FLUXER_STARTUP_PROOF_FILE';

export type StartupBreadcrumbStage =
	| 'entry'
	| 'bootstrap-imported'
	| 'storage-configured'
	| 'app-ready'
	| 'windowReady'
	| 'rendererConfirmed'
	| 'proofRenderer'
	| 'cdp-stack'
	| 'expired';

export interface StartupBreadcrumbDeps {
	append?: (path: string, data: string) => void;
	writeStderr?: (data: string) => void;
	now?: () => string;
}

export function startupBreadcrumbPath(proofFile: string): string {
	return `${proofFile}.breadcrumb.log`;
}

export function appendStartupBreadcrumb(
	stage: StartupBreadcrumbStage,
	env: NodeJS.ProcessEnv = process.env,
	deps: StartupBreadcrumbDeps = {},
): boolean {
	const proofFile = env[STARTUP_PROOF_ENV];
	if (!proofFile) return false;
	const append = deps.append ?? ((path: string, data: string) => appendFileSync(path, data));
	const writeStderr = deps.writeStderr ?? ((data: string) => writeSync(2, data));
	const line = `${JSON.stringify({
		breadcrumb: 'fluxer-startup-breadcrumb/v1',
		stage,
		at: deps.now ? deps.now() : new Date().toISOString(),
		pid: process.pid,
		platform: process.platform,
		arch: process.arch,
	})}\n`;
	try {
		append(startupBreadcrumbPath(proofFile), line);
		return true;
	} catch (error) {
		// The logger may have no file sink this early and a GUI process
		// has no visible stdout, so a breadcrumb write failure goes to
		// fd 2 synchronously; CI captures it as stderr.log.
		try {
			writeStderr(
				`[startup-breadcrumb] failed to append stage ${stage}: ${
					error instanceof Error ? error.message : String(error)
				}\n`,
			);
		} catch {
			// Nothing left to report through; never break startup.
		}
		return false;
	}
}
