// SPDX-License-Identifier: AGPL-3.0-or-later

const {execFile} = require('node:child_process');
const {createHash} = require('node:crypto');
const {readFileSync} = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {promisify} = require('node:util');
const execFileAsync = promisify(execFile);
const {verifyPackagedAppDir, verifyRendererDirectory, verifyStudioEngineBinary} = require('./scripts/package-verify.cjs');
// Stable-only portable build (2026-12-14): canary/development channels,
// their icons, entitlements and provisioning profile were removed.
const buildChannel = process.env.BUILD_CHANNEL || 'stable';
if (buildChannel !== 'stable') {
	throw new Error(`Unsupported BUILD_CHANNEL: ${buildChannel}. This build is stable-only.`);
}
const channel = {
	productName: 'Fluxer',
	linuxOptDirName: 'Fluxer',
	artifactProductName: 'Fluxer',
	appId: 'app.fluxer',
	iconDirectory: 'icons-stable',
	packageName: 'fluxer_desktop',
	linuxPackageName: 'fluxer',
	linuxDesktopId: 'app.fluxer.FluxerDesktop',
	linuxComment: 'Instant messaging and VoIP',
	protocolScheme: 'fluxer',
	macEntitlements: 'build_resources/entitlements.mac.stable.plist',
	notarize: true,
	provisioningProfile: 'build_resources/profiles/Fluxer.provisionprofile',
};
const platformArguments = new Set(process.argv.map((argument) => argument.split('=', 1)[0]));
const linuxRequested = ['--linux', '-l'].some((selector) => platformArguments.has(selector));
const macRequested = ['--mac', '--macos', '-m', '-o'].some((selector) => platformArguments.has(selector));
const windowsRequested = ['--win', '--windows', '-w'].some((selector) => platformArguments.has(selector));
let targetPlatform;
if (linuxRequested) {
	targetPlatform = 'linux';
} else if (macRequested) {
	targetPlatform = 'darwin';
} else if (windowsRequested) {
	targetPlatform = 'win32';
} else {
	targetPlatform = process.platform;
}
const isLinuxBuild = targetPlatform === 'linux';
const customLinuxElectron =
	isLinuxBuild && process.env.FLUXER_ELECTRON_DIST?.trim() ? require('./scripts/custom-electron.cjs') : null;
const linuxElectronDist = customLinuxElectron?.resolveLinuxElectronDist() ?? null;
const allowStockLinuxElectron = isLinuxBuild && process.env.FLUXER_ALLOW_STOCK_ELECTRON === '1';
const pinnedElectronVersion = require('./electron/runtime.json').electronVersion;
if (allowStockLinuxElectron && customLinuxElectron) {
	throw new Error(
		'FLUXER_ALLOW_STOCK_ELECTRON=1 cannot be combined with FLUXER_ELECTRON_DIST. Release builds package the patched Electron, and distro builds set only FLUXER_ALLOW_STOCK_ELECTRON=1.',
	);
}
const verifiedLinuxElectronArtifacts = new Map();
// Renderer + shell source proofs per platform/arch, recorded
// in beforePack and held against the packaged trees in
// afterPack: the shipped trees must be the proven source trees
// minus the source maps electron-builder strips, byte for byte.
const rendererSourceProofs = new Map();
const productName = channel.productName;
const linuxOptDirName = channel.linuxOptDirName;
const installedProductName = isLinuxBuild ? linuxOptDirName : productName;
const artifactProductName = channel.artifactProductName;
const appId = channel.appId;
const iconDir = channel.iconDirectory;
const packageName = channel.packageName;
const linuxPackageName = channel.linuxPackageName;
const linuxDesktopId = channel.linuxDesktopId;
const linuxDesktopActionIds = ['open-settings', 'new-dm'];
const linuxDesktopActionList = `${linuxDesktopActionIds.join(';')};`;
const linuxGlibcBaseline = Object.freeze({major: 2, minor: 35, patch: 0, name: 'GLIBC_2.35'});
const rpmBuildIdFilePrefix = '/usr/lib/.build-id';
const rpmBuildIdLinkFpmArgs = [
	'--rpm-rpmbuild-define',
	'_build_id_links none',
	'--rpm-rpmbuild-define',
	'_missing_build_ids_terminate_build 0',
];
const legacyLinuxStableDebPackageName = 'fluxer-app';
const legacyLinuxStableRpmPackageName = 'fluxer_app';
const legacyLinuxStablePackageNames = {
	'.deb': legacyLinuxStableDebPackageName,
	'.rpm': legacyLinuxStableRpmPackageName,
};
const legacyLinuxStableDebFpmArgs = [
	'--replaces',
	legacyLinuxStableDebPackageName,
	'--conflicts',
	legacyLinuxStableDebPackageName,
];
const legacyLinuxStableRpmFpmArgs = [
	'--replaces',
	legacyLinuxStableRpmPackageName,
	'--conflicts',
	legacyLinuxStableRpmPackageName,
];
const macOSMinimumSystemVersion = '13.0';
const metadataName = isLinuxBuild ? linuxPackageName : packageName;
if (process.env.VERSION && !process.env.BUILD_VERSION) {
	throw new Error('The desktop packaging no longer reads VERSION. Set BUILD_VERSION instead.');
}
// A development shell (BUILD_VERSION=dev, renderer stamped
// "dev") keeps the source package.json version: "dev" is not a
// package version electron-builder can stamp, and the packaged
// shell proof expects 0.0.0 beside a dev renderer.
const shellVersion =
	process.env.BUILD_VERSION && process.env.BUILD_VERSION !== 'dev'
		? process.env.BUILD_VERSION
		: process.env.BUILD_VERSION
			? null
			: readBundledRendererVersion();
const supportedTargetArchs = ['x64', 'arm64'];
const supportedMacTargetArchs = [...supportedTargetArchs, 'universal'];
const electronArch = process.env.ELECTRON_ARCH;
const cliTargetArch = supportedMacTargetArchs.find((arch) => process.argv.includes(`--${arch}`)) || null;
const targetNativeArch = electronArch || cliTargetArch;

if (electronArch && !supportedMacTargetArchs.includes(electronArch)) {
	throw new Error(`Unsupported ELECTRON_ARCH: ${electronArch}`);
}

if (targetNativeArch === 'universal' && targetPlatform !== 'darwin') {
	throw new Error(`ELECTRON_ARCH=universal is only supported for macOS builds, received platform ${targetPlatform}`);
}

if (isLinuxBuild && /\s/.test(linuxOptDirName)) {
	throw new Error(
		`Linux install directory /opt/${linuxOptDirName} contains whitespace. Chromium splits the SUID sandbox path on spaces, so the zygote fails to start on hosts without unprivileged user namespaces.`,
	);
}

const targetArchs = electronArch && electronArch !== 'universal' ? [electronArch] : supportedTargetArchs;
const macTargetArchs = targetNativeArch ? [targetNativeArch] : supportedTargetArchs;
const winGameCaptureTargetArchs =
	targetPlatform === 'win32' && targetNativeArch ? [targetNativeArch] : supportedTargetArchs;
