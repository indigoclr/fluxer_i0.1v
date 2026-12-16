// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Release-package verification shared by electron-builder
 * (beforePack/afterPack) and scripts/package-portable.mjs.
 *
 * A packaged build must never ship without the studio engine, with an
 * engine built for the wrong platform/architecture, or without the
 * Discord bot runtime: each of those used to degrade to a runtime
 * "not found / not included" message in a build that looked green.
 * The portable ZIP is reconciled entry-by-entry against the verified
 * staged folder, its data/ must ship empty, and every native binary
 * in the package must match the target platform/arch. The renderer
 * inside the package (app.asar + app.asar.unpacked/dist/renderer)
 * is re-proven here against the BUILD_VERSION anchor, so a direct
 * electron-builder run or packaging an existing unpacked folder
 * cannot ship a stale/web renderer that only the build stage
 * checked.
 * Everything here throws on the first problem so packaging fails.
 */

const {createHash} = require('node:crypto');
const {builtinModules} = require('node:module');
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

/**
 * File names that must contain a native binary for the target:
 * executables, shared libraries and Node addons. Extensionless
 * helpers (fluxer, chrome-sandbox, chrome_crashpad_handler, macOS
 * framework/helper binaries) are sniffed by magic instead, see
 * isExtensionlessName.
 */
function isNativeEntryName(entryName) {
	const base = entryName.split('/').at(-1);
	return /\.(exe|dll|ocx|sys|node|dylib)$/i.test(base) || /\.so(\.\d+)*$/i.test(base);
}

function isExtensionlessName(entryName) {
	const base = entryName.split('/').at(-1);
	return base.length > 0 && !base.includes('.');
}

/**
 * Strict arch gate for every native binary in the package, not only
 * the main executable and studio engine: a wrong-arch .dll/.node/.so
 * (e.g. an arm64 DAVE binding in an x64 package) must fail packaging
 * explicitly instead of failing to load on the user's machine.
 * Single-arch packages must contain exactly that arch. A universal
 * (macOS) package legitimately holds single-arch slices and
 * per-arch bindings side by side, so there every slice must be one
 * of x64/arm64; the main executable/engine keep the stricter
 * both-arches rule in verifyBinaryBytes.
 */
function verifyNativeBinaryBytes(buffer, {platform, arch, label}) {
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
	const matches =
		arch === 'universal'
			? detected.archs.length > 0 && detected.archs.every((entry) => entry === 'x64' || entry === 'arm64')
			: detected.archs.length === 1 && detected.archs[0] === arch;
	if (!matches) {
		throw new Error(
			`${label} is built for ${detected.archs.join(', ') || 'an unknown architecture'}, ` +
				`but this package targets ${targetPlatform}/${arch}. ` +
				'Rebuild it for the target architecture before packaging.',
		);
	}
	return detected;
}

/**
 * Check one candidate file's header bytes: native-named files must
 * be recognized target binaries; extensionless files are checked
 * only when their magic says they are binaries (LICENSE and other
 * text helpers pass). Returns true when a binary was verified.
 */
function verifyNativeCandidateBytes(buffer, {platform, arch, label, entryName}) {
	if (isNativeEntryName(entryName)) {
		verifyNativeBinaryBytes(buffer, {platform, arch, label});
		return true;
	}
	if (isExtensionlessName(entryName) && detectBinary(buffer) != null) {
		verifyNativeBinaryBytes(buffer, {platform, arch, label});
		return true;
	}
	return false;
}

/** First bytes of a file, enough for PE/ELF/Mach-O identification. */
function readFileHeaderSync(filePath, maxBytes = 1024 * 1024) {
	const handle = fs.openSync(filePath, 'r');
	try {
		const size = Math.min(fs.fstatSync(handle).size, maxBytes);
		const buffer = Buffer.alloc(size);
		fs.readSync(handle, buffer, 0, size, 0);
		return buffer;
	} finally {
		fs.closeSync(handle);
	}
}

/**
 * Walk a packaged/staged directory once, collecting every file,
 * symlink and directory by package-relative POSIX path. Symlinks
 * are recorded, never followed, so a link and its target stay
 * distinct entries exactly as they must appear in the ZIP.
 */
function walkPackageDir(rootDir) {
	const files = new Map();
	const symlinks = new Map();
	const dirs = new Set();
	const walk = (dir, prefix) => {
		for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				symlinks.set(rel, {target: fs.readlinkSync(full), fullPath: full});
			} else if (entry.isDirectory()) {
				dirs.add(rel);
				walk(full, rel);
			} else if (entry.isFile()) {
				files.set(rel, {fullPath: full, size: fs.statSync(full).size});
			} else {
				throw new Error(`packaged app contains an unsupported filesystem entry: ${full}`);
			}
		}
	};
	walk(rootDir, '');
	return {files, symlinks, dirs};
}

/**
 * The portable data/ directory ships empty (only the empty .keep
 * placeholder): anything else is a previous user's profile/settings
 * leaking into the distribution ZIP. `relNames` are package-relative
 * POSIX paths of files/symlinks; returns the contaminating names.
 */
function dataContamination(relNames) {
	return relNames.filter((rel) => rel.startsWith('data/') && rel !== 'data/.keep');
}

function assertNoDataContamination(relNames, where) {
	const contaminated = dataContamination(relNames);
	if (contaminated.length > 0) {
		throw new Error(
			[
				`${where} contains file(s) under data/ other than the empty data/.keep placeholder; ` +
					'a portable package must ship with an empty data/ (user profile data must never be distributed):',
				...contaminated.slice(0, 20).map((entry) => `  - ${entry}`),
				...(contaminated.length > 20 ? [`  - ... and ${contaminated.length - 20} more`] : []),
			].join('\n'),
		);
	}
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

/**
 * Synchronous asar listing (same format electron-builder writes):
 * Map of path -> {size, offset, unpacked}. The header is two
 * Chromium pickles: a size pickle holding the header pickle's
 * length, then the header pickle holding the JSON string padded
 * to a 4-byte boundary. File data starts after both pickles
 * (16 + align4(headerLength) + offset); unpacked entries live in
 * the sibling app.asar.unpacked/ directory instead. Every pickle
 * field must agree, or this listing and Electron's reader would
 * start the file data at different bytes and prove one shell
 * while the app loads another.
 */
function readAsarEntriesSync(asarPath) {
	return parseAsarEntries(readFileOrThrow(asarPath, 'packaged app.asar'), asarPath);
}

function parseAsarEntries(buffer, asarPath) {
	if (buffer.length < 16) throw new Error(`packaged app.asar is truncated: ${asarPath}`);
	const headerLength = buffer.readUInt32LE(12);
	const paddedHeaderLength = Math.ceil(headerLength / 4) * 4;
	if (
		buffer.readUInt32LE(0) !== 4 ||
		buffer.readUInt32LE(4) !== 8 + paddedHeaderLength ||
		buffer.readUInt32LE(8) !== 4 + paddedHeaderLength
	) {
		throw new Error(
			`packaged app.asar pickle header fields disagree (size pickle ${buffer.readUInt32LE(0)}/${buffer.readUInt32LE(4)}, ` +
				`header pickle ${buffer.readUInt32LE(8)}/${headerLength}): ${asarPath}`,
		);
	}
	if (16 + paddedHeaderLength > buffer.length) throw new Error(`packaged app.asar header is truncated: ${asarPath}`);
	let header;
	try {
		header = JSON.parse(buffer.toString('utf8', 16, 16 + headerLength));
	} catch {
		throw new Error(`packaged app.asar header is not valid JSON: ${asarPath}`);
	}
	if (header == null || typeof header !== 'object' || Array.isArray(header) || header.files == null || typeof header.files !== 'object') {
		throw new Error(`packaged app.asar header does not carry a files tree: ${asarPath}`);
	}
	const entries = new Map();
	const walk = (node, prefix) => {
		for (const [name, child] of Object.entries(node.files)) {
			// A header key is one path segment. A key carrying its
			// own separators ("dist/renderer/index.html" as a single
			// key, or a backslash path) would let this listing and
			// Electron's segment-by-segment lookup disagree about
			// which bytes are the renderer: proof reads one entry,
			// the app loads another.
			if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
				throw new Error(`packaged app.asar entry name is not a single path segment: ${JSON.stringify(name)} in ${asarPath}`);
			}
			const childPath = prefix ? `${prefix}/${name}` : name;
			if (child == null || typeof child !== 'object' || Array.isArray(child)) {
				throw new Error(`packaged app.asar entry ${childPath} is not an object: ${asarPath}`);
			}
			if (child.files != null) {
				if (typeof child.files !== 'object' || Array.isArray(child.files)) {
					throw new Error(`packaged app.asar directory ${childPath} does not carry a files tree: ${asarPath}`);
				}
				if (child.size != null || child.offset != null || child.unpacked != null || child.link != null) {
					throw new Error(`packaged app.asar entry ${childPath} is both a directory and a file: ${asarPath}`);
				}
				walk(child, childPath);
			} else {
				if (entries.has(childPath)) {
					throw new Error(`packaged app.asar lists ${childPath} twice: ${asarPath}`);
				}
				// Leaf fields must carry the types Electron's reader
				// expects: a string size or a truthy non-boolean
				// unpacked flag is a listing the proof and the app
				// would read as different trees.
				const offset = typeof child.offset === 'string' ? Number(child.offset) : child.offset;
				if (
					(child.link == null && (!Number.isSafeInteger(child.size) || child.size < 0)) ||
					(child.size != null && (!Number.isSafeInteger(child.size) || child.size < 0)) ||
					(child.offset != null && (!Number.isSafeInteger(offset) || offset < 0 || String(offset) !== String(child.offset))) ||
					(child.unpacked != null && typeof child.unpacked !== 'boolean') ||
					(child.link != null && typeof child.link !== 'string') ||
					(child.executable != null && typeof child.executable !== 'boolean')
				) {
					throw new Error(`packaged app.asar entry ${childPath} carries malformed size/offset/unpacked/link fields: ${asarPath}`);
				}
				entries.set(childPath, {
					size: child.size ?? 0,
					offset: offset ?? 0,
					unpacked: child.unpacked === true,
					link: typeof child.link === 'string' ? child.link : null,
					integrity: child.integrity ?? null,
				});
			}
		}
	};
	walk(header, '');
	const dataStart = 16 + paddedHeaderLength;
	for (const [entryName, entry] of entries) {
		// A packed entry pointing past the archive is a listing
		// Electron cannot load; proving only the entries this
		// proof reads would ship the rest broken or aliased.
		if (entry.link == null && !entry.unpacked && entry.offset + entry.size > buffer.length - dataStart) {
			throw new Error(
				`packaged app.asar entry ${entryName} points outside the archive (offset ${entry.offset}, size ${entry.size}): ${asarPath}`,
			);
		}
	}
	// Case-variant dist/ entries collide where the shell tree is
	// unpacked or served on Windows/macOS; node_modules packed
	// case variants stay case-sensitive inside the asar.
	const distCaseDuplicate = rendererCaseDuplicate(
		[...entries.keys()].filter((entryName) => entryName === 'package.json' || entryName.startsWith('dist/')),
	);
	if (distCaseDuplicate != null) {
		throw new Error(
			`packaged app.asar entries ${distCaseDuplicate[0]} and ${distCaseDuplicate[1]} differ only by case: ${asarPath}`,
		);
	}
	return {entries, buffer, dataStart};
}

function readAsarFileListSync(asarPath) {
	return new Set(readAsarEntriesSync(asarPath).entries.keys());
}

/**
 * Arch-check every native binary carried inside app.asar. Unpacked
 * natives are checked as real files by the directory/ZIP walk, but
 * their unpacked file must exist: an asar entry pointing at a
 * missing app.asar.unpacked file fails to load at runtime.
 */
function verifyAsarNativeBinaries(resourcesDir, {platform, arch}) {
	const asarPath = path.join(resourcesDir, 'app.asar');
	const {entries, buffer, dataStart} = readAsarEntriesSync(asarPath);
	let checked = 0;
	for (const [entryName, entry] of entries) {
		if (!isNativeEntryName(entryName) && !isExtensionlessName(entryName)) continue;
		if (entry.unpacked) {
			if (isNativeEntryName(entryName)) {
				const unpackedPath = path.join(resourcesDir, 'app.asar.unpacked', ...entryName.split('/'));
				if (!fs.existsSync(unpackedPath)) {
					throw new Error(
						`native binary ${entryName} is marked unpacked in app.asar but is missing: ${unpackedPath}`,
					);
				}
			}
			continue;
		}
		const start = dataStart + entry.offset;
		const header = buffer.subarray(start, Math.min(buffer.length, start + Math.min(entry.size, 1024 * 1024)));
		if (
			verifyNativeCandidateBytes(header, {
				platform,
				arch,
				entryName,
				label: `native binary inside app.asar (${entryName})`,
			})
		) {
			checked += 1;
		}
	}
	return checked;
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

// --- Packaged renderer proof (BUILD_VERSION anchor) ---

const RENDERER_ASAR_PREFIX = 'dist/renderer/';
const DESKTOP_RENDERER_META_NAME = 'fluxer-boot-state-format';
const WEB_RENDERER_META_NAME = 'fluxer-build';
const FORBIDDEN_RENDERER_ENTRIES = Object.freeze(['sw.js', 'sw.js.map']);

// --- Renderer proof hardening helpers (kept in sync across
// fluxer_desktop/scripts/build.mjs,
// fluxer_app/scripts/build-desktop.mjs and
// fluxer_desktop/scripts/package-verify.cjs) ---
// index.html is scanned the way a browser tokenizes it, not with
// tag regexes: comments (including abrupt <!--> and unterminated
// comments), bogus comments (<?...>, <![CDATA[...]]> in HTML
// content), raw-text/RCDATA elements (script/style/textarea/
// title/xmp), inert containers (template/noscript/svg/math/
// iframe fallback/noembed/noframes) and quoted attribute values
// must not manufacture proof (a desktop meta inside any of those
// never reaches the DOM the app boots from) or hide a leak (a
// web meta, external script or meta refresh inside a comment
// the browser already closed). Attribute values are entity
// decoded, because the browser decodes them before resolving
// the reference: name="fluxer&#45;build" is the web meta and
// href="https&#58;//evil.example/x.css" is an external load.
// Container contents are tagged, not skipped whole: only an
// HTML <template>'s content is fully inert (a <template> in
// foreign content is a live element), while <svg>/<math>/
// <noscript> contents still load and execute (an SVG script
// href, an animate onbegin handler, a noscript image), so they
// are proof-inert (no desktop meta or entry script counts from
// inside them) but every load reference and handler inside them
// is still checked. A self-closing <svg/>/<math/> really closes
// in foreign content, so what follows it is ordinary markup
// again; <template/>/<noscript/> self-closing flags are ignored
// by the HTML parser and their contents stay inert. Foreign
// content breakout tags, CDATA sections, script-data
// double-escaped states, HTML-only whitespace and
// length-preserving ASCII lowercasing are honoured for the
// same reason: each is a place where a simpler scan and the
// browser disagree about which elements exist.
function decodeHtmlEntities(value) {
	const named = {
		amp: '&',
		lt: '<',
		gt: '>',
		quot: '"',
		apos: "'",
		colon: ':',
		sol: '/',
		bsol: '\\',
		tab: '\t',
		newline: '\n',
		period: '.',
		comma: ',',
		semi: ';',
		quest: '?',
		num: '#',
		percnt: '%',
		equals: '=',
		plus: '+',
		hyphen: '-',
		dash: '-',
		lowbar: '_',
		tilde: '~',
		grave: '`',
		lpar: '(',
		rpar: ')',
		lsqb: '[',
		rsqb: ']',
		lcub: '{',
		rcub: '}',
		verbar: '|',
		vert: '|',
		hat: '^',
		ast: '*',
		dollar: '$',
		commat: '@',
		excl: '!',
	};
	return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);?/gu, (match, body) => {
		if (body.startsWith('#')) {
			const codePoint = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '\ufffd';
			return String.fromCodePoint(codePoint);
		}
		const decoded = named[body.toLowerCase()];
		// Only the references above are decoded; an unknown named
		// reference stays literal, exactly as the browser leaves it,
		// so it fails the local-reference check instead of passing.
		return decoded ?? match;
	});
}

const HTML_RAW_TEXT_TAGS = new Set([
	'script',
	'style',
	'textarea',
	'title',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	// With scripting enabled (the shell always runs scripts) a
	// noscript in HTML content is a raw-text element: the first
	// </noscript> ends it even inside a quoted attribute or a
	// nested style element, so markup the tag scan would read
	// as inert noscript children can be live elements after
	// that raw close. rendererHtmlProblems therefore only
	// accepts text-only noscript content in HTML content; a
	// noscript in foreign content stays a live element whose
	// children are scanned normally.
	'noscript',
]);
// Start tags that break out of foreign content (SVG/MathML) in
// the HTML parser: the foreign elements are popped and the tag
// is processed as HTML. A <p> or <meta> inside <svg> therefore
// ends the svg, and what follows it is ordinary markup again
// (an entry script after <svg><p> really executes; a web meta
// after it really is the web meta). <font> breaks out only with
// a color/face/size attribute.
const HTML_FOREIGN_BREAKOUT_TAGS = new Set([
	'b',
	'big',
	'blockquote',
	'body',
	'br',
	'center',
	'code',
	'dd',
	'div',
	'dl',
	'dt',
	'em',
	'embed',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'head',
	'hr',
	'i',
	'img',
	'li',
	'listing',
	'menu',
	'meta',
	'nobr',
	'ol',
	'p',
	'pre',
	'ruby',
	's',
	'small',
	'span',
	'strong',
	'strike',
	'sub',
	'sup',
	'table',
	'tt',
	'u',
	'ul',
	'var',
]);
// HTML whitespace is exactly TAB/LF/FF/CR/SPACE. JavaScript \s
// also matches NBSP, VT and Unicode spaces, which the HTML
// tokenizer treats as tag/attribute-name characters:
// <script\u00a0src=...> is an unknown element that never loads,
// so counting it as the entry script manufactures proof.
const HTML_WHITESPACE = /[\t\n\f\r ]/u;

function asciiLower(value) {
	// Length-preserving ASCII lowercasing. String.toLowerCase()
	// can change length (U+0130 lowercases to two code units),
	// which would shift every later index and misread tag and
	// attribute names after such a character in the document.
	return value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
}

/**
 * Parse the attribute list of a tag starting after its name.
 * Returns {attrs, cursor, closed, selfClosing} with cursor just
 * past the closing >. Duplicate attributes keep the first value
 * and values are entity-decoded, as the browser does. Used for
 * end tags too (attributes discarded): a quoted > inside an
 * end-tag attribute value does not end the tag, so markup
 * inside that value must not be scanned as elements.
 */
function parseHtmlTagAttributes(html, lower, start) {
	const attrs = new Map();
	let cursor = start;
	while (cursor < html.length) {
		while (cursor < html.length && (HTML_WHITESPACE.test(html[cursor]) || html[cursor] === '/')) {
			if (html[cursor] === '/' && html[cursor + 1] === '>') break;
			cursor += 1;
		}
		if (html[cursor] === '>') return {attrs, cursor: cursor + 1, closed: true, selfClosing: false};
		if (html[cursor] === '/' && html[cursor + 1] === '>') {
			return {attrs, cursor: cursor + 2, closed: true, selfClosing: true};
		}
		if (cursor >= html.length) break;
		const nameStart = cursor;
		while (
			cursor < html.length &&
			!HTML_WHITESPACE.test(html[cursor]) &&
			html[cursor] !== '/' &&
			html[cursor] !== '>' &&
			html[cursor] !== '='
		) {
			cursor += 1;
		}
		const attrName = lower.slice(nameStart, cursor);
		while (cursor < html.length && HTML_WHITESPACE.test(html[cursor])) cursor += 1;
		let attrValue = '';
		if (html[cursor] === '=') {
			cursor += 1;
			while (cursor < html.length && HTML_WHITESPACE.test(html[cursor])) cursor += 1;
			const quote = html[cursor];
			if (quote === '"' || quote === "'") {
				const valueEnd = html.indexOf(quote, cursor + 1);
				if (valueEnd < 0) {
					attrValue = html.slice(cursor + 1);
					cursor = html.length;
				} else {
					attrValue = html.slice(cursor + 1, valueEnd);
					cursor = valueEnd + 1;
				}
			} else {
				const valueStart = cursor;
				while (cursor < html.length && !HTML_WHITESPACE.test(html[cursor]) && html[cursor] !== '>') cursor += 1;
				attrValue = html.slice(valueStart, cursor);
			}
		}
		if (attrName !== '' && !attrs.has(attrName)) attrs.set(attrName, decodeHtmlEntities(attrValue));
	}
	return {attrs, cursor, closed: false, selfClosing: false};
}

/**
 * Find the </script> that actually ends a script element,
 * honouring the script-data escaped / double-escaped states:
 * inside <!-- ... --> a nested <script> enters the
 * double-escaped state, where the next </script> only leaves
 * that state instead of closing the element. Without this, a
 * boot-state meta and entry script written inside a
 * double-escaped inline script (where the browser sees only
 * script text) would manufacture desktop proof for a document
 * that never loads the entry. Returns the match index or -1.
 */
function scriptDataCloseIndex(lower, start) {
	const tokenPattern = /<!--|<script(?=[\t\n\f\r />])|<\/script(?=[\t\n\f\r />])|-->/gu;
	tokenPattern.lastIndex = start;
	let escaped = false;
	let doubleEscaped = false;
	for (let match = tokenPattern.exec(lower); match != null; match = tokenPattern.exec(lower)) {
		const token = match[0];
		if (token === '<!--') {
			if (!escaped) escaped = true;
		} else if (token === '-->') {
			escaped = false;
			doubleEscaped = false;
		} else if (token.startsWith('</')) {
			if (doubleEscaped) doubleEscaped = false;
			else return match.index;
		} else if (escaped && !doubleEscaped) {
			doubleEscaped = true;
		}
	}
	return -1;
}

/**
 * Tokenize index.html into the tags a browser would create, in
 * document order: [{name, attrs (Map, first duplicate wins,
 * entity-decoded values), content (raw text for script/style,
 * otherwise null), proofInert, fullyInert}]. proofInert marks
 * tags inside <template>/<noscript>/<svg>/<math>: they cannot
 * carry desktop proof (boot-state meta, entry script).
 * fullyInert marks tags inside an HTML <template>: they
 * neither load nor execute until cloned, so they are not leaks
 * either. A <template> in foreign content is not an HTML
 * template element at all — its children are live SVG/MathML
 * and load/execute — except at HTML integration points (SVG
 * foreignObject/desc/title, MathML annotation-xml with an HTML
 * encoding, MathML text integration points), where HTML
 * parsing resumes and a template is inert again. Raw-text
 * elements only switch the tokenizer in HTML content: a <title>
 * or <textarea> inside <svg> does not hide the markup after
 * it, and CDATA sections in foreign content are text. An SVG
 * <script>/<style> is a foreign element, not raw text: its
 * children are parsed as markup (an <img> inside it breaks out
 * of the svg and loads) and its text is entity-decoded before
 * it executes/applies, so both the inner tags and the decoded
 * text are proof-checked; a self-closing <style/>/<script/>
 * in foreign content really closes and hides nothing after it.
 */
