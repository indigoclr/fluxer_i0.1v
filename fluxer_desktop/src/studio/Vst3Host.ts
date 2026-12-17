// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';

/**
 * VST3 hosting for the voice mic chain.
 *
 * Plugins run in the separate native studio-engine process, never in
 * the Electron main or renderer process: a crashing or hanging plugin
 * must not take the call (or the DAW) down with it. This module owns
 * discovery and the scan cache; the chain model lives in the profile
 * (Types.ts) and the renderer, and load/crash handling in the engine
 * and StudioIpc. If the engine dies or a plugin fails to load, the
 * chain falls back to dry input — the call keeps working.
 *
 * Third-party plugins are never bundled or copied: we only scan folders
 * the user points us at, plus the standard VST3 folders.
 */

export interface DiscoveredPlugin {
	readonly name: string;
	readonly path: string;
	readonly classId: string | null;
	/** VST3 class category (e.g. "Audio Module Class"), when known. */
	readonly category?: string | null;
	/** Containing module file name, e.g. "WaveShell1-VST3 15.0_x64.vst3". */
	readonly moduleName?: string;
	/** True when the module is a Waves WaveShell containing many plugins. */
	readonly isWaveShell?: boolean;
	readonly vendor?: string | null;
	readonly version?: string | null;
	readonly subCategories?: string | null;
	readonly sdkVersion?: string | null;
	readonly authorization?: PluginAuthorizationInfo;
	readonly scanDiagnostics?: string;
}

/** License/authorization state as far as it can be read without
 * bypassing any DRM. VST3 itself has no standard license API, so
 * most plugins report 'unknown' until they load or fail; Waves
 * licenses live in Waves Central / the plugin's own UI. */
export interface PluginAuthorizationInfo {
	// Authorization state machine per class: unknown / authorized /
	// unauthorized / popup-pending / crashed (+ error for scan/load
	// failures that are none of those). No state is terminal except a
	// user-visible, reversible blacklist after repeated crashes.
	readonly status: 'unknown' | 'authorized' | 'unauthorized' | 'popup-pending' | 'crashed' | 'error';
	readonly source: string;
	readonly detail: string;
	readonly guidance: string;
	readonly checkedAt?: string;
	readonly method?: string;
	readonly hints?: Array<string>;
}

export function pluginAuthorizationInfo(plugin: {
	readonly name: string;
	readonly isWaveShell?: boolean;
	readonly vendor?: string | null;
	scanError?: string | null;
}): PluginAuthorizationInfo {
	const error = plugin.scanError ?? '';
	if (/popup-pending|認証待ち|ベンダーポップアップ.*待ち/i.test(error)) {
		return {status: 'popup-pending', source: 'vendor popup', detail: error,
			guidance: 'ベンダーの認証ポップアップが表示されている場合は、その画面で認証を完了してください。スキャンは背景で継続します（上限10分。60秒を超えた保留スキャンは明示再スキャンで終了して再実行できます）。ブラックリスト化はしません。完了後に再スキャンしてください。'};
	}
	// WaveShell gateway reporting zero classes is an authorization
	// hint (licenses not activated in Waves Central), not proof of a
	// broken module.
	if (plugin.isWaveShell && /zero classes|0 classes|クラス.*0|1件も返|列挙できません/i.test(error)) {
		// Do NOT infer unauthorized: license may be valid and this is
		// a host enumeration failure until diagnostics prove otherwise.
		return {status: 'error', source: 'WaveShell enumeration (host diagnostics)', detail: error,
			guidance: 'ライセンス有効でも表示されない場合はホスト側列挙の問題として扱います。診断（シェルパス／countClasses／Audio Module数／失敗段階）を確認し、再スキャンで旧キャッシュを破棄してください。未認証とは断定しません。'};
	}
	if (/licen[cs]e|authori[sz]|activation|activate|expired|demo|trial|not authorized|unauthorized/i.test(error)) {
		return {status: 'unauthorized', source: 'scan/load error', detail: error,
			guidance: 'メーカーのライセンス管理アプリ（WavesはWaves Central）で認証し、再スキャンしてください。認証の回避は行いません。'};
	}
	if (error) return {status: 'error', source: 'scan/load error', detail: error,
		guidance: 'エラーを確認し、プラグインを再インストール／再スキャンしてください。'};
	if (/ilok|pace/i.test(`${plugin.vendor ?? ''} ${plugin.name}`)) {
		return {status: 'unknown', source: 'iLok/PACE (no license API)', method: 'enumeration',
			detail: 'iLokの認証先（USB／マシン／Cloud）はホストから読めません。読み込み結果とベンダーポップアップが正です。',
			guidance: 'iLok License ManagerでUSB／このPC／Cloudへ有効化し、PACE License Servicesが動作中か確認してください。パスワードやコードは本アプリに入力しないでください。'};
	}
	if (plugin.isWaveShell || /waves/i.test(plugin.vendor ?? '')) {
		return {status: 'unknown', source: 'WaveShell (no license API)',
			detail: 'VST3標準にライセンス照会APIは無く、WaveShellから認証状態は読めません。',
			guidance: 'Waves CentralのManage Licensesで、このプラグインのライセンスをこのPCまたはUSBへ送ってください。未認証でも一覧に残り選択でき、ベンダーポップアップが表示されます。パスワードは本アプリに入力しないでください。'};
	}
	return {status: 'unknown', source: 'VST3 factory/moduleinfo',
		detail: 'VST3標準にライセンス照会APIは無いため、読み込み成功／失敗とプラグイン画面の表示が正です。',
		guidance: '未認証の場合はメーカーのライセンス管理アプリで認証し、ポップアップ画面の案内に従ってください。'};
}

