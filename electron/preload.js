'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopBridge', {
  isDesktop: true,
  hasMica: process.platform === 'win32',
  getUiToken: () => ipcRenderer.sendSync('hub:get-ui-token'),
  setNativeTheme: (theme) => ipcRenderer.invoke('hub:set-theme', theme),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('hub:pick-dir', defaultPath),
  pickExecutable: () => ipcRenderer.invoke('hub:pick-exe'),
  pickIconFile: () => ipcRenderer.invoke('hub:pick-icon'),
  pickAppForIcon: () => ipcRenderer.invoke('hub:pick-app-icon'),
  openFolder: (dirPath) => ipcRenderer.invoke('hub:open-folder', dirPath),
  revealInFolder: (filePath) => ipcRenderer.invoke('hub:reveal-file', filePath),
  openFileExternal: (filePath) => ipcRenderer.invoke('hub:open-file', filePath),
});
