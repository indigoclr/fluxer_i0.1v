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
// The package name becomes one folder inside the output and
// the ZIP root prefix; a name carrying separators would stage
// (and first delete) a tree outside the output directory.
if (
	name === '' ||
	name === '.' ||
	name === '..' ||
	/[/\\:<>"|?*\u0000-\u001f]/u.test(name) ||
	/[. ]$/u.test(name) ||
	/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
) {
	console.error(
		`Portable packaging failed: --name must be a single folder name that extracts as itself on Windows, got ${JSON.stringify(name)}`,
	);
	process.exit(1);
}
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
const deriveSourceSha = () => {
	try {
		const head = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
			.trim()
			.toLowerCase();
		return /^[0-9a-f]{40}$/.test(head) ? head : null;
	} catch {
		return null;
	}
};
const sourceSha =
	argValue('--source-sha') ??
	process.env.SOURCE_SHA ??
	process.env.FLUXER_SOURCE_SHA ??
	process.env.GITHUB_SHA ??
	deriveSourceSha();
if (sourceSha == null || !/^[0-9a-f]{40}$/.test(sourceSha)) {
	// Named failure: a package without the commit stamp
	// cannot prove its renderer is the one built from the
	// claimed source (two dev builds share a version).
	console.error(
		'Portable packaging failed: RendererSourceShaMissingError: no full commit SHA available ' +
			'(pass --source-sha or set SOURCE_SHA); refusing to record sourceSha: null.',
	);
	process.exit(1);
}
const buildVersion = process.env.BUILD_VERSION || null;
// Renderer anchor: BUILD_VERSION, or "dev" (the stamp a renderer
// build without BUILD_VERSION carries). Packaging an existing
// unpacked folder re-proves its renderer against this anchor, so
// a stale renderer from a previous release fails by name here
// instead of shipping on internal version agreement alone.
const expectedRendererVersion = buildVersion ?? 'dev';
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
let inputProof;
try {
	// Fail before staging anything when the unpacked app is already
	// missing its executable, studio engine or Discord runtime.
	inputProof = verifyPackagedAppDir(input, {...target, expectedRendererVersion, expectedSourceSha: sourceSha});
	console.log(
		`Verified input renderer ${inputProof.renderer.version} ` +
			`(${inputProof.renderer.fileCount} files, ${inputProof.renderer.verifiedAssetCount} sha256-verified assets, ` +
			`${inputProof.renderer.entryScripts.length} entry scripts, ${inputProof.renderer.linkedAssets.length} linked assets, ${inputProof.renderer.cssReferenceCount} CSS references, ` +
			`shell ${inputProof.shell.packageVersion} (${inputProof.shell.fileCount} shell files, ${inputProof.shell.importClosureCount} imports, ${inputProof.shell.splashReferenceCount} splash references), ` +
			`tree ${inputProof.treeFileCount} files/${inputProof.treeSymlinkCount} symlinks/${inputProof.treeDirectoryCount} directories/${inputProof.treeBytes} bytes, ` +
			`digest ${inputProof.renderer.digest.slice(0, 12)}, shell digest ${inputProof.shell.digest.slice(0, 12)}, ` +
			`tree digest ${inputProof.treeFileDigest.slice(0, 12)}, ` +
			`portable-stage digest ${inputProof.portableStageDigest.slice(0, 12)}; no sw.js).`,
	);
} catch (error) {
	console.error(`Portable packaging failed: ${error.message}`);
	process.exit(1);
}

const stage = path.join(output, name);
// Staging deletes the stage folder first, so it must be
// disjoint from the input: an overlapping pair would delete
// the verified input (or nest the stage inside it) before the
// copy, and the ZIP would not be the app that was proven.
{
	const inputReal = fs.realpathSync(input);
	// Resolve the stage through its nearest existing ancestor:
	// a symlinked --output must not smuggle the stage inside
	// the input (deleting it before the copy) while the lexical
	// path looks disjoint.
	let stageReal = path.resolve(stage);
	const stageSuffix = [];
	while (!fs.existsSync(stageReal)) {
		const parent = path.dirname(stageReal);
		if (parent === stageReal) break;
		stageSuffix.unshift(path.basename(stageReal));
		stageReal = parent;
	}
	stageReal = path.join(fs.realpathSync(stageReal), ...stageSuffix);
	const contains = (parent, child) => {
		const relative = path.relative(parent, child);
		return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
	};
	if (contains(stageReal, inputReal) || contains(inputReal, stageReal)) {
		console.error(
			`Portable packaging failed: staging folder ${stageReal} overlaps input ${inputReal}; point --output elsewhere.`,
		);
		process.exit(1);
	}
}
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
if (fs.existsSync(localesDir) && fs.lstatSync(localesDir).isSymbolicLink()) {
	// Stripping through a symlinked locales/ would delete files
	// outside the stage (the input or host tree it points at).
	console.error('Portable packaging failed: staged locales/ is a symlink; refusing to strip through it.');
	process.exit(1);
}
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

// Added portable files must not be written through a symlink
// the input planted at those names (that would truncate a host
// file and ship a link instead of the proven document): unlink
// the link itself, never its target.
for (const added of [
	'.portable',
	'data',
	// data/.keep is written below: a symlink planted there
	// would be followed and truncate its target before the
	// staged proof rejects the link itself.
	'data/.keep',
	'PORTABLE.md',
	'BUILD-METADATA.json',
	'fluxer-launcher.sh',
	'fluxer.apparmor.profile',
	'LINUX-STARTUP.md',
]) {
	const addedPath = path.join(stage, added);
	if (fs.existsSync(addedPath) && fs.lstatSync(addedPath).isSymbolicLink()) fs.rmSync(addedPath);
}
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
let stageProof;
try {
	stageProof = verifyPackagedAppDir(stage, {
		...target,
		portable: true,
		expectedSourceSha: sourceSha,
		expectedElectronKind: electronKind,
		expectedName: name,
		expectedVersion: buildVersion ?? undefined,
		expectedRendererVersion,
	});
	// Staging strips source maps and nothing else from the
	// renderer, so the staged digest must equal the input digest
	// computed without source maps: the staged tree is the
	// proven input tree, not a swapped or partially copied one.
	if (stageProof.renderer.digest !== inputProof.renderer.digestWithoutSourceMaps) {
		throw new Error(
			`RendererChangedAfterVerificationError: staged renderer digest ${stageProof.renderer.digest} ` +
				`(${stageProof.renderer.fileCount} files) does not match the verified input ` +
				`${inputProof.renderer.digestWithoutSourceMaps} without source maps (${inputProof.renderer.fileCount} files with them).`,
		);
	}
	// The shell tree and the executable/engine bytes chain the
	// same way: staging copies them and strips only source maps
	// (excluded from the shell digest), so any swap between the
	// verified input and the staged folder fails by name.
	if (stageProof.portableStageDigest !== inputProof.portableStageDigest) {
		throw new Error(
			`RendererChangedAfterVerificationError: staged whole-tree digest ${stageProof.portableStageDigest} ` +
				`(${stageProof.treeFileCount} files) does not match the verified input ${inputProof.portableStageDigest} ` +
				`(${inputProof.treeFileCount} files) outside the stripped/added portable files.`,
		);
	}
	if (
		stageProof.shell.digest !== inputProof.shell.digest ||
		stageProof.executableDigest !== inputProof.executableDigest ||
		stageProof.engineDigest !== inputProof.engineDigest
	) {
		throw new Error(
			`RendererChangedAfterVerificationError: staged shell/executable/engine digests ` +
				`(${stageProof.shell.digest}, ${stageProof.executableDigest}, ${stageProof.engineDigest}) do not match ` +
				`the verified input (${inputProof.shell.digest}, ${inputProof.executableDigest}, ${inputProof.engineDigest}).`,
		);
	}
	console.log(
		`Verified staged renderer ${stageProof.renderer.version} ` +
			`(${stageProof.renderer.fileCount} files, ${stageProof.renderer.verifiedAssetCount} sha256-verified assets, ` +
			`${stageProof.renderer.entryScripts.length} entry scripts, ${stageProof.renderer.linkedAssets.length} linked assets, ${stageProof.renderer.cssReferenceCount} CSS references, ` +
			`shell ${stageProof.shell.packageVersion} (${stageProof.shell.fileCount} shell files, ${stageProof.shell.importClosureCount} imports, ${stageProof.shell.splashReferenceCount} splash references), ` +
			`tree ${stageProof.treeFileCount} files/${stageProof.treeSymlinkCount} symlinks/${stageProof.treeDirectoryCount} directories/${stageProof.treeBytes} bytes, ` +
			`digest ${stageProof.renderer.digest.slice(0, 12)}, shell digest ${stageProof.shell.digest.slice(0, 12)}, ` +
			`tree digest ${stageProof.treeFileDigest.slice(0, 12)}, ` +
			`portable-stage digest ${stageProof.portableStageDigest.slice(0, 12)}; no sw.js).`,
	);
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
	const zipProof = verifyPortableZip(zipPath, {
		name,
		...target,
		stagedDir: stage,
		expectedSourceSha: sourceSha,
		expectedElectronKind: electronKind,
		expectedVersion: buildVersion ?? undefined,
		expectedRendererVersion,
	});
	if (zipProof.renderer.digest !== stageProof.renderer.digest) {
		throw new Error(
			`RendererChangedAfterVerificationError: ZIP renderer digest ${zipProof.renderer.digest} ` +
				`does not match the verified staged renderer ${stageProof.renderer.digest}.`,
		);
	}
	if (zipProof.treeFileDigest !== stageProof.treeFileDigest) {
		throw new Error(
			`RendererChangedAfterVerificationError: ZIP whole-tree digest ${zipProof.treeFileDigest} ` +
				`(${zipProof.reconciledFileCount} reconciled entries) does not match the verified staged tree ${stageProof.treeFileDigest}.`,
		);
	}
	if (zipProof.shell.digest !== stageProof.shell.digest) {
		throw new Error(
			`RendererChangedAfterVerificationError: ZIP shell digest ${zipProof.shell.digest} ` +
				`does not match the verified staged shell ${stageProof.shell.digest}.`,
		);
	}
	if (
		zipProof.executableDigest !== stageProof.executableDigest ||
		zipProof.engineDigest !== stageProof.engineDigest
	) {
		throw new Error(
			`RendererChangedAfterVerificationError: ZIP executable/engine digests ` +
				`(${zipProof.executableDigest}, ${zipProof.engineDigest}) do not match the verified staged ` +
				`(${stageProof.executableDigest}, ${stageProof.engineDigest}).`,
		);
	}
	console.log(
		`Verified ZIP renderer ${zipProof.renderer.version} ` +
			`(${zipProof.renderer.fileCount} files, ${zipProof.renderer.verifiedAssetCount} sha256-verified assets, ` +
			`${zipProof.renderer.entryScripts.length} entry scripts, ${zipProof.renderer.linkedAssets.length} linked assets, ` +
			`${zipProof.renderer.cssReferenceCount} CSS references, ${zipProof.entryCount} ZIP entries, ` +
			`${zipProof.reconciledFileCount} reconciled entries ` +
			`(${zipProof.treeFileCount} files/${zipProof.treeSymlinkCount} symlinks/${zipProof.treeBytes} bytes), ` +
			`shell ${zipProof.shell.packageVersion} (${zipProof.shell.fileCount} shell files, ${zipProof.shell.importClosureCount} imports, ${zipProof.shell.splashReferenceCount} splash references), ` +
			`digest ${zipProof.renderer.digest.slice(0, 12)}, shell digest ${zipProof.shell.digest.slice(0, 12)}, ` +
			`tree digest ${zipProof.treeFileDigest.slice(0, 12)}; no sw.js).`,
	);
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