export function withAuthorizationInfo<T extends DiscoveredPlugin & {scanError?: string | null}>(plugin: T): T {
	return {...plugin, authorization: pluginAuthorizationInfo(plugin)};
}

/** WaveShell modules bundle many Waves plugins in one .vst3 file. */
export function moduleBaseName(modulePath: string): string {
	// Both separators, any host OS (see vst3BlacklistKey).
	return modulePath.split(/[\\/]/).pop() ?? modulePath;
}

export function isWaveShellModule(modulePath: string): boolean {
	return /waveshell/iu.test(moduleBaseName(modulePath));
}

export interface ScannedPluginClass {
	readonly classId?: string | null;
	readonly cid?: string | null;
	readonly name?: string | null;
	readonly category?: string | null;
	readonly vendor?: string | null;
	readonly version?: string | null;
	readonly subCategories?: string | null;
	readonly sdkVersion?: string | null;
}

/**
 * Expands one scanned module into one entry per contained audio plugin.
 * A WaveShell therefore lists every Waves plugin individually (name +
 * classId, same module path) instead of a single shell entry. Non-audio
 * classes (controllers etc.) are dropped; a module reporting no audio
 * class keeps its single folder-scan entry so failures stay visible.
 */
export function expandScannedPluginClasses(
	plugin: DiscoveredPlugin,
	classes: ReadonlyArray<ScannedPluginClass> | null | undefined,
): Array<DiscoveredPlugin> {
	let audio = (classes ?? []).filter(
		(entry) => entry.category == null || /audio module class/iu.test(entry.category),
	);
	if (audio.length === 0 && (classes?.length ?? 0) > 0) {
		audio = (classes ?? []).filter((entry) => !/controller|view/iu.test(entry.category ?? '') && (entry.name?.trim() ?? '') !== '');
	}
	const moduleName = moduleBaseName(plugin.path);
	const isWaveShell = isWaveShellModule(plugin.path);
	if (audio.length === 0) return [withAuthorizationInfo({...plugin, moduleName, isWaveShell})];
	const seen = new Set<string>();
	const expanded: Array<DiscoveredPlugin> = [];
	for (const entry of audio) {
		const classId = entry.classId ?? entry.cid ?? null;
		const key = `${plugin.path}|${classId ?? entry.name ?? ''}`;
		if (seen.has(key)) continue;
		seen.add(key);
		expanded.push(withAuthorizationInfo({
			name: entry.name?.trim() ? entry.name : plugin.name,
			path: plugin.path,
			classId,
			category: entry.category ?? 'Audio Module Class',
			moduleName,
			isWaveShell,
			vendor: entry.vendor ?? plugin.vendor ?? null,
			version: entry.version ?? plugin.version ?? null,
			subCategories: entry.subCategories ?? plugin.subCategories ?? null,
			sdkVersion: entry.sdkVersion ?? plugin.sdkVersion ?? null,
		}));
	}
	return expanded.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Blacklist key for one plugin class inside one module. WaveShell holds
 * many plugins, so keying by path alone would blacklist every Waves
 * plugin when one crashes; keying by classId + module file name keeps
 * the ban to that single plugin while surviving folder moves.
 */
export function vst3BlacklistKey(slot: {readonly classId: string | null; readonly path: string}): string {
	if (slot.classId == null) return slot.path;
	// Split on both separators regardless of host OS (mirrors the
	// Rust engine): a Windows path keyed on a POSIX host (tests,
	// profile moved between machines) must produce the same key,
	// or one Waves plugin's blacklist entry silently stops matching.
	const module = moduleBaseName(slot.path);
	return `${slot.classId}|${module.toLowerCase()}`;
}

export function standardVst3Folders(
	platform: NodeJS.Platform = process.platform,
	env: Record<string, string | undefined> = process.env,
): Array<string> {
	switch (platform) {
		case 'win32': {
			// WaveShell normally lands in Common Files\\VST3; the Waves
			// install folders are added so a shell placed there is found
			// too. Resolve from the environment first: Windows is not
			// always on C:, and a hard-coded C: scan silently finds no
			// Waves at all on such machines. Missing folders are
			// skipped by the scanner; duplicates are removed.
			const common = env.CommonProgramFiles;
			const commonX86 = env['CommonProgramFiles(x86)'];
			const programFiles = env.ProgramFiles;
			const programFilesX86 = env['ProgramFiles(x86)'];
			const candidates = [
				common ? `${common}\\VST3` : null,
				commonX86 ? `${commonX86}\\VST3` : null,
				programFilesX86 ? `${programFilesX86}\\Waves` : null,
				programFiles ? `${programFiles}\\Waves` : null,
				'C:\\Program Files\\Common Files\\VST3',
				'C:\\Program Files (x86)\\Common Files\\VST3',
				'C:\\Program Files (x86)\\Waves',
				'C:\\Program Files\\Waves',
			].filter((folder): folder is string => folder != null && folder.length > 0);
			const seen = new Set<string>();
			return candidates.filter((folder) => {
				const key = folder.toLowerCase();
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
		}
		case 'darwin':
			return ['/Library/Audio/Plug-Ins/VST3', '/Applications/Waves'];
		default: {
			const home = env.HOME?.trim();
			return ['/usr/lib/vst3', '/usr/local/lib/vst3', ...(home ? [`${home}/.vst3`] : [])];
		}
	}
}

/** Folder scan that never blocks the Electron main
 * thread walking plugin folders / reading moduleinfo (plugin loading and
 * the scan IPC use this). */
export async function scanVst3FoldersAsync(
	folders: ReadonlyArray<string>,
	maxDepth = 3,
	platform: NodeJS.Platform = process.platform,
): Promise<Array<DiscoveredPlugin>> {
	const found: Array<DiscoveredPlugin> = [];
	const seen = new Set<string>();
	const walk = async (dir: string, depth: number): Promise<void> => {
		let entries: Array<fs.Dirent>;
		try {
			entries = await fs.promises.readdir(dir, {withFileTypes: true});
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			// Linux modules are .vst3 bundles (Contents/<arch>/*.so)
			// or plain .so files; the engine loads both. Discovering
			// only *.vst3 made plain-.so plug-ins invisible on Linux.
			const lowerName = entry.name.toLowerCase();
			const isModule =
				lowerName.endsWith('.vst3') || (platform === 'linux' && lowerName.endsWith('.so') && !entry.isDirectory());
			if (isModule) {
				const base: DiscoveredPlugin = {
					name: entry.name.replace(/\.(?:vst3|so)$/iu, ''),
					path: full,
					classId: null,
				};
				for (const plugin of expandScannedPluginClasses(base, await readModuleClassesAsync(full))) {
					const key = `${plugin.path}|${plugin.classId ?? plugin.name}`;
					if (seen.has(key)) continue;
					seen.add(key);
					found.push(plugin);
				}
				continue;
			}
			let isDir = entry.isDirectory();
			if (!isDir && entry.isSymbolicLink()) {
				try {
					isDir = (await fs.promises.stat(full)).isDirectory();
				} catch {
					isDir = false;
				}
			}
			if (isDir && depth < maxDepth) await walk(full, depth + 1);
		}
	};
	for (const folder of folders) await walk(folder, 0);
	return found.sort((a, b) => a.name.localeCompare(b.name));
}

async function readModuleClassesAsync(bundlePath: string): Promise<Array<ScannedPluginClass>> {
	for (const candidate of [
		path.join(bundlePath, 'Contents', 'Resources', 'moduleinfo.json'),
		path.join(bundlePath, 'Contents', 'moduleinfo.json'),
	]) {
		try {
			const classes = parseModuleClasses(JSON.parse(await fs.promises.readFile(candidate, 'utf8')));
			if (classes.length > 0) return classes;
		} catch {
			// Try the next candidate / no moduleinfo.
		}
	}
	return [];
}

function parseModuleClasses(parsed: {
	Vendor?: string; Version?: string;
	Classes?: Array<{CID?: string; Category?: string; Name?: string; Vendor?: string; Version?: string; SubCategories?: string | Array<string>}>;
}): Array<ScannedPluginClass> {
	return (parsed.Classes ?? []).map((entry) => ({
		classId: entry.CID ?? null,
		category: entry.Category ?? null,
		name: entry.Name ?? null,
		vendor: entry.Vendor ?? parsed.Vendor ?? null,
		version: entry.Version ?? parsed.Version ?? null,
		subCategories: Array.isArray(entry.SubCategories) ? entry.SubCategories.join('|') : entry.SubCategories ?? null,
	}));
}

/**
 * Parse one throwaway scan process's stdout. Vendor modules may print
 * banners/warnings to stdout before the JSON result; a strict
 * JSON.parse then fails and every plugin in that module (a whole
 * WaveShell) vanishes behind "scan output unreadable". Accept the
 * last JSON object in the output instead.
 */
export function parseVst3ScanOutput(stdout: string): {classes?: Array<ScannedPluginClass>; error?: string; diagnostics?: Record<string, unknown>} | null {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	const candidates = [trimmed];
	const firstBrace = trimmed.indexOf('{');
	const lastBrace = trimmed.lastIndexOf('}');
	if (firstBrace > 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
	// Also try each line, last first (result is printed last).
	for (const line of trimmed.split(/\r?\n/).reverse()) {
		const text = line.trim();
		if (text.startsWith('{')) candidates.push(text);
	}
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as {classes?: unknown; error?: unknown; diagnostics?: unknown};
			if (parsed != null && typeof parsed === 'object' && (Array.isArray(parsed.classes) || typeof parsed.error === 'string')) {
				return {
					classes: Array.isArray(parsed.classes) ? (parsed.classes as Array<ScannedPluginClass>) : undefined,
					error: typeof parsed.error === 'string' ? parsed.error : undefined,
					diagnostics: parsed.diagnostics != null && typeof parsed.diagnostics === 'object' ? parsed.diagnostics as Record<string, unknown> : undefined,
				};
			}
		} catch {
			// Try the next candidate shape.
		}
	}
	return null;
}

/**
 * VST3 scan cache (vst3_host_performance): scan results keyed by
 * module path + size + mtime, so rescanning only re-runs the
 * throwaway scan process for modules that actually changed. A
 * WaveShell's whole class list is cached under its one module
 * fingerprint. The cache lives in the portable data folder,
 * is versioned, and a corrupt cache is rebuilt, never fatal.
 */
export interface Vst3ModuleFingerprint {
	readonly size: number;
	readonly mtimeMs: number;
}

export interface Vst3ScanCacheEntry {
	readonly path: string;
	readonly size: number;
	readonly mtimeMs: number;
	readonly plugins: ReadonlyArray<DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean}>;
}

export interface Vst3ScanCache {
	readonly version: 3;
	readonly entries: Readonly<Record<string, Vst3ScanCacheEntry>>;
}

export const VST3_SCAN_CACHE_FILE = 'studio-vst3-scan-cache.json';
const MAX_SCAN_CACHE_ENTRIES = 4096;

export function vst3ScanCacheKey(modulePath: string): string {
	// Windows paths are case-insensitive; keep the original path in
	// the entry itself for display/loading.
	return process.platform === 'win32' ? modulePath.toLowerCase() : modulePath;
}

/**
 * Fingerprint a .vst3 module: file size + mtime. For bundle
 * directories the inner binary (Contents/<arch>/*.vst3) is what
 * actually loads, so its size/mtime (summed/max over candidates)
 * is the fingerprint; a bundle update therefore invalidates.
 */
export function vst3ModuleFingerprint(modulePath: string): Vst3ModuleFingerprint | null {
	try {
		const stat = fs.statSync(modulePath);
		if (!stat.isDirectory()) return {size: stat.size, mtimeMs: Math.round(stat.mtimeMs)};
		let size = 0;
		let mtimeMs = Math.round(stat.mtimeMs);
		const contents = path.join(modulePath, 'Contents');
		for (const arch of fs.readdirSync(contents)) {
			const dir = path.join(contents, arch);
			let entries: Array<string>;
			try {
				entries = fs.readdirSync(dir);
			} catch {
				continue;
			}
			for (const entry of entries) {
				// Bundle inner binary: *.vst3 on Windows/macOS,
				// *.so under Contents/<arch> on Linux. Missing the
				// .so left the fingerprint unchanged across updates.
				const lowerEntry = entry.toLowerCase();
				if (!lowerEntry.endsWith('.vst3') && !lowerEntry.endsWith('.so')) continue;
				let inner: fs.Stats;
				try {
					inner = fs.statSync(path.join(dir, entry));
				} catch {
					// One unreadable/dangling entry (e.g. another
					// arch's broken .so symlink) must not null the
					// whole fingerprint: null is never cacheable,
					// so the module stayed an unscanned placeholder
					// and rescanned on every explicit pass.
					continue;
				}
				size += inner.size;
				mtimeMs = Math.max(mtimeMs, Math.round(inner.mtimeMs));
			}
		}
		// moduleinfo.json carries the class list the cache
		// serves; a vendor update that only changes it (binary
		// and bundle-root mtime untouched) must invalidate too.
		for (const candidate of [
			path.join(contents, 'Resources', 'moduleinfo.json'),
			path.join(contents, 'moduleinfo.json'),
		]) {
			try {
				const info = fs.statSync(candidate);
				size += info.size;
				mtimeMs = Math.max(mtimeMs, Math.round(info.mtimeMs));
			} catch {
				// No moduleinfo at this location.
			}
		}
		return {size, mtimeMs};
	} catch {
		return null;
	}
}

export function emptyVst3ScanCache(): Vst3ScanCache {
	return {version: 3, entries: {}};
}

/** Tolerant parse: anything unexpected yields an empty cache. */
export function parseVst3ScanCache(raw: unknown): Vst3ScanCache {
	if (raw == null || typeof raw !== 'object') return emptyVst3ScanCache();
	const record = raw as {version?: unknown; entries?: unknown};
	if (record.version !== 3 || record.entries == null || typeof record.entries !== 'object') {
		return emptyVst3ScanCache();
	}
	const entries: Record<string, Vst3ScanCacheEntry> = {};
	for (const [key, value] of Object.entries(record.entries as Record<string, unknown>)) {
		if (Object.keys(entries).length >= MAX_SCAN_CACHE_ENTRIES) break;
		if (value == null || typeof value !== 'object') continue;
		const entry = value as Partial<Vst3ScanCacheEntry>;
		if (
			typeof entry.path !== 'string' ||
			typeof entry.size !== 'number' ||
			typeof entry.mtimeMs !== 'number' ||
			!Array.isArray(entry.plugins)
		) {
			continue;
		}
		entries[key] = {
			path: entry.path,
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			plugins: entry.plugins.filter(
				(plugin): plugin is DiscoveredPlugin =>
					plugin != null && typeof plugin === 'object' && typeof plugin.path === 'string',
			),
		};
	}
	return {version: 3, entries};
}

export function lookupVst3ScanCache(
	cache: Vst3ScanCache,
	modulePath: string,
	fingerprint: Vst3ModuleFingerprint | null,
): Vst3ScanCacheEntry | null {
	if (fingerprint == null) return null;
	const entry = cache.entries[vst3ScanCacheKey(modulePath)];
	if (entry == null) return null;
	// Precise invalidation: size or mtime change means rescan.
	if (entry.size !== fingerprint.size || entry.mtimeMs !== fingerprint.mtimeMs) return null;
	return entry;
}

/**
 * How a catalog request may treat one module (operation-delay fix):
 * the scan cache is authoritative. A plain catalog request (picker
 * opening, settings listing) never spawns a scan process — cached
 * entries are served as-is and anything else becomes a visible
 * unscanned placeholder. Only an explicit user rescan runs scan
 * processes: 'explicit' rescans misses/errors/changed modules
 * (mixer ↻ / retry click), 'force' rescans everything and discards
 * the cache first (settings 強制再スキャン).
 */
export type Vst3ScanMode = 'catalog' | 'explicit' | 'force';

export type Vst3CatalogDecision =
	| {readonly action: 'cache'; readonly entry: Vst3ScanCacheEntry}
	| {readonly action: 'scan'}
	| {readonly action: 'placeholder'; readonly reason: string};

export function vst3CatalogDecision(
	cache: Vst3ScanCache,
	modulePath: string,
	fingerprint: Vst3ModuleFingerprint | null,
	mode: Vst3ScanMode,
): Vst3CatalogDecision {
	if (mode === 'force') return {action: 'scan'};
	const entry = lookupVst3ScanCache(cache, modulePath, fingerprint);
	// A cached entry is only servable when it is a complete success:
	// every contained plug-in enumerated with a classId. Shell-only
	// or partial entries from older builds are never served.
	const servable =
		entry != null &&
		entry.plugins.length > 0 &&
		!(isWaveShellModule(modulePath) && entry.plugins.length <= 1) &&
		entry.plugins.every((plugin) => plugin.scanError == null && plugin.classId != null);
	if (servable) return {action: 'cache', entry};
	if (mode === 'explicit') return {action: 'scan'};
	// Catalog mode: no scan process. Say exactly why this module is
	// not listed yet, so the placeholder is actionable (↻ / retry).
	const stale = entry == null && cache.entries[vst3ScanCacheKey(modulePath)] != null;
	return {
		action: 'placeholder',
		reason: stale
			? 'プラグインが更新されています。再スキャンしてください。'
			: '未スキャンです。再スキャンしてください。',
	};
}

/**
 * Scan-process hang recovery. A vendor first-run / licence
 * popup may legitimately wait on the user, so the catalog wait
 * is short (25s, popup-pending) while the process keeps
 * running in the background. But a process that hangs with no
 * popup must not wedge the module forever: previously the
 * pending entry was reused by every later rescan, so retry
 * could never spawn a fresh process.
 *
 * - Hard timeout: any scan process is killed after this long
 *   and reported as an explicit, retryable scan error (never
 *   blacklisted). Generous, so a user completing a licence
 *   dialog is not cut off in practice. The kill takes the whole
 *   process tree and settles the pending scan even if the
 *   completion callback never fires (a vendor helper holding
 *   stdout open must not wedge the module past the deadline).
 * - Retry restart: an explicit/force rescan that finds a
 *   pending scan older than the restart threshold kills and
 *   respawns it instead of rejoining the possibly-hung
 *   process. The user's retry click is the recovery action;
 *   a licence popup, if one was open, simply reappears from
 *   the fresh process. Catalog reads never spawn or kill.
 */
export const VST3_SCAN_HARD_TIMEOUT_MS = 10 * 60 * 1000;
export const VST3_SCAN_RETRY_RESTART_AFTER_MS = 60 * 1000;
export const VST3_SCAN_TIMEOUT_ERROR =
	'プラグインスキャンがタイムアウトしました。再スキャンで再試行できます。';
/** A pending scan ended by an explicit retry / superseding scan.
 * Shown only if a waiter was still attached; never blacklisted. */
export const VST3_SCAN_RESTARTED_ERROR =
	'前回のプラグインスキャンを終了して再実行します。再スキャンで再試行できます。';

/**
 * Command that terminates a scan process *tree*, or null when the
 * platform kills the tree by process group instead. Killing only
 * the direct child (execFile timeout / child.kill) leaves vendor
 * helper processes behind: they can hold the scan's stdout pipe
 * open (so the completion callback never fires and the pending
 * entry wedges past the hard timeout) and keep a licence popup
 * alive next to the respawned scan. Windows has no process
 * groups for this, so taskkill /T walks the tree; POSIX scans
 * are spawned detached (own process group) and killed by group.
 */
export function vst3ScanTreeKillCommand(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): {readonly file: string; readonly args: ReadonlyArray<string>} | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (platform === 'win32') return {file: 'taskkill', args: ['/PID', String(pid), '/T', '/F']};
	return null;
}

