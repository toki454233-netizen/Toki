// 批量重命名的命名规则：只算名字，不碰文件。页面用 window.RenameRules，测试用 require。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RenameRules = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const TOKENS = ['日期', '图片类型', '名字', '编号', '原名'];
  const DEFAULT_TEMPLATE = '{日期}-{图片类型}-{名字}-{编号}';
  const EMPTY = '\u0001'; // 没填内容的位置，稍后连同旁边的分隔符一起去掉

  function formatDate(fmt, d = new Date()) {
    const y = String(d.getFullYear());
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    if (fmt === 'YYYY-MM-DD') return `${y}-${m}-${day}`;
    if (fmt === 'MM-DD') return `${m}-${day}`;
    if (fmt === 'MMDD') return `${m}${day}`;
    return `${y}${m}${day}`;
  }

  function splitExt(name) {
    const i = name.lastIndexOf('.');
    return i > 0 ? { base: name.slice(0, i), ext: name.slice(i) } : { base: name, ext: '' };
  }

  /** 格式本身有没有写错，没错返回空字符串 */
  function checkTemplate(template) {
    if (!String(template || '').trim()) return '命名格式是空的，点下面的按钮加内容';
    for (const m of template.matchAll(/\{([^{}]*)\}/g)) {
      if (!TOKENS.includes(m[1])) return `不认识 {${m[1]}}，请用按钮插入`;
    }
    if (/[{}]/.test(template.replace(/\{[^{}]*\}/g, ''))) return '大括号没有成对，请用按钮插入';
    return '';
  }

  function render(template, values) {
    const text = template.replace(/\{([^{}]*)\}/g, (_, key) => String(values[key] ?? '').trim() || EMPTY);
    return text
      .replace(/\u0001[-_ ]+/g, '')
      .replace(/[-_ ]*\u0001/g, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .trim()
      .replace(/[. ]+$/, '');
  }

  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  function nameProblem(newBase, newName) {
    if (!newBase) return '名字是空的';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(newBase)) return '系统不允许用这个名字';
    if (newName.length > 200) return '名字太长';
    return '';
  }

  const groupByDir = (list) => {
    const groups = new Map();
    for (const f of list) {
      if (!groups.has(f.dir)) groups.set(f.dir, []);
      groups.get(f.dir).push(f);
    }
    return [...groups.keys()].sort(collator.compare)
      .map((dir) => [dir, groups.get(dir).sort((a, b) => collator.compare(a.name, b.name) || (a.name < b.name ? -1 : 1))]);
  };

  function markClashes(rows, others) {
    const taken = new Set((others || []).map((n) => n.toLowerCase()));
    const used = new Map();
    rows.forEach((r) => used.set(r.newName.toLowerCase(), (used.get(r.newName.toLowerCase()) || 0) + 1));
    for (const r of rows) {
      if (r.problem) continue;
      if (taken.has(r.newName.toLowerCase())) r.problem = '已经有这个名字了';
      else if (used.get(r.newName.toLowerCase()) > 1) r.problem = '重名';
    }
  }

  /**
   * 拖文件夹：文件夹按格式起名，里面的图片用「文件夹新名字-编号」，每个文件夹从 1 排起。
   * 拖图片（picked）：图片自己按格式起名，文件夹不动。
   * found 是扫描结果：{ files, folders, taken, folderTaken }，taken 里是没选中、但已经占用的名字。
   */
  function buildPlan(found, opts, now = new Date()) {
    const error = checkTemplate(opts.template);
    if (error) return { error, folders: [], files: [], problems: 0, changed: 0 };
    const start = Math.max(0, Math.floor(Number(opts.start)) || 0);
    const pad = Math.max(1, Number(opts.pad) || 1);
    const date = formatDate(opts.dateFmt, now);
    const row = (f, newBase, ext) => {
      const newName = newBase + ext;
      return { ...f, oldPath: f.path, oldName: f.name, newName, newPath: f.path.slice(0, f.path.length - f.name.length) + newName, problem: nameProblem(newBase, newName) };
    };
    const byFormat = (list, taken, isFolder) => {
      const make = (template) => {
        const rows = list.map((f, i) => {
          const { base, ext } = isFolder ? { base: f.name, ext: '' } : splitExt(f.name);
          return row(f, render(template, {
            日期: date, 图片类型: opts.type, 名字: opts.author, 编号: String(start + i).padStart(pad, '0'), 原名: base
          }), ext);
        });
        markClashes(rows, taken);
        return rows;
      };
      const rows = make(opts.template);
      // 格式里没放编号又撞名时，自动在后面补上编号
      return !opts.template.includes('{编号}') && rows.some((r) => r.problem === '重名') ? make(`${opts.template}-{编号}`) : rows;
    };

    const folders = [];
    for (const [dir, list] of groupByDir(found.folders)) {
      folders.push(...byFormat(list.filter((f) => !f.keep), found.folderTaken[dir], true));
      folders.push(...list.filter((f) => f.keep).map((f) => row(f, f.name, '')));
    }
    const newNames = new Map(folders.map((x) => [x.oldPath, x.newName]));
    const files = [];
    for (const [dir, list] of groupByDir(found.files)) {
      if (list[0].picked) {
        files.push(...byFormat(list, found.taken[dir], false));
        continue;
      }
      const rows = list.map((f, i) => row(f, `${newNames.get(dir) || f.folder}-${String(i + 1).padStart(pad, '0')}`, splitExt(f.name).ext));
      markClashes(rows, []);
      files.push(...rows);
    }
    const all = [...folders, ...files];
    return {
      error: '', folders, files,
      problems: all.filter((x) => x.problem).length,
      changed: all.filter((x) => x.newPath !== x.oldPath).length
    };
  }

  /** 旧版页面分「文件夹格式」「图片格式」，这里换成现在的一个格式 */
  function upgradeSettings(saved) {
    if (!saved || saved.version === 2) return saved || {};
    const one = (o) => {
      const t = o.mode && o.mode !== 'images' ? o.folderTemplate : o.template;
      return String(t || '').replace(/\{(文件夹名|原文件夹名|原文件名)\}/g, '{原名}');
    };
    const { dateFmt, type, author } = saved;
    return {
      dateFmt, type, author, template: saved.folderTemplate || DEFAULT_TEMPLATE, start: saved.folderStart, pad: saved.folderPad,
      presets: (saved.presets || []).filter((p) => p.mode).map((p) => ({
        name: p.name, template: one(p), dateFmt: p.dateFmt, type: p.type, author: p.author,
        start: p.mode === 'images' ? p.start : p.folderStart, pad: p.mode === 'images' ? p.pad : p.folderPad
      }))
    };
  }

  return { TOKENS, DEFAULT_TEMPLATE, formatDate, checkTemplate, render, buildPlan, upgradeSettings };
});
