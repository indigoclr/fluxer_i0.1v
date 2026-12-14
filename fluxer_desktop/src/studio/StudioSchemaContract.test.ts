// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Duplicate-state contract tests (2026-12-14 duplicate B core).
 *
 * The renderer cannot import desktop studio modules, so types/defaults
 * exist in three places (renderer copies, desktop Types.ts, Rust
 * engine). These tests pin the single-source decisions so the copies
 * cannot silently drift apart again:
 * - one field per fact (discord.gainDb, voiceFx.dryWet/bypassed,
 *   routes[] for output/monitor, VCA offset, freeze by slotId,
 *   display/publish/device names)
 * - partial profile updates + revision instead of whole-profile saves
 * - one save contract {ok, profile, problems, revision}
 * - main process is the only quality-tier controller
 * - built-in defaults identical across renderer/desktop/Rust
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityAggregator} from '@electron/studio/Activity';
import {effectiveStripGainDb} from '@electron/studio/Mixer';
import {applyProfilePatch, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {createBuiltinSlot, DEFAULT_BUILTIN_PARAMS, defaultStudioProfile} from '@electron/studio/Types';
import {describe, expect, it} from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(repoRoot, relative), 'utf8');

function legacyRaw(mutate: (raw: Record<string, any>) => void): Record<string, any> {
	const raw = structuredClone(defaultStudioProfile()) as unknown as Record<string, any>;
	mutate(raw);
	return raw;
}

describe('single-field migration', () => {
	it('discord gain: legacy settings copy wins once, then is dropped', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.discord.gainDb = -2;
				raw.settings.discordGainDb = -7;
			}),
		);
		expect(migrated.discord.gainDb).toBe(-7);
		expect('discordGainDb' in migrated.settings).toBe(false);
	});

	it('dryWet/bypass: legacy settings copies win once, then are dropped', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.voiceFx.dryWet = 1;
				raw.voiceFx.bypassed = false;
				raw.settings.voiceFxDryWet = 0.25;
				raw.settings.voiceFxBypassed = true;
			}),
		);
		expect(migrated.voiceFx.dryWet).toBe(0.25);
		expect(migrated.voiceFx.bypassed).toBe(true);
		expect('voiceFxDryWet' in migrated.settings).toBe(false);
		expect('voiceFxBypassed' in migrated.settings).toBe(false);
	});

	it('dead busAssignment flags an existing route only, never invents one', () => {
		const flagged = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].busAssignment = 'voice';
				raw.strips[0].monitor = true;
				raw.strips[0].monitorGainDb = -3;
				raw.routes = [
					{id: 'r-live', fromId: raw.strips[0].sourceId, toId: 'live-bus', enabled: true, gainDb: 0},
					{id: 'r-voice', fromId: raw.strips[0].sourceId, toId: 'fluxer-voice', enabled: true, gainDb: 0},
				];
			}),
		);
		expect(flagged.routes.find((route) => route.id === 'r-voice')?.mainOutput).toBe(true);
		expect(flagged.routes.find((route) => route.id === 'r-live')?.mainOutput).not.toBe(true);
		expect('busAssignment' in flagged.strips[0]).toBe(false);
		expect('monitor' in flagged.strips[0]).toBe(false);
		expect('monitorGainDb' in flagged.strips[0]).toBe(false);

		const invented = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].busAssignment = 'discord';
				raw.routes = [];
			}),
		);
		expect(invented.routes).toHaveLength(0);
	});

	it('freeze snapshot converts positional array to slotId record', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.settings.gateInsertMigrated = true;
				raw.voiceFx.vst3Slots = [createBuiltinSlot('eq', 'slot-a'), createBuiltinSlot('gate', 'slot-b')];
				raw.settings.mixerFrozenInsertEnabled = [true, false];
			}),
		);
		expect(migrated.settings.mixerFrozenInsertEnabled).toEqual({'slot-a': true, 'slot-b': false});
	});

	it('VCA double-save unwinds once, preserving effective gain', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].groupId = 'vca-1';
				raw.strips[0].gainDb = -3; // already includes +6 VCA delta
				raw.settings.mixerVcaGainDb = {'vca-1': 6};
				delete raw.settings.mixerVcaOffsetMigrated;
			}),
		);
		const strip = migrated.strips[0];
		expect(strip.gainDb).toBe(-9);
		expect(effectiveStripGainDb(strip, migrated.settings)).toBe(-3);
		expect(migrated.settings.mixerVcaOffsetMigrated).toBe(true);
		// Second migration must not unwind again.
		const again = migrateStudioProfile(structuredClone(migrated));
		expect(again.strips[0].gainDb).toBe(-9);
	});

	it('trackName splits into display / publish / device', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.sources = [
					{
						...raw.sources[0],
						id: 'voice-mic',
						kind: 'voice-mic',
						name: '声',
						trackName: '声',
						deviceName: 'マイク (USB)',
					},
					{
						...raw.sources[0],
						id: 'daw-share',
						kind: 'daw-share',
						name: 'DAW',
						trackName: 'DAW.exe',
						targetProcessName: 'DAW.exe',
						deviceName: null,
					},
				];
			}),
		);
		const voice = migrated.sources.find((source) => source.id === 'voice-mic');
		const daw = migrated.sources.find((source) => source.id === 'daw-share');
		expect(voice?.trackName).toBe('');
		expect(voice?.deviceName).toBe('マイク (USB)');
		expect(daw?.trackName).toBe('');
		expect(daw?.deviceName).toBe('DAW.exe');
	});

	it('revision is preserved, invalid revision resets to 0', () => {
		expect(migrateStudioProfile(legacyRaw((raw) => { raw.revision = 41; })).revision).toBe(41);
		expect(migrateStudioProfile(legacyRaw((raw) => { raw.revision = -1; })).revision).toBe(0);
	});
});