function scanHtmlTags(html, initialContainers = []) {
	const tags = [];
	// Relevant open elements: {name, kind} with kind 'foreign'
	// (svg/math), 'integration' (HTML integration point),
	// 'mathText', 'template' or 'noscript'.
	// Foreign script/style children are rescanned with the svg
	// container still open: a <template> there is a live foreign
	// element, not the inert HTML template a fresh scan would
	// assume, while a foreignObject inside it re-enters HTML
	// integration content where a template is inert again.
	const containers = initialContainers.map((container) => ({...container}));
	const context = () => {
		for (let depth = containers.length - 1; depth >= 0; depth -= 1) {
			const container = containers[depth];
			if (container.kind === 'template' || container.kind === 'integration' || container.kind === 'mathText') {
				return 'html';
			}
			if (container.kind === 'foreign') return container.name === 'svg' ? 'foreign-svg' : 'foreign-math';
		}
		return 'html';
	};
	let index = 0;
	const lower = asciiLower(html);
	while (index < html.length) {
		const open = html.indexOf('<', index);
		if (open < 0) break;
		if (html.startsWith('<!--', open)) {
			// Abrupt comment closings are complete comments in HTML.
			if (html.startsWith('<!-->', open)) {
				index = open + 5;
				continue;
			}
			if (html.startsWith('<!--->', open)) {
				index = open + 6;
				continue;
			}
			const end = html.indexOf('-->', open + 4);
			const bangEnd = html.indexOf('--!>', open + 4);
			if (bangEnd >= 0 && (end < 0 || bangEnd < end)) index = bangEnd + 4;
			else if (end >= 0) index = end + 3;
			else break; // Unterminated comment: the rest is comment.
			continue;
		}
		const next = html[open + 1] ?? '';
		if (next === '!' || next === '?') {
			if (next === '!' && html.startsWith('<![CDATA[', open) && context().startsWith('foreign')) {
				// CDATA section in foreign content: text, not markup.
				const end = html.indexOf(']]>', open + 9);
				if (end < 0) break;
				index = end + 3;
				continue;
			}
			if (next === '!' && lower.startsWith('<!doctype', open) && HTML_WHITESPACE.test(html[open + 9] ?? '')) {
				// A doctype ends at the first > outside quoted
				// identifiers and an internal subset; markup
				// inside either is not elements.
				let cursor = open + 9;
				let quote = null;
				let subsetDepth = 0;
				while (cursor < html.length) {
					const char = html[cursor];
					if (quote != null) {
						if (char === quote) quote = null;
					} else if (char === '"' || char === "'") quote = char;
					else if (char === '[') subsetDepth += 1;
					else if (char === ']') subsetDepth = Math.max(0, subsetDepth - 1);
					else if (char === '>' && subsetDepth === 0) break;
					cursor += 1;
				}
				if (cursor >= html.length) break;
				index = cursor + 1;
				continue;
			}
			// Bogus comment: neither creates elements.
			const end = html.indexOf('>', open + 2);
			if (end < 0) break;
			index = end + 1;
			continue;
		}
		if (next === '/') {
			if (!/[a-zA-Z]/u.test(html[open + 2] ?? '')) {
				// </> is dropped; </ followed by anything else is a
				// bogus comment up to the first >.
				const end = html.indexOf('>', open + 2);
				if (end < 0) break;
				index = end + 1;
				continue;
			}
			let cursor = open + 2;
			while (
				cursor < html.length &&
				!HTML_WHITESPACE.test(html[cursor]) &&
				html[cursor] !== '/' &&
				html[cursor] !== '>'
			) {
				cursor += 1;
			}
			const endName = lower.slice(open + 2, cursor);
			const parsed = parseHtmlTagAttributes(html, lower, cursor);
			if (!parsed.closed) break;
			index = parsed.cursor;
			const depth = containers.map((container) => container.name).lastIndexOf(endName);
			if (depth >= 0) containers.length = depth;
			continue;
		}
		if (!/[a-zA-Z]/u.test(next)) {
			index = open + 1;
			continue;
		}
		let cursor = open + 1;
		while (
			cursor < html.length &&
			!HTML_WHITESPACE.test(html[cursor]) &&
			html[cursor] !== '/' &&
			html[cursor] !== '>'
		) {
			cursor += 1;
		}
		const name = lower.slice(open + 1, cursor);
		const parsed = parseHtmlTagAttributes(html, lower, cursor);
		if (!parsed.closed) break;
		const {attrs, selfClosing} = parsed;
		cursor = parsed.cursor;
		// Foreign-content breakout: pop the foreign elements and
		// process this tag as HTML.
		if (
			context().startsWith('foreign') &&
			(HTML_FOREIGN_BREAKOUT_TAGS.has(name) ||
				(name === 'font' && (attrs.has('color') || attrs.has('face') || attrs.has('size'))))
		) {
			while (containers.length > 0 && context().startsWith('foreign')) containers.pop();
		}
		const tagContext = context();
		index = cursor;
		const proofInert = containers.length > 0;
		const fullyInert = containers.some((container) => container.kind === 'template');
		// A plaintext start tag switches the tokenizer for the
		// rest of the document wherever HTML parsing reaches it,
		// including inside template/noscript/integration-point
		// content: an entry script after it is text, never an
		// element, so it cannot carry desktop proof.
		if (name === 'plaintext' && tagContext === 'html') break; // Everything after is text.
		let content = null;
		let foreignInnerTags = [];
		const foreignScriptOrStyle =
			tagContext === 'foreign-svg' && (name === 'script' || name === 'style') && !selfClosing;
		const rawText = HTML_RAW_TEXT_TAGS.has(name) && (tagContext === 'html' || foreignScriptOrStyle);
		if (rawText) {
			let closeIndex = -1;
			if (name === 'script') {
				closeIndex = scriptDataCloseIndex(lower, index);
			} else {
				const closePattern = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gu');
				closePattern.lastIndex = index;
				closeIndex = closePattern.exec(lower)?.index ?? -1;
			}
			const inner = closeIndex < 0 ? html.slice(index) : html.slice(index, closeIndex);
			if (foreignScriptOrStyle) {
				// Foreign script/style children are markup, not raw
				// text: scan them as tags (proof-inert inside the
				// svg, but every load/handler checked) and check
				// the entity-decoded text the browser executes or
				// applies as CSS (@import &quot;https://...&quot;
				// loads exactly like the quoted form).
				content = decodeHtmlEntities(inner);
				foreignInnerTags = scanHtmlTags(inner, [{name: 'svg', kind: 'foreign'}]).map((tag) => ({
					...tag,
					proofInert: true,
					fullyInert: fullyInert || tag.fullyInert,
				}));
			} else {
				content = inner;
			}
			if (closeIndex < 0) {
				index = html.length;
			} else {
				const endParsed = parseHtmlTagAttributes(html, lower, closeIndex + 2 + name.length);
				index = endParsed.closed ? endParsed.cursor : html.length;
			}
		}
		tags.push({name, attrs, content, proofInert, fullyInert, raw: html.slice(open, cursor)});
		tags.push(...foreignInnerTags);
		// Self-closing is acknowledged in foreign content (and
		// for svg/math roots in HTML content); for HTML
		// template/noscript the flag is ignored by the parser.
		const foreignSelfClose = selfClosing && tagContext.startsWith('foreign');
		if (name === 'svg' || name === 'math') {
			if (!selfClosing) containers.push({name, kind: 'foreign'});
		} else if (name === 'template') {
			if (tagContext === 'html' && !foreignSelfClose) containers.push({name, kind: 'template'});
		} else if (name === 'noscript') {
			// HTML noscript was consumed as raw text above; only
			// a foreign-content noscript is a live container.
			if (tagContext.startsWith('foreign') && !foreignSelfClose) {
				containers.push({name, kind: 'noscript'});
			}
		} else if (
			tagContext === 'foreign-svg' &&
			(name === 'foreignobject' || name === 'desc' || name === 'title') &&
			!selfClosing
		) {
			containers.push({name, kind: 'integration'});
		} else if (tagContext === 'foreign-math' && name === 'annotation-xml' && !selfClosing) {
			// The integration-point test is an ASCII
			// case-insensitive match on the whole value:
			// encoding=" text/html " is foreign content, where a
			// template's children are live, not an integration
			// point where they are inert.
			const encoding = (attrs.get('encoding') ?? '').toLowerCase();
			if (encoding === 'text/html' || encoding === 'application/xhtml+xml') {
				containers.push({name, kind: 'integration'});
			}
		} else if (
			tagContext === 'foreign-math' &&
			(name === 'mi' || name === 'mo' || name === 'mn' || name === 'ms' || name === 'mtext') &&
			!selfClosing
		) {
			containers.push({name, kind: 'mathText'});
		}
	}
	return tags;
}

/**
 * Renderer-relative path sanity: backslash separators and
 * empty/dot segments are how a POSIX-built tree smuggles a
 * different layout onto Windows (a file literally named
 * `assets\sw.js` extracts as assets/sw.js there), trailing
 * dots/spaces and `:` alternate-data-stream suffixes are
 * stripped by Windows (`sw.js.` and `sw.js ` become sw.js,
 * `main.js:evil` writes beside main.js), reserved device
 * names (CON, NUL, COM1...) cannot be extracted at all, and
 * case-only or Unicode-normalization-only duplicates collide
 * on case-insensitive filesystems (SW.JS beside sw.js).
 * Returns a problem string or null.
 */
function rendererPathProblem(relative) {
	if (relative.includes('\\')) return 'backslash path separator';
	for (const segment of relative.split('/')) {
		if (segment === '' || segment === '.' || segment === '..') return 'empty or dot path segment';
		if (/[. ]$/u.test(segment)) return 'trailing dot or space in path segment (stripped on Windows)';
		if (/[:<>"|?*\u0000-\u001f]/u.test(segment)) return 'character Windows forbids in a path segment';
		if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment)) {
			return 'reserved Windows device name in path segment';
		}
	}
	return null;
}

function rendererCaseDuplicate(paths) {
	const seen = new Map();
	for (const relative of paths) {
		const key = relative.normalize('NFC').toLowerCase();
		const previous = seen.get(key);
		if (previous != null && previous !== relative) return [previous, relative];
		seen.set(key, relative);
	}
	return null;
}

/**
 * Normalize an index.html reference to a renderer-relative
 * path, or null when it is not a plain local file reference
 * (scheme, protocol-relative, fragment-only, traversal, or
 * percent-encoded traversal/backslash/separator). Tab/newline
 * removal and leading/trailing space trimming mirror URL
 * parsing, so " https://evil.example/x.js" cannot hide its
 * scheme. An encoded separator (%2f/%5c) is refused outright:
 * whether the static server decodes it into a path separator
 * is exactly the proof/server disagreement to avoid.
 */
function localReferencePath(reference) {
	const cleaned = reference.replace(/[\t\r\n]/gu, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/gu, '');
	const clean = cleaned.split(/[?#]/u)[0];
	if (clean === '' || clean.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(clean)) return null;
	if (/%(?:2f|5c|00)/iu.test(clean)) return null;
	let decoded;
	try {
		decoded = decodeURIComponent(clean);
	} catch {
		return null;
	}
	const relative = decoded.replace(/^\.?\//u, '');
	if (relative === '' || rendererPathProblem(relative) != null) return null;
	return relative;
}

const JAVASCRIPT_MIME_ESSENCES = new Set([
	'application/ecmascript',
	'application/javascript',
	'application/x-ecmascript',
	'application/x-javascript',
	'text/ecmascript',
	'text/javascript',
	'text/javascript1.0',
	'text/javascript1.1',
	'text/javascript1.2',
	'text/javascript1.3',
	'text/javascript1.4',
	'text/javascript1.5',
	'text/jscript',
	'text/livescript',
	'text/x-ecmascript',
	'text/x-javascript',
]);

function scriptTypeEssence(attrs) {
	return (attrs.get('type') ?? '').split(';')[0].trim().toLowerCase();
}

/** A script the browser will actually execute from its src. */
function isExecutableScriptTag(tag) {
	// The module keyword must be the whole type value: a
	// "module;charset=utf-8" script is a data block the browser
	// never executes, so it cannot be the proven entry either.
	if ((tag.attrs.get('type') ?? '').trim().toLowerCase() === 'module') return true;
	const type = scriptTypeEssence(tag.attrs);
	if (type !== '' && !JAVASCRIPT_MIME_ESSENCES.has(type)) return false;
	// A classic nomodule script is skipped by every browser that
	// supports modules, which includes the desktop shell.
	return !tag.attrs.has('nomodule');
}

/**
 * Subresource-integrity check: an integrity attribute whose
 * hashes do not match the proven bytes makes the browser
 * refuse the load, so a proven entry/preload carrying stale
 * integrity metadata is a blank window, not a desktop
 * renderer. Returns a problem string or null.
 */
function integrityProblem(content, integrity) {
	if (integrity == null || integrity.trim() === '') return null;
	// The browser considers only the strongest algorithm present:
	// a matching sha256 beside a mismatching sha512 is refused,
	// so any-match would prove a load the browser blocks.
	const strength = {sha256: 1, sha384: 2, sha512: 3};
	let strongest = 0;
	const candidates = [];
	for (const token of integrity.trim().split(/\s+/u)) {
		const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)(?:\?.*)?$/u.exec(token);
		if (match == null) continue;
		candidates.push(match);
		strongest = Math.max(strongest, strength[match[1]]);
	}
	for (const match of candidates) {
		if (strength[match[1]] !== strongest) continue;
		if (createHash(match[1]).update(content).digest('base64') === match[2]) return null;
	}
	return 'integrity metadata does not match the proven bytes (the browser would refuse the load)';
}

/**
 * A data: reference that cannot execute or load outside the
 * proven tree. Raster/font data is inert anywhere; SVG data is
 * a document with script when navigated to or embedded via
 * object/iframe, and inert only in image contexts (img,
 * poster, icon, CSS background), so the caller names the
 * context through `what`.
 */
function isInertDataReference(reference, what = '') {
	const trimmed = reference.trim();
	if (/^data:(?:image\/(?:png|jpeg|gif|webp|avif|bmp|tiff|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf|sfnt)|application\/(?:x-)?font-(?:woff2?|ttf|otf))[;,]/iu.test(trimmed)) {
		return true;
	}
	if (/^data:image\/svg\+xml[;,]/iu.test(trimmed)) {
		// The context must be an image context, matched as whole
		// words: a substring match reads "input formaction" (a
		// navigation to the SVG document, script and all) as the
		// inert "input src" image context, and "link
		// rel=stylesheet" as a style context.
		return (
			/^(?:img|input|source) (?:src|srcset|imagesrcset)\b/iu.test(what) ||
			/^image (?:href|xlink:href)\b/iu.test(what) ||
			/^video poster\b/iu.test(what) ||
			/^link (?:imagesrcset\b|rel=[^ ]*(?:icon|apple-touch-startup-image)\b)/iu.test(what) ||
			/(?:^|[\s.])(?:style|css|fill|stroke|filter|clip-path|mask|marker(?:-start|-mid|-end)?)(?:\s|$)/iu.test(what)
		);
	}
	return false;
}

/**
 * Resolve a CSS-file reference against the stylesheet's own
 * directory: '' loads nothing (fragment, inert data), a
 * renderer-relative path resolves inside the tree, and null is
 * external, placeholder, traversal or otherwise unproven.
 * Index.html style references alone do not prove the linked
 * stylesheet: its @import/url() closure must stay local too.
 */
function resolveCssReference(reference, cssRelative) {
	const trimmed = reference.replace(/[\t\r\n]/gu, '').trim();
	if (trimmed === '' || trimmed.startsWith('#')) return '';
	if (isInertDataReference(trimmed, 'css')) return '';
	if (trimmed.includes('{{')) return null;
	const clean = trimmed.split(/[?#]/u)[0];
	if (clean.startsWith('/')) return localReferencePath(clean);
	const segments = cssRelative.split('/').slice(0, -1);
	for (const segment of clean.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..') {
			if (segments.length === 0) return null;
			segments.pop();
		} else {
			segments.push(segment);
		}
	}
	return localReferencePath(segments.join('/'));
}

/**
 * The one boot-state format this shell/renderer pair speaks:
 * BOOT_STATE_PAYLOAD_VERSION (fluxer_common BootStateContract)
 * joined with SNAPSHOT_SCHEMA_EPOCH (fluxer_app snapshot
 * schema), exactly as rspack stamps it into the desktop
 * index.html meta. Any other dotted value is a renderer built
 * for a different boot-state contract, not a format this
 * build can admit; the parity test in build.test.mjs reads
 * both source constants and fails when this drifts.
 */
const EXPECTED_BOOT_STATE_FORMAT = '7.4';

/**
 * The desktop boot-state meta is proof only as exactly one
 * meta whose name and content match the expected format
 * byte-for-byte (no trimming, no case folding, no duplicate
 * agreeing copies): the shell reads the first raw
 * double-quoted meta with that exact name, so a second copy,
 * a padded value or a different format version is a renderer
 * whose boot state the shell will not expect, whatever its
 * name says. Returns a problem string or null.
 */
function desktopBootMetaProblem(tags, html = null) {
	const metas = tags.filter(
		(tag) => tag.name === 'meta' && !tag.proofInert && tag.attrs.get('name')?.trim().toLowerCase() === DESKTOP_RENDERER_META_NAME,
	);
	if (metas.length === 0) {
		return `index.html lacks the desktop boot-state meta "${DESKTOP_RENDERER_META_NAME}"`;
	}
	if (metas.length > 1) {
		return `index.html carries ${metas.length} desktop boot-state metas; exactly one is proven`;
	}
	if (metas[0].attrs.get('name') !== DESKTOP_RENDERER_META_NAME) {
		return 'index.html desktop boot-state meta name is not the exact form the shell reads';
	}
	const content = metas[0].attrs.get('content') ?? '';
	if (content !== EXPECTED_BOOT_STATE_FORMAT) {
		return `index.html desktop boot-state meta content ${JSON.stringify(content)} is not the exact boot-state format "${EXPECTED_BOOT_STATE_FORMAT}" this build speaks`;
	}
	if (html != null) {
		// The shell reads the format with a raw regex scan
		// (LocalAppIndexHTML.readDeclaredBootStateFormat): the
		// first <meta ...> in the raw bytes whose double-quoted
		// name matches, comments and inert containers included,
		// and only a double-quoted numeric content. A meta the
		// tokenizer proves but that scan reads as absent or as a
		// different format (single quotes, spaces around =,
		// entity-encoded name, a commented meta first) leaves
		// boot state unadmitted in the shipped shell.
		let shellContent;
		for (const [element] of html.matchAll(/<meta\s[^>]*>/giu)) {
			if (/\sname="([^"]*)"/iu.exec(element)?.[1] === DESKTOP_RENDERER_META_NAME) {
				shellContent = /\scontent="([0-9.]+)"/iu.exec(element)?.[1] ?? null;
				break;
			}
		}
		if (shellContent !== content) {
			return 'index.html desktop boot-state meta is not in the form the shell reads (first raw double-quoted meta with that name must carry the proven format)';
		}
	}
	return null;
}

/**
 * Index forms the shell rewrites by exact string match
 * (LocalAppIndexHTML): the signed-in preload JSON element and
 * the media preconnect tag. A variant the tokenizer accepts
 * (attribute order, quoting, a second preload block) is left
 * unrewritten by the shell, so the proven preloads/media
 * preconnect would not be what ships. The shell also replaces
 * the CSP nonce and static-CDN placeholders everywhere in the
 * document, so a placeholder outside the forms it substitutes
 * (a script nonce, a preconnect/icon link href) changes the
 * served bytes away from the proven ones: a script src naming
 * a file literally called {{CSP_NONCE_PLACEHOLDER}}.js proves
 * that file and then serves a nonce-named 404. An
 * entity-encoded placeholder is the opposite mismatch: the
 * tokenizer decodes it, the shell's raw replacement does not.
 */
function shellIndexFormProblems(tags) {
	const problems = [];
	const preloads = tags.filter(
		(tag) =>
			tag.name === 'script' &&
			!tag.fullyInert &&
			scriptTypeEssence(tag.attrs) === 'application/json' &&
			tag.attrs.get('id') === 'fluxer-boot-app-preloads',
	);
	if (preloads.length > 1) {
		problems.push('index.html carries more than one signed-in preload JSON block (the shell stamps only the first)');
	}
	for (const tag of preloads) {
		if (
			tag.raw !== '<script type="application/json" id="fluxer-boot-app-preloads">' ||
			(tag.content ?? '').includes('<')
		) {
			problems.push('index.html signed-in preload JSON is not in the exact form the shell stamps');
		}
	}
	for (const tag of tags) {
		if (tag.fullyInert || tag.name !== 'link') continue;
		if ((tag.attrs.get('href') ?? '').includes('{{MEDIA_ENDPOINT}}')) {
			if (tag.raw !== '<link rel="preconnect" href="{{MEDIA_ENDPOINT}}">') {
				problems.push('index.html media preconnect is not in the exact form the shell removes');
			}
		}
	}
	const placeholders = ['{{CSP_NONCE_PLACEHOLDER}}', '{{STATIC_CDN_ENDPOINT}}', '{{MEDIA_ENDPOINT}}'];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const [attrName, attrValue] of tag.attrs) {
			for (const placeholder of placeholders) {
				if (!attrValue.includes(placeholder)) continue;
				const relTokens = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
				const allowed =
					tag.raw.includes(placeholder) &&
					((placeholder === '{{CSP_NONCE_PLACEHOLDER}}' &&
						tag.name === 'script' &&
						attrName === 'nonce' &&
						attrValue === placeholder) ||
						(placeholder !== '{{CSP_NONCE_PLACEHOLDER}}' &&
							tag.name === 'link' &&
							attrName === 'href' &&
							relTokens.some((rel) => HTML_LINK_PLACEHOLDER_RELS.has(rel))));
				if (!allowed) {
					problems.push(
						`index.html <${tag.name} ${attrName}> carries the shell placeholder ${placeholder} outside the form the shell substitutes`,
					);
				}
			}
		}
		if (tag.content != null && placeholders.some((placeholder) => tag.content.includes(placeholder))) {
			problems.push(
				`index.html <${tag.name}> content carries a shell placeholder the shell would rewrite away from the proven bytes`,
			);
		}
	}
	return problems;
}

/**
 * Structural index.html leaks that are never part of the
 * desktop app shell, returned as problem strings: event
 * handler attributes, srcdoc documents, ping beacons,
 * import maps / speculation rules (they remap or prefetch
 * loads outside the proven tree), a meta CSP or non-UTF-8
 * charset declaration (the shell owns the CSP and serves
 * UTF-8; either one can stop the proven entry executing),
 * inline executable scripts without the build's CSP nonce
 * placeholder (the only inline scripts the desktop build
 * emits carry it), inline service worker registration, and
 * non-JSON data-block scripts. Template content is fully
 * inert and exempt; svg/math/noscript content is not.
 */
function rendererHtmlProblems(tags) {
	const problems = [];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const attrName of tag.attrs.keys()) {
			if (/^on[a-z]+$/u.test(attrName)) {
				problems.push(`index.html <${tag.name}> carries an inline event handler (${attrName})`);
			}
		}
		if (tag.attrs.has('srcdoc')) problems.push(`index.html <${tag.name}> carries a srcdoc document`);
		if (tag.name === 'noscript' && tag.content != null && /<[a-zA-Z!?/]/u.test(tag.content)) {
			// HTML noscript content is raw text to the browser
			// (scripting enabled) but was checked as live markup
			// by earlier proofs; element markup inside it is
			// exactly where the two readings disagree (a raw
			// </noscript> inside a quoted attribute or nested
			// raw element ends it early and the rest executes).
			// The desktop shell only ever emits text here.
			problems.push('index.html carries element markup inside <noscript> (only text is proven inert)');
		}
		if (tag.attrs.has('ping')) problems.push(`index.html <${tag.name}> carries a ping beacon`);
		if (tag.name === 'meta') {
			const httpEquiv = tag.attrs.get('http-equiv')?.trim().toLowerCase();
			if (httpEquiv === 'content-security-policy' || httpEquiv === 'content-security-policy-report-only') {
				problems.push('index.html carries a meta Content-Security-Policy (the shell owns the CSP)');
			}
			const charset = tag.attrs.get('charset')?.trim().toLowerCase();
			if (charset != null && charset !== '' && charset !== 'utf-8' && charset !== 'utf8') {
				problems.push(`index.html declares charset ${JSON.stringify(charset)}, not utf-8`);
			}
			if (httpEquiv === 'content-type') {
				const declared = /charset\s*=\s*"?([^";\s]+)/iu.exec(tag.attrs.get('content') ?? '')?.[1].toLowerCase();
				if (declared != null && declared !== 'utf-8' && declared !== 'utf8') {
					problems.push(`index.html declares charset ${JSON.stringify(declared)}, not utf-8`);
				}
			}
		}
		if (tag.name !== 'script') continue;
		const type = scriptTypeEssence(tag.attrs);
		if (type === 'importmap') problems.push('index.html carries an import map that remaps module loads');
		if (type === 'speculationrules') problems.push('index.html carries speculation rules that prefetch outside the proven tree');
		// An HTML script's href is ignored by the browser, so
		// inline content beside an href still executes.
		const inline = (tag.attrs.get('src') ?? '').trim() === '' && (tag.content ?? '').trim() !== '';
		if (!inline) continue;
		if (isExecutableScriptTag(tag)) {
			if (tag.attrs.get('nonce') !== '{{CSP_NONCE_PLACEHOLDER}}') {
				problems.push('index.html carries an inline executable script without the desktop build CSP nonce placeholder');
			}
			if (/serviceWorker/u.test(tag.content)) {
				problems.push('index.html inline script registers or touches a service worker');
			}
		} else if (type !== 'application/json') {
			problems.push(`index.html carries an inline ${type || 'data-block'} script that is not application/json data`);
		}
	}
	return problems;
}

