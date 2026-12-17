// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Rendered geometry proof for the mixer input-level reason
 * footer (2026-12-18, 06 audit: CSS-string tests are not
 * geometry evidence). Real Electron/Chromium layout with the
 * real CSS module files (class names prefixed per file only
 * to undo CSS-module scoping collisions), the real 17 labels
 * parsed from VoiceInputLevelReason.ts, and DOM mirroring
 * StudioMixerPanel / the settings-embedded mixer structure
 * (resize handle, header controls, strip bank body or
 * loading note, footer slot). Strip interiors are fixed-size
 * placeholders: the bank scrolls, so strip content height
 * cannot change footer geometry; everything that can (panel,
 * header, body, slot, chip, embedded section) is the real CSS.
 *
 * VM pseudo-measurement, NOT real-device verification: the
 * font is the VM's Noto Sans CJK JP (full-width CJK = 1em,
 * like Fluxer Sans JP), zoom 100% (1rem = 16px).
 *
 * Run from the repo root (Xvfb on a headless VM):
 *   xvfb-run -a fluxer_desktop/node_modules/.bin/electron \
 *     fluxer_desktop/scripts/mixer-footer-geometry.cjs [outDir]
 * Prints one JSON report; writes 3 screenshots to outDir.
 * Exit 1 when any measurement fails.
 */
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mixer-geometry-')));
const outDir = process.argv.slice(process.argv.findIndex((a) => a.endsWith('mixer-footer-geometry.cjs')) + 1).find((a) => !a.startsWith('--')) || path.join(root, 'fluxer_desktop/docs/active-surface-2026-12-18');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const prefixCss = (css, prefix) => css.replace(/\.([A-Za-z][\w-]*)/g, `.${prefix}-$1`);

const panelCss = prefixCss(read('fluxer_app/src/features/voice/components/mixer/StudioMixerPanel.module.css'), 'p');
const stripCss = prefixCss(read('fluxer_app/src/features/voice/components/mixer/ChannelStrip.module.css'), 's');
const studioCss = prefixCss(read('fluxer_app/src/features/user/components/modals/tabs/StudioTab.module.css'), 't');
const reasonSource = read('fluxer_app/src/features/voice/components/VoiceInputLevelReason.ts');
const labelsBlock = /VOICE_INPUT_LEVEL_REASON_LABELS[^=]*= \{([\s\S]*?)\n\};/.exec(reasonSource)[1];
const labels = [...labelsBlock.matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]);
if (labels.length !== 17) throw new Error(`expected 17 labels, got ${labels.length}`);

const strips = ['固定', '追加入力', 'Bus1', 'Master']
	.map((n) => `<div class="s-strip" style="width:6.5rem;height:28.75rem">${n}</div>`)
	.join('');
const header = `
	<div class="p-resizeHandle"><span class="p-resizeGrip"></span></div>
	<header class="p-header" id="header">
		<button class="p-toggle" type="button">Audio</button>
		<select class="p-select p-audioShareOutputSelect"><option>音声共有未指定</option></select>
		<select class="p-select p-audioShareOutputSelect"><option>既定の出力デバイス</option></select>
		<span class="p-engineStatus">●</span><span class="p-saveState">✓</span>
		<button class="p-warningBadge" type="button">!</button>
		<button class="p-iconButton" type="button">↩</button>
		<button class="p-iconButton" type="button">↪</button>
		<button class="p-iconButton" type="button">✕</button>
		<div class="s-viewControls"><select class="s-miniSelect"><option>3s</option></select></div>
	</header>`;
const slot = `<div class="p-inputReasonSlot" id="slot"><span class="p-inputReasonChip" id="chip"></span></div>`;
const page = (body) => `<!doctype html><meta charset="utf-8"><style>
	:root{--spacing-2:0.5rem;--spacing-3:0.75rem;--radius-lg:0.5rem;
	--background-primary:#17181c;--background-secondary:#1e1f24;--background-tertiary:#121214;
	--background-modifier-accent:rgba(255,255,255,.12);--background-modifier-hover:rgba(255,255,255,.1);
	--text-primary:#e8e8e8;--text-secondary:#a8a8a8;--status-online:#30d158;--status-idle:#ffb340;--status-danger:#ff453a}
	html{font-size:16px;line-height:1.5;font-family:'Noto Sans CJK JP',sans-serif;background:#101013;color:#e8e8e8}
	body{margin:0} p{margin:0} button,select{font-family:inherit}
	${panelCss}\n${stripCss}\n${studioCss}
	</style>${body}`;

