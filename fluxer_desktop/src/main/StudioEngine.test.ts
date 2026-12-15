// SPDX-License-Identifier: AGPL-3.0-or-later

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: () => undefined, warn: () => undefined, debug: () => undefined}),
}));

import {identifyCrashCulprit, mergeLevelsDiagnostics, mergePluginStateIntoProfile, parseEngineEvent, runtimeIsolationBlacklist, StudioEngine} from '@electron/main/StudioEngine';
import {IDLE_ACTIVITY} from '@electron/studio/Activity';
import {defaultStudioProfile, type StudioProfile} from '@electron/studio/Types';

describe('parseEngineEvent editor diagnostics', () => {
	it('parses editor-opened with visibility and stage diagnostics', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-opened',
					slotId: 'slot-1',
					name: 'Synth EQ',
					hwnd: 123,
					visible: true,
					diagnostics: 'stage=attached separated=true attached=0 size=800x600',
				}),
			),
		).toEqual({
			type: 'editor-opened',
			slotId: 'slot-1',
			name: 'Synth EQ',
			visible: true,
			diagnostics: 'stage=attached separated=true attached=0 size=800x600',
		});
	});

	it('parses editor-failed with its stage, never silently', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-failed',
					slotId: 'slot-1',
					stage: 'create-view',
					message: 'editor failed (stage=create-view): createView returned null',
				}),
			),
		).toEqual({
			type: 'editor-failed',
			slotId: 'slot-1',
			stage: 'create-view',
			message: 'editor failed (stage=create-view): createView returned null',
		});
	});

	it('parses the whole-path latency budget, not just plugin latency', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 0,
				totalMs: 0,
				path: {
					captureRingMs: 10,
					engineBlockMs: 5,
					pluginMs: 0,
					compensationMs: 0,
					bridgeMs: 0,
					workletMs: 20,
					estimatedVoiceMs: 35,
					estimatedLiveMs: 35,
				},
				slots: [],
			}),
		);
		expect(event).toMatchObject({type: 'latency', path: {estimatedLiveMs: 35, bridgeMs: 0}});
	});

	it('parses per-plugin declared latency with chain and bypassed state', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 144,
				totalMs: 3,
				path: {
					captureRingMs: 10,
					engineBlockMs: 5,
					pluginMs: 3,
					voicePluginMs: 2,
					masterPluginMs: 1,
					compensationMs: 12,
					bridgeMs: 0,
					workletMs: 20,
					estimatedVoiceMs: 38,
					estimatedLiveMs: 48,
				},
				slots: [
					{slotId: 'voice-1', latencySamples: 96, failed: false, bypassed: false, chain: 'voice'},
					{slotId: 'master-1', latencySamples: 0, failed: false, bypassed: true, chain: 'master'},
				],
			}),
		);
		expect(event).toMatchObject({
			type: 'latency',
			path: {voicePluginMs: 2, masterPluginMs: 1, compensationMs: 12},
			slots: [
				{slotId: 'voice-1', latencySamples: 96, chain: 'voice', bypassed: false},
				{slotId: 'master-1', latencySamples: 0, chain: 'master', bypassed: true},
			],
		});
	});

	it('parses per-slot loading state for the 読込中 badge', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 0,
				totalMs: 0,
				slots: [
					{slotId: 'ext-1', latencySamples: 0, failed: false, loading: true, chain: 'voice'},
					{slotId: 'ext-2', latencySamples: 0, failed: true, loading: false, chain: 'voice'},
				],
			}),
		);
		expect(event).toMatchObject({
			type: 'latency',
			slots: [
				{slotId: 'ext-1', loading: true, failed: false},
				{slotId: 'ext-2', loading: false, failed: true},
			],
		});
	});

	it('parses measured latency-diagnostics events', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'latency-diagnostics',
					tickLateMs: 1.5,
					captureRingMs: 14,
					captureRingMicMs: 8,
					captureRingInputMs: 14,
					engineProcessMsMax: 2.5,
				}),
			),
		).toEqual({
			type: 'latency-diagnostics',
			tickLateMs: 1.5,
			captureRingMs: 14,
			captureRingMicMs: 8,
			captureRingInputMs: 14,
			engineProcessMsMax: 2.5,
		});
	});

	it('parses fixed-capture stall proof, distinct from silence', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'silence-warning',
					source: 'voice-mic',
					silent: true,
					kind: 'capture-stalled',
					framesCaptured: 123456,
					lastFrameAgeMs: 1505,
					message: 'stalled',
				}),
			),
		).toEqual({
			type: 'silence-warning',
			source: 'voice-mic',
			silent: true,
			message: 'stalled',
			kind: 'capture-stalled',
			framesCaptured: 123456,
			lastFrameAgeMs: 1505,
		});
	});

	it('parses suppression-state proof and drops bad source ids', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'suppression-state',
					screenShareDirect: true,
					audioShareWanted: true,
					audioShareDirectLive: false,
					audioShareSuppressed: true,
					suppressedSourceIds: ['input-1', '', 42],
					suppressedPeakDb: -12.5,
					suppressedRoutes: 1,
				}),
			),
		).toEqual({
			type: 'suppression-state',
			screenShareDirect: true,
			audioShareWanted: true,
			audioShareDirectLive: false,
			audioShareSuppressed: true,
			suppressedSourceIds: ['input-1'],
			suppressedPeakDb: -12.5,
			suppressedRoutes: 1,
		});
	});

	it('parses capture/suppression proof counters in latency-diagnostics', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency-diagnostics',
				tickLateMs: 1,
				captureRingMs: 2,
				captureRingMicMs: 2,
				captureRingInputMs: 0,
				engineProcessMsMax: 1,
				fixedCaptureFrames: 999,
				fixedCaptureAgeMs: 12,
				fixedCaptureStalled: false,
				additionalCaptureFrames: 777,
				additionalCaptureAgeMs: 1600,
				additionalCaptureStalled: true,
				shareCaptureFrames: 555,
				shareCaptureAgeMs: null,
				suppressedPeakDb: -20,
				suppressedRoutes: 1,
				screenShareDirect: true,
				audioShareDirectLive: false,
				audioShareSuppressed: true,
			}),
		);
		expect(event).toMatchObject({
			type: 'latency-diagnostics',
			fixedCaptureFrames: 999,
			fixedCaptureAgeMs: 12,
			fixedCaptureStalled: false,
			additionalCaptureFrames: 777,
			additionalCaptureAgeMs: 1600,
			additionalCaptureStalled: true,
			shareCaptureFrames: 555,
			shareCaptureAgeMs: null,
			suppressedPeakDb: -20,
			audioShareSuppressed: true,
		});
	});

	it('keeps slotId on plain error events when present', () => {
		expect(parseEngineEvent(JSON.stringify({type: 'error', slotId: 's', message: 'm'}))).toEqual({
			type: 'error',
			message: 'm',
			slotId: 's',
		});
	});
});

