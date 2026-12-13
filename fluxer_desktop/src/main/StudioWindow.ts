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

<h2>ミキサー</h2>
<p class="note">ソース毎のフェーダー／ミュート／ソロ／パン。保存するとプロファイルへ反映されます。</p>
<div id="mixer"></div>
<button id="save-mixer">ミキサーを保存</button>
<p id="mixer-result"></p>

<h2>VST3チェーン（最大16段）</h2>
<p class="note">通話していない時は全プラグインがバイパス＋アンロードされ、CPU/メモリを占有しません。クラッシュしたプラグインはブラックリスト化され、その段だけバイパスされます。</p>
<button id="scan-vst3">VST3をスキャン</button>
<select id="vst3-found"></select>
<button id="add-vst3">チェーンに追加</button>
<div id="vst3-chain"></div>
<p class="note" id="vst3-latency"></p>
<p class="note" id="blacklist"></p>
<button id="clear-blacklist">ブラックリストを解除</button>
<button id="save-vst3">VST3チェーンを保存</button>
<p id="vst3-result"></p>

<h2>シーン</h2>
<div id="scenes"></div>

<h2>通話テスト（機能有効化）</h2>
<p class="note">テスト時は各機能を有効化して動作確認できます。有効化すると電源プランが切り替わり、VST3チェーン・DAWキャプチャ・Discord送信がアクティブになります。</p>
<label><input type="checkbox" id="test-call"> 通話中（VST3チェーン・Voice FX 有効）</label>
<label><input type="checkbox" id="test-live"> Live共有中（DAWキャプチャ・シーン合成 有効）</label>
<label><input type="checkbox" id="test-discord"> Discord送信中（Botアダプタ 有効）</label>
<button id="test-all-on">全機能を有効化</button>
<button id="test-all-off">全て無効化（通話外・低CPU）</button>
<button id="test-tone">左右テストトーン再生（L→R）</button>
<p class="note" id="power"></p>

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

