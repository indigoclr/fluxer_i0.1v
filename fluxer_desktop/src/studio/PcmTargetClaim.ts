// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PCM target claim arbitration (main, single owner).
 *
 * Engine PCM (bus 1 Master OUT, bus 2 direct share, bus 252
 * Discord receive) is forwarded to exactly one renderer window.
 * A8/B5 removed the first-registrant claim and the title-guess
 * fallback because settings/DM/aux windows stole PCM into a
 * window with no bridge/worklet. That fix left a regression:
 * mic test alone (no call) never claimed the target, so every
 * Master OUT frame dropped as no-target and the test could
 * never become ready.
 *
 * Claimants and conflict rule:
 * - 'voice' (in-call voice-activity owner): highest priority.
 *   Its window runs the publish bridge and Discord-receive
 *   player, so it always wins the target.
 * - 'mic-test' (micTestMonitor owner): claims the target when
 *   no voice claimant holds it, so mic test alone receives
 *   Master OUT. A mic-test claim against a different window's
 *   voice claim is denied by name (never a steal); the same
 *   window claiming both keeps the voice claim (one window
 *   receives the frames either way).
 * - Both claimants are remembered: voice preempting a live
 *   mic test restores the mic-test target when the call ends,
 *   and mic test stopping during a call leaves voice untouched.
 * - Non-claimant registrations (settings/DM/aux/bridgeState)
 *   never claim; attempts against a held target are counted.
 * - Window destruction clears only that window's claims.
 */

export type PcmTargetClaimKind = 'voice' | 'mic-test';

export interface PcmTargetClaimResult {
	/** True when this window now receives PCM for this claim. */
	readonly claimed: boolean;
	/** Named outcome; denial is never silent. */
	readonly reason:
		| 'pcm-target-claimed'
		| 'pcm-target-voice-priority'
		| 'pcm-target-same-window-voice';
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
}

export interface PcmTargetClaimSnapshot {
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
	readonly voiceClaimantId: number | null;
	readonly micTestClaimantId: number | null;
	readonly counters: {
		/** Target identity changes (any claimant). */
		readonly targetClaims: number;
		readonly voiceClaims: number;
		readonly micTestClaims: number;
		/** Mic-test claims denied: voice owns another window. */
		readonly micTestClaimsDeniedVoicePriority: number;
		/** Voice claims that displaced a mic-test target. */
		readonly voicePreemptions: number;
		/** Voice release/destroy restoring a live mic test. */
		readonly micTestRestoredAfterVoice: number;
		readonly voiceReleases: number;
		readonly micTestReleases: number;
		/** Non-claimant registrations against a held target. */
		readonly targetStealsPrevented: number;
		readonly windowDestroyedClears: number;
	};
}

export class PcmTargetClaim {
	private voiceClaimantId: number | null = null;
	private micTestClaimantId: number | null = null;
	private targetClaims = 0;
	private voiceClaims = 0;
	private micTestClaims = 0;
	private micTestClaimsDeniedVoicePriority = 0;
	private voicePreemptions = 0;
	private micTestRestoredAfterVoice = 0;
	private voiceReleases = 0;
	private micTestReleases = 0;
	private targetStealsPrevented = 0;
	private windowDestroyedClears = 0;

	public get targetWebContentsId(): number | null {
		return this.voiceClaimantId ?? this.micTestClaimantId;
	}

	public get targetKind(): PcmTargetClaimKind | null {
		if (this.voiceClaimantId != null) return 'voice';
		if (this.micTestClaimantId != null) return 'mic-test';
		return null;
	}

	private result(
		claimed: boolean,
		reason: PcmTargetClaimResult['reason'],
	): PcmTargetClaimResult {
		return {
			claimed,
			reason,
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
		};
	}

