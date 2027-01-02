const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { noAccountText } = require('./limitText');
const { plainError } = require('./gptRunner');
const { BUTTON, TEXT, flowPageUrl } = require('./flowText');

// 浏览器自带的报错又长又是英文，换成一句中文；Toki 自己写的原因照原样
const errText = (e) => {
  const text = String((e && e.message) || e);
  return /Call log:|Timeout \d+ms|has been closed|net::ERR_/.test(text) ? plainError(e) : text;
};

const FLOW_URL = 'https://labs.google/fx/tools/flow';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getSafeFileName(str) {
  const name = String(str).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return /^\.+$/.test(name) ? '_' : name; // 「..」会跑到上一级文件夹去
}

function getTodayDateStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildTargetFile(outputDir, task, groupByDate) {
  const parts = [outputDir];
  if (groupByDate) parts.push(getTodayDateStr());
  parts.push(getSafeFileName(task.groupLabel || '未分组'));
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${getSafeFileName(task.seq)}.png`);
}

/**
 * 查本地是否已有这条词的成图：出 1 张时存为「编号.png」，出多张时存为「编号_1.png / 编号_2.png …」。
 * 两种命名都算（避免 x2/x3 批次因为找不到「编号.png」而整条重画）。返回已存在的文件列表。
 */
function findExistingOutputs(targetFile) {
  const parsed = path.parse(targetFile);
  const candidates = [targetFile];
  for (let j = 1; j <= 4; j++) candidates.push(path.join(parsed.dir, `${parsed.name}_${j}${parsed.ext}`));
  return candidates.filter((f) => {
    try { return fs.existsSync(f) && fs.statSync(f).size > 10000; } catch { return false; }
  });
}

/** Flow 网页上能选的全部尺寸 */
const FLOW_RATIOS = ['9:16', '16:9', '1:1', '3:4', '4:3', '4:5', '5:4', '2:3', '3:2', '21:9', '1:4', '4:1', '1:8', '8:1'];
const cleanRatio = (r) => (FLOW_RATIOS.includes(r) ? r : '9:16');

/** 重跑前把原来的图复制到旁边的「旧图」文件夹，新图不如旧图时还能找回来。没复制成就抛错，不去盖旧图 */
function keepOldOutputs(targetFile) {
  const old = findExistingOutputs(targetFile);
  if (old.length === 0) return 0;
  const dir = path.join(path.dirname(targetFile), '旧图');
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const stamp = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join('');
  for (const f of old) {
    const { name, ext } = path.parse(f);
    fs.copyFileSync(f, path.join(dir, `${name}_${stamp}${ext}`));
  }
  return old.length;
}

// ---------------- 防抢焦点 ----------------
// Toki 控制的 Chrome 启动或改窗口时，Windows 可能把它切到前台、抢走你的键盘焦点。
// 这里记住你正在用的窗口；一旦发现前台变成了「Toki 自己的 Chrome」（按账号目录识别，不会误判你自己的 Chrome），
// 就立刻把前台还给你原来的窗口。出图时的点击和输入走浏览器内部通道，本来就不会动你的鼠标。
const FOCUS_PS_TYPES = `
$sig = @'
using System; using System.Runtime.InteropServices;
public class TokiFG {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue
function Test-TokiWin($h) {
  if ($h -eq [IntPtr]::Zero) { return $false }
  $p = 0; [void][TokiFG]::GetWindowThreadProcessId($h, [ref]$p)
  $cl = (Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue).CommandLine
  return ($cl -and $cl.IndexOf($env:TOKI_MARK, [StringComparison]::OrdinalIgnoreCase) -ge 0)
}
`;
const FOCUS_PS_CAPTURE = FOCUS_PS_TYPES + `
$fg = [TokiFG]::GetForegroundWindow()
if (Test-TokiWin $fg) { 'toki' } else { 'hwnd:' + [Int64]$fg }
`;
const FOCUS_PS_RESTORE = FOCUS_PS_TYPES + `
$prev = [IntPtr][Int64]$env:TOKI_PREV
$fg = [TokiFG]::GetForegroundWindow()
if ($fg -eq $prev) { 'same'; exit }
if (-not (Test-TokiWin $fg)) { 'user'; exit }
if (-not [TokiFG]::IsWindow($prev)) { 'gone'; exit }
$me = [TokiFG]::GetCurrentThreadId(); $p = 0
$t = [TokiFG]::GetWindowThreadProcessId($fg, [ref]$p)
[void][TokiFG]::AttachThreadInput($me, $t, $true)
$ok = [TokiFG]::SetForegroundWindow($prev)
[void][TokiFG]::AttachThreadInput($me, $t, $false)
'restored:' + $ok
`;

function runFocusPs(script, env) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve('');
    try {
      const { execFile } = require('child_process');
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      execFile(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 8000, env: { ...process.env, ...env } },
        (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
      );
    } catch {
      resolve('');
    }
  });
}

/** 把模型名转成精确匹配的正则：选「Nano Banana 2」时不会误中「Nano Banana 2.1」 */
function buildModelRegex(modelName) {
  const escaped = String(modelName || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\w.])${escaped}(?!\\.?\\d)`, 'i');
}

/**
 * 启动 Chrome 前写入静默偏好：
 * 关掉下载完成后自动弹出的下载气泡、关掉 Google 翻译弹窗、标记上次正常退出（不弹恢复页面）。
 */
function applyQuietChromePrefs(userDataDir) {
  try {
    const defDir = path.join(userDataDir, 'Default');
    fs.mkdirSync(defDir, { recursive: true });
    const prefFile = path.join(defDir, 'Preferences');
    let prefs = {};
    if (fs.existsSync(prefFile)) {
      try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')) || {}; } catch { prefs = {}; }
    }
    prefs.download_bubble = { ...(prefs.download_bubble || {}), partial_view_enabled: false };
    prefs.download = { ...(prefs.download || {}), prompt_for_download: false };
    prefs.translate = { ...(prefs.translate || {}), enabled: false };
    prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
    fs.writeFileSync(prefFile, JSON.stringify(prefs), 'utf8');
  } catch {}
}

/**
 * 在 Flow 网页加载最开始注入（与同事插件同一原理）：
 * 挂钩 Flow 前端模块注册表，拿到 Flow 自己的「放大到 2K（UPSAMPLE_IMAGE）」函数和参数字段名，
 * 之后可直接按图片编号拿 2K 图，不用点进预览页、不用点下载菜单，也不怕离开页面被取消。
 * 同时让页面始终认为自己「可见」，窗口在屏幕外也不会被降速。
 */
function flowPageHookInit() {
  try {
    if (!/(^|\.)labs\.google$|(^|\.)flow\.google(\.com)?$/i.test(location.hostname)) return;
    if (window.__tokiFlow) return;
    const st = { R: null, O: null, M: null };
    window.__tokiFlow = st;
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    } catch {}
    const wrapFn = (t) => {
      if (typeof t !== 'function') return t;
      try {
        const r = Function.prototype.toString.call(t);
        if (r.startsWith('class')) return t;
        if (/function\(\w+,\w+\){return \w+\[\w+\]=\w+}/.test(r)) {
          const orig = t;
          return function (a, c) {
            if (typeof c === 'function') {
              try {
                const s = Function.prototype.toString.call(c);
                if (s.includes('resolution') && s.includes('case "2K":')) {
                  const seg = (s.match(/case "2K":[^;]+\{.+?\}/) || [''])[0];
                  for (const g of seg.match(/\w+:\w+/g) || []) {
                    const [p, v] = g.split(':');
                    if (v === '1') st.O = p;
                    else if (p !== 'description' && p !== 'resolution') st.M = p;
                  }
                }
              } catch {}
            }
            return orig.apply(this, arguments);
          };
        }
        if (r.includes('().getCurrentResult()')) {
          const orig = t;
          return function (a) {
            if (typeof a === 'function') {
              try {
                const c = a();
                if (c && c.mutationKey && c.mutationKey[0] === 'UPSAMPLE_IMAGE' && typeof c.mutationFn === 'function') st.R = c.mutationFn;
              } catch {}
            }
            return orig.apply(this, arguments);
          };
        }
      } catch {}
      return t;
    };
    const wrapObj = (obj) => new Proxy(obj || {}, {
      set(target, key, value, recv) { return Reflect.set(target, key, wrapFn(value), recv); }
    });
    let current = wrapObj(window.default_AiSandboxAngularFrontend);
    Object.defineProperty(window, 'default_AiSandboxAngularFrontend', {
      configurable: true,
      get: () => current,
      set: (v) => { current = v === current ? v : wrapObj(v); }
    });
    window.__tokiUpsample2K = async (mediaId) => {
      if (!st.R || !st.O || !st.M) return { error: 'NO_HOOK', ready: { R: !!st.R, O: !!st.O, M: !!st.M } };
      try {
        const res = await st.R({ [st.M]: mediaId, [st.O]: 1 });
        // 在返回结果里深度查找图片：网址、data:image、或很长的 base64 字符串（取最大的那个）
        let best = '';
        const seen = new Set();
        const shape = (v, d) => {
          if (d > 3) return '…';
          if (typeof v === 'string') return `str(${v.length}):${v.slice(0, 40)}`;
          if (Array.isArray(v)) return `[${v.slice(0, 3).map((x) => shape(x, d + 1)).join(',')}${v.length > 3 ? ',…' : ''}]`;
          if (v && typeof v === 'object') return `{${Object.keys(v).slice(0, 8).map((k) => `${k}:${shape(v[k], d + 1)}`).join(',')}}`;
          return String(v);
        };
        const walk = (v, d) => {
          if (d > 8 || v == null) return;
          if (typeof v === 'string') {
            const isImg = /^https?:\/\//i.test(v) || /^data:image\//i.test(v) || (v.length > 20000 && /^[A-Za-z0-9+/=_-]+$/.test(v.slice(0, 200)));
            if (isImg && v.length > best.length) best = v;
            return;
          }
          if (typeof v !== 'object' || seen.has(v)) return;
          seen.add(v);
          for (const k of Object.keys(v)) walk(v[k], d + 1);
        };
        walk(res, 0);
        if (best) return { image: best };
        return { error: '2K 接口没有返回图片', shape: `字段 ${st.M}/${st.O} 编号 ${String(mediaId).slice(0, 40)} → ` + shape(res, 0).slice(0, 600) };
      } catch (e) {
        // 谷歌把真正的原因（如 PUBLIC_ERROR_UNUSUAL_ACTIVITY）放在 status 里，message 往往是空的
        let why = '';
        try { why = (JSON.stringify(e.status).match(/"([A-Z][A-Z_]{6,})"/) || [])[1] || ''; } catch {}
        return { error: why || String((e && e.message) || e) };
      }
    };
  } catch {}
}

/** 读出 PNG / JPEG / WEBP 的像素尺寸（读不出返回 null） */
function readImageSize(buf) {
  try {
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), ext: 'png' };
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), ext: 'jpg' };
        }
        i += 2 + len;
      }
    }
    if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fmt = buf.toString('ascii', 12, 16);
      if (fmt === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3), ext: 'webp' };
      if (fmt === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, ext: 'webp' };
      if (fmt === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1, ext: 'webp' }; }
    }
  } catch {}
  return null;
}

const isUnusual = (error) => /UNUSUAL_ACTIVITY/.test(error || '');

function interleaveChunksByGroup(taskList, chunkSize) {
  if (!Array.isArray(taskList) || taskList.length <= 1) return taskList;
  const size = Math.max(1, Number(chunkSize) || 5);
  const buckets = new Map();
  for (const t of taskList) {
    const key = t.groupLabel || '__default__';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }
  if (buckets.size <= 1) return taskList;
  const queues = Array.from(buckets.values());
  const out = [];
  let hasMore = true;
  while (hasMore) {
    hasMore = false;
    for (const q of queues) {
      if (q.length > 0) {
        out.push(...q.splice(0, size));
        if (q.length > 0) hasMore = true;
      }
    }
  }
  return out;
}

class FlowAutomationManager {
  constructor({ profilesDir, onLog, onStateChange }) {
    this.profilesDir = profilesDir;
    this.onLog = onLog || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.isRunning = false;
    this.shouldStop = false;
    this.activeContexts = new Set();
    this.loginContexts = new Map();
    this.pendingTasks = [];
    this.queueIndex = 0;
    this.onTaskUpdateCb = null;
    this.currentGroupByDate = true;
    // 每次开始出图都有一个新的运行编号：停止后旧通道发现编号变了就立刻退出，不会“复活”
    this.runId = 0;
    this.currentRunPromise = null;
  }

  log(level, message) {
    const time = new Date().toTimeString().slice(0, 8);
    this.onLog({ time, level, message });
  }

