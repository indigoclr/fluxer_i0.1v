// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PCM destination hub (main, single owner).
 *
 * One Master OUT signal, never duplicated per destination:
 * the engine emits bus 1 (Master OUT), bus 2 (direct share)
 * and the Discord tap (bus 252/253, main-side) from the same
 * master stage, and Discord receive arrives on bus 252.
 * The hub only decides WHICH renderer window each bus is
 * forwarded to, per bus, so no claimant can absorb another
 * bus's circuit:
 *
 *   bus 1   Master OUT      voice > mic-test
 *   bus 2   direct share    voice
 *   bus 252 Discord receive discord > voice (fallback player)
 *
 * A discord claim therefore never decides the bus-1/bus-2
 * destination (Fluxer publish cannot be absorbed by the
 * Discord window), a mic test never receives bus 252, and
 * voice + discord + mic test in different windows all live
 * simultaneously on their own buses. Same window claiming
 * several kinds receives each of its buses.
 *
 * Same-kind claims: the first claimant owns the kind; a
 * second window is denied by name (never an unconditional
 * replace/steal) and remembered as standby, restored when
 * the owner releases or its window is destroyed. A global
 * episode end (releaseKind: Discord leave/disconnect/off)
 * clears claimant and standby so nothing resurrects.
 * Non-claimant registrations (settings/DM/aux/bridgeState)
 * never claim; attempts are counted. No title-guess fallback.
 *
 * Processing order (Fluxer priority) lives in StudioIpc:
 * bus 1/2 forward synchronously, the Discord send tap is
 * deferred one microtask, so within any engine chunk the
 * Fluxer frames are handed to the renderer before Discord
 * frames from the same chunk are queued to the adapter.
 */

export type PcmTargetClaimKind = 'voice' | 'discord' | 'mic-test';
export type PcmHubBus = 1 | 2 | 252;

const BUS_KINDS: Readonly<Record<PcmHubBus, ReadonlyArray<PcmTargetClaimKind>>> = {
	1: ['voice', 'mic-test'],
	2: ['voice'],
	252: ['discord', 'voice'],
};
const KINDS: ReadonlyArray<PcmTargetClaimKind> = ['voice', 'discord', 'mic-test'];

export interface PcmTargetClaimResult {
	/** True when this window is a live destination for its kind. */
	readonly claimed: boolean;
	/** Named outcome; denial is never silent. */
	readonly reason:
		| 'pcm-target-claimed'
		| 'pcm-target-voice-priority'
		| 'pcm-target-same-kind-owner'
		| 'pcm-target-same-window-voice';
	/** Bus-1 destination (compat: the Fluxer Master circuit). */
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
	readonly destinations: PcmHubDestinations;
	/** Same denial already replied this episode: activity
	 * reports re-assert claims, so the caller logs once. */
	readonly denialRepeated: boolean;
}

export interface PcmHubDestination {
	readonly webContentsId: number | null;
	readonly kind: PcmTargetClaimKind | null;
}
export interface PcmHubDestinations {
	readonly bus1: PcmHubDestination;
	readonly bus2: PcmHubDestination;
	readonly bus252: PcmHubDestination;
}

export interface PcmTargetClaimSnapshot {
	/** Bus-1 destination (compat fields). */
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmTargetClaimKind | null;
	readonly destinations: PcmHubDestinations;
	readonly voiceClaimantId: number | null;
	readonly discordClaimantId: number | null;
	readonly micTestClaimantId: number | null;
	readonly voiceStandbyId: number | null;
	readonly discordStandbyId: number | null;
	readonly micTestStandbyId: number | null;
	readonly counters: {
		/** Bus-1 destination identity changes. */
		readonly targetClaims: number;
		readonly voiceClaims: number;
		readonly discordClaims: number;
		readonly micTestClaims: number;
		/** Same-kind second window denied (standby, no steal). */
		readonly sameKindClaimsDenied: number;
		/** Standby promoted on owner release/destroy. */
		readonly standbyRestored: number;
		/** Mic-test claims denied bus 1: voice owns another window. */
		readonly micTestClaimsDeniedVoicePriority: number;
		/** Voice claims that displaced a mic-test bus-1 target. */
		readonly voicePreemptions: number;
		/** Voice release/destroy restoring mic test on bus 1. */
		readonly micTestRestoredAfterVoice: number;
		readonly voiceReleases: number;
		readonly discordReleases: number;
		readonly micTestReleases: number;
		/** Non-claimant windows registered without a destination (once per window/episode, not per read). */
		readonly targetStealsPrevented: number;
		readonly windowDestroyedClears: number;
		/** Claims while another kind held a different bus (hub live). */
		readonly simultaneousBusClaims: number;
	};
}

