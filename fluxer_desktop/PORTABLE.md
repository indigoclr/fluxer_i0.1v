# Fluxer portable mode

Portable mode keeps the app and its data in one movable folder and, by
default, leaves the host computer untouched.

## Turning it on

Any one of these enables portable mode:

- a `.portable` marker file next to the executable (next to the `.app`
  bundle on macOS, next to the AppImage on Linux)
- `--fluxer-portable`
- `FLUXER_PORTABLE=1`
- `--fluxer-portable-data=<path>` or `FLUXER_PORTABLE_DATA_DIR=<path>`
  (also chooses where the data lives; see below)

## Where data lives

By default: `data/fluxer/` next to the executable (stable-only build;
the directory name is unchanged from the stable channel). With
`--fluxer-portable-data=<path>` / `FLUXER_PORTABLE_DATA_DIR=<path>`, the
`fluxer` directory is created under `<path>` instead. Use this when the app
folder itself is not writable but you still want portable data, for example
from a shortcut:

```text
Fluxer.exe --fluxer-portable-data=D:\FluxerData
```

Inside the data directory:

```text
session/       Chromium session data
logs/          log files
crash-dumps/   crash reports
tmp/           temporary files (entries older than 7 days are cleaned up)
...            settings, local database, caches
```

Temp files stay portable: Electron's `temp` path and the `TMPDIR` / `TEMP`
/ `TMP` environment variables for child processes all point at `tmp/`.

## What portable mode does not do to the host

- It does not register the `fluxer://` protocol handler (no registry /
  LaunchServices / `xdg-mime` writes) and does not write a Linux
  `.desktop` entry.
- It does not enable start-at-login.
- It does not self-update; update by replacing the app files and keeping
  the `data/` folder.

The trade-off: `fluxer://` links in a browser will not open the portable
copy. If you want that, opt in explicitly:

```text
Fluxer --fluxer-register-protocol
# or
FLUXER_PORTABLE_REGISTER_PROTOCOL=1
```

An existing registration from an installed copy is never removed or taken
over by a portable copy that has not opted in.

## When the data folder cannot be used

At startup the data folder is checked with a real write probe and a free
space check (256 MiB by default; override with
`FLUXER_PORTABLE_MIN_FREE_MB`). If it is read-only, not writable, nearly
full, or the path is too long, Fluxer explains the problem and offers:

- **Continue anyway** (only when the folder is writable but low on space)
- **Choose another folder…** for the portable data
- **Use standard folder** — the normal per-user data folder on this
  computer, only when you explicitly pick it
- **Quit**

Fluxer never silently switches to the standard folder. Note that a folder
chosen in this dialog is used for that launch; to keep using it, start
Fluxer with `--fluxer-portable-data=<path>` as shown above.

## Unsigned Windows builds

Test builds are currently unsigned (no code-signing certificate).
Windows SmartScreen will warn on first launch ("Windows protected
your PC"); choose "More info" → "Run anyway" only for builds whose
SHA-256 you verified against the published checksum. Signing via
Azure Trusted Signing can be added in CI later without changing the
portable layout.

## Linux audio requirements

Linux capture uses PipeWire (through its PulseAudio compatibility
layer) or PulseAudio. `libpulse-simple.so.0` is loaded at runtime and
is not bundled; on a system without PipeWire-Pulse/PulseAudio the app
still starts and capture reports an explicit error instead of failing
silently. Install `pipewire-pulse` (or PulseAudio) for microphone,
monitor-loopback and audio-share capture. Per-application capture
additionally needs the PipeWire tools `pw-record` and `pw-dump`, and
device enumeration uses `pactl` when present. VST3 editors attach to
an X11 window, so on Wayland they need XWayland (`DISPLAY` set);
audio processing works without an editor. Drag-region share is not
offered on Wayland (the portal owns source selection); use the
system picker for screen/window share there.

## Linux startup, sandbox and minimum environment

This section is the canonical Linux startup guidance in the repo; the
bundled `LINUX-STARTUP.md` in the Linux ZIP is its user-facing summary
and must be kept in sync with it (edit both together).

Linux builds are produced on ubuntu-24.04, so the minimum environment
is Ubuntu 24.04 LTS equivalent (glibc 2.39). Every shipped ELF in the
portable ZIP is checked against that glibc ceiling during packaging;
a package that exceeds it is not produced. Running on older
distributions is not verified; do not assume it works there.

Start with `./fluxer-launcher.sh` from the extracted folder. It
launches `./fluxer` with the Chromium sandbox enabled;
`--no-sandbox` is never passed by default. The bundled Electron is
the stock Electron build (not a self-built/patched Electron), and
`BUILD-METADATA.json` next to the executable records the exact
source commit and the Electron kind. Startup on real hardware with
the sandbox enabled is not yet verified; a CI headless smoke run is
not a substitute for that check. CI must prove a sandboxed headless
launch — as shipped, or after installing the bundled AppArmor
profile as described below — or fail; a `--no-sandbox` launch there
is diagnostic only and never counts as proof.

If the app does not start:

1. Launch `./fluxer-launcher.sh` from a terminal and keep the exact
   error output.
2. Check that the extracted folder and its `data/` directory are
   writable, and that you are on Ubuntu 24.04 LTS equivalent or newer.
3. If the error mentions the sandbox or user namespaces: Ubuntu
   24.04 restricts unprivileged user namespaces by default. Install
   the bundled AppArmor profile template `fluxer.apparmor.profile`
   (instructions are in that file; the binary path in it must match
   where you extracted the ZIP — quote the path if it contains
   spaces), then start the launcher again.
4. Only as a one-off diagnostic, you may try
   `./fluxer-launcher.sh --no-sandbox` once to see whether the
   sandbox is the cause. This disables a security boundary, so do
   not keep using it as the normal launch method, and report the
   result with the original error text.

Known Linux limitations: plug-in editor always-on-top uses the EWMH
`_NET_WM_STATE_ABOVE` request and editor position is saved/restored,
but a window manager that does not honour EWMH may ignore
always-on-top, and real-window-manager behaviour is not yet verified.
VST3 editors need X11/XWayland; `IRunLoop` is not implemented.
