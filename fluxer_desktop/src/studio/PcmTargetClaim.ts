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
 *   bus 1   Master OUT      voice > mic-test > monitor (non-claim)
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
 * Monitor alone is the one non-claim destination: a window
 * with the mixer/settings Monitor surface open registers as
 * a bus-1 fallback so localMonitor-flagged Master frames are
 * audible with no call/mic-test claim. It is NOT a claim: it
 * never decides bus 2/252, never displaces voice/mic-test
 * (voice priority is absolute, share-only still needs its
 * voice claim + proof), a second Monitor window never steals
 * the first, and StudioIpc forwards to it only frames flagged
 * localMonitor, so publish/share PCM cannot be absorbed by
 * it. When voice/mic-test ends, the still-registered Monitor
 * window is the bus-1 destination again (voice return).
 *
 * Processing order (Fluxer priority) lives in StudioIpc:
 * bus 1/2 forward synchronously, the Discord send tap is
 * deferred one microtask, so within any engine chunk the
 * Fluxer frames are handed to the renderer before Discord
 * frames from the same chunk are queued to the adapter.
 */

export type PcmTargetClaimKind = 'voice' | 'discord' | 'mic-test';
/** Destination kinds: the claim kinds plus the non-claim
 * Monitor fallback (bus 1 only, lowest priority). */
export type PcmHubDestinationKind = PcmTargetClaimKind | 'monitor';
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
		| 'pcm-target-same-window-voice'
		| 'pcm-target-consumer-disqualified';
	/** Bus-1 destination (compat: the Fluxer Master circuit). */
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmHubDestinationKind | null;
	readonly destinations: PcmHubDestinations;
	/** Same denial already replied this episode: activity
	 * reports re-assert claims, so the caller logs once. */
	readonly denialRepeated: boolean;
	/** H-1: the refusal is returned to the claimant, not only
	 * logged in main. Who holds the kind, who waits, and
	 * whether THIS window is the standby, so a denied window
	 * can show named no-send instead of assuming it publishes.
	 * Ids are opaque small webContents ints (no titles/names). */
	readonly kind: PcmTargetClaimKind;
	readonly requestedWebContentsId: number;
	readonly ownerWebContentsId: number | null;
	readonly standbyWebContentsId: number | null;
	readonly standby: boolean;
	/** What THIS window actually occupies after the reply,
	 * named instead of inferred from owner ids. The residual
	 * this closes: a mic-test denied bus 1 by another window's
	 * voice is still recorded as the mic-test CLAIMANT (that
	 * occupancy is what restores it when voice releases), so
	 * claimed:false arrived with ownerWebContentsId === self
	 * and nothing said the denial had taken the kind -- a
	 * second mic-test window then met an unexplained
	 * same-kind owner, and a rolled-back badge recovery left
	 * the occupancy invisible. 'claimant-denied-voice-priority'
	 * is that state by name; it is not a live destination and
	 * forwards nothing while voice holds bus 1. */
	readonly occupancy: 'claimant' | 'claimant-denied-voice-priority' | 'standby' | 'none';
	/** Same-kind standby this claim displaced (third window:
	 * latest standby wins), or null. The displaced window used
	 * to vanish uncounted; now the reply names it and
	 * standbyDisplacements counts it. */
	readonly displacedStandbyWebContentsId: number | null;
	/** Consumer-lease enrichment (StudioIpc/PcmConsumerLease):
	 * present on automatic-refusal results and on claimed
	 * results re-elected provisionally. A claimed:true with
	 * provisional:true is NOT valid yet: real audio stays
	 * zero behind silent probes until primary-bus proof.
	 * recoverable:true means this window may start the
	 * one-click explicit recovery (no other claimant). */
	readonly consumerDisqualified?: boolean;
	readonly disqualifiedReason?: string | null;
	readonly provisional?: boolean;
	readonly recoverable?: boolean;
	readonly explicitRecoveryRequired?: boolean;
}

export interface PcmTargetClaimStatus {
	readonly kind: PcmTargetClaimKind;
	readonly ownerWebContentsId: number | null;
	readonly standbyWebContentsId: number | null;
	readonly isOwner: boolean;
	readonly isStandby: boolean;
	/** Consumer-lease enrichment (StudioIpc): isOwner:true
	 * with consumerDisqualified:true and provisional:false
	 * is a disqualified claimant serving by promotion, not
	 * a valid consumer; explicit recovery only. */
	readonly consumerDisqualified?: boolean;
	readonly provisional?: boolean;
	readonly recoverable?: boolean;
	readonly explicitRecoveryRequired?: boolean;
}

