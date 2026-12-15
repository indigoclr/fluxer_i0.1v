// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single post-master voice gate calculation and report.
 *
 * Every path that reports the Master OUT gate (Fluxer call
 * adapter, Discord-only sending, PTT/push-to-mute toggles,
 * room connect, no-call mute changes) must go through
 * computeStudioVoiceGateState + reportStudioVoiceGate here.
 * A weaker report (overall mute only) overwriting a stronger
 * one (server/permission/deafen/explicit mute) would open the
 * gate for a user who must stay silent, so there is exactly
 * one calculation and it always includes the effective mute.
 *
 * This module is a leaf (no imports) on purpose: the effective
 * mute source (VoiceEffectiveAudioState) transitively imports
 * VoiceAudioControls (via VoicePermissionUtils -> StageChannels
 * -> VoiceRuntime), so VoiceAudioControls cannot statically
 * import it back. Callers that already have the effective
 * state compute synchronously here; VoiceAudioControls loads
 * it dynamically (preloaded) and still computes here.
 */

export interface StudioVoiceGateInputs {
	/** Self mute, self deafen, or push-to-mute held. Shared
	 * Master OUT state with or without a Fluxer call. */
	readonly overallMuted: boolean;
	/** Effective mute: self/server/permission mute or deafen
	 * (VoiceEffectiveAudioState.effectiveMute). */
	readonly effectiveMute: boolean;
	/** Microphone explicitly disabled (disableMicrophone /
	 * speak-permission enforcement). Defaults to the shared
	 * explicit latch below. */
	readonly explicitMuted?: boolean;
	/** Caller-known publication mute intent (adapter paths).
	 * A mute explained only by PTT is not also a mute gate:
	 * the PTT gate covers it, both land post-master anyway. */
	readonly publicationMuted?: boolean;
	/** PTT active and not held. */
	readonly pushToTalkGated: boolean;
}

export interface StudioVoiceGateState {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
}

/**
 * Explicit microphone-disable latch, shared by every gate
 * report. Owned here (not by the media adapter instance) so
 * a Discord-only / PTT / no-call report cannot open the gate
 * while the microphone is explicitly disabled. Cleared only
 * by ensure/enable microphone, exactly as before.
 */
let explicitStudioVoiceMuted = false;

export function setExplicitStudioVoiceMuted(muted: boolean): void {
	explicitStudioVoiceMuted = muted;
}

export function isExplicitStudioVoiceMuted(): boolean {
	return explicitStudioVoiceMuted;
}

export function computeStudioVoiceGateState(inputs: StudioVoiceGateInputs): StudioVoiceGateState {
	const explicitMuted = inputs.explicitMuted ?? explicitStudioVoiceMuted;
	return {
		voiceSendMuted:
			inputs.overallMuted ||
			inputs.effectiveMute ||
			explicitMuted ||
			(inputs.publicationMuted === true && !inputs.pushToTalkGated),
		pushToTalkGated: inputs.pushToTalkGated,
	};
}

/**
 * Gate ack contract (renderer -> main -> native engine):
 * every gate report carries a monotonic gateSeq and the full
 * desired gate snapshot. Main applies it to the aggregator,
 * forwards it to the engine, and replies with a gateAck
 * echoing the applied values (engineAcked once the engine
 * itself acked the activity command; while the engine is
 * stopped there is no Master audio and the stored gate is
 * sent on spawn before any PCM). A report is only claimed
 * applied when the ack echoes the sent values within the
 * deadline. Timeout/mismatch/rejection retries the latest
 * desired snapshot with backoff; persistent failure fails
 * closed via onStudioVoiceGateAckChange (Master publication
 * deactivated + explicit no-send) until a report acks again.
 * A superseded report (newer gate change issued) never
 * retries its stale values and never flips the failure state.
 */
export interface StudioVoiceGateSnapshot {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
}

export interface StudioVoiceGateAckState {
	readonly failed: boolean;
	readonly desired: StudioVoiceGateSnapshot;
	readonly lastAckAtMs: number | null;
	readonly lastError: string | null;
}

export const STUDIO_GATE_ACK_TIMEOUT_MS = 3_000;
export const STUDIO_GATE_ACK_MAX_ATTEMPTS = 3;

let desiredGate: StudioVoiceGateSnapshot = {
	voiceSendMuted: false,
	pushToTalkGated: false,
	masterSendBlocked: false,
};
let gateSeq = 0;
let gateAckFailed = false;
let lastGateAckAtMs: number | null = null;
let lastGateAckError: string | null = null;
const gateAckListeners = new Set<(failed: boolean) => void>();

export function getStudioVoiceGateAckState(): StudioVoiceGateAckState {
	return {
		failed: gateAckFailed,
		desired: desiredGate,
		lastAckAtMs: lastGateAckAtMs,
		lastError: lastGateAckError,
	};
}

