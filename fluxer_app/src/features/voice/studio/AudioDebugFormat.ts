// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Full audio-path debug shown under the developer-mode
 * "Debug user" entry in user context menus (2026-12-17 user
 * proposal, expanded the same day: no omissions in the
 * problem information). The summary names the first broken
 * hop; the sections below it carry every counter/state the
 * owners expose for capture -> engine -> PCM routing ->
 * bridge/worklet -> publication/activation -> local egress,
 * the direct share, Discord send/receive, mic-test return,
 * Monitor, meters and settings rendering.
 *
 * Personal/auth data is never rendered: names, ids, paths,
 * URLs, process/device labels, raw error/message text and
 * every token/secret/credential-shaped field are omitted by
 * the sanitizer below (counts and label-shaped reasons stay,
 * so the hop evidence survives without the identity).
 */

export type AudioDebugRead = 'pending' | 'absent-bridge' | 'failed' | 'timeout' | 'ok';

/** One async diagnostic read (engineStatus / Discord state):
 * the read hop itself is evidence, with its own counters,
 * deadline outcome and snapshot age. */
export interface AudioDebugReadState {
	readonly read: AudioDebugRead;
	readonly attempts: number;
	readonly failures: number;
	readonly timeouts: number;
	readonly discardedLate: number;
	readonly absentChecks: number;
	readonly lastReadAtMs: number | null;
	readonly snapshot?: unknown;
}

export interface AudioDebugSection {
	readonly title: string;
	/** Owner snapshot/counters, or null/undefined when the
	 * owner read failed / has not reported (不明, never 0). */
	readonly value: unknown;
}

export interface AudioDebugInput {
	readonly voiceMode: string;
	readonly voiceReason: string;
	readonly voicePublishedAtMs?: number | null;
	readonly masterPublicationPresent?: boolean | null;
	readonly bus1Frames?: number | null;
	readonly masterPublishAttempts?: number | null;
	readonly masterPublishes?: number | null;
	readonly gateRefusals?: number | null;
	readonly lastGateReason?: string | null;
	readonly gateRefusalsByReason?: Readonly<Record<string, number>> | null;
	readonly activationAttempts?: number | null;
	readonly activationProofs?: number | null;
	readonly activationFailures?: number | null;
	readonly senderLocalEgressBytesSent?: number | null;
	readonly senderLocalEgressPacketsSent?: number | null;
	readonly senderProofAtMs?: number | null;
	readonly shareMode: string;
	readonly shareReason: string;
	readonly sharePublishedAtMs?: number | null;
	readonly sharePcmFrames?: number | null;
	readonly sharePublishes?: number | null;
	readonly shareVideoPublishes?: number | null;
	readonly shareSenderLocalEgressBytesSent?: number | null;
	readonly shareSenderLocalEgressPacketsSent?: number | null;
	readonly shareProofAtMs?: number | null;
	readonly engine: AudioDebugReadState;
	readonly discord: AudioDebugReadState;
	readonly sections: ReadonlyArray<AudioDebugSection>;
	readonly nowMs: number;
}

/** Reason/mode strings are internal labels; anything outside
 * the label shape (spaces, paths, names) is not displayed. */
export function audioDebugLabel(value: string | null | undefined): string {
	if (value == null || value === '') return 'なし';
	if (!/^[A-Za-z0-9][A-Za-z0-9:_./-]{0,63}$/.test(value)) return 'other';
	return value;
}

function count(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return '不明';
	return String(Math.max(0, Math.floor(value)));
}

function presence(value: boolean | null | undefined): string {
	if (value === true) return 'あり';
	if (value === false) return 'なし';
	return '不明';
}

function ageText(atMs: number | null | undefined, nowMs: number): string {
	if (atMs == null || !Number.isFinite(atMs) || atMs <= 0) return '不明';
	if (atMs > nowMs) return '不明（時刻ずれ）';
	return `${Math.floor((nowMs - atMs) / 1000)}秒前`;
}

/** Every gate-refusal reason, not a top-N: a rare reason is
 * often the one that names the broken hop. */
function allGateRefusals(byReason: Readonly<Record<string, number>> | null | undefined): string {
	const entries = Object.entries(byReason ?? {})
		.filter(([, n]) => Number.isFinite(n) && n > 0)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([reason, n]) => `${audioDebugLabel(reason)}×${count(n)}`);
	return entries.length > 0 ? entries.join(' ') : 'なし';
}

/**
 * Keys whose values must never render, however label-shaped:
 * credentials, identity, names, paths and free text. The
 * field itself is dropped; sibling counters still show.
 */
const SENSITIVE_KEY =
	/(token|secret|password|passwd|credential|authorization|cookie|api[-_]?key|private[-_]?key|path|url|uri|name|label|title|topic|content|body|username|avatar|icon|email|phone|address|bottag|retiringcapturesource)/i;

/** Evidence fields whose names merely resemble sensitive
 * ones (booleans/counts, never identity or free text). */
const SENSITIVE_KEY_EXCEPTIONS: ReadonlySet<string> = new Set([
	'messageContentEnabled',
	'messageContent',
	'contentProofReason',
	'pcmContent',
	'masterContentCounters',
	'shareDirectContentCounters',
]);

/** Id-shaped keys (…Id / …Ids / id) carry identifiers, not
 * evidence; their counts ride sibling counters. */
function isIdKey(key: string): boolean {
	return key === 'id' || key === 'pid' || /Ids?$/.test(key) || /Pid$/.test(key);
}

