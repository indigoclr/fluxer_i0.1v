// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Release-package verification shared by electron-builder
 * (beforePack/afterPack) and scripts/package-portable.mjs.
 *
 * A packaged build must never ship without the studio engine, with an
 * engine built for the wrong platform/architecture, or without the
 * Discord bot runtime: each of those used to degrade to a runtime
 * "not found / not included" message in a build that looked green.
 * Everything here throws on the first problem so packaging fails.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/** Discord packages loaded from node_modules at runtime (esbuild externals + closure). */
const DISCORD_RUNTIME_PACKAGES = Object.freeze([
	'discord.js',
	'@discordjs/voice',
	'@discordjs/builders',
	'@discordjs/collection',
	'@discordjs/formatters',
	'@discordjs/rest',
	'@discordjs/util',
	'@discordjs/ws',
	'@snazzah/davey',
	'discord-api-types',
	'prism-media',
	'opusscript',
	'@noble/ciphers',
	'ws',
	'undici',
]);

/**
 * Linux-only files a portable package must ship next to the
 * executable. BUILD-METADATA.json is required on every platform and
 * is checked separately, so it is not listed here.
 */
const LINUX_PORTABLE_FILES = Object.freeze(['fluxer-launcher.sh', 'fluxer.apparmor.profile', 'LINUX-STARTUP.md']);

/**
 * glibc ceiling for the Linux portable ZIP: it is built on
 * Ubuntu 24.04 (glibc 2.39), which is also the documented minimum
 * environment. This is deliberately separate from the stricter
 * baseline electron-builder enforces for distributable Linux targets
 * (deb/rpm/...): the portable build packages with `--dir`, which that
 * check skips, so the ZIP itself is checked here instead.
 */
const LINUX_PORTABLE_GLIBC_CEILING = Object.freeze({major: 2, minor: 39, patch: 0, name: 'GLIBC_2.39'});

function normalizePlatform(platform) {
	if (platform === 'windows' || platform === 'win') return 'win32';
	if (platform === 'mac' || platform === 'macos' || platform === 'mas') return 'darwin';
	return platform;
}

function studioEngineBinaryName(platform) {
	return normalizePlatform(platform) === 'win32' ? 'studio-engine.exe' : 'studio-engine';
}

/**
 * Identify an executable buffer: format ('pe' | 'elf' | 'macho' |
 * 'macho-fat') and the architectures it contains ('x64' | 'arm64' |
 * 'ia32' | 'arm' | 'unknown-<id>'). Returns null for anything else.
 */
function detectBinary(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 20) return null;
	// PE (Windows): MZ header, PE signature at e_lfanew, machine type.
	if (buffer[0] === 0x4d && buffer[1] === 0x5a) {
		const peOffset = buffer.readUInt32LE(0x3c);
		if (peOffset + 6 > buffer.length) return null;
		if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') return null;
		const machine = buffer.readUInt16LE(peOffset + 4);
		const arch = {0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32'}[machine] ?? `unknown-0x${machine.toString(16)}`;
		return {format: 'pe', archs: [arch]};
	}
	// ELF (Linux): e_machine at offset 18, endianness from EI_DATA.
	if (buffer[0] === 0x7f && buffer.toString('ascii', 1, 4) === 'ELF') {
		const littleEndian = buffer[5] !== 2;
		const machine = littleEndian ? buffer.readUInt16LE(18) : buffer.readUInt16BE(18);
		const arch = {62: 'x64', 183: 'arm64', 3: 'ia32', 40: 'arm'}[machine] ?? `unknown-${machine}`;
		return {format: 'elf', archs: [arch]};
	}
	// Mach-O fat (universal macOS): CAFEBABE, big-endian arch table.
	if (buffer.readUInt32BE(0) === 0xcafebabe || buffer.readUInt32BE(0) === 0xcafebabf) {
		const count = buffer.readUInt32BE(4);
		const archs = [];
		for (let index = 0; index < count; index += 1) {
			const offset = 8 + index * 20;
			if (offset + 4 > buffer.length) break;
			archs.push(machOCpuArch(buffer.readUInt32BE(offset)));
		}
		return {format: 'macho-fat', archs};
	}
	// Mach-O thin: 64-bit magic in either byte order, cputype next.
	const magic = buffer.readUInt32BE(0);
	if (magic === 0xcffaedfe || magic === 0xfeedfacf || magic === 0xcefaedfe || magic === 0xfeedface) {
		const littleEndian = magic === 0xcffaedfe || magic === 0xcefaedfe;
		const cpu = littleEndian ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
		return {format: 'macho', archs: [machOCpuArch(cpu)]};
	}
	return null;
}

