// 云端 AI 控制（例如 Meta Muse）：在本机开一个单独的接口，再用 cloudflared 临时通道让外网能访问。
// 和本机 AI 用的接口分开，口令也分开；每次打开都换新网址和新口令，Toki 重启后默认是关的。
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { TOOLS } = require('./mcpTools');

const MAX_BODY = 2 * 1024 * 1024;
const READY_TIMEOUT = 60000;
const INSTRUCTIONS = '你在云端，通过网络控制用户电脑上的 Toki。出图会消耗用户的账号额度：每次出图前先告诉用户要出几张，用户同意后再开始。出图是异步的，用 toki_get_job 查看进度。图片保存在用户电脑上，你看不到。';

// 云端看不到本机文件，所以去掉垫图参数；停止时必须写明停哪个任务
const CLOUD_TOOLS = structuredClone(TOOLS).map((t) => {
  delete t.inputSchema.properties.ref_images;
  t.description = t.description.replace('和图片路径', '').replace('和已保存的图片路径', '');
  if (t.name === 'toki_list_accounts') t.description = '列出 Flow、Gemini 和 GPT 账号的状态（可用/冷却/失效）和已出图数量，不含账号名字。';
  if (t.name === 'toki_stop') {
    t.description = '停止你自己下的某一次出图：还没开始的取消，正在出的出完为止。已经出好的图不受影响。';
    t.inputSchema = { type: 'object', properties: { job_id: t.inputSchema.properties.job_id }, required: ['job_id'] };
  }
  return t;
});

/** 去掉文字里的本机路径，免得把用户名、文件夹名带出去 */
function hidePaths(text) {
  return String(text).replace(/(?:file:\/+)?[A-Za-z]:[\\/][^\r\n"'，。；）)]*|\\\\[^\r\n"'，。；）)]+|\/(?:Users|home|Volumes|private|var|tmp)\/[^\r\n"'，。；）)]*/g, '[本机路径]');
}

/** 云端能看到的结果：没有图片路径、输出目录和账号备注名 */
function cleanResult(cmd, result) {
  const r = structuredClone(result);
  if (cmd === 'status') delete r.output_dir;
  if (cmd === 'list_accounts') for (const k of Object.keys(r)) r[k].forEach((a, i) => { a.name = `${k} ${i + 1}`; });
  if (cmd === 'get_job') r.tasks.forEach((t) => {
    delete t.file;
    if (t.error) t.error = hidePaths(t.error);
  });
  return r;
}

/** 给云端用的指令执行器：只能查和停云端自己下的任务 */
function createCloudRunner(run) {
  const jobs = new Set();
  return async (cmd, args) => {
    try {
      const a = { ...args };
      if (a.ref_images && a.ref_images.length) throw new Error('云端不能用垫图');
      delete a.ref_images;
      for (const k of ['folder', 'group_name']) if (a[k]) a[k] = String(a[k]).replace(/^[.\s]+/, '');
      if (cmd === 'get_job' || cmd === 'stop') {
        if (!jobs.has(String(a.job_id || ''))) throw new Error('找不到这个 job_id，只能操作你自己下的任务');
        delete a.target;
      }
      const result = await run(cmd, a);
      if (result && result.job_id) jobs.add(String(result.job_id));
      return cleanResult(cmd, result);
    } catch (e) {
      throw new Error(hidePaths(e.message));
    }
  };
}

/** 找 cloudflared：先看 Toki 数据目录，再看常见的安装位置 */
function findCloudflared(dataDir) {
  const env = process.env;
  const list = process.platform === 'win32'
    ? [
      path.join(dataDir, 'cloudflared.exe'),
      env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'cloudflared', 'cloudflared.exe'),
      env.ProgramFiles && path.join(env.ProgramFiles, 'cloudflared', 'cloudflared.exe'),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe')
    ]
    : [path.join(dataDir, 'cloudflared'), '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'];
  return list.find((p) => p && fs.existsSync(p)) || '';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function send(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(obj === undefined ? undefined : JSON.stringify(obj));
}

