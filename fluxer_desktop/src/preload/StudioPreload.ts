// SPDX-License-Identifier: AGPL-3.0-or-later

import {contextBridge, ipcRenderer} from 'electron';

/** Minimal bridge for the studio settings window. No Node access leaks. */
contextBridge.exposeInMainWorld('fluxerStudio', {
	getProfile: () => ipcRenderer.invoke('fluxer-studio:get-profile'),
	saveProfile: (profile: unknown) => ipcRenderer.invoke('fluxer-studio:save-profile', profile),
	discordStatus: () => ipcRenderer.invoke('fluxer-studio:discord-status'),
	setDiscordToken: (token: string) => ipcRenderer.invoke('fluxer-studio:discord-set-token', token),
	clearDiscordToken: () => ipcRenderer.invoke('fluxer-studio:discord-clear-token'),
	discordInviteUrl: (applicationId: string, preset?: string) => ipcRenderer.invoke('fluxer-studio:discord-invite-url', applicationId, preset),
	classifyEndpoints: (endpoints: unknown) => ipcRenderer.invoke('fluxer-studio:classify-endpoints', endpoints),
	applyDawSharePreset: (endpoint: unknown) => ipcRenderer.invoke('fluxer-studio:apply-daw-preset', endpoint),
	portableStatus: () => ipcRenderer.invoke('fluxer-studio:portable-status'),
	discordConnect: () => ipcRenderer.invoke('fluxer-studio:discord-connect'),
	discordDisconnect: () => ipcRenderer.invoke('fluxer-studio:discord-disconnect'),
	discordLogin: () => ipcRenderer.invoke('fluxer-studio:discord-login'),
	discordState: () => ipcRenderer.invoke('fluxer-studio:discord-state'),
	discordGuilds: () => ipcRenderer.invoke('fluxer-studio:discord-guilds'),
	discordChannels: (guildId: string) => ipcRenderer.invoke('fluxer-studio:discord-channels', guildId),
	discordMembers: (guildId: string) => ipcRenderer.invoke('fluxer-studio:discord-members', guildId),
	discordJoinVoice: (guildId: string, channelId: string) =>
		ipcRenderer.invoke('fluxer-studio:discord-join-voice', guildId, channelId),
	discordLeaveVoice: () => ipcRenderer.invoke('fluxer-studio:discord-leave-voice'),
	discordSetSending: (enabled: boolean) => ipcRenderer.invoke('fluxer-studio:discord-set-sending', enabled),
	discordSendMessage: (channelId: string, content: string) =>
		ipcRenderer.invoke('fluxer-studio:discord-send-message', channelId, content),
	discordMessages: (channelId: string, limit: number) =>
		ipcRenderer.invoke('fluxer-studio:discord-messages', channelId, limit),
	discordOverview: (guildId: string, full?: boolean) => ipcRenderer.invoke('fluxer-studio:discord-overview', guildId, full === true),
	discordAction: (action: string, payload: unknown) =>
		ipcRenderer.invoke('fluxer-studio:discord-action', action, payload),
	discordSetReceiving: (enabled: boolean) =>
		ipcRenderer.invoke('fluxer-studio:discord-set-receiving', enabled),
	discordValidate: () => ipcRenderer.invoke('fluxer-studio:discord-validate'),
	discordNotifications: () => ipcRenderer.invoke('fluxer-studio:discord-notifications'),
	onDiscordNotification: (callback: (notification: unknown) => void) => {
		const listener = (_event: unknown, notification: unknown) => callback(notification);
		ipcRenderer.on('fluxer-studio:discord-notification', listener as never);
		return () => ipcRenderer.removeListener('fluxer-studio:discord-notification', listener as never);
	},
	scanVst3: (folders: unknown, force?: unknown) => ipcRenderer.invoke('fluxer-studio:scan-vst3', folders, force === true),
	updateActivity: (activity: unknown) => ipcRenderer.invoke('fluxer-studio:update-activity', activity),
	powerPlan: () => ipcRenderer.invoke('fluxer-studio:power-plan'),
	clearBlacklist: () => ipcRenderer.invoke('fluxer-studio:clear-blacklist'),
	engineStatus: () => ipcRenderer.invoke('fluxer-studio:engine-status'),
	onLevels: (callback: (levels: unknown) => void) => {
		const listener = (_event: unknown, levels: unknown) => callback(levels);
		ipcRenderer.on('fluxer-studio:levels', listener as never);
		return () => ipcRenderer.removeListener('fluxer-studio:levels', listener as never);
	},
	openEditor: (slotId: string) => ipcRenderer.invoke('fluxer-studio:open-editor', slotId),
	applyInputs: (endpoints: unknown) => ipcRenderer.invoke('fluxer-studio:apply-inputs', endpoints),
	selfTest: () => ipcRenderer.invoke('fluxer-studio:self-test'),
	machineInfo: () => ipcRenderer.invoke('fluxer-studio:machine-info'),
	machineLoad: () => ipcRenderer.invoke('fluxer-studio:machine-load'),
	listShareInputs: () => ipcRenderer.invoke('fluxer-studio:list-share-inputs'),
});
