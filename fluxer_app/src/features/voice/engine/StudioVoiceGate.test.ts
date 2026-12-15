// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it} from 'vitest';
import {
	computeStudioVoiceGateState,
	getStudioVoiceGateAckState,
	isExplicitStudioVoiceMuted,
	onStudioVoiceGateAckChange,
	reportMasterSendBlocked,
	reportStudioVoiceGate,
	setExplicitStudioVoiceMuted,
	studioVoiceGateAckMatches,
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
			masterSendBlocked: false,
		});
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
	});

	it('is contained when the desktop bridge is absent', async () => {
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: true}),
		).resolves.toBe(true);
	});
});
