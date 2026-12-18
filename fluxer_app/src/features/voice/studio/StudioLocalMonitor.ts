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
	claimStudioWorkletPath,
	recordStudioWorkletStats,
	releaseStudioWorkletPath,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {
	evaluateStudioAudioContextProof,
	STUDIO_PCM_SAMPLE_RATE,
	StudioPcmContentMeter,
	studioPcmFirstZeroHop,
	type StudioPcmContentCounters,
} from '@app/features/voice/studio/StudioPcmContent';
import {isStudioMixerUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {resolveStoredOutputSinkId, routeOutputToSink} from '@app/features/voice/utils/OutputSinkRouting';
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
/** Standing jitter prebuffer for Master OUT local Monitor.
 * Engine-paced 5 ms IPC frames still cross the renderer main
 * thread: a zero-standing ring underruns on any stall past
 * the frame phase and never rebuilds fill at realtime input
 * rate (perpetual choppiness, same defect class as Discord
 * receive). 40 ms absorbs main-thread/IPC stalls. */
export const LOCAL_MONITOR_JITTER_MS = 40;

/** Discord receive playback proof report to main: cumulative
 * 20 ms frames posted to the worklet sink, AudioContext state,
 * and start failures. Main claims 'proven' only from this —
 * PCM arriving over IPC is not playback. Reports are throttled
 * (frames arrive every 20 ms; proof needs ~2/s) except errors
 * and state changes, which report immediately. */
export const DISCORD_RECEIVE_REPORT_INTERVAL_MS = 500;
export function discordReceiveReportDue(
	lastReportAtMs: number,
	nowMs: number,
	force: boolean,
): boolean {
	return force || nowMs - lastReportAtMs >= DISCORD_RECEIVE_REPORT_INTERVAL_MS;
}
let discordReceiveSinkFrames = 0;
/** Cumulative Discord-receive drop/underrun evidence for main:
 * pending-chunk drops while the player starts/stops, and
 * worklet underrun sample-frames / prebuffer re-primes summed
 * from the worklet's per-report deltas (a restarted player
 * resets its own totals; these never go backwards). */
let discordReceivePendingDroppedFrames = 0;
let discordReceiveWorkletUnderrunFrames = 0;
let discordReceiveWorkletReprimes = 0;
let discordReceiveWorkletOverflowFrames = 0;
let discordReceiveWorkletTrimmedFrames = 0;
let discordReceiveWorkletNonFiniteSamples = 0;
export function discordReceivePendingDroppedFrameCount(): number {
	return discordReceivePendingDroppedFrames;
}
export function discordReceiveWorkletUnderrunFrameCount(): number {
	return discordReceiveWorkletUnderrunFrames;
}
export function discordReceiveWorkletReprimeCount(): number {
	return discordReceiveWorkletReprimes;
}
export function discordReceiveWorkletOverflowFrameCount(): number {
	return discordReceiveWorkletOverflowFrames;
}
export function discordReceiveWorkletTrimmedFrameCount(): number {
	return discordReceiveWorkletTrimmedFrames;
}
export function discordReceiveWorkletNonFiniteSampleCount(): number {
	return discordReceiveWorkletNonFiniteSamples;
}

/**
 * Fold one Discord-receive worklet stats report into the
 * cumulative counters reported to main. Per-report deltas are
 * summed (player totals reset on restart; these never go
 * backwards). Every ring discard hop the worklet counts —
 * underrun, reprime, capacity overflow, standing trim,
 * non-finite input — reaches main; overflow/trim/non-finite
 * used to stop at the renderer, so main's receive state
 * could not name a ring that was discarding timeline.
 * Invalid/negative deltas are ignored, never subtracted.
 */
export function accumulateDiscordReceiveWorkletStats(stats: unknown): void {
	if (stats == null || typeof stats !== 'object') return;
	const record = stats as Record<string, unknown>;
	const add = (key: string, apply: (delta: number) => void): void => {
		const value = record[key];
		if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
			apply(Math.floor(value));
		}
	};
	add('underrunFramesDelta', (delta) => { discordReceiveWorkletUnderrunFrames += delta; });
	add('reprimesDelta', (delta) => { discordReceiveWorkletReprimes += delta; });
	add('overflowFramesDelta', (delta) => { discordReceiveWorkletOverflowFrames += delta; });
	add('trimmedFramesDelta', (delta) => { discordReceiveWorkletTrimmedFrames += delta; });
	add('nonFiniteSamplesDelta', (delta) => { discordReceiveWorkletNonFiniteSamples += delta; });
}

/** Pending-chunk cap while a player context starts. */
export const STUDIO_PENDING_FRAME_CAP = 12;

/**
 * Append one chunk to the pending queue, keeping only the
 * newest `cap` chunks. Dropped chunks count as 20 ms frames
 * (a catch-up chunk holds several), so pending loss while the
 * context starts is a number, not a silent slice.
 */
export function appendPendingFrame(
	pending: Array<Float32Array>,
	frame: Float32Array,
	cap: number = STUDIO_PENDING_FRAME_CAP,
): {pending: Array<Float32Array>; droppedFrames: number; droppedChunks: number} {
	const next = [...pending, frame];
	if (next.length <= cap) return {pending: next, droppedFrames: 0, droppedChunks: 0};
	const dropped = next.slice(0, next.length - cap);
	let droppedFrames = 0;
	for (const chunk of dropped) {
		droppedFrames += Math.max(1, Math.round(chunk.length / 2 / 960));
	}
	return {pending: next.slice(next.length - cap), droppedFrames, droppedChunks: dropped.length};
}
/**
 * Per-bus player hop counters (H-7/D-2), all chunk-unit
 * (droppedByReason included; 20ms-frame loss lives in the
 * separate discordReceivePendingDroppedFrames): subscriber ->
 * accepted -> consumed (posted to the worklet) -> worklet
 * drawn -> rendered output, drops by reason. Discord receive
 * used to count only sink posts and ring discards, so "PCM
 * arrives, nothing sounds" could not name whether the
 * subscriber, the player, the ring or the output was the
 * first zero. Worklet totals reset per player; cumulative
 * here never goes backwards (a total below the last seen is
 * a restarted player, counted from zero).
 */
