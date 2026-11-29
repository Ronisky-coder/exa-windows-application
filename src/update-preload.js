'use strict';
// The Exa page may do one thing here: ask this app to install an update from Openwist's own address (main.js checks who is asking).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ExaDesktopUpdater', {
  install: (url) => ipcRenderer.invoke('update:install', String(url)),
  onState: (cb) => { ipcRenderer.on('update:state', (_e, s) => { try { cb(s.state, s.pct, s.msg); } catch (_) {} }); },
});
