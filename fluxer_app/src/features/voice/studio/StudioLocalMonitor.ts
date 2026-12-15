// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Local Monitor playback and Discord Bot receive playback
 * (bus 252, decoded in main).
 *
 * There is no Monitor cue mix or bus: Monitor listens to
 * Master OUT itself (bus 1, the same signal that is published
 * and sent to Discord). A legacy Monitor route (input-monitor
 * I) is only the playback switch; main flags bus-1 frames with
 * `localMonitor` while that switch is on, and this player
 * renders those flagged frames on the selected standard output
 * device. Unflagged bus-1 frames are publish-only and never
 * start local playback by themselves.
 *
 * Gate 0 does not display or wire the mixer/Monitor surface,
 * so flagged Master OUT frames are ignored even if an old
 * profile has Monitor on; Discord receive (bus 252) remains.
 * Lazy by design: subscribing costs nothing, the AudioContext is
 * created on the first played frame, and it is released after
 * frames stop.
 * A suspended context (autoplay policy) retries on the next
 * user gesture instead of claiming to play.
 */

import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {isStudioMixerUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {boostedVoiceVolumePercentToTrackVolume} from '@app/features/voice/utils/VoiceVolumeUtils';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';

/** Master OUT bus: local Monitor playback listens to it itself. */
export const MASTER_OUT_BUS = 1;
/** Discord Bot receive playback (decoded peer audio from main). */
export const DISCORD_RECEIVE_BUS = 252;
/** Jitter prebuffer for Discord receive. 60 ms proved too shallow
 * on the real path (main-process tick + IPC + renderer main
 * thread all sit between the network and this ring): one stall
 * drained it and, with input then arriving at exactly realtime
 * rate, standing fill never recovered, so receive stayed
 * severely choppy while send was smooth. 120 ms absorbs those
 * stalls; the added latency is the stability-first trade. */
export const DISCORD_RECEIVE_JITTER_MS = 120;

interface StudioPcmFrame {
	bus: number;
	channels: number;
	sampleRate: number;
	samples: Float32Array;
	sentAtMs?: number;
	/** Bus-1 only: a Monitor switch route is on, play locally. */
	localMonitor?: boolean;
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-local-monitor',
	defaultChannels: 2,
	duplicateLastChannel: true,
});

interface Player {
	/** Standard playback device this player renders on. */
	sinkId: string;
	context: AudioContext;
	node: AudioWorkletNode;
	/** Standard output volume + speaker-mute (deafen) gain: Discord
	 * receive and Monitor follow the same controls as Fluxer
	 * receive, so the displayed volume/deafen state is real. */
	outputGain: GainNode;
	element: HTMLAudioElement | null;
	elementDestination: MediaStreamAudioDestinationNode | null;
	lastFrameAt: number;
	stopTimer: ReturnType<typeof setInterval>;
}

let subscribed = false;
/** One player per bus: Master OUT local playback (1, flagged
 * frames only) and Discord receive (252) sum at the OS output
 * instead of interleaving frames into one ring (which would
 * time-multiplex the two). */
interface BusPlayer {
	player: Player | null;
	starting: Promise<void> | null;
	pendingFrames: Array<Float32Array>;
	/** Bumped by stopPlayer: a startPlayer still in flight when
	 * the player is stopped (mic test suppressing Monitor, sink
	 * switch, idle release) must not resurrect a ringing player
	 * or flush its queued frames afterwards. */
	generation: number;
}
const busPlayers = new Map<number, BusPlayer>();
function busState(bus: number): BusPlayer {
	let state = busPlayers.get(bus);
	if (state == null) {
		state = {player: null, starting: null, pendingFrames: [], generation: 0};
		busPlayers.set(bus, state);
	}
	return state;
}

async function selectedOutputDeviceId(): Promise<string> {
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		const id = VoiceSettings.getOutputDeviceId();
		return id === 'default' ? '' : id;
	} catch {
		return '';
	}
}

/** Gain for local playback: standard output volume, zero while
 * speaker-muted (deafened). Same conversion as Fluxer receive /
 * mic-test return (boostedVoiceVolumePercentToTrackVolume). */
export function localPlaybackGain(outputVolumePercent: number, deafened: boolean): number {
	return deafened ? 0 : boostedVoiceVolumePercentToTrackVolume(outputVolumePercent);
}

/** Every deafen source that silences local playback (Discord
 * receive, Monitor, mic-test return): Fluxer self/server deafen
 * and the Discord Bot's self/server deafen. The displayed
 * deafen state in either voice surface must be the effective
 * state here; previously only Fluxer self-deafen was wired, so
 * a Discord server-deafen (or Fluxer server-deafen) left
 * Discord receive and Monitor audible. */
export interface LocalDeafenState {
	fluxerSelfDeaf: boolean;
	fluxerServerDeaf: boolean;
	discordSelfDeaf: boolean;
	discordServerDeaf: boolean;
}

export function isLocalPlaybackDeafened(state: LocalDeafenState): boolean {
	return (
		state.fluxerSelfDeaf ||
		state.fluxerServerDeaf ||
		state.discordSelfDeaf ||
		state.discordServerDeaf
	);
}

