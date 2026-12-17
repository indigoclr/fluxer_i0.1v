// SPDX-License-Identifier: AGPL-3.0-or-later

import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import {Button} from '@app/features/ui/button/Button';
import {AudioLevelMeter} from '@app/features/user/components/modals/tabs/components/AudioLevelMeter';
import styles from '@app/features/user/components/modals/tabs/components/MicTestSection.module.css';
import type {MicTestSettings} from '@app/features/user/components/modals/tabs/hooks/useMicTest';
import {useMicTest} from '@app/features/user/components/modals/tabs/hooks/useMicTest';
import {micTestUnavailableWording} from '@app/features/user/components/modals/tabs/hooks/MicTestUnavailableReason';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {PlayIcon, StopIcon} from '@phosphor-icons/react';
import {VOICE_SEND_GATE} from '@app/features/voice/studio/StudioSendPolicy';
import {observer} from 'mobx-react-lite';
import type React from 'react';

const START_MIC_TEST_DESCRIPTOR = msg({message: 'Start mic test'});
const STOP_MIC_TEST_DESCRIPTOR = msg({message: 'Stop mic test'});
const MIC_TEST_RETURN_DELAY_DESCRIPTOR = msg({
	message:
		'Mic test return delay: currently {delayMs} ms (intentional monitor delay; capture/engine/output path latency is added on top)',
});

interface MicTestSectionProps {
	settings: MicTestSettings;
}

export const MicTestSection: React.FC<MicTestSectionProps> = observer(({settings}) => {
	const {i18n} = useLingui();
	const {
		isTesting,
		isStarting,
		sendUnavailable,
		unavailableReason,
		gateWarning,
		level,
		monitorDelayMs,
		start,
		stop,
	} = useMicTest(settings);
	return (
		<div className={styles.bar} data-active={isTesting ? 'true' : 'false'} data-flx="user.mic-test-section.bar">
			<div className={styles.meter} data-flx="user.mic-test-section.meter">
				<AudioLevelMeter level={isTesting ? level : 0} data-flx="user.mic-test-section.audio-level-meter" />
			</div>

			{/* One fixed line, text swapped only (no layout
			    flicker): unavailable > known-closed gate warning
			    while the return is audible > delay note. */}
			<p className={styles.delayNote} data-flx="user.mic-test-section.delay-note">
				{sendUnavailable
					? micTestUnavailableWording(
							unavailableReason ??
								(VOICE_SEND_GATE <= 0
									? 'mic-test-standard-input-unavailable'
									: null),
						)
					: isTesting && gateWarning != null
						? gateWarning
						: i18n._(MIC_TEST_RETURN_DELAY_DESCRIPTOR, {delayMs: monitorDelayMs})}
			</p>

			<Button
				variant={isTesting || isStarting ? 'secondary' : 'primary'}
				className={styles.actionButton}
				onClick={isTesting || isStarting ? stop : start}
				submitting={isStarting}
				square={true}
				icon={
					isTesting || isStarting ? (
						<StopIcon size={remFromPx(16)} weight="fill" data-flx="user.mic-test-section.stop-icon" />
					) : (
						<PlayIcon size={remFromPx(16)} weight="fill" data-flx="user.mic-test-section.start-icon" />
					)
				}
				aria-label={i18n._(isTesting || isStarting ? STOP_MIC_TEST_DESCRIPTOR : START_MIC_TEST_DESCRIPTOR)}
				data-flx="user.mic-test-section.action-button"
			/>
		</div>
	);
});
