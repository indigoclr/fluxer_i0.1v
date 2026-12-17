// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	decodeOpusPlcFrames,
	DISCORD_VOICE_PINNED_VERSION,
	opusDecoderSupportsFec,
	probeDiscordVoiceCounterContract,
	probeDiscordVoiceReceiveContract,
	probeOpusPlcCapability,
	RECEIVE_REORDER_WINDOW_MAX_MS,
	RECEIVE_REORDER_WINDOW_MIN_MS,
	rtpTimestampDiff,
	RtpReorderBuffer,
	getDiscordBotState,
	plcFrame,
	queueReceivedPcm,
	queueReceiveLossConcealment,
	receiveConsumeFrames,
	receiveOnsetPlan,
	receivePacketFrames,
	resetReceiveHopCounters,
	setDiscordReceivePcmSink,
	setDiscordReceiving,
} from './DiscordBotAdapter';

/** Deterministic RNG so every synthetic network is reproducible. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}
const pkt = (seq: number) => Buffer.from([seq & 0xff, (seq >> 8) & 0xff]);

type OpusCtor = new (rate: number, channels: number) => {
	encode(pcm: Buffer, frameSize: number): Buffer;
	decode(packet: Buffer): Buffer;
	delete(): void;
};
async function loadOpus(): Promise<OpusCtor> {
	const opus = (await import('opusscript')) as unknown as {default: OpusCtor};
	return opus.default;
}

describe('B-1 private-API contract', () => {
	const good = {
		onUdpMessage: () => {},
		ssrcMap: {get: () => undefined},
		subscribe: () => ({on: () => {}}),
		speaking: {on: () => {}},
	};
	it('pinned version + full receiver shape passes', () => {
		expect(probeDiscordVoiceReceiveContract(good as never, DISCORD_VOICE_PINNED_VERSION))
			.toEqual({ok: true, failures: []});
	});
	it('every mismatch is named, never a bare false', () => {
		expect(probeDiscordVoiceReceiveContract(good as never, '0.20.0').failures)
			.toEqual([`version:0.20.0!=${DISCORD_VOICE_PINNED_VERSION}`]);
		expect(probeDiscordVoiceReceiveContract(good as never, null).failures[0]).toContain('version:unknown');
		expect(probeDiscordVoiceReceiveContract(undefined, DISCORD_VOICE_PINNED_VERSION).failures)
			.toEqual(['receiver']);
		const broken = probeDiscordVoiceReceiveContract(
			{ssrcMap: {}, speaking: {}} as never,
			DISCORD_VOICE_PINNED_VERSION,
		);
		expect(broken.ok).toBe(false);
		expect(broken.failures).toEqual([
			'receiver.onUdpMessage',
			'receiver.ssrcMap.get',
			'receiver.subscribe',
			'receiver.speaking.on',
		]);
	});
	it('counter path probed by name (ready edge shape)', () => {
		expect(probeDiscordVoiceCounterContract({
			networking: {state: {connectionData: {packetsPlayed: 0}}},
		}).ok).toBe(true);
		expect(probeDiscordVoiceCounterContract({networking: {state: {connectionData: {}}}}).failures)
			.toEqual(['networking.state.connectionData.packetsPlayed']);
		expect(probeDiscordVoiceCounterContract(undefined).ok).toBe(false);
	});
	it('package.json exact-pins the private-API dependencies', () => {
		const pkg = JSON.parse(
			fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'),
		) as {dependencies: Record<string, string>};
		expect(pkg.dependencies['@discordjs/voice']).toBe(DISCORD_VOICE_PINNED_VERSION);
		expect(pkg.dependencies.opusscript).toBe('0.1.1');
	});
	it('the installed library reports the pinned version', async () => {
		const voice = (await import('@discordjs/voice')) as {version?: string};
		expect(voice.version).toBe(DISCORD_VOICE_PINNED_VERSION);
	});
});

describe('B-2 RTP timestamp timeline', () => {
	it('timestamp arithmetic is wrap-safe', () => {
		expect(rtpTimestampDiff(960, 0xfffffc40)).toBe(1920);
		expect(rtpTimestampDiff(0, 960)).toBe(-960);
	});
	it('gap length comes from timestamps: 60 ms packet = 3 frames, 2x10 ms = 1', () => {
		const wide = new RtpReorderBuffer();
		wide.push(1, pkt(1), 0, 100_000);
		wide.push(2, pkt(2), 60, 102_880);
		wide.push(4, pkt(4), 180, 108_640); // seq 3 (60 ms) missing
		const flushed = wide.flushExpired(180 + 200);
		expect(flushed.lost).toBe(1);
		expect(flushed.lostFrames).toBe(3);

		const narrow = new RtpReorderBuffer();
		narrow.push(1, pkt(1), 0, 50_000);
		narrow.push(2, pkt(2), 10, 50_480);
		narrow.push(5, pkt(5), 40, 51_920); // seq 3+4 (10 ms each) missing
		const flushed2 = narrow.flushExpired(40 + 200);
		expect(flushed2.lost).toBe(2);
		expect(flushed2.lostFrames).toBe(1);
	});
	it('DTX: sequence-contiguous timestamp jump is silence, not loss', () => {
		const buffer = new RtpReorderBuffer();
		buffer.push(10, pkt(10), 0, 1_000_000);
		buffer.push(11, pkt(11), 20, 1_000_960);
		// 200 ms of DTX silence, then speech: seq contiguous.
		const resumed = buffer.push(12, pkt(12), 240, 1_000_960 + 960 + 9_600);
		expect(resumed.packets).toEqual([pkt(12)]); // immediate, no window wait
		expect(resumed.lost).toBe(0);
		expect(resumed.lostFrames).toBe(0);
		expect(resumed.dtxGapFrames).toBe(10);
		// Frame duration was not relearned from the jump.
		const next = buffer.push(13, pkt(13), 260, 1_000_960 + 960 + 9_600 + 960);
		expect(next.dtxGapFrames).toBe(0);
	});
	it('DTX silence inside a real loss cannot inflate concealment past 60 ms/packet', () => {
		const buffer = new RtpReorderBuffer();
		buffer.push(1, pkt(1), 0, 0);
		buffer.push(2, pkt(2), 20, 960);
		buffer.push(4, pkt(4), 260, 960 + 960 + 9_600); // 1 lost + 200 ms silence (inside the 300 ms resync gap)
		const flushed = buffer.flushExpired(260 + 200);
		expect(flushed.lost).toBe(1);
		expect(flushed.lostFrames).toBe(3);
	});
	it('loss across the 32-bit timestamp wrap sizes correctly', () => {
		const buffer = new RtpReorderBuffer();
		buffer.push(1, pkt(1), 0, 0xfffff800);
		buffer.push(2, pkt(2), 20, (0xfffff800 + 960) >>> 0);
		buffer.push(4, pkt(4), 60, (0xfffff800 + 960 * 3) >>> 0);
		const flushed = buffer.flushExpired(60 + 200);
		expect(flushed.lost).toBe(1);
		expect(flushed.lostFrames).toBe(1);
	});
	it('two speakers: random origins, wall-clock offsets keep the real difference', () => {
		const a = new RtpReorderBuffer();
		const b = new RtpReorderBuffer();
		// A speaks from wall 1000 (origin 3.9e9), B from 1040 (origin 500).
		for (let i = 0; i < 30; i++) {
			a.push(100 + i, pkt(i), 1000 + i * 20, (3_900_000_000 + i * 960) >>> 0);
			b.push(50_000 + i, pkt(i), 1040 + i * 20, 500 + i * 960);
		}
		expect(a.speakerOffsetMs()).toBe(1000);
		expect(b.speakerOffsetMs()).toBe(1040);
		// Same speech instant (A frame 2 = B frame 0) maps to one wall time.
		expect(a.wallTimeForTimestampMs((3_900_000_000 + 1920) >>> 0)).toBe(1040);
		expect(b.wallTimeForTimestampMs(500)).toBe(1040);
	});
});

describe('B-4 adaptive jitter window', () => {
	/** 400 packets, uniform delay spread, arrivals in wall order,
	 * flush timer simulated at every arrival. Returns counters. */
	function run(spreadMs: number, seed: number) {
		const random = rng(seed);
		const buffer = new RtpReorderBuffer();
		const arrivals = Array.from({length: 400}, (_, i) => ({
			seq: i,
			atMs: i * 20 + random() * spreadMs,
			timestamp: 1_000_000 + i * 960,
		})).sort((x, y) => x.atMs - y.atMs);
		let released = 0;
		let lost = 0;
		let late = 0;
		let lostAfterWarmup = 0;
		const apply = (r: {packets: Array<Buffer>; lost: number; droppedLate: number}, atMs: number) => {
			released += r.packets.length;
			lost += r.lost;
			late += r.droppedLate;
			if (atMs > 100 * 20) lostAfterWarmup += r.lost;
		};
		for (const arrival of arrivals) {
			apply(buffer.flushExpired(arrival.atMs), arrival.atMs);
			apply(buffer.push(arrival.seq, pkt(arrival.seq), arrival.atMs, arrival.timestamp), arrival.atMs);
		}
		apply(buffer.flushExpired(400 * 20 + 1000), 400 * 20 + 1000);
		return {buffer, released, lost, late, lostAfterWarmup};
	}
	it('0 ms jitter: window shrinks to the floor, nothing lost', () => {
		const r = run(0, 1);
		expect(r.buffer.adaptiveWindowMs()).toBe(RECEIVE_REORDER_WINDOW_MIN_MS);
		expect(r.buffer.jitterP95Ms()).toBe(0);
		expect(r.released).toBe(400);
		expect(r.lost).toBe(0);
	});
	it('50 ms jitter (seeded): window within the p98+20 bound, no warmup-after loss in this run', () => {
		// p98 <= 50 ms spread, so p98+20 rounded up is <= 70 ms by
		// construction; zero loss after warmup is what THIS seeded
		// run shows, not a guarantee — a p98 window by definition
		// does not cover the tail past p98.
		const r = run(50, 2);
		expect(r.buffer.adaptiveWindowMs()).toBeGreaterThanOrEqual(50);
		expect(r.buffer.adaptiveWindowMs()).toBeLessThanOrEqual(70);
		expect(r.lostAfterWarmup).toBe(0);
		expect(r.released + r.lost).toBe(400);
	});
	it('150 ms jitter (seeded): window grows past the old fixed 80 ms, bounded, no warmup-after loss in this run', () => {
		const r = run(150, 3);
		expect(r.buffer.adaptiveWindowMs()).toBeGreaterThan(80);
		expect(r.buffer.adaptiveWindowMs()).toBeLessThanOrEqual(RECEIVE_REORDER_WINDOW_MAX_MS);
		expect(r.lostAfterWarmup).toBe(0);
		expect(r.released + r.lost).toBe(400);
	});
	it('untimestamped callers keep the fixed default (existing contract)', () => {
		const buffer = new RtpReorderBuffer();
		for (let i = 0; i < 40; i++) buffer.push(i, pkt(i), i * 20);
		expect(buffer.adaptiveWindowMs()).toBe(80);
	});
});

