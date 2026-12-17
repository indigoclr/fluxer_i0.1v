// SPDX-License-Identifier: AGPL-3.0-or-later

import {showGenericErrorModal} from '@app/features/app/components/alerts/GenericErrorModalCommands';
import * as Modal from '@app/features/app/components/dialogs/Modal';
import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import Channels from '@app/features/channel/state/Channels';
import {
	CANCEL_DESCRIPTOR,
	OPEN_SETTINGS_DESCRIPTOR,
	TRY_AGAIN_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {handleMediaPermissionBlocked} from '@app/features/permissions/system/commands/MacPermissionsModalCommands';
import type {NativePermissionResult} from '@app/features/permissions/system/utils/NativePermissions';
import {Button} from '@app/features/ui/button/Button';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import {Spinner} from '@app/features/ui/components/Spinner';
import {type TabItem, Tabs} from '@app/features/ui/tabs/Tabs';
import {getElectronAPI, supportsDesktopScreenShareAudioCapture} from '@app/features/ui/utils/NativeUtils';
import PrivacyPreferences from '@app/features/user/state/PrivacyPreferences';
import {
	AudioShareOutputSelect,
	useAudioShareOutputCandidates,
	useAudioShareShareabilityContext,
} from '@app/features/voice/components/mixer/AudioShareControl';
import {
	audioShareIsActive,
	audioShareOutputShareability,
	audioShareStatusLabel,
	isAudioShareOutputShareable,
	parseAudioShareOutput,
	planRegionShareAudio,
	type AudioShareOutputSelection,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {
	getStudioShareDirectState,
	onStudioShareDirectChange,
	type StudioShareDirectState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import styles from '@app/features/voice/components/modals/ScreenSharePickerModal.module.css';
import {saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {
	loadScreenShareDesktopSourceList,
	loadScreenShareDesktopSources,
} from '@app/features/voice/components/modals/screen_share_picker_modal/DesktopSourceLoader';
import {NativeDisplayPickerState} from '@app/features/voice/components/modals/screen_share_picker_modal/NativeDisplayPickerState';
import {PerWindowAudioNotice} from '@app/features/voice/components/modals/screen_share_picker_modal/PerWindowAudioNotice';
import {PickerEmptyState} from '@app/features/voice/components/modals/screen_share_picker_modal/PickerEmptyState';
import {
	PickerGrid,
	type PickerGridHandle,
} from '@app/features/voice/components/modals/screen_share_picker_modal/PickerGrid';
import {ScreenSharePickerDisplayPermissionPrompt} from '@app/features/voice/components/modals/screen_share_picker_modal/ScreenSharePickerDisplayPermissionPrompt';
import {screenRecordingPermissionAllowsPickerSources} from '@app/features/voice/components/modals/screen_share_picker_modal/ScreenSharePickerDisplayPermissionStateMachine';
import {SoftwareEncodeNotice} from '@app/features/voice/components/modals/screen_share_picker_modal/SoftwareEncodeNotice';
import {
	DESKTOP_SOURCE_LIST_POLL_INTERVAL_MS,
	desktopSourceIdentitiesMatch,
	getDesktopSourceThumbnailStateKey,
	hasDesktopSourcesMissingThumbnails,
	isDisplaySource,
	isUsableImageDataUrl,
	isWindowSource,
	logger,
	mergeDesktopSources,
	NATIVE_DISPLAY_SELECTION_ID,
	normaliseDesktopSource,
	type PickerCard,
	type ScreenSharePickerModalProps,
	type ScreenSharePickerPreload,
	type ScreenSharePickerTab,
	THUMBNAIL_REFRESH_DEBOUNCE_MS,
} from '@app/features/voice/components/modals/screen_share_picker_modal/shared';
import {useDeviceEmptyStateCopy} from '@app/features/voice/components/modals/screen_share_picker_modal/useDeviceEmptyStateCopy';
import {useNativePickerCopy} from '@app/features/voice/components/modals/screen_share_picker_modal/useNativePickerCopy';
import {
	readScreenSharePickerScreenRecordingPermission,
	shouldCheckDesktopSourceScreenRecordingPermission,
	useScreenSharePickerDisplayPermission,
} from '@app/features/voice/components/modals/screen_share_picker_modal/useScreenSharePickerDisplayPermission';
import {WebStreamSetupModal} from '@app/features/voice/components/modals/screen_share_picker_modal/WebStreamSetupModal';
import {StreamSettingsMenuContent, useVideoQualityCaps} from '@app/features/voice/components/StreamSettingsMenuContent';
import {
	offeredScreenShareResolution,
	selectStreamSettingsAudioMenuState,
} from '@app/features/voice/components/StreamSettingsMenuContentStateMachine';
import MediaEngine, {useVoiceEngineV2Model} from '@app/features/voice/engine/MediaEngineFacade';
import VoiceDevicePermissionState from '@app/features/voice/engine/VoiceDevicePermissionState';
import VoiceRuntime from '@app/features/voice/engine/VoiceRuntime';
import {selectVoiceEngineV2AppConnection} from '@app/features/voice/engine/v2/VoiceEngineV2AppSelectors';
import {useMediaDevices} from '@app/features/voice/hooks/useMediaDevices';
import ActiveScreenShareSource from '@app/features/voice/state/ActiveScreenShareSource';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import VoiceSettings, {type ScreenshareResolution} from '@app/features/voice/state/VoiceSettings';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import {filterRoutableLinuxAudioSources} from '@app/features/voice/utils/LinuxAudioSourceRules';
import {getNativeAudioAvailabilityCached} from '@app/features/voice/utils/NativeAudioCaptureBridge';
import {isScreenShareAudioCaptureError} from '@app/features/voice/utils/ScreenShareAudioCaptureError';
import {
	formatScreenShareAudioSummary,
	resolveDeviceShareAudioPairing,
} from '@app/features/voice/utils/ScreenShareAudioSummary';
import {
	getDisplayShareEnvironment,
	shouldShowDesktopDownloadCta,
	supportsDeviceScreenShare,
	usesNativeDisplaySharePicker,
} from '@app/features/voice/utils/ScreenShareEnvironment';
import {resolveScreenShareTarget, type ScreenShareContext} from '@app/features/voice/utils/ScreenShareOptions';
import {
	startConfiguredDeviceScreenShare,
	startConfiguredDisplayScreenShare,
	switchConfiguredDeviceScreenShare,
	switchConfiguredDisplayScreenShare,
} from '@app/features/voice/utils/ScreenShareStartFlow';
import {withScreenShareDeadline} from '@app/features/voice/utils/ScreenShareMutation';
import {manualAudioSourcesGovernShare} from '@app/features/voice/utils/StreamSettingsUpdatePolicy';
import {
	formatFallbackCameraLabel,
	formatVoiceAudioDeviceLabel,
} from '@app/features/voice/utils/VoiceMessageDescriptors';
import {
	CUSTOM_DESCRIPTOR,
	GAMING_DESCRIPTOR,
	SCREENSHARE_DESCRIPTOR,
	SCREEN_SHARE_STATUS_SOURCE_RESOLUTION_DESCRIPTOR as SOURCE_DESCRIPTOR,
	SYSTEM_DEFAULT_DESCRIPTOR,
	UNNAMED_INPUT_DESCRIPTOR,
} from '@app/features/voice/utils/VoiceSharedMessageDescriptors';
import type {DesktopSource, NativeAudioAvailability} from '@app/types/electron.d';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {AppWindowIcon, GearIcon, InfoIcon, MonitorIcon, SlidersHorizontalIcon, VideoCameraIcon} from '@phosphor-icons/react';
import {observer} from 'mobx-react-lite';
import {
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';

export type {ScreenSharePickerTab} from '@app/features/voice/components/modals/screen_share_picker_modal/shared';

const FAILED_TO_LOAD_SHAREABLE_SOURCES_DESCRIPTOR = msg({
	message: 'Failed to load shareable sources.',
	comment: 'Error text shown in the screen-share picker when the list of shareable windows/displays fails to load.',
});
const NO_APPLICATION_WINDOWS_FOUND_DESCRIPTOR = msg({
	message: 'No application windows found',
});
const OPEN_AN_APPLICATION_WINDOW_THEN_TRY_AGAIN_DESCRIPTOR = msg({
	message: 'Open an application window, then try again.',
});
const NO_DISPLAYS_FOUND_DESCRIPTOR = msg({
	message: 'No displays found',
});
const CONNECT_A_DISPLAY_THEN_TRY_AGAIN_DESCRIPTOR = msg({
	message: 'Connect a display, then try again.',
});
const THIS_PICKER_IS_ONLY_AVAILABLE_IN_THE_DESKTOP_DESCRIPTOR = msg({
	message: 'This picker is only available in the desktop app.',
	comment:
		'Empty state in the screen-share picker shown to web users. Explains that this advanced picker requires the desktop app.',
});
const APP_WINDOW_DESCRIPTOR = msg({
	message: 'App window',
	comment:
		'Fallback label for an app window card in the screen-share picker when the OS does not give us a window title.',
});
const DISPLAY_DESCRIPTOR = msg({
	message: 'Display',
	context: 'display-screen',
	comment:
		'Fallback label for a display / monitor card in the screen-share picker when the OS does not give us a display name.',
});
const DEFAULT_CAMERA_DESCRIPTOR = msg({
	message: 'Default camera',
	comment: 'Fallback label for the system default camera in the screen-share devices tab.',
});
const CAMERA_PREVIEW_PERMISSION_TITLE_DESCRIPTOR = msg({
	message: 'Camera access is needed for device previews',
	comment: 'Title shown in the screen-share Devices tab before camera preview permission is granted.',
});
const CAMERA_PREVIEW_PERMISSION_IDLE_DESCRIPTOR = msg({
	message: 'Enable camera access to preview cameras and capture devices before choosing one to stream.',
	comment: 'Description shown before the user explicitly requests camera preview permission.',
});
const CAMERA_PREVIEW_PERMISSION_BLOCKED_DESCRIPTOR = msg({
	message: 'Camera access was not granted. Update camera permissions, then try again.',
	comment: 'Description shown after camera preview permission is denied or unavailable.',
});
const ENABLE_CAMERA_PREVIEWS_DESCRIPTOR = msg({
	message: 'Enable previews',
	comment: 'Button that explicitly requests camera permission for device previews.',
});
const CAMERA_PREVIEW_RELEASE_BUSY_DESCRIPTOR = msg({
	message: 'The camera preview is still stopping. Try streaming again in a moment.',
	comment: 'Status shown when a device preview has not released the camera before the bounded handoff deadline.',
});
const SCREEN_SHARE_AUDIO_UNAVAILABLE_TITLE_DESCRIPTOR = msg({
	message: "Screen share audio couldn't start",
	comment: 'Error modal title shown when the selected native screen-share audio route cannot start safely.',
});
const SCREEN_SHARE_AUDIO_UNAVAILABLE_BODY_DESCRIPTOR = msg({
	message: 'Turn off audio sharing for this source or try again in a moment.',
	comment: 'Error modal body shown after a native screen-share audio route fails to start.',
});
const APPS_DESCRIPTOR = msg({
	message: 'Applications',
	comment: 'Tab label in the screen-share picker. Lists shareable app windows.',
});
const DISPLAYS_DESCRIPTOR = msg({
	message: 'Entire screen',
	comment: 'Tab label in the screen-share picker. Lists shareable monitors / displays.',
});
const CAMERA_TAB_DESCRIPTOR = msg({
	message: 'Camera',
	comment: 'Tab label in the screen-share picker. Lists cameras; camera start/stop lives only here.',
});
const STUDIO_TAB_DESCRIPTOR = msg({
	message: 'Studio',
	comment: 'Tab label in the screen-share picker. Region and audio share.',
});
const START_CAMERA_DESCRIPTOR = msg({
	message: 'Start camera',
	comment: 'Footer action in the screen-share picker camera tab that starts the selected camera.',
});
const STOP_CAMERA_DESCRIPTOR = msg({
	message: 'Stop camera',
	comment: 'Footer action in the screen-share picker camera tab that stops the camera.',
});
const SHARE_SCREEN_DESCRIPTOR = msg({
	message: 'Share screen',
	comment: 'Hover action on an application or display card that starts sharing that source.',
});
const SELECT_DEVICE_DESCRIPTOR = msg({
	message: 'Select',
	comment: 'Hover action on a device card that selects the device without starting the stream.',
});
const STREAM_DESCRIPTOR = msg({
	message: 'Stream',
	comment: 'Primary footer action that starts streaming the selected capture device.',
});
const OPEN_BROWSER_PICKER_DESCRIPTOR = msg({
	message: 'Open browser picker',
	comment:
		"Primary button in the screen-share picker on web. Hands off to the browser's native getDisplayMedia picker.",
});
const OPEN_SYSTEM_PICKER_DESCRIPTOR = msg({
	message: 'Open system picker',
	comment: 'Primary button in the screen-share picker on Linux/Wayland. Hands off to the OS xdg-desktop-portal picker.',
});
const CHANGE_STREAM_SOURCE_DESCRIPTOR = msg({
	message: 'Change stream source',
	comment: 'Modal title for the screen-share picker when switching an ongoing stream to a new source.',
});
const CHOOSE_SOMETHING_TO_SHARE_DESCRIPTOR = msg({
	message: 'Choose something to share',
	comment: 'Modal title for the screen-share picker when starting a new screen share.',
});
const STREAM_SETTINGS_DESCRIPTOR = msg({
	message: 'Stream settings',
	comment: 'Toolbar / menu button label in the screen-share picker. Opens the stream quality settings popover.',
});

const SMOOTHER_VIDEO_DESCRIPTOR = msg({
	message: 'Smoother video',
	comment: 'Footer summary description for the gaming screen-share quality preset.',
});
const CLEARER_TEXT_DESCRIPTOR = msg({
	message: 'Clearer text',
	comment: 'Footer summary description for the text-focused screen-share quality preset.',
});

const FPS_DESCRIPTOR = msg({
	message: '{fps} FPS',
	comment:
		'Footer summary frame-rate label in the screen share picker. {fps} is the integer frame rate. FPS is a technical token.',
});
const DEVICE_AUDIO_MUTED_DESCRIPTOR = msg({
	message: 'Audio muted',
	comment: 'Footer summary status shown when capture-device audio is disabled.',
});

const SCREEN_SHARE_PREVIEWS_ENABLED_DESCRIPTOR = msg({
	message: 'Screen share previews are enabled.',
	comment: 'Compact footer status in the screen-share picker when preview frame uploads are enabled.',
});
const SCREEN_SHARE_PREVIEWS_DISABLED_DESCRIPTOR = msg({
	message: 'Screen share previews are disabled.',
	comment: 'Compact footer status in the screen-share picker when preview frame uploads are disabled.',
});
const DISABLE_SCREEN_SHARE_PREVIEWS_DESCRIPTOR = msg({
	message: 'Disable',
	comment: 'Short footer action in the screen-share picker that disables screen-share preview frame uploads.',
});
const SCREEN_SHARE_PREVIEW_INFO_LABEL_DESCRIPTOR = msg({
	message: 'Learn about screen share previews',
	comment: 'Accessible label for the screen-share picker footer info button.',
});
const SCREEN_SHARE_PREVIEW_INFO_TITLE_DESCRIPTOR = msg({
	message: 'Screen share previews',
	comment: 'Title of an informational modal explaining screen-share preview frame uploads.',
});
const SCREEN_SHARE_PREVIEW_INFO_BODY_GUILD_DESCRIPTOR = msg({
	message:
		'When previews are enabled, {productName} uploads occasional JPEG frames from your screen share so people with permission to connect to this voice channel can see a thumbnail before they watch.',
	comment:
		'Explanation of screen-share preview uploads in a guild voice channel. productName is the app name; JPEG is an image format name.',
});
const SCREEN_SHARE_PREVIEW_INFO_BODY_GROUP_DM_DESCRIPTOR = msg({
	message:
		'When previews are enabled, {productName} uploads occasional JPEG frames from your screen share so other people in this group DM can see a thumbnail before they watch.',
	comment:
		'Explanation of screen-share preview uploads in a group DM call. productName is the app name; JPEG is an image format name.',
});
const SCREEN_SHARE_PREVIEW_INFO_BODY_DM_DESCRIPTOR = msg({
	message:
		'When previews are enabled, {productName} uploads occasional JPEG frames from your screen share so the other person in this DM can see a thumbnail before they watch.',
	comment:
		'Explanation of screen-share preview uploads in a one-to-one DM call. productName is the app name; JPEG is an image format name.',
});
const SCREEN_SHARE_PREVIEW_PRIVACY_BODY_GUILD_DESCRIPTOR = msg({
	message:
		'Preview images are stored by {productName} temporarily for delivery and are not end-to-end encrypted. People still need permission to connect, but they do not need to be actively watching your stream.',
	comment:
		'Privacy explanation for screen-share previews in a guild voice channel. productName is the app name. Refers to preview thumbnail images generated from a screen share.',
});
const SCREEN_SHARE_PREVIEW_PRIVACY_BODY_GROUP_DM_DESCRIPTOR = msg({
	message:
		'Preview images are stored by {productName} temporarily for delivery and are not end-to-end encrypted. People in this group DM do not need to be actively watching your stream to see the thumbnail.',
	comment:
		'Privacy explanation for screen-share previews in a group DM call. productName is the app name. Refers to preview thumbnail images generated from a screen share.',
});
const SCREEN_SHARE_PREVIEW_PRIVACY_BODY_DM_DESCRIPTOR = msg({
	message:
		'Preview images are stored by {productName} temporarily for delivery and are not end-to-end encrypted. Disable previews if you do not want screen-share frames uploaded for thumbnails.',
	comment:
		'Privacy explanation for screen-share previews in a one-to-one DM call. productName is the app name. Refers to preview thumbnail images generated from a screen share.',
});
const SCREEN_SHARE_PREVIEW_DISABLE_BODY_DESCRIPTOR = msg({
	message:
		'Disabling previews stops future preview uploads. Existing preview images may remain visible until the stream ends or the preview refreshes.',
	comment:
		'Explains what happens after disabling screen-share preview uploads. Refers to already-uploaded preview thumbnails.',
});
const SCREEN_SHARE_PREVIEW_TOGGLE_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Upload preview frames for screen shares.',
	comment: 'Description for the screen-share preview toggle in the informational modal.',
});

const SCREEN_SHARE_PICKER_PRELOAD_CACHE_MS = 1500;
let screenSharePickerPreloadCache: {
	expiresAt: number;
	promise: Promise<ScreenSharePickerPreload>;
} | null = null;

async function loadScreenSharePickerPreload(): Promise<ScreenSharePickerPreload> {
	const displayShareEnvironment = await getDisplayShareEnvironment();
	if (displayShareEnvironment === 'desktop-wayland') {
		return {desktopSources: [], displayShareEnvironment};
	}
	if (usesNativeDisplaySharePicker(displayShareEnvironment)) {
		return {desktopSources: [], displayShareEnvironment};
	}
	if (shouldCheckDesktopSourceScreenRecordingPermission(displayShareEnvironment)) {
		let screenRecordingPermission: NativePermissionResult;
		try {
			screenRecordingPermission = await readScreenSharePickerScreenRecordingPermission('preload');
		} catch {
			return {desktopSources: [], desktopSourcesError: true, displayShareEnvironment};
		}
		if (!screenRecordingPermissionAllowsPickerSources(screenRecordingPermission)) {
			return {desktopSources: [], desktopSourcesSkippedForPermission: true, displayShareEnvironment};
		}
	}
	if (!getElectronAPI()) {
		return {desktopSources: [], displayShareEnvironment};
	}
	try {
		const desktopSources = await loadScreenShareDesktopSources();
		return {desktopSources, displayShareEnvironment};
	} catch (error) {
		logger.error('Failed to preload desktop screen share sources', {error});
		return {desktopSources: [], desktopSourcesError: true, displayShareEnvironment};
	}
}

export async function preloadScreenSharePickerSources(): Promise<ScreenSharePickerPreload> {
	const now = Date.now();
	if (screenSharePickerPreloadCache && screenSharePickerPreloadCache.expiresAt > now) {
		return screenSharePickerPreloadCache.promise;
	}
	const promise = loadScreenSharePickerPreload();
	screenSharePickerPreloadCache = {
		expiresAt: now + SCREEN_SHARE_PICKER_PRELOAD_CACHE_MS,
		promise,
	};
	void promise.catch(() => {
		if (screenSharePickerPreloadCache?.promise === promise) {
			screenSharePickerPreloadCache = null;
		}
	});
	return promise;
}

export async function openScreenSharePickerModal(options: {initialTab?: ScreenSharePickerTab} = {}): Promise<void> {
	if (!getElectronAPI()) {
		ModalCommands.push(
			ModalCommands.modal(() => (
				<WebStreamSetupModal data-flx="voice.screen-share-picker-modal.open-screen-share-picker-modal.web-stream-setup-modal" />
			)),
		);
		return;
	}
	ModalCommands.push(
		ModalCommands.modal(() => (
			<ScreenSharePickerModalPreloader
				initialTab={options.initialTab}
				data-flx="voice.screen-share-picker-modal.open-screen-share-picker-modal.preloader"
			/>
		)),
	);
}

export async function openScreenShareSourceSwitcherModal(
	options: {initialTab?: ScreenSharePickerTab} = {},
): Promise<void> {
	if (!getElectronAPI()) {
		await switchConfiguredDisplayScreenShare(null);
		return;
	}
	ModalCommands.push(
		ModalCommands.modal(() => (
			<ScreenSharePickerModalPreloader
				initialTab={options.initialTab}
				mode="switch"
				data-flx="voice.screen-share-picker-modal.open-screen-share-source-switcher-modal.preloader"
			/>
		)),
	);
}

type ScreenSharePickerMode = 'start' | 'switch';
type ScreenSharePreviewCallContext = 'guild' | 'group_dm' | 'dm';

function getScreenSharePreviewCallContext(channelId: string | null): ScreenSharePreviewCallContext {
	const channel = channelId ? Channels.getChannel(channelId) : undefined;
	if (channel?.isDM()) return 'dm';
	if (channel?.isGroupDM()) return 'group_dm';
	return 'guild';
}

function getScreenSharePreviewInfoBodyDescriptor(context: ScreenSharePreviewCallContext) {
	if (context === 'dm') return SCREEN_SHARE_PREVIEW_INFO_BODY_DM_DESCRIPTOR;
	if (context === 'group_dm') return SCREEN_SHARE_PREVIEW_INFO_BODY_GROUP_DM_DESCRIPTOR;
	return SCREEN_SHARE_PREVIEW_INFO_BODY_GUILD_DESCRIPTOR;
}

function getScreenSharePreviewPrivacyBodyDescriptor(context: ScreenSharePreviewCallContext) {
	if (context === 'dm') return SCREEN_SHARE_PREVIEW_PRIVACY_BODY_DM_DESCRIPTOR;
	if (context === 'group_dm') return SCREEN_SHARE_PREVIEW_PRIVACY_BODY_GROUP_DM_DESCRIPTOR;
	return SCREEN_SHARE_PREVIEW_PRIVACY_BODY_GUILD_DESCRIPTOR;
}

interface StudioShareProfile {
	revision?: number;
	settings?: Record<string, unknown>;
	[key: string]: unknown;
}

interface ScreenRegionSelectResult {
	ok: boolean;
	cancelled?: boolean;
	error?: string;
	selection?: {
		displayId: string;
		scaleFactor: number;
		native: {x: number; y: number; width: number; height: number};
		normalized: {x: number; y: number; width: number; height: number};
	};
}

function getStudioShareApi(): {
	getProfile: () => Promise<unknown>;
	saveProfile: (profile: unknown) => Promise<unknown>;
	updateProfile?: (patch: unknown) => Promise<unknown>;
	selectScreenRegion?: () => Promise<ScreenRegionSelectResult>;
} | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Record<string, unknown>}).fluxerStudio;
		if (api && typeof api.getProfile === 'function' && typeof api.saveProfile === 'function') {
			return api as {
				getProfile: () => Promise<unknown>;
				saveProfile: (profile: unknown) => Promise<unknown>;
				updateProfile?: (patch: unknown) => Promise<unknown>;
				selectScreenRegion?: () => Promise<ScreenRegionSelectResult>;
			};
		}
	} catch {
		// Bridge access must never break the picker.
	}
	return null;
}