function machOCpuArch(cpu) {
	if (cpu === 0x01000007) return 'x64';
	if (cpu === 0x0100000c) return 'arm64';
	if (cpu === 7) return 'ia32';
	if (cpu === 12) return 'arm';
	return `unknown-0x${cpu.toString(16)}`;
}

const PLATFORM_FORMATS = {win32: ['pe'], linux: ['elf'], darwin: ['macho', 'macho-fat']};

/** Throw unless `buffer` is a binary for platform/arch (universal = both). */
function verifyBinaryBytes(buffer, {platform, arch, label}) {
	const targetPlatform = normalizePlatform(platform);
	const detected = detectBinary(buffer);
	if (detected == null) {
		throw new Error(`${label} is not a recognized executable (expected a ${targetPlatform}/${arch} binary).`);
	}
	const formats = PLATFORM_FORMATS[targetPlatform];
	if (formats != null && !formats.includes(detected.format)) {
		throw new Error(
			`${label} is a ${detected.format} binary (${detected.archs.join(', ')}), ` +
				`but this package targets ${targetPlatform}/${arch}. Rebuild it for the target platform.`,
		);
	}
	const required = arch === 'universal' ? ['x64', 'arm64'] : [arch];
	const missing = required.filter((requiredArch) => !detected.archs.includes(requiredArch));
	if (missing.length > 0) {
		throw new Error(
			`${label} is built for ${detected.archs.join(', ') || 'an unknown architecture'}, ` +
				`but this package targets ${targetPlatform}/${arch} (missing ${missing.join(', ')}). ` +
				'Rebuild it for the target architecture before packaging.',
		);
	}
	return detected;
}

function readFileOrThrow(filePath, label) {
	let buffer;
	try {
		buffer = fs.readFileSync(filePath);
	} catch (error) {
		if (error?.code === 'ENOENT') {
			throw new Error(`${label} is missing: ${filePath}`);
		}
		throw error;
	}
	if (buffer.length === 0) throw new Error(`${label} is empty: ${filePath}`);
	return buffer;
}

/** The release gate for the engine in dist-bin/ (beforePack) and in the package (afterPack). */
function verifyStudioEngineBinary(filePath, {platform, arch}) {
	const buffer = readFileOrThrow(
		filePath,
		`studio engine (${studioEngineBinaryName(platform)} for ${normalizePlatform(platform)}/${arch}; ` +
			'build it first, e.g. `pnpm --filter fluxer_desktop build:studio-engine` with the matching target)',
	);
	return verifyBinaryBytes(buffer, {platform, arch, label: `studio engine at ${filePath}`});
}

/** Synchronous asar header listing (same format electron-builder writes). */
function readAsarFileListSync(asarPath) {
	const buffer = readFileOrThrow(asarPath, 'packaged app.asar');
	if (buffer.length < 16) throw new Error(`packaged app.asar is truncated: ${asarPath}`);
	const headerLength = buffer.readUInt32LE(12);
	if (16 + headerLength > buffer.length) throw new Error(`packaged app.asar header is truncated: ${asarPath}`);
	let header;
	try {
		header = JSON.parse(buffer.toString('utf8', 16, 16 + headerLength));
	} catch {
		throw new Error(`packaged app.asar header is not valid JSON: ${asarPath}`);
	}
	const files = new Set();
	const walk = (node, prefix) => {
		for (const [name, child] of Object.entries(node?.files ?? {})) {
			const childPath = prefix ? `${prefix}/${name}` : name;
			if (child?.files) walk(child, childPath);
			else files.add(childPath);
		}
	};
	walk(header, '');
	return files;
}

function daveyBindingPackage(platform, arch) {
	const targetPlatform = normalizePlatform(platform);
	if (arch === 'universal') return null;
	if (targetPlatform === 'win32') return `@snazzah/davey-win32-${arch}-msvc`;
	if (targetPlatform === 'darwin') return `@snazzah/davey-darwin-${arch}`;
	if (targetPlatform === 'linux') return `@snazzah/davey-linux-${arch}-gnu`;
	return null;
}

/**
 * Discord runtime packages absent from an asar listing (+ optional
 * unpacked-dir probe). Paths may be direct (node_modules/<pkg>/...)
 * or pnpm-store nested (.../node_modules/<pkg>/...).
 */
