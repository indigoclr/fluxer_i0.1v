// SPDX-License-Identifier: AGPL-3.0-or-later

import type {PcmTargetClaim, PcmTargetClaimKind} from '@electron/studio/PcmTargetClaim';

/**
 * Real PCM consumer proof, lease expiry and claim/activity
 * binding (main, 06 deep-audit H-1/H-2/H-3/D-2).
 *
 * The old chain proved intent, not consumption: a claim was
 * held for the whole episode however dead the window was,
 * "forwarded" counted before the credit gate even offered the
 * frame, and the preload acked frames nobody subscribed to or
 * every subscriber threw on. A stale, reloaded or never-started
 * consumer could therefore silence a bus with every counter
 * looking healthy.
 *
 * Now each hop is counted separately per bus (routing offered,
 * IPC actually sent, preload acked, consumer accepted) and the
 * preload ack carries the truth per frame:
 *
 *   accepted      a subscriber returned true (live consumer
 *                 handled it, intentional gate drops included)
 *   unprovenVoid  subscribers ran but returned void (legacy
 *                 callbacks: consumption is UNPROVEN, never
 *                 reported as proven, and never evicted on
 *                 suspicion alone)
 *   noSubscriber  nobody subscribed in that window
 *   allExceptions every subscriber threw
 *   allRejected   every subscriber returned false (not my bus
 *                 / not started / stopped)
 *
 * Recovery is evidence-based and finite, never a guess:
 * - Window lease: acks stop entirely, or every frame on every
 *   bus is bad (no-subscriber / all-exceptions / all-rejected),
 *   over a {@link PCM_CONSUMER_LEASE_MS} span of actual frames
 *   => the window's claims expire and standbys are promoted.
 *   The window demonstrably consumed nothing, so clearing it
 *   cannot hurt audio; a recovered window re-claims through its
 *   next activity/join report (denied to standby while a
 *   promoted owner holds the kind).
 * - Bus lease: one bus is proven dead (bad span, or explicit
 *   acceptance stopped with only bad outcomes since) while the
 *   window may still consume another bus => re-elect only when
 *   a standby exists for the owning kind; with no standby the
 *   bus stays in an explicit no-send / no-playback state instead
 *   of churning a possibly-working legacy consumer.
 * - Binding: activity ownership is the authority for voice /
 *   mic-test. A live activity owner that is not the claimant
 *   gets the claim re-elected to it, unless it is
 *   consumer-disqualified (just expired), which is named, not
 *   silently overridden. A claim with no live activity past
 *   {@link PCM_STALE_CLAIM_MS} is cleared (stale standby
 *   promoted after leave, lost reload).
 *
 * Spans are measured over frame evidence (last bad frame minus
 * first), never wall clock alone: speech ending on bus 252 must
 * not evict a consumer five seconds later.
 *
 * Diagnostics carry opaque small webContents ints and enum
 * reasons only: no titles, device names or personal data.
 */

export type PcmRendererBus = 1 | 2 | 252;
export const PCM_CONSUMER_LEASE_MS = 5_000;
export const PCM_CONSUMER_BAD_FRAMES = 20;
export const PCM_CONSUMER_UNACKED_FRAMES = 8;
export const PCM_STALE_CLAIM_MS = 10_000;
/** C-2 explicit recovery: while a disqualified consumer is
 * re-elected by an explicit user operation, only a throttled
 * silent probe on its PRIMARY bus may cross IPC until an
 * accepted ack proves consumption. Real audio forwarding is
 * zero before that proof and every withheld frame is counted
 * ('pre-proof' drops). The throttle lets a consumer that
 * subscribes after the operation (voice bridge start) still
 * prove itself, without forwarding audio to a dead one. */
export const PCM_EXPLICIT_PROBE_INTERVAL_MS = 100;
export type PcmExplicitOperation =
	| 'voice-join'
	| 'mic-test-start'
	| 'share-start'
	| 'discord-join'
	| 'discord-receiving-on';
export interface PcmExplicitEpisode {
	readonly kind: PcmTargetClaimKind;
	readonly webContentsId: number;
	readonly operation: PcmExplicitOperation;
	readonly episode: number;
	/** True while a previously disqualified consumer awaits
	 * primary-bus accepted proof; not valid until then. */
	readonly provisional: boolean;
	readonly started: boolean;
}
export type PcmForwardingDecision = 'forward' | 'probe' | 'drop-pre-proof';

const BUSES: ReadonlyArray<PcmRendererBus> = [1, 2, 252];
/** C-1: each kind's primary bus (Master send / Discord
 * receive). Proof on a secondary bus of the same kind never
 * keeps a proven-dead PRIMARY bus in place. */
const PRIMARY_BUS: Readonly<Record<PcmTargetClaimKind, PcmRendererBus>> = {
	voice: 1,
	'mic-test': 1,
	discord: 252,
};
const KINDS: ReadonlyArray<PcmTargetClaimKind> = ['voice', 'discord', 'mic-test'];

export type PcmDropReason =
	| 'no-target'
	| 'target-destroyed'
	| 'activity-gate'
	| 'share-gate'
	| 'ipc-send-exception'
	| 'stale-credit-flush'
	| 'pre-proof';

export interface PcmAckOutcome {
	readonly count: number;
	readonly accepted: number;
	readonly unprovenVoid: number;
	readonly noSubscriber: number;
	readonly allExceptions: number;
	readonly allRejected: number;
	readonly subscriberExceptions: number;
	/** Same-window identity evidence: true returns from a
	 * wrong-role / superseded / unbound subscriber. Counted,
	 * never consumer proof. Absent on old preloads. */
	readonly wrongRoleAccepted?: number;
	readonly supersededAccepted?: number;
	readonly unboundAccepted?: number;
}

/**
 * Validate a preload ack outcome. An old preload (count only)
 * is unproven, never accepted. Outcome counts are clamped to
 * the frame count; a malformed surplus cannot fabricate proof,
 * and any unaccounted remainder is unproven.
 */
