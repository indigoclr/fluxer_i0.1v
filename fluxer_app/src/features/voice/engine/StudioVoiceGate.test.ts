// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it} from 'vitest';
import {
	applyStudioVoiceGateAckSnapshot,
	computeStudioVoiceGateState,
	getStudioVoiceGateAckState,
	getStudioVoiceGateKnownState,
	isExplicitStudioVoiceMuted,
	onStudioVoiceGateAckChange,
	onStudioVoiceGateDesiredChange,
	reportMasterSendBlocked,
	retryStudioVoiceGateAck,
	reportStudioPlaybackRoute,
	reportStudioVoiceGate,
	setExplicitStudioVoiceMuted,
	studioVoiceGateAckMatches,
	studioVoiceGateClosedReasons,
} from './StudioVoiceGate';

const open = {
	overallMuted: false,
	effectiveMute: false,
	explicitMuted: false,
	publicationMuted: false,
	pushToTalkGated: false,
};

describe('computeStudioVoiceGateState (single gate calculation)', () => {
	it('opens only when nothing mutes', () => {
		expect(computeStudioVoiceGateState(open)).toEqual({
			voiceSendMuted: false,
			pushToTalkGated: false,
		});
	});

	it('effective mute (server/permission/deafen) closes the gate even when overall mute is open', () => {
		// The audit bug: a Discord-only/PTT/no-call report with
		// overall mute only overwrote the adapter report and
		// opened the gate for a server-muted user.
		expect(computeStudioVoiceGateState({...open, effectiveMute: true}).voiceSendMuted).toBe(true);
	});

	it('overall mute (self/deafen/push-to-mute) closes the gate without a call', () => {
		expect(computeStudioVoiceGateState({...open, overallMuted: true}).voiceSendMuted).toBe(true);
	});

	it('explicit microphone disable closes the gate on every path via the shared latch', () => {
		setExplicitStudioVoiceMuted(true);
		expect(isExplicitStudioVoiceMuted()).toBe(true);
		const {explicitMuted: _omit, ...withoutExplicit} = open;
		expect(computeStudioVoiceGateState(withoutExplicit).voiceSendMuted).toBe(true);
		setExplicitStudioVoiceMuted(false);
		expect(computeStudioVoiceGateState(withoutExplicit).voiceSendMuted).toBe(false);
	});

	it('PTT-only mute is the PTT gate, not also a mute gate', () => {
		expect(
			computeStudioVoiceGateState({...open, publicationMuted: true, pushToTalkGated: true}),
		).toEqual({voiceSendMuted: false, pushToTalkGated: true});
	});

	it('publication mute intent closes the mute gate when PTT is not the explanation', () => {
		expect(computeStudioVoiceGateState({...open, publicationMuted: true}).voiceSendMuted).toBe(
			true,
		);
	});

	it('PTT held with server mute stays muted (PTT never opens a stronger mute)', () => {
		expect(
			computeStudioVoiceGateState({...open, effectiveMute: true, pushToTalkGated: false}),
		).toEqual({voiceSendMuted: true, pushToTalkGated: false});
	});
});

