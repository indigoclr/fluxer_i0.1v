// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import * as path from 'node:path';
import * as esbuild from 'esbuild';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const BUILD_INFO_FILE_NAME = 'build-info.json';
const BUILD_IN_PROGRESS_FILE_NAME = '.build-in-progress';
const BUILD_IN_PROGRESS_FILE = path.join(DIST_DIR, BUILD_IN_PROGRESS_FILE_NAME);
const NATIVE_DIR = path.join(ROOT_DIR, 'native');
const MONOREPO_ROOT = path.join(ROOT_DIR, '..');
const APP_DIST_DIR = path.join(MONOREPO_ROOT, 'fluxer_app', 'dist');
const RENDERER_DIST_ENTRY_NAME = 'renderer';
const RENDERER_DIST_DIR = path.join(DIST_DIR, RENDERER_DIST_ENTRY_NAME);
const SPLASH_SRC_DIR = path.join(SRC_DIR, 'splash');
const SPLASH_DIST_DIR = path.join(DIST_DIR, 'splash');
const SPLASH_PRELOAD_FILE_NAME = 'splash.cjs';
const REQUIRED_RENDERER_ENTRIES = Object.freeze(['index.html', 'assets', 'version.json', 'module-map.json']);
const BUNDLED_RENDERER_ENTRIES = REQUIRED_RENDERER_ENTRIES;
// Positive desktop-renderer markers emitted only by the desktop
// rspack build (fluxer_app/rspack.config.mjs): the boot-state meta
// replaces the web app-shell meta, and module-map.json records
// build.desktopRenderer. Absence of sw.js alone proves nothing:
// deleting sw.js from a web bundle must not pass as desktop.
const DESKTOP_RENDERER_META_NAME = 'fluxer-boot-state-format';
const WEB_RENDERER_META_NAME = 'fluxer-build';
const BUNDLED_RENDERER_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const FORBIDDEN_RENDERER_ENTRIES = Object.freeze(['sw.js', 'sw.js.map']);
const SUPPORTED_BUILD_ARGUMENTS = Object.freeze(['--shared-assets', '--use-shared-renderer']);
const MAIN_LAUNCH_ENTRY_NAME = 'index';
const MAIN_BOOTSTRAP_ENTRY_NAME = 'Bootstrap';
const MAIN_BOOTSTRAP_OUTPUT_FILE_NAME = `${MAIN_BOOTSTRAP_ENTRY_NAME}.js`;
const MAIN_BOOTSTRAP_OUTPUT_FILE_DEFINE = '__FLUXER_MAIN_BOOTSTRAP_OUTPUT_FILE__';
const MAIN_APP_ENTRY_NAME = 'MainApp';
const MAIN_APP_OUTPUT_FILE_NAME = `${MAIN_APP_ENTRY_NAME}.js`;
const MAIN_APP_OUTPUT_FILE_DEFINE = '__FLUXER_MAIN_APP_OUTPUT_FILE__';
const MAIN_LAUNCH_SOURCE = path.join(SRC_DIR, 'main', 'LaunchEntry.ts');
const MAIN_BOOTSTRAP_SOURCE = path.join(SRC_DIR, 'main', 'Bootstrap.ts');
const MAIN_APP_SOURCE = path.join(SRC_DIR, 'main', 'index.ts');
const CERTIFICATE_WORKER_SOURCE = path.join(SRC_DIR, 'main', 'DesktopTrustedCertificatesWorker.ts');
const SPLASH_WINDOW_SOURCE = path.join(SRC_DIR, 'main', 'SplashWindow.ts');
const DESKTOP_TSCONFIG = path.join(ROOT_DIR, 'tsconfig.json');
const APP_SRC_DIR = path.join(MONOREPO_ROOT, 'fluxer_app', 'src');
const ACCOUNT_ENGINE_SOURCE = path.join(SRC_DIR, 'engine', 'AccountEngineMain.ts');
const ACCOUNT_ENGINE_CORE_SOURCE = path.join(APP_SRC_DIR, 'features', 'account_engine', 'core', 'index.ts');
const ACCOUNT_ENGINE_OUTPUT_FILE_NAME = 'AccountEngine.cjs';
const FAVORITES_COPIER_SOURCE = path.join(SRC_DIR, 'engine', 'FavoritesCopierMain.ts');
const FAVORITES_COPIER_OUTPUT_FILE_NAME = 'FavoritesCopier.cjs';
const requireModule = createRequire(import.meta.url);
const isProduction =
	process.env.NODE_ENV === 'production' ||
	process.env.FLUXER_DESKTOP_PRODUCTION === 'true' ||
	process.env.GITHUB_ACTIONS === 'true';
const skipNative = process.env.FLUXER_SKIP_NATIVE === 'true';
const RENAMED_BUILD_ENV = {
	PUBLIC_BUILD_VERSION: 'BUILD_VERSION',
	PUBLIC_RELEASE_CHANNEL: 'BUILD_CHANNEL',
	RELEASE_CHANNEL: 'BUILD_CHANNEL',
};
for (const [oldName, newName] of Object.entries(RENAMED_BUILD_ENV)) {
	if (process.env[oldName] && !process.env[newName]) {
		throw new Error(`The desktop build no longer reads ${oldName}. Set ${newName} instead.`);
	}
}
// Stable-only portable build (2026-12-14): canary/development channels removed.
const buildChannel = 'stable';
if (process.env.BUILD_CHANNEL && process.env.BUILD_CHANNEL !== buildChannel) {
	throw new Error(
		`BUILD_CHANNEL must be stable in this build, got ${JSON.stringify(process.env.BUILD_CHANNEL)}.`,
	);
}
const embeddedBuildVersion = process.env.BUILD_VERSION || '';
const modulesEnabled = process.env.FLUXER_MODULES === '1' || process.env.FLUXER_MODULES === 'true';
const offlineBuild = process.env.FLUXER_OFFLINE === '1' || process.env.FLUXER_OFFLINE === 'true';
const packageLaunchCommand = process.env.FLUXER_LAUNCH_COMMAND || '';
function buildInfoDefines() {
	return {
		'process.env.BUILD_VERSION': JSON.stringify(embeddedBuildVersion),
		'process.env.FLUXER_MODULES': JSON.stringify(modulesEnabled ? '1' : ''),
		'process.env.FLUXER_OFFLINE': JSON.stringify(offlineBuild ? '1' : ''),
		'process.env.FLUXER_LAUNCH_COMMAND': JSON.stringify(packageLaunchCommand),
	};
}
const electronExternals = [
	'electron',
	'electron-log',
	'@fluxer/app-store',
	'@fluxer/gateway-socket',
	'@fluxer/hardware-encoder',
	'@fluxer/webauthn',
	'hunspell-asm',
	// Discord bot adapter: loaded at runtime from node_modules; its
	// native DAVE binding (.node) cannot be bundled by esbuild.
	'discord.js',
	'@discordjs/voice',
	'@snazzah/davey',
	'prism-media',
	// Receive-playback Opus decoder, loaded at runtime like the
	// rest of the Discord closure (already shipped by
	// electron-builder's discordRuntimePackages).
	'opusscript',
	'ffmpeg-static',
];
class UnsupportedDesktopBuildArgumentError extends Error {
	constructor(argument) {
		super(`Unsupported desktop build argument: ${argument}`);
		this.name = 'UnsupportedDesktopBuildArgumentError';
	}
}

class DuplicateDesktopBuildArgumentError extends Error {
	constructor(argument) {
		super(`Duplicate desktop build argument: ${argument}`);
		this.name = 'DuplicateDesktopBuildArgumentError';
	}
}

class SharedRendererConsumerConflictError extends Error {
	constructor() {
		super('--shared-assets produces the shared renderer and cannot be combined with --use-shared-renderer');
		this.name = 'SharedRendererConsumerConflictError';
	}
}

class RendererOutputIncompleteError extends Error {
	constructor(location, missing) {
		super(
			`Renderer output at ${location} is missing ${missing.join(', ')}. Run \`pnpm --filter fluxer_app build:desktop\`.`,
		);
		this.name = 'RendererOutputIncompleteError';
	}
}

class BundledRendererMissingError extends Error {
	constructor(location, missing) {
		super(`The shell bundles its renderer, so ${location} must still hold ${missing.join(', ')} after the prune step.`);
		this.name = 'BundledRendererMissingError';
	}
}

class BundledRendererVersionError extends Error {
	constructor(bundledVersion, buildVersion) {
		super(
			`The bundled renderer reports version ${JSON.stringify(bundledVersion)} and this shell is ${JSON.stringify(buildVersion)}. A shell that loads modules must bundle the renderer built for the same numeric version, because it serves whichever of the two is newer.`,
		);
		this.name = 'BundledRendererVersionError';
	}
}

function readBundledRendererVersion() {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(RENDERER_DIST_DIR, 'version.json'), 'utf8'));
		return typeof parsed?.version === 'string' ? parsed.version : '';
	} catch {
		return '';
	}
}

/**
 * The version a renderer must prove it was built for. This is
 * the external anchor for the version proof: version.json and
 * module-map.json agreeing with each other only proves the two
 * files came from one build, not that the build is this one —
 * a previous release's desktop renderer is internally
 * consistent too. The anchor is BUILD_VERSION, the same value
 * the shell embeds and the renderer build receives; without it
 * the renderer build stamps version "dev" (rspack.config.mjs
 * resolveBuildInfo), so a development shell only accepts a
 * "dev" renderer and a versioned renderer reused without
 * BUILD_VERSION is refused instead of silently adopted.
 */
function expectedRendererVersion() {
	return embeddedBuildVersion !== '' ? embeddedBuildVersion : 'dev';
}

/**
 * The commit anchor for the renderer proof: SOURCE_SHA /
 * FLUXER_SOURCE_SHA when the caller stamps one, else this
 * checkout's HEAD. GITHUB_SHA is not an anchor: under
 * workflow_dispatch it is the workflow branch, not the
 * checked-out commit (2026.1216.48). Two "dev" renderers from
 * different commits share a version; only the sourceSha
 * stamp tells them apart, so a missing anchor fails by name
 * in the proof instead of silently adopting either.
 */
function expectedRendererSourceSha() {
	for (const name of ['SOURCE_SHA', 'FLUXER_SOURCE_SHA']) {
		const value = process.env[name]?.trim().toLowerCase();
		if (value && /^[0-9a-f]{40}$/u.test(value)) return value;
	}
	try {
		const head = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: MONOREPO_ROOT,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
			.trim()
			.toLowerCase();
		return /^[0-9a-f]{40}$/u.test(head) ? head : undefined;
	} catch {
		return undefined;
	}
}

class RendererServiceWorkerPresentError extends Error {
	constructor(present, location = RENDERER_DIST_DIR) {
		super(
			`The desktop renderer bundle must not contain a service worker, found ${present.join(', ')} in ${location}.`,
		);
		this.name = 'RendererServiceWorkerPresentError';
	}
}

class RendererNotDesktopError extends Error {
	constructor(location, reason) {
		super(
			`Renderer at ${location} is not proven to be the desktop renderer: ${reason}. ` +
				'Run `pnpm --filter fluxer_app build:desktop` and copy that output; a web bundle ' +
				'(even with sw.js deleted) or a stale renderer must not ship.',
		);
		this.name = 'RendererNotDesktopError';
	}
}

class RendererVersionAnchorMissingError extends Error {
	constructor(location) {
		super(
			`Renderer at ${location} cannot be proven without an expectedVersion anchor (BUILD_VERSION, or "dev" without it). ` +
				'Refusing to verify a renderer against only its own version.json/module-map.json agreement: ' +
				"a previous release's renderer is internally consistent too.",
		);
		this.name = 'RendererVersionAnchorMissingError';
	}
}

class RendererVersionMismatchError extends Error {
	constructor(location, actualVersion, expectedVersion) {
		super(
			`Renderer at ${location} reports version ${JSON.stringify(actualVersion)}, ` +
				`but this shell is built for ${JSON.stringify(expectedVersion)} (BUILD_VERSION). ` +
				'Refusing to ship a renderer built for a different version: rebuild the renderer ' +
				'with the same BUILD_VERSION, or set BUILD_VERSION to the renderer version.',
		);
		this.name = 'RendererVersionMismatchError';
	}
}

class RendererChangedAfterVerificationError extends Error {
	constructor(location, detail) {
		super(
			`Renderer at ${location} changed after it was verified (${detail}). ` +
				'Refusing to ship a renderer different from the one that was proven.',
		);
		this.name = 'RendererChangedAfterVerificationError';
	}
}

class RendererSourceDestinationOverlapError extends Error {
	constructor(sourceDir, destinationDir) {
		super(
			`Renderer copy source ${sourceDir} overlaps destination ${destinationDir}; ` +
				'copying would delete or nest the source. Point them at separate directories.',
		);
		this.name = 'RendererSourceDestinationOverlapError';
	}
}

export {
	RendererChangedAfterVerificationError,
	RendererNotDesktopError,
	RendererOutputIncompleteError,
	RendererServiceWorkerPresentError,
	RendererSourceDestinationOverlapError,
	RendererVersionAnchorMissingError,
	RendererVersionMismatchError,
};

function sha256Hex(buffer) {
	return createHash('sha256').update(buffer).digest('hex');
}

function rendererRelativePath(rootDir, targetPath) {
	return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

// --- Renderer proof hardening helpers (kept in sync across
// fluxer_desktop/scripts/build.mjs,
// fluxer_app/scripts/build-desktop.mjs and
// fluxer_desktop/scripts/package-verify.cjs) ---
// index.html is scanned the way a browser tokenizes it, not with
// tag regexes: comments (including abrupt <!--> and unterminated
// comments), bogus comments (<?...>, <![CDATA[...]]> in HTML
// content), raw-text/RCDATA elements (script/style/textarea/
// title/xmp), inert containers (template/noscript/svg/math/
// iframe fallback/noembed/noframes) and quoted attribute values
// must not manufacture proof (a desktop meta inside any of those
// never reaches the DOM the app boots from) or hide a leak (a
// web meta, external script or meta refresh inside a comment
// the browser already closed). Attribute values are entity
// decoded, because the browser decodes them before resolving
// the reference: name="fluxer&#45;build" is the web meta and
// href="https&#58;//evil.example/x.css" is an external load.
// Container contents are tagged, not skipped whole: only an
// HTML <template>'s content is fully inert (a <template> in
// foreign content is a live element), while <svg>/<math>/
// <noscript> contents still load and execute (an SVG script
// href, an animate onbegin handler, a noscript image), so they
// are proof-inert (no desktop meta or entry script counts from
// inside them) but every load reference and handler inside them
// is still checked. A self-closing <svg/>/<math/> really closes
// in foreign content, so what follows it is ordinary markup
// again; <template/>/<noscript/> self-closing flags are ignored
// by the HTML parser and their contents stay inert. Foreign
// content breakout tags, CDATA sections, script-data
// double-escaped states, HTML-only whitespace and
// length-preserving ASCII lowercasing are honoured for the
// same reason: each is a place where a simpler scan and the
// browser disagree about which elements exist.
function decodeHtmlEntities(value) {
	const named = {
		amp: '&',
		lt: '<',
		gt: '>',
		quot: '"',
		apos: "'",
		colon: ':',
		sol: '/',
		bsol: '\\',
		tab: '\t',
		newline: '\n',
		period: '.',
		comma: ',',
		semi: ';',
		quest: '?',
		num: '#',
		percnt: '%',
		equals: '=',
		plus: '+',
		hyphen: '-',
		dash: '-',
		lowbar: '_',
		tilde: '~',
		grave: '`',
		lpar: '(',
		rpar: ')',
		lsqb: '[',
		rsqb: ']',
		lcub: '{',
		rcub: '}',
		verbar: '|',
		vert: '|',
		hat: '^',
		ast: '*',
		dollar: '$',
		commat: '@',
		excl: '!',
	};
	return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);?/gu, (match, body) => {
		if (body.startsWith('#')) {
			const codePoint = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '\ufffd';
			return String.fromCodePoint(codePoint);
		}
		const decoded = named[body.toLowerCase()];
		// Only the references above are decoded; an unknown named
		// reference stays literal, exactly as the browser leaves it,
		// so it fails the local-reference check instead of passing.
		return decoded ?? match;
	});
}

const HTML_RAW_TEXT_TAGS = new Set([
	'script',
	'style',
	'textarea',
	'title',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	// With scripting enabled (the shell always runs scripts) a
	// noscript in HTML content is a raw-text element: the first
	// </noscript> ends it even inside a quoted attribute or a
	// nested style element, so markup the tag scan would read
	// as inert noscript children can be live elements after
	// that raw close. rendererHtmlProblems therefore only
	// accepts text-only noscript content in HTML content; a
	// noscript in foreign content stays a live element whose
	// children are scanned normally.
	'noscript',
]);
// Start tags that break out of foreign content (SVG/MathML) in
// the HTML parser: the foreign elements are popped and the tag
// is processed as HTML. A <p> or <meta> inside <svg> therefore
// ends the svg, and what follows it is ordinary markup again
// (an entry script after <svg><p> really executes; a web meta
// after it really is the web meta). <font> breaks out only with
// a color/face/size attribute.
const HTML_FOREIGN_BREAKOUT_TAGS = new Set([
	'b',
	'big',
	'blockquote',
	'body',
	'br',
	'center',
	'code',
	'dd',
	'div',
	'dl',
	'dt',
	'em',
	'embed',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'head',
	'hr',
	'i',
	'img',
	'li',
	'listing',
	'menu',
	'meta',
	'nobr',
	'ol',
	'p',
	'pre',
	'ruby',
	's',
	'small',
	'span',
	'strong',
	'strike',
	'sub',
	'sup',
	'table',
	'tt',
	'u',
	'ul',
	'var',
]);
// HTML whitespace is exactly TAB/LF/FF/CR/SPACE. JavaScript \s
// also matches NBSP, VT and Unicode spaces, which the HTML
// tokenizer treats as tag/attribute-name characters:
// <script\u00a0src=...> is an unknown element that never loads,
// so counting it as the entry script manufactures proof.
const HTML_WHITESPACE = /[\t\n\f\r ]/u;