export function normalizePcmAckOutcome(raw: unknown, count: number): PcmAckOutcome {
	const record = raw != null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	const whole = (value: unknown): number =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
	let remaining = Math.max(0, Math.floor(count));
	const take = (value: unknown): number => {
		const taken = Math.min(remaining, whole(value));
		remaining -= taken;
		return taken;
	};
	// Bad outcomes are taken first: a malformed ack must not be
	// able to spend the whole count on fabricated acceptance.
	const noSubscriber = take(record.noSubscriber);
	const allExceptions = take(record.allExceptions);
	const allRejected = take(record.allRejected);
	const accepted = take(record.accepted);
	const unprovenVoid = take(record.unprovenVoid) + remaining;
	return {
		count: Math.max(0, Math.floor(count)),
		accepted,
		unprovenVoid,
		noSubscriber,
		allExceptions,
		allRejected,
		subscriberExceptions: whole(record.subscriberExceptions),
		wrongRoleAccepted: whole(record.wrongRoleAccepted),
		supersededAccepted: whole(record.supersededAccepted),
		unboundAccepted: whole(record.unboundAccepted),
	};
}

interface BusTotals {
	routingOfferedFrames: number;
	ipcSentFrames: number;
	preloadAckedFrames: number;
	consumerAcceptedFrames: number;
	unprovenVoidFrames: number;
	noSubscriberFrames: number;
	allExceptionFrames: number;
	allRejectedFrames: number;
	subscriberExceptions: number;
	wrongRoleAcceptedFrames: number;
	supersededAcceptedFrames: number;
	unboundAcceptedFrames: number;
	/** Acked frames beyond what was sent to that window+bus:
	 * unbound acks fabricate no proof and count here. */
	overAckFrames: number;
	/** Episode-scoped hops (resetBusEpisode), aligned with the
	 * Discord adapter's per-join/receiving hop counters so a
	 * first-zero chain never mixes cumulative with episode. */
	episodeOfferedFrames: number;
	episodeIpcSentFrames: number;
	episodeAckedFrames: number;
	episodeAcceptedFrames: number;
	/** Silent explicit-recovery probes actually sent / frames
	 * withheld before proof, per bus. Probes are not audio
	 * forwarding; StudioIpc excludes them from forwarded. */
	probeIpcSentFrames: number;
	preProofDroppedFrames: number;
	readonly droppedByReason: Record<PcmDropReason, number>;
	lastOfferedAtMs: number | null;
	lastIpcSentAtMs: number | null;
	lastAckAtMs: number | null;
	lastAcceptedAtMs: number | null;
}

interface WindowLease {
	lastSentAtMs: number | null;
	lastAckAtMs: number | null;
	sentSinceAck: number;
	firstUnackedAtMs: number | null;
	badFrames: number;
	badSinceMs: number | null;
	lastBadAtMs: number | null;
	reloads: number;
	lastReloadAtMs: number | null;
}

interface WindowBusLease {
	lastSentAtMs: number | null;
	lastAckAtMs: number | null;
	sentSinceAck: number;
	firstUnackedAtMs: number | null;
	/** C-2: destination kind the unacked frames were routed
	 * to at SEND time (null = no claim kind / non-claim
	 * destination). Re-qualification follows this kind, never
	 * whatever kind happens to own the bus when the ack
	 * lands. Ambiguous once a second kind joins the unacked
	 * pool: an aggregate ack cannot say which kind's frames
	 * were accepted, so it re-qualifies nobody. */
	unackedKind: string | null;
	unackedKindAmbiguous: boolean;
	lastAcceptedAtMs: number | null;
	sentSinceAccepted: number;
	badSinceAccepted: number;
	unprovenSinceAccepted: number;
	badFrames: number;
	badSinceMs: number | null;
	lastBadAtMs: number | null;
}

export interface PcmLeaseEvent {
	readonly scope: 'window' | 'kind' | 'stale' | 'binding';
	readonly kind: PcmTargetClaimKind | null;
	/** Dead bus for kind-scope expiry (credit-lane forget); else null. */
	readonly bus: PcmRendererBus | null;
	readonly webContentsId: number | null;
	readonly reason: string;
	readonly promotedWebContentsId: number | null;
	/** Binding re-election: claimant displaced to standby (C-4 lane forget). */
	readonly displacedWebContentsId?: number | null;
	readonly atMs: number;
}

export interface PcmKindActivity {
	readonly live: boolean;
	/** False for discord: sending/receiving is main-owned, there
	 * is no renderer activity owner to bind to. */
	readonly ownerKnown: boolean;
	readonly ownerWebContentsId: number | null;
}

function newBusTotals(): BusTotals {
	return {
		routingOfferedFrames: 0,
		ipcSentFrames: 0,
		preloadAckedFrames: 0,
		consumerAcceptedFrames: 0,
		unprovenVoidFrames: 0,
		noSubscriberFrames: 0,
		allExceptionFrames: 0,
		allRejectedFrames: 0,
		subscriberExceptions: 0,
		wrongRoleAcceptedFrames: 0,
		supersededAcceptedFrames: 0,
		unboundAcceptedFrames: 0,
		overAckFrames: 0,
		episodeOfferedFrames: 0,
		episodeIpcSentFrames: 0,
		episodeAckedFrames: 0,
		episodeAcceptedFrames: 0,
		probeIpcSentFrames: 0,
		preProofDroppedFrames: 0,
		droppedByReason: {
			'no-target': 0,
			'target-destroyed': 0,
			'activity-gate': 0,
			'share-gate': 0,
			'ipc-send-exception': 0,
			'stale-credit-flush': 0,
			'pre-proof': 0,
		},
		lastOfferedAtMs: null,
		lastIpcSentAtMs: null,
		lastAckAtMs: null,
		lastAcceptedAtMs: null,
	};
}

export class PcmConsumerLease {
	private readonly claim: PcmTargetClaim;
	private readonly buses: Record<PcmRendererBus, BusTotals> = {
		1: newBusTotals(),
		2: newBusTotals(),
		252: newBusTotals(),
	};
	private readonly windows = new Map<number, WindowLease>();
	private readonly windowBuses = new Map<string, WindowBusLease>();
	/** `${kind}:${id}` -> why that window may not be force-bound. */
	private readonly disqualified = new Map<string, {reason: string; atMs: number}>();
	private readonly mismatches = new Map<
		PcmTargetClaimKind,
		{name: string; sinceMs: number}
	>();
	private readonly events: Array<PcmLeaseEvent> = [];
	/** Automatic (poll/activity re-assert) claims refused for a
	 * consumer-disqualified window: expiry must not be undone
	 * by the next automatic report. Explicit user join /
	 * receiving-on clears the disqualification instead. */
	private automaticClaimRefusals = 0;
	/** C-2 explicit episodes: `${kind}:${id}` -> provisional
	 * recovery awaiting primary-bus proof. The disqualification
	 * stays set the whole time; the explicit operation only
	 * permits re-election + probes, never validity by wiring. */
	private readonly provisional = new Map<
		string,
		{operation: PcmExplicitOperation; episode: number; atMs: number; lastProbeAtMs: number | null; probesSent: number}
	>();
	private readonly explicitEpisodeSeq = new Map<string, number>();
	private explicitEpisodes = 0;
	private provisionalEpisodes = 0;
	private provisionalProofs = 0;
	private lastAutomaticClaimRefusal: {kind: PcmTargetClaimKind; webContentsId: number; atMs: number} | null = null;
	private eventCounts: Record<string, number> = {};

