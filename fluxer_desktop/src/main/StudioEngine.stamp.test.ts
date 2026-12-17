// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Parse-layer Master PCM stamp assertions (A-5 residual,
 * Linux field test round 14). The engine stdout seq and the
 * MasterGateEpochTracker unit were already proved, and the
 * renderer feed gate proves what it does with a stamp — but
 * nothing asserted that StudioEngine's FXP2 parser actually
 * attaches the wire seq, the CURRENT engine generation and
 * the gate epoch/open state at parse time to the frames it
 * hands to onMasterPcm. These tests drive the real parser
 * (and, for generation, a real respawned fake engine) and
 * assert the exact stamp tuple per frame.
 */

import {spawnSync} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: () => undefined, warn: () => undefined, debug: () => undefined}),
}));

import {StudioEngine} from '@electron/main/StudioEngine';
import {IDLE_ACTIVITY, type ActivityState} from '@electron/studio/Activity';
import type {MasterPcmStamp} from '@electron/studio/MasterPcmStamp';
import {defaultStudioProfile} from '@electron/studio/Types';

interface EnginePriv {
	handlePcmChunk: (chunk: Buffer, child?: unknown) => void;
	sendActivity: () => void;
	activity: ActivityState;
	fixedInputError: string | null;
	gateAckFailed: boolean;
	gateAckProvisionalLift: boolean;
	child: {kill: (signal: string) => void; pid?: number; exitCode: number | null; signalCode: string | null} | null;
}

interface FrameOptions {
	readonly bus?: number;
	readonly channels?: number;
	readonly frames?: number;
	readonly episode?: number | null;
	readonly sample?: number;
}

/** Wire frame exactly as the Rust encoder lays it out:
 * 'FXP2' | bus u8 | channels u8 | frames u16 LE | seq u32 LE
 * | proof-episode u32 LE | f32 LE samples (FXP1 = no episode). */
function wire(seq: number, options: FrameOptions = {}): Buffer {
	const bus = options.bus ?? 1;
	const channels = options.channels ?? 2;
	const frames = options.frames ?? 2;
	const episode = options.episode === undefined ? 0 : options.episode;
	const header = episode == null ? 12 : 16;
	const buf = Buffer.alloc(header + frames * channels * 4);
	buf.write(episode == null ? 'FXP1' : 'FXP2', 0, 'ascii');
	buf[4] = bus;
	buf[5] = channels;
	buf.writeUInt16LE(frames, 6);
	buf.writeUInt32LE(seq >>> 0, 8);
	if (episode != null) buf.writeUInt32LE(episode >>> 0, 12);
	for (let i = 0; i < frames * channels; i++) {
		buf.writeFloatLE(options.sample ?? 0.25, header + i * 4);
	}
	return buf;
}

function harness() {
	const master: Array<{samples: Float32Array; stamp: MasterPcmStamp}> = [];
	const share: Array<Float32Array> = [];
	const discord: Array<{samples: Float32Array; containsShare: boolean}> = [];
	const engine = new StudioEngine({
		onMasterPcm: (samples, stamp) => master.push({samples, stamp}),
		onShareDirectPcm: (samples) => share.push(samples),
		onDiscordPcm: (samples, containsShare) => discord.push({samples, containsShare}),
	});
	const priv = engine as unknown as EnginePriv;
	return {engine, priv, master, share, discord, stamps: () => master.map((m) => m.stamp)};
}