describe('parseEngineEvent contract preservation', () => {
	it('preserves latency path, gateOpen and in/out dB from the engine', () => {
		const levels = parseEngineEvent(
			JSON.stringify({
				type: 'levels',
				voiceDb: -12,
				liveLeftDb: -9,
				liveRightDb: -10,
				builtinGr: [
					{slotId: 'gate-1', grDb: -3, clip: false, gateOpen: true, inDb: -18.5, outDb: -21.25},
					{slotId: 'comp-1', grDb: -2, clip: true},
				],
			}),
		);
		expect(levels).toMatchObject({
			type: 'levels',
			builtinGr: [
				{slotId: 'gate-1', gateOpen: true, inDb: -18.5, outDb: -21.25},
				{slotId: 'comp-1', clip: true},
			],
		});
		// Absent stays absent: no fabricated gate/meter values.
		if (levels?.type === 'levels') {
			expect(levels.builtinGr?.[1]).not.toHaveProperty('gateOpen');
			expect(levels.builtinGr?.[1]).not.toHaveProperty('inDb');
		}
	});

	it('preserves 1 Hz diagnostics across meter-only levels events', () => {
		const withDiagnostics = mergeLevelsDiagnostics(null, {
			voiceDb: -12,
			liveLeftDb: -9,
			liveRightDb: -10,
			chainSlots: [{slotId: 's1', loaded: true, bypassed: false, failed: false, processed: true, inDb: -18, outDb: -20}],
			tickLateMs: 2.5,
			captureRingMs: 7.5,
			captureRingMicMs: 4,
			captureRingInputMs: 7.5,
			engineProcessMsMax: 1.25,
		});
		const meterOnly = mergeLevelsDiagnostics(withDiagnostics, {
			voiceDb: -6,
			liveLeftDb: -5,
			liveRightDb: -5,
			builtinGr: [{slotId: 'gate-1', grDb: -3, clip: false}],
		});
		expect(meterOnly.voiceDb).toBe(-6);
		expect(meterOnly.chainSlots?.[0]?.slotId).toBe('s1');
		expect(meterOnly.tickLateMs).toBe(2.5);
		expect(meterOnly.captureRingMs).toBe(7.5);
		expect(meterOnly.captureRingMicMs).toBe(4);
		expect(meterOnly.captureRingInputMs).toBe(7.5);
		expect(meterOnly.engineProcessMsMax).toBe(1.25);
		const refreshed = mergeLevelsDiagnostics(meterOnly, {
			voiceDb: -6,
			liveLeftDb: -5,
			liveRightDb: -5,
			chainSlots: [],
			tickLateMs: 0.5,
			captureRingMs: 5,
		});
		expect(refreshed.chainSlots).toEqual([]);
		expect(refreshed.tickLateMs).toBe(0.5);
	});

	it('preserves the plugin path on plugin-loaded', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'plugin-loaded',
					slotId: 'slot-1',
					name: 'Synth EQ',
					classId: 'ABC',
					path: 'C:/VST3/SynthEQ.vst3',
					inputBuses: 1,
					outputBuses: 1,
					inChannels: 2,
					outChannels: 2,
					latencySamples: 64,
					hostContext: 'set',
				}),
			),
		).toMatchObject({type: 'plugin-loaded', path: 'C:/VST3/SynthEQ.vst3', classId: 'ABC'});
	});
});