// Native studio engine (Rust, native/studio-engine). `package:dir`
// (scripts/package-dir.mjs) builds it for the packaged platform/arch
// via scripts/build-studio-engine.mjs before invoking electron-builder,
// which copies the binary into dist-bin/; a direct electron-builder run
// still needs that build done first (`pnpm build:studio-engine`).
// Packaging FAILS when it is missing or built for the wrong
// platform/architecture (beforePack verifies dist-bin/, afterPack
// verifies the packaged copy): a release without the engine, or with
// an arm64 engine in an x64 package, must never look like a green
// build and then report "engine binary not found" for the user.
// FLUXER_ALLOW_MISSING_STUDIO_ENGINE=1 is the explicit debug-only
// opt-out; release packaging must never set it.
const studioEngineBinaryName = targetPlatform === 'win32' ? 'studio-engine.exe' : 'studio-engine';
const studioEngineDistBinDir = path.join(__dirname, 'native', 'studio-engine', 'dist-bin');
const allowMissingStudioEngine = process.env.FLUXER_ALLOW_MISSING_STUDIO_ENGINE === '1';
const winTargets = [
	{
		target: 'dir',
		arch: targetArchs,
	},
];
const fluxerNativePackages = [
	'@fluxer/app-store',
	'@fluxer/gateway-socket',
	'@fluxer/mac-app-audio',
	'@fluxer/mac-clipboard',
	'@fluxer/mac-screen-capture',
	'@fluxer/mac-sysctl',
	'@fluxer/mac-tcc',
	'@fluxer/macos-input-hook',
	'@fluxer/win-process-loopback',
	'@fluxer/win-game-capture',
	'@fluxer/win-clipboard',
	'@fluxer/win-shell',
	'@fluxer/windows-input-hook',
	'@fluxer/linux-audio-capture',
	'@fluxer/linux-portals',
	'@fluxer/linux-notifications',
	'@fluxer/linux-evdev',
	'@fluxer/linux-input-hook',
	'@fluxer/system-hunspell',
	'@fluxer/hardware-encoder',
	'@fluxer/platform-info',
	'@fluxer/webauthn',
];
const fluxerNativePackagesByPlatform = {
	darwin: [
		'@fluxer/mac-app-audio',
		'@fluxer/mac-clipboard',
		'@fluxer/mac-screen-capture',
		'@fluxer/mac-sysctl',
		'@fluxer/mac-tcc',
		'@fluxer/macos-input-hook',
		'@fluxer/platform-info',
		'@fluxer/webauthn',
		'@fluxer/hardware-encoder',
		'@fluxer/app-store',
		'@fluxer/gateway-socket',
	],
	win32: [
		'@fluxer/win-process-loopback',
		'@fluxer/win-game-capture',
		'@fluxer/win-clipboard',
		'@fluxer/win-shell',
		'@fluxer/windows-input-hook',
		'@fluxer/platform-info',
		'@fluxer/webauthn',
		'@fluxer/hardware-encoder',
		'@fluxer/app-store',
		'@fluxer/gateway-socket',
	],
	linux: [
		'@fluxer/linux-audio-capture',
		'@fluxer/linux-portals',
		'@fluxer/linux-notifications',
		'@fluxer/linux-evdev',
		'@fluxer/linux-input-hook',
		'@fluxer/system-hunspell',
		'@fluxer/platform-info',
		'@fluxer/webauthn',
		'@fluxer/hardware-encoder',
		'@fluxer/app-store',
		'@fluxer/gateway-socket',
	],
};
const nativeRuntimeFilePatterns = [
	'node_modules/@fluxer/mac-app-audio/package.json',
	'node_modules/@fluxer/mac-app-audio/index.js',
	'node_modules/@fluxer/mac-app-audio/loader-diagnostics.cjs',
	'node_modules/@fluxer/mac-app-audio/*.node',
	'node_modules/@fluxer/mac-screen-capture/package.json',
	'node_modules/@fluxer/mac-screen-capture/index.js',
	'node_modules/@fluxer/mac-screen-capture/loader-diagnostics.cjs',
	'node_modules/@fluxer/mac-screen-capture/*.node',
	'node_modules/@fluxer/mac-clipboard/package.json',
	'node_modules/@fluxer/mac-clipboard/index.js',
	'node_modules/@fluxer/mac-clipboard/loader-diagnostics.cjs',
	'node_modules/@fluxer/mac-clipboard/*.node',
	'node_modules/@fluxer/mac-sysctl/package.json',
	'node_modules/@fluxer/mac-sysctl/index.js',
	'node_modules/@fluxer/mac-sysctl/loader-diagnostics.cjs',
	'node_modules/@fluxer/mac-sysctl/*.node',
	'node_modules/@fluxer/mac-tcc/package.json',
	'node_modules/@fluxer/mac-tcc/index.js',
	'node_modules/@fluxer/mac-tcc/loader-diagnostics.cjs',
	'node_modules/@fluxer/mac-tcc/*.node',
	'node_modules/@fluxer/win-process-loopback/package.json',
	'node_modules/@fluxer/win-process-loopback/index.js',
	'node_modules/@fluxer/win-process-loopback/binding.js',
	'node_modules/@fluxer/win-process-loopback/loader-diagnostics.cjs',
	'node_modules/@fluxer/win-process-loopback/*.node',
	'node_modules/@fluxer/win-game-capture/package.json',
	'node_modules/@fluxer/win-game-capture/index.js',
	'node_modules/@fluxer/win-game-capture/loader-diagnostics.cjs',
	...winGameCaptureTargetArchs.map(
		(arch) => `node_modules/@fluxer/win-game-capture/win-game-capture.win32-${arch}-msvc.node`,
	),
	'node_modules/@fluxer/win-clipboard/package.json',
	'node_modules/@fluxer/win-clipboard/index.js',
	'node_modules/@fluxer/win-clipboard/loader-diagnostics.cjs',
	'node_modules/@fluxer/win-clipboard/*.node',
	'node_modules/@fluxer/win-shell/package.json',
	'node_modules/@fluxer/win-shell/index.js',
	'node_modules/@fluxer/win-shell/loader-diagnostics.cjs',
	'node_modules/@fluxer/win-shell/*.node',
	'node_modules/@fluxer/linux-audio-capture/package.json',
	'node_modules/@fluxer/linux-audio-capture/index.js',
	'node_modules/@fluxer/linux-audio-capture/loader-diagnostics.cjs',
	'node_modules/@fluxer/linux-audio-capture/*.node',
	'node_modules/@fluxer/linux-portals/package.json',
	'node_modules/@fluxer/linux-portals/index.js',
	'node_modules/@fluxer/linux-portals/loader-diagnostics.cjs',
	'node_modules/@fluxer/linux-portals/*.node',
	'node_modules/@fluxer/linux-notifications/package.json',
	'node_modules/@fluxer/linux-notifications/index.js',
	'node_modules/@fluxer/linux-notifications/loader-diagnostics.cjs',
	'node_modules/@fluxer/linux-notifications/*.node',
	'node_modules/@fluxer/linux-evdev/package.json',
	'node_modules/@fluxer/linux-evdev/index.js',
	'node_modules/@fluxer/linux-evdev/loader-diagnostics.cjs',
	'node_modules/@fluxer/linux-evdev/*.node',
	'node_modules/@fluxer/system-hunspell/package.json',
	'node_modules/@fluxer/system-hunspell/index.js',
	'node_modules/@fluxer/system-hunspell/loader-diagnostics.cjs',
	'node_modules/@fluxer/system-hunspell/*.node',
	'node_modules/@fluxer/macos-input-hook/package.json',
	'node_modules/@fluxer/macos-input-hook/index.js',
	'node_modules/@fluxer/macos-input-hook/loader-diagnostics.cjs',
	'node_modules/@fluxer/macos-input-hook/*.node',
	'node_modules/@fluxer/windows-input-hook/package.json',
	'node_modules/@fluxer/windows-input-hook/index.js',
	'node_modules/@fluxer/windows-input-hook/loader-diagnostics.cjs',
	'node_modules/@fluxer/windows-input-hook/*.node',
	'node_modules/@fluxer/linux-input-hook/package.json',
	'node_modules/@fluxer/linux-input-hook/index.js',
	'node_modules/@fluxer/linux-input-hook/loader-diagnostics.cjs',
	'node_modules/@fluxer/linux-input-hook/*.node',
	'node_modules/@fluxer/platform-info/package.json',
	'node_modules/@fluxer/platform-info/index.js',
	'node_modules/@fluxer/platform-info/loader-diagnostics.cjs',
	'node_modules/@fluxer/platform-info/*.node',
	'node_modules/@fluxer/webauthn/package.json',
	'node_modules/@fluxer/webauthn/index.js',
	'node_modules/@fluxer/webauthn/index.d.ts',
	'node_modules/@fluxer/webauthn/pure.cjs',
	'node_modules/@fluxer/webauthn/loader-diagnostics.cjs',
	'node_modules/@fluxer/webauthn/*.node',
	'node_modules/@fluxer/webauthn/*.so*',
	'node_modules/@fluxer/hardware-encoder/package.json',
	'node_modules/@fluxer/hardware-encoder/index.js',
	'node_modules/@fluxer/hardware-encoder/index.d.ts',
	'node_modules/@fluxer/hardware-encoder/*.node',
	'node_modules/@fluxer/app-store/package.json',
	'node_modules/@fluxer/app-store/index.js',
	'node_modules/@fluxer/app-store/loader-diagnostics.cjs',
	'node_modules/@fluxer/app-store/*.node',
	'node_modules/@fluxer/gateway-socket/package.json',
	'node_modules/@fluxer/gateway-socket/index.js',
	'node_modules/@fluxer/gateway-socket/loader-diagnostics.cjs',
	'node_modules/@fluxer/gateway-socket/*.node',
	'node_modules/.pnpm/@fluxer+*/node_modules/@fluxer/*/loader-diagnostics.cjs',
	'node_modules/.pnpm/@fluxer+*/node_modules/@fluxer/*/pure.cjs',
	'node_modules/.pnpm/@fluxer+win-process-loopback@*/node_modules/@fluxer/win-process-loopback/*.node',
	...winGameCaptureTargetArchs.map(
		(arch) =>
			`node_modules/.pnpm/@fluxer+win-game-capture@*/node_modules/@fluxer/win-game-capture/win-game-capture.win32-${arch}-msvc.node`,
	),
	'node_modules/.pnpm/@fluxer+win-clipboard@*/node_modules/@fluxer/win-clipboard/*.node',
	'node_modules/.pnpm/@fluxer+win-shell@*/node_modules/@fluxer/win-shell/*.node',
	'node_modules/.pnpm/@fluxer+windows-input-hook@*/node_modules/@fluxer/windows-input-hook/*.node',
	'node_modules/.pnpm/@fluxer+linux-audio-capture@*/node_modules/@fluxer/linux-audio-capture/*.node',
	'node_modules/.pnpm/@fluxer+linux-portals@*/node_modules/@fluxer/linux-portals/*.node',
	'node_modules/.pnpm/@fluxer+linux-notifications@*/node_modules/@fluxer/linux-notifications/*.node',
	'node_modules/.pnpm/@fluxer+linux-evdev@*/node_modules/@fluxer/linux-evdev/*.node',
	'node_modules/.pnpm/@fluxer+linux-input-hook@*/node_modules/@fluxer/linux-input-hook/*.node',
	'node_modules/.pnpm/@fluxer+mac-app-audio@*/node_modules/@fluxer/mac-app-audio/*.node',
	'node_modules/.pnpm/@fluxer+mac-screen-capture@*/node_modules/@fluxer/mac-screen-capture/*.node',
	'node_modules/.pnpm/@fluxer+mac-clipboard@*/node_modules/@fluxer/mac-clipboard/*.node',
	'node_modules/.pnpm/@fluxer+mac-sysctl@*/node_modules/@fluxer/mac-sysctl/*.node',
	'node_modules/.pnpm/@fluxer+mac-tcc@*/node_modules/@fluxer/mac-tcc/*.node',
	'node_modules/.pnpm/@fluxer+macos-input-hook@*/node_modules/@fluxer/macos-input-hook/*.node',
	'node_modules/.pnpm/@fluxer+platform-info@*/node_modules/@fluxer/platform-info/*.node',
	'node_modules/.pnpm/@fluxer+webauthn@*/node_modules/@fluxer/webauthn/*.node',
	'node_modules/.pnpm/@fluxer+webauthn@*/node_modules/@fluxer/webauthn/*.so*',
	'node_modules/.pnpm/@fluxer+hardware-encoder@*/node_modules/@fluxer/hardware-encoder/*.node',
	'node_modules/.pnpm/@fluxer+app-store@*/node_modules/@fluxer/app-store/*.node',
	'node_modules/.pnpm/@fluxer+gateway-socket@*/node_modules/@fluxer/gateway-socket/*.node',
];
const nativeBuildArtifactExcludes = [
	'!node_modules/@fluxer/**/src/**/*',
	'!node_modules/@fluxer/**/target/**/*',
	'!node_modules/@fluxer/**/build/**/*',
	'!node_modules/@fluxer/**/Cargo.toml',
	'!node_modules/@fluxer/**/CMakeLists.txt',
	'!node_modules/@fluxer/**/tsconfig.json',
	'!node_modules/@fluxer/**/*.d.ts',
	'!node_modules/@fluxer/**/*.d.ts.map',
	'!node_modules/@fluxer/**/*.map',
	'!node_modules/@fluxer/**/*.rs',
	'!node_modules/@fluxer/**/*.swift',
];
// Discord bot runtime: discord.js/@discordjs/voice are esbuild
// externals loaded from node_modules at runtime, so the files
// whitelist must ship them and their dependency closure (DAVE
// native binding, prism-media, pure-JS opus, transport encryption).
// Without these patterns the packaged app reported the Discord
// library as not included and voice could never connect.
const discordRuntimePackages = [
	'discord.js',
	'@discordjs/voice',
	'@discordjs/builders',
	'@discordjs/collection',
	'@discordjs/formatters',
	'@discordjs/rest',
	'@discordjs/util',
	'@discordjs/ws',
	'@snazzah/davey',
	'@sapphire/async-queue',
	'@sapphire/shapeshift',
	'@sapphire/snowflake',
	'@noble/ciphers',
	'discord-api-types',
	'prism-media',
	'opusscript',
	'ws',
	'tslib',
	'undici',
	'fast-deep-equal',
	'lodash',
	'lodash.snakecase',
	'magic-bytes.js',
	'ts-mixer',
];
const discordRuntimeFilePatterns = discordRuntimePackages.flatMap((packageName) => [
	`node_modules/${packageName}/**/*`,
	`node_modules/.pnpm/${pnpmStoreDirName(packageName)}@*/node_modules/${packageName}/**/*`,
	`node_modules/.pnpm/${pnpmStoreDirName(packageName)}@*/node_modules/*/**/*`,
]);
const packagedRuntimeArtifactExcludes = [
	'!dist/**/*.map',
	'!dist/.build-in-progress',
	'!node_modules/**/.cache/**/*',
	'!node_modules/**/.github/**/*',
	'!node_modules/**/.yarn/**/*',
	'!node_modules/**/.yarnrc.yml',
	'!node_modules/**/*.map',
	'!node_modules/**/*.d.ts',
	'!node_modules/**/*.d.ts.map',
	'!node_modules/**/*.tsbuildinfo',
	'!node_modules/**/tsconfig.json',
	'!node_modules/**/tsconfig.*.json',
	'!node_modules/**/README*',
	'!node_modules/**/CHANGELOG*',
	'!node_modules/hunspell-asm/src/**/*',
	'!node_modules/hunspell-asm/dist/esm/**/*',
	'!node_modules/hunspell-asm/dist/types/**/*',
	'!node_modules/hunspell-asm/dist/cjs/lib/browser/**/*',
	'!node_modules/emscripten-wasm-loader/src/**/*',
	'!node_modules/emscripten-wasm-loader/dist/esm/**/*',
	'!node_modules/emscripten-wasm-loader/dist/types/**/*',
];
const bundledDependencyExcludes = [
	'!node_modules/@homebridge/dbus-native/**/*',
	'!node_modules/@simplewebauthn/browser/**/*',
	'!node_modules/duplexer/**/*',
	'!node_modules/event-stream/**/*',
	'!node_modules/from/**/*',
	'!node_modules/hexy/**/*',
	'!node_modules/long/**/*',
	'!node_modules/map-stream/**/*',
	'!node_modules/minimist/**/*',
	'!node_modules/pause-stream/**/*',
	'!node_modules/safe-buffer/**/*',
	'!node_modules/sax/**/*',
	'!node_modules/split/**/*',
	'!node_modules/stream-combiner/**/*',
	'!node_modules/through/**/*',
	'!node_modules/xml2js/**/*',
	'!node_modules/xmlbuilder/**/*',
];
const platformNativeRuntimeExcludes = platformNativeExcludes(targetPlatform, targetNativeArch);
const linuxDesktopEntry = {
	Name: productName,
	GenericName: 'Instant Messenger',
	Comment: channel.linuxComment,
	Keywords: 'chat;im;messaging;messenger;voip;voice;video;call;',
	Categories: 'Network;InstantMessaging;Chat;',
	StartupWMClass: linuxDesktopId,
	StartupNotify: 'true',
	SingleMainWindow: 'true',
	MimeType: `x-scheme-handler/${channel.protocolScheme};`,
	'X-GNOME-UsesNotifications': 'true',
};
const linuxDesktopEntryWithActions = {
	...linuxDesktopEntry,
	Actions: linuxDesktopActionList,
};
const linuxInstalledBinaryPath = path.posix.join('/opt', linuxOptDirName, linuxPackageName);
const linuxInstalledExecPath = quoteDesktopExecArg(linuxInstalledBinaryPath);
const linuxDesktopActions = {
	'open-settings': {
		Name: 'Open Settings',
		Exec: buildLinuxDesktopTaskExec('open-settings'),
	},
	'new-dm': {
		Name: 'New Direct Message',
		Exec: buildLinuxDesktopTaskExec('new-dm'),
	},
};