const surfaces = {
	normal: {
		size: [1280, 800],
		html: page(`<aside class="p-panel" id="frame" style="height:360px">${header}
			<div class="p-body" id="body"><div class="s-bank s-bankFill" id="bank">${strips}</div></div>${slot}</aside>`),
	},
	min80: {
		size: [1280, 800],
		html: page(`<aside class="p-panel" id="frame" style="height:80px">${header}
			<div class="p-body" id="body"><div class="s-bank s-bankFill" id="bank">${strips}</div></div>${slot}</aside>`),
	},
	min80loading: {
		size: [1280, 800],
		html: page(`<aside class="p-panel" id="frame" style="height:80px">${header}
			<p class="p-note p-panelStateNote" id="body">…</p>${slot}</aside>`),
	},
	min80narrow: {
		// 800px = MIN_WINDOW_WIDTH (fluxer_desktop Constants).
		size: [800, 600],
		html: page(`<aside class="p-panel" id="frame" style="height:80px">${header}
			<div class="p-body" id="body"><div class="s-bank s-bankFill" id="bank">${strips}</div></div>${slot}</aside>`),
	},
	settings: {
		size: [1280, 900],
		html: page(`<div class="t-root" style="width:720px;margin:16px">
			<section class="t-embeddedMixer" id="frame">
			<div class="t-embeddedMixerHeader" id="header"><strong>ミキサー</strong>
			<div class="s-viewControls"><select class="s-miniSelect"><option>3s</option></select></div></div>
			<div class="s-bank" id="body">${strips}</div>${slot}</section></div>`),
	},
	settingsNarrow: {
		size: [800, 900],
		html: page(`<div class="t-root" style="width:480px;margin:16px">
			<section class="t-embeddedMixer" id="frame">
			<div class="t-embeddedMixerHeader" id="header"><strong>ミキサー</strong>
			<div class="s-viewControls"><select class="s-miniSelect"><option>3s</option></select></div></div>
			<div class="s-bank" id="body">${strips}</div>${slot}</section></div>`),
	},
};

const measure = (labelsJson) => `
(async () => {
	const labels = ${labelsJson};
	const chip = document.getElementById('chip'), slot = document.getElementById('slot');
	const frame = document.getElementById('frame'), header = document.getElementById('header');
	const body = document.getElementById('body');
	const r = (el) => { const b = el.getBoundingClientRect();
		return {x:b.x,y:b.y,w:b.width,h:b.height,r:b.right,b:b.bottom}; };
	const overlap = (a,b) => Math.max(0, Math.min(a.r,b.r)-Math.max(a.x,b.x)) *
		Math.max(0, Math.min(a.b,b.b)-Math.max(a.y,b.y));
	const textWidth = () => { const range = document.createRange();
		range.selectNodeContents(chip); return range.getBoundingClientRect().width; };
	const rows = [];
	let baseline = null, maxShift = 0;
	for (const state of ['hidden', ...labels]) {
		chip.textContent = state === 'hidden' ? labels[1] : state;
		chip.style.visibility = state === 'hidden' ? 'hidden' : '';
		void chip.offsetWidth; await new Promise((res) => setTimeout(res, 5));
		const c = r(chip), f = r(frame);
		const others = {header:r(header), body:r(body), slot:r(slot), frame:f};
		if (baseline == null) baseline = others;
		for (const k of Object.keys(others)) for (const d of ['x','y','w','h'])
			maxShift = Math.max(maxShift, Math.abs(others[k][d]-baseline[k][d]));
		if (state === 'hidden') continue;
		const cs = getComputedStyle(chip);
		const contentW = chip.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
		rows.push({label: state, textW: +textWidth().toFixed(2), contentW,
			scrollW: chip.scrollWidth, clientW: chip.clientWidth,
			fits: textWidth() <= contentW + 0.5 && chip.scrollWidth <= chip.clientWidth,
			chipW: c.w, chipH: c.h,
			bottomClipPx: +(c.b - f.b).toFixed(2), rightClipPx: +(c.r - f.r).toFixed(2),
			overlapHeaderPx2: overlap(c, others.header), overlapBodyPx2: overlap(c, others.body)});
	}
	chip.textContent = labels.reduce((a,b) => (b.length > a.length ? b : a));
	chip.style.visibility = '';
	return {frame: r(frame), header: r(header), body: r(body), slot: r(slot),
		maxShiftPx: maxShift, rows};
})()`;

app.whenReady().then(async () => {
	fs.mkdirSync(outDir, {recursive: true});
	const report = {labels: labels.length, surfaces: {}};
	let failed = false;
	for (const [name, surface] of Object.entries(surfaces)) {
		const win = new BrowserWindow({width: surface.size[0], height: surface.size[1], show: false,
			webPreferences: {backgroundThrottling: false}});
		const htmlFile = path.join(app.getPath('userData'), `${name}.html`);
		fs.writeFileSync(htmlFile, surface.html);
		console.error('surface', name);
		await win.loadFile(htmlFile);
		const result = await win.webContents.executeJavaScript(measure(JSON.stringify(labels)));
		report.surfaces[name] = result;
		for (const row of result.rows) {
			if (!row.fits || row.bottomClipPx > 0 || row.rightClipPx > 0 ||
				row.overlapHeaderPx2 > 0 || row.overlapBodyPx2 > 0) failed = true;
		}
		if (result.maxShiftPx > 0) failed = true;
		if (['normal', 'min80', 'settings'].includes(name)) {
			win.show();
			await new Promise((res) => setTimeout(res, 350));
			console.error('capture', name);
			const image = await win.webContents.capturePage();
			fs.writeFileSync(path.join(outDir, `mixer-footer-${name}.png`), image.toPNG());
		}
		win.close();
	}
	console.log(JSON.stringify(report, null, 1));
	app.exit(failed ? 1 : 0);
});
