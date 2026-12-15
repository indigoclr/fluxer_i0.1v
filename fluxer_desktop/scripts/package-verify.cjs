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
			? (entries.find((name) => name.endsWith('.app')) ??
				(productFilename ? `${productFilename}.app` : null))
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
function verifyPackagedAppDir(appOutDir, {platform, arch, portable = false, productFilename, requireEngine = true} = {}) {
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
	const enginePath = path.join(
		layout.resourcesDir,
		'studio-engine',
		studioEngineBinaryName(targetPlatform),
	);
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
	const entries = [];
	for (let index = 0; index < count; index += 1) {
		if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
			throw new Error(`portable ZIP central directory is corrupt at entry ${index}: ${zipPath}`);
		}
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		entries.push({
			name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/g, '/'),
			method: buffer.readUInt16LE(offset + 10),
			crc: buffer.readUInt32LE(offset + 16),
			compressedSize: buffer.readUInt32LE(offset + 20),
			size: buffer.readUInt32LE(offset + 24),
			localHeaderOffset: buffer.readUInt32LE(offset + 42),
		});
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

function readZipEntry(zipPath, entry) {
	const buffer = fs.readFileSync(zipPath);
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
function verifyPortableZip(zipPath, {name, platform, arch, stagedDir} = {}) {
	const targetPlatform = normalizePlatform(platform);
	const entries = listZipEntries(zipPath);
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	const layout = stagedDir
		? resolvePackagedLayout(stagedDir, {platform: targetPlatform})
		: resolvePackagedLayout('.', {platform: targetPlatform});
	const relative = (absolute) =>
		stagedDir ? path.relative(stagedDir, absolute).split(path.sep).join('/') : path.basename(absolute);
	const executableRel = relative(layout.executable);
	const resourcesRel = relative(layout.resourcesDir);
	const engineRel = `${resourcesRel}/studio-engine/${studioEngineBinaryName(targetPlatform)}`;
	const asarRel = `${resourcesRel}/app.asar`;
	const required = [executableRel, engineRel, asarRel, '.portable', 'PORTABLE.md'];
	// Root prefix: '<name>/' when the archive wraps the folder, else ''.
	const prefix = name != null && byName.has(`${name}/${executableRel}`) ? `${name}/` : '';
	const missing = required.filter((entryName) => !byName.has(`${prefix}${entryName}`));
	const hasData =
		byName.has(`${prefix}data/`) ||
		[...byName.keys()].some((entryName) => entryName.startsWith(`${prefix}data/`));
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
	if (stagedDir) {
		for (const entryName of [executableRel, engineRel, asarRel, '.portable', 'PORTABLE.md']) {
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

module.exports = {
	DISCORD_RUNTIME_PACKAGES,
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
