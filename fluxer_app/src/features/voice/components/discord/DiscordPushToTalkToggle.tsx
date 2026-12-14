// SPDX-License-Identifier: AGPL-3.0-or-later

import Keybind from '@app/features/input/state/InputKeybind';
import {formatKeyCombo} from '@app/features/input/utils/KeybindUtils';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import styles from '@app/features/voice/components/discord/DiscordPushToTalkToggle.module.css';
import {reportPushToTalkGateToStudio} from '@app/features/voice/engine/VoiceAudioControls';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import {useLingui} from '@lingui/react/macro';
import {HandTapIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';

/**
 * Discord-side push-to-talk toggle. This is the same shared state as
 * the Fluxer user-area button and the voice settings switch
 * (Keybind.transmitMode): toggling here reflects there and vice
 * versa, and the post-master PTT gate covers Discord sending.
 */
export const DiscordPushToTalkToggle = observer(
	({variant}: {variant: 'user-panel' | 'call-control'}) => {
		const {i18n} = useLingui();
		const required = Keybind.isPushToTalkRequired();
		const enabled = Keybind.isPushToTalkEnabled();
		const on = enabled || required;
		const held = on && Keybind.pushToTalkHeld;
		const combo = Keybind.getByAction('voice_push_to_talk').combo;
		const keyName = combo.key || combo.code ? formatKeyCombo(i18n, combo) : null;
		const holdHint = keyName ? `・${keyName}を押している間だけ送信` : '・キー未割り当て';
		const label = required
			? `プッシュトゥトーク: オン（必須）${keyName ? holdHint : ''}`
			: on
				? `プッシュトゥトーク: オン${holdHint}（クリックでオフ）`
				: 'プッシュトゥトーク: オフ（クリックでオン）';
		const toggle = () => {
			if (required) return;
			Keybind.setTransmitMode(enabled ? 'voice_activity' : 'voice_push_to_talk');
			// Reconciles the Fluxer mic and reports the post-master
			// gate, so Discord sending follows immediately.
			VoiceRuntime.engine?.handlePushToTalkModeChange();
			reportPushToTalkGateToStudio();
		};
		return (
			<Tooltip text={label} data-flx={`discord.mode.ptt-${variant}-tooltip`}>
				<button
					type="button"
					className={clsx(
						variant === 'call-control' ? styles.callControl : styles.userPanelButton,
						on && styles.active,
						held && styles.held,
					)}
					aria-label={held ? `${label}・送信中` : label}
					aria-pressed={on}
					disabled={required}
					onClick={toggle}
					data-flx={`discord.mode.ptt-${variant}`}
				>
					<HandTapIcon weight={on ? 'fill' : 'bold'} className={styles.icon} aria-hidden="true" />
					{variant === 'user-panel' ? <span className={styles.text}>PTT</span> : null}
				</button>
			</Tooltip>
		);
	},
);