/** Record keys that are themselves identifiers (user-keyed
 * diagnostics, device-keyed maps): anonymized in order so
 * per-entry evidence stays without the identity. */
function isIdLikeRecordKey(key: string): boolean {
	return (
		/^\d{6,}$/.test(key) ||
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key) ||
		/^[0-9a-f]{24,}$/i.test(key) ||
		key.length > 64 ||
		/[\s\\]/.test(key)
	);
}

const MAX_DEPTH = 8;

function numberText(value: number): string {
	if (!Number.isFinite(value)) return '不明';
	if (Number.isInteger(value)) return String(value);
	return String(Math.round(value * 1000) / 1000);
}

/**
 * Render one owner value with every non-sensitive field:
 * numbers/booleans/null verbatim, label-shaped strings,
 * arrays and records recursively (id-like record keys
 * anonymized, sensitive keys dropped). Unknown/absent stays
 * 不明, distinct from a measured 0/false.
 */
export function formatAudioDebugValue(value: unknown, nowMs: number, depth = 0): string {
	if (value === undefined) return '不明';
	if (value === null) return 'なし';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') return numberText(value);
	if (typeof value === 'string') return audioDebugLabel(value);
	if (depth >= MAX_DEPTH) return '…';
	if (Array.isArray(value)) {
		if (value.length === 0) return '[]';
		return `[${value.map((entry) => formatAudioDebugValue(entry, nowMs, depth + 1)).join(', ')}]`;
	}
	if (typeof value === 'object') {
		const parts: Array<string> = [];
		let anonymized = 0;
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (entry === undefined) continue;
			if (!SENSITIVE_KEY_EXCEPTIONS.has(key) && (SENSITIVE_KEY.test(key) || isIdKey(key))) {
				// Identifier lists keep their count: how many
				// sources/slots are affected is hop evidence,
				// which ones they are is identity.
				if (Array.isArray(entry)) parts.push(`${key}件数=${entry.length}`);
				continue;
			}
			const shownKey = isIdLikeRecordKey(key) ? `#${++anonymized}` : key;
			let rendered = formatAudioDebugValue(entry, nowMs, depth + 1);
			// Epoch stamps also carry their age: freshness is
			// the diagnostic question, not the raw clock value.
			if (
				typeof entry === 'number' &&
				/(AtMs|atMs)$/.test(key) &&
				entry > 0 &&
				Number.isFinite(entry)
			) {
				rendered += `（${ageText(entry, nowMs)}）`;
			}
			parts.push(`${shownKey}=${rendered}`);
		}
		return parts.length > 0 ? parts.join(' ') : '（表示項目なし）';
	}
	return '不明';
}

function readText(label: string, state: AudioDebugReadState, nowMs: number): Array<string> {
	const status =
		state.read === 'pending'
			? '取得中'
			: state.read === 'absent-bridge'
				? 'ブリッジなし'
				: state.read === 'failed'
					? '取得失敗'
					: state.read === 'timeout'
						? '取得期限切れ'
						: '取得済み';
	const lines = [
		`${label}取得: ${status} 最終${ageText(state.lastReadAtMs, nowMs)} 試行${count(state.attempts)} 失敗${count(state.failures)} 期限切れ${count(state.timeouts)} 遅延破棄${count(state.discardedLate)} ブリッジ不在確認${count(state.absentChecks)}`,
	];
	if (state.snapshot !== undefined) {
		lines.push(`${label}: ${formatAudioDebugValue(state.snapshot, nowMs)}`);
	}
	return lines;
}

export function formatAudioDebug(input: AudioDebugInput): string {
	const lines = [
		'音声デバッグ（全ホップ・省略なし／個人・認証情報は除外）',
		`送信トラック: ${presence(input.masterPublicationPresent)}`,
		`Master OUT到達: PCM ${count(input.bus1Frames)}f`,
		`publish: 試行${count(input.masterPublishAttempts)} 成功${count(input.masterPublishes)}`,
		`活性化: 試行${count(input.activationAttempts)} 証明${count(input.activationProofs)} 失敗${count(input.activationFailures)}`,
		`送信状態: ${audioDebugLabel(input.voiceMode)}/${audioDebugLabel(input.voiceReason)}（状態${ageText(input.voicePublishedAtMs, input.nowMs)}・sender証明${ageText(input.senderProofAtMs, input.nowMs)}）`,
		`gate拒否: ${count(input.gateRefusals)} 最終${audioDebugLabel(input.lastGateReason)}`,
		`拒否内訳（全件）: ${allGateRefusals(input.gateRefusalsByReason)}`,
		`localEgress: ${count(input.senderLocalEgressBytesSent)}B/${count(input.senderLocalEgressPacketsSent)}pkt（SFU確認ではない）`,
		`共有: ${audioDebugLabel(input.shareMode)}/${audioDebugLabel(input.shareReason)}（状態${ageText(input.sharePublishedAtMs, input.nowMs)}・sender証明${ageText(input.shareProofAtMs, input.nowMs)}） PCM ${count(input.sharePcmFrames)}f 音声pub ${count(input.sharePublishes)} 映像pub ${count(input.shareVideoPublishes)} localEgress ${count(input.shareSenderLocalEgressBytesSent)}B/${count(input.shareSenderLocalEgressPacketsSent)}pkt（SFU確認ではない）`,
		...readText('エンジン', input.engine, input.nowMs),
		...readText('Discord', input.discord, input.nowMs),
	];
	for (const section of input.sections) {
		lines.push(`[${section.title}] ${formatAudioDebugValue(section.value, input.nowMs)}`);
	}
	return lines.join('\n');
}
