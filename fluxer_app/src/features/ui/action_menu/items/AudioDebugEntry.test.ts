// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

/**
 * Audit B wiring: the 音声デバッグ popup entry must be
 * reachable without developer mode in Fluxer (user / guild
 * member / group-DM / voice-participant menus) and inside
 * Discord mode, while record debug stays developer-gated.
 * Source-level because these menus need the full app shell
 * to render; the guard being absent around the entry is the
 * regression being pinned.
 */
function source(relative: string): string {
	// Windows checkout is CRLF; wiring assertions are LF-shaped.
	return readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const ENTRY = '<AudioDebugMenuSection';

describe('audio debug entry reachability (no developer mode)', () => {
	it('record debug no longer bundles the audio entry', () => {
		const debugItems = source('./DebugMenuItems.tsx');
		expect(debugItems).not.toContain(ENTRY);
		expect(debugItems).not.toContain("from '@app/features/ui/action_menu/items/AudioDebugMenuSection'");
	});

	it.each([
		['../UserContextMenu.tsx'],
		['../GuildMemberContextMenu.tsx'],
		['../GroupDMContextMenu.tsx'],
	])('%s renders the entry outside the developerMode guard', (file) => {
		const text = source(file);
		const entryAt = text.indexOf(ENTRY);
		expect(entryAt).toBeGreaterThan(-1);
		// The entry line itself is not inside a
		// `{developerMode && (` block: the nearest guard
		// opener before it must already be closed.
		const before = text.slice(0, entryAt);
		const lastGuard = before.lastIndexOf('{developerMode && (');
		const lastClose = before.lastIndexOf(')}');
		expect(lastClose).toBeGreaterThan(lastGuard);
		expect(text.slice(entryAt, entryAt + 120)).not.toContain('developerMode');
	});

	it('voice participant menu pushes the entry unconditionally', () => {
		const text = source('./VoiceParticipantMenuData.tsx');
		const entryAt = text.indexOf("id: 'audio-debug'");
		expect(entryAt).toBeGreaterThan(-1);
		// Debug user stays inside `if (developerMode) { ... }`
		// and that block closes before the audio entry push.
		const guardAt = text.lastIndexOf('if (developerMode) {', entryAt);
		expect(guardAt).toBeGreaterThan(-1);
		expect(text.slice(guardAt, entryAt)).toContain('DEBUG_USER_DESCRIPTOR');
		expect(text.slice(guardAt, entryAt)).toContain('\n\t\t}\n');
	});

	it('Discord mode header carries the entry', () => {
		const text = source('../../../voice/components/discord/DiscordMode.tsx');
		expect(text).toContain('<AudioDebugMenuSection inline');
		expect(text).toContain('discord.mode.audio-debug');
	});
});

describe('audio debug summary wiring (capture/engine + scope-pure Discord)', () => {
	it('popup summary uses the upstream and Discord builders, no cumulative re-derivation', () => {
		const text = source('./AudioDebugMenuSection.tsx');
		expect(text).toContain('...audioDebugEngineUpstreamColumns(engine.snapshot)');
		expect(text).toContain('...audioDebugDiscordChainColumns(engine.snapshot)');
		// The old inline chains mixed cumulative bus-252/tap
		// fields into the episode columns; they must not return.
		expect(text).not.toContain('bus252Receive?.routingOfferedFrames');
		expect(text).not.toContain('discordSend?.generatedFrames');
		expect(text).not.toContain("label: 'Discord受信main'");
	});
});

describe('audio debug read deadline terminal (popup close while hung)', () => {
	it('deadline counts the timeout even after cleanup bumped the generation', () => {
		const text = source('./AudioDebugMenuSection.tsx');
		const deadlineAt = text.indexOf('const deadline = window.setTimeout');
		expect(deadlineAt).toBeGreaterThan(-1);
		const block = text.slice(deadlineAt, deadlineAt + 900);
		// The old generation guard returned before counting:
		// attempts with no terminal for a read hung past close.
		expect(block).not.toContain('if (own !== generation) return;');
		expect(block).toContain('timeouts: prev.timeouts + 1');
		// A superseded timeout counts but must not regress a
		// reopened popup\'s newer shown state.
		expect(block).toContain('superseded ? {} :');
	});
});

describe('long-term debug log records live counters', () => {
	it('the 60 s append reads the live text, not the frozen display', () => {
		const text = source('./AudioDebugMenuSection.tsx');
		expect(text).toContain('liveTextRef.current = liveText;');
		expect(text).toContain('debugLogAppend?.(liveTextRef.current, trigger)');
		// Cadence vs open vs copy must be separable in the log header.
		expect(text).toContain("append('open')");
		expect(text).toContain("append('periodic')");
		expect(text).toContain("debugLogAppend?.(shownText, 'copy')");
		// Pausing the popup must not append the same frozen
		// snapshot under fresh timestamps all night.
		expect(text).not.toContain('shownTextRef');
	});
});