describe('B-3 real libopus PLC, no fake FEC', () => {
	it('capability detection and PLC quality on the shipped opusscript', async () => {
		const Ctor = await loadOpus();
		expect(probeOpusPlcCapability(Ctor as never)).toBe(true);
		expect(probeOpusPlcCapability(null)).toBe(false);
		const encoder = new Ctor(48000, 2);
		const packets: Array<Buffer> = [];
		for (let f = 0; f < 20; f++) {
			const pcm = Buffer.alloc(960 * 4);
			for (let i = 0; i < 960; i++) {
				const t = f * 960 + i;
				const v = Math.round(9000 * Math.sin(2 * Math.PI * 180 * t / 48000)
					+ 4000 * Math.sin(2 * Math.PI * 540 * t / 48000));
				pcm.writeInt16LE(v, i * 4);
				pcm.writeInt16LE(v, i * 4 + 2);
			}
			packets.push(encoder.encode(pcm, 960));
		}
		const reference = new Ctor(48000, 2);
		let trueFrame: Buffer = Buffer.alloc(0);
		for (let f = 0; f <= 10; f++) trueFrame = reference.decode(packets[f]!);
		const decoder = new Ctor(48000, 2);
		// FEC is genuinely absent from the wrapper; never faked.
		expect(opusDecoderSupportsFec(decoder as never)).toBe(false);
		for (let f = 0; f < 10; f++) decoder.decode(packets[f]!);
		const plc = decodeOpusPlcFrames(decoder as never, 1);
		expect(plc).not.toBeNull();
		expect(plc!.length).toBe(960 * 2);
		const rms = (values: Array<number>) =>
			Math.sqrt(values.reduce((s, v) => s + v * v, 0) / values.length);
		const truth = Array.from({length: 960}, (_, i) => trueFrame.readInt16LE(i * 4) / 32768);
		const plcError = rms(truth.map((v, i) => v - (plc![i * 2] ?? 0)));
		// Real concealment: far closer to the lost frame than silence.
		expect(plcError).toBeLessThan(rms(truth) * 0.4);
		// Burst: 5 frames spans two 60 ms libopus PLC calls.
		expect(decodeOpusPlcFrames(decoder as never, 5)!.length).toBe(5 * 960 * 2);
		decoder.delete();
		reference.delete();
		encoder.delete();
	});
	it('throwing/short decoders fall back (null), never fabricate', () => {
		expect(decodeOpusPlcFrames({decode: () => { throw new Error('x'); }, delete: () => {}}, 1)).toBeNull();
		expect(decodeOpusPlcFrames({decode: () => Buffer.alloc(10), delete: () => {}}, 1)).toBeNull();
		expect(decodeOpusPlcFrames(null, 1)).toBeNull();
	});
	it.each([0.01, 0.05, 0.10])(
		'loss %s: timeline frames exactly accounted (released + PLC = sent)',
		async (rate) => {
			const Ctor = await loadOpus();
			const encoder = new Ctor(48000, 2);
			const total = 500;
			const packets: Array<Buffer> = [];
			for (let f = 0; f < total; f++) {
				const pcm = Buffer.alloc(960 * 4);
				for (let i = 0; i < 960; i++) {
					const v = Math.round(8000 * Math.sin(2 * Math.PI * 200 * (f * 960 + i) / 48000));
					pcm.writeInt16LE(v, i * 4);
					pcm.writeInt16LE(v, i * 4 + 2);
				}
				packets.push(encoder.encode(pcm, 960));
			}
			const random = rng(42);
			// Never drop the first/last packet: edge loss has no
			// packet behind it to declare against (tick tail owns it).
			const dropped = new Set<number>();
			for (let i = 1; i < total - 1; i++) if (random() < rate) dropped.add(i);
			const buffer = new RtpReorderBuffer();
			const decoder = new Ctor(48000, 2);
			let released = 0;
			let lostPackets = 0;
			let plcFrames = 0;
			let decodeErrors = 0;
			const apply = (r: ReturnType<RtpReorderBuffer['push']>) => {
				if (r.lostFrames > 0) {
					const plc = decodeOpusPlcFrames(decoder as never, r.lostFrames);
					expect(plc).not.toBeNull();
					plcFrames += r.lostFrames;
				}
				lostPackets += r.lost;
				for (const packet of r.packets) {
					released += 1;
					try { decoder.decode(packet); } catch { decodeErrors += 1; }
				}
			};
			for (let i = 0; i < total; i++) {
				apply(buffer.flushExpired(i * 20));
				if (!dropped.has(i)) apply(buffer.push(i, packets[i]!, i * 20, 2_000_000 + i * 960));
			}
			apply(buffer.flushExpired(total * 20 + 1000));
			expect(lostPackets).toBe(dropped.size);
			expect(plcFrames).toBe(dropped.size); // 20 ms frames
			expect(released + plcFrames).toBe(total);
			expect(decodeErrors).toBe(0);
			decoder.delete();
			encoder.delete();
		},
	);
});

