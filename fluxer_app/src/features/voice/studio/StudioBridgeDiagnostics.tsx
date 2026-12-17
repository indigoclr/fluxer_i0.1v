// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	getStudioBridgePublishCounters,
	getStudioBridgeReconcileCounters,
	getStudioMasterActivationCounters,
	getStudioMasterGateOpenProofCounters,
	getStudioShareActivationCounters,
	getStudioShareDirectState,
	getStudioVoiceSendState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {
	formatStudioBridgeDiagnostics,
	observeStudioAudioShareNotEvaluated,
	studioBridgeDiagnosticsReadExpired,
	type StudioAudioShareProofState,
	type StudioBridgeDiagnosticsReadState,
} from '@app/features/voice/studio/StudioBridgeDiagnosticsFormat';
import {getStudioVoiceGateAckState} from '@app/features/voice/engine/StudioVoiceGate';
import {
	formatStudioPcmRoutingDiagnostics,
	readStudioPcmRouting,
	type StudioPcmRoutingRead,
} from '@app/features/voice/studio/StudioPcmRoutingDiagnostics';
import {
	formatStudioEngineStdinDiagnostics,
	readStudioEngineStdin,
	type StudioEngineStdinRead,
} from '@app/features/voice/studio/StudioEngineStdinDiagnostics';
import {formatStudioUiStateDiagnostics} from '@app/features/voice/studio/StudioUiState';
import {
	formatRegionCropDiagnostics,
	getRegionCropDiagnostics,
} from '@app/features/voice/engine/voice_screen_share_manager/RegionCrop';
import {useEffect, useState} from 'react';

/**
 * Separation-proof state lives in main (engineStatus
 * suppression); read it through the same preload bridge the
 * mixer polls. The read hop has one owner (this component),
 * a deadline, a generation token and counters: a hung IPC
 * must not spawn unbounded overlapping reads or keep the
 * last proof on screen looking fresh, a late settle after
 * the deadline is discarded and counted, and absent bridge /
 * failed read / never read stay distinct named states.
 */
const READ_DEADLINE_MS = 2_000;
const READ_INTERVAL_MS = 1_000;
/** Render tick: ages/expiry must advance even between reads,
 * or a snapshot crosses its deadline on screen up to a full
 * read interval late. Reads themselves stay at 1 Hz. */
const TICK_MS = 250;

interface DiagnosticsView {
	/** undefined = not read yet; null = read, nothing reported. */
	readonly proof: StudioAudioShareProofState | null | undefined;
	/** Monotonic receipt time of proof (tracker ordering /
	 * deadline clock; wall lastReadAtMs is display/freshness). */
	readonly proofReceivedMonoMs?: number | null;
	/** Main PCM routing hop evidence from the same engine-status
	 * read; undefined = not read yet. */
	readonly pcmRouting?: StudioPcmRoutingRead;
	/** Engine-stdin backpressure evidence from the same
	 * engine-status read; undefined = not read yet. */
	readonly engineStdin?: StudioEngineStdinRead;
	readonly read: StudioBridgeDiagnosticsReadState;
}

/** Read counters survive unmount: collapsing the accordion
 * or leaving the tab used to reset attempts/failures/
 * timeouts/discarded-late to 0, erasing exactly the counter
 * evidence the diagnostics exist to show. The module is the
 * single owner; each mount resumes from the last view and
 * every update writes back. */
let persistedView: DiagnosticsView | null = null;
/** Generation token also persists, so a read left in flight
 * by an unmounted instance settles against a generation the
 * next mount has already moved past (discarded + counted),
 * instead of matching a reset counter and applying stale. */
const persistedGeneration = {current: 0};
/** Read-hop ownership is module-level, not per instance:
 * two mounted copies (search results beside a retained
 * pane) each polling with a private in-flight flag doubled
 * attempts, discarded each other's settles as late, and
 * counted the same stale crossing twice. One instance owns
 * the read; every instance renders the shared view. */
const persistedReadState = {
	inFlight: false,
	/** Generation of the read that owns inFlight: a late
	 * settle/deadline/unmount of an older read must never
	 * release or invalidate a newer owner's read. */
	ownerGeneration: 0,
	lastAttemptAtMs: 0,
	/** Monotonic attempt/freshness clock (wall steps must
	 * neither freeze reads nor expire a fresh snapshot). */
	lastAttemptMonoMs: 0,
	staleCountedForReadAtMs: null as number | null,
};
const viewListeners = new Set<(view: DiagnosticsView) => void>();