// Fake engine process: behavior selected by FAKE_ENGINE_MODE, every
// stdin command appended to FAKE_ENGINE_LOG so tests can prove what
// the owner actually sent across respawns.
const FAKE_ENGINE = `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.FAKE_ENGINE_MODE || 'ready-pcm';
const log = process.env.FAKE_ENGINE_LOG;
const emit = (obj) => process.stderr.write(JSON.stringify(obj) + '\\n');
let seq = 0;
function pcm() {
	const frames = 480;
	const buf = Buffer.alloc(12 + frames * 2 * 4);
	buf.write('FXP1', 0, 'ascii');
	buf[4] = 1; buf[5] = 2;
	buf.writeUInt16LE(frames, 6);
	buf.writeUInt32LE(seq++, 8);
	process.stdout.write(buf);
}
if (mode !== 'no-ready') emit({type: 'ready', version: 'test', platform: 'test'});
if (mode === 'ready-pcm') setInterval(pcm, 10);
if (mode === 'crash') setTimeout(() => process.exit(3), 150);
if (mode === 'exit-zero') setTimeout(() => process.exit(0), 150);
if (mode === 'error-recover') {
	setTimeout(() => emit({type: 'error', source: 'input-1', message: 'self-capture warning'}), 50);
	setTimeout(() => emit({type: 'capture-recovered', source: 'input-1'}), 400);
}
if (mode === 'fixed-error-recover') {
	// Old device fails, then the rebuilt capture (device
	// change) announces recovery on its first healthy packet.
	setTimeout(() => emit({type: 'error', source: 'voice-mic', message: "capture 'voice-mic' failed (stage=open)"}), 50);
	setTimeout(() => emit({type: 'capture-recovered', source: 'voice-mic'}), 500);
}
let buffer = '';
process.stdin.on('data', (chunk) => {
	buffer += chunk.toString('utf8');
	let at;
	while ((at = buffer.indexOf('\\n')) >= 0) {
		const line = buffer.slice(0, at).trim();
		buffer = buffer.slice(at + 1);
		if (!line) continue;
		if (log) fs.appendFileSync(log, line + '\\n');
		let command;
		try { command = JSON.parse(line); } catch { continue; }
		if (command.type === 'configure') {
			const slots = [...(command.profile.voiceFx?.vst3Slots || []), ...(command.profile.masterInserts || [])];
			for (const slot of slots) {
				if (!slot.empty && slot.path && !slot.bypassed) {
					emit({type: 'plugin-loading', slotId: slot.id});
					emit({type: 'plugin-loaded', slotId: slot.id, name: slot.name || 'Fake', classId: slot.classId || '', path: slot.path, inputBuses: 1, outputBuses: 1, inChannels: 2, outChannels: 2, latencySamples: 0, hostContext: 'set'});
				}
			}
		}
		if (command.type === 'open-editor') {
			emit({type: 'editor-opening', slotId: command.slotId});
			if (mode === 'editor-hang') {
				// First attempt hangs in vendor creation (no
				// completion event); the explicit retry opens.
				globalThis.__editorAttempts = (globalThis.__editorAttempts || 0) + 1;
				if (globalThis.__editorAttempts >= 2) emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
			} else if (mode === 'editor-load-slow') {
				// Plug-in load outlasts the editor deadline, then
				// creation starts and completes: the load phase
				// must not fault the editor (its own deadline
				// owns load; creation measures from opening).
				emit({type: 'plugin-loading', slotId: command.slotId});
				setTimeout(() => {
					emit({type: 'plugin-loaded', slotId: command.slotId, name: 'Fake', classId: '', path: '', inputBuses: 1, outputBuses: 1, inChannels: 2, outChannels: 2, latencySamples: 0, hostContext: 'set'});
					emit({type: 'editor-opening', slotId: command.slotId});
					emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
				}, 700);
			} else if (mode === 'editor-slow') {
				// Completes only after the deadline (auth popup).
				setTimeout(() => emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''}), 700);
			} else {
				emit({type: 'editor-opened', slotId: command.slotId, name: 'Fake', visible: true, diagnostics: ''});
			}
		}
		if (command.type === 'close-editor') {
			emit({type: 'editor-closed', slotId: command.slotId, x: 1, y: 2});
		}
		if (command.type === 'shutdown') {
			// Slow exit: the stopping race window.
			setTimeout(() => process.exit(0), 250);
		}
	}
});
setInterval(() => undefined, 1000);
`;

