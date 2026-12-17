// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Studio mixer panel for the call UI (and outside calls).
 *
 * Talks to the main process through the `window.fluxerStudio` preload
 * bridge (channels `fluxer-studio:*`), sharing the exact same studio
 * profile as the スタジオ settings tab: every edit is persisted with
 * `saveProfile`, which reconfigures the native engine immediately.
 *
 * Gate 2 wires the minimal configuration (fixed + additional
 * input + stereo Bus) through Master OUT; the bank itself
 * enforces the gate display scope. On web (bridge absent)
 * they also render nothing. All bridge calls are isolated with
 * try/catch and surface as text inside the panel instead of throwing.
 */

import {
	additionalSelfCaptureGain,
	selectMinimalMixer,
} from '@app/features/voice/components/mixer/MinimalMixer';
import {
	MixerStripBank,
	MixerViewControls,
} from '@app/features/voice/components/mixer/ChannelStrip';
import {
	MIXER_POPOVER_OPEN_EVENT,
	mixerWarningsShouldReset,
	type MixerPopoverOpenDetail,
} from '@app/features/voice/components/mixer/MixerPopovers';
import {
	clampMixerHeight,
	historyCoalesceKey,
	mixerPanelMaxHeightPx,
	mixerPanelMinHeightPx,
	ProfileHistory,
	shouldRecordHistory,
} from '@app/features/voice/components/mixer/MixerHistory';

export {
	clampMixerHeight,
	MIXER_PANEL_MAX_HEIGHT_PX,
	MIXER_PANEL_MAX_VIEWPORT_RATIO,
	MIXER_PANEL_MIN_HEIGHT_PX,
	MIXER_PANEL_RESERVED_TOP_PX,
	mixerPanelMaxHeightPx,
	mixerPanelMinHeightPx,
} from '@app/features/voice/components/mixer/MixerHistory';
import {
	AudioShareOutputSelect,
	useAudioShareOutputCandidates,
	useAudioShareShareabilityContext,
} from '@app/features/voice/components/mixer/AudioShareControl';
import {
	audioShareIsActive,
	audioShareOutputShareability,
	isAudioShareOutputShareable,
	parseAudioShareOutput,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {PlaybackOutputSelect} from '@app/features/voice/components/mixer/PlaybackOutputSelect';
import {MASTER_IN_ID} from '@app/features/voice/components/mixer/MixerDestinations';
import {
	getStudioShareDirectState,
	onStudioShareDirectChange,
	type StudioShareDirectState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {
	formatStudioAudioShareProof,
	observeStudioAudioShareNotEvaluated,
	STUDIO_SHARE_PROOF_MAX_AGE_MS,
	STUDIO_SUPPRESSION_REPORT_FRESH_MS,
	studioAudioShareProofAgeMs,
	studioAudioShareProofChipText,
	studioAudioShareProofChipVisible,
	studioAudioShareProofVerdict,
	studioAudioShareProofWarning,
	studioSuppressionReportAgeMs,
	studioSuppressionReportExpired,
	studioSuppressionVerdictState,
} from '@app/features/voice/studio/StudioBridgeDiagnosticsFormat';
import {
	getStudioMonitorState,
	onStudioMonitorChange,
	setStudioMonitorWanted,
	type StudioMonitorState,
} from '@app/features/voice/studio/StudioLocalMonitor';
import Keybind from '@app/features/input/state/InputKeybind';
import {createDynamicDisplayRef} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {MixerMeterProofLine} from '@app/features/voice/components/mixer/MixerMeterProof';
import {applyProfilePatch, flushDeferredProfileSave, PROFILE_SAVED_EVENT, profilePatch, saveProfilePatch, saveRetryDelayMs} from '@app/features/voice/studio/ProfilePatch';
import {loadStudioUiState, patchStudioUiState} from '@app/features/voice/studio/StudioUiState';
import {isStudioMixerUiVisible, isStudioRoutingUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {
	formatRegionCropDiagnostics,
	getRegionCropDiagnostics,
	regionCropBlackBadgeText,
} from '@app/features/voice/engine/voice_screen_share_manager/RegionCrop';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {formatKeyCombo} from '@app/features/input/utils/KeybindUtils';
import styles from '@app/features/voice/components/mixer/StudioMixerPanel.module.css';
import {useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import {SlidersHorizontalIcon, XIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

// ---------------------------------------------------------------------------
// Bridge + profile shapes (mirrors fluxer_desktop/src/studio/Types.ts).
// Closed records: unknown profile fields are dropped by main-process
// normalization and never round-trip through the renderer.
// ---------------------------------------------------------------------------

interface StudioSource {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	deviceId?: string | null;
	inputKind?: string;
	inputGroup?: string;
	targetProcessId?: number | null;
	targetProcessName?: string | null;
	deviceName?: string | null;
	channelPairStart?: number;
}

interface ChannelStrip {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	soloSafe?: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	preampPercent?: number;
	color?: string | null;
	inactive?: boolean;
	inserts?: Array<StudioInsertSlot>;
}

interface StereoBus {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	soloSafe?: boolean;
	preampPercent?: number;
	color?: string | null;
	inactive?: boolean;
	inserts?: Array<StudioInsertSlot>;
}

interface StudioRoute {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	mainOutput?: boolean;
	masterDestination?: string;
}

interface StudioInsertSlot {
	id: string;
	name: string;
	enabled: boolean;
	bypassed: boolean;
	classId?: string | null;
	path?: string;
	stateBase64?: string | null;
	builtinKind?: 'gate' | 'eq' | 'compressor' | 'gain' | null;
	builtinParams?: Record<string, number | boolean>;
	empty?: boolean;
}

interface StudioProfile {
	revision?: number;
	sources: Array<StudioSource>;
	strips: Array<ChannelStrip>;
	buses: Array<StereoBus>;
	routes: Array<StudioRoute>;
	masterInserts?: Array<StudioInsertSlot>;
	voiceFx: {
		/** Mic capture endpoint id selected in the voice strip I/O section. */
		inputDeviceId?: string | null;
		vst3Slots: Array<StudioInsertSlot>;
		bypassed?: boolean;
	};
	settings: {
		masterGainDb: number;
		masterMuted: boolean;
		masterSoloSafe?: boolean;
		mixerPeakHold?: '3s' | 'infinite' | 'none';
		mixerPanelHeightPx?: number;
		mixerBottomCollapsed?: boolean;
		mixerFrozenInsertEnabled?: Record<string, boolean> | null;
		audioShareEnabled?: boolean;
		/** Designated output shared as screen share without video. */
		audioShareOutput?: unknown;
		pluginEditorPositions?: Record<string, {x: number; y: number}>;
		latencyCompensationMs?: number;
	};
}

interface EngineStatus {
	running: boolean;
	ready: boolean;
	version: string | null;
	levels: {
		sources?: Array<{sourceId: string; leftDb: number; rightDb: number; state: string}>;
		buses?: Array<{busId: string; leftDb: number; rightDb: number}>;
		voiceDb: number;
		liveLeftDb: number;
		liveRightDb: number;
		masterLeftDb?: number;
		masterRightDb?: number;
		builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; gateOpen?: boolean | null; inDb?: number; outDb?: number}>;
		tickLateMs?: number;
		captureRingMs?: number;
	} | null;
	silenceWarning: {source: string; silent: boolean; message: string; kind?: string} | null;
	silenceWarnings?: Array<{source: string; silent: boolean; message: string; kind?: string}>;
	slotFaults?: Array<{slotId: string; reason: string}>;
	loadingSlotIds?: Array<string>;
	latency: {
		totalMs: number;
		path?: {
			captureRingMs: number;
			engineBlockMs: number;
			pluginMs: number;
			compensationMs: number;
			bridgeMs: number;
			workletMs: number;
			estimatedLiveMs: number;
			estimatedVoiceMs: number;
		} | null;
		slots?: Array<{slotId: string; latencySamples: number; failed: boolean; loading?: boolean}>;
	} | null;
	lastError: string | null;
	fixedInputError?: string | null;
	restartCount: number;
	desiredRunning?: boolean;
	stopReason?: string | null;
	activeSources?: Array<string>;
	activity?: {inCall: boolean; liveSharing: boolean; discordSending: boolean; studioUiVisible: boolean};
	monitorMode?: boolean;
	/** Screen-share-direct suppression proof from the engine:
	 * which sources are actually excluded right now, and the
	 * peak of the excluded signal (proof it was audible). */
	suppression?: {
		screenShareDirect: boolean;
		audioShareWanted: boolean;
		audioShareDirectLive: boolean;
		audioShareSuppressed: boolean;
		suppressedSourceIds: Array<string>;
		/** Window peak; absent/null = unmeasured (不明), never
		 * silence and never 0 dB. -120 = measured silence. */
		suppressedPeakDb?: number | null;
		/** Episode peak behind a signal-proven verdict. */
		suppressedEpisodePeakDb?: number | null;
		suppressedRoutes: number;
		/** Suppression verdict from the engine owner: only
		 * signal-proven/structural claim exclusion; unproven
		 * means doubling is possible and must be named. */
		suppressionVerdict?: 'signal-proven' | 'structural' | 'unproven' | 'none';
		suppressionReason?: string;
		suppressionGeneration?: number;
		suppressionReportSeq?: number;
		suppressionStartedEvents?: number;
		suppressionReleasedEvents?: number;
		suppressionUnprovenEvents?: number;
		overlapExcluded?: boolean;
		overlapExcludedStartedEvents?: number;
		overlapExcludedReleasedEvents?: number;
		retiringCaptureCount?: number;
		retiringCaptureReapedEvents?: number;
		retiringCapturePendingMs?: number | null;
		retiringCaptureSource?: string | null;
		retiringNoSendSources?: Array<string>;
		retiringEpisodeEvents?: number;
		retiringExpiryEvents?: number;
		retiringRecoveryEvents?: number;
		retiringDiscardedEvents?: number;
		suppressionStaleReportsDiscarded?: number;
		suppressionAgeMs?: number;
		suppressionStale?: boolean;
		/** Engine separation-proof verdict for the designated
		 * output; blocked = direct share stopped with reason. */
		audioShareProofShareable?: boolean;
		audioShareProofCode?: string;
		audioShareProofReason?: string;
		/** Cumulative separation-proof counters across engine
		 * generations (main-owned): external re-evaluation
		 * evidence, updated at 1 Hz via latency diagnostics. */
		audioShareProofEvaluations?: number;
		audioShareProofBlockedEvents?: number;
		audioShareProofResumedEvents?: number;
		audioShareProofAgeMs?: number | null;
		audioShareProofStaleEvents?: number;
		audioShareSpawnAttempts?: number;
		audioShareSpawnFailures?: number;
		/** Proof generation the verdict is bound to + verdicts
		 * discarded for generation mismatch (cumulative). These
		 * reached main but were dropped here, so the UI could
		 * not show stale-generation proof being thrown away. */
		audioShareProofGeneration?: number;
		audioShareProofDiscardedEvents?: number;
		audioShareNotEvaluatedAgeMs?: number | null;
		audioShareNotEvaluatedEpisodes?: number;
		audioShareNotEvaluatedExpiries?: number;
		/** Main single-owner wanted snapshot (state/seq/
		 * generation): the only wanted this surface consumes. */
		audioShareWantedState?: 'wanted' | 'idle' | 'unknown';
		audioShareWantedSeq?: number;
		audioShareWantedGeneration?: number;
		suppressionIncompleteReportsDiscarded?: number;
		audioShareCaptureLive?: boolean;
		audioShareCaptureStopping?: boolean;
		audioShareProofStopEvents?: number;
		audioShareProofEpisode?: number;
		shareDirectPcmDroppedEvents?: number;
		discordSharePcmDroppedEvents?: number;
		engineGeneration?: number;
	} | null;
}

interface FluxerStudioApi {
	getProfile: () => Promise<unknown>;
	saveProfile: (profile: unknown) => Promise<unknown>;
	updateProfile?: (patch: unknown) => Promise<unknown>;
	engineStatus: () => Promise<unknown>;
	updateActivity?: (activity: unknown) => Promise<unknown>;
}

export function getStudioApi(): FluxerStudioApi | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<FluxerStudioApi>}).fluxerStudio;
		if (
			api != null &&
			typeof api.getProfile === 'function' &&
			typeof api.saveProfile === 'function' &&
			typeof api.engineStatus === 'function'
		) {
			return api as FluxerStudioApi;
		}
	} catch {
		// Bridge access must never break the call UI.
	}
	return null;
}

