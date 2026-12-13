// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stereo end-to-end verification helpers. A left-only / right-only test
 * signal is sent through a path and the received buffer is classified, so
 * "stereo supported" is something we measure, not something we claim.
 */

export function stereoTestSignal(frames: number, channel: 'left' | 'right', amplitude = 0.5): Float32Array {
	const buffer = new Float32Array(frames * 2);
	for (let frame = 0; frame < frames; frame += 1) {
		const value = Math.sin((2 * Math.PI * frame) / 48) * amplitude;
		buffer[frame * 2 + (channel === 'left' ? 0 : 1)] = value;
	}
	return buffer;
}

export type StereoVerdict = 'stereo-preserved' | 'channels-swapped' | 'mono' | 'silent' | 'duplicated';

export interface StereoCheckResult {
	readonly verdict: StereoVerdict;
	readonly leftEnergy: number;
	readonly rightEnergy: number;
	readonly correlation: number;
}

function energies(buffer: Float32Array): {left: number; right: number; correlation: number} {
	let left = 0;
	let right = 0;
	let cross = 0;
	const frames = Math.floor(buffer.length / 2);
	for (let frame = 0; frame < frames; frame += 1) {
		const l = buffer[frame * 2];
		const r = buffer[frame * 2 + 1];
		left += l * l;
		right += r * r;
		cross += l * r;
	}
	const denom = Math.sqrt(left * right);
	return {left, right, correlation: denom === 0 ? 0 : cross / denom};
}

/**
 * Classifies what arrived when a left-only signal was sent. Run it again
 * with a right-only signal to confirm both directions.
 */
export function classifyLeftOnlyResult(received: Float32Array): StereoCheckResult {
	const {left, right, correlation} = energies(received);
	const total = left + right;
	if (total < 1e-9) return {verdict: 'silent', leftEnergy: left, rightEnergy: right, correlation};
	const leftShare = left / total;
	if (leftShare > 0.9) return {verdict: 'stereo-preserved', leftEnergy: left, rightEnergy: right, correlation};
	if (leftShare < 0.1) return {verdict: 'channels-swapped', leftEnergy: left, rightEnergy: right, correlation};
	if (correlation > 0.99) return {verdict: 'duplicated', leftEnergy: left, rightEnergy: right, correlation};
	return {verdict: 'mono', leftEnergy: left, rightEnergy: right, correlation};
}