describe('reportStudioVoiceGate (gate ack)', () => {
	afterEach(() => {
		delete (globalThis as Record<string, unknown>).window;
		setExplicitStudioVoiceMuted(false);
	});

	const ackEcho = (activity: Record<string, unknown>) => ({
		gateAck: {
			ok: true,
			engineAcked: true,
			error: null,
			voiceSendMuted: activity.voiceSendMuted,
			pushToTalkGated: activity.pushToTalkGated,
			masterSendBlocked: activity.masterSendBlocked,
			playbackRoute: activity.playbackRoute,
		},
	});
	const fast = {timeoutMs: 50, maxAttempts: 2, retryDelayMs: () => 1};

	it('claims applied only on an ack echoing the sent gate snapshot', async () => {
		const reports: Array<Record<string, unknown>> = [];
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					return ackEcho(activity);
				},
			},
		};
		await expect(reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false})).resolves.toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({
			source: 'voice',
			voiceSendMuted: true,
			pushToTalkGated: false,
		});
		// masterSendBlocked is still unknown in this page
		// lifetime: omitted, never the reload initial value.
		expect(reports[0]).not.toHaveProperty('masterSendBlocked');
		expect(typeof reports[0]?.gateSeq).toBe('number');
		expect(getStudioVoiceGateAckState().failed).toBe(false);
		expect(getStudioVoiceGateAckState().lastAckAtMs).not.toBeNull();
	});

	it('reports the screen-independent Master no-send block in the same snapshot', async () => {
		const reports: Array<Record<string, unknown>> = [];
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					return ackEcho(activity);
				},
			},
		};
		await expect(reportMasterSendBlocked(true)).resolves.toBe(true);
		await expect(reportMasterSendBlocked(false)).resolves.toBe(true);
		expect(reports.map((r) => r.masterSendBlocked)).toEqual([true, false]);
		// The mute gate rides along: a block report can never
		// reopen a muted gate with a partial snapshot.
		expect(reports.every((r) => r.voiceSendMuted === true)).toBe(true);
	});

	it('ack mismatch/timeout retries, then fails closed and notifies', async () => {
		let calls = 0;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => {
					calls += 1;
					return {gateAck: {ok: false, error: 'engine ack timeout'}};
				},
			},
		};
		const failures: Array<boolean> = [];
		const off = onStudioVoiceGateAckChange((failed) => failures.push(failed));
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: true}, fast),
		).resolves.toBe(false);
		expect(calls).toBe(2);
		expect(failures).toEqual([true]);
		expect(getStudioVoiceGateAckState().failed).toBe(true);
		expect(getStudioVoiceGateAckState().lastError).toBe('engine ack timeout');
		off();
	});

	it('a later acked report clears the fail-closed state', async () => {
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ackEcho(activity),
			},
		};
		const failures: Array<boolean> = [];
		const off = onStudioVoiceGateAckChange((failed) => failures.push(failed));
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
		).resolves.toBe(true);
		expect(failures).toEqual([false]);
		expect(getStudioVoiceGateAckState().failed).toBe(false);
		off();
	});

	it('a superseded report never retries stale values or flips failure', async () => {
		const reports: Array<Record<string, unknown>> = [];
		let releaseFirst: (() => void) | null = null;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: (activity: Record<string, unknown>) => {
					reports.push(activity);
					if (reports.length === 1) {
						return new Promise((resolve) => {
							releaseFirst = () => resolve({gateAck: {ok: false, error: 'stale'}});
						});
					}
					return Promise.resolve(ackEcho(activity));
				},
			},
		};
		const stale = reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false}, fast);
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
		).resolves.toBe(true);
		(releaseFirst as (() => void) | null)?.();
		await expect(stale).resolves.toBe(false);
		// No retry of the stale muted snapshot after the newer ack.
		expect(reports).toHaveLength(2);
		expect(getStudioVoiceGateAckState().failed).toBe(false);
		expect(getStudioVoiceGateAckState().desired.voiceSendMuted).toBe(false);
	});

	it('ack matcher rejects missing/partial echoes', () => {
		const sent = {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false};
		expect(studioVoiceGateAckMatches(null, sent)).toBe(false);
		expect(studioVoiceGateAckMatches({}, sent)).toBe(false);
		expect(studioVoiceGateAckMatches({gateAck: {ok: true, ...sent, voiceSendMuted: false}}, sent)).toBe(false);
		expect(studioVoiceGateAckMatches({gateAck: {ok: true, ...sent}}, sent)).toBe(true);
		// Playback route rides the same ack: a missing/mismatched
		// route echo proves nothing about the route.
		const sentRoute = {...sent, playbackRoute: 'explicit' as const};
		expect(studioVoiceGateAckMatches({gateAck: {ok: true, ...sent}}, sentRoute)).toBe(false);
		expect(
			studioVoiceGateAckMatches({gateAck: {ok: true, ...sent, playbackRoute: 'default'}}, sentRoute),
		).toBe(false);
		expect(studioVoiceGateAckMatches({gateAck: {ok: true, ...sentRoute}}, sentRoute)).toBe(true);
	});

	it('fail-closed latch self-recovers via throttled re-report, no toggle needed', async () => {
		const t0 = 10_000_000;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => ({gateAck: {ok: false, error: 'engine ack timeout'}}),
			},
		};
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
		).resolves.toBe(false);
		expect(getStudioVoiceGateAckState().failed).toBe(true);
		// Engine recovers: the periodic re-report acks and clears.
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ackEcho(activity),
			},
		};
		await expect(retryStudioVoiceGateAck(t0, fast)).resolves.toBe(true);
		expect(getStudioVoiceGateAckState().failed).toBe(false);
		// Acked state: re-report is a no-op.
		expect(retryStudioVoiceGateAck(t0 + 60_000, fast)).toBeNull();
		// Fail again: inside the retry interval it stays latched
		// without spamming reports, then recovers after it.
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => ({gateAck: {ok: false, error: 'engine ack timeout'}}),
			},
		};
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
		).resolves.toBe(false);
		expect(retryStudioVoiceGateAck(t0 + 1_000, fast)).toBeNull();
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ackEcho(activity),
			},
		};
		await expect(retryStudioVoiceGateAck(t0 + 6_000, fast)).resolves.toBe(true);
		expect(getStudioVoiceGateAckState().failed).toBe(false);
	});

	it('gate churn cannot extend the proof epoch: identical coalesces, alternating expires', async () => {
		let calls = 0;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => {
					calls += 1;
					throw new Error('ipc gone');
				},
			},
		};
		const options = {timeoutMs: 40, maxAttempts: 2, retryDelayMs: () => 5};
		const waits = [
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, options),
		];
		// Identical churn joins the in-flight proof.
		waits.push(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, options));
		// Proof by latch order, not wall-clock elapsed (same
		// discipline as the desktop gate-churn test): keep
		// alternating churn (20 ms apart) until the
		// transport-unproven latch is observed. The epoch
		// anchored by the first report expires ~85 ms after
		// it, so the latch must appear after roughly 85/20 = 5
		// churns; CPU load stretches each sleep and the epoch
		// timer together, so load can only lower the churn
		// count at latch, never raise it past the bound below
		// (a sleep cannot return early). If churn extended
		// the epoch, the latch could never appear while churn
		// continues and the loop would run to its cap
		// unlatched. The old elapsed assert (<400 ms) measured
		// scheduler speed instead.
		let latchedAtChurn: number | null = null;
		for (let i = 0; i < 24; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (getStudioVoiceGateAckState().transportUnproven) {
				latchedAtChurn = i;
				break;
			}
			waits.push(
				reportStudioVoiceGate({voiceSendMuted: i % 2 === 0, pushToTalkGated: false}, options),
			);
		}
		expect(latchedAtChurn).not.toBeNull();
		expect(latchedAtChurn).toBeLessThanOrEqual(12);
		await Promise.all(waits);
		const state = getStudioVoiceGateAckState();
		expect(state.transportUnproven).toBe(true);
		expect(state.counters.coalescedReports).toBeGreaterThanOrEqual(1);
		expect(state.counters.deadlineExpirations).toBeGreaterThanOrEqual(1);
		expect(calls).toBeGreaterThan(0);
	});

	it('is contained when the desktop bridge is absent', async () => {
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: true}),
		).resolves.toBe(true);
	});
});

