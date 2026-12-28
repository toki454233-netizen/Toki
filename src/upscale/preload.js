const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  onJob: (cb) => ipcRenderer.on('job', (_, job) => cb(job)),
  reply: (msg) => ipcRenderer.send('reply', msg)
});
