const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

// Everything a pinned image can do: fetch itself once, move and close.
contextBridge.exposeInMainWorld(
  'gianScreenshotPin',
  Object.freeze({
    getImage: () => ipcRenderer.invoke('desktop:screenshot-pin:get-image'),
    ready: () => ipcRenderer.send('desktop:screenshot-pin:ready'),
    drag: (phase: 'start' | 'move' | 'end') => ipcRenderer.send('desktop:screenshot-pin:drag', phase),
    close: () => ipcRenderer.send('desktop:screenshot-pin:close'),
  }),
);
