// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const modeSource = () => readFileSync(new URL('./DiscordMode.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const modeCss = () => readFileSync(new URL('./DiscordMode.module.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pttSource = () => readFileSync(new URL('./DiscordPushToTalkToggle.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** Slice between two markers (both must exist, in order). */
function between(source: string, start: string, end: string): string {
	const from = source.indexOf(start);
	const to = source.indexOf(end, from + start.length);
	expect(from, `missing marker: ${start}`).toBeGreaterThanOrEqual(0);
	expect(to, `missing marker after ${start}: ${end}`).toBeGreaterThan(from);
	return source.slice(from, to);
}

describe('Discord mode colours', () => {
	it('reassigns surface/rail/header/member/muted to the unified variables', () => {
		const css = modeCss();
		expect(css).toContain('--discord-surface: var(--background-secondary);');
		expect(css).toContain('--discord-rail: var(--background-secondary);');
		expect(css).toContain('--discord-header: var(--background-secondary-lighter);');
		expect(css).toContain('--discord-muted: var(--text-tertiary-muted);');
		expect(css).not.toContain('--discord-surface: var(--background-primary)');
		expect(css).not.toContain('--discord-rail: var(--background-tertiary)');
		expect(css).not.toContain('--discord-header: var(--background-channel-header)');
		expect(css).not.toContain('--discord-muted: var(--text-secondary)');
		const memberList = between(css, '.memberList {', '}');
		expect(memberList).toContain('background: var(--background-secondary-lighter)');
	});

	it('.body has no max-width cap', () => {
		const body = between(modeCss(), '\n.body {', '\n}');
		expect(body).not.toContain('max-width');
	});
});

describe('Discord center chat is always expanded', () => {
	it('has no collapse toggle, state or collapsed classes', () => {
		const source = modeSource();
		const css = modeCss();
		for (const gone of [
			'setCenterOpen', 'const [centerOpen', 'shouldOpenDiscordCenter', 'DiscordCenterOpenTrigger',
			'discord.mode.center-toggle', 'チャットを格納', '操作を開く', 'hidden={!centerOpen}',
			'layoutCenterCollapsed', 'bodyCollapsed',
		]) {
			expect(source, gone).not.toContain(gone);
		}
		for (const gone of ['.layoutCenterCollapsed', '.bodyCollapsed', '.centerToggle', '.centerContent[hidden]']) {
			expect(css, gone).not.toContain(gone);
		}
		expect(source).toContain('<div className={styles.layout} data-flx="discord.mode.layout">');
		expect(source).toContain('<div className={styles.body} data-flx="discord.mode.body">');
		expect(source).toContain('className={styles.centerContent} data-flx="discord.mode.center"');
	});

	it('proof/badge gates treat the center as unconditionally visible in main view', () => {
		const source = modeSource();
		// Open-destination suppression + history visibility.
		expect(source).toContain("view === 'main' && displayVisible && historyKey !== ''");
		expect(source).toContain("historyVisible: view === 'main' && displayVisible");
		// Render-proof effect has no collapse precondition.
		expect(source).toContain("if (view !== 'main' || historyKey === '' || historyChannelId !== historyKey) return;");
		// Proof-state model is fed a constant expanded center, and the
		// blocked banner de-duplication is unconditional.
		expect(source).toContain('historyKey, centerOpen: true, loading: historyLoading');
		expect(source).toContain("if (proofState.kind === 'blocked') return null;");
	});
});

describe('Discord DM list window', () => {
	it('is not in the channel sidebar and renders as its own window', () => {
		const source = modeSource();
		expect(source).not.toContain('discord.mode.sidebar.dm');
		const sidebar = between(source, 'data-flx="discord.mode.sidebar"', 'data-flx="discord.mode.user-panel"');
		expect(sidebar).not.toContain('ダイレクトメッセージ');
		expect(sidebar).not.toContain('dmMembers.map');
		const dmWindow = between(source, "view === 'main' && dmWindowOpen", 'data-flx="discord.mode.context-menu"');
		expect(dmWindow).toContain('dmMembers.map');
		expect(dmWindow).toContain('role="dialog"');
		expect(source).toContain("view === 'main' && dmWindowOpen && dmMembers.length > 0");
		// Selecting a DM closes the window; the chat is in the center.
		expect(source).toContain('setDmWindowOpen(false);');
		expect(source).toContain('onClick={() => openDm(m.id, true)}');
	});

	it('DM button is hidden when there is no DM list to open', () => {
		expect(modeSource()).toContain('{dmMembers.length > 0 && (');
	});
});

