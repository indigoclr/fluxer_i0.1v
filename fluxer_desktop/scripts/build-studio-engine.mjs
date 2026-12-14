// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Build the native studio engine (Rust crate in native/studio-engine)
 * and copy the binary into native/studio-engine/dist-bin/, where
 * electron-builder picks it up as an extraResource (resources/studio-engine/)
 * and the dev runtime lookup finds it.
 *
 * Usage:
 *   node scripts/build-studio-engine.mjs [--target <rust-triple>]
 *   STUDIO_ENGINE_TARGET=x86_64-pc-windows-msvc node scripts/build-studio-engine.mjs
 *
 * Without a target, builds for the host. Cross-compiling (e.g. Windows
 * x64/arm64 from CI) needs the matching rustup target installed; this
 * script deliberately does not install toolchains.
 */

import {execFileSync, spawnSync} from 'node:child_process';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const {verifyStudioEngineBinary} = require('./package-verify.cjs');

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const CRATE_DIR = path.join(ROOT_DIR, 'native', 'studio-engine');
const DIST_BIN_DIR = path.join(CRATE_DIR, 'dist-bin');

function parseTarget(argv) {
	const flagAt = argv.indexOf('--target');
	if (flagAt >= 0 && argv[flagAt + 1]) return argv[flagAt + 1];
	const inline = argv.find((arg) => arg.startsWith('--target='));
	if (inline) return inline.slice('--target='.length);
	return process.env.STUDIO_ENGINE_TARGET || process.env.CARGO_BUILD_TARGET || null;
}

function fail(message) {
	console.error(`[build-studio-engine] ${message}`);
	process.exit(1);
}

if (!fs.existsSync(path.join(CRATE_DIR, 'Cargo.toml'))) {
	fail(
		`native studio engine crate not found at ${CRATE_DIR} (Cargo.toml missing). ` +
			'The Rust crate must exist before the engine can be built.',
	);
}

const target = parseTarget(process.argv.slice(2));
const isWindowsTarget = target != null ? target.includes('windows') : process.platform === 'win32';
const binaryName = isWindowsTarget ? 'studio-engine.exe' : 'studio-engine';

const cargoArgs = ['build', '--release', '--manifest-path', path.join(CRATE_DIR, 'Cargo.toml')];
if (target != null) cargoArgs.push('--target', target);
console.log(`[build-studio-engine] cargo ${cargoArgs.join(' ')}`);
const build = spawnSync('cargo', cargoArgs, {stdio: 'inherit'});
if (build.error) {
	fail(`failed to run cargo (${build.error.message}). Install Rust via rustup and retry.`);
}
if (build.status !== 0) {
	fail(`cargo build failed with exit code ${build.status ?? 'unknown'}.`);
}

// Ask cargo where artifacts landed (workspace target dirs vary).
let targetDirectory = path.join(CRATE_DIR, 'target');
try {
	const metadata = JSON.parse(
		execFileSync(
			'cargo',
			['metadata', '--format-version', '1', '--no-deps', '--manifest-path', path.join(CRATE_DIR, 'Cargo.toml')],
			{encoding: 'utf8'},
		),
	);
	if (typeof metadata.target_directory === 'string') targetDirectory = metadata.target_directory;
} catch {
	// Fall back to the crate-local target/ guess below.
}

const candidates = [
	...(target != null ? [path.join(targetDirectory, target, 'release', binaryName)] : []),
	path.join(targetDirectory, 'release', binaryName),
	path.join(CRATE_DIR, 'target', ...(target != null ? [target] : []), 'release', binaryName),
];
const builtBinary = candidates.find((candidate) => fs.existsSync(candidate));
if (builtBinary == null) {
	fail(`built binary not found; looked in:\n  ${candidates.join('\n  ')}`);
}

fs.mkdirSync(DIST_BIN_DIR, {recursive: true});
const destination = path.join(DIST_BIN_DIR, binaryName);
fs.copyFileSync(builtBinary, destination);
if (!isWindowsTarget) fs.chmodSync(destination, 0o755);
// dist-bin/ holds exactly one binary and packaging trusts it for the
// target being packaged, so prove here that what cargo produced
// really is the requested platform/arch (a stale or mis-targeted
// artifact must fail now, not inside a user's portable folder).
const targetPlatform =
	target == null
		? process.platform
		: target.includes('windows')
			? 'win32'
			: target.includes('apple') || target.includes('darwin')
				? 'darwin'
				: 'linux';
const targetArch =
	target == null
		? process.arch
		: target.startsWith('aarch64') || target.startsWith('arm64')
			? 'arm64'
			: target.startsWith('x86_64')
				? 'x64'
				: null;
if (targetArch == null) {
	fail(`cannot map Rust target ${target} to a package architecture (expected x86_64-* or aarch64-*).`);
}
try {
	verifyStudioEngineBinary(destination, {platform: targetPlatform, arch: targetArch});
} catch (error) {
	fail(error.message);
}
console.log(`[build-studio-engine] copied ${builtBinary} -> ${destination} (${targetPlatform}/${targetArch} verified)`);