function renderMixer() {
  $('mixer').innerHTML = profile.strips.map((strip, i) => {
    const src = profile.sources.find(s => s.id === strip.sourceId);
    return '<div style="border:1px solid #ddd;padding:10px;margin:8px 0">' +
      '<strong>' + (src ? src.name : strip.sourceId) + '</strong>' +
      '<label>ゲイン dB <input type="range" min="-60" max="12" step="0.5" value="' + strip.gainDb + '" data-strip="' + i + '" data-field="gainDb"></label>' +
      '<label>パン <input type="range" min="-1" max="1" step="0.05" value="' + strip.pan + '" data-strip="' + i + '" data-field="pan"></label>' +
      '<label><input type="checkbox" ' + (strip.muted ? 'checked' : '') + ' data-strip="' + i + '" data-field="muted"> ミュート</label>' +
      '<label><input type="checkbox" ' + (strip.solo ? 'checked' : '') + ' data-strip="' + i + '" data-field="solo"> ソロ</label></div>';
  }).join('');
  $('mixer').querySelectorAll('input').forEach(el => {
    el.oninput = () => {
      const strip = profile.strips[Number(el.dataset.strip)];
      const field = el.dataset.field;
      strip[field] = el.type === 'checkbox' ? el.checked : Number(el.value);
    };
  });
}
$('save-mixer').onclick = async () => {
  const result = await api.saveProfile(profile);
  profile = result.profile;
  $('mixer-result').textContent = result.problems.length ? '保存しました（警告: ' + result.problems.join(' / ') + '）' : '保存しました。';
  $('mixer-result').className = 'ok';
};
let foundPlugins = [];
function renderChain() {
  const slots = profile.voiceFx.vst3Slots;
  $('vst3-chain').innerHTML = slots.length ? slots.map((slot, i) =>
    '<div style="border:1px solid #ddd;padding:8px;margin:6px 0">' + (i + 1) + '. <strong>' + slot.name + '</strong> ' +
    '<span class="note">' + slot.path + '</span><br>' +
    '<button data-act="bypass" data-i="' + i + '">' + (slot.bypassed ? 'バイパス解除' : 'バイパス') + '</button>' +
    '<button data-act="up" data-i="' + i + '">↑</button>' +
    '<button data-act="down" data-i="' + i + '">↓</button>' +
    '<button data-act="remove" data-i="' + i + '">削除</button></div>').join('')
    : '<p class="note">プラグイン未追加</p>';
  $('vst3-latency').textContent = '合計レイテンシはネイティブ音声エンジン接続時に申告・表示され、Mix/画面共有とのズレ補正に使われます。';
  $('blacklist').textContent = profile.vst3Blacklist && profile.vst3Blacklist.length
    ? 'ブラックリスト: ' + profile.vst3Blacklist.join(', ') : 'ブラックリスト: なし';
  $('vst3-chain').querySelectorAll('button').forEach(btn => {
    btn.onclick = () => {
      const i = Number(btn.dataset.i);
      const slots = profile.voiceFx.vst3Slots;
      if (btn.dataset.act === 'bypass') slots[i].bypassed = !slots[i].bypassed;
      if (btn.dataset.act === 'remove') slots.splice(i, 1);
      if (btn.dataset.act === 'up' && i > 0) [slots[i-1], slots[i]] = [slots[i], slots[i-1]];
      if (btn.dataset.act === 'down' && i < slots.length - 1) [slots[i+1], slots[i]] = [slots[i], slots[i+1]];
      renderChain();
    };
  });
}
$('scan-vst3').onclick = async () => {
  foundPlugins = await api.scanVst3([]);
  $('vst3-found').innerHTML = foundPlugins.map((p, i) => '<option value="' + i + '">' + p.name + '</option>').join('');
  $('vst3-result').textContent = foundPlugins.length + ' 件見つかりました。';
};
$('add-vst3').onclick = () => {
  const found = foundPlugins[Number($('vst3-found').value)];
  if (!found) return;
  if (profile.voiceFx.vst3Slots.length >= 16) {
    $('vst3-result').textContent = '最大16段までです。';
    $('vst3-result').className = 'err';
    return;
  }
  profile.voiceFx.vst3Slots.push({
    id: 'slot-' + Date.now(), classId: found.classId ?? null, name: found.name,
    path: found.path, enabled: true, bypassed: false, stateBase64: null,
  });
  renderChain();
};
$('save-vst3').onclick = async () => {
  const result = await api.saveProfile(profile);
  profile = result.profile;
  $('vst3-result').textContent = '保存しました。';
  $('vst3-result').className = 'ok';
  renderChain();
};
$('clear-blacklist').onclick = async () => {
  const result = await api.clearBlacklist();
  profile = result.profile;
  renderChain();
};
function renderScenes() {
  $('scenes').innerHTML = profile.scenes.length ? profile.scenes.map(scene =>
    '<div style="border:1px solid #ddd;padding:8px;margin:6px 0">' +
    (profile.activeSceneId === scene.id ? '● ' : '○ ') + '<strong>' + scene.name + '</strong> ' +
    '<span class="note">ソース ' + scene.sources.length + ' 件</span></div>').join('')
    : '<p class="note">シーン未作成（シーン編集UIは次の作業です）</p>';
}
async function renderPower() {
  const plan = await api.updateActivity({
    inCall: $('test-call').checked,
    liveSharing: $('test-live').checked,
    discordSending: $('test-discord').checked,
    studioUiVisible: true,
  });
  $('power').textContent = '現在の電源プラン: VST3 ' + (plan.vst3Active ? '有効' : '全バイパス（通話外）') +
    ' / DAWキャプチャ ' + (plan.dawCaptureActive ? '有効' : '停止') +
    ' / メーター ' + plan.meterFps + 'fps';
}
['test-call', 'test-live', 'test-discord'].forEach(id => { $(id).onchange = renderPower; });
$('test-all-on').onclick = async () => {
  $('test-call').checked = true; $('test-live').checked = true; $('test-discord').checked = true;
  await renderPower();
};
$('test-all-off').onclick = async () => {
  $('test-call').checked = false; $('test-live').checked = false; $('test-discord').checked = false;
  await renderPower();
};
$('test-tone').onclick = async () => {
  const ctx = new AudioContext({sampleRate: 48000});
  for (const pan of [-1, 1]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const panner = ctx.createStereoPanner();
    osc.frequency.value = pan < 0 ? 440 : 660;
    gain.gain.value = 0.15;
    panner.pan.value = pan;
    osc.connect(gain).connect(panner).connect(ctx.destination);
    osc.start();
    await new Promise(r => setTimeout(r, 700));
    osc.stop();
  }
  await ctx.close();
};
const origInit = init;
init = async () => { await origInit(); renderMixer(); renderChain(); renderScenes(); await renderPower(); };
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
