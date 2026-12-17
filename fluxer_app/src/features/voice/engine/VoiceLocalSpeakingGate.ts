// SPDX-License-Identifier: AGPL-3.0-or-later

interface LocalSpeakingSuppressionInput {
	selfDeaf: boolean;
	effectiveSelfMute: boolean;
	hasMicrophonePublication: boolean;
	microphonePublicationMuted: boolean;
}

/** Named suppression reason (debug evidence), or null when
 * the local green may follow send evidence. Call mute and
 * PTT ride effectiveSelfMute, so suppression extinguishes
 * immediately even before the next post-send report lands
 * silent; mixer mute / fader / input volume are NOT here —
 * they extinguish through the post-send PCM itself. */
export function localSpeakingSuppressionReason(
	input: LocalSpeakingSuppressionInput,
): string | null {
	if (input.selfDeaf) return 'self-deaf';
	if (input.effectiveSelfMute) return 'effective-self-mute';
	if (!input.hasMicrophonePublication) return 'no-publication';
	if (input.microphonePublicationMuted) return 'publication-muted';
	return null;
}

export function isLocalSpeakingSuppressed(input: LocalSpeakingSuppressionInput): boolean {
	return localSpeakingSuppressionReason(input) != null;
}
