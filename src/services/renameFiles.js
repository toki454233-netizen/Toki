// 批量重命名：找图片、改名、撤销。改名分两步走（先换临时名再换正式名），互换名字也不会互相覆盖。
const fs = require('fs');
const path = require('path');

const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const MAX_FILES = 5000;
const MAX_DEPTH = 6;
const KEEP_UNDO = 5;

/**
 * roots 可以混着放很多文件夹和图片：文件夹改里面全部图片，图片只改选中的那几张。
 * folders 是可以改名的文件夹：只算最里面放图的那层，装着它们的大文件夹不动；isKept 判断为真的保留原名。
 */
function scan(roots, isKept = () => false) {
  const files = [];
  const seen = new Set();
  const seenFiles = new Set();
  let truncated = false;
  const add = (full) => {
    const key = full.toLowerCase();
    if (seenFiles.has(key)) return;
    if (files.length >= MAX_FILES) { truncated = true; return; }
    let mtime = 0;
    try { mtime = Math.round(fs.statSync(full).mtimeMs); } catch { return; }
    seenFiles.add(key);
    const dir = path.dirname(full);
    files.push({ name: path.basename(full), path: full, dir, folder: path.basename(dir), mtime });
  };
  // 返回 { has: 里面有没有图片, list: 可以改名的文件夹 }
  const none = { has: false, list: [] };
  const walk = (dir, depth) => {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key)) return none;
    seen.add(key);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return none; }
    let own = false;
    const kids = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && IMAGE_RE.test(e.name)) {
        own = true;
        add(full);
      } else if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
        if (depth < MAX_DEPTH) kids.push(walk(full, depth + 1));
        else truncated = true;
      }
    }
    const withImages = kids.filter((k) => k.has).flatMap((k) => k.list);
    if (withImages.length) return { has: true, list: withImages };
    const all = kids.flatMap((k) => k.list);
    return own || !all.length ? { has: own, list: [dir] } : { has: false, list: all };
  };
  const folderSet = new Map();
  const taken = {}; // 只选了部分图片时，同一文件夹里没选中的那些名字，不能撞上
  for (const r of Array.isArray(roots) ? roots : []) {
    if (!r || String(r).includes('\0')) continue;
    const p = path.resolve(String(r));
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, 0).list.forEach((d) => folderSet.set(d.toLowerCase(), d));
    else if (IMAGE_RE.test(p)) {
      add(p);
      taken[path.dirname(p)] = [];
    }
  }
  for (const dir of Object.keys(taken)) {
    try { taken[dir] = fs.readdirSync(dir).filter((n) => !seenFiles.has(path.join(dir, n).toLowerCase())); } catch {}
  }
  // picked：单独拖进来的图片（它所在的文件夹没有一起拖）
  files.forEach((f) => { f.picked = !seen.has(f.dir.toLowerCase()); });
  // 分几次拖进来的文件夹可能一个套着另一个，只留最里面的
  const paths = [...folderSet.values()];
  const parents = new Set();
  for (const p of paths) for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) parents.add(d.toLowerCase());
  const folders = paths.filter((p) => !parents.has(p.toLowerCase()) && path.dirname(p) !== p)
    .map((p) => ({ name: path.basename(p), path: p, dir: path.dirname(p), keep: Boolean(isKept(p)) }));
  const folderKeys = new Set(folders.filter((f) => !f.keep).map((f) => f.path.toLowerCase()));
  const folderTaken = {};
  for (const { dir } of folders) {
    if (folderTaken[dir]) continue;
    try { folderTaken[dir] = fs.readdirSync(dir).filter((n) => !folderKeys.has(path.join(dir, n).toLowerCase())); } catch { folderTaken[dir] = []; }
  }
  return { files, taken, folders, folderTaken, truncated };
}

function freeName(target, isDir) {
  if (!fs.existsSync(target)) return target;
  const p = isDir ? { dir: path.dirname(target), name: path.basename(target), ext: '' } : path.parse(target);
  let k = 1;
  while (fs.existsSync(path.join(p.dir, `${p.name}_${k}${p.ext}`))) k += 1;
  return path.join(p.dir, `${p.name}_${k}${p.ext}`);
}