function profileWithSlot(): StudioProfile {
	const profile = defaultStudioProfile();
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: [
				{
					id: 'slot-1',
					classId: 'ABC',
					name: 'Fake EQ',
					path: 'C:/VST3/FakeEQ.vst3',
					enabled: true,
					bypassed: false,
					stateBase64: null,
				},
			],
		},
	};
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(10);
	}
	throw new Error('waitFor timed out');
}

describe('StudioEngine lifecycle (fake engine process)', () => {
	const engines: Array<StudioEngine> = [];
	const dirs: Array<string> = [];

	function makeEngine(mode: string, options = {}, callbacks = {}): {engine: StudioEngine; logPath: string} {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-engine-'));
		dirs.push(dir);
		const binary = path.join(dir, 'studio-engine');
		fs.writeFileSync(binary, FAKE_ENGINE, {mode: 0o755});
		const logPath = path.join(dir, 'commands.log');
		process.env.FLUXER_STUDIO_ENGINE = binary;
		process.env.FAKE_ENGINE_MODE = mode;
		process.env.FAKE_ENGINE_LOG = logPath;
		const engine = new StudioEngine(callbacks, {powerGraceMs: 50, ...options});
		engines.push(engine);
		return {engine, logPath};
	}

	function commands(logPath: string): Array<{type: string; slotId?: string; x?: number; y?: number; alwaysOnTop?: boolean; configureSequence?: number; masterSendBlocked?: boolean; profile?: StudioProfile}> {
		try {
			return fs
				.readFileSync(logPath, 'utf8')
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line) as {type: string; slotId?: string; x?: number; y?: number; alwaysOnTop?: boolean; configureSequence?: number; masterSendBlocked?: boolean; profile?: StudioProfile});
		} catch {
			return [];
		}
	}

	afterEach(() => {
		for (const engine of engines.splice(0)) engine.shutdownNow();
		for (const dir of dirs.splice(0)) {
			fs.rmSync(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});
		}
		delete process.env.FLUXER_STUDIO_ENGINE;
		delete process.env.FAKE_ENGINE_MODE;
		delete process.env.FAKE_ENGINE_LOG;
	});

	it('holds the engine while an editor is open, past the idle grace', async () => {
		const {engine} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => engine.getStatus().ready);
		// Idle activity with a 50 ms grace must not kill the open editor.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await sleep(400);
		expect(engine.getStatus().running).toBe(true);
		// Closing the editor releases the hold; idle shutdown follows.
		engine.closeEditor('slot-1');
		await waitFor(() => !engine.getStatus().running);
	});

	it('editor-open hang surfaces a named timeout, keeps the engine held, and retry opens', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-hang',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		// Deadline expiry: named failure, not an eternal "opening".
		await waitFor(() =>
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		);
		expect(engine.getStatus().lastError).toContain('editor-open-timeout');
		// Idle activity must not shut the engine down while the
		// (possibly popup-waiting) creation is still in flight.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await sleep(400);
		expect(engine.getStatus().running).toBe(true);
		// Explicit retry is possible and opens; the failure clears.
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		await waitFor(() => engine.getStatus().lastError == null);
	});

	it('late editor-opened after the deadline recovers instead of staying failed', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-slow',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() =>
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		await waitFor(() => engine.getStatus().lastError == null);
		expect(engine.getStatus().running).toBe(true);
	});

	it('slow plug-in load does not consume the editor-creation deadline', async () => {
		const events: Array<{type: string; stage?: string}> = [];
		const {engine} = makeEngine(
			'editor-load-slow',
			{editorOpenTimeoutMs: 200},
			{onEvent: (event: {type: string; stage?: string}) => events.push(event)},
		);
		const profile = profileWithSlot();
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => events.some((event) => event.type === 'editor-opened'));
		expect(
			events.some((event) => event.type === 'editor-failed' && event.stage === 'editor-open-timeout'),
		).toBe(false);
		expect(engine.getStatus().lastError).toBeNull();
	});

	it('sends the saved per-slot editor position on open-editor', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			settings: {...base.settings, pluginEditorPositions: {'slot-1': {x: -120, y: 340}, other: {x: 1, y: 2}}},
		};
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(() => commands(logPath).some((command) => command.type === 'open-editor'));
		const open = commands(logPath).find((command) => command.type === 'open-editor');
		expect(open).toMatchObject({slotId: 'slot-1', x: -120, y: 340});
	});

	it('applies an always-on-top toggle to open editors on profile save', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const base = profileWithSlot();
		expect(engine.openEditor('slot-1', base).ok).toBe(true);
		await waitFor(() => commands(logPath).some((command) => command.type === 'open-editor'));
		// Toggling the setting while the editor is open sends the
		// live command; an unchanged save does not resend it.
		const on: StudioProfile = {...base, settings: {...base.settings, pluginEditorAlwaysOnTop: true}};
		engine.configure(on);
		engine.configure(on);
		await waitFor(() => commands(logPath).some((command) => command.type === 'editor-always-on-top'));
		await sleep(100);
		const toggles = commands(logPath).filter((command) => command.type === 'editor-always-on-top');
		expect(toggles).toEqual([{type: 'editor-always-on-top', alwaysOnTop: true}]);
	});

	it('queues an editor open during shutdown and replays it after respawn', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, studioUiVisible: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		// Go idle: shutdown is sent after the grace, exit takes 250 ms.
		engine.setActivity(IDLE_ACTIVITY, profile);
		await waitFor(() => commands(logPath).some((command) => command.type === 'shutdown'));
		// Open during the stopping window: queued, not lost, not an error.
		expect(engine.openEditor('slot-1', profile).ok).toBe(true);
		await waitFor(
			() =>
				engine.getStatus().running &&
				commands(logPath).filter((command) => command.type === 'open-editor').length >= 1,
		);
		await sleep(300);
		expect(engine.getStatus().running).toBe(true);
	});

	it('re-activation during shutdown respawns instead of staying stopped', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		engine.setActivity(IDLE_ACTIVITY, profile);
		await waitFor(() => commands(logPath).some((command) => command.type === 'shutdown'));
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		// A second configure in the log proves a fresh process spawned
		// (the dying one was still reporting ready until it exited).
		await waitFor(
			() => commands(logPath).filter((command) => command.type === 'configure').length >= 2,
		);
		await waitFor(() => engine.getStatus().running && engine.getStatus().ready);
		await sleep(350);
		expect(engine.getStatus().running).toBe(true);
		expect(engine.getStatus().ready).toBe(true);
	});

	it('recovery event clears the sticky engine warning', async () => {
		const {engine} = makeEngine('error-recover');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('self-capture'));
		await waitFor(() => engine.getStatus().lastError == null);
	});

	it('fixed-input capture recovery clears the error and the Master no-send block', async () => {
		const {engine, logPath} = makeEngine('fixed-error-recover');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true, discordSending: true}, profile);
		// Failure: explicit error + Master blocked in the
		// activity sent to the engine (no-send, no bypass).
		await waitFor(() => engine.getFixedInputError() != null);
		await waitFor(() =>
			commands(logPath).some(
				(command) => command.type === 'activity' && command.masterSendBlocked === true,
			),
		);
		// The rebuilt capture's recovery announcement clears
		// both, so the same send resumes without a rejoin.
		await waitFor(() => engine.getFixedInputError() == null);
		await waitFor(() => {
			const activities = commands(logPath).filter((command) => command.type === 'activity');
			return activities.length > 0 && activities[activities.length - 1]?.masterSendBlocked === false;
		});
		expect(engine.getStatus().fixedInputError).toBeNull();
	});

	it('kills and restarts an engine that never becomes ready', async () => {
		const {engine} = makeEngine('no-ready', {startupTimeoutMs: 200, pcmWatchdogMs: 60000});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('ready'));
		// Restart budget/backoff: it keeps retrying while in call.
		await waitFor(() => engine.getStatus().restartCount >= 1);
	});

	it('PCM watchdog restarts a ready engine that emits no audio in call', async () => {
		const {engine} = makeEngine('ready-no-pcm', {startupTimeoutMs: 5000, pcmWatchdogMs: 300});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		await waitFor(() => (engine.getStatus().lastError ?? '').includes('PCM watchdog'));
		await waitFor(() => engine.getStatus().restartCount >= 1);
	});

	it('strikes the sole enabled external slot when the engine crashes, then restarts', async () => {
		const strikes: Array<Array<string>> = [];
		const profile = profileWithSlot();
		const {engine} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return {...profile, vst3Blacklist: ['abc|fakeeq.vst3']};
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => strikes.length >= 1);
		expect(strikes[0]).toEqual(['slot-1']);
		await waitFor(() => engine.getStatus().restartCount >= 1);
	});

	it('never strikes when several external slots could have crashed', async () => {
		const strikes: Array<Array<string>> = [];
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
		const {engine} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().restartCount >= 1);
		expect(strikes).toEqual([]);
	});

	it('configure sequence bumps on same-revision drag edits and flush, dedupes identical', async () => {
		const {engine, logPath} = makeEngine('ready-pcm');
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		// Drag tick: same revision, changed content.
		const drag = {...profile, settings: {...profile.settings, voiceGainDb: -3}};
		engine.configure(drag);
		// Flush: revision bump.
		const flushed = {...drag, revision: (drag.revision ?? 0) + 1};
		engine.configure(flushed);
		engine.configure(flushed);
		await sleep(150);
		const seqs = commands(logPath)
			.filter((command) => command.type === 'configure')
			.map((command) => command.configureSequence);
		expect(seqs).toEqual([1, 2, 3]);
	});

	it('clean exit 0 never strikes', async () => {
		const strikes: Array<Array<string>> = [];
		const profile = profileWithSlot();
		const {engine} = makeEngine('exit-zero', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().restartCount >= 1);
		expect(strikes).toEqual([]);
	});

	it('repeated unknown crashes isolate suspects at runtime without blacklist', async () => {
		const strikes: Array<Array<string>> = [];
		const base = profileWithSlot();
		const profile: StudioProfile = {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
		const {engine, logPath} = makeEngine('crash', {pcmWatchdogMs: 60000}, {
			onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
				strikes.push([...slotIds]);
				return profile;
			},
		});
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().isolatedSlotIds.length === 2, 8000);
		expect(strikes).toEqual([]);
		// Next configure faults both suspects via the runtime
		// blacklist only (track silence, never dry bypass); the
		// profile itself is untouched.
		await waitFor(() =>
			commands(logPath).some(
				(command) =>
					command.type === 'configure' &&
					command.profile?.voiceFx.vst3Slots.every((slot) => !slot.bypassed) &&
					(command.profile?.vst3Blacklist.length ?? 0) >= 2,
			),
		);
		expect(profile.voiceFx.vst3Slots.every((slot) => !slot.bypassed)).toBe(true);
		expect(profile.vst3Blacklist).toEqual([]);
	});

	it('spawn failure retries with backoff and strikes nobody', async () => {
		const strikes: Array<Array<string>> = [];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-engine-missing-'));
		dirs.push(dir);
		const binary = path.join(dir, 'studio-engine');
		process.env.FLUXER_STUDIO_ENGINE = binary;
		process.env.FAKE_ENGINE_MODE = 'ready-pcm';
		process.env.FAKE_ENGINE_LOG = path.join(dir, 'commands.log');
		const engine = new StudioEngine(
			{
				onBlacklistSlots: (slotIds: ReadonlyArray<string>) => {
					strikes.push([...slotIds]);
					return null;
				},
			},
			{powerGraceMs: 50, pcmWatchdogMs: 60000},
		);
		engines.push(engine);
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profileWithSlot());
		await waitFor(() => engine.getStatus().restartCount >= 1);
		// Binary appears; the scheduled retry (locate cache <= 2 s
		// + backoff) picks it up without user action.
		fs.writeFileSync(binary, FAKE_ENGINE, {mode: 0o755});
		await waitFor(() => engine.getStatus().ready, 8000);
		expect(strikes).toEqual([]);
	});

	it('PCM watchdog does not fire while PCM is flowing', async () => {
		const {engine} = makeEngine('ready-pcm', {startupTimeoutMs: 5000, pcmWatchdogMs: 300});
		const profile = profileWithSlot();
		engine.setActivity({...IDLE_ACTIVITY, inCall: true}, profile);
		await waitFor(() => engine.getStatus().ready);
		await sleep(900);
		expect(engine.getStatus().running).toBe(true);
		expect(engine.getStatus().restartCount).toBe(0);
	});
});

