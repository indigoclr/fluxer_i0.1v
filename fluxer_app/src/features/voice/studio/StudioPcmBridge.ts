// SPDX-License-Identifier: AGPL-3.0-or-later

import {buildStudioMixPublishOptions, type StudioMixPublishSettings} from '@app/features/voice/utils/AudioPublishOptions';
import {Track, type LocalParticipant, type LocalTrackPublication} from 'livekit-client';

/**
 * Engine PCM -> LiveKit bridge (renderer side).
 *
 * Main process forwards native-engine PCM frames (bus 0 = voice mono,
 * bus 1 = live stereo, 48 kHz f32) over IPC. Each bus feeds an
 * AudioWorklet ring buffer -> MediaStreamDestination track, published
 * as a separate LiveKit track: voice mono (gate+VST3 processed) and
 * Mix stereo (forceStereo, DTX off, music preset, APM off via
 * buildStudioMixPublishOptions). If separate tracks are disabled in
 * settings, only the Mix stereo bus is published (single-bus fallback).
 *
 * Single voice send: the studio voice track is published as the
 * Microphone source and starts MUTED. It only becomes the audible
 * voice send after engine PCM actually arrives and the lifecycle
 * has unpublished the standard mic (see StudioBridgeLifecycle);
 * until then the standard mic is the one audible send, and if PCM
 * never arrives the standard mic stays as the explicit fallback.
 * Mute/PTT therefore apply to whichever send is audible, and the
 * engine additionally gates voice-mic out of send destinations
 * while effectively muted (single-bus fold / Discord included).
 * Frames
 * arriving faster than playback are trimmed oldest-first in the
 * worklet ring to a 30 ms standing target (bounded latency, never
 * blocks, never accumulates after a stall).
 *
 * Unverified on real device: worklet underrun behaviour, track source
 * labelling server-side, and interaction with the voice engine's own
 * publish/unpublish lifecycle. Hooking start/stop into the voice
 * engine room lifecycle is the remaining integration step; callers
 * must pass the room's localParticipant.
 */

export interface StudioPcmFrame {
	readonly bus: number;
	readonly channels: number;
	readonly sampleRate: number;
	readonly samples: Float32Array;
}

interface StudioPcmGlobal {
	subscribe(callback: (frame: StudioPcmFrame) => void): () => void;
}

const WORKLET_SOURCE = `
class StudioPcmProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		this.channels = options.processorOptions.channels;
		// Bounded standing latency (2026-12-14): capacity 120 ms,
		// backlog trimmed oldest-first to a 30 ms target. The old
		// 1 s ring had no trim, so any IPC/main-thread stall became
		// permanent added latency for the rest of the call.
		this.capacity = 5760 * this.channels;
		this.maxStanding = 2880 * this.channels; // 60 ms
		this.targetStanding = 1440 * this.channels; // 30 ms
		this.ring = new Float32Array(this.capacity);
		this.write = 0;
		this.read = 0;
		this.available = 0;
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
		};
	}
	process(_inputs, outputs) {
		const output = outputs[0];
		const frames = output[0].length;
		for (let frame = 0; frame < frames; frame++) {
			if (this.available >= this.channels) {
				for (let ch = 0; ch < output.length; ch++) {
					output[ch][frame] = ch < this.channels ? this.ring[(this.read + ch) % this.capacity] : 0;
				}
				this.read = (this.read + this.channels) % this.capacity;
				this.available -= this.channels;
			} else {
				for (let ch = 0; ch < output.length; ch++) output[ch][frame] = 0;
			}
		}
		return true;
	}
}
registerProcessor('fluxer-studio-pcm', StudioPcmProcessor);
`;

export interface StudioTrackAssignment {
	/** Engine bus id (0 = voice mono, 1 = live stereo, 2+ = extra inputs). */
	readonly bus: number;
	readonly name: string;
	readonly channels: 1 | 2;
	readonly enabled: boolean;
}

export interface StudioAudioShareSettings {
	readonly enabled: boolean;
	readonly destination: 'fluxer' | 'discord' | 'both';
	readonly trackName: string;
}