function pnpmStoreDirName(packageName) {
	return packageName.replace('/', '+');
}

function windowsGameCaptureArtifactExcludes(arch) {
	const packageRoots = [
		'node_modules/@fluxer/win-game-capture',
		'node_modules/.pnpm/@fluxer+win-game-capture@*/node_modules/@fluxer/win-game-capture',
	];
	const excludedNodeArchs = [...supportedTargetArchs, 'ia32'].filter((candidate) => candidate !== arch);
	return packageRoots.flatMap((packageRoot) => [
		...excludedNodeArchs.map((excludedArch) => `!${packageRoot}/win-game-capture.win32-${excludedArch}-msvc.node`),
	]);
}

function platformNativeExcludes(platform, arch) {
	const keepFluxerPackages = new Set(fluxerNativePackagesByPlatform[platform] ?? []);
	const fluxerPackageExcludes = fluxerNativePackages
		.filter((packageName) => !keepFluxerPackages.has(packageName))
		.flatMap((packageName) => [
			`!node_modules/${packageName}/**/*`,
			`!node_modules/.pnpm/${pnpmStoreDirName(packageName)}@*/**/*`,
		]);
	// Velopack/official updater removed (2026-12-14); never bundle it.
	if (platform !== 'win32') {
		return [...fluxerPackageExcludes, '!node_modules/velopack/**/*'];
	}
	return [...fluxerPackageExcludes, ...windowsGameCaptureArtifactExcludes(arch), '!node_modules/velopack/**/*'];
}

function quoteDesktopExecArg(value) {
	return `"${value.replace(/(["`$\\])/g, '\\$1')}"`;
}

function buildLinuxDesktopTaskExec(taskId) {
	return `${linuxInstalledExecPath} --fluxer-task=${taskId} %U`;
}

function normalizeArch(arch) {
	if (arch === 'x64' || arch === 'arm64') {
		return arch;
	}
	if (arch === 'universal') return 'universal';
	if (arch === 1) return 'x64';
	if (arch === 3) return 'arm64';
	if (arch === 4) return 'universal';
	return electronArch || process.arch;
}

function platformTag(platform, arch) {
	if (platform === 'darwin') return `darwin-${arch}`;
	if (platform === 'win32') return `win32-${arch}-msvc`;
	if (platform === 'linux') return `linux-${arch}-gnu`;
	return null;
}

function addWindowsGameCaptureArtifacts(artifacts, tag) {
	artifacts.push({
		packageName: '@fluxer/win-game-capture',
		relativePath: `win-game-capture.${tag}.node`,
	});
}

function expectedNativeRuntimeArtifacts(platform, arch) {
	if (platform === 'darwin' && arch === 'universal') {
		return [
			...expectedNativeRuntimeArtifactsForArch(platform, 'arm64'),
			...expectedNativeRuntimeArtifactsForArch(platform, 'x64'),
		];
	}
	return expectedNativeRuntimeArtifactsForArch(platform, arch);
}

function expectedNativeRuntimeArtifactsForArch(platform, arch) {
	const tag = platformTag(platform, arch);
	if (!tag) return [];
	const artifacts = [];
	artifacts.push({
		packageName: '@fluxer/webauthn',
		relativePath: `webauthn.${tag}.node`,
	});
	artifacts.push({
		packageName: '@fluxer/hardware-encoder',
		relativePath: `hardware-encoder.${tag}.node`,
	});
	artifacts.push({
		packageName: '@fluxer/app-store',
		relativePath: `app-store.${tag}.node`,
	});
	artifacts.push({
		packageName: '@fluxer/gateway-socket',
		relativePath: `gateway-socket.${tag}.node`,
	});
	if (platform === 'darwin') {
		artifacts.push({
			packageName: '@fluxer/mac-app-audio',
			relativePath: `mac-app-audio.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/mac-screen-capture',
			relativePath: `mac-screen-capture.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/mac-clipboard',
			relativePath: `mac-clipboard.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/mac-sysctl',
			relativePath: `mac-sysctl.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/mac-tcc',
			relativePath: `mac-tcc.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/macos-input-hook',
			relativePath: `macos-input-hook.darwin-${arch}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
		});
	} else if (platform === 'win32') {
		artifacts.push({
			packageName: '@fluxer/win-process-loopback',
			relativePath: `win-process-loopback.${tag}.node`,
		});
		addWindowsGameCaptureArtifacts(artifacts, tag);
		artifacts.push({
			packageName: '@fluxer/win-clipboard',
			relativePath: `win-clipboard.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/win-shell',
			relativePath: `win-shell.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/windows-input-hook',
			relativePath: `windows-input-hook.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
		});
	} else if (platform === 'linux') {
		artifacts.push({
			packageName: '@fluxer/linux-audio-capture',
			relativePath: `linux-audio-capture.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/linux-portals',
			relativePath: `linux-portals.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/linux-notifications',
			relativePath: `linux-notifications.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/linux-evdev',
			relativePath: `linux-evdev.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/system-hunspell',
			relativePath: `system-hunspell.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/linux-input-hook',
			relativePath: `linux-input-hook.${tag}.node`,
		});
		artifacts.push({
			packageName: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
		});
	}
	return artifacts;
}

function isLinuxSharedLibraryArtifact(fileName) {
	return /\.so(?:\.|$)/.test(fileName);
}

async function expectedNativeRuntimeArtifactsForAppDir(platform, arch, appDir) {
	const artifacts = expectedNativeRuntimeArtifacts(platform, arch);
	if (platform !== 'linux') return artifacts;
	const webAuthnRoot = path.join(appDir, 'node_modules', '@fluxer', 'webauthn');
	const linuxWebAuthnRuntimeLibraries = new Set(process.env.FLUXER_SYSTEM_LIBS === '1' ? [] : ['libfido2.so.1']);
	try {
		for (const entry of await fs.readdir(webAuthnRoot, {withFileTypes: true})) {
			if (entry.isFile() && isLinuxSharedLibraryArtifact(entry.name)) {
				linuxWebAuthnRuntimeLibraries.add(entry.name);
			}
		}
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error;
	}
	for (const libraryName of [...linuxWebAuthnRuntimeLibraries].sort()) {
		artifacts.push({
			packageName: '@fluxer/webauthn',
			relativePath: libraryName,
		});
	}
	return artifacts;
}

function packagePathParts(packageName) {
	const parts = packageName.split('/');
	if (parts.length === 2 && parts[0].startsWith('@')) {
		return parts;
	}
	return [packageName];
}

function readBundledRendererVersion() {
	try {
		const {version} = JSON.parse(readFileSync(path.join(__dirname, 'dist', 'renderer', 'version.json'), 'utf8'));
		return typeof version === 'string' && /^\d+\.\d+\.\d+$/u.test(version) ? version : null;
	} catch {
		return null;
	}
}

function isNonEmptyString(value) {
	return typeof value === 'string' && value.length > 0;
}

function resolveAppDir(context) {
	const candidates = [
		context.appDir,
		context.packager?.info?.appDir,
		context.packager?.appDir,
		context.packager?.projectDir,
		context.packager?.info?.projectDir,
		process.cwd(),
	];
	const appDir = candidates.find(isNonEmptyString);
	if (!appDir) {
		throw new Error('Unable to resolve electron-builder app directory for native artifact verification.');
	}
	return appDir;
}

async function fileExists(filePath) {
	return fs
		.stat(filePath)
		.then((stat) => stat.isFile())
		.catch((error) => {
			if (error && error.code === 'ENOENT') {
				return false;
			}
			throw error;
		});
}

function darwinMachOArchFromLabel(label) {
	if (label.includes('darwin-arm64')) return 'arm64';
	if (label.includes('darwin-x64')) return 'x86_64';
	return null;
}

function expectedDarwinMachOArch(arch) {
	if (arch === 'x64') return 'x86_64';
	if (arch === 'arm64') return 'arm64';
	return null;
}

async function darwinMachOArchitectures(filePath) {
	const {stdout} = await execFileAsync('lipo', ['-archs', filePath]);
	return stdout.trim().split(/\s+/).filter(Boolean);
}

async function darwinMachOFileTypes(filePath) {
	const {stdout} = await execFileAsync('otool', ['-hv', filePath]);
	const knownFileTypes = new Set(['OBJECT', 'EXECUTE', 'FVMLIB', 'CORE', 'PRELOAD', 'DYLIB', 'DYLINKER', 'BUNDLE']);
	return stdout
		.split(/\r?\n/)
		.flatMap((line) => line.trim().split(/\s+/))
		.filter((token) => knownFileTypes.has(token));
}

async function darwinMachOLoadCommands(filePath) {
	const {stdout} = await execFileAsync('otool', ['-l', filePath]);
	return stdout
		.split(/\r?\n/)
		.map((line) => line.trim().match(/^cmd\s+(\S+)$/)?.[1])
		.filter(Boolean);
}