/** items: [{ from, to }]，folders 为真时改的是文件夹；返回真正改成功的 moved、失败的 failed、说明 errors */
function moveAll(items, isForbidden = () => false, folders = false) {
  const moved = [];
  const failed = [];
  const errors = [];
  const temps = [];
  const stamp = `${Date.now()}_${process.pid}`;
  const fail = (it, msg, missing) => {
    errors.push(`${path.basename(String(it.from || ''))}：${msg}`);
    failed.push({ ...it, missing: Boolean(missing) });
  };
  items.forEach((it, idx) => {
    if (!it || typeof it.from !== 'string' || typeof it.to !== 'string' || (it.from + it.to).includes('\0')) {
      errors.push('文件路径不对');
      return;
    }
    const from = path.resolve(it.from);
    const to = path.resolve(it.to);
    if (from === to) return;
    if (!folders && (!IMAGE_RE.test(from) || !IMAGE_RE.test(to))) return fail(it, '只能改图片文件');
    if (path.dirname(from) !== path.dirname(to)) return fail(it, '不能改到别的文件夹');
    if (isForbidden(from) || isForbidden(to)) return fail(it, '不能改系统或软件目录里的文件');
    if (!fs.existsSync(from)) return fail(it, folders ? '找不到这个文件夹' : '找不到这个文件', true);
    if (folders && !fs.statSync(from).isDirectory()) return fail(it, '这不是文件夹');
    const tmp = path.join(path.dirname(from), `__rename_tmp_${stamp}_${idx}${folders ? '' : path.extname(from)}`);
    try {
      fs.renameSync(from, tmp);
      temps.push({ from, to, tmp });
    } catch (e) {
      fail(it, e.code === 'EBUSY' || e.code === 'EPERM' ? folders ? '文件夹或里面的文件正被别的软件打开着' : '文件正被别的软件占用' : e.message);
    }
  });
  for (const t of temps) {
    try {
      const final = freeName(t.to, folders);
      fs.renameSync(t.tmp, final);
      moved.push(folders ? { from: t.from, to: final, folder: true } : { from: t.from, to: final });
    } catch (e) {
      // 正式名换不上就换回原名，不留下临时名
      try { fs.renameSync(t.tmp, freeName(t.from, folders)); } catch {}
      fail(t, e.message);
    }
  }
  return { moved, failed: failed.map(({ from, to, missing }) => ({ from, to, missing })), errors };
}

/** 先改图片再改文件夹；记录里图片的路径都按「文件夹还没改名」时的写 */
function renameAll(files, folders, isForbidden, isKept = isForbidden) {
  const a = moveAll(files, isForbidden);
  const b = moveAll(folders, isKept, true);
  return { moved: [...a.moved, ...b.moved], errors: [...a.errors, ...b.errors] };
}

/** 撤销记录存在 file 里，重启软件后也能撤销 */
function createUndo(file) {
  const load = () => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(v) ? v.filter((b) => Array.isArray(b) && b.length) : [];
    } catch { return []; }
  };
  const store = (stack) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stack.slice(-KEEP_UNDO)));
    fs.renameSync(tmp, file);
  };
  return {
    count: () => (load().at(-1) || []).length,
    push(moved) { if (moved.length) store([...load(), moved]); },
    undo(isForbidden, isKept = isForbidden) {
      const stack = load();
      const last = stack.pop();
      if (!last) return { restored: 0, moved: [], errors: [] };
      // 先把文件夹改回去，再改里面的图片；某个文件夹改不回去时，里面的图片就地改回原名
      const dirs = moveAll(last.filter((m) => m.folder).map((m) => ({ from: m.to, to: m.from })), isKept, true);
      const stuck = new Map(dirs.failed.filter((f) => !f.missing).map((f) => [path.resolve(f.to).toLowerCase(), f.from]));
      const at = (p) => {
        const d = stuck.get(path.dirname(p).toLowerCase());
        return d ? path.join(d, path.basename(p)) : p;
      };
      const images = last.filter((m) => !m.folder);
      const back = images.map((m) => ({ from: at(m.to), to: at(m.from) }));
      const res = moveAll(back, isForbidden);
      // 被占用的留着，关掉占用的软件后还能再撤销；已经不在了的就不留了
      const leftKeys = new Set(res.failed.filter((f) => !f.missing).map((f) => f.from));
      const left = [
        ...images.filter((m, i) => leftKeys.has(back[i].from)),
        ...dirs.failed.filter((f) => !f.missing).map((f) => ({ from: f.to, to: f.from, folder: true }))
      ];
      res.moved = [...dirs.moved, ...res.moved];
      res.errors = [...dirs.errors, ...res.errors];
      if (left.length) stack.push(left);
      store(stack);
      return { restored: res.moved.length, moved: res.moved, errors: res.errors };
    }
  };
}

module.exports = { scan, moveAll, renameAll, createUndo };