describe('identifyCrashCulprit', () => {
	const twoSlots = (): StudioProfile => {
		const base = profileWithSlot();
		return {
			...base,
			voiceFx: {
				...base.voiceFx,
				vst3Slots: [
					...base.voiceFx.vst3Slots,
					{id: 'slot-2', classId: 'DEF', name: 'Fake Comp', path: 'C:/VST3/FakeComp.vst3', enabled: true, bypassed: false, stateBase64: null},
				],
			},
		};
	};
	const state = (over: Partial<Parameters<typeof identifyCrashCulprit>[1]> = {}) => ({
		loadedSlotIds: new Set<string>(),
		loadingSlotIds: new Set<string>(),
		editorOpeningSlotIds: new Set<string>(),
		openEditorSlotIds: new Set<string>(),
		failedSlotIds: new Set<string>(),
		...over,
	});

	it('sole loaded suspect is the culprit; not-loaded is not', () => {
		expect(identifyCrashCulprit(profileWithSlot(), state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: 'slot-1',
			suspects: ['slot-1'],
		});
		expect(identifyCrashCulprit(profileWithSlot(), state()).culprit).toBeNull();
	});

	it('bypassed, blacklisted and failed slots are never suspects', () => {
		const baseBypassed = profileWithSlot();
		const bypassed: StudioProfile = {
			...baseBypassed,
			voiceFx: {
				...baseBypassed.voiceFx,
				vst3Slots: baseBypassed.voiceFx.vst3Slots.map((slot) => ({...slot, bypassed: true})),
			},
		};
		expect(identifyCrashCulprit(bypassed, state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: null,
			suspects: [],
		});
		const blacklisted = {...profileWithSlot(), vst3Blacklist: ['abc|fakeeq.vst3']};
		expect(identifyCrashCulprit(blacklisted, state({loadedSlotIds: new Set(['slot-1'])}))).toEqual({
			culprit: null,
			suspects: [],
		});
		expect(
			identifyCrashCulprit(
				profileWithSlot(),
				state({loadedSlotIds: new Set(['slot-1']), failedSlotIds: new Set(['slot-1'])}),
			).culprit,
		).toBeNull();
	});

	it('single editor-opening / loading breadcrumb identifies among many', () => {
		const profile = twoSlots();
		expect(
			identifyCrashCulprit(
				profile,
				state({
					loadedSlotIds: new Set(['slot-1', 'slot-2']),
					editorOpeningSlotIds: new Set(['slot-2']),
				}),
			).culprit,
		).toBe('slot-2');
		expect(
			identifyCrashCulprit(
				profile,
				state({
					loadedSlotIds: new Set(['slot-1']),
					loadingSlotIds: new Set(['slot-2']),
				}),
			).culprit,
		).toBe('slot-2');
		expect(
			identifyCrashCulprit(profile, state({loadedSlotIds: new Set(['slot-1', 'slot-2'])})),
		).toEqual({culprit: null, suspects: ['slot-1', 'slot-2']});
	});
});