	constructor(claim: PcmTargetClaim) {
		this.claim = claim;
	}

	private window(id: number): WindowLease {
		let state = this.windows.get(id);
		if (state == null) {
			state = {
				lastSentAtMs: null,
				lastAckAtMs: null,
				sentSinceAck: 0,
				firstUnackedAtMs: null,
				badFrames: 0,
				badSinceMs: null,
				lastBadAtMs: null,
				reloads: 0,
				lastReloadAtMs: null,
			};
			this.windows.set(id, state);
		}
		return state;
	}

	private windowBus(id: number, bus: PcmRendererBus): WindowBusLease {
		const key = `${id}:${bus}`;
		let state = this.windowBuses.get(key);
		if (state == null) {
			state = {
				lastSentAtMs: null,
				lastAckAtMs: null,
				sentSinceAck: 0,
				firstUnackedAtMs: null,
				unackedKind: null,
				unackedKindAmbiguous: false,
				lastAcceptedAtMs: null,
				sentSinceAccepted: 0,
				badSinceAccepted: 0,
				unprovenSinceAccepted: 0,
				badFrames: 0,
				badSinceMs: null,
				lastBadAtMs: null,
			};
			this.windowBuses.set(key, state);
		}
		return state;
	}

	private note(event: PcmLeaseEvent): PcmLeaseEvent {
		this.events.push(event);
		if (this.events.length > 16) this.events.shift();
		this.eventCounts[event.reason] = (this.eventCounts[event.reason] ?? 0) + 1;
		return event;
	}

	/** A frame was presented to routing (before target/gate). */
	/** Start a fresh episode scope for one bus (Discord join /
	 * receiving enable, where the adapter resets its hops). */
	resetBusEpisode(bus: PcmRendererBus): void {
		const totals = this.buses[bus];
		totals.episodeOfferedFrames = 0;
		totals.episodeIpcSentFrames = 0;
		totals.episodeAckedFrames = 0;
		totals.episodeAcceptedFrames = 0;
	}

	isDisqualified(kind: PcmTargetClaimKind, id: number): boolean {
		return this.disqualified.has(`${kind}:${id}`);
	}

	/** Automatic claim attempt by a disqualified window: refuse
	 * and count, so the bypass attempt itself is evidence. */
	noteAutomaticClaimRefused(kind: PcmTargetClaimKind, id: number, nowMs: number): void {
		this.automaticClaimRefusals += 1;
		this.lastAutomaticClaimRefusal = {kind, webContentsId: id, atMs: nowMs};
	}

	/**
	 * C-2 explicit operation binding (voice join, mic-test
	 * start, share start, Discord join / receiving on): the
	 * ONLY way a consumer-disqualified window may be
	 * re-elected. Automatic activity/poll/re-election reports
	 * never call this. It starts a NEW episode and, when the
	 * window was disqualified, a provisional recovery: the
	 * disqualification is NOT cleared here, re-election alone
	 * is not proof, and validity returns only on an accepted
	 * ack for this kind on its primary bus (noteAck). Before
	 * that proof, forwardingDecision withholds real audio
	 * (counted) and allows only throttled silent probes.
	 * Idempotent while provisional: a repeated explicit flag
	 * in the same episode neither resets the probe throttle
	 * nor mints a new episode.
	 */
	beginExplicitEpisode(
		kind: PcmTargetClaimKind,
		id: number,
		operation: PcmExplicitOperation,
		nowMs: number,
	): PcmExplicitEpisode {
		const key = `${kind}:${id}`;
		const existing = this.provisional.get(key);
		if (existing != null) {
			return {kind, webContentsId: id, operation: existing.operation, episode: existing.episode, provisional: true, started: false};
		}
		const episode = (this.explicitEpisodeSeq.get(key) ?? 0) + 1;
		this.explicitEpisodeSeq.set(key, episode);
		this.explicitEpisodes += 1;
		const provisional = this.disqualified.has(key);
		if (provisional) {
			this.provisional.set(key, {operation, episode, atMs: nowMs, lastProbeAtMs: null, probesSent: 0});
			this.provisionalEpisodes += 1;
			// New episode hops: pre-proof zeros must not be
			// masked by the dead episode's cumulative proof.
			this.resetBusEpisode(PRIMARY_BUS[kind]);
		}
		return {kind, webContentsId: id, operation, episode, provisional, started: true};
	}

	isProvisional(kind: PcmTargetClaimKind, id: number): boolean {
		return this.provisional.has(`${kind}:${id}`);
	}

	/** Explicit episode aborted before it could serve (Discord
	 * join/receiving failure): provisional ends, the
	 * disqualification remains for the next explicit attempt. */
	endExplicitEpisode(kind: PcmTargetClaimKind, id: number): void {
		this.provisional.delete(`${kind}:${id}`);
	}

	/** Global episode end for a kind (Discord leave /
	 * disconnect / receiving off): provisional recoveries end
	 * with it; disqualifications are reconcile's to clear. */
	endExplicitEpisodesForKind(kind: PcmTargetClaimKind): void {
		for (const key of [...this.provisional.keys()]) {
			if (key.startsWith(`${kind}:`)) this.provisional.delete(key);
		}
	}

