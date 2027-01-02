const { app, BrowserWindow, ipcMain: rawIpcMain, dialog, shell, nativeImage, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const APP_ROOT = path.resolve(__dirname, '..');
// 安装版：程序目录只读，数据放到 %APPDATA%\Toki\data；开发时仍用项目里的 data
const DATA_DIR = app.isPackaged
  ? path.join(app.getPath('userData'), 'data')
  : process.env.TOKI_DEV_DATA_DIR ? path.resolve(process.env.TOKI_DEV_DATA_DIR) : path.join(APP_ROOT, 'data'); // 开发测试可指定临时数据目录
process.env.TOKI_DATA_DIR = DATA_DIR;
// Windows 找程序时默认先看当前文件夹：里面要是有个假的 powershell.exe 就会被运行。关掉这个行为，只从系统路径找
process.env.NoDefaultCurrentDirectoryInExePath = '1';
// 双显卡的 Windows 电脑：浏览器内核默认用弱的集成显卡，网页里要求「高性能」会被忽略，AI 放大会慢很多倍。启动时强制用独立显卡
if (process.platform === 'win32') app.commandLine.appendSwitch('force_high_performance_gpu');

// 只允许开一个 Toki：重复打开时，把已有窗口调到前面，新开的这个直接退出
// 用临时数据目录测试时不参与，免得被正在用的 Toki 挡住；要测这个功能就再加 --user-data-dir
const isolatedTest = !app.isPackaged && !!process.env.TOKI_DEV_DATA_DIR && !app.commandLine.hasSwitch('user-data-dir');
const isFirstInstance = isolatedTest || app.requestSingleInstanceLock();
if (!isFirstInstance) app.exit(0);
app.on('second-instance', () => {
  if (!app.isReady()) return; // 还在启动，窗口马上就出来
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (process.platform === 'darwin') createWindow(); // Mac 关掉窗口后软件还在
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

// 界面指令只认主窗口发来的：其他窗口（例如 AI 放大的隐藏窗口）就算被攻破，也调不到账号和文件接口
let mainContentsId = 0;
const ipcMain = {
  handle: (channel, fn) => rawIpcMain.handle(channel, (e, ...args) => {
    if (e.sender.id !== mainContentsId) throw new Error('只接受主窗口的指令');
    return fn(e, ...args);
  }),
  on: (channel, fn) => rawIpcMain.on(channel, (e, ...args) => { if (e.sender.id === mainContentsId) fn(e, ...args); })
};

const MCP_DIR = app.isPackaged ? path.join(process.resourcesPath, 'mcp') : path.join(APP_ROOT, 'mcp');
const { fetchSheetTasks } = require('./services/sheetsService');
const cacheMove = require('./services/cacheMove');
const configStore = require('./services/configStore');
const renameFiles = require('./services/renameFiles');
const accountExport = require('./services/accountExport');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const GPT_PROFILES_DIR = path.join(DATA_DIR, 'gpt_profiles');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const WALLPAPERS_DIR = path.join(DATA_DIR, 'wallpapers');
const WALLPAPER_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];

let knownWallpaper = '';
function resolveWallpaperUrl(fileName) {
  if (!fileName || typeof fileName !== 'string') return '';
  const safe = path.basename(fileName);
  if (!safe || safe === '.' || safe === '..') return '';
  const full = path.resolve(WALLPAPERS_DIR, safe);
  if (!full.startsWith(WALLPAPERS_DIR + path.sep)) return '';
  // 每次存配置都会走到这里，确认过在的就不再去查硬盘
  if (knownWallpaper !== full) {
    if (!fs.existsSync(full)) return '';
    knownWallpaper = full;
  }
  return pathToFileURL(full).href;
}

// 给界面看的账号：界面只需要知道有没有 Cookie，内容和密码都不给
function publicAccounts(list) {
  return (Array.isArray(list) ? list : []).map(({ loginSecret, ...a }) => ({ ...a, cookiesJson: a.cookiesJson ? 'saved' : '' }));
}

// 给界面看的配置
function publicConfig(cfg) {
  const out = { ...cfg, accounts: publicAccounts(cfg.accounts), gptAccounts: publicAccounts(cfg.gptAccounts), geminiAccounts: publicAccounts(cfg.geminiAccounts), arenaAccounts: publicAccounts(cfg.arenaAccounts) };
  if (cfg.theme && typeof cfg.theme === 'object') {
    out.theme = { ...cfg.theme, wallpaperUrl: resolveWallpaperUrl(cfg.theme.wallpaperFile) };
  }
  return out;
}

function pruneWallpapers(keepFile) {
  try {
    if (!fs.existsSync(WALLPAPERS_DIR)) return;
    const keep = keepFile ? path.basename(String(keepFile)) : '';
    for (const name of fs.readdirSync(WALLPAPERS_DIR)) {
      if (name !== keep) {
        try { fs.rmSync(path.join(WALLPAPERS_DIR, name), { force: true }); } catch {}
      }
    }
  } catch {}
}

const DEFAULT_CONFIG = {
  spreadsheetId: '',
  sheetName: '',
  assignee: '',
  groupSize: 20,
  batchSubmitSize: 5,
  flowUnusualCooldownHours: 1,
  flowConcurrency: 2,
  gptConcurrency: 4,
  gptAiUpscale: 'off', // GPT 出图后 AI 放大：off / fast / fine，默认关闭
  mcpEnabled: false, // 允许 AI 软件（MCP）控制 Toki，默认关闭
  flowModel: 'Nano Banana 2.1',
  flowOutputCount: 1,
  flowAspectRatio: '9:16',
  pipelineFlowOutputCount: 3,
  groupByDate: true,
  showBrowser: false,
  flowUrl: 'https://labs.google/fx/tools/flow',
  refImagesDir: '',
  cacheDir: '',
  outputDir: app.isPackaged ? path.join(app.getPath('pictures'), 'Toki 输出图片') : path.join(APP_ROOT, '输出图片'),
  accounts: [],
  gptAccounts: [],
  geminiAccounts: [],
  geminiConcurrency: 2,
  arenaAccounts: [], // 只有账号池，还不能出图
  flowEngine: 'flow', // 批量 Flow 页用哪个账号池出图：flow / gemini
  savedGptTasks: [],
  builtinGroups: [],
  groupRefMap: {},
  theme: {
    mode: 'dark',
    bg: '#0d1829',
    sidebarBg: '#0f1c30',
    panel: '#15253e',
    panel2: '#1c3050',
    primary: '#3b82f6',
    accent2: '#06b6d4',
    text: '#e6effa',
    muted: '#8da3c2',
    border: '#243a5e',
    inputBg: '#0e1a2d',
    particleType: 'snow',
    particleCount: 28,
    iconFile: 'cat-paw-minimal.png',
    catStyle: 'grey-tabby'
  }
};

function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  fs.mkdirSync(GPT_PROFILES_DIR, { recursive: true });
}

function encryptSecret(plain) {
  if (!plain || typeof plain !== 'string') return plain || '';
  if (plain.startsWith('enc:')) return plain;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {}
  return plain;
}

function decryptSecret(val) {
  if (!val || typeof val !== 'string') return val || '';
  if (!val.startsWith('enc:')) return val;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(val.slice(4), 'base64'));
    }
  } catch {}
  return '';
}

// 同一份 Cookie 只加密一次：每次存配置都重新加密几十个号很慢
const encCache = new Map();
function encryptCached(plain) {
  if (!encCache.has(plain)) {
    if (encCache.size > 500) encCache.clear();
    encCache.set(plain, encryptSecret(plain));
  }
  return encCache.get(plain);
}

function transformAccountCookies(list, fn) {
  if (!Array.isArray(list)) return [];
  return list.map((acc) => (acc && acc.cookiesJson ? { ...acc, cookiesJson: fn(acc.cookiesJson) } : acc));
}

// 配置只在启动时读一次硬盘，之后都用内存里这份；存的时候在后台写。
// 数据可能放在移动硬盘上，硬盘休眠或忙的时候一次读写要好几秒，在这里直接等的话整个窗口会冻住
let configCache = null;
let configDirty = false;
let configSaving = null;

function loadConfig() {
  if (!configCache) configCache = readConfigFile();
  return structuredClone(configCache);
}

function readConfigFile() {
  ensureDataDirs();
  // 读不出来时用自动备份；备份也没有就直接报错，绝不能当成全新安装，否则下次保存会把账号清空
  const raw = configStore.read(CONFIG_PATH);
  if (!raw) {
    configStore.write(CONFIG_PATH, DEFAULT_CONFIG);
    return structuredClone(DEFAULT_CONFIG);
  }
  const cfg = { ...structuredClone(DEFAULT_CONFIG), ...raw };
  const hadPlaintext = [...(cfg.accounts || []), ...(cfg.gptAccounts || []), ...(cfg.geminiAccounts || []), ...(cfg.arenaAccounts || [])].some(
    (a) => a && a.cookiesJson && !String(a.cookiesJson).startsWith('enc:')
  );
  // 解不开的（加密钥匙丢了、换了电脑）原样留着：当成空的话，下次存配置就把它永远抹掉了
  const decryptCookie = (v) => decryptSecret(v) || v;
  cfg.accounts = transformAccountCookies(cfg.accounts, decryptCookie);
  cfg.gptAccounts = transformAccountCookies(cfg.gptAccounts, decryptCookie);
  cfg.geminiAccounts = transformAccountCookies(cfg.geminiAccounts, decryptCookie);
  cfg.arenaAccounts = transformAccountCookies(cfg.arenaAccounts, decryptCookie);
  if (hadPlaintext && safeStorage.isEncryptionAvailable()) {
    configStore.write(CONFIG_PATH, configForDisk(cfg));
  }
  return cfg;
}

