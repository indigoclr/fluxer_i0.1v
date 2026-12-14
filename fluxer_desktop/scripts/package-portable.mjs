// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Builds a portable distribution folder/ZIP from an electron-builder
 * unpacked output directory:
 *
 *   node scripts/package-portable.mjs --input dist-electron/win-unpacked \
 *     --output dist-portable --name Fluxer-Portable-win-x64
 *
 * The result is the app files plus a `.portable` marker (which is what
 * turns portable mode on), PORTABLE.md, an empty `data/` directory and a
 * SHA-256 checksum file next to the ZIP. Signing/notarization is not done
 * here: sign the app before packaging, exactly like the installer build.
 * A portable folder must never be produced from a signed-then-modified
 * binary, so this script only adds files next to the app, never inside
 * the .app bundle or the executable.
 */

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

function argValue(name) {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : null;
}

const input = argValue('--input');
const output = argValue('--output') ?? 'dist-portable';
const name = argValue('--name') ?? 'Fluxer-Portable';
if (!input || !fs.existsSync(input)) {
	console.error('Usage: package-portable.mjs --input <unpacked-dir> [--output <dir>] [--name <name>]');
	process.exit(1);
}

const stage = path.join(output, name);
fs.rmSync(stage, {recursive: true, force: true});
fs.mkdirSync(stage, {recursive: true});
fs.cpSync(input, stage, {recursive: true});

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
console.log(`Stripped ${strippedFiles} files (${(strippedBytes / 1024 / 1024).toFixed(1)} MiB) for lightweight portable build`);

// Portable marker + data directory + docs, next to the executable.
fs.writeFileSync(path.join(stage, '.portable'), '');
fs.mkdirSync(path.join(stage, 'data'), {recursive: true});
const portableDoc = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'PORTABLE.md');
if (fs.existsSync(portableDoc)) {
	fs.copyFileSync(portableDoc, path.join(stage, 'PORTABLE.md'));
}

// Linux portable archives must preserve executable bits, which ZIP
// created here would not guarantee; use tar.gz off Windows.
const archiveExt = process.platform === 'win32' ? 'zip' : 'tar.gz';
const zipPath = path.join(output, `${name}.${archiveExt}`);
fs.rmSync(zipPath, {force: true});
if (process.platform === 'win32') {
	execFileSync(
		'powershell',
		['-NoProfile', '-Command', `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zipPath}'`],
		{stdio: 'inherit'},
	);
} else {
	execFileSync('tar', ['-czf', path.resolve(zipPath), name], {cwd: output, stdio: 'inherit'});
}

const hash = createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
fs.writeFileSync(`${zipPath}.sha256`, `${hash}  ${path.basename(zipPath)}\n`);
console.log(`Portable package: ${zipPath}`);
console.log(`SHA-256: ${hash}`);
