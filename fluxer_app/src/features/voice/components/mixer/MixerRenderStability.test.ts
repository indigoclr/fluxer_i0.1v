// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it } from "vitest";
import {
	engineMaterialKey,
	getSettingsRenderCounters,
	mixerLevelsMaterialKey,
	mixerPanelStatusMaterialKey,
	noteSettingsPoll,
	powerMaterialKey,
	resetSettingsRenderCountersForTest,
	VOLATILE_REFRESH_MS,
	volatileRefreshDue,
} from "./MixerRenderStability";

/**
 * Layout-shift / render-count guard for the settings screen
 * がたつき (jitter): volatile measured diagnostics must never
 * count as a material change, so a 1 Hz poll over a running
 * engine cannot re-render the settings tab (and shift layout
 * above the scroll position) more often than the bounded
 * volatile cadence. Material state (silence, faults, running)
 * must still apply on the very next poll.
 */

const runningStatus = (volatile: number) => ({
	running: true,
	ready: true,
	version: "1.0",
	platform: "windows",
	restartCount: 0,
	monitorMode: true,
	binaryPath: "engine.exe",
	silenceWarnings: [] as Array<{ source: string; silent: boolean; message: string; kind?: string }>,
	slotFaults: [] as Array<{ slotId: string; reason: string }>,
	loadingSlotIds: [] as Array<string>,
	activeSources: ["settings"],
	activity: { inCall: false, liveSharing: false, discordSending: false },
	levels: {
		sources: [{ sourceId: "voice-mic", state: "active" }],
		builtinGr: [{ slotId: "gate", clip: false, gateOpen: true }],
		chainSlots: [{ slotId: "gate", loaded: true, bypassed: false, failed: false, processed: true }],
	},
	latency: { totalMs: 12.4, slots: [{ slotId: "gate", latencySamples: 0, failed: false, bypassed: false }] },
	// Volatile measured fields: move on every real poll.
	latencyDiagnostics: {
		tickLateMs: volatile,
		captureRingMs: volatile * 2,
		captureRingMicMs: volatile,
		captureRingInputMs: volatile,
		engineProcessMsMax: volatile / 3,
	},
	droppedPcmFrames: Math.round(volatile * 10),
});