const INITIAL_VIEW: DiagnosticsView = {
	proof: undefined,
	read: {
		status: 'pending',
		lastReadAtMs: null,
		lastError: null,
		attempts: 0,
		failures: 0,
		timeouts: 0,
		discardedLate: 0,
		absentChecks: 0,
		staleReads: 0,
	},
};

function errorText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** A throwing counter owner reads unknown, never crashes the
 * settings tab that hosts the diagnostics. */
function safeRead<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

export function StudioBridgeDiagnostics(): React.ReactElement {
	const [, setTick] = useState(0);
	const [view, setViewState] = useState<DiagnosticsView>(() => persistedView ?? INITIAL_VIEW);
	const setView = (update: (prev: DiagnosticsView) => DiagnosticsView): void => {
		const next = update(persistedView ?? INITIAL_VIEW);
		persistedView = next;
		for (const listener of viewListeners) listener(next);
	};
	const generationRef = persistedGeneration;
	useEffect(() => {
		viewListeners.add(setViewState);
		if (persistedView != null) setViewState(persistedView);
		let cancelled = false;
		let ownedGeneration = 0;
		const deadlineTimers = new Set<number>();
		const refresh = (): void => {
			setTick((value) => value + 1);
			const nowMs = Date.now();
			const nowMonoMs = performance.now();
			// Count each ok read that crosses the freshness
			// window once: expiry is a named, counted event,
			// not just an age number quietly growing.
			setView((prev) => {
				if (
					studioBridgeDiagnosticsReadExpired(prev.read, nowMs, nowMonoMs) &&
					persistedReadState.staleCountedForReadAtMs !== prev.read.lastReadAtMs
				) {
					persistedReadState.staleCountedForReadAtMs = prev.read.lastReadAtMs;
					return {
						...prev,
						read: {...prev.read, staleReads: (prev.read.staleReads ?? 0) + 1},
					};
				}
				return prev;
			});
			if (persistedReadState.inFlight) return;
			// A last-attempt stamp in the future (wall clock
			// stepped back) must not freeze reads until the
			// clock catches up: the held snapshot is expired
			// evidence and a fresh read is due now.
			if (
				persistedReadState.lastAttemptMonoMs > 0 &&
				nowMonoMs >= persistedReadState.lastAttemptMonoMs &&
				nowMonoMs - persistedReadState.lastAttemptMonoMs < READ_INTERVAL_MS
			) {
				return;
			}
			persistedReadState.lastAttemptAtMs = nowMs;
			persistedReadState.lastAttemptMonoMs = nowMonoMs;
			const api = (
				window as unknown as {
					fluxerStudio?: {engineStatus?: () => Promise<unknown>};
				}
			).fluxerStudio;
			if (typeof api?.engineStatus !== 'function') {
				setView((prev) => ({
					...prev,
					read: {
						...prev.read,
						status: 'absent-bridge',
						absentChecks: (prev.read.absentChecks ?? 0) + 1,
					},
				}));
				return;
			}
			persistedReadState.inFlight = true;
			const generation = ++generationRef.current;
			persistedReadState.ownerGeneration = generation;
			ownedGeneration = generation;
			setView((prev) => ({
				...prev,
				read: {...prev.read, attempts: prev.read.attempts + 1},
			}));
			let readSettled = false;
			const deadline = window.setTimeout(() => {
				deadlineTimers.delete(deadline);
				if (readSettled) return;
				if (cancelled || generation !== generationRef.current) {
					// The owning surface unmounted (or a newer
					// read superseded this one) before the
					// deadline: the hung read still expired by
					// name, so count the timeout on the
					// persisted owner without touching the
					// surviving surface's status. Clearing the
					// timer on unmount erased exactly this
					// counter evidence for never-settling reads.
					if (persistedView != null) {
						persistedView = {
							...persistedView,
							read: {
								...persistedView.read,
								timeouts: persistedView.read.timeouts + 1,
							},
						};
						for (const listener of viewListeners) listener(persistedView);
					}
					return;
				}
				// Deadline expiry invalidates the in-flight read:
				// its late settle is discarded, and the next tick
				// retries instead of queueing behind the hang.
				generationRef.current += 1;
				if (persistedReadState.ownerGeneration === generation) {
					persistedReadState.inFlight = false;
					persistedReadState.ownerGeneration = 0;
				}
				if (ownedGeneration === generation) ownedGeneration = 0;
				persistedReadState.lastAttemptAtMs = 0;
				persistedReadState.lastAttemptMonoMs = 0;
				setView((prev) => ({
					...prev,
					read: {
						...prev.read,
						status: 'timeout',
						lastError: 'engine-status-timeout',
						timeouts: prev.read.timeouts + 1,
					},
				}));
			}, READ_DEADLINE_MS);
			deadlineTimers.add(deadline);
			const settle = (apply: (prev: DiagnosticsView) => DiagnosticsView): void => {
				readSettled = true;
				window.clearTimeout(deadline);
				deadlineTimers.delete(deadline);
				// Release only this read's ownership: clearing a
				// shared boolean here let an old read's late
				// settle un-own the newer read this instance
				// had since started, so unmount no longer
				// invalidated it and inFlight stuck forever.
				if (ownedGeneration === generation) ownedGeneration = 0;
				if (cancelled || generation !== generationRef.current) {
					if (cancelled && persistedView != null) {
						// Unmounted: count the discard on the
						// persisted owner and notify surviving
						// instances, whose rendered counter
						// otherwise stayed stale until an
						// unrelated update.
						persistedView = {
							...persistedView,
							read: {
								...persistedView.read,
								discardedLate: persistedView.read.discardedLate + 1,
							},
						};
						for (const listener of viewListeners) listener(persistedView);
					} else {
						setView((prev) => ({
							...prev,
							read: {...prev.read, discardedLate: prev.read.discardedLate + 1},
						}));
					}
					// Release only our own read: a newer owner's
					// in-flight read must not be unlocked by this
					// late settle.
					if (persistedReadState.ownerGeneration === generation) {
						persistedReadState.inFlight = false;
						persistedReadState.ownerGeneration = 0;
					}
					return;
				}
				if (persistedReadState.ownerGeneration === generation) {
					persistedReadState.inFlight = false;
					persistedReadState.ownerGeneration = 0;
				}
				setView(apply);
			};
			let result: Promise<unknown>;
			try {
				result = Promise.resolve(api.engineStatus());
			} catch (error) {
				result = Promise.reject(error);
			}
			void result.then(
				(status) => {
					const suppression =
						status != null && typeof status === 'object'
							? (status as {suppression?: unknown}).suppression
							: undefined;
					if (
						status == null ||
						typeof status !== 'object' ||
						Array.isArray(status) ||
						(suppression != null &&
							(typeof suppression !== 'object' || Array.isArray(suppression)))
					) {
						// A malformed reply is a failed read with a
						// name, not a successful "nothing reported".
						settle((prev) => ({
							...prev,
							read: {
								...prev.read,
								status: 'failed',
								lastError: 'engine-status-malformed',
								failures: prev.read.failures + 1,
							},
						}));
						return;
					}
					// A new successful read re-arms the stale
					// counter even if it lands in the same
					// millisecond as the previously counted
					// read (clock step): keying only on
					// lastReadAtMs suppressed the second
					// crossing's counter evidence.
					if (!cancelled && generation === generationRef.current) {
						persistedReadState.staleCountedForReadAtMs = null;
					}
					const proof = (suppression ?? null) as StudioAudioShareProofState | null;
					// Typed hop evidence on the same read: absent on an
					// old main and malformed stay named unknowns in the
					// formatter, and neither fails the proof read.
					const pcmRouting = readStudioPcmRouting(
						(status as {pcmRouting?: unknown}).pcmRouting,
					);
					// Same read, same rule: stdin counters already ride
					// engine status (getStatus), so no second poll and
					// no bridge-state window-registration side effect.
					const engineStdin = readStudioEngineStdin(
						(status as {stdinBackpressure?: unknown}).stdinBackpressure,
					);
					// Receipt time is when the reply landed, not
					// whenever React runs the updater: a delayed
					// updater would mint freshness the snapshot
					// does not have.
					const receivedAtMs = Date.now();
					const receivedMonoMs = performance.now();
					settle((prev) => ({
						...prev,
						proof,
						pcmRouting,
						engineStdin,
						proofReceivedMonoMs: receivedMonoMs,
						read: {
							...prev.read,
							status: 'ok',
							lastReadAtMs: receivedAtMs,
							lastReadMonoMs: receivedMonoMs,
							lastError: null,
						},
					}));
				},
				(error: unknown) => {
					settle((prev) => ({
						...prev,
						read: {
							...prev.read,
							status: 'failed',
							lastError: errorText(error),
							failures: prev.read.failures + 1,
						},
					}));
				},
			);
		};
		refresh();
		const timer = window.setInterval(refresh, TICK_MS);
		return () => {
			cancelled = true;
			viewListeners.delete(setViewState);
			// Only the owning instance invalidates the in-flight
			// read on unmount; a duplicate copy leaving must not
			// discard the surviving owner's settle.
			if (
				ownedGeneration !== 0 &&
				persistedReadState.ownerGeneration === ownedGeneration
			) {
				generationRef.current += 1;
				persistedReadState.inFlight = false;
				persistedReadState.ownerGeneration = 0;
				ownedGeneration = 0;
			}
			window.clearInterval(timer);
			// Deadline timers are deliberately not cleared: a
			// read left hung by this unmount still owes its
			// named timeout counter at the deadline (bounded
			// 2 s), counted on the persisted owner above.
			deadlineTimers.clear();
		};
	}, []);
	// Counter owners are read live every tick: the published
	// voice-send snapshot freezes during reconcile/probe stalls
	// (it refreshes on publish transitions and the claimed
	// watchdog only), which is exactly when these numbers move.
	// No role="status": a 4 Hz live region would announce every
	// counter change to assistive tech.
	const voice = safeRead(getStudioVoiceSendState) ?? {mode: 'inactive' as const, reason: 'unknown（状態取得失敗）'};
	const share =
		safeRead(getStudioShareDirectState) ??
		({
			mode: 'inactive',
			reason: 'unknown（状態取得失敗）',
			senderLocalEgressBytesSent: null,
			senderLocalEgressPacketsSent: null,
			proofAtMs: null,
			pcmFrames: 0,
		} as const);
	// Held counters from a read that is no longer the fresh ok
	// one are old evidence, said so on every line that shows them.
	const diagnosticsStale =
		view.read.status !== 'ok' ||
		studioBridgeDiagnosticsReadExpired(view.read, Date.now(), performance.now());
	return (
		<p
			data-flx="voice.studio-bridge-diagnostics"
			// 4 Hz counter text inside the settings scroller: contained
			// with tabular digits so tick updates cannot reflow the
			// sections around it at tick rate (がたつき).
			style={{whiteSpace: 'pre-line', contain: 'layout paint', fontVariantNumeric: 'tabular-nums', minWidth: 0}}
		>
			{formatStudioBridgeDiagnostics(voice, share, {
				reconcileCounters: safeRead(getStudioBridgeReconcileCounters),
				activationCounters: safeRead(getStudioMasterActivationCounters),
				shareActivationCounters: safeRead(getStudioShareActivationCounters),
				gateOpenProofCounters: safeRead(getStudioMasterGateOpenProofCounters),
				publishCounters: safeRead(getStudioBridgePublishCounters) ?? null,
				shareProof: view.proof,
				shareProofRead: view.read,
				// Single-owner not-evaluated deadline, observed
				// on the same tick that renders the age so a
				// wanted-but-unevaluated share expires by name
				// here even with the mixer closed.
				gateAckState: safeRead(getStudioVoiceGateAckState) ?? null,
				notEvaluatedPending: observeStudioAudioShareNotEvaluated(
					view.proof,
					performance.now(),
					view.proofReceivedMonoMs ?? null,
				),
				nowMs: Date.now(),
				nowMonoMs: performance.now(),
			})}
			{'\n'}
			{formatStudioPcmRoutingDiagnostics(view.pcmRouting, diagnosticsStale)}
			{'\n'}
			{formatStudioEngineStdinDiagnostics(view.engineStdin, diagnosticsStale)}
			{'\n'}
			{/* Layout persistence on the same tick: an unconfirmed
			    or exhausted UI-state save is visible here with its
			    reason, instead of a toggle that silently reverts
			    on the next start. */}
			{safeRead(() => formatStudioUiStateDiagnostics()) ?? 'UI状態保存: 取得失敗'}
			{'\n'}
			{/* Region-share black-frame state on the same tick:
			    one fixed row in every state (未実施 included),
			    volatile counters refreshed by the tick and kept
			    out of any material key, so a black share is
			    named here even with the mixer closed. */}
			{safeRead(() => formatRegionCropDiagnostics(getRegionCropDiagnostics())) ??
				'範囲共有: 取得失敗'}
		</p>
	);
}