function configForDisk(config) {
  return {
    ...config,
    accounts: transformAccountCookies(config.accounts, encryptCached),
    gptAccounts: transformAccountCookies(config.gptAccounts, encryptCached),
    geminiAccounts: transformAccountCookies(config.geminiAccounts, encryptCached),
    arenaAccounts: transformAccountCookies(config.arenaAccounts, encryptCached)
  };
}

// 马上生效，写硬盘在后台做，连着存几次会合并。要确认真的存进去了就 await 它，没存上会报错
function saveConfig(config) {
  configCache = structuredClone(config);
  configDirty = true;
  if (!configSaving) {
    configSaving = writePendingConfig();
    configSaving.catch((e) => sendToUI('flow:log', { time: new Date().toTimeString().slice(0, 8), level: 'error', message: `配置没存上：${e.message}` }));
  }
  return configSaving;
}

async function writePendingConfig() {
  try {
    while (configDirty) {
      configDirty = false;
      await configStore.writeAsync(CONFIG_PATH, configForDisk(configCache));
    }
  } catch (e) {
    configDirty = true; // 下次存或退出时再试
    throw e;
  } finally {
    configSaving = null;
  }
}

function scanRefImages(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const exts = new Set(['.png', '.jpg', '.jpeg', '.webp']);
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && exts.has(path.extname(e.name).toLowerCase()))
    .map((e) => ({
      name: e.name,
      path: path.join(dirPath, e.name)
    }));
}

let mainWindow = null;
let flowManager = null;
let gptManager = null;
let geminiManager = null;
let arenaManager = null;

let profileDirsReady = '';
function getActiveProfileDirs(cfgOverride) {
  const cfg = cfgOverride || loadConfig();
  const base = (cfg.cacheDir && cfg.cacheDir.trim()) || DATA_DIR;
  const flowDir = path.join(base, 'profiles');
  const gptDir = path.join(base, 'gpt_profiles');
  const geminiDir = path.join(base, 'gemini_profiles');
  const arenaDir = path.join(base, 'arena_profiles');
  if (profileDirsReady !== base) {
    for (const d of [flowDir, gptDir, geminiDir, arenaDir]) fs.mkdirSync(d, { recursive: true });
    profileDirsReady = base;
  }
  return { base, flowDir, gptDir, geminiDir, arenaDir };
}

function getFlowManager() {
  const { flowDir } = getActiveProfileDirs();
  if (!flowManager) {
    const { FlowAutomationManager } = require('./services/flowRunner');
    flowManager = new FlowAutomationManager({
      profilesDir: flowDir,
      onLog: (entry) => sendToUI('flow:log', entry),
      onStateChange: (ev) => sendToUI('flow:state', ev)
    });
  } else {
    flowManager.profilesDir = flowDir;
  }
  return flowManager;
}

// ---------------- AI 软件控制（MCP） ----------------
// Toki 在 127.0.0.1 上开一个随机端口，只接受带口令的请求；口令每次启动随机生成，写在数据目录的 mcp.json 里。
// MCP 程序（mcp/toki-mcp.js）读这个文件，把 AI 软件的指令转过来。出图类指令交给界面执行，所以界面上能看到全部任务。
const http = require('http');
const crypto = require('crypto');
let controlServer = null;
let controlToken = '';
const mcpPending = new Map();
const MCP_INFO_FILE = path.join(DATA_DIR, 'mcp.json');
const MCP_MAX_PROMPTS = 500;

function startControlServer() {
  if (controlServer) return;
  controlToken = crypto.randomBytes(32).toString('hex');
  const server = http.createServer((req, res) => handleControlRequest(req, res).catch((e) => sendJson(res, 500, { ok: false, error: e.message })));
  server.on('error', (e) => sendToUI('flow:log', { time: new Date().toTimeString().slice(0, 8), level: 'error', message: `AI 控制接口启动失败：${e.message}` }));
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    ensureDataDirs();
    fs.writeFileSync(MCP_INFO_FILE, JSON.stringify({ port, token: controlToken, pid: process.pid, startedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
    try { fs.writeFileSync(path.join(DATA_DIR, 'mcp-tools.json'), JSON.stringify({ tools: require('./services/mcpTools').TOOLS }), 'utf8'); } catch {}
  });
  controlServer = server;
}

function stopControlServer() {
  if (controlServer) {
    try { controlServer.close(); } catch {}
    controlServer = null;
  }
  controlToken = '';
  try { fs.rmSync(MCP_INFO_FILE, { force: true }); } catch {}
  for (const p of mcpPending.values()) p.reject(new Error('Toki 已关闭 AI 控制'));
  mcpPending.clear();
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  // 每次都断开连接：被拒绝的请求可能还没读完，不能让同一个连接继续复用
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(body);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function handleControlRequest(req, res) {
  const port = controlServer && controlServer.address() && controlServer.address().port;
  // 浏览器发来的请求一律拒绝（防止网页偷偷调用本机接口）；Host 必须是本机这个端口（防 DNS 重绑定）
  if (req.headers.origin || req.headers.referer) return sendJson(res, 403, { ok: false, error: 'forbidden' });
  if (req.headers.host !== `127.0.0.1:${port}`) return sendJson(res, 403, { ok: false, error: 'bad host' });
  if (req.method !== 'POST' || req.url !== '/mcp') return sendJson(res, 404, { ok: false, error: 'not found' });
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!controlToken || !safeEqual(auth, controlToken)) return sendJson(res, 401, { ok: false, error: '口令不对' });
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { ok: false, error: 'json only' });
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: '请求太大' });
    chunks.push(c);
  }
  let msg;
  try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const reply = await handleMcpMessage(msg);
  if (!reply) {
    res.writeHead(204, { Connection: 'close' });
    return res.end();
  }
  sendJson(res, 200, reply);
}

