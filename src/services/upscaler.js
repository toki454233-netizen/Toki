// AI 放大：出图存好以后，在后台一张一张放大 2 倍。
// 计算在单独的隐藏窗口里做（src/upscale），那个窗口不能联网、不能读写文件，只收图片、交回图片；读写文件都在这里。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PAGE_DIR = path.join(__dirname, '..', 'upscale');
const MODELS = {
  fast: { file: 'fast.bin', sha256: '548a36f9c3f4ab8da56cd3b13badf23968bee207b396dad14d04b830e5f2ab2d' },
  fine: { file: 'fine.bin', sha256: '713ee713b0353afaa27976f0563a64a5043bd70b9bd8936c2e26e25ebcdbcddf' }
};
const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const LABEL = { fast: '快速', fine: '精细' };
const STUCK_MS = 5 * 60 * 1000; // 这么久没有任何进展就算卡死
const IDLE_MS = 60 * 1000; // 没活干就关掉隐藏窗口，把内存和显存还回去

const GPU_NAME = { __proto__: null, nvidia: 'NVIDIA 显卡', amd: 'AMD 显卡', intel: 'Intel 显卡', apple: '苹果显卡' };

const plain = (url) => { try { return decodeURIComponent(url).toLowerCase(); } catch { return ''; } };

function freeName(file) {
  const { dir, name, ext } = path.parse(file);
  let out = file;
  for (let i = 2; fs.existsSync(out); i++) out = path.join(dir, `${name}_${i}${ext}`);
  return out;
}

class Upscaler {
  constructor({ modelDir, onLog = () => {}, onDone = () => {}, onChange = () => {} }) {
    Object.assign(this, { modelDir, onLog, onDone, onChange });
    this.queue = [];
    this.job = null;
    this.progress = 0;
    this.error = '';
    this.fails = 0;
    this.win = null;
    this.waiting = null;
    this.seq = 0;
    this.run = 0; // 每次停止加一，停止前的活算完也不会写文件
  }

  log(level, message) {
    this.onLog({ time: new Date().toTimeString().slice(0, 8), level, message });
  }

  status() {
    return { current: this.job ? this.job.seq : '', progress: this.progress, waiting: this.queue.length, checking: Boolean(this.preparing), error: this.error };
  }

