// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mic device identity sync between the two ID namespaces:
 * - standard voice settings: browser MediaDeviceInfo.deviceId
 *   (opaque, origin-scoped hash) + label
 * - studio/WASAPI: endpoint id + friendly name
 *
 * The IDs can never be compared directly, so the only honest bridge
 * is the device NAME. A unique normalized-name match syncs the
 * other side; zero matches leave it alone; multiple matches are
 * ambiguous — never guess, surface a badge instead.
 */

import {reportMasterSendBlocked} from '../engine/StudioVoiceGate';
import {enumerateShareInputs} from './ShareInputsEnumeration';

export interface NamedDevice {
	id: string;
	name: string;
	/** Browser groupId: default/communications/physical rows of one endpoint share it. */
	groupId?: string;
}

export type MicNameMatch = {kind: 'unique'; device: NamedDevice} | {kind: 'none'} | {kind: 'ambiguous'; count: number};

/** Normalize a device label for cross-namespace comparison. */
export function normalizeDeviceName(name: string): string {
	let normalized = name
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\u200b-\u200d\ufeff]/gu, '')
		// Browser labels append a USB VID:PID suffix on some
		// platforms ("... (2a39:3fd9)"); the settings UI strips it
		// for display, so comparison must strip it too or the same
		// device shown in both places never matches.
		.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/u, '')
		.replace(/\s+/gu, ' ')
		.trim();
	// Browser labels often prefix the role: "Default - " /
	// "Communications - ", localized on Japanese Windows as
	// "既定 - " / "通信 - " (and the ADM wrapper "default (...)").
	// Strip repeatedly so stacked wrappers still resolve.
	for (let pass = 0; pass < 3; pass += 1) {
		const stripped = normalized
			.replace(/^(default|communications|既定のデバイス|既定|通信)\s*[-–—:]\s*/u, '')
			.replace(/^(default|既定のデバイス|既定)\s*\((.+)\)$/u, '$2')
			.trim();
		if (stripped === normalized) break;
		normalized = stripped;
	}
	return normalized;
}

/**
 * Same-endpoint name test across namespaces. Exact normalized
 * equality, or the asymmetric stem rule: one side is the bare
 * stem and the other side is that stem plus a trailing driver
 * parenthesis, and the stem still identifies a channel pair /
 * endpoint (contains a digit or is long enough).
 *
 * The rule must stay asymmetric. Dropping the parenthesis on
 * BOTH sides collapsed distinct devices into one whenever the
 * shared stem was long or numbered: "Microphone Array
 * (Realtek Audio)" vs "Microphone Array (USB Audio)",
 * "Babyface Pro (Analog 1+2)" vs "Babyface Pro (Analog 3+4)",
 * "Analog (1+2) (RME Babyface Pro)" vs the FS model. When both
 * sides carry a driver parenthesis and they differ, the names
 * are different devices — never guess (a false negative only
 * leaves the explicit no-send badge until both sides are
 * picked by hand).
 */
export function deviceNamesMatch(a: string, b: string): boolean {
	const left = normalizeDeviceName(a);
	const right = normalizeDeviceName(b);
	if (left === '' || right === '') return false;
	if (left === right) return true;
	const leftSplit = splitDriverSuffix(left);
	const rightSplit = splitDriverSuffix(right);
	if (leftSplit.suffix != null && rightSplit.suffix != null) return false;
	if (leftSplit.suffix == null && rightSplit.suffix == null) return false;
	const stem = leftSplit.suffix != null ? leftSplit.stem : rightSplit.stem;
	const bare = leftSplit.suffix != null ? right : left;
	return bare === stem && (/\d/u.test(stem) || stem.length >= 8);
}

/**
 * Split a trailing driver parenthesis ("... (RME Babyface
 * Pro)", "... (Realtek(R) Audio)") from its stem. A trailing
 * parenthesis without letters is part of the endpoint identity
 * — a channel pair "(1+2)" / "(3+4)" or a duplicate-instance
 * "(2)" — and is never stripped: "Analog (1+2)" is the bare
 * stem of "Analog (1+2) (RME Babyface Pro)", and stripping the
 * pair as well made that same-device pair fail to match.
 */
function splitDriverSuffix(normalized: string): {stem: string; suffix: string | null} {
	if (!normalized.endsWith(')')) return {stem: normalized, suffix: null};
	let depth = 0;
	for (let index = normalized.length - 1; index >= 0; index -= 1) {
		const char = normalized[index];
		if (char === ')') depth += 1;
		else if (char === '(') {
			depth -= 1;
			if (depth === 0) {
				const suffix = normalized.slice(index + 1, -1).trim();
				if (!/\p{L}/u.test(suffix)) return {stem: normalized, suffix: null};
				return {stem: normalized.slice(0, index).trim(), suffix};
			}
		}
	}
	return {stem: normalized, suffix: null};
}

const PSEUDO_DEVICE_IDS = new Set(['default', 'communications']);

/**
 * Collapse rows that are the same endpoint seen through
 * different roles: Chromium lists one Windows endpoint three
 * times (deviceId "default", "communications", and the physical
 * hash, often sharing one groupId). Counting those as three
 * same-name devices made every default-endpoint sync
 * "ambiguous" and left the mixer guard stuck in no-send even
 * though both sides showed the identical device. Prefer the
 * physical row; only when no physical row exists keep a single
 * pseudo row ("default" first). Distinct physical endpoints
 * with the same name stay ambiguous — never guess.
 */
function collapseSameEndpointRows(matches: Array<NamedDevice>): Array<NamedDevice> {
	const byId = new Map<string, NamedDevice>();
	for (const match of matches) {
		if (!byId.has(match.id)) byId.set(match.id, match);
	}
	const rows = [...byId.values()];
	const physical = rows.filter((row) => !PSEUDO_DEVICE_IDS.has(row.id));
	if (physical.length > 0) {
		const groups = new Set(physical.map((row) => row.groupId).filter((g) => g != null && g !== ''));
		if (
			physical.length > 1 &&
			groups.size === 1 &&
			physical.every((row) => row.groupId != null && row.groupId !== '')
		) {
			return [physical[0] as NamedDevice];
		}
		return physical;
	}
	const preferred = rows.find((row) => row.id === 'default') ?? rows[0];
	return preferred == null ? [] : [preferred];
}

export function matchDeviceByName(name: string, candidates: Array<NamedDevice>): MicNameMatch {
	const target = normalizeDeviceName(name);
	if (target === '') return {kind: 'none'};
	const exact = candidates.filter((candidate) => normalizeDeviceName(candidate.name) === target);
	const rawMatches =
		exact.length > 0 ? exact : candidates.filter((candidate) => deviceNamesMatch(candidate.name, name));
	const matches = collapseSameEndpointRows(rawMatches);
	if (matches.length === 0) return {kind: 'none'};
	if (matches.length > 1) return {kind: 'ambiguous', count: matches.length};
	return {kind: 'unique', device: matches[0] as NamedDevice};
}

/** Badge text for an ambiguous same-name situation (never guess). */
export function ambiguousMicBadge(name: string, count: number): string {
	return `同名マイクが${count}件（${name}）: 標準設定とWASAPI側を自動同期できません。両方で同じ機器を選んでください`;
}

interface StudioMicBridge {
	// listShareInputs is deliberately absent: enumeration is
	// owned by ShareInputsEnumeration, which checks for it
	// itself. This bridge is only the profile read/write side.
	getProfile(): Promise<unknown>;
	updateProfile?(patch: unknown): Promise<unknown>;
	saveProfile(profile: unknown): Promise<unknown>;
}

function studioMicBridge(): StudioMicBridge | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<StudioMicBridge>}).fluxerStudio;
		if (api != null && typeof api.getProfile === 'function') {
			return api as StudioMicBridge;
		}
	} catch {
		// Bridge access must never break device selection.
	}
	return null;
}

/**
 * Standard settings -> studio/WASAPI: match the chosen browser mic
 * label against WASAPI capture endpoints by name. Unique match
 * writes voiceFx.inputDeviceId + the voice source deviceId/
 * deviceName as a partial profile update; ambiguous/none changes
 * nothing and reports why (caller shows the badge).
 */
/**
 * Gate 1 fixed-track device resolution state. The standard
 * input-device setting is the source of truth; when it cannot be
 * matched uniquely to a WASAPI endpoint, the fixed track must
 * not silently send from the previously synced device. The
 * bridge lifecycle reads this and stays in explicit no-send
 * until the user picks a device that resolves.
 */
export interface StandardMicSyncState {
	readonly unresolved: boolean;
	readonly message: string | null;
}

let standardMicSyncState: StandardMicSyncState = {unresolved: false, message: null};
/**
 * Mixer-chosen fixed device whose standard-settings sync has
 * not (yet) succeeded. Set provisionally at the instant of the
 * explicit mixer selection — before the profile edit and before
 * any async enumeration — so a verification resolving in
 * between cannot silently revert the mixer selection to the old
 * standard device. While provisional, verification is blocked
 * (explicit no-send) and the in-flight sync owns resolution;
 * after a failed sync the guard stays non-provisional and
 * verification resolves only once the standard selection
 * matches the mixer-chosen device (or 'default' for a
 * none selection).
 */
let mixerSelectionGuard: {
	deviceId: string | null;
	name: string;
	generation: number;
	standardDeviceId: string | null;
	provisional: boolean;
	none: boolean;
} | null = null;

/**
 * Standard-chosen device whose studio sync has not (yet)
 * resolved. Set provisionally at the instant of the explicit
 * standard selection — before the settings write — so send
 * stops from the old device immediately and a mixer sync
 * started earlier cannot land afterwards (generation check).
 *
 * The guard is PERSISTENT, keyed by the explicit selection's
 * standard deviceId: verification failure, the provisional
 * watchdog and the verify timeout only demote it
 * (provisional: false), they never clear it. While it stands,
 * re-verification of that SAME selection id must resolve by
 * name or stay explicit no-send — the passive agreed-profile
 * fallback must not turn a failed explicit selection into a
 * silent send from the previously synced device on the next
 * periodic re-verify. It clears only when that selection
 * actually resolves (name resolution succeeds, including on a
 * later periodic re-verify once the name becomes resolvable),
 * or when a different explicit selection (standard or mixer)
 * replaces it. A null deviceId (selection noted without an
 * id) binds to the first standard id verification observes.
 */
let standardSelectionGuard: {generation: number; deviceId: string | null; provisional: boolean} | null = null;

/** Single-flight verification run for one selection generation
 * (declared here; verifyStandardMicSync below owns it). The
 * attempt id distinguishes successive runs of the SAME
 * generation: after a timeout releases the flight, a late
 * resolution of the timed-out attempt must not write state,
 * guards or the profile over the newer attempt (generation
 * alone cannot tell them apart). */
let verifyInFlight: {generation: number; attempt: number; promise: Promise<StandardMicSyncState>} | null = null;
let verifyAttemptSeq = 0;

/**
 * Hung-verification timeout. Verification awaits the browser
 * enumeration (10 s bound), the share-input enumeration
 * (20 s bound) and profile IPC, which has no bound of its
 * own: a hung getProfile/updateProfile used to poison
 * verifyInFlight forever, so every later verification of the
 * same generation joined the hung run and the watchdog's
 * re-run changed nothing. 30 s sits above the enumeration
 * bounds a legit cold verification can stack up; on expiry
 * the flight is released, provisional guards demote to the
 * explicit no-send state, and the next verification starts
 * fresh (recoverable by re-picking or any later reconcile).
 */
export const STANDARD_MIC_VERIFY_TIMEOUT_MS = 30_000;

