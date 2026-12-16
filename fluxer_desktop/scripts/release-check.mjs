// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFileSync, spawn} from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';

const require = createRequire(import.meta.url);
const {verifyPackagedAppDir} = require('./package-verify.cjs');

const CHANNEL_DATA_DIRECTORIES = Object.freeze({
	stable: 'fluxer',
});
const SERVED_RENDERER_PATTERN = /Serving the renderer: source=(\S+) version=(\S+) bundled=(\S+)/gu;
const REPORTED_BUILD_PATTERN = /The renderer reported its build: (.+)$/gmu;
const REPORTED_WEB_VERSION_PATTERN = /\bWeb (\d+\.\d+\.\d+)\b/u;
const POLL_INTERVAL_MS = 500;
const QUIT_GRACE_MS = 8000;
const USAGE = `Usage: node scripts/release-check.mjs --app <packaged app> --channel <stable> --expect-renderer <version>

Runs a packaged desktop shell in a throwaway portable profile and fails unless the renderer
it serves, and the renderer that reports back from the window, are both the expected version.

  --app <path>               A macOS .app bundle, an unpacked app directory or its executable
  --channel <name>           The channel the shell was built for
  --expect-renderer <ver>    The renderer build version the user must end up on
  --expect-source <name>     bundled or module, when the source also has to match
  --seed-profile <dir>       A portable profile to start from, for example the previous release's
  --package-origin <url>     The package feed to use instead of the one the shell was built for
  --app-arg <arg>            Extra argument for the shell, repeatable
  --timeout-seconds <n>      How long each stage may take, default 180
  --workdir <dir>            Where to create the sandbox, default the system temp directory
  --keep                     Leave the sandbox in place for inspection
`;

class ReleaseCheckError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ReleaseCheckError';
	}
}

function fail(message) {
	throw new ReleaseCheckError(message);
}

function compareVersions(left, right) {
	const a = left.split('.').map((part) => Number.parseInt(part, 10));
	const b = right.split('.').map((part) => Number.parseInt(part, 10));
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

function readOptions() {
	const {values} = parseArgs({
		options: {
			app: {type: 'string'},
			channel: {type: 'string'},
			'expect-renderer': {type: 'string'},
			'expect-source': {type: 'string'},
			'seed-profile': {type: 'string'},
			'package-origin': {type: 'string'},
			'app-arg': {type: 'string', multiple: true, default: []},
			'timeout-seconds': {type: 'string', default: '180'},
			workdir: {type: 'string'},
			keep: {type: 'boolean', default: false},
			help: {type: 'boolean', default: false},
		},
	});
	if (values.help) {
		process.stdout.write(USAGE);
		process.exit(0);
	}
	for (const required of ['app', 'channel', 'expect-renderer']) {
		if (!values[required]) fail(`--${required} is required\n\n${USAGE}`);
	}
	if (!Object.hasOwn(CHANNEL_DATA_DIRECTORIES, values.channel)) {
		fail(`--channel must be one of ${Object.keys(CHANNEL_DATA_DIRECTORIES).join(', ')}`);
	}
	if (values['expect-source'] != null && !['bundled', 'module'].includes(values['expect-source'])) {
		fail('--expect-source must be bundled or module');
	}
	if (!/^\d+$/u.test(values['timeout-seconds'])) {
		fail('--timeout-seconds must be a positive integer');
	}
	const timeoutSeconds = Number.parseInt(values['timeout-seconds'], 10);
	if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
		fail('--timeout-seconds must be a positive integer');
	}
	return {
		app: path.resolve(values.app),
		channel: values.channel,
		expectRenderer: values['expect-renderer'],
		expectSource: values['expect-source'] ?? null,
		seedProfile: values['seed-profile'] == null ? null : path.resolve(values['seed-profile']),
		packageOrigin: values['package-origin'] ?? null,
		appArgs: values['app-arg'],
		timeoutMs: timeoutSeconds * 1000,
		workdir: values.workdir == null ? os.tmpdir() : path.resolve(values.workdir),
		keep: values.keep,
	};
}

function copyTree(source, target) {
	if (process.platform === 'darwin') {
		execFileSync('cp', ['-cR', source, target]);
		return;
	}
	fs.cpSync(source, target, {recursive: true, verbatimSymlinks: true});
}

