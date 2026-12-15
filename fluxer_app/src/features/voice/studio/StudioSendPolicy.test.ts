// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {resolveStudioSendMode, standardMicMayPublish} from './StudioSendPolicy';

describe('resolveStudioSendMode', () => {
	it('Master is the send once PCM is ready', () => {
		expect(resolveStudioSendMode({wanted: true, masterReady: true, bypassEnabled: false})).toBe('master');
	});
	it('engine/Master unavailable is bypass-required, never a silent standard send', () => {
		const mode = resolveStudioSendMode({wanted: true, masterReady: false, bypassEnabled: false});
		expect(mode).toBe('bypass-required');
		expect(standardMicMayPublish(mode)).toBe(false);
	});
	it('standard mic publishes only when the user deliberately enables bypass', () => {
		expect(resolveStudioSendMode({wanted: true, masterReady: false, bypassEnabled: true})).toBe('bypass');
		expect(standardMicMayPublish('bypass')).toBe(true);
	});
	it('bypass stays until the user turns it off, even if Master recovers', () => {
		expect(resolveStudioSendMode({wanted: true, masterReady: true, bypassEnabled: true})).toBe('bypass');
	});
	it('no call/share wants no send', () => {
		expect(resolveStudioSendMode({wanted: false, masterReady: true, bypassEnabled: true})).toBe('inactive');
		expect(standardMicMayPublish('inactive')).toBe(false);
		expect(standardMicMayPublish('master')).toBe(false);
	});
});
