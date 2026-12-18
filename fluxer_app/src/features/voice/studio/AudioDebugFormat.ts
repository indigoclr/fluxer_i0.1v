// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Full audio-path debug popup (2026-12-17 user proposal,
 * expanded the same day: no omissions in the problem
 * information). Reachable without developer mode from user /
 * voice-participant context menus and from Discord mode;
 * only the record-debug entries stay developer-gated. The
 * summary names the first zero hop of every chain column
 * (subscriber included) plus build version / source SHA and
 * the claim=activity=consumer window-identity booleans; the
 * sections below it carry every counter/state the owners
 * expose for capture -> engine -> PCM routing ->
 * bridge/worklet -> publication/activation -> local egress,
 * the direct share, Discord send/receive, mic-test return,
 * Monitor, meters and settings rendering.
 *
 * Personal/auth data is never rendered: names, ids, paths,
 * URLs, process/device labels, raw error/message text and
 * every token/secret/credential-shaped field are omitted by
 * the sanitizer below (counts and label-shaped reasons stay,
 * so the hop evidence survives without the identity). The
 * label shape alone is not the sanitizer: path-shaped,
 * snowflake-shaped (18-digit), GUID-shaped and token-shaped
 * strings that fit the label charset are still rejected,
 * including those shapes EMBEDDED behind a prefix or
 * separator (`user-<18 digits>`, `dev-<GUID>`, `tok-<base64>`).
 * Latency values never render either (one explicit
 * exception: the upstream connection ping/jitter of 04
 * ruling 2026-12-18 01:57 JST ruling 1, exempted by exact
 * key name in isLatencyKey because 音声デバッグ is now their
 * only home): latency stays in
 * settings, so the engine latency object and every
 * latency/tick-late/capture-ring/standing/gap-duration/
 * buffered-duration/prebuffer-duration-or-target field
 * are stripped here (the non-latency capture/proof
 * counters that ride the same engine diagnostics
 * snapshot stay).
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
	/** Monotonic receipt time: freshness verdicts judge on
	 * this clock; lastReadAtMs is only the wall stamp shown. */
	readonly lastReadMonoMs?: number | null;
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
	/** Monotonic now (performance.now) and the age clock
	 * derived from it (audioDebugAgeNowMs): displayed ages
	 * are durations, so a wall-clock step must not move them.
	 * nowMs stays the wall stamp shown as 取得時刻 only.
	 * Absent = legacy caller, ages fall back to nowMs. */
	readonly nowMonoMs?: number | null;
	readonly ageNowMs?: number | null;
	/** Build version (e.g. 2026.1216.86) when the build
	 * stamped one; anything outside the version shape is
	 * rendered 不明, never verbatim. */
	readonly buildVersion?: string | null;
	/** Full HEAD commit SHA when the build stamped one
	 * (SOURCE_SHA); non-SHA shapes render 不明. */
	readonly sourceSha?: string | null;
	/** Every chain column's ordered hops, so the summary can
	 * name each column's first zero from the copy alone.
	 * A null hop is unknown / not applicable (skipped, never
	 * read as zero); a measured 0 is the named first zero. */
	readonly firstZeroColumns?: ReadonlyArray<AudioDebugHopColumn>;
	/** claim=activity=consumer window identity, booleans
	 * only: the window ids themselves never render. */
	readonly windowIdentity?: AudioDebugWindowIdentity | null;
}

export interface AudioDebugHopColumn {
	readonly label: string;
	/** [name, value, expected?]: expected=true is the
	 * proof/desired evidence a FIRST-hop zero needs to be
	 * named (.94 strict first-zero). */
	readonly hops: ReadonlyArray<readonly [string, number | null, boolean?]>;
}

export interface AudioDebugWindowIdentity {
	readonly claimEqualsActivity: boolean | null;
	readonly claimEqualsConsumer: boolean | null;
	readonly activityEqualsConsumer: boolean | null;
	readonly allEqual: boolean | null;
}

/**
 * Window-identity match booleans from the three owner ids
 * (PCM target claim, activity owner, consumer destination).
 * Ids are compared here and never returned: the copy proves
 * whether the same window owns all three hops without
 * exposing which window it is. A pair with either side
 * absent is null (unknown), never false.
 */
export function audioDebugWindowIdentity(input: {
	readonly claimWindowId: number | null | undefined;
	readonly activityWindowId: number | null | undefined;
	readonly consumerWindowId: number | null | undefined;
}): AudioDebugWindowIdentity {
	const pair = (a: number | null | undefined, b: number | null | undefined): boolean | null =>
		a == null || b == null ? null : a === b;
	const claimEqualsActivity = pair(input.claimWindowId, input.activityWindowId);
	const claimEqualsConsumer = pair(input.claimWindowId, input.consumerWindowId);
	const activityEqualsConsumer = pair(input.activityWindowId, input.consumerWindowId);
	const allEqual =
		claimEqualsActivity == null || claimEqualsConsumer == null
			? null
			: claimEqualsActivity && claimEqualsConsumer;
	return {claimEqualsActivity, claimEqualsConsumer, activityEqualsConsumer, allEqual};
}

/**
 * First measured-zero hop of one column, or null when every
 * known hop moved. Unknown (null / non-finite) hops are
 * skipped, never named as the break; a subscriber hop at 0
 * is named like any other zero.
 */
