// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {beginMixerMicExplicitSelection, beginMixerMicNoneExplicitSelection, deviceNamesMatch, getMixerSelectionGuard, getStandardMicSyncState, getStandardSelectionGuard, matchDeviceByName, normalizeDeviceName, noteStandardMicExplicitChange, syncStudioMicToStandard, verifyStandardMicSync} from './MicDeviceSync';

const RME = 'Analog (1+2) (RME Babyface Pro)';

describe('normalizeDeviceName', () => {
	it('strips English and Japanese role prefixes and wrappers', () => {
		expect(normalizeDeviceName(`Default - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`Communications - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`既定 - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`通信 - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`default (${RME})`)).toBe(normalizeDeviceName(RME));
	});
	it('strips the USB VID:PID suffix the settings UI hides', () => {
		expect(normalizeDeviceName(`${RME} (2a39:3fd9)`)).toBe(normalizeDeviceName(RME));
	});
});

describe('deviceNamesMatch', () => {
	it('matches the same RME endpoint across namespaces', () => {
		expect(deviceNamesMatch(`既定 - ${RME} (2a39:3fd9)`, RME)).toBe(true);
		expect(deviceNamesMatch(RME, 'Analog (1+2)')).toBe(true);
	});
	it('does not collapse different endpoints', () => {
		expect(deviceNamesMatch(RME, 'Analog (3+4) (RME Babyface Pro)')).toBe(false);
		expect(deviceNamesMatch('マイク (Realtek(R) Audio)', 'マイク (USB Audio)')).toBe(false);
	});
	it('stem rule is asymmetric: differing driver suffixes are different devices', () => {
		// Long shared stem must not collapse distinct drivers.
		expect(deviceNamesMatch('Microphone Array (Realtek Audio)', 'Microphone Array (USB Audio)')).toBe(false);
		expect(deviceNamesMatch('マイクアレイ (Realtek Audio)', 'マイクアレイ (USB Audio)')).toBe(false);
		// Channel pair inside the suffix identifies the endpoint.
		expect(deviceNamesMatch('Babyface Pro (Analog 1+2)', 'Babyface Pro (Analog 3+4)')).toBe(false);
		// Same pair, different model suffix.
		expect(deviceNamesMatch(RME, 'Analog (1+2) (RME Babyface Pro FS)')).toBe(false);
		// Duplicate-instance number is identity, not a driver.
		expect(deviceNamesMatch('マイク (USB Audio) (2)', 'マイク (USB Audio)')).toBe(false);
	});
	it('bare stem matches stem + driver suffix only when the stem identifies', () => {
		expect(deviceNamesMatch('Analog (1+2)', RME)).toBe(true);
		expect(deviceNamesMatch('USB Microphone', 'USB Microphone (Generic)')).toBe(true);
		// Short generic stem: never guess.
		expect(deviceNamesMatch('マイク', 'マイク (USB Audio)')).toBe(false);
		expect(deviceNamesMatch('Headset', 'Headset (USB Audio)')).toBe(false);
		// Bare names that merely differ never match.
		expect(deviceNamesMatch('Analog (1+2)', 'Analog (3+4)')).toBe(false);
	});
});