// MCP（JSON-RPC 2.0）消息处理
async function handleMcpMessage(msg, { tools, instructions, run = runControlCommand } = {}) {
  const { SERVER_INFO, SUPPORTED_PROTOCOLS, INSTRUCTIONS, TOOLS, TOOL_TO_CMD } = require('./services/mcpTools');
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: (msg && msg.id) ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      return ok({ protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: instructions || INSTRUCTIONS });
    }
    case 'ping':
      return isNotification ? null : ok({});
    case 'tools/list':
      return ok({ tools: tools || TOOLS });
    case 'tools/call': {
      const cmd = TOOL_TO_CMD[params && params.name];
      if (!cmd) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params && params.name}` } };
      try {
        const result = await run(cmd, (params && params.arguments && typeof params.arguments === 'object') ? params.arguments : {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result && typeof result === 'object' && !Array.isArray(result) ? result : { result } });
      } catch (e) {
        return ok({ isError: true, content: [{ type: 'text', text: `Toki 执行失败：${e.message}` }] });
      }
    }
    default:
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

// ---------------- 云端 AI 控制（经 Cloudflare 临时通道） ----------------
const cloudBridgeLib = require('./services/cloudBridge');
const cloudOptions = { tools: cloudBridgeLib.CLOUD_TOOLS, instructions: cloudBridgeLib.INSTRUCTIONS, run: cloudBridgeLib.createCloudRunner((cmd, args) => runControlCommand(cmd, args)) };
const cloudBridge = cloudBridgeLib.createCloudBridge({
  dataDir: DATA_DIR,
  handle: (msg) => handleMcpMessage(msg, cloudOptions),
  onChange: () => sendToUI('cloud:changed', cloudBridge.info())
});
ipcMain.handle('cloud:set', (_, on) => {
  if (on) cloudBridge.start();
  else cloudBridge.stop();
  return cloudBridge.info();
});
ipcMain.handle('cloud:info', () => cloudBridge.info());

// 界面加载完、注册好监听后会发 mcp:ready；在那之前收到的指令先等一会儿
let rendererReady = false;
let rendererReadyWaiters = [];
ipcMain.on('mcp:ready', () => {
  rendererReady = true;
  rendererReadyWaiters.forEach((fn) => fn());
  rendererReadyWaiters = [];
});
function waitRendererReady(ms) {
  if (rendererReady) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Toki 界面还没加载好，请稍后再试')), ms);
    rendererReadyWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
}

async function askRenderer(cmd, args, timeoutMs = 30000) {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Toki 窗口没有打开');
  await waitRendererReady(20000);
  const reqId = crypto.randomBytes(8).toString('hex');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { mcpPending.delete(reqId); reject(new Error('Toki 界面没有响应')); }, timeoutMs);
    mcpPending.set(reqId, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    sendToUI('mcp:command', { reqId, cmd, args });
  });
}

ipcMain.handle('mcp:reply', (_, { reqId, ok, result, error }) => {
  const p = mcpPending.get(reqId);
  if (!p) return;
  mcpPending.delete(reqId);
  if (ok) p.resolve(result);
  else p.reject(new Error(error || '执行失败'));
});

ipcMain.handle('mcp:info', () => ({
  enabled: Boolean(controlServer),
  psExe: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  psScript: path.join(MCP_DIR, 'toki-mcp.ps1'),
  nodeScript: path.join(MCP_DIR, 'toki-mcp.js'),
  platform: process.platform,
  isPackaged: app.isPackaged
}));

// 检查 AI 传来的提示词和底图
function cleanPrompts(list) {
  if (!Array.isArray(list)) throw new Error('prompts 必须是列表');
  if (list.length === 0) throw new Error('prompts 是空的');
  if (list.length > MCP_MAX_PROMPTS) throw new Error(`一次最多 ${MCP_MAX_PROMPTS} 条`);
  return list.map((x, i) => {
    const prompt = String(typeof x === 'string' ? x : (x && x.prompt) || '').trim();
    if (!prompt) throw new Error(`第 ${i + 1} 条提示词是空的`);
    if (prompt.length > 20000) throw new Error(`第 ${i + 1} 条提示词太长（超过 2 万字）`);
    const name = String((x && typeof x === 'object' && x.name) || '').trim().slice(0, 80);
    return { prompt, name };
  });
}
function cleanRefImages(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('ref_images 必须是列表');
  if (list.length > 10) throw new Error('底图最多 10 张');
  return list.map((p) => {
    const abs = path.resolve(String(p || ''));
    // 光是检查 \\电脑名\… 这种文件在不在，Windows 就会拿登录凭据去连那台电脑，所以先拦下
    if (/^\\\\/.test(abs)) throw new Error(`底图要用本机路径，不能用网络共享地址：${p}`);
    if (String(p).includes('\0') || !IMAGE_EXT_RE.test(abs) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`底图不存在或不是图片：${p}`);
    return abs;
  });
}
async function promptsFromSheet(sheet) {
  const res = await fetchCloudPrompts(String(sheet.url || ''));
  const cols = res.columns || [];
  let items;
  if (Array.isArray(sheet.columns) && sheet.columns.length > 0) {
    items = [];
    sheet.columns.forEach((n) => {
      const c = cols[Number(n) - 1];
      if (!c) throw new Error(`表格没有第 ${n} 个提示词列（一共 ${cols.length} 列）`);
      c.items.forEach((it) => items.push({ ...it, ci: n }));
    });
    items.sort((a, b) => a.row - b.row || a.ci - b.ci);
  } else if (cols.length >= 2) {
    throw new Error(`这张表有 ${cols.length} 个提示词列，请用 columns 指定要哪几列（先用 toki_read_sheet 查看）`);
  } else {
    items = cols.length === 1 ? cols[0].items : res.items || [];
  }
  return items.map((it) => ({ prompt: it.prompt, name: it.seq || '' }));
}

async function runControlCommand(cmd, args) {
  switch (cmd) {
    case 'ping':
      return { pong: true };
    case 'list_accounts': {
      const cfg = loadConfig();
      const now = Date.now();
      const view = (a) => ({
        name: a.name,
        status: a.invalid ? '未登录/失效' : a.cooldownUntil && new Date(a.cooldownUntil).getTime() > now ? `冷却到 ${a.cooldownUntil}` : '可用',
        generated: a.generatedCount || 0
      });
      return { flow: (cfg.accounts || []).map(view), gemini: (cfg.geminiAccounts || []).map(view), gpt: (cfg.gptAccounts || []).map(view) };
    }
    case 'read_sheet': {
      const res = await fetchCloudPrompts(String(args.url || ''));
      const cols = (res.columns || []).map((c, i) => ({
        column: i + 1,
        header: c.header,
        count: c.count,
        avg_length: c.avgLen,
        sample_names: c.items.slice(0, 3).map((x) => x.seq),
        sample_prompt: String((c.items[0] && c.items[0].prompt) || '').slice(0, 300)
      }));
      return { prompt_columns: cols, single_column_count: cols.length === 0 ? (res.items || []).length : undefined };
    }
    case 'gpt_generate':
    case 'flow_generate': {
      const prompts = args.sheet ? await promptsFromSheet(args.sheet) : cleanPrompts(args.prompts);
      cleanPrompts(prompts);
      const refImages = cleanRefImages(args.ref_images);
      const payload = { prompts, refImages, folder: String(args.folder || args.group_name || '').trim().slice(0, 60) };
      return await askRenderer(cmd, payload);
    }
    case 'status':
    case 'get_job':
    case 'stop':
      return await askRenderer(cmd, args);
    default:
      throw new Error(`不认识的指令：${cmd}`);
  }
}

// ---------------- AI 放大 ----------------
let upscaler = null;
function getUpscaler() {
  if (!upscaler) {
    const { Upscaler } = require('./services/upscaler');
    upscaler = new Upscaler({
      modelDir: path.join(ASSETS_DIR, 'upscale'),
      onLog: (entry) => sendToUI('flow:log', entry),
      onDone: (job) => sendToUI('gpt:image-upscaled', job),
      onChange: (st) => sendToUI('upscale:changed', st)
    });
  }
  return upscaler;
}

function maybeUpscale({ filePath, taskId, seq }) {
  if (!filePath || String(taskId || '').startsWith('lv_hero_')) return; // 多镜头首图要当参考图用，不放大
  const mode = loadConfig().gptAiUpscale;
  if (mode === 'fast' || mode === 'fine') getUpscaler().enqueue({ filePath, mode, taskId, seq });
}

ipcMain.handle('upscale:set', async (_, mode) => {
  const next = ['fast', 'fine'].includes(mode) ? mode : 'off';
  saveConfig({ ...loadConfig(), gptAiUpscale: next });
  if (next === 'off') {
    if (upscaler) upscaler.stop();
    return { mode: next };
  }
  try {
    await getUpscaler().prepare(next);
    return { mode: loadConfig().gptAiUpscale };
  } catch (e) {
    if (loadConfig().gptAiUpscale !== next) return { mode: loadConfig().gptAiUpscale }; // 检查期间用户自己改了
    saveConfig({ ...loadConfig(), gptAiUpscale: 'off' });
    return { mode: 'off', error: e.message };
  }
});

function getGptManager() {
  const { gptDir } = getActiveProfileDirs();
  if (!gptManager) {
    const { GptAutomationManager } = require('./services/gptRunner');
    gptManager = new GptAutomationManager({
      profilesDir: gptDir,
      onLog: (entry) => sendToUI('flow:log', entry),
      onStateChange: (ev) => sendToUI('flow:state', ev)
    });
  } else {
    gptManager.profilesDir = gptDir;
  }
  return gptManager;
}

// 登录窗口自己认出了有没有登录上：记进账号里，再告诉界面
function onPoolState(engine) {
  const { key } = POOLS[engine];
  return (ev) => {
    if (ev.type === `${engine}-login-state`) {
      const latest = loadConfig();
      latest[key] = latest[key].map((a) => (a.id === ev.accountId ? { ...a, loggedIn: ev.ok, invalid: !ev.ok } : a));
      saveConfig(latest);
      sendToUI(`${engine}:accounts-updated`, latest[key]);
    }
    sendToUI('flow:state', ev);
  };
}

function getArenaManager() {
  const { arenaDir } = getActiveProfileDirs();
  if (!arenaManager) {
    const { ArenaAccountManager } = require('./services/arenaAccounts');
    arenaManager = new ArenaAccountManager({ profilesDir: arenaDir, onLog: (entry) => sendToUI('flow:log', entry), onStateChange: onPoolState('arena') });
  } else {
    arenaManager.profilesDir = arenaDir;
  }
  return arenaManager;
}

function getGeminiManager() {
  const { geminiDir } = getActiveProfileDirs();
  if (!geminiManager) {
    const { GeminiAutomationManager } = require('./services/geminiRunner');
    geminiManager = new GeminiAutomationManager({
      profilesDir: geminiDir,
      onLog: (entry) => sendToUI('flow:log', entry),
      onStateChange: onPoolState('gemini')
    });
  } else {
    geminiManager.profilesDir = geminiDir;
  }
  return geminiManager;
}

// 界面崩溃或重新加载时，靠这里把任务接回来：界面定时交一份快照，之后的进度主进程自己记着
const session = { snapshot: null, seq: 0, updates: new Map(), images: new Map(), logs: [] };

function rememberForUI(channel, payload) {
  if (channel === 'flow:log') {
    session.logs.push(payload);
    if (session.logs.length > 300) session.logs.shift();
    return payload;
  }
  const store = channel === 'flow:task-update' ? session.updates : channel === 'gpt:image-ready' ? session.images : null;
  if (!store) return payload;
  const stamped = { ...payload, _n: ++session.seq };
  store.set(payload.taskId, stamped);
  return stamped;
}

function sendToUI(channel, payload) {
  const data = rememberForUI(channel, channel.endsWith(':accounts-updated') ? publicAccounts(payload) : payload);
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()) return;
  mainWindow.webContents.send(channel, data);
}

ipcMain.on('session:save', (_, { seq, data } = {}) => {
  if (typeof data !== 'string') return;
  session.snapshot = data;
  for (const store of [session.updates, session.images]) {
    for (const [id, ev] of store) if (ev._n <= seq) store.delete(id);
  }
});

ipcMain.handle('session:restore', () => ({
  snapshot: session.snapshot,
  seq: session.seq,
  updates: [...session.updates.values()],
  images: [...session.images.values()],
  logs: session.snapshot ? session.logs : [],
  running: { flow: Boolean(flowManager && flowManager.isRunning), gpt: Boolean(gptManager && gptManager.isRunning), gemini: Boolean(geminiManager && geminiManager.isRunning) }
}));

// 崩溃记录只写时间、原因和内存，不写任务内容
function logCrash(text) {
  fs.promises.appendFile(path.join(DATA_DIR, '崩溃记录.txt'), `${new Date().toLocaleString('zh-CN', { hour12: false })}  ${text}\r\n`).catch(() => {});
}

// 每 5 秒问一次界面还在不在，连续 6 次（30 秒）没回话就重新加载。弹着确认框时界面本来就会停住，不算
const HANG_MAX_MISSED = 6;
let missedPings = 0;
let dialogOpen = false;
ipcMain.on('session:pong', () => { missedPings = 0; });
ipcMain.on('session:dialog', (_, open) => { dialogOpen = Boolean(open); missedPings = 0; });

const recentCrashes = [];
function watchRenderer(win) {
  const wc = win.webContents;
  const pinger = setInterval(() => {
    if (win.isDestroyed()) return;
    if (!rendererReady || dialogOpen || wc.isDevToolsOpened()) { missedPings = 0; return; }
    if (missedPings >= HANG_MAX_MISSED) {
      missedPings = 0;
      logCrash('界面卡死超过 30 秒，重新加载');
      wc.forcefullyCrashRenderer(); // 接着会走下面的崩溃恢复
      return;
    }
    missedPings += 1;
    wc.send('session:ping');
  }, 5000);
  win.on('closed', () => clearInterval(pinger));
  wc.on('render-process-gone', async (_, details) => {
    dialogOpen = false;
    if (details.reason === 'clean-exit' || win.isDestroyed()) return;
    rendererReady = false;
    for (const p of mcpPending.values()) p.reject(new Error('Toki 界面刚才崩了，正在恢复。请先用 toki_status 看任务有没有加进去，再决定要不要重发'));
    mcpPending.clear();
    logCrash(`界面崩溃（${details.reason}，代码 ${details.exitCode}），电脑剩余内存 ${Math.round(require('os').freemem() / 1048576)} MB`);
    const now = Date.now();
    while (recentCrashes.length && now - recentCrashes[0] > 5 * 60 * 1000) recentCrashes.shift();
    recentCrashes.push(now);
    if (recentCrashes.length > 3) {
      // 一直崩就不再自动重来，免得没完没了
      const { response } = await dialog.showMessageBox(win, { type: 'error', title: 'Toki', message: 'Toki 界面 5 分钟内崩了好几次', detail: '出图没有停，还在后台跑。可以再试一次，或者关掉 Toki 重新打开。', buttons: ['再试一次', '关闭 Toki'], defaultId: 0, cancelId: 0, noLink: true });
      if (win.isDestroyed()) return;
      if (response === 1) return win.close();
      recentCrashes.length = 0;
    }
    setTimeout(() => { if (!win.isDestroyed()) wc.reload(); }, 500);
  });
}

const ASSETS_DIR = path.join(APP_ROOT, 'assets');
const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

function resolveAssetIcon(iconFile) {
  const safeName = path.basename(String(iconFile || 'cat-paw-minimal.png'));
  const resolved = path.resolve(ASSETS_DIR, safeName);
  if (resolved.startsWith(ASSETS_DIR + path.sep) && fs.existsSync(resolved)) {
    return resolved;
  }
  return path.join(ASSETS_DIR, 'cat-paw.png');
}

function createWindow() {
  const cfg = loadConfig();
  const iconPath = resolveAssetIcon(cfg.theme && cfg.theme.iconFile);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 700,
    frame: false,
    show: false,
    backgroundColor: '#0f1018',
    title: 'Toki',
    icon: nativeImage.createFromPath(iconPath),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged // 安装版关闭开发者工具
    }
  });

  mainContentsId = mainWindow.webContents.id;
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Electron 默认什么权限都给（定位、通知、摄像头……），界面只用到「复制」
  const allowed = (permission) => permission === 'clipboard-sanitized-write';
  mainWindow.webContents.session.setPermissionRequestHandler((_, permission, cb) => cb(allowed(permission)));
  mainWindow.webContents.session.setPermissionCheckHandler((_, permission) => allowed(permission));
  mainWindow.webContents.on('did-start-loading', () => { rendererReady = false; });
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const allowedPrefix = decodeURI(require('url').pathToFileURL(path.join(__dirname, 'renderer')).href).toLowerCase() + '/';
    let decoded = '';
    try {
      decoded = decodeURI(targetUrl).toLowerCase();
    } catch {
      decoded = String(targetUrl || '').toLowerCase();
    }
    if (!decoded.startsWith(allowedPrefix)) {
      event.preventDefault();
    }
  });

  watchRenderer(mainWindow);

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });
  mainWindow.on('closed', () => { if (upscaler) upscaler.stop(); }); // 隐藏窗口不关，软件就退不出去
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  ensureDataDirs();
  try {
    loadConfig();
  } catch (e) {
    dialog.showErrorBox('Toki 读不出配置文件', `${e.message}\n\n为了不丢账号，Toki 没有改动任何文件，现在会退出。\n配置文件在：${CONFIG_PATH}`);
    app.exit(1);
    return;
  }
  createWindow();
  if (loadConfig().mcpEnabled) startControlServer();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let quitReady = false;
let waitingToQuit = false;
app.on('before-quit', async (e) => {
  // 配置还没写完就先等它写完再退，最多等 15 秒
  if (!quitReady && (configDirty || configSaving)) {
    e.preventDefault();
    if (waitingToQuit) return;
    waitingToQuit = true;
    await Promise.race([(configSaving || writePendingConfig()).catch(() => writePendingConfig()).catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
    quitReady = true;
    app.quit();
    return;
  }
  stopControlServer();
  cloudBridge.stop();
  if (upscaler) upscaler.stop();
  try {
    if (flowManager) await flowManager.stopBatch();
  } catch {}
  try {
    if (gptManager) await gptManager.stopBatch();
  } catch {}
  try {
    if (geminiManager) await geminiManager.stopBatch();
  } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------------- Window Controls ----------------
ipcMain.on('win:minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});
ipcMain.on('win:maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('win:close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});
ipcMain.on('win:set-icon', (_, iconFile) => {
  if (!mainWindow || mainWindow.isDestroyed() || !iconFile) return;
  const iconPath = resolveAssetIcon(iconFile);
  mainWindow.setIcon(nativeImage.createFromPath(iconPath));
});

// Electron 43 起，打开文件窗口不再记住上次的文件夹：这里按窗口用途自己记住
async function showOpenDialogRemember(opts) {
  const key = String(opts.title || 'default');
  const cfg = loadConfig();
  const dirs = cfg.lastDialogDirs && typeof cfg.lastDialogDirs === 'object' ? cfg.lastDialogDirs : {};
  const last = dirs[key];
  const finalOpts = { ...opts };
  if (!finalOpts.defaultPath && last && fs.existsSync(last)) finalOpts.defaultPath = last;
  const res = await dialog.showOpenDialog(mainWindow, finalOpts);
  if (!res.canceled && res.filePaths && res.filePaths[0]) {
    const p = res.filePaths[0];
    let dir = p;
    try { if (!fs.statSync(p).isDirectory()) dir = path.dirname(p); } catch { dir = path.dirname(p); }
    saveConfig({ ...loadConfig(), lastDialogDirs: { ...dirs, [key]: dir } });
  }
  return res;
}

// ---------------- IPC Handlers ----------------

ipcMain.handle('config:get', () => {
  const cfg = loadConfig();
  return {
    config: publicConfig(cfg),
    refImages: []
  };
});

ipcMain.handle('config:save', async (_, partial) => {
  const current = loadConfig();
  const cleanPartial = { ...partial };
  // 缓存目录只能走 cache:change-dir，保证登录状态一起搬；账号只能走账号自己的接口，免得名单被整个盖掉
  for (const k of ['cacheDir', 'accounts', 'gptAccounts', 'geminiAccounts', 'arenaAccounts']) delete cleanPartial[k];
  if (cleanPartial.theme && typeof cleanPartial.theme === 'object') {
    const cleanTheme = { ...cleanPartial.theme };
    delete cleanTheme.wallpaperUrl;
    cleanPartial.theme = cleanTheme;
  }
  const next = { ...current, ...cleanPartial };
  const saved = saveConfig(next);
  if (cleanPartial.theme && typeof cleanPartial.theme === 'object') {
    pruneWallpapers(cleanPartial.theme.wallpaperFile || '');
  }
  if (Object.prototype.hasOwnProperty.call(partial, 'mcpEnabled')) {
    if (partial.mcpEnabled) startControlServer();
    else stopControlServer();
  }
  if (partial.theme && partial.theme.iconFile && mainWindow && !mainWindow.isDestroyed()) {
    const iconPath = resolveAssetIcon(partial.theme.iconFile);
    mainWindow.setIcon(nativeImage.createFromPath(iconPath));
  }
  await saved;
  return {
    config: publicConfig(next),
    refImages: []
  };
});

ipcMain.handle('theme:pick-wallpaper', async () => {
  const res = await showOpenDialogRemember({
    title: '选择背景壁纸',
    properties: ['openFile'],
    filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) return null;
  const src = res.filePaths[0];
  const ext = path.extname(src).toLowerCase();
  if (!WALLPAPER_EXTS.includes(ext)) throw new Error('不支持的图片格式');
  fs.mkdirSync(WALLPAPERS_DIR, { recursive: true });
  const fileName = `wp_${Date.now()}${ext}`;
  const dest = path.join(WALLPAPERS_DIR, fileName);
  fs.copyFileSync(src, dest);
  return { file: fileName, url: pathToFileURL(dest).href };
});

ipcMain.handle('dialog:select-images', async (_, opts = {}) => {
  const multi = opts && opts.multi !== false;
  const res = await showOpenDialogRemember({
    title: '选择参考底图',
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
  });
  if (res.canceled || res.filePaths.length === 0) return [];
  return res.filePaths.map((p) => ({ name: path.basename(p), path: p }));
});

ipcMain.handle('dialog:select-dir', async (_, title) => {
  const res = await showOpenDialogRemember({
    title: title || '选择文件夹',
    properties: ['openDirectory']
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

// 批量重命名：可以一次选多个文件夹，或多张图片（Windows 的窗口不能同时选这两种）
ipcMain.handle('dialog:select-rename', async (_, kind) => {
  const res = await showOpenDialogRemember(kind === 'images'
    ? { title: '选择要改名的图片（可多选）', properties: ['openFile', 'multiSelections'], filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] }
    : { title: '选择要改名的文件夹（可多选）', properties: ['openDirectory', 'multiSelections'] });
  return res.canceled ? [] : res.filePaths;
});

// 账号缓存有上万个小文件，要在后台数，不然窗口会冻住几十秒
async function calcDirBytes(dirPath) {
  let total = 0;
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    if (e.isDirectory()) total += await calcDirBytes(full);
    else if (e.isFile()) total += await fs.promises.stat(full).then((st) => st.size, () => 0);
  }
  return total;
}

async function calcAll(dirs) {
  let total = 0;
  for (const d of dirs) total += await calcDirBytes(d);
  return total;
}

ipcMain.handle('cache:get-stats', async () => {
  const { flowDir, gptDir, geminiDir, arenaDir } = getActiveProfileDirs();
  const bytes = await calcAll([flowDir, gptDir, geminiDir, arenaDir, COLOR_UNDO_DIR]);
  return { bytes, flowDir, gptDir, geminiDir };
});

let cacheMoving = false;
let cacheCleaning = false;
let poolChecking = 0;
let exporting = false;
function assertCacheNotMoving() {
  if (cacheMoving) throw new Error('正在搬移账号缓存，请等搬完再操作');
  if (cacheCleaning) throw new Error('正在清理缓存，请等清完再操作');
  if (exporting) throw new Error('正在导出账号，请等导完再操作');
}

// 导出账号：文件里有登录资料，等于账号钥匙，所以只能由用户在界面上点，存到用户自己选的位置
async function exportAccounts(engine, key, getManager) {
  assertCacheNotMoving();
  const accounts = loadConfig()[key];
  const label = { flow: 'Flow', gpt: 'GPT', gemini: 'Gemini', arena: 'Arena' }[engine];
  if (!accounts.length) throw new Error(`还没有 ${label} 账号，没有可导出的`);
  const manager = getManager();
  const assertIdle = () => {
    if (manager.isRunning || poolChecking > 0) throw new Error('正在出图或检测账号，请等跑完再导出');
  };
  assertIdle();
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const res = await dialog.showSaveDialog(mainWindow, {
    title: `导出 ${label} 账号（文件里有登录资料，请自己保管好）`,
    defaultPath: path.join(app.getPath('documents'), `Toki_${label}账号_${day}.tsv`),
    filters: [{ name: 'TSV', extensions: ['tsv'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  assertCacheNotMoving();
  assertIdle(); // 选位置的时候可能又开始出图了
  exporting = true;
  try {
    const { text, noLogin } = await accountExport.collectAccounts({
      engine,
      accounts,
      manager,
      onProgress: (done, total) => sendToUI('pool:export-progress', { engine, done, total })
    });
    fs.writeFileSync(res.filePath, text, { encoding: 'utf-8', mode: 0o600 }); // Mac 上新文件只有自己能读
    return { exported: accounts.length, noLogin, file: res.filePath };
  } finally {
    exporting = false;
  }
}
ipcMain.handle('flow:export-accounts', () => exportAccounts('flow', 'accounts', getFlowManager));

// 导入 Toki 导出的文件时，已经在号池里的账号跳过，避免同一个号出现两次
function alreadyInPool(list, exportId) {
  return Boolean(exportId) && list.some((a) => a.id === exportId || a.importedFrom === exportId);
}

// ---------------- 批量导入账号 ----------------
const POOLS = {
  flow: { key: 'accounts', prefix: 'acc', autoName: 'Flow' },
  gpt: { key: 'gptAccounts', prefix: 'gpt', autoName: '免费' },
  gemini: { key: 'geminiAccounts', prefix: 'gemini', autoName: 'Gemini' },
  arena: { key: 'arenaAccounts', prefix: 'arena', autoName: 'Arena' }
};

function newAccount(pool, i, extra) {
  return { id: `${pool.prefix}_${Date.now()}_${i}`, name: '', proxy: '', cooldownHours: 24, cooldownUntil: null, loggedIn: false, cookiesJson: '', ...extra };
}

// 两份 Cookie 的登录凭证一样，就是同一个号
function sameLogin(engine, list, cookies) {
  const mark = accountExport.loginMark(engine, cookies);
  return Boolean(mark) && list.some((a) => {
    try { return accountExport.loginMark(engine, JSON.parse(a.cookiesJson || '[]')) === mark; } catch { return false; }
  });
}

async function importCookies(engine, texts) {
  const { parseCookieText } = require('./services/accountImport');
  const pool = POOLS[engine];
  const cfg = loadConfig();
  const list = cfg[pool.key];
  const out = { imported: 0, skipped: 0, bad: [], noLogin: [], ids: [] };
  for (const { text, name: fileName } of texts) {
    const { rows, bad } = parseCookieText(text);
    bad.forEach((n) => out.bad.push(`${texts.length > 1 ? `${fileName} ` : ''}第 ${n} 行`));
    rows.forEach((r, i) => {
      const exportId = accountExport.readExportId(r.tail);
      if (alreadyInPool(list, exportId) || (r.cookies && sameLogin(engine, list, r.cookies))) {
        out.skipped += 1;
        return;
      }
      let n = list.length + 1;
      while (!r.name && list.some((a) => a.name === `${pool.autoName}-${String(n).padStart(2, '0')}`)) n += 1;
      const name = r.name || (rows.length === 1 && fileName) || `${pool.autoName}-${String(n).padStart(2, '0')}`;
      if (!r.cookies || !accountExport.hasLogin(engine, r.cookies)) out.noLogin.push(name);
      const acc = newAccount(pool, out.imported, { name, cooldownHours: r.cooldownHours, loggedIn: Boolean(r.cookies), cookiesJson: r.cookies ? JSON.stringify(r.cookies) : '', ...(exportId ? { importedFrom: exportId } : {}) });
      list.push(acc);
      out.ids.push(acc.id);
      out.imported += 1;
    });
  }
  if (out.imported) await saveConfig(cfg);
  return { ...out, accounts: publicAccounts(cfg[pool.key]) };
}

async function importLogins(engine, texts) {
  const { parseAccountText } = require('./services/accountImport');
  const pool = POOLS[engine];
  const cfg = loadConfig();
  const list = cfg[pool.key];
  const out = { imported: 0, skipped: 0, bad: [], passwordNotSaved: false, ids: [] };
  for (const { text, name: fileName } of texts) {
    const { rows, bad } = parseAccountText(text);
    bad.forEach((n) => out.bad.push(`${texts.length > 1 ? `${fileName} ` : ''}第 ${n} 行`));
    rows.forEach((r) => {
      const email = r.email.toLowerCase();
      if (list.some((a) => [a.loginEmail, a.name].some((x) => String(x || '').toLowerCase() === email))) {
        out.skipped += 1;
        return;
      }
      // 密码在配置里一直是加密的，只有打开登录窗口填写时才解开；这台电脑加密不了就不存
      const secret = encryptSecret(r.password);
      const canStore = secret.startsWith('enc:') && secret !== r.password;
      if (r.password && !canStore) out.passwordNotSaved = true;
      const short = r.email.split('@')[0]; // 名字会出现在日志和 AI 软件的查询里，所以不放完整邮箱
      const name = list.some((a) => a.name === short) ? `${short}-${list.length + 1}` : short;
      const acc = newAccount(pool, out.imported, { name, loginEmail: r.email, ...(r.password && canStore ? { loginSecret: secret } : {}) });
      list.push(acc);
      out.ids.push(acc.id);
      out.imported += 1;
    });
  }
  if (out.imported) await saveConfig(cfg);
  return { ...out, accounts: publicAccounts(cfg[pool.key]) };
}

ipcMain.handle('pool:bulk-import', async (_, { engine, mode, text, fromFile } = {}) => {
  if (!Object.hasOwn(POOLS, engine) || !['login', 'cookie'].includes(mode)) throw new Error('不认识的导入方式');
  if (engine === 'arena' && mode === 'login') throw new Error('Arena 要在登录窗口里自己登录，不能用密码导入');
  assertCacheNotMoving();
  let texts = [{ text: String(text || ''), name: '' }];
  if (fromFile) {
    const res = await showOpenDialogRemember({
      title: mode === 'cookie' ? '选择 Cookie 文件（可以多选）' : '选择账号文件',
      filters: [{ name: '文本 / 表格 / JSON', extensions: ['txt', 'tsv', 'csv', 'json'] }],
      properties: ['openFile', 'multiSelections']
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    texts = res.filePaths.map((p) => {
      if (fs.statSync(p).size > 50 * 1024 * 1024) throw new Error(`文件太大：${path.basename(p)}`);
      return { text: fs.readFileSync(p, 'utf-8'), name: path.parse(p).name };
    });
    assertCacheNotMoving(); // 选文件的时候可能开始搬缓存了
  }
  return mode === 'cookie' ? importCookies(engine, texts) : importLogins(engine, texts);
});

// 账号导入的号：登录窗口打开后自动填邮箱和密码，验证由用户自己完成
function helpLogin(engine, manager, acc) {
  if (!acc.loginEmail) return;
  require('./services/loginFill').fillLogin(manager.loginContexts.get(acc.id), engine, { email: acc.loginEmail, getPassword: () => decryptSecret(acc.loginSecret) }).catch(() => {});
}

ipcMain.handle('cache:change-dir', async (_, dir) => {
  assertCacheNotMoving();
  const cfg = loadConfig();
  const from = getActiveProfileDirs(cfg).base;
  const systemReason = '不能选系统文件夹，请换一个';
  const to = cacheMove.resolveTarget(dir, {
    currentBase: from,
    defaultBase: DATA_DIR,
    forbidden: [
      { dir: app.isPackaged ? path.dirname(process.execPath) : path.join(APP_ROOT, 'src'), reason: '不能选 Toki 的安装文件夹，更新软件时里面的登录会丢，请换一个' },
      ...[process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].map((d) => ({ dir: d, reason: systemReason })),
      ...(process.platform === 'darwin' ? ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/private/etc'].map((d) => ({ dir: d, reason: systemReason })) : [])
    ]
  });
  if (path.relative(from, to) === '') return { config: publicConfig(cfg), dir: to, moved: 0, bytes: 0, leftover: 0, same: true };
  const busy = [flowManager, gptManager, geminiManager, arenaManager].some((g) => g && (g.isRunning || g.activeContexts.size > 0 || g.loginContexts.size > 0));
  if (busy || poolChecking > 0) throw new Error('正在生图、检测账号，或者登录窗口还开着。请先停下并关掉窗口，再换位置');
  cacheMoving = true;
  try {
    const res = await cacheMove.moveProfiles({
      from,
      to,
      ids: { profiles: cfg.accounts.map((a) => a.id), gpt_profiles: cfg.gptAccounts.map((a) => a.id), gemini_profiles: cfg.geminiAccounts.map((a) => a.id), arena_profiles: cfg.arenaAccounts.map((a) => a.id) },
      commit: () => saveConfig({ ...loadConfig(), cacheDir: path.relative(DATA_DIR, to) === '' ? '' : to })
    });
    return { ...res, config: publicConfig(loadConfig()), dir: to };
  } finally {
    cacheMoving = false;
  }
});

ipcMain.handle('cache:clean', async () => {
  assertCacheNotMoving();
  cacheCleaning = true;
  try {
    const { flowDir, gptDir, geminiDir, arenaDir } = getActiveProfileDirs();
    const remove = async (target) => {
      const bytes = await calcDirBytes(target);
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
      return bytes;
    };
    let freedBytes = 0;
    for (const root of [flowDir, gptDir, geminiDir, arenaDir]) {
      for (const entry of await fs.promises.readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue;
        for (const sub of cacheMove.JUNK_SUBDIRS) freedBytes += await remove(path.join(root, entry.name, sub));
      }
    }
    freedBytes += await remove(COLOR_UNDO_DIR);
    return { freedBytes, remainBytes: await calcAll([flowDir, gptDir, geminiDir, arenaDir]) };
  } finally {
    cacheCleaning = false;
  }
});

ipcMain.handle('files:import-spreadsheet', async (_, filePath) => {
  const { readSpreadsheetFile } = require('./services/excelReader');
  let paths = [];
  if (filePath) {
    paths = Array.isArray(filePath) ? filePath : [filePath];
  } else {
    const res = await showOpenDialogRemember({
      title: '选择本地表格文件 (.xlsx / .csv / .tsv)',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '表格文件', extensions: ['xlsx', 'csv', 'tsv', 'txt'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    paths = res.filePaths;
  }
  const results = [];
  for (const p of paths) {
    if (p && !String(p).includes('\0')) {
      results.push(readSpreadsheetFile(path.resolve(String(p))));
    }
  }
  return results;
});

ipcMain.handle('ref:scan', (_, dirPath) => {
  return scanRefImages(dirPath);
});

// 真实位置：目录联接、短文件名都还原；还没建的文件夹按最近的上级算
function realPath(p) {
  const full = path.resolve(p);
  for (let cur = full; ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync.native(cur), path.relative(cur, full)); } catch {}
    if (path.dirname(cur) === cur) return full;
  }
}

// 图片写入和改名的目录兜底检查：系统目录、程序安装目录、软件数据和账号目录一律不许动。
// 一次操作建一个检查函数，批量改名时同一个文件夹只查一次
function forbiddenWriteCheck() {
  const macRoots = process.platform === 'darwin' ? ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/private/etc'] : [];
  const { cacheDir } = loadConfig();
  const profileRoots = cacheDir ? ['profiles', 'gpt_profiles', 'gemini_profiles', 'arena_profiles'].map((k) => path.join(cacheDir, k)) : [];
  const key = (p) => path.resolve(p).toLowerCase() + path.sep;
  const roots = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, ...macRoots, DATA_DIR, ...profileRoots, app.isPackaged ? APP_ROOT : '']
    .filter(Boolean)
    .flatMap((r) => [key(r), key(realPath(r))]);
  const realDirs = new Map();
  return (p) => {
    const full = path.resolve(String(p || ''));
    if (/^\\\\[?.]\\/.test(full)) return true; // \\?\ 和 \\.\ 开头的写法会绕过下面的比较，正常不会用到
    const dir = path.dirname(full);
    if (!realDirs.has(dir)) realDirs.set(dir, realPath(dir));
    const targets = [key(full), key(path.join(realDirs.get(dir), path.basename(full)))];
    return roots.some((r) => targets.some((t) => t.startsWith(r)));
  };
}

// 这些文件夹（以及装着它们的上级文件夹）改了名会出问题：系统的桌面、下载等，还有 Toki 自己用的
function keptFolderCheck() {
  const cfg = loadConfig();
  const isForbidden = forbiddenWriteCheck();
  const known = ['home', 'desktop', 'downloads', 'documents', 'pictures', 'music', 'videos', 'appData'].map((k) => {
    try { return app.getPath(k); } catch { return ''; }
  });
  const kept = [...known, APP_ROOT, DATA_DIR, cfg.outputDir, cfg.cacheDir].filter(Boolean)
    .map((k) => path.resolve(String(k)).toLowerCase() + path.sep);
  return (p) => {
    const self = path.resolve(String(p)).toLowerCase() + path.sep;
    return isForbidden(p) || kept.some((k) => k.startsWith(self));
  };
}

const renameUndo = renameFiles.createUndo(path.join(DATA_DIR, 'rename_undo.json'));

ipcMain.handle('files:rename-scan', (_, roots) => renameFiles.scan(roots, keptFolderCheck()));

ipcMain.handle('files:batch-rename', (_, { files, folders } = {}) => {
  const toMoves = (list) => (Array.isArray(list) ? list : []).map((it) => ({ from: it?.oldPath, to: it?.newPath }));
  const res = renameFiles.renameAll(toMoves(files), toMoves(folders), forbiddenWriteCheck(), keptFolderCheck());
  try { renameUndo.push(res.moved); } catch (e) { res.errors.push(`撤销记录没存上：${e.message}`); }
  return { renamed: res.moved.length, moved: res.moved, errors: res.errors };
});

ipcMain.handle('files:rename-undo', () => renameUndo.undo(forbiddenWriteCheck(), keptFolderCheck()));
ipcMain.handle('files:rename-undo-count', () => renameUndo.count());

const colorUndoStack = [];
const COLOR_UNDO_DIR = path.join(DATA_DIR, 'color_undo_cache');

ipcMain.handle('files:save-image', async (_, { filePath, base64Data, undoBatchId: rawBatchId, isCopy }) => {
  const undoBatchId = String(rawBatchId || '').replace(/[^a-zA-Z0-9_-]/g, '_'); // 会当成文件夹名用，删的时候也用它
  if (!filePath || !base64Data) throw new Error('参数不完整');
  if (String(filePath).includes('\0') || !IMAGE_EXT_RE.test(filePath)) {
    throw new Error('仅允许写入图片文件 (.png / .jpg / .jpeg / .webp)');
  }
  const safeTargetPath = path.resolve(filePath);
  const isForbidden = forbiddenWriteCheck();
  if (isForbidden(safeTargetPath) || isForbidden(realPath(safeTargetPath))) throw new Error('不允许写入系统或软件目录');
  if (undoBatchId) {
    let batch = colorUndoStack.find((b) => b.id === undoBatchId);
    if (!batch) {
      batch = { id: undoBatchId, entries: [] };
      colorUndoStack.push(batch);
      // 最多保留最近 5 次调色撤销记录，防止占满磁盘
      while (colorUndoStack.length > 5) {
        const old = colorUndoStack.shift();
        await fs.promises.rm(path.join(COLOR_UNDO_DIR, old.id), { recursive: true, force: true });
      }
    }
    if (isCopy) {
      batch.entries.push({ type: 'copy', targetPath: safeTargetPath });
    } else if (fs.existsSync(safeTargetPath)) {
      const batchDir = path.join(COLOR_UNDO_DIR, undoBatchId);
      await fs.promises.mkdir(batchDir, { recursive: true });
      const backupPath = path.join(batchDir, `${batch.entries.length}_${path.basename(safeTargetPath)}`);
      await fs.promises.copyFile(safeTargetPath, backupPath);
      batch.entries.push({ type: 'overwrite', targetPath: safeTargetPath, backupPath });
    }
  }
  await fs.promises.mkdir(path.dirname(safeTargetPath), { recursive: true });
  await fs.promises.writeFile(safeTargetPath, Buffer.from(base64Data, 'base64'));
  return { ok: true, filePath: safeTargetPath };
});

ipcMain.handle('files:color-undo', () => {
  const batch = colorUndoStack.pop();
  if (!batch) return { restored: 0, remaining: 0 };
  let restored = 0;
  for (const entry of batch.entries) {
    try {
      if (entry.type === 'copy') {
        if (fs.existsSync(entry.targetPath)) {
          fs.unlinkSync(entry.targetPath);
          restored += 1;
        }
      } else if (entry.type === 'overwrite' && entry.backupPath && fs.existsSync(entry.backupPath)) {
        fs.copyFileSync(entry.backupPath, entry.targetPath);
        restored += 1;
      }
    } catch {}
  }
  fs.rmSync(path.join(COLOR_UNDO_DIR, batch.id), { recursive: true, force: true });
  return { restored, remaining: colorUndoStack.length };
});

ipcMain.handle('shell:open-path', (_, targetPath) => {
  if (!targetPath || String(targetPath).includes('\0')) return;
  const resolved = path.resolve(String(targetPath));
  if (!fs.existsSync(resolved)) return;
  const stat = fs.statSync(resolved);
  if (stat.isDirectory() || IMAGE_EXT_RE.test(resolved)) {
    shell.openPath(resolved);
  }
});

// 列表里的小图：交给系统在后台缩小，不让界面为了一个小格子去解码整张原图。做不出来就返回空，界面会改用原图
ipcMain.handle('image:thumb', async (_, filePath, size) => {
  const full = path.resolve(String(filePath || ''));
  if (!filePath || full.includes('\0') || !IMAGE_EXT_RE.test(full)) return '';
  const px = Math.min(480, Math.max(32, Number(size) || 96));
  try {
    const img = await nativeImage.createThumbnailFromPath(full, { width: px, height: px });
    return img.isEmpty() ? '' : `data:image/jpeg;base64,${img.toJPEG(82).toString('base64')}`;
  } catch {
    return '';
  }
});

// 只允许公网 https 地址：不允许本机或局域网（防止被拿来探测内网）
function assertPublicHttps(u) {
  if (u.protocol !== 'https:') throw new Error('只支持 https 开头的表格链接');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, ''); // 「localhost.」和「localhost」是同一个地方
  const oneWord = !/[.:]/.test(host); // localhost、nas 这种没有点的名字只在本机或局域网有效
  if (oneWord || host.endsWith('.localhost') || host.endsWith('.local') || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.)/.test(host) || /^(::1?|f[cd][0-9a-f]{2}:|fe80:)/.test(host)) {
    throw new Error('不支持本机或局域网地址，请使用公开的表格链接');
  }
}

// 边下载边数大小，太大就停：对方不报大小时，不能先全部收进内存再检查
async function readTextLimited(res, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const c of res.body || []) {
    size += c.length;
    if (size > maxBytes) throw new Error('表格太大（超过 30MB），请拆分后再读');
    chunks.push(c);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// 手动跟随跳转，每一跳都重新检查地址（最多 5 跳）
async function fetchPublic(url, signal) {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(current, { signal, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), current);
      if (/accounts\.google\.com|ServiceLogin/i.test(next.href)) {
        throw new Error('表格没有公开：请在表格右上角「共享」里改成「知道链接的任何人可查看」');
      }
      assertPublicHttps(next);
      current = next.href;
      continue;
    }
    return res;
  }
  throw new Error('表格链接跳转次数过多');
}

// 读取云端表格（Google 表格链接，需开启「知道链接的任何人可查看」；也支持直接给 CSV 网址）
function buildCloudCsvUrl(raw) {
  const text = String(raw || '').trim();
  let u;
  try { u = new URL(text); } catch { throw new Error('链接格式不对，请粘贴完整的表格网址'); }
  assertPublicHttps(u);
  const gidMatch = (u.hash || '').match(/gid=(\d+)/) || (u.search || '').match(/gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '';
  if (u.hostname === 'docs.google.com') {
    const pub = u.pathname.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9_-]+)/);
    if (pub) return `https://docs.google.com/spreadsheets/d/e/${pub[1]}/pub?output=csv${gid ? `&gid=${gid}` : ''}`;
    const id = u.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (id) return `https://docs.google.com/spreadsheets/d/${id[1]}/export?format=csv${gid ? `&gid=${gid}` : ''}`;
    throw new Error('没认出这是哪张 Google 表格，请复制浏览器地址栏里的完整链接');
  }
  return u.toString();
}

