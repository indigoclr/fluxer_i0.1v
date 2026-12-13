// SPDX-License-Identifier: AGPL-3.0-or-later

import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {app, BrowserWindow, dialog} from 'electron';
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
<p class="note" id="engine-status">音声エンジン: 状態を確認中…</p>
<p id="engine-silence" class="err" style="display:none;border:1px solid #b00020;padding:8px"></p>
<p class="note" id="engine-latency"></p>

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
<label>新しいシーン名 <input type="text" id="new-scene-name" placeholder="シーン名"></label>
<button id="add-scene">シーンを追加</button>
<button id="save-scenes">シーンを保存</button>
<p id="scenes-result"></p>

<h2>通話テスト（機能有効化）</h2>
<p class="note">テスト時は各機能を有効化して動作確認できます。有効化すると電源プランが切り替わり、VST3チェーン・DAWキャプチャ・Discord送信がアクティブになります。</p>
<label><input type="checkbox" id="test-call"> 通話中（VST3チェーン・Voice FX 有効）</label>
<label><input type="checkbox" id="test-live"> Live共有中（DAWキャプチャ・シーン合成 有効）</label>
<label><input type="checkbox" id="test-discord"> Discord送信中（Botアダプタ 有効）</label>
<button id="test-all-on">全機能を有効化</button>
<button id="test-all-off">全て無効化（通話外・低CPU）</button>
<button id="test-tone">左右テストトーン再生（L→R）</button>
<p class="note" id="power"></p>

<h2>音声・配信設定</h2>
<label>デバイス サンプルレート（内部処理は常時48kHzステレオ）
<select id="set-rate">
<option value="auto">自動（デバイス追従）</option>
<option value="44100">44.1kHz</option>
<option value="48000">48kHz</option>
<option value="96000">96kHz</option>
</select></label>
<label><input type="checkbox" id="set-separate"> 声（モノ）とMix（ステレオ）を別トラックで送信</label>
<label><input type="checkbox" id="set-music"> 音楽用高音質プリセット（forceStereo・DTX無効）</label>
<label>レイテンシ補正 ms <input type="number" id="set-latency" min="0" max="1000" step="1"></label>
<label><input type="checkbox" id="set-silence"> 無音警告（ASIO盲点）を表示</label>
<label>無音しきい値 dB <input type="number" id="set-silence-db" min="-90" max="-30" step="1"></label>
<label>無音警告までの時間 ms <input type="number" id="set-silence-ms" min="500" max="30000" step="500"></label>
<label>電源管理の停止猶予 ms <input type="number" id="set-grace" min="0" max="60000" step="1000"></label>
<label>メーター fps <input type="number" id="set-meter" min="0" max="60" step="1"></label>
<label>DAW入力チャンネルペア開始番号 <input type="number" id="set-dawpair" min="0" max="62" step="2"></label>
<label>Discord送信ゲイン dB <input type="number" id="set-discord-gain" min="-60" max="12" step="0.5"></label>

<h2>ゲート設定（内蔵音声処理はゲートのみ）</h2>
<p class="note">ゲイン・HPF・EQ・コンプレッサー・リミッターは軽量化のため削除しました。それ以上はVST3チェーンで処理してください。</p>
<label><input type="checkbox" id="set-gate-enabled"> ゲート有効</label>
<label>しきい値 dB <input type="number" id="set-gate-threshold" min="-80" max="0" step="1"></label>
<label>アタック ms <input type="number" id="set-gate-attack" min="0" max="100" step="1"></label>
<label>ホールド ms <input type="number" id="set-gate-hold" min="0" max="1000" step="10"></label>
<label>リリース ms <input type="number" id="set-gate-release" min="10" max="2000" step="10"></label>
<label><input type="checkbox" id="set-vfx-bypass"> ゲートをバイパス</label>
<label>Dry/Wet <input type="range" id="set-vfx-drywet" min="0" max="1" step="0.05"></label>

