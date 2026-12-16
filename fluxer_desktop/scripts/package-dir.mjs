// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `package:dir` entry point: build the native studio engine for the
 * exact platform/arch being packaged, then the desktop shell/renderer,
 * then electron-builder --dir, in that order.
 *
 * electron-builder's beforePack proof requires
 * native/studio-engine/dist-bin/studio-engine[.exe] to already exist
 * and match the packaged platform/arch, but neither the old
 * `build.mjs && electron-builder` chain nor the Windows portable
 * workflow ever built the engine, so packaging a clean checkout
 * failed in beforePack with PackagedShellIncompleteError. Building
 * the engine here (instead of only in one workflow) keeps CI and a
 * local `package:dir` on the same order and the same arch proof:
 * build-studio-engine.mjs verifies the binary it copies into
 * dist-bin/, and beforePack/afterPack re-verify it against the
 * package. Nothing here weakens that gate; a missing or wrong-arch
 * engine still fails packaging.
 *
 * The Rust target is derived from the electron-builder platform/arch
 * selectors forwarded to this script (--win/--linux/--mac,
 * --x64/--arm64, ELECTRON_ARCH) and passed explicitly, so the engine
 * arch comes from the requested package arch (the CI matrix), not
 * from whatever host happens to run the build. On the native CI
 * runners (windows-latest x64, windows-11-arm arm64, ubuntu x64) the
 * explicit target is the host target, whose std the pinned toolchain
 * already carries; a cross build needs `rustup target add <target>`
 * (plus the platform linker) and fails in cargo with that hint if it
 * is missing. STUDIO_ENGINE_TARGET / CARGO_BUILD_TARGET still
 * override the triple (e.g. a gnu Windows build), but only when they
 * name the same platform/arch as the package.
 *
 * dist-bin/ holds exactly one engine binary, so one invocation
 * packages exactly one platform/arch: multiple selectors are refused
 * up front instead of failing in beforePack on the second arch, and
 * with no arch selector the host arch is pinned explicitly (the
 * config would otherwise try both x64 and arm64 against the single
 * dist-bin binary). macOS --universal needs a fat engine binary,
 * which a single cargo target cannot produce; it proceeds only when
 * a verified universal binary is already in dist-bin/.
 * FLUXER_ALLOW_MISSING_STUDIO_ENGINE=1 (the existing debug-only
 * opt-out beforePack honours) skips the engine build; release
 * packaging must never set it.
 *
 * --use-shared-renderer is forwarded to build.mjs (and stripped
 * from the electron-builder argv): the renderer JS is
 * arch-independent, but the lingui SWC macro transform does not
 * run on the windows-11-arm CI runner (2026.1216.69 shipped an
 * untransformed macro stub that rejected at import), so CI
 * builds the renderer once on x64 (--shared-assets) and every
 * arch packages that same proven dist/renderer. build.mjs
 * re-proves it (version/sourceSha anchors, untransformed-macro
 * guard) before packaging; nothing here skips that proof.
 */

import {spawnSync} from 'node:child_process';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const {verifyStudioEngineBinary} = require('./package-verify.cjs');

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

