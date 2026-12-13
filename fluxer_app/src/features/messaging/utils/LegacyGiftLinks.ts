// SPDX-License-Identifier: AGPL-3.0-or-later

import * as CodeLinkUtils from '@app/features/messaging/utils/CodeLinkUtils';
import type {MarkdownLinkRef} from '@app/features/messaging/utils/markdown/MarkdownRefs';

// Gift sending/redeeming has been removed. This only detects same-host
// /gift/:code links in past messages so they can render a plain fallback
// embed; no gift endpoint or API is consulted. CodeLinkUtils adds the
// current document host as a base for the 'gift' path.
const LEGACY_GIFT_CONFIG: CodeLinkUtils.CodeLinkConfig = {
	path: 'gift',
	urlBases: [],
};

export function legacyGiftLinkBases(): ReadonlyArray<string> {
	return CodeLinkUtils.codeLinkBases(LEGACY_GIFT_CONFIG);
}

export function findLegacyGiftCodes(links: ReadonlyArray<MarkdownLinkRef>): Array<string> {
	return CodeLinkUtils.findCodes(links, LEGACY_GIFT_CONFIG);
}

export function findSpoileredLegacyGiftLinks(
	links: ReadonlyArray<MarkdownLinkRef>,
): Array<CodeLinkUtils.CodeLinkMatch> {
	return CodeLinkUtils.findSpoileredCodeMatches(links, LEGACY_GIFT_CONFIG);
}