export interface StudioBridgeSettings extends StudioMixPublishSettings {
	readonly publishSeparateTracks?: boolean;
	/** Individual-track publish cap (settings.maxTracks, 1..16, default 8). */
	readonly maxTracks?: number;
	/** Overflow handling: aggregate into Mix, or publish no individual track. */
	readonly trackFallback?: 'mix' | 'none';
	/** Audio-only share slot (separate from screen share). */
	readonly audioShare?: StudioAudioShareSettings;
	/**
	 * Per-input track assignments using Fluxer's multi-track/multi-connection
	 * publishing: each assigned input is published as its own track,
	 * subject to maxTracks. Bus 0/1 assignments only rename the voice /
	 * Mix tracks; bus 2+ assignments publish extra tracks when the
	 * engine forwards those buses.
	 */
	readonly trackAssignments?: ReadonlyArray<StudioTrackAssignment>;
}

export const MAX_STUDIO_TRACKS = 16;
export const DEFAULT_STUDIO_MAX_TRACKS = 8;

export interface StudioTrackPublishPlan {
	readonly cap: number;
	readonly publishVoice: boolean;
	readonly publishMix: boolean;
	readonly voiceName: string;
	readonly mixName: string;
	readonly extraAssignments: ReadonlyArray<StudioTrackAssignment>;
	/** Enabled assignments beyond the cap (fallback applies to these). */
	readonly overflowAssignments: ReadonlyArray<StudioTrackAssignment>;
	readonly trackFallback: 'mix' | 'none';
	/** Audio share wants a Fluxer-side track (destination fluxer/both). */
	readonly audioShareToFluxer: boolean;
	/**
	 * How the studio voice reaches Fluxer: its own track
	 * ('separate'), folded into the Mix track by the engine
	 * ('single-bus'), or not at all ('none' — the standard mic
	 * remains the voice send).
	 */
	readonly voiceSend: 'separate' | 'single-bus' | 'none';
}

/**
 * Pure publish plan for the bridge: maxTracks caps the TOTAL number
 * of individually published studio tracks (voice + Mix/audio-share +
 * extras). Priority is Mix/audio-share first, then voice, then extra
 * assignments in order, so a cap of 1 degrades to the single stereo
 * Mix bus instead of dropping the share. Audio share with a
 * Discord-only destination publishes no Mix track to Fluxer (the
 * engine live bus still feeds Discord in the main process).
 */
export function planStudioTrackPublish(settings: StudioBridgeSettings): StudioTrackPublishPlan {
	const rawCap = settings.maxTracks;
	const cap =
		rawCap != null && Number.isFinite(rawCap)
			? Math.min(MAX_STUDIO_TRACKS, Math.max(1, Math.floor(rawCap)))
			: DEFAULT_STUDIO_MAX_TRACKS;
	const audioShare = settings.audioShare;
	const audioShareToFluxer = audioShare?.enabled === true && audioShare.destination !== 'discord';
	// A bus assignment present but disabled (source off / track
	// disabled) suppresses that track; an absent assignment keeps
	// the legacy publish behaviour.
	const assignmentEnabled = (bus: number): boolean => {
		const assignment = (settings.trackAssignments ?? []).find((a) => a.bus === bus);
		return assignment == null || assignment.enabled;
	};
	const publishMix =
		(audioShare?.enabled === true ? audioShareToFluxer : true) && assignmentEnabled(1);
	const separate = settings.publishSeparateTracks !== false;
	const publishVoice = separate && assignmentEnabled(0) && (!publishMix || cap >= 2);
	const assignments = (settings.trackAssignments ?? []).filter((a) => a.enabled);
	const nameFor = (bus: number, fallback: string): string => {
		const name = assignments.find((a) => a.bus === bus)?.name.trim();
		return name != null && name !== '' ? name : fallback;
	};
	const voiceSend: StudioTrackPublishPlan['voiceSend'] = publishVoice
		? 'separate'
		: publishMix && assignmentEnabled(0) && (!separate || cap < 2)
			? 'single-bus'
			: 'none';
	const extras = assignments.filter((a) => a.bus >= 2);
	const used = (publishMix ? 1 : 0) + (publishVoice ? 1 : 0);
	const extraSlots = Math.max(0, cap - used);
	return {
		cap,
		publishVoice,
		publishMix,
		voiceName: nameFor(0, 'Voice'),
		mixName: audioShareToFluxer
			? audioShare?.trackName.trim() || nameFor(1, 'Mix')
			: nameFor(1, 'Mix'),
		extraAssignments: extras.slice(0, extraSlots),
		overflowAssignments: extras.slice(extraSlots),
		trackFallback: settings.trackFallback === 'none' ? 'none' : 'mix',
		audioShareToFluxer,
		voiceSend,
	};
}

