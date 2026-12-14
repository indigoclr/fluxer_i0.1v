// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Local-monitor destination playback (engine bus 254) and
 * Discord Bot receive playback (bus 252, decoded in main).
 *
 * The mixer graph always computed the local-monitor destination
 * sum, but nothing emitted or played it: input-monitor (I) routes
 * and monitor-bus assignments were silent. The engine now emits
 * bus 254 while a local-monitor route is enabled and audio
 * activity is live; main forwards it here and this player renders
 * it on the selected standard output device.
 *
 * Lazy by design: subscribing costs nothing, the AudioContext is
 * created on the first frame (which implies the user routed
 * something to local-monitor), and it is released after frames
 * stop. A suspended context (autoplay policy) retries on the
 * next user gesture instead of claiming to play.
 */

export const LOCAL_MONITOR_BUS = 254;
/** Discord Bot receive playback (decoded peer audio from main). */
export const DISCORD_RECEIVE_BUS = 252;

interface StudioPcmFrame {
	bus: number;
	channels: number;
	sampleRate: number;
	samples: Float32Array;
}

const WORKLET_SOURCE = `
class LocalMonitorProcessor extends AudioWorkletProcessor {
	constructor() { super(); this.capacity = 3840 * 2; this.maxStanding = 1920 * 2; this.targetStanding = 960 * 2; this.ring = new Float32Array(this.capacity); this.write = 0; this.read = 0; this.available = 0;
		this.port.onmessage = (e) => { const s = e.data; const usable = s.length - (s.length % 2);
			for (let i = 0; i < usable; i++) { if (this.available >= this.capacity) { this.read = (this.read + 2) % this.capacity; this.available -= 2; }
				this.ring[this.write] = s[i]; this.write = (this.write + 1) % this.capacity; this.available++; }
			if (this.available > this.maxStanding) { const drop = this.available - this.targetStanding; this.read = (this.read + drop) % this.capacity; this.available = this.targetStanding; } }; }
	process(_i, outputs) { const out = outputs[0]; const frames = out[0].length;
		for (let f = 0; f < frames; f++) { if (this.available >= 2) { for (let ch = 0; ch < out.length; ch++) out[ch][f] = this.ring[(this.read + Math.min(ch, 1)) % this.capacity];
			this.read = (this.read + 2) % this.capacity; this.available -= 2; } else { for (let ch = 0; ch < out.length; ch++) out[ch][f] = 0; } }
		return true; }
}
registerProcessor('fluxer-local-monitor', LocalMonitorProcessor);
`;

interface Player {
	context: AudioContext;
	node: AudioWorkletNode;
	element: HTMLAudioElement | null;
	elementDestination: MediaStreamAudioDestinationNode | null;
	lastFrameAt: number;
	stopTimer: ReturnType<typeof setInterval>;
}

let subscribed = false;
/** One player per bus: local-monitor (254) and Discord receive
 * (252) sum at the OS output instead of interleaving frames
 * into one ring (which would time-multiplex the two). */
interface BusPlayer {
	player: Player | null;
	starting: Promise<void> | null;
	pendingFrames: Array<Float32Array>;
}
const busPlayers = new Map<number, BusPlayer>();
function busState(bus: number): BusPlayer {
	let state = busPlayers.get(bus);
	if (state == null) {
		state = {player: null, starting: null, pendingFrames: []};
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

async function startPlayer(bus: number): Promise<void> {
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
		});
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
				node.connect(elementDestination);
				await element.play();
				routed = true;
			}
		}
		if (!routed) node.connect(context.destination);
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		const current: Player = {
			context,
			node,
			element,
			elementDestination,
			lastFrameAt: Date.now(),
			stopTimer: setInterval(() => {
				if (Date.now() - current.lastFrameAt > 3000) stopPlayer(bus);
			}, 1000),
		};
		const state = busState(bus);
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
	const current = state.player;
	state.player = null;
	if (current == null) return;
	clearInterval(current.stopTimer);
	current.node.disconnect();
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

/** Idempotent: subscribe to bus 254 and play it when it arrives. */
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
			if (
				(frame.bus !== LOCAL_MONITOR_BUS && frame.bus !== DISCORD_RECEIVE_BUS) ||
				frame.channels !== 2 ||
				frame.sampleRate !== 48000
			) {
				return;
			}
			const state = busState(frame.bus);
			if (state.player != null) {
				state.player.lastFrameAt = Date.now();
				state.player.node.port.postMessage(frame.samples);
				return;
			}
			// Keep only the newest frames while the context starts
			// (bounded standing latency, same policy as the bridge).
			state.pendingFrames.push(frame.samples);
			if (state.pendingFrames.length > 6) state.pendingFrames = state.pendingFrames.slice(-6);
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
