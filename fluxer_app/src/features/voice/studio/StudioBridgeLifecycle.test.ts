// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';

const bridgeMock = vi.hoisted(() => ({
	startStudioPcmBridge: vi.fn(),
}));
vi.mock('@app/features/voice/studio/StudioPcmBridge', () => ({
	startStudioPcmBridge: bridgeMock.startStudioPcmBridge,
	// Real proof predicate (mirrors StudioPcmBridge): counters
	// must increase with a live, unmuted sender present.
	masterSenderProofAdvanced: (
		baseline: {bytesSent: number | null; packetsSent: number | null} | null,
		current: {
			publicationPresent: boolean;
			senderPresent: boolean;
			publicationMuted: boolean | null;
			senderTrackState: string | null;
			bytesSent: number | null;
			packetsSent: number | null;
		},
	) =>
		baseline != null &&
		current.publicationPresent &&
		current.senderPresent &&
		current.publicationMuted === false &&
		current.senderTrackState === 'live' &&
		((baseline.bytesSent != null &&
			current.bytesSent != null &&
			current.bytesSent > baseline.bytesSent) ||
			(baseline.packetsSent != null &&
				current.packetsSent != null &&
				current.packetsSent > baseline.packetsSent)),
}));
vi.mock('@app/features/voice/studio/FixedInputVolume', () => ({
	ensureFixedTrackInputVolumeMigrated: async () => undefined,
}));
vi.mock('@app/features/voice/studio/MicDeviceSync', () => ({
	getStandardMicSyncState: () => ({unresolved: false, message: null}),
	onStandardMicSyncChange: () => () => undefined,
	verifyStandardMicSync: async () => ({unresolved: false, message: null}),
}));
vi.mock('@app/features/voice/studio/StudioLocalMonitor', () => ({
	ensureStudioLocalMonitor: () => undefined,
}));
import {reportStudioVoiceGate} from '@app/features/voice/engine/StudioVoiceGate';
import {
	evaluateStudioShareDirectProof,
	getStudioShareDirectState,
	getStudioVoiceSendState,
	isStudioSendActiveRetryBlocked,
	STUDIO_SEND_ACTIVE_MAX_FAILURES,
	studioSendActiveRetryDelayMs,
	isStandardVoiceSendActive,
	isStudioVoiceSendActive,
	notifyStudioRoomConnected,
	notifyStudioRoomDisconnected,
	studioBridgeKey,
	studioBridgeRetryDelayMs,
	withStudioBridgeTimeout,
} from './StudioBridgeLifecycle';

describe('studioBridgeKey (restart identity)', () => {
	const base = {
		audioShare: {
			enabled: true,
			destination: 'fluxer' as const,
			trackName: 'Share',
			outputName: 'IF Loopback',
			outputId: '{if-1}',
			outputGroup: 'capture',
			channelPairStart: 0,
		},
	};
	it('same shape keeps the same key (no mid-call restart)', () => {
		expect(studioBridgeKey(base)).toBe(studioBridgeKey(structuredClone(base)));
	});
	it('masterRouted is part of the key (fixing routing live republishes Master)', () => {
		expect(studioBridgeKey({...base, masterRouted: false})).not.toBe(studioBridgeKey(base));
		expect(studioBridgeKey({...base, masterRouted: true})).toBe(studioBridgeKey(base));
	});
	it('output identity and channel pair are part of the key', () => {
		const otherPair = structuredClone(base);
		otherPair.audioShare.channelPairStart = 2;
		expect(studioBridgeKey(otherPair)).not.toBe(studioBridgeKey(base));
		const otherDevice = structuredClone(base);
		otherDevice.audioShare.outputId = '{if-2}'; // same display name
		expect(studioBridgeKey(otherDevice)).not.toBe(studioBridgeKey(base));
		const otherGroup = structuredClone(base);
		otherGroup.audioShare.outputGroup = 'render-loopback';
		expect(studioBridgeKey(otherGroup)).not.toBe(studioBridgeKey(base));
	});
});

describe('bridge retry backoff', () => {
	it('backs off 1s/2s/4s/8s capped at 15s', () => {
		expect([0, 1, 2, 3, 4, 10].map(studioBridgeRetryDelayMs)).toEqual([
			1000, 2000, 4000, 8000, 15000, 15000,
		]);
	});
});

