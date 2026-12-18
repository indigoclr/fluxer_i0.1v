// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Activity-based power management.
 *
 * Rule: nothing studio-related burns CPU or holds memory while it is
 * not in use, and stability always wins over savings.
 *
 * - Not in a call: every VST3 plugin is bypassed and the helper
 *   process is stopped after a short grace period, so plugins use
 *   zero CPU and their memory is returned to the OS. Voice FX DSP,
 *   Input capture and meters are likewise inactive.
 * - In a call: only the voice chain wakes. Mixer input capture
 *   runs only while sharing; the Discord adapter only while sending.
 * - Transitions are debounced with a grace period so joining/leaving
 *   or brief mutes do not thrash plugin load/unload. Engine/plugin
 *   failure is no-send with explicit display, never a raw-mic or
 *   dry-pass fallback.
 */

/**
 * Identity of the output screen-share direct audio captures
 * (same selection shape as a mixer input). Only a mixer input
 * capturing this exact output is suppressed in the master.
 * A live direct share with unknown identity is reported as
 * 'unknown-system-audio' (render/process inputs suppressed),
 * never as absent: doubling is worse than suppressing.
 */
export const UNKNOWN_SYSTEM_AUDIO_IDENTITY: ScreenShareAudioOutputIdentity = {
	inputKind: 'unknown-system-audio',
	inputGroup: null,
	deviceId: null,
	targetProcessId: null,
	targetProcessName: null,
	channelPairStart: null,
};
export interface ScreenShareAudioOutputIdentity {
	readonly inputKind: string;
	readonly inputGroup?: string | null;
	readonly deviceId?: string | null;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	readonly channelPairStart?: number | null;
}

export interface ActivityState {
	readonly inCall: boolean;
	readonly liveSharing: boolean;
	/**
	 * Direct share/screen audio is live (screen-share audio
	 * publication, or audio share = the designated output as
	 * screen share without video). It bypasses mixer routing,
	 * the master and PTT; while set, the engine keeps the same
	 * output out of Master OUT so it is never heard twice.
	 * Other audio still exits through the master.
	 */
	readonly shareAudioDirect?: boolean;
	/** Screen-share audio specifically (wins over audio-share). */
	readonly screenShareAudioDirect?: boolean;
	/** Output identity of the screen-share direct audio, if known. */
	readonly screenShareAudioOutput?: ScreenShareAudioOutputIdentity | null;
	readonly discordSending: boolean;
	readonly studioUiVisible: boolean;
	/**
	 * A meter/dynamic-display surface is actually on screen.
	 * Display only: false (minimized/background/stored/off-screen)
	 * stops levels emission and rAF, never capture, plugin
	 * processing, mixing or sending.
	 */
	readonly metersVisible?: boolean;
	/** Mic test monitoring the final (post-chain/mixer) output. */
	readonly micTestMonitor?: boolean;
	/**
	 * Effective call mute excluding PTT (self/server/deafen/
	 * push-to-mute/permission/microphone disable). Applied
	 * POST-master: OR-ed with pushToTalkGated behind the single
	 * master stage, gating the whole Master OUT (Fluxer track,
	 * Discord, Monitor playback, mic test) while a send is
	 * live. Supersedes the old pre-master voice-mic gate.
	 * Direct share audio is exempt; with no live send the gate
	 * stays open so mic test / Monitor alone stays audible.
	 */
	readonly voiceSendMuted?: boolean;
	/**
	 * Push-to-talk closed (PTT mode active, key not held).
	 * Same post-master Master OUT gate as voiceSendMuted.
	 */
	readonly pushToTalkGated?: boolean;
	/**
	 * Explicit Master OUT no-send: input sync unresolved
	 * (incl. explicit-selection guards) or fixed-input
	 * capture failure. Reported by the sync-state owner
	 * (renderer, source 'voice') and OR-ed with the fixed
	 * capture error in main, independent of any mounted
	 * surface — closing Discord mode never re-opens a live
	 * Discord send from the previously synced device.
	 * Gates only the Master OUT portion (Fluxer track and
	 * the Discord tap); the designated-output direct audio
	 * share bypasses Master and is not gated. Resolution /
	 * capture recovery clears it and the same send resumes.
	 */
	readonly masterSendBlocked?: boolean;
	/**
	 * Standard playback route from the single standard-output
	 * setting (renderer, source 'voice'): 'default' = own
	 * playback lands on the OS default render endpoint,
	 * 'explicit' = a chosen device whose WASAPI identity
	 * cannot be proven, 'unknown' = not yet reported. The
	 * engine is the audio-share separation-proof owner and
	 * re-evaluates on every change; unknown never proves.
	 */
	readonly playbackRoute?: 'default' | 'explicit' | 'unknown';
}

