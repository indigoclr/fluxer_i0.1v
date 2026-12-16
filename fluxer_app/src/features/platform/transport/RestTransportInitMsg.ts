// SPDX-License-Identifier: AGPL-3.0-or-later

// Startup diagnostics (2026.1216.67): msg/Logger half of the
// RestTransport initialization bisection. init-msg-start absent
// (after init-end) = this half; init-msg-end printed but
// rest-transport-body-start absent = class/helper/http half.
// Diagnostic only, never a shipped fix; the structural fix
// removes these splits.

import {Logger} from '@app/features/platform/utils/AppLogger';
import {msg} from '@lingui/core/macro';

console.info('[startup-stage] rest-transport-init-msg-start');
export const TOO_MANY_REQUESTS_DESCRIPTOR = msg({message: 'Too many requests. Try again later.'});
export const log = new Logger('RestClient');
console.info('[startup-stage] rest-transport-init-msg-end');
