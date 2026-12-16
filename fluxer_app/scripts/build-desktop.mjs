// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Desktop renderer build entry point (`pnpm --filter fluxer_app build:desktop`).
 *
 * This script is the single owner of the desktop build environment. The
 * rspack config only produces the desktop renderer (no service-worker
 * entry, no CDN endpoints, desktop module assets) when
 * FLUXER_DESKTOP_RENDERER=true; without it the same command silently
 * builds the web bundle, which the desktop packaging guard then rejects
 * for carrying sw.js. Pinning the flag in the package.json script with
 * POSIX `VAR=value` syntax broke Windows (see bd92f23e), and pinning it
 * only in callers (fluxer_desktop/scripts/build.mjs, CI workflows) left
 * the documented direct path unpinned. Setting the environment here, in
 * Node, pins every caller on every platform.
 */

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(APP_ROOT, 'dist');

export const DESKTOP_BUILD_STEPS = Object.freeze([Object.freeze(['codegen']), Object.freeze(['build:renderer'])]);

const REQUIRED_RENDERER_ENTRIES = Object.freeze(['index.html', 'assets', 'version.json', 'module-map.json']);
const FORBIDDEN_RENDERER_ENTRIES = Object.freeze(['sw.js', 'sw.js.map']);
// Positive desktop-renderer markers emitted only by the desktop rspack
// build: the boot-state meta replaces the web app-shell meta, and
// module-map.json records build.desktopRenderer. Keep these criteria in
// sync with verifyRendererDist in fluxer_desktop/scripts/build.mjs; the
// check is duplicated because fluxer_app is also built as a separate
// package, where the desktop script is not present.
const DESKTOP_RENDERER_META_NAME = 'fluxer-boot-state-format';
const WEB_RENDERER_META_NAME = 'fluxer-build';

export class UnsupportedDesktopBuildChannelError extends Error {
	constructor(channel) {
		super(`BUILD_CHANNEL must be stable in this build, received ${JSON.stringify(channel)}`);
		this.name = 'UnsupportedDesktopBuildChannelError';
	}
}

export class DesktopRendererOutputError extends Error {
	constructor(message) {
		super(message);
		this.name = 'DesktopRendererOutputError';
	}
}

export class DesktopRendererVersionAnchorMissingError extends DesktopRendererOutputError {
	constructor(distDir) {
		super(
			`Desktop renderer output at ${distDir} cannot be proven without an expectedVersion anchor ` +
				'(BUILD_VERSION, or "dev" without it). Refusing to verify a renderer against only its own ' +
				'version.json/module-map.json agreement: a stale dist from a previous build is internally consistent too.',
		);
		this.name = 'DesktopRendererVersionAnchorMissingError';
	}
}

/**
 * Return the environment every desktop renderer build runs with, whatever
 * the caller set. An explicitly non-stable BUILD_CHANNEL is refused
 * rather than silently overridden, matching rspack.config.mjs and
 * fluxer_desktop/scripts/build.mjs.
 */
export function pinnedDesktopBuildEnv(env = process.env) {
	const channel = env.BUILD_CHANNEL?.trim().toLowerCase();
	if (channel && channel !== 'stable') {
		throw new UnsupportedDesktopBuildChannelError(env.BUILD_CHANNEL);
	}
	const sourceSha = expectedDesktopRendererSourceSha(env);
	return {
		...env,
		BUILD_CHANNEL: 'stable',
		NODE_ENV: 'production',
		FLUXER_DESKTOP_RENDERER: 'true',
		...(sourceSha ? {SOURCE_SHA: sourceSha} : {}),
	};
}

/**
 * The version the renderer must prove it was built for: BUILD_VERSION
 * when set, otherwise "dev", the stamp rspack.config.mjs
 * (resolveBuildInfo) applies without it. This is the external anchor
 * for the version proof; version.json and module-map.json agreeing
 * with each other alone would also accept a stale dist left by a
 * previous build.
 */
export function expectedDesktopRendererVersion(env = process.env) {
	return env.BUILD_VERSION ? env.BUILD_VERSION : 'dev';
}