function unwrapProfile(raw: unknown): StudioProfile | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	const candidate =
		record.profile != null && typeof record.profile === 'object' ? (record.profile as Record<string, unknown>) : record;
	if (!Array.isArray(candidate.sources) || !Array.isArray(candidate.strips)) return null;
	const profile = candidate as unknown as StudioProfile;
	profile.buses = Array.isArray(profile.buses) ? profile.buses : [];
	profile.routes = Array.isArray(profile.routes) ? profile.routes : [];
	profile.voiceFx =
		profile.voiceFx != null && typeof profile.voiceFx === 'object'
			? profile.voiceFx
			: {vst3Slots: []};
	profile.voiceFx.vst3Slots = Array.isArray(profile.voiceFx.vst3Slots) ? profile.voiceFx.vst3Slots : [];
	profile.masterInserts = Array.isArray(profile.masterInserts) ? profile.masterInserts.slice(0, 5) : [];
	profile.settings =
		profile.settings != null && typeof profile.settings === 'object'
			? profile.settings
			: {masterGainDb: 0, masterMuted: false};
	return profile;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}


// ---------------------------------------------------------------------------
// Open state: module store shared by every button/host. The
// portable profile (settings.uiState.mixerOpen) is authoritative;
// localStorage is only the synchronous startup cache/mirror.
// ---------------------------------------------------------------------------

const OPEN_STORAGE_KEY = 'fluxer-studio-mixer-open';
const openListeners = new Set<() => void>();
let mixerOpen: boolean | null = null;

let mixerOpenTouched = false;
let mixerOpenProfileLoaded = false;
function readMixerOpen(): boolean {
	// Gate 0: the mixer is not wired to the standard send, so
	// it is not displayed even if a previous build persisted it
	// open. The saved preference itself is preserved.
	if (!isStudioMixerUiVisible()) return false;
	if (mixerOpen == null) {
		try {
			mixerOpen = window.localStorage.getItem(OPEN_STORAGE_KEY) === '1';
		} catch {
			mixerOpen = false;
		}
		if (!mixerOpenProfileLoaded) {
			mixerOpenProfileLoaded = true;
			void loadStudioUiState().then((state) => {
				if (!mixerOpenTouched && typeof state.mixerOpen === 'boolean' && state.mixerOpen !== mixerOpen) {
					mixerOpen = state.mixerOpen;
					try {
						window.localStorage.setItem(OPEN_STORAGE_KEY, mixerOpen ? '1' : '0');
					} catch {
						// Mirror is best-effort.
					}
					for (const listener of openListeners) listener();
				}
			});
		}
	}
	return mixerOpen;
}

export function setStudioMixerOpen(open: boolean): void {
	if (!isStudioMixerUiVisible()) return;
	mixerOpenTouched = true;
	mixerOpen = open;
	patchStudioUiState({mixerOpen: open});
	try {
		window.localStorage.setItem(OPEN_STORAGE_KEY, open ? '1' : '0');
	} catch {
		// Persistence is best-effort.
	}
	for (const listener of openListeners) listener();
}

export function isStudioMixerOpen(): boolean {
	return readMixerOpen();
}

export function toggleStudioMixer(): void {
	setStudioMixerOpen(!readMixerOpen());
}

const MIXER_HISTORY_EVENT = 'fluxer-studio-mixer-history';

export function requestStudioMixerHistory(direction: 'undo' | 'redo'): void {
	if (!isStudioMixerUiVisible() || !readMixerOpen()) return;
	window.dispatchEvent(new CustomEvent(MIXER_HISTORY_EVENT, {detail: direction}));
}

function useStudioMixerOpen(): boolean {
	const [, setTick] = useState(0);
	useEffect(() => {
		const listener = () => setTick((tick) => tick + 1);
		openListeners.add(listener);
		return () => {
			openListeners.delete(listener);
		};
	}, []);
	return readMixerOpen();
}

// ---------------------------------------------------------------------------
// Button (call control bar / user area). Hidden entirely without the bridge.
// ---------------------------------------------------------------------------

export function StudioMixerButton({
	className,
	activeClassName,
	iconClassName,
}: {
	className?: string;
	activeClassName?: string;
	iconClassName?: string;
}) {
	const open = useStudioMixerOpen();
	if (!isStudioMixerUiVisible() || getStudioApi() == null) return null;
	return (
		<button
			type="button"
			className={clsx(className, open && activeClassName)}
			onClick={toggleStudioMixer}
			aria-label="ミキサー"
			aria-pressed={open}
			title="ミキサー"
			data-flx="voice.mixer.studio-mixer-button"
		>
			<SlidersHorizontalIcon weight="bold" className={iconClassName} data-flx="voice.mixer.studio-mixer-button.icon" />
		</button>
	);
}

// ---------------------------------------------------------------------------
// Small controls
// ---------------------------------------------------------------------------

function ToggleButton({
	active,
	label,
	title,
	onClick,
}: {
	active: boolean;
	label: string;
	title?: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className={clsx(styles.toggle, active && styles.toggleActive)}
			aria-pressed={active}
			title={title ?? label}
			onClick={onClick}
			data-flx="voice.mixer.toggle"
		>
			{label}
		</button>
	);
}

const MixerHistoryButtons = observer(
	({
		canUndo,
		canRedo,
		onUndo,
		onRedo,
	}: {
		canUndo: boolean;
		canRedo: boolean;
		onUndo: () => void;
		onRedo: () => void;
	}) => {
		const {i18n} = useLingui();
		const undoCombo = Keybind.getActiveCombosForAction('studio_mixer_undo')[0];
		const redoCombo = Keybind.getActiveCombosForAction('studio_mixer_redo')[0];
		const undoTitle = undoCombo ? `元に戻す (${formatKeyCombo(i18n, undoCombo)})` : '元に戻す';
		const redoTitle = redoCombo ? `やり直す (${formatKeyCombo(i18n, redoCombo)})` : 'やり直す';
		return (
			<>
				<button type="button" className={styles.iconButton} aria-label="元に戻す" title={undoTitle} disabled={!canUndo} onClick={onUndo} data-flx="voice.mixer.undo">↩</button>
				<button type="button" className={styles.iconButton} aria-label="やり直す" title={redoTitle} disabled={!canRedo} onClick={onRedo} data-flx="voice.mixer.redo">↪</button>
			</>
		);
	},
);

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

interface MixerStatusPollState {
	status: 'pending' | 'ok' | 'absent-bridge' | 'failed' | 'timeout';
	attempts: number;
	failures: number;
	timeouts: number;
	discardedLate: number;
	absentChecks: number;
	/** Displayed snapshots that crossed the freshness
	 * window without a newer successful poll. */
	staleSnapshots: number;
	lastOkAtMs: number | null;
	lastError: string | null;
}

/** Engine-status poll ownership is module-level, not per
 * panel mount: closing/reopening the mixer used to reset
 * attempts/timeouts/failures to 0, spawn a second concurrent
 * poll beside the unmounted panel's in-flight one, and lose
 * that poll's named timeout/discarded-late counters (its
 * state updater never ran after unmount). One owner holds
 * the snapshot, receipt time, counters and in-flight token;
 * every mount renders it and writes through it. */
const mixerStatusPollOwner = {
	poll: {
		status: 'pending',
		attempts: 0,
		failures: 0,
		timeouts: 0,
		discardedLate: 0,
		absentChecks: 0,
		staleSnapshots: 0,
		lastOkAtMs: null,
		lastError: null,
	} as MixerStatusPollState,
	status: null as EngineStatus | null,
	receivedAtMs: null as number | null,
	receivedMonoMs: null as number | null,
	counters: {
		attempts: 0,
		absentChecks: 0,
		discardedLate: 0,
		staleCountedForReceivedAtMs: null as number | null,
		pollInFlight: false,
		pollGeneration: 0,
	},
	listeners: new Set<() => void>(),
};
const notifyMixerStatusPollOwner = (): void => {
	for (const listener of mixerStatusPollOwner.listeners) listener();
};

