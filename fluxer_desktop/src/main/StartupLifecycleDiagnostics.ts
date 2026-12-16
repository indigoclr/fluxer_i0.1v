// SPDX-License-Identifier: AGPL-3.0-or-later

// Main-process renderer lifecycle records for the startup proof.
// 2026.1216.54 arm64: windowReady landed but the renderer entry stage
// never printed, and nothing in the main log said whether navigation
// committed, the index response arrived, or chunk evaluation stopped.
// In proof mode every main-frame lifecycle transition is recorded
// with its URL plus the webContents loading state at that moment, so
// the next CI artifact names the stopping point instead of silence.
// Installed only when FLUXER_STARTUP_PROOF_FILE is set (Window.ts);
// normal launch gets no extra listeners.

export interface StartupLifecycleWebContents {
	on(event: string, listener: (...args: Array<unknown>) => void): unknown;
	isDestroyed(): boolean;
	isLoading(): boolean;
	isLoadingMainFrame(): boolean;
	getURL(): string;
}

export interface StartupLifecycleLogger {
	info(message: string, detail?: Record<string, unknown>): void;
	warn(message: string, detail?: Record<string, unknown>): void;
}

interface LifecycleEventSpec {
	readonly event: string;
	readonly describe: (args: ReadonlyArray<unknown>) => Record<string, unknown>;
}

function stringArg(value: unknown): string | undefined {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

function booleanArg(value: unknown): boolean | undefined {
	return typeof value === 'boolean' ? value : undefined;
}

function numberArg(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// Electron webContents lifecycle events, in the order a healthy first
// load emits them. did-navigate-in-page is included so a same-document
// route change is distinguishable from a document that never commits.
export const STARTUP_LIFECYCLE_EVENTS: ReadonlyArray<LifecycleEventSpec> = [
	{event: 'did-start-loading', describe: () => ({})},
	{event: 'did-stop-loading', describe: () => ({})},
	{
		event: 'will-navigate',
		describe: (args) => ({url: stringArg(args[1])}),
	},
	{
		event: 'will-frame-navigate',
		describe: (args) => {
			const details = (args[0] ?? {}) as {url?: unknown; isMainFrame?: unknown};
			return {url: stringArg(details.url), isMainFrame: booleanArg(details.isMainFrame)};
		},
	},
	{
		event: 'will-redirect',
		describe: (args) => ({url: stringArg(args[1]), isMainFrame: booleanArg(args[3])}),
	},
	{
		event: 'did-start-navigation',
		describe: (args) => ({
			url: stringArg(args[1]),
			isSameDocument: booleanArg(args[2]),
			isMainFrame: booleanArg(args[3]),
			frameProcessId: numberArg(args[4]),
			frameRoutingId: numberArg(args[5]),
		}),
	},
	{
		event: 'did-redirect-navigation',
		describe: (args) => ({
			url: stringArg(args[1]),
			isSameDocument: booleanArg(args[2]),
			isMainFrame: booleanArg(args[3]),
		}),
	},
	{
		event: 'did-navigate',
		describe: (args) => ({
			url: stringArg(args[1]),
			httpResponseCode: numberArg(args[2]),
			httpStatusText: stringArg(args[3]),
		}),
	},
	{
		event: 'did-frame-navigate',
		describe: (args) => ({
			url: stringArg(args[1]),
			httpResponseCode: numberArg(args[2]),
			httpStatusText: stringArg(args[3]),
			isMainFrame: booleanArg(args[4]),
		}),
	},
	{
		event: 'did-navigate-in-page',
		describe: (args) => ({url: stringArg(args[1]), isMainFrame: booleanArg(args[2])}),
	},
	{event: 'dom-ready', describe: () => ({})},
	{
		event: 'did-frame-finish-load',
		describe: (args) => ({isMainFrame: booleanArg(args[1])}),
	},
	{event: 'did-finish-load', describe: () => ({})},
	{
		event: 'did-fail-load',
		describe: (args) => ({
			errorCode: numberArg(args[1]),
			errorDescription: stringArg(args[2]),
			url: stringArg(args[3]),
			isMainFrame: booleanArg(args[4]),
		}),
	},
	{
		event: 'did-fail-provisional-load',
		describe: (args) => ({
			errorCode: numberArg(args[1]),
			errorDescription: stringArg(args[2]),
			url: stringArg(args[3]),
			isMainFrame: booleanArg(args[4]),
		}),
	},
];

export function installStartupLifecycleDiagnostics(
	webContents: StartupLifecycleWebContents,
	logger: StartupLifecycleLogger,
): void {
	for (const spec of STARTUP_LIFECYCLE_EVENTS) {
		webContents.on(spec.event, (...args: Array<unknown>) => {
			// Diagnostics never break startup: a destroyed
			// webContents or a throwing getter is recorded as
			// unknown state, not propagated.
			let state: Record<string, unknown>;
			try {
				state = webContents.isDestroyed()
					? {destroyed: true}
					: {
							isLoading: webContents.isLoading(),
							isLoadingMainFrame: webContents.isLoadingMainFrame(),
							currentUrl: webContents.getURL() || undefined,
						};
			} catch (error) {
				state = {stateError: error instanceof Error ? error.message : String(error)};
			}
			const detail = {...spec.describe(args), ...state};
			if (spec.event === 'did-fail-load' || spec.event === 'did-fail-provisional-load') {
				logger.warn(`[startup-lifecycle] ${spec.event}`, detail);
			} else {
				logger.info(`[startup-lifecycle] ${spec.event}`, detail);
			}
		});
	}
}
