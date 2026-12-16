// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Per-user Discord receive volume (0-200%, default 100%).
 * The renderer owns persistence (localStorage mirror) and
 * pushes the map to main, where the percent is applied as
 * real PCM gain to that speaker before the mix. This module
 * is the pure normalization/persistence shape shared by the
 * slider UI and its tests; main re-normalizes on receipt.
 */
export const DISCORD_RECEIVE_VOLUME_DEFAULT = 100;
export const DISCORD_RECEIVE_VOLUME_MAX = 200;
export const DISCORD_RECEIVE_VOLUME_STEP = 5;
export const DISCORD_RECEIVE_VOLUMES_STORAGE_KEY = 'fluxer-discord-receive-volumes';

export type DiscordReceiveVolumes = Readonly<Record<string, number>>;

export function normalizeDiscordReceiveVolume(percent: unknown): number {
	if (typeof percent !== 'number' || !Number.isFinite(percent)) {
		return DISCORD_RECEIVE_VOLUME_DEFAULT;
	}
	return Math.max(0, Math.min(DISCORD_RECEIVE_VOLUME_MAX, Math.round(percent)));
}

/** Volume for one user; absent = default 100%. */
export function discordReceiveVolumeFor(
	volumes: DiscordReceiveVolumes,
	userId: string,
): number {
	return normalizeDiscordReceiveVolume(volumes[userId]);
}

/**
 * Set one user's volume. Default removes the entry so the
 * persisted map (and main's state) lists only non-default
 * volumes. Returns a new map; the input is never mutated.
 */
export function setDiscordReceiveVolume(
	volumes: DiscordReceiveVolumes,
	userId: string,
	percent: unknown,
): Record<string, number> {
	const next: Record<string, number> = {...volumes};
	const normalized = normalizeDiscordReceiveVolume(percent);
	if (normalized === DISCORD_RECEIVE_VOLUME_DEFAULT) delete next[userId];
	else next[userId] = normalized;
	return next;
}

/** Parse the persisted JSON map; anything unreadable or
 * out of range degrades to defaults, never throws. */
export function parseDiscordReceiveVolumes(raw: string | null): Record<string, number> {
	if (raw == null || raw === '') return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
		const volumes: Record<string, number> = {};
		for (const [userId, percent] of Object.entries(parsed as Record<string, unknown>)) {
			if (!/^\d{17,20}$/.test(userId)) continue;
			if (typeof percent !== 'number' || !Number.isFinite(percent)) continue;
			const normalized = normalizeDiscordReceiveVolume(percent);
			if (normalized !== DISCORD_RECEIVE_VOLUME_DEFAULT) volumes[userId] = normalized;
		}
		return volumes;
	} catch {
		return {};
	}
}

export function serializeDiscordReceiveVolumes(volumes: DiscordReceiveVolumes): string {
	return JSON.stringify(volumes);
}