describe('B-4 gap clock is keyed to the missing sequence', () => {
	it('continuing gap: later packets behind the SAME missing sequence never extend its wait', () => {
		const buffer = new RtpReorderBuffer();
		buffer.push(10, pkt(10), 0);
		// 11 missing; the stream keeps arriving behind it every
		// 20 ms. If any arrival reset the clock, loss would never
		// be declared while the stream continues.
		for (let seq = 12; seq <= 20; seq++) {
			buffer.push(seq, pkt(seq), (seq - 11) * 20);
		}
		// Gap opened at 20 ms, default window 80 ms: due at 100,
		// regardless of arrivals at 40..180 behind it.
		expect(buffer.flushDueInMs(180)).toBe(0);
		const flushed = buffer.flushExpired(100);
		expect(flushed.lost).toBe(1); // seq 11, on the original clock
		expect(flushed.packets.length).toBe(9);
	});
	it('changed gap: a new missing sequence gets a fresh clock, not the old gap\'s', () => {
		const buffer = new RtpReorderBuffer();
		buffer.push(10, pkt(10), 0);
		buffer.push(12, pkt(12), 20); // 11 missing, clock from 20
		buffer.push(14, pkt(14), 40); // 13 also missing behind it
		// 11 lands late at 90: 11+12 release, the gap is now 13.
		const filled = buffer.push(11, pkt(11), 90);
		expect(filled.packets).toEqual([pkt(11), pkt(12)]);
		// Old clock would expire at 100 and declare 13 lost after
		// only 10 ms of waiting on it; the fresh clock runs to 170.
		expect(buffer.flushExpired(100).packets).toEqual([]);
		expect(buffer.flushDueInMs(90)).toBe(80);
		const flushed = buffer.flushExpired(170);
		expect(flushed.lost).toBe(1); // seq 13
		expect(flushed.packets).toEqual([pkt(14)]);
	});
});