export interface PowerPlan {
	/** Run VST3 plugins (false = all bypassed, helper stopped). */
	readonly vst3Active: boolean;
	readonly voiceFxActive: boolean;
	readonly inputCaptureActive: boolean;
	readonly discordAdapterActive: boolean;
	/** Meter update rate; 0 = meters off. */
	readonly meterFps: number;
}

export const IDLE_ACTIVITY: ActivityState = {
	inCall: false,
	liveSharing: false,
	discordSending: false,
	studioUiVisible: false,
	metersVisible: false,
	micTestMonitor: false,
	voiceSendMuted: false,
	pushToTalkGated: false,
	masterSendBlocked: false,
	playbackRoute: 'unknown',
	shareAudioDirect: false,
	screenShareAudioDirect: false,
	screenShareAudioOutput: null,
};

export function powerPlanFor(activity: ActivityState): PowerPlan {
	// Any live send (call, live/screen share, Discord sending)
	// runs the voice + master insert chains and may capture
	// routed mixer inputs; Discord-only / share-only sending
	// must not report VST3 as bypassed while the engine runs it.
	const sending = activity.inCall || activity.liveSharing || activity.discordSending;
	return {
		vst3Active: sending || activity.studioUiVisible || activity.micTestMonitor === true,
		voiceFxActive: sending || activity.studioUiVisible || activity.micTestMonitor === true,
		inputCaptureActive: sending || activity.studioUiVisible || activity.micTestMonitor === true,
		discordAdapterActive: activity.discordSending,
		// Visible mixer/settings meters target display rate; the
		// quality tier caps the actual engine rate (CPU guard) and
		// hidden UI stops meter emission entirely.
		meterFps: (activity.metersVisible ?? activity.studioUiVisible) ? 60 : 0,
	};
}

/**
 * Debounces power-plan changes: activation is immediate (the user
 * just joined a call), deactivation waits out the grace period so
 * brief interruptions do not unload/reload plugins.
 */
export class PowerManager {
	private current: PowerPlan = powerPlanFor(IDLE_ACTIVITY);
	private pendingIdleSince: number | null = null;
	private readonly graceMs: number;
	private readonly listeners = new Set<(plan: PowerPlan) => void>();

	public constructor(options: {graceMs?: number} = {}) {
		this.graceMs = options.graceMs ?? 10000;
	}

	public get plan(): PowerPlan {
		return this.current;
	}

	public onPlanChange(listener: (plan: PowerPlan) => void): void {
		this.listeners.add(listener);
	}

	public update(activity: ActivityState, now: number): PowerPlan {
		const next = powerPlanFor(activity);
		const activating =
			(next.vst3Active && !this.current.vst3Active) ||
			(next.inputCaptureActive && !this.current.inputCaptureActive) ||
			(next.discordAdapterActive && !this.current.discordAdapterActive);
		if (activating) {
			this.pendingIdleSince = null;
			this.apply(next);
			return this.current;
		}
		const deactivating =
			(!next.vst3Active && this.current.vst3Active) ||
			(!next.inputCaptureActive && this.current.inputCaptureActive) ||
			(!next.discordAdapterActive && this.current.discordAdapterActive);
		if (deactivating) {
			if (this.pendingIdleSince == null) {
				this.pendingIdleSince = now;
				return this.current;
			}
			if (now - this.pendingIdleSince < this.graceMs) {
				return this.current;
			}
			this.pendingIdleSince = null;
			this.apply(next);
			return this.current;
		}
		this.pendingIdleSince = null;
		this.apply(next);
		return this.current;
	}