	/**
	 * Forwarding gate for a routed frame. Non-provisional
	 * destinations forward normally. A provisional destination
	 * forwards ZERO real audio before proof: non-primary buses
	 * and primary frames inside the probe interval drop
	 * counted ('pre-proof'); one primary frame per interval
	 * may cross as a silent probe (caller zeroes samples and
	 * excludes it from forwarded counters).
	 */
	forwardingDecision(
		bus: PcmRendererBus,
		kind: PcmTargetClaimKind | 'monitor' | null,
		id: number,
		nowMs: number,
	): PcmForwardingDecision {
		if (kind == null || kind === 'monitor') return 'forward';
		const state = this.provisional.get(`${kind}:${id}`);
		if (state == null) return 'forward';
		if (
			bus === PRIMARY_BUS[kind] &&
			(state.lastProbeAtMs == null || nowMs - state.lastProbeAtMs >= PCM_EXPLICIT_PROBE_INTERVAL_MS)
		) {
			state.lastProbeAtMs = nowMs;
			return 'probe';
		}
		this.buses[bus].preProofDroppedFrames += 1;
		this.noteDrop(bus, 'pre-proof');
		return 'drop-pre-proof';
	}

	/**
	 * Flush-time recheck for a credit-queued frame (max
	 * queueFrames per lane). Offer-time forwardingDecision is
	 * not proof at flush time: between offer and the ack /
	 * credit-lease reset that flushes the queue, the consumer
	 * may have been disqualified, entered a provisional
	 * explicit episode, or lost the bus to another kind in
	 * the same window. Sending then would leak up to 4 real
	 * frames to an unproven/disqualified consumer (and its
	 * accepted ack could fabricate the proof that opens
	 * forwarding). Recheck destination identity + kind +
	 * disqualification/provisional state per frame; drops
	 * are counted by name. A silent probe may still cross
	 * while provisional (it was throttled at offer); a probe
	 * whose episode already proved/ended is dropped, never
	 * sent as ordinary audio. No probe-throttle side effect.
	 */
	creditFlushDecision(
		bus: PcmRendererBus,
		frame: {
			readonly claimKind?: PcmTargetClaimKind | 'monitor' | null;
			readonly preProofProbe?: boolean;
			readonly localMonitor?: boolean;
		},
		id: number,
	): 'send' | 'drop-pre-proof' | 'drop-no-target' {
		const destination = this.claim.destinationFor(bus);
		if (destination.webContentsId !== id || destination.kind == null) {
			this.noteDrop(bus, 'no-target');
			return 'drop-no-target';
		}
		if (frame.claimKind != null && frame.claimKind !== destination.kind) {
			// Same window, different kind now owns the bus:
			// the queued frame was routed for the old kind's
			// consumer and must not sound/prove for the new.
			this.noteDrop(bus, 'stale-credit-flush');
			return 'drop-no-target';
		}
		if (destination.kind === 'monitor') {
			if (frame.localMonitor !== true || frame.preProofProbe === true) {
				this.noteDrop(bus, 'no-target');
				return 'drop-no-target';
			}
			return 'send';
		}
		const key = `${destination.kind}:${id}`;
		const provisional = this.provisional.has(key);
		if (frame.preProofProbe === true) {
			if (provisional && bus === PRIMARY_BUS[destination.kind]) return 'send';
			this.noteDrop(bus, 'pre-proof');
			return 'drop-pre-proof';
		}
		if (provisional || this.disqualified.has(key)) {
			this.buses[bus].preProofDroppedFrames += 1;
			this.noteDrop(bus, 'pre-proof');
			return 'drop-pre-proof';
		}
		return 'send';
	}

	noteOffered(bus: PcmRendererBus, nowMs: number): void {
		const totals = this.buses[bus];
		totals.routingOfferedFrames += 1;
		totals.episodeOfferedFrames += 1;
		totals.lastOfferedAtMs = nowMs;
	}

	noteDrop(bus: PcmRendererBus, reason: PcmDropReason): void {
		this.buses[bus].droppedByReason[reason] += 1;
	}

	/** webContents.send actually returned for this frame. */
	noteIpcSent(id: number, bus: PcmRendererBus, nowMs: number, options?: {readonly probe?: boolean}): void {
		const totals = this.buses[bus];
		if (options?.probe === true) {
			totals.probeIpcSentFrames += 1;
			const destination = this.claim.destinationFor(bus);
			if (destination.webContentsId === id && destination.kind != null && destination.kind !== 'monitor') {
				const state = this.provisional.get(`${destination.kind}:${id}`);
				if (state != null) state.probesSent += 1;
			}
		}
		totals.ipcSentFrames += 1;
		totals.episodeIpcSentFrames += 1;
		totals.lastIpcSentAtMs = nowMs;
		const windowBus = this.windowBus(id, bus);
		// C-2: bind the frame to the claim kind it was routed
		// under, in this window, at send time. A frame sent to
		// a window that is not the current destination (stale
		// credit-lane flush) carries no kind proof at all.
		const destination = this.claim.destinationFor(bus);
		const sentKind =
			destination.webContentsId === id && destination.kind != null ? destination.kind : null;
		if (windowBus.sentSinceAck === 0) {
			windowBus.unackedKind = sentKind;
			windowBus.unackedKindAmbiguous = false;
		} else if (sentKind !== windowBus.unackedKind) {
			windowBus.unackedKindAmbiguous = true;
		}
		for (const state of [this.window(id), windowBus]) {
			state.lastSentAtMs = nowMs;
			if (state.sentSinceAck === 0) state.firstUnackedAtMs = nowMs;
			state.sentSinceAck += 1;
		}
		windowBus.sentSinceAccepted += 1;
	}