function stageApp(options, sandbox, packagedAppDir, packagedProof) {
	// Always stage the whole proven package, whatever form
	// --app took (folder, .app bundle, or the executable inside
	// either): launching a bare copied executable proves a
	// binary without the resources/app.asar beside it that the
	// proof covered, and a folder holding a .app bundle has no
	// top-level fluxer executable to find. The launched
	// executable is the exact one the packaged proof verified
	// (packagedProof.executable), at the same package-relative
	// path in the staged copy, never a fluxer* helper or the
	// launcher script a portable folder also holds.
	const staged = path.join(sandbox, path.basename(packagedAppDir) || 'app');
	copyTree(packagedAppDir, staged);
	const executable = path.join(staged, path.relative(packagedAppDir, packagedProof.executable));
	if (!fs.existsSync(executable) || !fs.statSync(executable).isFile()) {
		fail(`staged package holds no executable at ${path.relative(packagedAppDir, packagedProof.executable)}`);
	}
	// No chmod here: the staged copy must launch with the
	// mode the package proof verified, or a non-executable
	// package would pass on a repaired copy.
	return {
		executable,
		portableRoot: packagedAppDir.endsWith('.app') ? path.join(sandbox, 'data') : path.join(staged, 'data'),
		stagedAppDir: staged,
	};
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const {port} = server.address();
			server.close(() => resolve(port));
		});
	});
}

function sleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function readLog(logPath) {
	try {
		return fs.readFileSync(logPath, 'utf8');
	} catch {
		return '';
	}
}

function lastMatch(text, pattern) {
	let last = null;
	for (const match of text.matchAll(pattern)) {
		last = match;
	}
	return last;
}

function observeLog(logPath) {
	const text = readLog(logPath);
	const served = lastMatch(text, SERVED_RENDERER_PATTERN);
	const reported = lastMatch(text, REPORTED_BUILD_PATTERN);
	const reportedVersion = reported == null ? null : (REPORTED_WEB_VERSION_PATTERN.exec(reported[1])?.[1] ?? null);
	return {
		served: served == null ? null : {source: served[1], version: served[2], bundled: served[3]},
		reportedBuild: reported?.[1] ?? null,
		reportedVersion,
	};
}

async function evaluateInPage(debugPort, expression) {
	let targets;
	try {
		targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
	} catch {
		return null;
	}
	const page = targets.find((target) => target.type === 'page' && String(target.url).startsWith('fluxer-app://app'));
	if (page == null) return null;
	return await new Promise((resolve) => {
		const socket = new WebSocket(page.webSocketDebuggerUrl);
		const timer = setTimeout(() => {
			socket.close();
			resolve(null);
		}, 5000);
		socket.addEventListener('open', () => {
			socket.send(
				JSON.stringify({
					id: 1,
					method: 'Runtime.evaluate',
					params: {expression, awaitPromise: true, returnByValue: true},
				}),
			);
		});
		socket.addEventListener('message', (event) => {
			const message = JSON.parse(String(event.data));
			if (message.id !== 1) return;
			clearTimeout(timer);
			socket.close();
			resolve(message.result?.result?.value ?? null);
		});
		socket.addEventListener('error', () => {
			clearTimeout(timer);
			resolve(null);
		});
	});
}

async function servedVersionInPage(debugPort) {
	const value = await evaluateInPage(
		debugPort,
		"fetch('/version.json', {cache: 'no-store'}).then((response) => response.json()).then((body) => body.version).catch(() => null)",
	);
	return typeof value === 'string' ? value : null;
}

function startupFailure(logPath) {
	try {
		const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/u);
		const index = lines.findIndex((line) => /\[NativeModulePreflight\] Fatal/u.test(line));
		return index < 0 ? null : lines.slice(index, index + 3).join(' ');
	} catch {
		return null;
	}
}

