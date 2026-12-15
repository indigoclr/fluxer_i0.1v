// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	isDiscordVoiceSendUiVisible,
	isDirectAudioShareUiVisible,
	isKeybindActionVisible,
	isStandardInputVolumeUiVisible,
	isStudioMixerUiVisible,
	isStudioPluginUiVisible,
	isStudioRoutingUiVisible,
	isStudioSettingsSectionVisible,
	resolveStudioSendMode,
	standardMicMayPublish,
	VOICE_SEND_GATE,
} from './StudioSendPolicy';

describe('resolveStudioSendMode', () => {
	it('Gate 0 is the standard foundation regardless of engine/Master state', () => {
		expect(VOICE_SEND_GATE).toBe(0);
		expect(resolveStudioSendMode({wanted: true, masterReady: false})).toBe('standard');
		expect(resolveStudioSendMode({wanted: true, masterReady: true})).toBe('standard');
		expect(standardMicMayPublish('standard')).toBe(true);
	});
	it('later gates send Master only when ready, otherwise explicit no-send (never raw bypass)', () => {
		expect(resolveStudioSendMode({wanted: true, masterReady: true, gate: 1})).toBe('master');
		const unavailable = resolveStudioSendMode({wanted: true, masterReady: false, gate: 1});
		expect(unavailable).toBe('unavailable');
		expect(standardMicMayPublish(unavailable)).toBe(false);
		expect(standardMicMayPublish('master')).toBe(false);
	});
	it('no call/share wants no send', () => {
		expect(resolveStudioSendMode({wanted: false, masterReady: true})).toBe('inactive');
		expect(standardMicMayPublish('inactive')).toBe(false);
	});
});

describe('gate display scope: unusable functions are not displayed', () => {
	it('Gate 0 hides mixer, routing, plugins, Discord send and dead input volume', () => {
		expect(isStudioMixerUiVisible()).toBe(false);
		expect(isStudioRoutingUiVisible()).toBe(false);
		expect(isStudioPluginUiVisible()).toBe(false);
		expect(isDiscordVoiceSendUiVisible()).toBe(false);
		expect(isStandardInputVolumeUiVisible()).toBe(false);
		expect(isDirectAudioShareUiVisible()).toBe(true);
	});
	it('restores each surface only at its wired gate', () => {
		expect(isStudioMixerUiVisible(1)).toBe(true);
		expect(isStudioRoutingUiVisible(1)).toBe(false);
		expect(isStudioRoutingUiVisible(2)).toBe(true);
		expect(isStudioPluginUiVisible(2)).toBe(false);
		expect(isStudioPluginUiVisible(3)).toBe(true);
		expect(isDiscordVoiceSendUiVisible(3)).toBe(false);
		expect(isDiscordVoiceSendUiVisible(4)).toBe(true);
	});
	it('hides unwired studio settings sections and shortcut entries in Gate 0', () => {
		for (const sectionId of ['studio-mixer-inputs', 'studio-vst3', 'studio-mixer', 'studio-tracks', 'studio-test']) {
			expect(isStudioSettingsSectionVisible(sectionId)).toBe(false);
		}
		for (const sectionId of ['studio-discord', 'studio-screen-share', 'studio-low-spec']) {
			expect(isStudioSettingsSectionVisible(sectionId)).toBe(true);
		}
		expect(isKeybindActionVisible('studio_toggle_mixer')).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_insert_open')).toBe(false);
		expect(isKeybindActionVisible('studio_open_settings')).toBe(true);
		expect(isKeybindActionVisible('studio_toggle_mixer', 1)).toBe(true);
		expect(isKeybindActionVisible('studio_mixer_insert_open', 1)).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_insert_open', 3)).toBe(true);
	});
});