/**
 * The commit anchor stamped into module-map.json
 * build.sourceSha and required back by the proof: an
 * explicit SOURCE_SHA / FLUXER_SOURCE_SHA, else this
 * checkout's HEAD. GITHUB_SHA is deliberately NOT an anchor:
 * under workflow_dispatch it names the workflow branch
 * (main), not the checked-out inputs.sha, so trusting it
 * stamped the renderer with the wrong commit and the
 * package proof then refused it (2026.1216.48). Without an
 * anchor two "dev" renderers from
 * different commits are indistinguishable, so generation
 * and proof both fail by name when no anchor exists.
 */
export function expectedDesktopRendererSourceSha(env = process.env) {
	for (const name of ['SOURCE_SHA', 'FLUXER_SOURCE_SHA']) {
		const value = env[name]?.trim().toLowerCase();
		if (value && /^[0-9a-f]{40}$/u.test(value)) return value;
	}
	try {
		const head = execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: path.join(APP_ROOT, '..'),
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

function sha256Hex(buffer) {
	return createHash('sha256').update(buffer).digest('hex');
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
 * Proof that the build produced the desktop renderer for the expected
 * version, checked at the source instead of only downstream in
 * packaging. Existence of index.html/assets is not proof: a stale or
 * web dist satisfies that. The output must carry the desktop
 * boot-state meta (not the web app-shell meta), module-map.json must
 * record build.desktopRenderer=true on the stable channel with a
 * version matching both version.json and the expected version, every
 * script entry index.html references must exist under assets/ with a
 * sha256 matching module-map.json, every js/css file present under
 * assets/ must be listed there with a matching sha256 (no stale or
 * swapped chunk), and no service-worker entry or symlink may appear
 * anywhere in the tree.
 */
export function verifyDesktopRendererOutput(
	distDir = DIST_DIR,
	{expectedVersion, expectedSourceSha, allowPrunedModuleAssets = false} = {},
) {
	// The anchor is mandatory, not optional: omitting it used to
	// skip the version check entirely, so any internally
	// consistent stale dist passed. Fail by name instead.
	if (rendererVersionAnchorProblem(expectedVersion) != null) {
		throw new DesktopRendererVersionAnchorMissingError(distDir);
	}
	const fail = (reason) => {
		throw new DesktopRendererOutputError(`Desktop renderer output at ${distDir} ${reason}.`);
	};
	let rootStat;
	try {
		rootStat = fs.lstatSync(distDir);
	} catch {
		fail(`is missing ${REQUIRED_RENDERER_ENTRIES.join(', ')}`);
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		fail('is not a real directory (symlink or file)');
	}
	const missing = [];
	for (const entry of REQUIRED_RENDERER_ENTRIES) {
		let stat;
		try {
			stat = fs.lstatSync(path.join(distDir, entry));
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
		fail(`is missing ${missing.join(', ')}`);
	}
	const fileHashes = new Map();
	const fileSizes = new Map();
	const serviceWorkers = [];
	const proofContents = new Map();
	const allPaths = [];
	const pending = [distDir];
	while (pending.length > 0) {
		const dir = pending.pop();
		const entries = fs
			.readdirSync(dir, {withFileTypes: true})
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);
			const relative = path.relative(distDir, entryPath).split(path.sep).join('/');
			if (entry.isSymbolicLink()) {
				fail(`contains ${relative} (symlink entries are not allowed)`);
			}
			allPaths.push(relative);
			const pathProblem = rendererPathProblem(relative);
			if (pathProblem != null) {
				fail(
					`is not proven to be the desktop renderer: entry ${JSON.stringify(relative)} has a ${pathProblem} (layout would change on Windows)`,
				);
			}
			if (FORBIDDEN_RENDERER_ENTRIES.includes(entry.name.toLowerCase())) {
				serviceWorkers.push(relative);
			}
			if (entry.isDirectory()) {
				pending.push(entryPath);
			} else if (entry.isFile()) {
				if (fs.lstatSync(entryPath).nlink > 1) {
					fail(`contains ${relative} (hardlink entries are not allowed: the other link could change the proven bytes)`);
				}
				const content = fs.readFileSync(entryPath);
				const macroProblem = untransformedMacroProblem(relative, content);
				if (macroProblem != null) {
					fail(`is not proven to be the desktop renderer: ${macroProblem}`);
				}
				fileHashes.set(relative, sha256Hex(content));
				fileSizes.set(relative, content.length);
				if (relative === 'index.html' || relative === 'version.json' || relative === 'module-map.json') {
					proofContents.set(relative, content.toString('utf8'));
				}
			} else {
				fail(`contains ${relative} (not a regular file or directory)`);
			}
		}
	}
	if (serviceWorkers.length > 0) {
		fail(`contains ${serviceWorkers.sort().join(', ')}: that is the web bundle, not the desktop renderer`);
	}
	const caseDuplicate = rendererCaseDuplicate(allPaths);
	if (caseDuplicate != null) {
		fail(
			`is not proven to be the desktop renderer: entries ${caseDuplicate[0]} and ${caseDuplicate[1]} differ only by case (they collide on Windows/macOS filesystems)`,
		);
	}
	const indexHtml = proofContents.get('index.html') ?? '';
	const indexTags = scanHtmlTags(indexHtml);
	for (const problem of [...rendererHtmlProblems(indexTags), ...shellIndexFormProblems(indexTags)]) {
		fail(`is not proven to be the desktop renderer: ${problem}`);
	}
	const metaTags = indexTags.filter((tag) => tag.name === 'meta' && !tag.fullyInert).map((tag) => tag.attrs);
	const hasMeta = (name) => metaTags.some((attrs) => attrs.get('name')?.trim().toLowerCase() === name);
	if (metaTags.some((attrs) => attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh')) {
		fail('is not proven to be the desktop renderer: index.html carries a meta refresh redirect');
	}
	for (const attrs of indexTags.filter((tag) => tag.name === 'base' && !tag.fullyInert).map((tag) => tag.attrs)) {
		const href = attrs.get('href') ?? '';
		if (!['', '/', './', '#'].includes(href)) {
			fail(
				`is not proven to be the desktop renderer: index.html <base href=${JSON.stringify(href)}> would redirect relative asset loads`,
			);
		}
	}
	if (hasMeta(WEB_RENDERER_META_NAME)) {
		fail(
			`is not proven to be the desktop renderer: index.html carries the web app-shell meta "${WEB_RENDERER_META_NAME}"`,
		);
	}
	const bootMetaProblem = desktopBootMetaProblem(indexTags, indexHtml);
	if (bootMetaProblem != null) {
		fail(`is not proven to be the desktop renderer: ${bootMetaProblem}`);
	}
	let version;
	try {
		version = JSON.parse(proofContents.get('version.json') ?? '').version;
	} catch {
		version = undefined;
	}
	if (typeof version !== 'string' || version === '') {
		fail('is not proven to be the desktop renderer: version.json does not carry a non-empty version string');
	}
	let moduleMap;
	try {
		moduleMap = JSON.parse(proofContents.get('module-map.json') ?? '');
	} catch {
		moduleMap = null;
	}
	if (moduleMap == null || typeof moduleMap !== 'object' || Array.isArray(moduleMap)) {
		fail('is not proven to be the desktop renderer: module-map.json is not a JSON object');
	}
	if (moduleMap.build?.desktopRenderer !== true) {
		fail('is not proven to be the desktop renderer: module-map.json does not record build.desktopRenderer=true');
	}
	if (moduleMap.build?.channel !== 'stable') {
		fail(
			`is not proven to be the desktop renderer: module-map.json build channel is ${JSON.stringify(moduleMap.build?.channel)}, not "stable"`,
		);
	}
	if (moduleMap.build?.version !== version) {
		fail(
			`is not proven to be the desktop renderer: module-map.json build version ${JSON.stringify(moduleMap.build?.version)} does not match version.json ${JSON.stringify(version)} (proof files from different builds)`,
		);
	}
	if (version !== expectedVersion) {
		fail(
			`reports version ${JSON.stringify(version)}, but this build is for ${JSON.stringify(expectedVersion)} (BUILD_VERSION): a stale renderer from another build must not pass as this one`,
		);
	}
	const sourceShaProblem = rendererSourceShaProblem(moduleMap.build, expectedSourceSha);
	if (sourceShaProblem != null) {
		fail(`is not proven to be the desktop renderer: ${sourceShaProblem}`);
	}
	const moduleMapAssets =
		moduleMap.assets != null && typeof moduleMap.assets === 'object' && !Array.isArray(moduleMap.assets)
			? moduleMap.assets
			: {};
	for (const assetPath of Object.keys(moduleMapAssets)) {
		const problem = rendererPathProblem(assetPath);
		if (problem != null || assetPath.startsWith('/')) {
			fail(
				`is not proven to be the desktop renderer: module-map.json asset key ${JSON.stringify(assetPath)} has a ${problem ?? 'absolute path'}`,
			);
		}
	}
	const assetCaseDuplicate = rendererCaseDuplicate(Object.keys(moduleMapAssets));
	if (assetCaseDuplicate != null) {
		fail(
			`is not proven to be the desktop renderer: module-map.json asset keys ${assetCaseDuplicate[0]} and ${assetCaseDuplicate[1]} differ only by case`,
		);
	}
	for (const [assetPath, assetHash] of Object.entries(moduleMapAssets)) {
		if (typeof assetHash !== 'string' || !/^[0-9a-f]{64}$/u.test(assetHash)) {
			fail(
				`is not proven to be the desktop renderer: module-map.json asset ${assetPath} does not carry a sha256 hash`,
			);
		}
	}
	if (moduleMap.modules != null) {
		if (typeof moduleMap.modules !== 'object' || Array.isArray(moduleMap.modules)) {
			fail('is not proven to be the desktop renderer: module-map.json modules is not an object');
		}
		for (const [moduleName, moduleEntry] of Object.entries(moduleMap.modules)) {
			const moduleFiles = moduleEntry?.files;
			if (moduleFiles == null) continue;
			if (!Array.isArray(moduleFiles) || moduleFiles.some((file) => typeof file !== 'string' || moduleMapAssets[file] == null)) {
				fail(
					`is not proven to be the desktop renderer: module-map.json module ${moduleName} lists files outside its hashed assets`,
				);
			}
		}
		if (moduleMap.packages != null) {
			if (typeof moduleMap.packages !== 'object' || Array.isArray(moduleMap.packages)) {
				fail('is not proven to be the desktop renderer: module-map.json packages is not an object');
			}
			for (const [packageName, moduleName] of Object.entries(moduleMap.packages)) {
				if (typeof moduleName !== 'string' || moduleMap.modules[moduleName] == null) {
					fail(
						`is not proven to be the desktop renderer: module-map.json package ${packageName} points at a missing module`,
					);
				}
			}
		}
	}
	const scriptTags = indexTags.filter((tag) => tag.name === 'script' && tag.attrs.has('src') && !tag.fullyInert);
	const scriptSources = scriptTags.map((tag) => tag.attrs.get('src'));
	if (scriptSources.length === 0) {
		fail('is not proven to be the desktop renderer: index.html references no script entry');
	}
	const entryScripts = [];
	for (const tag of scriptTags) {
		const source = tag.attrs.get('src');
		const relative = localReferencePath(source);
		if (relative == null || !relative.startsWith('assets/') || !relative.endsWith('.js')) {
			fail(
				`is not proven to be the desktop renderer: index.html script entry ${JSON.stringify(source)} is not a local assets/*.js file`,
			);
		}
		if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
			fail(`is missing ${relative} (script entry referenced by index.html)`);
		}
		if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
			fail(
				`is not proven to be the desktop renderer: script entry ${relative} sha256 does not match module-map.json (swapped or stale entry)`,
			);
		}
		const scriptIntegrityProblem = integrityProblem(
			tag.attrs.has('integrity') ? fs.readFileSync(path.join(distDir, ...relative.split('/'))) : Buffer.alloc(0),
			tag.attrs.get('integrity') ?? null,
		);
		if (scriptIntegrityProblem != null) {
			fail(`is not proven to be the desktop renderer: script entry ${relative} ${scriptIntegrityProblem}`);
		}
		if (isExecutableScriptTag(tag) && !tag.proofInert) entryScripts.push(relative);
	}
	if (entryScripts.length === 0) {
		fail('is not proven to be the desktop renderer: index.html references no executable script entry');
	}
	const linkedAssets = [];
	const checkLocalReference = (reference, what, integrity = null) => {
		if (isInertDataReference(reference, what)) return;
		const relative = localReferencePath(reference);
		if (relative == null) {
			fail(
				`is not proven to be the desktop renderer: index.html ${what} ${JSON.stringify(reference)} is not a local renderer file`,
			);
		}
		if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
			fail(`is missing ${relative} (${what} referenced by index.html)`);
		}
		if (moduleMapAssets[relative] == null) {
			fail(
				`is not proven to be the desktop renderer: ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target)`,
			);
		}
		if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
			fail(
				`is not proven to be the desktop renderer: ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`,
			);
		}
		if (
			isDocumentContextWhat(what) &&
			markupDocumentKind(
				relative,
				fs.readFileSync(path.join(distDir, ...relative.split('/'))).subarray(0, 512),
			) === 'gzip'
		) {
			fail(`is not proven to be the desktop renderer: ${what} ${relative} is a compressed SVG document whose inner references cannot be proven`);
		}
		const referenceIntegrityProblem = integrityProblem(
			integrity == null || integrity.trim() === ''
				? Buffer.alloc(0)
				: fs.readFileSync(path.join(distDir, ...relative.split('/'))),
			integrity,
		);
		if (referenceIntegrityProblem != null) {
			fail(`is not proven to be the desktop renderer: ${what} ${relative} ${referenceIntegrityProblem}`);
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
		const extraHead = fs
			.readFileSync(path.join(distDir, ...extraRelative.split('/')))
			.subarray(0, 512);
		const extraIsMarkup = markupDocumentKind(extraRelative, extraHead) === 'markup';
		if (!extraIsHtml && !extraIsXml && !extraIsMarkup) continue;
		const extraContent = fs.readFileSync(path.join(distDir, ...extraRelative.split('/')), 'utf8');
		const extraTags = scanHtmlTags(extraContent);
		for (const problem of extraIsHtml ? rendererHtmlProblems(extraTags) : []) {
			fail(`is not proven to be the desktop renderer: ${extraRelative}: ${problem}`);
		}
		for (const tag of extraTags) {
			if (tag.fullyInert) continue;
			if (
				tag.name === 'meta' &&
				tag.attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh'
			) {
				fail(`is not proven to be the desktop renderer: ${extraRelative} carries a meta refresh redirect`);
			}
			if (tag.name === 'base' && !['', '/', './', '#'].includes(tag.attrs.get('href') ?? '')) {
				fail(`is not proven to be the desktop renderer: ${extraRelative} <base> would redirect relative asset loads`);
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
				fail(`is not proven to be the desktop renderer: ${extraRelative} ${what} carries a shell placeholder only index.html substitutes`);
			}
			if (isInertDataReference(reference, what)) continue;
			// resolveCssReference treats data: SVG as inert CSS
			// image context; in a document context it is not.
			const relative = /^data:/iu.test(reference.trim())
				? null
				: resolveCssReference(reference, extraRelative);
			if (relative === '') continue;
			if (relative == null) {
				fail(`is not proven to be the desktop renderer: ${extraRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file`);
			}
			if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
				fail(`is missing ${relative} (${what} referenced by ${extraRelative})`);
			}
			if (moduleMapAssets[relative] == null) {
				fail(`is not proven to be the desktop renderer: ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven load reference target)`);
			}
			if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
				fail(`is not proven to be the desktop renderer: ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`);
			}
			if (
				isDocumentContextWhat(what) &&
				markupDocumentKind(
					relative,
					fs.readFileSync(path.join(distDir, ...relative.split('/'))).subarray(0, 512),
				) === 'gzip'
			) {
				fail(`is not proven to be the desktop renderer: ${what} ${relative} is a compressed SVG document whose inner references cannot be proven`);
			}
			const extraIntegrityProblem = integrityProblem(
				integrity == null || integrity.trim() === ''
					? Buffer.alloc(0)
					: fs.readFileSync(path.join(distDir, ...relative.split('/'))),
				integrity,
			);
			if (extraIntegrityProblem != null) {
				fail(`is not proven to be the desktop renderer: ${what} ${relative} ${extraIntegrityProblem}`);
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
		const cssContent = fs.readFileSync(path.join(distDir, ...cssRelative.split('/')), 'utf8');
		for (const {reference, what} of cssReferences(cssContent)) {
			const relative = resolveCssReference(reference, cssRelative);
			if (relative === '') continue;
			cssReferenceCount += 1;
			if (relative == null) {
				fail(
					`is not proven to be the desktop renderer: ${cssRelative} ${what} ${JSON.stringify(reference)} is not a local renderer file`,
				);
			}
			if (!fileHashes.has(relative) || fileSizes.get(relative) === 0) {
				fail(`is missing ${relative} (${what} referenced by ${cssRelative})`);
			}
			if (moduleMapAssets[relative] == null) {
				fail(
					`is not proven to be the desktop renderer: ${cssRelative} ${what} ${relative} is not listed in module-map.json with a matching sha256 (unproven CSS reference target)`,
				);
			}
			if (moduleMapAssets[relative] !== fileHashes.get(relative)) {
				fail(
					`is not proven to be the desktop renderer: ${cssRelative} ${what} ${relative} sha256 does not match module-map.json (swapped or stale asset)`,
				);
			}
			linkedAssets.push(relative);
		}
	}
	const setProof = rendererAssetSetProof(fileHashes, moduleMapAssets, {allowPrunedModuleAssets});
	if (setProof.problem != null) {
		fail(`is not proven to be the desktop renderer: ${setProof.problem}`);
	}
	const verifiedAssetCount = setProof.verifiedAssetCount;
	for (const relative of [...entryScripts, ...linkedAssets]) {
		if (moduleMapAssets[relative] == null) {
			fail(
				`is not proven to be the desktop renderer: renderer proof counters disagree: entry/linked asset ${relative} is not a listed asset`,
			);
		}
	}
	const digest = createHash('sha256');
	const digestWithoutSourceMaps = createHash('sha256');
	for (const relative of [...fileHashes.keys()].sort()) {
		const line = `${relative}\0${fileSizes.get(relative)}\0${fileHashes.get(relative)}\0`;
		digest.update(line);
		if (!relative.endsWith('.map')) digestWithoutSourceMaps.update(line);
	}
	return Object.freeze({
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

function main() {
	const env = pinnedDesktopBuildEnv();
	for (const step of DESKTOP_BUILD_STEPS) {
		execFileSync('pnpm', [...step], {
			cwd: APP_ROOT,
			stdio: 'inherit',
			env,
			shell: process.platform === 'win32',
		});
	}
	const proof = verifyDesktopRendererOutput(DIST_DIR, {
		expectedVersion: expectedDesktopRendererVersion(env),
		expectedSourceSha: expectedDesktopRendererSourceSha(env),
	});
	console.log(
		`[build:desktop] Desktop renderer ${proof.version} verified at ${DIST_DIR} ` +
			`(${proof.fileCount} files, ${proof.verifiedAssetCount} sha256-verified assets, ` +
			`${proof.entryScripts.length} entry scripts, ${proof.linkedAssets.length} linked assets, ${proof.cssReferenceCount} CSS references, ` +
			`digest ${proof.digest.slice(0, 12)}; no sw.js).`,
	);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (error) {
		if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
			// A build step failed; its own output already named the failure.
			process.exit(error.status);
		}
		console.error(`[build:desktop] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