async function loadStudioShareProfile(): Promise<StudioShareProfile | null> {
	const api = getStudioShareApi();
	if (!api) return null;
	const raw = await api.getProfile();
	const profile = (raw as {profile?: unknown} | null)?.profile ?? raw;
	return profile != null && typeof profile === 'object' ? (profile as StudioShareProfile) : null;
}

/**
 * Legacy migration: the studio app-audio OFF used to be a stored
 * veto (settings.screenShareAppAudio). Main now surfaces it once
 * as a runtime hint; fold OFF into the single source (standard
 * settings) so removing the veto does not re-enable audio, then
 * consume the hint so it can never veto again after the user
 * re-enables app audio in standard settings.
 */
async function consumeLegacyScreenShareAppAudio(): Promise<void> {
	const api = getStudioShareApi();
	if (!api) return;
	const raw = await api.getProfile();
	const hint = (raw as {legacyScreenShareAppAudio?: unknown} | null)?.legacyScreenShareAppAudio;
	if (typeof hint !== 'boolean') return;
	if (hint === false && VoiceSettings.getShareAppAudio()) {
		VoiceSettingsCommands.update({shareAppAudio: false, muteStreamAudio: true});
	}
	if (typeof api.updateProfile === 'function') {
		await api.updateProfile({legacyScreenShareAppAudio: null});
	}
}

