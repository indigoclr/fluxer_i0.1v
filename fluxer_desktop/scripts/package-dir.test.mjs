// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import {describe, test} from 'node:test';

import {resolvePackageTarget} from './package-dir.mjs';

// The studio engine must be built for the package's platform/arch,
// derived from the same electron-builder selectors the config reads,
// never from the build host alone: the Windows CI matrix packages
// win/x64 on windows-latest and win/arm64 on windows-11-arm, and the
// Linux workflow packages linux/x64, all through `package:dir`.
describe('resolvePackageTarget', () => {
	test('Windows CI matrix archs map to explicit MSVC Rust targets', () => {
		assert.deepEqual(resolvePackageTarget(['--win', '--x64'], {}, {platform: 'win32', arch: 'x64'}), {
			platform: 'win32',
			arch: 'x64',
			rustTarget: 'x86_64-pc-windows-msvc',
			pinnedArch: null,
			allowMissingStudioEngine: false,
		});
		// Even on an x64 host, --arm64 must build the arm64 engine:
		// the requested package arch wins over the host arch.
		assert.equal(
			resolvePackageTarget(['--win', '--arm64'], {}, {platform: 'win32', arch: 'x64'}).rustTarget,
			'aarch64-pc-windows-msvc',
		);
	});

	test('Linux and macOS selectors map to their Rust targets', () => {
		assert.equal(
			resolvePackageTarget(['--linux', '--x64'], {}, {platform: 'linux', arch: 'x64'}).rustTarget,
			'x86_64-unknown-linux-gnu',
		);
		assert.equal(
			resolvePackageTarget(['--linux', '--arm64'], {}, {platform: 'linux', arch: 'x64'}).rustTarget,
			'aarch64-unknown-linux-gnu',
		);
		assert.equal(
			resolvePackageTarget(['--mac', '--arm64'], {}, {platform: 'darwin', arch: 'arm64'}).rustTarget,
			'aarch64-apple-darwin',
		);
		assert.equal(
			resolvePackageTarget(['--mac', '--universal'], {}, {platform: 'darwin', arch: 'arm64'}).rustTarget,
			null,
		);
	});

	test('no selectors pins the host arch so the package matches the single dist-bin engine', () => {
		assert.deepEqual(resolvePackageTarget([], {}, {platform: 'win32', arch: 'x64'}), {
			platform: 'win32',
			arch: 'x64',
			rustTarget: 'x86_64-pc-windows-msvc',
			pinnedArch: 'x64',
			allowMissingStudioEngine: false,
		});
		// Non-selector electron-builder arguments pass through untouched.
		assert.equal(
			resolvePackageTarget(['-c.electronDist=/path/to/electron'], {}, {platform: 'linux', arch: 'arm64'}).rustTarget,
			'aarch64-unknown-linux-gnu',
		);
	});

	test('ELECTRON_ARCH selects the engine arch and must agree with the CLI', () => {
		assert.equal(
			resolvePackageTarget(['--win'], {ELECTRON_ARCH: 'arm64'}, {platform: 'win32', arch: 'x64'}).rustTarget,
			'aarch64-pc-windows-msvc',
		);
		assert.throws(
			() => resolvePackageTarget(['--win', '--x64'], {ELECTRON_ARCH: 'arm64'}, {platform: 'win32', arch: 'x64'}),
			/selectors disagree/,
		);
		assert.throws(
			() => resolvePackageTarget([], {ELECTRON_ARCH: 'ia32'}, {platform: 'win32', arch: 'x64'}),
			/Unsupported ELECTRON_ARCH/,
		);
	});

	test('multiple platforms or archs in one invocation are refused up front', () => {
		assert.throws(
			() => resolvePackageTarget(['--win', '--linux', '--x64'], {}, {platform: 'win32', arch: 'x64'}),
			/one platform per invocation/,
		);
		assert.throws(
			() => resolvePackageTarget(['--win', '--x64', '--arm64'], {}, {platform: 'win32', arch: 'x64'}),
			/one architecture per invocation/,
		);
		assert.throws(
			() => resolvePackageTarget(['--win', '--universal'], {}, {platform: 'win32', arch: 'x64'}),
			/only supported for macOS/,
		);
	});

	test('engine target overrides must match the package platform/arch', () => {
		assert.equal(
			resolvePackageTarget(['--win', '--x64'], {STUDIO_ENGINE_TARGET: 'x86_64-pc-windows-gnu'}, {
				platform: 'win32',
				arch: 'x64',
			}).rustTarget,
			'x86_64-pc-windows-gnu',
		);
		assert.throws(
			() =>
				resolvePackageTarget(['--win', '--arm64'], {STUDIO_ENGINE_TARGET: 'x86_64-pc-windows-msvc'}, {
					platform: 'win32',
					arch: 'x64',
				}),
			/does not match the package/,
		);
		assert.throws(
			() =>
				resolvePackageTarget(['--linux', '--x64'], {CARGO_BUILD_TARGET: 'x86_64-pc-windows-msvc'}, {
					platform: 'linux',
					arch: 'x64',
				}),
			/does not match the package/,
		);
	});

	test('the debug-only missing-engine opt-out is surfaced, not hidden', () => {
		assert.equal(
			resolvePackageTarget(['--win', '--x64'], {FLUXER_ALLOW_MISSING_STUDIO_ENGINE: '1'}, {
				platform: 'win32',
				arch: 'x64',
			}).allowMissingStudioEngine,
			true,
		);
	});
});