export function audioDebugFirstZeroHop(
	hops: ReadonlyArray<readonly [string, number | null, boolean?]>,
): string | null {
	// Strict (.94): a first-hop zero is named only with
	// expected (desired/proof) evidence; a downstream zero
	// only when the upstream hop moved sustained (>=5
	// frames/packets), never on a transient or silent chain.
	let upstream: number | null = null;
	for (const [name, value, expected] of hops) {
		if (value == null || !Number.isFinite(value)) continue;
		if (value <= 0) {
			if (upstream == null) return expected === true ? name : null;
			return upstream >= 5 ? name : null;
		}
		upstream = value;
	}
	return null;
}

/**
 * Hop names the summary and the owners' firstZeroHop /
 * firstZeroByScope verdicts actually emit (code constants in
 * this file, StudioPcmContent and StudioIpc, never user
 * data). Exact matches always render: the previous
 * mixed-case-plus-digit length rule turned
 * bus252RoutingOffered / bus252PreloadAcked /
 * bus252ConsumerAccepted into `other`, so the copy named
 * the broken column but not the broken hop.
 */
export const AUDIO_DEBUG_KNOWN_HOPS: ReadonlySet<string> = new Set([
	'subscriber',
	'accepted',
	'consumed',
	'worklet-drawn',
	'worklet-rendered-non-silent',
	'fixedCaptureFrames',
	'additionalCaptureFrames',
	'shareCaptureFrames',
	'bus1RoutingOffered',
	'bus1IpcSent',
	'bus1PreloadAcked',
	'bus1ConsumerAccepted',
	'bus2RoutingOffered',
	'bus2IpcSent',
	'bus2PreloadAcked',
	'bus2ConsumerAccepted',
	'udpPackets',
	'reorderReleasedPackets',
	'decodedPackets',
	'mainSinkFrames',
	'bus252RoutingOffered',
	'bus252IpcSent',
	'bus252PreloadAcked',
	'bus252ConsumerAccepted',
	'rendererWorkletSinkFrames',
	'bus252RoutingOfferedCumulative',
	'bus252ConsumerAcceptedCumulative',
	'engineTapGenerated',
	'adapterPushAttempted',
	'adapterAccepted',
	'adapterSentFrames',
	'opusPacketsSent',
	'engineTapGeneratedCumulative',
	'adapterAcceptedCumulative',
	// .94 discard reasons / stall classifications / send diag
	'send-gate-rejection',
	'report-incomplete',
	'report-missing-fields',
	'retiring-diagnostics-inconsistent',
	'future-emission-stamp',
	'seq-gap',
	'stopping-engine',
	'duplicate-seq-contradiction',
	'seq-regression',
	'suppression-generation-regression',
	'proof-generation-regression',
	'counter-regression',
	'emission-stamp-regression',
	'proof-generation-without-episode-advance',
	'proof-code-without-episode-advance',
	'transition-generation-advance-unfunded-discarded',
	'transition-episode-advance-unfunded',
	'transition-episode-jump-exceeds-funding',
	'not-receiving',
	'flowing',
	'tick-wedge',
	'sink-wedge',
	'no-subscription',
	'subscription-or-udp-dead',
	'upstream-silence',
	'tick-not-started',
	'sink-not-started',
	'no-rtp-yet',
	'busStrip',
	'masterOut',
]);

/**
 * One separator-free segment that reads as a random token,
 * not a camel/kebab word sequence. Camel labels are words
 * (one capital per ~5 letters, at most a bus/version digit
 * run or two: bus252ConsumerAcceptedCumulative,
 * screenShareAv1OptOutMigratedV1, HTMLInputElement); random
 * alphanumeric is short capitalized fragments
 * (Ab3dEf6hIjKlMn…) and/or digits scattered through it.
 * Only long segments are judged: short enums (x64, h264,
 * sha256, voice:3) are never token-shaped.
 */
function isTokenShapedSegment(segment: string): boolean {
	if (segment.length < 12) return false;
	// Capitalized 2-letter fragments (Ab, Ef, Ij, Kl…): a few
	// ride legit tails (AgeMs, PeakDb), a segment mostly made
	// of them is base64-shaped, with or without digits.
	const shortCapitals = segment.match(/[A-Z][a-z](?=[A-Z0-9]|$)/g) ?? [];
	if (shortCapitals.length >= 4 && shortCapitals.length * 2 >= segment.length * 0.4) return true;
	const digitRuns = segment.match(/\d+/g) ?? [];
	if (digitRuns.length === 0 || !/[A-Za-z]/.test(segment)) return false;
	// Digits scattered in 3+ places, or in 2 places without
	// camel words to explain them (all-lowercase random, or
	// capitalized fragments around the digits).
	if (digitRuns.length >= 3) return true;
	if (digitRuns.length === 2 && (!/[A-Z]/.test(segment) || shortCapitals.length >= 2)) return true;
	return false;
}

/**
 * Reason/mode strings are internal labels; anything outside
 * the label shape is not displayed. The charset excludes
 * '/' and '.' so path-shaped (`a/b/c`, `../x`), JWT-shaped,
 * URL/email-shaped and filename-shaped values cannot pass.
 * Secret shapes are then rejected ANYWHERE in the string,
 * not only anchored: a prefix or separator used to smuggle
 * them through (`user-<18 digits>`, `id<18 digits>`,
 * `device-<GUID>`, `key-<long hex>`, `tok-<base64>`,
 * `tel-<phone>`). Digit runs of 6+, GUIDs, hex runs of 16+,
 * known credential prefixes with a tail and token-shaped
 * segments are all `other`. A short `0x…` error code
 * (0x80070005) is a code, not a secret, and stays; legit
 * kebab/snake/camel labels and field names (bus252…,
 * inputVolumeMigratedToFixedTrackV1, token-missing) stay
 * too. No shape rule can tell a word-shaped username from a
 * reason, which is why identity keys are dropped by name in
 * formatAudioDebugValue instead of guessed at here.
 */
