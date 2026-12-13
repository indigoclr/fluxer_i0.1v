// SPDX-License-Identifier: AGPL-3.0-or-later

import {contextBridge, ipcRenderer} from 'electron';

/** Minimal bridge for the studio settings window. No Node access leaks. */
contextBridge.exposeInMainWorld('fluxerStudio', {
	getProfile: () => ipcRenderer.invoke('fluxer-studio:get-profile'),
	saveProfile: (profile: unknown) => ipcRenderer.invoke('fluxer-studio:save-profile', profile),
	discordStatus: () => ipcRenderer.invoke('fluxer-studio:discord-status'),
	setDiscordToken: (token: string) => ipcRenderer.invoke('fluxer-studio:discord-set-token', token),
	clearDiscordToken: () => ipcRenderer.invoke('fluxer-studio:discord-clear-token'),
	discordInviteUrl: (applicationId: string) => ipcRenderer.invoke('fluxer-studio:discord-invite-url', applicationId),
	classifyEndpoints: (endpoints: unknown) => ipcRenderer.invoke('fluxer-studio:classify-endpoints', endpoints),
	applyProToolsPreset: (endpoint: unknown) => ipcRenderer.invoke('fluxer-studio:apply-protools-preset', endpoint),
	portableStatus: () => ipcRenderer.invoke('fluxer-studio:portable-status'),
	discordConnect: () => ipcRenderer.invoke('fluxer-studio:discord-connect'),
	discordDisconnect: () => ipcRenderer.invoke('fluxer-studio:discord-disconnect'),
});
