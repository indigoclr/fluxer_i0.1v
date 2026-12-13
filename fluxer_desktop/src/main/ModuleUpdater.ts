// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MODULE_BOOT_ATTEMPT_ROLLBACK_THRESHOLD,
	type ModuleLaunchAttempt,
	type ModuleStore,
} from '@electron/main/ModuleStore';
import {
	ModuleUnreachableLaunchDecision,
	ModuleUpdatePlanner,
	ModuleUpdaterBlockReason,
	type ServedModuleSelection,
} from '@electron/main/ModuleUpdatePlanner';
import {type ModuleVersion, parseModuleVersion} from '@electron/main/ModuleVersion';
import {DESKTOP_RENDERER_MODULE_NAME} from '@fluxer/desktop_ipc/src/ModuleContract';

// Local-module launch only (2026-12-14). The official module update system
// (manifest fetch, package download/install, staged activation, rollout
// gate, on-demand ensure, update probe) was removed together with the
// canary/development channels: this build never contacts an update server
// and launches only the bundled renderer and already-installed local
// modules. Portable updates are manual ZIP replacement; data/ is kept.
// The class name and splash statuses stay so Bootstrap/splash wiring and
// diagnostics keep their shape.

export const ModuleUpdaterStatus = Object.freeze({
	CHECKING: 'checking',
	DOWNLOADING: 'downloading',
	INSTALLING: 'installing',
	VERIFYING: 'verifying',
	RETRY_WAIT: 'retry-wait',
	BLOCKED_UPDATE_REQUIRED: 'blocked-update-required',
	BLOCKED_SHELL_UPDATE: 'blocked-shell-update',
	LAUNCHING: 'launching',
	UNREACHABLE_LAUNCH: 'unreachable-launch',
} as const);

export type ModuleUpdaterStatus = (typeof ModuleUpdaterStatus)[keyof typeof ModuleUpdaterStatus];

const ModuleUpdaterReportType = Object.freeze({
	PACKAGE_MISSING: 'package-missing',
	ROLLBACK: 'rollback',
	ROLLBACK_FLOOR_BYPASS: 'rollback-floor-bypass',
	BUNDLED_RENDERER_PREFERRED: 'bundled-renderer-preferred',
	SHELL_INCOMPATIBLE_RETIRED: 'shell-incompatible-retired',
	BLOCKED: 'blocked',
} as const);

type ModuleUpdaterReportType = (typeof ModuleUpdaterReportType)[keyof typeof ModuleUpdaterReportType];

export {ModuleUpdaterBlockReason};

export const ModuleUpdaterDetail = Object.freeze({
	STORAGE_FULL: 'storage-full',
} as const);

export type ModuleUpdaterDetail = (typeof ModuleUpdaterDetail)[keyof typeof ModuleUpdaterDetail];

export interface ModuleUpdaterSplashState {
	readonly status: ModuleUpdaterStatus;
	readonly current: number | null;
	readonly total: number | null;
	readonly progress: number | null;
	readonly seconds: number | null;
	readonly moduleName: string | null;
	readonly detail: ModuleUpdaterDetail | null;
	readonly receivedBytes: number | null;
	readonly totalBytes: number | null;
	readonly bytesPerSecond: number | null;
	readonly stalled: boolean;
}

export interface ModuleUpdaterDiagnostics {
	readonly state: ModuleUpdaterSplashState;
	readonly lastError: string | null;
	readonly lastErrorAt: number | null;
}

interface ModuleUpdaterReport {
	readonly type: ModuleUpdaterReportType;
	readonly module: string | null;
	readonly message: string;
	readonly sampleRate: number;
	readonly error: unknown;
}

export type ModuleUpdaterOutcome =
	| {
			readonly status: typeof ModuleUpdaterStatus.LAUNCHING;
			readonly committed: Readonly<Record<string, string>>;
			readonly rolledBack: boolean;
			readonly belowFloor: ReadonlyArray<string>;
			readonly launchAttempt: ModuleLaunchAttempt;
	  }
	| {
			readonly status: typeof ModuleUpdaterStatus.UNREACHABLE_LAUNCH;
			readonly committed: Readonly<Record<string, string>>;
			readonly launchAttempt: ModuleLaunchAttempt;
	  }
	| {
			readonly status: typeof ModuleUpdaterStatus.BLOCKED_UPDATE_REQUIRED;
			readonly reason: ModuleUpdaterBlockReason;
			readonly modules: ReadonlyArray<string>;
			readonly message: string;
			readonly updateServerUnreachable: boolean;
	  };