const HTML_URL_ATTRIBUTES = new Map([
	['a', ['href']],
	['area', ['href']],
	['audio', ['src']],
	['blockquote', ['cite']],
	['button', ['formaction']],
	['del', ['cite']],
	['embed', ['src']],
	['form', ['action']],
	['frame', ['src', 'longdesc']],
	['iframe', ['src', 'longdesc']],
	['image', ['href', 'xlink:href']],
	['img', ['src', 'longdesc']],
	['input', ['src', 'formaction']],
	['ins', ['cite']],
	['object', ['data', 'codebase', 'archive', 'classid']],
	['q', ['cite']],
	['source', ['src']],
	['track', ['src']],
	['use', ['href', 'xlink:href']],
	['video', ['src', 'poster']],
]);
// URL-bearing attributes are checked on every element, not
// only the ones HTML defines them for: SVG/MathML elements
// load through href, and a foreign-content script, image,
// feImage, mpath or animate target must not slip past a
// per-tag table written for HTML elements alone.
const HTML_GENERIC_URL_ATTRIBUTES = Object.freeze([
	'href',
	'xlink:href',
	'action',
	'formaction',
	'data',
	'codebase',
	'archive',
	'classid',
	'code',
	'poster',
	'src',
	'background',
	'cite',
	'longdesc',
	'profile',
	'manifest',
	'icon',
	'dynsrc',
	'lowsrc',
	'object',
	'pluginspage',
	'pluginurl',
	'datasrc',
]);
// SVG presentation attributes whose value is a CSS paint/
// filter/clip/mask/marker reference: fill="url(https://...)"
// fetches an external paint server exactly like a style
// attribute url() does.
const HTML_CSS_URL_ATTRIBUTES = Object.freeze([
	'fill',
	'stroke',
	'filter',
	'clip-path',
	'mask',
	'marker',
	'marker-start',
	'marker-mid',
	'marker-end',
]);
const HTML_LINK_LOAD_RELS = new Set(['stylesheet', 'modulepreload', 'preload', 'prefetch', 'manifest', 'license']);
const HTML_LINK_PLACEHOLDER_RELS = new Set(['preconnect', 'dns-prefetch', 'icon', 'apple-touch-icon', 'apple-touch-startup-image']);

/** srcset candidates, keeping commas inside a URL (data URIs, paths). */
function srcsetCandidates(value) {
	const candidates = [];
	let index = 0;
	while (index < value.length) {
		while (index < value.length && /[\s,]/u.test(value[index])) index += 1;
		if (index >= value.length) break;
		const start = index;
		while (index < value.length && !/\s/u.test(value[index])) index += 1;
		let url = value.slice(start, index);
		if (url.endsWith(',')) {
			url = url.slice(0, -1);
			if (url !== '') candidates.push(url);
			continue;
		}
		candidates.push(url);
		while (index < value.length && value[index] !== ',') index += 1;
	}
	return candidates;
}

/**
 * CSS reference extraction the way the CSS parser tokenizes
 * it: comments and strings are tokens, so a comment opener
 * inside a string (content:"/*") does not comment out the
 * url() after it, and a url() inside a string loads nothing.
 * Backslash escapes are decoded in identifiers, strings and
 * url tokens (@\69mport and u\72l(...) are @import and
 * url(...) to the browser), @import in url() or string form
 * is collected, every url() is collected, and image-set()
 * string candidates are collected (every candidate, not only
 * the first: a second string candidate is the one a high-DPI
 * display loads). Strings in other functions (content,
 * local(), type()) are not references.
 */
function cssReferences(css) {
	const references = [];
	const seen = new Set();
	const add = (reference, what) => {
		const key = `${what}\0${reference}`;
		if (seen.has(key)) return;
		seen.add(key);
		references.push({reference, what});
	};
	const isWhitespace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
	const isIdentChar = (char) =>
		char != null && (/[a-zA-Z0-9_-]/u.test(char) || char.codePointAt(0) >= 0x80);
	// Decode one CSS escape at the backslash; returns
	// [decoded, nextIndex]. A backslash-newline is a line
	// continuation in strings and not an escape elsewhere.
	const readEscape = (start) => {
		let index = start + 1;
		if (index >= css.length) return ['\ufffd', index];
		const char = css[index];
		if (/[0-9a-fA-F]/u.test(char)) {
			let hex = '';
			while (index < css.length && hex.length < 6 && /[0-9a-fA-F]/u.test(css[index])) {
				hex += css[index];
				index += 1;
			}
			if (css[index] === '\r' && css[index + 1] === '\n') index += 2;
			else if (isWhitespace(css[index])) index += 1;
			const codePoint = Number.parseInt(hex, 16);
			const decoded =
				codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
					? '\ufffd'
					: String.fromCodePoint(codePoint);
			return [decoded, index];
		}
		if (char === '\n' || char === '\f') return ['', index + 1];
		if (char === '\r') return ['', css[index + 1] === '\n' ? index + 2 : index + 1];
		return [char, index + 1];
	};
	const skipComment = (start) => {
		const end = css.indexOf('*/', start + 2);
		return end < 0 ? css.length : end + 2;
	};
	const skipWhitespaceAndComments = (start) => {
		let index = start;
		while (index < css.length) {
			if (isWhitespace(css[index])) index += 1;
			else if (css[index] === '/' && css[index + 1] === '*') index = skipComment(index);
			else break;
		}
		return index;
	};
	const readString = (start) => {
		const quote = css[start];
		let index = start + 1;
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === quote) return [value, index + 1];
			if (char === '\n' || char === '\r' || char === '\f') return [value, index]; // Bad string token.
			if (char === '\\') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else {
				value += char;
				index += 1;
			}
		}
		return [value, index];
	};
	const readIdent = (start) => {
		let index = start;
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === '\\' && css[index + 1] !== '\n' && css[index + 1] !== '\r' && css[index + 1] !== '\f') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else if (isIdentChar(char)) {
				value += char;
				index += 1;
			} else break;
		}
		return [value, index];
	};
	// The argument of a url( function token, starting just
	// after the (. A quoted argument is a string token; an
	// unquoted argument is a url token ending at the first
	// unescaped ), with escapes decoded.
	const readUrlArgument = (start) => {
		let index = skipWhitespaceAndComments(start);
		if (css[index] === '"' || css[index] === "'") {
			const [value, afterString] = readString(index);
			index = skipWhitespaceAndComments(afterString);
			if (css[index] === ')') index += 1;
			return [value, index];
		}
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === ')') return [value.trim(), index + 1];
			if (char === '\\') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else {
				value += char;
				index += 1;
			}
		}
		return [value.trim(), index];
	};
	const stringReferenceFunctions = new Set([
		'image-set',
		'-webkit-image-set',
		'image',
		'cross-fade',
		'-webkit-cross-fade',
	]);
	// Open function/paren stack; a string is a reference only
	// when the innermost open function takes image strings.
	const stack = [];
	let pendingImport = false;
	// @namespace [prefix] <string|url>: the URI is an identifier
	// the browser never fetches, so it is not a load reference
	// (stage 1: prefix or URI next, stage 2: URI next).
	let pendingNamespace = 0;
	let index = 0;
	while (index < css.length) {
		const char = css[index];
		if (isWhitespace(char)) {
			index += 1;
			continue;
		}
		if (char === '/' && css[index + 1] === '*') {
			index = skipComment(index);
			continue;
		}
		if (char === '"' || char === "'") {
			const [value, next] = readString(index);
			index = next;
			if (pendingImport) add(value, '@import');
			else if (pendingNamespace !== 0) {
				// The @namespace URI string loads nothing.
			} else {
				// A string is an image candidate only when the
				// innermost enclosing function that takes strings
				// is an image function, looking through var()/attr()
				// fallbacks (image-set(var(--x, "evil.png") 1x)
				// loads the fallback when --x is unset). A string
				// inside a nested type()/format()/local() is a
				// MIME type or font name, not a candidate:
				// image-set(url(a.png) type("image/png") 1x) must
				// not be read as loading a file named image/png.
				for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
					const frame = stack[depth];
					if (stringReferenceFunctions.has(frame)) {
						add(value, `${frame}()`);
						break;
					}
					if (frame !== 'var' && frame !== 'attr') break;
				}
			}
			pendingImport = false;
			pendingNamespace = 0;
			continue;
		}
		if (char === '@') {
			const [name, next] = readIdent(index + 1);
			index = next;
			pendingImport = name.toLowerCase() === 'import';
			pendingNamespace = name.toLowerCase() === 'namespace' ? 1 : 0;
			continue;
		}
		if (isIdentChar(char) || (char === '\\' && css[index + 1] != null && !isWhitespace(css[index + 1]))) {
			const [name, next] = readIdent(index);
			const lowerName = name.toLowerCase();
			if (css[next] === '(') {
				if (
					(lowerName === 'var' || lowerName === 'attr') &&
					stack.some((frame) => stringReferenceFunctions.has(frame))
				) {
					// image-set(var(--x) 1x) loads whatever string
					// --x holds, which may be defined in another
					// stylesheet or a style attribute this scan
					// cannot see; the candidate is unproven.
					add(`unproven:${lowerName}()`, `${stack.find((frame) => stringReferenceFunctions.has(frame))}()`);
				}
				if (lowerName === 'url') {
					const [value, afterUrl] = readUrlArgument(next + 1);
					index = afterUrl;
					if (pendingNamespace === 0) {
						if (pendingImport) add(value, '@import');
						add(value, 'url()');
					}
				} else {
					stack.push(lowerName);
					index = next + 1;
				}
			} else {
				if ((lowerName === 'url' || lowerName === 'image') && stack.includes('attr')) {
					// attr(data-bg url) / attr(data-bg type(<url>)) /
					// attr(data-bg type(<image>)) loads the element
					// attribute's value as an image, which this
					// stylesheet scan cannot prove local.
					add('unproven:attr()', 'attr()');
				}
				index = next;
			}
			pendingImport = false;
			// The first bare ident after @namespace is its prefix;
			// the URI (string/url) after it ends the statement.
			pendingNamespace =
				pendingNamespace === 1 && css[next] !== '(' && lowerName !== 'url' ? 2 : 0;
			continue;
		}
		if (char === '(') stack.push('');
		else if (char === ')') stack.pop();
		else if (char === ';' || char === '{' || char === '}') {
			stack.length = 0;
			pendingNamespace = 0;
		}
		if (!isWhitespace(char)) pendingImport = false;
		index += 1;
	}
	return references;
}

/**
 * Every load reference index.html makes outside its script
 * entries, as {reference, what, placeholder, integrity}: link
 * loads (stylesheet, preload, manifest, license...), media/
 * frame/form/navigation URL attributes on any element,
 * srcset candidates, style attribute and <style> references,
 * and the signed-in preload JSON the boot script consumes.
 * Placeholder references ({{STATIC_CDN_ENDPOINT}}...) are
 * returned with placeholder: true and only where the desktop
 * shell substitutes them (preconnect/icon links); everywhere
 * else a placeholder is an unproven reference. Fragment-only
 * references load nothing and are omitted. Template content
 * is fully inert and omitted; svg/math/noscript content is
 * checked like ordinary markup.
 */
function htmlLoadReferences(tags) {
	const references = [];
	const push = (reference, what, placeholderAllowed = false, integrity = null) => {
		if (reference == null) return;
		const trimmed = reference.replace(/[\t\r\n]/gu, '').trim();
		if (trimmed === '' || trimmed.startsWith('#')) return;
		// The shell substitutes {{STATIC_CDN_ENDPOINT}} with ''
		// and removes the exact media preconnect tag; a
		// placeholder is proven only in those forms. Anything
		// after the static placeholder must stay a plain local
		// path: {{STATIC_CDN_ENDPOINT}}//evil.example would
		// substitute into a protocol-relative external load.
		let placeholder = false;
		if (placeholderAllowed && trimmed === '{{MEDIA_ENDPOINT}}') placeholder = true;
		if (placeholderAllowed && trimmed.startsWith('{{STATIC_CDN_ENDPOINT}}')) {
			const remainder = trimmed.slice('{{STATIC_CDN_ENDPOINT}}'.length);
			placeholder =
				remainder === '' ||
				(/^\/[^/\\]/u.test(remainder) &&
					!remainder.includes('\\') &&
					!remainder.includes('{{') &&
					!remainder.split('/').some((segment) => segment === '..' || segment === '.'));
		}
		references.push({reference: trimmed, what, placeholder, integrity});
	};
	const pushCssReferences = (css, what) => {
		for (const {reference, what: kind} of cssReferences(css)) {
			push(reference, `${what} ${kind}`);
		}
	};
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		if (tag.name === 'link') {
			const relTokens = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
			const href = tag.attrs.get('href') ?? '';
			if (relTokens.some((rel) => HTML_LINK_LOAD_RELS.has(rel))) {
				push(href, `link rel=${relTokens.join(' ')}`, false, tag.attrs.get('integrity') ?? null);
			} else if (relTokens.some((rel) => HTML_LINK_PLACEHOLDER_RELS.has(rel))) {
				push(href, `link rel=${relTokens.join(' ')}`, true);
			} else if (href !== '') {
				// An unrecognized rel still fetches in some engines;
				// it must resolve inside the proven tree too.
				push(href, `link rel=${relTokens.join(' ') || '(none)'}`, false, tag.attrs.get('integrity') ?? null);
			}
			if (tag.attrs.has('imagesrcset')) {
				for (const candidate of srcsetCandidates(tag.attrs.get('imagesrcset'))) {
					push(candidate, 'link imagesrcset');
				}
			}
		}
		const urlAttributes = new Set(HTML_URL_ATTRIBUTES.get(tag.name) ?? []);
		for (const attrName of HTML_GENERIC_URL_ATTRIBUTES) {
			if (tag.attrs.has(attrName)) urlAttributes.add(attrName);
		}
		// link href and script src are proven by their own
		// stricter paths (placeholder rels, entry hash).
		if (tag.name === 'link' || tag.name === 'base') urlAttributes.delete('href');
		if (tag.name === 'script') urlAttributes.delete('src');
		// SMIL can retarget a load-bearing attribute at runtime:
		// <animate attributeName="href" values="https://...">
		// inside a use/image/a is a load the static href hides,
		// and retargeting fill/style to a url() value is the
		// same load through a presentation attribute.
		if (tag.name === 'animate' || tag.name === 'set' || tag.name === 'animatecolor') {
			const attributeName = (tag.attrs.get('attributename') ?? '').trim().toLowerCase();
			for (const attrName of ['values', 'to', 'from', 'by']) {
				const value = tag.attrs.get(attrName);
				if (value == null) continue;
				if (HTML_GENERIC_URL_ATTRIBUTES.includes(attributeName)) {
					for (const candidate of value.split(';')) push(candidate, `${tag.name} ${attrName}`);
				} else if (attributeName === 'srcset' || attributeName === 'imagesrcset') {
					// SMIL can retarget srcset/imagesrcset exactly like
					// href: each semicolon-separated animation value is
					// a srcset candidate list the browser then loads.
					for (const candidateList of value.split(';')) {
						for (const candidate of srcsetCandidates(candidateList)) {
							push(candidate, `${tag.name} ${attrName}`);
						}
					}
				} else if (attributeName === 'ping') {
					for (const candidateList of value.split(';')) {
						for (const candidate of candidateList.split(/\s+/u)) {
							push(candidate, `${tag.name} ${attrName}`);
						}
					}
				} else if (attributeName === 'srcdoc' || /^on[a-z]+$/u.test(attributeName)) {
					// A srcdoc animation value is a whole document the
					// frame then runs, and an event-handler animation
					// value is script the static markup never shows;
					// neither is a proven local file.
					push(`unproven:smil-${attributeName}`, `${tag.name} ${attrName}`);
				} else if (
					attributeName === 'style' ||
					HTML_CSS_URL_ATTRIBUTES.includes(attributeName) ||
					(tag.name === 'animatecolor' && attributeName === '')
				) {
					for (const candidate of value.split(';')) {
						pushCssReferences(candidate, `${tag.name} ${attributeName}`);
					}
				}
			}
		}
		for (const attrName of HTML_CSS_URL_ATTRIBUTES) {
			if (tag.attrs.has(attrName)) pushCssReferences(tag.attrs.get(attrName), `${tag.name} ${attrName}`);
		}
		for (const attrName of urlAttributes) {
			if (tag.attrs.has(attrName)) push(tag.attrs.get(attrName), `${tag.name} ${attrName}`);
		}
		if (tag.name === 'param') {
			// <object><param name="movie" value="..."> is the
			// plugin-era load reference beside object data, and
			// codebase/filename/pluginurl carry the same load
			// under other names: any param named like a URL
			// attribute is a reference.
			const paramName = (tag.attrs.get('name') ?? '').trim().toLowerCase();
			if (
				HTML_GENERIC_URL_ATTRIBUTES.includes(paramName) ||
				['movie', 'url', 'filename', 'file'].includes(paramName)
			) {
				push(tag.attrs.get('value') ?? '', `param ${paramName}`);
			}
		}
		if (tag.attrs.has('srcset')) {
			for (const candidate of srcsetCandidates(tag.attrs.get('srcset'))) {
				push(candidate, `${tag.name} srcset`);
			}
		}
		if (tag.attrs.has('style')) pushCssReferences(tag.attrs.get('style'), `${tag.name} style`);
		if (tag.name === 'style' && tag.content != null) pushCssReferences(tag.content, 'style element');
		if (
			tag.name === 'script' &&
			scriptTypeEssence(tag.attrs) === 'application/json' &&
			tag.attrs.get('id') === 'fluxer-boot-app-preloads' &&
			tag.content != null
		) {
			let preloads = null;
			try {
				preloads = JSON.parse(tag.content);
			} catch {
				preloads = null;
			}
			if (!Array.isArray(preloads)) {
				references.push({
					reference: '',
					what: 'signed-in preload JSON (not a JSON array)',
					placeholder: false,
					integrity: null,
				});
			} else {
				for (const preload of preloads) {
					push(
						typeof preload?.href === 'string' ? preload.href : '',
						'signed-in preload href',
						false,
						typeof preload?.integrity === 'string' ? preload.integrity : null,
					);
				}
			}
		}
	}
	return references;
}

/**
 * Load references an XML document makes outside its elements:
 * the xml-stylesheet processing instruction (an XSLT/CSS load
 * the tag scan reads as a bogus comment, so a listed SVG/XML
 * document could pull a stylesheet from outside the proven
 * tree) and, in an XSLT stylesheet, literal document('...')
 * XPath loads. PI pseudo-attribute values are entity-decoded
 * like attribute values; a PI inside a comment or CDATA
 * section is text, not a load.
 */
function xmlStylesheetReferences(text) {
	const references = [];
	const visible = text
		.replace(/<!--[\s\S]*?-->/gu, '')
		.replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '');
	for (const match of visible.matchAll(/<\?xml-stylesheet(?=[\t\n\f\r ])([\s\S]*?)\?>/gu)) {
		// Every href pseudo-attribute is a candidate load:
		// with a duplicated href, which one an XML parser
		// honours is parser-defined, so proving only the
		// first would let a second, external href ship
		// unproven behind a listed local one.
		for (const href of match[1].matchAll(
			/(?:^|[\t\n\f\r ])href[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)')/gu,
		)) {
			references.push({
				reference: decodeHtmlEntities(href[1] ?? href[2]),
				what: 'xml-stylesheet href',
				placeholder: false,
				integrity: null,
			});
		}
	}
	return references;
}

