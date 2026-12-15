// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import type {LinuxDesktopKind, LinuxSessionType} from '@electron/common/Types';

type SessionEnv = Readonly<Record<string, string | undefined>>;

export function detectLinuxSessionType(env: SessionEnv, pathExists: (candidate: string) => boolean): LinuxSessionType {
	const sessionType = (env.XDG_SESSION_TYPE ?? '').trim().toLowerCase();
	if (sessionType === 'x11' || sessionType === 'wayland') return sessionType;
	const waylandDisplay = (env.WAYLAND_DISPLAY ?? '').trim();
	if (waylandDisplay.length > 0) {
		const runtimeDir = (env.XDG_RUNTIME_DIR ?? '').trim();
		let socketPath: string | null = null;
		if (waylandDisplay.startsWith('/')) {
			socketPath = waylandDisplay;
		} else if (runtimeDir.length > 0) {
			socketPath = `${runtimeDir.replace(/\/+$/, '')}/${waylandDisplay}`;
		}
		if (socketPath !== null && pathExists(socketPath)) return 'wayland';
		// A relative WAYLAND_DISPLAY with no XDG_RUNTIME_DIR cannot
		// be verified against the filesystem, but its presence is
		// still the compositor's own advertisement; falling through
		// to DISPLAY (XWayland) would misreport a Wayland session
		// as X11 and offer region capture that cannot map to the
		// portal surface. A verifiable-but-missing socket stays
		// stale-env evidence and falls through.
		if (socketPath === null) return 'wayland';
	}
	if ((env.DISPLAY ?? '').trim().length > 0) return 'x11';
	return 'unknown';
}

/**
 * Every input that can move this process between the Wayland and
 * X11 (XWayland) ozone backends. Callers must not read just one of
 * them: --ozone-platform-hint=x11 (switch or flags config) and the
 * ELECTRON_OZONE_PLATFORM_HINT environment variable put the
 * process on XWayland exactly like --ozone-platform=x11 does, and
 * missing them misclassifies an XWayland client as a Wayland
 * portal session, which silently shares the first enumerated
 * capture source with no picker at all.
 */
export interface LinuxOzoneSelection {
	/** --ozone-platform switch value, if any. */
	ozonePlatform?: string | null | undefined;
	/** --ozone-platform-hint switch value, if any. */
	ozonePlatformHint?: string | null | undefined;
	/** ELECTRON_OZONE_PLATFORM_HINT environment value, if any. */
	ozonePlatformHintEnv?: string | null | undefined;
}

function normalizeOzoneValue(value: string | null | undefined): string {
	return (value ?? '').trim().toLowerCase();
}

/**
 * Effective capture/window session for this process. A Wayland
 * desktop session with Electron forced onto X11 ozone
 * (--ozone-platform=x11, --ozone-platform-hint=x11, or
 * ELECTRON_OZONE_PLATFORM_HINT=x11, including via the Linux flags
 * config) runs as an XWayland client: desktopCapturer enumerates
 * X11 sources directly and there is no portal picker to delegate
 * to. Treating it as Wayland would silently share the first
 * enumerated source without any picker, and would hide region
 * capture even though the X11 overlay can map to the X11
 * capture. The desktop session itself stays 'wayland' for
 * portal-shortcut purposes; only capture/window behaviour
 * follows the ozone platform.
 *
 * Priority, highest first: explicit --ozone-platform, then the
 * --ozone-platform-hint switch, then ELECTRON_OZONE_PLATFORM_HINT,
 * then the desktop session. 'auto' follows the desktop session;
 * 'wayland' is Wayland only on a Wayland desktop session (a
 * Wayland hint cannot conjure a compositor on an X11/unknown
 * session, and claiming portal behaviour there would again share
 * the first enumerated source silently). An unrecognised
 * non-empty value resolves to 'unknown', never to Wayland, so an
 * unparseable launch configuration cannot open the silent
 * portal path; the explicit picker path is used instead.
 */
export function resolveEffectiveLinuxSessionType(
	session: LinuxSessionType,
	selection: string | LinuxOzoneSelection | null | undefined,
): LinuxSessionType {
	const ozone: LinuxOzoneSelection =
		typeof selection === 'string' || selection == null ? {ozonePlatform: selection} : selection;
	const explicit = normalizeOzoneValue(ozone.ozonePlatform);
	const hint = normalizeOzoneValue(ozone.ozonePlatformHint) || normalizeOzoneValue(ozone.ozonePlatformHintEnv);
	const chosen = explicit || hint;
	if (chosen === '') return session;
	if (chosen === 'auto' || chosen === 'wayland') return session;
	if (chosen === 'x11') return session === 'wayland' ? 'x11' : session;
	return 'unknown';
}

/**
 * Read the full ozone selection from Electron's command line
 * (CLI switches plus the Linux flags config, which is appended to
 * the same command line) and the environment. This is the single
 * reader every capture/window caller uses, so no caller can
 * drift back to checking --ozone-platform alone.
 */
export function ozoneSelectionFromCommandLine(
	commandLine: {getSwitchValue(name: string): string},
	env: SessionEnv = process.env,
): LinuxOzoneSelection {
	return {
		ozonePlatform: commandLine.getSwitchValue('ozone-platform'),
		ozonePlatformHint: commandLine.getSwitchValue('ozone-platform-hint'),
		ozonePlatformHintEnv: env.ELECTRON_OZONE_PLATFORM_HINT,
	};
}

function detectLinuxDesktop(env: SessionEnv): LinuxDesktopKind {
	const tokens = new Set((env.XDG_CURRENT_DESKTOP ?? '').split(':').map((token) => token.trim().toLowerCase()));
	if (tokens.has('kde')) return 'kde';
	if (tokens.has('hyprland') || (env.HYPRLAND_INSTANCE_SIGNATURE ?? '').trim().length > 0) return 'hyprland';
	if (tokens.has('gnome')) return 'gnome';
	return 'other';
}

export function isKdePlasma5Session(env: SessionEnv): boolean {
	return (env.KDE_SESSION_VERSION ?? '').trim() === '5';
}

function pathExists(candidate: string): boolean {
	try {
		return fs.existsSync(candidate);
	} catch {
		return false;
	}
}

export function getLinuxSessionType(): LinuxSessionType {
	if (process.platform !== 'linux') return 'unknown';
	return detectLinuxSessionType(process.env, pathExists);
}

export function isWaylandSession(): boolean {
	return getLinuxSessionType() === 'wayland';
}

export function isX11Session(): boolean {
	return getLinuxSessionType() === 'x11';
}

/** Effective capture/window session for this process (see above). */
export function getEffectiveLinuxSessionType(
	selection: string | LinuxOzoneSelection | null | undefined,
): LinuxSessionType {
	if (process.platform !== 'linux') return 'unknown';
	return resolveEffectiveLinuxSessionType(getLinuxSessionType(), selection);
}

/**
 * Wayland capture behaviour (portal picker, no region overlay)
 * applies only when this process actually runs on Wayland
 * ozone. Callers pass the full ozone selection read by
 * ozoneSelectionFromCommandLine so the hint switch, the flags
 * config and the environment variable are honoured too.
 */
export function isWaylandCaptureSession(selection: string | LinuxOzoneSelection | null | undefined): boolean {
	return getEffectiveLinuxSessionType(selection) === 'wayland';
}

export function getLinuxDesktop(): LinuxDesktopKind {
	return detectLinuxDesktop(process.env);
}
