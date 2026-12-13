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
	[key: string]: unknown;
}

interface StereoBus {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	[key: string]: unknown;
}

interface StudioRoute {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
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
	voiceFx: {processors: Array<VoiceFxProcessor>; [key: string]: unknown};
	settings: {
		gateEnabled: boolean;
		gateThresholdDb: number;
		masterGainDb: number;
		masterMuted: boolean;
		audioShareEnabled?: boolean;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

interface EngineStatus {
	running: boolean;
	ready: boolean;
	version: string | null;
	levels: {voiceDb: number; liveLeftDb: number; liveRightDb: number} | null;
	silenceWarning: {source: string; silent: boolean; message: string} | null;
	latency: {totalMs: number} | null;
	lastError: string | null;
	restartCount: number;
}

interface FluxerStudioApi {
	getProfile: () => Promise<unknown>;
	saveProfile: (profile: unknown) => Promise<unknown>;
	engineStatus: () => Promise<unknown>;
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
			: {processors: []};
	profile.voiceFx.processors = Array.isArray(profile.voiceFx.processors) ? profile.voiceFx.processors : [];
	profile.settings =
		profile.settings != null && typeof profile.settings === 'object'
			? profile.settings
			: {gateEnabled: true, gateThresholdDb: -45, masterGainDb: 0, masterMuted: false};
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

function GainControl({
	value,
	label,
	onChange,
}: {
	value: number;
	label: string;
	onChange: (value: number) => void;
}) {
	return (
		<span className={styles.gainControl} data-flx="voice.mixer.gain-control">
			<input
				type="range"
				className={styles.slider}
				aria-label={label}
				min={-60}
				max={12}
				step={0.5}
				value={clamp(value, -60, 12)}
				onChange={(event) => onChange(Number.parseFloat(event.target.value))}
				data-flx="voice.mixer.gain-slider"
			/>
			<NumericInput value={value} min={-60} max={12} step={0.5} unit="dB" label={label} onChange={onChange} />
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

/** Level meter: engine only reports voice-bus and live-bus (L/R) levels.
 * Colour zones (green/yellow/red) + peak hold + numeric + text state, so
 * level is never conveyed by colour alone (ui_optimization). */
function LevelMeter({db, label}: {db: number | null; label: string}) {
	const percent = db == null || !Number.isFinite(db) ? 0 : clamp(((db + 60) / 60) * 100, 0, 100);
	const [peakDb, setPeakDb] = useState<number | null>(null);
	const peakAtRef = useRef(0);
	useEffect(() => {
		if (db == null || !Number.isFinite(db)) return;
		const now = Date.now();
		setPeakDb((current) => {
			if (current == null || db >= current || now - peakAtRef.current > 1500) {
				peakAtRef.current = now;
				return db;
			}
			return current;
		});
	}, [db]);
	const peakPercent = peakDb == null ? 0 : clamp(((peakDb + 60) / 60) * 100, 0, 100);
	const stateText =
		db == null || !Number.isFinite(db) || db <= -59
			? '無音'
			: db > -3
				? 'クリップ注意'
				: db > -12
					? '大きい'
					: '適正';
	return (
		<span className={styles.meterWrap} title={`${label}: ${stateText}`} data-flx="voice.mixer.meter">
			<span className={styles.meterTrack} data-flx="voice.mixer.meter-track">
				<span className={styles.meterClip} style={{width: `${percent}%`}} data-flx="voice.mixer.meter-clip">
					<span className={styles.meterFill} data-flx="voice.mixer.meter-fill" />
				</span>
				{peakDb != null && (
					<span
						className={styles.meterPeak}
						style={{insetInlineStart: `calc(${peakPercent}% - 0.0625rem)`}}
						data-flx="voice.mixer.meter-peak"
					/>
				)}
			</span>
			<span className={styles.meterValue} data-flx="voice.mixer.meter-value">
				{db == null || !Number.isFinite(db) ? '—' : `${db.toFixed(1)} dB`} {stateText}
			</span>
		</span>
	);
}

const DESTINATION_LABELS: Record<string, string> = {
	'fluxer-voice': 'Fluxer通話',
	'fluxer-live': 'Fluxer Live',
	'discord-bot': 'Discord Bot',
	'local-monitor': 'ローカルモニター',
};

const BUS_ASSIGNMENTS: Array<{value: string; label: string}> = [
	{value: 'voice', label: '声'},
	{value: 'mix', label: 'Mix'},
	{value: 'discord', label: 'Discord'},
	{value: 'monitor', label: 'モニター'},
];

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
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingProfileRef = useRef<StudioProfile | null>(null);

	const flushSave = useCallback(async () => {
		const pending = pendingProfileRef.current;
		pendingProfileRef.current = null;
		if (pending == null) return;
		const api = getStudioApi();
		if (api == null) return;
		setSaveState('saving');
		try {
			const result = await api.saveProfile(pending);
			setProblems(unwrapProblems(result));
			setError(null);
			setSaveState('saved');
			setSavedAt(new Date().toLocaleTimeString('ja-JP', {hour12: false}));
		} catch (saveError) {
			setSaveState('error');
			setError(`エラー: 保存に失敗しました: ${errorText(saveError)}`);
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
			profileRef.current = draft;
			setProfile(draft);
			scheduleSave(draft, immediate);
		},
		[scheduleSave],
	);

	const load = useCallback(async () => {
		const api = getStudioApi();
		if (api == null) {
			setError('スタジオ機能はデスクトップ版でのみ利用できます。');
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			const loaded = unwrapProfile(await api.getProfile());
			if (loaded == null) throw new Error('プロファイルの形式が不正です');
			setProfile(loaded);
			setError(null);
		} catch (loadError) {
			setError(`プロファイルの読み込みに失敗しました: ${errorText(loadError)}`);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	// Engine status / levels / silence warning polling while open.
	useEffect(() => {
		let cancelled = false;
		const poll = async () => {
			const api = getStudioApi();
			if (api == null) return;
			try {
				const raw = (await api.engineStatus()) as EngineStatus | null;
				if (!cancelled) setStatus(raw != null && typeof raw === 'object' ? raw : null);
			} catch {
				if (!cancelled) setStatus(null);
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

	const levels = status?.levels ?? null;
	const liveDb = levels == null ? null : Math.max(levels.liveLeftDb, levels.liveRightDb);
	const sourceName = (id: string) =>
		profile?.sources.find((source) => source.id === id)?.name ??
		profile?.buses.find((bus) => bus.id === id)?.name ??
		DESTINATION_LABELS[id] ??
		id;
	const stripMeterDb = (source: StudioSource | undefined) =>
		source?.kind === 'voice-mic' || source?.kind === 'microphone' ? (levels?.voiceDb ?? null) : liveDb;
	const busMeterDb = (bus: StereoBus) =>
		bus.id === 'voice-bus' ? (levels?.voiceDb ?? null) : bus.id === 'monitor-bus' || bus.id === 'record-bus' ? null : liveDb;

	return (
		<aside className={styles.panel} aria-label="ミキサー" data-flx="voice.mixer.panel">
			<header className={styles.header} data-flx="voice.mixer.header">
				<span className={styles.title} data-flx="voice.mixer.title">
					ミキサー
				</span>
				{profile != null && (
					<ToggleButton
						active={profile.settings.audioShareEnabled === true}
						label={profile.settings.audioShareEnabled === true ? 'オーディオ共有中' : 'オーディオ共有'}
						title="画面共有とは別枠の音声専用共有を開始/停止"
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
							? `エンジン: 稼働中（有効）${status.ready ? '' : '・準備中'}${status.version != null ? ` v${status.version}` : ''}${
									status.latency != null ? ` / レイテンシ ${status.latency.totalMs.toFixed(1)} ms` : ''
								}`
							: 'エンジン: 停止中（無効・通話外は省電力のため停止）'}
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
			{problems.map((problem) => (
				<p key={problem} className={styles.warning} data-flx="voice.mixer.problem">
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
					<section className={styles.section} data-flx="voice.mixer.inputs">
						<h3 className={styles.sectionTitle} data-flx="voice.mixer.inputs-title">
							入力
						</h3>
						{profile.strips.map((strip) => {
							const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
							const name = source?.name ?? strip.sourceId;
							const isDaw = source?.kind === 'daw-share';
							return (
								<div key={strip.sourceId} className={styles.strip} data-flx="voice.mixer.strip">
									<div className={styles.stripHeader} data-flx="voice.mixer.strip-header">
										<span className={styles.stripName} data-flx="voice.mixer.strip-name">
											{name}
										</span>
										<LevelMeter db={stripMeterDb(source)} label={`${name} レベル（バス計測）`} />
									</div>
									<div className={styles.row} data-flx="voice.mixer.strip-gain-row">
										<span className={styles.rowLabel} data-flx="voice.mixer.strip-gain-label">
											ゲイン
										</span>
										<GainControl
											value={strip.gainDb}
											label={`${name} ゲイン`}
											onChange={(gainDb) =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.gainDb = gainDb;
												})
											}
										/>
									</div>
									<div className={styles.row} data-flx="voice.mixer.strip-pan-row">
										<span className={styles.rowLabel} data-flx="voice.mixer.strip-pan-label">
											パン
										</span>
										<input
											type="range"
											className={styles.slider}
											aria-label={`${name} パン`}
											min={-1}
											max={1}
											step={0.01}
											value={clamp(strip.pan, -1, 1)}
											onChange={(event) =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.pan = clamp(Number.parseFloat(event.target.value), -1, 1);
												})
											}
											data-flx="voice.mixer.strip-pan-slider"
										/>
										<NumericInput
											value={strip.pan}
											min={-1}
											max={1}
											step={0.01}
											label={`${name} パン数値`}
											onChange={(pan) =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.pan = pan;
												})
											}
										/>
										<span className={styles.panLabel} data-flx="voice.mixer.strip-pan-text">
											{strip.pan < -0.01
												? `L${Math.round(-strip.pan * 100)}`
												: strip.pan > 0.01
													? `R${Math.round(strip.pan * 100)}`
													: 'C'}
										</span>
									</div>
									<div className={styles.row} data-flx="voice.mixer.strip-toggles">
										<ToggleButton
											active={strip.muted}
											label="ミュート"
											onClick={() =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.muted = !target.muted;
												}, true)
											}
										/>
										<ToggleButton
											active={strip.solo}
											label="ソロ"
											onClick={() =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.solo = !target.solo;
												}, true)
											}
										/>
										<button
											type="button"
											className={styles.toggle}
											title="ゲイン0dB・パン中央・ミュート/ソロ解除に戻す"
											onClick={() =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) {
														target.gainDb = 0;
														target.pan = 0;
														target.muted = false;
														target.solo = false;
													}
												}, true)
											}
											data-flx="voice.mixer.strip-reset"
										>
											リセット
										</button>
										<ToggleButton
											active={strip.monitor}
											label="モニター"
											onClick={() =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.monitor = !target.monitor;
												}, true)
											}
										/>
										{source != null && (
											<ToggleButton
												active={source.enabled}
												label={isDaw ? 'DAW Share入力' : '入力有効'}
												title={isDaw ? 'DAW Share入力の有効/無効' : 'この入力の有効/無効'}
												onClick={() =>
													edit((draft) => {
														const target = draft.sources.find((s) => s.id === source.id);
														if (target) target.enabled = !target.enabled;
													}, true)
												}
											/>
										)}
									</div>
									<div className={styles.row} data-flx="voice.mixer.strip-bus-row">
										<span className={styles.rowLabel} data-flx="voice.mixer.strip-bus-label">
											送り先バス
										</span>
										<select
											className={styles.select}
											aria-label={`${name} 送り先バス`}
											value={strip.busAssignment}
											onChange={(event) =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.busAssignment = event.target.value;
												}, true)
											}
											data-flx="voice.mixer.strip-bus-select"
										>
											{BUS_ASSIGNMENTS.map((option) => (
												<option key={option.value} value={option.value} data-flx="voice.mixer.strip-bus-option">
													{option.label}
												</option>
											))}
										</select>
										<span className={styles.rowLabel} data-flx="voice.mixer.strip-monitor-gain-label">
											モニター音量
										</span>
										<NumericInput
											value={strip.monitorGainDb}
											min={-60}
											max={12}
											step={0.5}
											unit="dB"
											label={`${name} モニター音量`}
											onChange={(monitorGainDb) =>
												edit((draft) => {
													const target = draft.strips.find((s) => s.sourceId === strip.sourceId);
													if (target) target.monitorGainDb = monitorGainDb;
												})
											}
										/>
									</div>
								</div>
							);
						})}
						<p className={styles.note} data-flx="voice.mixer.meter-note">
							レベルはエンジン計測の声バス／Liveバス（L/R最大）です。入力単体の計測は未対応です。
						</p>
					</section>

