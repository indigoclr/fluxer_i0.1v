// SPDX-License-Identifier: AGPL-3.0-or-later

import {audioShareTrackName} from '@app/features/voice/components/mixer/AudioShareOutput';
import {
	buildStudioMasterPublishOptions,
	buildStudioMixPublishOptions,
	type StudioMixPublishSettings,
} from '@app/features/voice/utils/AudioPublishOptions';
import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
	studioLatencyPathForBus,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {registerStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import {VOICE_SEND_GATE} from '@app/features/voice/studio/StudioSendPolicy';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';
import {type LocalParticipant, type LocalTrackPublication} from 'livekit-client';

export {isStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';

/**
 * Engine PCM -> LiveKit bridge (renderer side).
 *
 * Main process forwards native-engine PCM frames (bus 1 =
 * Master OUT stereo, bus 2 = direct audio-share, 48 kHz f32)
 * over IPC. Each bus feeds an AudioWorklet ring buffer ->
 * MediaStreamDestination track. Master OUT publishes as ONE
 * stereo track (Microphone source, forceStereo, DTX off, music
 * preset, APM off): there is no Voice/Mix split. The old split
 * published a mono Microphone track plus a stereo
 * ScreenShareAudio track; peers never subscribe ScreenShareAudio
 * outside a watched stream, so the stereo half was inaudible in
 * a plain call and the mono half depended on the mute/unmute
 * handoff. One Microphone-source stereo track is subscribed
 * like any mic and heard exactly once.
 *
 * Gate 0: the standard Fluxer microphone is the only voice
 * send, so this bridge never publishes Master; it exists only
 * for the existing direct audio-share track. From Gate 1 the
 * Master track publishes muted and becomes the audible send
 * only after engine PCM actually arrives (see
 * StudioBridgeLifecycle); if it never does, nothing sends and
 * the state is shown explicitly, with no raw-mic bypass. When
 * no route reaches Master (`masterRouted: false`) the Master
 * track is not published at all; an audio-share-only bridge
 * still publishes its share track. Once active, the Master
 * track is never publication-muted: call mute and PTT both
 * gate the whole Master OUT after the master stage in the
 * engine. The direct share track is exempt from both.
 *
 * The AudioContext must actually be running before anything
 * publishes: PCM receipt alone does not prove the worklet
 * renders, and a suspended context would publish silence as
 * the only send.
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
	/** Legacy fixed-setting mirrors, ignored. */
	readonly publishSeparateTracks?: boolean;
	readonly maxTracks?: number;
	readonly trackFallback?: 'mix' | 'none';
	/**
	 * False when no source route reaches Master: do not publish
	 * the Master track; from Gate 1 the send is unavailable
	 * (explicit no-send, no raw fallback). Absent = routed.
	 */
	readonly masterRouted?: boolean;
	/** Fixed-track capture failure from main, or null. While set
	 * the lifecycle keeps Master inactive (explicit no-send). */
	readonly fixedInputError?: string | null;
	/** Audio share: designated output as screen share without
	 * video, direct, bypassing routing/master/PTT. */
	readonly audioShare?: StudioAudioShareSettings;
	/** Screen-share direct audio is live (unmuted): the audio-share
	 * direct track does not publish alongside it (main suppresses
	 * its PCM, so it would be a silent coexisting track). */
	readonly screenShareAudioDirect?: boolean;
}

export interface StudioTrackPublishPlan {
	/** Publish the one Master OUT stereo track. False only when
	 * nothing is routed to Master. */
	readonly publishMaster: boolean;
	readonly masterName: 'Master';
	/** Audio share with a designated output: screen-share
	 * audio-only track (bus 2, ScreenShareAudio source, no
	 * video track), bypassing routing/master/PTT. Peers present
	 * it as a screen-share tile via its track name marker. */
	readonly publishShareDirect: boolean;
	readonly shareDirectName: string;
	/** Back-compat alias for publishShareDirect. */
	readonly audioShareToFluxer: boolean;
	readonly voiceSend: 'standard' | 'master';
}

/**
 * Pure publish plan. Gate 0 never publishes Master (the
 * standard mic is the foundation send) and only carries the
 * direct audio-share track. From Gate 1, Master OUT publishes
 * as one stereo track unless nothing reaches Master; audio
 * share publishes the designated output as its own
 * screen-share audio-only track bypassing routing/master/PTT.
 */
export function planStudioTrackPublish(
	settings: StudioBridgeSettings,
	gate: number = VOICE_SEND_GATE,
): StudioTrackPublishPlan {
	const publishMaster = gate > 0 && settings.masterRouted !== false;
	const outputName = settings.audioShare?.outputName?.trim() ?? '';
	const publishShareDirect =
		settings.audioShare?.enabled === true &&
		outputName !== '' &&
		settings.screenShareAudioDirect !== true;
	return {
		publishMaster,
		masterName: 'Master',
		publishShareDirect,
		shareDirectName: audioShareTrackName(outputName),
		audioShareToFluxer: publishShareDirect,
		voiceSend: gate > 0 ? 'master' : 'standard',
	};
}

export interface StudioBridgeHandle {
	stop(): Promise<void>;
	readonly voiceSend: StudioTrackPublishPlan['voiceSend'];
	/** False in Gate 0, or when nothing reaches Master. */
	readonly publishMaster: boolean;
	/**
	 * Resolves true when the first Master PCM frame (bus 1)
	 * actually arrives; false when the bridge stops first. The
	 * lifecycle uses this to activate Master as the send, or
	 * stay in explicit unavailable no-send.
	 */
	readonly firstMasterPcm: Promise<boolean>;
	/** Date.now() of the latest Master PCM frame, or 0. The
	 * lifecycle watchdog uses this to show explicit no-send if
	 * PCM stops mid-call instead of leaving a dead Master track
	 * looking live. */
	readonly lastMasterPcmAtMs: () => number;
	/**
	 * Activate/deactivate the Master track as the audible send.
	 * Activation (lifecycle confirmed PCM) enables
	 * + unmutes it regardless of call mute; mute/PTT are
	 * post-master engine gates, never a publication mute.
	 */
	setSendActive(active: boolean): void;
}

const workletReadyByContext = new WeakMap<AudioContext, Promise<void>>();

/**
 * Register the worklet processor exactly once per AudioContext.
 * Registering the same processor name twice on one context
 * throws NotSupportedError (Web Audio spec).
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
	let resolveFirstMasterPcm: (value: boolean) => void = () => undefined;
	const firstMasterPcm = new Promise<boolean>((resolve) => {
		resolveFirstMasterPcm = resolve;
	});
	let firstMasterPcmSeen = false;
	let lastMasterPcmAtMs = 0;
	let master: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let shareDirect: {track: MediaStreamTrack; node: AudioWorkletNode} | null = null;
	let unsubscribe: (() => void) | null = null;
	const publications: Array<LocalTrackPublication> = [];
	const cleanup = async (): Promise<void> => {
		unsubscribe?.();
		unsubscribe = null;
		// Unpublish failures are surfaced, not swallowed: the
		// lifecycle must not publish a replacement bridge while
		// these tracks may still be live (double publish).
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
		master?.track.stop();
		shareDirect?.track.stop();
		await context.close().catch(() => undefined);
		if (failures.length > 0) {
			throw new Error(`studio bridge unpublish failed for ${failures.length} track(s)`);
		}
	};
	try {
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		if (context.state !== 'running') {
			// A suspended context renders silence: publishing now
			// would claim the send with a dead track. Fail so the
			// lifecycle keeps the standard Gate 0 send (or shows
			// unavailable from Gate 1) and retries the share.
			throw new Error(`studio AudioContext not running (${context.state})`);
		}
		master = plan.publishMaster ? await createBusTrack(context, 1, 2) : null;
		shareDirect = plan.publishShareDirect ? await createBusTrack(context, 2, 2) : null;
		for (const created of [master, shareDirect]) {
			if (created != null) registerStudioBridgeTrack(created.track);
		}
		const masterNode = master?.node ?? null;
		const shareDirectNode = shareDirect?.node ?? null;
		unsubscribe = globalPcm.subscribe((frame) => {
			if (frame.sampleRate !== 48000 || frame.samples.length === 0) return;
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs);
			if (frame.bus === 1 && frame.channels === 2) {
				lastMasterPcmAtMs = Date.now();
				if (!firstMasterPcmSeen) {
					firstMasterPcmSeen = true;
					resolveFirstMasterPcm(true);
				}
			}
			if (frame.bus === 1) {
				if (frame.channels === 2) masterNode?.port.postMessage(frame.samples);
			} else if (frame.bus === 2) {
				if (frame.channels === 2) shareDirectNode?.port.postMessage(frame.samples);
			}
			// Bus 0 (legacy Voice mono fold) is dropped, never folded in.
		});
		if (master != null) {
			try {
				master.track.contentHint = 'music';
			} catch {
				// Content hint is advisory only.
			}
			// Starts muted (track disabled + publication muted):
			// nothing sends until the lifecycle confirms PCM.
			master.track.enabled = false;
			const publication = await participant.publishTrack(master.track, {
				...buildStudioMasterPublishOptions(settings),
				name: plan.masterName,
			});
			publications.push(publication);
			await publication.mute().catch(() => undefined);
		}
		if (shareDirect != null) {
			publications.push(
				await participant.publishTrack(shareDirect.track, {
					...buildStudioMixPublishOptions(settings),
					name: plan.shareDirectName,
				}),
			);
		}
	} catch (error) {
		await cleanup().catch(() => undefined);
		throw error;
	}
	let stopped = false;
	return {
		voiceSend: plan.voiceSend,
		publishMaster: plan.publishMaster,
		firstMasterPcm,
		lastMasterPcmAtMs: () => lastMasterPcmAtMs,
		setSendActive(active: boolean): void {
			if (master == null || stopped) return;
			master.track.enabled = active;
			const publication = publications.find(
				(pub) => pub.track?.mediaStreamTrack === master?.track,
			);
			if (publication != null) {
				void (active ? publication.unmute() : publication.mute()).catch(() => undefined);
			}
		},
		async stop(): Promise<void> {
			if (stopped) return;
			if (!firstMasterPcmSeen) resolveFirstMasterPcm(false);
			await cleanup();
			stopped = true;
		},
	};
}