describe('StudioEngine PCM parse-layer stamp (bus 1)', () => {
	it('stamps the exact wire seq (LE, high bits), current generation and open epoch', () => {
		const {engine, priv, master, stamps} = harness();
		// 0x01020304 catches byte-order swaps; first frame of a
		// generation is accepted at any seq.
		priv.handlePcmChunk(wire(0x01020304, {sample: 0.5}));
		priv.handlePcmChunk(wire(0x01020305));
		expect(stamps()).toEqual([
			{seq: 0x01020304, engineGeneration: 0, gateEpoch: 1, gateOpen: true},
			{seq: 0x01020305, engineGeneration: 0, gateEpoch: 1, gateOpen: true},
		]);
		expect([...master[0]!.samples]).toEqual([0.5, 0.5, 0.5, 0.5]);
		// Stamp generation is the same generation status reports.
		expect(engine.getStatus().engineGeneration).toBe(0);
		engine.shutdownNow();
	});

	it('keeps stamps exact across arbitrary chunk splits, coalescing and garbage resync', () => {
		const {engine, priv, stamps} = harness();
		const first = wire(10);
		// Byte-at-a-time: nothing emits before the frame completes.
		for (let i = 0; i < first.length - 1; i++) priv.handlePcmChunk(first.subarray(i, i + 1));
		expect(stamps()).toEqual([]);
		priv.handlePcmChunk(first.subarray(first.length - 1));
		// Garbage prefix (incl. a partial magic) + three coalesced
		// frames + trailing partial magic completed by the next chunk.
		priv.handlePcmChunk(
			Buffer.concat([Buffer.from([0x00, 0x46, 0x58, 0x99]), wire(11), wire(12), wire(13), Buffer.from('FX', 'ascii')]),
		);
		const last = wire(14);
		priv.handlePcmChunk(last.subarray(2));
		expect(stamps().map((s) => s.seq)).toEqual([10, 11, 12, 13, 14]);
		expect(stamps().every((s) => s.gateEpoch === 1 && s.gateOpen && s.engineGeneration === 0)).toBe(true);
		engine.shutdownNow();
	});

	it('gate epoch/open at parse time: mute, PTT and renderer block each move the epoch once', () => {
		const {engine, priv, stamps} = harness();
		const set = (patch: Partial<ActivityState>) => {
			priv.activity = {...IDLE_ACTIVITY, ...patch};
		};
		priv.handlePcmChunk(wire(1)); // open, epoch 1
		set({voiceSendMuted: true});
		priv.handlePcmChunk(wire(2)); // mute closes: epoch 2
		priv.handlePcmChunk(wire(3)); // repeat: same epoch, still forwarded (renderer silences)
		set({voiceSendMuted: true, pushToTalkGated: true});
		priv.handlePcmChunk(wire(4)); // PTT also closed: own epoch
		set({pushToTalkGated: true});
		priv.handlePcmChunk(wire(5)); // unmute but PTT-gated: still closed, new epoch
		set({masterSendBlocked: true});
		priv.handlePcmChunk(wire(6)); // renderer block: closed, new epoch
		set({});
		priv.handlePcmChunk(wire(7)); // reopen: new epoch, open
		expect(stamps().map((s) => [s.seq, s.gateEpoch, s.gateOpen])).toEqual([
			[1, 1, true],
			[2, 2, false],
			[3, 2, false],
			[4, 3, false],
			[5, 4, false],
			[6, 5, false],
			[7, 6, true],
		]);
		engine.shutdownNow();
	});

	it('a mute toggle between frames is not collapsed when activity is sent', () => {
		const {engine, priv, stamps} = harness();
		priv.handlePcmChunk(wire(1)); // epoch 1 open
		// Mute then unmute with NO frame in between: sendActivity
		// notes each tuple, so the next frame carries epoch 3 and
		// the renderer flushes the pre-mute ring instead of
		// reading the round trip as "nothing changed".
		priv.activity = {...IDLE_ACTIVITY, voiceSendMuted: true};
		priv.sendActivity();
		priv.activity = {...IDLE_ACTIVITY};
		priv.sendActivity();
		priv.handlePcmChunk(wire(2));
		expect(stamps().map((s) => [s.gateEpoch, s.gateOpen])).toEqual([
			[1, true],
			[3, true],
		]);
		engine.shutdownNow();
	});

	it('fixed-input failure and gate-ack latch flips between activity sends close the stamp', () => {
		const {engine, priv, stamps} = harness();
		priv.handlePcmChunk(wire(1));
		priv.fixedInputError = "capture 'voice-mic' failed";
		priv.handlePcmChunk(wire(2)); // latch flipped with no activity send: parse-time note catches it
		priv.fixedInputError = null;
		priv.handlePcmChunk(wire(3));
		priv.gateAckFailed = true;
		priv.handlePcmChunk(wire(4));
		priv.gateAckFailed = false;
		priv.handlePcmChunk(wire(5));
		expect(stamps().map((s) => [s.gateEpoch, s.gateOpen])).toEqual([
			[1, true],
			[2, false],
			[3, true],
			[4, false],
			[5, true],
		]);
		engine.shutdownNow();
	});

	it('provisional gate-ack lift stamps closed until the unblocked ack, then a new open epoch', () => {
		const {engine, priv, stamps} = harness();
		priv.handlePcmChunk(wire(1)); // epoch 1 open
		priv.gateAckFailed = true;
		priv.handlePcmChunk(wire(2)); // latched: epoch 2 closed
		// Phase-2 lift: the wire block is lifted to OBTAIN proof,
		// so the engine may already emit ungated samples, but
		// every snapshot still reports failed. The stamp must
		// stay closed in the SAME epoch — an open stamp here
		// would feed unproven audio and spend the epoch change
		// before the ack, leaving no flush when proof lands.
		priv.gateAckFailed = false;
		priv.gateAckProvisionalLift = true;
		expect(engine.getGateAckSnapshot().failed).toBe(true);
		priv.handlePcmChunk(wire(3));
		priv.gateAckProvisionalLift = false; // unblocked ack landed
		priv.handlePcmChunk(wire(4));
		expect(stamps().map((s) => [s.gateEpoch, s.gateOpen])).toEqual([
			[1, true],
			[2, false],
			[2, false],
			[3, true],
		]);
		engine.shutdownNow();
	});

	it('u32 wrap is accepted with exact stamps; duplicate/reverse drop+count, gap counted', () => {
		const {engine, priv, stamps} = harness();
		for (const seq of [0xfffffffe, 0xffffffff, 0, 1]) priv.handlePcmChunk(wire(seq));
		priv.handlePcmChunk(wire(1)); // duplicate
		priv.handlePcmChunk(wire(0)); // reverse
		priv.handlePcmChunk(wire(5)); // gap of 3 (2,3,4)
		expect(stamps().map((s) => s.seq)).toEqual([0xfffffffe, 0xffffffff, 0, 1, 5]);
		expect(engine.getMasterPcmDroppedFrames()).toBe(2);
		expect(engine.getStatus().droppedPcmFrames).toBe(3);
		engine.shutdownNow();
	});

	it('legacy FXP1 Master is main-stamped; malformed/unknown frames never emit or poison seq', () => {
		const {engine, priv, share, stamps} = harness();
		priv.handlePcmChunk(wire(7, {episode: null})); // FXP1: seq on wire, stamp is main-owned
		priv.handlePcmChunk(wire(1, {bus: 2, episode: null})); // legacy share: unprovable, dropped
		priv.handlePcmChunk(wire(8, {bus: 254})); // retired monitor cue
		priv.handlePcmChunk(wire(8, {bus: 255})); // retired mic-test
		priv.handlePcmChunk(wire(8, {frames: 0})); // empty Master: counted, seq not consumed
		priv.handlePcmChunk(wire(8, {channels: 1})); // non-stereo: counted, seq not consumed
		// Corrupt header (9 channels) resyncs onto the next magic.
		const corrupt = wire(8, {channels: 2});
		corrupt[5] = 9;
		priv.handlePcmChunk(Buffer.concat([corrupt, wire(8)]));
		expect(stamps()).toEqual([
			{seq: 7, engineGeneration: 0, gateEpoch: 1, gateOpen: true},
			{seq: 8, engineGeneration: 0, gateEpoch: 1, gateOpen: true},
		]);
		expect(share).toEqual([]);
		expect(engine.getMasterPcmDroppedFrames()).toBe(2);
		expect(engine.getSuppressionState()).toMatchObject({shareDirectPcmDroppedEvents: 1});
		engine.shutdownNow();
	});

	it('bus specificity: 2/252 proof-gated, 253 unstamped Master-only, seq trackers per stream', () => {
		const {engine, priv, share, discord, stamps} = harness();
		priv.handlePcmChunk(wire(10)); // bus 1
		priv.handlePcmChunk(wire(10, {bus: 253})); // same seq, own tracker: forwarded
		priv.handlePcmChunk(wire(10, {bus: 2, episode: 6})); // unproven share: dropped+counted
		priv.handlePcmChunk(wire(11, {bus: 252, episode: 6})); // unproven Discord+share: dropped+counted
		// 252/253 are one Discord stream: the dropped 252 consumed
		// seq 11, so a 253 replay of 11 is a duplicate, 12 flows.
		priv.handlePcmChunk(wire(11, {bus: 253}));
		priv.handlePcmChunk(wire(12, {bus: 253}));
		priv.handlePcmChunk(wire(11)); // bus 1 unaffected by Discord seq
		expect(stamps().map((s) => s.seq)).toEqual([10, 11]);
		expect(share).toEqual([]);
		expect(discord.map((d) => d.containsShare)).toEqual([false, false]);
		expect(engine.getSuppressionState()).toMatchObject({
			shareDirectPcmDroppedEvents: 1,
			discordSharePcmDroppedEvents: 1,
		});
		// The bus-253 duplicate is counted too, never silent.
		expect(engine.getDiscordMasterPcmDroppedFrames()).toBe(1);
		expect(engine.getStatus().discordMasterPcmDroppedFrames).toBe(1);
		engine.shutdownNow();
	});

	it('bus-253 empty/non-stereo/reverse drops are counted, seq not poisoned', () => {
		const {engine, priv, discord} = harness();
		priv.handlePcmChunk(wire(1, {bus: 253, frames: 0}));
		priv.handlePcmChunk(wire(1, {bus: 253, channels: 1}));
		priv.handlePcmChunk(wire(1, {bus: 253}));
		priv.handlePcmChunk(wire(1, {bus: 253})); // duplicate
		priv.handlePcmChunk(wire(0, {bus: 253})); // reverse
		priv.handlePcmChunk(wire(2, {bus: 253}));
		expect(discord).toHaveLength(2);
		expect(engine.getDiscordMasterPcmDroppedFrames()).toBe(4);
		engine.shutdownNow();
	});

	it('a throwing Master callback consumes one frame, never wedges the parser or the stamp', () => {
		const stamps: Array<MasterPcmStamp> = [];
		let calls = 0;
		const engine = new StudioEngine({
			onMasterPcm: (_samples, stamp) => {
				calls += 1;
				if (calls === 1) throw new Error('consumer fault');
				stamps.push(stamp);
			},
		});
		const priv = engine as unknown as EnginePriv;
		priv.handlePcmChunk(Buffer.concat([wire(1), wire(2), wire(3)]));
		expect(stamps.map((s) => s.seq)).toEqual([2, 3]);
		// Consumed frame is counted, not only logged.
		expect(engine.getPcmParserCounters().pcmCallbackExceptions).toBe(1);
		expect(engine.getStatus().pcmCallbackExceptions).toBe(1);
		engine.shutdownNow();
	});

	it('corrupt header, garbage resync and unknown buses are counted exactly, stream recovers', () => {
		const {engine, priv, stamps} = harness();
		priv.handlePcmChunk(Buffer.concat([Buffer.from('xxxxx'), wire(1)])); // 5 garbage bytes
		priv.handlePcmChunk(wire(2, {bus: 254})); // retired bus
		priv.handlePcmChunk(wire(2, {bus: 99, frames: 0})); // empty unknown bus
		const corrupt = wire(2); // 16 header + 16 sample bytes
		corrupt[5] = 9; // channels > 8
		priv.handlePcmChunk(Buffer.concat([corrupt, wire(2)])); // skip 1 + resync past 31
		priv.handlePcmChunk(Buffer.from('abcdefgh')); // no magic: 5 discarded, 3-byte tail kept
		priv.handlePcmChunk(wire(3)); // retained tail falls out: +3
		expect(stamps().map((st) => st.seq)).toEqual([1, 2, 3]);
		expect(engine.getPcmParserCounters()).toEqual({
			pcmCorruptHeaderResyncs: 1,
			pcmResyncDiscardedBytes: 5 + 32 + 5 + 3,
			pcmUnknownBusFrames: 2,
			pcmCallbackExceptions: 0,
		});
		expect(engine.getStatus()).toMatchObject({pcmCorruptHeaderResyncs: 1, pcmUnknownBusFrames: 2});
		// Unknown/corrupt frames consumed no seq and no bus drop.
		expect(engine.getMasterPcmDroppedFrames()).toBe(0);
		engine.shutdownNow();
	});

	it('channels=0 and oversized frames headers each count one corrupt resync', () => {
		const {engine, priv, stamps} = harness();
		const zeroChannels = wire(1).subarray(0, 16);
		zeroChannels[5] = 0;
		const oversized = wire(1).subarray(0, 16);
		oversized.writeUInt16LE(48001, 6); // > 1 s packet cap, header only
		priv.handlePcmChunk(Buffer.concat([zeroChannels, oversized, wire(1)]));
		expect(stamps().map((st) => st.seq)).toEqual([1]);
		expect(engine.getPcmParserCounters()).toMatchObject({
			pcmCorruptHeaderResyncs: 2,
			pcmResyncDiscardedBytes: 32,
		});
		engine.shutdownNow();
	});
});

