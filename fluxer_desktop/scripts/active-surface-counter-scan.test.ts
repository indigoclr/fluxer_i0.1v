// SPDX-License-Identifier: AGPL-3.0-or-later
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

// Line-ending simulation must be idempotent (06 re-audit of
// d4d28bb4): a bare replace(/\n/g, '\r\n') applied to sources
// that are ALREADY a Windows CRLF checkout builds \r\r\n, so
// the CRLF negative fixture itself failed on Windows while
// passing on Linux. Always normalize to LF first, so applying
// the simulation to LF or CRLF sources yields the same text.
const toLf = (text: string): string => text.replace(/\r\n/g, '\n');
const toCrlf = (text: string): string => toLf(text).replace(/\n/g, '\r\n');

/**
 * The aggregation population is fixed in the scan script;
 * this gate fails when a candidate is a leak or unclassified
 * (a new counter on a normal surface must be classified or
 * moved to 音声デバッグ, never silently passed). It also pins
 * that the population really was scanned (files/candidates
 * non-trivial), so an empty grep can never read as a pass.
 */
describe('active-surface counter aggregation scan', () => {
	// Every test below imports the scan (top-level git
	// ls-files, 30 s budget) and/or harvest (top-level
	// source discovery, 30 s) modules. Uncached, one such
	// import alone exceeds the default 5 s test timeout,
	// so each import test carries an explicit outer above
	// its cumulative inner total: 45 s for a single-module
	// import plus classification work, 60 s for the
	// harvest pin, 75 s for the two-module deadline probe.
	// Bounded whole-tree scan in a child process (~1.9 s idle):
	// the default 5 s test timeout flakes under CPU load, so
	// this gate carries an explicit budget like other scans.
	it('every candidate in the fixed population is classified, none leaked', () => {
		// Inner child budget 50 s < this test's 60 s budget: a
		// hung scan child is killed and fails by name here,
		// instead of waiting unbounded or being cut off by the
		// outer test timeout with no diagnosis.
		let out: string;
		try {
			out = execFileSync('node', ['fluxer_desktop/scripts/active-surface-counter-scan.mjs'], {
				encoding: 'utf8',
				cwd: new URL('../..', import.meta.url),
				timeout: 50_000,
				killSignal: 'SIGTERM',
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') {
				throw new Error('active-surface scan child timed out after 50000ms (child killed)', {
					cause: error,
				});
			}
			throw error;
		}
		const head = out.split('\n')[0] ?? '';
		const files = Number(/files=(\d+)/.exec(head)?.[1]);
		const candidates = Number(/candidates=(\d+)/.exec(head)?.[1]);
		expect(files).toBeGreaterThan(250);
		expect(candidates).toBeGreaterThan(40);
		expect(out).not.toMatch(/^(漏れ|未分類)\t/m);
	}, 60_000);

	it('scan/harvest child processes are deadline-bounded with a named timeout failure', async () => {
		// Proof of the failure shape, not just the option: a
		// child that would sleep 5 s is killed at 50 ms and
		// the error names the label and budget. Both scan and
		// harvest git ls-files run through this helper (30 s).
		// Outer budget arithmetic (06 re-audit): importing
		// scan runs its top-level git ls-files (30 s budget)
		// and importing harvest runs discoverHarvestSources
		// at top level (another 30 s), then the two probes
		// cost 50 ms each when the kill works: worst named
		// total 30_000 + 30_000 + 50 + 50 = 60_100 ms. The
		// 75 s outer exceeds that cumulative total, so a
		// deadline regression fails by the named assertion
		// below, never by an unnamed outer test timeout.
		// (Cached imports make the usual run far cheaper;
		// the budget covers the uncached worst case.)
		const scan = await import('./active-surface-counter-scan.mjs');
		const harvest = await import('./active-surface-vocabulary-harvest.mjs');
		expect(scan.GIT_LS_FILES_TIMEOUT_MS).toBe(30_000);
		expect(harvest.GIT_LS_FILES_TIMEOUT_MS).toBe(30_000);
		for (const runBoundedSync of [scan.runBoundedSync, harvest.runBoundedSync]) {
			expect(() =>
				runBoundedSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
					timeoutMs: 50,
					label: 'bounded-child probe',
				}),
			).toThrow('bounded-child probe timed out after 50ms (child killed)');
		}
	}, 75_000);

	it('a reintroduced connection-detail row fails as unclassified (ping/endpoint/connectionId)', async () => {
		// Negative fixture (06 audit 2026-12-18): the pattern
		// used to name none of ping/endpoint/connectionId, so
		// exactly the abolished connection-details popout rows
		// matched no candidate and the gate passed over them.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{`ping ${currentPingMs}ms`}</div>',
			'<div title={`endpoint ${endpoint}`}>{endpoint}</div>',
			'<div>{connectionId}</div>',
			'<Tooltip text={connectionId}>{connectionId}</Tooltip>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls).toBe('未分類');
		}
		// The opt-in upstream connection-id rows stay classified
		// only in their own files, never as a general exemption.
		expect(
			scan.classifyCandidate(
				'fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx',
				'text={connectionId}',
			)?.cls,
		).toBe('状態のみ');
		// Typing indicators are not ping.
		expect(
			scan.classifyCandidate(
				'fluxer_app/src/features/user/components/modals/tabs/appearance_tab/InterfaceTab.tsx',
				"{mode === ChannelTypingIndicatorMode.AVATARS && (",
			),
		).toBeNull();
	}, 45_000);

	it('exemption tokens cannot hide a debug value on the same line (bypass 1)', async () => {
		// 06 re-audit bypass 1: a rule matched anywhere on the
		// line classified the whole line, so a debug value
		// riding beside an exempt token was hidden.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{memberCount}{currentPingMs}</div>',
			'<div>{showVoiceConnectionId && currentPingMs}</div>',
			'<div>{showVoiceConnectionId}</div>',
			"message: 'bitrate {bitrate} ping {ping}',",
			'key={`${entry.connectionId}:${currentPingMs}`}',
			'inviteUrl = `${RuntimeConfig.inviteEndpoint}/${currentPingMs}`;',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// Even inside the opt-in files, the exemption covers
		// only its own line shape, never a neighbouring value.
		const inner =
			'fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx';
		for (const line of [
			'text={connectionId}{currentPingMs}',
			'{showVoiceConnectionId && connectionId && !isStage && currentPingMs && (',
		]) {
			expect(scan.classifyCandidate(inner, line)?.cls, line).toBe('未分類');
		}
	}, 45_000);

	it('JSX text and display-prop renderings are candidates (bypass 2: sink shapes)', async () => {
		// 06 re-audit bypass 2: renderings without ${, title=,
		// >{ etc. matched no sink and were never candidates.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>Ping {currentPingMs} ms</div>',
			'<>Ping {currentPingMs}</>',
			'<span children={currentPingMs} />',
			'<div content={packetLossPercent} />',
			'<div subtitle={jitterMs} />',
			'Ping: {currentPingMs}',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
	}, 45_000);

	it('uppercase and variant names cannot slip the pattern (bypass 3)', async () => {
		// 06 re-audit bypass 3: PING_MS / connectionID and
		// friends matched no pattern alternative.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{PING_MS}</div>',
			'<div>{connectionID}</div>',
			'<div>{CONNECTION_ID}</div>',
			'<div>{ENDPOINT}</div>',
			'<div>{PACKET_LOSS}</div>',
			'<div>{JITTER}</div>',
			'<div>{BITRATE}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// Typing indicators are still not ping, either case.
		expect(scan.classifyCandidate(file, '{mode === TYPING_INDICATOR && (')).toBeNull();
	}, 45_000);

	it('real debug vocabulary stems are candidates (bypass a)', async () => {
		// 06 re-audit bypass a: stems harvested from the debug
		// sections / counter types / hop names matched no
		// pattern alternative, so rendering them passed.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const word of [
			'receiveWorkletOverflow',
			'declaredLost',
			'plcCount',
			'proofVerdict',
			'captureLive',
			'firstZeroHop',
			'speakingStarts',
			'tileRendered',
			'videoPublished',
			'audioPublished',
			'masterPublished',
			'subscribed',
			'consumerMismatch',
			'claimUnverified',
			'noTarget',
			'seqGap',
			'silenceSubstituted',
			'adaptiveWindow',
			'tickLate',
			'arrivalGap',
			'lossConcealment',
			'keepalive',
			'daveTransitions',
			'notEvaluated',
			'shareable',
			'localEgress',
			'workletTrimmed',
			'PACKETS',
			'FRAMES',
			'COUNTERS',
			'ATTEMPTS',
			'DROPPED',
			'UNDERRUN',
			'OVERFLOW',
			'FAILURES',
			'REFUSALS',
			'RESYNC',
			'BYTES',
			'PROOF',
			'VERDICT',
			'HOP',
			'WORKLET',
			'PUBLISHED',
			'SUBSCRIBED',
			'KEEPALIVE',
			'TRANSITIONS',
			'FIRST_ZERO',
			'DECLARED_LOST',
			'CAPTURE_LIVE',
			'PLC_COUNT',
			'TICK_LATE',
			'SEQ_GAP',
			'NO_TARGET',
		]) {
			expect(scan.classifyCandidate(file, `<div>{${word}}</div>`)?.cls, word).toBe('未分類');
		}
	}, 45_000);

	it('a hopCounters rendering is not non-display (bypass b)', async () => {
		// 06 re-audit bypass b: the bare hopCounters token
		// classified any line 非表示, including a rendering.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{hopCounters}</div>',
			'<div>{hopCounters.bus1Frames}</div>',
			'<Tooltip text={hopCounters}>x</Tooltip>',
			'<div>{sendProof}</div>',
			'<div>{receivePlaybackProof}</div>',
			'<div>{getAudioShareArrivalCounters()}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// The log shape is not a display candidate at all.
		expect(scan.classifyCandidate(file, "logger.warn('Mic test unavailable', {reason, hopCounters});")).toBeNull();
	}, 45_000);

	it('exemption tokens match on identifier boundaries only (bypass c)', async () => {
		// 06 re-audit bypass c: memberCountDebug was covered
		// by the memberCount exemption as a partial substring.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{memberCountDebug}</div>',
			'<div>{messageCountDebug}</div>',
			'<div>{participantCountDebug}</div>',
			'<div>{loadSampleDebug}</div>',
			'<div>{vst3SlotCountDebug}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// The whole-identifier user counts stay state-only.
		expect(scan.classifyCandidate(file, '<div>{memberCount}</div>')?.cls).toBe('状態のみ');
	}, 45_000);

	it('comment/import prefixes and display-prop sinks cannot hide a rendering (bypass d)', async () => {
		// 06 re-audit bypass d: a comment/import prefix exempted
		// the whole line, and text/label/title/value object
		// props matched no sink.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'/*x*/ <div>{currentPingMs}</div>',
			'{/*x*/}<div>{currentPingMs}</div>',
			"import {x} from 'y'; <div>{currentPingMs}</div>",
			'text: currentPingMs,',
			'label: currentPingMs,',
			'title: currentPingMs,',
			'value: currentPingMs,',
			'tooltip: currentPingMs,',
			'ariaLabel: currentPingMs,',
			'body: currentPingMs,',
			'heading: currentPingMs,',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// A wholly-comment line is still not a display.
		expect(scan.classifyCandidate(file, '// ping currentPingMs')).toBeNull();
	}, 45_000);

	it('hop-suffix, generic Count/Ms and snake_case names are candidates (bypass a)', async () => {
		// 06 re-audit bypass a: masterPublishes /
		// consumerAccepted / bus1Forwarded / generic Count /
		// rttMs / snake_case matched no pattern alternative.
		// The exact vocabulary is now mechanically harvested
		// from the debug producers and generic counter
		// suffix / snake_case shapes are pattern rules.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const word of [
			'masterPublishes',
			'consumerAccepted',
			'bus1Forwarded',
			'retryCount',
			'rttMs',
			'master_publishes',
			'consumer_accepted',
			'bus1_forwarded',
			'packet_loss_count',
			'MASTER_PUBLISHES',
			'sharePublishes',
			'gateRefusals',
			'publishTimeouts',
		]) {
			expect(scan.classifyCandidate(file, `<div>{${word}}</div>`)?.cls, word).toBe('未分類');
		}
	}, 45_000);

	// Harvests 25+ source files three times (LF/CRLF/CRLF²):
	// bounded file work, explicit budget for CPU load (the
	// default 5 s test timeout flakes under load).
	it('the harvested vocabulary pin matches its sources (mechanical harvest)', async () => {
		// The pinned vocabulary must be exactly what the
		// harvest produces from the debug-section builders /
		// diagnostics formatters / counter producers today;
		// a new debug counter that is not regenerated into
		// the pin fails here instead of slipping the pattern.
		const harvest = await import('./active-surface-vocabulary-harvest.mjs');
		const root = new URL('../..', import.meta.url);
		const harvested = harvest.harvestVocabulary((path: string) =>
			readFileSync(new URL(path, root), 'utf8'),
		);
		expect(harvest.HARVEST_SOURCES.length).toBeGreaterThanOrEqual(25);
		for (const producer of [
			'fluxer_desktop/src/main/StudioIpc.ts',
			'fluxer_desktop/src/main/StudioEngine.ts',
			'fluxer_desktop/src/main/DiscordBotAdapter.ts',
			'fluxer_desktop/src/studio/PcmTargetClaim.ts',
		]) {
			expect(harvest.HARVEST_SOURCES).toContain(producer);
		}
		expect(harvested.vocabulary.length).toBeGreaterThan(500);
		for (const word of ['masterPublishes', 'consumerAcceptedFrames', 'bus1ForwardedFrames', 'audioShareMainWanted', 'targetClaims', 'proof', 'wanted', 'shareable', 'total', 'latency', 'hop']) {
			expect(harvested.vocabulary).toContain(word);
		}
		const pinned = toLf(
			readFileSync(new URL('./active-surface-vocabulary.generated.mjs', import.meta.url), 'utf8'),
		);
		expect(pinned).toBe(harvest.renderGenerated(harvested));
		// Windows CRLF checkout (.89 build failure): harvesting
		// CRLF sources must produce the identical pin, hash
		// included. Simulate BOTH checkouts from whatever this
		// host delivered, and the exact d4d28bb4 failure mode —
		// the CRLF simulation applied to sources that are already
		// CRLF — which must not build \r\r\n (idempotent).
		const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
		expect(toCrlf(toCrlf('a\nb\r\nc\n'))).toBe('a\r\nb\r\nc\r\n');
		expect(toCrlf(toCrlf('a\nb\r\nc\n'))).not.toContain('\r\r');
		for (const simulate of [
			(text: string) => toLf(text),
			(text: string) => toCrlf(text),
			(text: string) => toCrlf(toCrlf(text)),
		]) {
			const simulated = harvest.harvestVocabulary((path: string) => simulate(read(path)));
			expect(simulated).toEqual(harvested);
			expect(harvest.renderGenerated(simulated)).toBe(pinned);
		}
	}, 60_000);

	it('classification is CRLF-invariant (Windows checkout, .89)', async () => {
		const scan = await import('./active-surface-counter-scan.mjs');
		// The exact .89 flip: end-anchored rule, \r made it 未分類.
		// Identifier-return sink is end-anchored too.
		const mixer = 'fluxer_app/src/features/voice/components/mixer/StudioMixerPanel.tsx';
		const popout = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		const cases: Array<[string, string, string]> = [
			[mixer, '\t\tcounters: {', '非表示'],
			[popout, 'return currentPingMs;', '未分類'],
			[popout, '<div>{memberCount}</div>', '状態のみ'],
			[popout, '<div>{currentPingMs}</div>', '未分類'],
		];
		for (const [file, line, cls] of cases) {
			// LF line, CRLF line as delivered unsplit, and the
			// scan main()'s own split of LF / CRLF / already-CRLF
			// file content (idempotent simulation, d4d28bb4
			// re-audit) must all classify identically.
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe(cls);
			expect(scan.classifyCandidate(file, `${line}\r`)?.cls, line).toBe(cls);
			const content = `const before = 1;\n${line}\nconst after = 2;\n`;
			for (const simulated of [toLf(content), toCrlf(content), toCrlf(toCrlf(content))]) {
				expect(simulated).not.toContain('\r\r');
				const lines = simulated.split(/\r?\n/);
				expect(scan.classifyCandidate(file, lines[1] ?? '')?.cls, line).toBe(cls);
			}
		}
	}, 45_000);

	it('exemption tokens match on the front identifier boundary too (bypass b)', async () => {
		// 06 re-audit bypass b: xmemberCount was covered by
		// the memberCount exemption (only the rear boundary
		// was checked).
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{xmemberCount}</div>',
			'<div>{xmessageCount}</div>',
			'<div>{xloadSample}</div>',
			'<div>{xmemberCount + memberCount}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		expect(scan.classifyCandidate(file, '<div>{memberCount}</div>')?.cls).toBe('状態のみ');
	}, 45_000);

	it('an exempt call cannot carry a substituted argument (bypass c)', async () => {
		// 06 re-audit bypass c: the Discord status-call
		// exemption span included its argument object, so a
		// debug value substituted into the call classified
		// 状態のみ. Exemption spans now only cover pattern
		// tokens literally named in the rule, and the
		// Discord call rule names the exact argument shapes.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{discordVoiceSendStatusText({currentPingMs})}</div>',
			'<div>{discordVoiceReceiveStatusText({proofVerdict})}</div>',
			'<div>{discordVoiceSendStatusText({sendUnavailable: currentPingMs, sending: true, sendProof: bot?.sendProof})}</div>',
			'<div>{Array.from({length: currentPingMs})}</div>',
			'<div>{formatStudioLatencyDiagnostics(currentPingMs)}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		// The real call shapes stay state-only.
		const discord = 'fluxer_app/src/features/voice/components/discord/DiscordMode.tsx';
		expect(
			scan.classifyCandidate(
				discord,
				'{discordVoiceSendStatusText({sendUnavailable: sendUnavailableText != null, sending: bot?.sending, sendProof: bot?.sendProof})}',
			)?.cls,
		).toBe('状態のみ');
		expect(
			scan.classifyCandidate(
				discord,
				'{discordVoiceReceiveStatusText({receiving: bot?.receiving, receivePlaybackProof: bot?.receivePlaybackProof})}',
			)?.cls,
		).toBe('状態のみ');
	}, 45_000);

	it('innerHTML/innerText/Notification/generic-attribute sinks are candidates (bypass d)', async () => {
		// 06 re-audit bypass d: dangerouslySetInnerHTML,
		// innerText, Notification and generic JSX attributes
		// matched no sink.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div dangerouslySetInnerHTML={{__html: currentPingMs}} />',
			'el.innerText = currentPingMs;',
			'el.textContent = currentPingMs;',
			'new Notification(currentPingMs);',
			'registration.showNotification(currentPingMs);',
			'<div data-ping={currentPingMs} />',
			'<div data-value={masterPublishes} />',
			'<span aria-label={retryCount} />',
			'<div id={connectionId} />',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
	}, 45_000);

	it('producer vocabulary and bare diagnostic words are candidates (bypass a)', async () => {
		// 06 re-audit bypass a: harvest sources were a
		// hand-picked 11 files missing the StudioIpc
		// producers (audioShareMainWanted/targetClaims were
		// null), extraction shapes missed shorthand/
		// destructuring/declaration forms, and EXCLUDE bare
		// words (proof/wanted/shareable/total/latency) meant
		// rendering them matched no candidate. Sources are
		// now mechanical (producer home + snapshot marker /
		// diagnostics filename), extraction covers those
		// shapes, and diagnostic bare words are harvested.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const word of [
			'audioShareMainWanted',
			'targetClaims',
			'proof',
			'wanted',
			'shareable',
			'total',
			'latency',
			'hop',
			'claims',
		]) {
			expect(scan.classifyCandidate(file, `<div>{${word}}</div>`)?.cls, word).toBe('未分類');
		}
	}, 45_000);

	it('generic Total/Percent/Depth/Latency suffixes are candidates (bypass b)', async () => {
		// 06 re-audit bypass b: stallTotal / lossPercent /
		// queueDepth / bare latency matched no pattern.
		// Latency values in the latency display group stay
		// classified there; a bare latency rendering outside
		// it is 未分類.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const word of ['stallTotal', 'lossPercent', 'queueDepth', 'latency', 'stall_total', 'queue_depth']) {
			expect(scan.classifyCandidate(file, `<div>{${word}}</div>`)?.cls, word).toBe('未分類');
		}
		expect(
			scan.classifyCandidate(
				'fluxer_app/src/features/voice/components/voice_connection_status/VoiceConnectionStatusInner.tsx',
				'\tlatency={currentLatency}',
			)?.cls,
		).toBe('状態のみ');
	}, 45_000);

	it('return/createElement/fillText/append/concat sinks are candidates (bypass c)', async () => {
		// 06 re-audit bypass c: return text, createElement,
		// canvas fillText, DOM append and string
		// concatenation matched no sink.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			"return 'ping ' + currentPingMs;",
			'return currentPingMs + " ms";',
			'return `ping ${currentPingMs}`;',
			'React.createElement("div", null, currentPingMs);',
			'ctx.fillText(currentPingMs, 0, 0);',
			'ctx.strokeText(currentPingMs, 0, 0);',
			'el.append(currentPingMs);',
			'el.appendChild(currentPingMs);',
			'const s = "ping " + currentPingMs;',
			'const s = currentPingMs + " ms";',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
	}, 45_000);

	it('return + counter identifier is a candidate (低1 option b)', async () => {
		// 06 re-audit 低1: `return currentPingMs;` matched
		// no sink, so the documented limit (bare numeric
		// return) did not cover the named shape. A return
		// whose whole expression is a counter/proof
		// identifier or member access is now a sink; a bare
		// numeric return stays outside (documented limit),
		// and a pattern token in a condition/comparison on
		// the same line is not this sink.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'return currentPingMs;',
			'return proofVerdict;',
			'return x.currentPingMs;',
			'return x?.hopCounters;',
			'return (currentPingMs);',
			'if (ready) return currentPingMs;',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		for (const line of ['return 42;', 'return 1 + 2;', 'if (!connectionId) return null;']) {
			expect(scan.classifyCandidate(file, line), line).toBeNull();
		}
	}, 45_000);

	it('exemptions do not classify a rendering as non-display (bypass d)', async () => {
		// 06 re-audit bypass d: the inviteEndpoint/shareable
		// exemptions classified an actual rendering 非表示.
		// Exemptions now match construction/condition shapes
		// only; rendering the value is 未分類, while the real
		// construction/condition shapes stay classified.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{inviteEndpoint}</div>',
			'text={inviteEndpoint}',
			'<div>{Endpoints.foo}</div>',
			'<div>{shareable}</div>',
			'<div>{x.shareable}</div>',
			'<div>{audioShareEnabled}</div>',
			'<div>{audioShareSuppressed}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		expect(
			scan.classifyCandidate(file, 'inviteUrl = `${RuntimeConfig.inviteEndpoint}/${invite.code}`;')?.cls,
		).toBe('非表示');
		expect(scan.classifyCandidate(file, 'await http.post(Endpoints.UNFURL, {body: {url}});')?.cls).toBe(
			'非表示',
		);
	}, 45_000);
	it('bare-token exemptions do not hide a rendering (bypass d residual)', async () => {
		// 06 re-audit 中低 d residual: the
		// suppressionSnapshotAgeMs bare-token exemption
		// classified rendering the token itself 非表示
		// (probe-measured). That rule and the same-system
		// bare 非表示 rules (insertSlotDisplayCount,
		// requestAnimationFrame/focusScrollerOverflow,
		// microphoneEnableTimeouts, submenuDepth, styles
		// naming) now match condition/assignment/read
		// shapes only; rendering the bare token is 未分類,
		// while the real condition/prop/provider shapes
		// stay 非表示.
		const scan = await import('./active-surface-counter-scan.mjs');
		const file = 'fluxer_app/src/features/voice/components/VoiceDetailsPopout.tsx';
		for (const line of [
			'<div>{suppressionSnapshotAgeMs}</div>',
			'<div>{STUDIO_SUPPRESSION_REPORT_FRESH_MS}</div>',
			'text={suppressionSnapshotAgeMs}',
			'<div>{insertSlotDisplayCount}</div>',
			'<div>{insertSlotDisplayCount(chainSlots.length)}</div>',
			'<div>{requestAnimationFrame}</div>',
			'<div>{focusScrollerOverflow}</div>',
			'<div>{microphoneEnableTimeouts}</div>',
			'<div>{this.microphoneEnableTimeouts}</div>',
			'<div>{submenuDepth}</div>',
			'<div>{styles.counter}</div>',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('未分類');
		}
		for (const line of [
			"{status?.running && suppressionSnapshotAgeMs <= STUDIO_SUPPRESSION_REPORT_FRESH_MS ? '●' : '○'}",
			'while (inserts.length < insertSlotDisplayCount(chainSlots.length)) inserts.push({label: \'—\', empty: true});',
			'\t\t\t\t\toverflow={focusScrollerOverflow}',
			'requestAnimationFrame(() => document.querySelector(`[data-guild-id="${next.id}"]`)?.focus());',
			'`microphone enable timed out after 15000ms (timeouts=${this.microphoneEnableTimeouts})`,',
			'<SubMenuDepthContext.Provider value={submenuDepth + 1}>',
			'<span className={styles.counter} data-flx="voice.stage-topic-modal.counter">',
		]) {
			expect(scan.classifyCandidate(file, line)?.cls, line).toBe('非表示');
		}
	}, 45_000);

});