<h2>シーン・画質設定</h2>
<label>幅 px <input type="number" id="set-width" min="320" max="3840" step="2"></label>
<label>高さ px <input type="number" id="set-height" min="240" max="2160" step="2"></label>
<label>fps <input type="number" id="set-fps" min="1" max="60" step="1"></label>
<label>映像ビットレート kbps <input type="number" id="set-vbitrate" min="500" max="20000" step="100"></label>
<label>音声ビットレート kbps <input type="number" id="set-abitrate" min="64" max="510" step="16"></label>
<button id="save-settings">設定を保存</button>
<p id="settings-result"></p>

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
    '<button data-act="editor" data-i="' + i + '" data-slot="' + String(slot.id).replace(/"/g, '') + '">エディタを開く</button>' +
    '<button data-act="bypass" data-i="' + i + '">' + (slot.bypassed ? 'バイパス解除' : 'バイパス') + '</button>' +
    '<button data-act="up" data-i="' + i + '">↑</button>' +
    '<button data-act="down" data-i="' + i + '">↓</button>' +
    '<button data-act="remove" data-i="' + i + '">削除</button></div>').join('')
    : '<p class="note">プラグイン未追加</p>';
  $('vst3-latency').textContent = '合計レイテンシはネイティブ音声エンジン接続時に申告・表示され、Mix/画面共有とのズレ補正に使われます。';
  $('blacklist').textContent = profile.vst3Blacklist && profile.vst3Blacklist.length
    ? 'ブラックリスト: ' + profile.vst3Blacklist.join(', ') : 'ブラックリスト: なし';
  $('vst3-chain').querySelectorAll('button').forEach(btn => {
    btn.onclick = async () => {
      const i = Number(btn.dataset.i);
      if (btn.dataset.act === 'editor') {
        $('vst3-result').textContent = 'エディタを開いています…（エンジン未起動の場合は起動します）';
        const result = await api.openEditor(btn.dataset.slot);
        $('vst3-result').textContent = result.ok ? 'エディタを開きました。' : result.error;
        $('vst3-result').className = result.ok ? 'ok' : 'err';
        return;
      }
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
function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}
function renderScenes() {
  const sourceOptions = (selectedId) => profile.sources.map(src =>
    '<option value="' + esc(src.id) + '"' + (src.id === selectedId ? ' selected' : '') + '>' +
    esc(src.name) + ' (' + esc(src.kind) + ')</option>').join('');
  $('scenes').innerHTML = profile.scenes.length ? profile.scenes.map((scene, si) =>
    '<div style="border:1px solid #ddd;padding:8px;margin:6px 0">' +
    (profile.activeSceneId === scene.id ? '● ' : '○ ') +
    '<input type="text" data-scene-name="' + si + '" value="' + esc(scene.name) + '"> ' +
    '<button data-scene-activate="' + si + '">アクティブにする</button> ' +
    '<button data-scene-remove="' + si + '">シーン削除</button>' +
    '<div>' + (scene.placements.length ? scene.placements.map((pl, pi) =>
      '<div><label><input type="checkbox" data-pl-visible="' + si + ':' + pi + '"' +
      (pl.visible ? ' checked' : '') + '> 表示</label> ' +
      '<select data-pl-source="' + si + ':' + pi + '">' + sourceOptions(pl.sourceId) + '</select> ' +
      '<button data-pl-remove="' + si + ':' + pi + '">ソース削除</button></div>').join('')
      : '<p class="note">ソース未配置</p>') + '</div>' +
    '<button data-pl-add="' + si + '">ソースを追加</button>' +
    '</div>').join('')
    : '<p class="note">シーン未作成</p>';
  document.querySelectorAll('[data-scene-name]').forEach(el => {
    el.onchange = () => { profile.scenes[Number(el.dataset.sceneName)].name = el.value; };
  });
  document.querySelectorAll('[data-scene-activate]').forEach(el => {
    el.onclick = () => {
      profile.activeSceneId = profile.scenes[Number(el.dataset.sceneActivate)].id;
      renderScenes();
    };
  });
  document.querySelectorAll('[data-scene-remove]').forEach(el => {
    el.onclick = () => {
      const removed = profile.scenes.splice(Number(el.dataset.sceneRemove), 1)[0];
      if (profile.activeSceneId === removed.id) {
        profile.activeSceneId = profile.scenes.length ? profile.scenes[0].id : null;
      }
      renderScenes();
    };
  });
  document.querySelectorAll('[data-pl-add]').forEach(el => {
    el.onclick = () => {
      const scene = profile.scenes[Number(el.dataset.plAdd)];
      const source = profile.sources.find(src => !scene.placements.some(pl => pl.sourceId === src.id))
        || profile.sources[0];
      if (!source) return;
      scene.placements.push({
        sourceId: source.id, visible: true,
        x: 0, y: 0,
        width: profile.settings.sceneWidth || 1920,
        height: profile.settings.sceneHeight || 1080,
      });
      renderScenes();
    };
  });
  document.querySelectorAll('[data-pl-remove]').forEach(el => {
    el.onclick = () => {
      const parts = el.dataset.plRemove.split(':').map(Number);
      profile.scenes[parts[0]].placements.splice(parts[1], 1);
      renderScenes();
    };
  });
  document.querySelectorAll('[data-pl-visible]').forEach(el => {
    el.onchange = () => {
      const parts = el.dataset.plVisible.split(':').map(Number);
      profile.scenes[parts[0]].placements[parts[1]].visible = el.checked;
    };
  });
  document.querySelectorAll('[data-pl-source]').forEach(el => {
    el.onchange = () => {
      const parts = el.dataset.plSource.split(':').map(Number);
      profile.scenes[parts[0]].placements[parts[1]].sourceId = el.value;
    };
  });
}
$('add-scene').onclick = () => {
  const name = $('new-scene-name').value.trim() || ('シーン ' + (profile.scenes.length + 1));
  profile.scenes.push({id: 'scene-' + Date.now(), name, placements: []});
  $('new-scene-name').value = '';
  renderScenes();
};
$('save-scenes').onclick = async () => {
  const result = await api.saveProfile(profile);
  profile = result.profile;
  $('scenes-result').textContent = '保存しました。';
  $('scenes-result').className = 'ok';
  renderScenes();
};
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
function renderSettings() {
  const st = profile.settings;
  $('set-rate').value = String(st.deviceSampleRate);
  $('set-separate').checked = st.publishSeparateTracks;
  $('set-music').checked = st.musicPreset;
  $('set-latency').value = st.latencyCompensationMs;
  $('set-silence').checked = st.silenceWarningEnabled;
  $('set-silence-db').value = st.silenceThresholdDb;
  $('set-silence-ms').value = st.silenceWarnAfterMs;
  $('set-grace').value = st.powerGraceMs;
  $('set-meter').value = st.meterFps;
  $('set-dawpair').value = st.dawChannelPairStart;
  $('set-discord-gain').value = st.discordGainDb;
  $('set-vfx-bypass').checked = st.voiceFxBypassed;
  $('set-gate-enabled').checked = st.gateEnabled;
  $('set-gate-threshold').value = st.gateThresholdDb;
  $('set-gate-attack').value = st.gateAttackMs;
  $('set-gate-hold').value = st.gateHoldMs;
  $('set-gate-release').value = st.gateReleaseMs;
  $('set-vfx-drywet').value = st.voiceFxDryWet;
  $('set-width').value = st.sceneWidth;
  $('set-height').value = st.sceneHeight;
  $('set-fps').value = st.sceneFps;
  $('set-vbitrate').value = st.videoBitrateKbps;
  $('set-abitrate').value = st.audioBitrateKbps;
}
$('save-settings').onclick = async () => {
  const rate = $('set-rate').value;
  profile.settings = {
    deviceSampleRate: rate === 'auto' ? 'auto' : Number(rate),
    publishSeparateTracks: $('set-separate').checked,
    musicPreset: $('set-music').checked,
    latencyCompensationMs: Number($('set-latency').value),
    silenceWarningEnabled: $('set-silence').checked,
    silenceThresholdDb: Number($('set-silence-db').value),
    silenceWarnAfterMs: Number($('set-silence-ms').value),
    powerGraceMs: Number($('set-grace').value),
    meterFps: Number($('set-meter').value),
    dawChannelPairStart: Number($('set-dawpair').value),
    discordGainDb: Number($('set-discord-gain').value),
    voiceFxBypassed: $('set-vfx-bypass').checked,
    voiceFxDryWet: Number($('set-vfx-drywet').value),
    gateEnabled: $('set-gate-enabled').checked,
    gateThresholdDb: Number($('set-gate-threshold').value),
    gateAttackMs: Number($('set-gate-attack').value),
    gateHoldMs: Number($('set-gate-hold').value),
    gateReleaseMs: Number($('set-gate-release').value),
    sceneWidth: Number($('set-width').value),
    sceneHeight: Number($('set-height').value),
    sceneFps: Number($('set-fps').value),
    videoBitrateKbps: Number($('set-vbitrate').value),
    audioBitrateKbps: Number($('set-abitrate').value),
  };
  profile.voiceFx.bypassed = profile.settings.voiceFxBypassed;
  profile.voiceFx.dryWet = profile.settings.voiceFxDryWet;
  profile.voiceFx.processors = [{
    id: 'gate', kind: 'gate', enabled: profile.settings.gateEnabled,
    params: {
      thresholdDb: profile.settings.gateThresholdDb,
      attackMs: profile.settings.gateAttackMs,
      holdMs: profile.settings.gateHoldMs,
      releaseMs: profile.settings.gateReleaseMs,
    },
  }];
  profile.dawShare.channelPair = [profile.settings.dawChannelPairStart, profile.settings.dawChannelPairStart + 1];
  profile.discord.gainDb = profile.settings.discordGainDb;
  const result = await api.saveProfile(profile);
  profile = result.profile;
  $('settings-result').textContent = '保存しました。';
  $('settings-result').className = 'ok';
};
async function refreshEngine() {
  try {
    const s = await api.engineStatus();
    $('engine-status').textContent = !s.binaryPath
      ? '音声エンジン: ' + (s.lastError || 'バイナリが見つかりません')
      : s.running
        ? '音声エンジン: ' + (s.ready ? '動作中' : '起動中…') +
          (s.version ? ' v' + s.version : '') + (s.platform ? ' (' + s.platform + ')' : '') +
          (s.restartCount ? ' / 再起動 ' + s.restartCount + ' 回' : '') +
          (s.levels ? ' / レベル 声 ' + s.levels.voiceDb.toFixed(1) + 'dB Live L ' +
            s.levels.liveLeftDb.toFixed(1) + 'dB R ' + s.levels.liveRightDb.toFixed(1) + 'dB' : '')
        : '音声エンジン: 停止中（通話・共有・Discord送信で自動起動、通話外はCPU/メモリを占有しません）';
    $('engine-status').className = s.binaryPath && (!s.lastError || s.ready) ? 'note' : 'err';
    const silence = $('engine-silence');
    if (s.silenceWarning && s.silenceWarning.silent) {
      silence.textContent = '⚠ 無音警告: ' + (s.silenceWarning.message ||
        'DAW Share入力が無音です。ASIO出力のDAWはWASAPIループバックで取得できません。IFのループバック入力ペアを選んでください。');
      silence.style.display = 'block';
    } else {
      silence.style.display = 'none';
    }
    $('engine-latency').textContent = s.latency
      ? 'VST3合計レイテンシ: ' + s.latency.totalMs.toFixed(2) + 'ms（' + s.latency.totalSamples + ' samples）' +
        (s.latency.slots.some(slot => slot.failed)
          ? ' / 読み込み失敗スロット: ' + s.latency.slots.filter(slot => slot.failed).length + ' 件（バイパス中）' : '')
      : '';
    if (s.latency) {
      $('vst3-latency').textContent = '合計レイテンシ: ' + s.latency.totalMs.toFixed(2) + 'ms（' +
        s.latency.totalSamples + ' samples @48kHz）。Mix/画面共有とのズレ補正に使われます。';
    }
  } catch {
    $('engine-status').textContent = '音声エンジン: 状態を取得できませんでした。';
  }
}
const origInit = init;
init = async () => { await origInit(); renderMixer(); renderChain(); renderScenes(); renderSettings(); await renderPower(); await refreshEngine(); setInterval(refreshEngine, 1000); };
init();
</script></body></html>`;
}

function studioPreloadPath(): string {
	const candidates = [
		join(__dirname, '..', 'preload', 'studio.cjs'),
		join(__dirname, '..', '..', 'preload', 'studio.cjs'),
		join(app.getAppPath(), 'dist', 'preload', 'studio.cjs'),
		join(process.resourcesPath, 'app.asar', 'dist', 'preload', 'studio.cjs'),
	];
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function openStudioWindow(): void {
	if (!app.isReady()) {
		void app.whenReady().then(() => openStudioWindow());
		return;
	}
	if (studioWindow != null && !studioWindow.isDestroyed()) {
		studioWindow.show();
		studioWindow.focus();
		return;
	}
	try {
		studioWindow = new BrowserWindow({
			width: 860,
			height: 960,
			show: true,
			title: 'Fluxer Studio 設定',
			webPreferences: {
				preload: studioPreloadPath(),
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
	} catch (error) {
		dialog.showErrorBox(
			'Fluxer Studio 設定を開けませんでした',
			error instanceof Error ? error.message : String(error),
		);
	}
}
