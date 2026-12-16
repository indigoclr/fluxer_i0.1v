// SPDX-License-Identifier: AGPL-3.0-or-later

// Sequential eager import diagnostics for the renderer startup proof.
//
// Grounding failure (Windows arm64, 2026.1216.56): the entry chunk
// evaluated, every asset returned 200, and the dynamic import of
// indexMain neither settled nor rejected, so no stage after
// index-entry ever printed. Loading each of indexMain's direct
// imports one at a time, in the same order its static imports would
// evaluate, names the module whose evaluation (or top-level await)
// never settles. The heartbeat distinguishes the two hang shapes:
// if it keeps printing, the event loop is alive and the pending
// import is waiting asynchronously; if it stops, evaluation is
// blocked synchronously. Outside proof mode these are ordinary
// console lines; confirm semantics are unchanged.

export interface StartupImportStep {
	name: string;
	load: () => Promise<unknown>;
}

export interface StartupImportDiagnosticsOptions {
	heartbeatMs?: number;
	log?: (message: string) => void;
	errorLog?: (message: string) => void;
	now?: () => number;
	setIntervalFn?: (callback: () => void, ms: number) => unknown;
	clearIntervalFn?: (handle: unknown) => void;
}

export const STARTUP_IMPORT_HEARTBEAT_MS = 5000;

export async function runSequentialStartupImports(
	steps: ReadonlyArray<StartupImportStep>,
	options: StartupImportDiagnosticsOptions = {},
): Promise<void> {
	const log = options.log ?? ((message: string) => console.info(message));
	const errorLog = options.errorLog ?? ((message: string) => console.error(message));
	const now = options.now ?? (() => performance.now());
	const setIntervalFn =
		options.setIntervalFn ?? ((callback: () => void, ms: number) => setInterval(callback, ms));
	const clearIntervalFn =
		options.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
	const startedAt = now();
	const elapsedMs = () => Math.round(now() - startedAt);
	let pending: string | null = null;
	let completed = 0;
	let heartbeatTicks = 0;
	const heartbeat = setIntervalFn(() => {
		heartbeatTicks += 1;
		log(
			`[startup-stage] import-heartbeat pending=${pending ?? 'none'} elapsedMs=${elapsedMs()} completed=${completed}/${steps.length} ticks=${heartbeatTicks}`,
		);
	}, options.heartbeatMs ?? STARTUP_IMPORT_HEARTBEAT_MS);
	try {
		for (const step of steps) {
			pending = step.name;
			const stepStartedAt = now();
			log(`[startup-stage] import-start:${step.name} elapsedMs=${elapsedMs()}`);
			try {
				await step.load();
			} catch (error) {
				errorLog(
					`[startup-stage] import-rejected:${step.name}: ${error instanceof Error ? error.message : String(error)} elapsedMs=${elapsedMs()}`,
				);
				throw error;
			}
			completed += 1;
			pending = null;
			log(
				`[startup-stage] import-done:${step.name} elapsedMs=${elapsedMs()} durationMs=${Math.round(now() - stepStartedAt)}`,
			);
		}
	} finally {
		clearIntervalFn(heartbeat);
	}
}
