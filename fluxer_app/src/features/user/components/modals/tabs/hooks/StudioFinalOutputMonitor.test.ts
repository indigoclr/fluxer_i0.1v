// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {getFinalOutputMonitorDiagnostics, startFinalOutputMonitor} from './StudioFinalOutputMonitor';

describe('truthful PCM ack (H-2 subscribe return)', () => {
	it('only a frame fed to the running mic-test player acks true; wrong bus/format and stopped ack false', async () => {
		const contexts: Array<{state: string}> = [];
		const posted: Array<Float32Array> = [];
		class FakeNode {
			connect(): void {}
			disconnect(): void {}
		}
		class FakeAudioContext {
			state = 'running';
			sampleRate = 48000;
			destination = {};
			audioWorklet = {addModule: async () => undefined};
			constructor() {
				contexts.push(this);
			}
			createAnalyser(): unknown {
				return Object.assign(new FakeNode(), {fftSize: 0, smoothingTimeConstant: 0});
			}
			createDelay(): unknown {
				return Object.assign(new FakeNode(), {delayTime: {value: 0}});
			}
			createGain(): unknown {
				return Object.assign(new FakeNode(), {gain: {value: 1}});
			}
			async resume(): Promise<void> {}
			async close(): Promise<void> {
				this.state = 'closed';
			}
		}
		class FakeAudioWorkletNode extends FakeNode {
			port = {
				onmessage: null,
				postMessage: (samples: Float32Array) => {
					posted.push(samples);
				},
			};
		}
		type Frame = {bus: number; channels: number; sampleRate: number; samples: Float32Array};
		let callback: ((frame: Frame) => boolean) | null = null;
		const globals = globalThis as Record<string, unknown>;
		const previous = {window: globals.window, AudioContext: globals.AudioContext, AudioWorkletNode: globals.AudioWorkletNode};
		const activities: Array<Record<string, unknown>> = [];
		let activityReply: unknown = {};
		globals.window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					activities.push(activity);
					return activityReply;
				},
			},
			fluxerStudioPcm: {
				subscribe: (next: (frame: Frame) => boolean) => {
					callback = next;
					return () => undefined;
				},
			},
		};
		globals.AudioContext = FakeAudioContext;
		globals.AudioWorkletNode = FakeAudioWorkletNode;
		const samples = new Float32Array(480).fill(0.25);
		const frame = (bus: number, extra: Partial<Frame> = {}): Frame => ({
			bus,
			channels: 2,
			sampleRate: 48000,
			samples,
			...extra,
		});
		try {
			const monitor = await startFinalOutputMonitor({outputGain: 1, delaySeconds: 0, explicitStart: true});
			expect(monitor).not.toBeNull();
			// C-2: mic-test start is the explicit operation binding.
			expect(activities[0]).toMatchObject({
				source: 'mic-test',
				micTestMonitor: true,
				explicitOperation: 'mic-test-start',
			});
			expect(callback).not.toBeNull();
			const ack = callback as (next: Frame) => boolean;
			// Discord receive / share buses and malformed
			// Master frames are not this monitor's to ack.
			expect(ack(frame(252))).toBe(false);
			expect(ack(frame(2))).toBe(false);
			expect(ack(frame(1, {channels: 1}))).toBe(false);
			expect(ack(frame(1, {sampleRate: 44100}))).toBe(false);
			expect(posted).toHaveLength(0);
			// Fed to the running player: accepted.
			expect(ack(frame(1))).toBe(true);
			expect(posted).toHaveLength(1);
			// Suspended context holds the frame silently.
			const context = contexts[contexts.length - 1];
			if (context != null) context.state = 'suspended';
			expect(ack(frame(1))).toBe(false);
			if (context != null) context.state = 'running';
			expect(ack(frame(1))).toBe(true);
			// After stop, a frame reaching the old callback
			// is proven non-consumption, never accepted.
			monitor?.stop();
			const postedAfterStop = posted.length;
			expect(ack(frame(1))).toBe(false);
			expect(posted).toHaveLength(postedAfterStop);
			// C-2: automatic restart (no explicitStart) reports
			// activity without the explicit binding.
			const restarted = await startFinalOutputMonitor({outputGain: 1, delaySeconds: 0});
			expect(restarted).not.toBeNull();
			expect(activities.at(-1)).toMatchObject({source: 'mic-test', micTestMonitor: true});
			expect(activities.at(-1)).not.toHaveProperty('explicitOperation');
			restarted?.stop();
			// Named consumer-disqualified automatic refusal:
			// ready fails at once with its own reason, not
			// after the 20 s deadline in silence.
			activityReply = {
				pcmClaim: {
					claimed: false,
					reason: 'pcm-target-consumer-disqualified',
					consumerDisqualified: true,
					provisional: false,
					recoverable: true,
				},
			};
			const refused = await startFinalOutputMonitor({outputGain: 1, delaySeconds: 0});
			expect(refused).not.toBeNull();
			await expect(refused?.ready).resolves.toBe(false);
			expect(refused?.readyReason()).toBe('mic-test-claim-consumer-disqualified');
			refused?.stop();
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		}
	});

	it('AudioContext construction throw is a counted start failure, not an uncounted rejection', async () => {
		const globals = globalThis as Record<string, unknown>;
		const previous = {window: globals.window, AudioContext: globals.AudioContext};
		class ThrowingAudioContext {
			constructor() {
				throw new Error('context refused');
			}
		}
		globals.window = {
			fluxerStudio: {updateActivity: async () => ({})},
			fluxerStudioPcm: {subscribe: () => () => undefined},
		};
		globals.AudioContext = ThrowingAudioContext;
		try {
			const before = getFinalOutputMonitorDiagnostics();
			const failures: Array<string> = [];
			await expect(
				startFinalOutputMonitor({
					outputGain: 1,
					delaySeconds: 0,
					onStartFailure: (reason) => failures.push(reason),
				}),
			).resolves.toBeNull();
			const after = getFinalOutputMonitorDiagnostics();
			expect(after.starts - before.starts).toBe(1);
			expect(after.startFailures - before.startFailures).toBe(1);
			expect(after.stops - before.stops).toBe(0);
			expect(after.active).toBe(false);
			expect(after.lastStartFailureReason).toBe('mic-test-monitor-start-failed');
			expect(failures).toEqual(['mic-test-monitor-start-failed']);
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		}
	});
});
