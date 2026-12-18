// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {getNonAudioDebugDiagnostics, installDebugErrorCounters} from './NonAudioDebugDiagnostics';

describe('NonAudioDebugDiagnostics', () => {
	it('counts errors by name only, never message text', () => {
		// Node test env: provide the window surface the installer uses.
		const target = new EventTarget();
		(globalThis as {window?: unknown}).window = target;
		installDebugErrorCounters();
		installDebugErrorCounters(); // idempotent
		const secret = 'should-not-appear';
		const errorEvent = new Event('error') as Event & {error: unknown; message: string};
		errorEvent.error = new TypeError(secret);
		errorEvent.message = secret;
		target.dispatchEvent(errorEvent);
const rejection = new Event('unhandledrejection') as Event & {reason: unknown};
		rejection.reason = new RangeError(secret);
		target.dispatchEvent(rejection);
		const diag = getNonAudioDebugDiagnostics() as {
			errors: {errors: number; unhandledRejections: number; byName: Record<string, number>};
		};
		expect(diag.errors.errors).toBeGreaterThanOrEqual(1);
		expect(diag.errors.unhandledRejections).toBeGreaterThanOrEqual(1);
		expect(diag.errors.byName.TypeError).toBeGreaterThanOrEqual(1);
		expect(JSON.stringify(diag)).not.toContain(secret);
	});
});
