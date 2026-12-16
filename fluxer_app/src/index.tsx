// SPDX-License-Identifier: AGPL-3.0-or-later

import '@app/app/BootShell.css';
import '@fluxer/fonts/css/fluxer-sans.css';
import '@fluxer/fonts/css/fluxer-mono.css';
import '@fluxer/fonts/css/variables.css';
import '@fluxer/fonts/css/locale-fallbacks.css';
import '@app/app/font-fallback.css';
import '@app/app/fonts/fallback/fallback-faces.css';
import '@app/app/globals.css';
import '@app/features/theme/styles/generated/color-system.css';
import '@app/features/theme/styles/generated/message-layout.css';
import '@app/features/theme/styles/preflight.css';
import {runSequentialStartupImports} from '@app/app/StartupImportDiagnostics';

// Startup-stage records (see indexMain): this line proves the entry
// chunk itself evaluated; the sequential eager markers below name
// which of indexMain's 16 direct imports stops settling (Windows
// arm64, 2026.1216.56: index-entry printed, every asset 200, then
// the indexMain import neither settled nor rejected). The list
// mirrors indexMain's static import order, so evaluation order is
// unchanged; indexMain itself is the final step and its static
// imports are already evaluated by then. The catch names an
// import-graph rejection that would otherwise be silent before
// indexMain's entry stage.
//
// 2026.1216.57 narrowed the synchronous block (heartbeat never
// printed) to RuntimeConfigEffects evaluation, so its six direct
// dependencies are loaded first, in RuntimeConfigEffects' own
// static import order, as RuntimeConfigEffects/<name> steps. The
// last import-start without import-done names the stopping
// dependency; if all six finish and RuntimeConfigEffects itself
// stops, the block is in its own module body. Keep both lists in
// sync with indexMain and RuntimeConfigEffects respectively.
//
// 2026.1216.58 narrowed it further to RestTransport evaluation
// (InstanceSnapshotStore/RuntimeConfig/RuntimeDocumentBranding
// finished, RestTransport import-start at elapsedMs=35, heartbeat
// still never printed), so RestTransport's value imports are
// loaded first, in RestTransport's own static import order, as
// RestTransport/<name> steps (type-only imports evaluate nothing
// and are omitted). Keep that list in sync with RestTransport.
//
// 2026.1216.59 proved the @lingui/core/macro step itself was a
// diagnostic artifact: macros are compile-time transforms, so a
// runtime dynamic import of the macro entry never settles on
// either architecture. That step is removed (the other 14 keep
// their order); macro, type-only and other compile-time-only
// imports must never become diagnostic steps, enforced by
// StartupImportDiagnostics.test.ts. If all 14 finish and
// RestTransport itself stops, the block is in its module body.
console.info('[startup-stage] index-entry');
void runSequentialStartupImports([
	{name: 'ZodJitless', load: () => import(/* webpackMode: "eager" */ '@fluxer/schema/src/ZodJitless')},
	{name: 'AbortSignalPolyfill', load: () => import(/* webpackMode: "eager" */ '@app/app/AbortSignalPolyfill')},
	{
		name: 'DomainMigrationPreMount',
		load: () =>
			import(
				/* webpackMode: "eager" */ '@app/features/app/domain_migration/DomainMigrationPreMount'
			),
	},
	{
		name: 'RuntimeConfigEffects/InstanceSnapshotStore',
		load: () => import(/* webpackMode: "eager" */ '@app/features/app/state/InstanceSnapshotStore'),
	},
	{
		name: 'RuntimeConfigEffects/RuntimeConfig',
		load: () => import(/* webpackMode: "eager" */ '@app/features/app/state/RuntimeConfig'),
	},
	{
		name: 'RuntimeConfigEffects/RuntimeDocumentBranding',
		load: () => import(/* webpackMode: "eager" */ '@app/features/app/state/RuntimeDocumentBranding'),
	},
	{
		name: 'RestTransport/AccountRestriction',
		load: () => import(/* webpackMode: "eager" */ '@app/features/auth/state/AccountRestriction'),
	},
	{
		name: 'RestTransport/DesktopLocalAppRuntime',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/DesktopLocalAppRuntime'),
	},
	{
		name: 'RestTransport/AccountScopedWork',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/state/AccountScopedWork'),
	},
	{
		name: 'RestTransport/EndpointError',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/types/EndpointError'),
	},
	{
		name: 'RestTransport/URLOriginUtils',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/URLOriginUtils'),
	},
	{
		name: 'RestTransport/AppLogger',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/utils/AppLogger'),
	},
	{
		name: 'RestTransport/NativeUtils',
		load: () => import(/* webpackMode: "eager" */ '@app/features/ui/utils/NativeUtils'),
	},
	{
		name: 'RestTransport/ApiErrorCodes',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/constants/src/ApiErrorCodes'),
	},
	{
		name: 'RestTransport/Headers',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/constants/src/Headers'),
	},
	{
		name: 'RestTransport/HttpConstants',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/constants/src/HttpConstants'),
	},
	{
		name: 'RestTransport/DateConstants',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/date_utils/src/DateConstants'),
	},
	{
		name: 'RestTransport/LocalAppRouteContract',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/desktop_ipc/src/LocalAppRouteContract'),
	},
	{
		name: 'RestTransport/RecordGuards',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/record_utils/src/RecordGuards'),
	},
	{
		name: 'RestTransport/lingui-core',
		load: () => import(/* webpackMode: "eager" */ '@lingui/core'),
	},
	{
		name: 'RuntimeConfigEffects/RestTransport',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/transport/RestTransport'),
	},
	{
		name: 'RuntimeConfigEffects/NativeUtils',
		load: () => import(/* webpackMode: "eager" */ '@app/features/ui/utils/NativeUtils'),
	},
	{name: 'RuntimeConfigEffects/mobx', load: () => import(/* webpackMode: "eager" */ 'mobx')},
	{
		name: 'RuntimeConfigEffects',
		load: () => import(/* webpackMode: "eager" */ '@app/features/app/state/RuntimeConfigEffects'),
	},
	{
		name: 'AccountHandoffCapture',
		load: () => import(/* webpackMode: "eager" */ '@app/features/auth/state/AccountHandoffCapture'),
	},
	{name: 'BootFrameGate', load: () => import(/* webpackMode: "eager" */ '@app/features/boot_state/BootFrameGate')},
	{
		name: 'ImageRetention',
		load: () => import(/* webpackMode: "eager" */ '@app/features/messaging/utils/ImageRetention'),
	},
	{
		name: 'AppStorageBootstrap',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/state/AppStorageBootstrap'),
	},
	{
		name: 'ProtectedWebStorage',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/state/ProtectedWebStorage'),
	},
	{name: 'AppLogger', load: () => import(/* webpackMode: "eager" */ '@app/features/platform/utils/AppLogger')},
	{
		name: 'ChunkIntegrityRecovery',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/utils/ChunkIntegrityRecovery'),
	},
	{
		name: 'LazyModuleLoader',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/utils/LazyModuleLoader'),
	},
	{
		name: 'UnhandledRejectionReporter',
		load: () => import(/* webpackMode: "eager" */ '@app/features/platform/utils/UnhandledRejectionReporter'),
	},
	{
		name: 'CustomCssOff',
		load: () => import(/* webpackMode: "eager" */ '@app/features/theme_settings/state/CustomCssOff'),
	},
	{
		name: 'PasskeyConstants',
		load: () => import(/* webpackMode: "eager" */ '@fluxer/constants/src/PasskeyConstants'),
	},
	{name: 'mobx', load: () => import(/* webpackMode: "eager" */ 'mobx')},
	{name: 'indexMain', load: () => import(/* webpackMode: "eager" */ '@app/indexMain')},
]).catch((error: unknown) => {
	console.error(
		`[startup-stage] indexMain-import-rejected: ${error instanceof Error ? error.message : String(error)}`,
	);
});
