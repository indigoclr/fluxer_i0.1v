// SPDX-License-Identifier: AGPL-3.0-or-later

import {BUILD_CHANNEL} from '@electron/common/BuildChannel';
import {loadDesktopConfig} from '@electron/common/DesktopConfig';
import {WINDOWS_APP_USER_MODEL_ID, WINDOWS_TOAST_ACTIVATOR_CLSID} from '@electron/common/DesktopIdentity';
import {createChildLogger, writeLogFilesUnder} from '@electron/common/Logger';
import {
	hasOfflineRenderer,
	ModuleSystemLaunchDecision,
	readBundledRendererVersion,
	resolveModuleSystemLaunch,
} from '@electron/common/ModuleSystem';
import type {PortableDataDecision, PortableDataIssue} from '@electron/common/PortableData';
import {configureUserDataPath} from '@electron/common/UserDataPath';
import {isStartMinimizedLaunch} from '@electron/main/AutostartLaunch';
import {decryptBootStatePrewarm, prewarmBootState, whenBootStatePrewarmed} from '@electron/main/BootState';
import {appendWindowsGpuDriverWorkaroundSwitches} from '@electron/main/ChromiumRuntime';
import {prewarmSystemCertificateStore} from '@electron/main/DesktopTrustedCertificates';
import {relaunchStableLaunchPath} from '@electron/main/LinuxLaunchPath';
import {getDesktopLocalAppProtocol} from '@electron/main/LocalAppProtocol';
import {t} from '@electron/main/MainI18n';
import {MAIN_WINDOW_LIVE_FRAME_WAIT_MS} from '@electron/main/MainWindowReveal';
import {
	armOpenUrlForwarding,
	armSecondInstanceForwarding,
	hasQuitStarted,
	markModuleLaunchGranted,
	observeRendererLaunchConfirmed,
	onMainWindowCreated,
	onMainWindowReady,
	setCommittedModuleFiles,
	setSecondInstanceSink,
	settleStartupWindow,
} from '@electron/main/ModuleBootHandoff';
import {getModuleStoreRoot, type ModuleLaunchAttempt, ModuleStore} from '@electron/main/ModuleStore';
import {
	ModuleUpdater,
	ModuleUpdaterDetail,
	type ModuleUpdaterOutcome,
	type ModuleUpdaterSplashState,
	ModuleUpdaterStatus,
} from '@electron/main/ModuleUpdater';
import {armNativeProbeCache} from '@electron/main/NativeProbeCache';
import {applyPreReadyChromiumConfiguration} from '@electron/main/PreReadyChromium';
import {buildSplashDiagnosticsText} from '@electron/main/SplashDiagnostics';
import {
	closeSplashWindow,
	focusSplashWindow,
	onSplashCopyDiagnostics,
	onSplashNetworkOnline,
	onSplashOpenLogs,
	onSplashQuit,
	onSplashRetry,
	openSplashWindow,
	SplashAction,
	type SplashState,
	type SplashStatus,
	setSplashState,
} from '@electron/main/SplashWindow';
import {createWindow, getMainWindow} from '@electron/main/Window';
import {repairWindowsShortcuts} from '@electron/main/WindowsShortcuts';
import {app, clipboard, dialog, shell} from 'electron';

declare const __FLUXER_MAIN_APP_OUTPUT_FILE__: string;

// Official updater (Velopack) removed 2026-12-14: no VelopackApp hooks,
// no self-update. Portable updates are manual ZIP replacement.
if (process.platform === 'win32') {
	repairWindowsShortcuts();
	app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID);
	app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
}

armOpenUrlForwarding();

const MAIN_PROCESS_ENTRY_URL = new URL(`./${__FLUXER_MAIN_APP_OUTPUT_FILE__}`, import.meta.url).href;

const HAS_OFFLINE_RENDERER = hasOfflineRenderer(import.meta.url);
const BUNDLED_RENDERER_VERSION = HAS_OFFLINE_RENDERER ? readBundledRendererVersion(import.meta.url) : null;

// Stable-only build: turning the module system off was a development-channel
// affordance, so a disable request is never honoured here.
const MODULE_SYSTEM_LAUNCH = resolveModuleSystemLaunch({hasOfflineRenderer: false});

const MODULE_LAUNCH_PERMIT = Symbol('fluxer.desktop.moduleLaunchPermit');