async function patchStudioShareProfile(patch: (profile: StudioShareProfile) => void): Promise<boolean> {
	const api = getStudioShareApi();
	if (!api) return false;
	const profile = await loadStudioShareProfile();
	if (!profile) return false;
	const next = structuredClone(profile);
	next.settings = next.settings != null && typeof next.settings === 'object' ? next.settings : {};
	patch(next);
	// Partial update: the picker must not revert mixer/settings edits
	// made since it loaded the profile.
	const result = await saveProfilePatch(api, profile, next, {source: 'picker'});
	return result == null || result.ok;
}

const REGION_FLAG_RESTORE_FAILED_MESSAGE =
	'範囲共有フラグを復旧できませんでした。次の通常共有が範囲で切り取られたり、音声共有が有効なままになったりする可能性があります。設定で範囲共有と音声共有を確認してください。';

function getPickerShareContext(tab: ScreenSharePickerTab): ScreenShareContext {
	if (tab === 'devices') return 'device';
	if (tab === 'apps') return 'app';
	return 'display';
}

function clampScreenSharePickerTab(tab: ScreenSharePickerTab | undefined): ScreenSharePickerTab {
	if (tab === 'devices' && !supportsDeviceScreenShare()) return 'apps';
	if (tab === 'studio' && getStudioShareApi() == null) return 'apps';
	return tab ?? 'apps';
}

interface ScreenSharePickerTabState {
	activeTab: ScreenSharePickerTab;
	devicePreviewsEnabled: boolean;
	devicePreviewPermissionStatus: DevicePreviewPermissionStatus;
	handleExplicitActiveTabChange: (tab: ScreenSharePickerTab) => void;
	requestDevicePreviewPermission: () => void;
}

type DevicePreviewPermissionStatus = 'idle' | 'requesting' | 'granted' | 'blocked';

function useScreenSharePickerTabState(initialTab: ScreenSharePickerTab | undefined): ScreenSharePickerTabState {
	const [activeTab, setActiveTab] = useState<ScreenSharePickerTab>(() => clampScreenSharePickerTab(initialTab));
	const [devicePreviewPermissionStatus, setDevicePreviewPermissionStatus] =
		useState<DevicePreviewPermissionStatus>('idle');
	const cameraPermissionAutoRequestStartedRef = useRef(false);
	const cameraPermissionRequestInFlightRef = useRef(false);
	const cameraPermissionRequestIdRef = useRef(0);
	useEffect(
		() => () => {
			cameraPermissionRequestIdRef.current += 1;
		},
		[],
	);
	const requestDevicePreviewPermission = useCallback(() => {
		if (cameraPermissionRequestInFlightRef.current) return;
		cameraPermissionRequestInFlightRef.current = true;
		setDevicePreviewPermissionStatus('requesting');
		const requestId = ++cameraPermissionRequestIdRef.current;
		void VoiceDevicePermissionState.requestPermissionFor('video')
			.then((granted) => {
				if (requestId !== cameraPermissionRequestIdRef.current) return;
				setDevicePreviewPermissionStatus(granted ? 'granted' : 'blocked');
			})
			.finally(() => {
				if (requestId === cameraPermissionRequestIdRef.current) {
					cameraPermissionRequestInFlightRef.current = false;
				}
			});
	}, []);
	useEffect(() => {
		if (initialTab !== 'devices' || activeTab !== 'devices') return;
		if (cameraPermissionAutoRequestStartedRef.current) return;
		cameraPermissionAutoRequestStartedRef.current = true;
		requestDevicePreviewPermission();
	}, [activeTab, initialTab, requestDevicePreviewPermission]);
	const handleExplicitActiveTabChange = useCallback(
		(tab: ScreenSharePickerTab) => {
			setActiveTab(tab);
			if (tab !== 'devices' || cameraPermissionAutoRequestStartedRef.current) return;
			cameraPermissionAutoRequestStartedRef.current = true;
			requestDevicePreviewPermission();
		},
		[requestDevicePreviewPermission],
	);
	return {
		activeTab,
		devicePreviewsEnabled: devicePreviewPermissionStatus === 'granted',
		devicePreviewPermissionStatus,
		handleExplicitActiveTabChange,
		requestDevicePreviewPermission,
	};
}

function getStreamSummaryResolutionLabel(resolution: ScreenshareResolution, sourceLabel: string): string {
	const offered = offeredScreenShareResolution(resolution);
	if (offered === 'low_480p') return '480p';
	if (offered === 'medium') return '720p';
	if (offered === 'high') return '1080p';
	if (offered === 'ultra') return '1440p';
	return sourceLabel;
}

interface ScreenSharePickerModalFrameProps {
	activeTab: ScreenSharePickerTab;
	children: ReactNode;
	dataFlxPrefix: string;
	mode: ScreenSharePickerMode;
	onActiveTabChange: (tab: ScreenSharePickerTab) => void;
}

function ScreenSharePickerModalFrame({
	activeTab,
	children,
	dataFlxPrefix,
	mode,
	onActiveTabChange,
}: ScreenSharePickerModalFrameProps) {
	const {i18n} = useLingui();
	const tabs = useMemo<Array<TabItem<ScreenSharePickerTab>>>(() => {
		const items: Array<TabItem<ScreenSharePickerTab>> = [
			{
				key: 'apps',
				label: (
					<span className={styles.tabLabel} data-flx="voice.screen-share-picker-modal.tabs.tab-label">
						<AppWindowIcon
							className={styles.tabIcon}
							weight="bold"
							data-flx="voice.screen-share-picker-modal.tabs.tab-icon"
						/>
						{i18n._(APPS_DESCRIPTOR)}
					</span>
				),
			},
			{
				key: 'displays',
				label: (
					<span className={styles.tabLabel} data-flx="voice.screen-share-picker-modal.tabs.tab-label--2">
						<MonitorIcon
							className={styles.tabIcon}
							weight="bold"
							data-flx="voice.screen-share-picker-modal.tabs.tab-icon--2"
						/>
						{i18n._(DISPLAYS_DESCRIPTOR)}
					</span>
				),
			},
		];
		if (supportsDeviceScreenShare()) {
			items.push({
				key: 'devices',
				label: (
					<span className={styles.tabLabel} data-flx="voice.screen-share-picker-modal.tabs.tab-label--3">
						<VideoCameraIcon
							className={styles.tabIcon}
							weight="fill"
							data-flx="voice.screen-share-picker-modal.tabs.tab-icon--3"
						/>
						{i18n._(CAMERA_TAB_DESCRIPTOR)}
					</span>
				),
			});
		}
		if (getStudioShareApi() != null) {
			items.push({
				key: 'studio',
				label: (
					<span className={styles.tabLabel} data-flx="voice.screen-share-picker-modal.tabs.tab-label--4">
						<SlidersHorizontalIcon
							className={styles.tabIcon}
							weight="bold"
							data-flx="voice.screen-share-picker-modal.tabs.tab-icon--4"
						/>
						{i18n._(STUDIO_TAB_DESCRIPTOR)}
					</span>
				),
			});
		}
		return items;
	}, [i18n.locale]);
	return (
		<Modal.Root
			size="large"
			centered
			onClose={ModalCommands.pop}
			className={styles.root}
			data-flx={`${dataFlxPrefix}.root`}
		>
			<Modal.ScreenReaderLabel
				text={
					mode === 'switch' ? i18n._(CHANGE_STREAM_SOURCE_DESCRIPTOR) : i18n._(CHOOSE_SOMETHING_TO_SHARE_DESCRIPTOR)
				}
				data-flx={`${dataFlxPrefix}.modal-screen-reader-label`}
			/>
			<div className={styles.topBar} data-flx={`${dataFlxPrefix}.top-bar`}>
				<Tabs
					tabs={tabs}
					activeTab={activeTab}
					onTabChange={onActiveTabChange}
					className={styles.tabs}
					data-flx={`${dataFlxPrefix}.tabs`}
				/>
			</div>
			{children}
		</Modal.Root>
	);
}

const ScreenSharePreviewInfoModal = observer(() => {
	const {i18n} = useLingui();
	const voiceModel = useVoiceEngineV2Model();
	const callContext = getScreenSharePreviewCallContext(
		selectVoiceEngineV2AppConnection(voiceModel).channelId ?? VoiceRuntime.channelId,
	);
	const previewsEnabled = !PrivacyPreferences.getDisableStreamPreviews();
	const handlePreviewToggle = useCallback((enabled: boolean) => {
		PrivacyPreferences.setDisableStreamPreviews(!enabled);
	}, []);
	return (
		<Modal.Root
			size="small"
			centered
			onClose={ModalCommands.pop}
			data-flx="voice.screen-share-picker-modal.preview-info-modal.root"
		>
			<Modal.Header
				title={i18n._(SCREEN_SHARE_PREVIEW_INFO_TITLE_DESCRIPTOR)}
				data-flx="voice.screen-share-picker-modal.preview-info-modal.header"
			/>
			<Modal.Content data-flx="voice.screen-share-picker-modal.preview-info-modal.content">
				<Modal.ContentLayout
					className={styles.previewInfoContent}
					data-flx="voice.screen-share-picker-modal.preview-info-modal.content-layout"
				>
					<Modal.Description data-flx="voice.screen-share-picker-modal.preview-info-modal.description">
						{i18n._(getScreenSharePreviewInfoBodyDescriptor(callContext), {productName: RuntimeConfig.productName})}
					</Modal.Description>
					<p className={styles.previewInfoParagraph} data-flx="voice.screen-share-picker-modal.preview-info-modal.e2ee">
						{i18n._(getScreenSharePreviewPrivacyBodyDescriptor(callContext), {productName: RuntimeConfig.productName})}
					</p>
					<p
						className={styles.previewInfoParagraph}
						data-flx="voice.screen-share-picker-modal.preview-info-modal.disable"
					>
						{i18n._(SCREEN_SHARE_PREVIEW_DISABLE_BODY_DESCRIPTOR)}
					</p>
					<Switch
						className={styles.previewInfoSwitch}
						label={i18n._(SCREEN_SHARE_PREVIEW_INFO_TITLE_DESCRIPTOR)}
						description={i18n._(SCREEN_SHARE_PREVIEW_TOGGLE_DESCRIPTION_DESCRIPTOR)}
						value={previewsEnabled}
						onChange={handlePreviewToggle}
						data-flx="voice.screen-share-picker-modal.preview-info-modal.switch"
					/>
				</Modal.ContentLayout>
			</Modal.Content>
		</Modal.Root>
	);
});