/** Last standard inputDeviceId observed by sync/verify, used as
 * the mixer guard's supersede snapshot when the explicit
 * selection happens before any async read can run. */
let lastSeenStandardDeviceId: string | null = null;

/**
 * Selection generation: every explicit selection (mixer or
 * standard) starts a new generation. Async sync work captures
 * its generation and must not write state, the guard, or the
 * other side's selection after a newer selection superseded it
 * — a slow enumerate/list resolving late otherwise rewound the
 * user's newer choice.
 */
let syncGeneration = 0;
let lastVerifiedAtMs = 0;
let lastVerifiedDeviceId: string | null = null;
/**
 * Standard selection id of the last verification that actually
 * resolved (by name, or by the agreed-profile fallback on the
 * first passive verify). The passive fallback may only keep
 * an already-synced send while the current standard selection
 * id is UNCHANGED from this baseline: profile agreement alone
 * does not prove the selection did not change, so a changed
 * id (even one changed without an explicit-selection guard,
 * e.g. by another surface) must resolve by name or stay
 * explicit no-send, never fall back to the agreed old device.
 * Null until the first resolution in this process (i.e. right
 * after a restart): profile agreement alone proves nothing
 * then — the standard selection may have changed while the
 * app was closed, or the stored id may be stale while the
 * settings UI effectively shows the default route. The first
 * passive verify may only fall back when the persisted sync
 * proof (voiceFx.standardMicSync, written on every successful
 * name resolution) binds the CURRENT standard selection id to
 * the agreed studio device; otherwise it must resolve by
 * name or stay explicit no-send.
 */
let lastResolvedStandardDeviceId: string | null = null;

function beginSelectionGeneration(): number {
	syncGeneration += 1;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	return syncGeneration;
}

function isCurrentGeneration(generation: number): boolean {
	return generation === syncGeneration;
}

/**
 * Provisional-guard watchdog. A provisional guard is raised
 * synchronously at the explicit selection and is normally
 * resolved by the owning sync/verify within moments. If that
 * owner never runs (the caller's profile edit / settings write
 * threw before the sync call), throws unexpectedly, or hangs
 * (enumeration never settles), the provisional guard must not
 * block verification forever in a misleading "syncing" state:
 * after this bound it demotes to the non-provisional explicit
 * no-send guard with a recovery message, and verification
 * re-runs so an already-agreeing standard selection recovers
 * at once. Picking the same device on the standard side also
 * recovers at any time (noteStandardMicExplicitChange
 * supersedes the guard). A sync that was merely slow still
 * owns its generation and resolves the demoted guard when it
 * lands. 15 s sits above the browser-enumeration timeout
 * below; a verification still in flight at that point is
 * re-run once it settles or hits the verify timeout
 * (verifyAfterCurrentFlight), never merely rejoined.
 */
export const PROVISIONAL_GUARD_WATCHDOG_MS = 15_000;

let provisionalGuardWatchdog: ReturnType<typeof setTimeout> | null = null;

function armProvisionalGuardWatchdog(generation: number): void {
	if (provisionalGuardWatchdog != null) clearTimeout(provisionalGuardWatchdog);
	provisionalGuardWatchdog = setTimeout(() => {
		provisionalGuardWatchdog = null;
		expireProvisionalGuard(generation);
	}, PROVISIONAL_GUARD_WATCHDOG_MS);
	// A pending watchdog must not keep a headless/test process
	// alive on its own.
	(provisionalGuardWatchdog as {unref?: () => void}).unref?.();
}

