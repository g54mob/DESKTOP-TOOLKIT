const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

function subscribe(channel, callback) {
    if (typeof callback !== 'function') throw new TypeError('Callback required.');
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

const themes = ipcRenderer.sendSync('get-theme');

contextBridge.exposeInMainWorld('appTheme', themes);
contextBridge.exposeInMainWorld('electronAPI', Object.freeze({
    pickFolder: () => ipcRenderer.invoke('pick-folder'),
    openFolder: folderPath => ipcRenderer.invoke('open-folder', folderPath),
    readFile: entryId => ipcRenderer.invoke('read-file', entryId),
    saveFile: (entryId, content) => ipcRenderer.invoke('save-file', entryId, content),
    saveSiblingFile: (entryId, name, content) => ipcRenderer.invoke('save-sibling-file', entryId, name, content),
    saveFileAs: (name, content) => ipcRenderer.invoke('save-file-as', name, content),
    scanDir: (sourceId, relDir, profile) => ipcRenderer.invoke('scan-dir', sourceId, relDir, profile),
    watchDir: sourceId => ipcRenderer.invoke('watch-dir', sourceId),
    stopWatch: () => ipcRenderer.invoke('stop-watch'),
    pickPackedFile: () => ipcRenderer.invoke('pick-packed-file'),
    openPackedFile: filePath => ipcRenderer.invoke('open-packed-file', filePath),
    openPackedUrl: url => ipcRenderer.invoke('open-packed-url', url),
    openPackedContent: (content, name) => ipcRenderer.invoke('open-packed-content', content, name),
    openPackedHistory: (filePath, name) => ipcRenderer.invoke('open-packed-history', filePath, name),
    readPackedEntry: (sourceId, entryId) => ipcRenderer.invoke('read-packed-entry', sourceId, entryId),
    closePackedFile: sourceId => ipcRenderer.invoke('close-packed-file', sourceId),
    deleteHistoryFile: filePath => ipcRenderer.invoke('delete-history-file', filePath),
    extractPackedBundle: (sourceId, ignore) => ipcRenderer.invoke('extract-packed-bundle', sourceId, ignore),
    resolveLocalImage: (entryId, href) => ipcRenderer.invoke('resolve-local-image', entryId, href),
    showInExplorer: entryId => ipcRenderer.invoke('show-in-explorer', entryId),
    openFolderInExplorer: (sourceId, relDir) => ipcRenderer.invoke('open-folder-in-explorer', sourceId, relDir),
    openExternal: url => ipcRenderer.invoke('open-external', url),
    getDroppedPath: file => webUtils.getPathForFile(file),
    setZoomLevel: level => webFrame.setZoomLevel(level),
    onFsAdd: callback => subscribe('fs-add', callback),
    onFsChange: callback => subscribe('fs-change', callback),
    onFsUnlink: callback => subscribe('fs-unlink', callback),
    onSwitchTab: callback => subscribe('switch-tab', callback),
    onCloseTab: callback => subscribe('close-tab', callback),
}));