export function openScreenSharePreviewPrivacyModal(): void {
	ModalCommands.push(
		ModalCommands.modal(() => (
			<ScreenSharePreviewInfoModal data-flx="voice.screen-share-picker-modal.open-preview-privacy-modal.screen-share-preview-info-modal" />
		)),
	);
}

const ScreenSharePreviewFooterNotice = observer(() => {
	const {i18n} = useLingui();
	const previewsEnabled = !PrivacyPreferences.getDisableStreamPreviews();
	const openInfoModal = useCallback(openScreenSharePreviewPrivacyModal, []);
	const handleDisable = useCallback(() => {
		PrivacyPreferences.setDisableStreamPreviews(true);
	}, []);
	return (
		<div className={styles.previewNotice} data-flx="voice.screen-share-picker-modal.preview-footer-notice">
			<span className={styles.previewNoticeText} data-flx="voice.screen-share-picker-modal.preview-footer-notice.text">
				{i18n._(previewsEnabled ? SCREEN_SHARE_PREVIEWS_ENABLED_DESCRIPTOR : SCREEN_SHARE_PREVIEWS_DISABLED_DESCRIPTOR)}
			</span>
			{previewsEnabled && (
				<Button
					variant="secondary"
					small
					compact
					onClick={handleDisable}
					data-flx="voice.screen-share-picker-modal.preview-footer-notice.button.disable"
				>
					{i18n._(DISABLE_SCREEN_SHARE_PREVIEWS_DESCRIPTOR)}
				</Button>
			)}
			<Button
				variant="secondary"
				square
				small
				compact
				className={styles.previewNoticeInfoButton}
				icon={
					<InfoIcon
						size={16}
						weight="bold"
						data-flx="voice.screen-share-picker-modal.preview-footer-notice.info-icon"
					/>
				}
				aria-label={i18n._(SCREEN_SHARE_PREVIEW_INFO_LABEL_DESCRIPTOR)}
				onClick={openInfoModal}
				data-flx="voice.screen-share-picker-modal.preview-footer-notice.button.info"
			/>
		</div>
	);
});

interface DevicePreviewPermissionStateProps {
	status: DevicePreviewPermissionStatus;
	onRequestPermission: () => void;
}

const DevicePreviewPermissionState = ({status, onRequestPermission}: DevicePreviewPermissionStateProps) => {
	const {i18n} = useLingui();
	const blocked = status === 'blocked';
	return (
		<div className={styles.state} data-flx="voice.screen-share-picker-modal.device-preview-permission-state">
			<VideoCameraIcon
				className={styles.stateIcon}
				weight="fill"
				aria-hidden={true}
				data-flx="voice.screen-share-picker-modal.device-preview-permission-state.state-icon"
			/>
			<div
				className={styles.stateHeading}
				data-flx="voice.screen-share-picker-modal.device-preview-permission-state.state-heading"
			>
				{i18n._(CAMERA_PREVIEW_PERMISSION_TITLE_DESCRIPTOR)}
			</div>
			<div
				className={styles.stateTitle}
				data-flx="voice.screen-share-picker-modal.device-preview-permission-state.state-title"
			>
				{i18n._(blocked ? CAMERA_PREVIEW_PERMISSION_BLOCKED_DESCRIPTOR : CAMERA_PREVIEW_PERMISSION_IDLE_DESCRIPTOR)}
			</div>
			{status === 'requesting' ? (
				<Spinner data-flx="voice.screen-share-picker-modal.device-preview-permission-state.spinner" />
			) : (
				<div
					className={styles.stateActions}
					data-flx="voice.screen-share-picker-modal.device-preview-permission-state.state-actions"
				>
					<Button
						variant="primary"
						onClick={onRequestPermission}
						data-flx="voice.screen-share-picker-modal.device-preview-permission-state.request"
					>
						{i18n._(blocked ? TRY_AGAIN_DESCRIPTOR : ENABLE_CAMERA_PREVIEWS_DESCRIPTOR)}
					</Button>
					{blocked && (
						<Button
							variant="secondary"
							onClick={() => handleMediaPermissionBlocked('camera')}
							data-flx="voice.screen-share-picker-modal.device-preview-permission-state.settings"
						>
							{i18n._(OPEN_SETTINGS_DESCRIPTOR)}
						</Button>
					)}
				</div>
			)}
		</div>
	);
};

const ScreenSharePickerModalPreloader = observer(
	({initialTab, mode = 'start'}: {initialTab?: ScreenSharePickerTab; mode?: ScreenSharePickerMode}) => {
		const {i18n} = useLingui();
		const {
			activeTab,
			devicePreviewsEnabled,
			devicePreviewPermissionStatus,
			handleExplicitActiveTabChange,
			requestDevicePreviewPermission,
		} = useScreenSharePickerTabState(initialTab);
		const [preload, setPreload] = useState<ScreenSharePickerPreload | null>(null);
		const [loadError, setLoadError] = useState<string | null>(null);
		const loadPreload = useCallback(async () => {
			setLoadError(null);
			try {
				const nextPreload = await preloadScreenSharePickerSources();
				setPreload(nextPreload);
			} catch (error) {
				logger.error('Failed to preload screen share picker sources', {error});
				setLoadError(i18n._(FAILED_TO_LOAD_SHAREABLE_SOURCES_DESCRIPTOR));
			}
		}, [i18n]);
		useEffect(() => {
			void loadPreload();
		}, [loadPreload]);
		let content: ReactNode;
		if (preload) {
			content = (
				<ScreenSharePickerModalLoadedContent
					activeTab={activeTab}
					devicePreviewsEnabled={devicePreviewsEnabled}
					devicePreviewPermissionStatus={devicePreviewPermissionStatus}
					displayShareEnvironment={preload.displayShareEnvironment}
					initialDesktopSources={preload.desktopSources}
					initialDesktopSourcesError={preload.desktopSourcesError}
					initialDesktopSourcesSkippedForPermission={preload.desktopSourcesSkippedForPermission}
					mode={mode}
					onRequestDevicePreviewPermission={requestDevicePreviewPermission}
					data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-preloader.screen-share-picker-modal-loaded-content"
				/>
			);
		} else {
			let loadState: ReactNode;
			if (loadError) {
				loadState = (
					<div className={styles.state} data-flx="voice.screen-share-picker-modal.preloader.state">
						<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.preloader.state-title">
							{loadError}
						</div>
						<Button
							variant="secondary"
							onClick={() => void loadPreload()}
							data-flx="voice.screen-share-picker-modal.preloader.button.retry"
						>
							{i18n._(TRY_AGAIN_DESCRIPTOR)}
						</Button>
					</div>
				);
			} else {
				loadState = (
					<div className={styles.loadingState} data-flx="voice.screen-share-picker-modal.preloader.loading-state">
						<Spinner size="large" data-flx="voice.screen-share-picker-modal.preloader.spinner" />
					</div>
				);
			}
			content = (
				<>
					<Modal.Content
						padding="none"
						className={styles.content}
						showTrack={false}
						data-flx="voice.screen-share-picker-modal.preloader.content"
					>
						{loadState}
					</Modal.Content>
					<Modal.Footer className={styles.footer} data-flx="voice.screen-share-picker-modal.preloader.footer">
						<div className={styles.footerStart} data-flx="voice.screen-share-picker-modal.preloader.footer-start">
							<ScreenSharePreviewFooterNotice data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-preloader.screen-share-preview-footer-notice" />
						</div>
						<Button
							variant="secondary"
							onClick={() => ModalCommands.pop()}
							data-flx="voice.screen-share-picker-modal.preloader.button.pop"
						>
							{i18n._(CANCEL_DESCRIPTOR)}
						</Button>
					</Modal.Footer>
				</>
			);
		}
		return (
			<ScreenSharePickerModalFrame
				activeTab={activeTab}
				dataFlxPrefix="voice.screen-share-picker-modal.preloader"
				mode={mode}
				onActiveTabChange={handleExplicitActiveTabChange}
				data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-preloader.screen-share-picker-modal-frame"
			>
				{content}
			</ScreenSharePickerModalFrame>
		);
	},
);

interface ScreenSharePickerModalLoadedContentProps extends ScreenSharePickerModalProps {
	activeTab: ScreenSharePickerTab;
	devicePreviewsEnabled: boolean;
	devicePreviewPermissionStatus: DevicePreviewPermissionStatus;
	onRequestDevicePreviewPermission: () => void;
}

