const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dimmer', {
  getState: () => ipcRenderer.invoke('dimmer:get-state'),
  setState: (patch) => ipcRenderer.send('dimmer:set-state', patch),
  onState: (cb) => ipcRenderer.on('dimmer:state', (_e, s) => cb(s)),
  minimize: () => ipcRenderer.send('dimmer:minimize'),
  quit: () => ipcRenderer.send('dimmer:quit'),
});
