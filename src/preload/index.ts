import { contextBridge, ipcRenderer } from 'electron'
import { DASHBOARD_ROUTES, IPC } from '../shared/contracts'
import type { BuddyAPI, DashboardRoute } from '../shared/contracts'

const api: BuddyAPI = {
  runs: () => ipcRenderer.invoke(IPC.runs),
  workflow: (operation, plan, options) =>
    ipcRenderer.invoke(IPC.workflow, operation, plan, options),
  memory: {
    searchStatus: () => ipcRenderer.invoke(IPC.memory, 'searchStatus'),
    configureSearch: (enabled) => ipcRenderer.invoke(IPC.memory, 'configureSearch', enabled),
    projects: () => ipcRenderer.invoke(IPC.memory, 'projects'),
    addProject: (source) => ipcRenderer.invoke(IPC.memory, 'addProject', source),
    search: (value) => ipcRenderer.invoke(IPC.memory, 'search', value),
    read: (value) => ipcRenderer.invoke(IPC.memory, 'read', value),
    save: (value) => ipcRenderer.invoke(IPC.memory, 'save', value),
    forget: (value) => ipcRenderer.invoke(IPC.memory, 'forget', value),
    configure: (value) => ipcRenderer.invoke(IPC.memory, 'configure', value),
    removeProject: (value) => ipcRenderer.invoke(IPC.memory, 'removeProject', value),
    globalAccess: () => ipcRenderer.invoke(IPC.memory, 'globalAccess'),
    copyAgentConfig: (value) => ipcRenderer.invoke(IPC.memory, 'copyAgentConfig', value),
    revokeAgentAccess: (value) => ipcRenderer.invoke(IPC.memory, 'revokeAgentAccess', value),
  },
  connectTelegram: (token) => ipcRenderer.invoke(IPC.telegramConnect, token),
  pairTelegram: () => ipcRenderer.invoke(IPC.telegramPair),
  copyTelegramPairingLink: (url) => ipcRenderer.invoke(IPC.telegramCopyPairingLink, url),
  disconnectTelegram: () => ipcRenderer.invoke(IPC.telegramDisconnect),
  reconnectTelegram: () => ipcRenderer.invoke(IPC.telegramReconnect),
  setTelegramPreferences: (preferences) => ipcRenderer.invoke(IPC.telegramPreferences, preferences),
  getSnapshot: () => ipcRenderer.invoke(IPC.snapshot),
  onSnapshot: (listener) => {
    const handle = (
      _event: Electron.IpcRendererEvent,
      snapshot: Parameters<typeof listener>[0],
    ): void => listener(snapshot)
    ipcRenderer.on(IPC.updated, handle)
    return () => ipcRenderer.removeListener(IPC.updated, handle)
  },
  moveCompanion: (action) => ipcRenderer.invoke(IPC.moveCompanion, action),
  resetCompanionPosition: () => ipcRenderer.invoke(IPC.resetCompanionPosition),
  setOverlayExpanded: (expanded) => ipcRenderer.invoke(IPC.overlayExpanded, expanded),
  openDashboard: () => ipcRenderer.invoke(IPC.openDashboard),
  installIntegration: (harness, allowUnverified = false) =>
    ipcRenderer.invoke(IPC.installIntegration, harness, allowUnverified),
  removeIntegration: (harness) => ipcRenderer.invoke(IPC.removeIntegration, harness),
  refreshIntegrations: () => ipcRenderer.invoke(IPC.refreshIntegrations),
  chooseExecutable: (harness, reset = false) =>
    ipcRenderer.invoke(IPC.chooseExecutable, harness, reset),
  sessionAction: (id, action) => ipcRenderer.invoke(IPC.sessionAction, id, action),
  getSessionAvatar: (id) => ipcRenderer.invoke(IPC.sessionAvatar, id),
  setPreference: (key, enabled) => ipcRenderer.invoke(IPC.preference, key, enabled),
  clearHistory: () => ipcRenderer.invoke(IPC.clearHistory),
  setIntegrationControls: (harness, enabled) =>
    ipcRenderer.invoke(IPC.integrationControls, harness, enabled),
  respondToRequest: (id, response) => ipcRenderer.invoke(IPC.respondToRequest, id, response),
  setOverlayInput: (enabled) => ipcRenderer.invoke(IPC.overlayInput, enabled),
  onNavigate: (listener) => {
    const handleNavigate = (_event: Electron.IpcRendererEvent, route: unknown): void => {
      if (typeof route === 'string' && DASHBOARD_ROUTES.some((allowed) => allowed === route)) {
        listener(route as DashboardRoute)
      }
    }
    ipcRenderer.on(IPC.navigate, handleNavigate)
    ipcRenderer.send(IPC.navigationReady)
    return () => ipcRenderer.removeListener(IPC.navigate, handleNavigate)
  },
}

contextBridge.exposeInMainWorld('buddy', api)
