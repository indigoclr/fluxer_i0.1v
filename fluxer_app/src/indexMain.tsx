// SPDX-License-Identifier: AGPL-3.0-or-later

// The 16 direct imports below are mirrored, in order, by the
// sequential eager startup diagnostics in index.tsx; keep both
// lists in sync when adding or removing a direct import here.
import '@fluxer/schema/src/ZodJitless';
import '@app/app/AbortSignalPolyfill';
import {
	loadDocumentDomainMigrationSide,
	runDomainMigrationPreMount,
} from '@app/features/app/domain_migration/DomainMigrationPreMount';
import {installRuntimeConfigEffects} from '@app/features/app/state/RuntimeConfigEffects';
import {captureAccountHandoffFromLocation} from '@app/features/auth/state/AccountHandoffCapture';
import {whenBootFrameSettled} from '@app/features/boot_state/BootFrameGate';
import {installImageRetention} from '@app/features/messaging/utils/ImageRetention';
import {startAppStorage} from '@app/features/platform/state/AppStorageBootstrap';
import {installBrowserStorageAccessProtection} from '@app/features/platform/state/ProtectedWebStorage';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {installChunkIntegrityRecovery} from '@app/features/platform/utils/ChunkIntegrityRecovery';
import {loadLazyModule} from '@app/features/platform/utils/LazyModuleLoader';
import {installUnhandledRejectionReporter} from '@app/features/platform/utils/UnhandledRejectionReporter';
import {captureCustomCssOffFromLocation} from '@app/features/theme_settings/state/CustomCssOff';
import {PASSKEY_BRIDGE_PATH} from '@fluxer/constants/src/PasskeyConstants';
import {configure} from 'mobx';

const logger = new Logger('index');

// Startup-stage records for the desktop startup proof: in proof mode
// the main process forwards the renderer console into its log, so the
// last stage reached names where a renderer that never confirms its
// launch stopped (storage, runApp, mount, preload absence). Outside
// proof mode these are ordinary console lines. Confirm semantics are
// unchanged: confirmLaunch still fires only after runApp resolves.
function startupStage(stage: string): void {
	console.info(`[startup-stage] ${stage}`);
}

function loadAppBootstrap() {
	return loadLazyModule(() => import(/* webpackChunkName: "app-bootstrap" */ '@app/app/AppBootstrap'));
}

async function bootstrap(): Promise<void> {
	startupStage('entry');
	// Debug error counters from the earliest boot point (2026-12-18
	// 21:44 JST): counts by error name only, never message text.
	void loadLazyModule(
		() => import('@app/features/voice/studio/NonAudioDebugDiagnostics'),
	)
		.then((mod) => mod.installDebugErrorCounters())
		.catch(() => undefined);
	await whenBootFrameSettled();
	startupStage('boot-frame-settled');
	captureAccountHandoffFromLocation();
	captureCustomCssOffFromLocation();
	installBrowserStorageAccessProtection();
	installUnhandledRejectionReporter();
	installChunkIntegrityRecovery();

	configure({disableErrorBoundaries: true, enforceActions: 'observed'});

	installRuntimeConfigEffects();
	installImageRetention(document);
	const passkeyBridgeSide =
		window.location.pathname === PASSKEY_BRIDGE_PATH ? await loadDocumentDomainMigrationSide() : null;
	if (passkeyBridgeSide !== null) {
		startupStage('passkey-bridge');
		const {runPasskeyBridge} = await loadAppBootstrap();
		await runPasskeyBridge(passkeyBridgeSide);
		return;
	}
	if (await runDomainMigrationPreMount()) {
		startupStage('domain-migration-pre-mount-returned');
		return;
	}
	startupStage('domain-migration-done');
	startupStage('storage-start');
	const [storageBootstrap, {runApp}] = await Promise.all([startAppStorage(), loadAppBootstrap()]);
	startupStage('storage-done');
	startupStage('runApp-start');
	await runApp(storageBootstrap);
	startupStage('runApp-done');
	// Closed-popup long-term debug recording (2026-12-18 21:42 JST):
	// lazy-loaded after boot so startup never waits on the debug
	// surface, and a load failure leaves the app untouched.
	void loadLazyModule(
		() => import('@app/features/ui/action_menu/items/AudioDebugMenuSection'),
	)
		.then((mod) => mod.startAudioDebugBackgroundRecording())
		.catch(() => undefined);
	confirmDesktopLaunch();
}

function confirmDesktopLaunch(): void {
	const confirmLaunch = globalThis.window?.electron?.desktopModules?.confirmLaunch;
	if (confirmLaunch == null) {
		// Distinguish preload absence from a stopped bootstrap: this
		// stage only prints when runApp already resolved.
		startupStage('confirm-preload-absent');
		return;
	}
	startupStage('confirm-call');
	confirmLaunch()
		.then(() => {
			startupStage('confirm-resolved');
		})
		.catch((error: unknown) => {
			startupStage(`confirm-rejected: ${error instanceof Error ? error.message : String(error)}`);
			logger.warn('Failed to confirm the desktop launch:', error);
		});
}

async function showBootstrapError(error: unknown): Promise<void> {
	const {reportBootstrapError} = await loadLazyModule(() => import('@app/app/BootstrapErrorMount'));
	await reportBootstrapError(error);
}

function showPlainBootstrapError(): void {
	const container = document.getElementById('root');
	if (!container) {
		return;
	}
	const title = document.createElement('p');
	title.textContent = 'Failed to start';
	const retry = document.createElement('button');
	retry.type = 'button';
	retry.textContent = 'Try again';
	retry.addEventListener('click', () => window.location.reload());
	container.replaceChildren(title, retry);
}

bootstrap().catch((error: unknown) => {
	startupStage(`bootstrap-error: ${error instanceof Error ? error.message : String(error)}`);
	showBootstrapError(error).catch((renderError: unknown) => {
		logger.error('Failed to bootstrap app:', error);
		logger.error('Failed to show the bootstrap error screen:', renderError);
		showPlainBootstrapError();
	});
});
