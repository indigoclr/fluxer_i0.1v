# Packaging the Fluxer desktop app

> Portable-fork note (2026-12-14): this is the upstream distribution
> packaging document. The portable build (`portable-phase1`) is
> stable-only and has removed the official updater/Velopack, module
> update network path, tray residence, built-in noise suppression
> (DeepFilterNet) and AEC/AGC; updates are manual ZIP replacement
> keeping `data/` (see `docs/SPEC.md` §2.5 and `PORTABLE.md`).
> Passages below describing the updater, module feed, tray icon or
> noise-suppression assets describe upstream/offline distro builds,
> not the shipped portable build.

This page is for people who build the Fluxer desktop app from source for a Linux distribution, such as nixpkgs, Flathub, the AUR or a Debian-style archive. It lists every dependency, the system libraries each native module links against, which modules the app can start without, and the one command that builds the app with no network access.

Our own release pipeline is in `tools/ci` and does more than a distribution needs. You don't have to run or read it. [What our CI does that you can skip](#what-our-ci-does-that-you-can-skip) lists the extra steps.

## What you build

The desktop app is an Electron app that bundles the Fluxer web app. A desktop build therefore also builds the web app in `fluxer_app`, including three small Rust crates compiled to WebAssembly. There's no way to build the desktop app without the web app.

Linux on x64 and arm64 is supported. We build the macOS and Windows apps ourselves.

## Source and version

Package the stable version our own Linux packages ship. It's `shell.latest_version` in [the stable feed](https://pkgs.fluxer.com/desktop/stable/linux/x64/modules.json), and you can read it with `curl -fsS https://pkgs.fluxer.com/desktop/stable/linux/x64/modules.json | jq -r .shell.latest_version`. Build that version from the tag `fluxer-desktop-stable@<version>`, which points at its source commit.

Don't take the newest `fluxer-desktop-stable@` tag instead. We also tag releases that only update the web app inside our own installs, and builds we hold back, and neither of them is a version we shipped as a desktop app. This portable build is stable-only; the canary/development channels were removed (2026-12-14).

This page and the build steps on it apply from the first stable release whose tag contains this file. Older tags need our patched Electron and don't have the `package:dir` script.

The version isn't stored in the source tree, and you pass it to the build as `BUILD_VERSION`. The build doesn't look at git metadata, and a tarball of the tag works the same as a checkout.

## Toolchain

| Tool | Version | Used for |
| --- | --- | --- |
| Node.js | 26 | Everything in JavaScript |
| pnpm | 11, ideally the version in `packageManager` in the root `package.json` | Installing JavaScript dependencies |
| Rust | 1.100.1 in our CI, with the `wasm32-unknown-unknown` target | The native modules, `fluxer-ci` and the WebAssembly crates |
| wasm-bindgen-cli | The `wasm-bindgen` version in the root `Cargo.lock` (0.2.130 at the time of writing) | Generating JavaScript bindings for the WebAssembly crates |
| clang that can target wasm32, plus llvm-ar | Any recent LLVM | The C code inside the WebAssembly crates (zstd and libwebp) |
| libclang | Any recent LLVM | bindgen in the PipeWire, libfido2 and hunspell crates |
| C and C++ compiler | GCC or clang | Bundled SQLite and hunspell, and ring |
| pkg-config | | Finding PipeWire, libfido2 and libudev |

The build looks for a wasm32-capable clang on its own. If your default clang can't target wasm32, set `CC_wasm32_unknown_unknown` and `AR_wasm32_unknown_unknown` to a clang and llvm-ar that can.

If `wasm-bindgen` on `PATH` has a different version, the build tries `cargo install wasm-bindgen-cli`, which fails without network. Put the matching version on `PATH` first.

These are the development headers you need, with the Debian and Fedora packages that have them.

