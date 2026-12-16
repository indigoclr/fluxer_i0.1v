// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {appendStartupBreadcrumb, startupBreadcrumbPath} from './StartupBreadcrumb';

describe('startup breadcrumb', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
	});

	it('entry stage is appended synchronously before any Bootstrap import', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-breadcrumb-'));
		dirs.push(dir);
		const proofFile = path.join(dir, 'proof.json');
		const order: Array<string> = [];
		// Mirrors LaunchEntry: breadcrumb first, dynamic import second.
		// The file must already name the stage when the import starts,
		// so a stop inside Bootstrap evaluation is not silence.
		const appended = appendStartupBreadcrumb('entry', {FLUXER_STARTUP_PROOF_FILE: proofFile}, {
			append: (file, data) => {
				order.push('breadcrumb');
				fs.appendFileSync(file, data);
			},
			now: () => '2026-12-16T00:00:00.000Z',
		});
		order.push('import');
		expect(appended).toBe(true);
		expect(order).toEqual(['breadcrumb', 'import']);
		const lines = fs.readFileSync(startupBreadcrumbPath(proofFile), 'utf8').trim().split('\n');
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
			breadcrumb: 'fluxer-startup-breadcrumb/v1',
			stage: 'entry',
			at: '2026-12-16T00:00:00.000Z',
		});
		// Stages accumulate in order beside the proof file.
		appendStartupBreadcrumb('bootstrap-imported', {FLUXER_STARTUP_PROOF_FILE: proofFile});
		const stages = fs
			.readFileSync(startupBreadcrumbPath(proofFile), 'utf8')
			.trim()
			.split('\n')
			.map((line) => (JSON.parse(line) as {stage: string}).stage);
		expect(stages).toEqual(['entry', 'bootstrap-imported']);
	});

	it('write failure goes to stderr synchronously and never throws', () => {
		const stderr: Array<string> = [];
		const appended = appendStartupBreadcrumb(
			'entry',
			{FLUXER_STARTUP_PROOF_FILE: '/nonexistent-dir/proof.json'},
			{
				append: () => {
					throw new Error('ENOENT: no such directory');
				},
				writeStderr: (data) => stderr.push(data),
			},
		);
		expect(appended).toBe(false);
		expect(stderr.join('')).toContain('failed to append stage entry');
		expect(stderr.join('')).toContain('ENOENT');
	});

	it('does nothing on normal launch without the env opt-in', () => {
		let appends = 0;
		const deps = {
			append: () => {
				appends += 1;
			},
		};
		expect(appendStartupBreadcrumb('entry', {}, deps)).toBe(false);
		expect(appendStartupBreadcrumb('entry', {FLUXER_STARTUP_PROOF_FILE: ''}, deps)).toBe(false);
		expect(appends).toBe(0);
	});
});