/** Last known Discord Bot deafen state: a transient IPC failure
 * must not un-deafen playback the Bot still reports deafened. */
let lastDiscordDeafened = false;

async function discordBotDeafened(): Promise<boolean> {
	try {
		const api = (
			window as unknown as {
				fluxerStudio?: {
					discordState?: () => Promise<{botSelfDeaf?: boolean; botServerDeaf?: boolean}>;
				};
			}
		).fluxerStudio;
		if (api?.discordState == null) return lastDiscordDeafened;
		const state = await api.discordState();
		lastDiscordDeafened = state.botSelfDeaf === true || state.botServerDeaf === true;
		return lastDiscordDeafened;
	} catch {
		return lastDiscordDeafened;
	}
}

/** Effective deafen for every local playback path. */
export async function currentLocalPlaybackDeafened(): Promise<boolean> {
	try {
		const [{getEffectiveAudioState}, discordDeafened] = await Promise.all([
			import('@app/features/voice/engine/VoiceEffectiveAudioState'),
			discordBotDeafened(),
		]);
		const fluxer = getEffectiveAudioState();
		return isLocalPlaybackDeafened({
			fluxerSelfDeaf: fluxer.selfDeaf,
			fluxerServerDeaf: fluxer.serverDeaf,
			discordSelfDeaf: discordDeafened,
			discordServerDeaf: false,
		});
	} catch {
		return lastDiscordDeafened;
	}
}

async function currentLocalPlaybackGain(): Promise<number> {
	try {
		const [{default: VoiceSettings}, deafened] = await Promise.all([
			import('@app/features/voice/state/VoiceSettings'),
			currentLocalPlaybackDeafened(),
		]);
		return localPlaybackGain(VoiceSettings.getOutputVolume(), deafened);
	} catch {
		return lastDiscordDeafened ? 0 : 1;
	}
}

/** Mic-test return and Monitor both play Master OUT itself:
 * while the mic test runs, Monitor frames are dropped (and any
 * ringing Monitor player stopped) so the same signal is never
 * heard twice at two delays. Reference-counted: overlapping
 * mic-test monitors (settings + call surfaces) must not
 * re-enable Monitor when only one of them stops. */
let micTestMonitorCount = 0;

export function setMicTestMonitorActive(active: boolean): void {
	const wasActive = micTestMonitorCount > 0;
	micTestMonitorCount = Math.max(0, micTestMonitorCount + (active ? 1 : -1));
	if (!wasActive && micTestMonitorCount > 0) stopPlayer(MASTER_OUT_BUS);
}

export function isMicTestMonitorActive(): boolean {
	return micTestMonitorCount > 0;
}