// Generation is only meaningful across a real respawn: the
// spawn path bumps it (proof discard), clears the seq trackers
// and the partial-frame buffer, and stale-child chunks drop.
// A private-field poke would prove none of that wiring.
const STAMP_FAKE_ENGINE = `#!/usr/bin/env node
const emit = (obj) => process.stderr.write(JSON.stringify(obj) + '\\n');
// Record the actual engine pid (the node grandchild behind the
// Windows .cmd wrapper) so the test can prove the tree is gone,
// not merely that the wrapper exited.
require('node:fs').appendFileSync(require('node:path').join(__dirname, 'engine-pids.txt'), String(process.pid) + '\\n');
let seq = 0;
emit({type: 'ready', version: 'test', platform: 'test'});
setInterval(() => {
	const buf = Buffer.alloc(16 + 2 * 2 * 4);
	buf.write('FXP2', 0, 'ascii');
	buf[4] = 1; buf[5] = 2;
	buf.writeUInt16LE(2, 6);
	buf.writeUInt32LE(seq++, 8);
	buf.writeUInt32LE(0, 12);
	buf.writeFloatLE(0.25, 16);
	process.stdout.write(buf);
}, 5);
let buffer = '';
// Windows .cmd wrapper kill leaves this node grandchild orphaned;
// EOF on the inherited stdin must end it, not emit stale PCM forever.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
	buffer += chunk.toString('utf8');
	let at;
	while ((at = buffer.indexOf('\\n')) >= 0) {
		const line = buffer.slice(0, at).trim();
		buffer = buffer.slice(at + 1);
		if (!line) continue;
		let command;
		try { command = JSON.parse(line); } catch { continue; }
		if (command.type === 'activity') {
			emit({type: 'activity-ack', gateSeq: command.gateSeq, voiceSendMuted: command.voiceSendMuted === true, pushToTalkGated: command.pushToTalkGated === true, masterSendBlocked: command.masterSendBlocked === true, playbackRoute: command.playbackRoute || 'unknown'});
		}
		if (command.type === 'shutdown') process.exit(0);
	}
});
`;