describe("settings render stability gate", () => {
	beforeEach(() => resetSettingsRenderCountersForTest());

	it("volatile diagnostics do not change the material key", () => {
		expect(engineMaterialKey(runningStatus(1.1))).toBe(engineMaterialKey(runningStatus(9.9)));
	});

	it("material state changes the key on the next poll", () => {
		const base = engineMaterialKey(runningStatus(1));
		const silent = runningStatus(1);
		silent.silenceWarnings = [{ source: "voice-mic", silent: true, message: "無音", kind: "silence" }];
		expect(engineMaterialKey(silent)).not.toBe(base);
		const faulted = runningStatus(1);
		faulted.slotFaults = [{ slotId: "gate", reason: "crashed" }];
		expect(engineMaterialKey(faulted)).not.toBe(base);
		expect(engineMaterialKey({ ...runningStatus(1), running: false })).not.toBe(base);
		expect(engineMaterialKey(null)).toBe("null");
	});

	it("60 volatile-only polls apply at most the cadence bound", () => {
		// Simulate the StudioTab poll loop: 1 Hz for a minute over
		// a running engine whose measured diagnostics move every
		// poll. Before the gate this applied (re-rendered) 60x.
		let appliedKey = "";
		let lastAppliedMs = 0;
		for (let second = 0; second < 60; second++) {
			const nowMs = second * 1000;
			const key = engineMaterialKey(runningStatus(second * 0.37));
			if (key !== appliedKey) {
				appliedKey = key;
				lastAppliedMs = nowMs;
				noteSettingsPoll("material");
			} else if (volatileRefreshDue(lastAppliedMs, nowMs)) {
				lastAppliedMs = nowMs;
				noteSettingsPoll("volatile");
			} else {
				noteSettingsPoll("suppressed");
			}
		}
		const counters = getSettingsRenderCounters();
		expect(counters.polls).toBe(60);
		expect(counters.applies).toBeLessThanOrEqual(1 + Math.ceil(60_000 / VOLATILE_REFRESH_MS));
		expect(counters.suppressed).toBe(60 - counters.applies);
	});

	it("power load sample is bucketed, quality is exact", () => {
		const plan = (cpu: number, tier = "high") => ({
			quality: { effectiveTier: tier, meterFps: 60 },
			load: { cpuPercent: cpu, systemCpuPercent: cpu + 1, appTreeCpuPercent: cpu, memoryPressure01: 0.4, rssMB: 512 },
		});
		expect(powerMaterialKey(plan(21))).toBe(powerMaterialKey(plan(23)));
		expect(powerMaterialKey(plan(21))).not.toBe(powerMaterialKey(plan(26)));
		expect(powerMaterialKey(plan(21))).not.toBe(powerMaterialKey(plan(21, "low")));
	});

	it("bank levels identity ignores sub-0.5 dB snapshot wobble", () => {
		const levels = (db: number) => ({
			voiceDb: db,
			liveLeftDb: db,
			liveRightDb: db,
			masterLeftDb: db,
			masterRightDb: db,
			sources: [{ sourceId: "voice-mic", leftDb: db, rightDb: db, state: "active" }],
			buses: [{ busId: "bus1", leftDb: db, rightDb: db }],
			builtinGr: [{ slotId: "gate", grDb: -1, clip: false, gateOpen: true, inDb: db, outDb: db }],
		});
		expect(mixerLevelsMaterialKey(levels(-20.1))).toBe(mixerLevelsMaterialKey(levels(-20.2)));
		expect(mixerLevelsMaterialKey(levels(-20.1))).not.toBe(mixerLevelsMaterialKey(levels(-18)));
		const clipped = levels(-20.1);
		clipped.builtinGr[0].clip = true;
		expect(mixerLevelsMaterialKey(clipped)).not.toBe(mixerLevelsMaterialKey(levels(-20.1)));
	});

	it("free-text ids/reasons cannot collide across field boundaries", () => {
		// Delimiter-joined keys made ["a,b"] identical to
		// ["a","b"], suppressing a material change until the
		// volatile cadence. Structure keeps every row distinct.
		expect(engineMaterialKey({ loadingSlotIds: ["a,b"] }))
			.not.toBe(engineMaterialKey({ loadingSlotIds: ["a", "b"] }));
		expect(engineMaterialKey({ slotFaults: [{ slotId: "a:b", reason: "c" }] }))
			.not.toBe(engineMaterialKey({ slotFaults: [{ slotId: "a", reason: "b:c" }] }));
		expect(engineMaterialKey({ lastError: "x|y", fixedInputError: "" }))
			.not.toBe(engineMaterialKey({ lastError: "x", fixedInputError: "y|" }));
		const levels = (sourceId: string, state: string) => ({
			voiceDb: -20, liveLeftDb: -20, liveRightDb: -20,
			sources: [{ sourceId, state, leftDb: -20, rightDb: -20 }],
		});
		expect(mixerLevelsMaterialKey(levels("a:b", "c")))
			.not.toBe(mixerLevelsMaterialKey(levels("a", "b:c")));
		// Identical state still suppresses (がたつき guard intact).
		expect(engineMaterialKey({ loadingSlotIds: ["a", "b"] }))
			.toBe(engineMaterialKey({ loadingSlotIds: ["a", "b"] }));
	});

	it("a backwards wall clock makes volatile diagnostics due at once", () => {
		expect(volatileRefreshDue(1_000_000, 500_000)).toBe(true);
		expect(volatileRefreshDue(1_000_000, 1_000_000 + VOLATILE_REFRESH_MS - 1)).toBe(false);
		expect(volatileRefreshDue(1_000_000, 1_000_000 + VOLATILE_REFRESH_MS)).toBe(true);
	});

	it("live gate/clip state is volatile, not material", () => {
		// gateOpen follows speech pauses and clip is a per-block
		// snapshot: including either made the 1 Hz settings poll
		// apply (re-render the whole tab) on essentially every
		// poll while talking with a gate inserted. The live
		// strip draws both from the push feed; the poll snapshot
		// still refreshes on the volatile cadence.
		const open = runningStatus(1);
		const closed = runningStatus(1);
		closed.levels.builtinGr[0].gateOpen = false;
		closed.levels.builtinGr[0].clip = true;
		expect(engineMaterialKey(closed)).toBe(engineMaterialKey(open));
		const levels = (gateOpen: boolean) => ({
			voiceDb: -20, liveLeftDb: -20, liveRightDb: -20,
			builtinGr: [{ slotId: "gate", grDb: -1, clip: false, gateOpen }],
		});
		expect(mixerLevelsMaterialKey(levels(false))).toBe(mixerLevelsMaterialKey(levels(true)));
	});

	it("mixer panel key excludes volatile counters, ages and measured latency", () => {
		const status = (volatile: number) => ({
			running: true, ready: true, version: "1.0", restartCount: 0,
			desiredRunning: true, stopReason: null, monitorMode: true,
			lastError: null, fixedInputError: null,
			silenceWarning: null, silenceWarnings: [], slotFaults: [],
			loadingSlotIds: [], activeSources: ["settings"],
			levels: { captureRingMs: volatile, tickLateMs: volatile / 7 },
			latency: { totalMs: 12.4, path: { estimatedLiveMs: 30 + volatile, compensationMs: 5.2 } },
			suppression: {
				screenShareDirect: true, audioShareWantedState: "wanted",
				audioShareWantedSeq: volatile, audioShareSuppressed: true,
				audioShareDirectLive: true, suppressedSourceIds: ["mic"],
				suppressedPeakDb: -20 + volatile, suppressedEpisodePeakDb: -10,
				audioShareProofShareable: true, audioShareProofCode: "ok",
				audioShareProofReason: "", audioShareProofEvaluations: volatile,
				audioShareProofAgeMs: volatile * 250, suppressionAgeMs: volatile * 250,
				audioShareNotEvaluatedAgeMs: volatile, suppressionReportSeq: volatile,
				suppressionVerdict: "signal-proven", suppressionReason: "",
				suppressedRoutes: 1, overlapExcluded: true,
				retiringCaptureCount: 0, retiringCaptureSource: null,
				retiringNoSendSources: [], suppressionStale: false,
				audioShareCaptureLive: true, audioShareCaptureStopping: false,
				shareDirectPcmDroppedEvents: volatile,
			},
		});
		// 250 ms panel poll: ages/counters/peaks move every poll;
		// the old delimiter key applied setStatus at 4 Hz.
		expect(mixerPanelStatusMaterialKey(status(1), false))
			.toBe(mixerPanelStatusMaterialKey(status(9), false));
		// Material verdict flip and report expiry still apply at once.
		const flipped = status(1);
		flipped.suppression.suppressionVerdict = "unproven";
		expect(mixerPanelStatusMaterialKey(flipped, false))
			.not.toBe(mixerPanelStatusMaterialKey(status(1), false));
		expect(mixerPanelStatusMaterialKey(status(1), true))
			.not.toBe(mixerPanelStatusMaterialKey(status(1), false));
		// Free text cannot collide across boundaries.
		expect(mixerPanelStatusMaterialKey({ loadingSlotIds: ["a,b"] }, false))
			.not.toBe(mixerPanelStatusMaterialKey({ loadingSlotIds: ["a", "b"] }, false));
	});
});