/** handle(msg) 处理一条 MCP 消息；onChange() 在状态变化时通知界面 */
function createCloudBridge({ dataDir, handle, onChange = () => {} }) {
  let cur = null; // { server, child, token, url, status }
  let lastError = '';

  async function onRequest(session, req, res) {
    // 先核对口令，再读内容；口令不对的人什么都看不到
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (cur !== session || !safeEqual(auth, session.token)) return send(res, 401, { error: 'unauthorized' });
    if (req.url.split('?')[0] !== '/mcp') return send(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json only' });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return send(res, 413, { error: 'too large' });
      chunks.push(c);
    }
    let msg;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (cur !== session) return send(res, 401, { error: 'unauthorized' }); // 读内容的时候用户关掉了
    const reply = await handle(msg);
    send(res, reply ? 200 : 202, reply || undefined);
  }

  function close(session, error = '') {
    if (cur !== session) return;
    cur = null;
    lastError = error;
    clearTimeout(session.timer);
    try { if (session.child) session.child.kill(); } catch {}
    try { session.server.close(); session.server.closeAllConnections(); } catch {}
    onChange();
  }

  function start() {
    if (cur) return;
    lastError = '';
    const exe = findCloudflared(dataDir);
    if (!exe) {
      lastError = '还没安装 cloudflared（Cloudflare 的连接程序）';
      return onChange();
    }
    const session = { token: crypto.randomBytes(32).toString('hex'), url: '', status: 'starting', child: null };
    session.server = http.createServer((req, res) => onRequest(session, req, res).catch(() => send(res, 500, { error: 'server error' })));
    session.server.on('error', (e) => close(session, `接口启动失败：${e.message}`));
    session.timer = setTimeout(() => close(session, '连不上 Cloudflare，请检查网络后再打开'), READY_TIMEOUT);
    cur = session;
    session.server.listen(0, '127.0.0.1', () => {
      if (cur !== session) return;
      // 用一个空配置，免得用到电脑上别的 cloudflared 设置
      const conf = path.join(dataDir, 'cloudflared-empty.yml');
      try { fs.writeFileSync(conf, '{}\n'); } catch (e) { return close(session, `写不了文件：${e.message}`); }
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TUNNEL_/i.test(k)));
      session.child = spawn(exe, ['tunnel', '--config', conf, '--no-autoupdate', '--url', `http://127.0.0.1:${session.server.address().port}`], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env });
      let tail = '';
      session.child.stderr.on('data', (d) => {
        if (session.status === 'ready') return;
        tail = (tail + d).slice(-20000);
        const m = [...tail.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/g)].find((x) => x[1] !== 'api');
        if (m) session.url = `${m[0]}/mcp`;
        if (cur === session && session.url && /Registered tunnel connection/i.test(tail)) {
          session.status = 'ready';
          clearTimeout(session.timer);
          onChange();
        }
      });
      session.child.on('error', (e) => close(session, `cloudflared 打不开：${e.message}`));
      session.child.on('exit', () => close(session, session.status === 'ready' ? '通道断开了，重新打开后要把新的话再发给云端 AI' : '连不上 Cloudflare，请检查网络后再打开'));
    });
    onChange();
  }

  function info() {
    const ready = cur && cur.status === 'ready';
    return {
      status: cur ? cur.status : 'off',
      installed: Boolean(findCloudflared(dataDir)),
      error: lastError,
      message: ready ? connectMessage(cur.url, cur.token) : ''
    };
  }

  return { start, stop: () => { lastError = ''; if (cur) close(cur); else onChange(); }, info };
}

function connectMessage(url, token) {
  return `请帮我建一个自定义连接器，名字叫 Toki。如果以前建过，就把旧的网址和口令换成下面的。

类型：MCP 服务器（Streamable HTTP）
网址：${url}
请求头：Authorization: Bearer ${token}

要求：
1. 口令要保密，存进密钥里，不要写在回复、网页或公开的文件里。
2. 连好后只调用一次 toki_status 确认能用，不要出图。
3. 出图会消耗我的账号额度。以后每次出图前，先告诉我要出几张，我同意了再开始。
4. 出图比较慢，用 toki_get_job 查进度，每次至少隔 30 秒。`;
}

module.exports = { createCloudBridge, createCloudRunner, hidePaths, CLOUD_TOOLS, INSTRUCTIONS };
