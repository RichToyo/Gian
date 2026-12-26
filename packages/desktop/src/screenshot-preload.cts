const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

contextBridge.exposeInMainWorld(
  'gianScreenshotOverlay',
  Object.freeze({
    getCapture: () => ipcRenderer.invoke('desktop:screenshot-overlay:get-capture'),
    claim: (captureId: string) =>
      ipcRenderer.invoke('desktop:screenshot-overlay:claim', captureId),
    cancel: () => ipcRenderer.invoke('desktop:screenshot-overlay:cancel'),
    /** The frozen desktop has been decoded and drawn; the window can be shown
     * without a black flash. */
    painted: () => ipcRenderer.send('desktop:screenshot-overlay:painted'),
    /** A new capture is ready; re-fetch and redraw without reloading the page. */
    onRefresh: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('desktop:screenshot-overlay:refresh', handler);
      return () => ipcRenderer.removeListener('desktop:screenshot-overlay:refresh', handler);
    },
    onClear: (listener: () => void) => {
      const handler = () => listener();
      ipcRenderer.on('desktop:screenshot-overlay:clear', handler);
      return () => ipcRenderer.removeListener('desktop:screenshot-overlay:clear', handler);
    },
    complete: (
      captureId: string,
      bytes: Uint8Array,
      action?: 'copy' | 'save' | 'pin',
      /** For a pin: the top left corner of the crop, in image pixels. */
      origin?: { x: number; y: number },
    ) => {
      if (typeof captureId !== 'string' || !ArrayBuffer.isView(bytes)) {
        return Promise.resolve(false);
      }
      return ipcRenderer.invoke(
        'desktop:screenshot-overlay:complete',
        captureId,
        action === undefined ? bytes : action === 'pin' ? { action, bytes, origin } : { action, bytes },
      );
    },
  }),
);