export function audioDebugLabel(value: string | null | undefined): string {
	if (value == null || value === '') return 'なし';
	if (AUDIO_DEBUG_KNOWN_HOPS.has(value)) return value;
	if (!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(value)) return 'other';
	// Judge the string with short hex error codes blanked, so
	// 0x80070005 does not read as an 8-digit id (a longer
	// 0x… run is not a code and is judged whole).
	const judged = value.replace(/0x[0-9a-f]{4,8}(?![0-9A-Za-z])/gi, '0x');
	if (/\d{6,}/.test(judged)) return 'other';
	// Separator-split ids/phones (090-1234-5678, a snowflake
	// in chunks) and MAC-shaped strings: no internal label
	// carries 11+ digits in total.
	if ((judged.match(/\d/g) ?? []).length >= 11) return 'other';
	if (/(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i.test(judged)) return 'other';
	if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(judged)) return 'other';
	if (/[0-9a-f]{16,}/i.test(judged)) return 'other';
	if (/(^|[:_-])(sk|ghp|gho|ghu|ghs|ghr|xox[baprs]|bearer)[:_-][A-Za-z0-9]{8,}/i.test(judged)) {
		return 'other';
	}
	if (/github[_-]pat[_-]/i.test(judged) || /AKIA[0-9A-Z]{12,}/.test(judged)) return 'other';
	if (judged.split(/[:_-]/).some(isTokenShapedSegment)) return 'other';
	return value;
}

/** Build version only in its stamped shape (or the dev
 * placeholder); a path/token probe in this field is 不明. */
function buildVersionText(value: string | null | undefined): string {
	if (value == null || value === '') return '不明';
	if (value === 'dev') return 'dev';
	return /^\d{4}\.\d{1,4}\.\d{1,4}([-.][0-9A-Za-z]{1,16})?$/.test(value) ? value : '不明';
}

