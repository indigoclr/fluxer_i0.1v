// SPDX-License-Identifier: AGPL-3.0-or-later

// Startup diagnostics (2026.1216.66): the chunk bisection showed the
// arm64 stop follows RestTransport's own chunk, not the initial
// chunk's size. This module carries only RestTransport's top-level
// executed initialization (msg descriptor, Logger, constants, Sets)
// so it can be split into its own chunk: if init-start never prints
// the stop follows this initialization half; if init-end prints but
// rest-transport-body-start does not, it follows the class/helper/
// http half. Diagnostic only, never a shipped fix; the structural
// fix removes this split.

import {Logger} from '@app/features/platform/utils/AppLogger';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {msg} from '@lingui/core/macro';

console.info('[startup-stage] rest-transport-init-start');
export const TOO_MANY_REQUESTS_DESCRIPTOR = msg({message: 'Too many requests. Try again later.'});
export const log = new Logger('RestClient');
export const RETRY_BACKOFF_BASE_MS = 1000;
export const RETRY_BACKOFF_CAP_MS = 30_000;
export const RETRY_BACKOFF_FACTOR = 2;
export const RETRY_BACKOFF_JITTER = 0.25;
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([502, 504, 507, 522, 523, 524, 598, 599]);
export const SUDO_HEADER = 'x-fluxer-sudo-mode-jwt';
export const UNPACED_PATH_PREFIX = '/reports/';
export const SUDO_VERIFICATION_ERROR_FIELDS: ReadonlySet<string> = new Set([
	'password',
	'mfa_method',
	'mfa_code',
	'webauthn_response',
	'webauthn_challenge',
]);
export const SUDO_EMAIL_CODE_ERROR_CODES: ReadonlySet<string> = new Set([
	APIErrorCodes.INVALID_SIGN_IN_CODE,
	APIErrorCodes.SIGN_IN_CODE_EXPIRED,
	APIErrorCodes.UNKNOWN_SIGN_IN_TICKET,
]);
export const strippedAuthorizationOrigins = new Set<string>();
console.info('[startup-stage] rest-transport-init-end');