	/** Claim the PCM target for a voice / mic-test owner window. */
	public claim(kind: PcmTargetClaimKind, webContentsId: number): PcmTargetClaimResult {
		const previousTarget = this.targetWebContentsId;
		const previousKind = this.targetKind;
		if (kind === 'voice') {
			if (this.voiceClaimantId !== webContentsId) {
				this.voiceClaims += 1;
				if (previousKind === 'mic-test' && previousTarget !== webContentsId) {
					this.voicePreemptions += 1;
				}
			}
			this.voiceClaimantId = webContentsId;
		} else {
			if (this.voiceClaimantId != null && this.voiceClaimantId !== webContentsId) {
				// Voice priority: publish/Discord-receive PCM must
				// not reroute to a settings window mid-call. The
				// mic-test claimant is still remembered so it is
				// restored when the call ends (if still running).
				if (this.micTestClaimantId !== webContentsId) this.micTestClaims += 1;
				this.micTestClaimantId = webContentsId;
				this.micTestClaimsDeniedVoicePriority += 1;
				return this.result(false, 'pcm-target-voice-priority');
			}
			if (this.micTestClaimantId !== webContentsId) this.micTestClaims += 1;
			this.micTestClaimantId = webContentsId;
			if (this.voiceClaimantId === webContentsId) {
				return this.result(true, 'pcm-target-same-window-voice');
			}
		}
		if (this.targetWebContentsId !== previousTarget) this.targetClaims += 1;
		return this.result(true, 'pcm-target-claimed');
	}

	/**
	 * Release one claimant. Only the owning window releases its
	 * own claim; releasing voice restores a still-live mic test.
	 */
	public release(kind: PcmTargetClaimKind, webContentsId: number): boolean {
		const previousTarget = this.targetWebContentsId;
		if (kind === 'voice') {
			if (this.voiceClaimantId !== webContentsId) return false;
			this.voiceClaimantId = null;
			this.voiceReleases += 1;
			if (this.micTestClaimantId != null) this.micTestRestoredAfterVoice += 1;
		} else {
			if (this.micTestClaimantId !== webContentsId) return false;
			this.micTestClaimantId = null;
			this.micTestReleases += 1;
		}
		if (this.targetWebContentsId !== previousTarget) this.targetClaims += 1;
		return true;
	}

	/** A non-claimant window registered; it never takes the target. */
	public noteNonClaimantRegistration(webContentsId: number): void {
		if (this.targetWebContentsId !== webContentsId) {
			this.targetStealsPrevented += 1;
		}
	}

	/** Window gone: clear only its own claims, restore the other. */
	public windowDestroyed(webContentsId: number): boolean {
		const previousTarget = this.targetWebContentsId;
		const hadVoice = this.voiceClaimantId === webContentsId;
		const hadMicTest = this.micTestClaimantId === webContentsId;
		if (!hadVoice && !hadMicTest) return false;
		if (hadVoice) this.voiceClaimantId = null;
		if (hadMicTest) this.micTestClaimantId = null;
		this.windowDestroyedClears += 1;
		if (hadVoice && this.micTestClaimantId != null) {
			this.micTestRestoredAfterVoice += 1;
		}
		if (this.targetWebContentsId !== previousTarget) this.targetClaims += 1;
		return true;
	}

	public snapshot(): PcmTargetClaimSnapshot {
		return {
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
			voiceClaimantId: this.voiceClaimantId,
			micTestClaimantId: this.micTestClaimantId,
			counters: {
				targetClaims: this.targetClaims,
				voiceClaims: this.voiceClaims,
				micTestClaims: this.micTestClaims,
				micTestClaimsDeniedVoicePriority: this.micTestClaimsDeniedVoicePriority,
				voicePreemptions: this.voicePreemptions,
				micTestRestoredAfterVoice: this.micTestRestoredAfterVoice,
				voiceReleases: this.voiceReleases,
				micTestReleases: this.micTestReleases,
				targetStealsPrevented: this.targetStealsPrevented,
				windowDestroyedClears: this.windowDestroyedClears,
			},
		};
	}
}