| Library | Debian | Fedora |
| --- | --- | --- |
| PipeWire 0.3.65 or newer | `libpipewire-0.3-dev` | `pipewire-devel` |
| libfido2 | `libfido2-dev` | `libfido2-devel` |
| libudev | `libudev-dev` | `systemd-devel` |

You don't need python3, readelf, fpm, rpm or the AppImage tools for the build described here. Our CI uses them for the patched Electron check and the release packages.

## Fetching dependencies

Everything below needs network once, and after that the build runs offline.

Two pnpm settings matter for an offline build. Set both in the environment for every pnpm command, including the ones the build runs for you.

| Setting | Why |
| --- | --- |
| `pnpm_config_pm_on_fail=ignore` | The root `package.json` has an exact pnpm version in `packageManager`. Without this, a pnpm of another version tries to download that one, which fails offline. |
| `pnpm_config_trust_lockfile=true` | `pnpm-workspace.yaml` sets `minimumReleaseAge` and `trustPolicy`. pnpm checks the lockfile against them with registry metadata, and a fresh offline install has none, so it stops with `ERR_PNPM_NO_OFFLINE_META`. The check already ran when you fetched the dependencies. |

nixpkgs' `pnpmConfigHook` sets both for pnpm 11.

JavaScript dependencies come from `pnpm-lock.yaml`. The desktop app doesn't depend on `fluxer_app` as a package, and you need both filters.

```sh
pnpm install --frozen-lockfile --filter 'fluxer_desktop...' --filter 'fluxer_app...'
```

With `ELECTRON_SKIP_BINARY_DOWNLOAD=1` the `electron` package doesn't download its own binary, because you provide Electron yourself.

Rust dependencies come from one lockfile, `Cargo.lock` in the repository root. It has no git dependencies, and every crate comes from crates.io. The root workspace holds `fluxer-ci`, the three WebAssembly crates, every native module and our server crates. The desktop build only compiles the crates it needs, so the server crates are in the lockfile but never built.

Every cargo build in the desktop build uses `--locked`. For an offline build, vendor the crates from that one lockfile or fill the cargo cache beforehand (for example with `cargo fetch --locked` in the repository root) and set `CARGO_NET_OFFLINE=true`.

In nixpkgs, write the cargo source replacement for the vendored crates yourself. `rustPlatform.cargoSetupHook` also sets `ZSTD_SYS_USE_PKG_CONFIG=1`, which makes the WebAssembly build link the system zstd and fail, and `LIBSQLITE3_SYS_USE_PKG_CONFIG=1`, which swaps the SQLite that the app-store module bundles for the system one.

## Building

```sh
export BUILD_CHANNEL=stable
export BUILD_VERSION=<version>
export NODE_ENV=production
export FLUXER_OFFLINE=1
export FLUXER_ALLOW_STOCK_ELECTRON=1
export FLUXER_LAUNCH_COMMAND=fluxer
export ELECTRON_SKIP_BINARY_DOWNLOAD=1
export CARGO_NET_OFFLINE=true
export pnpm_config_pm_on_fail=ignore
export pnpm_config_trust_lockfile=true

pnpm install --offline --frozen-lockfile --filter 'fluxer_desktop...' --filter 'fluxer_app...'
pnpm --filter fluxer_desktop package:dir -c.electronDist=/path/to/electron -c.electronVersion=44.10.0
```

The result is in `fluxer_desktop/dist-electron/linux-unpacked/`, or `linux-arm64-unpacked/` on arm64. The executable is `fluxer`.

`package:dir` (scripts/package-dir.mjs) first builds the native studio engine for the packaged platform/arch (`node scripts/build-studio-engine.mjs --target <rust-target>`, which copies the verified binary into `native/studio-engine/dist-bin/`), then runs `node scripts/build.mjs`, and then `electron-builder --dir`. The build script runs these steps in order.