	private apply(plan: PowerPlan): void {
		const changed = JSON.stringify(plan) !== JSON.stringify(this.current);
		this.current = plan;
		if (changed) {
			for (const listener of this.listeners) listener(plan);
		}
	}
}

/**
 * Who reported an activity change. Each surface owns only its own
 * flags, so e.g. closing the mixer cannot clear the call flag.
 * (Root cause of "engine stays stopped in a voice channel",
 * 2026-12-14: nothing reported inCall on voice connect at all, and
 * all surfaces shared one flat flag set.)
 *
 * The old manual call-test toggles (source 'test') were deleted
 * with their settings panel: the only remaining reporter was a
 * clear-on-close, so the manual in-call/live/Discord flags were
 * unreachable. 'test' is now an unknown source and ignored,
 * like any other unowned report.
 */
export type ActivitySource = 'voice' | 'mixer' | 'settings' | 'discord' | 'share' | 'screen' | 'mic-test' | 'legacy';

export interface ActivityReport extends Partial<ActivityState> {
	readonly source?: string;
	/** Renderer gate-report sequence: page-local diagnostic
	 * only (restarts on reload, per-window). Report ordering
	 * is main StudioEngine's monotonic wait token; the
	 * aggregator ignores this and main echoes applied values. */
	readonly gateSeq?: number;
	/** False while the renderer's explicit microphone-disable
	 * latch is still unknown in this page lifetime (reload):
	 * such a report must not clear a mute main still holds.
	 * Absent = legacy/full report, treated as knowing. */
	readonly explicitGateKnown?: boolean;
	/** False while the renderer's PTT state is still unknown
	 * in this page lifetime (reload before keybind/transmit-
	 * mode hydration: initial values read as PTT inactive /
	 * not gated). Such a report must not clear a PTT gate main
	 * still holds. Absent = knowing report. */
	readonly pushToTalkGateKnown?: boolean;
	/** Encoder overload reported by the share surface (low-spec). */
	readonly encodeOverload?: boolean;
	/** Self-recovery re-drive (source 'voice', inCall true):
	 * main/engine must re-apply activity even when their
	 * dedupe says unchanged — dedupe assumes the earlier
	 * report landed in the engine, which is exactly what
	 * PCM-absent self-recovery cannot assume. Aggregator
	 * ignores it; it is not activity state. */
	readonly forceActivityRedrive?: boolean;
	/** Renderer screen-report sequence (single owner in the
	 * renderer; diagnostic ordering only -- main assigns its
	 * own seq for the engine ack echo and lease). */
	readonly screenReportSeq?: number;
	/** C-2 explicit operation binding: set ONLY by the user
	 * operation that starts the episode (voice join click
	 * landing, mic-test start, share start transition), never
	 * by periodic/retry/self-recovery reports. Main validates
	 * it against source+state+owner before honoring it; the
	 * aggregator ignores it (not activity state). It permits
	 * re-election of a consumer-disqualified window into a
	 * provisional episode; validity still needs consumer
	 * proof in main. */
	readonly explicitOperation?: 'voice-join' | 'mic-test-start' | 'share-start';
}

/**
 * Single owner of the screen-share suppression report lease
 * in main. The renderer owner re-reports its intent
 * periodically; each accepted report is bound to the
 * reporting window (webContents id) and gets a main seq the
 * engine ack must echo. A report from another window while
 * the lease is live is a named conflict, never a silent
 * takeover. Lease expiry (renderer hung / window gone
 * without a clear) and window destruction clear the screen
 * contribution with counters, so a stale direct claim can
 * neither suppress forever nor leave doubling unreported.
 * `nowMs` is MONOTONIC (performance.now() in main): a
 * wall-clock step must neither extend a stale screen lease
 * nor expire a live one early.
 */