export const STUDIO_ENGINE_RUST_TARGETS = Object.freeze({
	win32: Object.freeze({x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc'}),
	linux: Object.freeze({x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu'}),
	darwin: Object.freeze({x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin'}),
});

const PLATFORM_SELECTORS = new Map([
	['--win', 'win32'],
	['--windows', 'win32'],
	['-w', 'win32'],
	['--linux', 'linux'],
	['-l', 'linux'],
	['--mac', 'darwin'],
	['--macos', 'darwin'],
	['-m', 'darwin'],
	['-o', 'darwin'],
]);
const ARCH_SELECTORS = new Map([
	['--x64', 'x64'],
	['--arm64', 'arm64'],
	['--universal', 'universal'],
	['--ia32', 'ia32'],
	['--armv7l', 'armv7l'],
]);

function platformArchOfRustTarget(target) {
	const platform = target.includes('windows')
		? 'win32'
		: target.includes('apple') || target.includes('darwin')
			? 'darwin'
			: target.includes('linux')
				? 'linux'
				: null;
	const arch =
		target.startsWith('aarch64') || target.startsWith('arm64')
			? 'arm64'
			: target.startsWith('x86_64')
				? 'x64'
				: null;
	return platform != null && arch != null ? {platform, arch} : null;
}

/**
 * Resolve the single platform/arch this invocation packages and the
 * Rust target its studio engine must be built for. Pure: argv, env
 * and host are inputs so the mapping is unit-testable without cargo.
 */
export function resolvePackageTarget(argv, env = {}, host = {platform: process.platform, arch: process.arch}) {
	// Same selector spellings electron-builder.config.cjs reads, so
	// the engine target can never disagree with the config's view of
	// the requested platform/arch.
	const selectors = argv.map((argument) => argument.split('=', 1)[0]);
	const platforms = [...new Set(selectors.map((selector) => PLATFORM_SELECTORS.get(selector)).filter(Boolean))];
	if (platforms.length > 1) {
		throw new Error(
			`package:dir packages one platform per invocation (dist-bin holds one studio engine), got: ${platforms.join(', ')}. ` +
				'Run package:dir once per platform.',
		);
	}
	const platform = platforms[0] ?? host.platform;

	const cliArchs = [...new Set(selectors.map((selector) => ARCH_SELECTORS.get(selector)).filter(Boolean))];
	if (cliArchs.length > 1) {
		throw new Error(
			`package:dir packages one architecture per invocation (dist-bin holds one studio engine), got: ${cliArchs.join(', ')}. ` +
				'Run package:dir once per architecture.',
		);
	}
	const electronArch = env.ELECTRON_ARCH || null;
	if (electronArch != null && !['x64', 'arm64', 'universal'].includes(electronArch)) {
		throw new Error(`Unsupported ELECTRON_ARCH: ${electronArch}`);
	}
	if (cliArchs[0] != null && electronArch != null && cliArchs[0] !== electronArch) {
		throw new Error(
			`package:dir architecture selectors disagree: --${cliArchs[0]} on the command line but ELECTRON_ARCH=${electronArch}. ` +
				'Set only one, so the studio engine and the package cannot be built for different architectures.',
		);
	}
	const arch = cliArchs[0] ?? electronArch ?? host.arch;
	if (!['x64', 'arm64', 'universal'].includes(arch)) {
		throw new Error(`Unsupported package architecture: ${arch} (expected x64, arm64, or macOS universal).`);
	}
	if (arch === 'universal' && platform !== 'darwin') {
		throw new Error(`universal is only supported for macOS builds, received platform ${platform}`);
	}
	// With no arch selector anywhere, electron-builder.config.cjs
	// would target both x64 and arm64 against the single dist-bin
	// engine; pin the host arch so the package matches the engine
	// this invocation builds.
	const pinnedArch = cliArchs[0] == null && electronArch == null ? arch : null;

	const rustTarget = arch === 'universal' ? null : (STUDIO_ENGINE_RUST_TARGETS[platform]?.[arch] ?? null);
	if (arch !== 'universal' && rustTarget == null) {
		throw new Error(`No studio engine Rust target for ${platform}/${arch}.`);
	}

	const envTarget = env.STUDIO_ENGINE_TARGET || env.CARGO_BUILD_TARGET || null;
	if (envTarget != null && arch !== 'universal') {
		const envPlatformArch = platformArchOfRustTarget(envTarget);
		if (envPlatformArch == null || envPlatformArch.platform !== platform || envPlatformArch.arch !== arch) {
			throw new Error(
				`Studio engine target override ${envTarget} does not match the package being built (${platform}/${arch}); ` +
					'unset STUDIO_ENGINE_TARGET/CARGO_BUILD_TARGET or package the matching platform/arch.',
			);
		}
	}

	return {
		platform,
		arch,
		rustTarget: envTarget ?? rustTarget,
		pinnedArch,
		allowMissingStudioEngine: env.FLUXER_ALLOW_MISSING_STUDIO_ENGINE === '1',
	};
}

/**
 * Locate electron-builder's cli.js in the pnpm workspace layout.
 *
 * electron-builder 27's package.json `exports` map exposes only `.`
 * and `./internal`, so `require.resolve('electron-builder/package.json')`
 * throws ERR_PACKAGE_PATH_NOT_EXPORTED even when the package is
 * installed (Windows 2026.1216.46 failed here on both archs, after
 * the renderer proof and build.mjs had passed). Resolve the cli.js
 * file itself instead: pnpm links the dependency into
 * fluxer_desktop/node_modules/electron-builder (a symlink on POSIX,
 * a junction on Windows), and the exported main entry
 * (dist/index.js) resolves through that link to the real package
 * root in the workspace store, whose cli.js sits two levels up.
 * Running cli.js with Node directly keeps avoiding the Windows
 * .cmd shim and its quoting.
 */
export function resolveElectronBuilderCli(
	rootDir = ROOT_DIR,
	{existsSync = fs.existsSync, resolveMain = () => require.resolve('electron-builder')} = {},
) {
	const candidates = [
		path.join(rootDir, 'node_modules', 'electron-builder', 'cli.js'),
		path.join(rootDir, '..', 'node_modules', 'electron-builder', 'cli.js'),
	];
	try {
		// dist/index.js -> package root -> cli.js
		candidates.push(path.join(path.dirname(path.dirname(resolveMain())), 'cli.js'));
	} catch {
		// Not resolvable as a module; the direct paths above are the
		// remaining evidence, and the error below names all of them.
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(
		'electron-builder is not installed; run pnpm install first. ' +
			`Looked for cli.js at: ${candidates.join(', ')}`,
	);
}

function runStep(label, command, args) {
	console.log(`[package:dir] ${label}: ${command} ${args.join(' ')}`);
	const result = spawnSync(command, args, {cwd: ROOT_DIR, stdio: 'inherit', env: process.env});
	if (result.error) {
		console.error(`[package:dir] ${label} failed to start: ${result.error.message}`);
		process.exit(1);
	}
	if (result.status !== 0) {
		console.error(`[package:dir] ${label} failed with exit code ${result.status ?? 'unknown'}.`);
		process.exit(result.status ?? 1);
	}
}

function main() {
	const argv = process.argv.slice(2);
	let target;
	try {
		target = resolvePackageTarget(argv, process.env);
	} catch (error) {
		console.error(`[package:dir] ${error.message}`);
		process.exit(1);
	}
	const {platform, arch, rustTarget, pinnedArch, allowMissingStudioEngine} = target;
	console.log(
		`[package:dir] packaging ${platform}/${arch}; studio engine target ${rustTarget ?? '(universal, prebuilt)'}`,
	);

	if (allowMissingStudioEngine) {
		console.warn(
			'[package:dir] FLUXER_ALLOW_MISSING_STUDIO_ENGINE=1: skipping the studio engine build (debug only; ' +
				'release packaging must never set this).',
		);
	} else if (arch === 'universal') {
		// A single cargo target cannot produce the fat binary a
		// universal package's beforePack proof requires; only a
		// prebuilt, verified universal engine may proceed.
		const enginePath = path.join(ROOT_DIR, 'native', 'studio-engine', 'dist-bin', 'studio-engine');
		try {
			verifyStudioEngineBinary(enginePath, {platform, arch});
		} catch (error) {
			console.error(
				`[package:dir] ${error.message}\n` +
					'[package:dir] Build the engine for x86_64-apple-darwin and aarch64-apple-darwin, combine them with ' +
					'`lipo -create` into native/studio-engine/dist-bin/studio-engine, and retry.',
			);
			process.exit(1);
		}
		console.log('[package:dir] using the verified universal studio engine already in dist-bin/.');
	} else {
		runStep('build studio engine', process.execPath, [
			path.join(ROOT_DIR, 'scripts', 'build-studio-engine.mjs'),
			'--target',
			rustTarget,
		]);
	}

	const useSharedRenderer = argv.includes('--use-shared-renderer');
	runStep('build desktop shell and renderer', process.execPath, [
		path.join(ROOT_DIR, 'scripts', 'build.mjs'),
		...(useSharedRenderer ? ['--use-shared-renderer'] : []),
	]);

	let electronBuilderCli;
	try {
		electronBuilderCli = resolveElectronBuilderCli();
	} catch (error) {
		console.error(`[package:dir] ${error.message}`);
		process.exit(1);
	}
	runStep('electron-builder', process.execPath, [
		electronBuilderCli,
		'--config',
		'electron-builder.config.cjs',
		'--dir',
		...argv.filter((argument) => argument !== '--use-shared-renderer'),
		...(pinnedArch != null ? [`--${pinnedArch}`] : []),
	]);
}

if (process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	main();
}
