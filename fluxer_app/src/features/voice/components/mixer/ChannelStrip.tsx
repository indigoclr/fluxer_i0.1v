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
 * Signal order per displayed track (Gate 3 minimal configuration:
 * fixed + one stereo additional input + one stereo Bus + Master):
 * input -> input preamp (built-in, always present, 0-398% linear,
 * +12.0 dB max, unity 100%) -> insert chain (built-in / VST3
 * mixed, capacity 16, display A-J + scroll; iGATE is a built-in
 * insert placed anywhere in the chain, not a fixed strip stage)
 * -> mute/solo -> fader/pan -> main output (fixed: Master direct
 * plus one post-fader send to the Bus; additional: Master | Bus |
 * OFF; Bus: Master). There is no output preamp. Master has NO
 * plugin mechanism and an inoperable fader: meter only. Saved
 * Master inserts / extra tracks stay preserved, never displayed
 * or routed. One visible insert is one running plug-in.
 *
 * Metering: engine reports per-source levels (sources[]) plus voice/live
 * bus levels; strips use their own source level, buses use bus levels. Post-fader metering (fixed), solo-safe dimming, send
 * follow-pan and fader groups are profile/UI semantics;
 * engine-side enforcement is not verified here.
 */

import styles from '@app/features/voice/components/mixer/ChannelStrip.module.css';
import {
	INSERT_CHAIN_CAPACITY,
	insertSlotDisplayCount,
	isEmptyInsertSlot,
	moveInsert,
	occupiedInsertCount,
	placeInsertAt,
	removeInsertAt,
} from '@app/features/voice/components/mixer/MixerHistory';

export {
	HISTORY_COALESCE_MS,
	historyCoalesceKey,
	INSERT_CHAIN_CAPACITY,
	INSERT_SLOT_COUNT,
	insertSlotDisplayCount,
	ProfileHistory,
	sendSlotDisplayCount,
	shouldRecordHistory,
} from '@app/features/voice/components/mixer/MixerHistory';
import {numericReadoutDue, observeDynamicDisplay} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {
	BUILTIN_EDITOR_HEIGHT_PX,
	BUILTIN_EDITOR_WIDTH_PX,
	closeBuiltinEditorPopup,
	moveBuiltinEditorPopup,
	openBuiltinEditorPopup,
	pruneBuiltinEditorPopups,
	raiseBuiltinEditorPopup,
	type BuiltinEditorPopup,
} from '@app/features/voice/components/mixer/BuiltinEditorPopups';
import {
	CLOSED_MIXER_POPOVERS,
	MIXER_POPOVER_OPEN_EVENT,
	type MixerPopoverKind,
	type MixerPopoverOpenDetail,
	type MixerPopoverSnapshot,
	mixerWarningsShouldReset,
	newlyOpenedMixerPopover,
} from '@app/features/voice/components/mixer/MixerPopovers';
import {builtinInsertDefaults, builtinParamRange, type BuiltinInsertKind} from '@app/features/voice/studio/BuiltinDefaults';
import {formatKnobValue} from '@app/features/voice/components/mixer/BuiltinKnobFormat';
import {masterLatencyLines, type MixerLatencyInfo} from '@app/features/voice/components/mixer/MasterLatency';
import {isIoDetectErrorResponse, masterIoDetectLine, retainPreviousOnIoDetectError, type MixerIoDetectStatus} from '@app/features/voice/components/mixer/MasterIoDetect';

export type {MixerLatencyInfo} from '@app/features/voice/components/mixer/MasterLatency';
export type {MixerIoDetectStatus} from '@app/features/voice/components/mixer/MasterIoDetect';
import {beginMixerMicExplicitSelection, beginMixerMicNoneExplicitSelection, getStandardMicSyncState, syncStudioMicNoneToStandard, syncStudioMicToStandard} from '@app/features/voice/studio/MicDeviceSync';
import {enumerateShareInputs} from '@app/features/voice/studio/ShareInputsEnumeration';
import {isStudioPluginUiVisible, isStudioRoutingUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {
	FEEDBACK_LOOP_GAIN_CAP_DB,
	feedbackLoopPath,
	type MixerBusInputCandidate,
} from '@app/features/voice/components/mixer/BusInput';

export {
	busInputCandidates,
	FEEDBACK_LOOP_GAIN_CAP_DB,
	feedbackLoopPath,
	routeWouldCycle,
	setBusInput,
	type MixerBusInputCandidate,
} from '@app/features/voice/components/mixer/BusInput';
import {
	decodeRouteDestination,
	encodeRouteDestination,
	MASTER_IN_ID,
	MIXER_MAIN_OUTPUT_CHOICES,
	routeDestinationKnown,
	routeDestinationLabel,
	sameRouteDestination,
} from '@app/features/voice/components/mixer/MixerDestinations';
import {
	additionalSelfCaptures,
	ensureMinimalMixerEntities,
	fixedSendAudible,
	selectedInputWarning,
	minimalMixerProfileView,
	selectMinimalMixer,
	STEREO_BUS_DISPLAY_NAME,
} from '@app/features/voice/components/mixer/MinimalMixer';
import {canonicalAudioShareOutputKind} from '@app/features/voice/components/mixer/AudioShareOutput';
import {clsx} from 'clsx';
import type {
	KeyboardEvent as ReactKeyboardEvent,
	PointerEvent as ReactPointerEvent,
	ReactNode,
} from 'react';
import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

// ---------------------------------------------------------------------------
// Profile shapes (structural subset of fluxer_desktop/src/studio/Types.ts)
// ---------------------------------------------------------------------------

export interface MixerSourceLike {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	/** WASAPI endpoint id for capture / render-loopback; null for process. */
	deviceId?: string | null;
	inputKind?: string;
	/** capture / render-loopback / process-loopback (mixer-input). */
	inputGroup?: string;
	targetProcessId?: number | null;
	targetProcessName?: string | null;
	deviceName?: string | null;
	channelPairStart?: number;
}

export interface MixerStripLike {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	/** Built-in input preamp percent 0-398 (+12.0 dB max; unity 100). */
	preampPercent?: number;
	soloSafe?: boolean;
	color?: string | null;
	inactive?: boolean;
	/** Gate 3 insert chain (additional track; fixed uses voiceFx). */
	inserts?: Array<MixerProfileInsertSlot>;
}

export interface MixerBusLike {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	soloSafe?: boolean;
	preampPercent?: number;
	color?: string | null;
	inactive?: boolean;
	/** Gate 3 insert chain. */
	inserts?: Array<MixerProfileInsertSlot>;
}

export interface MixerRouteLike {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	/** Main-output assignment (I/O OUT selector); sends omit this. */
	mainOutput?: boolean;
	/** MasterIN ("Out") routes: final destination after the master. */
	masterDestination?: string;
}

export interface MixerSettingsLike {
	masterGainDb?: number;
	masterMuted?: boolean;
	masterSoloSafe?: boolean;
	mixerNarrow?: boolean;
	mixerPeakHold?: '3s' | 'infinite' | 'none';
	mixerBottomCollapsed?: boolean;
	/** Saved only: meter size change abolished 2026-12-15, never displayed or wired. */
	mixerWideMeters?: boolean;
	mixerPanelHeightPx?: number;
	mixerFrozenInsertEnabled?: Record<string, boolean> | null;
	/** Remembered editor popup position per slot id (built-in + VST3). */
	pluginEditorPositions?: Record<string, {x: number; y: number}>;
}

export interface MixerProfileInsertSlot {
	id: string;
	name: string;
	enabled: boolean;
	bypassed: boolean;
	classId?: string | null;
	path?: string;
	stateBase64?: string | null;
	builtinKind?: 'gate' | 'eq' | 'compressor' | 'gain' | null;
	builtinParams?: Record<string, number | boolean>;
	/** Empty well placeholder: position kept, engine skips it. */
	empty?: boolean;
}

export interface MixerProfileLike {
	sources: Array<MixerSourceLike>;
	strips: Array<MixerStripLike>;
	buses: Array<MixerBusLike>;
	routes: Array<MixerRouteLike>;
	/** Legacy Master inserts: preserved, never displayed/routed. */
	masterInserts?: Array<MixerProfileInsertSlot>;
	voiceFx: {
		/** Mic capture endpoint id (WASAPI); null = system default. */
		inputDeviceId?: string | null;
		vst3Slots?: Array<MixerProfileInsertSlot>;
	};
	vst3Blacklist?: Array<string>;
	vst3CrashStrikes?: Record<string, number>;
	settings: MixerSettingsLike;
}

export interface MixerLevels {
	sources?: Array<{sourceId: string; leftDb: number; rightDb: number; state: string}>;
	buses?: Array<{busId: string; leftDb: number; rightDb: number}>;
	voiceDb: number;
	liveLeftDb: number;
	liveRightDb: number;
	/** Post-master call tap (master strip meter); absent on old engines. */
	masterLeftDb?: number;
	masterRightDb?: number;
	/** Per built-in-slot GR from the engine (gate grDb: 0 = open). */
	builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; gateOpen?: boolean | null; inDb?: number; outDb?: number}>;
}

export type MixerEdit<P> = (mutate: (draft: P) => void, immediate?: boolean) => void;

// Track output candidates come from MixerDestinations: main
// OUT is a bus or the one Master; Master OUT is one stereo
// signal (Fluxer single track + Discord + mic-test return).
// Sends may also go to Monitor (local cue, never transmitted).
// Buses are generic: no bus id has a fixed internal meaning.

const clamp = (value: number, min: number, max: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * Focus without scrolling. Plain autoFocus/focus() scrolls every
 * scrollable ancestor to reveal the target; inside the nested
 * bank/insert-list/settings scrollers that read as the whole screen
 * jumping ("ガタつき") whenever a menu, picker or numeric input
 * opened. The element is already on screen by construction.
 */
const focusWithoutScroll = (el: HTMLElement | null) => {
	el?.focus({preventScroll: true});
};

/**
 * Drag-input coalescing: high-rate mice/trackpads fire pointermove far
 * above display rate, and every emission used to clone the whole studio
 * profile and re-render the entire strip bank. Emissions are now capped
 * at one per animation frame (intermediates dropped, never queued),
 * unchanged values are dropped before they cost a profile edit, and
 * flush() on pointer-up lands the exact final value synchronously.
 * Discrete input (keys, Alt-click reset, numeric entry) uses emitNow.
 */
function useDragChange(onChange: (value: number) => void, currentValue: number) {
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const currentRef = useRef(currentValue);
	currentRef.current = currentValue;
	const pendingRef = useRef<number | null>(null);
	const rafRef = useRef<number | null>(null);
	const flush = useCallback(() => {
		if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
		rafRef.current = null;
		const pending = pendingRef.current;
		pendingRef.current = null;
		if (pending != null && pending !== currentRef.current) onChangeRef.current(pending);
	}, []);
	const emit = useCallback(
		(value: number) => {
			if (value === pendingRef.current) return;
			if (pendingRef.current == null && value === currentRef.current) return;
			pendingRef.current = value;
			if (rafRef.current == null && typeof requestAnimationFrame === 'function') {
				rafRef.current = requestAnimationFrame(() => {
					rafRef.current = null;
					flush();
				});
			} else if (rafRef.current == null) {
				flush();
			}
		},
		[flush],
	);
	const emitNow = useCallback((value: number) => {
		if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
		rafRef.current = null;
		pendingRef.current = null;
		onChangeRef.current(value);
	}, []);
	useEffect(
		() => () => {
			if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
		},
		[],
	);
	return {emit, flush, emitNow};
}

/** gainDb <= -60 is displayed as -inf (bottom of fader travel). */
export function formatDb(db: number): string {
	return db <= -60 ? '-∞' : `${round1(db).toFixed(1)}`;
}

/** Input preamp percent (0-398 linear, +12.0 dB max) to dB; 0% is -inf. */
export const INPUT_PREAMP_MAX_PERCENT = 398;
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
	const dragRef = useRef<{grabOffsetPx: number; rectTop: number; rectHeight: number} | null>(null);
	const [dragging, setDragging] = useState(false);
	const valueRef = useRef(valueDb);
	valueRef.current = valueDb;
	const dragChange = useDragChange(onChange, valueDb);

	// Rect is captured once at grab time: reading it per pointermove
	// forces layout after every profile re-render.
	const dbFromClientY = (clientY: number): number => {
		const drag = dragRef.current;
		if (drag == null || drag.rectHeight === 0) return valueRef.current;
		return faderPositionToDb(1 - (clientY - drag.rectTop) / drag.rectHeight);
	};

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.altKey) {
			// Alt-click resets to unity.
			event.preventDefault();
			dragChange.emitNow(0);
			return;
		}
		event.preventDefault();
		trackRef.current?.focus({preventScroll: true});
		trackRef.current?.setPointerCapture(event.pointerId);
		// Grab-relative drag: clicking the track never jumps the level;
		// the cap follows the pointer delta from the grab point.
		const rect = trackRef.current?.getBoundingClientRect();
		const capY = rect == null ? event.clientY : rect.top + (1 - dbToFaderPosition(valueDb)) * rect.height;
		dragRef.current = {grabOffsetPx: event.clientY - capY, rectTop: rect?.top ?? 0, rectHeight: rect?.height ?? 0};
		setDragging(true);
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (drag == null) return;
		const db = dbFromClientY(event.clientY - drag.grabOffsetPx);
		// Gentle unity detent while dragging only (keys stay exact).
		dragChange.emit(Math.abs(db) <= 0.25 ? 0 : db);
	};
	const endDrag = () => {
		dragRef.current = null;
		dragChange.flush();
		setDragging(false);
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
			dragChange.emitNow(clamp(round1(next), -60, 12));
		}
	};

	const position = dbToFaderPosition(valueDb);
	return (
		<div
			ref={trackRef}
			className={clsx(styles.faderTrack, compact && styles.faderTrackCompact, dragging && styles.faderDragging)}
			role="slider"
			tabIndex={0}
			aria-label={label}
			aria-orientation="vertical"
			aria-valuemin={-60}
			aria-valuemax={12}
			aria-valuenow={round1(clamp(valueDb, -60, 12))}
			aria-valuetext={`${formatDb(valueDb)} dB`}
			title={`${label}: ${formatDb(valueDb)} dB（Alt+クリック／ダブルクリックで0dB）`}
			onDoubleClick={() => dragChange.emitNow(0)}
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
// Live meter feed (2026-12-14): engine levels are pushed main->renderer
// at the tier-capped rate (high 60 fps) and fanned out here WITHOUT
// React state, so meters update at display rate while the strip bank
// re-renders only on the slow status poll. Each StripMeter coalesces
// to requestAnimationFrame (intermediates dropped, never queued) and
// draws by transform only. Hidden windows receive no push (main-side
// guard) and rAF stops while hidden; unmount unsubscribes.
// ---------------------------------------------------------------------------

type MixerLevelsListener = (levels: MixerLevels) => void;
const mixerLevelsListeners = new Set<MixerLevelsListener>();

/** Validate + fan out one pushed levels payload. */
export function publishMixerLevels(raw: unknown): void {
	if (raw == null || typeof raw !== 'object') return;
	const record = raw as Record<string, unknown>;
	if (
		typeof record.voiceDb !== 'number' ||
		typeof record.liveLeftDb !== 'number' ||
		typeof record.liveRightDb !== 'number'
	) {
		return;
	}
	const levels = record as unknown as MixerLevels;
	for (const listener of mixerLevelsListeners) listener(levels);
}

function subscribeMixerLevels(listener: MixerLevelsListener): () => void {
	mixerLevelsListeners.add(listener);
	return () => {
		mixerLevelsListeners.delete(listener);
	};
}

/** Meter fall ballistics: instant attack, linear-in-dB fall. */
export const METER_FALL_DB_PER_SEC = 24;
/** No pushed frame for this long = stale (engine stopped / hidden):
 * the bar decays to the floor instead of freezing mid-level. */
const METER_STALE_MS = 350;
const METER_FLOOR_DB = -60;

// ---------------------------------------------------------------------------
// Meter (same travel as the fader; transform updates, peak hold, clip latch)
// ---------------------------------------------------------------------------

function StripMeter({
	levelsDb,
	feed,
	peakHold,
	label,
}: {
	/** Slow-poll snapshot: aria text, channel count, fallback target. */
	levelsDb: Array<number | null>;
	/** Live selector over pushed engine levels (display-rate path). */
	feed?: (levels: MixerLevels) => Array<number | null>;
	peakHold: '3s' | 'infinite' | 'none';
	label: string;
}) {
	const rootRef = useRef<HTMLButtonElement | null>(null);
	// Dynamic-display gate: invisible (minimized/background/stored/
	// scrolled away) meters do not accept frames, latch new peaks or
	// run rAF. Existing peak/clip state is preserved untouched and
	// the 3 s peak clock pauses; audio processing is unaffected.
	const visibleRef = useRef(typeof document === 'undefined' || document.visibilityState !== 'hidden');
	const hiddenSinceRef = useRef<number | null>(null);
	const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const innerRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const peakLineRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const clipLightRefs = useRef<Array<HTMLSpanElement | null>>([]);
	const lastNumericAtRef = useRef(0);
	const numericTimerRef = useRef<number | null>(null);
	const peaksRef = useRef<Array<number | null>>(levelsDb.map(() => null));
	const peakAtRef = useRef<Array<number>>(levelsDb.map(() => 0));
	const clipRef = useRef<Array<boolean>>(levelsDb.map(() => false));
	const [, setTick] = useState(0);
	// Ballistics state, all outside React: latest target per channel,
	// the displayed (attack/fall-shaped) value, and the rAF handle.
	const targetRef = useRef<Array<number | null>>(levelsDb);
	const shownRef = useRef<Array<number>>(levelsDb.map(() => METER_FLOOR_DB));
	const lastFeedAtRef = useRef(0);
	const rafRef = useRef<number | null>(null);
	const lastFrameAtRef = useRef(0);
	const lastLevelRef = useRef<Array<number>>([]);
	const feedRef = useRef(feed);
	feedRef.current = feed;
	const peakHoldRef = useRef(peakHold);
	peakHoldRef.current = peakHold;
	const channelCount = levelsDb.length;

	// Peak line + clip light paint straight to the DOM (display
	// rate, like the bar); only the numeric aria/title text goes
	// through React, throttled to ~10 fps by scheduleNumericTick.
	const paintPeakClip = useCallback((index: number) => {
		const peak = peaksRef.current[index] ?? null;
		const line = peakLineRefs.current[index];
		if (line != null) {
			line.style.display = peak == null ? 'none' : '';
			if (peak != null) {
				line.style.bottom = `${meterPosition(peak) * 100}%`;
				line.className = clsx(
					styles.peakLine,
					peak >= 0 ? styles.peakClip : peak >= -6 ? styles.peakHot : styles.peakOk,
				);
			}
		}
		clipLightRefs.current[index]?.classList.toggle(styles.clipLightOn, clipRef.current[index] === true);
	}, []);

	const scheduleNumericTick = useCallback(() => {
		const now = performance.now();
		if (numericReadoutDue(lastNumericAtRef.current, now)) {
			lastNumericAtRef.current = now;
			setTick((tick) => tick + 1);
			return;
		}
		if (numericTimerRef.current != null) return;
		const waitMs = Math.max(0, lastNumericAtRef.current + 100 - now);
		numericTimerRef.current = window.setTimeout(() => {
			numericTimerRef.current = null;
			if (!visibleRef.current) return;
			lastNumericAtRef.current = performance.now();
			setTick((tick) => tick + 1);
		}, waitMs);
	}, []);

	const clear = () => {
		peaksRef.current = levelsDb.map(() => null);
		clipRef.current = levelsDb.map(() => false);
		levelsDb.forEach((_, index) => paintPeakClip(index));
		lastNumericAtRef.current = performance.now();
		setTick((tick) => tick + 1);
	};
	const clearRef = useRef(clear);
	clearRef.current = clear;
	useEffect(() => {
		const listener = () => clearRef.current();
		window.addEventListener(CLEAR_METERS_EVENT, listener);
		return () => window.removeEventListener(CLEAR_METERS_EVENT, listener);
	}, []);

	// One animation frame: shape shown toward target (instant attack,
	// METER_FALL_DB_PER_SEC fall), draw by transform only, expire 3 s
	// peaks, and keep looping only while something is still moving or
	// a peak expiry is pending — a silent, settled meter costs zero.
	const drawFrame = useCallback((now: number) => {
		rafRef.current = null;
		if (!visibleRef.current) return;
		const dtSec = Math.min(0.1, Math.max(0, (now - lastFrameAtRef.current) / 1000));
		lastFrameAtRef.current = now;
		const stale = lastFeedAtRef.current === 0 || now - lastFeedAtRef.current > METER_STALE_MS;
		let moving = false;
		let changed = false;
		const expiredIndexes: Array<number> = [];
		for (let index = 0; index < channelCount; index++) {
			const rawTarget = stale ? null : (targetRef.current[index] ?? null);
			const target =
				rawTarget == null || !Number.isFinite(rawTarget) ? METER_FLOOR_DB : Math.max(METER_FLOOR_DB, rawTarget);
			const shown = shownRef.current[index] ?? METER_FLOOR_DB;
			const next =
				target >= shown ? target : Math.max(target, shown - METER_FALL_DB_PER_SEC * dtSec);
			shownRef.current[index] = next;
			if (next > target + 0.01) moving = true;
			const level = meterPosition(next);
			if (lastLevelRef.current[index] !== level) {
				lastLevelRef.current[index] = level;
				const bar = barRefs.current[index];
				const inner = innerRefs.current[index];
				if (bar != null) bar.style.transform = `scaleY(${level})`;
				if (inner != null) inner.style.transform = `scaleY(${level > 0.001 ? 1 / level : 1})`;
			}
			if (
				peakHoldRef.current === '3s' &&
				peaksRef.current[index] != null &&
				now - (peakAtRef.current[index] ?? 0) > 3000
			) {
				peaksRef.current[index] = null;
				changed = true;
				expiredIndexes.push(index);
			}
			if (peakHoldRef.current === '3s' && peaksRef.current[index] != null) moving = true;
		}
		if (changed) {
			for (const index of expiredIndexes) paintPeakClip(index);
			scheduleNumericTick();
		}
		if (moving && typeof requestAnimationFrame === 'function') {
			rafRef.current = requestAnimationFrame(drawFrame);
		}
	}, [channelCount, paintPeakClip, scheduleNumericTick]);

	const kick = useCallback(() => {
		if (!visibleRef.current) return;
		if (rafRef.current == null && typeof requestAnimationFrame === 'function') {
			lastFrameAtRef.current = performance.now();
			rafRef.current = requestAnimationFrame(drawFrame);
		}
	}, [drawFrame]);

	// Accept a new target frame (pushed or poll fallback): peak/clip
	// latch from the raw value and paint to the DOM at once; bar
	// motion via the rAF loop. React re-renders (numeric aria/title
	// only) at ~10 fps, and only when clip toggles or the peak
	// moves >= 0.5 dB.
	const accept = useCallback(
		(next: Array<number | null>) => {
			if (!visibleRef.current) return;
			const now = performance.now();
			lastFeedAtRef.current = now;
			targetRef.current = next;
			let changed = false;
			next.forEach((db, index) => {
				if (db == null || !Number.isFinite(db)) return;
				let paint = false;
				if (db >= 0 && !clipRef.current[index]) {
					clipRef.current[index] = true;
					changed = true;
					paint = true;
				}
				if (peakHoldRef.current !== 'none') {
					const peak = peaksRef.current[index] ?? null;
					const expired =
						peakHoldRef.current === '3s' && now - (peakAtRef.current[index] ?? 0) > 3000;
					if (peak == null || db >= peak || expired) {
						if (peak == null || Math.abs(db - peak) >= 0.5 || expired) changed = true;
						peaksRef.current[index] = db;
						peakAtRef.current[index] = now;
						paint = true;
					}
				}
				if (paint) paintPeakClip(index);
			});
			if (changed) scheduleNumericTick();
			kick();
		},
		[kick, paintPeakClip, scheduleNumericTick],
	);

	// Live push subscription (display-rate path).
	const hasFeed = feed != null;
	useEffect(() => {
		if (!hasFeed) return;
		return subscribeMixerLevels((levels) => {
			const select = feedRef.current;
			if (select != null) accept(select(levels));
		});
	}, [accept, hasFeed]);

	// Slow-poll fallback: only when no push has arrived recently
	// (bridge without onLevels, engine stopped), so a stale snapshot
	// never overwrites a fresher pushed frame.
	useEffect(() => {
		if (performance.now() - lastFeedAtRef.current < 500) return;
		accept(levelsDb);
	}, [levelsDb, accept]);

	// Channel-count change (mono <-> stereo): reset per-channel state.
	useEffect(() => {
		peaksRef.current = Array.from({length: channelCount}, () => null);
		peakAtRef.current = Array.from({length: channelCount}, () => 0);
		clipRef.current = Array.from({length: channelCount}, () => false);
		shownRef.current = Array.from({length: channelCount}, () => METER_FLOOR_DB);
		for (let index = 0; index < channelCount; index++) paintPeakClip(index);
		kick();
	}, [channelCount, kick, paintPeakClip]);

	useEffect(() => observeDynamicDisplay(rootRef.current, (visible) => {
		visibleRef.current = visible;
		if (!visible) {
			hiddenSinceRef.current = performance.now();
			if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
			if (numericTimerRef.current != null) window.clearTimeout(numericTimerRef.current);
			numericTimerRef.current = null;
			return;
		}
		if (hiddenSinceRef.current != null) {
			const hiddenMs = performance.now() - hiddenSinceRef.current;
			peakAtRef.current = peakAtRef.current.map((at) => (at > 0 ? at + hiddenMs : at));
			hiddenSinceRef.current = null;
		}
		lastFeedAtRef.current = 0;
		kick();
	}), [kick]);

	useEffect(
		() => () => {
			if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
			if (numericTimerRef.current != null) window.clearTimeout(numericTimerRef.current);
			numericTimerRef.current = null;
		},
		[],
	);

	const peakText = peaksRef.current
		.map((peak) => (peak == null ? '—' : formatDb(Math.max(peak, -60))))
		.join(' / ');
	const levelText = levelsDb
		.map((db) => (db == null || !Number.isFinite(db) ? '—' : `${formatDb(Math.max(db, -60))} dB`))
		.join(' / ');
	return (
		<button
			ref={rootRef}
			type="button"
			className={styles.meter}
			aria-label={`${label} メーター ${levelsDb.length > 1 ? 'L/R ' : ''}${levelText} ピーク ${peakText}${clipRef.current.some(Boolean) ? ' クリップ' : ''}（クリックでクリア、Alt+クリックで全クリア）`}
			title={`${label}: ${levelText}（バス計測・近似）クリックでクリア / Alt+クリックで全クリア`}
			onClick={(event) => {
				if (event.altKey) clearAllMeters();
				else clear();
			}}
			data-flx="voice.mixer.strip.meter"
		>
			<span className={styles.clipRow} aria-hidden="true" data-flx="voice.mixer.strip.clip-row">
				{levelsDb.map((_, index) => (
					<span
						key={index}
						ref={(element) => {
							clipLightRefs.current[index] = element;
						}}
						className={clsx(styles.clipLight, clipRef.current[index] && styles.clipLightOn)}
						data-flx="voice.mixer.strip.clip"
					/>
				))}
			</span>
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
							{peakHold !== 'none' && (
								<span
									ref={(element) => {
										peakLineRefs.current[index] = element;
									}}
									className={clsx(
										styles.peakLine,
										peak != null && peak >= 0
											? styles.peakClip
											: peak != null && peak >= -6
												? styles.peakHot
												: styles.peakOk,
									)}
									style={
										peak == null
											? {display: 'none'}
											: {bottom: `${meterPosition(peak) * 100}%`}
									}
									data-flx="voice.mixer.strip.meter-peak"
								/>
							)}
							<span className={styles.meterHotTick} data-flx="voice.mixer.strip.meter-hot-tick" />
							{db == null && <span className={styles.meterNone} data-flx="voice.mixer.strip.meter-none">—</span>}
						</span>
					);
				})}
			</span>
		</button>
	);
}

