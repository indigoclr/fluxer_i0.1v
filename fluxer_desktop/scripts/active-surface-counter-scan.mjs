// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Active-surface counter/proof aggregation scan (2026-12-18,
 * 06 audit: the population must be fixed, never a claimed
 * grep 0).
 *
 * Population, fixed definition: every .tsx under
 *   fluxer_app/src/features/voice/
 *   fluxer_app/src/features/user/components/modals/tabs/
 *   fluxer_app/src/features/ui/action_menu/
 * as listed by `git ls-files` on those directories (directory
 * pathspecs, so top-level tab files are included — a
 * `**\/*.tsx` pathspec silently missed them). Exclusions,
 * only these two: AudioDebugMenuSection.tsx (the 音声デバッグ
 * aggregation home itself) and voice/diagnostics/ (developer
 * diagnostics popouts). Tests stay in the population and
 * classify as non-display.
 *
 * Candidate: a line matching a counter/proof pattern AND a
 * display sink on the same line (JSX interpolation, title,
 * aria, Tooltip, label/value props, returned text, warning
 * lists). Comment and import lines are not display.
 * Every candidate is classified by the rules below:
 *   状態のみ  state / user-facing value, no debug counter
 *   非表示    not rendered (logic, types, tests, logs)
 *   漏れ      debug counter/proof on a normal surface
 *   未分類    no rule matched — must be reviewed, never hidden
 * Boundary (04 ruling 2026-12-18 01:57 JST): the upstream
 * connection-details popout is abolished — ping/bitrate/
 * loss/jitter aggregate into 音声デバッグ and normal UI shows
 * a short state only, so there is deliberately NO
 * connection-details/lobby exemption rule; a
 * reintroduced detail row classifies 未分類 and fails here.
 * The pattern names ping/endpoint/connectionId explicitly
 * (06 audit 2026-12-18): without them a reintroduced
 * connection-details row matched no candidate at all and
 * the gate passed over exactly what it exists to stop.
 * Bypass hardening (06 re-audit 2026-12-18, 中高): an
 * exemption rule only covers the pattern tokens inside its
 * own matched span, and a span containing a second,
 * different pattern token covers nothing — so a debug
 * value riding on the same line as an exempt token
 * (memberCount, showVoiceConnectionId, a descriptor
 * string, a key template) stays 未分類 instead of being
 * hidden by the exemption. Exemptions are file/line-shape
 * limited. The sink set includes JSX text interpolation
 * (<div>Ping {x}</div>), children/content/subtitle-style
 * display props and label-colon interpolation, and the
 * pattern includes uppercase/variant forms (PING_MS,
 * connectionID, CONNECTION_ID, ENDPOINT, PACKET_LOSS,
 * JITTER, BITRATE) so renaming cannot slip the gate.
 * Vocabulary hardening (06 re-audit 2026-12-18, 中高 a-d):
 * the pattern also names the real debug vocabulary stems
 * harvested from the debug sections / counter types / hop
 * names (receiveWorkletOverflow, declaredLost, plcCount,
 * proofVerdict, captureLive, firstZeroHop, speakingStarts,
 * tileRendered, video/audioPublished, subscribed,
 * consumerMismatch, claimUnverified, noTarget, seqGap,
 * silenceSubstituted, adaptiveWindow, tickLate, arrivalGap,
 * lossConcealment, keepalive, transitions, notEvaluated,
 * shareable, localEgress, workletTrimmed and uppercase
 * PACKETS/FRAMES/COUNTERS/... forms), a hopCounters
 * rendering is not 非表示 (only the logger/read shapes
 * are), an exemption span that is a partial identifier
 * (memberCountDebug) covers nothing, and comment/import
 * prefixes plus generic JSX-prop / text-label-title-value
 * display sinks cannot hide a rendering.
 * Mechanical harvest (06 re-audit 2026-12-18, 中高 a-d):
 * hand-adding stems lost three rounds to novel
 * identifiers (masterPublishes / consumerAccepted /
 * bus1Forwarded / generic Count / rttMs / snake_case), so
 * the exact diagnostic vocabulary is harvested from the
 * debug-section builders, diagnostics formatters and
 * counter-snapshot producers by
 * active-surface-vocabulary-harvest.mjs and pinned in
 * active-surface-vocabulary.generated.mjs (the gate test
 * fails when the pinned list no longer matches the
 * sources). Generic counter suffixes (Count/Frames/
 * Packets/Publishes/Accepted/Forwarded/Dropped/Attempts/
 * Overflow/Underrun/Ms/...) and snake_case counter shapes
 * are pattern rules for identifiers not in the debug copy
 * yet. An exemption span must also match on the front
 * identifier boundary (xmemberCount covers nothing), a
 * span may only cover pattern tokens literally named in
 * its rule (an exempt call cannot carry a substituted
 * argument: discordVoiceSendStatusText({currentPingMs})
 * is 未分類), and the sink set includes
 * dangerouslySetInnerHTML / innerText / textContent /
 * Notification / generic JSX attributes.
 * Finite pass condition (04 ruling 2026-12-18 02:29 JST):
 * real harvested vocabulary + the representative bypass
 * negative fixtures in the gate test + documented known
 * limits. No completeness claim: counts below are the
 * classification result inside the fixed population, not
 * proof that no leak exists anywhere. Known limits: line
 * heuristic (multi-line renderings and .ts helper string
 * assembly are outside the population), a producer with
 * an entirely new snapshot name and no marker/filename
 * signal is harvested only once it enters a source,
 * AST-based analysis is not introduced (07 skill pending),
 * and a bare numeric return (a numeric literal / computed
 * result with no identifier) is not a candidate — it
 * carries no counter/proof vocabulary, and sinking every
 * numeric return in the population would break the finite
 * condition. A return whose whole expression is a
 * counter/proof identifier or member access
 * (return currentPingMs;) IS a display sink (06 re-audit
 * 2026-12-18, 低1 option b): the earlier limit note
 * wrongly implied that shape was already a candidate.
 * Comparisons, calls and condition-line returns are not
 * this sink; they are candidates only via another sink.
 * Bare-token exemption residual (06 re-audit
 * 2026-12-18, 中低 d): suppressionSnapshotAgeMs and the
 * same-system bare 非表示 rules (insertSlotDisplayCount,
 * requestAnimationFrame/focusScrollerOverflow,
 * microphoneEnableTimeouts, submenuDepth, styles naming)
 * matched a rendering of the token itself and classified
 * it 非表示. Those rules now match condition /
 * assignment / read shapes only; rendering the bare
 * token is 未分類 (gate-test negative fixtures).
 * Run from the repo root:
 *   node fluxer_desktop/scripts/active-surface-counter-scan.mjs
 */
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';

