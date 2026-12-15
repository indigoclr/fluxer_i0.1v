// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {detectLinuxSessionType, ozoneSelectionFromCommandLine, resolveEffectiveLinuxSessionType} from './LinuxSession';

const exists = () => true;
const missing = () => false;

describe('Linux session detection', () => {
	it('trusts XDG_SESSION_TYPE first', () => {
		expect(detectLinuxSessionType({XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0'}, missing)).toBe('wayland');
		expect(detectLinuxSessionType({XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-1'}, exists)).toBe('x11');
	});

	it('verifies a relative WAYLAND_DISPLAY against XDG_RUNTIME_DIR', () => {
		const env = {WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000', DISPLAY: ':0'};
		expect(detectLinuxSessionType(env, (candidate) => candidate === '/run/user/1000/wayland-1')).toBe('wayland');
		// Stale socket: XWayland DISPLAY is the honest fallback.
		expect(detectLinuxSessionType(env, missing)).toBe('x11');
	});

	it('does not misreport Wayland as X11 when the socket cannot be verified', () => {
		expect(detectLinuxSessionType({WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0'}, missing)).toBe('wayland');
		expect(detectLinuxSessionType({WAYLAND_DISPLAY: '/run/user/1000/wayland-1'}, exists)).toBe('wayland');
		expect(detectLinuxSessionType({WAYLAND_DISPLAY: '/gone/wayland-1', DISPLAY: ':0'}, missing)).toBe('x11');
	});

	it('falls back to DISPLAY, then unknown', () => {
		expect(detectLinuxSessionType({DISPLAY: ':0'}, missing)).toBe('x11');
		expect(detectLinuxSessionType({}, missing)).toBe('unknown');
		expect(detectLinuxSessionType({XDG_SESSION_TYPE: 'tty'}, missing)).toBe('unknown');
	});
});

describe('effective capture session (ozone)', () => {
	it('X11 ozone on a Wayland desktop is an XWayland capture session', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', 'x11')).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('wayland', ' X11 ')).toBe('x11');
	});

	it('Wayland or unset ozone keeps portal behaviour', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', 'wayland')).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('wayland', '')).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('wayland', null)).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('x11', 'wayland')).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('unknown', 'x11')).toBe('unknown');
	});
});

describe('effective capture session (ozone hint)', () => {
	it('hint=x11 on a Wayland desktop is an XWayland capture session, never portal', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'x11'})).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: ' X11 '})).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHintEnv: 'x11'})).toBe('x11');
	});

	it('hint=auto follows the desktop session', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'auto'})).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('x11', {ozonePlatformHint: 'auto'})).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('unknown', {ozonePlatformHint: 'auto'})).toBe('unknown');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHintEnv: 'auto'})).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('x11', {ozonePlatformHintEnv: 'auto'})).toBe('x11');
	});

	it('hint=wayland is Wayland on a Wayland desktop and cannot conjure a compositor elsewhere', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'wayland'})).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHintEnv: 'wayland'})).toBe('wayland');
		// No compositor on an X11/unknown session: claiming portal
		// behaviour would share the first enumerated source silently.
		expect(resolveEffectiveLinuxSessionType('x11', {ozonePlatformHint: 'wayland'})).toBe('x11');
		expect(resolveEffectiveLinuxSessionType('unknown', {ozonePlatformHint: 'wayland'})).toBe('unknown');
	});

	it('explicit ozone-platform wins over hint switch and environment hint', () => {
		expect(
			resolveEffectiveLinuxSessionType('wayland', {
				ozonePlatform: 'wayland',
				ozonePlatformHint: 'x11',
				ozonePlatformHintEnv: 'x11',
			}),
		).toBe('wayland');
		expect(
			resolveEffectiveLinuxSessionType('wayland', {
				ozonePlatform: 'x11',
				ozonePlatformHint: 'wayland',
				ozonePlatformHintEnv: 'wayland',
			}),
		).toBe('x11');
		expect(
			resolveEffectiveLinuxSessionType('wayland', {
				ozonePlatform: 'auto',
				ozonePlatformHint: 'x11',
			}),
		).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('x11', {ozonePlatform: 'auto', ozonePlatformHint: 'wayland'})).toBe('x11');
	});

	it('hint switch wins over the environment hint', () => {
		expect(
			resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'wayland', ozonePlatformHintEnv: 'x11'}),
		).toBe('wayland');
		expect(
			resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'x11', ozonePlatformHintEnv: 'wayland'}),
		).toBe('x11');
		expect(
			resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: '', ozonePlatformHintEnv: 'x11'}),
		).toBe('x11');
	});

	it('unrecognised values never resolve to Wayland portal behaviour', () => {
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatform: 'headless'})).toBe('unknown');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHint: 'bogus'})).toBe('unknown');
		expect(resolveEffectiveLinuxSessionType('wayland', {ozonePlatformHintEnv: 'bogus'})).toBe('unknown');
		expect(resolveEffectiveLinuxSessionType('wayland', {})).toBe('wayland');
		expect(resolveEffectiveLinuxSessionType('wayland', undefined)).toBe('wayland');
	});

	it('reads platform, hint switch and environment hint through one reader', () => {
		const switches: Record<string, string> = {'ozone-platform-hint': 'x11'};
		const selection = ozoneSelectionFromCommandLine(
			{getSwitchValue: (name) => switches[name] ?? ''},
			{ELECTRON_OZONE_PLATFORM_HINT: 'wayland'},
		);
		expect(selection).toEqual({
			ozonePlatform: '',
			ozonePlatformHint: 'x11',
			ozonePlatformHintEnv: 'wayland',
		});
		expect(resolveEffectiveLinuxSessionType('wayland', selection)).toBe('x11');
	});
});