export interface ScreenReportLeaseSnapshot {
	readonly ownerWindowId: number | null;
	readonly seq: number;
	readonly liveSharing: boolean;
	readonly screenShareAudioDirect: boolean;
	readonly leaseAgeMs: number | null;
	readonly counters: {
		readonly accepted: number;
		readonly conflicts: number;
		readonly leaseExpiries: number;
		readonly windowDestroyedClears: number;
		readonly ackFailures: number;
	};
	readonly lastFailure: string | null;
}

export class ScreenReportLease {
	public static readonly LEASE_MS = 3500;
	private ownerWindowId: number | null = null;
	private seq = 0;
	private liveSharing = false;
	private screenShareAudioDirect = false;
	private lastReportAtMs: number | null = null;
	private accepted = 0;
	private conflicts = 0;
	private leaseExpiries = 0;
	private windowDestroyedClears = 0;
	private ackFailures = 0;
	private lastFailure: string | null = null;

	/** Accept a screen report from a window. Returns the
	 * main seq to echo, or null on owner conflict. A clear
	 * report (liveSharing false) releases ownership. */
	public accept(
		windowId: number,
		liveSharing: boolean,
		screenShareAudioDirect: boolean,
		nowMs: number,
	): number | null {
		if (
			this.ownerWindowId != null &&
			this.ownerWindowId !== windowId &&
			this.liveSharing &&
			!this.expired(nowMs)
		) {
			this.conflicts += 1;
			this.lastFailure = 'screen-report-owner-conflict';
			return null;
		}
		if (this.expired(nowMs)) {
			// The previous lease already expired but the 250 ms
			// watchdog has not ticked yet (or main was blocked
			// past it): this report — a takeover, the owner's
			// late renewal, or a late clear — is the first
			// observer of the expiry, so count it here exactly
			// once instead of letting the takeover erase it.
			// The seq step keeps seq = accepted + leaseExpiries
			// + windowDestroyedClears; the new report's own
			// contribution replaces the stale one below, so no
			// separate clear is owed.
			this.leaseExpiries += 1;
			this.lastFailure = 'screen-report-lease-expired';
			this.seq += 1;
		}
		this.ownerWindowId = liveSharing ? windowId : null;
		this.liveSharing = liveSharing;
		this.screenShareAudioDirect = liveSharing && screenShareAudioDirect;
		this.lastReportAtMs = nowMs;
		this.seq += 1;
		this.accepted += 1;
		return this.seq;
	}

	public expired(nowMs: number): boolean {
		return (
			this.liveSharing &&
			this.lastReportAtMs != null &&
			nowMs - this.lastReportAtMs > ScreenReportLease.LEASE_MS
		);
	}

	/** Expire a stale lease. True when the caller must clear
	 * the screen activity contribution. */
	public expireIfStale(nowMs: number): boolean {
		if (!this.expired(nowMs)) return false;
		this.leaseExpiries += 1;
		this.lastFailure = 'screen-report-lease-expired';
		this.ownerWindowId = null;
		this.liveSharing = false;
		this.screenShareAudioDirect = false;
		this.seq += 1;
		return true;
	}

	/** Window destruction clears only its own lease. */
	public windowDestroyed(windowId: number): boolean {
		if (this.ownerWindowId !== windowId || !this.liveSharing) return false;
		this.windowDestroyedClears += 1;
		this.lastFailure = 'screen-report-window-destroyed';
		this.ownerWindowId = null;
		this.liveSharing = false;
		this.screenShareAudioDirect = false;
		this.seq += 1;
		return true;
	}

	public noteAckFailure(reason: string): void {
		this.ackFailures += 1;
		this.lastFailure = reason;
	}

	public snapshot(nowMs: number): ScreenReportLeaseSnapshot {
		return {
			ownerWindowId: this.ownerWindowId,
			seq: this.seq,
			liveSharing: this.liveSharing,
			screenShareAudioDirect: this.screenShareAudioDirect,
			leaseAgeMs:
				this.lastReportAtMs == null ? null : Math.max(0, nowMs - this.lastReportAtMs),
			counters: {
				accepted: this.accepted,
				conflicts: this.conflicts,
				leaseExpiries: this.leaseExpiries,
				windowDestroyedClears: this.windowDestroyedClears,
				ackFailures: this.ackFailures,
			},
			lastFailure: this.lastFailure,
		};
	}
}


