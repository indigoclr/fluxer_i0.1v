// SPDX-License-Identifier: AGPL-3.0-or-later

const BIDI_CONTROL_PATTERN = /[\u202a-\u202e\u2066-\u2069]/g;

export function isolateBidi(text: string): string {
	return `⁨${text.replace(BIDI_CONTROL_PATTERN, '')}⁩`;
}