function missingDiscordRuntimePackages(asarFiles, {platform, arch, unpackedHasPackage = () => false} = {}) {
	const normalized = [...asarFiles].map((entry) => entry.replace(/\\/g, '/'));
	const required = [...DISCORD_RUNTIME_PACKAGES];
	const binding = daveyBindingPackage(platform, arch);
	if (binding != null) required.push(binding);
	// A universal package needs both DAVE bindings.
	if (arch === 'universal') {
		required.push(daveyBindingPackage(platform, 'x64'), daveyBindingPackage(platform, 'arm64'));
	}
	return required.filter((packageName) => {
		const manifest = `node_modules/${packageName}/package.json`;
		const inAsar = normalized.some((entry) => entry === manifest || entry.endsWith(`/${manifest}`));
		return !inAsar && !unpackedHasPackage(packageName);
	});
}

function verifyDiscordRuntime(resourcesDir, {platform, arch}) {
	const asarPath = path.join(resourcesDir, 'app.asar');
	const files = readAsarFileListSync(asarPath);
	const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules');
	const missing = missingDiscordRuntimePackages(files, {
		platform,
		arch,
		unpackedHasPackage: (packageName) =>
			fs.existsSync(path.join(unpackedDir, ...packageName.split('/'), 'package.json')),
	});
	if (missing.length > 0) {
		throw new Error(
			[
				'Discord runtime package(s) missing from packaged app:',
				...missing.map((entry) => `  - ${entry}`),
				'Check discordRuntimeFilePatterns in electron-builder.config.cjs and fluxer_desktop dependencies.',
			].join('\n'),
		);
	}
}

/**
 * Locate the app executable + resources dir inside an unpacked
 * electron-builder output (win/linux flat, macOS .app bundle).
 */
function resolvePackagedLayout(appOutDir, {platform, productFilename} = {}) {
	const targetPlatform = normalizePlatform(platform);
	const entries = fs.existsSync(appOutDir) ? fs.readdirSync(appOutDir) : [];
	// Accept both the unpacked directory containing Fluxer.app and
	// the .app bundle itself (release-check takes the bundle).
	const selfBundle = targetPlatform === 'darwin' && appOutDir.endsWith('.app');
	const appBundle = selfBundle
		? path.basename(appOutDir)
		: targetPlatform === 'darwin'
			? (entries.find((name) => name.endsWith('.app')) ?? (productFilename ? `${productFilename}.app` : null))
			: null;
	if (appBundle != null) {
		const bundleName = path.basename(appBundle, '.app');
		const bundlePath = selfBundle ? appOutDir : path.join(appOutDir, appBundle);
		return {
			executable: path.join(bundlePath, 'Contents', 'MacOS', bundleName),
			resourcesDir: path.join(bundlePath, 'Contents', 'Resources'),
			appBundlePath: bundlePath,
		};
	}
	// Linux executable is the lowercase package name (linuxPackageName),
	// not productFilename ('Fluxer'); package-portable.mjs agrees.
	const executableName =
		targetPlatform === 'linux'
			? 'fluxer'
			: productFilename != null
				? targetPlatform === 'win32'
					? `${productFilename}.exe`
					: productFilename
				: targetPlatform === 'win32'
					? 'Fluxer.exe'
					: 'Fluxer';
	return {
		executable: path.join(appOutDir, executableName),
		resourcesDir: path.join(appOutDir, 'resources'),
		appBundlePath: null,
	};
}

/**
 * Verify an unpacked packaged app: executable present and built for
 * the target, studio engine present in resources with matching
 * platform/arch, Discord runtime inside the asar. With
 * `portable: true` also the .portable marker, data/ and PORTABLE.md
 * next to the executable (next to the .app on macOS).
 */
