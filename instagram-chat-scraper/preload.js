// preload.js -- the only bridge between the sandboxed renderer and main.
// A narrow API; main validates every argument again and never takes a file
// path from this side (exports are addressed by run id).

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("igcs", {
  getTheme: () => ipcRenderer.sendSync("get-theme"),
  init: () => ipcRenderer.invoke("app:init"),
  setSettings: (patch) => ipcRenderer.invoke("app:set-settings", patch),
  pickOutDir: () => ipcRenderer.invoke("out:pick"),
  openOutDir: () => ipcRenderer.invoke("out:open"),
  igState: () => ipcRenderer.invoke("ig:state"),
  inbox: (refresh) => ipcRenderer.invoke("ig:inbox", !!refresh),
  goto: (where) => ipcRenderer.invoke("ig:goto", where),
  nav: (what) => ipcRenderer.invoke("ig:nav", what),
  focus: (on) => ipcRenderer.invoke("ig:focus", on),
  signOut: () => ipcRenderer.invoke("ig:sign-out"),
  start: (req) => ipcRenderer.invoke("scrape:start", req),
  cancel: () => ipcRenderer.invoke("scrape:cancel"),
  status: () => ipcRenderer.invoke("scrape:status"),
  runs: () => ipcRenderer.invoke("run:list"),
  loadRun: (id) => ipcRenderer.invoke("run:load", id),
  openRun: (id, kind) => ipcRenderer.invoke("run:open", id, kind),
  exportRun: (id, format) => ipcRenderer.invoke("run:export", id, format),
  forgetRun: (id) => ipcRenderer.invoke("run:forget", id),
  onIgState: (cb) => ipcRenderer.on("ig:state", (e, st) => cb(st)),
  onProgress: (cb) => ipcRenderer.on("scrape:progress", (e, job) => cb(job)),
  onInbox: (cb) => ipcRenderer.on("ig:inbox", (e, inbox) => cb(inbox)),
});