describe('matchDeviceByName', () => {
	it('collapses default/communications/physical rows of one endpoint (real-device regression)', () => {
		const match = matchDeviceByName(RME, [
			{id: 'default', name: `Default - ${RME}`, groupId: 'g1'},
			{id: 'communications', name: `Communications - ${RME}`, groupId: 'g1'},
			{id: 'hash-physical', name: RME, groupId: 'g1'},
			{id: 'hash-other', name: 'Analog (3+4) (RME Babyface Pro)', groupId: 'g1'},
		]);
		expect(match).toEqual({kind: 'unique', device: {id: 'hash-physical', name: RME, groupId: 'g1'}});
	});
	it('resolves a Japanese default label against WASAPI names', () => {
		const match = matchDeviceByName(`既定 - ${RME}`, [{id: 'wasapi-1', name: RME}]);
		expect(match.kind).toBe('unique');
	});
	it('keeps distinct same-name physical endpoints ambiguous', () => {
		const match = matchDeviceByName('マイク (USB Audio)', [
			{id: 'default', name: 'Default - マイク (USB Audio)', groupId: 'g1'},
			{id: 'hash-a', name: 'マイク (USB Audio)', groupId: 'g1'},
			{id: 'hash-b', name: 'マイク (USB Audio)', groupId: 'g2'},
		]);
		expect(match).toEqual({kind: 'ambiguous', count: 2});
	});
	it('bare stem against two driver variants stays ambiguous, never guessed', () => {
		const match = matchDeviceByName('Microphone Array', [
			{id: 'wasapi-realtek', name: 'Microphone Array (Realtek Audio)'},
			{id: 'wasapi-usb', name: 'Microphone Array (USB Audio)'},
		]);
		expect(match).toEqual({kind: 'ambiguous', count: 2});
	});
	it('falls back to a single pseudo row when no physical row exists', () => {
		const match = matchDeviceByName(RME, [
			{id: 'communications', name: `Communications - ${RME}`},
			{id: 'default', name: `Default - ${RME}`},
		]);
		expect(match.kind).toBe('unique');
		if (match.kind === 'unique') expect(match.device.id).toBe('default');
	});
});

describe('selection generation / guard', () => {
	it('standard explicit change clears an old mixer guard', async () => {
		// No navigator.mediaDevices in this environment: the mixer
		// selection fails and sets the guard.
		await syncStudioMicToStandard(RME, 'wasapi-1');
		expect(getMixerSelectionGuard()?.name).toBe(RME);
		expect(getMixerSelectionGuard()?.provisional).toBe(false);
		noteStandardMicExplicitChange();
		expect(getMixerSelectionGuard()).toBeNull();
	});
	it('mixer provisional guard is raised synchronously, before any async sync', async () => {
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		// No await yet: the guard and explicit no-send already hold,
		// so a verification triggered by the profile edit cannot
		// revert this selection to the old standard device.
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: true});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('同期しています');
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		// The owning sync resolves the guard (fails here: no
		// navigator.mediaDevices in this environment).
		await syncStudioMicToStandard(RME, 'wasapi-1', generation);
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: false});
		noteStandardMicExplicitChange('browser-1');
	});
	it('mixer none provisional guard blocks verification until resolved', async () => {
		beginMixerMicNoneExplicitSelection();
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		noteStandardMicExplicitChange('default');
		expect(getMixerSelectionGuard()).toBeNull();
	});
	it('standard provisional guard stops send at once and supersedes mixer guard', () => {
		beginMixerMicExplicitSelection(RME, 'wasapi-1');
		noteStandardMicExplicitChange('browser-2');
		expect(getMixerSelectionGuard()).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-2');
		expect(getStandardMicSyncState().unresolved).toBe(true);
	});
	it('concurrent verifications of one generation share a single run', async () => {
		noteStandardMicExplicitChange('browser-3');
		const first = verifyStandardMicSync();
		const second = verifyStandardMicSync();
		expect(second).toBe(first);
		await first;
		// Verification owned and cleared the provisional guard.
		expect(getStandardSelectionGuard()).toBeNull();
	});
	it('a stale mixer sync cannot overwrite a newer standard selection', async () => {
		// Mixer sync starts (provisional guard + generation), then
		// the user picks in standard settings before it resolves:
		// the mixer sync must abandon instead of writing back.
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		noteStandardMicExplicitChange('browser-4');
		const match = await syncStudioMicToStandard(RME, 'wasapi-1', generation);
		// syncStudioMicToStandard re-raises its own guard only when
		// called as a fresh explicit selection; with a superseded
		// provisional generation it must not resurrect the mixer
		// choice over the standard one.
		expect(match).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-4');
	});
});
