"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Capture native paths in the isolated world. Renderer arguments are never path grants.
let pendingDrop;
window.addEventListener("drop", (event) => {
  if (!event.isTrusted) return;
  const paths = [];
  pendingDrop = paths;
  setTimeout(() => { if (pendingDrop === paths) pendingDrop = undefined; }, 0);
  for (const file of Array.from(event.dataTransfer?.files ?? []).slice(0, 8)) {
    try {
      const path = webUtils.getPathForFile(file);
      if (path) paths.push(path);
    } catch {
      // Virtual files may not have native paths.
    }
  }
}, true);

const desktopApi = {
  rpc: (method, params = {}) => ipcRenderer.invoke("qling:rpc", { method, params }),

  onEvent: (listener) => {
    const channel = "qling:event";
    const wrapped = (_event, payload) => {
      try {
        listener(payload);
      } catch {
        // isolate renderer listener exceptions
      }
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },

  onComposeText: (listener) => {
    const channel = "qling:compose-text";
    const wrapped = (_event, payload) => {
      try {
        listener(payload);
      } catch {
        // ignore
      }
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },

  onBrowserOpenTab: (listener) => {
    const channel = "qling:browser:open-tab";
    const wrapped = (_event, payload) => {
      try {
        listener(payload);
      } catch {
        // ignore
      }
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },

  captureBrowserPage: (webContentsId) =>
    ipcRenderer.invoke("qling:browser:capture-page", { webContentsId }),

  pickDirectory: () => ipcRenderer.invoke("qling:dialog:pick-directory"),
  pickFiles: () => ipcRenderer.invoke("qling:dialog:pick-files"),
  resolveDroppedFiles: () => {
    const filePaths = pendingDrop ?? [];
    pendingDrop = undefined;
    if (filePaths.length === 0) return Promise.resolve([]);
    return ipcRenderer.invoke("qling:dialog:resolve-dropped-files", { filePaths });
  },
  saveClipboardImage: (dataUrl) =>
    ipcRenderer.invoke("qling:dialog:save-clipboard-image", { dataUrl }),
  saveFile: (defaultName, content) =>
    ipcRenderer.invoke("qling:dialog:save-file", { defaultName, content }),
  revealInFolder: (filePath) =>
    ipcRenderer.invoke("qling:shell:reveal-in-folder", { filePath }),
  openPath: (filePath) =>
    ipcRenderer.invoke("qling:shell:open-path", { filePath }),
  openExternal: (url) =>
    ipcRenderer.invoke("qling:shell:open-external", { url }),

  setThemeOverlay: (theme) =>
    ipcRenderer.invoke("qling:window:set-theme-overlay", { theme }),
  newWindow: () => ipcRenderer.invoke("qling:window:new"),
  openQuickAsk: () => ipcRenderer.invoke("qling:quick-ask:open"),
  sendQuickAskPrompt: (text) =>
    ipcRenderer.invoke("qling:quick-ask:submit", { text }),
  closeQuickAsk: () => ipcRenderer.invoke("qling:quick-ask:close"),

  getDesktopMeta: () => ipcRenderer.invoke("qling:meta"),
};

contextBridge.exposeInMainWorld("qlingDesktop", desktopApi);