	/** Truthful preload ack: credit is released by the caller for
	 * every acked frame (the IPC queue did drain); health here
	 * follows the outcome, never the ack alone. */
	noteAck(id: number, bus: PcmRendererBus, outcome: PcmAckOutcome, nowMs: number): void {
		const totals = this.buses[bus];
		const windowBus = this.windowBuses.get(`${id}:${bus}`);
		// Bind the ack to frames actually sent to this window+bus
		// and not yet acked. An unbound/over-ack (never sent,
		// already acked, expired/reloaded lane) must fabricate
		// no acceptance, clear no bad streak and re-qualify no
		// disqualified window; the excess is counted by name.
		const bound = Math.min(
			Math.max(0, Math.floor(outcome.count)),
			windowBus?.sentSinceAck ?? 0,
		);
		totals.overAckFrames += Math.max(0, Math.floor(outcome.count)) - bound;
		if (bound === 0 || windowBus == null) return;
		// Spend the bound on bad/unproven outcomes first: surplus
		// acceptance is the claim that needs proof, so it is the
		// first thing an over-ack loses.
		let remaining = bound;
		const take = (value: number): number => {
			const taken = Math.min(remaining, Math.max(0, Math.floor(value)));
			remaining -= taken;
			return taken;
		};
		const noSubscriber = take(outcome.noSubscriber);
		const allExceptions = take(outcome.allExceptions);
		const allRejected = take(outcome.allRejected);
		let unprovenVoid = take(outcome.unprovenVoid);
		const accepted = take(outcome.accepted);
		// Any unaccounted remainder is unproven, never accepted.
		unprovenVoid += remaining;
		totals.preloadAckedFrames += bound;
		totals.episodeAckedFrames += bound;
		totals.consumerAcceptedFrames += accepted;
		totals.episodeAcceptedFrames += accepted;
		totals.unprovenVoidFrames += unprovenVoid;
		totals.noSubscriberFrames += noSubscriber;
		totals.allExceptionFrames += allExceptions;
		totals.allRejectedFrames += allRejected;
		totals.subscriberExceptions += Math.max(0, Math.floor(outcome.subscriberExceptions));
		totals.wrongRoleAcceptedFrames += Math.max(0, Math.floor(outcome.wrongRoleAccepted ?? 0));
		totals.supersededAcceptedFrames += Math.max(0, Math.floor(outcome.supersededAccepted ?? 0));
		totals.unboundAcceptedFrames += Math.max(0, Math.floor(outcome.unboundAccepted ?? 0));
		totals.lastAckAtMs = nowMs;
		if (accepted > 0) totals.lastAcceptedAtMs = nowMs;
		const bad = noSubscriber + allExceptions + allRejected;
		const consumedOrUnproven = accepted + unprovenVoid;
		const window = this.window(id);
		for (const state of [window, windowBus]) {
			state.lastAckAtMs = nowMs;
			// Partial acks release only what they ack: resetting
			// to zero let a 1-frame ack hide a stopped lane.
			state.sentSinceAck = Math.max(0, state.sentSinceAck - bound);
			if (state.sentSinceAck === 0) state.firstUnackedAtMs = null;
			if (consumedOrUnproven > 0) {
				state.badFrames = 0;
				state.badSinceMs = null;
				state.lastBadAtMs = null;
			} else if (bad > 0) {
				if (state.badFrames === 0) state.badSinceMs = nowMs;
				state.badFrames += bad;
				state.lastBadAtMs = nowMs;
			}
		}
		if (accepted > 0) {
			windowBus.lastAcceptedAtMs = nowMs;
			windowBus.sentSinceAccepted = 0;
			windowBus.badSinceAccepted = 0;
			windowBus.unprovenSinceAccepted = 0;
			// C-2: proven acceptance re-qualifies ONLY the claim
			// kind the acked frames were routed to at send time,
			// in this window, and only while that kind still owns
			// the bus here. Clearing every kind that can own the
			// bus let a mic-test acceptance on bus 1 silently
			// re-qualify a disqualified voice consumer (bus 252:
			// discord acceptance re-qualified voice, and vice
			// versa); keying on the ack-time destination alone
			// had the same hole across a kind change between
			// routing and ack (voice frames acked after mic-test
			// took bus 1 in the same window cleared mic-test).
			// A mixed-kind unacked pool is ambiguous and clears
			// nobody; non-claim destinations hold no
			// disqualification to clear.
			const destination = this.claim.destinationFor(bus);
			if (
				!windowBus.unackedKindAmbiguous &&
				windowBus.unackedKind != null &&
				(KINDS as ReadonlyArray<string>).includes(windowBus.unackedKind) &&
				destination.webContentsId === id &&
				destination.kind === windowBus.unackedKind
			) {
				const kind = windowBus.unackedKind as PcmTargetClaimKind;
				const key = `${kind}:${id}`;
				if (this.provisional.has(key)) {
					// Explicit episode: valid only after proof
					// on the kind's PRIMARY bus. Secondary-bus
					// acceptance (share bus 2, voice fallback
					// bus 252) never validates a provisional
					// Master/receive consumer.
					if (bus === PRIMARY_BUS[kind]) {
						this.provisional.delete(key);
						this.disqualified.delete(key);
						this.provisionalProofs += 1;
					}
				} else {
					this.disqualified.delete(key);
				}
			}
		} else {
			windowBus.badSinceAccepted += bad;
			windowBus.unprovenSinceAccepted += unprovenVoid;
		}
		if (windowBus.sentSinceAck === 0) {
			windowBus.unackedKind = null;
			windowBus.unackedKindAmbiguous = false;
		}
	}

	/** Main-frame navigation: subscribers are gone until the page
	 * re-runs. Reset evidence timers (grace from the reload, not
	 * from before it) and count it; frames after the reload build
	 * a fresh bad span if the consumer never comes back. */
	noteReload(id: number, nowMs: number): void {
		const window = this.window(id);
		window.reloads += 1;
		window.lastReloadAtMs = nowMs;
		window.sentSinceAck = 0;
		window.firstUnackedAtMs = null;
		window.badFrames = 0;
		window.badSinceMs = null;
		window.lastBadAtMs = null;
		for (const bus of BUSES) {
			const state = this.windowBuses.get(`${id}:${bus}`);
			if (state == null) continue;
			state.sentSinceAck = 0;
			state.firstUnackedAtMs = null;
			state.unackedKind = null;
			state.unackedKindAmbiguous = false;
			state.badFrames = 0;
			state.badSinceMs = null;
			state.lastBadAtMs = null;
			state.sentSinceAccepted = 0;
			state.badSinceAccepted = 0;
			state.unprovenSinceAccepted = 0;
			state.lastAcceptedAtMs = null;
		}
	}

	/** Renderer process gone: no consumer can exist in that
	 * window. Expire at once instead of waiting out a lease. */
	noteRendererGone(id: number, nowMs: number): Array<PcmLeaseEvent> {
		const held = KINDS.filter((kind) => this.claim.claimantId(kind) === id);
		if (held.length === 0 && !KINDS.some((kind) => this.claim.standbyId(kind) === id)) {
			return [];
		}
		this.claim.expireWindow(id);
		return [
			this.note({
				scope: 'window',
				kind: null,
				bus: null,
				webContentsId: id,
				reason: 'consumer-renderer-process-gone',
				promotedWebContentsId: null,
				atMs: nowMs,
			}),
		];
	}

