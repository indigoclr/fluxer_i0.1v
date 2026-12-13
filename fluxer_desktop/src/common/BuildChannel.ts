// SPDX-License-Identifier: AGPL-3.0-or-later

// Stable-only portable build (2026-12-14): the canary/development release
// channels were removed for lightweighting. The type and constant stay so
// diagnostics and IPC payloads keep reporting the channel explicitly.
export type BuildChannel = 'stable';

export const BUILD_CHANNEL: BuildChannel = 'stable';