function xsltDocumentReferences(tags) {
	const references = [];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const [attrName, attrValue] of tag.attrs) {
			for (const match of attrValue.matchAll(/\bdocument[\t\n\f\r ]*\([\t\n\f\r ]*/gu)) {
				const rest = attrValue.slice(match.index + match[0].length);
				const literal = /^(['"])([^'"]*)\1/u.exec(rest);
				// Only a literal first argument names a file this
				// proof can resolve and hash-check. A computed
				// argument (document(concat(...)), document($uri),
				// document(//uri)) loads whatever the expression
				// yields at runtime, outside the proven tree by
				// construction, so it is an unproven reference.
				references.push({
					reference: literal == null ? 'unproven:document()' : literal[2],
					what: `${tag.name} ${attrName} document()`,
					placeholder: false,
					integrity: null,
				});
			}
		}
	}
	return references;
}

/**
 * A reference that loads its target as a document (navigation,
 * embedding, SMIL retarget, plugin param, xml-stylesheet PI,
 * XSLT include/import/document()): the target's script runs,
 * unlike an image context. xsl:include/import hrefs are
 * stylesheet code loads exactly like the PI target.
 */
function isDocumentContextWhat(what) {
	return /^(?:object|embed|iframe|frame|a|area|form|button|isindex|animate|set|animatecolor|param|xml-stylesheet|xsl:include|xsl:import)\b|^input formaction\b|document\(\)$/u.test(
		what,
	);
}

/**
 * Content sniff for a markup document hiding behind a
 * non-document name (evil.txt, no extension): an object/a
 * navigation to it is served/sniffed as the SVG/HTML/XSLT
 * document it is, script and all, whatever the extension
 * claims. Gzip bytes are a compressed SVG (svgz) whose inner
 * references no scan here can read. Returns 'markup',
 * 'gzip' or null. Content may be a string (build stages) or
 * a Buffer (packaged stages); a .svgz name is gzip by
 * definition even when the bytes arrived as decoded text.
 */
function markupDocumentKind(relative, content) {
	if (/\.svgz$/iu.test(relative)) return 'gzip';
	let head;
	if (typeof content === 'string') {
		head = content.slice(0, 512);
	} else if (content != null && typeof content.subarray === 'function') {
		if (content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b) return 'gzip';
		head = content.subarray(0, 512).toString('utf8');
	} else {
		return null;
	}
	const trimmed = head.replace(/^\uFEFF/u, '').replace(/^[\t\n\f\r ]+/u, '');
	return /^(?:<\?xml[\t\n\f\r ]|<!doctype[\t\n\f\r ]+html[\t\n\f\r >]|<(?:svg|html|math|xsl:stylesheet|xsl:transform)(?=[\t\n\f\r />]))/iu.test(
		trimmed,
	)
		? 'markup'
		: null;
}

/**
 * The only renderer paths the prune/packaging stages may
 * delete from a proven tree (tools/ci classify_renderer_files:
 * on-demand module assets under assets/<module>/<file> and
 * source maps). A listed file missing outside this allowlist
 * is a dropped asset, never a prune; a removed file outside
 * it breaks the prune subset proof.
 */
function isPruneAllowlistedRendererPath(relative) {
	if (/\.map$/iu.test(relative)) return true;
	const match = /^assets\/([a-z][a-z0-9_]{0,63})\/([^/]+)$/u.exec(relative);
	return match != null && match[1] !== 'assets' && match[1] !== 'fluxer_renderer';
}

/**
 * The module-map set proof, identical in the three
 * implementations: module-map.json lists every file in the
 * renderer tree except itself (its own hash cannot list
 * itself) with a matching sha256 — index.html, version.json,
 * wasm, fonts, images and JSON included, not only js/css —
 * and every listed file is present, except prune-allowlisted
 * paths when the caller proves a pruned/packaged tree.
 * Counter relations are asserted, not assumed:
 * verified == present - 1 (module-map itself) and
 * listed == verified + prunedMissing. Returns
 * {problem, verifiedAssetCount, listedAssetCount,
 * prunedMissingAssets}; problem is a named reason or null.
 */
function rendererAssetSetProof(presentHashes, moduleMapAssets, {allowPrunedModuleAssets = false} = {}) {
	const listedPaths = Object.keys(moduleMapAssets);
	const prunedMissingAssets = [];
	let verifiedAssetCount = 0;
	const fail = (problem) => ({
		problem,
		verifiedAssetCount,
		listedAssetCount: listedPaths.length,
		prunedMissingAssets,
	});
	if (moduleMapAssets['module-map.json'] != null) {
		return fail('module-map.json lists itself in assets (its own sha256 cannot be proven from inside itself)');
	}
	for (const [relative, hash] of presentHashes) {
		if (relative === 'module-map.json') continue;
		const listed = moduleMapAssets[relative];
		if (listed == null) {
			return fail(`asset ${relative} is not listed in module-map.json with a matching sha256 (unproven file beside the proven tree)`);
		}
		if (listed !== hash) {
			return fail(`asset ${relative} sha256 does not match module-map.json (stale or swapped file from another build)`);
		}
		verifiedAssetCount += 1;
	}
	for (const relative of listedPaths) {
		if (presentHashes.has(relative)) continue;
		if (allowPrunedModuleAssets && isPruneAllowlistedRendererPath(relative)) {
			prunedMissingAssets.push(relative);
			continue;
		}
		return fail(
			`module-map.json lists ${relative} but the file is missing ` +
				(allowPrunedModuleAssets
					? 'and it is outside the prune allowlist (assets/<module>/<file> and *.map only)'
					: '(listed assets must all be present; only a pruned tree may omit prune-allowlisted paths)'),
		);
	}
	const presentCount = presentHashes.size;
	if (
		verifiedAssetCount !== presentCount - 1 ||
		listedPaths.length !== verifiedAssetCount + prunedMissingAssets.length
	) {
		return fail(
			`renderer proof counters disagree: ${presentCount} files present, ` +
				`${verifiedAssetCount} sha256-verified assets, ${listedPaths.length} listed assets, ` +
				`${prunedMissingAssets.length} prune-allowlisted missing`,
		);
	}
	return {problem: null, verifiedAssetCount, listedAssetCount: listedPaths.length, prunedMissingAssets};
}

/**
 * build.sourceSha is the commit anchor that tells two
 * same-version (especially "dev") renderers apart: the
 * generation stamp must be a full commit SHA and must equal
 * the caller's expected commit exactly. A missing stamp or a
 * missing anchor is a named failure, never a skipped check.
 * Returns a problem string or null.
 */
function rendererSourceShaProblem(build, expectedSourceSha) {
	if (typeof expectedSourceSha !== 'string' || !/^[0-9a-f]{40}$/u.test(expectedSourceSha)) {
		return 'RendererSourceShaAnchorMissingError: cannot be proven without an expectedSourceSha anchor (the full commit SHA the renderer was built from)';
	}
	const stamped = build?.sourceSha;
	if (typeof stamped !== 'string' || !/^[0-9a-f]{40}$/u.test(stamped)) {
		return 'RendererSourceShaMissingError: module-map.json build.sourceSha is missing or not a full commit SHA (a dev renderer without it cannot be told from another dev build)';
	}
	if (stamped !== expectedSourceSha) {
		return `RendererSourceShaMismatchError: module-map.json build.sourceSha ${stamped} does not match the expected commit ${expectedSourceSha}`;
	}
	return null;
}

/**
 * Untransformed lingui macro guard: @lingui/core/macro is a
 * compile-time transform; when the SWC plugin does not run
 * (observed on the windows-11-arm CI runner, 2026.1216.69:
 * every other proof passed and the renderer then rejected at
 * import with the macro runtime error), the bundle carries the
 * macro stub, whose only job is throwing "being executed
 * outside the context of compilation" on first evaluation.
 * That stub text in a shipped .js file is therefore proof the
 * macro transform was missing for that build, however
 * internally consistent module-map.json is. Source maps are
 * excluded: sourcesContent legitimately quotes macro imports.
 * Returns a problem string or null.
 */
const UNTRANSFORMED_MACRO_MARKERS = Object.freeze([
	'being executed outside the context of compilation',
	'@lingui/core/macro',
]);
function untransformedMacroProblem(relative, content) {
	if (!relative.toLowerCase().endsWith('.js')) return null;
	const text = content.toString('utf8');
	for (const marker of UNTRANSFORMED_MACRO_MARKERS) {
		if (text.includes(marker)) {
			return (
				`RendererUntransformedMacroError: ${relative} carries ${JSON.stringify(marker)}, ` +
				'the untransformed @lingui/core/macro runtime stub; the lingui SWC macro transform ' +
				'did not run for this build, so the renderer would reject at import. ' +
				'Rebuild the renderer where the macro transform runs (shared x64 renderer) instead of shipping it.'
			);
		}
	}
	return null;
}

/**
 * The version anchor must be a plain version token: whitespace,
 * path separators and control characters can never equal a
 * stamped renderer version and would smuggle a path into
 * artifact names and metadata.
 */
function rendererVersionAnchorProblem(expectedVersion) {
	if (typeof expectedVersion !== 'string' || expectedVersion === '') return 'missing';
	if (/[\s/\\:\u0000-\u001f]/u.test(expectedVersion) || expectedVersion === '.' || expectedVersion === '..') {
		return 'not a plain version token';
	}
	return null;
}

/** Named packaging failure: the name is part of the message so logs name it too. */
function rendererProofError(name, message) {
	const error = new Error(`${name}: ${message}`);
	error.name = name;
	return error;
}

/**
 * The renderer version anchor is mandatory at packaging time.
 * Omitting it used to mean "no version check", so an existing
 * unpacked folder carrying a previous release's renderer (which
 * is internally consistent) packaged cleanly. Callers pass
 * BUILD_VERSION, or "dev" when the build had none (the stamp
 * the renderer build applies without BUILD_VERSION).
 */
function assertRendererVersionAnchor(expectedRendererVersion, where) {
	if (rendererVersionAnchorProblem(expectedRendererVersion) != null) {
		throw rendererProofError(
			'RendererVersionAnchorMissingError',
			`${where} cannot be proven without an expectedRendererVersion anchor (BUILD_VERSION, or "dev" without it). ` +
				'Refusing to package a renderer verified only against its own version.json/module-map.json agreement.',
		);
	}
}

/**
 * The same positive desktop-renderer proof the build stage runs
 * (verifyRendererDist / verifyDesktopRendererOutput), applied to
 * the renderer files as packaged: required proof files, no
 * service worker at any depth, desktop boot-state meta (not the
 * web app-shell meta), module-map build.desktopRenderer=true on
 * the stable channel, version.json == module-map version ==
 * expectedRendererVersion (the external BUILD_VERSION anchor),
 * every script entry index.html references exists under assets/
 * with a sha256 matching module-map.json, and every js/css file
 * present under assets/ is listed there with a matching sha256
 * (no stale or swapped chunk). `files` maps renderer-relative
 * POSIX paths to their bytes, wherever they were read from
 * (unpacked folder, asar, or ZIP entries).
 */
function verifyRendererFileMap(
	files,
	expectedRendererVersion,
	where,
	{expectedSourceSha, allowPrunedModuleAssets = false} = {},
) {
	assertRendererVersionAnchor(expectedRendererVersion, where);
	for (const [relative, content] of files) {
		const macroProblem = untransformedMacroProblem(relative, content);
		if (macroProblem != null) {
			throw rendererProofError('RendererUntransformedMacroError', `${where}: ${macroProblem}`);
		}
	}
	for (const relative of files.keys()) {
		const problem = rendererPathProblem(relative);
		if (problem != null || relative.startsWith('/')) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} entry ${JSON.stringify(relative)} has a ${problem ?? 'absolute path'} (layout would change on Windows).`,
			);
		}
	}
	const caseDuplicate = rendererCaseDuplicate([...files.keys()]);
	if (caseDuplicate != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} entries ${caseDuplicate[0]} and ${caseDuplicate[1]} differ only by case (they collide on Windows/macOS filesystems).`,
		);
	}
	for (const entry of ['index.html', 'version.json', 'module-map.json']) {
		const content = files.get(entry);
		if (content == null || content.length === 0) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`${where} is missing ${entry} (non-empty file required); the packaged renderer is not proven.`,
			);
		}
	}
	if (![...files.keys()].some((relative) => relative.startsWith('assets/'))) {
		throw rendererProofError(
			'RendererOutputIncompleteError',
			`${where} is missing assets/ entries; the packaged renderer is not proven.`,
		);
	}
	const serviceWorkers = [...files.keys()].filter((relative) =>
		FORBIDDEN_RENDERER_ENTRIES.includes(relative.split('/').at(-1).toLowerCase()),
	);
	if (serviceWorkers.length > 0) {
		throw rendererProofError(
			'RendererServiceWorkerPresentError',
			`the packaged desktop renderer must not contain a service worker, found ${serviceWorkers.sort().join(', ')} in ${where}.`,
		);
	}
	const indexHtml = files.get('index.html').toString('utf8');
	const indexTags = scanHtmlTags(indexHtml);
	for (const problem of [...rendererHtmlProblems(indexTags), ...shellIndexFormProblems(indexTags)]) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: ${problem}.`,
		);
	}
	const metaTags = indexTags.filter((tag) => tag.name === 'meta' && !tag.fullyInert).map((tag) => tag.attrs);
	const hasMeta = (name) => metaTags.some((attrs) => attrs.get('name')?.trim().toLowerCase() === name);
	if (metaTags.some((attrs) => attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh')) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: index.html carries a meta refresh redirect.`,
		);
	}
	for (const attrs of indexTags.filter((tag) => tag.name === 'base' && !tag.fullyInert).map((tag) => tag.attrs)) {
		const href = attrs.get('href') ?? '';
		if (!['', '/', './', '#'].includes(href)) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: index.html <base href=${JSON.stringify(href)}> would redirect relative asset loads.`,
			);
		}
	}
	if (hasMeta(WEB_RENDERER_META_NAME)) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: index.html carries the web app-shell meta "${WEB_RENDERER_META_NAME}".`,
		);
	}
	const bootMetaProblem = desktopBootMetaProblem(indexTags, indexHtml);
	if (bootMetaProblem != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: ${bootMetaProblem}.`,
		);
	}
	let version;
	try {
		version = JSON.parse(files.get('version.json').toString('utf8')).version;
	} catch {
		version = undefined;
	}
	if (typeof version !== 'string' || version === '') {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: version.json does not carry a non-empty version string.`,
		);
	}
	let moduleMap;
	try {
		moduleMap = JSON.parse(files.get('module-map.json').toString('utf8'));
	} catch {
		moduleMap = null;
	}
	if (moduleMap == null || typeof moduleMap !== 'object' || Array.isArray(moduleMap)) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: module-map.json is not a JSON object.`,
		);
	}
	if (moduleMap.build?.desktopRenderer !== true) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: module-map.json does not record build.desktopRenderer=true.`,
		);
	}
	if (moduleMap.build?.channel !== 'stable') {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: module-map.json build channel is ${JSON.stringify(moduleMap.build?.channel)}, not "stable".`,
		);
	}
	if (moduleMap.build?.version !== version) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: module-map.json build version ${JSON.stringify(moduleMap.build?.version)} does not match version.json ${JSON.stringify(version)} (proof files from different builds).`,
		);
	}
	if (version !== expectedRendererVersion) {
		throw rendererProofError(
			'RendererVersionMismatchError',
			`${where} reports version ${JSON.stringify(version)}, but this package is built for ${JSON.stringify(expectedRendererVersion)} (BUILD_VERSION). ` +
				'Refusing to ship a renderer built for a different version: rebuild the renderer and shell with the same BUILD_VERSION, or set BUILD_VERSION to the renderer version.',
		);
	}
	const sourceShaProblem = rendererSourceShaProblem(moduleMap.build, expectedSourceSha);
	if (sourceShaProblem != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: ${sourceShaProblem}.`,
		);
	}
	const moduleMapAssets =
		moduleMap.assets != null && typeof moduleMap.assets === 'object' && !Array.isArray(moduleMap.assets)
			? moduleMap.assets
			: {};
	for (const assetPath of Object.keys(moduleMapAssets)) {
		const problem = rendererPathProblem(assetPath);
		if (problem != null || assetPath.startsWith('/')) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} module-map.json asset key ${JSON.stringify(assetPath)} has a ${problem ?? 'absolute path'}.`,
			);
		}
	}
	const assetCaseDuplicate = rendererCaseDuplicate(Object.keys(moduleMapAssets));
	if (assetCaseDuplicate != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} module-map.json asset keys ${assetCaseDuplicate[0]} and ${assetCaseDuplicate[1]} differ only by case.`,
		);
	}
	for (const [assetPath, assetHash] of Object.entries(moduleMapAssets)) {
		if (typeof assetHash !== 'string' || !/^[0-9a-f]{64}$/u.test(assetHash)) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} module-map.json asset ${assetPath} does not carry a sha256 hash.`,
			);
		}
	}
	if (moduleMap.modules != null) {
		if (typeof moduleMap.modules !== 'object' || Array.isArray(moduleMap.modules)) {
			throw rendererProofError('RendererNotDesktopError', `${where} module-map.json modules is not an object.`);
		}
		for (const [moduleName, moduleEntry] of Object.entries(moduleMap.modules)) {
			const moduleFiles = moduleEntry?.files;
			if (moduleFiles == null) continue;
			if (!Array.isArray(moduleFiles) || moduleFiles.some((file) => typeof file !== 'string' || moduleMapAssets[file] == null)) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} module-map.json module ${moduleName} lists files outside its hashed assets.`,
				);
			}
		}
		if (moduleMap.packages != null) {
			if (typeof moduleMap.packages !== 'object' || Array.isArray(moduleMap.packages)) {
				throw rendererProofError('RendererNotDesktopError', `${where} module-map.json packages is not an object.`);
			}
			for (const [packageName, moduleName] of Object.entries(moduleMap.packages)) {
				if (typeof moduleName !== 'string' || moduleMap.modules[moduleName] == null) {
					throw rendererProofError(
						'RendererNotDesktopError',
						`${where} module-map.json package ${packageName} points at a missing module.`,
					);
				}
			}
		}
	}
	const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');
	const scriptTags = indexTags.filter((tag) => tag.name === 'script' && tag.attrs.has('src') && !tag.fullyInert);
	const scriptSources = scriptTags.map((tag) => tag.attrs.get('src'));
	if (scriptSources.length === 0) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: index.html references no script entry.`,
		);
	}
	const entryScripts = [];
	for (const tag of scriptTags) {
		const source = tag.attrs.get('src');
		const relative = localReferencePath(source);
		if (relative == null || !relative.startsWith('assets/') || !relative.endsWith('.js')) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: index.html script entry ${JSON.stringify(source)} is not a local assets/*.js file.`,
			);
		}
		const content = files.get(relative);
		if (content == null || content.length === 0) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`${where} is missing ${relative} (script entry referenced by index.html).`,
			);
		}
		if (moduleMapAssets[relative] !== sha256Hex(content)) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: script entry ${relative} sha256 does not match module-map.json (swapped or stale entry).`,
			);
		}
		const scriptIntegrityProblem = integrityProblem(content, tag.attrs.get('integrity') ?? null);
		if (scriptIntegrityProblem != null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: script entry ${relative} ${scriptIntegrityProblem}.`,
			);
		}
		if (isExecutableScriptTag(tag) && !tag.proofInert) entryScripts.push(relative);
	}
	if (entryScripts.length === 0) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: index.html references no executable script entry.`,
		);
	}
	const linkedAssets = [];
	const checkLocalReference = (reference, what, integrity = null) => {
		if (isInertDataReference(reference, what)) return;
		const relative = localReferencePath(reference);
		if (relative == null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: index.html ${what} ${JSON.stringify(reference)} is not a local renderer file.`,
			);
		}
		const content = files.get(relative);
		if (content == null || content.length === 0) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`${where} is missing ${relative} (${what} referenced by index.html).`,
			);
		}
		if (moduleMapAssets[relative] == null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target).`,
			);
		}
		if (moduleMapAssets[relative] !== sha256Hex(content)) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset).`,
			);
		}
		if (isDocumentContextWhat(what) && markupDocumentKind(relative, content) === 'gzip') {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${what} ${relative} is a compressed SVG document whose inner references cannot be proven.`,
			);
		}
		const referenceIntegrityProblem = integrityProblem(content, integrity);
		if (referenceIntegrityProblem != null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${what} ${relative} ${referenceIntegrityProblem}.`,
			);
		}
		linkedAssets.push(relative);
	};
	for (const {reference, what, placeholder, integrity} of htmlLoadReferences(indexTags)) {
		if (placeholder) continue;
		checkLocalReference(reference, what, integrity);
	}
	// A listed extra HTML document is proven bytes, but its own
	// load references are not: an external script inside it
	// loads outside the proven tree exactly like one in
	// index.html, and its relative references resolve against
	// its own directory, not the renderer root. An SVG/XML/XSLT
	// document is the same hole one type over: listed bytes
	// whose <image>/<script href>/style references,
	// xml-stylesheet PI or document() loads were never scanned
	// (in an object/iframe document context its script runs).
	// HTML structural problems stay HTML-only: a listed SVG's
	// inline script/handlers are proven code like a listed
	// chunk, and an unlisted icon's are inert in image context;
	// only its load references must stay inside the tree.
	for (const [extraRelative, extraContent] of files) {
		if (extraRelative === 'index.html') continue;
		const extraIsHtml = /\.(?:html?|xhtml|shtml)$/iu.test(extraRelative);
		const extraIsXml = /\.(?:svg|xml|xsl|xslt)$/iu.test(extraRelative);
		const extraIsMarkup = markupDocumentKind(extraRelative, extraContent) === 'markup';
		if (!extraIsHtml && !extraIsXml && !extraIsMarkup) continue;
		const extraTags = scanHtmlTags(extraContent.toString('utf8'));
		for (const problem of extraIsHtml ? rendererHtmlProblems(extraTags) : []) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${extraRelative}: ${problem}.`,
			);
		}
		for (const tag of extraTags) {
			if (tag.fullyInert) continue;
			if (
				tag.name === 'meta' &&
				tag.attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh'
			) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${extraRelative} carries a meta refresh redirect.`,
				);
			}
			if (tag.name === 'base' && !['', '/', './', '#'].includes(tag.attrs.get('href') ?? '')) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${extraRelative} <base> would redirect relative asset loads.`,
				);
			}
		}
		// htmlLoadReferences leaves script src to the entry proof;
		// an extra document's script entries are references too.
		const extraReferences = [
			...htmlLoadReferences(extraTags),
			...extraTags
				.filter((tag) => tag.name === 'script' && !tag.fullyInert && (tag.attrs.get('src') ?? '') !== '')
				.map((tag) => ({
					reference: tag.attrs.get('src'),
					what: 'script src',
					placeholder: false,
					integrity: tag.attrs.get('integrity') ?? null,
				})),
			...(extraIsXml || extraIsMarkup || /\.xhtml$/iu.test(extraRelative)
				? xmlStylesheetReferences(extraContent.toString('utf8'))
				: []),
			...(extraIsXml || extraIsMarkup || /\.xhtml$/iu.test(extraRelative)
				? xsltDocumentReferences(extraTags)
				: []),
		];
		for (const {reference, what, placeholder, integrity} of extraReferences) {
			if (placeholder) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${extraRelative} ${what} carries a shell placeholder only index.html substitutes.`,
				);
			}
			if (isInertDataReference(reference, what)) continue;
			// resolveCssReference treats data: SVG as inert CSS
			// image context; in a document context it is not.
			const relative = /^data:/iu.test(reference.trim())
				? null
				: resolveCssReference(reference, extraRelative);
			if (relative === '') continue;
			if (relative == null) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${extraRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file.`,
				);
			}
			const content = files.get(relative);
			if (content == null || content.length === 0) {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`${where} is missing ${relative} (${what} referenced by ${extraRelative}).`,
				);
			}
			if (moduleMapAssets[relative] == null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target).`,
			);
		}
		if (moduleMapAssets[relative] !== sha256Hex(content)) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset).`,
				);
			}
			if (isDocumentContextWhat(what) && markupDocumentKind(relative, content) === 'gzip') {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${what} ${relative} is a compressed SVG document whose inner references cannot be proven.`,
				);
			}
			const extraIntegrityProblem = integrityProblem(content, integrity);
			if (extraIntegrityProblem != null) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${what} ${relative} ${extraIntegrityProblem}.`,
				);
			}
			linkedAssets.push(relative);
		}
	}
	// The linked stylesheets' own reference closure: an
	// @import/url() inside a proven CSS file loads outside the
	// tree exactly like one in index.html style.
	let cssReferenceCount = 0;
	for (const [cssRelative, cssContent] of files) {
		if (!/\.css$/iu.test(cssRelative)) continue;
		for (const {reference, what} of cssReferences(cssContent.toString('utf8'))) {
			const relative = resolveCssReference(reference, cssRelative);
			if (relative === '') continue;
			cssReferenceCount += 1;
			if (relative == null) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${cssRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file.`,
				);
			}
			const content = files.get(relative);
			if (content == null || content.length === 0) {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`${where} is missing ${relative} (${what} referenced by ${cssRelative}).`,
				);
			}
			if (moduleMapAssets[relative] == null) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${cssRelative} ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven CSS reference target).`,
				);
			}
			if (moduleMapAssets[relative] !== sha256Hex(content)) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`${where} is not proven to be the desktop renderer: ${cssRelative} ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset).`,
				);
			}
			linkedAssets.push(relative);
		}
	}
	const fileHashes = {};
	const digest = createHash('sha256');
	const digestWithoutSourceMaps = createHash('sha256');
	for (const relative of [...files.keys()].sort()) {
		const content = files.get(relative);
		const hash = sha256Hex(content);
		fileHashes[relative] = hash;
		const line = `${relative}\0${content.length}\0${hash}\0`;
		digest.update(line);
		if (!relative.endsWith('.map')) digestWithoutSourceMaps.update(line);
	}
	const setProof = rendererAssetSetProof(new Map(Object.entries(fileHashes)), moduleMapAssets, {
		allowPrunedModuleAssets,
	});
	if (setProof.problem != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} is not proven to be the desktop renderer: ${setProof.problem}.`,
		);
	}
	const verifiedAssetCount = setProof.verifiedAssetCount;
	for (const relative of [...entryScripts, ...linkedAssets]) {
		if (moduleMapAssets[relative] == null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} is not proven to be the desktop renderer: renderer proof counters disagree: entry/linked asset ${relative} is not a listed asset.`,
			);
		}
	}
	return Object.freeze({
		version,
		sourceSha: moduleMap.build.sourceSha,
		listedAssetCount: setProof.listedAssetCount,
		prunedMissingCount: setProof.prunedMissingAssets.length,
		prunedMissingAssets: Object.freeze([...setProof.prunedMissingAssets]),
		digest: digest.digest('hex'),
		digestWithoutSourceMaps: digestWithoutSourceMaps.digest('hex'),
		entryScripts: Object.freeze(entryScripts),
		linkedAssets: Object.freeze(linkedAssets),
		verifiedAssetCount,
		cssReferenceCount,
		fileHashes: Object.freeze(fileHashes),
		fileCount: files.size,
	});
}

/** Verify an asar entry's recorded integrity hash, when present. */
function verifyAsarEntryIntegrity(entry, content, entryName, where) {
	if (entry.integrity == null) return;
	const integrity = entry.integrity;
	let blocksProblem = false;
	if (integrity != null && typeof integrity === 'object' && integrity.blocks != null) {
		// Electron validates per-block hashes too: a whole-file
		// hash that matches beside wrong block hashes is a file
		// the app refuses while the proof accepts it.
		const blockSize = integrity.blockSize;
		if (!Number.isSafeInteger(blockSize) || blockSize <= 0 || !Array.isArray(integrity.blocks)) {
			blocksProblem = true;
		} else {
			const expectedBlocks = Math.max(1, Math.ceil(content.length / blockSize));
			blocksProblem =
				integrity.blocks.length !== expectedBlocks ||
				integrity.blocks.some(
					(block, index) =>
						typeof block !== 'string' ||
						createHash('sha256')
							.update(content.subarray(index * blockSize, (index + 1) * blockSize))
							.digest('hex') !== block,
				);
		}
	}
	if (
		typeof integrity !== 'object' ||
		integrity.algorithm !== 'SHA256' ||
		typeof integrity.hash !== 'string' ||
		!/^[0-9a-f]{64}$/u.test(integrity.hash) ||
		createHash('sha256').update(content).digest('hex') !== integrity.hash ||
		blocksProblem
	) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} file ${entryName} does not match the integrity hash app.asar records for it (asar and unpacked tree are from different builds).`,
		);
	}
}

/**
 * Renderer-relative path for an asar entry, null when the entry
 * is outside the renderer, and a named failure for a case
 * variant of the renderer prefix (Dist/Renderer/... collides
 * with dist/renderer on Windows/macOS and must not hide a
 * second renderer tree beside the proven one).
 */
function rendererAsarEntryRelative(entryName, where) {
	if (entryName.startsWith(RENDERER_ASAR_PREFIX)) return entryName.slice(RENDERER_ASAR_PREFIX.length);
	if (
		entryName.toLowerCase().startsWith(RENDERER_ASAR_PREFIX) ||
		entryName.toLowerCase() === RENDERER_ASAR_PREFIX.slice(0, -1)
	) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} entry ${entryName} is a case variant of the renderer directory (it collides with dist/renderer on Windows/macOS filesystems).`,
		);
	}
	return null;
}

