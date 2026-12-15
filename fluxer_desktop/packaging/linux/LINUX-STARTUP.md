<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Linux startup, sandbox and minimum environment

- Minimum environment: Ubuntu 24.04 LTS equivalent (glibc 2.39).
  The portable ZIP is built on Ubuntu 24.04 and every shipped ELF is
  checked in CI against that glibc ceiling. Older distributions are
  not verified; do not assume it works there.
- Start with `./fluxer-launcher.sh` from the extracted folder. It
  launches `./fluxer` with the Chromium sandbox enabled.
  `--no-sandbox` is never passed by default.
- The bundled Electron is the stock Electron build, without the
  VA-API synchronization patch used by the patched-Electron builds.
  `BUILD-METADATA.json` next to the executable records the exact
  source commit this package was built from and the Electron kind.
- Portable data location, Linux audio requirements (PipeWire-Pulse /
  PulseAudio, `pw-record`, `pactl`) and known limitations are in
  `PORTABLE.md` in this folder.

## If the app does not start

1. Launch `./fluxer-launcher.sh` from a terminal and keep the exact
   error output.
2. Check that the extracted folder and its `data/` directory are
   writable, and that you are on Ubuntu 24.04 LTS equivalent or
   newer.
3. If the error mentions the sandbox or user namespaces: Ubuntu
   24.04 restricts unprivileged user namespaces by default
   (`kernel.apparmor_restrict_unprivileged_userns=1`). Install the
   bundled AppArmor profile template `fluxer.apparmor.profile`
   (instructions are in that file; the binary path in it must match
   where you extracted the ZIP — quote the path if it contains
   spaces), then start the launcher again.
4. Only as a one-off diagnostic, you may try
   `./fluxer-launcher.sh --no-sandbox` once to see whether the
   sandbox is the cause. This disables a security boundary, so do
   not keep using it as the normal launch method, and report the
   result with the original error text.

Startup on real hardware (sandbox enabled, with and without the
AppArmor profile) is not yet verified for this package; a CI
headless smoke run is not a substitute for that check. CI must
prove a sandboxed headless launch — as shipped, or after
installing the bundled AppArmor profile as described above — or
fail; a `--no-sandbox` launch there is diagnostic only and never
counts as proof.