async function verifyDarwinNativeArchitectures(platform, arch, entries, stage) {
	if (platform !== 'darwin') return;
	const isUniversal = arch === 'universal';
	const expectedArch = expectedDarwinMachOArch(arch);
	if (!expectedArch && !isUniversal) return;
	const mismatches = [];
	for (const entry of entries) {
		if (!(await fileExists(entry.path))) continue;
		const entryExpectedArch = isUniversal ? darwinMachOArchFromLabel(entry.label) : expectedArch;
		if (!entryExpectedArch) continue;
		const archs = await darwinMachOArchitectures(entry.path);
		const fileTypes = await darwinMachOFileTypes(entry.path);
		if (!archs.includes(entryExpectedArch)) {
			mismatches.push(`${entry.label}: has ${archs.join(', ') || '<none>'}; expected ${entryExpectedArch}`);
		}
		if (entryExpectedArch === 'x86_64' && archs.includes('x86_64h') && !archs.includes('x86_64')) {
			mismatches.push(`${entry.label}: has x86_64h only; expected baseline x86_64 for Intel compatibility`);
		}
		if (fileTypes.length === 0 || fileTypes.some((fileType) => fileType !== 'BUNDLE' && fileType !== 'DYLIB')) {
			mismatches.push(
				`${entry.label}: Mach-O file type ${fileTypes.join(', ') || '<none>'}; expected DYLIB or BUNDLE for Node addon loading`,
			);
		}
		if (fileTypes.includes('BUNDLE')) {
			const loadCommands = await darwinMachOLoadCommands(entry.path);
			if (loadCommands.includes('LC_ID_DYLIB')) {
				mismatches.push(
					`${entry.label}: Mach-O BUNDLE contains LC_ID_DYLIB; dyld rejects this combination when Electron loads the addon`,
				);
			}
		}
	}
	if (mismatches.length > 0) {
		throw new Error(
			[
				`Wrong native runtime architecture(s) ${stage} for ${platform}/${arch}:`,
				...mismatches.map((entry) => `  - ${entry}`),
			].join('\n'),
		);
	}
}

async function verifyNativePackageInputs(context) {
	if (process.env.FLUXER_SKIP_NATIVE === 'true') return;
	const platform = context.electronPlatformName;
	const arch = normalizeArch(context.arch);
	const appDir = resolveAppDir(context);
	const missing = [];
	const entries = [];
	for (const artifact of await expectedNativeRuntimeArtifactsForAppDir(platform, arch, appDir)) {
		const artifactPath = path.join(
			appDir,
			'node_modules',
			...packagePathParts(artifact.packageName),
			artifact.relativePath,
		);
		entries.push({
			label: `${artifact.packageName}/${artifact.relativePath}`,
			path: artifactPath,
		});
		if (!(await fileExists(artifactPath))) {
			missing.push(`${artifact.packageName}/${artifact.relativePath}`);
		}
	}
	if (missing.length > 0) {
		throw new Error(
			[
				`Missing native runtime artifact(s) before packaging for ${platform}/${arch}:`,
				...missing.map((entry) => `  - ${entry}`),
				'Run `pnpm build` from fluxer_desktop so native build outputs are synced into node_modules before electron-builder runs.',
			].join('\n'),
		);
	}
	await verifyDarwinNativeArchitectures(platform, arch, entries, 'before packaging');
}

async function stockLinuxElectronVersion(context) {
	const electronDist = context.packager.config.electronDist;
	if (typeof electronDist === 'string' && electronDist !== '') {
		try {
			const version = await fs.readFile(
				path.join(path.resolve(context.packager.projectDir, electronDist), 'version'),
				'utf8',
			);
			return version.trim().replace(/^v/u, '');
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
	}
	return context.packager.framework.version;
}

async function verifyStockLinuxElectronMajor(context) {
	const expected = pinnedElectronVersion.split('.')[0];
	const actual = await stockLinuxElectronVersion(context);
	if (actual.split('.')[0] !== expected) {
		throw new Error(
			`FLUXER_ALLOW_STOCK_ELECTRON=1 packages Electron ${actual}, but this shell is built for Electron ${expected}. Use an Electron ${expected} release.`,
		);
	}
	console.log(`Packaging stock Electron ${actual} without the VA-API patch (FLUXER_ALLOW_STOCK_ELECTRON=1).`);
}

async function beforePack(context) {
	// Prove the renderer SOURCE (dist/renderer) before
	// electron-builder copies it, anchored to BUILD_VERSION
	// (or "dev" without it): a direct electron-builder run on
	// a stale/web dist fails here by name instead of packaging
	// first and relying on afterPack alone. afterPack then
	// re-proves the packaged bytes, compares their digest with
	// this source proof, and logs both counters. The source is
	// resolved through the packager's app directory, the same
	// tree the files patterns package, never assumed to be the
	// config file's directory.
	const appDir = resolveAppDir(context);
	const distDir = path.join(appDir, 'dist');
	const expectedRendererVersion = process.env.BUILD_VERSION || 'dev';
	const distStat = await fs.lstat(distDir).catch(() => null);
	if (distStat == null || distStat.isSymbolicLink() || !distStat.isDirectory()) {
		throw new Error(
			`PackagedShellIncompleteError: ${distDir} is not a real directory; run the desktop build before packaging.`,
		);
	}
	// An interrupted or shared-assets-only build leaves this
	// marker (build.mjs removes it only after the final renderer
	// proof). Packaging then would ship a shell whose main
	// bundle is partial or absent beside a proven renderer.
	if (await fileExists(path.join(distDir, '.build-in-progress'))) {
		throw new Error(
			'PackagedShellIncompleteError: dist/.build-in-progress is present, so the desktop build did not finish ' +
				'(or only shared renderer assets were built). Run a full build before packaging.',
		);
	}
	// The same shell entries the packaged proof requires
	// (REQUIRED_SHELL_ASAR_ENTRIES minus package.json, which
	// electron-builder rewrites): beforePack must not pass a
	// dist/ the afterPack proof would reject, or vice versa.
	for (const shellEntry of [
		'build-info.json',
		'main/index.js',
		'main/Bootstrap.js',
		'main/MainApp.js',
		'preload/index.cjs',
		'preload/legacy-harvest.cjs',
		'preload/region-select.cjs',
		'preload/splash.cjs',
		'engine/AccountEngine.cjs',
		'engine/FavoritesCopier.cjs',
		'splash/index.html',
		'splash/index.css',
		'splash/symbol.svg',
		'splash/fonts/FluxerSans-Medium.woff2',
		'splash/fonts/FluxerSans-Regular.woff2',
	]) {
		if (!(await fileExists(path.join(distDir, ...shellEntry.split('/'))))) {
			throw new Error(
				`PackagedShellIncompleteError: dist/${shellEntry} is missing; a shared-assets renderer alone is not a packageable app. Run a full build before packaging.`,
			);
		}
	}
	let buildInfo = null;
	try {
		buildInfo = JSON.parse(await fs.readFile(path.join(distDir, 'build-info.json'), 'utf8'));
	} catch {}
	const expectedBuildVersions = expectedRendererVersion === 'dev' ? ['', 'dev'] : [expectedRendererVersion];
	if (buildInfo == null || !expectedBuildVersions.includes(buildInfo.buildVersion) || buildInfo.buildChannel !== 'stable') {
		throw new Error(
			`PackagedShellVersionMismatchError: dist/build-info.json records buildVersion ${JSON.stringify(buildInfo?.buildVersion)} ` +
				`channel ${JSON.stringify(buildInfo?.buildChannel)}, but this package is built for ${JSON.stringify(expectedRendererVersion)} (BUILD_VERSION) on stable: ` +
				'the main bundle and renderer come from different builds.',
		);
	}
	const rendererProof = verifyRendererDirectory(path.join(distDir, 'renderer'), {
		expectedRendererVersion,
		expectedSourceSha: buildInfo.sourceSha ?? undefined,
	});
	// Shell source digest over dist/ outside the renderer,
	// with the packaged shell proof's digest definition
	// (dist/<path>, size, sha256; source maps and the
	// build-in-progress marker excluded, package.json not part
	// of dist/). afterPack holds the packaged shell tree
	// against it, so a main chunk dropped or swapped between
	// the hooks fails by name.
	const shellEntries = [];
	const walkShellSource = async (dir, prefix) => {
		for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (relative === 'renderer' || relative.startsWith('renderer/')) continue;
			if (relative === '.build-in-progress' || relative.endsWith('.map')) continue;
			const full = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				throw new Error(
					`PackagedShellIncompleteError: dist/${relative} is a symlink whose target could change after verification.`,
				);
			}
			if (entry.isDirectory()) {
				await walkShellSource(full, relative);
			} else if (entry.isFile()) {
				if ((await fs.lstat(full)).nlink > 1) {
					throw new Error(
						`PackagedShellIncompleteError: dist/${relative} is a hardlink whose other link could change the proven bytes.`,
					);
				}
				shellEntries.push(relative);
			} else {
				throw new Error(`PackagedShellIncompleteError: dist/${relative} is not a regular file or directory.`);
			}
		}
	};
	await walkShellSource(distDir, '');
	const shellDigest = createHash('sha256');
	for (const relative of shellEntries.sort()) {
		const content = await fs.readFile(path.join(distDir, ...relative.split('/')));
		if (content.length === 0) {
			throw new Error(`PackagedShellIncompleteError: dist/${relative} is empty; run a full build before packaging.`);
		}
		shellDigest.update(
			`dist/${relative}\0${content.length}\0${createHash('sha256').update(content).digest('hex')}\0`,
		);
	}
	const shellDigestWithoutPackageJson = shellDigest.digest('hex');
	const proofKey = `${context.electronPlatformName}/${normalizeArch(context.arch)}/${context.appOutDir ?? ''}`;
	rendererSourceProofs.set(proofKey, {
		renderer: rendererProof,
		shellDigestWithoutPackageJson,
		shellFileCount: shellEntries.length,
		engineDigest: null,
	});
	console.log(
		`Verified renderer source ${rendererProof.version} ` +
			`(${rendererProof.fileCount} files, ${rendererProof.verifiedAssetCount} sha256-verified assets, ` +
			`${rendererProof.entryScripts.length} entry scripts, ${rendererProof.linkedAssets.length} linked assets, ` +
			`${rendererProof.cssReferenceCount} CSS references, ` +
			`digest ${rendererProof.digest.slice(0, 12)}, shell digest ${shellDigestWithoutPackageJson.slice(0, 12)} ` +
			`(${shellEntries.length} shell files); no sw.js).`,
	);
	if (!allowMissingStudioEngine) {
		const engineSourcePath = path.join(
			studioEngineDistBinDir,
			context.electronPlatformName === 'win32' ? 'studio-engine.exe' : 'studio-engine',
		);
		const engineStat = await fs.lstat(engineSourcePath).catch(() => null);
		if (engineStat == null || engineStat.isSymbolicLink() || !engineStat.isFile() || engineStat.nlink > 1) {
			throw new Error(
				`PackagedShellIncompleteError: studio engine source ${engineSourcePath} is not a regular file.`,
			);
		}
		verifyStudioEngineBinary(engineSourcePath, {
			platform: context.electronPlatformName,
			arch: normalizeArch(context.arch),
		});
		// Digest-chain the engine bytes beforePack -> afterPack:
		// arch agreement alone would ship a same-arch engine
		// swapped between the hooks.
		rendererSourceProofs.get(proofKey).engineDigest = createHash('sha256')
			.update(await fs.readFile(engineSourcePath))
			.digest('hex');
		console.log(
			`Verified studio engine source (${context.electronPlatformName}/${normalizeArch(context.arch)}, ` +
				`engine digest ${rendererSourceProofs.get(proofKey).engineDigest.slice(0, 12)}).`,
		);
	}
	if (linuxElectronDist && context.electronPlatformName !== 'linux') {
		throw new Error(
			'The patched Linux Electron distribution cannot package other platforms. Use separate electron-builder invocations for Linux and macOS or Windows.',
		);
	}
	if (context.electronPlatformName === 'linux' && allowStockLinuxElectron) {
		await verifyStockLinuxElectronMajor(context);
	} else if (context.electronPlatformName === 'linux') {
		if (!linuxElectronDist) {
			throw new Error(
				'Linux packaging requires patched Electron. Set FLUXER_ELECTRON_DIST to the directory containing its ZIP and build manifest, or set FLUXER_ALLOW_STOCK_ELECTRON=1 to package any Electron of the same major version.',
			);
		}
		let arch;
		if (context.arch === 1) {
			arch = 'x64';
		} else if (context.arch === 3) {
			arch = 'arm64';
		} else {
			arch = context.arch;
		}
		verifiedLinuxElectronArtifacts.set(
			arch,
			await customLinuxElectron.verifyLinuxElectronArchive(linuxElectronDist, arch),
		);
	}
	await verifyNativePackageInputs(context);
}

