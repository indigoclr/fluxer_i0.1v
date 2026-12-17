// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared audio-share controls for the mixer header and the
 * screen-share picker Studio tab.
 *
 * Audio share is executed from screen share: the designated
 * output is shared as a screen share with no video. Both
 * surfaces edit the same profile fields
 * (`settings.audioShareEnabled` + `settings.audioShareOutput`),
 * so starting, stopping or re-designating in one surface is the
 * same state in the other; neither surface keeps its own copy.
 */

import {
	AUDIO_SHARE_OUTPUT_GROUPS,
	audioShareOutputShareability,
	audioShareCandidateLabel,
	audioShareOutputCandidates,
	maxChannelPairStartForPlatform,
	audioShareOutputValue,
	parseAudioShareOutput,
	toAudioShareOutputSelection,
	type AudioShareOutputCandidate,
	type AudioShareOutputSelection,
	type AudioShareShareabilityContext,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {isIoDetectErrorResponse} from '@app/features/voice/components/mixer/MasterIoDetect';
import {getNativePlatformSync} from '@app/features/ui/utils/NativeUtils';
import {enumerateShareInputs} from '@app/features/voice/studio/ShareInputsEnumeration';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {studioPlaybackRouteForOutputDeviceId} from '@app/features/voice/engine/StudioVoiceGate';
import {autorun} from 'mobx';
import {useEffect, useMemo, useState} from 'react';

export type {AudioShareOutputCandidate, AudioShareOutputSelection};

/**
 * Designated-output candidates (app output / IF loopback
 * pair / output device), enumerated through the same
 * listShareInputs API as the strip I/O selectors. Null while
 * loading; empty when the bridge or enumeration is unavailable.
 * Enumeration only runs while `enabled` (picker Studio tab open /
 * mixer mounted), never in the background.
 */
export function useAudioShareOutputCandidates(
	enabled: boolean,
): Array<AudioShareOutputCandidate> | null {
	const [candidates, setCandidates] = useState<Array<AudioShareOutputCandidate> | null>(null);
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		// Enumeration is owned by ShareInputsEnumeration
		// (single-flight shared with the strip selectors and mic
		// sync). This surface never displays the enumeration
		// error itself — the mixer Master I/O detect line is the
		// one display owner — it only retains previous candidates.
		void enumerateShareInputs().then(({raw}) => {
			if (cancelled) return;
			const next = audioShareOutputCandidates(raw, maxChannelPairStartForPlatform(getNativePlatformSync()));
			// IO-detect failure (error response, empty payload)
			// retains the previous candidates instead of
			// replacing them with an empty list.
			if (isIoDetectErrorResponse(raw, next.length)) {
				setCandidates((previous) => previous ?? []);
				return;
			}
			setCandidates(next);
		});
		return () => {
			cancelled = true;
		};
	}, [enabled]);
	return candidates;
}

/**
 * Current proof context for output-device shareability: the
 * playback route from the single standard output setting
 * (VoiceSettings.outputDeviceId; 'default' = default route,
 * anything else = explicit device whose WASAPI identity cannot
 * be proven from the renderer) plus the current candidates.
 * Re-renders the caller when the playback route changes, so a
 * live output-device share stops reading as shareable the
 * moment playback leaves the default route.
 */
export function useAudioShareShareabilityContext(
	candidates: Array<AudioShareOutputCandidate> | null,
): AudioShareShareabilityContext {
	const [playbackRoute, setPlaybackRoute] = useState<'default' | 'explicit'>(
		studioPlaybackRouteForOutputDeviceId(VoiceSettings.outputDeviceId),
	);
	useEffect(
		() =>
			autorun(() => {
				setPlaybackRoute(studioPlaybackRouteForOutputDeviceId(VoiceSettings.outputDeviceId));
			}),
		[],
	);
	return useMemo(() => ({playbackRoute, candidates}), [playbackRoute, candidates]);
}

interface AudioShareOutputSelectProps {
	/** Saved designation (`settings.audioShareOutput`, unparsed). */
	designatedRaw: unknown;
	candidates: Array<AudioShareOutputCandidate> | null;
	disabled?: boolean;
	className?: string;
	dataFlxPrefix: string;
	onSelect: (selection: AudioShareOutputSelection | null) => void;
}

/**
 * The one designated-output selector. A saved designation that
 * enumeration no longer finds stays visible as （一覧に未検出）
 * instead of silently clearing the shared state. A saved
 * output-device designation stays visible; when separation
 * from own playback is not proven it carries the explicit
 * reason and counts as undesignated until the condition holds.
 */
export function AudioShareOutputSelect({
	designatedRaw,
	candidates,
	disabled = false,
	className,
	dataFlxPrefix,
	onSelect,
}: AudioShareOutputSelectProps) {
	const shareabilityContext = useAudioShareShareabilityContext(candidates);
	const designated = parseAudioShareOutput(designatedRaw);
	const designatedShareability = audioShareOutputShareability(designated, shareabilityContext);
	const designatedValue = audioShareOutputValue(designated);
	const list = candidates ?? [];
	const designatedInList = list.some(
		(candidate) => audioShareOutputValue(candidate) === designatedValue,
	);
	return (
		<select
			className={className}
			aria-label="音声共有アウトプット（共有する音声）"
			title="音声共有アウトプット: 共有する音声（アプリ出力／IFループバック入力ペア／出力デバイス）。出力デバイスは再生先が既定経路で既定出力でない場合だけ共有でき、自再生音と分けられない場合は理由を表示して止めます。直接共有経路で送り、画面・システム音声とは二重にしません。再生アウトプット（標準出力）とは別の指定です"
			value={designatedValue}
			disabled={disabled || candidates == null}
			onChange={(event) => {
				const chosen = list.find(
					(candidate) => audioShareOutputValue(candidate) === event.target.value,
				);
				if (chosen == null) {
				onSelect(null);
				return;
			}
			// The candidate value carries its IF pair, so the
			// selection persists exactly the pair the user picked.
			onSelect(toAudioShareOutputSelection(chosen));
			}}
			data-flx={`${dataFlxPrefix}.audio-share-output`}
		>
			<option value="" data-flx={`${dataFlxPrefix}.audio-share-output-option`}>
				{candidates == null ? '…' : '音声共有未指定'}
			</option>
			{designated != null && !designatedInList && (
				<option value={designatedValue} data-flx={`${dataFlxPrefix}.audio-share-output-option`}>
					{designatedShareability.shareable
						? `${designated.name}${
								designated.group === 'capture' && (designated.channelPairStart ?? 0) > 0
									? `（Ch ${(designated.channelPairStart ?? 0) + 1}-${(designated.channelPairStart ?? 0) + 2}）`
									: ''
							}（一覧に未検出）`
						: `${designated.name}（共有不可・未指定扱い: ${designatedShareability.reason}）`}
				</option>
			)}
			{AUDIO_SHARE_OUTPUT_GROUPS.map(([group, label]) => (
				<optgroup key={group} label={label} data-flx={`${dataFlxPrefix}.audio-share-output-group`}>
					{list
						.filter((candidate) => candidate.group === group)
						.map((candidate) => (
							<option
								key={audioShareOutputValue(candidate)}
								value={audioShareOutputValue(candidate)}
								data-flx={`${dataFlxPrefix}.audio-share-output-option`}
							>
								{audioShareCandidateLabel(candidate, shareabilityContext)}
							</option>
						))}
				</optgroup>
			))}
		</select>
	);
}