function asciiLower(value) {
	// Length-preserving ASCII lowercasing. String.toLowerCase()
	// can change length (U+0130 lowercases to two code units),
	// which would shift every later index and misread tag and
	// attribute names after such a character in the document.
	return value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
}

/**
 * Parse the attribute list of a tag starting after its name.
 * Returns {attrs, cursor, closed, selfClosing} with cursor just
 * past the closing >. Duplicate attributes keep the first value
 * and values are entity-decoded, as the browser does. Used for
 * end tags too (attributes discarded): a quoted > inside an
 * end-tag attribute value does not end the tag, so markup
 * inside that value must not be scanned as elements.
 */
function parseHtmlTagAttributes(html, lower, start) {
	const attrs = new Map();
	let cursor = start;
	while (cursor < html.length) {
		while (cursor < html.length && (HTML_WHITESPACE.test(html[cursor]) || html[cursor] === '/')) {
			if (html[cursor] === '/' && html[cursor + 1] === '>') break;
			cursor += 1;
		}
		if (html[cursor] === '>') return {attrs, cursor: cursor + 1, closed: true, selfClosing: false};
		if (html[cursor] === '/' && html[cursor + 1] === '>') {
			return {attrs, cursor: cursor + 2, closed: true, selfClosing: true};
		}
		if (cursor >= html.length) break;
		const nameStart = cursor;
		while (
			cursor < html.length &&
			!HTML_WHITESPACE.test(html[cursor]) &&
			html[cursor] !== '/' &&
			html[cursor] !== '>' &&
			html[cursor] !== '='
		) {
			cursor += 1;
		}
		const attrName = lower.slice(nameStart, cursor);
		while (cursor < html.length && HTML_WHITESPACE.test(html[cursor])) cursor += 1;
		let attrValue = '';
		if (html[cursor] === '=') {
			cursor += 1;
			while (cursor < html.length && HTML_WHITESPACE.test(html[cursor])) cursor += 1;
			const quote = html[cursor];
			if (quote === '"' || quote === "'") {
				const valueEnd = html.indexOf(quote, cursor + 1);
				if (valueEnd < 0) {
					attrValue = html.slice(cursor + 1);
					cursor = html.length;
				} else {
					attrValue = html.slice(cursor + 1, valueEnd);
					cursor = valueEnd + 1;
				}
			} else {
				const valueStart = cursor;
				while (cursor < html.length && !HTML_WHITESPACE.test(html[cursor]) && html[cursor] !== '>') cursor += 1;
				attrValue = html.slice(valueStart, cursor);
			}
		}
		if (attrName !== '' && !attrs.has(attrName)) attrs.set(attrName, decodeHtmlEntities(attrValue));
	}
	return {attrs, cursor, closed: false, selfClosing: false};
}

/**
 * Find the </script> that actually ends a script element,
 * honouring the script-data escaped / double-escaped states:
 * inside <!-- ... --> a nested <script> enters the
 * double-escaped state, where the next </script> only leaves
 * that state instead of closing the element. Without this, a
 * boot-state meta and entry script written inside a
 * double-escaped inline script (where the browser sees only
 * script text) would manufacture desktop proof for a document
 * that never loads the entry. Returns the match index or -1.
 */
function scriptDataCloseIndex(lower, start) {
	const tokenPattern = /<!--|<script(?=[\t\n\f\r />])|<\/script(?=[\t\n\f\r />])|-->/gu;
	tokenPattern.lastIndex = start;
	let escaped = false;
	let doubleEscaped = false;
	for (let match = tokenPattern.exec(lower); match != null; match = tokenPattern.exec(lower)) {
		const token = match[0];
		if (token === '<!--') {
			if (!escaped) escaped = true;
		} else if (token === '-->') {
			escaped = false;
			doubleEscaped = false;
		} else if (token.startsWith('</')) {
			if (doubleEscaped) doubleEscaped = false;
			else return match.index;
		} else if (escaped && !doubleEscaped) {
			doubleEscaped = true;
		}
	}
	return -1;
}

/**
 * Tokenize index.html into the tags a browser would create, in
 * document order: [{name, attrs (Map, first duplicate wins,
 * entity-decoded values), content (raw text for script/style,
 * otherwise null), proofInert, fullyInert}]. proofInert marks
 * tags inside <template>/<noscript>/<svg>/<math>: they cannot
 * carry desktop proof (boot-state meta, entry script).
 * fullyInert marks tags inside an HTML <template>: they
 * neither load nor execute until cloned, so they are not leaks
 * either. A <template> in foreign content is not an HTML
 * template element at all — its children are live SVG/MathML
 * and load/execute — except at HTML integration points (SVG
 * foreignObject/desc/title, MathML annotation-xml with an HTML
 * encoding, MathML text integration points), where HTML
 * parsing resumes and a template is inert again. Raw-text
 * elements only switch the tokenizer in HTML content: a <title>
 * or <textarea> inside <svg> does not hide the markup after
 * it, and CDATA sections in foreign content are text. An SVG
 * <script>/<style> is a foreign element, not raw text: its
 * children are parsed as markup (an <img> inside it breaks out
 * of the svg and loads) and its text is entity-decoded before
 * it executes/applies, so both the inner tags and the decoded
 * text are proof-checked; a self-closing <style/>/<script/>
 * in foreign content really closes and hides nothing after it.
 */
function scanHtmlTags(html, initialContainers = []) {
	const tags = [];
	// Relevant open elements: {name, kind} with kind 'foreign'
	// (svg/math), 'integration' (HTML integration point),
	// 'mathText', 'template' or 'noscript'.
	// Foreign script/style children are rescanned with the svg
	// container still open: a <template> there is a live foreign
	// element, not the inert HTML template a fresh scan would
	// assume, while a foreignObject inside it re-enters HTML
	// integration content where a template is inert again.
	const containers = initialContainers.map((container) => ({...container}));
	const context = () => {
		for (let depth = containers.length - 1; depth >= 0; depth -= 1) {
			const container = containers[depth];
			if (container.kind === 'template' || container.kind === 'integration' || container.kind === 'mathText') {
				return 'html';
			}
			if (container.kind === 'foreign') return container.name === 'svg' ? 'foreign-svg' : 'foreign-math';
		}
		return 'html';
	};
	let index = 0;
	const lower = asciiLower(html);
	while (index < html.length) {
		const open = html.indexOf('<', index);
		if (open < 0) break;
		if (html.startsWith('<!--', open)) {
			// Abrupt comment closings are complete comments in HTML.
			if (html.startsWith('<!-->', open)) {
				index = open + 5;
				continue;
			}
			if (html.startsWith('<!--->', open)) {
				index = open + 6;
				continue;
			}
			const end = html.indexOf('-->', open + 4);
			const bangEnd = html.indexOf('--!>', open + 4);
			if (bangEnd >= 0 && (end < 0 || bangEnd < end)) index = bangEnd + 4;
			else if (end >= 0) index = end + 3;
			else break; // Unterminated comment: the rest is comment.
			continue;
		}
		const next = html[open + 1] ?? '';
		if (next === '!' || next === '?') {
			if (next === '!' && html.startsWith('<![CDATA[', open) && context().startsWith('foreign')) {
				// CDATA section in foreign content: text, not markup.
				const end = html.indexOf(']]>', open + 9);
				if (end < 0) break;
				index = end + 3;
				continue;
			}
			if (next === '!' && lower.startsWith('<!doctype', open) && HTML_WHITESPACE.test(html[open + 9] ?? '')) {
				// A doctype ends at the first > outside quoted
				// identifiers and an internal subset; markup
				// inside either is not elements.
				let cursor = open + 9;
				let quote = null;
				let subsetDepth = 0;
				while (cursor < html.length) {
					const char = html[cursor];
					if (quote != null) {
						if (char === quote) quote = null;
					} else if (char === '"' || char === "'") quote = char;
					else if (char === '[') subsetDepth += 1;
					else if (char === ']') subsetDepth = Math.max(0, subsetDepth - 1);
					else if (char === '>' && subsetDepth === 0) break;
					cursor += 1;
				}
				if (cursor >= html.length) break;
				index = cursor + 1;
				continue;
			}
			// Bogus comment: neither creates elements.
			const end = html.indexOf('>', open + 2);
			if (end < 0) break;
			index = end + 1;
			continue;
		}
		if (next === '/') {
			if (!/[a-zA-Z]/u.test(html[open + 2] ?? '')) {
				// </> is dropped; </ followed by anything else is a
				// bogus comment up to the first >.
				const end = html.indexOf('>', open + 2);
				if (end < 0) break;
				index = end + 1;
				continue;
			}
			let cursor = open + 2;
			while (
				cursor < html.length &&
				!HTML_WHITESPACE.test(html[cursor]) &&
				html[cursor] !== '/' &&
				html[cursor] !== '>'
			) {
				cursor += 1;
			}
			const endName = lower.slice(open + 2, cursor);
			const parsed = parseHtmlTagAttributes(html, lower, cursor);
			if (!parsed.closed) break;
			index = parsed.cursor;
			const depth = containers.map((container) => container.name).lastIndexOf(endName);
			if (depth >= 0) containers.length = depth;
			continue;
		}
		if (!/[a-zA-Z]/u.test(next)) {
			index = open + 1;
			continue;
		}
		let cursor = open + 1;
		while (
			cursor < html.length &&
			!HTML_WHITESPACE.test(html[cursor]) &&
			html[cursor] !== '/' &&
			html[cursor] !== '>'
		) {
			cursor += 1;
		}
		const name = lower.slice(open + 1, cursor);
		const parsed = parseHtmlTagAttributes(html, lower, cursor);
		if (!parsed.closed) break;
		const {attrs, selfClosing} = parsed;
		cursor = parsed.cursor;
		// Foreign-content breakout: pop the foreign elements and
		// process this tag as HTML.
		if (
			context().startsWith('foreign') &&
			(HTML_FOREIGN_BREAKOUT_TAGS.has(name) ||
				(name === 'font' && (attrs.has('color') || attrs.has('face') || attrs.has('size'))))
		) {
			while (containers.length > 0 && context().startsWith('foreign')) containers.pop();
		}
		const tagContext = context();
		index = cursor;
		const proofInert = containers.length > 0;
		const fullyInert = containers.some((container) => container.kind === 'template');
		// A plaintext start tag switches the tokenizer for the
		// rest of the document wherever HTML parsing reaches it,
		// including inside template/noscript/integration-point
		// content: an entry script after it is text, never an
		// element, so it cannot carry desktop proof.
		if (name === 'plaintext' && tagContext === 'html') break; // Everything after is text.
		let content = null;
		let foreignInnerTags = [];
		const foreignScriptOrStyle =
			tagContext === 'foreign-svg' && (name === 'script' || name === 'style') && !selfClosing;
		const rawText = HTML_RAW_TEXT_TAGS.has(name) && (tagContext === 'html' || foreignScriptOrStyle);
		if (rawText) {
			let closeIndex = -1;
			if (name === 'script') {
				closeIndex = scriptDataCloseIndex(lower, index);
			} else {
				const closePattern = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gu');
				closePattern.lastIndex = index;
				closeIndex = closePattern.exec(lower)?.index ?? -1;
			}
			const inner = closeIndex < 0 ? html.slice(index) : html.slice(index, closeIndex);
			if (foreignScriptOrStyle) {
				// Foreign script/style children are markup, not raw
				// text: scan them as tags (proof-inert inside the
				// svg, but every load/handler checked) and check
				// the entity-decoded text the browser executes or
				// applies as CSS (@import &quot;https://...&quot;
				// loads exactly like the quoted form).
				content = decodeHtmlEntities(inner);
				foreignInnerTags = scanHtmlTags(inner, [{name: 'svg', kind: 'foreign'}]).map((tag) => ({
					...tag,
					proofInert: true,
					fullyInert: fullyInert || tag.fullyInert,
				}));
			} else {
				content = inner;
			}
			if (closeIndex < 0) {
				index = html.length;
			} else {
				const endParsed = parseHtmlTagAttributes(html, lower, closeIndex + 2 + name.length);
				index = endParsed.closed ? endParsed.cursor : html.length;
			}
		}
		tags.push({name, attrs, content, proofInert, fullyInert, raw: html.slice(open, cursor)});
		tags.push(...foreignInnerTags);
		// Self-closing is acknowledged in foreign content (and
		// for svg/math roots in HTML content); for HTML
		// template/noscript the flag is ignored by the parser.
		const foreignSelfClose = selfClosing && tagContext.startsWith('foreign');
		if (name === 'svg' || name === 'math') {
			if (!selfClosing) containers.push({name, kind: 'foreign'});
		} else if (name === 'template') {
			if (tagContext === 'html' && !foreignSelfClose) containers.push({name, kind: 'template'});
		} else if (name === 'noscript') {
			// HTML noscript was consumed as raw text above; only
			// a foreign-content noscript is a live container.
			if (tagContext.startsWith('foreign') && !foreignSelfClose) {
				containers.push({name, kind: 'noscript'});
			}
		} else if (
			tagContext === 'foreign-svg' &&
			(name === 'foreignobject' || name === 'desc' || name === 'title') &&
			!selfClosing
		) {
			containers.push({name, kind: 'integration'});
		} else if (tagContext === 'foreign-math' && name === 'annotation-xml' && !selfClosing) {
			// The integration-point test is an ASCII
			// case-insensitive match on the whole value:
			// encoding=" text/html " is foreign content, where a
			// template's children are live, not an integration
			// point where they are inert.
			const encoding = (attrs.get('encoding') ?? '').toLowerCase();
			if (encoding === 'text/html' || encoding === 'application/xhtml+xml') {
				containers.push({name, kind: 'integration'});
			}
		} else if (
			tagContext === 'foreign-math' &&
			(name === 'mi' || name === 'mo' || name === 'mn' || name === 'ms' || name === 'mtext') &&
			!selfClosing
		) {
			containers.push({name, kind: 'mathText'});
		}
	}
	return tags;
}

/**
 * Renderer-relative path sanity: backslash separators and
 * empty/dot segments are how a POSIX-built tree smuggles a
 * different layout onto Windows (a file literally named
 * `assets\sw.js` extracts as assets/sw.js there), trailing
 * dots/spaces and `:` alternate-data-stream suffixes are
 * stripped by Windows (`sw.js.` and `sw.js ` become sw.js,
 * `main.js:evil` writes beside main.js), reserved device
 * names (CON, NUL, COM1...) cannot be extracted at all, and
 * case-only or Unicode-normalization-only duplicates collide
 * on case-insensitive filesystems (SW.JS beside sw.js).
 * Returns a problem string or null.
 */
function rendererPathProblem(relative) {
	if (relative.includes('\\')) return 'backslash path separator';
	for (const segment of relative.split('/')) {
		if (segment === '' || segment === '.' || segment === '..') return 'empty or dot path segment';
		if (/[. ]$/u.test(segment)) return 'trailing dot or space in path segment (stripped on Windows)';
		if (/[:<>"|?*\u0000-\u001f]/u.test(segment)) return 'character Windows forbids in a path segment';
		if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment)) {
			return 'reserved Windows device name in path segment';
		}
	}
	return null;
}

function rendererCaseDuplicate(paths) {
	const seen = new Map();
	for (const relative of paths) {
		const key = relative.normalize('NFC').toLowerCase();
		const previous = seen.get(key);
		if (previous != null && previous !== relative) return [previous, relative];
		seen.set(key, relative);
	}
	return null;
}

/**
 * Normalize an index.html reference to a renderer-relative
 * path, or null when it is not a plain local file reference
 * (scheme, protocol-relative, fragment-only, traversal, or
 * percent-encoded traversal/backslash/separator). Tab/newline
 * removal and leading/trailing space trimming mirror URL
 * parsing, so " https://evil.example/x.js" cannot hide its
 * scheme. An encoded separator (%2f/%5c) is refused outright:
 * whether the static server decodes it into a path separator
 * is exactly the proof/server disagreement to avoid.
 */
