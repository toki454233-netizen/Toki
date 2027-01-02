// Arena（arena.ai）账号池：只管账号和登录资料，还不能出图。
// 登录窗口就是普通的 Chrome，由用户自己登录，Toki 不控制、不读取网页；
// 有没有登录上，等窗口关掉后只看本机存下的 Cookie，不访问 Arena。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { GptAutomationManager, sleep } = require('./gptRunner');
const { openProfile, pickCookies, hasLogin } = require('./accountExport');

const ARENA_URL = 'https://arena.ai/image/direct';
const NOT_READY = 'Arena 出图还没做好，现在只能管理账号';

function findBrowser() {
  const list = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
    : [['Google', 'Chrome', 'Application', 'chrome.exe'], ['Microsoft', 'Edge', 'Application', 'msedge.exe']].flatMap((p) =>
      [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map((root) => path.join(root, ...p)));
  return list.find((f) => fs.existsSync(f));
}

class ArenaAccountManager extends GptAutomationManager {
  constructor(opts) {
    super(opts);
    this.siteName = 'Arena';
    this.siteTag = 'Arena';
    this.engine = 'arena';
    this.siteUrl = ARENA_URL;
  }

  async startBatch() { throw new Error(NOT_READY); }
  appendTasks() { throw new Error(NOT_READY); }
  async stopBatch() {}

  browserArgs(account) {
    const proxy = String(account.proxy || '').trim();
    return [
      `--user-data-dir=${this.getProfilePath(account.id)}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode', // 窗口关掉就真的退出，不留在后台
      ...(proxy ? [`--proxy-server=${proxy}`] : []),
      this.siteUrl
    ];
  }

  // 只导入 Arena 自己的 Cookie；其他网站的、过人机验证留下的都不要
  async applyCookiesIfNeeded(context, account) {
    let cookies = [];
    try { cookies = JSON.parse(account.cookiesJson || '[]'); } catch {}
    const own = new Set(pickCookies('arena', cookies).map((c) => `${c.name}|${c.domain}`));
    cookies = (Array.isArray(cookies) ? cookies : []).filter((c) => c && own.has(`${c.name}|${c.domain}`));
    if (cookies.length) await super.applyCookiesIfNeeded(context, { ...account, cookiesJson: JSON.stringify(cookies) });
  }

  /** 在后台打开空白页读本机的 Cookie，不访问任何网站。@returns {'ok'|'invalid'|'unknown'} */
  async localState(account) {
    if (this.loginContexts.has(account.id)) return 'unknown';
    const dir = this.getProfilePath(account.id);
    if (!account.cookiesJson && !fs.existsSync(path.join(dir, 'Default'))) return 'invalid'; // 从没登录过
    let context;
    try {
      context = await openProfile('arena', dir);
      this.activeContexts.add(context);
      await this.applyCookiesIfNeeded(context, account);
      return hasLogin('arena', pickCookies('arena', await context.cookies())) ? 'ok' : 'invalid';
    } catch {
      return 'unknown'; // 多半是这个账号的窗口还开着
    } finally {
      if (context) {
        await context.close().catch(() => {});
        this.activeContexts.delete(context);
      }
    }
  }

  async openLoginWindow(account) {
    const exe = findBrowser();
    if (!exe) throw new Error('没找到谷歌 Chrome，请先安装');
    const already = this.loginContexts.has(account.id);
    if (!already && account.cookiesJson) await this.localState(account); // 先把导入的 Cookie 放进去
    const child = spawn(exe, this.browserArgs(account), { stdio: 'ignore', detached: true });
    const exited = new Promise((ok) => child.once('exit', ok));
    await new Promise((ok, fail) => { child.once('spawn', ok); child.once('error', () => fail(new Error('Chrome 没能打开'))); });
    child.unref();
    if (already) return { ok: true }; // 窗口本来就开着，Chrome 会自己把它调到前面
    this.log('info', `已打开 Arena 账号 [${account.name}] 的登录窗口，请在里面自己登录，登录好关掉窗口`);
    this.loginContexts.set(account.id, { cookies: async () => { throw new Error('登录窗口还开着，请先关掉'); } });
    exited.then(() => this.afterLogin(account)).catch((e) => this.log('warn', `Arena 账号 [${account.name}] 检查登录时出错：${e.message}`));
    return { ok: true };
  }

  async afterLogin(account) {
    this.loginContexts.delete(account.id);
    await sleep(500); // 等 Chrome 把 Cookie 写完、放开文件
    let state = await this.localState(account);
    if (state === 'unknown') {
      await sleep(2000);
      state = await this.localState(account);
    }
    if (state === 'ok') this.log('success', `Arena 账号 [${account.name}] 登录成功，已保存`);
    else if (state === 'invalid') this.log('warn', `Arena 账号 [${account.name}] 还没登录上，请再点一次「登录」`);
    else this.log('warn', `Arena 账号 [${account.name}] 的窗口好像还开着，关掉后点「检测状态」`);
    if (state !== 'unknown') this.onStateChange({ type: 'arena-login-state', accountId: account.id, ok: state === 'ok' });
    this.onStateChange({ type: 'arena-login-closed', accountId: account.id });
  }

  async checkPool(accounts) {
    this.log('info', `开始检测 Arena 号池（共 ${accounts.length} 个账号，只看本机存的登录资料）...`);
    const results = [];
    for (const acc of accounts) {
      const status = await this.localState(acc);
      if (status === 'ok') this.log('success', `[检测] ${acc.name} -> ✅ 有登录资料`);
      else if (status === 'invalid') this.log('warn', `[检测] ${acc.name} -> ❌ 未登录`);
      else this.log('warn', `[检测] ${acc.name} -> ⚠️ 窗口还开着，先关掉再检测`);
      if (status !== 'unknown') results.push({ id: acc.id, status });
    }
    this.log('info', 'Arena 号池检测完成！');
    return results;
  }
}

module.exports = { ArenaAccountManager, findBrowser };
