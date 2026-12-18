// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	armReceiveFecToken,
	clearReceiveFecTokens,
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
	hasReceiveFecToken,
	hasReceiveSpeakingHandler,
	installDaveDecryptFix,
	installReceiveReorder,
	noteReceiveRtpRelease,
	parseOpusToc,
	plcFrame,
	planReceiveLossConcealment,
	queueReceivedPcm,
	queueReceiveLossConcealment,
	ReceiveUnknownSsrcHold,
	resolveReceiveFecToken,
	receiveConsumeFrames,
	receiveOnsetPlan,
	receivePacketFrames,
	registerReceiveSpeakingHandler,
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
	it('60 ms decoder output is truncated to the wanted 20 ms slots, excess discarded', () => {
		// The shipped decoder returns 2880 samples/channel (60 ms)
		// per empty-input call (measured above and in the harness).
		// This fake returns the same shape with a distinct constant
		// per 20 ms segment, so truncation vs whole-append vs
		// excess-carryover are distinguishable by content, not
		// only by length: segment s of call c reads (c*3+s+1)*1000.
		const makeFake = () => {
			let calls = 0;
			return {
				calls: () => calls,
				decode: () => {
					const call = calls;
					calls += 1;
					const pcm = Buffer.alloc(2880 * 4);
					for (let i = 0; i < 2880; i++) {
						const segment = Math.floor(i / 960);
						const value = (call * 3 + segment + 1) * 1000;
						pcm.writeInt16LE(value, i * 4);
						pcm.writeInt16LE(value, i * 4 + 2);
					}
					return pcm;
				},
				delete: () => {},
			};
		};
		const segmentHeads = (out: Float32Array) =>
			Array.from({length: out.length / (960 * 2)}, (_, s) =>
				Math.round((out[s * 960 * 2] ?? 0) * 32768));
		// One wanted slot: first 20 ms only, 40 ms excess discarded,
		// exactly one decoder call (no append, no second call).
		const one = makeFake();
		const outOne = decodeOpusPlcFrames(one, 1);
		expect(outOne!.length).toBe(960 * 2);
		expect(segmentHeads(outOne!)).toEqual([1000]);
		expect(one.calls()).toBe(1);
		// Two wanted slots still come from the single 60 ms call.
		const two = makeFake();
		const outTwo = decodeOpusPlcFrames(two, 2);
		expect(outTwo!.length).toBe(2 * 960 * 2);
		expect(segmentHeads(outTwo!)).toEqual([1000, 2000]);
		expect(two.calls()).toBe(1);
		// Four wanted slots: 3 from the first call plus the head
		// segment of the second; its remaining segments (5000,
		// 6000) are discarded, never appended or carried over.
		const four = makeFake();
		const outFour = decodeOpusPlcFrames(four, 4);
		expect(outFour!.length).toBe(4 * 960 * 2);
		expect(segmentHeads(outFour!)).toEqual([1000, 2000, 3000, 4000]);
		expect(four.calls()).toBe(2);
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

	it('session probe throw feeds failure tolerance and recovery, not a permanent silent drop', async () => {
		const {installDaveDecryptFix} = await import('./DiscordBotAdapter');
		const {FakeDaveSession, recovered} = fakeSessionClass({});
		installDaveDecryptFix({DAVESession: FakeDaveSession});
		const session = new FakeDaveSession();
		session.protocolVersion = 0;
		session.session.canPassthrough = () => { throw new Error('probe shape'); };
		for (let i = 0; i < 40; i++) {
			expect(session.decrypt(Buffer.from([7, 7]), 'user')).toBeNull();
		}
		expect(recovered).toEqual([0]);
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

	it('.91 cadence: counters name DTX vs late, concealment unchanged (no tuning)', () => {
		const run = (user: string, dtx: boolean) => {
			vi.useFakeTimers();
			resetReceiveHopCounters();
			setDiscordReceivePcmSink(() => {});
			for (let i = 0; i < 50; i++) {
				noteReceiveRtpRelease(user, {
					dtxGapFrames: dtx && i > 0 ? 3 : 0, lostFrames: 0, packets: [i],
				});
				queueReceivedPcm(user, new Float32Array(2880 * 2).fill(0.25));
				vi.advanceTimersByTime(120);
			}
			const state = getDiscordBotState();
			setDiscordReceiving(false);
			vi.useRealTimers();
			return state;
		};
		// 60 ms packet every 120 ms. 06 ruling: receive buffer/PLC
		// tuning is forbidden until the sender is identified, so
		// both runs conceal identically; only the retrospective
		// cause counters differ, which is the point.
		const dtxRun = run('u-dtx91', true);
		const late = run('u-late91', false);
		expect(dtxRun.receiveTickPlcFrames).toBe(late.receiveTickPlcFrames);
		expect(dtxRun.receiveTickPlcFrames).toBeGreaterThan(50);
		expect(dtxRun.receiveDtxGapEvents).toBe(49);
		expect(dtxRun.receiveTickPlcRetroDtxFrames).toBeGreaterThan(50);
		expect(dtxRun.receiveTickPlcRetroContiguousFrames).toBe(0);
		expect(dtxRun.receiveQueuedPackets).toBe(50);
		expect(late.receiveTickPlcRetroDtxFrames).toBe(0);
		expect(late.receiveTickPlcRetroContiguousFrames).toBeGreaterThan(50);
		// Classification is exclusive and exhaustive at every
		// instant: retro buckets + still-pending = tick PLC.
		for (const runState of [dtxRun, late]) {
			expect(
				(runState.receiveTickPlcRetroDtxFrames ?? 0) +
				(runState.receiveTickPlcRetroLossFrames ?? 0) +
				(runState.receiveTickPlcRetroContiguousFrames ?? 0) +
				(runState.receiveTickPlcRetroUnresolvedFrames ?? 0) +
				(runState.receiveTickPlcRetroPendingFrames ?? 0),
			).toBe(runState.receiveTickPlcFrames);
			// Arrival threshold counts have a measured denominator:
			// 50 queued packets, the first has no predecessor gap.
			expect(runState.receiveArrivalGapsMeasured).toBe(49);
			expect(runState.receiveArrivalGapExcessOver20Ms).toBeLessThanOrEqual(49);
		}
	});
	it('stage totals close exactly: UDP = Opus + non-Opus, Opus = released + drops + buffered', () => {
		resetReceiveHopCounters();
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); },
			ssrcMap: {get: () => ({userId: 'u-eq'})},
		};
		installReceiveReorder(receiver as never);
		const rtp = (seq: number, ts: number) => {
			const b = Buffer.alloc(20);
			b[0] = 0x80; b[1] = 120;
			b.writeUInt16BE(seq, 2); b.writeUInt32BE(ts, 4); b.writeUInt32BE(991001, 8);
			return b;
		};
		receiver.onUdpMessage(rtp(10, 0));
		receiver.onUdpMessage(rtp(12, 1920)); // held behind missing 11
		const mid = getDiscordBotState();
		expect(mid.receiveUdpBufferedPackets).toBe(1);
		receiver.onUdpMessage(rtp(11, 960)); // releases 11 + 12
		receiver.onUdpMessage(rtp(11, 960)); // duplicate: late drop
		const rtcp = Buffer.alloc(8); rtcp[0] = 0x80; rtcp[1] = 200;
		receiver.onUdpMessage(rtcp);
		receiver.onUdpMessage(Buffer.from([1, 2, 3])); // non-Opus, non-RTCP
		const st = getDiscordBotState();
		expect(seen).toEqual([10, 11, 12, 0]); // RTCP handed to library untouched
		expect(st.receiveUdpPackets).toBe(6);
		expect(st.receiveUdpPackets).toBe((st.receiveUdpOpusPackets ?? 0) + (st.receiveUdpNonOpusPackets ?? 0));
		expect(st.receiveRtcpPackets).toBe(1);
		expect(st.receiveUdpOpusPackets).toBe(
			st.receiveUdpReleasedPackets + st.receivedLatePackets +
			st.receiveReorderDroppedPackets + st.receiveUnknownSsrcExpiredPackets +
			(st.receiveDeliverFailedPackets ?? 0) + (st.receiveUdpBufferedPackets ?? 0));
		// Seq buckets + first-packet count = Opus; gaps measured
		// is the same denominator; ts-step buckets = increment-1.
		const seqBuckets = (st.receiveSeqIncrement1 ?? 0) + (st.receiveSeqIncrement2 ?? 0) +
			(st.receiveSeqIncrement3 ?? 0) + (st.receiveSeqIncrementOver3 ?? 0) +
			(st.receiveSeqNonPositive ?? 0);
		expect(seqBuckets + (st.receiveSeqFirstPackets ?? 0)).toBe(st.receiveUdpOpusPackets);
		expect(st.receiveUdpGapsMeasured).toBe(seqBuckets);
		expect((st.receiveRtpContiguousTsStep960 ?? 0) + (st.receiveRtpContiguousTsStep1920 ?? 0) +
			(st.receiveRtpContiguousTsStep2880 ?? 0) + (st.receiveRtpContiguousTsStepOver2880 ?? 0) +
			(st.receiveRtpContiguousTsStepOther ?? 0)).toBe(st.receiveSeqIncrement1);
		// Byte buckets are exhaustive over Opus datagrams.
		expect((st.receiveUdpPacketBytesUnder200 ?? 0) + (st.receiveUdpPacketBytes200To500 ?? 0) +
			(st.receiveUdpPacketBytesOver500 ?? 0)).toBe(st.receiveUdpOpusPackets);
		// Released hop classification is exclusive/exhaustive
		// (not receiving + no stream here: unsubscribed hop).
		expect(st.receiveUdpReleasedPackets).toBe(
			st.receivedPackets + (st.receiveReleasedUnknownSsrcPackets ?? 0) +
			st.receiveUnsubscribedPackets + st.receiveDecryptDroppedPackets +
			(st.receiveNotReceivingPackets ?? 0));
		// Reset restarts the UDP anchors: the next packet of the
		// same SSRC is a first packet, not a phantom increment.
		resetReceiveHopCounters();
		receiver.onUdpMessage(rtp(40, 28800));
		const afterReset = getDiscordBotState();
		expect(afterReset.receiveSeqFirstPackets).toBe(1);
		expect(afterReset.receiveUdpGapsMeasured).toBe(0);
		expect(afterReset.receiveSeqMissingPackets).toBe(0);
	});
	it('Opus TOC cuts native 60 ms frame from 3x20 ms bundling', () => {
		// Config 11 (SILK WB 60 ms), code 0: one native 60 ms frame.
		expect(parseOpusToc(Buffer.from([(11 << 3) | 0]))).toEqual({
			config: 11, code: 0, frames: 1, frameDurationMs: 60,
		});
		// Config 31 (CELT FB 20 ms), code 3, frame count 3: bundled.
		expect(parseOpusToc(Buffer.from([(31 << 3) | 3, 3]))).toEqual({
			config: 31, code: 3, frames: 3, frameDurationMs: 20,
		});
		// Config 15 (hybrid FB 20 ms), code 0: ordinary 20 ms.
		expect(parseOpusToc(Buffer.from([15 << 3]))?.frameDurationMs).toBe(20);
		expect(parseOpusToc(Buffer.alloc(0))).toBeNull();
		// Malformed code 3 (missing / zero frame-count byte) is
		// unparsed, never a 0-frame code-3 packet.
		expect(parseOpusToc(Buffer.from([(31 << 3) | 3]))).toBeNull();
		expect(parseOpusToc(Buffer.from([(31 << 3) | 3, 0]))).toBeNull();
	});
});

