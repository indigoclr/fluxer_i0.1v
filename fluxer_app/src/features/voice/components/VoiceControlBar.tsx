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
import * as SoundCommands from '@app/features/ui/commands/SoundCommands';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import {ActiveScreenShareMenu} from '@app/features/voice/components/ActiveScreenShareMenu';
import {
	VoiceAudioSettingsBottomSheet,
	VoiceMoreOptionsBottomSheet,
} from '@app/features/voice/components/bottomsheets/VoiceSettingsBottomSheets';
import {
	openScreenSharePickerModal,
	preloadScreenSharePickerSources,
} from '@app/features/voice/components/modals/ScreenSharePickerModal';
import {getStudioApi, StudioMixerButton} from '@app/features/voice/components/mixer/StudioMixerPanel';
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
import {
	getStudioVoiceSendState,
	onStudioVoiceSendChange,
	setStudioBypassEnabled,
	type StudioVoiceSendState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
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
	return {
		localParticipant,
		isCameraEnabled: localParticipant.isCameraEnabled,
		isScreenShareEnabled: localParticipant.isScreenShareEnabled,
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
		isConnected,
	};
}

const VoiceControlBarInner = observer(function VoiceControlBarInner() {
	const {i18n} = useLingui();
	useMediaEngineVersion();
	const {isCameraEnabled, isScreenShareEnabled, isConnected} = useVoiceControlLocalMediaState();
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
	const screenShareDisabled = !canStream && !isScreenShareEnabled;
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
		[displayShareEnvironment, isScreenShareEnabled, i18n],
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
				await MediaEngine.setScreenShareEnabled(false);
				return;
			}
			await openScreenSharePickerModal();
		} catch (error) {
			logger.error('Failed to toggle screen share:', error);
		}
	}, [isScreenShareEnabled, isConnected]);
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
	// Explicit bypass fallback: visible only while Master is
	// unavailable (bypass-required: nothing sends) or bypass is
	// on. Deliberate toggle; never enabled by failure handling.
	const [studioSendState, setStudioSendState] = useState<StudioVoiceSendState>(getStudioVoiceSendState);
	useEffect(() => onStudioVoiceSendChange((state) => setStudioSendState(state)), []);
	const showBypassControl = studioSendState.mode === 'bypass-required' || studioSendState.mode === 'bypass';
	const bypassControl = showBypassControl ? (
		<Tooltip
			text={
				studioSendState.mode === 'bypass'
					? 'バイパス送信中（標準マイク）。クリックでMaster送信へ戻る'
					: 'Master送信不可（無送信）。クリックで標準マイクのバイパス送信を有効化'
			}
			data-flx="voice.voice-control-bar.voice-control-bar-inner.tooltip.bypass"
		>
			<FocusRing offset={-2} data-flx="voice.voice-control-bar.voice-control-bar-inner.focus-ring.bypass">
				<button
					type="button"
					className={clsx(
						styles.button,
						styles.bypassButton,
						studioSendState.mode === 'bypass' ? styles.buttonMuted : styles.buttonUnmuted,
					)}
					onClick={() => void setStudioBypassEnabled(studioSendState.mode !== 'bypass')}
					aria-label="バイパス送信"
					aria-pressed={studioSendState.mode === 'bypass'}
					data-flx="voice.voice-control-bar.voice-control-bar-inner.button.bypass"
				>
					バイパス
				</button>
			</FocusRing>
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
		isScreenShareEnabled,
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
	const screenShareControlLabel = getScreenShareTooltipLabel(controlState.screenShare.label);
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
							isScreenShareEnabled || isCameraEnabled ? styles.buttonScreenShareOn : styles.buttonScreenShareOff,
						)}
						onClick={resolvedScreenShareDisabled ? undefined : () => void handleScreenShare()}
						onContextMenu={resolvedScreenShareDisabled ? undefined : openScreenShareMenu}
						onFocus={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						onPointerEnter={resolvedScreenShareDisabled ? undefined : handleScreenSharePreload}
						disabled={resolvedScreenShareDisabled}
						aria-label={screenShareControlLabel}
						aria-pressed={isScreenShareEnabled || isCameraEnabled}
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
			{bypassControl}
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
			{getStudioApi() != null && (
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
