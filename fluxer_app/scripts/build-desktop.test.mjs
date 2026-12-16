// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
	DESKTOP_BUILD_STEPS,
	DesktopRendererOutputError,
	DesktopRendererVersionAnchorMissingError,
	expectedDesktopRendererSourceSha,
	expectedDesktopRendererVersion,
	pinnedDesktopBuildEnv,
	UnsupportedDesktopBuildChannelError,
	verifyDesktopRendererOutput,
} from './build-desktop.mjs';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('pinnedDesktopBuildEnv', () => {
	test('pins the desktop renderer flag when the caller set nothing', () => {
		const env = pinnedDesktopBuildEnv({});
		assert.equal(env.FLUXER_DESKTOP_RENDERER, 'true');
		assert.equal(env.NODE_ENV, 'production');
		assert.equal(env.BUILD_CHANNEL, 'stable');
	});

	test('overrides a caller value that would build the web bundle', () => {
		const env = pinnedDesktopBuildEnv({FLUXER_DESKTOP_RENDERER: 'false', NODE_ENV: 'development'});
		assert.equal(env.FLUXER_DESKTOP_RENDERER, 'true');
		assert.equal(env.NODE_ENV, 'production');
	});

	test('keeps unrelated caller variables such as BUILD_VERSION and FLUXER_CI_BIN', () => {
		const env = pinnedDesktopBuildEnv({BUILD_VERSION: '2026.1216.40', FLUXER_CI_BIN: '/opt/fluxer-ci'});
		assert.equal(env.BUILD_VERSION, '2026.1216.40');
		assert.equal(env.FLUXER_CI_BIN, '/opt/fluxer-ci');
	});

	test('refuses an explicitly non-stable channel instead of silently overriding it', () => {
		assert.throws(() => pinnedDesktopBuildEnv({BUILD_CHANNEL: 'canary'}), UnsupportedDesktopBuildChannelError);
		assert.equal(pinnedDesktopBuildEnv({BUILD_CHANNEL: ' Stable '}).BUILD_CHANNEL, 'stable');
	});
});

describe('expectedDesktopRendererSourceSha', () => {
	test('explicit SOURCE_SHA wins and is normalized', () => {
		assert.equal(expectedDesktopRendererSourceSha({SOURCE_SHA: 'A'.repeat(40)}), 'a'.repeat(40));
	});

	test('GITHUB_SHA is not an anchor (workflow_dispatch names the workflow branch, not the checkout)', () => {
		// 2026.1216.48: renderer stamped with main's GITHUB_SHA while
		// packaging expected the proven branch tip. The anchor must
		// fall back to this checkout's HEAD, never GITHUB_SHA.
		const anchor = expectedDesktopRendererSourceSha({GITHUB_SHA: 'b'.repeat(40)});
		assert.notEqual(anchor, 'b'.repeat(40));
		assert.match(anchor ?? '', /^[0-9a-f]{40}$/u);
		assert.equal(pinnedDesktopBuildEnv({GITHUB_SHA: 'b'.repeat(40)}).SOURCE_SHA, anchor);
	});
});

describe('expectedDesktopRendererVersion', () => {
	test('anchors to BUILD_VERSION, or "dev" the way rspack stamps it without one', () => {
		assert.equal(expectedDesktopRendererVersion({BUILD_VERSION: '2026.1216.40'}), '2026.1216.40');
		assert.equal(expectedDesktopRendererVersion({}), 'dev');
		assert.equal(expectedDesktopRendererVersion({BUILD_VERSION: ''}), 'dev');
	});
});

// The source-side proof must be the same positive proof packaging
// applies (fluxer_desktop/scripts/build.mjs verifyRendererDist), not
// mere existence: a stale dist from a previous build, or a web bundle
// with sw.js deleted, has index.html and assets too.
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

