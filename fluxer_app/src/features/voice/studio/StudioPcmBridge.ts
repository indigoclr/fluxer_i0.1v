// SPDX-License-Identifier: AGPL-3.0-or-later

import {buildStudioMixPublishOptions, type StudioMixPublishSettings} from '@app/features/voice/utils/AudioPublishOptions';
import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
	studioLatencyPathForBus,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {registerStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';
import {Track, type LocalParticipant, type LocalTrackPublication} from 'livekit-client';

export {isStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';

/**
 * Engine PCM -> LiveKit bridge (renderer side).
 *
 * Main process forwards native-engine PCM frames (bus 0 = voice mono,
 * bus 1 = live stereo, 48 kHz f32) over IPC. Each bus feeds an
 * AudioWorklet ring buffer -> MediaStreamDestination track, published
 * as a separate LiveKit track: Voice is the mono fold and Mix
 * the stereo split of the one processed Master OUT (forceStereo,
 * DTX off, music preset, APM off via
 * buildStudioMixPublishOptions). Separate tracks are fixed ON:
 * Master OUT splits to Fluxer Voice/Mix and Discord at once, and
 * which strip carries the Voice vs Live routing label into the
 * single master is mixer routing only.
 *
 * Single voice send: the studio voice track is published as the
 * Microphone source and starts MUTED. It only becomes the audible
 * voice send after engine PCM actually arrives and the lifecycle
 * has unpublished the standard mic (see StudioBridgeLifecycle);
 * until then the standard mic is the one audible send, and if PCM
 * never arrives the standard mic stays as the explicit fallback.
 * Mute applies to whichever send is audible; the engine gates
 * voice-mic before the master while muted (PTT excluded) and
 * gates the whole Master OUT after the master while PTT is
 * closed (Voice/Live/Discord included).
 * Frames
 * arriving faster than playback are trimmed oldest-first in the
 * worklet ring to a 20 ms standing target (bounded latency, never
 * blocks, never accumulates after a stall).
 *
 * Worklet underrun fades the last sample to silence over ~2.7 ms
 * and crossfades the resume (see StudioWorkletSource); measured
 * standing fill / underrun counts feed LatencyDiagnostics.
 * Unverified on real device: track source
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
	/** Main-process epoch stamp (Date.now) for PCM transfer measurement. */
	readonly sentAtMs?: number;
}

interface StudioPcmGlobal {
	subscribe(callback: (frame: StudioPcmFrame) => void): () => void;
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-studio-pcm',
	defaultChannels: 2,
});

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
	/** Designated output name; absent/empty = not designated,
	 * so no silent audio-share track is published. */
	readonly outputName?: string | null;
	/** Designated output identity (endpoint/process id + group +
	 * IF channel pair): part of the bridge restart key, so
	 * re-designating to a same-named output or another pair
	 * restarts instead of silently keeping the old capture. */
	readonly outputId?: string | null;
	readonly outputGroup?: string | null;
	readonly channelPairStart?: number | null;
}

export interface StudioBridgeSettings extends StudioMixPublishSettings {
	/** Legacy fixed-setting mirrors, ignored: separate tracks,
	 * cap 8 and Mix fallback are fixed in code. */
	readonly publishSeparateTracks?: boolean;
	readonly maxTracks?: number;
	readonly trackFallback?: 'mix' | 'none';
	/** Audio share: designated output as screen share without
	 * video, direct, bypassing routing/master/PTT. */
	readonly audioShare?: StudioAudioShareSettings;
	/** Extra bus 3+ assignments only. Bus 0/1 are the fixed
	 * Voice/Live Master OUT tracks and bus 2 is direct share
	 * audio: assignments cannot rename or suppress them. */
	readonly trackAssignments?: ReadonlyArray<StudioTrackAssignment>;
}

export const DEFAULT_STUDIO_MAX_TRACKS = 8;

export interface StudioTrackPublishPlan {
	readonly cap: number;
	readonly publishVoice: true;
	readonly publishMix: true;
	readonly voiceName: 'Voice';
	readonly mixName: 'Live';
	readonly extraAssignments: ReadonlyArray<StudioTrackAssignment>;
	readonly overflowAssignments: ReadonlyArray<StudioTrackAssignment>;
	readonly trackFallback: 'mix';
	/** Audio share with a designated output: screen-share
	 * audio-only track (bus 2, ScreenShareAudio source, no
	 * video track), bypassing routing/master/PTT. */
	readonly publishShareDirect: boolean;
	readonly shareDirectName: string;
	/** Back-compat alias for publishShareDirect. */
	readonly audioShareToFluxer: boolean;
	readonly voiceSend: 'separate';
}

/**
 * Pure publish plan: Voice and Live (Master OUT, other audio)
 * always publish as separate tracks; audio share publishes the
 * designated output as its own screen-share audio-only track
 * bypassing routing/master/PTT. Source
 * trackEnabled, legacy separate/cap/fallback settings and the
 * removed audio-share destination never suppress a track.
 */