describe('gate ack latch single owner (main snapshot mirror)', () => {
	afterEach(() => {
		delete (globalThis as Record<string, unknown>).window;
	});
	const fast = {timeoutMs: 50, maxAttempts: 3, retryDelayMs: () => 1};
	const snapshot = (failed: boolean, attempts: number, desired = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false}) => ({
		failed,
		desired,
		lastEngineAckAtMs: failed ? null : 1234,
		lastError: failed ? 'engine ack timeout' : null,
		counters: {attempts, successes: attempts, failures: failed ? 1 : 0, recoveries: 0, superseded: 0},
	});

	it('owner-latched snapshot fails closed at once: no renderer retry-count decision, counters mirrored', async () => {
		let calls = 0;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					calls += 1;
					return {
						gateAck: {
							ok: true,
							engineAcked: false,
							error: null,
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							failed: true,
							snapshot: snapshot(true, 100),
						},
					};
				},
			},
		};
		// Even an ok echo does not claim applied while the
		// owner latch is set (stopped engine + latched), and
		// immediate retries stop: owner recovery owns it.
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
		).resolves.toBe(false);
		expect(calls).toBe(1);
		const state = getStudioVoiceGateAckState();
		expect(state.failed).toBe(true);
		expect(state.ownerFailed).toBe(true);
		expect(state.transportUnproven).toBe(false);
		expect(state.ownerCounters?.attempts).toBe(100);
		expect(state.counters.failures).toBeGreaterThan(0);
	});

	it('stale owner snapshot is discarded; newer recovery snapshot clears the mirror', () => {
		expect(applyStudioVoiceGateAckSnapshot(snapshot(false, 99))).toBe(false);
		expect(getStudioVoiceGateAckState().failed).toBe(true);
		const recoveriesBefore = getStudioVoiceGateAckState().counters.recoveries;
		expect(applyStudioVoiceGateAckSnapshot(snapshot(false, 101))).toBe(true);
		const state = getStudioVoiceGateAckState();
		expect(state.failed).toBe(false);
		expect(state.ownerFailed).toBe(false);
		expect(state.ownerCounters?.attempts).toBe(101);
		expect(state.counters.recoveries).toBe(recoveriesBefore + 1);
	});

	it('IPC transport failure is renderer-owned unproven; only a desired-matching owner snapshot clears it', async () => {
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async () => {
					throw new Error('ipc gone');
				},
			},
		};
		await expect(
			reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false}, fast),
		).resolves.toBe(false);
		let state = getStudioVoiceGateAckState();
		expect(state.failed).toBe(true);
		expect(state.ownerFailed).toBe(false);
		expect(state.transportUnproven).toBe(true);
		// Snapshot for a different desired gate proves nothing
		// about our report: still explicit no-send.
		expect(applyStudioVoiceGateAckSnapshot(snapshot(false, 102))).toBe(true);
		expect(getStudioVoiceGateAckState().transportUnproven).toBe(true);
		expect(
			applyStudioVoiceGateAckSnapshot(
				snapshot(false, 103, {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false}),
			),
		).toBe(true);
		state = getStudioVoiceGateAckState();
		expect(state.failed).toBe(false);
		expect(state.transportUnproven).toBe(false);
	});

	it('acked comes only from lastEngineAck: desired/echo/absent/malformed never fabricate it', async () => {
		const open = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false};
		const closed = {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: false};
		// Real engine ack, still closed while desired opened:
		// acked reads closed, never desired-open.
		expect(
			applyStudioVoiceGateAckSnapshot({...snapshot(false, 104), lastEngineAck: closed}),
		).toBe(true);
		expect(getStudioVoiceGateAckState().acked).toMatchObject(closed);
		expect(getStudioVoiceGateAckState().ackedMonoMs).not.toBeNull();
		// Snapshot without lastEngineAck (older main), desired
		// open and not failed: no fallback — acked clears.
		expect(applyStudioVoiceGateAckSnapshot(snapshot(false, 105))).toBe(true);
		expect(getStudioVoiceGateAckState().acked).toBeNull();
		expect(getStudioVoiceGateAckState().ackedMonoMs).toBeNull();
		// Real acked-open stands...
		expect(
			applyStudioVoiceGateAckSnapshot({...snapshot(false, 106), lastEngineAck: open}),
		).toBe(true);
		expect(getStudioVoiceGateAckState().acked).toMatchObject(open);
		// ...until a malformed lastEngineAck proves nothing.
		expect(
			applyStudioVoiceGateAckSnapshot({...snapshot(false, 107), lastEngineAck: 'open'}),
		).toBe(true);
		expect(getStudioVoiceGateAckState().acked).toBeNull();
		// IPC echo without a snapshot is not an engine ack
		// either: the report succeeds, acked stays null.
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => ({
					gateAck: {
						ok: true,
						engineAcked: true,
						error: null,
						voiceSendMuted: activity.voiceSendMuted,
						pushToTalkGated: activity.pushToTalkGated,
						masterSendBlocked: activity.masterSendBlocked,
						playbackRoute: activity.playbackRoute,
					},
				}),
			},
		};
		try {
			await expect(
				reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}, fast),
			).resolves.toBe(true);
			expect(getStudioVoiceGateAckState().acked).toBeNull();
			expect(getStudioVoiceGateAckState().ackedMonoMs).toBeNull();
		} finally {
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false}, fast);
		}
	});
});

