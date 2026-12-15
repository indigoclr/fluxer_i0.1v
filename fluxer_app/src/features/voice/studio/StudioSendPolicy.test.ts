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
	isVoiceActivityThresholdUiVisible,
	resolveStudioSendMode,
	standardMicMayPublish,
	VOICE_SEND_GATE,
} from './StudioSendPolicy';

describe('resolveStudioSendMode', () => {
	it('Gate 0 was the standard foundation regardless of engine/Master state', () => {
		expect(resolveStudioSendMode({wanted: true, masterReady: false, gate: 0})).toBe('standard');
		expect(resolveStudioSendMode({wanted: true, masterReady: true, gate: 0})).toBe('standard');
		expect(standardMicMayPublish('standard')).toBe(true);
	});
	it('production Gate 5 sends Master only, never the standard mic in parallel', () => {
		expect(VOICE_SEND_GATE).toBe(5);
		expect(resolveStudioSendMode({wanted: true, masterReady: true})).toBe('master');
		expect(resolveStudioSendMode({wanted: true, masterReady: false})).toBe('unavailable');
		expect(standardMicMayPublish('master')).toBe(false);
		expect(standardMicMayPublish('unavailable')).toBe(false);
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
	it('Gate 0 hid mixer, routing, plugins, Discord send and dead input volume', () => {
		expect(isStudioMixerUiVisible(0)).toBe(false);
		expect(isStudioRoutingUiVisible(0)).toBe(false);
		expect(isStudioPluginUiVisible(0)).toBe(false);
		expect(isDiscordVoiceSendUiVisible(0)).toBe(false);
		expect(isStandardInputVolumeUiVisible(0)).toBe(false);
		expect(isDirectAudioShareUiVisible(0)).toBe(true);
	});
	it('production Gate 5 shows routing, plugins, Discord send and direct share', () => {
		expect(isStudioMixerUiVisible()).toBe(true);
		expect(isStandardInputVolumeUiVisible()).toBe(true);
		expect(isStudioRoutingUiVisible()).toBe(true);
		expect(isStudioPluginUiVisible()).toBe(true);
		expect(isDiscordVoiceSendUiVisible()).toBe(true);
		expect(isDirectAudioShareUiVisible()).toBe(true);
		// VAD threshold has no wired design in any gate: hidden,
		// saved values preserved.
		expect(isVoiceActivityThresholdUiVisible()).toBe(false);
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
	it('hides unwired studio settings sections and shortcut entries per gate', () => {
		for (const sectionId of ['studio-mixer-inputs', 'studio-vst3', 'studio-mixer', 'studio-tracks']) {
			expect(isStudioSettingsSectionVisible(sectionId, 0)).toBe(false);
		}
		// Gate 4: plugin loading and mixer sections return. The
		// manual call-test section was deleted outright (no
		// section, search entry or gate case remains).
		for (const sectionId of ['studio-mixer-inputs', 'studio-vst3', 'studio-mixer', 'studio-tracks', 'studio-discord', 'studio-screen-share', 'studio-low-spec']) {
			expect(isStudioSettingsSectionVisible(sectionId)).toBe(true);
		}
		expect(isStudioSettingsSectionVisible('studio-vst3', 2)).toBe(false);
		expect(isStudioSettingsSectionVisible('studio-mixer', 2)).toBe(false);
		expect(isKeybindActionVisible('studio_toggle_mixer', 0)).toBe(false);
		expect(isKeybindActionVisible('studio_toggle_mixer')).toBe(true);
		expect(isKeybindActionVisible('studio_mixer_track_rename')).toBe(true);
		// Fixed minimal order: track move is never usable.
		expect(isKeybindActionVisible('studio_mixer_track_move')).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_track_move', 5)).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_assign_scope')).toBe(true);
		expect(isKeybindActionVisible('studio_mixer_solo_safe')).toBe(true);
		expect(isKeybindActionVisible('studio_mixer_assign_scope', 1)).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_insert_open')).toBe(true);
		expect(isKeybindActionVisible('studio_mixer_insert_open', 2)).toBe(false);
		expect(isKeybindActionVisible('studio_mixer_insert_open', 3)).toBe(true);
		expect(isKeybindActionVisible('studio_open_settings')).toBe(true);
		// Priority PTT has no priority effect wired but works as a
		// second plain PTT: displayed/assignable as such so a saved
		// assignment is discoverable and removable.
		expect(isKeybindActionVisible('voice_push_to_talk_priority')).toBe(true);
		expect(isKeybindActionVisible('voice_push_to_talk_priority', 5)).toBe(true);
		expect(isKeybindActionVisible('voice_push_to_talk')).toBe(true);
	});
});