describe('plugin-state capture plumbing', () => {
	it('parses plugin-state and rejects oversize/invalid state', () => {
		expect(
			parseEngineEvent(JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'RlhTMQ=='})),
		).toEqual({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'RlhTMQ=='});
		expect(
			parseEngineEvent(
				JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: 'A'.repeat(23_000_001)}),
			),
		).toBeNull();
		expect(
			parseEngineEvent(JSON.stringify({type: 'plugin-state', slotId: 'slot-1', stateBase64: '!!'})),
		).toBeNull();
		expect(parseEngineEvent(JSON.stringify({type: 'plugin-loading', slotId: 'slot-1'}))).toEqual({
			type: 'plugin-loading',
			slotId: 'slot-1',
		});
		expect(parseEngineEvent(JSON.stringify({type: 'editor-opening', slotId: 'slot-1'}))).toEqual({
			type: 'editor-opening',
			slotId: 'slot-1',
		});
	});

	it('merges state into a pending profile copy, no-op when unchanged/invalid', () => {
		const pending = profileWithSlot();
		const merged = mergePluginStateIntoProfile(pending, 'slot-1', 'RlhTMQ==');
		expect(merged?.voiceFx.vst3Slots[0]?.stateBase64).toBe('RlhTMQ==');
		expect(pending.voiceFx.vst3Slots[0]?.stateBase64).toBeNull();
		expect(mergePluginStateIntoProfile(merged!, 'slot-1', 'RlhTMQ==')).toBeNull();
		expect(mergePluginStateIntoProfile(pending, 'missing', 'RlhTMQ==')).toBeNull();
		expect(mergePluginStateIntoProfile(pending, 'slot-1', 'A'.repeat(23_000_001))).toBeNull();
	});
});