describe('playback route report (audio-share separation proof input)', () => {
	afterEach(() => {
		delete (globalThis as Record<string, unknown>).window;
	});
	it('rides gate reports and re-reports on route change only', async () => {
		const reports: Array<Record<string, unknown>> = [];
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					return {
						gateAck: {
							ok: true,
							voiceSendMuted: activity.voiceSendMuted,
							pushToTalkGated: activity.pushToTalkGated,
							masterSendBlocked: activity.masterSendBlocked,
							playbackRoute: activity.playbackRoute,
						},
					};
				},
			},
		};
		await reportStudioVoiceGate({
			voiceSendMuted: false,
			pushToTalkGated: false,
			playbackRoute: 'default',
		});
		expect(reports.at(-1)).toMatchObject({source: 'voice', playbackRoute: 'default'});
		// Playback moved to an explicit device during the share:
		// the owner re-judges from this report.
		await reportStudioPlaybackRoute('explicit');
		expect(reports.at(-1)).toMatchObject({source: 'voice', playbackRoute: 'explicit'});
		const count = reports.length;
		await reportStudioPlaybackRoute('explicit');
		expect(reports).toHaveLength(count);
		await reportStudioPlaybackRoute('default');
		expect(reports.at(-1)).toMatchObject({playbackRoute: 'default'});
	});
});

