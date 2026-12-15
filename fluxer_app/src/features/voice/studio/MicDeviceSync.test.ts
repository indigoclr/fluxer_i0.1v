// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {deviceNamesMatch, getMixerSelectionGuard, matchDeviceByName, normalizeDeviceName, noteStandardMicExplicitChange, syncStudioMicToStandard} from './MicDeviceSync';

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
		noteStandardMicExplicitChange();
		expect(getMixerSelectionGuard()).toBeNull();
	});
});
