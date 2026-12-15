// SPDX-License-Identifier: AGPL-3.0-or-later

import {getDesktopDistributionPath} from '@electron/main/DesktopDistributionPath';
import {isWaylandCaptureSession, ozoneSelectionFromCommandLine} from '@electron/main/LinuxSession';
import {
	buildScreenRegionSelection,
	type RegionRect,
	type ScreenRegionSelection,
} from '@electron/main/RegionSelectGeometry';
import {app, BrowserWindow, ipcMain, screen} from 'electron';
import log from 'electron-log';

/**
 * Screenshot-style region selection (2026-12-15): one transparent
 * overlay window per display dims everything except the dragged
 * frame, exactly like an OS screenshot tool. Drag to draw, drag
 * inside to move, handles / Shift+arrows to resize, arrows to move,
 * Enter / double-click / 「共有開始」 to confirm, Esc / right-click /
 * 「キャンセル」 to cancel. The frame stays on one display; start the
 * drag on the monitor you want to share from. Coordinates leave this
 * module as DIP + native px + normalized fractions (DPI applied
 * once), so multi-monitor and mixed-DPI setups crop the area the
 * user actually framed.
 */

export type ScreenRegionSelectResult =
	| {readonly ok: true; readonly selection: ScreenRegionSelection}
	| {readonly ok: false; readonly cancelled: boolean; readonly error?: string};

const COMPLETE_CHANNEL = 'fluxer-studio:region-select-complete';
const CANCEL_CHANNEL = 'fluxer-studio:region-select-cancel';
/** Overlay windows must appear promptly; a hung load is a named failure. */
export const REGION_SELECT_LOAD_TIMEOUT_MS = 10_000;
/**
 * Overall selection deadline. Generous because the user is
 * framing the region, but finite: an abandoned overlay must
 * never hang the picker forever or share anything.
 */
export const REGION_SELECT_TIMEOUT_MS = 5 * 60_000;

interface OverlaySession {
	readonly windows: Map<number, {window: BrowserWindow; display: Electron.Display}>;
	readonly resolve: (result: ScreenRegionSelectResult) => void;
	finished: boolean;
	deadlineTimer: ReturnType<typeof setTimeout> | null;
	loadTimers: Array<ReturnType<typeof setTimeout>>;
}

let activeSession: OverlaySession | null = null;
let ipcRegistered = false;