function verifyPackagedAppDir(
	appOutDir,
	{
		platform,
		arch,
		portable = false,
		productFilename,
		requireEngine = true,
		expectedSourceSha,
		expectedElectronKind,
	} = {},
) {
	const targetPlatform = normalizePlatform(platform);
	if (!fs.existsSync(appOutDir) || !fs.statSync(appOutDir).isDirectory()) {
		throw new Error(`packaged app directory is missing: ${appOutDir}`);
	}
	const layout = resolvePackagedLayout(appOutDir, {platform: targetPlatform, productFilename});
	verifyBinaryBytes(readFileOrThrow(layout.executable, 'packaged executable'), {
		platform: targetPlatform,
		arch,
		label: `packaged executable at ${layout.executable}`,
	});
	const enginePath = path.join(layout.resourcesDir, 'studio-engine', studioEngineBinaryName(targetPlatform));
	if (requireEngine) verifyStudioEngineBinary(enginePath, {platform: targetPlatform, arch});
	verifyDiscordRuntime(layout.resourcesDir, {platform: targetPlatform, arch});
	if (portable) {
		const marker = path.join(appOutDir, '.portable');
		if (!fs.existsSync(marker) || !fs.statSync(marker).isFile()) {
			throw new Error(`portable marker is missing: ${marker}`);
		}
		const dataDir = path.join(appOutDir, 'data');
		if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
			throw new Error(`portable data directory is missing: ${dataDir}`);
		}
		readFileOrThrow(path.join(appOutDir, 'PORTABLE.md'), 'portable documentation (PORTABLE.md)');
		// BUILD-METADATA.json (source commit + Electron kind) ships on
		// every platform, so verify it on every platform: a Windows
		// package must not silently lose its provenance/disclosure.
		verifyBuildMetadataBytes(readFileOrThrow(path.join(appOutDir, 'BUILD-METADATA.json'), 'BUILD-METADATA.json'), {
			platform: targetPlatform,
			arch,
			expectedSourceSha,
			expectedElectronKind,
		});
		if (targetPlatform === 'linux') {
			for (const file of LINUX_PORTABLE_FILES) {
				readFileOrThrow(path.join(appOutDir, file), `Linux portable file (${file})`);
			}
			// Without chrome-sandbox the Chromium sandbox cannot start
			// via the setuid helper path at all; its absence must fail
			// packaging, not surface as a cryptic launch error.
			readFileOrThrow(path.join(appOutDir, 'chrome-sandbox'), 'Linux sandbox helper (chrome-sandbox)');
			// The launcher must never make --no-sandbox the default:
			// it is a diagnostic the user may pass explicitly only.
			const launcher = fs.readFileSync(path.join(appOutDir, 'fluxer-launcher.sh'), 'utf8');
			if (/^\s*exec\b[^\n]*--no-sandbox/m.test(launcher)) {
				throw new Error('fluxer-launcher.sh must not pass --no-sandbox by default.');
			}
			// Disclosure proof, not just file presence: the startup doc
			// shipped in the ZIP must state the stock Electron build
			// and the glibc minimum, and the AppArmor template must
			// actually grant userns. Editing those away fails here.
			const startup = fs.readFileSync(path.join(appOutDir, 'LINUX-STARTUP.md'), 'utf8');
			if (!/stock/i.test(startup) || !/glibc 2\.39/i.test(startup)) {
				throw new Error('LINUX-STARTUP.md must disclose the stock Electron build and the glibc 2.39 minimum.');
			}
			const apparmor = fs.readFileSync(path.join(appOutDir, 'fluxer.apparmor.profile'), 'utf8');
			if (!/^\s*userns\s*,/m.test(apparmor)) {
				throw new Error('fluxer.apparmor.profile must grant the userns permission.');
			}
		}
	}
	return {...layout, enginePath};
}

/** Infer platform/arch from a portable package name like Fluxer-Portable-win-x64. */
function inferPlatformArchFromName(name) {
	const lower = String(name).toLowerCase();
	const platform = /win|windows/.test(lower)
		? 'win32'
		: /mac|darwin|osx/.test(lower)
			? 'darwin'
			: /linux/.test(lower)
				? 'linux'
				: null;
	const arch = /arm64|aarch64/.test(lower)
		? 'arm64'
		: /universal/.test(lower)
			? 'universal'
			: /x64|x86_64|amd64/.test(lower)
				? 'x64'
				: null;
	return {platform, arch};
}

// --- ZIP verification (central directory; no external unzip needed) ---

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();

function crc32(buffer) {
	let crc = -1;
	for (let index = 0; index < buffer.length; index += 1) {
		crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[index]) & 0xff];
	}
	return (crc ^ -1) >>> 0;
}

