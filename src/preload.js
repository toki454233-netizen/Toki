const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('flowAPI', {
  windowMinimize: () => ipcRenderer.send('win:minimize'),
  windowMaximize: () => ipcRenderer.send('win:maximize'),
  windowClose: () => ipcRenderer.send('win:close'),
  setWindowIcon: (iconFile) => ipcRenderer.send('win:set-icon', iconFile),
  pickWallpaper: () => ipcRenderer.invoke('theme:pick-wallpaper'),
  getFilePath: (file) => webUtils.getPathForFile(file),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (partial) => ipcRenderer.invoke('config:save', partial),
  selectDir: (title) => ipcRenderer.invoke('dialog:select-dir', title),
  selectImages: (opts) => ipcRenderer.invoke('dialog:select-images', opts),
  importLocalSpreadsheet: (filePath) => ipcRenderer.invoke('files:import-spreadsheet', filePath),
  getCacheStats: () => ipcRenderer.invoke('cache:get-stats'),
  changeCacheDir: (dir) => ipcRenderer.invoke('cache:change-dir', dir),
  cleanCache: () => ipcRenderer.invoke('cache:clean'),
  scanRefImages: (dirPath) => ipcRenderer.invoke('ref:scan', dirPath),
  batchRenameFiles: (items) => ipcRenderer.invoke('files:batch-rename', items),
  saveImageBuffer: (payload) => ipcRenderer.invoke('files:save-image', payload),
  undoColorBatch: () => ipcRenderer.invoke('files:color-undo'),
  openPath: (targetPath) => ipcRenderer.invoke('shell:open-path', targetPath),

  fetchSheetTasks: (params) => ipcRenderer.invoke('sheets:fetch', params),
  fetchCloudPrompts: (url) => ipcRenderer.invoke('sheets:fetch-cloud-prompts', url),

  addAccount: (acc) => ipcRenderer.invoke('flow:add-account', acc),
  importFlowCookies: (rawText) => ipcRenderer.invoke('flow:import-cookies', rawText),
  deleteAccount: (id) => ipcRenderer.invoke('flow:delete-account', id),
  clearCooldown: (id) => ipcRenderer.invoke('flow:clear-cooldown', id),
  updateAccount: (payload) => ipcRenderer.invoke('flow:update-account', payload),
  exportFlowAccounts: () => ipcRenderer.invoke('flow:export-accounts'),
  onExportProgress: (cb) => ipcRenderer.on('pool:export-progress', (_, data) => cb(data)),
  checkFlowPool: () => ipcRenderer.invoke('flow:check-pool'),
  openLoginWindow: (id) => ipcRenderer.invoke('flow:open-login', id),

  startBatch: (payload) => ipcRenderer.invoke('flow:start-batch', payload),
  appendBatch: (payload) => ipcRenderer.invoke('flow:append-batch', payload),
  stopBatch: () => ipcRenderer.invoke('flow:stop-batch'),

  addGptAccount: (acc) => ipcRenderer.invoke('gpt:add-account', acc),
  importGptTsv: () => ipcRenderer.invoke('gpt:import-tsv'),
  deleteGptAccount: (id) => ipcRenderer.invoke('gpt:delete-account', id),
  clearGptCooldown: (id) => ipcRenderer.invoke('gpt:clear-cooldown', id),
  updateGptAccount: (payload) => ipcRenderer.invoke('gpt:update-account', payload),
  checkGptPool: () => ipcRenderer.invoke('gpt:check-pool'),
  openGptLoginWindow: (id) => ipcRenderer.invoke('gpt:open-login', id),
  startGptBatch: (payload) => ipcRenderer.invoke('gpt:start-batch', payload),
  appendGptBatch: (payload) => ipcRenderer.invoke('gpt:append-batch', payload),
  mcpCancelTasks: (payload) => ipcRenderer.invoke('mcp:cancel-tasks', payload),
  stopGptBatch: () => ipcRenderer.invoke('gpt:stop-batch'),

  // 网页出图账号池（engine：gpt / gemini）
  imagePool: (engine, action, arg) => {
    if (!['gpt', 'gemini'].includes(engine)) return Promise.reject(new Error('不认识的账号类型'));
    return ipcRenderer.invoke(`${engine}:${action}`, arg);
  },
  onGeminiAccountsUpdated: (cb) => ipcRenderer.on('gemini:accounts-updated', (_, data) => cb(data)),

  onLog: (cb) => ipcRenderer.on('flow:log', (_, data) => cb(data)),
  onStateChange: (cb) => ipcRenderer.on('flow:state', (_, data) => cb(data)),
  onTaskUpdate: (cb) => ipcRenderer.on('flow:task-update', (_, data) => cb(data)),
  onTaskFailed: (cb) => ipcRenderer.on('flow:task-failed', (_, data) => cb(data)),
  onGptTaskFailed: (cb) => ipcRenderer.on('gpt:task-failed', (_, data) => cb(data)),
  onAccountsUpdated: (cb) => ipcRenderer.on('flow:accounts-updated', (_, data) => cb(data)),
  onGptAccountsUpdated: (cb) => ipcRenderer.on('gpt:accounts-updated', (_, data) => cb(data)),
  onGptImageReady: (cb) => ipcRenderer.on('gpt:image-ready', (_, data) => cb(data)),
  onGptImageUpscaled: (cb) => ipcRenderer.on('gpt:image-upscaled', (_, data) => cb(data)),
  getUpscaleStatus: () => ipcRenderer.invoke('upscale:status'),
  onMcpCommand: (cb) => ipcRenderer.on('mcp:command', (_, data) => cb(data)),
  mcpReply: (payload) => ipcRenderer.invoke('mcp:reply', payload),
  mcpReady: () => ipcRenderer.send('mcp:ready'),
  getMcpInfo: () => ipcRenderer.invoke('mcp:info')
});