  getProfilePath(accountId) {
    const dir = path.join(this.profilesDir, accountId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 记住用户当前在用的前台窗口（如果前台已经是 Toki 自己的 Chrome，就沿用上次记住的） */
  async rememberUserFocus() {
    const out = await runFocusPs(FOCUS_PS_CAPTURE, { TOKI_MARK: this.profilesDir });
    const m = /^hwnd:(\d+)/.exec(out);
    if (m && m[1] !== '0') this.userFgHwnd = m[1];
  }

  /** 前台被 Toki 的 Chrome 抢走时，还给用户原来的窗口；用户自己切走的不管 */
  async restoreUserFocus({ throttle = false } = {}) {
    if (!this.userFgHwnd || this.focusGuardOff) return;
    if (this._restoringFocus) return;
    // 出图过程中频繁调用时，3 秒内最多查一次，避免反复开后台进程拖慢电脑
    if (throttle && Date.now() - (this._lastFocusCheck || 0) < 3000) return;
    this._lastFocusCheck = Date.now();
    this._restoringFocus = true;
    try {
      const out = await runFocusPs(FOCUS_PS_RESTORE, { TOKI_MARK: this.profilesDir, TOKI_PREV: this.userFgHwnd });
      if (out.startsWith('restored') && !this._focusLogged) {
        this._focusLogged = true;
        this.log('info', '已把键盘焦点还给你原来的窗口（Toki 的浏览器不会停在前台）');
      }
    } finally {
      this._restoringFocus = false;
    }
  }

  async cleanupStaleProfileLock(accountId, userDataDir) {
    try {
      const safeId = String(accountId || '').trim();
      const dir = path.resolve(String(userDataDir || ''));
      if (process.platform === 'win32' && /^[a-zA-Z0-9_-]+$/.test(safeId) && userDataDir) {
        const { execFile: run } = require('child_process');
        // 只结束「用户数据目录正好是这个账号目录」的残留 chrome.exe：
        // 精确匹配完整路径且路径后必须是引号/空格/结尾，acc_1 不会误伤 acc_12，也绝不影响用户自己的日常 Chrome。
        // 路径通过环境变量传入，不拼进命令里。
        await new Promise((resolve) => run(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$p = [regex]::Escape($env:TOKI_PROFILE_DIR) + '(["\\s]|$)'; Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -match ('--user-data-dir="?' + $p) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
          ],
          { timeout: 5000, windowsHide: true, env: { ...process.env, TOKI_PROFILE_DIR: dir } },
          () => resolve() // 失败也继续，下面还会清锁
        ));
      }
    } catch {}
    for (const lockName of ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try {
        fs.rmSync(path.join(userDataDir, lockName), { force: true });
      } catch {}
    }
    await sleep(500);
  }

  async launchPersistent(account, silentMode = false, { guardFocus = true } = {}) {
    if (guardFocus) await this.rememberUserFocus();
    const context = await this._launchPersistentRaw(account, silentMode);
    await context.addInitScript(flowPageHookInit).catch((e) => this.log('warn', `2K 直取钩子注入失败（${e.message}），将改用点界面下载`));
    if (guardFocus) {
      // Chrome 刚启动时可能稍晚一点才把窗口切到前台，所以多还两次
      await this.restoreUserFocus();
      setTimeout(() => this.restoreUserFocus().catch(() => {}), 1200);
      setTimeout(() => this.restoreUserFocus().catch(() => {}), 3500);
    }
    return context;
  }

  async _launchPersistentRaw(account, silentMode = false) {
    const userDataDir = this.getProfilePath(account.id);
    applyQuietChromePrefs(userDataDir);
    // 只保留和普通 Chrome 一样的少量参数：不用 Playwright 默认那 40 多个「测试浏览器」开关
    // （其中有 --enable-automation、--no-sandbox、--disable-extensions、--disable-field-trial-config 等，
    //  会让谷歌的人机检测把它判成自动化测试浏览器 → 「异常活动」）
    const args = [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
      '--disable-session-crashed-bubble',
      // 窗口被挡住或在屏幕外时，页面仍保持「可见」状态（不再最小化，避免整个出图过程页面都处于隐藏状态）
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling'
    ];
    if (silentMode) {
      // 后台静默：窗口放到屏幕外，但保持「正常」状态，不最小化
      args.push('--window-position=-32000,-32000', '--window-size=1360,860');
    } else {
      // 显式拉回屏幕内，防止 Chrome 记住上次静默模式保存的 -32000 坐标导致跑出屏幕外
      args.push('--window-position=80,60', '--window-size=1360,860');
    }
    const proxyArgs = account.proxy && account.proxy.trim() ? [`--proxy-server=${account.proxy.trim()}`] : [];
    // 自己管全部启动参数：Playwright 只需要我们给它 user-data-dir 和调试管道
    const cleanOptions = {
      headless: false,
      acceptDownloads: true,
      viewport: null, // 不做视口模拟，页面尺寸和真实窗口一致
      ignoreDefaultArgs: true,
      args: [`--user-data-dir=${userDataDir}`, '--remote-debugging-pipe', ...args, ...proxyArgs, 'about:blank']
    };
    // 兜底：万一干净模式启动失败，退回老方式（功能不受影响，只是更像测试浏览器）
    const legacyOptions = {
      headless: false,
      acceptDownloads: true,
      viewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [...args],
      ...(proxyArgs.length ? { proxy: { server: account.proxy.trim() } } : {})
    };

    const tryLaunch = async (channel) => {
      try {
        return await chromium.launchPersistentContext(userDataDir, { ...cleanOptions, ...(channel ? { channel } : {}) });
      } catch (cleanErr) {
        if (String(cleanErr.message || '').includes('Target page, context or browser has been closed')) throw cleanErr;
        this.log('warn', `账号 [${account.name}] 干净模式启动失败（${String(cleanErr.message || '').split('\n')[0]}），改用兼容模式启动`);
        return await chromium.launchPersistentContext(userDataDir, { ...legacyOptions, ...(channel ? { channel } : {}) });
      }
    };

    try {
      return await tryLaunch('chrome');
    } catch (err) {
      if (String(err.message || '').includes('Target page, context or browser has been closed')) {
        this.log('warn', `检测到账号 [${account.name}] 上次浏览器进程未完全退出，正在自动清理锁并重启...`);
        await this.cleanupStaleProfileLock(account.id, userDataDir);
        try {
          return await tryLaunch('chrome');
        } catch {}
      }
      // 如果本机未安装 Chrome 频道，优先回退到系统自带 Edge，最后才尝试 Playwright 默认 chromium
      try {
        return await tryLaunch('msedge');
      } catch {
        return await tryLaunch(null);
      }
    }
  }

  /** 诊断：读出页面在谷歌眼里的样子（是否隐藏、是否被标记为自动化） */
  async logPageDiagnostics(page, accName, tag = '') {
    try {
      const d = await page.evaluate(() => ({
        vis: document.visibilityState,
        webdriver: navigator.webdriver,
        focus: document.hasFocus(),
        w: window.innerWidth,
        ow: window.outerWidth
      }));
      const bad = d.vis !== 'visible' || d.webdriver === true;
      this.log(bad ? 'warn' : 'info', `[诊断${tag ? '·' + tag : ''}] ${accName} 页面状态：${d.vis === 'visible' ? '可见' : '隐藏(' + d.vis + ')'} · 自动化标记：${d.webdriver ? '有' : '无'} · 窗口 ${d.ow}/${d.w}`);
      return d;
    } catch {
      return null;
    }
  }

  /**
   * 往 Flow 浏览器注入批量导入的 Google Cookie JSON
   */
  async applyCookiesIfNeeded(context, account) {
    if (!account.cookiesJson) return;
    const markerPath = path.join(this.getProfilePath(account.id), '.cookies_applied');
    if (fs.existsSync(markerPath)) return;
    try {
      const cookies = JSON.parse(account.cookiesJson);
      if (Array.isArray(cookies) && cookies.length > 0) {
        await context.clearCookies().catch(() => {});
        const normalized = cookies.map((c) => {
          const copy = { ...c };
          const ss = String(copy.sameSite || '').toLowerCase();
          if (ss === 'no_restriction' || ss === 'none') {
            copy.sameSite = copy.secure ? 'None' : 'Lax';
          } else if (ss === 'lax') {
            copy.sameSite = 'Lax';
          } else if (ss === 'strict') {
            copy.sameSite = 'Strict';
          } else {
            delete copy.sameSite;
          }
          delete copy.hostOnly;
          delete copy.session;
          delete copy.storeId;
          delete copy.id;
          return copy;
        });
        try {
          await context.addCookies(normalized);
        } catch {
          for (const ck of normalized) {
            await context.addCookies([ck]).catch(() => {});
          }
        }
        fs.writeFileSync(markerPath, String(Date.now()), 'utf-8');
      }
    } catch {
      // ignore invalid cookie json
    }
  }

  /**
   * 打开登录窗口，让用户手动登录一次 Google Flow
   */
  async openLoginWindow(account, customUrl) {
    if (this.loginContexts.has(account.id)) {
      const existing = this.loginContexts.get(account.id);
      try {
        const pages = existing.pages();
        if (pages.length > 0) await pages[0].bringToFront();
        return { ok: true, message: '登录窗口已置顶' };
      } catch {
        this.loginContexts.delete(account.id);
      }
    }

    this.log('info', `正在为账号 [${account.name}] 打开独立 Chrome 登录窗口...`);
    const context = await this.launchPersistent(account, false, { guardFocus: false }); // 登录窗口是给你操作的，不还焦点
    await this.applyCookiesIfNeeded(context, account);
    this.loginContexts.set(account.id, context);

    context.on('close', () => {
      this.loginContexts.delete(account.id);
      this.log('info', `账号 [${account.name}] 登录窗口已关闭，登录状态已自动保存。`);
      this.onStateChange({ type: 'login-window-closed', accountId: account.id });
    });

    const page = context.pages()[0] || (await context.newPage());
    await page.goto(customUrl || FLOW_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    return { ok: true };
  }

  /**
   * 检查输入框中当前挂载的素材芯片数量（精确匹配 '素材'/'Ingredient' 或提示词容器内的缩略图/移除按钮）
   */
  async countRefChips(page) {
    const named = await page.getByRole('button', { name: TEXT.refChip }).count().catch(() => 0);
    if (named > 0) return named;

    // 兼容新版 Flow：在提示词输入框周围寻找已挂载的参考图缩略图（img）或删除芯片按钮
    const chipCount = await page.evaluate(() => {
      const editor = document.querySelector('[contenteditable="true"], textarea:not(.g-recaptcha-response)');
      if (!editor) return 0;
      let container = editor.parentElement;
      for (let i = 0; i < 4 && container; i++) {
        const imgs = container.querySelectorAll('img');
        if (imgs.length > 0) return imgs.length;
        container = container.parentElement;
      }
      return 0;
    }).catch(() => 0);

    return chipCount;
  }

  /** Flow 给新号弹的「新手引导」会盖住整页，什么都点不到。之后每次要点东西时，只要它在就先关掉 */
  async watchWalkthrough(page) {
    const tour = page.locator('.walkthrough-click-shield, .walkthrough-actions').locator('visible=true').first();
    await page.addLocatorHandler(tour, async () => {
      this.log('info', 'Flow 弹出了新手引导，正在自动关掉');
      const buttons = page.locator('.walkthrough-actions button').locator('visible=true');
      const skip = buttons.filter({ hasText: TEXT.skipTour }).first();
      const next = buttons.filter({ hasText: TEXT.nextTour }).first();
      for (let i = 0; i < 10 && (await tour.isVisible().catch(() => false)); i++) {
        const btn = (await skip.isVisible().catch(() => false)) ? skip : next;
        if (!(await btn.isVisible().catch(() => false))) break;
        await btn.click({ timeout: 2000 }).catch(() => {});
        await sleep(400);
      }
      // 按钮认不出来或点不掉：直接藏起来，不挡着就行
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('.walkthrough-click-shield, .walkthrough-actions')) {
          (el.closest('.cdk-overlay-pane') || el).style.setProperty('display', 'none', 'important');
        }
      }).catch(() => {});
    }, { noWaitAfter: true });
  }

  /**
   * 如果当前停留在 Flow 首页，自动点击「项目 -> 新建项目」进入工作台
   */
  async ensureInProjectWorkspace(page) {
    if (page.url().includes('/project/')) return;
    const at = (re) => re.test(page.url().split(/[?#]/)[0]);
    const NOT_LOGGED_IN = '账号未登录或登录已失效，请到账号池点「登录」重新登录';
    this.log('info', '当前处于 Flow 首页，正在自动进入项目工作台...');

    const projectsTab = page.locator(BUTTON.projectsTab).or(page.getByRole('tab', { name: TEXT.projects })).first();
    const newProjBtn = page.locator(BUTTON.newProject).or(page.getByRole('button', { name: TEXT.newProject })).locator('visible=true').first();

    // 等首页按钮加载出来（最多等 12 秒），避免页面还在加载时误判停留在首页
    for (let i = 0; i < 24; i++) {
      if (page.url().includes('/project/')) return;
      if (at(/accounts\.google\.com|\/about\/?$/)) break;
      if (await newProjBtn.isVisible().catch(() => false)) break;
      if (await projectsTab.isVisible().catch(() => false)) break;
      const signInNow = await page.getByRole('button', { name: TEXT.signIn }).first().isVisible().catch(() => false);
      if (signInNow) break;
      await sleep(500);
    }

    // 停在介绍页：点「使用 Google Flow 创建」，登录过的会进首页，没登录的会跳到谷歌登录页
    if (at(/\/about\/?$/)) {
      await page.getByRole('button', { name: /Google Flow/i }).locator('visible=true').first().click({ timeout: 8000 }).catch(() => {});
      await page.waitForURL((u) => !/\/about\/?$/.test(u.pathname), { timeout: 15000, waitUntil: 'domcontentloaded' }).catch(() => {});
      if (!at(/accounts\.google\.com|\/about\/?$|\/project\//)) await projectsTab.or(newProjBtn).first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
    }
    if (at(/accounts\.google\.com/)) throw new Error(NOT_LOGGED_IN);

    if (await projectsTab.isVisible().catch(() => false)) {
      await projectsTab.click();
      await sleep(600);
    }

    if (await newProjBtn.isVisible().catch(() => false)) {
      await newProjBtn.click();
      this.log('info', '已点击「新建项目」，等待进入工作台...');
      await page.waitForURL(/\/project\//, { timeout: 20000 }).catch(() => {});
      await page.locator('[contenteditable="true"], textarea:not(.g-recaptcha-response)').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
      await sleep(500);
    }

    if (!page.url().includes('/project/')) {
      const signInVisible = await page.getByRole('button', { name: TEXT.signIn }).first().isVisible().catch(() => false);
      if (signInVisible) {
        throw new Error(NOT_LOGGED_IN);
      }
      throw new Error('进不去 Flow 出图页面，找不到「新建项目」。请到账号池点「登录」看看：有弹窗就关掉，网页语言要用中文、英文、韩文或意大利文');
    }
  }

  /** 提示词框右边的「开始生成」按钮 */
  async submitButton(page) {
    const byClass = page.locator(BUTTON.submit).locator('visible=true').first();
    if (await byClass.isVisible().catch(() => false)) return byClass;
    const byName = page.getByRole('button', { name: TEXT.submit }).first();
    return (await byName.isVisible().catch(() => false)) ? byName : page.locator('button:has-text("arrow_forward")').last();
  }

  /**
   * 关闭可能弹出的 Flow 点数奖励弹窗（永远点“不用了”）
   */
  async dismissRewardPopup(page) {
    const noThanks = page.getByRole('button', { name: TEXT.noThanks }).first();
    if (await noThanks.isVisible().catch(() => false)) {
      await noThanks.click().catch(() => {});
      await sleep(500);
    }
  }

  /**
   * 确保 Flow 参数锁定为：图片 + 指定尺寸（默认 9:16） + 指定模型（默认 Nano Banana 2.1） + 指定出图数量（默认 x1）
   */
  async ensureFlowParams(page, flowModel = 'Nano Banana 2.1', flowOutputCount = 1, aspectRatio = '9:16') {
    const ratio = cleanRatio(aspectRatio);
    let badRatio = '';
    const targetModel = flowModel || 'Nano Banana 2.1';
    let lastSeen = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await this.ensureFlowParamsOnce(page, targetModel, flowOutputCount, ratio);
      if (res.modelOk && res.ratioOk) {
        page.__tokiRatio = ratio;
        return;
      }
      badRatio = res.modelOk ? res.seenRatio || '读不到' : '';
      lastSeen = res.seen || lastSeen;
      if (badRatio) this.log('warn', `尺寸核对未通过（第 ${attempt}/3 次）：要求 ${ratio}，页面显示 ${badRatio}，重新切换...`);
      else this.log('warn', `模型核对未通过（第 ${attempt}/3 次）：要求「${targetModel}」，页面显示「${res.seen || '读不到'}」${res.reason ? `（${res.reason}）` : ''}，重新切换...`);
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(1500);
    }
    // 设置按钮一直没出现：是这个号的页面不对，不是模型不对，让外面换号
    if (!lastSeen) throw new Error('Flow 页面里找不到出图设置按钮');
    if (badRatio) throw new Error(`MODEL_MISMATCH: 无法切换到尺寸 ${ratio}（页面显示 ${badRatio}），为防止出错尺寸已停止本通道`);
    // 宁可停下也不暗中用错模型出图、白烧额度
    throw new Error(`MODEL_MISMATCH: 无法切换到模型「${targetModel}」（页面显示「${lastSeen || '读不到'}」），为防止用错模型出图已停止本通道`);
  }

  /** 有的号会停在「Flow 智能体」聊天模式，出图设置被换掉了：收起聊天面板并关掉智能体，回到普通出图 */
  async leaveAgentMode(page) {
    const closePanel = page.locator('button:has-text("right_panel_close")').first();
    if (await closePanel.isVisible().catch(() => false)) {
      await closePanel.click().catch(() => {});
      await sleep(1500);
    }
    const agentOn = page.locator('button[aria-pressed="true"]').filter({ hasText: /spark/ }).first();
    if (await agentOn.isVisible().catch(() => false)) {
      await agentOn.click().catch(() => {});
      await sleep(1500);
      this.log('info', '这个号停在 Flow 智能体聊天模式，已自动切回普通出图');
    }
  }

  /** 切一次参数并核对模型和尺寸，返回 { modelOk, ratioOk, seen, seenRatio, reason } */
  async ensureFlowParamsOnce(page, targetModel, flowOutputCount = 1, ratio = '9:16') {
    let seenRatio = '';
    const targetCount = Math.max(1, Math.min(4, Number(flowOutputCount) || 1));
    const countTag = `x${targetCount}`;
    const modelRegex = buildModelRegex(targetModel);
    let modelOk = false;
    let seen = '';
    let reason = '';

    try {
      const byName = page.locator(BUTTON.settings).or(page.getByRole('button', { name: TEXT.settings })).locator('visible=true').first();
      const byModel = page.getByRole('button', { name: /Nano Banana|Imagen|Veo/i }).last();
      const findTrigger = async () => ((await byName.isVisible().catch(() => false)) ? byName : byModel);
      let paramTrigger = await findTrigger();
      if (!(await paramTrigger.isVisible().catch(() => false))) {
        await this.leaveAgentMode(page);
        paramTrigger = await findTrigger();
      }
      if (!(await paramTrigger.isVisible().catch(() => false))) {
        return { modelOk: false, seen: '', reason: '找不到参数设置按钮' };
      }

      const currentText = (await paramTrigger.innerText().catch(() => '')) || '';
      if (modelRegex.test(currentText) && ratio === '9:16' && currentText.includes('crop_9_16') && currentText.includes(countTag)) {
        this.log('info', `Flow 参数已锁定：图片 / 9:16 / ${targetModel} / ${countTag}`);
        return { modelOk: true, ratioOk: true, seen: targetModel, seenRatio: ratio };
      }

      // 设置面板选完不会自己关，还开着时再点按钮反而会把它关掉
      const panel = page.locator('.cdk-overlay-pane button:has-text("arrow_drop_down")').first();
      if (!(await panel.isVisible().catch(() => false))) await paramTrigger.click();
      await panel.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      await sleep(400);

      const settingsPane = page.locator('.cdk-overlay-pane').last();

      // 1. 确保选「图片」模式
      const imgTab = settingsPane.locator('[role="radio"], button').filter({ hasText: TEXT.image }).first();
      if (await imgTab.isVisible().catch(() => false)) {
        await imgTab.click();
        await sleep(300);
      }

      // 2. 选尺寸，选完读回来核对（Flow 会记住上次用的尺寸，不能当它默认就是 9:16）
      const ratioDropdown = page.locator('.cdk-overlay-pane button:has-text("arrow_drop_down")').filter({ hasText: /\d+:\d+/ }).first();
      const readRatio = async () => (((await ratioDropdown.innerText({ timeout: 2000 }).catch(() => '')) || '').match(/\d+:\d+/) || [''])[0];
      seenRatio = await readRatio();
      if (seenRatio && seenRatio !== ratio) {
        await ratioDropdown.click();
        await sleep(500);
        const ratioPane = page.locator('.cdk-overlay-pane').last();
        const opt = ratioPane.locator('button, [role="option"], [role="menuitem"]').filter({ hasText: new RegExp(`(^|\\D)${ratio}(\\D|$)`) }).first();
        if (await opt.isVisible().catch(() => false)) {
          await opt.click();
          await sleep(500);
        } else {
          await page.keyboard.press('Escape').catch(() => {});
          await sleep(200);
        }
        seenRatio = await readRatio();
      }

      // 3. 确保模型为指定模型（默认 Nano Banana 2.1，必须限定在二级弹窗 .cdk-overlay-pane 内点击）
      const modelDropdown = settingsPane.locator('button:has-text("arrow_drop_down")').filter({ hasText: /Nano Banana|Imagen|Veo/i }).first();
      const readModelText = async () => ((await modelDropdown.innerText().catch(() => '')) || '').replace(/arrow_drop_down/g, '').replace(/\s+/g, ' ').trim();
      if (await modelDropdown.isVisible().catch(() => false)) {
        const mTxt = await readModelText();
        if (!modelRegex.test(mTxt)) {
          await modelDropdown.click();
          await sleep(500);
          const menuPane = page.locator('.cdk-overlay-pane').last();
          const optModel = menuPane.locator('button, [role="option"], [role="menuitem"]').filter({ hasText: modelRegex }).first();
          if (await optModel.isVisible().catch(() => false)) {
            await optModel.click();
            await sleep(500);
          } else {
            const opts = await menuPane.locator('button, [role="option"], [role="menuitem"]').allInnerTexts().catch(() => []);
            reason = `下拉里没有该模型，可选：${opts.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 6).join(' / ') || '无'}`;
            await page.keyboard.press('Escape').catch(() => {});
            await sleep(200);
          }
        }
        // 切换完二次核对：以下拉框上实际显示的模型为准
        seen = await readModelText();
        modelOk = modelRegex.test(seen);
      }

      // 4. 确保输出数量为 x1 / x2 / x3 / x4
      const countRegex = new RegExp(`^${countTag}$`, 'i');
      const countBtn = settingsPane.locator('[role="radio"], button').filter({ hasText: countRegex }).first();
      if (await countBtn.isVisible().catch(() => false)) {
        await countBtn.click();
        await sleep(300);
      }

      // 确保关闭所有设置弹窗（防止 backdrop 遮挡输入框）
      for (let esc = 0; esc < 3; esc++) {
        const hasBackdrop = await page.locator('.cdk-overlay-backdrop').first().isVisible().catch(() => false);
        if (!hasBackdrop) break;
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(250);
      }
      if (await panel.isVisible().catch(() => false)) {
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(300);
        if (await panel.isVisible().catch(() => false)) await paramTrigger.click().catch(() => {});
        await sleep(300);
      }
      const finalTriggerText = ((await paramTrigger.innerText().catch(() => '')) || '').replace(/\s+/g, ' ');
      // 弹窗里没找到模型下拉框时，退而用参数按钮上的文字核对
      if (!seen) {
        seen = finalTriggerText;
        modelOk = modelRegex.test(finalTriggerText);
        if (!modelOk && !reason) reason = '设置面板里找不到模型下拉框';
      }
      if (modelOk && seenRatio === ratio) this.log('info', `已确认 Flow 参数：图片 / ${ratio} / ${targetModel} / ${countTag}`);
    } catch (e) {
      reason = `检查参数异常: ${errText(e)}`;
    }
    return { modelOk, ratioOk: seenRatio === ratio, seen, seenRatio, reason };
  }

  /**
   * 尝试确保提示框挂上了所有指定的本地底图（支持单张或多张）
   */
  async ensureReferenceImages(page, refImagePaths) {
    const paths = Array.isArray(refImagePaths) ? refImagePaths.filter(Boolean) : [refImagePaths].filter(Boolean);
    if (paths.length === 0) return true;

    let currentChips = await this.countRefChips(page);
    if (currentChips >= paths.length) return true;

    for (let idx = currentChips; idx < paths.length; idx++) {
      const ok = await this.attachSingleReferenceImage(page, paths[idx]);
      if (!ok) return false;
      currentChips = await this.countRefChips(page);
    }
    return currentChips >= paths.length;
  }

  /**
   * 挂载单张本地底图到提示框
   */
  async attachSingleReferenceImage(page, refImagePath) {
    const beforeChips = await this.countRefChips(page);

    const refFileName = path.basename(refImagePath);
    const refBaseName = path.parse(refFileName).name;

    // 点击 '+' 添加素材按钮
    const addBtn = page.locator(BUTTON.addRef).or(page.getByRole('button', { name: TEXT.addRef })).locator('visible=true').first();
    await addBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    if (!(await addBtn.isVisible().catch(() => false))) {
      throw new Error('未找到添加底图按钮 (+)，请确认页面处于 Flow 项目工作台');
    }
    await addBtn.click();
    await sleep(900);

    // 弹窗容器（Angular Material cdk-overlay-container），限定只在弹窗内部操作
    const overlay = page.locator('.cdk-overlay-container').last();

    // 切到“上传的内容”标签
    const uploadedTab = overlay.locator('button, [role="tab"]').filter({ hasText: TEXT.uploads, hasNotText: TEXT.uploadMedia }).first();
    if (await uploadedTab.isVisible().catch(() => false)) {
      await uploadedTab.click({ timeout: 5000 }).catch(() => {});
      await sleep(800);
    }

    // 优先在弹窗内的列表中寻找是否已经上传过完全同名的底图（禁止截断前12字，防止 ChatGPT Image... 重名乱垫图）
    const existingInOverlay = overlay.locator(`button:has-text("${refBaseName}")`).first();
    if (await existingInOverlay.isVisible().catch(() => false)) {
      await existingInOverlay.click({ timeout: 5000 });
      await sleep(800);
    } else {
      // 未找到则点击“上传媒体”按钮上传本地底图文件
      let uploadBtn = overlay.locator('button').filter({ hasText: TEXT.uploadMedia }).first();
      if (!(await uploadBtn.isVisible().catch(() => false))) uploadBtn = overlay.locator('button:has-text("upload")').filter({ hasNotText: TEXT.uploads }).first();
      if (await uploadBtn.isVisible().catch(() => false)) {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10000 }),
          uploadBtn.click({ timeout: 5000 })
        ]);
        await chooser.setFiles(refImagePath);
        this.log('info', `正在上传本地底图: ${refFileName}`);
        await sleep(500);
      } else {
        const fileInput = page.locator('input[type="file"]').first();
        if ((await fileInput.count()) > 0) {
          await fileInput.setInputFiles(refImagePath);
          this.log('info', `正在上传本地底图: ${refFileName}`);
          await sleep(500);
        }
      }
    }

    // 等待「添加到提示」按钮变为可用，或底图芯片已自动挂载到提示框
    const addPromptBtn = overlay.locator('button').filter({ hasText: TEXT.addToPrompt }).first();
    let clickedAddPrompt = false;
    const waitEnableStart = Date.now();
    while (Date.now() - waitEnableStart < 25000) {
      if (await this.countRefChips(page) > beforeChips) {
        clickedAddPrompt = true;
        break;
      }
      if (await addPromptBtn.isVisible().catch(() => false)) {
        const disabled = await addPromptBtn.isDisabled().catch(() => false);
        if (!disabled) {
          await addPromptBtn.click({ timeout: 5000 });
          clickedAddPrompt = true;
          this.log('info', '已点击「添加到提示」按钮');
          await sleep(500);
          break;
        }
      }
      const uploadErrVisible = await overlay.getByText(TEXT.uploadRefused).first().isVisible().catch(() => false);
      if (uploadErrVisible) {
        throw new Error(`Flow 拒绝上传底图「${refFileName}」（可能触发平台限制或图片异常）`);
      }
      await sleep(400);
    }
    if (!clickedAddPrompt) {
      this.log('warn', '等待「添加到提示」按钮可用超时，尝试直接校验底图芯片...');
    }

    // 再次精确校验芯片数量（铁律防漏垫图：必须比挂载前增加至少 1 个）
    let chips = await this.countRefChips(page);
    if (chips <= beforeChips) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(600);
      chips = await this.countRefChips(page);
    }
    return chips > beforeChips;
  }

  /**
   * 统计当前项目网格中已生成的成品图片卡片数量（排除正在生成中的占位卡片）
   */
  async countCompletedTiles(page) {
    return await page.evaluate((generating) => {
      const tiles = Array.from(document.querySelectorAll('flow-grid-tile-container'));
      let ready = 0;
      for (const t of tiles) {
        const txt = (t.innerText || '').trim();
        // 正在生成中的卡片通常带有百分比或“正在生成”提示
        if (txt.includes('%') || generating.test(txt)) continue;
        const img = t.querySelector('img');
        if (img && img.src) ready += 1;
      }
      return ready;
    }, TEXT.generating).catch(() => 0);
  }

  /**
   * 读取网格里每张卡片的状态（按页面顺序，Flow 是最新的排最前）
   * aria 是卡片上的提示词文字，mediaId 是成图的唯一编号
   */
  async snapshotTiles(page) {
    return await page.evaluate((text) => {
      return Array.from(document.querySelectorAll('flow-grid-tile-container')).map((t) => {
        const img = t.querySelector('img[data-media-id]');
        const pending = !!t.querySelector('flow-pending-tile');
        const txt = (t.innerText || '').trim();
        const unusual = text.unusual.test(txt);
        const failed = !pending && !img && (unusual || text.failed.test(txt));
        return {
          aria: t.getAttribute('aria-label') || '',
          mediaId: img ? img.getAttribute('data-media-id') || '' : '',
          src: img ? img.getAttribute('src') || '' : '',
          pending,
          failed,
          unusual,
          why: failed ? txt.replace(/\s+/g, ' ').slice(0, 100) : ''
        };
      });
    }, { unusual: TEXT.unusual, failed: TEXT.failed }).catch(() => []);
  }

  async snapshotTileIds(page) {
    const tiles = await this.snapshotTiles(page);
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const before = { ids: new Set(), pending: new Map(), failed: new Map(), pendingTotal: 0, failedTotal: 0 };
    for (const t of tiles) {
      if (t.mediaId) before.ids.add(t.mediaId);
      const key = norm(t.aria);
      if (t.pending) { before.pending.set(key, (before.pending.get(key) || 0) + 1); before.pendingTotal += 1; }
      if (t.failed) { before.failed.set(key, (before.failed.get(key) || 0) + 1); before.failedTotal += 1; }
    }
    return before;
  }

  /**
   * 把本批新出的图对应到每个词：优先按卡片上的提示词文字匹配；
   * 若 Flow 把长提示词自动改写成简短英文/中文摘要（如 "Pastor blessing home with oil"）导致文字对不上，
   * 或卡片没有文字时，自动改按「最新排最前」的顺序对应，绝不丢图或白等超时。
   */
  mapTilesToTasks(tiles, before, submitted, count) {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const same = (a, k) => a === k || (a.length >= 20 && (k.startsWith(a) || a.startsWith(k)));
    let byTask = submitted.map(() => []);
    const refNames = new Set();
    for (const task of submitted) {
      for (const p of task.refImagePaths || []) {
        const base = path.basename(String(p || '')).trim();
        if (base) refNames.add(norm(base));
      }
    }
    // 图刚出来时「生成中」标记还会留一会儿：这时还算生成中，不然同一张会被数两遍，后面的图和文件名就全错位
    const isNewDone = (t) => t.mediaId && !t.pending && !before.ids.has(t.mediaId);
    const newDone = tiles.filter((t) => isNewDone(t) && !refNames.has(norm(t.aria)));
    let matchedCount = 0;

    if (newDone.length > 0 && tiles.some((t) => norm(t.aria))) {
      const keys = [];
      submitted.forEach((task, idx) => {
        const k = norm(task.prompt);
        let entry = keys.find((e) => e.key === k);
        if (!entry) { entry = { key: k, tasks: [] }; keys.push(entry); }
        entry.tasks.push(idx);
      });
      for (const { key, tasks } of keys) {
        const match = (t) => same(norm(t.aria), key);
        const doneTiles = newDone.filter(match).reverse(); // 最早提交的排在前面
        matchedCount += doneTiles.length;
        doneTiles.forEach((t, i) => {
          const taskIdx = tasks[Math.floor(i / count)];
          if (taskIdx !== undefined) byTask[taskIdx].push({ mediaId: t.mediaId, src: t.src });
        });
      }
    }

    const pendingNew = tiles.filter((t) => t.pending).length - before.pendingTotal;
    const failedNew = tiles.filter((t) => t.failed).length - before.failedTotal;

    let usedOrderFallback = false;
    // 只要有任何新出图没通过提示词文字匹配上（Flow 改写了 aria-label 或为空），全部改用顺序映射
    if (newDone.length > 0 && matchedCount < newDone.length) {
      usedOrderFallback = true;
      byTask = submitted.map(() => []);
      // 优先按「卡片位置」对应：失败/生成中的卡片也占一个位置，避免中间有一张失败时后面的图整体错位到别的词上
      const nonRef = tiles.filter((t) => !refNames.has(norm(t.aria)));
      const topN = newDone.length + Math.max(0, failedNew) + Math.max(0, pendingNew);
      const top = nonRef.slice(0, topN);
      if (top.length === topN && top.filter(isNewDone).length === newDone.length) {
        top.slice().reverse().forEach((t, i) => {
          if (!isNewDone(t)) return;
          const taskIdx = Math.floor(i / count);
          if (taskIdx < byTask.length) byTask[taskIdx].push({ mediaId: t.mediaId, src: t.src });
        });
      } else {
        const ordered = newDone.slice().reverse();
        ordered.forEach((t, i) => {
          const taskIdx = Math.floor(i / count);
          if (taskIdx < byTask.length) byTask[taskIdx].push({ mediaId: t.mediaId, src: t.src });
        });
      }
    }

    const unusual = failedNew > 0 && tiles.some((t) => t.failed && t.unusual);
    const settled = newDone.length >= submitted.length * count || (pendingNew <= 0 && newDone.length + Math.max(0, failedNew) >= submitted.length * count);
    // 没画成的词：把失败卡片上写的原因带回去
    const why = submitted.map((task) => (tiles.find((t) => t.failed && !t.unusual && same(norm(t.aria), norm(task.prompt))) || {}).why || '');
    return { byTask, settled, unusual, usedOrderFallback, why, pendingNew, newDoneCount: newDone.length };
  }

  /**
   * 后台静默模式：把浏览器窗口保持在屏幕外（不最小化）。
   * 以前是最小化，页面整个出图过程都处于「隐藏」状态，人工操作不可能这样，容易被谷歌判成异常活动。
   * （方法名保留 keepMinimized，避免改动各处调用）
   */
  async keepMinimized(page) {
    if (!page) return;
    if (!this.currentSilent) {
      await this.restoreUserFocus({ throttle: true }).catch(() => {});
      return;
    }
    try {
      const cdp = await page.context().newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
      if (bounds && bounds.windowState !== 'normal') {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
      if (!bounds || bounds.windowState !== 'normal' || bounds.left > -10000) {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 1360, height: 860 } });
      }
      await cdp.detach().catch(() => {});
    } catch {}
    await this.restoreUserFocus({ throttle: true }).catch(() => {});
  }

  /** 确保页面回到网格，不在大图预览页 */
  async ensureGridPage(page, gridUrl) {
    await page.keyboard.press('Escape').catch(() => {});
    if (page.url() === gridUrl) return;
    await sleep(300);
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(300);
    if (page.url() !== gridUrl) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await sleep(600);
      if (page.url() !== gridUrl) await page.goto(gridUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(1200);
    }
  }

  /** 关掉预览页右上角可能挡住下载按钮的「正在下载」提示条 */
  async dismissPreviewToast(page) {
    const closeToast = page.locator('button').filter({ hasText: TEXT.close }).locator('visible=true').first();
    if (await closeToast.isVisible().catch(() => false)) {
      await closeToast.click({ force: true }).catch(() => {});
      await sleep(200);
    }
  }

  /** 在当前大图预览页点击「下载 → 2K / 1K」 */
  async clickPreviewDownloadOption(page, label) {
    const btnSel = BUTTON.download;
    const menuItem = page.locator(`[role="menuitem"]:has-text("${label}"), button:has-text("${label}")`).locator('visible=true').first();
    const btn = page.locator(btnSel).locator('visible=true').first();
    await btn.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    for (let a = 0; a < 3; a++) {
      await this.dismissPreviewToast(page);
      if (!(await btn.isVisible().catch(() => false))) return false;
      await btn.click({ force: true, timeout: 5000 }).catch(() => {});
      await menuItem.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      if (await menuItem.isVisible().catch(() => false)) {
        await menuItem.click({ force: true, timeout: 5000 }).catch(() => {});
        return true;
      }
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(350);
    }
    return false;
  }

  /**
   * 单浏览器顺序下载（不复制 Cookie、不另开无头浏览器、不新建标签页、不抢焦点）：
   * 1. 在当前账号自己的最小化窗口里，逐张点进大图预览页（/edit/...）；
   * 2. 点击「下载 → 2K」后一直停在该图预览页等待（离开或切换会取消 Flow 的 2K 放大），最多等 40 秒；
   * 3. 2K 没出来就在同一预览页降级点 1K（最多等 25 秒，期间 2K 先到仍优先存 2K）；
   * 4. 单张完成或超时后再退回网格处理下一张；最后仍失败才走原图兜底。
   */
  /**
   * 直接调用 Flow 自己的 2K 放大函数拿图（同事插件的做法），不点界面、不进预览页。
   * 成功返回 { buf, size }；失败返回 { error }，error 为 NO_HOOK 表示页面钩子还没就绪。
   */
  async fetch2KViaApi(page, mediaId, context, timeoutMs = 90000) {
    let r;
    try {
      r = await Promise.race([
        page.evaluate((id) => (window.__tokiUpsample2K ? window.__tokiUpsample2K(id) : { error: 'NO_HOOK' }), mediaId),
        sleep(timeoutMs).then(() => ({ error: `等待 ${Math.round(timeoutMs / 1000)} 秒仍未返回` }))
      ]);
    } catch (e) {
      return { error: e.message };
    }
    if (!r || !r.image) return { error: ((r && r.error) || '2K 接口没有返回图片') + (r && r.shape ? `；返回内容：${r.shape}` : '') };
    let buf;
    const s = String(r.image);
    if (/^https:\/\//i.test(s)) {
      const res = await context.request.get(s, { timeout: 60000 }).catch((e) => ({ err: e }));
      if (res.err || !res.ok()) return { error: res.err ? res.err.message : `2K 地址返回 HTTP ${res.status()}` };
      buf = await res.body();
    } else {
      buf = Buffer.from(s.replace(/^data:[^,]*,/, ''), 'base64');
    }
    const size = readImageSize(buf);
    if (!size) return { error: '2K 接口返回的不是图片' };
    return { buf, size };
  }

  /** 只存到小图的先记在这个页面上，过一会儿再补 2K。记下文件大小和时间，用户动过的文件不覆盖 */
  remember2K(page, it) {
    if (!it.mediaId || it.no2K) return;
    try {
      const { size, mtimeMs } = fs.statSync(it.outFile);
      (page.__toki2K = page.__toki2K || []).push({ mediaId: it.mediaId, outFile: it.outFile, label: it.label, size, mtimeMs });
    } catch {}
  }

  /** 把之前只存到小图的补成 2K；又被谷歌拒绝就马上停下，不连着要 */
  async fill2K(page, context, stopCheck) {
    const list = page.__toki2K || [];
    const left = [];
    let refused = false;
    for (const it of list) {
      let st = null;
      try { st = fs.statSync(it.outFile); } catch {}
      if (!st || st.size !== it.size || st.mtimeMs !== it.mtimeMs) continue; // 已被移走、改名或重画
      if (refused || stopCheck()) { left.push(it); continue; }
      const r = await this.fetch2KViaApi(page, it.mediaId, context, 60000);
      if (r.buf && Math.max(r.size.w, r.size.h) >= 2000) {
        await fs.promises.writeFile(it.outFile, r.buf);
        this.log('success', `${it.label} 已补成 2K（${r.size.w}×${r.size.h}）`);
      } else {
        refused = isUnusual(r.error);
        left.push(it);
      }
    }
    page.__toki2K = left;
    return left.length;
  }

  /** 全部画完后，还有没补上 2K 的就隔一会儿再试，最多两次 */
  async finish2K(page, context, stopCheck, reload) {
    for (const seconds of [30, 90]) {
      const n = (page.__toki2K || []).length;
      if (!n || stopCheck()) return;
      this.log('info', `还有 ${n} 张没拿到 2K，${seconds} 秒后自动再补一次（图已经存好，可以先看）`);
      for (let i = 0; i < seconds && !stopCheck(); i += 1) await sleep(1000);
      if (stopCheck()) return;
      await reload();
      await this.waitHook(page);
      await this.fill2K(page, context, stopCheck);
    }
    const left = page.__toki2K || [];
    if (left.length) this.log('warn', `谷歌一直没给 2K，这 ${left.length} 张先是 1K：${left.map((x) => x.label).join('、')}`);
  }

  /** 刷新后等 Flow 的放大模块加载好 */
  async waitHook(page) {
    await page.waitForFunction(() => { const f = window.__tokiFlow; return f && f.R && f.O && f.M; }, null, { timeout: 12000 }).catch(() => {});
  }

  /** 补救：点界面只拿到 1K 的，再用 2K 接口试一次，拿到真 2K 就覆盖 */
  async upgrade1KTo2K(page, items, context, stopCheck) {
    for (const it of items) {
      if (stopCheck()) break;
      if (!it.saved || it.method !== '1K' || !it.mediaId || it.no2K || it.refused) continue;
      const r = await this.fetch2KViaApi(page, it.mediaId, context, 60000);
      if (r.buf && Math.max(r.size.w, r.size.h) >= 2000) {
        await fs.promises.writeFile(it.outFile, r.buf);
        it.method = '2K';
        it.dims = `${r.size.w}×${r.size.h}`;
        this.log('info', `${it.label} 已补成 2K（${it.dims}）`);
      }
    }
  }

  async downloadBatchTiles(page, items, context, isStopped, reload = async () => {}) {
    if (!items || items.length === 0) return;
    const stopCheck = () => (typeof isStopped === 'function' ? isStopped() : this.shouldStop);

    // 第一步：先用 Flow 自己的 2K 函数直接取图（快、稳、不碰界面）；拿不到的再走下面点界面的老办法
    let hookMissingLogged = false;
    let refusals = 0; // 谷歌以「异常活动」拒绝给 2K 的次数：第一次停 15 秒刷新再试，第二次就不再要，先存小图以后补
    for (const it of items) {
      if (stopCheck() || it.saved || !it.mediaId) continue;
      if (refusals >= 2) { it.refused = true; continue; }
      let r = await this.fetch2KViaApi(page, it.mediaId, context);
      if (isUnusual(r.error)) {
        refusals += 1;
        if (refusals === 1) {
          this.log('warn', `${it.label} 谷歌暂时不给 2K（异常活动），停 15 秒再试`);
          for (let i = 0; i < 15 && !stopCheck(); i += 1) await sleep(1000);
          if (stopCheck()) break;
          await reload();
          await this.waitHook(page);
          r = await this.fetch2KViaApi(page, it.mediaId, context);
          if (isUnusual(r.error)) refusals += 1;
        }
        if (isUnusual(r.error)) {
          it.refused = true;
          this.log('warn', '谷歌还是不给 2K，这批先存 1K，之后自动补');
          continue;
        }
      }
      if (/MODEL_REQUIREMENT_MISMATCH/.test(r.error || '')) it.no2K = true; // 这张图本来就不能放大，重试没用
      if (!r.buf && !it.no2K && r.error !== 'NO_HOOK' && !stopCheck()) {
        // 偶发失败（网络抖动、Flow 放大接口一时没响应）：等一下再试一次，尽量不退回点界面
        this.log('warn', `${it.label} 2K 直取失败（${r.error}），3 秒后重试`);
        await sleep(3000);
        r = await this.fetch2KViaApi(page, it.mediaId, context);
      }
      if (r.buf) {
        await fs.promises.writeFile(it.outFile, r.buf);
        it.saved = true;
        it.method = '2K';
        it.dims = `${r.size.w}×${r.size.h}`;
        const [rw, rh] = String(it.ratio || '').split(':').map(Number);
        if (rh && Math.abs(r.size.w / r.size.h / (rw / rh) - 1) > 0.1) this.log('warn', `${it.label} 出来的图是 ${it.dims}，和选的尺寸 ${it.ratio} 对不上`);
        if (Math.max(r.size.w, r.size.h) < 2000) {
          it.method = '1K';
          this.log('warn', `${it.label} 2K 接口返回尺寸偏小：${it.dims}`);
        }
      } else if (r.error === 'NO_HOOK') {
        if (!hookMissingLogged) {
          this.log('warn', '2K 直取功能暂未就绪（Flow 页面还没加载放大模块），本批先用点界面下载，之后会自动切换');
          hookMissingLogged = true;
        }
      } else {
        it.directFailed = true;
        this.log('warn', `${it.label} 2K 直取重试仍失败（${r.error}），改用点界面下载`);
      }
    }
    if (items.every((x) => x.saved && x.method === '2K')) {
      this.log('info', `本批下载：2K ${items.length} 张（直取）`);
      if (!refusals) await this.fill2K(page, context, stopCheck);
      return;
    }
    // 谷歌正在拒绝时点界面要 2K 也一样被拒，还会加重怀疑：直接存网页原图（1K）
    for (const it of items.filter((x) => x.refused && !x.saved && !stopCheck())) {
      try {
        await this.directOriginal(it.src, it.outFile, context);
        it.saved = true;
        it.method = '1K';
      } catch {}
    }
    if (!page.__tokiDl) {
      page.__tokiDl = [];
      page.on('download', (d) => page.__tokiDl.push({ d, name: String(d.suggestedFilename() || ''), t: Date.now(), claimed: false }));
    }
    const cutoff = Date.now() - 5 * 60 * 1000;
    page.__tokiDl = page.__tokiDl.filter((x) => !x.claimed || x.t >= cutoff);

    const gridUrl = page.url().includes('/edit/') ? page.url().split('/edit/')[0] : page.url();
    const is2KName = (name) => /_2k\./i.test(name) || /_2k$/i.test(String(name || '').replace(/\.[a-z0-9]+$/i, ''));
    const belongsToOther = (entry, cur) => {
      const low = String(entry.name || '').toLowerCase();
      return items.some((other) => other !== cur && other.shortId && other.shortId !== cur.shortId && low.includes(other.shortId));
    };
    const find2K = (cur, sinceIdx) => (page.__tokiDl || []).slice(sinceIdx).find((x) => !x.claimed && !belongsToOther(x, cur) && is2KName(x.name));
    const findByShortId = (cur, sinceIdx) => (cur.shortId ? (page.__tokiDl || []).slice(sinceIdx).find((x) => !x.claimed && !belongsToOther(x, cur) && String(x.name || '').toLowerCase().includes(cur.shortId)) : null);
    const findAny = (cur, sinceIdx) => (page.__tokiDl || []).slice(sinceIdx).find((x) => !x.claimed && !belongsToOther(x, cur));

    for (const it of items) {
      if (stopCheck()) break;
      if (it.saved) continue;
      // 点过一次界面后 Flow 通常就加载了放大模块，再试一次直取
      if ((hookMissingLogged || it.directFailed) && it.mediaId) {
        const r = await this.fetch2KViaApi(page, it.mediaId, context);
        if (r.buf) {
          await fs.promises.writeFile(it.outFile, r.buf);
          it.saved = true;
          it.method = '2K';
          it.dims = `${r.size.w}×${r.size.h}`;
          continue;
        }
      }
      try {
        await this.keepMinimized(page);
        if (page.url() !== gridUrl) await this.ensureGridPage(page, gridUrl);
        const safeId = String(it.mediaId || '').replace(/"/g, '');
        if (!safeId) {
          it.error = '缺少图片编号';
          continue;
        }
        const tile = page.locator(`flow-grid-tile-container:has(img[data-media-id="${safeId}"])`).first();
        for (let w = 0; w < 12 && !(await tile.count().catch(() => 0)); w++) {
          if (w === 6) await page.mouse.wheel(0, 600).catch(() => {});
          await sleep(500);
        }
        if (!(await tile.count().catch(() => 0))) {
          it.error = '网格中未找到该图片卡片';
          continue;
        }

        await tile.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
        const imgEl = tile.locator('img').first();
        for (let t = 0; t < 3 && !page.url().includes('/edit/'); t++) {
          await ((await imgEl.count().catch(() => 0)) ? imgEl : tile).click({ force: true, timeout: 5000 }).catch(() => {});
          for (let w = 0; w < 15 && page.url() === gridUrl; w++) await sleep(200);
        }
        if (!page.url().includes('/edit/')) {
          it.error = '未能进入大图预览页';
          continue;
        }
        await this.keepMinimized(page);
        await this.dismissPreviewToast(page);

        const since2kIdx = page.__tokiDl.length;
        const ok2k = await this.clickPreviewDownloadOption(page, '2K');
        if (ok2k) {
          const end2k = Date.now() + 40000;
          while (Date.now() < end2k && !stopCheck()) {
            const hit2k = find2K(it, since2kIdx);
            if (hit2k) {
              hit2k.claimed = true;
              await hit2k.d.saveAs(it.outFile);
              it.saved = true;
              it.method = '2K';
              break;
            }
            await sleep(500);
          }
        }

        if (!it.saved && !stopCheck()) {
          const hitSame = findByShortId(it, since2kIdx);
          if (hitSame) {
            hitSame.claimed = true;
            await hitSame.d.saveAs(it.outFile);
            it.saved = true;
            it.method = is2KName(hitSame.name) ? '2K' : '1K';
          }
        }

        if (!it.saved && !stopCheck()) {
          const since1kIdx = page.__tokiDl.length;
          const ok1k = await this.clickPreviewDownloadOption(page, '1K');
          if (ok1k) {
            const end1k = Date.now() + 25000;
            while (Date.now() < end1k && !stopCheck()) {
              const hit2k = find2K(it, since2kIdx);
              if (hit2k) {
                hit2k.claimed = true;
                await hit2k.d.saveAs(it.outFile);
                it.saved = true;
                it.method = '2K';
                break;
              }
              const hit1k = findAny(it, since1kIdx);
              if (hit1k) {
                hit1k.claimed = true;
                await hit1k.d.saveAs(it.outFile);
                it.saved = true;
                it.method = is2KName(hit1k.name) ? '2K' : '1K';
                break;
              }
              await sleep(500);
            }
          }
        }
      } catch (e) {
        it.error = e.message;
      } finally {
        if (page.url() !== gridUrl) await this.ensureGridPage(page, gridUrl);
        await this.keepMinimized(page);
      }
    }

    await this.upgrade1KTo2K(page, items, context, stopCheck);

    for (const it of items.filter((x) => !x.saved && !stopCheck())) {
      try {
        const size = await this.directOriginal(it.src, it.outFile, context);
        it.saved = true;
        it.method = `原图(${Math.round(size / 1024)}KB)`;
      } catch (e2) {
        it.error = it.error || e2.message;
      }
    }
    items.filter((x) => x.saved && x.method !== '2K').forEach((x) => this.remember2K(page, x));
    const n2k = items.filter((x) => x.method === '2K').length;
    const n1k = items.filter((x) => x.method === '1K').length;
    const nOrig = items.filter((x) => x.saved && x.method !== '2K' && x.method !== '1K').length;
    const nFail = items.filter((x) => !x.saved).length;
    this.log('info', `本批下载：2K ${n2k} 张 · 1K ${n1k} 张 · 原图 ${nOrig} 张${nFail ? ` · 失败 ${nFail} 张` : ''}`);
  }
  /** 只认「点击之后才到的、还没被领走的」下载，避免上一张迟到的文件被存成这一张 */
  async claimDownload(page, sinceTs, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const hit = (page.__tokiDl || []).find((x) => !x.claimed && x.t >= sinceTs);
      if (hit) { hit.claimed = true; return hit.d; }
      await sleep(300);
    }
    throw new Error('下载超时');
  }

  async menuDownload(page, tile, label, targetFile, timeoutMs) {
    const btnSel = BUTTON.download;
    const gridUrl = page.url();
    await tile.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    let dlBtn = tile.locator(btnSel).first();
    // 悬停按钮有时出来得慢：多悬停几次再考虑点进大图
    for (let i = 0; i < 4 && !(await dlBtn.isVisible().catch(() => false)); i++) {
      await tile.hover({ force: true, timeout: 5000 }).catch(() => {});
      await sleep(400);
    }
    let openedPreview = false;
    try {
      if (!(await dlBtn.isVisible().catch(() => false))) {
        await tile.click({ force: true, timeout: 5000 }).catch(() => {});
        await sleep(800);
        openedPreview = true;
        dlBtn = page.locator(btnSel).locator('visible=true').first();
      }
      if (!(await dlBtn.isVisible().catch(() => false))) throw new Error('未找到卡片下载按钮');
      const since = Date.now();
      const item = page.locator(`[role="menuitem"]:has-text("${label}"), button:has-text("${label}")`).locator('visible=true').first();
      // 下载按钮第一次点击有时只是收起上一张的残留菜单：菜单没弹出就重新悬停再点，最多 3 次
      let menuShown = false;
      const maxAttempts = openedPreview ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts && !menuShown; attempt++) {
        await dlBtn.click({ force: true, timeout: 5000 }).catch(() => {});
        for (let w = 0; w < 6 && !menuShown; w++) {
          await sleep(300);
          menuShown = await item.isVisible().catch(() => false);
          if ((page.__tokiDl || []).some((x) => !x.claimed && x.t >= since)) break; // 没有菜单、直接开始下载
        }
        if ((page.__tokiDl || []).some((x) => !x.claimed && x.t >= since)) break;
        if (!menuShown) {
          await page.keyboard.press('Escape').catch(() => {});
          await tile.hover({ force: true, timeout: 5000 }).catch(() => {});
          await sleep(500);
          if (!openedPreview) dlBtn = tile.locator(btnSel).first();
        }
      }
      if (menuShown) {
        await item.click({ force: true, timeout: 5000 });
      } else if (!openedPreview && !(page.__tokiDl || []).some((x) => !x.claimed && x.t >= since)) {
        // 网格卡片上的按钮没弹出菜单时，点击卡片图片进入大图预览再点下载按钮
        const imgEl = tile.locator('img').first();
        await ((await imgEl.count().catch(() => 0)) ? imgEl : tile).click({ force: true, timeout: 5000 }).catch(() => {});
        for (let w = 0; w < 8 && page.url() === gridUrl; w++) await sleep(250);
        openedPreview = true;
        const prevBtn = page.locator(btnSel).locator('visible=true').first();
        if (await prevBtn.isVisible().catch(() => false)) {
          await prevBtn.click({ force: true, timeout: 5000 }).catch(() => {});
          for (let w = 0; w < 8; w++) {
            await sleep(300);
            if (await item.isVisible().catch(() => false)) {
              await item.click({ force: true, timeout: 5000 });
              break;
            }
            if ((page.__tokiDl || []).some((x) => !x.claimed && x.t >= since)) break;
          }
        }
      }
      const dl = await this.claimDownload(page, since, timeoutMs);
      await dl.saveAs(targetFile);
    } finally {
      await page.keyboard.press('Escape').catch(() => {});
      if (openedPreview) {
        await sleep(400);
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(400);
        // 确保回到网格页，否则后面的图都找不到
        if (page.url() !== gridUrl) {
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
          await sleep(800);
          if (page.url() !== gridUrl) await page.goto(gridUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await sleep(1500);
        }
      }
    }
  }

  /** 直接按成图地址取原图（不走下载菜单，不会串图；地址在出图时已记下，不依赖当前页面） */
  async directOriginal(src, targetFile, context) {
    if (!src) throw new Error('没有记录到图片地址');
    const url = /=[a-z0-9-]+$/i.test(src) ? src.replace(/=[a-z0-9-]+$/i, '=s0') : src;
    const res = await context.request.get(url, { timeout: 60000 });
    if (!res.ok()) throw new Error(`原图地址返回 HTTP ${res.status()}`);
    const buf = await res.body();
    if (buf.length < 20000) throw new Error('原图文件过小');
    await fs.promises.writeFile(targetFile, buf);
    return buf.length;
  }

  /**
   * 按成图编号下载：首选 2K（最多等 90 秒）；2K 失败则降级 1K（约 500~900KB）；
   * 只有 2K 和 1K 都失败时才直接保存页面原图兜底，确保清晰度。
   */
  async downloadTileByMediaId(page, media, targetFile, context) {
    if (!page.__tokiDl) {
      page.__tokiDl = [];
      page.on('download', (d) => page.__tokiDl.push({ d, t: Date.now(), claimed: false }));
    }
    const mediaId = typeof media === 'string' ? media : media.mediaId;
    const src = typeof media === 'string' ? '' : media.src;
    const tile = page.locator(`flow-grid-tile-container:has(img[data-media-id="${String(mediaId).replace(/"/g, '')}"])`).first();
    const tileFound = (await tile.count().catch(() => 0)) > 0;
    if (tileFound) {
      try {
        await this.menuDownload(page, tile, '2K', targetFile, 25000);
        return;
      } catch (e2k) {
        this.log('warn', `2K 下载未完成（${e2k.message}），降级尝试 1K 下载...`);
        try {
          await this.menuDownload(page, tile, '1K', targetFile, 20000);
          return;
        } catch (e1k) {
          this.log('warn', `1K 下载也未完成（${e1k.message}），使用原图兜底...`);
        }
      }
    }
    const size = await this.directOriginal(src, targetFile, context);
    this.log('info', `已保存页面原图兜底（${Math.round(size / 1024)} KB）`);
  }

  /**
   * 对指定索引的网格卡片执行悬停或打开大图并触发下载（优先 2K，无菜单则直接下载，超时降 1K）
   */
  async downloadTileAt(page, tileIndex, targetFile) {
    const tile = page.locator('flow-grid-tile-container').nth(tileIndex);
    await tile.scrollIntoViewIfNeeded().catch(() => {});
    await tile.hover({ force: true }).catch(() => {});
    await sleep(300);

    // 1. 先尝试卡片上的悬停下载按钮
    let dlBtn = tile.locator(BUTTON.download).first();
    let openedPreview = false;

    if (!(await dlBtn.isVisible().catch(() => false))) {
      // 2. 如果悬停没出现，点击卡片进入大图预览再找下载按钮
      await tile.click({ force: true }).catch(() => {});
      await sleep(600);
      openedPreview = true;
      dlBtn = page.locator(BUTTON.download).locator('visible=true').first();
    }

    if (!(await dlBtn.isVisible().catch(() => false))) {
      if (openedPreview) await page.keyboard.press('Escape').catch(() => {});
      throw new Error('未找到卡片下载按钮');
    }

    try {
      // 先点击下载按钮，看是直接弹出下载还是弹出分辨率菜单（2K / 1K）
      const downloadPromise = page.waitForEvent('download', { timeout: 16000 });
      await dlBtn.click({ force: true });
      await sleep(600);

      const menu2k = page.locator('[role="menuitem"]:has-text("2K"), button:has-text("2K")').locator('visible=true').first();
      const menu1k = page.locator('[role="menuitem"]:has-text("1K"), button:has-text("1K")').locator('visible=true').first();

      if (await menu2k.isVisible().catch(() => false)) {
        await menu2k.click({ force: true });
        try {
          const download = await downloadPromise;
          await download.saveAs(targetFile);
          return;
        } catch {
          // 2K 放大超时则降级尝试 1K 下载
          this.log('warn', '2K 下载超时，降级尝试 1K 下载...');
          const dl1kPromise = page.waitForEvent('download', { timeout: 16000 });
          await dlBtn.click({ force: true }).catch(() => {});
          await sleep(500);
          if (await menu1k.isVisible().catch(() => false)) {
            await menu1k.click({ force: true });
            const dl1k = await dl1kPromise;
            await dl1k.saveAs(targetFile);
            return;
          }
        }
      } else if (await menu1k.isVisible().catch(() => false)) {
        await menu1k.click({ force: true });
      }

      const download = await downloadPromise;
      await download.saveAs(targetFile);
    } catch (dlErr) {
      // 终极兜底：直接从卡片 <img src> 拉取原图，防止出图成功却因下载菜单超时而丢失
      const imgDataUrl = await tile.evaluate(async (el) => {
        const img = el.querySelector('img');
        if (!img || !img.src) return null;
        if (img.src.startsWith('data:image/')) return img.src;
        try {
          const resp = await fetch(img.src);
          const blob = await resp.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          });
        } catch {
          return null;
        }
      }).catch(() => null);

      if (imgDataUrl && typeof imgDataUrl === 'string' && imgDataUrl.includes('base64,')) {
        const b64 = imgDataUrl.split('base64,')[1];
        const buf = Buffer.from(b64, 'base64');
        if (buf.length > 5000) {
          await fs.promises.writeFile(targetFile, buf);
          this.log('warn', `下载菜单超时，已直接保存卡片图片 -> ${targetFile}`);
          return;
        }
      }
      throw dlErr;
    } finally {
      if (openedPreview) {
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(500);
      }
    }
  }

  /**
   * 运行中动态追加新任务到队列末尾（不停机无缝续跑）
   */

  /** 从还没开始的排队任务里移除指定任务（AI 软件只停自己下的任务用）；正在出的不受影响 */
  cancelTasks(ids) {
    const set = new Set((ids || []).map(String));
    if (!this.isRunning || set.size === 0) return { cancelled: [] };
    const cancelled = [];
    const keep = [];
    for (let i = this.queueIndex; i < this.pendingTasks.length; i += 1) {
      const t = this.pendingTasks[i];
      if (set.has(String(t.id))) cancelled.push(t.id);
      else keep.push(t);
    }
    if (cancelled.length) {
      this.pendingTasks.splice(this.queueIndex, this.pendingTasks.length - this.queueIndex, ...keep);
      this.log('info', `已从队列移除 ${cancelled.length} 条任务（AI 软件停止了自己的任务）`);
    }
    return { cancelled };
  }

  /** 单条重跑：先留一份旧图。留不成就不重跑，返回 false */
  saveOld(task, targetFile) {
    if (!task.keepOld) return true;
    try {
      const n = keepOldOutputs(targetFile);
      if (n) this.log('info', `${task.seq} 重跑前已把 ${n} 张旧图存进「旧图」文件夹`);
      return true;
    } catch (e) {
      this.log('error', `${task.seq} 的旧图没能另存（${e.message}），为免丢图没有重跑`);
      if (this.onTaskUpdateCb) this.onTaskUpdateCb(task.id, 'failed', '旧图没能另存，为免丢图没有重跑');
      return false;
    }
  }

  appendTasks(newTasks) {
    if (!this.isRunning) {
      return { appended: 0, total: 0 };
    }
    let added = 0;
    const validNew = [];
    for (const task of newTasks) {
      const targetFile = buildTargetFile(this.currentOutputDir, task, this.currentGroupByDate);

      if (!this.saveOld(task, targetFile)) continue;
      const existing = task.forceRerun ? [] : findExistingOutputs(targetFile);
      if (existing.length > 0) {
        this.log('info', `[追加跳过] ${task.seq} 已存在本地文件（${existing.length} 张）`);
        if (this.onTaskUpdateCb) this.onTaskUpdateCb(task.id, 'done', existing[0]);
        continue;
      }
      const refs = Array.isArray(task.refImagePaths) && task.refImagePaths.length > 0
        ? task.refImagePaths
        : (task.refImagePath ? [task.refImagePath] : []);
      const validRefs = refs.filter((p) => p && fs.existsSync(p));
      if (!task.noRef && validRefs.length === 0) {
        this.log('error', `[追加跳过] ${task.seq} 未绑定有效本地底图！`);
        if (this.onTaskUpdateCb) this.onTaskUpdateCb(task.id, 'failed', '缺少本地底图');
        continue;
      }
      validNew.push({ ...task, refImagePaths: validRefs, targetFile });
      added += 1;
    }
    const remaining = this.pendingTasks.slice(this.queueIndex);
    // 将新追加的组插到剩余队列最前面做穿插分发，让空闲 Flow 账号立刻开始跑新组
    const interleaved = interleaveChunksByGroup([...validNew, ...remaining], this.currentChunkSize || 5);
    this.pendingTasks.splice(this.queueIndex, remaining.length, ...interleaved);
    this.log('success', `➕ 已动态追加 ${added} 条新词到当前队列（已按组穿插分发，当前队列总计 ${this.pendingTasks.length} 条）`);
    return { appended: added, total: this.pendingTasks.length };
  }

  /**
   * 核心：支持多号并发 + 按日期建子文件夹 + 精确失败原因追踪
   */
  async startBatch({
    tasks,
    accounts,
    outputDir,
    flowUrl,
    batchSubmitSize = 5,
    maxConcurrency = 2,
    flowModel = 'Nano Banana 2.1',
    flowOutputCount = 1,
    groupByDate = true,
    headless = true,
    unusualCooldownHours = 1,
    onTaskUpdate,
    onTaskFailed,
    onAccountSuccess,
    onAccountInvalid,
    onAccountCooldown
  }) {
    if (this.isRunning) {
      throw new Error('任务已在运行中');
    }
    this.isRunning = true;
    this.shouldStop = false;
    this.currentSilent = Boolean(headless);
    const runId = ++this.runId;
    const stopped = () => this.shouldStop || this.runId !== runId;
    this.currentOutputDir = outputDir;
    this.currentGroupByDate = groupByDate;
    this.onTaskUpdateCb = onTaskUpdate;
    fs.mkdirSync(outputDir, { recursive: true });

    const now = Date.now();
    const accountPool = accounts
      .filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now))
      .map((a) => ({ ...a, busy: false, cooled: false }));

    if (accountPool.length === 0) {
      this.isRunning = false;
      const reason = noAccountText('Flow', accounts, '在冷却');
      tasks.forEach((t) => onTaskUpdate(t.id, 'failed', reason));
      throw Object.assign(new Error(reason), { noAccounts: true });
    }

    this.pendingTasks = [];
    this.queueIndex = 0;
    for (const task of tasks) {
      const targetFile = buildTargetFile(outputDir, task, groupByDate);

      if (!this.saveOld(task, targetFile)) continue;
      const existing = task.forceRerun ? [] : findExistingOutputs(targetFile);
      if (existing.length > 0) {
        this.log('info', `[跳过] ${task.seq} 已存在本地文件（${existing.length} 张）`);
        onTaskUpdate(task.id, 'done', existing[0]);
        continue;
      }
      const refs = Array.isArray(task.refImagePaths) && task.refImagePaths.length > 0
        ? task.refImagePaths
        : (task.refImagePath ? [task.refImagePath] : []);
      const validRefs = refs.filter((p) => p && fs.existsSync(p));
      if (!task.noRef && validRefs.length === 0) {
        this.log('error', `[跳过] ${task.seq} 未绑定有效本地底图！`);
        onTaskUpdate(task.id, 'failed', '缺少本地底图');
        if (onTaskFailed) {
          onTaskFailed({ task, reasonCode: 'MISSING_REF', reasonText: '缺少本地底图', accountId: '', accountName: '', engine: 'flow' });
        }
        continue;
      }
      this.pendingTasks.push({ ...task, refImagePaths: validRefs, targetFile });
    }

    if (this.pendingTasks.length === 0) {
      this.isRunning = false;
      this.onStateChange({ type: 'batch-finished' });
      this.log('info', '所有勾选的任务均已完成或跳过。');
      return;
    }

    const countPerPrompt = Math.max(1, Math.min(4, Number(flowOutputCount) || 1));
    const chunkSize = Math.max(1, Math.min(10, Number(batchSubmitSize) || 5));
    this.currentChunkSize = chunkSize;
    this.pendingTasks = interleaveChunksByGroup(this.pendingTasks, chunkSize);
    const workerCount = Math.min(Math.max(1, Number(maxConcurrency) || 1), accountPool.length);
    this.log('info', `启动 ${workerCount} 个并发 Flow 窗口协同出图（模型：${flowModel} · 每词 ${countPerPrompt} 张 · 按日期建文件夹：${groupByDate ? '开启' : '关闭'}）`);

    const pickFreeAccount = (excludeIds = []) => {
      const found = accountPool.find((a) => !a.busy && !a.cooled && !excludeIds.includes(a.id));
      if (found) found.busy = true;
      return found || null;
    };

    const whyNoAccount = () => noAccountText('Flow', accounts.map((a) => accountPool.find((x) => x.id === a.id) || a), '在冷却');
    let stopReason = '';

    // 号打不开：这一批不再用它；没登录的顺便标成失效，下一批直接跳过
    const dropAccount = (acc, err) => {
      acc.cooled = true;
      acc.busy = false;
      if (!err || !/^账号未登录/.test(err.message)) return;
      acc.invalid = true;
      if (onAccountInvalid) onAccountInvalid(acc.id);
    };
    let aliveWorkers = workerCount;

    // 同一批只领同一组、同一套底图的词，防止两组混在一批里导致图和文件名对错号
    const taskSig = (t) => `${t.groupLabel || ''}||${t.noRef ? '__noref__' : (t.refImagePaths || []).join('|')}||${cleanRatio(t.aspectRatio)}`;

    const runWorker = async (workerIdx) => {
      if (workerIdx > 0) await sleep(workerIdx * 500);
      let currentAccount = pickFreeAccount();
      if (!currentAccount) { aliveWorkers -= 1; return; }
      let context = null;
      let page = null;
      let consecutiveUnusual = 0;
      let lastRefSignature = null;
      let wantRatio = cleanRatio((this.pendingTasks[this.queueIndex] || {}).aspectRatio);
      let inflightChunk = null;

      const openAccountPage = async (acc) => {
        lastRefSignature = null;
        if (this.loginContexts.has(acc.id)) {
          const lc = this.loginContexts.get(acc.id);
          this.loginContexts.delete(acc.id);
          await lc.close().catch(() => {});
        }
        if (context) {
          // 换号前最后补一次，换走以后就取不到这个号里的 2K 了
          if (page && (page.__toki2K || []).length && !stopped()) await this.fill2K(page, context, stopped).catch(() => {});
          this.activeContexts.delete(context);
          await context.close().catch(() => {});
        }
        await acc.closing; // 这个号刚在别的通道用完、还没关好，等它关好再开
        this.log('info', `[通道${workerIdx + 1}] 启动账号 [${acc.name}] 浏览器（${headless ? '后台静默' : '弹出窗口'}）...`);
        context = await this.launchPersistent(acc, headless);
        if (stopped()) {
          await context.close().catch(() => {});
          context = null;
          return;
        }
        this.activeContexts.add(context);
        await this.applyCookiesIfNeeded(context, acc);
        page = context.pages()[0] || (await context.newPage());
        await this.watchWalkthrough(page).catch((e) => this.log('warn', `没法自动关新手引导：${errText(e)}`)); // 只是帮忙，出错不影响出图
        await this.keepMinimized(page);
        await page.goto(flowPageUrl(flowUrl || FLOW_URL), { waitUntil: 'domcontentloaded', timeout: 60000 });
        await this.keepMinimized(page);
        await sleep(3000);
        await this.dismissRewardPopup(page);
        await this.ensureInProjectWorkspace(page);
        await this.ensureFlowParams(page, flowModel, countPerPrompt, wantRatio);
        await this.keepMinimized(page);
        await this.logPageDiagnostics(page, acc.name, '启动');
      };

      // 换号：启动失败就自动试下一个号，全都不行返回 false（只结束本通道，不连坐其他通道）
      const switchAccount = async (excludeId) => {
        let next = pickFreeAccount([excludeId]);
        while (next && !stopped()) {
          currentAccount = next;
          try {
            await openAccountPage(next);
            return true;
          } catch (openErr) {
            if (String(openErr.message).startsWith('MODEL_MISMATCH')) throw openErr;
            this.log('error', `[通道${workerIdx + 1}] 账号 [${next.name}] 启动失败: ${errText(openErr)}，继续尝试下一个可用账号...`);
            dropAccount(next, openErr);
            next = pickFreeAccount([next.id]);
          }
        }
        return false;
      };

      // 没号可换时：还有别的通道在跑就把没出的词交给它们，返回 true
      const handOver = (left) => {
        if (aliveWorkers <= 1 || stopped()) return false;
        left.forEach((t) => {
          delete t.__media; // 换了号就看不到原来那个号里的图了
          onTaskUpdate(t.id, 'pending');
        });
        this.pendingTasks.push(...left);
        this.log('warn', `[通道${workerIdx + 1}] 没有空闲的号可换，${left.length} 个词交给其他通道，本通道退出。`);
        return true;
      };

      // 刷新恢复工作区：失败只记日志并返回原因，交给外层处理，不让异常冲出本通道
      const reloadWorkspace = async (waitMs) => {
        try {
          if (page.isClosed()) throw new Error('出图窗口被关掉或崩溃了');
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await sleep(waitMs);
          await this.dismissRewardPopup(page);
          await this.ensureInProjectWorkspace(page);
          await this.ensureFlowParams(page, flowModel, countPerPrompt, wantRatio);
          await this.keepMinimized(page);
        } catch (reloadErr) {
          if (String(reloadErr.message).startsWith('MODEL_MISMATCH')) throw reloadErr;
          this.log('warn', `[通道${workerIdx + 1}] 刷新恢复工作区失败: ${errText(reloadErr)}`);
          return reloadErr;
        }
        return null;
      };

      try {
        while (currentAccount && !stopped()) {
          try {
            await openAccountPage(currentAccount);
            break;
          } catch (openErr) {
            if (String(openErr.message).startsWith('MODEL_MISMATCH')) {
              this.log('error', `[通道${workerIdx + 1}] ${openErr.message.replace('MODEL_MISMATCH: ', '')}（账号本身没问题，不做冷却）`);
              return;
            }
            this.log('error', `[通道${workerIdx + 1}] 账号 [${currentAccount.name}] 启动失败: ${errText(openErr)}，自动切换下一个可用账号...`);
            dropAccount(currentAccount, openErr);
            currentAccount = pickFreeAccount([currentAccount.id]);
          }
        }
        if (!currentAccount || stopped()) return;

        let noMoreAccounts = false;
        while (!stopped() && !noMoreAccounts) {
          // 从队列领取一批（同步完成领取，中间不等待，避免两个通道领到同一批）
          const start = this.queueIndex;
          if (start >= this.pendingTasks.length) {
            const hasNew = () => this.queueIndex < this.pendingTasks.length; // 等着补 2K 时又加了新词：先去画新词
            await this.finish2K(page, context, () => stopped() || hasNew(), () => reloadWorkspace(2500))
              .catch((e) => this.log('warn', `补 2K 没做完：${e.message}（图已经存好，不影响）`));
            if (hasNew() && !stopped()) continue;
            break;
          }
          const sig = taskSig(this.pendingTasks[start]);
          let end = start + 1;
          while (end < this.pendingTasks.length && end - start < chunkSize && taskSig(this.pendingTasks[end]) === sig) end += 1;
          const chunk = this.pendingTasks.slice(start, end);
          this.queueIndex = end;
          inflightChunk = chunk;
          wantRatio = cleanRatio(chunk[0].aspectRatio);
          this.log('info', `>>> [通道${workerIdx + 1} · ${currentAccount.name}] 领取批次 (${start + 1} ~ ${start + chunk.length} / 共 ${this.pendingTasks.length} 条)`);

          let chunkDone = false;
          let handed = false;
          let chunkRetries = 0;
          let lastFailCode = 'UNKNOWN';
          let lastFailText = '重试超限';
          // 还没出图的词：重试 / 刷新 / 换号后只补交这些，已完成的不重复提交
          let todo = chunk.slice();
          inflightChunk = todo;
          // 上一轮还有卡片在「生成中」时，不重新提交，而是接着等同一批（防止重复出图烧额度）
          let resumeWait = null;
          let resumeCount = 0;

          while (!chunkDone && chunkRetries < 3 && !stopped()) {
            let beforeIds;
            const submitted = [];
            const resuming = Boolean(resumeWait);
            if (resuming) {
              beforeIds = resumeWait.beforeIds;
              submitted.push(...resumeWait.submitted);
              resumeWait = null;
            } else {
              beforeIds = await this.snapshotTileIds(page);
            }
            // 已经出了图、只是没下载成功的词不再重新生成（省额度），只重试下载
            const needGen = resuming ? [] : todo.filter((t) => !(t.__media && t.__media.length));

            try {
              for (let k = 0; k < needGen.length; k++) {
                if (stopped()) break;
                const task = needGen[k];

                if (k === 0) await this.dismissRewardPopup(page);
                if (page.url().includes('/project/')) {
                  const quotaHit = await page.getByText(TEXT.limit).first().isVisible().catch(() => false);
                  if (quotaHit) throw new Error('QUOTA_LIMIT');
                }

                const refSig = task.noRef ? '__noref__' : (task.refImagePaths || []).join('|');
                if (lastRefSignature !== null && lastRefSignature !== refSig) {
                  this.log('info', `[${currentAccount.name}] 切换到不同底图组，新建 Flow 项目以切换底图...`);
                  await page.goto(flowPageUrl(flowUrl || FLOW_URL), { waitUntil: 'domcontentloaded', timeout: 60000 });
                  await sleep(2500);
                  await this.dismissRewardPopup(page);
                  await this.ensureInProjectWorkspace(page);
                  await this.ensureFlowParams(page, flowModel, countPerPrompt, wantRatio);
                  beforeIds = await this.snapshotTileIds(page);
                }
                lastRefSignature = refSig;
                if (page.__tokiRatio !== wantRatio) await this.ensureFlowParams(page, flowModel, countPerPrompt, wantRatio);

                if (!task.noRef) {
                  const hasRef = await this.ensureReferenceImages(page, task.refImagePaths);
                  if (!hasRef) throw new Error(`任务 ${task.seq} 未能挂载全部底图芯片`);
                  // 底图上传后页面网格里会多出一张底图卡片：必须在提交第一个词之前重新拍一次快照，绝不能把底图当成新出的图下载
                  if (k === 0) beforeIds = await this.snapshotTileIds(page);
                }

                const editor = page.locator('[contenteditable="true"], textarea:not(.g-recaptcha-response)').first();
                await editor.click();
                await page.keyboard.press('Control+A').catch(() => {});
                await editor.fill(task.prompt);
                await sleep(400);

                const submitBtn = await this.submitButton(page);
                await submitBtn.click();
                onTaskUpdate(task.id, 'running', currentAccount.name);
                submitted.push(task);
                this.log('info', `  [${currentAccount.name} ${k + 1}/${needGen.length}] 已提交 ${task.seq}`);
                await sleep(300 + Math.floor(Math.random() * 1700));
              }

              if (submitted.length === 0 && needGen.length > 0) break;

              let mapping = { byTask: [], settled: true, unusual: false, usedOrderFallback: false };
              let sawUnusual = false;
              if (submitted.length > 0) {
              this.log('info', `[${currentAccount.name}] 本批 ${submitted.length} 个词已送入队列（每词 ${countPerPrompt} 张），等待出图...`);
              const waitStart = Date.now();
              mapping = null;

              // 按卡片上的提示词文字（aria-label）把新图对应回每个词；若 Flow 改写了 aria-label 则自动按顺序对应
              let lastNewCount = -1;
              let idleChecks = 0;
              while (Date.now() - waitStart < 150000) {
                if (stopped()) break;
                await sleep(1500);

                if (page.url().includes('/project/')) {
                  const limitNow = await page.getByText(TEXT.limit).first().isVisible().catch(() => false);
                  if (limitNow) throw new Error('QUOTA_LIMIT');
                }

                const tiles = await this.snapshotTiles(page);
                mapping = this.mapTilesToTasks(tiles, beforeIds, submitted, countPerPrompt);
                sawUnusual = mapping.unusual;
                if (mapping.settled) break;

                // 如果已经出了部分图且页面上没有正在生成的卡片，连续 6 秒无新增就提前收尾下载，不干等 150 秒
                if (mapping.pendingNew <= 0 && mapping.newDoneCount > 0) {
                  idleChecks = mapping.newDoneCount === lastNewCount ? idleChecks + 1 : 0;
                  lastNewCount = mapping.newDoneCount;
                  if (idleChecks >= 4) break;
                } else {
                  idleChecks = 0;
                  lastNewCount = mapping.newDoneCount;
                }
              }
              if (!mapping) mapping = this.mapTilesToTasks(await this.snapshotTiles(page), beforeIds, submitted, countPerPrompt);
              if (mapping.usedOrderFallback) {
                this.log('warn', `[${currentAccount.name}] Flow 改写或省略了卡片提示词，已自动按「最新排最前」顺序对应`);
              }
              submitted.forEach((task, s) => {
                const found = mapping.byTask[s] || [];
                if (found.length) task.__media = found;
                else if (mapping.why && mapping.why[s]) task.__why = mapping.why[s];
              });
              }

              const dlItems = [];
              for (const task of todo) {
                const mediaIds = task.__media || [];
                for (let j = 0; j < Math.min(countPerPrompt, mediaIds.length); j++) {
                  const m = mediaIds[j];
                  const mediaId = typeof m === 'string' ? m : m.mediaId;
                  const src = typeof m === 'string' ? '' : m.src;
                  let outFile = task.targetFile;
                  if (countPerPrompt > 1) {
                    const parsed = path.parse(task.targetFile);
                    outFile = path.join(parsed.dir, `${parsed.name}_${j + 1}${parsed.ext}`);
                  }
                  dlItems.push({
                    task,
                    j,
                    mediaId,
                    shortId: String(mediaId || '').slice(0, 8).toLowerCase(),
                    src,
                    ratio: cleanRatio(task.aspectRatio),
                    outFile,
                    label: `${task.seq}${countPerPrompt > 1 ? ` (#${j + 1})` : ''}`,
                    saved: false,
                    method: '',
                    error: ''
                  });
                }
              }

              let reloadErr = null; // 刷新出错也先把出好的图存完，再往外报
              await this.downloadBatchTiles(page, dlItems, context, stopped, () => reloadWorkspace(2500).catch((e) => { reloadErr = e; }));
              await this.keepMinimized(page);

              for (const task of todo) {
                const mine = dlItems.filter((x) => x.task === task);
                if (mine.length === 0) continue;
                const okItems = mine.filter((x) => x.saved);
                okItems.forEach((it) => this.log(String(it.method).startsWith('原图') ? 'warn' : 'success', `[完成·${it.method || '2K'}${it.dims ? ` ${it.dims}` : ''}] ${it.label} -> ${it.outFile}`));
                mine.filter((x) => !x.saved).forEach((it) => this.log('warn', `[下载失败] ${it.label}: ${it.error || '未找到图片'}`));
                if (okItems.length > 0) {
                  task.__done = true;
                  onTaskUpdate(task.id, 'done', okItems[0].outFile);
                  if (onAccountSuccess) onAccountSuccess(currentAccount.id);
                } else {
                  lastFailCode = 'DOWNLOAD_ERROR';
                  lastFailText = `下载失败: ${mine[0]?.error || '未找到图片'}`;
                }
              }

              todo = todo.filter((t) => !t.__done);
              inflightChunk = todo;
              if (reloadErr) throw reloadErr;
              if (todo.length === 0) {
                chunkDone = true;
                consecutiveUnusual = 0;
                await sleep(500);
              } else if (submitted.length > 0 && mapping.pendingNew > 0 && resumeCount < 2) {
                // 还有图在生成中：继续等，不刷新、不重新提交
                resumeCount += 1;
                resumeWait = { beforeIds, submitted };
                throw new Error('STILL_PENDING');
              } else if (sawUnusual) {
                throw new Error('UNUSUAL_ACTIVITY');
              } else {
                const notGen = todo.filter((t) => !(t.__media && t.__media.length)).length;
                throw new Error(`DOWNLOAD_TIMEOUT: 还有 ${todo.length} 个词未完成（其中 ${notGen} 个没出图、${todo.length - notGen} 个待重试下载：${todo.map((t) => t.seq).join('、')}）`);
              }
            } catch (err) {
              if (String(err.message).startsWith('MODEL_MISMATCH')) throw err;

              if (err.message === 'STILL_PENDING') {
                this.log('info', `[${currentAccount.name}] 还有图在 Flow 里生成中，继续等待同一批（第 ${resumeCount}/2 次），不重复提交...`);
                continue;
              }

              if (err.message === 'QUOTA_LIMIT') {
                lastFailCode = 'QUOTA_LIMIT';
                lastFailText = `账号 ${currentAccount.name} 达到用量限额`;
                this.log('warn', `[通道${workerIdx + 1}] 账号 [${currentAccount.name}] 已达用量限额，自动冷却 24h 并尝试切号...`);
                currentAccount.cooled = true;
                currentAccount.busy = false;
                currentAccount.cooldownUntil = new Date(Date.now() + (currentAccount.cooldownHours || 24) * 3600 * 1000);
                onAccountCooldown(currentAccount.id, currentAccount.cooldownHours || 24, 'quota');
                if (!(await switchAccount(currentAccount.id))) {
                  handed = handOver(todo);
                  if (!handed) this.log('error', `[通道${workerIdx + 1}] 无更多空闲可用 Flow 账号，停止本通道（剩余任务交由其他正常通道继续）。`);
                  noMoreAccounts = true;
                  break;
                }
                consecutiveUnusual = 0;
                chunkRetries = 0;
                continue;
              }

              if (err.message === 'UNUSUAL_ACTIVITY') {
                lastFailCode = 'UNUSUAL_ACTIVITY';
                lastFailText = 'Flow 连续触发异常活动验证';
                consecutiveUnusual += 1;
                await this.logPageDiagnostics(page, currentAccount.name, '被拦时');
                if (consecutiveUnusual <= 3) {
                  // 逐次拉长间隔（约 15s / 30s / 45s），立刻连续重交更容易被判异常
                  const backoff = consecutiveUnusual * 15000 + Math.floor(Math.random() * 5000);
                  const notGenCount = todo.filter((t) => !(t.__media && t.__media.length)).length;
                  this.log('warn', `[${currentAccount.name}] 触发异常活动，等待 ${Math.round(backoff / 1000)} 秒后刷新重试 (${consecutiveUnusual}/3)，只补交被拒的 ${notGenCount} 个词...`);
                  await sleep(backoff);
                  if (stopped()) break;
                  await reloadWorkspace(3000);
                  continue;
                }
                this.log('warn', `[通道${workerIdx + 1}] 账号 [${currentAccount.name}] 连续 3 次刷新仍触发异常活动，暂时停止该号并尝试切换下一个账号...`);
                currentAccount.cooled = true;
                currentAccount.busy = false;
                currentAccount.cooldownUntil = new Date(Date.now() + Math.max(0.25, Number(unusualCooldownHours) || 1) * 3600 * 1000);
                onAccountCooldown(currentAccount.id, Math.max(0.25, Number(unusualCooldownHours) || 1), 'unusual');
                if (!(await switchAccount(currentAccount.id))) {
                  handed = handOver(todo);
                  if (!handed) this.log('error', `[通道${workerIdx + 1}] 无更多可用 Flow 账号，已暂停本通道。`);
                  noMoreAccounts = true;
                  break;
                }
                consecutiveUnusual = 0;
                chunkRetries = 0;
                continue;
              }

              if (err.message.includes('Flow 拒绝上传底图')) {
                lastFailCode = 'REF_UPLOAD_REJECTED';
                lastFailText = err.message;
                this.log('error', `[${currentAccount.name}] ${err.message}，已跳过重试并标为失败。`);
                break;
              }

              chunkRetries += 1;
              lastFailCode = err.message.includes('TIMEOUT') ? 'DOWNLOAD_TIMEOUT' : 'EXEC_ERROR';
              lastFailText = errText(err);
              this.log('warn', `[${currentAccount.name}] 本批异常 (${chunkRetries}/3): ${lastFailText}`);
              const lostPage = page.isClosed() || !page.url().includes('/project/'); // 掉登录会被踢出项目页
              if ((lostPage || chunkRetries >= 2) && chunkRetries < 3 && !stopped()) {
                this.log('info', `[${currentAccount.name}] 正在刷新页面恢复工作区后重试...`);
                const badErr = await reloadWorkspace(2500);
                // 刷新也回不去 = 这个号出问题了（掉登录、窗口没了），换号继续
                if (badErr && !stopped() && (aliveWorkers > 1 || accountPool.some((a) => !a.busy && !a.cooled))) {
                  lastFailText = errText(badErr);
                  this.log('warn', `[${currentAccount.name}] 这个号用不了（${lastFailText}），跳过它换下一个号`);
                  dropAccount(currentAccount, badErr);
                  if (await switchAccount(currentAccount.id)) {
                    todo.forEach((t) => { delete t.__media; });
                    chunkRetries = 0;
                    consecutiveUnusual = 0;
                    continue;
                  }
                  handed = handOver(todo);
                  noMoreAccounts = true;
                  break;
                }
              } else {
                await sleep(2000);
              }
            }
          }

          if (!chunkDone && !handed && !stopped()) {
            if (noMoreAccounts) lastFailText = whyNoAccount();
            const triedOut = !noMoreAccounts && /^DOWNLOAD_/.test(lastFailCode);
            if (triedOut) this.log('warn', `${todo.map((t) => t.seq).join('、')} 试了 3 次都没成功，跳过，继续后面的词`);
            todo.forEach((t) => {
              const hasImage = t.__media && t.__media.length;
              const reasonText = !triedOut ? (lastFailCode === 'EXEC_ERROR' && !noMoreAccounts ? `试了 3 次都失败：${lastFailText}` : lastFailText)
                : hasImage ? '图画出来了，但试了 3 次都没下载下来（可到 Flow 网页里手动保存）'
                  : `词的问题：试了 3 次 Flow 都没画出来${t.__why ? `，它显示：${t.__why}` : ''}`;
              onTaskUpdate(t.id, 'failed', reasonText);
              if (onTaskFailed) {
                onTaskFailed({ task: t, reasonCode: lastFailCode, reasonText, accountId: currentAccount.id, accountName: currentAccount.name, engine: 'flow' });
              }
            });
          }
          inflightChunk = null;
        }
      } catch (fatalErr) {
        // 本通道意外中断：只结束本通道，把手上这批标成失败（可点重跑），其他通道照常继续
        const fatalMsg = errText(fatalErr).replace('MODEL_MISMATCH: ', '');
        this.log('error', `[通道${workerIdx + 1}] 意外中断: ${fatalMsg}（其他通道不受影响）`);
        if (inflightChunk && !stopped()) {
          inflightChunk.forEach((t) => onTaskUpdate(t.id, 'failed', `通道异常中断: ${fatalMsg}`));
        }
      } finally {
        aliveWorkers -= 1;
        if (currentAccount) currentAccount.busy = false;
        if (context) {
          this.activeContexts.delete(context);
          const closing = context.close().catch(() => {});
          if (currentAccount) currentAccount.closing = closing;
          await closing;
        }
      }
    };

    this.currentRunPromise = Promise.allSettled(Array.from({ length: workerCount }, (_, i) => runWorker(i)));
    try {
      await this.currentRunPromise;
      if (!stopped() && this.queueIndex < this.pendingTasks.length) {
        const left = this.pendingTasks.length - this.queueIndex;
        if (accountPool.every((a) => a.cooled)) {
          const rest = this.pendingTasks.slice(this.queueIndex);
          this.queueIndex = this.pendingTasks.length;
          this.log('error', `${whyNoAccount()}。剩下 ${left} 条没出，已标为失败，等有号了再点 ▶ 运行。`);
          rest.forEach((t) => onTaskUpdate(t.id, 'failed', whyNoAccount()));
        } else {
          this.log('warn', `所有通道都已退出，还有 ${left} 条没领到，保持「待生成」，换好号或处理完问题后点 ▶ 运行 即可接着跑。`);
        }
      }
      if (!stopped() && accountPool.every((a) => a.cooled)) stopReason = whyNoAccount();
    } finally {
      // 只有当前这一轮才能宣布结束（老的那轮晚退出时不会把新一轮的状态冲掉）
      if (this.runId === runId) {
        this.activeContexts.clear();
        this.isRunning = false;
        this.onStateChange({ type: 'batch-finished', stopReason });
      }
    }
  }

  async stopBatch() {
    this.shouldStop = true;
    this.log('warn', '收到停止指令，正在关闭全部并发窗口并等待通道退出...');
    await Promise.all(
      Array.from(this.activeContexts).map((ctx) =>
        Promise.race([ctx.close().catch(() => {}), sleep(2000)])
      )
    );
    this.activeContexts.clear();
    // 等所有通道真正退出再算停止完成（最多等 20 秒），防止马上再开始时旧通道复活
    if (this.isRunning && this.currentRunPromise) {
      await Promise.race([this.currentRunPromise, sleep(20000)]);
    }
    if (this.isRunning) {
      this.runId += 1; // 超时仍未退出的旧通道作废，它们下一步检查时会自行退出
      this.isRunning = false;
    }
    this.onStateChange({ type: 'batch-finished' });
  }

  /**
   * 静默一键检测 Flow 号池所有账号登录态是否有效
   */
  async checkPool(accounts, flowUrl) {
    this.log('info', `开始检测 Google Flow 号池（共 ${accounts.length} 个账号）...`);
    const results = [];
    for (const acc of accounts) {
      let context = null;
      try {
        context = await this.launchPersistent(acc, true);
        await this.applyCookiesIfNeeded(context, acc);
        const page = context.pages()[0] || (await context.newPage());
        await page.goto(flowPageUrl(flowUrl || FLOW_URL), { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3500);

        if (page.url().includes('/about')) {
          const createBtn = page.getByRole('link', { name: TEXT.openFlow }).or(page.getByRole('button', { name: TEXT.openFlow })).locator('visible=true').first();
          if (await createBtn.isVisible().catch(() => false)) {
            await createBtn.click().catch(() => {});
            await sleep(3000);
          }
        }

        const url = page.url();
        const needSignIn = url.includes('accounts.google.com')
          || url.includes('/about')
          || (await page.locator('button, a').filter({ hasText: /登录|登入|Sign in|로그인|^\s*Accedi\s*$/i }).first().isVisible().catch(() => false));

        if (needSignIn) {
          this.log('warn', `[Flow检测] ${acc.name} -> ❌ 未登录 / Cookie 失效`);
          results.push({ id: acc.id, status: 'invalid' });
        } else {
          this.log('success', `[Flow检测] ${acc.name} -> ✅ 登录有效`);
          results.push({ id: acc.id, status: 'ok' });
        }
      } catch (e) {
        this.log('warn', `[Flow检测] ${acc.name} 异常: ${errText(e)}`);
        results.push({ id: acc.id, status: 'invalid' });
      } finally {
        if (context) await context.close().catch(() => {});
      }
    }
    this.log('info', 'Google Flow 号池检测完成！');
    return results;
  }
}

module.exports = {
  FlowAutomationManager,
  buildTargetFile,
  findExistingOutputs,
  keepOldOutputs,
  readImageSize
};