describe('partial update + revision', () => {
	it('patch merges onto current profile without reverting other fields', () => {
		const current = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.discord.gainDb = -5;
				raw.revision = 7;
			}),
		);
		const patched = applyProfilePatch(current, {settings: {masterGainDb: -2}, revision: 999, bogus: 1});
		expect(patched.settings.masterGainDb).toBe(-2);
		expect(patched.discord.gainDb).toBe(-5);
		expect(patched.revision).toBe(7);
		expect('bogus' in patched).toBe(false);
	});

	it('save bumps revision monotonically and skips identical saves', () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-contract-'));
		try {
			const first = saveStudioProfile(base, defaultStudioProfile());
			const second = saveStudioProfile(base, first);
			expect(second.revision).toBe(first.revision);
			const changed = structuredClone(first);
			(changed.settings as {masterGainDb: number}).masterGainDb = -4;
			const third = saveStudioProfile(base, changed);
			expect(third.revision).toBe(first.revision + 1);
		} finally {
			fs.rmSync(base, {recursive: true, force: true});
		}
	});
});

describe('test activity residue', () => {
	it('test discord toggle works and never clears the real adapter', () => {
		const activity = new ActivityAggregator();
		activity.update({source: 'discord', discordSending: true});
		expect(activity.update({source: 'test', discordSending: true}).discordSending).toBe(true);
		expect(activity.activeSources()).toContain('manual-test-discord');
		// Clearing the test toggle leaves real sending untouched.
		expect(activity.update({source: 'test', discordSending: false}).discordSending).toBe(true);
		activity.update({source: 'discord', discordSending: false});
		expect(activity.state.discordSending).toBe(false);
		// Reset clears manual flags too.
		activity.update({source: 'test', inCall: true, liveSharing: true, discordSending: true});
		expect(activity.reset()).toMatchObject({inCall: false, liveSharing: false, discordSending: false});
	});
});

