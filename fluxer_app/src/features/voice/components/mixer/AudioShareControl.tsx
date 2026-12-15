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
	AUDIO_SHARE_RENDER_LOOPBACK_REASON,
	isAudioShareOutputShareable,
	audioShareCandidateLabel,
	audioShareOutputCandidates,
	maxChannelPairStartForPlatform,
	audioShareOutputValue,
	parseAudioShareOutput,
	toAudioShareOutputSelection,
	type AudioShareOutputCandidate,
	type AudioShareOutputSelection,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {isIoDetectErrorResponse} from '@app/features/voice/components/mixer/MasterIoDetect';
import {getNativePlatformSync} from '@app/features/ui/utils/NativeUtils';
import {enumerateShareInputs} from '@app/features/voice/studio/ShareInputsEnumeration';
import {useEffect, useState} from 'react';

export type {AudioShareOutputCandidate, AudioShareOutputSelection};

/**
 * Designated-output candidates (app output / IF loopback
 * pair only; output-device loopback is never offered), enumerated through the same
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
 * render-loopback designation stays visible with the reason it
 * cannot be shared and counts as undesignated until reselected.
 */
export function AudioShareOutputSelect({
	designatedRaw,
	candidates,
	disabled = false,
	className,
	dataFlxPrefix,
	onSelect,
}: AudioShareOutputSelectProps) {
	const designated = parseAudioShareOutput(designatedRaw);
	const designatedValue = audioShareOutputValue(designated);
	const list = candidates ?? [];
	const designatedInList = list.some(
		(candidate) => audioShareOutputValue(candidate) === designatedValue,
	);
	return (
		<select
			className={className}
			aria-label="音声共有アウトプット（共有する音声）"
			title="音声共有アウトプット: 共有する音声（アプリ出力／IFループバック入力ペアのみ。出力デバイス直接共有は自再生音を分離できないため不可）。直接共有経路で送り、画面・システム音声とは二重にしません。再生アウトプット（標準出力）とは別の指定です"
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
					{isAudioShareOutputShareable(designated)
						? `${designated.name}${
								designated.group === 'capture' && (designated.channelPairStart ?? 0) > 0
									? `（Ch ${(designated.channelPairStart ?? 0) + 1}-${(designated.channelPairStart ?? 0) + 2}）`
									: ''
							}（一覧に未検出）`
						: `${designated.name}（共有不可・未指定扱い: ${AUDIO_SHARE_RENDER_LOOPBACK_REASON}）`}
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
								{audioShareCandidateLabel(candidate)}
							</option>
						))}
				</optgroup>
			))}
		</select>
	);
}
