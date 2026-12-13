# Maintenance: tracking upstream Fluxer

Goal: when upstream Fluxer changes fundamentally, this fork rebases in
hours, not weeks. That only works if the fork stays a small, layered
patch series on top of a pinned upstream commit.

## Principles

1. **New files over edits.** New behaviour goes in new files
   (`src/studio/`, `src/common/PortableData.ts`, scripts, docs).
   Upstream files get the smallest possible mechanical hook.
2. **One concern per commit.** Portable foundation, studio core, IPC,
   packaging, and each Phase 7 deletion area are separate commits, so
   any one can be dropped, reordered or re-applied independently.
3. **Pure core, thin adapters.** `src/studio/*` has no Electron or
   renderer imports. If upstream restructures the app, only the
   adapter layer (`StudioIpc.ts`, bootstrap hooks) needs rewriting.
4. **Spec moves with code.** Every behaviour change updates
   `docs/SPEC.md` (including its change log) in the same commit.
5. **Tests pin the invariants.** `PortableData.test.ts` and
   `Studio.test.ts` encode the rules in SPEC §1. A rebase that breaks
   them is wrong even if it compiles.

## Updating to a new upstream

```bash
git fetch origin
git log --oneline <old-base>..origin/main -- fluxer_desktop fluxer_app/src
git rebase origin/main portable-phase1   # resolve per commit
```

Then, in order:

1. Check the files this fork touches upstream-side (SPEC §2 table).
   If upstream renamed/moved them, re-apply the hook at the new
   location instead of resurrecting the old file.
2. Re-run the unit tests and typecheck; fix adapter-layer breakage
   first, studio core last (it should rarely change).
3. For Phase 7 deletions: re-run the residual-reference greps from
   the deletion report (`plutonium`, `gift`, `neko`, `helpArticle`,
   `rnnoise`, `deep_filter`, …). New upstream features may reintroduce
   upsells or noise processing; remove them in a new scoped commit.
4. Verify the portable contract on a packaged artifact: no protocol
   registration, temp inside the data folder, read-only folder shows
   the fallback dialog, settings survive an app-folder replacement.
5. Update the base commit in `docs/SPEC.md` and add a change-log line.

## Conflict hotspots (expect these)

- `fluxer_desktop/src/main/Bootstrap.ts`, `UserDataPath.ts`,
  `DeepLinks.ts`, `LinuxDesktopEntry.ts` — portable hooks.
- `fluxer_desktop/src/main/index.ts` — one `studio-ipc` phase line.
- `fluxer_app` settings/routing registries — Phase 7 removals.
- Voice settings UI — noise-suppression options removed; upstream
  audio changes land here often. Keep `none`/`gate` only.

## Version-sensitive dependencies

Re-verify against official docs before each release; do not trust
snapshots: Electron, electron-builder, Velopack (update replaces the
app directory — portable data must stay outside it), VST3 SDK
(3.8+ MIT; older SDKs keep old terms), ASIO licence path, Discord
DAVE enforcement and `@discordjs/voice` version, LiveKit stereo/Opus
behaviour. Licence inventory is per shipped artifact, including
native modules and models (AGPL outbound).

## Studio engine (native)

- Crate: `fluxer_desktop/native/studio-engine/` (detached `[workspace]`,
  protocol in its README). Build per arch before packaging:
  `node scripts/build-studio-engine.mjs --target x86_64-pc-windows-msvc`
  (arm64: `aarch64-pc-windows-msvc`). electron-builder copies
  `dist-bin/studio-engine.exe` to `resources/studio-engine/` only when
  present — CI must build it or the portable ZIP ships without audio.
- Re-verify VST3 IID constants against vendored SDK 3.8 headers before
  first real-plugin acceptance; they are marked TODO in vst3_windows.rs.

## Release checklist

- [ ] Tests + typecheck green on the rebased branch
- [ ] SPEC.md base commit and change log updated
- [ ] Portable ZIPs per OS/arch with SHA-256 from final bytes
- [ ] Signing/notarization status stated honestly (unsigned is a
      release decision, not a silent default)
- [ ] Clean-environment smoke per artifact (see SPEC §6 limits)
- [ ] Unverified combinations listed in the release notes