describe('batch A: crash isolation is a fault, never dry bypass', () => {
	it('runtime blacklist gains the isolated slot key; saved profile untouched', () => {
		const profile = defaultStudioProfile();
		const strip = profile.strips[0]! as {inserts?: Array<{bypassed: boolean}>};
		strip.inserts = [
			{
				id: 'slot-1',
				name: 'Suspect',
				path: 'C:\\VST3\\Suspect.vst3',
				classId: 'ABC123',
				enabled: true,
				bypassed: false,
			} as never,
		];
		const before = [...profile.vst3Blacklist];
		const runtime = runtimeIsolationBlacklist(profile, new Set(['slot-1']));
		expect(runtime).toContain('ABC123|suspect.vst3');
		expect(profile.vst3Blacklist).toEqual(before);
		expect(strip.inserts[0]!.bypassed).toBe(false);
	});
});

describe('parseEngineEvent activity-ack (gate ack)', () => {
	it('parses the engine gate ack echo', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'activity-ack',
					gateSeq: 7,
					voiceSendMuted: true,
					pushToTalkGated: false,
					masterSendBlocked: true,
				}),
			),
		).toEqual({
			type: 'activity-ack',
			gateSeq: 7,
			voiceSendMuted: true,
			pushToTalkGated: false,
			masterSendBlocked: true,
		});
	});
});