export function shouldRestartPendingVst3Scan(input: {
	readonly startedAtMs: number;
	readonly nowMs: number;
	readonly mode: Vst3ScanMode;
}): boolean {
	if (input.mode === 'catalog') return false;
	return input.nowMs - input.startedAtMs >= VST3_SCAN_RETRY_RESTART_AFTER_MS;
}

export function storeVst3ScanCache(
	cache: Vst3ScanCache,
	modulePath: string,
	fingerprint: Vst3ModuleFingerprint,
	plugins: Vst3ScanCacheEntry['plugins'],
): Vst3ScanCache {
	const entries = {...cache.entries};
	// Delete first: assigning an existing key keeps its original
	// insertion slot, so a just-rescanned module stayed "oldest"
	// and the next new module evicted it at the cap.
	delete entries[vst3ScanCacheKey(modulePath)];
	entries[vst3ScanCacheKey(modulePath)] = {
		path: modulePath,
		size: fingerprint.size,
		mtimeMs: fingerprint.mtimeMs,
		// Diagnostics/authorization are per-scan display state:
		// caching them duplicated a long string per WaveShell
		// plug-in and bloated every cache load/parse.
		plugins: plugins.map(({scanDiagnostics: _diag, authorization: _auth, ...plugin}) => plugin),
	};
	// Bound the cache: drop arbitrary oldest-inserted entries.
	const keys = Object.keys(entries);
	for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SCAN_CACHE_ENTRIES))) {
		delete entries[key];
	}
	return {version: 3, entries};
}

