// SPDX-License-Identifier: AGPL-3.0-or-later

import '@app/app/BootShell.css';
import '@fluxer/fonts/css/fluxer-sans.css';
import '@fluxer/fonts/css/fluxer-mono.css';
import '@fluxer/fonts/css/variables.css';
import '@fluxer/fonts/css/locale-fallbacks.css';
import '@app/app/font-fallback.css';
import '@app/app/fonts/fallback/fallback-faces.css';
import '@app/app/globals.css';
import '@app/features/theme/styles/generated/color-system.css';
import '@app/features/theme/styles/generated/message-layout.css';
import '@app/features/theme/styles/preflight.css';

// Startup-stage records (see indexMain): this line proves the entry
// chunk itself evaluated; the catch names an import-graph rejection
// that would otherwise be silent before indexMain's entry stage.
console.info('[startup-stage] index-entry');
void import(/* webpackMode: "eager" */ '@app/indexMain').catch((error: unknown) => {
	console.error(
		`[startup-stage] indexMain-import-rejected: ${error instanceof Error ? error.message : String(error)}`,
	);
});