import {HARVESTED_VOCABULARY} from './active-surface-vocabulary.generated.mjs';

const DIRS = [
	'fluxer_app/src/features/voice/',
	'fluxer_app/src/features/user/components/modals/tabs/',
	'fluxer_app/src/features/ui/action_menu/',
];
/**
 * Bounded child process: no scan step may wait forever on a
 * hung git (or any child). On expiry execFileSync kills the
 * child (SIGTERM) and throws with code ETIMEDOUT; that is
 * rethrown as a named timeout so the failure shape is
 * "label timed out after Nms", never an unbounded hang or a
 * bare spawnSync error. Other child failures are likewise
 * named with their cause preserved.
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

// git ls-files over three directories is milliseconds idle;
// 30 s is load headroom, still finite, and inside the gate
// test's 50 s child budget / 60 s test budget.
export const GIT_LS_FILES_TIMEOUT_MS = 30_000;
const files = runBoundedSync('git', ['ls-files', ...DIRS], {
	timeoutMs: GIT_LS_FILES_TIMEOUT_MS,
	label: 'active-surface scan git ls-files',
})
	.split('\n')
	.filter((f) => f.endsWith('.tsx'))
	// A tracked file deleted in the working tree (uncommitted
	// abolition) is not a surface; without this the scan
	// crashes instead of proving the deletion.
	.filter((f) => existsSync(f))
	.filter((f) => !f.endsWith('AudioDebugMenuSection.tsx') && !f.includes('/diagnostics/'));

// Base stems (hand-named, incl. Japanese proof words and
// the abolished connection-details vocabulary), generic
// counter suffix / snake_case rules for identifiers not in
// the debug copy yet, and the mechanically harvested exact
// vocabulary. Longest harvested identifiers first so a
// token is the whole identifier, not a prefix of it.
const BASE_PATTERN = /(Counters|counters|COUNTERS|Packets|packets|PACKETS|Frames|FRAMES|Attempts|attempts|ATTEMPTS|Dropped|dropped|DROPPED|Underrun|underrun|UNDERRUN|PLC|Plc(?=[A-Z])|(?<![A-Za-z])[Pp]lc(?![a-z])|PLC_COUNT|[Pp]lcCount|NACK|Nack|FEC(?![A-Z])|Fec(?=[A-Z])|SSRC|Ssrc|TransitionId|[Dd]aveTransitions|TRANSITIONS|Bytes|bytes|BYTES|Refusals|REFUSALS|Failures|FAILURES|証明|カウンタ|計数|\bpkt\b|Resync|RESYNC|LostFrames|LostPackets|[Dd]eclaredLost|DECLARED_LOST|decodeErrors|restartCount|formatRegionCropDiagnostics|pcmClaimRecoveryTitle|formatStudioLatencyDiagnostics|droppedPcmFrames|packetLoss|PacketLoss|PACKET_LOSS|[Bb]itrate|BITRATE|[Jj]itter|JITTER|Ping|(?<![A-Za-z])ping|(?<![A-Za-z])PING|ENDPOINT|[A-Za-z]*EndPoints?(?![a-z])|[A-Za-z]*[Ee]ndpoints?(?![a-z])|CONNECTION_ID|ConnectionID|connectionID|[Cc]onnectionId|reprimes|Reprimes|nonFinite|PeakDb|peakDb|hopCounters|sendProof|receivePlaybackProof|[Pp]roofVerdict|PROOF_VERDICT|[Vv]erdict|VERDICT|[Cc]aptureLive|CAPTURE_LIVE|[Ff]irstZeroHop|FIRST_ZERO|[Zz]eroHop|[Rr]eceiveWorklet|[Ww]orkletOverflow|OVERFLOW|[Ww]orkletTrimmed|[Ss]peakingStarts|[Tt]ileRendered|[Vv]ideoPublished|[Aa]udioPublished|[Mm]asterPublished|PUBLISHED|[Ss]ubscribed|SUBSCRIBED|[Cc]onsumerMismatch|[Cc]laimUnverified|[Nn]oTarget|NO_TARGET|[Ss]eqGap|SEQ_GAP|[Ss]ilenceSubstituted|[Aa]daptiveWindow|[Tt]ickLate|TICK_LATE|[Aa]rrivalGap|[Ll]ossConcealment|[Kk]eepalive|KEEPALIVE|[Nn]otEvaluated|[Ss]hareable|[Ll]ocalEgress|[Ee]gressBytes|WORKLET|HOP|PROOF|memberCount|messageCount|participantCount|charCount|occupantCount|reactionCount|vst3SlotCount|loadSample|overrideCount|existingConnectionsCount|groupHiddenCount|sendSlotCount|reaction\.count|警告 \$\{)/;
const GENERIC_SUFFIX =
	/[A-Za-z][A-Za-z0-9_$]*?(?:Count|Counts|Frames|Packets|Attempts|Dropped|Publishes|Unpublishes|Accepted|Forwarded|Refusals|Failures|Timeouts|Overflow|Underrun|Resyncs|Bytes|Starts|Rendered|Published|Subscribed|Retries|Coalesced|Mismatch|Unverified|Evaluated|Counters|Trimmed|Substituted|Keepalive|Transitions|Egress|Shareable|Hop|Hops|Proof|Verdict|Gap|Gaps|Lost|Total|Totals|Percent|Depth|Stall|Stalls|Queue|Queues|Latency|Claims)(?![A-Za-z0-9_$])|(?<![A-Za-z0-9_$])[Ll]atency(?![A-Za-z0-9_$])|(?<![A-Za-z0-9_$])LATENCY(?![A-Za-z0-9_$])|[A-Za-z][A-Za-z0-9_$]*?[a-z0-9]Ms(?![A-Za-z0-9_$])|[Rr]tt(?![a-z])|RTT(?![A-Z])/;
const SNAKE_CASE =
	/[a-z][a-z0-9]*(?:_[a-z0-9]+)*?_(?:count|counts|frames|packets|attempts|dropped|publishes|unpublishes|accepted|forwarded|refusals|failures|timeouts|overflow|underrun|bytes|ms|db|percent|bps|kbps|starts|rendered|published|subscribed|retries|mismatch|unverified|evaluated|hop|hops|proof|verdict|gap|gaps|lost|loss|ping|jitter|bitrate|rtt|plc|nack|fec|ssrc|egress|keepalive|transitions|total|depth|stall|queue|latency|claims)(?:_[a-z0-9]+)*(?![a-z0-9_])|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*?_(?:COUNT|COUNTS|FRAMES|PACKETS|ATTEMPTS|DROPPED|PUBLISHES|UNPUBLISHES|ACCEPTED|FORWARDED|REFUSALS|FAILURES|TIMEOUTS|OVERFLOW|UNDERRUN|BYTES|STARTS|RENDERED|PUBLISHED|SUBSCRIBED|RETRIES|MISMATCH|UNVERIFIED|EVALUATED|HOP|HOPS|PROOF|VERDICT|GAP|GAPS|LOST|LOSS|PING|JITTER|BITRATE|RTT|PLC|NACK|FEC|SSRC|EGRESS|KEEPALIVE|TRANSITIONS|TOTAL|DEPTH|STALL|QUEUE|LATENCY|CLAIMS|PERCENT)(?:_[A-Z0-9]+)*(?![A-Z0-9_])/;
const HARVESTED_PATTERN = new RegExp(
	`(?<![A-Za-z0-9_$])(?:${[...HARVESTED_VOCABULARY]
		.sort((a, b) => b.length - a.length)
		.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
		.join('|')})(?![A-Za-z0-9_$])`,
);
export const PATTERN = new RegExp(
	`(?:${BASE_PATTERN.source})|(?:${GENERIC_SUFFIX.source})|(?:${SNAKE_CASE.source})|(?:${HARVESTED_PATTERN.source})`,
);
export const SINK =
	/((\$\{|title=|aria-|<Tooltip|text=\{|label=\{|^\s*\{|>\{|value=\{|return \{|return `|return '|say\(|warnings|engineText|latencyLines|title\s*=|message:|count:|\b(?:text|label|title|value|tooltip|ariaLabel|body|heading|subheading)\s*:\s*\{?|^\s*['`]|format[A-Z]\w+\(|\b(children|content|subtitle|description|placeholder|alt|header|footer|caption|hint|detail|details|statusText|messageText|name)\s*[:=]\s*\{?|<(?:[A-Za-z][\w.]*|\/)[^>]*>[^<>{]*\{|<>[^<>{]*\{|^[ \t]*[^\s<>{=;][^<>{=;]*:\s*\{|\bString\(|\.toFixed\(|\.toString\(|\b(?:alert|toast)\w*\(|\bnotify\(|showToast\w*\(|pushToast\w*\()|dangerouslySetInnerHTML|innerHTML|innerText|textContent|outerText|insertAdjacentHTML|document\.write|new Notification\(|showNotification\(|\bNotification\(|\b(?:html|__html)\s*:\s*\{?|\s[\w:-]+=\{|\bcreateElement\(|\.(?:fillText|strokeText|append|appendChild|prepend|replaceChildren)\(|\breturn\s+(?:<|`|'|\")|['\"`]\s*\+|\+\s*['\"`])/;
// Classification rules, first match wins. Each names why the
// candidate is not a debug-counter leak; anything else stays
// 未分類 so a new leak cannot pass silently.
const RULES = [
	[/\.test\.tsx$/, null, '非表示', 'test file'],
	[/MixerMeterProof\.tsx$/, /counters\w*|MixerMeterProofCounters|getMixerMeterProofCounters|framesRendered|pushAccepted|pollAccepted/, '非表示', 'counter owner module, renders nothing (debug section reads it)'],
	[null, /\b(?:messageCount|memberCount|participantCount|videoBitrateKbps): number|\b(?:latencyDiagnostics|discordReceiveLatency|liveSharing)\??:/, '非表示', 'type field declaration, not rendered'],
	[/UserVideoTab\.tsx$/, /SCREEN_SHARE_BITRATE_AUTOMATIC_DESCRIPTOR|SCREEN_SHARE_BITRATE_MBPS_DESCRIPTOR|SCREEN_SHARE_BITRATE_DESCRIPTOR|SCREEN_SHARE_BITRATE_DESCRIPTION_DESCRIPTOR/, '状態のみ', 'settings screen-share bitrate descriptor label the user sets'],
	[/StudioMixerPanel\.tsx$/, /^\s*counters: \{$/, '非表示', 'internal poll-state counter object initialiser, not rendered'],
	[null, /memberCount|messageCount|participantCount|charCount|occupantCount|reactionCount|reaction\.count|existingConnectionsCount|groupHiddenCount|overrideCount|sendSlotCount|dmUnreadTotal|channelCount|appCount|deviceCount|hiddenConnectionCount|mentionCount|communityCount|viewerStreamCount|watchedStreamCount|groupDeviceConnectionCount|deviceConnectionCount|heightToggleUnreadCount|unreadCounts|totalUnreadCount|guildCount|stagePeopleCount|hiddenTileCount|remainingCount|stageCounts|formatCount|SHOW_UNREAD_DM_COUNT_WHEN_COLLAPSED_DESCRIPTOR|SHOW_INCOMING_FRIEND_REQUEST_COUNT_DESCRIPTOR|LIBRARY_COUNT_DESCRIPTOR|HIDE_OPERATOR_PASS_COUNT_DESCRIPTOR|operator_pass_badge_count_hidden|SPECTATORS_WITH_COUNT_DESCRIPTOR|STAGE_SPEAKING_COUNT_DESCRIPTOR|STAGE_AUDIENCE_COUNT_DESCRIPTOR|StageHeaderCounts|sectionCount|occupants\.length|警告 \$\{[^}]*\.length\}|length > 1|招待|slowmode|draftValue\.length|content\.length/, '状態のみ', 'user-facing count (members/messages/participants/reactions/chars/warnings/unread/stage), not a debug counter'],
	[null, /vst3SlotCount|loadSample/, '状態のみ', 'settings quality tier: plug-in count warning / CPU-RSS load sample the tier decision is made from'],
	[null, /formatStudioLatencyDiagnostics/, '状態のみ', 'settings latency lines: latency values only since 2026-12-18 (counters moved to 音声デバッグ)'],
	[null, /抑止未証明|重なり未証明|キャプチャ停止未証明|分離証明未証明/, '状態のみ', 'warning-badge reason name (04 ruling B), no counters or proof detail'],
	[null, /pcmClaimRecoveryTitle/, '状態のみ', 'recovery badge title: reason name + state only (04 ruling A)'],
	[null, /discordVoiceSendStatusText\(\{sendUnavailable: [^}]*, sending: [^}]*, sendProof: bot\?\.sendProof\}\)|discordVoiceReceiveStatusText\(\{receiving: [^}]*, receivePlaybackProof: bot\?\.receivePlaybackProof\}\)/, '状態のみ', 'Discord status line call, exact argument shapes only: state/short reason only, counters in 音声デバッグ (a substituted argument or a bare sendProof/receivePlaybackProof rendering is not exempt)'],
	[null, /^\s*logger\.\w+\([^<]*$|const hopCounters =|hopCounters\?\.\(\)/, '非表示', 'hopCounters log/read shape only, not rendered (a hopCounters rendering is 未分類)'],
	[null, /return queued\.promise;/, '非表示', 'engine adapter returns the queued operation promise to its caller, value not rendered (returning a counter identifier is 未分類)'],
	[null, /count: previous\.count|channelId: previous/, '非表示', 'cache state carry-over'],
	[null, /--compact-call-participant-count/, '非表示', 'CSS layout variable'],
	[null, /Array\.from\(\{length: [^}]*\}/, '非表示', 'render loop bound'],
	[null, /const \w+ = getAudioShareArrivalCounters\(|getAudioShareArrivalCounters\([^)]*\)\s*(?:===|!==|&&|\|\||\?|\.)/, '非表示', 'counter read for state judgment shape only, value not rendered'],
	[null, /videoBitrateKbps|screenShareState\.bitrate|SCREEN_SHARE_BITRATE_AUTOMATIC_DESCRIPTOR|SCREEN_SHARE_BITRATE_MBPS_DESCRIPTOR|SCREEN_SHARE_BITRATE_DESCRIPTOR|SCREEN_SHARE_BITRATE_DESCRIPTION_DESCRIPTOR|bitrateOptions|screenShareBitrate/, '状態のみ', 'settings quality/share bitrate value the user sets'],
	[null, /(?:message|comment): '[^']*bitrate[^']*'|bitrate (follows|select|is a)/, '非表示', 'i18n bitrate descriptor text (shape-limited; another pattern token on the line is not covered)'],
	[null, /inviteUrl = `\$\{RuntimeConfig\.inviteEndpoint\}\//, '非表示', 'invite URL construction shape only, not a connection-detail display (rendering inviteEndpoint is 未分類)'],
	[null, /(?:http\.\w+(?:<[^<>]*(?:<[^<>]*>[^<>]*)?>)?\(|new URL\(`[^`]*\$\{)Endpoints\./, '非表示', 'OAuth/API endpoint construction call shapes only (rendering Endpoints.* is 未分類)'],
	[/UserVoiceTab\.tsx$/, /value=\{voiceSettings\.showVoiceConnectionId\}|update\(\{showVoiceConnectionId: value\}\)/, '状態のみ', 'upstream opt-in setting toggle for the connection id row (settings tab value/update shapes only)'],
	[/VoiceParticipantTile\.tsx$/, /connectionId && VoiceSettings\.showVoiceConnectionId && !isStageChannelId\([^)]*\)|text=\{i18n\._\(CONNECTION_DESCRIPTOR, \{connectionId\}\)\}/, '状態のみ', 'upstream connection id shown only behind the user-enabled showVoiceConnectionId setting (condition/descriptor line shapes only)'],
	[/VoiceConnectionStatusInner\.tsx$/, /showVoiceConnectionId && connectionId && !isStage|text=\{connectionId\}|^\s*\{connectionId\}|\{i18n\._\(SHOW_CONNECTION_ID_DESCRIPTOR\)\}|checked=\{showVoiceConnectionId\}/, '状態のみ', 'upstream connection id shown only behind the user-enabled showVoiceConnectionId setting (condition/display/toggle line shapes only)'],
	[null, /connectionId &&|connectionId != null|connectionIds?=\{[^}]*\}|key=\{[^}]*connectionId[^}]*\}|serverMuted\.has\([^)]*connectionId\)|styles\.connectionId\w*|key=\{`[^`]*connectionId[^`]*\}|getParticipantKey: \(entry\) => `[^`]*connectionId[^`]*`|return \{userId, connectionId\}|return `\$\{entry\.userId\}:\$\{entry\.connectionId\}`|connectionId: parsedIdentity\.connectionId|items\.push\(\{key: `\$\{entry\.connectionId\}[^`]*`/, '非表示', 'connection identity/key/condition/prop pass/CSS class, value not rendered'],
	[null, /http\.post<[^>]*>\(endpoint,/, '非表示', 'API endpoint argument, not a connection-detail display'],
	[null, /formatFileSize\([^;]*_BYTES\)|CUSTOM_SOUND_MAX_SIZE_BYTES|ENTRANCE_SOUND_MAX_BYTES/, '状態のみ', 'settings file-size limit label, not a debug counter'],
	[null, /disabled=\{[^}]*\.shareable|!\w+\.shareable\s*(?:&&|\|\||\))|^\s*\{\w+\.shareable\s*$|^\s*:\s*\w+\.shareable\s*$|(?:message|comment): '[^']*shareable[^']*'/, '非表示', 'shareability condition/disabled/descriptor shapes only, proof detail in 音声デバッグ (rendering shareable is 未分類)'],
	[null, /targetProcessName|targetProcessId/, '状態のみ', 'settings/mixer selected target process name/PID the user chose, not a debug counter'],
	[null, /latencyCompensationMs|retryAfterMs|durationMs|delayMs|remainingMs|elapsedMs|formatElapsedMs|attackMs|holdMs|releaseMs|limiterAttackMs|limiterReleaseMs/, '状態のみ', 'user-facing duration/delay/plugin-parameter value the user sets or waits on, not a debug counter'],
	[null, /masterLatency(?:Head|Full|Compact|Total|Detail|Row)?|master-latency-total|master-latency|LATENCY|latency=\{|latencyLines|formatStudioLatencyValueLines|bankLatency|currentLatency|slot\.latencySamples|JSON\.stringify\(latency|engine\?\.latency|status\?\.latency|VOICE_P2P_LOWER_LATENCY_DESCRIPTOR/, '状態のみ', 'latency display group (04 ruling: latency values live there, not in 音声デバッグ)'],
	[null, /suppression\.audioShareSuppressed \?|\.audioShareEnabled\}|audioShareEnabled: boolean|designatedRaw=\{[^}]*\.audioShareOutput\}/, '状態のみ', 'audio-share suppressed/enabled state shapes only, proof detail in 音声デバッグ (bare rendering is 未分類)'],
	[null, /suppressionSnapshotAgeMs <= STUDIO_SUPPRESSION_REPORT_FRESH_MS/, '非表示', 'suppression freshness comparison shape only for the engine status dot, value not rendered (rendering suppressionSnapshotAgeMs is 未分類)'],
	[null, /\.length < insertSlotDisplayCount\(\w+\.length\)/, '非表示', 'mixer insert-slot loop-bound comparison shape only, value not rendered (rendering insertSlotDisplayCount is 未分類)'],
	[null, /overflow=\{focusScrollerOverflow\}|requestAnimationFrame\(\(\) =>/, '非表示', 'browser animation callback / scroll-overflow prop shapes only, not a debug counter (rendering requestAnimationFrame/focusScrollerOverflow is 未分類)'],
	[null, /private microphoneEnableTimeouts = 0|this\.microphoneEnableTimeouts \+= 1|timeouts=\$\{this\.microphoneEnableTimeouts\}/, '非表示', 'microphone-enable timeout declaration/increment/error-message shapes only, not rendered on a normal surface (rendering microphoneEnableTimeouts is 未分類)'],
	[null, /readyState: mediaStreamTrack\.readyState/, '非表示', 'logger debug object field, not rendered'],
	[null, /^\s*(?:message|comment):\s*'(?:[^'${}]|\{(?:fps|resolution|productName|effectiveValue|userName|displayName|zoomPercent|delayMs|latency)\})*',?\s*$|^\s*'(?:[^'${}]|\{(?:fps|resolution|productName|effectiveValue|userName|displayName|zoomPercent|delayMs|latency)\})*',?\s*$/, '非表示', 'i18n descriptor/comment static string (allowlisted placeholders only), no value rendered', 'whole-line'],
	[null, /^\s*[a-z][A-Za-z0-9_$]*\??:\s*(?:\{[a-z][A-Za-z0-9_$]*\??:|Array<)|^\s*(?:latency\??|silenceWarning|suppression\??):\s*\{\s*$|inputPreamp\??:|recoverPcmClaim\??:/, '非表示', 'type field declaration, not rendered', 'whole-line'],
	[null, /masterLatency(?:Head|Full|Compact|Total|Detail|Row)?|master-latency-total|master-latency|LATENCY|latency=\{|latencyLines|formatStudioLatencyValueLines|bankLatency|currentLatency|slot\.latencySamples|JSON\.stringify\(latency|engine\?\.latency|status\?\.latency|VOICE_P2P_LOWER_LATENCY_DESCRIPTOR/, '状態のみ', 'latency display group (04 ruling: latency values live there, not in 音声デバッグ)'],
	[null, /totalRamGB|masterLeftDb|masterRightDb|liveLeftDb|liveRightDb|videoFps|videoBitrateKbps|appTreeCpuPercent|meterFps/, '状態のみ', 'settings machine/quality/meter level values the user sees in settings, not debug counters'],
	[null, /\bpercent\b|volumePercent|preampPercent|formatRoundedPercentage|zoomPercent|appTreeCpuPercent|loadSample|sliderPercent|setSliderPercent|percentText|VOICE_VOLUME_MAX_PERCENT|DEFAULT_ZOOM_PERCENT|INPUT_PREAMP_MAX_PERCENT|PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT|setPercentText|gainReadout/, '状態のみ', 'user volume/preamp/zoom/cpu percent value, not a debug counter'],
	[null, /gainDb|inDb|outDb|formatDb|formatPreampDb|valueDb|levelsDb/, '状態のみ', 'mixer gain/meter dB user value, not a debug counter'],
	[null, /silenceWarnings|silenceWarning|warning\.(?:kind|message)|silenceSources=|captureStallSources=/, '状態のみ', 'silence/capture-stall warning state and short reason message, no counters'],
	[null, /suppression != null|suppression\?\.retiringNoSendSources|キャプチャ停止未証明/, '状態のみ', 'suppression state / warning-badge reason name only, proof detail in 音声デバッグ'],
	[/PcmClaimRecoveryChip\.tsx$/, /recoverPcmClaim|クリックで回復|claim-recovery-ipc-error|pcm-claim-recovery/, '状態のみ', 'recovery badge: reason name + click-to-recover only (04 ruling A), counters in 音声デバッグ'],
	[null, /data-total-tile-count|total === 1|total > 1|count: total/, '状態のみ', 'stage/tile participant count, not a debug counter'],
	[null, /className=\{styles\.(?:frameRateNote|frozenFrame|counter)\}|data-flx="[^"]*(?:frame-rate|paused-preview-frame|history-retry-proof|counter|buffering-frame)[^"]*"|'data-flx': dataFlx = '[^']*buffering-frame[^']*'/, '非表示', 'CSS className / data-flx naming shapes only, value not rendered (rendering styles.counter is 未分類)'],
	[null, /const pair = `\$\{published\}|camera negotiated|no allowed codec could be published|private getEffectiveAudioState/, '非表示', 'codec identity pair / error reason / type declaration, not a debug counter display'],
	[null, /const submenuDepth = useContext\(SubMenuDepthContext\)|submenuDepth === 0|<SubMenuDepthContext\.Provider value=\{submenuDepth \+ 1\}>|description=\{<Trans>[^<]*automatic overflow counts\.<\/Trans>\}/, '非表示', 'menu layout depth read/condition/provider shapes and component-gallery description shape only, not a debug counter (rendering submenuDepth is 未分類)'],
];

/**
 * Classify one line: null when it is not a candidate,
 * otherwise 状態のみ / 非表示 / 漏れ / 未分類. Exported so
 * the gate test can prove a reintroduced connection-detail
 * row (ping/endpoint/connectionId) fails as 未分類 instead
 * of matching no candidate at all.
 */