const ScreenSharePickerModalLoadedContent = observer(
	({
		initialDesktopSources,
		initialDesktopSourcesError,
		initialDesktopSourcesSkippedForPermission,
		displayShareEnvironment,
		activeTab,
		devicePreviewsEnabled,
		devicePreviewPermissionStatus,
		onRequestDevicePreviewPermission,
		mode = 'start',
	}: ScreenSharePickerModalLoadedContentProps) => {
		const {i18n} = useLingui();
		const {inputDevices, videoDevices} = useMediaDevices({
			autoRefresh: activeTab === 'devices',
			requestPermissions: false,
		});
		const videoQualityCaps = useVideoQualityCaps();
		const usesNativeDisplayPicker = usesNativeDisplaySharePicker(displayShareEnvironment);
		const showDesktopDownloadCta = shouldShowDesktopDownloadCta(displayShareEnvironment);
		const [desktopSources, setDesktopSources] = useState<Array<DesktopSource>>(
			() => initialDesktopSources?.map(normaliseDesktopSource) ?? [],
		);
		const [hasLoadedDesktopSources, setHasLoadedDesktopSources] = useState(
			(initialDesktopSources != null && initialDesktopSourcesSkippedForPermission !== true) || usesNativeDisplayPicker,
		);
		const [loadError, setLoadError] = useState<string | null>(() =>
			initialDesktopSourcesError ? i18n._(FAILED_TO_LOAD_SHAREABLE_SOURCES_DESCRIPTOR) : null,
		);
		const [pendingSelectionId, setPendingSelectionId] = useState<string | null>(null);
		const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
		const [deviceSelectionError, setDeviceSelectionError] = useState<string | null>(null);
		const [invalidThumbnailIds, setInvalidThumbnailIds] = useState<ReadonlySet<string>>(() => new Set());
		const [nativeAudioAvailability, setNativeAudioAvailability] = useState<NativeAudioAvailability | null>(null);
		const loadRequestIdRef = useRef(0);
		const pendingSelectionIdRef = useRef<string | null>(null);
		const pickerGridRef = useRef<PickerGridHandle>(null);
		const desktopSourcesRef = useRef(desktopSources);
		const desktopSourceRefreshInFlightRef = useRef(false);
		const thumbnailRefreshTimeoutRef = useRef<number | null>(null);
		const thumbnailRecoveryAttemptedForSourceSetRef = useRef<string | null>(null);
		useEffect(() => {
			desktopSourcesRef.current = desktopSources;
		}, [desktopSources]);
		useEffect(() => {
			let cancelled = false;
			void getNativeAudioAvailabilityCached().then((availability) => {
				if (!cancelled) setNativeAudioAvailability(availability);
			});
			return () => {
				cancelled = true;
			};
		}, []);
		useEffect(() => () => ActiveScreenShareSource.clearPendingWindowAudioScope(), []);
		const platform = getElectronAPI()?.platform;
		const displayPermission = useScreenSharePickerDisplayPermission({
			activeTab,
			displayShareEnvironment,
		});
		let captureScopeForActiveTab: 'process' | 'system' | null;
		if (activeTab === 'apps') {
			captureScopeForActiveTab = 'process';
		} else if (activeTab === 'displays') {
			captureScopeForActiveTab = 'system';
		} else if (activeTab === 'studio') {
			captureScopeForActiveTab = null;
		} else {
			captureScopeForActiveTab = null;
		}
		const showPerWindowAudioUnsupportedNotice =
			captureScopeForActiveTab != null &&
			(platform === 'win32' || platform === 'darwin' || platform === 'linux') &&
			nativeAudioAvailability != null &&
			(nativeAudioAvailability.capabilities?.[captureScopeForActiveTab] === false ||
				!nativeAudioAvailability.available);
		const loadDesktopSources = useCallback(
			async (options: {force?: boolean; silent?: boolean} = {}) => {
				if (usesNativeDisplayPicker) {
					setHasLoadedDesktopSources(true);
					setDesktopSources([]);
					setLoadError(null);
					return;
				}
				const requestId = ++loadRequestIdRef.current;
				if (!options.silent) {
					setLoadError(null);
				}
				try {
					const nextSources = await loadScreenShareDesktopSources({force: options.force});
					if (requestId !== loadRequestIdRef.current) {
						return;
					}
					if (options.silent && nextSources.length === 0 && desktopSourcesRef.current.length > 0) {
						logger.warn('Ignoring empty silent desktop source refresh while existing sources are available');
						return;
					}
					const previousSources = desktopSourcesRef.current;
					const mergedSources = mergeDesktopSources(previousSources, nextSources);
					desktopSourcesRef.current = mergedSources;
					setDesktopSources(mergedSources);
					setInvalidThumbnailIds((current) => {
						const nextInvalidIds = new Set<string>();
						for (const sourceId of current) {
							const previousSource = previousSources.find((source) => source.id === sourceId);
							const nextSource = mergedSources.find((source) => source.id === sourceId);
							if (nextSource && previousSource?.thumbnailDataUrl === nextSource.thumbnailDataUrl) {
								nextInvalidIds.add(sourceId);
							}
						}
						return nextInvalidIds;
					});
					setHasLoadedDesktopSources(true);
					setLoadError(null);
				} catch (error) {
					logger.error('Failed to load desktop sources for picker', {error});
					if (requestId !== loadRequestIdRef.current) {
						return;
					}
					setHasLoadedDesktopSources(true);
					if (desktopSourcesRef.current.length === 0) {
						setDesktopSources([]);
						setLoadError(
							getElectronAPI()
								? i18n._(FAILED_TO_LOAD_SHAREABLE_SOURCES_DESCRIPTOR)
								: i18n._(THIS_PICKER_IS_ONLY_AVAILABLE_IN_THE_DESKTOP_DESCRIPTOR),
						);
					}
				}
			},
			[usesNativeDisplayPicker, i18n],
		);
		useEffect(() => {
			if (usesNativeDisplayPicker || displayPermission.blocksDesktopSources || hasLoadedDesktopSources) {
				return;
			}
			void loadDesktopSources({silent: true});
		}, [displayPermission.blocksDesktopSources, hasLoadedDesktopSources, loadDesktopSources, usesNativeDisplayPicker]);
		useEffect(() => {
			if (usesNativeDisplayPicker || displayPermission.blocksDesktopSources || activeTab === 'devices' || activeTab === 'studio') {
				return;
			}
			let cancelled = false;
			const tick = async (): Promise<void> => {
				if (cancelled || desktopSourceRefreshInFlightRef.current) return;
				if (document.visibilityState === 'hidden' || pendingSelectionId) return;
				desktopSourceRefreshInFlightRef.current = true;
				try {
					const nextList = await loadScreenShareDesktopSourceList();
					if (cancelled) return;
					const current = desktopSourcesRef.current;
					if (desktopSourceIdentitiesMatch(current, nextList)) {
						return;
					}
					const currentIds = new Set(current.map((source) => source.id));
					const hasNewSources = nextList.some((source) => !currentIds.has(source.id));
					if (hasNewSources) {
						await loadDesktopSources({force: true, silent: true});
						return;
					}
					setDesktopSources((previous) => mergeDesktopSources(previous, nextList));
					const nextIds = new Set(nextList.map((source) => source.id));
					setInvalidThumbnailIds((previous) => {
						let changed = false;
						const next = new Set<string>();
						for (const id of previous) {
							if (nextIds.has(id)) {
								next.add(id);
							} else {
								changed = true;
							}
						}
						return changed ? next : previous;
					});
				} catch (error) {
					logger.warn('Desktop source list poll failed', {error});
				} finally {
					desktopSourceRefreshInFlightRef.current = false;
				}
			};
			const interval = window.setInterval(() => {
				void tick();
			}, DESKTOP_SOURCE_LIST_POLL_INTERVAL_MS);
			return () => {
				cancelled = true;
				window.clearInterval(interval);
			};
		}, [
			activeTab,
			displayPermission.blocksDesktopSources,
			loadDesktopSources,
			pendingSelectionId,
			usesNativeDisplayPicker,
		]);
		useEffect(
			() => () => {
				if (thumbnailRefreshTimeoutRef.current != null) {
					window.clearTimeout(thumbnailRefreshTimeoutRef.current);
				}
			},
			[],
		);
		const activeDesktopSourceThumbnailStateKey = useMemo(() => {
			if (activeTab === 'devices' || activeTab === 'studio') {
				return null;
			}
			const predicate = activeTab === 'apps' ? isWindowSource : isDisplaySource;
			return `${activeTab}:${getDesktopSourceThumbnailStateKey(desktopSources, predicate)}`;
		}, [activeTab, desktopSources]);
		const activeDesktopSourcesMissingThumbnails = useMemo(() => {
			if (activeTab === 'devices' || activeTab === 'studio') {
				return false;
			}
			const predicate = activeTab === 'apps' ? isWindowSource : isDisplaySource;
			return hasDesktopSourcesMissingThumbnails(desktopSources, predicate);
		}, [activeTab, desktopSources]);
		useEffect(() => {
			if (
				usesNativeDisplayPicker ||
				displayPermission.blocksDesktopSources ||
				activeTab === 'devices' ||
				activeTab === 'studio' ||
				!hasLoadedDesktopSources ||
				pendingSelectionId ||
				!activeDesktopSourcesMissingThumbnails ||
				!activeDesktopSourceThumbnailStateKey
			) {
				return;
			}
			if (thumbnailRecoveryAttemptedForSourceSetRef.current === activeDesktopSourceThumbnailStateKey) {
				return;
			}
			thumbnailRecoveryAttemptedForSourceSetRef.current = activeDesktopSourceThumbnailStateKey;
			logger.debug('Refreshing desktop sources because picker thumbnails are missing', {activeTab});
			void loadDesktopSources({force: true, silent: true});
		}, [
			activeDesktopSourceThumbnailStateKey,
			activeDesktopSourcesMissingThumbnails,
			activeTab,
			displayPermission.blocksDesktopSources,
			hasLoadedDesktopSources,
			loadDesktopSources,
			pendingSelectionId,
			usesNativeDisplayPicker,
		]);
		const appCards = useMemo<Array<PickerCard>>(() => {
			return desktopSources.filter(isWindowSource).map((source) => ({
				id: source.id,
				title: source.name || i18n._(APP_WINDOW_DESCRIPTOR),
				thumbnailSrc:
					!invalidThumbnailIds.has(source.id) && isUsableImageDataUrl(source.thumbnailDataUrl)
						? source.thumbnailDataUrl
						: undefined,
				badgeSrc: isUsableImageDataUrl(source.appIconDataUrl) ? source.appIconDataUrl : undefined,
				placeholderIcon: AppWindowIcon,
			}));
		}, [desktopSources, invalidThumbnailIds, i18n.locale]);
		const displayCards = useMemo<Array<PickerCard>>(() => {
			return desktopSources.filter(isDisplaySource).map((source) => ({
				id: source.id,
				title: source.name || i18n._(DISPLAY_DESCRIPTOR),
				thumbnailSrc:
					!invalidThumbnailIds.has(source.id) && isUsableImageDataUrl(source.thumbnailDataUrl)
						? source.thumbnailDataUrl
						: undefined,
				placeholderIcon: MonitorIcon,
			}));
		}, [desktopSources, invalidThumbnailIds, i18n.locale]);
		const deviceCards = useMemo<Array<PickerCard>>(() => {
			const explicitDevices = videoDevices.filter((device) => device.deviceId && device.deviceId !== 'default');
			const selectableDevices =
				explicitDevices.length > 0 ? explicitDevices : videoDevices.filter((device) => device.deviceId);
			return selectableDevices.map((device) => ({
				id: device.deviceId,
				title:
					device.label ||
					(device.deviceId === 'default' ? i18n._(DEFAULT_CAMERA_DESCRIPTOR) : formatFallbackCameraLabel(i18n)),
				placeholderIcon: VideoCameraIcon,
			}));
		}, [videoDevices, i18n.locale]);
		const tabCards = useMemo<Record<ScreenSharePickerTab, Array<PickerCard>>>(
			() => ({
				apps: appCards,
				displays: displayCards,
				devices: deviceCards,
				studio: [],
			}),
			[appCards, deviceCards, displayCards],
		);
		useEffect(() => {
			if (!selectedDeviceId) return;
			if (deviceCards.some((card) => card.id === selectedDeviceId)) return;
			setSelectedDeviceId(null);
		}, [deviceCards, selectedDeviceId]);
		const handleStartSelection = useCallback(
			async (cardId: string) => {
				if (pendingSelectionIdRef.current) return;
				pendingSelectionIdRef.current = cardId;
				setPendingSelectionId(cardId);
				setDeviceSelectionError(null);
				let resumeDevicePreviews = false;
				try {
					const selectedSource = desktopSourcesRef.current.find((source) => source.id === cardId);
					const sourceDimensions =
						selectedSource?.nativeWidth && selectedSource.nativeHeight
							? {width: selectedSource.nativeWidth, height: selectedSource.nativeHeight}
							: undefined;
					let didSelect: boolean;
					if (activeTab === 'devices') {
						resumeDevicePreviews = true;
						const previewRelease = pickerGridRef.current
							? await pickerGridRef.current.releaseDevicePreviews()
							: 'released';
						if (previewRelease === 'busy') {
							setDeviceSelectionError(i18n._(CAMERA_PREVIEW_RELEASE_BUSY_DESCRIPTOR));
							return;
						}
						didSelect =
							mode === 'switch'
								? await switchConfiguredDeviceScreenShare(cardId)
								: await startConfiguredDeviceScreenShare(cardId);
					} else {
						const selectedDisplaySourceId = usesNativeDisplayPicker ? null : cardId;
						let preferredDisplaySurface: 'window' | 'monitor' | undefined;
						if (activeTab === 'apps') {
							preferredDisplaySurface = 'window';
						} else if (activeTab === 'displays') {
							preferredDisplaySurface = 'monitor';
						}
						const isOwnWindow = selectedSource?.isOwnWindow === true;
					// Full screen/window/app share is not region capture; the
					// Studio tab is the region entry and sets the flag itself.
					const regionCleared = await patchStudioShareProfile((profile) => {
						if (profile.settings) profile.settings.screenShareRegionEnabled = false;
					}).catch(() => false);
					if (!regionCleared) {
						// Never start a possibly-cropped ordinary share.
						setDeviceSelectionError('範囲共有フラグを解除できませんでした。もう一度お試しください。');
						return;
					}
						let includeAudio: boolean | undefined;
						if (platform === 'win32' || platform === 'darwin' || platform === 'linux') {
							const captureScope = activeTab === 'apps' ? 'process' : 'system';
							const availability = nativeAudioAvailability ?? (await getNativeAudioAvailabilityCached());
							if (!availability.available || availability.capabilities?.[captureScope] === false) {
								includeAudio = false;
							}
						}
						didSelect =
							mode === 'switch'
								? await switchConfiguredDisplayScreenShare(selectedDisplaySourceId, {
										sourceDimensions,
										preferredDisplaySurface,
										isOwnWindow,
										includeAudio,
									})
								: await startConfiguredDisplayScreenShare(selectedDisplaySourceId, {
										sourceDimensions,
										preferredDisplaySurface,
										isOwnWindow,
										includeAudio,
									});
					}
					if (didSelect) {
						resumeDevicePreviews = false;
						ModalCommands.pop();
					} else {
						// A start/switch that returned without sharing is a
						// failure with a visible reason, never silence.
						setDeviceSelectionError(
							mode === 'switch'
								? '共有先を切り替えられませんでした。もう一度お試しください。'
								: '共有を開始できませんでした。もう一度お試しください。',
						);
						if (activeTab !== 'devices') {
							void loadDesktopSources({force: true, silent: true});
						}
					}
				} catch (error) {
					logger.warn('Screen share selection failed; invalidating source cache', {error, cardId});
					if (isScreenShareAudioCaptureError(error)) {
						showGenericErrorModal({
							title: () => i18n._(SCREEN_SHARE_AUDIO_UNAVAILABLE_TITLE_DESCRIPTOR),
							message: () => i18n._(SCREEN_SHARE_AUDIO_UNAVAILABLE_BODY_DESCRIPTOR),
							dataFlx: 'voice.screen-share-picker-modal.audio-capture-error-modal',
						});
					} else {
						setDeviceSelectionError(
							error instanceof Error && error.message
								? `共有を開始できませんでした: ${error.message}`
								: '共有を開始できませんでした。もう一度お試しください。',
						);
						if (activeTab !== 'devices') {
							void loadDesktopSources({force: true, silent: true});
						}
					}
				} finally {
					if (resumeDevicePreviews) pickerGridRef.current?.resumeDevicePreviews();
					pendingSelectionIdRef.current = null;
					setPendingSelectionId(null);
				}
			},
			[activeTab, i18n, loadDesktopSources, mode, nativeAudioAvailability, platform, tabCards, usesNativeDisplayPicker],
		);
		const handleCardSelect = useCallback(
			(cardId: string) => {
				if (pendingSelectionId) return;
				if (activeTab === 'devices') {
					setDeviceSelectionError(null);
					setSelectedDeviceId(cardId);
					return;
				}
				void handleStartSelection(cardId);
			},
			[activeTab, handleStartSelection, pendingSelectionId],
		);
		const handleDeviceStream = useCallback(() => {
			if (activeTab !== 'devices') return;
			if (!selectedDeviceId || pendingSelectionId) return;
			void handleStartSelection(selectedDeviceId);
		}, [activeTab, handleStartSelection, pendingSelectionId, selectedDeviceId]);
		const isCameraOn = LocalVoiceState.getSelfVideo();
		const handleCameraToggle = useCallback(async () => {
			if (pendingSelectionIdRef.current) return;
			if (!isCameraOn && !selectedDeviceId) return;
			pendingSelectionIdRef.current = 'camera';
			setPendingSelectionId('camera');
			let resumeDevicePreviews = true;
			try {
				const previewRelease = pickerGridRef.current
					? await pickerGridRef.current.releaseDevicePreviews()
					: 'released';
				if (previewRelease === 'busy') {
					setDeviceSelectionError(i18n._(CAMERA_PREVIEW_RELEASE_BUSY_DESCRIPTOR));
					return;
				}
				await MediaEngine.setCameraEnabled(!isCameraOn, {
					deviceId: selectedDeviceId && selectedDeviceId !== 'default' ? selectedDeviceId : undefined,
				});
				resumeDevicePreviews = false;
				ModalCommands.pop();
			} catch (error) {
				logger.warn('Camera toggle from share picker failed', {error});
				setDeviceSelectionError(
					isCameraOn
						? 'カメラを停止できませんでした。もう一度お試しください。'
						: 'カメラを開始できませんでした。デバイスと権限を確認してください。',
				);
			} finally {
				if (resumeDevicePreviews) pickerGridRef.current?.resumeDevicePreviews();
				pendingSelectionIdRef.current = null;
				setPendingSelectionId(null);
			}
		}, [i18n, isCameraOn, selectedDeviceId]);
		const [studioProfile, setStudioProfile] = useState<StudioShareProfile | null>(null);
		const [studioBusy, setStudioBusy] = useState(false);
		// Audio share is executed from screen share (designated
		// output, no video). Candidates enumerate only while the
		// Studio tab is open; the designation and on/off state are
		// the shared profile fields the mixer header edits.
		const audioShareOutputs = useAudioShareOutputCandidates(activeTab === 'studio');
		const audioShareContext = useAudioShareShareabilityContext(audioShareOutputs);
		const [audioShareError, setAudioShareError] = useState<string | null>(null);
	// Sender proof mode: enabled intent alone never displays
	// 共有中 (display must match the actual send reality).
	const [shareDirectState, setShareDirectState] =
		useState<StudioShareDirectState>(getStudioShareDirectState);
	useEffect(() => onStudioShareDirectChange((state) => setShareDirectState(state)), []);
		const [regionError, setRegionError] = useState<string | null>(null);
	// Region-share audio toggle (null = follow the running direct
	// share). The source itself is the shared designated output;
	// selecting an app/output in the region section arms this.
	const [regionAudioArmed, setRegionAudioArmed] = useState<boolean | null>(null);
		useEffect(() => {
			if (activeTab !== 'studio') return;
			let cancelled = false;
			void loadStudioShareProfile()
				.then(async (profile) => {
					await consumeLegacyScreenShareAppAudio().catch(() => undefined);
					if (!cancelled) setStudioProfile(profile);
				})
				.catch(() => {
					if (!cancelled) setStudioProfile(null);
				});
			return () => {
				cancelled = true;
			};
		}, [activeTab]);
		const patchStudioAndRefresh = useCallback(
			async (patch: (profile: StudioShareProfile) => void): Promise<boolean> => {
				setStudioBusy(true);
				try {
					const ok = await patchStudioShareProfile(patch);
					setStudioProfile(await withScreenShareDeadline(loadStudioShareProfile(), 15_000, 'プロファイル再読込が時間切れになりました。').catch(() => null));
					return ok;
				} catch (error) {
					logger.warn('Studio share profile patch failed', {error});
					return false;
				} finally {
					setStudioBusy(false);
				}
			},
			[],
		);
		// Audio share from screen share: designate one output and
		// start/stop sharing it with no video. This edits the same
		// profile fields as the mixer Audio toggle/selector, so the
		// mixer header follows immediately (profile-save event) and
		// vice versa. Selecting an output while running switches
		// the captured output in place; start/stop closes the
		// picker like the other share starts.
		const handleAudioShareSelect = useCallback(
			(selection: AudioShareOutputSelection | null) => {
				setAudioShareError(null);
				void patchStudioAndRefresh((profile) => {
					if (!profile.settings) return;
					// Selecting from undesignated never starts sharing
					// by itself (legacy armed enabled is cleared).
					if (
						!isAudioShareOutputShareable(
							parseAudioShareOutput(profile.settings.audioShareOutput),
							audioShareContext,
						) ||
						!isAudioShareOutputShareable(selection, audioShareContext)
					) {
						profile.settings.audioShareEnabled = false;
					}
					profile.settings.audioShareOutput = selection;
				}).then((ok) => {
					if (!ok) setAudioShareError('アウトプット指定を保存できませんでした。');
				});
			},
			[audioShareContext, patchStudioAndRefresh],
		);
		const handleRegionAudioSelect = useCallback(
			(selection: AudioShareOutputSelection | null) => {
				// Choosing a source for the region share arms its audio;
				// clearing the designation disarms it. The designation
				// itself is the shared audio-share field (no copy).
				setRegionAudioArmed(selection != null);
				handleAudioShareSelect(selection);
			},
			[handleAudioShareSelect],
		);
		const handleAudioShareToggle = useCallback(async () => {
			const settings = studioProfile?.settings ?? {};
			const designated = parseAudioShareOutput(settings.audioShareOutput);
			const designatedShareability = audioShareOutputShareability(designated, audioShareContext);
			const active = audioShareIsActive(settings, audioShareContext);
			if (!active && !designatedShareability.shareable) {
				setAudioShareError(
					designated == null
						? '共有するアウトプットを指定してください。'
						: `指定は共有できません（未指定扱い）: ${designatedShareability.reason}`,
				);
				return;
			}
			setAudioShareError(null);
			const ok = await patchStudioAndRefresh((profile) => {
				if (profile.settings) profile.settings.audioShareEnabled = !active;
			});
			if (ok) {
				ModalCommands.pop();
			} else {
				setAudioShareError(active ? '音声共有を停止できませんでした。' : '音声共有を開始できませんでした。');
			}
		}, [audioShareContext, patchStudioAndRefresh, studioProfile]);
		// Screenshot-style region share: drag a frame on the actual
	// display (overlay dims everything outside it), confirm there,
	// then start the cropped share of that display. Cancel returns
	// to this picker untouched; nothing is shared on cancel.
	// Audio: the app/output chosen in the region section rides the
	// direct designated-output share path only; the cropped
	// display capture carries no audio, so nothing doubles.
	const handleRegionDragStart = useCallback(async () => {
		if (pendingSelectionIdRef.current) return;
		const api = getStudioShareApi();
		if (typeof api?.selectScreenRegion !== 'function') {
			setRegionError('この環境ではドラッグ範囲指定を使えません。');
			return;
		}
		pendingSelectionIdRef.current = 'region';
		setPendingSelectionId('region');
		setRegionError(null);
		// Flags this attempt flips, restored on ANY failure path
		// (start returning false or throwing): a leftover region
		// flag would crop the next ordinary share, and a leftover
		// audio-share flag would share audio the user never armed.
		// Saved region geometry itself is kept.
		let restoreShareFlags: (() => Promise<boolean>) | null = null;
		try {
			// Selection deadline: main owns the overlay deadline
			// (5 min framing + load); this guard only fires if the
			// IPC itself hangs, and a late selection is discarded
			// so nothing is shared after the failure is shown.
			const result = await withScreenShareDeadline(
				api.selectScreenRegion(),
				5 * 60_000 + 15_000,
				'範囲指定が時間切れになりました。何も共有されていません。もう一度お試しください。',
			);
			if (!result.ok || result.selection == null) {
				if (!result.cancelled) {
					setRegionError(result.error ?? '範囲指定に失敗しました。');
				}
				return;
			}
			const {selection} = result;
			const source = desktopSourcesRef.current.find(
				(item) => isDisplaySource(item) && item.display_id === selection.displayId,
			);
			if (source == null) {
				setRegionError('指定した画面が見つかりません。画面一覧を更新して再度お試しください。');
				void loadDesktopSources({force: true, silent: true});
				return;
			}
			const regionAudio = planRegionShareAudio(studioProfile?.settings, regionAudioArmed, audioShareContext);
			const previousAudioShareEnabled = studioProfile?.settings?.audioShareEnabled === true;
			restoreShareFlags = async (): Promise<boolean> => {
				// Bounded: flag restore must never hang the picker.
				// IPC order preserves patch-before-restore, so a
				// late original patch cannot overwrite the restore.
				// Returns whether the restore is proven saved; a
				// failed restore is surfaced to the user (the next
				// ordinary share could be cropped, or audio share
				// could stay armed), never swallowed.
				return withScreenShareDeadline(
					patchStudioShareProfile((profile) => {
						if (!profile.settings) return;
						profile.settings.audioShareEnabled = previousAudioShareEnabled;
						profile.settings.screenShareRegionEnabled = false;
					}),
					15_000,
					'範囲共有フラグの復旧が時間切れになりました。',
				).catch(() => false);
			};
			const patched = await withScreenShareDeadline(
				patchStudioShareProfile((profile) => {
				if (!profile.settings) return;
				profile.settings.audioShareEnabled = regionAudio.audioShareEnabled;
				profile.settings.screenShareRegionEnabled = true;
				profile.settings.screenShareRegionX = selection.native.x;
				profile.settings.screenShareRegionY = selection.native.y;
				profile.settings.screenShareRegionWidth = selection.native.width;
				profile.settings.screenShareRegionHeight = selection.native.height;
				profile.settings.screenShareRegionDisplayId = selection.displayId;
				profile.settings.screenShareRegionScaleFactor = selection.scaleFactor;
					profile.settings.screenShareRegionNormalized = selection.normalized;
				}),
				15_000,
				'範囲共有の設定保存が時間切れになりました。何も共有されていません。',
			);
			if (!patched) {
				const restored = (await restoreShareFlags?.()) ?? true;
				restoreShareFlags = null;
				setRegionError(
					restored
						? '範囲共有の設定を保存できませんでした。'
						: `範囲共有の設定を保存できませんでした。${REGION_FLAG_RESTORE_FAILED_MESSAGE}`,
				);
				return;
			}
			const didSelect =
				mode === 'switch'
					? await switchConfiguredDisplayScreenShare(source.id, {
							preferredDisplaySurface: 'monitor',
							isOwnWindow: source.isOwnWindow === true,
							// Direct designated-output audio only (above);
							// display/system audio would double it.
							includeAudio: regionAudio.includeDisplayAudio,
						})
					: await startConfiguredDisplayScreenShare(source.id, {
							preferredDisplaySurface: 'monitor',
							isOwnWindow: source.isOwnWindow === true,
							includeAudio: regionAudio.includeDisplayAudio,
						});
			if (didSelect) {
				ModalCommands.pop();
			} else {
				// The region video never started: restore both flags
				// instead of leaving audio-only sharing running (or
				// stopped) / the region flag set behind the user.
				const restored = (await restoreShareFlags?.()) ?? true;
				restoreShareFlags = null;
				setRegionError(
					restored
						? '範囲共有を開始できませんでした。'
						: `範囲共有を開始できませんでした。${REGION_FLAG_RESTORE_FAILED_MESSAGE}`,
				);
				setStudioProfile(await loadStudioShareProfile());
			}
		} catch (error) {
			const restored = (await restoreShareFlags?.().catch(() => false)) ?? true;
			logger.warn('Region drag share failed', {error});
			const baseMessage =
				error instanceof Error && error.message
					? error.message
					: '範囲指定に失敗しました。何も共有されていません。';
			setRegionError(restored ? baseMessage : `${baseMessage}${REGION_FLAG_RESTORE_FAILED_MESSAGE}`);
		} finally {
			pendingSelectionIdRef.current = null;
			setPendingSelectionId(null);
		}
	}, [audioShareContext, loadDesktopSources, mode, regionAudioArmed, studioProfile]);
	const handleSettingsClick = useCallback(
			(event: ReactMouseEvent<HTMLButtonElement>) => {
				ContextMenuCommands.openAboveElementBottomRight(event, () => (
					<StreamSettingsMenuContent
						applyToLiveStream={false}
						shareContext={getPickerShareContext(activeTab)}
						displayShareEnvironment={displayShareEnvironment}
						data-flx="voice.screen-share-picker-modal.handle-settings-click.stream-settings-menu-content"
					/>
				));
			},
			[activeTab, displayShareEnvironment],
		);
		const handlePreviewImageError = useCallback(
			(cardId: string) => {
				setInvalidThumbnailIds((current) => {
					if (current.has(cardId)) {
						return current;
					}
					const next = new Set(current);
					next.add(cardId);
					return next;
				});
				if (thumbnailRefreshTimeoutRef.current != null) {
					window.clearTimeout(thumbnailRefreshTimeoutRef.current);
				}
				thumbnailRefreshTimeoutRef.current = window.setTimeout(() => {
					thumbnailRefreshTimeoutRef.current = null;
					void loadDesktopSources({force: true, silent: true});
				}, THUMBNAIL_REFRESH_DEBOUNCE_MS);
			},
			[loadDesktopSources],
		);
		const activeCards = tabCards[activeTab];
		const showDesktopSourceState = activeTab !== 'devices' && activeTab !== 'studio';
		const showNativeDisplayPickerState = showDesktopSourceState && usesNativeDisplayPicker;
		const activeShareLabel = i18n._(activeTab === 'devices' ? SELECT_DEVICE_DESCRIPTOR : SHARE_SCREEN_DESCRIPTOR);
		const showEmptyState = activeTab === 'devices' || activeTab === 'studio' || hasLoadedDesktopSources || usesNativeDisplayPicker;
		const pickerActionLabel =
			displayShareEnvironment === 'web'
				? i18n._(OPEN_BROWSER_PICKER_DESCRIPTOR)
				: i18n._(OPEN_SYSTEM_PICKER_DESCRIPTOR);
		const nativeDisplayPending = pendingSelectionId === NATIVE_DISPLAY_SELECTION_ID;
		const nativePickerCopy = useNativePickerCopy(activeTab, displayShareEnvironment);
		const deviceEmptyStateCopy = useDeviceEmptyStateCopy(displayShareEnvironment);
		const desktopEmptyStateCopy = useMemo(
			() =>
				activeTab === 'apps'
					? {
							title: i18n._(NO_APPLICATION_WINDOWS_FOUND_DESCRIPTOR),
							description: i18n._(OPEN_AN_APPLICATION_WINDOW_THEN_TRY_AGAIN_DESCRIPTOR),
						}
					: {
							title: i18n._(NO_DISPLAYS_FOUND_DESCRIPTOR),
							description: i18n._(CONNECT_A_DISPLAY_THEN_TRY_AGAIN_DESCRIPTOR),
						},
			[activeTab, i18n.locale],
		);
		const emptyStateCopy = activeTab === 'devices' ? deviceEmptyStateCopy : desktopEmptyStateCopy;
		let emptyStateIcon: typeof AppWindowIcon;
		if (activeTab === 'apps') {
			emptyStateIcon = AppWindowIcon;
		} else if (activeTab === 'displays') {
			emptyStateIcon = MonitorIcon;
		} else {
			emptyStateIcon = VideoCameraIcon;
		}
		const shareContext = getPickerShareContext(activeTab);
		const streamSummary = resolveScreenShareTarget({
			mode: VoiceSettings.getStreamingMode(),
			storedResolution: VoiceSettings.getScreenshareResolution(),
			storedFrameRate: VoiceSettings.getVideoFrameRate(),
			caps: videoQualityCaps,
			context: shareContext,
			sourceDimensions: null,
			hintSetting: VoiceSettings.getScreenShareContentHint(),
			bitrate: VoiceSettings.getScreenShareBitrateBudget(),
		});
		let streamSummaryTitle: string;
		if (streamSummary.mode === 'gaming') {
			streamSummaryTitle = i18n._(GAMING_DESCRIPTOR);
		} else if (streamSummary.mode === 'screenshare') {
			streamSummaryTitle = i18n._(SCREENSHARE_DESCRIPTOR);
		} else {
			streamSummaryTitle = i18n._(CUSTOM_DESCRIPTOR);
		}
		let streamSummaryDescription: string | null;
		if (streamSummary.mode === 'gaming') {
			streamSummaryDescription = i18n._(SMOOTHER_VIDEO_DESCRIPTOR);
		} else if (streamSummary.mode === 'screenshare') {
			streamSummaryDescription = i18n._(CLEARER_TEXT_DESCRIPTOR);
		} else {
			streamSummaryDescription = null;
		}
		let configuredCaptureAudioEnabled: boolean;
		if (activeTab === 'devices') {
			configuredCaptureAudioEnabled = VoiceSettings.getShareDeviceAudio();
		} else if (activeTab === 'apps') {
			configuredCaptureAudioEnabled = VoiceSettings.getShareAppAudio();
		} else {
			configuredCaptureAudioEnabled = VoiceSettings.getShareDesktopAudio();
		}
		const audioSourceMode = VoiceSettings.getScreenShareAudioSourceMode();
		const audioIncludeSources = VoiceSettings.getScreenShareAudioIncludeSources();
		const routableAudioSourceCount = filterRoutableLinuxAudioSources(audioIncludeSources).length;
		const windowAudioScope = ActiveScreenShareSource.getPendingWindowAudioScope();
		const audioMenuState = selectStreamSettingsAudioMenuState({
			applyToLiveStream: false,
			shareContext,
			displayShareEnvironment,
			supportsStreamAudio:
				shareContext === 'device'
					? typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)
					: supportsDesktopScreenShareAudioCapture(),
			captureAudioEnabled: configuredCaptureAudioEnabled,
			hasLiveScreenShareAudioPublication: false,
			nativeAudioAvailability,
			platform,
			audioSourceMode,
			selectedAudioSourceCount: routableAudioSourceCount,
			windowAudioScope,
		});
		const captureAudioEnabled = audioMenuState.control.value === 'toggle' && audioMenuState.control.checked;
		const configuredAudioDeviceId = VoiceSettings.getEffectiveScreenShareAudioDeviceId();
		const selectedAudioDevice = inputDevices.find((device) => device.deviceId === configuredAudioDeviceId);
		const microphoneLabel = selectedAudioDevice
			? formatVoiceAudioDeviceLabel(i18n, selectedAudioDevice, i18n._(UNNAMED_INPUT_DESCRIPTOR))
			: i18n._(SYSTEM_DEFAULT_DESCRIPTOR);
		let audioSummary: string | null;
		if (captureAudioEnabled) {
			audioSummary = formatScreenShareAudioSummary(i18n, {
				sourceMode: manualAudioSourcesGovernShare({platform, displayShareEnvironment}) ? audioSourceMode : 'system',
				includeSources: audioIncludeSources,
				shareContext,
				microphoneLabel,
				chosenAudioDeviceId: VoiceSettings.getScreenShareAudioDeviceId(),
				deviceAudioPairing: resolveDeviceShareAudioPairing([...videoDevices, ...inputDevices], selectedDeviceId ?? ''),
				displayShareEnvironment,
				windowAudioScope,
				usesDeviceMicrophone: VoiceSettings.getScreenShareDeviceAudioUsesMicrophone(),
			});
		} else if (activeTab === 'devices') {
			audioSummary = i18n._(DEVICE_AUDIO_MUTED_DESCRIPTOR);
		} else {
			audioSummary = null;
		}
		const streamSummaryDetails = [
			deviceSelectionError,
			streamSummaryDescription,
			getStreamSummaryResolutionLabel(streamSummary.resolution, i18n._(SOURCE_DESCRIPTOR)),
			i18n._(FPS_DESCRIPTOR, {fps: i18n.number(streamSummary.frameRate)}),
			audioSummary,
		].filter((detail): detail is string => detail != null);
		let pickerContent: ReactNode;
		if (activeTab === 'studio') {
			const settings = studioProfile?.settings ?? {};
			// Last framed region preview: the display thumbnail cropped
			// by the same normalized fractions the share will apply.
			const regionNormalized = settings.screenShareRegionNormalized as
				| {x: number; y: number; width: number; height: number}
				| null
				| undefined;
			const regionSource = desktopSources.find(
				(item) => isDisplaySource(item) && item.display_id === settings.screenShareRegionDisplayId,
			);
			const regionPreview =
				regionNormalized != null &&
				regionNormalized.width > 0 &&
				regionNormalized.height > 0 &&
				typeof settings.screenShareRegionWidth === 'number' ? (
					<div data-flx="voice.screen-share-picker-modal.studio.region-preview">
						<div
							className={styles.regionPreview}
							style={{
								aspectRatio: `${String(settings.screenShareRegionWidth)} / ${String(settings.screenShareRegionHeight)}`,
								backgroundImage:
									regionSource?.thumbnailDataUrl != null && isUsableImageDataUrl(regionSource.thumbnailDataUrl)
										? `url(${regionSource.thumbnailDataUrl})`
										: undefined,
								backgroundSize: `${100 / regionNormalized.width}% ${100 / regionNormalized.height}%`,
								backgroundPosition: `${regionNormalized.width >= 1 ? 0 : (regionNormalized.x / (1 - regionNormalized.width)) * 100}% ${
									regionNormalized.height >= 1 ? 0 : (regionNormalized.y / (1 - regionNormalized.height)) * 100
								}%`,
							}}
							data-flx="voice.screen-share-picker-modal.studio.region-preview-image"
						/>
						<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.studio.region-preview-size">
							前回の範囲 {String(settings.screenShareRegionWidth)} × {String(settings.screenShareRegionHeight)} px
							{regionSource != null ? `（${regionSource.name}）` : ''}
						</div>
					</div>
				) : null;
			const audioShareDesignated = parseAudioShareOutput(settings.audioShareOutput);
			const audioShareShareability = audioShareOutputShareability(
				audioShareDesignated,
				audioShareContext,
			);
			const audioShareActive = audioShareIsActive(settings, audioShareContext);
			pickerContent = (
				<div className={styles.state} data-flx="voice.screen-share-picker-modal.studio">
					{/* Wayland: portal owns source selection; drag-region cannot start, hide it. Audio share stays. */}
					{displayShareEnvironment !== 'desktop-wayland' && (
					<>
					<div className={styles.stateHeading} data-flx="voice.screen-share-picker-modal.studio.region-heading">
						範囲
					</div>
					<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.studio.region-note">
					スクリーンショットのように、画面上でドラッグして枠を指定します。
				</div>
					</>
					)}
				<div className={styles.stateActions} data-flx="voice.screen-share-picker-modal.studio.region-audio-actions">
						{displayShareEnvironment !== 'desktop-wayland' && (
					<Switch
						label="範囲共有に音声を付ける"
						value={planRegionShareAudio(settings, regionAudioArmed, audioShareContext).audioShareEnabled}
						disabled={studioBusy || studioProfile == null || !audioShareShareability.shareable || pendingSelectionId != null}
						onChange={setRegionAudioArmed}
						data-flx="voice.screen-share-picker-modal.studio.region-audio-toggle"
					/>
						)}
					<AudioShareOutputSelect
						className={styles.audioShareOutputSelect}
						designatedRaw={settings.audioShareOutput}
						candidates={audioShareOutputs}
						disabled={studioBusy || studioProfile == null || pendingSelectionId != null}
						dataFlxPrefix="voice.screen-share-picker-modal.studio.region"
						onSelect={handleRegionAudioSelect}
					/>
				</div>
				<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.studio.region-audio-note">
					{audioShareDesignated == null
						? '音声を付ける場合は、共有するアプリ出力／IFループバック入力／出力デバイスを選んでください。'
						: audioShareShareability.shareable
							? `選択中の音声を直接共有します（画面・システム音声とは二重にしません）: ${audioShareDesignated.name}`
							: `指定（${audioShareDesignated.name}）は共有できません（未指定扱い）: ${audioShareShareability.reason}`}
				</div>
					{displayShareEnvironment !== 'desktop-wayland' && (
					<>
				<div className={styles.stateActions} data-flx="voice.screen-share-picker-modal.studio.region-actions">
					<Button
						variant="primary"
						disabled={pendingSelectionId != null}
						submitting={pendingSelectionId === 'region'}
						onClick={() => void handleRegionDragStart()}
						data-flx="voice.screen-share-picker-modal.studio.region-drag-start"
					>
						ドラッグで範囲を指定
					</Button>
				</div>
				{regionError != null && (
					<div className={styles.stateTitle} role="alert" data-flx="voice.screen-share-picker-modal.studio.region-error">
						{regionError}
					</div>
				)}
				{regionPreview}
					</>
					)}
				<div className={styles.stateHeading} data-flx="voice.screen-share-picker-modal.studio.audio-share-heading">
					音声共有（黒画面）
				</div>
				<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.studio.audio-share-note">
					上で選んだ音声を、黒画面の画面共有として直接共有します。
					{audioShareStatusLabel({
						active: audioShareActive && audioShareDesignated != null,
						mode: shareDirectState.mode,
						outputName: audioShareDesignated?.name ?? null,
					})}
				</div>
				<div className={styles.stateActions} data-flx="voice.screen-share-picker-modal.studio.audio-share-actions">
					<Button
						variant={audioShareActive ? 'secondary' : 'primary'}
						disabled={studioBusy || studioProfile == null || (!audioShareActive && !audioShareShareability.shareable)}
						submitting={studioBusy}
						aria-pressed={audioShareActive}
						onClick={() => void handleAudioShareToggle()}
						data-flx="voice.screen-share-picker-modal.studio.audio-share-toggle"
					>
						{audioShareActive ? '音声共有を停止' : '音声共有を開始'}
					</Button>
				</div>
				{audioShareError != null && (
					<div className={styles.stateTitle} role="alert" data-flx="voice.screen-share-picker-modal.studio.audio-share-error">
						{audioShareError}
					</div>
				)}
				</div>
			);
		} else if (activeTab === 'devices' && devicePreviewPermissionStatus !== 'granted') {
			pickerContent = (
				<DevicePreviewPermissionState
					status={devicePreviewPermissionStatus}
					onRequestPermission={onRequestDevicePreviewPermission}
					data-flx="voice.screen-share-picker-modal.device-preview-permission"
				/>
			);
		} else if (showDesktopSourceState && displayPermission.prompt !== 'none') {
			pickerContent = (
				<ScreenSharePickerDisplayPermissionPrompt
					prompt={displayPermission.prompt}
					onOpenSettings={displayPermission.openSettings}
					data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.screen-share-picker-display-permission-prompt"
				/>
			);
		} else if (showDesktopSourceState && !usesNativeDisplayPicker && loadError) {
			pickerContent = (
				<div className={styles.state} data-flx="voice.screen-share-picker-modal.state">
					<div className={styles.stateTitle} data-flx="voice.screen-share-picker-modal.state-title">
						{loadError}
					</div>
					<Button
						variant="secondary"
						onClick={() => void loadDesktopSources()}
						data-flx="voice.screen-share-picker-modal.button"
					>
						{i18n._(TRY_AGAIN_DESCRIPTOR)}
					</Button>
				</div>
			);
		} else if (showNativeDisplayPickerState && nativePickerCopy) {
			pickerContent = (
				<NativeDisplayPickerState
					copy={nativePickerCopy}
					pickerActionLabel={pickerActionLabel}
					onPickerAction={() => void handleStartSelection(NATIVE_DISPLAY_SELECTION_ID)}
					pickerActionPending={nativeDisplayPending}
					showDesktopDownloadCta={showDesktopDownloadCta}
					data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.native-display-picker-state"
				/>
			);
		} else if (showEmptyState && activeCards.length === 0) {
			pickerContent = (
				<PickerEmptyState
					title={emptyStateCopy.title}
					description={emptyStateCopy.description}
					icon={emptyStateIcon}
					data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.picker-empty-state"
				/>
			);
		} else {
			pickerContent = (
				<PickerGrid
					ref={pickerGridRef}
					cards={activeCards}
					activeTab={activeTab}
					activeShareLabel={activeShareLabel}
					pendingSelectionId={pendingSelectionId}
					selectedCardId={activeTab === 'devices' ? selectedDeviceId : null}
					devicePreviewsEnabled={devicePreviewsEnabled}
					onSelect={handleCardSelect}
					onPreviewImageError={handlePreviewImageError}
					data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.picker-grid"
				/>
			);
		}
		return (
			<>
				<Modal.Content
					padding="none"
					className={styles.content}
					showTrack
					data-flx="voice.screen-share-picker-modal.content"
				>
					{showPerWindowAudioUnsupportedNotice && (
						<PerWindowAudioNotice
							platform={platform}
							mode={captureScopeForActiveTab === 'system' ? 'system' : 'app'}
							data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.per-window-audio-notice"
						/>
					)}
					<SoftwareEncodeNotice data-flx="voice.screen-share-picker-modal.screen-share-picker-modal-loaded-content.software-encode-notice" />
					{pickerContent}
				</Modal.Content>
				<Modal.Footer className={styles.footer} data-flx="voice.screen-share-picker-modal.footer">
					<div className={styles.footerStart} data-flx="voice.screen-share-picker-modal.footer-start">
						<div className={styles.streamSummary} data-flx="voice.screen-share-picker-modal.stream-summary">
							<div
								className={styles.streamSummaryTitle}
								data-flx="voice.screen-share-picker-modal.stream-summary-title"
							>
								{streamSummaryTitle}
							</div>
							<div
								className={styles.streamSummaryDetails}
								aria-live="polite"
								data-flx="voice.screen-share-picker-modal.stream-summary-details"
							>
								{streamSummaryDetails.map((detail) => (
									<span
										key={detail}
										className={styles.streamSummaryDetail}
										data-flx="voice.screen-share-picker-modal.stream-summary-detail"
									>
										{detail}
									</span>
								))}
							</div>
						</div>
					</div>
					{activeTab === 'devices' && (
						<Button
							variant={isCameraOn ? 'primary' : 'secondary'}
							disabled={(!isCameraOn && !selectedDeviceId) || pendingSelectionId != null}
							submitting={pendingSelectionId === 'camera'}
							aria-pressed={isCameraOn}
							onClick={() => void handleCameraToggle()}
							data-flx="voice.screen-share-picker-modal.button.toggle-camera"
						>
							{i18n._(isCameraOn ? STOP_CAMERA_DESCRIPTOR : START_CAMERA_DESCRIPTOR)}
						</Button>
					)}
					{activeTab === 'devices' && (
						<Button
							className={styles.streamButton}
							disabled={!selectedDeviceId || pendingSelectionId != null}
							submitting={selectedDeviceId != null && pendingSelectionId === selectedDeviceId}
							onClick={handleDeviceStream}
							data-flx="voice.screen-share-picker-modal.button.stream-device"
						>
							{i18n._(STREAM_DESCRIPTOR)}
						</Button>
					)}
					<Button
						variant="secondary"
						square
						icon={<GearIcon size={18} weight="fill" data-flx="voice.screen-share-picker-modal.gear-icon" />}
						aria-label={i18n._(STREAM_SETTINGS_DESCRIPTOR)}
						onClick={handleSettingsClick}
						data-flx="voice.screen-share-picker-modal.button.settings-click"
					/>
				</Modal.Footer>
			</>
		);
	},
);
