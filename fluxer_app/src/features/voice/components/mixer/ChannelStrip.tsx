// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pro Tools Mix-window-conformant channel strips (functional conformance
 * only; all drawing is original and follows the Fluxer theme — no Avid
 * assets or trade dress). See
 * ~/workspace/custom-skills/protools_mixer_ui/references/channel-strip-spec.md
 *
 * Shared by the call-view bottom mixer panel and the スタジオ settings
 * tab so both surfaces edit the exact same studio profile.
 *
 * Signal order: input -> input preamp (built-in, always present,
 * 0-200% linear) -> inserts (VST3) -> pre-fader sends (ungated, for
 * monitoring) -> mute -> fader -> gate (input/bus strips; threshold
 * references the post-fader level before the output preamp) ->
 * post-fader sends (gated, before the output preamp) -> output
 * preamp (final main-output trim; send levels unchanged) -> output.
 * Input and bus strips have both preamps and a gate; the master
 * strip has the output preamp only (after its post-fader inserts).
 *
 * Honest metering: the engine only reports voiceDb and live L/R levels,
 * so per-strip meters are bus approximations (labelled in the UI), not
 * per-input measurements. Pre/post metering, solo-safe dimming, send
 * pre/post + follow-pan and fader groups are profile/UI semantics;
 * engine-side enforcement is not verified here.
 */

import styles from '@app/features/voice/components/mixer/ChannelStrip.module.css';
import {clsx} from 'clsx';
import type {KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent} from 'react';
import {useEffect, useRef, useState} from 'react';

// ---------------------------------------------------------------------------
// Profile shapes (structural subset of fluxer_desktop/src/studio/Types.ts)
// ---------------------------------------------------------------------------

export interface MixerSourceLike {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
}

export interface MixerStripLike {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	monitor: boolean;
	monitorGainDb: number;
	busAssignment: string;
	/** Built-in input preamp percent 0-200 (default/unity 100). */
	preampPercent?: number;
	/** Built-in output preamp percent 0-200 (default/unity 100). */
	outputPreampPercent?: number;
	/** Per-strip gate enable (default: voice on, other inputs off). */
	gateEnabled?: boolean;
	groupId?: string | null;
}

export interface MixerBusLike {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	soloSafe?: boolean;
	/** Per-bus gate enable (default off). */
	gateEnabled?: boolean;
	preampPercent?: number;
	outputPreampPercent?: number;
}

export interface MixerRouteLike {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	preFader?: boolean;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
}

export interface MixerSettingsLike {
	gateEnabled?: boolean;
	gateThresholdDb?: number;
	masterGainDb?: number;
	masterMuted?: boolean;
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
}

export interface MixerProfileLike {
	sources: Array<MixerSourceLike>;
	strips: Array<MixerStripLike>;
	buses: Array<MixerBusLike>;
	routes: Array<MixerRouteLike>;
	voiceFx: {
		processors: Array<{id: string; kind: string; enabled: boolean; params: Record<string, number>}>;
		vst3Slots?: Array<{id: string; name: string; enabled: boolean; bypassed: boolean}>;
	};
	settings: MixerSettingsLike;
}

export interface MixerLevels {
	voiceDb: number;
	liveLeftDb: number;
	liveRightDb: number;
}

export type MixerEdit<P> = (mutate: (draft: P) => void, immediate?: boolean) => void;

const DESTINATION_LABELS: Record<string, string> = {
	'fluxer-voice': 'Fluxer通話',
	'fluxer-live': 'Fluxer Live',
	'discord-bot': 'Discord Bot',
	'local-monitor': 'ローカルモニター',
};
const DESTINATION_IDS = Object.keys(DESTINATION_LABELS);

