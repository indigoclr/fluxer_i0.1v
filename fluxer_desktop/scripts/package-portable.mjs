// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Builds a portable distribution folder/ZIP from an electron-builder
 * unpacked output directory:
 *
 *   node scripts/package-portable.mjs --input dist-electron/win-unpacked \
 *     --output dist-portable --name Fluxer-Portable-win-x64
 *
 * The result is the app files plus a `.portable` marker (which is what
 * turns portable mode on), PORTABLE.md, BUILD-METADATA.json (source
 * commit + bundled Electron kind, so the stock-Electron disclosure
 * travels with the artifact), a `data/` directory and a SHA-256
 * checksum file next to the ZIP. Linux packages also ship
 * fluxer-launcher.sh (sandbox on; never --no-sandbox by default),
 * fluxer.apparmor.profile and LINUX-STARTUP.md, and the finished ZIP
 * is checked against the GLIBC_2.39 ceiling. The input directory, the
 * staged folder and the finished ZIP are all verified (executable,
 * studio engine platform/arch, Discord runtime, .portable, data/,
 * PORTABLE.md); any miss fails the packaging and no ZIP is kept. Signing/notarization is not done
 * here: sign the app before packaging, exactly like the installer build.
 * A portable folder must never be produced from a signed-then-modified
 * binary, so this script only adds files next to the app, never inside
 * the .app bundle or the executable.
 */

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {
	detectBinary,
	inferPlatformArchFromName,
	normalizePlatform,
	verifyPackagedAppDir,
	verifyPortableZip,
	verifyPortableZipGlibc,
} = require('./package-verify.cjs');

function argValue(name) {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : null;
}

const input = argValue('--input');
const output = argValue('--output') ?? 'dist-portable';
const name = argValue('--name') ?? 'Fluxer-Portable';
if (!input || !fs.existsSync(input)) {
	console.error(
		'Usage: package-portable.mjs --input <unpacked-dir> [--output <dir>] [--name <name>] [--platform win32|darwin|linux] [--arch x64|arm64|universal] [--source-sha <40-hex>] [--electron-kind stock|patched|unknown]',
	);
	process.exit(1);
}

// Target platform/arch: explicit flags win, then the package name,
// then the executable actually present in the input. Verification is
// meaningless without a target, so an undetectable one fails here.
function detectTarget() {
	const inferred = inferPlatformArchFromName(name);
	// Normalize aliases (--platform windows/mac) once, here: the raw
	// value is recorded in BUILD-METADATA.json, whose verification
	// expects the canonical win32/darwin/linux form on every OS.
	let platform = argValue('--platform') ?? inferred.platform;
	platform = platform == null ? null : normalizePlatform(platform);
	let arch = argValue('--arch') ?? inferred.arch;
	if (platform == null) {
		const entries = fs.readdirSync(input);
		platform = entries.some((entry) => entry.endsWith('.app'))
			? 'darwin'
			: entries.includes('Fluxer.exe')
				? 'win32'
				: entries.includes('fluxer')
					? 'linux'
					: null;
	}
	if (arch == null && platform != null) {
		const exeName = platform === 'win32' ? 'Fluxer.exe' : platform === 'linux' ? 'fluxer' : null;
		const exePath = exeName == null ? null : path.join(input, exeName);
		if (exePath != null && fs.existsSync(exePath)) {
			const detected = detectBinary(fs.readFileSync(exePath));
			arch = detected?.archs.length === 1 ? detected.archs[0] : null;
		}
	}
	if (platform == null || arch == null) {
		console.error(
			`Cannot determine target platform/arch for ${name} (platform=${platform}, arch=${arch}); pass --platform and --arch.`,
		);
		process.exit(1);
	}
	if (!['win32', 'darwin', 'linux'].includes(platform) || !['x64', 'arm64', 'universal'].includes(arch)) {
		console.error(
			`Unsupported target platform/arch for ${name} (platform=${platform}, arch=${arch}); ` +
				'pass --platform win32|darwin|linux and --arch x64|arm64|universal.',
		);
		process.exit(1);
	}
	return {platform, arch};
}

const target = detectTarget();

