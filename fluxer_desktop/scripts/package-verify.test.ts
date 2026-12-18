// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as zlib from 'node:zlib';
import {afterEach, describe, expect, it} from 'vitest';

// Bounded python3 child: every fixture zip is built by a
// python3 subprocess, which previously had no deadline at
// all (inner budget infinite, above the default 5 s test
// timeout). Each child is capped and killed with
// ETIMEDOUT by name instead of hanging the suite. The cap
// is 20 s, not the earlier 4 s: run 50191831559
// (2026.1216.92) proved 4 s below the cold python3 spawn
// on windows-11-arm under parallel workers -- the first
// spawn in this file, zipping a fixture of a few hundred
// bytes, was killed at 4 s while the same test took
// 1,436 ms total on x64 and the other 36 tests in the
// file passed on arm64. The calls are sequential within a
// test, so the outer budget must cover the CUMULATIVE
// inner total (06 re-audit: the worst test runs 7
// children): every test that spawns python3 carries an
// explicit outer of calls x 20 s + 10 s margin
// (1 call 30 s, 2 calls 50 s, 3 calls 70 s, 4 calls 90 s,
// 5 calls 110 s, 7 calls 150 s). These are ceilings for a
// hung child, not expected durations.
function python3Sync(args: Array<string>): void {
	execFileSync('python3', args, {timeout: 20_000, killSignal: 'SIGTERM'});
}

const require = createRequire(import.meta.url);
const {
	DISCORD_RUNTIME_PACKAGES,
	detectBinary,
	elfGlibcRequirements,
	verifyBinaryBytes,
	verifyBuildMetadataBytes,
	verifyNativeBinaryBytes,
	verifyPackagedAppDir,
	verifyPackagedRenderer,
	verifyPortableZip,
	verifyRendererDirectory,
	verifyPortableZipGlibc,
} = require('./package-verify.cjs') as {
	DISCORD_RUNTIME_PACKAGES: Array<string>;
	detectBinary: (buffer: Buffer) => {format: string; archs: Array<string>} | null;
	elfGlibcRequirements: (buffer: Buffer) => Array<{name: string}>;
	verifyBinaryBytes: (buffer: Buffer, options: {platform: string; arch: string; label: string}) => unknown;
	verifyBuildMetadataBytes: (buffer: Buffer, options: Record<string, unknown>) => unknown;
	verifyNativeBinaryBytes: (buffer: Buffer, options: {platform: string; arch: string; label: string}) => unknown;
	verifyPackagedAppDir: (dir: string, options: Record<string, unknown>) => unknown;
	verifyPackagedRenderer: (
		dir: string,
		options?: Record<string, unknown>,
	) => {version: string; digest: string; verifiedAssetCount: number; fileCount: number};
	verifyRendererDirectory: (
		dir: string,
		options?: Record<string, unknown>,
	) => {version: string; digest: string; verifiedAssetCount: number; fileCount: number};
	verifyPortableZip: (zip: string, options: Record<string, unknown>) => unknown;
	verifyPortableZipGlibc: (zip: string, options?: Record<string, unknown>) => Array<unknown>;
};

function pe(machine: number): Buffer {
	const buffer = Buffer.alloc(256);
	buffer[0] = 0x4d;
	buffer[1] = 0x5a;
	buffer.writeUInt32LE(128, 0x3c);
	buffer.write('PE\0\0', 128, 'ascii');
	buffer.writeUInt16LE(machine, 132);
	return buffer;
}

function elf(machine: number): Buffer {
	const buffer = Buffer.alloc(64);
	buffer[0] = 0x7f;
	buffer.write('ELF', 1, 'ascii');
	buffer[4] = 2;
	buffer[5] = 1;
	buffer.writeUInt16LE(machine, 18);
	return buffer;
}

const RENDERER_VERSION = '1.2.3';
const RENDERER_SOURCE_SHA = 'a'.repeat(40);

/** Desktop renderer files as packaged: dist/renderer/**, unpacked. */
function rendererFiles(version: string = RENDERER_VERSION): Array<[string, Buffer]> {
	const entry = 'console.log("desktop entry");';
	const files: Array<[string, Buffer]> = [
		[
			'dist/renderer/index.html',
			Buffer.from(
				'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4"></head>' +
					'<body><script type="module" src="/assets/main.js"></script></body></html>',
			),
		],
		['dist/renderer/assets/main.js', Buffer.from(entry)],
		['dist/renderer/version.json', Buffer.from(JSON.stringify({version}))],
	];
	// New generation shape: every file except module-map.json
	// itself listed with its sha256, build.sourceSha stamped
	// (matching the BUILD-METADATA sourceSha fixtures).
	const assets = Object.fromEntries(
		files.map(([relative, content]) => [
			relative.slice('dist/renderer/'.length),
			createHash('sha256').update(content).digest('hex'),
		]),
	);
	return [
		...files,
		[
			'dist/renderer/module-map.json',
			Buffer.from(
				JSON.stringify({
					build: {version, channel: 'stable', desktopRenderer: true, sourceSha: RENDERER_SOURCE_SHA},
					assets,
				}),
			),
		],
	];
}

/** Write the unpacked renderer tree next to app.asar, as electron-builder does. */
function writePackagedRenderer(app: string, version: string = RENDERER_VERSION): void {
	for (const [relative, content] of rendererFiles(version)) {
		const target = path.join(app, 'resources', 'app.asar.unpacked', ...relative.split('/'));
		fs.mkdirSync(path.dirname(target), {recursive: true});
		fs.writeFileSync(target, content);
	}
}

/** Shell bundle files as packaged: package.json + dist/main|preload|engine. */
function shellFiles(version: string = RENDERER_VERSION): Array<[string, Buffer]> {
	return [
		['package.json', Buffer.from(JSON.stringify({name: 'fluxer_desktop', version, main: 'dist/main/index.js'}))],
		[
			'dist/build-info.json',
			Buffer.from(JSON.stringify({buildVersion: version, buildChannel: 'stable', offlineBuild: false, modulesEnabled: false, sourceSha: RENDERER_SOURCE_SHA})),
		],
		['dist/main/index.js', Buffer.from('main entry')],
		['dist/main/Bootstrap.js', Buffer.from('bootstrap')],
		['dist/main/MainApp.js', Buffer.from('main app')],
		['dist/preload/index.cjs', Buffer.from('preload')],
		['dist/preload/legacy-harvest.cjs', Buffer.from('legacy harvest preload')],
		['dist/preload/region-select.cjs', Buffer.from('region select preload')],
		['dist/preload/splash.cjs', Buffer.from('splash preload')],
		['dist/engine/AccountEngine.cjs', Buffer.from('account engine')],
		['dist/engine/FavoritesCopier.cjs', Buffer.from('favorites copier')],
		['dist/splash/index.html', Buffer.from('<html>splash</html>')],
		['dist/splash/index.css', Buffer.from('body{}')],
		['dist/splash/symbol.svg', Buffer.from('<svg></svg>')],
		['dist/splash/fonts/FluxerSans-Medium.woff2', Buffer.from('font-medium')],
		['dist/splash/fonts/FluxerSans-Regular.woff2', Buffer.from('font-regular')],
	];
}

function asar(
	files: Array<string>,
	options: {
		shellVersion?: string;
		rendererVersion?: string;
		packedRenderer?: boolean;
		omitShell?: boolean;
		extraShellFiles?: Array<[string, Buffer]>;
		wrongIntegrityBlocks?: boolean;
		splashHtml?: string;
	} = {},
): Buffer {
	const tree: {files: Record<string, unknown>} = {files: {}};
	const packedContents: Array<Buffer> = [];
	let packedOffset = 0;
	const packedLeaf = (content: Buffer): Record<string, unknown> => {
		const leaf = {size: content.length, offset: String(packedOffset)};
		packedContents.push(content);
		packedOffset += content.length;
		return leaf;
	};
	const entries: Array<[string, Record<string, unknown>]> = [
		...files.map((file): [string, Record<string, unknown>] => [file, {size: 0, offset: '0'}]),
		...(options.omitShell
			? []
			: shellFiles(options.shellVersion).map(([file, content]): [string, Record<string, unknown>] => {
					const effective =
						file === 'dist/splash/index.html' && options.splashHtml != null
							? Buffer.from(options.splashHtml)
							: content;
					const leaf = packedLeaf(effective);
					if (options.wrongIntegrityBlocks && file === 'dist/main/index.js') {
						leaf.integrity = {
							algorithm: 'SHA256',
							hash: createHash('sha256').update(effective).digest('hex'),
							blockSize: 4,
							blocks: ['0'.repeat(64)],
						};
					}
					return [file, leaf];
				})),
		...(options.extraShellFiles ?? []).map(([file, content]): [string, Record<string, unknown>] => [file, packedLeaf(content)]),
		...rendererFiles(options.rendererVersion).map(([file, content]): [string, Record<string, unknown>] => [
			file,
			options.packedRenderer ? packedLeaf(content) : {size: content.length, offset: '0', unpacked: true},
		]),
	];
	for (const [file, leaf] of entries) {
		let node = tree;
		const parts = file.split('/');
		parts.forEach((part, index) => {
			const existing = node.files[part] as typeof tree | undefined;
			node.files[part] = existing ?? (index === parts.length - 1 ? leaf : {files: {}});
			node = node.files[part] as typeof tree;
		});
	}
	const header = Buffer.from(JSON.stringify(tree));
	// Real asar pickle framing: the JSON string is padded to a
	// 4-byte boundary and file data starts after the padding.
	const paddedHeaderLength = Math.ceil(header.length / 4) * 4;
	const prefix = Buffer.alloc(16);
	prefix.writeUInt32LE(4, 0);
	prefix.writeUInt32LE(8 + paddedHeaderLength, 4);
	prefix.writeUInt32LE(4 + paddedHeaderLength, 8);
	prefix.writeUInt32LE(header.length, 12);
	return Buffer.concat([prefix, header, Buffer.alloc(paddedHeaderLength - header.length), ...packedContents]);
}

