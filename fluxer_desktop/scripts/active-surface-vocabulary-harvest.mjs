// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Mechanical vocabulary harvest for the active-surface scan
 * (06 re-audit 2026-12-18, 中高: hand-adding vocabulary
 * stems lost three rounds in a row to novel identifiers —
 * masterPublishes / consumerAccepted / bus1Forwarded /
 * generic Count / rttMs / snake_case).
 *
 * Instead of a hand list, the exact diagnostic identifiers
 * are harvested from the code that produces the 音声デバッグ
 * copy. The source set itself is mechanical, never a hand
 * list (06 re-audit 2026-12-18: the hand-picked 11 files
 * missed the StudioIpc/StudioEngine/DiscordBotAdapter
 * producers, so audioShareMainWanted/targetClaims were
 * null): discoverHarvestSources() enumerates, by directory,
 * filename and content-marker rule over `git ls-files`,
 * producer-home modules (voice/studio/, desktop studio/,
 * desktop main Studio/Discord producers, secrets excluded) whose
 * content carries a debug-snapshot marker, the AudioDebug
 * aggregation home, and every voice Debug/Diagnostic
 * module / voice/diagnostics/ module. Every property
 * access / object key / shorthand key / destructuring /
 * declaration / interface field / quoted identifier in
 * those files that has a
 * diagnostic shape (counter/proof/hop stem or a generic
 * counter suffix) becomes a pattern token, so anything
 * that appears in the debug copy is a candidate when it is
 * rendered on a normal surface. The scan additionally
 * carries generic suffix / snake_case rules for identifiers
 * that are not in the debug copy yet.
 *
 * The harvested list is pinned in
 * active-surface-vocabulary.generated.mjs together with a
 * hash of the sources. Regenerate with:
 *   node fluxer_desktop/scripts/active-surface-vocabulary-harvest.mjs
 * The gate test re-runs the harvest in memory and fails
 * when the pinned file no longer matches the sources, so a
 * new debug counter cannot silently stay outside the
 * pattern.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Mechanical source rule (no hand-picked file list): a
 * non-test .ts/.tsx module is a harvest source when it is
 * the AudioDebug aggregation home, a voice diagnostics /
 * Debug/Diagnostic module, or a producer-home module
 * (voice/studio/, desktop studio/, desktop main
 * Studio/Discord producers, secrets excluded) whose content
 * carries a debug-snapshot marker (PRODUCER_MARKER). The
 * marker list is snapshot vocabulary, not a file list: a
 * new producer emitting any known snapshot shape is
 * harvested automatically; the pin test fails until the
 * generated vocabulary is regenerated. A producer with an
 * entirely new snapshot name, no marker and no
 * Debug/Diagnostic filename is a known limit.
 */
const PRODUCER_MARKER =
	/engineStatus|publishCounters|hopCounters|pcmClaimRecovery|audioShareMainWanted|targetClaims|discordReceiveLatency|getDiscordBotState|proofCounters|pcmBuses|localEgress|audioShareSpawn|suppressionReport|AudioDebug|firstZeroHop|declaredLost|receiveWorklet/;

export function isHarvestSource(file, readSource) {
	if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) return false;
	if (file.endsWith('StudioSecrets.ts')) return false;
	if (/^fluxer_app\/src\/features\/ui\/action_menu\/items\/AudioDebug[^/]*\.tsx$/.test(file)) return true;
	if (file.startsWith('fluxer_app/src/features/voice/diagnostics/')) return true;
	if (file.startsWith('fluxer_app/src/features/voice/') && /debug|diagnostic/i.test(file.split('/').at(-1))) return true;
	const producerHome =
		file.startsWith('fluxer_app/src/features/voice/studio/') ||
		file.startsWith('fluxer_desktop/src/studio/') ||
		/^fluxer_desktop\/src\/main\/(?:Studio|Discord)[^/]*\.ts$/.test(file);
	if (!producerHome) return false;
	if (readSource == null) return true;
	try {
		return PRODUCER_MARKER.test(readSource(file));
	} catch {
		return false;
	}
}

