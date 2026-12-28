const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
import type { GianClockBridge, MenubarBridgeV2, MenubarChange } from '@gian/shared';

const bridge: MenubarBridgeV2 = {
  getSnapshotV2: selection => ipcRenderer.invoke('menubar:snapshot-v2', selection),
  getSnapshot: selection => ipcRenderer.invoke('menubar:snapshot', selection),
  getPending: () => ipcRenderer.invoke('menubar:pending'),
  getQuota: () => ipcRenderer.invoke('menubar:quota'),
  refreshQuota: agentId => ipcRenderer.invoke('menubar:quota-refresh', agentId),
  getPreferences: () => ipcRenderer.invoke('menubar:preferences'),
  setPreferences: preferences => ipcRenderer.invoke('menubar:preferences-set', preferences),
  getAppearance: () => ipcRenderer.invoke('menubar:appearance'),
  navigate: input => ipcRenderer.invoke('menubar:navigate', input),
  clearUsage: input => ipcRenderer.invoke('menubar:clear', input),
  hide: () => ipcRenderer.invoke('menubar:hide'),
  onChanged: listener => {
    const handler = (_event: Electron.IpcRendererEvent, change: MenubarChange) => listener(change);
    ipcRenderer.on('menubar:changed', handler);
    return () => ipcRenderer.removeListener('menubar:changed', handler);
  },
};
contextBridge.exposeInMainWorld('gianMenubar', Object.freeze(bridge));

// 12 or 24 hours, as the Mac is set. The same in menubar-preload.cts and preload.cts:
// a sandboxed preload can't share a file.
contextBridge.exposeInMainWorld('gianClock', Object.freeze({
  hours: () => ipcRenderer.sendSync('desktop:clock'),
  onChanged: listener => {
    const handler = (_event: Electron.IpcRendererEvent, hours: Parameters<typeof listener>[0]) => listener(hours);
    ipcRenderer.on('desktop:clock-changed', handler);
    return () => ipcRenderer.removeListener('desktop:clock-changed', handler);
  },
} satisfies GianClockBridge));