function localReferencePath(reference) {
	const cleaned = reference.replace(/[\t\r\n]/gu, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/gu, '');
	const clean = cleaned.split(/[?#]/u)[0];
	if (clean === '' || clean.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(clean)) return null;
	if (/%(?:2f|5c|00)/iu.test(clean)) return null;
	let decoded;
	try {
		decoded = decodeURIComponent(clean);
	} catch {
		return null;
	}
	const relative = decoded.replace(/^\.?\//u, '');
	if (relative === '' || rendererPathProblem(relative) != null) return null;
	return relative;
}

const JAVASCRIPT_MIME_ESSENCES = new Set([
	'application/ecmascript',
	'application/javascript',
	'application/x-ecmascript',
	'application/x-javascript',
	'text/ecmascript',
	'text/javascript',
	'text/javascript1.0',
	'text/javascript1.1',
	'text/javascript1.2',
	'text/javascript1.3',
	'text/javascript1.4',
	'text/javascript1.5',
	'text/jscript',
	'text/livescript',
	'text/x-ecmascript',
	'text/x-javascript',
]);

function scriptTypeEssence(attrs) {
	return (attrs.get('type') ?? '').split(';')[0].trim().toLowerCase();
}

/** A script the browser will actually execute from its src. */
function isExecutableScriptTag(tag) {
	// The module keyword must be the whole type value: a
	// "module;charset=utf-8" script is a data block the browser
	// never executes, so it cannot be the proven entry either.
	if ((tag.attrs.get('type') ?? '').trim().toLowerCase() === 'module') return true;
	const type = scriptTypeEssence(tag.attrs);
	if (type !== '' && !JAVASCRIPT_MIME_ESSENCES.has(type)) return false;
	// A classic nomodule script is skipped by every browser that
	// supports modules, which includes the desktop shell.
	return !tag.attrs.has('nomodule');
}

/**
 * Subresource-integrity check: an integrity attribute whose
 * hashes do not match the proven bytes makes the browser
 * refuse the load, so a proven entry/preload carrying stale
 * integrity metadata is a blank window, not a desktop
 * renderer. Returns a problem string or null.
 */
function integrityProblem(content, integrity) {
	if (integrity == null || integrity.trim() === '') return null;
	// The browser considers only the strongest algorithm present:
	// a matching sha256 beside a mismatching sha512 is refused,
	// so any-match would prove a load the browser blocks.
	const strength = {sha256: 1, sha384: 2, sha512: 3};
	let strongest = 0;
	const candidates = [];
	for (const token of integrity.trim().split(/\s+/u)) {
		const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)(?:\?.*)?$/u.exec(token);
		if (match == null) continue;
		candidates.push(match);
		strongest = Math.max(strongest, strength[match[1]]);
	}
	for (const match of candidates) {
		if (strength[match[1]] !== strongest) continue;
		if (createHash(match[1]).update(content).digest('base64') === match[2]) return null;
	}
	return 'integrity metadata does not match the proven bytes (the browser would refuse the load)';
}

/**
 * A data: reference that cannot execute or load outside the
 * proven tree. Raster/font data is inert anywhere; SVG data is
 * a document with script when navigated to or embedded via
 * object/iframe, and inert only in image contexts (img,
 * poster, icon, CSS background), so the caller names the
 * context through `what`.
 */
function isInertDataReference(reference, what = '') {
	const trimmed = reference.trim();
	if (/^data:(?:image\/(?:png|jpeg|gif|webp|avif|bmp|tiff|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf|sfnt)|application\/(?:x-)?font-(?:woff2?|ttf|otf))[;,]/iu.test(trimmed)) {
		return true;
	}
	if (/^data:image\/svg\+xml[;,]/iu.test(trimmed)) {
		// The context must be an image context, matched as whole
		// words: a substring match reads "input formaction" (a
		// navigation to the SVG document, script and all) as the
		// inert "input src" image context, and "link
		// rel=stylesheet" as a style context.
		return (
			/^(?:img|input|source) (?:src|srcset|imagesrcset)\b/iu.test(what) ||
			/^image (?:href|xlink:href)\b/iu.test(what) ||
			/^video poster\b/iu.test(what) ||
			/^link (?:imagesrcset\b|rel=[^ ]*(?:icon|apple-touch-startup-image)\b)/iu.test(what) ||
			/(?:^|[\s.])(?:style|css|fill|stroke|filter|clip-path|mask|marker(?:-start|-mid|-end)?)(?:\s|$)/iu.test(what)
		);
	}
	return false;
}

/**
 * Resolve a CSS-file reference against the stylesheet's own
 * directory: '' loads nothing (fragment, inert data), a
 * renderer-relative path resolves inside the tree, and null is
 * external, placeholder, traversal or otherwise unproven.
 * Index.html style references alone do not prove the linked
 * stylesheet: its @import/url() closure must stay local too.
 */
function resolveCssReference(reference, cssRelative) {
	const trimmed = reference.replace(/[\t\r\n]/gu, '').trim();
	if (trimmed === '' || trimmed.startsWith('#')) return '';
	if (isInertDataReference(trimmed, 'css')) return '';
	if (trimmed.includes('{{')) return null;
	const clean = trimmed.split(/[?#]/u)[0];
	if (clean.startsWith('/')) return localReferencePath(clean);
	const segments = cssRelative.split('/').slice(0, -1);
	for (const segment of clean.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..') {
			if (segments.length === 0) return null;
			segments.pop();
		} else {
			segments.push(segment);
		}
	}
	return localReferencePath(segments.join('/'));
}

/**
 * The one boot-state format this shell/renderer pair speaks:
 * BOOT_STATE_PAYLOAD_VERSION (fluxer_common BootStateContract)
 * joined with SNAPSHOT_SCHEMA_EPOCH (fluxer_app snapshot
 * schema), exactly as rspack stamps it into the desktop
 * index.html meta. Any other dotted value is a renderer built
 * for a different boot-state contract, not a format this
 * build can admit; the parity test in build.test.mjs reads
 * both source constants and fails when this drifts.
 */
const EXPECTED_BOOT_STATE_FORMAT = '7.4';

/**
 * The desktop boot-state meta is proof only as exactly one
 * meta whose name and content match the expected format
 * byte-for-byte (no trimming, no case folding, no duplicate
 * agreeing copies): the shell reads the first raw
 * double-quoted meta with that exact name, so a second copy,
 * a padded value or a different format version is a renderer
 * whose boot state the shell will not expect, whatever its
 * name says. Returns a problem string or null.
 */
function desktopBootMetaProblem(tags, html = null) {
	const metas = tags.filter(
		(tag) => tag.name === 'meta' && !tag.proofInert && tag.attrs.get('name')?.trim().toLowerCase() === DESKTOP_RENDERER_META_NAME,
	);
	if (metas.length === 0) {
		return `index.html lacks the desktop boot-state meta "${DESKTOP_RENDERER_META_NAME}"`;
	}
	if (metas.length > 1) {
		return `index.html carries ${metas.length} desktop boot-state metas; exactly one is proven`;
	}
	if (metas[0].attrs.get('name') !== DESKTOP_RENDERER_META_NAME) {
		return 'index.html desktop boot-state meta name is not the exact form the shell reads';
	}
	const content = metas[0].attrs.get('content') ?? '';
	if (content !== EXPECTED_BOOT_STATE_FORMAT) {
		return `index.html desktop boot-state meta content ${JSON.stringify(content)} is not the exact boot-state format "${EXPECTED_BOOT_STATE_FORMAT}" this build speaks`;
	}
	if (html != null) {
		// The shell reads the format with a raw regex scan
		// (LocalAppIndexHTML.readDeclaredBootStateFormat): the
		// first <meta ...> in the raw bytes whose double-quoted
		// name matches, comments and inert containers included,
		// and only a double-quoted numeric content. A meta the
		// tokenizer proves but that scan reads as absent or as a
		// different format (single quotes, spaces around =,
		// entity-encoded name, a commented meta first) leaves
		// boot state unadmitted in the shipped shell.
		let shellContent;
		for (const [element] of html.matchAll(/<meta\s[^>]*>/giu)) {
			if (/\sname="([^"]*)"/iu.exec(element)?.[1] === DESKTOP_RENDERER_META_NAME) {
				shellContent = /\scontent="([0-9.]+)"/iu.exec(element)?.[1] ?? null;
				break;
			}
		}
		if (shellContent !== content) {
			return 'index.html desktop boot-state meta is not in the form the shell reads (first raw double-quoted meta with that name must carry the proven format)';
		}
	}
	return null;
}

/**
 * Index forms the shell rewrites by exact string match
 * (LocalAppIndexHTML): the signed-in preload JSON element and
 * the media preconnect tag. A variant the tokenizer accepts
 * (attribute order, quoting, a second preload block) is left
 * unrewritten by the shell, so the proven preloads/media
 * preconnect would not be what ships. The shell also replaces
 * the CSP nonce and static-CDN placeholders everywhere in the
 * document, so a placeholder outside the forms it substitutes
 * (a script nonce, a preconnect/icon link href) changes the
 * served bytes away from the proven ones: a script src naming
 * a file literally called {{CSP_NONCE_PLACEHOLDER}}.js proves
 * that file and then serves a nonce-named 404. An
 * entity-encoded placeholder is the opposite mismatch: the
 * tokenizer decodes it, the shell's raw replacement does not.
 */
function shellIndexFormProblems(tags) {
	const problems = [];
	const preloads = tags.filter(
		(tag) =>
			tag.name === 'script' &&
			!tag.fullyInert &&
			scriptTypeEssence(tag.attrs) === 'application/json' &&
			tag.attrs.get('id') === 'fluxer-boot-app-preloads',
	);
	if (preloads.length > 1) {
		problems.push('index.html carries more than one signed-in preload JSON block (the shell stamps only the first)');
	}
	for (const tag of preloads) {
		if (
			tag.raw !== '<script type="application/json" id="fluxer-boot-app-preloads">' ||
			(tag.content ?? '').includes('<')
		) {
			problems.push('index.html signed-in preload JSON is not in the exact form the shell stamps');
		}
	}
	for (const tag of tags) {
		if (tag.fullyInert || tag.name !== 'link') continue;
		if ((tag.attrs.get('href') ?? '').includes('{{MEDIA_ENDPOINT}}')) {
			if (tag.raw !== '<link rel="preconnect" href="{{MEDIA_ENDPOINT}}">') {
				problems.push('index.html media preconnect is not in the exact form the shell removes');
			}
		}
	}
	const placeholders = ['{{CSP_NONCE_PLACEHOLDER}}', '{{STATIC_CDN_ENDPOINT}}', '{{MEDIA_ENDPOINT}}'];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const [attrName, attrValue] of tag.attrs) {
			for (const placeholder of placeholders) {
				if (!attrValue.includes(placeholder)) continue;
				const relTokens = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
				const allowed =
					tag.raw.includes(placeholder) &&
					((placeholder === '{{CSP_NONCE_PLACEHOLDER}}' &&
						tag.name === 'script' &&
						attrName === 'nonce' &&
						attrValue === placeholder) ||
						(placeholder !== '{{CSP_NONCE_PLACEHOLDER}}' &&
							tag.name === 'link' &&
							attrName === 'href' &&
							relTokens.some((rel) => HTML_LINK_PLACEHOLDER_RELS.has(rel))));
				if (!allowed) {
					problems.push(
						`index.html <${tag.name} ${attrName}> carries the shell placeholder ${placeholder} outside the form the shell substitutes`,
					);
				}
			}
		}
		if (tag.content != null && placeholders.some((placeholder) => tag.content.includes(placeholder))) {
			problems.push(
				`index.html <${tag.name}> content carries a shell placeholder the shell would rewrite away from the proven bytes`,
			);
		}
	}
	return problems;
}

/**
 * Structural index.html leaks that are never part of the
 * desktop app shell, returned as problem strings: event
 * handler attributes, srcdoc documents, ping beacons,
 * import maps / speculation rules (they remap or prefetch
 * loads outside the proven tree), a meta CSP or non-UTF-8
 * charset declaration (the shell owns the CSP and serves
 * UTF-8; either one can stop the proven entry executing),
 * inline executable scripts without the build's CSP nonce
 * placeholder (the only inline scripts the desktop build
 * emits carry it), inline service worker registration, and
 * non-JSON data-block scripts. Template content is fully
 * inert and exempt; svg/math/noscript content is not.
 */
function rendererHtmlProblems(tags) {
	const problems = [];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const attrName of tag.attrs.keys()) {
			if (/^on[a-z]+$/u.test(attrName)) {
				problems.push(`index.html <${tag.name}> carries an inline event handler (${attrName})`);
			}
		}
		if (tag.attrs.has('srcdoc')) problems.push(`index.html <${tag.name}> carries a srcdoc document`);
		if (tag.name === 'noscript' && tag.content != null && /<[a-zA-Z!?/]/u.test(tag.content)) {
			// HTML noscript content is raw text to the browser
			// (scripting enabled) but was checked as live markup
			// by earlier proofs; element markup inside it is
			// exactly where the two readings disagree (a raw
			// </noscript> inside a quoted attribute or nested
			// raw element ends it early and the rest executes).
			// The desktop shell only ever emits text here.
			problems.push('index.html carries element markup inside <noscript> (only text is proven inert)');
		}
		if (tag.attrs.has('ping')) problems.push(`index.html <${tag.name}> carries a ping beacon`);
		if (tag.name === 'meta') {
			const httpEquiv = tag.attrs.get('http-equiv')?.trim().toLowerCase();
			if (httpEquiv === 'content-security-policy' || httpEquiv === 'content-security-policy-report-only') {
				problems.push('index.html carries a meta Content-Security-Policy (the shell owns the CSP)');
			}
			const charset = tag.attrs.get('charset')?.trim().toLowerCase();
			if (charset != null && charset !== '' && charset !== 'utf-8' && charset !== 'utf8') {
				problems.push(`index.html declares charset ${JSON.stringify(charset)}, not utf-8`);
			}
			if (httpEquiv === 'content-type') {
				const declared = /charset\s*=\s*"?([^";\s]+)/iu.exec(tag.attrs.get('content') ?? '')?.[1].toLowerCase();
				if (declared != null && declared !== 'utf-8' && declared !== 'utf8') {
					problems.push(`index.html declares charset ${JSON.stringify(declared)}, not utf-8`);
				}
			}
		}
		if (tag.name !== 'script') continue;
		const type = scriptTypeEssence(tag.attrs);
		if (type === 'importmap') problems.push('index.html carries an import map that remaps module loads');
		if (type === 'speculationrules') problems.push('index.html carries speculation rules that prefetch outside the proven tree');
		// An HTML script's href is ignored by the browser, so
		// inline content beside an href still executes.
		const inline = (tag.attrs.get('src') ?? '').trim() === '' && (tag.content ?? '').trim() !== '';
		if (!inline) continue;
		if (isExecutableScriptTag(tag)) {
			if (tag.attrs.get('nonce') !== '{{CSP_NONCE_PLACEHOLDER}}') {
				problems.push('index.html carries an inline executable script without the desktop build CSP nonce placeholder');
			}
			if (/serviceWorker/u.test(tag.content)) {
				problems.push('index.html inline script registers or touches a service worker');
			}
		} else if (type !== 'application/json') {
			problems.push(`index.html carries an inline ${type || 'data-block'} script that is not application/json data`);
		}
	}
	return problems;
}

const HTML_URL_ATTRIBUTES = new Map([
	['a', ['href']],
	['area', ['href']],
	['audio', ['src']],
	['blockquote', ['cite']],
	['button', ['formaction']],
	['del', ['cite']],
	['embed', ['src']],
	['form', ['action']],
	['frame', ['src', 'longdesc']],
	['iframe', ['src', 'longdesc']],
	['image', ['href', 'xlink:href']],
	['img', ['src', 'longdesc']],
	['input', ['src', 'formaction']],
	['ins', ['cite']],
	['object', ['data', 'codebase', 'archive', 'classid']],
	['q', ['cite']],
	['source', ['src']],
	['track', ['src']],
	['use', ['href', 'xlink:href']],
	['video', ['src', 'poster']],
]);
// URL-bearing attributes are checked on every element, not
// only the ones HTML defines them for: SVG/MathML elements
// load through href, and a foreign-content script, image,
// feImage, mpath or animate target must not slip past a
// per-tag table written for HTML elements alone.
const HTML_GENERIC_URL_ATTRIBUTES = Object.freeze([
	'href',
	'xlink:href',
	'action',
	'formaction',
	'data',
	'codebase',
	'archive',
	'classid',
	'code',
	'poster',
	'src',
	'background',
	'cite',
	'longdesc',
	'profile',
	'manifest',
	'icon',
	'dynsrc',
	'lowsrc',
	'object',
	'pluginspage',
	'pluginurl',
	'datasrc',
]);
// SVG presentation attributes whose value is a CSS paint/
// filter/clip/mask/marker reference: fill="url(https://...)"
// fetches an external paint server exactly like a style
// attribute url() does.
const HTML_CSS_URL_ATTRIBUTES = Object.freeze([
	'fill',
	'stroke',
	'filter',
	'clip-path',
	'mask',
	'marker',
	'marker-start',
	'marker-mid',
	'marker-end',
]);
const HTML_LINK_LOAD_RELS = new Set(['stylesheet', 'modulepreload', 'preload', 'prefetch', 'manifest', 'license']);
const HTML_LINK_PLACEHOLDER_RELS = new Set(['preconnect', 'dns-prefetch', 'icon', 'apple-touch-icon', 'apple-touch-startup-image']);

/** srcset candidates, keeping commas inside a URL (data URIs, paths). */
function srcsetCandidates(value) {
	const candidates = [];
	let index = 0;
	while (index < value.length) {
		while (index < value.length && /[\s,]/u.test(value[index])) index += 1;
		if (index >= value.length) break;
		const start = index;
		while (index < value.length && !/\s/u.test(value[index])) index += 1;
		let url = value.slice(start, index);
		if (url.endsWith(',')) {
			url = url.slice(0, -1);
			if (url !== '') candidates.push(url);
			continue;
		}
		candidates.push(url);
		while (index < value.length && value[index] !== ',') index += 1;
	}
	return candidates;
}

/**
 * CSS reference extraction the way the CSS parser tokenizes
 * it: comments and strings are tokens, so a comment opener
 * inside a string (content:"/*") does not comment out the
 * url() after it, and a url() inside a string loads nothing.
 * Backslash escapes are decoded in identifiers, strings and
 * url tokens (@\69mport and u\72l(...) are @import and
 * url(...) to the browser), @import in url() or string form
 * is collected, every url() is collected, and image-set()
 * string candidates are collected (every candidate, not only
 * the first: a second string candidate is the one a high-DPI
 * display loads). Strings in other functions (content,
 * local(), type()) are not references.
 */
