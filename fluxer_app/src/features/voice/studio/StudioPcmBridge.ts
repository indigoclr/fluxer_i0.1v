// SPDX-License-Identifier: AGPL-3.0-or-later

import {buildStudioMixPublishOptions, type StudioMixPublishSettings} from '@app/features/voice/utils/AudioPublishOptions';
import type {LocalParticipant} from 'livekit-client';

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
 * Stability: nothing here runs until startStudioPcmBridge is called
 * with a connected room; the existing mic path is untouched. Frames
 * arriving faster than playback are dropped oldest in the worklet
 * ring buffer (bounded latency, never blocks).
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
		this.capacity = 48000 * this.channels; // 1 s ring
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

export interface StudioBridgeSettings extends StudioMixPublishSettings {
	readonly publishSeparateTracks?: boolean;
	/**
	 * Per-input track assignments using Fluxer's multi-track/multi-connection
	 * publishing: each assigned input is published as its own track.
	 * Cap 8; assignments beyond the cap are aggregated into the Mix bus.
	 */
	readonly trackAssignments?: ReadonlyArray<StudioTrackAssignment>;
}

export const MAX_STUDIO_TRACKS = 8;

export interface StudioBridgeHandle {
	stop(): Promise<void>;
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
	const context = new AudioContext({sampleRate: 48000});
	const separate = settings.publishSeparateTracks !== false;
	const assignments = (settings.trackAssignments ?? []).filter((a) => a.enabled).slice(0, MAX_STUDIO_TRACKS);
	const extraTracks = new Map<number, {track: MediaStreamTrack; node: AudioWorkletNode}>();
	let voice: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let mix: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let unsubscribe: (() => void) | null = null;
	const publications: Array<{track?: MediaStreamTrack | null}> = [];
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
		voice = separate ? await createBusTrack(context, 1) : null;
		mix = await createBusTrack(context, 2);
		const mixNode = mix.node;
		const voiceNode = voice?.node ?? null;
		unsubscribe = globalPcm.subscribe((frame) => {
			// Only known buses at the engine rate; anything else is dropped,
			// never folded into Mix (that would contaminate the stereo bus).
			if (frame.sampleRate !== 48000 || frame.samples.length === 0) return;
			const extra = extraTracks.get(frame.bus);
			if (extra != null) {
				if (frame.channels === (assignments.find((a) => a.bus === frame.bus)?.channels ?? frame.channels)) {
					extra.node.port.postMessage(frame.samples);
				}
			} else if (frame.bus === 0) {
				if (frame.channels === 1) voiceNode?.port.postMessage(frame.samples);
			} else if (frame.bus === 1) {
				if (frame.channels === 2) mixNode.port.postMessage(frame.samples);
			}
		});
		if (voice != null) {
			publications.push(
				await participant.publishTrack(voice.track, {
					name: assignments.find((a) => a.bus === 0)?.name ?? 'Voice',
					dtx: false,
					forceStereo: false,
					audioPreset: {maxBitrate: 128000, priority: 'high'},
				}),
			);
		}
		publications.push(
			await participant.publishTrack(mix.track, {
				...buildStudioMixPublishOptions(settings),
				name: assignments.find((a) => a.bus === 1)?.name ?? 'Mix',
			}),
		);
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
		async stop(): Promise<void> {
			if (stopped) return;
			stopped = true;
			await cleanup();
		},
	};
}
