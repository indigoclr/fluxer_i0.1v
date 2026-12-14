// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared AudioWorklet source for every studio PCM ring player
 * (publish bridge, local monitor / Discord receive, mic-test
 * final-output monitor). One builder so buffer policy, underrun
 * behaviour and latency reporting cannot drift between paths.
 *
 * Buffer policy is unchanged from the previous per-path copies:
 * capacity 80 ms, backlog trimmed oldest-first to a 20 ms target
 * once it exceeds 40 ms. Diagnostics never shrink these buffers.
 *
 * Underrun: instead of cutting straight to silence (a click when
 * the last sample was non-zero), the last output value fades to
 * zero over 128 frames (~2.7 ms at 48 kHz) and the first 32
 * frames after audio resumes crossfade from the faded value.
 * Samples that are present are passed through untouched; only
 * the missing-sample gap and its immediate resume are shaped.
 *
 * Once per second of processed audio the processor reports its
 * measured standing fill, the interval maximum and underrun
 * frame counts on its port for the latency diagnostics display.
 */

export const STUDIO_WORKLET_FADE_OUT_FRAMES = 128;
export const STUDIO_WORKLET_FADE_IN_FRAMES = 32;
export const STUDIO_WORKLET_STATS_INTERVAL_FRAMES = 48000;

export interface StudioRingWorkletOptions {
	readonly processorName: string;
	/** Used when processorOptions.channels is not supplied. */
	readonly defaultChannels: 1 | 2;
	/**
	 * Monitor paths duplicate the last ring channel into extra
	 * output channels; the publish bridge outputs silence there.
	 */
	readonly duplicateLastChannel?: boolean;
}

export function studioRingWorkletSource(options: StudioRingWorkletOptions): string {
	const duplicate = options.duplicateLastChannel === true ? 'true' : 'false';
	return `
class StudioRingProcessor extends AudioWorkletProcessor {
	constructor(processorOptions) {
		super();
		const requested = processorOptions && processorOptions.processorOptions
			? processorOptions.processorOptions.channels
			: undefined;
		this.channels = requested === 1 || requested === 2 ? requested : ${options.defaultChannels};
		this.duplicateLastChannel = ${duplicate};
		// Bounded standing latency: capacity 80 ms, backlog trimmed
		// oldest-first to a 20 ms target (four 5 ms engine frames of
		// jitter headroom) once it exceeds 40 ms.
		this.capacity = 3840 * this.channels;
		this.maxStanding = 1920 * this.channels; // 40 ms
		this.targetStanding = 960 * this.channels; // 20 ms
		this.ring = new Float32Array(this.capacity);
		this.write = 0;
		this.read = 0;
		this.available = 0;
		// Underrun fade state: last actual output per channel (max 2),
		// the value the fade started from, and progress counters.
		this.lastOut = [0, 0];
		this.fadeBase = [0, 0];
		this.fadeOutStep = 0;
		this.fadeInStep = ${STUDIO_WORKLET_FADE_IN_FRAMES};
		this.underrunning = false;
		// Latency diagnostics (reported at most once per second).
		this.framesSinceReport = 0;
		this.maxStandingFrames = 0;
		this.underrunFramesTotal = 0;
		this.underrunFramesSinceReport = 0;
		this.port.onmessage = (event) => {
			const samples = event.data;
			// Whole frames only: a partial frame would swap L/R forever.
			const usable = samples.length - (samples.length % this.channels);
			for (let i = 0; i < usable; i++) {
				if (this.available >= this.capacity) {
					// Drop the oldest whole frame, never a single sample.
					this.read = (this.read + this.channels) % this.capacity;
					this.available -= this.channels;
				}
				this.ring[this.write] = samples[i];
				this.write = (this.write + 1) % this.capacity;
				this.available++;
			}
			if (this.available > this.maxStanding) {
				const drop = this.available - this.targetStanding;
				this.read = (this.read + drop) % this.capacity;
				this.available = this.targetStanding;
			}
			const standingFrames = this.available / this.channels;
			if (standingFrames > this.maxStandingFrames) this.maxStandingFrames = standingFrames;
		};
	}
	process(_inputs, outputs) {
		const output = outputs[0];
		const frames = output[0].length;
		for (let frame = 0; frame < frames; frame++) {
			if (this.available >= this.channels) {
				if (this.underrunning) {
					this.underrunning = false;
					this.fadeInStep = 0;
				}
				const crossfading = this.fadeInStep < ${STUDIO_WORKLET_FADE_IN_FRAMES};
				const alpha = crossfading ? (this.fadeInStep + 1) / ${STUDIO_WORKLET_FADE_IN_FRAMES} : 1;
				for (let ch = 0; ch < output.length; ch++) {
					const ringChannel = ch < this.channels ? ch : this.duplicateLastChannel ? this.channels - 1 : -1;
					const sample = ringChannel >= 0 ? this.ring[(this.read + ringChannel) % this.capacity] : 0;
					const value = crossfading ? this.lastOut[ch] + (sample - this.lastOut[ch]) * alpha : sample;
					output[ch][frame] = value;
					this.lastOut[ch] = value;
				}
				if (crossfading) this.fadeInStep++;
				this.read = (this.read + this.channels) % this.capacity;
				this.available -= this.channels;
			} else {
				if (!this.underrunning) {
					this.underrunning = true;
					this.fadeOutStep = 0;
					this.fadeBase[0] = this.lastOut[0];
					this.fadeBase[1] = this.lastOut[1];
				}
				this.underrunFramesTotal++;
				this.underrunFramesSinceReport++;
				if (this.fadeOutStep < ${STUDIO_WORKLET_FADE_OUT_FRAMES}) this.fadeOutStep++;
				const gain = 1 - this.fadeOutStep / ${STUDIO_WORKLET_FADE_OUT_FRAMES};
				for (let ch = 0; ch < output.length; ch++) {
					const value = this.fadeBase[ch] * gain;
					output[ch][frame] = value;
					this.lastOut[ch] = value;
				}
			}
		}
		this.framesSinceReport += frames;
		if (this.framesSinceReport >= ${STUDIO_WORKLET_STATS_INTERVAL_FRAMES}) {
			this.framesSinceReport = 0;
			this.port.postMessage({
				type: 'studio-latency-stats',
				standingMs: this.available / this.channels / 48,
				maxStandingMs: this.maxStandingFrames / 48,
				underrunFrames: this.underrunFramesTotal,
				underrunFramesDelta: this.underrunFramesSinceReport,
			});
			this.maxStandingFrames = this.available / this.channels;
			this.underrunFramesSinceReport = 0;
		}
		return true;
	}
}
registerProcessor('${options.processorName}', StudioRingProcessor);
`;
}