const clamp = (value: number, min: number, max: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
const round1 = (value: number) => Math.round(value * 10) / 10;

/** gainDb <= -60 is displayed as -inf (bottom of fader travel). */
export function formatDb(db: number): string {
	return db <= -60 ? '-∞' : `${round1(db).toFixed(1)}`;
}

/** Preamp percent (0-200 linear) to dB; 0% is -inf. */
export function preampPercentToDb(percent: number): number {
	return percent <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(percent / 100);
}

export function formatPreampDb(percent: number): string {
	const db = preampPercentToDb(percent);
	if (!Number.isFinite(db)) return '-∞ dB';
	const rounded = round1(db);
	return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

export function formatPan(pan: number): string {
	const value = Math.round(clamp(pan, -1, 1) * 100);
	return value === 0 ? 'C' : value < 0 ? `L${-value}` : `R${value}`;
}

// Fader taper: piecewise-linear through the scale marks, unity (0 dB) at
// 75% of travel, fine resolution around unity, -60 dB just above -inf.
const TAPER: ReadonlyArray<readonly [number, number]> = [
	[-60, 0.06],
	[-40, 0.18],
	[-30, 0.28],
	[-20, 0.42],
	[-15, 0.52],
	[-10, 0.62],
	[-5, 0.69],
	[0, 0.75],
	[6, 0.88],
	[12, 1],
];
const FADER_MARKS = [12, 6, 0, -5, -10, -15, -20, -30, -40, -60] as const;
const METER_MARKS = [0, -6, -12, -18, -24, -30, -40, -50, -60] as const;

export function dbToFaderPosition(db: number): number {
	if (db <= -60) return 0;
	if (db >= 12) return 1;
	for (let i = 1; i < TAPER.length; i++) {
		const [db1, pos1] = TAPER[i]!;
		if (db <= db1) {
			const [db0, pos0] = TAPER[i - 1]!;
			return pos0 + ((db - db0) / (db1 - db0)) * (pos1 - pos0);
		}
	}
	return 1;
}

export function faderPositionToDb(position: number): number {
	const pos = clamp(position, 0, 1);
	if (pos <= TAPER[0]![1]) return -60;
	for (let i = 1; i < TAPER.length; i++) {
		const [db1, pos1] = TAPER[i]!;
		if (pos <= pos1) {
			const [db0, pos0] = TAPER[i - 1]!;
			return round1(db0 + ((pos - pos0) / (pos1 - pos0)) * (db1 - db0));
		}
	}
	return 12;
}

/** Meter position 0..1 for a dBFS value on the 0..-60 scale. */
const meterPosition = (db: number) => clamp((db + 60) / 60, 0, 1);

/**
 * Would adding/enabling a send fromId -> toId close a routing cycle?
 * Mirrors the reachability check in fluxer_desktop/src/studio/Mixer.ts
 * (validateRouting), which the renderer cannot import.
 */
export function routeWouldCycle(routes: ReadonlyArray<MixerRouteLike>, fromId: string, toId: string): boolean {
	if (fromId === toId) return true;
	const edges = new Map<string, Array<string>>();
	for (const route of routes) {
		if (!route.enabled || route.muted) continue;
		const list = edges.get(route.fromId) ?? [];
		list.push(route.toId);
		edges.set(route.fromId, list);
	}
	const visited = new Set<string>();
	const stack = [toId];
	while (stack.length > 0) {
		const node = stack.pop() as string;
		if (node === fromId) return true;
		if (visited.has(node)) continue;
		visited.add(node);
		for (const next of edges.get(node) ?? []) stack.push(next);
	}
	return false;
}

// Alt-clicking any meter (or the header button) clears every meter.
const CLEAR_METERS_EVENT = 'fluxer-mixer-clear-meters';
export function clearAllMeters(): void {
	try {
		window.dispatchEvent(new Event(CLEAR_METERS_EVENT));
	} catch {
		// Clearing meters must never break the call UI.
	}
}

// ---------------------------------------------------------------------------
// Vertical fader (custom pointer drag; +12 / 0 unity / -inf)
// ---------------------------------------------------------------------------

function VerticalFader({
	valueDb,
	label,
	compact,
	onChange,
}: {
	valueDb: number;
	label: string;
	compact?: boolean;
	onChange: (db: number) => void;
}) {
	const trackRef = useRef<HTMLDivElement | null>(null);
	const dragRef = useRef<{startY: number; startDb: number; lastY: number; fine: boolean} | null>(null);
	const valueRef = useRef(valueDb);
	valueRef.current = valueDb;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	// Wheel needs a non-passive listener so the panel does not scroll.
	useEffect(() => {
		const element = trackRef.current;
		if (element == null) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const step = event.shiftKey ? 0.1 : 0.5;
			const delta = event.deltaY < 0 ? step : -step;
			onChangeRef.current(clamp(round1(valueRef.current + delta), -60, 12));
		};
		element.addEventListener('wheel', onWheel, {passive: false});
		return () => element.removeEventListener('wheel', onWheel);
	}, []);

	const dbFromClientY = (clientY: number): number => {
		const rect = trackRef.current?.getBoundingClientRect();
		if (rect == null || rect.height === 0) return valueRef.current;
		return faderPositionToDb(1 - (clientY - rect.top) / rect.height);
	};

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.altKey) {
			// Alt-click resets to unity.
			event.preventDefault();
			onChange(0);
			return;
		}
		event.preventDefault();
		trackRef.current?.setPointerCapture(event.pointerId);
		dragRef.current = {startY: event.clientY, startDb: valueDb, lastY: event.clientY, fine: event.shiftKey};
		if (!event.shiftKey) onChange(dbFromClientY(event.clientY));
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (drag == null) return;
		if (drag.fine || event.shiftKey) {
			// Fine drag: small dB-per-pixel from the grab point.
			onChange(clamp(round1(drag.startDb + (drag.startY - event.clientY) * 0.02), -60, 12));
		} else {
			onChange(dbFromClientY(event.clientY));
		}
		drag.lastY = event.clientY;
	};
	const endDrag = () => {
		dragRef.current = null;
	};
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 1 : 0.1;
		let next: number | null = null;
		if (event.key === 'ArrowUp' || event.key === 'ArrowRight') next = valueDb + step;
		else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') next = valueDb - step;
		else if (event.key === 'PageUp') next = valueDb + 5;
		else if (event.key === 'PageDown') next = valueDb - 5;
		else if (event.key === 'Home') next = 12;
		else if (event.key === 'End') next = -60;
		if (next != null) {
			event.preventDefault();
			onChange(clamp(round1(next), -60, 12));
		}
	};

	const position = dbToFaderPosition(valueDb);
	return (
		<div
			ref={trackRef}
			className={clsx(styles.faderTrack, compact && styles.faderTrackCompact)}
			role="slider"
			tabIndex={0}
			aria-label={label}
			aria-orientation="vertical"
			aria-valuemin={-60}
			aria-valuemax={12}
			aria-valuenow={round1(clamp(valueDb, -60, 12))}
			aria-valuetext={`${formatDb(valueDb)} dB`}
			title={`${label}: ${formatDb(valueDb)} dB（Alt+クリックで0dB、Shift+ドラッグで微調整）`}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={endDrag}
			onPointerCancel={endDrag}
			onKeyDown={onKeyDown}
			data-flx="voice.mixer.strip.fader"
		>
			<span className={styles.faderGroove} data-flx="voice.mixer.strip.fader-groove" />
			{FADER_MARKS.map((mark) => (
				<span
					key={mark}
					className={clsx(styles.faderTick, mark === 0 && styles.faderTickUnity)}
					style={{bottom: `${dbToFaderPosition(mark) * 100}%`}}
					data-flx="voice.mixer.strip.fader-tick"
				/>
			))}
			<span
				className={styles.faderCap}
				style={{bottom: `${position * 100}%`}}
				data-flx="voice.mixer.strip.fader-cap"
			>
				<span className={styles.faderCapLine} data-flx="voice.mixer.strip.fader-cap-line" />
			</span>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Meter (same travel as the fader; transform updates, peak hold, clip latch)
// ---------------------------------------------------------------------------

function StripMeter({
	levelsDb,
	peakHold,
	label,
	grDb,
}: {
	levelsDb: Array<number | null>;
	peakHold: '3s' | 'infinite' | 'none';
	label: string;
	grDb?: number | null;
}) {
	const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const innerRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const peaksRef = useRef<Array<number | null>>(levelsDb.map(() => null));
	const peakAtRef = useRef<Array<number>>(levelsDb.map(() => 0));
	const clipRef = useRef(false);
	const [, setTick] = useState(0);

	const clear = () => {
		peaksRef.current = levelsDb.map(() => null);
		clipRef.current = false;
		setTick((tick) => tick + 1);
	};
	const clearRef = useRef(clear);
	clearRef.current = clear;
	useEffect(() => {
		const listener = () => clearRef.current();
		window.addEventListener(CLEAR_METERS_EVENT, listener);
		return () => window.removeEventListener(CLEAR_METERS_EVENT, listener);
	}, []);

	// Bar fills move by CSS transform only (nested counter-scale keeps the
	// zone gradient fixed); no strip re-render per meter update.
	useEffect(() => {
		let changed = false;
		const now = Date.now();
		levelsDb.forEach((db, index) => {
			const level = db == null || !Number.isFinite(db) ? 0 : meterPosition(db);
			const bar = barRefs.current[index];
			const inner = innerRefs.current[index];
			if (bar != null) bar.style.transform = `scaleY(${level})`;
			if (inner != null) inner.style.transform = `scaleY(${level > 0.001 ? 1 / level : 1})`;
			if (db != null && Number.isFinite(db)) {
				if (db >= 0 && !clipRef.current) {
					clipRef.current = true;
					changed = true;
				}
				const peak = peaksRef.current[index] ?? null;
				const expired = peakHold === '3s' && now - (peakAtRef.current[index] ?? 0) > 3000;
				if (peakHold !== 'none' && (peak == null || db >= peak || expired)) {
					if (peak !== db) changed = true;
					peaksRef.current[index] = db;
					peakAtRef.current[index] = now;
				}
			}
		});
		if (changed) setTick((tick) => tick + 1);
	}, [levelsDb, peakHold]);

	// Expire a 3 s peak even when the signal (and polling) stops.
	useEffect(() => {
		if (peakHold !== '3s') return;
		const timer = setTimeout(() => {
			const now = Date.now();
			let changed = false;
			peaksRef.current = peaksRef.current.map((peak, index) => {
				if (peak != null && now - (peakAtRef.current[index] ?? 0) > 3000) {
					changed = true;
					return null;
				}
				return peak;
			});
			if (changed) setTick((tick) => tick + 1);
		}, 3100);
		return () => clearTimeout(timer);
	}, [levelsDb, peakHold]);

	const peakText = peaksRef.current
		.map((peak) => (peak == null ? '—' : formatDb(Math.max(peak, -60))))
		.join(' / ');
	const levelText = levelsDb
		.map((db) => (db == null || !Number.isFinite(db) ? '—' : `${formatDb(Math.max(db, -60))} dB`))
		.join(' / ');
	return (
		<button
			type="button"
			className={styles.meter}
			aria-label={`${label} メーター ${levelText} ピーク ${peakText}${clipRef.current ? ' クリップ' : ''}（クリックでクリア、Alt+クリックで全クリア）`}
			title={`${label}: ${levelText}（バス計測・近似）クリックでクリア / Alt+クリックで全クリア`}
			onClick={(event) => {
				if (event.altKey) clearAllMeters();
				else clear();
			}}
			data-flx="voice.mixer.strip.meter"
		>
			<span
				className={clsx(styles.clipLight, clipRef.current && styles.clipLightOn)}
				aria-hidden="true"
				data-flx="voice.mixer.strip.clip"
			/>
			<span className={styles.meterBars} data-flx="voice.mixer.strip.meter-bars">
				{levelsDb.map((db, index) => {
					const peak = peaksRef.current[index] ?? null;
					return (
						<span key={index} className={styles.meterBar} data-flx="voice.mixer.strip.meter-bar">
							<span
								ref={(element) => {
									barRefs.current[index] = element;
								}}
								className={styles.meterFillClip}
								data-flx="voice.mixer.strip.meter-fill-clip"
							>
								<span
									ref={(element) => {
										innerRefs.current[index] = element;
									}}
									className={styles.meterFill}
									data-flx="voice.mixer.strip.meter-fill"
								/>
							</span>
							{peakHold !== 'none' && peak != null && (
								<span
									className={clsx(
										styles.peakLine,
										peak >= 0 ? styles.peakClip : peak >= -6 ? styles.peakHot : styles.peakOk,
									)}
									style={{bottom: `${meterPosition(peak) * 100}%`}}
									data-flx="voice.mixer.strip.meter-peak"
								/>
							)}
							<span className={styles.meterHotTick} data-flx="voice.mixer.strip.meter-hot-tick" />
							{db == null && <span className={styles.meterNone} data-flx="voice.mixer.strip.meter-none">—</span>}
						</span>
					);
				})}
				{grDb != null && (
					<span
						className={styles.grBar}
						title={`ゲート GR（近似）: ${grDb.toFixed(1)} dB`}
						data-flx="voice.mixer.strip.gr"
					>
						<span
							className={styles.grFill}
							style={{transform: `scaleY(${clamp(grDb / 24, 0, 1)})`}}
							data-flx="voice.mixer.strip.gr-fill"
						/>
					</span>
				)}
			</span>
		</button>
	);
}

// ---------------------------------------------------------------------------
// Pan knob (C / L100 / R100, Alt-click reset, fine drag)
// ---------------------------------------------------------------------------

function PanKnob({
	value,
	label,
	onChange,
}: {
	value: number;
	label: string;
	onChange: (pan: number) => void;
}) {
	const knobRef = useRef<HTMLDivElement | null>(null);
	const dragRef = useRef<{startY: number; startValue: number} | null>(null);
	const valueRef = useRef(value);
	valueRef.current = value;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	useEffect(() => {
		const element = knobRef.current;
		if (element == null) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const step = event.shiftKey ? 0.01 : 0.05;
			onChangeRef.current(clamp(Math.round((valueRef.current + (event.deltaY < 0 ? step : -step)) * 100) / 100, -1, 1));
		};
		element.addEventListener('wheel', onWheel, {passive: false});
		return () => element.removeEventListener('wheel', onWheel);
	}, []);

	const angle = clamp(value, -1, 1) * 135;
	return (
		<div className={styles.panWrap} data-flx="voice.mixer.strip.pan">
			<div
				ref={knobRef}
				className={styles.panKnob}
				role="slider"
				tabIndex={0}
				aria-label={label}
				aria-valuemin={-100}
				aria-valuemax={100}
				aria-valuenow={Math.round(clamp(value, -1, 1) * 100)}
				aria-valuetext={formatPan(value)}
				title={`${label}: ${formatPan(value)}（Alt+クリックで中央、Shift+ドラッグで微調整）`}
				onPointerDown={(event) => {
					if (event.altKey) {
						event.preventDefault();
						onChange(0);
						return;
					}
					event.preventDefault();
					knobRef.current?.setPointerCapture(event.pointerId);
					dragRef.current = {startY: event.clientY, startValue: value};
				}}
				onPointerMove={(event) => {
					const drag = dragRef.current;
					if (drag == null) return;
					const range = event.shiftKey ? 600 : 140;
					onChange(clamp(Math.round((drag.startValue + (drag.startY - event.clientY) / range) * 100) / 100, -1, 1));
				}}
				onPointerUp={() => {
					dragRef.current = null;
				}}
				onPointerCancel={() => {
					dragRef.current = null;
				}}
				onKeyDown={(event) => {
					const step = event.shiftKey ? 0.1 : 0.01;
					if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
						event.preventDefault();
						onChange(clamp(Math.round((value + step) * 100) / 100, -1, 1));
					} else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
						event.preventDefault();
						onChange(clamp(Math.round((value - step) * 100) / 100, -1, 1));
					} else if (event.key === 'Home') {
						event.preventDefault();
						onChange(0);
					}
				}}
				data-flx="voice.mixer.strip.pan-knob"
			>
				<span
					className={styles.panPointer}
					style={{transform: `rotate(${angle}deg)`}}
					data-flx="voice.mixer.strip.pan-pointer"
				/>
			</div>
			<span className={styles.panReadout} data-flx="voice.mixer.strip.pan-readout">
				{formatPan(value)}
			</span>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Built-in preamp (input strips only, above inserts, not removable)