function cssReferences(css) {
	const references = [];
	const seen = new Set();
	const add = (reference, what) => {
		const key = `${what}\0${reference}`;
		if (seen.has(key)) return;
		seen.add(key);
		references.push({reference, what});
	};
	const isWhitespace = (char) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
	const isIdentChar = (char) =>
		char != null && (/[a-zA-Z0-9_-]/u.test(char) || char.codePointAt(0) >= 0x80);
	// Decode one CSS escape at the backslash; returns
	// [decoded, nextIndex]. A backslash-newline is a line
	// continuation in strings and not an escape elsewhere.
	const readEscape = (start) => {
		let index = start + 1;
		if (index >= css.length) return ['\ufffd', index];
		const char = css[index];
		if (/[0-9a-fA-F]/u.test(char)) {
			let hex = '';
			while (index < css.length && hex.length < 6 && /[0-9a-fA-F]/u.test(css[index])) {
				hex += css[index];
				index += 1;
			}
			if (css[index] === '\r' && css[index + 1] === '\n') index += 2;
			else if (isWhitespace(css[index])) index += 1;
			const codePoint = Number.parseInt(hex, 16);
			const decoded =
				codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
					? '\ufffd'
					: String.fromCodePoint(codePoint);
			return [decoded, index];
		}
		if (char === '\n' || char === '\f') return ['', index + 1];
		if (char === '\r') return ['', css[index + 1] === '\n' ? index + 2 : index + 1];
		return [char, index + 1];
	};
	const skipComment = (start) => {
		const end = css.indexOf('*/', start + 2);
		return end < 0 ? css.length : end + 2;
	};
	const skipWhitespaceAndComments = (start) => {
		let index = start;
		while (index < css.length) {
			if (isWhitespace(css[index])) index += 1;
			else if (css[index] === '/' && css[index + 1] === '*') index = skipComment(index);
			else break;
		}
		return index;
	};
	const readString = (start) => {
		const quote = css[start];
		let index = start + 1;
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === quote) return [value, index + 1];
			if (char === '\n' || char === '\r' || char === '\f') return [value, index]; // Bad string token.
			if (char === '\\') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else {
				value += char;
				index += 1;
			}
		}
		return [value, index];
	};
	const readIdent = (start) => {
		let index = start;
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === '\\' && css[index + 1] !== '\n' && css[index + 1] !== '\r' && css[index + 1] !== '\f') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else if (isIdentChar(char)) {
				value += char;
				index += 1;
			} else break;
		}
		return [value, index];
	};
	// The argument of a url( function token, starting just
	// after the (. A quoted argument is a string token; an
	// unquoted argument is a url token ending at the first
	// unescaped ), with escapes decoded.
	const readUrlArgument = (start) => {
		let index = skipWhitespaceAndComments(start);
		if (css[index] === '"' || css[index] === "'") {
			const [value, afterString] = readString(index);
			index = skipWhitespaceAndComments(afterString);
			if (css[index] === ')') index += 1;
			return [value, index];
		}
		let value = '';
		while (index < css.length) {
			const char = css[index];
			if (char === ')') return [value.trim(), index + 1];
			if (char === '\\') {
				const [decoded, next] = readEscape(index);
				value += decoded;
				index = next;
			} else {
				value += char;
				index += 1;
			}
		}
		return [value.trim(), index];
	};
	const stringReferenceFunctions = new Set([
		'image-set',
		'-webkit-image-set',
		'image',
		'cross-fade',
		'-webkit-cross-fade',
	]);
	// Open function/paren stack; a string is a reference only
	// when the innermost open function takes image strings.
	const stack = [];
	let pendingImport = false;
	// @namespace [prefix] <string|url>: the URI is an identifier
	// the browser never fetches, so it is not a load reference
	// (stage 1: prefix or URI next, stage 2: URI next).
	let pendingNamespace = 0;
	let index = 0;
	while (index < css.length) {
		const char = css[index];
		if (isWhitespace(char)) {
			index += 1;
			continue;
		}
		if (char === '/' && css[index + 1] === '*') {
			index = skipComment(index);
			continue;
		}
		if (char === '"' || char === "'") {
			const [value, next] = readString(index);
			index = next;
			if (pendingImport) add(value, '@import');
			else if (pendingNamespace !== 0) {
				// The @namespace URI string loads nothing.
			} else {
				// A string is an image candidate only when the
				// innermost enclosing function that takes strings
				// is an image function, looking through var()/attr()
				// fallbacks (image-set(var(--x, "evil.png") 1x)
				// loads the fallback when --x is unset). A string
				// inside a nested type()/format()/local() is a
				// MIME type or font name, not a candidate:
				// image-set(url(a.png) type("image/png") 1x) must
				// not be read as loading a file named image/png.
				for (let depth = stack.length - 1; depth >= 0; depth -= 1) {
					const frame = stack[depth];
					if (stringReferenceFunctions.has(frame)) {
						add(value, `${frame}()`);
						break;
					}
					if (frame !== 'var' && frame !== 'attr') break;
				}
			}
			pendingImport = false;
			pendingNamespace = 0;
			continue;
		}
		if (char === '@') {
			const [name, next] = readIdent(index + 1);
			index = next;
			pendingImport = name.toLowerCase() === 'import';
			pendingNamespace = name.toLowerCase() === 'namespace' ? 1 : 0;
			continue;
		}
		if (isIdentChar(char) || (char === '\\' && css[index + 1] != null && !isWhitespace(css[index + 1]))) {
			const [name, next] = readIdent(index);
			const lowerName = name.toLowerCase();
			if (css[next] === '(') {
				if (
					(lowerName === 'var' || lowerName === 'attr') &&
					stack.some((frame) => stringReferenceFunctions.has(frame))
				) {
					// image-set(var(--x) 1x) loads whatever string
					// --x holds, which may be defined in another
					// stylesheet or a style attribute this scan
					// cannot see; the candidate is unproven.
					add(`unproven:${lowerName}()`, `${stack.find((frame) => stringReferenceFunctions.has(frame))}()`);
				}
				if (lowerName === 'url') {
					const [value, afterUrl] = readUrlArgument(next + 1);
					index = afterUrl;
					if (pendingNamespace === 0) {
						if (pendingImport) add(value, '@import');
						add(value, 'url()');
					}
				} else {
					stack.push(lowerName);
					index = next + 1;
				}
			} else {
				if ((lowerName === 'url' || lowerName === 'image') && stack.includes('attr')) {
					// attr(data-bg url) / attr(data-bg type(<url>)) /
					// attr(data-bg type(<image>)) loads the element
					// attribute's value as an image, which this
					// stylesheet scan cannot prove local.
					add('unproven:attr()', 'attr()');
				}
				index = next;
			}
			pendingImport = false;
			// The first bare ident after @namespace is its prefix;
			// the URI (string/url) after it ends the statement.
			pendingNamespace =
				pendingNamespace === 1 && css[next] !== '(' && lowerName !== 'url' ? 2 : 0;
			continue;
		}
		if (char === '(') stack.push('');
		else if (char === ')') stack.pop();
		else if (char === ';' || char === '{' || char === '}') {
			stack.length = 0;
			pendingNamespace = 0;
		}
		if (!isWhitespace(char)) pendingImport = false;
		index += 1;
	}
	return references;
}

/**
 * Every load reference index.html makes outside its script
 * entries, as {reference, what, placeholder, integrity}: link
 * loads (stylesheet, preload, manifest, license...), media/
 * frame/form/navigation URL attributes on any element,
 * srcset candidates, style attribute and <style> references,
 * and the signed-in preload JSON the boot script consumes.
 * Placeholder references ({{STATIC_CDN_ENDPOINT}}...) are
 * returned with placeholder: true and only where the desktop
 * shell substitutes them (preconnect/icon links); everywhere
 * else a placeholder is an unproven reference. Fragment-only
 * references load nothing and are omitted. Template content
 * is fully inert and omitted; svg/math/noscript content is
 * checked like ordinary markup.
 */
function htmlLoadReferences(tags) {
	const references = [];
	const push = (reference, what, placeholderAllowed = false, integrity = null) => {
		if (reference == null) return;
		const trimmed = reference.replace(/[\t\r\n]/gu, '').trim();
		if (trimmed === '' || trimmed.startsWith('#')) return;
		// The shell substitutes {{STATIC_CDN_ENDPOINT}} with ''
		// and removes the exact media preconnect tag; a
		// placeholder is proven only in those forms. Anything
		// after the static placeholder must stay a plain local
		// path: {{STATIC_CDN_ENDPOINT}}//evil.example would
		// substitute into a protocol-relative external load.
		let placeholder = false;
		if (placeholderAllowed && trimmed === '{{MEDIA_ENDPOINT}}') placeholder = true;
		if (placeholderAllowed && trimmed.startsWith('{{STATIC_CDN_ENDPOINT}}')) {
			const remainder = trimmed.slice('{{STATIC_CDN_ENDPOINT}}'.length);
			placeholder =
				remainder === '' ||
				(/^\/[^/\\]/u.test(remainder) &&
					!remainder.includes('\\') &&
					!remainder.includes('{{') &&
					!remainder.split('/').some((segment) => segment === '..' || segment === '.'));
		}
		references.push({reference: trimmed, what, placeholder, integrity});
	};
	const pushCssReferences = (css, what) => {
		for (const {reference, what: kind} of cssReferences(css)) {
			push(reference, `${what} ${kind}`);
		}
	};
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		if (tag.name === 'link') {
			const relTokens = (tag.attrs.get('rel') ?? '').toLowerCase().split(/\s+/u).filter(Boolean);
			const href = tag.attrs.get('href') ?? '';
			if (relTokens.some((rel) => HTML_LINK_LOAD_RELS.has(rel))) {
				push(href, `link rel=${relTokens.join(' ')}`, false, tag.attrs.get('integrity') ?? null);
			} else if (relTokens.some((rel) => HTML_LINK_PLACEHOLDER_RELS.has(rel))) {
				push(href, `link rel=${relTokens.join(' ')}`, true);
			} else if (href !== '') {
				// An unrecognized rel still fetches in some engines;
				// it must resolve inside the proven tree too.
				push(href, `link rel=${relTokens.join(' ') || '(none)'}`, false, tag.attrs.get('integrity') ?? null);
			}
			if (tag.attrs.has('imagesrcset')) {
				for (const candidate of srcsetCandidates(tag.attrs.get('imagesrcset'))) {
					push(candidate, 'link imagesrcset');
				}
			}
		}
		const urlAttributes = new Set(HTML_URL_ATTRIBUTES.get(tag.name) ?? []);
		for (const attrName of HTML_GENERIC_URL_ATTRIBUTES) {
			if (tag.attrs.has(attrName)) urlAttributes.add(attrName);
		}
		// link href and script src are proven by their own
		// stricter paths (placeholder rels, entry hash).
		if (tag.name === 'link' || tag.name === 'base') urlAttributes.delete('href');
		if (tag.name === 'script') urlAttributes.delete('src');
		// SMIL can retarget a load-bearing attribute at runtime:
		// <animate attributeName="href" values="https://...">
		// inside a use/image/a is a load the static href hides,
		// and retargeting fill/style to a url() value is the
		// same load through a presentation attribute.
		if (tag.name === 'animate' || tag.name === 'set' || tag.name === 'animatecolor') {
			const attributeName = (tag.attrs.get('attributename') ?? '').trim().toLowerCase();
			for (const attrName of ['values', 'to', 'from', 'by']) {
				const value = tag.attrs.get(attrName);
				if (value == null) continue;
				if (HTML_GENERIC_URL_ATTRIBUTES.includes(attributeName)) {
					for (const candidate of value.split(';')) push(candidate, `${tag.name} ${attrName}`);
				} else if (attributeName === 'srcset' || attributeName === 'imagesrcset') {
					// SMIL can retarget srcset/imagesrcset exactly like
					// href: each semicolon-separated animation value is
					// a srcset candidate list the browser then loads.
					for (const candidateList of value.split(';')) {
						for (const candidate of srcsetCandidates(candidateList)) {
							push(candidate, `${tag.name} ${attrName}`);
						}
					}
				} else if (attributeName === 'ping') {
					for (const candidateList of value.split(';')) {
						for (const candidate of candidateList.split(/\s+/u)) {
							push(candidate, `${tag.name} ${attrName}`);
						}
					}
				} else if (attributeName === 'srcdoc' || /^on[a-z]+$/u.test(attributeName)) {
					// A srcdoc animation value is a whole document the
					// frame then runs, and an event-handler animation
					// value is script the static markup never shows;
					// neither is a proven local file.
					push(`unproven:smil-${attributeName}`, `${tag.name} ${attrName}`);
				} else if (
					attributeName === 'style' ||
					HTML_CSS_URL_ATTRIBUTES.includes(attributeName) ||
					(tag.name === 'animatecolor' && attributeName === '')
				) {
					for (const candidate of value.split(';')) {
						pushCssReferences(candidate, `${tag.name} ${attributeName}`);
					}
				}
			}
		}
		for (const attrName of HTML_CSS_URL_ATTRIBUTES) {
			if (tag.attrs.has(attrName)) pushCssReferences(tag.attrs.get(attrName), `${tag.name} ${attrName}`);
		}
		for (const attrName of urlAttributes) {
			if (tag.attrs.has(attrName)) push(tag.attrs.get(attrName), `${tag.name} ${attrName}`);
		}
		if (tag.name === 'param') {
			// <object><param name="movie" value="..."> is the
			// plugin-era load reference beside object data, and
			// codebase/filename/pluginurl carry the same load
			// under other names: any param named like a URL
			// attribute is a reference.
			const paramName = (tag.attrs.get('name') ?? '').trim().toLowerCase();
			if (
				HTML_GENERIC_URL_ATTRIBUTES.includes(paramName) ||
				['movie', 'url', 'filename', 'file'].includes(paramName)
			) {
				push(tag.attrs.get('value') ?? '', `param ${paramName}`);
			}
		}
		if (tag.attrs.has('srcset')) {
			for (const candidate of srcsetCandidates(tag.attrs.get('srcset'))) {
				push(candidate, `${tag.name} srcset`);
			}
		}
		if (tag.attrs.has('style')) pushCssReferences(tag.attrs.get('style'), `${tag.name} style`);
		if (tag.name === 'style' && tag.content != null) pushCssReferences(tag.content, 'style element');
		if (
			tag.name === 'script' &&
			scriptTypeEssence(tag.attrs) === 'application/json' &&
			tag.attrs.get('id') === 'fluxer-boot-app-preloads' &&
			tag.content != null
		) {
			let preloads = null;
			try {
				preloads = JSON.parse(tag.content);
			} catch {
				preloads = null;
			}
			if (!Array.isArray(preloads)) {
				references.push({
					reference: '',
					what: 'signed-in preload JSON (not a JSON array)',
					placeholder: false,
					integrity: null,
				});
			} else {
				for (const preload of preloads) {
					push(
						typeof preload?.href === 'string' ? preload.href : '',
						'signed-in preload href',
						false,
						typeof preload?.integrity === 'string' ? preload.integrity : null,
					);
				}
			}
		}
	}
	return references;
}

/**
 * Load references an XML document makes outside its elements:
 * the xml-stylesheet processing instruction (an XSLT/CSS load
 * the tag scan reads as a bogus comment, so a listed SVG/XML
 * document could pull a stylesheet from outside the proven
 * tree) and, in an XSLT stylesheet, literal document('...')
 * XPath loads. PI pseudo-attribute values are entity-decoded
 * like attribute values; a PI inside a comment or CDATA
 * section is text, not a load.
 */
function xmlStylesheetReferences(text) {
	const references = [];
	const visible = text
		.replace(/<!--[\s\S]*?-->/gu, '')
		.replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '');
	for (const match of visible.matchAll(/<\?xml-stylesheet(?=[\t\n\f\r ])([\s\S]*?)\?>/gu)) {
		// Every href pseudo-attribute is a candidate load:
		// with a duplicated href, which one an XML parser
		// honours is parser-defined, so proving only the
		// first would let a second, external href ship
		// unproven behind a listed local one.
		for (const href of match[1].matchAll(
			/(?:^|[\t\n\f\r ])href[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)')/gu,
		)) {
			references.push({
				reference: decodeHtmlEntities(href[1] ?? href[2]),
				what: 'xml-stylesheet href',
				placeholder: false,
				integrity: null,
			});
		}
	}
	return references;
}