/**
 * Merge scan-cache entries: `overlay` wins per module key, every
 * other `base` entry survives. Concurrent scans each hold a snapshot;
 * persisting a whole snapshot would erase entries a concurrent (or
 * background popup-pending) scan stored meanwhile, so saves merge
 * only the entries that scan actually produced over the file's
 * current contents.
 */
export function mergeVst3ScanCaches(base: Vst3ScanCache, overlay: Vst3ScanCache): Vst3ScanCache {
	// Overlay keys move to the newest end (see storeVst3ScanCache):
	// spread alone kept a rescanned module in its base slot, so
	// cap eviction below could drop the entry this scan produced.
	const entries = {...base.entries};
	for (const key of Object.keys(overlay.entries)) delete entries[key];
	Object.assign(entries, overlay.entries);
	const keys = Object.keys(entries);
	for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SCAN_CACHE_ENTRIES))) {
		delete entries[key];
	}
	return {version: 3, entries};
}

/** Load the scan cache from the portable data folder; never throws. */
export function loadVst3ScanCache(dataBase: string): Vst3ScanCache {
	try {
		return parseVst3ScanCache(JSON.parse(fs.readFileSync(path.join(dataBase, VST3_SCAN_CACHE_FILE), 'utf8')));
	} catch {
		return emptyVst3ScanCache();
	}
}

