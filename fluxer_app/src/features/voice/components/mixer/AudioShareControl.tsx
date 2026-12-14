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
	audioShareCandidateLabel,
	audioShareOutputCandidates,
	audioShareOutputValue,
	parseAudioShareOutput,
	toAudioShareOutputSelection,
	type AudioShareOutputCandidate,
	type AudioShareOutputSelection,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {isIoDetectErrorResponse} from '@app/features/voice/components/mixer/MasterIoDetect';
import {useEffect, useState} from 'react';

export type {AudioShareOutputCandidate, AudioShareOutputSelection};

/**
 * Designated-output candidates (output device loopback / app
 * output / IF loopback pair), enumerated through the same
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
		const api = (window as unknown as {fluxerStudio?: {listShareInputs?: () => Promise<unknown>}})
			.fluxerStudio;
		if (api == null || typeof api.listShareInputs !== 'function') {
			// Retain the previous enumeration: a missing bridge on a
			// re-open must not wipe a working candidate list.
			setCandidates((previous) => previous ?? []);
			return;
		}
		void api
			.listShareInputs()
			.then((raw) => {
				if (cancelled) return;
				const next = audioShareOutputCandidates(raw);
				// IO-detect failure (error response, empty payload)
				// retains the previous candidates instead of
				// replacing them with an empty list.
				if (isIoDetectErrorResponse(raw, next.length)) {
					setCandidates((previous) => previous ?? []);
					return;
				}
				setCandidates(next);
			})
			.catch(() => {
				if (!cancelled) setCandidates((previous) => previous ?? []);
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
 * instead of silently clearing the shared state.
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
			aria-label="共有する音声（アプリ出力／アウトプット）"
			title="共有する音声（アプリ出力／出力デバイス／IFループバック入力）。直接共有経路で送り、画面・システム音声とは二重にしません"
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
				{candidates == null ? '…' : 'アウトプット未指定'}
			</option>
			{designated != null && !designatedInList && (
				<option value={designatedValue} data-flx={`${dataFlxPrefix}.audio-share-output-option`}>
					{designated.name}
					{designated.group === 'capture' && (designated.channelPairStart ?? 0) > 0
						? `（Ch ${(designated.channelPairStart ?? 0) + 1}-${(designated.channelPairStart ?? 0) + 2}）`
						: ''}
					（一覧に未検出）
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