const NETWORK_SPLASH_GRACE_MS = 500;

interface ModuleLaunchPermit {
	readonly [MODULE_LAUNCH_PERMIT]: true;
	readonly unreachable: boolean;
	readonly rolledBack: boolean;
	readonly belowFloor: ReadonlyArray<string>;
	readonly launchAttempt: ModuleLaunchAttempt;
}

type BootstrapLogger = ReturnType<typeof createChildLogger>;

const SPLASH_STATUS_BY_UPDATER_STATUS: Readonly<Record<ModuleUpdaterStatus, SplashStatus>> = Object.freeze({
	checking: 'checking-for-updates',
	downloading: 'downloading-updates',
	installing: 'installing-updates',
	verifying: 'verifying',
	'retry-wait': 'update-failure',
	'blocked-update-required': 'blocked-update-required',
	'blocked-shell-update': 'blocked-shell-update',
	launching: 'launching',
	'unreachable-launch': 'unreachable-launch',
});

function toSplashState(state: ModuleUpdaterSplashState): SplashState {
	return {
		status: state.stalled ? 'download-stalled' : SPLASH_STATUS_BY_UPDATER_STATUS[state.status],
		current: state.current,
		total: state.total,
		progress: state.progress,
		seconds: state.seconds,
		receivedBytes: state.receivedBytes,
		totalBytes: state.totalBytes,
		bytesPerSecond: state.bytesPerSecond,
		message: state.detail === ModuleUpdaterDetail.STORAGE_FULL ? t('desktop.splash.notEnoughDiskSpace') : null,
	};
}

function unhandledModuleUpdaterOutcome(outcome: never): never {
	throw new Error(`Unhandled module updater outcome: ${JSON.stringify(outcome)}`);
}

function reportModuleLaunch(permit: ModuleLaunchPermit, logger: BootstrapLogger): void {
	logger.info('Module convergence granted a launch permit', {
		unreachable: permit.unreachable,
		rolledBack: permit.rolledBack,
		belowFloor: permit.belowFloor,
	});
	if (permit.belowFloor.length > 0) {
		logger.warn(
			'Launching a module set the persisted floor forbids, because the rollback path deliberately outranks the forced update',
			{modules: permit.belowFloor},
		);
	}
}

