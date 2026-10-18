const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

const themes = ipcRenderer.sendSync('get-theme');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('Callback required.');
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('appTheme', themes);
contextBridge.exposeInMainWorld('generalUtils', Object.freeze({
  fetchTranscript: (url) => ipcRenderer.invoke('transcript:fetch', url),
  loadSampleTranscript: () => ipcRenderer.invoke('transcript:sample'),
  pickVideoFile: () => ipcRenderer.invoke('video:pick-file'),
  extractVideoTranscript: (payload) => ipcRenderer.invoke('video:extract', payload),
  readVideoBytes: (filePath) => ipcRenderer.invoke('video:read-bytes', filePath),
  transcribeVideoPcm: (payload) => ipcRenderer.invoke('video:transcribe-pcm', payload),
  loadSampleVideo: (format) => ipcRenderer.invoke('video:sample', format),
  onVideoProgress: (cb) => subscribe('video:progress', cb),
  getDroppedPath: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch (_) {
      return null;
    }
  },
  listHistory: () => ipcRenderer.invoke('transcript:history-list'),
  getHistoryItem: (videoId) => ipcRenderer.invoke('transcript:history-get', videoId),
  deleteHistoryItem: (videoId) => ipcRenderer.invoke('transcript:history-delete', videoId),
  clearHistory: () => ipcRenderer.invoke('transcript:history-clear'),
  copyToClipboard: (text) => ipcRenderer.invoke('clipboard:copy', text),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  saveFile: (payload) => ipcRenderer.invoke('file:save', payload),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  setZoomLevel: (level) => webFrame.setZoomLevel(level),
}));
