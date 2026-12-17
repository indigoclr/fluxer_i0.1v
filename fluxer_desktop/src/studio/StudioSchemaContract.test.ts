// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Duplicate-state contract tests (2026-12-14 duplicate B core).
 *
 * The renderer cannot import desktop studio modules, so types/defaults
 * exist in three places (renderer copies, desktop Types.ts, Rust
 * engine). These tests pin the single-source decisions so the copies
 * cannot silently drift apart again:
 * - one field per fact (discord.gainDb, voiceFx.bypassed; Dry/Wet
 *   and VCA removed with every legacy backup field deleted after
 *   migration, routes[] for output/monitor,
 *   freeze by slotId,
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
import {applyProfilePatch, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {BUILTIN_PARAM_RANGES, createBuiltinSlot, DEFAULT_BUILTIN_PARAMS, defaultStudioProfile, FIXED_STUDIO_SETTINGS, FIXED_STUDIO_SETTING_KEYS, TIER_OWNED_FIXED_SETTING_KEYS} from '@electron/studio/Types';
import {describe, expect, it} from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(repoRoot, relative), 'utf8').replace(/\r\n/g, '\n');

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

	it('dryWet removed and deleted; bypass copy wins once', () => {
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.voiceFx.dryWet = 1;
				raw.voiceFx.bypassed = false;
				raw.settings.voiceFxDryWet = 0.25;
				raw.settings.voiceFxBypassed = true;
			}),
		);
		expect('dryWet' in migrated.voiceFx).toBe(false);
		expect('legacyDryWet' in migrated.voiceFx).toBe(false);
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

	it('emptied freeze snapshot normalizes to null, hidden entries survive', () => {
		const emptied = migrateStudioProfile(
			legacyRaw((raw) => {
				// Unfreeze patch shape: removed keys arrive as null.
				raw.settings.mixerFrozenInsertEnabled = {'slot-a': null};
			}),
		);
		expect(emptied.settings.mixerFrozenInsertEnabled).toBeNull();
		const withHidden = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.settings.mixerFrozenInsertEnabled = {'slot-a': null, 'hidden-slot': true};
			}),
		);
		expect(withHidden.settings.mixerFrozenInsertEnabled).toEqual({'hidden-slot': true});
	});

	it('VCA removal folds the effective offset into gainDb once, then deletes group/offset', () => {
		// Separate-offset shape: base -9 + offset +6 = effective -3.
		const migrated = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].groupId = 'A';
				raw.strips[0].gainDb = -9;
				raw.settings.mixerVcaGainDb = {A: 6};
				raw.settings.mixerVcaOffsetMigrated = true;
			}),
		);
		expect(migrated.strips[0].gainDb).toBe(-3);
		expect('legacyGroupId' in migrated.strips[0]).toBe(false);
		expect('groupId' in migrated.strips[0]).toBe(false);
		expect('mixerVcaGainDb' in migrated.settings).toBe(false);
		expect('mixerVcaOffsetMigrated' in migrated.settings).toBe(false);
		expect('legacyMixerVcaGainDb' in migrated.settings).toBe(false);
		expect('legacyMixerVcaOffsetMigrated' in migrated.settings).toBe(false);
		// Second migration must not fold again; a profile carrying only
		// legacy backups was already folded and is just scrubbed.
		const again = migrateStudioProfile(structuredClone(migrated));
		expect(again.strips[0].gainDb).toBe(-3);
		const backupOnly = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].legacyGroupId = 'A';
				raw.strips[0].gainDb = -3;
				raw.settings.legacyMixerVcaGainDb = {A: 6};
				raw.settings.legacyMixerVcaOffsetMigrated = true;
			}),
		);
		expect(backupOnly.strips[0].gainDb).toBe(-3);
		expect('legacyGroupId' in backupOnly.strips[0]).toBe(false);
		expect('legacyMixerVcaGainDb' in backupOnly.settings).toBe(false);

		// Double-save shape: gainDb already includes the offset.
		const doubleSaved = migrateStudioProfile(
			legacyRaw((raw) => {
				raw.strips[0].groupId = 'B';
				raw.strips[0].gainDb = -3;
				raw.settings.mixerVcaGainDb = {B: 6};
				delete raw.settings.mixerVcaOffsetMigrated;
			}),
		);
		expect(doubleSaved.strips[0].gainDb).toBe(-3);
		expect('legacyGroupId' in doubleSaved.strips[0]).toBe(false);
		expect('legacyMixerVcaGainDb' in doubleSaved.settings).toBe(false);
		expect('legacyMixerVcaOffsetMigrated' in doubleSaved.settings).toBe(false);
	});

	it('legacy trackName unwinds into deviceName and is dropped', () => {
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
		const input = migrated.sources.find((source) => source.id === 'input-1');
		expect(voice).not.toHaveProperty('trackName');
		expect(voice).not.toHaveProperty('trackEnabled');
		expect(voice?.deviceName).toBe('マイク (USB)');
		expect(input?.kind).toBe('mixer-input');
		expect(input).not.toHaveProperty('trackName');
		expect(input?.deviceName).toBe('DAW.exe');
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

	it('preMigrated save matches the migrating save', () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-contract-'));
		try {
			const migrated = applyProfilePatch(defaultStudioProfile(), {settings: {masterGainDb: -3}});
			const saved = saveStudioProfile(base, migrated, {preMigrated: true});
			expect(saved.settings.masterGainDb).toBe(-3);
			expect(saved.revision).toBe(1);
			const again = saveStudioProfile(base, saved, {preMigrated: true});
			expect(again.revision).toBe(1);
		} finally {
			fs.rmSync(base, {recursive: true, force: true});
		}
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

describe('deleted manual test activity source', () => {
	it('test source is ignored and cannot set or clear real flags', () => {
		const activity = new ActivityAggregator();
		activity.update({source: 'discord', discordSending: true});
		// The manual call-test panel is deleted; its source
		// must not resurrect manual flags or clear real ones.
		expect(activity.update({source: 'test', discordSending: false}).discordSending).toBe(true);
		expect(activity.activeSources()).not.toContain('manual-test-discord');
		activity.update({source: 'discord', discordSending: false});
		expect(activity.state.discordSending).toBe(false);
		expect(
			activity.update({source: 'test', inCall: true, liveSharing: true, discordSending: true}),
		).toMatchObject({inCall: false, liveSharing: false, discordSending: false});
		expect(activity.reset()).toMatchObject({inCall: false, liveSharing: false, discordSending: false});
	});
});

describe('shared defaults', () => {
	it('renderer builtin-defaults.json equals desktop DEFAULT_BUILTIN_PARAMS', () => {
		const renderer = JSON.parse(read('fluxer_app/src/features/voice/studio/builtin-defaults.json'));
		expect(renderer).toEqual(JSON.parse(JSON.stringify(DEFAULT_BUILTIN_PARAMS)));
		// iLIMIT section: off, attack 0.01ms, release 100ms.
		expect(renderer.gain).toMatchObject({limiterEnabled: false, limiterCeilingDb: -1, limiterThresholdDb: -3, limiterAttackMs: 0.01, limiterReleaseMs: 100});
		expect(renderer.gain).not.toHaveProperty('limiterTruePeak');
		expect(renderer).not.toHaveProperty('limiter');
	});

	it('rust iLIMIT defaults match (off, -1/-3, attack 0.01ms, release 100ms)', () => {
		const dsp = read('fluxer_desktop/native/studio-engine/src/dsp.rs');
		expect(dsp).toContain('limiter_enabled: false');
		expect(dsp).not.toContain('limiter_true_peak');
		expect(dsp).toContain('limiter_ceiling_db: -1.0');
		expect(dsp).toContain('limiter_threshold_db: -3.0');
		expect(dsp).toContain('limiter_attack_ms: 0.01');
		expect(dsp).toContain('limiter_release_ms: 100.0');
		expect(dsp).not.toContain('upward_max_boost_db');
	});

	it('rust discord gain reads canonical discord.gainDb', () => {
		const config = read('fluxer_desktop/native/studio-engine/src/config.rs');
		expect(config).toContain('discord.gainDb');
	});
});

describe('fixed settings list completeness', () => {
	it('all 15 fixed keys are deleted and leave no live or backup field', () => {
		expect(Object.keys(FIXED_STUDIO_SETTINGS)).toHaveLength(10);
		expect(TIER_OWNED_FIXED_SETTING_KEYS).toHaveLength(5);
		expect(FIXED_STUDIO_SETTING_KEYS).toHaveLength(15);
		expect(new Set(FIXED_STUDIO_SETTING_KEYS).size).toBe(15);
		const legacyValues = Object.fromEntries(FIXED_STUDIO_SETTING_KEYS.map((key) => [key, `legacy-${key}`]));
		const migrated = migrateStudioProfile(legacyRaw((raw) => {
			Object.assign(raw.settings, legacyValues);
			raw.sources[0].silenceThresholdDb = -55;
		}));
		for (const key of FIXED_STUDIO_SETTING_KEYS) {
			expect(key in migrated.settings, key).toBe(false);
		}
		expect('legacyFixedSettings' in migrated.settings).toBe(false);
		expect('silenceThresholdDb' in migrated.sources[0]).toBe(false);
		expect('legacySilenceThresholdDb' in migrated.sources[0]).toBe(false);
		// New profiles generate none of the fixed keys.
		const fresh = defaultStudioProfile();
		for (const key of FIXED_STUDIO_SETTING_KEYS) expect(key in fresh.settings, key).toBe(false);
		expect('silenceThresholdDb' in fresh.sources[0]).toBe(false);
	});

	it('fixed consumers use the constants / tier caps, never profile values', () => {
		const ipc = read('fluxer_desktop/src/main/StudioIpc.ts');
		for (const key of ['publishSeparateTracks', 'musicPreset', 'audioBitrateKbps', 'maxTracks', 'trackFallback']) {
			expect(ipc).toContain(`FIXED_STUDIO_SETTINGS.${key}`);
		}
		const profileStore = read('fluxer_desktop/src/studio/ProfileStore.ts');
		expect(profileStore).toContain('FIXED_STUDIO_SETTING_KEYS');
		const tab = read('fluxer_app/src/features/user/components/modals/tabs/StudioTab.tsx');
		for (const key of FIXED_STUDIO_SETTING_KEYS) {
			expect(tab, key).not.toMatch(new RegExp(`settings\\.${key}\\s*=`));
		}
		const config = read('fluxer_desktop/native/studio-engine/src/config.rs');
		// Silence warning is fixed in the DSP detector, not a config
		// field; power grace is Electron-owned. Neither is read from
		// the profile by the engine.
		const dsp = read('fluxer_desktop/native/studio-engine/src/dsp.rs');
		expect(dsp).toContain('const THRESHOLD_DB: f32 = -70.0;');
		expect(dsp).toContain('const WARN_AFTER_MS: u64 = 3000;');
		expect(config).not.toContain('silence_warning_enabled');
		expect(config).not.toContain('power_grace_ms');
		// Separate Voice/Live tracks and the 8-track cap are fixed
		// in the bridge plan, so the engine has no such fields.
		expect(config).not.toContain('publish_separate_tracks');
		expect(config).not.toContain('max_tracks');
		expect(config).not.toContain('music_preset');
		// Meter fps reaches the engine only as the tier-owned injection.
		const engine = read('fluxer_desktop/src/main/StudioEngine.ts');
		expect(engine).toContain('meterFps: hooks.meterFps');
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
		// One contract, plus `persisted`: false only while a drag
		// edit is deferred in main (revision = last persisted).
		expect(ipc).toMatch(/ok: true,\s+profile: saved,\s+problems,\s+revision: saved\.revision \?\? 0,\s+persisted: !deferPersist/);
		expect(ipc).toContain('conflict: profile was changed by another surface');
	});

	it('chain bypass is the only whole-chain switch; Dry/Wet UI is gone', () => {
		const tab = read(surfaces[0] as string);
		expect(tab).toContain('profile.voiceFx.bypassed');
		expect(tab).not.toContain('draft.voiceFx.dryWet');
		expect(tab).not.toContain('Dry/Wet（声チェーン）');
		const config = read('fluxer_desktop/native/studio-engine/src/config.rs');
		expect(config).not.toContain('chain_dry_wet');
	});

	it('VCA UI and engine offset are gone; only legacy backup remains', () => {
		for (const surface of surfaces) {
			const source = read(surface);
			expect(source, surface).not.toMatch(/settings\.mixerVcaGainDb/);
			expect(source, surface).not.toMatch(/kind="vca"|kind: 'vca'|onGroupChange/);
		}
		const config = read('fluxer_desktop/native/studio-engine/src/config.rs');
		expect(config).not.toContain('mixerVcaGainDb');
		expect(config).not.toContain('vca_offset');
		const mixer = read('fluxer_desktop/src/studio/Mixer.ts');
		expect(mixer).not.toContain('mixerVcaGainDb');
		expect(mixer).not.toContain('effectiveStripGainDb');
	});

	it('quality tier: renderer never writes video/meter fields or samples load to degrade', () => {
		const tab = read(surfaces[0] as string);
		expect(tab).not.toContain('applyEffectiveTier');
		expect(tab).not.toContain('pollMachineLoad');
		expect(tab).not.toMatch(/settings\.videoWidth\s*=/);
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
		const voiceTab = read('fluxer_app/src/features/user/components/modals/tabs/UserVoiceTab.tsx');
		expect(voiceTab).toContain('noteStandardMicExplicitChange');
		expect(voiceTab).toContain('verifyStandardMicSync');
	});

	it('every standard inputDeviceId writer goes through the explicit-selection guard + verify', () => {
		// Settings tab, voice settings menu, new-device prompt
		// and the domain-migration auto-remap all change the
		// standard selection; none may write it unverified.
		// (Mixer-side changes go through the mixer guard in
		// MicDeviceSync; hydration after restart is gated by
		// the persisted standardMicSync proof.)
		for (const surface of [
			'fluxer_app/src/features/user/components/modals/tabs/UserVoiceTab.tsx',
			'fluxer_app/src/features/voice/components/VoiceSettingsMenus.tsx',
			'fluxer_app/src/features/auth/state/NewDeviceMonitoring.tsx',
			'fluxer_app/src/features/app/domain_migration/DomainMigrationDeviceRemap.ts',
		]) {
			const source = read(surface);
			expect(source, surface).toContain('noteStandardMicExplicitChange');
			expect(source, surface).toContain('failStandardMicExplicitChange');
			expect(source, surface).toContain('verifyStandardMicSync');
		}
		const sync = read('fluxer_app/src/features/voice/studio/MicDeviceSync.ts');
		expect(sync).toContain('standardMicSync');
	});
});

describe('builtin ranges single source (2026-12-15)', () => {
	it('renderer builtin-ranges.json equals desktop BUILTIN_PARAM_RANGES', () => {
		const renderer = JSON.parse(read('fluxer_app/src/features/voice/studio/builtin-ranges.json'));
		expect(renderer).toEqual(JSON.parse(JSON.stringify(BUILTIN_PARAM_RANGES)));
		// Gate threshold/range bottom is the -90 dB -inf sentinel in
		// TS, editor and Rust alike.
		expect(BUILTIN_PARAM_RANGES.gate.thresholdDb).toEqual([-90, 0]);
		expect(BUILTIN_PARAM_RANGES.gate.rangeDb).toEqual([-90, 0]);
		const dsp = read('fluxer_desktop/native/studio-engine/src/dsp.rs');
		expect(dsp).toContain('clamp_finite(self.threshold_db, -90.0, 0.0');
	});

	it('editor knobs take min/max/default from builtinParamRange only', () => {
		const strip = read('fluxer_app/src/features/voice/components/mixer/ChannelStrip.tsx');
		const knobLines = strip.split('\n').filter((line) => line.includes('<ParamKnob'));
		expect(knobLines.length).toBeGreaterThan(15);
		for (const line of knobLines) {
			expect(line).toContain('{...builtinParamRange(');
			expect(line).not.toMatch(/\smin=\{/);
			expect(line).not.toMatch(/\smax=\{/);
			expect(line).not.toContain('defaultValue=');
		}
		// Gain limiter fallbacks match defaults; no TP/upward UI.
		expect(strip).toContain("bool('limiterEnabled', false)");
		expect(strip).not.toContain('limiterTruePeak');
		expect(strip).toContain("num('limiterAttackMs', 0.01)");
		expect(strip).toContain("num('limiterReleaseMs', 100)");
		expect(strip).not.toContain('μs');
		// Gate range -inf: GR displays -∞ at the -90 sentinel.
		expect(strip).toContain("gateMinusInf ? '-∞'");
		expect(strip).not.toContain('upward');
	});

	it('eq slope snaps 18 -> 12 and 24 -> 24 like Rust/editor', () => {
		const dsp = read('fluxer_desktop/native/studio-engine/src/dsp.rs');
		expect(dsp).toContain('if section.slope >= 24 { 24 } else { 12 }');
	});
});

describe('self/stereo test deletion (2026-12-15)', () => {
	it('no UI, preload bridge, search or StereoCheck remains; mic test stays', () => {
		expect(fs.existsSync(path.join(repoRoot, 'fluxer_desktop/src/studio/StereoCheck.ts'))).toBe(false);
		const tab = read('fluxer_app/src/features/user/components/modals/tabs/StudioTab.tsx');
		expect(tab).not.toContain('selfTest');
		expect(tab).not.toContain('runStereoTest');
		expect(tab).not.toContain('セルフテストを実行');
		expect(tab).not.toContain('ステレオ確認テスト');
		const preload = read('fluxer_desktop/src/preload/index.ts');
		expect(preload).not.toContain('fluxer-studio:self-test');
		const sections = read('fluxer_app/src/features/user/components/settings_utils/section_registry/StudioSections.ts');
		expect(sections).not.toContain('セルフ');
		expect(sections).not.toContain('ステレオ確認');
		const index = read('fluxer_app/src/features/user/components/settings_utils/search_index/StudioIndex.ts');
		expect(index).not.toContain('セルフテスト');
		expect(index).not.toContain('ステレオ確認');
		// Fixed stereo-test settings are gone from the constants and
		// deleted from stored profiles by the closed allowlist.
		for (const key of ['stereoTestLeftHz', 'stereoTestRightHz', 'stereoTestLevel', 'stereoSeparationDb']) {
			expect(key in FIXED_STUDIO_SETTINGS, key).toBe(false);
			expect(FIXED_STUDIO_SETTING_KEYS).not.toContain(key);
		}
		const migrated = migrateStudioProfile(legacyRaw((raw) => {
			raw.settings.stereoTestLeftHz = 440;
			raw.settings.stereoSeparationDb = 20;
		}));
		expect('stereoTestLeftHz' in migrated.settings).toBe(false);
		expect('stereoSeparationDb' in migrated.settings).toBe(false);
	});

	it('wide mode abolished: strips always narrow, saved mixerNarrow preserved unwired', () => {
		const strip = read('fluxer_app/src/features/voice/components/mixer/ChannelStrip.tsx');
		// No narrow/wide switch remains: the narrow strip class
		// is applied unconditionally and no prop branches on it.
		expect(strip).toContain('styles.stripNarrow,');
		expect(strip).not.toContain('props.narrow');
		expect(strip).not.toContain('mixerNarrow');
		expect(strip).not.toContain('MIXER_NARROW_AUTO_MAX_WIDTH_PX');
		expect(strip).not.toContain("settings.mixerNarrow ? 'Narrow' : 'Wide'");
		// Saved value still round-trips in the profile schema.
		expect(read('fluxer_desktop/src/studio/ProfileStore.ts')).toContain('cleanSettings.mixerNarrow');
	});

	it('meter size change abolished: no Meters button, fixed-size meters, saved mixerWideMeters preserved unwired', () => {
		const strip = read('fluxer_app/src/features/voice/components/mixer/ChannelStrip.tsx');
		expect(strip).not.toContain('Wide Meters');
		expect(strip).not.toContain('wideMeters');
		expect(strip).not.toContain('onToggleWide');
		expect(read('fluxer_app/src/features/voice/components/mixer/ChannelStrip.module.css')).not.toContain(
			'.meterWide',
		);
		// Saved value still round-trips in the profile schema.
		expect(read('fluxer_desktop/src/studio/ProfileStore.ts')).toContain('cleanSettings.mixerWideMeters');
	});

	it('mixer presets abolished: no preset UI/save/load, saved mixerPresets preserved unwired', () => {
		const tab = read('fluxer_app/src/features/user/components/modals/tabs/StudioTab.tsx');
		expect(tab).not.toContain('プリセット保存');
		expect(tab).not.toContain('プリセット読込');
		expect(tab).not.toContain('buildMinimalMixerPreset');
		expect(tab).not.toContain('applyMinimalMixerPreset');
		expect(
			read('fluxer_app/src/features/user/components/settings_utils/search_index/StudioIndex.ts'),
		).not.toContain('studio-mixer-preset');
		// Saved preset data still round-trips in the profile schema.
		expect(read('fluxer_desktop/src/studio/ProfileStore.ts')).toContain('cleanSettings.mixerPresets');
	});
});