describe('reset-boundary carryover: stage equations close across resetReceiveHopCounters', () => {
	afterEach(() => {
		vi.useRealTimers();
		setDiscordReceivePcmSink(null);
		setDiscordReceiving(false);
		clearReceiveFecTokens(false);
		resetReceiveHopCounters();
	});
	const rtp = (seq: number, ts: number, ssrc: number) => {
		const b = Buffer.alloc(20);
		b[0] = 0x80; b[1] = 120;
		b.writeUInt16BE(seq, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
		return b;
	};
	type State = ReturnType<typeof getDiscordBotState>;
	/** The stage equations from the closure doc, carryover terms included. */
	// directQueuedPackets: queueReceivedPcm called directly by a
	// test (production queues only from decode / FEC recovery,
	// which is what the decoded equation counts).
	const expectEquations = (st: State, directQueuedPackets = 0) => {
		expect(st.receiveUdpPackets).toBe(
			(st.receiveUdpOpusPackets ?? 0) + (st.receiveUdpNonOpusPackets ?? 0));
		expect((st.receiveUdpOpusPackets ?? 0) + (st.receiveEpisodeCarryoverPackets ?? 0)).toBe(
			st.receiveUdpReleasedPackets + st.receivedLatePackets +
			st.receiveReorderDroppedPackets + st.receiveUnknownSsrcExpiredPackets +
			(st.receiveDeliverFailedPackets ?? 0) + (st.receiveUdpBufferedPackets ?? 0));
		const seqBuckets = (st.receiveSeqIncrement1 ?? 0) + (st.receiveSeqIncrement2 ?? 0) +
			(st.receiveSeqIncrement3 ?? 0) + (st.receiveSeqIncrementOver3 ?? 0) +
			(st.receiveSeqNonPositive ?? 0);
		expect(seqBuckets + (st.receiveSeqFirstPackets ?? 0)).toBe(st.receiveUdpOpusPackets);
		expect(st.receiveUdpGapsMeasured).toBe(seqBuckets);
		expect(st.receiveUdpReleasedPackets).toBe(
			st.receivedPackets + (st.receiveReleasedUnknownSsrcPackets ?? 0) +
			st.receiveUnsubscribedPackets + st.receiveDecryptDroppedPackets +
			(st.receiveNotReceivingPackets ?? 0));
		expect(st.receivedPackets).toBe(
			(st.receiveOpusTocPackets ?? 0) + (st.receiveDataNoDecoderPackets ?? 0));
		expect(st.receiveOpusTocPackets ?? 0).toBe(
			st.decodedPackets + (st.receiveDecodeFailedPackets ?? 0));
		expect(st.decodedPackets).toBe(
			(st.receiveQueuedPackets ?? 0) - directQueuedPackets -
			st.receiveFecRecoveredFrames +
			(st.receiveQueueDeafenedDroppedPackets ?? 0) +
			(st.receiveQueueFailedPackets ?? 0));
		// Decoded-length buckets count successfully queued
		// decoded packets only (FEC PCM excluded): bucket sum =
		// decoded - deafened - queueFailed + direct test queues.
		const lengthBuckets = st.receivePacketsUnder20ms + st.receivePackets20ms +
			st.receivePackets40ms + st.receivePackets60ms +
			st.receivePacketsOver60ms + st.receivePacketsOtherDuration;
		expect(lengthBuckets).toBe(
			st.decodedPackets - (st.receiveQueueDeafenedDroppedPackets ?? 0) -
			(st.receiveQueueFailedPackets ?? 0) + directQueuedPackets);
		// TOC bucket sums + unparsed = TOC packets, each axis.
		const toc = st.receiveOpusTocPackets ?? 0;
		expect((st.receiveOpusCode0 ?? 0) + (st.receiveOpusCode1 ?? 0) +
			(st.receiveOpusCode2 ?? 0) + (st.receiveOpusCode3 ?? 0) +
			(st.receiveOpusTocUnparsed ?? 0)).toBe(toc);
		expect((st.receiveOpusFramesPerPacket1 ?? 0) + (st.receiveOpusFramesPerPacket2 ?? 0) +
			(st.receiveOpusFramesPerPacket3 ?? 0) + (st.receiveOpusFramesPerPacketOther ?? 0) +
			(st.receiveOpusTocUnparsed ?? 0)).toBe(toc);
		// Evidence numerators never exceed their denominators.
		expect(st.receiveArrivalGapsOver100Ms).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveArrivalGapExcessOver50Ms ?? 0).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveQueueEmptyAtArrivalPackets ?? 0).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveUdpGapsOver100Ms ?? 0).toBeLessThanOrEqual(st.receiveUdpGapsMeasured ?? 0);
		expect(st.receiveUdpToQueueOver20Count ?? 0).toBeLessThanOrEqual(st.receiveUdpToQueueMeasured ?? 0);
		expect(
			(st.receiveTickPlcRetroDtxFrames ?? 0) +
			(st.receiveTickPlcRetroLossFrames ?? 0) +
			(st.receiveTickPlcRetroContiguousFrames ?? 0) +
			(st.receiveTickPlcRetroUnresolvedFrames ?? 0) +
			(st.receiveTickPlcRetroPendingFrames ?? 0),
		).toBe(st.receiveTickPlcFrames);
		expect(st.receiveDeclaredLostFrames + (st.receiveEpisodeCarryoverLossFrames ?? 0)).toBe(
			st.receiveLossConcealmentFrames + st.receiveLossConcealmentSkippedFrames +
			(st.receiveLossConcealmentCreditedFrames ?? 0) +
			st.receiveFecRecoveredFrames + st.receiveFecSkippedFrames +
			(st.receivePendingFecFrames ?? 0) + (st.receiveHeldLossFrames ?? 0));
		expect(st.receiveUnknownSsrcHeldPackets +
			(st.receiveEpisodeCarryoverHeldPackets ?? 0)).toBe(
			st.receiveUnknownSsrcRecoveredPackets + st.receiveUnknownSsrcExpiredPackets +
			(st.receiveHeldPackets ?? 0));
		expect(st.receiveUnknownSsrcPackets).toBe(
			(st.receiveReleasedUnknownSsrcPackets ?? 0) +
			st.receiveUnknownSsrcExpiredPackets);
	};

	it('reorder-buffered packets release after reset against the carryover term', () => {
		resetReceiveHopCounters();
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); },
			ssrcMap: {get: () => ({userId: 'u-carry'})},
		};
		installReceiveReorder(receiver as never);
		// 60 ms cadence: seq 31 learns the length, 33 buffers behind missing 32.
		receiver.onUdpMessage(rtp(30, 0, 992001));
		receiver.onUdpMessage(rtp(31, 2880, 992001));
		receiver.onUdpMessage(rtp(33, 8640, 992001));
		expect(getDiscordBotState().receiveRtpLearned60msSpeakers).toBe(1);
		resetReceiveHopCounters();
		const atReset = getDiscordBotState();
		// Episode proof counters restart at zero (no seeding);
		// the inherited buffered packet is named as carryover.
		expect(atReset.receiveUdpPackets).toBe(0);
		expect(atReset.receiveUdpOpusPackets).toBe(0);
		expect(atReset.receiveEpisodeCarryoverPackets).toBe(1);
		expect(atReset.receiveEpisodeCarryoverHeldPackets).toBe(0);
		expect(atReset.receiveUdpBufferedPackets).toBe(1);
		// Learned-length evidence restarts; sizing is retained.
		expect(atReset.receiveRtpLearned60msSpeakers).toBe(0);
		expect(atReset.receiveRtpUnlearnedSpeakers).toBe(1);
		expectEquations(atReset);
		// The missing packet lands in the new episode and
		// releases itself plus the carryover packet.
		receiver.onUdpMessage(rtp(32, 5760, 992001));
		const after = getDiscordBotState();
		expect(seen).toEqual([30, 31, 32, 33]);
		expect(after.receiveUdpOpusPackets).toBe(1);
		expect(after.receiveUdpReleasedPackets).toBe(2);
		expect(after.receiveUdpBufferedPackets).toBe(0);
		expect(after.receiveSeqFirstPackets).toBe(1);
		expect(after.receiveRtpLearned60msSpeakers).toBe(1);
		expectEquations(after);
	});

	it('reorder gap expiring after reset declares loss and releases against carryover', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const seen: Array<number> = [];
		const receiver = {
			onUdpMessage: (msg: Buffer) => { seen.push(msg.readUInt16BE(2)); },
			ssrcMap: {get: () => ({userId: 'u-carry-expire'})},
		};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtp(20, 0, 992002));
		receiver.onUdpMessage(rtp(22, 1920, 992002)); // 21 missing, flush armed
		resetReceiveHopCounters();
		expect(getDiscordBotState().receiveEpisodeCarryoverPackets).toBe(1);
		expectEquations(getDiscordBotState());
		vi.advanceTimersByTime(200); // flush declares 21 lost, releases 22
		const after = getDiscordBotState();
		expect(seen).toEqual([20, 22]);
		expect(after.receivedLostPackets).toBe(1);
		expect(after.receiveDeclaredLostFrames).toBe(1);
		// Not receiving: concealment is skipped by name.
		expect(after.receiveLossConcealmentSkippedFrames).toBe(1);
		expect(after.receiveUdpBufferedPackets).toBe(0);
		expectEquations(after);
	});

	it('speaker anchors restart: no phantom arrival gap, evidence or starved-run maximum', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const pkt60 = () => new Float32Array(2880 * 2).fill(0.2);
		queueReceivedPcm('u-anchor', pkt60());
		queueReceivedPcm('u-anchor', pkt60());
		vi.advanceTimersByTime(400); // plays out, then starves (tick PLC + silence)
		const before = getDiscordBotState();
		expect(before.receivePackets60ms).toBe(2);
		expect(before.receiveSpeakersExact60msObserved).toBe(1);
		expect(before.receiveTickPlcFrames).toBeGreaterThan(0);
		resetReceiveHopCounters();
		const atReset = getDiscordBotState();
		expect(atReset.receivePackets60ms).toBe(0);
		expect(atReset.receiveSpeakersExact60msObserved).toBe(0);
		expect(atReset.receiveSpeakersRoundedMax3Frames).toBe(0);
		expect(atReset.receiveTickPlcFrames).toBe(0);
		expect(atReset.receiveTickPlcRetroPendingFrames).toBe(0);
		expect(atReset.receiveMaxMissingTicks).toBe(0);
		expectEquations(atReset);
		// First packet after the reset has no predecessor: no
		// arrival gap is measured across the boundary, however
		// long the pre-reset pause was.
		queueReceivedPcm('u-anchor', pkt60());
		const afterQueue = getDiscordBotState();
		expect(afterQueue.receiveArrivalGapsMeasured).toBe(0);
		expect(afterQueue.receiveArrivalGapExcessOver50Ms).toBe(0);
		expect(afterQueue.receiveArrivalExcessStreak).toBe(0);
		expect(afterQueue.receivePackets60ms).toBe(1);
		expect(afterQueue.receiveSpeakersExact60msObserved).toBe(1);
		// Starving again counts only post-reset ticks in the
		// maximum, not the pre-reset run length.
		vi.advanceTimersByTime(300);
		const starved = getDiscordBotState();
		expect(starved.receiveMaxMissingTicks).toBeLessThanOrEqual(16);
		expect(starved.receiveTickPlcFrames).toBeGreaterThan(0);
		expectEquations(starved, 1);
	});

	it('queued PCM carryover is named; its consumption counts sink frames in the new episode', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const out: Array<Float32Array> = [];
		setDiscordReceivePcmSink((samples) => { out.push(samples); });
		queueReceivedPcm('u-queued', new Float32Array(960 * 2).fill(0.3));
		queueReceivedPcm('u-queued', new Float32Array(960 * 2).fill(0.3));
		resetReceiveHopCounters();
		const atReset = getDiscordBotState();
		expect(atReset.receiveEpisodeCarryoverQueuedSamples).toBe(2 * 960 * 2);
		expect(atReset.receiveQueuedPackets).toBe(0);
		vi.advanceTimersByTime(40);
		expect(out.length).toBeGreaterThan(0);
		expect(getDiscordBotState().receiveSinkFrames).toBeGreaterThan(0);
		expectEquations(getDiscordBotState());
	});

	it('FEC tokens armed before reset resolve against the carryover loss term', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		// Two deferred last-lost frames pending at the reset
		// (declared in the old episode, resolved in the new).
		planReceiveLossConcealment('u-fec-carry-a', 1, true);
		armReceiveFecToken('u-fec-carry-a');
		planReceiveLossConcealment('u-fec-carry-b', 1, true);
		armReceiveFecToken('u-fec-carry-b');
		resetReceiveHopCounters();
		const atReset = getDiscordBotState();
		expect(atReset.receiveEpisodeCarryoverLossFrames).toBe(2);
		expect(atReset.receivePendingFecFrames).toBe(2);
		expect(atReset.receiveDeclaredLostFrames).toBe(0);
		expectEquations(atReset);
		const fecDecoder = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer) => Buffer.alloc(960 * 2 * 2, 2),
			delete: () => undefined,
		};
		expect(resolveReceiveFecToken('u-fec-carry-a', Buffer.from([1]), fecDecoder as never))
			.toBe('recovered');
		expect(resolveReceiveFecToken('u-fec-carry-b', null, null)).toBe('plc');
		const after = getDiscordBotState();
		expect(after.receiveFecRecoveredFrames).toBe(1);
		expect(after.receiveFecPlcFrames).toBe(1);
		expect(after.receivePendingFecFrames).toBe(0);
		expect(after.receiveUnrecoverableLostFrames).toBe(1);
		expectEquations(after);
	});

	it('concealed credit earned before reset counts as credited when applied after it', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const frame = () => new Float32Array(960 * 2).fill(0.25);
		queueReceivedPcm('u-credit-carry', frame());
		queueReceivedPcm('u-credit-carry', frame());
		vi.advanceTimersByTime(40); // both play
		vi.advanceTimersByTime(40); // two tick PLC frames: credit 2
		resetReceiveHopCounters();
		// The plan is the concealment half of a declared loss
		// (deliver counts the declared frames); credit from
		// before the reset still offsets insertion, and the
		// credited term names it in the new episode.
		const plan = planReceiveLossConcealment('u-credit-carry', 2, false);
		expect(plan.credited).toBe(2);
		expect(plan.inserted).toBe(0);
		const after = getDiscordBotState();
		expect(after.receiveLossConcealmentCreditedFrames).toBe(2);
		expect(after.receiveLossConcealmentFrames).toBe(0);
	});

	it('unknown-SSRC hold exposes packet and held-loss levels for the carryover terms', () => {
		const hold = new ReceiveUnknownSsrcHold();
		const pkt = (seq: number) => Buffer.from([seq]);
		hold.push(111, [pkt(1), pkt(2)], 3, 1000);
		hold.push(222, [pkt(3)], 1, 1000);
		expect(hold.packetCount).toBe(3);
		expect(hold.lostFrameCount).toBe(4);
		const expired = hold.poll(111, null, 1000 + 300);
		expect(expired.action).toBe('expired');
		expect(hold.packetCount).toBe(1);
		expect(hold.lostFrameCount).toBe(1);
	});

	it('learned-length evidence resets without changing loss sizing', () => {
		const b = new RtpReorderBuffer();
		b.push(1, pkt(1), 0, 0);
		b.push(2, pkt(2), 60, 2880);
		expect(b.learnedFrameSamples()).toBe(2880);
		b.resetLearnedFrameEvidence();
		expect(b.learnedFrameSamples()).toBeNull();
		// Sizing retained: a lost 60 ms packet still declares
		// 3 frames after the evidence reset.
		b.push(4, pkt(4), 180, 8640);
		const flushed = b.flushExpired(180 + 500);
		expect(flushed.lost).toBe(1);
		expect(flushed.lostFrames).toBe(3);
	});

	it('stall forgiven/deferred already due at reset are not recounted after it', () => {
		vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
		setDiscordReceiving(false);
		let nowMs = 4_000_000;
		const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
		try {
			setDiscordReceivePcmSink(() => {});
			for (let i = 0; i < 30; i++) {
				queueReceivedPcm('u-stall-carry', new Float32Array(960 * 2).fill(0.1));
			}
			nowMs += 60_000; // main stall: tick long overdue
			resetReceiveHopCounters();
			vi.advanceTimersByTime(20); // first tick after the reset
			const after = getDiscordBotState();
			expect(after.receiveStallForgivenFrames).toBe(0);
			expect(after.receiveTickDeferredFrames).toBe(0);
			// Catchup frames actually emitted after the reset
			// still count as catchup work in the new episode.
			expect(after.receiveCatchupExtraFrames).toBeGreaterThan(0);
		} finally {
			dateSpy.mockRestore();
		}
	});
});

