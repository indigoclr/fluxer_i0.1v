// SPDX-License-Identifier: AGPL-3.0-or-later

import Channels from '@app/features/channel/state/Channels';
import * as VoiceStateCommands from '@app/features/devtools/commands/VoiceStateCommands';
import {MORE_OPTIONS_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import Keybind from '@app/features/input/state/InputKeybind';
import {getPushToTalkHoldLabel} from '@app/features/input/utils/PushToTalkHint';
import {SoundType} from '@app/features/notification/utils/SoundUtils';
import Permission from '@app/features/permissions/state/Permission';
import NativePermission from '@app/features/permissions/system/state/NativePermission';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {MenuGroup} from '@app/features/ui/action_menu/MenuGroup';
import {MenuItem} from '@app/features/ui/action_menu/MenuItem';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import * as ToastCommands from '@app/features/ui/commands/ToastCommands';
import * as SoundCommands from '@app/features/ui/commands/SoundCommands';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import {ActiveScreenShareMenu, stopActiveScreenShare} from '@app/features/voice/components/ActiveScreenShareMenu';
import {
	VoiceAudioSettingsBottomSheet,
	VoiceMoreOptionsBottomSheet,
} from '@app/features/voice/components/bottomsheets/VoiceSettingsBottomSheets';
import {
	openScreenSharePickerModal,
	preloadScreenSharePickerSources,
} from '@app/features/voice/components/modals/ScreenSharePickerModal';
import {
	hasRealScreenShareVideoPublication,
	isAudioShareOnlyPublications,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {getStudioApi, StudioMixerButton} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {getStreamKey} from '@app/features/voice/components/StreamKeys';
import {StreamSettingsMenuContent} from '@app/features/voice/components/StreamSettingsMenuContent';
import {StageMenuButton} from '@app/features/voice/components/stage/StageHeader';
import {StageHandButton, StageRoleControls} from '@app/features/voice/components/stage/StageRoleControls';
import {leaveStageOrConfirm} from '@app/features/voice/components/stage/StageTopicModal';
import styles from '@app/features/voice/components/VoiceControlBar.module.css';
import {
	transitionVoiceControlBarState,
	type VoiceControlBarDeafenLabel,
	type VoiceControlBarMuteLabel,
	type VoiceControlBarScreenShareLabel,
} from '@app/features/voice/components/VoiceControlBarStateMachine';
import {useMaybeVoiceRoom} from '@app/features/voice/components/VoiceRoomContext';
import {PcmClaimRecoveryChip} from '@app/features/voice/components/PcmClaimRecoveryChip';
import {isSilenceSendReason} from '@app/features/voice/components/VoiceInputLevelReason';
import {
	getStudioShareDirectState,
	getStudioVoiceSendState,
	onStudioShareDirectChange,
	onStudioVoiceSendChange,
	retryStudioVoiceSendExplicit,
	type StudioShareDirectState,
	type StudioVoiceSendState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {isStudioMixerUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {
	getRegionCropDiagnostics,
	regionCropBlackBadgeText,
} from '@app/features/voice/engine/voice_screen_share_manager/RegionCrop';
import {
	openVoiceVideoSettings,
	VoiceInputSettingsMenu,
	VoiceMoreOptionsMenu,
	VoiceOutputSettingsMenu,
} from '@app/features/voice/components/VoiceSettingsMenus';
import MediaEngine, {useMediaEngineVersion} from '@app/features/voice/engine/MediaEngineFacade';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import {selectVoiceMediaGraphViewerStreamKeys} from '@app/features/voice/engine/VoiceMediaGraph';
import {voiceMediaGraphStore} from '@app/features/voice/engine/VoiceMediaGraphStore';
import type {LivekitParticipantSnapshot} from '@app/features/voice/engine/VoiceParticipantStateMachine';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import {stopWatchingStreamKey} from '@app/features/voice/engine/VoiceStreamWatchState';
import {VoiceTrackSource} from '@app/features/voice/engine/VoiceTrackSource';
import {useMediaDevices} from '@app/features/voice/hooks/useMediaDevices';
import ActiveScreenShareSource from '@app/features/voice/state/ActiveScreenShareSource';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import StageOptimisticRoles from '@app/features/voice/state/StageOptimisticRoles';
import StageStartDraft from '@app/features/voice/state/StageStartDraft';
import VoiceCallLayout from '@app/features/voice/state/VoiceCallLayout';
import {resolveDisplayShareEnvironment} from '@app/features/voice/utils/ScreenShareEnvironment';
import {canManageStageSpeakers, isStageChannelId, isStageSpeakerState} from '@app/features/voice/utils/StageUtils';
import {
	getVoiceDeafenedByModeratorsStatusLabel,
	VOICE_DEAFEN_DESCRIPTOR,
	VOICE_DISCONNECT_DESCRIPTOR,
	VOICE_INPUT_SETTINGS_DESCRIPTOR,
	VOICE_MUTED_BY_MODERATORS_DESCRIPTOR,
	VOICE_NO_SPEAK_PERMISSION_DESCRIPTOR,
	VOICE_OUTPUT_SETTINGS_DESCRIPTOR,
	VOICE_SCREEN_SHARE_SETTINGS_DESCRIPTOR,
	VOICE_SHARE_SCREEN_DESCRIPTOR,
	VOICE_UNDEAFEN_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {parseVoiceParticipantIdentity} from '@app/features/voice/utils/VoiceParticipantIdentity';
import {getVoiceChannelPermissions, isStageVideoAllowed} from '@app/features/voice/utils/VoicePermissionUtils';
import {
	MUTE_DESCRIPTOR,
	NO_SCREEN_SHARE_PERMISSION_DESCRIPTOR,
	UNMUTE_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceSharedMessageDescriptors';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {
	CaretDownIcon,
	DotsThreeIcon,
	EyeSlashIcon,
	GearIcon,
	MicrophoneIcon,
	MicrophoneSlashIcon,
	MonitorArrowUpIcon,
	PhoneXIcon,
	SpeakerHighIcon,
	SpeakerSlashIcon,
	VideoCameraIcon,
} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {type LocalParticipant, type Room, RoomEvent} from 'livekit-client';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useMemo, useState} from 'react';

const END_SCREEN_SHARE_DESCRIPTOR = msg({
	message: 'End screen share',
	comment: 'Voice control menu action to stop sharing the screen.',
});
const PUSH_TO_TALK_HOLD_HINT_DESCRIPTOR = msg({
	message: 'Push-to-talk is on. Hold {pushToTalkHint} to speak.',
	comment:
		'Tooltip on the mic button in the voice control bar when push-to-talk is enabled. {pushToTalkHint} is the formatted shortcut key combo.',
});

const AUDIO_SETTINGS_DESCRIPTOR = msg({
	message: 'Audio settings',
	comment: 'Voice control button label for microphone and speaker settings.',
	context: 'voice-control-button',
});
const STOP_WATCHING_STREAM_DESCRIPTOR = msg({
	message: 'Stop watching stream',
	comment: 'Tooltip / button label in the voice control bar that stops watching a remote screen share.',
});
const logger = new Logger('VoiceControlBar');

interface VoiceControlLocalMediaState {
	localParticipant: LocalParticipant | null;
	isCameraEnabled: boolean;
	isScreenShareEnabled: boolean;
	/** Audio-only share (no video) is live. */
	isAudioShareOnlyEnabled: boolean;
	isConnected: boolean;
}

type VoiceControlMenuRenderer = (props: {onClose: () => void}) => React.ReactNode;

const LOCAL_MEDIA_UPDATE_EVENTS: ReadonlyArray<RoomEvent> = [
	RoomEvent.LocalTrackPublished,
	RoomEvent.LocalTrackUnpublished,
	RoomEvent.TrackMuted,
	RoomEvent.TrackUnmuted,
	RoomEvent.ConnectionStateChanged,
];

function getLiveKitLocalMediaState(room: Room): VoiceControlLocalMediaState {
	const {localParticipant} = room;
	// Whole publications, never a stripped copy: stripping
	// track/dimensions left the marker name as the only
	// placeholder evidence here (06 audit definition split).
	const publications = [...localParticipant.trackPublications.values()];
	return {
		localParticipant,
		isCameraEnabled: localParticipant.isCameraEnabled,
		// Real video share only: the audio share's black
		// placeholder makes LiveKit's raw flag true, but the
		// share button must offer audio-share stop, not the
		// real-share stop that would kill the audio share.
		isScreenShareEnabled: hasRealScreenShareVideoPublication(publications, {
			muted: 'any',
			locality: 'local',
		}),
		isAudioShareOnlyEnabled: isAudioShareOnlyPublications(publications, {locality: 'local'}),
		isConnected: true,
	};
}

function useVoiceControlLocalMediaState(): VoiceControlLocalMediaState {
	useMediaEngineVersion();
	const room = useMaybeVoiceRoom();
	const [liveKitState, setLiveKitState] = useState<VoiceControlLocalMediaState | null>(() =>
		room ? getLiveKitLocalMediaState(room) : null,
	);

	useEffect(() => {
		if (!room) {
			setLiveKitState(null);
			return;
		}
		const update = () => setLiveKitState(getLiveKitLocalMediaState(room));
		update();
		for (const event of LOCAL_MEDIA_UPDATE_EVENTS) {
			room.on(event, update);
		}
		return () => {
			for (const event of LOCAL_MEDIA_UPDATE_EVENTS) {
				room.off(event, update);
			}
		};
	}, [room]);

	if (room) {
		return liveKitState ?? getLiveKitLocalMediaState(room);
	}

	let localParticipantSnapshot: LivekitParticipantSnapshot | null = null;
	for (const participantIdentity in MediaEngine.participants) {
		const participant = MediaEngine.participants[participantIdentity];
		if (!participant?.isLocal) continue;
		localParticipantSnapshot = participant;
		break;
	}
	const isConnected = MediaEngine.connected;
	return {
		localParticipant: null,
		isCameraEnabled: localParticipantSnapshot?.isCameraEnabled ?? false,
		isScreenShareEnabled: localParticipantSnapshot?.isScreenShareEnabled ?? false,
		isAudioShareOnlyEnabled:
			(localParticipantSnapshot?.isScreenShareAudioEnabled ?? false) &&
			!(localParticipantSnapshot?.isScreenShareEnabled ?? false),
		isConnected,
	};
}

/**
 * Region-share black frame on the sender's always-visible
 * control bar (the mixer may be closed): receivers see black
 * while the share stays up, so the sender gets a named chip
 * once black is sustained. Isolated component: its 500 ms
 * poll re-renders only itself, and only when the state-only
 * badge text changes — volatile per-frame counters stay out
 * of state, tooltip and aria alike (04 ruling: reason name
 * only; counters are in 音声デバッグ, 範囲共有 section).
 */
const RegionCropBlackChip: React.FC = () => {
	const [badge, setBadge] = useState<{text: string} | null>(null);
	useEffect(() => {
		const check = (): void => {
			let diagnostics = null;
			try {
				diagnostics = getRegionCropDiagnostics();
			} catch {
				diagnostics = null;
			}
			const text = regionCropBlackBadgeText(diagnostics);
			setBadge((prev) => {
				if (text == null) return prev == null ? prev : null;
				if (prev?.text === text) return prev;
				return {text};
			});
		};
		check();
		const timer = window.setInterval(check, 500);
		return () => window.clearInterval(timer);
	}, []);
	if (badge == null) return null;
	return (
		<Tooltip text={`${badge.text}: 相手には黒画面が届いています`} data-flx="voice.voice-control-bar.region-crop-black.tooltip">
			<span
				className={clsx(styles.button, styles.bypassButton, styles.buttonUnmuted)}
				role="status"
				aria-label={`${badge.text}。相手には黒画面が届いています`}
				data-flx="voice.voice-control-bar.region-crop-black"
			>
				黒画面
			</span>
		</Tooltip>
	);
};


const VoiceControlBarInner = observer(function VoiceControlBarInner() {
	const {i18n} = useLingui();
	useMediaEngineVersion();
	const {isCameraEnabled, isScreenShareEnabled, isAudioShareOnlyEnabled, isConnected} =
		useVoiceControlLocalMediaState();
	const voiceState = MediaEngine.getCurrentUserVoiceState();
	const localSelfMute = LocalVoiceState.getSelfMute();
	const localSelfDeaf = LocalVoiceState.getSelfDeaf();
	const channelId = MediaEngine.channelId;
	const guildId = MediaEngine.guildId;
	const isMobile = MobileLayout.isMobileLayout();
	const {inputDevices, outputDevices} = useMediaDevices();
	const [audioSettingsOpen, setAudioSettingsOpen] = useState(false);
	const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
	const isMuted = localSelfMute;
	const isDeafened = localSelfDeaf;
	const isGuildMuted = voiceState?.mute ?? false;
	const isGuildDeafened = voiceState?.deaf ?? false;
	const stageRole = StageOptimisticRoles.roleOf(voiceState?.channel_id === channelId ? voiceState : null);
	const stageSpeakerPending =
		isStageChannelId(channelId) && stageRole === 'speaker' && !isStageSpeakerState(voiceState);
	const stageCanStream = stageSpeakerPending
		? Permission.can(Permissions.STREAM, {channelId: channelId ?? undefined}) &&
			isStageVideoAllowed(guildId ?? '', channelId ?? '')
		: (getVoiceChannelPermissions(channelId)?.canStream ?? false);
	const canStream =
		!guildId ||
		!channelId ||
		(isStageChannelId(channelId) ? stageCanStream : Permission.can(Permissions.STREAM, {channelId}));
	const screenShareDisabled = !canStream && !isScreenShareEnabled && !isAudioShareOnlyEnabled;
	const serverMuteReason = VoiceRuntime.getMuteReason(voiceState);
	const muteReason = stageSpeakerPending && serverMuteReason === 'permission' ? 'self' : serverMuteReason;
	const isPermissionMuted = muteReason === 'permission';
	const isPushToTalkEffective = Keybind.isPushToTalkEffective();
	const effectiveAudioState = getEffectiveAudioState({
		selfMute: localSelfMute,
		selfDeaf: localSelfDeaf,
		serverMute: isGuildMuted || isPermissionMuted,
		serverDeaf: voiceState?.deaf,
	});
	const effectiveMuted = effectiveAudioState.effectiveMute || muteReason !== null || isMuted || isPermissionMuted;
	const pushToTalkHoldLabel = getPushToTalkHoldLabel(i18n, PUSH_TO_TALK_HOLD_HINT_DESCRIPTOR);
	const displayShareEnvironment = resolveDisplayShareEnvironment(isDesktop(), NativePermission.isLinuxWaylandDesktop);
	const disconnectLabel = i18n._(VOICE_DISCONNECT_DESCRIPTOR);
	const renderInputSettingsMenu = useCallback(
		({onClose}: {onClose: () => void}) => (
			<VoiceInputSettingsMenu
				inputDevices={inputDevices}
				onClose={onClose}
				data-flx="voice.voice-control-bar.render-input-settings-menu.voice-input-settings-menu"
			/>
		),
		[inputDevices],
	);
	const renderOutputSettingsMenu = useCallback(
		({onClose}: {onClose: () => void}) => (
			<VoiceOutputSettingsMenu
				outputDevices={outputDevices}
				onClose={onClose}
				data-flx="voice.voice-control-bar.render-output-settings-menu.voice-output-settings-menu"
			/>
		),
		[outputDevices],
	);
	const openAnchoredMenu = useCallback((event: React.MouseEvent<HTMLElement>, renderMenu: VoiceControlMenuRenderer) => {
		ContextMenuCommands.openAboveElementBottomLeft(event, renderMenu);
	}, []);
	const openPointerMenu = useCallback((event: React.MouseEvent<HTMLElement>, renderMenu: VoiceControlMenuRenderer) => {
		ContextMenuCommands.openFromEvent(event, renderMenu);
	}, []);
	const handleToggleMute = useCallback(() => {
		VoiceStateCommands.toggleSelfMute(null);
	}, []);
	const handleToggleDeafen = useCallback(() => {
		VoiceStateCommands.toggleSelfDeaf(null);
	}, []);
	const stopAudioShareOnly = useCallback(async (): Promise<boolean> => {
		const api = getStudioApi();
		if (api == null) return false;
		const raw = await api.getProfile();
		const profile = (raw as {profile?: unknown} | null)?.profile ?? raw;
		if (profile == null || typeof profile !== 'object') return false;
		const base = profile as {revision?: number; settings?: Record<string, unknown>};
		const next = structuredClone(base);
		next.settings = {...(next.settings ?? {}), audioShareEnabled: false};
		const result = await saveProfilePatch(api, base, next, {source: 'control-bar'});
		return result == null || result.ok;
	}, []);
	const renderScreenShareMenu = useCallback(
		({onClose}: {onClose: () => void}) => {
			const shareContext = ActiveScreenShareSource.getShareContext() ?? 'display';
			const shareContextResolved = ActiveScreenShareSource.getPublishedSource() != null;
			const screenShareSettingsMenu = (
				<MenuGroup data-flx="voice.voice-control-bar.render-screen-share-menu.menu-group--2">
					<MenuItem
						icon={
							<VideoCameraIcon
								weight="fill"
								className={styles.icon}
								data-flx="voice.voice-control-bar.render-screen-share-menu.camera-icon"
							/>
						}
						onClick={() => {
							onClose();
							void openScreenSharePickerModal({initialTab: 'devices'});
						}}
						data-flx="voice.voice-control-bar.render-screen-share-menu.menu-item.camera"
					>
						カメラ
					</MenuItem>
					<MenuItem
						icon={
							<MonitorArrowUpIcon
								weight="bold"
								className={styles.icon}
								data-flx="voice.voice-control-bar.render-screen-share-menu.studio-icon"
							/>
						}
						onClick={() => {
							onClose();
							void openScreenSharePickerModal({initialTab: 'studio'});
						}}
						data-flx="voice.voice-control-bar.render-screen-share-menu.menu-item.studio"
					>
						範囲・音声共有
					</MenuItem>
					<MenuItem
						icon={
							<GearIcon
								weight="fill"
								className={styles.icon}
								data-flx="voice.voice-control-bar.render-screen-share-menu.gear-icon"
							/>
						}
						onClick={() => openVoiceVideoSettings(onClose, 'video')}
						data-flx="voice.voice-control-bar.render-screen-share-menu.menu-item.open-video-settings"
					>
						{i18n._(VOICE_SCREEN_SHARE_SETTINGS_DESCRIPTOR)}
					</MenuItem>
				</MenuGroup>
			);
			if (isScreenShareEnabled) {
				return (
					<ActiveScreenShareMenu
						onClose={onClose}
						displayShareEnvironment={displayShareEnvironment}
						shareContext={shareContext}
						shareContextResolved={shareContextResolved}
						iconClassName={styles.icon}
						tail={screenShareSettingsMenu}
						data-flx="voice.voice-control-bar.render-screen-share-menu.active-screen-share-menu"
					/>
				);
			}
			return (
				<>
					{isAudioShareOnlyEnabled && (
						<MenuGroup data-flx="voice.voice-control-bar.render-screen-share-menu.audio-share-only-group">
							<MenuItem
								icon={
									<MonitorArrowUpIcon
										weight="bold"
										className={styles.icon}
										data-flx="voice.voice-control-bar.render-screen-share-menu.audio-share-only-icon"
									/>
								}
								danger
								onClick={() => {
									onClose();
									void stopAudioShareOnly()
										.then((ok) => {
											if (!ok) throw new Error('audio share stop was not confirmed');
										})
										.catch((error: unknown) => {
											logger.error('Failed to stop audio-only share', error);
											ToastCommands.createToast({
												type: 'error',
												children: '音声共有を停止できませんでした。共有は続いています。もう一度お試しください。',
											});
										});
								}}
								data-flx="voice.voice-control-bar.render-screen-share-menu.menu-item.stop-audio-share"
							>
								音声共有中（黒画面）— 停止
							</MenuItem>
						</MenuGroup>
					)}
					<StreamSettingsMenuContent
						applyToLiveStream={false}
						displayShareEnvironment={displayShareEnvironment}
						shareContext={shareContext}
						shareContextResolved={shareContextResolved}
						data-flx="voice.voice-control-bar.render-screen-share-menu.stream-settings-menu-content"
					/>
					{screenShareSettingsMenu}
				</>
			);
		},
		[displayShareEnvironment, isAudioShareOnlyEnabled, isScreenShareEnabled, i18n, stopAudioShareOnly],
	);
	const openScreenShareMenu = useCallback(
		(event: React.MouseEvent<HTMLElement>, options?: {anchorToButton?: boolean}) => {
			if (!isConnected || screenShareDisabled) return;
			if (options?.anchorToButton) {
				openAnchoredMenu(event, renderScreenShareMenu);
				return;
			}
			openPointerMenu(event, renderScreenShareMenu);
		},
		[isConnected, openAnchoredMenu, openPointerMenu, renderScreenShareMenu, screenShareDisabled],
	);
	const handleScreenShare = useCallback(async () => {
		if (!isConnected) return;
		try {
			if (isScreenShareEnabled) {
				await stopActiveScreenShare();
				return;
			}
			if (isAudioShareOnlyEnabled) {
				if (!(await stopAudioShareOnly())) {
					throw new Error('audio share stop was not confirmed');
				}
				return;
			}
			await openScreenSharePickerModal();
		} catch (error) {
			logger.error('Failed to toggle screen share:', error);
			ToastCommands.createToast({
				type: 'error',
				children:
					isScreenShareEnabled || isAudioShareOnlyEnabled
						? '共有を停止できませんでした。共有は続いています。もう一度お試しください。'
						: '共有を開始できませんでした。もう一度お試しください。',
			});
		}
	}, [isAudioShareOnlyEnabled, isScreenShareEnabled, isConnected, stopAudioShareOnly]);
	const handleScreenSharePreload = useCallback(() => {
		if (!isConnected || isScreenShareEnabled) {
			return;
		}
		void preloadScreenSharePickerSources();
	}, [isScreenShareEnabled, isConnected]);
	const handleDisconnect = useCallback(async () => {
		try {
			await MediaEngine.disconnectFromVoiceChannel('user');
		} catch (error) {
			logger.error('Failed to disconnect from voice channel', error);
		}
	}, []);
	const viewerStreamKeys = selectVoiceMediaGraphViewerStreamKeys(voiceMediaGraphStore.graph);
	const focusedScreenShareStreamKey = useMemo(() => {
		if (VoiceCallLayout.pinnedParticipantSource !== VoiceTrackSource.ScreenShare) return null;
		const identity = VoiceCallLayout.pinnedParticipantIdentity;
		const channelId = MediaEngine.channelId;
		if (!identity || !channelId) return null;
		const parsedIdentity = parseVoiceParticipantIdentity(identity);
		if (!parsedIdentity.connectionId) return null;
		return getStreamKey(MediaEngine.guildId, channelId, parsedIdentity.connectionId);
	}, [
		MediaEngine.channelId,
		MediaEngine.guildId,
		VoiceCallLayout.pinnedParticipantIdentity,
		VoiceCallLayout.pinnedParticipantSource,
	]);
	const isFocusedStreamOnLocalDevice = useMemo(() => {
		if (VoiceCallLayout.pinnedParticipantSource !== VoiceTrackSource.ScreenShare) return false;
		const identity = VoiceCallLayout.pinnedParticipantIdentity;
		if (!identity) return false;
		const parsedIdentity = parseVoiceParticipantIdentity(identity);
		if (!parsedIdentity.connectionId) return false;
		return parsedIdentity.connectionId === MediaEngine.connectionId;
	}, [MediaEngine.connectionId, VoiceCallLayout.pinnedParticipantIdentity, VoiceCallLayout.pinnedParticipantSource]);
	const canStopWatchingFocusedStream =
		focusedScreenShareStreamKey != null &&
		viewerStreamKeys.includes(focusedScreenShareStreamKey) &&
		!isFocusedStreamOnLocalDevice;
	const handleStopWatching = useCallback(() => {
		if (!focusedScreenShareStreamKey) return;
		if (
			stopWatchingStreamKey(focusedScreenShareStreamKey, {
				guildId: MediaEngine.guildId,
				channelId: MediaEngine.channelId,
			})
		) {
			SoundCommands.playSound(SoundType.ViewerLeave);
		}
	}, [focusedScreenShareStreamKey, MediaEngine.channelId, MediaEngine.guildId]);
	const handleInputSettingsClick = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			if (isMobile) {
				setAudioSettingsOpen(true);
			} else {
				openAnchoredMenu(event, renderInputSettingsMenu);
			}
		},
		[isMobile, openAnchoredMenu, renderInputSettingsMenu],
	);
	const handleOutputSettingsClick = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			if (isMobile) {
				setAudioSettingsOpen(true);
			} else {
				openAnchoredMenu(event, renderOutputSettingsMenu);
			}
		},
		[isMobile, openAnchoredMenu, renderOutputSettingsMenu],
	);
	const handleMuteContextMenu = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			event.preventDefault();
			event.stopPropagation();
			if (isMobile) {
				setAudioSettingsOpen(true);
				return;
			}
			openPointerMenu(event, renderInputSettingsMenu);
		},
		[isMobile, openPointerMenu, renderInputSettingsMenu],
	);
	const handleDeafenContextMenu = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			event.preventDefault();
			event.stopPropagation();
			if (isMobile) {
				setAudioSettingsOpen(true);
				return;
			}
			openPointerMenu(event, renderOutputSettingsMenu);
		},
		[isMobile, openPointerMenu, renderOutputSettingsMenu],
	);
	const handleMoreOptionsClick = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			if (isMobile) {
				setMoreOptionsOpen(true);
			} else {
				openAnchoredMenu(event, ({onClose}) => (
					<VoiceMoreOptionsMenu
						onClose={onClose}
						data-flx="voice.voice-control-bar.handle-more-options-click.voice-more-options-menu"
					/>
				));
			}
		},
		[isMobile, openAnchoredMenu],
	);
	// Final-design failure state only: explicit no-send, never
	// a raw-microphone bypass control. Gate 0 standard send does
	// not render this status.
	const [studioSendState, setStudioSendState] = useState<StudioVoiceSendState>(getStudioVoiceSendState);
	useEffect(() => onStudioVoiceSendChange((state) => setStudioSendState(state)), []);
	// Direct audio-share proof (bus 2), independent of Master:
	// enabled alone never claims sharing.
	const [shareDirectState, setShareDirectState] = useState<StudioShareDirectState>(getStudioShareDirectState);
	useEffect(() => onStudioShareDirectChange((state) => setShareDirectState(state)), []);
	const unavailableText =
		studioSendState.reason === 'fixed-input-capture-failed'
			? '送信不可（無送信）: 入力デバイスから音声を取得できません'
			: studioSendState.reason === 'standard-mic-unresolved'
				? '送信不可（無送信）: 標準入力デバイスを特定できません。設定で選び直してください'
				: studioSendState.reason === 'master-not-routed'
					? '送信不可（無送信）: Master OUTへ接続されていません'
					: studioSendState.reason.startsWith('master-sender-')
						? '送信不可（無送信）: Master OUTの送信（sender送出）を確認できません。再試行しています'
						: studioSendState.reason === 'master-worklet-content-silent' ||
							  studioSendState.reason === 'master-worklet-not-drawing' ||
							    studioSendState.reason === 'master-worklet-not-rendering' ||
							    studioSendState.reason === 'master-worklet-rendered-silent' ||
							    studioSendState.reason === 'master-worklet-counters-reset' ||
							    studioSendState.reason === 'master-destination-track-muted'
							? '送信不可（無送信）: Master OUTが描画されていません（worklet無音）。再試行しています'
							: studioSendState.reason === 'master-content-residue-silent'
								? '送信不可（無送信）: Master OUTが微小信号のみで無音扱いです（入力／ルーティングを確認してください）'
							: studioSendState.reason === 'master-content-silent'
								? '送信不可（無送信）: Master OUTが無音です（入力を確認してください）。再試行しています'
								: studioSendState.reason === 'studio-pcm-jitter-invalid' ||
									  studioSendState.reason === 'master-pcm-jitter-invalid'
									? '送信不可（無送信）: Master OUTのフレーム間隔が不正です（jitter）。再試行しています'
									: studioSendState.reason === 'studio-pcm-jitter-unmeasured' ||
										  studioSendState.reason === 'studio-pcm-rate-unmeasured'
										? '送信確認中（無送信）: Master OUTのレート／jitterを測定しています'
										: studioSendState.reason === 'master-content-unproven' ||
											  studioSendState.reason === 'studio-pcm-content-invalid'
											? '送信不可（無送信）: Master OUTの音声内容を確認できません。再試行しています'
											: studioSendState.reason === 'studio-pcm-stopped' ||
												  studioSendState.reason === 'studio-pcm-timeout'
												? '送信不可（無送信）: 音声エンジンからMaster OUTフレームが届いていません'
												: studioSendState.reason === 'studio-pcm-rate-invalid'
													? '送信不可（無送信）: Master OUTのサンプルレートが不正です'
													: studioSendState.reason === 'master-context-sample-rate-mismatch'
														? '送信不可（無送信）: オーディオのサンプルレート（48kHz）を確認できません'
														: studioSendState.reason === 'master-context-not-running'
															? '送信不可（無送信）: オーディオコンテキストが停止しています。再試行しています'
															: studioSendState.reason === 'gate-ack-failed'
																? '送信不可（無送信）: ミュート／PTTゲートの適用を確認できません'
																: studioSendState.reason === 'master-activation-proving' ||
																	  studioSendState.reason === 'bridge-restarting'
																	? '送信確認中（無送信）: Master OUTの送信を確認しています'
																	: '送信不可（無送信）: 音声エンジン／Master OUTが未準備です';
	// 04 ruling form: ！＋短い理由 (full reason in tooltip/
	// aria, no counters/proof notation) and one-click
	// recovery only. Counters live in 音声デバッグ.
	// Silence reasons face as ！無送信 only: the silence
	// display itself lives in the mixer's fixed-occupancy
	// right-side slot (2026-12-18 01:12 design); naming it
	// here (！Master無音/！出力段無音, added 45f25654) put
	// a variable-width silence display back on the call
	// screen (.95 report, 2026-12-18 19:26).
	const unavailableShort =
		studioSendState.reason === 'fixed-input-capture-failed'
			? '！入力取得不可'
			: studioSendState.reason === 'standard-mic-unresolved'
				? '！入力未特定'
				: isSilenceSendReason(studioSendState.reason)
					? '！無送信'
					: studioSendState.reason === 'studio-pcm-rate-invalid' ||
						  studioSendState.reason === 'master-context-sample-rate-mismatch'
						? '！レート不正'
						: studioSendState.reason.includes('jitter-invalid')
							? '！間隔不正'
							: studioSendState.reason === 'studio-pcm-stopped' ||
								  studioSendState.reason === 'studio-pcm-timeout'
								? '！PCM未着'
								: studioSendState.reason.startsWith('master-sender-')
										? '！送出未確認'
										: studioSendState.reason.startsWith('master-context-')
											? '！音声停止'
											: studioSendState.reason === 'master-activation-proving' ||
												  studioSendState.reason === 'bridge-restarting' ||
												  studioSendState.reason.includes('unmeasured')
												? '！送信確認中'
												: studioSendState.reason === 'gate-ack-failed'
													? '！ゲート未確認'
													: studioSendState.reason === 'master-not-routed'
														? '！未接続'
														: '！送信不可';
	const unavailableControl =
		studioSendState.mode === 'unavailable' ? (
			<Tooltip
				text={`${unavailableText}。クリックで再試行`}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.unavailable"
			>
				<button
					type="button"
					className={clsx(styles.button, styles.bypassButton, styles.buttonUnmuted)}
					aria-label={`${unavailableText}。クリックで再試行`}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.status.unavailable"
					onClick={() => retryStudioVoiceSendExplicit()}
				>
					{unavailableShort}
				</button>
			</Tooltip>
		) : null;
	const controlState = transitionVoiceControlBarState({
		isDeafened,
		isGuildMuted,
		isGuildDeafened,
		isPermissionMuted,
		isPushToTalkEffective,
		isSelfMuted: effectiveAudioState.effectiveMute || muteReason === 'self',
		effectiveMuted,
		canStream,
		isScreenShareEnabled: isScreenShareEnabled || isAudioShareOnlyEnabled,
		screenShareDisabled,
	});
	const getMuteTooltipLabel = useCallback(
		(label: VoiceControlBarMuteLabel) => {
			switch (label) {
				case 'moderatorDeafened':
					return getVoiceDeafenedByModeratorsStatusLabel(i18n, true);
				case 'moderatorMuted':
					return i18n._(VOICE_MUTED_BY_MODERATORS_DESCRIPTOR);
				case 'permissionMuted':
					return i18n._(VOICE_NO_SPEAK_PERMISSION_DESCRIPTOR);
				case 'pushToTalkHoldHint':
					return pushToTalkHoldLabel;
				case 'unmute':
					return i18n._(UNMUTE_DESCRIPTOR);
				default:
					return i18n._(MUTE_DESCRIPTOR);
			}
		},
		[i18n, pushToTalkHoldLabel],
	);
	const getDeafenTooltipLabel = useCallback(
		(label: VoiceControlBarDeafenLabel) => {
			switch (label) {
				case 'moderatorDeafened':
					return getVoiceDeafenedByModeratorsStatusLabel(i18n, true);
				case 'undeafen':
					return i18n._(VOICE_UNDEAFEN_DESCRIPTOR);
				default:
					return i18n._(VOICE_DEAFEN_DESCRIPTOR);
			}
		},
		[i18n],
	);
	const getScreenShareTooltipLabel = useCallback(
		(label: VoiceControlBarScreenShareLabel) => {
			switch (label) {
				case 'noPermission':
					return i18n._(NO_SCREEN_SHARE_PERMISSION_DESCRIPTOR);
				case 'end':
					return i18n._(END_SCREEN_SHARE_DESCRIPTOR);
				default:
					return i18n._(VOICE_SHARE_SCREEN_DESCRIPTOR);
			}
		},
		[i18n],
	);
	const muteControlLabel = getMuteTooltipLabel(controlState.mute.label);
	const deafenControlLabel = getDeafenTooltipLabel(controlState.deafen.label);
	const screenShareControlLabel =
		isAudioShareOnlyEnabled && !isScreenShareEnabled
			? shareDirectState.mode === 'failed'
				? '音声共有失敗（未送信）— クリックで停止'
				: shareDirectState.mode === 'proven'
					? '音声共有中（黒画面）— クリックで停止'
					: shareDirectState.mode === 'suppressed'
						? '音声共有抑止中（画面共有直接音声優先）— クリックで停止'
						: '音声共有確認中… — クリックで停止'
			: getScreenShareTooltipLabel(controlState.screenShare.label);
	const shareFailedText =
		shareDirectState.reason === 'share-suppression-unproven'
			? '音声共有失敗: 画面共有直接音声との二重化防止（抑止）を確認できません'
			: shareDirectState.reason === 'share-pcm-stopped' || shareDirectState.reason === 'share-pcm-timeout'
				? '音声共有失敗（未送信）: 共有音声フレームが届いていません'
				: shareDirectState.reason === 'share-pcm-jitter-invalid'
					? '音声共有失敗（未送信）: 共有音声のフレーム間隔が不正です（jitter）'
					: shareDirectState.reason === 'share-worklet-content-silent' ||
						  shareDirectState.reason === 'share-worklet-not-drawing'
						? '音声共有失敗（未送信）: 共有音声が描画されていません（worklet無音）'
						: shareDirectState.reason === 'share-content-silent'
							? '音声共有失敗（未送信）: 共有音声が無音です'
							: shareDirectState.reason === 'share-pcm-rate-invalid'
								? '音声共有失敗（未送信）: 共有音声のサンプルレートが不正です'
								: shareDirectState.reason === 'share-context-sample-rate-mismatch'
									? '音声共有失敗（未送信）: オーディオのサンプルレート（48kHz）を確認できません'
									: '音声共有失敗（未送信）: 共有トラックの送出（sender・音声内容）を確認できません';
	const shareFailedControl =
		shareDirectState.mode === 'failed' ? (
			<Tooltip text={shareFailedText} data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.share-failed">
				<span
					className={clsx(styles.button, styles.bypassButton, styles.buttonUnmuted)}
					role="status"
					aria-label={shareFailedText}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.status.share-failed"
				>
					共有失敗
				</span>
			</Tooltip>
		) : null;
	const isMuteToggleLocked = controlState.mute.disabled;
	const isMutePressed = controlState.mute.pressed;
	const isDeafenLocked = controlState.deafen.disabled;
	const isDeafenPressed = controlState.deafen.pressed;
	const resolvedScreenShareDisabled = controlState.screenShare.disabled;
	const inputSettingsLabel = isMobile ? i18n._(AUDIO_SETTINGS_DESCRIPTOR) : i18n._(VOICE_INPUT_SETTINGS_DESCRIPTOR);
	const outputSettingsLabel = isMobile ? i18n._(AUDIO_SETTINGS_DESCRIPTOR) : i18n._(VOICE_OUTPUT_SETTINGS_DESCRIPTOR);
	const screenShareSettingsLabel = i18n._(VOICE_SCREEN_SHARE_SETTINGS_DESCRIPTOR);
	const stageChannel = channelId && isStageChannelId(channelId) ? (Channels.getChannel(channelId) ?? null) : null;
	const handleLeaveClick = () => {
		if (stageChannel) leaveStageOrConfirm(stageChannel, handleDisconnect);
		else void handleDisconnect();
	};
	const micControl = (
		<div className={styles.buttonContainer} data-flx="voice.voice-control-bar.voice-control-bar-inner.button-container">
			<Tooltip
				text={() => (
					<TooltipWithKeybind
						label={muteControlLabel}
						action={isMuteToggleLocked ? undefined : 'voice_toggle_mute'}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip-with-keybind"
					/>
				)}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip"
			>
				<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring">
					<div data-flx="voice.voice-control-bar.voice-control-bar-inner.div">
						<button
							type="button"
							className={clsx(
								styles.button,
								isMutePressed ? styles.buttonMuted : styles.buttonUnmuted,
								isMuteToggleLocked && 'disabled',
							)}
							onClick={isMuteToggleLocked ? undefined : handleToggleMute}
							onContextMenu={handleMuteContextMenu}
							disabled={isMuteToggleLocked}
							aria-label={muteControlLabel}
							aria-pressed={isMutePressed}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.button.undefined"
						>
							{isMutePressed ? (
								<MicrophoneSlashIcon
									weight="fill"
									className={styles.icon}
									data-flx="voice.voice-control-bar.voice-control-bar-inner.icon"
								/>
							) : (
								<MicrophoneIcon
									weight="fill"
									className={styles.icon}
									data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--2"
								/>
							)}
						</button>
					</div>
				</FocusRing>
			</Tooltip>
			<Tooltip text={inputSettingsLabel} data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--2">
				<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--2">
					<button
						type="button"
						className={styles.settingsButton}
						onClick={handleInputSettingsClick}
						aria-label={inputSettingsLabel}
						aria-haspopup={isMobile ? 'dialog' : 'menu'}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.settings-button.input-settings-click"
					>
						<CaretDownIcon
							weight="bold"
							className={styles.iconSmall}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.icon-small"
						/>
					</button>
				</FocusRing>
			</Tooltip>
		</div>
	);
	const outputControl = (
		<div
			className={styles.buttonContainer}
			data-flx="voice.voice-control-bar.voice-control-bar-inner.button-container.output-settings"
		>
			<Tooltip
				text={() => (
					<TooltipWithKeybind
						label={deafenControlLabel}
						action={isDeafenLocked ? undefined : 'voice_toggle_deafen'}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip-with-keybind--2"
					/>
				)}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--3"
			>
				<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--3">
					<div data-flx="voice.voice-control-bar.voice-control-bar-inner.div--2">
						<button
							type="button"
							className={clsx(
								styles.button,
								isDeafenPressed ? styles.buttonDeafened : styles.buttonUnmuted,
								isDeafenLocked && 'disabled',
							)}
							onClick={isDeafenLocked ? undefined : handleToggleDeafen}
							onContextMenu={handleDeafenContextMenu}
							disabled={isDeafenLocked}
							aria-label={deafenControlLabel}
							aria-pressed={isDeafenPressed}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.button.undefined--2"
						>
							{isDeafenPressed ? (
								<SpeakerSlashIcon
									weight="fill"
									className={styles.icon}
									data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--3"
								/>
							) : (
								<SpeakerHighIcon
									weight="fill"
									className={styles.icon}
									data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--4"
								/>
							)}
						</button>
					</div>
				</FocusRing>
			</Tooltip>
			<Tooltip
				text={outputSettingsLabel}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.output-settings"
			>
				<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring.output-settings">
					<button
						type="button"
						className={styles.settingsButton}
						onClick={handleOutputSettingsClick}
						aria-label={outputSettingsLabel}
						aria-haspopup={isMobile ? 'dialog' : 'menu'}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.settings-button.output-settings-click"
					>
						<CaretDownIcon
							weight="bold"
							className={styles.iconSmall}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.icon-small.output-settings"
						/>
					</button>
				</FocusRing>
			</Tooltip>
		</div>
	);
	const screenShareControl = (
		<div
			className={styles.buttonContainer}
			data-flx="voice.voice-control-bar.voice-control-bar-inner.button-container.screen-share-settings"
		>
			<Tooltip text={screenShareControlLabel} data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--6">
				<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--6">
					<button
						type="button"
						className={clsx(
							styles.button,
							isScreenShareEnabled || isAudioShareOnlyEnabled || isCameraEnabled
								? styles.buttonScreenShareOn
								: styles.buttonScreenShareOff,
						)}
						onClick={resolvedScreenShareDisabled ? undefined : () => void handleScreenShare()}
						onContextMenu={resolvedScreenShareDisabled ? undefined : openScreenShareMenu}
						onFocus={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						onPointerEnter={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						disabled={resolvedScreenShareDisabled}
						aria-label={screenShareControlLabel}
						aria-pressed={isScreenShareEnabled || isAudioShareOnlyEnabled || isCameraEnabled}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.button.undefined--4"
					>
						<MonitorArrowUpIcon
							weight="bold"
							className={styles.icon}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--7"
						/>
					</button>
				</FocusRing>
			</Tooltip>
			<Tooltip
				text={screenShareSettingsLabel}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.screen-share-settings"
			>
				<FocusRing
					offset={-2}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring.screen-share-settings"
				>
					<button
						type="button"
						className={styles.settingsButton}
						onClick={(event) => openScreenShareMenu(event, {anchorToButton: true})}
						onFocus={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						onPointerEnter={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						disabled={resolvedScreenShareDisabled}
						aria-label={screenShareSettingsLabel}
						aria-haspopup="menu"
						data-flx="voice.voice-control-bar.voice-control-bar-inner.settings-button.screen-share-settings-click"
					>
						<CaretDownIcon
							weight="bold"
							className={styles.iconSmall}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.icon-small.screen-share-settings"
						/>
					</button>
				</FocusRing>
			</Tooltip>
		</div>
	);
	const separator = (
		<span
			className={styles.buttonSeparator}
			aria-hidden="true"
			data-flx="voice.voice-control-bar.voice-control-bar-inner.button-separator"
		/>
	);
	const disconnectControl = (
		<Tooltip text={disconnectLabel} data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--8">
			<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--8">
				<button
					type="button"
					className={clsx(styles.button, styles.buttonDisconnect)}
					onClick={handleLeaveClick}
					aria-label={disconnectLabel}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.button.disconnect"
				>
					<PhoneXIcon
						weight="fill"
						className={styles.icon}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--9"
					/>
				</button>
			</FocusRing>
		</Tooltip>
	);
	const mobileSheets = isMobile ? (
		<>
			<VoiceAudioSettingsBottomSheet
				isOpen={audioSettingsOpen}
				onClose={() => setAudioSettingsOpen(false)}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.voice-audio-settings-bottom-sheet"
			/>
			<VoiceMoreOptionsBottomSheet
				isOpen={moreOptionsOpen}
				onClose={() => setMoreOptionsOpen(false)}
				data-flx="voice.voice-control-bar.voice-control-bar-inner.voice-more-options-bottom-sheet"
			/>
		</>
	) : null;
	const stageSpeaker = stageRole === 'speaker';
	const moreControl = stageChannel ? (
		<StageMenuButton
			channel={stageChannel}
			className={clsx(styles.button, styles.buttonMoreOptions)}
			iconClassName={styles.icon}
			iconSize={24}
			placement="bar"
			data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-menu-button"
		/>
	) : (
		<Tooltip
			text={i18n._(MORE_OPTIONS_DESCRIPTOR)}
			data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--7"
		>
			<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--7">
				<button
					type="button"
					className={clsx(styles.button, styles.buttonMoreOptions)}
					onClick={handleMoreOptionsClick}
					aria-label={i18n._(MORE_OPTIONS_DESCRIPTOR)}
					aria-haspopup={isMobile ? 'dialog' : 'menu'}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.button.more-options-click"
				>
					<DotsThreeIcon
						weight="bold"
						className={styles.icon}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--8"
					/>
				</button>
			</FocusRing>
		</Tooltip>
	);
	return (
		<div
			className={styles.container}
			data-voice-call-control-bar
			data-flx="voice.voice-control-bar.voice-control-bar-inner.container"
		>
			{stageChannel ? (
				<StageControlSlot
					shown={stageSpeaker}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-control-slot.mic"
				>
					{micControl}
				</StageControlSlot>
			) : (
				micControl
			)}
			{outputControl}
			{unavailableControl}
			{shareFailedControl}
			<PcmClaimRecoveryChip data-flx="voice.voice-control-bar.pcm-claim-recovery-chip" />
			<RegionCropBlackChip data-flx="voice.voice-control-bar.region-crop-black-chip" />
			{stageChannel && (
				<StageRoleControls
					channel={stageChannel}
					role={stageRole}
					className={styles.button}
					activeClassName={styles.buttonCameraOn}
					iconClassName={styles.icon}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-role-controls"
				/>
			)}
			{stageChannel && canManageStageSpeakers(stageChannel) && (
				<StageControlSlot
					shown={stageRole === 'audience' || stageRole === 'requesting'}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-control-slot.hand"
				>
					<StageHandButton
						channel={stageChannel}
						role={stageRole}
						className={styles.button}
						activeClassName={styles.buttonCameraOn}
						iconClassName={styles.icon}
						data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-hand-button"
					/>
				</StageControlSlot>
			)}
			{isStudioMixerUiVisible() && getStudioApi() != null && (
				<Tooltip
					text={() => (
						<TooltipWithKeybind
							label="ミキサー"
							action="studio_toggle_mixer"
							data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip-with-keybind.mixer"
						/>
					)}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.mixer"
				>
					<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring.mixer">
						<StudioMixerButton
							className={clsx(styles.button, styles.buttonMoreOptions)}
							activeClassName={styles.buttonCameraOn}
							iconClassName={styles.icon}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.studio-mixer-button"
						/>
					</FocusRing>
				</Tooltip>
			)}
			{stageChannel ? (
				<StageControlSlot
					shown={stageSpeaker}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.stage-control-slot.screen-share"
				>
					{screenShareControl}
				</StageControlSlot>
			) : (
				screenShareControl
			)}
			{moreControl}
			{separator}
			{disconnectControl}
			{canStopWatchingFocusedStream && (
				<Tooltip
					text={i18n._(STOP_WATCHING_STREAM_DESCRIPTOR)}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip--9"
				>
					<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring--9">
						<button
							type="button"
							className={styles.stopWatchingButton}
							onClick={handleStopWatching}
							aria-label={i18n._(STOP_WATCHING_STREAM_DESCRIPTOR)}
							data-flx="voice.voice-control-bar.voice-control-bar-inner.stop-watching-button"
						>
							<EyeSlashIcon
								weight="fill"
								className={styles.icon}
								data-flx="voice.voice-control-bar.voice-control-bar-inner.icon--10"
							/>
						</button>
					</FocusRing>
				</Tooltip>
			)}
			{mobileSheets}
		</div>
	);
});
function StageControlSlot({shown, children}: {shown: boolean; children: React.ReactNode}) {
	return (
		<div
			className={clsx(styles.stageSlot, !shown && styles.stageSlotHidden)}
			aria-hidden={shown ? undefined : true}
			inert={!shown}
			data-flx="voice.voice-control-bar.stage-control-slot.slot"
		>
			<div className={styles.stageSlotInner} data-flx="voice.voice-control-bar.stage-control-slot.inner">
				{children}
			</div>
		</div>
	);
}

export const VoiceControlBar = observer(() => {
	const room = MediaEngine.room;
	const hasNativeVoiceSession = !room && MediaEngine.connected;
	const channelId = MediaEngine.channelId;
	const joiningStage = MediaEngine.connecting && isStageChannelId(channelId) && !StageStartDraft.hidesStage(channelId);
	if (!room && !hasNativeVoiceSession && !joiningStage) return null;
	return <VoiceControlBarInner data-flx="voice.voice-control-bar.voice-control-bar-inner" />;
});
