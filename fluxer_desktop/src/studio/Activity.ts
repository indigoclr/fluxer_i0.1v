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
 * flags, so e.g. closing the mixer cannot clear the call flag and
 * leaving a voice channel cannot clear the manual test toggles.
 * (Root cause of "engine stays stopped in a voice channel",
 * 2026-12-14: nothing reported inCall on voice connect at all, and
 * all surfaces shared one flat flag set.)
 */
export type ActivitySource = 'voice' | 'mixer' | 'settings' | 'test' | 'discord' | 'share' | 'screen' | 'mic-test' | 'legacy';

export interface ActivityReport extends Partial<ActivityState> {
	readonly source?: string;
	/** Encoder overload reported by the share surface (low-spec). */
	readonly encodeOverload?: boolean;
}


export class ActivityAggregator {
	private voiceInCall = false;
	private manualInCall = false;
	private liveSharing = false;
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
	/** Manual test Discord toggle (independent of the real adapter). */
	private manualDiscordSending = false;
	private micTestMonitor = false;
	private voiceSendMuted = false;
	private pushToTalkGated = false;
	private readonly uiVisibleBySource = new Map<ActivitySource, boolean>();
	private readonly metersVisibleBySource = new Map<ActivitySource, boolean>();

	public get state(): ActivityState {
		return {
			inCall: this.voiceInCall || this.manualInCall,
			liveSharing: this.liveSharing || this.screenLiveSharing,
			// Audio share (designated output, screen share without
			// video) is itself direct; screen audio is direct only
			// while its publication exists.
			shareAudioDirect: this.shareAudioDirect || this.screenShareAudioDirect,
			screenShareAudioDirect: this.screenShareAudioDirect,
			screenShareAudioOutput: this.screenShareAudioDirect
				? (this.screenShareAudioOutput ?? UNKNOWN_SYSTEM_AUDIO_IDENTITY)
				: null,
			discordSending: this.discordSending || this.manualDiscordSending,
			studioUiVisible: [...this.uiVisibleBySource.values()].some(Boolean),
			metersVisible: [...this.metersVisibleBySource.values()].some(Boolean),
			micTestMonitor: this.micTestMonitor,
			voiceSendMuted: this.voiceSendMuted,
			pushToTalkGated: this.pushToTalkGated,
		};
	}

	/** Human-readable owners of the currently active flags (diagnostics). */
	public activeSources(): Array<string> {
		const sources: Array<string> = [];
		if (this.voiceInCall) sources.push('voice-channel');
		if (this.manualInCall) sources.push('manual-test');
		if (this.liveSharing) sources.push('live-sharing');
		if (this.shareAudioDirect) sources.push('audio-share');
		if (this.screenLiveSharing) sources.push('screen-share');
		if (this.screenShareAudioDirect) sources.push('screen-share-audio-direct');
		if (this.discordSending) sources.push('discord');
		if (this.manualDiscordSending) sources.push('manual-test-discord');
		if (this.micTestMonitor) sources.push('mic-test');
		if (this.pushToTalkGated) sources.push('ptt-gated');
		for (const [source, visible] of this.uiVisibleBySource) {
			if (visible) sources.push(`ui:${source}`);
		}
		for (const [source, visible] of this.metersVisibleBySource) {
			if (visible) sources.push(`meters:${source}`);
		}
		return sources;
	}

	public update(report: ActivityReport): ActivityState {
		const source = (report.source ?? 'legacy') as ActivitySource;
		// Per-source field whitelist: a surface may only change the
		// flags it owns. Test toggles must never clear the real
		// Discord-sending or settings-UI flags, and unknown sources
		// are ignored entirely.
		switch (source) {
			case 'voice':
				if (typeof report.inCall === 'boolean') this.voiceInCall = report.inCall;
				if (typeof report.voiceSendMuted === 'boolean') this.voiceSendMuted = report.voiceSendMuted;
				if (typeof report.pushToTalkGated === 'boolean') this.pushToTalkGated = report.pushToTalkGated;
				// Leaving the call does NOT clear the mute gate:
				// overall mute is current user state shared by
				// Fluxer and Discord sending, and Discord-only
				// sending after leaving must stay muted until the
				// user unmutes (the renderer re-reports the current
				// value on every mute change and Discord start).
				break;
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
				// audio-share slot and manual test toggles.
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
			case 'mic-test':
				if (typeof report.micTestMonitor === 'boolean') this.micTestMonitor = report.micTestMonitor;
				break;
			case 'discord':
				if (typeof report.discordSending === 'boolean') this.discordSending = report.discordSending;
				break;
			case 'mixer':
			case 'settings':
				if (typeof report.studioUiVisible === 'boolean') {
					this.uiVisibleBySource.set(source, report.studioUiVisible);
					// Closing/storing the surface also stops its meters;
					// an explicit metersVisible in the same report wins.
					if (!report.studioUiVisible && typeof report.metersVisible !== 'boolean') {
						this.metersVisibleBySource.set(source, false);
					}
				}
				if (typeof report.metersVisible === 'boolean') {
					this.metersVisibleBySource.set(source, report.metersVisible);
				}
				break;
			case 'test':
				if (typeof report.inCall === 'boolean') this.manualInCall = report.inCall;
				if (typeof report.liveSharing === 'boolean') this.liveSharing = report.liveSharing;
				// The test Discord toggle owns only the manual flag; it
				// must work (it was silently dropped) without ever
				// clearing the real adapter's sending state.
				if (typeof report.discordSending === 'boolean') this.manualDiscordSending = report.discordSending;
				if (typeof report.studioUiVisible === 'boolean') {
					this.uiVisibleBySource.set('test', report.studioUiVisible);
					if (!report.studioUiVisible && typeof report.metersVisible !== 'boolean') {
						this.metersVisibleBySource.set('test', false);
					}
				}
				if (typeof report.metersVisible === 'boolean') {
					this.metersVisibleBySource.set('test', report.metersVisible);
				}
				break;
			case 'legacy':
				if (typeof report.inCall === 'boolean') this.manualInCall = report.inCall;
				if (typeof report.liveSharing === 'boolean') this.liveSharing = report.liveSharing;
				if (typeof report.discordSending === 'boolean') this.discordSending = report.discordSending;
				if (typeof report.studioUiVisible === 'boolean') {
					this.uiVisibleBySource.set('legacy', report.studioUiVisible);
					if (!report.studioUiVisible && typeof report.metersVisible !== 'boolean') {
						this.metersVisibleBySource.set('legacy', false);
					}
				}
				if (typeof report.metersVisible === 'boolean') {
					this.metersVisibleBySource.set('legacy', report.metersVisible);
				}
				break;
			default:
				break;
		}
		return this.state;
	}

	public reset(): ActivityState {
		this.voiceInCall = false;
		this.manualInCall = false;
		this.liveSharing = false;
		this.shareAudioDirect = false;
		this.screenLiveSharing = false;
		this.screenShareAudioDirect = false;
		this.screenShareAudioOutput = null;
		this.discordSending = false;
		this.manualDiscordSending = false;
		this.micTestMonitor = false;
		this.voiceSendMuted = false;
		this.pushToTalkGated = false;
		this.uiVisibleBySource.clear();
		this.metersVisibleBySource.clear();
		return this.state;
	}
}
