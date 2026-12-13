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
			for (let i = 0; i < samples.length; i++) {
				this.ring[this.write] = samples[i];
				this.write = (this.write + 1) % this.capacity;
				if (this.available < this.capacity) this.available++;
				else this.read = (this.read + 1) % this.capacity; // drop oldest
			}
		};
	}
	process(_inputs, outputs) {
		const output = outputs[0];
		const frames = output[0].length;
		for (let frame = 0; frame < frames; frame++) {
			for (let ch = 0; ch < output.length; ch++) {
				if (this.available >= this.channels) {
					output[ch][frame] = this.ring[this.read];
					this.read = (this.read + 1) % this.capacity;
					this.available--;
				} else {
					output[ch][frame] = 0;
				}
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

async function createBusTrack(
	context: AudioContext,
	channels: number,
): Promise<{track: MediaStreamTrack; node: AudioWorkletNode}> {
	const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
	const url = URL.createObjectURL(blob);
	try {
		await context.audioWorklet.addModule(url);
	} finally {
		URL.revokeObjectURL(url);
	}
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
	for (const assignment of assignments) {
		if (assignment.bus <= 1) continue;
		extraTracks.set(assignment.bus, await createBusTrack(context, assignment.channels));
	}
	const voice = separate ? await createBusTrack(context, 1) : null;
	const mix = await createBusTrack(context, 2);
	const unsubscribe = globalPcm.subscribe((frame) => {
		const extra = extraTracks.get(frame.bus);
		if (extra != null) extra.node.port.postMessage(frame.samples);
		else if (frame.bus === 0) voice?.node.port.postMessage(frame.samples);
		else mix.node.port.postMessage(frame.samples);
	});
	const publications = [];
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
	return {
		async stop(): Promise<void> {
			unsubscribe();
			for (const publication of publications) {
				const track = publication.track;
				if (track != null) await participant.unpublishTrack(track).catch(() => undefined);
			}
			voice?.track.stop();
			mix.track.stop();
			for (const extra of extraTracks.values()) extra.track.stop();
			await context.close().catch(() => undefined);
		},
	};
}