async function runBootstrap(): Promise<void> {
	const logger = createChildLogger('Bootstrap');
	const userDataConfig = configureProcessStorage();
	if (!app.requestSingleInstanceLock()) {
		logger.info('Another instance already holds the single instance lock, forwarding this launch and quitting');
		app.quit();
		return;
	}
	armSecondInstanceForwarding();
	prewarmBootState(userDataConfig.base);
	loadDesktopConfig(userDataConfig.base);
	applyPreReadyChromiumConfiguration(process.argv);
	getDesktopLocalAppProtocol().registerSchemes();
	const modulesEnabled =
		MODULE_SYSTEM_LAUNCH.kind === ModuleSystemLaunchDecision.ENABLED ||
		MODULE_SYSTEM_LAUNCH.kind === ModuleSystemLaunchDecision.ENABLED_WITH_IGNORED_DISABLE_REQUEST;
	const storeOpening = modulesEnabled
		? ModuleStore.open({
				root: getModuleStoreRoot(userDataConfig.base),
				shellVersion: app.getVersion(),
				releaseChannel: BUILD_CHANNEL,
			})
		: null;
	void storeOpening?.catch(() => undefined);
	const mainApp: typeof import('@electron/main/index') = await import(MAIN_PROCESS_ENTRY_URL);
	if (!mainApp.prepareMainProcess() || hasQuitStarted()) return;
	if (!modulesEnabled && !HAS_OFFLINE_RENDERER) {
		await refuseUnsupportedBuild('the module system is turned off and this build has no offline renderer');
		return;
	}
	let launchBlocked = false;
	const moduleReady =
		storeOpening === null
			? Promise.resolve()
			: runModuleBootstrap(userDataConfig, storeOpening, () => {
					launchBlocked = true;
					getMainWindow()?.destroy();
				});
	let resolveStorageReady!: (accountKey: Promise<string | null>) => void;
	const storageReady = new Promise<string | null>((resolve) => {
		resolveStorageReady = resolve;
	});
	const bootStateReady = whenBootStatePrewarmed(null);
	const localProtocol = getDesktopLocalAppProtocol();
	const windowCreated = new Promise<void>((resolve) => onMainWindowCreated(() => resolve()));
	const frameAdmission = localProtocol
		.prepareBootFrame(moduleReady, async (format) => {
			await Promise.all([bootStateReady, storageReady, windowCreated]);
			void mainApp.prepareStartupBootFrame(format, storageReady).catch((error: unknown) => {
				if (!hasQuitStarted()) logger.warn('Failed to prepare the native boot frame', {error});
			});
		})
		.catch((error: unknown) => {
			if (!hasQuitStarted()) logger.warn('Failed to admit the served renderer boot frame', {error});
		});
	await appendWindowsGpuDriverWorkaroundSwitches();
	await app.whenReady();
	const whenReadyMs = process.uptime() * 1000;
	if (hasQuitStarted()) return;
	mainApp.initializeMainWindowStartup();
	decryptBootStatePrewarm();
	prewarmSystemCertificateStore();

	let resolveRendererReady!: (bootSession: boolean | null) => void;
	let rejectRendererReady!: (error: unknown) => void;
	const rendererReadiness = new Promise<boolean | null>((resolve, reject) => {
		resolveRendererReady = resolve;
		rejectRendererReady = reject;
	});
	void rendererReadiness.catch(() => undefined);
	let startupIndexServed = false;
	localProtocol.register({
		rendererReadiness,
		bootStatePrewarmed: () => {
			if (startupIndexServed) return whenBootStatePrewarmed();
			startupIndexServed = true;
			return bootStateReady;
		},
		admitBootFrame: mainApp.admitStartupBootFrame,
		readBootSession: mainApp.readBootSession,
	});
	const createStartupWindow = (): void => {
		if (hasQuitStarted() || launchBlocked || getMainWindow() !== null) return;
		const startedAt = Date.now();
		try {
			createWindow({
				startHidden: isStartMinimizedLaunch(),
				rendererReadiness,
				liveFrameDeadlineMs: whenReadyMs + MAIN_WINDOW_LIVE_FRAME_WAIT_MS,
			});
		} finally {
			logger.info('[Startup] Phase completed', {phase: 'create-window', durationMs: Date.now() - startedAt});
		}
	};
	let initialWindowDispatched = false;
	void moduleReady
		.then(() => {
			launchBlocked = false;
			if (initialWindowDispatched) createStartupWindow();
		})
		.catch(rejectRendererReady);
	if (hasQuitStarted()) return;
	initialWindowDispatched = true;
	createStartupWindow();
	resolveStorageReady(mainApp.openStartupAppStorage());
	void mainApp.startMainApp(moduleReady, storageReady, frameAdmission).then(
		(bootSession) => {
			if (hasQuitStarted()) return;
			createStartupWindow();
			resolveRendererReady(bootSession);
			settleStartupWindow();
			void mainApp.finishMainAppStartup().catch((error: unknown) => {
				if (!hasQuitStarted()) logger.error('Deferred main initialization failed', error);
			});
		},
		(error: unknown) => {
			rejectRendererReady(error);
			if (hasQuitStarted()) return;
			logger.error('Failed to initialize the main app', error);
			getMainWindow()?.destroy();
			app.quit();
		},
	);
}

async function refuseUnsupportedBuild(reason: string): Promise<never> {
	const logger = createChildLogger('Bootstrap');
	logger.error('This build cannot start a renderer, refusing to launch', {reason});
	process.stderr.write(`Fluxer cannot start: ${reason}\n`);
	await app.whenReady();
	openSplashWindow();
	setSplashState({status: 'blocked-unsupported-build', action: SplashAction.QUIT});
	onSplashQuit(() => {
		app.quit();
	});
	return new Promise<never>(() => {});
}

const PORTABLE_ISSUE_MESSAGE_KEYS: Readonly<Record<PortableDataIssue['kind'], string>> = Object.freeze({
	'read-only': 'desktop.portable.readOnly',
	'not-writable': 'desktop.portable.notWritable',
	'insufficient-space': 'desktop.portable.insufficientSpace',
	'path-too-long': 'desktop.portable.pathTooLong',
	unknown: 'desktop.portable.unknown',
});

/**
 * Portable data could not be used (read-only USB stick, no permission, disk
 * nearly full...). Explain and let the user choose; never silently switch
 * to the standard data folder.
 */
