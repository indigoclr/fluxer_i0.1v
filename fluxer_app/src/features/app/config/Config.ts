// SPDX-License-Identifier: AGPL-3.0-or-later

import * as v from 'valibot';

// Stable-only portable build (2026-12-14): the canary/development release
// channels were removed, including the served-release-channel meta override.
const buildInfoSchema = v.object({
	BUILD_VERSION: v.nullish(v.string(), 'dev'),
	BUILD_CHANNEL: v.picklist(['stable']),
});
class BuildInfoInvariantError extends Error {
	constructor(issues: string) {
		super(
			`Invalid build info: ${issues}. rspack injects BUILD_VERSION and BUILD_CHANNEL at build time. BUILD_CHANNEL must be stable.`,
		);
		this.name = 'BuildInfoInvariantError';
	}
}

const parsedBuildInfo = v.safeParse(buildInfoSchema, {
	BUILD_VERSION: import.meta.env.BUILD_VERSION,
	BUILD_CHANNEL: import.meta.env.BUILD_CHANNEL,
});
if (!parsedBuildInfo.success) {
	throw new BuildInfoInvariantError(parsedBuildInfo.issues.map((issue) => issue.message).join(', '));
}
const buildInfo = parsedBuildInfo.output;

export default {
	BUILD_VERSION: buildInfo.BUILD_VERSION,
	RELEASE_CHANNEL: 'stable',
} as const;
