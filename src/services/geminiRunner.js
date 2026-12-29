// Gemini 网页出图，给批量 Flow 页用：任务规则（跳过已完成、底图、文件名、每词几张）和 Flow 一样，
// 排队、换号、并发、停止沿用网页出图那套，这里只写 Gemini 网页自己的操作
const fs = require('fs');
const path = require('path');
const { GptAutomationManager, reserveUniqueFile, sleep } = require('./gptRunner');
const { limitError } = require('./limitText');
const { FlowAutomationManager, buildTargetFile, findExistingOutputs, readImageSize } = require('./flowRunner');

const GEMINI_URL = 'https://gemini.google.com/app';
const LOGIN_URL = 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp';
const SIGN_IN = '[data-test-id="sign-in-button"], a[href*="accounts.google.com/ServiceLogin"]';
// 2026-12 网页改版后用 data-test-id，后面几种是旧版网页的写法
const EDITOR = '[data-test-id="prompt-input"][contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"]';
const SEND = '[data-test-id="send-button"], button.send-button, button[aria-label*="发送"], button[aria-label*="Send message"]';
const STOP = '[data-test-id="stop-button"], form button[aria-label*="停止"], form button[aria-label*="Stop"], button.send-button.stop, button[aria-label*="停止回答"], button[aria-label*="停止生成"], button[aria-label*="Stop response"]';
const DOWNLOAD = '[data-test-id="download-generated-image-button"], button[aria-label*="下载完整尺寸"], button[aria-label*="Download full size"]';
const ATTACHED = '[data-test-id="attachment-tile"], uploader-file-preview, [data-test-id*="file-preview"], [data-test-id*="image-preview"], .file-preview-container, .file-preview-chip';
const QUERY = '[data-test-id="user-query"], user-query';
const REPLY = '[data-test-id="model-response"], model-response';
const PLUS = 'button[aria-label*="输入菜单"], button[aria-label*="input menu"], button[aria-label*="上传和工具"], button[aria-label*="上传"], button[aria-label*="Upload"], button[aria-label*="upload"]';
const UPLOAD_ITEM = '[role="menuitem"][aria-label^="Upload files"], [role="menuitem"]:has-text("上传文件"), [data-test-id="local-images-files-uploader-button"]';
const LIMIT_RE = /额度[^。\n]{0,20}(重置|恢复|用完|用尽|不足|已满)|(limit|quota)[^.\n]{0,20} resets?\b|(图片|图像|出图|生图)[^。\n]{0,30}(上限|限额|次数已|用完)|(上限|限额)[^。\n]{0,30}(图片|图像|重置)|(reached|hit)[^.\n]{0,40}limit|can(?:'|’)t (?:create|generate) (?:any )?more images|limit (?:for|on) (?:image|creating)/i;

// 一个对话最多放多少条词：太长了 Gemini 容易漏看，剩下的另开一个对话
const SET_MAX_ITEMS = 10;
const SET_MAX_CHARS = 9000;
const squash = (t) => String(t || '').replace(/\s+/g, '');

const noRetry = (message) => Object.assign(new Error(message), { noRetry: true });

// 谷歌图片地址末尾的 =s1024-rj 之类是缩放参数，换成 =s0 就是原图
function originalUrl(src) {
  try {
    const u = new URL(src);
    if (!/(^|\.)(googleusercontent|ggpht)\.com$|^lh\d+\.google\.com$/.test(u.hostname)) return src;
    u.pathname = u.pathname.replace(/=[^=/]*$/, '') + '=s0';
    return u.href;
  } catch {
    return src;
  }
}

function isImage(buf) {
  if (!buf || buf.length < 5000) return false;
  const h = buf.subarray(0, 12).toString('latin1');
  return h.startsWith('\x89PNG') || h.startsWith('\xff\xd8\xff') || (h.startsWith('RIFF') && h.endsWith('WEBP'));
}

class GeminiAutomationManager extends GptAutomationManager {
  constructor(opts) {
    super(opts);
    this.siteName = 'Gemini';
    this.siteTag = 'Gemini';
    this.engine = 'gemini';
    this.siteUrl = GEMINI_URL;
    this.loginUrl = LOGIN_URL;
  }

  // 用的是谷歌账号，所以和 Flow 用同一种启动方式
  async launchPersistent(account, silentMode = false) {
    if (silentMode) await this.rememberUserFocus();
    const context = await this._launchPersistentRaw(account, silentMode);
    if (silentMode) {
      // 后台运行时把键盘焦点还给用户原来的窗口
      await this.restoreUserFocus();
      for (const ms of [1200, 3500]) setTimeout(() => this.restoreUserFocus().catch(() => {}), ms);
    }
    return context;
  }

  // 静默时窗口本来就在屏幕外；最小化会让网页停止刷新，所以这里不最小化
  async settleWindow() {}

  async openLoginWindow(account) {
    const already = this.loginContexts.has(account.id);
    const res = await super.openLoginWindow(account);
    const context = this.loginContexts.get(account.id);
    if (!already && context) this.watchLogin(account, context).catch(() => {}); // 窗口随时可能被用户关掉
    return res;
  }

  /** 登录窗口打开后：没登录就转到谷歌登录页，等用户真的登录好了再标成可用 */
  async watchLogin(account, context) {
    const tell = (ok) => this.onStateChange({ type: 'gemini-login-state', accountId: account.id, ok });
    const page = context.pages()[0];
    let state = await this.readLoginState(page);
    if (state === 'invalid') {
      this.log('warn', `Gemini 账号 [${account.name}] ${account.cookiesJson ? 'Cookie 没能登录上' : '还没登录'}，请在打开的窗口里用谷歌账号登录一次`);
      tell(false);
      await context.clearCookies(); // 残缺的旧 Cookie 会干扰重新登录
      await page.goto(this.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    while (state !== 'ok' && this.loginContexts.get(account.id) === context) {
      await sleep(2000);
      const back = context.pages().find((p) => p.url().startsWith(this.siteUrl));
      if (back) state = await this.readLoginState(back);
    }
    if (state !== 'ok') return;
    this.log('success', `Gemini 账号 [${account.name}] 登录成功，可以关掉这个窗口了`);
    tell(true);
  }

  saveOld(task, targetFile) {
    return FlowAutomationManager.prototype.saveOld.call(this, task, targetFile);
  }

  /** 和 Flow 一样：已经有图的跳过，缺底图的直接标失败 */
  prepareTasks(tasks) {
    const list = [];
    for (const task of tasks) {
      const baseFile = buildTargetFile(this.currentOutputDir, task, this.currentGroupByDate);
      if (!this.saveOld(task, baseFile)) continue;
      const existing = task.forceRerun ? [] : findExistingOutputs(baseFile);
      if (existing.length > 0) {
        this.log('info', `[跳过] ${task.seq} 已存在本地文件（${existing.length} 张）`);
        this.onTaskUpdateCb(task.id, 'done', existing[0]);
        continue;
      }
      const refs = (task.refImagePaths && task.refImagePaths.length ? task.refImagePaths : [task.refImagePath]).filter((p) => p && fs.existsSync(p));
      if (!task.noRef && refs.length === 0) {
        this.log('error', `[跳过] ${task.seq} 未绑定有效本地底图！`);
        this.onTaskUpdateCb(task.id, 'failed', '缺少本地底图');
        continue;
      }
      list.push({ ...task, refImagePaths: refs, baseFile });
    }
    return list;
  }

  async startBatch(opts) {
    if (this.isRunning) throw new Error('Gemini 生图任务已在运行中');
    this.currentOutputDir = opts.outputDir;
    this.currentGroupByDate = opts.groupByDate !== false;
    this.onTaskUpdateCb = opts.onTaskUpdate;
    const tasks = this.prepareTasks(opts.tasks);
    if (tasks.length === 0) {
      this.log('info', '所有勾选的任务均已完成或跳过。');
      this.onStateChange({ type: 'gemini-batch-finished' });
      return;
    }
    await super.startBatch({ ...opts, tasks });
  }

  appendTasks(newTasks) {
    if (!this.isRunning) return { appended: 0, total: 0 };
    return super.appendTasks(this.prepareTasks(newTasks));
  }

  /** 重跑用原文件名（旧图已先另存）；其他情况同名自动加编号。换号重来时还用同一个名字 */
  pickTargetFile(task) {
    if (!task.pickedFile) task.pickedFile = task.forceRerun ? task.baseFile : reserveUniqueFile(task.baseFile, this.reservedFiles);
    return task.pickedFile;
  }

  /** 一条词出 1~4 张；中途换号或重试时，已经存好的不重画 */
  async generateOnce(args) {
    const { task, targetFile, stopped } = args;
    const count = Math.max(1, Math.min(4, Number(task.outputCount) || 1));
    const { dir, name, ext } = path.parse(targetFile);
    task.saved = task.saved || [];
    while (task.saved.length < count) {
      if (stopped()) throw new Error('已停止');
      const file = count > 1 ? path.join(dir, `${name}_${task.saved.length + 1}${ext}`) : targetFile;
      try {
        await this.generateOne({ ...args, targetFile: file });
      } catch (err) {
        if (!err.noRetry || task.saved.length === 0) throw err;
        this.log('warn', `${task.seq} 只出了 ${task.saved.length}/${count} 张：${err.message}`);
        break;
      }
      task.saved.push(file);
    }
    return task.saved[0];
  }

  async readLoginState(page) {
    const end = Date.now() + 20000;
    let editorSince = 0;
    while (Date.now() < end) {
      if (/^https:\/\/accounts\.google\.com\//.test(page.url())) return 'invalid';
      // 没登录时也有输入框，所以要先看有没有「登录」按钮
      if (await page.locator(SIGN_IN).locator('visible=true').first().isVisible().catch(() => false)) return 'invalid';
      if (await page.locator('a[href*="accounts.google.com/SignOutOptions"]').locator('visible=true').first().isVisible().catch(() => false)) return 'ok';
      if (!editorSince && (await page.locator(EDITOR).first().isVisible().catch(() => false))) editorSince = Date.now();
      if (editorSince && Date.now() - editorSince > 5000) return 'ok'; // 输入框出来 5 秒了还没有登录按钮
      await sleep(500);
    }
    return 'unknown';
  }

  async attachImages(page, refPaths) {
    const valid = (refPaths || []).filter((p) => p && fs.existsSync(p));
    if (valid.length === 0) return;
    const item = page.locator(UPLOAD_ITEM).locator('visible=true').first();
    if (!(await item.isVisible().catch(() => false))) {
      await page.locator(PLUS).locator('visible=true').first().click({ timeout: 8000 });
      await item.waitFor({ state: 'visible', timeout: 8000 });
    }
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), item.click()]);
    if (valid.length > 1 && !chooser.isMultiple()) throw noRetry('Gemini 一次只让传一张垫图，请只留一张');
    await chooser.setFiles(valid);
    this.log('info', `已选择 ${valid.length} 张参考底图，等待 Gemini 上传就绪...`);
    // 一定要看到缩略图才发词，不然会白白用掉一次额度
    const end = Date.now() + 40000;
    while (Date.now() < end) {
      const shown = await page.locator(ATTACHED).count().catch(() => 0);
      const loading = await page.locator('form [role="progressbar"], uploader-file-preview mat-progress-spinner, uploader-file-preview [role="progressbar"], .file-preview-container [role="progressbar"]').count().catch(() => 0);
      if (shown >= valid.length && loading === 0) { await sleep(1200); return; }
      await sleep(500);
    }
    throw new Error('垫图没有上传成功，这条没有发送');
  }

  /** 和这条词同一组、用同一批垫图、还没开始画的词，放进同一个对话 */
  collectSet(task) {
    const key = (t) => JSON.stringify([t.groupLabel || '', t.refImagePaths || []]);
    if (task.noRef || !(task.refImagePaths || []).length) return [task]; // 没有垫图的词互不相干，各开各的对话
    const set = [task];
    let chars = task.prompt.length;
    for (const t of this.pendingTasks.slice(this.taskIndex)) {
      if (t === task || t.noRef || key(t) !== key(task)) continue;
      chars += t.prompt.length;
      if (set.length >= SET_MAX_ITEMS || chars > SET_MAX_CHARS) break;
      set.push(t);
    }
    return set;
  }

  /**
   * 一套词共用一个对话：第一次传垫图、把整套词都发过去并说明「一条词出一张图」，画第 1 条；
   * 后面的词只要说「画第几条」。Gemini 一次回复只出一张图，所以要一条一条催。
   */
  async generateOne(args) {
    const { page, task } = args;
    this.chats = this.chats || new WeakMap();
    const chat = this.chats.get(page);
    this.chats.delete(page); // 中途出错就不再用这个对话，下一条重新开
    const no = chat ? chat.set.indexOf(task) + 1 : 0;
    if (no > 0) {
      const again = chat.drawn.has(task) ? '，换一个和前面不同的画面' : '';
      await this.drawOne({ ...args, message: `继续，请只画【第 ${no} 条】描述词，出一张图${again}。` });
      chat.drawn.add(task);
      this.chats.set(page, chat);
      return;
    }
    const set = this.collectSet(task);
    let message = /^(请生成|Generate)/.test(task.prompt) ? task.prompt : `请生成一张图片：${task.prompt}`;
    if (set.length > 1) {
      message = `下面有 ${set.length} 条描述词。请根据我的描述词，一条词出一张图，每张都是独立的图片，不要拼图，不要合并。现在先画【第 1 条】，其余的等我说继续再画。\n\n`
        + set.map((t, i) => `【第 ${i + 1} 条】\n${t.prompt}`).join('\n\n');
      this.log('info', `这一套 ${set.length} 条词放在同一个 Gemini 对话里画，垫图只传一次`);
    }
    await this.drawOne({ ...args, message, fresh: true });
    if (!task.noRef && (task.refImagePaths || []).length) this.chats.set(page, { set, drawn: new Set([task]) });
  }

  async drawOne({ page, context, task, targetFile, account, stopped, message, fresh = false }) {
    if (fresh) await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }); // 新的一套用全新对话，防止串图
    if ((await this.readLoginState(page)) === 'invalid') throw new Error('GPT_NOT_LOGGED_IN');
    const editor = page.locator(EDITOR).first();
    await this.waitEditor(page, editor);
    await sleep(1000);
    if (stopped()) throw new Error('已停止');
    if (fresh) await this.attachImages(page, task.refImagePaths);

    const prompt = message;
    const before = { asked: await page.locator(QUERY).count(), replies: await page.locator(REPLY).count() };
    let typed = false;
    for (let t = 0; t < 3 && !typed; t += 1) {
      await editor.click();
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.insertText(prompt);
      await sleep(600);
      typed = squash(await editor.innerText().catch(() => '')) === squash(prompt);
    }
    if (!typed) throw new Error('提示词没有完整填进输入框，这条没有发送');
    if (stopped()) throw new Error('已停止');

    const send = page.locator(SEND).locator('visible=true').last();
    await send.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    if (await send.isEnabled().catch(() => false)) await send.click();
    else await page.keyboard.press('Enter');
    const started = await page.waitForFunction(({ q, r, n }) => document.querySelectorAll(q).length > n.asked || document.querySelectorAll(r).length > n.replies, { q: QUERY, r: REPLY, n: before }, { timeout: 20000 }).then(() => true, () => false);
    if (!started) {
      if (stopped()) throw new Error('已停止');
      const still = squash(await editor.innerText().catch(() => '')) === squash(prompt);
      // 词还在输入框里 = 没发出去，可以重试；已经发出去的不重发，免得多扣额度
      throw still ? new Error('提示词没有发送出去') : noRetry('提示词已发送，但没等到 Gemini 开始回复');
    }
    this.log('info', `[${account.name}] 已确认开始生成，等待 Gemini 画图完成...`);

    const image = await this.waitForImage(page, stopped, before.replies);
    this.log('info', `[${account.name}] Gemini 已出图，正在保存原图...`);
    const buf = await this.fetchImage(page, context, image);
    if (!buf) throw noRetry('Gemini 已经出图，但没能下载下来（可在 Gemini 网页的历史对话里手动保存）');
    await fs.promises.writeFile(targetFile, buf);
    const size = readImageSize(buf);
    if (size) this.log('info', `[${account.name}] ${task.seq} 图片尺寸 ${size.w}x${size.h}`);
  }

  /** 等图出来；如果 Gemini 只回了文字，就把它说的话带回来 */
  async waitForImage(page, stopped, oldReplies = 0) {
    const start = Date.now();
    let textOnlySince = 0;
    let lastSrc = '';
    while (Date.now() - start < 240000) {
      if (stopped()) throw new Error('已停止');
      await sleep(2000);
      const st = await page.evaluate(({ stopSel, replySel, old }) => {
        const replies = document.querySelectorAll(replySel);
        const last = replies.length > old ? replies[replies.length - 1] : null; // 新回复还没出现时，不能把上一张图当成这一张
        if (!last) return { text: '', img: null, busy: true };
        const imgs = [...last.querySelectorAll('img')].filter((im) => im.complete && im.naturalWidth >= 380 && im.naturalHeight >= 380);
        const im = imgs[imgs.length - 1];
        const visible = (el) => !!el && el.getClientRects().length > 0;
        const waiting = [...last.querySelectorAll('[role="progressbar"], mat-progress-spinner, generated-image')].some(visible);
        const body = last.querySelector('message-content') || last;
        return {
          text: (body.innerText || '').trim(),
          img: im ? { src: im.currentSrc || im.src, w: im.naturalWidth, h: im.naturalHeight } : null,
          busy: waiting || [...document.querySelectorAll(stopSel)].some(visible)
        };
      }, { stopSel: STOP, replySel: REPLY, old: oldReplies }).catch(() => null);
      if (!st) continue;
      // 连续两次看到同一张才算画完，免得存到还在变清晰的预览图
      const settled = st.img && st.img.src === lastSrc;
      lastSrc = st.img ? st.img.src : '';
      if (settled && !st.busy) return st.img;
      if (st.img && Date.now() - start > 60000) return st.img;
      if (st.img || st.busy || !st.text) { textOnlySince = 0; continue; }
      if (LIMIT_RE.test(st.text)) throw limitError(st.text);
      if (!textOnlySince) textOnlySince = Date.now();
      if (Date.now() - textOnlySince > 12000) throw this.wordRefused(st.text);
    }
    throw noRetry('等待 Gemini 出图超时');
  }

  async fetchImage(page, context, image) {
    // 网页的下载键偶尔点了没反应，再点一次通常就好；都不行才存网页上的压缩图
    for (let i = 0; i < 3; i += 1) {
      try {
        const reply = page.locator(REPLY).last();
        await reply.locator('img').last().hover({ force: true, timeout: 5000 }).catch(() => {});
        let btn = reply.locator(DOWNLOAD).last();
        const more = reply.locator('[data-test-id="image-overflow-menu-button"]').last();
        await btn.or(more).last().waitFor({ state: 'attached', timeout: 4000 });
        if ((await btn.count()) === 0) {
          // 新版网页：下载收在图片右上角的「更多选项」里
          await more.click({ force: true, timeout: 5000 });
          btn = page.locator('[role="menuitem"]').filter({ hasText: /下载|download/i }).locator('visible=true').first();
          await btn.waitFor({ state: 'visible', timeout: 5000 });
        }
        const [dl] = await Promise.all([
          page.waitForEvent('download', { timeout: i === 0 ? 8000 : 20000 }),
          btn.click({ force: true, timeout: 8000 })
        ]);
        const buf = fs.readFileSync(await dl.path());
        if (isImage(buf)) return buf;
      } catch {
        await page.keyboard.press('Escape').catch(() => {}); // 关掉可能还开着的菜单
        await sleep(800);
      }
    }
    this.log('warn', '没能点到 Gemini 的下载按钮，改存网页上的图');
    if (/^https:/.test(image.src)) {
      for (const url of new Set([originalUrl(image.src), image.src])) {
        try {
          const res = await context.request.get(url, { timeout: 60000 });
          const buf = res.ok() ? await res.body() : null;
          if (isImage(buf)) return buf;
        } catch {}
      }
      return null;
    }
    const b64 = await page.evaluate(async (src) => {
      const blob = await (await fetch(src)).blob();
      return new Promise((ok) => { const r = new FileReader(); r.onloadend = () => ok(String(r.result || '').split(',')[1] || ''); r.readAsDataURL(blob); });
    }, image.src).catch(() => '');
    const buf = Buffer.from(b64 || '', 'base64');
    return isImage(buf) ? buf : null;
  }
}

for (const name of ['_launchPersistentRaw', 'cleanupStaleProfileLock', 'rememberUserFocus', 'restoreUserFocus']) {
  GeminiAutomationManager.prototype[name] = FlowAutomationManager.prototype[name];
}

module.exports = { GeminiAutomationManager, originalUrl, LIMIT_RE };
