# Pinned GitHub-authoritative files (provenance)

Recorded in-repo 2026-12-17 (audit medium: provenance lived only in
the out-of-repo sync script, so a fresh clone could not explain why
these three files differ from the build branches).

## What is pinned

Exactly three paths diverge, by exact blob, between this local tree
and the GitHub build branches (`portable-phase1`, `portable-linux`
of `indigoclr/fluxer_i0.1v`). The GitHub copy is authoritative for
builds; the sync never overwrites these paths, and the tree-identity
proof fails if EITHER side changes from the pinned blob (including
someone overwriting the remote with the local copy, or the file
disappearing). No other divergence is allowed.

| Path | Local blob (this tree) | Remote blob (GitHub, authoritative) |
|---|---|---|
| `fluxer_app/src/app/router/routes/RouterRoutes.ts` | `2f420449892f4551cbe7a34a4ceec7b02489fa97` | `3ff1d49e151e1343698300208d780aef5d7fc405` |
| `fluxer_app/src/features/app/components/layout/GuildsLayout.module.css` | `5d85a4df68be9cfb58ed583a98a96d426bee0c71` | `0645b4b87acf92b052ec86c3dd4200fa424ada04` |
| `fluxer_app/src/features/app/components/skeleton/GuildRailSkeleton.module.css` | `29d67d7614d901a08aa0737606a6dde12ac22db8` | `4b040f8406b2e17099ceba270acc075103b76d25` |

Local blobs verified with `git hash-object` at HEAD `a98e976c`
(2026-12-17). One TypeScript route file and two CSS modules — not
three CSS files, as earlier shorthand had it.

## Provenance, honestly

- Local history: the last local commit touching all three is the
  upstream refactor `3f98a80d` ("move packages into fluxer_common
  js and rs (#4692)"). No portable commit in this tree modified
  them.
- The remote copies were changed directly on GitHub (outside this
  tree's history), which is why they have no local commit. The
  original reason/author for the remote edit is **not recorded**
  anywhere found on 2026-12-17 (not in this repo, not in the sync
  script beyond "pinned GitHub-authoritative"). Do not invent one.
  This is a known debt, not a design decision.
- Consequence: builds ship the REMOTE content of these three files.
  Reading the local copy does not tell you exactly what a build
  contains for router routes / guild layout / guild rail skeleton.
  Any audit of those surfaces must fetch the remote blobs above.

## Rules

1. Never edit these paths locally expecting the change to ship: the
   identity proof will (correctly) fail the sync instead.
2. Never "fix" the divergence by overwriting either side without
   first diffing local vs remote blobs and recording which content
   is wanted and why, here, with date.
3. Proper resolution (preferred, not yet done): fetch the three
   remote blobs, diff against local, adopt the intended content
   into this tree in a normal commit, then remove the pin from the
   sync script and this file in the same change. Until then the pin
   list here and in the sync script must stay byte-identical in
   paths and blobs.
4. Adding any new pinned path requires an entry here first, with
   reason and date. Unlimited or unrecorded allowances are banned.
