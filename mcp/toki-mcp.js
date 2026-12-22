#!/usr/bin/env node
// Toki 的 MCP 传话程序（Node.js 版）。也可以用同目录的 toki-mcp.ps1（Windows 自带 PowerShell，不需要 Node.js）。
// 作用：AI 软件通过 stdin/stdout 说 MCP 协议，这里把每条消息带上口令转给本机正在运行的 Toki（127.0.0.1）。
// Toki 没开时：握手照常完成，工具列表用上次缓存的，调用工具会提示「请先打开 Toki」。
// 不依赖任何第三方包。
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');

const SERVER_INFO = { name: 'toki', title: 'Toki 批量出图', version: '1.1.1' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-11-25', '2025-03-26', '2024-11-05'];
const NOT_RUNNING = '连不上 Toki：请先打开 Toki，并在「设置 → AI 软件控制」里打开「允许 AI 软件控制 Toki」。';

function dataDirs() {
  const list = [];
  if (process.env.TOKI_DATA_DIR) list.push(process.env.TOKI_DATA_DIR);
  list.push(path.join(__dirname, '..', 'data')); // 开发版：项目里的 data
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  list.push(path.join(appData, 'Toki', 'data')); // Windows 安装版
  list.push(path.join(os.homedir(), 'Library', 'Application Support', 'Toki', 'data')); // Mac 安装版
  return list;
}

function newestFile(name) {
  let best = null;
  for (const d of dataDirs()) {
    const f = path.join(d, name);
    try {
      const st = fs.statSync(f);
      if (!best || st.mtimeMs > best.mtime) best = { file: f, mtime: st.mtimeMs };
    } catch {}
  }
  return best && best.file;
}

function readJson(name) {
  const f = newestFile(name);
  if (!f) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function forward(line) {
  const info = readJson('mcp.json');
  if (!info || !info.port || !info.token) return Promise.reject(new Error('NO_TOKI'));
  return new Promise((resolve, reject) => {
    const body = Buffer.from(line, 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port: info.port,
      path: '/mcp',
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, Authorization: `Bearer ${info.token}` },
      timeout: 120000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode === 204) return resolve(null);
        if (res.statusCode === 401) return reject(new Error('NO_TOKI'));
        resolve(Buffer.concat(chunks).toString('utf8').trim() || null);
      });
    });
    req.on('timeout', () => req.destroy(new Error('等待 Toki 超时')));
    req.on('error', (e) => reject(/ECONNREFUSED|ECONNRESET/.test(e.message) ? new Error('NO_TOKI') : e));
    req.end(body);
  });
}

function send(obj) {
  process.stdout.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n');
}

async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const id = msg && msg.id;
  const isRequest = id !== undefined && id !== null;
  // 握手在本地完成：Toki 没开也能连上
  if (msg && msg.method === 'initialize') {
    const asked = msg.params && msg.params.protocolVersion;
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO } });
  }
  try {
    const out = await forward(line);
    if (out && isRequest) send(out);
  } catch (e) {
    if (!isRequest) return;
    if (msg.method === 'tools/list') {
      let cache = readJson('mcp-tools.json');
      if (!cache) { try { cache = JSON.parse(fs.readFileSync(path.join(__dirname, 'mcp-tools.json'), 'utf8')); } catch {} }
      return send({ jsonrpc: '2.0', id, result: { tools: (cache && cache.tools) || [] } });
    }
    if (msg.method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (msg.method === 'tools/call') return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message === 'NO_TOKI' ? NOT_RUNNING : `Toki 执行失败：${e.message}` }] } });
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message === 'NO_TOKI' ? NOT_RUNNING : e.message } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handleLine(line).catch(() => {});
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 200));
