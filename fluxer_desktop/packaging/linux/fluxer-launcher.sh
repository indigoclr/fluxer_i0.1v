#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Fluxer portable launcher (Linux).
#
# Starts the `fluxer` executable next to this script with the
# Chromium sandbox enabled. --no-sandbox is deliberately NOT passed
# by default: it disables a security boundary. If the app does not
# start, see LINUX-STARTUP.md in this folder (AppArmor profile
# template: fluxer.apparmor.profile) and report the exact error.
# Passing --no-sandbox yourself remains possible as a one-off
# diagnostic, e.g. ./fluxer-launcher.sh --no-sandbox
#
# The bundled Electron is the stock Electron build (without the
# VA-API synchronization patch); BUILD-METADATA.json in this folder
# records the exact source commit and Electron kind for this package.

set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ ! -x "$script_dir/fluxer" ]; then
	echo "fluxer-launcher: $script_dir/fluxer is missing or not executable." >&2
	echo "Extract the whole portable ZIP and launch from the extracted folder." >&2
	exit 1
fi

# Warn (but still launch, sandbox on) when both sandbox paths look
# unavailable: chrome-sandbox is not setuid-root and unprivileged
# user namespaces appear restricted, as on Ubuntu 24.04 with
# kernel.apparmor_restrict_unprivileged_userns=1 and no AppArmor
# profile installed for this binary.
sandbox_helper="$script_dir/chrome-sandbox"
if [ -e "$sandbox_helper" ] && [ ! -u "$sandbox_helper" ]; then
	userns_restricted=0
	for sysctl_path in \
		/proc/sys/kernel/apparmor_restrict_unprivileged_userns \
		/proc/sys/kernel/unprivileged_userns_clone; do
		if [ -r "$sysctl_path" ]; then
			value=$(cat "$sysctl_path" 2>/dev/null || echo '')
			case "$sysctl_path:$value" in
			*apparmor_restrict_unprivileged_userns:1) userns_restricted=1 ;;
			*unprivileged_userns_clone:0) userns_restricted=1 ;;
			esac
		fi
	done
	if [ "$userns_restricted" -eq 1 ]; then
		echo "fluxer-launcher: unprivileged user namespaces look restricted and" >&2
		echo "chrome-sandbox is not setuid, so the Chromium sandbox may fail to start." >&2
		echo "See LINUX-STARTUP.md (AppArmor profile) before considering --no-sandbox." >&2
	fi
fi

exec "$script_dir/fluxer" "$@"