describe('exception paths and evidence denominators close the same equations', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		setDiscordReceivePcmSink(null);
		setDiscordReceiving(false);
		clearReceiveFecTokens(false);
		resetReceiveHopCounters();
	});
	const rtp = (seq: number, ts: number, ssrc: number) => {
		const b = Buffer.alloc(20);
		b[0] = 0x80; b[1] = 120;
		b.writeUInt16BE(seq, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(ssrc, 8);
		return b;
	};
	type State = ReturnType<typeof getDiscordBotState>;
	const expectCoreEquations = (st: State) => {
		expect(st.receiveUdpPackets).toBe(
			(st.receiveUdpOpusPackets ?? 0) + (st.receiveUdpNonOpusPackets ?? 0));
		expect((st.receiveUdpOpusPackets ?? 0) + (st.receiveEpisodeCarryoverPackets ?? 0)).toBe(
			st.receiveUdpReleasedPackets + st.receivedLatePackets +
			st.receiveReorderDroppedPackets + st.receiveUnknownSsrcExpiredPackets +
			(st.receiveDeliverFailedPackets ?? 0) + (st.receiveUdpBufferedPackets ?? 0));
		const seqBuckets = (st.receiveSeqIncrement1 ?? 0) + (st.receiveSeqIncrement2 ?? 0) +
			(st.receiveSeqIncrement3 ?? 0) + (st.receiveSeqIncrementOver3 ?? 0) +
			(st.receiveSeqNonPositive ?? 0);
		expect(seqBuckets + (st.receiveSeqFirstPackets ?? 0)).toBe(st.receiveUdpOpusPackets);
		expect(st.receiveUdpGapsMeasured).toBe(seqBuckets);
		expect(st.receiveDeclaredLostFrames + (st.receiveEpisodeCarryoverLossFrames ?? 0)).toBe(
			st.receiveLossConcealmentFrames + st.receiveLossConcealmentSkippedFrames +
			(st.receiveLossConcealmentCreditedFrames ?? 0) +
			st.receiveFecRecoveredFrames + st.receiveFecSkippedFrames +
			(st.receivePendingFecFrames ?? 0) + (st.receiveHeldLossFrames ?? 0));
		// Evidence numerators never exceed their denominators.
		expect(st.receiveArrivalGapsOver100Ms).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveArrivalGapExcessOver50Ms ?? 0).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveQueueEmptyAtArrivalPackets ?? 0).toBeLessThanOrEqual(st.receiveArrivalGapsMeasured ?? 0);
		expect(st.receiveUdpGapsOver100Ms ?? 0).toBeLessThanOrEqual(st.receiveUdpGapsMeasured ?? 0);
		expect(st.receiveUdpToQueueOver20Count ?? 0).toBeLessThanOrEqual(st.receiveUdpToQueueMeasured ?? 0);
	};

	it('ssrcMap lookup throwing on a loss release counts deliver-failed + skipped, equations close', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const receiver = {
			onUdpMessage: (_msg: Buffer) => undefined,
			ssrcMap: {get: () => { throw new Error('map boom'); }},
		};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtp(20, 0, 993001)); // release: lookup throws
		receiver.onUdpMessage(rtp(22, 1920, 993001)); // buffered behind missing 21
		expectCoreEquations(getDiscordBotState());
		vi.advanceTimersByTime(250); // flush declares 21 lost, lookup throws again
		const after = getDiscordBotState();
		expect(after.receiveDeliverFailedPackets).toBe(2);
		expect(after.receiveDeclaredLostFrames).toBe(1);
		expect(after.receiveLossConcealmentSkippedFrames).toBe(1);
		expect(after.receiveUdpReleasedPackets).toBe(0);
		expectCoreEquations(after);
	});

	it('library handler throwing counts deliver-failed per packet and keeps later packets', () => {
		resetReceiveHopCounters();
		let calls = 0;
		const receiver = {
			onUdpMessage: (_msg: Buffer) => { calls += 1; throw new Error('library boom'); },
			ssrcMap: {get: () => ({userId: 'u-throw'})},
		};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtp(1, 0, 993002));
		receiver.onUdpMessage(rtp(2, 960, 993002));
		const after = getDiscordBotState();
		expect(calls).toBe(2);
		expect(after.receiveDeliverFailedPackets).toBe(2);
		expect(after.receiveUdpReleasedPackets).toBe(0);
		expectCoreEquations(after);
	});

	it('non-Opus/RTCP handler throw stays in the non-Opus term', () => {
		resetReceiveHopCounters();
		const receiver = {
			onUdpMessage: (_msg: Buffer) => { throw new Error('rtcp boom'); },
			ssrcMap: {get: () => undefined},
		};
		installReceiveReorder(receiver as never);
		const rtcp = Buffer.from([0x80, 200, 0, 0]);
		receiver.onUdpMessage(rtcp);
		const after = getDiscordBotState();
		expect(after.receiveUdpNonOpusPackets).toBe(1);
		expect(after.receiveRtcpPackets).toBe(1);
		expect(after.receiveDeliverErrors).toBe(1);
		expectCoreEquations(after);
	});

	it('FEC recovery queues PCM without inflating decoded/arrival evidence', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		queueReceivedPcm('u-fec-evidence', new Float32Array(960 * 2).fill(0.2));
		planReceiveLossConcealment('u-fec-evidence', 1, true);
		armReceiveFecToken('u-fec-evidence');
		const before = getDiscordBotState();
		const fecDecoder = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer) => Buffer.alloc(960 * 2 * 2, 2),
			delete: () => undefined,
		};
		expect(resolveReceiveFecToken('u-fec-evidence', Buffer.from([1]), fecDecoder as never))
			.toBe('recovered');
		const after = getDiscordBotState();
		expect(after.receiveQueuedPackets).toBe((before.receiveQueuedPackets ?? 0) + 1);
		expect(after.receiveFecRecoveredFrames).toBe(before.receiveFecRecoveredFrames + 1);
		// Not a decoded packet: buckets, decoded diagnostics,
		// arrival denominator and decoded-speaker count stand.
		expect(after.receivePackets20ms).toBe(before.receivePackets20ms);
		expect(after.receiveDecodedFrames20ms).toBe(before.receiveDecodedFrames20ms);
		expect(after.receiveArrivalGapsMeasured).toBe(before.receiveArrivalGapsMeasured);
		expect(after.receiveUdpToQueueMeasured).toBe(before.receiveUdpToQueueMeasured);
		expect(after.receiveDecodedSpeakerCount).toBe(before.receiveDecodedSpeakerCount);
		expect(after.receiveSpeakerDiagnostics['u-fec-evidence']?.decodedPackets).toBe(1);
	});

	it('FEC resolution throwing inserts the PLC frame, token never vanishes', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		planReceiveLossConcealment('u-fec-throw', 1, true);
		armReceiveFecToken('u-fec-throw');
		const before = getDiscordBotState();
		const badPcm = {
			length: 960 * 2 * 2,
			readInt16LE: () => { throw new Error('pcm boom'); },
		};
		const fecDecoder = {
			decode: (_p: Buffer) => Buffer.alloc(0),
			decodeFec: (_p: Buffer) => badPcm,
			delete: () => undefined,
		};
		expect(resolveReceiveFecToken('u-fec-throw', Buffer.from([1]), fecDecoder as never))
			.toBe('plc');
		const after = getDiscordBotState();
		expect(after.receivePendingFecFrames).toBe(0);
		// 'plc' means a frame actually entered the timeline,
		// not a skipped term with a 20 ms hole.
		expect(after.receiveFecPlcFrames).toBe(before.receiveFecPlcFrames + 1);
		expect(after.receiveFecSkippedFrames).toBe(before.receiveFecSkippedFrames);
		expect(after.receiveFecRecoveredFrames).toBe(before.receiveFecRecoveredFrames);
		expect(after.receiveQueuedPackets).toBe(before.receiveQueuedPackets);
	});

	it('FEC arm timer failure leaves no pending token to double-count', () => {
		resetReceiveHopCounters();
		const spy = vi.spyOn(globalThis, 'setTimeout')
			.mockImplementationOnce(() => { throw new Error('timer boom'); });
		expect(() => armReceiveFecToken('u-fec-arm')).toThrow('timer boom');
		spy.mockRestore();
		expect(hasReceiveFecToken('u-fec-arm')).toBe(false);
		expect(getDiscordBotState().receivePendingFecFrames).toBe(0);
	});

	it('FEC skipped plan counts one equation term, never concealment-skipped + FEC-skipped', () => {
		resetReceiveHopCounters();
		// Deferred frame, no speaker yet: resolving it runs a
		// concealment plan whose speaker construction throws
		// (the plan's exception path; deafened takes the same
		// skipped return). The plan already counts the frame
		// receiveLossConcealmentSkippedFrames, and both skipped
		// terms sit on the same side of the declared-loss
		// equation -- the old resolveFecFrameToPlc also added
		// plan.skipped to receiveFecSkippedFrames, so one frame
		// closed the equation twice.
		armReceiveFecToken('u-fec-plan-throw');
		const before = getDiscordBotState();
		expect(before.receivePendingFecFrames).toBe(1);
		const spy = vi.spyOn(Date, 'now')
			.mockImplementationOnce(() => { throw new Error('clock boom'); });
		try {
			expect(resolveReceiveFecToken('u-fec-plan-throw', null, null)).toBe('plc');
		} finally {
			spy.mockRestore();
		}
		const after = getDiscordBotState();
		expect(after.receivePendingFecFrames).toBe(0);
		expect(after.receiveLossConcealmentSkippedFrames)
			.toBe(before.receiveLossConcealmentSkippedFrames + 1);
		expect(after.receiveFecSkippedFrames).toBe(before.receiveFecSkippedFrames);
		expect(after.receiveFecPlcFrames).toBe(before.receiveFecPlcFrames);
		expect(after.receiveFecRecoveredFrames).toBe(before.receiveFecRecoveredFrames);
		expect(after.receiveLossConcealmentFrames).toBe(before.receiveLossConcealmentFrames);
		// Teardown without a plan is still the FEC-skipped term
		// alone: the two skipped names never move together.
		armReceiveFecToken('u-fec-plan-throw');
		clearReceiveFecTokens(false);
		const cleared = getDiscordBotState();
		expect(cleared.receivePendingFecFrames).toBe(0);
		expect(cleared.receiveFecSkippedFrames).toBe(after.receiveFecSkippedFrames + 1);
		expect(cleared.receiveLossConcealmentSkippedFrames)
			.toBe(after.receiveLossConcealmentSkippedFrames);
	});

	it('concealment plan accounts inserted+credited+deferred+skipped = lost', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const plan = planReceiveLossConcealment('u-plan-sum', 3, true);
		expect(plan.inserted + plan.credited + plan.deferred + plan.skipped).toBe(3);
		expect(plan.skipped).toBe(0);
	});

	it('jitter p95 evidence restarts at reset while window sizing is retained', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		const receiver = {
			onUdpMessage: (_msg: Buffer) => undefined,
			ssrcMap: {get: () => ({userId: 'u-jitter'})},
		};
		installReceiveReorder(receiver as never);
		receiver.onUdpMessage(rtp(1, 0, 993003));
		vi.advanceTimersByTime(120); // 100 ms late against 20 ms cadence
		receiver.onUdpMessage(rtp(2, 960, 993003));
		vi.advanceTimersByTime(20);
		receiver.onUdpMessage(rtp(3, 1920, 993003));
		const before = getDiscordBotState();
		expect(before.receiveJitterP95Ms).toBeGreaterThan(0);
		resetReceiveHopCounters();
		const after = getDiscordBotState();
		expect(after.receiveJitterP95Ms).toBe(0);
		expect(after.receiveUdpOpusPackets).toBe(0);
		expectCoreEquations(after);
	});

	it('current excess streak derives from current speakers, max stays episode-scoped', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const frame = () => new Float32Array(960 * 2).fill(0.2);
		queueReceivedPcm('u-streak', frame());
		vi.advanceTimersByTime(200);
		queueReceivedPcm('u-streak', frame()); // excess ~180 ms: streak 1
		let state = getDiscordBotState();
		expect(state.receiveArrivalExcessStreak).toBe(1);
		expect(state.receiveArrivalExcessStreakMax).toBe(1);
		vi.advanceTimersByTime(1200); // plays out, PLC, retained silence, tail drop
		state = getDiscordBotState();
		expect(state.receiveSpeakerTailDrops).toBeGreaterThan(0);
		// The streaking speaker is gone: current streak must not
		// stay stale, the episode maximum remains.
		expect(state.receiveArrivalExcessStreak).toBe(0);
		expect(state.receiveArrivalExcessStreakMax).toBe(1);
	});

	it('decoded-speaker count excludes concealment-only timelines across reset', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		queueReceiveLossConcealment('u-conceal-only', 2);
		vi.advanceTimersByTime(60); // mix creates a diagnostics entry
		let state = getDiscordBotState();
		expect(state.decodedPackets).toBe(0);
		expect(state.receiveDecodedSpeakerCount).toBe(0);
		resetReceiveHopCounters();
		vi.advanceTimersByTime(60);
		state = getDiscordBotState();
		expect(state.receiveDecodedSpeakerCount).toBe(0);
	});

	it('sanitized totals survive diagnostics-map eviction', () => {
		vi.useFakeTimers();
		resetReceiveHopCounters();
		setDiscordReceivePcmSink(() => {});
		const bad = new Float32Array(960 * 2).fill(Number.NaN);
		queueReceivedPcm('u-sanitize-first', bad);
		queueReceivedPcm('u-sanitize-first', bad);
		vi.advanceTimersByTime(60);
		const before = getDiscordBotState();
		expect(before.receiveSanitizedNonFiniteSamples).toBeGreaterThan(0);
		// Overflow the bounded diagnostics map (cap 256): the
		// first speaker's entry evicts, the episode total must
		// not move backwards with it.
		for (let i = 0; i < 260; i++) {
			queueReceivedPcm(`u-sanitize-${i}`, new Float32Array(960 * 2).fill(0.1));
		}
		const after = getDiscordBotState();
		expect(after.receiveSpeakerDiagnostics['u-sanitize-first']).toBeUndefined();
		expect(after.receiveSanitizedNonFiniteSamples)
			.toBe(before.receiveSanitizedNonFiniteSamples);
	});

	it('frozen receiver / throwing speaking registration fail by name and stay retryable', () => {
		const frozen = Object.freeze({
			onUdpMessage: (_msg: Buffer) => undefined,
			ssrcMap: {get: () => undefined},
		});
		expect(installReceiveReorder(frozen as never)).toBe(false);
		expect(installReceiveReorder(frozen as never)).toBe(false);
		let fail = true;
		const speaking = {
			on: (_event: string, _handler: (userId: string) => void) => {
				if (fail) throw new Error('speaking boom');
			},
		};
		const receiver = {speaking};
		expect(registerReceiveSpeakingHandler(receiver as never, () => undefined)).toBe(false);
		expect(hasReceiveSpeakingHandler(receiver as never)).toBe(false);
		fail = false;
		expect(registerReceiveSpeakingHandler(receiver as never, () => undefined)).toBe(true);
		expect(hasReceiveSpeakingHandler(receiver as never)).toBe(true);
	});

	it('DAVE canPassthrough throwing counts a decrypt failure and drops, never throws', () => {
		resetReceiveHopCounters();
		class FakeDaveSession {
			session = {
				ready: true,
				canPassthrough: (_userId: string): boolean => { throw new Error('dave boom'); },
				decrypt: (_userId: string, _media: number, packet: Buffer) => packet,
			};
			protocolVersion = 0;
			lastTransitionId = 0;
			pendingTransitions = new Map<number, number>();
			reinitializing = false;
			consecutiveFailures = 0;
			failureTolerance = 36;
			recoverFromInvalidTransition(_id: number): void {}
			emit(_event: string, _message: string): boolean { return true; }
			decrypt(_packet: Buffer, _userId: string): Buffer | null { return null; }
		}
		expect(installDaveDecryptFix({DAVESession: FakeDaveSession})).toBe(true);
		const session = new FakeDaveSession();
		const before = getDiscordBotState();
		expect(session.decrypt(Buffer.from([1, 2, 3]), 'u-dave')).toBeNull();
		expect(getDiscordBotState().receiveDaveDecryptFailures)
			.toBe(before.receiveDaveDecryptFailures + 1);
	});
});