export interface StudioPlayerBusDiagnostics {
	readonly subscriberFrames: number;
	readonly acceptedFrames: number;
	readonly consumedFrames: number;
	readonly droppedByReason: Readonly<Record<string, number>>;
	readonly workletProcessFrames: number;
	readonly workletDrawnFrames: number;
	readonly workletDrawnNonSilentFrames: number;
	readonly workletRenderedFrames: number;
	readonly workletRenderedNonSilentFrames: number;
	readonly workletReports: number;
	/** First zero hop ('subscriber' = nothing arrived);
	 * null only when every applicable hop moved. */
	readonly firstZeroHop: string | null;
	readonly playerPresent: boolean;
	readonly contextState: string | null;
	readonly startFailures: number;
	readonly noPlaybackRestarts: number;
	readonly lastFrameAtMs: number;
	/** Full content meter (rate windows / seq / gap change
	 * points), as on the publish buses: selected fields alone
	 * could not name a receive jitter/rate failure. */
	readonly pcmContent: StudioPcmContentCounters;
}
interface PlayerHops {
	subscriberFrames: number;
	acceptedFrames: number;
	consumedFrames: number;
	droppedByReason: Record<string, number>;
	cumulative: Record<string, number>;
	lastTotals: Record<string, number>;
	workletReports: number;
	noPlaybackRestarts: number;
	lastFrameAtMs: number;
}
const playerHops = new Map<number, PlayerHops>();
function hopsFor(bus: number): PlayerHops {
	let hops = playerHops.get(bus);
	if (hops == null) {
		hops = {
			subscriberFrames: 0, acceptedFrames: 0, consumedFrames: 0,
			droppedByReason: {}, cumulative: {}, lastTotals: {},
			workletReports: 0, noPlaybackRestarts: 0, lastFrameAtMs: 0,
		};
		playerHops.set(bus, hops);
	}
	return hops;
}
function dropPlayerBus(bus: number, reason: string, count = 1): void {
	const hops = hopsFor(bus);
	hops.droppedByReason[reason] = (hops.droppedByReason[reason] ?? 0) + count;
}
const WORKLET_TOTAL_KEYS = [
	'processFrames', 'drawnFrames', 'drawnNonSilentFrames',
	'renderedFrames', 'renderedNonSilentFrames',
] as const;
export function accumulateStudioPlayerWorkletStats(bus: number, stats: unknown): void {
	if (stats == null || typeof stats !== 'object') return;
	const record = stats as Record<string, unknown>;
	const hops = hopsFor(bus);
	let saw = false;
	for (const key of WORKLET_TOTAL_KEYS) {
		const value = record[key];
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
		saw = true;
		const total = Math.floor(value);
		const last = hops.lastTotals[key] ?? 0;
		hops.cumulative[key] = (hops.cumulative[key] ?? 0) + (total >= last ? total - last : total);
		hops.lastTotals[key] = total;
	}
	if (saw) hops.workletReports += 1;
}

/** Non-silent sink audio posted this long with the ring never
 * drawn is explicit no-playback: restart the player instead
 * of holding a running-but-silent context for the call. */
export const DISCORD_RECEIVE_NO_PLAYBACK_MS = 2_000;
export const DISCORD_RECEIVE_NO_PLAYBACK_MIN_SINK_FRAMES = 25;
export const DISCORD_RECEIVE_NO_PLAYBACK_RESTART_MIN_INTERVAL_MS = 5_000;
/** Pure no-playback verdict, exported for tests. */
export function evaluateDiscordReceiveNoPlayback(input: {
	readonly contextState: string | null;
	readonly episodeAgeMs: number;
	readonly sinkFramesInEpisode: number;
	readonly drawnFramesInEpisode: number;
	readonly msSinceLastRestart: number | null;
}): boolean {
	return (
		input.contextState === 'running' &&
		input.episodeAgeMs >= DISCORD_RECEIVE_NO_PLAYBACK_MS &&
		input.sinkFramesInEpisode >= DISCORD_RECEIVE_NO_PLAYBACK_MIN_SINK_FRAMES &&
		input.drawnFramesInEpisode <= 0 &&
		(input.msSinceLastRestart == null ||
			input.msSinceLastRestart >= DISCORD_RECEIVE_NO_PLAYBACK_RESTART_MIN_INTERVAL_MS)
	);
}
let discordNoPlaybackLastRestartAtMs = 0;

