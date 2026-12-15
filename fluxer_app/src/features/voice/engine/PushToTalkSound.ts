// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Push-to-talk on/off sound effects.
 *
 * Generated tones (WebAudio oscillator, no audio files) played on a
 * dedicated local AudioContext whose destination is the selected
 * output device only. The tone never enters the studio mixer, the
 * master stage, a share, or a Fluxer/Discord send path, so it is
 * not gated by the PTT post-master gate or master mute: it is
 * feedback for the local user alone.
 *
 * Single voice: a new tone stops/replaces the previous one (short
 * fade, no overlap, no click). Rapid toggling inside the retrigger
 * window is debounced to the latest state, which then sounds at
 * the end of the window; flipping back to the sounding state
 * cancels the pending tone instead of replaying it.
 */

import {isSinkDeviceMissingError} from '@app/features/voice/utils/DeviceOptionModel';

export type PushToTalkSoundKind = 'on' | 'off';

export interface PushToTalkSoundSettings {
	enabled: boolean;
	volumePercent: number;
	outputDeviceId: string;
}

export const PUSH_TO_TALK_SOUND_DEFAULT_ENABLED = true;
export const PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT = 35;
export const PUSH_TO_TALK_SOUND_MIN_VOLUME_PERCENT = 0;
export const PUSH_TO_TALK_SOUND_MAX_VOLUME_PERCENT = 100;

/** Opposite-state transitions closer than this are debounced. */
export const PUSH_TO_TALK_SOUND_MIN_RETRIGGER_MS = 40;
/** Same-state repeats closer than this are ignored (held repeats). */
const SAME_KIND_DEDUPE_MS = 150;
const ATTACK_MS = 6;
const REPLACE_FADE_MS = 5;
/** Peak gain at 100% volume; kept below full scale for comfort. */
const MAX_PEAK_GAIN = 0.6;

export const PUSH_TO_TALK_TONES: Record<
	PushToTalkSoundKind,
	{startHz: number; endHz: number; durationMs: number}
> = {
	// Rising two-pitch chirp: transmission open.
	on: {startHz: 740, endHz: 1108, durationMs: 90},
	// Falling chirp, slightly longer: transmission closed.
	off: {startHz: 880, endHz: 587, durationMs: 110},
};

export function clampPushToTalkSoundVolumePercent(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT;
	}
	return Math.max(
		PUSH_TO_TALK_SOUND_MIN_VOLUME_PERCENT,
		Math.min(PUSH_TO_TALK_SOUND_MAX_VOLUME_PERCENT, Math.round(value)),
	);
}

/** Perceptual taper: the default 35% peaks at about -18 dBFS. */
export function pushToTalkSoundPeakGain(volumePercent: number): number {
	const fraction = clampPushToTalkSoundVolumePercent(volumePercent) / 100;
	return MAX_PEAK_GAIN * fraction ** 1.5;
}

export interface PushToTalkSoundPlayerDeps {
	createContext: () => AudioContext | null;
	getSettings: () => PushToTalkSoundSettings;
	now?: () => number;
	onError?: (error: unknown) => void;
}

interface ActiveTone {
	kind: PushToTalkSoundKind;
	oscillator: OscillatorNode;
	gain: GainNode;
}

export class PushToTalkSoundPlayer {
	private readonly deps: PushToTalkSoundPlayerDeps;
	private context: AudioContext | null = null;
	private output: GainNode | null = null;
	private elementDestination: MediaStreamAudioDestinationNode | null = null;
	private element: HTMLAudioElement | null = null;
	private lastAppliedSinkId: string | null = null;
	private current: ActiveTone | null = null;
	private lastKind: PushToTalkSoundKind | null = null;
	private lastStartedAtMs = Number.NEGATIVE_INFINITY;
	private pending: {kind: PushToTalkSoundKind; timer: ReturnType<typeof setTimeout>} | null = null;

	constructor(deps: PushToTalkSoundPlayerDeps) {
		this.deps = deps;
	}

