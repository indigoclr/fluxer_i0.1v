// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Checks every ELF shipped in a Linux portable ZIP (fluxer,
 * studio-engine, chrome-sandbox, *.so*, *.node) against a glibc
 * ceiling, default GLIBC_2.39 (Ubuntu 24.04, the build environment
 * and documented minimum). Exits non-zero when any file requires a
 * newer glibc or the ZIP contains no ELF at all.
 *
 *   node scripts/check-portable-glibc.mjs dist-portable/Fluxer-Portable-linux-x64.zip [--max 2.39]
 *
 * This exists because electron-builder's own glibc baseline check
 * skips `--dir` packs, which is exactly how the portable ZIP is
 * produced, so without this the shipped ZIP was never checked.
 */

import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {LINUX_PORTABLE_GLIBC_CEILING, parseGlibcVersionName, verifyPortableZipGlibc} = require('./package-verify.cjs');

const args = process.argv.slice(2);
let zipPath = null;
let ceiling = LINUX_PORTABLE_GLIBC_CEILING;
for (let index = 0; index < args.length; index += 1) {
	if (args[index] === '--max') {
		ceiling = parseGlibcVersionName(`GLIBC_${args[index + 1] ?? ''}`);
		if (ceiling == null) {
			console.error(`Invalid --max value: ${args[index + 1]} (expected e.g. 2.39)`);
			process.exit(2);
		}
		index += 1;
	} else if (!args[index].startsWith('--') && zipPath == null) {
		zipPath = args[index];
	} else {
		console.error(`Unknown argument: ${args[index]}`);
		process.exit(2);
	}
}
if (!zipPath) {
	console.error('Usage: check-portable-glibc.mjs <portable.zip> [--max 2.39]');
	process.exit(2);
}

try {
	const checked = verifyPortableZipGlibc(zipPath, {ceiling});
	for (const {name, maximum} of checked) {
		console.log(`${name}: ${maximum?.name ?? 'no glibc version needs'}`);
	}
	console.log(`OK: ${checked.length} ELF file(s) at or below ${ceiling.name} in ${zipPath}`);
} catch (error) {
	console.error(`glibc check failed: ${error.message}`);
	process.exit(1);
}