/** Minimal ELF64 x64 with a .gnu.version_r section naming `versions`. */
function elfWithGlibc(versions: Array<string>): Buffer {
	const strings = ['', 'libc.so.6', ...versions];
	const strtab = Buffer.from(`${strings.join('\0')}\0`, 'utf8');
	const stringOffset = (value: string) => strtab.indexOf(`${value}\0`);
	const verneedSize = 16 + versions.length * 16;
	const strtabOffset = 64;
	const verneedOffset = strtabOffset + strtab.length;
	const sectionHeaderOffset = verneedOffset + verneedSize;
	const buffer = Buffer.alloc(sectionHeaderOffset + 3 * 64);
	buffer[0] = 0x7f;
	buffer.write('ELF', 1, 'ascii');
	buffer[4] = 2; // 64-bit
	buffer[5] = 1; // little-endian
	buffer.writeUInt16LE(62, 18); // x86-64
	buffer.writeBigUInt64LE(BigInt(sectionHeaderOffset), 0x28); // e_shoff
	buffer.writeUInt16LE(64, 0x3a); // e_shentsize
	buffer.writeUInt16LE(3, 0x3c); // e_shnum
	strtab.copy(buffer, strtabOffset);
	// Verneed entry, then one Vernaux per version.
	buffer.writeUInt16LE(1, verneedOffset);
	buffer.writeUInt16LE(versions.length, verneedOffset + 2);
	buffer.writeUInt32LE(stringOffset('libc.so.6'), verneedOffset + 4);
	buffer.writeUInt32LE(16, verneedOffset + 8);
	versions.forEach((version, index) => {
		const offset = verneedOffset + 16 + index * 16;
		buffer.writeUInt32LE(stringOffset(version), offset + 8);
		buffer.writeUInt32LE(index === versions.length - 1 ? 0 : 16, offset + 12);
	});
	const section = (index: number, type: number, offset: number, size: number, link: number) => {
		const base = sectionHeaderOffset + index * 64;
		buffer.writeUInt32LE(type, base + 4);
		buffer.writeBigUInt64LE(BigInt(offset), base + 0x18);
		buffer.writeBigUInt64LE(BigInt(size), base + 0x20);
		buffer.writeUInt32LE(link, base + 0x28);
	};
	section(1, 0x6ffffffe, verneedOffset, verneedSize, 2); // SHT_GNU_verneed -> strtab
	section(2, 3, strtabOffset, strtab.length, 0); // SHT_STRTAB
	return buffer;
}

