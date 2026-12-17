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
