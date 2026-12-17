// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getPath: () => '/tmp'}}));

import {DesktopInstanceCertificates, type InstanceCertificateFinding} from './DesktopInstanceCertificates';

function finding(origin: string): InstanceCertificateFinding {
	return {
		problem: {
			origin,
			kind: 'untrusted',
			trustedFingerprint256: null,
			certificate: {
				fingerprint256: 'AA:'.repeat(31) + 'AA',
				subject: 'subject',
				issuer: 'issuer',
				validFrom: 0,
				validTo: 1,
			},
		},
		pem: 'pem',
		authority: false,
	} as InstanceCertificateFinding;
}

describe('DesktopInstanceCertificates recorded problems', () => {
	it('bounds retained problems, evicting the oldest origins first', () => {
		const store = new DesktopInstanceCertificates('/tmp/trusted-instance-certificates-test.json');
		for (let i = 0; i < 300; i++) {
			store.recordFinding(finding(`https://instance-${i}.example`));
		}
		expect(store.problemFor('https://instance-0.example')).toBeNull();
		expect(store.problemFor('https://instance-299.example')).not.toBeNull();
	});

	it('refreshing a problem keeps it from being evicted as the oldest', () => {
		const store = new DesktopInstanceCertificates('/tmp/trusted-instance-certificates-test.json');
		for (let i = 0; i < 256; i++) {
			store.recordFinding(finding(`https://instance-${i}.example`));
		}
		store.recordFinding(finding('https://instance-0.example'));
		store.recordFinding(finding('https://instance-256.example'));
		expect(store.problemFor('https://instance-0.example')).not.toBeNull();
		expect(store.problemFor('https://instance-1.example')).toBeNull();
	});
});