export class PcmTargetClaim {
	private readonly claimantIds: Record<PcmTargetClaimKind, number | null> = {
		voice: null,
		discord: null,
		'mic-test': null,
	};
	private readonly standbyIds: Record<PcmTargetClaimKind, number | null> = {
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
	private sameKindClaimsDenied = 0;
	private standbyRestored = 0;
	private micTestClaimsDeniedVoicePriority = 0;
	private voicePreemptions = 0;
	private micTestRestoredAfterVoice = 0;
	private readonly releases: Record<PcmTargetClaimKind, number> = {
		voice: 0,
		discord: 0,
		'mic-test': 0,
	};
	private targetStealsPrevented = 0;
	/** Windows already counted as non-claimant registrations:
	 * bridge-state reads register the caller every time, so
	 * counting each read made the counter a poll count, not a
	 * steal-attempt count. Cleared when the window claims or
	 * is destroyed, so a later episode counts again. */
	private readonly nonClaimantCountedIds = new Set<number>();
	private readonly denialSignatures = new Set<string>();
	private windowDestroyedClears = 0;
	private simultaneousBusClaims = 0;

	public destinationFor(bus: PcmHubBus): PcmHubDestination {
		for (const kind of BUS_KINDS[bus]) {
			const id = this.claimantIds[kind];
			if (id != null) return {webContentsId: id, kind};
		}
		return {webContentsId: null, kind: null};
	}

	public destinations(): PcmHubDestinations {
		return {
			bus1: this.destinationFor(1),
			bus2: this.destinationFor(2),
			bus252: this.destinationFor(252),
		};
	}

	/** Bus-1 destination kind (compat). */
	public get targetKind(): PcmTargetClaimKind | null {
		return this.destinationFor(1).kind;
	}

	/** Bus-1 destination window (compat). */
	public get targetWebContentsId(): number | null {
		return this.destinationFor(1).webContentsId;
	}

	public claimantId(kind: PcmTargetClaimKind): number | null {
		return this.claimantIds[kind];
	}

	private result(
		claimed: boolean,
		reason: PcmTargetClaimResult['reason'],
		denialRepeated = false,
	): PcmTargetClaimResult {
		return {
			claimed,
			reason,
			denialRepeated,
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
			destinations: this.destinations(),
		};
	}

	private noteBus1Change(previousId: number | null): void {
		if (this.targetWebContentsId !== previousId) this.targetClaims += 1;
	}

	private denial(
		kind: PcmTargetClaimKind,
		webContentsId: number,
		reason: PcmTargetClaimResult['reason'],
	): PcmTargetClaimResult {
		const key = `${kind}:${webContentsId}:${reason}`;
		const repeated = this.denialSignatures.has(key);
		this.denialSignatures.add(key);
		return this.result(false, reason, repeated);
	}

	/** Claim a kind for a voice / discord / mic-test owner. */
	public claim(kind: PcmTargetClaimKind, webContentsId: number): PcmTargetClaimResult {
		this.nonClaimantCountedIds.delete(webContentsId);
		const previousBus1Id = this.targetWebContentsId;
		const previousBus1Kind = this.targetKind;
		const owner = this.claimantIds[kind];
		if (owner != null && owner !== webContentsId) {
			// Same kind, another window: denied by name, kept as
			// standby. Never an unconditional replace.
			if (this.standbyIds[kind] !== webContentsId) {
				this.standbyIds[kind] = webContentsId;
				this.sameKindClaimsDenied += 1;
			}
			return this.denial(kind, webContentsId, 'pcm-target-same-kind-owner');
		}
		if (owner === webContentsId) {
			// Re-claim must repeat the live truth, not a blanket
			// success: a mic test denied bus 1 by another window's
			// voice claim (or preempted by one) stays the kind's
			// claimant, so the old reply told a re-asserting
			// settings window it was the destination while voice
			// held bus 1. Counters do not move per re-claim: the
			// denial / preemption was counted when it happened.
			if (kind === 'mic-test') {
				const voiceId = this.claimantIds.voice;
				if (voiceId != null && voiceId !== webContentsId) {
					return this.denial(kind, webContentsId, 'pcm-target-voice-priority');
				}
				if (voiceId === webContentsId) {
					return this.result(true, 'pcm-target-same-window-voice');
				}
			}
			return this.result(true, 'pcm-target-claimed');
		}
		this.claimantIds[kind] = webContentsId;
		if (this.standbyIds[kind] === webContentsId) this.standbyIds[kind] = null;
		this.claims[kind] += 1;
		// Another kind already holding a different bus: the hub
		// is distributing simultaneously, counted as proof.
		if (KINDS.some((other) => other !== kind && this.claimantIds[other] != null)) {
			this.simultaneousBusClaims += 1;
		}
		if (kind === 'voice' && previousBus1Kind === 'mic-test' && previousBus1Id !== webContentsId) {
			this.voicePreemptions += 1;
		}
		this.noteBus1Change(previousBus1Id);
		if (kind === 'mic-test') {
			const voiceId = this.claimantIds.voice;
			if (voiceId != null && voiceId !== webContentsId) {
				this.micTestClaimsDeniedVoicePriority += 1;
				return this.denial(kind, webContentsId, 'pcm-target-voice-priority');
			}
			if (voiceId === webContentsId) {
				return this.result(true, 'pcm-target-same-window-voice');
			}
		}
		return this.result(true, 'pcm-target-claimed');
	}

	private promoteStandby(kind: PcmTargetClaimKind): void {
		const standby = this.standbyIds[kind];
		if (standby == null) return;
		this.standbyIds[kind] = null;
		this.claimantIds[kind] = standby;
		this.claims[kind] += 1;
		this.standbyRestored += 1;
	}

	/**
	 * Release one claimant/standby. Only the owning window
	 * releases its own claim; owner release promotes standby.
	 */
	public release(kind: PcmTargetClaimKind, webContentsId: number): boolean {
		this.denialSignatures.clear();
		if (this.standbyIds[kind] === webContentsId) {
			this.standbyIds[kind] = null;
			return true;
		}
		if (this.claimantIds[kind] !== webContentsId) return false;
		const previousBus1Id = this.targetWebContentsId;
		const wasBus1Kind = this.targetKind;
		this.claimantIds[kind] = null;
		this.releases[kind] += 1;
		this.promoteStandby(kind);
		if (kind === 'voice' && wasBus1Kind === 'voice' && this.targetKind === 'mic-test') {
			this.micTestRestoredAfterVoice += 1;
		}
		this.noteBus1Change(previousBus1Id);
		return true;
	}

	/**
	 * Global episode end: clear claimant AND standby of the
	 * kind, even when issued from a non-claimant window, so
	 * no stale claim keeps routing PCM to a dead owner and
	 * no standby resurrects a finished episode.
	 */
	public releaseKind(kind: PcmTargetClaimKind): boolean {
		this.denialSignatures.clear();
		if (this.claimantIds[kind] == null && this.standbyIds[kind] == null) return false;
		const previousBus1Id = this.targetWebContentsId;
		const wasBus1Kind = this.targetKind;
		this.claimantIds[kind] = null;
		this.standbyIds[kind] = null;
		this.releases[kind] += 1;
		// Same hop evidence as owner release / destruction: a
		// global voice episode end that hands bus 1 back to the
		// mic test is a restoration, not an uncounted reroute.
		if (kind === 'voice' && wasBus1Kind === 'voice' && this.targetKind === 'mic-test') {
			this.micTestRestoredAfterVoice += 1;
		}
		this.noteBus1Change(previousBus1Id);
		return true;
	}

	/** A non-claimant window registered; it never takes a bus. */
	public noteNonClaimantRegistration(webContentsId: number): void {
		// Claimant or standby, not only live destination: a mic
		// test preempted on bus 1 and a same-kind standby hold a
		// real claim, and their bridge-state reads were counted
		// as prevented steals, fabricating contention evidence.
		const held = KINDS.some(
			(kind) => this.claimantIds[kind] === webContentsId || this.standbyIds[kind] === webContentsId,
		);
		if (held || this.nonClaimantCountedIds.has(webContentsId)) return;
		this.nonClaimantCountedIds.add(webContentsId);
		this.targetStealsPrevented += 1;
	}

	/** Window gone: clear only its own claims, promote standbys. */
	public windowDestroyed(webContentsId: number): boolean {
		this.denialSignatures.clear();
		this.nonClaimantCountedIds.delete(webContentsId);
		const previousBus1Id = this.targetWebContentsId;
		const previousBus1Kind = this.targetKind;
		let cleared = false;
		for (const kind of KINDS) {
			if (this.standbyIds[kind] === webContentsId) {
				this.standbyIds[kind] = null;
				cleared = true;
			}
			if (this.claimantIds[kind] === webContentsId) {
				this.claimantIds[kind] = null;
				cleared = true;
				this.promoteStandby(kind);
			}
		}
		if (!cleared) return false;
		this.windowDestroyedClears += 1;
		if (previousBus1Kind === 'voice' && previousBus1Id === webContentsId && this.targetKind === 'mic-test') {
			this.micTestRestoredAfterVoice += 1;
		}
		this.noteBus1Change(previousBus1Id);
		return true;
	}

	public snapshot(): PcmTargetClaimSnapshot {
		return {
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
			destinations: this.destinations(),
			voiceClaimantId: this.claimantIds.voice,
			discordClaimantId: this.claimantIds.discord,
			micTestClaimantId: this.claimantIds['mic-test'],
			voiceStandbyId: this.standbyIds.voice,
			discordStandbyId: this.standbyIds.discord,
			micTestStandbyId: this.standbyIds['mic-test'],
			counters: {
				targetClaims: this.targetClaims,
				voiceClaims: this.claims.voice,
				discordClaims: this.claims.discord,
				micTestClaims: this.claims['mic-test'],
				sameKindClaimsDenied: this.sameKindClaimsDenied,
				standbyRestored: this.standbyRestored,
				micTestClaimsDeniedVoicePriority: this.micTestClaimsDeniedVoicePriority,
				voicePreemptions: this.voicePreemptions,
				micTestRestoredAfterVoice: this.micTestRestoredAfterVoice,
				voiceReleases: this.releases.voice,
				discordReleases: this.releases.discord,
				micTestReleases: this.releases['mic-test'],
				targetStealsPrevented: this.targetStealsPrevented,
				windowDestroyedClears: this.windowDestroyedClears,
				simultaneousBusClaims: this.simultaneousBusClaims,
			},
		};
	}
}