function parseBundledRendererVersion(source: string | null): ModuleVersion | null {
	if (source == null) {
		return null;
	}
	try {
		return parseModuleVersion(source, 'bundled renderer version');
	} catch {
		return null;
	}
}

interface ModuleUpdaterOptions {
	readonly store: ModuleStore;
	readonly shellVersion: string;
	readonly platform?: string;
	readonly hasOfflineRenderer?: boolean;
	readonly bundledRendererVersion?: string | null;
	readonly preferUnversionedBundle?: boolean;
	readonly onState?: (state: ModuleUpdaterSplashState) => void;
	readonly report?: (report: ModuleUpdaterReport) => void;
	readonly now?: () => number;
}

export class ModuleUpdater {
	private readonly store: ModuleStore;
	private readonly shellVersion: ModuleVersion;
	private readonly planner: ModuleUpdatePlanner;
	private readonly onState: (state: ModuleUpdaterSplashState) => void;
	private readonly reporter: (report: ModuleUpdaterReport) => void;
	private readonly now: () => number;
	private lastState: ModuleUpdaterSplashState;
	private readonly floorEnforced: boolean;
	private splashAttached = true;

	public constructor(options: ModuleUpdaterOptions) {
		this.store = options.store;
		this.shellVersion = parseModuleVersion(options.shellVersion, 'desktop shell version');
		this.planner = new ModuleUpdatePlanner(
			this.store,
			this.shellVersion,
			options.hasOfflineRenderer ?? false,
			parseBundledRendererVersion(options.bundledRendererVersion ?? null),
			options.preferUnversionedBundle ?? false,
		);
		this.onState = options.onState ?? (() => {});
		this.reporter = options.report ?? (() => {});
		this.now = options.now ?? Date.now;
		this.floorEnforced = (options.platform ?? process.platform) !== 'linux';
		this.lastState = {
			status: ModuleUpdaterStatus.CHECKING,
			current: null,
			total: null,
			progress: null,
			seconds: null,
			moduleName: null,
			detail: null,
			receivedBytes: null,
			totalBytes: null,
			bytesPerSecond: null,
			stalled: false,
		};
	}

	public diagnostics(): ModuleUpdaterDiagnostics {
		return {
			state: this.lastState,
			lastError: null,
			lastErrorAt: null,
		};
	}

	public async launchLocal(): Promise<ModuleUpdaterOutcome> {
		try {
			return await this.decideLaunch();
		} finally {
			this.splashAttached = false;
		}
	}

	private async decideLaunch(): Promise<ModuleUpdaterOutcome> {
		let attempt = await this.store.beginBootAttempt({bundled: this.planner.bundledModules()});
		const retiredRenderer = await this.retireRendererCoveredByBundle();
		const retiredMissing = await this.retireUninstalledModules();
		const retiredIncompatible = await this.retireIncompatibleModules();
		if (retiredRenderer || retiredMissing || retiredIncompatible) {
			attempt = {...attempt, committed: this.store.getCommitted()};
		}
		if (attempt.rolledBack) {
			this.report({
				type: ModuleUpdaterReportType.ROLLBACK,
				message: `reverted to the previous module set after ${MODULE_BOOT_ATTEMPT_ROLLBACK_THRESHOLD} launches without a ready window`,
			});
			const reverted = await this.launchRevertedSetBypassingFloor(attempt.committed);
			if (reverted != null) {
				return reverted;
			}
		}
		// No network convergence any more: launch the local set, or block
		// with the same reason the unreachable-launch evaluation reports.
		const decision = await this.planner.evaluateUnreachableLaunch(this.floorEnforced);
		if (decision.kind === ModuleUnreachableLaunchDecision.LAUNCH) {
			return await this.launchUnreachable(ModuleUpdaterStatus.UNREACHABLE_LAUNCH);
		}
		return this.blockUpdateRequired(decision.reason, [], 'module updates are disabled', {
			updateServerUnreachable: true,
		});
	}

	private async retireRendererCoveredByBundle(): Promise<boolean> {
		const stale = await this.planner.staleRendererModule();
		if (stale == null) {
			return false;
		}
		if (!(await this.store.retireModule(DESKTOP_RENDERER_MODULE_NAME))) {
			return false;
		}
		this.report({
			type: ModuleUpdaterReportType.BUNDLED_RENDERER_PREFERRED,
			module: DESKTOP_RENDERER_MODULE_NAME,
			message: `retired installed renderer ${stale} because the renderer bundled with this shell is at least as new`,
		});
		return true;
	}

