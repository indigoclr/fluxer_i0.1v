// SPDX-License-Identifier: AGPL-3.0-or-later

// Built-in noise suppression backends (RNNoise, Speex, GTCRN, DeepFilterNet3
// and the browser-standard constraint) were removed. Only passthrough
// ('none') and the in-house noise gate ('gate', see NoiseSuppressionChain)
// remain; the gate is used by the focused-voice profile and is not
// user-selectable.
export const VOICE_NOISE_SUPPRESSION_BACKENDS = ['none', 'gate'] as const;

export type VoiceNoiseSuppressionBackend = (typeof VOICE_NOISE_SUPPRESSION_BACKENDS)[number];

export function isVoiceNoiseSuppressionBackend(value: unknown): value is VoiceNoiseSuppressionBackend {
	return typeof value === 'string' && (VOICE_NOISE_SUPPRESSION_BACKENDS as ReadonlyArray<string>).includes(value);
}