describe('renderer report counter equation', () => {
	it('reports = successes + failures + supersededReports across success, retried failure and supersession', async () => {
		const ackEcho = (activity: Record<string, unknown>) => ({
			gateAck: {
				ok: true,
				engineAcked: true,
				error: null,
				voiceSendMuted: activity.voiceSendMuted,
				pushToTalkGated: activity.pushToTalkGated,
				masterSendBlocked: activity.masterSendBlocked,
				playbackRoute: activity.playbackRoute,
			},
		});
		const delta = (
			before: ReturnType<typeof getStudioVoiceGateAckState>['counters'],
			after: ReturnType<typeof getStudioVoiceGateAckState>['counters'],
		) => ({
			reports: after.reports - before.reports,
			attempts: after.attempts - before.attempts,
			successes: after.successes - before.successes,
			failures: after.failures - before.failures,
			supersededReports: after.supersededReports - before.supersededReports,
		});
		try {
			// Success episode: one report, one IPC try.
			(globalThis as Record<string, unknown>).window = {
				fluxerStudio: {updateActivity: async (activity: Record<string, unknown>) => ackEcho(activity)},
			};
			let before = getStudioVoiceGateAckState().counters;
			await expect(reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false})).resolves.toBe(true);
			expect(delta(before, getStudioVoiceGateAckState().counters)).toEqual({
				reports: 1, attempts: 1, successes: 1, failures: 0, supersededReports: 0,
			});
			// Retried failure episode: attempts counts both IPC
			// tries, the episode terminal is a single failure.
			(globalThis as Record<string, unknown>).window = {
				fluxerStudio: {
					updateActivity: async () => {
						throw new Error('ipc down');
					},
				},
			};
			before = getStudioVoiceGateAckState().counters;
			await expect(
				reportStudioVoiceGate(
					{voiceSendMuted: false, pushToTalkGated: false},
					{timeoutMs: 50, maxAttempts: 2, retryDelayMs: () => 1},
				),
			).resolves.toBe(false);
			expect(delta(before, getStudioVoiceGateAckState().counters)).toEqual({
				reports: 1, attempts: 2, successes: 0, failures: 1, supersededReports: 0,
			});
			// Supersession: the older episode's late ack is a
			// superseded terminal, never a second success.
			let releaseFirst: ((value: unknown) => void) | null = null;
			let firstActivity: Record<string, unknown> | null = null;
			(globalThis as Record<string, unknown>).window = {
				fluxerStudio: {
					updateActivity: (activity: Record<string, unknown>) => {
						if (firstActivity == null) {
							firstActivity = activity;
							return new Promise((resolve) => {
								releaseFirst = resolve;
							});
						}
						return Promise.resolve(ackEcho(activity));
					},
				},
			};
			before = getStudioVoiceGateAckState().counters;
			const first = reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
			await expect(reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false})).resolves.toBe(true);
			(releaseFirst as ((value: unknown) => void) | null)?.(ackEcho(firstActivity ?? {}));
			await expect(first).resolves.toBe(true);
			expect(delta(before, getStudioVoiceGateAckState().counters)).toEqual({
				reports: 2, attempts: 2, successes: 1, failures: 0, supersededReports: 1,
			});
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});
});