describe('StudioEngine stamp across a real engine respawn', () => {
	const dirs: Array<string> = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true, maxRetries: 20, retryDelay: 50});
		delete process.env.FLUXER_STUDIO_ENGINE;
	});

	// Cumulative inner arithmetic: waitFor 8 s x3 sequential
	// plus the Windows taskkill cap 10 s = 34 s worst named
	// total, above the default 5 s test timeout and above a
	// 30 s outer, so the explicit outer is 45 s and an inner
	// wait still fails by its own name first.
	it('new process stamps a higher generation, restarted seq is accepted, stale child drops counted', {timeout: 45_000}, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-fake-engine-'));
		dirs.push(dir);
		let binary: string;
		if (process.platform === 'win32') {
			fs.writeFileSync(path.join(dir, 'fake-engine.cjs'), STAMP_FAKE_ENGINE);
			binary = path.join(dir, 'studio-engine.cmd');
			fs.writeFileSync(binary, `@echo off\r\n"${process.execPath}" "%~dp0fake-engine.cjs" %*\r\n`);
		} else {
			binary = path.join(dir, 'studio-engine');
			fs.writeFileSync(binary, STAMP_FAKE_ENGINE, {mode: 0o755});
		}
		process.env.FLUXER_STUDIO_ENGINE = binary;
		const stamps: Array<MasterPcmStamp> = [];
		const engine = new StudioEngine({onMasterPcm: (_samples, stamp) => stamps.push(stamp)}, {powerGraceMs: 50});
		const priv = engine as unknown as EnginePriv;
		const waitFor = async (predicate: () => boolean, timeoutMs = 8000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (predicate()) return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error('waitFor timed out');
		};
		try {
			engine.setActivity({...IDLE_ACTIVITY, inCall: true}, defaultStudioProfile());
			await waitFor(() => stamps.length >= 12);
			const firstGeneration = stamps[0]!.engineGeneration;
			expect(firstGeneration).toBeGreaterThan(0); // spawn discarded the pre-spawn generation
			expect(stamps.every((s) => s.engineGeneration === firstGeneration)).toBe(true);
			expect(stamps[0]!.seq).toBe(0);
			const oldChild = priv.child;
			expect(oldChild).not.toBeNull();
			const lastOldSeq = stamps[stamps.length - 1]!.seq;
			expect(lastOldSeq).toBeGreaterThanOrEqual(11);
			// Kill the whole tree and prove termination. On Windows
			// the spawned child is only the .cmd wrapper: killing it
			// alone orphaned the node engine, which kept emitting
			// stale PCM (.83 CI counted 46/43 such chunks). taskkill
			// /T /F takes wrapper + grandchild; POSIX execs the
			// script directly, so SIGKILL is the whole tree.
			const enginePids = fs
				.readFileSync(path.join(dir, 'engine-pids.txt'), 'utf8')
				.trim()
				.split(/\s+/)
				.map(Number);
			const oldEnginePid = enginePids[enginePids.length - 1]!;
			const isAlive = (pid: number): boolean => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === 'EPERM';
				}
			};
			expect(Number.isSafeInteger(oldEnginePid)).toBe(true);
			expect(isAlive(oldEnginePid)).toBe(true);
			if (process.platform === 'win32') {
				expect(oldChild!.pid).toBeDefined();
				// Bounded child (10 s; cumulative 34 s < 45 s outer): a hung
				// taskkill fails here by name, never waits forever.
				const killed = spawnSync('taskkill.exe', ['/PID', String(oldChild!.pid), '/T', '/F'], {
					encoding: 'utf8',
					timeout: 10_000,
					killSignal: 'SIGTERM',
				});
				expect(
					killed.status,
					(killed.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
						? 'taskkill timed out after 10000ms (child killed)'
						: killed.stderr || killed.stdout,
				).toBe(0);
			} else {
				oldChild!.kill('SIGKILL');
			}
			// Termination proof: wrapper exited AND the recorded
			// engine pid no longer exists. No orphan may emit PCM
			// into the respawned generation.
			await waitFor(
				() => (oldChild!.exitCode !== null || oldChild!.signalCode !== null) && !isAlive(oldEnginePid),
			);
			// Respawn (backoff) with seq restarting at 0: accepted
			// only because spawn cleared the tracker — against the
			// dead process's seq every frame would read reverse.
			await waitFor(() => stamps.some((s) => s.engineGeneration > firstGeneration));
			const newStamps = stamps.filter((s) => s.engineGeneration > firstGeneration);
			expect(newStamps[0]!.seq).toBeLessThanOrEqual(2);
			expect(engine.getStatus().engineGeneration).toBe(newStamps[0]!.engineGeneration);
			// Buffered PCM from the dead process drops whole+counted,
			// even with a seq that would otherwise be accepted.
			const before = stamps.length;
			// Absolute count is platform-dependent (.83 CI: x64 46,
			// arm64 43): killing the Windows .cmd wrapper leaves the
			// node grandchild emitting stale chunks until stdin EOF
			// (now tree-killed and proved gone above), and buffered
			// pipe data may also arrive after respawn.
			// Those drops are the product behaviour working. Measure
			// this injection exactly instead: baseline and assertion
			// are synchronous, so no pipe chunk can interleave.
			const staleBefore = engine.getSuppressionState()?.staleEnginePcmChunksDropped ?? 0;
			priv.handlePcmChunk(wire(999999), oldChild);
			expect(stamps.slice(before).some((s) => s.seq === 999999)).toBe(false);
			expect(engine.getSuppressionState()?.staleEnginePcmChunksDropped).toBe(staleBefore + 1);
		} finally {
			engine.shutdownNow();
		}
	});
});

