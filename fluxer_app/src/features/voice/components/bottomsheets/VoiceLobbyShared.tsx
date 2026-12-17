// SPDX-License-Identifier: AGPL-3.0-or-later

import {SETTINGS_DESCRIPTOR} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {
	DeafenIcon,
	MicrophoneOffIcon,
	MicrophoneOnIcon,
	SettingsIcon,
	UndeafenIcon,
} from '@app/features/ui/action_menu/ContextMenuIcons';
import styles from '@app/features/voice/components/bottomsheets/VoiceLobbyShared.module.css';
import {getOpenVoiceVideoSettingsLabel} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {useLingui} from '@lingui/react/macro';
import {clsx} from 'clsx';

interface VoiceLobbyControlsProps {
	'data-flx': string;
	muteButtonDataFlx: string;
	isConnected: boolean;
	isMuted: boolean;
	isDeafened: boolean;
	micLocked?: boolean;
	deafenLocked?: boolean;
	muteLabel: string;
	muteAriaLabel?: string;
	deafenLabel: string;
	deafenAriaLabel?: string;
	onToggleMute: () => void;
	onToggleDeafen: () => void;
	onOpenVoiceSettings: () => void;
}

export function VoiceLobbyControls({
	'data-flx': dataFlx,
	muteButtonDataFlx,
	isConnected,
	isMuted,
	isDeafened,
	micLocked,
	deafenLocked,
	muteLabel,
	muteAriaLabel,
	deafenLabel,
	deafenAriaLabel,
	onToggleMute,
	onToggleDeafen,
	onOpenVoiceSettings,
}: VoiceLobbyControlsProps) {
	const {i18n} = useLingui();
	return (
		<div className={styles.actionButtons} data-flx={`${dataFlx}.action-buttons`}>
			<button
				type="button"
				className={styles.actionButton}
				onClick={micLocked ? undefined : onToggleMute}
				disabled={micLocked}
				aria-label={muteAriaLabel}
				aria-pressed={isMuted}
				data-flx={muteButtonDataFlx}
			>
				<div
					className={clsx(styles.iconContainer, isMuted ? styles.iconContainerDanger : styles.iconContainerBrand)}
					data-flx={`${dataFlx}.icon-container`}
				>
					{isMuted ? (
						<MicrophoneOffIcon className={styles.actionIcon} size={24} data-flx={`${dataFlx}.action-icon`} />
					) : (
						<MicrophoneOnIcon className={styles.actionIcon} size={24} data-flx={`${dataFlx}.action-icon--2`} />
					)}
				</div>
				<span className={styles.actionText} data-flx={`${dataFlx}.action-text`}>
					{muteLabel}
				</span>
			</button>
			<button
				type="button"
				className={styles.actionButton}
				onClick={deafenLocked ? undefined : onToggleDeafen}
				disabled={deafenLocked}
				aria-label={deafenAriaLabel}
				aria-pressed={isDeafened}
				data-flx={`${dataFlx}.action-button.toggle-deafen`}
			>
				<div
					className={clsx(styles.iconContainer, isDeafened ? styles.iconContainerDanger : styles.iconContainerTertiary)}
					data-flx={`${dataFlx}.icon-container--2`}
				>
					{isDeafened ? (
						<DeafenIcon
							className={styles.actionIconSecondary}
							size={24}
							data-flx={`${dataFlx}.action-icon-secondary`}
						/>
					) : (
						<UndeafenIcon
							className={styles.actionIconSecondary}
							size={24}
							data-flx={`${dataFlx}.action-icon-secondary--2`}
						/>
					)}
				</div>
				<span className={styles.actionText} data-flx={`${dataFlx}.action-text--2`}>
					{deafenLabel}
				</span>
			</button>
			<button
				type="button"
				className={styles.actionButton}
				onClick={onOpenVoiceSettings}
				aria-label={getOpenVoiceVideoSettingsLabel(i18n)}
				data-flx={`${dataFlx}.action-button.open-voice-settings`}
			>
				<div
					className={clsx(styles.iconContainer, styles.iconContainerTertiary)}
					data-flx={`${dataFlx}.icon-container--4`}
				>
					<SettingsIcon
						className={styles.actionIconSecondary}
						size={24}
						data-flx={`${dataFlx}.action-icon-secondary--4`}
					/>
				</div>
				<span className={styles.actionText} data-flx={`${dataFlx}.action-text--4`}>
					{i18n._(SETTINGS_DESCRIPTOR)}
				</span>
			</button>
		</div>
	);
}

interface VoiceLobbyConnectionStatsProps {
	'data-flx': string;
	title: string;
	subtitle: string;
}

/**
 * Short connection state only (04 ruling 2026-12-18 01:57
 * JST ruling 1): ping / packet loss / jitter / endpoint /
 * connection id rows are abolished here; connection details
 * live in 音声デバッグ (接続詳細 section).
 */
export function VoiceLobbyConnectionStats({
	'data-flx': dataFlx,
	title,
	subtitle,
}: VoiceLobbyConnectionStatsProps) {
	return (
		<div className={styles.connectionInfo} data-flx={`${dataFlx}.connection-info`}>
			<div className={styles.connectionHeader} data-flx={`${dataFlx}.connection-header`}>
				<div className={styles.connectionStatusInfo} data-flx={`${dataFlx}.connection-status-info`}>
					<div className={styles.connectionTitle} data-flx={`${dataFlx}.connection-title`}>
						{title}
					</div>
					<div className={styles.connectionSubtitle} data-flx={`${dataFlx}.connection-subtitle`}>
						{subtitle}
					</div>
				</div>
				<div className={styles.connectionStatusDot} aria-hidden="true" data-flx={`${dataFlx}.connection-status-dot`} />
			</div>
		</div>
	);
}