// Record an explicit Unix mode + creator host for every entry so
// the ZIP exec-bit proof means the same on a Windows host (where
// chmod and st_mode carry no execute bit) as on POSIX. Callers
// state the intended mode of executable entries via modeOverrides
// (relative POSIX path -> permission bits); other entries keep
// their on-disk mode.
function zipOf(
	root: string,
	zipPath: string,
	prefix: string,
	modeOverrides: Record<string, number> = {},
): void {
	python3Sync([
		'-c',
		[
			'import os, stat, zipfile',
			`root = ${JSON.stringify(root)}`,
			`prefix = ${JSON.stringify(prefix)}`,
			`overrides = ${JSON.stringify(modeOverrides)}`,
			`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
			'    for dp, dn, fn in os.walk(root):',
			'        for f in fn:',
			'            full = os.path.join(dp, f)',
			'            rel = os.path.relpath(full, root).replace(os.sep, "/")',
			'            info = zipfile.ZipInfo(prefix + rel)',
			'            info.create_system = 3',
			'            mode = overrides.get(rel, stat.S_IMODE(os.stat(full).st_mode))',
			'            info.external_attr = (0o100000 | mode) << 16',
			"            with open(full, 'rb') as fh:",
			'                z.writestr(info, fh.read())',
		].join('\n'),
	]);
}

describe('package verification (release gate)', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function stagedWinApp(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-verify-'));
		dirs.push(root);
		const app = path.join(root, 'win-unpacked');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.writeFileSync(path.join(app, 'Fluxer.exe'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0x8664));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		return app;
	}

	it('detects PE/ELF architectures and rejects wrong-arch binaries', () => {
		expect(detectBinary(pe(0x8664))).toEqual({format: 'pe', archs: ['x64']});
		expect(detectBinary(elf(183))?.archs).toEqual(['arm64']);
		expect(() => verifyBinaryBytes(pe(0xaa64), {platform: 'win32', arch: 'x64', label: 'studio engine'})).toThrow(
			/built for arm64/,
		);
		expect(() => verifyBinaryBytes(elf(62), {platform: 'win32', arch: 'x64', label: 'studio engine'})).toThrow(
			/elf binary/,
		);
	});

	it('passes a complete packaged app and fails on wrong-arch engine', () => {
		const app = stagedWinApp();
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).not.toThrow();
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0xaa64));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/studio engine.*arm64/s);
	});

	it('uses lowercase fluxer executable on Linux even with productFilename Fluxer', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-verify-'));
		dirs.push(root);
		const app = path.join(root, 'linux-unpacked');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.writeFileSync(path.join(app, 'fluxer'), elf(62));
		fs.writeFileSync(path.join(app, 'chrome-sandbox'), elf(62));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), elf(62));
		for (const file of ['fluxer', 'chrome-sandbox', 'resources/studio-engine/studio-engine']) {
			fs.chmodSync(path.join(app, file), 0o755);
		}
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-linux-x64-gnu'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'linux',
				arch: 'x64',
				productFilename: 'Fluxer',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
	});

	it('fails when the studio engine or Discord runtime is missing', () => {
		const app = stagedWinApp();
		fs.rmSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/studio engine.*missing/s);
		const app2 = stagedWinApp();
		fs.writeFileSync(path.join(app2, 'resources', 'app.asar'), asar(['node_modules/discord.js/package.json']));
		writePackagedRenderer(app2);
		expect(() =>
			verifyPackagedAppDir(app2, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/Discord runtime.*@discordjs\/voice/s);
	});

	it('verifies the portable ZIP contents against the staged folder', () => {
		const app = stagedWinApp();
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.mkdirSync(path.join(app, 'data'));
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		fs.writeFileSync(
			path.join(app, 'BUILD-METADATA.json'),
			JSON.stringify({
				schemaVersion: 1,
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				sourceSha: 'a'.repeat(40),
				electron: {kind: 'patched', disclosure: 'The bundled Electron is the patched Electron build.'},
			}),
		);
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
		const zipPath = path.join(path.dirname(app), 'Fluxer-Portable-win-x64.zip');
		python3Sync([
			'-c',
			[
				'import os, zipfile',
				`root = ${JSON.stringify(app)}`,
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
				'    for dp, dn, fn in os.walk(root):',
				'        for f in fn:',
				'            full = os.path.join(dp, f)',
				"            z.write(full, 'Fluxer-Portable-win-x64/' + os.path.relpath(full, root))",
			].join('\n'),
		]);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
		// A ZIP without .portable/data/docs must fail.
		const badZip = path.join(path.dirname(app), 'bad.zip');
		python3Sync([
			'-c',
			`import zipfile\nwith zipfile.ZipFile(${JSON.stringify(badZip)}, 'w') as z: z.writestr('Fluxer.exe', 'x')`,
		]);
		expect(() =>
			verifyPortableZip(badZip, {
				name: 'bad',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/must wrap the app/);
		const dupZip = path.join(path.dirname(app), 'dup.zip');
		python3Sync([
			'-c',
			`import warnings, zipfile\nwarnings.filterwarnings('ignore')\nwith zipfile.ZipFile(${JSON.stringify(dupZip)}, 'w') as z:\n    z.writestr('Fluxer.exe', 'x')\n    z.writestr('Fluxer.exe', 'y')`,
		]);
		expect(() =>
			verifyPortableZip(dupZip, {
				name: 'dup',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/duplicate entries/);
	}, 70_000);

	it('reads GLIBC version needs from ELF and enforces the ZIP ceiling', () => {
		expect(elfGlibcRequirements(elfWithGlibc(['GLIBC_2.34', 'GLIBC_2.39'])).map((v) => v.name)).toEqual([
			'GLIBC_2.34',
			'GLIBC_2.39',
		]);
		expect(elfGlibcRequirements(Buffer.from('not an elf'))).toEqual([]);
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-glibc-'));
		dirs.push(root);
		const app = path.join(root, 'Fluxer-Portable-linux-x64');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.writeFileSync(path.join(app, 'fluxer'), elfWithGlibc(['GLIBC_2.39']));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), elfWithGlibc(['GLIBC_2.34']));
		fs.writeFileSync(path.join(app, 'libexample.so.1'), elfWithGlibc(['GLIBC_2.17']));
		fs.writeFileSync(path.join(app, 'chrome_crashpad_handler'), elfWithGlibc(['GLIBC_2.39']));
		const zipPath = path.join(root, 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-linux-x64/');
		expect(verifyPortableZipGlibc(zipPath)).toHaveLength(4);
		// An extensionless helper over the ceiling also fails.
		fs.writeFileSync(path.join(app, 'chrome_crashpad_handler'), elfWithGlibc(['GLIBC_2.40']));
		const handlerZip = path.join(root, 'handler.zip');
		zipOf(app, handlerZip, 'Fluxer-Portable-linux-x64/');
		expect(() => verifyPortableZipGlibc(handlerZip)).toThrow(/chrome_crashpad_handler requires GLIBC_2\.40/);
		fs.writeFileSync(path.join(app, 'chrome_crashpad_handler'), elfWithGlibc(['GLIBC_2.39']));
		// One ELF over the Ubuntu 24.04 ceiling fails the whole ZIP.
		fs.writeFileSync(path.join(app, 'libexample.so.1'), elfWithGlibc(['GLIBC_2.40']));
		const badZip = path.join(root, 'bad.zip');
		zipOf(app, badZip, 'Fluxer-Portable-linux-x64/');
		expect(() => verifyPortableZipGlibc(badZip)).toThrow(/libexample\.so\.1 requires GLIBC_2\.40/);
		// A ZIP with no ELF at all must not pass silently.
		const emptyDir = path.join(root, 'empty');
		fs.mkdirSync(emptyDir);
		fs.writeFileSync(path.join(emptyDir, 'readme.txt'), 'x');
		const emptyZip = path.join(root, 'empty.zip');
		zipOf(emptyDir, emptyZip, '');
		expect(() => verifyPortableZipGlibc(emptyZip)).toThrow(/no ELF/);
	}, 90_000);

	it('requires Linux launcher/AppArmor/metadata and checks SHA + stock disclosure', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-linux-'));
		dirs.push(root);
		const app = path.join(root, 'linux-unpacked');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.mkdirSync(path.join(app, 'data'));
		fs.writeFileSync(path.join(app, 'fluxer'), elfWithGlibc(['GLIBC_2.39']));
		fs.writeFileSync(path.join(app, 'chrome-sandbox'), elfWithGlibc(['GLIBC_2.34']));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), elfWithGlibc(['GLIBC_2.34']));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-linux-x64-gnu'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		const options = {platform: 'linux', arch: 'x64', portable: true, expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		for (const file of ['fluxer', 'chrome-sandbox', 'resources/studio-engine/studio-engine']) {
			fs.chmodSync(path.join(app, file), 0o755);
		}
		// Missing launcher/profile/startup doc/metadata fails.
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/BUILD-METADATA\.json|fluxer-launcher\.sh/);
		const packagingDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'packaging', 'linux');
		for (const file of ['fluxer-launcher.sh', 'fluxer.apparmor.profile', 'LINUX-STARTUP.md']) {
			fs.copyFileSync(path.join(packagingDir, file), path.join(app, file));
		}
		// The shipped launcher must not default to --no-sandbox and
		// must disclose the stock Electron build.
		const launcher = fs.readFileSync(path.join(app, 'fluxer-launcher.sh'), 'utf8');
		expect(launcher).not.toMatch(/^\s*exec\b[^\n]*--no-sandbox/m);
		expect(launcher).toMatch(/stock Electron/);
		const sha = 'a'.repeat(40);
		const metadata = {
			schemaVersion: 1,
			name: 'Fluxer-Portable-linux-x64',
			platform: 'linux',
			arch: 'x64',
			sourceSha: sha,
			electron: {
				kind: 'stock',
				disclosure: 'The bundled Electron is the stock Electron build.',
			},
			glibcCeiling: 'GLIBC_2.39',
			minimumEnvironment: 'Ubuntu 24.04 LTS equivalent',
		};
		fs.writeFileSync(path.join(app, 'BUILD-METADATA.json'), JSON.stringify(metadata));
		for (const file of ['fluxer', 'chrome-sandbox', 'fluxer-launcher.sh', 'resources/studio-engine/studio-engine']) {
			fs.chmodSync(path.join(app, file), 0o755);
		}
		expect(() =>
			verifyPackagedAppDir(app, {...options, expectedSourceSha: sha, expectedElectronKind: 'stock'}),
		).not.toThrow();
		// A non-executable engine is a dead package, not a
		// present one; an escaping/dangling symlink loads bytes
		// the proof never read. The directory mode check only
		// runs where the host records Unix modes (the verifier
		// itself skips it on a win32 host); the ZIP exec-bit
		// assertions below run on every host via explicit
		// recorded modes.
		if (process.platform !== 'win32') {
			fs.chmodSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), 0o644);
			expect(() => verifyPackagedAppDir(app, options)).toThrow(/studio engine is not executable/);
			fs.chmodSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), 0o755);
		}
		fs.symlinkSync('/etc/hostname', path.join(app, 'evil-link'));
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/symlink evil-link escapes/);
		fs.rmSync(path.join(app, 'evil-link'));
		fs.symlinkSync('no-such-file', path.join(app, 'evil-link'));
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/symlink evil-link dangles/);
		fs.rmSync(path.join(app, 'evil-link'));
		expect(() => verifyPackagedAppDir(app, {...options, expectedSourceSha: 'b'.repeat(40)})).toThrow(
			/does not match the expected commit/,
		);
		expect(() =>
			verifyBuildMetadataBytes(
				Buffer.from(JSON.stringify({...metadata, electron: {kind: 'stock', disclosure: 'bundled'}})),
				{platform: 'linux', arch: 'x64'},
			),
		).toThrow(/disclose that the bundled Electron is the stock/);
		for (const file of ['fluxer', 'chrome-sandbox', 'fluxer-launcher.sh', 'resources/studio-engine/studio-engine']) {
			fs.chmodSync(path.join(app, file), 0o755);
		}
		const execModes = {
			fluxer: 0o755,
			'chrome-sandbox': 0o755,
			'fluxer-launcher.sh': 0o755,
			'resources/studio-engine/studio-engine': 0o755,
			chrome_crashpad_handler: 0o755,
		};
		const zipPath = path.join(root, 'Fluxer-Portable-linux-x64.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-linux-x64/', execModes);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-linux-x64',
				platform: 'linux',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
				expectedSourceSha: sha,
				expectedElectronKind: 'stock',
			}),
		).not.toThrow();
		expect(verifyPortableZipGlibc(zipPath)).toHaveLength(3);
		// A ZIP whose executable entry lost its execute bit
		// (or never recorded a Unix mode) unpacks dead.
		fs.chmodSync(path.join(app, 'fluxer'), 0o644);
		const deadZip = path.join(root, 'dead.zip');
		zipOf(app, deadZip, 'Fluxer-Portable-linux-x64/', {...execModes, fluxer: 0o644});
		expect(() =>
			verifyPortableZip(deadZip, {
				name: 'Fluxer-Portable-linux-x64',
				platform: 'linux',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/fluxer is not executable/);
		fs.chmodSync(path.join(app, 'fluxer'), 0o755);
		// An extensionless helper binary (crashpad handler) is
		// an execve target too: non-exec ships dead beside a
		// proven main executable, in the directory and the ZIP.
		fs.writeFileSync(path.join(app, 'chrome_crashpad_handler'), elfWithGlibc(['GLIBC_2.39']));
		if (process.platform !== 'win32') {
			fs.chmodSync(path.join(app, 'chrome_crashpad_handler'), 0o644);
			expect(() => verifyPackagedAppDir(app, options)).toThrow(
				/chrome_crashpad_handler\) is not executable/,
			);
		}
		const helperZip = path.join(root, 'helper.zip');
		zipOf(app, helperZip, 'Fluxer-Portable-linux-x64/', {
			...execModes,
			chrome_crashpad_handler: 0o644,
		});
		expect(() =>
			verifyPortableZip(helperZip, {
				name: 'Fluxer-Portable-linux-x64',
				platform: 'linux',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/chrome_crashpad_handler is not executable/);
		fs.chmodSync(path.join(app, 'chrome_crashpad_handler'), 0o755);
		expect(() => verifyPackagedAppDir(app, options)).not.toThrow();
	}, 70_000);
});

describe('package verification (Windows ZIP shape)', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function stagedWinPortable(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-win-'));
		dirs.push(root);
		const app = path.join(root, 'Fluxer-Portable-win-x64');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.mkdirSync(path.join(app, 'data'), {recursive: true});
		fs.writeFileSync(path.join(app, 'Fluxer.exe'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0x8664));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		fs.writeFileSync(
			path.join(app, 'BUILD-METADATA.json'),
			JSON.stringify({
				schemaVersion: 1,
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				sourceSha: 'a'.repeat(40),
				electron: {kind: 'unknown', disclosure: 'The bundled Electron kind was not recorded.'},
			}),
		);
		return app;
	}

	it('accepts the PowerShell CreateFromDirectory ZIP shape (wrapped folder, backslashes, DOS attrs)', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'Fluxer-Portable-win-x64.zip');
		// .NET ZipFile.CreateFromDirectory with includeBaseDirectory
		// archives under the wrapping '<name>/' folder (the layout the
		// CI launch proof extracts), .NET Framework writes backslash
		// entry names, and external attributes carry DOS bits in the
		// low byte with no Unix mode.
		python3Sync([
			'-c',
			[
				'import os, zipfile',
				`root = ${JSON.stringify(app)}`,
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
				'    for dp, dn, fn in os.walk(root):',
				'        for f in fn:',
				'            full = os.path.join(dp, f)',
				"            info = zipfile.ZipInfo(('Fluxer-Portable-win-x64/' + os.path.relpath(full, root)).replace(os.sep, '\\\\'))",
				'            info.create_system = 0',
				'            info.external_attr = 0x20',
				'            z.writestr(info, open(full, "rb").read())',
				"    info = zipfile.ZipInfo('Fluxer-Portable-win-x64\\\\data\\\\')",
				'    info.create_system = 0',
				'    info.external_attr = 0x10',
				"    z.writestr(info, b'')",
			].join('\n'),
		]);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
				expectedSourceSha: 'a'.repeat(40),
				expectedElectronKind: 'unknown',
			}),
		).not.toThrow();
	}, 30_000);

	it('rejects case-only duplicate entries on win32 and Windows symlink escapes', () => {
		const app = stagedWinPortable();
		const caseDupZip = path.join(path.dirname(app), 'case-dup.zip');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(caseDupZip)}, 'w') as z:`,
				"    z.writestr('Fluxer.exe', 'x')",
				"    z.writestr('fluxer.exe', 'y')",
			].join('\n'),
		]);
		expect(() =>
			verifyPortableZip(caseDupZip, {
				name: 'case-dup',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/duplicate entries/);
		// The same archive is not a duplicate failure on Linux (it
		// fails later for the missing wrapped root folder instead).
		expect(() =>
			verifyPortableZip(caseDupZip, {
				name: 'case-dup',
				platform: 'linux',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/must wrap the app/);
		for (const target of ['C:\\\\evil\\\\payload', '..\\\\..\\\\evil', '\\\\\\\\host\\\\share\\\\evil']) {
			const linkZip = path.join(path.dirname(app), 'link.zip');
			python3Sync([
				'-c',
				[
					'import zipfile',
					`with zipfile.ZipFile(${JSON.stringify(linkZip)}, 'w') as z:`,
					"    info = zipfile.ZipInfo('resources/link')",
					'    info.create_system = 3',
					'    info.external_attr = 0o120777 << 16',
					`    z.writestr(info, ${JSON.stringify(target)})`,
				].join('\n'),
			]);
			expect(() =>
				verifyPortableZip(linkZip, {
					name: 'link',
					platform: 'win32',
					arch: 'x64',
					expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
				}),
			).toThrow(/escapes the package/);
		}
	}, 90_000);

	it('rejects Unicode Path extras, disk-start and masked-header flags extractors would follow', () => {
		const app = stagedWinPortable();
		const craft = (
			zipPath: string,
			unicodeName: string | null,
			disk: number,
			flags: number,
			extraId = 0,
			localVersion = 20,
			centralVersion = 20,
		) => {
			python3Sync([
				'-c',
				[
					'import binascii, struct',
					"name = b'Fluxer-Portable-win-x64/LICENSE'",
					"data = b'license\\n'",
					'crc = binascii.crc32(data) & 0xffffffff',
					'extra = b""',
					...(extraId === 0
						? []
						: [`extra = struct.pack("<HH", ${extraId}, 4) + b"\\x00" * 4`]),
					...(unicodeName == null
						? []
						: [
								`payload = b"\\x01" + struct.pack("<I", binascii.crc32(name) & 0xffffffff) + ${JSON.stringify(unicodeName)}.encode()`,
								'extra = struct.pack("<HH", 0x7075, len(payload)) + payload',
							]),
					`local = struct.pack("<IHHHHHIIIHH", 0x04034b50, ${localVersion}, ${flags}, 0, 0, 0, crc, len(data), len(data), len(name), len(extra)) + name + extra + data`,
					`central = struct.pack("<IHHHHHHIIIHHHHHII", 0x02014b50, 20, ${centralVersion}, ${flags}, 0, 0, 0, crc, len(data), len(data), len(name), len(extra), 0, ${disk}, 0, 0, 0) + name + extra`,
					'eocd = struct.pack("<IHHHHIIH", 0x06054b50, 0, 0, 1, 1, len(central), len(local), 0)',
					`open(${JSON.stringify(zipPath)}, "wb").write(local + central + eocd)`,
				].join('\n'),
			]);
		};
		const options = {
			name: 'Fluxer-Portable-win-x64',
			platform: 'win32',
			arch: 'x64',
			expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
		};
		// A Unicode Path extra naming Fluxer.exe beside a proven
		// LICENSE entry extracts over the executable in tools
		// that prefer it; the recorded name alone is not proof.
		const evilZip = path.join(path.dirname(app), 'unicode-path.zip');
		craft(evilZip, 'Fluxer-Portable-win-x64/Fluxer.exe', 0, 0);
		expect(() => verifyPortableZip(evilZip, options)).toThrow(/Unicode Path extra field disagrees/);
		// The Info-ZIP shape restating the recorded name exactly
		// is accepted as a name (this archive then fails only
		// for the missing wrapped executable).
		const okZip = path.join(path.dirname(app), 'unicode-path-ok.zip');
		craft(okZip, 'Fluxer-Portable-win-x64/LICENSE', 0, 0);
		expect(() => verifyPortableZip(okZip, options)).toThrow(/must wrap the app/);
		const diskZip = path.join(path.dirname(app), 'disk.zip');
		craft(diskZip, null, 1, 0);
		expect(() => verifyPortableZip(diskZip, options)).toThrow(/multi-disk/);
		const maskedZip = path.join(path.dirname(app), 'masked.zip');
		craft(maskedZip, null, 0, 0x2000);
		expect(() => verifyPortableZip(maskedZip, options)).toThrow(/unsupported general-purpose flags/);
		// An ASi Unix extra carries a mode/symlink target some
		// extractors prefer over the external attributes the
		// proof reads; only timestamp/uid-gid/Unicode extras
		// that cannot change the extracted tree are proven.
		const asiZip = path.join(path.dirname(app), 'asi-extra.zip');
		craft(asiZip, null, 0, 0, 0x756e);
		expect(() => verifyPortableZip(asiZip, options)).toThrow(/unsupported extra field 0x756e/);
		// Local and central version-needed must agree, and a
		// version beyond the proven feature set is refused by
		// name instead of extracting differently per tool.
		const versionZip = path.join(path.dirname(app), 'version-needed.zip');
		craft(versionZip, null, 0, 0, 0, 20, 45);
		expect(() => verifyPortableZip(versionZip, options)).toThrow(/local header disagrees/);
		const futureZip = path.join(path.dirname(app), 'future-version.zip');
		craft(futureZip, null, 0, 0, 0, 63, 63);
		expect(() => verifyPortableZip(futureZip, options)).toThrow(/needs extractor version 63/);
	}, 150_000);

	it('ignores EOCD signature bytes inside the archive comment', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'commented.zip');
		python3Sync([
			'-c',
			[
				'import os, zipfile',
				`root = ${JSON.stringify(app)}`,
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
				'    for dp, dn, fn in os.walk(root):',
				'        for f in fn:',
				'            full = os.path.join(dp, f)',
				"            z.write(full, 'Fluxer-Portable-win-x64/' + os.path.relpath(full, root))",
				"    z.comment = b'PK\\x05\\x06' + b'\\x00' * 30",
			].join('\n'),
		]);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				stagedDir: app,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
	}, 30_000);
});