// ---------------------------------------------------------------------------

function PreampControl({
	percent,
	label,
	title,
	narrowTitle,
	narrow,
	clipApprox,
	onChange,
}: {
	percent: number;
	label: string;
	title: string;
	narrowTitle: string;
	narrow: boolean;
	clipApprox: boolean;
	onChange: (percent: number) => void;
}) {
	const knobRef = useRef<HTMLDivElement | null>(null);
	const dragRef = useRef<{startY: number; startPercent: number} | null>(null);
	const valueRef = useRef(percent);
	valueRef.current = percent;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const clamped = clamp(Math.round(percent), 0, 200);

	useEffect(() => {
		const element = knobRef.current;
		if (element == null) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const step = event.shiftKey ? 1 : 2;
			onChangeRef.current(clamp(Math.round(valueRef.current) + (event.deltaY < 0 ? step : -step), 0, 200));
		};
		element.addEventListener('wheel', onWheel, {passive: false});
		return () => element.removeEventListener('wheel', onWheel);
	}, []);

	const angle = -135 + (clamped / 200) * 270;
	return (
		<div className={styles.preamp} data-flx="voice.mixer.strip.preamp">
			<div className={styles.preampHeader} data-flx="voice.mixer.strip.preamp-header">
				<span className={styles.sectionLabel} data-flx="voice.mixer.strip.preamp-label">
					{narrow ? narrowTitle : title}
				</span>
				<span
					className={clsx(styles.preampClip, clipApprox && styles.preampClipOn)}
					title={`${title} クリップ（近似）: ストリップメーター dB + プリアンプ dB が 0 dBFS を超えると点灯。メーターのクリップとは別表示です`}
					data-flx="voice.mixer.strip.preamp-clip"
				>
					<span className={styles.preampClipLight} aria-hidden="true" data-flx="voice.mixer.strip.preamp-clip-light" />
					{narrow ? 'CLIP' : 'クリップ近似'}
				</span>
			</div>
			<div className={styles.preampControl} data-flx="voice.mixer.strip.preamp-control">
				<div
					ref={knobRef}
					className={styles.preampKnob}
					role="slider"
					tabIndex={0}
					aria-label={label}
					aria-valuemin={0}
					aria-valuemax={200}
					aria-valuenow={clamped}
					aria-valuetext={`${clamped}% (${formatPreampDb(clamped)})`}
					title={`${label}: ${clamped}% (${formatPreampDb(clamped)}) 内蔵・常設（Alt+クリックで100%、Shift+ドラッグで微調整）`}
					onPointerDown={(event) => {
						if (event.altKey) {
							event.preventDefault();
							onChange(100);
							return;
						}
						event.preventDefault();
						knobRef.current?.setPointerCapture(event.pointerId);
						dragRef.current = {startY: event.clientY, startPercent: clamped};
					}}
					onPointerMove={(event) => {
						const drag = dragRef.current;
						if (drag == null) return;
						const range = event.shiftKey ? 1000 : 200;
						onChange(clamp(Math.round(drag.startPercent + ((drag.startY - event.clientY) / range) * 200), 0, 200));
					}}
					onPointerUp={() => {
						dragRef.current = null;
					}}
					onPointerCancel={() => {
						dragRef.current = null;
					}}
					onKeyDown={(event) => {
						const step = event.shiftKey ? 10 : 1;
						if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
							event.preventDefault();
							onChange(clamp(clamped + step, 0, 200));
						} else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
							event.preventDefault();
							onChange(clamp(clamped - step, 0, 200));
						} else if (event.key === 'Home') {
							event.preventDefault();
							onChange(100);
						}
					}}
					data-flx="voice.mixer.strip.preamp-knob"
				>
					<span
						className={styles.panPointer}
						style={{transform: `rotate(${angle}deg)`}}
						data-flx="voice.mixer.strip.preamp-pointer"
					/>
				</div>
				<span className={styles.preampReadout} data-flx="voice.mixer.strip.preamp-readout">
					<span className={styles.preampPercent} data-flx="voice.mixer.strip.preamp-percent">
						{clamped}%
					</span>
					<span className={styles.preampDb} data-flx="voice.mixer.strip.preamp-db">
						{formatPreampDb(clamped)}
					</span>
				</span>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// One channel strip
// ---------------------------------------------------------------------------

export type MixerStripKind = 'voice' | 'daw' | 'input' | 'bus' | 'master';

export interface MixerInsertSlot {
	label: string;
	bypassed?: boolean;
	empty?: boolean;
	title?: string;
	onToggle?: () => void;
}

export interface MixerSendSlot {
	routeId: string;
	destName: string;
	gainDb: number;
	enabled: boolean;
	muted: boolean;
	preFader: boolean;
	followMainPan: boolean;
	pan: number;
}

export interface MixerSendDestination {
	id: string;
	name: string;
	disabled: boolean;
	reason?: string;
}

export interface ChannelStripProps {
	name: string;
	typeLabel: string;
	kind: MixerStripKind;
	narrow: boolean;
	fillHeight?: boolean;
	dimmed?: boolean;
	/** Built-in input preamp; omit on master. */
	inputPreamp?: {percent: number; onChange: (percent: number) => void} | null;
	/** Built-in output preamp (all strips; master has this one only). */
	outputPreamp?: {percent: number; onChange: (percent: number) => void} | null;
	showInserts: boolean;
	showSends: boolean;
	showIo: boolean;
	showState: boolean;
	inserts: Array<MixerInsertSlot>;
	insertNote?: string;
	sends: Array<MixerSendSlot>;
	sendSlotCount: number;
	sendDestinations: Array<MixerSendDestination>;
	onAddSend?: (toId: string) => void;
	onSendChange?: (routeId: string, patch: Partial<MixerRouteLike>) => void;
	onDeleteSend?: (routeId: string) => void;
	ioInput: string;
	ioOutputText?: string;
	ioOutputValue?: string;
	ioOutputOptions?: Array<{value: string; label: string}>;
	onIoOutputChange?: (value: string) => void;
	groupId?: string | null;
	onGroupChange?: (groupId: string | null) => void;
	monitorGainDb?: number;
	onMonitorGainChange?: (db: number) => void;
	stateLines: Array<string>;
	inputEnabled?: boolean;
	inputEnabledLabel?: string;
	onInputEnabledChange?: (enabled: boolean) => void;
	pan: number;
	onPanChange: (pan: number) => void;
	gainDb: number;
	onGainChange: (db: number) => void;
	levelsDb: Array<number | null>;
	meterMode: 'pre' | 'post';
	peakHold: '3s' | 'infinite' | 'none';
	grDb?: number | null;
	muted: boolean;
	onMuteChange: (muted: boolean) => void;
	solo?: boolean;
	onSoloChange?: (solo: boolean) => void;
	soloSafe?: boolean;
	onSoloSafeChange?: (safe: boolean) => void;
	monitor?: boolean;
	onMonitorChange?: (monitor: boolean) => void;
	/** Output-side gate section (input/bus only; omit on master). */
	gate?: {
		/** Effective state: global settings gate AND per-strip enable. */
		enabled: boolean;
		stripEnabled: boolean;
		globalEnabled: boolean;
		thresholdDb: number;
		stateText: string;
		grDb: number | null;
		onToggle: () => void;
	} | null;
}