// Build metadata recorded in the package: the exact source commit
// (CI passes --source-sha; a mismatch with the checkout fails there)
// and which Electron build is bundled. Stock Electron (no VA-API
// patch) must be disclosed in the artifact, not only in CI logs.
const sourceSha = argValue('--source-sha') ?? process.env.FLUXER_SOURCE_SHA ?? process.env.GITHUB_SHA ?? null;
if (sourceSha != null && !/^[0-9a-f]{40}$/.test(sourceSha)) {
	console.error(`Portable packaging failed: --source-sha is not a full commit SHA: ${sourceSha}`);
	process.exit(1);
}
if (sourceSha == null) {
	console.warn('Warning: no --source-sha given; BUILD-METADATA.json will record sourceSha: null.');
}
const buildVersion = process.env.BUILD_VERSION || null;
const electronKind =
	argValue('--electron-kind') ??
	(process.env.FLUXER_ALLOW_STOCK_ELECTRON === '1'
		? 'stock'
		: process.env.FLUXER_ELECTRON_DIST
			? 'patched'
			: 'unknown');
const ELECTRON_DISCLOSURES = {
	stock: 'The bundled Electron is the stock Electron build, without the VA-API synchronization patch.',
	patched: 'The bundled Electron is the patched Electron build (VA-API synchronization patch).',
	unknown: 'The bundled Electron kind was not recorded at packaging time; treat it as unverified.',
};
if (!Object.hasOwn(ELECTRON_DISCLOSURES, electronKind)) {
	console.error(`Portable packaging failed: --electron-kind must be stock, patched or unknown, got ${electronKind}`);
	process.exit(1);
}
try {
	// Fail before staging anything when the unpacked app is already
	// missing its executable, studio engine or Discord runtime.
	verifyPackagedAppDir(input, target);
} catch (error) {
	console.error(`Portable packaging failed: ${error.message}`);
	process.exit(1);
}

const stage = path.join(output, name);
fs.rmSync(stage, {recursive: true, force: true});
fs.mkdirSync(stage, {recursive: true});
// verbatimSymlinks: keep relative symlink targets relative (the
// Linux legacy fluxer_desktop -> fluxer). The default rewrites them
// to absolute paths on the build machine, which would ship a link
// pointing at the CI runner instead of the extracted folder.
fs.cpSync(input, stage, {recursive: true, verbatimSymlinks: true});

// Lightweighting: drop source maps and Electron locales other than
// English/Japanese from the staged copy (never from the input). The
// app itself is untouched; this only removes files it does not load
// for our supported UI languages. Report what was saved.
let strippedBytes = 0;
let strippedFiles = 0;
function stripWalk(dir) {
	for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			stripWalk(full);
		} else if (entry.name.endsWith('.map')) {
			strippedBytes += fs.statSync(full).size;
			strippedFiles++;
			fs.rmSync(full);
		}
	}
}
stripWalk(stage);
const localesDir = path.join(stage, 'locales');
if (fs.existsSync(localesDir)) {
	for (const file of fs.readdirSync(localesDir)) {
		if (!/^(en-US|ja)\.pak$/.test(file)) {
			const full = path.join(localesDir, file);
			strippedBytes += fs.statSync(full).size;
			strippedFiles++;
			fs.rmSync(full);
		}
	}
}
console.log(
	`Stripped ${strippedFiles} files (${(strippedBytes / 1024 / 1024).toFixed(1)} MiB) for lightweight portable build`,
);