export interface PcmHubDestination {
	readonly webContentsId: number | null;
	readonly kind: PcmHubDestinationKind | null;
}
export interface PcmHubDestinations {
	readonly bus1: PcmHubDestination;
	readonly bus2: PcmHubDestination;
	readonly bus252: PcmHubDestination;
}

export interface PcmTargetClaimSnapshot {
	/** Bus-1 destination (compat fields). */
	readonly targetWebContentsId: number | null;
	readonly targetKind: PcmHubDestinationKind | null;
	readonly destinations: PcmHubDestinations;
	readonly voiceClaimantId: number | null;
	readonly discordClaimantId: number | null;
	readonly micTestClaimantId: number | null;
	readonly voiceStandbyId: number | null;
	readonly discordStandbyId: number | null;
	readonly micTestStandbyId: number | null;
	/** First registered non-claim Monitor window (bus-1 fallback), or null. */
	readonly monitorDestinationId: number | null;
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
		/** Denied mic-test claims that newly OCCUPIED the kind
		 * (claimant-denied-voice-priority), apart from re-asserts
		 * of an occupancy already held. */
		readonly micTestDeniedClaimantOccupancies: number;
		/** Same-kind standbys displaced by a later standby. */
		readonly standbyDisplacements: number;
		/** Holders displaced by a forced re-election while a
		 * standby already waited: the holder could not become
		 * standby and dropped out, counted not vanished. */
		readonly forcedDisplacedDropped: number;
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
		/** Non-claim Monitor fallback registrations (per window+source episode). */
		readonly monitorRegistrations: number;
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
	private micTestDeniedClaimantOccupancies = 0;
	private standbyDisplacements = 0;
	private forcedDisplacedDropped = 0;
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
	/** Ordered non-claim Monitor registrations, keyed
	 * `${source}:${windowId}` (mixer panel and settings
	 * embedded mixer in one window are two surfaces; closing
	 * one must not unregister the other). First window wins;
	 * later windows wait without stealing. */
	private readonly monitorRegistrationsByKey = new Map<string, number>();
	/** Window priority order (first window wins). Per-surface
	 * keys alone would demote a window whose mixer surface
	 * closes while its settings surface (registered later,
	 * behind another window) is still open. */
	private readonly monitorWindowOrder: Array<number> = [];
	private monitorRegistrations = 0;
	private leaseExpiries = 0;
	private leaseExpiryPromotions = 0;
	private forcedReElections = 0;
	private staleClaimClears = 0;

	/** First registered Monitor window, or null. Registration
	 * order is the no-steal rule: a later Monitor window only
	 * becomes the fallback when every earlier one closes. */
	public get monitorDestinationId(): number | null {
		for (const id of this.monitorWindowOrder) {
			if ([...this.monitorRegistrationsByKey.values()].includes(id)) return id;
		}
		return null;
	}

	private pruneMonitorWindowOrder(webContentsId: number): void {
		if ([...this.monitorRegistrationsByKey.values()].includes(webContentsId)) return;
		const index = this.monitorWindowOrder.indexOf(webContentsId);
		if (index >= 0) this.monitorWindowOrder.splice(index, 1);
	}

	public destinationFor(bus: PcmHubBus): PcmHubDestination {
		for (const kind of BUS_KINDS[bus]) {
			const id = this.claimantIds[kind];
			if (id != null) return {webContentsId: id, kind};
		}
		if (bus === 1) {
			const monitorId = this.monitorDestinationId;
			if (monitorId != null) return {webContentsId: monitorId, kind: 'monitor'};
		}
		return {webContentsId: null, kind: null};
	}

	/**
	 * Register a Monitor surface (mixer panel / settings
	 * embedded mixer) as the non-claim bus-1 fallback. Never
	 * a claim: voice/mic-test keep bus 1, bus 2/252 are
	 * untouched, and a second Monitor window does not steal
	 * the first. Returns true when this window is now the
	 * live bus-1 destination (Monitor alone arrival).
	 */
	public registerMonitorDestination(webContentsId: number, source = 'mixer'): boolean {
		const key = `${source}:${webContentsId}`;
		if (!this.monitorRegistrationsByKey.has(key)) {
			const previousBus1Id = this.targetWebContentsId;
			this.monitorRegistrationsByKey.set(key, webContentsId);
			if (!this.monitorWindowOrder.includes(webContentsId)) {
				this.monitorWindowOrder.push(webContentsId);
			}
			this.monitorRegistrations += 1;
			this.nonClaimantCountedIds.delete(webContentsId);
			this.noteBus1Change(previousBus1Id);
		}
		const destination = this.destinationFor(1);
		return destination.kind === 'monitor' && destination.webContentsId === webContentsId;
	}

