// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';

// Regression for the arm64 startup-proof diagnosis failure
// (.49/.50/.51): bare Get-Content inside a PowerShell function is
// captured into the function's pipeline return value, so diagnostic
// content never reached the CI log, and Test-StartupProof could
// return a truthy array even when the proof fields mismatched.
// Diagnostics must go to the console via Write-Host, and the
// verdict must be a single boolean.
const workflowPath = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..',
	'.github',
	'workflows',
	'portable-release.yml',
);
const workflow = fs.readFileSync(workflowPath, 'utf8');

function extractFunction(name, endMarker) {
	const start = workflow.indexOf(`function ${name}`);
	assert.notEqual(start, -1, `${name} not found in workflow`);
	const end = workflow.indexOf(endMarker, start);
	assert.notEqual(end, -1, `${name} end marker not found`);
	return workflow
		.slice(start, end)
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');
}

describe('startup proof workflow diagnostics', () => {
	test('no bare Get-Content pipeline output in the proof step', () => {
		const proofStep = workflow.slice(workflow.indexOf('id: launch-proof'));
		for (const line of proofStep.split('\n')) {
			const trimmed = line.trim();
			if (trimmed.startsWith('#')) continue;
			assert.ok(
				!/^Get-Content\b/.test(trimmed),
				`bare Get-Content captures into function return value: ${trimmed}`,
			);
		}
		assert.match(
			proofStep,
			/Write-Host \(Get-Content -LiteralPath \$proof -Raw -Encoding UTF8\)/,
		);
		assert.match(
			proofStep,
			/Write-Host \(Get-Content -LiteralPath \$evidence -Raw -Encoding UTF8\)/,
		);
	});

	test('diagnostics are collected and uploaded as an artifact', () => {
		assert.match(workflow, /name: Collect startup diagnostics[\s\S]{0,800}?\n\s+if: always\(\)/);
		assert.match(workflow, /name: Upload startup diagnostics\n\s+if: always\(\)/);
		assert.match(workflow, /if-no-files-found: error/);
		assert.match(workflow, /include-hidden-files: true/);
		assert.match(workflow, /GITHUB_STEP_SUMMARY/);
		assert.match(workflow, /attempt-manifest\.txt/);
	});

	test('Test-StartupProof returns a single boolean and prints proof content', (t) => {
		const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
			encoding: 'utf8',
		});
		if (pwsh.error || pwsh.status !== 0) {
			t.skip('pwsh not available on this host; Windows CI runs this fixture');
			return;
		}
		const fn = extractFunction('Test-StartupProof', '          # Primary attempt');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-proof-fixture-'));
		const valid = {
			proof: 'fluxer-startup-proof/v1',
			windowReady: true,
			rendererConfirmed: true,
			rendererSandboxed: true,
			proofRenderer: true,
			noSandboxSwitch: false,
			platform: 'win32',
		};
		fs.writeFileSync(path.join(dir, 'valid.json'), JSON.stringify(valid), 'utf8');
		fs.writeFileSync(
			path.join(dir, 'mismatch.json'),
			JSON.stringify({...valid, rendererConfirmed: false}),
			'utf8',
		);
		const script = [
			fn,
			`$valid = Test-StartupProof '${path.join(dir, 'valid.json')}'`,
			`$mismatch = Test-StartupProof '${path.join(dir, 'mismatch.json')}'`,
			`$missing = Test-StartupProof '${path.join(dir, 'absent.json')}'`,
			'foreach ($pair in @(@("valid", $valid, $true), @("mismatch", $mismatch, $false), @("missing", $missing, $false))) {',
			'  if ($pair[1] -isnot [bool]) { Write-Host "FAIL $($pair[0]) not-single-bool: $($pair[1].GetType().FullName)"; exit 2 }',
			'  if ($pair[1] -ne $pair[2]) { Write-Host "FAIL $($pair[0]) expected $($pair[2]) got $($pair[1])"; exit 3 }',
			'  Write-Host "OK $($pair[0])=$($pair[1])"',
			'}',
		].join('\n');
		const scriptPath = path.join(dir, 'fixture.ps1');
		fs.writeFileSync(scriptPath, script, 'utf8');
		const run = spawnSync('pwsh', ['-NoProfile', '-File', scriptPath], {encoding: 'utf8'});
		assert.equal(run.status, 0, `pwsh fixture failed:\n${run.stdout}\n${run.stderr}`);
		// Display path: proof content reaches the console, not the
		// function return value.
		assert.match(run.stdout, /fluxer-startup-proof\/v1/);
		assert.match(run.stdout, /OK valid=True/);
		assert.match(run.stdout, /OK mismatch=False/);
		assert.match(run.stdout, /OK missing=False/);
	});
});