  readModel(mode) {
    const m = MODELS[mode];
    let buf;
    try { buf = fs.readFileSync(path.join(this.modelDir, m.file)); } catch { throw new Error('放大用的文件不见了，请重新安装 Toki'); }
    if (crypto.createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error('放大用的文件被改动过，为了安全不使用，请重新安装 Toki');
    return buf;
  }

  async open() {
    if (this.win && !this.win.isDestroyed()) return;
    const { BrowserWindow, session } = require('electron');
    const ses = session.fromPartition('toki-upscale'); // 不带 persist，不留任何记录
    const allowed = new Set(['page.html', 'check.js', 'engine.js', 'worker.js'].map((f) => plain(require('url').pathToFileURL(path.join(PAGE_DIR, f)).href)));
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !allowed.has(plain(d.url)) }));
    ses.setPermissionRequestHandler((_, __, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    // 上面的拦截管不到 WebRTC：把代理指到不存在的地址，再禁止绕过代理直连，它也连不出去
    const blocked = ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
    const win = new BrowserWindow({
      show: false, width: 200, height: 100, skipTaskbar: true, focusable: false,
      webPreferences: { preload: path.join(PAGE_DIR, 'preload.js'), session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, devTools: false }
    });
    this.win = win;
    win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('render-process-gone', () => this.settle(win, new Error('放大程序中途退出了，可能是内存不够')));
    win.webContents.ipc.on('reply', (_, msg) => this.receive(win, msg));
    await blocked;
    if (win.isDestroyed()) throw new Error('已停止');
    await win.loadFile(path.join(PAGE_DIR, 'page.html'));
  }

  close() {
    clearTimeout(this.idleTimer);
    const win = this.win;
    this.win = null;
    this.loaded = '';
    if (win && !win.isDestroyed()) win.destroy();
    this.settle(win, new Error('已停止'));
  }

  settle(win, err, value) {
    const w = this.waiting;
    if (!w || w.win !== win) return;
    clearTimeout(w.timer);
    this.waiting = null;
    if (err) w.reject(err); else w.resolve(value);
  }

  receive(win, msg) {
    const w = this.waiting;
    if (!w || w.win !== win || !msg || msg.id !== w.id) return;
    if (msg.progress !== undefined) {
      this.progress = Math.max(0, Math.min(1, Number(msg.progress) || 0));
      this.touch();
      this.onChange(this.status());
      return;
    }
    if (msg.ok) this.settle(win, null, msg);
    else this.settle(win, new Error(String(msg.error || '放大失败')));
  }

  touch() {
    const w = this.waiting;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => this.settle(w.win, new Error('太久没有反应')), STUCK_MS);
  }

  async ask(job) {
    clearTimeout(this.idleTimer);
    const run = this.run;
    if (this.loaded && this.loaded !== job.mode) this.close();
    await this.open();
    if (run !== this.run || !this.win) throw new Error('已停止');
    const win = this.win;
    const model = this.loaded === job.mode ? undefined : this.readModel(job.mode);
    const res = await new Promise((resolve, reject) => {
      this.waiting = { id: ++this.seq, win, resolve, reject };
      this.touch();
      win.webContents.send('job', { id: this.seq, ...job, model });
    });
    this.loaded = job.mode;
    return res;
  }

  /** 电脑里有 NVIDIA 独立显卡却没用上：提醒一次，并告诉用户去哪里改 */
  async checkGpu(vendor) {
    if (this.gpuChecked || !vendor) return;
    this.gpuChecked = true;
    if (vendor === 'nvidia' || process.platform !== 'win32') return;
    try {
      const info = await require('electron').app.getGPUInfo('basic');
      if (!(info.gpuDevice || []).some((g) => g.vendorId === 0x10de)) return;
      this.log('warn', '[AI 放大] 这台电脑有 NVIDIA 独立显卡，但现在用的是另一个较弱的显卡，会很慢。请到 Windows 设置 → 系统 → 屏幕 → 显示卡，添加 Toki，选「高性能」，再重开 Toki');
    } catch {}
  }

  /** 打开开关时先试算一小块，显卡用不了就当场告诉用户 */
  async prepare(mode) {
    if (!MODELS[mode]) throw new Error('不认识的放大模式');
    this.error = '';
    this.fails = 0;
    if (this.job || this.preparing) return; // 正在干活，说明能用
    this.preparing = true;
    this.onChange(this.status());
    try {
      const res = await this.ask({ mode });
      this.checkGpu(res.vendor);
    } catch (e) {
      this.close();
      throw e;
    } finally {
      this.preparing = false;
      this.onChange(this.status());
      this.next();
    }
  }

  enqueue({ filePath, mode, taskId, seq }) {
    if (!MODELS[mode] || !TYPES[path.extname(filePath).toLowerCase()] || this.error) return;
    this.queue.push({ filePath, mode, taskId, seq: seq || path.basename(filePath) });
    this.onChange(this.status());
    this.next();
  }

  async next() {
    if (this.job || this.preparing) return;
    const job = this.queue.shift();
    if (!job) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.close(), IDLE_MS);
      return;
    }
    const run = this.run;
    this.job = job;
    this.progress = 0;
    this.onChange(this.status());
    try {
      const t0 = Date.now();
      const res = await this.work(job, run);
      if (run === this.run) {
        this.fails = 0;
        this.log('success', `[AI 放大·${LABEL[job.mode]}] ${job.seq} 已放大到 ${res.width}×${res.height}，用时 ${Math.round((Date.now() - t0) / 1000)} 秒${GPU_NAME[res.vendor] ? `（${GPU_NAME[res.vendor]}）` : ''}`);
        this.checkGpu(res.vendor);
        this.onDone({ taskId: job.taskId, filePath: job.filePath });
      }
    } catch (e) {
      if (run === this.run) {
        this.log('warn', `[AI 放大] ${job.seq} 没放大，原图还在：${e.message}`);
        if (!e.fileIssue) {
          this.close(); // 换一个新的窗口再试下一张
          this.fails += 1;
          if (this.fails >= 2) {
            this.error = `连续失败，已暂停放大：${e.message}`;
            this.queue = [];
            this.log('error', `[AI 放大] ${this.error}。出图不受影响，想再试就重新选一次放大模式`);
          }
        }
      }
    }
    if (run !== this.run) return;
    this.job = null;
    this.progress = 0;
    this.onChange(this.status());
    this.next();
  }

  async work(job, run) {
    const fileIssue = (m) => Object.assign(new Error(m), { fileIssue: true });
    const stamp = () => { try { const s = fs.statSync(job.filePath); return `${s.size}_${s.mtimeMs}`; } catch { return ''; } };
    const before = stamp();
    if (!before) throw fileIssue('图片已经被移走或改名');
    const res = await this.ask({ mode: job.mode, image: fs.readFileSync(job.filePath), type: TYPES[path.extname(job.filePath).toLowerCase()] });
    if (run !== this.run) return res;
    if (stamp() !== before) throw fileIssue('放大期间图片被移走、改名或修改过');
    // 先把放大图写好，再把原图存进「原图」文件夹，最后才替换；中途断电也不会丢图
    const dir = path.dirname(job.filePath);
    const tmp = path.join(dir, `.toki放大_${process.pid}_${this.seq}.tmp`);
    try {
      fs.writeFileSync(tmp, Buffer.from(res.data));
      const keepDir = path.join(dir, '原图');
      fs.mkdirSync(keepDir, { recursive: true });
      fs.copyFileSync(job.filePath, freeName(path.join(keepDir, path.basename(job.filePath))), fs.constants.COPYFILE_EXCL);
      fs.renameSync(tmp, job.filePath);
    } catch (e) {
      throw fileIssue(`存不了文件（${e.code || e.message}）`);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    return res;
  }

  /** 马上停下并清空排队；没放大的图保持原样 */
  stop() {
    this.run += 1;
    this.queue = [];
    this.job = null;
    this.progress = 0;
    this.error = '';
    this.close();
    this.onChange(this.status());
  }
}

module.exports = { Upscaler, MODELS };