async function verifyPackagedNativeArtifacts(context) {
	const platform = context.electronPlatformName;
	const arch = normalizeArch(context.arch);
	const appDir = resolveAppDir(context);
	const missing = [];
	const entries = [];
	for (const artifact of await expectedNativeRuntimeArtifactsForAppDir(platform, arch, appDir)) {
		const artifactPath = path.join(
			context.appOutDir,
			'resources',
			'app.asar.unpacked',
			'node_modules',
			...packagePathParts(artifact.packageName),
			artifact.relativePath,
		);
		entries.push({
			label: `${artifact.packageName}/${artifact.relativePath}`,
			path: artifactPath,
		});
		if (!(await fileExists(artifactPath))) {
			missing.push(`${artifact.packageName}/${artifact.relativePath}`);
		}
	}
	if (missing.length > 0) {
		throw new Error(
			[
				`Missing unpacked native runtime artifact(s) after packaging for ${platform}/${arch}:`,
				...missing.map((entry) => `  - ${entry}`),
				'Check electron-builder asar.unpack patterns and native package artifact sync.',
			].join('\n'),
		);
	}
	await verifyDarwinNativeArchitectures(platform, arch, entries, 'after packaging');
}

async function copyMissingPackagedNativeArtifacts(context) {
	const platform = context.electronPlatformName;
	const arch = normalizeArch(context.arch);
	const appDir = resolveAppDir(context);
	for (const artifact of await expectedNativeRuntimeArtifactsForAppDir(platform, arch, appDir)) {
		const packageParts = packagePathParts(artifact.packageName);
		const sourcePath = path.join(appDir, 'node_modules', ...packageParts, artifact.relativePath);
		const targetPath = path.join(
			context.appOutDir,
			'resources',
			'app.asar.unpacked',
			'node_modules',
			...packageParts,
			artifact.relativePath,
		);
		if ((await fileExists(targetPath)) || !(await fileExists(sourcePath))) {
			continue;
		}
		await fs.mkdir(path.dirname(targetPath), {recursive: true});
		await fs.copyFile(sourcePath, targetPath);
	}
}

async function removeIfExists(targetPath) {
	await fs.rm(targetPath, {force: true, recursive: true});
}

async function cleanupNativeBuildIntermediates(context) {
	const unpackedNodeModules = path.join(context.appOutDir, 'resources', 'app.asar.unpacked', 'node_modules');
	const entries = await fs.readdir(unpackedNodeModules, {withFileTypes: true}).catch((error) => {
		if (error && error.code === 'ENOENT') {
			return [];
		}
		throw error;
	});
	const packageDirs = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const entryPath = path.join(unpackedNodeModules, entry.name);
		if (entry.name.startsWith('@')) {
			const scopedEntries = await fs.readdir(entryPath, {withFileTypes: true});
			for (const scopedEntry of scopedEntries) {
				if (scopedEntry.isDirectory()) {
					packageDirs.push(path.join(entryPath, scopedEntry.name));
				}
			}
		} else {
			packageDirs.push(entryPath);
		}
	}
	await Promise.all(packageDirs.map((packageDir) => removeIfExists(path.join(packageDir, 'build', 'Release', 'obj'))));
}

async function addLinuxLegacyBinarySymlink(context) {
	if (context.electronPlatformName !== 'linux') return;
	const legacyName = packageName;
	const currentName = linuxPackageName;
	if (legacyName === currentName) return;
	const linkPath = path.join(context.appOutDir, legacyName);
	try {
		await fs.symlink(currentName, linkPath);
	} catch (error) {
		if (error?.code !== 'EEXIST') throw error;
	}
}

async function isElfFile(filePath) {
	const handle = await fs.open(filePath, 'r');
	try {
		const magic = Buffer.alloc(4);
		const {bytesRead} = await handle.read(magic, 0, magic.length, 0);
		return bytesRead === magic.length && magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
	} finally {
		await handle.close();
	}
}

async function findPackagedElfFiles(rootDir) {
	const results = [];
	async function visit(directory) {
		const entries = await fs.readdir(directory, {withFileTypes: true});
		for (const entry of entries) {
			const entryPath = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				await visit(entryPath);
			} else if (entry.isFile() && (await isElfFile(entryPath))) {
				results.push(entryPath);
			}
		}
	}
	await visit(rootDir);
	return results.sort();
}

function compareGlibcVersions(left, right) {
	for (const key of ['major', 'minor', 'patch']) {
		if (left[key] !== right[key]) return left[key] - right[key];
	}
	return 0;
}

