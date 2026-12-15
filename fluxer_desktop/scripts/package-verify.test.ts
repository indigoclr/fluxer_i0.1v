// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, describe, expect, it} from 'vitest';

const require = createRequire(import.meta.url);
const {
	DISCORD_RUNTIME_PACKAGES,
	detectBinary,
	elfGlibcRequirements,
	verifyBinaryBytes,
	verifyBuildMetadataBytes,
	verifyNativeBinaryBytes,
	verifyPackagedAppDir,
	verifyPortableZip,
	verifyPortableZipGlibc,
} = require('./package-verify.cjs') as {
	DISCORD_RUNTIME_PACKAGES: Array<string>;
	detectBinary: (buffer: Buffer) => {format: string; archs: Array<string>} | null;
	elfGlibcRequirements: (buffer: Buffer) => Array<{name: string}>;
	verifyBinaryBytes: (buffer: Buffer, options: {platform: string; arch: string; label: string}) => unknown;
	verifyBuildMetadataBytes: (buffer: Buffer, options: Record<string, unknown>) => unknown;
	verifyNativeBinaryBytes: (buffer: Buffer, options: {platform: string; arch: string; label: string}) => unknown;
	verifyPackagedAppDir: (dir: string, options: Record<string, unknown>) => unknown;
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

function asar(files: Array<string>): Buffer {
	const tree: {files: Record<string, unknown>} = {files: {}};
	for (const file of files) {
		let node = tree;
		const parts = file.split('/');
		parts.forEach((part, index) => {
			const existing = node.files[part] as typeof tree | undefined;
			node.files[part] = existing ?? (index === parts.length - 1 ? {size: 0, offset: '0'} : {files: {}});
			node = node.files[part] as typeof tree;
		});
	}
	const header = Buffer.from(JSON.stringify(tree));
	const prefix = Buffer.alloc(16);
	prefix.writeUInt32LE(4, 0);
	prefix.writeUInt32LE(8 + header.length, 4);
	prefix.writeUInt32LE(4 + header.length, 8);
	prefix.writeUInt32LE(header.length, 12);
	return Buffer.concat([prefix, header]);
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

function zipOf(root: string, zipPath: string, prefix: string): void {
	execFileSync('python3', [
		'-c',
		[
			'import os, zipfile',
			`root = ${JSON.stringify(root)}`,
			`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
			'    for dp, dn, fn in os.walk(root):',
			'        for f in fn:',
			'            full = os.path.join(dp, f)',
			`            z.write(full, ${JSON.stringify(prefix)} + os.path.relpath(full, root))`,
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
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).not.toThrow();
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0xaa64));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/studio engine.*arm64/s);
	});

	it('uses lowercase fluxer executable on Linux even with productFilename Fluxer', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-verify-'));
		dirs.push(root);
		const app = path.join(root, 'linux-unpacked');
		fs.mkdirSync(path.join(app, 'resources', 'studio-engine'), {recursive: true});
		fs.writeFileSync(path.join(app, 'fluxer'), elf(62));
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine'), elf(62));
		const packages = [...DISCORD_RUNTIME_PACKAGES, '@snazzah/davey-linux-x64-gnu'];
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			asar(packages.map((name) => `node_modules/${name}/package.json`)),
		);
		expect(() => verifyPackagedAppDir(app, {platform: 'linux', arch: 'x64', productFilename: 'Fluxer'})).not.toThrow();
	});

	it('fails when the studio engine or Discord runtime is missing', () => {
		const app = stagedWinApp();
		fs.rmSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/studio engine.*missing/s);
		const app2 = stagedWinApp();
		fs.writeFileSync(path.join(app2, 'resources', 'app.asar'), asar(['node_modules/discord.js/package.json']));
		expect(() => verifyPackagedAppDir(app2, {platform: 'win32', arch: 'x64'})).toThrow(
			/Discord runtime.*@discordjs\/voice/s,
		);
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
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true})).not.toThrow();
		const zipPath = path.join(path.dirname(app), 'Fluxer-Portable-win-x64.zip');
		execFileSync('python3', [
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
			}),
		).not.toThrow();
		// A ZIP without .portable/data/docs must fail.
		const badZip = path.join(path.dirname(app), 'bad.zip');
		execFileSync('python3', [
			'-c',
			`import zipfile\nwith zipfile.ZipFile(${JSON.stringify(badZip)}, 'w') as z: z.writestr('Fluxer.exe', 'x')`,
		]);
		expect(() => verifyPortableZip(badZip, {name: 'bad', platform: 'win32', arch: 'x64'})).toThrow(/must wrap the app/);
		const dupZip = path.join(path.dirname(app), 'dup.zip');
		execFileSync('python3', [
			'-c',
			`import warnings, zipfile\nwarnings.filterwarnings('ignore')\nwith zipfile.ZipFile(${JSON.stringify(dupZip)}, 'w') as z:\n    z.writestr('Fluxer.exe', 'x')\n    z.writestr('Fluxer.exe', 'y')`,
		]);
		expect(() => verifyPortableZip(dupZip, {name: 'dup', platform: 'win32', arch: 'x64'})).toThrow(/duplicate entries/);
	});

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
	});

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
		fs.writeFileSync(path.join(app, '.portable'), '');
		fs.writeFileSync(path.join(app, 'data', '.keep'), '');
		fs.writeFileSync(path.join(app, 'PORTABLE.md'), '# portable\n');
		const options = {platform: 'linux', arch: 'x64', portable: true};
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
		expect(() =>
			verifyPackagedAppDir(app, {...options, expectedSourceSha: sha, expectedElectronKind: 'stock'}),
		).not.toThrow();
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
		const zipPath = path.join(root, 'Fluxer-Portable-linux-x64.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-linux-x64/');
		expect(() =>
			verifyPortableZip(zipPath, {
				name: 'Fluxer-Portable-linux-x64',
				platform: 'linux',
				arch: 'x64',
				stagedDir: app,
				expectedSourceSha: sha,
				expectedElectronKind: 'stock',
			}),
		).not.toThrow();
		expect(verifyPortableZipGlibc(zipPath)).toHaveLength(3);
	});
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
		execFileSync('python3', [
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
				expectedSourceSha: 'a'.repeat(40),
				expectedElectronKind: 'unknown',
			}),
		).not.toThrow();
	});

	it('rejects case-only duplicate entries on win32 and Windows symlink escapes', () => {
		const app = stagedWinPortable();
		const caseDupZip = path.join(path.dirname(app), 'case-dup.zip');
		execFileSync('python3', [
			'-c',
			[
				'import zipfile',
				`with zipfile.ZipFile(${JSON.stringify(caseDupZip)}, 'w') as z:`,
				"    z.writestr('Fluxer.exe', 'x')",
				"    z.writestr('fluxer.exe', 'y')",
			].join('\n'),
		]);
		expect(() => verifyPortableZip(caseDupZip, {name: 'case-dup', platform: 'win32', arch: 'x64'})).toThrow(
			/duplicate entries/,
		);
		// The same archive is not a duplicate failure on Linux (it
		// fails later for the missing wrapped root folder instead).
		expect(() => verifyPortableZip(caseDupZip, {name: 'case-dup', platform: 'linux', arch: 'x64'})).toThrow(
			/must wrap the app/,
		);
		for (const target of ['C:\\\\evil\\\\payload', '..\\\\..\\\\evil', '\\\\\\\\host\\\\share\\\\evil']) {
			const linkZip = path.join(path.dirname(app), 'link.zip');
			execFileSync('python3', [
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
			expect(() => verifyPortableZip(linkZip, {name: 'link', platform: 'win32', arch: 'x64'})).toThrow(
				/escapes the package/,
			);
		}
	});

	it('ignores EOCD signature bytes inside the archive comment', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'commented.zip');
		execFileSync('python3', [
			'-c',
			[
				'import os, zipfile',
				`root = ${JSON.stringify(app)}`,
				`with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED) as z:`,
				'    for dp, dn, fn in os.walk(root):',
				'        for f in fn:',
				'            full = os.path.join(dp, f)',
				'            z.write(full, \'Fluxer-Portable-win-x64/\' + os.path.relpath(full, root))',
				"    z.comment = b'PK\\x05\\x06' + b'\\x00' * 30",
			].join('\n'),
		]);
		expect(() =>
			verifyPortableZip(zipPath, {name: 'Fluxer-Portable-win-x64', platform: 'win32', arch: 'x64', stagedDir: app}),
		).not.toThrow();
	});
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
	});

	it('reconciles every ZIP entry against the staged folder', () => {
		const app = stagedWinPortable();
		const zipPath = path.join(path.dirname(app), 'ok.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).not.toThrow();

		// An extra entry that was never staged/verified must fail,
		// even though every required entry is present and correct.
		const extraZip = path.join(path.dirname(app), 'extra.zip');
		execFileSync('python3', [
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
		execFileSync('python3', [
			'-c',
			`import zipfile\nwith zipfile.ZipFile(${JSON.stringify(traversalZip)}, 'w') as z: z.writestr('../evil.exe', b'x')`,
		]);
		expect(() => verifyPortableZip(traversalZip, {name: 'x', platform: 'win32', arch: 'x64'})).toThrow(
			/escapes the package/,
		);
	});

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
		expect(() =>
			verifyPortableZip(zipPath, {...zipOptions(app), expectedVersion: '2026.1216.40'}),
		).toThrow(/BUILD-METADATA\.json version/);
		const metadataPath = path.join(app, 'BUILD-METADATA.json');
		const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
		metadata.name = 'Fluxer-Portable-win-arm64';
		metadata.version = '2026.1216.40';
		fs.writeFileSync(metadataPath, JSON.stringify(metadata));
		const renamedZip = path.join(path.dirname(app), 'renamed.zip');
		zipOf(app, renamedZip, 'Fluxer-Portable-win-x64/');
		expect(() =>
			verifyPortableZip(renamedZip, {...zipOptions(app), expectedVersion: '2026.1216.40'}),
		).toThrow(/BUILD-METADATA\.json name is Fluxer-Portable-win-arm64/);
	});

	it('reconciles symlinks as links, not as copies of their target', () => {
		const app = stagedWinPortable();
		fs.symlinkSync('Fluxer.exe', path.join(app, 'legacy-link'));
		const zipWithLink = (zipPath: string, asLink: boolean) =>
			execFileSync('python3', [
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
	});

	it('rejects user data under data/ in the ZIP and staged folder', () => {
		const app = stagedWinPortable();
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true})).not.toThrow();
		// A profile copied from a previously-run portable install.
		fs.mkdirSync(path.join(app, 'data', 'fluxer'), {recursive: true});
		fs.writeFileSync(path.join(app, 'data', 'fluxer', 'profile.json'), '{"token":"secret"}');
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true})).toThrow(
			/data\/fluxer\/profile\.json/,
		);
		const zipPath = path.join(path.dirname(app), 'contaminated.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/data\/.*must ship with an empty data\//s);
		// Also without a staged folder to reconcile against.
		expect(() =>
			verifyPortableZip(zipPath, {name: 'Fluxer-Portable-win-x64', platform: 'win32', arch: 'x64'}),
		).toThrow(/data\/fluxer\/profile\.json/);
		fs.rmSync(path.join(app, 'data', 'fluxer'), {recursive: true});
		// A non-empty .keep placeholder is contamination too.
		fs.writeFileSync(path.join(app, 'data', '.keep'), 'x');
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true})).toThrow(
			/data\/\.keep placeholder must be empty/,
		);
	});

	it('arch-checks every native binary, not only exe and studio-engine', () => {
		const app = stagedWinPortable();
		// Wrong-arch DLL next to the executable.
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0xaa64));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/ffmpeg\.dll.*arm64/s);
		const zipPath = path.join(path.dirname(app), 'wrong-dll.zip');
		zipOf(app, zipPath, 'Fluxer-Portable-win-x64/');
		expect(() => verifyPortableZip(zipPath, zipOptions(app))).toThrow(/ffmpeg\.dll.*arm64/s);
		expect(() =>
			verifyPortableZip(zipPath, {name: 'Fluxer-Portable-win-x64', platform: 'win32', arch: 'x64'}),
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
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/davey\.node.*arm64/s);
		fs.rmSync(path.join(app, 'resources', 'app.asar.unpacked'), {recursive: true});
		// A .dll that is not a PE at all fails explicitly.
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), 'not a binary');
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(
			/ffmpeg\.dll.*not a recognized executable/s,
		);
		fs.writeFileSync(path.join(app, 'ffmpeg.dll'), pe(0x8664));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true})).not.toThrow();
	});

	it('arch-checks extensionless helpers and natives inside app.asar', () => {
		const app = stagedWinPortable();
		// Extensionless helper with a binary magic of the wrong arch.
		fs.writeFileSync(path.join(app, 'helper'), pe(0xaa64));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/helper.*arm64/s);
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
		const prefix = Buffer.alloc(16);
		prefix.writeUInt32LE(4, 0);
		prefix.writeUInt32LE(8 + header.length, 4);
		prefix.writeUInt32LE(4 + header.length, 8);
		prefix.writeUInt32LE(header.length, 12);
		fs.writeFileSync(
			path.join(app, 'resources', 'app.asar'),
			Buffer.concat([prefix, header, ...files.map(([, content]) => content)]),
		);
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(/binding\.node.*arm64/s);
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