/**
 * Renderer files as packaged in a resources directory: the asar
 * listing and the unpacked tree must be the same tree.
 * electron-builder unpacks dist/renderer/** and the shell
 * serves the unpacked directory when it exists, so a renderer
 * entry that is only packed in the asar (or only present
 * unpacked) is a tree the proof merged but the app never sees:
 * every renderer entry must be marked unpacked, present on
 * disk with the asar-recorded size (and integrity hash, when
 * recorded), and every file actually present under
 * app.asar.unpacked/dist/renderer must be one of those entries —
 * a stale extra chunk sitting next to the proven tree fails.
 */
function packagedRendererFileMap(resourcesDir) {
	const asarPath = path.join(resourcesDir, 'app.asar');
	// A symlinked app.asar / app.asar.unpacked ancestor would
	// let the proven bytes live outside the package and change
	// after verification; the leaf checks below cannot see it.
	for (const ancestor of [
		resourcesDir,
		asarPath,
		path.join(resourcesDir, 'app.asar.unpacked'),
		path.join(resourcesDir, 'app.asar.unpacked', 'dist'),
		path.join(resourcesDir, 'app.asar.unpacked', 'dist', 'renderer'),
	]) {
		let stat;
		try {
			stat = fs.lstatSync(ancestor);
		} catch {
			continue;
		}
		if (stat.isSymbolicLink()) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`packaged renderer path is a symlink whose target could change after verification: ${ancestor}`,
			);
		}
	}
	const {entries} = readAsarEntriesSync(asarPath);
	const files = new Map();
	for (const [entryName, entry] of entries) {
		const relative = rendererAsarEntryRelative(entryName, `packaged renderer in ${asarPath}`);
		if (relative == null) continue;
		if (relative === '' || rendererPathProblem(relative) != null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`packaged renderer entry ${entryName} in ${asarPath} escapes the renderer directory.`,
			);
		}
		if (entry.link != null) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`packaged renderer file ${entryName} is an asar link entry (${entry.link}), not the proven bytes.`,
			);
		}
		if (!entry.unpacked) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`packaged renderer file ${entryName} is packed in app.asar but not unpacked: the shell serves app.asar.unpacked/dist/renderer, so the proven tree and the served tree would differ.`,
			);
		}
		{
			const unpackedPath = path.join(resourcesDir, 'app.asar.unpacked', ...entryName.split('/'));
			let content;
			try {
				const stat = fs.lstatSync(unpackedPath);
				if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
					throw rendererProofError(
						'RendererOutputIncompleteError',
						`packaged renderer file ${entryName} is not a regular file: ${unpackedPath}`,
					);
				}
				content = fs.readFileSync(unpackedPath);
			} catch (error) {
				if (error?.name === 'RendererOutputIncompleteError') throw error;
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`packaged renderer file ${entryName} is marked unpacked in app.asar but is missing: ${unpackedPath}`,
				);
			}
			if (!Number.isSafeInteger(entry.size) || entry.size < 0 || content.length !== entry.size) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`packaged renderer file ${entryName} is ${content.length} bytes on disk but app.asar records ${entry.size} (asar and unpacked tree are from different builds).`,
				);
			}
			verifyAsarEntryIntegrity(entry, content, entryName, 'packaged renderer');
			files.set(relative, content);
		}
	}
	const unpackedRendererDir = path.join(resourcesDir, 'app.asar.unpacked', 'dist', 'renderer');
	if (fs.existsSync(unpackedRendererDir)) {
		const directories = [];
		const walk = (dir, prefix) => {
			for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
				const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
				const full = path.join(dir, entry.name);
				if (entry.isSymbolicLink()) {
					throw rendererProofError(
						'RendererOutputIncompleteError',
						`packaged renderer contains a symlink entry whose target could change after verification: ${full}`,
					);
				}
				if (entry.isDirectory()) {
					directories.push(relative);
					walk(full, relative);
				} else if (!entry.isFile() || !files.has(relative)) {
					throw rendererProofError(
						'RendererNotDesktopError',
						`packaged renderer contains ${relative} under app.asar.unpacked/dist/renderer but app.asar does not list it (stale file beside the proven renderer tree).`,
					);
				}
			}
		};
		walk(unpackedRendererDir, '');
		for (const directory of directories) {
			const problem = rendererPathProblem(directory);
			if (problem != null || FORBIDDEN_RENDERER_ENTRIES.includes(directory.split('/').at(-1).toLowerCase())) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`packaged renderer directory ${directory} under app.asar.unpacked/dist/renderer is not part of the proven renderer tree.`,
				);
			}
		}
		const directoryDuplicate = rendererCaseDuplicate([...directories, ...files.keys()]);
		if (directoryDuplicate != null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`packaged renderer entries ${directoryDuplicate[0]} and ${directoryDuplicate[1]} differ only by case (they collide on Windows/macOS filesystems).`,
			);
		}
	}
	return files;
}

/** Re-prove the renderer inside a packaged app against the BUILD_VERSION anchor. */
function verifyPackagedRenderer(
	resourcesDir,
	{expectedRendererVersion, expectedSourceSha, allowPrunedModuleAssets = true} = {},
) {
	const where = `packaged renderer in ${resourcesDir}`;
	assertRendererVersionAnchor(expectedRendererVersion, where);
	// A packaged renderer may legitimately be the pruned
	// tree: listed files missing only inside the prune
	// allowlist, everything present listed and hash-exact.
	return verifyRendererFileMap(packagedRendererFileMap(resourcesDir), expectedRendererVersion, where, {
		expectedSourceSha,
		allowPrunedModuleAssets,
	});
}

/**
 * Prove a renderer directory on disk (the electron-builder
 * beforePack source, dist/renderer) with the same file-map
 * proof. Symlinks anywhere in the tree fail: their target
 * could change between this proof and the copy into the
 * package. afterPack re-proves the packaged bytes, so the
 * two proofs together close the build->package swap window
 * for everything except a same-version, hash-consistent
 * replacement, which is by definition the proven renderer.
 */
function verifyRendererDirectory(
	rendererDir,
	{expectedRendererVersion, expectedSourceSha, allowPrunedModuleAssets = true} = {},
) {
	const where = `renderer directory ${rendererDir}`;
	assertRendererVersionAnchor(expectedRendererVersion, where);
	let rootStat;
	try {
		rootStat = fs.lstatSync(rendererDir);
	} catch {
		throw rendererProofError(
			'RendererOutputIncompleteError',
			`${where} is missing; build the desktop renderer first.`,
		);
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw rendererProofError(
			'RendererOutputIncompleteError',
			`${where} is not a real directory (symlink or file).`,
		);
	}
	const files = new Map();
	const directories = [];
	const walk = (dir, prefix) => {
		for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`${where} contains a symlink entry whose target could change after verification: ${full}`,
				);
			}
			if (entry.isDirectory()) {
				directories.push(relative);
				walk(full, relative);
			} else if (entry.isFile()) {
				if (fs.lstatSync(full).nlink > 1) {
					throw rendererProofError(
						'RendererOutputIncompleteError',
						`${where} contains a hardlink entry whose other link could change the proven bytes: ${full}`,
					);
				}
				files.set(relative, fs.readFileSync(full));
			} else {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`${where} contains a non-regular entry: ${full}`,
				);
			}
		}
	};
	walk(rendererDir, '');
	for (const directory of directories) {
		const problem = rendererPathProblem(directory);
		if (problem != null || FORBIDDEN_RENDERER_ENTRIES.includes(directory.split('/').at(-1).toLowerCase())) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`${where} directory ${directory} is not part of a desktop renderer tree.`,
			);
		}
	}
	const directoryDuplicate = rendererCaseDuplicate([...directories, ...files.keys()]);
	if (directoryDuplicate != null) {
		throw rendererProofError(
			'RendererNotDesktopError',
			`${where} entries ${directoryDuplicate[0]} and ${directoryDuplicate[1]} differ only by case (they collide on Windows/macOS filesystems).`,
		);
	}
	return verifyRendererFileMap(files, expectedRendererVersion, where, {
		expectedSourceSha,
		allowPrunedModuleAssets,
	});
}

/**
 * Renderer files as shipped in the portable ZIP: app.asar is a
 * ZIP entry, its unpacked renderer files are sibling ZIP
 * entries. Extra unpacked renderer entries the asar does not
 * list, and symlink entries, fail the same way as on disk.
 */
function zipRendererFileMap(zipPath, entries, byName, prefix, resourcesRel) {
	const asarEntryName = `${prefix}${resourcesRel}/app.asar`;
	const asarEntry = byName.get(asarEntryName);
	if (asarEntry == null) {
		throw rendererProofError(
			'RendererOutputIncompleteError',
			`portable ZIP is missing ${asarEntryName}; the packaged renderer is not proven.`,
		);
	}
	const {entries: asarEntries} = parseAsarEntries(
		readZipEntry(zipPath, asarEntry),
		`${asarEntryName} in ${zipPath}`,
	);
	const unpackedPrefix = `${prefix}${resourcesRel}/app.asar.unpacked/${RENDERER_ASAR_PREFIX}`;
	const files = new Map();
	for (const [entryName, entry] of asarEntries) {
		const relative = rendererAsarEntryRelative(entryName, `packaged renderer in ${asarEntryName}`);
		if (relative == null) continue;
		if (relative === '' || rendererPathProblem(relative) != null) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`packaged renderer entry ${entryName} in ${asarEntryName} escapes the renderer directory.`,
			);
		}
		if (entry.link != null) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`packaged renderer file ${entryName} is an asar link entry (${entry.link}), not the proven bytes.`,
			);
		}
		if (!entry.unpacked) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`packaged renderer file ${entryName} is packed in app.asar but not unpacked in the portable ZIP: the shell serves app.asar.unpacked/dist/renderer, so the proven tree and the served tree would differ.`,
			);
		}
		{
			const zipEntry = byName.get(`${unpackedPrefix}${relative}`);
			if (zipEntry == null) {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`packaged renderer file ${entryName} is marked unpacked in app.asar but ${unpackedPrefix}${relative} is missing from the portable ZIP.`,
				);
			}
			if (((zipEntry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
				throw rendererProofError(
					'RendererOutputIncompleteError',
					`packaged renderer file ${unpackedPrefix}${relative} is a symlink entry in the portable ZIP.`,
				);
			}
			const content = readZipEntry(zipPath, zipEntry);
			if (!Number.isSafeInteger(entry.size) || entry.size < 0 || content.length !== entry.size) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`packaged renderer file ${entryName} is ${content.length} bytes in the portable ZIP but app.asar records ${entry.size} (asar and unpacked tree are from different builds).`,
				);
			}
			verifyAsarEntryIntegrity(entry, content, entryName, 'packaged renderer in portable ZIP');
			files.set(relative, content);
		}
	}
	for (const entry of entries) {
		if (!entry.name.startsWith(unpackedPrefix)) continue;
		if (entry.name.endsWith('/')) {
			const directory = entry.name.slice(unpackedPrefix.length, -1);
			if (
				directory !== '' &&
				(rendererPathProblem(directory) != null ||
					FORBIDDEN_RENDERER_ENTRIES.includes(directory.split('/').at(-1).toLowerCase()))
			) {
				throw rendererProofError(
					'RendererNotDesktopError',
					`portable ZIP contains renderer directory ${entry.name} that is not part of the proven renderer tree.`,
				);
			}
			continue;
		}
		const relative = entry.name.slice(unpackedPrefix.length);
		if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
			throw rendererProofError(
				'RendererOutputIncompleteError',
				`packaged renderer file ${entry.name} is a symlink entry in the portable ZIP.`,
			);
		}
		if (!files.has(relative)) {
			throw rendererProofError(
				'RendererNotDesktopError',
				`portable ZIP contains ${entry.name} but app.asar does not list dist/renderer/${relative} (stale file beside the proven renderer tree).`,
			);
		}
	}
	return files;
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


// --- Packaged shell proof (same version anchor as the renderer) ---

// The main/preload/engine bundles build.mjs emits into dist/.
// A package whose renderer proves itself but whose shell is
// missing (shared-assets output packaged directly, an
// interrupted build) or stale (main built for another
// BUILD_VERSION beside a fresh renderer) must fail by name
// here, not boot to a blank window or report a mixed version.
const REQUIRED_SHELL_ASAR_ENTRIES = Object.freeze([
	'package.json',
	'dist/build-info.json',
	'dist/main/index.js',
	'dist/main/Bootstrap.js',
	'dist/main/MainApp.js',
	'dist/preload/index.cjs',
	'dist/preload/legacy-harvest.cjs',
	'dist/preload/region-select.cjs',
	'dist/preload/splash.cjs',
	'dist/engine/AccountEngine.cjs',
	'dist/engine/FavoritesCopier.cjs',
	'dist/splash/index.html',
	'dist/splash/index.css',
	'dist/splash/symbol.svg',
	'dist/splash/fonts/FluxerSans-Medium.woff2',
	'dist/splash/fonts/FluxerSans-Regular.woff2',
]);