const BANK_LETTERS = 'ABCDEFGHIJKLMNOPQRST';

export function ChannelStrip(props: ChannelStripProps) {
	const [openSendId, setOpenSendId] = useState<string | null>(null);
	const [anchor, setAnchor] = useState<{x: number; y: number}>({x: 0, y: 0});
	const [addDestId, setAddDestId] = useState('');
	const [gainText, setGainText] = useState<string | null>(null);
	const openSend = props.sends.find((send) => send.routeId === openSendId) ?? null;
	const activeSendCount = props.sends.filter(
		(send) => send.enabled && !send.muted && send.gainDb > -60,
	).length;
	const hasCycleDestination = props.sendDestinations.some((dest) => dest.reason === 'cycle');

	// Post-fader metering shows what the output receives (mute cuts it).
	const displayedLevels = props.levelsDb.map((db) => {
		if (db == null || !Number.isFinite(db)) return null;
		if (props.meterMode === 'pre') return db;
		return props.muted ? null : db + props.gainDb;
	});

	const peakLevelDb = Math.max(
		...props.levelsDb.map((db) => (db == null || !Number.isFinite(db) ? Number.NEGATIVE_INFINITY : db)),
	);
	const preampClipApprox = (percent: number) => {
		const preampDb = preampPercentToDb(percent);
		return Number.isFinite(peakLevelDb) && Number.isFinite(preampDb) && peakLevelDb + preampDb > 0;
	};

	const commitGainText = () => {
		if (gainText == null) return;
		const text = gainText.trim().toLowerCase();
		if (text === '-inf' || text === '-∞' || text === 'inf') props.onGainChange(-60);
		else {
			const parsed = Number.parseFloat(text);
			if (Number.isFinite(parsed)) props.onGainChange(clamp(round1(parsed), -60, 12));
		}
		setGainText(null);
	};

	return (
		<section
			className={clsx(
				styles.strip,
				props.narrow && styles.stripNarrow,
				props.kind === 'master' && styles.stripMaster,
				props.fillHeight && styles.stripFill,
			)}
			data-kind={props.kind}
			aria-label={`${props.name}（${props.typeLabel}）`}
			data-flx="voice.mixer.strip"
		>
			<div className={styles.colorBar} data-flx="voice.mixer.strip.color-bar" />
			<div className={styles.typeRow} data-flx="voice.mixer.strip.type-row">
				<span className={styles.typeLabel} data-flx="voice.mixer.strip.type-label">
					{props.typeLabel}
				</span>
				{props.groupId != null && props.groupId !== '' && (
					<span className={styles.groupBadge} title={`フェーダーグループ ${props.groupId}`} data-flx="voice.mixer.strip.group-badge">
						{props.groupId}
					</span>
				)}
			</div>

			<div className={clsx(props.dimmed && styles.dimmed)} data-flx="voice.mixer.strip.sections">
				{props.inputPreamp != null && (
					<PreampControl
						percent={props.inputPreamp.percent}
						label={`${props.name} 入力プリアンプ`}
						title="入力プリアンプ"
						narrowTitle="IN PRE"
						narrow={props.narrow}
						clipApprox={preampClipApprox(props.inputPreamp.percent)}
						onChange={props.inputPreamp.onChange}
					/>
				)}
				{props.showInserts && (
					<div className={styles.section} data-flx="voice.mixer.strip.inserts">
						<div className={styles.sectionLabel} data-flx="voice.mixer.strip.inserts-label">
							{props.narrow ? 'INS' : 'インサート'}
							{props.insertNote != null && (
								<span className={styles.sectionNote} data-flx="voice.mixer.strip.inserts-note">
									{props.insertNote}
								</span>
							)}
						</div>
						{props.inserts.map((insert, index) => {
							const letter = BANK_LETTERS[index] ?? String(index + 1);
							if (insert.empty || insert.onToggle == null) {
								return (
									<div
										key={index}
										className={clsx(styles.slot, styles.slotEmpty)}
										title={insert.title ?? '空きスロット'}
										data-flx="voice.mixer.strip.insert-empty"
									>
										<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
										<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">{insert.label}</span>
									</div>
								);
							}
							return (
								<button
									key={index}
									type="button"
									className={clsx(styles.slot, insert.bypassed && styles.slotBypassed)}
									aria-pressed={!insert.bypassed}
									title={insert.title ?? `${insert.label}（クリックでバイパス切替）`}
									onClick={insert.onToggle}
									data-flx="voice.mixer.strip.insert"
								>
									<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
									<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">{insert.label}</span>
									{insert.bypassed && (
										<span className={styles.slotState} data-flx="voice.mixer.strip.slot-state">BYP</span>
									)}
								</button>
							);
						})}
					</div>
				)}

				{props.showSends ? (
					<div className={styles.section} data-flx="voice.mixer.strip.sends">
						<div className={styles.sectionLabel} data-flx="voice.mixer.strip.sends-label">
							{props.narrow ? 'SEND' : 'センド'}
						</div>
						{Array.from({length: props.sendSlotCount}, (_, index) => {
							const letter = BANK_LETTERS[index] ?? String(index + 1);
							const send = props.sends[index];
							if (send == null) {
								return (
									<div key={index} className={clsx(styles.slot, styles.slotEmpty)} title="空きスロット" data-flx="voice.mixer.strip.send-empty">
										<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
										<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">—</span>
									</div>
								);
							}
							const inactive = !send.enabled || send.muted;
							return (
								<button
									key={send.routeId}
									type="button"
									className={clsx(styles.slot, inactive && styles.slotBypassed)}
									aria-haspopup="dialog"
									aria-expanded={openSendId === send.routeId}
									title={`${send.destName} へ ${formatDb(send.gainDb)} dB / ${send.preFader ? 'Pre（ゲート前・未ゲート、モニター用）' : 'Post（ゲート後・ゲート済み）'}${send.followMainPan ? ' / パン追従' : ''}${send.muted ? ' / ミュート' : ''}${!send.enabled ? ' / 無効' : ''}（クリックで調整）`}
									onClick={(event) => {
										const rect = event.currentTarget.getBoundingClientRect();
										setAnchor({
											x: clamp(rect.left, 8, Math.max(8, window.innerWidth - 216)),
											y: clamp(rect.bottom + 4, 8, Math.max(8, window.innerHeight - 340)),
										});
										setOpenSendId(openSendId === send.routeId ? null : send.routeId);
									}}
									data-flx="voice.mixer.strip.send"
								>
									<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
									<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">{send.destName}</span>
									<span className={styles.slotState} data-flx="voice.mixer.strip.slot-state">
										{send.preFader ? 'Pre' : 'Post'}
									</span>
								</button>
							);
						})}
						{props.onAddSend != null && props.sendDestinations.length > 0 && (
							<div className={styles.addSend} data-flx="voice.mixer.strip.add-send">
								<select
									className={styles.miniSelect}
									aria-label={`${props.name} センド追加先`}
									value={addDestId}
									onChange={(event) => setAddDestId(event.target.value)}
									data-flx="voice.mixer.strip.add-send-select"
								>
									<option value="" data-flx="voice.mixer.strip.add-send-placeholder">
										{props.narrow ? '＋送り先' : '＋センド追加先'}
									</option>
									{props.sendDestinations.map((dest) => (
										<option key={dest.id} value={dest.id} disabled={dest.disabled} data-flx="voice.mixer.strip.add-send-option">
											{dest.name}
											{dest.reason === 'cycle' ? '（循環のため不可）' : dest.reason === 'exists' ? '（設定済み）' : ''}
										</option>
									))}
								</select>
								<button
									type="button"
									className={styles.miniButton}
									disabled={addDestId === ''}
									title="新規センドは -∞ から開始します"
									onClick={() => {
										if (addDestId !== '') {
											props.onAddSend?.(addDestId);
											setAddDestId('');
										}
									}}
									data-flx="voice.mixer.strip.add-send-button"
								>
									追加
								</button>
							</div>
						)}
						{hasCycleDestination && (
							<p className={styles.cycleWarning} role="note" data-flx="voice.mixer.strip.cycle-warning">
								警告: 循環になる送り先は無効化されています
							</p>
						)}
					</div>
				) : (
					activeSendCount > 0 && (
						<p className={styles.hiddenSendsNote} data-flx="voice.mixer.strip.sends-hidden-note">
							センド {activeSendCount} 件有効（非表示中）
						</p>
					)
				)}

				{props.showIo && (
					<div className={styles.section} data-flx="voice.mixer.strip.io">
						<div className={styles.sectionLabel} data-flx="voice.mixer.strip.io-label">I/O</div>
						<div className={styles.ioRow} title={`入力: ${props.ioInput}`} data-flx="voice.mixer.strip.io-input">
							<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">IN</span>
							<span className={styles.ioName} data-flx="voice.mixer.strip.io-name">{props.ioInput}</span>
						</div>
						<div className={styles.ioRow} data-flx="voice.mixer.strip.io-output">
							<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">OUT</span>
							{props.ioOutputOptions != null && props.onIoOutputChange != null ? (
								<select
									className={styles.miniSelect}
									aria-label={`${props.name} 送り先バス`}
									value={props.ioOutputValue}
									onChange={(event) => props.onIoOutputChange?.(event.target.value)}
									data-flx="voice.mixer.strip.io-output-select"
								>
									{props.ioOutputOptions.map((option) => (
										<option key={option.value} value={option.value} data-flx="voice.mixer.strip.io-output-option">
											{option.label}
										</option>
									))}
								</select>
							) : (
								<span className={styles.ioName} title={props.ioOutputText} data-flx="voice.mixer.strip.io-name">
									{props.ioOutputText ?? '—'}
								</span>
							)}
						</div>
						{props.onGroupChange != null && (
							<div className={styles.ioRow} data-flx="voice.mixer.strip.group-row">
								<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">GRP</span>
								<select
									className={styles.miniSelect}
									aria-label={`${props.name} フェーダーグループ`}
									value={props.groupId ?? ''}
									onChange={(event) =>
										props.onGroupChange?.(event.target.value === '' ? null : event.target.value)
									}
									data-flx="voice.mixer.strip.group-select"
								>
									<option value="" data-flx="voice.mixer.strip.group-option">なし</option>
									<option value="A" data-flx="voice.mixer.strip.group-option">A</option>
									<option value="B" data-flx="voice.mixer.strip.group-option">B</option>
									<option value="C" data-flx="voice.mixer.strip.group-option">C</option>
								</select>
							</div>
						)}
						{props.monitorGainDb != null && props.onMonitorGainChange != null && (
							<div className={styles.ioRow} data-flx="voice.mixer.strip.monitor-gain-row">
								<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">MON</span>
								<input
									type="number"
									className={styles.miniNumber}
									aria-label={`${props.name} モニター音量 dB`}
									min={-60}
									max={12}
									step={0.5}
									value={props.monitorGainDb}
									onChange={(event) => {
										const parsed = Number.parseFloat(event.target.value);
										if (Number.isFinite(parsed)) props.onMonitorGainChange?.(clamp(parsed, -60, 12));
									}}
									data-flx="voice.mixer.strip.monitor-gain"
								/>
								<span className={styles.unit} data-flx="voice.mixer.strip.unit">dB</span>
							</div>
						)}
					</div>
				)}

				{props.showState && (
					<div className={styles.section} data-flx="voice.mixer.strip.state">
						<div className={styles.sectionLabel} data-flx="voice.mixer.strip.state-label">
							{props.narrow ? 'STAT' : '状態'}
						</div>
						{props.stateLines.map((line, index) => (
							<p key={index} className={styles.stateLine} title={line} data-flx="voice.mixer.strip.state-line">
								{line}
							</p>
						))}
						{props.onInputEnabledChange != null && (
							<button
								type="button"
								className={clsx(styles.miniToggle, props.inputEnabled && styles.miniToggleActive)}
								aria-pressed={props.inputEnabled === true}
								onClick={() => props.onInputEnabledChange?.(props.inputEnabled !== true)}
								data-flx="voice.mixer.strip.input-enabled"
							>
								{props.inputEnabledLabel ?? '入力有効'}
							</button>
						)}
						{props.dimmed && (
							<p className={styles.stateLine} data-flx="voice.mixer.strip.solo-dim-note">
								ソロにより消音（表示）
							</p>
						)}
					</div>
				)}

				<PanKnob value={props.pan} label={`${props.name} パン`} onChange={props.onPanChange} />

				<div className={styles.faderUnit} data-flx="voice.mixer.strip.fader-unit">
					<VerticalFader valueDb={props.gainDb} label={`${props.name} フェーダー`} onChange={props.onGainChange} />
					<div className={styles.scale} aria-hidden="true" data-flx="voice.mixer.strip.fader-scale">
						{FADER_MARKS.map((mark) => (
							<span
								key={mark}
								className={clsx(styles.scaleMark, mark === 0 && styles.scaleMarkUnity)}
								style={{bottom: `${dbToFaderPosition(mark) * 100}%`}}
								data-flx="voice.mixer.strip.scale-mark"
							>
								{props.narrow ? '' : mark > 0 ? `+${mark}` : String(mark)}
							</span>
						))}
						<span className={styles.scaleMark} style={{bottom: '0%'}} data-flx="voice.mixer.strip.scale-mark">
							{props.narrow ? '' : '-∞'}
						</span>
					</div>
					<div className={styles.scale} aria-hidden="true" data-flx="voice.mixer.strip.meter-scale">
						{METER_MARKS.map((mark) => (
							<span
								key={mark}
								className={clsx(styles.scaleMark, styles.scaleMarkMeter, mark === -6 && styles.scaleMarkHot)}
								style={{bottom: `${meterPosition(mark) * 100}%`}}
								data-flx="voice.mixer.strip.scale-mark"
							>
								{props.narrow ? '' : String(mark)}
							</span>
						))}
					</div>
					<StripMeter
						levelsDb={displayedLevels}
						peakHold={props.peakHold}
						label={`${props.name}（${props.meterMode === 'pre' ? 'Pre' : 'Post'}）`}
						grDb={props.grDb}
					/>
				</div>

				<div className={styles.readoutRow} data-flx="voice.mixer.strip.readout">
					<input
						type="text"
						inputMode="decimal"
						className={styles.gainReadout}
						aria-label={`${props.name} ゲイン dB（数値入力）`}
						value={gainText ?? formatDb(props.gainDb)}
						onFocus={() => setGainText(props.gainDb <= -60 ? '-inf' : String(round1(props.gainDb)))}
						onChange={(event) => setGainText(event.target.value)}
						onBlur={commitGainText}
						onKeyDown={(event) => {
							if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
						}}
						data-flx="voice.mixer.strip.gain-readout"
					/>
					<span className={styles.unit} data-flx="voice.mixer.strip.unit">dB</span>
					{props.grDb != null && (
						<span className={styles.grLabel} title="ゲート GR（近似）" data-flx="voice.mixer.strip.gr-label">
							GR
						</span>
					)}
				</div>
				{props.gate != null && (
					<div className={styles.gateSection} data-flx="voice.mixer.strip.gate">
						<div className={styles.sectionLabel} data-flx="voice.mixer.strip.gate-label">
							{props.narrow ? 'GATE' : 'ゲート（出力プリアンプ前）'}
							<span className={styles.sectionNote} data-flx="voice.mixer.strip.gate-state">
								{props.gate.stateText}
							</span>
						</div>
						<div className={styles.gateRow} data-flx="voice.mixer.strip.gate-row">
							<button
								type="button"
								className={clsx(styles.miniToggle, props.gate.enabled && styles.miniToggleActive)}
								aria-pressed={props.gate.enabled}
								title={
									props.gate.globalEnabled
										? 'このストリップのゲート有効/バイパス（フェーダー後・出力直前。しきい値はポストフェーダー・出力プリアンプ前基準のため、フェーダーを下げると閉じやすくなります）'
										: 'ゲート全体が無効です。クリックで全体とこのストリップを有効化します'
								}
								onClick={props.gate.onToggle}
								data-flx="voice.mixer.strip.gate-toggle"
							>
								{props.gate.enabled ? 'ゲート有効' : 'バイパス'}
							</button>
							<span className={styles.gateThreshold} title="しきい値（ポストフェーダー・出力プリアンプ前基準）。詳細設定は設定タブ／下部パネルのゲート設定で" data-flx="voice.mixer.strip.gate-threshold">
								{props.gate.thresholdDb} dB
							</span>
						</div>
						<p className={styles.stateLine} data-flx="voice.mixer.strip.gate-gr">
							{props.gate.grDb != null
								? `GR ${props.gate.grDb.toFixed(1)} dB（近似）`
								: 'GR —（近似）'}
						</p>
					</div>
				)}
				{props.outputPreamp != null && (
					<div data-flx="voice.mixer.strip.output-preamp-wrap">
						<PreampControl
							percent={props.outputPreamp.percent}
							label={`${props.name} 出力プリアンプ（メイン出力のみトリム、センドレベル不変）`}
							title="出力プリアンプ"
							narrowTitle="OUT PRE"
							narrow={props.narrow}
							clipApprox={preampClipApprox(props.outputPreamp.percent)}
							onChange={props.outputPreamp.onChange}
						/>
						<p className={styles.stateLine} data-flx="voice.mixer.strip.output-preamp-note">
							メイン出力のみ（センド不変）
						</p>
					</div>
				)}
			</div>

			<div className={styles.buttonRow} data-flx="voice.mixer.strip.buttons">
				{props.onSoloChange != null && (
					<button
						type="button"
						className={clsx(styles.stateButton, styles.soloButton, props.solo && styles.soloActive)}
						aria-pressed={props.solo === true}
						aria-label={`${props.name} ソロ`}
						title="ソロ"
						onClick={() => props.onSoloChange?.(props.solo !== true)}
						data-flx="voice.mixer.strip.solo"
					>
						S
					</button>
				)}
				<button
					type="button"
					className={clsx(styles.stateButton, styles.muteButton, props.muted && styles.muteActive)}
					aria-pressed={props.muted}
					aria-label={`${props.name} ミュート`}
					title="ミュート"
					onClick={() => props.onMuteChange(!props.muted)}
					data-flx="voice.mixer.strip.mute"
				>
					M
				</button>
				{props.onMonitorChange != null && (
					<button
						type="button"
						className={clsx(styles.stateButton, styles.monitorButton, props.monitor && styles.monitorActive)}
						aria-pressed={props.monitor === true}
						aria-label={`${props.name} 入力モニター`}
						title="入力モニター"
						onClick={() => props.onMonitorChange?.(props.monitor !== true)}
						data-flx="voice.mixer.strip.monitor"
					>
						{props.narrow ? 'モニ' : 'モニター'}
					</button>
				)}
				{props.onSoloSafeChange != null && (
					<button
						type="button"
						className={clsx(styles.stateButton, styles.safeButton, props.soloSafe && styles.safeActive)}
						aria-pressed={props.soloSafe === true}
						aria-label={`${props.name} Solo Safe`}
						title="Solo Safe: 他をソロにしても消音されません"
						onClick={() => props.onSoloSafeChange?.(props.soloSafe !== true)}
						data-flx="voice.mixer.strip.solo-safe"
					>
						Safe
					</button>
				)}
			</div>

			<div className={styles.trackName} title={props.name} data-flx="voice.mixer.strip.track-name">
				{props.name}
			</div>

			{openSend != null && props.onSendChange != null && (
				<>
					<button
						type="button"
						className={styles.popoverBackdrop}
						aria-label="センド調整を閉じる"
						onClick={() => setOpenSendId(null)}
						data-flx="voice.mixer.strip.send-popover-backdrop"
					/>
					<div
						className={styles.sendPopover}
						role="dialog"
						aria-label={`${props.name} から ${openSend.destName} へのセンド`}
						style={{left: anchor.x, top: anchor.y}}
						data-flx="voice.mixer.strip.send-popover"
					>
						<div className={styles.popoverTitle} data-flx="voice.mixer.strip.send-popover-title">
							{props.name} → {openSend.destName}
						</div>
						<div className={styles.popoverBody} data-flx="voice.mixer.strip.send-popover-body">
							<div className={styles.popoverFader} data-flx="voice.mixer.strip.send-popover-fader">
								<VerticalFader
									compact
									valueDb={openSend.gainDb}
									label={`${openSend.destName} センドレベル`}
									onChange={(gainDb) => props.onSendChange?.(openSend.routeId, {gainDb})}
								/>
								<span className={styles.popoverReadout} data-flx="voice.mixer.strip.send-popover-readout">
									{formatDb(openSend.gainDb)} dB
								</span>
							</div>
							<div className={styles.popoverControls} data-flx="voice.mixer.strip.send-popover-controls">
								<p className={styles.stateLine} data-flx="voice.mixer.strip.send-gate-note">
									Pre = ゲート前（未ゲート）／ Post = ゲート後（ゲート済み）
								</p>
								<div className={styles.popoverRow} data-flx="voice.mixer.strip.send-popover-row">
									<button
										type="button"
										className={clsx(styles.miniToggle, openSend.preFader && styles.miniToggleActive)}
										aria-pressed={openSend.preFader}
										title="Pre: ゲート前・ミュート/フェーダー前から送る未ゲート信号（モニター用）"
										onClick={() => props.onSendChange?.(openSend.routeId, {preFader: true})}
										data-flx="voice.mixer.strip.send-pre"
									>
										Pre
									</button>
									<button
										type="button"
										className={clsx(styles.miniToggle, !openSend.preFader && styles.miniToggleActive)}
										aria-pressed={!openSend.preFader}
										title="Post: フェーダー後・ゲート後のゲート済み信号（フェーダーに追従）"
										onClick={() => props.onSendChange?.(openSend.routeId, {preFader: false})}
										data-flx="voice.mixer.strip.send-post"
									>
										Post
									</button>
									<button
										type="button"
										className={clsx(styles.miniToggle, openSend.muted && styles.muteActive)}
										aria-pressed={openSend.muted}
										onClick={() => props.onSendChange?.(openSend.routeId, {muted: !openSend.muted})}
										data-flx="voice.mixer.strip.send-mute"
									>
										ミュート
									</button>
								</div>
								<label className={styles.popoverCheck} data-flx="voice.mixer.strip.send-follow-pan">
									<input
										type="checkbox"
										checked={openSend.followMainPan}
										onChange={(event) =>
											props.onSendChange?.(openSend.routeId, {followMainPan: event.target.checked})
										}
										data-flx="voice.mixer.strip.send-follow-pan-input"
									/>
									Follow Main Pan（メインパン追従）
								</label>
								<label className={styles.popoverCheck} data-flx="voice.mixer.strip.send-enabled">
									<input
										type="checkbox"
										checked={openSend.enabled}
										onChange={(event) =>
											props.onSendChange?.(openSend.routeId, {enabled: event.target.checked})
										}
										data-flx="voice.mixer.strip.send-enabled-input"
									/>
									ルート有効
								</label>
								<div className={styles.popoverRow} data-flx="voice.mixer.strip.send-popover-pan-row">
									<span data-flx="voice.mixer.strip.send-popover-pan-label">パン</span>
									<input
										type="range"
										className={styles.popoverPan}
										aria-label={`${openSend.destName} センドパン`}
										min={-1}
										max={1}
										step={0.01}
										disabled={openSend.followMainPan}
										value={openSend.followMainPan ? props.pan : openSend.pan}
										onChange={(event) =>
											props.onSendChange?.(openSend.routeId, {
												pan: clamp(Number.parseFloat(event.target.value), -1, 1),
											})
										}
										data-flx="voice.mixer.strip.send-pan"
									/>
									<span data-flx="voice.mixer.strip.send-popover-pan-value">
										{formatPan(openSend.followMainPan ? props.pan : openSend.pan)}
									</span>
								</div>
								<div className={styles.popoverRow} data-flx="voice.mixer.strip.send-popover-actions">
									<button
										type="button"
										className={styles.miniButton}
										onClick={() => setOpenSendId(null)}
										data-flx="voice.mixer.strip.send-popover-close"
									>
										閉じる
									</button>
									{props.onDeleteSend != null && (
										<button
											type="button"
											className={clsx(styles.miniButton, styles.deleteButton)}
											onClick={() => {
												props.onDeleteSend?.(openSend.routeId);
												setOpenSendId(null);
											}}
											data-flx="voice.mixer.strip.send-delete"
										>
											センド削除
										</button>
									)}
								</div>
							</div>
						</div>
					</div>
				</>
			)}
		</section>
	);
}

