// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import type {Vst3PluginSlot} from '@electron/studio/Types';

/**
 * VST3 hosting for the voice mic chain.
 *
 * Plugins run in a separate helper process, never in the Electron main or
 * renderer process: a crashing or hanging plugin must not take the call
 * (or the DAW) down with it. This module owns discovery, the chain model
 * and the helper protocol; the helper binary itself is a native program
 * built against the VST3 SDK (MIT-licensed since SDK 3.8) and speaks
 * newline-delimited JSON for control plus a shared-memory ring buffer for
 * audio. If the helper dies, times out or a plugin fails to load, the
 * chain falls back to dry input — the call keeps working.
 *
 * Third-party plugins are never bundled or copied: we only scan folders
 * the user points us at, plus the standard VST3 folders.
 */

export interface DiscoveredPlugin {
	readonly name: string;
	readonly path: string;
	readonly classId: string | null;
}

export function standardVst3Folders(platform: NodeJS.Platform = process.platform): Array<string> {
	switch (platform) {
		case 'win32':
			return ['C:\\Program Files\\Common Files\\VST3'];
		case 'darwin':
			return ['/Library/Audio/Plug-Ins/VST3'];
		default:
			return ['/usr/lib/vst3', '/usr/local/lib/vst3'];
	}
}

/** Finds .vst3 bundles (directories on macOS/Windows, files on Linux). */
export function scanVst3Folders(folders: ReadonlyArray<string>, maxDepth = 3): Array<DiscoveredPlugin> {
	const found: Array<DiscoveredPlugin> = [];
	const seen = new Set<string>();
	const walk = (dir: string, depth: number): void => {
		let entries: Array<fs.Dirent>;
		try {
			entries = fs.readdirSync(dir, {withFileTypes: true});
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.name.toLowerCase().endsWith('.vst3')) {
				if (!seen.has(full)) {
					seen.add(full);
					found.push({name: entry.name.replace(/\.vst3$/iu, ''), path: full, classId: readClassId(full)});
				}
				continue;
			}
			if (entry.isDirectory() && depth < maxDepth) walk(full, depth + 1);
		}
	};
	for (const folder of folders) walk(folder, 0);
	return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Best-effort class id from a bundle's moduleinfo.json. The authoritative
 * id comes from the helper when the plugin is actually loaded; this is
 * only so a saved chain can find its plugin again after folders move.
 */
function readClassId(bundlePath: string): string | null {
	for (const candidate of [
		path.join(bundlePath, 'Contents', 'Resources', 'moduleinfo.json'),
		path.join(bundlePath, 'Contents', 'moduleinfo.json'),
	]) {
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
				Classes?: Array<{CID?: string; Category?: string}>;
			};
			const audioClass = parsed.Classes?.find((entry) => entry.Category === 'Audio Module Class');
			if (audioClass?.CID) return audioClass.CID;
		} catch {
			// Not every bundle ships moduleinfo.json.
		}
	}
	return null;
}

/**
 * Re-resolves saved slots against what is installed now: class id match
 * wins, then exact path, then name. Unresolved slots are kept (disabled)
 * so moving the portable folder does not destroy the chain.
 */
export function resolvePluginSlots(
	slots: ReadonlyArray<Vst3PluginSlot>,
	discovered: ReadonlyArray<DiscoveredPlugin>,
): Array<Vst3PluginSlot> {
	return slots.map((slot) => {
		const match =
			(slot.classId != null ? discovered.find((plugin) => plugin.classId === slot.classId) : undefined) ??
			discovered.find((plugin) => plugin.path === slot.path) ??
			discovered.find((plugin) => plugin.name === slot.name);
		if (match == null) return {...slot, enabled: false};
		return {...slot, path: match.path, classId: slot.classId ?? match.classId};
	});
}

export type Vst3HelperRequest =
	| {readonly type: 'load'; readonly slotId: string; readonly path: string; readonly stateBase64: string | null}
	| {readonly type: 'unload'; readonly slotId: string}
	| {readonly type: 'set-bypass'; readonly slotId: string; readonly bypassed: boolean}
	| {readonly type: 'open-editor'; readonly slotId: string}
	| {readonly type: 'get-state'; readonly slotId: string}
	| {readonly type: 'ping'};

