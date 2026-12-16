// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {
	assertRendererCopyPathsDisjoint,
	assertRendererProofPrunedOnly,
	assertRendererProofUnchanged,
	RendererChangedAfterVerificationError,
	RendererNotDesktopError,
	RendererOutputIncompleteError,
	RendererServiceWorkerPresentError,
	RendererSourceDestinationOverlapError,
	RendererVersionAnchorMissingError,
	RendererVersionMismatchError,
	verifyRendererDist,
} from './build.mjs';

// --use-shared-renderer reuses dist/renderer without copying:
// verifyRendererDist is the proof that path must not skip. The
// proof is positive (desktop meta + module-map desktopRenderer
// + entry hash), not merely "index.html and assets exist and
// sw.js is absent": a web bundle with sw.js deleted, an empty
// index.html, or a swapped entry script must fail by name.
function sha256(content) {
	return createHash('sha256').update(content).digest('hex');
}

const SOURCE_SHA = 'a'.repeat(40);

function rendererDir(overrides = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-renderer-'));
	const entryContent = overrides.entryContent ?? 'console.log("desktop entry");';
	const version = overrides.version ?? '1.2.3';
	const indexHtml =
		overrides.indexHtml ??
		'<!doctype html><html><head>' +
			'<meta name="fluxer-boot-state-format" content="7.4">' +
			'</head><body><script type="module" src="/assets/main.js"></script></body></html>';
	const versionJson = JSON.stringify({version});
	const files = {
		'index.html': indexHtml,
		'assets/main.js': entryContent,
		'version.json': versionJson,
		...(overrides.extraFiles ?? {}),
	};
	// The normal fixture is the new generation shape: every
	// file except module-map.json itself listed with its
	// sha256, build.sourceSha stamped. Tamper tests pass an
	// explicit moduleMap to break exactly one part of it.
	const moduleMap = overrides.moduleMap ?? {
		build: {version, channel: 'stable', desktopRenderer: true, sourceSha: SOURCE_SHA},
		assets: Object.fromEntries(
			Object.entries(files)
				.filter(([relative]) => !(overrides.omitFromModuleMap ?? []).includes(relative))
				.map(([relative, content]) => [relative, sha256(content)]),
		),
	};
	if (overrides.moduleMap != null) {
		// Custom maps in tamper tests break one named part;
		// fill the generation-shape defaults they do not
		// mention (sourceSha stamp, index/version/entry
		// listings) so the failure stays the named one.
		moduleMap.build = {sourceSha: SOURCE_SHA, ...moduleMap.build};
		moduleMap.assets = {
			'index.html': sha256(indexHtml),
			'version.json': sha256(versionJson),
			'assets/main.js': sha256(entryContent),
			...moduleMap.assets,
		};
	}
	for (const [relative, content] of Object.entries(files)) {
		const target = path.join(dir, relative);
		fs.mkdirSync(path.dirname(target), {recursive: true});
		fs.writeFileSync(target, content);
	}
	fs.writeFileSync(path.join(dir, 'module-map.json'), JSON.stringify(moduleMap));
	return dir;
}

