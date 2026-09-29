const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ytTranscript", {
  fetchTranscript: (url) => ipcRenderer.invoke("transcript:fetch", url),
  copyToClipboard: (text) => ipcRenderer.invoke("clipboard:copy", text),
  saveMarkdown: (payload) => ipcRenderer.invoke("file:save", payload),
});