function StudioMixerPanel() {
	const [profile, setProfile] = useState<StudioProfile | null>(null);
	// Designated-output candidates for audio share, shared with
	// the screen-share picker Studio tab (same selector, same
	// profile fields: one state, two entry points).
	const audioShareOutputs = useAudioShareOutputCandidates(true);
	const audioShareContext = useAudioShareShareabilityContext(audioShareOutputs);
	const [status, setStatusState] = useState<EngineStatus | null>(() => mixerStatusPollOwner.status);
	const setStatus = (next: EngineStatus | null): void => {
		mixerStatusPollOwner.status = next;
		notifyMixerStatusPollOwner();
	};
	// Engine-status poll hop: one owner, a deadline, a
	// generation token and counters. A hung poll used to block
	// every later poll (pollInFlight never cleared), freezing
	// the separation-proof chip at 証明済み forever; a failed
	// poll cleared the status and the chip vanished. Now the
	// last snapshot stays as labelled evidence and expires by
	// age (snapshotAgeMs below), and the poll failure itself
	// is a named, counted state on the chip/warning.
	const [statusPoll, setStatusPollState] = useState<MixerStatusPollState>(
		() => mixerStatusPollOwner.poll,
	);
	// Write through the module owner (computing from its
	// current value, not a React updater): a deadline timer
	// left by an unmounted panel still counts its named
	// timeout on the owner the next mount renders.
	const setStatusPoll = (
		update: (prev: MixerStatusPollState) => MixerStatusPollState,
	): void => {
		mixerStatusPollOwner.poll = update(mixerStatusPollOwner.poll);
		notifyMixerStatusPollOwner();
	};
	const [chipExpiryTick, setChipExpiryTick] = useState(0);
	const [_statusReceivedAtMs, setStatusReceivedAtState] = useState<number | null>(
		() => mixerStatusPollOwner.receivedAtMs,
	);
	const [statusReceivedMonoMs, setStatusReceivedMonoState] = useState<number | null>(
		() => mixerStatusPollOwner.receivedMonoMs,
	);
	const setStatusReceivedAtMs = (next: number | null): void => {
		mixerStatusPollOwner.receivedAtMs = next;
		mixerStatusPollOwner.receivedMonoMs = next == null ? null : performance.now();
		notifyMixerStatusPollOwner();
	};
	const statusPollCountersRef = useRef(mixerStatusPollOwner.counters);
	useEffect(() => {
		const listener = (): void => {
			setStatusPollState(mixerStatusPollOwner.poll);
			setStatusState(mixerStatusPollOwner.status);
			setStatusReceivedAtState(mixerStatusPollOwner.receivedAtMs);
			setStatusReceivedMonoState(mixerStatusPollOwner.receivedMonoMs);
		};
		mixerStatusPollOwner.listeners.add(listener);
		listener();
		return () => {
			mixerStatusPollOwner.listeners.delete(listener);
		};
	}, []);
	const [error, setError] = useState<string | null>(null);
	const [problems, setProblems] = useState<Array<string>>([]);
	const [loading, setLoading] = useState(true);
	const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
	const [_savedAt, setSavedAt] = useState<string | null>(null);
	const [warningsOpen, setWarningsOpen] = useState(false);
	const panelRef = useRef<HTMLElement | null>(null);
	// Callback-ref visibility (see createDynamicDisplayRef): the
	// panel root exists at mount today, but binding from a mount
	// effect over panelRef.current is the same latch that killed
	// the settings mixer when its root appeared after load.
	// Starts false (fail-closed) until the first observation.
	const [displayVisible, setDisplayVisible] = useState(false);
	const displayRef = useMemo(() => createDynamicDisplayRef(setDisplayVisible), []);
	const panelCallbackRef = useCallback(
		(element: HTMLElement | null) => {
			panelRef.current = element;
			displayRef(element);
		},
		[displayRef],
	);
	// Resizable panel height (top-edge drag / arrow keys on the handle),
	// persisted as settings.mixerPanelHeightPx in the shared profile.
	// 0/absent = stylesheet default height.
	const [panelHeightPx, setPanelHeightPx] = useState<number | null>(null);
	const [viewportHeightPx, setViewportHeightPx] = useState<number>(() =>
		typeof window !== 'undefined' ? window.innerHeight : 0,
	);
	const maxPanelHeightPx = mixerPanelMaxHeightPx(viewportHeightPx || undefined);
	// Split view (not overlay): the app layout shrinks by this height.
	const defaultPanelHeightPx = clampMixerHeight(Math.round((viewportHeightPx || 960) * 0.45), viewportHeightPx || undefined);
	// Viewport clamp is display-only: shrinking the window must not
	// overwrite the user's saved height (enlarging restores it).
	const effectivePanelHeightPx = clampMixerHeight(panelHeightPx ?? defaultPanelHeightPx, viewportHeightPx || undefined);
	useEffect(() => {
		const root = document.documentElement;
		root.style.setProperty('--studio-mixer-split-height', `${effectivePanelHeightPx}px`);
		root.dataset.studioMixerSplit = '1';
		return () => { root.style.removeProperty('--studio-mixer-split-height'); delete root.dataset.studioMixerSplit; };
	}, [effectivePanelHeightPx]);
	const minPanelHeightPx = mixerPanelMinHeightPx(viewportHeightPx || undefined);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Drag-end commit: continuous edits defer the disk write in main
	// (engine still tracks every ~80 ms tick); this timer commits
	// once, 700 ms after the last edit of the drag.
	const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const deferPersistRef = useRef(false);
	const commitAfterFlightRef = useRef(false);
	const commitSaveRef = useRef<(() => void) | null>(null);
	const pendingProfileRef = useRef<StudioProfile | null>(null);
	// Last profile main confirmed (base for partial-update diffs).
	const baseProfileRef = useRef<StudioProfile | null>(null);

	const saveInFlightRef = useRef(false);
	// Exponential-backoff save retry: a failed save requeues the
	// edit and retries after 1 s, 2 s, 4 s, ... (cap 30 s)
	// instead of an immediate tight IPC loop. Success clears it.
	const saveRetryAttemptRef = useRef(0);
	const saveRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clearSaveRetry = useCallback(() => {
		if (saveRetryTimerRef.current != null) clearTimeout(saveRetryTimerRef.current);
		saveRetryTimerRef.current = null;
	}, []);
	const historyRef = useRef(new ProfileHistory<StudioProfile>());
	const lastEditAtRef = useRef(0);
	const lastEditKeyRef = useRef<string | null>(null);
	const [, setHistoryTick] = useState(0);
	const historyFlagsRef = useRef('');
	const syncHistoryTick = useCallback(() => {
		// Undo/redo buttons only care about the two flags; ticking on
		// every drag frame re-rendered the whole panel for nothing.
		const flags = `${historyRef.current.canUndo}/${historyRef.current.canRedo}`;
		if (flags !== historyFlagsRef.current) {
			historyFlagsRef.current = flags;
			setHistoryTick((t) => t + 1);
		}
	}, []);
	const loadSeqRef = useRef(0);
	const editSeqRef = useRef(0);
	const flushSaveRef = useRef<(() => Promise<void>) | null>(null);
	const armSaveRetry = useCallback(() => {
		saveRetryAttemptRef.current += 1;
		clearSaveRetry();
		saveRetryTimerRef.current = setTimeout(() => {
			saveRetryTimerRef.current = null;
			void flushSaveRef.current?.();
		}, saveRetryDelayMs(saveRetryAttemptRef.current));
	}, [clearSaveRetry]);
	const flushSave = useCallback(async () => {
		// Serialize saves: rapid mixer ops coalesce into the latest pending
		// profile instead of racing concurrent save-profile IPC calls.
		if (saveInFlightRef.current) return;
		const pending = pendingProfileRef.current;
		pendingProfileRef.current = null;
		if (pending == null) return;
		const api = getStudioApi();
		if (api == null) return;
		saveInFlightRef.current = true;
		setSaveState('saving');
		try {
			// Partial update: only fields changed since the confirmed
			// base are sent, so the settings tab / Discord settings
			// saving meanwhile are never reverted by this panel.
			const base = baseProfileRef.current ?? pending;
			const result = await saveProfilePatch(api, base, pending, {
				deferPersist: deferPersistRef.current,
				source: 'mixer',
			});
			if (result != null) {
				if (!result.ok) throw new Error(result.error ?? '保存に失敗しました。');
				baseProfileRef.current = result.profile;
				setProblems(result.problems);
				// Edits made while saving are rebased onto the confirmed
				// profile (which may include other surfaces' changes).
				const newer = pendingProfileRef.current;
				if (newer != null) {
					const rebased = applyProfilePatch(result.profile, profilePatch(pending, newer));
					pendingProfileRef.current = rebased;
					setProfile(rebased);
				} else {
					setProfile(result.profile);
				}
			}
			if (result?.persistError != null) {
				// An earlier deferred write failed in main; the
				// edit is retained there. Retry the commit with
				// exponential backoff (main also retries itself).
				setSaveState('error');
				setError(`保存できません。自動で再試行します。（${result.persistError}）`);
				saveRetryAttemptRef.current += 1;
				clearSaveRetry();
				saveRetryTimerRef.current = setTimeout(() => {
					saveRetryTimerRef.current = null;
					commitSaveRef.current?.();
				}, saveRetryDelayMs(saveRetryAttemptRef.current));
			} else if (result?.persisted === false) {
				// Engine applied, disk write deferred to drag end.
				setError(null);
				setSaveState('saving');
			} else {
				saveRetryAttemptRef.current = 0;
				clearSaveRetry();
				setError(null);
				setSaveState('saved');
				setSavedAt(new Date().toLocaleTimeString('ja-JP', {hour12: false}));
			}
		} catch (saveError) {
			// Requeue so closing/retrying does not lose the edit; a newer
			// pending edit supersedes this one.
			if (pendingProfileRef.current == null) pendingProfileRef.current = pending;
			setSaveState('error');
			setError(`保存できません。自動で再試行します。（${errorText(saveError)}）`);
			armSaveRetry();
		} finally {
			saveInFlightRef.current = false;
			// A newer edit during flight flushes at once; a
			// requeued failed edit waits for the backoff timer.
			if (pendingProfileRef.current != null && saveRetryTimerRef.current == null) void flushSave();
			else if (commitAfterFlightRef.current) {
				commitAfterFlightRef.current = false;
				commitSaveRef.current?.();
			}
		}
	}, [armSaveRetry, clearSaveRetry]);
	flushSaveRef.current = flushSave;

	/**
	 * Commit deferred drag edits to disk exactly once: send any
	 * unsent pending profile as an immediate save, otherwise ask
	 * main to flush what it deferred. Called at drag end (quiet
	 * timer), on unmount and when the window is hidden.
	 */
	const commitSave = useCallback(() => {
		if (commitTimerRef.current != null) clearTimeout(commitTimerRef.current);
		commitTimerRef.current = null;
		if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
		saveTimerRef.current = null;
		deferPersistRef.current = false;
		if (pendingProfileRef.current != null) {
			void flushSave();
			return;
		}
		if (saveInFlightRef.current) {
			commitAfterFlightRef.current = true;
			return;
		}
		const api = getStudioApi();
		const base = baseProfileRef.current;
		if (api == null || base == null) return;
		void flushDeferredProfileSave(api, base, 'mixer')
			.then((result) => {
				if (result == null) return;
				if (!result.ok) throw new Error(result.error ?? '保存に失敗しました。');
				// Only adopt the persisted base when no newer edit
				// arrived meanwhile; that edit diffs against it.
				if (pendingProfileRef.current == null) {
					baseProfileRef.current = result.profile;
					saveRetryAttemptRef.current = 0;
					clearSaveRetry();
					setError(null);
					setSaveState('saved');
					setSavedAt(new Date().toLocaleTimeString('ja-JP', {hour12: false}));
				}
			})
			.catch((saveError: unknown) => {
				setSaveState('error');
				setError(`保存できません。自動で再試行します。（${errorText(saveError)}）`);
				saveRetryAttemptRef.current += 1;
				clearSaveRetry();
				saveRetryTimerRef.current = setTimeout(() => {
					saveRetryTimerRef.current = null;
					commitSaveRef.current?.();
				}, saveRetryDelayMs(saveRetryAttemptRef.current));
			});
	}, [flushSave, clearSaveRetry]);
	commitSaveRef.current = commitSave;

	const scheduleSave = useCallback(
		(next: StudioProfile, immediate = false) => {
			pendingProfileRef.current = next;
			setSaveState('saving');
			deferPersistRef.current = !immediate;
			if (immediate) {
				if (commitTimerRef.current != null) clearTimeout(commitTimerRef.current);
				commitTimerRef.current = null;
				if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
				saveTimerRef.current = null;
				void flushSave();
				return;
			}
			// Drag-end commit debounce (reset per edit): one disk
			// save after the drag, not one per tick.
			if (commitTimerRef.current != null) clearTimeout(commitTimerRef.current);
			commitTimerRef.current = setTimeout(() => {
				commitTimerRef.current = null;
				commitSaveRef.current?.();
			}, 700);
			if (saveTimerRef.current == null) {
				// Throttle with a max wait, NOT a resetting debounce:
				// a debounce starved the engine for the whole drag
				// (audio only changed 120 ms after the pointer paused).
				// The first edit arms the timer; later edits ride it, so
				// the engine tracks a continuous drag every ~80 ms.
				// Only the disk write is deferred (deferPersist); the
				// engine configure still happens on every tick.
				saveTimerRef.current = setTimeout(() => {
					saveTimerRef.current = null;
					void flushSave();
				}, 80);
			}
		},
		[flushSave],
	);

	/** Apply an edit optimistically and persist the whole shared profile. */
	const profileRef = useRef<StudioProfile | null>(null);
	profileRef.current = profile;
	const edit = useCallback(
		(mutator: (draft: StudioProfile) => void, immediate = false, recordHistory = true) => {
			const current = profileRef.current;
			if (current == null) return;
			// structuredClone, not JSON round-trip: plug-in stateBase64
			// strings make JSON cloning ~20x slower on large profiles.
			const draft = structuredClone(current);
			try {
				mutator(draft);
			} catch (editError) {
				setError(`変更できません。もう一度操作してください。（${errorText(editError)}）`);
				return;
			}
			// No-op edits (capacity reached, Alt-reset at default, move
			// at the edge) record nothing and keep redo intact.
			const key = historyCoalesceKey(current, draft);
			if (key == null) return;
			const now = Date.now();
			if (
				recordHistory &&
				shouldRecordHistory({
					immediate,
					key,
					lastKey: lastEditKeyRef.current,
					lastAtMs: lastEditAtRef.current,
					nowMs: now,
				})
			) {
				historyRef.current.push(current);
			}
			if (recordHistory) {
				lastEditAtRef.current = now;
				lastEditKeyRef.current = immediate ? null : key;
			}
			syncHistoryTick();
			editSeqRef.current += 1;
			profileRef.current = draft;
			setProfile(draft);
			scheduleSave(draft, immediate);
		},
		[scheduleSave, syncHistoryTick],
	);

	const applyHistory = useCallback((next: StudioProfile | null) => {
		if (next == null) return;
		lastEditAtRef.current = 0;
		lastEditKeyRef.current = null;
		editSeqRef.current += 1;
		profileRef.current = next;
		setProfile(next);
		const saved = next.settings.mixerPanelHeightPx;
		setPanelHeightPx(typeof saved === 'number' && saved > 0 ? saved : null);
		syncHistoryTick();
		scheduleSave(next, true);
	}, [scheduleSave, syncHistoryTick]);
	const undo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.undo(cur)); }, [applyHistory]);
	const redo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.redo(cur)); }, [applyHistory]);
	useEffect(() => {
		const onHistory = (event: Event) => {
			const direction = (event as CustomEvent<'undo' | 'redo'>).detail;
			if (direction === 'undo') undo();
			else if (direction === 'redo') redo();
		};
		window.addEventListener(MIXER_HISTORY_EVENT, onHistory);
		return () => window.removeEventListener(MIXER_HISTORY_EVENT, onHistory);
	}, [undo, redo]);
	const load = useCallback(async () => {
		const seq = ++loadSeqRef.current;
		const editSeqAtStart = editSeqRef.current;
		const api = getStudioApi();
		if (api == null) {
			setError('デスクトップ版で開いてください。');
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			await ensureFixedTrackInputVolumeMigrated();
			const loaded = unwrapProfile(await api.getProfile());
			// A newer load, or edits made while loading, win over this
			// stale snapshot (whole-profile saves would otherwise revert).
			if (seq !== loadSeqRef.current || editSeqRef.current !== editSeqAtStart) return;
			if (loaded == null) throw new Error('形式が不正です');
			setProfile(loaded);
			profileRef.current = loaded;
			baseProfileRef.current = loaded;
			historyRef.current.clear();
			lastEditAtRef.current = 0;
			lastEditKeyRef.current = null;
			syncHistoryTick();
			const saved = loaded.settings.mixerPanelHeightPx;
			setPanelHeightPx(typeof saved === 'number' && saved > 0 ? saved : null);
			setError(null);
		} catch (loadError) {
			if (seq === loadSeqRef.current) {
				setError(`読み込めません。再度開いてください。（${errorText(loadError)}）`);
			}
		} finally {
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, [syncHistoryTick]);

	useEffect(() => {
		void load();
	}, [load]);

	// Cross-surface sync: a confirmed save from another surface
	// (settings tab, share picker, Discord settings) is adopted
	// while this panel is idle, so the strips never show a stale
	// profile whose next array patch would revert that edit.
	// With a save in flight or pending, its confirmed result
	// already includes the other surface's change. Adopting an
	// external change clears undo history: whole-profile
	// snapshots would otherwise resurrect the pre-edit profile.
	useEffect(() => {
		const onProfileSaved = (event: Event) => {
			if (saveInFlightRef.current || pendingProfileRef.current != null) return;
			const detail = (event as CustomEvent<{profile?: unknown; source?: string}>).detail;
			if (detail?.source === 'mixer') return;
			const confirmed = unwrapProfile(detail?.profile);
			const current = profileRef.current;
			if (confirmed == null || current == null) return;
			if ((confirmed.revision ?? 0) <= (baseProfileRef.current?.revision ?? current.revision ?? 0)) return;
			profileRef.current = confirmed;
			baseProfileRef.current = confirmed;
			setProfile(confirmed);
			historyRef.current.clear();
			lastEditAtRef.current = 0;
			lastEditKeyRef.current = null;
			syncHistoryTick();
		};
		window.addEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
		return () => window.removeEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
	}, [syncHistoryTick]);

	// Dynamic display gate: minimized/background/stored/off-screen
	// stops meters + status poll only. studioUiVisible stays true
	// while the panel is open so capture/plugin/mix processing
	// continues exactly as before; metersVisible is display-only.
	// Monitor mode: opening the mixer starts capture outside a call
	// (no publish); meters run only while actually on screen.
	// Partial activity merge in main preserves call flags.
	useEffect(() => {
		const api = getStudioApi();
		void api?.updateActivity?.({studioUiVisible: true, metersVisible: displayVisible, source: 'mixer'}).catch(() => undefined);
	}, [displayVisible]);
	useEffect(() => () => {
		void getStudioApi()?.updateActivity?.({studioUiVisible: false, metersVisible: false, source: 'mixer'}).catch(() => undefined);
	}, []);

	// Engine status / silence warning polling while open (250 ms).
	// Meters do NOT use this poll: pushed levels fan out in the strip
	// bank at display rate (see publishMixerLevels).
	useEffect(() => {
		if (!displayVisible) return;
		let cancelled = false;
		const counters = statusPollCountersRef.current;
		let lastPollStateAt = 0;
		const POLL_DEADLINE_MS = 2_000;
		// The 250 ms poll used to setStatus a fresh object every time,
		// re-rendering the whole strip bank 4x/s even when nothing
		// visible changed (live meters arrive via the push feed, not
		// this poll). Material changes apply at once; the levels
		// snapshot (aria text / source state / GR fallback) refreshes
		// at 1 Hz instead.
		let lastStatusKey = '';
		let lastStatusAt = 0;
		const poll = async () => {
			if (counters.pollInFlight) return;
			const api = getStudioApi();
			if (api == null) {
				// Count every check; only the state sync is
				// throttled to 1 Hz (the old code counted the
				// syncs, under-reporting absent checks 4:1).
				counters.absentChecks += 1;
				const now = Date.now();
				if (now - lastPollStateAt >= 1000) {
					lastPollStateAt = now;
					setStatusPoll((prev) => ({
						...prev,
						status: 'absent-bridge',
						attempts: counters.attempts,
						absentChecks: counters.absentChecks,
						discardedLate: counters.discardedLate,
					}));
				}
				return;
			}
			counters.pollInFlight = true;
			counters.attempts += 1;
			const generation = ++counters.pollGeneration;
			const deadline = window.setTimeout(() => {
				// Deadline counts and releases ownership even
				// when this effect was hidden meanwhile: the
				// cancelled check left pollInFlight stuck and
				// the timeout uncounted for a hung poll.
				if (generation !== counters.pollGeneration) return;
				counters.pollGeneration += 1;
				counters.pollInFlight = false;
				setStatusPoll((prev) => ({
					...prev,
					status: 'timeout',
					attempts: counters.attempts,
					absentChecks: counters.absentChecks,
					discardedLate: counters.discardedLate,
					timeouts: prev.timeouts + 1,
					lastError: 'engine-status-timeout',
				}));
			}, POLL_DEADLINE_MS);
			try {
				const raw = (await api.engineStatus()) as EngineStatus | null;
				window.clearTimeout(deadline);
				if (cancelled || generation !== counters.pollGeneration) {
					// Late settles are counted even when the
					// panel was hidden meanwhile; silently
					// dropping them hid exactly the hangs the
					// counter exists to prove.
					counters.discardedLate += 1;
					setStatusPoll((prev) => ({
						...prev,
						attempts: counters.attempts,
						absentChecks: counters.absentChecks,
						discardedLate: counters.discardedLate,
					}));
					return;
				}
				if (
					raw == null ||
					typeof raw !== 'object' ||
					Array.isArray(raw) ||
					(raw.suppression != null &&
						(typeof raw.suppression !== 'object' || Array.isArray(raw.suppression)))
				) {
					// A malformed reply is a named failed read,
					// not a successful "nothing reported" that
					// refreshed the snapshot receipt time.
					throw new Error('engine-status-malformed');
				}
				const next = raw;
				const key = next == null ? 'null' : [
					next.running, next.ready, next.version, next.restartCount,
					next.desiredRunning, next.stopReason, next.monitorMode,
					next.lastError, next.silenceWarning?.silent, next.silenceWarning?.message,
					(next.silenceWarnings ?? []).map((w) => `${w.source}:${w.kind ?? ''}:${w.message}`).join(','),
					(next.slotFaults ?? []).map((f) => `${f.slotId}:${f.reason}`).join(','),
					(next.loadingSlotIds ?? []).join(','),
					next.latency == null ? '' : [next.latency.path?.estimatedLiveMs ?? next.latency.totalMs, next.latency.totalMs, next.latency.path?.compensationMs ?? 0, next.levels?.captureRingMs ?? -1, next.levels?.tickLateMs ?? -1].map((v) => Math.round(v * 10)).join(','),
					(next.activeSources ?? []).join(','),
					next.fixedInputError ?? '',
					next.suppression == null
						? ''
						: [
								next.suppression.screenShareDirect,
								// Wanted/shareable/reason drive the proof chip
								// and warning; without them in the key a verdict
								// flip with unchanged counters waited for the
								// 1 Hz fallback instead of applying at once.
								next.suppression.audioShareWantedState ?? next.suppression.audioShareWanted,
								next.suppression.audioShareWantedSeq ?? '',
								next.suppression.audioShareSuppressed,
								next.suppression.audioShareDirectLive,
								(next.suppression.suppressedSourceIds ?? []).join(','),
								next.suppression.suppressedPeakDb == null ? '' : Math.round(next.suppression.suppressedPeakDb),
								next.suppression.suppressedEpisodePeakDb == null ? '' : Math.round(next.suppression.suppressedEpisodePeakDb),
								next.suppression.audioShareProofShareable ?? '',
								next.suppression.audioShareProofCode ?? '',
								next.suppression.audioShareProofReason ?? '',
								next.suppression.audioShareProofEvaluations ?? '',
								next.suppression.audioShareProofBlockedEvents ?? '',
								next.suppression.audioShareProofResumedEvents ?? '',
								next.suppression.audioShareProofAgeMs ?? '',
								next.suppression.audioShareProofStaleEvents ?? '',
								next.suppression.audioShareSpawnAttempts ?? '',
								next.suppression.audioShareSpawnFailures ?? '',
								next.suppression.audioShareProofGeneration ?? '',
								next.suppression.audioShareProofDiscardedEvents ?? '',
								next.suppression.audioShareNotEvaluatedAgeMs ?? '',
						next.suppression.suppressionAgeMs ?? '',
						next.suppression.audioShareNotEvaluatedExpiries ?? '',
								next.suppression.audioShareNotEvaluatedEpisodes ?? '',
								next.suppression.engineGeneration ?? '',
								next.suppression.suppressionVerdict ?? '',
								next.suppression.suppressionReason ?? '',
								next.suppression.suppressedRoutes ?? '',
								next.suppression.suppressionGeneration ?? '',
								next.suppression.suppressionReportSeq ?? '',
								next.suppression.suppressionStartedEvents ?? '',
								next.suppression.suppressionReleasedEvents ?? '',
								next.suppression.suppressionUnprovenEvents ?? '',
						next.suppression.overlapExcluded ?? '',
						next.suppression.overlapExcludedStartedEvents ?? '',
						next.suppression.overlapExcludedReleasedEvents ?? '',
						next.suppression.retiringCaptureCount ?? '',
						next.suppression.retiringCaptureSource ?? '',
						(next.suppression.retiringNoSendSources ?? []).join(','),
						next.suppression.retiringExpiryEvents ?? '',
						next.suppression.retiringDiscardedEvents ?? '',
								next.suppression.suppressionStaleReportsDiscarded ?? '',
								next.suppression.suppressionStale ?? '',
								// Report-age expiry must apply at once even
								// if the stale flag is absent/wrong.
								studioSuppressionReportExpired(next.suppression) ? 'report-expired' : '',
								next.suppression.suppressionIncompleteReportsDiscarded ?? '',
								next.suppression.audioShareCaptureLive ?? '',
								next.suppression.audioShareCaptureStopping ?? '',
								next.suppression.audioShareProofStopEvents ?? '',
								next.suppression.audioShareProofEpisode ?? '',
								next.suppression.shareDirectPcmDroppedEvents ?? '',
								next.suppression.discordSharePcmDroppedEvents ?? '',
							].join(','),
				].join('|');
				const now = Date.now();
				if (key !== lastStatusKey || now - lastStatusAt >= 1000) {
					lastStatusKey = key;
					lastStatusAt = now;
					setStatus(next);
					setStatusReceivedAtMs(now);
				}
				if (now - lastPollStateAt >= 1000) {
					lastPollStateAt = now;
					setStatusPoll((prev) => ({
						...prev,
						status: 'ok',
						attempts: counters.attempts,
						absentChecks: counters.absentChecks,
						discardedLate: counters.discardedLate,
						lastOkAtMs: now,
						lastError: null,
					}));
				}
			} catch (error) {
				window.clearTimeout(deadline);
				if (cancelled || generation !== counters.pollGeneration) {
					counters.discardedLate += 1;
					setStatusPoll((prev) => ({
						...prev,
						attempts: counters.attempts,
						absentChecks: counters.absentChecks,
						discardedLate: counters.discardedLate,
					}));
					return;
				}
				// Keep the last snapshot as expiring evidence;
				// clearing it made the proof chip vanish instead
				// of reading 不明/古い報告 with the failure named.
				setStatusPoll((prev) => ({
					...prev,
					status: 'failed',
					attempts: counters.attempts,
					absentChecks: counters.absentChecks,
					discardedLate: counters.discardedLate,
					failures: prev.failures + 1,
					lastError: error instanceof Error ? error.message : String(error),
				}));
			} finally {
				if (generation === counters.pollGeneration) counters.pollInFlight = false;
			}
		};
		void poll();
		const timer = setInterval(() => void poll(), 250);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [displayVisible]);


	// Commit any deferred drag edit when the panel closes/unmounts
	// (screen transition) or the window is hidden/minimized.
	useEffect(
		() => () => {
			commitSave();
		},
		[commitSave],
	);
	useEffect(() => {
		const onVisibility = () => {
			if (document.visibilityState === 'hidden') commitSave();
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => document.removeEventListener('visibilitychange', onVisibility);
	}, [commitSave]);

	// Track the viewport for the display-only height clamp; the
	// saved height itself is never rewritten by a window shrink.
	useEffect(() => {
		const onResize = () => setViewportHeightPx(window.innerHeight);
		onResize();
		window.addEventListener('resize', onResize);
		window.addEventListener('orientationchange', onResize);
		return () => {
			window.removeEventListener('resize', onResize);
			window.removeEventListener('orientationchange', onResize);
		};
	}, []);

	const persistPanelHeight = useCallback(
		(px: number) => {
			const next = clampMixerHeight(px);
			setPanelHeightPx(next);
			edit((draft) => {
				draft.settings.mixerPanelHeightPx = next;
			});
		},
		[edit],
	);

	/** Double-click the handle: back to the stylesheet default height. */
	const resetPanelHeight = useCallback(() => {
		setPanelHeightPx(null);
		edit(
			(draft) => {
				draft.settings.mixerPanelHeightPx = 0;
			},
			true,
		);
	}, [edit]);

	const onResizePointerDown = useCallback(
		(event: React.PointerEvent<HTMLDivElement>) => {
			event.preventDefault();
			const startY = event.clientY;
			const startHeight = panelRef.current?.clientHeight ?? panelHeightPx ?? 720;
			const target = event.currentTarget;
			target.setPointerCapture?.(event.pointerId);
			let raf: number | null = null;
			let lastY = startY;
			const onMove = (move: PointerEvent) => {
				// Panel is anchored to the bottom: dragging up grows it.
				// Coalesce to one layout-affecting render per frame.
				lastY = move.clientY;
				if (raf == null) {
					raf = requestAnimationFrame(() => {
						raf = null;
						setPanelHeightPx(clampMixerHeight(startHeight + (startY - lastY)));
					});
				}
			};
			const onUp = (up: PointerEvent) => {
				if (raf != null) cancelAnimationFrame(raf);
				target.removeEventListener('pointermove', onMove);
				target.removeEventListener('pointerup', onUp);
				target.removeEventListener('pointercancel', onUp);
				persistPanelHeight(startHeight + (startY - up.clientY));
			};
			target.addEventListener('pointermove', onMove);
			target.addEventListener('pointerup', onUp);
			target.addEventListener('pointercancel', onUp);
		},
		[panelHeightPx, persistPanelHeight],
	);

	const onResizeKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLDivElement>) => {
			const current = panelHeightPx ?? panelRef.current?.clientHeight ?? 720;
			const step = event.shiftKey ? 64 : 16;
			let next: number | null = null;
			if (event.key === 'ArrowUp') next = current + step;
			else if (event.key === 'ArrowDown') next = current - step;
			else if (event.key === 'Home') next = minPanelHeightPx;
			else if (event.key === 'End') next = maxPanelHeightPx;
			if (next == null) return;
			event.preventDefault();
			persistPanelHeight(next);
		},
		[panelHeightPx, persistPanelHeight, minPanelHeightPx, maxPanelHeightPx],
	);

	useEffect(() => {
		const saved = profile?.settings.mixerPanelHeightPx;
		if (typeof saved === 'number') setPanelHeightPx(saved > 0 ? saved : null);
	}, [profile?.settings.mixerPanelHeightPx]);
	const levels = status?.levels ?? null;
	// Self-capture depends on the additional source/strip/Bus gain
	// stages, not just routes: key the warning by those values so
	// the displayed effective gain tracks fader/preamp edits. The
	// minimal route graph itself is a DAG (fixed/additional ->
	// Bus1 -> Master), so no route cycle can form; the only
	// feedback loop is render-loopback self-capture (output ->
	// additional input -> Master OUT -> own playback), detected
	// from the minimal selection here in the panel warning, with
	// the cap and the current effective path gain.
	const selfCaptureKey =
		profile == null || !isStudioRoutingUiVisible()
			? ''
			: (() => {
					const selection = selectMinimalMixer(profile);
					const gain = additionalSelfCaptureGain(selection);
					return gain == null
						? ''
						: `${selection.additionalSource.name}|${selection.additionalOutput}|${selection.bus.name}|${gain.savedDb.toFixed(2)}|${gain.externalGuarded ? 1 : 0}`;
				})();
	const loopWarnings = useMemo<Array<string>>(() => {
		if (profile == null || !isStudioRoutingUiVisible()) return [];
		const selection = selectMinimalMixer(profile);
		const gain = additionalSelfCaptureGain(selection);
		if (gain == null) return [];
		const formatDb = (value: number) => (value <= -59.95 ? '-∞dB' : `${value.toFixed(1)}dB`);
		return [
			`自己キャプチャ循環: 出力ループバック → ${selection.additionalSource.name} → ${selection.additionalOutput === 'bus' ? `${selection.bus.name} → ` : ''}Master OUT → 自再生。実効ゲイン上限${gain.capDb}dB（現在 ${formatDb(gain.effectiveDb)}、保存値 ${formatDb(gain.savedDb)}${gain.externalGuarded ? '、外部VST3内部ゲインはチェーン出力で実測制限' : ''}）。割当は保持。追加入力のMボタンでワンクリックミュート。`,
		];
		// eslint-disable-next-line react-hooks/exhaustive-deps -- content key above
	}, [selfCaptureKey]);
	const [shareDirectState, setShareDirectState] =
		useState<StudioShareDirectState>(getStudioShareDirectState);
	useEffect(() => onStudioShareDirectChange((state) => setShareDirectState(state)), []);
	const [monitorState, setMonitorState] = useState<StudioMonitorState>(getStudioMonitorState);
	useEffect(() => onStudioMonitorChange((state) => setMonitorState(state)), []);
	// Monitor switch intent for playback-stall proof. Kept
	// registered after unmount (Monitor continues in-call).
	const monitorWanted =
		profile?.routes.some(
			(route) =>
				route.enabled &&
				route.muted !== true &&
				(route.toId === 'local-monitor' ||
					(route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor')),
		) ?? false;
	useEffect(() => {
		if (profile != null) setStudioMonitorWanted(monitorWanted);
	}, [profile, monitorWanted]);
	const suppression = status?.suppression ?? null;
	// Age of the displayed snapshot since the renderer
	// received it: added to the report age inside it so the
	// proof/suppression chips expire on deadline even when
	// the poll hangs or the panel was hidden.
	// A future receipt time is clock skew, not a fresh 0 ms
	// snapshot: Math.max(0, ...) froze the chip at 証明済み
	// until the wall clock caught up.
	// Held age on the monotonic receipt clock: wall steps
	// froze the chip fresh (step back) or expired it early
	// (step forward); freshness is a duration, not a date.
	const suppressionSnapshotAgeMs =
		statusReceivedMonoMs == null || statusReceivedMonoMs > performance.now()
			? Number.POSITIVE_INFINITY
			: performance.now() - statusReceivedMonoMs;
	const suppressionReportExpired = studioSuppressionReportExpired(
		suppression,
		suppressionSnapshotAgeMs,
	);
	// Proven/structural suppression with an unmeasured report
	// age is unproven on the chip face too, not only in the
	// settings line (formatStudioSuppression).
	const suppressionAgeUnmeasured =
		suppression != null &&
		studioSuppressionReportAgeMs(suppression, suppressionSnapshotAgeMs) == null;
	// Verdict judged against its own evidence (shared with
	// the settings line): a signal-proven/structural/none
	// word contradicting its ids/routes/peak/direct flags,
	// or carried by a stale/age-unmeasured report, is
	// unproven on the chip face and in the warning alike.
	// The old check trusted the word whenever the report
	// was fresh, so a contradictory tuple read 抑止中.
	const suppressionVerdictState = studioSuppressionVerdictState(
		suppression,
		suppressionSnapshotAgeMs,
	);
	const suppressionUnproven = suppression != null && suppressionVerdictState.unproven;
	// Wanted is the main single snapshot (suppression.audioShareWanted:
	// designated + enabled + live surface); no local enabled fallback.
	// Single-owner not-evaluated deadline (shared with the
	// settings diagnostics surface): a wanted share the
	// engine never evaluates expires by name instead of
	// reading 未評価 forever with no warning.
	const notEvaluatedPending = observeStudioAudioShareNotEvaluated(
		suppression,
		performance.now(),
		// Monotonic snapshot receipt orders this surface
		// against the settings diagnostics poll: a held
		// snapshot must not end/restart the episode a
		// fresher read owns, and wall steps cannot move
		// the deadline.
		statusReceivedMonoMs,
	);
	// Re-render exactly when the displayed snapshot crosses
	// its earliest deadline — proof age (1000 ms), report age
	// (2500 ms), or held age alone when the inner ages are
	// unmeasured — even if no poll ever settles again. The
	// old tick only scheduled the report window, so a hung
	// poll kept 証明済み on screen past the proof deadline,
	// and never ticked at all for an unmeasured report age.
	// Crossing the report window is also counted once per
	// snapshot (staleSnapshots) as counter evidence.
	useEffect(() => {
		if (suppression == null || statusReceivedMonoMs == null) {
			// No snapshot to expire, but a running not-evaluated
			// episode still crosses its deadline on this surface:
			// without a tick the named timeout waited for the
			// next poll/render that might never come.
			const deadlineAtMs = notEvaluatedPending.deadlineAtMs;
			if (deadlineAtMs == null || deadlineAtMs <= performance.now()) return;
			const timer = window.setTimeout(
				() => setChipExpiryTick((value) => value + 1),
				Math.max(0, deadlineAtMs - performance.now()) + 1,
			);
			return () => window.clearTimeout(timer);
		}
		const nowMs = performance.now();
		const deadlines: Array<number> = [
			statusReceivedMonoMs + STUDIO_SUPPRESSION_REPORT_FRESH_MS,
		];
		const reportAgeMs = studioSuppressionReportAgeMs(suppression, 0);
		if (reportAgeMs != null && Number.isFinite(reportAgeMs)) {
			deadlines.push(
				statusReceivedMonoMs + (STUDIO_SUPPRESSION_REPORT_FRESH_MS - reportAgeMs),
			);
		}
		const proofAgeMs = studioAudioShareProofAgeMs(suppression, 0);
		if (proofAgeMs != null && Number.isFinite(proofAgeMs)) {
			deadlines.push(statusReceivedMonoMs + (STUDIO_SHARE_PROOF_MAX_AGE_MS - proofAgeMs));
		}
		if (notEvaluatedPending.deadlineAtMs != null) {
			deadlines.push(notEvaluatedPending.deadlineAtMs);
		}
		const nextDeadlineMs = Math.min(...deadlines.filter((at) => at >= nowMs));
		if (!Number.isFinite(nextDeadlineMs)) return;
		const timer = window.setTimeout(
			() => {
				const counters = statusPollCountersRef.current;
				if (
					performance.now() - statusReceivedMonoMs > STUDIO_SUPPRESSION_REPORT_FRESH_MS &&
					counters.staleCountedForReceivedAtMs !== statusReceivedMonoMs
				) {
					counters.staleCountedForReceivedAtMs = statusReceivedMonoMs;
					setStatusPoll((prev) => ({...prev, staleSnapshots: prev.staleSnapshots + 1}));
				}
				setChipExpiryTick((value) => value + 1);
			},
			nextDeadlineMs - nowMs + 1,
		);
		return () => window.clearTimeout(timer);
		// chipExpiryTick re-arms the next deadline after the
		// earliest one fires (proof -> report -> held age).
	}, [suppression, statusReceivedMonoMs, chipExpiryTick, notEvaluatedPending.deadlineAtMs]);
	const suppressedNames = (suppression?.suppressedSourceIds ?? []).map(
		(id) => profile?.sources.find((source) => source.id === id)?.name ?? id,
	);
	// Region-share black frame: receivers see black while the
	// share stays up; the sender must see that too, not only a
	// console transition log. Read on the panel's existing
	// render cadence (status poll ~1 Hz); the badge text is
	// state-only and the volatile counters stay out of the
	// poll material key above, so per-frame counts cannot
	// reflow the header. Sustained-black threshold inside the
	// helper keeps the start transient from flashing it.
	const regionCropDiagnostics = (() => {
		try {
			return getRegionCropDiagnostics();
		} catch {
			return null;
		}
	})();
	const regionCropBlackBadge = regionCropBlackBadgeText(regionCropDiagnostics);
	const panelWarnings: Array<string> = [
		// Every simultaneous silence warning shows; none hides another.
		...((status?.silenceWarnings ?? (status?.silenceWarning ? [status.silenceWarning] : []))
			.filter((warning) => warning.silent)
			.map((warning) =>
				warning.kind === 'capture-stalled'
					? `キャプチャ停滞。${warning.message}`
					: `無音です。入力を確認してください。${warning.message}`,
			)),
		...(status?.fixedInputError ? [`入力デバイスから音声を取得できません（無送信）。${status.fixedInputError}`] : []),
		...(status?.lastError ? [`エンジン警告。設定＞スタジオで状態を確認してください。${status.lastError}`] : []),
		...(shareDirectState.mode === 'failed'
			? [
					shareDirectState.reason === 'share-suppression-unproven'
						? '音声共有失敗: 画面共有直接音声との二重化防止（抑止）を確認できません。'
						: '音声共有失敗（未送信）: 共有トラックの送出を確認できません。再試行しています。',
				]
			: []),
		...(monitorState.mode === 'stalled' || monitorState.mode === 'failed'
			? [
					monitorState.reason === 'monitor-pcm-stopped' ||
					monitorState.reason === 'monitor-pcm-timeout'
						? 'Monitor停滞: Master OUTフレームが届いていません（再生停止）。'
						: 'Monitor停滞: 再生コンテキスト／レンダリングが止まっています。',
				]
			: []),
		...((suppressionUnproven &&
			suppression != null &&
			(suppression.screenShareDirect ||
				suppression.audioShareDirectLive ||
				suppression.audioShareSuppressed ||
				(suppression.suppressedSourceIds?.length ?? 0) > 0)) &&
		suppression != null &&
		(suppression.screenShareDirect || suppression.audioShareWanted || suppression.audioShareDirectLive)
			? [
					`抑止未証明: 直接音声とミキサー経路が二重化している可能性があります（${suppressionReportExpired ? '報告が古い（期限切れ）' : `${suppressionVerdictState.verdict}・${suppression.suppressionReason ?? '理由不明'}`}）。`,
				]
			: []),
		// Overlap-unproven exclusion: separation from the
		// direct track is unproven, so the additional input
		// is stopped (excluded from Master) with the reason
		// and counters named; it returns automatically when
		// separation is proven.
		...(suppression?.overlapExcluded === true
			? [
					`重なり未証明のため追加入力を停止中（direct-overlap-unproven-excluded）: 直接音声と分離を証明できないためMasterから除外しています。証明でき次第自動で戻ります。開始${suppression.overlapExcludedStartedEvents ?? '不明'}回・解除${suppression.overlapExcludedReleasedEvents ?? '不明'}回`,
				]
			: []),
		// Retiring capture: replacement withheld behind an
		// unproven join = named no-send for that source.
		...((suppression?.retiringNoSendSources?.length ?? 0) > 0
			? [
					`キャプチャ停止未証明のため無送信中（${suppression?.retiringNoSendSources?.join('・')}）: 旧キャプチャの終了（join）が証明できるまで代替を開始しません。source ${suppression?.retiringCaptureSource ?? '不明'}・retiring ${suppression?.retiringCaptureCount ?? '不明'}件・reaped ${suppression?.retiringCaptureReapedEvents ?? '不明'}回・pending ${suppression?.retiringCapturePendingMs == null ? '不明' : `${Math.round(suppression.retiringCapturePendingMs / 1000)}秒`}・満了 ${suppression?.retiringExpiryEvents ?? '不明'}回・旧世代イベント破棄 ${suppression?.retiringDiscardedEvents ?? '不明'}件`,
				]
			: []),
		// Separation-proof owner blocked the direct share
		// (explicit playback / designated became the default
		// output / unprovable): named stopped state, no
		// attenuated resend of own playback. The helper warns
		// on the blocked verdict itself — a missing reason or
		// missing counters no longer hides the stop, and absent
		// counters read 不明 instead of a fabricated 0.
		...(() => {
			const proofWarning = studioAudioShareProofWarning(
				suppression,
				suppressionSnapshotAgeMs,
				notEvaluatedPending,
			);
			return proofWarning != null ? [proofWarning] : [];
		})(),
		// Poll-hop failure while a share is wanted: named with
		// counters, distinct from the proof verdict itself.
		...((suppression?.audioShareWantedState === 'wanted' ||
			(suppression?.audioShareWantedState == null && suppression?.audioShareWanted === true) ||
			notEvaluatedPending.wantedState === 'wanted') &&
		statusPoll.status !== 'ok' &&
		statusPoll.status !== 'pending' &&
		studioAudioShareProofVerdict(suppression, suppressionSnapshotAgeMs, notEvaluatedPending.ageMs) !== 'blocked'
			? [
					`分離証明未証明: エンジン状態取得${
						statusPoll.status === 'timeout'
							? '期限満了（engine-status-timeout）'
							: statusPoll.status === 'absent-bridge'
								? '不可（ブリッジ不在）'
								: `失敗（${statusPoll.lastError ?? '理由不明'}）`
					}・試行${statusPoll.attempts}回・失敗${statusPoll.failures}回・期限満了${statusPoll.timeouts}回・遅延破棄${statusPoll.discardedLate}回・ブリッジ不在確認${statusPoll.absentChecks}回・古いスナップショット${statusPoll.staleSnapshots}回`,
				]
			: []),
		...(regionCropBlackBadge != null
			? [
					`${regionCropBlackBadge}: 相手には黒画面が届いています。範囲／表示を確認してください（有効な範囲に戻れば自動で復帰します）。${formatRegionCropDiagnostics(regionCropDiagnostics)}`,
				]
			: []),
		...(error != null ? [error] : []),
		...problems,
		...loopWarnings,
	];

	// Popover coordination (MixerPopovers): the panel warning
	// detail is one of the mixer's popovers. Opening any strip
	// selector closes it, opening it closes strip popovers, and
	// an emptied warning list resets it closed so a transient
	// warning cannot resurrect it over an open selector.
	const panelPopoverOwnerId = useId();
	useEffect(() => {
		const onOtherPopoverOpen = (event: Event) => {
			const detail = (event as CustomEvent<MixerPopoverOpenDetail>).detail;
			if (detail != null && detail.owner !== panelPopoverOwnerId) setWarningsOpen(false);
		};
		window.addEventListener(MIXER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
		return () => window.removeEventListener(MIXER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
	}, [panelPopoverOwnerId]);
	useEffect(() => {
		if (!warningsOpen) return;
		window.dispatchEvent(
			new CustomEvent<MixerPopoverOpenDetail>(MIXER_POPOVER_OPEN_EVENT, {
				detail: {owner: panelPopoverOwnerId, kind: 'warnings'},
			}),
		);
	}, [warningsOpen, panelPopoverOwnerId]);
	useEffect(() => {
		if (mixerWarningsShouldReset(warningsOpen, panelWarnings.length)) setWarningsOpen(false);
	}, [warningsOpen, panelWarnings.length]);

	return (
		<aside
			ref={panelCallbackRef}
			className={styles.panel}
			aria-label="ミキサー"
			data-flx="voice.mixer.panel"
			style={{height: `${effectivePanelHeightPx}px`}}
		>
			<div
				className={styles.resizeHandle}
				role="separator"
				aria-orientation="horizontal"
				aria-label="分割の割合を変更"
				aria-valuemin={minPanelHeightPx}
				aria-valuemax={maxPanelHeightPx}
				aria-valuenow={effectivePanelHeightPx}
				aria-valuetext={`${viewportHeightPx > 0 ? Math.round((effectivePanelHeightPx / viewportHeightPx) * 100) : 45}%`}
				tabIndex={0}
				title="分割の割合（ダブルクリックで既定）"
				onPointerDown={onResizePointerDown}
				onDoubleClick={resetPanelHeight}
				onKeyDown={onResizeKeyDown}
				data-flx="voice.mixer.resize-handle"
			>
				<span className={styles.resizeGrip} aria-hidden="true" data-flx="voice.mixer.resize-grip" />
			</div>
			<header className={styles.header} data-flx="voice.mixer.header">
				{profile != null && (() => {
					const designated = parseAudioShareOutput(profile.settings.audioShareOutput);
					const designatedShareability = audioShareOutputShareability(designated, audioShareContext);
					const active = audioShareIsActive(profile.settings, audioShareContext);
					return (
						<>
							<ToggleButton
								active={active}
								label={
								active && shareDirectState.mode === 'failed'
									? 'Audio !'
									: active && shareDirectState.mode === 'suppressed'
										? 'Audio 抑止中'
										: active && shareDirectState.mode === 'proving'
											? 'Audio …'
											: active
												? 'Audio ●'
												: 'Audio'
							}
								title={
									designated == null
										? '音声共有: クリックで共有するアウトプットを指定してください（画面共有・黒画面）'
										: designatedShareability.shareable
											? `音声共有を開始／停止: ${designated.name} を画面共有（黒画面）で直接共有（ルーティング・マスター・PTT経由なし）`
											: `音声共有: 指定（${designated.name}）は共有できません（未指定扱い）: ${designatedShareability.reason}`
								}
								onClick={() => {
									// No designation: never arm enabled, or a
									// later selection would start sharing
									// without an explicit start (picker parity).
									// Guide to the designation select instead of
									// doing nothing: focus it and open its list.
									if (!active && !designatedShareability.shareable) {
										const select = panelRef.current?.querySelector<HTMLSelectElement>(
											'[data-flx="voice.mixer.audio-share-output"]',
										);
										select?.focus();
										try {
											select?.showPicker?.();
										} catch {
											// Focus alone still guides; some
											// platforms reject showPicker.
										}
										return;
									}
									edit((draft) => {
										draft.settings.audioShareEnabled = !active;
									}, true);
								}}
							/>
							<AudioShareOutputSelect
								className={clsx(styles.select, styles.audioShareOutputSelect)}
								designatedRaw={profile.settings.audioShareOutput}
								candidates={audioShareOutputs}
								dataFlxPrefix="voice.mixer"
								onSelect={(selection) =>
									edit((draft) => {
										// Selecting from undesignated never
										// starts sharing by itself, even if a
										// legacy profile left enabled armed; selecting an
										// unproven output device likewise stops instead of
										// arming a share that cannot separate own playback.
										if (
											!isAudioShareOutputShareable(
												parseAudioShareOutput(draft.settings.audioShareOutput),
												audioShareContext,
											) ||
											!isAudioShareOutputShareable(selection, audioShareContext)
										) {
											draft.settings.audioShareEnabled = false;
										}
										draft.settings.audioShareOutput = selection;
									}, true)
								}
							/>
						</>
					);
				})()}
				{/* Playback output = standard output device, one
				    state both ways (not Master OUT send, not the
				    audio-share designated output above). */}
				<PlaybackOutputSelect className={clsx(styles.select, styles.audioShareOutputSelect)} />
				{suppression != null &&
					(suppression.audioShareSuppressed ||
					suppressedNames.length > 0 ||
					(suppressionUnproven &&
						(suppression.screenShareDirect || suppression.audioShareDirectLive)) ||
					(suppression?.suppressionVerdict != null && suppression.suppressionVerdict !== 'none')) && (
						<span
							className={styles.engineStatus}
							role="status"
							title={[
								`判定 ${suppression.suppressionVerdict ?? '不明'}${suppression.suppressionReason ? `（${suppression.suppressionReason}）` : ''}`,
								// Episode peak is the signal proof; the window
								// peak resets every second and reading it as
								// 現在無音 contradicted a signal-proven verdict.
								// Absent peak is 不明, not measured silence.
								suppression.suppressedEpisodePeakDb == null &&
								suppression.suppressedPeakDb == null
									? '抑止ピーク 不明（未測定）'
									: (suppression.suppressedEpisodePeakDb ?? -120) > -120
										? `抑止中の実信号ピーク（エピソード） ${(suppression.suppressedEpisodePeakDb as number).toFixed(1)}dB（除外を実測）・直近 ${suppression.suppressedPeakDb == null ? '不明' : `${suppression.suppressedPeakDb.toFixed(1)}dB`}`
										: '抑止対象は無音（構造的抑止のみ）',
								`経路 ${suppression.suppressedRoutes ?? '不明'}・世代 ${suppression.suppressionGeneration ?? '不明'}・報告 ${suppression.suppressionReportSeq ?? '不明'}`,
								`開始 ${suppression.suppressionStartedEvents ?? '不明'}回・解除 ${suppression.suppressionReleasedEvents ?? '不明'}回・未証明 ${suppression.suppressionUnprovenEvents ?? '不明'}回・重なり除外 ${suppression.overlapExcluded == null ? '不明' : suppression.overlapExcluded ? '停止中' : '解除'}（開始${suppression.overlapExcludedStartedEvents ?? '不明'}回・解除${suppression.overlapExcludedReleasedEvents ?? '不明'}回）・古い報告破棄 ${suppression.suppressionStaleReportsDiscarded ?? '不明'}回・不完全報告破棄 ${suppression.suppressionIncompleteReportsDiscarded ?? '不明'}回`,
								`共有キャプチャ ${suppression.audioShareCaptureLive == null ? '不明' : suppression.audioShareCaptureLive ? (suppression.audioShareCaptureStopping === true ? '停止中（未完了）' : '稼働') : '停止済み'}・証明喪失停止 ${suppression.audioShareProofStopEvents ?? '不明'}回・証明世代 ${suppression.audioShareProofEpisode ?? '不明'}・直接PCM破棄 ${suppression.shareDirectPcmDroppedEvents ?? '不明'}・Discord共有PCM破棄 ${suppression.discordSharePcmDroppedEvents ?? '不明'}`,
								(() => {
									const ageMs = studioSuppressionReportAgeMs(
										suppression,
										suppressionSnapshotAgeMs,
									);
									return ageMs == null || !Number.isFinite(ageMs)
										? '報告鮮度 不明'
										: `報告鮮度 ${Math.round(ageMs)}ms${suppressionReportExpired ? '（古い・期限切れ）' : ''}`;
								})(),
							].join('／')}
							aria-label={`画面共有抑止 ${suppressionUnproven ? `未証明（${suppressionReportExpired ? '古い報告・期限切れ' : '鮮度未測定'}）` : (suppression.suppressionVerdict ?? '判定不明')}・世代 ${suppression.suppressionGeneration ?? '不明'}・報告 ${suppression.suppressionReportSeq ?? '不明'}`}
							tabIndex={0}
							data-flx="voice.mixer.suppression-status"
						>
							{suppression.suppressionVerdict === 'unproven' || suppressionUnproven
								? suppressionReportExpired
									? '抑止未証明（古い報告）'
									: suppressionAgeUnmeasured
										? '抑止未証明（鮮度未測定）'
										: '抑止未証明'
								: '抑止中'}
							{suppression.audioShareSuppressed ? ': 音声共有' : ''}
							{suppressedNames.length > 0 ? ` ${suppressedNames.join('・')}` : ''}
							（{suppression.screenShareDirect ? '画面共有直接音声優先' : '直接音声優先'}・
							{suppressionUnproven
								? `unproven・最終判定 ${suppression.suppressionVerdict ?? '判定不明'}`
								: (suppression.suppressionVerdict ?? '判定不明')}）
						</span>
					)}
				{/* Separation-proof state is readable in normal
				    operation (証明済み included), not only inside a
				    blocked warning: the chip carries the verdict and
				    its title the generation/discard/evaluation
				    counters. Proven state never raises the warning
				    badge; full diagnostics live in 設定＞スタジオ＞
				    音声ブリッジ診断. */}
				{studioAudioShareProofChipVisible(
					suppression,
					suppressionSnapshotAgeMs,
					notEvaluatedPending,
				) && (
					<span
						className={styles.engineStatus}
						role="status"
						tabIndex={0}
						title={`${formatStudioAudioShareProof(suppression, suppressionSnapshotAgeMs, notEvaluatedPending)}／エンジン状態取得 ${statusPoll.status}・試行${statusPoll.attempts}回・失敗${statusPoll.failures}回・期限満了${statusPoll.timeouts}回・遅延破棄${statusPoll.discardedLate}回・ブリッジ不在確認${statusPoll.absentChecks}回・古いスナップショット${statusPoll.staleSnapshots}回`}
						aria-label={`${formatStudioAudioShareProof(suppression, suppressionSnapshotAgeMs, notEvaluatedPending)}。エンジン状態取得 ${statusPoll.status}、試行${statusPoll.attempts}回、失敗${statusPoll.failures}回、期限満了${statusPoll.timeouts}回、遅延破棄${statusPoll.discardedLate}回、古いスナップショット${statusPoll.staleSnapshots}回`}
						data-flx="voice.mixer.audio-share-proof-status"
					>
						{studioAudioShareProofChipText(suppression, suppressionSnapshotAgeMs, notEvaluatedPending)}
					</span>
				)}
				{/* Sustained region-share black frame, named on the
				    sender surface (warning badge carries the detail).
				    State-only text; counters in the title. */}
				{regionCropBlackBadge != null && (
					<span
						className={styles.engineStatus}
						role="status"
						tabIndex={0}
						title={formatRegionCropDiagnostics(regionCropDiagnostics)}
						aria-label={`${regionCropBlackBadge}。相手には黒画面が届いています`}
						data-flx="voice.mixer.region-crop-black-status"
					>
						{regionCropBlackBadge}
					</span>
				)}
				{/* The engine dot is a freshness claim too: a
				    frozen 'ok' poll (panel hidden, hung IPC)
				    kept ● lit on an ancient snapshot. */}
				<span className={styles.engineStatus} role="status" aria-label={status?.running && statusPoll.status === 'ok' && suppressionSnapshotAgeMs <= STUDIO_SUPPRESSION_REPORT_FRESH_MS ? 'エンジン稼働中' : statusPoll.status === 'pending' ? 'エンジン状態未取得' : 'エンジン状態不明（取得失敗・期限切れ）'} title={status?.running && statusPoll.status === 'ok' && suppressionSnapshotAgeMs <= STUDIO_SUPPRESSION_REPORT_FRESH_MS ? 'エンジン稼働中' : `エンジン状態不明（取得 ${statusPoll.status}・古いスナップショット${statusPoll.staleSnapshots}回）`} data-flx="voice.mixer.engine-status">
					{status?.running && statusPoll.status === 'ok' && suppressionSnapshotAgeMs <= STUDIO_SUPPRESSION_REPORT_FRESH_MS ? '●' : '○'}
				</span>
				<span
					className={clsx(styles.saveState, saveState === 'error' && styles.saveStateError)}
					role="status"
					aria-label={saveState === 'saving' ? '保存中' : saveState === 'saved' ? '保存済み' : saveState === 'error' ? '保存エラー（警告バッジ参照）' : undefined}
					title={saveState === 'saving' ? '保存中' : saveState === 'saved' ? '保存済み' : saveState === 'error' ? '保存エラー' : undefined}
					data-flx="voice.mixer.save-state"
				>
					{saveState === 'saving'
						? '…'
						: saveState === 'saved'
							? '✓'
							: saveState === 'error'
								? '!'
								: ''}
				</span>
				<button type="button" className={styles.warningBadge} style={panelWarnings.length === 0 ? {visibility: 'hidden'} : undefined} aria-hidden={panelWarnings.length === 0} tabIndex={panelWarnings.length === 0 ? -1 : 0} aria-label={panelWarnings.length > 0 ? `警告 ${panelWarnings.length}件` : undefined} aria-expanded={warningsOpen} title="警告" onClick={() => {if (panelWarnings.length > 0) setWarningsOpen((v) => !v);}} data-flx="voice.mixer.warning-badge">
					!{panelWarnings.length > 1 ? panelWarnings.length : ''}
				</button>
				<MixerHistoryButtons canUndo={historyRef.current.canUndo} canRedo={historyRef.current.canRedo} onUndo={undo} onRedo={redo} />
				<button
					type="button"
					className={styles.iconButton}
					aria-label="ミキサーを閉じる"
					title="ミキサーを閉じる (Esc)"
					onClick={() => setStudioMixerOpen(false)}
					data-flx="voice.mixer.close"
				>
					<XIcon weight="bold" className={styles.icon} data-flx="voice.mixer.close-icon" />
				</button>
				<MixerMeterProofLine surface="call" />
				{profile != null && <MixerViewControls profile={profile} onEdit={edit} />}
			</header>


			{warningsOpen && panelWarnings.length > 0 && (
				<>
					<button type="button" className={styles.warningsBackdrop} tabIndex={-1} aria-label="警告を閉じる" onClick={() => setWarningsOpen(false)} data-flx="voice.mixer.warnings-backdrop" />
					<div className={styles.warningsPopover} role="alertdialog" aria-label="警告" tabIndex={-1} ref={(el) => el?.focus({preventScroll: true})} onKeyDown={(e) => {if (e.key === 'Escape') {e.stopPropagation(); setWarningsOpen(false);}}} data-flx="voice.mixer.warnings">
					{panelWarnings.map((warning, i) => <p key={i} className={styles.warning} role="alert">{warning}</p>)}
					</div>
				</>
			)}
			{loading && profile == null ? (
				<p className={styles.note} data-flx="voice.mixer.loading">
					…
				</p>
			) : profile == null ? (
				<p className={styles.note} data-flx="voice.mixer.unavailable">
					—
				</p>
			) : (
				<div className={styles.body} data-flx="voice.mixer.body">
					<MixerStripBank
						popoverSurface="call"
						profile={profile}
						levels={levels}
						engineRunning={status == null ? null : status.running}
						silenceSources={(status?.silenceWarnings ?? (status?.silenceWarning ? [status.silenceWarning] : []))
						.filter((warning) => warning.silent)
						.map((warning) => warning.source)}
						captureStallSources={(status?.silenceWarnings ?? (status?.silenceWarning ? [status.silenceWarning] : []))
						.filter((warning) => warning.silent && warning.kind === 'capture-stalled')
						.map((warning) => warning.source)}
						latency={status?.latency == null && (status?.slotFaults?.length ?? 0) === 0 && (status?.loadingSlotIds?.length ?? 0) === 0 ? null : {
							estimatedMs: status?.latency?.path?.estimatedLiveMs ?? status?.latency?.totalMs ?? null,
							pluginMs: status?.latency?.path?.pluginMs ?? status?.latency?.totalMs ?? null,
							compensationMs: status?.latency?.path?.compensationMs ?? null,
							measuredCaptureMs: status?.levels?.captureRingMs ?? null,
							tickLateMs: status?.levels?.tickLateMs ?? null,
							captureMs: status?.latency?.path?.captureRingMs ?? null,
							engineBlockMs: status?.latency?.path?.engineBlockMs ?? null,
							workletMs: status?.latency?.path?.workletMs ?? null,
							// Per-slot fault reasons ride pluginSlots so the
							// slot face shows ! + its specific reason.
							pluginSlots: (() => {
								const faults = new Map((status?.slotFaults ?? []).map((f) => [f.slotId, f.reason]));
								const loadingIds = new Set(status?.loadingSlotIds ?? []);
								const slots = (status?.latency?.slots ?? []).map((slot) => ({
									...slot,
									failed: slot.failed || faults.has(slot.slotId),
									reason: faults.get(slot.slotId),
									loading: slot.loading === true || loadingIds.has(slot.slotId),
								}));
								for (const [slotId, reason] of faults) {
									if (!slots.some((slot) => slot.slotId === slotId)) {
										slots.push({slotId, latencySamples: 0, failed: true, reason, loading: false});
									}
								}
								for (const slotId of loadingIds) {
									if (!slots.some((slot) => slot.slotId === slotId)) {
										slots.push({slotId, latencySamples: 0, failed: false, reason: undefined, loading: true});
									}
								}
								return slots;
							})(),
					}}
						fillHeight
						onEdit={edit}
					/>
				</div>
			)}
		</aside>
	);
}

// ---------------------------------------------------------------------------
// Host: mount once in an always-present layout spot. Owns the keyboard
// Esc-to-close (toggle shortcut is registered in Settings > Keybinds) and portals the panel to body so
// it works identically inside and outside a call.
// ---------------------------------------------------------------------------

export function StudioMixerHost() {
	const open = useStudioMixerOpen();
	const available = isStudioMixerUiVisible() && getStudioApi() != null;

	useEffect(() => {
		if (!available) return;
		const onKeyDown = (event: KeyboardEvent) => {
			try {
				if (event.key === 'Escape' && readMixerOpen()) {
					// Esc closes the innermost layer first: popovers/menus
					// and text editing keep Esc; only a bare Esc closes
					// the mixer itself.
					const target = event.target as HTMLElement | null;
					if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="alertdialog"]') != null) return;
					setStudioMixerOpen(false);
				}
			} catch {
				// Shortcut handling must never break the app.
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [available]);

	if (!available || !open) return null;
	return createPortal(<StudioMixerPanel data-flx="voice.mixer.panel-portal" />, document.body);
}