/**
 * Tracks owned by a running studio bridge. Region hot-swap must not
 * republish these to the new room: the bridge restarts on the new
 * participant with fresh tracks, and stopping the old bridge would
 * otherwise kill the republished track objects.
 */
const studioBridgeTracks = new WeakSet<MediaStreamTrack>();
export function isStudioBridgeTrack(track: MediaStreamTrack | null | undefined): boolean {
	return track != null && studioBridgeTracks.has(track);
}

export interface StudioBridgeHandle {
	stop(): Promise<void>;
	readonly voiceSend: StudioTrackPublishPlan['voiceSend'];
	/**
	 * Resolves true when the first PCM frame for the voice send
	 * (bus 0 separate, bus 1 single-bus) actually arrives; false
	 * when the bridge stops first. The lifecycle uses this to
	 * switch the audible send from standard mic to studio voice,
	 * or to keep the standard mic as explicit fallback.
	 */
	readonly firstVoicePcm: Promise<boolean>;
	/**
	 * Apply the effective call mute to the studio voice track.
	 * The track starts muted; the lifecycle unmutes it only after
	 * PCM confirmation and standard-mic removal. No-op for
	 * single-bus (engine mute gate) and 'none'.
	 */
	setVoiceSendMuted(muted: boolean): void;
}

const workletReadyByContext = new WeakMap<AudioContext, Promise<void>>();

/**
 * Register the worklet processor exactly once per AudioContext.
 * Registering the same processor name twice on one context throws
 * NotSupportedError (Web Audio spec), which previously made every
 * multi-bus (voice+Mix) bridge start fail.
 */
function ensureWorklet(context: AudioContext): Promise<void> {
	let ready = workletReadyByContext.get(context);
	if (ready == null) {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		ready = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		workletReadyByContext.set(context, ready);
	}
	return ready;
}

async function createBusTrack(
	context: AudioContext,
	channels: number,
): Promise<{track: MediaStreamTrack; node: AudioWorkletNode}> {
	await ensureWorklet(context);
	const node = new AudioWorkletNode(context, 'fluxer-studio-pcm', {
		numberOfInputs: 0,
		numberOfOutputs: 1,
		outputChannelCount: [channels],
		processorOptions: {channels},
	});
	const destination = context.createMediaStreamDestination();
	node.connect(destination);
	const track = destination.stream.getAudioTracks()[0];
	if (track == null) throw new Error('studio PCM destination produced no track');
	return {track, node};
}

