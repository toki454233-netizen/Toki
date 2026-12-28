// 登录窗口里帮用户填好邮箱和密码，下一步、验证码都由用户自己点。
// 只在谷歌和 OpenAI 自己的登录网址里填，每个网址只填一次，不点任何按钮。
const HOSTS = {
  flow: ['accounts.google.com'],
  gemini: ['accounts.google.com'],
  gpt: ['auth.openai.com', 'chatgpt.com', 'accounts.google.com']
};
const FIELDS = {
  email: 'input[type="email"], input[name="username"], input[autocomplete="username"]',
  password: 'input[type="password"]:not([name="hiddenPassword"]):not([aria-hidden="true"])'
};
const watching = new WeakSet();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fillLogin(context, engine, { email, getPassword }, hosts = HOSTS[engine]) {
  if (!context || !email || watching.has(context)) return;
  watching.add(context);
  let open = true;
  context.on('close', () => { open = false; });
  const done = new Set();
  while (open) {
    for (const page of context.pages()) {
      for (const [kind, selector] of Object.entries(FIELDS)) {
        try {
          const box = await page.locator(selector).locator('visible=true').first().elementHandle({ timeout: 300 });
          // 从输入框所在的网页里读网址，页面中途跳走时下面的填写会直接失败，不会填错地方
          const at = await box.evaluate((el) => ({ protocol: location.protocol, host: location.host, value: el.value }));
          const key = `${at.host}|${kind}`;
          if (at.protocol !== 'https:' || !hosts.includes(at.host) || done.has(key)) continue;
          done.add(key);
          const value = kind === 'email' ? email : getPassword();
          if (value && !at.value) await box.fill(value, { timeout: 2000 });
        } catch {} // 没有这个输入框，或者页面正在跳转
      }
    }
    await sleep(700);
  }
}

module.exports = { fillLogin };