function xsltDocumentReferences(tags) {
	const references = [];
	for (const tag of tags) {
		if (tag.fullyInert) continue;
		for (const [attrName, attrValue] of tag.attrs) {
			for (const match of attrValue.matchAll(/\bdocument[\t\n\f\r ]*\([\t\n\f\r ]*/gu)) {
				const rest = attrValue.slice(match.index + match[0].length);
				const literal = /^(['"])([^'"]*)\1/u.exec(rest);
				// Only a literal first argument names a file this
				// proof can resolve and hash-check. A computed
				// argument (document(concat(...)), document($uri),
				// document(//uri)) loads whatever the expression
				// yields at runtime, outside the proven tree by
				// construction, so it is an unproven reference.
				references.push({
					reference: literal == null ? 'unproven:document()' : literal[2],
					what: `${tag.name} ${attrName} document()`,
					placeholder: false,
					integrity: null,
				});
			}
		}
	}
	return references;
}

/**
 * A reference that loads its target as a document (navigation,
 * embedding, SMIL retarget, plugin param, xml-stylesheet PI,
 * XSLT include/import/document()): the target's script runs,
 * unlike an image context. xsl:include/import hrefs are
 * stylesheet code loads exactly like the PI target.
 */
function isDocumentContextWhat(what) {
	return /^(?:object|embed|iframe|frame|a|area|form|button|isindex|animate|set|animatecolor|param|xml-stylesheet|xsl:include|xsl:import)\b|^input formaction\b|document\(\)$/u.test(
		what,
	);
}

/**
 * Content sniff for a markup document hiding behind a
 * non-document name (evil.txt, no extension): an object/a
 * navigation to it is served/sniffed as the SVG/HTML/XSLT
 * document it is, script and all, whatever the extension
 * claims. Gzip bytes are a compressed SVG (svgz) whose inner
 * references no scan here can read. Returns 'markup',
 * 'gzip' or null. Content may be a string (build stages) or
 * a Buffer (packaged stages); a .svgz name is gzip by
 * definition even when the bytes arrived as decoded text.
 */
function markupDocumentKind(relative, content) {
	if (/\.svgz$/iu.test(relative)) return 'gzip';
	let head;
	if (typeof content === 'string') {
		head = content.slice(0, 512);
	} else if (content != null && typeof content.subarray === 'function') {
		if (content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b) return 'gzip';
		head = content.subarray(0, 512).toString('utf8');
	} else {
		return null;
	}
	const trimmed = head.replace(/^\uFEFF/u, '').replace(/^[\t\n\f\r ]+/u, '');
	return /^(?:<\?xml[\t\n\f\r ]|<!doctype[\t\n\f\r ]+html[\t\n\f\r >]|<(?:svg|html|math|xsl:stylesheet|xsl:transform)(?=[\t\n\f\r />]))/iu.test(
		trimmed,
	)
		? 'markup'
		: null;
}

/**
 * The only renderer paths the prune/packaging stages may
 * delete from a proven tree (tools/ci classify_renderer_files:
 * on-demand module assets under assets/<module>/<file> and
 * source maps). A listed file missing outside this allowlist
 * is a dropped asset, never a prune; a removed file outside
 * it breaks the prune subset proof.
 */
function isPruneAllowlistedRendererPath(relative) {
	if (/\.map$/iu.test(relative)) return true;
	const match = /^assets\/([a-z][a-z0-9_]{0,63})\/([^/]+)$/u.exec(relative);
	return match != null && match[1] !== 'assets' && match[1] !== 'fluxer_renderer';
}

/**
 * The module-map set proof, identical in the three
 * implementations: module-map.json lists every file in the
 * renderer tree except itself (its own hash cannot list
 * itself) with a matching sha256 — index.html, version.json,
 * wasm, fonts, images and JSON included, not only js/css —
 * and every listed file is present, except prune-allowlisted
 * paths when the caller proves a pruned/packaged tree.
 * Counter relations are asserted, not assumed:
 * verified == present - 1 (module-map itself) and
 * listed == verified + prunedMissing. Returns
 * {problem, verifiedAssetCount, listedAssetCount,
 * prunedMissingAssets}; problem is a named reason or null.
 */
function rendererAssetSetProof(presentHashes, moduleMapAssets, {allowPrunedModuleAssets = false} = {}) {
	const listedPaths = Object.keys(moduleMapAssets);
	const prunedMissingAssets = [];
	let verifiedAssetCount = 0;
	const fail = (problem) => ({
		problem,
		verifiedAssetCount,
		listedAssetCount: listedPaths.length,
		prunedMissingAssets,
	});
	if (moduleMapAssets['module-map.json'] != null) {
		return fail('module-map.json lists itself in assets (its own sha256 cannot be proven from inside itself)');
	}
	for (const [relative, hash] of presentHashes) {
		if (relative === 'module-map.json') continue;
		const listed = moduleMapAssets[relative];
		if (listed == null) {
			return fail(`asset ${relative} is not listed in module-map.json with a matching sha256 (unproven file beside the proven tree)`);
		}
		if (listed !== hash) {
			return fail(`asset ${relative} sha256 does not match module-map.json (stale or swapped file from another build)`);
		}
		verifiedAssetCount += 1;
	}
	for (const relative of listedPaths) {
		if (presentHashes.has(relative)) continue;
		if (allowPrunedModuleAssets && isPruneAllowlistedRendererPath(relative)) {
			prunedMissingAssets.push(relative);
			continue;
		}
		return fail(
			`module-map.json lists ${relative} but the file is missing ` +
				(allowPrunedModuleAssets
					? 'and it is outside the prune allowlist (assets/<module>/<file> and *.map only)'
					: '(listed assets must all be present; only a pruned tree may omit prune-allowlisted paths)'),
		);
	}
	const presentCount = presentHashes.size;
	if (
		verifiedAssetCount !== presentCount - 1 ||
		listedPaths.length !== verifiedAssetCount + prunedMissingAssets.length
	) {
		return fail(
			`renderer proof counters disagree: ${presentCount} files present, ` +
				`${verifiedAssetCount} sha256-verified assets, ${listedPaths.length} listed assets, ` +
				`${prunedMissingAssets.length} prune-allowlisted missing`,
		);
	}
	return {problem: null, verifiedAssetCount, listedAssetCount: listedPaths.length, prunedMissingAssets};
}

/**
 * build.sourceSha is the commit anchor that tells two
 * same-version (especially "dev") renderers apart: the
 * generation stamp must be a full commit SHA and must equal
 * the caller's expected commit exactly. A missing stamp or a
 * missing anchor is a named failure, never a skipped check.
 * Returns a problem string or null.
 */
function rendererSourceShaProblem(build, expectedSourceSha) {
	if (typeof expectedSourceSha !== 'string' || !/^[0-9a-f]{40}$/u.test(expectedSourceSha)) {
		return 'RendererSourceShaAnchorMissingError: cannot be proven without an expectedSourceSha anchor (the full commit SHA the renderer was built from)';
	}
	const stamped = build?.sourceSha;
	if (typeof stamped !== 'string' || !/^[0-9a-f]{40}$/u.test(stamped)) {
		return 'RendererSourceShaMissingError: module-map.json build.sourceSha is missing or not a full commit SHA (a dev renderer without it cannot be told from another dev build)';
	}
	if (stamped !== expectedSourceSha) {
		return `RendererSourceShaMismatchError: module-map.json build.sourceSha ${stamped} does not match the expected commit ${expectedSourceSha}`;
	}
	return null;
}

/**
 * Untransformed lingui macro guard: @lingui/core/macro is a
 * compile-time transform; when the SWC plugin does not run
 * (observed on the windows-11-arm CI runner, 2026.1216.69:
 * every other proof passed and the renderer then rejected at
 * import with the macro runtime error), the bundle carries the
 * macro stub, whose only job is throwing "being executed
 * outside the context of compilation" on first evaluation.
 * That stub text in a shipped .js file is therefore proof the
 * macro transform was missing for that build, however
 * internally consistent module-map.json is. Source maps are
 * excluded: sourcesContent legitimately quotes macro imports.
 * Returns a problem string or null.
 */
const UNTRANSFORMED_MACRO_MARKERS = Object.freeze([
	'being executed outside the context of compilation',
	'@lingui/core/macro',
]);
function untransformedMacroProblem(relative, content) {
	if (!relative.toLowerCase().endsWith('.js')) return null;
	const text = content.toString('utf8');
	for (const marker of UNTRANSFORMED_MACRO_MARKERS) {
		if (text.includes(marker)) {
			return (
				`RendererUntransformedMacroError: ${relative} carries ${JSON.stringify(marker)}, ` +
				'the untransformed @lingui/core/macro runtime stub; the lingui SWC macro transform ' +
				'did not run for this build, so the renderer would reject at import. ' +
				'Rebuild the renderer where the macro transform runs (shared x64 renderer) instead of shipping it.'
			);
		}
	}
	return null;
}

/**
 * The version anchor must be a plain version token: whitespace,
 * path separators and control characters can never equal a
 * stamped renderer version and would smuggle a path into
 * artifact names and metadata.
 */
function rendererVersionAnchorProblem(expectedVersion) {
	if (typeof expectedVersion !== 'string' || expectedVersion === '') return 'missing';
	if (/[\s/\\:\u0000-\u001f]/u.test(expectedVersion) || expectedVersion === '.' || expectedVersion === '..') {
		return 'not a plain version token';
	}
	return null;
}

/**
 * Proof that a renderer directory is the desktop renderer, from
 * the actual files (never from the caller's intent):
 * - index.html / assets / version.json / module-map.json exist
 *   with the right types and non-empty content (an empty file or
 *   a directory named index.html is not a renderer);
 * - no sw.js / sw.js.map anywhere in the tree;
 * - index.html carries the desktop boot-state meta and not the
 *   web app-shell meta, and references at least one local
 *   assets/*.js entry that exists, is non-empty, and whose
 *   sha256 matches module-map.json (the entry the desktop build
 *   emitted, not a swapped-in script);
 * - module-map.json records build.desktopRenderer === true on
 *   the stable channel and its build version equals
 *   version.json, tying the proof files to one build;
 * - that version equals expectedVersion, the external anchor
 *   (expectedRendererVersion: BUILD_VERSION, or "dev" without
 *   it). Internal agreement alone would accept a previous
 *   release's renderer reused by --use-shared-renderer;
 * - every js/css file present anywhere is listed in
 *   module-map.json with a matching sha256, and every listed
 *   file present (any type) matches, so a mixed tree (new
 *   proof files, stale or swapped chunk/wasm/index) fails
 *   too. The converse is not required: prune/packaging
 *   legitimately delete listed files the map still lists;
 * - index.html load references (script/link/frame, any
 *   attribute form, comments excluded) resolve to proven
 *   local files, with no <base> redirect or meta refresh;
 * - no service worker at any depth or case, no backslash or
 *   dot-segment paths, and no case-only duplicate paths
 *   (Windows layout collisions).
 * Returns a proof carrying a whole-tree digest so a later stage
 * can prove the shipped tree is the verified tree
 * (assertRendererProofUnchanged). Every path that ships a
 * renderer runs this with the anchor: the copy path on source
 * and destination, and --use-shared-renderer on the prebuilt
 * dist/renderer it reuses, again after clean/prune and once
 * more before the build reports success.
 */
export function verifyRendererDist(
	rendererDir = RENDERER_DIST_DIR,
	{expectedVersion, expectedSourceSha, allowPrunedModuleAssets = false} = {},
) {
	// The anchor is mandatory, not optional: omitting it used to
	// skip the version check entirely, so any internally
	// consistent stale renderer passed. Fail by name instead.
	if (rendererVersionAnchorProblem(expectedVersion) != null) {
		// Whitespace in the anchor (BUILD_VERSION=" 1.2.3") can
		// never equal a stamped version; name it as a missing
		// anchor instead of a mysterious version mismatch.
		throw new RendererVersionAnchorMissingError(rendererDir);
	}
	let rootStat;
	try {
		rootStat = fs.lstatSync(rendererDir);
	} catch {
		throw new RendererOutputIncompleteError(rendererDir, [...REQUIRED_RENDERER_ENTRIES]);
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new RendererOutputIncompleteError(rendererDir, ['renderer directory (real directory, not a symlink or file)']);
	}
	const realRoot = fs.realpathSync.native(rendererDir);
	const missing = [];
	for (const entry of REQUIRED_RENDERER_ENTRIES) {
		const entryPath = path.join(rendererDir, entry);
		let stat;
		try {
			stat = fs.lstatSync(entryPath);
		} catch {
			missing.push(entry);
			continue;
		}
		if (stat.isSymbolicLink()) {
			missing.push(`${entry} (symlink entries are not allowed)`);
		} else if (entry === 'assets' ? !stat.isDirectory() : !stat.isFile() || stat.size === 0) {
			missing.push(`${entry} (${entry === 'assets' ? 'directory' : 'non-empty file'} required)`);
		}
	}
	if (missing.length > 0) {
		throw new RendererOutputIncompleteError(rendererDir, missing);
	}
	// Whole-tree walk: digest every file, reject symlinks (their
	// target can change after verification) and any service
	// worker entry at any depth.
	const fileHashes = new Map();
	const fileSizes = new Map();
	const serviceWorkers = [];
	const proofContents = new Map();
	const allPaths = [];
	const pending = [rendererDir];
	while (pending.length > 0) {
		const dir = pending.pop();
		const entries = fs
			.readdirSync(dir, {withFileTypes: true})
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);
			const relative = rendererRelativePath(rendererDir, entryPath);
			if (entry.isSymbolicLink()) {
				throw new RendererOutputIncompleteError(rendererDir, [`${relative} (symlink entries are not allowed)`]);
			}
			allPaths.push(relative);
			const pathProblem = rendererPathProblem(relative);
			if (pathProblem != null) {
				throw new RendererNotDesktopError(
					rendererDir,
					`renderer entry ${JSON.stringify(relative)} has a ${pathProblem} (layout would change on Windows)`,
				);
			}
			if (FORBIDDEN_RENDERER_ENTRIES.includes(entry.name.toLowerCase())) {
				serviceWorkers.push(relative);
			}
			if (entry.isDirectory()) {
				pending.push(entryPath);
			} else if (entry.isFile()) {
				if (fs.lstatSync(entryPath).nlink > 1) {
					throw new RendererOutputIncompleteError(rendererDir, [
						`${relative} (hardlink entries are not allowed: the other link could change the proven bytes)`,
					]);
				}
				const content = fs.readFileSync(entryPath);
				const macroProblem = untransformedMacroProblem(relative, content);
				if (macroProblem != null) {
					throw new RendererNotDesktopError(rendererDir, macroProblem);
				}
				const hash = sha256Hex(content);
				fileHashes.set(relative, hash);
				fileSizes.set(relative, content.length);
				if (relative === 'index.html' || relative === 'version.json' || relative === 'module-map.json') {
					proofContents.set(relative, content.toString('utf8'));
				}
			} else {
				throw new RendererOutputIncompleteError(rendererDir, [`${relative} (not a regular file or directory)`]);
			}
		}
	}
	if (serviceWorkers.length > 0) {
		throw new RendererServiceWorkerPresentError(serviceWorkers.sort(), rendererDir);
	}
	const caseDuplicate = rendererCaseDuplicate(allPaths);
	if (caseDuplicate != null) {
		throw new RendererNotDesktopError(
			rendererDir,
			`renderer entries ${caseDuplicate[0]} and ${caseDuplicate[1]} differ only by case (they collide on Windows/macOS filesystems)`,
		);
	}
	const indexHtml = proofContents.get('index.html') ?? '';
	const indexTags = scanHtmlTags(indexHtml);
	for (const problem of [...rendererHtmlProblems(indexTags), ...shellIndexFormProblems(indexTags)]) {
		throw new RendererNotDesktopError(rendererDir, problem);
	}
	const metaTags = indexTags.filter((tag) => tag.name === 'meta' && !tag.fullyInert).map((tag) => tag.attrs);
	const hasMeta = (name) => metaTags.some((attrs) => attrs.get('name')?.trim().toLowerCase() === name);
	if (metaTags.some((attrs) => attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh')) {
		throw new RendererNotDesktopError(rendererDir, 'index.html carries a meta refresh redirect');
	}
	for (const attrs of indexTags.filter((tag) => tag.name === 'base' && !tag.fullyInert).map((tag) => tag.attrs)) {
		const href = attrs.get('href') ?? '';
		if (!['', '/', './', '#'].includes(href)) {
			throw new RendererNotDesktopError(
				rendererDir,
				`index.html <base href=${JSON.stringify(href)}> would redirect relative asset loads`,
			);
		}
	}
	if (hasMeta(WEB_RENDERER_META_NAME)) {
		throw new RendererNotDesktopError(rendererDir, `index.html carries the web app-shell meta "${WEB_RENDERER_META_NAME}"`);
	}
	const bootMetaProblem = desktopBootMetaProblem(indexTags, indexHtml);
	if (bootMetaProblem != null) {
		throw new RendererNotDesktopError(rendererDir, bootMetaProblem);
	}
	let version;
	try {
		version = JSON.parse(proofContents.get('version.json') ?? '').version;
	} catch {
		version = undefined;
	}
	if (typeof version !== 'string' || version === '') {
		throw new RendererNotDesktopError(rendererDir, 'version.json does not carry a non-empty version string');
	}
	let moduleMap;
	try {
		moduleMap = JSON.parse(proofContents.get('module-map.json') ?? '');
	} catch {
		moduleMap = null;
	}
	if (moduleMap == null || typeof moduleMap !== 'object' || Array.isArray(moduleMap)) {
		throw new RendererNotDesktopError(rendererDir, 'module-map.json is not a JSON object');
	}
	if (moduleMap.build?.desktopRenderer !== true) {
		throw new RendererNotDesktopError(rendererDir, 'module-map.json does not record build.desktopRenderer=true');
	}
	if (moduleMap.build?.channel !== 'stable') {
		throw new RendererNotDesktopError(
			rendererDir,
			`module-map.json build channel is ${JSON.stringify(moduleMap.build?.channel)}, not "stable"`,
		);
	}
	if (moduleMap.build?.version !== version) {
		throw new RendererNotDesktopError(
			rendererDir,
			`module-map.json build version ${JSON.stringify(moduleMap.build?.version)} does not match version.json ${JSON.stringify(version)} (proof files from different builds)`,
		);
	}
	if (version !== expectedVersion) {
		throw new RendererVersionMismatchError(rendererDir, version, expectedVersion);
	}
	const sourceShaProblem = rendererSourceShaProblem(moduleMap.build, expectedSourceSha);
	if (sourceShaProblem != null) {
		throw new RendererNotDesktopError(rendererDir, sourceShaProblem);
	}
	const moduleMapAssets =
		moduleMap.assets != null && typeof moduleMap.assets === 'object' && !Array.isArray(moduleMap.assets)
			? moduleMap.assets
			: {};
	for (const assetPath of Object.keys(moduleMapAssets)) {
		const problem = rendererPathProblem(assetPath);
		if (problem != null || assetPath.startsWith('/')) {
			throw new RendererNotDesktopError(
				rendererDir,
				`module-map.json asset key ${JSON.stringify(assetPath)} has a ${problem ?? 'absolute path'}`,
			);
		}
	}
	const assetCaseDuplicate = rendererCaseDuplicate(Object.keys(moduleMapAssets));
	if (assetCaseDuplicate != null) {
		throw new RendererNotDesktopError(
			rendererDir,
			`module-map.json asset keys ${assetCaseDuplicate[0]} and ${assetCaseDuplicate[1]} differ only by case`,
		);
	}
	for (const [assetPath, assetHash] of Object.entries(moduleMapAssets)) {
		if (typeof assetHash !== 'string' || !/^[0-9a-f]{64}$/u.test(assetHash)) {
			throw new RendererNotDesktopError(
				rendererDir,
				`module-map.json asset ${assetPath} does not carry a sha256 hash`,
			);
		}
	}
	if (moduleMap.modules != null) {
		if (typeof moduleMap.modules !== 'object' || Array.isArray(moduleMap.modules)) {
			throw new RendererNotDesktopError(rendererDir, 'module-map.json modules is not an object');
		}
		for (const [moduleName, moduleEntry] of Object.entries(moduleMap.modules)) {
			const moduleFiles = moduleEntry?.files;
			if (moduleFiles == null) continue;
			if (!Array.isArray(moduleFiles) || moduleFiles.some((file) => typeof file !== 'string' || moduleMapAssets[file] == null)) {
				throw new RendererNotDesktopError(
					rendererDir,
					`module-map.json module ${moduleName} lists files outside its hashed assets`,
				);
			}
		}
		if (moduleMap.packages != null) {
			if (typeof moduleMap.packages !== 'object' || Array.isArray(moduleMap.packages)) {
				throw new RendererNotDesktopError(rendererDir, 'module-map.json packages is not an object');
			}
			for (const [packageName, moduleName] of Object.entries(moduleMap.packages)) {
				if (typeof moduleName !== 'string' || moduleMap.modules[moduleName] == null) {
					throw new RendererNotDesktopError(
						rendererDir,
						`module-map.json package ${packageName} points at a missing module`,
					);
				}
			}
		}
	}
	const scriptTags = indexTags.filter((tag) => tag.name === 'script' && tag.attrs.has('src') && !tag.fullyInert);
	const scriptSources = scriptTags.map((tag) => tag.attrs.get('src'));
	if (scriptSources.length === 0) {
		throw new RendererNotDesktopError(rendererDir, 'index.html references no script entry');
	}
	const entryScripts = [];
	for (const tag of scriptTags) {
		const source = tag.attrs.get('src');
		const relative = localReferencePath(source);
		if (relative == null || !relative.startsWith('assets/') || !relative.endsWith('.js')) {
			throw new RendererNotDesktopError(
				rendererDir,
				`index.html script entry ${JSON.stringify(source)} is not a local assets/*.js file`,
			);
		}
		if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
			throw new RendererOutputIncompleteError(rendererDir, [`${relative} (script entry referenced by index.html)`]);
		}
		if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
			throw new RendererNotDesktopError(
				rendererDir,
				`script entry ${relative} sha256 does not match module-map.json (swapped or stale entry)`,
			);
		}
		const scriptIntegrityProblem = integrityProblem(
			tag.attrs.has('integrity') ? fs.readFileSync(path.join(rendererDir, ...relative.split('/'))) : Buffer.alloc(0),
			tag.attrs.get('integrity') ?? null,
		);
		if (scriptIntegrityProblem != null) {
			throw new RendererNotDesktopError(rendererDir, `script entry ${relative} ${scriptIntegrityProblem}`);
		}
		if (isExecutableScriptTag(tag) && !tag.proofInert) entryScripts.push(relative);
	}
	// Load-bearing link/frame references must resolve to proven
	// local files too: an external stylesheet/modulepreload or
	// a missing font preload is a renderer that loads code or
	// style from outside the proven tree (or not at all).
	if (entryScripts.length === 0) {
		throw new RendererNotDesktopError(rendererDir, 'index.html references no executable script entry');
	}
	const linkedAssets = [];
	const checkLocalReference = (reference, what, integrity = null) => {
		if (isInertDataReference(reference, what)) return;
		const relative = localReferencePath(reference);
		if (relative == null) {
			throw new RendererNotDesktopError(
				rendererDir,
				`index.html ${what} ${JSON.stringify(reference)} is not a local renderer file`,
			);
		}
		if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
			throw new RendererOutputIncompleteError(rendererDir, [`${relative} (${what} referenced by index.html)`]);
		}
		if (moduleMapAssets[relative] == null) {
			throw new RendererNotDesktopError(
				rendererDir,
				`${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target)`,
			);
		}
		if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
			throw new RendererNotDesktopError(
				rendererDir,
				`${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`,
			);
		}
		if (isDocumentContextWhat(what)) {
			const kind = markupDocumentKind(
				relative,
				fs.readFileSync(path.join(rendererDir, ...relative.split('/'))).subarray(0, 512),
			);
			if (kind === 'gzip') {
				throw new RendererNotDesktopError(
					rendererDir,
					`${what} ${relative} is a compressed SVG document whose inner references cannot be proven`,
				);
			}
		}
		const referenceIntegrityProblem = integrityProblem(
			integrity == null || integrity.trim() === ''
				? Buffer.alloc(0)
				: fs.readFileSync(path.join(rendererDir, ...relative.split('/'))),
			integrity,
		);
		if (referenceIntegrityProblem != null) {
			throw new RendererNotDesktopError(rendererDir, `${what} ${relative} ${referenceIntegrityProblem}`);
		}
		linkedAssets.push(relative);
	};
	for (const {reference, what, placeholder, integrity} of htmlLoadReferences(indexTags)) {
		if (placeholder) continue;
		checkLocalReference(reference, what, integrity);
	}
	// A listed extra HTML document is proven bytes, but its own
	// load references are not: an external script inside it
	// loads outside the proven tree exactly like one in
	// index.html, and its relative references resolve against
	// its own directory, not the renderer root. An SVG/XML/XSLT
	// document is the same hole one type over: listed bytes
	// whose <image>/<script href>/style references,
	// xml-stylesheet PI or document() loads were never scanned
	// (in an object/iframe document context its script runs).
	// HTML structural problems stay HTML-only: a listed SVG's
	// inline script/handlers are proven code like a listed
	// chunk, and an unlisted icon's are inert in image context;
	// only its load references must stay inside the tree.
	for (const extraRelative of fileHashes.keys()) {
		if (extraRelative === 'index.html') continue;
		const extraIsHtml = /\.(?:html?|xhtml|shtml)$/iu.test(extraRelative);
		const extraIsXml = /\.(?:svg|xml|xsl|xslt)$/iu.test(extraRelative);
		// A markup document behind a non-document name
		// (doc.txt, no extension) is scanned like the
		// SVG/XML/XSLT document it is: listing proves its
		// bytes, not its own load references.
		const extraHead = fs
			.readFileSync(path.join(rendererDir, ...extraRelative.split('/')))
			.subarray(0, 512);
		const extraIsMarkup = markupDocumentKind(extraRelative, extraHead) === 'markup';
		if (!extraIsHtml && !extraIsXml && !extraIsMarkup) continue;
		const extraContent = fs.readFileSync(path.join(rendererDir, ...extraRelative.split('/')), 'utf8');
		const extraTags = scanHtmlTags(extraContent);
		for (const problem of extraIsHtml ? rendererHtmlProblems(extraTags) : []) {
			throw new RendererNotDesktopError(rendererDir, `${extraRelative}: ${problem}`);
		}
		for (const tag of extraTags) {
			if (tag.fullyInert) continue;
			if (
				tag.name === 'meta' &&
				tag.attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh'
			) {
				throw new RendererNotDesktopError(rendererDir, `${extraRelative} carries a meta refresh redirect`);
			}
			if (tag.name === 'base' && !['', '/', './', '#'].includes(tag.attrs.get('href') ?? '')) {
				throw new RendererNotDesktopError(rendererDir, `${extraRelative} <base> would redirect relative asset loads`);
			}
		}
		// htmlLoadReferences leaves script src to the entry proof;
		// an extra document's script entries are references too.
		const extraReferences = [
			...htmlLoadReferences(extraTags),
			...extraTags
				.filter((tag) => tag.name === 'script' && !tag.fullyInert && (tag.attrs.get('src') ?? '') !== '')
				.map((tag) => ({
					reference: tag.attrs.get('src'),
					what: 'script src',
					placeholder: false,
					integrity: tag.attrs.get('integrity') ?? null,
				})),
			...(extraIsXml || extraIsMarkup || /\.xhtml$/iu.test(extraRelative)
				? xmlStylesheetReferences(extraContent)
				: []),
			...(extraIsXml || extraIsMarkup || /\.xhtml$/iu.test(extraRelative)
				? xsltDocumentReferences(extraTags)
				: []),
		];
		for (const {reference, what, placeholder, integrity} of extraReferences) {
			if (placeholder) {
				throw new RendererNotDesktopError(rendererDir, `${extraRelative} ${what} carries a shell placeholder only index.html substitutes`);
			}
			if (isInertDataReference(reference, what)) continue;
			// resolveCssReference treats data: SVG as inert CSS
			// image context; in a document context it is not.
			const relative = /^data:/iu.test(reference.trim())
				? null
				: resolveCssReference(reference, extraRelative);
			if (relative === '') continue;
			if (relative == null) {
				throw new RendererNotDesktopError(rendererDir, `${extraRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file`);
			}
			if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
				throw new RendererOutputIncompleteError(rendererDir, [`${relative} (${what} referenced by ${extraRelative})`]);
			}
			if (moduleMapAssets[relative] == null) {
				throw new RendererNotDesktopError(rendererDir, `${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target)`);
			}
			if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
				throw new RendererNotDesktopError(rendererDir, `${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`);
			}
			if (
				isDocumentContextWhat(what) &&
				markupDocumentKind(
					relative,
					fs.readFileSync(path.join(rendererDir, ...relative.split('/'))).subarray(0, 512),
				) === 'gzip'
			) {
				throw new RendererNotDesktopError(rendererDir, `${what} ${relative} is a compressed SVG document whose inner references cannot be proven`);
			}
			const extraIntegrityProblem = integrityProblem(
				integrity == null || integrity.trim() === ''
					? Buffer.alloc(0)
					: fs.readFileSync(path.join(rendererDir, ...relative.split('/'))),
				integrity,
			);
			if (extraIntegrityProblem != null) {
				throw new RendererNotDesktopError(rendererDir, `${what} ${relative} ${extraIntegrityProblem}`);
			}
			linkedAssets.push(relative);
		}
	}
	// The linked stylesheets' own reference closure: an
	// @import/url() inside a proven CSS file loads outside the
	// tree exactly like one in index.html style.
	let cssReferenceCount = 0;
	for (const cssRelative of fileHashes.keys()) {
		if (!/\.css$/iu.test(cssRelative)) continue;
		const cssContent = fs.readFileSync(path.join(rendererDir, ...cssRelative.split('/')), 'utf8');
		for (const {reference, what} of cssReferences(cssContent)) {
			const relative = resolveCssReference(reference, cssRelative);
			if (relative === '') continue;
			cssReferenceCount += 1;
			if (relative == null) {
				throw new RendererNotDesktopError(
					rendererDir,
					`${cssRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file`,
				);
			}
			if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
				throw new RendererOutputIncompleteError(rendererDir, [
					`${relative} (${what} referenced by ${cssRelative})`,
				]);
			}
			if (moduleMapAssets[relative] == null) {
				throw new RendererNotDesktopError(
					rendererDir,
					`${cssRelative} ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven CSS reference target)`,
				);
			}
			if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
				throw new RendererNotDesktopError(
					rendererDir,
					`${cssRelative} ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`,
				);
			}
			linkedAssets.push(relative);
		}
	}
	// Set proof: module-map.json lists every file except
	// itself with a matching sha256 and every listed file is
	// present (prune-allowlisted paths only on a pruned tree).
	// Unlisted wasm/font/image/JSON/index bytes and listed
	// files dropped outside the prune allowlist fail here.
	const setProof = rendererAssetSetProof(fileHashes, moduleMapAssets, {allowPrunedModuleAssets});
	if (setProof.problem != null) {
		throw new RendererNotDesktopError(rendererDir, setProof.problem);
	}
	const verifiedAssetCount = setProof.verifiedAssetCount;
	for (const relative of [...entryScripts, ...linkedAssets]) {
		if (moduleMapAssets[relative] == null) {
			throw new RendererNotDesktopError(
				rendererDir,
				`renderer proof counters disagree: entry/linked asset ${relative} is not a listed asset`,
			);
		}
	}
	// One digest definition across build:desktop, this build and
	// packaging: sorted renderer-relative paths with size and
	// sha256 per file. digestWithoutSourceMaps is the same proof
	// over the files electron-builder/package-portable keep
	// (they strip *.map), so beforePack/afterPack and
	// input/stage/ZIP digests can be compared across stages.
	const digest = createHash('sha256');
	const digestWithoutSourceMaps = createHash('sha256');
	for (const relative of [...fileHashes.keys()].sort()) {
		const line = `${relative}\0${fileSizes.get(relative)}\0${fileHashes.get(relative)}\0`;
		digest.update(line);
		if (!relative.endsWith('.map')) digestWithoutSourceMaps.update(line);
	}
	return Object.freeze({
		rendererDir: realRoot,
		version,
		sourceSha: moduleMap.build.sourceSha,
		listedAssetCount: setProof.listedAssetCount,
		prunedMissingCount: setProof.prunedMissingAssets.length,
		prunedMissingAssets: Object.freeze([...setProof.prunedMissingAssets]),
		digest: digest.digest('hex'),
		digestWithoutSourceMaps: digestWithoutSourceMaps.digest('hex'),
		fileCount: fileHashes.size,
		verifiedAssetCount,
		cssReferenceCount,
		fileHashes: Object.freeze(Object.fromEntries(fileHashes)),
		linkedAssets: Object.freeze(linkedAssets),
		entryScripts: Object.freeze(entryScripts),
	});
}