describe('verifyDesktopRendererOutput', () => {
	test('accepts a desktop renderer built for the expected version', () => {
		const proof = verifyDesktopRendererOutput(rendererDir(), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		assert.equal(proof.version, '1.2.3');
		assert.deepEqual(proof.entryScripts, ['assets/main.js']);
	});

	test('refuses to prove a renderer without the version anchor', () => {
		// Omission used to skip the version check, so an internally
		// consistent stale dist passed. It is a named failure now.
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir({version: '1.2.2'})),
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(() => verifyDesktopRendererOutput(rendererDir(), {}), DesktopRendererVersionAnchorMissingError);
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir(), {expectedVersion: ''}),
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects a stale renderer from another build version', () => {
		// Internally consistent, but not the version this build is for.
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir({version: '1.2.2'}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir({version: 'dev'}), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir(), {expectedVersion: 'dev', expectedSourceSha: SOURCE_SHA}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects a web bundle carrying the service worker at any depth', () => {
		assert.throws(
			() =>
				verifyDesktopRendererOutput(rendererDir({extraFiles: {'sw.js': 'self.addEventListener("fetch",()=>{})'}}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() =>
				verifyDesktopRendererOutput(rendererDir({extraFiles: {'assets/sw.js.map': '{}'}}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects a web bundle even with sw.js deleted (no desktop proof)', () => {
		assert.throws(
			() =>
				verifyDesktopRendererOutput(
					rendererDir({
						indexHtml:
							'<!doctype html><html><head><meta name="fluxer-build" content="1.2.3"></head>' +
							'<body><script type="module" src="/assets/main.js"></script></body></html>',
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() =>
				verifyDesktopRendererOutput(
					rendererDir({
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: false},
							assets: {'assets/main.js': sha256('console.log("desktop entry");')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects proof files from different builds and a swapped or stale chunk', () => {
		assert.throws(
			() =>
				verifyDesktopRendererOutput(
					rendererDir({
						moduleMap: {
							build: {version: '9.9.9', channel: 'stable', desktopRenderer: true},
							assets: {'assets/main.js': sha256('console.log("desktop entry");')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() =>
				verifyDesktopRendererOutput(
					rendererDir({
						moduleMap: {
							build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
							assets: {'assets/main.js': sha256('some other script')},
						},
					}),
					{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
				),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() =>
				verifyDesktopRendererOutput(rendererDir({extraFiles: {'assets/stale-chunk.js': 'old chunk'}, omitFromModuleMap: ['assets/stale-chunk.js']}), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects proof bypasses: case, comments, external refs, stale root chunk, whitespace anchor', () => {
		const cases = [
			rendererDir({extraFiles: {'SW.JS': 'evil'}}),
			rendererDir({extraFiles: {'assets/Main.js': 'console.log("desktop entry");'}}),
			rendererDir({extraFiles: {'old.js': 'stale'}, omitFromModuleMap: ['old.js']}),
			rendererDir({
				indexHtml:
					'<!doctype html><html><head><!-- <meta name="fluxer-boot-state-format"> --></head>' +
					'<body><script src="/assets/main.js"></script></body></html>',
			}),
			rendererDir({
				indexHtml:
					'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">' +
					'<link rel="stylesheet" href="https://evil.example/x.css"></head>' +
					'<body><script src="/assets/main.js"></script><script src = https://evil.example/x.js></script></body></html>',
			}),
		];
		for (const dir of cases) {
			assert.throws(
				() => verifyDesktopRendererOutput(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
				DesktopRendererOutputError,
			);
		}
		assert.throws(
			() => verifyDesktopRendererOutput(rendererDir(), {expectedVersion: ' 1.2.3'}),
			DesktopRendererVersionAnchorMissingError,
		);
		const proof = verifyDesktopRendererOutput(rendererDir(), {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA});
		assert.match(proof.digest, /^[0-9a-f]{64}$/u);
		assert.equal(proof.verifiedAssetCount, proof.fileCount - 1);
		assert.equal(proof.listedAssetCount, proof.verifiedAssetCount + proof.prunedMissingCount);
		assert.equal(proof.sourceSha, SOURCE_SHA);
		assert.ok(proof.fileCount >= 4);
	});

	test('rejects an incomplete output', () => {
		const missingModuleMap = rendererDir();
		fs.rmSync(path.join(missingModuleMap, 'module-map.json'));
		assert.throws(
			() => verifyDesktopRendererOutput(missingModuleMap, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		const emptyIndex = rendererDir();
		fs.writeFileSync(path.join(emptyIndex, 'index.html'), '');
		assert.throws(
			() => verifyDesktopRendererOutput(emptyIndex, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
		assert.throws(
			() =>
				verifyDesktopRendererOutput(path.join(os.tmpdir(), 'fluxer-app-renderer-does-not-exist'), {
					expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA,
				}),
			DesktopRendererOutputError,
			DesktopRendererVersionAnchorMissingError,
		);
	});

	test('rejects browser-tokenizer bypasses and reference leaks', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const cases = [
			rendererDir({indexHtml: indexWith('<meta name="fluxer&#45;build" content="1.2.3">')}),
			rendererDir({
				indexHtml:
					'<!doctype html><html><head><template><meta name="fluxer-boot-state-format"></template></head>' +
					'<body><script src="/assets/main.js"></script></body></html>',
			}),
			rendererDir({indexHtml: indexWith('<img src="https://evil.example/x.png">')}),
			rendererDir({indexHtml: indexWith('<script>evil()</script>')}),
			rendererDir({indexHtml: indexWith('', '<script type="text/plain" src="/assets/main.js"></script>')}),
			rendererDir({extraFiles: {'auth-index.html': '<html>web auth</html>'}, omitFromModuleMap: ['auth-index.html']}),
			rendererDir({extraFiles: {'sw.js.': 'evil'}}),
			// A listed SVG document's own image/PI loads stay
			// inside the proven tree at the source too.
			rendererDir({
				extraFiles: {
					'assets/doc.svg':
						'<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
				},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/doc.svg': sha256(
							'<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
						),
					},
				},
			}),
			rendererDir({
				extraFiles: {
					'assets/doc.svg':
						'<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>' +
						'<svg xmlns="http://www.w3.org/2000/svg"/>',
				},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/doc.svg': sha256(
							'<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>' +
								'<svg xmlns="http://www.w3.org/2000/svg"/>',
						),
					},
				},
			}),
			// Foreign-content and CSS-escape leaks, stale
			// integrity, non-executable module type, and a
			// boot-state meta without its format version.
			rendererDir({indexHtml: indexWith('<svg><script href="https://evil.example/x.js"></script></svg>')}),
			// SVG script/style children are markup, not raw
			// text, and their text is entity-decoded.
			rendererDir({indexHtml: indexWith('<svg><style><img src="https://evil.example/x.png"></style></svg>')}),
			rendererDir({indexHtml: indexWith('<svg><style>@import &quot;https://evil.example/x.css&quot;;</style></svg>')}),
			rendererDir({indexHtml: indexWith('<svg><style/><img src="https://evil.example/x.png"></svg>')}),
			rendererDir({indexHtml: indexWith('<noscript><img src="https://evil.example/x.png"></noscript>')}),
			rendererDir({indexHtml: indexWith('<style>@\\69mport "https://evil.example/x.css";</style>')}),
			rendererDir({
				indexHtml: indexWith(
					'',
					'<script type="module" src="/assets/main.js" integrity="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="></script>',
				),
			}),
			rendererDir({indexHtml: indexWith('', '<script type="module;charset=utf-8" src="/assets/main.js"></script>')}),
			rendererDir({
				indexHtml:
					'<!doctype html><html><head><meta name="fluxer-boot-state-format" content="v1"></head>' +
					'<body><script src="/assets/main.js"></script></body></html>',
			}),
		];
		for (const dir of cases) {
			assert.throws(() => verifyDesktopRendererOutput(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), DesktopRendererOutputError);
		}
		const proof = verifyDesktopRendererOutput(
			rendererDir({
				indexHtml: indexWith(
					'<link rel="preconnect" href="{{STATIC_CDN_ENDPOINT}}">' +
						'<script data-cfasync="false" nonce="{{CSP_NONCE_PLACEHOLDER}}">window.__boot=1</script>',
				),
				extraFiles: {'assets/main.js.map': '{}'},
			}),
			{expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA},
		);
		assert.match(proof.digestWithoutSourceMaps, /^[0-9a-f]{64}$/u);
		assert.notEqual(proof.digest, proof.digestWithoutSourceMaps);
	});

	test('rejects shell-form, placeholder and CSS-file leaks at the source', () => {
		const indexWith = (head, body = '<script type="module" src="/assets/main.js"></script>') =>
			`<!doctype html><html><head><meta name="fluxer-boot-state-format" content="7.4">${head}</head><body>${body}</body></html>`;
		const css = '@import "https://evil.example/x.css";';
		const cases = [
			rendererDir({
				indexHtml:
					"<!doctype html><html><head><meta name='fluxer-boot-state-format' content='7.4'></head>" +
					'<body><script src="/assets/main.js"></script></body></html>',
			}),
			rendererDir({indexHtml: indexWith('<link rel="icon" href="{{STATIC_CDN_ENDPOINT}}//evil.example/x.png">')}),
			rendererDir({indexHtml: indexWith('<image src="https://evil.example/x.png">')}),
			rendererDir({
				indexHtml: indexWith('<link rel="stylesheet" href="/assets/main.css">'),
				extraFiles: {'assets/main.css': css},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/main.css': sha256(css),
					},
				},
			}),
			// Script-data double escape manufactures no proof,
			// a foreign-content template is live, a CSS comment
			// opener inside a string hides no url(), and shell
			// placeholders belong only in substituted forms.
			rendererDir({
				indexHtml:
					'<script nonce="{{CSP_NONCE_PLACEHOLDER}}"><!--<script></script>' +
					'<meta name="fluxer-boot-state-format" content="7.4">' +
					'<script type="module" src="/assets/main.js"></script>--></script>',
			}),
			rendererDir({
				indexHtml: indexWith('<svg><template><script href="https://evil.example/x.js"></script></template></svg>'),
			}),
			rendererDir({
				indexHtml: indexWith(
					'<style>a{content:"/*"} b{background:url(https://evil.example/x.png)} c{content:"*/"}</style>',
				),
			}),
			rendererDir({
				indexHtml: indexWith('', '<script\u00a0type="module"\u00a0src="/assets/main.js"></script>'),
			}),
			rendererDir({
				indexHtml: indexWith('', '<script type="module" src="/assets/{{CSP_NONCE_PLACEHOLDER}}.js"></script>'),
				extraFiles: {'assets/{{CSP_NONCE_PLACEHOLDER}}.js': 'x'},
				moduleMap: {
					build: {version: '1.2.3', channel: 'stable', desktopRenderer: true},
					assets: {
						'assets/main.js': sha256('console.log("desktop entry");'),
						'assets/{{CSP_NONCE_PLACEHOLDER}}.js': sha256('x'),
					},
				},
			}),
		];
		for (const dir of cases) {
			assert.throws(() => verifyDesktopRendererOutput(dir, {expectedVersion: '1.2.3', expectedSourceSha: SOURCE_SHA}), DesktopRendererOutputError);
		}
	});
});
describe('build:desktop entry point', () => {
	test('runs codegen before the renderer build', () => {
		assert.deepEqual(
			DESKTOP_BUILD_STEPS.map((step) => [...step]),
			[['codegen'], ['build:renderer']],
		);
	});

	test('package.json routes build:desktop through the pinning wrapper, with no POSIX env syntax', () => {
		const packageJson = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
		assert.equal(packageJson.scripts['build:desktop'], 'node scripts/build-desktop.mjs');
		assert.doesNotMatch(packageJson.scripts['build:desktop'], /^[A-Z_]+=/u);
		assert.doesNotMatch(packageJson.scripts['build:renderer'], /^[A-Z_]+=/u);
	});
});
