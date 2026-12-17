// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Wire contract for main's PCM routing hop evidence
 * (`pcmRouting` on bridge state and engine status).
 *
 * One shared type, both sides: main (StudioIpc) annotates its
 * snapshot producer with {@link StudioPcmRoutingSnapshot}, so a
 * renamed or dropped counter is a compile error there, and the
 * renderer parses the untyped IPC reply through
 * {@link parseStudioPcmRoutingSnapshot} instead of re-declaring
 * the shape with casts. All counters are cumulative since main
 * start (never reset per episode), so "forwarded 0 while a call
 * is live" and "no-target growing" name the hop where audio
 * stopped. A malformed or partial reply parses to null (unknown),
 * never to zeros: zeros are measured evidence.
 *
 * Buses: 1 = Master OUT to the renderer, 2 = direct audio share,
 * 252 = Discord receive (the Discord send tap stays main-side and
 * appears only as the discordPcmDeferred* / not-sending counters).
 */

export type StudioPcmClaimKind = 'voice' | 'discord' | 'mic-test';
/** Destination kinds: claim kinds plus the non-claim Monitor
 * fallback (bus 1 only, below voice/mic-test; Monitor alone
 * is audible without a claim, and it can never steal). */
export type StudioPcmDestinationKind = StudioPcmClaimKind | 'monitor';

export interface StudioPcmHubDestination {
	readonly webContentsId: number | null;
	readonly kind: StudioPcmDestinationKind | null;
}

export const STUDIO_PCM_CLAIM_COUNTER_KEYS = [
	'targetClaims',
	'voiceClaims',
	'discordClaims',
	'micTestClaims',
	'sameKindClaimsDenied',
	'standbyRestored',
	'micTestClaimsDeniedVoicePriority',
	'voicePreemptions',
	'micTestRestoredAfterVoice',
	'voiceReleases',
	'discordReleases',
	'micTestReleases',
	'targetStealsPrevented',
	'windowDestroyedClears',
	'simultaneousBusClaims',
	'monitorRegistrations',
] as const;
export type StudioPcmClaimCounters = Record<
	(typeof STUDIO_PCM_CLAIM_COUNTER_KEYS)[number],
	number
>;

export const STUDIO_PCM_CREDIT_COUNTER_KEYS = [
	'offeredFrames',
	'sentFrames',
	'queuedFrames',
	'droppedOldestFrames',
	'ackedFrames',
	'overAckFrames',
	'creditResets',
	'expiredInFlightFrames',
	'inFlightNow',
	'queuedNow',
] as const;
export type StudioPcmCreditCounters = Record<
	(typeof STUDIO_PCM_CREDIT_COUNTER_KEYS)[number],
	number
>;

/** Flat cumulative frame counters on the snapshot. Forwarded
 * means the IPC send to the destination window succeeded
 * (webContents.send returned) — nothing more. It does NOT
 * mean a renderer consumer accepted the frame: acceptance is
 * the separate truthful preload ack (subscriber returned
 * true; counted main-side as consumer-accepted, outside this
 * wire shape). A credit-gate drop before the send is counted
 * under pcmCredit, not here. */
export const STUDIO_PCM_ROUTING_COUNTER_KEYS = [
	'forwardedFrames',
	'droppedNoTargetFrames',
	'targetStealsPrevented',
	'targetClaims',
	'bus1ForwardedFrames',
	'bus1ForwardedVoiceTargetFrames',
	'bus1ForwardedMicTestTargetFrames',
	'bus1ForwardedMonitorTargetFrames',
	'bus1DroppedNoTargetFrames',
	'bus1DroppedNoTargetWhileMicTestFrames',
	'bus1DroppedActivityGateFrames',
	'bus1ForwardedDiscordTargetFrames',
	'bus252ForwardedFrames',
	'bus252ForwardedVoiceTargetFrames',
	'bus252ForwardedDiscordTargetFrames',
	'bus252ForwardedMicTestTargetFrames',
	'bus252DroppedNoTargetFrames',
	'bus252DroppedTargetDestroyedFrames',
	'bus2ForwardedFrames',
	'bus2DroppedNoTargetFrames',
	'bus2DroppedGateFrames',
	'discordPcmDroppedNotSendingFrames',
	'discordPcmDeferredFrames',
	'discordPcmDeferredFlushes',
	'discordPcmDeferredDroppedFrames',
	'discordPcmDeferredExceptions',
	'engineMasterDroppedFrames',
	'engineDiscordMasterDroppedFrames',
	'enginePcmCorruptHeaderResyncs',
	'enginePcmResyncDiscardedBytes',
	'enginePcmUnknownBusFrames',
	'enginePcmCallbackExceptions',
] as const;