function askPortableDataDecision(issue: PortableDataIssue): PortableDataDecision {
	const logger = createChildLogger('Bootstrap');
	logger.warn('Portable data directory is not usable as-is', {...issue});
	const canContinue = issue.kind === 'insufficient-space';
	const buttons = [
		...(canContinue ? [t('desktop.portable.continueAnyway')] : []),
		t('desktop.portable.chooseFolder'),
		t('desktop.portable.useStandard'),
		t('desktop.splash.quit'),
	];
	let choice: number;
	try {
		choice = dialog.showMessageBoxSync({
			type: 'warning',
			title: t('desktop.portable.unusableTitle'),
			message: t(PORTABLE_ISSUE_MESSAGE_KEYS[issue.kind]),
			detail: t('desktop.portable.detail', {path: issue.base}),
			buttons,
			defaultId: 0,
			cancelId: buttons.length - 1,
			noLink: true,
		});
	} catch (error) {
		logger.error('Failed to present the portable data notice', error);
		process.stderr.write(`Fluxer cannot use its portable data folder: ${issue.base} (${issue.kind})\n`);
		return {action: 'quit'};
	}
	const action = buttons[choice];
	if (action === t('desktop.portable.continueAnyway')) return {action: 'continue'};
	if (action === t('desktop.portable.useStandard')) return {action: 'standard'};
	if (action === t('desktop.portable.chooseFolder')) {
		try {
			const picked = dialog.showOpenDialogSync({
				title: t('desktop.portable.chooseFolderTitle'),
				properties: ['openDirectory', 'createDirectory'],
			});
			if (picked?.[0]) return {action: 'custom', base: picked[0]};
		} catch (error) {
			logger.error('Failed to present the portable data folder picker', error);
		}
	}
	return {action: 'quit'};
}

function configureProcessStorage(): ReturnType<typeof configureUserDataPath> {
	const userDataConfig = configureUserDataPath({onPortableDataIssue: askPortableDataDecision});
	if (userDataConfig.portableIssue != null) {
		createChildLogger('Bootstrap').warn('Continuing with a portable data issue', {
			...userDataConfig.portableIssue,
			usedStandardFallback: userDataConfig.usedStandardFallback,
			base: userDataConfig.base,
		});
	}
	if (userDataConfig.portable) {
		writeLogFilesUnder(app.getPath('logs'));
	}
	armNativeProbeCache(userDataConfig.base);
	return userDataConfig;
}