// ---------------------------------------------------------------------------
// Pan knob (C / L100 / R100, Alt-click reset)
// ---------------------------------------------------------------------------

function PanKnob({
	value,
	label,
	onChange,
	resetValue = 0,
}: {
	value: number;
	label: string;
	onChange: (pan: number) => void;
	/** Alt-click / Home reset: C for mono, L100/R100 per dual knob. */
	resetValue?: number;
}) {
	const knobRef = useRef<HTMLDivElement | null>(null);
	const [panText, setPanText] = useState<string | null>(null);
	const panCancelledRef = useRef(false);
	const dragRef = useRef<{startY: number; startValue: number} | null>(null);
	const dragChange = useDragChange(onChange, value);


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
				title={`${label}: ${formatPan(value)}（Alt+クリックで${formatPan(resetValue)}）`}
				onPointerDown={(event) => {
						if (event.altKey) {
						event.preventDefault();
						dragChange.emitNow(resetValue);
						return;
					}
					event.preventDefault();
					knobRef.current?.setPointerCapture(event.pointerId);
					dragRef.current = {startY: event.clientY, startValue: value};
				}}
				onPointerMove={(event) => {
					const drag = dragRef.current;
					if (drag == null) return;
					const range = 140;
					const nextPan = clamp(Math.round((drag.startValue + (drag.startY - event.clientY) / range) * 100) / 100, -1, 1); dragChange.emit(Math.abs(nextPan) <= 0.02 ? 0 : nextPan);
				}}
				onPointerUp={() => {
					dragRef.current = null;
					dragChange.flush();
				}}
				onPointerCancel={() => {
					dragRef.current = null;
					dragChange.flush();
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
						onChange(resetValue);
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
			{panText != null ? (
				<input ref={focusWithoutScroll} type="text" inputMode="decimal" className={styles.gainReadout} aria-label={`${label} 数値入力（-100〜100、Cで中央）`} value={panText} onChange={(e) => setPanText(e.target.value)} onBlur={() => {if (panCancelledRef.current) {panCancelledRef.current = false; setPanText(null); return;} const t = panText.trim().toLowerCase(); if (t === 'c') onChange(0); else {const v = Number.parseFloat(t.replace(/^[lr]/, '')); if (Number.isFinite(v)) onChange(clamp((t.startsWith('l') ? -Math.abs(v) : t.startsWith('r') ? Math.abs(v) : v) / 100, -1, 1));} setPanText(null);}} onKeyDown={(e) => {if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') {panCancelledRef.current = true; (e.target as HTMLInputElement).blur();}}} data-flx="voice.mixer.strip.pan-input" />
			) : (
				<button type="button" className={styles.panReadout} title="クリックで数値入力" onClick={() => setPanText(String(Math.round(value * 100)))} data-flx="voice.mixer.strip.pan-readout">{formatPan(value)}</button>
			)}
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
	clipApprox,
	onChange,
}: {
	percent: number;
	label: string;
	title: string;
	clipApprox: boolean;
	onChange: (percent: number) => void;
}) {
	const knobRef = useRef<HTMLDivElement | null>(null);
	const [percentText, setPercentText] = useState<string | null>(null);
	const percentCancelledRef = useRef(false);
	const dragRef = useRef<{startY: number; startPercent: number} | null>(null);
	const clamped = clamp(Math.round(percent), 0, INPUT_PREAMP_MAX_PERCENT);
	const dragChange = useDragChange(onChange, clamped);


	// Square-root taper: unity (100%) sits at knob centre even
	// though the linear-percent range now extends to 398% (+12 dB);
	// stored percent values (and therefore gain) are unchanged.
	const angle = -135 + Math.sqrt(clamped / INPUT_PREAMP_MAX_PERCENT) * 270;
	return (
		<div className={styles.preamp} data-flx="voice.mixer.strip.preamp">
			<div className={styles.preampHeader} data-flx="voice.mixer.strip.preamp-header">
				<span className={styles.sectionLabel} data-flx="voice.mixer.strip.preamp-label">
					IN PRE
				</span>
				<span
					className={clsx(styles.preampClip, clipApprox && styles.preampClipOn)}
					title={`${title} クリップ（近似）: ストリップメーター dB + プリアンプ dB が 0 dBFS を超えると点灯。メーターのクリップとは別表示です`}
					data-flx="voice.mixer.strip.preamp-clip"
				>
					<span className={styles.preampClipLight} aria-hidden="true" data-flx="voice.mixer.strip.preamp-clip-light" />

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
					aria-valuemax={INPUT_PREAMP_MAX_PERCENT}
					aria-valuenow={clamped}
					aria-valuetext={`${clamped}% (${formatPreampDb(clamped)})`}
					title={`${label}: ${clamped}% (${formatPreampDb(clamped)}) 内蔵・常設（Alt+クリックで100%）`}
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
						const range = 200;
						const nextPercent = clamp(Math.round(drag.startPercent + ((drag.startY - event.clientY) / range) * INPUT_PREAMP_MAX_PERCENT), 0, INPUT_PREAMP_MAX_PERCENT); dragChange.emit(Math.abs(nextPercent - 100) <= 1 ? 100 : nextPercent);
					}}
					onPointerUp={() => {
						dragRef.current = null;
						dragChange.flush();
					}}
					onPointerCancel={() => {
						dragRef.current = null;
						dragChange.flush();
					}}
					onKeyDown={(event) => {
						const step = event.shiftKey ? 10 : 1;
						if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
							event.preventDefault();
							onChange(clamp(clamped + step, 0, INPUT_PREAMP_MAX_PERCENT));
						} else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
							event.preventDefault();
							onChange(clamp(clamped - step, 0, INPUT_PREAMP_MAX_PERCENT));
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
				{percentText != null ? (
					<input ref={focusWithoutScroll} type="text" inputMode="decimal" className={styles.gainReadout} aria-label={`${label} 数値入力（0〜398%、最大+12.0 dB）`} value={percentText} onChange={(e) => setPercentText(e.target.value)} onBlur={() => {if (percentCancelledRef.current) {percentCancelledRef.current = false; setPercentText(null); return;} const v = Number.parseFloat(percentText); if (Number.isFinite(v)) onChange(clamp(Math.round(v), 0, INPUT_PREAMP_MAX_PERCENT)); setPercentText(null);}} onKeyDown={(e) => {if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') {percentCancelledRef.current = true; (e.target as HTMLInputElement).blur();}}} data-flx="voice.mixer.strip.preamp-input" />
				) : (
				<button type="button" className={styles.preampReadout} title="クリックで数値入力" onClick={() => setPercentText(String(clamped))} data-flx="voice.mixer.strip.preamp-readout">
					<span className={styles.preampPercent} data-flx="voice.mixer.strip.preamp-percent">
						{clamped}%
					</span>
					<span className={styles.preampDb} data-flx="voice.mixer.strip.preamp-db">
						{formatPreampDb(clamped)}
					</span>
				</button>
				)}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// One channel strip
// ---------------------------------------------------------------------------

export type MixerStripKind = 'voice' | 'input' | 'bus' | 'master';

export interface MixerPluginChoice {
	id: string;
	name: string;
	category: string;
	badge?: string;
	disabled?: boolean;
	reason?: string;
	isShellGroup?: boolean;
	groupKey?: string;
	scanError?: string;
	retryScan?: boolean;
}

export interface MixerInsertSlot {
	id?: string;
	builtinKind?: BuiltinInsertKind;
	builtinParams?: Record<string, number | boolean>;
	label: string;
	bypassed?: boolean;
	/** Inactive (unloaded, CPU released); distinct from bypass. */
	inactive?: boolean;
	empty?: boolean;
	title?: string;
	/** Fault reason: slot face shows ! and the track is silent. */
	faultReason?: string;
	/** External VST3 loading/reloading: slot face shows 読込中
	 * (distinct from fault !); the track is silent, not dry. */
	loading?: boolean;
	/** Small badge text, e.g. 内蔵 for built-in inserts. */
	badge?: string;
	gr?: BuiltinLive;
	onToggle?: () => void;
	onToggleActive?: () => void;
}

const BUILTIN_INSERT_NAMES: Record<BuiltinInsertKind, string> = {
	gate: 'iGATE',
	eq: 'iEQ',
	compressor: 'iCOMP',
	gain: 'iLIMIT',
};

export interface MixerSendSlot {
	routeId: string;
	destName: string;
	/** Destination bus/source no longer exists: kept, warned, deletable. */
	destMissing?: boolean;
	gainDb: number;
	/** Feedback loop path (display names) when this send loops back. */
	loopPath?: string;
	/** Gain actually applied (capped on loop routes). */
	effectiveGainDb?: number;
	enabled: boolean;
	muted: boolean;
	followMainPan: boolean;
	pan: number;
}

export interface MixerSendDestination {
	id: string;
	name: string;
	disabled: boolean;
	reason?: string;
	/** Feedback loop path (display names); selectable, warned + capped. */
	loopPath?: string;
}


/** Master-strip top section: latency + aggregated I/O detection,
 * where other strips have their input preamp. The single I/O検出
 * button re-enumerates input devices, output-device loopback and
 * app outputs for every strip selector; per-strip refresh
 * buttons do not exist. */
function MasterLatencyReadout({info, ioDetect}: {info?: MixerLatencyInfo | null; ioDetect?: MixerIoDetectStatus | null}) {
	const lines = masterLatencyLines(info);
	const ioLine = masterIoDetectLine(ioDetect);
	const detecting = ioDetect?.loading === true;
	return (
		<div className={styles.masterLatency} data-flx="voice.mixer.strip.master-latency">
			<div className={styles.masterLatencyHead} role="status" aria-label={`レイテンシ ${lines.detail}`} title={lines.detail} data-flx="voice.mixer.strip.master-latency-head">
				<span className={clsx(styles.sectionLabel, styles.masterLatencyFull)} data-flx="voice.mixer.strip.master-latency-label">LATENCY</span>
				<span className={clsx(styles.sectionLabel, styles.masterLatencyCompact)} aria-hidden="true" data-flx="voice.mixer.strip.master-latency-label-compact">LAT</span>
				<span className={styles.masterLatencyTotal} data-flx="voice.mixer.strip.master-latency-total">{lines.headline}</span>
			</div>
			{/* Detail values live in the empty insert area below
			    (MasterLatencyDetail), not crammed into this top
			    section at unreadable size. */}
			{/* No detection wiring = no row at all (never a permanently
			    disabled button); the bank wires this from its real
			    listShareInputs enumeration. */}
			{ioDetect != null && (
			<div className={styles.masterIoRow} data-flx="voice.mixer.strip.master-io-detect">
				<button
					type="button"
					className={styles.masterIoButton}
					disabled={detecting}
					aria-label="入力デバイス・出力デバイスのループバック・アプリ出力を検出"
					title="I/O検出: 入力デバイス／出力デバイスのループバック／アプリ出力を再列挙し、全ストリップのI/O選択へ反映"
					onClick={() => ioDetect?.onDetect()}
					data-flx="voice.mixer.strip.master-io-detect-button"
				>
					{detecting ? '検出中…' : 'I/O検出 ↻'}
				</button>
				<span
					className={clsx(styles.masterIoStatus, ioLine.isError && styles.masterIoStatusError)}
					role="status"
					aria-label={ioLine.detail}
					title={ioLine.detail}
					data-flx="voice.mixer.strip.master-io-detect-status"
				>
					<span className={styles.masterIoCountsFull} data-flx="voice.mixer.strip.master-io-counts-full">{ioLine.full}</span>
					<span className={styles.masterIoCountsCompact} data-flx="voice.mixer.strip.master-io-counts-compact">{ioLine.compact}</span>
				</span>
			</div>
			)}
		</div>
	);
}

/** Latency detail in the Master strip's empty insert area.
 * Master has no insert chain, so this area is always empty and
 * the rows never compete with plug-in slots. One label/value
 * per row at readable size; full explanation stays in title. */
function MasterLatencyDetail({info}: {info?: MixerLatencyInfo | null}) {
	const lines = masterLatencyLines(info);
	return (
		<div className={styles.masterLatencyDetail} title={lines.detail} data-flx="voice.mixer.strip.master-latency-detail">
			<div className={styles.sectionLabel} data-flx="voice.mixer.strip.master-latency-detail-label">LATENCY内訳</div>
			{lines.rows.map((row) => (
				<div key={row.label} className={styles.masterLatencyRow} data-flx="voice.mixer.strip.master-latency-row">
					<span className={styles.masterLatencyRowLabel}>{row.label}</span>
					<span className={styles.masterLatencyRowValue}>{row.value}</span>
				</div>
			))}
		</div>
	);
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
	/** Master only: latency readout in the preamp section. */
	masterLatency?: MixerLatencyInfo | null;
	/** Master only: aggregated I/O detection button + status. */
	masterIoDetect?: MixerIoDetectStatus | null;
	/** Insert section visibility; rendered for voice (direct input, 16) and master (exactly 5) only. */
	showInserts: boolean;
	showSends: boolean;
	showIo: boolean;
	inserts: Array<MixerInsertSlot>;
	insertNote?: string;
	/** Add a built-in insert (voice/master); omit to hide the picker. */
	onAddBuiltinInsert?: (kind: BuiltinInsertKind) => void;
	pluginChoices?: Array<MixerPluginChoice>;
	pluginCatalogLoading?: boolean;
	pluginCatalogError?: string | null;
	pluginCatalogScanned?: boolean;
	/** explicit=true only for the ↻ / retry click; picker opening is a cache-only catalog read. */
	onScanPlugins?: (explicit?: boolean) => void;
	onInsertPlugin?: (index: number, choiceId: string) => void;
	onReplaceInsert?: (index: number, choiceId: string) => void;
	onRemoveInsert?: (index: number) => void;
	onDuplicateInsert?: (index: number) => void;
	onCopyInsert?: (fromIndex: number, toIndex: number) => void;
	onOpenInsertEditor?: (index: number) => void;
	onCloseInsertEditor?: (index: number) => void;
	/** Built-in parameter edit from the independent editor popup (persisted+undo). */
	onInsertParamChange?: (index: number, key: string, value: number | boolean) => void;
	/** Remembered built-in editor popup positions, same store as VST3 editors. */
	editorPositions?: Record<string, {x: number; y: number}>;
	onEditorPositionChange?: (slotId: string, position: {x: number; y: number}) => void;
	/** Warning texts: shown only inside the ! badge popover. */
	warnings?: Array<string>;
	/** Reorder insert slots (drag / Alt+Arrow); params/state are preserved. */
	onReorderInsert?: (fromIndex: number, toIndex: number) => void;
	insertAddDisabled?: boolean;
	sends: Array<MixerSendSlot>;
	sendSlotCount: number;
	sendDestinations: Array<MixerSendDestination>;
	onAddSend?: (toId: string, scope?: 'all'|'selected') => void;
	onSendChange?: (routeId: string, patch: Partial<MixerRouteLike>) => void;
	onDeleteSend?: (routeId: string) => void;
	onReplaceSend?: (routeId: string, toId: string) => void;
	ioInput: string;
	/** Tooltip for the IN row; defaults to `入力: {ioInput}`. The
	 * Bus strip shows the unified Bus1 name in the row and keeps
	 * the actual senders summary here. */
	ioInputTitle?: string;
	/** Bus strips only: incoming-route candidates for the IN selector. */
	busInputs?: Array<MixerBusInputCandidate>;
	onBusInputToggle?: (fromId: string, checked: boolean) => void;
	/** Input source selector rendered in the I/O IN row (voice/mixer-input strips). */
	ioInputSelector?: ReactNode;
	/** Small note under the IN row (e.g. enumeration error / empty state). */
	ioInputNote?: string;
	ioOutputText?: string;
	ioOutputValue?: string;
	ioOutputOptions?: Array<{value: string; label: string}>;
	onIoOutputChange?: (value: string, scope?: 'all'|'selected') => void;
	stateLines: Array<string>;
	inputEnabled?: boolean;
	inputEnabledLabel?: string;
	onInputEnabledChange?: (enabled: boolean) => void;
	/** Omit on master: master pan was removed entirely. */
	pan?: number;
	onPanChange?: (pan: number) => void;
	/** Stereo dual pan; omit for mono (single knob) and master (none). */
	dualPan?: {left: number; right: number; onChange: (side: 'left' | 'right', pan: number) => void} | null;
	/** levelsDb already post-fader (bus/master node output): no gain re-add. */
	levelsPostFader?: boolean;
	/** Master in the redesign: meter + meter scale only. No
	 * operable fader, gain readout, mute or Solo Safe is
	 * rendered; layout spacers keep strip alignment. */
	meterOnly?: boolean;
	gainDb: number;
	onGainChange: (db: number) => void;
	levelsDb: Array<number | null>;
	/** Live raw-level selector over pushed engine levels; the strip
	 * applies the same post-fader/mute transform as for levelsDb. */
	meterFeed?: (levels: MixerLevels) => Array<number | null>;
	peakHold: '3s' | 'infinite' | 'none';
	muted: boolean;
	onMuteChange: (muted: boolean) => void;
	solo?: boolean;
	onSoloChange?: (solo: boolean) => void;
	soloSafe?: boolean;
	onSoloSafeChange?: (safe: boolean) => void;
	monitor?: boolean;
	onMonitorChange?: (monitor: boolean) => void;
	/** Track operations (Pro Tools style); omit on master (fixed right). */
	trackColor?: string | null;
	onTrackColorChange?: (color: string | null) => void;
	inactive?: boolean;
	onInactiveChange?: (inactive: boolean) => void;
	onRename?: (name: string) => void;
	/** Drag header / Alt+ArrowLeft/Right reorder within strip/bus group. */
	onMoveTrack?: (direction: -1 | 1) => void;
	onDragTrackStart?: () => void;
	onDropTrack?: () => void;
	dropTrackActive?: boolean;
	selected?: boolean;
	frozen?: boolean;
	onSoloGesture?: (scope: 'all' | 'selected', solo: boolean) => void;
	onMuteGesture?: (scope: 'all' | 'selected', muted: boolean) => void;
	onSelectTrack?: (additive: boolean) => void;
	onToggleFreeze?: () => void;
}

const BANK_LETTERS = 'ABCDEFGHIJKLMNOPQRST';
export const TRACK_COLORS = ['#2fbfa5','#4a90d9','#9b6dd6','#d94a7a','#d94a4a','#d97a2b','#d9a441','#7ab648','#4ab6c9','#8a8f98'] as const;



// Compact built-in parameter editor shown in the mixer popover.
// Functional layout reference: EQ III / Dyn III style dynamic graph +
// rotary knobs. All drawing is original; no Avid assets, icons or
// trade dress. DSP parameters, ranges and defaults are unchanged.
// Wheel adjustment and modifier fine-drag stay abolished (user
// decision): knobs turn by plain vertical drag, keyboard, or numeric
// entry; Alt-click / double-click resets to the default.
type ParamKnobProps = {
	label: string;
	value: number;
	min: number;
	max: number;
	step: number;
	unit?: string;
	disabled?: boolean;
	taper?: 'log' | 'log0' | 'fine';
	/** Bottom of travel is -∞ (exact silence): displayed -∞,
	 * numeric entry accepts -∞ / -inf. The stored value is the
	 * -90 dB sentinel shared with the engine/profile model. */
	minIsInf?: boolean;
	defaultValue?: number;
	accent?: string;
	onChange: (v: number) => void;
};
function knobPos(p: ParamKnobProps, v: number): number {
	const c = clamp(v, p.min, p.max);
	if (p.taper === 'log' && p.min > 0) return Math.log(c / p.min) / Math.log(p.max / p.min);
	if (p.taper === 'log0') return Math.log1p(c - p.min) / Math.log1p(p.max - p.min);
	if (p.taper === 'fine') {
		// Asymmetric-safe: 0 sits at centre, both ends reachable.
		return c >= 0 ? 0.5 + 0.5 * Math.sqrt(c / (p.max || 1)) : 0.5 - 0.5 * Math.sqrt(c / (p.min || -1));
	}
	return (c - p.min) / (p.max - p.min);
}
function knobValue(p: ParamKnobProps, pos: number): number {
	const t = clamp(pos, 0, 1);
	let v: number;
	if (p.taper === 'log' && p.min > 0) v = p.min * Math.pow(p.max / p.min, t);
	else if (p.taper === 'log0') v = p.min + Math.expm1(t * Math.log1p(p.max - p.min));
	else if (p.taper === 'fine') {
		const d = (t - 0.5) * 2;
		v = d >= 0 ? d * d * p.max : d * d * p.min;
	} else v = p.min + t * (p.max - p.min);
	// Snap to the parameter step so drags land on musical values.
	const snapped = Math.round(v / p.step) * p.step;
	return clamp(Number(snapped.toFixed(4)), p.min, p.max);
}
function ParamKnob(props: ParamKnobProps) {
	const dragChange = useDragChange(props.onChange, props.value);
	const [infText, setInfText] = useState<string | null>(null);
	const atMinInf = props.minIsInf === true && props.value <= props.min;
	const pos = knobPos(props, props.value);
	const angle = -135 + pos * 270;
	const reset = () => {
		if (props.defaultValue != null && !props.disabled) props.onChange(props.defaultValue);
	};
	const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (props.disabled) return;
		if (e.altKey) {reset(); return;}
		e.preventDefault();
		const el = e.currentTarget;
		el.setPointerCapture(e.pointerId);
		focusWithoutScroll(el);
		const startY = e.clientY;
		const startPos = pos;
		const move = (ev: PointerEvent) => {
			// Plain vertical drag: 160px of travel = full range.
			dragChange.emit(knobValue(props, startPos + (startY - ev.clientY) / 160));
		};
		const up = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			dragChange.flush();
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	};
	const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
		if (props.disabled) return;
		const delta = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 0.01
			: e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -0.01
			: e.key === 'PageUp' ? 0.1 : e.key === 'PageDown' ? -0.1 : null;
		if (delta != null) {e.preventDefault(); e.stopPropagation(); props.onChange(knobValue(props, pos + delta));}
		else if (e.key === 'Home') {e.preventDefault(); e.stopPropagation(); props.onChange(props.min);}
		else if (e.key === 'End') {e.preventDefault(); e.stopPropagation(); props.onChange(props.max);}
	};
	// Arc showing the value sweep (Dyn III style indicator ring).
	const r = 19;
	const arc = (from: number, to: number) => {
		const a0 = ((from - 90) * Math.PI) / 180;
		const a1 = ((to - 90) * Math.PI) / 180;
		return `M${24 + r * Math.cos(a0)},${24 + r * Math.sin(a0)} A${r},${r} 0 ${to - from > 180 ? 1 : 0} 1 ${24 + r * Math.cos(a1)},${24 + r * Math.sin(a1)}`;
	};
	return (
		<div className={clsx(styles.knobCell, props.disabled && styles.knobDisabled)}>
			<div
				className={styles.knob}
				role="slider"
				tabIndex={props.disabled ? -1 : 0}
				aria-label={props.label}
				aria-valuemin={props.min}
				aria-valuemax={props.max}
				aria-valuenow={Number(props.value.toFixed(2))}
				aria-valuetext={`${formatKnobValue(props)}${props.unit ?? ''}`}
				aria-disabled={props.disabled || undefined}
				title={`${props.label}（上下ドラッグ／矢印キー、Altクリックで既定値）`}
				onPointerDown={onPointerDown}
				onKeyDown={onKeyDown}
				onDoubleClick={reset}
				data-flx="voice.mixer.strip.param-knob"
			>
				<svg viewBox="0 0 48 48" className={styles.knobSvg} aria-hidden="true">
					<path d={arc(-135, 135)} className={styles.knobArcTrack} />
					{pos > 0.004 && <path d={arc(-135, angle)} className={styles.knobArc} style={props.accent ? {stroke: props.accent} : undefined} />}
					<circle cx="24" cy="24" r="15" className={styles.knobBody} />
					<line x1="24" y1="24" x2={24 + 11 * Math.sin((angle * Math.PI) / 180)} y2={24 - 11 * Math.cos((angle * Math.PI) / 180)} className={styles.knobPointer} />
				</svg>
			</div>
			<span className={styles.knobLabel}>{props.label}</span>
			<span className={styles.knobValueRow}>
				<input
					className={styles.knobValue}
					aria-label={`${props.label} value`}
					type="text"
					inputMode="decimal"
					value={infText ?? formatKnobValue(props)}
					disabled={props.disabled}
					onFocus={(e) => {
						setInfText(formatKnobValue(props));
						e.currentTarget.select();
					}}
					onBlur={() => setInfText(null)}
					onChange={(e) => {
						const raw = e.target.value;
						setInfText(raw);
						const text = raw.trim().toLowerCase();
						if (props.minIsInf && (text === '-∞' || text === '-inf' || text === '-infinity')) props.onChange(props.min);
						else if (text !== '' && text !== '-' && text !== '+') {
							const v = Number(raw);
							if (Number.isFinite(v)) props.onChange(clamp(v, props.min, props.max));
						}
					}}
				/>
				<span className={styles.knobUnit}>{props.unit ?? ''}</span>
			</span>
		</div>
	);
}
function KnobRow(props: {children: ReactNode}) {
	return <div className={styles.knobRow}>{props.children}</div>;
}

const EQ_SECTION_COLORS = ['#4ab6c9', '#f5c518', '#d94a7a'] as const;

// Dynamic hero display (2026-12-14): curve, operating point and
// meters are drawn at display rate (60 fps on a 60 Hz screen) by
// interpolating between engine reports, which arrive at the
// quality-tier rate (60/30/20/10 fps). All animation state lives
// in refs and writes go straight to the DOM (path d, cx/cy,
// transform scaleX), so the hero never re-renders React per frame
// and the audio path is untouched. The loop stops when the
// popover is hidden, off-screen, or settled with stale input;
// prefers-reduced-motion snaps instead of interpolating.
type BuiltinLive = {
	grDb: number;
	clip: boolean;
	gateOpen?: boolean | null;
	inDb?: number;
	outDb?: number;
};
const HERO_W = 320;
const HERO_H = 132;
function heroDynRange(kind: BuiltinInsertKind): {lo: number; hi: number} {
	return kind === 'gate' ? {lo: -90, hi: 0} : {lo: -60, hi: 6};
}
function heroPoints(kind: BuiltinInsertKind, params: Record<string, number | boolean>): Array<[number, number]> {
	const num = (k: string, f: number) => (typeof params[k] === 'number' ? (params[k] as number) : f);
	const W = HERO_W;
	const H = HERO_H;
	const dyn = heroDynRange(kind);
	const dynX = (db: number) => ((db - dyn.lo) / (dyn.hi - dyn.lo)) * W;
	const dynY = (db: number) => H - ((clamp(db, dyn.lo, dyn.hi) - dyn.lo) / (dyn.hi - dyn.lo)) * H;
	const pts: Array<[number, number]> = [];
	if (kind === 'eq') {
		for (let i = 0; i <= 80; i++) {
			const f = 20 * Math.pow(1000, i / 80);
			let g = num('outputTrimDb', 0);
			for (const sec of [1, 2, 3]) {
				if (params[`section${sec}Enabled`] !== true) continue;
				const type = num(`section${sec}Type`, 1);
				const fc = num(`section${sec}Freq`, 1000);
				const q = num(`section${sec}Q`, 0.707);
				const slope = num(`section${sec}Slope`, 12);
				if (type === 1) g += num(`section${sec}GainDb`, 0) * Math.exp(-Math.pow(Math.log2(f / fc) * Math.sqrt(q), 2));
				else if (type === 0 && f < fc) g -= slope * Math.log2(fc / f);
				else if (type === 2 && f > fc) g -= slope * Math.log2(f / fc);
			}
			pts.push([(i / 80) * W, H / 2 - (clamp(g, -18, 18) / 18) * (H / 2 - 6)]);
		}
	} else if (kind === 'compressor') {
		const thr = num('thresholdDb', -18);
		const ratio = num('ratio', 3);
		const knee = num('kneeDb', 6);
		const mk = num('makeupDb', 0);
		for (let i = 0; i <= 80; i++) {
			const inp = dyn.lo + (i / 80) * (dyn.hi - dyn.lo);
			const out = inp < thr - knee / 2 ? inp
				: inp > thr + knee / 2 ? thr + (inp - thr) / ratio
				: inp - ((1 - 1 / ratio) * Math.pow(inp - (thr - knee / 2), 2)) / (2 * Math.max(knee, 0.1));
			pts.push([dynX(inp), dynY(out + mk)]);
		}
	} else if (kind === 'gain') {
		// Gain shifted by gainDb (-90 = -∞ pins to floor, +48 to
		// top); integrated limiter caps at min(ceiling, threshold)
		// when enabled (attack/release affect timing, not the curve).
		const gainDb = num('gainDb', 0);
		const limiterOn = params.limiterEnabled === true;
		const cap = Math.min(num('limiterCeilingDb', -1), num('limiterThresholdDb', -3));
		for (let i = 0; i <= 80; i++) {
			const inp = dyn.lo + (i / 80) * (dyn.hi - dyn.lo);
			const out = inp + gainDb;
			pts.push([dynX(inp), dynY(limiterOn ? Math.min(out, cap) : out)]);
		}
	} else {
		const thr = num('thresholdDb', -45);
		const range = num('rangeDb', -60);
		for (let i = 0; i <= 80; i++) {
			const inp = dyn.lo + (i / 80) * (dyn.hi - dyn.lo);
			const out = inp >= thr ? inp : Math.max(inp + range, thr + range);
			pts.push([dynX(inp), dynY(out)]);
		}
	}
	return pts;
}
function heroPathD(kind: BuiltinInsertKind, pts: Array<[number, number]>): {curve: string; fill: string} {
	const curve = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
	const fill = kind === 'eq' ? `${curve} L${HERO_W},${HERO_H / 2} L0,${HERO_H / 2} Z` : `${curve} L${HERO_W},${HERO_H} L0,${HERO_H} Z`;
	return {curve, fill};
}
/** Exponential approach with a time constant; frame-rate independent. */
function heroSmooth(shown: number, target: number, dtMs: number, tauMs: number): number {
	if (dtMs <= 0) return shown;
	return shown + (target - shown) * (1 - Math.exp(-dtMs / tauMs));
}

function BuiltinHero(props: {
	kind: BuiltinInsertKind;
	params: Record<string, number | boolean>;
	slotId?: string;
	gr?: BuiltinLive;
	selectedSection?: number;
	onSelectSection?: (section: number) => void;
	onParam: (k: string, v: number | boolean) => void;
}) {
	const W = HERO_W;
	const H = HERO_H;
	const dyn = heroDynRange(props.kind);
	const dynX = (db: number) => ((db - dyn.lo) / (dyn.hi - dyn.lo)) * W;
	const dynY = (db: number) => H - ((clamp(db, dyn.lo, dyn.hi) - dyn.lo) / (dyn.hi - dyn.lo)) * H;
	const num = (k: string, f: number) => (typeof props.params[k] === 'number' ? (props.params[k] as number) : f);
	const grScale = props.kind === 'gate' ? 90 : 24;

	// --- animation state (refs only; no per-frame React render) ---
	const rootRef = useRef<HTMLDivElement | null>(null);
	const curveRef = useRef<SVGPathElement | null>(null);
	const fillRef = useRef<SVGPathElement | null>(null);
	const bandRef = useRef<SVGRectElement | null>(null);
	const ceilingRef = useRef<SVGLineElement | null>(null);
	const dynHandleRef = useRef<SVGCircleElement | null>(null);
	const eqHandleRefs = useRef<Array<SVGCircleElement | null>>([]);
	const eqTextRefs = useRef<Array<SVGTextElement | null>>([]);
	const opPointRef = useRef<SVGCircleElement | null>(null);
	const opTrailRef = useRef<SVGPolylineElement | null>(null);
	const grFillRef = useRef<HTMLSpanElement | null>(null);
	const grTrackRef = useRef<HTMLSpanElement | null>(null);
	const grTextRef = useRef<HTMLSpanElement | null>(null);
	const inFillRef = useRef<HTMLSpanElement | null>(null);
	const inTrackRef = useRef<HTMLSpanElement | null>(null);
	const outTrackRef = useRef<HTMLSpanElement | null>(null);
	const outFillRef = useRef<HTMLSpanElement | null>(null);
	const clipRef = useRef<HTMLSpanElement | null>(null);
	const gateRef = useRef<HTMLSpanElement | null>(null);
	// Displayed (interpolated) parameters vs the true target. Type /
	// slope / enable are structural: they snap, never morph.
	const displayParamsRef = useRef<Record<string, number | boolean>>({...props.params});
	const curveDrawnRef = useRef(false);
	const targetParamsRef = useRef(props.params);
	targetParamsRef.current = props.params;
	const structuralRef = useRef('');
	const structural = [1, 2, 3]
		.map((sec) => `${props.params[`section${sec}Type`]}:${props.params[`section${sec}Slope`]}:${props.params[`section${sec}Enabled`]}`)
		.join('|');
	if (structuralRef.current !== structural) {
		structuralRef.current = structural;
		displayParamsRef.current = {...props.params};
		curveDrawnRef.current = false;
	}
	const targetLiveRef = useRef<BuiltinLive | undefined>(props.gr);
	const shownLiveRef = useRef({gr: 0, inDb: -60, outDb: -60});
	const lastLiveAtRef = useRef(0);
	const trailRef = useRef<Array<[number, number]>>([]);
	const textCacheRef = useRef<Record<string, string>>({});
	const rafRef = useRef<number | null>(null);
	const lastFrameAtRef = useRef(0);
	const lastNumericAtRef = useRef(0);
	const visibleRef = useRef(typeof document === 'undefined' || document.visibilityState !== 'hidden');

	const setText = useCallback((key: string, el: HTMLElement | null, text: string) => {
		if (el != null && textCacheRef.current[key] !== text) {
			textCacheRef.current[key] = text;
			el.textContent = text;
		}
	}, []);

	// Redraw curve / bands / handles from the displayed parameters.
	const drawCurve = useCallback(() => {
		const params = displayParamsRef.current;
		const dnum = (k: string, f: number) => (typeof params[k] === 'number' ? (params[k] as number) : f);
		const {curve, fill} = heroPathD(props.kind, heroPoints(props.kind, params));
		curveRef.current?.setAttribute('d', curve);
		fillRef.current?.setAttribute('d', fill);
		const band = bandRef.current;
		if (band != null) {
			if (props.kind === 'compressor') {
				const x = dynX(dnum('thresholdDb', -18) - dnum('kneeDb', 6) / 2);
				band.setAttribute('x', `${x}`);
				band.setAttribute('width', `${Math.max(0, dynX(dnum('thresholdDb', -18) + dnum('kneeDb', 6) / 2) - x)}`);
			} else if (props.kind === 'gate') {
				const x = dynX(dnum('thresholdDb', -45) - 3);
				band.setAttribute('x', `${x}`);
				band.setAttribute('width', `${Math.max(2, dynX(dnum('thresholdDb', -45)) - x)}`);
			}
		}
		if (ceilingRef.current != null) {
			const y = `${dynY(dnum('limiterCeilingDb', -1))}`;
			ceilingRef.current.setAttribute('y1', y);
			ceilingRef.current.setAttribute('y2', y);
		}
		if (dynHandleRef.current != null) {
			const thr = props.kind === 'gain' ? dnum('limiterCeilingDb', -1) : dnum('thresholdDb', props.kind === 'gate' ? -45 : -18);
			dynHandleRef.current.setAttribute('cx', `${dynX(thr)}`);
			dynHandleRef.current.setAttribute('cy', `${dynY(thr)}`);
		}
		if (props.kind === 'eq') {
			for (const sec of [1, 2, 3]) {
				const f = dnum(`section${sec}Freq`, 1000);
				const type = dnum(`section${sec}Type`, 1);
				const g = type === 1 ? dnum(`section${sec}GainDb`, 0) : 0;
				const x = (Math.log(clamp(f, 20, 20000) / 20) / Math.log(1000)) * W;
				const y = H / 2 - (clamp(g, -18, 18) / 18) * (H / 2 - 6);
				eqHandleRefs.current[sec]?.setAttribute('cx', `${x}`);
				eqHandleRefs.current[sec]?.setAttribute('cy', `${y}`);
				eqTextRefs.current[sec]?.setAttribute('x', `${x}`);
				eqTextRefs.current[sec]?.setAttribute('y', `${y + 3}`);
			}
		}
		// dynX/dynY derive from kind only.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [props.kind]);

	const drawFrame = useCallback((now: number) => {
		rafRef.current = null;
		if (!visibleRef.current) return;
		const dtMs = Math.min(50, Math.max(0, now - lastFrameAtRef.current));
		lastFrameAtRef.current = now;
		const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
		// --- parameters: interpolate the picture toward the truth ---
		let paramsMoving = false;
		let paramsChanged = false;
		const display = displayParamsRef.current;
		for (const [key, target] of Object.entries(targetParamsRef.current)) {
			if (typeof target !== 'number') {
				if (display[key] !== target) paramsChanged = true;
				display[key] = target;
				continue;
			}
			const shown = typeof display[key] === 'number' ? (display[key] as number) : target;
			if (reduced || shown === target) {
				if (display[key] !== target) paramsChanged = true;
				display[key] = target;
				continue;
			}
			// Frequency moves in log space so sweeps feel even.
			const next = key.includes('Freq') && shown > 0 && target > 0
				? Math.exp(heroSmooth(Math.log(shown), Math.log(target), dtMs, 30))
				: heroSmooth(shown, target, dtMs, 30);
			const done = key.includes('Freq') ? Math.abs(next / target - 1) < 0.001 : Math.abs(next - target) < 0.005;
			display[key] = done ? target : next;
			paramsChanged = true;
			if (!done) paramsMoving = true;
		}
		// Curve/bands/handles depend only on parameters: recomputing
		// the 81-point path every live frame is wasted CPU once the
		// parameters settle. Live meters/op-point below stay 60 fps.
		if (paramsChanged || !curveDrawnRef.current) {
			drawCurve();
			curveDrawnRef.current = true;
		}
		// --- live values: fast attack, slower release, stale decay ---
		const stale = lastLiveAtRef.current === 0 || now - lastLiveAtRef.current > 350;
		const live = stale ? undefined : targetLiveRef.current;
		const shown = shownLiveRef.current;
		const targetGr = live ? Math.abs(Math.min(0, live.grDb)) : 0;
		const targetIn = live?.inDb != null && Number.isFinite(live.inDb) ? clamp(live.inDb, dyn.lo, 6) : dyn.lo;
		const targetOut = live?.outDb != null && Number.isFinite(live.outDb) ? clamp(live.outDb, dyn.lo, 6) : dyn.lo;
		if (reduced) {
			shown.gr = targetGr;
			shown.inDb = targetIn;
			shown.outDb = targetOut;
		} else {
			shown.gr = heroSmooth(shown.gr, targetGr, dtMs, targetGr > shown.gr ? 18 : 90);
			shown.inDb = heroSmooth(shown.inDb, targetIn, dtMs, targetIn > shown.inDb ? 18 : 110);
			shown.outDb = heroSmooth(shown.outDb, targetOut, dtMs, targetOut > shown.outDb ? 18 : 110);
		}
		const liveMoving =
			Math.abs(shown.gr - targetGr) > 0.02 ||
			Math.abs(shown.inDb - targetIn) > 0.05 || Math.abs(shown.outDb - targetOut) > 0.05;
		if (!liveMoving) {
			shown.gr = targetGr;
			shown.inDb = targetIn;
			shown.outDb = targetOut;
		}
		if (grFillRef.current != null) {
			grFillRef.current.style.transform = `scaleX(${clamp(shown.gr / grScale, 0, 1)})`;
		}
		const ioScale = (db: number) => clamp((db + 60) / 66, 0, 1);
		if (inFillRef.current != null) inFillRef.current.style.transform = `scaleX(${ioScale(shown.inDb)})`;
		if (outFillRef.current != null) outFillRef.current.style.transform = `scaleX(${ioScale(shown.outDb)})`;
		// Numeric text + aria values at ~10 fps; bars above and the
		// operating point below stay at display rate. The final
		// settled frame always lands so digits never freeze stale.
		if (numericReadoutDue(lastNumericAtRef.current, now) || (!liveMoving && stale)) {
			lastNumericAtRef.current = now;
			// Gate range -inf: GR settles at the -90 sentinel
			// with exact silence; display -∞ not -90.0dB.
			const gateMinusInf = props.kind === 'gate' && num('rangeDb', -60) <= -90 && shown.gr >= 89.95;
			setText('gr', grTextRef.current, stale && shown.gr < 0.05 ? '—' : gateMinusInf ? '-∞' : `-${shown.gr.toFixed(1)}dB`);
			const grAria = `${-Number(shown.gr.toFixed(1))}`;
			if (textCacheRef.current.grAria !== grAria) {textCacheRef.current.grAria = grAria; grTrackRef.current?.setAttribute('aria-valuenow', grAria);}
			const inAria = `${Math.round(shown.inDb)}`;
			if (textCacheRef.current.inAria !== inAria) {textCacheRef.current.inAria = inAria; inTrackRef.current?.setAttribute('aria-valuenow', inAria);}
			const outAria = `${Math.round(shown.outDb)}`;
			if (textCacheRef.current.outAria !== outAria) {textCacheRef.current.outAria = outAria; outTrackRef.current?.setAttribute('aria-valuenow', outAria);}
		}
		// Clip/gate are state indicators, not numerics: immediate,
		// but only touch the DOM when the state actually flips.
		const clipClass = clsx(styles.paramClipText, !stale && live?.clip && styles.paramClip);
		if (clipRef.current != null && textCacheRef.current.clipClass !== clipClass) {
			textCacheRef.current.clipClass = clipClass;
			clipRef.current.className = clipClass;
		}
		if (gateRef.current != null) {
			const open = stale ? null : (live?.gateOpen ?? null);
			setText('gate', gateRef.current, open == null ? '○' : open ? '● OPEN' : '○ CLOSED');
			const gateClass = clsx(styles.paramGateText, open && styles.paramGateOpen);
			if (textCacheRef.current.gateClass !== gateClass) {
				textCacheRef.current.gateClass = gateClass;
				gateRef.current.className = gateClass;
			}
		}
		// Operating point + short trail on the transfer curve.
		if (opPointRef.current != null) {
			const x = dynX(shown.inDb);
			const y = dynY(shown.outDb);
			opPointRef.current.setAttribute('cx', `${x}`);
			opPointRef.current.setAttribute('cy', `${y}`);
			opPointRef.current.setAttribute('opacity', shown.inDb > dyn.lo + 1 ? '1' : '0');
			const trail = trailRef.current;
			if (!stale && shown.inDb > dyn.lo + 1) {
				trail.push([x, y]);
				if (trail.length > 14) trail.shift();
			} else if (trail.length > 0) {
				trail.shift();
			}
			opTrailRef.current?.setAttribute('points', trail.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' '));
		}
		// Keep looping while anything moves or fresh reports may
		// still arrive; a settled, stale hero costs zero.
		if ((paramsMoving || liveMoving || !stale) && typeof requestAnimationFrame === 'function') {
			rafRef.current = requestAnimationFrame(drawFrame);
		}
		// dynX/dynY derive from kind only.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [drawCurve, grScale, props.kind, setText]);

	const kick = useCallback(() => {
		if (!visibleRef.current) return;
		if (rafRef.current == null && typeof requestAnimationFrame === 'function') {
			lastFrameAtRef.current = performance.now();
			rafRef.current = requestAnimationFrame(drawFrame);
		}
	}, [drawFrame]);

	// Parameter edits (knob / handle / numeric) start the picture.
	useEffect(() => {
		kick();
	}, [props.params, kick]);

	// Live push subscription for this slot.
	const slotId = props.slotId;
	useEffect(() => {
		if (slotId == null) return;
		return subscribeMixerLevels((levels) => {
			if (!visibleRef.current) return;
			targetLiveRef.current = levels.builtinGr?.find((entry) => entry.slotId === slotId);
			lastLiveAtRef.current = performance.now();
			kick();
		});
	}, [slotId, kick]);

	// Slow-poll fallback when no push has arrived recently.
	useEffect(() => {
		if (!visibleRef.current) return;
		if (performance.now() - lastLiveAtRef.current < 500) return;
		if (props.gr != null) {
			targetLiveRef.current = props.gr;
			lastLiveAtRef.current = performance.now();
			kick();
		}
	}, [props.gr, kick]);

	// Stop while hidden / stored / off-screen; resume on return.
	// Display only: the DSP node keeps processing while invisible.
	useEffect(() => {
		const stop = observeDynamicDisplay(rootRef.current, (visible) => {
			visibleRef.current = visible;
			if (!visible) {
				lastLiveAtRef.current = 0;
				if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
				rafRef.current = null;
				return;
			}
			kick();
		});
		return () => {
			stop();
			if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		};
	}, [kick]);

	// Initial picture from the displayed parameters (rAF takes over).
	const display = displayParamsRef.current;
	const dnum = (k: string, f: number) => (typeof display[k] === 'number' ? (display[k] as number) : f);
	const {curve: path, fill: fillPath} = heroPathD(props.kind, heroPoints(props.kind, display));
	// Draggable graph markers: dynamics threshold / limiter ceiling.
	const graphDrag = (apply: (db: number) => void) => (e: ReactPointerEvent<SVGCircleElement>) => {
		const el = e.currentTarget;
		el.setPointerCapture(e.pointerId);
		// Rect cached at grab; moves coalesced to one edit per frame
		// (each apply is a whole-profile edit + bank re-render).
		const r = (el.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
		let lastX: number | null = null;
		let raf: number | null = null;
		const applyLast = () => {
			raf = null;
			if (lastX == null) return;
			const px = clamp((lastX - r.left) / r.width, 0, 1);
			lastX = null;
			apply(dyn.lo + px * (dyn.hi - dyn.lo));
		};
		const move = (ev: PointerEvent) => {
			lastX = ev.clientX;
			if (raf == null) raf = requestAnimationFrame(applyLast);
		};
		const up = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			if (raf != null) cancelAnimationFrame(raf);
			applyLast();
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	};
	const thrDb = props.kind === 'gain' ? num('limiterCeilingDb', -1) : num('thresholdDb', props.kind === 'gate' ? -45 : -18);
	const thrShown = props.kind === 'gain' ? dnum('limiterCeilingDb', -1) : dnum('thresholdDb', props.kind === 'gate' ? -45 : -18);
	return (
		<div className={styles.paramHero} ref={rootRef}>
			<svg viewBox={`0 0 ${W} ${H}`} className={styles.paramGraph} role="img" aria-label={`${props.kind} graph`}>
				{props.kind === 'eq' ? (
					<>
						{[50, 100, 200, 500, 1000, 2000, 5000, 10000].map((f) => (
							<line key={f} x1={(Math.log(f / 20) / Math.log(1000)) * W} y1="0" x2={(Math.log(f / 20) / Math.log(1000)) * W} y2={H} className={styles.paramGrid} />
						))}
						{[-12, -6, 6, 12].map((g) => (
							<line key={g} x1="0" y1={H / 2 - (g / 18) * (H / 2 - 6)} x2={W} y2={H / 2 - (g / 18) * (H / 2 - 6)} className={styles.paramGrid} />
						))}
						<line x1="0" y1={H / 2} x2={W} y2={H / 2} className={styles.paramZero} />
					</>
				) : (
					<>
						{[0.25, 0.5, 0.75].map((t) => (
							<line key={t} x1={t * W} y1="0" x2={t * W} y2={H} className={styles.paramGrid} />
						))}
						{[0.25, 0.5, 0.75].map((t) => (
							<line key={t} x1="0" y1={t * H} x2={W} y2={t * H} className={styles.paramGrid} />
						))}
						<line x1={dynX(dyn.lo)} y1={dynY(dyn.lo)} x2={dynX(dyn.hi)} y2={dynY(dyn.hi)} className={styles.paramUnity} />
					</>
				)}
				{props.kind === 'compressor' && num('kneeDb', 6) > 0 && (
					<rect ref={bandRef} x={dynX(dnum('thresholdDb', -18) - dnum('kneeDb', 6) / 2)} y="0" width={Math.max(0, dynX(dnum('thresholdDb', -18) + dnum('kneeDb', 6) / 2) - dynX(dnum('thresholdDb', -18) - dnum('kneeDb', 6) / 2))} height={H} className={styles.paramBand} />
				)}
				{props.kind === 'gate' && (
					<rect ref={bandRef} x={dynX(dnum('thresholdDb', -45) - 3)} y="0" width={Math.max(2, dynX(dnum('thresholdDb', -45)) - dynX(dnum('thresholdDb', -45) - 3))} height={H} className={styles.paramBand} />
				)}
				<path ref={fillRef} d={fillPath} className={styles.paramFill} />
				<path ref={curveRef} d={path} className={styles.paramCurve} />
				{props.kind === 'gain' && props.params.limiterEnabled === true && <line ref={ceilingRef} x1="0" y1={dynY(dnum('limiterCeilingDb', -1))} x2={W} y2={dynY(dnum('limiterCeilingDb', -1))} className={styles.paramCeiling} />}
				{props.kind !== 'eq' && (
					<>
						<polyline ref={opTrailRef} className={styles.paramOpTrail} points="" aria-hidden="true" />
						<circle ref={opPointRef} cx={dynX(dyn.lo)} cy={dynY(dyn.lo)} r="4.5" opacity="0" className={styles.paramOpPoint} aria-hidden="true" />
					</>
				)}
				{props.kind === 'eq' &&
					[1, 2, 3].map((sec) => {
						const f = num(`section${sec}Freq`, 1000);
						const type = num(`section${sec}Type`, 1);
						const enabled = props.params[`section${sec}Enabled`] === true;
						const g = type === 1 ? num(`section${sec}GainDb`, 0) : 0;
						const fShown = dnum(`section${sec}Freq`, 1000);
						const gShown = type === 1 ? dnum(`section${sec}GainDb`, 0) : 0;
						const x = (Math.log(clamp(fShown, 20, 20000) / 20) / Math.log(1000)) * W;
						const y = H / 2 - (clamp(gShown, -18, 18) / 18) * (H / 2 - 6);
						const selected = props.selectedSection === sec;
						return (
							<g key={sec} className={clsx(styles.paramHandleGroup, !enabled && styles.paramHandleOff)}>
								<circle
									ref={(el) => {eqHandleRefs.current[sec] = el;}}
									cx={x}
									cy={y}
									r={selected ? 10 : 8}
									className={styles.paramHandle}
									style={{fill: EQ_SECTION_COLORS[sec - 1]}}
									tabIndex={0}
									role="slider"
									aria-label={`EQ ${sec} handle（左右で周波数、上下でゲイン）`}
									aria-valuetext={`${Math.round(f)}Hz${type === 1 ? ` ${g.toFixed(1)}dB` : ''}`}
									onFocus={() => props.onSelectSection?.(sec)}
									onKeyDown={(e) => {
										const stepF = e.key === 'ArrowRight' ? 1.06 : e.key === 'ArrowLeft' ? 1 / 1.06 : null;
										if (stepF != null) {e.preventDefault(); e.stopPropagation(); props.onParam(`section${sec}Freq`, clamp(f * stepF, 20, 20000));}
										else if (type === 1 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
											e.preventDefault(); e.stopPropagation();
											props.onParam(`section${sec}GainDb`, clamp(g + (e.key === 'ArrowUp' ? 0.5 : -0.5), -15, 15));
										}
									}}
									onPointerDown={(e) => {
										props.onSelectSection?.(sec);
										const el = e.currentTarget;
										el.setPointerCapture(e.pointerId);
										// Rect cached at grab; moves coalesced to one
										// frame (each onParam is a whole-profile edit).
										const r = (el.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
										let last: {x: number; y: number} | null = null;
										let raf: number | null = null;
										const applyLast = () => {
											raf = null;
											if (last == null) return;
											const px = clamp((last.x - r.left) / r.width, 0, 1);
											const py = clamp((last.y - r.top) / r.height, 0, 1);
											last = null;
											props.onParam(`section${sec}Freq`, Math.round(20 * Math.pow(1000, px)));
											if (type === 1) props.onParam(`section${sec}GainDb`, clamp(Number(((0.5 - py) * 36).toFixed(1)), -15, 15));
										};
										const move = (ev: PointerEvent) => {
											last = {x: ev.clientX, y: ev.clientY};
											if (raf == null) raf = requestAnimationFrame(applyLast);
										};
										const up = () => {
											window.removeEventListener('pointermove', move);
											window.removeEventListener('pointerup', up);
											if (raf != null) cancelAnimationFrame(raf);
											applyLast();
										};
										window.addEventListener('pointermove', move);
										window.addEventListener('pointerup', up);
									}}
								/>
								<text ref={(el) => {eqTextRefs.current[sec] = el;}} x={x} y={y + 3} className={styles.paramHandleText}>{sec}</text>
							</g>
						);
					})}
				{props.kind !== 'eq' && (props.kind !== 'gain' || props.params.limiterEnabled === true) && (
					<circle
						ref={dynHandleRef}
						cx={dynX(thrShown)}
						cy={dynY(thrShown)}
						r="8"
						className={styles.paramHandle}
						tabIndex={0}
						role="slider"
						aria-label={props.kind === 'gain' ? 'Ceiling handle（左右でシーリング）' : 'Threshold handle（左右でしきい値）'}
						aria-valuetext={`${thrDb.toFixed(1)}dB`}
						onKeyDown={(e) => {
							if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
							e.preventDefault(); e.stopPropagation();
							const range = builtinParamRange(props.kind, props.kind === 'gain' ? 'limiterCeilingDb' : 'thresholdDb');
							const next = clamp(thrDb + (e.key === 'ArrowRight' ? 0.5 : -0.5), range.min, range.max);
							props.onParam(props.kind === 'gain' ? 'limiterCeilingDb' : 'thresholdDb', Number(next.toFixed(1)));
						}}
						onPointerDown={graphDrag((db) => {
							const key = props.kind === 'gain' ? 'limiterCeilingDb' : 'thresholdDb';
							const range = builtinParamRange(props.kind, key);
							props.onParam(key, clamp(Number(db.toFixed(1)), range.min, range.max));
						})}
					/>
				)}
			</svg>
			<div className={styles.paramAxis} aria-hidden="true">
				{props.kind === 'eq' ? <span>20</span> : <span>{props.kind === 'gate' ? '-∞' : `${dyn.lo}dB`}</span>}
				{props.kind === 'eq' ? <span>100</span> : <span>IN →</span>}
				{props.kind === 'eq' ? <span>1k</span> : <span>{props.kind === 'gate' ? '-45' : '-30'}</span>}
				{props.kind === 'eq' ? <span>10k</span> : <span>OUT ↑</span>}
				{props.kind === 'eq' ? <span>20kHz</span> : <span>0dB</span>}
			</div>
			<div className={styles.paramMeters}>
				<span className={styles.paramGrLabel}>IN</span>
				<span ref={inTrackRef} className={styles.paramIoTrack} role="meter" aria-label="Input level" aria-valuemin={-60} aria-valuemax={6} aria-valuenow={-60}>
					<span ref={inFillRef} className={styles.paramIoFill} style={{transform: 'scaleX(0)'}} />
				</span>
				<span className={styles.paramGrLabel}>OUT</span>
				<span ref={outTrackRef} className={styles.paramIoTrack} role="meter" aria-label="Output level" aria-valuemin={-60} aria-valuemax={6} aria-valuenow={-60}>
					<span ref={outFillRef} className={styles.paramIoFill} style={{transform: 'scaleX(0)'}} />
				</span>
				{props.kind !== 'eq' && (props.kind !== 'gain' || props.params.limiterEnabled === true) && (
					<>
						<span className={styles.paramGrLabel}>GR</span>
						<span ref={grTrackRef} className={styles.paramGrTrack} role="meter" aria-label="Gain reduction" aria-valuemin={-grScale} aria-valuemax={0} aria-valuenow={0}>
							<span ref={grFillRef} className={styles.paramGrFill} style={{transform: 'scaleX(0)'}} />
						</span>
						<span ref={grTextRef} className={styles.paramGrText}>—</span>
					</>
				)}
				{props.kind === 'gain' && <span ref={clipRef} className={styles.paramClipText}>CLIP</span>}
				{props.kind === 'gate' && <span ref={gateRef} className={styles.paramGateText}>○</span>}
			</div>
		</div>
	);
}

function BuiltinParamEditor(props: {
	kind: BuiltinInsertKind;
	params: Record<string, number | boolean>;
	onParam: (key: string, value: number | boolean) => void;
	slotId?: string;
	gr?: BuiltinLive;
}) {
	const params = {...builtinInsertDefaults(props.kind), ...props.params};
	// Legacy microsecond limiter times (pre-Gate 3 profiles that
	// have not round-tripped through main-process migration).
	if (props.kind === 'gain') {
		if (typeof props.params.limiterAttackMs !== 'number' && typeof props.params.limiterAttackUs === 'number') {
			params.limiterAttackMs = Math.max(0.01, props.params.limiterAttackUs / 1000);
		}
		if (typeof props.params.limiterReleaseMs !== 'number' && typeof props.params.limiterReleaseUs === 'number') {
			params.limiterReleaseMs = Math.max(1, props.params.limiterReleaseUs / 1000);
		}
	}
	const num = (key: string, fallback: number) => {
		const v = params[key];
		return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
	};
	const bool = (key: string, fallback: boolean) => (typeof params[key] === 'boolean' ? (params[key] as boolean) : fallback);
	const set = props.onParam;
	const [selectedSection, setSelectedSection] = useState(2);
	if (props.kind === 'eq') {
		const defaults = [{type: 0, enabled: false, freq: 80}, {type: 1, enabled: true, freq: 1000}, {type: 2, enabled: false, freq: 18000}] as const;
		const section = selectedSection;
		const d = defaults[section - 1] as (typeof defaults)[number];
		const type = Math.round(num(`section${section}Type`, d.type));
		const enabled = bool(`section${section}Enabled`, d.enabled);
		const accent = EQ_SECTION_COLORS[section - 1];
		return (
			<div className={styles.paramEditor}>
				<BuiltinHero kind={props.kind} params={params} slotId={props.slotId} gr={props.gr} selectedSection={section} onSelectSection={setSelectedSection} onParam={set} />
				<div className={styles.popoverRow} role="tablist" aria-label="EQ section">
					{[1, 2, 3].map((sec) => (
						<button
							key={sec}
							type="button"
							role="tab"
							aria-selected={section === sec}
							className={clsx(styles.miniToggle, section === sec && styles.miniToggleActive)}
							style={section === sec ? {borderColor: EQ_SECTION_COLORS[sec - 1]} : undefined}
							onClick={() => setSelectedSection(sec)}
						>
							{sec} {['HP', 'Peak', 'LP'][Math.round(num(`section${sec}Type`, defaults[sec - 1]?.type ?? 1))]}{bool(`section${sec}Enabled`, defaults[sec - 1]?.enabled ?? false) ? '' : ' OFF'}
						</button>
					))}
				</div>
				<div className={styles.popoverRow}>
					<label className={styles.popoverCheck}>
						<input type="checkbox" checked={enabled} onChange={(e) => set(`section${section}Enabled`, e.target.checked)} />
						{section} ON
					</label>
					<select className={styles.miniSelect} aria-label={`EQ ${section} type`} value={type} disabled={!enabled} onChange={(e) => set(`section${section}Type`, Number(e.target.value))}>
						<option value={0}>HP</option>
						<option value={1}>Peak</option>
						<option value={2}>LP</option>
					</select>
					{type !== 1 && (
						<select className={styles.miniSelect} aria-label={`EQ ${section} slope`} value={num(`section${section}Slope`, 12) >= 24 ? 24 : 12} disabled={!enabled} onChange={(e) => set(`section${section}Slope`, Number(e.target.value))}>
							<option value={12}>12dB/oct</option>
							<option value={24}>24dB/oct</option>
						</select>
					)}
				</div>
				<KnobRow>
					<ParamKnob {...builtinParamRange(props.kind, `section${section}Freq`)} label="Freq" taper="log" accent={accent} value={num(`section${section}Freq`, d.freq)} step={1} unit="Hz" disabled={!enabled} onChange={(v) => set(`section${section}Freq`, v)} />
					{type === 1 && <ParamKnob {...builtinParamRange(props.kind, `section${section}GainDb`)} label="Gain" taper="fine" accent={accent} value={num(`section${section}GainDb`, 0)} step={0.1} unit="dB" disabled={!enabled} onChange={(v) => set(`section${section}GainDb`, v)} />}
					<ParamKnob {...builtinParamRange(props.kind, `section${section}Q`)} label="Q" taper="log" accent={accent} value={num(`section${section}Q`, 0.707)} step={0.01} disabled={!enabled} onChange={(v) => set(`section${section}Q`, v)} />
					<ParamKnob {...builtinParamRange(props.kind, 'outputTrimDb')} label="Trim" taper="fine" value={num('outputTrimDb', 0)} step={0.1} unit="dB" onChange={(v) => set('outputTrimDb', v)} />
				</KnobRow>
			</div>
		);
	}
	if (props.kind === 'gate') return (
		<div className={styles.paramEditor}>
			<BuiltinHero kind={props.kind} params={params} slotId={props.slotId} gr={props.gr} onParam={set} />
			<KnobRow>
				<ParamKnob {...builtinParamRange(props.kind, 'thresholdDb')} label="Thr" value={num('thresholdDb', -45)} step={0.5} unit="dB" onChange={(v) => set('thresholdDb', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'rangeDb')} label="Range" minIsInf value={num('rangeDb', -60)} step={1} unit="dB" onChange={(v) => set('rangeDb', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'attackMs')} label="Attack" taper="log" value={num('attackMs', 2)} step={0.1} unit="ms" onChange={(v) => set('attackMs', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'holdMs')} label="Hold" taper="log0" value={num('holdMs', 100)} step={1} unit="ms" onChange={(v) => set('holdMs', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'releaseMs')} label="Release" taper="log" value={num('releaseMs', 150)} step={1} unit="ms" onChange={(v) => set('releaseMs', v)} />
			</KnobRow>
		</div>
	);
	if (props.kind === 'compressor') return (
		<div className={styles.paramEditor}>
			<BuiltinHero kind={props.kind} params={params} slotId={props.slotId} gr={props.gr} onParam={set} />
			<div className={styles.popoverRow}>
				<button type="button" className={clsx(styles.miniToggle, !bool('rms', false) && styles.miniToggleActive)} aria-pressed={!bool('rms', false)} onClick={() => set('rms', false)}>Peak</button>
				<button type="button" className={clsx(styles.miniToggle, bool('rms', false) && styles.miniToggleActive)} aria-pressed={bool('rms', false)} onClick={() => set('rms', true)}>RMS</button>
			</div>
			<KnobRow>
				<ParamKnob {...builtinParamRange(props.kind, 'thresholdDb')} label="Thr" value={num('thresholdDb', -18)} step={0.5} unit="dB" onChange={(v) => set('thresholdDb', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'ratio')} label="Ratio" taper="log" value={num('ratio', 3)} step={0.1} unit=":1" onChange={(v) => set('ratio', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'kneeDb')} label="Knee" value={num('kneeDb', 6)} step={0.5} unit="dB" onChange={(v) => set('kneeDb', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'attackMs')} label="Attack" taper="log" value={num('attackMs', 10)} step={0.1} unit="ms" onChange={(v) => set('attackMs', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'releaseMs')} label="Release" taper="log" value={num('releaseMs', 120)} step={1} unit="ms" onChange={(v) => set('releaseMs', v)} />
				<ParamKnob {...builtinParamRange(props.kind, 'makeupDb')} label="Makeup" taper="fine" value={num('makeupDb', 0)} step={0.1} unit="dB" onChange={(v) => set('makeupDb', v)} />
			</KnobRow>
		</div>
	);
	if (props.kind === 'gain') return (
		<div className={styles.paramEditor}>
			<BuiltinHero kind={props.kind} params={params} slotId={props.slotId} gr={props.gr} onParam={set} />
			<div className={styles.popoverRow}>
				<button type="button" className={clsx(styles.miniToggle, bool('limiterEnabled', false) && styles.miniToggleActive)} aria-pressed={bool('limiterEnabled', false)} onClick={() => set('limiterEnabled', !bool('limiterEnabled', false))}>Limiter</button>
			</div>
			<KnobRow>
				<ParamKnob {...builtinParamRange(props.kind, 'gainDb')} label="Gain" taper="fine" minIsInf value={num('gainDb', 0)} step={0.1} unit="dB" onChange={(v) => set('gainDb', v)} />
				{bool('limiterEnabled', false) && (<>
					<ParamKnob {...builtinParamRange(props.kind, 'limiterCeilingDb')} label="Ceiling" value={num('limiterCeilingDb', -1)} step={0.1} unit="dB" onChange={(v) => set('limiterCeilingDb', v)} />
					<ParamKnob {...builtinParamRange(props.kind, 'limiterThresholdDb')} label="Thr" value={num('limiterThresholdDb', -3)} step={0.1} unit="dB" onChange={(v) => set('limiterThresholdDb', v)} />
					<ParamKnob {...builtinParamRange(props.kind, 'limiterAttackMs')} label="Attack" taper="log" value={num('limiterAttackMs', 0.01)} step={0.01} unit="ms" onChange={(v) => set('limiterAttackMs', v)} />
					<ParamKnob {...builtinParamRange(props.kind, 'limiterReleaseMs')} label="Release" taper="log" value={num('limiterReleaseMs', 100)} step={1} unit="ms" onChange={(v) => set('limiterReleaseMs', v)} />
				</>)}
			</KnobRow>
		</div>
	);
	return null;
}

export function ChannelStrip(props: ChannelStripProps) {
	const [openSendId, setOpenSendId] = useState<string | null>(null);
	const [anchor, setAnchor] = useState<{x: number; y: number}>({x: 0, y: 0});
	const [gainText, setGainText] = useState<string | null>(null);
	const gainCancelledRef = useRef(false);
	const [insertPicker, setInsertPicker] = useState<{index: number; mode: 'insert' | 'replace'; x: number; y: number} | null>(null);
	const [insertMenu, setInsertMenu] = useState<{index: number; x: number; y: number} | null>(null);
	const [sendPicker, setSendPicker] = useState<{x: number; y: number; replaceRouteId?: string} | null>(null);
	const [sendMenu, setSendMenu] = useState<{routeId: string; x: number; y: number} | null>(null);
	const [pluginQuery, setPluginQuery] = useState('');
	const [colorOpen, setColorOpen] = useState(false);
	const [renameText, setRenameText] = useState<string | null>(null);
	const renameCancelledRef = useRef(false);
	const [shellFilter, setShellFilter] = useState<string | null>(null);
	const [warningsOpen, setWarningsOpen] = useState(false);
	const [busInputMenu, setBusInputMenu] = useState<{x: number; y: number} | null>(null);
	// Built-in editors are independent floating windows, unified with
	// external VST3 editors: several stay open at once, no backdrop,
	// the mixer stays operable, clicking an open slot raises its
	// window instead of closing it, and the header drags it.
	const [builtinPopups, setBuiltinPopups] = useState<Array<BuiltinEditorPopup>>([]);
	const builtinPopupRefs = useRef(new Map<string, HTMLDivElement>());
	// Window bar is reserved chrome: popovers/menus never invade it.
	const popoverMinTop = () => {
		const raw = getComputedStyle(document.documentElement).getPropertyValue('--window-bar-reserved');
		const reserved = Number.parseFloat(raw);
		return (Number.isFinite(reserved) ? reserved : 0) + 8;
	};
	const anchorFor = (el: HTMLElement, width: number, height: number) => {
		const rect = el.getBoundingClientRect();
		const minTop = popoverMinTop();
		return {x: clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8)), y: clamp(rect.bottom + 4, minTop, Math.max(minTop, window.innerHeight - height - 8))};
	};
	const popupViewport = () => ({width: window.innerWidth, height: window.innerHeight, minTop: popoverMinTop()});
	const openBuiltinEditor = (index: number, el: HTMLElement) => {
		const slot = props.inserts[index];
		if (slot?.id == null || slot.builtinKind == null) return;
		const saved = props.editorPositions?.[slot.id];
		const anchor = saved ?? anchorFor(el, BUILTIN_EDITOR_WIDTH_PX, BUILTIN_EDITOR_HEIGHT_PX);
		setBuiltinPopups((popups) => openBuiltinEditorPopup(popups, slot.id as string, anchor, popupViewport()));
		requestAnimationFrame(() => focusWithoutScroll(builtinPopupRefs.current.get(slot.id as string) ?? null));
	};
	const closeBuiltinEditor = (slotId: string, returnFocus = false) => {
		setBuiltinPopups((popups) => closeBuiltinEditorPopup(popups, slotId));
		if (returnFocus) {
			requestAnimationFrame(() =>
				focusWithoutScroll(document.querySelector<HTMLElement>(`[data-builtin-slot="${CSS.escape(slotId)}"]`)),
			);
		}
	};
	const liveBuiltinSlotIds = props.inserts
		.filter((slot) => slot.id != null && slot.builtinKind != null)
		.map((slot) => slot.id as string)
		.join('\n');
	useEffect(() => {
		setBuiltinPopups((popups) =>
			pruneBuiltinEditorPopups(popups, new Set(liveBuiltinSlotIds === '' ? [] : liveBuiltinSlotIds.split('\n'))),
		);
	}, [liveBuiltinSlotIds]);
	const dragBuiltinPopup = (popup: BuiltinEditorPopup) => (event: ReactPointerEvent<HTMLDivElement>) => {
		if ((event.target as HTMLElement).closest('button, select, input') != null) return;
		event.preventDefault();
		const startX = event.clientX;
		const startY = event.clientY;
		const origin = {x: popup.x, y: popup.y};
		let raf: number | null = null;
		let last = origin;
		const move = (ev: PointerEvent) => {
			last = {x: origin.x + (ev.clientX - startX), y: origin.y + (ev.clientY - startY)};
			if (raf == null) {
				raf = requestAnimationFrame(() => {
					raf = null;
					setBuiltinPopups((popups) => moveBuiltinEditorPopup(popups, popup.slotId, last, popupViewport()));
				});
			}
		};
		const up = () => {
			if (raf != null) cancelAnimationFrame(raf);
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			window.removeEventListener('pointercancel', up);
			setBuiltinPopups((popups) => {
				const next = moveBuiltinEditorPopup(popups, popup.slotId, last, popupViewport());
				const moved = next.find((candidate) => candidate.slotId === popup.slotId);
				if (moved != null) props.onEditorPositionChange?.(popup.slotId, {x: moved.x, y: moved.y});
				return next;
			});
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
		window.addEventListener('pointercancel', up);
	};
	// Keyboard parity for menus/pickers: arrows/Home/End move focus, Esc closes.
	const menuKeyDown = (e: {key: string; currentTarget: HTMLElement; preventDefault: () => void; stopPropagation?: () => void}, close: () => void) => {
		if (e.key === 'Escape') {e.stopPropagation?.(); close(); return;}
		if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
		const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, [tabindex]')).filter((el) => el.offsetParent != null);
		if (items.length === 0) return;
		e.preventDefault();
		const i = items.indexOf(document.activeElement as HTMLElement);
		const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : e.key === 'ArrowDown' ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
		focusWithoutScroll(items[next] ?? null);
	};
	const openInsertPicker = (index: number, mode: 'insert' | 'replace', el: HTMLElement) => {
		setInsertMenu(null); setPluginQuery(''); setShellFilter(null);
		setInsertPicker({index, mode, ...anchorFor(el, 288, 420)});
		if (!props.pluginCatalogScanned && !props.pluginCatalogLoading) props.onScanPlugins?.();
	};
	const [dragInsertIndex, setDragInsertIndex] = useState<number | null>(null);
	const [dropInsertIndex, setDropInsertIndex] = useState<number | null>(null);
	const openSend = props.sends.find((send) => send.routeId === openSendId) ?? null;
	const cycleDestinations = props.sendDestinations.filter((dest) => dest.reason === 'cycle');
	const loopSends = props.sends.filter((send) => send.loopPath != null);
	// Warnings never occupy strip layout: they live behind a ! badge
	// and their text is readable only in the opened popover.
	const stripWarnings: Array<string> = [
		...(props.warnings ?? []),
		...cycleDestinations.map((dest) => `フィードバック循環: ${dest.loopPath ?? dest.name}（割当保持・実効上限 ${FEEDBACK_LOOP_GAIN_CAP_DB}dB）`),
		...(props.sends.some((send) => send.destMissing) ? ['送り先が存在しないセンドがあります（割当保持・無音）'] : []),
		...loopSends.map((send) => `フィードバック循環中: ${send.loopPath}（割当保持・実効上限 ${FEEDBACK_LOOP_GAIN_CAP_DB}dB）`),
	];

	// Popover coordination (MixerPopovers): at most one backdrop
	// popover across the whole mixer. Opening a selector closes the
	// warning detail (and vice versa), in this strip and others, so
	// a warning backdrop can never sit over an open selector and
	// close it seconds later. Pure closes (Esc, backdrop click,
	// selection complete) trigger nothing and keep normal behavior.
	const popoverOwnerId = useId();
	const closeMixerPopovers = useCallback((except: MixerPopoverKind | null) => {
		if (except !== 'warnings') setWarningsOpen(false);
		if (except !== 'insertPicker') setInsertPicker(null);
		if (except !== 'insertMenu') setInsertMenu(null);
		if (except !== 'sendPicker') setSendPicker(null);
		if (except !== 'sendMenu') setSendMenu(null);
		if (except !== 'sendPopover') setOpenSendId(null);
		if (except !== 'busInputMenu') setBusInputMenu(null);
		if (except !== 'colorPalette') setColorOpen(false);
	}, []);
	const announceMixerPopoverOpen = useCallback(
		(kind: MixerPopoverOpenDetail['kind']) => {
			window.dispatchEvent(
				new CustomEvent<MixerPopoverOpenDetail>(MIXER_POPOVER_OPEN_EVENT, {
					detail: {owner: popoverOwnerId, kind},
				}),
			);
		},
		[popoverOwnerId],
	);
	useEffect(() => {
		const onOtherPopoverOpen = (event: Event) => {
			const detail = (event as CustomEvent<MixerPopoverOpenDetail>).detail;
			if (detail != null && detail.owner !== popoverOwnerId) closeMixerPopovers(null);
		};
		window.addEventListener(MIXER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
		return () => window.removeEventListener(MIXER_POPOVER_OPEN_EVENT, onOtherPopoverOpen);
	}, [closeMixerPopovers, popoverOwnerId]);
	const popoverSnapshot: MixerPopoverSnapshot = {
		warnings: warningsOpen,
		insertPicker: insertPicker != null,
		insertMenu: insertMenu != null,
		sendPicker: sendPicker != null,
		sendMenu: sendMenu != null,
		sendPopover: openSendId != null,
		busInputMenu: busInputMenu != null,
		colorPalette: colorOpen,
	};
	const previousPopoverSnapshotRef = useRef<MixerPopoverSnapshot>(CLOSED_MIXER_POPOVERS);
	useEffect(() => {
		const opened = newlyOpenedMixerPopover(previousPopoverSnapshotRef.current, popoverSnapshot);
		previousPopoverSnapshotRef.current = popoverSnapshot;
		if (opened == null) return;
		closeMixerPopovers(opened);
		announceMixerPopoverOpen(opened);
	});
	// Transient warnings (silence detection toggles on a seconds
	// scale) must not leave the detail flagged open: when the list
	// empties, reset closed so a returning warning cannot resurrect
	// the popover and its backdrop over an open selector.
	useEffect(() => {
		if (mixerWarningsShouldReset(warningsOpen, stripWarnings.length)) setWarningsOpen(false);
	}, [warningsOpen, stripWarnings.length]);
	// Native I/O <select> dropdowns have no backdrop state to
	// coordinate; focusing one closes backdrop popovers everywhere
	// so the warning detail cannot interfere while it is open.
	const onNativeSelectFocus = () => {
		closeMixerPopovers(null);
		announceMixerPopoverOpen('nativeSelect');
	};

	// Post-fader metering shows what the output receives (mute cuts it).
	// Per-channel L/R (stereo) or single (mono/voice); null-safe.
	const displayTransform = (raw: Array<number | null>): Array<number | null> =>
		raw.map((db) => {
			if (db == null || !Number.isFinite(db)) return null;
			if (props.levelsPostFader) return db;
			return props.muted ? null : db + props.gainDb;
		});
	const displayedLevels = displayTransform(props.levelsDb);
	const meterFeed =
		props.meterFeed == null
			? undefined
			: (levels: MixerLevels) => displayTransform((props.meterFeed as (l: MixerLevels) => Array<number | null>)(levels));

	const peakLevelDb = Math.max(
		...props.levelsDb.map((db) => (db == null || !Number.isFinite(db) ? Number.NEGATIVE_INFINITY : db)),
	);
	// Engine source levels are measured after centre-monoize +
	// preamp + chain, so clip is the reported peak itself.
	const preampClipApprox = (_percent: number) =>
		Number.isFinite(peakLevelDb) && peakLevelDb > 0;

	const commitGainText = () => {
		if (gainCancelledRef.current) {gainCancelledRef.current = false; setGainText(null); return;}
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
				props.selected && styles.stripSelected,
			)}
			data-kind={props.kind}
			aria-label={`${props.name}（${props.typeLabel}）`}
			data-flx="voice.mixer.strip"
		>
			{props.onTrackColorChange != null ? (
				<button type="button" className={styles.colorBar} style={props.trackColor ? {background: props.trackColor} : undefined} title="トラック色を変更" aria-label={`${props.name} トラック色を変更`} aria-expanded={colorOpen} onClick={() => setColorOpen((v) => !v)} onKeyDown={(e) => {if (e.key === 'Escape') setColorOpen(false);}} data-flx="voice.mixer.strip.color-bar" />
			) : (
				<span className={styles.colorBar} style={props.trackColor ? {background: props.trackColor} : undefined} aria-hidden="true" data-flx="voice.mixer.strip.color-bar" />
			)}
			{colorOpen && props.onTrackColorChange != null && (
				<div className={styles.colorPalette} role="dialog" aria-label="トラック色" data-flx="voice.mixer.strip.color-palette">
					{TRACK_COLORS.map((c) => <button key={c} type="button" className={styles.colorSwatch} style={{background: c}} aria-label={`色 ${c}`} aria-pressed={props.trackColor === c} onClick={() => {props.onTrackColorChange?.(c); setColorOpen(false);}} data-flx="voice.mixer.strip.color-swatch" />)}
					<button type="button" className={styles.miniButton} onClick={() => {props.onTrackColorChange?.(null); setColorOpen(false);}} data-flx="voice.mixer.strip.color-default">既定色</button>
				</div>
			)}
			<div className={styles.typeRow} draggable={props.onMoveTrack != null} title={props.onMoveTrack ? 'ドラッグでトラック並び替え（名前フォーカス時 Alt+左右キーでも可）' : undefined} style={props.dropTrackActive ? {outline: '2px dashed currentColor', outlineOffset: '-2px'} : undefined} onDragStart={(e) => {e.dataTransfer.effectAllowed = 'move'; props.onDragTrackStart?.();}} onDragOver={(e) => {if (props.onDropTrack) {e.preventDefault(); e.dataTransfer.dropEffect = 'move';}}} onDrop={(e) => {e.preventDefault(); props.onDropTrack?.();}} data-flx="voice.mixer.strip.type-row">
				<span className={styles.typeLabel} data-flx="voice.mixer.strip.type-label">
					{props.typeLabel}{props.frozen ? ' FRZ' : props.inactive ? ' OFF' : ''}
				</span>
				<button type="button" className={styles.warningBadge} style={stripWarnings.length === 0 ? {visibility: 'hidden'} : undefined} aria-label={stripWarnings.length > 0 ? `警告 ${stripWarnings.length}件` : undefined} aria-hidden={stripWarnings.length === 0} tabIndex={stripWarnings.length === 0 ? -1 : 0} aria-expanded={warningsOpen} title="警告"
					onClick={(e) => {if (stripWarnings.length === 0) return; setAnchor(anchorFor(e.currentTarget, 256, 240)); setWarningsOpen((v) => !v);}} data-flx="voice.mixer.strip.warning-badge">
					!{stripWarnings.length > 1 ? stripWarnings.length : ''}
				</button>
			</div>

			<div className={clsx((props.dimmed || props.inactive) && styles.dimmed)} data-flx="voice.mixer.strip.sections">
				{props.inputPreamp == null && props.kind === 'master' && props.masterLatency != null && <MasterLatencyReadout info={props.masterLatency} ioDetect={props.masterIoDetect} />}
				{props.inputPreamp == null && props.kind === 'master' && props.masterLatency == null && <div className={styles.preampSpacer} aria-hidden="true" />}
				{props.inputPreamp == null && props.kind !== 'master' && <div className={styles.preampSpacer} aria-hidden="true" />}
				{props.inputPreamp != null && (
					<PreampControl
						percent={props.inputPreamp.percent}
						label={`${props.name} 入力プリアンプ`}
						title="入力プリアンプ"
						clipApprox={preampClipApprox(props.inputPreamp.percent)}
						onChange={props.inputPreamp.onChange}
					/>
				)}
				{props.kind === 'master' && props.masterLatency != null ? (
					<div className={styles.insertSpacer} data-flx="voice.mixer.strip.master-insert-area">
						<MasterLatencyDetail info={props.masterLatency} />
					</div>
				) : (
					!(props.kind !== 'master' && props.showInserts) && <div className={styles.insertSpacer} aria-hidden="true" />
				)}
				{props.kind !== 'master' && props.showInserts && (
					<div className={clsx(styles.section, styles.insertSection)} data-flx="voice.mixer.strip.inserts">
						<div className={styles.insertSlotList} aria-label="インサート A-J（10スロット表示、最大16段、11段目以降は領域内スクロール）" data-flx="voice.mixer.strip.insert-slot-list">
						{props.inserts.map((insert, index) => {
							const letter = BANK_LETTERS[index] ?? String(index + 1);
							if (insert.empty || insert.onToggle == null) {
								return (
									<button
										key={index}
										type="button"
										className={clsx(styles.slot, styles.slotEmpty)}
										style={dropInsertIndex === index && dragInsertIndex != null ? {outline: '2px dashed currentColor', outlineOffset: '-2px'} : undefined}
										title="空きスロット（クリックでプラグイン一覧）"
										aria-haspopup="dialog"
										aria-expanded={insertPicker?.index === index}
										onClick={(event) => openInsertPicker(index, 'insert', event.currentTarget)}
										onContextMenu={(event) => {event.preventDefault(); openInsertPicker(index, 'insert', event.currentTarget);}}
										onDragOver={(event) => {
											if (dragInsertIndex == null || props.onReorderInsert == null) return;
											event.preventDefault();
											event.dataTransfer.dropEffect = event.altKey ? 'copy' : 'move';
											setDropInsertIndex(index);
										}}
										onDragLeave={() => setDropInsertIndex((prev) => (prev === index ? null : prev))}
										onDrop={(event) => {
											event.preventDefault();
											const from = dragInsertIndex;
											setDragInsertIndex(null);
											setDropInsertIndex(null);
											if (from != null) { if (event.altKey && props.onCopyInsert != null) props.onCopyInsert(from, index); else props.onReorderInsert?.(from, index); }
										}}
										data-flx="voice.mixer.strip.insert-empty"
									>
										<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
										<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">—</span><span className={styles.slotAdd} aria-hidden="true">+</span>
									</button>
								);
							}
							return (
								<button
									key={index}
									type="button"
									className={clsx(styles.slot, insert.inactive ? styles.slotInactive : insert.bypassed && styles.slotBypassed)}
									style={{
										...(dragInsertIndex === index ? {opacity: 0.55} : null),
										...(dropInsertIndex === index && dragInsertIndex !== index
											? {outline: '2px dashed currentColor', outlineOffset: '-2px'}
											: null),
									}}
									aria-haspopup="menu"
									aria-expanded={insertMenu?.index === index}
									data-builtin-slot={insert.builtinKind != null ? insert.id : undefined}
									title={insert.title ?? `${insert.label}（Enter/クリック: エディタ、B/Ctrl+クリック: バイパス、I/Ctrl+Alt+クリック: 無効化、Delete: 外す、Alt+↑↓: 並び替え、Alt+ドラッグ: 複製）`}
									draggable={props.onReorderInsert != null}
									onDragStart={(event) => {
										setDragInsertIndex(index);
										event.dataTransfer.effectAllowed = 'copyMove';
										event.dataTransfer.setData('text/plain', insert.label);
									}}
									onDragEnd={() => {
										setDragInsertIndex(null);
										setDropInsertIndex(null);
									}}
									onDragOver={(event) => {
										if (dragInsertIndex == null || props.onReorderInsert == null) return;
										event.preventDefault();
										event.dataTransfer.dropEffect = event.altKey ? 'copy' : 'move';
										setDropInsertIndex(index);
									}}
									onDragLeave={() => setDropInsertIndex((prev) => (prev === index ? null : prev))}
									onDrop={(event) => {
										event.preventDefault();
										const from = dragInsertIndex;
										setDragInsertIndex(null);
										setDropInsertIndex(null);
										if (from != null) { if (event.altKey && props.onCopyInsert != null) props.onCopyInsert(from, index); else props.onReorderInsert?.(from, index); }
									}}
									onKeyDown={(event) => {
										if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
											if (props.onReorderInsert == null) return;
											event.preventDefault();
											props.onReorderInsert(index, index + (event.key === 'ArrowUp' ? -1 : 1));
										} else if (event.key === 'Delete' || event.key === 'Backspace') {
											event.preventDefault(); props.onRemoveInsert?.(index);
										} else if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'b') {
											event.preventDefault(); insert.onToggle?.();
										} else if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'i') {
											event.preventDefault(); insert.onToggleActive?.();
										} else if (event.key === 'Enter') {
											event.preventDefault();
											if (insert.builtinKind != null) openBuiltinEditor(index, event.currentTarget);
											else props.onOpenInsertEditor?.(index);
										}
									}}
									onClick={(event) => {
										setInsertPicker(null);
										if ((event.target as HTMLElement).closest('[data-insert-selector]') != null) {setInsertMenu(insertMenu?.index === index ? null : {index, ...anchorFor(event.currentTarget, 224, 340)}); return;}
										if ((event.ctrlKey || event.metaKey) && event.altKey) {insert.onToggleActive?.(); return;} if (event.ctrlKey || event.metaKey) {insert.onToggle?.(); return;}
										setInsertMenu(null);
										if (insert.builtinKind != null) {openBuiltinEditor(index, event.currentTarget); return;}
										props.onOpenInsertEditor?.(index);
									}}
										onContextMenu={(event) => {event.preventDefault(); setInsertPicker(null); setInsertMenu({index, x: clamp(event.clientX, 8, Math.max(8, window.innerWidth - 232)), y: clamp(event.clientY, popoverMinTop(), Math.max(popoverMinTop(), window.innerHeight - 308))});}}
									data-flx="voice.mixer.strip.insert"
								>
									<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
									<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">{insert.label}</span>
									{insert.faultReason != null && (
										<span className={styles.warningBadge} role="img" aria-label={`故障: ${insert.faultReason}`} title={insert.faultReason} data-flx="voice.mixer.strip.slot-fault">!</span>
									)}
									{insert.loading === true && insert.faultReason == null && (
										<span className={styles.slotState} role="status" aria-label="プラグイン読込中（このトラックは無音）" title="プラグイン読込中（このトラックは無音）" data-flx="voice.mixer.strip.slot-loading">読込中…</span>
									)}
									{insert.badge != null && (
										<span className={styles.slotState} data-flx="voice.mixer.strip.slot-badge">{insert.badge}</span>
									)}
									{insert.inactive ? (
										<span className={styles.slotState} data-flx="voice.mixer.strip.slot-state">OFF</span>
									) : insert.bypassed && (
										<span className={styles.slotState} data-flx="voice.mixer.strip.slot-state">BYP</span>
									)}
									<span data-insert-selector="" className={styles.slotState} title="セレクタ（No Insert／置き換え／バイパス／無効化）" data-flx="voice.mixer.strip.insert-selector">▾</span>
								</button>
							);
						})}
					</div>
					</div>
				)}

				{!props.showSends && <div className={styles.sendSpacer} aria-hidden="true" />}
				{props.showSends ? (
					<div className={clsx(styles.section, styles.sendSection)} data-flx="voice.mixer.strip.sends">
						{Array.from({length: props.sendSlotCount}, (_, index) => {
							const letter = BANK_LETTERS[index] ?? String(index + 1);
							const send = props.sends[index];
							if (send == null) {
								return (
									<button key={index} type="button" className={clsx(styles.slot, styles.slotEmpty)} title="空きスロット（クリックで送り先一覧、新規センドは -∞ から）" aria-haspopup="dialog" aria-expanded={sendPicker != null} onClick={(event) => setSendPicker(sendPicker != null ? null : anchorFor(event.currentTarget, 256, 360))} onContextMenu={(event) => {event.preventDefault(); setSendPicker(anchorFor(event.currentTarget, 256, 360));}} data-flx="voice.mixer.strip.send-empty">
										<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
										<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">—</span><span className={styles.slotAdd} aria-hidden="true">+</span>
									</button>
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
									title={`${send.destName} へ ${formatDb(send.gainDb)} dB${send.followMainPan ? ' / パン追従' : ''}${send.muted ? ' / ミュート' : ''}${!send.enabled ? ' / 無効' : ''}（クリックで調整）`}
									onContextMenu={(event) => {event.preventDefault(); setSendMenu({routeId: send.routeId, x: clamp(event.clientX, 8, Math.max(8, window.innerWidth - 232)), y: clamp(event.clientY, popoverMinTop(), Math.max(popoverMinTop(), window.innerHeight - 260))});}}
									onClick={(event) => {
										if (event.ctrlKey || event.metaKey) {props.onSendChange?.(send.routeId, {muted: !send.muted}); return;}
										const rect = event.currentTarget.getBoundingClientRect();
										setAnchor({
											x: clamp(rect.left, 8, Math.max(8, window.innerWidth - 216)),
											y: clamp(rect.bottom + 4, popoverMinTop(), Math.max(popoverMinTop(), window.innerHeight - 340)),
										});
										setOpenSendId(openSendId === send.routeId ? null : send.routeId);
									}}
									data-flx="voice.mixer.strip.send"
								>
									<span className={styles.slotLetter} data-flx="voice.mixer.strip.slot-letter">{letter}</span>
									<span className={styles.slotName} data-flx="voice.mixer.strip.slot-name">{send.destName}</span>
									<span className={styles.slotState} data-flx="voice.mixer.strip.slot-state">
										{send.followMainPan ? 'FMP' : ''}
									</span>
								</button>
							);
						})}
					</div>
				) : null}

				{!props.showIo && <div className={styles.ioSpacer} aria-hidden="true" />}
				{props.showIo && (
					<div className={clsx(styles.section, styles.ioSection)} data-flx="voice.mixer.strip.io">
						{props.kind === 'master' ? (
							// Master IN is fixed to MasterIN and hidden;
							// keep the row height so strips stay aligned.
							<div className={styles.ioRow} aria-hidden="true" data-flx="voice.mixer.strip.io-input-hidden" />
						) : (
							<div className={styles.ioRow} title={props.ioInputTitle ?? `入力: ${props.ioInput}`} onFocusCapture={onNativeSelectFocus} data-flx="voice.mixer.strip.io-input">
								<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">IN</span>
								{props.busInputs != null ? (
									<button
										type="button"
										className={styles.ioInputButton}
										aria-haspopup="dialog"
										aria-expanded={busInputMenu != null}
										aria-label={`${props.name} バス入力を変更（現在: ${props.ioInput}）`}
										title="バス入力: 送り元を選択（複数可、変更は即時反映）"
										onClick={(event) => setBusInputMenu(busInputMenu != null ? null : anchorFor(event.currentTarget, 224, 360))}
										data-flx="voice.mixer.strip.bus-input-select"
									>
										<span className={styles.ioInputButtonText}>{props.ioInput}</span>
										<span aria-hidden="true">▾</span>
									</button>
								) : (props.ioInputSelector ?? (
									<span className={styles.ioName} data-flx="voice.mixer.strip.io-name">{props.ioInput}</span>
								))}
							</div>
						)}
						<div className={styles.ioRow} data-flx="voice.mixer.strip.io-output">
							<span className={styles.ioTag} data-flx="voice.mixer.strip.io-tag">OUT</span>
							{props.ioOutputOptions != null && props.onIoOutputChange != null ? (
								<select
									className={styles.miniSelect}
									aria-label={`${props.name} 送り先`}
									value={props.ioOutputValue}
									onFocus={onNativeSelectFocus}
									onChange={(event) => props.onIoOutputChange?.(event.target.value, (event.nativeEvent as MouseEvent).altKey ? ((event.nativeEvent as MouseEvent).shiftKey ? 'selected' : 'all') : undefined)}
									data-flx="voice.mixer.strip.io-output-select"
								>
									{props.ioOutputOptions.map((option) => (
										<option key={option.value} value={option.value} data-flx="voice.mixer.strip.io-output-option">
											{option.label}
										</option>
									))}
								</select>
							) : (
								<span className={styles.ioName} title={props.kind === 'master' ? 'Master OUT: Fluxerボイスチャンネル（マイクテスト返しも同信号）' : props.ioOutputText} data-flx="voice.mixer.strip.io-name">
									{props.ioOutputText ?? '—'}
								</span>
							)}
						</div>
					</div>
				)}


				{props.kind === 'master' && <div className={styles.panSpacer} aria-hidden="true" />}
				{props.kind !== 'master' && props.dualPan != null && (
					<div className={styles.dualPan} data-flx="voice.mixer.strip.dual-pan">
						<PanKnob value={props.dualPan.left} resetValue={-1} label={`${props.name} Lパン`} onChange={(pan) => props.dualPan?.onChange('left', pan)} />
						<PanKnob value={props.dualPan.right} resetValue={1} label={`${props.name} Rパン`} onChange={(pan) => props.dualPan?.onChange('right', pan)} />
					</div>
				)}
				{props.kind !== 'master' && props.dualPan == null && props.onPanChange != null && <PanKnob value={props.pan ?? 0} label={`${props.name} パン`} onChange={props.onPanChange} />}

				<div className={styles.faderUnit} data-flx="voice.mixer.strip.fader-unit">
					{props.meterOnly ? (
						<div className={styles.faderTrack} aria-hidden="true" data-flx="voice.mixer.strip.fader-spacer" />
					) : (
						<VerticalFader valueDb={props.gainDb} label={`${props.name} フェーダー`} onChange={props.onGainChange} />
					)}
					{props.meterOnly ? (
						<div className={styles.scale} aria-hidden="true" data-flx="voice.mixer.strip.fader-scale-spacer" />
					) : (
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
					)}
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
						feed={meterFeed}
						peakHold={props.peakHold}
						label={props.name}
					/>
				</div>

				{props.meterOnly ? (
					<div className={styles.readoutRow} aria-hidden="true" data-flx="voice.mixer.strip.readout-spacer" />
				) : (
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
							if (event.key === 'Escape') {gainCancelledRef.current = true; (event.target as HTMLInputElement).blur();}
						}}
						data-flx="voice.mixer.strip.gain-readout"
					/>
					<span className={styles.unit} data-flx="voice.mixer.strip.unit">dB</span>
				</div>
				)}
			</div>

			{props.meterOnly ? (
				<div className={styles.buttonRow} aria-hidden="true" data-flx="voice.mixer.strip.buttons-spacer" />
			) : (
			<div className={styles.buttonRow} data-flx="voice.mixer.strip.buttons">
				{props.onInactiveChange != null && (
					<button type="button" className={clsx(styles.stateButton, props.inactive && styles.offActive)} aria-pressed={props.inactive === true} aria-label={`${props.name} トラックオフ`} title="トラックオフ（無効化）: 音声停止・キャプチャ/処理解放、設定保持。ミュートとは別" onClick={() => props.onInactiveChange?.(props.inactive !== true)} data-flx="voice.mixer.strip.track-off">OFF</button>
				)}
				{(props.onSoloChange != null || props.onSoloSafeChange != null) && (
					<button
						type="button"
						className={clsx(styles.stateButton, styles.soloButton, props.solo && styles.soloActive, props.soloSafe && styles.safeActive)}
						aria-pressed={props.onSoloChange != null ? props.solo === true : props.soloSafe === true}
						aria-label={props.onSoloChange != null ? `${props.name} ソロ` : `${props.name} Solo Safe`}
						title={props.onSoloChange != null ? (props.onSoloSafeChange != null || props.onSoloGesture != null ? 'ソロ（Ctrl+クリック: Solo Safe、Alt+クリック: 表示中全トラック、Alt+Shift+クリック: 選択中の表示トラック。非表示の保存トラックは対象外）' : 'ソロ') : 'Solo Safe'}
						onClick={(e) => {if (props.onSoloChange == null) props.onSoloSafeChange?.(props.soloSafe !== true); else if ((e.ctrlKey || e.metaKey) && props.onSoloSafeChange) props.onSoloSafeChange(props.soloSafe !== true); else if (e.altKey && props.onSoloGesture) props.onSoloGesture(e.shiftKey ? 'selected' : 'all', props.solo !== true); else props.onSoloChange?.(props.solo !== true);}}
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
					title={props.onMuteGesture != null ? 'ミュート（Alt+クリック: 表示中全トラック、Alt+Shift+クリック: 選択中の表示トラック。非表示の保存トラックは対象外）' : 'ミュート'}
					onClick={(e) => {if (e.altKey && props.onMuteGesture) props.onMuteGesture(e.shiftKey ? 'selected' : 'all', !props.muted); else props.onMuteChange(!props.muted);}}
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
						title="モニター: Master OUTを選択出力デバイスで聞く（いずれかのトラックのIがONで再生。トラック単体の音ではない）"
						onClick={() => props.onMonitorChange?.(props.monitor !== true)}
						data-flx="voice.mixer.strip.monitor"
					>
						I
					</button>
				)}
			</div>
			)}

			{renameText != null ? (
				<input ref={focusWithoutScroll} className={styles.renameInput} aria-label="トラック名" value={renameText} onChange={(e) => setRenameText(e.target.value)} onBlur={() => {const n = renameText.trim(); if (n && !renameCancelledRef.current) props.onRename?.(n); renameCancelledRef.current = false; setRenameText(null);}} onKeyDown={(e) => {if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') {renameCancelledRef.current = true; (e.target as HTMLInputElement).blur();}}} data-flx="voice.mixer.strip.rename" />
			) : (
				props.onRename == null && props.onMoveTrack == null ? (
					<span className={styles.trackName} style={props.trackColor ? {background: props.trackColor} : undefined} title={props.name} data-flx="voice.mixer.strip.track-name">
						{props.name}
					</span>
				) : (
					<button type="button" className={styles.trackName} style={props.trackColor ? {background: props.trackColor} : undefined} title={`${props.name}${props.onRename ? '（ダブルクリック/F2で改名）' : ''}${props.onMoveTrack ? ' Alt+左右で並び替え' : ''}`} onClick={(e) => props.onSelectTrack?.(e.shiftKey)} onContextMenu={(e) => {if (props.onToggleFreeze) {e.preventDefault(); props.onToggleFreeze();}}} onDoubleClick={() => {if (props.onRename) setRenameText(props.name);}} onKeyDown={(e) => {if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {e.preventDefault(); props.onMoveTrack?.(e.key === 'ArrowLeft' ? -1 : 1);} if (e.key === 'F2' && props.onRename) setRenameText(props.name);}} data-flx="voice.mixer.strip.track-name">
						{props.name}
					</button>
				)
			)}


			{createPortal(
				<>
			{busInputMenu != null && props.busInputs != null && (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="バス入力一覧を閉じる" onClick={() => setBusInputMenu(null)} data-flx="voice.mixer.strip.bus-input-backdrop" />
					<div className={styles.slotMenu} role="dialog" aria-label={`${props.name} バス入力`} style={{left: busInputMenu.x, top: busInputMenu.y}} onKeyDown={(e) => menuKeyDown(e, () => setBusInputMenu(null))} data-flx="voice.mixer.strip.bus-input-menu">
						<div className={styles.popoverTitle}>{props.name} IN</div>
						{props.busInputs.map((candidate) => (
							<label
								key={candidate.id}
								className={styles.busInputItem}
								title={candidate.loopPath != null ? `フィードバック循環: ${candidate.loopPath}（割当保持・実効ゲイン上限${FEEDBACK_LOOP_GAIN_CAP_DB}dB）` : candidate.name}
								data-flx="voice.mixer.strip.bus-input-item"
							>
								<input
									type="checkbox"
									checked={candidate.checked}
									aria-label={`${candidate.name} を ${props.name} へ入力`}
									onChange={(event) => props.onBusInputToggle?.(candidate.id, event.target.checked)}
									data-flx="voice.mixer.strip.bus-input-checkbox"
								/>
								<span className={styles.slotName}>{candidate.name}</span>
								{candidate.mainOutput === true && <span className={styles.slotState}>OUT</span>}
								{candidate.loopPath != null && <span className={styles.slotState} aria-label="フィードバック循環">!</span>}
							</label>
						))}
					</div>
				</>
			)}
			{insertPicker != null && (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="プラグイン一覧を閉じる" onClick={() => setInsertPicker(null)} data-flx="voice.mixer.strip.insert-picker-backdrop" />
					<div className={styles.pluginPicker} role="dialog" aria-label={`インサート ${BANK_LETTERS[insertPicker.index] ?? ''} プラグイン一覧`} style={{left: insertPicker.x, top: insertPicker.y}} onKeyDown={(e) => menuKeyDown(e, () => setInsertPicker(null))} data-flx="voice.mixer.strip.insert-picker">
						{insertPicker.mode === 'replace' && <button type="button" className={clsx(styles.menuItem, styles.menuItemDanger)} onClick={() => {props.onRemoveInsert?.(insertPicker.index); setInsertPicker(null);}} data-flx="voice.mixer.strip.no-insert">No Insert</button>}
						{shellFilter != null && <button type="button" className={styles.menuItem} onClick={() => setShellFilter(null)} data-flx="voice.mixer.strip.shell-back">←</button>}
						<input ref={focusWithoutScroll} type="search" className={styles.pluginSearch} placeholder="プラグインを検索…" aria-label="プラグインを検索" value={pluginQuery} onChange={(e) => setPluginQuery(e.target.value)} data-flx="voice.mixer.strip.insert-picker-search" />
						<div className={styles.pluginList} role="listbox" aria-label="プラグイン">
							{(() => {
								const q = pluginQuery.trim().toLowerCase();
								const choices = (props.pluginChoices ?? []).filter((c) => (shellFilter == null || (c.groupKey === shellFilter && !c.isShellGroup)) && (q === '' || `${c.name} ${c.category} ${c.badge ?? ''} ${c.reason ?? ''} ${c.scanError ?? ''}`.toLowerCase().includes(q)));
								if (choices.length === 0) return <p className={styles.stateLine}>{props.pluginCatalogLoading ? '…' : '—'}</p>;
								let lastCategory = '';
								return choices.map((choice) => {
									const header = choice.category !== lastCategory ? choice.category : null;
									lastCategory = choice.category;
									return (
										<div key={choice.id}>
											{header != null && <div className={styles.pluginCategory}>{header}</div>}
											<button type="button" role="option" aria-selected="false" className={styles.pluginItem} disabled={choice.disabled} title={choice.reason ?? choice.name} onClick={() => {
												if (choice.isShellGroup) {setShellFilter(choice.groupKey ?? null); setPluginQuery(''); return;} else if (choice.retryScan) {props.onScanPlugins?.(true); return;} else if (insertPicker.mode === 'replace') props.onReplaceInsert?.(insertPicker.index, choice.id);
												else props.onInsertPlugin?.(insertPicker.index, choice.id);
												setInsertPicker(null);
											}} data-flx="voice.mixer.strip.insert-picker-item">
												<span className={styles.slotName}>{choice.name}</span>
												{choice.badge != null && <span className={styles.slotState}>{choice.badge}</span>}
											</button>
											{choice.scanError != null && <p className={styles.stateLine} role="alert">{choice.scanError}（クリックで再スキャン）</p>}
										</div>
									);
								});
							})()}
						</div>
						{props.pluginCatalogError != null && <p className={styles.cycleWarning} role="alert">{props.pluginCatalogError}</p>}
						<div className={styles.popoverRow}>
							<button type="button" className={styles.miniButton} disabled={props.pluginCatalogLoading} onClick={() => props.onScanPlugins?.(true)}>{props.pluginCatalogLoading ? '…' : '↻'}</button>
							<button type="button" className={styles.miniButton} onClick={() => setInsertPicker(null)}>閉じる</button>
						</div>
					</div>
				</>
			)}
			{insertMenu != null && props.inserts[insertMenu.index] != null && !props.inserts[insertMenu.index]?.empty && (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="インサートメニューを閉じる" onClick={() => setInsertMenu(null)} data-flx="voice.mixer.strip.insert-menu-backdrop" />
					<div className={styles.slotMenu} role="menu" aria-label={`${props.inserts[insertMenu.index]?.label} メニュー`} style={{left: insertMenu.x, top: insertMenu.y}} onKeyDown={(e) => menuKeyDown(e, () => setInsertMenu(null))} data-flx="voice.mixer.strip.insert-menu">
						<button type="button" role="menuitem" className={clsx(styles.menuItem, styles.menuItemDanger)} ref={focusWithoutScroll} onClick={() => {props.onRemoveInsert?.(insertMenu.index); setInsertMenu(null);}}>No Insert</button>
						{props.inserts[insertMenu.index]?.inactive && <div className={styles.stateLine}>OFF</div>}
						<button type="button" role="menuitem" className={styles.menuItem} onClick={(e) => {const idx = insertMenu.index; setInsertMenu(null); if (props.inserts[idx]?.builtinKind != null) openBuiltinEditor(idx, e.currentTarget); else props.onOpenInsertEditor?.(idx);}}>エディタ</button>
						<button type="button" role="menuitem" className={styles.menuItem} onClick={() => {const idx = insertMenu.index; const slot = props.inserts[idx]; if (slot?.builtinKind != null && slot.id != null) closeBuiltinEditor(slot.id); else props.onCloseInsertEditor?.(idx); setInsertMenu(null);}}>ポップアップを閉じる</button>
						<button type="button" role="menuitem" className={styles.menuItem} onClick={() => {props.inserts[insertMenu.index]?.onToggle?.(); setInsertMenu(null);}}>{props.inserts[insertMenu.index]?.bypassed ? 'バイパス解除' : 'バイパス'}</button>
						<button type="button" role="menuitem" className={styles.menuItem} onClick={() => {props.inserts[insertMenu.index]?.onToggleActive?.(); setInsertMenu(null);}}>{props.inserts[insertMenu.index]?.inactive ? 'Active' : 'Inactive'}</button>
						<button type="button" role="menuitem" className={styles.menuItem} onClick={(e) => openInsertPicker(insertMenu.index, 'replace', e.currentTarget)}>Replace</button>
						<button type="button" role="menuitem" className={styles.menuItem} disabled={props.insertAddDisabled} title={props.insertAddDisabled ? '最大16段までです' : undefined} onClick={() => {props.onDuplicateInsert?.(insertMenu.index); setInsertMenu(null);}}>複製</button>
						<button type="button" role="menuitem" className={styles.menuItem} disabled={insertMenu.index <= 0} onClick={() => {props.onReorderInsert?.(insertMenu.index, insertMenu.index - 1); setInsertMenu(null);}}>Move ↑</button>
						<button type="button" role="menuitem" className={styles.menuItem} disabled={props.inserts[insertMenu.index + 1] == null} onClick={() => {props.onReorderInsert?.(insertMenu.index, insertMenu.index + 1); setInsertMenu(null);}}>Move ↓</button>
					</div>
				</>
			)}
			{warningsOpen && stripWarnings.length > 0 && (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="警告を閉じる" onClick={() => setWarningsOpen(false)} />
					<div className={styles.slotMenu} role="alertdialog" aria-label="警告" style={{left: anchor.x, top: anchor.y, width: '16rem'}} onKeyDown={(e) => menuKeyDown(e, () => setWarningsOpen(false))} data-flx="voice.mixer.strip.warnings">
						{stripWarnings.map((warning, i) => <p key={i} className={styles.cycleWarning} role="alert">{warning}</p>)}
					</div>
				</>
			)}
			{builtinPopups.map((popup) => {
				const index = props.inserts.findIndex((slot) => slot.id === popup.slotId && slot.builtinKind != null);
				const slot = props.inserts[index];
				if (index < 0 || slot?.builtinKind == null) return null;
				return (
					<div
						key={popup.slotId}
						ref={(el) => {
							if (el != null) builtinPopupRefs.current.set(popup.slotId, el);
							else builtinPopupRefs.current.delete(popup.slotId);
						}}
						tabIndex={-1}
						className={clsx(styles.pluginPicker, styles.paramPopover, styles.builtinEditorPopup)}
						role="dialog"
						aria-label={`${props.name} ${BANK_LETTERS[index] ?? ''} ${slot.label} エディタ`}
						style={{left: popup.x, top: popup.y, zIndex: 15050 + popup.z}}
						onPointerDown={() => setBuiltinPopups((popups) => raiseBuiltinEditorPopup(popups, popup.slotId))}
						onKeyDown={(e) => {
							if (e.key === 'Escape') {e.stopPropagation(); closeBuiltinEditor(popup.slotId, true);}
						}}
						data-flx="voice.mixer.strip.builtin-editor"
					>
						<div
							className={clsx(styles.popoverRow, styles.builtinEditorHeader)}
							onPointerDown={dragBuiltinPopup(popup)}
							data-flx="voice.mixer.strip.builtin-editor-header"
						>
							<span className={styles.popoverTitle} title={props.name}>{props.name} · {BANK_LETTERS[index]} {slot.label}</span>
							<select className={styles.miniSelect} aria-label="インサート位置" value={index}
								onChange={(e) => {
									const nextIndex = Number(e.target.value);
									const nextSlot = props.inserts[nextIndex];
									if (nextSlot?.id == null) return;
									closeBuiltinEditor(popup.slotId);
									setBuiltinPopups((popups) => openBuiltinEditorPopup(popups, nextSlot.id as string, {x: popup.x, y: popup.y}, popupViewport()));
								}}>
								{props.inserts.map((candidate, i) => candidate.builtinKind != null ? (
									<option key={i} value={i}>{BANK_LETTERS[i]} {candidate.label}</option>
								) : null)}
							</select>
							<button type="button" className={styles.miniButton} title="置き換え" aria-label="置き換え" onClick={(e) => openInsertPicker(index, 'replace', e.currentTarget)}>▾</button>
							<button type="button" className={styles.miniButton} title="閉じる" aria-label={`${slot.label} エディタを閉じる`} onClick={() => closeBuiltinEditor(popup.slotId, true)}>×</button>
						</div>
						<BuiltinParamEditor kind={slot.builtinKind} params={slot.builtinParams ?? {}}
							slotId={slot.id} gr={slot.gr} onParam={(key, value) => props.onInsertParamChange?.(index, key, value)} />
						<div className={styles.popoverRow}>
							<button type="button" className={styles.miniButton} aria-pressed={slot.bypassed === true} title="Bypass" onClick={() => slot.onToggle?.()}>BYP</button>
							<button type="button" className={styles.miniButton} aria-pressed={slot.inactive === true} onClick={() => slot.onToggleActive?.()}>OFF</button>
							<button type="button" className={styles.miniButton} aria-pressed={popup.compareSnapshot != null} title="Compare（開いた時点と現在をA/B切替）" onClick={() => {
								const current = {...(slot.builtinParams ?? {})};
								if (popup.compareSnapshot != null) {
									for (const [key, value] of Object.entries(popup.compareSnapshot)) props.onInsertParamChange?.(index, key, value);
								}
								setBuiltinPopups((popups) => popups.map((candidate) => candidate.slotId === popup.slotId ? {...candidate, compareSnapshot: current} : candidate));
							}}>Compare</button>
						</div>
					</div>
				);
			})}
			{sendPicker != null && (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="送り先一覧を閉じる" onClick={() => setSendPicker(null)} data-flx="voice.mixer.strip.send-picker-backdrop" />
					<div className={styles.slotMenu} role="dialog" aria-label="センド送り先一覧" style={{left: sendPicker.x, top: sendPicker.y, width: '16rem'}} onKeyDown={(e) => menuKeyDown(e, () => setSendPicker(null))} data-flx="voice.mixer.strip.send-picker">
						<div className={styles.popoverTitle}>{sendPicker.replaceRouteId != null ? 'センド送り先を変更' : 'センド送り先（新規は -∞）'}</div>
						{sendPicker.replaceRouteId != null && props.onDeleteSend != null && <button type="button" className={clsx(styles.menuItem, styles.menuItemDanger)} onClick={() => {props.onDeleteSend?.(sendPicker.replaceRouteId as string); setSendPicker(null);}} data-flx="voice.mixer.strip.no-send">No Send</button>}
						{props.sendDestinations.length === 0 && <p className={styles.stateLine}>—</p>}
						{props.sendDestinations
							.filter(() => sendPicker.replaceRouteId == null ? props.onAddSend != null : props.onReplaceSend != null)
							.map((dest) => (
							<button key={dest.id} type="button" className={styles.menuItem} disabled={dest.disabled} title={dest.loopPath != null ? `フィードバック循環: ${dest.loopPath}（割当保持・実効ゲイン上限${FEEDBACK_LOOP_GAIN_CAP_DB}dB）` : dest.reason === 'exists' ? '設定済み' : dest.name} onClick={(e) => {if (sendPicker.replaceRouteId != null) props.onReplaceSend?.(sendPicker.replaceRouteId, dest.id); else props.onAddSend?.(dest.id, e.altKey ? (e.shiftKey ? 'selected' : 'all') : undefined); setSendPicker(null);}} data-flx="voice.mixer.strip.send-picker-item">
								<span className={styles.slotName}>{dest.name}</span>
								{dest.reason === 'cycle' && <span className={styles.slotState}>循環・警告</span>}
								{dest.reason === 'exists' && <span className={styles.slotState}>設定済み</span>}
							</button>
						))}
					</div>
				</>
			)}
			{sendMenu != null && (() => { const send = props.sends.find((x) => x.routeId === sendMenu.routeId); if (send == null) return null; return (
				<>
					<button type="button" className={styles.popoverBackdrop} tabIndex={-1} aria-label="センドメニューを閉じる" onClick={() => setSendMenu(null)} />
					<div className={styles.slotMenu} role="menu" aria-label={`${send.destName} センドメニュー`} style={{left: sendMenu.x, top: sendMenu.y}} onKeyDown={(e) => menuKeyDown(e, () => setSendMenu(null))} data-flx="voice.mixer.strip.send-menu">
						{props.onDeleteSend != null && <button type="button" role="menuitem" className={clsx(styles.menuItem, styles.menuItemDanger)} ref={focusWithoutScroll} onClick={() => {props.onDeleteSend?.(send.routeId); setSendMenu(null);}}>No Send</button>}
						<button type="button" role="menuitem" className={styles.menuItem} onClick={(e) => {setSendMenu(null); setAnchor(anchorFor(e.currentTarget, 208, 340)); setOpenSendId(send.routeId);}}>Send</button>
						{props.onReplaceSend != null && <button type="button" role="menuitem" className={styles.menuItem} onClick={(e) => {setSendMenu(null); setSendPicker({...anchorFor(e.currentTarget, 256, 360), replaceRouteId: send.routeId});}}>Replace</button>}
						<button type="button" role="menuitem" className={styles.menuItem} onClick={() => {props.onSendChange?.(send.routeId, {muted: !send.muted}); setSendMenu(null);}}>{send.muted ? 'Unmute' : 'Mute'}</button>
					</div>
				</>
			); })()}

			{openSend != null && props.onSendChange != null && (
				<>
					<button
						type="button"
						className={styles.popoverBackdrop}
						tabIndex={-1}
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
									{formatDb(openSend.gainDb)} dB{openSend.loopPath != null ? `（実効 ${formatDb(openSend.effectiveGainDb ?? openSend.gainDb)} dB）` : ''}
								</span>
							</div>
							<div className={styles.popoverControls} data-flx="voice.mixer.strip.send-popover-controls">
								{openSend.loopPath != null && (
									<div data-flx="voice.mixer.strip.send-loop-warning">
										<p className={styles.cycleWarning} role="alert">
											⚠ フィードバック循環: {openSend.loopPath}。割当は保持され、実効ゲインは
											{FEEDBACK_LOOP_GAIN_CAP_DB}dBに制限されています（保存値 {formatDb(openSend.gainDb)} dB）。
										</p>
										{!openSend.muted && (
											<button
												type="button"
												className={styles.miniButton}
												onClick={() => props.onSendChange?.(openSend.routeId, {muted: true})}
												data-flx="voice.mixer.strip.send-loop-mute"
											>
												ワンクリックでミュート
											</button>
										)}
									</div>
								)}
								<div className={styles.popoverRow} data-flx="voice.mixer.strip.send-popover-row">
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
									FMP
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
									On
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
										value={openSend.followMainPan ? (props.dualPan != null ? 0 : (props.pan ?? 0)) : openSend.pan}
										onChange={(event) =>
											props.onSendChange?.(openSend.routeId, {
												pan: clamp(Number.parseFloat(event.target.value), -1, 1),
											})
										}
										data-flx="voice.mixer.strip.send-pan"
									/>
									<span data-flx="voice.mixer.strip.send-popover-pan-value">
										{openSend.followMainPan && props.dualPan != null ? `${formatPan(props.dualPan.left)}/${formatPan(props.dualPan.right)}` : formatPan(openSend.followMainPan ? (props.pan ?? 0) : openSend.pan)}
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
				</>,
				document.body,
			)}
		</section>
	);
}

// ---------------------------------------------------------------------------
// Header view controls (persisted in settings). No section-visibility
// toggles: every strip section is always shown (bank scrolls instead).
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
	return (
		<div className={styles.viewControls} aria-label="View" data-flx="voice.mixer.view-controls">
			<select className={styles.miniSelect} aria-label="Peak" title="Peak" value={settings.mixerPeakHold ?? '3s'} onChange={(event) => edit({mixerPeakHold: event.target.value as '3s' | 'infinite' | 'none'})} data-flx="voice.mixer.view-peak-hold-select">
				<option value="3s">3s</option><option value="infinite">∞</option><option value="none">Off</option>
			</select>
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
	/** Source ids with a live engine silence warning (fixed
	 * 'voice-mic' or the additional input id); the warning badge
	 * shows on that strip only, never on a healthy neighbour. */
	silenceSources?: ReadonlyArray<string>;
	latency?: MixerLatencyInfo | null;
	fillHeight?: boolean;
	onEdit: MixerEdit<P>;
}

// I/O OUT is the main-output route (routes[] with mainOutput), not a
// separate busAssignment field: options are the actual buses and
// destinations, value is the main route's toId.

// ---------------------------------------------------------------------------
// Per-strip input selection (I/O section only).
//
// Three groups: ①入力デバイス ②出力デバイスのループバック
// ③アプリ出力, enumerated through the
// `window.fluxerStudio.listShareInputs` preload API (capture /
// render / processes). Selection writes only that strip's own
// source fields (deviceId / inputKind / inputGroup /
// targetProcessId / targetProcessName / deviceName) for
// mixer-input strips and voiceFx.inputDeviceId (+ source.deviceId)
// for the voice strip, through the caller's existing profile
// edit/save path with immediate=true, so the engine reconfigures
// right away. When the API is unavailable (web) or enumeration
// fails, the selector degrades to a disabled current-value display
// plus an honest note; the saved profile value is never cleared by
// an empty list.
// ---------------------------------------------------------------------------

type ShareInputGroup = 'capture' | 'render-loopback' | 'process-loopback';

interface MixerShareInput {
	id: string;
	name: string;
	group: ShareInputGroup;
	inputKind: string;
	hearsExclusiveAsio: boolean;
	note: string | null;
	targetProcessId: number | null;
	targetProcessName: string | null;
}

const SHARE_INPUT_GROUPS: ReadonlyArray<readonly [ShareInputGroup, string]> = [
	['capture', '① 入力デバイス'],
	['render-loopback', '② 出力デバイスのループバック'],
	['process-loopback', '③ アプリ出力'],
];

const GROUP_INPUT_KIND_FALLBACK: Record<ShareInputGroup, string> = {
	capture: 'hardware-loopback',
	'render-loopback': 'wasapi-loopback',
	'process-loopback': 'wasapi-process-loopback',
};

function parseShareInputs(raw: unknown, group: ShareInputGroup): Array<MixerShareInput> {
	if (!Array.isArray(raw)) return [];
	const inputs: Array<MixerShareInput> = [];
	for (const entry of raw) {
		if (entry == null || typeof entry !== 'object') continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.id !== 'string' || record.id === '') continue;
		inputs.push({
			id: record.id,
			name: typeof record.name === 'string' && record.name !== '' ? record.name : record.id,
			group,
			inputKind:
				typeof record.inputKind === 'string' && record.inputKind !== ''
					? record.inputKind
					: GROUP_INPUT_KIND_FALLBACK[group],
			hearsExclusiveAsio: record.hearsExclusiveAsio === true || record.hearsExclusiveDaw === true,
			note: typeof record.note === 'string' && record.note !== '' ? record.note : null,
			targetProcessId: typeof record.targetProcessId === 'number' ? record.targetProcessId : null,
			targetProcessName:
				typeof record.targetProcessName === 'string' ? record.targetProcessName : null,
		});
	}
	return inputs;
}

export function MixerStripBank<P extends MixerProfileLike>(props: MixerStripBankProps<P>) {
	const rawProfile = props.profile as MixerProfileLike;
	// Gate display scope: Gate 1 shows only the fixed track +
	// Master meter. Gate 2 shows the minimal configuration
	// (fixed + one stereo additional input + one stereo Bus +
	// Master meter) through minimalMixerProfileView: saved
	// extra tracks/buses/routes are preserved in the profile
	// but neither displayed nor routed. Plugins return at
	// Gate 3.
	const routingVisible = isStudioRoutingUiVisible();
	const pluginVisible = isStudioPluginUiVisible();
	const fixedOnly = !routingVisible;
	const profile = routingVisible ? minimalMixerProfileView(rawProfile) : rawProfile;
	const minimal = routingVisible ? selectMinimalMixer(rawProfile) : null;
	const bankRef = useRef<HTMLDivElement | null>(null);
	const settings = profile.settings;
	const edit = (mutate: (draft: MixerProfileLike) => void, immediate = false) =>
		props.onEdit((draft) => {
			const target = draft as unknown as MixerProfileLike;
			// Materialize synthesized minimal entities before the
			// edit lands, so displayed defaults persist instead of
			// editing a display-only copy.
			if (routingVisible) ensureMinimalMixerEntities(target);
			mutate(target);
		}, immediate);

	// Input enumeration for the I/O selectors (same preload API as the
	// スタジオ settings tab). Fetched when the bank mounts (panel/tab
	// opened) and from the master-top I/O検出 button (the single
	// detection entry point); failures keep the saved selection.
	const [shareInputs, setShareInputs] = useState<Array<MixerShareInput> | null>(null);
	const [shareInputsError, setShareInputsError] = useState<string | null>(null);
	const [shareInputsLoading, setShareInputsLoading] = useState(false);
	const shareInputsSeqRef = useRef(0);
	const loadShareInputs = useCallback(async () => {
		const seq = ++shareInputsSeqRef.current;
		setShareInputsLoading(true);
		try {
			// Enumeration is owned by ShareInputsEnumeration
			// (single-flight, one normalized error); this bank is
			// the display owner and shows the error once, on the
			// Master I/O detect line — never repeated per strip.
			const {raw, error} = await enumerateShareInputs();
			if (seq !== shareInputsSeqRef.current) return;
			const lists =
				raw != null
					? [
							...parseShareInputs(raw.capture, 'capture'),
							...parseShareInputs(raw.render, 'render-loopback'),
							...parseShareInputs(raw.processes, 'process-loopback'),
						]
					: [];
			const failed = isIoDetectErrorResponse(raw, lists.length);
			setShareInputs((previous) =>
				failed ? retainPreviousOnIoDetectError(previous, null) ?? [] : lists,
			);
			setShareInputsError(error);
		} finally {
			if (seq === shareInputsSeqRef.current) setShareInputsLoading(false);
		}
	}, []);
	useEffect(() => {
		if (routingVisible) void loadShareInputs();
	}, [loadShareInputs, routingVisible]);
	// Plugin catalog for insert picker: scan expands WaveShell into
	// individual plugins (name+classId); never insert shell generically.
	interface FoundPluginLike {name: string; path: string; classId?: string | null; category?: string | null; moduleName?: string; isWaveShell?: boolean; vendor?: string|null; authorization?: {status:string;source:string;detail:string;guidance:string}; scanError?: string | null; blacklistCandidate?: boolean; scanDiagnostics?: string}
	const [pluginCatalog, setPluginCatalog] = useState<Array<FoundPluginLike>>([]);
	const [pluginLoading, setPluginLoading] = useState(false);
	const [pluginError, setPluginError] = useState<string | null>(null);
	const [pluginScanned, setPluginScanned] = useState(false);
	const [editorNote, setEditorNote] = useState<string | null>(null);
	// Editor open success/failure arrives asynchronously from the
	// engine with its stage; surface failures in the ! badge instead
	// of failing silently.
	// Live meter push: subscribe once per bank mount (mixer panel and
	// settings tab alike); StripMeters fan out from the store at
	// display rate. Unmount unsubscribes, hidden windows get no push.
	useEffect(() => {
		const api = (window as unknown as {fluxerStudio?: {onLevels?: (cb: (levels: unknown) => void) => () => void}}).fluxerStudio;
		if (api?.onLevels == null) return;
		return api.onLevels((raw) => publishMixerLevels(raw));
	}, []);
	useEffect(() => {
		if (!pluginVisible) return;
		const api = (window as unknown as {fluxerStudio?: {onEditorEvent?: (cb: (event: unknown) => void) => () => void}}).fluxerStudio;
		if (api?.onEditorEvent == null) return;
		return api.onEditorEvent((raw) => {
			if (raw == null || typeof raw !== 'object') return;
			const event = raw as {type?: string; stage?: string; message?: string};
			if (event.type === 'editor-failed') {
				setEditorNote(`エディタを開けませんでした（${event.stage ?? 'unknown'}）: ${event.message ?? ''}`);
			} else if (event.type === 'editor-opened') {
				setEditorNote(null);
			}
		});
	}, [pluginVisible]);
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const selectTrack = (id: string, additive: boolean) => setSelectedIds((prev) => {const next = additive ? new Set(prev) : new Set<string>(); if (additive && next.has(id)) next.delete(id); else next.add(id); return next;});
	const gesture = (kind: 'muted'|'solo', scope: 'all'|'selected', value: boolean) => edit((draft) => {
		// Scope covers displayed tracks only; hidden saved
		// tracks/buses keep their state untouched.
		const displayed = new Set([
			...profile.strips.map((strip) => strip.sourceId),
			...profile.buses.map((bus) => bus.id),
		]);
		const hit = (id: string) => displayed.has(id) && (scope === 'all' || selectedIds.has(id));
		for (const strip of draft.strips) if (hit(strip.sourceId)) strip[kind] = value;
		for (const bus of draft.buses) if (hit(bus.id)) bus[kind] = value;
	}, true);
	const scanPlugins = useCallback(async (explicit = false) => {
		if (!isStudioPluginUiVisible()) return;
		const api = (window as unknown as {fluxerStudio?: {scanVst3?: (f: Array<string>, mode?: unknown) => Promise<unknown>}}).fluxerStudio;
		if (api?.scanVst3 == null) {setPluginError('VST3スキャンはデスクトップ版でのみ利用できます。内蔵プラグインは追加できます。'); setPluginScanned(true); return;}
		setPluginLoading(true);
		try {
			// Scan cache is authoritative: opening the picker reads
			// the cache only; ↻ / retry click is the explicit rescan.
			const raw = await api.scanVst3([], explicit ? 'explicit' : undefined);
			const list = Array.isArray(raw) ? raw.filter((x): x is FoundPluginLike => x != null && typeof x === 'object' && typeof (x as FoundPluginLike).name === 'string' && typeof (x as FoundPluginLike).path === 'string') : [];
			setPluginCatalog(list); setPluginError(null);
		} catch (e) { setPluginError(`VST3スキャンに失敗しました: ${e instanceof Error ? e.message : String(e)}`); }
		finally { setPluginLoading(false); setPluginScanned(true); }
	}, []);
	// Shell groups are per module FILE (path), not per display name:
	// two WaveShell versions must not merge into one picker group.
	// Explicit insert/replace of a blacklisted plugin is a retry:
	// clear only that plugin's entries in the same edit (undoable).
	// Blacklist/strikes are main-owned: explicit retry clears via
	// main IPC first, then the insert edit saves (a draft-only clear
	// would be ignored by the main-owned save path).
	const clearBlacklistMain = async (slot: {path: string; classId: string | null}): Promise<void> => {
		if (slot.path === '') return;
		const api = (window as unknown as {fluxerStudio?: {clearBlacklistEntry?: (entry: unknown) => Promise<unknown>}}).fluxerStudio;
		try {
			await api?.clearBlacklistEntry?.({path: slot.path, classId: slot.classId});
		} catch {
			// Insert still proceeds; engine keeps the blacklist gate.
		}
	};
	const clearBlacklistForChoice = (draft: MixerProfileLike, slot: {path: string; classId: string | null}) => {
		if (slot.path === '') return;
		const base = slot.path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
		const matches = (entry: string) => {
			const e = entry.toLowerCase();
			if (slot.classId != null && (e === slot.classId.toLowerCase() || e === `${slot.classId}|${base}`.toLowerCase())) return true;
			if (!/waveshell/iu.test(slot.path) && e === slot.path.toLowerCase()) return true;
			return false;
		};
		if (draft.vst3Blacklist != null) draft.vst3Blacklist = draft.vst3Blacklist.filter((entry) => !matches(entry));
		// Reset strikes too, or the next failure re-blacklists at once.
		if (draft.vst3CrashStrikes != null) {
			draft.vst3CrashStrikes = Object.fromEntries(Object.entries(draft.vst3CrashStrikes).filter(([key]) => !matches(key)));
		}
	};
	// Picker choices depend only on the scanned catalog + blacklist;
	// rebuilding/sorting hundreds of WaveShell entries on every drag
	// frame (profile identity changes per edit) is pure waste. The
	// blacklist is keyed by content because each profile clone carries
	// a fresh array identity.
	const pluginChoiceId = (pl: FoundPluginLike) => `vst3:${pl.path}|${pl.classId ?? ''}`;
	const blacklistKey = (profile.vst3Blacklist ?? []).join('\n');
	const pluginChoices = useMemo<Array<MixerPluginChoice>>(() => {
	const blacklistSet = new Set(blacklistKey === '' ? [] : blacklistKey.split('\n').map((x) => x.toLowerCase()));
	const isBlacklistedMemo = (pl: FoundPluginLike) => {
		const base = pl.path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
		return (
			(pl.classId != null &&
				(blacklistSet.has(`${pl.classId}|${base}`.toLowerCase()) ||
					blacklistSet.has(pl.classId.toLowerCase()))) ||
			(!pl.isWaveShell && blacklistSet.has(pl.path.toLowerCase()))
		);
	};
	const shellModules = [
		...new Map(
			pluginCatalog
				.filter((pl) => pl.isWaveShell && pl.classId != null)
				.map((pl) => [pl.path, pl.moduleName ?? pl.path.split(/[\\/]/).pop() ?? 'WaveShell']),
		).entries(),
	];
	return [
		...(Object.keys(BUILTIN_INSERT_NAMES) as Array<BuiltinInsertKind>).map((kind) => ({id: `builtin:${kind}`, name: BUILTIN_INSERT_NAMES[kind], category: 'Built-in', badge: '内蔵'})),
		...shellModules.map(([path, mod]) => ({id: `shellgroup:${path}`, name: mod, category: 'WaveShell', badge: 'シェル', isShellGroup: true, groupKey: path})),
		...pluginCatalog
			// The shell file itself is never an insertable entry; its
			// individual plug-ins (name+classId) are listed instead.
			.filter((pl) => !(pl.isWaveShell && pl.classId == null && pl.scanError == null))
			.map((pl) => {
				const mod = pl.moduleName ?? pl.path.split(/[\\/]/).pop() ?? '';
				return {
					id: pluginChoiceId(pl),
					name: pl.name,
					category: pl.isWaveShell ? `WaveShell: ${mod}` : (pl.category ?? 'VST3'),
					badge: pl.scanError != null ? (pl.authorization?.status === 'popup-pending' ? '認証待ち' : pl.authorization?.status === 'unauthorized' ? '未認証' : 'エラー・再試行') : isBlacklistedMemo(pl) ? '再試行可' : pl.authorization?.status==='unauthorized' ? '未認証' : pl.isWaveShell ? 'WaveShell' : 'VST3',
					groupKey: pl.isWaveShell ? pl.path : undefined,
					disabled: false,
					scanError: pl.scanError ?? undefined,
					retryScan: pl.classId == null && pl.scanError != null,
					reason: (pl.scanError ? `${pl.scanError}${pl.scanDiagnostics ? ` [診断: ${pl.scanDiagnostics}]` : ''}` : undefined) ?? (isBlacklistedMemo(pl) ? 'ブラックリスト登録済み（選択すると解除して再試行します。シェル全体は有効）' : (pl.authorization?.guidance ?? undefined)),
				};
			})
			.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)),
	];
	}, [pluginCatalog, blacklistKey]);
	const makeSlot = (choiceId: string) => {
		const id = `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		if (choiceId.startsWith('builtin:')) {
			const kind = choiceId.slice(8) as BuiltinInsertKind;
			if (!(kind in BUILTIN_INSERT_NAMES)) return null;
			return {id, name: BUILTIN_INSERT_NAMES[kind], enabled: true, bypassed: false, classId: null, path: '', stateBase64: null, builtinKind: kind, builtinParams: builtinInsertDefaults(kind)};
		}
		// Stable path|classId lookup: a rescan while the picker is open
		// can never insert a different plug-in than the one clicked.
		const pl = pluginCatalog.find((candidate) => pluginChoiceId(candidate) === choiceId);
		if (pl == null || (pl.isWaveShell && pl.classId == null)) return null;
		// classId pinned: same shell, different plugins in multiple slots.
		return {id, name: pl.name, enabled: true, bypassed: false, classId: pl.classId ?? null, path: pl.path, stateBase64: null, builtinKind: null, builtinParams: undefined};
	};
	// Enumeration error / not-detected is shown once, on the
	// Master I/O detect line (the single detection entry point).
	// Repeating it as a warning note on the fixed and additional
	// strips made one enumeration failure appear on three
	// surfaces at once.

	// Wide mode and meter size change abolished (2026-12-15):
	// strips are always narrow and meters are fixed size. Saved
	// mixerNarrow / mixerWideMeters values are preserved in the
	// profile but neither displayed nor wired.
	const narrow = true;
	const peakHold = settings.mixerPeakHold ?? '3s';
	const view = {
		showInserts: pluginVisible,
		showSends: routingVisible,
		showIo: routingVisible,
		narrow,
		fillHeight: props.fillHeight,
		peakHold,
	};

	const levels = props.levels;
	const anySolo = fixedOnly
		? profile.strips.some((strip) => {
				const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
				return strip.solo && (source?.kind === 'voice-mic' || source?.kind === 'microphone');
			})
		: profile.strips.some((strip) => strip.solo) || profile.buses.some((bus) => bus.solo);
	const nameById = new Map<string, string>([
		...profile.buses.map((bus) => [bus.id, bus.name] as const),
		...profile.sources.map((source) => [source.id, source.name] as const),
	]);
	const nameOf = (id: string) => nameById.get(id) ?? id;

	const vst3Slots = profile.voiceFx.vst3Slots ?? [];
	const makeEmptySlot = () => ({id: `empty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: '', enabled: false, bypassed: true, classId: null, path: '', stateBase64: null, builtinKind: null, builtinParams: undefined, empty: true});
	// Shared insert system for the fixed / additional / Bus
	// chains (capacity 16 each): same picker / No Insert /
	// bypass / deactivate / reorder / duplicate / copy /
	// params / editor. Master has no insert chain.
	const buildInsertSlots = (
		slots: Array<MixerProfileInsertSlot>,
		draftSlots: (draft: MixerProfileLike) => Array<MixerProfileInsertSlot>,
	): Array<MixerInsertSlot> =>
		slots.map((slot) =>
			isEmptyInsertSlot(slot)
				? {label: '—', empty: true}
				: {
						id: slot.id,
						builtinKind: slot.builtinKind ?? undefined,
						builtinParams: slot.builtinParams,
						label: slot.builtinKind != null ? BUILTIN_INSERT_NAMES[slot.builtinKind] : slot.name,
						bypassed: slot.bypassed,
						inactive: !slot.enabled,
						badge: slot.builtinKind != null ? '内蔵' : undefined,
						faultReason: (() => {
							if (!slot.enabled || slot.bypassed) return undefined;
							const fault = (props.latency?.pluginSlots ?? []).find(
								(entry) => entry.slotId === slot.id && entry.failed,
							);
							return fault == null ? undefined : (fault.reason ?? 'プラグイン故障（このトラックは無音）');
						})(),
						loading:
							slot.enabled &&
							!slot.bypassed &&
							slot.builtinKind == null &&
							(props.latency?.pluginSlots ?? []).some(
								(entry) => entry.slotId === slot.id && entry.loading === true && !entry.failed,
							),
						gr: levels?.builtinGr?.find((entry) => entry.slotId === slot.id),
						title: (() => {
							const entry = (props.latency?.pluginSlots ?? []).find(
								(candidate) => candidate.slotId === slot.id,
							);
							if (entry?.failed && slot.enabled && !slot.bypassed) {
								return `${slot.name}: ${entry.reason ?? 'プラグイン故障（このトラックは無音）'}`;
							}
							if (entry?.loading === true && slot.enabled && !slot.bypassed) {
								return `${slot.name}: 読込中（このトラックは無音）`;
							}
							return slot.name;
						})(),
						onToggle: () =>
							edit((draft) => {
								const target = draftSlots(draft).find((candidate) => candidate.id === slot.id);
								if (target) target.bypassed = !target.bypassed;
							}, true),
						onToggleActive: () =>
							edit((draft) => {
								const target = draftSlots(draft).find((candidate) => candidate.id === slot.id);
								if (target) target.enabled = !target.enabled;
							}, true),
					},
		);
	const insertHandlers = (
		slots: Array<MixerProfileInsertSlot>,
		draftSlots: (draft: MixerProfileLike) => Array<MixerProfileInsertSlot>,
		capacity: number,
	) => ({
		onAddBuiltinInsert: (kind: BuiltinInsertKind) =>
			edit((draft) => {
				const target = draftSlots(draft);
				if (occupiedInsertCount(target) >= capacity) return;
				const emptyIndex = target.findIndex((x) => isEmptyInsertSlot(x));
				placeInsertAt(
					target,
					emptyIndex >= 0 ? emptyIndex : target.length,
					{
						id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
						name: BUILTIN_INSERT_NAMES[kind],
						enabled: true,
						bypassed: false,
						classId: null,
						path: '',
						stateBase64: null,
						builtinKind: kind,
						builtinParams: builtinInsertDefaults(kind),
					},
					makeEmptySlot,
					capacity,
				);
			}, true),
		pluginChoices,
		pluginCatalogLoading: pluginLoading,
		pluginCatalogError: pluginError,
		pluginCatalogScanned: pluginScanned,
		onScanPlugins: (explicit?: boolean) => void scanPlugins(explicit === true),
		onInsertPlugin: (index: number, choiceId: string) => {
			const slot = makeSlot(choiceId);
			if (slot == null) {
				setEditorNote('WaveShellファイル自体は挿入できません。個別プラグインを選んでください。');
				return;
			}
			void clearBlacklistMain(slot).then(() => {
				edit((draft) => {
					clearBlacklistForChoice(draft, slot);
					placeInsertAt(draftSlots(draft), index, slot, makeEmptySlot, capacity);
				}, true);
			});
		},
		onReplaceInsert: (index: number, choiceId: string) => {
			const slot = makeSlot(choiceId);
			if (slot == null) return;
			void clearBlacklistMain(slot).then(() => {
				edit((draft) => {
					clearBlacklistForChoice(draft, slot);
					const target = draftSlots(draft);
					if (target[index]) target[index] = {...slot, bypassed: target[index].bypassed, enabled: target[index].enabled};
				}, true);
			});
		},
		onRemoveInsert: (index: number) =>
			edit((draft) => {
				removeInsertAt(draftSlots(draft), index, makeEmptySlot);
			}, true),
		onDuplicateInsert: (index: number) =>
			edit((draft) => {
				const target = draftSlots(draft);
				const src = target[index];
				if (src == null || isEmptyInsertSlot(src)) return;
				const copy = {...JSON.parse(JSON.stringify(src)), id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`};
				const nextEmpty = target.findIndex((x, i) => i > index && isEmptyInsertSlot(x));
				placeInsertAt(target, nextEmpty >= 0 ? nextEmpty : index + 1, copy, makeEmptySlot, capacity);
			}, true),
		onCloseInsertEditor: (index: number) => {
			const slot = slots[index];
			if (slot == null) return;
			const api = (window as unknown as {fluxerStudio?: {closeEditor?: (id: string) => Promise<unknown>}}).fluxerStudio;
			void api?.closeEditor?.(slot.id);
		},
		onOpenInsertEditor: (index: number) => {
			const slot = slots[index];
			if (slot == null || slot.builtinKind != null || isEmptyInsertSlot(slot)) return;
			const api = (window as unknown as {fluxerStudio?: {openEditor?: (id: string) => Promise<{ok: boolean; error?: string; note?: string}>}}).fluxerStudio;
			if (api?.openEditor == null) {
				setEditorNote('エディタはデスクトップ版でのみ開けます。');
				return;
			}
			void api
				.openEditor(slot.id)
				.then((r) => setEditorNote(r.ok ? (r.note ?? null) : `エディタを開けませんでした: ${r.error ?? 'エンジン停止中／未ロードの可能性'}`))
				.catch((e) => setEditorNote(`エディタを開けませんでした: ${e instanceof Error ? e.message : String(e)}`));
		},
		onInsertParamChange: (index: number, key: string, value: number | boolean) =>
			edit((draft) => {
				const target = draftSlots(draft)[index];
				if (target == null || target.builtinKind == null) return;
				target.builtinParams = {...builtinInsertDefaults(target.builtinKind), ...target.builtinParams, [key]: value};
			}),
		onCopyInsert: (fromIndex: number, toIndex: number) =>
			edit((draft) => {
				const target = draftSlots(draft);
				const src = target[fromIndex];
				if (src == null || isEmptyInsertSlot(src)) return;
				placeInsertAt(
					target,
					toIndex,
					{...JSON.parse(JSON.stringify(src)), id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`},
					makeEmptySlot,
					capacity,
				);
			}, true),
		editorPositions: profile.settings.pluginEditorPositions,
		onEditorPositionChange: (slotId: string, position: {x: number; y: number}) =>
			edit((draft) => {
				draft.settings.pluginEditorPositions = {...draft.settings.pluginEditorPositions, [slotId]: position};
			}, true),
		insertAddDisabled: occupiedInsertCount(slots) >= capacity,
		onReorderInsert: (fromIndex: number, toIndex: number) =>
			edit((draft) => {
				moveInsert(draftSlots(draft), fromIndex, toIndex, makeEmptySlot, capacity);
			}, true),
	});
	const voiceDraftSlots = (draft: MixerProfileLike): Array<MixerProfileInsertSlot> =>
		draft.voiceFx.vst3Slots ?? (draft.voiceFx.vst3Slots = []);
	// Gate 3: additional-input and Bus chains live on their
	// strip/bus records. Draft accessors materialize the list on
	// first edit; hidden extra tracks are never touched because
	// the bank only renders the minimal selection.
	const stripDraftSlots =
		(sourceId: string) =>
		(draft: MixerProfileLike): Array<MixerProfileInsertSlot> => {
			const strip = draft.strips.find((candidate) => candidate.sourceId === sourceId);
			if (strip == null) return [];
			return strip.inserts ?? (strip.inserts = []);
		};
	const busDraftSlots =
		(busId: string) =>
		(draft: MixerProfileLike): Array<MixerProfileInsertSlot> => {
			const bus = draft.buses.find((candidate) => candidate.id === busId);
			if (bus == null) return [];
			return bus.inserts ?? (bus.inserts = []);
		};
	const displayedInsertSlots: Array<MixerProfileInsertSlot> = [
		...(profile.voiceFx.vst3Slots ?? []),
		...profile.strips.flatMap((strip) => strip.inserts ?? []),
		...profile.buses.flatMap((bus) => bus.inserts ?? []),
	];
	// Insert freeze (maintained): one snapshot over every
	// displayed chain; unfreeze restores each slot's enabled
	// state. Preserved Master/hidden inserts are untouched.
	const toggleFreezeAll = () =>
		edit((draft) => {
			const chains: Array<Array<MixerProfileInsertSlot>> = [
				draft.voiceFx.vst3Slots ?? [],
				...draft.strips
					.filter((strip) =>
						profile.strips.some((shown) => shown.sourceId === strip.sourceId),
					)
					.map((strip) => strip.inserts ?? []),
				...draft.buses
					.filter((bus) => profile.buses.some((shown) => shown.id === bus.id))
					.map((bus) => bus.inserts ?? []),
			];
			const slots = chains.flat();
			if (draft.settings.mixerFrozenInsertEnabled == null) {
				draft.settings.mixerFrozenInsertEnabled = Object.fromEntries(
					slots.map((x) => [x.id, x.enabled]),
				);
				for (const x of slots) x.enabled = false;
			} else {
				const saved = draft.settings.mixerFrozenInsertEnabled;
				for (const x of slots) x.enabled = saved[x.id] ?? x.enabled;
				draft.settings.mixerFrozenInsertEnabled = null;
			}
		}, true);

	// A legacy Monitor route is only the local Master OUT
	// playback switch (I button): it carries no signal, so it
	// is not a send and gets no send slot (its stored gain/pan
	// shape nothing and must not look editable).
	const isMonitorRoute = (route: (typeof profile.routes)[number]) =>
		route.toId === 'local-monitor' ||
		(route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor');
	// Sends exclude the main-output route (edited in I/O OUT) and
	// the Monitor switch route (I button) so one route never has
	// two editors.
	const mainRouteFor = (fromId: string) =>
		profile.routes.find((route) => route.fromId === fromId && route.mainOutput === true);
	const monitorRouteFor = (fromId: string) =>
		profile.routes.find(
			(route) => route.fromId === fromId && isMonitorRoute(route) && route.mainOutput !== true,
		);
	// Gate 2: only the additional track chooses its output, and
	// only Master / Bus / OFF. Fixed and Bus outputs are fixed
	// to Master and shown as text, never as a selector.
	const mainOutputOptions = [
		...MIXER_MAIN_OUTPUT_CHOICES.map((choice) => ({value: choice.id, label: choice.name})),
		...profile.buses.map((bus) => ({value: bus.id, label: bus.name})),
		{value: '', label: 'OFF'},
	];
	/**
	 * Retarget/create/remove the main-output route for each fromId.
	 * `value` is an encoded destination (bus id or "master-in");
	 * Monitor is a playback switch, never a main OUT.
	 */
	const setMainOutput = (fromIds: Array<string>, value: string) =>
		edit((draft) => {
			const target = value === '' ? null : decodeRouteDestination(value);
			if (value !== '' && target == null) return;
			for (const fromId of fromIds) {
				const mains = draft.routes.filter((r) => r.fromId === fromId && r.mainOutput === true);
				const main = mains[0];
				// Legacy profiles may carry several main routes:
				// OFF disables every one (a second main must not
				// revive the track), a selection keeps exactly one.
				// Saved routes are preserved, never deleted.
				for (const extra of mains.slice(1)) {
					extra.mainOutput = false;
					extra.enabled = false;
				}
				if (target == null) {
					// Keep exactly one disabled main (extras were
					// demoted above): no main at all would let
					// profile migration re-flag a legacy/default
					// route as the main on save.
					if (main) {
						main.enabled = false;
						main.muted = true;
					}
					continue;
				}
				const existingSend = draft.routes.find(
					(r) => r.fromId === fromId && r !== main && sameRouteDestination(r, target),
				);
				if (main) {
					// Promoting a send target: drop the duplicate send,
					// retarget the main route (gain/enabled preserved).
					if (existingSend) draft.routes = draft.routes.filter((r) => r !== existingSend);
					main.toId = target.toId;
					main.masterDestination = target.masterDestination;
					main.enabled = true;
					// A legacy muted main must not leave the
					// selector dead after Master/Bus selection.
					main.muted = false;
				} else if (existingSend) {
					existingSend.mainOutput = true;
					existingSend.enabled = true;
					existingSend.muted = false;
				} else {
					draft.routes.push({
						id: `route-${fromId}-${value}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
						fromId,
						toId: target.toId,
						...(target.masterDestination != null
							? {masterDestination: target.masterDestination}
							: {}),
						enabled: true,
						gainDb: 0,
						followMainPan: true,
						pan: 0,
						muted: false,
						mainOutput: true,
					});
				}
			}
		}, true);
	const ioOutputHandlers = (fromId: string) => {
		const main = mainRouteFor(fromId);
		// The additional track shows its one resolved output
		// (Master / Bus / OFF); a saved main to a hidden bus
		// displays OFF, matching what sounds.
		const value =
			minimal != null && fromId === minimal.additionalSource.id
				? minimal.additionalOutput === 'off'
					? ''
					: minimal.additionalOutput === 'bus'
						? minimal.bus.id
						: MASTER_IN_ID
				: main == null
					? ''
					: encodeRouteDestination(main);
		return {
		ioOutputValue: value,
		// Legacy stored destinations canonicalize to Master in
		// the encoding, so the selector shows the real target.
		ioOutputOptions: mainOutputOptions,
		// Alt-scope output changes would retarget fixed/Bus
		// outputs that are fixed to Master; the additional
		// track's 3-choice output is its own only.
		onIoOutputChange: (toId: string) => setMainOutput([fromId], toId),
		};
	};
	/**
	 * Input monitor (I): toggles local playback of Master OUT
	 * itself via the legacy Monitor switch route. It does not
	 * solo this strip into a cue: what is heard is exactly the
	 * transmitted Master OUT (PTT/voice-mute included while a
	 * send is live; audible alone without PTT).
	 */
	const monitorHandlers = (fromId: string) => {
		const route = monitorRouteFor(fromId);
		return {
			monitor: route != null && route.enabled && route.muted !== true,
			onMonitorChange: (on: boolean) =>
				edit((draft) => {
					const existing = draft.routes.find(
						(r) =>
							r.fromId === fromId &&
							(r.toId === 'local-monitor' ||
								(r.toId === MASTER_IN_ID && r.masterDestination === 'local-monitor')) &&
							r.mainOutput !== true,
					);
					if (existing) {
						// Canonicalize a legacy direct monitor route to
						// the switch form; stored gain/pan are kept.
						existing.toId = MASTER_IN_ID;
						existing.masterDestination = 'local-monitor';
						existing.enabled = on;
						existing.muted = false;
					} else if (on) {
						draft.routes.push({
							id: `route-${fromId}-local-monitor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
							fromId,
							// Playback switch only; no signal flows here.
							toId: MASTER_IN_ID,
							masterDestination: 'local-monitor',
							enabled: true,
							gainDb: 0,
							followMainPan: true,
							pan: 0,
							muted: false,
						});
					}
				}, true),
		};
	};

	const sendsFor = (fromId: string): Array<MixerSendSlot> =>
		profile.routes
			.filter(
				(route) => route.fromId === fromId && route.mainOutput !== true && !isMonitorRoute(route),
			)
			.map((route) => {
				const loop =
					route.enabled && !route.muted
						? feedbackLoopPath(
								profile.routes.filter((candidate) => candidate.id !== route.id),
								route.fromId,
								route.toId,
							)
						: null;
				const destKnown = routeDestinationKnown(
					route,
					new Set([
						...profile.sources.map((source) => source.id),
						...profile.buses.map((bus) => bus.id),
					]),
				);
				return {
				routeId: route.id,
				// The send slot names where it actually goes
				// (bus name / Master).
				destName: destKnown
					? routeDestinationLabel(route, nameOf)
					: `⚠ 送り先なし (${routeDestinationLabel(route, nameOf)})`,
				destMissing: !destKnown,
				gainDb: route.gainDb,
				loopPath: loop?.map((id) => nameOf(id)).join(' → '),
				effectiveGainDb: loop != null ? Math.min(route.gainDb, FEEDBACK_LOOP_GAIN_CAP_DB) : route.gainDb,
				enabled: route.enabled,
				muted: route.muted === true,
				followMainPan: route.followMainPan === true,
				pan: route.pan ?? 0,
				};
			});

	// Gate 2 fixed send: level/pan/mute/on-off only. The send
	// itself is part of the fixed configuration, so there is no
	// add/delete/replace destination surface.
	const fixedSendHandlers = {
		onSendChange: (routeId: string, patch: Partial<MixerRouteLike>) =>
			edit((draft) => {
				const route = draft.routes.find((candidate) => candidate.id === routeId);
				if (route) Object.assign(route, patch);
			}),
	};


	const faultReasonBySlotId = new Map(
		(props.latency?.pluginSlots ?? [])
			.filter((slot) => slot.failed)
			.map((slot) => [slot.slotId, slot.reason ?? '読込失敗／クラッシュ隔離'] as const),
	);
	const chainFaultWarnings = (slots: Array<MixerProfileInsertSlot>): Array<string> =>
		slots
			.filter((slot) => faultReasonBySlotId.has(slot.id) && slot.enabled && !slot.bypassed)
			.map(
				(slot) =>
					`プラグイン故障: ${slot.name || 'プラグイン'}（${faultReasonBySlotId.get(slot.id)}）。このトラックは無音です。手動バイパスにするとドライ通過できます。`,
			);

	const masterLatency: MixerLatencyInfo | null = (() => {
		const base = props.latency ?? null;
		if (base == null || base.pluginBreakdown || !base.pluginSlots?.length) return base;
		const nameBySlot = new Map<string, string>(
			displayedInsertSlots.map((slot) => [slot.id, slot.name || 'プラグイン'] as const),
		);
		const parts = base.pluginSlots
			.filter((slot) => slot.latencySamples > 0 || slot.failed)
			.map((slot) => `${nameBySlot.get(slot.slotId) ?? 'プラグイン'} ${(slot.latencySamples / 48).toFixed(1)}ms${slot.failed ? '（故障・このトラック無音）' : ''}`);
		return parts.length > 0 ? {...base, pluginBreakdown: parts.join('／')} : base;
	})();

	const engineLine =
		props.engineRunning == null ? '—' : props.engineRunning ? '●' : '○';
	const silenceSources = new Set(props.silenceSources ?? []);


	return (
		<div ref={bankRef} className={clsx(styles.bank, props.fillHeight && styles.bankFill)} data-flx="voice.mixer.bank">
			{editorNote != null && <button type="button" className={styles.warningBadge} aria-label={`警告: ${editorNote}`} title={editorNote} onClick={() => setEditorNote(null)} data-flx="voice.mixer.editor-note">!</button>}
			{profile.strips
				.filter((strip) => {
					if (!fixedOnly) return true;
					const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
					return source?.kind === 'voice-mic' || source?.kind === 'microphone';
				})
				.map((strip) => {
				const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
				const name = source?.name ?? strip.sourceId;
				const isVoice = source?.kind === 'voice-mic' || source?.kind === 'microphone';
				const isMixerInput = source?.kind === 'mixer-input';
				const kind: MixerStripKind = isVoice ? 'voice' : 'input';
				const typeLabel = isVoice ? 'Voice' : 'In';
				// Gate 3: fixed and additional strips each get the
				// built-in (iEQ/iGATE/iCOMP/iLIMIT) + VST3 chain,
				// capacity 16, display A-J + scroll. Master never
				// renders an insert section.
				const chainSlots = isVoice ? vst3Slots : (strip.inserts ?? []);
				const chainDraftSlots = isVoice
					? voiceDraftSlots
					: stripDraftSlots(strip.sourceId);
				const inserts: Array<MixerInsertSlot> = buildInsertSlots(
					chainSlots.slice(0, INSERT_CHAIN_CAPACITY),
					chainDraftSlots,
				);
				while (inserts.length < insertSlotDisplayCount(chainSlots.length)) inserts.push({label: '—', empty: true});
				const patchStrip = (patch: Partial<MixerStripLike>, immediate = false) =>
					edit((draft) => {
						const target = draft.strips.find((candidate) => candidate.sourceId === strip.sourceId);
						if (target) Object.assign(target, patch);
					}, immediate);
				const sourceLevel = levels?.sources?.find((entry) => entry.sourceId === strip.sourceId);
				// Stereo strips meter L/R separately; voice single bar.
				// One selector for the poll snapshot and the live feed, so
				// both paths always show the same tap.
				const stripMeterFeed = (live: MixerLevels): Array<number | null> => {
					const entry = live.sources?.find((candidate) => candidate.sourceId === strip.sourceId);
					return isVoice
						? [entry != null ? Math.max(entry.leftDb, entry.rightDb) : live.voiceDb]
						: entry != null
							? [entry.leftDb, entry.rightDb]
							: [null, null];
				};
				const stripLevelsDb: Array<number | null> =
					levels == null ? (isVoice ? [null] : [null, null]) : stripMeterFeed(levels);
				const sourceState = props.engineRunning === false ? '○' : sourceLevel == null ? '—' : sourceLevel.state === 'signal' ? '信号' : sourceLevel.state === 'unrouted' ? '未送信' : sourceLevel.state === 'no-input' ? '未選択' : sourceLevel.state === 'muted' ? 'Mute' : '無音';

				// I/O input selector: voice = mic capture device, mixer-input =
				// ①②③ three-group select. Other strips keep plain text.
				let ioInputSelector: ReactNode = undefined;
				let ioInputNote: string | undefined = undefined;
				if (isVoice) {
					const captureInputs = (shareInputs ?? []).filter((input) => input.group === 'capture');
					// Display = actual fixed device (source deviceId is truth).
					const currentMicId = source?.deviceId ?? profile.voiceFx.inputDeviceId ?? null;
					const currentInList =
						currentMicId == null || captureInputs.some((input) => input.id === currentMicId);
					// Enumeration error lives on Master I/O detect only.
					// Enumeration failure: hide the dead selector
					// (Master I/O detect error remains), never disabled residue.
					ioInputSelector = shareInputsError != null && captureInputs.length === 0 ? undefined : (
						<>
							<select
								className={styles.miniSelect}
								aria-label={`${name} マイク入力デバイス`}
								title="マイク入力デバイス（①入力デバイス）。変更は即時保存・エンジンへ反映されます"
								value={currentMicId ?? ''}
								disabled={shareInputs == null || (captureInputs.length === 0 && currentInList)}
								onChange={(event) => {
									const deviceId = event.target.value === '' ? null : event.target.value;
									const chosen = captureInputs.find((input) => input.id === deviceId);
									// Provisional guard at the instant of the
									// explicit selection, BEFORE the profile
									// edit: the edit can trigger bridge
									// verification synchronously, and it must
									// not sync the old standard device back
									// over this choice while sync is pending.
									const syncGeneration =
										chosen != null
											? beginMixerMicExplicitSelection(chosen.name, chosen.id)
											: beginMixerMicNoneExplicitSelection();
									edit((draft) => {
										draft.voiceFx.inputDeviceId = deviceId;
										const target = draft.sources.find(
											(candidate) => candidate.id === strip.sourceId,
										);
										if (target) {
											target.deviceId = deviceId;
											target.deviceName = chosen?.name ?? null;
										}
									}, true);
									// Sync the standard mic selection by NAME (IDs are
									// different namespaces); any failure = unresolved
									// badge, no guess, no silent revert.
									if (chosen != null) {
										void syncStudioMicToStandard(chosen.name, chosen.id, syncGeneration).then((match) => {
											if (match?.kind !== 'unique') {
												setEditorNote(
													getStandardMicSyncState().message ??
														'固定入力デバイスを同期できません。送信は停止しています。',
												);
											}
										});
									} else {
										// Default/none: sync standard to 'default'
										// explicitly and resolve the actual endpoint.
										void syncStudioMicNoneToStandard(syncGeneration).then(() => {
											const sync = getStandardMicSyncState();
											if (sync.unresolved) setEditorNote(sync.message);
										});
									}
								}}
								data-flx="voice.mixer.strip.io-input-select"
							>
								<option value="" data-flx="voice.mixer.strip.io-input-option">
									既定のマイク（未指定）
								</option>
								{!currentInList && currentMicId != null && (
									<option value={currentMicId} data-flx="voice.mixer.strip.io-input-option">
										現在: {source?.deviceName || currentMicId}（一覧に未検出）
									</option>
								)}
								{captureInputs.map((input) => (
									<option key={input.id} value={input.id} data-flx="voice.mixer.strip.io-input-option">
										{input.name}
									</option>
								))}
							</select>
						</>
					);
				} else if (isMixerInput) {
					const inputs = shareInputs ?? [];
					// Current value derives from this source's own selection
					// fields (inputGroup/deviceId/targetProcessId), matched
					// against the enumerated list when available.
					let currentValue = '';
					let currentLabel: string | null = null;
					if (source?.targetProcessId != null) {
						const found = inputs.find(
							(input) =>
								input.group === 'process-loopback' &&
								input.targetProcessId === source.targetProcessId,
						);
						currentValue =
							found != null
								? `${found.group}:${found.id}`
								: `process-loopback:process:${source.targetProcessId}:${source.targetProcessName ?? ''}`;
						currentLabel = found?.name ?? source.targetProcessName ?? `PID ${source.targetProcessId}`;
					} else if (source?.deviceId != null && source.deviceId !== '') {
						// Canonical group, same as capture opening: a
						// legacy group-less 'wasapi-loopback' render
						// selection displays under ② even before the
						// enumeration lists it, and a capture-endpoint
						// loopback name displays under ①.
						const group = canonicalAudioShareOutputKind({
							group: source.inputGroup,
							inputKind: source.inputKind,
							targetProcessId: source.targetProcessId,
							name: source.name,
							deviceName: source.deviceName,
						}).group;
						const found =
							inputs.find(
								(input) => input.id === source.deviceId && input.group === group,
							) ?? inputs.find((input) => input.id === source.deviceId);
						currentValue = `${group}:${source.deviceId}`;
						currentLabel = found?.name ?? source.deviceName ?? source.deviceId;
					}
					const currentInList = inputs.some(
						(input) => `${input.group}:${input.id}` === currentValue,
					);
					// The selected input's note is informational
					// (what it is / ASIO blind spot); only an
					// unsupported selection warns. Warning on the
					// note lit the ! badge in the normal state.
					const selectedInput = inputs.find(
						(input) => `${input.group}:${input.id}` === currentValue,
					);
					ioInputNote = selectedInputWarning(selectedInput) ?? undefined;
					ioInputSelector = shareInputsError != null && inputs.length === 0 ? undefined : (
						<>
							<select
								className={styles.miniSelect}
								aria-label={`${name} 入力選択（入力デバイス／出力デバイスのループバック／アプリ出力）`}
								title="入力: ①入力デバイス ②出力デバイスのループバック ③アプリ出力。②③はWASAPI共有モードのみでASIO排他出力は聞こえません。ASIO排他出力は①入力デバイス（IFループバック）を選択してください。変更は即時保存・エンジンへ反映されます"
								value={currentValue}
								disabled={shareInputs == null || inputs.length === 0}
								onChange={(event) => {
									if (event.target.value === '') {
										// Back to unassigned: silent, no default
										// endpoint is captured.
										edit((draft) => {
											const target = draft.sources.find(
												(candidate) => candidate.id === strip.sourceId,
											);
											if (target) {
												target.deviceId = null;
												target.inputKind = undefined;
												target.inputGroup = undefined;
												target.targetProcessId = null;
												target.targetProcessName = null;
												target.deviceName = null;
											}
										}, true);
										return;
									}
									const separator = event.target.value.indexOf(':');
									if (separator < 0) return;
									const group = event.target.value.slice(0, separator);
									const id = event.target.value.slice(separator + 1);
									const chosen = inputs.find(
										(input) => input.group === group && input.id === id,
									);
									if (chosen == null) return;
									edit((draft) => {
										const target = draft.sources.find(
											(candidate) => candidate.id === strip.sourceId,
										);
										if (target) {
											target.enabled = true;
											target.deviceId = chosen.group === 'process-loopback' ? null : chosen.id;
											target.inputKind = chosen.inputKind;
											target.inputGroup = chosen.group;
											target.targetProcessId = chosen.targetProcessId;
											target.targetProcessName = chosen.targetProcessName;
											target.deviceName = chosen.name;
										}
									}, true);
								}}
								data-flx="voice.mixer.strip.io-input-select"
							>
								<option value="" data-flx="voice.mixer.strip.io-input-option">
									{shareInputs == null ? '…' : '— 未割当'}
								</option>
								{currentValue !== '' && !currentInList && (
									<option value={currentValue} data-flx="voice.mixer.strip.io-input-option">
										現在: {currentLabel ?? currentValue}（一覧に未検出）
									</option>
								)}
								{SHARE_INPUT_GROUPS.map(([group, label]) => (
									<optgroup key={group} label={label} data-flx="voice.mixer.strip.io-input-group">
										{inputs
											.filter((input) => input.group === group)
											.map((input) => (
												<option
													key={`${input.group}:${input.id}`}
													value={`${input.group}:${input.id}`}
													data-flx="voice.mixer.strip.io-input-option"
												>
													{input.name}
													{input.hearsExclusiveAsio ? ' ★' : ''}
												</option>
											))}
									</optgroup>
								))}
							</select>
						</>
					);
				}
				return (
					<ChannelStrip
						key={strip.sourceId}
						{...view}
						name={name}
						typeLabel={typeLabel}
						kind={kind}
						dimmed={anySolo && !strip.solo && strip.soloSafe !== true}
						selected={!fixedOnly && selectedIds.has(strip.sourceId)}
						onSelectTrack={fixedOnly ? undefined : (additive) => selectTrack(strip.sourceId, additive)}
						onMuteGesture={fixedOnly ? undefined : (scope, muted) => gesture('muted', scope, muted)}
						onSoloGesture={fixedOnly ? undefined : (scope, solo) => gesture('solo', scope, solo)}
						inputPreamp={{
							percent: strip.preampPercent ?? 100,
							onChange: (preampPercent) => patchStrip({preampPercent}),
						}}
						inserts={pluginVisible ? inserts : []}
						insertNote={undefined}
						{...(pluginVisible
							? insertHandlers(chainSlots, chainDraftSlots, INSERT_CHAIN_CAPACITY)
							: {})}
						warnings={[
							...(pluginVisible ? chainFaultWarnings(chainSlots) : []),
							...(silenceSources.has(strip.sourceId)
								? ['無音です。入力を確認してください（ASIO排他出力はWASAPIループバックで取得できません）。']
								: []),
							...(routingVisible && ioInputNote != null ? [ioInputNote] : []),
							// Fixed send audible: Master-direct and
							// Bus-routed copies intentionally sum.
							...(routingVisible && isVoice && minimal != null && fixedSendAudible(minimal)
								? [`${minimal.bus.name}センド有効: Master直行と${minimal.bus.name}経由の音が重なります（センド初期は無音）`]
								: []),
							// Render-loopback self-capture feedback:
							// path + warning + effective cap; one-click
							// mute is this strip's M button. Assignment
							// is kept, saved gain untouched.
							...(routingVisible && !isVoice && minimal != null && additionalSelfCaptures(minimal)
								? [`フィードバック循環: 出力ループバック → ${name} → ${minimal.additionalOutput === 'bus' ? `${minimal.bus.name} → ` : ''}Master OUT → 自再生。割当は保持され実効ゲイン上限 ${FEEDBACK_LOOP_GAIN_CAP_DB}dB（外部VST3内部ゲイン含む・実測制限）。Mボタンでワンクリックミュート`]
								: []),
						]}
						showSends={routingVisible && isVoice}
						sends={routingVisible && isVoice ? sendsFor(strip.sourceId) : []}
						sendSlotCount={routingVisible && isVoice ? 1 : 0}
						sendDestinations={[]}
						{...(routingVisible && isVoice ? fixedSendHandlers : {})}
						ioInput={source == null ? strip.sourceId : `${source.name}（${source.kind}）`}
						ioInputSelector={routingVisible ? ioInputSelector : undefined}
						ioInputNote={undefined}
						ioOutputText={isVoice ? 'Master' : undefined}
						{...(routingVisible && !isVoice ? ioOutputHandlers(strip.sourceId) : {})}
						stateLines={[engineLine, sourceState]}
						inputEnabled={source?.enabled ?? true}
						inputEnabledLabel="In"
						onInputEnabledChange={
							source == null
								? undefined
								: (enabled) =>
										edit((draft) => {
											const target = draft.sources.find((candidate) => candidate.id === source.id);
											if (target) target.enabled = enabled;
										}, true)
						}
						pan={isVoice ? strip.pan : 0}
						onPanChange={isVoice ? (pan) => patchStrip({pan}) : undefined}
						dualPan={isVoice ? null : {left: strip.panLeft ?? -1, right: strip.panRight ?? 1, onChange: (side, pan) => patchStrip(side === 'left' ? {panLeft: pan} : {panRight: pan})}}
						gainDb={strip.gainDb}
						onGainChange={(gainDb) =>
							edit((draft) => {
								const target = draft.strips.find((candidate) => candidate.sourceId === strip.sourceId);
								if (target == null) return;
								target.gainDb = round1(clamp(gainDb, -60, 12));
							})
						}
						levelsDb={stripLevelsDb}
						meterFeed={stripMeterFeed}
						muted={strip.muted}
						onMuteChange={(muted) => patchStrip({muted}, true)}
						solo={strip.solo}
						onSoloChange={(solo) => patchStrip({solo}, true)}
						soloSafe={strip.soloSafe === true}
						onSoloSafeChange={fixedOnly ? undefined : (soloSafe) => patchStrip({soloSafe}, true)}
						{...monitorHandlers(strip.sourceId)}
						trackColor={strip.color ?? null}
						onTrackColorChange={(color) => patchStrip({color}, true)}
						inactive={!isVoice && strip.inactive === true}
						onInactiveChange={fixedOnly || isVoice ? undefined : (inactive) => patchStrip({inactive}, true)}
						onRename={
							source == null
								? undefined
								: (name) =>
										edit((draft) => {
											const target = draft.sources.find((candidate) => candidate.id === source.id);
											if (target) {
												target.name = name;
											}
										}, true)
						}
						frozen={pluginVisible && settings.mixerFrozenInsertEnabled != null}
						onToggleFreeze={pluginVisible ? toggleFreezeAll : undefined}
						onMoveTrack={undefined}
						onDragTrackStart={undefined}
						onDropTrack={undefined}
						dropTrackActive={false}
					/>
				);
			})}

			{routingVisible && profile.buses.map((bus) => {
				const patchBus = (patch: Partial<MixerBusLike>, immediate = false) =>
					edit((draft) => {
						const target = draft.buses.find((candidate) => candidate.id === bus.id);
						if (target) Object.assign(target, patch);
					}, immediate);
				// Every bus is generic stereo: own bus meter only,
				// no fixed-meaning fallback to voice/live levels.
				const busMeterFeed = (live: MixerLevels): Array<number | null> => {
					const entry = live.buses?.find((candidate) => candidate.busId === bus.id);
					return entry != null ? [entry.leftDb, entry.rightDb] : [null, null];
				};
				const busLevels: Array<number | null> =
					levels == null ? [null, null] : busMeterFeed(levels);
				// Bus inputs are exactly the fixed send and the
				// additional track when its output is Bus; shown
				// as a summary, edited on those strips only.
				const busInputNames: Array<string> = [];
				if (minimal != null && fixedSendAudible(minimal)) {
					busInputNames.push(`${minimal.fixedSource.name}センド`);
				}
				if (minimal?.additionalOutput === 'bus') busInputNames.push(minimal.additionalSource.name);
				const busChainSlots = bus.inserts ?? [];
				const busInserts: Array<MixerInsertSlot> = buildInsertSlots(
					busChainSlots.slice(0, INSERT_CHAIN_CAPACITY),
					busDraftSlots(bus.id),
				);
				while (busInserts.length < insertSlotDisplayCount(busChainSlots.length)) busInserts.push({label: '—', empty: true});
				return (
					<ChannelStrip
						key={bus.id}
						{...view}
						name={bus.name}
						typeLabel="Bus"
						kind="bus"
						dimmed={anySolo && !bus.solo && bus.soloSafe !== true}
						selected={selectedIds.has(bus.id)}
						onSelectTrack={(additive) => selectTrack(bus.id, additive)}
						onMuteGesture={(scope, muted) => gesture('muted', scope, muted)}
						onSoloGesture={(scope, solo) => gesture('solo', scope, solo)}
						inputPreamp={{
							percent: bus.preampPercent ?? 100,
							onChange: (preampPercent) => patchBus({preampPercent}),
						}}
						inserts={pluginVisible ? busInserts : []}
						{...(pluginVisible
							? insertHandlers(busChainSlots, busDraftSlots(bus.id), INSERT_CHAIN_CAPACITY)
							: {})}
						showSends={false}
						sends={[]}
						sendSlotCount={0}
						sendDestinations={[]}
						ioInput={STEREO_BUS_DISPLAY_NAME}
						ioInputTitle={`入力: ${STEREO_BUS_DISPLAY_NAME}（${busInputNames.length === 0 ? '送り元なし' : busInputNames.join(' + ')}）`}
						warnings={pluginVisible ? chainFaultWarnings(busChainSlots) : []}
						ioOutputText="Master"
						{...monitorHandlers(bus.id)}
						stateLines={[
							engineLine,
							bus.soloSafe === true ? 'Safe' : '—',
						]}
						pan={0}
					dualPan={{left: bus.panLeft ?? -1, right: bus.panRight ?? 1, onChange: (side, pan) => patchBus(side === 'left' ? {panLeft: pan} : {panRight: pan})}}
					levelsPostFader
						gainDb={bus.gainDb}
						onGainChange={(gainDb) => patchBus({gainDb})}
						levelsDb={busLevels}
						meterFeed={busMeterFeed}
						muted={bus.muted}
						onMuteChange={(muted) => patchBus({muted}, true)}
						solo={bus.solo}
						onSoloChange={(solo) => patchBus({solo}, true)}
						soloSafe={bus.soloSafe === true}
						onSoloSafeChange={(soloSafe) => patchBus({soloSafe}, true)}
						trackColor={bus.color ?? null}
						onTrackColorChange={(color) => patchBus({color}, true)}
						inactive={bus.inactive === true}
						onInactiveChange={(inactive) => patchBus({inactive}, true)}
						// Display name is unified to Bus1 (shared
						// frontend/backend notation); a rename control
						// would not change what is shown, so it is not
						// displayed. The saved bus name is preserved.
						onRename={undefined}
						frozen={pluginVisible && settings.mixerFrozenInsertEnabled != null}
						onToggleFreeze={pluginVisible ? toggleFreezeAll : undefined}
						onMoveTrack={undefined}
						onDragTrackStart={undefined}
						onDropTrack={undefined}
						dropTrackActive={false}
					/>
				);
			})}
			<ChannelStrip
				{...view}
				name="Master"
				typeLabel="Master"
				kind="master"
				dimmed={false}
				showSends={false}
				showInserts={false}
				showIo={false}
				meterOnly
				masterLatency={pluginVisible ? masterLatency : null}
				masterIoDetect={
					routingVisible
						? {
								loading: shareInputsLoading,
								counts:
									shareInputs == null
										? null
										: {
												inputs: shareInputs.filter((input) => input.group === 'capture').length,
												outputs: shareInputs.filter((input) => input.group === 'render-loopback').length,
												apps: shareInputs.filter((input) => input.group === 'process-loopback').length,
											},
								error: shareInputsError,
								onDetect: () => void loadShareInputs(),
							}
						: null
				}
				inserts={[]}
				sends={[]}
				sendSlotCount={0}
				sendDestinations={[]}
				ioInput="Master"
				ioOutputText="Master OUT"
				stateLines={[engineLine]}
				gainDb={0}
onGainChange={() => {}}
				levelsDb={levels == null ? [null, null] : [levels.masterLeftDb ?? levels.liveLeftDb, levels.masterRightDb ?? levels.liveRightDb]}
				meterFeed={(live) => [live.masterLeftDb ?? live.liveLeftDb, live.masterRightDb ?? live.liveRightDb]}
				levelsPostFader
				muted={false}
onMuteChange={() => {}}
soloSafe={false}
			/>
		</div>
	);
}