/**
 * Re-verify and require the exact tree an earlier proof
 * covered. Closes the verify-then-swap window between the
 * shared-renderer check, clean/prune, and the end of the build.
 */
/**
 * Prune may only delete on-demand module files: every file
 * that remains must be byte-identical to the pre-prune proof.
 * Re-proving the pruned tree alone would accept a prune step
 * that rewrote the entry and module-map together.
 */
export function assertRendererProofPrunedOnly(before, after, label = 'renderer prune') {
	const changed = Object.entries(after.fileHashes).filter(
		([relative, hash]) => before.fileHashes[relative] !== hash,
	);
	const removed = Object.keys(before.fileHashes).filter(
		(relative) => after.fileHashes[relative] == null,
	);
	// Prune allowlist subset: every removed path must be an
	// on-demand module asset or a source map; deleting
	// anything else (entry, index, a listed font) is a
	// dropped asset wearing prune's clothes.
	const outsideAllowlist = removed.filter((relative) => !isPruneAllowlistedRendererPath(relative));
	if (
		after.version !== before.version ||
		after.sourceSha !== before.sourceSha ||
		changed.length > 0 ||
		outsideAllowlist.length > 0 ||
		removed.length !== before.fileCount - after.fileCount ||
		after.prunedMissingCount !== removed.length
	) {
		throw new RendererChangedAfterVerificationError(
			before.rendererDir,
			`${label}: prune must only delete prune-allowlisted files (assets/<module>/<file>, *.map), but ` +
				`${changed.length} remaining file(s) changed or were added ` +
				`(${changed.slice(0, 5).map(([relative]) => relative).join(', ')}), ` +
				`${outsideAllowlist.length} removed file(s) are outside the prune allowlist ` +
				`(${outsideAllowlist.slice(0, 5).join(', ')}), version ${before.version} -> ${after.version}, ` +
				`sourceSha ${before.sourceSha} -> ${after.sourceSha}, removed ${removed.length} vs ` +
				`fileCount delta ${before.fileCount - after.fileCount} vs prunedMissing ${after.prunedMissingCount}`,
		);
	}
	return Object.freeze({
		removedFileCount: removed.length,
		remainingFileCount: after.fileCount,
	});
}

export function assertRendererProofUnchanged(proof, label = 'renderer') {
	let current;
	try {
		current = verifyRendererDist(proof.rendererDir, {
			expectedVersion: proof.version,
			expectedSourceSha: proof.sourceSha,
			allowPrunedModuleAssets: (proof.prunedMissingCount ?? 0) > 0,
		});
	} catch (error) {
		if (error instanceof RendererVersionMismatchError) throw error;
		// A tree that no longer proves at all (unlisted file
		// added, listed file swapped) is a changed tree.
		throw new RendererChangedAfterVerificationError(
			proof.rendererDir,
			`${label}: verified digest ${proof.digest} (version ${proof.version}), now unproven: ${error.message}`,
		);
	}
	if (
		current.digest !== proof.digest ||
		current.version !== proof.version ||
		current.sourceSha !== proof.sourceSha
	) {
		throw new RendererChangedAfterVerificationError(
			proof.rendererDir,
			`${label}: verified digest ${proof.digest} (version ${proof.version}), now ${current.digest} (version ${current.version})`,
		);
	}
	return current;
}

/** Source and destination of the renderer copy must be disjoint. */
export function assertRendererCopyPathsDisjoint(sourceDir, destinationDir) {
	const sourceReal = fs.realpathSync.native(sourceDir);
	// Resolve the destination through its nearest existing
	// ancestor: a symlinked parent must not smuggle the
	// destination inside the source when the destination
	// itself does not exist yet.
	let destinationReal = path.resolve(destinationDir);
	const suffix = [];
	while (!fs.existsSync(destinationReal)) {
		const parent = path.dirname(destinationReal);
		if (parent === destinationReal) break;
		suffix.unshift(path.basename(destinationReal));
		destinationReal = parent;
	}
	destinationReal = path.join(fs.realpathSync.native(destinationReal), ...suffix);
	const contains = (parent, child) => {
		const relative = path.relative(parent, child);
		return (
			relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
		);
	};
	if (contains(sourceReal, destinationReal) || contains(destinationReal, sourceReal)) {
		throw new RendererSourceDestinationOverlapError(sourceReal, destinationReal);
	}
}

function findNodeBinary(rootDir) {
	const matches = [];
	for (const entry of fs.readdirSync(rootDir)) {
		if (entry.endsWith('.node')) matches.push(path.join(rootDir, entry));
	}
	return matches;
}

const ROOT_BIN_DIR = path.join(ROOT_DIR, 'node_modules', '.bin');

function toPackagePathParts(packageName) {
	const parts = packageName.split('/');
	if (parts.length === 2 && parts[0].startsWith('@')) {
		return parts;
	}
	return [packageName];
}

function addExistingPackageDir(packageDirs, packageDir) {
	if (!packageDir || !fs.existsSync(path.join(packageDir, 'package.json'))) {
		return;
	}
	const realPath = fs.realpathSync.native(packageDir);
	packageDirs.set(realPath, packageDir);
}

