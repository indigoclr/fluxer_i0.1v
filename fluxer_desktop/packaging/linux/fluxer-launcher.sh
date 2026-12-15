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

# Resolve this script's real location so launching through a symlink
# (e.g. from ~/bin) or via PATH still finds the executable next to
# the real launcher, not next to the link.
script_path=$0
case $script_path in
*/*) ;;
*) script_path=$(command -v -- "$script_path" 2>/dev/null || printf '%s' "$script_path") ;;
esac
if command -v readlink >/dev/null 2>&1; then
	resolved_path=$(readlink -f -- "$script_path" 2>/dev/null || printf '%s' "$script_path")
	script_path=$resolved_path
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$script_path")" && pwd)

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
# The setuid helper only works owned by root. A ZIP extracted as a
# normal user keeps the setuid bit but with the user as owner, which
# Chromium cannot use, so check the owner and not just the bit.
helper_usable=0
if [ -u "$sandbox_helper" ]; then
	helper_owner=$(stat -c %u -- "$sandbox_helper" 2>/dev/null || echo '')
	if [ "$helper_owner" = "0" ]; then
		helper_usable=1
	fi
fi
if [ ! -e "$sandbox_helper" ]; then
	echo "fluxer-launcher: chrome-sandbox is missing next to the executable," >&2
	echo "so the Chromium sandbox may fail to start. Re-extract the whole" >&2
	echo "portable ZIP; see LINUX-STARTUP.md before considering --no-sandbox." >&2
elif [ "$helper_usable" -eq 0 ]; then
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
		echo "chrome-sandbox is not setuid-root, so the Chromium sandbox may fail to start." >&2
		echo "See LINUX-STARTUP.md (AppArmor profile) before considering --no-sandbox." >&2
	fi
fi

exec "$script_dir/fluxer" "$@"