export function planStudioTrackPublish(settings: StudioBridgeSettings): StudioTrackPublishPlan {
	const cap = DEFAULT_STUDIO_MAX_TRACKS;
	const outputName = settings.audioShare?.outputName?.trim() ?? '';
	const publishShareDirect = settings.audioShare?.enabled === true && outputName !== '';
	const assignments = (settings.trackAssignments ?? []).filter((a) => a.enabled);
	const extras = assignments.filter((a) => a.bus >= 3);
	const extraSlots = Math.max(0, cap - 2 - (publishShareDirect ? 1 : 0));
	return {
		cap,
		publishVoice: true,
		publishMix: true,
		voiceName: 'Voice',
		mixName: 'Live',
		extraAssignments: extras.slice(0, extraSlots),
		overflowAssignments: extras.slice(extraSlots),
		trackFallback: 'mix',
		publishShareDirect,
		shareDirectName: outputName === '' ? 'オーディオ共有' : `音声共有: ${outputName}`,
		audioShareToFluxer: publishShareDirect,
		voiceSend: 'separate',
	};
}

export interface StudioBridgeHandle {
	stop(): Promise<void>;
	readonly voiceSend: StudioTrackPublishPlan['voiceSend'];
	/**
	 * Resolves true when the first Voice-track PCM frame (bus 0)
	 * actually arrives; false
	 * when the bridge stops first. The lifecycle uses this to
	 * switch the audible send from standard mic to studio voice,
	 * or to keep the standard mic as explicit fallback.
	 */
	readonly firstVoicePcm: Promise<boolean>;
	/**
	 * Apply the effective call mute to the studio voice track.
	 * The track starts muted; the lifecycle unmutes it only after
	 * PCM confirmation and standard-mic removal. The engine
	 * mute gate keeps voice-mic out before the master; PTT gates
	 * the whole Master OUT after the master.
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
	bus: number,
	channels: number,
): Promise<{track: MediaStreamTrack; node: AudioWorkletNode}> {
	await ensureWorklet(context);
	const node = new AudioWorkletNode(context, 'fluxer-studio-pcm', {
		numberOfInputs: 0,
		numberOfOutputs: 1,
		outputChannelCount: [channels],
		processorOptions: {channels},
	});
	const path = studioLatencyPathForBus(bus);
	node.port.onmessage = (event) => recordStudioWorkletStats(path, event.data);
	recordStudioContextLatency(path, context);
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
				note: 'overflow inputs remain audible in the Live bus',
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
	let shareDirect: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let unsubscribe: (() => void) | null = null;
	const publications: Array<LocalTrackPublication> = [];
	const cleanup = async (): Promise<void> => {
		unsubscribe?.();
		unsubscribe = null;
		// Unpublish failures are surfaced, not swallowed: the
		// lifecycle must not publish a replacement bridge while
		// these tracks may still be live (double publish).
		// Successfully unpublished entries are removed so a retry
		// only re-attempts what actually remains.
		const failures: Array<unknown> = [];
		for (const publication of [...publications]) {
			if (publication.track == null) {
				publications.splice(publications.indexOf(publication), 1);
				continue;
			}
			try {
				await participant.unpublishTrack(publication.track);
				publications.splice(publications.indexOf(publication), 1);
			} catch (error) {
				failures.push(error);
			}
		}
		voice?.track.stop();
		mix?.track.stop();
		shareDirect?.track.stop();
		for (const extra of extraTracks.values()) extra.track.stop();
		await context.close().catch(() => undefined);
		if (failures.length > 0) {
			throw new Error(`studio bridge unpublish failed for ${failures.length} track(s)`);
		}
	};
	try {
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		for (const assignment of assignments) {
			if (assignment.bus <= 2 || extraTracks.has(assignment.bus)) continue;
			extraTracks.set(assignment.bus, await createBusTrack(context, assignment.bus, assignment.channels));
		}
		voice = plan.publishVoice ? await createBusTrack(context, 0, 1) : null;
		mix = plan.publishMix ? await createBusTrack(context, 1, 2) : null;
		shareDirect = plan.publishShareDirect ? await createBusTrack(context, 2, 2) : null;
		for (const created of [voice, mix, shareDirect, ...extraTracks.values()]) {
			if (created != null) registerStudioBridgeTrack(created.track);
		}
		const mixNode = mix?.node ?? null;
		const shareDirectNode = shareDirect?.node ?? null;
		const voiceNode = voice?.node ?? null;
		unsubscribe = globalPcm.subscribe((frame) => {
			// Only known buses at the engine rate; anything else is dropped,
			// never folded into Mix (that would contaminate the stereo bus).
			if (frame.sampleRate !== 48000 || frame.samples.length === 0) return;
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs);
			if (
				!firstVoicePcmSeen &&
				frame.bus === 0 && frame.channels === 1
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
			} else if (frame.bus === 2) {
				if (frame.channels === 2) shareDirectNode?.port.postMessage(frame.samples);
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
		if (shareDirect != null) {
			publications.push(
				await participant.publishTrack(shareDirect.track, {
					...buildStudioMixPublishOptions(settings),
					name: plan.shareDirectName,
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
		await cleanup().catch(() => undefined);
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
			if (!firstVoicePcmSeen) resolveFirstVoicePcm(false);
			// Only mark stopped after cleanup actually unpublished:
			// a failed stop stays retryable instead of leaking live
			// tracks the lifecycle believes are gone.
			await cleanup();
			stopped = true;
		},
	};
}
