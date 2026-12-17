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
// Windows checkouts may deliver CRLF (text=auto, no eol pin), so
// every assertion and extraction below runs on LF-normalized text.
// Normalizing is not relaxing: the regexes stay exactly as strict,
// they just stop depending on the checkout's line endings
// (2026.1216.52 failure at the Upload-step regex).
function normalizeLineEndings(text) {
	return text.replace(/\r\n/g, '\n');
}

const workflow = normalizeLineEndings(fs.readFileSync(workflowPath, 'utf8'));

function extractFunction(name, endMarker, source = workflow) {
	const start = source.indexOf(`function ${name}`);
	assert.notEqual(start, -1, `${name} not found in workflow`);
	const end = source.indexOf(endMarker, start);
	assert.notEqual(end, -1, `${name} end marker not found`);
	return source
		.slice(start, end)
		.split('\n')
		.map((line) => line.replace(/^ {10}/, ''))
		.join('\n');
}

function assertProofStepDiagnostics(text) {
	const proofStep = text.slice(text.indexOf('id: launch-proof'));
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
}

function assertDiagnosticsArtifact(text) {
	assert.match(text, /name: Collect startup diagnostics[\s\S]{0,800}?\n\s+if: always\(\)/);
	assert.match(text, /name: Upload startup diagnostics\n\s+if: always\(\)/);
	assert.match(text, /if-no-files-found: error/);
	assert.match(text, /include-hidden-files: true/);
	assert.match(text, /GITHUB_STEP_SUMMARY/);
	assert.match(text, /attempt-manifest\.txt/);
}

describe('shared x64 renderer build path', () => {
	// 2026.1216.69: the lingui SWC macro transform did not run
	// on windows-11-arm, so the arm64 job must package the
	// renderer built once on x64, never rebuild it per arch.
	test('release workflow builds renderer on x64 and reuses it in both arch jobs', () => {
		assert.match(workflow, /\n {2}renderer:\n {4}runs-on: windows-latest/);
		assert.match(workflow, /node fluxer_desktop\/scripts\/build\.mjs --shared-assets/);
		assert.match(workflow, /name: shared-renderer-\$\{\{ steps\.source\.outputs\.sha \}\}/);
		assert.match(workflow, /\n {2}build:\n {4}needs: renderer/);
		assert.match(workflow, /name: shared-renderer-\$\{\{ needs\.renderer\.outputs\.sha \}\}/);
		assert.match(workflow, /path: fluxer_desktop\/dist\/renderer/);
		assert.match(workflow, /package:dir --\$\{\{ matrix\.platform \}\} --\$\{\{ matrix\.arch \}\} --use-shared-renderer/);
	});

	test('linux workflow uses the same shared-renderer mechanism', () => {
		const linux = normalizeLineEndings(
			fs.readFileSync(path.join(path.dirname(workflowPath), 'portable-linux.yml'), 'utf8'),
		);
		assert.match(linux, /\n {2}renderer:\n {4}runs-on: ubuntu-24\.04/);
		assert.match(linux, /node fluxer_desktop\/scripts\/build\.mjs --shared-assets/);
		assert.match(linux, /\n {2}linux:\n {4}needs: renderer/);
		assert.match(linux, /package:dir --linux --x64 --use-shared-renderer/);
	});

	test('package-dir forwards --use-shared-renderer to build.mjs only', () => {
		const packageDir = fs.readFileSync(
			path.join(path.dirname(fileURLToPath(import.meta.url)), 'package-dir.mjs'),
			'utf8',
		);
		assert.match(packageDir, /argv\.includes\('--use-shared-renderer'\)/);
		assert.match(packageDir, /\.\.\.argv\.filter\(\(argument\) => argument !== '--use-shared-renderer'\)/);
	});
});

describe('startup proof workflow diagnostics', () => {
	test('no bare Get-Content pipeline output in the proof step', () => {
		assertProofStepDiagnostics(workflow);
	});

	test('diagnostics are collected and uploaded as an artifact', () => {
		assertDiagnosticsArtifact(workflow);
	});

	test('CRLF checkout passes the same assertions after normalization', () => {
		const crlf = workflow.replace(/\n/g, '\r\n');
		assert.ok(crlf.includes('\r\n'), 'synthetic CRLF input must actually use CRLF');
		const normalized = normalizeLineEndings(crlf);
		assert.equal(normalized, workflow);
		assertProofStepDiagnostics(normalized);
		assertDiagnosticsArtifact(normalized);
		const fn = extractFunction('Test-StartupProof', '          # Primary attempt', normalized);
		assert.ok(!fn.includes('\r'), 'extracted function must not carry CR');
		assert.match(fn, /function Test-StartupProof/);
	});

	// Inner pwsh budgets 10 s + 30 s < explicit 45 s test
	// budget: a hung pwsh is killed and fails by name instead
	// of waiting unbounded (node:test has no default timeout).
	test('Test-StartupProof returns a single boolean and prints proof content', {timeout: 45_000}, (t) => {
		const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
			encoding: 'utf8',
			timeout: 10_000,
			killSignal: 'SIGTERM',
		});
		if (pwsh.error?.code === 'ETIMEDOUT') {
			assert.fail('pwsh probe timed out after 10000ms (child killed)');
		}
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
		const run = spawnSync('pwsh', ['-NoProfile', '-File', scriptPath], {
			encoding: 'utf8',
			timeout: 30_000,
			killSignal: 'SIGTERM',
		});
		assert.equal(
			run.status,
			0,
			run.error?.code === 'ETIMEDOUT'
				? 'pwsh fixture timed out after 30000ms (child killed)'
				: `pwsh fixture failed:\n${run.stdout}\n${run.stderr}`,
		);
		// Display path: proof content reaches the console, not the
		// function return value.
		assert.match(run.stdout, /fluxer-startup-proof\/v1/);
		assert.match(run.stdout, /OK valid=True/);
		assert.match(run.stdout, /OK mismatch=False/);
		assert.match(run.stdout, /OK missing=False/);
	});
});