describe('verifyRendererDist (--use-shared-renderer proof)', () => {
	test('accepts a desktop renderer and returns a digest proof', () => {
		const proof = verifyRendererDist(rendererDir(), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		assert.equal(proof.version, '1.2.3');
		assert.match(proof.digest, /^[0-9a-f]{64}$/u);
		assert.deepEqual(proof.entryScripts, ['assets/main.js']);
		assert.ok(proof.fileCount >= 4);
	});

	test('rejects a web bundle carrying sw.js at any depth', () => {
		assert.throws(
			() =>
				verifyRendererDist(rendererDir({extraFiles: {'sw.js': 'self.addEventListener("fetch",()=>{})'}}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			RendererServiceWorkerPresentError,
		);
		assert.throws(
			() => verifyRendererDist(rendererDir({extraFiles: {'assets/sw.js.map': '{}'}}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererServiceWorkerPresentError,
		);
	});

	test('rejects a web bundle even with sw.js deleted (no desktop proof)', () => {
		// Web index: app-shell meta instead of boot-state meta.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml:
							'<!doctype html><html><head><meta name="fluxer-build" content="1.2.3"></head>' +
							'<body><script type="module" src="/assets/main.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// Desktop-looking index but module-map says web build.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: false},
							assets: {'assets/main.js': sha256('console.log("desktop entry");')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// No desktop meta at all.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml: '<!doctype html><html><body><script src="/assets/main.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
	});

	test('anchors the version to the shell BUILD_VERSION, not just internal agreement', () => {
		// A previous release's renderer is internally consistent
		// (version.json == module-map) but must not ship inside a
		// shell built for a different version.
		const stale = rendererDir({version: '1.2.2'});
		// Without the anchor there is no proof at all: omission is a
		// named failure, never a skipped version check.
		assert.throws(() => verifyRendererDist(stale), RendererVersionAnchorMissingError);
		assert.throws(() => verifyRendererDist(rendererDir(), {}), RendererVersionAnchorMissingError);
		assert.throws(() => verifyRendererDist(rendererDir(), {expectedVersion: ''}), RendererVersionAnchorMissingError);
		assert.throws(() => verifyRendererDist(stale, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererVersionMismatchError);
		assert.doesNotThrow(() => verifyRendererDist(rendererDir(), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}));
		// Without BUILD_VERSION the anchor is "dev": a versioned
		// renderer reused in a development shell is refused, and a
		// "dev" renderer is refused by a versioned shell.
		assert.throws(() => verifyRendererDist(rendererDir(), {expectedVersion: 'dev', expectedSourceSha: SOURCE_SHA}), RendererVersionMismatchError);
		assert.throws(
			() => verifyRendererDist(rendererDir({version: 'dev'}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererVersionMismatchError,
		);
		assert.doesNotThrow(() => verifyRendererDist(rendererDir({version: 'dev'}), {expectedVersion: 'dev', expectedSourceSha: SOURCE_SHA}));
	});

	test('rejects a mixed tree: stale or swapped chunk beside fresh proof files', () => {
		// Entry matches, but an unlisted chunk from another build
		// is present under assets/.
		assert.throws(
			() =>
				verifyRendererDist(rendererDir({extraFiles: {'assets/stale-chunk.js': 'old chunk'}, omitFromModuleMap: ['assets/stale-chunk.js']}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			RendererNotDesktopError,
		);
		// Listed chunk whose content was swapped after the build.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						extraFiles: {'assets/chunk.js': 'swapped chunk'},
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
							assets: {
								'assets/main.js': sha256('console.log("desktop entry");'),
								'assets/chunk.js': sha256('original chunk'),
							},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// Unlisted stylesheet is the same mixed-tree hole.
		assert.throws(
			() => verifyRendererDist(rendererDir({extraFiles: {'assets/stale.css': 'body{}'}, omitFromModuleMap: ['assets/stale.css']}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererNotDesktopError,
		);
		// A listed chunk with a matching hash passes. A listed
		// file missing outside the prune allowlist fails; a
		// prune-allowlisted missing file passes only on a
		// pruned-tree proof.
		const prunedMap = {
			build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
			assets: {
				'assets/main.js': sha256('console.log("desktop entry");'),
				'assets/chunk.js': sha256('chunk'),
				'assets/fluxer_dict_en/pruned-away.js': sha256('deleted by prune'),
			},
		};
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({extraFiles: {'assets/chunk.js': 'chunk'}, moduleMap: prunedMap}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		const prunedProof = verifyRendererDist(
			rendererDir({extraFiles: {'assets/chunk.js': 'chunk'}, moduleMap: prunedMap}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA, allowPrunedModuleAssets: true},
		);
		assert.equal(prunedProof.prunedMissingCount, 1);
		assert.equal(prunedProof.listedAssetCount, prunedProof.verifiedAssetCount + 1);
	});

	test('rejects proof files from different builds', () => {
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						moduleMap: {
							build: {version: '9.9.9', channel: 'stable', desktopRenderer: true},
							assets: {'assets/main.js': sha256('console.log("desktop entry");')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
	});

	test('rejects a swapped or missing entry script', () => {
		// Entry content does not match the module-map hash.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
							assets: {'assets/main.js': sha256('some other script')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// Index references an entry that is not in the tree.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml:
							'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4"></head>' +
							'<body><script type="module" src="/assets/missing.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererOutputIncompleteError,
		);
		// External entry script is not a local desktop bundle.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml:
							'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4"></head>' +
							'<body><script type="module" src="https://example.invalid/assets/main.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
	});

	test('rejects an incomplete or wrong-typed renderer', () => {
		const missingAssets = rendererDir();
		fs.rmSync(path.join(missingAssets, 'assets'), {recursive: true});
		assert.throws(() => verifyRendererDist(missingAssets, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererOutputIncompleteError);

		const emptyIndex = rendererDir();
		fs.writeFileSync(path.join(emptyIndex, 'index.html'), '');
		assert.throws(() => verifyRendererDist(emptyIndex, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererOutputIncompleteError);

		const indexIsDirectory = rendererDir();
		fs.rmSync(path.join(indexIsDirectory, 'index.html'));
		fs.mkdirSync(path.join(indexIsDirectory, 'index.html'));
		assert.throws(
			() => verifyRendererDist(indexIsDirectory, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererOutputIncompleteError,
		);

		const assetsIsFile = rendererDir();
		fs.rmSync(path.join(assetsIsFile, 'assets'), {recursive: true});
		fs.writeFileSync(path.join(assetsIsFile, 'assets'), 'not a directory');
		assert.throws(() => verifyRendererDist(assetsIsFile, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererOutputIncompleteError);

		const missingModuleMap = rendererDir();
		fs.rmSync(path.join(missingModuleMap, 'module-map.json'));
		assert.throws(
			() => verifyRendererDist(missingModuleMap, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererOutputIncompleteError,
		);

		assert.throws(
			() => verifyRendererDist(path.join(os.tmpdir(), 'fluxer-renderer-does-not-exist'), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererOutputIncompleteError,
		);
	});

	test('rejects symlink entries whose target could change after verification', () => {
		const dir = rendererDir();
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-renderer-outside-'));
		fs.writeFileSync(path.join(outside, 'evil.js'), 'evil');
		fs.symlinkSync(path.join(outside, 'evil.js'), path.join(dir, 'assets', 'linked.js'));
		assert.throws(() => verifyRendererDist(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererOutputIncompleteError);
	});

	test('detects a renderer swapped after verification', () => {
		const dir = rendererDir();
		const proof = verifyRendererDist(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		assert.doesNotThrow(() => assertRendererProofUnchanged(proof));
		// A non-js/css addition keeps the tree a valid desktop
		// renderer, so only the digest comparison can catch it.
		fs.writeFileSync(path.join(dir, 'assets', 'extra.txt'), 'swapped in later');
		assert.throws(() => assertRendererProofUnchanged(proof), RendererChangedAfterVerificationError);
	});

	test('detects a whole renderer of another version swapped after verification', () => {
		const dir = rendererDir();
		const proof = verifyRendererDist(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({version: '9.9.9'}));
		fs.writeFileSync(
			path.join(dir, 'module-map.json'),
			JSON.stringify({
				build: {version: '9.9.9', channel: 'stable', desktopRenderer: true},
				assets: {'assets/main.js': sha256('console.log("desktop entry");')},
			}),
		);
		assert.throws(() => assertRendererProofUnchanged(proof), RendererVersionMismatchError);
	});

	test('rejects proof bypasses: case, comments, attribute forms, external refs, stale root chunk', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		// Service worker under a different case (Windows serves it).
		assert.throws(
			() => verifyRendererDist(rendererDir({extraFiles: {'SW.JS': 'evil'}}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererServiceWorkerPresentError,
		);
		// Case-only duplicate collides on Windows/macOS.
		assert.throws(
			() =>
				verifyRendererDist(rendererDir({extraFiles: {'assets/Main.js': 'console.log("desktop entry");'}}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			RendererNotDesktopError,
		);
		// Desktop meta only inside a comment is not proof.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml:
							'<!doctype html><html><head><!-- <meta name="fluxer-boot-state-format"> --></head>' +
							'<body><script src="/assets/main.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// Spaced/unquoted external script beside the valid entry.
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						indexHtml: indexWith('', '<script src="/assets/main.js"></script><script src = https://evil.example/x.js></script>'),
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// External stylesheet, missing preload, base redirect, meta refresh.
		for (const head of [
			'<link rel="stylesheet" href="https://evil.example/x.css">',
			'<link rel="preload" as="font" href="/assets/missing.woff2">',
			'<base href="https://evil.example/">',
			'<meta http-equiv="refresh" content="0;url=https://evil.example/">',
		]) {
			assert.throws(
				() => verifyRendererDist(rendererDir({indexHtml: indexWith(head)}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		}
		// Stale js outside assets/ is still a swapped chunk.
		assert.throws(
			() => verifyRendererDist(rendererDir({extraFiles: {'old.js': 'stale'}, omitFromModuleMap: ['old.js']}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererNotDesktopError,
		);
		// Listed non-js asset with a wrong sha256 (swapped wasm).
		assert.throws(
			() =>
				verifyRendererDist(
					rendererDir({
						extraFiles: {'assets/app.wasm': 'wasm-bytes'},
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
							assets: {
								'assets/main.js': sha256('console.log("desktop entry");'),
								'assets/app.wasm': sha256('other-wasm'),
							},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		// Whitespace anchor is a missing anchor, by name.
		assert.throws(() => verifyRendererDist(rendererDir(), {expectedVersion: ' 1.2.3'}), RendererVersionAnchorMissingError);
		// Counter evidence: listed assets verified, links counted.
		const proof = verifyRendererDist(
			rendererDir({
				indexHtml: indexWith('<link rel="preload" as="font" href="/assets/font.woff2">'),
				extraFiles: {'assets/font.woff2': 'font-bytes', 'assets/app.wasm': 'wasm-bytes'},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/app.wasm': sha256('wasm-bytes'),
						'assets/font.woff2': sha256('font-bytes'),
					},
				},
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		// Counter relation: verified == present - 1 (module-map
		// itself), listed == verified + prunedMissing.
		assert.equal(proof.verifiedAssetCount, proof.fileCount - 1);
		assert.equal(proof.listedAssetCount, proof.verifiedAssetCount + proof.prunedMissingCount);
		assert.equal(proof.sourceSha, SOURCE_SHA);
		assert.deepEqual(proof.linkedAssets, ['assets/font.woff2']);
	});

	test('refuses copy source/destination overlap', () => {
		const dir = rendererDir();
		assert.throws(() => assertRendererCopyPathsDisjoint(dir, dir), RendererSourceDestinationOverlapError);
		assert.throws(
			() => assertRendererCopyPathsDisjoint(dir, path.join(dir, 'nested')),
			RendererSourceDestinationOverlapError,
		);
		assert.doesNotThrow(() =>
			assertRendererCopyPathsDisjoint(dir, path.join(os.tmpdir(), 'fluxer-renderer-destination-elsewhere')),
		);
	});

	test('rejects browser-tokenizer bypasses and reference leaks', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// Entity-encoded web meta / meta refresh decode in the browser.
		rejects({indexHtml: indexWith('<meta name="fluxer&#45;build" content="1.2.3">')});
		rejects({indexHtml: indexWith('<meta http-equiv="ref&#114;esh" content="0;url=https://evil.example/">')});
		// Desktop meta only in inert/raw contexts is not proof.
		for (const head of [
			'<template><meta name="fluxer-boot-state-format"></template>',
			'<noscript><meta name="fluxer-boot-state-format"></noscript>',
			'<svg><meta name="fluxer-boot-state-format"></svg>',
			'<?php <meta name="fluxer-boot-state-format"> ?>',
			'<div title="<meta name=fluxer-boot-state-format>"></div>',
			'<!-- <meta name="fluxer-boot-state-format">',
		]) {
			assert.throws(
				() =>
					verifyRendererDist(
						rendererDir({
							indexHtml: `<!doctype html><html><head>${head}</head><body><script src="/assets/main.js"></script></body></html>`,
						}),
						{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
					),
				RendererNotDesktopError,
			);
		}
		// An abrupt comment close does not hide the web meta after it.
		rejects({
			indexHtml:
				'<!doctype html><html><head><!--> <meta name="fluxer-build" content="1.2.3"> <!-- -->' +
				'<meta name="fluxer-boot-state-format"></head><body><script src="/assets/main.js"></script></body></html>',
		});
		// Reference leaks beside the valid entry.
		for (const head of [
			'<img src="https://evil.example/x.png">',
			'<a href="https://evil.example/">x</a>',
			'<form action="https://evil.example/"></form>',
			'<style>@import "https://evil.example/x.css";</style>',
			'<script type="importmap">{"imports":{"x":"https://evil.example/x.js"}}</script>',
			'<script>fetch("https://evil.example/")</script>',
			'<script data-cfasync="false" nonce="{{CSP_NONCE_PLACEHOLDER}}">navigator.serviceWorker.register("/sw.js")</script>',
			'<body onload="evil()">',
			'<iframe srcdoc="<script>evil()</script>"></iframe>',
			'<script type="application/json" id="fluxer-boot-app-preloads">[{"href":"/assets/missing.js","as":"script"}]</script>',
		]) {
			rejects({indexHtml: indexWith(head)});
		}
		// A non-executable or nomodule script is not an entry.
		rejects({indexHtml: indexWith('', '<script type="text/plain" src="/assets/main.js"></script>')});
		rejects({indexHtml: indexWith('', '<script nomodule src="/assets/main.js"></script>')});
		// Extra web document, Windows-stripped service worker name,
		// reserved device name.
		rejects({extraFiles: {'auth-index.html': '<html>web auth</html>'}, omitFromModuleMap: ['auth-index.html']});
		rejects({extraFiles: {'sw.js.': 'evil'}});
		rejects({extraFiles: {'assets/CON.js': 'evil'}});
		// Garbage asset hash and module files outside hashed assets.
		rejects({
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {'assets/main.js': sha256('console.log("desktop entry");'), 'assets/gone.js': 'not-a-hash'},
			},
		});
		rejects({
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {'assets/main.js': sha256('console.log("desktop entry");')},
				modules: {main: {files: ['assets/not-hashed.js']}},
			},
		});
		// Legit shell shapes still pass: nonce inline script,
		// placeholder preconnect/icon, noscript text, signed-in
		// preload of a present chunk.
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith(
						'<link rel="preconnect" href="{{STATIC_CDN_ENDPOINT}}">' +
							'<link rel="icon" href="{{STATIC_CDN_ENDPOINT}}/web/favicon-32x32.png">' +
							'<script data-cfasync="false" nonce="{{CSP_NONCE_PLACEHOLDER}}">window.__boot=1</script>' +
							'<script type="application/json" id="fluxer-boot-app-preloads">[{"href":"/assets/main.js","as":"script"}]</script>',
						'<script type="module" src="/assets/main.js"></script><noscript>JavaScript is required.</noscript>',
					),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// Hardlink: the other link could change the proven bytes.
		const hardlinked = rendererDir();
		fs.linkSync(path.join(hardlinked, 'assets', 'main.js'), path.join(hardlinked, 'assets', 'linked-copy.txt'));
		assert.throws(() => verifyRendererDist(hardlinked, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), RendererOutputIncompleteError);
		// Digest without source maps is stable across map
		// stripping of the same tree (module-map unchanged).
		const mapDir = rendererDir({extraFiles: {'assets/main.js.map': '{}'}});
		const withMap = verifyRendererDist(mapDir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		fs.rmSync(path.join(mapDir, 'assets', 'main.js.map'));
		const withoutMap = verifyRendererDist(mapDir, {
			expectedVersion: '1.2.3',
			expectedSourceSha: SOURCE_SHA,
			allowPrunedModuleAssets: true,
		});
		assert.notEqual(withMap.digest, withoutMap.digest);
		assert.equal(withMap.digestWithoutSourceMaps, withoutMap.digest);
		// Anchor must be a plain version token.
		assert.throws(
			() => verifyRendererDist(rendererDir(), {expectedVersion: '../1.2.3'}),
			RendererVersionAnchorMissingError,
		);
	});

	test('rejects foreign-content, CSS-escape, integrity and boot-format leaks', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// SVG/MathML/noscript contents load and execute even
		// though they cannot carry desktop proof.
		for (const head of [
			'<svg><script href="https://evil.example/x.js"></script></svg>',
			'<svg><animate onbegin="alert(1)"></animate></svg>',
			'<svg onload="alert(1)"></svg>',
			'<math><annotation-xml encoding="text/html"><script src="https://evil.example/x.js"></script></annotation-xml></math>',
			'<noscript><img src="https://evil.example/x.png"></noscript>',
			'<math href="https://evil.example/">x</math>',
		]) {
			rejects({indexHtml: indexWith(head)});
		}
		// A self-closing <svg/> really closes: the external
		// script after it is ordinary markup, not inert content.
		rejects({
			indexHtml: indexWith(
				'',
				'<script type="module" src="/assets/main.js"></script><svg/><script src="https://evil.example/x.js"></script>',
			),
		});
		// CSS escapes and string forms are references too.
		for (const head of [
			"<style>@import'https://evil.example/x.css';</style>",
			'<style>@\\69mport "https://evil.example/x.css";</style>',
			'<style>body{background:u\\72l(https://evil.example/x.png)}</style>',
			'<style>body{background:image-set("https://evil.example/x.png" 1x)}</style>',
		]) {
			rejects({indexHtml: indexWith(head)});
		}
		// Meta CSP / non-UTF-8 charset can stop the proven entry.
		rejects({indexHtml: indexWith('<meta http-equiv="Content-Security-Policy" content="script-src \'none\'">')});
		rejects({indexHtml: indexWith('<meta charset="windows-1252">')});
		// Stale integrity metadata makes the browser refuse the
		// proven entry; matching integrity passes.
		rejects({
			indexHtml: indexWith(
				'',
				'<script type="module" src="/assets/main.js" integrity="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="></script>',
			),
		});
		const entryIntegrity = createHash('sha256').update('console.log("desktop entry");').digest('base64');
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith(
						'',
						`<script type="module" src="/assets/main.js" integrity="sha256-${entryIntegrity}"></script>`,
					),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// A module type with parameters is a data block, not an entry.
		rejects({indexHtml: indexWith('', '<script type="module;charset=utf-8" src="/assets/main.js"></script>')});
		// Boot-state meta without the format version the shell
		// reads is not desktop proof.
		for (const meta of [
			'<meta name="fluxer-boot-state-format">',
			'<meta name="fluxer-boot-state-format" content="v1">',
			'<meta name="fluxer-boot-state-format" content="7.4"><meta name="fluxer-boot-state-format" content="7.2">',
		]) {
			rejects({
				indexHtml: `<!doctype html><html><head>${meta}</head><body><script src="/assets/main.js"></script></body></html>`,
			});
		}
		// Legit shapes still pass: template content is inert,
		// an SVG fragment reference loads nothing, noscript text.
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith(
						'<template><script src="https://evil.example/x.js"></script></template>' +
							'<svg><use href="#icon"></use></svg>',
						'<script type="module" src="/assets/main.js"></script><noscript>JavaScript is required.</noscript>',
					),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
	});

	test('rejects shell-form, placeholder, SMIL, data-svg, strongest-integrity and CSS-file leaks', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// The shell reads the boot format by raw regex: forms the
		// tokenizer accepts but that scan misses are not proof.
		rejects({
			indexHtml:
				"<!doctype html><html><head><meta name='fluxer-boot-state-format' content='7.4'></head>" +
				'<body><script src="/assets/main.js"></script></body></html>',
		});
		rejects({
			indexHtml:
				'<!doctype html><html><head><!-- <meta name="fluxer-boot-state-format" content="9.9"> -->' +
				'<meta name="fluxer-boot-state-format" content="7.4"></head>' +
				'<body><script src="/assets/main.js"></script></body></html>',
		});
		// Placeholder substitution must not manufacture an
		// external load, and shell-rewritten forms are exact.
		rejects({indexHtml: indexWith('<link rel="icon" href="{{STATIC_CDN_ENDPOINT}}//evil.example/x.png">')});
		rejects({indexHtml: indexWith('<link href="{{MEDIA_ENDPOINT}}" rel="preconnect">')});
		rejects({
			indexHtml: indexWith(
				'<script id="fluxer-boot-app-preloads" type="application/json">[{"href":"/assets/main.js","as":"script"}]</script>',
			),
		});
		// Generic src, SMIL retargeting, inline beside href,
		// and SVG data as a document.
		rejects({indexHtml: indexWith('<image src="https://evil.example/x.png">')});
		rejects({
			indexHtml: indexWith(
				'<svg><use href="#x"><animate attributeName="href" values="#x;https://evil.example/x.svg"></animate></use></svg>',
			),
		});
		rejects({indexHtml: indexWith('<script href="/assets/main.js">evil()</script>')});
		rejects({
			indexHtml: indexWith('<object data="data:image/svg+xml,%3Csvg%20onload=alert(1)%3E"></object>'),
		});
		// Strongest integrity algorithm wins in the browser.
		const entryIntegrity = createHash('sha256').update('console.log("desktop entry");').digest('base64');
		rejects({
			indexHtml: indexWith(
				'',
				`<script type="module" src="/assets/main.js" integrity="sha256-${entryIntegrity} sha512-${'A'.repeat(88)}"></script>`,
			),
		});
		// A proven stylesheet's own closure stays local,
		// including the second image-set candidate.
		const cssDir = (css) =>
			rendererDir({
				indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
				extraFiles: {'assets/main.css': css, 'assets/font.woff2': 'font-bytes', 'assets/a.png': 'png-bytes'},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/main.css': sha256(css),
						'assets/font.woff2': sha256('font-bytes'),
						'assets/a.png': sha256('png-bytes'),
					},
				},
			});
		assert.throws(
			() => verifyRendererDist(cssDir('@import "https://evil.example/x.css";'), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			RendererNotDesktopError,
		);
		assert.throws(
			() =>
				verifyRendererDist(
					cssDir('body{background:image-set("/assets/font.woff2" 1x, "https://evil.example/x.png" 2x)}'),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			RendererNotDesktopError,
		);
		const cssProof = verifyRendererDist(
			cssDir('@font-face{src:url(./font.woff2)} body{background:url(data:image/svg+xml,%3Csvg%3E)}'),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		assert.equal(cssProof.cssReferenceCount, 1);
		// Prune is deletion-only against the pre-prune proof,
		// and only inside the prune allowlist.
		const pruneMap = {
			build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
			assets: {
				'assets/main.js': sha256('console.log("desktop entry");'),
				'assets/fluxer_dict_en/chunk.js': sha256('chunk'),
				'assets/main.js.map': sha256('{}'),
			},
		};
		const before = verifyRendererDist(
			rendererDir({
				extraFiles: {'assets/fluxer_dict_en/chunk.js': 'chunk', 'assets/main.js.map': '{}'},
				moduleMap: pruneMap,
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		const after = verifyRendererDist(rendererDir({moduleMap: pruneMap}), {
			expectedVersion: '1.2.3',
			expectedSourceSha: SOURCE_SHA,
			allowPrunedModuleAssets: true,
		});
		assert.deepEqual(assertRendererProofPrunedOnly(before, after), {
			removedFileCount: 2,
			remainingFileCount: after.fileCount,
		});
		const rewritten = verifyRendererDist(
			rendererDir({
				entryContent: 'console.log("rewritten");',
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {'assets/main.js': sha256('console.log("rewritten");')},
				},
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		assert.throws(
			() => assertRendererProofPrunedOnly(before, rewritten),
			RendererChangedAfterVerificationError,
		);
	});

	test('rejects tokenizer-state, foreign-template, CSS-string and placeholder bypasses', () => {
		const meta = '<meta name="fluxer-boot-state-format" content="7.4">';
		const entry = '<script type="module" src="/assets/main.js"></script>';
		const indexWith = (head, body = entry) =>
			`<!doctype html><html><head>${meta}${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// Script-data double escape: the meta/entry inside are
		// script text to the browser, not elements.
		rejects({
			indexHtml: `<script nonce="{{CSP_NONCE_PLACEHOLDER}}"><!--<script></script>${meta}${entry}--></script>`,
		});
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml:
						'<script nonce="{{CSP_NONCE_PLACEHOLDER}}"><!--<script></script>-->window.__boot=1</script>' +
						indexWith(''),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// NBSP/VT are not HTML whitespace: the "script" is an
		// unknown element that never loads the entry.
		rejects({indexHtml: indexWith('', '<script\u00a0type="module"\u00a0src="/assets/main.js"></script>')});
		rejects({indexHtml: indexWith('', '<script\u000btype="module"\u000bsrc="/assets/main.js"></script>')});
		// U+0130 lowercases to two code units; ASCII-only
		// lowercasing keeps later tag names aligned.
		assert.doesNotThrow(() =>
			verifyRendererDist(rendererDir({indexHtml: indexWith('<p>İ</p>')}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
		);
		rejects({indexHtml: indexWith('<p>İ</p><script src="https://evil.example/x.js"></script>')});
		// A template in foreign content is live; at an HTML
		// integration point it is inert again.
		rejects({
			indexHtml: indexWith('<svg><template><script href="https://evil.example/x.js"></script></template></svg>'),
		});
		rejects({indexHtml: indexWith('<math><template><img src="https://evil.example/x.png"></template></math>')});
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith(
						'<svg><foreignObject><template><script src="https://evil.example/x.js"></script></template></foreignObject></svg>' +
							'<math><mtext><template><img src="https://evil.example/x.png"></template></mtext></math>' +
							'<svg><![CDATA[<script href="https://evil.example/x.js"></script>]]></svg>',
					),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// SVG title does not hide markup; breakout tags end the
		// foreign element the way the parser does.
		rejects({
			indexHtml: indexWith('<svg><title><script href="https://evil.example/x.js"></script></title></svg>'),
		});
		assert.doesNotThrow(() =>
			verifyRendererDist(rendererDir({indexHtml: `<!doctype html><html><head>${meta}</head><body><svg><p>${entry}`}), {
				expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
			}),
		);
		rejects({indexHtml: indexWith('<svg><p><meta name="fluxer-build" content="1.2.3">')});
		// Markup inside a quoted end-tag/doctype value is not
		// elements and cannot manufacture the boot-state meta.
		rejects({indexHtml: `</div x=">${meta}">${entry}`});
		rejects({indexHtml: `<!doctype html ">${meta}">${entry}`});
		// CSS strings/comments tokenize: a comment opener in a
		// string does not hide the url() after it, and a url()
		// in a string loads nothing.
		const hidingCss = 'a{content:"/*"} b{background:url(https://evil.example/x.png)} c{content:"*/"}';
		rejects({
			indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
			extraFiles: {'assets/main.css': hidingCss},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/main.css': sha256(hidingCss),
				},
			},
		});
		const inertCss = 'a{content:"url(https://evil.example/x.png)"}';
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
					extraFiles: {'assets/main.css': inertCss},
					moduleMap: {
						build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
						assets: {
							'assets/main.js': sha256('console.log("desktop entry");'),
							'assets/main.css': sha256(inertCss),
						},
					},
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// Presentation attributes and SMIL retargeting load
		// through url() like a style attribute.
		rejects({indexHtml: indexWith('<svg><rect fill="url(https://evil.example/x.svg#y)"/></svg>')});
		rejects({
			indexHtml: indexWith(
				'<svg><rect><animate attributeName="fill" values="red;url(https://evil.example/x.svg)"/></rect></svg>',
			),
		});
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({indexHtml: indexWith('<svg><rect fill="url(#gradient)"/></svg>')}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// Shell placeholders only in the forms the shell
		// substitutes; entity-encoded placeholders never reach
		// the shell's raw replacement.
		rejects({
			indexHtml: indexWith('', '<script type="module" src="/assets/{{CSP_NONCE_PLACEHOLDER}}.js"></script>'),
			extraFiles: {'assets/{{CSP_NONCE_PLACEHOLDER}}.js': 'x'},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/{{CSP_NONCE_PLACEHOLDER}}.js': sha256('x'),
				},
			},
		});
		rejects({
			indexHtml: indexWith('<script nonce="&#123;&#123;CSP_NONCE_PLACEHOLDER}}">window.__boot=1</script>'),
		});
	});
	test('rejects plaintext, noscript raw-text, spaced annotation-xml and CSS indirection bypasses', () => {
		const meta = '<meta name="fluxer-boot-state-format" content="7.4">';
		const entry = '<script type="module" src="/assets/main.js"></script>';
		const indexWith = (head, body = entry) =>
			`<!doctype html><html><head>${meta}${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// Plaintext switches the tokenizer wherever HTML parsing
		// reaches it: the entry after it is text, not an element.
		rejects({indexHtml: indexWith('', `<template><plaintext></template>${entry}`)});
		rejects({indexHtml: indexWith('', `<svg><foreignObject><plaintext></foreignObject></svg>${entry}`)});
		// HTML noscript is raw text with scripting enabled: a raw
		// </noscript> inside a quoted attribute or nested style
		// ends it and the external script after it executes.
		// Only text-only noscript is proven inert.
		rejects({
			indexHtml: indexWith(
				`<noscript><a title="</noscript><script src='https://evil.example/x.js'></script>"></noscript>`,
			),
		});
		rejects({
			indexHtml: indexWith(
				'<noscript><style></noscript><script src="https://evil.example/x.js"></script></style></noscript>',
			),
		});
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({indexHtml: indexWith('', `${entry}<noscript>JavaScript is required.</noscript>`)}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// annotation-xml encoding is an exact match: spaces make
		// it foreign content, where template children are live.
		rejects({
			indexHtml: indexWith(
				'<math><annotation-xml encoding=" text/html "><template><script src="https://evil.example/x.js"></script></template></annotation-xml></math>',
			),
		});
		// SMIL animateColor and object param load references.
		rejects({
			indexHtml: indexWith(
				'<svg><rect><animateColor attributeName="fill" values="red;url(https://evil.example/x.svg)"/></rect></svg>',
			),
		});
		rejects({
			indexHtml: indexWith(
				'',
				`<object data="/assets/main.js"><param name="movie" value="https://evil.example/x.swf"></object>${entry}`,
			),
		});
		// Capital-X numeric entities decode in the browser.
		rejects({indexHtml: indexWith('<link rel="stylesheet" href="https&#X3A;//evil.example/x.css">')});
		// CSS var()/attr() indirection cannot prove the loaded
		// candidate local: the string may be defined elsewhere.
		const cssDir = (css) => ({
			indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
			extraFiles: {'assets/main.css': css},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/main.css': sha256(css),
				},
			},
		});
		rejects(cssDir(':root{--x:"https://evil.example/x.png"} body{background:image-set(var(--x) 1x)}'));
		rejects(cssDir('body{background:image-set(var(--x, "https://evil.example/x.png") 1x)}'));
		rejects(cssDir('body{background:attr(data-bg url)}'));
	});

	test('SVG script/style children, entity CSS, image-set type() and @namespace are read as the browser reads them', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// An SVG <style>/<script> is a foreign element, not raw
		// text: markup inside it is parsed (an <img> breaks out
		// of the svg and loads, handlers run), and its text is
		// entity-decoded before it applies/executes.
		rejects({indexHtml: indexWith('<svg><style><img src="https://evil.example/x.png"></style></svg>')});
		rejects({
			indexHtml: indexWith('<svg><style><img src="/assets/main.js" onerror="evil()"></style></svg>'),
		});
		rejects({
			indexHtml: indexWith(
				'<svg><script nonce="{{CSP_NONCE_PLACEHOLDER}}"><img src="https://evil.example/x.png"></script></svg>',
			),
		});
		rejects({indexHtml: indexWith('<svg><style>@import &quot;https://evil.example/x.css&quot;;</style></svg>')});
	// A template inside an SVG script/style is still foreign
	// content (live), not the inert HTML template a fresh scan
	// of the children would assume; only a foreignObject inside
	// it re-enters HTML integration content.
	rejects({
		indexHtml: indexWith(
			'<svg><script nonce="{{CSP_NONCE_PLACEHOLDER}}"><template><img src="https://evil.example/x.png"></template></script></svg>',
		),
	});
	rejects({indexHtml: indexWith('<svg><style><template><img src="https://evil.example/x.png"></template></style></svg>')});
	assert.doesNotThrow(() =>
		verifyRendererDist(
			rendererDir({
				indexHtml: indexWith(
					'<svg><script nonce="{{CSP_NONCE_PLACEHOLDER}}"><foreignObject><template><img src="https://evil.example/x.png"></template></foreignObject></script></svg>',
				),
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		),
	);
	// SMIL retargets srcset/imagesrcset/ping/srcdoc exactly
	// like href, and applet object/pluginspage load too.
	rejects({
		indexHtml: indexWith(
			'<svg><image href="/assets/main.js"><animate attributeName="srcset" values="https://evil.example/x.png 1x"/></image></svg>',
		),
	});
	rejects({
		indexHtml: indexWith(
			'<svg><image><set attributeName="imagesrcset" to="https://evil.example/x.png"/></image></svg>',
		),
	});
	rejects({
		indexHtml: indexWith('<svg><a href="/assets/main.js"><animate attributeName="ping" values="https://evil.example/p"/></a></svg>'),
	});
	rejects({
		indexHtml: indexWith('<svg><animate attributeName="srcdoc" values="&lt;script&gt;evil()&lt;/script&gt;"/></svg>'),
	});
	rejects({indexHtml: indexWith('<applet object="https://evil.example/x.ser"></applet>')});
	assert.doesNotThrow(() =>
		verifyRendererDist(
			rendererDir({
				indexHtml: indexWith(
					'<svg><image><animate attributeName="srcset" values="/assets/main.js 1x"/></image></svg>',
				),
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		),
	);
		// A self-closing foreign <style/> really closes: the
		// markup after it is live, not style text.
		rejects({indexHtml: indexWith('<svg><style/><img src="https://evil.example/x.png"></svg>')});
		const cssDir = (css) => ({
			indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
			extraFiles: {'assets/main.css': css, 'assets/a.png': 'x'},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/main.css': sha256(css),
					'assets/a.png': sha256('x'),
				},
			},
		});
		// attr() typed as <image> loads the attribute value just
		// like type(<url>): unproven, refused by name.
		rejects(cssDir('body{background:attr(data-bg type(<image>))}'));
		// Legit shapes still pass: a type("image/png") string
		// inside image-set()/cross-fade() is a MIME type, not a
		// file named image/png, and an @namespace URI is an
		// identifier the browser never fetches (the url() after
		// the statement is still checked).
		for (const css of [
			'body{background:image-set(url(/assets/a.png) type("image/png") 1x)}',
			'body{background:cross-fade(url(/assets/a.png) type("image/png"), red)}',
			'@namespace svg url(http://www.w3.org/2000/svg); body{background:url(/assets/a.png)}',
			'@namespace "http://www.w3.org/1999/xhtml"; body{color:red}',
		]) {
			assert.doesNotThrow(() => verifyRendererDist(rendererDir(cssDir(css)), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}));
		}
		rejects(cssDir('@namespace svg url(http://www.w3.org/2000/svg); body{background:url(https://evil.example/x.png)}'));
	});

	test('rejects document-context SVG/XML, param and SMIL-handler leaks', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// input formaction navigates to the data: SVG document;
		// only input src is an inert image context.
		rejects({
			indexHtml: indexWith(
				'<form><input type="submit" formaction="data:image/svg+xml,%3Csvg%20onload=alert(1)%3E"></form>',
			),
		});
		assert.doesNotThrow(() =>
			verifyRendererDist(
				rendererDir({
					indexHtml: indexWith('<input type="image" src="data:image/svg+xml,%3Csvg%3E">'),
				}),
				{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
			),
		);
		// Form/button navigation and SMIL retargeting load an
		// unlisted SVG/XML as a script-bearing document, exactly
		// like object/iframe/a do.
		rejects({
			indexHtml: indexWith('<form action="/assets/evil.svg"><input type="submit"></form>'),
			extraFiles: {'assets/evil.svg': '<svg onload="alert(1)"/>'},
			omitFromModuleMap: ['assets/evil.svg'],
		});
		rejects({
			indexHtml: indexWith('<form><button formaction="/assets/evil.xml">x</button></form>'),
			extraFiles: {
				'assets/evil.xml':
					'<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
			},
			omitFromModuleMap: ['assets/evil.xml'],
		});
		rejects({
			indexHtml: indexWith(
				'<svg><a href="/assets/main.js"><animate attributeName="href" values="/assets/evil.svg"/></a></svg>',
			),
			extraFiles: {'assets/evil.svg': '<svg onload="alert(1)"/>'},
			omitFromModuleMap: ['assets/evil.svg'],
		});
		// Plugin params carry the load under codebase/filename
		// names beside movie/data, and SMIL can retarget an
		// event handler the static markup never shows.
		rejects({
			indexHtml: indexWith('<object><param name="codebase" value="https://evil.example/"></object>'),
		});
		rejects({
			indexHtml: indexWith(
				'<object><param name="filename" value="https://evil.example/x.swf"></object>',
			),
		});
		rejects({
			indexHtml: indexWith(
				'<svg><rect><animate attributeName="onload" values="alert(1)"/></rect></svg>',
			),
		});
		// A listed extra HTML document's own references stay
		// inside the proven tree, resolved against its directory.
		const extraHtml = '<html><script src="https://evil.example/x.js"></script></html>';
		rejects({
			extraFiles: {'assets/page.html': extraHtml},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/page.html': sha256(extraHtml),
				},
			},
		});
	});

	test('scans SVG/XML/XSLT document references like extra HTML', () => {
		const indexWith = (body) =>
			'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4"></head>' +
			`<body>${body}<script type="module" src="/assets/main.js"></script></body></html>`;
		const listedSvg = (svg, extraFiles = {}, extraListed = {}) => ({
			indexHtml: indexWith('<object data="/assets/doc.svg"></object>'),
			extraFiles: {'assets/doc.svg': svg, ...extraFiles},
			moduleMap: {
				build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
				assets: {
					'assets/main.js': sha256('console.log("desktop entry");'),
					'assets/doc.svg': sha256(svg),
					...extraListed,
				},
			},
		});
		const rejects = (overrides) =>
			assert.throws(
				() => verifyRendererDist(rendererDir(overrides), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
			);
		// A listed SVG document's own loads stay inside the tree:
		// image/script href, style @import, the xml-stylesheet PI
		// and a missing local target all load outside the proven
		// bytes in an object document context.
		for (const svg of [
			'<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
			'<svg xmlns="http://www.w3.org/2000/svg"><script href="https://evil.example/x.js"/></svg>',
			'<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://evil.example/x.css";</style></svg>',
			'<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>' +
				'<svg xmlns="http://www.w3.org/2000/svg"/>',
			'<svg xmlns="http://www.w3.org/2000/svg"><image href="missing.png"/></svg>',
		]) {
			rejects(listedSvg(svg));
		}
		// The PI target is XSLT code: local but unlisted is
		// unproven, and a listed stylesheet's document() load
		// must stay local too.
		const xsl =
			'<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform">' +
			'<xsl:template match="/"><xsl:value-of select="document(\'https://evil.example/x.xml\')"/>' +
			'</xsl:template></xsl:stylesheet>';
		const piSvg =
			'<?xml-stylesheet type="text/xsl" href="style.xsl"?>' +
			'<svg xmlns="http://www.w3.org/2000/svg"/>';
		rejects(listedSvg(piSvg, {'assets/style.xsl': xsl}));
		rejects(listedSvg(piSvg, {'assets/style.xsl': xsl}, {'assets/style.xsl': sha256(xsl)}));
		// Local references resolve against the document's own
		// directory and are counted as linked assets; fragment
		// and data: image references load nothing outside.
		const proof = verifyRendererDist(
			rendererDir(
				listedSvg(
					'<svg xmlns="http://www.w3.org/2000/svg"><use href="#p"/>' +
						'<image href="pic.png"/><image href="data:image/svg+xml,%3Csvg/%3E"/></svg>',
					{'assets/pic.png': 'png-bytes'},
					{'assets/pic.png': sha256('png-bytes')},
				),
			),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		assert.deepEqual(proof.linkedAssets, ['assets/doc.svg', 'assets/pic.png']);
	});

	test('browserconfig local tile reference resolves to the listed web asset', () => {
		// The real desktop dist shape after generation: the
		// tile logo is a plain local /web/... reference and
		// web/mstile-150x150.png is listed with its hash. The
		// shell placeholder form and an external form stay
		// unproven references and are rejected.
		const browserconfig = (src) =>
			'<?xml version="1.0" encoding="utf-8"?>\n<browserconfig>\n  <msapplication>\n    <tile>\n' +
			`      <square150x150logo src="${src}"/>\n      <TileColor>#4641D9</TileColor>\n` +
			'    </tile>\n  </msapplication>\n</browserconfig>';
		const options = {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA};
		const proof = verifyRendererDist(
			rendererDir({
				extraFiles: {
					'browserconfig.xml': browserconfig('/web/mstile-150x150.png'),
					'web/mstile-150x150.png': 'png-bytes',
				},
			}),
			options,
		);
		assert.ok(proof.linkedAssets.includes('web/mstile-150x150.png'));
		for (const src of [
			'{{STATIC_CDN_ENDPOINT}}/web/mstile-150x150.png',
			'https://evil.example/web/mstile-150x150.png',
			'/web/missing.png',
		]) {
			assert.throws(
				() =>
					verifyRendererDist(
						rendererDir({
							extraFiles: {
								'browserconfig.xml': browserconfig(src),
								'web/mstile-150x150.png': 'png-bytes',
							},
						}),
						options,
					),
				(error) =>
					error instanceof RendererNotDesktopError || error instanceof RendererOutputIncompleteError,
				src,
			);
		}
	});

	test('module-map set proof: all files listed, sourceSha exact, meta exact and single', () => {
		const indexWith = (head) =>
			`<!doctype html><html><head>${head}</head><body><script type="module" src="/assets/main.js"></script></body></html>`;
		const meta = '<meta name="fluxer-boot-state-format" content="7.4">';
		const verify = (overrides, options = {}) =>
			verifyRendererDist(rendererDir(overrides), {
				expectedVersion: '1.2.3',
				expectedSourceSha: SOURCE_SHA,
				...options,
			});
		// Normal generation shape inverts: wasm/font/image/JSON
		// beside index/version are all listed and pass in one
		// verification, counters in relation.
		const proof = verify({
			extraFiles: {
				'assets/app.wasm': 'wasm-bytes',
				'assets/font.woff2': 'font-bytes',
				'assets/pic.png': 'png-bytes',
				'assets/data.json': '{"ok":true}',
			},
		});
		assert.equal(proof.verifiedAssetCount, proof.fileCount - 1);
		assert.equal(proof.listedAssetCount, proof.verifiedAssetCount + proof.prunedMissingCount);
		assert.equal(proof.sourceSha, SOURCE_SHA);
		// Unlisted non-js/css files and a swapped index fail:
		// the set is the whole tree, not the js/css subset.
		for (const relative of ['assets/app.wasm', 'assets/font.woff2', 'assets/pic.png', 'assets/data.json']) {
			assert.throws(
				() => verify({extraFiles: {[relative]: 'bytes'}, omitFromModuleMap: [relative]}),
				RendererNotDesktopError,
				relative,
			);
		}
		assert.throws(
			() =>
				verify({
					moduleMap: {
						build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
						assets: {'index.html': sha256('<html>swapped</html>')},
					},
				}),
			RendererNotDesktopError,
		);
		// Listed-but-missing outside the prune allowlist fails
		// even on a pruned-tree proof.
		assert.throws(
			() =>
				verify(
					{
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
							assets: {'assets/font.woff2': sha256('font-bytes')},
						},
					},
					{allowPrunedModuleAssets: true},
				),
			RendererNotDesktopError,
		);
		// sourceSha: missing stamp, missing anchor and mismatch
		// are named failures (dev same-version distinction).
		assert.throws(
			() =>
				verify({
					version: 'dev',
					moduleMap: {
						build: {version: 'dev', channel: 'stable', desktopRenderer: true, sourceSha: null},
						assets: {},
					},
				}, {expectedVersion: 'dev'}),
			(error) => /RendererSourceShaMissingError/.test(error.message),
		);
		assert.throws(
			() => verifyRendererDist(rendererDir(), {expectedVersion: '1.2.3'}),
			(error) => /RendererSourceShaAnchorMissingError/.test(error.message),
		);
		assert.throws(
			() => verify({}, {expectedSourceSha: 'b'.repeat(40)}),
			(error) => /RendererSourceShaMismatchError/.test(error.message),
		);
		// Meta: exactly one, exact format. A duplicate agreeing
		// copy, a padded value and another format all fail.
		for (const head of [meta + meta, '<meta name="fluxer-boot-state-format" content=" 7.4 ">', '<meta name="fluxer-boot-state-format" content="7.1">']) {
			assert.throws(() => verify({indexHtml: indexWith(head)}), RendererNotDesktopError, head);
		}
		// Link/CSS reference targets must be listed, not merely
		// present.
		assert.throws(
			() =>
				verify({
					indexHtml: indexWith(meta + '<link rel="stylesheet" href="/assets/main.css">'),
					extraFiles: {'assets/main.css': 'body{background:url(./pic.png)}', 'assets/pic.png': 'png'},
					omitFromModuleMap: ['assets/pic.png'],
				}),
			RendererNotDesktopError,
		);
	});

	test('dynamic document(), xsl:include, duplicate PI href and extension smuggle fail', () => {
		const indexWith = (body) =>
			'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4"></head>' +
			`<body>${body}<script type="module" src="/assets/main.js"></script></body></html>`;
		const rejects = (overrides) =>
			assert.throws(
				() =>
					verifyRendererDist(rendererDir(overrides), {
						expectedVersion: '1.2.3',
						expectedSourceSha: SOURCE_SHA,
					}),
				RendererNotDesktopError,
			);
		const piSvg = (href) =>
			`<?xml-stylesheet type="text/xsl" href="${href}"?><svg xmlns="http://www.w3.org/2000/svg"/>`;
		const xslWith = (inner) =>
			'<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" version="1.0">' +
			inner +
			'</xsl:stylesheet>';
		// Computed document() argument loads outside the tree.
		rejects({
			indexHtml: indexWith('<object data="/assets/doc.svg"></object>'),
			extraFiles: {
				'assets/doc.svg': piSvg('style.xsl'),
				'assets/style.xsl': xslWith(
					'<xsl:template match="/"><xsl:value-of select="document(concat(\'https://\',\'evil.example/x.xml\'))"/></xsl:template>',
				),
			},
		});
		// xsl:include target is stylesheet code: unlisted fails,
		// and its document() is scanned whatever its extension.
		rejects({
			indexHtml: indexWith('<object data="/assets/doc.svg"></object>'),
			extraFiles: {
				'assets/doc.svg': piSvg('style.xsl'),
				'assets/style.xsl': xslWith('<xsl:include href="inc.xml"/><xsl:template match="/"/>'),
				'assets/inc.xml': xslWith(
					'<xsl:template match="/"><xsl:value-of select="document(\'https://evil.example/x.xml\')"/></xsl:template>',
				),
			},
			omitFromModuleMap: ['assets/inc.xml'],
		});
		// Duplicate xml-stylesheet href: the second is checked too.
		rejects({
			indexHtml: indexWith('<object data="/assets/doc.svg"></object>'),
			extraFiles: {
				'assets/doc.svg':
					'<?xml-stylesheet type="text/xsl" href="style.xsl" href="https://evil.example/x.xsl"?>' +
					'<svg xmlns="http://www.w3.org/2000/svg"/>',
				'assets/style.xsl': xslWith('<xsl:template match="/"/>'),
			},
		});
		// Markup behind a non-document name: listed bytes are
		// scanned, compressed SVG in a document context fails.
		rejects({
			indexHtml: indexWith('<object type="image/svg+xml" data="/assets/doc.txt"></object>'),
			extraFiles: {
				'assets/doc.txt':
					'<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
			},
		});
		rejects({
			indexHtml: indexWith('<object data="/assets/doc.svgz"></object>'),
			extraFiles: {'assets/doc.svgz': Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3])},
		});
	});

	test('three implementations agree on the same fixture (parity)', async () => {
		const {verifyDesktopRendererOutput} = await import(
			pathToFileURL(
				path.join(import.meta.dirname, '..', '..', 'fluxer_app', 'scripts', 'build-desktop.mjs'),
			).href
		);
		const {createRequire} = await import('node:module');
		const {verifyRendererDirectory} = createRequire(import.meta.url)('./package-verify.cjs');
		const options = {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA};
		const dir = rendererDir({
			extraFiles: {'assets/app.wasm': 'wasm-bytes', 'assets/pic.png': 'png-bytes'},
		});
		const proofs = [
			verifyRendererDist(dir, options),
			verifyDesktopRendererOutput(dir, options),
			verifyRendererDirectory(dir, {
				expectedRendererVersion: '1.2.3',
				expectedSourceSha: SOURCE_SHA,
				allowPrunedModuleAssets: false,
			}),
		];
		for (const proof of proofs) {
			assert.equal(proof.digest, proofs[0].digest);
			assert.equal(proof.verifiedAssetCount, proof.fileCount - 1);
			assert.equal(proof.listedAssetCount, proof.verifiedAssetCount + proof.prunedMissingCount);
			assert.equal(proof.sourceSha, SOURCE_SHA);
		}
		// The same tamper (unlisted wasm) fails in all three.
		const tampered = rendererDir({
			extraFiles: {'assets/app.wasm': 'wasm-bytes'},
			omitFromModuleMap: ['assets/app.wasm'],
		});
		assert.throws(() => verifyRendererDist(tampered, options));
		assert.throws(() => verifyDesktopRendererOutput(tampered, options));
		assert.throws(() =>
			verifyRendererDirectory(tampered, {
				expectedRendererVersion: '1.2.3',
				expectedSourceSha: SOURCE_SHA,
				allowPrunedModuleAssets: false,
			}),
		);
		// Untransformed lingui macro stub (windows-11-arm SWC
		// plugin miss, 2026.1216.69) fails in all three, even
		// with a fully consistent module-map; the same text in
		// a source map is legitimate sourcesContent quoting.
		const macroStub =
			'throw new Error("The macro you imported from \"@lingui/core/macro\" is being executed outside the context of compilation.");';
		const macroDir = rendererDir({extraFiles: {'assets/macro.js': macroStub}});
		assert.throws(() => verifyRendererDist(macroDir, options), /RendererUntransformedMacroError/);
		assert.throws(() => verifyDesktopRendererOutput(macroDir, options), /RendererUntransformedMacroError/);
		assert.throws(
			() =>
				verifyRendererDirectory(macroDir, {
					expectedRendererVersion: '1.2.3',
					expectedSourceSha: SOURCE_SHA,
					allowPrunedModuleAssets: false,
				}),
			/RendererUntransformedMacroError/,
		);
		const mapOnly = rendererDir({extraFiles: {'assets/main.js.map': macroStub}});
		assert.equal(verifyRendererDist(mapOnly, options).version, '1.2.3');
		// Meta format constant parity with its source constants.
		const contract = fs.readFileSync(
			path.join(
				import.meta.dirname,
				'..',
				'..',
				'fluxer_common',
				'js',
				'fluxer-desktop-ipc',
				'src',
				'BootStateContract.ts',
			),
			'utf8',
		);
		const epoch = fs.readFileSync(
			path.join(
				import.meta.dirname,
				'..',
				'..',
				'fluxer_app',
				'src',
				'features',
				'gateway',
				'snapshot',
				'SnapshotSchemaEpoch.ts',
			),
			'utf8',
		);
		const payloadVersion = /BOOT_STATE_PAYLOAD_VERSION = (\d+)/.exec(contract)?.[1];
		const schemaEpoch = /SNAPSHOT_SCHEMA_EPOCH = (\d+)/.exec(epoch)?.[1];
		assert.equal(`${payloadVersion}.${schemaEpoch}`, '7.4');
		// Generation hashes every emitted asset, not js/css only.
		const generation = fs.readFileSync(
			path.join(import.meta.dirname, '..', '..', 'fluxer_app', 'scripts', 'module-map', 'index.ts'),
			'utf8',
		);
		assert.match(generation, /for \(const asset of compilation\.getAssets\(\)\)/);
		assert.doesNotMatch(generation, /isAssetFile|isModuleCodeFile\(asset\.name\)/);
	});

	test('shared renderer-proof helpers are byte-identical across the three implementations', () => {
		const segment = (file) => {
			const text = fs.readFileSync(file);
			const start = text.indexOf('// --- Renderer proof hardening helpers');
			const end = text.indexOf('function rendererVersionAnchorProblem');
			assert.ok(start >= 0 && end > start, `${file} carries the shared helper segment`);
			return text.subarray(start, end);
		};
		const build = segment(path.join(import.meta.dirname, 'build.mjs'));
		const buildDesktop = segment(
			path.join(import.meta.dirname, '..', '..', 'fluxer_app', 'scripts', 'build-desktop.mjs'),
		);
		const packageVerify = segment(path.join(import.meta.dirname, 'package-verify.cjs'));
		assert.ok(build.equals(buildDesktop), 'build.mjs and build-desktop.mjs shared helpers drifted');
		assert.ok(build.equals(packageVerify), 'build.mjs and package-verify.cjs shared helpers drifted');
	});

});