// ---------------------------------------------------------------------------
// Header view controls (Mix Window Views style, persisted in settings)
// ---------------------------------------------------------------------------

export function MixerViewControls<P extends MixerProfileLike>({
	profile,
	onEdit,
}: {
	profile: P;
	onEdit: MixerEdit<P>;
}) {
	const settings = (profile as MixerProfileLike).settings;
	const edit = (patch: Partial<MixerSettingsLike>) =>
		onEdit((draft) => {
			Object.assign((draft as unknown as MixerProfileLike).settings, patch);
		}, true);
	const toggle = (label: string, active: boolean, patch: Partial<MixerSettingsLike>, title?: string) => (
		<button
			type="button"
			className={clsx(styles.viewToggle, active && styles.viewToggleActive)}
			aria-pressed={active}
			title={title ?? label}
			onClick={() => edit(patch)}
			data-flx="voice.mixer.view-toggle"
		>
			{label}
		</button>
	);
	const meterMode = settings.mixerMeterMode ?? 'post';
	return (
		<div className={styles.viewControls} aria-label="ミキサー表示設定" data-flx="voice.mixer.view-controls">
			{toggle('インサート', settings.mixerShowInserts !== false, {mixerShowInserts: settings.mixerShowInserts === false})}
			{toggle('センド', settings.mixerShowSends !== false, {mixerShowSends: settings.mixerShowSends === false})}
			{toggle('I/O', settings.mixerShowIo !== false, {mixerShowIo: settings.mixerShowIo === false})}
			{toggle('状態', settings.mixerShowState !== false, {mixerShowState: settings.mixerShowState === false})}
			{toggle(settings.mixerNarrow ? 'Narrow' : 'Wide', settings.mixerNarrow === true, {mixerNarrow: settings.mixerNarrow !== true}, 'ストリップ幅 Wide/Narrow 切替')}
			<span className={styles.viewGroup} data-flx="voice.mixer.view-meter-mode">
				<span className={styles.viewLabel} data-flx="voice.mixer.view-label">メーター</span>
				{toggle('Pre', meterMode === 'pre', {mixerMeterMode: 'pre'}, 'Preフェーダー計測（インサート後・フェーダー前）')}
				{toggle('Post', meterMode === 'post', {mixerMeterMode: 'post'}, 'Postフェーダー計測（出力が受けるレベル）')}
			</span>
			<label className={styles.viewGroup} data-flx="voice.mixer.view-peak-hold">
				<span className={styles.viewLabel} data-flx="voice.mixer.view-label">ピークホールド</span>
				<select
					className={styles.miniSelect}
					aria-label="ピークホールド"
					value={settings.mixerPeakHold ?? '3s'}
					onChange={(event) => edit({mixerPeakHold: event.target.value as '3s' | 'infinite' | 'none'})}
					data-flx="voice.mixer.view-peak-hold-select"
				>
					<option value="3s" data-flx="voice.mixer.view-peak-hold-option">3秒</option>
					<option value="infinite" data-flx="voice.mixer.view-peak-hold-option">無限</option>
					<option value="none" data-flx="voice.mixer.view-peak-hold-option">なし</option>
				</select>
			</label>
			<button
				type="button"
				className={styles.viewToggle}
				title="全メーターのピーク/クリップ表示をクリア（Alt+メータークリックでも可）"
				onClick={clearAllMeters}
				data-flx="voice.mixer.view-clear-meters"
			>
				ピーク/クリップ クリア
			</button>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Strip bank: input strips + buses + pinned master, one shared profile
// ---------------------------------------------------------------------------

export interface MixerStripBankProps<P extends MixerProfileLike> {
	profile: P;
	levels: MixerLevels | null;
	engineRunning?: boolean | null;
	silenceSilent?: boolean;
	latencyMs?: number | null;
	/** 1: hide inserts/sends, 2: also I/O, 3: also state (panel height). */
	collapseLevel?: 0 | 1 | 2 | 3;
	fillHeight?: boolean;
	onEdit: MixerEdit<P>;
}

const BUS_ASSIGNMENTS: Array<{value: string; label: string}> = [
	{value: 'voice', label: '声'},
	{value: 'mix', label: 'Mix'},
	{value: 'discord', label: 'Discord'},
	{value: 'monitor', label: 'モニター'},
];

export function MixerStripBank<P extends MixerProfileLike>(props: MixerStripBankProps<P>) {
	const profile = props.profile as MixerProfileLike;
	const settings = profile.settings;
	const edit = (mutate: (draft: MixerProfileLike) => void, immediate = false) =>
		props.onEdit((draft) => mutate(draft as unknown as MixerProfileLike), immediate);

	const collapse = props.collapseLevel ?? 0;
	const narrow = settings.mixerNarrow === true;
	const meterMode = settings.mixerMeterMode ?? 'post';
	const peakHold = settings.mixerPeakHold ?? '3s';
	const view = {
		showInserts: settings.mixerShowInserts !== false && collapse < 1,
		showSends: settings.mixerShowSends !== false && collapse < 1,
		showIo: settings.mixerShowIo !== false && collapse < 2,
		showState: settings.mixerShowState !== false && collapse < 3,
		narrow,
		fillHeight: props.fillHeight,
		meterMode,
		peakHold,
	};

	const levels = props.levels;
	const liveMax = levels == null ? null : Math.max(levels.liveLeftDb, levels.liveRightDb);
	const anySolo = profile.strips.some((strip) => strip.solo) || profile.buses.some((bus) => bus.solo);
	const nameOf = (id: string) =>
		profile.sources.find((source) => source.id === id)?.name ??
		profile.buses.find((bus) => bus.id === id)?.name ??
		DESTINATION_LABELS[id] ??
		id;

	const vst3Slots = profile.voiceFx.vst3Slots ?? [];
	const insertSlotCount = Math.max(5, Math.ceil(vst3Slots.length / 5) * 5);
	const maxSends = Math.max(
		0,
		...[...profile.strips.map((strip) => strip.sourceId), ...profile.buses.map((bus) => bus.id)].map(
			(id) => profile.routes.filter((route) => route.fromId === id).length,
		),
	);
	const sendSlotCount = Math.max(5, Math.ceil(maxSends / 5) * 5);

	const emptyInserts = (): Array<MixerInsertSlot> =>
		Array.from({length: insertSlotCount}, () => ({label: '—', empty: true}));

	const sendsFor = (fromId: string): Array<MixerSendSlot> =>
		profile.routes
			.filter((route) => route.fromId === fromId)
			.map((route) => ({
				routeId: route.id,
				destName: nameOf(route.toId),
				gainDb: route.gainDb,
				enabled: route.enabled,
				muted: route.muted === true,
				preFader: route.preFader === true,
				followMainPan: route.followMainPan === true,
				pan: route.pan ?? 0,
			}));

	const destinationsFor = (fromId: string): Array<MixerSendDestination> => {
		const candidates = [
			...profile.buses.filter((bus) => bus.id !== fromId).map((bus) => ({id: bus.id, name: `${bus.name}バス`})),
			...DESTINATION_IDS.map((id) => ({id, name: DESTINATION_LABELS[id] as string})),
		];
		return candidates.map((candidate) => {
			if (profile.routes.some((route) => route.fromId === fromId && route.toId === candidate.id)) {
				return {...candidate, disabled: true, reason: 'exists'};
			}
			if (routeWouldCycle(profile.routes, fromId, candidate.id)) {
				return {...candidate, disabled: true, reason: 'cycle'};
			}
			return {...candidate, disabled: false};
		});
	};

	const sendHandlers = (fromId: string) => ({
		onAddSend: (toId: string) =>
			edit((draft) => {
				if (draft.routes.some((route) => route.fromId === fromId && route.toId === toId)) return;
				if (routeWouldCycle(draft.routes, fromId, toId)) return;
				// A newly created send always starts silent (-inf).
				draft.routes.push({
					id: `route-${fromId}-${toId}-${Date.now()}`,
					fromId,
					toId,
					enabled: true,
					gainDb: -60,
					preFader: false,
					followMainPan: false,
					pan: 0,
					muted: false,
				});
			}, true),
		onSendChange: (routeId: string, patch: Partial<MixerRouteLike>) =>
			edit((draft) => {
				const route = draft.routes.find((candidate) => candidate.id === routeId);
				if (route) Object.assign(route, patch);
			}),
		onDeleteSend: (routeId: string) =>
			edit((draft) => {
				draft.routes = draft.routes.filter((route) => route.id !== routeId);
			}, true),
	});

	const engineLine =
		props.engineRunning == null
			? 'エンジン状態不明'
			: props.engineRunning
				? `エンジン稼働中${props.latencyMs != null ? ` / ${props.latencyMs.toFixed(1)}ms` : ''}`
				: 'エンジン停止中';
	const silenceLine = props.silenceSilent ? '警告: 無音検知' : null;

	const gateProcessor = profile.voiceFx.processors.find((processor) => processor.kind === 'gate');
	const gateGlobalEnabled = settings.gateEnabled !== false && (gateProcessor?.enabled ?? true);
	const gateThreshold = settings.gateThresholdDb ?? gateProcessor?.params.thresholdDb ?? -45;
	// Gate section (output side). Level is the post-fader bus approximation,
	// matching the post-fader threshold reference.
	const gateFor = (stripEnabled: boolean, levelDb: number | null, onToggle: () => void) => {
		const enabled = gateGlobalEnabled && stripEnabled;
		const grDb = enabled && levelDb != null ? clamp(gateThreshold - levelDb, 0, 24) : null;
		return {
			enabled,
			stripEnabled,
			globalEnabled: gateGlobalEnabled,
			thresholdDb: gateThreshold,
			stateText: !gateGlobalEnabled
				? '全体無効'
				: !stripEnabled
					? 'バイパス'
					: levelDb == null
						? '開閉 —（近似）'
						: levelDb > gateThreshold
							? '開（近似）'
							: '閉（近似）',
			grDb,
			onToggle,
		};
	};
	const toggleGate = (apply: (draft: MixerProfileLike, nextStripEnabled: boolean) => void, stripEnabled: boolean) =>
		edit((draft) => {
			if (!gateGlobalEnabled) {
				// Turning a strip gate on also re-enables the global gate.
				draft.settings.gateEnabled = true;
				const processor = draft.voiceFx.processors.find((p) => p.kind === 'gate');
				if (processor) processor.enabled = true;
				apply(draft, true);
			} else {
				apply(draft, !stripEnabled);
			}
		}, true);

	return (
		<div className={clsx(styles.bank, props.fillHeight && styles.bankFill)} data-flx="voice.mixer.bank">
			{profile.strips.map((strip) => {
				const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
				const name = source?.name ?? strip.sourceId;
				const isVoice = source?.kind === 'voice-mic' || source?.kind === 'microphone';
				const isDaw = source?.kind === 'daw-share';
				const kind: MixerStripKind = isVoice ? 'voice' : isDaw ? 'daw' : 'input';
				const typeLabel = isVoice ? '声' : isDaw ? 'DAW共有' : '入力';
				// Inserts are VST3 only; the gate is the output-side last stage.
				const inserts: Array<MixerInsertSlot> = isVoice
					? vst3Slots.map((slot) => ({
							label: slot.name,
							bypassed: slot.bypassed || !slot.enabled,
							title: `VST3: ${slot.name}（クリックでバイパス切替）`,
							onToggle: () =>
								edit((draft) => {
									const target = (draft.voiceFx.vst3Slots ?? []).find((s) => s.id === slot.id);
									if (target) target.bypassed = !target.bypassed;
								}, true),
						}))
					: [];
				while (inserts.length < insertSlotCount) inserts.push({label: '—', empty: true});
				const patchStrip = (patch: Partial<MixerStripLike>, immediate = false) =>
					edit((draft) => {
						const target = draft.strips.find((candidate) => candidate.sourceId === strip.sourceId);
						if (target) Object.assign(target, patch);
					}, immediate);
				const stripGateEnabled = strip.gateEnabled ?? isVoice;
				const stripLevelDb = isVoice ? (levels?.voiceDb ?? null) : liveMax;
				const gate = gateFor(stripGateEnabled, stripLevelDb, () =>
					toggleGate((draft, next) => {
						const target = draft.strips.find((candidate) => candidate.sourceId === strip.sourceId);
						if (target) target.gateEnabled = next;
					}, stripGateEnabled),
				);
				return (
					<ChannelStrip
						key={strip.sourceId}
						{...view}
						name={name}
						typeLabel={typeLabel}
						kind={kind}
						dimmed={anySolo && !strip.solo}
						inputPreamp={{
							percent: strip.preampPercent ?? 100,
							onChange: (preampPercent) => patchStrip({preampPercent}),
						}}
						outputPreamp={{
							percent: strip.outputPreampPercent ?? 100,
							onChange: (outputPreampPercent) => patchStrip({outputPreampPercent}),
						}}
						inserts={inserts}
						sends={sendsFor(strip.sourceId)}
						sendSlotCount={sendSlotCount}
						sendDestinations={destinationsFor(strip.sourceId)}
						{...sendHandlers(strip.sourceId)}
						ioInput={source == null ? strip.sourceId : `${source.name}（${source.kind}）`}
						ioOutputValue={strip.busAssignment}
						ioOutputOptions={BUS_ASSIGNMENTS}
						onIoOutputChange={(busAssignment) => patchStrip({busAssignment}, true)}
						groupId={strip.groupId ?? null}
						onGroupChange={(groupId) => patchStrip({groupId}, true)}
						monitorGainDb={strip.monitorGainDb}
						onMonitorGainChange={(monitorGainDb) => patchStrip({monitorGainDb})}
						stateLines={[engineLine, ...(silenceLine != null ? [silenceLine] : []), 'メーター: バス計測（近似）']}
						inputEnabled={source?.enabled ?? true}
						inputEnabledLabel={isDaw ? 'DAW Share入力' : '入力有効'}
						onInputEnabledChange={
							source == null
								? undefined
								: (enabled) =>
										edit((draft) => {
											const target = draft.sources.find((candidate) => candidate.id === source.id);
											if (target) target.enabled = enabled;
										}, true)
						}
						pan={strip.pan}
						onPanChange={(pan) => patchStrip({pan})}
						gainDb={strip.gainDb}
						onGainChange={(gainDb) =>
							edit((draft) => {
								const target = draft.strips.find((candidate) => candidate.sourceId === strip.sourceId);
								if (target == null) return;
								const delta = gainDb - target.gainDb;
								target.gainDb = gainDb;
								// Grouped faders move together, preserving offsets.
								if (target.groupId != null && target.groupId !== '') {
									for (const member of draft.strips) {
										if (member !== target && member.groupId === target.groupId) {
											member.gainDb = clamp(round1(member.gainDb + delta), -60, 12);
										}
									}
								}
							})
						}
						levelsDb={[stripLevelDb]}
						grDb={gate.grDb}
						gate={gate}
						muted={strip.muted}
						onMuteChange={(muted) => patchStrip({muted}, true)}
						solo={strip.solo}
						onSoloChange={(solo) => patchStrip({solo}, true)}
						monitor={strip.monitor}
						onMonitorChange={(monitor) => patchStrip({monitor}, true)}
					/>
				);
			})}

			{profile.buses.map((bus) => {
				const patchBus = (patch: Partial<MixerBusLike>, immediate = false) =>
					edit((draft) => {
						const target = draft.buses.find((candidate) => candidate.id === bus.id);
						if (target) Object.assign(target, patch);
					}, immediate);
				const outputs = profile.routes
					.filter((route) => route.fromId === bus.id && route.enabled && !route.muted)
					.map((route) => nameOf(route.toId));
				const busGateEnabled = bus.gateEnabled === true;
				const busLevels: Array<number | null> =
					bus.id === 'voice-bus'
						? [levels?.voiceDb ?? null]
						: bus.id === 'monitor-bus' || bus.id === 'record-bus'
							? [null]
							: levels == null
								? [null, null]
								: [levels.liveLeftDb, levels.liveRightDb];
				const busLevelDb = busLevels.reduce<number | null>(
					(max, db) => (db == null ? max : max == null ? db : Math.max(max, db)),
					null,
				);
				const busGate = gateFor(busGateEnabled, busLevelDb, () =>
					toggleGate((draft, next) => {
						const target = draft.buses.find((candidate) => candidate.id === bus.id);
						if (target) target.gateEnabled = next;
					}, busGateEnabled),
				);
				return (
					<ChannelStrip
						key={bus.id}
						{...view}
						name={bus.name}
						typeLabel="バス"
						kind="bus"
						dimmed={anySolo && !bus.solo && bus.soloSafe !== true}
						inputPreamp={{
							percent: bus.preampPercent ?? 100,
							onChange: (preampPercent) => patchBus({preampPercent}),
						}}
						outputPreamp={{
							percent: bus.outputPreampPercent ?? 100,
							onChange: (outputPreampPercent) => patchBus({outputPreampPercent}),
						}}
						inserts={emptyInserts()}
						sends={sendsFor(bus.id)}
						sendSlotCount={sendSlotCount}
						sendDestinations={destinationsFor(bus.id)}
						{...sendHandlers(bus.id)}
						ioInput={`${bus.name}バス入力`}
						ioOutputText={outputs.length > 0 ? outputs.join(' / ') : '未割当'}
						stateLines={[
							engineLine,
							bus.soloSafe === true ? 'Solo Safe 有効' : 'Solo Safe 無効',
							bus.id === 'monitor-bus' || bus.id === 'record-bus' ? 'メーター: 未計測' : 'メーター: バス計測（近似）',
						]}
						pan={bus.pan}
						onPanChange={(pan) => patchBus({pan})}
						gainDb={bus.gainDb}
						onGainChange={(gainDb) => patchBus({gainDb})}
						levelsDb={busLevels}
						grDb={busGate.grDb}
						gate={busGate}
						muted={bus.muted}
						onMuteChange={(muted) => patchBus({muted}, true)}
						solo={bus.solo}
						onSoloChange={(solo) => patchBus({solo}, true)}
						soloSafe={bus.soloSafe === true}
						onSoloSafeChange={(soloSafe) => patchBus({soloSafe}, true)}
					/>
				);
			})}

			<ChannelStrip
				{...view}
				name="マスター"
				typeLabel="マスター"
				kind="master"
				dimmed={anySolo && settings.masterSoloSafe === false}
				outputPreamp={{
					percent: settings.masterOutputPreampPercent ?? 100,
					onChange: (masterOutputPreampPercent) =>
						edit((draft) => {
							draft.settings.masterOutputPreampPercent = masterOutputPreampPercent;
						}),
				}}
				inserts={emptyInserts()}
				insertNote="ポストフェーダー"
				sends={[]}
				sendSlotCount={sendSlotCount}
				sendDestinations={[]}
				ioInput="全バス"
				ioOutputText="送信出力"
				stateLines={[engineLine, 'クリップ=出力過負荷', '出力プリアンプのみ（ゲート無し）']}
				pan={settings.masterPan ?? 0}
				onPanChange={(masterPan) =>
					edit((draft) => {
						draft.settings.masterPan = masterPan;
					})
				}
				gainDb={settings.masterGainDb ?? 0}
				onGainChange={(masterGainDb) =>
					edit((draft) => {
						draft.settings.masterGainDb = masterGainDb;
					})
				}
				levelsDb={levels == null ? [null, null] : [levels.liveLeftDb, levels.liveRightDb]}
				muted={settings.masterMuted === true}
				onMuteChange={(masterMuted) =>
					edit((draft) => {
						draft.settings.masterMuted = masterMuted;
					}, true)
				}
				soloSafe={settings.masterSoloSafe !== false}
				onSoloSafeChange={(masterSoloSafe) =>
					edit((draft) => {
						draft.settings.masterSoloSafe = masterSoloSafe;
					}, true)
				}
			/>
		</div>
	);
}