export class ActivityAggregator {
	private voiceInCall = false;
	/** Audio share enabled with a designated output (source 'share').
	 * Direct-share state only: enabling audio share alone is not
	 * a live send and must not wake capture/engine by itself. */
	private shareAudioDirect = false;
	/** Real screen share live (renderer, source 'screen'). */
	private screenLiveSharing = false;
	/** Direct screen-share audio publication live (source 'screen'). */
	private screenShareAudioDirect = false;
	private screenShareAudioOutput: ScreenShareAudioOutputIdentity | null = null;
	private discordSending = false;
	private micTestMonitor = false;
	private voiceSendMuted = false;
	private pushToTalkGated = false;
	private masterSendBlocked = false;
	private playbackRoute: 'default' | 'explicit' | 'unknown' = 'unknown';
	/** Held mutes an unknown-explicit report tried to clear. */
	private gateOverwritePreventedCount = 0;
	/** Held PTT gates an unknown-PTT (reload) report tried to clear. */
	private pttGateOverwritePreventedCount = 0;

	public get gateOverwritePrevented(): number {
		return this.gateOverwritePreventedCount;
	}

	public get pttGateOverwritePrevented(): number {
		return this.pttGateOverwritePreventedCount;
	}
	// UI/meters visibility is per source AND window: one
	// window closing its mixer must not clear another's.
	private readonly uiVisibleBySource = new Map<string, boolean>();
	private readonly metersVisibleBySource = new Map<string, boolean>();
	// Activity window ownership: the window that reported
	// inCall / mic-test owns that flag. Another window's
	// voice/mic-test report (leave, gate, stop) is denied by
	// name + counted, never silently clearing the owner's
	// circuit. Main-internal reports (windowId null: discord
	// sending, share) are trusted and never acquire ownership.
	private voiceOwnerWindowId: number | null = null;
	private micTestOwnerWindowId: number | null = null;
	private voiceOwnerConflicts = 0;
	private micTestOwnerConflicts = 0;
	private activityWindowDestroyedClears = 0;

	public activityOwners(): {
		voiceOwnerWindowId: number | null;
		micTestOwnerWindowId: number | null;
		counters: {
			voiceOwnerConflicts: number;
			micTestOwnerConflicts: number;
			activityWindowDestroyedClears: number;
		};
	} {
		return {
			voiceOwnerWindowId: this.voiceOwnerWindowId,
			micTestOwnerWindowId: this.micTestOwnerWindowId,
			counters: {
				voiceOwnerConflicts: this.voiceOwnerConflicts,
				micTestOwnerConflicts: this.micTestOwnerConflicts,
				activityWindowDestroyedClears: this.activityWindowDestroyedClears,
			},
		};
	}

	/** Owner window gone: clear only its own flags. */
	public windowDestroyed(windowId: number): boolean {
		let changed = false;
		if (this.voiceOwnerWindowId === windowId) {
			this.voiceOwnerWindowId = null;
			this.voiceInCall = false;
			changed = true;
		}
		if (this.micTestOwnerWindowId === windowId) {
			this.micTestOwnerWindowId = null;
			this.micTestMonitor = false;
			changed = true;
		}
		for (const map of [this.uiVisibleBySource, this.metersVisibleBySource]) {
			for (const key of [...map.keys()]) {
				if (key.endsWith(`:${windowId}`)) {
					map.delete(key);
					changed = true;
				}
			}
		}
		if (changed) this.activityWindowDestroyedClears += 1;
		return changed;
	}