// Portable marker + data directory + docs, next to the executable.
// PORTABLE.md is required: shipping without the portable-mode docs
// (read-only folder, update-by-replacement) is a packaging failure,
// not a silent omission.
fs.writeFileSync(path.join(stage, '.portable'), '');
fs.mkdirSync(path.join(stage, 'data'), {recursive: true});
// Placeholder so data/ survives ZIP tools that drop empty folders;
// it sits beside data/fluxer/ and is never read by the app.
fs.writeFileSync(path.join(stage, 'data', '.keep'), '');
const portableDoc = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'PORTABLE.md');
if (!fs.existsSync(portableDoc)) {
	console.error(`Portable packaging failed: PORTABLE.md not found at ${portableDoc}`);
	process.exit(1);
}
fs.copyFileSync(portableDoc, path.join(stage, 'PORTABLE.md'));
fs.writeFileSync(
	path.join(stage, 'BUILD-METADATA.json'),
	`${JSON.stringify(
		{
			schemaVersion: 1,
			name,
			platform: target.platform,
			arch: target.arch,
			version: buildVersion,
			sourceSha,
			electron: {kind: electronKind, disclosure: ELECTRON_DISCLOSURES[electronKind]},
			...(target.platform === 'linux'
				? {glibcCeiling: 'GLIBC_2.39', minimumEnvironment: 'Ubuntu 24.04 LTS equivalent'}
				: {}),
		},
		null,
		'\t',
	)}\n`,
);
if (target.platform === 'linux') {
	const linuxPackagingDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'packaging', 'linux');
	for (const file of ['fluxer-launcher.sh', 'fluxer.apparmor.profile', 'LINUX-STARTUP.md']) {
		const source = path.join(linuxPackagingDir, file);
		if (!fs.existsSync(source)) {
			console.error(`Portable packaging failed: Linux portable file not found at ${source}`);
			process.exit(1);
		}
		fs.copyFileSync(source, path.join(stage, file));
	}
	fs.chmodSync(path.join(stage, 'fluxer-launcher.sh'), 0o755);
}
try {
	verifyPackagedAppDir(stage, {
		...target,
		portable: true,
		expectedSourceSha: sourceSha ?? undefined,
		expectedElectronKind: electronKind,
		expectedName: name,
		expectedVersion: buildVersion ?? undefined,
	});
} catch (error) {
	console.error(`Portable packaging failed: ${error.message}`);
	process.exit(1);
}

const zipPath = path.join(output, `${name}.zip`);
fs.rmSync(zipPath, {force: true});
fs.rmSync(`${zipPath}.sha256`, {force: true});
if (process.platform === 'win32') {
	// Paths travel via the environment, never string interpolation,
	// so spaces/quotes in the output path cannot break the command.
	execFileSync(
		'powershell',
		[
			'-NoProfile',
			'-Command',
			// includeBaseDirectory: $true wraps the app in the
			// '<name>/' folder, the same ZIP layout the non-Windows
			// `zip -r <name>` path produces and the layout the CI
			// launch proof extracts. Without it the entries land at
			// the archive root and Fluxer.exe is not where consumers
			// look for it.
			'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
				'[System.IO.Compression.ZipFile]::CreateFromDirectory($env:FLUXER_PORTABLE_STAGE, $env:FLUXER_PORTABLE_ZIP, [System.IO.Compression.CompressionLevel]::Optimal, $true)',
		],
		{
			stdio: 'inherit',
			env: {
				...process.env,
				FLUXER_PORTABLE_STAGE: path.resolve(stage),
				FLUXER_PORTABLE_ZIP: path.resolve(zipPath),
			},
		},
	);
} else {
	// -y stores symlinks as symlinks. Without it zip follows them and
	// archives the target bytes again: the Linux legacy symlink
	// fluxer_desktop -> fluxer alone duplicated the whole executable
	// inside the ZIP.
	execFileSync('zip', ['-r', '-y', '-q', path.resolve(zipPath), name], {cwd: output, stdio: 'inherit'});
}
try {
	// The ZIP itself is the artifact users download: prove every
	// entry matches the verified staged folder byte-for-byte (no
	// extra/missing/altered entries), data/ ships empty apart from
	// .keep, and every native binary matches the target arch.
	verifyPortableZip(zipPath, {
		name,
		...target,
		stagedDir: stage,
		expectedSourceSha: sourceSha ?? undefined,
		expectedElectronKind: electronKind,
	});
	if (target.platform === 'linux') {
		// electron-builder's glibc baseline check skips --dir packs,
		// so check the shipped ZIP itself against the Ubuntu 24.04
		// ceiling; a newer requirement fails packaging.
		const checked = verifyPortableZipGlibc(zipPath);
		console.log(`glibc check: ${checked.length} ELF file(s) at or below GLIBC_2.39`);
	}
} catch (error) {
	fs.rmSync(zipPath, {force: true});
	fs.rmSync(`${zipPath}.sha256`, {force: true});
	console.error(`Portable packaging failed: ${error.message}`);
	process.exit(1);
}

const hash = createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
fs.writeFileSync(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);
console.log(`Portable package: ${zipPath}`);
console.log(`SHA-256: ${hash}`);
