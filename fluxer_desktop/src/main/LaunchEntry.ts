// SPDX-License-Identifier: AGPL-3.0-or-later

import {writeSync} from 'node:fs';
import {enableCompileCache} from 'node:module';
import {appendStartupBreadcrumb} from './StartupBreadcrumb';

declare const __FLUXER_MAIN_BOOTSTRAP_OUTPUT_FILE__: string;

// Earliest breadcrumb: env is read directly and the stage is appended
// synchronously before Bootstrap is imported, so a stop during
// Bootstrap import evaluation still names its stage. No-op without
// FLUXER_STARTUP_PROOF_FILE.
appendStartupBreadcrumb('entry');

enableCompileCache();

try {
	await import(new URL(`./${__FLUXER_MAIN_BOOTSTRAP_OUTPUT_FILE__}`, import.meta.url).href);
	appendStartupBreadcrumb('bootstrap-imported');
} catch (error) {
	try {
		writeSync(
			2,
			`[startup-breadcrumb] Bootstrap import failed: ${
				error instanceof Error ? (error.stack ?? error.message) : String(error)
			}\n`,
		);
	} catch {
		// Never mask the original failure.
	}
	throw error;
}