function patternMatches(line) {
	return [...line.matchAll(new RegExp(PATTERN.source, 'g'))].map((m) => ({
		text: m[0],
		start: m.index,
		end: m.index + m[0].length,
	}));
}

/**
 * An exemption covers a pattern token only when the token
 * lies inside the rule's own matched span AND that span
 * contains no second, different pattern token. Without
 * this, `<div>{memberCount}{currentPingMs}</div>` (or a
 * ping riding on showVoiceConnectionId, a descriptor
 * string or a key template) classified 状態のみ/非表示 by
 * the exempt token and the debug value was hidden on the
 * same line (06 re-audit bypass 1). File-only rules
 * (lineRule null: test files) are file-limited by
 * construction and cover the whole line.
 */
function ruleCovers(line, lineRule, tokens) {
	if (lineRule == null) return true;
	const spans = [...line.matchAll(new RegExp(lineRule.source, 'g'))].map((m) => ({
		start: m.index,
		end: m.index + m[0].length,
		text: m[0],
	}));
	if (spans.length === 0) return false;
	// A span may only cover pattern tokens literally named
	// in its rule. Without this, an exempt call shape could
	// carry a substituted argument
	// (discordVoiceSendStatusText({currentPingMs}),
	// Array.from({length: currentPingMs})) and the debug
	// value inside the span classified by the exemption
	// (06 re-audit bypass c).
	const normalize = (text) => text.toLowerCase().replace(/[^a-z0-9぀-ヿ一-鿿]/g, '');
	const ruleLiteral = normalize(lineRule.source);
	return tokens.every((token) =>
		spans.some((span) => {
			if (token.start < span.start || token.end > span.end) return false;
			// A span that is only part of a longer identifier
			// (memberCount inside memberCountDebug, or inside
			// xmemberCount) covers nothing: exemption tokens
			// match on both identifier boundaries only
			// (06 re-audit bypasses b/c).
			const ident = /[A-Za-z0-9_$]/;
			if (ident.test(line[span.end] ?? '') && ident.test(span.text.at(-1) ?? '')) return false;
			if (ident.test(line[span.start - 1] ?? '') && ident.test(span.text[0] ?? '')) return false;
			const inside = new Set(patternMatches(span.text).map((t) => normalize(t.text)));
			return [...inside].every((text) => text !== '' && ruleLiteral.includes(text));
		}),
	);
}

