const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('headphoneApi', {
  getState: () => ipcRenderer.invoke('hp:get-state'),
  onState: (cb) => ipcRenderer.on('hp:state', (_e, state) => cb(state)),
  getBatteryLog: () => ipcRenderer.invoke('hp:get-battery-log'),
  onBatteryLog: (cb) => ipcRenderer.on('hp:battery-log', (_e, log) => cb(log)),
  startChargeTimer: (targetPct, source) =>
    ipcRenderer.send('hp:start-charge-timer', { targetPct, source }),
  setChargeSource: (source, autoStartOnPcUsb) =>
    ipcRenderer.send('hp:set-charge-source', { source, autoStartOnPcUsb }),
  stopChargeTimer: () => ipcRenderer.send('hp:stop-charge-timer'),
  exportBatteryJson: () => ipcRenderer.invoke('hp:export-battery-json'),
  exportBatteryDiscord: () => ipcRenderer.invoke('hp:export-battery-discord'),
  importBatteryJson: () => ipcRenderer.invoke('hp:import-battery-json'),
  setAnc: (mode, ambientLevel, voiceFocus) =>
    ipcRenderer.send('hp:set-anc', { mode, ambientLevel, voiceFocus }),
  setEq: (preset, bands) =>
    ipcRenderer.send('hp:set-eq', { preset, bands }),
  refreshSony: () => ipcRenderer.send('hp:refresh-sony'),
  setRfcomm: (enabled) => ipcRenderer.send('hp:set-rfcomm', !!enabled),
  setRouting: (mode, preferredExtMicId) =>
    ipcRenderer.send('hp:set-routing', { mode, preferredExtMicId }),
  setExtMic: (micId) => ipcRenderer.send('hp:set-ext-mic', micId),
  audioCmd: (cmd) => ipcRenderer.send('hp:audio-cmd', cmd),
  minimize: () => ipcRenderer.send('hp:minimize'),
  hideToTray: () => ipcRenderer.send('hp:hide-to-tray'),
  quit: () => ipcRenderer.send('hp:quit'),
});