	/** Monitor surface closed: drop only that source's
	 * registration; the next registered window (if any)
	 * becomes the fallback. Returns true when a registration
	 * was removed. */
	public unregisterMonitorDestination(webContentsId: number, source = 'mixer'): boolean {
		const key = `${source}:${webContentsId}`;
		if (!this.monitorRegistrationsByKey.has(key)) return false;
		const previousBus1Id = this.targetWebContentsId;
		this.monitorRegistrationsByKey.delete(key);
		this.pruneMonitorWindowOrder(webContentsId);
		this.noteBus1Change(previousBus1Id);
		return true;
	}

	/** Window gone / reloaded / renderer dead: every Monitor
	 * surface of that window is gone with it. */
	public clearMonitorDestinations(webContentsId: number): boolean {
		let removed = false;
		const previousBus1Id = this.targetWebContentsId;
		for (const [key, id] of [...this.monitorRegistrationsByKey]) {
			if (id === webContentsId) {
				this.monitorRegistrationsByKey.delete(key);
				removed = true;
			}
		}
		if (removed) {
			this.pruneMonitorWindowOrder(webContentsId);
			this.noteBus1Change(previousBus1Id);
		}
		return removed;
	}

	public destinations(): PcmHubDestinations {
		return {
			bus1: this.destinationFor(1),
			bus2: this.destinationFor(2),
			bus252: this.destinationFor(252),
		};
	}

	/** Bus-1 destination kind (compat). */
	public get targetKind(): PcmHubDestinationKind | null {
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
		kind: PcmTargetClaimKind,
		webContentsId: number,
		claimed: boolean,
		reason: PcmTargetClaimResult['reason'],
		denialRepeated = false,
		displacedStandbyWebContentsId: number | null = null,
	): PcmTargetClaimResult {
		const voiceId = this.claimantIds.voice;
		return {
			claimed,
			reason,
			denialRepeated,
			targetWebContentsId: this.targetWebContentsId,
			targetKind: this.targetKind,
			destinations: this.destinations(),
			kind,
			requestedWebContentsId: webContentsId,
			ownerWebContentsId: this.claimantIds[kind],
			standbyWebContentsId: this.standbyIds[kind],
			standby: this.standbyIds[kind] === webContentsId,
			occupancy:
				this.claimantIds[kind] === webContentsId
					? kind === 'mic-test' && voiceId != null && voiceId !== webContentsId
						? 'claimant-denied-voice-priority'
						: 'claimant'
					: this.standbyIds[kind] === webContentsId
						? 'standby'
						: 'none',
			displacedStandbyWebContentsId,
		};
	}

	public standbyId(kind: PcmTargetClaimKind): number | null {
		return this.standbyIds[kind];
	}

	/** Read-only claim status for a window (no claim side effect). */
	public status(kind: PcmTargetClaimKind, webContentsId: number): PcmTargetClaimStatus {
		return {
			kind,
			ownerWebContentsId: this.claimantIds[kind],
			standbyWebContentsId: this.standbyIds[kind],
			isOwner: this.claimantIds[kind] === webContentsId,
			isStandby: this.standbyIds[kind] === webContentsId,
		};
	}

	/** Lease / re-election evidence, kept out of snapshot().counters
	 * (that shape is the shared renderer wire contract). */
	public expiryCounters(): {
		leaseExpiries: number;
		leaseExpiryPromotions: number;
		forcedReElections: number;
		staleClaimClears: number;
	} {
		return {
			leaseExpiries: this.leaseExpiries,
			leaseExpiryPromotions: this.leaseExpiryPromotions,
			forcedReElections: this.forcedReElections,
			staleClaimClears: this.staleClaimClears,
		};
	}

	private noteBus1Change(previousId: number | null): void {
		if (this.targetWebContentsId !== previousId) this.targetClaims += 1;
	}