export async function startStudioPcmBridge(
	participant: LocalParticipant,
	settings: StudioBridgeSettings = {},
): Promise<StudioBridgeHandle> {
	const globalPcm = (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm;
	if (globalPcm == null) throw new Error('studio PCM bridge unavailable (not desktop)');
	const context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'});
	const plan = planStudioTrackPublish(settings);
	const assignments = plan.extraAssignments;
	if (plan.overflowAssignments.length > 0) {
		console.warn(
			'[studio] track cap reached; overflow assignments not published individually',
			{
				cap: plan.cap,
				fallback: plan.trackFallback,
				overflow: plan.overflowAssignments.map((a) => a.name),
				note:
					plan.trackFallback === 'mix'
						? 'overflow inputs remain audible in the Mix bus'
						: 'fallback=none: no individual track; Mix-bus exclusion is an engine-side concern',
			},
		);
	}
	let resolveFirstVoicePcm: (value: boolean) => void = () => undefined;
	const firstVoicePcm = new Promise<boolean>((resolve) => {
		resolveFirstVoicePcm = resolve;
	});
	let firstVoicePcmSeen = false;
	const extraTracks = new Map<number, {track: MediaStreamTrack; node: AudioWorkletNode}>();
	let voice: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let mix: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let unsubscribe: (() => void) | null = null;
	const publications: Array<LocalTrackPublication> = [];
	const cleanup = async (): Promise<void> => {
		unsubscribe?.();
		for (const publication of publications) {
			if (publication.track != null) await participant.unpublishTrack(publication.track).catch(() => undefined);
		}
		voice?.track.stop();
		mix?.track.stop();
		for (const extra of extraTracks.values()) extra.track.stop();
		await context.close().catch(() => undefined);
	};
	try {
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		for (const assignment of assignments) {
			if (assignment.bus <= 1 || extraTracks.has(assignment.bus)) continue;
			extraTracks.set(assignment.bus, await createBusTrack(context, assignment.channels));
		}
		voice = plan.publishVoice ? await createBusTrack(context, 1) : null;
		mix = plan.publishMix ? await createBusTrack(context, 2) : null;
		for (const created of [voice, mix, ...extraTracks.values()]) {
			if (created != null) studioBridgeTracks.add(created.track);
		}
		const mixNode = mix?.node ?? null;
		const voiceNode = voice?.node ?? null;
		unsubscribe = globalPcm.subscribe((frame) => {
			// Only known buses at the engine rate; anything else is dropped,
			// never folded into Mix (that would contaminate the stereo bus).
			if (frame.sampleRate !== 48000 || frame.samples.length === 0) return;
			if (
				!firstVoicePcmSeen &&
				((plan.voiceSend === 'separate' && frame.bus === 0 && frame.channels === 1) ||
					(plan.voiceSend === 'single-bus' && frame.bus === 1 && frame.channels === 2))
			) {
				firstVoicePcmSeen = true;
				resolveFirstVoicePcm(true);
			}
			const extra = extraTracks.get(frame.bus);
			if (extra != null) {
				if (frame.channels === (assignments.find((a) => a.bus === frame.bus)?.channels ?? frame.channels)) {
					extra.node.port.postMessage(frame.samples);
				}
			} else if (frame.bus === 0) {
				if (frame.channels === 1) voiceNode?.port.postMessage(frame.samples);
			} else if (frame.bus === 1) {
				if (frame.channels === 2) mixNode?.port.postMessage(frame.samples);
			}
		});
		if (voice != null) {
			// Starts muted (track disabled + publication muted):
			// the standard mic stays the one audible send until
			// the lifecycle confirms PCM and removes it. Source
			// Microphone puts this publication under the same
			// mute/PTT/server-mute handling as the standard mic.
			voice.track.enabled = false;
			const publication = await participant.publishTrack(voice.track, {
				name: plan.voiceName,
				source: Track.Source.Microphone,
				dtx: false,
				forceStereo: false,
				audioPreset: {maxBitrate: 128000, priority: 'high'},
			});
			publications.push(publication);
			await publication.mute().catch(() => undefined);
		}
		if (mix != null) {
			publications.push(
				await participant.publishTrack(mix.track, {
					...buildStudioMixPublishOptions(settings),
					name: plan.mixName,
				}),
			);
		}
		for (const assignment of assignments) {
			const extra = extraTracks.get(assignment.bus);
			if (extra == null) continue;
			publications.push(
				await participant.publishTrack(extra.track, {
					...buildStudioMixPublishOptions(settings),
					name: assignment.name,
					forceStereo: assignment.channels === 2,
				}),
			);
		}
	} catch (error) {
		// Partial start must not leak nodes, subscription, publications
		// or the context: the caller never receives a handle to stop.
		await cleanup();
		throw error;
	}
	let stopped = false;
	return {
		voiceSend: plan.voiceSend,
		firstVoicePcm,
		setVoiceSendMuted(muted: boolean): void {
			if (voice == null || stopped) return;
			voice.track.enabled = !muted;
			const publication = publications.find(
				(pub) => pub.track?.mediaStreamTrack === voice?.track,
			);
			if (publication != null) {
				void (muted ? publication.mute() : publication.unmute()).catch(() => undefined);
			}
		},
		async stop(): Promise<void> {
			if (stopped) return;
			stopped = true;
			if (!firstVoicePcmSeen) resolveFirstVoicePcm(false);
			await cleanup();
		},
	};
}
