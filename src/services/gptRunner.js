const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { limitError, noAccountText } = require('./limitText');

const GPT_URL = 'https://chatgpt.com/';
const LIMIT_RE = /You've reached|limit for image generation|图片生成.*上限|明天再试|额度不足|会有更多额度可用/i;
const REFUSE_RE = /暂时无法创建图像/; // 没提额度，只是这条没画成
// ChatGPT 明说不画这条词（违反规定之类）
const WORD_REFUSED_RE = /(无法|不能|没法|没办法|不可以)[^。\n]{0,30}(生成|创建|制作|绘制|画|提供|满足|协助|处理|帮)|违反|不符合[^。\n]{0,20}(政策|准则|规定|规范)|内容(政策|准则)|(can(?:'|’)?t|cannot|can not|unable to|not able to) (create|generate|make|draw|help|fulfill|assist|produce)|violat|content polic|guidelines/i;
// 这几种是「词发出去了但没画出图」，三次都这样多半是词的问题
const NO_IMAGE_RE = /没有出图|出图超时|还没开始出图/;

// 这些是这个号的网页打不开（代理不通、浏览器被关、页面崩了），换个号就好；断网不算，换号也没用
const ACCOUNT_STUCK_RE = /net::ERR_(PROXY|TUNNEL|SOCKS|CONNECTION|TIMED_OUT|EMPTY)|has been closed|page crashed|page\.goto: Timeout/i;

/** 把网页操作的英文报错换成看得懂的话 */
function plainError(err) {
  // eslint-disable-next-line no-control-regex
  const text = String((err && err.message) || err).replace(/\x1b\[\d*m/g, '').split('Call log:')[0].replace(/\s+/g, ' ').trim();
  if (/has been closed|page crashed/i.test(text)) return '出图窗口被关掉或崩溃了';
  if (/page\.goto|net::ERR_/i.test(text)) return `网页打不开（${(text.match(/net::ERR_\w+/) || ['加载超时'])[0]}）`;
  const t = text.match(/Timeout (\d+)ms/);
  if (/waitForFunction/.test(text) && t) return `词发出去 ${t[1] / 1000} 秒还没开始出图，超时`;
  return t ? `网页 ${t[1] / 1000} 秒没反应，超时` : text.slice(0, 160);
}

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
  parts.push(getSafeFileName(task.groupLabel || 'GPT出图'));
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${getSafeFileName(task.seq)}.png`);
}

// 同名不覆盖：已存在（或本轮其他窗口已占用）就自动加 _2、_3...
function reserveUniqueFile(baseFile, reserved) {
  const parsed = path.parse(baseFile);
  let candidate = baseFile;
  let k = 2;
  while (isReserved(candidate.toLowerCase()) || fs.existsSync(candidate)) {
    candidate = path.join(parsed.dir, `${parsed.name}_${k}${parsed.ext}`);
    k += 1;
  }
  reserved.add(candidate.toLowerCase());
  return candidate;
}

// GPT 和 Gemini 可能同时往一个文件夹存图，占用的文件名要互相看得见
const reservedSets = new Set();
const isReserved = (key) => [...reservedSets].some((s) => s.has(key));

class GptAutomationManager {
  constructor({ profilesDir, onLog, onStateChange }) {
    this.profilesDir = profilesDir;
    this.onLog = onLog || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.isRunning = false;
    this.shouldStop = false;
    this.activeContexts = new Set();
    this.loginContexts = new Map();
    this.stuckAt = new Map(); // 哪个号什么时候网页打不开过
    this.pendingTasks = [];
    this.taskIndex = 0;
    this.currentOutputDir = '';
    this.currentGroupByDate = true;
    this.reservedFiles = new Set();
    reservedSets.add(this.reservedFiles);
    this.runId = 0;
    this.currentRunPromise = null;
    this.siteName = 'ChatGPT';
    this.siteTag = 'GPT';
    this.engine = 'gpt';
    this.siteUrl = GPT_URL;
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

  async launchPersistent(account, silentMode = false) {
    const userDataDir = this.getProfilePath(account.id);
    try {
      const defDir = path.join(userDataDir, 'Default');
      fs.mkdirSync(defDir, { recursive: true });
      const prefFile = path.join(defDir, 'Preferences');
      let prefs = {};
      if (fs.existsSync(prefFile)) {
        try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')) || {}; } catch { prefs = {}; }
      }
      prefs.download_bubble = { ...(prefs.download_bubble || {}), partial_view_enabled: false };
      prefs.translate = { ...(prefs.translate || {}), enabled: false };
      prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
      fs.writeFileSync(prefFile, JSON.stringify(prefs), 'utf8');
    } catch {}
    const args = [
      '--disable-blink-features=AutomationControlled',
      '--no-default-browser-check'
    ];
    if (silentMode) {
      // 使用最小化且移出屏幕外的真实 Chrome 后台运行，绝不弹窗遮挡也不抢焦点，同时绕过 Cloudflare
      args.push('--start-minimized', '--window-position=-32000,-32000');
    } else {
      // 显式拉回屏幕内，防止 Chrome 记住上次静默模式保存的 -32000 坐标导致跑出屏幕外
      args.push('--window-position=80,60', '--window-size=1280,860');
    }
    const baseOptions = {
      headless: false,
      acceptDownloads: true,
      viewport: { width: 1280, height: 860 },
      args
    };
    if (account.proxy && account.proxy.trim()) {
      baseOptions.proxy = { server: account.proxy.trim() };
    }
    try {
      return await chromium.launchPersistentContext(userDataDir, { ...baseOptions, channel: 'chrome' });
    } catch (err) {
      const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
      ];
      for (const exe of candidates) {
        if (exe && fs.existsSync(exe)) {
          try {
            return await chromium.launchPersistentContext(userDataDir, { ...baseOptions, executablePath: exe });
          } catch {}
        }
      }
      try {
        return await chromium.launchPersistentContext(userDataDir, { ...baseOptions, channel: 'msedge' });
      } catch {
        return await chromium.launchPersistentContext(userDataDir, { ...baseOptions });
      }
    }
  }

  async openLoginWindow(account) {
    if (this.loginContexts.has(account.id)) {
      const existing = this.loginContexts.get(account.id);
      try {
        const pages = existing.pages();
        if (pages.length > 0) await pages[0].bringToFront();
        return { ok: true };
      } catch {
        this.loginContexts.delete(account.id);
      }
    }

    this.log('info', `正在为 ${this.siteName} 账号 [${account.name}] 打开独立登录窗口...`);
    const context = await this.launchPersistent(account, false);
    await this.applyCookiesIfNeeded(context, account);
    this.loginContexts.set(account.id, context);

    context.on('close', () => {
      this.loginContexts.delete(account.id);
      this.log('info', `${this.siteName} 账号 [${account.name}] 登录窗口已关闭，登录态已保存。`);
      this.onStateChange({ type: `${this.engine}-login-closed`, accountId: account.id });
    });

    const page = context.pages()[0] || (await context.newPage());
    await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    return { ok: true };
  }

  /**
   * 尝试往 ChatGPT 写入 Cookie JSON（兼容批量导入的 Cookie）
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
          if (!copy.expires && copy.expirationDate) {
            const exp = Math.floor(Number(copy.expirationDate));
            if (Number.isFinite(exp) && exp > 0) copy.expires = exp;
          }
          delete copy.expirationDate;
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
   * 在 ChatGPT 页面上传底图（若提供），并等待图片真正上传就绪再继续
   */
  async attachImages(page, refPaths) {
    const valid = (refPaths || []).filter((p) => p && fs.existsSync(p));
    if (valid.length === 0) return;

    let attached = false;
    // 网页上有好几个上传口，第一个可能是「拍照」（一次只收一张），所以先挑「添加照片」那个
    let fileInput = null;
    for (const sel of ['[multiple][accept="image/*"]:not([capture])', '[multiple]:not([capture])', ':not([capture])']) {
      const found = page.locator(`input[type="file"]${sel}`).first();
      if ((await found.count()) > 0) { fileInput = found; break; }
    }
    if (fileInput) {
      await fileInput.setInputFiles(valid);
      attached = true;
    } else {
      const plusBtn = page.locator('button[aria-label*="Upload"], button[aria-label*="上传"], button[data-testid="composer-plus-btn"]').first();
      if (await plusBtn.isVisible().catch(() => false)) {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10000 }),
          plusBtn.click()
        ]);
        await chooser.setFiles(valid);
        attached = true;
      }
    }

    if (!attached) return;
    this.log('info', `已选择 ${valid.length} 张参考底图，等待 ChatGPT 上传就绪...`);
    await sleep(1500);

    // 等待图片上传进度完成（发送按钮恢复可用且无上传中遮罩，最多等 25 秒）
    const waitStart = Date.now();
    while (Date.now() - waitStart < 25000) {
      const uploading = await page.locator('[aria-label*="Uploading"], [aria-label*="正在上传"], [role="progressbar"]').first().isVisible().catch(() => false);
      const sendBtn = page.locator('button[data-testid="send-button"], button[aria-label*="Send"], button[aria-label*="发送"]').locator('visible=true').last();
      const sendDisabled = await sendBtn.isDisabled().catch(() => false);
      if (!uploading && !sendDisabled) break;
      await sleep(800);
    }
    await sleep(800);
  }

  /** 这条任务存到哪 */
  pickTargetFile(task) {
    // 词交给别的窗口重出时沿用原来的文件名，免得平白多个 _2
    if (!task.pickedFile) task.pickedFile = reserveUniqueFile(buildTargetFile(this.currentOutputDir, task, this.currentGroupByDate), this.reservedFiles);
    return task.pickedFile;
  }

  /** 找网页上「额度不足」之类的提示，返回那句话；侧栏标题、输入框和自己发的提示词不算 */
  async readNotice(page, re, prompt = '') {
    return page.evaluate(([source, flags, sent]) => {
      const rx = new RegExp(source, flags);
      const squash = (t) => String(t || '').replace(/\s+/g, '');
      const mine = squash(sent);
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const el = walker.currentNode.parentElement;
        if (!rx.test(walker.currentNode.textContent) || !el || !el.getClientRects().length) continue;
        if (el.closest('script, style, nav, aside, [contenteditable="true"], [data-message-author-role="user"]')) continue;
        if (mine && mine.includes(squash(walker.currentNode.textContent))) continue;
        // 时间常常单独包在一个标签里，所以取整段话
        const whole = (el.closest('p, li, [role="alert"], [role="status"]') || el).innerText.trim();
        return whole || walker.currentNode.textContent.trim();
      }
      return '';
    }, [re.source, re.flags, prompt]).catch(() => '');
  }

  /** 在网页上出一张图并存到 targetFile（存了别的文件名就把路径返回来）。额度满抛 GPT_LIMIT，没登录抛 GPT_NOT_LOGGED_IN（Gemini 等网站改写这个方法） */
  async generateOnce({ page, task, targetFile, account, stopped }) {
    // 强制新开一个全新空白对话框（绝不在旧对话里继续发词，防止串图/长一个样子）
    await page.goto(`${GPT_URL}?new=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2000);

    if (page.url().includes('/c/')) {
      const newChatBtn = page.locator('[data-testid="create-new-chat-button"], a[href="/"], button[aria-label*="新聊天"], button[aria-label*="New chat"]').first();
      if (await newChatBtn.isVisible().catch(() => false)) {
        await newChatBtn.click().catch(() => {});
        await sleep(1500);
      }
    }

    // 再次确认已离开旧对话 (/c/)，确保是全新空白聊天
    if (page.url().includes('/c/')) {
      await page.goto('https://chatgpt.com/', { waitUntil: 'networkidle', timeout: 45000 }).catch(() => {});
      await sleep(1500);
    }

    // 检查是否未登录（Cookie 失效或未登）
    const needLogin = await page.locator('button[data-testid="login-button"], a:has-text("登录"), button:has-text("登录"), button:has-text("Log in")').first().isVisible().catch(() => false);
    const editor = page.locator('div[contenteditable="true"]').first();
    if (needLogin && !(await editor.isVisible().catch(() => false))) {
      throw new Error('GPT_NOT_LOGGED_IN');
    }

    await this.waitEditor(page, editor);
    await sleep(1500);

    const limitHit = await this.readNotice(page, LIMIT_RE);
    if (limitHit) throw limitError(limitHit);

    if (task.refImagePaths && task.refImagePaths.length > 0) {
      await this.attachImages(page, task.refImagePaths);
    }

    const finalPrompt = task.prompt.startsWith('请生成') || task.prompt.startsWith('Generate')
      ? task.prompt
      : `请生成一张图片：${task.prompt}`;

    for (let t = 0; t < 3; t++) {
      await editor.click();
      await sleep(300);
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.insertText(finalPrompt);
      await sleep(600);
      const curTxt = (await editor.innerText().catch(() => '')).trim();
      if (curTxt.length > 5) break;
    }

    const sendBtn = page.locator('button[aria-label="发送"], button[data-testid="send-button"], button[aria-label*="Send"], button[aria-label*="发送"]').locator('visible=true').last();
    await sendBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    if ((await sendBtn.count().catch(() => 0)) > 0 && !(await sendBtn.isDisabled().catch(() => true))) {
      await sendBtn.click();
    } else {
      await page.keyboard.press('Enter');
    }

    await page.waitForFunction(
      () => location.pathname.includes('/c/') || !!document.querySelector('button[data-testid="stop-button"], button[aria-label*="停止"], button[aria-label*="Stop"]'),
      { timeout: 20000 }
    );
    this.log('info', `[${account.name}] 已确认开始生成（${page.url()}），等待画图完成...`);

    const waitStart = Date.now();
    let saved = false;
    let lastReply = '';
    let sameReply = 0;
    const getReadyImgs = () => page.evaluate(() => {
      return Array.from(document.querySelectorAll('img')).map((im, idx) => {
        const rect = im.getBoundingClientRect();
        const isGenAlt = /已生成图像|Generated image/i.test(im.alt || '');
        const isLarge = im.complete && im.naturalWidth >= 380 && im.naturalHeight >= 380 && rect.width >= 150 && rect.height >= 150;
        if ((isGenAlt && im.complete && im.naturalWidth >= 200) || isLarge) {
          return { idx, src: im.src, alt: im.alt, nw: im.naturalWidth, nh: im.naturalHeight };
        }
        return null;
      }).filter(Boolean);
    }).catch(() => []);

    const initialImgs = await getReadyImgs();
    const initialSrcSet = new Set(initialImgs.map((x) => x.src));

    while (Date.now() - waitStart < 180000) {
      if (stopped()) break;
      await sleep(3000);

      const hitLimit = await this.readNotice(page, LIMIT_RE, finalPrompt);
      if (hitLimit) throw limitError(hitLimit);

      const stopGeneratingVisible = await page.locator('button[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="停止"]').isVisible().catch(() => false);
      if (stopGeneratingVisible) continue;
      const refused = await this.readNotice(page, REFUSE_RE, finalPrompt);
      if (refused) throw new Error(`ChatGPT 没有出图，它回复：${refused.replace(/\s+/g, ' ').slice(0, 80)}`);

      const nowImgs = await getReadyImgs();
      const newImg = nowImgs.find((x) => !initialSrcSet.has(x.src)) || (nowImgs.length > initialImgs.length ? nowImgs[nowImgs.length - 1] : null);
      if (!newImg) {
        // 只回了文字：连着几次都是同一句「画不了」，就是拒画，不用干等
        const reply = await this.readReply(page);
        sameReply = reply && reply === lastReply ? sameReply + 1 : 0;
        lastReply = reply;
        if (sameReply >= 3 && WORD_REFUSED_RE.test(reply)) throw this.wordRefused(reply);
        continue;
      }

      this.log('info', `[${account.name}] 检测到高清生成图 (${newImg.nw}x${newImg.nh})，正在保存...`);

      // 方式 1：直接在页面内部 fetch(blob: 或 https:) 读取高清原图二进制
      if (newImg.src) {
        const b64 = await page.evaluate(async (url) => {
          try {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) return null;
            const blob = await res.blob();
            return await new Promise((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(String(reader.result || '').split(',')[1] || null);
              reader.readAsDataURL(blob);
            });
          } catch {
            return null;
          }
        }, newImg.src).catch(() => null);

        if (b64) {
          await fs.promises.writeFile(targetFile, Buffer.from(b64, 'base64'));
          saved = true;
          break;
        }
      }

      // 方式 2：悬停或点开大图找下载按钮兜底
      const targetImg = page.locator('img').nth(newImg.idx);
      await targetImg.scrollIntoViewIfNeeded().catch(() => {});
      await targetImg.hover({ force: true }).catch(() => {});
      await sleep(600);
      const dlBtn = page.locator('button[aria-label*="Download"], button[aria-label*="下载"], a[download]').locator('visible=true').last();
      if (await dlBtn.isVisible().catch(() => false)) {
        try {
          const [download] = await Promise.all([
            page.waitForEvent('download', { timeout: 20000 }),
            dlBtn.click({ force: true })
          ]);
          await download.saveAs(targetFile);
          saved = true;
          break;
        } catch {}
      }

      // 方式 3：元素高清截图兜底
      if (!saved) {
        await targetImg.screenshot({ path: targetFile }).catch(() => {});
        if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 5000) {
          saved = true;
          break;
        }
      }
    }

    if (!saved) throw new Error(`等待 ChatGPT 出图超时${lastReply ? `，它只回复：${lastReply.slice(0, 80)}` : ''}`);
  }

  /** ChatGPT 最后一条回复的文字 */
  async readReply(page) {
    return page.evaluate(() => {
      const all = document.querySelectorAll('[data-message-author-role="assistant"]');
      return all.length ? all[all.length - 1].innerText.replace(/\s+/g, ' ').trim() : '';
    }).catch(() => '');
  }

  /** 网站明说不画这条词：再试也一样，直接跳过并把它的原话带回去 */
  wordRefused(reply) {
    return Object.assign(new Error(`词的问题：${this.siteName} 不肯画，它回复：${reply.replace(/\s+/g, ' ').slice(0, 100)}`), { noRetry: true });
  }

  /** 等输入框出来；一直不出来就是这个号有问题，抛错让外面换号 */
  async waitEditor(page, editor) {
    const shown = await editor.waitFor({ state: 'visible', timeout: 25000 }).then(() => true, () => false);
    if (shown) return;
    if ((await this.readLoginState(page)) === 'invalid') throw new Error('GPT_NOT_LOGGED_IN');
    const title = await page.title().catch(() => '');
    throw Object.assign(new Error(`${this.siteName} 网页 25 秒没出现输入框，超时（页面标题：${title.slice(0, 40) || '空白'}），可能要重新登录或过验证`), { accountStuck: true });
  }

  /** 出图窗口一律最小化（静默模式和弹出窗口模式都一样），不挡着干活 */
  async settleWindow(context, page) {
    try {
      const cdp = await context.newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
      await cdp.detach().catch(() => {});
    } catch {}
  }

  /** 打开网页后判断登录状态：ok / invalid / unknown */
  async readLoginState(page) {
    const needLogin = await page.locator('button[data-testid="login-button"], a:has-text("登录"), button:has-text("登录"), button:has-text("Log in")').first().isVisible().catch(() => false);
    const hasEditor = await page.locator('div[contenteditable="true"]').first().isVisible().catch(() => false);
    if (needLogin && !hasEditor) return 'invalid';
    return hasEditor ? 'ok' : 'unknown';
  }

  /** 从还没开始的排队任务里移除指定任务（AI 软件只停自己下的任务用）；正在出的不受影响 */
  cancelTasks(ids) {
    const set = new Set((ids || []).map(String));
    if (!this.isRunning || set.size === 0) return { cancelled: [] };
    const cancelled = [];
    const keep = [];
    for (let i = this.taskIndex; i < this.pendingTasks.length; i += 1) {
      const t = this.pendingTasks[i];
      if (set.has(String(t.id))) cancelled.push(t.id);
      else keep.push(t);
    }
    if (cancelled.length) {
      this.pendingTasks.splice(this.taskIndex, this.pendingTasks.length - this.taskIndex, ...keep);
      this.log('info', `已从队列移除 ${cancelled.length} 条任务（AI 软件停止了自己的任务）`);
    }
    return { cancelled };
  }

  appendTasks(newTasks) {
    if (!this.isRunning) return { appended: 0, total: 0 };
    let added = 0;
    for (const task of newTasks) {
      this.pendingTasks.push(task);
      added += 1;
    }
    this.log('success', `➕ 已动态追加 ${added} 条新词到 ${this.siteTag} 队列（队列总计 ${this.pendingTasks.length} 条）`);
    if (!this.shouldStop && this.openWorkers) this.openWorkers(); // 窗口不够就补开
    return { appended: added, total: this.pendingTasks.length };
  }

  /**
   * 批量执行 ChatGPT 生图（支持多号并发 + 按日期建文件夹 + 精确失败追踪 + 运行中追加）
   */
  async startBatch({
    tasks,
    accounts,
    outputDir,
    maxConcurrency = 2,
    groupByDate = true,
    headless = true,
    onTaskUpdate,
    onTaskFailed,
    onAccountSuccess,
    onAccountInvalid,
    onAccountCooldown,
    onImageReady
  }) {
    if (this.isRunning) throw new Error(`${this.siteName} 生图任务已在运行中`);
    this.isRunning = true;
    this.shouldStop = false;
    const runId = ++this.runId;
    const stopped = () => this.shouldStop || this.runId !== runId;
    this.reservedFiles.clear();
    this.currentOutputDir = outputDir;
    this.currentGroupByDate = groupByDate;
    fs.mkdirSync(outputDir, { recursive: true });

    const now = Date.now();
    const recentlyStuck = (a) => (now - (this.stuckAt.get(a.id) || 0) < 3600 * 1000 ? 1 : 0);
    const accountPool = accounts
      .filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now))
      .map((a) => ({ ...a, busy: false, cooled: false, strikes: 0 }))
      .sort((a, b) => recentlyStuck(a) - recentlyStuck(b)); // 一小时内打不开过的号排到最后

    const invalid = accounts.filter((a) => a.invalid);
    if (invalid.length > 0) this.log('warn', `跳过 ${invalid.length} 个失效的 ${this.siteName} 账号：${invalid.map((a) => a.name).join('、')}（重新登录后会自动用回来）`);
    if (accountPool.length === 0) {
      this.isRunning = false;
      const reason = noAccountText(this.siteName, accounts);
      tasks.forEach((t) => onTaskUpdate(t.id, 'failed', reason));
      throw Object.assign(new Error(reason), { noAccounts: true });
    }

    this.pendingTasks = [...tasks];
    this.taskIndex = 0;
    const maxWorkers = Math.max(1, Number(maxConcurrency) || 1);

    const pickFreeAccount = (excludeIds = []) => {
      const found = accountPool.find((a) => !a.busy && !a.cooled && !excludeIds.includes(a.id));
      if (found) found.busy = true;
      return found || null;
    };
    let aliveWorkers = 0;
    let drawing = 0; // 正在出的词
    // 算上这一批里刚用完额度、刚掉登录的号
    const whyNoAccount = () => noAccountText(this.siteName, accounts.map((a) => accountPool.find((x) => x.id === a.id) || a));
    let stopReason = '';

    const runWorker = async (workerIdx, firstAccount, delayMs) => {
      if (delayMs > 0) await sleep(delayMs);
      let currentAccount = firstAccount;
      if (stopped() || this.taskIndex >= this.pendingTasks.length) { // 词已经被别的窗口领完，不用开了
        aliveWorkers -= 1;
        currentAccount.busy = false;
        return;
      }
      let context = null;
      let page = null;
      let inflightTask = null;

      const openGptPage = async (acc) => {
        if (context) {
          this.activeContexts.delete(context);
          await context.close().catch(() => {});
        }
        await acc.closing; // 这个号刚在别的窗口用完、还没关好，等它关好再开
        this.log('info', `[${this.siteTag}通道${workerIdx + 1}] 启动账号 [${acc.name}]（${headless ? '后台静默' : '弹出窗口'}）...`);
        context = await this.launchPersistent(acc, headless);
        this.activeContexts.add(context);
        await this.applyCookiesIfNeeded(context, acc);
        page = context.pages()[0] || (await context.newPage());
        // 出图只用这一个标签页：多余的标签页（启动时恢复的、ChatGPT 网页弹出来的空白页）一律关掉，
        // 不然越积越多，窗口满屏、电脑变卡
        const mainPage = page;
        for (const extra of context.pages()) {
          if (extra !== mainPage) await extra.close().catch(() => {});
        }
        let closedPopups = 0;
        context.on('page', (p) => {
          if (p === mainPage) return;
          p.close().catch(() => {});
          closedPopups += 1;
          if (closedPopups === 1) this.log('info', `[${this.siteTag}通道${workerIdx + 1}] 已自动关闭 ${this.siteName} 弹出的空白页（之后的不再提示）`);
        });
        await this.settleWindow(context, page);
        await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await sleep(3000);
      };

      // 换号：启动失败就继续试下一个，全都不行返回 false
      const switchAccount = async (excludeId) => {
        let next = pickFreeAccount([excludeId]);
        while (next && !stopped()) {
          currentAccount = next;
          try {
            await openGptPage(next);
            return true;
          } catch (openErr) {
            this.log('error', `[${this.siteTag}通道${workerIdx + 1}] 账号 [${next.name}] 启动失败: ${openErr.message}，继续尝试下一个...`);
            next.cooled = true;
            next.busy = false;
            next = pickFreeAccount([next.id]);
          }
        }
        return false;
      };

      // 没号可换时：还有别的窗口在跑就把词交给它们，返回 true
      const handOver = (task) => {
        if (aliveWorkers <= 1) return false;
        this.pendingTasks.push(task);
        onTaskUpdate(task.id, 'pending');
        this.log('warn', `[${this.siteTag}通道${workerIdx + 1}] 无更多可用账号，任务 ${task.seq} 交给其他窗口，本窗口退出。`);
        return true;
      };

      try {
        let opened = false;
        try {
          await openGptPage(currentAccount);
          opened = true;
        } catch (openErr) {
          this.log('error', `[${this.siteTag}通道${workerIdx + 1}] 账号 [${currentAccount.name}] 启动失败: ${openErr.message}，尝试下一个...`);
          currentAccount.cooled = true;
          currentAccount.busy = false;
          opened = await switchAccount(currentAccount.id);
        }
        if (!opened) return;

        let noMoreAccounts = false;
        while (!stopped() && !noMoreAccounts) {
          const i = this.taskIndex;
          if (i >= this.pendingTasks.length) break;
          this.taskIndex += 1;

          const task = this.pendingTasks[i];
          inflightTask = task;
          drawing += 1;

          const targetFile = this.pickTargetFile(task);
          onTaskUpdate(task.id, 'running', currentAccount.name);
          this.log('info', `[${this.siteTag} ${i + 1}/${this.pendingTasks.length}] 开始生成: ${task.seq} (账号: ${currentAccount.name})`);

          let done = false;
          let requeued = false;
          let retries = 0;
          let lastFailCode = 'UNKNOWN';
          let lastFailText = '生图失败';

          while (!done && retries < 3 && !stopped()) {
            try {
              const savedFile = (await this.generateOnce({ page, context, task, targetFile, account: currentAccount, stopped })) || targetFile;

              this.log('success', `[${this.siteTag}完成] ${task.seq} -> ${savedFile}`);
              onTaskUpdate(task.id, 'done', savedFile);
              if (onAccountSuccess) onAccountSuccess(currentAccount.id);
              if (onImageReady) onImageReady({ taskId: task.id, seq: task.seq, filePath: savedFile });
              done = true;
              currentAccount.strikes = 0;
              this.stuckAt.delete(currentAccount.id);
              await sleep(1500);
            } catch (err) {
              if (stopped()) break;
              if (err.message === 'GPT_LIMIT' || err.message === 'GPT_NOT_LOGGED_IN') {
                const isNotLogged = err.message === 'GPT_NOT_LOGGED_IN';
                lastFailCode = isNotLogged ? 'NOT_LOGGED_IN' : 'QUOTA_LIMIT';
                lastFailText = isNotLogged
                  ? `账号 ${currentAccount.name} 未登录或 Cookie 已失效`
                  : `账号 ${currentAccount.name} 达到生图上限`;
                this.log('warn', isNotLogged
                  ? `${this.siteName} 账号 [${currentAccount.name}] 未登录/Cookie失效，自动跳过并切换下一个账号...`
                  : `${this.siteName} 账号 [${currentAccount.name}] 额度已满，${err.resetAt ? `${err.resetAt.toLocaleString()} 恢复` : `自动冷却 ${currentAccount.cooldownHours || 24}h`}，换下一个号。网页原话：${err.limitText || '无'}`);
                currentAccount.cooled = true;
                currentAccount.busy = false;
                if (isNotLogged) {
                  currentAccount.invalid = true;
                  if (onAccountInvalid) onAccountInvalid(currentAccount.id);
                } else {
                  currentAccount.cooldownUntil = err.resetAt || new Date(Date.now() + (currentAccount.cooldownHours || 24) * 3600 * 1000);
                  onAccountCooldown(currentAccount.id, currentAccount.cooldownHours || 24, { resetAt: err.resetAt, reason: err.limitText });
                }
                if (!(await switchAccount(currentAccount.id))) {
                  noMoreAccounts = true;
                  requeued = handOver(task);
                  if (!requeued) lastFailText = whyNoAccount();
                  break;
                }
                continue;
              }
              const stuck = Boolean(err.accountStuck) || ACCOUNT_STUCK_RE.test(err.message);
              lastFailText = plainError(err);
              lastFailCode = lastFailText.includes('超时') ? 'TIMEOUT' : 'EXEC_ERROR';
              if (!err.noRetry) currentAccount.strikes += 1;
              // 号打不开就马上换；别的毛病同一个号连着两次也换，不在一个号上耗着
              const hasSpare = accountPool.some((a) => !a.busy && !a.cooled);
              if (!stuck && !err.noRetry && hasSpare && currentAccount.strikes >= 2 && retries < 2) {
                // 可能是词的问题，也可能是号的问题：最后一次换个号试，但这个号不停用，免得坏词把好号都耗掉
                retries += 1;
                this.log('warn', `[${currentAccount.name}] ${task.seq} 又没成功（${retries}/3）：${lastFailText}。最后一次换个号试`);
                const old = currentAccount;
                old.strikes = 0;
                accountPool.push(...accountPool.splice(accountPool.indexOf(old), 1)); // 排到最后
                let moved = await switchAccount(old.id);
                if (!moved && !stopped()) {
                  currentAccount = old;
                  moved = await openGptPage(old).then(() => true, () => false);
                }
                if (currentAccount !== old) old.busy = false;
                if (moved) continue;
                old.cooled = true;
                noMoreAccounts = true;
                requeued = !stopped() && handOver(task);
                if (!requeued) lastFailText = whyNoAccount();
                break;
              }
              if (stuck && !err.noRetry && (hasSpare || aliveWorkers > 1)) {
                this.log('warn', `[${currentAccount.name}] ${lastFailText}。这一批先跳过这个号，${task.seq} 换下一个号出`);
                this.stuckAt.set(currentAccount.id, Date.now());
                currentAccount.cooled = true;
                currentAccount.busy = false;
                if (await switchAccount(currentAccount.id)) continue;
                noMoreAccounts = true;
                requeued = !stopped() && handOver(task);
                if (!requeued) lastFailText = whyNoAccount();
                break;
              }
              retries = err.noRetry ? 3 : retries + 1; // 已经用掉额度又没必要重来的，不再重试
              this.log('warn', `[${currentAccount.name}] ${this.siteTag} 任务 ${task.seq} 异常 (${retries}/3): ${lastFailText}`);
              if (stuck && retries >= 3) { // 最后一个号也打不开，后面的词不用再一条条试了
                currentAccount.cooled = true;
                noMoreAccounts = true;
                lastFailText = `${whyNoAccount()}（${lastFailText}）`;
                break;
              }
              if (!err.noRetry && retries >= 3) {
                lastFailText = NO_IMAGE_RE.test(lastFailText) ? `词的问题：试了 3 次都没画出来。最后一次：${lastFailText}` : `试了 3 次都失败：${lastFailText}`;
                this.log('warn', `${task.seq} 试了 3 次都没成功，跳过这条，继续下一条`);
              }
              if (page.isClosed()) await openGptPage(currentAccount).catch(() => {}); // 只剩这个号了，窗口没了就重开
              await sleep(2000);
            }
          }

          if (!done && !requeued && !stopped()) {
            onTaskUpdate(task.id, 'failed', lastFailText);
            if (onTaskFailed) {
              onTaskFailed({ task, reasonCode: lastFailCode, reasonText: lastFailText, accountId: currentAccount.id, accountName: currentAccount.name, engine: this.engine });
            }
          }
          inflightTask = null;
          drawing -= 1;
        }
      } catch (fatalErr) {
        this.log('error', `[${this.siteTag}通道${workerIdx + 1}] 意外中断: ${fatalErr && fatalErr.message}（其他窗口不受影响）`);
        if (inflightTask && !stopped()) onTaskUpdate(inflightTask.id, 'failed', `窗口异常中断: ${fatalErr && fatalErr.message}`);
      } finally {
        aliveWorkers -= 1;
        if (inflightTask) drawing -= 1;
        if (currentAccount) currentAccount.busy = false;
        if (context) {
          this.activeContexts.delete(context);
          const closing = context.close().catch(() => {});
          if (currentAccount) currentAccount.closing = closing;
          await closing;
        }
      }
    };

    // 有几个词就开几个窗口，最多开到设置的数量；中途加词时再调一次，不够就补开
    const running = new Set();
    let workerSeq = 0;
    this.openWorkers = () => {
      if (stopped()) return;
      const need = Math.min(maxWorkers, drawing + this.pendingTasks.length - this.taskIndex);
      let opened = 0;
      while (aliveWorkers < need) {
        const acc = pickFreeAccount();
        if (!acc) break;
        aliveWorkers += 1;
        const job = runWorker(workerSeq, acc, opened * 1500).catch(() => {}).finally(() => running.delete(job));
        running.add(job);
        workerSeq += 1;
        opened += 1;
      }
      if (opened) this.log('info', `启动 ${opened} 个 ${this.siteName} 窗口出图（还有 ${this.pendingTasks.length - this.taskIndex} 条没开始，最多同时开 ${maxWorkers} 个）`);
    };
    this.openWorkers();
    this.currentRunPromise = (async () => { while (running.size) await Promise.all(running); })();
    try {
      await this.currentRunPromise;
      // 所有窗口都因为没号退出时，剩下没跑的词统一标失败（可等号恢复后点「重跑未成功」）
      if (!stopped() && this.taskIndex < this.pendingTasks.length) {
        const left = this.pendingTasks.slice(this.taskIndex);
        this.taskIndex = this.pendingTasks.length;
        this.log('error', `${whyNoAccount()}。剩下 ${left.length} 条没出，已标为失败，等有号了点重跑就行。`);
        left.forEach((t) => onTaskUpdate(t.id, 'failed', whyNoAccount()));
      }
      if (!stopped() && accountPool.every((a) => a.cooled)) stopReason = whyNoAccount();
    } finally {
      if (this.runId === runId) {
        this.activeContexts.clear();
        this.isRunning = false;
        this.openWorkers = null;
        this.onStateChange({ type: `${this.engine}-batch-finished`, stopReason });
      }
    }
  }

  async stopBatch() {
    this.shouldStop = true;
    this.log('warn', `正在停止全部 ${this.siteName} 并发窗口...`);
    // 所有窗口同时关（以前是一个一个关，开 4 个窗口要多等好几秒）
    await Promise.all(Array.from(this.activeContexts).map((ctx) => Promise.race([ctx.close().catch(() => {}), sleep(3000)])));
    this.activeContexts.clear();
    if (this.isRunning && this.currentRunPromise) {
      await Promise.race([this.currentRunPromise, sleep(8000)]);
    }
    // 旧通道作废：还在启动中的窗口起来后会立刻自己退出并关掉
    this.runId += 1;
    this.isRunning = false;
    // 不管后台原来是不是在跑，都通知界面复位（以前后台已结束时不发，界面会一直卡在「GPT 出图中」）
    this.onStateChange({ type: `${this.engine}-batch-finished` });
    this.log('success', `已停止 ${this.siteName} 出图`);
  }

  /**
   * 静默一键检测 GPT 号池所有账号登录态是否有效
   */
  async checkPool(accounts) {
    this.log('info', `开始检测 ${this.siteName} 号池（共 ${accounts.length} 个账号）...`);
    const results = [];
    for (const acc of accounts) {
      let context = null;
      try {
        context = await this.launchPersistent(acc, true);
        await this.applyCookiesIfNeeded(context, acc);
        const page = context.pages()[0] || (await context.newPage());
        await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3500);

        let login = await this.readLoginState(page);
        // 网页开得慢时多等一会，免得好号被当成失效（失效的号出图时会跳过）
        for (const end = Date.now() + 15000; login === 'unknown' && Date.now() < end;) {
          await sleep(1500);
          login = await this.readLoginState(page);
        }

        if (login === 'invalid') {
          this.log('warn', `[检测] ${acc.name} -> ❌ Cookie失效 / 未登录`);
          results.push({ id: acc.id, status: 'invalid' });
        } else if (login === 'ok') {
          this.log('success', `[检测] ${acc.name} -> ✅ 登录有效`);
          results.push({ id: acc.id, status: 'ok' });
        } else {
          this.log('warn', `[检测] ${acc.name} -> ⚠️ 需验证/加载异常`);
          results.push({ id: acc.id, status: 'invalid' });
        }
      } catch (e) {
        this.log('warn', `[检测] ${acc.name} 异常: ${e.message}`);
        results.push({ id: acc.id, status: 'invalid' });
      } finally {
        if (context) await context.close().catch(() => {});
      }
    }
    this.log('info', `${this.siteName} 号池检测完成！`);
    return results;
  }
}

module.exports = {
  plainError,
  GptAutomationManager,
  reserveUniqueFile,
  sleep
};
