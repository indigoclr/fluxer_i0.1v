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
 *   DAW capture, scene compositing and meters are likewise inactive.
 * - In a call: only the voice chain wakes. DAW Share capture runs
 *   only while sharing; scene compositing only while live; the
 *   Discord adapter only while sending.
 * - Transitions are debounced with a grace period so joining/leaving
 *   or brief mutes do not thrash plugin load/unload, and waking is
 *   demand-driven: audio passes dry until the chain reports active,
 *   so a slow plugin can never block or silence the call.
 */

export interface ActivityState {
	readonly inCall: boolean;
	readonly liveSharing: boolean;
	readonly discordSending: boolean;
	readonly studioUiVisible: boolean;
}

export interface PowerPlan {
	/** Run VST3 plugins (false = all bypassed, helper stopped). */
	readonly vst3Active: boolean;
	readonly voiceFxActive: boolean;
	readonly dawCaptureActive: boolean;
	readonly sceneCompositingActive: boolean;
	readonly discordAdapterActive: boolean;
	/** Meter update rate; 0 = meters off. */
	readonly meterFps: number;
}

export const IDLE_ACTIVITY: ActivityState = {
	inCall: false,
	liveSharing: false,
	discordSending: false,
	studioUiVisible: false,
};

export function powerPlanFor(activity: ActivityState): PowerPlan {
	const sharing = activity.liveSharing || activity.discordSending;
	return {
		vst3Active: activity.inCall || activity.studioUiVisible,
		voiceFxActive: activity.inCall || activity.studioUiVisible,
		dawCaptureActive: sharing || activity.studioUiVisible,
		sceneCompositingActive: activity.liveSharing,
		discordAdapterActive: activity.discordSending,
		meterFps: activity.studioUiVisible ? (activity.inCall || sharing ? 30 : 5) : 0,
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
			(next.dawCaptureActive && !this.current.dawCaptureActive) ||
			(next.sceneCompositingActive && !this.current.sceneCompositingActive) ||
			(next.discordAdapterActive && !this.current.discordAdapterActive);
		if (activating) {
			this.pendingIdleSince = null;
			this.apply(next);
			return this.current;
		}
		const deactivating =
			(!next.vst3Active && this.current.vst3Active) ||
			(!next.dawCaptureActive && this.current.dawCaptureActive) ||
			(!next.sceneCompositingActive && this.current.sceneCompositingActive) ||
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