/** List ZIP entries: [{name, method, crc, compressedSize, size, localHeaderOffset}]. */
function listZipEntries(zipPath) {
	const buffer = readFileOrThrow(zipPath, 'portable ZIP');
	// End of central directory: scan the tail for the EOCD signature.
	let eocd = -1;
	for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 65536); offset -= 1) {
		if (buffer.readUInt32LE(offset) === 0x06054b50) {
			eocd = offset;
			break;
		}
	}
	if (eocd < 0) throw new Error(`portable ZIP has no end-of-central-directory record: ${zipPath}`);
	const count = buffer.readUInt16LE(eocd + 10);
	let offset = buffer.readUInt32LE(eocd + 16);
	// ZIP64 sentinels: this reader does not parse ZIP64, so name that
	// failure instead of misreading counts/sizes as a corrupt archive.
	if (count === 0xffff || offset === 0xffffffff) {
		throw new Error(`portable ZIP uses ZIP64, which package verification does not support yet: ${zipPath}`);
	}
	const entries = [];
	for (let index = 0; index < count; index += 1) {
		if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
			throw new Error(`portable ZIP central directory is corrupt at entry ${index}: ${zipPath}`);
		}
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		if (
			buffer.readUInt32LE(offset + 20) === 0xffffffff ||
			buffer.readUInt32LE(offset + 24) === 0xffffffff ||
			buffer.readUInt32LE(offset + 42) === 0xffffffff
		) {
			throw new Error(`portable ZIP uses ZIP64, which package verification does not support yet: ${zipPath}`);
		}
		entries.push({
			name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/g, '/'),
			method: buffer.readUInt16LE(offset + 10),
			crc: buffer.readUInt32LE(offset + 16),
			compressedSize: buffer.readUInt32LE(offset + 20),
			size: buffer.readUInt32LE(offset + 24),
			localHeaderOffset: buffer.readUInt32LE(offset + 42),
			externalAttrs: buffer.readUInt32LE(offset + 38),
		});
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

function readZipEntry(zipPath, entry, zipBuffer) {
	// Callers checking many entries pass the ZIP bytes once instead
	// of re-reading a several-hundred-MB archive per entry.
	const buffer = zipBuffer ?? fs.readFileSync(zipPath);
	const offset = entry.localHeaderOffset;
	if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
		throw new Error(`portable ZIP local header is corrupt for ${entry.name}: ${zipPath}`);
	}
	const nameLength = buffer.readUInt16LE(offset + 26);
	const extraLength = buffer.readUInt16LE(offset + 28);
	const dataStart = offset + 30 + nameLength + extraLength;
	const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
	if (entry.method === 0) return Buffer.from(compressed);
	if (entry.method === 8) return zlib.inflateRawSync(compressed);
	throw new Error(`portable ZIP entry ${entry.name} uses unsupported compression method ${entry.method}`);
}

/**
 * Verify the portable ZIP itself: executable, studio engine (arch
 * checked from the zipped bytes), app.asar (Discord runtime carrier),
 * .portable, data/ and PORTABLE.md under one consistent root (either
 * `<name>/...` or the archive root). When `stagedDir` is given, the
 * zipped executable/engine/asar/docs must be byte-identical (size +
 * CRC) to the staged files that already passed directory checks, so
 * the Discord runtime verified in the staged asar is the one shipped.
 */
