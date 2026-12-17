// SPDX-License-Identifier: AGPL-3.0-or-later

import {X509Certificate} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}),
}));
vi.mock('@electron/main/DesktopTrustedCertificates', () => ({
	resolveDesktopPlatformTrustAnchors: async () => [],
}));

import type {TrustedInstanceCertificateRecord} from './DesktopInstanceCertificates';
import {instanceAuthorityAnchorCacheSizeForTests, instanceAuthorityAnchorsFor} from './DesktopSystemTrustVerifier';

// Self-signed test CA (CA:TRUE, keyCertSign), generated for this test.
const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDMTCCAhmgAwIBAgIUARjJVXmhvXfGPCcwfeLsv7yXqZEwDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVRmx1eGVyIFRlc3QgQXV0aG9yaXR5MB4XDTI2MTIxNzEx
NTM1MFoXDTM2MTIxNDExNTM1MFowIDEeMBwGA1UEAwwVRmx1eGVyIFRlc3QgQXV0
aG9yaXR5MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxOvM32KwN819
ImGC0ediE7kWVRj3P8v1cdHKGNIeQpE/T1GHWO+OLIEmtLUmd2tmiKtDPk5+wzR8
bffjOEtQUqQTWLdvCpP4qSQ6GdtRJ4OMky7YXdLyDBKiQgZQbyrDArlDx92az2m5
WZgVVch8VkpOmZiNVUIeof1+0qTYtQWyZHltwSofVzKkt18Zqmix+OlLFvvH+SZ+
wSujzmZ2+fFn35UDNDDteKEA7EsmMbzEzzW+fzZgoDgaMaQUmQuwPUkdYqwE3zkX
k5FvLR/9YUFuAJYAE6gVKNde7TYUl79u9RmVenH7CD1ctRGfRqI4abDHnvcPW/Ep
mY4wMpb1WwIDAQABo2MwYTAdBgNVHQ4EFgQUKnpA0SNaFnpuZs9tq4Z2b2d017ow
HwYDVR0jBBgwFoAUKnpA0SNaFnpuZs9tq4Z2b2d017owDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcNAQELBQADggEBABdETbNTZ7NPueUw
+dfFSshP2BvThGu/mrPnYqBEcA3m3q29qpun21V8PEcxYY5/pokJNwE96jbS/KUf
WYwfH0kzYHjzdb7hkWZNpSxG9NgntEQVp6GjbSCb5JHDnYSzV+VJ1iG6B8WOFky3
iOLk5C4f9Nhwxh32LrHDg6hiUsOgd8fn2puHGqF+vXdFApOd8XJ0g5PKflHCLZ/K
jqtMguId5BGkIw4/VLFCPWIl17P6OBGTBcoa8lOygdI78LT/nY08toEzN5lq6vfG
l2ny4erviaAqf3istETHxFlIjeiWjLeMUM+q7MtO12KvECVhdHDWwZ3sO9y9vab4
6rVvO8U=
-----END CERTIFICATE-----`;

function entry(fingerprint256: string): TrustedInstanceCertificateRecord {
	return {
		pem: CA_PEM,
		authority: true,
		certificate: {fingerprint256},
	} as unknown as TrustedInstanceCertificateRecord;
}

describe('instanceAuthorityAnchorsFor', () => {
	it('does not cache the empty result from before the authority becomes valid', () => {
		const certificate = new X509Certificate(CA_PEM);
		const validFrom = Date.parse(certificate.validFrom);
		const record = entry(certificate.fingerprint256);
		expect(instanceAuthorityAnchorsFor(record, validFrom - 1_000).size).toBe(0);
		// Clock catches up / validity starts: the same trusted
		// authority must become usable without a restart.
		expect(instanceAuthorityAnchorsFor(record, validFrom + 1_000).size).toBe(1);
	});

	it('bounds retained authority anchors across certificate rotation', () => {
		const certificate = new X509Certificate(CA_PEM);
		const now = Date.parse(certificate.validFrom) + 1_000;
		for (let index = 0; index < 200; index++) {
			instanceAuthorityAnchorsFor(entry(`fingerprint-${index}`), now);
		}
		expect(instanceAuthorityAnchorCacheSizeForTests()).toBeLessThanOrEqual(64);
	});
});