/**
 * Bounded child process, same discipline as the scan: a hung
 * git must fail by name at a finite deadline (child killed,
 * code ETIMEDOUT rethrown as "label timed out after Nms"),
 * never wait forever. 30 s is load headroom for a
 * milliseconds-idle ls-files and stays inside the gate
 * test's 60 s budget.
 */
export function runBoundedSync(file, args, {timeoutMs, label}) {
	try {
		return execFileSync(file, args, {encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGTERM'});
	} catch (error) {
		if (error?.code === 'ETIMEDOUT') {
			throw new Error(`${label} timed out after ${timeoutMs}ms (child killed)`, {cause: error});
		}
		throw new Error(`${label} failed: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		});
	}
}

export const GIT_LS_FILES_TIMEOUT_MS = 30_000;

export function discoverHarvestSources(listFiles, readSource) {
	const files =
		listFiles ??
		runBoundedSync(
			'git',
			[
				'-C',
				REPO_ROOT,
				'ls-files',
				'fluxer_app/src/features/voice/',
				'fluxer_app/src/features/ui/action_menu/items/',
				'fluxer_desktop/src/studio/',
				'fluxer_desktop/src/main/',
			],
			{timeoutMs: GIT_LS_FILES_TIMEOUT_MS, label: 'vocabulary harvest git ls-files'},
		)
			.split('\n')
			.filter(Boolean);
	const read = readSource ?? ((path) => readFileSync(new URL(path, `file://${REPO_ROOT}/`), 'utf8'));
	return [...new Set(files.filter((file) => isHarvestSource(file, read)))].sort();
}

export const HARVEST_SOURCES = discoverHarvestSources();

const GENERATED = new URL('./active-surface-vocabulary.generated.mjs', import.meta.url);

// Diagnostic shape: a counter/proof/hop stem anywhere, or a
// generic counter suffix. This filter only decides which
// harvested identifiers are vocabulary; the scan pattern
// itself also carries the generic suffix rules, so a novel
// identifier with a known suffix is a candidate even before
// it reaches a harvest source.
const STEM =
	/counter|proof|hop|packet|frame|jitter|bitrate|ping|endpoint|connection_?id|plc|nack|fec|ssrc|dave|worklet|egress|verdict|consumer|claim|publish|silenceWarning|adaptive|declared|conceal|keepalive|transition|shareable|audioShare|pcm|stall|provisional|disqualif|reelection|recovery|suppres|latency|rtt|dropped|overflow|underrun|reprime|resync|refusal|coalesc|mismatch|unverified|evaluated|wanted|firstzero|zerohop|notarget|nonfinite|dbfs|percent|bps|kbps|queue|depth|total|captureLive|speakingStarts/i;
const SUFFIX =
	/(?:Count|Counts|Frames|Packets|Attempts|Dropped|Publishes|Unpublishes|Accepted|Forwarded|Refusals|Failures|Timeouts|Overflow|Underrun|Resyncs|Bytes|Ms|Db|Percent|Bps|Kbps|Starts|Rendered|Published|Subscribed|Gap|Gaps|Lost|Errors|Retries|Coalesced|Mismatch|Unverified|Evaluated|Hop|Hops|Proof|Verdict|Counters|Trimmed|Substituted|Window|Late|Arrival|Keepalive|Transitions|Egress|Shareable|Target|Wanted|Proven|Blocked|Stale|Live|Total|Totals|Max|Min|Age|Span|Rate|Ratio|Depth|Percent|Stall|Stalls|Queue|Queues|Latency|Claims|Accepted|Forwarded|Publishes|Unpublishes)$/;
// Only ordinary programming/UI words with no diagnostic
// meaning on their own. Diagnostic bare words (proof,
// wanted, shareable, total, latency, claims, hop, ...)
// are NOT excluded (06 re-audit: EXCLUDE bare words meant
// rendering them matched no candidate).
const EXCLUDE = new Set([
	'length', 'value', 'values', 'name', 'type', 'state', 'status', 'reason',
	'message', 'text', 'label', 'title', 'map', 'filter', 'push', 'join',
	'slice', 'trim', 'now', 'keys', 'entries', 'fromEntries', 'toFixed',
	'toString', 'stringify', 'parse', 'round', 'floor', 'ceil', 'max', 'min',
	'abs', 'isFinite', 'isNaN', 'prototype', 'constructor', 'hasOwnProperty',
	'currentTarget', 'reduce',
]);

function identifiersIn(text) {
	const found = new Set();
	const patterns = [
		/\.([A-Za-z_$][A-Za-z0-9_$]*)/g, // property access (incl. ?.x)
		/(?:^|[{,\n]\s*)(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??:/gm, // object key / interface field / destructuring rename
		/['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]\s*:/g, // quoted key
		/\bin\s+['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]/g, // 'masterPublishes' in publish
		/(?:^|[{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=[,}])/gm, // shorthand key / destructuring {audioShareMainWanted, targetClaims}
		/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g, // declaration
		/\b(?:function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g, // named declaration
		/^\s*([A-Z][A-Z0-9_$]*)\s*=/gm, // enum / constant member
		/\[\s*['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]\s*\]/g, // bracket access ['audioShareMainWanted']
		/\s([A-Za-z_$][A-Za-z0-9_$]*)=[{"]/g, // JSX prop name
		/\$\{\s*([A-Za-z_$][A-Za-z0-9_$]*)/g, // template interpolation head
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) found.add(match[1]);
	}
	return found;
}

export function harvestVocabulary(readSource = (path) => readFileSync(path, 'utf8')) {
	const vocabulary = new Set();
	const hash = createHash('sha256');
	for (const source of HARVEST_SOURCES) {
		// Windows CRLF checkout (.89 build failure): the pin
		// hash and extraction must not depend on line endings,
		// or the generated pin never matches on Windows.
		const text = readSource(source).replace(/\r\n/g, '\n');
		hash.update(source);
		hash.update('\0');
		hash.update(text);
		hash.update('\0');
		for (const identifier of identifiersIn(text)) {
			if (identifier.length < 3 || EXCLUDE.has(identifier)) continue;
			if (!STEM.test(identifier) && !SUFFIX.test(identifier)) continue;
			vocabulary.add(identifier);
		}
	}
	return {vocabulary: [...vocabulary].sort(), sourceHash: hash.digest('hex')};
}

export function renderGenerated({vocabulary, sourceHash}) {
	return `// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GENERATED by active-surface-vocabulary-harvest.mjs — do
 * not edit by hand. Regenerate:
 *   node fluxer_desktop/scripts/active-surface-vocabulary-harvest.mjs
 * Sources: mechanically discovered in the harvest script
 * (${HARVEST_SOURCES.length} files: producer-home modules with a
 * debug-snapshot marker, AudioDebug home, voice
 * diagnostics).
 * Vocabulary: ${vocabulary.length} identifiers.
 */
export const VOCABULARY_SOURCE_HASH = '${sourceHash}';
export const HARVESTED_VOCABULARY = [
${vocabulary.map((word) => `\t'${word}',`).join('\n')}
];
`;
}

function main() {
	const harvested = harvestVocabulary();
	writeFileSync(fileURLToPath(GENERATED), renderGenerated(harvested));
	console.log(
		`harvested vocabulary=${harvested.vocabulary.length} sources=${HARVEST_SOURCES.length} hash=${harvested.sourceHash.slice(0, 12)}`,
	);
}

if (process.argv[1]?.endsWith('active-surface-vocabulary-harvest.mjs')) main();
