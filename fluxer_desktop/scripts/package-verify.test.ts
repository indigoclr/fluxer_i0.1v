// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

const require = createRequire(import.meta.url);
const {
	DISCORD_RUNTIME_PACKAGES,
	detectBinary,
	verifyBinaryBytes,
	verifyPackagedAppDir,
	verifyPortableZip,
} = require('./package-verify.cjs') as {
	DISCORD_RUNTIME_PACKAGES: Array<string>;
	detectBinary: (buffer: Buffer) => {format: string; archs: Array<string>} | null;
	verifyBinaryBytes: (
		buffer: Buffer,
		options: {platform: string; arch: string; label: string},
	) => unknown;
	verifyPackagedAppDir: (dir: string, options: Record<string, unknown>) => unknown;
	verifyPortableZip: (zip: string, options: Record<string, unknown>) => unknown;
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
			node.files[part] =
				existing ?? (index === parts.length - 1 ? {size: 0, offset: '0'} : {files: {}});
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
		expect(() =>
			verifyBinaryBytes(pe(0xaa64), {platform: 'win32', arch: 'x64', label: 'studio engine'}),
		).toThrow(/built for arm64/);
		expect(() =>
			verifyBinaryBytes(elf(62), {platform: 'win32', arch: 'x64', label: 'studio engine'}),
		).toThrow(/elf binary/);
	});

	it('passes a complete packaged app and fails on wrong-arch engine', () => {
		const app = stagedWinApp();
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).not.toThrow();
		fs.writeFileSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'), pe(0xaa64));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(
			/studio engine.*arm64/s,
		);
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
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'linux', arch: 'x64', productFilename: 'Fluxer'}),
		).not.toThrow();
	});

	it('fails when the studio engine or Discord runtime is missing', () => {
		const app = stagedWinApp();
		fs.rmSync(path.join(app, 'resources', 'studio-engine', 'studio-engine.exe'));
		expect(() => verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64'})).toThrow(
			/studio engine.*missing/s,
		);
		const app2 = stagedWinApp();
		fs.writeFileSync(
			path.join(app2, 'resources', 'app.asar'),
			asar(['node_modules/discord.js/package.json']),
		);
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
		expect(() =>
			verifyPackagedAppDir(app, {platform: 'win32', arch: 'x64', portable: true}),
		).not.toThrow();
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
		expect(() =>
			verifyPortableZip(badZip, {name: 'bad', platform: 'win32', arch: 'x64'}),
		).toThrow(/missing required/);
	});
});