/** HEAD SHA only as a full 40-hex commit id. */
function sourceShaText(value: string | null | undefined): string {
	if (value == null || value === '') return '不明';
	return /^[0-9a-f]{40}$/.test(value) ? value : '不明';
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

/** Age clock: one wall/monotonic anchor pair, then only the
 * monotonic difference advances it. Owner stamps are wall
 * epoch values, so ages need a wall-shaped now — but a raw
 * Date.now() now let an NTP/manual step freeze a stale
 * snapshot fresh (step back) or age everything by hours
 * (step forward). Anchored, a step moves no displayed age;
 * a stamp an owner wrote after the step reads 時刻ずれ or
 * old by the step, never a fabricated fresh age. */
export interface AudioDebugClockAnchor {
	readonly wallMs: number;
	readonly monoMs: number;
}

export function audioDebugAgeNowMs(anchor: AudioDebugClockAnchor, monoMs: number): number {
	if (!Number.isFinite(anchor.wallMs) || !Number.isFinite(anchor.monoMs) || !Number.isFinite(monoMs)) {
		return anchor.wallMs;
	}
	return anchor.wallMs + Math.max(0, monoMs - anchor.monoMs);
}

/** Read age straight from the monotonic receipt stamp when
 * both sides exist: exact duration, no wall clock at all. */
function readAgeText(state: AudioDebugReadState, ageNowMs: number, nowMonoMs: number | null | undefined): string {
	if (state.lastReadMonoMs != null && Number.isFinite(state.lastReadMonoMs) && nowMonoMs != null && Number.isFinite(nowMonoMs)) {
		if (state.lastReadMonoMs > nowMonoMs) return '不明（時刻ずれ）';
		return `${Math.floor((nowMonoMs - state.lastReadMonoMs) / 1000)}秒前`;
	}
	return ageText(state.lastReadAtMs, ageNowMs);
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
	/(token|secret|password|passwd|credential|authorization|cookie|api[-_]?key|private[-_]?key|base64|path|url|uri|name|label|title|topic|content|body|username|avatar|icon|email|phone|address|bottag|guid|uuid|ssrc|webhook|retiringcapturesource)/i;

/** Prebuffer evidence shapes that merely carry a duration
 * unit in their name: stamps/freshness (…AtMs/…SinceMs/
 * …AgeMs), counts (…Count, target-change counts) and
 * threshold counts (prebuffersOver50Ms). These stay even
 * though the duration/target shapes below strip. */
function isPrebufferEvidenceKey(key: string): boolean {
	return (
		/(?:[Aa]t|[Ss]ince|[Aa]ge)(?:Ms|Us|Ns)(?:$|[A-Z_-])/.test(key) ||
		/(?:^|[_-])(?:at|since|age)[_-](?:ms|us|ns)(?:$|[_-])/i.test(key) ||
		/(?:Counts?|Changes|Updates|Adjustments)(?!(?:Ms|Us|Ns)(?:$|[A-Z_-]))(?=$|[A-Z_-])/.test(key) ||
		/(?:^|[_-])(?:counts?|changes|updates|adjustments)(?![_-](?:ms|us|ns)(?:$|[_-]))(?:$|[_-])/i.test(key) ||
		/(?:Over|Under|Above|Below)\d+(?:Ms|Us|Ns)(?:$|[A-Z_-])/.test(key) ||
		/(?:^|[_-])(?:over|under|above|below)[_-]?\d+[_-]?(?:ms|us|ns)(?:$|[_-])/i.test(key)
	);
}

/**
 * Prebuffer duration/target shapes (see isLatencyKey doc).
 * Shape-based, never a blanket prebuffer drop: counts,
 * booleans, frame counts and stamps beside the target are
 * the hop evidence and survive. A prebuffer CONTAINER
 * (object/array value) also survives so its counts stay,
 * but its duration/target children (targetMs, duration,
 * ms, …) strip via inPrebufferContext; a bare numeric/
 * string prebuffer is a depth value and strips whole.
 */
function isPrebufferLatencyKey(key: string, value: unknown, inPrebufferContext: boolean): boolean {
	const prebuffer = /pre[-_]?buffer/i.test(key);
	if (!prebuffer && !inPrebufferContext) return false;
	if (isPrebufferEvidenceKey(key)) return false;
	if (!prebuffer) {
		// Duration/target child of a prebuffer container.
		return (
			/(?:[Tt]arget|[Dd]uration|[Tt]imeout|[Ww]indow|[Dd]epth|[Dd]elay|[Ss]tep|[Ll]ength|[Ss]tanding|[Ss]ize|[Cc]apacity|Ms|Us|Ns)(?:$|[A-Z_-])/.test(
				key,
			) ||
			/(?:^|[_-])(?:target|duration|timeout|window|depth|delay|step|length|standing|size|capacity|ms|us|ns|seconds?|secs?)(?:$|[_-])/i.test(
				key,
			)
		);
	}
	if ((typeof value === 'number' || typeof value === 'string') && /pre[-_]?buffer$/i.test(key)) {
		return true;
	}
	return (
		// Unit-suffixed durations, camel or snake/kebab
		// (prebufferTargetMs, max_prebuffer_us, PREBUFFER_MS).
		/(?:Ms|Us|Ns)(?:$|[A-Z_-])/.test(key) ||
		/[_-](?:ms|us|ns)(?:$|[_-])/i.test(key) ||
		/(?:Seconds?|Secs?|Millis(?:econds?)?|Micros(?:econds?)?|Nanos(?:econds?)?)(?:$|[A-Z_-])/.test(key) ||
		/[_-](?:seconds?|secs?|millis(?:econds?)?|micros(?:econds?)?|nanos(?:econds?)?)(?:$|[_-])/i.test(key) ||
		// Bare latency nouns, with or without a frame/sample
		// tail (prebufferTarget, prebuffer_target_frames,
		// prebufferDuration, prebufferTimeout, targetPrebuffer).
		/[Pp]re[-_]?[Bb]uffer[A-Za-z0-9_-]*?(?:[Tt]arget|[Dd]uration|[Tt]imeout|[Ww]indow|[Dd]epth|[Dd]elay|[Ss]tep|[Ll]ength|[Ss]tanding|[Ss]ize|[Cc]apacity)(?:$|[A-Z_-])/.test(
			key,
		) ||
		/pre[-_]?buffer(?:[_-][a-z0-9]+)*?[_-](?:target|duration|timeout|window|depth|delay|step|length|standing|size|capacity)(?:$|[_-])/i.test(
			key,
		) ||
		/(?:Target|Duration|Timeout|Window|Depth|Delay|Step|Length|Standing|Size|Capacity)[A-Za-z0-9_-]*?pre[-_]?buffer(?:Frames|Samples|Packets|Bytes)?(?:$|[^A-Za-z0-9])/i.test(
			key,
		)
	);
}

/**
 * Latency stays in settings (2026-12-17 user instruction),
 * but the engine snapshot dumped here carried it raw: the
 * whole `latency` object (total/path/slot samples),
 * `levels` and diagnostics tick-late / capture-ring /
 * engine-process values, and worklet standing / jitter /
 * RTT fields in renderer sections. Those fields are
 * stripped by name at any depth, including the Discord
 * receive adaptive-jitter window / jitter p95
 * (receiveAdaptiveWindowMs / receiveJitterP95Ms, which ride
 * the Discord snapshot beside the receive hop counters and
 * stay in their settings/mixer placement). Inter-frame gap
 * durations (maxGapMs / pcmLastGapMs / maxFrameArrivalGapMs /
 * pcmGapMaxMsByBus, whose per-bus values would otherwise leak
 * under anonymized record keys) and buffered durations
 * (maxBufferedDurationMs / bufferedDurationUs) are latency
 * too and strip the same way; the gap/buffer COUNTS beside
 * them (gapsOver50Ms / pcmGapsOver50Ms / invalidJitterGaps /
 * receiveDtxGapFrames / bufferedCount / maxBufferedPackets)
 * and …AtMs/…SinceMs stamps are problem evidence and stay.
 * Prebuffer durations/targets are latency the same way:
 * the native capture bridge stats carry prebufferTargetMs,
 * and every camel/snake/kebab prebuffer duration shape
 * (prebufferMs / prebuffer_us / maxPrebufferMs /
 * prebuffer_target / prebufferDuration / timeout / step /
 * window / depth, a bare numeric prebuffer depth, and
 * duration/target children of a prebuffer container) strips
 * at any depth. Prebuffer counts and state are evidence,
 * not latency, and stay: rebufferCount / prebufferCount /
 * prebufferReprimes, the prebuffered/prebuffering booleans,
 * frame counts (like maxBufferedPackets above), threshold
 * counts (prebuffersOver50Ms), target-change counts and
 * …AtMs/…AgeMs stamps/freshness.
 * The diagnostics CONTAINER keeps its owner name
 * (`latencyDiagnostics`): the capture
 * frames, stall latches, suppression/proof and retiring
 * counters riding that 1 Hz snapshot are problem evidence,
 * not latency, and dropping the container would delete the
 * capture column's source. Freshness ages (…AgeMs), leases
 * and retry schedules are not audio latency and stay.
 */
function isLatencyKey(key: string, value: unknown, inPrebufferContext: boolean): boolean {
	if (key === 'latencyDiagnostics') return false;
	// Same container rule for engineStatus.discordReceiveLatency
	// (ruling 2 wiring): the container keeps its owner name so
	// receiving / voiceStatus state stays readable, while its
	// adaptiveWindowMs / jitterP95Ms values strip below.
	if (key === 'discordReceiveLatency') return false;
	// Explicit exception (04 ruling 2026-12-18 01:57 JST
	// ruling 1): the upstream connection-details ping/jitter
	// aggregated into 音声デバッグ (VoiceConnectionDebugSection)
	// render by exact key name only. Every other ping/jitter
	// duration (pingMs, workletJitterMs, receiveJitterP95Ms,
	// the Discord adaptive window, tick-late totals) is a
	// ruling-2 latency value and still strips below; its home
	// is the settings latency lines, never this copy.
	if (key === 'currentPingMs' || key === 'averagePingMs' || key === 'jitterMs') return false;
	// Late-tick COUNTS are problem evidence, not a latency
	// value (the durations tickLateMs/tickLateTotalMs beside
	// them still strip): the settings latency lines no longer
	// carry cumulative counters, so this is their only home.
	if (key === 'tickLateCount' || key === 'tickLateLostTicks') return false;
	// Discord arrival-excess COUNTS (receiveArrivalGapExcessOver20Ms
	// etc.): threshold counts, not durations, but the singular
	// Gap...Ms shape below stripped them from every copy, so the
	// .91 receive log carried raw gaps with no cadence-normalized
	// distribution. The MaxMs duration beside them still strips.
	if (/^receiveArrivalGapExcessOver\d+Ms$/.test(key)) return false;
	// Jitter-buffer emitted COUNT is PLC evidence (.94 send
	// crackle), not a delay value; jitterBufferDelayMs beside
	// it still strips via the jitterBuffer shape below.
	if (key === 'jitterBufferEmittedCount') return false;
	// Change-point STAMPS (.95 long run), not durations: the
	// gap/jitter shapes below would strip first/last positions
	// whose whole purpose is separating a startup transient
	// from an unrecovered tail. Exact keys only; every gap
	// duration and jitter value beside them still strips.
	if (
		key === 'firstGapOver50MonoMs' ||
		key === 'lastGapOver50MonoMs' ||
		key === 'lastSeqGapMonoMs' ||
		key === 'firstJitterInvalidMonoMs' ||
		key === 'lastJitterInvalidMonoMs' ||
		key === 'jitterInvalidWindows' ||
		key === 'maxConsecutiveJitterInvalidWindows'
	) {
		return false;
	}
	return (
		/latency/i.test(key) ||
		key === 'captureMs' ||
		/^(tickLate|captureRing|engineProcessMs|measuredCaptureMs)/.test(key) ||
		/(StandingMs|jitterBuffer|AdaptiveWindowMs$|Jitter[A-Za-z0-9]*Ms$|Ping[A-Za-z0-9]*Ms$|roundTrip|rttMs|estimated[A-Za-z]*Ms$|compensationMs$|engineBlockMs$|bridgeMs$|workletMs$|pluginMs$)/i.test(
			key,
		) ||
		// Gap durations only: Gap<Word>Ms/Us as a whole segment
		// (maxGapMs, pcmGapMaxMsByBus), never the plural count
		// (gapsOver50Ms, invalidJitterGaps), frame counts
		// (receiveDtxGapFrames) or stamps (…GapAtMs/…GapSinceMs).
		/Gap(?!AtMs(?:$|[A-Z])|SinceMs(?:$|[A-Z]))(?:[A-Z][A-Za-z0-9]*)?(?:Ms|Us)(?:$|[A-Z])/.test(key) ||
		/(?:^|_)gap(?!AtMs(?:$|[A-Z])|SinceMs(?:$|[A-Z]))(?:[A-Z][A-Za-z0-9]*)?(?:Ms|Us)(?:$|[A-Z])/.test(key) ||
		/(?:^|_)gap(?:_[a-z0-9]+)*_(?:ms|us)(?:_|$)/.test(key) ||
		// Buffered durations only (maxBufferedDurationMs,
		// bufferedDurationUs), never buffered counts
		// (bufferedCount, maxBufferedPackets) or stamps.
		/(?:Buffered|buffered)(?!AtMs(?:$|[A-Z])|SinceMs(?:$|[A-Z]))[A-Za-z0-9]*(?:Ms|Us)(?:$|[A-Z])/.test(key) ||
		/buffered(?:_[a-z0-9]+)*_(?:ms|us)(?:_|$)/.test(key) ||
		// Prebuffer durations/targets only; counts, booleans,
		// frame counts and stamps stay (isPrebufferLatencyKey).
		isPrebufferLatencyKey(key, value, inPrebufferContext)
	);
}

/** Evidence fields whose names merely resemble sensitive
 * ones (booleans/counts, never identity or free text). */
const SENSITIVE_KEY_EXCEPTIONS: ReadonlySet<string> = new Set([
	'messageContentEnabled',
	'messageContent',
	'contentProofReason',
	'pcmContent',
	'pcmFedContent',
	'masterContentCounters',
	'shareDirectContentCounters',
	// AudioDebugSession counts/timings whose names merely
	// contain name/content/uri: a device-label-presence
	// count (the labels themselves never enter), the paint
	// and DOM timings, and the measuring flag itself.
	// Without the exception they silently vanished from
	// the completeness copy.
	// Discord receive SSRC counters: counts of held/recovered/
	// expired unknown-SSRC packets and of distinct SSRCs, never
	// an SSRC value. Without the exception the ssrc sensitive
	// pattern silently dropped them from the aggregation home
	// when the Discord-mode line stopped carrying them.
	'receiveUnknownSsrcPackets',
	'receiveUnknownSsrcHeldPackets',
	'receiveUnknownSsrcRecoveredPackets',
	'receiveUnknownSsrcExpiredPackets',
	'receiveUdpSsrcs',
	'receiveReleasedUnknownSsrcPackets',
	'namedDevices',
	'firstContentfulPaintMs',
	'domContentLoadedMs',
	'measuring',
]);

/** Id-shaped keys (…Id / …Ids / id) carry identifiers, not
 * evidence; their counts ride sibling counters. */
function isIdKey(key: string): boolean {
	return (
		key === 'id' ||
		key === 'pid' ||
		/Ids?$/.test(key) ||
		/Pid$/.test(key) ||
		// Source-id lists that carry no Id suffix
		// (retiringNoSendSources, activeSources) leaked their
		// entries verbatim beside the count-only
		// suppressedSourceIds. Counts ride the
		// identifier-list branch below; scalar …Source enums
		// (loadSource) are labels, not ids, and stay.
		key === 'sources' ||
		/Sources$/.test(key)
	);
}

/** Record keys that are themselves identifiers (user-keyed
 * diagnostics, device-keyed maps): anonymized in order so
 * per-entry evidence stays without the identity. A key is
 * shown only when it is a plain field/reason label: path-,
 * snowflake-, GUID- and token-shaped keys fail the same
 * label check as values, and colon/digit-led keys (slot and
 * source ids) are anonymized too. Bus keys (bus1/bus252)
 * are field names, not identity. */
function isIdLikeRecordKey(key: string): boolean {
	if (/^bus\d{1,3}$/.test(key)) return false;
	return (
		audioDebugLabel(key) !== key ||
		key.includes(':') ||
		/^\d/.test(key)
	);
}

const MAX_DEPTH = 8;

function numberText(value: number): string {
	if (!Number.isFinite(value)) return '不明';
	// Snowflake-scale integers (18-digit ids carried as
	// numbers) are identity, not counters: epoch-ms stamps
	// (~1.7e12) and byte/frame counters stay far below this.
	if (Number.isInteger(value) && Math.abs(value) >= 1e15) return 'other';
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
	return formatAudioDebugValueInner(value, nowMs, depth, false);
}

function formatAudioDebugValueInner(
	value: unknown,
	nowMs: number,
	depth: number,
	inPrebufferContext: boolean,
): string {
	if (value === undefined) return '不明';
	if (value === null) return 'なし';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') return numberText(value);
	if (typeof value === 'string') return audioDebugLabel(value);
	if (depth >= MAX_DEPTH) return '…';
	if (Array.isArray(value)) {
		if (value.length === 0) return '[]';
		return `[${value
			.map((entry) => formatAudioDebugValueInner(entry, nowMs, depth + 1, inPrebufferContext))
			.join(', ')}]`;
	}
	if (typeof value === 'object') {
		const parts: Array<string> = [];
		let anonymized = 0;
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (entry === undefined) continue;
			if (isLatencyKey(key, entry, inPrebufferContext)) continue;
			// Free-text error/reason messages never render: they
			// became `other` (unreadable) and can carry device /
			// process names. Their label-shaped siblings
			// (…LastErrorStage/OpenStage/Code, proofCode, spawn
			// last-failure reason, stage counters) name the
			// failure instead, so dropping the prose loses no
			// hop evidence.
			if (/lastError$/i.test(key) || key === 'audioShareProofReason') continue;
			if (!SENSITIVE_KEY_EXCEPTIONS.has(key) && (SENSITIVE_KEY.test(key) || isIdKey(key))) {
				// Identifier lists keep their count: how many
				// sources/slots are affected is hop evidence,
				// which ones they are is identity.
				if (Array.isArray(entry)) parts.push(`${key}件数=${entry.length}`);
				continue;
			}
			const shownKey = isIdLikeRecordKey(key) ? `#${++anonymized}` : key;
			let rendered = formatAudioDebugValueInner(
				entry,
				nowMs,
				depth + 1,
				inPrebufferContext || /pre[-_]?buffer/i.test(key),
			);
			// Epoch stamps also carry their age: freshness is
			// the diagnostic question, not the raw clock value.
			if (
				typeof entry === 'number' &&
				/(AtMs|atMs)$/.test(key) &&
				// Same-clock stamps only: monotonic *AtMs fields
				// (PCM content lastFrameAtMs / windowCompletedAtMs
				// are performance.now) annotated against wall now
				// read as decades old, a fabricated age. A stamp
				// more than ~10 years behind now is another clock,
				// not an old event in this session.
				entry > 0 &&
				nowMs - entry < 315_576_000_000 &&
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

function readText(label: string, state: AudioDebugReadState, nowMs: number, nowMonoMs?: number | null): Array<string> {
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
		`${label}取得: ${status} 最終${readAgeText(state, nowMs, nowMonoMs)} 試行${count(state.attempts)} 失敗${count(state.failures)} 期限切れ${count(state.timeouts)} 遅延破棄${count(state.discardedLate)} ブリッジ不在確認${count(state.absentChecks)}`,
	];
	if (state.snapshot !== undefined) {
		lines.push(`${label}: ${formatAudioDebugValue(state.snapshot, nowMs)}`);
	}
	return lines;
}

/**
 * One summary line naming every column's first zero, so the
 * copy alone (no owner code at hand) says where each chain
 * stopped. All-known-hops-moved is なし; a column with no
 * known hop at all is 不明, never なし.
 */
function firstZeroSummaryLines(
	columns: ReadonlyArray<AudioDebugHopColumn> | undefined,
): Array<string> {
	if (columns == null || columns.length === 0) return ['最初の0: 不明（列未取得）'];
	const parts = columns.map((column) => {
		const firstZero = audioDebugFirstZeroHop(column.hops);
		if (firstZero != null) return `${column.label}=${audioDebugLabel(firstZero)}`;
		const anyKnown = column.hops.some(([, value]) => value != null && Number.isFinite(value));
		return `${column.label}=${anyKnown ? 'なし' : '不明'}`;
	});
	return [`最初の0: ${parts.join(' ')}`];
}

function recordOf(value: unknown): Record<string, unknown> | null {
	return value != null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function numberOf(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Capture + engine/main upstream columns from the engine
 * snapshot, so a renderer `subscriber=0` copy also says
 * whether capture ever delivered frames and whether engine
 * PCM ever reached main routing (previously the summary
 * started at the renderer subscriber). Scope-pure by
 * column, never one mixed chain: capture frames are
 * engine-process cumulative (reset on engine restart, and
 * fixed / additional / share are parallel captures, so each
 * is its own column, not hops of each other), while bus
 * routing offered / IPC sent / preload acked / consumer
 * accepted are main cumulative. Absent snapshot, absent
 * diagnostics (engine stopped) or malformed fields stay
 * null: 不明, never a measured 0. A measured 0 names its
 * hop, including an unconfigured additional/share capture,
 * exactly like the inactive share columns below.
 */
export function audioDebugEngineUpstreamColumns(
	engineSnapshot: unknown,
): Array<AudioDebugHopColumn> {
	const snapshot = recordOf(engineSnapshot);
	const diagnostics = recordOf(snapshot?.latencyDiagnostics);
	const consumerDebug = recordOf(snapshot?.pcmConsumerDebug);
	const busColumn = (label: string, bus: string, expected: boolean): AudioDebugHopColumn => {
		const totals = recordOf(consumerDebug?.[bus]);
		return {
			label,
			hops: [
				[`${bus}RoutingOffered`, numberOf(totals?.routingOfferedFrames), expected],
				[`${bus}IpcSent`, numberOf(totals?.ipcSentFrames)],
				[`${bus}PreloadAcked`, numberOf(totals?.preloadAckedFrames)],
				[`${bus}ConsumerAccepted`, numberOf(totals?.consumerAcceptedFrames)],
			],
		};
	};
	return [
		{
			label: '固定捕捉（エンジン累積）',
			hops: [['fixedCaptureFrames', numberOf(diagnostics?.fixedCaptureFrames), diagnostics != null]],
		},
		{
			label: '追加捕捉（エンジン累積）',
			hops: [[
				'additionalCaptureFrames',
				numberOf(diagnostics?.additionalCaptureFrames),
				diagnostics?.additionalCaptureAgeMs != null ||
					diagnostics?.additionalCaptureStalled != null,
			]],
		},
		{
			label: '共有捕捉（エンジン累積）',
			hops: [[
				'shareCaptureFrames',
				numberOf(diagnostics?.shareCaptureFrames),
				diagnostics?.audioShareWanted === true &&
					diagnostics?.audioShareProofShareable === true,
			]],
		},
		busColumn(
			'Master上流main（累積）',
			'bus1',
			(numberOf(diagnostics?.fixedCaptureFrames) ?? 0) >= 5,
		),
		busColumn(
			'共有上流main（累積）',
			'bus2',
			(numberOf(diagnostics?.shareCaptureFrames) ?? 0) >= 5 &&
				diagnostics?.audioShareProofShareable === true,
		),
	];
}

/**
 * Discord main-side columns, one counter scope per column,
 * mirroring StudioIpc's scopedFirstZeroHops hops exactly.
 * The renderer used to re-derive these chains from the
 * cumulative bus-252 / send-tap fields beside the episode
 * adapter fields (and the connection-cumulative Opus count),
 * so frames from a previous join masked this episode's zero
 * and shifted the blame downstream. Receive and send are
 * episode only (lease/tap `episode` hops); Opus dispatch is
 * connection-cumulative and gets its own column instead of
 * closing the episode chain. Absent/malformed hops stay
 * null (不明), never zero.
 */
export function audioDebugDiscordChainColumns(
	engineSnapshot: unknown,
): Array<AudioDebugHopColumn> {
	const consumerDebug = recordOf(recordOf(engineSnapshot)?.pcmConsumerDebug);
	const discordChain = recordOf(consumerDebug?.discordChain);
	const receive = recordOf(discordChain?.receive);
	const send = recordOf(discordChain?.sendBus253);
	const sendEpisode = recordOf(send?.episode);
	const bus252Episode = recordOf(recordOf(consumerDebug?.bus252Receive)?.episode);
	return [
		{
			label: 'Discord受信main（episode）',
			hops: [
				['udpPackets', numberOf(receive?.udpPackets), (numberOf(receive?.speakingUsers) ?? 0) > 0],
				['reorderReleasedPackets', numberOf(receive?.reorderReleasedPackets)],
				['decodedPackets', numberOf(receive?.decodedPackets)],
				['mainSinkFrames', numberOf(receive?.mainSinkFrames)],
				['bus252RoutingOffered', numberOf(bus252Episode?.routingOfferedFrames)],
				['bus252IpcSent', numberOf(bus252Episode?.ipcSentFrames)],
				['bus252PreloadAcked', numberOf(bus252Episode?.preloadAckedFrames)],
				['bus252ConsumerAccepted', numberOf(bus252Episode?.consumerAcceptedFrames)],
				['rendererWorkletSinkFrames', numberOf(receive?.rendererWorkletSinkFrames)],
			],
		},
		{
			label: 'Discord送信main（episode）',
			hops: [
				[
					'engineTapGenerated',
					numberOf(sendEpisode?.generatedFrames),
					discordChain?.activityDiscordSending === true,
				],
				['adapterPushAttempted', numberOf(sendEpisode?.adapterPushAttemptedFrames)],
				['adapterAccepted', numberOf(sendEpisode?.adapterAcceptedFrames)],
				['adapterSentFrames', numberOf(send?.adapterSentFrames)],
			],
		},
		{
			label: 'Discord送信opus（接続累積）',
			hops: [[
				'opusPacketsSent',
				numberOf(send?.opusPacketsSent),
				(numberOf(sendEpisode?.adapterAcceptedFrames) ?? 0) >= 5,
			]],
		},
	];
}

function matchText(value: boolean | null): string {
	return value === true ? '一致' : value === false ? '不一致' : '不明';
}

/** claim=activity=consumer as booleans only (ids omitted). */
function windowIdentityLines(
	identity: AudioDebugWindowIdentity | null | undefined,
): Array<string> {
	if (identity == null) return ['window同一性（claim=activity=consumer）: 不明'];
	return [
		`window同一性（claim=activity=consumer）: ${matchText(identity.allEqual)}` +
			`（claim=activity:${matchText(identity.claimEqualsActivity)}` +
			` claim=consumer:${matchText(identity.claimEqualsConsumer)}` +
			` activity=consumer:${matchText(identity.activityEqualsConsumer)}）`,
	];
}

export function formatAudioDebug(input: AudioDebugInput): string {
	const ageNowMs = input.ageNowMs != null && Number.isFinite(input.ageNowMs) ? input.ageNowMs : input.nowMs;
	const lines = [
		'音声デバッグ（全ホップ・省略なし／個人・認証情報は除外／レイテンシは設定表示、接続ping/jitterのみ明示例外で本欄）',
		// Copy evidence needs its capture instant: counters
		// without a clock cannot be paired before/after.
		`取得時刻: ${Number.isFinite(input.nowMs) ? new Date(input.nowMs).toISOString() : '不明'}`,
		`版: ${buildVersionText(input.buildVersion)} HEAD: ${sourceShaText(input.sourceSha)}`,
		...firstZeroSummaryLines(input.firstZeroColumns),
		...windowIdentityLines(input.windowIdentity),
		`送信トラック: ${presence(input.masterPublicationPresent)}`,
		`Master OUT到達: PCM ${count(input.bus1Frames)}f`,
		`publish: 試行${count(input.masterPublishAttempts)} 成功${count(input.masterPublishes)}`,
		`活性化: 試行${count(input.activationAttempts)} 証明${count(input.activationProofs)} 失敗${count(input.activationFailures)}`,
		`送信状態: ${audioDebugLabel(input.voiceMode)}/${audioDebugLabel(input.voiceReason)}（状態${ageText(input.voicePublishedAtMs, ageNowMs)}・sender証明${ageText(input.senderProofAtMs, ageNowMs)}）`,
		`gate拒否: ${count(input.gateRefusals)} 最終${audioDebugLabel(input.lastGateReason)}`,
		`拒否内訳（全件）: ${allGateRefusals(input.gateRefusalsByReason)}`,
		`localEgress: ${count(input.senderLocalEgressBytesSent)}B/${count(input.senderLocalEgressPacketsSent)}pkt（SFU確認ではない）`,
		`共有: ${audioDebugLabel(input.shareMode)}/${audioDebugLabel(input.shareReason)}（状態${ageText(input.sharePublishedAtMs, ageNowMs)}・sender証明${ageText(input.shareProofAtMs, ageNowMs)}） PCM ${count(input.sharePcmFrames)}f 音声pub ${count(input.sharePublishes)} 映像pub ${count(input.shareVideoPublishes)} localEgress ${count(input.shareSenderLocalEgressBytesSent)}B/${count(input.shareSenderLocalEgressPacketsSent)}pkt（SFU確認ではない）`,
		...readText('エンジン', input.engine, ageNowMs, input.nowMonoMs),
		...readText('Discord', input.discord, ageNowMs, input.nowMonoMs),
	];
	for (const section of input.sections) {
		lines.push(`[${section.title}] ${formatAudioDebugValue(section.value, ageNowMs)}`);
	}
	return lines.join('\n');
}