function expireProvisionalGuard(generation: number): void {
	if (!isCurrentGeneration(generation)) return;
	if (mixerSelectionGuard?.generation === generation && mixerSelectionGuard.provisional) {
		// Demote, never clear: send stays explicitly stopped
		// until verification proves both sides agree, and the
		// message names the recovery instead of "syncing".
		mixerSelectionGuard.provisional = false;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: mixerSelectionGuard.none
				? '既定マイクへの同期が完了していません。送信は停止しています。標準設定でも既定を選んでください'
				: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」の同期が完了していません。送信は停止しています。標準設定でも同じ機器を選んでください`,
		});
		// If the standard side already agrees (the sync landed
		// but hung afterwards), verification recovers now;
		// otherwise it restates the explicit no-send reason.
		verifyAfterCurrentFlight(generation);
		return;
	}
	if (standardSelectionGuard?.generation === generation) {
		// Demote, never clear (same as the mixer guard): the
		// persistent guard keeps the agreed-profile fallback
		// from silently resolving the old device for this
		// selection id on a later periodic re-verify.
		standardSelectionGuard.provisional = false;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: '入力デバイスの同期が完了していません。送信は停止しています。入力デバイスを選び直してください',
		});
		// Verify was never called (the settings write threw
		// before it, or the caller dropped it): run it now so
		// the actual selection is proven either way. A verify
		// already in flight for this generation may be the
		// hung one: joining it would change nothing, so re-run
		// verification once that flight settles or times out
		// (the timeout releases verifyInFlight and demotes to
		// explicit no-send; the re-run is the recovery path
		// that does not require picking again).
		verifyAfterCurrentFlight(generation);
	}
}

/**
 * Caller-side failure of a mixer explicit selection: the
 * profile edit threw after beginMixerMicExplicitSelection /
 * beginMixerMicNoneExplicitSelection raised the provisional
 * guard and before the sync could run. Demote to the
 * non-provisional explicit no-send guard with the caller's
 * message instead of leaving "syncing" up forever. A stale
 * generation (a newer selection owns the state) is a no-op.
 */
export function failMixerMicExplicitSelection(generation: number, message: string): void {
	if (mixerSelectionGuard?.generation !== generation || !mixerSelectionGuard.provisional) return;
	mixerSelectionGuard.provisional = false;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	setStandardMicSyncState({unresolved: true, message});
}

/**
 * Caller-side failure of a standard explicit selection: the
 * settings write threw after noteStandardMicExplicitChange
 * raised the provisional guard. Demote (never clear) the
 * guard and keep explicit no-send with the caller's message:
 * the persistent guard blocks the agreed-profile fallback
 * for this selection id until a verification resolves the
 * actual selection by name or a different explicit selection
 * replaces it. A stale generation is a no-op.
 */
export function failStandardMicExplicitChange(generation: number, message: string): void {
	if (standardSelectionGuard?.generation !== generation) return;
	standardSelectionGuard.provisional = false;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	setStandardMicSyncState({unresolved: true, message});
}

/**
 * Standard-side explicit change: the user picked a device in
 * standard settings, so any older mixer guard is superseded.
 * Without this the guard blocked the standard choice forever
 * (explicit no-send) until the mixer device was re-picked.
 * Settings handlers call this BEFORE writing the new
 * inputDeviceId (the write can synchronously trigger bridge
 * reconciles) and before verify; verify also detects a changed
 * standard id on its own (below) for entry points that do not.
 * The provisional guard stops send from the old device at once
 * instead of leaving the previous resolved state in place
 * while verification enumerates.
 */
export function noteStandardMicExplicitChange(deviceId: string | null = null): number {
	const generation = beginSelectionGeneration();
	mixerSelectionGuard = null;
	standardSelectionGuard = {generation, deviceId, provisional: true};
	if (deviceId != null) lastSeenStandardDeviceId = deviceId;
	setStandardMicSyncState(
		{
			unresolved: true,
			message: '入力デバイスを同期しています。送信は停止しています。',
		},
		{forceReport: true},
	);
	armProvisionalGuardWatchdog(generation);
	return generation;
}

/**
 * Mixer-side explicit change, provisional guard half. The strip
 * selector calls this BEFORE its profile edit (the edit can
 * synchronously trigger bridge reconciles whose verification
 * would otherwise sync the old standard device back over the
 * new mixer choice) and passes the returned generation to
 * syncStudioMicToStandard, which owns resolution from there.
 */
export function beginMixerMicExplicitSelection(name: string, deviceId: string | null): number {
	const generation = beginSelectionGeneration();
	standardSelectionGuard = null;
	mixerSelectionGuard = {
		deviceId,
		name,
		generation,
		standardDeviceId: lastSeenStandardDeviceId,
		provisional: true,
		none: false,
	};
	setStandardMicSyncState(
		{
			unresolved: true,
			message: `ミキサーで選んだ入力「${name}」を同期しています。送信は停止しています。`,
		},
		{forceReport: true},
	);
	armProvisionalGuardWatchdog(generation);
	return generation;
}

/** Mixer "default/none" explicit change: same provisional
 * guard, resolved by syncStudioMicNoneToStandard. */
export function beginMixerMicNoneExplicitSelection(): number {
	const generation = beginSelectionGeneration();
	standardSelectionGuard = null;
	mixerSelectionGuard = {
		deviceId: null,
		name: '既定のマイク',
		generation,
		standardDeviceId: lastSeenStandardDeviceId,
		provisional: true,
		none: true,
	};
	setStandardMicSyncState(
		{
			unresolved: true,
			message: '既定のマイクへ同期しています。送信は停止しています。',
		},
		{forceReport: true},
	);
	armProvisionalGuardWatchdog(generation);
	return generation;
}

export function getMixerSelectionGuard(): {
	deviceId: string | null;
	name: string;
	provisional: boolean;
} | null {
	return mixerSelectionGuard;
}

export function getStandardSelectionGuard(): {deviceId: string | null; provisional: boolean} | null {
	return standardSelectionGuard;
}
const standardMicSyncListeners = new Set<(state: StandardMicSyncState) => void>();

export function getStandardMicSyncState(): StandardMicSyncState {
	return standardMicSyncState;
}

export function onStandardMicSyncChange(listener: (state: StandardMicSyncState) => void): () => void {
	standardMicSyncListeners.add(listener);
	return () => standardMicSyncListeners.delete(listener);
}

/**
 * While unresolved, re-verify periodically from the state
 * owner itself — not from a call participant or the Discord
 * mode screen. A Discord-only send with the mode closed must
 * both stay Master-blocked (report below) and resume by
 * itself once the selection resolves; neither may depend on
 * a mounted surface. Verification is single-flight, and the
 * timer stops on resolution. No bridge (web) = no timer:
 * verification there can only restate the unresolved state.
 */
export const STANDARD_MIC_UNRESOLVED_REVERIFY_MS = 5_000;
let unresolvedReverifyTimer: ReturnType<typeof setInterval> | null = null;
function syncUnresolvedReverifyTimer(): void {
	if (standardMicSyncState.unresolved && studioMicBridge() != null) {
		if (unresolvedReverifyTimer != null) return;
		unresolvedReverifyTimer = setInterval(() => {
			if (!standardMicSyncState.unresolved) {
				syncUnresolvedReverifyTimer();
				return;
			}
			void verifyStandardMicSync().catch(() => undefined);
		}, STANDARD_MIC_UNRESOLVED_REVERIFY_MS);
		(unresolvedReverifyTimer as {unref?: () => void}).unref?.();
		return;
	}
	if (unresolvedReverifyTimer != null) {
		clearInterval(unresolvedReverifyTimer);
		unresolvedReverifyTimer = null;
	}
}

let standardMicSyncReported = false;
// Counter evidence for the report hop: how many states were
// reported to the gate owner, how many identical restatements
// dedup swallowed, and how many explicit-selection guards
// forced a report past dedup. A guard that raises unresolved
// must reach main/engine even when the visible state text is
// unchanged (same message as the previous unresolved state):
// the generation changed, the bridge/main may have restarted
// since the last report, and deduping on message text alone
// left the new explicit selection with no Master block report
// at all.
const standardMicSyncReportCounters = {reports: 0, deduped: 0, forcedReports: 0};
export function getStandardMicSyncReportCounters(): Readonly<typeof standardMicSyncReportCounters> {
	return {...standardMicSyncReportCounters};
}
function setStandardMicSyncState(next: StandardMicSyncState, options?: {forceReport?: boolean}): void {
	// First state in this page lifetime always reports, even
	// when it equals the initial resolved value: after a
	// reload main may still hold masterSendBlocked=true, and
	// deduping the first resolved state would leave the
	// preserved block stuck with no owner report to clear it.
	if (
		!options?.forceReport &&
		standardMicSyncReported &&
		standardMicSyncState.unresolved === next.unresolved &&
		standardMicSyncState.message === next.message
	) {
		standardMicSyncReportCounters.deduped += 1;
		return;
	}
	if (options?.forceReport) standardMicSyncReportCounters.forcedReports += 1;
	standardMicSyncReportCounters.reports += 1;
	standardMicSyncReported = true;
	standardMicSyncState = next;
	// Screen-independent Master no-send: every unresolved
	// transition (explicit-selection guards raise unresolved
	// synchronously) gates the Master OUT portion of Fluxer
	// and Discord sending in the engine until resolution.
	// Direct audio share is not gated by this report.
	reportMasterSendBlocked(next.unresolved, options?.forceReport ? {force: true} : undefined);
	syncUnresolvedReverifyTimer();
	for (const listener of [...standardMicSyncListeners]) {
		try {
			listener(next);
		} catch {
			// Listener failure must not break device selection.
		}
	}
}

export function unresolvedMicBadge(label: string, match: MicNameMatch): string {
	return match.kind === 'ambiguous'
		? ambiguousMicBadge(label, match.count)
		: `標準入力デバイス「${label}」に対応するWASAPI入力が見つかりません。送信は停止しています。入力デバイスを選び直してください`;
}

/** Enumeration outright failure. The detail itself is
 * displayed exactly once, by the Master I/O detect line (the
 * enumeration display owner); sync/verify messages must not
 * repeat it on the mic-sync badge / editor note / settings
 * surfaces as well, so callers recognize this marker and
 * report only the explicit no-send consequence. */
class ShareInputsEnumerationFailure extends Error {}

function enumerationFailureMessage(context: string): string {
	return `${context}（入力一覧の取得失敗。詳細はミキサーのMaster I/O検出を確認してください）。送信は停止しています。`;
}

async function listWasapiCaptureDevices(): Promise<Array<NamedDevice>> {
	// Enumeration is owned by ShareInputsEnumeration: concurrent
	// strip/share/sync callers share one listShareInputs call and
	// one normalized error instead of enumerating (and failing)
	// independently per surface.
	const {raw, error} = await enumerateShareInputs();
	const capture = Array.isArray(raw?.capture) ? (raw.capture as Array<Record<string, unknown>>) : [];
	const devices = capture
		.filter((entry) => typeof entry.id === 'string' && typeof entry.name === 'string')
		.map((entry) => ({id: entry.id as string, name: entry.name as string}));
	if (devices.length === 0 && error != null) throw new ShareInputsEnumerationFailure(error);
	return devices;
}

/** Browser audioinput enumeration, single-flight: verification
 * and mixer->standard sync resolving at the same time share one
 * enumerateDevices call instead of racing two. A hung
 * enumerateDevices times out instead of poisoning the single
 * flight (and every later sync) forever; its late result is
 * discarded and cannot clear a newer flight. */
export const BROWSER_ENUMERATION_TIMEOUT_MS = 10_000;

let browserEnumerationInFlight: Promise<Array<NamedDevice>> | null = null;

function enumerateBrowserAudioInputs(): Promise<Array<NamedDevice>> {
	if (browserEnumerationInFlight != null) return browserEnumerationInFlight;
	const promise = (async () => {
		let timeout: ReturnType<typeof setTimeout> | null = null;
		try {
			const devices = await Promise.race([
				navigator.mediaDevices.enumerateDevices(),
				new Promise<never>((_resolve, reject) => {
					timeout = setTimeout(() => {
						reject(
							new Error(
								`標準入力デバイス一覧の取得が${Math.round(BROWSER_ENUMERATION_TIMEOUT_MS / 1000)}秒でタイムアウトしました`,
							),
						);
					}, BROWSER_ENUMERATION_TIMEOUT_MS);
					(timeout as {unref?: () => void}).unref?.();
				}),
			]);
			return devices
				.filter((device) => device.kind === 'audioinput')
				.map((device) => ({id: device.deviceId, name: device.label, groupId: device.groupId}));
		} finally {
			if (timeout != null) clearTimeout(timeout);
		}
	})();
	browserEnumerationInFlight = promise;
	// Release the flight from outside the IIFE: clearing it in
	// the IIFE's own finally referenced `promise` before its
	// initialization completed when enumerateDevices threw
	// synchronously, leaving a rejected flight in the slot
	// that every later sync joined forever.
	void promise
		.finally(() => {
			if (browserEnumerationInFlight === promise) browserEnumerationInFlight = null;
		})
		.catch(() => undefined);
	return promise;
}

/** True while async sync work may still write state/profile:
 * its selection generation is current and, when it runs as
 * part of a verification, that verify attempt has not timed
 * out or been superseded by a newer attempt. */
function isSyncWorkCurrent(generation: number, verifyAttempt?: number): boolean {
	if (!isCurrentGeneration(generation)) return false;
	return verifyAttempt == null || verifyInFlight?.attempt === verifyAttempt;
}

/**
 * Persisted proof that one standard selection id was resolved
 * by name to one studio (WASAPI) device. Written into the
 * studio profile (voiceFx.standardMicSync) on every successful
 * name resolution, in the same profile write that syncs the
 * device, so it survives restarts atomically with the agreed
 * device it describes. groupId is the browser group of the
 * row whose label resolved — for the pseudo selections
 * ('default' / 'communications') it is the only identity of
 * the route's current endpoint, so a restart fallback for
 * those selections additionally requires the enumerated
 * route row to still carry the same group.
 *
 * groupId may be null when the browser row carried no group
 * at name-resolution time. That is a WEAK proof: it still
 * binds a physical selection id to the studio device (the
 * id itself is the endpoint identity), but for the pseudo
 * selections it cannot prove the route still points at the
 * same endpoint after a restart, so the restart fallback
 * refuses it (explicit no-send until the label resolves by
 * name again). A later name resolution that observes a
 * group upgrades it; a name resolution that observes NO
 * group must never downgrade an existing group-bearing
 * proof for the same selection + device (see
 * syncStandardMicToStudio) — that would destroy exactly
 * the restart identity the proof exists to carry, and a
 * failed downgrade write would tombstone a proof that was
 * never disproven.
 *
 * A proof may only be written when the selected id itself was
 * in the browser enumeration and its own label resolved. A
 * stale stored id (absent from the enumeration, effective
 * display = the default route) resolving the effective
 * route's label proves the ROUTE's device, not the stale
 * id's: binding the stale id to that device contaminated the
 * proof, and a later enumeration failure / empty label /
 * reconnect of the stale device then fell back to the old
 * route device under the stale selection. Stale-effective
 * resolution therefore clears the proof (and establishes no
 * in-session baseline for the stale id); sending continues
 * only while each verification can name-resolve the
 * effective route again.
 */
export interface StandardMicSyncProof {
	standardDeviceId: string;
	studioDeviceId: string;
	groupId: string | null;
}

function parseStandardMicSyncProof(value: unknown): StandardMicSyncProof | null {
	if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const standardDeviceId =
		typeof record.standardDeviceId === 'string' && record.standardDeviceId !== ''
			? record.standardDeviceId
			: null;
	const studioDeviceId =
		typeof record.studioDeviceId === 'string' && record.studioDeviceId !== '' ? record.studioDeviceId : null;
	if (standardDeviceId == null || studioDeviceId == null) return null;
	return {
		standardDeviceId,
		studioDeviceId,
		groupId: typeof record.groupId === 'string' && record.groupId !== '' ? record.groupId : null,
	};
}

function standardMicSyncProofEqual(a: StandardMicSyncProof | null, b: StandardMicSyncProof | null): boolean {
	if (a == null || b == null) return a === b;
	return (
		a.standardDeviceId === b.standardDeviceId && a.studioDeviceId === b.studioDeviceId && a.groupId === b.groupId
	);
}

/**
 * Tombstones for disproven sync proofs, keyed by the standard
 * selection id the proof bound. Purging a disproven proof is a
 * profile write, and that write can fail (IPC / disk / revision
 * conflict): the old proof then survives in the profile, and a
 * later verification whose enumeration fails or whose labels
 * are empty would find it again and fall back to sending from
 * the old device — the exact send the disproof just refused.
 * The tombstone is recorded at disproof time, BEFORE the purge
 * write is attempted, and resolveFromAgreedProfile refuses any
 * fallback for a tombstoned selection id, so the disproven
 * proof can never authorize a send again in this process,
 * whether or not the purge landed. Keying by selection id
 * (not the exact proof triple) also covers a purge whose
 * profile READ failed, where the proof's contents are unknown:
 * the single proof slot can only hold the disproven binding
 * for that id, and the only way a new binding for the id is
 * written is name resolution, which clears the tombstone when
 * the new proof is actually written (see
 * syncStandardMicToStudio). An explicit re-pick that resolves
 * by name therefore recovers; until then the state stays
 * explicit no-send — never a raw-mic bypass.
 *
 * Persistence: the tombstone is mirrored to localStorage, an
 * independent channel from the profile write that just failed
 * (the same best-effort marker pattern as
 * FixedInputVolume's pending migration), so the disproof also
 * survives a restart on this install: after a restart, an
 * enumeration failure cannot resurrect the unpurged proof
 * before any verification re-observes the contradiction. A
 * tombstone stored in the profile itself could not do this —
 * it would travel the same write channel whose failure made
 * the tombstone necessary. The mirror is best-effort: if
 * localStorage is unavailable or the portable folder moves to
 * another install, the in-memory tombstone still holds for
 * the session, and after a restart the first verification
 * that can enumerate re-disproves the stale / group-
 * contradicting proof and re-records the tombstone before
 * any fallback (only a restart whose first verifications
 * cannot enumerate at all, with no localStorage mirror,
 * could still fall back on the unpurged proof).
 *
 * Pending proof checks cover the observations that cannot yet
 * be judged against the stored proof because the profile read
 * failed or hung (verify timeout) at observation time: the
 * enumerated group of the selected row, and the WASAPI device
 * a unique name match just proved. Recording only a full
 * tombstone there would block a still-legitimate proof until
 * labels become readable; recording nothing let the next
 * enumeration-failure verification resurrect the disproven
 * proof (or the old agreed device) because the contradiction
 * was never re-observed. A pending check is mirrored like a
 * tombstone and judged at the next fallback that can read the
 * profile: a proof contradicting it upgrades to a full
 * tombstone and refuses, a proof consistent with it clears
 * the check and the fallback proceeds.
 *
 * Mirror integrity: loading merges the mirror into memory and
 * re-persists whenever the mirror disagrees with memory, so a
 * transient mirror write failure (record or clear) heals on
 * the next access instead of silently dropping a tombstone —
 * or resurrecting a legitimately cleared one from a stale
 * mirror entry (session-cleared ids are never re-added from
 * the mirror in this process). Tombstones are not evicted by
 * count: the single proof slot can still hold the oldest
 * disproven binding after any number of later disproofs for
 * other ids, and evicting it resurrected exactly that proof
 * when the selection returned to its id.
 */
const PROOF_TOMBSTONE_STORAGE_KEY = 'fluxer-standard-mic-sync-proof-tombstones-v1';
const disprovenProofTombstones = new Set<string>();
/** Observations awaiting judgement against the stored proof
 * (see the pending-check paragraph above), keyed by selection
 * id. groupId: enumerated group of the selected row when the
 * purge could not read the proof. provenDeviceId: WASAPI
 * device a unique name match proved before the profile
 * read/write that would replace the proof. */
interface PendingProofCheck {
	groupId?: string;
	provenDeviceId?: string;
}
const pendingProofChecks = new Map<string, PendingProofCheck>();
/** Ids whose tombstone a fresh proof legitimately cleared in
 * this process: a stale mirror entry (the clear's mirror
 * write failed) must not resurrect the tombstone on the next
 * load. A later disproof re-records the tombstone explicitly
 * and removes the id here. */
const sessionClearedProofTombstones = new Set<string>();

function proofTombstoneStorage(): {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
} | null {
	try {
		const storage = (window as {localStorage?: unknown}).localStorage;
		if (
			storage != null &&
			typeof (storage as {getItem?: unknown}).getItem === 'function' &&
			typeof (storage as {setItem?: unknown}).setItem === 'function' &&
			typeof (storage as {removeItem?: unknown}).removeItem === 'function'
		) {
			return storage as ReturnType<typeof proofTombstoneStorage>;
		}
	} catch {
		// No window / storage denied: in-memory tombstone only.
	}
	return null;
}

type ProofTombstoneMirrorEntry = string | {id: string; groupId?: string; provenDeviceId?: string};

function proofTombstoneMirrorEntries(): Array<ProofTombstoneMirrorEntry> {
	const entries: Array<ProofTombstoneMirrorEntry> = [...disprovenProofTombstones].sort();
	for (const id of [...pendingProofChecks.keys()].sort()) {
		if (disprovenProofTombstones.has(id)) continue;
		const check = pendingProofChecks.get(id) as PendingProofCheck;
		entries.push({
			id,
			...(check.groupId != null ? {groupId: check.groupId} : {}),
			...(check.provenDeviceId != null ? {provenDeviceId: check.provenDeviceId} : {}),
		});
	}
	return entries;
}

function persistProofTombstones(): void {
	const storage = proofTombstoneStorage();
	if (storage == null) return;
	try {
		const entries = proofTombstoneMirrorEntries();
		if (entries.length === 0) {
			storage.removeItem(PROOF_TOMBSTONE_STORAGE_KEY);
		} else {
			storage.setItem(PROOF_TOMBSTONE_STORAGE_KEY, JSON.stringify(entries));
		}
	} catch {
		// Best-effort mirror: the in-memory state still holds,
		// and loadProofTombstones retries the write whenever
		// the mirror disagrees with memory.
	}
}

/** Merge the persisted mirror into memory (restart recovery;
 * also picks up a tombstone recorded before a module reload),
 * then heal the mirror if it disagrees with memory: a record
 * whose mirror write failed is re-persisted, and a stale entry
 * for a session-cleared id is removed instead of resurrecting
 * the cleared tombstone. */
function loadProofTombstones(): void {
	const storage = proofTombstoneStorage();
	if (storage == null) return;
	let raw: string | null;
	try {
		raw = storage.getItem(PROOF_TOMBSTONE_STORAGE_KEY);
	} catch {
		return;
	}
	if (raw == null) {
		if (disprovenProofTombstones.size > 0 || pendingProofChecks.size > 0) persistProofTombstones();
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Corrupt mirror: memory still holds; overwrite it.
		persistProofTombstones();
		return;
	}
	if (!Array.isArray(parsed)) {
		persistProofTombstones();
		return;
	}
	const mirrorEntries: Array<ProofTombstoneMirrorEntry> = [];
	for (const entry of parsed) {
		if (typeof entry === 'string' && entry !== '') {
			mirrorEntries.push(entry);
			if (!sessionClearedProofTombstones.has(entry)) {
				disprovenProofTombstones.add(entry);
				pendingProofChecks.delete(entry);
			}
		} else if (entry != null && typeof entry === 'object' && !Array.isArray(entry)) {
			const record = entry as Record<string, unknown>;
			if (typeof record.id !== 'string' || record.id === '') continue;
			const check: PendingProofCheck = {
				...(typeof record.groupId === 'string' && record.groupId !== '' ? {groupId: record.groupId} : {}),
				...(typeof record.provenDeviceId === 'string' && record.provenDeviceId !== ''
					? {provenDeviceId: record.provenDeviceId}
					: {}),
			};
			if (check.groupId == null && check.provenDeviceId == null) continue;
			mirrorEntries.push({id: record.id, ...check});
			if (!disprovenProofTombstones.has(record.id)) {
				// Memory wins per field: a mirror entry may be
				// stale (its update write failed) and must not
				// revert a newer in-session observation.
				pendingProofChecks.set(record.id, {...check, ...pendingProofChecks.get(record.id)});
			}
		}
	}
	const canonical = (entries: Array<ProofTombstoneMirrorEntry>) =>
		JSON.stringify(
			[...entries].sort((a, b) => {
				const left = typeof a === 'string' ? a : a.id;
				const right = typeof b === 'string' ? b : b.id;
				return left < right ? -1 : left > right ? 1 : typeof a === 'string' ? -1 : 1;
			}),
		);
	if (canonical(mirrorEntries) !== canonical(proofTombstoneMirrorEntries())) {
		persistProofTombstones();
	}
}

function recordDisprovenProofTombstone(standardDeviceId: string): void {
	loadProofTombstones();
	sessionClearedProofTombstones.delete(standardDeviceId);
	pendingProofChecks.delete(standardDeviceId);
	disprovenProofTombstones.add(standardDeviceId);
	persistProofTombstones();
}

/** Record an observation that must be judged against the
 * stored proof at the next fallback that can read it (the
 * profile read failed or hung when it was observed). A full
 * tombstone already standing supersedes the check. */
function recordPendingProofCheck(standardDeviceId: string, check: PendingProofCheck): void {
	loadProofTombstones();
	if (disprovenProofTombstones.has(standardDeviceId)) return;
	pendingProofChecks.set(standardDeviceId, {...pendingProofChecks.get(standardDeviceId), ...check});
	persistProofTombstones();
}

function pendingProofCheck(standardDeviceId: string): PendingProofCheck | null {
	loadProofTombstones();
	return pendingProofChecks.get(standardDeviceId) ?? null;
}

function clearPendingProofCheck(standardDeviceId: string, field?: keyof PendingProofCheck): void {
	loadProofTombstones();
	const check = pendingProofChecks.get(standardDeviceId);
	if (check == null) return;
	if (field == null) {
		pendingProofChecks.delete(standardDeviceId);
	} else {
		delete check[field];
		if (check.groupId == null && check.provenDeviceId == null) pendingProofChecks.delete(standardDeviceId);
	}
	persistProofTombstones();
}

/** A name resolution just wrote (or re-proved, already stored)
 * a fresh proof for this selection id: the disproof no longer
 * applies to the binding now in the profile. This and the
 * fresh-proof write are the only tombstone releases. */
function clearDisprovenProofTombstone(standardDeviceId: string): void {
	loadProofTombstones();
	disprovenProofTombstones.delete(standardDeviceId);
	pendingProofChecks.delete(standardDeviceId);
	sessionClearedProofTombstones.add(standardDeviceId);
	persistProofTombstones();
}

function isProofTombstoned(standardDeviceId: string): boolean {
	loadProofTombstones();
	return disprovenProofTombstones.has(standardDeviceId);
}

/**
 * The fixed device both profile records already agree on
 * (voice-mic source deviceId === voiceFx.inputDeviceId) plus
 * its persisted sync proof, or null. Agreement is the last
 * successfully synced truth, but it only proves the profile
 * is self-consistent — NOT that the standard selection is
 * unchanged — so resolveFromAgreedProfile additionally
 * requires an unchanged selection id (in-session baseline or
 * persisted proof after a restart) and no standing
 * explicit-selection guard.
 */
async function agreedProfileState(
	api: StudioMicBridge,
): Promise<{deviceId: string; proof: StandardMicSyncProof | null} | null> {
	try {
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		const profile = ((raw as {profile?: unknown}).profile ?? raw) as Record<string, unknown>;
		const sources = Array.isArray(profile.sources) ? profile.sources : [];
		const fixed = sources.find((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic';
		}) as Record<string, unknown> | undefined;
		const voiceFx = (profile.voiceFx as Record<string, unknown> | undefined) ?? {};
		const sourceId = typeof fixed?.deviceId === 'string' && fixed.deviceId !== '' ? fixed.deviceId : null;
		const fxId = typeof voiceFx.inputDeviceId === 'string' && voiceFx.inputDeviceId !== '' ? voiceFx.inputDeviceId : null;
		if (sourceId == null || sourceId !== fxId) return null;
		return {deviceId: sourceId, proof: parseStandardMicSyncProof(voiceFx.standardMicSync)};
	} catch {
		return null;
	}
}

/**
 * Purge a persisted proof that the current enumeration has
 * just disproven for the selected id: the id is absent
 * (stale; effective display is the default route) or its
 * enumerated group contradicts the proof's group. Such a
 * proof — written by an older build binding a stale id to
 * the effective route's device, or left behind by a device
 * change — must not survive to a later verification whose
 * enumeration fails or whose labels are empty, where it
 * would authorize sending from the old device. Clearing is
 * best-effort for the current verification (which already
 * refuses the fallback and either name-resolves the
 * effective route, rewriting the proof as null, or stays
 * explicit no-send); a failed purge is retried by the next
 * verification that observes the contradiction. The
 * tombstone recorded before the write attempt is what makes
 * a FAILED purge safe meanwhile: the surviving proof is
 * never again a fallback basis (see
 * recordDisprovenProofTombstone).
 */
async function purgeDisprovenStandardMicSyncProof(
	api: StudioMicBridge,
	selectedId: string,
	/** Enumerated group of the selected row, or null when the
	 * selected id itself is absent from the enumeration. */
	selectedGroupId: string | null,
	generation: number,
	verifyAttempt?: number,
): Promise<'disproven' | 'stands' | 'unknown'> {
	try {
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		// Superseded while reading: the snapshot may predate a
		// newer re-proof, so it cannot judge the current proof.
		// 'unknown' leaves a pending check the next fallback
		// judges against the proof actually in the profile.
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return 'unknown';
		const profile = ((raw as {profile?: unknown}).profile ?? raw) as Record<string, unknown>;
		const voiceFx = (profile.voiceFx as Record<string, unknown> | undefined) ?? {};
		const proof = parseStandardMicSyncProof(voiceFx.standardMicSync);
		if (proof == null || proof.standardDeviceId !== selectedId) return 'stands';
		// Present row whose group does not contradict the
		// proof: the proof still stands, leave it alone.
		if (selectedGroupId != null && (proof.groupId == null || proof.groupId === selectedGroupId)) return 'stands';
		// Disproven: tombstone BEFORE attempting the clearing
		// write, so a failed purge cannot leave this proof
		// usable by a later enumeration-failure / empty-label
		// fallback. Report the disproof either way, so the
		// caller refuses the fallback and drops any
		// in-session baseline for this selection.
		recordDisprovenProofTombstone(selectedId);
		try {
			if (typeof api.updateProfile === 'function') {
				await api.updateProfile({
					patch: {voiceFx: {standardMicSync: null}},
					baseRevision: profile.revision ?? 0,
				});
			} else {
				await api.saveProfile({
					...profile,
					voiceFx: {...voiceFx, standardMicSync: null},
				});
			}
		} catch {
			// Best-effort clearing: see above.
		}
		return 'disproven';
	} catch {
		// Profile read failed: whether a disproven proof is
		// sitting in the profile is unknown here. The caller
		// records a pending proof check (group observation)
		// judged at the next fallback that can read the
		// profile, so a proof this read could not see cannot
		// authorize a later enumeration-failure fallback
		// either — and a still-legitimate proof is not
		// tombstoned by a transient read failure alone.
		return 'unknown';
	}
}

/**
 * Passive-verification fallback: keep the already-synced
 * fixed device. Returns true when the state was resolved
 * this way. ALL of these must hold — profile agreement alone
 * never suffices:
 * - No mixer selection guard stands. The agreed device is
 *   the profile (mixer) side; it does not prove the standard
 *   side agrees, so a failed mixer selection must not
 *   resolve while the standard selection may still differ.
 * - No standard selection guard stands for this selection
 *   id (same-id condition: a guard for a different id was
 *   superseded by the current selection; a null guard id
 *   binds to the current id). A failed explicit selection
 *   therefore stays explicit no-send across periodic
 *   re-verifies until it resolves by name or is replaced.
 * - The standard selection id is known and either unchanged
 *   from the last resolved verification in this process, or
 *   (first verify after a restart, when no in-memory baseline
 *   exists) bound to the agreed studio device by the
 *   persisted sync proof. A changed id — with or without an
 *   explicit guard, including one changed while the app was
 *   closed — must resolve by name or stay explicit no-send;
 *   a legacy profile without a proof likewise resolves by
 *   name first (which writes the proof) instead of sending
 *   from an unproven agreed device.
 * - The enumerated browser inputs, when known, still contain
 *   the selected id itself. A stale stored id whose effective
 *   display falls back to the default route must not keep
 *   sending from the previously agreed device.
 * - For a pseudo selection ('default' / 'communications')
 *   after a restart, the enumerated route row must still
 *   carry the proof's groupId: the route may have been
 *   repointed at another endpoint while the app was closed,
 *   and the selection id alone cannot tell. Without an
 *   enumeration the route identity is unproven, so no
 *   restart fallback for pseudo selections. For any
 *   selection, an enumerated row whose groupId contradicts
 *   the proof's groupId disproves the proof (the id now
 *   denotes a different endpoint, e.g. a stale id whose
 *   device reconnected after the proof was contaminated
 *   with the default route's group): no fallback.
 * - Name resolution has not already proven a different
 *   WASAPI device (provenDeviceId): a profile-write failure
 *   after a unique match must not fall back to the old
 *   agreed device the name just disproved.
 * - No tombstone stands for this selection id: a proof once
 *   disproven (stale id / group contradiction) whose purge
 *   write failed must never authorize this fallback again,
 *   however the current verification failed to enumerate.
 *   Only a fresh proof written by name resolution clears it.
 */
async function resolveFromAgreedProfile(
	api: StudioMicBridge,
	generation: number,
	verifyAttempt?: number,
	options?: {
		capture?: Array<NamedDevice>;
		selectedId?: string | null;
		provenDeviceId?: string | null;
		/** Browser group of the selected row, when enumerated. */
		selectedGroupId?: string | null;
		/** Whether the selected id itself was in the browser
		 * enumeration; null/undefined = enumeration unknown. */
		selectionPresent?: boolean | null;
	},
): Promise<boolean> {
	if (mixerSelectionGuard != null) return false;
	const selectedId = options?.selectedId ?? null;
	if (selectedId == null) return false;
	if (
		standardSelectionGuard != null &&
		(standardSelectionGuard.deviceId == null || standardSelectionGuard.deviceId === selectedId)
	) {
		return false;
	}
	if (lastResolvedStandardDeviceId != null && selectedId !== lastResolvedStandardDeviceId) return false;
	// Stale stored id: the settings UI effectively shows the
	// default route, so the agreed device is not what the
	// screen shows. Never fall back, in-session or after a
	// restart; name resolution of the effective route (or a
	// re-pick) is the only way back to sending. Purge any
	// proof binding the stale id and drop the baseline, so
	// a later enumeration-failure verification cannot fall
	// back on either to the old device.
	if (options?.selectionPresent === false) {
		// Tombstone unconditionally (not only when the purge
		// could read the proof): absence disproves any proof
		// binding this id, and if the purge read or write
		// fails the surviving proof must still never
		// authorize a later fallback. A superseded attempt's
		// stale observation must not tombstone a selection a
		// newer explicit pick has since re-proven.
		if (isSyncWorkCurrent(generation, verifyAttempt)) recordDisprovenProofTombstone(selectedId);
		await purgeDisprovenStandardMicSyncProof(api, selectedId, null, generation, verifyAttempt);
		lastResolvedStandardDeviceId = null;
		return false;
	}
	// Group contradiction: purge the disproven proof and
	// drop the baseline before reading the agreed state, so
	// neither can authorize this or a later fallback. (Only
	// fallback paths pay this profile read; a readable-label
	// verification rewrites the proof by name resolution.)
	if (options?.selectedGroupId != null && options.selectedGroupId !== '') {
		// Record the group observation as a pending check
		// BEFORE the purge read: if that read fails or hangs
		// past the verify timeout, the next enumeration-
		// failure fallback must still judge the stored proof
		// against this group instead of resurrecting it.
		recordPendingProofCheck(selectedId, {groupId: options.selectedGroupId});
		const purge = await purgeDisprovenStandardMicSyncProof(
			api,
			selectedId,
			options.selectedGroupId,
			generation,
			verifyAttempt,
		);
		if (purge === 'disproven') {
			lastResolvedStandardDeviceId = null;
			return false;
		}
		if (purge === 'stands') clearPendingProofCheck(selectedId, 'groupId');
		// 'unknown': the pending check stays and is judged
		// against the agreed state read below; if that read
		// also fails it stays mirrored for the next fallback.
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return false;
	}
	// Standing tombstone: this selection's proof was already
	// disproven once and its purge may have failed, leaving
	// the old proof in the profile. Enumeration failure /
	// empty labels in THIS verification cannot re-prove it;
	// only name resolution writing a fresh proof clears the
	// tombstone. Explicit no-send until then.
	if (isProofTombstoned(selectedId)) return false;
	const agreedState = await agreedProfileState(api);
	if (agreedState == null || !isSyncWorkCurrent(generation, verifyAttempt)) return false;
	const agreed = agreedState.deviceId;
	const proof = agreedState.proof;
	const proofMatches =
		proof != null && proof.standardDeviceId === selectedId && proof.studioDeviceId === agreed;
	const inSessionBaseline = lastResolvedStandardDeviceId === selectedId;
	// Judge pending proof checks (observations whose profile
	// read failed or hung when they were made) against the
	// proof actually in the profile now. A contradicting
	// proof upgrades to a full tombstone; a consistent one
	// clears the check so a legitimate proof keeps the .39
	// empty-label / enumeration-failure send.
	const pending = pendingProofCheck(selectedId);
	if (pending?.groupId != null) {
		if (
			proof != null &&
			proof.standardDeviceId === selectedId &&
			proof.groupId != null &&
			proof.groupId !== pending.groupId
		) {
			recordDisprovenProofTombstone(selectedId);
			lastResolvedStandardDeviceId = null;
			return false;
		}
		clearPendingProofCheck(selectedId, 'groupId');
	}
	const effectiveProvenDeviceId = options?.provenDeviceId ?? pending?.provenDeviceId ?? null;
	if (pending?.provenDeviceId != null && agreed !== pending.provenDeviceId) {
		// Name resolution already proved a different device;
		// the agreed device (and a proof binding this
		// selection to it) is disproven, however this
		// verification failed to enumerate or read labels.
		if (proofMatches) recordDisprovenProofTombstone(selectedId);
		lastResolvedStandardDeviceId = null;
		return false;
	}
	if (pending?.provenDeviceId != null && agreed === pending.provenDeviceId && proofMatches) {
		clearPendingProofCheck(selectedId, 'provenDeviceId');
	}
	// A proof for this selection naming a different studio
	// device disproves the agreed device (the profile was
	// changed behind the sync's back): do not fall back even
	// with an in-session baseline.
	if (proof != null && proof.standardDeviceId === selectedId && proof.studioDeviceId !== agreed) {
		// Tombstone, not just refuse: a later profile reload
		// restoring the agreed device to the proof's device
		// must not resurrect this binding without a fresh
		// name-resolution proof.
		recordDisprovenProofTombstone(selectedId);
		lastResolvedStandardDeviceId = null;
		return false;
	}
	// Restart (no in-memory baseline): only the persisted
	// proof binding THIS selection id to THIS agreed device
	// may keep the send. Profile agreement alone — the old
	// first-verify behaviour — sent from the previous device
	// even when the selection had changed while closed.
	if (!inSessionBaseline && !proofMatches) return false;
	// Group contradiction disproves the proof for every
	// selection kind, not only pseudo routes: the enumerated
	// row for this id is a different endpoint than the one
	// the proof resolved (stale-id proof contaminated with
	// the default route's group, then the stale device
	// reconnected; or the id was reassigned). Falling back
	// would send from the proof's old device while the
	// screen shows this row's device.
	if (
		proof != null &&
		proof.standardDeviceId === selectedId &&
		proof.groupId != null &&
		options?.selectedGroupId != null &&
		options.selectedGroupId !== '' &&
		proof.groupId !== options.selectedGroupId
	) {
		// Reached when the purge above could not read the
		// profile (or this path never purged): tombstone and
		// drop the baseline here so the disproven proof —
		// purge still outstanding — cannot authorize a later
		// enumeration-failure fallback.
		recordDisprovenProofTombstone(selectedId);
		lastResolvedStandardDeviceId = null;
		return false;
	}
	if (PSEUDO_DEVICE_IDS.has(selectedId)) {
		const groupId = options?.selectedGroupId ?? null;
		if (!inSessionBaseline) {
			// The route's endpoint identity is its group; an
			// unenumerated or repointed route is unproven.
			if (options?.selectionPresent !== true || groupId == null || groupId === '' || proof?.groupId !== groupId) {
				return false;
			}
		} else if (
			groupId != null &&
			groupId !== '' &&
			proofMatches &&
			proof.groupId != null &&
			proof.groupId !== groupId
		) {
			// Route repointed during the session: the agreed
			// device is no longer what 'default' shows.
			return false;
		}
	}
	if (effectiveProvenDeviceId != null && agreed !== effectiveProvenDeviceId) {
		if (proofMatches) recordDisprovenProofTombstone(selectedId);
		lastResolvedStandardDeviceId = null;
		return false;
	}
	if (options?.capture != null && !options.capture.some((device) => device.id === agreed)) return false;
	// A guard for a different id was superseded by this
	// selection, which has now resolved; establish the
	// unchanged-selection baseline for later passive verifies.
	standardSelectionGuard = null;
	lastResolvedStandardDeviceId = selectedId;
	setStandardMicSyncState({unresolved: false, message: null});
	return true;
}

export async function syncStandardMicToStudio(
	label: string,
	generation: number = syncGeneration,
	verifyAttempt?: number,
	selectedId: string | null = null,
	selection?: {groupId?: string | null; present?: boolean | null},
): Promise<MicNameMatch | null> {
	const fallbackSelection = {
		selectedId,
		selectedGroupId: selection?.groupId ?? null,
		selectionPresent: selection?.present ?? null,
	};
	// WASAPI device the standard label uniquely proved, once
	// known: a later failure must not fall back to a different
	// agreed device (see resolveFromAgreedProfile).
	let provenDeviceId: string | null = null;
	// Stored proof for this selection that name resolution has
	// just disproven (it binds the selection to a different
	// device/group than the label proved): if replacing it
	// fails, the catch tombstones the selection so the
	// surviving old proof cannot authorize a later fallback.
	let disprovenStoredProof = false;
	const api = studioMicBridge();
	if (!isSyncWorkCurrent(generation, verifyAttempt)) return null;
	// A provisional mixer guard owns resolution: writing the
	// standard device into the profile now would revert the
	// explicit mixer selection that is still syncing.
	if (mixerSelectionGuard?.provisional === true) return null;
	if (api != null && (typeof label !== 'string' || label.trim() === '')) {
		// Empty browser label (permission not yet granted for
		// enumeration): a passive verification keeps the
		// already-synced fixed device instead of killing the
		// send. An explicit selection still fails explicitly.
		if (await resolveFromAgreedProfile(api, generation, verifyAttempt, fallbackSelection)) return null;
	}
	if (api == null || typeof label !== 'string' || label.trim() === '') {
		// Failure is never "resolved": explicit unresolved.
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message:
				api == null
					? '固定入力デバイスを同期できません（デスクトップブリッジ未接続）。送信は停止しています。'
					: '標準入力デバイス名を取得できません。送信は停止しています。入力デバイスを選び直してください',
		});
		return null;
	}
	try {
		const capture = await listWasapiCaptureDevices();
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return null;
		const match = matchDeviceByName(label, capture);
		if (match.kind !== 'unique') {
			// Passive verification only: the standard label did
			// not prove a different device (none/ambiguous), and
			// the profile already agrees on a device that is
			// present — keep sending from it. An explicit
			// standard change never takes this path.
			if (await resolveFromAgreedProfile(api, generation, verifyAttempt, {capture, ...fallbackSelection})) return match;
			setStandardMicSyncState({unresolved: true, message: unresolvedMicBadge(label, match)});
			return match;
		}
		provenDeviceId = match.device.id;
		// Record the name proof as a pending check BEFORE the
		// profile read/write that replaces the stored proof:
		// if that read/write fails or hangs past the verify
		// timeout, a later enumeration-failure fallback must
		// still refuse the old agreed device / disproven proof
		// instead of resurrecting it. Cleared when the fresh
		// proof is actually written or the stored proof is
		// re-proved below.
		if (selectedId != null) recordPendingProofCheck(selectedId, {provenDeviceId});
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return null;
		const profile = ((raw as {profile?: unknown}).profile ?? raw) as Record<string, unknown>;
		const currentSources = Array.isArray(profile.sources) ? profile.sources : [];
		const currentFixed = currentSources.find((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic';
		}) as Record<string, unknown> | undefined;
		// One truth: fixed source deviceId AND voiceFx.inputDeviceId
		// must both equal the resolved device before "resolved".
		const voiceFx = (profile.voiceFx as Record<string, unknown> | undefined) ?? {};
		// Persisted restart proof for this name resolution,
		// written in the same profile write as the device sync
		// below. Only a selection id that was itself present
		// in the browser enumeration may be bound: when the
		// stored id is stale (absent; the label resolved here
		// is the effective default route's) or its presence is
		// unknown, binding it to the resolved device would
		// contaminate the proof and let a later passive
		// fallback send from this device under the stale
		// selection. Clear the proof instead of leaving a
		// stale binding behind.
		const storedProof = parseStandardMicSyncProof(voiceFx.standardMicSync);
		const observedGroupId =
			typeof selection?.groupId === 'string' && selection.groupId !== '' ? selection.groupId : null;
		const proof: StandardMicSyncProof | null =
			selectedId != null && selection?.present === true
				? {
						standardDeviceId: selectedId,
						studioDeviceId: match.device.id,
						// No group observed this time: keep the
						// group an earlier resolution proved for
						// this same selection + device instead of
						// overwriting it with a weak null-group
						// proof. Name resolution just re-proved
						// the same device, so the stored group
						// identity still stands; downgrading it
						// would break the default/communications
						// restart fallback for no safety gain.
						groupId:
							observedGroupId ??
							(storedProof != null &&
							storedProof.standardDeviceId === selectedId &&
							storedProof.studioDeviceId === match.device.id
								? storedProof.groupId
								: null),
					}
				: null;
		// A stored proof binding this selection is disproven
		// when the fresh proof differs from it — including
		// proof === null with presence unknown, where the
		// write below clears the stored proof: if that
		// clearing write fails, the surviving binding must be
		// tombstoned in the catch, not left to authorize a
		// later enumeration-failure fallback.
		disprovenStoredProof =
			storedProof != null &&
			storedProof.standardDeviceId === selectedId &&
			!standardMicSyncProofEqual(storedProof, proof);
		if (selectedId != null && selection?.present === false) {
			// Stale selection resolving the effective route:
			// any proof binding the stale id is disproven.
			// Tombstone it before the clearing write below, so
			// if that write fails the surviving proof cannot
			// authorize a later enumeration-failure fallback
			// under the stale selection.
			recordDisprovenProofTombstone(selectedId);
		}
		if (
			currentFixed?.deviceId === match.device.id &&
			voiceFx.inputDeviceId === match.device.id &&
			standardMicSyncProofEqual(parseStandardMicSyncProof(voiceFx.standardMicSync), proof)
		) {
			// Name resolution just re-proved the stored proof
			// (e.g. explicit re-pick of a reconnected device
			// whose proof a failed purge left behind): the
			// tombstone no longer applies to this binding.
			if (proof != null) {
				clearDisprovenProofTombstone(proof.standardDeviceId);
			} else if (selectedId != null) {
				// No proof to re-prove (stale / unknown presence,
				// stored proof already null): the pending name
				// proof is judged, any full tombstone stands.
				clearPendingProofCheck(selectedId);
			}
			setStandardMicSyncState({unresolved: false, message: null});
			return match;
		}
		const sources = Array.isArray(profile.sources) ? profile.sources : [];
		const nextSources = sources.map((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic'
				? {...record, deviceId: match.device.id, deviceName: match.device.name}
				: record;
		});
		if (currentFixed == null) {
			nextSources.unshift({
				id: 'voice-mic',
				kind: 'voice-mic',
				name: 'Mic',
				enabled: true,
				deviceId: match.device.id,
				deviceName: match.device.name,
				channelPairStart: 0,
			});
		}
		const patch = {
			voiceFx: {inputDeviceId: match.device.id, standardMicSync: proof},
			sources: nextSources,
		};
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return null;
		if (typeof api.updateProfile === 'function') {
			await api.updateProfile({patch, baseRevision: profile.revision ?? 0});
		} else {
			await api.saveProfile({
				...profile,
				voiceFx: {
					...((profile.voiceFx as Record<string, unknown>) ?? {}),
					inputDeviceId: match.device.id,
					standardMicSync: proof,
				},
				sources: nextSources,
			});
		}
		// The fresh proof is actually written now (an explicit
		// selection resolving by name lands here): any
		// tombstone from an earlier disproof of this selection
		// id is lifted. A failed write throws above and never
		// clears it. Clearing the proof (proof === null, stale
		// selection) keeps the tombstone standing.
		if (proof != null) {
			clearDisprovenProofTombstone(proof.standardDeviceId);
		} else if (selectedId != null) {
			clearPendingProofCheck(selectedId);
		}
		if (!isSyncWorkCurrent(generation, verifyAttempt)) {
			if (!isCurrentGeneration(generation)) {
				// The profile write landed after a newer explicit
				// selection superseded this sync and may have
				// reverted that selection in the profile. Re-verify
				// the current selection so it is re-asserted (a
				// provisional mixer guard blocks this until its own
				// sync resolves, and that resolution re-verifies).
				void verifyStandardMicSync().catch(() => undefined);
			}
			// Same generation but a timed-out verify attempt:
			// stay inert. The timeout already demoted to explicit
			// no-send, and this late write must not silently
			// resolve (or otherwise rewrite) that state; the
			// next verification re-proves the selection.
			return null;
		}
		setStandardMicSyncState({unresolved: false, message: null});
		return match;
	} catch (error) {
		if (!isSyncWorkCurrent(generation, verifyAttempt)) return null;
		if (provenDeviceId != null && selectedId != null) {
			// Name resolution proved a device but the profile
			// read/write replacing the proof failed (or the
			// stored proof was never seen): drop the baseline
			// so a later enumeration-failure verification
			// cannot fall back to the old agreed device on
			// baseline alone, and tombstone a known disproven
			// stored proof before any fallback, exactly as for
			// a failed purge. When the stored proof is unknown
			// or absent, the pending name proof recorded at
			// match time blocks the old agreed device (and
			// upgrades to a tombstone if a proof binding this
			// selection to it is later read).
			if (lastResolvedStandardDeviceId === selectedId) lastResolvedStandardDeviceId = null;
			if (disprovenStoredProof) recordDisprovenProofTombstone(selectedId);
		}
		// Transient enumeration/profile failure on a passive
		// verification must not fix a normal, already-synced
		// send into no-send — unless name resolution already
		// proved a different device than the agreed one.
		if (await resolveFromAgreedProfile(api, generation, verifyAttempt, {...fallbackSelection, provenDeviceId})) {
			return null;
		}
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message:
				error instanceof ShareInputsEnumerationFailure
					? enumerationFailureMessage('固定入力デバイスの同期に失敗しました')
					: `固定入力デバイスの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return null;
	}
}