export interface StudioPcmActivityOwners {
	readonly voiceOwnerWindowId: number | null;
	readonly micTestOwnerWindowId: number | null;
	readonly counters: {
		readonly voiceOwnerConflicts: number;
		readonly micTestOwnerConflicts: number;
		readonly activityWindowDestroyedClears: number;
	};
}

export interface StudioPcmRoutingSnapshot
	extends Record<(typeof STUDIO_PCM_ROUTING_COUNTER_KEYS)[number], number> {
	/** Bus-1 destination (compat fields). */
	readonly targetWebContentsId: number | null;
	readonly targetKind: StudioPcmDestinationKind | null;
	readonly destinations: {
		readonly bus1: StudioPcmHubDestination;
		readonly bus2: StudioPcmHubDestination;
		readonly bus252: StudioPcmHubDestination;
	};
	readonly voiceClaimantId: number | null;
	readonly discordClaimantId: number | null;
	readonly micTestClaimantId: number | null;
	readonly voiceStandbyId: number | null;
	readonly discordStandbyId: number | null;
	readonly micTestStandbyId: number | null;
	/** First registered non-claim Monitor window (bus-1 fallback), or null. */
	readonly monitorDestinationId: number | null;
	readonly counters: StudioPcmClaimCounters;
	readonly activityOwners: StudioPcmActivityOwners;
	readonly pcmCredit: StudioPcmCreditCounters;
}

function recordOf(raw: unknown): Record<string, unknown> | null {
	return raw != null && typeof raw === 'object' && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: null;
}

/** Cumulative counters are whole frames/events: safe integers,
 * never negative. Anything else (absent, NaN, string, negative,
 * fractional) is a malformed reply, not measured evidence. */
function countersOf<K extends string>(
	raw: Record<string, unknown>,
	keys: ReadonlyArray<K>,
): Record<K, number> | null {
	const out = {} as Record<K, number>;
	for (const key of keys) {
		const value = raw[key];
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
		out[key] = value;
	}
	return out;
}