function findInstalledPackageDirs(packageName) {
	const packageDirs = new Map();
	const packagePathParts = toPackagePathParts(packageName);
	try {
		addExistingPackageDir(
			packageDirs,
			path.dirname(requireModule.resolve(`${packageName}/package.json`, {paths: [ROOT_DIR]})),
		);
	} catch {}
	addExistingPackageDir(packageDirs, path.join(ROOT_DIR, 'node_modules', ...packagePathParts));
	const pnpmRoot = path.join(ROOT_DIR, 'node_modules', '.pnpm');
	if (fs.existsSync(pnpmRoot)) {
		for (const entry of fs.readdirSync(pnpmRoot, {withFileTypes: true})) {
			if (!entry.isDirectory()) continue;
			addExistingPackageDir(packageDirs, path.join(pnpmRoot, entry.name, 'node_modules', ...packagePathParts));
		}
	}
	return Array.from(packageDirs.keys());
}

function addFilesFromDirectory(files, packageDir, relativeDir, predicate) {
	const absoluteDir = path.join(packageDir, relativeDir);
	if (!fs.existsSync(absoluteDir)) return;
	for (const entry of fs.readdirSync(absoluteDir, {withFileTypes: true})) {
		const relativePath = path.join(relativeDir, entry.name);
		const absolutePath = path.join(packageDir, relativePath);
		if (entry.isDirectory()) {
			addFilesFromDirectory(files, packageDir, relativePath, predicate);
		} else if (predicate(relativePath, absolutePath)) {
			files.add(relativePath);
		}
	}
}

function collectRuntimeArtifactPaths(packageDir) {
	const artifacts = new Set();
	for (const fileName of [
		'index.js',
		'index.d.ts',
		'binding.js',
		'binding.d.ts',
		'loader-diagnostics.cjs',
		'pure.cjs',
	]) {
		if (fs.existsSync(path.join(packageDir, fileName))) {
			artifacts.add(fileName);
		}
	}
	addFilesFromDirectory(artifacts, packageDir, 'lib', () => true);
	for (const entry of fs.readdirSync(packageDir, {withFileTypes: true})) {
		if (entry.isFile() && isNativeRuntimeSidecar(entry.name)) {
			artifacts.add(entry.name);
		}
	}
	return Array.from(artifacts).sort();
}

function isNativeRuntimeSidecar(fileName) {
	return fileName.endsWith('.node') || /\.so(?:\.|$)/.test(fileName) || /\.(?:dll|exe)$/i.test(fileName);
}

function electronArch() {
	return process.env.ELECTRON_ARCH || process.env.npm_config_arch || process.arch;
}

function primaryWinGameCaptureNodeFileName() {
	const arch = electronArch();
	const tag = platformTag(process.platform, arch);
	if (!tag || process.platform !== 'win32') {
		throw new Error(`Cannot resolve the primary win-game-capture node for ${process.platform}/${arch}`);
	}
	return `win-game-capture.${tag}.node`;
}

function removeStaleWinGameCaptureArtifacts(packageDir, primaryNodeFileName) {
	if (!fs.existsSync(packageDir)) return;
	const stale = fs
		.readdirSync(packageDir, {withFileTypes: true})
		.filter((entry) => {
			if (!entry.isFile()) return false;
			return (
				entry.name.startsWith('fluxer-game-hook.') ||
				entry.name.startsWith('fluxer-inject-helper.') ||
				entry.name.startsWith('fluxer-vulkan-layer.') ||
				(entry.name.startsWith('win-game-capture.') &&
					entry.name.endsWith('.node') &&
					entry.name !== primaryNodeFileName)
			);
		})
		.map((entry) => entry.name)
		.sort();
	for (const fileName of stale) {
		const artifactPath = path.join(packageDir, fileName);
		fs.rmSync(artifactPath);
		console.log(`  Removed stale @fluxer/win-game-capture artifact ${path.relative(ROOT_DIR, artifactPath)}`);
	}
}

function addWinGameCaptureRuntimeArtifacts(artifacts, tag) {
	artifacts.push({
		label: '@fluxer/win-game-capture',
		relativePath: `win-game-capture.${tag}.node`,
	});
}

function copyRuntimeArtifactsToInstalledPackages({label, packageDir}) {
	const primaryNodeFileName = label === '@fluxer/win-game-capture' ? primaryWinGameCaptureNodeFileName() : null;
	if (primaryNodeFileName) {
		removeStaleWinGameCaptureArtifacts(packageDir, primaryNodeFileName);
	}
	const artifacts = collectRuntimeArtifactPaths(packageDir);
	if (artifacts.length === 0) {
		return;
	}
	const sourceRealPath = fs.realpathSync.native(packageDir);
	const installedPackageDirs = findInstalledPackageDirs(label).filter(
		(installedPackageDir) => installedPackageDir !== sourceRealPath,
	);
	if (installedPackageDirs.length === 0) {
		return;
	}
	for (const installedPackageDir of installedPackageDirs) {
		if (primaryNodeFileName) {
			removeStaleWinGameCaptureArtifacts(installedPackageDir, primaryNodeFileName);
		}
		for (const artifact of artifacts) {
			const sourcePath = path.join(packageDir, artifact);
			const targetPath = path.join(installedPackageDir, artifact);
			fs.mkdirSync(path.dirname(targetPath), {recursive: true});
			fs.copyFileSync(sourcePath, targetPath);
		}
		console.log(
			`  Synced ${artifacts.length} runtime artifact(s) for ${label} into ${path.relative(ROOT_DIR, installedPackageDir)}`,
		);
	}
}

function platformTag(platform, arch) {
	if (platform === 'darwin') return `darwin-${arch}`;
	if (platform === 'win32') return `win32-${arch}-msvc`;
	if (platform === 'linux') return `linux-${arch}-gnu`;
	return null;
}

function expectedNativeRuntimeArtifacts(platform = process.platform, arch = electronArch()) {
	if (platform === 'darwin' && arch === 'universal') {
		return [
			...expectedNativeRuntimeArtifactsForArch(platform, 'arm64'),
			...expectedNativeRuntimeArtifactsForArch(platform, 'x64'),
		];
	}
	return expectedNativeRuntimeArtifactsForArch(platform, arch);
}

