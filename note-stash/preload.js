const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notestash", {
  listNotes:  () => ipcRenderer.invoke("notes:list"),
  createNote: (type) => ipcRenderer.invoke("notes:create", type),
  readText:   (name) => ipcRenderer.invoke("notes:readText", name),
  writeText:  (name, content) => ipcRenderer.invoke("notes:writeText", { name, content }),
  writeImage: (name, dataUrl) => ipcRenderer.invoke("notes:writeImage", { name, dataUrl }),
  readImage:  (name) => ipcRenderer.invoke("notes:readImage", name),
  renameNote: (oldName, newName) => ipcRenderer.invoke("notes:rename", { oldName, newName }),
  deleteNote: (name) => ipcRenderer.invoke("notes:delete", name),
  reorder:    (names) => ipcRenderer.invoke("notes:reorder", names),
  pathFor:    (name) => ipcRenderer.invoke("notes:pathFor", name),
  copyPath:   (name) => ipcRenderer.invoke("notes:copyPath", name),
  copyImage:  (name) => ipcRenderer.invoke("notes:copyImage", name),
  copyText:   (name) => ipcRenderer.invoke("notes:copyText", name),
  reveal:     (name) => ipcRenderer.invoke("notes:reveal", name),
  readClipboardImage: () => ipcRenderer.invoke("clipboard:readImage"),

  listProfiles:  () => ipcRenderer.invoke("profiles:list"),
  addProfile:    () => ipcRenderer.invoke("profiles:add"),
  switchProfile: (id) => ipcRenderer.invoke("profiles:switch", id),
  removeProfile: (id) => ipcRenderer.invoke("profiles:remove", id),

  undo: () => ipcRenderer.invoke("history:undo"),
  redo: () => ipcRenderer.invoke("history:redo"),

  isAlwaysOnTop:     () => ipcRenderer.invoke("win:is-always-on-top"),
  toggleAlwaysOnTop: () => ipcRenderer.invoke("win:toggle-always-on-top"),
  minimize:       () => ipcRenderer.send("win:minimize"),
  requestClose:   () => ipcRenderer.send("win:request-close"),
  close:          () => ipcRenderer.send("win:close"),
  toggleMaximize: () => ipcRenderer.send("win:toggle-maximize"),
  onBeforeClose:  (cb) => ipcRenderer.on("app:before-close", () => cb()),
});