function verifyPortableZip(zipPath, {name, platform, arch, stagedDir, expectedSourceSha, expectedElectronKind} = {}) {
	const targetPlatform = normalizePlatform(platform);
	const entries = listZipEntries(zipPath);
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	if (byName.size !== entries.length) {
		// Duplicate names make "the shipped file" ambiguous: extractors
		// disagree on which copy wins, so this is a packaging failure.
		const seen = new Set();
		const duplicates = entries.filter((entry) => (seen.has(entry.name) ? true : (seen.add(entry.name), false)));
		throw new Error(
			`portable ZIP contains duplicate entries: ${[...new Set(duplicates.map((entry) => entry.name))].join(', ')}`,
		);
	}
	for (const entry of entries) {
		// A symlink entry must stay inside the package: an absolute or
		// escaping target would point the extracted app at host files.
		if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
			const target = readZipEntry(zipPath, entry).toString('utf8');
			const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entry.name), target));
			if (path.posix.isAbsolute(target) || resolved.startsWith('../') || resolved === '..') {
				throw new Error(`portable ZIP symlink ${entry.name} escapes the package: ${target}`);
			}
		}
	}
	const layout = stagedDir
		? resolvePackagedLayout(stagedDir, {platform: targetPlatform})
		: resolvePackagedLayout('.', {platform: targetPlatform});
	const relative = (absolute) =>
		stagedDir ? path.relative(stagedDir, absolute).split(path.sep).join('/') : path.basename(absolute);
	const executableRel = relative(layout.executable);
	const resourcesRel = relative(layout.resourcesDir);
	const engineRel = `${resourcesRel}/studio-engine/${studioEngineBinaryName(targetPlatform)}`;
	const asarRel = `${resourcesRel}/app.asar`;
	const required = [executableRel, engineRel, asarRel, '.portable', 'PORTABLE.md', 'BUILD-METADATA.json'];
	if (targetPlatform === 'linux') required.push(...LINUX_PORTABLE_FILES, 'chrome-sandbox');
	// Root prefix: '<name>/' when the archive wraps the folder, else ''.
	const prefix = name != null && byName.has(`${name}/${executableRel}`) ? `${name}/` : '';
	const missing = required.filter((entryName) => !byName.has(`${prefix}${entryName}`));
	const hasData =
		byName.has(`${prefix}data/`) || [...byName.keys()].some((entryName) => entryName.startsWith(`${prefix}data/`));
	if (!hasData) missing.push('data/');
	if (missing.length > 0) {
		throw new Error(
			[
				`portable ZIP is missing required entr${missing.length === 1 ? 'y' : 'ies'}:`,
				...missing.map((entryName) => `  - ${prefix}${entryName}`),
				`ZIP: ${zipPath}`,
			].join('\n'),
		);
	}
	// The shipped engine/executable bytes must match the target arch,
	// not just exist under the right name.
	verifyBinaryBytes(readZipEntry(zipPath, byName.get(`${prefix}${engineRel}`)), {
		platform: targetPlatform,
		arch,
		label: `studio engine inside portable ZIP (${prefix}${engineRel})`,
	});
	verifyBinaryBytes(readZipEntry(zipPath, byName.get(`${prefix}${executableRel}`)), {
		platform: targetPlatform,
		arch,
		label: `executable inside portable ZIP (${prefix}${executableRel})`,
	});
	verifyBuildMetadataBytes(readZipEntry(zipPath, byName.get(`${prefix}BUILD-METADATA.json`)), {
		platform: targetPlatform,
		arch,
		expectedSourceSha,
		expectedElectronKind,
	});
	if (targetPlatform === 'linux') {
		// Everything the user/engine/sandbox must execute needs its
		// execute bit in the ZIP, not just the launcher: a non-exec
		// fluxer/studio-engine/chrome-sandbox is a dead package.
		// Only enforce when the ZIP carries Unix modes (zip -r does);
		// a zero mode means the archiver recorded none.
		for (const entryName of [executableRel, engineRel, 'chrome-sandbox', 'fluxer-launcher.sh']) {
			const mode = (byName.get(`${prefix}${entryName}`).externalAttrs >>> 16) & 0o7777;
			if (mode !== 0 && (mode & 0o111) === 0) {
				throw new Error(`portable ZIP entry ${prefix}${entryName} is not executable (mode ${mode.toString(8)}).`);
			}
		}
	}
	if (stagedDir) {
		const stagedEntries = [executableRel, engineRel, asarRel, '.portable', 'PORTABLE.md', 'BUILD-METADATA.json'];
		if (targetPlatform === 'linux') stagedEntries.push(...LINUX_PORTABLE_FILES, 'chrome-sandbox');
		for (const entryName of stagedEntries) {
			const staged = fs.readFileSync(path.join(stagedDir, ...entryName.split('/')));
			const zipped = byName.get(`${prefix}${entryName}`);
			if (zipped.size !== staged.length || zipped.crc !== crc32(staged)) {
				throw new Error(
					`portable ZIP entry ${prefix}${entryName} does not match the verified staged file ` +
						`(zip size ${zipped.size}/crc ${zipped.crc.toString(16)}, staged size ${staged.length}/crc ${crc32(staged).toString(16)}).`,
				);
			}
		}
	}
	return {entries, prefix};
}

/**
 * Validate BUILD-METADATA.json bytes shipped in a portable package.
 * The metadata records the exact source commit the package was built
 * from and whether the bundled Electron is the stock build (without
 * the VA-API patch) or the patched build, so that disclosure travels
 * with the artifact instead of living only in CI logs. When
 * `expectedSourceSha` / `expectedElectronKind` are given, a mismatch
 * is a packaging failure.
 */