async function waitForRenderer({logPath, debugPort, version, timeoutMs, label, child = null}) {
	const deadline = Date.now() + timeoutMs;
	let observed = {log: observeLog(logPath), page: null};
	while (Date.now() < deadline) {
		if (child != null && (child.exitCode != null || child.signalCode != null)) {
			const failure = startupFailure(logPath);
			fail(
				`${label}: the shell exited with ${child.exitCode ?? child.signalCode} before the renderer reported${
					failure == null ? '' : `, ${failure.trim()}`
				}`,
			);
		}
		observed = {log: observeLog(logPath), page: await servedVersionInPage(debugPort)};
		if (
			observed.page === version &&
			observed.log.reportedVersion === version &&
			observed.log.served?.version === version
		) {
			return observed;
		}
		await sleep(POLL_INTERVAL_MS);
	}
	fail(
		`${label}: expected renderer ${version}, the shell serves ${observed.log.served?.version ?? 'nothing'} from ${
			observed.log.served?.source ?? 'nowhere'
		}, the window loads ${observed.page ?? 'nothing'} and reports ${observed.log.reportedBuild ?? 'nothing'}${
			startupFailure(logPath) == null ? '' : `, ${startupFailure(logPath)}`
		}`,
	);
}

function killWindowsTree(child, executable) {
	for (const args of [
		['/PID', String(child.pid), '/T', '/F'],
		['/IM', path.basename(executable), '/T', '/F'],
	]) {
		try {
			execFileSync('taskkill', args, {stdio: 'ignore'});
		} catch {}
	}
}

async function removeSandbox(sandbox) {
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			fs.rmSync(sandbox, {recursive: true, force: true});
			return;
		} catch (error) {
			if (attempt === 19) {
				process.stderr.write(`could not remove ${sandbox}: ${error.message}\n`);
				return;
			}
			await sleep(500);
		}
	}
}

async function stop(child, executable) {
	if (process.platform === 'win32') {
		killWindowsTree(child, executable);
		return;
	}
	if (child.exitCode != null || child.signalCode != null) return;
	const exited = new Promise((resolve) => {
		child.once('exit', resolve);
	});
	child.kill('SIGTERM');
	const graceful = await Promise.race([exited.then(() => true), sleep(QUIT_GRACE_MS).then(() => false)]);
	if (!graceful) {
		child.kill('SIGKILL');
		await exited;
	}
}

function packagedAppDirFor(appPath) {
	if (!fs.existsSync(appPath)) fail(`--app does not exist: ${appPath}`);
	const stat = fs.statSync(appPath);
	if (stat.isDirectory()) return appPath;
	if (!stat.isFile()) fail(`--app is neither a packaged app directory nor its executable: ${appPath}`);
	// An executable path still has to prove the package around
	// it: the unpacked folder it sits in, or the .app bundle
	// whose Contents/MacOS holds it. Verifying nothing and
	// launching a bare binary would let a stale renderer beside
	// it pass on the launch log alone.
	const parent = path.dirname(appPath);
	if (path.basename(parent) === 'MacOS' && path.basename(path.dirname(parent)) === 'Contents') {
		return path.dirname(path.dirname(parent));
	}
	return parent;
}