	/**
	 * Warm the context and apply the output device ahead of the
	 * first transition (PTT mode enabled, settings opened) so the
	 * first tone is neither late nor routed to the wrong device
	 * while setSinkId settles.
	 */
	prepare(): void {
		const settings = this.deps.getSettings();
		if (!settings.enabled || clampPushToTalkSoundVolumePercent(settings.volumePercent) <= 0) return;
		const ctx = this.ensureContext();
		if (!ctx) return;
		this.applyOutputDevice(ctx, settings.outputDeviceId);
	}

	play(kind: PushToTalkSoundKind, options?: {force?: boolean}): void {
		const settings = this.deps.getSettings();
		if (!settings.enabled || clampPushToTalkSoundVolumePercent(settings.volumePercent) <= 0) {
			this.cancelPending();
			this.stopCurrent();
			return;
		}
		const now = this.now();
		if (!options?.force) {
			if (this.pending?.kind === kind) return;
			if (kind === this.lastKind) {
				// Flipped back to the sounding state before the
				// debounced opposite tone fired: it already sounded.
				this.cancelPending();
				if (now - this.lastStartedAtMs < SAME_KIND_DEDUPE_MS) return;
			} else if (now - this.lastStartedAtMs < PUSH_TO_TALK_SOUND_MIN_RETRIGGER_MS) {
				this.cancelPending();
				const waitMs = PUSH_TO_TALK_SOUND_MIN_RETRIGGER_MS - (now - this.lastStartedAtMs);
				this.pending = {
					kind,
					timer: setTimeout(() => {
						this.pending = null;
						this.play(kind);
					}, waitMs),
				};
				return;
			}
		} else {
			this.cancelPending();
		}
		this.startTone(kind, settings);
	}