/**
 * Path a saved slot should re-point to, or null to keep it.
 * Duplicate copies of one classId (old/new WaveShell, copied
 * folder) are common: while the slot's own path is still in
 * the catalog it must never be moved to whichever duplicate
 * happens to list first. Only a vanished path re-points.
 */
export function vst3RepointedPath(
	slot: {readonly classId: string | null; readonly path: string},
	catalog: ReadonlyArray<{readonly classId: string | null; readonly path: string}>,
): string | null {
	if (slot.classId == null || slot.path === '') return null;
	const matches = catalog.filter(
		(plugin) => plugin.classId != null && plugin.classId.toLowerCase() === slot.classId!.toLowerCase(),
	);
	if (matches.some((plugin) => vst3ScanCacheKey(plugin.path) === vst3ScanCacheKey(slot.path))) return null;
	return matches[0]?.path ?? null;
}

/** Persist atomically (tmp + rename). Failure is non-fatal to
 * scanning but reported: a silent force-clear failure let the
 * next merge resurrect the discarded cache from the file. */
export function saveVst3ScanCache(dataBase: string, cache: Vst3ScanCache): boolean {
	try {
		const target = path.join(dataBase, VST3_SCAN_CACHE_FILE);
		const tmp = `${target}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(cache));
		fs.renameSync(tmp, target);
		return true;
	} catch {
		// A read-only portable folder must not break scanning.
		return false;
	}
}
