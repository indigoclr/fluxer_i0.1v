// SPDX-License-Identifier: AGPL-3.0-or-later

import {LimitResolver} from '@app/features/app/utils/LimitResolverAdapter';
import {isLimitToggleEnabled} from '@app/features/app/utils/LimitUtils';
import {isActiveVoiceChannelP2p} from '@app/features/voice/state/ChannelP2pStatus';
import {
	BASE_VIDEO_QUALITY_CAPS,
	FULL_VIDEO_QUALITY_CAPS,
	type VideoQualityCaps,
} from '@app/features/voice/utils/VideoQualityCaps';
import {capBitrateBps, capVideoQualityCaps, getLowSpecHooks} from '@app/features/voice/studio/LowSpecCaps';
import {MAX_SCREEN_SHARE_BITRATE} from '@fluxer/constants/src/LimitConstants';

export function hasHigherVideoQuality(): boolean {
	return (
		isActiveVoiceChannelP2p() ||
		isLimitToggleEnabled(
			{
				feature_higher_video_quality: LimitResolver.resolve({
					key: 'feature_higher_video_quality',
					fallback: 0,
				}),
			},
			'feature_higher_video_quality',
		)
	);
}

export function getVideoQualityCaps(): VideoQualityCaps {
	// Low-spec tier is a ceiling over entitlement/instance caps: the
	// effective share/camera resolution+fps every consumer (encode
	// paths and settings UI alike) resolves through here.
	const hooks = getLowSpecHooks();
	if (hasHigherVideoQuality()) return capVideoQualityCaps(FULL_VIDEO_QUALITY_CAPS, hooks);
	return capVideoQualityCaps({
		screenShareMaxHeight: LimitResolver.resolve({
			key: 'max_screen_share_resolution',
			fallback: BASE_VIDEO_QUALITY_CAPS.screenShareMaxHeight,
		}),
		screenShareMaxFrameRate: LimitResolver.resolve({
			key: 'max_screen_share_frame_rate',
			fallback: BASE_VIDEO_QUALITY_CAPS.screenShareMaxFrameRate,
		}),
		cameraMaxHeight: LimitResolver.resolve({
			key: 'max_camera_resolution',
			fallback: BASE_VIDEO_QUALITY_CAPS.cameraMaxHeight,
		}),
	}, hooks);
}

export function getScreenShareBitrateCeilingBps(): number {
	return capBitrateBps(
		LimitResolver.resolve({key: 'max_screen_share_bitrate', fallback: MAX_SCREEN_SHARE_BITRATE}),
		getLowSpecHooks(),
	);
}
