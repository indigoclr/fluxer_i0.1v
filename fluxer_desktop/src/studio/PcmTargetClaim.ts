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
 * Claimants and conflict rule (entry matrix):
 * 1. 'voice' (in-call voice-activity owner): highest priority.
 *    Its window runs the publish bridge and Discord-receive
 *    player, so it always wins the target.
 * 2. 'discord' (Discord voice join / receiving owner): second.
 *    Discord receive (bus 252) works with no Fluxer call, so
 *    it must own the target by itself; before this row existed
 *    Discord-only receive dropped every frame as no-target,
 *    and a later mic test (or Fluxer voice exit restoring a
 *    mic test) stole bus 252 into the settings window.
 * 3. 'mic-test' (micTestMonitor owner): claims only when no
 *    voice/discord claimant holds the target, so mic test
 *    alone receives Master OUT.
 * - A lower-priority claim against a different window's
 *   higher claim is denied by name (never a steal) but
 *   remembered; the same window claiming several kinds keeps
 *   the highest kind (one window receives the frames either
 *   way).
 * - All claimants are remembered: voice exit restores discord
 *   before mic test, discord exit restores mic test, and a
 *   lower claimant stopping leaves higher claims untouched.
 * - Non-claimant registrations (settings/DM/aux/bridgeState)
 *   never claim; attempts against a held target are counted.
 * - Window destruction clears only that window's claims and
 *   restores the next claimant by priority.
 */

export type PcmTargetClaimKind = 'voice' | 'discord' | 'mic-test';

const CLAIM_PRIORITY: ReadonlyArray<PcmTargetClaimKind> = ['voice', 'discord', 'mic-test'];

export interface PcmTargetClaimResult {
	/** True when this window now receives PCM for this claim. */
	readonly claimed: boolean;
	/** Named outcome; denial is never silent. */
	readonly reason:
		| 'pcm-target-claimed'
		| 'pcm-target-voice-priority'
		| 'pcm-target-discord-priority'
		| 'pcm-target-same-window-voice'
		| 'pcm-target-same-window-discord';
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
}

export interface PcmTargetClaimSnapshot {
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
	readonly voiceClaimantId: number | null;
	readonly discordClaimantId: number | null;
	readonly micTestClaimantId: number | null;
	readonly counters: {
		/** Target identity changes (any claimant). */
		readonly targetClaims: number;
		readonly voiceClaims: number;
		readonly discordClaims: number;
		readonly micTestClaims: number;
		/** Same-kind claimant replaced by another window. */
		readonly claimantReplacements: number;
		/** Discord claims denied: voice owns another window. */
		readonly discordClaimsDeniedVoicePriority: number;
		/** Mic-test claims denied: voice owns another window. */
		readonly micTestClaimsDeniedVoicePriority: number;
		/** Mic-test claims denied: discord owns another window. */
		readonly micTestClaimsDeniedDiscordPriority: number;
		/** Voice claims that displaced a lower-priority target. */
		readonly voicePreemptions: number;
		/** Discord claims that displaced a mic-test target. */
		readonly discordPreemptions: number;
		/** Voice release/destroy restoring live discord receive. */
		readonly discordRestoredAfterVoice: number;
		/** Voice release/destroy restoring a live mic test. */
		readonly micTestRestoredAfterVoice: number;
		/** Discord release/destroy restoring a live mic test. */
		readonly micTestRestoredAfterDiscord: number;
		readonly voiceReleases: number;
		readonly discordReleases: number;
		readonly micTestReleases: number;
		/** Non-claimant registrations against a held target. */
		readonly targetStealsPrevented: number;
		readonly windowDestroyedClears: number;
	};
}

export class PcmTargetClaim {
	private readonly claimantIds: Record<PcmTargetClaimKind, number | null> = {
		voice: null,
		discord: null,
		'mic-test': null,
	};
	private targetClaims = 0;
	private readonly claims: Record<PcmTargetClaimKind, number> = {
		voice: 0,
		discord: 0,
		'mic-test': 0,
	};
	private claimantReplacements = 0;
	private discordClaimsDeniedVoicePriority = 0;
	private micTestClaimsDeniedVoicePriority = 0;
	private micTestClaimsDeniedDiscordPriority = 0;
	private voicePreemptions = 0;
	private discordPreemptions = 0;
	private discordRestoredAfterVoice = 0;
	private micTestRestoredAfterVoice = 0;
	private micTestRestoredAfterDiscord = 0;
	private readonly releases: Record<PcmTargetClaimKind, number> = {
		voice: 0,
		discord: 0,
		'mic-test': 0,
	};
	private targetStealsPrevented = 0;
	private windowDestroyedClears = 0;

	public get targetKind(): PcmTargetClaimKind | null {
		for (const kind of CLAIM_PRIORITY) {
			if (this.claimantIds[kind] != null) return kind;
		}
		return null;
	}

	public get targetWebContentsId(): number | null {
		const kind = this.targetKind;
		return kind == null ? null : this.claimantIds[kind];
	}

