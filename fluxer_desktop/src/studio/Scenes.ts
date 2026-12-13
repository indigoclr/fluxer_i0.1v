// SPDX-License-Identifier: AGPL-3.0-or-later

import type {Scene, SceneSourcePlacement, StudioProfile} from '@electron/studio/Types';

/**
 * OBS-style scene management as pure profile transforms. Switching scenes
 * only changes which placements are live; it never restarts the stream,
 * so the caller can apply the new scene to a running Live Share.
 */

export function createScene(profile: StudioProfile, id: string, name: string): StudioProfile {
	if (profile.scenes.some((scene) => scene.id === id)) return profile;
	return {...profile, scenes: [...profile.scenes, {id, name, placements: []}]};
}

export function duplicateScene(profile: StudioProfile, sceneId: string, newId: string): StudioProfile {
	const scene = profile.scenes.find((candidate) => candidate.id === sceneId);
	if (scene == null || profile.scenes.some((candidate) => candidate.id === newId)) return profile;
	return {
		...profile,
		scenes: [...profile.scenes, {...scene, id: newId, name: `${scene.name} copy`}],
	};
}

export function renameScene(profile: StudioProfile, sceneId: string, name: string): StudioProfile {
	return {
		...profile,
		scenes: profile.scenes.map((scene) => (scene.id === sceneId ? {...scene, name} : scene)),
	};
}

export function deleteScene(profile: StudioProfile, sceneId: string): StudioProfile {
	const scenes = profile.scenes.filter((scene) => scene.id !== sceneId);
	return {
		...profile,
		scenes,
		activeSceneId: profile.activeSceneId === sceneId ? (scenes[0]?.id ?? null) : profile.activeSceneId,
	};
}

export function moveScene(profile: StudioProfile, sceneId: string, toIndex: number): StudioProfile {
	const scenes = [...profile.scenes];
	const fromIndex = scenes.findIndex((scene) => scene.id === sceneId);
	if (fromIndex < 0) return profile;
	const [scene] = scenes.splice(fromIndex, 1);
	scenes.splice(Math.max(0, Math.min(toIndex, scenes.length)), 0, scene);
	return {...profile, scenes};
}

/** Instant scene switch; safe to call while sharing is live. */
export function switchScene(profile: StudioProfile, sceneId: string): StudioProfile {
	if (!profile.scenes.some((scene) => scene.id === sceneId)) return profile;
	return {...profile, activeSceneId: sceneId};
}

export function upsertPlacement(
	profile: StudioProfile,
	sceneId: string,
	placement: SceneSourcePlacement,
): StudioProfile {
	return {
		...profile,
		scenes: profile.scenes.map((scene) => {
			if (scene.id !== sceneId) return scene;
			const exists = scene.placements.some((candidate) => candidate.sourceId === placement.sourceId);
			return {
				...scene,
				placements: exists
					? scene.placements.map((candidate) => (candidate.sourceId === placement.sourceId ? placement : candidate))
					: [...scene.placements, placement],
			};
		}),
	};
}

export function removePlacement(profile: StudioProfile, sceneId: string, sourceId: string): StudioProfile {
	return {
		...profile,
		scenes: profile.scenes.map((scene) =>
			scene.id === sceneId
				? {...scene, placements: scene.placements.filter((placement) => placement.sourceId !== sourceId)}
				: scene,
		),
	};
}

/** Placements that should be on air right now, in draw order. */
export function livePlacements(profile: StudioProfile): ReadonlyArray<SceneSourcePlacement> {
	const scene: Scene | undefined = profile.scenes.find((candidate) => candidate.id === profile.activeSceneId);
	if (scene == null) return [];
	const enabled = new Set(profile.sources.filter((source) => source.enabled).map((source) => source.id));
	return scene.placements.filter((placement) => placement.visible && enabled.has(placement.sourceId));
}

export type LiveShareMode = 'video-only' | 'audio-only' | 'video-and-audio';

export interface LiveShareQuality {
	readonly width: number;
	readonly height: number;
	readonly fps: number;
	readonly videoBitrateKbps: number;
	readonly audioBitrateKbps: number;
	readonly sampleRate: number;
	readonly channels: 1 | 2;
}

export const LIVE_SHARE_PRESETS: Readonly<Record<'low-latency' | 'standard' | 'high-quality', LiveShareQuality>> =
	Object.freeze({
		'low-latency': {
			width: 1280,
			height: 720,
			fps: 30,
			videoBitrateKbps: 2500,
			audioBitrateKbps: 128,
			sampleRate: 48000,
			channels: 2,
		},
		standard: {
			width: 1920,
			height: 1080,
			fps: 30,
			videoBitrateKbps: 6000,
			audioBitrateKbps: 192,
			sampleRate: 48000,
			channels: 2,
		},
		'high-quality': {
			width: 1920,
			height: 1080,
			fps: 60,
			videoBitrateKbps: 12000,
			audioBitrateKbps: 256,
			sampleRate: 48000,
			channels: 2,
		},
	});
