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

import {MixerStripBank, MixerViewControls} from '@app/features/voice/components/mixer/ChannelStrip';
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
	preampPercent?: number;
	outputPreampPercent?: number;
	gateEnabled?: boolean;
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
	gateEnabled?: boolean;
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
		processors: Array<VoiceFxProcessor>;
		vst3Slots: Array<{id: string; name: string; enabled: boolean; bypassed: boolean; [key: string]: unknown}>;
		[key: string]: unknown;
	};
	settings: {
		gateEnabled: boolean;
		gateThresholdDb: number;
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
			: {processors: [], vst3Slots: []};
	profile.voiceFx.processors = Array.isArray(profile.voiceFx.processors) ? profile.voiceFx.processors : [];
	profile.voiceFx.vst3Slots = Array.isArray(profile.voiceFx.vst3Slots) ? profile.voiceFx.vst3Slots : [];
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
	const [collapseLevel, setCollapseLevel] = useState<0 | 1 | 2 | 3>(0);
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

	// Height collapse (Mix window priority): inserts/sends first, then
	// I/O, then state. Pan/fader/meter/S/M/name always stay.
	useEffect(() => {
		const element = panelRef.current;
		if (element == null || typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver((entries) => {
			const height = entries[0]?.contentRect.height ?? element.clientHeight;
			setCollapseLevel(height >= 940 ? 0 : height >= 660 ? 1 : height >= 540 ? 2 : 3);
		});
		observer.observe(element);
		return () => observer.disconnect();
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
	const sourceName = (id: string) =>
		profile?.sources.find((source) => source.id === id)?.name ??
		profile?.buses.find((bus) => bus.id === id)?.name ??
		DESTINATION_LABELS[id] ??
		id;

	return (
		<aside ref={panelRef} className={styles.panel} aria-label="ミキサー" data-flx="voice.mixer.panel">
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
			{profile != null && (
				<div className={styles.viewRow} data-flx="voice.mixer.view-row">
					<MixerViewControls profile={profile} onEdit={edit} />
					{collapseLevel > 0 && (
						<span className={styles.collapseNote} data-flx="voice.mixer.collapse-note">
							高さ不足のため{collapseLevel >= 3 ? 'インサート/センド/I/O/状態' : collapseLevel >= 2 ? 'インサート/センド/I/O' : 'インサート/センド'}を非表示中（パネルを高くすると表示）
						</span>
					)}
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
					<MixerStripBank
						profile={profile}
						levels={levels}
						engineRunning={status == null ? null : status.running}
						silenceSilent={status?.silenceWarning?.silent === true}
						latencyMs={status?.latency?.totalMs ?? null}
						collapseLevel={collapseLevel}
						fillHeight
						onEdit={edit}
					/>
					<p className={styles.note} data-flx="voice.mixer.meter-note">
						信号順序: 入力→入力プリアンプ→インサート（VST3）→Preセンド（ゲート前・未ゲート、モニター用）→ミュート→フェーダー→ゲート（入力/バス、マスターには無し）→Postセンド（ゲート済み・出力プリアンプ前）→出力プリアンプ→出力。プリアンプは入出力とも内蔵常設（入力/バスは両方、マスターは出力のみ）。出力プリアンプはメイン出力のみをトリムし、センドレベルは変わりません。ゲートのしきい値はポストフェーダー・出力プリアンプ前基準のため、フェーダーを下げるとゲートが閉じやすくなります。メーターはエンジン計測の声バス／Liveバス（L/R）による近似で、入力単体の計測は未対応です。マスターは右端に固定されます。
					</p>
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
							ゲート設定（全ストリップ共通パラメータ／各ストリップ出力直前で適用）
						</summary>
						<p className={styles.note} data-flx="voice.mixer.gate-note">
							しきい値はポストフェーダーレベル基準です。フェーダーを下げるとゲートが閉じやすくなります。各ストリップの有効/バイパスはストリップ下部のゲート段で切り替えます（既定: 声のみ有効、DAW/バスは無効）。しきい値は出力プリアンプ前のレベル基準です。
						</p>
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
				Ctrl+Shift+M: 表示/非表示 ・ Esc: 閉じる ・ Alt+クリック: フェーダー0dB/パン中央/入出力プリアンプ100% ・ Shift+ドラッグ: 微調整 ・ 変更は即時保存・エンジンへ反映されます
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