async function runModuleBootstrap(
	userDataConfig: ReturnType<typeof configureUserDataPath>,
	storeOpening: Promise<ModuleStore>,
	onLaunchBlocked: () => void,
): Promise<void> {
	const logger = createChildLogger('Bootstrap');
	if (MODULE_SYSTEM_LAUNCH.kind === ModuleSystemLaunchDecision.ENABLED_WITH_IGNORED_DISABLE_REQUEST) {
		logger.warn(
			'Ignoring the --fluxer-no-module-system override; the stable-only build cannot turn the module system off',
		);
	}

	const startMinimized = isStartMinimizedLaunch();
	let networkSplashTimer: NodeJS.Timeout | null = null;
	let launchGranted = false;
	let splashOpenedAt: number | null = null;
	const openLaunchSplash = (): void => {
		splashOpenedAt ??= Date.now();
		if (app.isReady()) {
			if (!hasQuitStarted()) openSplashWindow();
		} else {
			void app.whenReady().then(() => {
				if (!hasQuitStarted() && !launchGranted) openSplashWindow();
			});
		}
	};
	const armNetworkSplash = (): void => {
		if (hasQuitStarted() || startMinimized || launchGranted || networkSplashTimer != null) return;
		networkSplashTimer = setTimeout(() => {
			networkSplashTimer = null;
			if (hasQuitStarted() || launchGranted) return;
			logger.info('The launch is waiting on local module setup, opening the splash');
			openLaunchSplash();
		}, NETWORK_SPLASH_GRACE_MS);
	};
	const disarmNetworkSplash = (): void => {
		if (networkSplashTimer != null) {
			clearTimeout(networkSplashTimer);
			networkSplashTimer = null;
		}
	};

	let diagnosticsSource: {
		readonly store: ModuleStore;
		readonly updater: ModuleUpdater;
	} | null = null;
	const resolveLogsPath = (): string | null => {
		try {
			return app.getPath('logs');
		} catch {
			return null;
		}
	};
	const collectSplashDiagnostics = async (): Promise<string> => {
		const updaterDiagnostics = diagnosticsSource?.updater.diagnostics() ?? null;
		const packageOrigin = 'none (module updates removed)';
		const proxyRoute: string | null = null;
		const state = updaterDiagnostics?.state ?? null;
		return buildSplashDiagnosticsText({
			generatedAt: Date.now(),
			splashOpenedAt,
			appVersion: app.getVersion(),
			channel: BUILD_CHANNEL,
			platform: process.platform,
			arch: process.arch,
			osVersion: process.getSystemVersion(),
			electronVersion: process.versions.electron ?? 'unknown',
			logsPath: resolveLogsPath(),
			userDataPath: userDataConfig.base,
			packageOrigin,
			proxyRoute,
			splashStatus: state == null ? null : (toSplashState(state).status ?? null),
			updaterStatus: state?.status ?? null,
			pendingModule: state?.moduleName ?? null,
			receivedBytes: state?.receivedBytes ?? null,
			totalBytes: state?.totalBytes ?? null,
			bytesPerSecond: state?.bytesPerSecond ?? null,
			committed: diagnosticsSource?.store.getCommitted() ?? {},
			lastError: updaterDiagnostics?.lastError ?? null,
			lastErrorAt: updaterDiagnostics?.lastErrorAt ?? null,
		});
	};
	const armSplashActions = (): void => {
		onSplashQuit(() => {
			logger.info('The splash requested a quit');
			app.quit();
		});
		onSplashRetry(() => {
			logger.info('The splash requested a retry, relaunching');
			relaunchStableLaunchPath();
			app.exit(0);
		});
		onSplashNetworkOnline(() => {
			logger.info('The splash reported the network is back');
		});
		onSplashOpenLogs(() => {
			const logsPath = resolveLogsPath();
			if (logsPath == null) return;
			void shell.openPath(logsPath).then((failure) => {
				if (failure.length > 0) {
					logger.warn('Failed to open the logs folder from the splash', {failure});
				}
			});
		});
		onSplashCopyDiagnostics(() => {
			void collectSplashDiagnostics()
				.then((text) => {
					clipboard.writeText(text);
					logger.info('Copied updater diagnostics from the splash');
				})
				.catch((error: unknown) => {
					logger.error('Failed to copy updater diagnostics', error);
				});
		});
	};
	armSplashActions();

	const showBlockedSplash = (status: SplashStatus, message: string | null = null): void => {
		disarmNetworkSplash();
		onLaunchBlocked();
		openLaunchSplash();
		setSplashState({status, action: SplashAction.RETRY, message});
		setSecondInstanceSink(focusSplashWindow);
	};
	const blockUntilRelaunch = (status: SplashStatus, message: string | null = null): Promise<never> => {
		showBlockedSplash(status, message);
		return new Promise<never>(() => {});
	};

	try {
		let store: ModuleStore;
		try {
			store = await storeOpening;
		} catch (error) {
			logger.error('Failed to open the module store', error);
			await blockUntilRelaunch('blocked-update-required');
			return;
		}

		if (hasQuitStarted()) return;
		if (store.recoveredUnreadableState != null) {
			logger.warn('The module state was unreadable, set it aside and started from a clean state', {
				setAside: store.recoveredUnreadableState,
			});
		}
		// Official update mechanism removed (2026-12-14): launch uses only
		// bundled/installed local modules and never contacts an update
		// server. Manual ZIP replacement updates the portable build;
		// data/ is preserved.
		logger.info('Module updates are removed; launching local modules only');
		const updater = new ModuleUpdater({
			store,
			shellVersion: app.getVersion(),
			hasOfflineRenderer: HAS_OFFLINE_RENDERER,
			bundledRendererVersion: BUNDLED_RENDERER_VERSION,
			preferUnversionedBundle: app.isPackaged,
			onState: (state) => {
				if (hasQuitStarted()) return;
				if (state.status !== ModuleUpdaterStatus.LAUNCHING && state.status !== ModuleUpdaterStatus.UNREACHABLE_LAUNCH) {
					armNetworkSplash();
				}
				setSplashState(toSplashState(state));
			},
			report: (report) => {
				logger.warn('Module updater report', {
					type: report.type,
					module: report.module,
					message: report.message,
					sampleRate: report.sampleRate,
					error: report.error,
				});
			},
		});
		diagnosticsSource = {store, updater};

		const runModuleUpdateAttempt = async (): Promise<ModuleLaunchPermit | null> => {
			let outcome: ModuleUpdaterOutcome;
			try {
				outcome = await updater.launchLocal();
			} catch (error) {
				logger.error('The module updater failed', error);
				return await blockUntilRelaunch('blocked-update-required');
			}
			switch (outcome.status) {
				case 'launching':
					return {
						[MODULE_LAUNCH_PERMIT]: true,
						unreachable: false,
						rolledBack: outcome.rolledBack,
						belowFloor: outcome.belowFloor,
						launchAttempt: outcome.launchAttempt,
					};
				case 'unreachable-launch':
					return {
						[MODULE_LAUNCH_PERMIT]: true,
						unreachable: true,
						rolledBack: false,
						belowFloor: [],
						launchAttempt: outcome.launchAttempt,
					};
				case 'blocked-update-required':
					logger.warn('The module update is blocked', {
						reason: outcome.reason,
						modules: outcome.modules,
						message: outcome.message,
						updateServerUnreachable: outcome.updateServerUnreachable,
					});
					return await blockUntilRelaunch('blocked-update-required');
				default:
					return unhandledModuleUpdaterOutcome(outcome);
			}
		};

		const runModuleUpdateLoop = async (): Promise<ModuleLaunchPermit> => {
			for (;;) {
				if (hasQuitStarted()) return await new Promise<never>(() => {});
				const permit = await runModuleUpdateAttempt();
				if (permit !== null) {
					return permit;
				}
			}
		};

		let servedModules: Readonly<Record<string, string>> = {};
		let servedModulesUpdate: Promise<void> = Promise.resolve();
		const serveModules = (resolveModules: () => Readonly<Record<string, string>>): Promise<void> => {
			const update = async (): Promise<void> => {
				const selection = await updater.selectServedModules(resolveModules());
				setCommittedModuleFiles(store.storeRoot, await store.buildModuleIndex(selection.modules));
				servedModules = selection.modules;
				logger.info(
					`Serving the renderer: source=${selection.renderer.source} version=${selection.renderer.version ?? 'unknown'} bundled=${selection.renderer.bundledVersion ?? 'none'}`,
				);
			};
			const started = servedModulesUpdate.then(update, update);
			servedModulesUpdate = started.catch(() => undefined);
			return started;
		};
		const refreshModuleRoots = (modules: Readonly<Record<string, string>>): Promise<void> =>
			serveModules(() => modules);
		const armMainWindowHandoff = (
			updaterInstance: ModuleUpdater,
			launchAttempt: ModuleLaunchAttempt,
			onLaunchSettled: () => void,
		): void => {
			onMainWindowReady(() => {
				closeSplashWindow();
			});
			const stopObservingLaunch = observeRendererLaunchConfirmed(() => {
				stopObservingLaunch();
				void updaterInstance
					.markLaunchSucceeded(launchAttempt)
					.catch((error: unknown) => {
						logger.error('Failed to record a successful module launch', error);
					})
					.finally(onLaunchSettled);
			});
			onMainWindowCreated((window) => {
				if (window == null || window.isDestroyed()) {
					closeSplashWindow();
					return;
				}
				const closeSplashWithWindow = (): void => {
					closeSplashWindow();
				};
				window.once('closed', closeSplashWithWindow);
				onMainWindowReady(() => {
					window.removeListener('closed', closeSplashWithWindow);
				});
			});
		};

		const permit = await runModuleUpdateLoop();
		if (hasQuitStarted()) return;
		launchGranted = true;
		disarmNetworkSplash();
		markModuleLaunchGranted();
		await refreshModuleRoots(permit.launchAttempt.committed);
		if (hasQuitStarted()) return;
		armMainWindowHandoff(updater, permit.launchAttempt, () => {});
		app.once('before-quit', () => {
			closeSplashWindow();
		});
		if (hasQuitStarted()) {
			logger.info('The app started quitting during module convergence, not launching the main app');
			return;
		}
		reportModuleLaunch(permit, logger);
	} catch (error) {
		logger.error('The module bootstrap failed unexpectedly', error);
		await blockUntilRelaunch('blocked-update-required');
	}
}

void runBootstrap().catch((error: unknown) => {
	process.stderr.write(`The module bootstrap rejected before it could report: ${String(error)}\n`);
	process.exit(1);
});