	forgetWindow(id: number): void {
		this.windows.delete(id);
		for (const bus of BUSES) this.windowBuses.delete(`${id}:${bus}`);
		for (const kind of KINDS) {
			this.disqualified.delete(`${kind}:${id}`);
			this.provisional.delete(`${kind}:${id}`);
		}
	}

	private static badSpanProven(state: {
		badFrames: number;
		badSinceMs: number | null;
		lastBadAtMs: number | null;
	}): boolean {
		return (
			state.badFrames >= PCM_CONSUMER_BAD_FRAMES &&
			state.badSinceMs != null &&
			state.lastBadAtMs != null &&
			state.lastBadAtMs - state.badSinceMs >= PCM_CONSUMER_LEASE_MS
		);
	}

	private static ackStopped(state: {
		sentSinceAck: number;
		firstUnackedAtMs: number | null;
		lastSentAtMs: number | null;
	}): boolean {
		return (
			state.sentSinceAck >= PCM_CONSUMER_UNACKED_FRAMES &&
			state.firstUnackedAtMs != null &&
			state.lastSentAtMs != null &&
			state.lastSentAtMs - state.firstUnackedAtMs >= PCM_CONSUMER_LEASE_MS
		);
	}

	/** Expire proven-dead consumers; returns what changed so the
	 * caller can broadcast and forget credit lanes. */
	evaluate(nowMs: number): Array<PcmLeaseEvent> {
		const changed: Array<PcmLeaseEvent> = [];
		const holders = new Set<number>();
		for (const kind of KINDS) {
			const id = this.claim.claimantId(kind);
			if (id != null) holders.add(id);
		}
		for (const id of holders) {
			const window = this.windows.get(id);
			if (window == null) continue;
			// Window ack-stop only when NO bus lane acked during
			// the span: sentSinceAck aggregates lanes, so one
			// dead lane beside a healthy acking lane used to
			// expire the whole window (killing the proven kind)
			// instead of letting the bus lease re-elect only
			// the dead lane's kind.
			const ackAliveElsewhere =
				window.lastSentAtMs != null &&
				BUSES.some((bus) => {
					const lane = this.windowBuses.get(`${id}:${bus}`);
					return (
						lane?.lastAckAtMs != null &&
						window.lastSentAtMs != null &&
						window.lastSentAtMs - lane.lastAckAtMs < PCM_CONSUMER_LEASE_MS &&
						!PcmConsumerLease.ackStopped(lane)
					);
				});
			const reason =
				PcmConsumerLease.ackStopped(window) && !ackAliveElsewhere
					? 'consumer-ack-heartbeat-stopped'
					: PcmConsumerLease.badSpanProven(window)
						? 'consumer-not-consuming-any-bus'
						: null;
			if (reason == null) continue;
			const held = KINDS.filter((kind) => this.claim.claimantId(kind) === id);
			this.claim.expireWindow(id);
			for (const kind of held) {
				this.disqualified.set(`${kind}:${id}`, {reason, atMs: nowMs});
				// Provisional recovery proven dead again: the
				// episode ends, standby promotion stands, and
				// only a new explicit operation may retry.
				this.provisional.delete(`${kind}:${id}`);
			}
			// Fresh evidence only after a re-claim.
			this.windows.delete(id);
			for (const bus of BUSES) this.windowBuses.delete(`${id}:${bus}`);
			changed.push(
				this.note({
					scope: 'window',
					kind: null,
				bus: null,
					webContentsId: id,
					reason,
					promotedWebContentsId: null,
					atMs: nowMs,
				}),
			);
		}
		// Bus lease: proven-dead bus + a waiting standby. Without
		// a standby nothing is churned; the snapshot names the
		// explicit no-send / no-playback state.
		for (const bus of BUSES) {
			const destination = this.claim.destinationFor(bus);
			if (destination.webContentsId == null || destination.kind == null) continue;
			// Monitor is a non-claim fallback: no standby, no
			// lease expiry, nothing to re-elect. Its surface
			// closing/reloading unregisters it in StudioIpc.
			if (destination.kind === 'monitor') continue;
			const kind = destination.kind;
			if (this.claim.standbyId(kind) == null) continue;
			const state = this.windowBuses.get(`${destination.webContentsId}:${bus}`);
			if (state == null) continue;
			const acceptanceStopped =
				state.lastAcceptedAtMs != null &&
				state.lastSentAtMs != null &&
				state.lastSentAtMs - state.lastAcceptedAtMs >= PCM_CONSUMER_LEASE_MS &&
				state.badSinceAccepted >= PCM_CONSUMER_BAD_FRAMES &&
				state.unprovenSinceAccepted === 0;
			// Ack-stop is a bus-lease condition too: acks on
			// another bus keep the WINDOW lease alive while this
			// bus's lane is dead, and without this the standby
			// was never promoted for a stopped lane.
			const reason = PcmConsumerLease.ackStopped(state)
				? `consumer-ack-heartbeat-stopped-bus${bus}`
				: acceptanceStopped
					? `consumer-acceptance-stopped-bus${bus}`
					: PcmConsumerLease.badSpanProven(state)
						? `consumer-not-consuming-bus${bus}`
						: null;
			if (reason == null) continue;
			// A window PROVEN accepting on another bus OF THE
			// SAME KIND is never evicted for one dead bus:
			// expiring the kind would kill the working bus too
			// (bus 1 Master vs bus 2 share, both voice). Proof
			// under a DIFFERENT kind (voice Master while the
			// discord receive bus is dead, same window) must not
			// block re-election: expireKind removes only the
			// dead kind, the proven kind keeps its bus.
			// C-1: that protection is one-way. A proven-dead
			// PRIMARY bus (voice/mic-test Master bus 1, discord
			// receive bus 252) is re-elected to the standby even
			// while a secondary bus (share bus 2, voice fallback
			// bus 252) still accepts: previously bus-2 proof kept
			// a dead Master in place forever, the critical send
			// path silent with a standby waiting.
			const provenElsewhere = bus !== PRIMARY_BUS[kind] && BUSES.some((other) => {
				if (other === bus) return false;
				const otherDestination = this.claim.destinationFor(other);
				if (otherDestination.kind !== kind) return false;
				if (otherDestination.webContentsId !== destination.webContentsId) return false;
				const otherState = this.windowBuses.get(`${destination.webContentsId}:${other}`);
				return (
					otherState?.lastAcceptedAtMs != null &&
					otherState.lastSentAtMs != null &&
					otherState.lastSentAtMs - otherState.lastAcceptedAtMs < PCM_CONSUMER_LEASE_MS
				);
			});
			if (provenElsewhere) continue;
			const expiredId = destination.webContentsId;
			const promoted = this.claim.expireKind(kind, expiredId);
			this.disqualified.set(`${kind}:${expiredId}`, {reason, atMs: nowMs});
			this.provisional.delete(`${kind}:${expiredId}`);
			this.windowBuses.delete(`${expiredId}:${bus}`);
			changed.push(
				this.note({
					scope: 'kind',
					kind,
					bus,
					webContentsId: expiredId,
					reason,
					promotedWebContentsId: promoted,
					atMs: nowMs,
				}),
			);
		}
		return changed;
	}