describe('bridge start/stop timeout', () => {
	it('rejects a hung operation and stops a late resolve', async () => {
		let lateStopped = false;
		let resolveLate: (value: {stop: () => Promise<void>}) => void = () => undefined;
		const hung = new Promise<{stop: () => Promise<void>}>((resolve) => {
			resolveLate = resolve;
		});
		await expect(
			withStudioBridgeTimeout(hung, 10, 'start', (late) => void late.stop()),
		).rejects.toThrow('timed out');
		resolveLate({
			stop: async () => {
				lateStopped = true;
			},
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(lateStopped).toBe(true);
	});
});

describe('direct share proof (bus 2, independent of Master)', () => {
	const base = {
		wanted: true,
		screenShareDirect: false,
		published: true,
		pcmAgeMs: 10,
		senderAdvancedAgeMs: 100,
		provingAgeMs: 500,
	};
	it('proves only with fresh PCM and advancing sender counters', () => {
		expect(evaluateStudioShareDirectProof(base)).toEqual({
			mode: 'proven',
			reason: 'share-sender-proven',
		});
		// Published but 0-byte / never-advancing sender: failed
		// after the deadline, never claimed as sharing.
		expect(
			evaluateStudioShareDirectProof({
				...base,
				senderAdvancedAgeMs: null,
				provingAgeMs: 4_001,
			}),
		).toEqual({mode: 'failed', reason: 'share-sender-unproven'});
		expect(
			evaluateStudioShareDirectProof({...base, senderAdvancedAgeMs: null}),
		).toEqual({mode: 'proving', reason: 'share-sender-waiting'});
	});
	it('PCM stall and sender stall are explicit failures with recovery', () => {
		expect(evaluateStudioShareDirectProof({...base, pcmAgeMs: 2_501})).toEqual({
			mode: 'failed',
			reason: 'share-pcm-stopped',
		});
		expect(
			evaluateStudioShareDirectProof({...base, senderAdvancedAgeMs: 6_001}),
		).toEqual({mode: 'failed', reason: 'share-sender-stalled'});
		// Fresh PCM + counters advancing again recovers.
		expect(evaluateStudioShareDirectProof(base).mode).toBe('proven');
		expect(
			evaluateStudioShareDirectProof({...base, pcmAgeMs: null, provingAgeMs: 4_001}),
		).toEqual({mode: 'failed', reason: 'share-pcm-timeout'});
		expect(
			evaluateStudioShareDirectProof({...base, published: false, provingAgeMs: 4_001}),
		).toEqual({mode: 'failed', reason: 'share-not-published'});
	});
	it('screen-share direct suppression is named, and unproven suppression fails', () => {
		expect(
			evaluateStudioShareDirectProof({
				...base,
				screenShareDirect: true,
				published: false,
			}),
		).toEqual({mode: 'suppressed', reason: 'screen-share-direct-priority'});
		// Share track still published alongside screen direct:
		// pending inside the deadline, explicit failure after.
		expect(
			evaluateStudioShareDirectProof({...base, screenShareDirect: true}),
		).toEqual({mode: 'proving', reason: 'share-suppression-pending'});
		expect(
			evaluateStudioShareDirectProof({
				...base,
				screenShareDirect: true,
				provingAgeMs: 4_001,
			}),
		).toEqual({mode: 'failed', reason: 'share-suppression-unproven'});
		expect(evaluateStudioShareDirectProof({...base, wanted: false}).mode).toBe(
			'inactive',
		);
		expect(getStudioShareDirectState().mode).toBe('inactive');
	});
});

describe('Gate 1 Master lifecycle', () => {
	it('is explicit no-send when the studio bridge is absent (no raw bypass)', () => {
		notifyStudioRoomConnected({} as never);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'bridge-unavailable'});
		expect(isStandardVoiceSendActive()).toBe(false);
		expect(isStudioVoiceSendActive()).toBe(false);
	});

	it('disconnect is idempotent and clears the send state', () => {
		notifyStudioRoomDisconnected();
		notifyStudioRoomDisconnected();
		expect(getStudioVoiceSendState().mode).toBe('inactive');
		expect(isStandardVoiceSendActive()).toBe(false);
	});
});

