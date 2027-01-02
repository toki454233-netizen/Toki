// 导出账号：从每个账号自己的浏览器目录里读出登录 Cookie，存成「批量导入 → Cookie 导入」能直接读回来的表格。
// 一行一个账号，用 Tab 分隔：备注、类型、冷却小时数、Cookie JSON、账号编号。
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const SITES = {
  flow: { label: 'Flow', keep: /(^|\.)(google\.[a-z.]+|labs\.google)$/, need: ['SID', '__Secure-1PSID'] },
  gemini: { label: 'Gemini', keep: /(^|\.)google\.[a-z.]+$/, need: ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'] },
  gpt: { label: 'GPT', keep: /(^|\.)(chatgpt|openai)\.com$/, need: ['__Secure-next-auth.session-token'] },
  // 过人机验证留下的 Cookie（cf_ 开头）只对原来那个浏览器有效，不导出也不导入
  arena: { label: 'Arena', keep: /(^|\.)(lm)?arena\.ai$/, drop: /^_*cf/, find: arenaLogin }
};
// Arena 没公开登录 Cookie 叫什么，按特征认：名字带 auth 或 session、内容够长，而且不是没登录时给的访客身份
function arenaLogin(cookies) {
  const list = cookies.filter((c) => c && /auth|session/i.test(c.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const text = list.map((c) => String(c.value || '')).join('');
  if (text.length < 100) return '';
  const plain = Buffer.from(text.replace(/^base64-/, ''), 'base64').toString('utf8');
  if (/"is_anonymous"\s*:\s*true/.test(plain)) return '';
  const user = plain.match(/"user"\s*:\s*\{\s*"id"\s*:\s*"([\w-]{8,})"/);
  return user ? user[1] : text;
}

const FIELDS = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey'];

function pickCookies(engine, cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && c.name && SITES[engine].keep.test(String(c.domain || '').replace(/^\./, '')) && !(SITES[engine].drop && SITES[engine].drop.test(c.name)))
    .map((c) => Object.fromEntries(FIELDS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]])));
}

// ChatGPT 的登录 Cookie 太长时会拆成 .0、.1 两段
function hasLogin(engine, cookies) {
  if (SITES[engine].find) return Boolean(SITES[engine].find(pickCookies(engine, cookies)));
  const names = new Set(cookies.filter((c) => c.value).map((c) => c.name.replace(/\.\d+$/, '')));
  return SITES[engine].need.every((n) => names.has(n));
}

// 登录凭证的内容，用来认出同一个号重复导入
function loginMark(engine, cookies) {
  if (!Array.isArray(cookies)) return '';
  if (SITES[engine].find) return SITES[engine].find(pickCookies(engine, cookies));
  const main = SITES[engine].need[0];
  return cookies.filter((c) => c && c.value && (c.name === main || c.name.startsWith(`${main}.`))).map((c) => `${c.name}=${c.value}`).sort().join(';');
}

// 只在后台打开空白页读写 Cookie，不访问任何网站，不弹窗口
async function openProfile(engine, userDataDir) {
  const quiet = ['--disable-background-networking', '--disable-sync', '--no-first-run', '--no-default-browser-check'];
  // 读取方式要和出图时的启动方式一致，否则 Mac 上解不开 Cookie
  const options = engine === 'gpt'
    ? { headless: true, args: quiet }
    : { headless: true, ignoreDefaultArgs: true, args: [`--user-data-dir=${userDataDir}`, '--remote-debugging-pipe', '--headless=new', ...quiet, 'about:blank'] };
  try {
    return await chromium.launchPersistentContext(userDataDir, { ...options, channel: 'chrome', timeout: 30000 });
  } catch {
    return await chromium.launchPersistentContext(userDataDir, { ...options, channel: 'msedge', timeout: 30000 });
  }
}

async function readProfileCookies(engine, userDataDir) {
  if (!fs.existsSync(path.join(userDataDir, 'Default'))) return [];
  const context = await openProfile(engine, userDataDir);
  try {
    return await context.cookies();
  } finally {
    await context.close().catch(() => {});
  }
}

async function collectAccounts({ engine, accounts, manager, onProgress = () => {} }) {
  const rows = new Array(accounts.length);
  const noLogin = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < accounts.length) {
      const i = next++;
      const acc = accounts[i];
      let cookies = [];
      try {
        const open = manager.loginContexts.get(acc.id); // 登录窗口开着就直接从窗口里读
        cookies = pickCookies(engine, open ? await open.cookies() : await readProfileCookies(engine, path.join(manager.profilesDir, acc.id)));
      } catch (e) {
        manager.log('warn', `读取账号 [${acc.name}] 的登录资料失败：${String(e.message || e).split('\n')[0]}`);
      }
      if (!hasLogin(engine, cookies)) {
        // 刚导入、还没用过的账号，登录资料还在配置里
        try {
          const saved = pickCookies(engine, JSON.parse(acc.cookiesJson || '[]'));
          const raw = JSON.parse(acc.cookiesJson || '[]');
          if (hasLogin(engine, saved)) cookies = raw;
        } catch {}
      }
      if (!hasLogin(engine, cookies)) noLogin.push(acc.name);
      rows[i] = [String(acc.name).replace(/[\t\r\n]/g, ' ').trim(), SITES[engine].label, Number(acc.cooldownHours) || 24, cookies.length ? JSON.stringify(cookies) : '', acc.id].join('\t');
      onProgress(++done, accounts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, accounts.length) }, worker));
  return { text: rows.join('\r\n') + '\r\n', noLogin };
}

// 导入时认出 Toki 自己导出的账号编号，用来跳过已经在号池里的
function readExportId(parts) {
  const id = (parts[4] || '').trim();
  return /^(acc|gpt|gemini|arena)_[\d_]+$/.test(id) ? id : '';
}

module.exports = { collectAccounts, readExportId, hasLogin, loginMark, openProfile, pickCookies };