function verifyBuildMetadataBytes(buffer, {platform, arch, expectedSourceSha, expectedElectronKind} = {}) {
	let metadata;
	try {
		metadata = JSON.parse(buffer.toString('utf8'));
	} catch {
		throw new Error('BUILD-METADATA.json is not valid JSON.');
	}
	if (metadata?.schemaVersion !== 1) throw new Error('BUILD-METADATA.json schemaVersion must be 1.');
	if (platform != null && metadata.platform !== normalizePlatform(platform)) {
		throw new Error(`BUILD-METADATA.json platform is ${metadata.platform}, expected ${normalizePlatform(platform)}.`);
	}
	if (arch != null && metadata.arch !== arch) {
		throw new Error(`BUILD-METADATA.json arch is ${metadata.arch}, expected ${arch}.`);
	}
	if (metadata.sourceSha != null && !/^[0-9a-f]{40}$/.test(metadata.sourceSha)) {
		throw new Error(`BUILD-METADATA.json sourceSha is not a full commit SHA: ${metadata.sourceSha}`);
	}
	if (expectedSourceSha != null && metadata.sourceSha !== expectedSourceSha) {
		throw new Error(
			`BUILD-METADATA.json sourceSha ${metadata.sourceSha ?? '(none)'} does not match the expected commit ${expectedSourceSha}.`,
		);
	}
	const electronKind = metadata.electron?.kind;
	if (!['stock', 'patched', 'unknown'].includes(electronKind)) {
		throw new Error(`BUILD-METADATA.json electron.kind must be stock, patched or unknown, got ${electronKind}.`);
	}
	if (typeof metadata.electron?.disclosure !== 'string' || metadata.electron.disclosure.trim() === '') {
		throw new Error('BUILD-METADATA.json electron.disclosure must state which Electron build is bundled.');
	}
	if (electronKind === 'stock' && !/stock/i.test(metadata.electron.disclosure)) {
		throw new Error('BUILD-METADATA.json must disclose that the bundled Electron is the stock build.');
	}
	if (expectedElectronKind != null && electronKind !== expectedElectronKind) {
		throw new Error(`BUILD-METADATA.json electron.kind is ${electronKind}, expected ${expectedElectronKind}.`);
	}
	if (normalizePlatform(platform) === 'linux') {
		if (metadata.glibcCeiling !== LINUX_PORTABLE_GLIBC_CEILING.name) {
			throw new Error(
				`BUILD-METADATA.json glibcCeiling is ${metadata.glibcCeiling ?? '(none)'}, ` +
					`expected ${LINUX_PORTABLE_GLIBC_CEILING.name}.`,
			);
		}
		if (typeof metadata.minimumEnvironment !== 'string' || metadata.minimumEnvironment.trim() === '') {
			throw new Error('BUILD-METADATA.json minimumEnvironment must state the Linux minimum environment.');
		}
	}
	return metadata;
}

function parseGlibcVersionName(name) {
	const match = /^GLIBC_(\d+)\.(\d+)(?:\.(\d+))?$/.exec(name);
	if (!match) return null;
	return {
		major: Number.parseInt(match[1], 10),
		minor: Number.parseInt(match[2], 10),
		patch: Number.parseInt(match[3] ?? '0', 10),
		name,
	};
}

function compareGlibcVersions(left, right) {
	for (const key of ['major', 'minor', 'patch']) {
		if (left[key] !== right[key]) return left[key] - right[key];
	}
	return 0;
}

/**
 * GLIBC_* version requirements of one ELF buffer, read from its
 * .gnu.version_r (SHT_GNU_verneed) section — the same data
 * `readelf --version-info` prints, without depending on binutils.
 * Returns [] for non-ELF buffers and ELFs with no glibc version
 * needs (static/musl). If the section headers are absent entirely
 * (sstrip-style), falls back to scanning for NUL-terminated
 * GLIBC_x.y strings so such a file is not silently passed.
 */
function elfGlibcRequirements(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 64) return [];
	if (buffer[0] !== 0x7f || buffer.toString('ascii', 1, 4) !== 'ELF') return [];
	const is64 = buffer[4] === 2;
	const littleEndian = buffer[5] !== 2;
	const u16 = (offset) => (littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset));
	const u32 = (offset) => (littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset));
	const u64 = (offset) => Number(littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset));
	const versions = new Map();
	const addName = (name) => {
		const version = parseGlibcVersionName(name);
		if (version != null) versions.set(version.name, version);
	};
	const sectionHeaderOffset = is64 ? u64(0x28) : u32(0x20);
	const sectionHeaderSize = u16(is64 ? 0x3a : 0x2e);
	let sectionCount = u16(is64 ? 0x3c : 0x30);
	const readSection = (index) => {
		const offset = sectionHeaderOffset + index * sectionHeaderSize;
		if (offset + sectionHeaderSize > buffer.length) return null;
		return is64
			? {type: u32(offset + 4), offset: u64(offset + 0x18), size: u64(offset + 0x20), link: u32(offset + 0x28)}
			: {type: u32(offset + 4), offset: u32(offset + 0x10), size: u32(offset + 0x14), link: u32(offset + 0x18)};
	};
	if (sectionHeaderOffset > 0 && sectionHeaderSize > 0) {
		if (sectionCount === 0) sectionCount = readSection(0)?.size ?? 0; // extended numbering
		for (let index = 0; index < sectionCount; index += 1) {
			const section = readSection(index);
			if (section == null || section.type !== 0x6ffffffe) continue; // SHT_GNU_verneed
			const strtab = readSection(section.link);
			if (strtab == null) continue;
			const readString = (nameOffset) => {
				const start = strtab.offset + nameOffset;
				const end = buffer.indexOf(0, start);
				return end < 0 || start >= buffer.length ? '' : buffer.toString('utf8', start, end);
			};
			let verneed = section.offset;
			const verneedEnd = section.offset + section.size;
			while (verneed > 0 && verneed + 16 <= verneedEnd && verneed + 16 <= buffer.length) {
				let vernaux = verneed + u32(verneed + 8);
				while (vernaux > 0 && vernaux + 16 <= buffer.length) {
					addName(readString(u32(vernaux + 8)));
					const next = u32(vernaux + 12);
					if (next === 0) break;
					vernaux += next;
				}
				const next = u32(verneed + 12);
				if (next === 0) break;
				verneed += next;
			}
			return [...versions.values()].sort(compareGlibcVersions);
		}
	}
	// No verneed section: either no glibc needs at all, or section
	// headers were stripped. Only trust the string scan in the
	// latter case (no section header table), where it is the only
	// evidence available.
	if (sectionHeaderOffset === 0) {
		for (const match of buffer.toString('latin1').matchAll(/GLIBC_\d+\.\d+(?:\.\d+)?(?=\0)/g)) {
			addName(match[0]);
		}
	}
	return [...versions.values()].sort(compareGlibcVersions);
}

