// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DawShareInputKind} from './Types';

/**
 * Mandatory audio requirements for the portable build (2026-12-13).
 * These are invariants, not preferences:
 *
 * 1. No virtual audio device/driver, no admin rights. The mixer is
 *    entirely in-app.
 * 2. App audio via WASAPI process loopback (target process including
 *    children), always excluding our own playback so the other
 *    party's voice is never echoed back.
 * 3. ASIO-output DAWs bypass the Windows mixer, so WASAPI loopback
 *    cannot hear them. The fallback input is the audio interface's
 *    loopback pair as a WASAPI capture; silence must surface a UI
 *    warning — never pretend capture is working.
 * 4. VST3 hosting lives in a separate native audio-engine process,
 *    never in Electron. Scanning uses a throwaway process; crashed
 *    plugins are blacklisted and their slot bypassed; the call never
 *    drops. Editors are floating windows, not embedded.
 * 5. Plugin latency is declared/displayed and compensated against
 *    the mix and screen share.
 * 6. Publish is 48 kHz stereo: LiveKit forceStereo + music preset,
 *    DTX off; mix track has echoCancellation / noiseSuppression /
 *    autoGainControl all off. Voice (mono) and Mix (stereo) are
 *    separate tracks when possible, else one stereo bus.
 * 7. Settings and plugin paths are portable-folder relative; nothing
 *    is written to the registry. (Plugins' own AppData/licensing use
 *    is out of scope and documented as such.)
 * 8. Sample rates: accept device rate, resample to 48 kHz at the
 *    input, process/publish at 48 kHz stereo, follow rate changes.
 */

export interface ProcessLoopbackRequest {
	readonly targetProcessId: number;
	readonly includeChildProcesses: true;
	/** Always true: our own playback must never be captured. */
	readonly excludeOwnProcess: true;
}

export function processLoopbackRequest(targetProcessId: number): ProcessLoopbackRequest {
	return {targetProcessId, includeChildProcesses: true, excludeOwnProcess: true};
}

/** Silence detector for the ASIO blind-spot warning. */
export class SilenceDetector {
	private silentSince: number | null = null;
	private readonly thresholdDb: number;
	private readonly warnAfterMs: number;

	public constructor(options: {thresholdDb?: number; warnAfterMs?: number} = {}) {
		this.thresholdDb = options.thresholdDb ?? -70;
		this.warnAfterMs = options.warnAfterMs ?? 3000;
	}

	/** Feed interleaved stereo; returns true when the warning should show. */
	public observe(samples: Float32Array, now: number): boolean {
		let peak = 0;
		for (const sample of samples) {
			const abs = Math.abs(sample);
			if (abs > peak) peak = abs;
		}
		const peakDb = peak > 0 ? 20 * Math.log10(peak) : Number.NEGATIVE_INFINITY;
		if (peakDb >= this.thresholdDb) {
			this.silentSince = null;
			return false;
		}
		if (this.silentSince == null) this.silentSince = now;
		return now - this.silentSince >= this.warnAfterMs;
	}
}

export function asioBlindSpotWarning(inputKind: DawShareInputKind): string | null {
	if (inputKind === 'wasapi-loopback') {
		return '入力が無音です。DAWがASIO出力の場合、WASAPIループバックでは取得できません。オーディオインターフェースのループバック入力ペアを選択してください。';
	}
	return null;
}

/** Delay line for latency compensation of mix/screen-share vs plugin chain. */
export class LatencyCompensator {
	private buffer: Float32Array;
	private writeIndex = 0;
	private delaySamples: number;

	public constructor(maxDelaySamples = 48000) {
		this.buffer = new Float32Array(maxDelaySamples * 2);
		this.delaySamples = 0;
	}

	public setDelaySamples(samples: number): void {
		this.delaySamples = Math.max(0, Math.min(samples, this.buffer.length / 2 - 1));
	}

	public get delay(): number {
		return this.delaySamples;
	}

	public process(input: Float32Array): Float32Array {
		const out = new Float32Array(input.length);
		const frames = input.length / 2;
		const capacity = this.buffer.length / 2;
		for (let i = 0; i < frames; i++) {
			this.buffer[this.writeIndex * 2] = input[i * 2] ?? 0;
			this.buffer[this.writeIndex * 2 + 1] = input[i * 2 + 1] ?? 0;
			const readIndex = (this.writeIndex - this.delaySamples + capacity) % capacity;
			out[i * 2] = this.buffer[readIndex * 2] ?? 0;
			out[i * 2 + 1] = this.buffer[readIndex * 2 + 1] ?? 0;
			this.writeIndex = (this.writeIndex + 1) % capacity;
		}
		return out;
	}
}

export interface PublishPlan {
	readonly sampleRate: 48000;
	readonly channels: 2;
	readonly forceStereo: true;
	readonly dtx: false;
	readonly musicPreset: true;
	readonly mixTrackConstraints: {
		readonly echoCancellation: false;
		readonly noiseSuppression: false;
		readonly autoGainControl: false;
	};
	/** Separate Voice mono + Live stereo tracks are fixed ON;
	 * which strip feeds which track is mixer routing, never a
	 * publish-layout switch. No single-bus fold exists. */
	readonly trackLayout: 'separate';
}

export function publishPlan(): PublishPlan {
	return {
		sampleRate: 48000,
		channels: 2,
		forceStereo: true,
		dtx: false,
		musicPreset: true,
		mixTrackConstraints: {echoCancellation: false, noiseSuppression: false, autoGainControl: false},
		trackLayout: 'separate',
	};
}

/** Portable-relative path handling for settings/plugin paths. */
export function toPortableRelative(absolutePath: string, portableRoot: string): string {
	const normalizedRoot = portableRoot.replace(/\\/g, '/').replace(/\/$/, '');
	const normalized = absolutePath.replace(/\\/g, '/');
	if (normalized.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
		return normalized.slice(normalizedRoot.length + 1);
	}
	return absolutePath;
}

export function fromPortableRelative(storedPath: string, portableRoot: string): string {
	if (storedPath === '') return '';
	// Drive-absolute, UNC (\\server\share) and root-relative paths are
	// already absolute; never prepend the portable root to them.
	if (/^[a-zA-Z]:[\\/]/.test(storedPath) || storedPath.startsWith('/') || storedPath.startsWith('\\')) return storedPath;
	return `${portableRoot.replace(/[\\/]$/, '')}/${storedPath}`;
}
