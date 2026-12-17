// SPDX-License-Identifier: AGPL-3.0-or-later
import {LocalAudioTrack, Room, Track} from 'livekit-client';
import {afterEach, describe, expect, it, vi} from 'vitest';

/**
 * A-6: the Master OUT track is synthetic (worklet destination)
 * but published with the Microphone source as a user-provided
 * LocalAudioTrack. A device switch must never replace it with
 * a getUserMedia microphone: Room.switchActiveDevice excludes
 * user-provided publications, and setDeviceId/restartTrack on
 * the dedicated track itself are no-ops.
 */

class FakeMediaStreamTrack extends EventTarget {
	readonly kind = 'audio';
	readonly id: string;
	readonly label = 'Master';
	enabled = true;
	muted = false;
	readyState: MediaStreamTrackState = 'live';
	contentHint = '';
	constructor(id: string) {
		super();
		this.id = id;
	}
	getConstraints(): MediaTrackConstraints {
		return {};
	}
	getSettings(): MediaTrackSettings {
		return {channelCount: 2, sampleRate: 48000};
	}
	stop(): void {
		this.readyState = 'ended';
	}
	clone(): FakeMediaStreamTrack {
		return new FakeMediaStreamTrack(`${this.id}-clone`);
	}
}

class FakeMediaStream {
	readonly id = 'fake-stream';
	private readonly tracks: Array<FakeMediaStreamTrack>;
	constructor(tracks: Array<FakeMediaStreamTrack> = []) {
		this.tracks = tracks;
	}
	getTracks(): Array<FakeMediaStreamTrack> {
		return [...this.tracks];
	}
	getAudioTracks(): Array<FakeMediaStreamTrack> {
		return [...this.tracks];
	}
}

const getUserMedia = vi.fn(async () => new FakeMediaStream([new FakeMediaStreamTrack('raw-mic')]));

function installGlobals(): void {
	vi.stubGlobal('MediaStream', FakeMediaStream);
	vi.stubGlobal('navigator', {mediaDevices: {getUserMedia}});
}

afterEach(() => {
	vi.unstubAllGlobals();
	getUserMedia.mockClear();
});

describe('A-6 synthetic Master track vs device switch', () => {
	it('setDeviceId and restartTrack are no-ops: identity unchanged, getUserMedia never called', async () => {
		installGlobals();
		const synthetic = new FakeMediaStreamTrack('master-synthetic');
		const track = new LocalAudioTrack(synthetic as unknown as MediaStreamTrack, undefined, true);
		track.source = Track.Source.Microphone;
		expect(track.isUserProvided).toBe(true);

		await expect(track.setDeviceId({exact: 'some-other-mic'})).resolves.toBe(true);
		await track.restartTrack({deviceId: {exact: 'some-other-mic'}});
		// Muted path too: no pending device change may be armed
		// for a later unmute to reacquire.
		await track.mute();
		await expect(track.setDeviceId({exact: 'yet-another-mic'})).resolves.toBe(true);
		await track.unmute();

		expect(track.mediaStreamTrack).toBe(synthetic);
		expect(synthetic.readyState).toBe('live');
		expect(getUserMedia).not.toHaveBeenCalled();
	});

	it('Room.switchActiveDevice(audioinput) excludes the user-provided Microphone publication', async () => {
		installGlobals();
		const synthetic = new FakeMediaStreamTrack('master-synthetic');
		const track = new LocalAudioTrack(synthetic as unknown as MediaStreamTrack, undefined, true);
		track.source = Track.Source.Microphone;
		const setDeviceId = vi.spyOn(track, 'setDeviceId');
		const activeDeviceMap = new Map<string, string>();
		const emit = vi.fn();
		const fakeRoom = {
			localParticipant: {
				audioTrackPublications: new Map([
					['master', {source: Track.Source.Microphone, track, audioTrack: track}],
				]),
				activeDeviceMap,
			},
			options: {audioCaptureDefaults: {deviceId: 'old-mic'}},
			getActiveDevice: (kind: string) => activeDeviceMap.get(kind),
			emit,
		};
		const success = await Room.prototype.switchActiveDevice.call(
			fakeRoom as never,
			'audioinput',
			'new-mic',
		);
		expect(success).toBe(true);
		expect(setDeviceId).not.toHaveBeenCalled();
		expect(track.mediaStreamTrack).toBe(synthetic);
		expect(getUserMedia).not.toHaveBeenCalled();
		// The switch is still recorded for the next real capture.
		expect(fakeRoom.options.audioCaptureDefaults.deviceId).toEqual({exact: 'new-mic'});
		expect(activeDeviceMap.get('audioinput')).toBe('new-mic');
	});
});
