// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mandatory audio requirements for the portable build (2026-12-13).
 * These are invariants, not preferences:
 *
 * 1. No virtual audio device/driver, no admin rights. The mixer is
 *    entirely in-app.
 * 2. App audio via WASAPI process loopback (target process including
 *    children), always excluding our own playback so the other
 *    party's voice is never echoed back.
 * 3. ASIO-output DAWs bypass the Windows mixer, so WASAPI loopback
 *    cannot hear them. The fallback input is the audio interface's
 *    loopback pair as a WASAPI capture; silence must surface a UI
 *    warning — never pretend capture is working.
 * 4. VST3 hosting lives in a separate native audio-engine process,
 *    never in Electron. Scanning uses a throwaway process; crashed
 *    plugins are blacklisted and their slot bypassed; the call never
 *    drops. Editors are floating windows, not embedded.
 * 5. Plugin latency is declared/displayed and compensated against
 *    the mix and screen share.
 * 6. Publish is 48 kHz stereo: LiveKit forceStereo + music preset,
 *    DTX off; mix track has echoCancellation / noiseSuppression /
 *    autoGainControl all off. Voice (mono) and Mix (stereo) are
 *    separate tracks when possible, else one stereo bus.
 * 7. Settings and plugin paths are portable-folder relative; nothing
 *    is written to the registry. (Plugins' own AppData/licensing use
 *    is out of scope and documented as such.)
 * 8. Sample rates: accept device rate, resample to 48 kHz at the
 *    input, process/publish at 48 kHz stereo, follow rate changes.
 */

/** Portable-relative path handling for settings/plugin paths. */
export function toPortableRelative(absolutePath: string, portableRoot: string): string {
	// Case-insensitive matching and backslash separators are
	// Windows rules. Applying them on Linux relativized a plug-in
	// in a sibling directory differing only by case (a different
	// directory there) into the portable folder, so it reloaded
	// from a wrong/missing path, and turned a backslash inside a
	// Linux file name into a directory separator. Windows-like
	// shapes (drive / UNC) keep the old rules on any host, so a
	// profile moved between machines still keys the same.
	const windowsLike =
		/^[a-zA-Z]:[\\/]/.test(portableRoot) || portableRoot.startsWith('\\\\');
	if (!windowsLike) {
		const root = portableRoot.replace(/\/+$/, '');
		if (root !== '' && absolutePath.startsWith(`${root}/`)) {
			return absolutePath.slice(root.length + 1);
		}
		return absolutePath;
	}
	const normalizedRoot = portableRoot.replace(/\\/g, '/').replace(/\/$/, '');
	const normalized = absolutePath.replace(/\\/g, '/');
	if (normalized.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
		return normalized.slice(normalizedRoot.length + 1);
	}
	return absolutePath;
}

export function fromPortableRelative(storedPath: string, portableRoot: string): string {
	if (storedPath === '') return '';
	// Drive-absolute, UNC (\\server\share) and root-relative paths are
	// already absolute; never prepend the portable root to them.
	if (/^[a-zA-Z]:[\\/]/.test(storedPath) || storedPath.startsWith('/') || storedPath.startsWith('\\')) return storedPath;
	return `${portableRoot.replace(/[\\/]$/, '')}/${storedPath}`;
}