function verifyShellAsarEntries(entries, readEntry, expectedRendererVersion, where) {
	assertRendererVersionAnchor(expectedRendererVersion, where);
	const contents = new Map();
	for (const entryName of REQUIRED_SHELL_ASAR_ENTRIES) {
		const entry = entries.get(entryName);
		if (entry == null) {
			throw rendererProofError(
				'PackagedShellIncompleteError',
				`${where} is missing ${entryName} in app.asar; the shell bundle is incomplete (a shared-assets renderer alone is not a packageable app).`,
			);
		}
		if (entry.link != null) {
			throw rendererProofError(
				'PackagedShellIncompleteError',
				`${where} shell file ${entryName} is an asar link entry (${entry.link}), not the proven bytes.`,
			);
		}
		const content = readEntry(entryName, entry);
		if (content == null || content.length === 0) {
			throw rendererProofError(
				'PackagedShellIncompleteError',
				`${where} shell file ${entryName} in app.asar is empty.`,
			);
		}
		verifyAsarEntryIntegrity(entry, content, entryName, where);
		contents.set(entryName, content);
	}
	let packageJson;
	try {
		packageJson = JSON.parse(contents.get('package.json').toString('utf8'));
	} catch {
		packageJson = null;
	}
	if (packageJson?.main !== 'dist/main/index.js') {
		throw rendererProofError(
			'PackagedShellIncompleteError',
			`${where} package.json main is ${JSON.stringify(packageJson?.main)}, not dist/main/index.js.`,
		);
	}
	// electron-builder stamps extraMetadata.version from
	// BUILD_VERSION; a development shell (anchor "dev") keeps
	// the source package.json version. Anything else is a shell
	// built for a different release than its renderer.
	const expectedPackageVersions = expectedRendererVersion === 'dev' ? ['0.0.0', 'dev'] : [expectedRendererVersion];
	if (!expectedPackageVersions.includes(packageJson.version)) {
		throw rendererProofError(
			'PackagedShellVersionMismatchError',
			`${where} shell package.json version ${JSON.stringify(packageJson.version)} does not match the renderer version anchor ${JSON.stringify(expectedRendererVersion)} (BUILD_VERSION): a stale shell must not ship beside a fresh renderer.`,
		);
	}
	let buildInfo;
	try {
		buildInfo = JSON.parse(contents.get('dist/build-info.json').toString('utf8'));
	} catch {
		buildInfo = null;
	}
	const expectedBuildVersions = expectedRendererVersion === 'dev' ? ['', 'dev'] : [expectedRendererVersion];
	if (buildInfo == null || !expectedBuildVersions.includes(buildInfo.buildVersion)) {
		throw rendererProofError(
			'PackagedShellVersionMismatchError',
			`${where} dist/build-info.json buildVersion ${JSON.stringify(buildInfo?.buildVersion)} does not match the renderer version anchor ${JSON.stringify(expectedRendererVersion)} (BUILD_VERSION): the main bundle and renderer come from different builds.`,
		);
	}
	if (buildInfo.buildChannel !== 'stable') {
		throw rendererProofError(
			'PackagedShellVersionMismatchError',
			`${where} dist/build-info.json buildChannel is ${JSON.stringify(buildInfo.buildChannel)}, not "stable".`,
		);
	}
	// Whole shell-tree proof: every dist/ file outside the
	// renderer (main chunks, splash assets, preload, engine)
	// plus package.json, digested with the same definition as
	// the renderer tree. Required-entry presence alone would
	// ship a shell whose hashed main chunk was dropped or
	// swapped between stages; the digest chains
	// beforePack -> afterPack and input -> stage -> ZIP, and
	// the relative-import closure below proves the entries
	// that ship can actually load their chunks from app.asar.
	// Source maps are excluded: electron-builder and
	// package-portable strip them, exactly as for the renderer.
	const shellTreeNames = [...entries.keys()]
		.filter(
			(entryName) =>
				entryName === 'package.json' ||
				(entryName.startsWith('dist/') && !entryName.startsWith(RENDERER_ASAR_PREFIX) && !entryName.endsWith('.map')),
		)
		.sort();
	const shellDigest = createHash('sha256');
	const shellDigestWithoutPackageJson = createHash('sha256');
	for (const entryName of shellTreeNames) {
		const entry = entries.get(entryName);
		if (entry.link != null) {
			throw rendererProofError(
				'PackagedShellIncompleteError',
				`${where} shell file ${entryName} is an asar link entry (${entry.link}), not the proven bytes.`,
			);
		}
		let content = contents.get(entryName);
		if (content == null) {
			content = readEntry(entryName, entry);
			if (content == null || content.length === 0) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} shell file ${entryName} in app.asar is empty.`,
				);
			}
			verifyAsarEntryIntegrity(entry, content, entryName, where);
			contents.set(entryName, content);
		}
		const line = `${entryName}\0${content.length}\0${createHash('sha256').update(content).digest('hex')}\0`;
		shellDigest.update(line);
		if (entryName !== 'package.json') shellDigestWithoutPackageJson.update(line);
	}
	let importClosureCount = 0;
	// Whitespace and comments (block or line) between an import
	// keyword and its specifier are still that import to Node:
	// import // note
	// "./chunk.js" loads the chunk a block-comment-only scan
	// would miss, and a comment before the keyword hides the
	// statement from an anchor that only allows whitespace.
	const jsGap = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*`;
	const jsBacktick = String.fromCharCode(96);
	const jsQuote = `["'${jsBacktick}]`;
	const jsSpecifier = `([^"'${jsBacktick}]+)`;
	const specifierPatterns = [
		new RegExp(
			String.raw`(?:^|[;\n}])${jsGap}(?:import|export)\b[^"'${jsBacktick}]*?\bfrom${jsGap}${jsQuote}${jsSpecifier}${jsQuote}`,
			'gmu',
		),
		new RegExp(String.raw`(?:^|[;\n}])${jsGap}import${jsGap}${jsQuote}${jsSpecifier}${jsQuote}`, 'gmu'),
		new RegExp(
			String.raw`\b(?:import|require)(?:\s*\.\s*resolve)?${jsGap}\(${jsGap}${jsQuote}${jsSpecifier}${jsQuote}`,
			'gu',
		),
		new RegExp(
			String.raw`\bimport\s*\.\s*meta\s*\.\s*resolve${jsGap}\(${jsGap}${jsQuote}${jsSpecifier}${jsQuote}`,
			'gu',
		),
		new RegExp(
			String.raw`\bnew\s+URL${jsGap}\(${jsGap}${jsQuote}${jsSpecifier}${jsQuote}${jsGap},${jsGap}import\.meta\.url${jsGap}\)`,
			'gu',
		),
	];
	// Import closure resolution, not just specifier collection:
	// a bare specifier whose package.json survived while its
	// main/exports/subpath target was dropped, a #imports alias
	// pointing at a missing file, and a chunk outside
	// dist/main|preload|engine importing a missing sibling all
	// boot to module-not-found exactly like a dropped relative
	// chunk in dist/main. Every dist/ script is scanned, and
	// every resolved target is read through readEntry so an
	// unpacked target missing on disk fails here too.
	const importFail = (entryName, specifier, detail) => {
		throw rendererProofError(
			'PackagedShellIncompleteError',
			`${where} shell file ${entryName} imports ${JSON.stringify(specifier)}, ${detail}`,
		);
	};
	const proveEntryPresent = (candidate, entryName, specifier) => {
		if (contents.has(candidate)) return;
		const entry = entries.get(candidate);
		if (entry == null || entry.link != null) {
			importFail(entryName, specifier, `but ${candidate} is not in app.asar (a dropped chunk boots to nothing).`);
		}
		const content = readEntry(candidate, entry);
		if (content == null) {
			importFail(entryName, specifier, `but ${candidate} is not in app.asar (a dropped chunk boots to nothing).`);
		}
		verifyAsarEntryIntegrity(entry, content, candidate, where);
	};
	const fileCandidates = (resolved) => [
		resolved,
		`${resolved}.js`,
		`${resolved}.cjs`,
		`${resolved}.mjs`,
		`${resolved}.json`,
		`${resolved}.node`,
		`${resolved}/index.js`,
		`${resolved}/index.cjs`,
		`${resolved}/index.mjs`,
		`${resolved}/index.json`,
		`${resolved}/index.node`,
	];
	const manifestCache = new Map();
	const readManifest = (candidate, entryName, specifier) => {
		if (!manifestCache.has(candidate)) {
			proveEntryPresent(candidate, entryName, specifier);
			let parsed = null;
			try {
				parsed = JSON.parse(readEntry(candidate, entries.get(candidate)).toString('utf8'));
			} catch {
				parsed = null;
			}
			manifestCache.set(candidate, parsed);
		}
		const manifest = manifestCache.get(candidate);
		if (manifest == null || typeof manifest !== 'object' || Array.isArray(manifest)) {
			importFail(entryName, specifier, `but ${candidate} is not a readable package.json.`);
		}
		return manifest;
	};
	// exports/imports condition targets Node/Electron would
	// select (node/import/require/default/electron), beside
	// targets only other environments select (browser, types):
	// a dropped default target is a boot failure even when a
	// browser target survived, and a types-only target is not
	// a runtime file at all.
	const conditionTargets = (value, recognized = true) => {
		const found = {recognized: [], other: []};
		if (typeof value === 'string') {
			found[recognized ? 'recognized' : 'other'].push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) {
				const sub = conditionTargets(item, recognized);
				found.recognized.push(...sub.recognized);
				found.other.push(...sub.other);
			}
		} else if (value != null && typeof value === 'object') {
			for (const [key, item] of Object.entries(value)) {
				if (key === 'types') continue;
				const sub = conditionTargets(
					item,
					recognized && ['node', 'import', 'require', 'default', 'electron'].includes(key),
				);
				found.recognized.push(...sub.recognized);
				found.other.push(...sub.other);
			}
		}
		return found;
	};
	const checkFileTarget = (target, baseDir, entryName, specifier) => {
		const resolved = path.posix.normalize(path.posix.join(baseDir, target));
		if (resolved.startsWith('../') || resolved === '..') {
			importFail(entryName, specifier, `but its target ${JSON.stringify(target)} escapes app.asar.`);
		}
		const candidate = fileCandidates(resolved).find((name) => entries.has(name));
		if (candidate == null) {
			importFail(
				entryName,
				specifier,
				`but its target ${JSON.stringify(target)} (${resolved}) is not in app.asar (a dropped external boots to module-not-found).`,
			);
		}
		proveEntryPresent(candidate, entryName, specifier);
	};
	const checkConditionTargets = (targets, baseDir, entryName, specifier, allowBare) => {
		const checkOne = (target) => {
			if (target.startsWith('./') || target.startsWith('../')) {
				checkFileTarget(target, baseDir, entryName, specifier);
			} else if (allowBare && !target.startsWith('/')) {
				checkBareSpecifier(target, entryName, 1);
			} else {
				importFail(entryName, specifier, `but its target ${JSON.stringify(target)} is not a file in app.asar.`);
			}
		};
		if (targets.recognized.length > 0) {
			for (const target of targets.recognized) checkOne(target);
			return;
		}
		if (targets.other.length === 0) {
			importFail(entryName, specifier, 'but no exports/imports target is defined for it.');
		}
		// Only non-Node conditions define a target: at least one
		// must exist, or no environment can load the specifier.
		let lastError = null;
		for (const target of targets.other) {
			try {
				checkOne(target);
				return;
			} catch (error) {
				lastError = error;
			}
		}
		throw lastError;
	};
	const checkDirectoryMain = (resolved, entryName, specifier) => {
		const manifestName = `${resolved}/package.json`;
		if (!entries.has(manifestName)) return;
		const manifest = readManifest(manifestName, entryName, specifier);
		if (typeof manifest.main !== 'string' || manifest.main === '') return;
		// Node loads a directory through its package.json main,
		// not index.js: a surviving index beside a dropped main
		// still boots to module-not-found.
		checkFileTarget(manifest.main.startsWith('.') ? manifest.main : `./${manifest.main}`, resolved, entryName, specifier);
	};
	function checkBareSpecifier(specifier, entryName, depth) {
		const packageName = specifier.startsWith('@')
			? specifier.split('/').slice(0, 2).join('/')
			: specifier.split('/')[0];
		// Node builtins need no package in app.asar, but
		// builtinModules spells most of them bare ('assert',
		// 'fs/promises') even though the node: form loads the
		// same module, and a few only with the prefix
		// ('node:sqlite', 'node:test'). A node:-prefixed
		// specifier is a builtin when either spelling is
		// listed; a bare specifier only when listed bare, so
		// 'test' still resolves to a real package and
		// 'fs/not-a-builtin' / 'node:not-a-builtin' still fail
		// as dropped externals below.
		const unprefixed = specifier.startsWith('node:') ? specifier.slice('node:'.length) : null;
		if (
			packageName === 'electron' ||
			builtinModules.includes(specifier) ||
			(unprefixed != null && builtinModules.includes(unprefixed))
		) {
			return;
		}
		if (depth > 4) importFail(entryName, specifier, 'but its resolution chain is too deep to prove.');
		// Node lookup from the importing file: node_modules in
		// each ancestor directory. A manifest nested inside
		// another package is not visible from dist/main.
		const ancestors = [];
		let dir = path.posix.dirname(entryName);
		while (dir !== '.') {
			ancestors.push(dir);
			dir = path.posix.dirname(dir);
		}
		ancestors.push('');
		const manifestName = ancestors
			.map((ancestor) => (ancestor === '' ? `node_modules/${packageName}/package.json` : `${ancestor}/node_modules/${packageName}/package.json`))
			.find((candidate) => entries.has(candidate));
		if (manifestName == null) {
			importFail(
				entryName,
				specifier,
				`but ${packageName} is not in app.asar node_modules (a dropped external boots to module-not-found).`,
			);
		}
		const packageDir = path.posix.dirname(manifestName);
		const manifest = readManifest(manifestName, entryName, specifier);
		const subpath = specifier.slice(packageName.length);
		if (manifest.exports != null) {
			const subpathKey = subpath === '' ? '.' : `.${subpath}`;
			let value;
			if (typeof manifest.exports === 'string' || Array.isArray(manifest.exports)) {
				if (subpathKey !== '.') importFail(entryName, specifier, `but ${packageName} exports does not define ${subpathKey}.`);
				value = manifest.exports;
			} else if (typeof manifest.exports === 'object') {
				const dotKeys = Object.keys(manifest.exports).filter((key) => key.startsWith('.'));
				if (dotKeys.length === 0) {
					if (subpathKey !== '.') importFail(entryName, specifier, `but ${packageName} exports does not define ${subpathKey}.`);
					value = manifest.exports;
				} else if (Object.hasOwn(manifest.exports, subpathKey)) {
					value = manifest.exports[subpathKey];
				} else {
					const patternKey = dotKeys
						.filter((key) => key.includes('*'))
						.sort((a, b) => b.length - a.length)
						.find((key) => {
							const [prefix, suffix] = key.split('*');
							return subpathKey.startsWith(prefix) && subpathKey.endsWith(suffix) && subpathKey.length >= prefix.length + suffix.length;
						});
					const folderKey = dotKeys
						.filter((key) => key.endsWith('/'))
						.sort((a, b) => b.length - a.length)
						.find((key) => subpathKey.startsWith(key));
					if (patternKey != null) {
						const [prefix, suffix] = patternKey.split('*');
						const middle = subpathKey.slice(prefix.length, subpathKey.length - suffix.length);
						const substitute = (target) =>
							typeof target === 'string'
								? target.replace('*', middle)
								: Array.isArray(target)
									? target.map(substitute)
									: target != null && typeof target === 'object'
										? Object.fromEntries(Object.entries(target).map(([key, item]) => [key, substitute(item)]))
										: target;
						value = substitute(manifest.exports[patternKey]);
					} else if (folderKey != null) {
						const rest = subpathKey.slice(folderKey.length);
						const append = (target) =>
							typeof target === 'string'
								? `${target}${rest}`
								: Array.isArray(target)
									? target.map(append)
									: target != null && typeof target === 'object'
										? Object.fromEntries(Object.entries(target).map(([key, item]) => [key, append(item)]))
										: target;
						value = append(manifest.exports[folderKey]);
					} else {
						importFail(entryName, specifier, `but ${packageName} exports does not define ${subpathKey}.`);
					}
				}
			} else {
				importFail(entryName, specifier, `but ${packageName} exports is not a readable exports map.`);
			}
			checkConditionTargets(conditionTargets(value), packageDir, entryName, specifier, false);
			return;
		}
		if (subpath !== '') {
			checkFileTarget(`.${subpath}`, packageDir, entryName, specifier);
			checkDirectoryMain(path.posix.normalize(path.posix.join(packageDir, `.${subpath}`)), entryName, specifier);
			return;
		}
		const main = typeof manifest.main === 'string' && manifest.main !== '' ? manifest.main : 'index.js';
		checkFileTarget(main.startsWith('.') ? main : `./${main}`, packageDir, entryName, specifier);
	}
	const checkHashSpecifier = (specifier, entryName) => {
		const imports = packageJson.imports;
		let value;
		if (imports != null && typeof imports === 'object' && !Array.isArray(imports)) {
			if (Object.hasOwn(imports, specifier)) {
				value = imports[specifier];
			} else {
				const patternKey = Object.keys(imports)
					.filter((key) => key.includes('*'))
					.sort((a, b) => b.length - a.length)
					.find((key) => {
						const [prefix, suffix] = key.split('*');
						return specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length;
					});
				const folderKey = Object.keys(imports)
					.filter((key) => key.endsWith('/'))
					.sort((a, b) => b.length - a.length)
					.find((key) => specifier.startsWith(key));
				if (patternKey != null) {
					const [prefix, suffix] = patternKey.split('*');
					const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
					const substitute = (target) =>
						typeof target === 'string'
							? target.replace('*', middle)
							: Array.isArray(target)
								? target.map(substitute)
								: target != null && typeof target === 'object'
									? Object.fromEntries(Object.entries(target).map(([key, item]) => [key, substitute(item)]))
									: target;
					value = substitute(imports[patternKey]);
				} else if (folderKey != null) {
					const rest = specifier.slice(folderKey.length);
					const append = (target) =>
						typeof target === 'string'
							? `${target}${rest}`
							: Array.isArray(target)
								? target.map(append)
								: target != null && typeof target === 'object'
									? Object.fromEntries(Object.entries(target).map(([key, item]) => [key, append(item)]))
									: target;
					value = append(imports[folderKey]);
				}
			}
		}
		if (value === undefined) {
			importFail(entryName, specifier, 'which package.json imports does not define.');
		}
		checkConditionTargets(conditionTargets(value), '', entryName, specifier, true);
	};
	for (const entryName of shellTreeNames) {
		if (!/\.(?:m?js|cjs)$/iu.test(entryName)) continue;
		const source = contents.get(entryName).toString('utf8');
		const specifiers = new Set();
		// Template-literal specifiers without interpolation,
		// comments around the keyword and specifier,
		// require.resolve, import.meta.resolve and
		// new URL(..., import.meta.url) worker/chunk references
		// load the same dropped chunk as a quoted static import;
		// only interpolated templates are left to the hashed
		// bundle itself. Bare specifiers are the esbuild
		// externals (electron-log, discord.js, @fluxer/*
		// natives): they load from node_modules in app.asar.
		for (const pattern of specifierPatterns) {
			for (const match of source.matchAll(pattern)) {
				if (!match[1].includes('${')) specifiers.add(match[1]);
			}
		}
		importClosureCount += specifiers.size;
		for (const specifier of specifiers) {
			if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
				const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entryName), specifier));
				const candidate =
					resolved.startsWith('../') || resolved === '..'
						? null
						: fileCandidates(resolved).find((name) => entries.has(name));
				if (candidate == null) {
					importFail(
						entryName,
						specifier,
						'which is not in app.asar (a dropped main chunk boots to nothing).',
					);
				}
				proveEntryPresent(candidate, entryName, specifier);
				checkDirectoryMain(resolved, entryName, specifier);
				continue;
			}
			// Absolute/host and non-Node scheme specifiers load
			// code from outside the proven asar (or nowhere): a
			// dropped chunk rewritten to a build-machine path or
			// an https:/data: URL must fail here, not at boot.
			if (
				specifier.startsWith('/') ||
				specifier.startsWith('\\') ||
				/^[a-zA-Z]:[\\/]/u.test(specifier) ||
				(/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(specifier) && !specifier.startsWith('node:'))
			) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} shell file ${entryName} imports an absolute/host path (${JSON.stringify(specifier)}), which is not in app.asar.`,
				);
			}
			if (specifier.startsWith('#')) {
				checkHashSpecifier(specifier, entryName);
				continue;
			}
			checkBareSpecifier(specifier, entryName, 0);
		}
	}
	// Splash document proof: required-file presence alone would
	// ship a splash loading external code/style or a missing
	// asset beside a proven renderer. Its references resolve
	// inside dist/splash, with no script of its own (the splash
	// preload owns behaviour). Every document/stylesheet/SVG
	// under dist/splash is scanned, not only the required
	// index.html/index.css/symbol.svg: an extra splash page or
	// imported stylesheet loads exactly like the required
	// files do.
	let splashReferenceCount = 0;
	{
		const checkSplashReference = (reference, what, fromRelative) => {
			if (isInertDataReference(reference, what)) return;
			// resolveCssReference treats data: SVG as inert CSS
			// image context; in a document context it is not.
			const relative = /^data:/iu.test(reference.trim())
				? null
				: resolveCssReference(reference, fromRelative);
			if (relative === '') return;
			splashReferenceCount += 1;
			const entryName = relative == null ? null : `dist/splash/${relative}`;
			if (entryName == null || !entries.has(entryName)) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} splash ${fromRelative} ${what} ${JSON.stringify(reference)} does not resolve inside dist/splash.`,
				);
			}
		};
		const checkSplashDocument = (entryName, splashRelative) => {
			const tags = scanHtmlTags(contents.get(entryName).toString('utf8'));
			const problems = [...rendererHtmlProblems(tags), ...shellIndexFormProblems(tags)];
			for (const tag of tags) {
				if (tag.fullyInert) continue;
				if (tag.name === 'script') problems.push(`splash ${splashRelative} carries a script element`);
				if (tag.name === 'base') problems.push(`splash ${splashRelative} carries a base element`);
				if (
					tag.name === 'meta' &&
					tag.attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh'
				) {
					problems.push(`splash ${splashRelative} carries a meta refresh redirect`);
				}
			}
			if (problems.length > 0) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} splash document is not proven: ${problems[0]}.`,
				);
			}
			for (const {reference, what, placeholder} of htmlLoadReferences(tags)) {
				if (placeholder) {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} splash ${splashRelative} ${what} carries a renderer placeholder the splash shell does not substitute.`,
					);
				}
				checkSplashReference(reference, what, splashRelative);
			}
			if (/\.(?:xhtml|xml|xsl|xslt)$/iu.test(splashRelative)) {
				for (const {reference, what} of xmlStylesheetReferences(
					contents.get(entryName).toString('utf8'),
				)) {
					checkSplashReference(reference, what, splashRelative);
				}
			}
			if (/\.(?:xhtml|xml|xsl|xslt|svg)$/iu.test(splashRelative)) {
				for (const {reference, what} of xsltDocumentReferences(tags)) {
					checkSplashReference(reference, what, splashRelative);
				}
			}
		};
		for (const entryName of shellTreeNames) {
			if (!entryName.startsWith('dist/splash/')) continue;
			const splashRelative = entryName.slice('dist/splash/'.length);
			if (/\.css$/iu.test(entryName)) {
				for (const {reference, what} of cssReferences(contents.get(entryName).toString('utf8'))) {
					checkSplashReference(reference, what, splashRelative);
				}
			} else if (/\.svg$/iu.test(entryName)) {
				const svgTags = scanHtmlTags(contents.get(entryName).toString('utf8'));
				const svgProblems = rendererHtmlProblems(svgTags);
				for (const tag of svgTags) {
					if (!tag.fullyInert && tag.name === 'script') {
						svgProblems.push(`splash ${splashRelative} carries a script element`);
					}
				}
				if (svgProblems.length > 0) {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} splash document is not proven: ${svgProblems[0]}.`,
					);
				}
				for (const {reference, what, placeholder} of htmlLoadReferences(svgTags)) {
					if (placeholder) {
						throw rendererProofError(
							'PackagedShellIncompleteError',
							`${where} splash ${splashRelative} ${what} carries a renderer placeholder the splash shell does not substitute.`,
						);
					}
					checkSplashReference(reference, what, splashRelative);
				}
				for (const {reference, what} of xmlStylesheetReferences(
					contents.get(entryName).toString('utf8'),
				)) {
					checkSplashReference(reference, what, splashRelative);
				}
				for (const {reference, what} of xsltDocumentReferences(svgTags)) {
					checkSplashReference(reference, what, splashRelative);
				}
			} else if (
				/\.(?:html?|xhtml|shtml|xml|xsl|xslt)$/iu.test(entryName) ||
				markupDocumentKind(splashRelative, contents.get(entryName)) === 'markup'
			) {
				checkSplashDocument(entryName, splashRelative);
			}
		}
	}
	return Object.freeze({
		version: expectedRendererVersion,
		packageVersion: packageJson.version,
		buildVersion: buildInfo.buildVersion,
		digest: shellDigest.digest('hex'),
		digestWithoutPackageJson: shellDigestWithoutPackageJson.digest('hex'),
		fileCount: shellTreeNames.length,
		importClosureCount,
		splashReferenceCount,
	});
}

/** Prove the shell inside a packaged resources directory. */
function verifyPackagedShell(resourcesDir, {expectedRendererVersion} = {}) {
	const where = `packaged shell in ${resourcesDir}`;
	assertRendererVersionAnchor(expectedRendererVersion, where);
	const asarPath = path.join(resourcesDir, 'app.asar');
	const {entries, buffer, dataStart} = readAsarEntriesSync(asarPath);
	return verifyShellAsarEntries(
		entries,
		(entryName, entry) => {
			if (entry.unpacked) {
				const unpackedPath = path.join(resourcesDir, 'app.asar.unpacked', ...entryName.split('/'));
				let stat;
				try {
					stat = fs.lstatSync(unpackedPath);
				} catch {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} shell file ${entryName} is marked unpacked in app.asar but is missing: ${unpackedPath}`,
					);
				}
				if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} shell file ${entryName} is not a regular file: ${unpackedPath}`,
					);
				}
				const content = fs.readFileSync(unpackedPath);
				if (content.length !== entry.size) {
					throw rendererProofError(
						'PackagedShellVersionMismatchError',
						`${where} shell file ${entryName} is ${content.length} bytes on disk but app.asar records ${entry.size} (asar and unpacked tree are from different builds).`,
					);
				}
				return content;
			}
			const start = dataStart + entry.offset;
			if (
				!Number.isSafeInteger(entry.offset) ||
				!Number.isSafeInteger(entry.size) ||
				entry.offset < 0 ||
				entry.size < 0 ||
				start + entry.size > buffer.length
			) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} shell entry ${entryName} in ${asarPath} points outside the archive.`,
				);
			}
			return buffer.subarray(start, start + entry.size);
		},
		expectedRendererVersion,
		where,
	);
}