	public get state(): ActivityState {
		return {
			inCall: this.voiceInCall,
			liveSharing: this.screenLiveSharing,
			// Audio share (designated output, screen share without
			// video) is itself direct; screen audio is direct only
			// while its publication exists.
			shareAudioDirect: this.shareAudioDirect || this.screenShareAudioDirect,
			screenShareAudioDirect: this.screenShareAudioDirect,
			screenShareAudioOutput: this.screenShareAudioDirect
				? (this.screenShareAudioOutput ?? UNKNOWN_SYSTEM_AUDIO_IDENTITY)
				: null,
			discordSending: this.discordSending,
			studioUiVisible: [...this.uiVisibleBySource.values()].some(Boolean),
			metersVisible: [...this.metersVisibleBySource.values()].some(Boolean),
			micTestMonitor: this.micTestMonitor,
			voiceSendMuted: this.voiceSendMuted,
			pushToTalkGated: this.pushToTalkGated,
			masterSendBlocked: this.masterSendBlocked,
			playbackRoute: this.playbackRoute,
		};
	}

	/** Human-readable owners of the currently active flags (diagnostics). */
	public activeSources(): Array<string> {
		const sources: Array<string> = [];
		if (this.voiceInCall) sources.push('voice-channel');
		if (this.shareAudioDirect) sources.push('audio-share');
		if (this.screenLiveSharing) sources.push('screen-share');
		if (this.screenShareAudioDirect) sources.push('screen-share-audio-direct');
		if (this.discordSending) sources.push('discord');
		if (this.micTestMonitor) sources.push('mic-test');
		if (this.pushToTalkGated) sources.push('ptt-gated');
		if (this.masterSendBlocked) sources.push('master-send-blocked');
		for (const [source, visible] of this.uiVisibleBySource) {
			if (visible) sources.push(`ui:${source}`);
		}
		for (const [source, visible] of this.metersVisibleBySource) {
			if (visible) sources.push(`meters:${source}`);
		}
		return sources;
	}