function overlayHtml(scaleFactor: number): string {
	// The page is a fixed local document: no remote content, no node
	// integration, and the only bridge is RegionSelectPreload.
	return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:transparent;cursor:crosshair;
font-family:system-ui,sans-serif;user-select:none;-webkit-user-select:none}
#dim{position:fixed;inset:0;background:rgba(0,0,0,.45)}
#frame{position:fixed;display:none;border:2px solid #fff;outline:1px solid rgba(0,0,0,.6);
box-shadow:0 0 0 9999px rgba(0,0,0,.45);box-sizing:border-box;cursor:move}
#hint{position:fixed;top:24px;left:50%;transform:translateX(-50%);color:#fff;
background:rgba(0,0,0,.72);border-radius:8px;padding:8px 14px;font-size:14px;white-space:nowrap}
#size{position:fixed;display:none;color:#fff;background:rgba(0,0,0,.78);border-radius:6px;
padding:3px 8px;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
#bar{position:fixed;display:none;gap:8px}
#bar button{font-size:14px;padding:7px 16px;border-radius:8px;border:1px solid rgba(255,255,255,.5);
background:rgba(20,20,20,.88);color:#fff;cursor:pointer}
#bar button.primary{background:#5865f2;border-color:#5865f2}
.handle{position:absolute;width:12px;height:12px;background:#fff;border:1px solid rgba(0,0,0,.6);
border-radius:2px;box-sizing:border-box}
</style></head><body>
<div id="dim"></div><div id="frame"></div>
<div id="hint">ドラッグで共有する範囲を指定（Escでキャンセル）</div>
<div id="size"></div>
<div id="bar"><button id="cancel" type="button">キャンセル</button>
<button id="start" class="primary" type="button">共有開始</button></div>
<script>
const SCALE=${JSON.stringify(scaleFactor)};
const dim=document.getElementById('dim'),frame=document.getElementById('frame'),
hint=document.getElementById('hint'),size=document.getElementById('size'),bar=document.getElementById('bar');
let rect=null,drag=null;
const HANDLES=['nw','n','ne','e','se','s','sw','w'];
for(const h of HANDLES){const el=document.createElement('div');el.className='handle';el.dataset.handle=h;frame.appendChild(el);}
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
function render(){
 if(!rect){frame.style.display='none';size.style.display='none';bar.style.display='none';dim.style.display='block';return;}
 dim.style.display='none';frame.style.display='block';
 frame.style.left=rect.x+'px';frame.style.top=rect.y+'px';
 frame.style.width=rect.width+'px';frame.style.height=rect.height+'px';
 for(const el of frame.children){const h=el.dataset.handle;
  el.style.left=(h.includes('w')?-7:h.includes('e')?rect.width-7:rect.width/2-6)+'px';
  el.style.top=(h.includes('n')?-7:h.includes('s')?rect.height-7:rect.height/2-6)+'px';
  el.style.cursor=h+'-resize';}
 size.style.display='block';
 size.textContent=Math.round(rect.width*SCALE)+' × '+Math.round(rect.height*SCALE)+' px';
 size.style.left=rect.x+'px';
 size.style.top=Math.max(4,rect.y-28)+'px';
 bar.style.display='flex';
 bar.style.left=clamp(rect.x+rect.width-190,4,innerWidth-196)+'px';
 bar.style.top=(rect.y+rect.height+10<innerHeight-48?rect.y+rect.height+10:Math.max(4,rect.y-48))+'px';
 hint.textContent='ドラッグで移動・枠で調整／Enterまたは共有開始で決定（Escでキャンセル）';
}
function finish(){if(rect&&rect.width*SCALE>=16&&rect.height*SCALE>=16){window.fluxerRegionSelect.complete(rect);}else{hint.textContent='範囲が小さすぎます。もう少し大きくドラッグしてください（Escでキャンセル）';}}
document.getElementById('start').addEventListener('click',(e)=>{e.stopPropagation();finish();});
document.getElementById('cancel').addEventListener('click',(e)=>{e.stopPropagation();window.fluxerRegionSelect.cancel();});
addEventListener('contextmenu',(e)=>{e.preventDefault();window.fluxerRegionSelect.cancel();});
addEventListener('keydown',(e)=>{
 if(e.key==='Escape'){window.fluxerRegionSelect.cancel();return;}
 if(e.key==='Enter'){finish();return;}
 if(!rect||!e.key.startsWith('Arrow'))return;
 e.preventDefault();const step=e.altKey?10:1;
 const dx=e.key==='ArrowLeft'?-step:e.key==='ArrowRight'?step:0;
 const dy=e.key==='ArrowUp'?-step:e.key==='ArrowDown'?step:0;
 if(e.shiftKey){rect.width=clamp(rect.width+dx,16/SCALE,innerWidth-rect.x);
  rect.height=clamp(rect.height+dy,16/SCALE,innerHeight-rect.y);}
 else{rect.x=clamp(rect.x+dx,0,innerWidth-rect.width);
  rect.y=clamp(rect.y+dy,0,innerHeight-rect.height);}
 render();});
