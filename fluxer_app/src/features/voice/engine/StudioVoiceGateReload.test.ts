// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';

/**
 * Renderer reload: this module resets while main keeps the
 * last gate. The first reports (playback-route autorun,
 * block owner, computed gate) must never send initial
 * false values over a held mute/block; unknown fields are
 * omitted and adopted from the owner snapshot.
 */
describe('StudioVoiceGate after renderer reload', () => {
	afterEach(() => {
		delete (globalThis as Record<string, unknown>).window;
		vi.resetModules();
		vi.useRealTimers();
	});

	it('playback-route first report omits unknown gate and adopts preserved mute/block', async () => {
		vi.resetModules();
		const reports: Array<Record<string, unknown>> = [];
		const preserved = {voiceSendMuted: true, pushToTalkGated: false, masterSendBlocked: true, playbackRoute: 'default' as const};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					return {
						gateAck: {
							ok: true,
							engineAcked: true,
							error: null,
							...preserved,
							snapshot: {
								failed: false,
								desired: preserved,
								lastEngineAckAtMs: 1,
								lastError: null,
								counters: {
									attempts: 1,
									successes: 1,
									failures: 0,
									recoveries: 0,
									superseded: 0,
									provisionalRollbacks: 0,
									staleEngineAcks: 0,
									gateSeqRegressions: 0,
								},
							},
						},
					};
				},
			},
		};
		const gate = await import('./StudioVoiceGate');
		await expect(gate.reportStudioPlaybackRoute('default')).resolves.toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0]).not.toHaveProperty('voiceSendMuted');
		expect(reports[0]).not.toHaveProperty('pushToTalkGated');
		expect(reports[0]).toMatchObject({playbackRoute: 'default', pushToTalkGateKnown: false});
		expect(reports[0]).not.toHaveProperty('masterSendBlocked');
		const state = gate.getStudioVoiceGateAckState();
		expect(state.desired).toEqual(preserved);
		expect(state.counters.partialReports).toBe(1);
		expect(state.counters.adoptedFields).toBe(3);
		// A computed open gate while explicit is unknown is
		// marked as such so main keeps the held mute; the
		// adopted block rides along unchanged.
		await expect(
			gate.reportStudioVoiceGate(
				{voiceSendMuted: false, pushToTalkGated: false},
				{timeoutMs: 50, maxAttempts: 1},
			),
		).resolves.toBe(false);
		expect(reports[1]).toMatchObject({
			voiceSendMuted: false,
			masterSendBlocked: true,
			explicitGateKnown: false,
		});
		expect(gate.getStudioVoiceGateAckState().counters.unknownExplicitReports).toBe(1);
	});

	it('unknown PTT after reload omits PTT and adopts held PTT gate; knowing report owns it', async () => {
		vi.resetModules();
		const reports: Array<Record<string, unknown>> = [];
		// Main holds PTT gated (key released before reload).
		let held = {voiceSendMuted: false, pushToTalkGated: true, masterSendBlocked: false, playbackRoute: 'default' as const};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					held = {
						voiceSendMuted: typeof activity.voiceSendMuted === 'boolean' ? activity.voiceSendMuted : held.voiceSendMuted,
						pushToTalkGated: typeof activity.pushToTalkGated === 'boolean' ? activity.pushToTalkGated : held.pushToTalkGated,
						masterSendBlocked: typeof activity.masterSendBlocked === 'boolean' ? activity.masterSendBlocked : held.masterSendBlocked,
						playbackRoute: (activity.playbackRoute as typeof held.playbackRoute) ?? held.playbackRoute,
					};
					return {
						gateAck: {
							ok: true,
							engineAcked: true,
							error: null,
							...held,
							snapshot: {
								failed: false,
								desired: held,
								lastEngineAckAtMs: 1,
								lastError: null,
								counters: {attempts: reports.length, successes: reports.length, failures: 0, recoveries: 0, superseded: 0, provisionalRollbacks: 0, staleEngineAcks: 0, gateSeqRegressions: 0},
							},
						},
					};
				},
			},
		};
		const gate = await import('./StudioVoiceGate');
		// Computed gate before keybind hydration: PTT reads
		// inactive/not-gated, but it is UNKNOWN, not open.
		await expect(
			gate.reportStudioVoiceGate(
				{voiceSendMuted: false, pushToTalkGated: false, pushToTalkKnown: false, playbackRoute: 'default'},
				{timeoutMs: 50, maxAttempts: 1},
			),
		).resolves.toBe(true);
		expect(reports[0]).not.toHaveProperty('pushToTalkGated');
		expect(reports[0]).toMatchObject({pushToTalkGateKnown: false});
		expect(held.pushToTalkGated).toBe(true);
		expect(gate.getStudioVoiceGateAckState().desired.pushToTalkGated).toBe(true);
		expect(gate.getStudioVoiceGateAckState().counters.unknownPushToTalkReports).toBeGreaterThanOrEqual(1);
		// Hydration done, PTT held: knowing report opens it.
		await expect(
			gate.reportStudioVoiceGate(
				{voiceSendMuted: false, pushToTalkGated: false, pushToTalkKnown: true, playbackRoute: 'default'},
				{timeoutMs: 50, maxAttempts: 1},
			),
		).resolves.toBe(true);
		expect(reports.at(-1)).toMatchObject({pushToTalkGated: false, pushToTalkGateKnown: true});
		expect(held.pushToTalkGated).toBe(false);
	});

	it('PTT held across reload: adopted-open gate expires fail-closed without a knowing report', async () => {
		vi.resetModules();
		vi.useFakeTimers();
		const reports: Array<Record<string, unknown>> = [];
		// Main holds the gate OPEN (key was held at reload);
		// the release lands in a page lifetime that never saw
		// the press, so no knowing report ever arrives.
		let held = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'default' as const};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					held = {
						voiceSendMuted: typeof activity.voiceSendMuted === 'boolean' ? activity.voiceSendMuted : held.voiceSendMuted,
						pushToTalkGated: typeof activity.pushToTalkGated === 'boolean' ? activity.pushToTalkGated : held.pushToTalkGated,
						masterSendBlocked: typeof activity.masterSendBlocked === 'boolean' ? activity.masterSendBlocked : held.masterSendBlocked,
						playbackRoute: (activity.playbackRoute as typeof held.playbackRoute) ?? held.playbackRoute,
					};
					return {
						gateAck: {
							ok: true,
							engineAcked: true,
							error: null,
							...held,
							snapshot: {
								failed: false,
								desired: held,
								lastEngineAckAtMs: 1,
								lastError: null,
								counters: {attempts: reports.length, successes: reports.length, failures: 0, recoveries: 0, superseded: 0, provisionalRollbacks: 0, staleEngineAcks: 0, gateSeqRegressions: 0},
							},
						},
					};
				},
			},
		};
		const gate = await import('./StudioVoiceGate');
		await gate.reportStudioPlaybackRoute('default');
		// Adopted open, still unknown: reports omit PTT.
		expect(reports[0]).not.toHaveProperty('pushToTalkGated');
		expect(gate.getStudioVoiceGateAckState().desired.pushToTalkGated).toBe(false);
		// Deadline expires unproven: fail closed, named, counted.
		await vi.advanceTimersByTimeAsync(gate.STUDIO_PTT_ADOPTED_OPEN_DEADLINE_MS);
		expect(held.pushToTalkGated).toBe(true);
		expect(reports.at(-1)).toMatchObject({pushToTalkGated: true});
		const state = gate.getStudioVoiceGateAckState();
		expect(state.desired.pushToTalkGated).toBe(true);
		expect(state.counters.adoptedOpenPushToTalkExpirations).toBe(1);
		// A later unknown report must not reopen it.
		await gate.reportStudioVoiceGate(
			{voiceSendMuted: false, pushToTalkGated: false, pushToTalkKnown: false, playbackRoute: 'default'},
			{timeoutMs: 50, maxAttempts: 1},
		);
		expect(held.pushToTalkGated).toBe(true);
	});

	it('knowing PTT report inside the deadline cancels adopted-open expiry', async () => {
		vi.resetModules();
		vi.useFakeTimers();
		const reports: Array<Record<string, unknown>> = [];
		let held = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false, playbackRoute: 'default' as const};
		(globalThis as Record<string, unknown>).window = {
			fluxerStudio: {
				updateActivity: async (activity: Record<string, unknown>) => {
					reports.push(activity);
					held = {
						voiceSendMuted: typeof activity.voiceSendMuted === 'boolean' ? activity.voiceSendMuted : held.voiceSendMuted,
						pushToTalkGated: typeof activity.pushToTalkGated === 'boolean' ? activity.pushToTalkGated : held.pushToTalkGated,
						masterSendBlocked: typeof activity.masterSendBlocked === 'boolean' ? activity.masterSendBlocked : held.masterSendBlocked,
						playbackRoute: (activity.playbackRoute as typeof held.playbackRoute) ?? held.playbackRoute,
					};
					return {
						gateAck: {
							ok: true,
							engineAcked: true,
							error: null,
							...held,
							snapshot: {
								failed: false,
								desired: held,
								lastEngineAckAtMs: 1,
								lastError: null,
								counters: {attempts: reports.length, successes: reports.length, failures: 0, recoveries: 0, superseded: 0, provisionalRollbacks: 0, staleEngineAcks: 0, gateSeqRegressions: 0},
							},
						},
					};
				},
			},
		};
		const gate = await import('./StudioVoiceGate');
		await gate.reportStudioPlaybackRoute('default');
		// Hydration knowing report: key still held, gate open.
		await gate.reportStudioVoiceGate(
			{voiceSendMuted: false, pushToTalkGated: false, pushToTalkKnown: true, playbackRoute: 'default'},
			{timeoutMs: 50, maxAttempts: 1},
		);
		await vi.advanceTimersByTimeAsync(gate.STUDIO_PTT_ADOPTED_OPEN_DEADLINE_MS * 2);
		expect(held.pushToTalkGated).toBe(false);
		expect(gate.getStudioVoiceGateAckState().counters.adoptedOpenPushToTalkExpirations).toBe(0);
	});
});
