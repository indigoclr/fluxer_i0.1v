// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Discord <-> Fluxer bridge (own implementation, no external code).
 * Official bots only, app-running only, explicit mapping default none,
 * no bulk history copy, no self-bot, no external host.
 */
export interface BridgeMapping {
	readonly id: string;
	readonly discordGuildId: string;
	readonly discordChannelId: string;
	readonly discordChannelName?: string;
	readonly fluxerChannelId: string;
	readonly fluxerChannelName?: string;
	readonly kind: 'text' | 'voice';
	readonly enabled: boolean;
	readonly direction: 'both' | 'discord-to-fluxer' | 'fluxer-to-discord';
}
export interface BridgeMessage {
	readonly source: 'discord' | 'fluxer';
	readonly channelId: string;
	readonly messageId: string;
	readonly authorId: string;
	readonly authorName: string;
	readonly authorIconUrl?: string | null;
	readonly content: string;
	readonly isBot?: boolean;
	readonly bridgedMarker?: boolean;
}
export const BRIDGE_MARKER = '\u200b[bridge]';
export function formatRelay(msg: BridgeMessage): string {
	const src = msg.source === 'discord' ? 'Discord' : 'Fluxer';
	return `${BRIDGE_MARKER} **${msg.authorName}** (${src}): ${msg.content}`;
}
export function isLoop(msg: BridgeMessage, ownBotIds: ReadonlyArray<string>): boolean {
	return msg.bridgedMarker === true || msg.content.includes(BRIDGE_MARKER) || ownBotIds.includes(msg.authorId);
}
export function relayTargets(mappings: ReadonlyArray<BridgeMapping>, msg: BridgeMessage, ownBotIds: ReadonlyArray<string> = []): Array<BridgeMapping> {
	if (isLoop(msg, ownBotIds)) return [];
	return mappings.filter((m) => m.enabled && m.kind === 'text' &&
		(msg.source === 'discord'
			? m.discordChannelId === msg.channelId && m.direction !== 'fluxer-to-discord'
			: m.fluxerChannelId === msg.channelId && m.direction !== 'discord-to-fluxer'));
}
/** Message id correspondence for edit/delete/reaction propagation. */
export class BridgeMessageMap {
	private map = new Map<string, string>();
	link(sourceId: string, relayedId: string): void { this.map.set(sourceId, relayedId); this.map.set(relayedId, sourceId); }
	lookup(id: string): string | null { return this.map.get(id) ?? null; }
	remove(id: string): string | null { const other = this.lookup(id); this.map.delete(id); if (other) this.map.delete(other); return other; }
	get size(): number { return this.map.size / 2; }
}
export function suggestMappings(
	discord: ReadonlyArray<{guildId: string; channelId: string; name: string; kind: 'text' | 'voice'}>,
	fluxer: ReadonlyArray<{channelId: string; name: string; kind: 'text' | 'voice'}>,
): Array<BridgeMapping> {
	const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]/g, '');
	const out: Array<BridgeMapping> = [];
	for (const d of discord) {
		const f = fluxer.find((x) => x.kind === d.kind && norm(x.name) === norm(d.name) && norm(d.name) !== '');
		if (f) out.push({id: `bridge-${d.channelId}-${f.channelId}`, discordGuildId: d.guildId, discordChannelId: d.channelId, discordChannelName: d.name, fluxerChannelId: f.channelId, fluxerChannelName: f.name, kind: d.kind, enabled: false, direction: 'both'});
	}
	return out;
}
export function parseBridgeTemplate(json: string): Array<BridgeMapping> {
	const data = JSON.parse(json) as unknown;
	const list = Array.isArray(data) ? data : (data as {mappings?: unknown}).mappings;
	if (!Array.isArray(list)) throw new Error('mappings array required');
	return list.map((raw, i) => {
		const m = raw as Record<string, unknown>;
		const str = (k: string) => typeof m[k] === 'string' ? (m[k] as string) : '';
		if (!str('discordChannelId') || !str('fluxerChannelId')) throw new Error(`mapping ${i}: channel ids required`);
		return {
			id: str('id') || `bridge-import-${i}`,
			discordGuildId: str('discordGuildId'),
			discordChannelId: str('discordChannelId'),
			discordChannelName: str('discordChannelName') || undefined,
			fluxerChannelId: str('fluxerChannelId'),
			fluxerChannelName: str('fluxerChannelName') || undefined,
			kind: m.kind === 'voice' ? 'voice' : 'text',
			enabled: false, // import never auto-enables
			direction: m.direction === 'discord-to-fluxer' || m.direction === 'fluxer-to-discord' ? m.direction : 'both',
		} as BridgeMapping;
	});
}
export function voiceRelayMapping(mappings: ReadonlyArray<BridgeMapping>, discordChannelId: string): BridgeMapping | null {
	return mappings.find((m) => m.enabled && m.kind === 'voice' && m.discordChannelId === discordChannelId) ?? null;
}
