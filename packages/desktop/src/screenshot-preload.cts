const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

contextBridge.exposeInMainWorld(
  'gianScreenshotOverlay',
  Object.freeze({
    claim: (captureId: string) =>
      ipcRenderer.invoke('desktop:screenshot-overlay:claim', captureId),
    cancel: () => ipcRenderer.invoke('desktop:screenshot-overlay:cancel'),
    /** The frozen desktop has been decoded and drawn; the window can be shown
     * without a black flash. Says when the picture arrived and how long it took. */
    painted: (report?: { captureId: string; received: number; decode: number; paint: number }) =>
      ipcRenderer.send('desktop:screenshot-overlay:painted', report),
    /** A new capture, to be drawn without loading the page again. */
    onRefresh: (listener: (capture: unknown) => void) => {
      const handler = (_event: unknown, capture: unknown) => listener(capture);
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