async function inspectElfGlibcRequirements(elfPath) {
	let stdout;
	try {
		({stdout} = await execFileAsync('readelf', ['--version-info', '--dynamic', '--wide', elfPath], {
			env: {...process.env, LC_ALL: 'C'},
			maxBuffer: 16 * 1024 * 1024,
		}));
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot verify Linux glibc compatibility: readelf executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect ELF file ${elfPath}: ${stderr || error?.message || String(error)}`);
	}
	const versions = new Map();
	const unsupportedRequirements = new Set();
	const hasGlibcRequirement = /\bGLIBC_[A-Za-z0-9_.]+\b/.test(stdout);
	let readingVersionNeeds = false;
	let foundVersionNeeds = false;
	let hasVersionNeedsTag = false;
	let needsGlibc = false;
	let usesDtRelr = false;
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (/\(VERNEED\)/.test(trimmed)) {
			hasVersionNeedsTag = true;
		}
		if (/^0x0*(?:23|24|25)\s+\(/i.test(trimmed) || /\((?:RELR|RELRSZ|RELRENT)\)/.test(trimmed)) {
			usesDtRelr = true;
		}
		if (/\(NEEDED\)/.test(trimmed)) {
			const neededMatch = /\(NEEDED\)\s+Shared library: \[([^\]]+)\]/.exec(trimmed);
			if (!neededMatch) {
				throw new Error(`Cannot parse a required library for ELF file ${elfPath}: ${trimmed}`);
			}
			if (neededMatch[1] === 'libc.so.6') needsGlibc = true;
		}
		if (trimmed.startsWith('Version needs section ')) {
			readingVersionNeeds = true;
			foundVersionNeeds = true;
			continue;
		}
		if (trimmed.startsWith('Version symbols section ') || trimmed.startsWith('Version definition section ')) {
			readingVersionNeeds = false;
			continue;
		}
		if (!readingVersionNeeds) continue;
		const requirement = /\bName:\s+(\S+)/.exec(trimmed)?.[1];
		if (!requirement?.startsWith('GLIBC_')) continue;
		const match = /^GLIBC_(\d+)\.(\d+)(?:\.(\d+))?$/.exec(requirement);
		if (!match) {
			unsupportedRequirements.add(requirement);
			continue;
		}
		const version = {
			major: Number.parseInt(match[1], 10),
			minor: Number.parseInt(match[2], 10),
			patch: Number.parseInt(match[3] ?? '0', 10),
			name: requirement,
		};
		if (![version.major, version.minor, version.patch].every(Number.isSafeInteger)) {
			throw new Error(`readelf returned an invalid glibc version for ${elfPath}: ${requirement}`);
		}
		versions.set(version.name, version);
	}
	if ((hasGlibcRequirement || hasVersionNeedsTag) && !foundVersionNeeds) {
		throw new Error(`Cannot verify glibc requirements for ELF file ${elfPath}: readelf omitted version needs.`);
	}
	if (needsGlibc && (!foundVersionNeeds || (versions.size === 0 && unsupportedRequirements.size === 0))) {
		throw new Error(`Cannot verify glibc requirements for ELF file ${elfPath}: readelf returned no version needs.`);
	}
	return {
		versions: Array.from(versions.values()),
		unsupportedRequirements: Array.from(unsupportedRequirements).sort(),
		usesDtRelr,
	};
}

async function findLinuxGlibcCompatibilityViolations(elfFiles) {
	const violations = [];
	for (const elfPath of elfFiles) {
		const {versions, unsupportedRequirements, usesDtRelr} = await inspectElfGlibcRequirements(elfPath);
		const maximum = versions.sort(compareGlibcVersions).at(-1);
		const requirements = [...unsupportedRequirements];
		if (maximum && compareGlibcVersions(maximum, linuxGlibcBaseline) > 0) {
			requirements.push(maximum.name);
		}
		if (usesDtRelr) requirements.push('DT_RELR (glibc 2.36+)');
		if (requirements.length > 0) violations.push({elfPath, requirements});
	}
	return violations;
}

function throwLinuxGlibcCompatibilityError(violations, formatPath) {
	if (violations.length === 0) return;
	const lines = [
		`Linux package exceeds the supported ${linuxGlibcBaseline.name} ABI baseline.`,
		'Build Linux artifacts on Ubuntu 22.04 and keep every shipped ELF at or below that glibc requirement.',
	];
	for (const {elfPath, requirements} of violations) {
		lines.push(`  - ${formatPath(elfPath)} requires ${requirements.join(', ')}`);
	}
	throw new Error(lines.join('\n'));
}

function linuxDistributableTargetNames(context) {
	if (!Array.isArray(context.targets)) {
		throw new Error('Cannot verify Linux glibc compatibility: electron-builder did not provide a target list.');
	}
	return context.targets.map((target) => target.name).filter((name) => name !== 'dir');
}

async function verifyLinuxGlibcCompatibility(context) {
	if (context.electronPlatformName !== 'linux') return;
	const distributableTargets = linuxDistributableTargetNames(context);
	if (distributableTargets.length === 0) {
		console.log(
			`Skipped the ${linuxGlibcBaseline.name} ABI baseline check: this pack produces no distributable Linux artifact.`,
		);
		return;
	}
	const elfFiles = await findPackagedElfFiles(context.appOutDir);
	if (elfFiles.length === 0) {
		throw new Error(`Linux package output contains no ELF files: ${context.appOutDir}`);
	}
	const violations = await findLinuxGlibcCompatibilityViolations(elfFiles);
	throwLinuxGlibcCompatibilityError(violations, (elfPath) => path.relative(context.appOutDir, elfPath));
	console.log(
		`Verified ${elfFiles.length} packaged Linux ELF files against the ${linuxGlibcBaseline.name} ABI baseline.`,
	);
}

const NATIVE_MODULE_PREFLIGHT_MODULES = require('./src/main/NativeModulePreflightModules.json');

function packagedResourcesDir(context) {
	if (context.electronPlatformName === 'darwin' || context.electronPlatformName === 'mas') {
		return path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources');
	}
	return path.join(context.appOutDir, 'resources');
}

async function readAsarFileList(asarPath) {
	const handle = await fs.open(asarPath, 'r');
	try {
		const prefix = Buffer.alloc(16);
		await handle.read(prefix, 0, 16, 0);
		const header = Buffer.alloc(prefix.readUInt32LE(12));
		await handle.read(header, 0, header.length, 16);
		const files = new Set();
		const walk = (node, prefixPath) => {
			for (const [name, child] of Object.entries(node.files ?? {})) {
				const childPath = prefixPath ? `${prefixPath}/${name}` : name;
				if (child.files) walk(child, childPath);
				else files.add(childPath);
			}
		};
		walk(JSON.parse(header.toString('utf8')), '');
		return files;
	} finally {
		await handle.close();
	}
}

async function verifyPreflightModulesPackaged(context) {
	const platform = context.electronPlatformName === 'mas' ? 'darwin' : context.electronPlatformName;
	const asarPath = path.join(packagedResourcesDir(context), 'app.asar');
	const files = await readAsarFileList(asarPath);
	const missing = [];
	for (const spec of NATIVE_MODULE_PREFLIGHT_MODULES) {
		if (!spec.platforms.includes(platform)) continue;
		const manifestPath = `node_modules/${spec.name}/package.json`;
		if (!files.has(manifestPath)) {
			missing.push(spec.name);
			continue;
		}
		const manifest = JSON.parse((await readAsarEntry(asarPath, manifestPath)).toString('utf8'));
		const entry = path.posix.normalize(`node_modules/${spec.name}/${manifest.main ?? 'index.js'}`);
		if (!files.has(entry)) {
			missing.push(`${spec.name} (${entry})`);
		}
	}
	if (missing.length > 0) {
		throw new Error(
			[
				`The packaged app for ${platform} is missing native module(s) that the startup preflight requires:`,
				...missing.map((entry) => `  - ${entry}`),
				'Package them or remove them from src/main/NativeModulePreflightModules.json.',
			].join('\n'),
		);
	}
}

async function readAsarEntry(asarPath, entryPath) {
	const handle = await fs.open(asarPath, 'r');
	try {
		const prefix = Buffer.alloc(16);
		await handle.read(prefix, 0, 16, 0);
		const headerSize = prefix.readUInt32LE(4);
		const header = Buffer.alloc(prefix.readUInt32LE(12));
		await handle.read(header, 0, header.length, 16);
		let node = JSON.parse(header.toString('utf8'));
		for (const part of entryPath.split('/')) node = node.files[part];
		if (node.unpacked) return await fs.readFile(path.join(`${asarPath}.unpacked`, ...entryPath.split('/')));
		const data = Buffer.alloc(node.size);
		await handle.read(data, 0, node.size, 8 + headerSize + Number(node.offset));
		return data;
	} finally {
		await handle.close();
	}
}

async function verifyPackagedApp(context) {
	// Executable + studio engine (presence and platform/arch) +
	// Discord runtime inside the asar + the packaged renderer
	// re-proven against the BUILD_VERSION anchor, in one release
	// gate. A direct electron-builder run (no build.mjs stage)
	// must not ship a stale/web renderer from an old dist/: the
	// anchor is BUILD_VERSION, or "dev" without it, never the
	// bundled renderer's own version (self-agreement proves
	// nothing about which release it came from).
	const sourceProof = rendererSourceProofs.get(
		`${context.electronPlatformName}/${normalizeArch(context.arch)}/${context.appOutDir ?? ''}`,
	);
	const packaged = verifyPackagedAppDir(context.appOutDir, {
		platform: context.electronPlatformName,
		arch: normalizeArch(context.arch),
		productFilename: context.packager.appInfo.productFilename,
		requireEngine: !allowMissingStudioEngine,
		expectedRendererVersion: process.env.BUILD_VERSION || 'dev',
		expectedSourceSha: sourceProof?.renderer?.sourceSha,
	});
	if (sourceProof == null) {
		throw new Error(
			'RendererChangedAfterVerificationError: afterPack ran without a beforePack renderer source proof for ' +
				`${context.electronPlatformName}/${normalizeArch(context.arch)}; the packaged renderer cannot be tied to a proven source tree.`,
		);
	}
	// electron-builder strips dist/**/*.map and nothing else from
	// the renderer, so the packaged digest must equal the source
	// digest computed without source maps. A dropped dotfile, a
	// swapped chunk or an extra file between the hooks fails by
	// name instead of shipping a tree different from the proof.
	if (packaged.renderer.digest !== sourceProof.renderer.digestWithoutSourceMaps) {
		throw new Error(
			`RendererChangedAfterVerificationError: packaged renderer digest ${packaged.renderer.digest} ` +
				`(${packaged.renderer.fileCount} files) does not match the beforePack source proof ` +
				`${sourceProof.renderer.digestWithoutSourceMaps} without source maps (${sourceProof.renderer.fileCount} files with them).`,
		);
	}
	if (packaged.shell.digestWithoutPackageJson !== sourceProof.shellDigestWithoutPackageJson) {
		throw new Error(
			`RendererChangedAfterVerificationError: packaged shell digest ${packaged.shell.digestWithoutPackageJson} ` +
				`(${packaged.shell.fileCount} files) does not match the beforePack shell source proof ` +
				`${sourceProof.shellDigestWithoutPackageJson} (${sourceProof.shellFileCount} files).`,
		);
	}
	if (sourceProof.engineDigest != null && packaged.engineDigest !== sourceProof.engineDigest) {
		throw new Error(
			`RendererChangedAfterVerificationError: packaged studio engine digest ${packaged.engineDigest} ` +
				`does not match the beforePack engine source proof ${sourceProof.engineDigest}.`,
		);
	}
	console.log(
		`Verified packaged renderer ${packaged.renderer.version} in app.asar ` +
			`(${packaged.renderer.fileCount} files, ${packaged.renderer.verifiedAssetCount} sha256-verified assets, ` +
			`${packaged.renderer.entryScripts.length} entry scripts, ${packaged.renderer.linkedAssets.length} linked assets, ` +
			`${packaged.renderer.cssReferenceCount} CSS references, ` +
			`shell ${packaged.shell.packageVersion} (${packaged.shell.fileCount} shell files, ${packaged.shell.importClosureCount} imports, ` +
			`${packaged.shell.splashReferenceCount} splash references, shell digest ${packaged.shell.digest.slice(0, 12)}), ` +
			`tree ${packaged.treeFileCount} files/${packaged.treeSymlinkCount} symlinks/${packaged.treeBytes} bytes ` +
			`(tree digest ${packaged.treeFileDigest.slice(0, 12)}, executable digest ${packaged.executableDigest.slice(0, 12)}, ` +
			`engine digest ${packaged.engineDigest?.slice(0, 12) ?? 'none'}), ` +
			`digest ${packaged.renderer.digest.slice(0, 12)}; no sw.js).`,
	);
}

async function afterPack(context) {
	if (context.electronPlatformName === 'linux' && !allowStockLinuxElectron) {
		if (!customLinuxElectron) {
			throw new Error('Custom Electron was not configured before Linux packaging.');
		}
		await customLinuxElectron.verifyPackagedLinuxElectron(
			path.join(context.appOutDir, linuxPackageName),
			verifiedLinuxElectronArtifacts.get(normalizeArch(context.arch)),
		);
	}
	await copyMissingPackagedNativeArtifacts(context);
	await cleanupNativeBuildIntermediates(context);
	await addLinuxLegacyBinarySymlink(context);
	await verifyPackagedNativeArtifacts(context);
	await verifyPackagedApp(context);
	await verifyPreflightModulesPackaged(context);
	await verifyLinuxGlibcCompatibility(context);
}

async function listRpmPackageFiles(artifactPath) {
	try {
		const {stdout} = await execFileAsync('rpm', ['-qpl', artifactPath], {
			maxBuffer: 16 * 1024 * 1024,
		});
		return stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect RPM artifact ${artifactPath}: rpm executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect RPM artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

async function listDebPackageFiles(artifactPath) {
	try {
		const {stdout} = await execFileAsync('dpkg-deb', ['--contents', artifactPath], {
			maxBuffer: 16 * 1024 * 1024,
		});
		return stdout
			.split(/\r?\n/)
			.map((line) => line.match(/^\S+\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/)?.[1])
			.filter(Boolean)
			.map((filePath) => filePath.replace(/^\.\//, '/'));
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect DEB artifact ${artifactPath}: dpkg-deb executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect DEB artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

async function verifyRpmArtifactsDoNotOwnBuildIds(buildResult) {
	const rpmArtifacts = (buildResult.artifactPaths ?? []).filter(
		(artifactPath) => path.extname(artifactPath) === '.rpm',
	);
	const violations = [];
	for (const artifactPath of rpmArtifacts) {
		const packageFiles = await listRpmPackageFiles(artifactPath);
		const buildIdFiles = packageFiles.filter(
			(filePath) => filePath === rpmBuildIdFilePrefix || filePath.startsWith(`${rpmBuildIdFilePrefix}/`),
		);
		if (buildIdFiles.length > 0) {
			violations.push({artifactPath, buildIdFiles});
		}
	}
	if (violations.length === 0) return [];

	const lines = [
		`RPM artifact(s) must not own ${rpmBuildIdFilePrefix} entries.`,
		'These global rpmbuild-generated links collide with other Electron RPMs that bundle the same upstream ELF binaries.',
	];
	for (const {artifactPath, buildIdFiles} of violations) {
		lines.push(`  - ${path.basename(artifactPath)}:`);
		for (const filePath of buildIdFiles.slice(0, 12)) {
			lines.push(`    ${filePath}`);
		}
		if (buildIdFiles.length > 12) {
			lines.push(`    ... ${buildIdFiles.length - 12} more`);
		}
	}
	throw new Error(lines.join('\n'));
}

function packageFilesContainAppArmorProfile(packageFiles) {
	return packageFiles.some((filePath) => filePath.endsWith('/resources/apparmor-profile'));
}

async function verifyLinuxPackagesContainAppArmorProfile(buildResult) {
	const packageArtifacts = (buildResult.artifactPaths ?? []).filter((artifactPath) =>
		['.deb', '.rpm'].includes(path.extname(artifactPath)),
	);
	const violations = [];
	for (const artifactPath of packageArtifacts) {
		const extension = path.extname(artifactPath);
		const packageFiles =
			extension === '.deb' ? await listDebPackageFiles(artifactPath) : await listRpmPackageFiles(artifactPath);
		if (!packageFilesContainAppArmorProfile(packageFiles)) {
			violations.push({artifactPath});
		}
	}
	if (violations.length === 0) return;

	const lines = [
		'Linux package artifact(s) must include the Electron AppArmor profile.',
		'Ubuntu 24.04+ restricts unprivileged user namespaces; packaged Electron apps need this profile so the Chromium sandbox can run without forcing --no-sandbox.',
	];
	for (const {artifactPath} of violations) {
		lines.push(`  - ${path.basename(artifactPath)}`);
	}
	throw new Error(lines.join('\n'));
}

async function readElfNeededLibraries(artifactPath) {
	try {
		const {stdout} = await execFileAsync('readelf', ['-d', artifactPath], {
			env: {...process.env, LC_ALL: 'C'},
			maxBuffer: 8 * 1024 * 1024,
		});
		const neededLibraries = [];
		for (const line of stdout.split(/\r?\n/)) {
			if (!/\(NEEDED\)/.test(line)) continue;
			const match = /\(NEEDED\).*\[([^\]]+)\]/.exec(line);
			if (!match) {
				throw new Error(`Cannot parse a required library for AppImage artifact ${artifactPath}: ${line.trim()}`);
			}
			neededLibraries.push(match[1]);
		}
		return neededLibraries;
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect AppImage artifact ${artifactPath}: readelf executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect AppImage artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

async function verifyAppImageArtifactsGlibcCompatibility(buildResult) {
	const appImageArtifacts = (buildResult.artifactPaths ?? []).filter(
		(artifactPath) => path.extname(artifactPath) === '.AppImage',
	);
	const violations = await findLinuxGlibcCompatibilityViolations(appImageArtifacts);
	throwLinuxGlibcCompatibilityError(violations, (artifactPath) => path.basename(artifactPath));
}

async function verifyAppImageArtifactsDoNotNeedFuse2(buildResult) {
	const appImageArtifacts = (buildResult.artifactPaths ?? []).filter(
		(artifactPath) => path.extname(artifactPath) === '.AppImage',
	);
	const violations = [];
	for (const artifactPath of appImageArtifacts) {
		const neededLibraries = await readElfNeededLibraries(artifactPath);
		if (neededLibraries.includes('libfuse.so.2')) {
			violations.push({artifactPath, neededLibraries});
		}
	}
	if (violations.length === 0) return;

	const lines = [
		'AppImage artifact(s) must not depend on libfuse.so.2.',
		'Use electron-builder toolsets.appimage 1.0.3 so the AppImage runtime is static and works on modern distributions without libfuse2.',
	];
	for (const {artifactPath, neededLibraries} of violations) {
		lines.push(`  - ${path.basename(artifactPath)} imports: ${neededLibraries.join(', ') || '<none>'}`);
	}
	throw new Error(lines.join('\n'));
}

function canExecuteAppImageArtifact(artifactPath) {
	const artifactName = path.basename(artifactPath).toLowerCase();
	const hostArch = process.arch;
	if (artifactName.includes('arm64') || artifactName.includes('aarch64')) {
		return hostArch === 'arm64';
	}
	if (artifactName.includes('x86_64') || artifactName.includes('amd64') || artifactName.includes('x64')) {
		return hostArch === 'x64';
	}
	return true;
}

async function extractAppImagePattern(artifactPath, pattern, tempDir) {
	try {
		await execFileAsync(path.resolve(artifactPath), ['--appimage-extract', pattern], {
			cwd: tempDir,
			maxBuffer: 8 * 1024 * 1024,
		});
	} catch (error) {
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(
			`Cannot extract ${pattern} from AppImage artifact ${artifactPath}: ${stderr || error?.message || String(error)}`,
		);
	}
}

async function findExtractedFiles(rootDir, predicate) {
	const results = [];
	async function visit(directory) {
		const entries = await fs.readdir(directory, {withFileTypes: true});
		for (const entry of entries) {
			const entryPath = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				await visit(entryPath);
			} else if (entry.isFile() && predicate(entryPath)) {
				results.push(entryPath);
			}
		}
	}
	await visit(rootDir);
	return results;
}

async function inspectAppImageLauncher(artifactPath) {
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxer-appimage-'));
	try {
		await extractAppImagePattern(artifactPath, 'AppRun', tempDir);
		await extractAppImagePattern(artifactPath, '*.desktop', tempDir);
		const squashfsRoot = path.join(tempDir, 'squashfs-root');
		const appRun = await fs.readFile(path.join(squashfsRoot, 'AppRun'), 'utf8');
		const desktopFiles = await findExtractedFiles(squashfsRoot, (filePath) => path.extname(filePath) === '.desktop');
		const violations = [];

		if (desktopFiles.length === 0) {
			violations.push('does not contain a desktop entry');
		}

		const appRunUsesNamespaceProbe = /unshare\s+(?:-Ur|--user)\s+true/.test(appRun);
		const appRunFallsBackToNoSandbox = /NO_SANDBOX=\(?--no-sandbox\)?/.test(appRun);
		if (!appRunUsesNamespaceProbe || !appRunFallsBackToNoSandbox) {
			violations.push('AppRun does not use the expected user-namespace probe before falling back to --no-sandbox');
		}

		for (const desktopFile of desktopFiles) {
			const desktopEntry = await fs.readFile(desktopFile, 'utf8');
			for (const line of desktopEntry.split(/\r?\n/)) {
				if (line.startsWith('Exec=') && line.includes('--no-sandbox')) {
					violations.push(`${path.basename(desktopFile)} has an unconditional --no-sandbox Exec line`);
				}
			}
		}

		return violations;
	} finally {
		await fs.rm(tempDir, {recursive: true, force: true});
	}
}

async function verifyAppImageArtifactsUseSandboxAwareLauncher(buildResult) {
	const appImageArtifacts = (buildResult.artifactPaths ?? []).filter(
		(artifactPath) => path.extname(artifactPath) === '.AppImage',
	);
	const violations = [];
	for (const artifactPath of appImageArtifacts) {
		if (!canExecuteAppImageArtifact(artifactPath)) {
			console.warn(
				`Skipping AppImage launcher extraction for ${path.basename(artifactPath)} because it does not match host architecture ${process.arch}.`,
			);
			continue;
		}
		const artifactViolations = await inspectAppImageLauncher(artifactPath);
		if (artifactViolations.length > 0) {
			violations.push({artifactPath, artifactViolations});
		}
	}
	if (violations.length === 0) return;

	const lines = [
		'AppImage artifact(s) must use the static-runtime, sandbox-aware launcher contract.',
		'The desktop entry must not pass --no-sandbox unconditionally; AppRun may add it only after the user-namespace probe fails.',
	];
	for (const {artifactPath, artifactViolations} of violations) {
		lines.push(`  - ${path.basename(artifactPath)}:`);
		for (const violation of artifactViolations) {
			lines.push(`    ${violation}`);
		}
	}
	throw new Error(lines.join('\n'));
}

async function readRpmPostUninstallScriptlet(artifactPath) {
	try {
		const {stdout} = await execFileAsync('rpm', ['-qp', '--qf', '%{POSTUN}', artifactPath], {
			maxBuffer: 16 * 1024 * 1024,
		});
		return stdout;
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect RPM artifact ${artifactPath}: rpm executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect RPM artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

async function verifyRpmArtifactsSurviveASamePathUpgrade(buildResult) {
	const rpmArtifacts = (buildResult.artifactPaths ?? []).filter(
		(artifactPath) => path.extname(artifactPath) === '.rpm',
	);
	const guard = `if [ ! -e '${linuxInstalledBinaryPath}' ]; then`;
	const violations = [];
	for (const artifactPath of rpmArtifacts) {
		const scriptlet = await readRpmPostUninstallScriptlet(artifactPath);
		if (!scriptlet.includes('update-alternatives --remove')) continue;
		if (
			scriptlet.indexOf(guard) === -1 ||
			scriptlet.indexOf(guard) > scriptlet.indexOf('update-alternatives --remove')
		) {
			violations.push(artifactPath);
		}
	}
	if (violations.length === 0) return;

	const lines = [
		'RPM %postun must not remove the /usr/bin alternative unless the installed binary is already gone.',
		'rpm runs the new %post before the old %postun and passes the old one $1=1, so an unguarded removal deletes the',
		'alternative the new %post just registered whenever both versions install into the same /opt directory.',
		"rpm runs the old package's %postun, so this guard only protects upgrades from builds that already have it,",
		'not the first upgrade onto this build.',
		`Expected the scriptlet to open with ${guard}`,
	];
	for (const artifactPath of violations) {
		lines.push(`  - ${path.basename(artifactPath)}`);
	}
	throw new Error(lines.join('\n'));
}

async function readDebControlField(artifactPath, field) {
	try {
		const {stdout} = await execFileAsync('dpkg-deb', ['-f', artifactPath, field], {
			maxBuffer: 1024 * 1024,
		});
		return stdout;
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect DEB artifact ${artifactPath}: dpkg-deb executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect DEB artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

async function readRpmRelationNames(artifactPath, queryFlag) {
	try {
		const {stdout} = await execFileAsync('rpm', ['-qp', queryFlag, artifactPath], {
			maxBuffer: 1024 * 1024,
		});
		return stdout;
	} catch (error) {
		if (error && error.code === 'ENOENT') {
			throw new Error(`Cannot inspect RPM artifact ${artifactPath}: rpm executable is not available.`);
		}
		const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
		throw new Error(`Cannot inspect RPM artifact ${artifactPath}: ${stderr || error?.message || String(error)}`);
	}
}

function parsePackageRelationNames(output) {
	return output
		.split(/[\r\n,]+/)
		.map((entry) => entry.trim())
		.filter((entry) => entry && entry !== '(none)')
		.map((entry) => entry.split(/\s+/)[0]);
}

async function readLinuxPackageReplacementNames(artifactPath) {
	if (path.extname(artifactPath) === '.deb') {
		return {
			replaces: parsePackageRelationNames(await readDebControlField(artifactPath, 'Replaces')),
			conflicts: parsePackageRelationNames(await readDebControlField(artifactPath, 'Conflicts')),
		};
	}
	return {
		replaces: parsePackageRelationNames(await readRpmRelationNames(artifactPath, '--obsoletes')),
		conflicts: parsePackageRelationNames(await readRpmRelationNames(artifactPath, '--conflicts')),
	};
}

async function verifyLinuxPackagesDeclareTheLegacyStableReplacement(buildResult) {
	const packageArtifacts = (buildResult.artifactPaths ?? []).filter((artifactPath) =>
		['.deb', '.rpm'].includes(path.extname(artifactPath)),
	);
	const violations = [];
	for (const artifactPath of packageArtifacts) {
		const legacyName = legacyLinuxStablePackageNames[path.extname(artifactPath)];
		const {replaces, conflicts} = await readLinuxPackageReplacementNames(artifactPath);
		const declared = [
			...(replaces.includes(legacyName) ? ['replaces'] : []),
			...(conflicts.includes(legacyName) ? ['conflicts'] : []),
		];
		if (declared.length !== 2) {
			violations.push({
				artifactPath,
				detail: `stable declares ${declared.join(' and ') || 'neither'} on ${legacyName}, expected both`,
			});
		}
	}
	if (violations.length === 0) return;

	const lines = [
		'Stable Linux package artifact(s) must declare both the replaces and the conflicts relation on the legacy package.',
		'Without both, dpkg aborts every legacy install on the file-overwrite check and dnf models the new package as a',
		'second install that coexists with the old one.',
	];
	for (const {artifactPath, detail} of violations) {
		lines.push(`  - ${path.basename(artifactPath)}: ${detail}`);
	}
	throw new Error(lines.join('\n'));
}

async function verifyLinuxArtifactContracts(buildResult) {
	await verifyRpmArtifactsDoNotOwnBuildIds(buildResult);
	await verifyRpmArtifactsSurviveASamePathUpgrade(buildResult);
	await verifyLinuxPackagesDeclareTheLegacyStableReplacement(buildResult);
	await verifyLinuxPackagesContainAppArmorProfile(buildResult);
	await verifyAppImageArtifactsGlibcCompatibility(buildResult);
	await verifyAppImageArtifactsDoNotNeedFuse2(buildResult);
	await verifyAppImageArtifactsUseSandboxAwareLauncher(buildResult);
}

module.exports = {
	...(customLinuxElectron
		? {electronVersion: customLinuxElectron.expectedElectronVersion, electronDist: linuxElectronDist}
		: {}),
	appId,
	productName: installedProductName,
	copyright: 'Copyright © 2026 Fluxer Platform AB',
	artifactName: `${artifactProductName}-\${version}-\${os}-\${arch}.\${ext}`,
	directories: {
		buildResources: 'build_resources',
		output: 'dist-electron',
	},
	files: [
		'dist/**/*',
		'package.json',
		...nativeRuntimeFilePatterns,
		...discordRuntimeFilePatterns,
		'node_modules/hunspell-asm/**/*',
		...nativeBuildArtifactExcludes,
		...packagedRuntimeArtifactExcludes,
		...bundledDependencyExcludes,
		...platformNativeRuntimeExcludes,
	],
	extraMetadata: {
		main: 'dist/main/index.js',
		name: metadataName,
		...(shellVersion ? {version: shellVersion} : {}),
		...(targetPlatform === 'linux' ? {desktopName: `${linuxDesktopId}.desktop`} : {}),
	},
	extraResources: [
		{
			from: `build_resources/${iconDir}/`,
			to: 'icons',
			filter: [
				'16x16.png',
				'24x24.png',
				'32x32.png',
				'48x48.png',
				'64x64.png',
				'128x128.png',
				'256x256.png',
				'512x512.png',
				'FluxerTrayTemplate.png',
				'FluxerTrayTemplate@2x.png',
				'icon.ico',
				'icon.png',
			],
		},
		{
			from: `build_resources/${iconDir}/badges/`,
			to: 'badges',
			filter: ['**/*'],
		},
		...(targetPlatform === 'darwin'
			? [{from: `build_resources/${iconDir}/_compiled/Assets.car`, to: 'Assets.car'}]
			: []),
		{
			from: 'native/studio-engine/dist-bin/',
			to: 'studio-engine',
			filter: [studioEngineBinaryName],
		},
	],
	asar: {
		smartUnpack: false,
		unpack: [
			'**/*.node',
			'dist/renderer/**/*',
			'node_modules/@fluxer/win-process-loopback/*.node',
			...winGameCaptureTargetArchs.map(
				(arch) => `node_modules/@fluxer/win-game-capture/win-game-capture.win32-${arch}-msvc.node`,
			),
			'node_modules/@fluxer/win-clipboard/*.node',
			'node_modules/@fluxer/win-shell/*.node',
			'node_modules/@fluxer/linux-audio-capture/*.node',
			'node_modules/@fluxer/linux-portals/*.node',
			'node_modules/@fluxer/linux-notifications/*.node',
			'node_modules/@fluxer/linux-evdev/*.node',
			'node_modules/@fluxer/system-hunspell/*.node',
			'node_modules/@fluxer/macos-input-hook/*.node',
			'node_modules/@fluxer/mac-app-audio/*.node',
			'node_modules/@fluxer/mac-screen-capture/*.node',
			'node_modules/@fluxer/mac-clipboard/*.node',
			'node_modules/@fluxer/mac-sysctl/*.node',
			'node_modules/@fluxer/mac-tcc/*.node',
			'node_modules/@fluxer/windows-input-hook/*.node',
			'node_modules/@fluxer/linux-input-hook/*.node',
			'node_modules/@fluxer/platform-info/*.node',
			'node_modules/@fluxer/webauthn/*.node',
			'node_modules/@fluxer/webauthn/*.so*',
			'node_modules/@fluxer/app-store/*.node',
			'node_modules/@fluxer/gateway-socket/*.node',
			'node_modules/.pnpm/@fluxer+win-process-loopback@*/node_modules/@fluxer/win-process-loopback/*.node',
			...winGameCaptureTargetArchs.map(
				(arch) =>
					`node_modules/.pnpm/@fluxer+win-game-capture@*/node_modules/@fluxer/win-game-capture/win-game-capture.win32-${arch}-msvc.node`,
			),
			'node_modules/.pnpm/@fluxer+win-clipboard@*/node_modules/@fluxer/win-clipboard/*.node',
			'node_modules/.pnpm/@fluxer+win-shell@*/node_modules/@fluxer/win-shell/*.node',
			'node_modules/.pnpm/@fluxer+windows-input-hook@*/node_modules/@fluxer/windows-input-hook/*.node',
			'node_modules/.pnpm/@fluxer+linux-audio-capture@*/node_modules/@fluxer/linux-audio-capture/*.node',
			'node_modules/.pnpm/@fluxer+linux-portals@*/node_modules/@fluxer/linux-portals/*.node',
			'node_modules/.pnpm/@fluxer+linux-notifications@*/node_modules/@fluxer/linux-notifications/*.node',
			'node_modules/.pnpm/@fluxer+linux-evdev@*/node_modules/@fluxer/linux-evdev/*.node',
			'node_modules/.pnpm/@fluxer+linux-input-hook@*/node_modules/@fluxer/linux-input-hook/*.node',
			'node_modules/.pnpm/@fluxer+system-hunspell@*/node_modules/@fluxer/system-hunspell/*.node',
			'node_modules/.pnpm/@fluxer+macos-input-hook@*/node_modules/@fluxer/macos-input-hook/*.node',
			'node_modules/.pnpm/@fluxer+mac-app-audio@*/node_modules/@fluxer/mac-app-audio/*.node',
			'node_modules/.pnpm/@fluxer+mac-screen-capture@*/node_modules/@fluxer/mac-screen-capture/*.node',
			'node_modules/.pnpm/@fluxer+mac-clipboard@*/node_modules/@fluxer/mac-clipboard/*.node',
			'node_modules/.pnpm/@fluxer+mac-sysctl@*/node_modules/@fluxer/mac-sysctl/*.node',
			'node_modules/.pnpm/@fluxer+mac-tcc@*/node_modules/@fluxer/mac-tcc/*.node',
			'node_modules/.pnpm/@fluxer+platform-info@*/node_modules/@fluxer/platform-info/*.node',
			'node_modules/.pnpm/@fluxer+webauthn@*/node_modules/@fluxer/webauthn/*.node',
			'node_modules/.pnpm/@fluxer+webauthn@*/node_modules/@fluxer/webauthn/*.so*',
			'node_modules/.pnpm/@fluxer+app-store@*/node_modules/@fluxer/app-store/*.node',
			'node_modules/.pnpm/@fluxer+gateway-socket@*/node_modules/@fluxer/gateway-socket/*.node',
		],
	},
	compression: 'normal',
	nativeModules: {
		npmRebuild: false,
	},
	protocols: [
		{
			name: appId,
			role: 'Viewer',
			schemes: [channel.protocolScheme],
		},
	],
	beforePack,
	afterPack,
	afterAllArtifactBuild: verifyLinuxArtifactContracts,
	toolsets: {
		appimage: '1.0.3',
	},
	mac: {
		category: 'public.app-category.social-networking',
		universal: {
			x64ArchFiles: '**/@fluxer/**/*.node',
		},
		minimumSystemVersion: macOSMinimumSystemVersion,
		icon: `build_resources/${iconDir}/_compiled/AppIcon.icns`,
		darkModeSupport: true,
		notarize: channel.notarize,
		sign: {
			hardenedRuntime: true,
			...(channel.provisioningProfile ? {provisioningProfile: channel.provisioningProfile} : {}),
			entitlements: channel.macEntitlements,
			entitlementsInherit: 'build_resources/entitlements.mac.inherit.plist',
		},
		target: [
			{
				target: 'dmg',
				arch: macTargetArchs,
			},
			{
				target: 'zip',
				arch: macTargetArchs,
			},
		],
		extendInfo: {
			NSMicrophoneUsageDescription: 'Fluxer needs access to your microphone to enable voice chat features.',
			NSCameraUsageDescription: 'Fluxer needs access to your camera to enable video chat features.',
			NSAppleEventsUsageDescription: 'Fluxer needs access to Apple Events for automation features.',
			NSScreenCaptureUsageDescription: 'Fluxer captures the screen or window you choose to share.',
			CFBundleIconName: 'AppIcon',
			NSLocalNetworkUsageDescription:
				'Fluxer needs local network access to reach a Fluxer instance you host on your own network. It never scans your network or connects to devices you have not pointed it at.',
		},
	},
	dmg: {
		contents: [
			{
				x: 130,
				y: 220,
			},
			{
				x: 410,
				y: 220,
				type: 'link',
				path: '/Applications',
			},
		],
	},
	win: {
		icon: `build_resources/${iconDir}/icon.ico`,
		target: winTargets,
	},
	linux: {
		icon: `build_resources/${iconDir}`,
		category: 'Network;InstantMessaging;Chat;',
		target: [
			{
				target: 'AppImage',
				arch: targetArchs,
			},
			{
				target: 'deb',
				arch: targetArchs,
			},
			{
				target: 'rpm',
				arch: targetArchs,
			},
			{
				target: 'tar.gz',
				arch: targetArchs,
			},
		],
		desktop: {
			entry: linuxDesktopEntry,
		},
	},
	deb: {
		packageCategory: 'net',
		synopsis: 'Instant messaging and VoIP',
		desktop: {
			entry: linuxDesktopEntryWithActions,
			desktopActions: linuxDesktopActions,
		},
		fpm: legacyLinuxStableDebFpmArgs,
		depends: [
			'libgtk-3-0t64 | libgtk-3-0',
			'libnotify4',
			'libnss3',
			'libxss1',
			'libxtst6',
			'xdg-utils',
			'libatspi2.0-0t64 | libatspi2.0-0',
			'libuuid1',
			'libsecret-1-0',
			'libpulse0',
			'libpipewire-0.3-0t64 | libpipewire-0.3-0',
			'libstdc++6',
			'libgcc-s1',
		],
	},
	rpm: {
		desktop: {
			entry: linuxDesktopEntryWithActions,
			desktopActions: linuxDesktopActions,
		},
		afterRemove: 'packaging/linux/rpm-after-remove.tpl',
		fpm: [...rpmBuildIdLinkFpmArgs, ...legacyLinuxStableRpmFpmArgs],
		depends: [
			'gtk3',
			'libnotify',
			'nss',
			'libXScrnSaver',
			'libXtst',
			'xdg-utils',
			'at-spi2-core',
			'libuuid',
			'libsecret',
			'pulseaudio-libs',
			'pipewire-libs',
			'libstdc++',
			'libgcc',
		],
	},
	publish: null,
};