	public claimantId(kind: PcmTargetClaimKind): number | null {
		return this.claimantIds[kind];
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

	private noteTargetChange(previousTarget: number | null): void {
		if (this.targetWebContentsId !== previousTarget) this.targetClaims += 1;
	}

	private noteRestored(releasedKind: PcmTargetClaimKind): void {
		const restored = this.targetKind;
		if (releasedKind === 'voice' && restored === 'discord') {
			this.discordRestoredAfterVoice += 1;
		} else if (releasedKind === 'voice' && restored === 'mic-test') {
			this.micTestRestoredAfterVoice += 1;
		} else if (releasedKind === 'discord' && restored === 'mic-test') {
			this.micTestRestoredAfterDiscord += 1;
		}
	}

	/** Claim the PCM target for a voice / discord / mic-test owner. */
	public claim(kind: PcmTargetClaimKind, webContentsId: number): PcmTargetClaimResult {
		const previousTarget = this.targetWebContentsId;
		const previousKind = this.targetKind;
		const previousClaimant = this.claimantIds[kind];
		if (previousClaimant !== webContentsId) {
			this.claims[kind] += 1;
			if (previousClaimant != null) this.claimantReplacements += 1;
		}
		this.claimantIds[kind] = webContentsId;

		// Higher-priority claimant in another window wins; this
		// claimant is remembered for restoration, never a steal.
		for (const higher of CLAIM_PRIORITY) {
			if (higher === kind) break;
			const higherId = this.claimantIds[higher];
			if (higherId == null) continue;
			if (higherId === webContentsId) {
				return this.result(
					true,
					higher === 'voice'
						? 'pcm-target-same-window-voice'
						: 'pcm-target-same-window-discord',
				);
			}
			if (kind === 'discord') this.discordClaimsDeniedVoicePriority += 1;
			else if (higher === 'voice') this.micTestClaimsDeniedVoicePriority += 1;
			else this.micTestClaimsDeniedDiscordPriority += 1;
			return this.result(
				false,
				higher === 'voice' ? 'pcm-target-voice-priority' : 'pcm-target-discord-priority',
			);
		}

		if (
			previousKind != null &&
			previousKind !== kind &&
			previousTarget !== webContentsId
		) {
			if (kind === 'voice') this.voicePreemptions += 1;
			else if (kind === 'discord') this.discordPreemptions += 1;
		}
		this.noteTargetChange(previousTarget);
		return this.result(true, 'pcm-target-claimed');
	}

	/**
	 * Release one claimant. Only the owning window releases its
	 * own claim; releasing a higher claim restores the next
	 * remembered claimant by priority.
	 */
	public release(kind: PcmTargetClaimKind, webContentsId: number): boolean {
		if (this.claimantIds[kind] !== webContentsId) return false;
		return this.releaseKind(kind);
	}

	/**
	 * Release a kind regardless of window: global exits
	 * (Discord leave/disconnect/receiving-off) end the episode
	 * even when issued from a window other than the claimant,
	 * so no stale claim keeps routing PCM to a dead owner.
	 */
	public releaseKind(kind: PcmTargetClaimKind): boolean {
		if (this.claimantIds[kind] == null) return false;
		const previousTarget = this.targetWebContentsId;
		const wasTarget = this.targetKind === kind;
		this.claimantIds[kind] = null;
		this.releases[kind] += 1;
		if (wasTarget) this.noteRestored(kind);
		this.noteTargetChange(previousTarget);
		return true;
	}

	/** A non-claimant window registered; it never takes the target. */
	public noteNonClaimantRegistration(webContentsId: number): void {
		if (this.targetWebContentsId !== webContentsId) {
			this.targetStealsPrevented += 1;
		}
	}

	/** Window gone: clear only its own claims, restore the next. */
	public windowDestroyed(webContentsId: number): boolean {
		const previousTarget = this.targetWebContentsId;
		const previousKind = this.targetKind;
		let cleared = false;
		for (const kind of CLAIM_PRIORITY) {
			if (this.claimantIds[kind] === webContentsId) {
				this.claimantIds[kind] = null;
				cleared = true;
			}
		}
		if (!cleared) return false;
		this.windowDestroyedClears += 1;
		if (previousKind != null && previousTarget === webContentsId) {
			this.noteRestored(previousKind);
		}
		this.noteTargetChange(previousTarget);
		return true;
	}

	public snapshot(): PcmTargetClaimSnapshot {
		return {
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
			voiceClaimantId: this.claimantIds.voice,
			discordClaimantId: this.claimantIds.discord,
			micTestClaimantId: this.claimantIds['mic-test'],
			counters: {
				targetClaims: this.targetClaims,
				voiceClaims: this.claims.voice,
				discordClaims: this.claims.discord,
				micTestClaims: this.claims['mic-test'],
				claimantReplacements: this.claimantReplacements,
				discordClaimsDeniedVoicePriority: this.discordClaimsDeniedVoicePriority,
				micTestClaimsDeniedVoicePriority: this.micTestClaimsDeniedVoicePriority,
				micTestClaimsDeniedDiscordPriority: this.micTestClaimsDeniedDiscordPriority,
				voicePreemptions: this.voicePreemptions,
				discordPreemptions: this.discordPreemptions,
				discordRestoredAfterVoice: this.discordRestoredAfterVoice,
				micTestRestoredAfterVoice: this.micTestRestoredAfterVoice,
				micTestRestoredAfterDiscord: this.micTestRestoredAfterDiscord,
				voiceReleases: this.releases.voice,
				discordReleases: this.releases.discord,
				micTestReleases: this.releases['mic-test'],
				targetStealsPrevented: this.targetStealsPrevented,
				windowDestroyedClears: this.windowDestroyedClears,
			},
		};
	}
}