describe('batch A: hung initial getState', () => {
	it('times out into explicit unavailable no-send', async () => {
		vi.useFakeTimers();
		try {
			(globalThis as Record<string, unknown>).window = {
				fluxerStudioPcm: {
					getState: () => new Promise(() => undefined),
					onState: () => () => undefined,
				},
			};
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'bridge-state-timeout',
			});
			expect(isStandardVoiceSendActive()).toBe(false);
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
});

describe('Master unmute failure retry (explicit no-send, no flapping)', () => {
	it('backs off 1s/2s/4s/8s capped at 15s', () => {
		expect([1, 2, 3, 4, 5, 9].map(studioSendActiveRetryDelayMs)).toEqual([
			1000, 2000, 4000, 8000, 15000, 15000,
		]);
	});

	it('blocks re-activation during backoff, but exhaustion never latches forever', () => {
		expect(
			isStudioSendActiveRetryBlocked({failureCount: 1, retryAtMs: 2000, nowMs: 1999}),
		).toBe(true);
		expect(
			isStudioSendActiveRetryBlocked({failureCount: 1, retryAtMs: 2000, nowMs: 2000}),
		).toBe(false);
		// Past the cap the delay stays capped, yet once the
		// backoff instant passes a retry may recover: failure
		// count alone must not fix the call in no-send.
		expect(
			isStudioSendActiveRetryBlocked({
				failureCount: STUDIO_SEND_ACTIVE_MAX_FAILURES + 10,
				retryAtMs: 2000,
				nowMs: 1999,
			}),
		).toBe(true);
		expect(
			isStudioSendActiveRetryBlocked({
				failureCount: STUDIO_SEND_ACTIVE_MAX_FAILURES + 10,
				retryAtMs: 2000,
				nowMs: 2000,
			}),
		).toBe(false);
		expect(isStudioSendActiveRetryBlocked({failureCount: 0, retryAtMs: 0, nowMs: 0})).toBe(false);
	});
});

describe('Master claim ordering and parallel unmute latch', () => {
	const state = {
		activity: {inCall: true, liveSharing: false},
		settings: {masterRouted: true, fixedInputError: null, audioShare: {enabled: false}},
	};
	let onState: ((next: typeof state) => void) | null = null;

	function installBridge(
		setSendActive: (active: boolean) => Promise<void>,
		probeBytes: () => number = (() => {
			let bytes = 0;
			return () => (bytes += 100);
		})(),
	) {
		const handle = {
			stop: async () => undefined,
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			lastMasterPcmAtMs: () => Date.now(),
			setSendActive,
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				bytesSent: probeBytes(),
				packetsSent: null,
				atMs: Date.now(),
				error: null,
			}),
		};
		bridgeMock.startStudioPcmBridge.mockReset();
		bridgeMock.startStudioPcmBridge.mockResolvedValue(handle);
		(globalThis as Record<string, unknown>).window = {
			fluxerStudioPcm: {
				getState: async () => state,
				onState: (callback: (next: typeof state) => void) => {
					onState = callback;
					return () => undefined;
				},
			},
		};
		return handle;
	}

	afterEach(() => {
		notifyStudioRoomDisconnected();
		delete (globalThis as Record<string, unknown>).window;
		onState = null;
		vi.useRealTimers();
	});

	it('does not claim Master before the unmute succeeds', async () => {
		let resolveUnmute: () => void = () => undefined;
		const calls: Array<boolean> = [];
		installBridge((active) => {
			calls.push(active);
			if (!active) return Promise.resolve();
			return new Promise<void>((resolve) => {
				resolveUnmute = resolve;
			});
		});
		notifyStudioRoomConnected({} as never);
		await vi.waitFor(() => expect(calls).toEqual([true]));
		// Unmute still in flight: explicit non-Master state.
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		expect(isStudioVoiceSendActive()).toBe(false);
		resolveUnmute();
		await vi.waitFor(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('parallel reconciles join one unmute; its failure counts once and later recovers', async () => {
		vi.useFakeTimers();
		let rejectUnmute: (error: Error) => void = () => undefined;
		let unmuteCalls = 0;
		let failUnmute = true;
		installBridge((active) => {
			if (!active) return Promise.resolve();
			unmuteCalls += 1;
			if (!failUnmute) return Promise.resolve();
			return new Promise<void>((_resolve, reject) => {
				rejectUnmute = reject;
			});
		});
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(0);
		expect(unmuteCalls).toBe(1);
		// State pushes + watchdog ticks while the unmute is in
		// flight must not issue parallel unmutes.
		onState?.(state);
		onState?.(state);
		await vi.advanceTimersByTimeAsync(1500);
		expect(unmuteCalls).toBe(1);
		expect(getStudioVoiceSendState().mode).not.toBe('master');
		rejectUnmute(new Error('unmute failed'));
		await vi.advanceTimersByTimeAsync(0);
		expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'master-unmute-failed'});
		// One failure = 1 s backoff (not multiplied by the
		// parallel reconciles): the watchdog retry after it
		// recovers once unmute succeeds again.
		failUnmute = false;
		await vi.advanceTimersByTimeAsync(2000);
		expect(unmuteCalls).toBe(2);
		expect(getStudioVoiceSendState().mode).toBe('master');
	});

	it('restart drops the Master claim until the new unmute succeeds', async () => {
		installBridge(async () => undefined);
		notifyStudioRoomConnected({} as never);
		await vi.waitFor(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		// Settings change restarts the bridge; the replacement
		// publication's unmute hangs.
		let resolveUnmute: () => void = () => undefined;
		const second = {
			stop: async () => undefined,
			voiceSend: 'master',
			publishMaster: true,
			firstMasterPcm: Promise.resolve(true),
			lastMasterPcmAtMs: () => Date.now(),
			setSendActive: (active: boolean) =>
				active
					? new Promise<void>((resolve) => {
							resolveUnmute = resolve;
						})
					: Promise.resolve(),
			probeMasterSender: async () => ({
				publicationPresent: true,
				senderPresent: true,
				publicationMuted: false,
				senderTrackState: 'live',
				bytesSent: (secondBytes += 100),
				packetsSent: null,
				atMs: Date.now(),
				error: null,
			}),
		};
		let secondBytes = 0;
		bridgeMock.startStudioPcmBridge.mockResolvedValue(second);
		onState?.({
			...state,
			settings: {
				...state.settings,
				audioShare: {
					enabled: true,
					destination: 'fluxer',
					trackName: 'Share',
					outputName: 'IF Loopback',
					outputId: '{if-1}',
					outputGroup: 'capture',
					channelPairStart: 0,
				},
			},
		} as never);
		await vi.waitFor(() =>
			expect(getStudioVoiceSendState()).toMatchObject({mode: 'unavailable', reason: 'bridge-restarting'}),
		);
		resolveUnmute();
		await vi.waitFor(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});

	it('0-byte sender never claims Master: explicit unproven no-send', async () => {
		vi.useFakeTimers();
		installBridge(async () => undefined, () => 0);
		notifyStudioRoomConnected({} as never);
		await vi.advanceTimersByTimeAsync(3_500);
		expect(getStudioVoiceSendState()).toMatchObject({
			mode: 'unavailable',
			reason: 'master-sender-unproven',
		});
		expect(isStudioVoiceSendActive()).toBe(false);
	});

	it('gate ack failure deactivates claimed Master; ack recovery re-proves and resumes', async () => {
		installBridge(async () => undefined);
		notifyStudioRoomConnected({} as never);
		await vi.waitFor(() => expect(getStudioVoiceSendState().mode).toBe('master'));
		const windowRecord = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
		windowRecord.fluxerStudio = {
			updateActivity: async () => ({gateAck: {ok: false, error: 'engine ack timeout'}}),
		};
		await expect(
			reportStudioVoiceGate(
				{voiceSendMuted: true, pushToTalkGated: false},
				{timeoutMs: 50, maxAttempts: 1, retryDelayMs: () => 1},
			),
		).resolves.toBe(false);
		await vi.waitFor(() =>
			expect(getStudioVoiceSendState()).toMatchObject({
				mode: 'unavailable',
				reason: 'gate-ack-failed',
			}),
		);
		windowRecord.fluxerStudio = {
			updateActivity: async (activity: Record<string, unknown>) => ({
				gateAck: {
					ok: true,
					engineAcked: true,
					error: null,
					voiceSendMuted: activity.voiceSendMuted,
					pushToTalkGated: activity.pushToTalkGated,
					masterSendBlocked: activity.masterSendBlocked,
				},
			}),
		};
		await expect(
			reportStudioVoiceGate({voiceSendMuted: false, pushToTalkGated: false}),
		).resolves.toBe(true);
		await vi.waitFor(() => expect(getStudioVoiceSendState().mode).toBe('master'));
	});
});
