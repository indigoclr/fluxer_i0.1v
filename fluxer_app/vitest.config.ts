// SPDX-License-Identifier: AGPL-3.0-or-later

import {fileURLToPath} from 'node:url';
import base from '../tsconfigs/vitest.base.mts';

// Scope to this package's own tests: the base include would also
// pick up pkgs/*/node_modules tests (e.g. @livekit/mutex), which
// are not fluxer_app tests and must not gate or inflate this run.
// scripts/*.test.mjs are node:test files, run by the test script
// before vitest.
//
// Lingui macros are compiled away by @lingui/swc-plugin in the
// rspack build; vitest has no such transform, so the real macro
// entry points would load the uninstalled optional peer
// babel-plugin-macros and throw at import/call time. Alias them
// to the runtime shims in test/ (descriptor semantics only;
// production bundling never sees these files).
export default {
	...base,
	resolve: {
		...base.resolve,
		alias: [
			{
				find: /^@lingui\/core\/macro$/u,
				replacement: fileURLToPath(new URL('./test/lingui-core-macro.ts', import.meta.url)),
			},
			{
				find: /^@lingui\/react\/macro$/u,
				replacement: fileURLToPath(new URL('./test/lingui-react-macro.ts', import.meta.url)),
			},
		],
	},
	test: {
		...base.test,
		include: ['src/**/*.{test,spec}.{ts,tsx}'],
	},
};