/** Prove the shell inside the portable ZIP's app.asar. */
function verifyZipShell(zipPath, entries, byName, prefix, resourcesRel, expectedRendererVersion) {
	const where = `packaged shell inside portable ZIP (${prefix}${resourcesRel}/app.asar)`;
	assertRendererVersionAnchor(expectedRendererVersion, where);
	const asarEntryName = `${prefix}${resourcesRel}/app.asar`;
	const asarEntry = byName.get(asarEntryName);
	if (asarEntry == null) {
		throw rendererProofError('PackagedShellIncompleteError', `portable ZIP is missing ${asarEntryName}.`);
	}
	const {entries: asarEntries, buffer, dataStart} = parseAsarEntries(
		readZipEntry(zipPath, asarEntry),
		`${asarEntryName} in ${zipPath}`,
	);
	return verifyShellAsarEntries(
		asarEntries,
		(entryName, entry) => {
			if (entry.unpacked) {
				const zipEntryName = `${prefix}${resourcesRel}/app.asar.unpacked/${entryName}`;
				const zipEntry = byName.get(zipEntryName);
				if (zipEntry == null) {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} shell file ${entryName} is marked unpacked in app.asar but ${zipEntryName} is missing from the portable ZIP.`,
					);
				}
				if (((zipEntry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
					throw rendererProofError(
						'PackagedShellIncompleteError',
						`${where} shell file ${zipEntryName} is a symlink entry in the portable ZIP.`,
					);
				}
				const content = readZipEntry(zipPath, zipEntry);
				if (content.length !== entry.size) {
					throw rendererProofError(
						'PackagedShellVersionMismatchError',
						`${where} shell file ${entryName} is ${content.length} bytes in the portable ZIP but app.asar records ${entry.size} (asar and unpacked tree are from different builds).`,
					);
				}
				return content;
			}
			const start = dataStart + entry.offset;
			if (
				!Number.isSafeInteger(entry.offset) ||
				!Number.isSafeInteger(entry.size) ||
				entry.offset < 0 ||
				entry.size < 0 ||
				start + entry.size > buffer.length
			) {
				throw rendererProofError(
					'PackagedShellIncompleteError',
					`${where} shell entry ${entryName} in ${asarEntryName} points outside the archive.`,
				);
			}
			return buffer.subarray(start, start + entry.size);
		},
		expectedRendererVersion,
		where,
	);
}

/**
 * Whole-package tree proof counters/digests over a walked
 * directory: every file (size + sha256), symlink (target) and
 * directory. treeDigest covers all three (staged launch copy
 * must match exactly); treeFileDigest covers files/symlinks
 * only (ZIP directory entries are optional);
 * portableStageDigest additionally excludes what
 * package-portable legitimately strips (source maps, non-kept
 * top-level locales) and adds/overwrites (portable marker,
 * data/, docs, metadata, Linux portable files), so the input
 * and staged digests must be equal.
 */
function packageTreeProof(walked, platform) {
	// Only the files package-portable actually overwrites on
	// this platform are excluded from the input->stage digest:
	// on win32/darwin a fluxer-launcher.sh in the input ships
	// as-is, so swapping it during staging must move the
	// digest instead of hiding in the Linux exclusion set.
	const portableAdded = new Set([
		'.portable',
		'PORTABLE.md',
		'BUILD-METADATA.json',
		...(normalizePlatform(platform) === 'linux' ? LINUX_PORTABLE_FILES : []),
	]);
	const lines = [];
	let treeBytes = 0;
	for (const [rel, file] of walked.files) {
		const content = fs.readFileSync(file.fullPath);
		treeBytes += content.length;
		lines.push({rel, line: `f\0${rel}\0${content.length}\0${createHash('sha256').update(content).digest('hex')}\0`});
	}
	for (const [rel, link] of walked.symlinks) {
		lines.push({rel, line: `l\0${rel}\0${link.target}\0`});
	}
	lines.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
	const digestOf = (selected) => {
		const digest = createHash('sha256');
		for (const {line} of selected) digest.update(line);
		return digest.digest('hex');
	};
	const treeDigest = (() => {
		const digest = createHash('sha256');
		for (const dir of [...walked.dirs].sort()) digest.update(`d\0${dir}\0`);
		for (const {line} of lines) digest.update(line);
		return digest.digest('hex');
	})();
	const portableStageDigest = digestOf(
		lines.filter(
			({rel}) =>
				!rel.endsWith('.map') &&
				!portableAdded.has(rel) &&
				rel !== 'data' &&
				!rel.startsWith('data/') &&
				!/^locales\/(?!(?:en-US|ja)\.pak$)[^/]+\.pak$/u.test(rel),
		),
	);
	return Object.freeze({
		treeDigest,
		treeFileDigest: digestOf(lines),
		portableStageDigest,
		treeFileCount: walked.files.size,
		treeSymlinkCount: walked.symlinks.size,
		treeDirectoryCount: walked.dirs.size,
		treeBytes,
	});
}

/** A required packaged path must be a real file/dir, not a symlink. */
function assertRealPackagedPath(filePath, label, kind = 'file') {
	let stat;
	try {
		stat = fs.lstatSync(filePath);
	} catch {
		throw new Error(`${label} is missing: ${filePath}`);
	}
	if (stat.isSymbolicLink() || (kind === 'file' ? !stat.isFile() : !stat.isDirectory())) {
		throw new Error(`${label} is not a real ${kind} (symlink or wrong type): ${filePath}`);
	}
	return stat;
}

/**
 * Verify an unpacked packaged app: executable present and built for
 * the target, studio engine present in resources with matching
 * platform/arch, Discord runtime inside the asar, and the packaged
 * renderer re-proven against `expectedRendererVersion` (the
 * BUILD_VERSION anchor, mandatory: packaging an existing unpacked
 * folder must not ship a stale renderer on internal agreement
 * alone). With `portable: true` also the .portable marker, data/
 * and PORTABLE.md next to the executable (next to the .app on
 * macOS).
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
		expectedName,
		expectedVersion,
		expectedRendererVersion,
	} = {},
) {
	assertRendererVersionAnchor(expectedRendererVersion, `packaged app at ${appOutDir}`);
	const targetPlatform = normalizePlatform(platform);
	if (!fs.existsSync(appOutDir) || !fs.statSync(appOutDir).isDirectory()) {
		throw new Error(`packaged app directory is missing: ${appOutDir}`);
	}
	const layout = resolvePackagedLayout(appOutDir, {platform: targetPlatform, productFilename});
	// Symlinked layout ancestors (Contents, MacOS, Resources,
	// resources, studio-engine) would let the proven bytes live
	// outside the package and change after verification.
	for (const ancestor of [
		path.dirname(layout.executable),
		path.dirname(path.dirname(layout.executable)),
		layout.resourcesDir,
		path.dirname(layout.resourcesDir),
	]) {
		if (ancestor !== appOutDir && ancestor.startsWith(appOutDir)) {
			assertRealPackagedPath(ancestor, 'packaged layout directory', 'directory');
		}
	}
	const executableStat = assertRealPackagedPath(layout.executable, 'packaged executable');
	const executableBytes = readFileOrThrow(layout.executable, 'packaged executable');
	verifyBinaryBytes(executableBytes, {
		platform: targetPlatform,
		arch,
		label: `packaged executable at ${layout.executable}`,
	});
	// Digests of the exact executable/engine bytes, so callers
	// chaining stages (input -> stage, package -> staged launch
	// copy) can prove the binary that ships/launches is the one
	// that was verified, not a same-arch swap between stages.
	const executableDigest = createHash('sha256').update(executableBytes).digest('hex');
	const enginePath = path.join(layout.resourcesDir, 'studio-engine', studioEngineBinaryName(targetPlatform));
	let engineStat = null;
	if (requireEngine) {
		assertRealPackagedPath(path.dirname(enginePath), 'studio engine directory', 'directory');
		engineStat = assertRealPackagedPath(enginePath, 'studio engine');
		verifyStudioEngineBinary(enginePath, {platform: targetPlatform, arch});
	}
	// On Unix targets the executable, engine and sandbox helper
	// must carry an execute bit in the package itself: presence
	// and arch alone ship a folder the user cannot launch, and
	// release-check staging must not mask it by chmodding the
	// copy it launches. A Windows host records no Unix mode, so
	// the check only runs where the mode is meaningful.
	if ((targetPlatform === 'linux' || targetPlatform === 'darwin') && process.platform !== 'win32') {
		const executablePaths = [
			[layout.executable, executableStat, 'packaged executable'],
			...(engineStat == null ? [] : [[enginePath, engineStat, 'studio engine']]),
		];
		if (targetPlatform === 'linux') {
			const sandboxPath = path.join(appOutDir, 'chrome-sandbox');
			executablePaths.push([
				sandboxPath,
				assertRealPackagedPath(sandboxPath, 'Linux sandbox helper (chrome-sandbox)'),
				'Linux sandbox helper (chrome-sandbox)',
			]);
		}
		for (const [filePath, stat, label] of executablePaths) {
			if ((stat.mode & 0o111) === 0) {
				throw new Error(`${label} is not executable (mode ${(stat.mode & 0o7777).toString(8)}): ${filePath}`);
			}
		}
	}
	const engineDigest = fs.existsSync(enginePath)
		? createHash('sha256').update(fs.readFileSync(enginePath)).digest('hex')
		: null;
	verifyDiscordRuntime(layout.resourcesDir, {platform: targetPlatform, arch});
	// Every native binary in the package (Electron helpers, .dll/.so/
	// .dylib, unpacked .node addons, extensionless helpers) must match
	// the target platform/arch, not only the executable and engine.
	// data/ is excluded here: its contents are gated by the portable
	// data-contamination check below (and must ship empty).
	const walked = walkPackageDir(appOutDir);
	// A symlink inside the package must stay inside it and
	// resolve: an absolute or escaping link (a native .node
	// pointing at a host binary, a profile link pointing out
	// of the portable folder) makes the proven tree load bytes
	// the proof never read, and a dangling link breaks the
	// load it names. The ZIP proof already refuses both.
	for (const [rel, link] of walked.symlinks) {
		const posixTarget = link.target.replace(/\\/g, '/');
		const resolved = path.resolve(path.dirname(link.fullPath), link.target);
		const relativeResolved = path.relative(path.resolve(appOutDir), resolved);
		if (
			path.isAbsolute(link.target) ||
			posixTarget.startsWith('//') ||
			/^[a-zA-Z]:\//u.test(posixTarget) ||
			relativeResolved.startsWith(`..${path.sep}`) ||
			relativeResolved === '..'
		) {
			throw new Error(`packaged app symlink ${rel} escapes the package: ${link.target}`);
		}
		if (!fs.existsSync(link.fullPath)) {
			throw new Error(`packaged app symlink ${rel} dangles (target ${link.target} does not exist in the package)`);
		}
	}
	for (const [rel, file] of walked.files) {
		if (rel.startsWith('data/')) continue;
		if (!isNativeEntryName(rel) && !isExtensionlessName(rel)) continue;
		const verifiedBinary = verifyNativeCandidateBytes(readFileHeaderSync(file.fullPath), {
			platform: targetPlatform,
			arch,
			entryName: rel,
			label: `native binary in packaged app (${rel})`,
		});
		// An extensionless binary is an execve target (main
		// executable, chrome-sandbox, crashpad handler, macOS
		// helper/framework binaries): arch agreement alone
		// ships a helper the OS refuses to launch. Shared
		// libraries are dlopen'ed and need no execute bit.
		if (
			verifiedBinary &&
			isExtensionlessName(rel) &&
			(targetPlatform === 'linux' || targetPlatform === 'darwin') &&
			process.platform !== 'win32' &&
			(fs.lstatSync(file.fullPath).mode & 0o111) === 0
		) {
			throw new Error(`native binary in packaged app (${rel}) is not executable: ${file.fullPath}`);
		}
	}
	verifyAsarNativeBinaries(layout.resourcesDir, {platform: targetPlatform, arch});
	// Renderer commit anchor: the caller's expected commit,
	// else the BUILD-METADATA stamp shipped beside it. With
	// neither, the proof fails by name (sourceSha anchor
	// missing) instead of adopting the renderer's own stamp.
	let rendererExpectedSourceSha = expectedSourceSha;
	if (rendererExpectedSourceSha == null) {
		try {
			const metadata = JSON.parse(
				fs.readFileSync(path.join(appOutDir, 'BUILD-METADATA.json'), 'utf8'),
			);
			if (typeof metadata?.sourceSha === 'string') rendererExpectedSourceSha = metadata.sourceSha;
		} catch {}
	}
	const renderer = verifyPackagedRenderer(layout.resourcesDir, {
		expectedRendererVersion,
		expectedSourceSha: rendererExpectedSourceSha,
	});
	const shell = verifyPackagedShell(layout.resourcesDir, {expectedRendererVersion});
	if (portable) {
		const marker = path.join(appOutDir, '.portable');
		assertRealPackagedPath(marker, 'portable marker');
		const dataDir = path.join(appOutDir, 'data');
		assertRealPackagedPath(dataDir, 'portable data directory', 'directory');
		// data/ ships empty apart from the .keep placeholder. A staged
		// folder copied from a previously-run portable install would
		// otherwise distribute that user's profile and settings.
		assertNoDataContamination([...walked.files.keys(), ...walked.symlinks.keys()], 'portable package');
		const keepPath = path.join(dataDir, '.keep');
		if (fs.existsSync(keepPath)) assertRealPackagedPath(keepPath, 'portable data/.keep placeholder');
		if (fs.existsSync(keepPath) && fs.statSync(keepPath).size !== 0) {
			throw new Error(`portable data/.keep placeholder must be empty: ${keepPath}`);
		}
		assertRealPackagedPath(path.join(appOutDir, 'PORTABLE.md'), 'portable documentation (PORTABLE.md)');
		if (readFileOrThrow(path.join(appOutDir, 'PORTABLE.md'), 'portable documentation (PORTABLE.md)').length === 0) {
			throw new Error('portable documentation (PORTABLE.md) must not be empty.');
		}
		assertRealPackagedPath(path.join(appOutDir, 'BUILD-METADATA.json'), 'BUILD-METADATA.json');
		// BUILD-METADATA.json (source commit + Electron kind) ships on
		// every platform, so verify it on every platform: a Windows
		// package must not silently lose its provenance/disclosure.
		verifyBuildMetadataBytes(readFileOrThrow(path.join(appOutDir, 'BUILD-METADATA.json'), 'BUILD-METADATA.json'), {
			platform: targetPlatform,
			arch,
			expectedSourceSha,
			expectedElectronKind,
			expectedName,
			expectedVersion,
		});
		if (targetPlatform === 'linux') {
			for (const file of LINUX_PORTABLE_FILES) {
				assertRealPackagedPath(path.join(appOutDir, file), `Linux portable file (${file})`);
				readFileOrThrow(path.join(appOutDir, file), `Linux portable file (${file})`);
			}
			// Without chrome-sandbox the Chromium sandbox cannot start
			// via the setuid helper path at all; its absence must fail
			// packaging, not surface as a cryptic launch error.
			assertRealPackagedPath(path.join(appOutDir, 'chrome-sandbox'), 'Linux sandbox helper (chrome-sandbox)');
			readFileOrThrow(path.join(appOutDir, 'chrome-sandbox'), 'Linux sandbox helper (chrome-sandbox)');
			// The launcher must never make --no-sandbox the default:
			// it is a diagnostic the user may pass explicitly only.
			if (process.platform !== 'win32' && (fs.lstatSync(path.join(appOutDir, 'fluxer-launcher.sh')).mode & 0o111) === 0) {
				throw new Error('fluxer-launcher.sh is not executable in the portable package.');
			}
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
	return {...layout, enginePath, renderer, shell, executableDigest, engineDigest, ...packageTreeProof(walked, targetPlatform)};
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
	// Full-entry reconciliation CRCs every staged file (hundreds of
	// MB); use the native implementation when Node provides it.
	if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
	let crc = -1;
	for (let index = 0; index < buffer.length; index += 1) {
		crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[index]) & 0xff];
	}
	return (crc ^ -1) >>> 0;
}

/**
 * Validate one ZIP extra-field block against the entry name it
 * sits beside. ZIP64 extras carry sizes/offsets extractors
 * prefer over the fields this proof reads, and an Info-ZIP
 * Unicode Path extra (0x7075) carries a replacement name
 * extractors prefer over the recorded name: either one, when it
 * disagrees with the proven fields, extracts a different tree
 * than the proof read (a Unicode Path naming Fluxer.exe beside
 * a proven LICENSE entry overwrites the executable). A Unicode
 * Path that exactly restates the recorded name (version 1,
 * name CRC, same UTF-8 bytes) is the shape Info-ZIP writes for
 * non-ASCII names and is accepted. A trailing partial extra
 * header is corrupt, not padding.
 */
function verifyZipExtraFields(buffer, start, length, rawNameBytes, zipPath, where) {
	const end = start + length;
	let extra = start;
	while (extra < end) {
		if (extra + 4 > end) {
			throw new Error(`portable ZIP ${where} extra field is corrupt (partial header): ${zipPath}`);
		}
		const extraId = buffer.readUInt16LE(extra);
		const extraSize = buffer.readUInt16LE(extra + 2);
		if (extra + 4 + extraSize > end) {
			throw new Error(`portable ZIP ${where} extra field is corrupt: ${zipPath}`);
		}
		if (extraId === 0x0001) {
			throw new Error(`portable ZIP uses ZIP64, which package verification does not support yet: ${zipPath}`);
		}
		// Only extra fields that cannot change what extraction
		// produces are proven: NTFS/UT timestamps, Info-ZIP
		// uid/gid and the Unicode comment, beside the Unicode
		// Path checked below. ASi/PKWARE Unix extras carry a
		// mode (and a symlink target) extractors prefer over
		// the external attributes this proof reads, and strong
		// encryption / patch extras change the bytes outright:
		// any other extra is a record the proof and the
		// extractor would read as different trees.
		if (![0x000a, 0x5455, 0x6375, 0x7075, 0x7855, 0x7875].includes(extraId)) {
			throw new Error(
				`portable ZIP ${where} carries unsupported extra field 0x${extraId.toString(16).padStart(4, '0')} ` +
					`(extractors may follow it to a different name, mode or target): ${zipPath}`,
			);
		}
		if (extraId === 0x7075) {
			const data = buffer.subarray(extra + 4, extra + 4 + extraSize);
			if (
				data.length < 5 ||
				data[0] !== 1 ||
				data.readUInt32LE(1) !== crc32(rawNameBytes) ||
				!data.subarray(5).equals(rawNameBytes)
			) {
				throw new Error(
					`portable ZIP ${where} Unicode Path extra field disagrees with the recorded entry name ` +
					`(extractors would extract it under a different name): ${zipPath}`,
				);
			}
		}
		extra += 4 + extraSize;
	}
}

/** List ZIP entries: [{name, method, crc, compressedSize, size, localHeaderOffset}]. */
function listZipEntries(zipPath) {
	const buffer = readFileOrThrow(zipPath, 'portable ZIP');
	// End of central directory: scan the tail for the EOCD signature.
	// A candidate only counts when its comment length reaches exactly
	// to EOF, so EOCD signature bytes inside the archive comment are
	// not mistaken for the real record.
	let eocd = -1;
	for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 65536); offset -= 1) {
		if (
			buffer.readUInt32LE(offset) === 0x06054b50 &&
			offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length
		) {
			eocd = offset;
			break;
		}
	}
	if (eocd < 0) throw new Error(`portable ZIP has no end-of-central-directory record: ${zipPath}`);
	const count = buffer.readUInt16LE(eocd + 10);
	const centralDirectorySize = buffer.readUInt32LE(eocd + 12);
	let offset = buffer.readUInt32LE(eocd + 16);
	if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0 || buffer.readUInt16LE(eocd + 8) !== count) {
		throw new Error(`portable ZIP is a multi-disk archive, which package verification does not support: ${zipPath}`);
	}
	// ZIP64 sentinels: this reader does not parse ZIP64, so name that
	// failure instead of misreading counts/sizes as a corrupt archive.
	// A ZIP64 end record an extractor would prefer over this EOCD
	// must not hide behind a non-sentinel central size either.
	if (count === 0xffff || offset === 0xffffffff || centralDirectorySize === 0xffffffff) {
		throw new Error(`portable ZIP uses ZIP64, which package verification does not support yet: ${zipPath}`);
	}
	if (offset + centralDirectorySize !== eocd) {
		throw new Error(`portable ZIP central directory does not end where the end record says it does: ${zipPath}`);
	}
	const centralDirectoryOffset = offset;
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
		if (offset + 46 + nameLength + extraLength + commentLength > eocd) {
			throw new Error(`portable ZIP central directory is corrupt at entry ${index}: ${zipPath}`);
		}
		const rawNameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);
		verifyZipExtraFields(
			buffer,
			offset + 46 + nameLength,
			extraLength,
			rawNameBytes,
			zipPath,
			`central directory entry ${index}`,
		);
		// A per-entry disk-start or an encryption/patched-data/
		// masked-header flag is a record extractors follow to a
		// different archive or different bytes than this proof
		// inflates; name it instead of reading past it.
		if (buffer.readUInt16LE(offset + 34) !== 0) {
			throw new Error(`portable ZIP is a multi-disk archive, which package verification does not support: ${zipPath}`);
		}
		const entryFlags = buffer.readUInt16LE(offset + 8);
		if ((entryFlags & 0x0041) !== 0) {
			throw new Error(`portable ZIP entry ${rawNameBytes.toString('utf8')} is encrypted: ${zipPath}`);
		}
		if ((entryFlags & 0x2020) !== 0) {
			throw new Error(
				`portable ZIP entry ${rawNameBytes.toString('utf8')} carries unsupported general-purpose flags ` +
				`0x${entryFlags.toString(16)} (patched data or masked local header): ${zipPath}`,
			);
		}
		const rawName = rawNameBytes.toString('utf8');
		// Names must extract as themselves: invalid UTF-8
		// decodes differently per extractor, and non-ASCII
		// without the UTF-8 flag is read as a legacy code page
		// by Windows tools. Backslash separators are the
		// PowerShell CreateFromDirectory shape for Windows ZIPs
		// and are normalized here; verifyPortableZip refuses
		// them for non-Windows targets, where they would extract
		// as literal filename characters.
		if (
			rawName.includes('\0') ||
			!Buffer.from(rawName, 'utf8').equals(rawNameBytes) ||
			(/[^\x00-\x7f]/u.test(rawName) && (buffer.readUInt16LE(offset + 8) & 0x800) === 0)
		) {
			throw new Error(
				`portable ZIP entry name ${JSON.stringify(rawName)} would not extract as itself on every platform: ${zipPath}`,
			);
		}
		const versionNeeded = buffer.readUInt16LE(offset + 6);
		if (versionNeeded > 45) {
			throw new Error(
				`portable ZIP entry ${rawName} needs extractor version ${versionNeeded}, which package verification does not support: ${zipPath}`,
			);
		}
		entries.push({
			versionNeeded,
			name: rawName.replace(/\\/g, '/'),
			rawName,
			rawNameBytes: Buffer.from(rawNameBytes),
			flags: buffer.readUInt16LE(offset + 8),
			method: buffer.readUInt16LE(offset + 10),
			crc: buffer.readUInt32LE(offset + 16),
			compressedSize: buffer.readUInt32LE(offset + 20),
			size: buffer.readUInt32LE(offset + 24),
			localHeaderOffset: buffer.readUInt32LE(offset + 42),
			externalAttrs: buffer.readUInt32LE(offset + 38),
			versionMadeBy: buffer.readUInt16LE(offset + 4),
		});
		offset += 46 + nameLength + extraLength + commentLength;
	}
	if (offset !== eocd) {
		throw new Error(`portable ZIP central directory is corrupt at its end: ${zipPath}`);
	}
	// Local records must tile the archive exactly up to the
	// central directory: an orphan local entry, prepended stub
	// or overlapping data range is extracted by streaming tools
	// but invisible to a central-directory proof.
	{
		let cursor = 0;
		const byLocalOffset = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
		for (const entry of byLocalOffset) {
			if (entry.localHeaderOffset !== cursor) {
				throw new Error(
					`portable ZIP local records do not tile the archive at ${entry.name} (offset ${entry.localHeaderOffset}, expected ${cursor}): ${zipPath}`,
				);
			}
			if (cursor + 30 > centralDirectoryOffset || buffer.readUInt32LE(cursor) !== 0x04034b50) {
				throw new Error(`portable ZIP local header is corrupt for ${entry.name}: ${zipPath}`);
			}
			const localNameLength = buffer.readUInt16LE(cursor + 26);
			const localExtraLength = buffer.readUInt16LE(cursor + 28);
			// Every local header must name the same entry with
			// the same flags/method/sizes as its central record,
			// not only the entries this proof later inflates: a
			// streaming extractor follows local headers, so an
			// unread entry whose local name is Fluxer.exe would
			// overwrite the proven executable on extraction
			// while the central-directory proof stays clean.
			const localNameBytes = buffer.subarray(cursor + 30, cursor + 30 + localNameLength);
			const localCrc = buffer.readUInt32LE(cursor + 14);
			const localCompressedSize = buffer.readUInt32LE(cursor + 18);
			const localSize = buffer.readUInt32LE(cursor + 22);
			if (
				!localNameBytes.equals(entry.rawNameBytes) ||
				buffer.readUInt16LE(cursor + 4) !== entry.versionNeeded ||
				buffer.readUInt16LE(cursor + 6) !== entry.flags ||
				buffer.readUInt16LE(cursor + 8) !== entry.method ||
				(localCrc !== 0 && localCrc !== entry.crc) ||
				(localCompressedSize !== 0 && localCompressedSize !== entry.compressedSize) ||
				(localSize !== 0 && localSize !== entry.size) ||
				((entry.flags & 0x8) === 0 &&
					(localCrc !== entry.crc ||
						localCompressedSize !== entry.compressedSize ||
						localSize !== entry.size))
			) {
				throw new Error(
					`portable ZIP entry ${entry.name} local header disagrees with its central record: ${zipPath}`,
				);
			}
			verifyZipExtraFields(
				buffer,
				cursor + 30 + localNameLength,
				localExtraLength,
				localNameBytes,
				zipPath,
				`local header for ${entry.name}`,
			);
			const dataStart = cursor + 30 + localNameLength + localExtraLength;
			const dataEnd = dataStart + entry.compressedSize;
			if (dataEnd > centralDirectoryOffset) {
				throw new Error(`portable ZIP entry ${entry.name} data runs into the central directory: ${zipPath}`);
			}
			cursor = dataEnd;
			if ((entry.flags & 0x8) !== 0) {
				// Data descriptor: optional signature + crc/sizes,
				// and it must record this entry's values.
				const hasSignature =
					cursor + 4 <= centralDirectoryOffset && buffer.readUInt32LE(cursor) === 0x08074b50;
				const descriptor = cursor + (hasSignature ? 4 : 0);
				if (
					descriptor + 12 > centralDirectoryOffset ||
					buffer.readUInt32LE(descriptor) !== entry.crc ||
					buffer.readUInt32LE(descriptor + 4) !== entry.compressedSize ||
					buffer.readUInt32LE(descriptor + 8) !== entry.size
				) {
					throw new Error(`portable ZIP entry ${entry.name} data descriptor does not match its central record: ${zipPath}`);
				}
				cursor = descriptor + 12;
			}
		}
		if (cursor !== centralDirectoryOffset) {
			throw new Error(
				`portable ZIP local records end at ${cursor}, not at the central directory (${centralDirectoryOffset}): ${zipPath}`,
			);
		}
	}
	return entries;
}

function readZipEntry(zipPath, entry, zipBuffer) {
	// Callers checking many entries pass the ZIP bytes once instead
	// of re-reading a several-hundred-MB archive per entry.
	// The central directory is never trusted on its own: the local
	// header must name the same entry with the same method, and
	// the inflated bytes must match the recorded size and CRC.
	// Otherwise a ZIP whose central CRC claims the staged bytes
	// while its data carries different code would reconcile clean.
	const buffer = zipBuffer ?? fs.readFileSync(zipPath);
	const offset = entry.localHeaderOffset;
	if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
		throw new Error(`portable ZIP local header is corrupt for ${entry.name}: ${zipPath}`);
	}
	if ((entry.flags & 0x1) !== 0 || (buffer.readUInt16LE(offset + 6) & 0x1) !== 0) {
		throw new Error(`portable ZIP entry ${entry.name} is encrypted: ${zipPath}`);
	}
	const nameLength = buffer.readUInt16LE(offset + 26);
	const extraLength = buffer.readUInt16LE(offset + 28);
	const localNameBytes = buffer.subarray(offset + 30, offset + 30 + nameLength);
	const localName = localNameBytes.toString('utf8');
	verifyZipExtraFields(
		buffer,
		offset + 30 + nameLength,
		extraLength,
		localNameBytes,
		zipPath,
		`local header for ${entry.name}`,
	);
	if (
		(entry.rawNameBytes != null && !localNameBytes.equals(entry.rawNameBytes)) ||
		(entry.rawName != null && localName !== entry.rawName)
	) {
		throw new Error(
			`portable ZIP entry ${entry.name} has a different local header name ${JSON.stringify(localName)}: ${zipPath}`,
		);
	}
	if (buffer.readUInt16LE(offset + 8) !== entry.method) {
		throw new Error(`portable ZIP entry ${entry.name} local/central compression methods differ: ${zipPath}`);
	}
	const localCrc = buffer.readUInt32LE(offset + 14);
	const localCompressedSize = buffer.readUInt32LE(offset + 18);
	const localSize = buffer.readUInt32LE(offset + 22);
	if (
		(localCrc !== 0 && localCrc !== entry.crc) ||
		(localCompressedSize !== 0 && localCompressedSize !== entry.compressedSize) ||
		(localSize !== 0 && localSize !== entry.size)
	) {
		throw new Error(`portable ZIP entry ${entry.name} local/central size or CRC records differ: ${zipPath}`);
	}
	const dataStart = offset + 30 + nameLength + extraLength;
	if (dataStart + entry.compressedSize > buffer.length) {
		throw new Error(`portable ZIP entry ${entry.name} data runs past the end of the archive: ${zipPath}`);
	}
	const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
	let content;
	if (entry.method === 0) {
		if (entry.compressedSize !== entry.size) {
			throw new Error(`portable ZIP entry ${entry.name} stored size records differ: ${zipPath}`);
		}
		content = Buffer.from(compressed);
	} else if (entry.method === 8) {
		try {
			content = zlib.inflateRawSync(compressed, {maxOutputLength: entry.size + 1});
		} catch (error) {
			throw new Error(`portable ZIP entry ${entry.name} does not inflate to its recorded size: ${error.message}`);
		}
	} else {
		throw new Error(`portable ZIP entry ${entry.name} uses unsupported compression method ${entry.method}`);
	}
	if (content.length !== entry.size || crc32(content) !== entry.crc) {
		throw new Error(
			`portable ZIP entry ${entry.name} bytes do not match its recorded size/CRC (size ${content.length}/${entry.size}, crc ${crc32(content).toString(16)}/${entry.crc.toString(16)}): ${zipPath}`,
		);
	}
	return content;
}

/**
 * Verify the portable ZIP itself: executable, studio engine (arch
 * checked from the zipped bytes), app.asar (Discord runtime carrier),
 * .portable, data/ and PORTABLE.md under one consistent root (either
 * `<name>/...` or the archive root). data/ must ship empty apart
 * from the .keep placeholder, and every native binary in the ZIP
 * (helpers, .dll/.so/.dylib, unpacked .node) must match the target
 * platform/arch. When `stagedDir` is given, ALL entries are
 * reconciled against the staged folder that already passed
 * directory checks: every ZIP entry must correspond to a staged
 * file/symlink/directory with identical size + CRC, and every
 * staged file/symlink must be present in the ZIP. Extra, missing or
 * altered entries fail packaging explicitly, so what was verified
 * is exactly what ships. (Directory entries are optional in ZIPs,
 * so staged directories need not have one; a directory entry that
 * is present must still correspond to a staged directory.)
 */
function verifyPortableZip(
	zipPath,
	{
		name,
		platform,
		arch,
		stagedDir,
		expectedSourceSha,
		expectedElectronKind,
		expectedVersion,
		expectedRendererVersion,
	} = {},
) {
	assertRendererVersionAnchor(expectedRendererVersion, `portable ZIP at ${zipPath}`);
	const targetPlatform = normalizePlatform(platform);
	const entries = listZipEntries(zipPath);
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	// Duplicate names make "the shipped file" ambiguous: extractors
	// disagree on which copy wins, so this is a packaging failure.
	// Windows and default macOS extraction are also case- and
	// normalization-insensitive, so on win32/darwin two entries
	// differing only by case or Unicode normalization collide the
	// same way (a second Fluxer.exe under a variant name would
	// overwrite the proven one on extraction).
	const duplicateKey = (entry) =>
		targetPlatform === 'win32' || targetPlatform === 'darwin'
			? entry.name.normalize('NFC').toLowerCase()
			: entry.name;
	const seenKeys = new Set();
	const duplicates = entries.filter((entry) => {
		const key = duplicateKey(entry);
		if (seenKeys.has(key)) return true;
		seenKeys.add(key);
		return false;
	});
	if (duplicates.length > 0) {
		throw new Error(
			`portable ZIP contains duplicate entries: ${[...new Set(duplicates.map((entry) => entry.name))].join(', ')}`,
		);
	}
	// A file/symlink entry that is also an ancestor of another
	// entry (resources as a symlink, then resources/app.asar)
	// extracts through the link or fails partway: the extracted
	// tree is not the proven tree either way.
	{
		const fileNames = new Set(
			entries.filter((entry) => !entry.name.endsWith('/')).map((entry) => entry.name),
		);
		for (const entry of entries) {
			const parts = entry.name.replace(/\/$/u, '').split('/');
			for (let depth = 1; depth < parts.length; depth += 1) {
				const ancestor = parts.slice(0, depth).join('/');
				if (fileNames.has(ancestor)) {
					throw new Error(
						`portable ZIP entry ${entry.name} sits under file/symlink entry ${ancestor} (extraction would write through it): ${zipPath}`,
					);
				}
			}
			if (entry.name.endsWith('/') && fileNames.has(entry.name.slice(0, -1))) {
				throw new Error(
					`portable ZIP contains both file and directory entries for ${entry.name.slice(0, -1)}: ${zipPath}`,
				);
			}
		}
	}
	for (const entry of entries) {
		// Entry names must stay inside the extraction folder: absolute,
		// drive/UNC or `..` names would write outside the package.
		const segments = entry.name.split('/');
		if (
			entry.name === '' ||
			entry.name.startsWith('/') ||
			/^[a-zA-Z]:/.test(entry.name) ||
			segments.some((segment) => segment === '..' || segment === '.') ||
			segments.slice(0, -1).some((segment) => segment === '')
		) {
			throw new Error(`portable ZIP entry name escapes the package: ${entry.name}`);
		}
		// Every entry must be extractable as itself, not only the
		// ones this proof reads: an encrypted or exotic-method
		// entry the proof never opens still breaks extraction,
		// and on Windows a trailing-dot/space, ADS-colon or
		// reserved-device name is stripped or redirected onto
		// another file (Fluxer.exe. overwrites Fluxer.exe), so
		// the extracted tree would differ from the proven one.
		if ((entry.flags & 0x1) !== 0) {
			throw new Error(`portable ZIP entry ${entry.name} is encrypted: ${zipPath}`);
		}
		// The recorded Unix mode type must be a regular file,
		// directory or symlink agreeing with the trailing
		// slash: a fifo/device/socket entry, or a directory
		// mode without the slash, extracts as something other
		// than the proven file (or fails partway).
		const modeType = (entry.externalAttrs >>> 16) & 0o170000;
		if (
			modeType !== 0 &&
			modeType !== 0o100000 &&
			modeType !== 0o040000 &&
			modeType !== 0o120000
		) {
			throw new Error(
				`portable ZIP entry ${entry.name} has unsupported mode type ${modeType.toString(8)}: ${zipPath}`,
			);
		}
		if (
			(modeType === 0o040000 && !entry.name.endsWith('/')) ||
			((modeType === 0o100000 || modeType === 0o120000) && entry.name.endsWith('/'))
		) {
			throw new Error(
				`portable ZIP entry ${entry.name} mode type disagrees with its directory slash: ${zipPath}`,
			);
		}
		if (entry.name.endsWith('/') && entry.size !== 0) {
			throw new Error(`portable ZIP directory entry ${entry.name} carries ${entry.size} bytes: ${zipPath}`);
		}
		if (targetPlatform !== 'win32' && entry.rawName.includes('\\')) {
			throw new Error(
				`portable ZIP entry ${JSON.stringify(entry.rawName)} uses backslash separators, which extract as filename characters on ${targetPlatform}: ${zipPath}`,
			);
		}
		if (entry.method !== 0 && entry.method !== 8) {
			throw new Error(`portable ZIP entry ${entry.name} uses unsupported compression method ${entry.method}`);
		}
		if (targetPlatform === 'win32') {
			const relative = entry.name.endsWith('/') ? entry.name.slice(0, -1) : entry.name;
			const problem = relative === '' ? null : rendererPathProblem(relative);
			if (problem != null) {
				throw new Error(
					`portable ZIP entry ${entry.name} has a ${problem} (its extracted layout would differ on Windows)`,
				);
			}
		}
		// A symlink entry must stay inside the package: an absolute or
		// escaping target would point the extracted app at host files.
		// Targets are checked with Windows separators and drive/UNC
		// absolutes too, not only POSIX forms.
		if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
			// Unix mode bits are only honoured when the creator
			// host is Unix; a DOS-host symlink entry extracts as a
			// regular file holding the target text on Windows.
			if (![3, 19].includes((entry.versionMadeBy ?? 0) >> 8)) {
				throw new Error(
					`portable ZIP symlink ${entry.name} was not recorded by a Unix creator host, so extractors disagree on whether it is a link: ${zipPath}`,
				);
			}
			const target = readZipEntry(zipPath, entry).toString('utf8');
			const posixTarget = target.replace(/\\/g, '/');
			const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entry.name), posixTarget));
			if (
				path.posix.isAbsolute(posixTarget) ||
				/^[a-zA-Z]:\//.test(posixTarget) ||
				posixTarget.startsWith('//') ||
				resolved.startsWith('../') ||
				resolved === '..'
			) {
				throw new Error(`portable ZIP symlink ${entry.name} escapes the package: ${target}`);
			}
		}
	}
	const layout = stagedDir
		? resolvePackagedLayout(stagedDir, {platform: targetPlatform})
		: resolvePackagedLayout('.', {platform: targetPlatform});
	const relative = (absolute) =>
		stagedDir ? path.relative(stagedDir, absolute).split(path.sep).join('/') : path.basename(absolute);
	let executableRel = relative(layout.executable);
	let resourcesRel = relative(layout.resourcesDir);
	if (!stagedDir && targetPlatform === 'darwin' && name != null && name !== '') {
		// Without a staged folder the bundle name comes from the
		// ZIP itself, never from the caller's working directory.
		const asarEntry = entries.find((entry) => {
			const parts = entry.name.split('/');
			return (
				parts.length === 5 &&
				parts[0] === name &&
				parts[1].endsWith('.app') &&
				parts[2] === 'Contents' &&
				parts[3] === 'Resources' &&
				parts[4] === 'app.asar'
			);
		});
		if (asarEntry != null) {
			const bundleRel = asarEntry.name.slice(name.length + 1).split('/')[0];
			resourcesRel = `${bundleRel}/Contents/Resources`;
			executableRel = `${bundleRel}/Contents/MacOS/${bundleRel.slice(0, -'.app'.length)}`;
		}
	}
	const engineRel = `${resourcesRel}/studio-engine/${studioEngineBinaryName(targetPlatform)}`;
	const asarRel = `${resourcesRel}/app.asar`;
	const required = [executableRel, engineRel, asarRel, '.portable', 'PORTABLE.md', 'BUILD-METADATA.json'];
	if (targetPlatform === 'linux') required.push(...LINUX_PORTABLE_FILES, 'chrome-sandbox');
	// Root prefix is always the wrapped '<name>/' folder. Accepting
	// an archive-root layout here once let the Windows packager ship
	// a ZIP whose Fluxer.exe was not where the CI launch proof (and
	// the documented extraction layout) looks for it, making the
	// proof unreachable. Fail at packaging time instead.
	if (name == null || name === '') {
		throw new Error('portable ZIP verification requires the package name to check the wrapped root folder.');
	}
	const prefix = `${name}/`;
	if (!byName.has(`${prefix}${executableRel}`)) {
		throw new Error(
			`portable ZIP must wrap the app in the ${prefix} folder (missing ${prefix}${executableRel}); ` +
				`an archive-root layout does not match the extraction layout consumers use. ZIP: ${zipPath}`,
		);
	}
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
	// data/ ships empty apart from the .keep placeholder, whether or
	// not a staged folder is available to reconcile against.
	const zipRelNames = entries
		.filter((entry) => !entry.name.endsWith('/'))
		.map((entry) => (prefix && entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name));
	assertNoDataContamination(zipRelNames, 'portable ZIP');
	const keepEntry = byName.get(`${prefix}data/.keep`);
	if (keepEntry != null && keepEntry.size !== 0) {
		throw new Error(`portable ZIP data/.keep placeholder must be empty (size ${keepEntry.size}).`);
	}
	for (const entryName of [...required, ...(keepEntry != null ? ['data/.keep'] : [])]) {
		const entry = byName.get(`${prefix}${entryName}`);
		if (entry.name.endsWith('/') || ((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
			throw new Error(`portable ZIP required entry ${prefix}${entryName} is not a regular file: ${zipPath}`);
		}
	}
	if (byName.get(`${prefix}PORTABLE.md`).size === 0) {
		throw new Error('portable ZIP PORTABLE.md must not be empty.');
	}
	if (targetPlatform === 'linux') {
		// Disclosure proof from the ZIP bytes themselves, so a
		// ZIP verified without a staged folder cannot ship a
		// launcher/doc the staged proof would reject.
		const launcher = readZipEntry(zipPath, byName.get(`${prefix}fluxer-launcher.sh`)).toString('utf8');
		if (/^\s*exec\b[^\n]*--no-sandbox/m.test(launcher)) {
			throw new Error('fluxer-launcher.sh must not pass --no-sandbox by default.');
		}
		const startup = readZipEntry(zipPath, byName.get(`${prefix}LINUX-STARTUP.md`)).toString('utf8');
		if (!/stock/i.test(startup) || !/glibc 2\.39/i.test(startup)) {
			throw new Error('LINUX-STARTUP.md must disclose the stock Electron build and the glibc 2.39 minimum.');
		}
		const apparmor = readZipEntry(zipPath, byName.get(`${prefix}fluxer.apparmor.profile`)).toString('utf8');
		if (!/^\s*userns\s*,/m.test(apparmor)) {
			throw new Error('fluxer.apparmor.profile must grant the userns permission.');
		}
	}
	// The shipped engine/executable bytes must match the target arch,
	// not just exist under the right name. Their digests are
	// returned so callers chain stage -> ZIP for the binaries
	// themselves, not only through the whole-tree digest.
	const engineBytes = readZipEntry(zipPath, byName.get(`${prefix}${engineRel}`));
	verifyBinaryBytes(engineBytes, {
		platform: targetPlatform,
		arch,
		label: `studio engine inside portable ZIP (${prefix}${engineRel})`,
	});
	const executableBytes = readZipEntry(zipPath, byName.get(`${prefix}${executableRel}`));
	verifyBinaryBytes(executableBytes, {
		platform: targetPlatform,
		arch,
		label: `executable inside portable ZIP (${prefix}${executableRel})`,
	});
	const engineDigest = createHash('sha256').update(engineBytes).digest('hex');
	const executableDigest = createHash('sha256').update(executableBytes).digest('hex');
	verifyBuildMetadataBytes(readZipEntry(zipPath, byName.get(`${prefix}BUILD-METADATA.json`)), {
		platform: targetPlatform,
		arch,
		expectedSourceSha,
		expectedElectronKind,
		expectedName: name,
		expectedVersion,
	});
	if (targetPlatform === 'linux' || targetPlatform === 'darwin') {
		// Everything the user/engine/sandbox must execute needs
		// its execute bit in the ZIP, not just the launcher: a
		// non-exec fluxer/studio-engine/chrome-sandbox is a dead
		// package. A zero mode, or a mode recorded by a non-Unix
		// creator host (the PowerShell shape), is not an
		// executable either: extractors ignore the mode bits
		// and unpack the file with default permissions.
		const executableEntries =
			targetPlatform === 'linux'
				? [executableRel, engineRel, 'chrome-sandbox', 'fluxer-launcher.sh']
				: [executableRel, engineRel];
		// Every other extensionless binary is an execve target
		// too (crashpad handler, macOS helper/framework
		// binaries): a non-exec helper ships dead beside a
		// proven main executable. Extensionless text (LICENSE)
		// is sniffed out by magic, and shared libraries are
		// dlopen'ed without needing an execute bit.
		for (const entry of entries) {
			if (!entry.name.startsWith(prefix) || entry.name.endsWith('/')) continue;
			if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) continue;
			const rel = entry.name.slice(prefix.length);
			if (rel.startsWith('data/') || !isExtensionlessName(rel) || executableEntries.includes(rel)) continue;
			if (detectBinary(readZipEntry(zipPath, entry)) != null) executableEntries.push(rel);
		}
		for (const entryName of executableEntries) {
			const entry = byName.get(`${prefix}${entryName}`);
			const mode = (entry.externalAttrs >>> 16) & 0o7777;
			if ((mode & 0o111) === 0 || ![3, 19].includes((entry.versionMadeBy ?? 0) >> 8)) {
				throw new Error(
					`portable ZIP entry ${prefix}${entryName} is not executable (mode ${mode.toString(8)}, creator host ${(entry.versionMadeBy ?? 0) >> 8}).`,
				);
			}
		}
	}
	let reconciliation = null;
	if (stagedDir) {
		reconciliation = reconcileZipWithStagedDir(zipPath, entries, {
			prefix,
			stagedDir,
			platform: targetPlatform,
			arch,
		});
	} else {
		// Without a staged folder, arch-check the zipped native bytes
		// directly (with one, reconciliation proves ZIP == staged and
		// the staged headers are checked there).
		const zipBuffer = fs.readFileSync(zipPath);
		for (const entry of entries) {
			if (entry.name.endsWith('/')) continue;
			if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) continue;
			const rel = prefix && entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name;
			if (rel.startsWith('data/')) continue;
			if (!isNativeEntryName(rel) && !isExtensionlessName(rel)) continue;
			verifyNativeCandidateBytes(readZipEntry(zipPath, entry, zipBuffer), {
				platform: targetPlatform,
				arch,
				entryName: rel,
				label: `native binary inside portable ZIP (${entry.name})`,
			});
		}
	}
	// The shipped renderer bytes themselves (asar listing +
	// unpacked entries in this ZIP) re-proven against the
	// BUILD_VERSION anchor, not only reconciled with a staged
	// folder: a ZIP verified without one must not ship a stale
	// or web renderer either.
	let zipRendererExpectedSourceSha = expectedSourceSha;
	if (zipRendererExpectedSourceSha == null) {
		try {
			const metadata = JSON.parse(
				readZipEntry(zipPath, byName.get(`${prefix}BUILD-METADATA.json`)).toString('utf8'),
			);
			if (typeof metadata?.sourceSha === 'string') zipRendererExpectedSourceSha = metadata.sourceSha;
		} catch {}
	}
	const renderer = verifyRendererFileMap(
		zipRendererFileMap(zipPath, entries, byName, prefix, resourcesRel),
		expectedRendererVersion,
		`packaged renderer inside portable ZIP (${prefix}${resourcesRel}/app.asar)`,
		{expectedSourceSha: zipRendererExpectedSourceSha, allowPrunedModuleAssets: true},
	);
	const shell = verifyZipShell(zipPath, entries, byName, prefix, resourcesRel, expectedRendererVersion);
	// Whole-ZIP tree counters/digest in the same definition as
	// the staged folder proof, so callers chain stage -> ZIP by
	// digest, not only renderer/shell. Without reconciliation
	// the digest is computed from the inflated entry bytes.
	let treeProof = reconciliation;
	if (treeProof == null) {
		const zipBuffer = fs.readFileSync(zipPath);
		const lines = [];
		let treeBytes = 0;
		let treeFileCount = 0;
		let treeSymlinkCount = 0;
		for (const entry of entries) {
			if (entry.name === prefix) continue;
			if (!entry.name.startsWith(prefix)) {
				throw new Error(`portable ZIP entry ${entry.name} is outside the ${prefix} package root: ${zipPath}`);
			}
			if (entry.name.endsWith('/')) continue;
			const rel = entry.name.slice(prefix.length);
			const content = readZipEntry(zipPath, entry, zipBuffer);
			if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
				treeSymlinkCount += 1;
				lines.push({rel, line: `l\0${rel}\0${content.toString('utf8')}\0`});
			} else {
				treeFileCount += 1;
				treeBytes += content.length;
				lines.push({
					rel,
					line: `f\0${rel}\0${content.length}\0${createHash('sha256').update(content).digest('hex')}\0`,
				});
			}
		}
		lines.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
		const digest = createHash('sha256');
		for (const {line} of lines) digest.update(line);
		treeProof = {
			treeFileDigest: digest.digest('hex'),
			treeFileCount,
			treeSymlinkCount,
			treeBytes,
			reconciledFileCount: 0,
		};
	}
	return {entries, prefix, renderer, shell, executableDigest, engineDigest, entryCount: entries.length, ...treeProof};
}

/**
 * Full reconciliation of ZIP entries against the staged folder:
 * bijection between ZIP file/symlink entries and staged
 * files/symlinks with identical size + CRC, directory entries only
 * for staged directories, nothing outside the root prefix, and an
 * arch check of every staged native binary (whose bytes the CRC
 * match proves are the shipped bytes). All discrepancies are
 * collected and reported together, capped per category.
 */
function reconcileZipWithStagedDir(zipPath, entries, {prefix, stagedDir, platform, arch}) {
	const walked = walkPackageDir(stagedDir);
	const zipBuffer = fs.readFileSync(zipPath);
	const problems = {extra: [], missing: [], mismatched: []};
	const seen = new Set();
	const digestLines = [];
	let reconciledBytes = 0;
	for (const entry of entries) {
		if (prefix && entry.name === prefix) continue; // wrapping-folder entry
		if (prefix && !entry.name.startsWith(prefix)) {
			problems.extra.push(`${entry.name} (outside the ${prefix} package root)`);
			continue;
		}
		const rel = prefix ? entry.name.slice(prefix.length) : entry.name;
		if (entry.name.endsWith('/')) {
			const dirRel = rel.slice(0, -1);
			if (!walked.dirs.has(dirRel)) problems.extra.push(`${entry.name} (no such staged directory)`);
			else if (entry.size !== 0) problems.mismatched.push(`${entry.name} (directory entry with size ${entry.size})`);
			continue;
		}
		seen.add(rel);
		const stagedFile = walked.files.get(rel);
		const stagedLink = walked.symlinks.get(rel);
		if (stagedFile == null && stagedLink == null) {
			problems.extra.push(`${entry.name} (not in the staged folder)`);
			continue;
		}
		const isSymlinkEntry = ((entry.externalAttrs >>> 16) & 0o170000) === 0o120000;
		const modeType = (entry.externalAttrs >>> 16) & 0o170000;
		if (stagedLink != null && modeType !== 0 && !isSymlinkEntry) {
			problems.mismatched.push(`${entry.name} (staged symlink stored as a regular file)`);
			continue;
		}
		if (stagedFile != null && isSymlinkEntry) {
			problems.mismatched.push(`${entry.name} (staged regular file stored as a symlink)`);
			continue;
		}
		// A symlink entry's bytes are its target path; a regular
		// entry's bytes are the file contents. Compare the actual
		// inflated ZIP bytes, not only the central directory's CRC
		// claim: readZipEntry proves the bytes match that claim,
		// and this proves the claim matches the staged folder.
		const stagedBytes =
			stagedLink != null ? Buffer.from(stagedLink.target, 'utf8') : fs.readFileSync(stagedFile.fullPath);
		let zipBytes;
		try {
			zipBytes = readZipEntry(zipPath, entry, zipBuffer);
		} catch (error) {
			problems.mismatched.push(`${entry.name} (${error.message})`);
			continue;
		}
		// Byte equality, not size+CRC: CRC32 collisions are
		// craftable, and both byte strings are already in hand.
		if (!zipBytes.equals(stagedBytes)) {
			problems.mismatched.push(
				`${entry.name} (zip size ${zipBytes.length}/sha256 ${createHash('sha256').update(zipBytes).digest('hex')}, ` +
					`staged size ${stagedBytes.length}/sha256 ${createHash('sha256').update(stagedBytes).digest('hex')})`,
			);
			continue;
		}
		reconciledBytes += stagedLink != null ? 0 : zipBytes.length;
		digestLines.push({
			rel,
			line:
				stagedLink != null
					? `l\0${rel}\0${stagedLink.target}\0`
					: `f\0${rel}\0${zipBytes.length}\0${createHash('sha256').update(zipBytes).digest('hex')}\0`,
		});
	}
	for (const rel of [...walked.files.keys(), ...walked.symlinks.keys()]) {
		if (!seen.has(rel)) problems.missing.push(`${prefix}${rel} (staged but not in the ZIP)`);
	}
	const categories = [
		['extra', 'entries not in the verified staged folder'],
		['missing', 'staged files missing from the ZIP'],
		['mismatched', 'entries differing from the staged folder'],
	].filter(([key]) => problems[key].length > 0);
	if (categories.length > 0) {
		throw new Error(
			[
				`portable ZIP does not match the verified staged folder (${zipPath}):`,
				...categories.flatMap(([key, title]) => [
					`  ${title}:`,
					...problems[key].slice(0, 20).map((line) => `    - ${line}`),
					...(problems[key].length > 20 ? [`    - ... and ${problems[key].length - 20} more`] : []),
				]),
			].join('\n'),
		);
	}
	// Arch-check every native binary that ships. The byte bijection
	// above proves these staged bytes are the ZIP bytes.
	for (const [rel, file] of walked.files) {
		if (rel.startsWith('data/')) continue;
		if (!isNativeEntryName(rel) && !isExtensionlessName(rel)) continue;
		verifyNativeCandidateBytes(readFileHeaderSync(file.fullPath), {
			platform,
			arch,
			entryName: rel,
			label: `native binary inside portable ZIP (${prefix}${rel})`,
		});
	}
	digestLines.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
	const digest = createHash('sha256');
	for (const {line} of digestLines) digest.update(line);
	return Object.freeze({
		treeFileDigest: digest.digest('hex'),
		treeFileCount: walked.files.size,
		treeSymlinkCount: walked.symlinks.size,
		treeBytes: reconciledBytes,
		reconciledFileCount: digestLines.length,
	});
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
function verifyBuildMetadataBytes(buffer, {platform, arch, expectedSourceSha, expectedElectronKind, expectedName, expectedVersion} = {}) {
	let metadata;
	try {
		metadata = JSON.parse(buffer.toString('utf8'));
	} catch {
		throw new Error('BUILD-METADATA.json is not valid JSON.');
	}
	if (metadata?.schemaVersion !== 1) throw new Error('BUILD-METADATA.json schemaVersion must be 1.');
	if (typeof metadata.name !== 'string' || metadata.name.trim() === '') {
		throw new Error('BUILD-METADATA.json name must record the portable package name.');
	}
	if (expectedName != null && metadata.name !== expectedName) {
		throw new Error(`BUILD-METADATA.json name is ${metadata.name}, expected ${expectedName}.`);
	}
	if (metadata.version != null && typeof metadata.version !== 'string') {
		throw new Error('BUILD-METADATA.json version must be a string or null.');
	}
	if (expectedVersion != null && metadata.version !== expectedVersion) {
		throw new Error(
			`BUILD-METADATA.json version is ${metadata.version ?? '(none)'}, expected ${expectedVersion}.`,
		);
	}
	if (platform != null && metadata.platform !== normalizePlatform(platform)) {
		throw new Error(`BUILD-METADATA.json platform is ${metadata.platform}, expected ${normalizePlatform(platform)}.`);
	}
	if (arch != null && metadata.arch !== arch) {
		throw new Error(`BUILD-METADATA.json arch is ${metadata.arch}, expected ${arch}.`);
	}
	if (typeof metadata.sourceSha !== 'string' || !/^[0-9a-f]{40}$/.test(metadata.sourceSha)) {
		throw new Error(
			`RendererSourceShaMissingError: BUILD-METADATA.json sourceSha is missing or not a full commit SHA: ${metadata.sourceSha ?? '(none)'}`,
		);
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
	dataContamination,
	detectBinary,
	inferPlatformArchFromName,
	isNativeEntryName,
	listZipEntries,
	missingDiscordRuntimePackages,
	normalizePlatform,
	readAsarEntriesSync,
	readAsarFileListSync,
	readZipEntry,
	resolvePackagedLayout,
	studioEngineBinaryName,
	verifyAsarNativeBinaries,
	verifyBinaryBytes,
	verifyDiscordRuntime,
	verifyNativeBinaryBytes,
	verifyPackagedAppDir,
	verifyPackagedRenderer,
	verifyPackagedShell,
	verifyRendererDirectory,
	verifyPortableZip,
	verifyStudioEngineBinary,
	walkPackageDir,
};
