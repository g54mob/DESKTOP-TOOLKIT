const { contextBridge, ipcRenderer, webUtils } = require("electron");

// The palette, read synchronously so theme-bootstrap.js can apply it before
// first paint -- the same get-theme round trip markdown-viewer uses.
contextBridge.exposeInMainWorld("appTheme", ipcRenderer.sendSync("get-theme"));

// The renderer's entire view of the outside world. Keeping it this small is
// deliberate: nothing here leaks a filesystem primitive, so the same renderer
// can be pointed at an HTTP backend by swapping this object for one whose
// methods call fetch() instead of ipcRenderer.invoke().
contextBridge.exposeInMainWorld("assetHost", {
  pickFolder: () => ipcRenderer.invoke("assets:pick-folder"),
  listAssets: (dir) => ipcRenderer.invoke("assets:list", dir),
  readAssetBytes: (assetPath) => ipcRenderer.invoke("assets:read-bytes", assetPath),
  // .obj / .fbx arrive as geometry rather than bytes: no Babylon loader reads
  // them, so the main process parses them (see main.js) and the renderer gets
  // typed arrays it can put straight into a mesh.
  readMeshData: (assetPath) => ipcRenderer.invoke("assets:read-mesh", assetPath),
  // Every table of one font (a large WOFF2 is only header-scanned).
  readFontFacts: (assetPath) => ipcRenderer.invoke("assets:read-font", assetPath),
  // Drag a card out as a real file drop. Main decides WHAT is dropped (a
  // glTF becomes OBJ + MTL, everything else is the file itself); the renderer
  // only names the asset and offers its thumbnail as the drag image.
  prepareDrag: (assetPath) => ipcRenderer.invoke("drag:prepare", assetPath),
  startDrag: (assetPath, icon) => ipcRenderer.invoke("drag:start", { assetPath, icon }),
  reveal: (assetPath) => ipcRenderer.invoke("assets:reveal", assetPath),
  copyPath: (assetPath) => ipcRenderer.invoke("assets:copy-path", assetPath),
  exportForUnity: (opts) => ipcRenderer.invoke("assets:export-unity", opts || {}),
  exportBatch: (opts) => ipcRenderer.invoke("assets:export-batch", opts || {}),
  saveImage: (dataUrl, suggestName) =>
    ipcRenderer.invoke("assets:save-image", { dataUrl, suggestName }),
  // useStoredDir asks main to write into the standing crop folder instead of
  // opening a dialog. The renderer cannot say WHERE that is -- main resolves
  // it -- so this cannot become "write these bytes to any path".
  saveBytes: (bytes, suggestName, kind, useStoredDir) =>
    ipcRenderer.invoke("assets:save-bytes", { bytes, suggestName, kind, useStoredDir }),
  pickCropDir: () => ipcRenderer.invoke("audio:pick-crop-dir"),
  clearCropDir: () => ipcRenderer.invoke("audio:clear-crop-dir"),
  saveText: (text, suggestName, kind) =>
    ipcRenderer.invoke("assets:save-text", { text, suggestName, kind }),
  getFolders: () => ipcRenderer.invoke("app:folders"),
  // The home page's history. Main writes it from successful scans; the
  // renderer can only read it, forget one row, or clear it.
  recentFolders: () => ipcRenderer.invoke("app:recent-folders"),
  forgetFolder: (dir) => ipcRenderer.invoke("app:forget-folder", dir),
  clearRecent: () => ipcRenderer.invoke("app:clear-recent"),
  // The path of a folder dropped from Explorer (File.path is gone in modern
  // Electron). It only names a folder to open; main still checks it is one.
  droppedPath: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch (_) {
      return null;
    }
  },

  getThumb: (key) => ipcRenderer.invoke("cache:get-thumb", key),
  thumbKeys: () => ipcRenderer.invoke("cache:thumb-keys"),
  putThumb: (key, dataUrl) => ipcRenderer.invoke("cache:put-thumb", { key, dataUrl }),
  getPeaks: (key) => ipcRenderer.invoke("cache:get-peaks", key),
  putPeaks: (key, peaks) => ipcRenderer.invoke("cache:put-peaks", { key, peaks }),

  getSettings: () => ipcRenderer.invoke("app:get-settings"),
  setSettings: (patch) => ipcRenderer.invoke("app:set-settings", patch),

  onAssetsChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("assets:changed", handler);
    return () => ipcRenderer.removeListener("assets:changed", handler);
  },

  onExportProgress: (cb) => {
    const handler = (_evt, info) => cb(info);
    ipcRenderer.on("export:progress", handler);
    return () => ipcRenderer.removeListener("export:progress", handler);
  },
});

contextBridge.exposeInMainWorld("appWindow", {
  isMaximized: () => ipcRenderer.invoke("win:is-maximized"),
  minimize: () => ipcRenderer.send("win:minimize"),
  close: () => ipcRenderer.send("win:close"),
  toggleMaximize: () => ipcRenderer.send("win:toggle-maximize"),
  onMaximizedChange: (cb) => {
    const handler = (_evt, value) => cb(value);
    ipcRenderer.on("win:maximized", handler);
    return () => ipcRenderer.removeListener("win:maximized", handler);
  },
});