async function startPlayer(bus: number): Promise<void> {
	const generation = busState(bus).generation;
	const sinkId = await selectedOutputDeviceId();
	const context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'});
	let element: HTMLAudioElement | null = null;
	let elementDestination: MediaStreamAudioDestinationNode | null = null;
	try {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		const node = new AudioWorkletNode(context, 'fluxer-local-monitor', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
			// Discord receive is network/main/IPC-paced 20 ms chunks:
			// the jitter prebuffer keeps the ring from underrunning
			// at every chunk boundary and through main/renderer
			// stalls. Local monitor is engine-paced 5 ms frames and
			// keeps the low-latency default.
			processorOptions: {
				channels: 2,
				jitterBufferMs: bus === DISCORD_RECEIVE_BUS ? DISCORD_RECEIVE_JITTER_MS : 0,
			},
		});
		const outputGain = context.createGain();
		outputGain.gain.value = await currentLocalPlaybackGain();
		node.connect(outputGain);
		const path = bus === DISCORD_RECEIVE_BUS ? 'discord-receive' : 'local-monitor';
		node.port.onmessage = (event) => recordStudioWorkletStats(path, event.data);
		recordStudioContextLatency(path, context);
		let routed = false;
		if (sinkId !== '') {
			const sinkable = context as AudioContext & {setSinkId?: (id: string) => Promise<void>};
			if (typeof sinkable.setSinkId === 'function') {
				try {
					await sinkable.setSinkId(sinkId);
					routed = true;
				} catch {
					routed = false;
				}
			}
			if (!routed) {
				elementDestination = context.createMediaStreamDestination();
				elementDestination.channelCount = 2;
				elementDestination.channelCountMode = 'explicit';
				elementDestination.channelInterpretation = 'speakers';
				element = new Audio();
				element.autoplay = true;
				element.muted = false;
				element.volume = 1;
				element.srcObject = elementDestination.stream;
				if (typeof element.setSinkId !== 'function') throw new Error('setSinkId unavailable');
				await element.setSinkId(sinkId);
				outputGain.connect(elementDestination);
				await element.play();
				routed = true;
			}
		}
		if (!routed) outputGain.connect(context.destination);
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		const current: Player = {
			sinkId,
			context,
			node,
			outputGain,
			element,
			elementDestination,
			lastFrameAt: Date.now(),
			stopTimer: setInterval(() => {
				// Follow the standard playback device: if the user
				// switches output while receiving/monitoring, drop
				// this player so the next frame restarts on the new
				// device instead of staying on the old one.
				void selectedOutputDeviceId().then((nextSinkId) => {
					if (busState(bus).player === current && nextSinkId !== current.sinkId) {
						stopPlayer(bus);
					}
				}).catch(() => undefined);
				// Output volume / deafen changes apply within
				// 250 ms, without restarting the player (a deafen
				// must silence the ring promptly, not after 1 s).
				void currentLocalPlaybackGain().then((gain) => {
					if (busState(bus).player === current) current.outputGain.gain.value = gain;
				}).catch(() => undefined);
				// Discord receive pauses between utterances: tearing
				// the context/worklet down after 3 s of silence made
				// every later utterance pay context creation (a
				// renderer stall) plus a cold prebuffer. Keep the
				// receive player warm for 30 s; local monitor keeps
				// the short release.
				const idleLimitMs = bus === DISCORD_RECEIVE_BUS ? 30_000 : 3000;
				if (Date.now() - current.lastFrameAt > idleLimitMs) stopPlayer(bus);
			}, 250),
		};
		const state = busState(bus);
		if (state.generation !== generation) {
			// Stopped while starting (mic-test suppression, sink
			// switch, idle release): do not resurrect the player
			// or flush queued frames into a second playback.
			clearInterval(current.stopTimer);
			current.node.disconnect();
			current.outputGain.disconnect();
			element?.pause();
			if (element != null) element.srcObject = null;
			elementDestination?.stream.getTracks().forEach((track) => track.stop());
			await context.close().catch(() => undefined);
			return;
		}
		state.player = current;
		for (const frame of state.pendingFrames) node.port.postMessage(frame);
		state.pendingFrames = [];
		if (context.state !== 'running') {
			// Autoplay policy: retry resume on the next gesture
			// rather than silently holding a dead context.
			const retry = (): void => {
				void context.resume().catch(() => undefined);
			};
			window.addEventListener('pointerdown', retry, {once: true});
			window.addEventListener('keydown', retry, {once: true});
		}
	} catch (error) {
		console.warn('[studio] local-monitor playback failed to start', error);
		element?.pause();
		if (element != null) element.srcObject = null;
		elementDestination?.stream.getTracks().forEach((track) => track.stop());
		await context.close().catch(() => undefined);
		busState(bus).pendingFrames = [];
	}
}

function stopPlayer(bus: number): void {
	const state = busState(bus);
	// Invalidate any in-flight start and drop queued frames:
	// neither may sound after the stop.
	state.generation += 1;
	state.pendingFrames = [];
	const current = state.player;
	state.player = null;
	if (current == null) return;
	clearInterval(current.stopTimer);
	current.node.disconnect();
	current.outputGain.disconnect();
	if (current.element != null) {
		current.element.pause();
		current.element.srcObject = null;
	}
	if (current.elementDestination != null) {
		current.elementDestination.disconnect();
		current.elementDestination.stream.getTracks().forEach((track) => track.stop());
	}
	void current.context.close().catch(() => undefined);
}

/** Idempotent: subscribe for Discord receive and, from Gate 1, Monitor. */
export function ensureStudioLocalMonitor(): void {
	if (subscribed) return;
	try {
		const globalPcm = (
			window as unknown as {
				fluxerStudioPcm?: {subscribe(callback: (frame: StudioPcmFrame) => void): () => void};
			}
		).fluxerStudioPcm;
		if (globalPcm == null) return;
		subscribed = true;
		globalPcm.subscribe((frame) => {
			const isMonitorFrame =
				!isMicTestMonitorActive() &&
				isStudioMixerUiVisible() &&
				frame.bus === MASTER_OUT_BUS &&
				frame.localMonitor === true;
			if (
				(!isMonitorFrame && frame.bus !== DISCORD_RECEIVE_BUS) ||
				frame.channels !== 2 ||
				frame.sampleRate !== 48000
			) {
				return;
			}
			recordStudioPcmReceipt(
				frame.bus,
				frame.sentAtMs,
				Date.now(),
				isMonitorFrame ? 'local-monitor' : undefined,
			);
			const state = busState(frame.bus);
			if (state.player != null) {
				// A context suspended by autoplay policy must not
				// stay silent forever: retry resume on live frames
				// (Discord receive arrives outside any gesture).
				if (state.player.context.state === 'suspended') {
					void state.player.context.resume().catch(() => undefined);
				}
				state.player.lastFrameAt = Date.now();
				state.player.node.port.postMessage(frame.samples);
				return;
			}
			// Keep only the newest frames while the context starts
			// (bounded standing latency, same policy as the bridge).
			state.pendingFrames.push(frame.samples);
			if (state.pendingFrames.length > 12) state.pendingFrames = state.pendingFrames.slice(-12);
			if (state.starting == null) {
				state.starting = startPlayer(frame.bus).finally(() => {
					state.starting = null;
				});
			}
		});
	} catch {
		// Desktop bridge absent (web): nothing to play.
	}
}