describe('StudioEngine PCM parser fast path equivalence (round 17)', () => {
	it('aligned, unaligned, legacy-head and garbage-resync frames decode identically', () => {
		const {engine, priv, master} = harness();
		const values = [0, -0, 0.5, -1, 1.5, 1e-30, 12345.678, -0.0001];
		const frame = (seq: number, episode: number | null = 0): Buffer => {
			const buf = wire(seq, {frames: 4, episode});
			const header = episode == null ? 12 : 16;
			values.forEach((value, i) => buf.writeFloatLE(value, header + i * 4));
			return buf;
		};
		// Magic at head (aligned slice path), coalesced second
		// packet, legacy FXP1 at head, then 1 garbage byte so
		// the resync search runs and the payload is unaligned
		// (per-sample decode), then a split frame.
		priv.handlePcmChunk(Buffer.concat([frame(1), frame(2)]));
		priv.handlePcmChunk(frame(3, null));
		priv.handlePcmChunk(Buffer.concat([Buffer.from([0x99]), frame(4)]));
		const split = frame(5);
		priv.handlePcmChunk(split.subarray(0, 7));
		priv.handlePcmChunk(split.subarray(7));
		expect(master.map((m) => m.stamp.seq)).toEqual([1, 2, 3, 4, 5]);
		const expected = [...new Float32Array(values)];
		for (const m of master) expect([...m.samples]).toEqual(expected);
		// Samples are copies: mutating a delivered frame cannot
		// reach the parser buffer or later frames.
		master[0]!.samples[2] = 9;
		expect(master[1]!.samples[2]).toBe(0.5);
		expect(engine.getPcmParserCounters().pcmResyncDiscardedBytes).toBe(1);
		engine.shutdownNow();
	});
});