	/**
	 * H-3: bind claim to activity per window, or name the
	 * mismatch immediately and repair what is safe to repair.
	 * Called after every activity report and on the watchdog.
	 */
	reconcile(
		activity: Readonly<Record<PcmTargetClaimKind, PcmKindActivity>>,
		nowMs: number,
	): Array<PcmLeaseEvent> {
		const changed: Array<PcmLeaseEvent> = [];
		for (const kind of KINDS) {
			const {live, ownerKnown, ownerWebContentsId: owner} = activity[kind];
			const claimant = this.claim.claimantId(kind);
			let name: string;
			if (!live) {
				// Episode end clears disqualification and any
				// provisional explicit recovery with it.
				for (const key of [...this.disqualified.keys()]) {
					if (key.startsWith(`${kind}:`)) this.disqualified.delete(key);
				}
				for (const key of [...this.provisional.keys()]) {
					if (key.startsWith(`${kind}:`)) this.provisional.delete(key);
				}
				name = claimant == null ? 'idle' : 'claim-without-activity';
				const previous = this.mismatches.get(kind);
				if (
					name === 'claim-without-activity' &&
					previous?.name === name &&
					nowMs - previous.sinceMs >= PCM_STALE_CLAIM_MS
				) {
					this.claim.clearStaleKind(kind);
					name = 'idle';
					changed.push(
						this.note({
							scope: 'stale',
							kind,
							bus: null,
							webContentsId: claimant,
							reason: 'claim-without-activity-deadline',
							promotedWebContentsId: null,
							atMs: nowMs,
						}),
					);
				}
			} else if (!ownerKnown || owner == null) {
				// Main-owned kind (discord / share-only voice): a
				// disqualified claimant serving again (standby
				// promotion, restore) is named, not silently
				// re-qualified. An explicit episode serving is
				// provisional until primary-bus proof; only that
				// proof or the episode end makes it valid.
				name =
					claimant == null
						? 'activity-without-claim'
						: this.provisional.has(`${kind}:${claimant}`)
							? 'explicit-episode-awaiting-consumer-proof'
							: this.disqualified.has(`${kind}:${claimant}`)
								? 'consumer-disqualified-claimant-serving'
								: 'live-main-owned';
			} else if (claimant === owner) {
				// C-2: claimant again is not proof. Promotion /
				// restore / a direct re-claim can put a disqualified
				// window back on the bus without one accepted frame;
				// clearing here re-qualified it by wiring alone and
				// hid the state as 'bound'. Only proven acceptance
				// for this kind+window (noteAck) or the episode
				// end above clears it; an explicit operation only
				// opens the provisional episode. Until proof, the
				// serving claimant is named, never 'bound'.
				name = this.provisional.has(`${kind}:${owner}`)
					? 'explicit-episode-awaiting-consumer-proof'
					: this.disqualified.has(`${kind}:${owner}`)
						? 'activity-owner-consumer-disqualified-claimant-serving'
						: 'bound';
			} else if (this.provisional.has(`${kind}:${owner}`)) {
				// New episode -> re-election: the explicit
				// operation by the activity owner re-elects it
				// over the standby that was promoted when it
				// expired. Still provisional: probes only,
				// zero real forwarding, until primary proof.
				this.claim.forceClaim(kind, owner);
				name = 'explicit-episode-awaiting-consumer-proof';
				changed.push(
					this.note({
						scope: 'binding',
						kind,
						bus: null,
						webContentsId: owner,
						reason: 'explicit-episode-re-election',
						promotedWebContentsId: owner,
						displacedWebContentsId: claimant,
						atMs: nowMs,
					}),
				);
			} else if (this.disqualified.has(`${kind}:${owner}`)) {
				name =
					claimant == null
						? 'activity-owner-consumer-disqualified-no-standby'
						: 'activity-owner-consumer-disqualified-standby-serving';
			} else {
				// Activity is the authority: re-elect at once.
				this.claim.forceClaim(kind, owner);
				name = 'bound';
				changed.push(
					this.note({
						scope: 'binding',
						kind,
						bus: null,
						webContentsId: owner,
						reason:
							claimant == null
								? 'activity-without-claim-repaired'
								: 'activity-owner-differs-repaired',
						promotedWebContentsId: owner,
						displacedWebContentsId: claimant,
						atMs: nowMs,
					}),
				);
			}
			const previous = this.mismatches.get(kind);
			if (previous?.name !== name) this.mismatches.set(kind, {name, sinceMs: nowMs});
		}
		return changed;
	}

	/** Explicit per-bus state: sending is a claim that needs
	 * acceptance evidence, everything else says so. */
	private busState(bus: PcmRendererBus): string {
		const totals = this.buses[bus];
		const verb = bus === 252 ? 'playback' : 'send';
		if (totals.routingOfferedFrames === 0) return `no-${verb}-no-frames-offered`;
		const destination = this.claim.destinationFor(bus);
		if (destination.webContentsId == null) return `no-${verb}-no-target`;
		if (
			destination.kind != null &&
			destination.kind !== 'monitor' &&
			this.provisional.has(`${destination.kind}:${destination.webContentsId}`)
		) {
			return `no-${verb}-explicit-episode-awaiting-consumer-proof`;
		}
		const state = this.windowBuses.get(`${destination.webContentsId}:${bus}`);
		if (state == null || state.lastSentAtMs == null) return `no-${verb}-claimed-no-frames-sent`;
		if (PcmConsumerLease.ackStopped(state)) return `no-${verb}-ack-heartbeat-stopped`;
		if (PcmConsumerLease.badSpanProven(state)) return `no-${verb}-consumer-not-consuming`;
		if (
			state.lastAcceptedAtMs != null &&
			state.lastSentAtMs - state.lastAcceptedAtMs >= PCM_CONSUMER_LEASE_MS &&
			state.sentSinceAccepted >= PCM_CONSUMER_BAD_FRAMES
		) {
			return state.unprovenSinceAccepted > 0
				? `${verb}-acceptance-stopped-unproven-legacy`
				: `no-${verb}-acceptance-stopped`;
		}
		if (state.badFrames > 0) return `${verb}-consumer-suspected-dead`;
		if (state.lastAcceptedAtMs != null) return `${verb}-subscriber-accepted-proven`;
		if (state.unprovenSinceAccepted > 0) return `${verb}-subscriber-unproven-legacy-void`;
		return `${verb}-sent-unproven`;
	}