	private denial(
		kind: PcmTargetClaimKind,
		webContentsId: number,
		reason: PcmTargetClaimResult['reason'],
		displacedStandbyWebContentsId: number | null = null,
	): PcmTargetClaimResult {
		const key = `${kind}:${webContentsId}:${reason}`;
		const repeated = this.denialSignatures.has(key);
		this.denialSignatures.add(key);
		return this.result(kind, webContentsId, false, reason, repeated, displacedStandbyWebContentsId);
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
			let displacedStandby: number | null = null;
			if (this.standbyIds[kind] !== webContentsId) {
				// Latest standby wins, but the window it
				// replaces is named + counted, never vanished:
				// its next re-assert otherwise met a standby
				// slot silently held by a third window.
				displacedStandby = this.standbyIds[kind];
				if (displacedStandby != null) this.standbyDisplacements += 1;
				this.standbyIds[kind] = webContentsId;
				this.sameKindClaimsDenied += 1;
			}
			return this.denial(kind, webContentsId, 'pcm-target-same-kind-owner', displacedStandby);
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
					return this.result(kind, webContentsId, true, 'pcm-target-same-window-voice');
				}
			}
			return this.result(kind, webContentsId, true, 'pcm-target-claimed');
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
				// Occupancy is deliberate (voice release restores
				// this mic test) and now explicit: counted here,
				// named 'claimant-denied-voice-priority' in the
				// reply, and it forwards nothing while voice
				// holds bus 1 (destination priority, not claim).
				this.micTestDeniedClaimantOccupancies += 1;
				return this.denial(kind, webContentsId, 'pcm-target-voice-priority');
			}
			if (voiceId === webContentsId) {
				return this.result(kind, webContentsId, true, 'pcm-target-same-window-voice');
			}
		}
		return this.result(kind, webContentsId, true, 'pcm-target-claimed');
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
		const held =
			KINDS.some(
				(kind) => this.claimantIds[kind] === webContentsId || this.standbyIds[kind] === webContentsId,
			) || [...this.monitorRegistrationsByKey.values()].includes(webContentsId);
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
		for (const [key, id] of [...this.monitorRegistrationsByKey]) {
			if (id === webContentsId) {
				this.monitorRegistrationsByKey.delete(key);
				cleared = true;
			}
		}
		this.pruneMonitorWindowOrder(webContentsId);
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

	/**
	 * H-1 consumer-lease expiry for ONE kind: the holder proved
	 * it is not consuming (no acks, no subscriber, every
	 * subscriber threw/rejected, or explicit acceptance stopped).
	 * Clear only that kind and promote its standby, so a stale,
	 * reloaded or never-started consumer cannot silence the bus
	 * for the whole episode. The expired window is NOT kept as
	 * standby: it must re-claim through a fresh activity/join
	 * report, which is denied to standby while the promoted
	 * owner holds the kind. Returns the promoted id, if any.
	 */
	public expireKind(kind: PcmTargetClaimKind, webContentsId: number): number | null {
		if (this.claimantIds[kind] !== webContentsId) return null;
		this.denialSignatures.clear();
		const previousBus1Id = this.targetWebContentsId;
		const wasBus1Kind = this.targetKind;
		this.claimantIds[kind] = null;
		this.leaseExpiries += 1;
		this.promoteStandby(kind);
		if (this.claimantIds[kind] != null) this.leaseExpiryPromotions += 1;
		if (kind === 'voice' && wasBus1Kind === 'voice' && this.targetKind === 'mic-test') {
			this.micTestRestoredAfterVoice += 1;
		}
		this.noteBus1Change(previousBus1Id);
		return this.claimantIds[kind];
	}

	/** Window-level lease expiry (acks stopped entirely, or no
	 * bus was consumed): expire every kind it holds, promoting
	 * each standby. Standby entries of the dead window are
	 * dropped too, so it cannot be promoted back in. */
	public expireWindow(webContentsId: number): boolean {
		let changed = false;
		for (const kind of KINDS) {
			if (this.standbyIds[kind] === webContentsId) {
				this.standbyIds[kind] = null;
				changed = true;
			}
			if (this.claimantIds[kind] === webContentsId) {
				this.expireKind(kind, webContentsId);
				changed = true;
			}
		}
		return changed;
	}

	/**
	 * H-3 binding repair: activity ownership is the authority
	 * for voice / mic-test, so when the live activity owner is
	 * not the claimant (and is not consumer-disqualified, which
	 * the lease owner checks first) the claim is re-elected to
	 * the activity owner. The displaced holder becomes standby
	 * rather than vanishing, unless a standby already waits.
	 */
	public forceClaim(kind: PcmTargetClaimKind, webContentsId: number): boolean {
		if (this.claimantIds[kind] === webContentsId) return false;
		this.denialSignatures.clear();
		const previousBus1Id = this.targetWebContentsId;
		const displaced = this.claimantIds[kind];
		if (this.standbyIds[kind] === webContentsId) this.standbyIds[kind] = null;
		this.claimantIds[kind] = webContentsId;
		if (displaced != null && this.standbyIds[kind] == null) {
			this.standbyIds[kind] = displaced;
		} else if (displaced != null && this.standbyIds[kind] !== displaced) {
			// A standby already waits: the displaced holder
			// drops out of the kind entirely. Counted, so the
			// re-election evidence shows a window was lost.
			this.forcedDisplacedDropped += 1;
		}
		this.claims[kind] += 1;
		this.forcedReElections += 1;
		this.noteBus1Change(previousBus1Id);
		return true;
	}

	/** Claim held with no live activity past its deadline
	 * (stale standby promoted after leave, lost reload):
	 * clear claimant and standby, counted apart from lease
	 * expiry so the two mechanisms stay distinguishable. */
	public clearStaleKind(kind: PcmTargetClaimKind): boolean {
		if (this.claimantIds[kind] == null && this.standbyIds[kind] == null) return false;
		this.staleClaimClears += 1;
		this.releaseKind(kind);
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
			monitorDestinationId: this.monitorDestinationId,
			counters: {
				targetClaims: this.targetClaims,
				voiceClaims: this.claims.voice,
				discordClaims: this.claims.discord,
				micTestClaims: this.claims['mic-test'],
				sameKindClaimsDenied: this.sameKindClaimsDenied,
				standbyRestored: this.standbyRestored,
				micTestClaimsDeniedVoicePriority: this.micTestClaimsDeniedVoicePriority,
				micTestDeniedClaimantOccupancies: this.micTestDeniedClaimantOccupancies,
				standbyDisplacements: this.standbyDisplacements,
				forcedDisplacedDropped: this.forcedDisplacedDropped,
				voicePreemptions: this.voicePreemptions,
				micTestRestoredAfterVoice: this.micTestRestoredAfterVoice,
				voiceReleases: this.releases.voice,
				discordReleases: this.releases.discord,
				micTestReleases: this.releases['mic-test'],
				targetStealsPrevented: this.targetStealsPrevented,
				windowDestroyedClears: this.windowDestroyedClears,
				simultaneousBusClaims: this.simultaneousBusClaims,
				monitorRegistrations: this.monitorRegistrations,
			},
		};
	}
}