addEventListener('dblclick',finish);
addEventListener('pointerdown',(e)=>{
 if(e.button!==0||e.target.closest('#bar'))return;
 const handle=e.target.dataset&&e.target.dataset.handle;
 if(handle&&rect)drag={kind:'resize',handle,startX:e.clientX,startY:e.clientY,orig:{...rect}};
 else if(rect&&e.clientX>=rect.x&&e.clientX<=rect.x+rect.width&&e.clientY>=rect.y&&e.clientY<=rect.y+rect.height)
  drag={kind:'move',startX:e.clientX,startY:e.clientY,orig:{...rect}};
 else{drag={kind:'draw',startX:e.clientX,startY:e.clientY};rect=null;}
 render();});
addEventListener('pointermove',(e)=>{
 if(!drag)return;const dx=e.clientX-drag.startX,dy=e.clientY-drag.startY;
 if(drag.kind==='draw'){
  const x1=clamp(Math.min(drag.startX,e.clientX),0,innerWidth),x2=clamp(Math.max(drag.startX,e.clientX),0,innerWidth);
  const y1=clamp(Math.min(drag.startY,e.clientY),0,innerHeight),y2=clamp(Math.max(drag.startY,e.clientY),0,innerHeight);
  rect={x:x1,y:y1,width:x2-x1,height:y2-y1};}
 else if(drag.kind==='move'){rect={...drag.orig,
  x:clamp(drag.orig.x+dx,0,innerWidth-drag.orig.width),
  y:clamp(drag.orig.y+dy,0,innerHeight-drag.orig.height)};}
 else{const o=drag.orig;let{x,y,width,height}=o;const h=drag.handle;
  if(h.includes('e'))width=clamp(o.width+dx,16/SCALE,innerWidth-o.x);
  if(h.includes('s'))height=clamp(o.height+dy,16/SCALE,innerHeight-o.y);
  if(h.includes('w')){const nx=clamp(o.x+dx,0,o.x+o.width-16/SCALE);width=o.width+(o.x-nx);x=nx;}
  if(h.includes('n')){const ny=clamp(o.y+dy,0,o.y+o.height-16/SCALE);height=o.height+(o.y-ny);y=ny;}
  rect={x,y,width,height};}
 render();});
addEventListener('pointerup',()=>{
 if(drag&&drag.kind==='draw'&&rect&&(rect.width*SCALE<16||rect.height*SCALE<16))rect=null;
 drag=null;render();});
