// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {
	buildDeviceOptions,
	isStoredDeviceIdStale,
	resolveEffectiveDeviceId,
	STALE_OUTPUT_DEVICE_NOTICE,
	type DeviceLists,
	type DeviceOptionLabels,
} from '../../utils/DeviceOptionModel';

/**
 * Regression coverage for the mixer playback-output selector.
 *
 * The selector itself is a thin observer over the standard
 * output-device state; the behaviour that must not regress is
 * (1) single-truth bidirectional sync with the standard setting,
 * (2) the same shaped device list / option labels as the
 * standard settings (default + communications rows folded by
 * VoiceDeviceManager, empty-label fallback), and (3) staying a
 * distinct concept from the audio-share designated output and
 * the Master OUT send signal.
 */

const selectSource = () => readFileSync(new URL('./PlaybackOutputSelect.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const panelSource = () => readFileSync(new URL('./StudioMixerPanel.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const voiceTabSource = () =>
	readFileSync(new URL('../../../user/components/modals/tabs/UserVoiceTab.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// Localized labels as SettingsDeviceOptions injects them; the
// audio formatter stand-in keeps the device label or the
// fallback it was handed (the real formatter's default-route
// prefixing is pinned by the wrapper source assertion below).
const labels: DeviceOptionLabels = {
	defaultLabel: 'Default',
	cameraLabel: 'Camera',
	microphoneLabel: 'Microphone',
	speakerLabel: 'Speaker',
	formatAudioLabel: (device, fallbackLabel) => device.label || fallbackLabel,
};

function outputDevice(deviceId: string, label: string, extra: Record<string, unknown> = {}): MediaDeviceInfo {
	return {deviceId, label, kind: 'audiooutput', groupId: `group-${deviceId}`, ...extra} as MediaDeviceInfo;
}

function deviceState(outputDevices: Array<MediaDeviceInfo>): DeviceLists {
	return {inputDevices: [], outputDevices, videoDevices: []};
}

describe('playback output options (standard-settings parity)', () => {
	it('lists the shaped devices: default route folded to one row, no communications row', () => {
		// VoiceDeviceManager shaping folds Chromium's default /
		// communications / physical rows for one endpoint into a
		// single default row plus the physical rows; the mixer
		// must show exactly that list, never a raw communications
		// duplicate of the same endpoint.
		const shaped = [
			outputDevice('default', 'Analog (1+2) (RME Babyface Pro)', {
				fluxerVoiceAudioDevice: {
					role: 'default',
					endpointLabel: 'Analog (1+2) (RME Babyface Pro)',
					defaultPlatform: 'windows',
				},
			}),
			outputDevice('{analog}', 'Analog (1+2) (RME Babyface Pro)'),
			outputDevice('{hdmi}', 'HDMI Output'),
		];
		const options = buildDeviceOptions(deviceState(shaped), 'audiooutput', labels);
		expect(options.map((option) => option.value)).toEqual(['default', '{analog}', '{hdmi}']);
		expect(options.map((option) => option.value)).not.toContain('communications');
		expect(options[0]?.label).toBe('Analog (1+2) (RME Babyface Pro)');
		expect(options[1]?.label).toBe('Analog (1+2) (RME Babyface Pro)');
		expect(options[2]?.label).toBe('HDMI Output');
	});

	it('falls back to the single Default option when labels are empty (permission not granted)', () => {
		const unlabeled = [outputDevice('default', ''), outputDevice('{analog}', '')];
		expect(buildDeviceOptions(deviceState(unlabeled), 'audiooutput', labels)).toEqual([
			{value: 'default', label: 'Default'},
		]);
	});

	it('falls back to the single Default option when no output device is enumerated', () => {
		expect(buildDeviceOptions(deviceState([]), 'audiooutput', labels)).toEqual([
			{value: 'default', label: 'Default'},
		]);
	});

	it('uses the speaker fallback label for one unlabeled device among labeled ones', () => {
		const mixed = [outputDevice('default', 'Speakers'), outputDevice('{mystery}', '')];
		const options = buildDeviceOptions(deviceState(mixed), 'audiooutput', labels);
		expect(options).toEqual([
			{value: 'default', label: 'Speakers'},
			{value: '{mystery}', label: 'Speaker'},
		]);
	});

	it('resolves the effective value like the standard settings', () => {
		const devices = [outputDevice('default', 'Speakers'), outputDevice('{hdmi}', 'HDMI Output')];
		// Stored selection present: shown as-is.
		expect(resolveEffectiveDeviceId('{hdmi}', devices)).toBe('{hdmi}');
		expect(resolveEffectiveDeviceId('default', devices)).toBe('default');
		// Stored id missing from the list: the same default route
		// the settings show (first shaped row), not a mixer-only
		// "not detected" state.
		expect(resolveEffectiveDeviceId('{unplugged}', devices)).toBe('default');
		// Nothing enumerated: null, which the selector maps to
		// the Default option.
		expect(resolveEffectiveDeviceId('{hdmi}', [])).toBeNull();
	});
});

describe('playback output wiring (single truth, distinct concepts)', () => {
	it('reads and writes the standard output-device state, with no mixer-side copy', () => {
		const source = selectSource();
		// Observer over the standard setting: standard-side
		// changes re-render the mixer selector immediately.
		expect(source).toContain('observer(');
		expect(source).toContain('VoiceSettings.outputDeviceId');
		// Mixer-side changes go through the same command the
		// standard settings use, so playback switching follows.
		expect(source).toContain('VoiceSettingsCommands.update({outputDeviceId: event.target.value})');
		// No second persisted copy that could disagree.
		expect(source).not.toContain('audioShareOutput');
		expect(source).not.toContain('localStorage');
		// Same option builder / effective-id resolution /
		// selectability gate as the standard settings surface.
		expect(source).toContain("buildSettingsDeviceOptions(");
		expect(source).toContain("'audiooutput'");
		expect(source).toContain('resolveEffectiveDeviceId(storedDeviceId, deviceState.outputDevices)');
		expect(source).toContain('supportsVoiceOutputDeviceSelection()');
		expect(source).toContain('disabled={!canSelectOutputDevice}');
	});

	it('the localized wrapper delegates to the tested pure model', () => {
		const wrapper = readFileSync(new URL('../../utils/SettingsDeviceOptions.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(wrapper).toContain('buildDeviceOptions(deviceState, kind,');
		expect(wrapper).toContain('formatVoiceAudioDeviceLabel(i18n, device, fallbackLabel)');
		const manager = readFileSync(new URL('../../utils/VoiceDeviceManager.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(manager).toContain("isStoredDeviceIdStale,");
		expect(manager).toContain("STALE_OUTPUT_DEVICE_NOTICE,");
		expect(manager).toContain("from '@app/features/voice/utils/DeviceOptionModel'");
	});

	it('the standard settings surface writes the same state through the same command', () => {
		const tab = voiceTabSource();
		expect(tab).toContain('buildSettingsDeviceOptions');
		expect(tab).toContain('VoiceSettingsCommands.update({outputDeviceId: value})');
		expect(tab).toContain('resolveEffectiveDeviceId(outputDeviceId, outputDevices)');
	});

	it('is labelled as playback output, distinct from Master OUT and audio-share output', () => {
		const source = selectSource();
		expect(source).toContain('再生アウトプット（標準出力デバイスと同期）');
		expect(source).toContain('Master OUT送信先・音声共有アウトプットとは別');
		expect(source).toContain('data-flx="voice.mixer.playback-output"');

		// The panel keeps the two selectors side by side as
		// separate controls with separate state: audio-share
		// designation edits the profile, playback output edits
		// the standard device setting.
		const panel = panelSource();
		expect(panel).toContain('<PlaybackOutputSelect');
		expect(panel).toContain('<AudioShareOutputSelect');
		expect(panel).toContain('draft.settings.audioShareOutput = selection');
		expect(panel).not.toContain('outputDeviceId');
	});
});

describe('stale playback output selection (preserved, explicit)', () => {
	it('detects a specific stored device missing from the enumeration, empty included', () => {
		const devices = [outputDevice('default', 'Speakers'), outputDevice('{hdmi}', 'HDMI Output')];
		expect(isStoredDeviceIdStale('{unplugged}', devices)).toBe(true);
		expect(isStoredDeviceIdStale('{hdmi}', devices)).toBe(false);
		// Roles are not specific devices. Empty enumeration is
		// not-detected too (audit: stale-sink pinning): the
		// notice stays and playback stays on the default route
		// until an enumeration contains the device again.
		expect(isStoredDeviceIdStale('default', devices)).toBe(false);
		expect(isStoredDeviceIdStale('communications', devices)).toBe(false);
		expect(isStoredDeviceIdStale('', devices)).toBe(false);
		expect(isStoredDeviceIdStale('{unplugged}', [])).toBe(true);
	});

	it('every surface shows the shared notice and nothing rewrites the stored id', () => {
		const source = selectSource();
		expect(source).toContain('isStoredDeviceIdStale(storedDeviceId, deviceState.outputDevices)');
		expect(source).toContain('STALE_OUTPUT_DEVICE_NOTICE');
		const tab = voiceTabSource();
		expect(tab).toContain('isStoredDeviceIdStale(outputDeviceId, outputDevices)');
		expect(tab).toContain('STALE_OUTPUT_DEVICE_NOTICE');
		const menu = readFileSync(new URL('../VoiceSettingsMenus.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(menu).toContain('isStoredDeviceIdStale(storedDeviceId, devices)');
		expect(menu).toContain('STALE_OUTPUT_DEVICE_NOTICE');
		expect(STALE_OUTPUT_DEVICE_NOTICE).toContain('未検出');
		expect(STALE_OUTPUT_DEVICE_NOTICE).toContain('選択は保持');
		// Playback sync falls back effectively only: no silent
		// rewrite of the stored selection to Default, and a
		// device-list change re-applies the preserved selection.
		const sync = readFileSync(new URL('../../engine/VoiceOutputDeviceSync.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(sync).not.toContain("updateSettings({outputDeviceId: 'default'})");
		expect(sync).toContain('selection preserved');
		expect(sync).toContain('voiceDeviceManager.subscribe');
	});
});