ipcMain.handle('sheets:fetch-cloud-prompts', async (_, rawUrl) => fetchCloudPrompts(rawUrl));

async function fetchCloudPrompts(rawUrl) {
  const { rowsToPromptItems, parseDelimitedRows, extractPromptColumns } = require('./services/excelReader');
  const csvUrl = buildCloudCsvUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let text = '';
  try {
    const res = await fetchPublic(csvUrl, controller.signal);
    if (/accounts\.google\.com|ServiceLogin/i.test(res.url || '')) throw new Error('表格没有公开：请在表格右上角「共享」里改成「知道链接的任何人可查看」');
    if (!res.ok) throw new Error(`读取失败（HTTP ${res.status}）${res.status === 401 || res.status === 403 ? '：表格没有公开，请改成「知道链接的任何人可查看」' : res.status === 404 ? '：找不到这张表格，请检查链接是否复制完整' : ''}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 30 * 1024 * 1024) throw new Error('表格太大（超过 30MB），请拆分后再读');
    text = await readTextLimited(res, 90 * 1024 * 1024); // 一个汉字占 3 字节，所以按 30M 字算
    if (text.length > 30 * 1024 * 1024) throw new Error('表格太大（超过 30MB），请拆分后再读');
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('读取超时，请检查网络或代理');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (/^\s*</.test(text)) throw new Error('读到的不是表格数据：请确认表格已改成「知道链接的任何人可查看」');
  const rows = parseDelimitedRows(text, ',');
  return { groupName: '', items: rowsToPromptItems(rows), columns: extractPromptColumns(rows) };
}

ipcMain.handle('sheets:fetch', async (_, params) => {
  return await fetchSheetTasks(params);
});

ipcMain.handle('flow:add-account', async (_, { name, proxy, cooldownHours, cookiesJson }) => {
  const cfg = loadConfig();
  const id = `acc_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const acc = {
    id,
    name: name.trim(),
    proxy: (proxy || '').trim(),
    cooldownHours: Number(cooldownHours) || 24,
    cooldownUntil: null,
    loggedIn: Boolean(cookiesJson),
    cookiesJson: cookiesJson || ''
  };
  cfg.accounts.push(acc);
  await saveConfig(cfg);
  return publicAccounts(cfg.accounts);
});

ipcMain.handle('flow:delete-account', async (_, accountId) => {
  const cfg = loadConfig();
  cfg.accounts = cfg.accounts.filter((a) => a.id !== accountId);
  await saveConfig(cfg);
  return publicAccounts(cfg.accounts);
});

ipcMain.handle('flow:clear-cooldown', async (_, accountId) => {
  const cfg = loadConfig();
  cfg.accounts = cfg.accounts.map((a) => (a.id === accountId ? { ...a, cooldownUntil: null, invalid: false } : a));
  await saveConfig(cfg);
  return publicAccounts(cfg.accounts);
});

// 更新 Cookie 时清理旧缓存目录，防止旧失效 Cookie 干扰新 Cookie 生效
async function clearOldLogin(key, dirKey, id) {
  if (!loadConfig()[key].some((a) => a.id === id)) return;
  await fs.promises.rm(path.join(getActiveProfileDirs()[dirKey], id), { recursive: true, force: true });
}

ipcMain.handle('flow:update-account', async (_, { id, name, cookiesJson, cooldownHours }) => {
  assertCacheNotMoving();
  if (cookiesJson !== undefined) await clearOldLogin('accounts', 'flowDir', id);
  const cfg = loadConfig();
  cfg.accounts = cfg.accounts.map((a) => {
    if (a.id !== id) return a;
    const next = { ...a };
    if (name !== undefined) next.name = name.trim() || next.name;
    if (cookiesJson !== undefined) {
      next.cookiesJson = cookiesJson;
      next.loggedIn = Boolean(cookiesJson) || next.loggedIn;
      next.invalid = false;
    }
    if (cooldownHours !== undefined) next.cooldownHours = Number(cooldownHours) || 24;
    return next;
  });
  await saveConfig(cfg);
  return publicAccounts(cfg.accounts);
});

ipcMain.handle('flow:check-pool', async () => {
  assertCacheNotMoving();
  const cfg = loadConfig();
  poolChecking++;
  const results = await getFlowManager().checkPool(cfg.accounts, cfg.flowUrl).finally(() => { poolChecking--; });
  const latest = loadConfig();
  latest.accounts = latest.accounts.map((a) => {
    const r = results.find((x) => x.id === a.id);
    if (!r) return a;
    return {
      ...a,
      loggedIn: r.status !== 'invalid',
      invalid: r.status === 'invalid'
    };
  });
  saveConfig(latest);
  sendToUI('flow:accounts-updated', latest.accounts);
  return publicAccounts(latest.accounts);
});

ipcMain.handle('flow:open-login', async (_, accountId) => {
  assertCacheNotMoving();
  const cfg = loadConfig();
  const acc = cfg.accounts.find((a) => a.id === accountId);
  if (!acc) throw new Error('账号不存在');
  const res = await getFlowManager().openLoginWindow(acc, cfg.flowUrl);
  helpLogin('flow', getFlowManager(), acc);
  // 标记为已打开过登录窗口
  cfg.accounts = cfg.accounts.map((a) => (a.id === accountId ? { ...a, loggedIn: true, invalid: false } : a));
  saveConfig(cfg);
  return { ...res, accounts: publicAccounts(cfg.accounts) };
});

ipcMain.handle('flow:start-batch', async (_, { tasks, flowOutputCount }) => {
  assertCacheNotMoving();
  const cfg = loadConfig();
  getFlowManager()
    .startBatch({
      tasks,
      accounts: cfg.accounts,
      outputDir: cfg.outputDir,
      flowUrl: cfg.flowUrl,
      batchSubmitSize: Number(cfg.batchSubmitSize) || 5,
      maxConcurrency: Number(cfg.flowConcurrency) || 2,
      unusualCooldownHours: Number(cfg.flowUnusualCooldownHours) || 1,
      flowModel: cfg.flowModel || 'Nano Banana 2.1',
      flowOutputCount: Number(flowOutputCount) || Number(cfg.flowOutputCount) || 1,
      groupByDate: cfg.groupByDate !== false,
      headless: !cfg.showBrowser,
      onTaskUpdate: (taskId, status, info) => {
        sendToUI('flow:task-update', { taskId, status, info });
      },
      onTaskFailed: (failedItem) => {
        sendToUI('flow:task-failed', failedItem);
      },
      onAccountSuccess: (accountId) => {
        const latest = loadConfig();
        latest.accounts = latest.accounts.map((a) =>
          a.id === accountId ? { ...a, generatedCount: (a.generatedCount || 0) + 1, invalid: false, unusualStrikes: 0 } : a
        );
        saveConfig(latest);
        sendToUI('flow:accounts-updated', latest.accounts);
      },
      onAccountInvalid: (accountId) => {
        const latest = loadConfig();
        latest.accounts = latest.accounts.map((a) => (a.id === accountId ? { ...a, invalid: true, loggedIn: false } : a));
        saveConfig(latest);
        sendToUI('flow:accounts-updated', latest.accounts);
      },
      onAccountCooldown: (accountId, hours, reason) => {
        const latest = loadConfig();
        const nowMs = Date.now();
        latest.accounts = latest.accounts.map((a) => {
          if (a.id !== accountId) return a;
          let h = Number(hours) || 1;
          const extra = {};
          if (reason === 'unusual') {
            // 24 小时内反复触发「异常活动」的号，冷却时间逐次翻倍（1h → 2h → 4h，最长 8h）；成功出图后清零
            const recent = a.lastUnusualAt && nowMs - new Date(a.lastUnusualAt).getTime() < 24 * 3600 * 1000;
            const strikes = (recent ? Number(a.unusualStrikes) || 0 : 0) + 1;
            h = Math.min(8, h * Math.pow(2, strikes - 1));
            extra.unusualStrikes = strikes;
            extra.lastUnusualAt = new Date(nowMs).toISOString();
            sendToUI('flow:log', {
              time: new Date().toTimeString().slice(0, 8),
              level: 'warn',
              message: `账号 [${a.name}] 24 小时内第 ${strikes} 次触发异常活动，冷却 ${h} 小时`
            });
          }
          return { ...a, ...extra, cooldownUntil: new Date(nowMs + h * 3600 * 1000).toISOString() };
        });
        saveConfig(latest);
        sendToUI('flow:accounts-updated', latest.accounts);
      }
    })
    .catch((err) => {
      sendToUI('flow:log', {
        time: new Date().toTimeString().slice(0, 8),
        level: 'error',
        message: `任务异常中止: ${err.message}`
      });
      sendToUI('flow:state', { type: 'batch-finished', stopReason: err.noAccounts ? err.message : '' });
    });
  return { started: true };
});

ipcMain.handle('flow:stop-batch', async () => {
  await getFlowManager().stopBatch();
  return { stopping: true };
});

ipcMain.handle('flow:append-batch', async (_, { tasks }) => {
  return getFlowManager().appendTasks(tasks);
});

// ---------------- 网页出图号池（ChatGPT / Gemini 共用）IPC ----------------

function registerImagePool({ engine, label, key, dirKey, concurrencyKey, defaultConcurrency, getManager, onImage }) {
  ipcMain.handle(`${engine}:add-account`, async (_, { name, proxy, cooldownHours, cookiesJson }) => {
    const cfg = loadConfig();
    const id = `${engine}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const acc = {
      id,
      name: name.trim(),
      proxy: (proxy || '').trim(),
      cooldownHours: Number(cooldownHours) || 24,
      cooldownUntil: null,
      loggedIn: Boolean(cookiesJson),
      cookiesJson: cookiesJson || ''
    };
    cfg[key].push(acc);
    await saveConfig(cfg);
    return publicAccounts(cfg[key]);
  });

  ipcMain.handle(`${engine}:delete-account`, async (_, accountId) => {
    const cfg = loadConfig();
    cfg[key] = cfg[key].filter((a) => a.id !== accountId);
    await saveConfig(cfg);
    return publicAccounts(cfg[key]);
  });

  ipcMain.handle(`${engine}:clear-cooldown`, async (_, accountId) => {
    const cfg = loadConfig();
    cfg[key] = cfg[key].map((a) => (a.id === accountId ? { ...a, cooldownUntil: null, invalid: false } : a));
    await saveConfig(cfg);
    return publicAccounts(cfg[key]);
  });

  ipcMain.handle(`${engine}:update-account`, async (_, { id, name, cookiesJson, cooldownHours }) => {
    assertCacheNotMoving();
    if (cookiesJson !== undefined) await clearOldLogin(key, dirKey, id);
    const cfg = loadConfig();
    cfg[key] = cfg[key].map((a) => {
      if (a.id !== id) return a;
      const next = { ...a };
      if (name !== undefined) next.name = name.trim() || next.name;
      if (cookiesJson !== undefined) {
        next.cookiesJson = cookiesJson;
        next.loggedIn = Boolean(cookiesJson) || next.loggedIn;
        next.invalid = false;
      }
      if (cooldownHours !== undefined) next.cooldownHours = Number(cooldownHours) || 24;
      return next;
    });
    await saveConfig(cfg);
    return publicAccounts(cfg[key]);
  });

  ipcMain.handle(`${engine}:export-accounts`, () => exportAccounts(engine, key, getManager));

  ipcMain.handle(`${engine}:check-pool`, async () => {
    assertCacheNotMoving();
    const cfg = loadConfig();
    poolChecking++;
    const results = await getManager().checkPool(cfg[key]).finally(() => { poolChecking--; });
    const latest = loadConfig();
    latest[key] = latest[key].map((a) => {
      const r = results.find((x) => x.id === a.id);
      if (!r) return a;
      return {
        ...a,
        loggedIn: r.status !== 'invalid',
        invalid: r.status === 'invalid',
        cooldownUntil: r.status === 'cooldown' ? new Date(Date.now() + (a.cooldownHours || 24) * 3600 * 1000).toISOString() : a.cooldownUntil
      };
    });
    saveConfig(latest);
    sendToUI(`${engine}:accounts-updated`, latest[key]);
    return publicAccounts(latest[key]);
  });

  ipcMain.handle(`${engine}:open-login`, async (_, accountId) => {
    assertCacheNotMoving();
    const cfg = loadConfig();
    const acc = cfg[key].find((a) => a.id === accountId);
    if (!acc) throw new Error(`${label} 账号不存在`);
    const res = await getManager().openLoginWindow(acc);
    helpLogin(engine, getManager(), acc);
    const latest = loadConfig(); // 开窗口要好几秒，期间设置可能变了
    // Gemini 和 Arena 会自己检查有没有登录上，不能一开窗口就算已登录
    if (engine === 'gpt') latest[key] = latest[key].map((a) => (a.id === accountId ? { ...a, loggedIn: true, invalid: false } : a));
    saveConfig(latest);
    return { ...res, [key]: publicAccounts(latest[key]) };
  });

  ipcMain.handle(`${engine}:start-batch`, async (_, { tasks }) => {
    assertCacheNotMoving();
    const cfg = loadConfig();
    getManager()
      .startBatch({
        tasks,
        accounts: cfg[key],
        outputDir: cfg.outputDir,
        maxConcurrency: Number(cfg[concurrencyKey]) || defaultConcurrency,
        groupByDate: cfg.groupByDate !== false,
        headless: !cfg.showBrowser,
        onTaskUpdate: (taskId, status, info) => {
          sendToUI('flow:task-update', { taskId, status, info });
        },
        onTaskFailed: (failedItem) => {
          sendToUI('gpt:task-failed', failedItem);
        },
        onAccountSuccess: (accountId) => {
          const latest = loadConfig();
          latest[key] = latest[key].map((a) =>
            a.id === accountId ? { ...a, generatedCount: (a.generatedCount || 0) + 1, invalid: false, loggedIn: true } : a
          );
          saveConfig(latest);
          sendToUI(`${engine}:accounts-updated`, latest[key]);
        },
        onAccountInvalid: (accountId) => {
          const latest = loadConfig();
          latest[key] = latest[key].map((a) =>
            a.id === accountId ? { ...a, invalid: true, loggedIn: false } : a
          );
          saveConfig(latest);
          sendToUI(`${engine}:accounts-updated`, latest[key]);
        },
        onAccountCooldown: (accountId, hours, { resetAt, reason } = {}) => {
          const latest = loadConfig();
          // 网页说了几点恢复就按它的（多等 1 分钟），没说才按设置的小时数
          const until = new Date(resetAt ? resetAt.getTime() + 60000 : Date.now() + hours * 3600 * 1000).toISOString();
          latest[key] = latest[key].map((a) =>
            a.id === accountId ? { ...a, cooldownUntil: until, cooldownReason: reason || '', cooldownExact: Boolean(resetAt) } : a
          );
          saveConfig(latest);
          sendToUI(`${engine}:accounts-updated`, latest[key]);
        },
        onImageReady: (payload) => {
          if (onImage) onImage(payload);
        }
      })
      .catch((err) => {
        sendToUI('flow:log', {
          time: new Date().toTimeString().slice(0, 8),
          level: 'error',
          message: `${label} 生图异常中止: ${err.message}`
        });
        sendToUI('flow:state', { type: `${engine}-batch-finished`, stopReason: err.noAccounts ? err.message : '' });
      });
    return { started: true };
  });

  ipcMain.handle(`${engine}:stop-batch`, async () => {
    await getManager().stopBatch();
    return { stopping: true };
  });

  ipcMain.handle(`${engine}:append-batch`, async (_, { tasks }) => {
    return getManager().appendTasks(tasks);
  });
}

registerImagePool({ engine: 'gpt', label: 'ChatGPT', key: 'gptAccounts', dirKey: 'gptDir', concurrencyKey: 'gptConcurrency', defaultConcurrency: 4, getManager: getGptManager, onImage: (payload) => {
  sendToUI('gpt:image-ready', payload);
  maybeUpscale(payload);
} });
registerImagePool({ engine: 'gemini', label: 'Gemini', key: 'geminiAccounts', dirKey: 'geminiDir', concurrencyKey: 'geminiConcurrency', defaultConcurrency: 2, getManager: getGeminiManager });
registerImagePool({ engine: 'arena', label: 'Arena', key: 'arenaAccounts', dirKey: 'arenaDir', concurrencyKey: 'arenaConcurrency', defaultConcurrency: 1, getManager: getArenaManager });

ipcMain.handle('mcp:cancel-tasks', async (_, { type, ids }) => {
  const mgr = type === 'gpt' ? getGptManager() : type === 'gemini' ? getGeminiManager() : getFlowManager();
  return typeof mgr.cancelTasks === 'function' ? mgr.cancelTasks(ids) : { cancelled: [] };
});