describe('desired-gate transitions (churn evidence)', () => {
	it('notifies close/open synchronously and counts PTT taps', async () => {
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
		const before = getStudioVoiceGateAckState().counters;
		const seen: Array<boolean> = [];
		const unsubscribe = onStudioVoiceGateDesiredChange((desired) => {
			seen.push(desired.voiceSendMuted || desired.pushToTalkGated || desired.masterSendBlocked);
		});
		try {
			// Short taps: each flip is noted on the desired
			// change itself, before any ack round-trip, so
			// lifecycle re-arm/re-proof cannot miss them
			// between polling ticks.
			const openReport = reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
			expect(seen).toEqual([false]);
			await openReport;
			await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: true});
			await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
			await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: false});
			expect(seen).toEqual([false, true, false, true]);
			const after = getStudioVoiceGateAckState().counters;
			expect(after.gateTransitions - before.gateTransitions).toBe(4);
			expect(after.gateOpens - before.gateOpens).toBe(2);
			expect(after.gateCloses - before.gateCloses).toBe(2);
		} finally {
			unsubscribe();
		}
	});
});

describe('known-closed gate reasons (mic-test honesty)', () => {
	const closed = {voiceSendMuted: true, pushToTalkGated: true, masterSendBlocked: true};
	const openGate = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false};
	const noneKnown = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false};
	const allKnown = {voiceSendMuted: true, pushToTalkGated: true, masterSendBlocked: true};

	it('initial unknown fail-closed values never false-alarm', () => {
		expect(
			studioVoiceGateClosedReasons({desired: closed, known: noneKnown, ackFailed: false}),
		).toEqual([]);
	});

	it('names each known-closed field, in mute/PTT/block order', () => {
		expect(
			studioVoiceGateClosedReasons({desired: closed, known: allKnown, ackFailed: false}),
		).toEqual(['muted', 'push-to-talk', 'master-send-blocked']);
		expect(
			studioVoiceGateClosedReasons({
				desired: {...openGate, pushToTalkGated: true},
				known: allKnown,
				ackFailed: false,
			}),
		).toEqual(['push-to-talk']);
	});

	it('a closed value on an unknown field is omitted beside known ones', () => {
		// Reload: mute adopted known-closed, PTT/block still
		// unknown initials (true) must not be named.
		expect(
			studioVoiceGateClosedReasons({
				desired: closed,
				known: {...noneKnown, voiceSendMuted: true},
				ackFailed: false,
			}),
		).toEqual(['muted']);
		// Adopted-open PTT (unknown, false) names nothing.
		expect(
			studioVoiceGateClosedReasons({
				desired: openGate,
				known: {...allKnown, pushToTalkGated: false},
				ackFailed: false,
			}),
		).toEqual([]);
	});

	it('known-open gate names nothing; ack failure names itself even when fields unknown', () => {
		expect(
			studioVoiceGateClosedReasons({desired: openGate, known: allKnown, ackFailed: false}),
		).toEqual([]);
		expect(
			studioVoiceGateClosedReasons({desired: closed, known: noneKnown, ackFailed: true}),
		).toEqual(['gate-ack-failed']);
		expect(
			studioVoiceGateClosedReasons({desired: closed, known: allKnown, ackFailed: true}),
		).toEqual(['muted', 'push-to-talk', 'master-send-blocked', 'gate-ack-failed']);
	});

	it('exposes known flags and reasons from reported state', async () => {
		await reportMasterSendBlocked(false);
		await reportStudioVoiceGate({voiceSendMuted: true, pushToTalkGated: true});
		const state = getStudioVoiceGateKnownState();
		expect(state.known).toEqual(allKnown);
		expect(state.ackFailed).toBe(false);
		expect(state.closedReasons).toEqual(['muted', 'push-to-talk']);
		await reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false});
		expect(getStudioVoiceGateKnownState().closedReasons).toEqual([]);
	});
});