export function getStudioLocalPlayerDiagnostics(): {
	readonly bus1: StudioPlayerBusDiagnostics;
	readonly bus252: StudioPlayerBusDiagnostics;
	readonly discordReceiveSinkFrames: number;
	readonly discordReceivePendingDroppedFrames: number;
} {
	const snapshot = (bus: number): StudioPlayerBusDiagnostics => {
		const hops = hopsFor(bus);
		const state = busState(bus);
		const drawn = hops.cumulative.drawnFrames ?? 0;
		const renderedNonSilent = hops.cumulative.renderedNonSilentFrames ?? 0;
		return {
			subscriberFrames: hops.subscriberFrames,
			acceptedFrames: hops.acceptedFrames,
			consumedFrames: hops.consumedFrames,
			droppedByReason: {...hops.droppedByReason},
			workletProcessFrames: hops.cumulative.processFrames ?? 0,
			workletDrawnFrames: drawn,
			workletDrawnNonSilentFrames: hops.cumulative.drawnNonSilentFrames ?? 0,
			workletRenderedFrames: hops.cumulative.renderedFrames ?? 0,
			workletRenderedNonSilentFrames: renderedNonSilent,
			workletReports: hops.workletReports,
			firstZeroHop: studioPcmFirstZeroHop({
				subscriberFrames: hops.subscriberFrames,
				acceptedFrames: hops.acceptedFrames,
				consumedFrames: hops.consumedFrames,
				drawnFrames: hops.workletReports > 0 ? drawn : null,
				renderedNonSilentFrames: hops.workletReports > 0 ? renderedNonSilent : null,
				nonSilentAccepted: state.meter.snapshot().nonSilentFrames > 0,
				expected: state.player != null,
			}),
			playerPresent: state.player != null,
			contextState: state.player?.context.state ?? null,
			startFailures: state.startFailures,
			noPlaybackRestarts: hops.noPlaybackRestarts,
			lastFrameAtMs: hops.lastFrameAtMs,
			pcmContent: state.meter.snapshot(),
		};
	};
	return {
		bus1: snapshot(MASTER_OUT_BUS),
		bus252: snapshot(DISCORD_RECEIVE_BUS),
		discordReceiveSinkFrames,
		discordReceivePendingDroppedFrames,
	};
}

let discordReceiveLastReportAtMs = 0;
let discordReceiveLastContextState: string | null = null;
function reportDiscordReceivePlayback(
	contextState: string | null,
	error: string | null,
	force = false,
): void {
	const nowMs = Date.now();
	const stateChanged = contextState !== discordReceiveLastContextState;
	if (!discordReceiveReportDue(discordReceiveLastReportAtMs, nowMs, force || error != null || stateChanged)) {
		return;
	}
	discordReceiveLastReportAtMs = nowMs;
	discordReceiveLastContextState = contextState;
	try {
		const api = (
			window as unknown as {
				fluxerStudio?: {discordReceivePlaybackReport?: (report: unknown) => void};
			}
		).fluxerStudio;
		const receive = busState(DISCORD_RECEIVE_BUS);
		const content = receive.meter.snapshot();
		api?.discordReceivePlaybackReport?.({
			frames: discordReceiveSinkFrames,
			contextState,
			error,
			contextSampleRate:
				receive.player?.context.sampleRate ?? receive.lastContextSampleRate,
			pcmRateHz: content.measuredRateHz,
			pcmRateValid: content.rateValid,
			pcmFrames: content.frames,
			pcmSilentFrames: content.silentFrames,
			pcmNonFiniteSamples: content.nonFiniteSamples,
			startFailures: receive.startFailures,
			pendingDroppedFrames: discordReceivePendingDroppedFrames,
			workletUnderrunFrames: discordReceiveWorkletUnderrunFrames,
			workletReprimes: discordReceiveWorkletReprimes,
			workletOverflowFrames: discordReceiveWorkletOverflowFrames,
			workletTrimmedFrames: discordReceiveWorkletTrimmedFrames,
			workletNonFiniteSamples: discordReceiveWorkletNonFiniteSamples,
			// Subscriber/player/output hops (main may ignore
			// unknown fields; the debug popup reads them here).
			playerHops: getStudioLocalPlayerDiagnostics().bus252,
		});
	} catch {
		// Bridge absent (web): main keeps proof unproven, honestly.
	}
}
/**
 * Count one chunk posted to the Discord receive worklet sink.
 * All-zero chunks (main's silence keepalive between utterances,
 * PLC silence tail) do not count: they keep the ring primed
 * but must not prove playback of speech that never arrived.
 * They still trigger the throttled report so drop/underrun
 * counters reach main during silence.
 */
export function noteDiscordReceiveSinkChunk(samples: Float32Array, contextState: string): void {
	if (samples.some((sample) => sample !== 0)) {
		// Interleaved stereo: 960 samples/channel = one 20 ms frame.
		discordReceiveSinkFrames += Math.max(1, Math.round(samples.length / 2 / 960));
	}
	reportDiscordReceivePlayback(contextState, null);
}
export function discordReceiveSinkFrameCount(): number {
	return discordReceiveSinkFrames;
}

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
	/** Effective sink this player renders on ('' = default
	 * route, including a stale selection's fallback). */
	sinkId: string;
	/** Effective sink resolved from the stored selection at
	 * start, before any missing-device fallback. While it
	 * differs from sinkId the device vanished mid-start and
	 * playback is on the default route; the poll must not
	 * restart-flap against the still-listed device, but once
	 * enumeration agrees it is gone (next resolves to '') the
	 * request is dropped so a later reconnect restarts onto
	 * the stored device by itself. */
	requestedSinkId: string;
	context: AudioContext;
	node: AudioWorkletNode;
	workletPath: string;
	workletToken: object;
	/** Standard output volume + speaker-mute (deafen) gain: Discord
	 * receive and Monitor follow the same controls as Fluxer
	 * receive, so the displayed volume/deafen state is real. */
	outputGain: GainNode;
	element: HTMLAudioElement | null;
	elementDestination: MediaStreamAudioDestinationNode | null;
	lastFrameAt: number;
	stopTimer: ReturnType<typeof setInterval>;
	/** Removes the one-shot gesture-resume listeners, if armed. */
	disarmGestureResume: (() => void) | null;
	/** No-playback episode baselines (bus 252). */
	readonly startedAtMs: number;
	readonly episodeSinkBaseline: number;
	readonly episodeDrawnBaseline: number;
}