function expectedNativeRuntimeArtifactsForArch(platform, arch) {
	const tag = platformTag(platform, arch);
	if (!tag) return [];
	const artifacts = [];
	artifacts.push({
		label: '@fluxer/webauthn',
		relativePath: `webauthn.${tag}.node`,
		runtimeFiles: ['index.js', 'loader-diagnostics.cjs', 'pure.cjs'],
	});
	artifacts.push({
		label: '@fluxer/hardware-encoder',
		relativePath: `hardware-encoder.${tag}.node`,
		runtimeFiles: ['index.js'],
	});
	artifacts.push({
		label: '@fluxer/app-store',
		relativePath: `app-store.${tag}.node`,
		runtimeFiles: ['index.js', 'loader-diagnostics.cjs'],
	});
	artifacts.push({
		label: '@fluxer/gateway-socket',
		relativePath: `gateway-socket.${tag}.node`,
		runtimeFiles: ['index.js', 'loader-diagnostics.cjs'],
	});
	if (platform === 'darwin') {
		artifacts.push({
			label: '@fluxer/mac-app-audio',
			relativePath: `mac-app-audio.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/mac-screen-capture',
			relativePath: `mac-screen-capture.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/mac-clipboard',
			relativePath: `mac-clipboard.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/mac-sysctl',
			relativePath: `mac-sysctl.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/mac-tcc',
			relativePath: `mac-tcc.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/macos-input-hook',
			relativePath: `macos-input-hook.darwin-${arch}.node`,
		});
		artifacts.push({
			label: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
			runtimeFiles: ['index.js', 'loader-diagnostics.cjs'],
		});
	} else if (platform === 'win32') {
		artifacts.push({
			label: '@fluxer/win-process-loopback',
			relativePath: `win-process-loopback.${tag}.node`,
		});
		addWinGameCaptureRuntimeArtifacts(artifacts, tag);
		artifacts.push({
			label: '@fluxer/win-clipboard',
			relativePath: `win-clipboard.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/win-shell',
			relativePath: `win-shell.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/windows-input-hook',
			relativePath: `windows-input-hook.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
			runtimeFiles: ['index.js', 'loader-diagnostics.cjs'],
		});
	} else if (platform === 'linux') {
		artifacts.push({
			label: '@fluxer/linux-audio-capture',
			relativePath: `linux-audio-capture.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/linux-portals',
			relativePath: `linux-portals.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/linux-notifications',
			relativePath: `linux-notifications.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/linux-evdev',
			relativePath: `linux-evdev.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/system-hunspell',
			relativePath: `system-hunspell.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/linux-input-hook',
			relativePath: `linux-input-hook.${tag}.node`,
		});
		artifacts.push({
			label: '@fluxer/platform-info',
			relativePath: `platform-info.${tag}.node`,
			runtimeFiles: ['index.js', 'loader-diagnostics.cjs'],
		});
	}
	return artifacts;
}

function verifyInstalledNativeArtifacts() {
	if (skipNative) return;
	const missing = [];
	for (const artifact of expectedNativeRuntimeArtifacts()) {
		const packageDirs = findInstalledPackageDirs(artifact.label);
		if (packageDirs.length === 0) {
			missing.push(`${artifact.label}: package is not installed`);
			continue;
		}
		for (const packageDir of packageDirs) {
			for (const runtimeFile of artifact.runtimeFiles ?? ['index.js', 'loader-diagnostics.cjs']) {
				const runtimePath = path.join(packageDir, runtimeFile);
				if (!fs.existsSync(runtimePath)) {
					missing.push(`${artifact.label}: missing ${runtimeFile} in ${path.relative(ROOT_DIR, packageDir)}`);
				}
			}
			const artifactPath = path.join(packageDir, artifact.relativePath);
			if (!fs.existsSync(artifactPath)) {
				missing.push(`${artifact.label}: missing ${artifact.relativePath} in ${path.relative(ROOT_DIR, packageDir)}`);
			}
		}
	}
	if (missing.length > 0) {
		throw new Error(`Native runtime artifact sync failed:\n${missing.map((entry) => `  - ${entry}`).join('\n')}`);
	}
}

let fluxerCiBin = process.env.FLUXER_CI_BIN || '';

function compiledFluxerCiBin() {
	if (fluxerCiBin !== '') {
		return fluxerCiBin;
	}
	console.log('Building fluxer-ci without its S3 and HTTP features...');
	const output = execFileSync(
		'cargo',
		['build', '--locked', '--no-default-features', '-p', 'fluxer-ci', '--message-format=json-render-diagnostics'],
		{cwd: MONOREPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit']},
	);
	for (const line of output.split('\n')) {
		if (!line.startsWith('{')) continue;
		const message = JSON.parse(line);
		if (message.reason === 'compiler-artifact' && message.target?.name === 'fluxer-ci' && message.executable) {
			fluxerCiBin = message.executable;
		}
	}
	if (fluxerCiBin === '') {
		throw new Error('cargo build -p fluxer-ci did not report an executable');
	}
	return fluxerCiBin;
}

function runFluxerCi(args, {cwd = MONOREPO_ROOT, env = process.env} = {}) {
	console.log(`  $ fluxer-ci ${args.join(' ')}`);
	execFileSync(compiledFluxerCiBin(), args, {cwd, stdio: 'inherit', env});
}

function buildNativeAddon({label, dirName}) {
	const packageDir = path.join(NATIVE_DIR, dirName);
	if (!fs.existsSync(packageDir)) {
		throw new Error(`Native addon directory missing: ${packageDir}`);
	}
	const startedAt = Date.now();
	console.log(`Building native addon ${label}...`);
	const env = {
		...process.env,
		PATH: `${ROOT_BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
	};
	if (isProduction) {
		env.NODE_ENV = 'production';
		env.FLUXER_DESKTOP_PRODUCTION = 'true';
	}
	runFluxerCi(['build-desktop-native-addon'], {cwd: packageDir, env});
	const jsEntryPath = path.join(packageDir, 'index.js');
	if (!fs.existsSync(jsEntryPath)) {
		throw new Error(`${label}: JS entry missing at ${jsEntryPath} after build`);
	}
	const nodeBinaries = findNodeBinary(packageDir);
	if (nodeBinaries.length === 0) {
		throw new Error(`${label}: no Rust .node binary produced in the package root`);
	}
	console.log(
		`  ${label} built in ${Date.now() - startedAt}ms (binaries: ${nodeBinaries.map((file) => path.relative(packageDir, file)).join(', ')})`,
	);
	copyRuntimeArtifactsToInstalledPackages({label, packageDir});
}

function buildNativeAddons() {
	if (skipNative) {
		console.log('Skipping native addons (FLUXER_SKIP_NATIVE=true).');
		return;
	}
	buildNativeAddon({
		label: '@fluxer/webauthn',
		dirName: 'webauthn',
	});
	buildNativeAddon({
		label: '@fluxer/hardware-encoder',
		dirName: 'hardware-encoder',
	});
	buildNativeAddon({
		label: '@fluxer/app-store',
		dirName: 'app-store',
	});
	buildNativeAddon({
		label: '@fluxer/gateway-socket',
		dirName: 'gateway-socket',
	});
	if (process.platform === 'darwin') {
		buildNativeAddon({
			label: '@fluxer/mac-app-audio',
			dirName: 'mac-app-audio',
		});
		buildNativeAddon({
			label: '@fluxer/mac-screen-capture',
			dirName: 'mac-screen-capture',
		});
		buildNativeAddon({
			label: '@fluxer/mac-clipboard',
			dirName: 'mac-clipboard',
		});
		buildNativeAddon({
			label: '@fluxer/mac-sysctl',
			dirName: 'mac-sysctl',
		});
		buildNativeAddon({
			label: '@fluxer/mac-tcc',
			dirName: 'mac-tcc',
		});
		buildNativeAddon({
			label: '@fluxer/macos-input-hook',
			dirName: 'macos-input-hook',
		});
		buildNativeAddon({
			label: '@fluxer/platform-info',
			dirName: 'platform-info',
		});
		verifyInstalledNativeArtifacts();
		return;
	}
	if (process.platform === 'win32') {
		buildNativeAddon({
			label: '@fluxer/win-process-loopback',
			dirName: 'win-process-loopback',
		});
		buildNativeAddon({
			label: '@fluxer/win-clipboard',
			dirName: 'win-clipboard',
		});
		buildNativeAddon({
			label: '@fluxer/win-shell',
			dirName: 'win-shell',
		});
		buildNativeAddon({
			label: '@fluxer/windows-input-hook',
			dirName: 'windows-input-hook',
		});
		buildNativeAddon({
			label: '@fluxer/win-game-capture',
			dirName: 'win-game-capture',
		});
		buildNativeAddon({
			label: '@fluxer/platform-info',
			dirName: 'platform-info',
		});
		verifyInstalledNativeArtifacts();
		return;
	}
	if (process.platform === 'linux') {
		buildNativeAddon({
			label: '@fluxer/linux-audio-capture',
			dirName: 'linux-audio-capture',
		});
		buildNativeAddon({
			label: '@fluxer/linux-portals',
			dirName: 'linux-portals',
		});
		buildNativeAddon({
			label: '@fluxer/linux-notifications',
			dirName: 'linux-notifications',
		});
		buildNativeAddon({
			label: '@fluxer/linux-evdev',
			dirName: 'linux-evdev',
		});
		buildNativeAddon({
			label: '@fluxer/system-hunspell',
			dirName: 'system-hunspell',
		});
		buildNativeAddon({
			label: '@fluxer/linux-input-hook',
			dirName: 'linux-input-hook',
		});
		buildNativeAddon({
			label: '@fluxer/platform-info',
			dirName: 'platform-info',
		});
		verifyInstalledNativeArtifacts();
		return;
	}
	console.log(`No native audio addon for platform ${process.platform}; skipping.`);
}

async function buildMain() {
	console.log('Building main process...');
	const certificateWorker = await esbuild.build({
		entryPoints: [CERTIFICATE_WORKER_SOURCE],
		bundle: true,
		write: false,
		platform: 'node',
		target: 'node22',
		format: 'cjs',
		minify: isProduction,
		tsconfig: DESKTOP_TSCONFIG,
	});
	const result = await esbuild.build({
		entryPoints: {
			[MAIN_LAUNCH_ENTRY_NAME]: MAIN_LAUNCH_SOURCE,
			[MAIN_BOOTSTRAP_ENTRY_NAME]: MAIN_BOOTSTRAP_SOURCE,
			[MAIN_APP_ENTRY_NAME]: MAIN_APP_SOURCE,
		},
		bundle: true,
		splitting: true,
		platform: 'node',
		target: 'node20',
		format: 'esm',
		outdir: path.join(DIST_DIR, 'main'),
		entryNames: '[name]',
		chunkNames: 'chunks/[name]-[hash]',
		absWorkingDir: ROOT_DIR,
		minify: isProduction,
		sourcemap: true,
		external: electronExternals,
		tsconfig: DESKTOP_TSCONFIG,
		metafile: true,
		define: {
			'process.env.NODE_ENV': JSON.stringify(isProduction ? 'production' : 'development'),
			[MAIN_APP_OUTPUT_FILE_DEFINE]: JSON.stringify(MAIN_APP_OUTPUT_FILE_NAME),
			__FLUXER_CERTIFICATE_WORKER_SOURCE__: JSON.stringify(certificateWorker.outputFiles[0].text),
			[MAIN_BOOTSTRAP_OUTPUT_FILE_DEFINE]: JSON.stringify(MAIN_BOOTSTRAP_OUTPUT_FILE_NAME),
			...buildInfoDefines(),
		},
		banner: {
			js: `import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);`,
		},
	});
	assertMainProcessEntryOutput(
		result.metafile,
		MAIN_LAUNCH_SOURCE,
		path.join(DIST_DIR, 'main', `${MAIN_LAUNCH_ENTRY_NAME}.js`),
	);
	assertMainProcessEntryOutput(
		result.metafile,
		MAIN_BOOTSTRAP_SOURCE,
		path.join(DIST_DIR, 'main', MAIN_BOOTSTRAP_OUTPUT_FILE_NAME),
	);
	assertMainProcessEntryOutput(
		result.metafile,
		MAIN_APP_SOURCE,
		path.join(DIST_DIR, 'main', MAIN_APP_OUTPUT_FILE_NAME),
	);
	assertSplashBundleOwnership(result.metafile);
	console.log('Main process build complete.');
}

class MainProcessBuildOutputError extends Error {
	constructor(entryPoint, expectedOutput, actualOutputs) {
		super(
			`Main process entry ${entryPoint} must emit ${expectedOutput} but emitted ${actualOutputs.length === 0 ? 'no entry output' : actualOutputs.join(', ')}`,
		);
		this.name = 'MainProcessBuildOutputError';
	}
}

function assertMainProcessEntryOutput(metafile, entryPoint, expectedOutput) {
	const actualOutputs = Object.entries(metafile.outputs)
		.filter(([, output]) => output.entryPoint != null && path.resolve(ROOT_DIR, output.entryPoint) === entryPoint)
		.map(([outputPath]) => path.resolve(ROOT_DIR, outputPath));
	if (actualOutputs.length !== 1 || actualOutputs[0] !== expectedOutput) {
		throw new MainProcessBuildOutputError(entryPoint, expectedOutput, actualOutputs);
	}
}

function entryOutputInputs(metafile, entryPoint) {
	const outputs = Object.entries(metafile.outputs);
	const start = outputs.find(
		([, output]) => output.entryPoint != null && path.resolve(ROOT_DIR, output.entryPoint) === entryPoint,
	);
	const inputs = new Set();
	const seen = new Set();
	const queue = start == null ? [] : [start[0]];
	while (queue.length > 0) {
		const outputPath = queue.shift();
		if (seen.has(outputPath) || metafile.outputs[outputPath] == null) {
			continue;
		}
		seen.add(outputPath);
		const output = metafile.outputs[outputPath];
		for (const input of Object.keys(output.inputs)) {
			inputs.add(path.resolve(ROOT_DIR, input));
		}
		for (const imported of output.imports) {
			queue.push(imported.path);
		}
	}
	return inputs;
}

function assertSplashBundleOwnership(metafile) {
	if (!entryOutputInputs(metafile, MAIN_BOOTSTRAP_SOURCE).has(SPLASH_WINDOW_SOURCE)) {
		throw new Error(`${MAIN_BOOTSTRAP_ENTRY_NAME}.js no longer bundles ${SPLASH_WINDOW_SOURCE}`);
	}
	if (entryOutputInputs(metafile, MAIN_APP_SOURCE).has(SPLASH_WINDOW_SOURCE)) {
		throw new Error(
			`${MAIN_APP_OUTPUT_FILE_NAME} reaches ${SPLASH_WINDOW_SOURCE}, so the splash would load twice with two copies of its state. Talk to the splash through ModuleBootHandoff instead.`,
		);
	}
}

function copySplashAssets() {
	console.log('Copying splash assets...');
	fs.rmSync(SPLASH_DIST_DIR, {force: true, recursive: true});
	fs.cpSync(SPLASH_SRC_DIR, SPLASH_DIST_DIR, {recursive: true});
	fs.copyFileSync(
		path.join(SRC_DIR, 'preload', SPLASH_PRELOAD_FILE_NAME),
		path.join(DIST_DIR, 'preload', SPLASH_PRELOAD_FILE_NAME),
	);
	console.log(`  Splash assets copied to ${path.relative(ROOT_DIR, SPLASH_DIST_DIR)}`);
}

function parseBuildArguments(argumentList) {
	const seen = new Set();
	for (const argument of argumentList) {
		if (argument === '--') {
			continue;
		}
		if (!SUPPORTED_BUILD_ARGUMENTS.includes(argument)) {
			throw new UnsupportedDesktopBuildArgumentError(argument);
		}
		if (seen.has(argument)) {
			throw new DuplicateDesktopBuildArgumentError(argument);
		}
		seen.add(argument);
	}
	const options = Object.freeze({
		sharedAssetsOnly: seen.has('--shared-assets'),
		useSharedRenderer: seen.has('--use-shared-renderer'),
	});
	if (options.sharedAssetsOnly && options.useSharedRenderer) {
		throw new SharedRendererConsumerConflictError();
	}
	return options;
}

function cleanDistDirectory({useSharedRenderer}) {
	if (!fs.existsSync(DIST_DIR)) {
		return;
	}
	for (const entry of fs.readdirSync(DIST_DIR, {withFileTypes: true})) {
		if (useSharedRenderer && entry.name === RENDERER_DIST_ENTRY_NAME) {
			continue;
		}
		if (entry.name === BUILD_IN_PROGRESS_FILE_NAME) {
			continue;
		}
		fs.rmSync(path.join(DIST_DIR, entry.name), {force: true, recursive: true});
	}
}

function findMissingEntries(entries, rootDir) {
	return entries.filter((entry) => !fs.existsSync(path.join(rootDir, entry)));
}

function buildRendererBundle() {
	console.log('Building renderer bundle...');
	execFileSync('pnpm', ['--filter', 'fluxer_app', 'build:desktop'], {
		cwd: MONOREPO_ROOT,
		stdio: 'inherit',
		env: {
			...process.env,
			NODE_ENV: 'production',
			BUILD_CHANNEL: buildChannel,
			FLUXER_CI_BIN: compiledFluxerCiBin(),
			// build:desktop pins FLUXER_DESKTOP_RENDERER itself
			// (fluxer_app/scripts/build-desktop.mjs is the single owner, so
			// the direct path is pinned too); repeating it here is harmless
			// and keeps this caller's intent explicit.
			FLUXER_DESKTOP_RENDERER: 'true',
			SOURCE_SHA: expectedRendererSourceSha() ?? '',
		},
		shell: process.platform === 'win32',
	});
}

function copyRendererIntoDist() {
	const startedAt = Date.now();
	// Prove the SOURCE before deleting the destination: a web or
	// stale fluxer_app/dist must fail by name without destroying
	// the previously proven dist/renderer, and source/destination
	// must be disjoint (a symlinked or nested pair would delete
	// the source mid-copy).
	const expectedVersion = expectedRendererVersion();
	const sourceProof = verifyRendererDist(APP_DIST_DIR, {
		expectedVersion,
		expectedSourceSha: expectedRendererSourceSha(),
	});
	assertRendererCopyPathsDisjoint(APP_DIST_DIR, RENDERER_DIST_DIR);
	fs.rmSync(RENDERER_DIST_DIR, {force: true, recursive: true});
	fs.cpSync(APP_DIST_DIR, RENDERER_DIST_DIR, {recursive: true});
	const destinationProof = verifyRendererDist(RENDERER_DIST_DIR, {
		expectedVersion,
		expectedSourceSha: expectedRendererSourceSha(),
	});
	if (destinationProof.digest !== sourceProof.digest) {
		throw new RendererChangedAfterVerificationError(
			RENDERER_DIST_DIR,
			`copy from ${APP_DIST_DIR}: source digest ${sourceProof.digest}, destination digest ${destinationProof.digest}`,
		);
	}
	console.log(
		`  Renderer assets copied to ${path.relative(ROOT_DIR, RENDERER_DIST_DIR)} in ${Date.now() - startedAt}ms ` +
			`(desktop renderer ${destinationProof.version}, ${destinationProof.fileCount} files, ` +
			`${destinationProof.verifiedAssetCount} sha256-verified assets, ${destinationProof.entryScripts.length} entry scripts, ` +
			`${destinationProof.linkedAssets.length} linked assets, ${destinationProof.cssReferenceCount} CSS references, ` +
			`digest ${destinationProof.digest.slice(0, 12)})`,
	);
	return destinationProof;
}

function preloadBuildOptions(entryFileName, outputFileName) {
	return {
		entryPoints: [path.join(SRC_DIR, 'preload', entryFileName)],
		bundle: true,
		platform: 'node',
		target: 'node20',
		format: 'cjs',
		outfile: path.join(DIST_DIR, 'preload', outputFileName),
		minify: isProduction,
		sourcemap: true,
		external: electronExternals,
		tsconfig: DESKTOP_TSCONFIG,
		define: {
			'process.env.NODE_ENV': JSON.stringify(isProduction ? 'production' : 'development'),
			...buildInfoDefines(),
		},
	};
}

export function accountEngineBuildOptions({outfile, minify = isProduction, sourcemap = true} = {}) {
	return {
		entryPoints: [ACCOUNT_ENGINE_SOURCE],
		bundle: true,
		platform: 'node',
		target: 'node22',
		format: 'cjs',
		outfile: outfile ?? path.join(DIST_DIR, 'engine', ACCOUNT_ENGINE_OUTPUT_FILE_NAME),
		minify,
		sourcemap,
		external: ['@fluxer/gateway-socket'],
		tsconfig: DESKTOP_TSCONFIG,
		alias: {'@fluxer/account-engine-core': ACCOUNT_ENGINE_CORE_SOURCE},
		plugins: [
			{
				name: 'fluxer-app-source',
				setup(build) {
					build.onResolve({filter: /^@app\//}, (args) => ({
						path: path.join(APP_SRC_DIR, `${args.path.slice('@app/'.length)}.ts`),
					}));
				},
			},
		],
		define: {
			'process.env.NODE_ENV': JSON.stringify(isProduction ? 'production' : 'development'),
		},
	};
}

async function buildAccountEngine() {
	console.log('Building account engine...');
	await esbuild.build(accountEngineBuildOptions());
	console.log('Account engine build complete.');
}

async function buildFavoritesCopier() {
	console.log('Building favorites copier...');
	await esbuild.build({
		entryPoints: [FAVORITES_COPIER_SOURCE],
		bundle: true,
		platform: 'node',
		target: 'node22',
		format: 'cjs',
		outfile: path.join(DIST_DIR, 'engine', FAVORITES_COPIER_OUTPUT_FILE_NAME),
		minify: isProduction,
		sourcemap: true,
		tsconfig: DESKTOP_TSCONFIG,
		define: {'process.env.NODE_ENV': JSON.stringify(isProduction ? 'production' : 'development')},
	});
	console.log('Favorites copier build complete.');
}

async function buildPreload() {
	console.log('Building preload scripts...');
	await Promise.all([
		esbuild.build(preloadBuildOptions('index.ts', 'index.cjs')),
		esbuild.build(preloadBuildOptions('LegacyHarvestPreload.ts', 'legacy-harvest.cjs')),
		esbuild.build(preloadBuildOptions('RegionSelectPreload.ts', 'region-select.cjs')),
	]);
	console.log('Preload script build complete.');
}

function prunePackedRendererModules() {
	console.log('Pruning on-demand module assets from the bundled renderer...');
	const startedAt = Date.now();
	const env = {...process.env};
	if (!env.WORKDIR && !env.GITHUB_WORKSPACE) {
		env.WORKDIR = MONOREPO_ROOT;
	}
	runFluxerCi(['build-desktop', '--step', 'prune_shell_renderer'], {cwd: ROOT_DIR, env});
	const missing = findMissingEntries(BUNDLED_RENDERER_ENTRIES, RENDERER_DIST_DIR);
	if (missing.length > 0) {
		throw new BundledRendererMissingError(RENDERER_DIST_DIR, missing);
	}
	const bundledVersion = readBundledRendererVersion();
	// Same anchor as the renderer proof: BUILD_VERSION, or
	// "dev" without it. A versioned bundled renderer must also
	// be numeric, because the shell compares it against module
	// renderer versions; a "dev" bundle is the development
	// anchor itself, not a version mismatch.
	const expectedVersion = expectedRendererVersion();
	if (
		bundledVersion !== expectedVersion ||
		(expectedVersion !== 'dev' && !BUNDLED_RENDERER_VERSION_PATTERN.test(bundledVersion))
	) {
		throw new BundledRendererVersionError(bundledVersion, expectedVersion);
	}
	console.log(`  Bundled renderer pruned in ${Date.now() - startedAt}ms`);
}

async function build() {
	const options = parseBuildArguments(process.argv.slice(2));
	console.log(`Desktop build channel: ${buildChannel}`);
	if (options.sharedAssetsOnly) {
		console.log('Building shared renderer assets...');
		buildRendererBundle();
		fs.mkdirSync(DIST_DIR, {recursive: true});
		// Shared assets leave dist/ holding only the renderer:
		// mark it incomplete so a direct electron-builder run
		// cannot package it as a shell. A full build (fresh or
		// --use-shared-renderer) removes the marker only after
		// its final renderer proof.
		fs.writeFileSync(BUILD_IN_PROGRESS_FILE, '');
		cleanDistDirectory(options);
		const sharedProof = copyRendererIntoDist();
		const finalSharedProof = assertRendererProofUnchanged(sharedProof, 'shared renderer assets');
		console.log(
			`Shared renderer assets complete! (${finalSharedProof.fileCount} files, ` +
				`${finalSharedProof.verifiedAssetCount} sha256-verified assets, ${finalSharedProof.entryScripts.length} entry scripts, ` +
				`${finalSharedProof.linkedAssets.length} linked assets, ${finalSharedProof.cssReferenceCount} CSS references, ` +
				`digest ${finalSharedProof.digest.slice(0, 12)}; no sw.js)`,
		);
		return;
	}
	console.log(`Building Electron app (${isProduction ? 'production' : 'development'})...`);
	let rendererProof = null;
	if (options.useSharedRenderer) {
		// Fail fast, before native builds: the reused renderer
		// must prove itself exactly like a freshly copied one,
		// including the version anchor — a previous release's
		// renderer is internally consistent but must not ship
		// inside a shell built for a different BUILD_VERSION.
		rendererProof = verifyRendererDist(RENDERER_DIST_DIR, {
			expectedVersion: expectedRendererVersion(),
			expectedSourceSha: expectedRendererSourceSha(),
		});
		console.log(
			`  Shared renderer verified at ${path.relative(ROOT_DIR, RENDERER_DIST_DIR)} ` +
				`(desktop renderer ${rendererProof.version}, ${rendererProof.fileCount} files, ` +
				`${rendererProof.verifiedAssetCount} sha256-verified assets, ${rendererProof.entryScripts.length} entry scripts, ` +
				`${rendererProof.linkedAssets.length} linked assets, ${rendererProof.cssReferenceCount} CSS references, ` +
				`digest ${rendererProof.digest.slice(0, 12)}; no sw.js)`,
		);
	}
	buildNativeAddons();
	if (!options.useSharedRenderer) {
		buildRendererBundle();
	}
	fs.mkdirSync(DIST_DIR, {recursive: true});
	fs.writeFileSync(BUILD_IN_PROGRESS_FILE, '');
	cleanDistDirectory(options);
	fs.mkdirSync(path.join(DIST_DIR, 'main'), {recursive: true});
	fs.mkdirSync(path.join(DIST_DIR, 'preload'), {recursive: true});
	fs.mkdirSync(path.join(DIST_DIR, 'engine'), {recursive: true});
	if (!options.useSharedRenderer) {
		rendererProof = copyRendererIntoDist();
	} else {
		// Clean preserves dist/renderer, so the post-clean tree
		// must be byte-identical to the pre-clean proof; anything
		// else means it was swapped during the native build.
		rendererProof = assertRendererProofUnchanged(rendererProof, 'shared renderer after clean');
	}
	if (modulesEnabled) {
		const prePruneProof = rendererProof;
		prunePackedRendererModules();
		// Prune legitimately deletes on-demand module files, so
		// re-prove the pruned tree as a desktop renderer (entry,
		// meta, module-map, no sw.js) anchored to the same
		// version, and hold it to a deletion-only subset of the
		// pre-prune proof; the pruned proof is what the final
		// check holds.
		rendererProof = verifyRendererDist(RENDERER_DIST_DIR, {
			expectedVersion: rendererProof.version,
			expectedSourceSha: rendererProof.sourceSha,
			allowPrunedModuleAssets: true,
		});
		const pruneCounters = assertRendererProofPrunedOnly(prePruneProof, rendererProof);
		console.log(
			`  Renderer prune proof: ${pruneCounters.removedFileCount} files removed, ` +
				`${pruneCounters.remainingFileCount} remaining byte-identical, ` +
				`${rendererProof.verifiedAssetCount} sha256-verified assets, ${rendererProof.entryScripts.length} entry scripts, ` +
				`${rendererProof.linkedAssets.length} linked assets, ${rendererProof.cssReferenceCount} CSS references, ` +
				`digest ${rendererProof.digest.slice(0, 12)}`,
		);
	}
	await Promise.all([buildMain(), buildPreload(), buildAccountEngine(), buildFavoritesCopier()]);
	copySplashAssets();
	writeBuildInfo();
	// Final gate: the tree that ships is the tree that was
	// proven. A swap during main/preload/splash builds fails by
	// name instead of shipping an unproven renderer.
	const finalProof = assertRendererProofUnchanged(rendererProof, 'renderer at end of build');
	fs.rmSync(BUILD_IN_PROGRESS_FILE, {force: true});
	console.log(
		`Build complete! (renderer ${finalProof.version}, ${finalProof.fileCount} files, ` +
			`${finalProof.verifiedAssetCount} sha256-verified assets, ${finalProof.entryScripts.length} entry scripts, ` +
			`${finalProof.linkedAssets.length} linked assets, ${finalProof.cssReferenceCount} CSS references, ` +
			`digest ${finalProof.digest.slice(0, 12)}; no sw.js)`,
	);
}

function writeBuildInfo() {
	fs.writeFileSync(
		path.join(DIST_DIR, BUILD_INFO_FILE_NAME),
		`${JSON.stringify(
			{
				buildVersion: embeddedBuildVersion,
				buildChannel,
				offlineBuild,
				modulesEnabled,
				sourceSha: expectedRendererSourceSha() ?? null,
			},
			null,
			'\t',
		)}\n`,
	);
}

if (process.argv[1] != null && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
	build().catch((error) => {
		console.error('Build failed:', error);
		process.exit(1);
	});
}