/** Fail-closed hook: lifecycle deactivates Master on failure. */
export function onStudioVoiceGateAckChange(listener: (failed: boolean) => void): () => void {
	gateAckListeners.add(listener);
	return () => gateAckListeners.delete(listener);
}

function setGateAckFailed(failed: boolean, error: string | null): void {
	lastGateAckError = error;
	if (gateAckFailed === failed) return;
	gateAckFailed = failed;
	for (const listener of [...gateAckListeners]) {
		try {
			listener(failed);
		} catch {
			// A listener fault must not break gate reporting.
		}
	}
}

/**
 * Validate a main-process gateAck reply against the sent
 * snapshot. Pure, exported for tests: anything but an exact
 * echo with ok:true is unproven.
 */
export function studioVoiceGateAckMatches(
	result: unknown,
	sent: StudioVoiceGateSnapshot,
): boolean {
	if (result == null || typeof result !== 'object') return false;
	const ack = (result as {gateAck?: unknown}).gateAck;
	if (ack == null || typeof ack !== 'object') return false;
	const record = ack as Record<string, unknown>;
	return (
		record.ok === true &&
		record.voiceSendMuted === sent.voiceSendMuted &&
		record.pushToTalkGated === sent.pushToTalkGated &&
		record.masterSendBlocked === sent.masterSendBlocked
	);
}

interface GateReportOptions {
	readonly timeoutMs?: number;
	readonly maxAttempts?: number;
	readonly retryDelayMs?: (attempt: number) => number;
}

async function reportGateSnapshot(options?: GateReportOptions): Promise<boolean> {
	const seq = ++gateSeq;
	const timeoutMs = options?.timeoutMs ?? STUDIO_GATE_ACK_TIMEOUT_MS;
	const maxAttempts = options?.maxAttempts ?? STUDIO_GATE_ACK_MAX_ATTEMPTS;
	const retryDelayMs = options?.retryDelayMs ?? ((attempt: number) => 500 * 2 ** attempt);
	let api: {updateActivity(activity: unknown): Promise<unknown>} | undefined;
	try {
		api = (
			window as unknown as {
				fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
			}
		).fluxerStudio;
	} catch {
		api = undefined;
	}
	if (api == null) {
		// Desktop bridge absent (web): no studio Master exists
		// to gate, and no raw-microphone send is substituted.
		return true;
	}
	let lastError = 'gate ack missing';
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		if (seq !== gateSeq) return false; // superseded: newer report owns the outcome
		const sent = desiredGate;
		try {
			const result = await Promise.race([
				api.updateActivity({source: 'voice', gateSeq: seq, ...sent}),
				new Promise<never>((_resolve, reject) => {
					setTimeout(
						() => reject(new Error(`gate ack timed out after ${timeoutMs}ms`)),
						timeoutMs,
					);
				}),
			]);
			if (studioVoiceGateAckMatches(result, sent)) {
				if (seq === gateSeq) {
					lastGateAckAtMs = Date.now();
					setGateAckFailed(false, null);
				}
				return true;
			}
			const ackError = (result as {gateAck?: {error?: unknown}} | null)?.gateAck?.error;
			lastError =
				typeof ackError === 'string' && ackError !== ''
					? ackError
					: 'gate ack did not echo the applied gate values';
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		if (attempt + 1 < maxAttempts) {
			await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
		}
	}
	if (seq === gateSeq) {
		console.warn('[studio] voice gate ack failed; failing closed (explicit no-send)', {
			error: lastError,
			desired: desiredGate,
		});
		setGateAckFailed(true, lastError);
	}
	return false;
}

/**
 * Explicit Master OUT no-send latch report (source 'voice'):
 * input-sync unresolved (incl. explicit-selection guards) or
 * fixed-input capture failure. Screen-independent: the sync
 * state owner reports every change, so closing Discord mode
 * (or any surface) never re-opens the Master portion of a
 * live Discord send from the previously synced device. The
 * engine gates only the Master OUT portion; the designated-
 * output direct audio share is a separate path and is not
 * gated here. Resolution/recovery reports false and the same
 * send resumes without a fresh toggle. Resolves true only
 * when main/engine acked the applied gate (see ack contract).
 */
export function reportMasterSendBlocked(
	blocked: boolean,
	options?: GateReportOptions,
): Promise<boolean> {
	desiredGate = {...desiredGate, masterSendBlocked: blocked};
	return reportGateSnapshot(options);
}

/** The one gate report to the studio engine (source 'voice').
 * Resolves true only on an ack echoing the applied values. */
export function reportStudioVoiceGate(
	gate: StudioVoiceGateState,
	options?: GateReportOptions,
): Promise<boolean> {
	desiredGate = {
		...desiredGate,
		voiceSendMuted: gate.voiceSendMuted,
		pushToTalkGated: gate.pushToTalkGated,
	};
	return reportGateSnapshot(options);
}
