import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;
const call =
  (channel: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(channel, ...args);

// Matches AppApi in src/shared/types.ts.
contextBridge.exposeInMainWorld('app', {
  getState: call('getState'),
  onState: (listener: (state: unknown) => void) => {
    const handler = (_event: unknown, state: unknown) => listener(state);
    ipcRenderer.on('state', handler);
    return () => void ipcRenderer.off('state', handler);
  },
  setCombine: call('setCombine'),
  add: call('add'),
  cancel: call('cancel'),
  retry: call('retry'),
  remove: call('remove'),
  showInFolder: call('showInFolder'),
  setNetwork: call('setNetwork'),
  chooseFolder: call('chooseFolder'),
  checkForUpdates: call('checkForUpdates'),
  clipboardLink: call('clipboardLink'),
});