/**
 * Verify (and if needed sync) the standard input device before
 * the fixed track sends. Cached for 5 s per selected device so
 * bridge reconciles do not enumerate devices on every state
 * echo; a device change always re-verifies immediately.
 * Concurrent verifications of one selection generation share a
 * single run (single-flight) instead of racing enumerations
 * whose older result could land last.
 */
export function verifyStandardMicSync(): Promise<StandardMicSyncState> {
	const generation = syncGeneration;
	if (verifyInFlight != null && verifyInFlight.generation === generation) {
		return verifyInFlight.promise;
	}
	// First verification of this process (restart): nothing
	// has proven the current standard selection yet, so the
	// state must read explicit no-send from the moment
	// verification starts — not the initial resolved default.
	// Callers that bound their wait for verification (the
	// bridge reconcile) otherwise proceeded on that default
	// and published the agreed profile device before the
	// selection was proven. In-session re-verifications with
	// an established baseline keep sending while they run.
	if (
		lastResolvedStandardDeviceId == null &&
		mixerSelectionGuard == null &&
		standardSelectionGuard == null &&
		!standardMicSyncState.unresolved
	) {
		setStandardMicSyncState({
			unresolved: true,
			message: '入力デバイスの同期を確認しています。送信は停止しています。',
		});
	}
	const attempt = ++verifyAttemptSeq;
	let timeout: ReturnType<typeof setTimeout> | null = null;
	const promise = Promise.race([
		verifyStandardMicSyncOnce(generation, attempt),
		new Promise<StandardMicSyncState>((resolve) => {
			timeout = setTimeout(() => {
				resolve(expireVerifyAttempt(generation, attempt));
			}, STANDARD_MIC_VERIFY_TIMEOUT_MS);
			// A pending verification must not keep a
			// headless/test process alive on its own.
			(timeout as {unref?: () => void}).unref?.();
		}),
	]).finally(() => {
		if (timeout != null) clearTimeout(timeout);
		if (verifyInFlight?.promise === promise) verifyInFlight = null;
	});
	verifyInFlight = {generation, attempt, promise};
	return promise;
}

