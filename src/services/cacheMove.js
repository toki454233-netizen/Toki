// 更换浏览器登录与缓存目录：把账号的登录状态一起搬过去。
// 顺序：复制到临时名 → 核对 → 换成正式名 → 保存设置 → 删旧的。保存设置之前出任何错都会还原，原目录不动。
const fs = require('fs');
const path = require('path');

const KINDS = ['profiles', 'gpt_profiles', 'gemini_profiles', 'arena_profiles'];

// 网页缓存，不含登录状态，搬的时候跳过；「清理缓存」也用这份清单
const JUNK_SUBDIRS = [
  'Crashpad',
  'BrowserMetrics',
  'GrShaderCache',
  'ShaderCache',
  'GraphiteDawnCache',
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  path.join('Default', 'DawnCache'),
  path.join('Default', 'DawnGraphiteCache'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'Service Worker', 'CacheStorage')
];
// 浏览器运行时的锁文件，不能带到新位置
const LOCK_NAMES = new Set(['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']);

const norm = (p) => {
  const r = path.resolve(p);
  return process.platform === 'linux' ? r : r.toLowerCase();
};
const isInside = (child, parent) => {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const isSafeId = (id) => typeof id === 'string' && /^[\w.-]+$/.test(id) && !/^\.+$/.test(id);

/** 检查新位置能不能用，返回最终目录；不能用就抛出给用户看的原因 */
function resolveTarget(dir, { currentBase, defaultBase, forbidden = [] }) {
  if (!dir) return path.resolve(defaultBase);
  if (typeof dir !== 'string' || dir.includes('\0') || !path.isAbsolute(dir)) throw new Error('文件夹路径不正确');
  if (/^[\\/]{2}/.test(dir)) throw new Error('不能选网络共享文件夹，请选本机硬盘');
  let target = path.resolve(dir);
  if (target === path.parse(target).root) target = path.join(target, 'Toki缓存'); // 选了整个盘就放进单独的文件夹
  if (norm(target) === norm(defaultBase)) return path.resolve(defaultBase);
  for (const f of forbidden) {
    if (f.dir && isInside(target, f.dir)) throw new Error(f.reason);
  }
  for (const base of [currentBase, defaultBase]) {
    for (const k of KINDS) {
      if (isInside(target, path.join(base, k))) throw new Error('不能选账号缓存里面的文件夹，请换一个');
    }
  }
  return target;
}

function isProfileInUse(dir) {
  if (process.platform !== 'win32') return false;
  try {
    fs.closeSync(fs.openSync(path.join(dir, 'lockfile'), 'r+'));
    return false;
  } catch (e) {
    return e.code !== 'ENOENT';
  }
}

async function listFiles(root) {
  const skip = new Set(JUNK_SUBDIRS.map((s) => norm(path.join(root, s))));
  const files = [];
  const walk = async (dir) => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (LOCK_NAMES.has(e.name) || skip.has(norm(full)) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) files.push({ rel: path.relative(root, full), size: (await fs.promises.stat(full)).size });
    }
  };
  await walk(root);
  return files;
}

/**
 * @param {{from:string,to:string,ids:{profiles:string[],gpt_profiles:string[],gemini_profiles:string[],arena_profiles:string[]},commit:()=>void}} opts
 * commit：保存新位置到设置
 */
async function moveProfiles({ from, to, ids, commit }) {
  const stamp = `${process.pid}-${Date.now()}`;
  const jobs = [];
  for (const kind of KINDS) {
    for (const id of new Set(ids[kind] || [])) {
      if (!isSafeId(id)) continue;
      const src = path.join(from, kind, id);
      if (!fs.existsSync(src)) continue;
      if (isProfileInUse(src)) throw new Error('有账号的浏览器还开着，请先关掉再换位置');
      const root = path.join(to, kind);
      jobs.push({ src, dest: path.join(root, id), temp: path.join(root, `.moving-${stamp}-${id}`), old: path.join(root, `.old-${stamp}-${id}`) });
    }
  }

  // 新位置必须能写
  for (const kind of KINDS) await fs.promises.mkdir(path.join(to, kind), { recursive: true });
  const probe = path.join(to, `.toki-write-${stamp}`);
  await fs.promises.writeFile(probe, 'ok');
  await fs.promises.rm(probe, { force: true });

  let total = 0;
  for (const j of jobs) {
    j.files = await listFiles(j.src);
    total += j.files.reduce((n, f) => n + f.size, 0);
  }
  const disk = await fs.promises.statfs(to).catch(() => null);
  if (disk && disk.bavail * disk.bsize < total + 200 * 1024 * 1024) {
    throw new Error(`新位置空间不够，至少要 ${Math.ceil(total / 1048576) + 200} MB`);
  }

  const rm = (p) => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  const rename = async (a, b) => {
    for (let i = 0; ; i++) {
      try { return await fs.promises.rename(a, b); } catch (e) {
        if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; // 杀毒软件偶尔会短暂占住新文件
        await new Promise((r) => setTimeout(r, 200 * (i + 1)));
      }
    }
  };
  try {
    for (const j of jobs) {
      await fs.promises.mkdir(j.temp, { recursive: true });
      for (const f of j.files) {
        const out = path.join(j.temp, f.rel);
        await fs.promises.mkdir(path.dirname(out), { recursive: true });
        await fs.promises.copyFile(path.join(j.src, f.rel), out);
        if ((await fs.promises.stat(out)).size !== f.size) throw new Error(`文件没有复制完整：${f.rel}`);
      }
    }
    for (const j of jobs) {
      if (fs.existsSync(j.dest)) { await rename(j.dest, j.old); j.hasOld = true; }
      await rename(j.temp, j.dest);
      j.placed = true;
    }
    await commit();
  } catch (e) {
    for (const j of jobs) {
      await rm(j.temp).catch(() => {});
      if (j.placed) await rm(j.dest).catch(() => {});
      if (j.hasOld) await rename(j.old, j.dest).catch(() => {});
    }
    throw e;
  }

  // 已经切换成功，删旧的失败也不影响使用
  let leftover = 0;
  for (const j of jobs) {
    if (j.hasOld) await rm(j.old).catch(() => { leftover++; });
    await rm(j.src).catch(() => { leftover++; });
  }
  return { moved: jobs.length, bytes: total, leftover };
}

module.exports = { resolveTarget, moveProfiles, isInside, JUNK_SUBDIRS };