describe('Discord left-bottom layout', () => {
	it('orders PTT, then mixer, then DM, then settings gear in the user panel', () => {
		const source = modeSource();
		const panel = between(source, 'data-flx="discord.mode.user-panel"', 'data-flx="discord.mode.body"');
		const ptt = panel.indexOf('<DiscordPushToTalkToggle variant="user-panel" />');
		const mixer = panel.indexOf('<StudioMixerButton');
		const dm = panel.indexOf('data-flx="discord.mode.user-panel.dm"');
		const gear = panel.indexOf('data-flx="discord.mode.user-panel.settings"');
		expect(ptt).toBeGreaterThanOrEqual(0);
		expect(mixer).toBeGreaterThan(ptt);
		expect(dm).toBeGreaterThan(mixer);
		expect(gear).toBeGreaterThan(dm);
	});

	it('top header has no duplicate gear/mixer buttons', () => {
		const source = modeSource();
		const header = between(source, 'data-flx="discord.mode.header"', 'data-flx="discord.mode.layout"');
		expect(header).not.toContain('GearIcon');
		expect(header).not.toContain('StudioMixerButton');
		expect(header).not.toContain('discord.mode.settings-button');
		// Exactly one mixer button and one settings gear remain.
		expect(source.match(/<StudioMixerButton/g)).toHaveLength(1);
		expect(source.match(/data-flx="discord\.mode\.user-panel\.settings"/g)).toHaveLength(1);
	});

	it("PTT toggle renders no 'PTT' text", () => {
		expect(pttSource()).not.toContain('>PTT<');
		expect(pttSource()).not.toContain("styles.text}>PTT");
	});
});

describe('Discord chat has a single scroll surface', () => {
	it('message list is the only scroller in the chat column', () => {
		const css = modeCss();
		// Outer column does not scroll (was double with the list).
		const body = between(css, '\n.body {', '\n}');
		expect(body).toContain('overflow: hidden');
		expect(body).toContain('min-height: 0');
		expect(body).not.toContain('overflow-y: auto');
		// The list fills the remaining height; no 40vh cap.
		expect(css).toContain('.messageList { flex: 1; min-height: 0; overflow-y: auto; }');
		expect(css).not.toContain('max-height: 40vh');
		// Column chain passes the bounded height down to the list.
		expect(css).toContain('.centerContent { flex: 1; min-height: 0;');
		expect(css).toContain('.centerContent > .messageWrap { flex: 1; min-height: 0; }');
		expect(css).toContain('.messageWrap { position: relative; display: flex; flex-direction: column; }');
		// Composer is a fixed flex row, not sticky inside a scroller.
		expect(css).not.toContain('.composer { position: sticky');
		// Sidebar likewise: sidebarScroll only, no outer scroller.
		const sidebar = between(css, '.sidebar { width:', '}');
		expect(sidebar).toContain('overflow: hidden');
		expect(css).toContain('.sidebarScroll { flex: 1; min-height: 0; overflow-y: auto; }');
	});
	it('emoji picker grid is its only scroller (same-pattern sweep)', () => {
		const css = modeCss();
		expect(css).toContain('.centerContent > .emojiPicker { flex: 0 1 auto; min-height: 0; overflow: hidden; }');
		expect(css).not.toContain('.emojiPicker { flex: 0 1 auto; min-height: 0; overflow-y: auto; }');
		expect(css).toContain('.emojiGrid { display: flex; flex-wrap: wrap; gap: 0.375rem; max-height: 14rem; min-height: 0; overflow-y: auto;');
		// DM window and member list stay single scrollers too.
		expect(css).toContain('.dmWindowList { overflow-y: auto; min-height: 0;');
	});
});