	public update(report: ActivityReport, windowId: number | null = null): ActivityState {
		const source = (report.source ?? 'legacy') as ActivitySource;
		// Per-source field whitelist: a surface may only change the
		// flags it owns. No surface may clear another's flags
		// (e.g. the real Discord-sending or settings-UI flags),
		// and unknown sources are ignored entirely.
		switch (source) {
			case 'voice': {
				if (
					windowId != null &&
					this.voiceOwnerWindowId != null &&
					this.voiceOwnerWindowId !== windowId
				) {
					// Non-owner voice report: cannot clear inCall,
					// cannot move the gate, cannot acquire. Named
					// conflict, counted; owner's circuit untouched.
					this.voiceOwnerConflicts += 1;
					break;
				}
				if (typeof report.inCall === 'boolean') {
					this.voiceInCall = report.inCall;
					if (windowId != null) {
						this.voiceOwnerWindowId = report.inCall ? windowId : null;
					}
				}
				if (typeof report.voiceSendMuted === 'boolean') {
					if (report.explicitGateKnown === false && this.voiceSendMuted && !report.voiceSendMuted) {
						// Reload initial/unknown-explicit gate must
						// not overwrite a held mute (explicit
						// disable survives in main only). Keep it
						// until a knowing report clears it.
						this.gateOverwritePreventedCount += 1;
					} else {
						this.voiceSendMuted = report.voiceSendMuted;
					}
				}
				if (typeof report.pushToTalkGated === 'boolean') {
					if (report.pushToTalkGateKnown === false && this.pushToTalkGated && !report.pushToTalkGated) {
						// Reload initial PTT state (transmit mode /
						// keybind not hydrated yet) must not open a
						// held PTT gate. Keep it until a knowing
						// report clears it.
						this.pttGateOverwritePreventedCount += 1;
					} else {
						this.pushToTalkGated = report.pushToTalkGated;
					}
				}
				if (typeof report.masterSendBlocked === 'boolean') this.masterSendBlocked = report.masterSendBlocked;
				if (
					report.playbackRoute === 'default' ||
					report.playbackRoute === 'explicit' ||
					report.playbackRoute === 'unknown'
				) {
					this.playbackRoute = report.playbackRoute;
				}
				// Leaving the call does NOT clear the mute gate:
				// overall mute is current user state shared by
				// Fluxer and Discord sending, and Discord-only
				// sending after leaving must stay muted until the
				// user unmutes (the renderer re-reports the current
				// value on every mute change and Discord start).
				break;
			}
			case 'share':
				// The audio-share slot owns only its direct flag.
				// Enabled + designated outside a call / screen share /
				// Discord send captures nothing and publishes nothing;
				// the engine starts the designated capture when a
				// real send goes live. Legacy liveSharing reports
				// from this source map onto the direct flag.
				if (typeof report.shareAudioDirect === 'boolean') {
					this.shareAudioDirect = report.shareAudioDirect;
				} else if (typeof report.liveSharing === 'boolean') {
					this.shareAudioDirect = report.liveSharing;
				}
				break;
			case 'screen':
				// Real screen-share publish state; independent of the
				// audio-share slot.
				if (typeof report.liveSharing === 'boolean') this.screenLiveSharing = report.liveSharing;
				if (typeof report.screenShareAudioDirect === 'boolean') {
					this.screenShareAudioDirect = report.screenShareAudioDirect;
				} else if (report.liveSharing === false) {
					this.screenShareAudioDirect = false;
				}
				if (report.screenShareAudioOutput !== undefined) {
					this.screenShareAudioOutput = report.screenShareAudioOutput;
				}
				if (!this.screenShareAudioDirect) this.screenShareAudioOutput = null;
				break;
			case 'mic-test': {
				if (
					windowId != null &&
					this.micTestOwnerWindowId != null &&
					this.micTestOwnerWindowId !== windowId
				) {
					this.micTestOwnerConflicts += 1;
					break;
				}
				if (typeof report.micTestMonitor === 'boolean') {
					this.micTestMonitor = report.micTestMonitor;
					if (windowId != null) {
						this.micTestOwnerWindowId = report.micTestMonitor ? windowId : null;
					}
				}
				break;
			}
			case 'discord':
				if (typeof report.discordSending === 'boolean') this.discordSending = report.discordSending;
				break;
			case 'mixer':
			case 'settings':
				if (typeof report.studioUiVisible === 'boolean') {
					this.uiVisibleBySource.set(`${source}:${windowId ?? 'main'}`, report.studioUiVisible);
					// Closing/storing the surface also stops its meters;
					// an explicit metersVisible in the same report wins.
					if (!report.studioUiVisible && typeof report.metersVisible !== 'boolean') {
						this.metersVisibleBySource.set(`${source}:${windowId ?? 'main'}`, false);
					}
				}
				if (typeof report.metersVisible === 'boolean') {
					this.metersVisibleBySource.set(`${source}:${windowId ?? 'main'}`, report.metersVisible);
				}
				break;
			case 'legacy':
				// Source-less reports own only UI visibility;
				// call/live/Discord flags have real owners and
				// an unowned report must not set or clear them.
				if (typeof report.studioUiVisible === 'boolean') {
					this.uiVisibleBySource.set(`legacy:${windowId ?? 'main'}`, report.studioUiVisible);
					if (!report.studioUiVisible && typeof report.metersVisible !== 'boolean') {
						this.metersVisibleBySource.set(`legacy:${windowId ?? 'main'}`, false);
					}
				}
				if (typeof report.metersVisible === 'boolean') {
					this.metersVisibleBySource.set(`legacy:${windowId ?? 'main'}`, report.metersVisible);
				}
				break;
			default:
				break;
		}
		return this.state;
	}

	public reset(): ActivityState {
		this.voiceInCall = false;
		this.shareAudioDirect = false;
		this.screenLiveSharing = false;
		this.screenShareAudioDirect = false;
		this.screenShareAudioOutput = null;
		this.discordSending = false;
		this.micTestMonitor = false;
		this.voiceSendMuted = false;
		this.pushToTalkGated = false;
		this.masterSendBlocked = false;
		this.playbackRoute = 'unknown';
		this.uiVisibleBySource.clear();
		this.metersVisibleBySource.clear();
		this.voiceOwnerWindowId = null;
		this.micTestOwnerWindowId = null;
		return this.state;
	}
}