/**
 * return + identifier sink (06 re-audit 2026-12-18, 低1
 * option b): a return whose whole expression is an
 * identifier / member-access chain carrying counter/proof
 * vocabulary (return currentPingMs; return x.proofVerdict;)
 * hands the value to a caller for display, so it is a
 * candidate. A bare numeric return carries no vocabulary
 * and stays outside (documented limit above), and a
 * pattern token merely sitting in a condition or a
 * comparison/call on the same line
 * (if (!connectionId) return null;) is not this sink.
 */
function isIdentifierReturn(line) {
	const match = line.match(
		/\breturn\s+\(?\s*([A-Za-z_$][\w$]*(?:\s*(?:\.|\?\.)\s*[A-Za-z_$][\w$]*)*)\s*\)?\s*;?\s*$/,
	);
	return match != null && PATTERN.test(match[1]);
}

export function classifyCandidate(file, rawLine) {
	// Windows CRLF checkout (.89 build failure): a trailing
	// \r broke end-anchored rules (counters: { flipped to
	// 未分類) and the identifier-return sink. Classification
	// is line-ending invariant.
	const line = rawLine.replace(/\r$/, '');
	if (!PATTERN.test(line) || (!SINK.test(line) && !isIdentifierReturn(line))) return null;
	const trimmed = line.trim();
	// A comment/import prefix exempts only a line that is
	// wholly comment/import: a rendering after the prefix
	// (/*x*/ <div>{ping}</div>, import ...; <div>{ping}</div>)
	// stays a candidate (06 re-audit bypass d).
	if (/^(\/\/|\*|\/\*|\{\/\*|import |\} from)/.test(trimmed) && !/<[A-Za-z]|>\{|\$\{/.test(trimmed)) return null;
	const tokens = patternMatches(line);
	for (const [fileRule, lineRule, c, w, flag] of RULES) {
		// 'whole-line' rules are shapes that cannot render a
		// value at all (static descriptor string, type field):
		// the shape itself is the guard, so pattern words
		// inside the static text do not need token coverage.
		const covered =
			flag === 'whole-line' ? lineRule != null && lineRule.test(line) : ruleCovers(line, lineRule, tokens);
		if ((fileRule == null || fileRule.test(file)) && covered) {
			return {cls: c, why: w};
		}
	}
	return {cls: '未分類', why: 'no rule matched (or an exemption token shares the line with an uncovered pattern token)'};
}

function main() {
	const rows = [];
	for (const file of files) {
		const lines = readFileSync(file, 'utf8').split(/\r?\n/);
		lines.forEach((line, index) => {
			const classified = classifyCandidate(file, line);
			if (classified == null) return;
			rows.push({file, line: index + 1, ...classified, text: line.trim().slice(0, 220)});
		});
	}
	const counts = {};
	for (const r of rows) counts[r.cls] = (counts[r.cls] ?? 0) + 1;
	console.log(`population files=${files.length} candidates=${rows.length} ${JSON.stringify(counts)}`);
	for (const r of rows) console.log(`${r.cls}\t${r.file}:${r.line}\t${r.why}\t${r.text}`);
	if (rows.some((r) => r.cls === '未分類' || r.cls === '漏れ')) process.exitCode = 1;
}

if (process.argv[1]?.endsWith('active-surface-counter-scan.mjs')) main();
