// SPDX-License-Identifier: AGPL-3.0-or-later

import {join} from 'node:path';
import {BrowserWindow} from 'electron';
import {DISCORD_SETUP_GUIDE_JA} from '@electron/studio/DiscordSetup';
import {PRO_TOOLS_SETUP_GUIDE_JA} from '@electron/studio/WindowsAudio';

/**
 * Studio settings window: Pro Tools Share input selection, Discord Bot
 * setup (token entry, invite URL, server/channel IDs) and portable
 * status. Self-contained HTML with a strict CSP and a minimal preload
 * bridge; the token field is write-only (never read back into the UI).
 */

let studioWindow: BrowserWindow | null = null;

function guideList(items: ReadonlyArray<string>): string {
	return `<ol>${items.map((item) => `<li>${item}</li>`).join('')}</ol>`;
}

function studioHtml(): string {
	return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Fluxer Studio 設定</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;line-height:1.6;color:#111;background:#fff}
h1{font-size:20px}h2{font-size:16px;margin-top:28px}
label{display:block;margin:10px 0 4px;font-weight:600}
input,select{width:100%;padding:8px;box-sizing:border-box}
button{margin:8px 8px 8px 0;padding:8px 16px;cursor:pointer}
.note{color:#555;font-size:13px}.ok{color:#0a7d2c}.err{color:#b00020}
ol{padding-left:20px}
</style></head><body>
<h1>Fluxer Studio 設定</h1>
<p class="note" id="portable"></p>

<h2>Pro Tools Share（仮想ミキサー入力）</h2>
${guideList(PRO_TOOLS_SETUP_GUIDE_JA)}
<button id="scan">入力デバイスを検出</button>
<label for="endpoint">Pro Tools の出力を受け取る入力</label>
<select id="endpoint"></select>
<p class="note" id="endpoint-note"></p>
<button id="apply-preset">この入力で共有を設定</button>
<p id="preset-result"></p>

<h2>Discord Bot 連携</h2>
${guideList(DISCORD_SETUP_GUIDE_JA)}
<label for="token">Botトークン（暗号化保存・再表示されません）</label>
<input id="token" type="password" autocomplete="off" placeholder="トークンを貼り付け">
<button id="save-token">トークンを保存</button>
<button id="clear-token">トークンを削除</button>
<p id="token-status"></p>
<label for="appid">Application ID</label>
<input id="appid" inputmode="numeric">
<button id="invite">招待URLを表示</button>
<p id="invite-url" class="note"></p>
<label for="guild">サーバーID</label>
<input id="guild" inputmode="numeric">
<label for="channel">ボイスチャンネルID</label>
<input id="channel" inputmode="numeric">
<button id="save-discord">Discord設定を保存</button>
<button id="connect-discord">接続テスト（ボイスチャンネルへ参加）</button>
<button id="disconnect-discord">切断</button>
<p id="discord-result"></p>

<script>
const api = window.fluxerStudio;
const $ = (id) => document.getElementById(id);
let endpoints = [];
let profile = null;
async function init() {
  const status = await api.portableStatus();
  $('portable').textContent = status.portable
    ? 'ポータブルモード: 設定と暗号化トークンはポータブルフォルダ内に保存されます。'
    : '通常モードで動作中です。';
  const loaded = await api.getProfile();
  profile = loaded.profile ?? loaded;
  $('appid').value = profile.discord.applicationId ?? '';
  $('guild').value = profile.discord.guildId ?? '';
  $('channel').value = profile.discord.voiceChannelId ?? '';
  await refreshTokenStatus();
}
async function refreshTokenStatus() {
  const s = await api.discordStatus();
  $('token-status').textContent = s.hasToken ? 'トークン保存済み（このPCで復号可能: ' + (s.decryptable ? 'はい' : 'いいえ。再入力してください') + '）' : 'トークン未保存';
  $('token-status').className = s.hasToken && s.decryptable ? 'ok' : 'note';
}
$('scan').onclick = async () => {
  try {
    await navigator.mediaDevices.getUserMedia({audio: true}).then(s => s.getTracks().forEach(t => t.stop()));
  } catch {}
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs = devices.filter(d => d.kind === 'audioinput')
    .map(d => ({id: d.deviceId, name: d.label || '（名称不明の入力）', channels: 2}));
  endpoints = await api.classifyEndpoints(inputs);
  $('endpoint').innerHTML = endpoints.map((e, i) =>
    '<option value="' + i + '">' + e.name + (e.hearsExclusiveDaw ? ' ★Pro Tools対応' : '') + '</option>').join('');
  updateNote();
};
function updateNote() {
  const e = endpoints[Number($('endpoint').value)];
  $('endpoint-note').textContent = e ? e.note : '';
}
$('endpoint').onchange = updateNote;
$('apply-preset').onclick = async () => {
  const e = endpoints[Number($('endpoint').value)];
  if (!e) return;
  const result = await api.applyProToolsPreset(e);
  profile = result.profile;
  $('preset-result').textContent = '設定しました。Pro Tools Share → Liveバス → Fluxer Live / Discord へ送られます（通話マイクには混ざりません）。';
  $('preset-result').className = 'ok';
};
$('save-token').onclick = async () => {
  const result = await api.setDiscordToken($('token').value);
  $('token').value = '';
  $('token-status').textContent = result.ok ? '保存しました。' : result.error;
  $('token-status').className = result.ok ? 'ok' : 'err';
  if (result.ok) await refreshTokenStatus();
};
$('clear-token').onclick = async () => { await api.clearDiscordToken(); await refreshTokenStatus(); };
$('invite').onclick = async () => {
  const result = await api.discordInviteUrl($('appid').value);
  $('invite-url').textContent = result.ok ? result.url : result.error;
};
$('save-discord').onclick = async () => {
  profile.discord = {...profile.discord,
    applicationId: $('appid').value || null,
    guildId: $('guild').value || null,
    voiceChannelId: $('channel').value || null};
  const result = await api.saveProfile(profile);
  profile = result.profile;
  $('discord-result').textContent = result.problems.length
    ? '保存しました（警告: ' + result.problems.join(' / ') + '）' : '保存しました。';
  $('discord-result').className = 'ok';
};
$('connect-discord').onclick = async () => {
  $('discord-result').textContent = '接続中…';
  const result = await api.discordConnect();
  $('discord-result').textContent = result.connected ? '接続しました。Liveバスの音声がDiscordへ送られます。' : result.error;
  $('discord-result').className = result.connected ? 'ok' : 'err';
};
$('disconnect-discord').onclick = async () => { await api.discordDisconnect(); $('discord-result').textContent = '切断しました。'; };
init();
</script></body></html>`;
}

export function openStudioWindow(): void {
	if (studioWindow != null && !studioWindow.isDestroyed()) {
		studioWindow.focus();
		return;
	}
	studioWindow = new BrowserWindow({
		width: 760,
		height: 900,
		title: 'Fluxer Studio 設定',
		webPreferences: {
			preload: join(__dirname, '..', 'preload', 'studio.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	studioWindow.setMenuBarVisibility(false);
	void studioWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(studioHtml())}`);
	studioWindow.on('closed', () => {
		studioWindow = null;
	});
}