1. Builds `tools/ci` once without its S3 and HTTP features. Set `FLUXER_CI_BIN` to a prebuilt `fluxer-ci` binary to skip this step, for example when you build it as its own package.
2. Builds the 11 Linux native modules with cargo and copies each `.node` file into `node_modules`.
3. Builds the web app with `pnpm --filter fluxer_app build:desktop`. That compiles the three WebAssembly crates, generates some TypeScript, compiles the translation catalogs and runs rspack. None of these steps uses the network. The WebAssembly step runs `bash tools/ci/run.sh`, so `bash` has to be on `PATH`, and nothing in the build needs `/usr/bin/env`.
4. Copies the web app into `fluxer_desktop/dist/renderer` and bundles the main process, the preload scripts and the account engine with esbuild.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `BUILD_CHANNEL` | `stable` | Stable only; any other value fails the build. The build passes the same value to the web app. |
| `BUILD_VERSION` | empty | The release version. Without it the app reports a development version. |
| `NODE_ENV` | `development` | Set it to `production` for minified bundles and release native builds. |
| `FLUXER_OFFLINE` | off | `1` turns off the built-in updater, its "Check for updates" menu items and the app's own `.desktop` file, gives the app its own data directory (see [Desktop integration](#desktop-integration)) and turns the WebAssembly size budgets into warnings. Distribution builds should set it. |
| `FLUXER_LAUNCH_COMMAND` | empty | The command your package installs, such as `fluxer` or `/usr/bin/fluxer`. The app writes it into the autostart entry when the user turns on start at login. Without it the app writes the path of the running Electron binary, which is wrong when you start a system Electron with a wrapper, and goes stale when that path changes with each update. A plain command name is looked up on `PATH`. |
| `FLUXER_ALLOW_STOCK_ELECTRON` | off | `1` lets electron-builder package any Electron with the same major version as ours. See [Electron](#electron). |
| `FLUXER_SYSTEM_LIBS` | off | `1` stops the build from copying libfido2 and its dependencies next to the webauthn module, so it uses the system libraries. |
| `FLUXER_CI_BIN` | empty | Path to a prebuilt `fluxer-ci`. |
| `ELECTRON_ARCH` | host | `x64` or `arm64` for a cross build. |
| `CC_wasm32_unknown_unknown`, `AR_wasm32_unknown_unknown` | found automatically | The C compiler and archiver for the WebAssembly crates. |

The WebAssembly crates have size budgets of 300 KiB, 672 KiB and 288 KiB. Our CI stops when a crate goes over. With `FLUXER_OFFLINE=1` the build only prints a warning, so a different Rust or LLVM can't break your package this way.

To build the web app as a separate package, run `pnpm --filter fluxer_app build:desktop` there with the same `BUILD_VERSION` you will pass to the shell build, copy `fluxer_app/dist` to `fluxer_desktop/dist/renderer` and call `node scripts/build.mjs --use-shared-renderer`, which skips the web app build but still proves the reused renderer from its files. The proof requires `index.html`/`assets`/`version.json`/`module-map.json` with the right types, no `sw.js`/`sw.js.map` at any depth or under a name Windows would strip to one (`sw.js.`, trailing spaces, reserved device names), and `module-map.json` recording `build.desktopRenderer=true` on the stable channel with a version matching `version.json`. `index.html` is read with a browser-style tokenizer, so proof and references count only where the browser sees them: tags inside comments (including abrupt `<!-->` and unterminated comments), bogus comments and quoted attribute values do not count, `<template>` content in HTML content (including SVG/MathML integration points) is fully inert, while a `<template>` in foreign content is a live element whose children load and execute, CDATA sections in foreign content are text, foreign-content breakout tags (`<p>`, `<meta>`, `<img>` and friends) end the foreign element the way the parser does, script-data escaped/double-escaped states (`<!--<script>...</script>-->`) manufacture no proof, and `<svg>`/`<math>` content cannot carry desktop proof (boot-state meta, entry script) but still loads and executes, so every reference and event handler inside it is checked like ordinary markup (a self-closing `<svg/>` really closes), an SVG `<script>`/`<style>` is a foreign element whose children are markup (an `<img>` inside breaks out and loads) and whose text is entity-decoded before it executes/applies, and a self-closing foreign `<style/>`/`<script/>` hides nothing after it, while an HTML `<noscript>` is raw text with scripting enabled — a raw `</noscript>` inside a quoted attribute or nested raw element ends it early — so only text-only noscript content is accepted, a `<plaintext>` start tag anywhere HTML parsing reaches it (template, integration point included) makes the rest of the document text and manufactures no entry proof, and `annotation-xml` is an HTML integration point only on an exact `text/html`/`application/xhtml+xml` encoding value, while entity-encoded names and URLs (`fluxer&#45;build`, `ref&#114;esh`) decode before judging. The desktop boot-state meta must be present with the dotted format version the shell reads from its content and the web app-shell meta absent; every script `index.html` loads must be a local `assets/*.js` file whose sha256 matches `module-map.json`, at least one must actually execute (a `type="text/plain"`, `type="module;charset=utf-8"` or `nomodule` script is not an entry), any `integrity` metadata on an entry, link load or signed-in preload must match the proven bytes (stale integrity makes the browser refuse the load), inline executable scripts must carry the CSP nonce placeholder, and import maps, speculation rules, event-handler attributes, `srcdoc`, `ping`, service-worker registration, `<base>` redirects, meta refresh, a meta CSP and a non-UTF-8 charset declaration are refused. Every other load-bearing reference — link, image, media, frame, form, object, any element's URL-bearing attributes (SVG/MathML `href` included), `srcset`, style references read the way the CSS parser tokenizes them (comments and strings are tokens, so a comment opener inside a string does not hide a later `url()` and a `url()` inside a string loads nothing, backslash escapes decoded, `@import` string form and `image-set()` strings included), and the signed-in preload JSON — must resolve to a present local file (the `{{STATIC_CDN_ENDPOINT}}` placeholder is allowed only on preconnect/icon links, and every shell placeholder — CSP nonce, static-CDN, media — is refused outside the exact form the shell substitutes, entity-encoded forms included), every js/css file present anywhere must be listed in `module-map.json` with a matching sha256, every listed asset hash must be a real sha256 and every listed file present matching it (on-demand module files pruned from the shell bundle excepted), module file lists must stay inside the hashed assets, and no extra HTML document (`auth-index.html` and friends) may ride along unlisted. Case-variant service workers, case- or normalization-only duplicate paths, backslash/dot-segment/ADS paths, symlinks and hardlinks are refused, since any of them would change the layout on Windows or let the proven bytes change after verification. The version is anchored outside the renderer: it must equal `BUILD_VERSION` (or `dev`, the stamp a renderer build without `BUILD_VERSION` carries, when the shell build also has none), so a previous release's renderer — internally consistent, but built for another version — is refused with `RendererVersionMismatchError` instead of shipping inside the new shell. It also fails by name (`RendererNotDesktopError`, `RendererServiceWorkerPresentError`, `RendererOutputIncompleteError`) on a web or mixed-version renderer — deleting `sw.js` from a web bundle does not pass — and re-verifies the whole-tree digest after clean/prune and at the end of the build (`RendererChangedAfterVerificationError` if the tree was swapped after verification). The same proof, with the same version anchor and the same whole-tree digest definition, runs at the source in `build:desktop`, on the freshly built renderer the normal build copies in, in electron-builder's `beforePack` on the packager's own `dist/renderer` (which also refuses a `dist/` left incomplete by an interrupted or `--shared-assets`-only build, and a main bundle whose `build-info.json` version differs from the renderer anchor), in `afterPack` on the packaged bytes, and in `package-portable.mjs` on the input folder, the staged folder and the finished ZIP. Packaged proof is stricter about layout: every renderer file must be unpacked in `app.asar.unpacked` exactly as the shell serves it (a copy packed inside `app.asar`, an asar `link` entry, a flat header key containing `/`, or a case-variant `Dist/Renderer` tree fails by name), the asar pickle header fields must agree exactly (the JSON header is padded to a 4-byte boundary, and file data starts after the padding, exactly where Electron reads it), asar-recorded sizes and integrity hashes must match the unpacked files, and the shell bundle itself — `package.json` (main entry and version), `dist/build-info.json`, main, preload, engine and splash entries, plus the relative-import closure of the main/preload/engine bundles (a dropped hashed chunk fails by name) — must be present in `app.asar` at the same version as the renderer, so a renderer-only or stale-shell package cannot pass. ZIP proof reads the actual inflated bytes of every entry and checks their size and CRC against both the local and central headers, so an archive whose headers claim the staged CRC over different data fails reconciliation; every entry must also be extractable as itself (no encrypted or exotic-method entries, and on Windows no trailing-dot/space, ADS-colon or reserved-device names that extraction would strip onto a proven file, and no case- or normalization-only duplicate entries on Windows/macOS). Digest evidence chains the stages together for the renderer, the whole shell tree (`package.json` plus `dist/` outside the renderer, source maps excluded) and the executable/engine bytes: the packaged renderer and shell digests must equal the `beforePack` source digests without source maps (the only files electron-builder strips; the shell comparison excludes `package.json`, which electron-builder rewrites), the staged renderer/shell/executable/engine digests must equal the package-portable input digests (renderer without source maps) and the ZIP renderer/shell/executable/engine digests must equal the staged digests, and `release-check.mjs` proves the package (whether `--app` names the folder, the executable, or a macOS bundle), stages the whole proven package in every form (never a bare executable without its resources, and a folder holding a `.app` launches the bundle executable inside it), refuses an `--app` file that is not the packaged executable itself, clears stale profile logs/singleton files from the staged copy so an old serving line cannot satisfy the launch proof, re-proves the staged copy it launches against the same renderer/shell/executable/engine digests, launches the exact `Fluxer.exe`/`fluxer` executable rather than any `fluxer*` helper, and records the renderer and shell proof counters in its result. The proof also matches the shell's own reading of the document: the boot-state meta must be the first raw double-quoted meta of that name carrying the proven format (the form `LocalAppIndexHTML` scans for, comments included), the signed-in preload JSON and media preconnect must be in the exact forms the shell stamps/removes, and a `{{STATIC_CDN_ENDPOINT}}` placeholder may only substitute into a plain local path, never a protocol-relative external load. Generic `src` attributes, SVG presentation attributes (`fill`/`stroke`/`filter`/`clip-path`/`mask`/`marker` `url()` values), SMIL `animate`/`set` retargeting of URL-bearing and presentation attributes, inline scripts beside an ignored `href`, SVG `data:` documents outside image contexts, and integrity metadata whose strongest algorithm mismatches are refused, and every proven stylesheet's own `@import`/`url()`/`image-set()` closure (all candidates) must resolve inside the tree. Prune is deletion-only against the pre-prune proof, the splash document and its CSS/SVG references resolve inside `dist/splash` with no script of its own, shell bundles may not import absolute/host paths, asar packed entries must lie inside the archive with matching per-block integrity hashes, and `dist/` case-variant entries are refused. ZIP local records must tile the archive exactly (no orphan local entries, prepended stubs or overlapping data), ZIP64 extra fields and non-UTF-8 or unflagged non-ASCII names are refused, backslash separators are accepted only in the Windows PowerShell shape, a file/symlink entry may not be an ancestor of another entry, required entries must be regular files, Linux disclosure is proven from the ZIP bytes themselves, and staged reconciliation compares bytes, not size+CRC. Whole-package tree digests chain input to stage (outside the stripped source maps/locales and added portable files), stage to ZIP, beforePack engine bytes to afterPack, and the release-check package to its staged launch copy. Each stage logs the proven version with file/verified-asset/entry/linked/CSS-reference counts, shell import/splash counters, whole-tree file/symlink/byte counters and the renderer/shell/tree digest prefixes as counter evidence, and `release-check.mjs` records the same counters for the packaged and staged trees in its result. CSS `var()`/`attr()` indirection inside `image-set()`/`cross-fade()` (including var fallbacks) and typed `attr(... url)`/`attr(... type(<image>))` references are unproven candidates and refused, while a `type("image/png")` string inside `image-set()`/`cross-fade()` is a MIME type rather than a candidate file and an `@namespace` URI is an identifier that is never fetched (references after those statements are still checked), SMIL `animateColor` and `<object><param name="movie" ...>` load references are checked, every splash stylesheet/SVG under `dist/splash` (not only `index.css`/`symbol.svg`) must resolve inside `dist/splash` with no script, shell import closure covers template-literal specifiers, block comments, `require.resolve` and `new URL(..., import.meta.url)` chunk references, every ZIP local header must agree with its central record (name, flags, method, sizes) including directory entries that are never inflated, an Info-ZIP Unicode Path extra field must exactly restate the recorded entry name (a disagreeing one extracts under a different name), and per-entry disk-start, encryption/strong-encryption, patched-data and masked-local-header flags are refused by name, ZIP mode types must be regular file/directory/symlink agreeing with the trailing slash, and the three shared renderer-proof helper implementations are mechanically checked byte-identical by test. A template inside an SVG script/style is still live foreign content (only a foreignObject inside it re-enters HTML integration content), SMIL retargeting of `srcset`/`imagesrcset`/`ping`/`srcdoc` and applet `object`/`pluginspage` loads are checked like `href`, shell import closure also covers line comments and bare external specifiers (a dropped `electron-log`-style package in `node_modules` fails by name, Node builtins and `electron` excepted), ZIP extra fields are limited to timestamp/uid-gid/Unicode records that cannot change the extracted tree (ASi/PKWARE Unix mode extras are refused), local and central version-needed must agree within the proven feature set, Linux/macOS executable, engine, sandbox and launcher entries must carry a Unix-recorded execute bit in both the directory and the ZIP (a zero/DOS mode unpacks dead), packaged symlinks must stay inside the package and resolve, and `release-check.mjs` launches the staged copy with the mode the proof verified instead of chmodding it first. Module-map generation lists every compilation asset (index.html, version.json, wasm, fonts, images and JSON included; only module-map.json itself is excluded) with sha256, and stamps `build.sourceSha`; a desktop production renderer without a sourceSha stamp fails by name, and every verification requires the stamp to equal the expected source SHA exactly, the boot-state meta to match the exact current format once, every present file to be listed with a matching hash (pruned-missing entries only inside the prune allowlist), and the counter relations to hold, so one verification shows the packaged renderer matches its assets, index and sourceSha. `build:desktop` pins the desktop renderer environment itself (`FLUXER_DESKTOP_RENDERER=true`, production, stable channel) in `fluxer_app/scripts/build-desktop.mjs`, so the direct command needs no extra variables and never silently produces the web bundle.

## Electron

The desktop app uses Electron 44, and the exact version is in `fluxer_desktop/package.json`. Pass your Electron with `-c.electronDist=<directory>` and `-c.electronVersion=<version>`.

You can install the whole `linux-unpacked` directory, or only its `resources` directory and start a system Electron with a wrapper. With a wrapper, start Electron with the path to `resources/app.asar` as its first argument and set `ELECTRON_FORCE_IS_PACKAGED=1`. Electron otherwise treats the app as a development run, and the app then skips its native module check, `fluxer://` registration and other packaged-only behaviour. The app finds its icons and other resources next to `app.asar`, so they don't have to be inside your Electron directory.

Our own Linux packages use Electron with one Chromium patch, `electron/patches/fix_synchronize_vaapi_surfaces_before_output.patch`. When Chromium can't synchronize a VA-API video surface before showing it, the patch makes the hardware decoder report an error, and Chromium then falls back to software decoding. Without `FLUXER_ALLOW_STOCK_ELECTRON=1`, Linux packaging refuses to run without the patched Electron, which our CI downloads from our GitHub release.

With `FLUXER_ALLOW_STOCK_ELECTRON=1` you can use any Electron 44, such as nixpkgs' `electron_44`. The build checks the major version in the `version` file of your Electron directory and stops if it doesn't match. Setting both `FLUXER_ALLOW_STOCK_ELECTRON` and `FLUXER_ELECTRON_DIST` is an error. If you want the patch, `electron/build-linux.sh` rebuilds our Electron, but that needs about 300 GiB of disk and 32 to 48 GiB of memory.

## Native modules

Each module is a Rust crate in `fluxer_desktop/native/<module>`, built with napi-rs and cargo. The app checks the modules at startup. When a module marked "required" fails to load, the app stops at startup. Modules marked "optional" only turn off their feature.

| Module | Feature | Links against | Build needs | At startup |
| --- | --- | --- | --- | --- |
| `linux-audio-capture` | Screen share audio | `libpipewire-0.3.so.0` | PipeWire 0.3.65 or newer headers, libclang | Required |
| `linux-portals` | Screen capture and global shortcuts through xdg-desktop-portal | Nothing extra (pure Rust D-Bus and X11) | | Required |
| `linux-notifications` | Desktop notifications | Nothing extra (pure Rust D-Bus) | | Required |
| `linux-evdev` | Push-to-talk on input devices | `libudev.so.1` | libudev headers | Required |
| `linux-input-hook` | Push-to-talk keys on X11 | Nothing extra (pure Rust X11) | | Required |
| `system-hunspell` | Spellcheck with system dictionaries | `libstdc++.so.6` (hunspell is built from the crate's own source) | C++ compiler, libclang | Required |
| `platform-info` | GPU and system information | Nothing extra | | Required |
| `webauthn` | Security keys | `libfido2.so.1`, and through it `libcbor`, `libcrypto`, `libz` and `libudev` | libfido2 headers, libclang | Required |
| `app-store` | Local storage for app state | Nothing extra (bundled SQLite) | C compiler | Optional |
| `gateway-socket` | Native connection to the Fluxer gateway | Nothing extra (rustls and ring) | C compiler | Optional |
| `hardware-encoder` | NVIDIA video encoding | Nothing at link time. It opens `libcuda.so.1` and `libnvidia-encode.so.1` with dlopen when they're installed, so the driver's library directory has to be on the search path. On NixOS that's `/run/opengl-driver/lib`, which `addDriverRunpath` adds. | | Optional |

By default the build copies libfido2 and its dependencies next to `webauthn.linux-<arch>-gnu.node` and sets its runpath to `$ORIGIN`. Our own packages need that to run on older distributions. With `FLUXER_SYSTEM_LIBS=1` the build skips the copy, and the module uses the system libraries through the normal search path or your runpath.

`FLUXER_SKIP_NATIVE=true` skips all native modules. Use it only for debugging, because the result won't start on Linux.

At runtime the modules also need a D-Bus session bus, xdg-desktop-portal for screen capture and global shortcuts, and a running PipeWire for screen share audio. `gateway-socket` uses the system CA certificates, and `SSL_CERT_FILE` and `SSL_CERT_DIR` work as usual.

`system-hunspell` looks for dictionaries in `HUNSPELL_DICT_DIR`, `$XDG_DATA_HOME/hunspell`, `hunspell` under each `$XDG_DATA_DIRS` entry, `/usr/share/hunspell`, `/usr/share/myspell/dicts` and `/usr/share/myspell`. When none of them has a dictionary for the language, the app uses its own copy, which it either bundles or downloads.

## Libraries Electron opens at runtime

Electron and Chromium open these with dlopen. When one is missing, the app still starts and only that feature is off.

| Library | Feature |
| --- | --- |
| libnotify | Notifications through Chromium |
| libappindicator or libayatana-appindicator, with libdbusmenu-gtk3 | Tray icon |
| libsecret | Encrypting local app data with the system keyring |
| libva and a VA-API driver | Hardware video decoding |
| libpulse | Audio on systems without the PipeWire Pulse server |
| speech-dispatcher | Text to speech |

Our deb and rpm packages also depend on GTK 3, NSS, libXScrnSaver, libXtst, at-spi2, libuuid and xdg-utils, which every Electron app needs.

## Prebuilt files in the source tree

A few binary files are in the repository or come from npm, and the web app loads them as data.

| File | Where it comes from | Feature |
| --- | --- | --- |
| `fluxer_app/src/features/voice/utils/noise_suppression/deepfilternet3/df_bg.wasm` and `DeepFilterNet3_onnx.tar.gz` | DeepFilterNet 3 | Noise suppression |
| `fluxer_app/src/features/voice/utils/camera-effects/models/selfie_segmentation_256x256.onnx` | MediaPipe selfie segmentation | Camera background effects |
| `hunspell-asm` from npm | hunspell compiled with emscripten | Spellcheck fallback |

The two `.wasm` files are prebuilt bytecode that the app runs, so in nixpkgs terms the package is `fromSource` and `binaryBytecode`. The ONNX files are model weights.

## Desktop integration

A build with `FLUXER_OFFLINE=1` doesn't check for updates and doesn't write its own `.desktop` file to `~/.local/share/applications`. Install a desktop entry yourself with the ID the app looks for.

| Channel | Desktop entry | Icons |
| --- | --- | --- |
| stable | `app.fluxer.FluxerDesktop.desktop` | `fluxer_desktop/build_resources/icons-stable/<size>x<size>.png`, for example `128x128.png` |

The entry needs `MimeType=x-scheme-handler/fluxer;` so `fluxer://` links open the app, and the app registers itself as the handler only when that entry exists. The icons come in 16, 24, 32, 48, 64, 128, 256, 512 and 1024 px, which you can install into the hicolor theme without resizing. The icon name the app uses is `fluxer`.

`fluxer_desktop/packaging/linux/app.fluxer.Fluxer.desktop` and the matching metainfo files are for our Flatpak, which uses a different app ID. Use them as a template if you like, but install the entry under the desktop entry ID above.

When you repack one of our AppImage or tar.gz releases, which aren't offline builds, set `FLUXER_DISABLE_DESKTOP_FILE=1` at runtime to stop the app from writing its own `.desktop` file.

A build that isn't an offline build still updates the web app inside the user's data directory, but it never offers a new desktop version when it runs in a Flatpak or a Snap, or when the user can't write to the directory of the executable, as with a package installed under `/usr` or `/opt`. A manual update check then says that updates come from the package manager. If your package installs somewhere the user can write, set `FLUXER_DISABLE_UPDATE_CHECK=1` at runtime, for example in your wrapper script, or pass `--fluxer-disable-update-check`.

An offline build keeps its data in its own directory, `~/.config/fluxer-distro`. Our own packages use `~/.config/fluxer` and update the web app inside it, so a distribution build that lags behind would otherwise open data written by a newer version. Users who switch from our packages to yours sign in again.

If a user also runs our AppImage or tar.gz, that copy writes `~/.local/share/applications/app.fluxer.FluxerDesktop.desktop`, which hides your system entry with the same ID, and `fluxer://` links then open our copy.

## What our CI does that you can skip

- Working out the CalVer version and source commit, and stamping `package.json`.
- Building PipeWire 0.3.65 headers and libfido2 1.16.0 from source, which only exists so our packages run on Ubuntu 22.04's glibc.
- Building the web app once and handing it to every platform job.
- Splitting the web app into downloadable modules, pruning the bundled copy and downloading spellcheck dictionaries for the module feed.
- Downloading our patched Electron.
- Building AppImage, deb, rpm and tar.gz packages, checking glibc compatibility, checksums, signing, notarization and publishing.