	private async retireUninstalledModules(): Promise<boolean> {
		let retired = false;
		for (const moduleName of await this.planner.uninstalledCommittedModules()) {
			if (await this.store.retireModule(moduleName)) {
				retired = true;
				this.report({
					type: ModuleUpdaterReportType.PACKAGE_MISSING,
					module: moduleName,
					message: 'dropped a committed module whose files are gone, the bundled renderer does not need it to launch',
				});
			}
		}
		return retired;
	}

	private async retireIncompatibleModules(): Promise<boolean> {
		const retired = await this.store.retireIncompatible((moduleName, sha256) =>
			this.planner.isRunnable(moduleName, sha256),
		);
		for (const moduleName of retired) {
			this.report({
				type: ModuleUpdaterReportType.SHELL_INCOMPATIBLE_RETIRED,
				module: moduleName,
				message: `retired module ${moduleName} because shell ${this.shellVersion.source} cannot run it`,
			});
		}
		return retired.length > 0;
	}

	public async selectServedModules(modules: Readonly<Record<string, string>>): Promise<ServedModuleSelection> {
		return await this.planner.selectServedModules(modules);
	}

	public async markLaunchSucceeded(attempt: ModuleLaunchAttempt): Promise<void> {
		if (!(await this.store.markLaunchAttemptSucceeded(attempt))) {
			return;
		}
		await this.store.collectGarbage({now: this.now()});
	}

	private async launchUnreachable(
		splashStatus: ModuleUpdaterStatus = ModuleUpdaterStatus.UNREACHABLE_LAUNCH,
	): Promise<ModuleUpdaterOutcome> {
		const launchAttempt = await this.store.recordLaunchAttempt();
		this.emit(splashStatus);
		return {
			status: ModuleUpdaterStatus.UNREACHABLE_LAUNCH,
			committed: this.store.getCommitted(),
			launchAttempt,
		};
	}

	private async launchRevertedSetBypassingFloor(
		committed: Readonly<Record<string, string>>,
	): Promise<ModuleUpdaterOutcome | null> {
		const names = Object.keys(committed);
		if (names.length === 0) {
			return null;
		}
		for (const moduleName of names) {
			if (!(await this.planner.isInstalled(moduleName, committed[moduleName]))) {
				return null;
			}
		}
		const belowFloor = await this.planner.modulesBelowFloor(this.floorEnforced);
		if (belowFloor.length > 0) {
			this.report({
				type: ModuleUpdaterReportType.ROLLBACK_FLOOR_BYPASS,
				message: `launching the reverted set below the persisted floor for ${belowFloor.join(', ')}, because recovering a bricked install outranks enforcing the forced update`,
			});
		}
		const launchAttempt = await this.store.recordLaunchAttempt();
		this.emit(ModuleUpdaterStatus.LAUNCHING);
		return {
			status: ModuleUpdaterStatus.LAUNCHING,
			committed,
			rolledBack: true,
			belowFloor,
			launchAttempt,
		};
	}

	private blockUpdateRequired(
		reason: ModuleUpdaterBlockReason,
		modules: ReadonlyArray<string>,
		message: string,
		{
			detail = null,
			error = null,
			updateServerUnreachable = false,
		}: {
			readonly detail?: ModuleUpdaterDetail | null;
			readonly error?: unknown;
			readonly updateServerUnreachable?: boolean;
		} = {},
	): ModuleUpdaterOutcome {
		this.report({type: ModuleUpdaterReportType.BLOCKED, message: `${reason}: ${message}`, error});
		this.emit(ModuleUpdaterStatus.BLOCKED_UPDATE_REQUIRED, {detail});
		return {
			status: ModuleUpdaterStatus.BLOCKED_UPDATE_REQUIRED,
			reason,
			modules,
			message,
			updateServerUnreachable,
		};
	}

	private report({
		type,
		module: moduleName = null,
		message,
		error = null,
	}: {
		readonly type: ModuleUpdaterReportType;
		readonly module?: string | null;
		readonly message: string;
		readonly error?: unknown;
	}): void {
		this.reporter({type, module: moduleName, message, sampleRate: 1, error});
	}

	private emit(
		status: ModuleUpdaterStatus,
		patch: {
			readonly detail?: ModuleUpdaterDetail | null;
		} = {},
	): void {
		this.lastState = {
			status,
			current: null,
			total: null,
			progress: null,
			seconds: null,
			moduleName: null,
			detail: patch.detail ?? null,
			receivedBytes: null,
			totalBytes: null,
			bytesPerSecond: null,
			stalled: false,
		};
		if (this.splashAttached) {
			this.onState(this.lastState);
		}
	}
}
