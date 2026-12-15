// SPDX-License-Identifier: AGPL-3.0-or-later

import styles from '@app/features/app/components/layout/UserArea.module.css';
import {CustomStatusDisplay} from '@app/features/app/components/shared/custom_status_display/CustomStatusDisplay';
import {reportSkeletonVoicePresence} from '@app/features/app/components/skeleton/SkeletonLayoutMemory';
import {getStatusTypeLabel} from '@app/features/app/constants/AppConstants';
import {useContextMenuHoverState} from '@app/features/app/hooks/useContextMenuHoverState';
import * as VoiceStateCommands from '@app/features/devtools/commands/VoiceStateCommands';
import Keybind from '@app/features/input/state/InputKeybind';
import {getPushToTalkHoldLabel} from '@app/features/input/utils/PushToTalkHint';
import {createNamedLoadableComponent} from '@app/features/platform/components/loadable/LoadableComponent';
import NetworkReachability from '@app/features/platform/state/NetworkReachability';
import Presence from '@app/features/presence/state/Presence';
import {SettingsContextMenu} from '@app/features/ui/action_menu/SettingsContextMenu';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import {FocusRingWrapper} from '@app/features/ui/components/FocusRingWrapper';
import {NotificationDot} from '@app/features/ui/components/NotificationDot';
import {StatusAwareAvatar} from '@app/features/ui/components/StatusAwareAvatar';
import FocusRing from '@app/features/ui/focus_ring/FocusRing';
import {useClearedOnInput} from '@app/features/ui/hooks/useLayoutHeldUntilInput';
import {usePopout} from '@app/features/ui/hooks/usePopout';
import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import {Popout} from '@app/features/ui/popover/PopoverPopout';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {openUserSettingsModal} from '@app/features/user/commands/UserSettingsModalCommands';
import {
	USER_SETTINGS_LABEL_DESCRIPTOR,
	USER_SETTINGS_PRIVACY_REVIEW_NEEDED_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/SettingsConstants';
import type {User} from '@app/features/user/models/User';
import UserSettings from '@app/features/user/state/UserSettings';
import * as NicknameUtils from '@app/features/user/utils/NicknameUtils';
import {LazyVoiceAudioSettingsMenu} from '@app/features/voice/components/LazyVoiceComponents';
import {DiscordModeButton, DiscordModeHost} from '@app/features/voice/components/discord/DiscordMode';
import {getStudioApi, StudioMixerButton, StudioMixerHost} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {VoiceConnectionStatus} from '@app/features/voice/components/VoiceConnectionStatus';
import {isStudioMixerUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import {useMediaDevices} from '@app/features/voice/hooks/useMediaDevices';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import StageChannels from '@app/features/voice/state/StageChannels';
import StageStartDraft from '@app/features/voice/state/StageStartDraft';
import {STAGE_ENDED_DESCRIPTOR} from '@app/features/voice/utils/StageMessageDescriptors';
import {isStageChannelId} from '@app/features/voice/utils/StageUtils';
import {
	getVoiceDeafenedByModeratorsStatusLabel,
	VOICE_DEAFEN_SELF_DESCRIPTOR,
	VOICE_UNDEAFEN_SELF_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {StatusTypes} from '@fluxer/constants/src/StatusConstants';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {GearIcon, HandTapIcon, SpeakerHighIcon, SpeakerSlashIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import {useEffect, useRef, useState} from 'react';

const UserAreaPopout = createNamedLoadableComponent<Record<string, never>>({
	displayName: 'UserAreaPopout',
	load: async () => (await import('@app/features/app/components/floating/UserAreaPopout')).UserAreaPopout,
});

const PUSH_TO_TALK_ON_DESCRIPTOR = msg({
	message: 'Push-to-talk on. Hold {pushToTalkHint} to speak. Click to turn off.',
	comment:
		'User-area push-to-talk toggle tooltip when push-to-talk is on. The hint is the user-configured keybind label.',
});
const PUSH_TO_TALK_ON_NO_KEY_DESCRIPTOR = msg({
	message: 'Push-to-talk on. Set a push-to-talk key in settings. Click to turn off.',
	comment: 'User-area push-to-talk toggle tooltip when push-to-talk is on but no key is assigned yet.',
});
const PUSH_TO_TALK_REQUIRED_DESCRIPTOR = msg({
	message: 'Push-to-talk is required here. Hold {pushToTalkHint} to speak.',
	comment:
		'User-area push-to-talk toggle tooltip when the channel requires push-to-talk. The hint is the user-configured keybind label.',
});
const PUSH_TO_TALK_REQUIRED_NO_KEY_DESCRIPTOR = msg({
	message: 'Push-to-talk is required here. Set a push-to-talk key in settings.',
	comment: 'User-area push-to-talk toggle tooltip when the channel requires push-to-talk but no key is assigned yet.',
});
const TURN_ON_PUSH_TO_TALK_DESCRIPTOR = msg({
	message: 'Turn on push-to-talk',
	comment: 'User-area push-to-talk toggle tooltip when push-to-talk is off.',
});
const USER_CONTROLS_DESCRIPTOR = msg({
	message: 'User controls',
	comment: 'Short label in the app layout user area.',
});
const OPEN_USER_MENU_FOR_DESCRIPTOR = msg({
	message: 'Open user menu for {displayName}',
	comment: 'Short label in the app layout user area. Preserve {displayName}; it is inserted by code.',
});
const VOICE_CONNECTION_HEIGHT_VARIABLE = '--layout-voice-connection-height';

export function getResizeObserverEntryBlockSize(entry: ResizeObserverEntry): number {
	const borderBoxSize = entry.borderBoxSize;
	const firstBorderBoxSize = Array.isArray(borderBoxSize) ? borderBoxSize[0] : borderBoxSize;
	return firstBorderBoxSize?.blockSize ?? entry.contentRect.height;
}

interface UserAreaInnerProps {
	user: User;
	isDeafened: boolean;
	isGuildDeafened?: boolean;
}

const UserAreaInner = observer(
	({user, isDeafened, isGuildDeafened = false}: UserAreaInnerProps) => {
		const {i18n} = useLingui();
		const {isOpen, openProps} = usePopout('user-area');
		const status = NetworkReachability.online ? Presence.getStatus(user.id) : StatusTypes.OFFLINE;
		const customStatus = Presence.getCustomStatus(user.id);
		const {inputDevices, outputDevices} = useMediaDevices();
		const voiceConnectionRef = useRef<HTMLDivElement | null>(null);
		const voiceConnectionHeightFrameRef = useRef<number | null>(null);
		const voiceConnectionHeightRef = useRef<number | null>(null);
		const lastStageRef = useRef<string | null>(null);
		const pushToTalkButtonRef = useRef<HTMLButtonElement | null>(null);
		const pushToTalkRingRef = useRef<HTMLDivElement | null>(null);
		const speakerButtonRef = useRef<HTMLButtonElement | null>(null);
		const speakerRingRef = useRef<HTMLDivElement | null>(null);
		const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
		const pushToTalkContextMenuOpen = useContextMenuHoverState(pushToTalkButtonRef);
		const speakerContextMenuOpen = useContextMenuHoverState(speakerButtonRef);
		const settingsContextMenuOpen = useContextMenuHoverState(settingsButtonRef);
		const handlePushToTalkContextMenu = (event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			ContextMenuCommands.openFromEvent(event, (props) => (
				<LazyVoiceAudioSettingsMenu
					inputDevices={inputDevices}
					outputDevices={outputDevices}
					onClose={props.onClose}
					data-flx="app.user-area.handle-push-to-talk-context-menu.voice-audio-settings-menu"
				/>
			));
		};
		const handleSpeakerContextMenu = (event: React.MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();
			ContextMenuCommands.openFromEvent(event, (props) => (
				<LazyVoiceAudioSettingsMenu
					inputDevices={inputDevices}
					outputDevices={outputDevices}
					onClose={props.onClose}
					data-flx="app.user-area.handle-speaker-context-menu.voice-audio-settings-menu"
				/>
			));
		};
		const privacySetupPending = UserSettings.isPrivacySetupPending();
		const settingsLabel = privacySetupPending
			? i18n._(USER_SETTINGS_PRIVACY_REVIEW_NEEDED_DESCRIPTOR)
			: i18n._(USER_SETTINGS_LABEL_DESCRIPTOR);
		const storeConnectedChannelId = VoiceRuntime.channelId;
		const hasVoiceConnection =
			!MobileLayout.enabled && !!storeConnectedChannelId && !StageStartDraft.hidesConnection(storeConnectedChannelId);
		const [endedStageSlot, setEndedStageSlot] = useState(false);
		if (hasVoiceConnection) {
			lastStageRef.current =
				storeConnectedChannelId && isStageChannelId(storeConnectedChannelId) ? storeConnectedChannelId : null;
			if (endedStageSlot) setEndedStageSlot(false);
		} else if (lastStageRef.current) {
			const endedChannelId = lastStageRef.current;
			lastStageRef.current = null;
			if (StageChannels.hasEnded(endedChannelId) && voiceConnectionHeightRef.current) setEndedStageSlot(true);
		}
		useClearedOnInput(endedStageSlot, () => setEndedStageSlot(false));
		const panelShown = hasVoiceConnection || endedStageSlot;
		useEffect(() => {
			const root = document.documentElement;
			const clearHeight = () => {
				voiceConnectionHeightRef.current = null;
				root.style.removeProperty(VOICE_CONNECTION_HEIGHT_VARIABLE);
			};
			if (!panelShown) {
				clearHeight();
				reportSkeletonVoicePresence(false, 0);
				return;
			}
			const element = voiceConnectionRef.current;
			if (!element || typeof ResizeObserver === 'undefined') {
				clearHeight();
				reportSkeletonVoicePresence(false, 0);
				return;
			}
			let pendingHeight: number | null = null;
			const applyHeight = (height: number) => {
				const roundedHeight = Math.round(height);
				if (roundedHeight > 0) {
					if (voiceConnectionHeightRef.current !== roundedHeight) {
						voiceConnectionHeightRef.current = roundedHeight;
						root.style.setProperty(VOICE_CONNECTION_HEIGHT_VARIABLE, `${roundedHeight}px`);
						reportSkeletonVoicePresence(true, roundedHeight);
					}
				} else {
					clearHeight();
				}
			};
			const flushHeight = () => {
				voiceConnectionHeightFrameRef.current = null;
				if (pendingHeight === null) return;
				applyHeight(pendingHeight);
				pendingHeight = null;
			};
			const scheduleHeight = (height: number) => {
				pendingHeight = height;
				if (voiceConnectionHeightFrameRef.current !== null) return;
				voiceConnectionHeightFrameRef.current = window.requestAnimationFrame(flushHeight);
			};
			const observer = new ResizeObserver((entries) => {
				const entry = entries[0];
				if (!entry) return;
				scheduleHeight(getResizeObserverEntryBlockSize(entry));
			});
			observer.observe(element);
			return () => {
				observer.disconnect();
				if (voiceConnectionHeightFrameRef.current !== null) {
					window.cancelAnimationFrame(voiceConnectionHeightFrameRef.current);
					voiceConnectionHeightFrameRef.current = null;
				}
				clearHeight();
			};
		}, [panelShown]);
		const wrapperClassName = styles.userAreaInnerWrapper;
		const isPushToTalkEnabled = Keybind.isPushToTalkEnabled();
		const isPushToTalkRequired = Keybind.isPushToTalkRequired();
		const isPushToTalkOn = isPushToTalkEnabled || isPushToTalkRequired;
		const hasPushToTalkKeybind = Keybind.hasPushToTalkKeybind();
		const handleTogglePushToTalk = () => {
			if (isPushToTalkRequired) return;
			if (isPushToTalkEnabled) {
				Keybind.setTransmitMode('voice_activity');
			} else {
				Keybind.setTransmitMode('voice_push_to_talk');
			}
			VoiceRuntime.engine?.handlePushToTalkModeChange();
		};
		const pushToTalkLabel = (() => {
			if (isPushToTalkRequired) {
				return hasPushToTalkKeybind
					? getPushToTalkHoldLabel(i18n, PUSH_TO_TALK_REQUIRED_DESCRIPTOR)
					: i18n._(PUSH_TO_TALK_REQUIRED_NO_KEY_DESCRIPTOR);
			}
			if (isPushToTalkEnabled) {
				return hasPushToTalkKeybind
					? getPushToTalkHoldLabel(i18n, PUSH_TO_TALK_ON_DESCRIPTOR)
					: i18n._(PUSH_TO_TALK_ON_NO_KEY_DESCRIPTOR);
			}
			return i18n._(TURN_ON_PUSH_TO_TALK_DESCRIPTOR);
		})();
		const speakerLabel = (() => {
			if (isGuildDeafened) return getVoiceDeafenedByModeratorsStatusLabel(i18n, true);
			if (isDeafened) return i18n._(VOICE_UNDEAFEN_SELF_DESCRIPTOR);
			return i18n._(VOICE_DEAFEN_SELF_DESCRIPTOR);
		})();
		const displayName = NicknameUtils.getNickname(user, null);
		return (
			<section
				className={wrapperClassName}
				aria-label={i18n._(USER_CONTROLS_DESCRIPTOR)}
				data-jump-section="user-area"
				data-flx="app.user-area.user-area-inner.section"
			>
				{panelShown && (
					<div ref={voiceConnectionRef} data-flx="app.user-area.user-area-inner.div">
						{hasVoiceConnection ? (
							<div
								className={styles.voiceConnectionWrapper}
								data-flx="app.user-area.user-area-inner.voice-connection-wrapper"
							>
								<VoiceConnectionStatus data-flx="app.user-area.user-area-inner.voice-connection-status" />
							</div>
						) : (
							<div
								className={clsx(styles.voiceConnectionWrapper, styles.stageEndedSlot)}
								style={{height: `${voiceConnectionHeightRef.current ?? 0}px`}}
								data-flx="app.user-area.user-area-inner.stage-ended-slot"
							>
								<p className={styles.stageEndedText} data-flx="app.user-area.user-area-inner.stage-ended-text">
									{i18n._(STAGE_ENDED_DESCRIPTOR)}
								</p>
							</div>
						)}
					</div>
				)}
				{isStudioMixerUiVisible() && getStudioApi() != null && (
					<DiscordModeButton data-flx="app.user-area.user-area-inner.discord-mode-button" />
				)}
				<div className={styles.userAreaContainer} data-flx="app.user-area.user-area-inner.user-area-container">
					<Popout
						data-flx="app.user-area.user-area-inner.popout"
						{...openProps}
						render={() => <UserAreaPopout data-flx="app.user-area.user-area-inner.user-area-popout" />}
						containerClass={styles.popoutContainer}
						position="top"
						offsetMainAxis={12}
					>
						<FocusRingWrapper focusRingOffset={-2} data-flx="app.user-area.user-area-inner.focus-ring-wrapper">
							<div
								className={clsx(styles.userInfo, isOpen && styles.active)}
								role="button"
								aria-label={i18n._(OPEN_USER_MENU_FOR_DESCRIPTOR, {displayName})}
								aria-haspopup="dialog"
								aria-expanded={isOpen}
								tabIndex={0}
								data-jump-section-entry="true"
								data-flx="app.user-area.user-area-inner.user-info"
							>
								<StatusAwareAvatar
									user={user}
									size={32}
									status={NetworkReachability.online ? undefined : StatusTypes.OFFLINE}
									data-flx="app.user-area.user-area-inner.status-aware-avatar"
								/>
								<div className={styles.userInfoText} data-flx="app.user-area.user-area-inner.user-info-text">
									<div className={styles.userName} data-flx="app.user-area.user-area-inner.user-name">
										{displayName}
									</div>
									<div className={styles.userStatus} data-flx="app.user-area.user-area-inner.user-status">
										<div
											className={clsx(styles.hoverRoll, isOpen && styles.forceHover)}
											data-flx="app.user-area.user-area-inner.hover-roll"
										>
											<div className={styles.hovered} data-flx="app.user-area.user-area-inner.hovered">
												{NicknameUtils.formatTagForStreamerMode(user.tag)}
											</div>
											<div className={styles.defaultState} data-flx="app.user-area.user-area-inner.default-state">
												{customStatus ? (
													<CustomStatusDisplay
														customStatus={customStatus}
														className={styles.userCustomStatus}
														showTooltip
														constrained
														animateOnParentHover
														data-flx="app.user-area.user-area-inner.user-custom-status"
													/>
												) : (
													<span
														className={styles.userStatusLabel}
														data-flx="app.user-area.user-area-inner.user-status-label"
													>
														{getStatusTypeLabel(i18n, status)}
													</span>
												)}
											</div>
										</div>
									</div>
								</div>
							</div>
						</FocusRingWrapper>
					</Popout>
					<div className={styles.controlsContainer} data-flx="app.user-area.user-area-inner.controls-container">
						<Tooltip
							text={() => (
								<TooltipWithKeybind
									label={pushToTalkLabel}
									action={isPushToTalkRequired ? undefined : 'voice_toggle_vad'}
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip"
						>
							<FocusRing
								offset={-2}
								enabled={!isPushToTalkRequired}
								focusTarget={pushToTalkButtonRef}
								ringTarget={pushToTalkRingRef}
								data-flx="app.user-area.user-area-inner.focus-ring"
							>
								<div ref={pushToTalkRingRef} data-flx="app.user-area.user-area-inner.div--2">
									<button
										ref={pushToTalkButtonRef}
										type="button"
										aria-label={pushToTalkLabel}
										aria-pressed={isPushToTalkOn}
										className={clsx(
											styles.controlButton,
											isPushToTalkOn && styles.pushToTalkActive,
											isPushToTalkRequired && styles.disabled,
											pushToTalkContextMenuOpen && styles.contextMenuHover,
										)}
										onClick={isPushToTalkRequired ? undefined : handleTogglePushToTalk}
										onContextMenu={handlePushToTalkContextMenu}
										disabled={isPushToTalkRequired}
										data-flx="app.user-area.user-area-inner.control-button.push-to-talk"
									>
										<HandTapIcon
											weight={isPushToTalkOn ? 'fill' : 'regular'}
											className={styles.controlIcon}
											data-flx="app.user-area.user-area-inner.control-icon.push-to-talk"
										/>
									</button>
								</div>
							</FocusRing>
						</Tooltip>
						<Tooltip
							text={() => (
								<TooltipWithKeybind
									label={speakerLabel}
									action={isGuildDeafened ? undefined : 'voice_toggle_deafen'}
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind--2"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip--2"
						>
							<FocusRing
								offset={-2}
								enabled={!isGuildDeafened}
								focusTarget={speakerButtonRef}
								ringTarget={speakerRingRef}
								data-flx="app.user-area.user-area-inner.focus-ring--2"
							>
								<div ref={speakerRingRef} data-flx="app.user-area.user-area-inner.div--3">
									<button
										ref={speakerButtonRef}
										type="button"
										aria-label={speakerLabel}
										className={clsx(
											styles.controlButton,
											(isDeafened || isGuildDeafened) && styles.active,
											isGuildDeafened && styles.disabled,
											speakerContextMenuOpen && styles.contextMenuHover,
										)}
										onClick={isGuildDeafened ? undefined : () => VoiceStateCommands.toggleSelfDeaf(null)}
										onContextMenu={handleSpeakerContextMenu}
										disabled={isGuildDeafened}
										data-flx="app.user-area.user-area-inner.control-button.deafen"
									>
										{isDeafened || isGuildDeafened ? (
											<SpeakerSlashIcon
												className={styles.controlIcon}
												data-flx="app.user-area.user-area-inner.control-icon--3"
											/>
										) : (
											<SpeakerHighIcon
												className={styles.controlIcon}
												data-flx="app.user-area.user-area-inner.control-icon--4"
											/>
										)}
									</button>
								</div>
							</FocusRing>
						</Tooltip>
						{getStudioApi() != null && (
							<Tooltip
							text={() => (
								<TooltipWithKeybind
									label="ミキサー"
									action="studio_toggle_mixer"
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind.mixer"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip.mixer"
						>
								<FocusRing offset={-2} data-flx="app.user-area.user-area-inner.focus-ring.mixer">
									<StudioMixerButton
										className={styles.controlButton}
										activeClassName={styles.active}
										iconClassName={styles.controlIcon}
										data-flx="app.user-area.user-area-inner.studio-mixer-button"
									/>
								</FocusRing>
							</Tooltip>
						)}
						<Tooltip
							text={() => (
								<TooltipWithKeybind
									label={settingsLabel}
									action="system_toggle_settings"
									data-flx="app.user-area.user-area-inner.tooltip-with-keybind--3"
								/>
							)}
							data-flx="app.user-area.user-area-inner.tooltip--3"
						>
							<FocusRing offset={-2} data-flx="app.user-area.user-area-inner.focus-ring--3">
								<button
									ref={settingsButtonRef}
									type="button"
									aria-label={settingsLabel}
									className={clsx(styles.controlButton, settingsContextMenuOpen && styles.contextMenuHover)}
									onClick={openUserSettingsModal}
									onContextMenu={(event) => {
										event.preventDefault();
										event.stopPropagation();
										ContextMenuCommands.openFromEvent(event, (props) => (
											<SettingsContextMenu
												onClose={props.onClose}
												data-flx="app.user-area.user-area-inner.settings-context-menu"
											/>
										));
									}}
									data-flx="app.user-area.user-area-inner.control-button.settings-click"
								>
									<GearIcon
										className={clsx(styles.controlIcon, privacySetupPending && styles.controlIconWithDot)}
										data-flx="app.user-area.user-area-inner.control-icon--5"
									/>
									{privacySetupPending && (
										<NotificationDot
											className={styles.controlDot}
											data-flx="app.user-area.user-area-inner.privacy-review-dot"
										/>
									)}
								</button>
							</FocusRing>
						</Tooltip>
					</div>
				</div>
			<StudioMixerHost data-flx="app.user-area.user-area-inner.studio-mixer-host" />
			<DiscordModeHost data-flx="app.user-area.user-area-inner.discord-mode-host" />
			</section>
		);
	},
);
export const UserArea = observer(function UserArea({user}: {user: User}) {
	const connectedGuildId = VoiceRuntime.guildId;
	const draftHidden = StageStartDraft.hidesConnection(VoiceRuntime.channelId);
	const voiceState = draftHidden ? null : VoiceRuntime.getVoiceState(connectedGuildId);
	const localSelfDeaf = LocalVoiceState.getSelfDeaf();
	const isMobile = MobileLayout.isMobileLayout();
	if (isMobile) {
		return null;
	}
	const isGuildDeafened = voiceState?.deaf ?? false;
	return (
		<UserAreaInner
			user={user}
			isDeafened={localSelfDeaf || isGuildDeafened}
			isGuildDeafened={isGuildDeafened}
			data-flx="app.user-area.user-area-inner"
		/>
	);
});