async function run() {
	const options = readOptions();
	// Release gate before launch: a packaged app without its studio
	// engine, with a wrong-arch engine, or without the Discord
	// runtime fails here instead of shipping as a green build that
	// only breaks when the user opens the studio. The check runs on
	// the target machine, so host platform/arch are the target's.
	const expectedRendererVersion = process.env.BUILD_VERSION || options.expectRenderer;
	// Commit anchor when the operator/CI provides one; a
	// portable package also carries it in BUILD-METADATA.json,
	// which the packaged proof reads as the anchor. With
	// neither, the proof fails by name instead of adopting
	// the renderer's own stamp.
	const expectedSourceSha =
		[process.env.SOURCE_SHA, process.env.FLUXER_SOURCE_SHA, process.env.GITHUB_SHA]
			.map((value) => value?.trim().toLowerCase())
			.find((value) => value && /^[0-9a-f]{40}$/.test(value)) ?? undefined;
	const packagedAppDir = packagedAppDirFor(options.app);
	// The sandbox must not live inside the package being proven:
	// staging would copy the sandbox into itself and the staged
	// tree could never match the packaged proof.
	{
		const relativeWorkdir = path.relative(packagedAppDir, options.workdir);
		if (
			relativeWorkdir === '' ||
			(!relativeWorkdir.startsWith(`..${path.sep}`) && relativeWorkdir !== '..' && !path.isAbsolute(relativeWorkdir))
		) {
			fail(`--workdir ${options.workdir} is inside the packaged app ${packagedAppDir}; point it elsewhere`);
		}
	}
	let packagedProof;
	let stagedProof = null;
	try {
		// Renderer anchor: BUILD_VERSION when the operator has
		// it, else the expected renderer version (the bundled
		// renderer must then be that version; set BUILD_VERSION
		// to the bundled version when a newer module renderer
		// is expected to be served instead).
		packagedProof = verifyPackagedAppDir(packagedAppDir, {
			platform: process.platform,
			arch: process.arch,
			expectedRendererVersion,
			expectedSourceSha,
		});
	} catch (error) {
		if (error instanceof ReleaseCheckError) throw error;
		fail(`packaged app verification failed: ${error.message}`);
	}
	// An executable --app must be the packaged executable
	// itself: proving Fluxer.exe in the folder and then
	// launching a helper beside it would prove a different
	// entry point than the one users run.
	if (
		fs.statSync(options.app).isFile() &&
		fs.realpathSync(options.app) !== fs.realpathSync(packagedProof.executable)
	) {
		fail(
			`--app ${options.app} is not the packaged executable ${packagedProof.executable}; ` +
				'pass the packaged executable, its folder, or its .app bundle',
		);
	}
	fs.mkdirSync(options.workdir, {recursive: true});
	const sandbox = fs.mkdtempSync(path.join(options.workdir, 'fluxer-release-check-'));
	const {executable, portableRoot, stagedAppDir} = stageApp(options, sandbox, packagedAppDir, packagedProof);
	{
		// The copy that actually launches must be the package
		// that was proven: re-verify the staged tree and hold its
		// renderer digest against the original proof.
		try {
			stagedProof = verifyPackagedAppDir(stagedAppDir, {
				platform: process.platform,
				arch: process.arch,
				expectedRendererVersion,
				expectedSourceSha: packagedProof.renderer.sourceSha,
			});
			if (stagedProof.renderer.digest !== packagedProof.renderer.digest) {
				fail(
					`staged renderer digest ${stagedProof.renderer.digest} does not match the verified package ` +
					`${packagedProof.renderer.digest} (RendererChangedAfterVerificationError)`,
				);
			}
			if (stagedProof.treeDigest !== packagedProof.treeDigest) {
				fail(
					`staged whole-tree digest ${stagedProof.treeDigest} (${stagedProof.treeFileCount} files) does not match the verified package ` +
					`${packagedProof.treeDigest} (${packagedProof.treeFileCount} files) (RendererChangedAfterVerificationError)`,
				);
			}
			if (
				stagedProof.shell.digest !== packagedProof.shell.digest ||
				stagedProof.executableDigest !== packagedProof.executableDigest ||
				stagedProof.engineDigest !== packagedProof.engineDigest
			) {
				fail(
					`staged shell/executable/engine digests (${stagedProof.shell.digest}, ${stagedProof.executableDigest}, ` +
						`${stagedProof.engineDigest}) do not match the verified package (${packagedProof.shell.digest}, ` +
						`${packagedProof.executableDigest}, ${packagedProof.engineDigest}) (RendererChangedAfterVerificationError)`,
				);
			}
		} catch (error) {
			if (error instanceof ReleaseCheckError) throw error;
			fail(`staged packaged app verification failed: ${error.message}`);
		}
	}
	const profile = path.join(portableRoot, CHANNEL_DATA_DIRECTORIES[options.channel]);
	if (options.seedProfile != null) {
		// The seed replaces any profile the staged package
		// carried; merging the two would launch a profile
		// neither the seed nor the package proof describes.
		const relativeSeed = path.relative(stagedAppDir, options.seedProfile);
		if (
			relativeSeed === '' ||
			(!relativeSeed.startsWith(`..${path.sep}`) && relativeSeed !== '..' && !path.isAbsolute(relativeSeed))
		) {
			fail(`--seed-profile ${options.seedProfile} is inside the staged package; point it at the original profile`);
		}
		fs.mkdirSync(portableRoot, {recursive: true});
		fs.rmSync(profile, {force: true, recursive: true});
		copyTree(options.seedProfile, profile);
	}
	// A staged portable folder that was run before carries its
	// old profile logs: a stale "serving renderer" line must
	// never satisfy this launch's proof, seed or no seed.
	for (const stale of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
		fs.rmSync(path.join(profile, stale), {force: true});
	}
	fs.rmSync(path.join(profile, 'logs'), {force: true, recursive: true});
	fs.mkdirSync(profile, {recursive: true});
	const logPath = path.join(profile, 'logs', 'main.log');
	const debugPort = await freePort();
	const launchArguments = ['--fluxer-portable', `--remote-debugging-port=${debugPort}`, ...options.appArgs];
	const environment = {...process.env};
	if (options.packageOrigin != null) {
		environment.FLUXER_DESKTOP_PACKAGE_ORIGIN = options.packageOrigin;
	}
	const child = spawn(executable, launchArguments, {env: environment, stdio: 'ignore'});
	const result = {
		sandbox,
		executable,
		profile,
		expectRenderer: options.expectRenderer,
		packagedRenderer: {
			version: packagedProof.renderer.version,
			digest: packagedProof.renderer.digest,
			fileCount: packagedProof.renderer.fileCount,
			verifiedAssetCount: packagedProof.renderer.verifiedAssetCount,
			cssReferenceCount: packagedProof.renderer.cssReferenceCount,
			linkedAssetCount: packagedProof.renderer.linkedAssets.length,
			entryScripts: packagedProof.renderer.entryScripts,
		},
		packagedShell: packagedProof.shell,
		packagedTree: {
			digest: packagedProof.treeDigest,
			fileDigest: packagedProof.treeFileDigest,
			fileCount: packagedProof.treeFileCount,
			symlinkCount: packagedProof.treeSymlinkCount,
			directoryCount: packagedProof.treeDirectoryCount,
			bytes: packagedProof.treeBytes,
			executableDigest: packagedProof.executableDigest,
			engineDigest: packagedProof.engineDigest,
		},
		stagedRenderer:
			stagedProof == null
				? null
				: {
						version: stagedProof.renderer.version,
						digest: stagedProof.renderer.digest,
						fileCount: stagedProof.renderer.fileCount,
						verifiedAssetCount: stagedProof.renderer.verifiedAssetCount,
						cssReferenceCount: stagedProof.renderer.cssReferenceCount,
						linkedAssetCount: stagedProof.renderer.linkedAssets.length,
						entryScripts: stagedProof.renderer.entryScripts,
					},
		stagedShell: stagedProof == null ? null : stagedProof.shell,
		stagedTree:
			stagedProof == null
				? null
				: {
						digest: stagedProof.treeDigest,
						fileDigest: stagedProof.treeFileDigest,
						fileCount: stagedProof.treeFileCount,
						symlinkCount: stagedProof.treeSymlinkCount,
						directoryCount: stagedProof.treeDirectoryCount,
						bytes: stagedProof.treeBytes,
						executableDigest: stagedProof.executableDigest,
						engineDigest: stagedProof.engineDigest,
						rendererDigest: stagedProof.renderer.digest,
						shellDigest: stagedProof.shell.digest,
					},
		stages: [],
	};
	try {
		const final = await waitForRenderer({
			logPath,
			debugPort,
			version: options.expectRenderer,
			timeoutMs: options.timeoutMs,
			label: 'launch',
			child,
		});
		result.stages.push({stage: 'launch', ...final});
		const served = final.log.served;
		if (options.expectSource != null && served.source !== options.expectSource) {
			fail(`the shell serves the ${served.source} renderer, expected the ${options.expectSource} one`);
		}
		if (served.bundled !== 'none' && compareVersions(served.version, served.bundled) < 0) {
			fail(`the shell serves renderer ${served.version}, older than the ${served.bundled} it bundles`);
		}
		result.shellPid = child.pid;
		result.shellStillRunning = child.exitCode == null && child.signalCode == null;
		result.ok = true;
	} finally {
		await stop(child, executable);
		if (!options.keep) {
			await removeSandbox(sandbox);
		}
	}
	process.stdout.write(`${JSON.stringify(result, null, '\t')}\n`);
}

run().catch((error) => {
	process.stderr.write(`${error instanceof ReleaseCheckError ? error.message : (error?.stack ?? String(error))}\n`);
	process.exit(1);
});
