const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("clearview", {
  getHistory:   () => ipcRenderer.invoke("history:get"),
  addHistory:   (entry) => ipcRenderer.invoke("history:add", entry),
  clearHistory: () => ipcRenderer.invoke("history:clear"),

  getTranscript:  (url) => ipcRenderer.invoke("transcript:fetch", url),
  saveTranscript: (payload) => ipcRenderer.invoke("transcript:save", payload),
  copyToClipboard: (text) => ipcRenderer.invoke("clipboard:copy", text),

  showHeaderMenu: () => ipcRenderer.send("window:header-menu"),

  // Recovery from a YouTube session that has been flagged. See the recovery
  // ladder in index.html and the matching handlers in main.js.
  resetYouTubeSession: () => ipcRenderer.invoke("youtube:reset-session"),
  getAdBlock: () => ipcRenderer.invoke("adblock:get"),
  setAdBlock: (enabled) => ipcRenderer.invoke("adblock:set", enabled),
  onAdBlockChanged: (cb) => ipcRenderer.on("adblock:changed", (_e, on) => cb(on)),
  onResetRequest: (cb) => ipcRenderer.on("youtube:reset-request", () => cb()),

  // TEMP: F9 vid-mode layout diagnostic (removed once vid mode is settled).
  saveDiag: (text) => ipcRenderer.invoke("diag:save", text),

  // F11/Escape relayed by the main process while a webview owns keyboard
  // focus (the host page never sees keydown in that case).
  onVideoModeKey: (cb) => ipcRenderer.on("video-mode:key", (_e, key) => cb(key)),
});