/**
 * ZIP entries that can be ELF files in the Linux portable package.
 * Extensionless names are included so helpers like
 * chrome_crashpad_handler are checked too, not only the three named
 * binaries; non-ELF candidates (LICENSE, symlink targets) are
 * skipped by the ELF magic check in verifyPortableZipGlibc.
 */
function isPortableElfEntryName(entryName) {
	const base = entryName.split('/').at(-1);
	return !base.includes('.') || /\.so(\.\d+)*$/.test(base) || base.endsWith('.node');
}

/**
 * Check every ELF shipped in the portable ZIP against a glibc
 * ceiling (default: Ubuntu 24.04 / GLIBC_2.39). Throws listing each
 * offending file and its maximum requirement; also throws when the
 * ZIP contains no ELF at all, so a wrong/empty archive cannot pass.
 * Returns [{name, maximum}] for the checked files.
 */
function verifyPortableZipGlibc(zipPath, {ceiling = LINUX_PORTABLE_GLIBC_CEILING} = {}) {
	const entries = listZipEntries(zipPath).filter(
		(entry) => !entry.name.endsWith('/') && isPortableElfEntryName(entry.name),
	);
	const checked = [];
	const violations = [];
	const zipBuffer = fs.readFileSync(zipPath);
	for (const entry of entries) {
		const buffer = readZipEntry(zipPath, entry, zipBuffer);
		if (buffer.length < 4 || buffer[0] !== 0x7f || buffer.toString('ascii', 1, 4) !== 'ELF') continue;
		const requirements = elfGlibcRequirements(buffer);
		const maximum = requirements.at(-1) ?? null;
		checked.push({name: entry.name, maximum});
		if (maximum != null && compareGlibcVersions(maximum, ceiling) > 0) {
			violations.push(`${entry.name} requires ${maximum.name}`);
		}
	}
	if (checked.length === 0) {
		throw new Error(`portable ZIP contains no ELF files to check against ${ceiling.name}: ${zipPath}`);
	}
	if (violations.length > 0) {
		throw new Error(
			[
				`Linux portable ZIP exceeds the ${ceiling.name} ceiling (Ubuntu 24.04 equivalent):`,
				...violations.map((line) => `  - ${line}`),
				'Build on Ubuntu 24.04 or older, or raise the documented minimum environment first.',
			].join('\n'),
		);
	}
	return checked;
}

module.exports = {
	DISCORD_RUNTIME_PACKAGES,
	LINUX_PORTABLE_FILES,
	LINUX_PORTABLE_GLIBC_CEILING,
	compareGlibcVersions,
	elfGlibcRequirements,
	isPortableElfEntryName,
	parseGlibcVersionName,
	verifyBuildMetadataBytes,
	verifyPortableZipGlibc,
	crc32,
	detectBinary,
	inferPlatformArchFromName,
	listZipEntries,
	missingDiscordRuntimePackages,
	normalizePlatform,
	readAsarFileListSync,
	readZipEntry,
	resolvePackagedLayout,
	studioEngineBinaryName,
	verifyBinaryBytes,
	verifyDiscordRuntime,
	verifyPackagedAppDir,
	verifyPortableZip,
	verifyStudioEngineBinary,
};