/** Deadline for worklet registration / context resume during
 * player start (same bound as the publish bridge's worklet
 * deadline). A suspended context's resume() can stay pending
 * forever without a gesture, and a hung addModule never
 * settles: awaiting either unbounded latched `starting`, so no
 * player was ever installed, the gesture retry below was never
 * armed, and Monitor / Discord receive stayed silent while
 * frames were dropped at the pending cap. */
export const STUDIO_LOCAL_MONITOR_START_TIMEOUT_MS = 2_500;

export async function boundLocalMonitorStart<T>(
	promise: Promise<T>,
	label: string,
	timeoutMs: number = STUDIO_LOCAL_MONITOR_START_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`local-monitor ${label} timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}

export interface GestureResumeTarget {
	addEventListener(type: string, listener: () => void, options?: {once?: boolean}): void;
	removeEventListener(type: string, listener: () => void): void;
}

/**
 * Arm a one-shot resume on the next user gesture (either kind).
 * The first gesture — or the returned disarm — removes BOTH
 * listeners: previously each was `{once: true}` independently,
 * so the unfired kind stayed registered for the session (one
 * leaked listener per suspended player start, later resuming a
 * context that had already stopped).
 */
export function armOneShotGestureResume(
	target: GestureResumeTarget,
	resume: () => void,
): () => void {
	let armed = true;
	const disarm = (): void => {
		if (!armed) return;
		armed = false;
		target.removeEventListener('pointerdown', retry);
		target.removeEventListener('keydown', retry);
	};
	const retry = (): void => {
		disarm();
		resume();
	};
	target.addEventListener('pointerdown', retry, {once: true});
	target.addEventListener('keydown', retry, {once: true});
	return disarm;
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
	/** PCM content/rate/jitter evidence for this bus. */
	readonly meter: StudioPcmContentMeter;
	startFailures: number;
	lastStartFailureAtMs: number;
	lastContextSampleRate: number | null;
	lastStartError: string | null;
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
		state = {
			player: null,
			starting: null,
			pendingFrames: [],
			generation: 0,
			meter: new StudioPcmContentMeter(),
			startFailures: 0,
			lastStartFailureAtMs: 0,
			lastContextSampleRate: null,
			lastStartError: null,
		};
		busPlayers.set(bus, state);
	}
	return state;
}

/**
 * Effective playback sink for the stored standard output
 * selection. A stale selection (device unplugged) resolves
 * to the default route '' here — the stored id is preserved
 * and the selectors show the not-detected notice — instead
 * of starting Discord receive / Monitor on a sink that
 * cannot sound. Reconnecting resolves back to the stored id,
 * which the player poll turns into a restart onto it.
 */
async function selectedOutputDeviceId(): Promise<string> {
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		return await resolveStoredOutputSinkId(VoiceSettings.getOutputDeviceId());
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
	if (wasActive && micTestMonitorCount === 0 && monitorWanted) {
		// Monitor resumes after mic-test suppression: prove it
		// fresh instead of instantly stalling on the old frame.
		resetMonitorEpisode(Date.now());
	}
	if (monitorWanted) publishStudioMonitorProof(Date.now());
}

export function isMicTestMonitorActive(): boolean {
	return micTestMonitorCount > 0;
}

/**
 * Monitor playback proof: Monitor listens to Master OUT
 * itself, so its failure modes are frame absence (engine /
 * flag stopped), a non-running AudioContext, and a worklet
 * that stopped rendering. All three were silent before: the
 * player idle-stopped after 3 s and start failures were
 * console-only. Wanted intent is registered by the mixer
 * panel from the profile Monitor switch (a flagged frame
 * also implies it); mic-test suppression is a named state,
 * not a failure. Recovery is fresh frames + running context
 * + rendered worklet stats again.
 */
export type StudioMonitorMode =
	| 'inactive'
	| 'proving'
	| 'playing'
	| 'stalled'
	| 'failed'
	| 'suppressed';

export interface StudioMonitorState {
	readonly mode: StudioMonitorMode;
	readonly reason: string;
	readonly lastFrameAtMs: number;
	readonly framesReceived: number;
	readonly contextState: string | null;
	/** Actual context sampleRate (48 kHz required), measured
	 * PCM rate and content counters: 'playing' is proven
	 * content at the right rate, not frame arrival alone. */
	readonly contextSampleRate: number | null;
	readonly pcmRateHz: number | null;
	readonly silentFrames: number;
	readonly nonFiniteSamples: number;
	readonly startFailures: number;
	/** Per-bus player hops at read time (debug popup dump). */
	readonly pcmBuses?: ReturnType<typeof getStudioLocalPlayerDiagnostics>;
}

/** 750 ms frame stall = 150 missed 5 ms frames: fail named
 * inside a second instead of holding a stale 'playing'. */
export const STUDIO_MONITOR_FRAME_STALL_MS = 750;
export const STUDIO_MONITOR_PROOF_TIMEOUT_MS = 2_000;
export const STUDIO_MONITOR_RENDER_STALL_MS = 2_000;

export interface StudioMonitorProofInput {
	readonly wanted: boolean;
	readonly micTestActive: boolean;
	readonly frameAgeMs: number | null;
	readonly contextState: string | null;
	readonly renderedAgeMs: number | null;
	readonly provingAgeMs: number;
	readonly episodeAgeMs: number;
	readonly contextSampleRate?: number | null;
	readonly pcmRateValid?: boolean | null;
}

/** Pure Monitor proof decision (exported for tests). */
export function evaluateStudioMonitorProof(
	input: StudioMonitorProofInput,
): {mode: StudioMonitorMode; reason: string} {
	if (!input.wanted) return {mode: 'inactive', reason: 'monitor-off'};
	if (input.micTestActive) return {mode: 'suppressed', reason: 'mic-test-active'};
	if (input.contextSampleRate != null && input.contextSampleRate !== STUDIO_PCM_SAMPLE_RATE) {
		return {mode: 'failed', reason: 'monitor-context-sample-rate-mismatch'};
	}
	if (input.pcmRateValid === false) {
		return {mode: 'failed', reason: 'monitor-pcm-rate-invalid'};
	}
	if (input.frameAgeMs != null && input.frameAgeMs > STUDIO_MONITOR_FRAME_STALL_MS) {
		return {mode: 'stalled', reason: 'monitor-pcm-stopped'};
	}
	if (input.frameAgeMs == null) {
		return input.provingAgeMs > STUDIO_MONITOR_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'monitor-pcm-timeout'}
			: {mode: 'proving', reason: 'monitor-pcm-waiting'};
	}
	if (input.contextState !== 'running') {
		return input.provingAgeMs > STUDIO_MONITOR_PROOF_TIMEOUT_MS
			? {mode: 'failed', reason: 'monitor-context-not-running'}
			: {mode: 'proving', reason: 'monitor-context-starting'};
	}
	if (
		input.renderedAgeMs != null &&
		input.renderedAgeMs > STUDIO_MONITOR_RENDER_STALL_MS
	) {
		return {mode: 'stalled', reason: 'monitor-render-stopped'};
	}
	if (input.renderedAgeMs == null && input.episodeAgeMs > STUDIO_MONITOR_RENDER_STALL_MS) {
		return {mode: 'stalled', reason: 'monitor-render-unproven'};
	}
	return {mode: 'playing', reason: 'monitor-playing'};
}

let monitorWanted = false;
let monitorWantedSinceMs = 0;
let monitorLastFrameAtMs = 0;
let monitorFirstFrameAtMs = 0;
let monitorFramesReceived = 0;
let monitorLastRenderedAtMs = 0;
let monitorState: StudioMonitorState = {
	mode: 'inactive',
	reason: 'monitor-off',
	lastFrameAtMs: 0,
	framesReceived: 0,
	contextState: null,
	contextSampleRate: null,
	pcmRateHz: null,
	silentFrames: 0,
	nonFiniteSamples: 0,
	startFailures: 0,
};
const monitorListeners = new Set<(state: StudioMonitorState) => void>();
let monitorWatchdog: ReturnType<typeof setInterval> | null = null;

export function getStudioMonitorState(): StudioMonitorState {
	return {...monitorState, pcmBuses: getStudioLocalPlayerDiagnostics()};
}

export function onStudioMonitorChange(
	listener: (state: StudioMonitorState) => void,
): () => void {
	monitorListeners.add(listener);
	return () => monitorListeners.delete(listener);
}

function publishStudioMonitorProof(nowMs: number): void {
	const bus = busState(MASTER_OUT_BUS);
	const contextState = bus.player?.context.state ?? null;
	const contextSampleRate =
		bus.player?.context.sampleRate ?? bus.lastContextSampleRate;
	const content = bus.meter.snapshot();
	const decision = evaluateStudioMonitorProof({
		wanted: monitorWanted,
		micTestActive: isMicTestMonitorActive(),
		frameAgeMs: monitorLastFrameAtMs > 0 ? nowMs - monitorLastFrameAtMs : null,
		contextState,
		renderedAgeMs:
			monitorLastRenderedAtMs > 0 ? nowMs - monitorLastRenderedAtMs : null,
		provingAgeMs: monitorWantedSinceMs > 0 ? nowMs - monitorWantedSinceMs : 0,
		episodeAgeMs: monitorFirstFrameAtMs > 0 ? nowMs - monitorFirstFrameAtMs : 0,
		contextSampleRate,
		pcmRateValid: content.rateValid,
	});
	const next: StudioMonitorState = {
		mode: decision.mode,
		reason: decision.reason,
		lastFrameAtMs: monitorLastFrameAtMs,
		framesReceived: monitorFramesReceived,
		contextState,
		contextSampleRate,
		pcmRateHz: content.measuredRateHz,
		silentFrames: content.silentFrames,
		nonFiniteSamples: content.nonFiniteSamples,
		startFailures: bus.startFailures,
	};
	if (
		monitorState.mode === next.mode &&
		monitorState.reason === next.reason &&
		monitorState.contextState === next.contextState &&
		monitorState.contextSampleRate === next.contextSampleRate &&
		monitorState.startFailures === next.startFailures
	) {
		monitorState = next;
		return;
	}
	monitorState = next;
	console.info('[studio] monitor:', next.mode, next.reason);
	for (const listener of [...monitorListeners]) {
		try {
			listener(next);
		} catch (error) {
			console.warn('[studio] monitor listener failed', error);
		}
	}
}

function ensureMonitorWatchdog(): void {
	if (monitorWatchdog != null) return;
	monitorWatchdog = setInterval(() => {
		if (monitorWanted) publishStudioMonitorProof(Date.now());
	}, 250);
	(monitorWatchdog as {unref?: () => void}).unref?.();
}

function resetMonitorEpisode(nowMs: number): void {
	monitorWantedSinceMs = nowMs;
	monitorLastFrameAtMs = 0;
	monitorFirstFrameAtMs = 0;
	monitorLastRenderedAtMs = 0;
}

/** Register Monitor switch intent from the profile (mixer
 * panel). Persisted across panel unmount: Monitor keeps
 * playing in a call with the panel closed. */
export function setStudioMonitorWanted(wanted: boolean): void {
	if (wanted === monitorWanted) return;
	monitorWanted = wanted;
	resetMonitorEpisode(Date.now());
	if (wanted) {
		ensureMonitorWatchdog();
	} else if (monitorWatchdog != null) {
		// Off means no 250 ms timer for the rest of the session;
		// a flagged frame / re-enable re-arms it.
		clearInterval(monitorWatchdog);
		monitorWatchdog = null;
	}
	publishStudioMonitorProof(Date.now());
}

function noteMonitorFrame(nowMs: number): void {
	if (!monitorWanted) {
		// A flagged Master OUT frame only exists while the
		// Monitor switch is on: it registers intent even if
		// the panel has not mounted this session.
		monitorWanted = true;
		resetMonitorEpisode(nowMs);
		ensureMonitorWatchdog();
	}
	if (
		monitorLastFrameAtMs === 0 ||
		nowMs - monitorLastFrameAtMs > STUDIO_MONITOR_FRAME_STALL_MS
	) {
		monitorFirstFrameAtMs = nowMs;
		monitorLastRenderedAtMs = 0;
	}
	monitorLastFrameAtMs = nowMs;
	monitorFramesReceived += 1;
}

async function startPlayer(bus: number): Promise<void> {
	const generation = busState(bus).generation;
	const sinkId = await selectedOutputDeviceId();
	const context = new AudioContext({
		sampleRate: STUDIO_PCM_SAMPLE_RATE,
		latencyHint: 'interactive',
	});
	busState(bus).lastContextSampleRate = context.sampleRate;
	let element: HTMLAudioElement | null = null;
	let elementDestination: MediaStreamAudioDestinationNode | null = null;
	try {
		if (evaluateStudioAudioContextProof({state: 'running', sampleRate: context.sampleRate}).reason === 'context-sample-rate-mismatch') {
			// Requested 48 kHz is intent, not evidence: a
			// device-rate context would play 48 kHz PCM at
			// wrong speed/pitch while frames/rendered counters
			// still advanced. Fail named (monitor proof /
			// Discord receive report) instead of claiming
			// playback.
			throw new Error(
				`AudioContext sampleRate mismatch (actual ${context.sampleRate}, required ${STUDIO_PCM_SAMPLE_RATE})`,
			);
		}
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		await boundLocalMonitorStart(
			context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url)),
			'worklet registration',
		);
		const node = new AudioWorkletNode(context, 'fluxer-local-monitor', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
			// Discord receive is network/main/IPC-paced 20 ms chunks
			// and takes the deep prebuffer; local Monitor is
			// engine-paced 5 ms IPC frames and takes the shallow
			// one. Neither ring may run zero-standing: any
			// main-thread stall past the frame phase underruns it
			// and realtime-rate input never rebuilds the fill.
			processorOptions: {
				channels: 2,
				jitterBufferMs:
					bus === DISCORD_RECEIVE_BUS ? DISCORD_RECEIVE_JITTER_MS : LOCAL_MONITOR_JITTER_MS,
			},
		});
		const outputGain = context.createGain();
		outputGain.gain.value = await currentLocalPlaybackGain();
		node.connect(outputGain);
		const path = bus === DISCORD_RECEIVE_BUS ? 'discord-receive' : 'local-monitor';
		const workletToken = claimStudioWorkletPath(path);
		node.port.onmessage = (event) => {
			recordStudioWorkletStats(path, event.data, Date.now(), workletToken);
			accumulateStudioPlayerWorkletStats(bus, event.data);
			if (bus === MASTER_OUT_BUS) monitorLastRenderedAtMs = Date.now();
			if (bus === DISCORD_RECEIVE_BUS) {
				accumulateDiscordReceiveWorkletStats(event.data);
			}
		};
		recordStudioContextLatency(path, context);
		// Stale selection already resolved to the default route
		// above; a device vanishing between enumeration and
		// start falls back to it inside routeOutputToSink
		// instead of failing the player into silence. The
		// stored selection is preserved either way.
		const routedSink = await routeOutputToSink({context, source: outputGain, sinkId});
		element = routedSink.element;
		elementDestination = routedSink.elementDestination;
		const effectiveSinkId = routedSink.effectiveSinkId;
		if (effectiveSinkId !== sinkId) {
			console.warn('[studio] selected output device unavailable; playing on default, selection preserved', {
				bus,
				sinkId,
			});
		}
		if (context.state === 'suspended') {
			// Bounded short: resume() without a gesture may
			// never settle, and pending frames only cover the
			// cap while start waits. Install the player
			// suspended instead of latching start; live frames
			// and the gesture retry armed below re-drive resume.
			await boundLocalMonitorStart(context.resume(), 'context resume', 250).catch(() => undefined);
		}
		const current: Player = {
			sinkId: effectiveSinkId,
			requestedSinkId: sinkId,
			context,
			node,
			workletPath: path,
			workletToken,
			outputGain,
			element,
			elementDestination,
			lastFrameAt: Date.now(),
			startedAtMs: Date.now(),
			episodeSinkBaseline: discordReceiveSinkFrames,
			episodeDrawnBaseline: hopsFor(bus).cumulative.drawnFrames ?? 0,
			disarmGestureResume: null,
			stopTimer: setInterval(() => {
				if (current.context.state === 'running') {
					current.disarmGestureResume?.();
					current.disarmGestureResume = null;
				}
				// Follow the effective standard playback sink: a
				// user switch, the selected device vanishing
				// (next resolves to the default route) or a stale
				// selection's device reconnecting (next resolves
				// back to the stored id) all drop this player so
				// the next frame restarts on the right sink.
				void selectedOutputDeviceId().then((nextSinkId) => {
					if (busState(bus).player !== current) return;
					if (nextSinkId === current.sinkId) {
						// Enumeration agrees with where playback
						// already is (e.g. stale fallback on the
						// default route): forget any mid-start
						// request so a reconnect is a change.
						current.requestedSinkId = nextSinkId;
						return;
					}
					// Mid-start missing-device fallback while the
					// device is still enumerated: stay on the
					// default route instead of restart-flapping
					// against a sink that refuses to start.
					if (nextSinkId === current.requestedSinkId) return;
					stopPlayer(bus);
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
				if (
					bus === DISCORD_RECEIVE_BUS &&
					busState(bus).player === current &&
					evaluateDiscordReceiveNoPlayback({
						contextState: current.context.state,
						episodeAgeMs: Date.now() - current.startedAtMs,
						sinkFramesInEpisode: discordReceiveSinkFrames - current.episodeSinkBaseline,
						drawnFramesInEpisode:
							(hopsFor(bus).cumulative.drawnFrames ?? 0) - current.episodeDrawnBaseline,
						msSinceLastRestart:
							discordNoPlaybackLastRestartAtMs > 0
								? Date.now() - discordNoPlaybackLastRestartAtMs
								: null,
					})
				) {
					// Explicit no-playback stop: non-silent PCM was
					// posted to a running context and the ring was
					// never drawn. Drop this player; the next frame
					// starts a fresh context/worklet/sink instead
					// of silence for the rest of the call.
					discordNoPlaybackLastRestartAtMs = Date.now();
					hopsFor(bus).noPlaybackRestarts += 1;
					console.warn('[studio] Discord receive no-playback (sink moved, ring never drawn); restarting player');
					stopPlayer(bus);
					reportDiscordReceivePlayback(null, 'discord-receive-no-playback-restart', true);
					return;
				}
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
			current.disarmGestureResume?.();
			current.node.port.onmessage = null;
			releaseStudioWorkletPath(current.workletPath, current.workletToken);
			current.node.disconnect();
			current.outputGain.disconnect();
			element?.pause();
			if (element != null) element.srcObject = null;
			elementDestination?.stream.getTracks().forEach((track) => track.stop());
			await context.close().catch(() => undefined);
			return;
		}
		state.lastStartError = null;
		state.player = current;
		for (const frame of state.pendingFrames) {
			hopsFor(bus).consumedFrames += 1;
			node.port.postMessage(frame);
			if (bus === DISCORD_RECEIVE_BUS) noteDiscordReceiveSinkChunk(frame, context.state);
		}
		state.pendingFrames = [];
		if (bus === DISCORD_RECEIVE_BUS) {
			reportDiscordReceivePlayback(context.state, null, true);
		}
		if (context.state !== 'running') {
			// Autoplay policy: retry resume on the next gesture
			// rather than silently holding a dead context.
			current.disarmGestureResume = armOneShotGestureResume(window, () => {
				void context.resume().catch(() => undefined);
			});
		}
	} catch (error) {
		const failed = busState(bus);
		failed.startFailures += 1;
		failed.lastStartFailureAtMs = Date.now();
		failed.lastStartError = error instanceof Error ? error.message : String(error);
		console.warn('[studio] local-monitor playback failed to start', error);
		if (bus === MASTER_OUT_BUS && monitorWanted) {
			publishStudioMonitorProof(Date.now());
		}
		if (bus === DISCORD_RECEIVE_BUS) {
			// Named sink failure in Discord state, not console-only.
			reportDiscordReceivePlayback(
				null,
				`Discord受信の再生を開始できませんでした: ${error instanceof Error ? error.message : String(error)}`,
				true,
			);
		}
		element?.pause();
		if (element != null) element.srcObject = null;
		elementDestination?.stream.getTracks().forEach((track) => track.stop());
		await context.close().catch(() => undefined);
		if (busState(bus).pendingFrames.length > 0) {
			dropPlayerBus(bus, 'pending-start-failed', busState(bus).pendingFrames.length);
		}
		if (bus === DISCORD_RECEIVE_BUS) {
			for (const chunk of busState(bus).pendingFrames) {
				discordReceivePendingDroppedFrames += Math.max(
					1,
					Math.round(chunk.length / 2 / 960),
				);
			}
		}
		busState(bus).pendingFrames = [];
	}
}

function stopPlayer(bus: number): void {
	const state = busState(bus);
	// Invalidate any in-flight start and drop queued frames:
	// neither may sound after the stop. Discord-receive drops
	// are counted, not silent.
	state.generation += 1;
	if (state.pendingFrames.length > 0) {
		dropPlayerBus(bus, 'pending-stop', state.pendingFrames.length);
	}
	if (bus === DISCORD_RECEIVE_BUS) {
		for (const chunk of state.pendingFrames) {
			discordReceivePendingDroppedFrames += Math.max(
				1,
				Math.round(chunk.length / 2 / 960),
			);
		}
	}
	state.pendingFrames = [];
	const current = state.player;
	state.player = null;
	if (current == null) return;
	clearInterval(current.stopTimer);
	current.disarmGestureResume?.();
	current.disarmGestureResume = null;
	current.node.port.onmessage = null;
	releaseStudioWorkletPath(current.workletPath, current.workletToken);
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
				// Truthful PCM ack (H-2): true only when the
				// frame was actually fed to a running player;
				// false = not this player's bus/monitor frame,
				// malformed, queued while starting, or the
				// player is not running. Never void (legacy
				// unproven cannot expire a dead player).
				fluxerStudioPcm?: {
				subscribe(
					callback: (frame: StudioPcmFrame) => boolean,
					identity?: {readonly role: 'voice-bridge' | 'mic-test' | 'local-monitor'},
				): () => void;
			};
			}
		).fluxerStudioPcm;
		if (globalPcm == null) return;
		// Latch only after subscribe succeeds: setting it first
		// made a throwing bridge permanent — the catch below
		// swallowed the failure and every later ensure() (join,
		// monitor toggle) no-opped, silently killing Discord
		// receive + Monitor for the session.
		globalPcm.subscribe((frame) => {
			const isMonitorFrame =
				!isMicTestMonitorActive() &&
				isStudioMixerUiVisible() &&
				frame.bus === MASTER_OUT_BUS &&
				frame.localMonitor === true;
			if (frame.bus === DISCORD_RECEIVE_BUS || isMonitorFrame) {
				const hops = hopsFor(frame.bus);
				hops.subscriberFrames += 1;
				hops.lastFrameAtMs = Date.now();
			}
			if (
				(!isMonitorFrame && frame.bus !== DISCORD_RECEIVE_BUS) ||
				frame.channels !== 2 ||
				frame.sampleRate !== STUDIO_PCM_SAMPLE_RATE
			) {
				if (frame.bus === DISCORD_RECEIVE_BUS || isMonitorFrame) {
					dropPlayerBus(frame.bus, frame.channels !== 2 ? 'channels' : 'sample-rate');
				}
				// Not fed to any player: wrong bus, an
				// unflagged/suppressed Monitor frame, or a
				// malformed frame on our bus.
				return false;
			}
			hopsFor(frame.bus).acceptedFrames += 1;
			if (isMonitorFrame) noteMonitorFrame(Date.now());
			recordStudioPcmReceipt(
				frame.bus,
				frame.sentAtMs,
				Date.now(),
				isMonitorFrame ? 'local-monitor' : undefined,
			);
			const state = busState(frame.bus);
			state.meter.note(frame.samples, frame.channels);
			if (state.player != null) {
				// A context whose actual rate changed under us
				// (device switch) must not keep playing at the
				// wrong pitch: stop named, restart re-proves.
				if (state.player.context.sampleRate !== STUDIO_PCM_SAMPLE_RATE) {
					state.lastContextSampleRate = state.player.context.sampleRate;
					state.startFailures += 1;
					state.lastStartFailureAtMs = Date.now();
					state.lastStartError = `AudioContext sampleRate mismatch (actual ${state.player.context.sampleRate}, required ${STUDIO_PCM_SAMPLE_RATE})`;
					stopPlayer(frame.bus);
					if (frame.bus === DISCORD_RECEIVE_BUS) {
						reportDiscordReceivePlayback(null, state.lastStartError, true);
					}
					dropPlayerBus(frame.bus, 'context-rate-mismatch');
					if (isMonitorFrame) publishStudioMonitorProof(Date.now());
					// Player stopped, frame not fed.
					return false;
				}
				// A context suspended by autoplay policy must not
				// stay silent forever: retry resume on live frames
				// (Discord receive arrives outside any gesture).
				if (state.player.context.state === 'suspended') {
					void state.player.context.resume().catch(() => undefined);
				}
				state.player.lastFrameAt = Date.now();
				hopsFor(frame.bus).consumedFrames += 1;
				state.player.node.port.postMessage(frame.samples);
				if (frame.bus === DISCORD_RECEIVE_BUS) {
					noteDiscordReceiveSinkChunk(frame.samples, state.player.context.state);
				}
				// Fed the player ring; ack true only while
				// the context actually renders. A suspended
				// context holds the frame silently, so it
				// must not read as accepted playback (the
				// resume retry above still runs).
				return state.player.context.state === 'running';
			}
			// Keep only the newest frames while the context starts
			// (bounded standing latency, same policy as the bridge);
			// dropped Discord-receive frames are counted.
			const appended = appendPendingFrame(state.pendingFrames, frame.samples);
			state.pendingFrames = appended.pending;
			if (appended.droppedFrames > 0) {
				dropPlayerBus(frame.bus, 'pending-cap', appended.droppedChunks);
			}
			if (frame.bus === DISCORD_RECEIVE_BUS) {
				discordReceivePendingDroppedFrames += appended.droppedFrames;
			}
			// Start-failure backoff: a wrong-rate/dead context
			// must not be recreated on every 5/20 ms frame.
			if (
				state.starting == null &&
				Date.now() - state.lastStartFailureAtMs >= 5_000
			) {
				state.starting = startPlayer(frame.bus).finally(() => {
					state.starting = null;
				});
			}
			// Queued pending a player start (or held in
			// start-failure backoff): not fed yet, so not
			// accepted. A healthy start flushes the queue
			// and later frames ack true; a player that
			// never starts reads as proven non-consumption
			// instead of masking behind the queue.
			return false;
		}, {role: 'local-monitor'});
		subscribed = true;
	} catch {
		// Desktop bridge absent (web) or subscribe threw:
		// stay unlatched so a later ensure() can retry.
	}
}
