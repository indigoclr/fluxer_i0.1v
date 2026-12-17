// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import Authentication from '@app/features/auth/state/Authentication';
import Channels from '@app/features/channel/state/Channels';
import Guilds from '@app/features/guild/state/Guilds';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {
	createVoiceMeshRoom,
	holdVoiceMeshConversion,
	isVoiceMeshRoom,
} from '@app/features/voice/engine/mesh/VoiceMeshRoom';
import {Store} from '@app/features/voice/engine/Store';
import {sendVoiceStateDisconnect} from '@app/features/voice/engine/VoiceChannelConnector';
import {
	createVoiceConnectionSnapshot,
	getVoiceConnectionFailedTarget,
	getVoiceConnectionFailureReason,
	isLatestVoiceConnectionAttempt,
	isVoiceConnectionFailed,
	selectVoiceConnectionServerUpdateDecision,
	transitionVoiceConnectionSnapshot,
	type VoiceConnectionEvent,
	type VoiceConnectionLocalDisconnectReason,
	type VoiceConnectionSnapshot,
} from '@app/features/voice/engine/VoiceConnectionStateMachine';
import {VoiceConnectionThrottle} from '@app/features/voice/engine/VoiceConnectionThrottle';
import {
	classifyVoiceJoinError,
	type VoiceJoinFailureReason,
} from '@app/features/voice/engine/VoiceJoinFailure';
import {withVoiceTimeout} from '@app/features/voice/engine/VoiceTeardown';
import {
	createE2EEKeyProvider,
	createE2EEWorker,
	ownE2EEWorker,
	releaseE2EEWorker,
} from '@app/features/voice/engine/VoiceE2EEKeyProvider';
import {getSharedVoiceAudioContext} from '@app/features/voice/engine/VoiceSharedAudioContext';
import {
	releaseCaptureWithRepublishedTrack,
	selectLocalMediaPublicationsForConnectionRepublish,
} from '@app/features/voice/engine/VoiceTrackPublicationUtils';
import {
	assertDisconnectReason,
	assertNonEmptyString,
	assertOptionalNonEmptyString,
	assertVoiceServerUpdateShape,
	hasAnyTerminalTransport,
	isReadyToRepublishTrack,
} from '@app/features/voice/engine/v2/VoiceEngineV2AppAdapterAssertions';
import {VoiceEngineV2AppReconnectPolicy} from '@app/features/voice/engine/v2/VoiceEngineV2AppReconnectPolicy';
import VoiceRegionTeleport from '@app/features/voice/state/VoiceRegionTeleport';
import {resolveVoiceChannelBitrate} from '@fluxer/constants/src/GuildConstants';
import {
	armStudioExplicitJoinOrigin,
	ensureStudioRoomConnected,
	notifyStudioRoomConnected,
	notifyStudioRoomDisconnected,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {isStudioBridgeTrack} from '@app/features/voice/studio/StudioPcmBridge';
import {
	findVideoPublishCodecPolicyViolation,
	getRoomVideoPublishDefaults,
} from '@app/features/voice/utils/CodecCapabilityDetector';
import {getH264HardwareProfilesSync} from '@app/features/voice/utils/GpuEncoderCapabilities';
import {
	clearScreenShareDecodeFailures,
	getVideoDecoderExclusionsSync,
	loadVideoDecoderExclusions,
} from '@app/features/voice/utils/VideoDecoderCapabilities';
import {getScreenShareBitrateCeilingBps} from '@app/features/voice/utils/VideoQualityEntitlement';
import type {
	ExternalE2EEKeyProvider,
	LocalTrack,
	Room,
	RoomConnectOptions,
	RoomOptions,
	TrackPublishOptions,
} from 'livekit-client';
import {Room as LiveKitRoom, Track} from 'livekit-client';
import {makeObservable, observableRef} from 'mobx';
import type {Subscription} from 'rxjs';
import {timer} from 'rxjs';

const logger = new Logger('VoiceEngineV2AppConnectionHostAdapter');
const VOICE_SERVER_TIMEOUT_MS = 5000;
const QUEUED_JOIN_MAX_RETRY_MS = 30_000;
const QUEUED_JOIN_MIN_JITTER_MS = 250;
const QUEUED_JOIN_MAX_RETRIES = 30;
const VIDEO_DECODER_EXCLUSION_TIMEOUT_MS = 500;
const ROOM_CONNECT_TIMEOUT_MS = 15000;
const E2EE_SETUP_TIMEOUT_MS = 10000;
/** After roomReady, RoomEvent.Connected proof must arrive within this. */
const CONNECTED_PROOF_TIMEOUT_MS = 10000;

export interface VoiceServerUpdateData {
	token: string;
	endpoint: string;
	connection_id: string;
	guild_id?: string;
	channel_id?: string;
	e2ee_key?: string | null;
	ice_servers?: Array<Pick<RTCIceServer, 'urls'>>;
	room?: string | null;
}

interface VoiceConnectionState {
	room: Room | null;
	guildId: string | null;
	channelId: string | null;
	connecting: boolean;
	connected: boolean;
	reconnecting: boolean;
	voiceServerEndpoint: string | null;
	connectionId: string | null;
}

interface RegionHotSwapState {
	pendingRoom: Room | null;
	previousRoom: Room | null;
	inProgress: boolean;
}

type HotSwapQueuedOperation = () => void | Promise<void>;
type VoiceConnectFailureHandler = (
	guildId: string | null,
	channelId: string,
	connectionId: string | null,
	attemptId: number,
	error: unknown,
) => void | Promise<void>;

const initialConnectionState: VoiceConnectionState = {
	room: null,
	guildId: null,
	channelId: null,
	connecting: false,
	connected: false,
	reconnecting: false,
	voiceServerEndpoint: null,
	connectionId: null,
};
const initialHotSwapState: RegionHotSwapState = {
	pendingRoom: null,
	previousRoom: null,
	inProgress: false,
};
const REGION_HOT_SWAP_TIMEOUT_MS = 10000;

async function getRoomVideoDecoderExclusions(): Promise<RoomOptions['subscriberVideoCodecExclusions']> {
	let timeoutId: NodeJS.Timeout | undefined;
	const timeout = new Promise<null>((resolve) => {
		timeoutId = setTimeout(() => resolve(null), VIDEO_DECODER_EXCLUSION_TIMEOUT_MS);
	});
	try {
		await Promise.race([loadVideoDecoderExclusions(), timeout]);
	} finally {
		if (timeoutId !== undefined) {
			clearTimeout(timeoutId);
		}
	}
	const exclusions = getVideoDecoderExclusionsSync();
	return exclusions && exclusions.length > 0 ? exclusions : undefined;
}

function createWebAudioMixOption(): RoomOptions['webAudioMix'] {
	const audioContext = getSharedVoiceAudioContext();
	if (audioContext) {
		assert.notEqual(audioContext.state, 'closed', 'shared voice AudioContext handed to LiveKit must not be closed');
		return {audioContext};
	}
	return true;
}

function createRoomPublishDefaults(): RoomOptions['publishDefaults'] {
	return {
		screenShareEncoding: {
			maxBitrate: getScreenShareBitrateCeilingBps(),
			maxFramerate: 30,
			priority: 'high',
		},
		...getRoomVideoPublishDefaults(),
	};
}

function createRoomOptions(
	e2eeKey: string | null,
	subscriberVideoCodecExclusions: RoomOptions['subscriberVideoCodecExclusions'],
): {
	roomOptions: RoomOptions;
	e2eeKeyProvider: ExternalE2EEKeyProvider | null;
	e2eeWorker: Worker | null;
} {
	const roomOptions: RoomOptions = {
		adaptiveStream: false,
		dynacast: true,
		webAudioMix: createWebAudioMixOption(),
		publishDefaults: createRoomPublishDefaults(),
		subscriberVideoCodecExclusions,
		h264HardwareProfiles: getH264HardwareProfilesSync()?.profiles,
	};
	let e2eeKeyProvider: ExternalE2EEKeyProvider | null = null;
	let e2eeWorker: Worker | null = null;
	if (e2eeKey) {
		try {
			e2eeKeyProvider = createE2EEKeyProvider();
			e2eeWorker = createE2EEWorker();
			roomOptions.e2ee = {keyProvider: e2eeKeyProvider, worker: e2eeWorker};
		} catch (error) {
			logger.error('Failed to construct E2EE key provider/worker', error);
			e2eeWorker?.terminate();
			e2eeKeyProvider = null;
			e2eeWorker = null;
		}
	}
	return {roomOptions, e2eeKeyProvider, e2eeWorker};
}

function requireCurrentUserId(): string {
	const userId = Authentication.currentUserId;
	assertNonEmptyString(userId, 'mesh room current user id');
	return userId;
}

function createRoomConnectOptions(): RoomConnectOptions {
	const connectOptions: RoomConnectOptions = {
		autoSubscribe: false,
	};
	assert.equal(connectOptions.autoSubscribe, false, 'LiveKit connect options must not auto-subscribe');
	return connectOptions;
}

class VoiceEngineV2AppConnectionHostAdapter extends Store {
	connectionState: VoiceConnectionState = initialConnectionState;
	hotSwapState: RegionHotSwapState = initialHotSwapState;
	private connectionSnapshot: VoiceConnectionSnapshot = createVoiceConnectionSnapshot();
	private throttle = new VoiceConnectionThrottle();
	private reconnect = new VoiceEngineV2AppReconnectPolicy();
	private voiceServerTimeoutSub: Subscription | null = null;
	private queuedJoinRetrySub: Subscription | null = null;
	private queuedJoinRetries: {attemptId: number; count: number} = {attemptId: -1, count: 0};
	private hotSwapTimeoutSub: Subscription | null = null;
	private isLocalDisconnecting = false;
	private hotSwapOperationQueue: Array<HotSwapQueuedOperation> = [];

	constructor() {
		super();
		makeObservable(this, {
			connectionState: observableRef,
			hotSwapState: observableRef,
		});
		this.throttle.subscribe(() => this.emitChange());
		this.reconnect.subscribe(() => this.emitChange());
	}

	get room(): Room | null {
		return this.connectionState.room;
	}

	get guildId(): string | null {
		return this.connectionState.guildId;
	}

	get channelId(): string | null {
		return this.connectionState.channelId;
	}

	get connected(): boolean {
		return this.connectionState.connected;
	}

	get connecting(): boolean {
		return this.connectionState.connecting;
	}

	get reconnecting(): boolean {
		return this.connectionState.reconnecting;
	}

	get connectionId(): string | null {
		return this.connectionState.connectionId;
	}

	get voiceServerEndpoint(): string | null {
		return this.connectionState.voiceServerEndpoint;
	}

	get shouldAutoReconnect(): boolean {
		return this.reconnect.shouldAutoReconnect;
	}

	get disconnecting(): boolean {
		return this.isLocalDisconnecting;
	}

	get localDisconnectReason(): VoiceConnectionLocalDisconnectReason {
		return this.connectionSnapshot.context.localDisconnectReason;
	}

	get connectFailed(): boolean {
		return isVoiceConnectionFailed(this.connectionSnapshot);
	}

	get connectFailedTarget(): {guildId: string | null; channelId: string} | null {
		return getVoiceConnectionFailedTarget(this.connectionSnapshot);
	}

	get connectFailureReason(): VoiceJoinFailureReason | null {
		return getVoiceConnectionFailureReason(this.connectionSnapshot);
	}

	/**
	 * Fail the current join attempt with a named reason (gateway
	 * errors, pre-flight aborts after start). Only a connecting /
	 * channel-move attempt can fail this way; an established
	 * connection is never torn down by a late failure report.
	 */
	failConnectionAttempt(reason: VoiceJoinFailureReason): boolean {
		const {connecting, connected, reconnecting} = this.connectionState;
		if (connected || (!connecting && !reconnecting && !this.connectFailed)) return false;
		this.clearConnectedProofDeadline();
		armStudioExplicitJoinOrigin(false);
		this.update(() => {
			this.transitionConnection({type: 'connection.failed', reason});
		});
		this.throttle.setInFlightConnect(false);
		this.reconnect.setReconnectState('error');
		return true;
	}

	private connectedProofTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingConnectFailed: {
		guildId: string | null;
		channelId: string;
		connectionId: string | null;
		attemptId: number;
		handler: VoiceConnectFailureHandler | undefined;
	} | null = null;

	private clearConnectedProofDeadline(): void {
		if (this.connectedProofTimer != null) clearTimeout(this.connectedProofTimer);
		this.connectedProofTimer = null;
		this.pendingConnectFailed = null;
	}

	/**
	 * Room connect resolved but the Connected proof has not been
	 * applied: bound the wait. Expiry is a named failure, the
	 * room is disconnected, and the facade callback cleans the
	 * gateway voice state. Nothing claims "connected" meanwhile.
	 */
	private scheduleConnectedProofDeadline(
		room: Room,
		guildId: string | null,
		channelId: string,
		connectionId: string | null,
		attemptId: number,
		onConnectFailed: VoiceConnectFailureHandler | undefined,
	): void {
		this.clearConnectedProofDeadline();
		if (this.connectionState.connected) return;
		this.pendingConnectFailed = {guildId, channelId, connectionId, attemptId, handler: onConnectFailed};
		this.connectedProofTimer = setTimeout(() => {
			this.connectedProofTimer = null;
			const pending = this.pendingConnectFailed;
			this.pendingConnectFailed = null;
			if (pending == null || !this.isLatestConnectionAttempt(pending.attemptId)) return;
			if (this.connectionState.connected || this.connectFailed) return;
			logger.error('Connected proof timed out after roomReady', {
				guildId: pending.guildId,
				channelId: pending.channelId,
				attemptId: pending.attemptId,
			});
			this.notifyStudioDisconnectedSafely();
			this.disconnectRoomSafely(room, 'connected-proof-timeout');
			this.update(() => {
				this.transitionConnection({type: 'connection.failed', reason: 'connected-proof-timeout'});
			});
			this.throttle.setInFlightConnect(false);
			this.reconnect.setReconnectState('error');
			void Promise.resolve(
				pending.handler?.(
					pending.guildId,
					pending.channelId,
					pending.connectionId,
					pending.attemptId,
					new Error('Connected proof timed out'),
				),
			).catch((callbackError: unknown) =>
				logger.warn('Voice connect-failed callback failed', {error: callbackError}),
			);
		}, CONNECTED_PROOF_TIMEOUT_MS);
	}

	private async drainHotSwapQueue(): Promise<void> {
		const ops = this.hotSwapOperationQueue.splice(0);
		if (ops.length === 0) return;
		this.update(() => {
			this.transitionConnection({type: 'hotSwap.drainQueue'});
		});
		logger.debug('Draining hot-swap operation queue', {count: ops.length});
		for (const op of ops) {
			try {
				await op();
			} catch (error) {
				logger.warn('Queued hot-swap operation failed during drain', {error});
			}
		}
	}

	private clearHotSwapQueue(): void {
		if (this.hotSwapOperationQueue.length > 0) {
			logger.debug('Clearing hot-swap operation queue', {discarded: this.hotSwapOperationQueue.length});
		}
		this.hotSwapOperationQueue.length = 0;
		this.update(() => {
			this.transitionConnection({type: 'hotSwap.clearQueue'});
		});
	}

	get lastConnectedChannel(): {
		guildId: string;
		channelId: string;
	} | null {
		return this.reconnect.lastConnectedChannel;
	}

	private transitionConnection(event: VoiceConnectionEvent): void {
		const wasTeleporting = this.hotSwapState.inProgress;
		this.connectionSnapshot = transitionVoiceConnectionSnapshot(this.connectionSnapshot, event);
		const {context} = this.connectionSnapshot;
		this.connectionState = {
			room: context.room as Room | null,
			guildId: context.guildId,
			channelId: context.channelId,
			connecting: context.connecting,
			connected: context.connected,
			reconnecting: context.reconnecting,
			voiceServerEndpoint: context.voiceServerEndpoint,
			connectionId: context.connectionId,
		};
		this.hotSwapState = {
			pendingRoom: context.hotSwap.pendingRoom as Room | null,
			previousRoom: context.hotSwap.previousRoom as Room | null,
			inProgress: context.hotSwap.inProgress,
		};
		const isTeleporting = this.hotSwapState.inProgress;
		if (isTeleporting && !wasTeleporting) {
			VoiceRegionTeleport.beginTeleport(context.channelId);
		}
		if (!isTeleporting && wasTeleporting) {
			VoiceRegionTeleport.endTeleport();
		}
	}

	private isLatestConnectionAttempt(attemptId: number): boolean {
		return (
			isLatestVoiceConnectionAttempt(this.connectionSnapshot, attemptId) && this.throttle.isLatestAttempt(attemptId)
		);
	}

	private syncThrottleToCurrentAttempt(): void {
		this.throttle.setLatestAttemptId(this.connectionSnapshot.context.connectionAttemptId);
	}

	private invalidateThrottleAttempt(): void {
		this.throttle.setLatestAttemptId(this.connectionSnapshot.context.connectionAttemptId + 1);
	}

	private runConnectionCleanupStep(step: string, action: () => void): void {
		try {
			action();
		} catch (error) {
			// Gate 0: studio/room cleanup failure must never prevent
			// the connection-state transition that clears the UI.
			logger.warn('Voice connection cleanup step failed; continuing', {step, error});
		}
	}

	private notifyStudioDisconnectedSafely(): void {
		armStudioExplicitJoinOrigin(false);
		this.runConnectionCleanupStep('notify-studio-disconnected', () => notifyStudioRoomDisconnected());
	}

	/** Channel audio bitrate cap for the studio publish plan
	 * (A-7): same resolution the standard mic obeys. */
	private studioChannelBitrateCapBps(channelId: string | null = this.channelId): number {
		const channel = channelId ? Channels.getChannel(channelId) : null;
		const guild = channel?.guildId ? Guilds.getGuild(channel.guildId) : null;
		return resolveVoiceChannelBitrate(channel?.bitrate, guild?.features);
	}

	private notifyStudioConnectedSafely(room: Room, explicitJoin = false): void {
		this.runConnectionCleanupStep('notify-studio-connected', () =>
			notifyStudioRoomConnected(room.localParticipant, this.studioChannelBitrateCapBps(), {
				explicitJoin,
			}),
		);
	}

	/**
	 * Idempotent studio join from a room this adapter holds.
	 * LiveKit emits RoomEvent.Connected synchronously inside
	 * room.connect(), BEFORE the connect promise resolves and
	 * `connection.roomReady` puts the room into connection
	 * state, so markConnected normally sees room == null and
	 * cannot start the bridge (see ensureStudioRoomConnected).
	 * Every point that learns "connected + this room" calls
	 * this; the first one starts activity/claim/bridge, the
	 * rest are no-ops. Reconnect deliberately keeps the full
	 * notify above so Master re-proves on the new transport.
	 */
	private ensureStudioConnectedSafely(room: Room): void {
		this.runConnectionCleanupStep('ensure-studio-connected', () => {
			// No explicitJoin option: notify consumes the
			// one-shot origin armed at startConnection.
			if (ensureStudioRoomConnected(room.localParticipant, this.studioChannelBitrateCapBps())) {
				logger.debug('Studio bridge lifecycle started from connected room');
			}
		});
	}

	private disconnectRoomSafely(room: Room | null, label: string, stopTracks?: boolean): void {
		if (!room) return;
		this.runConnectionCleanupStep(`${label}-remove-listeners`, () => room.removeAllListeners());
		this.runConnectionCleanupStep(`${label}-disconnect`, () => room.disconnect(stopTracks));
		this.runConnectionCleanupStep(`${label}-release-e2ee`, () => releaseE2EEWorker(room));
	}

	startConnection(
		guildId: string | null,
		channelId: string,
		options?: {readonly explicitJoin?: boolean},
	): boolean {
		this.clearConnectedProofDeadline();
		assertOptionalNonEmptyString(guildId, 'startConnection.guildId');
		assertNonEmptyString(channelId, 'startConnection.channelId');
		if (this.throttle.shouldThrottle()) {
			logger.warn('Connection throttled');
			return false;
		}
		this.throttle.recordConnectRequest();
		armStudioExplicitJoinOrigin(options?.explicitJoin === true);
		this.update(() => {
			this.transitionConnection({type: 'connection.start', guildId, channelId});
		});
		this.syncThrottleToCurrentAttempt();
		this.throttle.setInFlightConnect(true);
		this.scheduleVoiceServerTimeout(guildId, channelId);
		logger.debug('Connection started', {guildId, channelId});
		return true;
	}

	recoverConnectionExpectation(guildId: string | null, channelId: string): void {
		assertOptionalNonEmptyString(guildId, 'recoverConnectionExpectation.guildId');
		assertNonEmptyString(channelId, 'recoverConnectionExpectation.channelId');
		// Server move / recovered expectation: automatic, never
		// the user's explicit join operation.
		armStudioExplicitJoinOrigin(false);
		this.throttle.recordConnectRequest();
		this.update(() => {
			this.transitionConnection({type: 'connection.recoverExpectation', guildId, channelId});
		});
		this.syncThrottleToCurrentAttempt();
		this.throttle.setInFlightConnect(true);
		this.scheduleVoiceServerTimeout(guildId, channelId);
		logger.debug('Connection expectation recovered', {guildId, channelId});
	}

	handleVoiceServerUpdate(
		raw: VoiceServerUpdateData,
		onRoomCreated: (room: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onBeforeReconnect?: (isChannelMove: boolean, previousRoom: Room) => boolean | undefined,
		onRoomClosed?: (room: Room, attemptId: number) => void,
		onHotSwapComplete?: (newRoom: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onConnectFailed?: VoiceConnectFailureHandler,
	): void {
		assertVoiceServerUpdateShape(raw, 'handleVoiceServerUpdate.raw');
		assert.equal(typeof onRoomCreated, 'function', 'handleVoiceServerUpdate.onRoomCreated must be a function');
		void this.handleVoiceServerUpdateAsync(
			raw,
			onRoomCreated,
			onBeforeReconnect,
			onRoomClosed,
			onHotSwapComplete,
			onConnectFailed,
		).catch((error) => {
			// Never leave an unhandled rejection, stuck in-flight
			// flag, or a connecting UI with no failure/retry state.
			logger.error('Voice server update handling failed', {error});
			this.throttle.setInFlightConnect(false);
			this.notifyStudioDisconnectedSafely();
			const {connected, connecting, guildId, channelId, connectionId} = this.connectionState;
			if (connecting && !connected && channelId != null) {
				this.update(() => {
					this.transitionConnection({type: 'connection.failed', reason: classifyVoiceJoinError(error)});
				});
				this.reconnect.setReconnectState('error');
				void Promise.resolve(
					onConnectFailed?.(
						guildId,
						channelId,
						connectionId,
						this.connectionSnapshot.context.connectionAttemptId,
						error,
					),
				).catch((callbackError: unknown) =>
					logger.warn('Voice connect-failed callback failed', {error: callbackError}),
				);
			}
		});
	}

	private async handleVoiceServerUpdateAsync(
		raw: VoiceServerUpdateData,
		onRoomCreated: (room: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onBeforeReconnect?: (isChannelMove: boolean, previousRoom: Room) => boolean | undefined,
		onRoomClosed?: (room: Room, attemptId: number) => void,
		onHotSwapComplete?: (newRoom: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onConnectFailed?: VoiceConnectFailureHandler,
	): Promise<void> {
		const decision = selectVoiceConnectionServerUpdateDecision(this.connectionSnapshot, raw);
		const {
			guildId: expectedGuildId,
			channelId: expectedChannelId,
			connected,
			room: existingRoom,
			voiceServerEndpoint: currentEndpoint,
		} = this.connectionState;
		const guildId = raw.guild_id ?? null;
		const endpoint = raw.endpoint ?? null;
		const token = raw.token ?? null;
		const connectionId = raw.connection_id ?? null;
		const incomingChannelId = raw.channel_id ?? null;
		const attemptId = decision.attemptId;
		logger.debug('handleVoiceServerUpdate called', {
			incomingGuildId: guildId,
			expectedGuildId,
			incomingChannelId,
			expectedChannelId,
			endpoint,
			hasToken: !!token,
			connectionId,
			attemptId,
		});
		if (decision.type === 'ignore' && decision.reason === 'guild-or-channel-mismatch') {
			logger.warn('Ignoring VOICE_SERVER_UPDATE: guild or channel mismatch', {
				expectedGuildId: decision.expectedGuildId,
				incomingGuildId: decision.incomingGuildId,
				expectedChannelId: decision.expectedChannelId,
				incomingChannelId: decision.incomingChannelId,
			});
			return;
		}
		if (decision.type === 'ignore' && decision.reason === 'stale-channel-update') {
			logger.warn('Ignoring VOICE_SERVER_UPDATE: stale channel update', {
				expectedChannelId: decision.expectedChannelId,
				incomingChannelId: decision.incomingChannelId,
				connectionId,
			});
			return;
		}
		if (decision.type === 'ignore' && decision.reason === 'stale-attempt') {
			logger.warn('Ignoring VOICE_SERVER_UPDATE: not latest attempt', {attemptId});
			return;
		}
		if (decision.type !== 'accept') return;
		const isChannelMove = decision.isChannelMove;
		if (isChannelMove) {
			if (connected) {
				logger.debug('VOICE_SERVER_UPDATE: server-initiated channel move', {
					expectedChannelId,
					incomingChannelId,
					connectionId,
				});
			}
		}
		if (decision.isRegionChange) {
			logger.debug('VOICE_SERVER_UPDATE: region change detected, attempting hot-swap', {
				previousEndpoint: currentEndpoint,
				newEndpoint: endpoint,
				guildId,
				channelId: decision.resolvedChannelId,
			});
			await this.handleRegionHotSwap(
				raw,
				decision.currentRoom as Room,
				attemptId,
				decision.guildId,
				decision.resolvedChannelId,
				onRoomCreated,
				onRoomClosed,
				onHotSwapComplete,
			);
			return;
		}
		const resolvedChannelId = decision.resolvedChannelId;
		this.clearVoiceServerTimeout();
		let previousRoom = connected && existingRoom ? existingRoom : null;
		let shouldStopPreviousRoomTracks = true;
		if (previousRoom) {
			shouldStopPreviousRoomTracks = isChannelMove || onBeforeReconnect?.(isChannelMove, previousRoom) !== true;
			this.runConnectionCleanupStep('previous-room-remove-listeners', () => previousRoom?.removeAllListeners());
			this.runConnectionCleanupStep('previous-room-hold-mesh', () => holdVoiceMeshConversion(previousRoom, true));
			if (isChannelMove) {
				this.disconnectPreviousRoom(previousRoom);
				previousRoom = null;
			}
		}
		this.update(() => {
			this.transitionConnection({
				type: 'voiceServer.accepted',
				guildId,
				channelId: resolvedChannelId,
				endpoint,
				room: raw.room ?? null,
				connectionId,
				isChannelMove,
			});
		});
		this.throttle.setInFlightConnect(true);
		const e2eeKey = raw.e2ee_key ?? null;
		clearScreenShareDecodeFailures();
		const subscriberVideoCodecExclusions = await getRoomVideoDecoderExclusions();
		if (
			!this.isLatestConnectionAttempt(attemptId) ||
			this.connectionState.guildId !== guildId ||
			this.connectionState.channelId !== resolvedChannelId
		) {
			logger.warn('Aborting LiveKit room creation after codec probing because attempt is stale', {attemptId});
			return;
		}
		const {roomOptions, e2eeKeyProvider, e2eeWorker} = createRoomOptions(e2eeKey, subscriberVideoCodecExclusions);
		const room = raw.ice_servers
			? createVoiceMeshRoom(roomOptions, {
					iceServers: raw.ice_servers,
					guildId,
					channelId: resolvedChannelId,
					connectionId: raw.connection_id,
					userId: requireCurrentUserId(),
				})
			: new LiveKitRoom(roomOptions);
		ownE2EEWorker(room, e2eeWorker);
		let roomClosed = false;
		const closeRoom = () => {
			if (roomClosed) return;
			roomClosed = true;
			this.runConnectionCleanupStep('close-room-release-e2ee', () => releaseE2EEWorker(room));
			this.runConnectionCleanupStep('close-room-callback', () => onRoomClosed?.(room, attemptId));
		};
		const failConnectBeforeRoomConnect = (message: string, error?: unknown, reason: VoiceJoinFailureReason = 'unknown') => {
			logger.error(message, error);
			closeRoom();
			this.disconnectPreviousRoom(previousRoom);
			if (!this.isLatestConnectionAttempt(attemptId)) return;
			this.update(() => {
				this.transitionConnection({type: 'connection.failed', reason});
			});
			this.throttle.setInFlightConnect(false);
			this.reconnect.setReconnectState('error');
			void Promise.resolve(
				onConnectFailed?.(guildId, resolvedChannelId, connectionId, attemptId, error ?? new Error(message)),
			).catch((callbackError: unknown) =>
				logger.warn('Voice connect-failed callback failed', {error: callbackError}),
			);
		};
		const connectRoom = () => {
			if (!this.isLatestConnectionAttempt(attemptId)) {
				closeRoom();
				return;
			}
			onRoomCreated(room, attemptId, guildId, resolvedChannelId);
			if (!endpoint || !token) {
				failConnectBeforeRoomConnect('Missing endpoint or token', {endpoint, hasToken: !!token}, 'missing-endpoint-or-token');
				return;
			}
			logger.debug('Attempting to connect to LiveKit', {endpoint, guildId, channelId: resolvedChannelId});
			const connectOptions = createRoomConnectOptions();
			const connectPromise = room.connect(endpoint, token, connectOptions);
			// If the timeout/disconnect wins, a late success must
			// disconnect the stale room instead of resurrecting it.
			void connectPromise.then(
				() => {
					if (!this.isLatestConnectionAttempt(attemptId) || this.connectFailed) {
						this.disconnectRoomSafely(room, 'late-connect');
					}
				},
				() => undefined,
			);
			withVoiceTimeout(connectPromise, ROOM_CONNECT_TIMEOUT_MS, 'LiveKit room connect timed out')
				.then(() => {
					this.disconnectPreviousRoom(previousRoom, shouldStopPreviousRoomTracks);
					logger.debug('LiveKit connection succeeded');
					const connectionState = this.connectionState;
					const connectedEventAlreadyApplied = connectionState.connected && connectionState.room == null;
					if (
						!this.isLatestConnectionAttempt(attemptId) ||
						connectionState.guildId !== guildId ||
						connectionState.channelId !== resolvedChannelId ||
						(!connectionState.connecting && !connectedEventAlreadyApplied)
					) {
						logger.warn('Connection succeeded but attempt is stale, disconnecting');
						closeRoom();
						try {
							room.removeAllListeners();
							room.disconnect();
						} catch (error) {
							logger.warn('Failed to disconnect stale room', error);
						}
						return;
					}
					logger.debug('Initializing voice connection');
					this.update(() => {
						this.transitionConnection({type: 'connection.roomReady', room, attemptId});
					});
					// The Connected event already fired inside
					// room.connect(), when connection state had no
					// room yet, so markConnected could not start
					// the studio bridge. This is the first point
					// that holds both proofs on a normal join
					// (guild VC, DM, group DM, channel move and
					// mesh all connect through here): start
					// activity/PCM claim/bridge from the room
					// itself. If Connected has not applied yet,
					// markConnected starts it instead; the ensure
					// is idempotent per participant either way.
					if (this.connectionState.connected && this.connectionState.room === room) {
						this.ensureStudioConnectedSafely(room);
					}
					this.scheduleConnectedProofDeadline(room, guildId, resolvedChannelId, connectionId, attemptId, onConnectFailed);
				})
				.catch((error) => {
					closeRoom();
					this.disconnectRoomSafely(room, 'failed-connect');
					this.disconnectPreviousRoom(previousRoom);
					logger.error('LiveKit connection failed', {error, endpoint});
					if (this.isLatestConnectionAttempt(attemptId)) {
						this.update(() => {
							this.transitionConnection({
								type: 'connection.failed',
								reason:
									error instanceof Error && /timed out/iu.test(error.message)
										? 'room-connect-timeout'
										: 'room-connect-failed',
							});
						});
						this.throttle.setInFlightConnect(false);
						this.reconnect.setReconnectState('error');
						void Promise.resolve(onConnectFailed?.(guildId, resolvedChannelId, connectionId, attemptId, error)).catch(
							(callbackError: unknown) =>
								logger.warn('Voice connect-failed callback failed', {error: callbackError}),
						);
					}
				});
		};
		if (e2eeKey) {
			if (!e2eeKeyProvider) {
				failConnectBeforeRoomConnect('Cannot join E2EE voice channel because E2EE setup failed', undefined, 'e2ee-setup-failed');
				return;
			}
			void withVoiceTimeout(
				(async () => {
					await e2eeKeyProvider.setKey(e2eeKey);
					await room.setE2EEEnabled(true);
				})(),
				E2EE_SETUP_TIMEOUT_MS,
				'E2EE setup timed out',
			)
				.then(() => {
					connectRoom();
				})
				.catch((error) => {
					failConnectBeforeRoomConnect(
						'Cannot join E2EE voice channel because the E2EE key failed to initialize',
						error,
						'e2ee-setup-failed',
					);
				});
			return;
		}
		connectRoom();
	}

	private handleRegionHotSwap(
		raw: VoiceServerUpdateData,
		existingRoom: Room,
		attemptId: number,
		guildId: string | null,
		channelId: string,
		onRoomCreated: (room: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onRoomClosed?: (room: Room, attemptId: number) => void,
		onHotSwapComplete?: (newRoom: Room, attemptId: number, guildId: string | null, channelId: string) => void,
	): Promise<void> {
		return this.handleRegionHotSwapAsync(
			raw,
			existingRoom,
			attemptId,
			guildId,
			channelId,
			onRoomCreated,
			onRoomClosed,
			onHotSwapComplete,
		);
	}

	private async handleRegionHotSwapAsync(
		raw: VoiceServerUpdateData,
		existingRoom: Room,
		attemptId: number,
		guildId: string | null,
		channelId: string,
		onRoomCreated: (room: Room, attemptId: number, guildId: string | null, channelId: string) => void,
		onRoomClosed?: (room: Room, attemptId: number) => void,
		onHotSwapComplete?: (newRoom: Room, attemptId: number, guildId: string | null, channelId: string) => void,
	): Promise<void> {
		const endpoint = raw.endpoint!;
		const token = raw.token!;
		const connectionId = raw.connection_id ?? null;
		this.abortHotSwap();
		const cachedExclusions = getVideoDecoderExclusionsSync();
		// E2EE must carry over to the new room: a hot-swap that drops
		// encryption would publish plaintext into an E2EE channel.
		// Fail closed: if the key cannot be set up, keep the old room.
		const e2eeKey = raw.e2ee_key ?? null;
		const {roomOptions, e2eeKeyProvider, e2eeWorker} = createRoomOptions(
			e2eeKey,
			cachedExclusions && cachedExclusions.length > 0 ? cachedExclusions : undefined,
		);
		if (e2eeKey && !e2eeKeyProvider) {
			logger.error('Region hot-swap: E2EE setup failed; keeping old room instead of swapping unencrypted');
			e2eeWorker?.terminate();
			return;
		}
		if (!this.isLatestConnectionAttempt(attemptId) || this.connectionState.room !== existingRoom) {
			logger.warn('Region hot-swap: aborted before room creation because attempt is stale', {attemptId});
			e2eeWorker?.terminate();
			return;
		}
		const newRoom = new LiveKitRoom(roomOptions);
		ownE2EEWorker(newRoom, e2eeWorker);
		if (e2eeKey && e2eeKeyProvider) {
			try {
				await e2eeKeyProvider.setKey(e2eeKey);
				await newRoom.setE2EEEnabled(true);
			} catch (error) {
				logger.error('Region hot-swap: E2EE key initialization failed; keeping old room', error);
				releaseE2EEWorker(newRoom);
				return;
			}
			if (
				!this.isLatestConnectionAttempt(attemptId) ||
				this.connectionState.room !== existingRoom ||
				this.hotSwapState.inProgress
			) {
				logger.warn('Region hot-swap: aborted during E2EE setup because attempt is stale');
				releaseE2EEWorker(newRoom);
				return;
			}
		}
		this.update(() => {
			this.transitionConnection({type: 'hotSwap.start', pendingRoom: newRoom, previousRoom: existingRoom});
		});
		holdVoiceMeshConversion(existingRoom, true);
		this.clearHotSwapTimeout();
		this.hotSwapTimeoutSub = timer(REGION_HOT_SWAP_TIMEOUT_MS).subscribe(() => {
			if (this.hotSwapState.inProgress && this.hotSwapState.pendingRoom === newRoom) {
				logger.warn('Region hot-swap timed out, aborting', {endpoint});
				this.abortHotSwap();
			}
		});
		const connectOptions = createRoomConnectOptions();
		logger.debug('Region hot-swap: connecting to new endpoint', {endpoint, guildId, channelId});
		newRoom
			.connect(endpoint, token, connectOptions)
			.then(async () => {
				if (
					!this.hotSwapState.inProgress ||
					this.hotSwapState.pendingRoom !== newRoom ||
					!this.isLatestConnectionAttempt(attemptId)
				) {
					logger.warn('Region hot-swap: new room connected but hot-swap was cancelled');
					try {
						newRoom.removeAllListeners();
						newRoom.disconnect(false);
					} catch (error) {
						logger.warn('Region hot-swap: cancelled cleanup disconnect failed', {error});
					}
					releaseE2EEWorker(newRoom);
					return;
				}
				logger.debug('Region hot-swap: new room connected, republishing tracks');
				try {
					await this.republishLocalTracks(
						existingRoom,
						newRoom,
						() =>
							this.hotSwapState.inProgress &&
							this.hotSwapState.pendingRoom === newRoom &&
							this.hotSwapState.previousRoom === existingRoom &&
							this.connectionState.room === existingRoom &&
							this.isLatestConnectionAttempt(attemptId),
					);
				} catch (error) {
					logger.warn('Region hot-swap: failed to republish tracks, aborting', {error});
					if (
						!this.hotSwapState.inProgress ||
						this.hotSwapState.pendingRoom !== newRoom ||
						!this.isLatestConnectionAttempt(attemptId)
					) {
						return;
					}
					this.abortHotSwap();
					return;
				}
				if (
					!this.hotSwapState.inProgress ||
					this.hotSwapState.pendingRoom !== newRoom ||
					!this.isLatestConnectionAttempt(attemptId)
				) {
					logger.warn('Region hot-swap: cancelled during track republishing');
					try {
						newRoom.removeAllListeners();
						newRoom.disconnect(false);
					} catch (error) {
						logger.warn('Region hot-swap: cancelled-during-republish disconnect failed', {error});
					}
					releaseE2EEWorker(newRoom);
					return;
				}
				logger.debug('Region hot-swap: swapping room pointer');
				const previousRoom = existingRoom;
				onRoomCreated(newRoom, attemptId, guildId, channelId);
				previousRoom.removeAllListeners();
				this.update(() => {
					this.transitionConnection({
						type: 'hotSwap.complete',
						room: newRoom,
						endpoint,
						voiceServerRoom: raw.room ?? null,
						connectionId,
					});
				});
				this.clearHotSwapTimeout();
				// Studio PCM bridge moves to the new room's participant
				// (restart with fresh tracks; old bridge unpublishes from
				// the previous participant before it disconnects below).
				notifyStudioRoomConnected(newRoom.localParticipant, this.studioChannelBitrateCapBps(channelId), {
					// Region hot-swap is automatic transport
					// migration, not an explicit join.
					explicitJoin: false,
				});
				onHotSwapComplete?.(newRoom, attemptId, guildId, channelId);
				await this.drainHotSwapQueue();
				try {
					previousRoom.disconnect(false);
				} catch (error) {
					logger.warn('Region hot-swap: failed to disconnect old room', {error});
				}
				releaseE2EEWorker(previousRoom);
				logger.debug('Region hot-swap: complete', {
					previousEndpoint: this.connectionState.voiceServerEndpoint,
					newEndpoint: endpoint,
				});
			})
			.catch((error) => {
				logger.error('Region hot-swap: failed to connect to new endpoint', {error, endpoint});
				releaseE2EEWorker(newRoom);
				onRoomClosed?.(newRoom, attemptId);
				try {
					newRoom.removeAllListeners();
					newRoom.disconnect();
				} catch (cleanupError) {
					logger.warn('Region hot-swap: failed disconnect after connect failure', {cleanupError});
				}
				if (
					!this.hotSwapState.inProgress ||
					this.hotSwapState.pendingRoom !== newRoom ||
					!this.isLatestConnectionAttempt(attemptId)
				) {
					return;
				}
				this.update(() => {
					this.transitionConnection({type: 'hotSwap.reset'});
				});
				holdVoiceMeshConversion(existingRoom, false);
				this.clearHotSwapTimeout();
				this.clearHotSwapQueue();
				logger.debug('Region hot-swap: keeping old room on previous endpoint');
			});
	}

	private async republishLocalTracks(oldRoom: Room, newRoom: Room, isCurrent: () => boolean): Promise<void> {
		const oldParticipant = oldRoom.localParticipant;
		const newParticipant = newRoom.localParticipant;
		if (!oldParticipant || !newParticipant) {
			logger.warn('Region hot-swap: missing participant for track republishing');
			return;
		}
		const isMeshConversion = isVoiceMeshRoom(oldRoom);
		const publications = selectLocalMediaPublicationsForConnectionRepublish(
			Array.from(oldParticipant.trackPublications.values()),
		).filter(
			(publication) =>
				// Studio bridge tracks restart on the new participant;
				// republishing the same track objects would be killed
				// when the old bridge stops.
				!isStudioBridgeTrack(publication.track?.mediaStreamTrack) &&
				(!isMeshConversion ||
					(publication.source !== Track.Source.ScreenShare &&
						publication.source !== Track.Source.ScreenShareAudio)),
		);
		const errors: Array<{source: string; error: unknown}> = [];
		let codecPolicyFailure: Error | null = null;
		for (const publication of publications) {
			// Old-room race guard: the user may leave / move / abort
			// while republishing; never publish into a superseded room
			// or resurrect tracks from a room that is no longer current.
			if (!isCurrent()) {
				throw new Error('Region hot-swap superseded during track republishing');
			}
			const track = publication.track as LocalTrack | undefined;
			if (!isReadyToRepublishTrack(track)) {
				logger.debug('Region hot-swap: skipping ended or missing track', {
					source: publication.source,
					trackSid: publication.trackSid,
				});
				continue;
			}
			try {
				logger.debug('Region hot-swap: republishing track', {
					source: publication.source,
					kind: track.kind,
				});
				const publishOptions = {
					...((publication as {options?: TrackPublishOptions}).options ?? {}),
					source: publication.source,
					name: publication.trackName,
				};
				const republished = await newParticipant.publishTrack(track.mediaStreamTrack, publishOptions);
				releaseCaptureWithRepublishedTrack(newParticipant, republished, track);
				const violation = publishOptions.videoCodec
					? findVideoPublishCodecPolicyViolation(publishOptions.videoCodec, republished.options?.videoCodec)
					: null;
				if (violation) {
					codecPolicyFailure = new Error(
						`Region hot-swap: ${publication.source} negotiated ${violation.negotiated} after requesting ${violation.requested}`,
					);
					break;
				}
			} catch (error) {
				errors.push({source: publication.source ?? 'unknown', error});
				logger.warn('Region hot-swap: failed to republish track', {
					source: publication.source,
					error,
				});
			}
		}
		if (codecPolicyFailure) throw codecPolicyFailure;
		const screenShareFailure = errors.find(
			(error) => error.source === Track.Source.ScreenShare || error.source === Track.Source.ScreenShareAudio,
		);
		if (screenShareFailure) {
			throw new Error(`Screen share track republish failed for ${screenShareFailure.source}`);
		}
		if (errors.length > 0 && errors.length === publications.length) {
			throw new Error(`All ${errors.length} track republications failed`);
		}
		if (errors.length > 0) {
			logger.warn('Region hot-swap: some tracks failed to republish', {
				total: publications.length,
				failed: errors.length,
			});
		}
	}

	abortHotSwap(): void {
		assert.ok(this.hotSwapOperationQueue.length <= 4096, 'abortHotSwap pre-condition: queue under cap');
		assert.ok(this.connectionSnapshot !== null, 'abortHotSwap pre-condition: connection snapshot present');
		if (!this.hotSwapState.inProgress) return;
		const {pendingRoom, previousRoom} = this.hotSwapState;
		logger.debug('Aborting region hot-swap');
		try {
			if (pendingRoom) this.disconnectRoomSafely(pendingRoom, 'pending-hot-swap', false);
		} finally {
			this.update(() => { this.transitionConnection({type: 'hotSwap.abort'}); });
			this.runConnectionCleanupStep('release-mesh-hold', () => holdVoiceMeshConversion(previousRoom, false));
			this.runConnectionCleanupStep('clear-hot-swap-timeout', () => this.clearHotSwapTimeout());
			this.runConnectionCleanupStep('clear-hot-swap-queue', () => this.clearHotSwapQueue());
		}
	}

	markConnected(): void {
		assert.ok(this.connectionSnapshot !== null, 'markConnected pre-condition: connection snapshot present');
		const {guildId, channelId} = this.connectionState;
		if (channelId == null || this.connectFailed) {
			// Late Connected proof for an attempt that already
			// failed or was torn down: discard it instead of
			// resurrecting the attempt or throwing.
			logger.warn('Ignoring late connected proof', {channelId, connectFailed: this.connectFailed});
			this.clearConnectedProofDeadline();
			return;
		}
		this.clearConnectedProofDeadline();
		this.update(() => {
			this.transitionConnection({type: 'connection.connected'});
		});
		this.reconnect.setLastConnectedChannel(guildId, channelId);
		this.throttle.setInFlightConnect(false);
		this.reconnect.resetOnConnection();
		// Normally room is still null here: Connected fires
		// inside room.connect(), roomReady lands from its
		// promise afterwards and starts the studio bridge
		// from the room it holds. This branch covers the
		// reverse order only, idempotently.
		if (this.connectionState.room != null) {
			this.ensureStudioConnectedSafely(this.connectionState.room);
		}
		if (!this.connectionState.connected) {
			logger.warn('Connected proof did not apply to the current state', {channelId});
			return;
		}
		logger.debug('Connection established');
	}

	markDisconnected(reason: 'user' | 'error' | 'server' = 'user'): void {
		assertDisconnectReason(reason, 'markDisconnected.reason');
		this.clearConnectedProofDeadline();
		try { this.notifyStudioDisconnectedSafely(); } finally {
			this.update(() => { this.transitionConnection({type: 'connection.disconnected', reason}); });
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
			this.runConnectionCleanupStep('reconnect-state', () => this.reconnect.setReconnectState(reason));
		}
		logger.debug('Connection terminated', {reason});
	}

	markReconnecting(): void {
		assert.ok(this.connectionSnapshot !== null, 'markReconnecting pre-condition: connection snapshot present');
		this.update(() => {
			this.transitionConnection({type: 'connection.reconnecting'});
		});
		logger.debug('Connection reconnecting');
	}

	markReconnected(): void {
		assert.ok(this.connectionSnapshot !== null, 'markReconnected pre-condition: connection snapshot present');
		try {
			// LiveKit automatic reconnect: re-prove Master on
			// the new transport WITHOUT the explicit voice-join
			// binding (C-2); it must not undo disqualification.
			armStudioExplicitJoinOrigin(false);
			if (this.connectionState.room != null) {
				this.notifyStudioConnectedSafely(this.connectionState.room, false);
			}
		} finally {
			this.update(() => { this.transitionConnection({type: 'connection.reconnected'}); });
			this.runConnectionCleanupStep('reconnect-reset', () => this.reconnect.resetOnConnection());
		}
		logger.debug('Connection reconnected');
	}

	disconnectFromVoiceChannel(reason: 'user' | 'error' | 'server' = 'user'): void {
		assertDisconnectReason(reason, 'disconnectFromVoiceChannel.reason');
		this.clearConnectedProofDeadline();
		const {room} = this.connectionState;
		try {
			this.notifyStudioDisconnectedSafely();
			this.update(() => { this.isLocalDisconnecting = reason === 'user'; });
			this.runConnectionCleanupStep('clear-voice-server-timeout', () => this.clearVoiceServerTimeout());
			this.runConnectionCleanupStep('abort-hot-swap', () => this.abortHotSwap());
			this.disconnectRoomSafely(room, 'disconnect');
		} finally {
			this.update(() => { this.transitionConnection({type: 'connection.disconnected', reason}); });
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
			this.runConnectionCleanupStep('reconnect-state', () => this.reconnect.setReconnectState(reason));
			this.update(() => { this.isLocalDisconnecting = false; });
		}
		logger.debug('Disconnected from voice channel', {reason});
	}

	disconnectForChannelMove(): void {
		assert.ok(this.connectionSnapshot !== null, 'disconnectForChannelMove pre-condition: connection snapshot present');
		const {room} = this.connectionState;
		try {
			this.notifyStudioDisconnectedSafely();
			this.runConnectionCleanupStep('clear-voice-server-timeout', () => this.clearVoiceServerTimeout());
			this.runConnectionCleanupStep('abort-hot-swap', () => this.abortHotSwap());
			this.disconnectRoomSafely(room, 'channel-move');
		} finally {
			this.update(() => { this.transitionConnection({type: 'connection.disconnectForChannelMove'}); });
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
		}
		logger.debug('Disconnected for channel move (preserving connectionId)');
	}

	private disconnectRoomForTerminalUnload(room: Room | null, label: string): void {
		this.notifyStudioDisconnectedSafely();
		if (!room) return;
		this.disconnectRoomSafely(room, `terminal-unload-${label}`);
		logger.debug('Terminal unload LiveKit room disconnect requested', {label});
	}

	hasTerminalUnloadTransports(): boolean {
		assert.ok(this.connectionSnapshot !== null, 'hasTerminalUnloadTransports pre-condition: snapshot present');
		return hasAnyTerminalTransport({current: this.connectionState, hotSwap: this.hotSwapState});
	}

	disconnectTransportsForTerminalUnload(): void {
		assert.ok(this.connectionSnapshot !== null, 'disconnectTransportsForTerminalUnload pre-condition: snapshot present');
		const {room} = this.connectionState;
		const {pendingRoom, previousRoom} = this.hotSwapState;
		try {
			this.runConnectionCleanupStep('clear-voice-server-timeout', () => this.clearVoiceServerTimeout());
			this.runConnectionCleanupStep('clear-hot-swap-timeout', () => this.clearHotSwapTimeout());
			this.runConnectionCleanupStep('clear-hot-swap-queue', () => this.clearHotSwapQueue());
			this.disconnectRoomForTerminalUnload(pendingRoom, 'pending-hot-swap');
			if (previousRoom && previousRoom !== room && previousRoom !== pendingRoom) {
				this.disconnectRoomForTerminalUnload(previousRoom, 'previous-hot-swap');
			}
			this.disconnectRoomForTerminalUnload(room, 'current');
		} finally {
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
			this.update(() => {
				this.isLocalDisconnecting = false;
				this.transitionConnection({type: 'connection.cleanup'});
			});
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
		}
	}

	markReconnectionAttempted(): void {
		assert.ok(this.reconnect !== null, 'markReconnectionAttempted pre-condition: reconnect policy present');
		this.reconnect.markAttempted();
	}

	forgetReconnectChannel(channelId: string): void {
		assertNonEmptyString(channelId, 'forgetReconnectChannel.channelId');
		this.reconnect.forgetChannel(channelId);
	}

	createGuardedHandler<T extends ReadonlyArray<unknown>>(
		attemptId: number,
		handler: (...args: T) => void | Promise<void>,
	): (...args: T) => void {
		assert.equal(typeof attemptId, 'number', 'createGuardedHandler.attemptId must be a number');
		assert.ok(Number.isFinite(attemptId), 'createGuardedHandler.attemptId must be finite');
		assert.equal(typeof handler, 'function', 'createGuardedHandler.handler must be a function');
		return (...args: T) => {
			if (!this.isLatestConnectionAttempt(attemptId)) {
				return;
			}
			try {
				const result = handler(...args);
				if (result && typeof (result as Promise<void>).catch === 'function') {
					void (result as Promise<void>).catch((error) => {
						logger.error('Guarded voice handler failed', {attemptId, error});
					});
				}
			} catch (error) {
				logger.error('Guarded voice handler failed', {attemptId, error});
			}
		};
	}

	resetConnectionState(): void {
		assert.ok(this.connectionSnapshot !== null, 'resetConnectionState pre-condition: snapshot present');
		try {
			this.notifyStudioDisconnectedSafely();
			this.runConnectionCleanupStep('abort-hot-swap', () => this.abortHotSwap());
		} finally {
			this.update(() => {
				this.isLocalDisconnecting = false;
				this.transitionConnection({type: 'connection.reset'});
			});
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
		}
	}

	clearInFlightConnect(): void {
		assert.ok(this.throttle !== null, 'clearInFlightConnect pre-condition: throttle present');
		this.throttle.setInFlightConnect(false);
	}

	abortConnection(): void {
		assert.ok(this.connectionSnapshot !== null, 'abortConnection pre-condition: snapshot present');
		try {
			this.notifyStudioDisconnectedSafely();
			this.runConnectionCleanupStep('clear-voice-server-timeout', () => this.clearVoiceServerTimeout());
			this.runConnectionCleanupStep('abort-hot-swap', () => this.abortHotSwap());
		} finally {
			this.update(() => {
				this.isLocalDisconnecting = false;
				this.transitionConnection({type: 'connection.abort'});
			});
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('clear-in-flight', () => this.throttle.setInFlightConnect(false));
		}
		logger.debug('Connection aborted due to gateway error');
	}

	private scheduleVoiceServerTimeout(guildId: string | null, channelId: string): void {
		this.clearVoiceServerTimeout();
		this.voiceServerTimeoutSub = timer(VOICE_SERVER_TIMEOUT_MS).subscribe(() => {
			let didTimeout = false;
			let abandonedConnectionId: string | null = null;
			this.update(() => {
				if (
					this.connectionState.guildId === guildId &&
					this.connectionState.channelId === channelId &&
					!this.connectionState.connected
				) {
					logger.warn('Voice server timeout', {guildId, channelId});
					didTimeout = true;
					abandonedConnectionId = this.connectionState.connectionId;
					this.transitionConnection({type: 'voiceServer.timeout', guildId, channelId});
					this.invalidateThrottleAttempt();
					this.throttle.setInFlightConnect(false);
					this.reconnect.setReconnectState('error');
				}
			});
			if (didTimeout) {
				logger.debug('Sending voice state disconnect for abandoned voice connection after timeout', {
					guildId,
					channelId,
					connectionId: abandonedConnectionId,
				});
				sendVoiceStateDisconnect(guildId, abandonedConnectionId);
			}
		});
	}

	private disconnectPreviousRoom(previousRoom: Room | null, stopTracks = true): void {
		if (!previousRoom) return;
		try {
			const tracksToStop = stopTracks ? [] : this.getPreviousRoomNonScreenShareTracks(previousRoom);
			previousRoom.disconnect(stopTracks);
			this.stopPreviousRoomTracks(tracksToStop);
			logger.debug('Previous room disconnected', {stopTracks});
		} catch (error) {
			logger.warn('Failed to disconnect previous room', error);
		}
		this.runConnectionCleanupStep('previous-room-release-e2ee', () => releaseE2EEWorker(previousRoom));
	}

	private getPreviousRoomNonScreenShareTracks(previousRoom: Room): Array<LocalTrack> {
		const tracks: Array<LocalTrack> = [];
		previousRoom.localParticipant.trackPublications.forEach((publication) => {
			if (publication.source === Track.Source.ScreenShare || publication.source === Track.Source.ScreenShareAudio) {
				return;
			}
			if (publication.track) {
				tracks.push(publication.track);
			}
		});
		return tracks;
	}

	private stopPreviousRoomTracks(tracks: Array<LocalTrack>): void {
		for (const track of tracks) {
			try {
				track.stop();
			} catch (error) {
				logger.warn('Failed to stop previous room local track', {error});
			}
		}
	}

	private clearVoiceServerTimeout(): void {
		this.voiceServerTimeoutSub?.unsubscribe();
		this.voiceServerTimeoutSub = null;
		this.queuedJoinRetrySub?.unsubscribe();
		this.queuedJoinRetrySub = null;
	}

	scheduleQueuedJoinRetry(
		guildId: string | null,
		channelId: string,
		retryAfterMs: number,
		resend: () => void,
		giveUp: () => void,
	): void {
		const state = this.connectionState;
		if (state.connected || state.guildId !== guildId || state.channelId !== channelId) {
			logger.debug('Ignoring VOICE_JOIN_QUEUED for a connection that is not pending', {guildId, channelId});
			return;
		}
		const attemptId = this.connectionSnapshot.context.connectionAttemptId;
		const retries = this.queuedJoinRetries.attemptId === attemptId ? this.queuedJoinRetries.count + 1 : 1;
		this.queuedJoinRetries = {attemptId, count: retries};
		if (retries > QUEUED_JOIN_MAX_RETRIES) {
			logger.warn('Voice join stayed queued too long, giving up', {guildId, channelId, retries});
			this.clearVoiceServerTimeout();
			giveUp();
			return;
		}
		const baseDelay = Math.max(0, Math.min(retryAfterMs, QUEUED_JOIN_MAX_RETRY_MS));
		const jitter = Math.floor(Math.random() * Math.max(QUEUED_JOIN_MIN_JITTER_MS, baseDelay / 2));
		this.clearVoiceServerTimeout();
		logger.debug('Voice join queued, retrying later', {guildId, channelId, delayMs: baseDelay + jitter});
		this.queuedJoinRetrySub = timer(baseDelay + jitter).subscribe(() => {
			this.queuedJoinRetrySub = null;
			const current = this.connectionState;
			if (
				!this.isLatestConnectionAttempt(attemptId) ||
				current.connected ||
				current.guildId !== guildId ||
				current.channelId !== channelId
			) {
				return;
			}
			this.scheduleVoiceServerTimeout(guildId, channelId);
			resend();
		});
	}

	private clearHotSwapTimeout(): void {
		this.hotSwapTimeoutSub?.unsubscribe();
		this.hotSwapTimeoutSub = null;
	}

	cleanup(): void {
		assert.ok(this.connectionSnapshot !== null, 'cleanup pre-condition: snapshot present');
		assert.ok(this.hotSwapOperationQueue.length <= 4096, 'cleanup pre-condition: queue under cap');
		const {room} = this.connectionState;
		try {
			this.notifyStudioDisconnectedSafely();
			this.runConnectionCleanupStep('clear-voice-server-timeout', () => this.clearVoiceServerTimeout());
			this.runConnectionCleanupStep('abort-hot-swap', () => this.abortHotSwap());
			this.disconnectRoomSafely(room, 'cleanup');
		} finally {
			this.update(() => {
				this.isLocalDisconnecting = false;
				this.transitionConnection({type: 'connection.cleanup'});
			});
			this.runConnectionCleanupStep('throttle-reset', () => this.throttle.reset());
			this.runConnectionCleanupStep('invalidate-throttle', () => this.invalidateThrottleAttempt());
			this.runConnectionCleanupStep('reconnect-cleanup', () => this.reconnect.cleanup());
		}
		logger.debug('Cleanup complete');
	}

}

export default new VoiceEngineV2AppConnectionHostAdapter();