describe('DAVE decrypt fix (upstream 0.19.2 transition-0 throw)', () => {
	function fakeSessionClass(behavior: {ready?: boolean; error?: string}) {
		const recovered: Array<number> = [];
		class FakeDaveSession {
			session = {
				ready: behavior.ready ?? true,
				canPassthrough: () => false,
				decrypt: (_userId: string, _mediaType: number, packet: Buffer) => {
					if (behavior.error) throw new Error(behavior.error);
					return Buffer.concat([Buffer.from('opus:'), packet]);
				},
			};
			protocolVersion = 1;
			lastTransitionId: number | undefined = 0;
			pendingTransitions = new Map<number, number>();
			reinitializing = false;
			consecutiveFailures = 0;
			failureTolerance = 36;
			recoverFromInvalidTransition(id: number) {
				recovered.push(id);
				this.consecutiveFailures = 0;
			}
			emit() {}
			decrypt(_packet: Buffer, _userId: string): Buffer | null {
				throw new Error('library decrypt must be replaced');
			}
		}
		return {FakeDaveSession, recovered};
	}

	it('transition 0 recovers instead of throwing into the UDP handler', async () => {
		const {installDaveDecryptFix} = await import('./DiscordBotAdapter');
		const {FakeDaveSession, recovered} = fakeSessionClass({error: 'DecryptionFailed'});
		expect(installDaveDecryptFix({DAVESession: FakeDaveSession})).toBe(true);
		const session = new FakeDaveSession();
		for (let i = 0; i < 40; i++) {
			expect(session.decrypt(Buffer.from([1, 2, 3]), 'user')).toBeNull();
		}
		expect(recovered).toEqual([0]);
	});

	it('not-ready DAVE packet is dropped, never returned as Opus', async () => {
		const {installDaveDecryptFix} = await import('./DiscordBotAdapter');
		const {FakeDaveSession} = fakeSessionClass({ready: false});
		installDaveDecryptFix({DAVESession: FakeDaveSession});
		const session = new FakeDaveSession();
		expect(session.decrypt(Buffer.from([9, 9, 9]), 'user')).toBeNull();
		session.protocolVersion = 0;
		expect(session.decrypt(Buffer.from([9, 9, 9]), 'user')).toEqual(Buffer.from([9, 9, 9]));
	});

	it('unencrypted Opus passes through and does not feed failure tolerance', async () => {
		const {installDaveDecryptFix} = await import('./DiscordBotAdapter');
		const {FakeDaveSession, recovered} = fakeSessionClass({
			error: 'UnencryptedWhenPassthroughDisabled',
		});
		installDaveDecryptFix({DAVESession: FakeDaveSession});
		const session = new FakeDaveSession();
		for (let i = 0; i < 40; i++) {
			expect(session.decrypt(Buffer.from([4, 5]), 'user')).toEqual(Buffer.from([4, 5]));
		}
		expect(recovered).toEqual([]);
		expect(session.consecutiveFailures).toBe(0);
	});

	it('shape mismatch leaves the library untouched and reports false', async () => {
		const {installDaveDecryptFix} = await import('./DiscordBotAdapter');
		expect(installDaveDecryptFix({})).toBe(false);
		expect(installDaveDecryptFix(null)).toBe(false);
	});
});

