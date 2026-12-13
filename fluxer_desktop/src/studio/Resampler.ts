// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sample-rate conversion to the internal 48 kHz stereo domain.
 *
 * Policy: inputs are accepted at the device rate (44.1 / 48 / 96 kHz
 * and others) and resampled to 48 kHz immediately at the input.
 * Everything downstream — VST3 chain, mixer, publish — is 48 kHz
 * stereo only; 96 kHz is never kept internally because Opus tops out
 * at 48 kHz. If the device rate changes mid-stream, the resampler
 * follows without dropping the stream.
 *
 * Implementation: windowed-sinc (Blackman) interpolation, stateful
 * across blocks, interleaved stereo. Deterministic and unit-tested
 * for pitch preservation (zero-crossing rate) at 44.1/96 kHz.
 */

export const INTERNAL_SAMPLE_RATE = 48000;

const KERNEL_HALF_WIDTH = 16;

function sinc(x: number): number {
	if (x === 0) return 1;
	const px = Math.PI * x;
	return Math.sin(px) / px;
}

function blackman(x: number): number {
	// x in [-1, 1]
	return 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
}

/**
 * Clock-drift correction for one capture ring (mirrors the native
 * DriftController): observes ring fill against a target and
 * produces a smoothed resampler ratio correction clamped to
 * +-2000 ppm. Zero until the ring first reaches the target, so
 * startup fill is not mistaken for a slow clock.
 */
export class DriftController {
	private primed = false;
	private correctionPpm = 0;

	public constructor(private readonly targetFrames: number) {}

	public update(fillFrames: number): number {
		const target = Math.max(1, this.targetFrames);
		if (!this.primed) {
			if (fillFrames >= target) this.primed = true;
			else return 0;
		}
		const error = (fillFrames - target) / target;
		const targetPpm = Math.abs(error) < 0.02 ? 0 : Math.max(-2000, Math.min(2000, error * 5000));
		this.correctionPpm += (targetPpm - this.correctionPpm) * 0.02;
		return this.correctionPpm;
	}
}

export class StereoResampler {
	private driftPpm = 0;
	private inputRate: number;
	private readonly outputRate: number;
	private history: Float32Array = new Float32Array(0);
	private phase = 0;

	public constructor(inputRate: number, outputRate: number = INTERNAL_SAMPLE_RATE) {
		this.inputRate = inputRate;
		this.outputRate = outputRate;
	}

	public get currentInputRate(): number {
		return this.inputRate;
	}

	/** Clock-drift correction in ppm (see DriftController); clamped. */
	public setDriftPpm(ppm: number): void {
		this.driftPpm = Number.isFinite(ppm) ? Math.max(-2000, Math.min(2000, ppm)) : 0;
	}

	/** Follow a device rate change without resetting the stream. */
	public setInputRate(rate: number): void {
		if (rate > 0 && rate !== this.inputRate) {
			this.inputRate = rate;
			this.phase = 0;
			this.history = new Float32Array(0);
		}
	}

	/** Process interleaved stereo float32; returns interleaved stereo at outputRate. */
	public process(input: Float32Array): Float32Array {
		if (this.inputRate === this.outputRate && Math.abs(this.driftPpm) < 1) {
			return input.slice();
		}
		const merged = new Float32Array(this.history.length + input.length);
		merged.set(this.history);
		merged.set(input, this.history.length);
		const inputFrames = merged.length / 2;
		const ratio = (this.inputRate / this.outputRate) * (1 + this.driftPpm / 1_000_000);
		// Anti-alias cutoff when downsampling.
		const cutoff = Math.min(1, this.outputRate / this.inputRate);
		const outFrames = Math.max(0, Math.floor((inputFrames - KERNEL_HALF_WIDTH - this.phase) / ratio));
		const out = new Float32Array(outFrames * 2);
		for (let n = 0; n < outFrames; n++) {
			const center = this.phase + n * ratio;
			let left = 0;
			let right = 0;
			let weightSum = 0;
			const start = Math.max(0, Math.ceil(center - KERNEL_HALF_WIDTH));
			const end = Math.min(inputFrames - 1, Math.floor(center + KERNEL_HALF_WIDTH));
			for (let k = start; k <= end; k++) {
				const offset = (center - k) * cutoff;
				const window = blackman((center - k) / KERNEL_HALF_WIDTH);
				const weight = sinc(offset) * window;
				left += (merged[k * 2] ?? 0) * weight;
				right += (merged[k * 2 + 1] ?? 0) * weight;
				weightSum += weight;
			}
			if (weightSum !== 0) {
				left /= weightSum;
				right /= weightSum;
			}
			out[n * 2] = left;
			out[n * 2 + 1] = right;
		}
		const consumed = this.phase + outFrames * ratio;
		const keepFrom = Math.max(0, Math.floor(consumed) - KERNEL_HALF_WIDTH);
		// Phase is relative to the retained history start; losing the
		// keepFrom offset re-emitted kernel history every block.
		this.phase = consumed - keepFrom;
		this.history = merged.slice(keepFrom * 2);
		return out;
	}
}
