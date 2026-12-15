// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {buildStandardMicTestConstraints} from './StandardMicTestMonitor';

describe('buildStandardMicTestConstraints', () => {
	it('matches the Gate 0 standard send: selected device, processing off', () => {
		expect(buildStandardMicTestConstraints({inputDeviceId: 'mic-1', stereoMicrophone: false})).toEqual({
			deviceId: {exact: 'mic-1'},
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
		});
	});

	it('omits default device and adds stereo only when selected', () => {
		expect(buildStandardMicTestConstraints({inputDeviceId: 'default', stereoMicrophone: true})).toEqual({
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
			channelCount: {ideal: 2},
		});
	});
});