export type Vst3HelperEvent =
	| {readonly type: 'loaded'; readonly slotId: string; readonly classId: string; readonly latencySamples: number}
	| {readonly type: 'load-failed'; readonly slotId: string; readonly reason: string}
	| {readonly type: 'state'; readonly slotId: string; readonly stateBase64: string}
	| {readonly type: 'crashed'; readonly reason: string}
	| {readonly type: 'pong'};

export interface Vst3HelperTransport {
	send(request: Vst3HelperRequest): void;
	onEvent(listener: (event: Vst3HelperEvent) => void): void;
	dispose(): void;
}

export type Vst3ChainStatus = 'idle' | 'loading' | 'active' | 'dry-bypass';

export interface Vst3ChainState {
	readonly status: Vst3ChainStatus;
	readonly failedSlotIds: ReadonlyArray<string>;
	readonly totalLatencySamples: number;
	readonly reason: string | null;
}

/**
 * Drives the helper for one chain and decides dry bypass. Any failure —
 * load error, crash, or no answer within the timeout — puts the whole
 * chain into dry bypass rather than risking silence or a stuck call.
 */
export class Vst3ChainController {
	private readonly transport: Vst3HelperTransport;
	private readonly timeoutMs: number;
	private state: Vst3ChainState = {status: 'idle', failedSlotIds: [], totalLatencySamples: 0, reason: null};
	private readonly listeners = new Set<(state: Vst3ChainState) => void>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private pending = new Set<string>();
	private latencyBySlot = new Map<string, number>();

	public constructor(transport: Vst3HelperTransport, options: {readonly timeoutMs?: number} = {}) {
		this.transport = transport;
		this.timeoutMs = options.timeoutMs ?? 5000;
		transport.onEvent((event) => this.handleEvent(event));
	}

	public getState(): Vst3ChainState {
		return this.state;
	}

	public onStateChange(listener: (state: Vst3ChainState) => void): void {
		this.listeners.add(listener);
	}

	public loadChain(slots: ReadonlyArray<Vst3PluginSlot>): void {
		const active = slots.filter((slot) => slot.enabled && !slot.bypassed);
		this.pending = new Set(active.map((slot) => slot.id));
		this.latencyBySlot.clear();
		if (active.length === 0) {
			this.setState({status: 'idle', failedSlotIds: [], totalLatencySamples: 0, reason: null});
			return;
		}
		this.setState({status: 'loading', failedSlotIds: [], totalLatencySamples: 0, reason: null});
		for (const slot of active) {
			this.transport.send({type: 'load', slotId: slot.id, path: slot.path, stateBase64: slot.stateBase64});
		}
		this.armTimeout();
	}

	public dispose(): void {
		if (this.timer != null) clearTimeout(this.timer);
		this.transport.dispose();
	}

	private armTimeout(): void {
		if (this.timer != null) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			if (this.pending.size > 0) {
				this.setState({
					status: 'dry-bypass',
					failedSlotIds: [...this.pending],
					totalLatencySamples: 0,
					reason: 'VST3 helper did not answer in time; using dry input',
				});
				this.pending.clear();
			}
		}, this.timeoutMs);
	}

	private handleEvent(event: Vst3HelperEvent): void {
		switch (event.type) {
			case 'loaded': {
				this.pending.delete(event.slotId);
				this.latencyBySlot.set(event.slotId, event.latencySamples);
				if (this.pending.size === 0) {
					if (this.timer != null) clearTimeout(this.timer);
					this.setState({
						status: 'active',
						failedSlotIds: [],
						totalLatencySamples: [...this.latencyBySlot.values()].reduce((sum, value) => sum + value, 0),
						reason: null,
					});
				}
				return;
			}
			case 'load-failed': {
				this.pending.delete(event.slotId);
				if (this.timer != null) clearTimeout(this.timer);
				this.setState({
					status: 'dry-bypass',
					failedSlotIds: [event.slotId],
					totalLatencySamples: 0,
					reason: `Plugin failed to load (${event.reason}); using dry input`,
				});
				return;
			}
			case 'crashed': {
				if (this.timer != null) clearTimeout(this.timer);
				this.pending.clear();
				this.setState({
					status: 'dry-bypass',
					failedSlotIds: [],
					totalLatencySamples: 0,
					reason: `VST3 helper crashed (${event.reason}); using dry input`,
				});
				return;
			}
			default:
				return;
		}
	}

	private setState(state: Vst3ChainState): void {
		this.state = state;
		for (const listener of this.listeners) listener(state);
	}
}