/**
 * Share-only (liveSharing without inCall) voice-claim ownership
 * (04 ruling: share-only requires claim + proof; Monitor alone
 * never claims, it is only the non-claim bus-1 fallback).
 * Bus 1/2 destinations are the voice kind, and
 * the engine already treats liveSharing as voice-live, but no
 * entry ever claimed for a share-only window, so its frames
 * dropped no-target. The screen-lease owner claims voice only
 * when no voice claimant exists (a live call in another window
 * is never stolen/standby-displaced); the claim is remembered
 * as share-acquired so share end / lease expiry releases only
 * it, and a later inCall from the same window converts it to a
 * plain voice claim. Proof is untouched: bus-2 separation
 * proof and publish gates still decide sounding.
 */
export class ShareOnlyVoiceClaim {
	private windowId: number | null = null;
	private claims = 0;
	private releases = 0;
	private deniedLiveVoice = 0;

	public get ownerWindowId(): number | null {
		return this.windowId;
	}

	/** Screen lease accepted liveSharing=true for this window.
	 * Returns true when the caller should claim voice now. */
	public noteLiveSharing(windowId: number, voiceClaimantId: number | null, inCall: boolean): boolean {
		if (voiceClaimantId === windowId) {
			// Call ended but share continues: adopt the live
			// claim as share-acquired so share end releases it.
			this.windowId = inCall ? null : windowId;
			return false;
		}
		if (inCall) return false;
		if (voiceClaimantId != null) {
			this.deniedLiveVoice += 1;
			return false;
		}
		this.windowId = windowId;
		this.claims += 1;
		return true;
	}

	/** inCall=true from a window: its claim is plain voice now. */
	public noteInCall(windowId: number): void {
		if (this.windowId === windowId) this.windowId = null;
	}

	/** True while a voice leave must NOT release: the same
	 * window is still live-sharing on the share claim. */
	public holdsDespiteLeave(windowId: number, liveSharing: boolean): boolean {
		return liveSharing && this.windowId === windowId;
	}

	/** Share ended / lease expired / window gone. Returns the
	 * window whose voice claim the caller should release. */
	public noteShareEnded(windowId?: number): number | null {
		if (this.windowId == null || (windowId != null && windowId !== this.windowId)) return null;
		const released = this.windowId;
		this.windowId = null;
		this.releases += 1;
		return released;
	}

	public counters(): {shareOnlyClaims: number; shareOnlyReleases: number; shareOnlyDeniedLiveVoice: number; shareOnlyOwnerWindowId: number | null} {
		return {
			shareOnlyClaims: this.claims,
			shareOnlyReleases: this.releases,
			shareOnlyDeniedLiveVoice: this.deniedLiveVoice,
			shareOnlyOwnerWindowId: this.windowId,
		};
	}
}