					<section className={styles.section} data-flx="voice.mixer.buses">
						<h3 className={styles.sectionTitle} data-flx="voice.mixer.buses-title">
							バス / マスター
						</h3>
						{profile.buses.map((bus) => (
							<div key={bus.id} className={styles.strip} data-flx="voice.mixer.bus">
								<div className={styles.stripHeader} data-flx="voice.mixer.bus-header">
									<span className={styles.stripName} data-flx="voice.mixer.bus-name">
										{bus.name}
									</span>
									<LevelMeter db={busMeterDb(bus)} label={`${bus.name} レベル`} />
								</div>
								<div className={styles.row} data-flx="voice.mixer.bus-gain-row">
									<span className={styles.rowLabel} data-flx="voice.mixer.bus-gain-label">
										ゲイン
									</span>
									<GainControl
										value={bus.gainDb}
										label={`${bus.name} ゲイン`}
										onChange={(gainDb) =>
											edit((draft) => {
												const target = draft.buses.find((b) => b.id === bus.id);
												if (target) target.gainDb = gainDb;
											})
										}
									/>
									<ToggleButton
										active={bus.muted}
										label="ミュート"
										onClick={() =>
											edit((draft) => {
												const target = draft.buses.find((b) => b.id === bus.id);
												if (target) target.muted = !target.muted;
											}, true)
										}
									/>
									<ToggleButton
										active={bus.solo}
										label="ソロ"
										onClick={() =>
											edit((draft) => {
												const target = draft.buses.find((b) => b.id === bus.id);
												if (target) target.solo = !target.solo;
											}, true)
										}
									/>
								</div>
							</div>
						))}
						<div className={styles.strip} data-flx="voice.mixer.master">
							<div className={styles.stripHeader} data-flx="voice.mixer.master-header">
								<span className={styles.stripName} data-flx="voice.mixer.master-name">
									マスター
								</span>
								<LevelMeter db={liveDb} label="マスター（Liveバス）レベル" />
							</div>
							<div className={styles.row} data-flx="voice.mixer.master-gain-row">
								<span className={styles.rowLabel} data-flx="voice.mixer.master-gain-label">
									ゲイン
								</span>
								<GainControl
									value={profile.settings.masterGainDb}
									label="マスターゲイン"
									onChange={(masterGainDb) =>
										edit((draft) => {
											draft.settings.masterGainDb = masterGainDb;
										})
									}
								/>
								<ToggleButton
									active={profile.settings.masterMuted}
									label="ミュート"
									onClick={() =>
										edit((draft) => {
											draft.settings.masterMuted = !draft.settings.masterMuted;
										}, true)
									}
								/>
							</div>
						</div>
					</section>