/**
 * Hung-verification expiry: release the single flight so the
 * next verification starts fresh instead of joining the hung
 * run forever, demote any provisional guard of this
 * generation to the explicit no-send state (never silently
 * resolved, never left "syncing"), and name the recovery.
 * The timed-out attempt itself stays inert when it finally
 * resolves: isSyncWorkCurrent rejects it because its attempt
 * no longer owns verifyInFlight.
 */
function expireVerifyAttempt(generation: number, attempt: number): StandardMicSyncState {
	if (verifyInFlight?.attempt !== attempt) return standardMicSyncState;
	verifyInFlight = null;
	// A newer explicit selection owns the state now; releasing
	// the flight is all this stale attempt may do.
	if (!isCurrentGeneration(generation)) return standardMicSyncState;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	// Demote, never clear: a timed-out explicit selection
	// stays guarded, so the next periodic re-verify cannot
	// passively fall back to the old agreed device for the
	// same selection id. It recovers when a re-verify
	// resolves the selection by name, or is replaced by a
	// different explicit selection.
	if (standardSelectionGuard?.generation === generation) {
		standardSelectionGuard.provisional = false;
	}
	const seconds = Math.round(STANDARD_MIC_VERIFY_TIMEOUT_MS / 1000);
	if (mixerSelectionGuard?.generation === generation) {
		mixerSelectionGuard.provisional = false;
		setStandardMicSyncState({
			unresolved: true,
			message: mixerSelectionGuard.none
				? `既定マイクへの同期が${seconds}秒でタイムアウトしました。送信は停止しています。標準設定でも既定を選んでください`
				: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」の同期が${seconds}秒でタイムアウトしました。送信は停止しています。標準設定でも同じ機器を選んでください`,
		});
	} else {
		setStandardMicSyncState({
			unresolved: true,
			message: `入力デバイスの同期が${seconds}秒でタイムアウトしました。送信は停止しています。入力デバイスを選び直してください`,
		});
	}
	return standardMicSyncState;
}

/**
 * Watchdog re-verification: run verification now, unless a
 * flight for this generation is already in progress — then
 * re-run once that flight settles or times out, provided the
 * state is still unresolved. Joining the in-flight run alone
 * was the hang: a hung verification never settled, so the
 * watchdog changed nothing and no fresh verification ever
 * ran for the generation.
 */
function verifyAfterCurrentFlight(generation: number): void {
	const flight = verifyInFlight;
	if (flight == null || flight.generation !== generation) {
		void verifyStandardMicSync().catch(() => undefined);
		return;
	}
	void flight.promise
		.then(() => {
			if (isCurrentGeneration(generation) && verifyInFlight == null && standardMicSyncState.unresolved) {
				void verifyStandardMicSync().catch(() => undefined);
			}
		})
		.catch(() => undefined);
}

async function verifyStandardMicSyncOnce(
	generation: number,
	attempt: number,
): Promise<StandardMicSyncState> {
	const observed: {
		selectedId: string | null;
		selectionChanged: boolean;
		selectionPresent: boolean | null;
		selectedGroupId: string | null;
	} = {
		selectedId: null,
		selectionChanged: false,
		selectionPresent: null,
		selectedGroupId: null,
	};
	try {
		return await verifyStandardMicSyncInner(generation, attempt, observed);
	} finally {
		// The finally covers EVERY exit — including the
		// provisional-mixer and bridge-missing early returns.
		// A timed-out attempt (no longer current) must not
		// touch a guard the timeout demotion or a newer
		// attempt now owns.
		if (isSyncWorkCurrent(generation, attempt)) {
			// A stale selection observed at any outcome drops
			// the baseline: a timed-out / failed verification
			// must not leave an unchanged-selection baseline
			// under which the next enumeration failure falls
			// back to the previously agreed device.
			if (observed.selectionPresent === false) {
				lastResolvedStandardDeviceId = null;
			}
			if (!standardMicSyncState.unresolved) {
				// Success is the only verification outcome that
				// clears the persistent guard, and it establishes
				// the unchanged-selection baseline the passive
				// fallback requires — except a stale selection
				// (absent from the enumeration) that resolved
				// only the effective default route: that proves
				// the route's device, not the stale id's, so it
				// must not establish (or keep) a baseline under
				// which a later enumeration failure / empty
				// label would fall back to the route device.
				standardSelectionGuard = null;
				if (observed.selectionPresent === false) {
					lastResolvedStandardDeviceId = null;
				} else if (observed.selectedId != null) {
					lastResolvedStandardDeviceId = observed.selectedId;
				}
			} else if (standardSelectionGuard?.generation === generation) {
				// Failure demotes, never clears: re-verifying the
				// same selection id stays explicit no-send until
				// name resolution succeeds or a different
				// explicit selection replaces the guard. A guard
				// noted without an id, or for an id the current
				// selection has moved away from, binds/transfers
				// to the observed id so the fallback stays
				// blocked for the selection actually in effect.
				if (
					observed.selectedId != null &&
					(standardSelectionGuard.deviceId == null || !standardSelectionGuard.provisional)
				) {
					standardSelectionGuard.deviceId = observed.selectedId;
				}
				standardSelectionGuard.provisional = false;
			} else if (
				mixerSelectionGuard == null &&
				observed.selectedId != null &&
				observed.selectionChanged
			) {
				// Backstop for a changed selection detected
				// without an explicit guard (the inner verify
				// normally establishes this guard at detection
				// time, before any hang): persist it so the next
				// periodic re-verify cannot treat the changed
				// selection as passive and fall back.
				standardSelectionGuard = {
					generation,
					deviceId: observed.selectedId,
					provisional: false,
				};
			}
		}
	}
}

async function verifyStandardMicSyncInner(
	generation: number,
	attempt: number,
	observed: {
		selectedId: string | null;
		selectionChanged: boolean;
		selectionPresent: boolean | null;
		selectedGroupId: string | null;
	},
): Promise<StandardMicSyncState> {
	// Provisional mixer guard: the explicit mixer selection is
	// still syncing and owns resolution. Verification must not
	// sync the old standard device back over it, and send stays
	// explicitly stopped until the sync resolves.
	if (mixerSelectionGuard?.provisional === true) {
		setStandardMicSyncState({
			unresolved: true,
			message: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」を同期しています。送信は停止しています。`,
		});
		return standardMicSyncState;
	}
	const api = studioMicBridge();
	if (api == null) {
		setStandardMicSyncState({
			unresolved: true,
			message: '固定入力デバイスを同期できません（デスクトップブリッジ未接続）。送信は停止しています。',
		});
		return standardMicSyncState;
	}
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		if (!isSyncWorkCurrent(generation, attempt)) return standardMicSyncState;
		const selectedId = VoiceSettings.inputDeviceId;
		observed.selectedId = selectedId;
		lastSeenStandardDeviceId = selectedId;
		// Provisional standard guard for a different id: the
		// explicit selection's settings write has not landed
		// yet (a reconcile triggered during the write verified
		// the old selection). Resolving the old id here would
		// clear the guard and briefly send from the old device
		// under the new selection; stay explicit no-send until
		// verification observes the selected id itself. A
		// demoted (non-provisional) guard is different: the
		// write failed or timed out, so the actual selection
		// is proven below and the guard transfers to it.
		if (
			standardSelectionGuard?.provisional === true &&
			standardSelectionGuard.deviceId != null &&
			standardSelectionGuard.deviceId !== selectedId
		) {
			setStandardMicSyncState({
				unresolved: true,
				message: '入力デバイスを同期しています。送信は停止しています。',
			});
			return standardMicSyncState;
		}
		// A standard id different from the one current when the
		// guard was set is an explicit standard-side change: it
		// supersedes the old mixer guard instead of being
		// blocked by it forever. A none guard is superseded the
		// same way, and resolved (not superseded) by 'default'.
		let mixerGuardSuperseded = false;
		if (
			mixerSelectionGuard != null &&
			!mixerSelectionGuard.none &&
			mixerSelectionGuard.standardDeviceId != null &&
			selectedId !== mixerSelectionGuard.standardDeviceId
		) {
			mixerSelectionGuard = null;
			mixerGuardSuperseded = true;
		}
		// Selection-change detection for the passive fallback:
		// profile agreement does not prove the standard
		// selection is unchanged. A changed id — against the
		// last resolved baseline, superseding a mixer guard,
		// or moved away from a standing standard guard — must
		// resolve by name or stay explicit no-send, even when
		// no explicit-selection guard was raised for it.
		// Establish/transfer the persistent guard at detection
		// time (not only on failure) so a hung/timed-out
		// verification cannot lose the change and let the next
		// periodic re-verify fall back to the old device. A
		// standing mixer guard already blocks the fallback and
		// owns resolution, so no standard guard is added then.
		observed.selectionChanged =
			mixerGuardSuperseded ||
			(lastResolvedStandardDeviceId != null && selectedId !== lastResolvedStandardDeviceId) ||
			(standardSelectionGuard?.deviceId != null && standardSelectionGuard.deviceId !== selectedId);
		if (standardSelectionGuard != null && standardSelectionGuard.deviceId == null) {
			// Bind an id-less explicit guard to the selection
			// actually in effect (same-id condition from here).
			standardSelectionGuard.deviceId = selectedId;
		} else if (
			observed.selectionChanged &&
			mixerSelectionGuard == null &&
			standardSelectionGuard?.deviceId !== selectedId
		) {
			standardSelectionGuard = {generation, deviceId: selectedId, provisional: false};
		}
		const now = Date.now();
		if (
			mixerSelectionGuard == null &&
			standardSelectionGuard == null &&
			!standardMicSyncState.unresolved &&
			selectedId === lastVerifiedDeviceId &&
			now - lastVerifiedAtMs < 5000 &&
			// A standing tombstone / pending proof check must
			// never be bypassed by the verified-success cache:
			// the disproof may have been recorded after the
			// cached success (stale selection resolving the
			// effective route, group contradiction, name proof
			// whose profile write failed), and returning the
			// cached resolved state would keep sending from
			// the old device without re-judging it.
			!isProofTombstoned(selectedId) &&
			pendingProofCheck(selectedId) == null
		) {
			return standardMicSyncState;
		}
		if (typeof navigator === 'undefined' || navigator.mediaDevices == null) {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message: '標準入力デバイスを確認できません。送信は停止しています。',
			});
			return standardMicSyncState;
		}
		const inputs = await enumerateBrowserAudioInputs();
		if (!isSyncWorkCurrent(generation, attempt)) return standardMicSyncState;
		// Mirror the settings UI's effective-device display: a
		// stale stored id is shown as the default-route device,
		// so verification must resolve that same device instead
		// of reporting a name it cannot read while the screen
		// shows a concrete endpoint. Only the 'default' row is
		// that effective display: falling through to an
		// arbitrary first enumerated row (possibly the
		// communications route or another endpoint) would
		// resolve — and, before the proof fix, bind the stale
		// id to — a device the screen does not show.
		const exactSelected = inputs.find((device) => device.id === selectedId);
		const selected = exactSelected ?? inputs.find((device) => device.id === 'default');
		observed.selectionPresent = exactSelected != null;
		observed.selectedGroupId = exactSelected?.groupId ?? null;
		const label = selected?.name?.trim() ?? '';
		if (label === '') {
			// Empty labels happen before mic permission is
			// granted for enumeration; the Master path never
			// captures through the browser, so this must not
			// kill an already-synced send on passive verify.
			if (
				await resolveFromAgreedProfile(api, generation, attempt, {
					selectedId,
					selectedGroupId: observed.selectedGroupId,
					selectionPresent: observed.selectionPresent,
				})
			) {
				lastVerifiedDeviceId = selectedId;
				lastVerifiedAtMs = Date.now();
				return standardMicSyncState;
			}
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				// A standing mixer guard names the recovery
				// instead of the generic empty-label reason: the
				// agreed profile device must not resolve while
				// the standard side may still differ.
				message:
					mixerSelectionGuard != null
						? mixerSelectionGuard.none
							? 'ミキサーで既定のマイクを選んでいますが、標準設定へ同期できていません。送信は停止しています。標準設定でも既定を選んでください'
							: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」を標準設定へ同期できませんでした。送信は停止しています。標準設定でも同じ機器を選んでください`
						: observed.selectionPresent === false
							? '保存された入力デバイスが見つかりません。送信は停止しています。入力デバイスを選び直してください'
							: '標準入力デバイス名を取得できません（権限または機器未接続）。送信は停止しています。入力デバイスを選び直してください',
			});
			return standardMicSyncState;
		}
		// Mixer selection guard: never silently revert a
		// mixer-chosen device to the old standard device.
		// Identity is decided by resolving the standard label
		// to a WASAPI endpoint id BEFORE any profile write —
		// not by strict display-name equality, which broke on
		// role prefixes / USB suffixes the UI strips, leaving
		// both sides showing the same device in no-send.
		if (mixerSelectionGuard != null) {
			const guard = mixerSelectionGuard;
			if (guard.none) {
				if (selectedId !== 'default') {
					lastVerifiedAtMs = 0;
					lastVerifiedDeviceId = null;
					setStandardMicSyncState({
						unresolved: true,
						message:
							'ミキサーで既定のマイクを選んでいますが、標準設定へ同期できていません。送信は停止しています。標準設定でも既定を選んでください',
					});
					return standardMicSyncState;
				}
				// Standard side now agrees ('default'): fall
				// through and resolve the actual endpoint.
			} else {
				let sameDevice = deviceNamesMatch(label, guard.name);
				if (guard.deviceId != null) {
					const resolved = matchDeviceByName(label, await listWasapiCaptureDevices());
					if (!isSyncWorkCurrent(generation, attempt)) return standardMicSyncState;
					sameDevice = resolved.kind === 'unique' && resolved.device.id === guard.deviceId;
				}
				if (!sameDevice) {
					lastVerifiedAtMs = 0;
					lastVerifiedDeviceId = null;
					setStandardMicSyncState({
						unresolved: true,
						message: `ミキサーで選んだ入力「${guard.name}」を標準設定へ同期できませんでした。送信は停止しています。標準設定でも同じ機器を選んでください`,
					});
					return standardMicSyncState;
				}
			}
		}
		const match = await syncStandardMicToStudio(label, generation, attempt, selectedId, {
			// The selected row's own group, never the effective
			// default row's: for a stale id the effective row's
			// group is exactly the contamination that made the
			// old proof look like the stale device's proof.
			groupId: observed.selectedGroupId,
			present: observed.selectionPresent,
		});
		if (!isSyncWorkCurrent(generation, attempt)) return standardMicSyncState;
		if (
			mixerSelectionGuard != null &&
			!mixerSelectionGuard.none &&
			match?.kind === 'unique' &&
			mixerSelectionGuard.deviceId != null &&
			match.device.id !== mixerSelectionGuard.deviceId
		) {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」と標準設定の機器が一致しません。送信は停止しています。両方で同じ機器を選んでください`,
			});
			return standardMicSyncState;
		}
		if (!standardMicSyncState.unresolved) {
			// Cache only a verified success; failures retry at
			// once. A stale selection that resolved only the
			// effective default route is not cached either:
			// sending continues only while each verification
			// can name-resolve the effective route again, so
			// the next verification must re-enumerate instead
			// of riding the 5 s cache into an enumeration
			// failure / route repoint.
			mixerSelectionGuard = null;
			if (observed.selectionPresent === false) {
				lastVerifiedDeviceId = null;
				lastVerifiedAtMs = 0;
			} else {
				lastVerifiedDeviceId = selectedId;
				lastVerifiedAtMs = Date.now();
			}
		} else {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
		}
		return standardMicSyncState;
	} catch (error) {
		if (!isSyncWorkCurrent(generation, attempt)) return standardMicSyncState;
		if (
			await resolveFromAgreedProfile(api, generation, attempt, {
				selectedId: observed.selectedId,
				selectedGroupId: observed.selectedGroupId,
				selectionPresent: observed.selectionPresent,
			})
		) {
			return standardMicSyncState;
		}
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message:
				error instanceof ShareInputsEnumerationFailure
					? enumerationFailureMessage('固定入力デバイスの確認に失敗しました')
					: `固定入力デバイスの確認に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return standardMicSyncState;
	}
}

/**
 * Studio/WASAPI -> standard settings: match the chosen endpoint
 * name against browser audioinput labels. Unique match updates
 * VoiceSettings.inputDeviceId; ambiguous changes nothing.
 * Callers that already raised the provisional guard with
 * beginMixerMicExplicitSelection (before their profile edit)
 * pass its generation; other callers get the guard raised
 * synchronously here, before the first await.
 */
export async function syncStudioMicToStandard(
	name: string,
	deviceId: string | null = null,
	provisionalGeneration?: number,
): Promise<MicNameMatch | null> {
	if (provisionalGeneration != null) {
		if (
			mixerSelectionGuard?.generation !== provisionalGeneration ||
			mixerSelectionGuard.none ||
			mixerSelectionGuard.name !== name ||
			mixerSelectionGuard.deviceId !== deviceId
		) {
			// Superseded before the sync even started (a newer
			// explicit selection owns the state now): abandon
			// instead of resurrecting this choice over it.
			return null;
		}
		if (!mixerSelectionGuard.provisional) {
			// The watchdog demoted the guard while the caller
			// was still between selection and sync (slow edit):
			// this sync is the owning resolution arriving late,
			// so re-raise the provisional guard and proceed
			// instead of abandoning the explicit selection.
			mixerSelectionGuard.provisional = true;
			armProvisionalGuardWatchdog(provisionalGeneration);
		}
	}
	const generation = provisionalGeneration ?? beginMixerMicExplicitSelection(name, deviceId);
	let standardDeviceId: string | null = mixerSelectionGuard?.standardDeviceId ?? null;
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		standardDeviceId = VoiceSettings.inputDeviceId;
		lastSeenStandardDeviceId = standardDeviceId;
		if (mixerSelectionGuard?.generation === generation) {
			mixerSelectionGuard.standardDeviceId = standardDeviceId;
		}
	} catch {
		// Guard still works via noteStandardMicExplicitChange.
	}
	if (!isCurrentGeneration(generation)) return null;
	const fail = (message: string): null => {
		if (!isCurrentGeneration(generation)) return null;
		// Guard the mixer selection against silent revert and
		// surface unresolved + badge instead of "resolved".
		mixerSelectionGuard = {
			deviceId,
			name,
			generation,
			standardDeviceId,
			provisional: false,
			none: false,
		};
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({unresolved: true, message});
		return null;
	};
	if (typeof name !== 'string' || name.trim() === '') {
		return fail('ミキサーで選んだ入力デバイス名を取得できません。送信は停止しています。');
	}
	if (typeof navigator === 'undefined' || navigator.mediaDevices == null) {
		return fail(
			`ミキサーで選んだ入力「${name}」を標準設定へ同期できません。送信は停止しています。標準設定でも同じ機器を選んでください`,
		);
	}
	try {
		const inputs = (await enumerateBrowserAudioInputs()).filter((device) => device.name !== '');
		if (!isCurrentGeneration(generation)) return null;
		const match = matchDeviceByName(name, inputs);
		if (match.kind !== 'unique') {
			mixerSelectionGuard = {
				deviceId,
				name,
				generation,
				standardDeviceId,
				provisional: false,
				none: false,
			};
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message:
					match.kind === 'ambiguous'
						? ambiguousMicBadge(name, match.count)
						: `ミキサーで選んだ入力「${name}」に対応する標準入力デバイスが見つかりません。送信は停止しています。標準設定でも同じ機器を選んでください`,
			});
			return match;
		}
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		if (!isCurrentGeneration(generation)) return null;
		commands.update({inputDeviceId: match.device.id});
		if (!isCurrentGeneration(generation)) {
			// A newer explicit selection superseded this sync
			// during the settings write (synchronous reactions):
			// its guard/state own resolution now and its own
			// sync/verify re-asserts the newer choice. Clearing
			// the guard or marking resolved here would rewind it.
			return null;
		}
		mixerSelectionGuard = null;
		lastSeenStandardDeviceId = match.device.id;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		// A standing tombstone / pending proof check for the
		// matched standard id is released only by name
		// resolution writing (or re-proving) a fresh proof in
		// the verification below — not by this mixer-side
		// match alone. Stay explicit no-send until then
		// instead of briefly sending on the disproven proof.
		if (isProofTombstoned(match.device.id) || pendingProofCheck(match.device.id) != null) {
			setStandardMicSyncState({
				unresolved: true,
				message: '入力デバイスを同期しています。送信は停止しています。',
			});
		} else {
			setStandardMicSyncState({unresolved: false, message: null});
		}
		// Re-assert the profile against the now-agreed standard
		// device: a standard->studio write that was already in
		// flight when this selection was made may have landed
		// after the mixer profile edit and reverted it.
		void verifyStandardMicSync().catch(() => undefined);
		return match;
	} catch (error) {
		return fail(
			`ミキサーで選んだ入力「${name}」の同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		);
	}
}