/** Window id or explicit null; `undefined` result = malformed. */
function idOrNull(raw: unknown): number | null | undefined {
	if (raw === null) return null;
	return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function kindOrNull(raw: unknown): StudioPcmDestinationKind | null | undefined {
	if (raw === null) return null;
	return raw === 'voice' || raw === 'discord' || raw === 'mic-test' || raw === 'monitor'
		? raw
		: undefined;
}

/** Kinds the hub can actually route per bus (PcmTargetClaim
 * BUS_KINDS): a Discord window on bus 1/2 or a mic test on
 * bus 252 cannot come from the hub and must not render as a
 * live route. */
const BUS_KINDS: Readonly<
	Record<'bus1' | 'bus2' | 'bus252', ReadonlyArray<StudioPcmDestinationKind>>
> = {
	bus1: ['voice', 'mic-test', 'monitor'],
	bus2: ['voice'],
	bus252: ['discord', 'voice'],
};

function destinationOf(
	raw: unknown,
	bus: 'bus1' | 'bus2' | 'bus252',
): StudioPcmHubDestination | null {
	const record = recordOf(raw);
	if (record == null) return null;
	const webContentsId = idOrNull(record.webContentsId);
	const kind = kindOrNull(record.kind);
	// A destination is a window with a kind, or neither: a half
	// destination cannot come from the hub and must not render
	// as a live route.
	if (webContentsId === undefined || kind === undefined) return null;
	if ((webContentsId == null) !== (kind == null)) return null;
	if (kind != null && !BUS_KINDS[bus].includes(kind)) return null;
	return {webContentsId, kind};
}

export function parseStudioPcmRoutingSnapshot(
	raw: unknown,
): StudioPcmRoutingSnapshot | null {
	const record = recordOf(raw);
	if (record == null) return null;
	const flat = countersOf(record, STUDIO_PCM_ROUTING_COUNTER_KEYS);
	const countersRecord = recordOf(record.counters);
	const creditRecord = recordOf(record.pcmCredit);
	const destinationsRecord = recordOf(record.destinations);
	const ownersRecord = recordOf(record.activityOwners);
	const ownerCountersRecord =
		ownersRecord == null ? null : recordOf(ownersRecord.counters);
	if (
		flat == null ||
		countersRecord == null ||
		creditRecord == null ||
		destinationsRecord == null ||
		ownersRecord == null ||
		ownerCountersRecord == null
	) {
		return null;
	}
	const counters = countersOf(countersRecord, STUDIO_PCM_CLAIM_COUNTER_KEYS);
	const pcmCredit = countersOf(creditRecord, STUDIO_PCM_CREDIT_COUNTER_KEYS);
	const ownerCounters = countersOf(ownerCountersRecord, [
		'voiceOwnerConflicts',
		'micTestOwnerConflicts',
		'activityWindowDestroyedClears',
	] as const);
	const bus1 = destinationOf(destinationsRecord.bus1, 'bus1');
	const bus2 = destinationOf(destinationsRecord.bus2, 'bus2');
	const bus252 = destinationOf(destinationsRecord.bus252, 'bus252');
	const ids = {
		targetWebContentsId: idOrNull(record.targetWebContentsId),
		voiceClaimantId: idOrNull(record.voiceClaimantId),
		discordClaimantId: idOrNull(record.discordClaimantId),
		micTestClaimantId: idOrNull(record.micTestClaimantId),
		voiceStandbyId: idOrNull(record.voiceStandbyId),
		discordStandbyId: idOrNull(record.discordStandbyId),
		micTestStandbyId: idOrNull(record.micTestStandbyId),
		monitorDestinationId: idOrNull(record.monitorDestinationId),
		voiceOwnerWindowId: idOrNull(ownersRecord.voiceOwnerWindowId),
		micTestOwnerWindowId: idOrNull(ownersRecord.micTestOwnerWindowId),
	};
	const targetKind = kindOrNull(record.targetKind);
	if (
		counters == null ||
		pcmCredit == null ||
		ownerCounters == null ||
		bus1 == null ||
		bus2 == null ||
		bus252 == null ||
		targetKind === undefined ||
		Object.values(ids).some((value) => value === undefined)
	) {
		return null;
	}
	// Compat fields are the bus-1 destination by construction
	// (one producer): a half or disagreeing copy means the
	// reply was not produced by the hub snapshot, so neither
	// copy may be trusted as the Master route.
	if (ids.targetWebContentsId !== bus1.webContentsId || targetKind !== bus1.kind) {
		return null;
	}
	return {
		...flat,
		targetWebContentsId: ids.targetWebContentsId ?? null,
		targetKind,
		destinations: {bus1, bus2, bus252},
		voiceClaimantId: ids.voiceClaimantId ?? null,
		discordClaimantId: ids.discordClaimantId ?? null,
		micTestClaimantId: ids.micTestClaimantId ?? null,
		voiceStandbyId: ids.voiceStandbyId ?? null,
		discordStandbyId: ids.discordStandbyId ?? null,
		micTestStandbyId: ids.micTestStandbyId ?? null,
		monitorDestinationId: ids.monitorDestinationId ?? null,
		counters,
		activityOwners: {
			voiceOwnerWindowId: ids.voiceOwnerWindowId ?? null,
			micTestOwnerWindowId: ids.micTestOwnerWindowId ?? null,
			counters: ownerCounters,
		},
		pcmCredit,
	};
}