describe('.88 60 ms packet crackle', () => {
	afterEach(() => {
		vi.useRealTimers();
		setDiscordReceivePcmSink(null);
		setDiscordReceiving(false);
		resetReceiveHopCounters();
	});
	it('60 ms RTP: one lost packet is 3 declared frames (414 = 138 x 3), DTX is not loss', () => {
		const b = new RtpReorderBuffer();
		// 60 ms packets: timestamp step 2880, seq contiguous.
		b.push(1, pkt(1), 0, 0);
		b.push(2, pkt(2), 60, 2880);
		b.push(4, pkt(4), 180, 8640); // seq 3 lost, held behind gap
		const flushed = b.flushExpired(180 + 500);
		expect(flushed.lost).toBe(1);
		expect(flushed.lostFrames).toBe(3);
		// Seq-contiguous timestamp jump = sender DTX silence.
		const dtx = b.push(5, pkt(5), 1000, 8640 + 2880 + 9600);
		expect(dtx.lost).toBe(0);
		expect(dtx.dtxGapFrames).toBe(10);
	});
	it('jitter sizing scales with packet duration, 20 ms unchanged', () => {
		expect(receivePacketFrames(960)).toBe(1);
		expect(receivePacketFrames(2880)).toBe(3);
		expect(receiveOnsetPlan(1)).toEqual({prebufferFrames: 2, maxWaitMs: 40, targetDepthFrames: 2});
		expect(receiveOnsetPlan(3)).toEqual({prebufferFrames: 6, maxWaitMs: 120, targetDepthFrames: 5});
		// Depth 6 was time-compressed (+36 samples/frame) under
		// the fixed target 2; for a 60 ms speaker it is bit-exact.
		expect(receiveConsumeFrames(6)).toBe(996);
		expect(receiveConsumeFrames(6, 5)).toBe(960);
	});
	it('tick PLC has no zero-then-restart click between steps', () => {
		const last = new Float32Array(960 * 2);
		for (let i = 0; i < 960; i++) last[i * 2] = Math.sin(i / 20);
		const a = plcFrame(last, 0);
		const b = plcFrame(last, 1);
		expect(Math.abs((b[0] ?? 0) - (a[a.length - 2] ?? 0))).toBeLessThan(0.05);
		expect(plcFrame(last, 2)[a.length - 2]).toBeCloseTo(0, 3);
	});
	it('60 ms packets with a 40 ms-late packet play with zero tick PLC', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		const pkt60 = (v: number) => new Float32Array(2880 * 2).fill(v);
		queueReceivedPcm('u60', pkt60(0.1));
		vi.advanceTimersByTime(60); // onset: one packet is not enough
		queueReceivedPcm('u60', pkt60(0.2)); // 6 standing frames
		vi.advanceTimersByTime(60);
		vi.advanceTimersByTime(40); // next packet 40 ms late
		queueReceivedPcm('u60', pkt60(0.3));
		vi.advanceTimersByTime(60);
		const state = getDiscordBotState();
		expect(state.receivePackets60ms).toBe(3);
		expect(state.receivePackets20ms).toBe(0);
		expect(state.receiveSpeakersRoundedMax3Frames).toBe(1);
		expect(state.receiveSpeakersExact60msObserved).toBe(1);
		expect(state.receiveSpeakerDiagnostics['u60']).toMatchObject({
			decodedPackets: 3, decodedPackets60ms: 3, roundedMaxPacketFrames: 3,
		});
		expect(state.receiveDecodedFrames20ms).toBe(9);
		expect(state.receiveTickPlcFrames).toBe(0);
		expect(state.receiveUnderrunEpisodes).toBe(0);
		expect(out.length).toBeGreaterThan(0);
	});
	it('exact-length buckets: 10 ms is under-20, never rounded into 20 ms; RTP step learned vs default', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		queueReceivedPcm('u10', new Float32Array(480 * 2).fill(0.1)); // 10 ms
		queueReceivedPcm('u10', new Float32Array(960 * 2).fill(0.1)); // 20 ms
		queueReceivedPcm('u10', new Float32Array(3840 * 2).fill(0.1)); // 80 ms
		const state = getDiscordBotState();
		expect(state.receivePacketsUnder20ms).toBe(1);
		expect(state.receivePackets20ms).toBe(1);
		expect(state.receivePackets60ms).toBe(0);
		expect(state.receivePacketsOver60ms).toBe(1);
		expect(state.receiveSpeakerDiagnostics['u10']).toMatchObject({
			decodedPackets: 3, decodedPackets60ms: 0,
		});
		// RTP: default is unlearned, a contiguous 2880 step learns 60 ms.
		const b = new RtpReorderBuffer();
		expect(b.learnedFrameSamples()).toBeNull();
		b.push(1, pkt(1), 0, 0);
		expect(b.learnedFrameSamples()).toBeNull();
		b.push(2, pkt(2), 60, 2880);
		expect(b.learnedFrameSamples()).toBe(2880);
	});
	it('rounded-3 is not 60 ms evidence; gap excess normalizes preceding duration', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const before = getDiscordBotState();
		// 50 ms packet: rounds to 3 frames for sizing, but the
		// exact-60 evidence must not move.
		queueReceivedPcm('u50', new Float32Array(2400 * 2).fill(0.1));
		let state = getDiscordBotState();
		expect(state.receiveSpeakersRoundedMax3Frames).toBe(before.receiveSpeakersRoundedMax3Frames + 1);
		expect(state.receiveSpeakersExact60msObserved).toBe(before.receiveSpeakersExact60msObserved);
		expect(state.receiveSpeakerDiagnostics['u50']).toMatchObject({
			decodedPackets: 1, decodedPackets60ms: 0, roundedMaxPacketFrames: 3,
		});
		// Same raw 160 ms queue gap: after a 60 ms packet the
		// excess is 100 ms (not over), after a 20 ms packet it
		// is 140 ms (over) — raw counters cannot tell these
		// apart, excess counters can. Cause stays unnamed.
		queueReceivedPcm('u-gap60', new Float32Array(2880 * 2).fill(0.1));
		queueReceivedPcm('u-gap20', new Float32Array(960 * 2).fill(0.1));
		vi.advanceTimersByTime(160);
		queueReceivedPcm('u-gap60', new Float32Array(2880 * 2).fill(0.1));
		queueReceivedPcm('u-gap20', new Float32Array(960 * 2).fill(0.1));
		state = getDiscordBotState();
		expect(state.receiveArrivalGapsOver100Ms).toBe(2);
		expect(state.receiveArrivalGapExcessOver100Ms).toBe(1);
		expect(state.receiveArrivalGapExcessMaxMs).toBe(140);
	});
	it('pause inside retention keeps concealed credit: declared loss is not concealed twice', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const frame = () => new Float32Array(960 * 2).fill(0.25);
		queueReceivedPcm('u-credit', frame());
		queueReceivedPcm('u-credit', frame());
		vi.advanceTimersByTime(40); // play both
		vi.advanceTimersByTime(200); // PLC + retained silence (old code dropped at 100 ms)
		// Tick already bridged >=3 slots, so insertion is 0.
		expect(queueReceiveLossConcealment('u-credit', 3)).toBe(0);
		const state = getDiscordBotState();
		expect(state.receiveUnderrunEpisodes).toBe(1);
		expect(state.receiveTickPlcFrames).toBe(3);
		expect(state.receiveSpeakerTailDrops).toBe(0);
	});
});