/**
 * Mixer "default/none" selection: sync the standard input to
 * 'default' explicitly, then verification resolves it to the
 * actual endpoint. Never leave the old standard device to
 * silently revert the none selection. Callers that already
 * raised the provisional guard with
 * beginMixerMicNoneExplicitSelection pass its generation.
 */
export async function syncStudioMicNoneToStandard(provisionalGeneration?: number): Promise<void> {
	if (provisionalGeneration != null) {
		if (mixerSelectionGuard?.generation !== provisionalGeneration || !mixerSelectionGuard.none) {
			return;
		}
		if (!mixerSelectionGuard.provisional) {
			// Watchdog-demoted while the caller was delayed:
			// re-raise and resolve (see syncStudioMicToStandard).
			mixerSelectionGuard.provisional = true;
			armProvisionalGuardWatchdog(provisionalGeneration);
		}
	}
	const generation = provisionalGeneration ?? beginMixerMicNoneExplicitSelection();
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	try {
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		if (!isCurrentGeneration(generation)) return;
		commands.update({inputDeviceId: 'default'});
		if (!isCurrentGeneration(generation)) return;
		lastSeenStandardDeviceId = 'default';
	} catch (error) {
		if (!isCurrentGeneration(generation)) return;
		// Keep the (now non-provisional) none guard: verification
		// must not revert the none selection to the old standard
		// device; it resolves once standard agrees on 'default'.
		if (mixerSelectionGuard?.generation === generation) {
			mixerSelectionGuard.provisional = false;
		}
		setStandardMicSyncState({
			unresolved: true,
			message: `既定マイクへの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return;
	}
	// Standard side agrees now; verification resolves the
	// actual default endpoint into the profile. The guard is
	// demoted before verification so an unexpected verify
	// failure can never leave the provisional guard behind.
	if (mixerSelectionGuard?.generation === generation) {
		mixerSelectionGuard.provisional = false;
	}
	try {
		await verifyStandardMicSync();
	} catch (error) {
		if (!isCurrentGeneration(generation)) return;
		setStandardMicSyncState({
			unresolved: true,
			message: `既定マイクへの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。標準設定でも既定を選んでください`,
		});
	}
}
