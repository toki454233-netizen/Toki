// 配置文件读写：账号名单都在里面，任何情况下都不能被空白配置盖掉。
// 写：先写临时文件并落盘，再整体替换，断电或强制关闭也不会留下半截文件。
// 备份：config.json.bak 是上一次能读出来的配置；账号变少时另存一份 config.backup-时间.json，保留最近 10 份。
const fs = require('fs');
const path = require('path');

const KEEP_SNAPSHOTS = 10;
const SNAPSHOT_RE = /^config\.backup-\d+\.json$/;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 杀毒、同步软件可能会短暂占用文件，稍等再试
function retry(fn) {
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (e) {
      if (i >= 8 || !['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      sleep(40 * (i + 1));
    }
  }
}

function parseFile(file) {
  const obj = JSON.parse(retry(() => fs.readFileSync(file, 'utf-8')).replace(/^\uFEFF/, ''));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('内容不是配置');
  return obj;
}

function atomicWrite(file, text) {
  const tmp = `${file}.tmp`;
  const fd = retry(() => fs.openSync(tmp, 'w'));
  try {
    fs.writeFileSync(fd, text, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  retry(() => fs.renameSync(tmp, file));
}

function snapshots(file) {
  const dir = path.dirname(file);
  try {
    return fs.readdirSync(dir).filter((n) => SNAPSHOT_RE.test(n)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0])).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

function countAccounts(cfg) {
  return ['accounts', 'gptAccounts', 'geminiAccounts', 'arenaAccounts'].reduce((n, k) => n + (Array.isArray(cfg[k]) ? cfg[k].length : 0), 0);
}

// 返回配置；从没有过配置（全新安装）返回 null；有文件但全都读不出来就抛错
function read(file) {
  const bak = `${file}.bak`;
  const candidates = [file, bak, ...snapshots(file)].filter((f) => fs.existsSync(f));
  if (!candidates.length) return null;
  let firstError = null;
  for (const f of candidates) {
    let cfg;
    try {
      cfg = parseFile(f);
    } catch (e) {
      firstError = firstError || e;
      // 文件被占用不等于坏了：这时不能拿旧备份顶替
      if (f === file && e.code) throw new Error(`配置文件暂时读不了（${e.code}）`);
      continue;
    }
    if (f !== file) {
      if (fs.existsSync(file)) {
        try { fs.copyFileSync(file, `${file}.broken`); } catch {}
      }
      atomicWrite(file, JSON.stringify(cfg, null, 2));
    }
    return cfg;
  }
  throw new Error(`配置文件已损坏，也没有可用的备份（${firstError.message}）`);
}

function write(file, cfg) {
  const text = JSON.stringify(cfg, null, 2);
  let old = null;
  if (fs.existsSync(file)) {
    try { old = parseFile(file); } catch {}
  }
  if (old) {
    const oldText = JSON.stringify(old, null, 2);
    if (oldText === text) return;
    if (countAccounts(cfg) < countAccounts(old)) {
      atomicWrite(path.join(path.dirname(file), `config.backup-${Date.now()}.json`), oldText);
      for (const f of snapshots(file).slice(KEEP_SNAPSHOTS)) {
        try { fs.rmSync(f, { force: true }); } catch {}
      }
    }
    atomicWrite(`${file}.bak`, oldText);
  }
  atomicWrite(file, text);
}

// 下面是不占主线程的写法：规则和 write 一样，只是等硬盘的时候窗口照样能动。同一时间只能有一个在写
async function retryAsync(fn) {
  for (let i = 0; ; i += 1) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 8 || !['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
  }
}

async function atomicWriteAsync(file, text) {
  const tmp = `${file}.tmp`;
  const fh = await retryAsync(() => fs.promises.open(tmp, 'w'));
  try {
    await fh.writeFile(text, 'utf-8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await retryAsync(() => fs.promises.rename(tmp, file));
}

async function writeAsync(file, cfg) {
  const text = JSON.stringify(cfg, null, 2);
  let old = null;
  try {
    old = JSON.parse((await retryAsync(() => fs.promises.readFile(file, 'utf-8'))).replace(/^\uFEFF/, ''));
    if (!old || typeof old !== 'object' || Array.isArray(old)) old = null;
  } catch {}
  if (old) {
    const oldText = JSON.stringify(old, null, 2);
    if (oldText === text) return;
    if (countAccounts(cfg) < countAccounts(old)) {
      await atomicWriteAsync(path.join(path.dirname(file), `config.backup-${Date.now()}.json`), oldText);
      for (const f of snapshots(file).slice(KEEP_SNAPSHOTS)) await fs.promises.rm(f, { force: true }).catch(() => {});
    }
    await atomicWriteAsync(`${file}.bak`, oldText);
  }
  await atomicWriteAsync(file, text);
}

module.exports = { read, write, writeAsync };
