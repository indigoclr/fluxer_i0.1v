// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Renderer-side Discord counters with no main-process owner,
 * kept in a leaf module so the audio-debug popup can read
 * them without importing the whole Discord mode. Internal
 * debug is consolidated in that popup (2026-12-17 user
 * instruction); nothing here renders in Discord mode.
 */
let hoverPrefetchFailures = 0;

export function recordDiscordHoverPrefetchFailure(): void {
	hoverPrefetchFailures += 1;
}

export function getDiscordRendererDiagnostics(): {hoverPrefetchFailures: number} {
	return {hoverPrefetchFailures};
}