describe('package verification (full ZIP reconciliation, data, native arch)', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function stagedWinPortable(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-full-'));
		dirs.push(root);
		const app = path.join(root, 'Fluxer-Portable-win-x64');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.mkdirSync(path.join(app, 'data'), {recursive: true});
		fs.writeFileSync(path.join(app, 'Fluxer.exe'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'LICENSE'), 'license text\n');
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0x8664));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		fs.writeFileSync(
			path.join(app, 'BUILD-METADATA.json'),
			JSON.stringify({
				schemaVersion: 1,
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				sourceSha: 'a'.repeat(40),
				electron: {kind: 'unknown', disclosure: 'The bundled Electron kind was not recorded.'},
			}),
		);
		return app;
	}

	const zipOptions = (app: string) => ({
		name: 'Fluxer-Portable-win-x64',
		platform: 'win32',
		arch: 'x64',
		stagedDir: app,
		expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
	});

	it('reconciles every ZIP entry against the staged folder', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).not.toThrow();

		// An extra entry that was never staged/verified must fail,
		// even though every required entry is present and correct.
		const extraZip = path.join(path.dirname(app), 'extra.zip');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`import shutil; shutil.copy(${JSON.stringify(zipPath)}, ${JSON.stringify(extraZip)})`,
				`with zipfile.ZipFile(${JSON.stringify(extraZip)}, 'a') as z:`,
				"    z.writestr('Fluxer-Portable-win-x64/evil.dll', b'x')",
				"    z.writestr('outside.txt', b'x')",
			].join('\n'),
		]);
		expect(() => verifyPortableZip(extraZip, zipOptions(app))).toThrow(/extra|not in the verified staged folder/);
		expect(() => verifyPortableZip(extraZip, zipOptions(app))).toThrow(/evil\.dll/);
		expect(() => verifyPortableZip(extraZip, zipOptions(app))).toThrow(/outside\.txt/);

		// A staged file missing from the ZIP must fail, even a
		// non-required one (LICENSE here).
		fs.rmSync(path.join(app, 'LICENSE'));
		const missingZip = path.join(path.dirname(app), 'missing.zip');
		zipOf(app, missingZip, 'Fluxer-Portable-win-x64/');
		fs.writeFileSync(path.join(app, 'LICENSE'), 'license text\n');
		expect(() => verifyPortableZip(missingZip, zipOptions(app))).toThrow(/LICENSE.*staged but not in the ZIP/);

		// An altered non-required entry (same name, different bytes)
		// must fail the CRC reconciliation.
		fs.writeFileSync(path.join(app, 'LICENSE'), 'tampered\n');
		const alteredZip = path.join(path.dirname(app), 'altered.zip');
		zipOf(app, alteredZip, 'Fluxer-Portable-win-x64/');
		fs.writeFileSync(path.join(app, 'LICENSE'), 'license text\n');
		expect(() => verifyPortableZip(alteredZip, zipOptions(app))).toThrow(/LICENSE.*differing|entries differing/);

		// Entry names escaping the extraction folder fail outright.
		const traversalZip = path.join(path.dirname(app), 'traversal.zip');
		python3Sync([
			'-c',
			`import zipfile\nwith zipfile.ZipFile(${JSON.stringify(traversalZip)}, 'w') as z: z.writestr('../evil.exe', b'x')`,
		]);
		expect(() =>
			verifyPortableZip(traversalZip, {
				name: 'x',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/escapes the package/);
	}, 110_000);

	it('rejects an archive-root ZIP layout and metadata name/version mismatches', () => {
		const app = stagedWinPortable();
		// The old Windows packager shape: entries at the archive root,
		// so Fluxer.exe is not under Fluxer-Portable-win-x64/ where the
		// CI launch proof extracts it. Packaging must fail here.
		const rootZip = path.join(path.dirname(app), 'root-layout.zip');
		zipOf(app, rootZip, '');
		expect(() => verifyPortableZip(rootZip, zipOptions(app))).toThrow(/must wrap the app/);
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, {...zipOptions(app), expectedVersion: '2026.1216.40'})).toThrow(
			/BUILD-METADATA\.json version/,
		);
		const metadataPath = path.join(app, 'BUILD-METADATA.json');
		const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
		metadata.name = 'Fluxer-Portable-win-arm64';
		metadata.version = '2026.1216.40';
		fs.writeFileSync(metadataPath, JSON.stringify(metadata));
		const renamedZip = path.join(path.dirname(app), 'renamed.zip');
		zipOf(app, renamedZip, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(renamedZip, {...zipOptions(app), expectedVersion: '2026.1216.40'})).toThrow(
			/BUILD-METADATA\.json name is Fluxer-Portable-win-arm64/,
		);
	}, 70_000);

	it('reconciles symlinks as links, not as copies of their target', () => {
		const app = stagedWinPortable();
		fs.symlinkSync('Fluxer.exe', path.join(app, 'legacy-link'));
		const zipWithLink = (zipPath: string, asLink: boolean) =>
			python3Sync([
				'-c',
				[
					'import os, zipfile',
					`root = ${JSON.stringify(app)}`,
					`as_link = ${asLink ? 'True' : 'False'}`,
					`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
					'    for dp, dn, fn in os.walk(root):',
					'        for f in fn:',
					'            full = os.path.join(dp, f)',
					"            arc = 'Fluxer-Portable-win-x64/' + os.path.relpath(full, root)",
					'            if os.path.islink(full) and as_link:',
					'                info = zipfile.ZipInfo(arc)',
					'                info.create_system = 3',
					'                info.external_attr = 0o120777 << 16',
					'                z.writestr(info, os.readlink(full))',
					'            else:',
					'                z.write(full, arc)',
				].join('\n'),
			]);
		// Stored as a symlink (zip -y, the Linux legacy-link shape): passes.
		const linkZip = path.join(path.dirname(app), 'link-ok.zip');
		zipWithLink(linkZip, true);
		expect(() => verifyPortableZip(linkZip, zipOptions(app))).not.toThrow();
		// Stored as a copy of the target bytes: the staged symlink and
		// the ZIP entry differ, so reconciliation fails.
		const copyZip = path.join(path.dirname(app), 'link-copy.zip');
		zipWithLink(copyZip, false);
		expect(() => verifyPortableZip(copyZip, zipOptions(app))).toThrow(/legacy-link/);
	}, 50_000);

	it('rejects user data under data/ in the ZIP and staged folder', () => {
		const app = stagedWinPortable();
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
		// A profile copied from a previously-run portable install.
		fs.mkdirSync(path.join(app, 'data', 'fluxer'), {recursive: true});
		fs.writeFileSync(path.join(app, 'data', 'fluxer', 'profile.json'), '{"token":"secret"}');
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/data\/fluxer\/profile\.json/);
		const zipPath = path.join(path.dirname(app), 'contaminated.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/data\/.*must ship with an empty data\//s);
		// Also without a staged folder to reconcile against.
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/data\/fluxer\/profile\.json/);
		fs.rmSync(path.join(app, 'data', 'fluxer'), {recursive: true});
		// A non-empty .keep placeholder is contamination too.
		fs.writeFileSync(path.join(app, 'data', '.keep'), 'x');
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/data\/\.keep placeholder must be empty/);
	}, 30_000);

	it('arch-checks every native binary, not only exe and studio-engine', () => {
		const app = stagedWinPortable();
		// Wrong-arch DLL next to the executable.
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0xaa64));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/ffmpeg\.dll.*arm64/s);
		const zipPath = path.join(path.dirname(app), 'wrong-dll.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/ffmpeg\.dll.*arm64/s);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/ffmpeg\.dll.*arm64/s);
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0x8664));
		// Wrong-arch unpacked Node addon (e.g. arm64 DAVE binding).
		const unpacked = path.join(
			app,
			'resources',
			'app.asar.unpacked',
			'node_modules',
			'@snazzah',
			'davey-win32-arm64-msvc',
		);
		fs.mkdirSync(unpacked, {recursive: true});
		fs.writeFileSync(path.join(unpacked, 'davey.node'), pe(0xaa64));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/davey\.node.*arm64/s);
		fs.rmSync(path.join(app, 'resources', 'app.asar.unpacked'), {recursive: true});
		writePackagedRenderer(app);
		// A .dll that is not a PE at all fails explicitly.
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), 'not a binary');
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/ffmpeg\.dll.*not a recognized executable/s);
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0x8664));
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
	}, 30_000);

	it('arch-checks extensionless helpers and natives inside app.asar', () => {
		const app = stagedWinPortable();
		// Extensionless helper with a binary magic of the wrong arch.
		fs.writeFileSync(path.join(app, 'helper'), pe(0xaa64));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/helper.*arm64/s);
		fs.rmSync(path.join(app, 'helper'));
		// Native addon carried inside the asar itself.
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		const files: Array<[string, Buffer]> = [
			...packages.map((name): [string, Buffer] => [`node_modules/${name}/package.json`, Buffer.from('{}')]),
			['node_modules/binding/binding.node', pe(0xaa64)],
		];
		const tree: {files: Record<string, unknown>} = {files: {}};
		let offset = 0;
		for (const [file, content] of files) {
			let node = tree;
			const parts = file.split('/');
			parts.forEach((part, index) => {
				if (index === parts.length - 1) {
					node.files[part] = {size: content.length, offset: String(offset)};
					offset += content.length;
				} else {
					node.files[part] = (node.files[part] as typeof tree | undefined) ?? {files: {}};
					node = node.files[part] as typeof tree;
				}
			});
		}
		const header = Buffer.from(JSON.stringify(tree));
		const paddedHeaderLength = Math.ceil(header.length / 4) * 4;
		const prefix = Buffer.alloc(16);
		prefix.writeUInt32LE(4, 0);
		prefix.writeUInt32LE(8 + paddedHeaderLength, 4);
		prefix.writeUInt32LE(4 + paddedHeaderLength, 8);
		prefix.writeUInt32LE(header.length, 12);
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			Buffer.concat([
				prefix,
				header,
				Buffer.alloc(paddedHeaderLength - header.length),
				...files.map(([, content]) => content),
			]),
		);
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/binding\.node.*arm64/s);
	});

	it('allows single-arch slices in a universal package but not foreign archs', () => {
		const macho = (cpu: number): Buffer => {
			const buffer = Buffer.alloc(64);
			buffer.writeUInt32LE(0xfeedfacf, 0);
			buffer.writeUInt32LE(cpu, 4);
			return buffer;
		};
		// arm64-only binding inside a universal macOS package is fine.
		expect(() =>
			verifyNativeBinaryBytes(macho(0x0100000c), {platform: 'darwin', arch: 'universal', label: 'binding.node'}),
		).not.toThrow();
		expect(() =>
			verifyNativeBinaryBytes(macho(0x0100000c), {platform: 'darwin', arch: 'x64', label: 'binding.node'}),
		).toThrow(/built for arm64/);
		expect(() => verifyNativeBinaryBytes(pe(0x8664), {platform: 'darwin', arch: 'universal', label: 'x.dll'})).toThrow(
			/pe binary/,
		);
	});
});

describe('packaged renderer proof (BUILD_VERSION anchor at packaging)', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function stagedWinPortable(): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-renderer-'));
		dirs.push(root);
		const app = path.join(root, 'Fluxer-Portable-win-x64');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.mkdirSync(path.join(app, 'data'), {recursive: true});
		fs.writeFileSync(path.join(app, 'Fluxer.exe'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0x8664));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		writePackagedRenderer(app);
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		fs.writeFileSync(
			path.join(app, 'BUILD-METADATA.json'),
			JSON.stringify({
				schemaVersion: 1,
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				version: RENDERER_VERSION,
				sourceSha: 'a'.repeat(40),
				electron: {kind: 'unknown', disclosure: 'The bundled Electron kind was not recorded.'},
			}),
		);
		return app;
	}

	const zipOptions = (app: string) => ({
		name: 'Fluxer-Portable-win-x64',
		platform: 'win32',
		arch: 'x64',
		stagedDir: app,
		expectedVersion: RENDERER_VERSION,
		expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
	});

	it('proves the packaged renderer in the app dir and in the ZIP', () => {
		const app = stagedWinPortable();
		expect(
			verifyPackagedRenderer(path.join(app, 'resources'), {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}).version,
		).toBe(RENDERER_VERSION);
		expect(() =>
			verifyPackagedAppDir(app, {
				platform: 'win32',
				arch: 'x64',
				portable: true,
				expectedVersion: RENDERER_VERSION,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).not.toThrow();
		// Also without a staged folder: the ZIP bytes alone are proven.
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				expectedVersion: RENDERER_VERSION,
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).not.toThrow();
	}, 30_000);

	it('refuses packaging without the anchor, by name, in dir and ZIP', () => {
		const app = stagedWinPortable();
		expect(() => verifyPackagedRenderer(path.join(app, 'resources'))).toThrow(/RendererVersionAnchorMissingError/);
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(
			/RendererVersionAnchorMissingError/,
		);
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() =>
			verifyPortableZip(zipPath, {name: 'Fluxer-Portable-win-x64', platform: 'win32', arch: 'x64', stagedDir: app}),
		).toThrow(/RendererVersionAnchorMissingError/);
	}, 30_000);

	it('rejects a stale renderer from a previous release in an existing unpacked folder', () => {
		const app = stagedWinPortable();
		// Internally consistent (version.json == module-map), but
		// not the version this package is built for.
		writePackagedRenderer(app, '1.2.2');
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/RendererVersionMismatchError.*1\.2\.2.*1\.2\.3/s);
		const zipPath = path.join(path.dirname(app), 'stale.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/RendererVersionMismatchError/);
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/RendererVersionMismatchError/);
	}, 30_000);

	it('rejects a web renderer, a swapped chunk and a stale extra file', () => {
		const app = stagedWinPortable();
		const rendererDir = path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'renderer');
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		// Service worker beside the proven tree (web bundle).
		fs.writeFileSync(path.join(rendererDir, 'sw.js'), 'self.addEventListener("fetch",()=>{})');
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/RendererNotDesktopError.*sw\.js|stale file/s);
		fs.rmSync(path.join(rendererDir, 'sw.js'));
		// Entry chunk swapped after the build: sha256 no longer
		// matches module-map.json.
		// Same length as the proven entry, so the sha256 check
		// (not the asar size check) is what catches it.
		fs.writeFileSync(path.join(rendererDir, 'assets', 'main.js'), 'console.log("swapped entry");');
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/RendererNotDesktopError.*sha256/s);
		writePackagedRenderer(app);
		// Stale chunk from another build under assets/.
		fs.writeFileSync(path.join(rendererDir, 'assets', 'stale-chunk.js'), 'old chunk');
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/RendererNotDesktopError.*stale/s);
		const zipPath = path.join(path.dirname(app), 'stale-chunk.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/RendererNotDesktopError.*stale/s);
		fs.rmSync(path.join(rendererDir, 'assets', 'stale-chunk.js'));
		// Renderer file deleted from the unpacked tree.
		fs.rmSync(path.join(rendererDir, 'version.json'));
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/RendererOutputIncompleteError.*version\.json/s);
	}, 30_000);
	it('rejects proof bypasses and proves the renderer directory (beforePack source)', () => {
		const app = stagedWinPortable();
		const rendererDir = path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'renderer');
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		// Counter evidence on the packaged proof.
		const proof = verifyPackagedRenderer(path.join(app, 'resources'), {
			expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
		});
		expect(proof.digest).toMatch(/^[0-9a-f]{64}$/u);
		expect(proof.verifiedAssetCount).toBe(proof.fileCount - 1);
		expect(proof.listedAssetCount).toBe(proof.verifiedAssetCount + proof.prunedMissingCount);
		expect(proof.sourceSha).toBe(RENDERER_SOURCE_SHA);
		expect(proof.fileCount).toBe(4);
		// The beforePack source proof accepts the same tree and
		// rejects a stale version, a case-variant service worker,
		// an external script, and a symlinked entry.
		expect(verifyRendererDirectory(rendererDir, {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}).version).toBe(
			RENDERER_VERSION,
		);
		expect(() => verifyRendererDirectory(rendererDir, {expectedRendererVersion: '9.9.9'})).toThrow(
			/RendererVersionMismatchError/,
		);
		expect(() => verifyRendererDirectory(rendererDir, {expectedRendererVersion: ' 1.2.3'})).toThrow(
			/RendererVersionAnchorMissingError/,
		);
		fs.writeFileSync(path.join(rendererDir, 'SW.JS'), 'evil');
		expect(() => verifyRendererDirectory(rendererDir, {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
			/RendererServiceWorkerPresentError/,
		);
		fs.rmSync(path.join(rendererDir, 'SW.JS'));
		const indexPath = path.join(rendererDir, 'index.html');
		const indexHtml = fs.readFileSync(indexPath, 'utf8');
		fs.writeFileSync(indexPath, indexHtml.replace('</body>', '<script src = https://evil.example/x.js></script></body>'));
		expect(() => verifyRendererDirectory(rendererDir, {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
			/RendererNotDesktopError.*script entry/s,
		);
		writePackagedRenderer(app);
		// asar records a size the unpacked bytes no longer match:
		// asar and unpacked tree are from different builds.
		fs.appendFileSync(path.join(rendererDir, 'assets', 'main.js'), ' ');
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/different builds/);
		writePackagedRenderer(app);
		// Symlinked renderer ancestor: proven bytes must live in
		// the package, not behind a link that can change later.
		const outside = path.join(path.dirname(app), 'outside-renderer');
		fs.cpSync(rendererDir, outside, {recursive: true});
		fs.rmSync(rendererDir, {recursive: true});
		fs.symlinkSync(outside, rendererDir, 'junction');
		expect(() => verifyPackagedAppDir(app, options)).toThrow(/symlink/);
	});
	it('rejects tokenizer-state, foreign-template, CSS-string and placeholder bypasses', () => {
		const app = stagedWinPortable();
		const rendererDir = path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'renderer');
		const indexPath = path.join(rendererDir, 'index.html');
		const indexHtml = fs.readFileSync(indexPath, 'utf8');
		const meta = '<meta name="fluxer-boot-state-format" content="7.4">';
		const entry = '<script type="module" src="/assets/main.js"></script>';
		const cases = [
			// Double-escaped script text manufactures no proof.
			`<script nonce="{{CSP_NONCE_PLACEHOLDER}}"><!--<script></script>${meta}${entry}--></script>`,
			// A template in foreign content is live.
			indexHtml.replace(
				'</body>',
				'<svg><template><script href="https://evil.example/x.js"></script></template></svg></body>',
			),
			// A CSS comment opener inside a string hides no url().
			indexHtml.replace(
				'</body>',
				'<style>a{content:"/*"} b{background:url(https://evil.example/x.png)} c{content:"*/"}</style></body>',
			),
			// NBSP is not HTML whitespace; the entry never loads.
			indexHtml.replace(entry, '<script\u00a0type="module"\u00a0src="/assets/main.js"></script>'),
			// Shell placeholders only in substituted forms.
			indexHtml.replace(entry, '<script type="module" src="/assets/{{CSP_NONCE_PLACEHOLDER}}.js"></script>'),
			// Presentation attributes load through url().
			indexHtml.replace('</body>', '<svg><rect fill="url(https://evil.example/x.svg#y)"/></svg></body>'),
		];
		for (const html of cases) {
			fs.writeFileSync(indexPath, html);
			expect(() => verifyRendererDirectory(rendererDir, {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
				/RendererNotDesktopError|RendererOutputIncompleteError/,
			);
		}
		writePackagedRenderer(app);
		expect(verifyRendererDirectory(rendererDir, {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}).version).toBe(
			RENDERER_VERSION,
		);
	});

});

describe('asar/unpacked, shell and ZIP byte proof', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	function stagedWinPortable(asarOptions: Parameters<typeof asar>[1] = {}): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-shell-'));
		dirs.push(root);
		const app = path.join(root, 'Fluxer-Portable-win-x64');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.mkdirSync(path.join(app, 'data'), {recursive: true});
		fs.writeFileSync(path.join(app, 'Fluxer.exe'), pe(0x8664));
		fs.writeFileSync(path.join(app, 'LICENSE'), 'license text\n');
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0x8664));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-win32-x64-msvc'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`), asarOptions),
		);
		writePackagedRenderer(app);
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		fs.writeFileSync(
			path.join(app, 'BUILD-METADATA.json'),
			JSON.stringify({
				schemaVersion: 1,
				name: 'Fluxer-Portable-win-x64',
				platform: 'win32',
				arch: 'x64',
				version: RENDERER_VERSION,
				sourceSha: 'a'.repeat(40),
				electron: {kind: 'unknown', disclosure: 'The bundled Electron kind was not recorded.'},
			}),
		);
		return app;
	}

	const zipOptions = (app: string) => ({
		name: 'Fluxer-Portable-win-x64',
		platform: 'win32',
		arch: 'x64',
		stagedDir: app,
		expectedVersion: RENDERER_VERSION,
		expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
	});

	it('rejects a renderer packed in app.asar instead of unpacked', () => {
		// The shell serves app.asar.unpacked/dist/renderer when it
		// exists; a merged packed+unpacked proof would pass a tree
		// the app never sees.
		const app = stagedWinPortable({packedRenderer: true});
		expect(() => verifyPackagedRenderer(path.join(app, 'resources'), {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
			/packed in app\.asar but not unpacked/,
		);
		const zipPath = path.join(path.dirname(app), 'packed.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/packed in app\.asar but not unpacked/);
	}, 30_000);

	it('rejects a missing or stale shell beside a proven renderer', () => {
		const missingShell = stagedWinPortable({omitShell: true});
		expect(() =>
			verifyPackagedAppDir(missingShell, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/PackagedShellIncompleteError/);
		const staleShell = stagedWinPortable({shellVersion: '1.2.2'});
		expect(() =>
			verifyPackagedAppDir(staleShell, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/PackagedShellVersionMismatchError/);
		const zipPath = path.join(path.dirname(staleShell), 'stale-shell.zip');
		zipOf(staleShell, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(staleShell))).toThrow(/PackagedShellVersionMismatchError/);
	}, 30_000);

	it('rejects ZIP bytes that lie about their central-directory CRC', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).not.toThrow();
		// Zip a same-length tampered LICENSE, then patch its
		// local and central CRC fields back to the staged CRC:
		// every header claims the staged bytes while the entry
		// data differs. Reconciliation must read the actual
		// inflated bytes, not trust the claimed CRC.
		fs.writeFileSync(path.join(app, 'LICENSE'), 'Xicense text\n');
		const tamperedZip = path.join(path.dirname(app), 'tampered.zip');
		zipOf(app, tamperedZip, 'Fluxer-Portable-win-x64/');
		fs.writeFileSync(path.join(app, 'LICENSE'), 'license text\n');
		const bytes = fs.readFileSync(tamperedZip);
		const stagedCrc = zlib.crc32(Buffer.from('license text\n')) >>> 0;
		const entryName = Buffer.from('Fluxer-Portable-win-x64/LICENSE');
		const localNameAt = bytes.indexOf(entryName);
		const centralNameAt = bytes.indexOf(entryName, localNameAt + entryName.length);
		expect(localNameAt).toBeGreaterThan(0);
		expect(centralNameAt).toBeGreaterThan(localNameAt);
		bytes.writeUInt32LE(stagedCrc, localNameAt - 16);
		bytes.writeUInt32LE(stagedCrc, centralNameAt - 30);
		const lyingZip = path.join(path.dirname(app), 'lying.zip');
		fs.writeFileSync(lyingZip, bytes);
		expect(() => verifyPortableZip(lyingZip, zipOptions(app))).toThrow(/LICENSE|CRC|differing/);
	}, 50_000);

	it('rejects an asar whose pickle header fields disagree with Electron', () => {
		const app = stagedWinPortable();
		const asarPath = path.join(app, 'resources', 'app.asar');
		const bytes = fs.readFileSync(asarPath);
		// Header JSON length is not a multiple of four in this
		// fixture, so the padded pickle framing is load-bearing:
		// a proof reading data at 16+length would read shifted
		// shell bytes. The intact package passes, a tampered
		// size-pickle field fails by name.
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).not.toThrow();
		bytes.writeUInt32LE(bytes.readUInt32LE(4) + 4, 4);
		fs.writeFileSync(asarPath, bytes);
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/pickle header fields disagree/);
	});

	it('proves the shell tree digest and its relative-import closure', () => {
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		const complete = stagedWinPortable({
			extraShellFiles: [
				['dist/main/chunks/chunk-a.js', Buffer.from('export const a = 1;')],
				['dist/main/extra.js', Buffer.from('import {a} from "./chunks/chunk-a.js"; console.log(a);')],
			],
		});
		const proof = verifyPackagedAppDir(complete, options) as {
			shell: {digest: string; digestWithoutPackageJson: string; fileCount: number};
			executableDigest: string;
			engineDigest: string;
		};
		expect(proof.shell.digest).toMatch(/^[0-9a-f]{64}$/u);
		expect(proof.shell.digestWithoutPackageJson).toMatch(/^[0-9a-f]{64}$/u);
		expect(proof.shell.digest).not.toBe(proof.shell.digestWithoutPackageJson);
		expect(proof.executableDigest).toMatch(/^[0-9a-f]{64}$/u);
		expect(proof.engineDigest).toMatch(/^[0-9a-f]{64}$/u);
		// A dropped hashed chunk: every required entry is
		// present, but the shell cannot load.
		const droppedChunk = stagedWinPortable({
			extraShellFiles: [['dist/main/extra.js', Buffer.from('import "./chunks/missing.js";')]],
		});
		expect(() => verifyPackagedAppDir(droppedChunk, options)).toThrow(
			/PackagedShellIncompleteError.*chunks\/missing\.js/s,
		);
		// Line comments between the keyword and the specifier
		// hide no dropped chunk from Node either.
		const lineComment = stagedWinPortable({
			extraShellFiles: [['dist/main/extra.js', Buffer.from('import // note\n"./chunks/missing.js";')]],
		});
		expect(() => verifyPackagedAppDir(lineComment, options)).toThrow(/chunks\/missing\.js/);
		// Bare specifiers are the esbuild externals: a dropped
		// electron-log boots to module-not-found, while Node
		// builtins and electron itself need no package.
		const droppedExternal = stagedWinPortable({
			extraShellFiles: [
				['dist/main/extra.js', Buffer.from('import log from "electron-log"; import fs from "node:fs"; console.log(log, fs);')],
			],
		});
		expect(() => verifyPackagedAppDir(droppedExternal, options)).toThrow(/electron-log is not in app\.asar/);
		const presentExternal = stagedWinPortable({
			extraShellFiles: [
				['dist/main/extra.js', Buffer.from('import log from "electron-log"; import {app} from "electron"; console.log(log, app);')],
				['node_modules/electron-log/package.json', Buffer.from('{"name":"electron-log"}')],
				['node_modules/electron-log/index.js', Buffer.from('module.exports = {};')],
			],
		});
		expect(() => verifyPackagedAppDir(presentExternal, options)).not.toThrow();
		// Node builtins in either spelling need no package:
		// builtinModules lists most bare ('assert') while the
		// shell imports the node: form ('node:assert', the
		// 2026.1216.47 CI failure), and a few only prefixed
		// ('node:sqlite'). A builtin-looking subpath or an
		// unknown node: name is still a dropped external.
		const builtins = stagedWinPortable({
			extraShellFiles: [
				[
					'dist/engine/extra.cjs',
					Buffer.from(
						'const assert = require("node:assert"); const fs = require("fs"); ' +
							'const fsp = require("node:fs/promises"); const strict = require("assert/strict"); ' +
							'const sqlite = require("node:sqlite"); console.log(assert, fs, fsp, strict, sqlite);',
					),
				],
			],
		});
		expect(() => verifyPackagedAppDir(builtins, options)).not.toThrow();
		const fakeBuiltin = stagedWinPortable({
			extraShellFiles: [['dist/main/extra.js', Buffer.from('import "node:not-a-builtin";')]],
		});
		expect(() => verifyPackagedAppDir(fakeBuiltin, options)).toThrow(/node:not-a-builtin is not in app\.asar/);
		const builtinSubpath = stagedWinPortable({
			extraShellFiles: [['dist/main/extra.js', Buffer.from('import "fs/not-a-builtin";')]],
		});
		expect(() => verifyPackagedAppDir(builtinSubpath, options)).toThrow(/fs is not in app\.asar/);
		const httpsImport = stagedWinPortable({
			extraShellFiles: [['dist/main/extra.js', Buffer.from('import "https://evil.example/x.js";')]],
		});
		expect(() => verifyPackagedAppDir(httpsImport, options)).toThrow(/absolute\/host path/);
	});

	it('rejects ZIP entries Windows extraction would strip onto proven files', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'smuggle.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'a') as z:`,
				"    z.writestr('Fluxer-Portable-win-x64/Fluxer.exe.', b'evil')",
			].join('\n'),
		]);
		// Without a staged folder too: reconciliation is not
		// what catches this, the entry name itself is refused.
		const {stagedDir: _stagedDir, ...withoutStaged} = zipOptions(app);
		expect(() => verifyPortableZip(zipPath, withoutStaged)).toThrow(/trailing dot or space/);
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/trailing dot or space/);
	}, 50_000);

	it('rejects extra HTML documents and Windows-stripped names in the renderer directory', () => {
		const app = stagedWinPortable();
		const rendererDir = path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'renderer');
		fs.writeFileSync(path.join(rendererDir, 'auth-index.html'), '<html>web auth</html>');
		expect(() => verifyPackagedRenderer(path.join(app, 'resources'), {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
			/does not list it|extra HTML/,
		);
		fs.rmSync(path.join(rendererDir, 'auth-index.html'));
		fs.writeFileSync(path.join(rendererDir, 'sw.js.'), 'evil');
		expect(() => verifyPackagedRenderer(path.join(app, 'resources'), {expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA})).toThrow(
			/does not list it|trailing dot/,
		);
	});

	it('proves whole-tree counters and chains dir to ZIP by tree digest', () => {
		const app = stagedWinPortable();
		const proof = verifyPackagedAppDir(app, {
			platform: 'win32',
			arch: 'x64',
			portable: true,
			expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
		}) as {
			treeDigest: string;
			treeFileDigest: string;
			portableStageDigest: string;
			treeFileCount: number;
			treeBytes: number;
			executableDigest: string;
			engineDigest: string;
			renderer: {cssReferenceCount: number};
			shell: {importClosureCount: number; splashReferenceCount: number};
		};
		expect(proof.treeDigest).toMatch(/^[0-9a-f]{64}$/u);
		expect(proof.treeFileCount).toBeGreaterThan(5);
		expect(proof.treeBytes).toBeGreaterThan(0);
		expect(proof.renderer.cssReferenceCount).toBe(0);
		const zipPath = path.join(path.dirname(app), 'tree.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		const zipProof = verifyPortableZip(zipPath, zipOptions(app)) as {
			treeFileDigest: string;
			reconciledFileCount: number;
			entryCount: number;
			executableDigest: string;
			engineDigest: string;
		};
		expect(zipProof.treeFileDigest).toBe(proof.treeFileDigest);
		// The ZIP proof returns the binary digests themselves,
		// so stage -> ZIP chains executable/engine bytes by name.
		expect(zipProof.executableDigest).toBe(proof.executableDigest);
		expect(zipProof.engineDigest).toBe(proof.engineDigest);
		expect(zipProof.reconciledFileCount).toBe(proof.treeFileCount);
		expect(zipProof.entryCount).toBeGreaterThanOrEqual(proof.treeFileCount);
	}, 30_000);

	it('rejects splash leaks, absolute shell imports and wrong asar integrity blocks', () => {
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		const splash = stagedWinPortable({
			splashHtml: '<html><head><link rel="stylesheet" href="https://evil.example/x.css"></head></html>',
		});
		expect(() => verifyPackagedAppDir(splash, options)).toThrow(/splash/);
		const absolute = stagedWinPortable({
			extraShellFiles: [['dist/main/evil.js', Buffer.from('import "/tmp/evil.js";')]],
		});
		expect(() => verifyPackagedAppDir(absolute, options)).toThrow(/absolute\/host path/);
		const blocks = stagedWinPortable({wrongIntegrityBlocks: true});
		expect(() => verifyPackagedAppDir(blocks, options)).toThrow(/integrity hash/);
		const truncated = stagedWinPortable();
		const asarPath = path.join(truncated, 'resources', 'app.asar');
		const bytes = fs.readFileSync(asarPath);
		fs.writeFileSync(asarPath, bytes.subarray(0, bytes.length - 3));
		expect(() => verifyPackagedAppDir(truncated, options)).toThrow(/points outside the archive|empty/);
	});

	it('rejects ZIP ancestor symlinks, orphan local records and non-Windows backslashes', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'ancestor.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'a') as z:`,
				"    info = zipfile.ZipInfo('Fluxer-Portable-win-x64/resources')",
				'    info.create_system = 3',
				'    info.external_attr = 0o120777 << 16',
				"    z.writestr(info, 'data')",
			].join('\n'),
		]);
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/sits under file\/symlink entry/);
		const orphanZip = path.join(path.dirname(app), 'orphan.zip');
		zipOf(app, orphanZip, 'Fluxer-Portable-win-x64/');
		fs.writeFileSync(orphanZip, Buffer.concat([Buffer.from('junk'), fs.readFileSync(orphanZip)]));
		expect(() => verifyPortableZip(orphanZip, zipOptions(app))).toThrow(/local|central directory/);
		const backslashZip = path.join(path.dirname(app), 'backslash.zip');
		python3Sync([
			'-c',
			`import zipfile\nwith zipfile.ZipFile(${JSON.stringify(backslashZip)}, 'w') as z: z.writestr('Fluxer-Portable-linux-x64\\\\fluxer', 'x')`,
		]);
		expect(() =>
			verifyPortableZip(backslashZip, {
				name: 'Fluxer-Portable-linux-x64',
				platform: 'linux',
				arch: 'x64',
				expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA,
			}),
		).toThrow(/backslash/);
	}, 90_000);

	it('rejects a symlinked executable beside a proven renderer', () => {
		const app = stagedWinPortable();
		fs.rmSync(path.join(app, 'Fluxer.exe'));
		fs.symlinkSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), path.join(app, 'Fluxer.exe'));
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA}),
		).toThrow(/packaged executable is not a real file/);
	});
	it('rejects splash extra css/svg leaks, template-literal shell imports and ZIP local-header lies', () => {
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		// An extra splash stylesheet/SVG loads like the required
		// index.css/symbol.svg; the closure covers all of them.
		const splashCss = stagedWinPortable({
			extraShellFiles: [
				['dist/splash/extra.css', Buffer.from('@import "https://evil.example/x.css";')],
			],
		});
		expect(() => verifyPackagedAppDir(splashCss, options)).toThrow(/splash.*extra\.css/s);
		const splashSvg = stagedWinPortable({
			extraShellFiles: [
				['dist/splash/extra.svg', Buffer.from('<svg><script href="https://evil.example/x.js"/></svg>')],
			],
		});
		expect(() => verifyPackagedAppDir(splashSvg, options)).toThrow(/splash.*script/s);
		// Template-literal, require.resolve and worker-URL
		// specifiers load dropped chunks like quoted imports.
		for (const source of [
			'import(`./chunks/missing.js`);',
			'require.resolve("./chunks/missing.js");',
			'new Worker(new URL("./chunks/missing.js", import.meta.url));',
			'import /* chunk */ "./chunks/missing.js";',
		]) {
			const dropped = stagedWinPortable({
				extraShellFiles: [['dist/main/extra.js', Buffer.from(source)]],
			});
			expect(() => verifyPackagedAppDir(dropped, options)).toThrow(
				/PackagedShellIncompleteError.*chunks\/missing\.js/s,
			);
		}
		// A directory entry is never inflated, so only the
		// local/central agreement check catches its local name
		// pointing a streaming extractor elsewhere.
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'local-lie.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'a') as z:`,
				"    z.writestr('Fluxer-Portable-win-x64/extra/', b'')",
			].join('\n'),
		]);
		const bytes = fs.readFileSync(zipPath);
		const localNameAt = bytes.indexOf(Buffer.from('Fluxer-Portable-win-x64/extra/'));
		expect(localNameAt).toBeGreaterThan(0);
		bytes[localNameAt + 'Fluxer-Portable-win-x64/extra'.length] = 'X'.charCodeAt(0);
		fs.writeFileSync(zipPath, bytes);
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/local header disagrees/);
		// A fifo mode entry extracts as neither file nor dir.
		const fifoZip = path.join(path.dirname(app), 'fifo.zip');
		zipOf(app, fifoZip, 'Fluxer-Portable-win-x64/');
		python3Sync([
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(fifoZip)}, 'a') as z:`,
				"    info = zipfile.ZipInfo('Fluxer-Portable-win-x64/extra-fifo')",
				'    info.create_system = 3',
				'    info.external_attr = 0o010644 << 16',
				"    z.writestr(info, b'x')",
			].join('\n'),
		]);
		expect(() => verifyPortableZip(fifoZip, zipOptions(app))).toThrow(/unsupported mode type/);
		// On win32 the Linux portable files are not overwritten
		// during staging, so they stay in the stage digest.
		fs.writeFileSync(path.join(app, 'fluxer-launcher.sh'), 'one\n');
		const before = verifyPackagedAppDir(app, options) as {portableStageDigest: string};
		fs.writeFileSync(path.join(app, 'fluxer-launcher.sh'), 'two\n');
		const after = verifyPackagedAppDir(app, options) as {portableStageDigest: string};
		expect(after.portableStageDigest).not.toBe(before.portableStageDigest);
	}, 90_000);

	it('resolves shell imports to real targets and scans splash extra documents', () => {
		const options = {platform: 'win32', arch: 'x64', expectedRendererVersion: RENDERER_VERSION, expectedSourceSha: RENDERER_SOURCE_SHA};
		// A chunk outside dist/main|preload|engine, a comment
		// before the import keyword, and import.meta.resolve all
		// load the dropped sibling a narrower scan would miss.
		for (const [file, source] of [
			['dist/shared/chunk.js', 'import "./missing.js";'],
			['dist/main/extra.js', ';/* chunk */ import {a} from "./missing.js";'],
			['dist/main/extra.js', 'import.meta.resolve("./missing.js");'],
			['dist/main/extra.js', 'import "./sub";'],
		] as Array<[string, string]>) {
			const extraShellFiles: Array<[string, Buffer]> = [[file, Buffer.from(source)]];
			if (source.includes('"./sub"')) {
				extraShellFiles.push(
					['dist/main/sub/package.json', Buffer.from('{"main":"missing.js"}')],
					['dist/main/sub/index.js', Buffer.from('x')],
				);
			}
			const app = stagedWinPortable({extraShellFiles});
			expect(() => verifyPackagedAppDir(app, options)).toThrow(/PackagedShellIncompleteError.*missing/s);
		}
		// Bare externals resolve through main/exports/subpath to
		// a real file, not only to a surviving package.json.
		for (const [source, manifest] of [
			['import "pkg";', '{"name":"pkg","main":"missing.js"}'],
			['import "pkg/missing.js";', '{"name":"pkg","main":"index.js"}'],
			['import "pkg";', '{"name":"pkg","exports":{".":"./missing.js"}}'],
			[
				'import "pkg";',
				'{"name":"pkg","exports":{".":{"types":"./index.d.ts","browser":"./index.js","default":"./missing.js"}}}',
			],
		] as Array<[string, string]>) {
			const app = stagedWinPortable({
				extraShellFiles: [
					['dist/main/extra.js', Buffer.from(source)],
					['node_modules/pkg/package.json', Buffer.from(manifest)],
					['node_modules/pkg/index.js', Buffer.from('x')],
				],
			});
			expect(() => verifyPackagedAppDir(app, options)).toThrow(/PackagedShellIncompleteError.*missing/s);
		}
		// The same shapes with their targets present pass,
		// including types/browser conditions Node never selects.
		const legit = stagedWinPortable({
			extraShellFiles: [
				['dist/main/extra.js', Buffer.from('import "pkg"; import "pkg/main"; import "pkg/sub.js";')],
				[
					'node_modules/pkg/package.json',
					Buffer.from(
						JSON.stringify({
							name: 'pkg',
							exports: {
								'.': {types: './index.d.ts', browser: './browser.js', default: './index.js'},
								'./main': {types: './main.d.ts', default: './main.js'},
								'./*': './*',
							},
						}),
					),
				],
				['node_modules/pkg/index.js', Buffer.from('x')],
				['node_modules/pkg/browser.js', Buffer.from('x')],
				['node_modules/pkg/main.js', Buffer.from('x')],
				['node_modules/pkg/sub.js', Buffer.from('x')],
			],
		});
		expect(() => verifyPackagedAppDir(legit, options)).not.toThrow();
		// An extra splash document loads like index.html does.
		const splashExtra = stagedWinPortable({
			extraShellFiles: [
				[
					'dist/splash/extra.html',
					Buffer.from('<html><script src="https://evil.example/x.js"></script></html>'),
				],
			],
		});
		expect(() => verifyPackagedAppDir(splashExtra, options)).toThrow(/splash extra\.html.*script/s);
		// A splash SVG's xml-stylesheet PI and a splash XSLT
		// stylesheet's document() load outside dist/splash
		// exactly like an external <image href> does.
		for (const [file, source] of [
			[
				'dist/splash/extra.svg',
				'<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>' +
					'<svg xmlns="http://www.w3.org/2000/svg"/>',
			],
			[
				'dist/splash/style.xsl',
				'<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform">' +
					'<xsl:template match="/"><xsl:value-of select="document(\'https://evil.example/x.xml\')"/>' +
					'</xsl:template></xsl:stylesheet>',
			],
		] as Array<[string, string]>) {
			const app = stagedWinPortable({extraShellFiles: [[file, Buffer.from(source)]]});
			expect(() => verifyPackagedAppDir(app, options)).toThrow(
				/PackagedShellIncompleteError.*evil\.example/s,
			);
		}
		// A local splash SVG reference resolves inside
		// dist/splash and is counted.
		const baseline = verifyPackagedAppDir(stagedWinPortable(), options) as {
			shell: {splashReferenceCount: number};
		};
		const splashLocal = stagedWinPortable({
			extraShellFiles: [
				[
					'dist/splash/extra.svg',
					Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="symbol.svg"/></svg>'),
				],
			],
		});
		const splashProof = verifyPackagedAppDir(splashLocal, options) as {
			shell: {splashReferenceCount: number};
		};
		expect(splashProof.shell.splashReferenceCount).toBe(baseline.shell.splashReferenceCount + 1);
	});

});
