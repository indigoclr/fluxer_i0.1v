# SPDX-License-Identifier: AGPL-3.0-or-later
#
# AppArmor profile template for the Fluxer portable Linux build.
#
# Ubuntu 24.04 restricts unprivileged user namespaces by default
# (kernel.apparmor_restrict_unprivileged_userns=1), which can stop
# the Chromium sandbox from starting. Granting the `userns`
# permission to the Fluxer binary via AppArmor is the supported way
# to keep the sandbox enabled; do not fall back to --no-sandbox as
# the normal launch method.
#
# Install (requires sudo; adjust the path to where you extracted
# the portable ZIP — it must be the absolute path of the `fluxer`
# executable, and must be updated if you move the folder):
#
#   1. Edit the profile path below (/opt/fluxer/fluxer) to match.
#      Quote the path if it contains spaces.
#   2. sudo install -m 0644 fluxer.apparmor.profile /etc/apparmor.d/fluxer
#   3. sudo apparmor_parser -r /etc/apparmor.d/fluxer
#   4. Start ./fluxer-launcher.sh again.
#
# This template is not installed automatically and has not been
# verified on real hardware for every distribution; if it does not
# help, keep the exact error output and report it. See
# LINUX-STARTUP.md.

abi <abi/4.0>,
include <tunables/global>

profile fluxer /opt/fluxer/fluxer flags=(unconfined) {
	userns,

	include if exists <local/fluxer>
}
