// preload.js -- the only bridge between the sandboxed renderer and main.
// Exposes a narrow API; every request is validated again in main.

"use strict";

const { contextBridge, ipcRenderer, webFrame } = require("electron");

contextBridge.exposeInMainWorld("ccon", {
  getTheme: () => ipcRenderer.sendSync("get-theme"),
  ready: () => ipcRenderer.send("ccon:ready"),
  onBatch: (cb) => {
    ipcRenderer.on("ccon:batch", (e, batch) => cb(batch));
  },
  send: (connId, msg) => ipcRenderer.invoke("ccon:send", connId, msg),
  getStatus: () => ipcRenderer.invoke("ccon:get-status"),
  setPort: (port) => ipcRenderer.invoke("ccon:set-port", port),
  copyText: (text) => ipcRenderer.invoke("ccon:copy-text", text),
  saveSession: (payload) => ipcRenderer.invoke("ccon:session-save", payload),
  listSessions: () => ipcRenderer.invoke("ccon:session-list"),
  loadSession: (name) => ipcRenderer.invoke("ccon:session-load", name),
  deleteSession: (name) => ipcRenderer.invoke("ccon:session-delete", name),
  // page zoom (Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0), as markdown-viewer
  setZoomLevel: (level) => webFrame.setZoomLevel(level),
});
