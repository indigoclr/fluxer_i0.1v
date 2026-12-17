// SPDX-License-Identifier: AGPL-3.0-or-later

import * as v from 'valibot';

// Stable-only portable build (2026-12-14): the canary/development release
// channels were removed, including the served-release-channel meta override.
const buildInfoSchema = v.object({
	BUILD_VERSION: v.nullish(v.string(), 'dev'),
	BUILD_CHANNEL: v.picklist(['stable']),
	// HEAD commit SHA stamped from SOURCE_SHA at build time
	// (desktop renderer builds already require it). Absent on
	// web/dev builds; anything but a full 40-hex SHA is
	// dropped to null here so no other string can ride this
	// field into diagnostics.
	BUILD_SOURCE_SHA: v.nullish(v.string(), ''),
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
	BUILD_SOURCE_SHA: import.meta.env.BUILD_SOURCE_SHA,
});
if (!parsedBuildInfo.success) {
	throw new BuildInfoInvariantError(parsedBuildInfo.issues.map((issue) => issue.message).join(', '));
}
const buildInfo = parsedBuildInfo.output;
const sourceSha = buildInfo.BUILD_SOURCE_SHA.trim().toLowerCase();

export default {
	BUILD_VERSION: buildInfo.BUILD_VERSION,
	BUILD_SOURCE_SHA: /^[0-9a-f]{40}$/.test(sourceSha) ? sourceSha : null,
	RELEASE_CHANNEL: 'stable',
} as const;