					<details className={styles.section} data-flx="voice.mixer.routes">
						<summary className={styles.sectionTitle} data-flx="voice.mixer.routes-title">
							ルーティング（詳細）
						</summary>
						{profile.routes.map((route) => (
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
									value={route.gainDb}
									min={-60}
									max={12}
									step={0.5}
									unit="dB"
									label={`${sourceName(route.fromId)} から ${sourceName(route.toId)} へのゲイン`}
									onChange={(gainDb) =>
										edit((draft) => {
											const target = draft.routes.find((r) => r.id === route.id);
											if (target) target.gainDb = gainDb;
										})
									}
								/>
							</div>
						))}
					</details>

					<details className={styles.section} open data-flx="voice.mixer.gate">
						<summary className={styles.sectionTitle} data-flx="voice.mixer.gate-title">
							ゲート
						</summary>
						<div className={styles.row} data-flx="voice.mixer.gate-row">
							<ToggleButton
								active={profile.settings.gateEnabled}
								label="ゲート有効"
								onClick={() =>
									edit((draft) => {
										draft.settings.gateEnabled = !draft.settings.gateEnabled;
										const gate = draft.voiceFx.processors.find((p) => p.kind === 'gate');
										if (gate) gate.enabled = draft.settings.gateEnabled;
									}, true)
								}
							/>
							<span className={styles.rowLabel} data-flx="voice.mixer.gate-threshold-label">
								しきい値
							</span>
							<input
								type="range"
								className={styles.slider}
								aria-label="ゲートしきい値"
								min={-80}
								max={0}
								step={1}
								value={clamp(profile.settings.gateThresholdDb, -80, 0)}
								onChange={(event) =>
									edit((draft) => {
										const thresholdDb = clamp(Number.parseFloat(event.target.value), -80, 0);
										draft.settings.gateThresholdDb = thresholdDb;
										const gate = draft.voiceFx.processors.find((p) => p.kind === 'gate');
										if (gate) gate.params = {...gate.params, thresholdDb};
									})
								}
								data-flx="voice.mixer.gate-slider"
							/>
							<NumericInput
								value={profile.settings.gateThresholdDb}
								min={-80}
								max={0}
								step={1}
								unit="dB"
								label="ゲートしきい値数値"
								onChange={(thresholdDb) =>
									edit((draft) => {
										draft.settings.gateThresholdDb = thresholdDb;
										const gate = draft.voiceFx.processors.find((p) => p.kind === 'gate');
										if (gate) gate.params = {...gate.params, thresholdDb};
									})
								}
							/>
						</div>
					</details>
				</div>
			)}
			<footer className={styles.footer} data-flx="voice.mixer.footer">
				Ctrl+Shift+M: 表示/非表示 ・ Esc: 閉じる ・ 変更は即時保存・エンジンへ反映されます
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