	snapshot(nowMs: number): unknown {
		const busSnapshot = (bus: PcmRendererBus): unknown => {
			const totals = this.buses[bus];
			const destination = this.claim.destinationFor(bus);
			const state =
				destination.webContentsId == null
					? null
					: (this.windowBuses.get(`${destination.webContentsId}:${bus}`) ?? null);
			const age = (at: number | null): number | null => (at == null ? null : Math.max(0, nowMs - at));
			return {
				bus,
				state: this.busState(bus),
				destination,
				standbyWebContentsId:
					destination.kind == null || destination.kind === 'monitor'
						? null
						: this.claim.standbyId(destination.kind),
				routingOfferedFrames: totals.routingOfferedFrames,
				ipcSentFrames: totals.ipcSentFrames,
				probeIpcSentFrames: totals.probeIpcSentFrames,
				preProofDroppedFrames: totals.preProofDroppedFrames,
				preloadAckedFrames: totals.preloadAckedFrames,
				consumerAcceptedFrames: totals.consumerAcceptedFrames,
				unprovenVoidFrames: totals.unprovenVoidFrames,
				noSubscriberFrames: totals.noSubscriberFrames,
				allExceptionFrames: totals.allExceptionFrames,
				allRejectedFrames: totals.allRejectedFrames,
				subscriberExceptions: totals.subscriberExceptions,
				wrongRoleAcceptedFrames: totals.wrongRoleAcceptedFrames,
				supersededAcceptedFrames: totals.supersededAcceptedFrames,
				unboundAcceptedFrames: totals.unboundAcceptedFrames,
				overAckFrames: totals.overAckFrames,
				episode: {
					routingOfferedFrames: totals.episodeOfferedFrames,
					ipcSentFrames: totals.episodeIpcSentFrames,
					preloadAckedFrames: totals.episodeAckedFrames,
					consumerAcceptedFrames: totals.episodeAcceptedFrames,
				},
				droppedByReason: {...totals.droppedByReason},
				/** Worklet/render consumption is renderer-owned; main
				 * only has it for bus 252 (adapter sink report, added
				 * by StudioIpc). Null is unknown, never zero. */
				workletConsumedFrames: null,
				lastOfferedAgeMs: age(totals.lastOfferedAtMs),
				lastIpcSentAgeMs: age(totals.lastIpcSentAtMs),
				lastAckAgeMs: age(totals.lastAckAtMs),
				lastAcceptedAgeMs: age(totals.lastAcceptedAtMs),
				currentConsumer:
					state == null
						? null
						: {
								sentSinceAck: state.sentSinceAck,
								sentSinceAccepted: state.sentSinceAccepted,
								badFramesStreak: state.badFrames,
								badSinceAccepted: state.badSinceAccepted,
								unprovenSinceAccepted: state.unprovenSinceAccepted,
								lastAcceptedAgeMs: age(state.lastAcceptedAtMs),
							},
			};
		};
		return {
			leaseMs: PCM_CONSUMER_LEASE_MS,
			staleClaimMs: PCM_STALE_CLAIM_MS,
			acceptedContract:
				'subscriber returns true=live consumer handled (gate drops included), false=not-my-bus/not-started/stopped, void=unproven-legacy; accepted is subscriber acceptance, NOT worklet consumption (workletConsumedFrames is separate, null=unknown)',
			bus1: busSnapshot(1),
			bus2: busSnapshot(2),
			bus252Receive: busSnapshot(252),
			binding: Object.fromEntries(
				KINDS.map((kind) => {
					const mismatch = this.mismatches.get(kind);
					return [
						kind,
						{
							state: mismatch?.name ?? 'unknown-not-reconciled',
							sinceAgeMs: mismatch == null ? null : Math.max(0, nowMs - mismatch.sinceMs),
							claimantWebContentsId: this.claim.claimantId(kind),
							standbyWebContentsId: this.claim.standbyId(kind),
							provisional: [...this.provisional.entries()]
							.filter(([key]) => key.startsWith(`${kind}:`))
							.map(([key, value]) => ({
								webContentsId: Number(key.slice(kind.length + 1)),
								operation: value.operation,
								episode: value.episode,
								ageMs: Math.max(0, nowMs - value.atMs),
								probesSent: value.probesSent,
							})),
						disqualified: [...this.disqualified.entries()]
								.filter(([key]) => key.startsWith(`${kind}:`))
								.map(([key, value]) => ({
									webContentsId: Number(key.slice(kind.length + 1)),
									reason: value.reason,
									ageMs: Math.max(0, nowMs - value.atMs),
								})),
						},
					];
				}),
			),
			claimExpiryCounters: this.claim.expiryCounters(),
			automaticClaimRefusals: this.automaticClaimRefusals,
			explicitEpisodes: this.explicitEpisodes,
			provisionalEpisodes: this.provisionalEpisodes,
			provisionalProofs: this.provisionalProofs,
			lastAutomaticClaimRefusal:
				this.lastAutomaticClaimRefusal == null
					? null
					: {
							kind: this.lastAutomaticClaimRefusal.kind,
							webContentsId: this.lastAutomaticClaimRefusal.webContentsId,
							ageMs: Math.max(0, nowMs - this.lastAutomaticClaimRefusal.atMs),
						},
			eventCounts: {...this.eventCounts},
			recentEvents: [...this.events],
			windowReloads: [...this.windows.entries()]
				.filter(([, state]) => state.reloads > 0)
				.map(([id, state]) => ({webContentsId: id, reloads: state.reloads})),
		};
	}
}
