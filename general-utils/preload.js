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
  loadSampleTranscript: (kind) => ipcRenderer.invoke('transcript:sample', kind),
  downloadIgFallback: (shortcode) => ipcRenderer.invoke('transcript:download-ig-fallback', shortcode),
  transcribeIgPcm: (payload) => ipcRenderer.invoke('transcript:transcribe-ig-pcm', payload),
  pickVideoFile: () => ipcRenderer.invoke('video:pick-file'),
  getHardwareInfo: () => ipcRenderer.invoke('video:hardware-info'),
  cancelVideoJob: () => ipcRenderer.invoke('video:cancel'),
  extractVideoTranscript: (payload) => ipcRenderer.invoke('video:extract', payload),
  readVideoBytes: (filePath) => ipcRenderer.invoke('video:read-bytes', filePath),
  readVideoAudioWindow: (payload) => ipcRenderer.invoke('video:read-audio-window', payload),
  transcribeVideoPcm: (payload) => ipcRenderer.invoke('video:transcribe-pcm', payload),
  loadSampleVideo: (format) => ipcRenderer.invoke('video:sample', format),
  onVideoProgress: (cb) => subscribe('video:progress', cb),
  resolveMediaDownload: (url) => ipcRenderer.invoke('downloader:resolve', url),
  downloadMedia: (payload) => ipcRenderer.invoke('downloader:download', payload),
  cancelMediaDownload: () => ipcRenderer.invoke('downloader:cancel'),
  loadSampleDownload: () => ipcRenderer.invoke('downloader:sample'),
  listDownloadHistory: () => ipcRenderer.invoke('downloader:history-list'),
  deleteDownloadHistoryItem: (key) => ipcRenderer.invoke('downloader:history-delete', key),
  clearDownloadHistory: () => ipcRenderer.invoke('downloader:history-clear'),
  onDownloaderProgress: (cb) => subscribe('downloader:progress', cb),
  devinState: () => ipcRenderer.invoke('devin:state'),
  devinPick: () => ipcRenderer.invoke('devin:pick'),
  devinOpen: (dbPath) => ipcRenderer.invoke('devin:open', dbPath),
  devinList: () => ipcRenderer.invoke('devin:list'),
  devinGet: (payload) => ipcRenderer.invoke('devin:get', payload),
  devinFind: (query) => ipcRenderer.invoke('devin:find', query),
  devinMarkdown: (payload) => ipcRenderer.invoke('devin:markdown', payload),
  devinExportOne: (payload) => ipcRenderer.invoke('devin:export-one', payload),
  devinExportAll: (options) => ipcRenderer.invoke('devin:export-all', options),
  devinCancel: (scope) => ipcRenderer.invoke('devin:cancel', scope === 'find' ? 'find' : 'all'),
  devinForgetRecent: (dbPath) => ipcRenderer.invoke('devin:forget-recent', dbPath),
  devinClearRecent: () => ipcRenderer.invoke('devin:clear-recent'),
  onDevinProgress: (cb) => subscribe('devin:progress', cb),
  showItemInFolder: (filePath) => ipcRenderer.invoke('file:show-in-folder', filePath),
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
