// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Studio mixer panel for the call UI (and outside calls).
 *
 * Talks to the main process through the `window.fluxerStudio` preload
 * bridge (channels `fluxer-studio:*`), sharing the exact same studio
 * profile as the スタジオ settings tab: every edit is persisted with
 * `saveProfile`, which reconfigures the native engine immediately.
 *
 * On web (bridge absent) the button and panel render nothing, so the
 * call UI is never affected. All bridge calls are isolated with
 * try/catch and surface as text inside the panel instead of throwing.
 */

import {
	FEEDBACK_LOOP_GAIN_CAP_DB,
	feedbackLoopPath,
	MixerStripBank,
	MixerViewControls,
	ProfileHistory,
} from '@app/features/voice/components/mixer/ChannelStrip';
import styles from '@app/features/voice/components/mixer/StudioMixerPanel.module.css';
import {SlidersHorizontalIcon, XIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

// ---------------------------------------------------------------------------
// Bridge + profile shapes (mirrors fluxer_desktop/src/studio/Types.ts; kept
// local and loose so unknown profile fields round-trip untouched).
// ---------------------------------------------------------------------------

interface StudioSource {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	deviceId?: string | null;
	inputKind?: string;
	targetProcessId?: number | null;
	targetProcessName?: string | null;
	trackName?: string;
	[key: string]: unknown;
}

interface ChannelStrip {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	monitor: boolean;
	monitorGainDb: number;
	busAssignment: string;
	preampPercent?: number;
	outputPreampPercent?: number;
	groupId?: string | null;
	[key: string]: unknown;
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
	outputPreampPercent?: number;
	[key: string]: unknown;
}

interface StudioRoute {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	preFader?: boolean;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	[key: string]: unknown;
}

interface VoiceFxProcessor {
	id: string;
	kind: string;
	enabled: boolean;
	params: Record<string, number>;
	[key: string]: unknown;
}

interface StudioProfile {
	sources: Array<StudioSource>;
	strips: Array<ChannelStrip>;
	buses: Array<StereoBus>;
	routes: Array<StudioRoute>;
	voiceFx: {
		/** Mic capture endpoint id selected in the voice strip I/O section. */
		inputDeviceId?: string | null;
		processors: Array<VoiceFxProcessor>;
		vst3Slots: Array<{id: string; name: string; enabled: boolean; bypassed: boolean; [key: string]: unknown}>;
		[key: string]: unknown;
	};
	/** DAW/app share inputs selected in the DAW strip I/O section (same
	 * fields as the スタジオ settings tab; round-tripped on save). */
	dawShare?: {
		inputKind?: string;
		deviceId?: string | null;
		inputDeviceIds?: Array<string>;
		channelPair?: [number, number];
		targetProcessId?: number | null;
		targetProcessName?: string | null;
		inputs?: Array<unknown>;
		[key: string]: unknown;
	};
	settings: {
		masterGainDb: number;
		masterMuted: boolean;
		masterPan?: number;
		masterSoloSafe?: boolean;
		masterOutputPreampPercent?: number;
		mixerShowInserts?: boolean;
		mixerShowSends?: boolean;
		mixerShowIo?: boolean;
		mixerShowState?: boolean;
		mixerNarrow?: boolean;
		mixerMeterMode?: 'pre' | 'post';
		mixerPeakHold?: '3s' | 'infinite' | 'none';
		mixerPanelHeightPx?: number;
		mixerBottomCollapsed?: boolean;
		audioShareEnabled?: boolean;
		audioShareDestination?: 'fluxer' | 'discord' | 'both';
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

interface EngineStatus {
	running: boolean;
	ready: boolean;
	version: string | null;
	levels: {
		sources?: Array<{sourceId: string; leftDb: number; rightDb: number; state: string}>;
		voiceDb: number;
		liveLeftDb: number;
		liveRightDb: number;
		builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; upwardGainDb?: number; gateOpen?: boolean}>;
	} | null;
	silenceWarning: {source: string; silent: boolean; message: string} | null;
	latency: {totalMs: number} | null;
	lastError: string | null;
	restartCount: number;
	desiredRunning?: boolean;
	stopReason?: string | null;
	activeSources?: Array<string>;
	activity?: {inCall: boolean; liveSharing: boolean; discordSending: boolean; studioUiVisible: boolean};
	monitorMode?: boolean;
}

interface FluxerStudioApi {
	getProfile: () => Promise<unknown>;
	saveProfile: (profile: unknown) => Promise<unknown>;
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
			: {processors: [], vst3Slots: []};
	profile.voiceFx.processors = Array.isArray(profile.voiceFx.processors) ? profile.voiceFx.processors : [];
	profile.voiceFx.vst3Slots = Array.isArray(profile.voiceFx.vst3Slots) ? profile.voiceFx.vst3Slots : [];
	profile.settings =
		profile.settings != null && typeof profile.settings === 'object'
			? profile.settings
			: {masterGainDb: 0, masterMuted: false};
	return profile;
}

function unwrapProblems(raw: unknown): Array<string> {
	if (raw == null || typeof raw !== 'object') return [];
	const problems = (raw as Record<string, unknown>).problems;
	return Array.isArray(problems) ? problems.filter((p): p is string => typeof p === 'string') : [];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const clamp = (value: number, min: number, max: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

export const MIXER_PANEL_MIN_HEIGHT_PX = 320;
export const MIXER_PANEL_MAX_HEIGHT_PX = 1600;
/** Space always left above the panel so the drag handle and the call
 * bar stay reachable; without it a tall panel can cover its own handle
 * and become impossible to shrink back. */
export const MIXER_PANEL_RESERVED_TOP_PX = 96;
export const MIXER_PANEL_MAX_VIEWPORT_RATIO = 0.85;

export function mixerPanelMaxHeightPx(viewportHeightPx?: number): number {
	const viewport =
		viewportHeightPx ?? (typeof window !== 'undefined' ? window.innerHeight : Number.NaN);
	if (!Number.isFinite(viewport) || viewport <= 0) return MIXER_PANEL_MAX_HEIGHT_PX;
	return Math.max(
		160,
		Math.min(
			MIXER_PANEL_MAX_HEIGHT_PX,
			Math.floor(viewport * MIXER_PANEL_MAX_VIEWPORT_RATIO),
			Math.floor(viewport - MIXER_PANEL_RESERVED_TOP_PX),
		),
	);
}

export function mixerPanelMinHeightPx(viewportHeightPx?: number): number {
	// On very short viewports the minimum yields to the maximum, so the
	// reserved strip above the panel is never sacrificed.
	return Math.min(MIXER_PANEL_MIN_HEIGHT_PX, mixerPanelMaxHeightPx(viewportHeightPx));
}

export function clampMixerHeight(px: number, viewportHeightPx?: number): number {
	return Math.round(
		clamp(px, mixerPanelMinHeightPx(viewportHeightPx), mixerPanelMaxHeightPx(viewportHeightPx)),
	);
}

// ---------------------------------------------------------------------------
// Open state: module store + localStorage, shared by every button/host.
// ---------------------------------------------------------------------------

const OPEN_STORAGE_KEY = 'fluxer-studio-mixer-open';
const openListeners = new Set<() => void>();
let mixerOpen: boolean | null = null;

function readMixerOpen(): boolean {
	if (mixerOpen == null) {
		try {
			mixerOpen = window.localStorage.getItem(OPEN_STORAGE_KEY) === '1';
		} catch {
			mixerOpen = false;
		}
	}
	return mixerOpen;
}

export function setStudioMixerOpen(open: boolean): void {
	mixerOpen = open;
	try {
		window.localStorage.setItem(OPEN_STORAGE_KEY, open ? '1' : '0');
	} catch {
		// Persistence is best-effort.
	}
	for (const listener of openListeners) listener();
}

export function toggleStudioMixer(): void {
	setStudioMixerOpen(!readMixerOpen());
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
	if (getStudioApi() == null) return null;
	return (
		<button
			type="button"
			className={clsx(className, open && activeClassName)}
			onClick={toggleStudioMixer}
			aria-label="ミキサー"
			aria-pressed={open}
			title="ミキサー (Ctrl+Shift+M)"
			data-flx="voice.mixer.studio-mixer-button"
		>
			<SlidersHorizontalIcon weight="bold" className={iconClassName} data-flx="voice.mixer.studio-mixer-button.icon" />
		</button>
	);
}

// ---------------------------------------------------------------------------
// Small controls
// ---------------------------------------------------------------------------

function NumericInput({
	value,
	min,
	max,
	step,
	unit,
	label,
	onChange,
}: {
	value: number;
	min: number;
	max: number;
	step: number;
	unit?: string;
	label: string;
	onChange: (value: number) => void;
}) {
	const [text, setText] = useState<string | null>(null);
	return (
		<span className={styles.numeric} data-flx="voice.mixer.numeric">
			<input
				type="number"
				className={styles.numericInput}
				aria-label={label}
				min={min}
				max={max}
				step={step}
				value={text ?? String(Math.round(value * 100) / 100)}
				onChange={(event) => {
					setText(event.target.value);
					const parsed = Number.parseFloat(event.target.value);
					if (Number.isFinite(parsed)) onChange(clamp(parsed, min, max));
				}}
				onBlur={() => setText(null)}
				data-flx="voice.mixer.numeric-input"
			/>
			{unit != null && (
				<span className={styles.unit} data-flx="voice.mixer.numeric-unit">
					{unit}
				</span>
			)}
		</span>
	);
}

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

const DESTINATION_LABELS: Record<string, string> = {
	'fluxer-voice': 'Fluxer通話',
	'fluxer-live': 'Fluxer Live',
	'discord-bot': 'Discord Bot',
	'local-monitor': 'ローカルモニター',
};


// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

function StudioMixerPanel() {
	const [profile, setProfile] = useState<StudioProfile | null>(null);
	const [status, setStatus] = useState<EngineStatus | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [problems, setProblems] = useState<Array<string>>([]);
	const [loading, setLoading] = useState(true);
	const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
	const [savedAt, setSavedAt] = useState<string | null>(null);
	const panelRef = useRef<HTMLElement | null>(null);
	// Resizable panel height (top-edge drag / arrow keys on the handle),
	// persisted as settings.mixerPanelHeightPx in the shared profile.
	// 0/absent = stylesheet default height.
	const [panelHeightPx, setPanelHeightPx] = useState<number | null>(null);
	const [viewportHeightPx, setViewportHeightPx] = useState<number>(() =>
		typeof window !== 'undefined' ? window.innerHeight : 0,
	);
	const maxPanelHeightPx = mixerPanelMaxHeightPx(viewportHeightPx || undefined);
	const minPanelHeightPx = mixerPanelMinHeightPx(viewportHeightPx || undefined);
	const heightLoadedRef = useRef(false);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingProfileRef = useRef<StudioProfile | null>(null);

	const saveInFlightRef = useRef(false);
	const historyRef = useRef(new ProfileHistory<StudioProfile>());
	const lastEditAtRef = useRef(0);
	const [, setHistoryTick] = useState(0);
	const loadSeqRef = useRef(0);
	const editSeqRef = useRef(0);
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
			const result = await api.saveProfile(pending);
			setProblems(unwrapProblems(result));
			setError(null);
			setSaveState('saved');
			setSavedAt(new Date().toLocaleTimeString('ja-JP', {hour12: false}));
		} catch (saveError) {
			// Requeue so closing/retrying does not lose the edit; a newer
			// pending edit (whole profile) supersedes this one.
			if (pendingProfileRef.current == null) pendingProfileRef.current = pending;
			setSaveState('error');
			setError(`エラー: 保存に失敗しました: ${errorText(saveError)}`);
		} finally {
			saveInFlightRef.current = false;
			if (pendingProfileRef.current != null) void flushSave();
		}
	}, []);

	const scheduleSave = useCallback(
		(next: StudioProfile, immediate = false) => {
			pendingProfileRef.current = next;
			setSaveState('saving');
			if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
			if (immediate) {
				void flushSave();
			} else {
				// Slider drags: coalesce, but still reflect in the engine fast.
				saveTimerRef.current = setTimeout(() => void flushSave(), 120);
			}
		},
		[flushSave],
	);

	/** Apply an edit optimistically and persist the whole shared profile. */
	const profileRef = useRef<StudioProfile | null>(null);
	profileRef.current = profile;
	const edit = useCallback(
		(mutator: (draft: StudioProfile) => void, immediate = false) => {
			const current = profileRef.current;
			if (current == null) return;
			const draft = JSON.parse(JSON.stringify(current)) as StudioProfile;
			try {
				mutator(draft);
			} catch (editError) {
				setError(`エラー: 編集に失敗しました: ${errorText(editError)}`);
				return;
			}
			const now = Date.now();
			if (immediate || now - lastEditAtRef.current > 800) historyRef.current.push(current);
			lastEditAtRef.current = now;
			setHistoryTick((t) => t + 1);
			editSeqRef.current += 1;
			profileRef.current = draft;
			setProfile(draft);
			scheduleSave(draft, immediate);
		},
		[scheduleSave],
	);

	const applyHistory = useCallback((next: StudioProfile | null) => {
		if (next == null) return;
		editSeqRef.current += 1;
		profileRef.current = next;
		setProfile(next);
		const saved = next.settings.mixerPanelHeightPx;
		setPanelHeightPx(typeof saved === 'number' && saved > 0 ? clampMixerHeight(saved) : null);
		setHistoryTick((t) => t + 1);
		scheduleSave(next, true);
	}, [scheduleSave]);
	const undo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.undo(cur)); }, [applyHistory]);
	const redo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.redo(cur)); }, [applyHistory]);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
			else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [undo, redo]);

	const load = useCallback(async () => {
		const seq = ++loadSeqRef.current;
		const editSeqAtStart = editSeqRef.current;
		const api = getStudioApi();
		if (api == null) {
			setError('スタジオ機能はデスクトップ版でのみ利用できます。');
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			const loaded = unwrapProfile(await api.getProfile());
			// A newer load, or edits made while loading, win over this
			// stale snapshot (whole-profile saves would otherwise revert).
			if (seq !== loadSeqRef.current || editSeqRef.current !== editSeqAtStart) return;
			if (loaded == null) throw new Error('プロファイルの形式が不正です');
			setProfile(loaded);
			if (!heightLoadedRef.current) {
				heightLoadedRef.current = true;
				const saved = loaded.settings.mixerPanelHeightPx;
				if (typeof saved === 'number' && saved > 0) setPanelHeightPx(clampMixerHeight(saved));
			}
			setError(null);
		} catch (loadError) {
			if (seq === loadSeqRef.current) {
				setError(`プロファイルの読み込みに失敗しました: ${errorText(loadError)}`);
			}
		} finally {
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	// Monitor mode: opening the mixer starts capture+meters outside a
	// call (no publish). Partial activity merge in main preserves call flags.
	useEffect(() => {
		const api = getStudioApi();
		void api?.updateActivity?.({studioUiVisible: true, source: 'mixer'}).catch(() => undefined);
		return () => { void getStudioApi()?.updateActivity?.({studioUiVisible: false, source: 'mixer'}).catch(() => undefined); };
	}, []);

	// Engine status / levels / silence warning polling while open.
	useEffect(() => {
		let cancelled = false;
		let pollInFlight = false;
		const poll = async () => {
			if (pollInFlight) return;
			pollInFlight = true;
			const api = getStudioApi();
			if (api == null) return;
			try {
				const raw = (await api.engineStatus()) as EngineStatus | null;
				if (!cancelled) setStatus(raw != null && typeof raw === 'object' ? raw : null);
			} catch {
				if (!cancelled) setStatus(null);
			} finally {
				pollInFlight = false;
			}
		};
		void poll();
		const timer = setInterval(() => void poll(), 250);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, []);


	// Flush any pending slider edit when the panel closes/unmounts.
	useEffect(
		() => () => {
			if (saveTimerRef.current != null) clearTimeout(saveTimerRef.current);
			void flushSave();
		},
		[flushSave],
	);

	// Keep the panel restorable when the window shrinks: track the
	// viewport and clamp any height that no longer leaves the reserved
	// strip (drag handle + call bar) visible, persisting the clamp.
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

	useEffect(() => {
		if (panelHeightPx == null || viewportHeightPx <= 0) return;
		const clamped = clampMixerHeight(panelHeightPx, viewportHeightPx);
		if (clamped === panelHeightPx) return;
		setPanelHeightPx(clamped);
		if (profileRef.current != null) {
			edit((draft) => {
				draft.settings.mixerPanelHeightPx = clamped;
			});
		}
	}, [panelHeightPx, viewportHeightPx, edit]);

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
		edit((draft) => {
			draft.settings.mixerPanelHeightPx = 0;
		});
	}, [edit]);

	const onResizePointerDown = useCallback(
		(event: React.PointerEvent<HTMLDivElement>) => {
			event.preventDefault();
			const startY = event.clientY;
			const startHeight = panelRef.current?.clientHeight ?? panelHeightPx ?? 720;
			const target = event.currentTarget;
			target.setPointerCapture?.(event.pointerId);
			const onMove = (move: PointerEvent) => {
				// Panel is anchored to the bottom: dragging up grows it.
				setPanelHeightPx(clampMixerHeight(startHeight + (startY - move.clientY)));
			};
			const onUp = (up: PointerEvent) => {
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

	const levels = status?.levels ?? null;
	const sourceName = (id: string) =>
		profile?.sources.find((source) => source.id === id)?.name ??
		profile?.buses.find((bus) => bus.id === id)?.name ??
		DESTINATION_LABELS[id] ??
		id;

	return (
		<aside
			ref={panelRef}
			className={styles.panel}
			aria-label="ミキサー"
			data-flx="voice.mixer.panel"
			style={
				panelHeightPx != null
					? {
							height: `min(${panelHeightPx}px, 85vh, calc(100vh - 6rem))`,
							minHeight: 'min(20rem, 85vh, calc(100vh - 6rem))',
							maxHeight: 'min(85vh, calc(100vh - 6rem))',
						}
					: undefined
			}
		>
			<div
				className={styles.resizeHandle}
				role="separator"
				aria-orientation="horizontal"
				aria-label="ミキサーの高さを変更（上下キー、Shiftで大きく、Home/Endで最小/最大、ダブルクリックで既定に戻す）"
				aria-valuemin={minPanelHeightPx}
				aria-valuemax={maxPanelHeightPx}
				aria-valuenow={panelHeightPx ?? undefined}
				tabIndex={0}
				title="ドラッグまたは上下キーでミキサーの高さを変更（ダブルクリックで既定に戻す）"
				onPointerDown={onResizePointerDown}
				onDoubleClick={resetPanelHeight}
				onKeyDown={onResizeKeyDown}
				data-flx="voice.mixer.resize-handle"
			>
				<span className={styles.resizeGrip} aria-hidden="true" data-flx="voice.mixer.resize-grip" />
			</div>
			<header className={styles.header} data-flx="voice.mixer.header">
				<span className={styles.title} data-flx="voice.mixer.title">
					ミキサー
				</span>
				{profile != null && (
					<ToggleButton
						active={profile.settings.audioShareEnabled === true}
						label={
							profile.settings.audioShareEnabled === true
								? `オーディオ共有中（${profile.settings.audioShareDestination === 'discord' ? 'Discord' : profile.settings.audioShareDestination === 'both' ? 'Fluxer+Discord' : 'Fluxer'}）`
								: 'オーディオ共有'
						}
						title="画面共有とは別枠の音声専用共有を開始/停止（共有先は設定＞スタジオ＞オーディオ共有）"
						onClick={() =>
							edit((draft) => {
								draft.settings.audioShareEnabled = draft.settings.audioShareEnabled !== true;
							}, true)
						}
					/>
				)}
				<span className={styles.engineStatus} data-flx="voice.mixer.engine-status">
					{status == null
						? 'エンジン状態不明'
						: status.running
							? `エンジン: 稼働中（有効）${status.activity?.inCall ? '・通話接続中' : status.monitorMode ? '・モニター' : ''}${status.ready ? '' : '・準備中'}${status.version != null ? ` v${status.version}` : ''}${
									status.latency != null ? ` / レイテンシ ${status.latency.totalMs.toFixed(1)} ms` : ''
								}`
							: `エンジン: 停止中（${status.stopReason ?? 'ミキサー表示でモニター起動します'}）${
									status.activeSources != null && status.activeSources.length > 0
										? ` / 起動要因: ${status.activeSources.join(', ')}`
										: ''
								}`}
				</span>
				<span
					className={clsx(styles.saveState, saveState === 'error' && styles.saveStateError)}
					role="status"
					data-flx="voice.mixer.save-state"
				>
					{saveState === 'saving'
						? '保存中…'
						: saveState === 'saved'
							? `保存・反映しました${savedAt != null ? ` ${savedAt}` : ''}`
							: saveState === 'error'
								? 'エラー: 保存失敗'
								: ''}
				</span>
				<button type="button" className={styles.iconButton} aria-label="元に戻す" title="元に戻す (Ctrl+Z)" disabled={!historyRef.current.canUndo} onClick={undo} data-flx="voice.mixer.undo">↩</button>
				<button type="button" className={styles.iconButton} aria-label="やり直す" title="やり直す (Ctrl+Y)" disabled={!historyRef.current.canRedo} onClick={redo} data-flx="voice.mixer.redo">↪</button>
				<button
					type="button"
					className={styles.iconButton}
					aria-label="再読み込み"
					title="プロファイルを再読み込み"
					onClick={() => void load()}
					data-flx="voice.mixer.reload"
				>
					↻
				</button>
				<button
					type="button"
					className={styles.iconButton}
					aria-label="ミキサーを閉じる"
					onClick={() => setStudioMixerOpen(false)}
					data-flx="voice.mixer.close"
				>
					<XIcon weight="bold" className={styles.icon} data-flx="voice.mixer.close-icon" />
				</button>
			</header>
			{profile != null && (
				<div className={styles.viewRow} data-flx="voice.mixer.view-row">
					<MixerViewControls profile={profile} onEdit={edit} />
				</div>
			)}

			{status?.silenceWarning?.silent && (
				<p className={styles.warning} role="alert" data-flx="voice.mixer.silence-warning">
					警告: 無音 — {status.silenceWarning.message}
				</p>
			)}
			{status?.lastError != null && status.lastError !== '' && (
				<p className={styles.warning} data-flx="voice.mixer.engine-error">
					エラー: エンジン {status.lastError}
				</p>
			)}
			{error != null && (
				<p className={styles.error} role="alert" data-flx="voice.mixer.error">
					{error}
				</p>
			)}
			{problems.map((problem, index) => (
				<p key={`${problem}-${index}`} className={styles.warning} data-flx="voice.mixer.problem">
					{problem}
				</p>
			))}

			{loading && profile == null ? (
				<p className={styles.note} data-flx="voice.mixer.loading">
					読み込み中…
				</p>
			) : profile == null ? (
				<p className={styles.note} data-flx="voice.mixer.unavailable">
					ミキサーを利用できません。
				</p>
			) : (
				<div className={styles.body} data-flx="voice.mixer.body">
					<MixerStripBank
						profile={profile}
						levels={levels}
						engineRunning={status == null ? null : status.running}
						silenceSilent={status?.silenceWarning?.silent === true}
						latencyMs={status?.latency?.totalMs ?? null}
						fillHeight
						onEdit={edit}
					/>
					<div className={styles.bottomArea} data-flx="voice.mixer.bottom-area">
					<button type="button" className={styles.bottomToggle} aria-expanded={profile.settings.mixerBottomCollapsed === false} title="説明・詳細設定の表示切替（ストリップ優先、状態は保存されます）" onClick={() => edit((draft) => {draft.settings.mixerBottomCollapsed = draft.settings.mixerBottomCollapsed === false;}, true)} data-flx="voice.mixer.bottom-toggle">
						{profile.settings.mixerBottomCollapsed === false ? '▾' : '▸'} 説明・詳細設定（ルーティング詳細／インサート説明）
					</button>
					{profile.settings.mixerBottomCollapsed === false && (
					<div className={styles.bottomContent} data-flx="voice.mixer.bottom-content">
<p className={styles.note} data-flx="voice.mixer.meter-note">
						信号順序（直接入力＝声ストリップのみ）: 入力→入力プリアンプ→インサートチェーン（内蔵/VST3混在）→Preセンド→ミュート→フェーダー→Postセンド→出力プリアンプ→出力。音声処理（内蔵インサート＋VST3チェーン）は直接入力（声）専用で、DAW共有／アプリ音声／バス／マスターには処理チェーンも処理設定もありません（プリアンプ・フェーダー・パン・ミュート・ソロ・ルーティング・センド、マスターはトリムのみ）。プリアンプは入出力とも内蔵常設（入力/バスは両方、マスターは出力のみ）で、出力プリアンプはメイン出力のみをトリムし、センドレベルは変わりません。ゲートは常設ではなく直接入力専用チェーンの内蔵インサートです。声ストリップのインサート欄で内蔵ゲートを追加し、ドラッグ／Alt+上下キーで任意の位置へ並び替えます。メーターはエンジン計測の入力ソース別レベルです。ミキサー表示中は通話外でもモニターモードでキャプチャし（送信はしません）、入力・ルーティング変更は即時反映されます。マスターは右端に固定されます。
					</p>
					<details className={styles.section} data-flx="voice.mixer.routes">
						<summary className={styles.sectionTitle} data-flx="voice.mixer.routes-title">
							ルーティング（詳細）
						</summary>
						<p className={styles.note} data-flx="voice.mixer.routes-note">
							出力（出力ループバック／アプリ出力／バス出力）を入力に割り当てることは正規の使い方です。実際にフィードバック循環になる割当だけ警告し、経路表示＋実効ゲイン上限{FEEDBACK_LOOP_GAIN_CAP_DB}dB＋ワンクリックミュートで対処します。割当は保持され自動無効化されません。
						</p>
						{profile.routes.map((route) => {
							const loop =
								route.enabled && !route.muted
									? feedbackLoopPath(
											profile.routes.filter((candidate) => candidate.id !== route.id),
											route.fromId,
											route.toId,
										)
									: null;
							const effectiveGainDb =
								loop != null ? Math.min(route.gainDb, FEEDBACK_LOOP_GAIN_CAP_DB) : route.gainDb;
							return (
							<div key={route.id} className={styles.row} data-flx="voice.mixer.route">
								<label className={styles.routeLabel} data-flx="voice.mixer.route-label">
									<input
										type="checkbox"
										checked={route.enabled}
										onChange={(event) =>
											edit((draft) => {
												const target = draft.routes.find((r) => r.id === route.id);
												if (target) target.enabled = event.target.checked;
											}, true)
										}
										data-flx="voice.mixer.route-checkbox"
									/>
									{sourceName(route.fromId)} → {sourceName(route.toId)}
								</label>
								<NumericInput
									value={effectiveGainDb}
									min={-60}
									max={loop != null ? FEEDBACK_LOOP_GAIN_CAP_DB : 12}
									step={0.5}
									unit="dB"
									label={`${sourceName(route.fromId)} から ${sourceName(route.toId)} へのゲイン`}
									onChange={(gainDb) =>
										edit((draft) => {
											const target = draft.routes.find((r) => r.id === route.id);
											if (target) {
												target.gainDb =
													loop != null ? Math.min(gainDb, FEEDBACK_LOOP_GAIN_CAP_DB) : gainDb;
											}
										})
									}
								/>
								{loop != null && (
									<span role="alert" data-flx="voice.mixer.route-loop-warning">
										⚠ フィードバック循環: {loop.map(sourceName).join(' → ')}（割当保持・実効上限
										{FEEDBACK_LOOP_GAIN_CAP_DB}dB、保存値 {route.gainDb}dB）{' '}
										<button
											type="button"
											onClick={() =>
												edit((draft) => {
													const target = draft.routes.find((r) => r.id === route.id);
													if (target) target.muted = true;
												}, true)
											}
											data-flx="voice.mixer.route-loop-mute"
										>
											ワンクリックでミュート
										</button>
									</span>
								)}
							</div>
							);
						})}
					</details>

					<details className={styles.section} open data-flx="voice.mixer.insert-note">
						<summary className={styles.sectionTitle} data-flx="voice.mixer.insert-note-title">
							直接入力（声）専用インサート（内蔵ゲート／EQ／コンプレッサー／リミッター＋VST3）
						</summary>
						<p className={styles.note} data-flx="voice.mixer.insert-note-body">
							音声処理は直接入力（声）専用です。DAW共有／アプリ音声／バス／マスターにはインサートも処理設定もありません。ゲートは常設段ではなく、直接入力専用チェーンへ追加する内蔵ゲートです。声ストリップのインサート欄下のピッカーで「内蔵ゲート」を選んで追加し、スロットのドラッグまたはフォーカスしてAlt+↑／Alt+↓で任意の位置へ並び替えます（パラメータは保持されます）。内蔵4種はすべて「内蔵」表示でVST3ではなくレイテンシ0です。しきい値・アタック・ホールド・リリース・レンジの編集と開閉／GR表示は設定＞スタジオ＞直接入力（声）専用インサートチェーンの各段エディタで行います。合計レイテンシは並び替え・追加・削除のたびに再計算され、ヘッダーと各ストリップのエンジン行に表示されます。
						</p>
					</details>
					</div>
					)}
					</div>
				</div>
			)}
			<footer className={styles.footer} data-flx="voice.mixer.footer">
				Ctrl+Shift+M: 表示/非表示 ・ Esc: 閉じる ・ 上端ドラッグ/上下キー: 高さ変更 ・ Alt+クリック: フェーダー0dB/パン中央/入出力プリアンプ100% ・ インサート: 空きクリックでプラグイン一覧／使用中クリックでメニュー／ダブルクリックでエディタ／ドラッグ・Alt+↑↓で並び替え（声のみ） ・ センド空きクリックで送り先一覧 ・ Shift+ドラッグ: 微調整 ・ 変更は即時保存・エンジンへ反映されます
			</footer>
		</aside>
	);
}

// ---------------------------------------------------------------------------
// Host: mount once in an always-present layout spot. Owns the keyboard
// shortcut (Ctrl/Cmd+Shift+M, Esc closes) and portals the panel to body so
// it works identically inside and outside a call.
// ---------------------------------------------------------------------------

export function StudioMixerHost() {
	const open = useStudioMixerOpen();
	const available = getStudioApi() != null;

	useEffect(() => {
		if (!available) return;
		const onKeyDown = (event: KeyboardEvent) => {
			try {
				if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'm') {
					const target = event.target as HTMLElement | null;
					const typing =
						target != null &&
						(target.tagName === 'TEXTAREA' || target.isContentEditable === true);
					if (typing) return;
					event.preventDefault();
					toggleStudioMixer();
				} else if (event.key === 'Escape' && readMixerOpen()) {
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