render();
</script></body></html>`;
}

function finishSession(result: ScreenRegionSelectResult): void {
	const session = activeSession;
	if (session == null || session.finished) return;
	session.finished = true;
	activeSession = null;
	if (session.deadlineTimer != null) clearTimeout(session.deadlineTimer);
	for (const timer of session.loadTimers) clearTimeout(timer);
	for (const {window} of session.windows.values()) {
		if (!window.isDestroyed()) window.close();
	}
	session.resolve(result);
}

function parseRect(raw: unknown): RegionRect | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	const values = [record.x, record.y, record.width, record.height];
	if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
	return {x: record.x as number, y: record.y as number, width: record.width as number, height: record.height as number};
}

function registerRegionSelectIpc(): void {
	if (ipcRegistered) return;
	ipcRegistered = true;
	ipcMain.on(COMPLETE_CHANNEL, (event, raw: unknown) => {
		const session = activeSession;
		const entry = session?.windows.get(event.sender.id);
		if (session == null || entry == null) return;
		const rect = parseRect(raw);
		const selection =
			rect == null
				? null
				: buildScreenRegionSelection(
						String(entry.display.id),
						rect,
						entry.display.size.width,
						entry.display.size.height,
						entry.display.scaleFactor || 1,
					);
		if (selection == null) {
			finishSession({ok: false, cancelled: false, error: '範囲が小さすぎます。もう一度ドラッグしてください。'});
			return;
		}
		finishSession({ok: true, selection});
	});
	ipcMain.on(CANCEL_CHANNEL, (event) => {
		if (activeSession?.windows.has(event.sender.id)) {
			finishSession({ok: false, cancelled: true});
		}
	});
}

/** Open the drag-frame overlay on every display; resolves once. */
export async function selectScreenRegion(): Promise<ScreenRegionSelectResult> {
	if (activeSession != null) return {ok: false, cancelled: false, error: '範囲指定は既に開いています。開いている範囲指定を完了またはキャンセルしてください。'};
	if (process.platform === 'linux' && isWaylandCaptureSession(ozoneSelectionFromCommandLine(app.commandLine))) {
		// Wayland forbids global-position transparent overlays and the
		// portal owns source choice; fail honestly instead of framing
		// a rectangle that cannot map to the captured surface.
		return {
			ok: false,
			cancelled: false,
			error: 'Waylandではドラッグ範囲指定に対応していません。画面全体またはウィンドウ共有を使ってください。',
		};
	}
	registerRegionSelectIpc();
	const displays = screen.getAllDisplays();
	if (displays.length === 0) return {ok: false, cancelled: false, error: 'ディスプレイが見つかりません。'};
	const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
	return new Promise<ScreenRegionSelectResult>((resolve) => {
		const session: OverlaySession = {
			windows: new Map(),
			resolve,
			finished: false,
			deadlineTimer: null,
			loadTimers: [],
		};
		session.deadlineTimer = setTimeout(() => {
			// Deadline expiry shares nothing and says so; the
			// overlay windows close with the session.
			finishSession({
				ok: false,
				cancelled: false,
				error: '範囲指定が時間切れになりました。何も共有されていません。もう一度お試しください。',
			});
		}, REGION_SELECT_TIMEOUT_MS);
		activeSession = session;
		try {
			for (const display of displays) {
				const window = new BrowserWindow({
					x: display.bounds.x,
					y: display.bounds.y,
					width: display.bounds.width,
					height: display.bounds.height,
					frame: false,
					transparent: true,
					backgroundColor: '#00000000',
					hasShadow: false,
					resizable: false,
					movable: false,
					minimizable: false,
					maximizable: false,
					fullscreenable: false,
					skipTaskbar: true,
					alwaysOnTop: true,
					focusable: true,
					show: false,
					webPreferences: {
						preload: getDesktopDistributionPath('preload', 'region-select.cjs'),
						contextIsolation: true,
						nodeIntegration: false,
						sandbox: true,
						webSecurity: true,
						spellcheck: false,
					},
				});
				session.windows.set(window.webContents.id, {window, display});
				window.setAlwaysOnTop(true, 'screen-saver');
				window.setVisibleOnAllWorkspaces(true, {visibleOnFullScreen: true});
				window.webContents.on('will-navigate', (event) => event.preventDefault());
				window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
				window.on('closed', () => {
					// A display unplug / OS close cancels the whole pick;
					// never resolve a frame from a vanished display.
					if (activeSession === session && !session.finished) {
						finishSession({ok: false, cancelled: true});
					}
				});
				const loadTimer = setTimeout(() => {
					if (session.finished) return;
					log.error('[RegionSelect] overlay load timed out');
					finishSession({
						ok: false,
						cancelled: false,
						error: '範囲指定画面を開けませんでした（時間切れ）。何も共有されていません。',
					});
				}, REGION_SELECT_LOAD_TIMEOUT_MS);
				session.loadTimers.push(loadTimer);
				void window
					.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml(display.scaleFactor || 1))}`)
					.then(() => {
						clearTimeout(loadTimer);
						if (session.finished || window.isDestroyed()) return;
						window.show();
						if (display.id === cursorDisplay.id) window.focus();
					})
					.catch((error: unknown) => {
						clearTimeout(loadTimer);
						log.error('[RegionSelect] overlay load failed', {error});
						finishSession({ok: false, cancelled: false, error: '範囲指定画面を開けませんでした。'});
					});
			}
		} catch (error) {
			log.error('[RegionSelect] overlay creation failed', {error});
			finishSession({ok: false, cancelled: false, error: '範囲指定画面を開けませんでした。'});
		}
	});
}
