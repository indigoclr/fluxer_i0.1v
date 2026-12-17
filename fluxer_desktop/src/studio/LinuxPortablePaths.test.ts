// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {fromPortableRelative, toPortableRelative} from './AudioPolicy';
import {vst3ModuleFingerprint} from './Vst3Host';

describe('Linux portable plug-in paths', () => {
	it('never relativizes a case-differing sibling directory', () => {
		// /home/u/Fluxer and /home/u/fluxer are different
		// directories on Linux; Windows case folding moved the
		// plug-in into the portable folder on reload.
		expect(toPortableRelative('/home/u/Fluxer/data/X.vst3', '/home/u/fluxer/data')).toBe(
			'/home/u/Fluxer/data/X.vst3',
		);
		expect(toPortableRelative('/home/u/fluxer/data/plugins/X.vst3', '/home/u/fluxer/data/')).toBe(
			'plugins/X.vst3',
		);
		// A backslash inside a Linux file name is not a separator.
		const stored = toPortableRelative('/home/u/fluxer/data/a\\b.vst3', '/home/u/fluxer/data');
		expect(stored).toBe('a\\b.vst3');
		expect(fromPortableRelative(stored, '/home/u/fluxer/data')).toBe('/home/u/fluxer/data/a\\b.vst3');
	});

	it('keeps Windows rules for drive and UNC shapes on any host', () => {
		expect(toPortableRelative('e:\\fluxerportable\\plugins\\A.vst3', 'E:/FluxerPortable')).toBe(
			'plugins/A.vst3',
		);
		expect(toPortableRelative('\\\\NAS\\Fluxer\\plugins\\A.vst3', '\\\\nas\\fluxer')).toBe(
			'plugins/A.vst3',
		);
	});
});

describe('VST3 bundle fingerprint robustness', () => {
	it('survives a dangling other-arch .so and follows moduleinfo', () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-vst3-fp-'));
		try {
			const bundle = path.join(root, 'Eq.vst3');
			const inner = path.join(bundle, 'Contents', 'x86_64-linux');
			const other = path.join(bundle, 'Contents', 'aarch64-linux');
			const resources = path.join(bundle, 'Contents', 'Resources');
			fs.mkdirSync(inner, {recursive: true});
			fs.mkdirSync(other, {recursive: true});
			fs.mkdirSync(resources, {recursive: true});
			fs.writeFileSync(path.join(inner, 'Eq.so'), 'elf');
			fs.symlinkSync(path.join(root, 'gone.so'), path.join(other, 'Eq.so'));
			fs.writeFileSync(path.join(resources, 'moduleinfo.json'), '{"Classes":[]}');
			const before = vst3ModuleFingerprint(bundle);
			expect(before).not.toBeNull();
			// Class-list-only update: binary untouched.
			fs.writeFileSync(
				path.join(resources, 'moduleinfo.json'),
				'{"Classes":[{"CID":"ABC","Name":"Eq","Category":"Audio Module Class"}]}',
			);
			const after = vst3ModuleFingerprint(bundle);
			expect(after?.size).toBeGreaterThan(before?.size ?? 0);
		} finally {
			fs.rmSync(root, {recursive: true, force: true});
		}
	});
});
