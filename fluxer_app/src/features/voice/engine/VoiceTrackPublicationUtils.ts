// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	asVoiceTrackSource,
	type VoiceTrackSource,
	VoiceTrackSource as VoiceTrackSourceValue,
} from '@app/features/voice/engine/VoiceTrackSource';
import {realScreenShareVideoPublications} from '@app/features/voice/components/mixer/AudioShareOutput';
import {isStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import type {LocalParticipant, LocalTrack, LocalTrackPublication} from 'livekit-client';
import {ParticipantEvent} from 'livekit-client';

interface LocalParticipantWithAudioPublications extends Pick<LocalParticipant, 'audioTrackPublications'> {}
interface LocalParticipantWithTrackPublications extends Pick<LocalParticipant, 'trackPublications'> {}
interface LocalParticipantWithUnpublish extends LocalParticipantWithTrackPublications {
	unpublishTrack: LocalParticipant['unpublishTrack'];
}
interface LocalParticipantWithUnpublishEvents extends Pick<LocalParticipant, 'on' | 'off'> {}

const republishedCaptureOwners = new WeakMap<MediaStreamTrack, LocalTrack>();

export type LocalMediaPublicationSlot = 'camera' | 'screen_share';

export interface LocalMediaPublicationCapResult {
	keptPublications: Array<LocalTrackPublication>;
	unpublishedPublications: Array<LocalTrackPublication>;
	failedPublications: Array<{
		publication: LocalTrackPublication;
		error: unknown;
	}>;
}

function isMicrophoneSourcePublication(publication: Pick<LocalTrackPublication, 'source'> | null | undefined): boolean {
	return asVoiceTrackSource(publication?.source) === VoiceTrackSourceValue.Microphone;
}

function isControllableMicrophonePublication(
	publication: Pick<LocalTrackPublication, 'source'> | null | undefined,
): boolean {
	if (!publication) {
		return false;
	}
	return isMicrophoneSourcePublication(publication);
}

export function getLocalMicrophonePublications(
	participant: LocalParticipantWithAudioPublications,
): Array<LocalTrackPublication> {
	return Array.from(participant.audioTrackPublications.values()).filter(
		(publication): publication is LocalTrackPublication => isControllableMicrophonePublication(publication),
	);
}

export function getPrimaryLocalMicrophonePublication(
	participant: LocalParticipantWithAudioPublications,
): LocalTrackPublication | null {
	const publications = getLocalMicrophonePublications(participant);
	// The studio Master OUT track is the actual voice send and
	// also publishes as Microphone source: when both it and a
	// standard-mic publication exist (transition windows), the
	// input-level display must read Master OUT itself, never
	// whichever publication happens to enumerate first.
	return (
		publications.find((publication) =>
			isStudioBridgeTrack(getLocalPublicationMediaStreamTrack(publication)),
		) ??
		publications[0] ??
		null
	);
}

function getLocalTrackPublicationsBySource(
	participant: LocalParticipantWithTrackPublications,
	source: VoiceTrackSource,
): Array<LocalTrackPublication> {
	return Array.from(participant.trackPublications.values()).filter(
		(publication): publication is LocalTrackPublication => asVoiceTrackSource(publication?.source) === source,
	);
}

export function getLocalCameraPublications(
	participant: LocalParticipantWithTrackPublications,
): Array<LocalTrackPublication> {
	return getLocalTrackPublicationsBySource(participant, VoiceTrackSourceValue.Camera);
}

export function getLocalScreenShareVideoPublications(
	participant: LocalParticipantWithTrackPublications,
): Array<LocalTrackPublication> {
	// The audio share's black placeholder video rides the
	// ScreenShare source but is not a real share: share
	// stop/cap/cleanup/codec/restore handling must never
	// touch it (the bridge owns its lifecycle and withdraws
	// it before a real share publishes).
	// The single real-share definition (AudioShareOutput),
	// local evidence, muted included: the share occupies the
	// source either way.
	return realScreenShareVideoPublications(Array.from(participant.trackPublications.values()), {
		muted: 'any',
		locality: 'local',
	});
}

/** First real local screen-share video publication (never
 * the audio share's black placeholder, which a raw
 * getTrackPublication(ScreenShare) would return). */
export function getPrimaryLocalScreenShareVideoPublication(
	participant: LocalParticipantWithTrackPublications,
): LocalTrackPublication | undefined {
	return getLocalScreenShareVideoPublications(participant)[0];
}

/** Real screen-share video present (single definition in
 * AudioShareOutput, local, muted included). The audio
 * share's black placeholder also makes the raw LiveKit
 * isScreenShareEnabled true, so every local real-share
 * active/actual decision reads this. */
export function hasRealScreenShareVideo(
	participant: LocalParticipantWithTrackPublications,
): boolean {
	return getLocalScreenShareVideoPublications(participant).length > 0;
}

export function getLocalScreenShareAudioPublications(
	participant: LocalParticipantWithTrackPublications,
): Array<LocalTrackPublication> {
	// Studio direct-share/extra tracks share the
	// ScreenShareAudio source but are not share audio: share
	// stop/cap/mute/snapshot handling must never touch them.
	return getLocalTrackPublicationsBySource(participant, VoiceTrackSourceValue.ScreenShareAudio).filter(
		(publication) => !isStudioBridgeTrack(getLocalPublicationMediaStreamTrack(publication)),
	);
}

/** First real share-audio publication (never the studio master). */
export function getPrimaryLocalScreenShareAudioPublication(
	participant: LocalParticipantWithTrackPublications,
): LocalTrackPublication | undefined {
	return getLocalScreenShareAudioPublications(participant)[0];
}

export function getLocalScreenSharePublications(
	participant: LocalParticipantWithTrackPublications,
): Array<LocalTrackPublication> {
	return [...getLocalScreenShareVideoPublications(participant), ...getLocalScreenShareAudioPublications(participant)];
}

function getLocalPublicationTrack(publication: LocalTrackPublication): LocalTrack | null {
	return (publication.track ?? publication.videoTrack ?? publication.audioTrack ?? null) as LocalTrack | null;
}

export function getLocalPublicationMediaStreamTrack(publication: LocalTrackPublication): MediaStreamTrack | null {
	return getLocalPublicationTrack(publication)?.mediaStreamTrack ?? null;
}

export function isLiveLocalTrackPublication(publication: LocalTrackPublication): boolean {
	const mediaStreamTrack = getLocalPublicationMediaStreamTrack(publication);
	return mediaStreamTrack != null && mediaStreamTrack.readyState !== 'ended';
}

function choosePrimaryLocalPublication(
	publications: ReadonlyArray<LocalTrackPublication>,
	preferredPublication?: LocalTrackPublication | null,
): LocalTrackPublication | null {
	if (
		preferredPublication &&
		publications.includes(preferredPublication) &&
		isLiveLocalTrackPublication(preferredPublication)
	) {
		return preferredPublication;
	}
	return publications.find(isLiveLocalTrackPublication) ?? null;
}

async function unpublishLocalPublication(
	participant: LocalParticipantWithUnpublish,
	publication: LocalTrackPublication,
	stopOnUnpublish?: boolean,
): Promise<boolean> {
	const track = getLocalPublicationTrack(publication);
	if (!track) {
		return false;
	}
	await participant.unpublishTrack(track, stopOnUnpublish);
	return true;
}

async function enforceSinglePublicationForSource(
	participant: LocalParticipantWithUnpublish,
	source: VoiceTrackSource,
	options: {
		preferredPublication?: LocalTrackPublication | null;
		stopOnUnpublish?: boolean;
	} = {},
): Promise<LocalMediaPublicationCapResult> {
	// Studio bridge tracks (post-master call audio) are never
	// capped away by share/camera handling.
	const publications = getLocalTrackPublicationsBySource(participant, source).filter(
		(publication) => !isStudioBridgeTrack(getLocalPublicationMediaStreamTrack(publication)),
	);
	const primary = choosePrimaryLocalPublication(publications, options.preferredPublication);
	const duplicates = primary ? publications.filter((publication) => publication !== primary) : publications;
	const result: LocalMediaPublicationCapResult = {
		keptPublications: primary ? [primary] : [],
		unpublishedPublications: [],
		failedPublications: [],
	};
	const settled = await Promise.allSettled(
		duplicates.map(async (publication) => ({
			publication,
			unpublished: await unpublishLocalPublication(participant, publication, options.stopOnUnpublish),
		})),
	);
	for (let i = 0; i < settled.length; i++) {
		const item = settled[i]!;
		if (item.status === 'fulfilled') {
			if (item.value.unpublished) {
				result.unpublishedPublications.push(item.value.publication);
			}
			continue;
		}
		const publication = duplicates[i];
		if (publication) {
			result.failedPublications.push({publication, error: item.reason});
		}
	}
	return result;
}

function mergeCapResults(...results: Array<LocalMediaPublicationCapResult>): LocalMediaPublicationCapResult {
	return {
		keptPublications: results.flatMap((result) => result.keptPublications),
		unpublishedPublications: results.flatMap((result) => result.unpublishedPublications),
		failedPublications: results.flatMap((result) => result.failedPublications),
	};
}

export async function enforceLocalMediaPublicationCap(
	participant: LocalParticipantWithUnpublish,
	slot: LocalMediaPublicationSlot,
	options: {
		preferredPublication?: LocalTrackPublication | null;
		stopOnUnpublish?: boolean;
	} = {},
): Promise<LocalMediaPublicationCapResult> {
	if (slot === 'camera') {
		return enforceSinglePublicationForSource(participant, VoiceTrackSourceValue.Camera, options);
	}
	return mergeCapResults(
		await enforceSinglePublicationForSource(participant, VoiceTrackSourceValue.ScreenShare, options),
		await enforceSinglePublicationForSource(participant, VoiceTrackSourceValue.ScreenShareAudio, options),
	);
}

export async function unpublishLocalMediaPublications(
	participant: LocalParticipantWithUnpublish,
	publications: ReadonlyArray<LocalTrackPublication>,
	options: {
		stopOnUnpublish?: boolean;
	} = {},
): Promise<LocalMediaPublicationCapResult> {
	const result: LocalMediaPublicationCapResult = {
		keptPublications: [],
		unpublishedPublications: [],
		failedPublications: [],
	};
	const settled = await Promise.allSettled(
		publications.map(async (publication) => ({
			publication,
			unpublished: await unpublishLocalPublication(participant, publication, options.stopOnUnpublish),
		})),
	);
	for (let i = 0; i < settled.length; i++) {
		const item = settled[i]!;
		const publication = publications[i]!;
		if (item.status === 'fulfilled') {
			if (item.value.unpublished) {
				result.unpublishedPublications.push(publication);
			}
			continue;
		}
		result.failedPublications.push({publication, error: item.reason});
	}
	return result;
}

export function selectLocalMediaPublicationsForConnectionRepublish(
	publications: ReadonlyArray<LocalTrackPublication>,
): Array<LocalTrackPublication> {
	const selected: Array<LocalTrackPublication> = [];
	const selectedSources = new Set<VoiceTrackSource>();
	const cappedSources = new Set<VoiceTrackSource>([
		VoiceTrackSourceValue.Camera,
		VoiceTrackSourceValue.ScreenShare,
		VoiceTrackSourceValue.ScreenShareAudio,
	]);
	for (const publication of publications) {
		// Studio bridge restarts with fresh tracks on the new room;
		// never republish (or let it consume the share-audio slot).
		if (isStudioBridgeTrack(getLocalPublicationMediaStreamTrack(publication))) {
			continue;
		}
		const source = asVoiceTrackSource(publication.source);
		if (!cappedSources.has(source)) {
			selected.push(publication);
			continue;
		}
		if (selectedSources.has(source)) {
			continue;
		}
		if (!isLiveLocalTrackPublication(publication)) {
			continue;
		}
		selectedSources.add(source);
		selected.push(publication);
	}
	return selected;
}

export function releaseCaptureWithRepublishedTrack(
	participant: LocalParticipantWithUnpublishEvents,
	republished: LocalTrackPublication,
	sourceTrack: LocalTrack,
): void {
	const publishedTrack = sourceTrack.mediaStreamTrack;
	const captureOwner = republishedCaptureOwners.get(publishedTrack) ?? sourceTrack;
	republishedCaptureOwners.set(publishedTrack, captureOwner);
	const republishedTrack = republished.track;
	const releaseCapture = (publication: LocalTrackPublication): void => {
		if (publication.track !== republishedTrack || publishedTrack.readyState !== 'ended') return;
		participant.off(ParticipantEvent.LocalTrackUnpublished, releaseCapture);
		captureOwner.stop();
	};
	participant.on(ParticipantEvent.LocalTrackUnpublished, releaseCapture);
}