describe('shared defaults', () => {
	it('renderer builtin-defaults.json equals desktop DEFAULT_BUILTIN_PARAMS', () => {
		const renderer = JSON.parse(read('fluxer_app/src/features/voice/studio/builtin-defaults.json'));
		expect(renderer).toEqual(JSON.parse(JSON.stringify(DEFAULT_BUILTIN_PARAMS)));
		// Limiter upward defaults unified at 100/300 (was 50/200 in mixer).
		expect(renderer.limiter.upwardAttackMs).toBe(100);
		expect(renderer.limiter.upwardReleaseMs).toBe(300);
	});

	it('rust limiter defaults match (upward 100/300)', () => {
		const dsp = read('fluxer_desktop/native/studio-engine/src/dsp.rs');
		expect(dsp).toContain('upward_attack_ms: 100.0');
		expect(dsp).toContain('upward_release_ms: 300.0');
	});

	it('rust discord gain reads canonical discord.gainDb', () => {
		const config = read('fluxer_desktop/native/studio-engine/src/config.rs');
		expect(config).toContain('discord.gainDb');
	});
});

describe('renderer single-source contract', () => {
	const surfaces = [
		'fluxer_app/src/features/user/components/modals/tabs/StudioTab.tsx',
		'fluxer_app/src/features/voice/components/mixer/ChannelStrip.tsx',
		'fluxer_app/src/features/voice/components/mixer/StudioMixerPanel.tsx',
		'fluxer_app/src/features/voice/components/discord/DiscordMode.tsx',
		'fluxer_app/src/features/voice/components/modals/ScreenSharePickerModal.tsx',
	];

	it('no surface writes the legacy duplicate fields', () => {
		for (const surface of surfaces) {
			const source = read(surface);
			expect(source, surface).not.toMatch(/settings\.discordGainDb/);
			expect(source, surface).not.toMatch(/settings\.voiceFxDryWet/);
			expect(source, surface).not.toMatch(/settings\.voiceFxBypassed/);
			expect(source, surface).not.toMatch(/\.monitorGainDb\s*=/);
			expect(source, surface).not.toMatch(/\.busAssignment\s*=/);
		}
	});

	it('every surface saves via partial patch, one contract', () => {
		// ChannelStrip only edits a draft; the panel owns saving.
		const savingSurfaces = surfaces.filter((surface) => !surface.endsWith('ChannelStrip.tsx'));
		for (const surface of savingSurfaces) {
			expect(read(surface), surface).toContain('saveProfilePatch');
		}
		const ipc = read('fluxer_desktop/src/main/StudioIpc.ts');
		expect(ipc).toContain('fluxer-studio:update-profile');
		expect(ipc).toMatch(/ok: true, profile: saved, problems, revision/);
		expect(ipc).toContain('conflict: profile was changed by another surface');
	});

	it('dry/wet and chain bypass are visible/editable single fields', () => {
		const tab = read(surfaces[0] as string);
		expect(tab).toContain('profile.voiceFx.bypassed');
		expect(tab).toContain('draft.voiceFx.dryWet');
		expect(tab).toContain('Dry/Wet');
	});

	it('quality tier: renderer never writes scene/meter fields or samples load to degrade', () => {
		const tab = read(surfaces[0] as string);
		expect(tab).not.toContain('applyEffectiveTier');
		expect(tab).not.toContain('pollMachineLoad');
		expect(tab).not.toMatch(/settings\.sceneWidth\s*=/);
		expect(tab).not.toMatch(/settings\.meterFps\s*=/);
		expect(tab).toContain('mainQuality');
		const ipc = read('fluxer_desktop/src/main/StudioIpc.ts');
		expect(ipc).toContain('quality:');
		expect(ipc).toContain('effectiveTier');
	});

	it('mic sync is by name with an ambiguous badge, never guessed', () => {
		const sync = read('fluxer_app/src/features/voice/studio/MicDeviceSync.ts');
		expect(sync).toContain('matchDeviceByName');
		expect(sync).toContain('ambiguousMicBadge');
		expect(read('fluxer_app/src/features/user/components/modals/tabs/UserVoiceTab.tsx')).toContain(
			'syncStandardMicToStudio',
		);
	});
});