	/** Cancel any pending tone and fade out the sounding one. */
	stop(): void {
		this.cancelPending();
		this.stopCurrent();
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private cancelPending(): void {
		if (!this.pending) return;
		clearTimeout(this.pending.timer);
		this.pending = null;
	}

	private ensureContext(): AudioContext | null {
		if (this.context && this.context.state !== 'closed') {
			if (this.context.state === 'suspended') {
				void this.context.resume().catch((error) => this.deps.onError?.(error));
			}
			return this.context;
		}
		try {
			this.context = this.deps.createContext();
		} catch (error) {
			this.deps.onError?.(error);
			this.context = null;
		}
		this.output = null;
		this.elementDestination = null;
		this.element = null;
		this.lastAppliedSinkId = null;
		this.current = null;
		if (this.context?.state === 'suspended') {
			void this.context.resume().catch((error) => this.deps.onError?.(error));
		}
		return this.context;
	}

	private ensureOutput(ctx: AudioContext): GainNode {
		if (!this.output) {
			this.output = ctx.createGain();
			this.output.gain.value = 1;
			this.output.connect(ctx.destination);
		}
		return this.output;
	}

	private applyOutputDevice(ctx: AudioContext, outputDeviceId: string): void {
		const sinkId = !outputDeviceId || outputDeviceId === 'default' ? '' : outputDeviceId;
		if (sinkId === this.lastAppliedSinkId) return;
		if (sinkId === '' && this.lastAppliedSinkId === null) return;
		const output = this.ensureOutput(ctx);
		const sinkable = ctx as AudioContext & {setSinkId?: (sinkId: string) => Promise<void>};
		if (typeof sinkable.setSinkId === 'function') {
			const previousSinkId = this.lastAppliedSinkId;
			this.lastAppliedSinkId = sinkId;
			void sinkable.setSinkId(sinkId).catch((error) => {
				if (isSinkDeviceMissingError(error) && sinkId !== '') {
					// Stale selection: the tone follows the same
					// effective sink as receive / Monitor — the
					// default route, selection preserved — instead
					// of staying on whatever sink applied last.
					// lastAppliedSinkId '' makes the next tone
					// retry the stored device, so a reconnect
					// re-applies it by itself.
					this.lastAppliedSinkId = '';
					void sinkable.setSinkId('').catch((fallbackError) => this.deps.onError?.(fallbackError));
					return;
				}
				this.lastAppliedSinkId = previousSinkId;
				this.deps.onError?.(error);
			});
			return;
		}
		// No AudioContext.setSinkId (older Firefox): route through a
		// media element, the same fallback the local monitor uses.
		// Until it settles the tone plays on the default device.
		if (typeof document === 'undefined') return;
		this.lastAppliedSinkId = sinkId;
		if (sinkId === '') {
			if (this.elementDestination) output.disconnect(this.elementDestination);
			output.connect(ctx.destination);
			this.element?.pause();
			if (this.element) this.element.srcObject = null;
			this.elementDestination?.stream.getTracks().forEach((track) => track.stop());
			this.elementDestination = null;
			this.element = null;
			return;
		}
		if (this.element && typeof this.element.setSinkId === 'function') {
			void this.element.setSinkId(sinkId).catch((error) => {
				if (isSinkDeviceMissingError(error)) {
					// Stale selection: back to the default route
					// (selection preserved; next tone retries the
					// stored device after a reconnect).
					this.applyOutputDevice(ctx, 'default');
					return;
				}
				this.deps.onError?.(error);
			});
			return;
		}
		const destination = ctx.createMediaStreamDestination();
		const element = new Audio();
		element.autoplay = true;
		element.srcObject = destination.stream;
		if (typeof element.setSinkId !== 'function') return;
		void element
			.setSinkId(sinkId)
			.then(() => element.play())
			.then(() => {
				output.disconnect(ctx.destination);
				output.connect(destination);
				this.elementDestination = destination;
				this.element = element;
			})
			.catch((error) => {
				element.pause();
				element.srcObject = null;
				destination.stream.getTracks().forEach((track) => track.stop());
				if (isSinkDeviceMissingError(error)) {
					// Output never left the default destination;
					// forget the applied sink so the next tone
					// retries the stored device after reconnect.
					this.lastAppliedSinkId = '';
					return;
				}
				this.deps.onError?.(error);
			});
	}

	private stopCurrent(): void {
		const current = this.current;
		if (!current || !this.context) {
			this.current = null;
			return;
		}
		this.current = null;
		const now = this.context.currentTime;
		try {
			current.gain.gain.cancelScheduledValues(now);
			current.gain.gain.setValueAtTime(current.gain.gain.value, now);
			current.gain.gain.linearRampToValueAtTime(0, now + REPLACE_FADE_MS / 1000);
			current.oscillator.stop(now + REPLACE_FADE_MS / 1000 + 0.01);
		} catch (error) {
			this.deps.onError?.(error);
		}
	}

	private startTone(kind: PushToTalkSoundKind, settings: PushToTalkSoundSettings): void {
		const ctx = this.ensureContext();
		if (!ctx) return;
		try {
			this.applyOutputDevice(ctx, settings.outputDeviceId);
			const output = this.ensureOutput(ctx);
			this.stopCurrent();
			const tone = PUSH_TO_TALK_TONES[kind];
			const startAt = ctx.currentTime;
			const durationSeconds = tone.durationMs / 1000;
			const oscillator = ctx.createOscillator();
			oscillator.type = 'sine';
			oscillator.frequency.setValueAtTime(tone.startHz, startAt);
			oscillator.frequency.exponentialRampToValueAtTime(tone.endHz, startAt + durationSeconds);
			const gain = ctx.createGain();
			const peak = pushToTalkSoundPeakGain(settings.volumePercent);
			gain.gain.setValueAtTime(0, startAt);
			gain.gain.linearRampToValueAtTime(peak, startAt + ATTACK_MS / 1000);
			gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSeconds);
			oscillator.connect(gain);
			gain.connect(output);
			const active: ActiveTone = {kind, oscillator, gain};
			oscillator.onended = () => {
				if (this.current === active) this.current = null;
				try {
					oscillator.disconnect();
					gain.disconnect();
				} catch {
					// Already disconnected by a replacement fade.
				}
			};
			this.current = active;
			this.lastKind = kind;
			this.lastStartedAtMs = this.now();
			oscillator.start(startAt);
			oscillator.stop(startAt + durationSeconds + 0.02);
		} catch (error) {
			this.deps.onError?.(error);
		}
	}
}
