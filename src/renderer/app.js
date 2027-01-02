const state = {
  config: null,
  refImages: [],
  groups: [],
  builtinGroups: [],
  builtinGroupSeq: 1,
  selectedGroupIds: new Set(),
  lvBatches: [],
  lvActiveBatchId: '',
  lvBatchSeq: 1,
  gptRefPaths: [],
  gptTasks: [],
  gptRunning: false,
  geminiRunning: false,
  liveFlowTasks: new Map(), // 批量 Flow 页：任务 id → 正在哪个队列里（flow / gemini）
  failedItems: [],
  isRunning: false
};

// 弹确认框时整个界面会停住等你点，先告诉主进程，免得被当成卡死
for (const name of ['alert', 'confirm']) {
  const raw = window[name].bind(window);
  window[name] = (msg) => {
    window.flowAPI.dialogOpen(true);
    try { return raw(msg); } finally { window.flowAPI.dialogOpen(false); }
  };
}

// 顶部自定义标题栏控制
document.getElementById('win-min').addEventListener('click', () => window.flowAPI.windowMinimize());
document.getElementById('win-max').addEventListener('click', () => window.flowAPI.windowMaximize());
document.getElementById('win-close').addEventListener('click', async () => {
  try {
    await persistPendingGptTasksNow();
  } catch {}
  window.flowAPI.windowClose();
});

function getPendingGptTasksForSave() {
  return (state.gptTasks || [])
    .filter((t) => t && t.status !== 'done')
    .map((t) => ({
      ...t,
      status: t.status === 'running' ? 'pending' : (t.status || 'pending')
    }));
}

let _persistGptTimer = null;
function schedulePersistGptTasks() {
  if (_persistGptTimer) clearTimeout(_persistGptTimer);
  _persistGptTimer = setTimeout(() => {
    _persistGptTimer = null;
    if (state.config) {
      const savedGptTasks = getPendingGptTasksForSave();
      state.config.savedGptTasks = savedGptTasks;
      window.flowAPI.saveConfig({ savedGptTasks });
    }
  }, 150);
}

async function persistPendingGptTasksNow() {
  if (_persistGptTimer) {
    clearTimeout(_persistGptTimer);
    _persistGptTimer = null;
  }
  if (state.config) {
    const savedGptTasks = getPendingGptTasksForSave();
    state.config.savedGptTasks = savedGptTasks;
    await window.flowAPI.saveConfig({ savedGptTasks });
  }
}

window.addEventListener('beforeunload', () => {
  if (state.config) {
    const savedGptTasks = getPendingGptTasksForSave();
    window.flowAPI.saveConfig({ savedGptTasks });
  }
});

// Tab 切换
document.querySelectorAll('.nav-item[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item[data-tab]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const panel = document.getElementById(`tab-${btn.dataset.tab}`);
    if (panel) panel.classList.add('active');
  });
});

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, isError = false) {
  const old = document.getElementById('app-toast');
  if (old) old.remove();
  const el = document.createElement('div');
  el.id = 'app-toast';
  el.className = `toast-msg ${isError ? 'error' : ''}`;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => {
    if (el.parentNode) el.remove();
  }, 3200);
}

function getNextAutoName(list, prefix) {
  let maxNum = 0;
  for (const acc of list || []) {
    const m = String(acc.name || '').match(new RegExp(`^${prefix}-(\\d+)$`));
    if (m) {
      maxNum = Math.max(maxNum, Number(m[1]));
    }
  }
  const next = Math.max(maxNum + 1, (list || []).length + 1);
  return `${prefix}-${String(next).padStart(2, '0')}`;
}

// 出图时进度来得很密，同一块界面攒一小会儿只画一次。busy 返回 true 时（比如正在打字）先不画
const renderTimers = new Map();
function renderSoon(key, fn, busy) {
  if (renderTimers.has(key)) return;
  const run = () => {
    if (busy && busy()) { renderTimers.set(key, setTimeout(run, 500)); return; }
    renderTimers.delete(key);
    fn();
  };
  renderTimers.set(key, setTimeout(run, 150));
}
let lastTypingAt = 0;
document.addEventListener('input', () => { lastTypingAt = Date.now(); }, true);
const isTyping = () => Date.now() - lastTypingAt < 2000;

// ---------- 列表小图 ----------
// 列表里只放系统缩好的小图，滚到看得见才去拿，拿过的记住。直接放原图的话，几十张就能吃掉 2GB 内存
const THUMB_KEEP = 1500;
const thumbCache = new Map();
const thumbLoading = new Map();
let thumbActive = 0;
const thumbQueue = [];

function thumbImg(filePath, attrs, size = 96) {
  return `<img data-thumb="${escapeHtml(filePath)}" data-thumb-size="${size}" ${attrs} />`;
}

// 图片内容换了（重画、放大、调色）就忘掉旧的小图；不给路径就全忘掉
function forgetThumb(filePath) {
  for (const map of [thumbCache, thumbLoading]) {
    if (!filePath) map.clear();
    else for (const key of [...map.keys()]) if (key.endsWith(`|${filePath}`)) map.delete(key);
  }
}

function pumpThumbs() {
  while (thumbActive < 4 && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbActive += 1;
    job().finally(() => { thumbActive -= 1; pumpThumbs(); });
  }
}

function loadThumb(filePath, size) {
  const key = `${size}|${filePath}`;
  if (thumbLoading.has(key)) return thumbLoading.get(key);
  const p = new Promise((resolve) => {
    thumbQueue.push(async () => {
      const url = await window.flowAPI.getThumb(filePath, size).catch(() => '');
      if (thumbLoading.get(key) === p) {
        thumbLoading.delete(key);
        if (url) thumbCache.set(key, url);
        if (thumbCache.size > THUMB_KEEP) thumbCache.delete(thumbCache.keys().next().value);
      }
      resolve(url || `${toFileUrl(filePath)}?t=${Date.now()}`);
    });
  });
  thumbLoading.set(key, p);
  pumpThumbs();
  return p;
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbObserver.unobserve(target);
    loadThumb(target.dataset.thumb, Number(target.dataset.thumbSize)).then((url) => { if (target.isConnected) target.src = url; });
  }
}, { rootMargin: '200px' });

function showThumbs(container) {
  container.querySelectorAll('img[data-thumb]:not([src])').forEach((img) => {
    const url = thumbCache.get(`${img.dataset.thumbSize}|${img.dataset.thumb}`);
    if (url) img.src = url;
    else thumbObserver.observe(img);
  });
}

const LOG_KEEP = 500;
function appendLog({ time, level, message, quiet }) {
  const box = document.getElementById('logs-container');
  const div = document.createElement('div');
  div.className = `log-line log-${level || 'info'}`;
  div.textContent = `[${time}] ${message}`;
  box.appendChild(div);
  while (box.childElementCount > LOG_KEEP) box.firstElementChild.remove();
  renderSoon('log-scroll', () => { box.scrollTop = box.scrollHeight; });
  if (level === 'error' && message && !quiet) {
    showToast(message, true);
  }
}

function updateSidebarStats() {
  const now = Date.now();
  const accounts = state.config?.accounts || [];
  const available = accounts.filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now)).length;
  document.getElementById('sidebar-acc-count').textContent = `${available} / ${accounts.length}`;

  const gptAccounts = state.config?.gptAccounts || [];
  const gptAvail = gptAccounts.filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now)).length;
  document.getElementById('sidebar-gpt-count').textContent = `${gptAvail} / ${gptAccounts.length}`;

  const geminiAccounts = state.config?.geminiAccounts || [];
  const geminiAvail = geminiAccounts.filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now)).length;
  document.getElementById('sidebar-gemini-count').textContent = `${geminiAvail} / ${geminiAccounts.length}`;

  // Arena 还不能出图，有账号时才显示
  const arenaAccounts = state.config?.arenaAccounts || [];
  document.getElementById('sidebar-arena').classList.toggle('hidden', !arenaAccounts.length);
  document.getElementById('sidebar-arena-count').textContent = `${arenaAccounts.filter((a) => a.loggedIn && !a.invalid).length} / ${arenaAccounts.length}`;
}

function renderSettings() {
  const c = state.config;
  document.getElementById('cfg-sheet-id').value = c.spreadsheetId || '';
  document.getElementById('cfg-sheet-name').value = c.sheetName || '';
  document.getElementById('cfg-assignee').value = c.assignee || '';
  document.getElementById('cfg-group-size').value = c.groupSize ?? 20;
  const wsGroupSizeEl = document.getElementById('ws-group-size');
  if (wsGroupSizeEl) wsGroupSizeEl.value = c.groupSize ?? 20;
  document.getElementById('cfg-batch-submit').value = c.batchSubmitSize || 5;
  const unusualEl = document.getElementById('cfg-unusual-cooldown');
  if (unusualEl) unusualEl.value = c.flowUnusualCooldownHours || 1;
  document.getElementById('flow-concurrency').value = c.flowConcurrency || 2;
  document.getElementById('gpt-concurrency').value = c.gptConcurrency || 4;
  document.getElementById('gemini-concurrency').value = c.geminiConcurrency || 2;
  document.getElementById('ws-engine').value = flowPageEngine();
  document.getElementById('ws-flow-ratio').value = c.flowAspectRatio || '9:16';
  document.getElementById('gpt-upscale-mode').value = c.gptAiUpscale || 'off';
  syncFlowPageButtons();
  refreshMcpCard();
  window.flowAPI.getCloudInfo().then(showCloudInfo);
  document.querySelectorAll('.chk-show-browser-sync').forEach((el) => {
    el.checked = Boolean(c.showBrowser);
  });
  document.querySelectorAll('.cfg-ws-flow-count-sync').forEach((el) => {
    el.value = String(c.flowOutputCount || 1);
  });
  const lvFlowCountEl = document.getElementById('lv-flow-count');
  if (lvFlowCountEl) lvFlowCountEl.value = String(c.pipelineFlowOutputCount || 3);
  document.querySelectorAll('.cfg-flow-model-sync').forEach((el) => {
    el.value = c.flowModel || 'Nano Banana 2.1';
  });
  loadRenameSettings(c);
  document.getElementById('cfg-group-by-date').checked = c.groupByDate !== false;
  document.getElementById('cfg-flow-url').value = c.flowUrl || '';
  document.getElementById('cfg-output-dir').value = c.outputDir || '';
  document.getElementById('cfg-cache-dir').value = c.cacheDir || '默认位置';
}

function formatCooldownLeft(cooldownUntil) {
  const diffMs = new Date(cooldownUntil).getTime() - Date.now();
  if (diffMs <= 0) return '';
  const totalMin = Math.ceil(diffMs / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}小时${m}分`;
}

// 冷却原因，例如「ChatGPT 说额度不足，今天 19:08 恢复」
function cooldownNote(acc, short) {
  if (!acc.cooldownReason) return `冷却 ${acc.cooldownHours || 24}h`;
  const d = new Date(acc.cooldownUntil);
  const today = new Date();
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
  const day = ['今天', '明天', '后天'][days] || `${d.getMonth() + 1}月${d.getDate()}日`;
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${short} 说额度不足，${acc.cooldownExact ? '' : '预计'}${day} ${time} 恢复`;
}

function accountSource(acc) {
  return acc.cookiesJson ? 'Cookie 导入' : acc.loginEmail ? '账号导入' : '弹窗登录';
}

function getAccountBadge(acc) {
  const now = Date.now();
  if (acc.invalid) {
    return { cls: 'danger', text: '失效/需登录', isCool: false, isInvalid: true };
  }
  if (acc.cooldownUntil && new Date(acc.cooldownUntil).getTime() > now) {
    return { cls: 'warn', text: `冷却 (${formatCooldownLeft(acc.cooldownUntil)})`, isCool: true, isInvalid: false };
  }
  if (acc.loggedIn || acc.cookiesJson) {
    return { cls: 'ok', text: '可用', isCool: false, isInvalid: false };
  }
  return { cls: 'warn', text: '待登录', isCool: false, isInvalid: false };
}

function renderAccounts() {
  const container = document.getElementById('accounts-container');
  const accounts = state.config?.accounts || [];
  const countBadge = document.getElementById('pool-tab-flow-count');
  if (countBadge) countBadge.textContent = accounts.length;
  updateSidebarStats();

  if (accounts.length === 0) {
    container.innerHTML = '<div class="empty-box" style="border:none;">暂无 Flow 账号，请在上方添加你的免费 Google 账号。</div>';
    return;
  }

  container.innerHTML = '';
  accounts.forEach((acc) => {
    const st = getAccountBadge(acc);
    const row = document.createElement('div');
    row.className = 'acc-row';
    row.innerHTML = `
      <div class="acc-row-left">
        <span class="acc-row-name">${escapeHtml(acc.name)}</span>
        <span class="badge ${st.cls}">${st.text}</span>
        <span class="acc-row-meta">已出 ${acc.generatedCount || 0} 张 · ${accountSource(acc)} · 冷却 ${acc.cooldownHours || 24}h</span>
      </div>
      <div class="acc-row-actions">
        <button class="btn small primary" data-act="login" title="打开登录窗口">登录</button>
        <button class="btn small secondary" data-act="edit" title="更新 Cookie / 改名">Cookie/改名</button>
        ${st.isCool || st.isInvalid ? '<button class="btn small secondary" data-act="reset" title="立即清除冷却恢复可用">恢复</button>' : ''}
        <button class="btn small danger" data-act="del" title="删除此账号">删除</button>
      </div>
    `;

    row.querySelector('[data-act="login"]').addEventListener('click', async () => {
      const res = await window.flowAPI.openLoginWindow(acc.id);
      state.config.accounts = res.accounts;
      renderAccounts();
    });

    row.querySelector('[data-act="edit"]').addEventListener('click', () => {
      openEditAccountModal('flow', acc);
    });

    const resetBtn = row.querySelector('[data-act="reset"]');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        state.config.accounts = await window.flowAPI.clearCooldown(acc.id);
        renderAccounts();
      });
    }

    row.querySelector('[data-act="del"]').addEventListener('click', async () => {
      state.config.accounts = await window.flowAPI.deleteAccount(acc.id);
      renderAccounts();
    });

    container.appendChild(row);
  });
}

// 工作组编号：按创建先后自动递增、永久不变；保存子文件夹名 = 编号_组名（如 03_教堂倒膏油祷告）
function nextGroupNum() {
  // lastGroupNum：清空任务前用到的最大编号。接着往下排，免得新任务存进旧文件夹、被当成已经画过而跳过
  return (state.builtinGroups || []).reduce((m, g) => Math.max(m, Number(g.num) || 0), Number(state.config?.lastGroupNum) || 0) + 1;
}
function formatGroupNum(g) {
  return String(Number(g && g.num) || 0).padStart(2, '0');
}
function groupFolderLabel(g) {
  return `${formatGroupNum(g)}_${(g && g.name) || '内置工作组'}`;
}

function createBuiltinGroup(seqNum) {
  return {
    id: `bg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    num: nextGroupNum(),
    name: `第${seqNum}组`,
    noRef: false,
    refImagePaths: [],
    items: [],
    open: true
  };
}

let _persistBuiltinTimer = null;
function schedulePersistBuiltinGroups() {
  if (_persistBuiltinTimer) clearTimeout(_persistBuiltinTimer);
  _persistBuiltinTimer = setTimeout(() => {
    _persistBuiltinTimer = null;
    if (state.config) {
      const clean = state.builtinGroups.map((g) => ({
        ...g,
        items: (g.items || []).map((it) => ({
          ...it,
          status: it.status === 'running' ? 'pending' : (it.status || 'pending')
        }))
      }));
      state.config.builtinGroups = clean;
      window.flowAPI.saveConfig({ builtinGroups: clean });
    }
  }, 200);
}

function renderGroups() {
  const container = document.getElementById('groups-container');
  if (state.builtinGroups.length === 0 && state.groups.length === 0) {
    const first = createBuiltinGroup(state.builtinGroupSeq++);
    state.builtinGroups.push(first);
    state.selectedGroupIds.add(first.id);
  }

  const oldScroll = new Map([...container.querySelectorAll('.group-items[data-gid]')].map((el) => [el.dataset.gid, el.scrollTop]));
  container.innerHTML = '';
  const refMap = state.config.groupRefMap || {};

  // 1. 先渲染内置工作表分组（支持不限条数、单选/全选词、粘词自动拆格子、拖多图垫图）
  state.builtinGroups.forEach((g) => {
    const checked = state.selectedGroupIds.has(g.id) ? 'checked' : '';
    const doneCount = g.items.filter((it) => it.status === 'done').length;
    const failCount = g.items.filter((it) => it.status === 'failed').length;
    const selectedRowsCount = g.items.filter((it) => it.selected !== false).length;
    const refChipsHtml = (g.refImagePaths || []).map((p, idx) => {
      const nm = escapeHtml(p.split(/[/\\]/).pop() || '底图');
      return `<div class="selected-ref-pill" style="max-width:140px;">${thumbImg(p, `alt="${nm}"`)}<span>${nm}</span><button class="ref-chip-remove" data-ref-idx="${idx}" title="移除底图">✕</button></div>`;
    }).join('');

    const statsParts = [`共 ${g.items.length} 条`];
    if (g.items.length > 0 && selectedRowsCount !== g.items.length) statsParts.push(`已选 ${selectedRowsCount}`);
    if (doneCount > 0) statsParts.push(`<span class="ok-text">完成 ${doneCount}</span>`);
    if (failCount > 0) statsParts.push(`<span class="fail-text">失败 ${failCount}</span>`);

    const card = document.createElement('div');
    card.className = 'group-card';
    card.innerHTML = `
      <div class="group-header" style="cursor:pointer;" title="点击空白处展开 / 收起词条">
        <div class="group-left">
          <input type="checkbox" class="grp-check" ${checked} title="勾选参与批量出图" />
          <span class="grp-num-badge" title="组编号：保存文件夹名为「${escapeHtml(groupFolderLabel(g))}」">${formatGroupNum(g)}</span>
          <input type="text" class="grp-name-input" value="${escapeHtml(g.name)}" title="分组名称（保存子文件夹名：${escapeHtml(groupFolderLabel(g))}）" />
          <span class="muted" style="font-size:12px;">${statsParts.join(' · ')}</span>
        </div>
        <div class="group-right" style="flex-wrap:wrap;justify-content:flex-end;gap:6px;">
          ${refChipsHtml}
          <div class="selected-ref-pill grp-ref-drop" title="点击选择或直接把底图拖到这里（不拖则不垫图）">
            <span class="ref-drop-label">+ 垫图</span>
          </div>
          <button class="btn small primary grp-run-one" title="只运行本组打勾且未完成/失败的词（跳过已完成）">▶ 运行</button>
          ${doneCount > 0 ? '<button class="btn small secondary grp-rerun-all" title="重新生成本组所有打勾的词，原来的图会留在「旧图」文件夹">↻ 全重跑</button>' : ''}
          <button class="btn small danger grp-del" title="删除此工作组">✕</button>
        </div>
      </div>
      ${g.refError ? `<div class="grp-ref-error">${escapeHtml(g.refError)}（请更换底图后点重跑）</div>` : ''}
      <div class="group-items ${g.open ? 'open' : ''}" id="items-${escapeHtml(g.id)}"></div>
    `;

    card.querySelector('.grp-check').addEventListener('change', (e) => {
      if (e.target.checked) state.selectedGroupIds.add(g.id);
      else state.selectedGroupIds.delete(g.id);
    });
    card.querySelector('.grp-name-input').addEventListener('input', (e) => {
      g.name = e.target.value.trim() || g.name;
      schedulePersistBuiltinGroups();
    });

    card.querySelectorAll('.ref-chip-remove[data-ref-idx]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rIdx = Number(btn.dataset.refIdx);
        g.refImagePaths.splice(rIdx, 1);
        g.refError = '';
        schedulePersistBuiltinGroups();
        renderGroups();
      });
    });

    const refDropEl = card.querySelector('.grp-ref-drop');
    refDropEl.addEventListener('click', () => {
      openRefPickerModal(null, (img) => {
        if (!g.refImagePaths.includes(img.path)) g.refImagePaths.push(img.path);
        g.noRef = false;
        g.refError = '';
        schedulePersistBuiltinGroups();
        renderGroups();
      });
    });

    const onDropToBuiltinGroup = (filePaths) => {
      for (const p of filePaths) {
        if (!g.refImagePaths.includes(p)) g.refImagePaths.push(p);
      }
      g.noRef = false;
      g.refError = '';
      schedulePersistBuiltinGroups();
      renderGroups();
      showToast(`已为「${g.name}」添加 ${filePaths.length} 张底图！`);
    };
    bindRefDropZone(refDropEl, onDropToBuiltinGroup);
    bindRefDropZone(card, onDropToBuiltinGroup);

    card.querySelector('.grp-run-one').addEventListener('click', () => runBuiltinGroups([g], false, false, false));
    const rerunAllBtn = card.querySelector('.grp-rerun-all');
    if (rerunAllBtn) rerunAllBtn.addEventListener('click', () => runBuiltinGroups([g], false, false, true));
    card.querySelector('.grp-del').addEventListener('click', () => {
      state.builtinGroups = state.builtinGroups.filter((x) => x.id !== g.id);
      state.selectedGroupIds.delete(g.id);
      schedulePersistBuiltinGroups();
      renderGroups();
    });

    const itemsBox = card.querySelector('.group-items');
    itemsBox.dataset.gid = g.id;
    let bodyRendered = false;
    const renderGroupBody = () => {
      if (bodyRendered) return;
      bodyRendered = true;
      const allSelected = g.items.length > 0 && g.items.every((it) => it.selected !== false);
      itemsBox.innerHTML = `
        <div class="grp-paste-bar">
          <textarea class="grp-paste-box" placeholder="粘入整段词或直接拖入 .xlsx 表格自动拆条..."></textarea>
          <button class="btn small primary grp-parse-btn">拆入</button>
          <button class="btn small secondary grp-add-row">加行</button>
          ${doneCount > 0 ? '<button class="btn small secondary grp-clear-done">清完成</button>' : ''}
        </div>
        <div class="builtin-sheet-wrap">
          <table class="builtin-sheet-table">
            <thead>
              <tr>
                <th style="width:52px;"><label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;" title="全选 / 取消全选"><input type="checkbox" class="cell-check-all" ${allSelected ? 'checked' : ''} /><span>#</span></label></th>
                <th style="width:160px;">保存文件名</th>
                <th>提示词内容（格子可直接修改）</th>
                <th style="width:105px;">状态 / 成图</th>
                <th style="width:112px;">操作</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
      `;

      const checkAllBox = itemsBox.querySelector('.cell-check-all');
      if (checkAllBox) {
        checkAllBox.addEventListener('change', (e) => {
          const val = e.target.checked;
          g.items.forEach((it) => { it.selected = val; });
          schedulePersistBuiltinGroups();
          renderGroups();
        });
      }

      const pasteBox = itemsBox.querySelector('.grp-paste-box');
      const appendTextIntoCells = (rawText) => {
        const parsed = parsePastedPrompts(rawText);
        if (parsed.length === 0) {
          const lines = String(rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          lines.forEach((line) => {
            const cols = line.split('\t');
            const seq = cols.length > 1 ? cols[0].trim() : `词_${String(g.items.length + 1).padStart(2, '0')}`;
            const prompt = cols.length > 1 ? cols.slice(1).join(' ').trim() : line;
            if (prompt) {
              g.items.push({ id: `cell_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, seq, prompt, status: 'pending', filePath: '' });
            }
          });
        } else {
          parsed.forEach((p, idx) => {
            g.items.push({
              id: `cell_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
              seq: p.seq,
              prompt: p.prompt,
              status: 'pending',
              filePath: ''
            });
          });
        }
        pasteBox.value = '';
        schedulePersistBuiltinGroups();
        renderGroups();
      };

      itemsBox.querySelector('.grp-parse-btn').addEventListener('click', () => {
        if (!pasteBox.value.trim()) return showToast('请先粘贴词条！', true);
        appendTextIntoCells(pasteBox.value);
      });
      pasteBox.addEventListener('paste', () => {
        setTimeout(() => {
          if (pasteBox.value.trim()) appendTextIntoCells(pasteBox.value);
        }, 50);
      });
      itemsBox.querySelector('.grp-add-row').addEventListener('click', () => {
        g.items.push({
          id: `cell_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          seq: `词_${String(g.items.length + 1).padStart(2, '0')}`,
          prompt: '',
          status: 'pending',
          filePath: ''
        });
        schedulePersistBuiltinGroups();
        renderGroups();
      });
      const clearDoneBtn = itemsBox.querySelector('.grp-clear-done');
      if (clearDoneBtn) {
        clearDoneBtn.addEventListener('click', () => {
          g.items = g.items.filter((it) => it.status !== 'done');
          schedulePersistBuiltinGroups();
          renderGroups();
        });
      }

      const tbody = itemsBox.querySelector('tbody');
      if (g.items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px;">格子还是空的，在上方粘入词条或点「加行」即可开始</td></tr>';
      } else {
        const frag = document.createDocumentFragment();
        g.items.forEach((item, rIdx) => {
          const tr = document.createElement('tr');
          tr.id = `task-row-${item.id}`;
          const labelMap = { pending: '待生成', running: '生成中', done: '已完成', failed: '失败' };
          const stText = labelMap[item.status || 'pending'] || item.status;
          const thumbHtml = item.filePath
            ? thumbImg(item.filePath, 'style="width:28px;height:38px;object-fit:cover;border-radius:4px;cursor:pointer;vertical-align:middle;margin-right:4px;" title="点击打开成图"')
            : '';
          const isChecked = item.selected !== false;
          tr.innerHTML = `
            <td><label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" class="cell-check" ${isChecked ? 'checked' : ''} /><span class="muted">${rIdx + 1}</span></label></td>
            <td><input type="text" class="cell-input cell-seq" value="${escapeHtml(item.seq)}" /></td>
            <td><input type="text" class="cell-input cell-prompt" value="${escapeHtml(item.prompt)}" />${item.status === 'failed' && item.errorMsg ? `<div class="fail-text" style="font-size:12px;padding:2px 6px;white-space:normal;">${escapeHtml(item.errorMsg)}</div>` : ''}</td>
            <td class="task-status st-${item.status || 'pending'}" style="text-align:left;width:105px;" title="${escapeHtml(item.status === 'failed' && item.errorMsg ? item.errorMsg : '')}">${thumbHtml}<span>${escapeHtml(stText)}</span></td>
            <td>
              <button class="btn small secondary cell-retry" title="${item.status === 'done' ? '不满意就只重画这一张，原来的图会留在「旧图」文件夹' : '只跑这一格'}" style="padding:2px 6px;white-space:nowrap;">${item.status === 'done' ? '↻ 重跑' : '▶'}</button>
              <button class="btn small secondary cell-del" title="删行" style="padding:2px 6px;">✕</button>
            </td>
          `;
          tr.querySelector('.cell-check').addEventListener('change', (e) => {
            item.selected = e.target.checked;
            schedulePersistBuiltinGroups();
            renderGroups();
          });
          tr.querySelector('.cell-seq').addEventListener('input', (e) => {
            item.seq = e.target.value;
            schedulePersistBuiltinGroups();
          });
          tr.querySelector('.cell-prompt').addEventListener('input', (e) => {
            item.prompt = e.target.value;
            schedulePersistBuiltinGroups();
          });
          if (item.filePath) {
            tr.querySelector('img').addEventListener('click', () => window.flowAPI.openPath(item.filePath));
          }
          tr.querySelector('.cell-retry').addEventListener('click', () => {
            if (!item.prompt.trim()) return showToast('请先填写提示词！', true);
            runOneCell(g, item);
          });
          tr.querySelector('.cell-del').addEventListener('click', () => {
            g.items.splice(rIdx, 1);
            schedulePersistBuiltinGroups();
            renderGroups();
          });
          frag.appendChild(tr);
        });
        tbody.appendChild(frag);
        showThumbs(tbody);
      }
    };

    if (g.open) renderGroupBody();
    card.querySelector('.group-header').addEventListener('click', (e) => {
      if (e.target.closest('button, input, select, textarea, label, .selected-ref-pill')) return;
      g.open = !g.open;
      itemsBox.classList.toggle('open', g.open);
      if (g.open) renderGroupBody();
      schedulePersistBuiltinGroups();
    });

    container.appendChild(card);
  });

  // 2. 如果同步过外部 Google 表格，也保留在下方显示
  state.groups.forEach((g) => {
    const checked = state.selectedGroupIds.has(g.id) ? 'checked' : '';
    const genderClass = g.gender === '女' ? 'female' : 'male';
    const boundPath = refMap[g.id] || '';
    const displayName = boundPath ? boundPath.split(/[/\\]/).pop() : '';
    const safeName = escapeHtml(displayName);
    const thumbHtml = boundPath
      ? `${thumbImg(boundPath, `alt="${safeName}"`)}<span>${safeName}</span><button class="ref-chip-remove" title="移除底图">✕</button>`
      : `<span class="ref-drop-label">+ 点击或拖入底图</span>`;

    const card = document.createElement('div');
    card.className = 'group-card';
    card.innerHTML = `
      <div class="group-header" style="cursor:pointer;" title="点击空白处展开 / 收起词条">
        <div class="group-left">
          <input type="checkbox" class="grp-check" ${checked} />
          <strong>第 ${g.groupIndex} 组 (${escapeHtml(g.rangeLabel)})</strong>
          <span class="badge ${genderClass}">${escapeHtml(g.gender)}牧者</span>
          <span class="muted">${g.count} 条 · 表格已登记 ${g.doneCount} 条</span>
        </div>
        <div class="group-right">
          <div class="selected-ref-pill" title="点击选择或直接把底图拖到这里">${thumbHtml}</div>
          <button class="btn small secondary grp-toggle">展开词条</button>
        </div>
      </div>
      <div class="group-items" id="items-${escapeHtml(g.id)}"></div>
    `;

    card.querySelector('.grp-check').addEventListener('change', (e) => {
      if (e.target.checked) state.selectedGroupIds.add(g.id);
      else state.selectedGroupIds.delete(g.id);
    });

    const groupRefPill = card.querySelector('.selected-ref-pill');
    const removeBtn = groupRefPill.querySelector('.ref-chip-remove');
    if (removeBtn) {
      removeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        delete state.config.groupRefMap[g.id];
        await window.flowAPI.saveConfig({ groupRefMap: state.config.groupRefMap });
        renderGroups();
      });
    }
    groupRefPill.addEventListener('click', () => {
      openRefPickerModal(g);
    });
    bindRefDropZone(groupRefPill, async (filePaths) => {
      state.config.groupRefMap[g.id] = filePaths[0];
      await window.flowAPI.saveConfig({ groupRefMap: state.config.groupRefMap });
      renderGroups();
      showToast(`已为 第 ${g.groupIndex} 组 绑定底图！`);
    });
    bindRefDropZone(card, async (filePaths) => {
      state.config.groupRefMap[g.id] = filePaths[0];
      await window.flowAPI.saveConfig({ groupRefMap: state.config.groupRefMap });
      renderGroups();
      showToast(`已为 第 ${g.groupIndex} 组 绑定底图！`);
    });

    const itemsBox = card.querySelector('.group-items');
    let itemsRendered = false;
    card.querySelector('.grp-toggle').addEventListener('click', (e) => {
      if (!itemsRendered) {
        itemsRendered = true;
        const frag = document.createDocumentFragment();
        g.items.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'task-row';
          row.id = `task-row-${item.rowNumber}`;
          const statusText = item.runStatus || (item.hasDone ? '表格已完成' : '待生成');
          row.innerHTML = `
            <span class="task-seq">${escapeHtml(item.seq)}</span>
            <span class="task-prompt" title="${escapeHtml(item.prompt)}">${escapeHtml(item.prompt)}</span>
            <span class="task-status">${escapeHtml(statusText)}</span>
          `;
          frag.appendChild(row);
        });
        itemsBox.appendChild(frag);
      }
      const isOpen = itemsBox.classList.toggle('open');
      e.target.textContent = isOpen ? '收起词条' : '展开词条';
    });

    container.appendChild(card);
  });
  showThumbs(container);
  container.querySelectorAll('.group-items[data-gid]').forEach((el) => {
    if (oldScroll.get(el.dataset.gid)) el.scrollTop = oldScroll.get(el.dataset.gid);
  });
}

function bindRefDropZone(el, onFilesDropped) {
  el.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.classList.add('drag-over');
  });
  el.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.classList.remove('drag-over');
  });
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    const validPaths = [];
    for (const file of files) {
      const filePath = window.flowAPI.getFilePath(file) || file.path;
      if (filePath && /\.(png|jpe?g|webp)$/i.test(filePath)) {
        validPaths.push(filePath);
      }
    }
    if (validPaths.length === 0) {
      alert('请拖入图片文件（支持 PNG / JPG / WEBP）！');
      return;
    }
    await onFilesDropped(validPaths);
  });
}

async function openRefPickerModal(group, onPicked) {
  const picked = await window.flowAPI.selectImages({ multi: Boolean(onPicked) });
  if (!picked || picked.length === 0) return;
  if (onPicked) {
    for (const img of picked) onPicked(img);
    return;
  }
  const nextMap = { ...(state.config.groupRefMap || {}), [group.id]: picked[0].path };
  const res = await window.flowAPI.saveConfig({ groupRefMap: nextMap });
  state.config = res.config;
  renderGroups();
  showToast(`已为 第 ${group.groupIndex} 组 绑定底图！`);
}

document.getElementById('btn-close-modal').addEventListener('click', () => {
  document.getElementById('ref-picker-modal').classList.add('hidden');
});

document.getElementById('ref-picker-modal').addEventListener('click', (e) => {
  if (e.target.id === 'ref-picker-modal') {
    e.target.classList.add('hidden');
  }
});

async function init() {
  const res = await window.flowAPI.getConfig();
  state.config = res.config;
  state.refImages = res.refImages;
  applyTheme(state.config.theme || THEME_PRESETS[DEFAULT_THEME_KEY]);
  renderSettings();
  renderAccounts();
  renderWebPool('gpt');
  renderWebPool('gemini');
  renderWebPool('arena');
  const saved = Array.isArray(state.config.savedGptTasks) ? state.config.savedGptTasks : [];
  state.gptTasks = saved
    .filter((t) => t && t.status !== 'done')
    .map((t) => ({
      ...t,
      status: t.status === 'running' ? 'pending' : (t.status || 'pending')
    }));
  const savedBuiltin = Array.isArray(state.config.builtinGroups) ? state.config.builtinGroups : [];
  state.builtinGroups = savedBuiltin.map((g) => ({
    ...g,
    items: (g.items || []).map((it) => ({
      ...it,
      status: it.status === 'running' ? 'pending' : (it.status || 'pending')
    }))
  }));
  state.builtinGroupSeq = state.builtinGroups.length + 1;
  if (state.builtinGroups.some((g) => !Number(g.num))) {
    for (let i = state.builtinGroups.length - 1; i >= 0; i--) {
      const g = state.builtinGroups[i];
      if (!Number(g.num)) g.num = nextGroupNum();
    }
    schedulePersistBuiltinGroups();
  }
  const back = await window.flowAPI.restoreSession();
  if (back.snapshot) restoreSnapshot(back);
  renderGroups();
  renderGptPreview();
  renderGptRefs();
  renderActiveLvBatch();
  updateSidebarStats();
  const sheetUrlInput = document.getElementById('gpt-sheet-url');
  if (sheetUrlInput && state.config.gptSheetUrl) sheetUrlInput.value = state.config.gptSheetUrl;
  window.flowAPI.mcpReady(); // 任务都放好了，可以接 AI 软件的指令了
  setInterval(saveSnapshot, 2000);
}

// ---------- 界面崩溃后接回来 ----------
// 每 2 秒把任务交给主进程存在内存里（没变化就不交）。界面崩了重新加载时原样拿回来，再补上这期间的进度
const SNAP_KEYS = ['builtinGroups', 'builtinGroupSeq', 'lvBatches', 'lvActiveBatchId', 'lvBatchSeq', 'gptRefPaths', 'gptTasks', 'failedItems'];
const SNAP_INPUTS = ['gpt-input', 'gpt-folder-name'];
let lastEventSeq = 0;
let lastSnapshot = '';

function noteEvent(ev) {
  if (ev._n > lastEventSeq) lastEventSeq = ev._n;
}

function saveSnapshot() {
  const snap = {
    selectedGroupIds: [...state.selectedGroupIds],
    liveFlowTasks: [...state.liveFlowTasks],
    mcpJobs: [...state.mcpJobs],
    heroTasks: [...lvHeroTaskBatchMap],
    tab: document.querySelector('.nav-item[data-tab].active')?.dataset.tab,
    inputs: SNAP_INPUTS.map((id) => [id, document.getElementById(id).value])
  };
  for (const k of SNAP_KEYS) snap[k] = state[k];
  if (state.groups.length && state.groups.reduce((n, g) => n + (g.items || []).length, 0) < 3000) snap.groups = state.groups;
  const data = JSON.stringify(snap);
  if (data === lastSnapshot) return;
  lastSnapshot = data;
  window.flowAPI.saveSession({ seq: lastEventSeq, data });
}

function restoreSnapshot({ snapshot, seq, updates, images, logs, running }) {
  const snap = JSON.parse(snapshot);
  for (const k of [...SNAP_KEYS, 'groups']) if (snap[k] !== undefined) state[k] = snap[k];
  state.selectedGroupIds = new Set(snap.selectedGroupIds);
  state.liveFlowTasks = new Map(snap.liveFlowTasks);
  state.mcpJobs = new Map(snap.mcpJobs);
  snap.heroTasks.forEach(([k, v]) => lvHeroTaskBatchMap.set(k, v));
  snap.inputs.forEach(([id, v]) => { document.getElementById(id).value = v; });
  document.getElementById('logs-container').innerHTML = '';
  logs.forEach((l) => appendLog({ ...l, quiet: true }));
  [...updates.map((ev) => [ev, applyTaskUpdate]), ...images.map((ev) => [ev, applyGptImage])]
    .sort((a, b) => a[0]._n - b[0]._n)
    .forEach(([ev, apply]) => apply(ev));
  lastEventSeq = seq;

  // 出图一直在主进程里跑，这里只要把按钮和状态对上；已经跑完的，把卡在「生成中」的退回去
  state.gptRunning = running.gpt;
  if (running.gpt) {
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    document.getElementById('btn-lv-gen-hero').classList.add('hidden');
    document.getElementById('btn-lv-stop-gpt').classList.remove('hidden');
  } else {
    resetStuckRunning('gpt');
  }
  setFlowEngineRunning('flow', running.flow);
  setFlowEngineRunning('gemini', running.gemini);
  if (running.flow) {
    document.getElementById('btn-lv-run-flow').classList.add('hidden');
    document.getElementById('btn-lv-stop-flow').classList.remove('hidden');
  }
  for (const engine of ['flow', 'gemini']) if (!running[engine]) finishFlowEngine(engine);
  if (snap.tab) document.querySelector(`.nav-item[data-tab="${snap.tab}"]`)?.click();
  showToast('界面刚才出了问题，已经自动恢复，出图没有受影响');
}

document.getElementById('btn-new-builtin-group').addEventListener('click', () => {
  const next = createBuiltinGroup(state.builtinGroupSeq++);
  state.builtinGroups.unshift(next);
  state.selectedGroupIds.add(next.id);
  schedulePersistBuiltinGroups();
  renderGroups();
});

// 清空已完成：没出图、失败、正在出的都留着；全部完成的组整组去掉，图片不动。出图过程中也能用
document.getElementById('btn-clear-done-groups').addEventListener('click', async () => {
  const isDone = (it) => it.status === 'done';
  const all = [...state.builtinGroups, ...state.groups];
  const count = all.flatMap((g) => g.items || []).filter(isDone).length;
  if (count === 0) return showToast('没有已完成的任务');
  if (!confirm(`清空 ${count} 条已完成的任务？\n\n没出图和失败的会留着，已经出好的图片不会删。清空后不能恢复。`)) return;
  const lastGroupNum = nextGroupNum() - 1; // 组号接着往下排，不和已经用过的文件夹重复
  const keep = (list) => list.filter((g) => {
    const items = g.items || [];
    if (!items.some(isDone)) return true;
    g.items = items.filter((it) => !isDone(it));
    if (g.items.length === 0) state.selectedGroupIds.delete(g.id);
    return g.items.length > 0;
  });
  state.builtinGroups = keep(state.builtinGroups);
  state.groups = keep(state.groups);
  state.config.lastGroupNum = lastGroupNum;
  renderGroups();
  schedulePersistBuiltinGroups();
  try {
    await window.flowAPI.saveConfig({ lastGroupNum });
  } catch (err) {
    return showToast(`保存失败：${err.message}`, true);
  }
  showToast(`已清空 ${count} 条已完成的任务`);
});

// 清空全部：只删这一页的任务，不碰已经出好的图片
document.getElementById('btn-clear-groups').addEventListener('click', async () => {
  if (state.isRunning || state.geminiRunning) return showToast('正在出图，请先点「停止」，停下来后再清空', true);
  const groups = [...state.builtinGroups, ...state.groups];
  const items = groups.flatMap((g) => g.items || []);
  if (items.length === 0 && groups.length <= 1) return showToast('现在没有任务，不用清空');
  const undone = state.builtinGroups.flatMap((g) => g.items || []).filter((it) => it.status !== 'done').length;
  if (!confirm(`清空全部 ${groups.length} 组、${items.length} 条任务？${undone ? `\n其中 ${undone} 条还没出图。` : ''}\n\n清空后不能恢复。已经出好的图片不会删。`)) return;
  const lastGroupNum = nextGroupNum() - 1;
  try {
    await window.flowAPI.saveConfig({ builtinGroups: [], lastGroupNum });
  } catch (err) {
    return showToast(`清空失败：${err.message}`, true);
  }
  state.config.lastGroupNum = lastGroupNum;
  state.builtinGroups = [];
  state.groups = [];
  state.selectedGroupIds.clear();
  renderGroups(); // 会自动补一个空的工作组
  schedulePersistBuiltinGroups();
  showToast(`已清空 ${items.length} 条任务`);
});

async function importSpreadsheetIntoWorkspace(filePaths) {
  try {
    const importedList = await window.flowAPI.importLocalSpreadsheet(filePaths || null);
    if (!importedList || importedList.length === 0) return;
    const wsSizeVal = document.getElementById('ws-group-size')?.value;
    const rawGroupSize = wsSizeVal !== undefined && wsSizeVal !== '' ? Number(wsSizeVal) : Number(state.config?.groupSize ?? 20);
    const groupSize = Number.isFinite(rawGroupSize) && rawGroupSize > 0 ? Math.floor(rawGroupSize) : 0;

    let totalRows = 0;
    let addedGroups = 0;
    const newGroups = [];
    for (const sheet of importedList) {
      const sheetBase = sheet.groupName || `表格组`;
      let parts;
      if (Array.isArray(sheet.columns) && sheet.columns.length >= 2) {
        const chosen = await pickSheetColumns(sheet.columns, { asColumns: true });
        if (!chosen) continue;
        parts = chosen.map((c) => ({
          name: `${sheetBase}_${c.header.replace(/[｜|].*$/, '').replace(/\s+/g, '').slice(0, 16)}`,
          items: c.items
        }));
      } else {
        if (!sheet.items || sheet.items.length === 0) {
          showToast(`表格「${sheet.groupName || '未知'}」未识别到提示词，请检查内容是否为空`, true);
          continue;
        }
        parts = [{ name: sheetBase, items: sheet.items }];
      }
      for (const part of parts) {
      const baseName = part.name;
      const partItems = part.items;
      const chunkSize = groupSize > 0 ? groupSize : partItems.length;
      const totalChunks = Math.ceil(partItems.length / chunkSize);
      for (let i = 0; i < partItems.length; i += chunkSize) {
        const chunkIdx = Math.floor(i / chunkSize) + 1;
        const slice = partItems.slice(i, i + chunkSize);
        const grp = createBuiltinGroup(state.builtinGroupSeq++);
        grp.name = totalChunks > 1 ? `${baseName} (${chunkIdx})` : baseName;
        grp.open = false;
        grp.items = slice.map((it, idx) => ({
          id: `cell_${Date.now()}_${i + idx}_${Math.random().toString(36).slice(2, 6)}`,
          seq: it.seq,
          prompt: it.prompt,
          selected: true,
          status: 'pending',
          filePath: ''
        }));
        totalRows += grp.items.length;
        addedGroups += 1;
        newGroups.push(grp);
        state.builtinGroups.unshift(grp); // 先占位，保证下一组拿到更大的编号
        state.selectedGroupIds.add(grp.id);
      }
      }
    }
    if (addedGroups === 0) return;
    schedulePersistBuiltinGroups();
    renderGroups();
    const container = document.getElementById('groups-container');
    if (container) container.scrollTop = 0;
    showToast(`成功导入 ${totalRows} 条提示词，已自动分成 ${addedGroups} 组${groupSize > 0 ? `（每组最多 ${groupSize} 条）` : ''}！`);
  } catch (err) {
    showToast(`导入表格失败: ${err.message}`, true);
  }
}

const wsGroupSizeInput = document.getElementById('ws-group-size');
if (wsGroupSizeInput) {
  wsGroupSizeInput.addEventListener('change', async () => {
    const val = Math.max(0, Math.min(200, Math.floor(Number(wsGroupSizeInput.value) || 0)));
    wsGroupSizeInput.value = val;
    const cfgEl = document.getElementById('cfg-group-size');
    if (cfgEl) cfgEl.value = val;
    if (state.config) state.config.groupSize = val;
    await window.flowAPI.saveConfig({ groupSize: val });
  });
}

document.getElementById('btn-import-excel').addEventListener('click', () => {
  importSpreadsheetIntoWorkspace(null);
});

const workspacePanel = document.getElementById('tab-workspace');
workspacePanel.addEventListener('dragover', (e) => {
  const files = Array.from(e.dataTransfer?.items || []);
  if (files.length > 0) e.preventDefault();
});
workspacePanel.addEventListener('drop', async (e) => {
  const files = Array.from(e.dataTransfer?.files || []);
  const sheetPaths = [];
  for (const f of files) {
    const p = window.flowAPI.getFilePath(f) || f.path;
    if (p && /\.(xlsx|csv|tsv|txt)$/i.test(p)) sheetPaths.push(p);
  }
  if (sheetPaths.length > 0) {
    e.preventDefault();
    e.stopPropagation();
    await importSpreadsheetIntoWorkspace(sheetPaths);
  }
});

// 批量 Flow 页：用 Flow 还是 Gemini 出图
const flowPageEngine = () => (state.config && state.config.flowEngine === 'gemini' ? 'gemini' : 'flow');
const isFlowEngineRunning = (engine) => Boolean(engine === 'gemini' ? state.geminiRunning : state.isRunning);

function syncFlowPageButtons() {
  document.getElementById('ws-flow-ratio').disabled = flowPageEngine() === 'gemini';
  document.getElementById('ws-ratio-box').title = flowPageEngine() === 'gemini' ? 'Gemini 网页不能选尺寸，要在提示词里写' : 'Flow 出图的尺寸，默认 9:16；对之后点运行的词起作用，已经在排队的不变';
  const running = isFlowEngineRunning(flowPageEngine());
  document.getElementById('btn-start-batch').classList.toggle('hidden', running);
  document.getElementById('btn-append-batch').classList.toggle('hidden', !running);
  document.getElementById('btn-stop-batch').classList.toggle('hidden', !state.isRunning && !state.geminiRunning);
}

function setFlowEngineRunning(engine, running) {
  if (engine === 'gemini') state.geminiRunning = running;
  else state.isRunning = running;
  syncFlowPageButtons();
  updateTitlebarStatus();
}

// 这条已经在另一个队列里排队或正在出，再交一次就会出两遍
function isQueuedElsewhere(item, engine) {
  if (!['pending', 'running'].includes(item.status)) return false;
  const live = state.liveFlowTasks.get(String(item.id));
  return Boolean(live) && (live !== engine || engine === 'gemini');
}

/** 把任务交给选中的账号池：正在跑就追加，没在跑就开始 */
async function sendFlowPageTasks(engine, tasks) {
  const count = Math.max(1, Math.min(4, Number(document.getElementById('ws-flow-count')?.value || state.config?.flowOutputCount) || 1));
  const list = engine === 'gemini' ? tasks.map((t) => ({ ...t, outputCount: count })) : tasks.map((t) => ({ ...t, aspectRatio: document.getElementById('ws-flow-ratio').value || '9:16' }));
  const running = isFlowEngineRunning(engine);
  list.forEach((t) => state.liveFlowTasks.set(String(t.id), engine));
  if (running) {
    if (engine === 'gemini') await window.flowAPI.imagePool('gemini', 'append-batch', { tasks: list });
    else await window.flowAPI.appendBatch({ tasks: list });
    showToast(`已无缝追加 ${list.length} 条任务到 ${engine === 'gemini' ? 'Gemini' : 'Flow'} 队列！`);
    return;
  }
  setFlowEngineRunning(engine, true);
  try {
    if (engine === 'gemini') await window.flowAPI.imagePool('gemini', 'start-batch', { tasks: list });
    else await window.flowAPI.startBatch({ tasks: list, flowOutputCount: count });
  } catch (err) {
    finishFlowEngine(engine);
    showToast(`开始出图失败：${err.message}`, true);
  }
}

function finishFlowEngine(engine) {
  resetStuckRunning(engine); // 要在清空记录之前，靠它分清哪些格子是谁的
  for (const [id, e] of state.liveFlowTasks) if (e === engine) state.liveFlowTasks.delete(id);
  const stopBtn = document.getElementById('btn-stop-batch');
  stopBtn.disabled = false;
  stopBtn.textContent = '⏹ 停止运行';
  setFlowEngineRunning(engine, false);
}

document.getElementById('ws-flow-ratio').addEventListener('change', async (e) => {
  const val = e.target.value;
  const res = await window.flowAPI.saveConfig({ flowAspectRatio: val });
  state.config = res.config;
  showToast(`Flow 尺寸改成 ${val}，之后点运行的词都按这个出`);
});

document.getElementById('ws-engine').addEventListener('change', async (e) => {
  const res = await window.flowAPI.saveConfig({ flowEngine: e.target.value });
  state.config = res.config;
  syncFlowPageButtons();
  if (flowPageEngine() === 'gemini' && (state.config.geminiAccounts || []).length === 0) showToast('还没有 Gemini 账号，先去「账号池 → Gemini」添加并登录');
  else showToast(`批量出图改用 ${flowPageEngine() === 'gemini' ? 'Gemini' : 'Flow'}（已经在跑的不受影响）`);
});

async function runBuiltinGroups(groupsList, onlyUndone = false, appendIfRunning = false, forceRerunDone = false, engine = flowPageEngine()) {
  const tasks = [];
  let queued = 0;
  for (const g of groupsList) {
    g.refError = '';
    const refs = Array.isArray(g.refImagePaths) ? g.refImagePaths : [];
    const targetItems = (g.items || []).filter((it) => {
      if (!it.prompt || !it.prompt.trim() || it.selected === false) return false;
      if (isQueuedElsewhere(it, engine)) { queued += 1; return false; }
      if (forceRerunDone) return true;
      return it.status !== 'done';
    });
    for (const it of targetItems) {
      it.status = 'pending';
      it.errorMsg = '';
      tasks.push({
        id: it.id,
        seq: it.seq || '未命名',
        prompt: it.prompt,
        groupLabel: groupFolderLabel(g),
        refImagePaths: [...refs],
        noRef: refs.length === 0,
        forceRerun: Boolean(forceRerunDone),
        keepOld: Boolean(forceRerunDone)
      });
    }
  }
  if (tasks.length === 0 && queued > 0) {
    showToast('这些词已经在排队或正在出图，不重复添加');
    return;
  }
  if (tasks.length === 0) {
    showToast(forceRerunDone ? '选中的工作组里还没有可运行的提示词！' : '所选词条已全部出图完成（只重画一张点那行的「↻ 重跑」，整组重画点「↻ 全重跑」）', true);
    return;
  }
  schedulePersistBuiltinGroups();
  renderGroups();

  await sendFlowPageTasks(engine, tasks);
}

/** 只跑这一格：已完成的也重画，不看有没有打勾 */
async function runOneCell(g, item, engine = flowPageEngine()) {
  if (['pending', 'running'].includes(item.status) && state.liveFlowTasks.has(String(item.id))) {
    showToast('这条已经在排队或正在出图，不重复添加');
    return;
  }
  const refs = Array.isArray(g.refImagePaths) ? g.refImagePaths : [];
  g.refError = '';
  item.status = 'pending';
  item.errorMsg = '';
  schedulePersistBuiltinGroups();
  renderGroups();
  await sendFlowPageTasks(engine, [{
    id: item.id,
    seq: item.seq || '未命名',
    prompt: item.prompt,
    groupLabel: groupFolderLabel(g),
    refImagePaths: [...refs],
    noRef: refs.length === 0,
    forceRerun: true,
    keepOld: true
  }]);
}

// 同步表格
document.getElementById('btn-sync-sheet').addEventListener('click', async () => {
  const btn = document.getElementById('btn-sync-sheet');
  btn.disabled = true;
  btn.textContent = '同步中...';
  try {
    const data = await window.flowAPI.fetchSheetTasks({
      spreadsheetId: state.config.spreadsheetId,
      sheetName: state.config.sheetName,
      assignee: state.config.assignee,
      groupSize: Number(state.config.groupSize) || 20
    });
    state.groups = data.groups || [];
    const summaryEl = document.getElementById('workspace-summary');
    if (summaryEl) summaryEl.textContent = `已同步 ${data.totalMatched} 条（共 ${state.groups.length} 组，按行号倒序排列），请勾选需要生成的组并绑定底图。`;
    renderGroups();
    appendLog({ time: new Date().toTimeString().slice(0, 8), level: 'success', message: `成功同步表格，共 ${data.totalMatched} 条，分成 ${state.groups.length} 组。` });
  } catch (err) {
    appendLog({ time: new Date().toTimeString().slice(0, 8), level: 'error', message: `同步表格失败: ${err.message}` });
    alert('同步表格失败：' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '同步外部表格';
  }
});

// 开始批量出图（支持同时运行选中的内置工作组 + 外部表格组）
document.getElementById('btn-start-batch').addEventListener('click', async () => {
  const selectedBuiltin = state.builtinGroups.filter((g) => state.selectedGroupIds.has(g.id));
  const selectedSheet = state.groups.filter((g) => state.selectedGroupIds.has(g.id));
  if (selectedBuiltin.length === 0 && selectedSheet.length === 0) {
    alert('请先勾选至少 1 个需要生成的工作组！');
    return;
  }

  const engine = flowPageEngine();
  const tasks = [];
  for (const g of selectedBuiltin) {
    g.refError = '';
    const refs = Array.isArray(g.refImagePaths) ? g.refImagePaths : [];
    for (const it of g.items || []) {
      if (!it.prompt || !it.prompt.trim() || it.selected === false || it.status === 'done' || isQueuedElsewhere(it, engine)) continue;
      it.status = 'pending';
      it.errorMsg = '';
      tasks.push({
        id: it.id,
        seq: it.seq || '未命名',
        prompt: it.prompt,
        groupLabel: groupFolderLabel(g),
        refImagePaths: [...refs],
        noRef: refs.length === 0
      });
    }
  }
  for (const g of selectedSheet) {
    const refImagePath = state.config.groupRefMap[g.id];
    if (!refImagePath) {
      alert(`第 ${g.groupIndex} 组 (${g.rangeLabel}) 还没有绑定底图，请先拖入底图！`);
      return;
    }
    for (const item of g.items) {
      tasks.push({
        id: item.rowNumber,
        seq: item.seq,
        prompt: item.prompt,
        groupLabel: g.id,
        refImagePath
      });
    }
  }

  if (tasks.length === 0) {
    alert('勾选的工作组里还没有有效提示词！');
    return;
  }

  schedulePersistBuiltinGroups();
  renderGroups();
  await sendFlowPageTasks(engine, tasks);
});

document.getElementById('btn-append-batch').addEventListener('click', async () => {
  const selectedBuiltin = state.builtinGroups.filter((g) => state.selectedGroupIds.has(g.id));
  await runBuiltinGroups(selectedBuiltin, false, true);
});

document.getElementById('btn-stop-batch').addEventListener('click', async () => {
  const stopBtn = document.getElementById('btn-stop-batch');
  stopBtn.disabled = true;
  stopBtn.textContent = '正在停止...';
  await stopFlowEngines(['flow', 'gemini'].filter(isFlowEngineRunning));
});

async function stopFlowEngines(engines) {
  try {
    await Promise.all(engines.map((e) => (e === 'gemini' ? window.flowAPI.imagePool('gemini', 'stop-batch') : window.flowAPI.stopBatch())));
  } catch (err) {
    showToast(`停止时出错：${err.message}`, true);
    engines.forEach(finishFlowEngine);
  }
}

document.getElementById('btn-open-output').addEventListener('click', () => {
  window.flowAPI.openPath(state.config.outputDir);
});

// 添加账号（留空备注自动按 Flow-01, Flow-02 顺序起名）
document.getElementById('btn-add-account').addEventListener('click', async () => {
  const nameInput = document.getElementById('acc-name');
  const name = nameInput.value.trim() || getNextAutoName(state.config?.accounts, 'Flow');
  const rawCookie = document.getElementById('acc-cookie').value.trim();
  const cooldownHours = Number(document.getElementById('acc-cooldown').value) || 24;
  let cookiesJson = '';
  if (rawCookie) {
    try {
      cookiesJson = JSON.stringify(JSON.parse(rawCookie));
    } catch {
      showToast('Cookie JSON 格式不正确，请检查是否完整复制！', true);
      return;
    }
  }
  state.config.accounts = await window.flowAPI.addAccount({ name, cookiesJson, cooldownHours });
  nameInput.value = '';
  nameInput.placeholder = `留空自动命名为：${getNextAutoName(state.config.accounts, 'Flow')}`;
  document.getElementById('acc-cookie').value = '';
  renderAccounts();
  showToast(`已添加 Flow 账号：${name}`);
});

// 保存设置
document.getElementById('btn-save-settings').addEventListener('click', async () => {
  const res = await window.flowAPI.saveConfig({
    spreadsheetId: document.getElementById('cfg-sheet-id').value.trim(),
    sheetName: document.getElementById('cfg-sheet-name').value.trim(),
    assignee: document.getElementById('cfg-assignee').value.trim(),
    groupSize: Number(document.getElementById('cfg-group-size').value) || 20,
    batchSubmitSize: Number(document.getElementById('cfg-batch-submit').value) || 5,
    flowUnusualCooldownHours: Math.max(0.25, Math.min(8, Number(document.getElementById('cfg-unusual-cooldown')?.value) || 1)),
    groupByDate: document.getElementById('cfg-group-by-date').checked,
    flowUrl: document.getElementById('cfg-flow-url').value.trim(),
    outputDir: document.getElementById('cfg-output-dir').value.trim()
  });
  state.config = res.config;
  renderSettings();
  updateSidebarStats();
  alert('设置已保存！');
});

document.getElementById('btn-pick-output-dir').addEventListener('click', async () => {
  const dir = await window.flowAPI.selectDir('选择成品图片输出目录');
  if (dir) {
    const res = await window.flowAPI.saveConfig({ outputDir: dir });
    state.config = res.config;
    renderSettings();
  }
});

// 换缓存位置：主进程会把账号登录状态一起搬过去，搬完才切换
async function changeCacheDir(dir) {
  const btns = ['btn-pick-cache-dir', 'btn-reset-cache-dir', 'btn-clean-cache'].map((id) => document.getElementById(id));
  const label = btns[0].textContent;
  btns.forEach((b) => { b.disabled = true; });
  btns[0].textContent = '搬移中...';
  try {
    const res = await window.flowAPI.changeCacheDir(dir);
    state.config.cacheDir = res.config.cacheDir;
    document.getElementById('cfg-cache-dir').value = res.config.cacheDir || '默认位置';
    if (res.same) showToast('已经在这个位置了，不用搬');
    else {
      const tail = res.leftover ? '。旧位置有少量文件没删掉，不影响使用' : '';
      showToast(res.moved ? `已换到 ${res.dir}，${res.moved} 个账号的登录状态一起搬过去了${tail}` : `已换到 ${res.dir}`);
    }
  } catch (e) {
    showToast(`没有换成，账号还在原来的位置：${String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'error');
  } finally {
    btns.forEach((b) => { b.disabled = false; });
    btns[0].textContent = label;
  }
}

document.getElementById('btn-pick-cache-dir').addEventListener('click', async () => {
  const dir = await window.flowAPI.selectDir('选择浏览器缓存存放目录（建议选 D/E 盘，不要选 Toki 的安装文件夹）');
  if (dir) await changeCacheDir(dir);
});

document.getElementById('btn-reset-cache-dir').addEventListener('click', () => changeCacheDir(''));

function formatBytesMB(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

document.getElementById('btn-refresh-cache').addEventListener('click', async () => {
  const btn = document.getElementById('btn-refresh-cache');
  btn.disabled = true;
  btn.textContent = '统计中...';
  try {
    const res = await window.flowAPI.getCacheStats();
    document.getElementById('cache-size-text').textContent = `当前浏览器缓存总占用：${formatBytesMB(res.bytes)}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '统计大小';
  }
});

document.getElementById('btn-clean-cache').addEventListener('click', async () => {
  const btn = document.getElementById('btn-clean-cache');
  btn.disabled = true;
  btn.textContent = '清理中...';
  try {
    const res = await window.flowAPI.cleanCache();
    document.getElementById('cache-size-text').textContent = `已释放 ${formatBytesMB(res.freedBytes)}，剩余登录态占用：${formatBytesMB(res.remainBytes)}`;
    showToast(`清理完成！共释放 ${formatBytesMB(res.freedBytes)} 垃圾缓存（所有账号登录态已保留）`);
  } finally {
    btn.disabled = false;
    btn.textContent = '清理缓存（保留登录态）';
  }
});

document.getElementById('btn-clear-logs').addEventListener('click', () => {
  document.getElementById('logs-container').innerHTML = '';
});

// 监听后端推送
window.flowAPI.onLog(appendLog);

window.flowAPI.onTaskUpdate((ev) => { noteEvent(ev); applyTaskUpdate(ev); });

function applyTaskUpdate({ taskId, status, info }) {
  if (status === 'done' && info) forgetThumb(info);
  const gptItem = state.gptTasks.find((t) => t.id === taskId);
  if (gptItem) {
    gptItem.status = status;
    if (status === 'done' && info) gptItem.filePath = info;
    gptItem.errorMsg = status === 'failed' ? info || '生图失败' : '';
    renderSoon('gpt', renderGptPreview);
  }
  for (const batch of state.lvBatches) {
    const lvItem = batch.shots.find((t) => t.id === taskId);
    if (lvItem) {
      lvItem.status = status;
      if (status === 'done' && info) lvItem.filePath = info;
      lvItem.errorMsg = status === 'failed' ? info || '生图失败' : '';
      renderSoon('lv', () => { renderLvBatchTabs(); renderLvShots(); });
      break;
    }
  }
  for (const g of state.builtinGroups) {
    const cell = (g.items || []).find((it) => it.id === taskId);
    if (cell) {
      cell.status = status;
      if (status === 'done' && info) {
        cell.filePath = info;
        cell.errorMsg = '';
        g.refError = '';
      } else if (status === 'failed') {
        cell.errorMsg = info || '生图失败';
        if (info && /拒绝上传底图|未能挂载全部底图|缺少本地底图/.test(info)) {
          g.refError = info;
        }
      } else if (status === 'running' || status === 'pending') {
        cell.errorMsg = '';
      }
      schedulePersistBuiltinGroups();
      renderSoon('groups', renderGroups, isTyping);
      break;
    }
  }
  const row = document.getElementById(`task-row-${taskId}`);
  if (row) {
    const labelMap = { running: '生成中', done: '已完成', failed: '失败' };
    const cell = row.querySelector('.task-status');
    (cell.querySelector('span') || cell).textContent = labelMap[status] || status;
    cell.className = `task-status st-${status}`;
  }
}

window.flowAPI.onAccountsUpdated((accounts) => {
  state.config.accounts = accounts;
  renderAccounts();
});

// 停止或异常结束后，把还卡在「生成中」的格子退回「待生成」（Flow 和 GPT 各管各的，互不影响）
function resetStuckRunning(engine) {
  let changedGroups = false;
  let changedLv = false;
  let changedGpt = false;
  const isGptId = (id) => String(id || '').startsWith('lv_hero_');
  const isMine = (id) => (state.liveFlowTasks.get(String(id)) === 'gemini') === (engine === 'gemini');
  if (engine === 'flow' || engine === 'gemini') {
    for (const g of state.builtinGroups || []) {
      for (const it of g.items || []) {
        if (it.status === 'running' && isMine(it.id)) { it.status = 'pending'; changedGroups = true; }
      }
    }
    document.querySelectorAll('.task-status.st-running').forEach((el) => {
      const row = el.closest('[id^="task-row-"]');
      if (!isMine(row ? row.id.slice('task-row-'.length) : '')) return;
      el.textContent = '待生成';
      el.className = 'task-status st-pending';
    });
  }
  for (const batch of engine === 'gemini' ? [] : state.lvBatches || []) {
    for (const shot of batch.shots || []) {
      if (shot.status !== 'running') continue;
      if ((engine === 'gpt') === isGptId(shot.id)) { shot.status = 'pending'; changedLv = true; }
    }
  }
  if (engine === 'gpt') {
    for (const t of state.gptTasks || []) {
      if (t.status === 'running') { t.status = 'pending'; changedGpt = true; }
    }
  }
  try {
    if (changedGroups) { schedulePersistBuiltinGroups(); renderGroups(); }
    if (changedLv) { renderLvBatchTabs(); renderLvShots(); }
    if (changedGpt) renderGptPreview();
  } catch (e) {
    console.warn('resetStuckRunning render failed', e);
  }
}

window.flowAPI.onStateChange((ev) => {
  if (/login-(window-)?closed$/.test(ev.type)) nextBulkLogin(ev.accountId);
  if (ev.stopReason) showToast(ev.stopReason, true);
  if (ev.type === 'batch-finished') {
    finishFlowEngine('flow');
    document.getElementById('btn-lv-stop-flow').classList.add('hidden');
    document.getElementById('btn-lv-run-flow').classList.remove('hidden');
  }
  if (ev.type === 'gemini-batch-finished') finishFlowEngine('gemini');
  if (ev.type === 'gemini-login-state') showToast(ev.ok ? 'Gemini 登录成功，可以关掉登录窗口了' : '还没登录上，请在打开的窗口里用谷歌账号登录一次', !ev.ok);
  if (ev.type === 'arena-login-state') showToast(ev.ok ? 'Arena 登录成功，已保存' : 'Arena 还没登录上，请再点一次「登录」', !ev.ok);
  if (ev.type === 'gpt-batch-finished') {
    state.gptRunning = false;
    resetStuckRunning('gpt');
    document.getElementById('btn-lv-stop-gpt').classList.add('hidden');
    document.getElementById('btn-lv-gen-hero').classList.remove('hidden');
    document.getElementById('btn-gpt-stop').classList.add('hidden');
    document.getElementById('btn-gpt-start').textContent = '▶ 添加并生图';
    updateTitlebarStatus();
  }
});

window.flowAPI.onGptAccountsUpdated((list) => {
  state.config.gptAccounts = list;
  renderWebPool('gpt');
});
window.flowAPI.onGeminiAccountsUpdated((list) => {
  state.config.geminiAccounts = list;
  renderWebPool('gemini');
});
window.flowAPI.onArenaAccountsUpdated((list) => {
  state.config.arenaAccounts = list;
  renderWebPool('arena');
});

window.flowAPI.onGptImageReady((ev) => { noteEvent(ev); applyGptImage(ev); });

function applyGptImage({ taskId, seq, filePath }) {
  forgetThumb(filePath);
  const gptItem = state.gptTasks.find((t) => t.id === taskId);
  if (gptItem) {
    gptItem.status = 'done';
    gptItem.filePath = filePath;
    renderSoon('gpt', renderGptPreview);
  }
  if (String(taskId).startsWith('lv_hero_')) {
    const targetBatchId = lvHeroTaskBatchMap.get(taskId) || state.lvActiveBatchId;
    const batch = state.lvBatches.find((b) => b.id === targetBatchId) || getActiveLvBatch();
    batch.heroGallery.push({ seq, filePath });
    if (batch.selectedHeroPaths.length === 0) {
      batch.selectedHeroPaths.push(filePath);
    }
    renderLvBatchTabs();
    if (batch.id === state.lvActiveBatchId) {
      renderLvHeroGallery();
    }
  }
}

// ---------------- 粘贴词智能拆条逻辑 ----------------
function parsePastedPrompts(rawText) {
  const text = (rawText || '').trim();
  if (!text) return [];

  const results = [];
  const tagRegex = /\[(生图|Flow生图|gpt生图)\]/gi;
  const sceneHeaderRegex = /^(?:#+\s*)?(?:分镜\s*[一二三四五六七八九十百\d]+|镜头\s*[一二三四五六七八九十百\d]+|第\s*[一二三四五六七八九十百\d]+\s*(?:分镜|镜头|镜)|(?:Scene|Shot)\s*\d+)(?:\s*[：:|\-—\s].*)?$/i;

  if (tagRegex.test(text)) {
    // 1. 按 [生图] / [Flow生图] / [gpt生图] 拆分
    const parts = text.split(/\[(?:生图|Flow生图|gpt生图)\]/i).slice(1);
    parts.forEach((part, idx) => {
      // 剥离末尾附带的诸如 "09 | 暖赭金色" 或 "**人物2**" 或 "---" 小标题
      const cleanedBlock = part
        .replace(/\n\s*(?:\*{0,2}(?:人物|角色|图)\s*\d+\*{0,2}|\d{1,3}\s*\|[^\n]*|---+)\s*$/gi, '')
        .trim();
      const lines = cleanedBlock.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const joined = lines.join(' ');
      if (!joined) return;

      let prompt = joined;
      let seq = `词_${String(idx + 1).padStart(2, '0')}`;
      const pipeIdx = joined.lastIndexOf('|');
      if (pipeIdx > 0) {
        let afterPipe = joined.slice(pipeIdx + 1).trim();
        // 若末尾 .png 后还残留多余文字，精确截断到扩展名为止
        const extMatch = afterPipe.match(/^(.+?\.(?:png|jpe?g|webp))/i);
        if (extMatch) afterPipe = extMatch[1].trim();
        if (afterPipe && afterPipe.length <= 80) {
          prompt = joined.slice(0, pipeIdx).trim();
          seq = afterPipe.replace(/\.(png|jpg|jpeg|webp)$/i, '').trim() || seq;
        }
      }
      results.push({ id: `paste_${idx + 1}`, seq, prompt });
    });
    return results;
  }

  // 2. 检查是否包含「分镜一 / 镜头1 / **镜头一** / 【镜头一】 / Scene 1」等分镜标记（每个分镜内部允许有多个空行段落，也支持标题和正文写在同一行）
  const rawLines = text.split(/\r?\n/);
  const headerLineRegex = /^[\s#*【\[]*((?:分镜|镜头)\s*[一二三四五六七八九十百\d]+|第\s*[一二三四五六七八九十百\d]+\s*(?:分镜|镜头|镜)|(?:Scene|Shot)\s*\d+)(?:[\s\]】*：:|\-—]+(.*))?$/i;
  const hasSceneHeaders = rawLines.some((l) => headerLineRegex.test(l.trim()));

  if (hasSceneHeaders) {
    let currentTitle = '';
    let currentPrefix = '';
    let currentRest = '';
    let currentBody = [];

    const flushScene = () => {
      let bodyText = currentBody.join('\n').trim();
      let titleForSeq = currentTitle;
      if (!bodyText && currentRest) {
        bodyText = currentRest;
        titleForSeq = currentPrefix || `分镜_${results.length + 1}`;
      }
      if (!bodyText) return;
      const safeTitle = (titleForSeq || `分镜_${results.length + 1}`)
        .replace(/[\[\]【】*#]+/g, '')
        .replace(/[\\/:*?"<>|\s]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 36);
      results.push({
        id: `paste_${results.length + 1}`,
        seq: safeTitle || `分镜_${results.length + 1}`,
        prompt: bodyText
      });
    };

    for (const line of rawLines) {
      const trimmed = line.trim();
      const m = trimmed.match(headerLineRegex);
      if (m) {
        flushScene();
        const prefix = (m[1] || '').trim();
        const rest = (m[2] || '').replace(/^[\s\]】*：:|\-—]+/, '').trim();
        currentPrefix = prefix;
        currentRest = rest;
        if (rest && rest.length > 25) {
          currentTitle = prefix;
          currentBody = [rest];
        } else {
          currentTitle = rest ? `${prefix}_${rest}` : prefix;
          currentBody = [];
        }
      } else if (trimmed) {
        currentBody.push(trimmed);
      }
    }
    flushScene();
    return results;
  }

  // 3. 既没有 [生图] 也没有分镜标题时，按空行段落拆分
  const blocks = text.split(/\r?\n\s*\r?\n+/).map((b) => b.trim()).filter(Boolean);
  blocks.forEach((b) => {
    if (/^\d{1,3}\s*\|[^\n]{1,30}$/.test(b)) return;
    const lines = b.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1 && /^\d{1,3}\s*\|/.test(lines[0])) {
      lines.shift();
    }
    const joined = lines.join(' ');
    if (!joined) return;

    let prompt = joined;
    let seq = `词_${String(results.length + 1).padStart(2, '0')}`;
    const pipeIdx = joined.lastIndexOf('|');
    if (pipeIdx > 0) {
      const afterPipe = joined.slice(pipeIdx + 1).trim();
      if (afterPipe && afterPipe.length <= 60) {
        prompt = joined.slice(0, pipeIdx).trim();
        seq = afterPipe.replace(/\.(png|jpg|jpeg|webp)$/i, '').trim() || seq;
      }
    }
    results.push({ id: `paste_${results.length + 1}`, seq, prompt });
  });

  return results;
}

// ---------------- ChatGPT / Gemini / Arena 账号池渲染与操作 ----------------
const WEB_POOLS = {
  gpt: { key: 'gptAccounts', label: 'ChatGPT', short: 'GPT', prefix: '免费', concurrencyKey: 'gptConcurrency', defaultConcurrency: 4, empty: '暂无 ChatGPT 账号，可在上方手动添加，或点右上角「批量导入」。' },
  gemini: { key: 'geminiAccounts', label: 'Gemini', short: 'Gemini', prefix: 'Gemini', concurrencyKey: 'geminiConcurrency', defaultConcurrency: 2, empty: '暂无 Gemini 账号。点上方「+ 添加」，再点账号右边的「登录」，用谷歌账号登录一次就会记住。' },
  arena: { key: 'arenaAccounts', label: 'Arena', short: 'Arena', prefix: 'Arena', empty: '暂无 Arena 账号。点上方「+ 添加」，再点账号右边的「登录」，在打开的窗口里自己登录，登录好关掉窗口就会记住。' }
};

document.querySelectorAll('.pool-tab[data-pool]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.pool-tab[data-pool]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.dataset.pool;
    for (const pool of ['flow', 'gpt', 'gemini', 'arena']) document.getElementById(`pool-panel-${pool}`).classList.toggle('hidden', target !== pool);
  });
});

function renderWebPool(engine) {
  const pool = WEB_POOLS[engine];
  const container = document.getElementById(`${engine}-accounts-container`);
  const accounts = state.config?.[pool.key] || [];
  const countBadge = document.getElementById(`pool-tab-${engine}-count`);
  if (countBadge) countBadge.textContent = accounts.length;
  updateSidebarStats();

  if (accounts.length === 0) {
    container.innerHTML = `<div class="empty-box" style="border:none;">${pool.empty}</div>`;
    return;
  }

  container.innerHTML = '';
  accounts.forEach((acc) => {
    const st = getAccountBadge(acc);
    const row = document.createElement('div');
    row.className = 'acc-row';
    row.innerHTML = `
      <div class="acc-row-left">
        <span class="acc-row-name">${escapeHtml(acc.name)}</span>
        <span class="badge ${st.cls}">${st.text}</span>
        <span class="acc-row-meta" title="${escapeHtml(st.isCool ? acc.cooldownReason || '' : '')}">已出 ${acc.generatedCount || 0} 张 · ${accountSource(acc)} · ${escapeHtml(st.isCool ? cooldownNote(acc, pool.short) : `冷却 ${acc.cooldownHours || 24}h`)}</span>
      </div>
      <div class="acc-row-actions">
        <button class="btn small primary" data-act="login" title="打开登录窗口">登录</button>
        <button class="btn small secondary" data-act="edit" title="更新 Cookie / 改名">Cookie/改名</button>
        ${st.isCool || st.isInvalid ? '<button class="btn small secondary" data-act="reset" title="立即清除冷却恢复可用">恢复</button>' : ''}
        <button class="btn small danger" data-act="del" title="删除此账号">删除</button>
      </div>
    `;

    row.querySelector('[data-act="login"]').addEventListener('click', async () => {
      try {
        const res = await window.flowAPI.imagePool(engine, 'open-login', acc.id);
        state.config[pool.key] = res[pool.key];
        renderWebPool(engine);
      } catch (err) {
        showToast(`打开 ${pool.short} 登录窗口失败：${err.message}`, true);
      }
    });

    row.querySelector('[data-act="edit"]').addEventListener('click', () => {
      openEditAccountModal(engine, acc);
    });

    const resetBtn = row.querySelector('[data-act="reset"]');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        state.config[pool.key] = await window.flowAPI.imagePool(engine, 'clear-cooldown', acc.id);
        renderWebPool(engine);
      });
    }

    row.querySelector('[data-act="del"]').addEventListener('click', async () => {
      state.config[pool.key] = await window.flowAPI.imagePool(engine, 'delete-account', acc.id);
      renderWebPool(engine);
    });

    container.appendChild(row);
  });
}

let editingAccountTarget = null;

// 谷歌登录必需的 Cookie；有些导出工具会漏掉不带 Secure 的那几个，贴进来也登录不了
function missingGoogleCookies(cookiesJson) {
  const data = JSON.parse(cookiesJson);
  const names = new Set((Array.isArray(data) ? data : []).filter((c) => c && c.value && /(^|\.)google\.com$/.test(String(c.domain || ''))).map((c) => c.name));
  return ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'].filter((n) => !names.has(n));
}
const googleCookieError = (missing) => `这份 Cookie 缺少 ${missing.join('、')}，登录不了 Gemini。建议 Cookie 留空，点「登录」用谷歌账号登录一次`;

function openEditAccountModal(poolType, acc) {
  editingAccountTarget = { poolType, id: acc.id };
  document.getElementById('edit-acc-title').textContent = `修改 ${WEB_POOLS[poolType] ? WEB_POOLS[poolType].label : 'Flow'} 账号：${acc.name}`;
  document.getElementById('edit-acc-name').value = acc.name;
  document.getElementById('edit-acc-cooldown').value = acc.cooldownHours || 24;
  document.getElementById('edit-acc-cookie').value = '';
  document.getElementById('edit-account-modal').classList.remove('hidden');
}

document.getElementById('btn-close-edit-acc').addEventListener('click', () => {
  document.getElementById('edit-account-modal').classList.add('hidden');
});

document.getElementById('btn-save-edit-acc').addEventListener('click', async () => {
  if (!editingAccountTarget) return;
  const name = document.getElementById('edit-acc-name').value.trim();
  const cooldownHours = Number(document.getElementById('edit-acc-cooldown').value) || 24;
  const rawCookie = document.getElementById('edit-acc-cookie').value.trim();

  let cookiesJson = undefined;
  if (rawCookie) {
    try {
      cookiesJson = JSON.stringify(JSON.parse(rawCookie));
    } catch {
      showToast('Cookie JSON 格式不正确，请检查是否完整复制！', true);
      return;
    }
  }

  if (cookiesJson && editingAccountTarget.poolType === 'gemini') {
    const missing = missingGoogleCookies(cookiesJson);
    if (missing.length) return showToast(googleCookieError(missing), true);
  }
  const payload = { id: editingAccountTarget.id, name, cooldownHours, cookiesJson };
  const webPool = WEB_POOLS[editingAccountTarget.poolType];
  if (webPool) {
    state.config[webPool.key] = await window.flowAPI.imagePool(editingAccountTarget.poolType, 'update-account', payload);
    renderWebPool(editingAccountTarget.poolType);
  } else {
    state.config.accounts = await window.flowAPI.updateAccount(payload);
    renderAccounts();
  }
  document.getElementById('edit-account-modal').classList.add('hidden');
  showToast('账号信息已更新！');
});

async function exportPool(engine, label, run) {
  const btn = document.getElementById(`btn-export-${engine}-pool`);
  btn.disabled = true;
  btn.textContent = '导出中...';
  try {
    const res = await run();
    if (res.canceled) return;
    const warn = res.noLogin.length ? `\n\n其中 ${res.noLogin.length} 个没有登录，导回来后要重新登录：\n${res.noLogin.join('、')}` : '';
    alert(`已导出 ${res.exported} 个 ${label} 账号：\n${res.file}${warn}\n\n文件里有登录资料，拿到它的人就能用你的账号，请保管好。`);
  } catch (e) {
    showToast(String(e.message || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''), true);
  } finally {
    btn.disabled = false;
    btn.textContent = '导出账号';
  }
}
window.flowAPI.onExportProgress(({ engine, done, total }) => {
  const btn = document.getElementById(`btn-export-${engine}-pool`);
  if (btn.disabled) btn.textContent = `导出中 ${done}/${total}`; // 进度偶尔比结果晚到，导出完了就不再改字
});
document.getElementById('btn-export-flow-pool').addEventListener('click', () => exportPool('flow', 'Flow', () => window.flowAPI.exportFlowAccounts()));

for (const [engine, pool] of Object.entries(WEB_POOLS)) {
  const $ = (id) => document.getElementById(id);

  $(`btn-check-${engine}-pool`).addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '检测中...';
    try {
      state.config[pool.key] = await window.flowAPI.imagePool(engine, 'check-pool');
      renderWebPool(engine);
      showToast(`${pool.label} 号池检测完成！`);
    } finally {
      btn.disabled = false;
      btn.textContent = '检测状态';
    }
  });

  $(`btn-export-${engine}-pool`).addEventListener('click', () => exportPool(engine, pool.label, () => window.flowAPI.imagePool(engine, 'export-accounts')));

  $(`btn-add-${engine}-account`).addEventListener('click', async () => {
    const nameInput = $(`${engine}-acc-name`);
    const name = nameInput.value.trim() || getNextAutoName(state.config?.[pool.key], pool.prefix);
    const rawCookie = $(`${engine}-acc-cookie`).value.trim();
    const cooldownHours = Number($(`${engine}-acc-cooldown`).value) || 24;
    let cookiesJson = '';
    if (rawCookie) {
      try {
        cookiesJson = JSON.stringify(JSON.parse(rawCookie));
      } catch {
        showToast('Cookie JSON 格式不正确，请检查是否完整复制！', true);
        return;
      }
    }
    if (cookiesJson && engine === 'gemini') {
      const missing = missingGoogleCookies(cookiesJson);
      if (missing.length) return showToast(googleCookieError(missing), true);
    }
    state.config[pool.key] = await window.flowAPI.imagePool(engine, 'add-account', { name, cookiesJson, cooldownHours });
    nameInput.value = '';
    nameInput.placeholder = `留空自动命名为：${getNextAutoName(state.config[pool.key], pool.prefix)}`;
    $(`${engine}-acc-cookie`).value = '';
    renderWebPool(engine);
    showToast(`已添加 ${pool.short} 账号：${name}`);
  });

  if (pool.concurrencyKey) $(`${engine}-concurrency`).addEventListener('change', async (e) => {
    const val = Math.max(1, Math.min(12, Number(e.target.value) || pool.defaultConcurrency));
    e.target.value = val;
    const res = await window.flowAPI.saveConfig({ [pool.concurrencyKey]: val });
    state.config = res.config;
    showToast(`${pool.short} 并发窗口数已保存为：${val}`);
  });
}

document.getElementById('btn-check-flow-pool').addEventListener('click', async () => {
  const btn = document.getElementById('btn-check-flow-pool');
  btn.disabled = true;
  btn.textContent = '检测中...';
  try {
    state.config.accounts = await window.flowAPI.checkFlowPool();
    renderAccounts();
    showToast('Google Flow 号池检测完成！');
  } finally {
    btn.disabled = false;
    btn.textContent = '检测状态';
  }
});

// ---------------- 长口播多批次流水线逻辑 ----------------
const lvHeroTaskBatchMap = new Map();

function createLvBatch(seqNum) {
  return {
    id: `lvb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: `第${seqNum}组`,
    folderName: `长口播批次_${seqNum}`,
    rawInput: '',
    heroCount: 1,
    initRefPaths: [],
    shots: [],
    heroIndex: 0,
    heroGallery: [],
    selectedHeroPaths: []
  };
}

function getActiveLvBatch() {
  if (state.lvBatches.length === 0) {
    const first = createLvBatch(state.lvBatchSeq++);
    state.lvBatches.push(first);
    state.lvActiveBatchId = first.id;
  }
  let active = state.lvBatches.find((b) => b.id === state.lvActiveBatchId);
  if (!active) {
    active = state.lvBatches[0];
    state.lvActiveBatchId = active.id;
  }
  return active;
}

function switchLvBatch(batchId) {
  if (state.lvActiveBatchId === batchId) return;
  state.lvActiveBatchId = batchId;
  renderActiveLvBatch();
}

function renderLvBatchTabs() {
  const container = document.getElementById('lv-batch-tabs');
  if (!container) return;
  getActiveLvBatch();
  container.innerHTML = '';
  state.lvBatches.forEach((b) => {
    const total = b.shots.length;
    const done = b.shots.filter((s) => s.status === 'done').length;
    const running = b.shots.filter((s) => s.status === 'running').length;
    const failed = b.shots.filter((s) => s.status === 'failed').length;
    let badge = '空';
    if (total > 0) {
      if (running > 0) badge = `生成中 ${done}/${total}`;
      else if (done === total) badge = `已完成 ${done}/${total}`;
      else if (failed > 0) badge = `${done}/${total} · 失败 ${failed}`;
      else badge = `${total} 镜`;
    } else if (b.heroGallery.length > 0) {
      badge = `${b.heroGallery.length} 图`;
    }
    const tab = document.createElement('div');
    tab.className = `lv-batch-tab ${b.id === state.lvActiveBatchId ? 'active' : ''}`;
    tab.innerHTML = `
      <span>${escapeHtml(b.name)} (${badge})</span>
      <button class="lv-batch-close" title="关闭/移除此组">✕</button>
    `;
    tab.addEventListener('click', (e) => {
      if (e.target.classList.contains('lv-batch-close')) return;
      switchLvBatch(b.id);
    });
    tab.querySelector('.lv-batch-close').addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.lvBatches.length === 1) {
        const idx = state.lvBatches.indexOf(b);
        state.lvBatches[idx] = createLvBatch(state.lvBatchSeq++);
        state.lvActiveBatchId = state.lvBatches[idx].id;
      } else {
        const idx = state.lvBatches.findIndex((x) => x.id === b.id);
        state.lvBatches.splice(idx, 1);
        if (state.lvActiveBatchId === b.id) {
          state.lvActiveBatchId = state.lvBatches[Math.max(0, idx - 1)].id;
        }
      }
      renderActiveLvBatch();
    });
    container.appendChild(tab);
  });
}

function renderActiveLvBatch() {
  const batch = getActiveLvBatch();
  document.getElementById('lv-folder-name').value = batch.folderName;
  document.getElementById('lv-hero-count').value = batch.heroCount || 1;
  document.getElementById('lv-input').value = batch.rawInput || '';
  renderLvBatchTabs();
  renderLvInitRefs();
  renderLvShots();
  renderLvHeroGallery();
}

document.getElementById('btn-lv-new-batch').addEventListener('click', () => {
  const next = createLvBatch(state.lvBatchSeq++);
  state.lvBatches.push(next);
  state.lvActiveBatchId = next.id;
  renderActiveLvBatch();
  showToast(`已新建「${next.name}」，可以继续粘词/抽首图，上一组在后台照常运行！`);
});

document.getElementById('lv-folder-name').addEventListener('input', (e) => {
  const batch = getActiveLvBatch();
  batch.folderName = e.target.value.trim() || batch.name;
});

document.getElementById('lv-hero-count').addEventListener('input', (e) => {
  const batch = getActiveLvBatch();
  batch.heroCount = Math.max(1, Math.min(10, Number(e.target.value) || 1));
});

function renderLvInitRefs() {
  const batch = getActiveLvBatch();
  const listEl = document.getElementById('lv-init-refs-list');
  listEl.innerHTML = '';
  batch.initRefPaths.forEach((filePath, idx) => {
    const fileName = filePath.split(/[/\\]/).pop();
    const chip = document.createElement('div');
    chip.className = 'selected-ref-pill';
    chip.style.maxWidth = '190px';
    chip.innerHTML = `${thumbImg(filePath, `alt="${escapeHtml(fileName)}"`)}<span>${escapeHtml(fileName)}</span><button class="ref-chip-remove" title="移除">✕</button>`;
    chip.querySelector('.ref-chip-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      batch.initRefPaths.splice(idx, 1);
      renderLvInitRefs();
    });
    listEl.appendChild(chip);
  });
  showThumbs(listEl);
}

function renderLvShots() {
  const batch = getActiveLvBatch();
  const list = document.getElementById('lv-shots-list');
  const summaryEl = document.getElementById('lv-shots-summary');
  const doneCount = batch.shots.filter((s) => s.status === 'done').length;
  const failCount = batch.shots.filter((s) => s.status === 'failed').length;
  if (summaryEl) {
    summaryEl.textContent = `${batch.shots.length} 个镜头 · 完成 ${doneCount} · 失败 ${failCount}`;
  }
  list.innerHTML = '';
  if (batch.shots.length === 0) {
    list.innerHTML = '<div class="muted" style="padding:14px;text-align:center;">暂无镜头，在上方粘入整段分镜词即可自动拆条。</div>';
    return;
  }
  batch.shots.forEach((shot, idx) => {
    const row = document.createElement('div');
    row.className = 'task-row';
    row.id = `task-row-${shot.id}`;
    const checked = idx === batch.heroIndex ? 'checked' : '';
    const isHero = idx === batch.heroIndex;
    const labelMap = {
      pending: isHero ? '首图(也进Flow)' : '待进Flow',
      running: '生成中',
      done: '已完成',
      failed: '失败'
    };
    const statusLabel = labelMap[shot.status || 'pending'] || shot.status;
    const thumbHtml = shot.filePath
      ? thumbImg(shot.filePath, 'style="width:36px;height:48px;object-fit:cover;border-radius:6px;cursor:pointer;flex-shrink:0;" title="点击打开成图"')
      : '';
    row.innerHTML = `
      <input type="radio" name="lv-hero-radio" ${checked} title="设为 GPT 首图镜头" />
      ${thumbHtml}
      <span class="task-seq" style="width:110px;">${escapeHtml(shot.seq)}</span>
      <span class="task-prompt" style="cursor:pointer;" title="点击查看或修改提示词\n${escapeHtml(shot.prompt)}">${shot.status === 'failed' && shot.errorMsg ? `<span class="fail-text">失败原因：${escapeHtml(shot.errorMsg)}</span> · ` : ''}${escapeHtml(shot.prompt)}</span>
      <span class="task-status st-${shot.status || 'pending'}">${statusLabel}</span>
      <button class="btn secondary small" data-act="edit" title="查看/修改提示词" style="padding:3px 8px;flex-shrink:0;">编辑</button>
      <button class="btn danger small" data-act="del" title="删除此镜头" style="padding:3px 8px;flex-shrink:0;">✕</button>
    `;
    row.querySelector('input[type="radio"]').addEventListener('change', () => {
      batch.heroIndex = idx;
      renderLvShots();
    });
    if (shot.filePath) {
      row.querySelector('img').addEventListener('click', () => window.flowAPI.openPath(shot.filePath));
    }
    row.querySelector('.task-prompt').addEventListener('click', () => openEditPromptModal(shot.id, 'lv'));
    row.querySelector('[data-act="edit"]').addEventListener('click', () => openEditPromptModal(shot.id, 'lv'));
    row.querySelector('[data-act="del"]').addEventListener('click', () => {
      batch.shots.splice(idx, 1);
      if (batch.heroIndex >= batch.shots.length) batch.heroIndex = Math.max(0, batch.shots.length - 1);
      renderLvBatchTabs();
      renderLvShots();
    });
    list.appendChild(row);
  });
  showThumbs(list);
}

function toggleLvHeroSelection(filePath) {
  const batch = getActiveLvBatch();
  const idx = batch.selectedHeroPaths.indexOf(filePath);
  if (idx >= 0) batch.selectedHeroPaths.splice(idx, 1);
  else batch.selectedHeroPaths.push(filePath);
  renderLvHeroGallery();
}

function renderLvHeroGallery() {
  const batch = getActiveLvBatch();
  const gallery = document.getElementById('lv-hero-gallery');
  if (batch.heroGallery.length === 0) {
    gallery.innerHTML = '<div class="muted">还没有首图，先在左侧生成，或直接拖入本地图片（可多选作垫图）。</div>';
    return;
  }
  gallery.innerHTML = '';
  batch.heroGallery.forEach((item, idx) => {
    const isSelected = batch.selectedHeroPaths.includes(item.filePath);
    const el = document.createElement('div');
    el.className = `lv-hero-item ${isSelected ? 'active' : ''}`;
    el.innerHTML = `
      <input type="checkbox" class="lv-hero-check" ${isSelected ? 'checked' : ''} title="勾选作为 Flow 垫图（支持多选）" />
      <div class="lv-hero-actions">
        <button data-act="color" title="调色">◐</button>
        <button data-act="zoom" title="查看大图">⤢</button>
        <button data-act="remove" title="移除备选">✕</button>
      </div>
      ${thumbImg(item.filePath, `alt="${escapeHtml(item.seq)}"`, 320)}
      <div title="${escapeHtml(item.seq)}">${escapeHtml(item.seq)}</div>
    `;
    el.querySelector('.lv-hero-check').addEventListener('change', (e) => {
      e.stopPropagation();
      toggleLvHeroSelection(item.filePath);
    });
    el.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.classList.contains('lv-hero-check')) return;
      toggleLvHeroSelection(item.filePath);
    });
    el.addEventListener('dblclick', () => window.flowAPI.openPath(item.filePath));
    el.querySelector('[data-act="color"]').addEventListener('click', (e) => {
      e.stopPropagation();
      openColorTabWithFiles(
        batch.heroGallery.map((h) => ({ name: h.seq || h.filePath.split(/[\\/]/).pop(), path: h.filePath })),
        idx
      );
    });
    el.querySelector('[data-act="zoom"]').addEventListener('click', (e) => {
      e.stopPropagation();
      window.flowAPI.openPath(item.filePath);
    });
    el.querySelector('[data-act="remove"]').addEventListener('click', (e) => {
      e.stopPropagation();
      const removed = batch.heroGallery.splice(idx, 1)[0];
      if (removed) {
        batch.selectedHeroPaths = batch.selectedHeroPaths.filter((p) => p !== removed.filePath);
        if (batch.selectedHeroPaths.length === 0 && batch.heroGallery.length > 0) {
          batch.selectedHeroPaths.push(batch.heroGallery[0].filePath);
        }
      }
      renderLvBatchTabs();
      renderLvHeroGallery();
    });
    gallery.appendChild(el);
  });
  showThumbs(gallery);
}

function addLocalHeroCandidate(filePath, label) {
  if (!filePath) return;
  const batch = getActiveLvBatch();
  const exists = batch.heroGallery.some((x) => x.filePath === filePath);
  if (!exists) {
    const name = label || filePath.split(/[\\/]/).pop() || '本地首图';
    batch.heroGallery.push({ seq: name, filePath });
  }
  if (!batch.selectedHeroPaths.includes(filePath)) {
    batch.selectedHeroPaths.push(filePath);
  }
  renderLvBatchTabs();
  renderLvHeroGallery();
}

const lvCustomHeroDrop = document.getElementById('lv-custom-hero-drop');
lvCustomHeroDrop.addEventListener('click', () => {
  openRefPickerModal(null, (img) => addLocalHeroCandidate(img.path, img.name));
});
bindRefDropZone(lvCustomHeroDrop, (filePaths) => {
  for (const p of filePaths) addLocalHeroCandidate(p);
  showToast(`已添加 ${filePaths.length} 张本地首图并选中！`);
});

document.getElementById('btn-lv-open-dir').addEventListener('click', () => {
  window.flowAPI.openPath(state.config.outputDir);
});

document.getElementById('btn-lv-clear').addEventListener('click', () => {
  const batch = getActiveLvBatch();
  batch.rawInput = '';
  batch.shots = [];
  batch.heroIndex = 0;
  document.getElementById('lv-input').value = '';
  renderLvBatchTabs();
  renderLvShots();
  showToast(`已清空「${batch.name}」的输入框与镜头列表`);
});

document.getElementById('btn-lv-clear-heroes').addEventListener('click', () => {
  const batch = getActiveLvBatch();
  batch.heroGallery = [];
  batch.selectedHeroPaths = [];
  renderLvBatchTabs();
  renderLvHeroGallery();
});

document.getElementById('btn-lv-clear-done').addEventListener('click', () => {
  const batch = getActiveLvBatch();
  batch.shots = batch.shots.filter((s) => s.status !== 'done');
  if (batch.heroIndex >= batch.shots.length) batch.heroIndex = Math.max(0, batch.shots.length - 1);
  renderLvBatchTabs();
  renderLvShots();
  showToast('已清理已完成镜头');
});

async function dispatchLvShotsToFlow(batch, shotsToRun) {
  const folderName = (document.getElementById('lv-folder-name').value.trim() || batch.folderName || batch.name);
  batch.folderName = folderName;
  const tasks = shotsToRun.map((t) => {
    t.status = 'pending';
    return {
      ...t,
      groupLabel: folderName,
      refImagePaths: [...batch.selectedHeroPaths],
      noRef: false
    };
  });
  renderLvBatchTabs();
  renderLvShots();

  if (state.isRunning) {
    await window.flowAPI.appendBatch({ tasks });
    showToast(`「${batch.name}」${tasks.length} 个镜头已无缝追加进 Flow 队列！`);
  } else {
    schedulePersistBuiltinGroups();
  renderGroups();
  state.isRunning = true; updateTitlebarStatus();
    document.getElementById('btn-lv-run-flow').classList.add('hidden');
    document.getElementById('btn-lv-stop-flow').classList.remove('hidden');
    const lvCount = Math.max(1, Math.min(4, Number(document.getElementById('lv-flow-count')?.value || state.config?.pipelineFlowOutputCount) || 3));
    await window.flowAPI.startBatch({ tasks, flowOutputCount: lvCount });
  }
}

document.getElementById('btn-lv-retry-undone').addEventListener('click', async () => {
  const batch = getActiveLvBatch();
  if (batch.selectedHeroPaths.length === 0) {
    alert('请先在右侧打勾选中至少一张图作为 Flow 垫图！');
    return;
  }
  const undone = batch.shots.filter((s) => s.status !== 'done');
  if (undone.length === 0) {
    showToast('没有需要重跑的未成功镜头');
    return;
  }
  await dispatchLvShotsToFlow(batch, undone);
});

const lvInitPill = document.getElementById('lv-init-ref-pill');
lvInitPill.addEventListener('click', () => {
  const batch = getActiveLvBatch();
  openRefPickerModal(null, (img) => {
    if (!batch.initRefPaths.includes(img.path)) batch.initRefPaths.push(img.path);
    renderLvInitRefs();
  });
});
bindRefDropZone(lvInitPill, (filePaths) => {
  const batch = getActiveLvBatch();
  for (const p of filePaths) {
    if (!batch.initRefPaths.includes(p)) batch.initRefPaths.push(p);
  }
  renderLvInitRefs();
});

document.getElementById('lv-input').addEventListener('input', () => {
  const batch = getActiveLvBatch();
  batch.rawInput = document.getElementById('lv-input').value;
  const parsed = parsePastedPrompts(batch.rawInput);
  batch.shots = parsed.map((t, i) => ({ ...t, id: `lv_${batch.id}_${Date.now()}_${i + 1}`, status: 'pending', filePath: '' }));
  if (batch.heroIndex >= batch.shots.length) batch.heroIndex = 0;
  renderLvBatchTabs();
  renderLvShots();
});

document.getElementById('btn-lv-gen-hero').addEventListener('click', async () => {
  const batch = getActiveLvBatch();
  if (batch.shots.length === 0) {
    alert('请先粘贴长口播的镜头词！');
    return;
  }
  const heroShot = batch.shots[batch.heroIndex];
  const count = Math.max(1, Math.min(10, Number(document.getElementById('lv-hero-count').value) || 1));
  const folderName = document.getElementById('lv-folder-name').value.trim() || batch.folderName || batch.name;
  batch.folderName = folderName;
  const baseIdx = batch.heroGallery.length;

  const tasks = [];
  for (let i = 1; i <= count; i++) {
    const tid = `lv_hero_${Date.now()}_${i}`;
    lvHeroTaskBatchMap.set(tid, batch.id);
    tasks.push({
      id: tid,
      seq: `${heroShot.seq}_首图备选${baseIdx + i}`,
      prompt: heroShot.prompt,
      groupLabel: folderName,
      refImagePaths: [...batch.initRefPaths]
    });
  }

  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks });
    showToast(`「${batch.name}」${count} 张首图任务已无缝追加进 GPT 队列！`);
  } else {
    state.gptRunning = true; updateTitlebarStatus();
    document.getElementById('btn-lv-gen-hero').classList.add('hidden');
    document.getElementById('btn-lv-stop-gpt').classList.remove('hidden');
    await window.flowAPI.startGptBatch({ tasks });
  }
});

document.getElementById('btn-lv-stop-gpt').addEventListener('click', async () => {
  const btn = document.getElementById('btn-lv-stop-gpt');
  btn.disabled = true;
  btn.textContent = '⏹ 正在停止...';
  try {
    await window.flowAPI.stopGptBatch();
  } finally {
    btn.disabled = false;
    btn.textContent = '⏹ 停止';
    btn.classList.add('hidden');
    document.getElementById('btn-lv-gen-hero').classList.remove('hidden');
  }
});

document.getElementById('btn-lv-run-flow').addEventListener('click', async () => {
  const batch = getActiveLvBatch();
  if (batch.selectedHeroPaths.length === 0) {
    alert('请先在右侧打勾选中至少一张图作为 Flow 垫图！');
    return;
  }
  if (batch.shots.length === 0) {
    alert('没有镜头需要送入 Flow！');
    return;
  }
  await dispatchLvShotsToFlow(batch, batch.shots);
});

document.getElementById('btn-lv-stop-flow').addEventListener('click', async () => {
  const btn = document.getElementById('btn-lv-stop-flow');
  btn.disabled = true;
  btn.textContent = '⏹ 正在停止...';
  try {
    await window.flowAPI.stopBatch();
  } finally {
    btn.disabled = false;
    btn.textContent = '⏹ 停止';
    btn.classList.add('hidden');
    document.getElementById('btn-lv-run-flow').classList.remove('hidden');
  }
});

// ---------------- 反应人物 (GPT 出图 · 累计队列与编辑) 逻辑 ----------------
let editingGptTaskId = null;

function renderGptPreview() {
  const list = document.getElementById('gpt-preview-list');
  const doneCount = state.gptTasks.filter((t) => t.status === 'done').length;
  const failCount = state.gptTasks.filter((t) => t.status === 'failed').length;
  document.getElementById('gpt-queue-title').innerHTML = `任务记录 <span class="muted" style="font-weight:400;margin-left:6px;">共 ${state.gptTasks.length} 条 · <span class="ok-text">完成 ${doneCount}</span> · <span class="fail-text">失败 ${failCount}</span></span>`;

  if (state.gptTasks.length === 0) {
    list.innerHTML = '<div class="muted" style="padding:14px;text-align:center;">暂无任务，粘入词后点右上角「添加并生图」。</div>';
    schedulePersistGptTasks();
    return;
  }

  list.innerHTML = '';
  state.gptTasks.forEach((t, idx) => {
    const row = document.createElement('div');
    row.className = 'task-row';
    row.id = `task-row-${t.id}`;
    const labelMap = { pending: '待生成', running: '生成中', done: '已完成', failed: '失败' };
    const statusLabel = labelMap[t.status || 'pending'] || t.status;
    const failText = t.status === 'failed' ? t.errorMsg || '' : '';
    const thumbHtml = t.filePath
      ? thumbImg(t.filePath, 'title="点击打开大图" style="width:32px;height:32px;object-fit:cover;border-radius:6px;cursor:pointer;flex-shrink:0;"')
      : '';

    row.innerHTML = `
      ${thumbHtml}
      <span class="task-seq" style="width:150px;" title="${escapeHtml(t.seq)}">${escapeHtml(t.seq)}</span>
      <span class="task-prompt" style="cursor:pointer;" title="${failText ? escapeHtml(`失败原因：${failText}\n`) : ''}点击查看/编辑完整提示词">${failText ? `<span class="fail-text">失败原因：${escapeHtml(failText)}</span> · ` : ''}${escapeHtml(t.prompt)}</span>
      <span class="task-status st-${t.status || 'pending'}" style="width:70px;" title="${escapeHtml(failText)}">${statusLabel}</span>
      <button class="btn small secondary" data-act="rerun" title="${t.status === 'done' ? '不满意就再画一张，原来的图不动，新图文件名后面加编号' : '只跑这一条'}" style="white-space:nowrap;">${t.status === 'done' ? '↻ 重跑' : '▶ 运行'}</button>
      <button class="btn small secondary" data-act="edit" title="查看/修改词">编辑</button>
      <button class="btn small danger" data-act="del" title="移除此条">✕</button>
    `;

    row.querySelector('[data-act="rerun"]').addEventListener('click', () => rerunOneGpt(t));
    if (t.filePath) {
      row.querySelector('img').addEventListener('click', () => {
        window.flowAPI.openPath(t.filePath);
      });
    }
    row.querySelector('.task-prompt').addEventListener('click', () => openEditPromptModal(t.id));
    row.querySelector('[data-act="edit"]').addEventListener('click', () => openEditPromptModal(t.id));
    row.querySelector('[data-act="del"]').addEventListener('click', () => {
      state.gptTasks.splice(idx, 1);
      renderGptPreview();
    });

    list.appendChild(row);
  });
  schedulePersistGptTasks();
  showThumbs(list);
}

/** 只重跑这一条：用它自己当时的垫图和文件夹；同名自动加编号，不会盖掉旧图 */
async function rerunOneGpt(t) {
  if (t.status === 'running' || (t.status === 'pending' && state.gptRunning)) {
    showToast('这条已经在排队或正在出图，不重复添加');
    return;
  }
  t.status = 'pending';
  t.errorMsg = '';
  renderGptPreview();
  const folderName = t.groupLabel || document.getElementById('gpt-folder-name').value.trim() || 'GPT出图';
  const tasks = [{ ...t, groupLabel: folderName, refImagePaths: Array.isArray(t.refImagePaths) ? t.refImagePaths : [...state.gptRefPaths] }];
  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks });
    showToast(`「${t.seq}」已加进当前队列重跑`);
  } else {
    state.gptRunning = true;
    updateTitlebarStatus();
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    await window.flowAPI.startGptBatch({ tasks });
    showToast(`开始重跑「${t.seq}」`);
  }
}

let editingPromptListType = 'gpt';

function openEditPromptModal(taskId, listType = 'gpt') {
  const pool = listType === 'lv' ? getActiveLvBatch().shots : state.gptTasks;
  const t = pool.find((x) => x.id === taskId);
  if (!t) return;
  editingGptTaskId = taskId;
  editingPromptListType = listType;
  document.getElementById('edit-prompt-seq').value = t.seq;
  document.getElementById('edit-prompt-text').value = t.prompt;
  document.getElementById('edit-prompt-modal').classList.remove('hidden');
}

document.getElementById('btn-close-edit-prompt').addEventListener('click', () => {
  document.getElementById('edit-prompt-modal').classList.add('hidden');
});

document.getElementById('btn-save-edit-prompt').addEventListener('click', () => {
  const pool = editingPromptListType === 'lv' ? getActiveLvBatch().shots : state.gptTasks;
  const t = pool.find((x) => x.id === editingGptTaskId);
  if (!t) return;
  t.seq = document.getElementById('edit-prompt-seq').value.trim() || t.seq;
  t.prompt = document.getElementById('edit-prompt-text').value.trim() || t.prompt;
  document.getElementById('edit-prompt-modal').classList.add('hidden');
  if (editingPromptListType === 'lv') renderLvShots();
  else renderGptPreview();
  showToast('提示词修改已保存！');
});

document.getElementById('btn-save-retry-prompt').addEventListener('click', async () => {
  const batch = editingPromptListType === 'lv' ? getActiveLvBatch() : null;
  const pool = batch ? batch.shots : state.gptTasks;
  const t = pool.find((x) => x.id === editingGptTaskId);
  if (!t) return;
  t.seq = document.getElementById('edit-prompt-seq').value.trim() || t.seq;
  t.prompt = document.getElementById('edit-prompt-text').value.trim() || t.prompt;
  t.status = 'pending';
  t.filePath = '';
  document.getElementById('edit-prompt-modal').classList.add('hidden');

  if (batch) {
    renderLvBatchTabs();
    renderLvShots();
    const idx = batch.shots.findIndex((x) => x.id === t.id);
    const folderName = document.getElementById('lv-folder-name').value.trim() || batch.folderName || batch.name;
    if (idx === batch.heroIndex && batch.selectedHeroPaths.length === 0) {
      const tid = `lv_hero_${Date.now()}_1`;
      lvHeroTaskBatchMap.set(tid, batch.id);
      const heroTasks = [{ id: tid, seq: `${t.seq}_首图重绘`, prompt: t.prompt, groupLabel: folderName, refImagePaths: [...batch.initRefPaths] }];
      if (state.gptRunning) {
        await window.flowAPI.appendGptBatch({ tasks: heroTasks });
      } else {
        state.gptRunning = true; updateTitlebarStatus();
        document.getElementById('btn-lv-gen-hero').classList.add('hidden');
        document.getElementById('btn-lv-stop-gpt').classList.remove('hidden');
        await window.flowAPI.startGptBatch({ tasks: heroTasks });
      }
      showToast('已送入 GPT 重绘首图！');
    } else {
      if (batch.selectedHeroPaths.length === 0) {
        alert('请先在右侧打勾选中至少一张图作为 Flow 垫图！');
        return;
      }
      await dispatchLvShotsToFlow(batch, [t]);
      showToast('已送入 Flow 重跑该镜头！');
    }
    return;
  }

  renderGptPreview();
  const folderName = document.getElementById('gpt-folder-name').value.trim() || 'GPT出图';
  const refs = Array.isArray(t.refImagePaths) && t.refImagePaths.length > 0 ? t.refImagePaths : [...state.gptRefPaths];
  const taskPayload = [{ ...t, groupLabel: folderName, refImagePaths: refs }];
  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks: taskPayload });
    showToast('已修改并追加进当前队列！');
  } else {
    state.gptRunning = true; updateTitlebarStatus();
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    await window.flowAPI.startGptBatch({ tasks: taskPayload });
  }
});

function renderGptRefs() {
  const listEl = document.getElementById('gpt-refs-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  state.gptRefPaths.forEach((filePath, idx) => {
    const fileName = filePath.split(/[/\\]/).pop();
    const chip = document.createElement('div');
    chip.className = 'selected-ref-pill';
    chip.style.maxWidth = '190px';
    chip.innerHTML = `${thumbImg(filePath, `alt="${escapeHtml(fileName)}"`)}<span>${escapeHtml(fileName)}</span><button class="ref-chip-remove" title="移除">✕</button>`;
    chip.querySelector('.ref-chip-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      state.gptRefPaths.splice(idx, 1);
      renderGptRefs();
    });
    listEl.appendChild(chip);
  });
  showThumbs(listEl);
}

const gptRefPill = document.getElementById('gpt-ref-pill');
if (gptRefPill) {
  gptRefPill.addEventListener('click', () => {
    openRefPickerModal(null, (img) => {
      if (!state.gptRefPaths.includes(img.path)) state.gptRefPaths.push(img.path);
      renderGptRefs();
    });
  });
  bindRefDropZone(gptRefPill, (filePaths) => {
    for (const p of filePaths) {
      if (!state.gptRefPaths.includes(p)) state.gptRefPaths.push(p);
    }
    renderGptRefs();
    showToast(`已添加 ${filePaths.length} 张 GPT 垫图！`);
  });
}

document.getElementById('gpt-input').addEventListener('input', () => {
  const parsed = parsePastedPrompts(document.getElementById('gpt-input').value);
  document.getElementById('gpt-summary').textContent = `输入框已识别 ${parsed.length} 条新词（点击右上角「▶ 添加并生图」即可加入下方队列）`;
});

document.getElementById('btn-gpt-open-dir').addEventListener('click', () => {
  window.flowAPI.openPath(state.config.outputDir);
});

document.getElementById('btn-gpt-clear').addEventListener('click', () => {
  document.getElementById('gpt-input').value = '';
  document.getElementById('gpt-summary').textContent = '输入框已清空（下方历史记录已保留）';
});

document.getElementById('btn-gpt-clear-done').addEventListener('click', () => {
  state.gptTasks = state.gptTasks.filter((t) => t.status !== 'done');
  renderGptPreview();
  showToast('已清理已完成记录，保留未完成项');
});

document.getElementById('btn-gpt-clear-list').addEventListener('click', () => {
  state.gptTasks = [];
  renderGptPreview();
  showToast('已清空任务记录列表');
});

document.getElementById('btn-gpt-retry-undone').addEventListener('click', async () => {
  const undone = state.gptTasks.filter((t) => t.status !== 'done');
  if (undone.length === 0) {
    showToast('没有需要重跑的未成功任务');
    return;
  }
  const folderName = document.getElementById('gpt-folder-name').value.trim() || 'GPT出图';
  const payload = undone.map((t) => {
    t.status = 'pending';
    const refs = Array.isArray(t.refImagePaths) && t.refImagePaths.length > 0 ? t.refImagePaths : [...state.gptRefPaths];
    return { ...t, groupLabel: folderName, refImagePaths: refs };
  });
  renderGptPreview();
  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks: payload });
    showToast(`已将 ${payload.length} 条未成功任务追加进当前队列！`);
  } else {
    state.gptRunning = true; updateTitlebarStatus();
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    await window.flowAPI.startGptBatch({ tasks: payload });
  }
});

document.getElementById('btn-gpt-start').addEventListener('click', async () => {
  const parsed = parsePastedPrompts(document.getElementById('gpt-input').value);
  if (parsed.length === 0) {
    showToast('请先在输入框粘贴需要生成的词！', true);
    return;
  }
  const folderName = document.getElementById('gpt-folder-name').value.trim() || 'GPT出图';
  const ts = Date.now();
  const newTasks = parsed.map((t, i) => ({
    ...t,
    id: `gpt_${ts}_${i + 1}`,
    groupLabel: folderName,
    refImagePaths: [...state.gptRefPaths],
    status: 'pending',
    filePath: ''
  }));

  state.gptTasks.push(...newTasks);
  document.getElementById('gpt-input').value = '';
  document.getElementById('gpt-summary').textContent = `已加入 ${newTasks.length} 条到下方列表，可继续粘贴下一批！`;
  renderGptPreview();

  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks: newTasks });
    showToast(`已无缝追加 ${newTasks.length} 条新词到当前队列！`);
  } else {
    state.gptRunning = true; updateTitlebarStatus();
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    await window.flowAPI.startGptBatch({ tasks: newTasks });
  }
});

document.getElementById('btn-gpt-stop').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '⏹ 正在停止...';
  try {
    await window.flowAPI.stopGptBatch();
  } catch (err) {
    showToast(`停止时出错：${err.message}`, true);
  } finally {
    // 保底复位界面，避免卡在「出图中」
    state.gptRunning = false;
    resetStuckRunning('gpt');
    btn.disabled = false;
    btn.textContent = '⏹ 停止';
    btn.classList.add('hidden');
    document.getElementById('btn-gpt-start').textContent = '▶ 添加并生图';
    updateTitlebarStatus();
  }
});

// ---------------- GPT 出图：导入表格 / 读取云端表格 ----------------
// 读到的词统一转成「[生图] 提示词 | 文件名」格式填进输入框，可以先看一眼再点「添加并生图」
function fillGptInputFromSheet(items, sourceName) {
  const input = document.getElementById('gpt-input');
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const existing = parsePastedPrompts(input.value);
  const known = new Set([...(state.gptTasks || []).map((t) => norm(t.prompt)), ...existing.map((t) => norm(t.prompt))]);
  const fresh = [];
  let skipped = 0;
  for (const it of items || []) {
    const prompt = norm(it.prompt);
    if (!prompt) continue;
    if (known.has(prompt)) { skipped += 1; continue; }
    known.add(prompt);
    const seq = String(it.seq || '').replace(/[|\\/:*?"<>\r\n]+/g, '_').trim().slice(0, 70);
    fresh.push({ prompt, seq });
  }
  if (fresh.length === 0) {
    showToast(skipped > 0 ? `表格里的 ${skipped} 条词都已经在列表或输入框里了，没有新词` : '表格里没有识别到提示词', skipped === 0);
    return;
  }
  const toBlock = (t) => `[生图] ${norm(t.prompt)}${t.seq ? ` | ${t.seq}` : ''}`;
  // 输入框里原有的词也统一转成同一格式，避免混排时被漏掉
  const blocks = [...existing.map((t) => ({ prompt: t.prompt, seq: /^词_\d+$/.test(t.seq) ? '' : t.seq })), ...fresh].map(toBlock);
  input.value = blocks.join('\n\n');
  const folderInput = document.getElementById('gpt-folder-name');
  if (sourceName && (!folderInput.value.trim() || folderInput.value.trim() === 'GPT出图')) folderInput.value = sourceName;
  document.getElementById('gpt-summary').textContent = `已从表格读入 ${fresh.length} 条新词${skipped ? `（跳过 ${skipped} 条重复）` : ''}，确认后点「▶ 添加并生图」`;
  showToast(`已读入 ${fresh.length} 条新词${skipped ? `，跳过 ${skipped} 条重复` : ''}`);
}

// 表格里有多个提示词列（每列一个版本）时，弹窗让你勾选要读哪几列
function pickSheetColumns(columns, { asColumns = false } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = `
      <div class="modal-card" style="width:min(620px,94vw);max-height:86vh;overflow:auto;">
        <div class="modal-header">
          <div><h3>选择要读取的提示词列</h3><p class="muted">这张表有 ${columns.length} 列提示词（每列一个版本），勾选要生成的列</p></div>
        </div>
        <div style="display:flex;gap:8px;margin-bottom:10px;">
          <button class="btn small secondary" data-act="all">全选</button>
          <button class="btn small secondary" data-act="none">全不选</button>
        </div>
        <div class="sheet-col-list">${columns.map((c, i) => `
          <label class="sheet-col-item">
            <input type="checkbox" data-i="${i}" ${i === 0 ? 'checked' : ''} />
            <span class="sheet-col-name">${escapeHtml(c.header)}</span>
            <span class="muted">${c.count} 条 · 约 ${c.avgLen} 字 · 如 ${escapeHtml(c.items[0].seq)}</span>
          </label>`).join('')}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;">
          <span class="muted" data-role="total"></span>
          <div style="display:flex;gap:10px;">
            <button class="btn secondary" data-act="cancel">取消</button>
            <button class="btn primary" data-act="ok">读入选中的列</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const boxes = Array.from(wrap.querySelectorAll('input[type="checkbox"]'));
    const total = wrap.querySelector('[data-role="total"]');
    const update = () => { total.textContent = `共 ${boxes.filter((b) => b.checked).reduce((a, b) => a + columns[b.dataset.i].count, 0)} 条`; };
    boxes.forEach((b) => b.addEventListener('change', update));
    update();
    const close = (val) => { wrap.remove(); resolve(val); };
    wrap.addEventListener('click', (e) => {
      const act = e.target.dataset && e.target.dataset.act;
      if (act === 'all' || act === 'none') { boxes.forEach((b) => { b.checked = act === 'all'; }); update(); }
      if (act === 'cancel') close(null);
      if (act === 'ok') {
        const chosen = boxes.filter((b) => b.checked).map((b) => columns[b.dataset.i]);
        if (chosen.length === 0) { showToast('请至少勾选一列', true); return; }
        if (asColumns) { close(chosen); return; }
        // 按「第几条」排序：同一条的各个版本排在一起
        const items = chosen.flatMap((c, ci) => c.items.map((it) => ({ ...it, ci }))).sort((a, b) => a.row - b.row || a.ci - b.ci);
        close(items);
      }
    });
  });
}

async function resolveSheetItems(res) {
  const cols = Array.isArray(res && res.columns) ? res.columns : [];
  if (cols.length >= 2) return await pickSheetColumns(cols);
  if (cols.length === 1 && !(res.items || []).length) return cols[0].items;
  return res.items || [];
}

async function importSheetIntoGpt(filePaths) {
  try {
    const list = await window.flowAPI.importLocalSpreadsheet(filePaths || null);
    if (!list || list.length === 0) return;
    const items = [];
    for (const sheet of list) {
      const picked = await resolveSheetItems(sheet);
      if (picked) items.push(...picked);
    }
    if (items.length === 0) return;
    fillGptInputFromSheet(items, list.length === 1 ? list[0].groupName : '');
  } catch (err) {
    showToast(`导入表格失败: ${err.message}`, true);
  }
}

document.getElementById('btn-gpt-import-sheet').addEventListener('click', () => importSheetIntoGpt(null));

document.getElementById('btn-gpt-read-cloud').addEventListener('click', async (e) => {
  const urlInput = document.getElementById('gpt-sheet-url');
  const url = urlInput.value.trim();
  if (!url) {
    showToast('请先粘贴云端表格链接', true);
    urlInput.focus();
    return;
  }
  const btn = e.currentTarget;
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '读取中...';
  try {
    if (state.config && state.config.gptSheetUrl !== url) {
      state.config.gptSheetUrl = url;
      window.flowAPI.saveConfig({ gptSheetUrl: url });
    }
    const res = await window.flowAPI.fetchCloudPrompts(url);
    const items = await resolveSheetItems(res);
    if (items) fillGptInputFromSheet(items, '');
  } catch (err) {
    showToast(`读取云端表格失败: ${String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

const gptPanel = document.getElementById('tab-gptgen');
gptPanel.addEventListener('dragover', (e) => {
  if (Array.from(e.dataTransfer?.items || []).length > 0) e.preventDefault();
});
gptPanel.addEventListener('drop', async (e) => {
  const sheetPaths = Array.from(e.dataTransfer?.files || [])
    .map((f) => window.flowAPI.getFilePath(f) || f.path)
    .filter((p) => p && /\.(xlsx|csv|tsv)$/i.test(p));
  if (sheetPaths.length > 0) {
    e.preventDefault();
    e.stopPropagation();
    await importSheetIntoGpt(sheetPaths);
  }
});

// ---------------- 主题、黑白底色与背景粒子引擎 ----------------
const DEFAULT_THEME_KEY = 'hubflow';

const THEME_PRESETS = {
  hubflow: {
    mode: 'dark',
    bg: '#0d1829',
    bg2: '#1b2d4a',
    sidebarBg: '#0f1c30',
    panel: '#15253e',
    panel2: '#1c3050',
    inputBg: '#0e1a2d',
    primary: '#3b82f6',
    accent2: '#06b6d4',
    text: '#e6effa',
    muted: '#8da3c2',
    border: '#243a5e',
    particleType: 'snow',
    particleCount: 28
  },
  purple: {
    mode: 'dark',
    bg: '#0f1018',
    bg2: '#1c1a33',
    sidebarBg: '#12131e',
    panel: '#171926',
    panel2: '#1f2233',
    inputBg: '#10121b',
    primary: '#7c5cff',
    accent2: '#3b82f6',
    text: '#eef0f8',
    muted: '#8f96b3',
    border: '#2b2f45',
    particleType: 'paw',
    particleCount: 16
  },
  cyber: {
    mode: 'dark',
    bg: '#09111e',
    bg2: '#0f2340',
    sidebarBg: '#0c1628',
    panel: '#111e36',
    panel2: '#172947',
    inputBg: '#0a1322',
    primary: '#0ea5e9',
    accent2: '#22d3ee',
    text: '#e2f1ff',
    muted: '#7ea2c9',
    border: '#1e3a5f',
    particleType: 'stars',
    particleCount: 38
  },
  forest: {
    mode: 'dark',
    bg: '#0b1512',
    bg2: '#1d2724',
    sidebarBg: '#0e1b17',
    panel: '#13241e',
    panel2: '#1a3028',
    inputBg: '#0c1814',
    primary: '#10b981',
    accent2: '#34d399',
    text: '#e7f5ef',
    muted: '#84aba0',
    border: '#203d33',
    particleType: 'fireflies',
    particleCount: 26
  },
  amber: {
    mode: 'dark',
    bg: '#14110c',
    bg2: '#26231e',
    sidebarBg: '#1a160f',
    panel: '#221c13',
    panel2: '#2c2519',
    inputBg: '#15120c',
    primary: '#d97706',
    accent2: '#fb923c',
    text: '#f8f2e7',
    muted: '#b4a186',
    border: '#3e3322',
    particleType: 'fireflies',
    particleCount: 22
  },
  graphite: {
    mode: 'dark',
    bg: '#121316',
    bg2: '#242528',
    sidebarBg: '#16181c',
    panel: '#1d1f24',
    panel2: '#262930',
    inputBg: '#131518',
    primary: '#64748b',
    accent2: '#94a3b8',
    text: '#eceef2',
    muted: '#949aa6',
    border: '#323640',
    particleType: 'none',
    particleCount: 20
  },
  xmasNight: {
    // 圣诞夜：松针墨绿 × 酒红双拼，香槟金点缀
    mode: 'dark',
    bg: '#0c1c16',
    bg2: '#2a0f16',
    sidebarBg: '#0a1712',
    panel: '#13261f',
    panel2: '#1b3329',
    inputBg: '#0b1813',
    primary: '#c8323f',
    accent2: '#d6ad5c',
    text: '#f4efe4',
    muted: '#a7b8a9',
    border: '#2a4438',
    particleType: 'snow',
    particleCount: 34
  },
  rose: {
    mode: 'dark',
    bg: '#160e16',
    bg2: '#282028',
    sidebarBg: '#1b111b',
    panel: '#241724',
    panel2: '#301f30',
    inputBg: '#170f17',
    primary: '#f43f5e',
    accent2: '#fb7185',
    text: '#f8ebf0',
    muted: '#b592a2',
    border: '#42283d',
    particleType: 'bokeh',
    particleCount: 24
  },
  light: {
    mode: 'light',
    bg: '#f4f6fb',
    bg2: '#e6e8ed',
    sidebarBg: '#ffffff',
    panel: '#ffffff',
    panel2: '#eef1f8',
    inputBg: '#f8fafc',
    primary: '#2563eb',
    accent2: '#0ea5e9',
    text: '#1e293b',
    muted: '#526073',
    border: '#e2e8f0',
    particleType: 'none',
    particleCount: 24
  },
  cream: {
    mode: 'light',
    bg: '#f7f3ec',
    bg2: '#e9e5de',
    sidebarBg: '#fcf9f4',
    panel: '#fffdf9',
    panel2: '#efe8dd',
    inputBg: '#faf6ef',
    primary: '#c27849',
    accent2: '#d99b66',
    text: '#3a2e25',
    muted: '#6e5a49',
    border: '#e5dacb',
    particleType: 'bokeh',
    particleCount: 18
  },
  matcha: {
    mode: 'light',
    bg: '#f2f7f2',
    bg2: '#e4e9e4',
    sidebarBg: '#f8fbf8',
    panel: '#ffffff',
    panel2: '#e6f0e6',
    inputBg: '#f6faf6',
    primary: '#16a34a',
    accent2: '#4ade80',
    text: '#1b3123',
    muted: '#456652',
    border: '#d4e5d5',
    particleType: 'fireflies',
    particleCount: 20
  },
  ice: {
    mode: 'light',
    bg: '#eff6fb',
    bg2: '#e1e8ed',
    sidebarBg: '#f6fafd',
    panel: '#ffffff',
    panel2: '#e3eff8',
    inputBg: '#f4f9fc',
    primary: '#0284c7',
    accent2: '#38bdf8',
    text: '#152c3f',
    muted: '#43627a',
    border: '#cfe2f0',
    particleType: 'snow',
    particleCount: 26
  },
  sakura: {
    mode: 'light',
    bg: '#fff5f8',
    bg2: '#f1e7ea',
    sidebarBg: '#fffafc',
    panel: '#ffffff',
    panel2: '#ffeef4',
    inputBg: '#fff9fb',
    primary: '#ec4899',
    accent2: '#fb7185',
    text: '#3b1d2e',
    muted: '#7d4f68',
    border: '#fbcfe8',
    particleType: 'sakura',
    particleCount: 32
  },
  xmasSnow: {
    // 白雪圣诞：雪白奶油 × 冬青绿 × 莓果红双拼，香槟金点缀
    mode: 'light',
    bg: '#dfece2',
    bg2: '#f6e3e2',
    sidebarBg: '#d9e8dc',
    panel: '#fffdf9',
    panel2: '#e5efe7',
    inputBg: '#fbf8f3',
    primary: '#b4233a',
    accent2: '#c9973f',
    text: '#1d2b23',
    muted: '#4f6457',
    border: '#c3d6c7',
    particleType: 'bokeh',
    particleCount: 14
  },
  guava: {
    mode: 'light',
    bg: '#dff0dc',
    bg2: '#fde0e1',
    sidebarBg: '#e5f3e2',
    panel: '#fffdfd',
    panel2: '#e7f3e4',
    inputBg: '#f8fcf7',
    primary: '#e0485e',
    accent2: '#f48276',
    text: '#213626',
    muted: '#4a6b51',
    border: '#bdd9b9',
    particleType: 'bokeh',
    particleCount: 20
  }
};
THEME_PRESETS.dark = THEME_PRESETS.purple;

let particleAnimId = null;
let particles = [];

function startParticleEngine(type, count) {
  const canvas = document.getElementById('particle-canvas');
  const ctx = canvas.getContext('2d');
  if (particleAnimId) {
    cancelAnimationFrame(particleAnimId);
    particleAnimId = null;
  }
  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  };
  resize();
  window.onresize = resize;

  if (!type || type === 'none') {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }

  particles = Array.from({ length: Number(count) || 28 }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height,
    size: 6 + Math.random() * 8,
    speedY: type === 'rain' ? 5 + Math.random() * 5 : type === 'fireflies' ? -(0.25 + Math.random() * 0.5) : type === 'bokeh' ? -(0.15 + Math.random() * 0.35) : 0.4 + Math.random() * 1.1,
    speedX: type === 'rain' ? -1.4 : (Math.random() - 0.5) * 0.8,
    rot: Math.random() * Math.PI * 2,
    rotSpeed: (Math.random() - 0.5) * 0.03,
    phase: Math.random() * Math.PI * 2,
    alpha: 0.3 + Math.random() * 0.5
  }));

  let lastFrame = 0;
  const draw = (now = 0) => {
    particleAnimId = requestAnimationFrame(draw);
    if (now - lastFrame < 32) return; // 限制 ~30fps，显著降低开机和日常 CPU/GPU 占用
    lastFrame = now;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of particles) {
      p.y += p.speedY;
      p.x += type === 'rain' ? p.speedX : p.speedX + Math.sin(p.y * 0.015 + p.phase) * 0.3;
      p.rot += p.rotSpeed;

      if (p.y > canvas.height + 24) { p.y = -24; p.x = Math.random() * canvas.width; }
      if (p.y < -24) { p.y = canvas.height + 24; p.x = Math.random() * canvas.width; }
      if (p.x > canvas.width + 24) p.x = -24;
      if (p.x < -24) p.x = canvas.width + 24;

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(type === 'rain' ? 0 : p.rot);
      ctx.globalAlpha = type === 'fireflies' ? p.alpha * (0.45 + 0.55 * Math.sin(now * 0.003 + p.phase)) : p.alpha;

      if (type === 'sakura') {
        ctx.fillStyle = '#f9a8d4';
        ctx.beginPath();
        ctx.ellipse(0, 0, p.size * 0.7, p.size * 0.4, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (type === 'snow') {
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 1.2;
        const r = p.size * 0.45;
        for (let k = 0; k < 3; k++) {
          const a = (k * Math.PI) / 3;
          ctx.beginPath();
          ctx.moveTo(-Math.cos(a) * r, -Math.sin(a) * r);
          ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
          ctx.stroke();
        }
      } else if (type === 'stars') {
        ctx.fillStyle = '#fde047';
        ctx.beginPath();
        ctx.arc(0, 0, p.size * 0.28, 0, Math.PI * 2);
        ctx.fill();
      } else if (type === 'fireflies') {
        const r = p.size * 0.55;
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
        g.addColorStop(0, 'rgba(253, 224, 71, 0.95)');
        g.addColorStop(0.5, 'rgba(163, 230, 53, 0.45)');
        g.addColorStop(1, 'rgba(163, 230, 53, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
      } else if (type === 'bokeh') {
        const r = p.size * 1.4;
        ctx.globalAlpha = p.alpha * 0.25;
        ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim() || '#7c5cff';
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
      } else if (type === 'rain') {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(p.speedX * 2.2, p.size * 1.8);
        ctx.stroke();
      } else if (type === 'paw') {
        ctx.font = `${Math.round(p.size * 1.4)}px sans-serif`;
        ctx.fillText('🐾', -p.size / 2, p.size / 2);
      }
      ctx.restore();
    }
  };
  draw();
}

const CAT_STYLES = {
  'grey-tabby': { kind: 'cat', body: '#6f747d', head: '#7c828c', tail: '#686d75', stripe: '#1e2024', eye: '#121316', paw: '#22252a', mask: '' },
  'yellow-tabby': { kind: 'cat', body: '#b38d58', head: '#c29c64', tail: '#9e7a48', stripe: '#4d381e', eye: '#1e1b18', paw: '#efe4d4', mask: '' },
  orange: { kind: 'cat', body: '#f59e0b', head: '#fbbf24', tail: '#d97706', stripe: '#b45309', eye: '#1e1b18', paw: '#fff7ed', mask: '' },
  cow: { kind: 'cat', body: '#f8fafc', head: '#f8fafc', tail: '#1e293b', stripe: '#1e293b', eye: '#1e293b', paw: '#ffffff', mask: 'cow' },
  ragdoll: { kind: 'cat', body: '#fdf8f5', head: '#fdf8f5', tail: '#8b95a5', stripe: '#8b95a5', eye: '#38bdf8', paw: '#ffffff', mask: 'point' },
  siamese: { kind: 'cat', body: '#f3e5d0', head: '#f3e5d0', tail: '#4a3222', stripe: '#4a3222', eye: '#38bdf8', paw: '#4a3222', mask: 'siamese' },

  // 9 种狗狗品种
  golden: { kind: 'dog', ear: 'floppy', body: '#eab354', head: '#f3c368', earColor: '#d49434', tail: '#eab354', eye: '#1e1b18', paw: '#f3c368', mask: 'dog-plain' },
  collie: { kind: 'dog', ear: 'floppy', body: '#1e293b', head: '#f8fafc', earColor: '#1e293b', tail: '#1e293b', eye: '#1e1b18', paw: '#ffffff', mask: 'collie' },
  alaskan: { kind: 'dog', ear: 'point', body: '#64748b', head: '#f8fafc', earColor: '#64748b', tail: '#64748b', eye: '#1e1b18', paw: '#ffffff', mask: 'malamute' },
  husky: { kind: 'dog', ear: 'point', body: '#334155', head: '#f8fafc', earColor: '#1e293b', tail: '#334155', eye: '#38bdf8', paw: '#ffffff', mask: 'husky' },
  shepherd: { kind: 'dog', ear: 'point', body: '#b4783e', head: '#c78c4e', earColor: '#1e1b18', tail: '#27272a', eye: '#1e1b18', paw: '#c78c4e', mask: 'shepherd' },
  rottweiler: { kind: 'dog', ear: 'floppy', body: '#18181b', head: '#18181b', earColor: '#18181b', tail: '#18181b', eye: '#1e1b18', paw: '#b46934', mask: 'rottweiler' },
  bichon: { kind: 'dog', ear: 'fluffy', body: '#ffffff', head: '#ffffff', earColor: '#f1f5f9', tail: '#ffffff', eye: '#18181b', paw: '#ffffff', mask: 'fluffy' },
  teddy: { kind: 'dog', ear: 'fluffy', body: '#9a4e26', head: '#ab592e', earColor: '#7c3c1b', tail: '#9a4e26', eye: '#18181b', paw: '#ab592e', mask: 'fluffy' },
  pomeranian: { kind: 'dog', ear: 'point', body: '#f6ad55', head: '#fbd38d', earColor: '#ed8936', tail: '#fbd38d', eye: '#18181b', paw: '#fffaf0', mask: 'pom' }
};

function renderDogSvg(c) {
  const earsHtml =
    c.ear === 'floppy'
      ? `<ellipse cx="14.5" cy="24" rx="4.8" ry="10.5" transform="rotate(14 14.5 24)" fill="${c.earColor}" stroke="#18181b" stroke-width="1.8"/>
         <ellipse cx="47.5" cy="24" rx="4.8" ry="10.5" transform="rotate(-14 47.5 24)" fill="${c.earColor}" stroke="#18181b" stroke-width="1.8"/>`
      : c.ear === 'fluffy'
      ? `<ellipse cx="14" cy="24" rx="5.8" ry="10" transform="rotate(10 14 24)" fill="${c.earColor}" stroke="#18181b" stroke-width="1.7"/>
         <ellipse cx="48" cy="24" rx="5.8" ry="10" transform="rotate(-10 48 24)" fill="${c.earColor}" stroke="#18181b" stroke-width="1.7"/>`
      : `<polygon points="17,21 14,5 28,15" fill="${c.earColor}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
         <polygon points="18.5,18 16.5,9 24.5,15" fill="#f5b7c6"/>
         <polygon points="34,15 47,5 44,21" fill="${c.earColor}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
         <polygon points="36.5,15 44.5,9 42.5,18" fill="#f5b7c6"/>`;

  let faceMaskHtml = '';
  if (c.mask === 'collie') {
    faceMaskHtml = `<path d="M15,21 Q22,12 29,14 L29,27 Q22,27 16,28 Z" fill="#1e293b"/>
                    <path d="M47,21 Q40,12 33,14 L33,27 Q40,27 46,28 Z" fill="#1e293b"/>`;
  } else if (c.mask === 'husky' || c.mask === 'malamute') {
    const capColor = c.mask === 'husky' ? '#1e293b' : '#64748b';
    faceMaskHtml = `<path d="M15,21 Q22,11 31,11 Q40,11 47,21 L45,25 Q38,20 33,23 L31,17 L29,23 Q24,20 17,25 Z" fill="${capColor}"/>`;
  } else if (c.mask === 'shepherd') {
    faceMaskHtml = `<ellipse cx="31" cy="29" rx="7.5" ry="5.5" fill="#1e1b18" opacity="0.88"/>`;
  } else if (c.mask === 'rottweiler') {
    faceMaskHtml = `<circle cx="24" cy="18.5" r="2.2" fill="#b46934"/><circle cx="38" cy="18.5" r="2.2" fill="#b46934"/>
                    <ellipse cx="22" cy="28" rx="3.2" ry="2.2" fill="#b46934"/><ellipse cx="40" cy="28" rx="3.2" ry="2.2" fill="#b46934"/>`;
  } else if (c.mask === 'pom') {
    faceMaskHtml = `<ellipse cx="31" cy="27" rx="10" ry="7" fill="#fffaf0" opacity="0.85"/>`;
  }

  const headRadius = c.mask === 'fluffy' || c.mask === 'pom' ? 'rx="18" ry="15"' : 'rx="16.5" ry="13.5"';
  const chestColor = c.mask === 'collie' || c.mask === 'husky' || c.mask === 'malamute' ? '#ffffff' : (c.mask === 'rottweiler' ? '#b46934' : '#ffffff');
  const chestOpacity = c.mask === 'collie' || c.mask === 'husky' || c.mask === 'malamute' || c.mask === 'rottweiler' ? '0.92' : '0.28';

  return `
    <svg viewBox="0 0 68 62" width="58" height="54" xmlns="http://www.w3.org/2000/svg">
      <path class="cat-tail-wag" d="M44 48 Q58 44 56 32 Q55 27 50 30" fill="none" stroke="${c.tail}" stroke-width="6" stroke-linecap="round"/>
      <path d="M18 54 Q17 34 31 33 Q45 34 44 54 Z" fill="${c.body}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
      <ellipse cx="31" cy="43" rx="6.5" ry="7.5" fill="${chestColor}" opacity="${chestOpacity}"/>
      ${earsHtml}
      <ellipse cx="31" cy="24" ${headRadius} fill="${c.head}" stroke="#18181b" stroke-width="1.8"/>
      ${faceMaskHtml}
      <circle cx="24" cy="23" r="2.7" fill="${c.eye}"/>
      <circle cx="23" cy="22" r="0.9" fill="#fff"/>
      <circle cx="38" cy="23" r="2.7" fill="${c.eye}"/>
      <circle cx="37" cy="22" r="0.9" fill="#fff"/>
      <!-- 狗狗黑鼻头与小舌头 -->
      <ellipse cx="31" cy="27.2" rx="2.8" ry="2" fill="#18181b"/>
      <path d="M27.5 30.2 Q29.2 32.5 31 30.2 Q32.8 32.5 34.5 30.2" fill="none" stroke="#18181b" stroke-width="1.4" stroke-linecap="round"/>
      <path d="M29.6 31.3 Q31 35 32.4 31.3 Z" fill="#f48fb1"/>
      <ellipse cx="25" cy="54.5" rx="4.6" ry="3.2" fill="${c.paw}" stroke="#18181b" stroke-width="1.5"/>
      <ellipse cx="37" cy="54.5" rx="4.6" ry="3.2" fill="${c.paw}" stroke="#18181b" stroke-width="1.5"/>
    </svg>
  `;
}

function renderCatMascot(styleKey) {
  const box = document.getElementById('cat-mascot-box');
  if (!box) return;
  if (styleKey === 'none') {
    box.innerHTML = '';
    return;
  }
  const c = CAT_STYLES[styleKey] || CAT_STYLES['grey-tabby'];
  if (c.kind === 'dog') {
    box.innerHTML = renderDogSvg(c);
    return;
  }
  const earFill = c.mask === 'point' || c.mask === 'siamese' || c.mask === 'cow' ? c.stripe : c.body;
  const faceExtra =
    c.mask === 'siamese'
      ? `<ellipse cx="31" cy="25" rx="9" ry="6.8" fill="${c.stripe}" opacity="0.88"/>`
      : c.mask === 'point'
      ? `<path d="M18,18 Q24,14 31,21 Q38,14 44,18 L42,26 Q36,23 31,24 Q26,23 20,26 Z" fill="${c.stripe}" opacity="0.55"/>`
      : c.mask === 'cow'
      ? `<ellipse cx="23" cy="21" rx="5.5" ry="4.5" fill="#1e293b"/><ellipse cx="38" cy="40" rx="6" ry="5" fill="#1e293b"/>`
      : `<path d="M26 14 L28.5 18.5 L31 15 L33.5 18.5 L36 14" stroke="${c.stripe}" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
         <path d="M16.5 23.5 L20 24.5 M16.5 26.5 L20 26.5 M42 24.5 L45.5 23.5 M42 26.5 L45.5 26.5" stroke="${c.stripe}" stroke-width="1.4" stroke-linecap="round"/>`;

  const bodyStripes =
    c.mask === 'cow' || c.mask === 'point' || c.mask === 'siamese'
      ? ''
      : `<path d="M20 40 L24 41 M20 44 L24 44.5 M38 41 L42 40 M38 44.5 L42 44" stroke="${c.stripe}" stroke-width="2" fill="none" stroke-linecap="round"/>`;

  box.innerHTML = `
    <svg viewBox="0 0 68 62" width="58" height="54" xmlns="http://www.w3.org/2000/svg">
      <!-- 乖巧卷起的尾巴 -->
      <path class="cat-tail-wag" d="M44 48 Q60 46 58 32 Q57 26 52 29" fill="none" stroke="${c.tail}" stroke-width="5.5" stroke-linecap="round"/>
      <!-- 端坐的身体 -->
      <path d="M18 54 Q17 34 31 33 Q45 34 44 54 Z" fill="${c.body}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
      ${bodyStripes}
      <!-- 小胸毛 -->
      <ellipse cx="31" cy="42" rx="6" ry="7" fill="#fff" opacity="0.22"/>
      <!-- 耳朵 -->
      <polygon points="17,22 14,5 28,15" fill="${earFill}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
      <polygon points="18.5,19 16.5,9 24.5,15" fill="#f5b7c6"/>
      <polygon points="34,15 47,5 44,22" fill="${earFill}" stroke="#18181b" stroke-width="1.8" stroke-linejoin="round"/>
      <polygon points="36.5,15 44.5,9 42.5,19" fill="#f5b7c6"/>
      <!-- 圆润脑袋 -->
      <ellipse cx="31" cy="24" rx="16.5" ry="13.5" fill="${c.head}" stroke="#18181b" stroke-width="1.8"/>
      ${faceExtra}
      <!-- 乖巧大眼睛 -->
      <circle cx="24" cy="23.5" r="2.8" fill="${c.eye}"/>
      <circle cx="23" cy="22.4" r="1" fill="#fff"/>
      <circle cx="38" cy="23.5" r="2.8" fill="${c.eye}"/>
      <circle cx="37" cy="22.4" r="1" fill="#fff"/>
      <!-- 小粉鼻和微笑嘴 -->
      <polygon points="29.5,27 32.5,27 31,29" fill="#f48fb1"/>
      <path d="M27.8 30 Q29.4 32.2 31 30 Q32.6 32.2 34.2 30" fill="none" stroke="#18181b" stroke-width="1.4" stroke-linecap="round"/>
      <!-- 胡须 -->
      <path d="M13 25 L18 26 M13 29 L18 28.5 M44 26 L49 25 M44 28.5 L49 29" stroke="#18181b" stroke-width="1.1" stroke-linecap="round"/>
      <!-- 两只并拢踩在横线上的小黑爪 -->
      <ellipse cx="25" cy="54.5" rx="4.6" ry="3.2" fill="${c.paw}" stroke="#18181b" stroke-width="1.5"/>
      <ellipse cx="37" cy="54.5" rx="4.6" ry="3.2" fill="${c.paw}" stroke="#18181b" stroke-width="1.5"/>
    </svg>
  `;
}

function applyTheme(t) {
  const theme = { ...THEME_PRESETS[DEFAULT_THEME_KEY], ...(t || {}) };
  const root = document.documentElement.style;
  document.documentElement.dataset.mode = theme.mode === 'light' ? 'light' : 'dark';
  root.setProperty('--bg', theme.bg);
  // 老主题没有 bg2 时不要沿用默认主题的渐变尾色，保持纯色
  const bg2 = t ? (t.bg2 || theme.bg) : (theme.bg2 || theme.bg);
  root.setProperty('--bg-2', bg2);
  selectedBg2 = bg2 === theme.bg ? '' : bg2;
  root.setProperty('--sidebar-bg', theme.sidebarBg);
  root.setProperty('--panel', theme.panel);
  root.setProperty('--panel-2', theme.panel2);
  root.setProperty('--input-bg', theme.inputBg);
  root.setProperty('--primary', theme.primary);
  root.setProperty('--primary-hover', theme.primary);
  root.setProperty('--accent-2', theme.accent2 || theme.primary);
  root.setProperty('--text', theme.text);
  const legacyLightMutedMap = {
    '#9d6b84': '#7d4f68',
    '#8c7866': '#6e5a49',
    '#5f806c': '#456652',
    '#5e7e98': '#43627a',
    '#64748b': '#526073'
  };
  let mutedColor = theme.muted || (theme.mode === 'light' ? '#526073' : '#8da3c2');
  if (theme.mode === 'light') {
    mutedColor = legacyLightMutedMap[String(mutedColor).toLowerCase()] || mutedColor;
  }
  root.setProperty('--muted', mutedColor);
  root.setProperty('--border', theme.border);

  const dayBtn = document.getElementById('btn-toggle-day-night');
  dayBtn.textContent = theme.mode === 'light' ? '白天模式' : '黑天模式';

  const iconFile = theme.iconFile || 'cat-paw-minimal.png';
  const brandImg = document.getElementById('brand-icon-img');
  if (brandImg) brandImg.src = `../../assets/${iconFile}`;
  const titlebarImg = document.getElementById('titlebar-icon-img');
  if (titlebarImg) titlebarImg.src = `../../assets/${iconFile}`;

  renderCatMascot(theme.catStyle || 'grey-tabby');
  startParticleEngine(theme.particleType, theme.particleCount);
  applyWallpaper(theme);
}

function applyWallpaper(theme) {
  const wrap = document.getElementById('bg-wallpaper-wrap');
  const img = document.getElementById('bg-wallpaper-img');
  const root = document.documentElement.style;
  const defaultCardOp = theme && theme.mode === 'light' ? 0.82 : 0.72;
  const cardOp = Math.min(1, Math.max(0, Number(theme && theme.cardOpacity != null ? theme.cardOpacity : defaultCardOp)));
  const cardBlur = Math.min(24, Math.max(0, Number(theme && theme.cardBlur != null ? theme.cardBlur : 6)));
  root.setProperty('--card-op', String(cardOp));
  root.setProperty('--card-op-pct', `${Math.round(cardOp * 100)}%`);
  root.setProperty('--card-blur-filter', cardBlur > 0 ? `blur(${cardBlur}px)` : 'none');
  if (!wrap || !img) return;
  const wpUrl = (theme && theme.wallpaperUrl) || '';
  const opacity = Math.min(1, Math.max(0.05, Number(theme && theme.wallpaperOpacity != null ? theme.wallpaperOpacity : 0.38)));
  const blur = Math.min(24, Math.max(0, Number(theme && theme.wallpaperBlur != null ? theme.wallpaperBlur : 0)));
  const wpFit = theme && theme.wallpaperFit === 'contain' ? 'contain' : 'cover';
  const wpScale = Math.min(2.5, Math.max(0.5, Number(theme && theme.wallpaperScale != null ? theme.wallpaperScale : 1)));
  // 铺满且虚化时略微放大，避免四周露白边；缩小时按实际比例显示
  const blurScale = wpFit === 'cover' && wpScale >= 1 && blur > 0 ? (1 + Math.min(0.12, blur * 0.0045)) : 1;
  const scale = wpScale * blurScale;
  root.setProperty('--wp-opacity', String(opacity));
  root.setProperty('--wp-blur', `${blur}px`);
  root.setProperty('--wp-fit', wpFit);
  root.setProperty('--wp-scale', String(scale));
  if (wpUrl) {
    if (img.getAttribute('src') !== wpUrl) img.src = wpUrl;
    wrap.classList.remove('hidden');
  } else {
    img.removeAttribute('src');
    wrap.classList.add('hidden');
  }
}

function updateWallpaperPreview() {
  const thumb = document.getElementById('th-wp-thumb');
  const clearBtn = document.getElementById('btn-clear-wallpaper');
  if (thumb) {
    if (selectedWallpaperUrl) {
      thumb.innerHTML = '';
      const im = document.createElement('img');
      im.src = selectedWallpaperUrl;
      thumb.appendChild(im);
    } else {
      thumb.innerHTML = '<span class="muted">无壁纸</span>';
    }
  }
  if (clearBtn) clearBtn.disabled = !selectedWallpaperUrl;
}

let selectedIconFile = 'cat-paw-minimal.png';
let selectedCatStyle = 'grey-tabby';
let selectedAccent2 = THEME_PRESETS[DEFAULT_THEME_KEY].accent2;
var selectedBg2 = '';
let selectedWallpaperFile = '';
let selectedWallpaperUrl = '';

function highlightActivePreset(theme) {
  const bg = String((theme && theme.bg) || '').toLowerCase();
  const primary = String((theme && theme.primary) || '').toLowerCase();
  document.querySelectorAll('[data-preset]').forEach((btn) => {
    const p = THEME_PRESETS[btn.dataset.preset];
    const match = Boolean(p && p.bg.toLowerCase() === bg && p.primary.toLowerCase() === primary);
    btn.classList.toggle('active', match);
  });
}

function syncThemeInputs(theme) {
  const t = { ...THEME_PRESETS[DEFAULT_THEME_KEY], ...(theme || {}) };
  document.getElementById('th-bg').value = t.bg;
  document.getElementById('th-sidebar').value = t.sidebarBg;
  document.getElementById('th-panel').value = t.panel;
  document.getElementById('th-panel2').value = t.panel2;
  document.getElementById('th-input').value = t.inputBg;
  document.getElementById('th-primary').value = t.primary;
  document.getElementById('th-text').value = t.text;
  document.getElementById('th-border').value = t.border;
  document.getElementById('th-particle-type').value = t.particleType || 'snow';
  document.getElementById('th-particle-count').value = t.particleCount || 28;
  document.getElementById('th-particle-count-val').textContent = t.particleCount || 28;
  selectedAccent2 = t.accent2 || t.primary;
  selectedIconFile = t.iconFile || 'cat-paw-minimal.png';
  document.querySelectorAll('#th-icon-picker img').forEach((im) => {
    im.classList.toggle('active', im.dataset.icon === selectedIconFile);
  });
  selectedCatStyle = t.catStyle || 'grey-tabby';
  document.querySelectorAll('#th-cat-picker button, #th-dog-picker button').forEach((b) => {
    b.classList.toggle('primary', b.dataset.cat === selectedCatStyle);
    b.classList.toggle('secondary', b.dataset.cat !== selectedCatStyle);
  });
  selectedWallpaperFile = t.wallpaperFile || '';
  selectedWallpaperUrl = t.wallpaperUrl || '';
  const wpOpPct = Math.round(Math.min(1, Math.max(0.05, Number(t.wallpaperOpacity != null ? t.wallpaperOpacity : 0.38))) * 100);
  const wpBlur = Math.round(Math.min(24, Math.max(0, Number(t.wallpaperBlur != null ? t.wallpaperBlur : 0))));
  document.getElementById('th-wp-opacity').value = wpOpPct;
  document.getElementById('th-wp-opacity-val').textContent = `${wpOpPct}%`;
  document.getElementById('th-wp-blur').value = wpBlur;
  document.getElementById('th-wp-blur-val').textContent = `${wpBlur}px`;
  const defCardOp = t.mode === 'light' ? 0.82 : 0.72;
  const cardOpPct = Math.round(Math.min(1, Math.max(0, Number(t.cardOpacity != null ? t.cardOpacity : defCardOp))) * 100);
  document.getElementById('th-card-opacity').value = cardOpPct;
  document.getElementById('th-card-opacity-val').textContent = `${cardOpPct}%`;
  const cardBlur = Math.round(Math.min(24, Math.max(0, Number(t.cardBlur != null ? t.cardBlur : 6))));
  document.getElementById('th-card-blur').value = cardBlur;
  document.getElementById('th-card-blur-val').textContent = `${cardBlur}px`;
  const wpScalePct = Math.round(Math.min(2.5, Math.max(0.5, Number(t.wallpaperScale != null ? t.wallpaperScale : 1))) * 100);
  document.getElementById('th-wp-scale').value = wpScalePct;
  document.getElementById('th-wp-scale-val').textContent = `${wpScalePct}%`;
  document.getElementById('th-wp-fit').value = t.wallpaperFit === 'contain' ? 'contain' : 'cover';
  updateWallpaperPreview();
  highlightActivePreset(t);
}

function readThemeInputs() {
  const bg = document.getElementById('th-bg').value;
  // 简单判断明暗模式
  const r = parseInt(bg.slice(1, 3), 16);
  const g = parseInt(bg.slice(3, 5), 16);
  const b = parseInt(bg.slice(5, 7), 16);
  const isLight = (r * 0.299 + g * 0.587 + b * 0.114) > 140;
  const cardOpRaw = document.getElementById('th-card-opacity').value;
  const cardBlurRaw = document.getElementById('th-card-blur').value;
  const wpScaleRaw = document.getElementById('th-wp-scale').value;

  return {
    mode: isLight ? 'light' : 'dark',
    bg,
    bg2: selectedBg2 || bg,
    sidebarBg: document.getElementById('th-sidebar').value,
    panel: document.getElementById('th-panel').value,
    panel2: document.getElementById('th-panel2').value,
    inputBg: document.getElementById('th-input').value,
    primary: document.getElementById('th-primary').value,
    accent2: selectedAccent2 || document.getElementById('th-primary').value,
    text: document.getElementById('th-text').value,
    muted: isLight ? '#526073' : '#8da3c2',
    border: document.getElementById('th-border').value,
    particleType: document.getElementById('th-particle-type').value,
    particleCount: Number(document.getElementById('th-particle-count').value) || 28,
    iconFile: selectedIconFile,
    catStyle: selectedCatStyle,
    wallpaperFile: selectedWallpaperFile,
    wallpaperUrl: selectedWallpaperUrl,
    wallpaperOpacity: (Number(document.getElementById('th-wp-opacity').value) || 38) / 100,
    wallpaperBlur: Number(document.getElementById('th-wp-blur').value) || 0,
    wallpaperScale: Math.min(250, Math.max(50, Number(wpScaleRaw === '' ? 100 : wpScaleRaw))) / 100,
    wallpaperFit: document.getElementById('th-wp-fit').value === 'contain' ? 'contain' : 'cover',
    cardOpacity: Math.min(100, Math.max(0, Number(cardOpRaw === '' ? 75 : cardOpRaw))) / 100,
    cardBlur: Math.min(24, Math.max(0, Number(cardBlurRaw === '' ? 6 : cardBlurRaw)))
  };
}

document.getElementById('btn-toggle-day-night').addEventListener('click', async () => {
  const curMode = state.config?.theme?.mode || 'dark';
  const nextPreset = curMode === 'dark' ? THEME_PRESETS.light : THEME_PRESETS[DEFAULT_THEME_KEY];
  const curTheme = state.config?.theme || {};
  const nextTheme = {
    ...nextPreset,
    particleType: curTheme.particleType || nextPreset.particleType,
    particleCount: curTheme.particleCount || nextPreset.particleCount,
    iconFile: curTheme.iconFile || 'cat-paw-minimal.png',
    catStyle: curTheme.catStyle || 'grey-tabby',
    wallpaperFile: curTheme.wallpaperFile || '',
    wallpaperUrl: curTheme.wallpaperUrl || '',
    wallpaperOpacity: curTheme.wallpaperOpacity != null ? curTheme.wallpaperOpacity : 0.38,
    wallpaperBlur: curTheme.wallpaperBlur != null ? curTheme.wallpaperBlur : 0,
    wallpaperScale: curTheme.wallpaperScale != null ? curTheme.wallpaperScale : 1,
    wallpaperFit: curTheme.wallpaperFit === 'contain' ? 'contain' : 'cover',
    cardOpacity: curTheme.cardOpacity,
    cardBlur: curTheme.cardBlur
  };
  state.config.theme = nextTheme;
  applyTheme(nextTheme);
  await window.flowAPI.saveConfig({ theme: nextTheme });
});

document.getElementById('btn-open-theme').addEventListener('click', () => {
  syncThemeInputs(state.config?.theme || THEME_PRESETS[DEFAULT_THEME_KEY]);
  document.getElementById('theme-modal').classList.remove('hidden');
});

document.getElementById('btn-close-theme-modal').addEventListener('click', () => {
  applyTheme(state.config?.theme || THEME_PRESETS[DEFAULT_THEME_KEY]);
  document.getElementById('theme-modal').classList.add('hidden');
});

document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = THEME_PRESETS[btn.dataset.preset];
    if (preset) {
      const cardOpVal = document.getElementById('th-card-opacity').value;
      const cardBlurVal = document.getElementById('th-card-blur').value;
      const wpScaleVal = document.getElementById('th-wp-scale').value;
      const merged = {
        ...preset,
        iconFile: selectedIconFile,
        catStyle: selectedCatStyle,
        wallpaperFile: selectedWallpaperFile,
        wallpaperUrl: selectedWallpaperUrl,
        wallpaperOpacity: (Number(document.getElementById('th-wp-opacity').value) || 38) / 100,
        wallpaperBlur: Number(document.getElementById('th-wp-blur').value) || 0,
        wallpaperScale: Math.min(250, Math.max(50, Number(wpScaleVal === '' ? 100 : wpScaleVal))) / 100,
        wallpaperFit: document.getElementById('th-wp-fit').value === 'contain' ? 'contain' : 'cover',
        cardOpacity: Math.min(100, Math.max(0, Number(cardOpVal === '' ? 75 : cardOpVal))) / 100,
        cardBlur: Math.min(24, Math.max(0, Number(cardBlurVal === '' ? 6 : cardBlurVal)))
      };
      syncThemeInputs(merged);
      applyTheme(merged);
    }
  });
});

['th-bg', 'th-sidebar', 'th-panel', 'th-panel2', 'th-input', 'th-primary', 'th-text', 'th-border', 'th-particle-type', 'th-particle-count', 'th-wp-opacity', 'th-wp-blur', 'th-wp-scale', 'th-wp-fit', 'th-card-opacity', 'th-card-blur'].forEach((id) => {
  document.getElementById(id).addEventListener('input', () => {
    if (id === 'th-primary') {
      selectedAccent2 = document.getElementById('th-primary').value;
    }
    if (id === 'th-particle-count') {
      document.getElementById('th-particle-count-val').textContent = document.getElementById(id).value;
    }
    if (id === 'th-wp-opacity') {
      document.getElementById('th-wp-opacity-val').textContent = `${document.getElementById(id).value}%`;
    }
    if (id === 'th-wp-blur') {
      document.getElementById('th-wp-blur-val').textContent = `${document.getElementById(id).value}px`;
    }
    if (id === 'th-wp-scale') {
      document.getElementById('th-wp-scale-val').textContent = `${document.getElementById(id).value}%`;
    }
    if (id === 'th-card-opacity') {
      document.getElementById('th-card-opacity-val').textContent = `${document.getElementById(id).value}%`;
    }
    if (id === 'th-card-blur') {
      document.getElementById('th-card-blur-val').textContent = `${document.getElementById(id).value}px`;
    }
    const next = readThemeInputs();
    highlightActivePreset(next);
    applyTheme(next);
  });
});

document.getElementById('btn-pick-wallpaper').addEventListener('click', async () => {
  try {
    const res = await window.flowAPI.pickWallpaper();
    if (!res) return;
    selectedWallpaperFile = res.file;
    selectedWallpaperUrl = res.url;
    updateWallpaperPreview();
    applyTheme(readThemeInputs());
  } catch (err) {
    showToast(`设置壁纸失败: ${err.message}`, true);
  }
});

document.getElementById('btn-clear-wallpaper').addEventListener('click', () => {
  selectedWallpaperFile = '';
  selectedWallpaperUrl = '';
  updateWallpaperPreview();
  applyTheme(readThemeInputs());
});

document.querySelectorAll('#th-icon-picker img').forEach((im) => {
  im.addEventListener('click', () => {
    selectedIconFile = im.dataset.icon;
    document.querySelectorAll('#th-icon-picker img').forEach((x) => x.classList.toggle('active', x === im));
    window.flowAPI.setWindowIcon(selectedIconFile);
    applyTheme(readThemeInputs());
  });
});

document.querySelectorAll('#th-cat-picker button, #th-dog-picker button').forEach((b) => {
  b.addEventListener('click', () => {
    selectedCatStyle = b.dataset.cat;
    document.querySelectorAll('#th-cat-picker button, #th-dog-picker button').forEach((x) => {
      x.classList.toggle('primary', x === b);
      x.classList.toggle('secondary', x !== b);
    });
    applyTheme(readThemeInputs());
  });
});

document.getElementById('cat-mascot-box').addEventListener('click', async () => {
  const keys = ['grey-tabby', 'yellow-tabby', 'siamese', 'rottweiler'];
  const cur = state.config?.theme?.catStyle || 'grey-tabby';
  const next = keys[(keys.indexOf(cur) + 1) % keys.length];
  const nextTheme = { ...(state.config?.theme || THEME_PRESETS[DEFAULT_THEME_KEY]), catStyle: next };
  state.config.theme = nextTheme;
  selectedCatStyle = next;
  applyTheme(nextTheme);
  await window.flowAPI.saveConfig({ theme: nextTheme });
});

document.getElementById('btn-reset-theme').addEventListener('click', async () => {
  const def = { ...THEME_PRESETS[DEFAULT_THEME_KEY], iconFile: 'cat-paw-minimal.png', catStyle: 'grey-tabby', wallpaperFile: '', wallpaperUrl: '', wallpaperOpacity: 0.38, wallpaperBlur: 0, wallpaperScale: 1, wallpaperFit: 'cover', cardOpacity: 0.72, cardBlur: 6 };
  syncThemeInputs(def);
  applyTheme(def);
  state.config.theme = def;
  await window.flowAPI.saveConfig({ theme: state.config.theme });
});

document.getElementById('btn-save-theme').addEventListener('click', async () => {
  const nextTheme = readThemeInputs();
  state.config.theme = nextTheme;
  applyTheme(nextTheme);
  await window.flowAPI.saveConfig({ theme: nextTheme });
  document.getElementById('theme-modal').classList.add('hidden');
});

// ---------------- 图片批量重命名逻辑 ----------------
// 名字怎么拼在 renameRules.js 里，这里只管界面
const RENAME_PREVIEW_MAX = 300;
const RENAME_DEFAULT_PRESETS = [
  { name: '日期-类型-名字-编号', template: RenameRules.DEFAULT_TEMPLATE },
  { name: '文件夹名不变', template: '{原名}' }
];
const renameEl = (id) => document.getElementById(`rename-${id}`);
let renameFound = { files: [], folders: [], taken: {}, folderTaken: {}, truncated: false };
let renameRoots = [];
let renamePresets = [];
let renameLoaded = false;
let renameSaveTimer = null;
let renameBusy = false;
let renameScanId = 0;

// 文件名里的日期：每次打开都是今天，也能选以前的。选的日期不存进设置，免得第二天还用着旧的
const RENAME_DAY_NAMES = ['今天', '昨天', '前天'];
const renameDayKey = (d) => RenameRules.formatDate('YYYY-MM-DD', d);
let renameToday = '';

function renamePickedDay() {
  const day = renameEl('date').value;
  if (day !== 'other') return day;
  const other = renameEl('date-other');
  return other.checkValidity() ? other.value : '';
}

/** 列出最近 7 天；过了零点要重列，选着「今天」的跟着换成新的今天 */
function refreshRenameDays() {
  const now = new Date();
  const today = renameDayKey(now);
  if (today === renameToday) return false;
  const sel = renameEl('date');
  const was = sel.value;
  const days = Array.from({ length: 7 }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - i));
  sel.innerHTML = '';
  days.forEach((d, i) => sel.add(new Option(`${RENAME_DAY_NAMES[i] || `周${'日一二三四五六'[d.getDay()]}`}  ${renameDayKey(d)}`, renameDayKey(d))));
  sel.add(new Option('选别的日期…', 'other'));
  sel.value = was && was !== renameToday ? was : today;
  if (!sel.value) { // 选的那天已经不在最近 7 天里了
    sel.value = 'other';
    renameEl('date-other').value = was;
  }
  renameEl('date-other').classList.toggle('hidden', sel.value !== 'other');
  renameToday = today;
  return true;
}

function readRenameOpts() {
  return {
    template: renameEl('template').value,
    dateFmt: renameEl('date-fmt').value,
    type: renameEl('type').value,
    author: renameEl('author').value,
    start: Math.max(0, Math.floor(Number(renameEl('start-num').value)) || 0),
    pad: Number(renameEl('pad').value) || 2
  };
}

function writeRenameOpts(o) {
  if (typeof o.template === 'string') renameEl('template').value = o.template;
  if (o.dateFmt) renameEl('date-fmt').value = o.dateFmt;
  if (typeof o.type === 'string') renameEl('type').value = o.type;
  if (typeof o.author === 'string') renameEl('author').value = o.author;
  if (Number.isFinite(o.start)) renameEl('start-num').value = String(o.start);
  if (o.pad) renameEl('pad').value = String(o.pad);
}

function loadRenameSettings(c) {
  if (renameLoaded) return; // 设置会被反复载入，别把正在填的内容冲掉
  renameLoaded = true;
  const saved = RenameRules.upgradeSettings(c.renameSettings);
  renameEl('date-fmt').value = 'YYYYMMDD';
  writeRenameOpts({ template: RenameRules.DEFAULT_TEMPLATE, author: c.assignee || '', ...saved });
  const defaults = RENAME_DEFAULT_PRESETS.map((p) => ({ ...p }));
  renamePresets = saved.version === 2 ? saved.presets || [] : [...defaults, ...(saved.presets || [])];
  renderRenamePreview();
  refreshRenameUndo();
}

function saveRenameSettings() {
  clearTimeout(renameSaveTimer);
  renameSaveTimer = setTimeout(() => {
    const renameSettings = { version: 2, ...readRenameOpts(), presets: renamePresets };
    if (state.config) state.config.renameSettings = renameSettings;
    window.flowAPI.saveConfig({ renameSettings }).catch((e) => showToast(`命名格式没存上：${e.message}`, true));
  }, 600);
}

function onRenameOptsChanged() {
  renderRenamePreview();
  saveRenameSettings();
}

function renderRenamePresets(opts) {
  const box = renameEl('presets');
  box.innerHTML = '';
  renamePresets.forEach((p) => {
    const chip = document.createElement('span');
    chip.className = `rename-chip${p.template === opts.template ? ' active' : ''}`;
    chip.title = p.template;
    const label = document.createElement('span');
    label.textContent = p.name;
    const del = document.createElement('button');
    del.className = 'rename-chip-del';
    del.textContent = '×';
    del.title = '删掉这个常用格式';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      renamePresets = renamePresets.filter((x) => x !== p);
      onRenameOptsChanged();
    });
    chip.append(label, del);
    chip.addEventListener('click', () => {
      writeRenameOpts(p);
      onRenameOptsChanged();
    });
    box.appendChild(chip);
  });
}

function renameDate() {
  const [y, m, d] = (renamePickedDay() || renameToday).split('-').map(Number);
  return new Date(y, m - 1, d);
}

function buildRenamePlan() {
  const opts = readRenameOpts();
  if (!renamePickedDay() && opts.template.includes('{日期}')) return { error: '日期还没选好', folders: [], files: [], problems: 0, changed: 0 };
  return RenameRules.buildPlan(renameFound, opts, renameDate());
}

const renameNorm = (p) => `${String(p || '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()}/`;

function isInRenameOutputDir(plan) {
  const out = state.config?.outputDir;
  if (!out) return false;
  return [...plan.folders, ...plan.files].some((x) => x.newPath !== x.oldPath && renameNorm(x.oldPath).startsWith(renameNorm(out)));
}

/** 出图任务里正绑着的底图，改名后就找不到了 */
function countRenamedRefs(plan) {
  const refs = [...Object.values(state.config?.groupRefMap || {}), ...(state.builtinGroups || []).flatMap((g) => g.refImagePaths || [])];
  const changed = (x) => x.newPath !== x.oldPath;
  const files = new Set(plan.files.filter(changed).map((x) => renameNorm(x.oldPath)));
  const dirs = plan.folders.filter(changed).map((x) => renameNorm(x.oldPath));
  return new Set(refs.filter((r) => typeof r === 'string').map(renameNorm).filter((r) => files.has(r) || dirs.some((d) => r.startsWith(d)))).size;
}

function renameNewHtml(item) {
  const same = item.newPath === item.oldPath;
  const cls = item.problem ? 'bad' : same ? 'same' : '';
  const note = item.problem ? `（${item.problem}）` : item.keep ? '（系统或 Toki 在用，保留原名）' : same ? '（不变）' : '';
  return `<span class="rename-new ${cls}" title="${escapeHtml(item.newName)}">${escapeHtml(item.newName)}${note}</span>`;
}

function renderRenamePreview() {
  refreshRenameDays();
  [...renameEl('date-fmt').options].forEach((o) => { o.textContent = RenameRules.formatDate(o.value, renameDate()); });
  const list = renameEl('preview-list');
  const summary = renameEl('summary');
  const opts = readRenameOpts();
  const plan = buildRenamePlan();
  const { folders, files } = plan;
  renderRenamePresets(opts);
  document.querySelectorAll('[data-rename-token]').forEach((el) => {
    el.classList.toggle('hidden', !opts.template.includes(`{${el.dataset.renameToken}}`));
  });
  renameEl('warn').classList.toggle('hidden', !isInRenameOutputDir(plan));
  const refs = countRenamedRefs(plan);
  renameEl('ref-warn').classList.toggle('hidden', !refs);
  renameEl('ref-warn').textContent = refs ? `其中 ${refs} 张是出图任务里正在用的底图，改名后要重新选底图。` : '';
  document.getElementById('btn-rename-apply').disabled = renameBusy || Boolean(plan.error) || plan.problems > 0 || plan.changed === 0;
  list.innerHTML = '';

  if (plan.error) {
    summary.textContent = plan.error;
    return;
  }
  if (folders.length + files.length === 0) {
    summary.textContent = renameRoots.length ? '这里没有找到能改名的文件夹或图片' : '还没有要改的文件夹或图片';
    return;
  }
  let text = plan.changed ? '会改名：' : '名字都已经是这样了：';
  text += [folders.length ? `${folders.length} 个文件夹` : '', files.length ? `${files.length} 张图片` : ''].filter(Boolean).join('、');
  if (plan.problems) {
    text += `。有 ${plan.problems} 个名字有问题（标红的），改好才能继续`;
    if ([...folders, ...files].some((x) => x.problem === '已经有这个名字了')) text += '；把「编号从」调大就能避开';
  }
  if (renameFound.truncated) text += '。文件太多或层数太深，只读了一部分，建议分开改';
  summary.textContent = text;

  // 有问题的先显示，免得排在后面看不到
  const badFirst = (a, b) => Boolean(b.problem) - Boolean(a.problem);
  const folderOf = new Map(folders.map((x) => [x.oldPath, x]));
  const withImages = new Set(files.map((x) => x.dir));
  const rows = [
    ...folders.filter((x) => x.problem || !withImages.has(x.oldPath)).sort(badFirst).map((folder) => ({ folder })),
    ...[...files].sort(badFirst).map((image) => ({ image }))
  ];
  const frag = document.createDocumentFragment();
  const addFolder = (item, name, dir) => {
    const head = document.createElement('div');
    head.className = 'rename-folder';
    head.title = dir;
    head.innerHTML = item ? `📁 ${escapeHtml(item.oldName)} → ${renameNewHtml(item)}` : `📁 ${escapeHtml(name)}`;
    frag.appendChild(head);
  };
  let lastDir = null;
  rows.slice(0, RENAME_PREVIEW_MAX).forEach(({ folder, image }) => {
    if (folder) {
      addFolder(folder, '', folder.oldPath);
      return;
    }
    if (image.dir !== lastDir) {
      lastDir = image.dir;
      addFolder(folderOf.get(image.dir), image.folder, image.dir);
    }
    const row = document.createElement('div');
    row.className = 'task-row';
    row.innerHTML = `
      ${thumbImg(image.oldPath, 'style="width:36px;height:48px;object-fit:cover;border-radius:6px;flex-shrink:0;"')}
      <span class="task-prompt" title="${escapeHtml(image.oldName)}">${escapeHtml(image.oldName)}</span>
      <span style="color:var(--muted);flex-shrink:0;">→</span>
      ${renameNewHtml(image)}
    `;
    frag.appendChild(row);
  });
  if (rows.length > RENAME_PREVIEW_MAX) {
    const more = document.createElement('div');
    more.className = 'rename-folder';
    more.textContent = `还有 ${rows.length - RENAME_PREVIEW_MAX} 个没有列出来，也会一起改`;
    frag.appendChild(more);
  }
  list.appendChild(frag);
  showThumbs(list);
}

async function loadRenameRoots(roots) {
  forgetThumb(); // 改名后同一个路径可能已经是另一张图
  if (!roots || roots.length === 0) return;
  const id = ++renameScanId;
  const res = await window.flowAPI.scanRename(roots);
  if (id !== renameScanId) return; // 又选了别的文件夹，旧结果不要
  renameRoots = roots;
  renameFound = res;
  renameEl('dir-input').value = roots.length > 1 ? `已选 ${roots.length} 项：${roots.join('；')}` : roots[0];
  renameEl('dir-input').title = roots.slice(0, 30).join('\n');
  renderRenamePreview();
}

async function refreshRenameUndo() {
  const n = await window.flowAPI.renameUndoCount().catch(() => 0);
  document.getElementById('btn-rename-undo').disabled = renameBusy || !n;
}

document.getElementById('btn-rename-pick-dir').addEventListener('click', async () => {
  await loadRenameRoots(await window.flowAPI.selectRename('dirs'));
});

document.getElementById('btn-rename-pick-files').addEventListener('click', async () => {
  await loadRenameRoots(await window.flowAPI.selectRename('images'));
});

document.getElementById('btn-rename-open-dir').addEventListener('click', () => {
  const first = renameRoots[0];
  // 选的是图片时打开它所在的文件夹
  const dir = renameFound.files.find((f) => f.path === first)?.dir || first || state.config?.outputDir;
  if (dir) window.flowAPI.openPath(dir);
});

RenameRules.TOKENS.forEach((name) => {
  const btn = document.createElement('button');
  btn.className = 'rename-chip';
  btn.textContent = name;
  btn.addEventListener('click', () => {
    const input = renameEl('template');
    const token = `{${name}}`;
    let start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    // 光标落在某个 {…} 中间时，挪到它后面再插，免得拆坏
    const open = input.value.lastIndexOf('{', start - 1);
    const close = open >= 0 ? input.value.indexOf('}', open) : -1;
    if (start === end && open >= 0 && close >= start) start = close + 1;
    const before = input.value.slice(0, start);
    const after = input.value.slice(Math.max(start, end));
    // 紧挨着另一项时自动补一个横杠
    const left = before.endsWith('}') ? '-' : '';
    const right = after.startsWith('{') ? '-' : '';
    input.value = before + left + token + right + after;
    const pos = (before + left + token).length;
    input.focus();
    input.setSelectionRange(pos, pos);
    onRenameOptsChanged();
  });
  renameEl('tokens').appendChild(btn);
});

['template', 'date-fmt', 'type', 'author', 'start-num', 'pad'].forEach((id) => {
  renameEl(id).addEventListener('input', onRenameOptsChanged);
});
renameEl('date').addEventListener('input', () => {
  const other = renameEl('date-other');
  const show = renameEl('date').value === 'other';
  other.classList.toggle('hidden', !show);
  if (show) {
    if (!other.value) other.value = renameToday;
    other.focus();
    try { other.showPicker(); } catch {} // 日历没自动弹出来时，点一下输入框也能选
  }
  renderRenamePreview();
});
renameEl('date-other').addEventListener('input', renderRenamePreview);
window.addEventListener('focus', () => { if (renameLoaded && refreshRenameDays()) renderRenamePreview(); });
document.getElementById('btn-rename-save-preset').addEventListener('click', () => {
  const { error } = buildRenamePlan();
  if (error) return showToast(error, true);
  const input = renameEl('preset-name');
  input.classList.remove('hidden');
  input.value = '';
  input.focus();
});
renameEl('preset-name').addEventListener('keydown', (e) => {
  if (e.isComposing) return; // 中文输入法选字时的回车不算
  const input = e.target;
  if (e.key === 'Escape') input.classList.add('hidden');
  if (e.key !== 'Enter') return;
  const name = input.value.trim();
  if (!name) return;
  const preset = { name, ...readRenameOpts() };
  const at = renamePresets.findIndex((p) => p.name === name);
  if (at >= 0) renamePresets[at] = preset;
  else renamePresets.push(preset);
  input.classList.add('hidden');
  onRenameOptsChanged();
  showToast(`已存为常用：${name}`);
});

(() => {
  const card = document.getElementById('rename-drop-card');
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  card.addEventListener('dragover', (e) => { stop(e); card.classList.add('drag-over'); });
  card.addEventListener('dragleave', (e) => { stop(e); card.classList.remove('drag-over'); });
  card.addEventListener('drop', async (e) => {
    stop(e);
    card.classList.remove('drag-over');
    const paths = Array.from(e.dataTransfer?.files || []).map((f) => window.flowAPI.getFilePath(f)).filter(Boolean);
    await loadRenameRoots(paths);
  });
})();

// 改名后路径变了，已选的文件夹和图片跟着换成新路径
function followRenamed(moved) {
  const map = new Map(moved.map((m) => [m.from.toLowerCase(), m.to]));
  const dirs = moved.filter((m) => m.folder);
  renameRoots = renameRoots.map((r) => {
    const next = map.get(r.toLowerCase()) || r;
    const d = dirs.find((m) => renameNorm(next).startsWith(renameNorm(m.from)));
    return d ? d.to + next.slice(d.from.length) : next;
  });
}

async function runRenameAction(action) {
  if (renameBusy) return;
  renameBusy = true;
  document.getElementById('btn-rename-apply').disabled = true;
  document.getElementById('btn-rename-undo').disabled = true;
  try {
    await action();
  } catch (e) {
    showToast(`没改成：${e.message}`, true);
  } finally {
    renameBusy = false;
    await loadRenameRoots(renameRoots).catch(() => {});
    renderRenamePreview();
    await refreshRenameUndo();
  }
}

document.getElementById('btn-rename-apply').addEventListener('click', () => runRenameAction(async () => {
  const plan = buildRenamePlan();
  if (plan.error || plan.problems || !plan.changed) return;
  if (isInRenameOutputDir(plan) && !confirm(`这是 Toki 的输出目录，会改名 ${plan.changed} 个文件或文件夹。\n\n改名后再跑同一批词，可能会重画并消耗额度。继续吗？`)) return;
  const pick = (p) => ({ oldPath: p.oldPath, newPath: p.newPath });
  const res = await window.flowAPI.batchRenameFiles({ files: plan.files.map(pick), folders: plan.folders.map(pick) });
  followRenamed(res.moved);
  if (res.errors.length) showToast(`改好 ${res.renamed} 个，${res.errors.length} 个没成功。${res.errors[0]}`, true);
  else showToast(`改好 ${res.renamed} 个`);
}));

document.getElementById('btn-rename-undo').addEventListener('click', () => runRenameAction(async () => {
  const res = await window.flowAPI.undoRename();
  followRenamed(res.moved);
  if (res.errors.length) showToast(`改回 ${res.restored} 个，${res.errors.length} 个没成功。${res.errors[0]}`, true);
  else showToast(`已把 ${res.restored} 个改回原来的名字`);
}));

// ---------------- 图片批量调色逻辑 ----------------
let colorFiles = [];
let colorTargetDir = '';
let colorPreviewIdx = 0;
let colorShowOriginal = false;

function getColorParams() {
  return {
    brightness: Number(document.getElementById('color-brightness').value) || 0,
    contrast: Number(document.getElementById('color-contrast').value) || 0,
    saturate: Number(document.getElementById('color-saturate').value) || 0,
    warmth: Number(document.getElementById('color-warmth').value) || 0,
    tint: Number(document.getElementById('color-tint').value) || 0,
    clarity: Number(document.getElementById('color-clarity').value) || 0,
    shadows: Number(document.getElementById('color-shadows').value) || 0
  };
}

function renderImageToCanvas(img, canvas, params, maxDim = 0, rawOriginal = false) {
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (maxDim > 0 && Math.max(w, h) > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  if (rawOriginal) {
    ctx.filter = 'none';
    ctx.drawImage(img, 0, 0, w, h);
    return;
  }

  const b = Math.max(0.2, 1 + params.brightness / 100);
  const c = Math.max(0.2, 1 + params.contrast / 100);
  const s = Math.max(0, 1 + params.saturate / 100);
  ctx.filter = `brightness(${b}) contrast(${c}) saturate(${s})`;
  ctx.drawImage(img, 0, 0, w, h);
  ctx.filter = 'none';

  const needPixelPass = params.warmth !== 0 || params.tint !== 0 || params.shadows !== 0 || params.clarity !== 0;
  if (needPixelPass) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;

    let blurData = null;
    if (params.clarity !== 0) {
      const blurCanvas = document.createElement('canvas');
      blurCanvas.width = w;
      blurCanvas.height = h;
      const bctx = blurCanvas.getContext('2d');
      const blurPx = Math.max(1.5, (Math.max(w, h) / 720) * 2.5);
      bctx.filter = `blur(${blurPx.toFixed(1)}px)`;
      bctx.drawImage(canvas, 0, 0, w, h);
      blurData = bctx.getImageData(0, 0, w, h).data;
    }

    const warmDelta = params.warmth * 1.4;
    const tintDelta = params.tint * 1.2;
    const clarityAmt = params.clarity / 65;

    for (let i = 0; i < data.length; i += 4) {
      let r = data[i] + warmDelta;
      let g = data[i + 1] - tintDelta;
      let bl = data[i + 2] - warmDelta;

      if (params.shadows !== 0) {
        const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
        if (lum < 140) {
          const weight = Math.pow(Math.max(0, 1 - lum / 140), 1.8);
          const sDelta = params.shadows * 1.15 * weight;
          r += sDelta;
          g += sDelta;
          bl += sDelta;
        }
      }

      if (blurData) {
        r += (r - blurData[i]) * clarityAmt;
        g += (g - blurData[i + 1]) * clarityAmt;
        bl += (bl - blurData[i + 2]) * clarityAmt;
      }

      data[i] = r < 0 ? 0 : r > 255 ? 255 : r;
      data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      data[i + 2] = bl < 0 ? 0 : bl > 255 ? 255 : bl;
    }
    ctx.putImageData(imgData, 0, 0);
  }
}

function loadHtmlImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function updateColorPreview() {
  const params = getColorParams();
  document.getElementById('val-brightness').textContent = params.brightness;
  document.getElementById('val-contrast').textContent = params.contrast;
  document.getElementById('val-saturate').textContent = params.saturate;
  document.getElementById('val-warmth').textContent = params.warmth;
  document.getElementById('val-tint').textContent = params.tint;
  document.getElementById('val-clarity').textContent = params.clarity;
  document.getElementById('val-shadows').textContent = params.shadows;

  const canvas = document.getElementById('color-preview-canvas');
  const file = colorFiles[colorPreviewIdx];
  if (!file) {
    const ctx = canvas.getContext('2d');
    canvas.width = 320;
    canvas.height = 180;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  try {
    const img = await loadHtmlImage(`${toFileUrl(file.path)}?t=${Date.now()}`);
    renderImageToCanvas(img, canvas, params, 720, colorShowOriginal);
  } catch {}
}

function renderColorFileList() {
  const list = document.getElementById('color-file-list');
  const summary = document.getElementById('color-summary');
  if (colorFiles.length === 0) {
    summary.textContent = colorTargetDir ? '当前目录下没有找到 PNG/JPG/WEBP 图片' : '请先选择文件夹（点击下方图片可切换预览）';
    list.innerHTML = '<div class="muted" style="padding:12px;text-align:center;">暂无图片</div>';
    updateColorPreview();
    return;
  }
  summary.textContent = `共 ${colorFiles.length} 张图片（当前预览第 ${colorPreviewIdx + 1} 张，点击任意行切换预览）`;
  list.innerHTML = '';
  colorFiles.forEach((f, idx) => {
    const row = document.createElement('div');
    row.className = 'task-row';
    row.style.cursor = 'pointer';
    if (idx === colorPreviewIdx) row.style.background = 'rgba(124, 92, 255, 0.14)';
    row.innerHTML = `
      <span class="task-seq" style="width:42px;">#${idx + 1}</span>
      <span class="task-prompt">${escapeHtml(f.name)}</span>
      <span class="task-status">${idx === colorPreviewIdx ? '预览中' : ''}</span>
      <button class="btn secondary small" data-act="del" title="移除此图" style="padding:2px 6px;flex-shrink:0;">✕</button>
    `;
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      colorPreviewIdx = idx;
      renderColorFileList();
    });
    row.querySelector('[data-act="del"]').addEventListener('click', (e) => {
      e.stopPropagation();
      colorFiles.splice(idx, 1);
      if (colorPreviewIdx >= colorFiles.length) colorPreviewIdx = Math.max(0, colorFiles.length - 1);
      renderColorFileList();
    });
    list.appendChild(row);
  });
  updateColorPreview();
}

async function loadColorDir(dirPath) {
  if (!dirPath) return;
  colorTargetDir = dirPath;
  colorPreviewIdx = 0;
  document.getElementById('color-dir-input').value = dirPath;
  colorFiles = await window.flowAPI.scanRefImages(dirPath);
  renderColorFileList();
}

document.getElementById('btn-color-pick-dir').addEventListener('click', async () => {
  const dir = await window.flowAPI.selectDir('选择需要批量调色的图片文件夹');
  if (dir) await loadColorDir(dir);
});

document.getElementById('btn-color-use-output').addEventListener('click', async () => {
  if (state.config?.outputDir) await loadColorDir(state.config.outputDir);
});

document.getElementById('btn-color-open-dir').addEventListener('click', () => {
  const dir = colorTargetDir || state.config?.outputDir;
  if (dir) window.flowAPI.openPath(dir);
});

const handleColorFilesDropped = (filePaths) => {
  if (!filePaths || filePaths.length === 0) return;
  colorTargetDir = filePaths[0].replace(/[\\/][^\\/]+$/, '');
  let added = 0;
  for (const p of filePaths) {
    if (!colorFiles.some((x) => x.path === p)) {
      colorFiles.push({
        name: p.split(/[\\/]/).pop() || 'image.png',
        path: p
      });
      added += 1;
    }
  }
  if (colorPreviewIdx >= colorFiles.length) colorPreviewIdx = Math.max(0, colorFiles.length - 1);
  document.getElementById('color-dir-input').value = `当前共 ${colorFiles.length} 张图片（${colorTargetDir}）`;
  renderColorFileList();
  showToast(added > 0 ? `已追加 ${added} 张图片（当前共 ${colorFiles.length} 张）` : '这些图片已在列表中');
};

document.getElementById('btn-color-clear').addEventListener('click', () => {
  colorFiles = [];
  colorTargetDir = '';
  colorPreviewIdx = 0;
  document.getElementById('color-dir-input').value = '';
  renderColorFileList();
});

bindRefDropZone(document.getElementById('color-drop-card'), handleColorFilesDropped);
bindRefDropZone(document.getElementById('color-preview-canvas').parentElement, handleColorFilesDropped);
bindRefDropZone(document.getElementById('color-file-list'), handleColorFilesDropped);

['color-brightness', 'color-contrast', 'color-saturate', 'color-warmth', 'color-tint', 'color-clarity', 'color-shadows'].forEach((id) => {
  document.getElementById(id).addEventListener('input', updateColorPreview);
});

document.getElementById('btn-color-reset').addEventListener('click', () => {
  ['color-brightness', 'color-contrast', 'color-saturate', 'color-warmth', 'color-tint', 'color-clarity', 'color-shadows'].forEach((id) => {
    document.getElementById(id).value = 0;
  });
  updateColorPreview();
});

const cmpBtn = document.getElementById('btn-color-compare');
cmpBtn.addEventListener('mousedown', () => {
  colorShowOriginal = true;
  updateColorPreview();
});
const restoreCompare = () => {
  if (colorShowOriginal) {
    colorShowOriginal = false;
    updateColorPreview();
  }
};
cmpBtn.addEventListener('mouseup', restoreCompare);
cmpBtn.addEventListener('mouseleave', restoreCompare);

function setColorUndoButtons(enabled) {
  const b1 = document.getElementById('btn-color-undo');
  const b2 = document.getElementById('btn-color-undo-inline');
  if (b1) b1.disabled = !enabled;
  if (b2) b2.disabled = !enabled;
}

function openColorTabWithFiles(files, activeIndex = 0) {
  if (!files || files.length === 0) return;
  colorFiles = files.map((f) => ({ name: f.name, path: f.path }));
  colorTargetDir = files[0].path.replace(/[\\/][^\\/]+$/, '');
  colorPreviewIdx = Math.max(0, Math.min(activeIndex, colorFiles.length - 1));
  document.getElementById('color-dir-input').value = `来自多镜头首图（共 ${colorFiles.length} 张）`;
  renderColorFileList();
  document.querySelector('.nav-item[data-tab="color"]')?.click();
}

async function undoLastColorBatch() {
  const res = await window.flowAPI.undoColorBatch();
  if (res.restored > 0) {
    showToast(`已撤销上次调色！恢复/还原了 ${res.restored} 张图片`);
    forgetThumb();
    updateColorPreview();
    renderLvHeroGallery();
  } else {
    showToast('没有可撤销的调色记录', true);
  }
  setColorUndoButtons(res.remaining > 0);
}

document.getElementById('btn-color-undo').addEventListener('click', undoLastColorBatch);
document.getElementById('btn-color-undo-inline').addEventListener('click', undoLastColorBatch);

async function applyColorToAllFiles() {
  if (colorFiles.length === 0) {
    showToast('请先拖入图片或选择需要调色的文件夹！', true);
    return;
  }
  const topBtn = document.getElementById('btn-color-apply');
  const inlineBtn = document.getElementById('btn-color-apply-inline');
  const saveModeEl = document.querySelector('input[name="color-save-mode"]:checked');
  const saveAsCopy = saveModeEl && saveModeEl.value === 'copy';
  const params = getColorParams();
  const offscreen = document.createElement('canvas');
  const undoBatchId = `cu_${Date.now()}`;

  topBtn.disabled = true;
  if (inlineBtn) inlineBtn.disabled = true;
  let okCount = 0;
  try {
    for (let i = 0; i < colorFiles.length; i++) {
      const f = colorFiles[i];
      const progressText = `调色中 (${i + 1}/${colorFiles.length})`;
      topBtn.textContent = progressText;
      if (inlineBtn) inlineBtn.textContent = progressText;
      const img = await loadHtmlImage(`${toFileUrl(f.path)}?t=${Date.now()}`);
      renderImageToCanvas(img, offscreen, params, 0, false);

      const isJpg = /\.(jpe?g)$/i.test(f.name);
      const dataUrl = offscreen.toDataURL(isJpg ? 'image/jpeg' : 'image/png', 0.95);
      const base64Data = dataUrl.split(',')[1];

      let outPath = f.path;
      if (saveAsCopy) {
        const dotIdx = f.path.lastIndexOf('.');
        outPath = dotIdx > 0 ? `${f.path.slice(0, dotIdx)}_副本${f.path.slice(dotIdx)}` : `${f.path}_副本`;
      }
      await window.flowAPI.saveImageBuffer({ filePath: outPath, base64Data, undoBatchId, isCopy: saveAsCopy });
      okCount += 1;
    }
    setColorUndoButtons(true);
    if (!saveAsCopy) {
      // 覆盖原图后把滑块归零，避免预览区对已保存的新图再叠加一次滤镜导致预览与本地不一致
      ['color-brightness', 'color-contrast', 'color-saturate', 'color-warmth', 'color-tint', 'color-clarity', 'color-shadows'].forEach((id) => {
        document.getElementById(id).value = 0;
      });
    }
    showToast(`批量调色完成！共处理 ${okCount} 张图片（${saveAsCopy ? '已生成 _副本' : '已覆盖原图，可点「撤销」恢复'}）`);
    forgetThumb();
    updateColorPreview();
    renderLvHeroGallery();
  } catch (err) {
    showToast(`批量调色中断: ${err.message}`, true);
  } finally {
    topBtn.disabled = false;
    topBtn.textContent = '批量调色';
    if (inlineBtn) {
      inlineBtn.disabled = false;
      inlineBtn.textContent = '批量应用到全部图片';
    }
  }
}

document.getElementById('btn-color-apply').addEventListener('click', applyColorToAllFiles);
document.getElementById('btn-color-apply-inline').addEventListener('click', applyColorToAllFiles);

// ---------------- 批量导入账号 ----------------
const BULK_POOLS = {
  flow: { key: 'accounts', label: 'Flow', render: () => renderAccounts(), site: '谷歌', openLogin: (id) => window.flowAPI.openLoginWindow(id) },
  gemini: { key: 'geminiAccounts', label: 'Gemini', render: () => renderWebPool('gemini'), site: '谷歌', openLogin: (id) => window.flowAPI.imagePool('gemini', 'open-login', id) },
  gpt: { key: 'gptAccounts', label: 'ChatGPT', render: () => renderWebPool('gpt'), site: 'ChatGPT', openLogin: (id) => window.flowAPI.imagePool('gpt', 'open-login', id) },
  arena: { key: 'arenaAccounts', label: 'Arena', render: () => renderWebPool('arena'), site: 'Arena', openLogin: (id) => window.flowAPI.imagePool('arena', 'open-login', id) }
};
const bulkImport = { engine: 'flow', mode: 'login' };
let bulkLogin = null; // 正在逐个登录：{ engine, ids, at }
const cleanError = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');

// Arena 要自己在窗口里登录，只能导入 Cookie
const bulkMode = () => (bulkImport.engine === 'arena' ? 'cookie' : bulkImport.mode);

function renderBulkImport() {
  const { engine } = bulkImport;
  const mode = bulkMode();
  document.querySelector('[data-bulk-mode="login"]').classList.toggle('hidden', engine === 'arena');
  document.getElementById('bulk-title').textContent = `批量导入 ${BULK_POOLS[engine].label} 账号`;
  document.querySelectorAll('[data-bulk-mode]').forEach((b) => b.classList.toggle('active', b.dataset.bulkMode === mode));
  document.getElementById('bulk-tip').textContent = mode === 'login'
    ? `每行一个账号：邮箱----密码（用逗号、竖线、空格或表格两列隔开也行）。\n导入后每个号要登录一次：Toki 会自动填好邮箱和密码，「下一步」和验证码由你来点。密码加密存在这台电脑上。`
    : '每行一个账号：备注 | Cookie，也可以只贴 Cookie。Cookie 插件导出的整段内容、Toki「导出账号」的文件都能直接用。\n导入后不用再登录；Cookie 过期了才需要重新登录。';
  document.getElementById('bulk-text').placeholder = mode === 'login'
    ? 'name01@example.com----密码\nname02@example.com----密码'
    : `${BULK_POOLS[engine].label}-01 | [{"name":"...","value":"...","domain":"..."}]\n${BULK_POOLS[engine].label}-02 | [{"name":"...","value":"...","domain":"..."}]`;
}

function closeBulkImport() {
  document.getElementById('bulk-text').value = ''; // 里面可能有密码
  document.getElementById('bulk-import-modal').classList.add('hidden');
}

document.querySelectorAll('[data-bulk-import]').forEach((btn) => btn.addEventListener('click', () => {
  bulkImport.engine = btn.dataset.bulkImport;
  renderBulkImport();
  document.getElementById('bulk-import-modal').classList.remove('hidden');
  document.getElementById('bulk-text').focus();
}));
document.querySelectorAll('[data-bulk-mode]').forEach((btn) => btn.addEventListener('click', () => {
  bulkImport.mode = btn.dataset.bulkMode;
  renderBulkImport();
}));
document.getElementById('btn-bulk-close').addEventListener('click', closeBulkImport);

async function runBulkImport(fromFile) {
  const { engine } = bulkImport;
  const mode = bulkMode();
  const pool = BULK_POOLS[engine];
  const text = document.getElementById('bulk-text').value;
  if (!fromFile && !text.trim()) return showToast('请先把账号粘贴进来', true);
  const buttons = ['btn-bulk-file', 'btn-bulk-ok'].map((id) => document.getElementById(id));
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const res = await window.flowAPI.bulkImport({ engine, mode, text: fromFile ? '' : text, fromFile });
    if (res.canceled) return;
    state.config[pool.key] = res.accounts;
    pool.render();
    const lines = [res.imported ? `成功导入 ${res.imported} 个 ${pool.label} 账号。` : '没有导入新账号。'];
    if (res.skipped) lines.push(`跳过 ${res.skipped} 个已经在号池里的。`);
    if (res.bad.length) lines.push(`${res.bad.length} 行看不懂，没有导入：${res.bad.slice(0, 10).join('、')}${res.bad.length > 10 ? ' 等' : ''}。`);
    if (res.noLogin && res.noLogin.length) lines.push(`${res.noLogin.length} 个的 Cookie 不完整或是空的，要点「登录」登录一次：${res.noLogin.slice(0, 10).join('、')}${res.noLogin.length > 10 ? ' 等' : ''}。`);
    if (res.passwordNotSaved) lines.push('这台电脑不能加密保存，所以密码没有存，登录时要自己输入。');
    if (!res.imported) return alert(lines.join('\n')); // 窗口留着，方便改了再试
    closeBulkImport();
    if (mode === 'cookie') return alert(lines.join('\n'));
    lines.push('', '现在开始逐个登录吗？登录好一个就关掉那个窗口，会自动打开下一个。');
    if (confirm(lines.join('\n'))) startBulkLogin(engine, res.ids);
  } catch (e) {
    showToast(cleanError(e), true);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}
document.getElementById('btn-bulk-ok').addEventListener('click', () => runBulkImport(false));
document.getElementById('btn-bulk-file').addEventListener('click', () => runBulkImport(true));

// 逐个登录：关掉一个窗口，就打开下一个
function renderLoginQueue() {
  document.querySelectorAll('[data-login-queue]').forEach((box) => {
    const on = bulkLogin && bulkLogin.engine === box.dataset.loginQueue;
    box.classList.toggle('hidden', !on);
    box.innerHTML = '';
    if (!on) return;
    const acc = (state.config[BULK_POOLS[bulkLogin.engine].key] || []).find((a) => a.id === bulkLogin.ids[bulkLogin.at]);
    const text = document.createElement('span');
    text.textContent = `正在逐个登录 ${bulkLogin.at + 1} / ${bulkLogin.ids.length}：${acc ? acc.name : ''}。登录好就关掉那个窗口，会自动打开下一个。`;
    const stop = document.createElement('button');
    stop.className = 'btn small secondary';
    stop.textContent = '停止';
    stop.addEventListener('click', () => { bulkLogin = null; renderLoginQueue(); });
    box.append(text, stop);
  });
}

function startBulkLogin(engine, ids) {
  bulkLogin = { engine, ids, at: 0 };
  openBulkLogin();
}

async function openBulkLogin() {
  const job = bulkLogin;
  if (!job) return;
  const pool = BULK_POOLS[job.engine];
  // 中途被删掉的账号跳过
  while (job.at < job.ids.length && !(state.config[pool.key] || []).some((a) => a.id === job.ids[job.at])) job.at += 1;
  if (job.at >= job.ids.length) {
    bulkLogin = null;
    renderLoginQueue();
    return showToast('都登录过一遍了，点「检测状态」可以核对有没有登录上');
  }
  renderLoginQueue();
  try {
    const res = await pool.openLogin(job.ids[job.at]);
    state.config[pool.key] = res[pool.key];
    pool.render();
  } catch (e) {
    const id = job.ids[job.at];
    await new Promise((r) => setTimeout(r, 500));
    if (bulkLogin !== job || job.closed === id) return; // 只是用户在网页打开前就关了窗口，会接着开下一个
    bulkLogin = null;
    renderLoginQueue();
    showToast(`打开登录窗口失败，已停止逐个登录：${cleanError(e)}`, true);
  }
}

function nextBulkLogin(closedId) {
  const job = bulkLogin;
  if (!job || job.ids[job.at] !== closedId || job.closed === closedId) return;
  job.closed = closedId;
  setTimeout(() => {
    if (bulkLogin !== job) return;
    job.at += 1;
    openBulkLogin();
  }, 800);
}

// ---------------- AI 放大 ----------------
const upscaleSelect = document.getElementById('gpt-upscale-mode');
function showUpscaleStatus(st) {
  const hint = document.getElementById('gpt-upscale-hint');
  hint.classList.toggle('fail-text', Boolean(st.error));
  if (st.error) hint.textContent = st.error;
  else if (st.checking) hint.textContent = '正在检查这台电脑能不能用…';
  else if (st.current) hint.textContent = `正在放大 ${st.current} · ${Math.round(st.progress * 100)}%${st.waiting ? ` · 还有 ${st.waiting} 张在排队` : ''}`;
  else hint.textContent = '';
}
window.flowAPI.onUpscaleChanged(showUpscaleStatus);
upscaleSelect.addEventListener('change', async () => {
  const want = upscaleSelect.value;
  const res = await window.flowAPI.setUpscale(want);
  state.config.gptAiUpscale = res.mode;
  if (upscaleSelect.value !== want) return; // 检查的时候又改了，以最后选的为准
  upscaleSelect.value = res.mode;
  if (res.error) showToast(`AI 放大用不了：${res.error}`, true);
  else showToast(res.mode === 'off' ? 'AI 放大已关闭' : `AI 放大已打开：${res.mode === 'fast' ? '快速' : '精细'}，之后出的图会自动放大`);
});
window.flowAPI.onGptImageUpscaled(({ taskId, filePath }) => {
  const t = state.gptTasks.find((x) => x.id === taskId);
  if (!t || t.filePath !== filePath) return;
  const img = document.querySelector(`#task-row-${CSS.escape(taskId)} img`);
  forgetThumb(filePath);
  if (img) loadThumb(filePath, 96).then((url) => { img.src = url; });
});

document.querySelectorAll('.chk-show-browser-sync').forEach((el) => {
  el.addEventListener('change', async (e) => {
    const show = e.target.checked;
    document.querySelectorAll('.chk-show-browser-sync').forEach((other) => {
      other.checked = show;
    });
    const res = await window.flowAPI.saveConfig({ showBrowser: show });
    state.config = res.config;
    showToast(show ? '已切换为：弹出浏览器窗口看着生图' : '已切换为：后台静默生图（不弹窗）');
  });
});

document.querySelectorAll('.cfg-ws-flow-count-sync').forEach((el) => {
  el.addEventListener('change', async (e) => {
    const val = Math.max(1, Math.min(4, Number(e.target.value) || 1));
    document.querySelectorAll('.cfg-ws-flow-count-sync').forEach((other) => {
      other.value = String(val);
    });
    const res = await window.flowAPI.saveConfig({ flowOutputCount: val });
    state.config = res.config;
    showToast(`批量生图 Flow 每词出图数已切换为：${val} 张 (x${val})`);
  });
});

const lvFlowCountInput = document.getElementById('lv-flow-count');
if (lvFlowCountInput) {
  lvFlowCountInput.addEventListener('change', async (e) => {
    const val = Math.max(1, Math.min(4, Number(e.target.value) || 3));
    const res = await window.flowAPI.saveConfig({ pipelineFlowOutputCount: val });
    state.config = res.config;
    showToast(`多镜头流水线 Flow 每词出图数已切换为：${val} 张 (x${val})`);
  });
}

document.querySelectorAll('.cfg-flow-model-sync').forEach((el) => {
  el.addEventListener('change', async (e) => {
    const model = e.target.value || 'Nano Banana 2.1';
    document.querySelectorAll('.cfg-flow-model-sync').forEach((other) => {
      other.value = model;
    });
    const res = await window.flowAPI.saveConfig({ flowModel: model });
    state.config = res.config;
    showToast(`Flow 模型已切换为：${model}`);
  });
});

document.getElementById('flow-concurrency').addEventListener('change', async (e) => {
  const val = Math.max(1, Math.min(10, Number(e.target.value) || 2));
  e.target.value = val;
  const res = await window.flowAPI.saveConfig({ flowConcurrency: val });
  state.config = res.config;
  showToast(`Flow 并发窗口数已保存为：${val}`);
});

// ---------- AI 软件控制（MCP） ----------
// 主进程把 AI 软件的指令转到这里执行，这样任务和你手动点的一样出现在界面上
state.mcpJobs = new Map();

function mcpCount(list) {
  const c = { pending: 0, running: 0, done: 0, failed: 0 };
  list.forEach((t) => { const s = t.status || 'pending'; c[s] = (c[s] || 0) + 1; });
  return c;
}

function mcpTaskView(t) {
  const statusMap = { pending: '排队', running: '生成中', done: '完成', failed: t.errorMsg && t.errorMsg.startsWith('已取消') ? '已取消' : '失败' };
  return { name: t.seq, status: statusMap[t.status || 'pending'] || t.status, file: t.filePath || '', error: t.errorMsg || undefined };
}

let mcpJobSeq = 0;
function mcpNewStamp() {
  mcpJobSeq += 1;
  return `${Date.now()}${String(mcpJobSeq).padStart(3, '0')}`; // 同一毫秒来的请求也不会撞号
}

async function mcpGptGenerate({ prompts, refImages, folder }) {
  const folderName = folder || document.getElementById('gpt-folder-name').value.trim() || 'GPT出图';
  const ts = mcpNewStamp();
  const newTasks = prompts.map((p, i) => ({
    id: `gpt_mcp_${ts}_${i + 1}`,
    seq: p.name || `AI_${String(i + 1).padStart(2, '0')}`,
    prompt: p.prompt,
    groupLabel: folderName,
    refImagePaths: [...refImages],
    status: 'pending',
    filePath: ''
  }));
  state.gptTasks.push(...newTasks);
  renderGptPreview();
  if (state.gptRunning) {
    await window.flowAPI.appendGptBatch({ tasks: newTasks });
  } else {
    state.gptRunning = true; updateTitlebarStatus();
    document.getElementById('btn-gpt-stop').classList.remove('hidden');
    document.getElementById('btn-gpt-start').textContent = '+ 追加到队列';
    window.flowAPI.startGptBatch({ tasks: newTasks });
  }
  const jobId = `gpt_${ts}`;
  state.mcpJobs.set(jobId, { type: 'gpt', taskIds: newTasks.map((t) => t.id), folder: folderName });
  showToast(`AI 软件发来 ${newTasks.length} 条 GPT 出图任务`);
  return { job_id: jobId, count: newTasks.length, folder: folderName, appended: state.gptTasks.length > newTasks.length };
}

async function mcpFlowGenerate({ prompts, refImages, folder }) {
  const g = createBuiltinGroup(state.builtinGroups.length + 1);
  if (folder) g.name = folder;
  g.refImagePaths = [...refImages];
  g.noRef = refImages.length === 0;
  const ts = mcpNewStamp();
  g.items = prompts.map((p, i) => ({
    id: `cell_mcp_${ts}_${i + 1}`,
    seq: p.name || String(i + 1).padStart(2, '0'),
    prompt: p.prompt,
    status: 'pending',
    filePath: ''
  }));
  state.builtinGroups.unshift(g);
  state.selectedGroupIds.add(g.id);
  schedulePersistBuiltinGroups();
  renderGroups();
  const engine = flowPageEngine(); // 跟着页面顶部「用 Flow / 用 Gemini」的选择走
  const engineName = engine === 'gemini' ? 'Gemini' : 'Flow';
  runBuiltinGroups([g], false, true, false, engine).catch((e) => showToast(`AI 软件发起的 ${engineName} 出图失败：${e.message}`, true));
  const jobId = `flow_${ts}`;
  state.mcpJobs.set(jobId, { type: 'flow', engine, groupId: g.id, taskIds: g.items.map((t) => t.id) });
  showToast(`AI 软件新建了工作组「${groupFolderLabel(g)}」，共 ${g.items.length} 条，用 ${engineName} 出图`);
  return { job_id: jobId, engine, count: g.items.length, group: groupFolderLabel(g) };
}

function mcpGetJob({ job_id }) {
  const job = state.mcpJobs.get(String(job_id || ''));
  if (!job) throw new Error('找不到这个 job_id（Toki 重启后之前的 job 会失效）');
  let tasks = [];
  if (job.type === 'gpt') {
    tasks = job.taskIds.map((id) => state.gptTasks.find((t) => t.id === id)).filter(Boolean);
  } else {
    const g = state.builtinGroups.find((x) => x.id === job.groupId);
    tasks = g ? job.taskIds.map((id) => (g.items || []).find((t) => t.id === id)).filter(Boolean) : [];
  }
  const counts = mcpCount(tasks);
  const queueRunning = job.type === 'gpt' ? Boolean(state.gptRunning) : isFlowEngineRunning(job.engine);
  // 队列已经停了（手动停止、没有可用账号等），剩下的排队任务不会再跑
  const finished = counts.running === 0 && (counts.pending === 0 || !queueRunning);
  const result = { job_id, type: job.type, engine: job.engine || job.type, finished, queue_running: queueRunning, counts, tasks: tasks.map(mcpTaskView) };
  if (finished && counts.pending > 0) result.note = `出图队列已停止，还有 ${counts.pending} 条没跑（可能是手动停止或没有可用账号）`;
  return result;
}

function mcpStatus() {
  const flowItems = state.builtinGroups.flatMap((g) => g.items || []);
  const now = Date.now();
  const avail = (list) => (list || []).filter((a) => !a.invalid && (!a.cooldownUntil || new Date(a.cooldownUntil).getTime() <= now)).length;
  return {
    gpt: { running: Boolean(state.gptRunning), tasks: mcpCount(state.gptTasks), accounts_available: avail(state.config.gptAccounts), accounts_total: (state.config.gptAccounts || []).length },
    flow_page_engine: flowPageEngine(), // toki_flow_generate 现在会用哪个出图
    gemini: { running: Boolean(state.geminiRunning), accounts_available: avail(state.config.geminiAccounts), accounts_total: (state.config.geminiAccounts || []).length },
    flow: { running: Boolean(state.isRunning), tasks: mcpCount(flowItems), groups: state.builtinGroups.length, accounts_available: avail(state.config.accounts), accounts_total: (state.config.accounts || []).length },
    output_dir: state.config.outputDir
  };
}

// 只停某一个 job：还没开始的从队列里移除并标成「已取消」，正在出的让它出完（中途打断会浪费额度）
async function mcpStopJob(jobId) {
  const job = state.mcpJobs.get(String(jobId));
  if (!job) throw new Error('找不到这个 job_id（Toki 重启后之前的 job 会失效）');
  const list = job.type === 'gpt' ? state.gptTasks : ((state.builtinGroups.find((x) => x.id === job.groupId) || {}).items || []);
  const tasks = job.taskIds.map((id) => list.find((t) => t.id === id)).filter(Boolean);
  const pendingIds = tasks.filter((t) => (t.status || 'pending') === 'pending').map((t) => t.id);
  const res = await window.flowAPI.mcpCancelTasks({ type: job.engine || job.type, ids: pendingIds });
  const removed = new Set((res && res.cancelled) || []);
  // 队列已经不在跑时，排队中的任务本来就不会再执行，同样标成已取消
  const queueRunning = job.type === 'gpt' ? Boolean(state.gptRunning) : isFlowEngineRunning(job.engine);
  for (const t of tasks) {
    if ((t.status || 'pending') === 'pending' && (removed.has(t.id) || !queueRunning)) {
      t.status = 'failed';
      t.errorMsg = '已取消（AI 软件停止了这个任务）';
    }
  }
  job.cancelled = true;
  if (job.type === 'gpt') renderGptPreview(); else { schedulePersistBuiltinGroups(); renderGroups(); }
  const running = tasks.filter((t) => t.status === 'running').length;
  showToast(`AI 软件停止了自己的 ${job.type === 'gpt' ? 'GPT' : job.engine === 'gemini' ? 'Gemini' : 'Flow'} 任务（取消 ${tasks.filter((t) => t.errorMsg && t.errorMsg.startsWith('已取消')).length} 条）`);
  return { job_id: jobId, cancelled: tasks.filter((t) => t.errorMsg && t.errorMsg.startsWith('已取消')).length, still_running: running, note: running ? `有 ${running} 条正在出图，会出完再停` : undefined };
}

async function mcpStop({ target, job_id }) {
  if (job_id) return mcpStopJob(job_id);
  const t = target || 'all';
  if (t === 'gpt' || t === 'all') document.getElementById('btn-gpt-stop').click();
  if (t === 'flow' || t === 'all') stopFlowEngines(['flow', 'gemini'].filter(isFlowEngineRunning));
  return { stopping: t };
}

window.flowAPI.onMcpCommand(async ({ reqId, cmd, args }) => {
  try {
    let result;
    if (cmd === 'gpt_generate') result = await mcpGptGenerate(args);
    else if (cmd === 'flow_generate') result = await mcpFlowGenerate(args);
    else if (cmd === 'get_job') result = mcpGetJob(args);
    else if (cmd === 'status') result = mcpStatus();
    else if (cmd === 'stop') result = await mcpStop(args);
    else throw new Error(`不认识的指令：${cmd}`);
    await window.flowAPI.mcpReply({ reqId, ok: true, result });
  } catch (e) {
    await window.flowAPI.mcpReply({ reqId, ok: false, error: e.message });
  }
});

async function refreshMcpCard() {
  const box = document.getElementById('cfg-mcp-enabled');
  if (!box) return;
  box.checked = Boolean(state.config && state.config.mcpEnabled);
  const clientSel = document.getElementById('mcp-client');
  if (state.config && state.config.mcpClient && clientSel.value !== state.config.mcpClient) clientSel.value = state.config.mcpClient;
  const info = await window.flowAPI.getMcpInfo();
  // 用 Windows 自带的 PowerShell 传话，不需要额外装 Node.js
  // Windows 用自带的 PowerShell；Mac 用 Node.js 运行传话脚本（需要先装 Node.js）
  const server = info.platform === 'win32'
    ? { command: info.psExe, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', info.psScript] }
    : { command: 'node', args: [info.nodeScript] };
  const client = document.getElementById('mcp-client').value;
  const tips = {
    claude: 'Claude 桌面版：设置 → 开发者 → 编辑配置，把下面内容合并进 claude_desktop_config.json，然后重启 Claude。Claude Code：放进项目的 .mcp.json，或用 claude mcp add 命令添加。',
    antigravity: 'Antigravity：打开 MCP 服务器面板 → 查看原始配置（mcp_config.json），把下面内容合并进去后刷新。',
    chatgpt: 'ChatGPT 电脑版 / Codex：两者共用 Codex 的配置文件（用户目录下 .codex\\config.toml），把下面内容加到文件末尾后重启。ChatGPT 网页版连不了本机的 Toki。',
    other: '大多数支持 MCP 的软件（如 Cursor）都用下面这种 mcpServers 格式，加进它的 MCP 配置文件即可。'
  };
  document.getElementById('mcp-client-tip').textContent = tips[client];
  const tomlStr = (s) => JSON.stringify(String(s)); // TOML 的基本字符串和 JSON 字符串转义规则一致
  document.getElementById('mcp-config-snippet').value = client === 'chatgpt'
    ? `[mcp_servers.toki]\ncommand = ${tomlStr(server.command)}\nargs = [${server.args.map(tomlStr).join(', ')}]\n`
    : JSON.stringify({ mcpServers: { toki: server } }, null, 2);
  document.getElementById('mcp-status-text').textContent = info.enabled ? '● 已开启，AI 软件可以连接' : '○ 未开启';
}
document.getElementById('cfg-mcp-enabled').addEventListener('change', async (e) => {
  const res = await window.flowAPI.saveConfig({ mcpEnabled: e.target.checked });
  state.config = res.config;
  setTimeout(refreshMcpCard, 300);
  showToast(e.target.checked ? '已允许 AI 软件控制 Toki' : '已关闭 AI 软件控制');
});
document.getElementById('mcp-client').addEventListener('change', async (e) => {
  const res = await window.flowAPI.saveConfig({ mcpClient: e.target.value });
  state.config = res.config;
  refreshMcpCard();
});
document.getElementById('btn-copy-mcp-config').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('mcp-config-snippet').value).catch(() => {});
  showToast('MCP 配置已复制');
});

// ---------- 云端 AI 控制（Muse 等） ----------
let cloudMessage = '';
function showCloudInfo(info) {
  cloudMessage = info.message;
  document.getElementById('cfg-cloud-enabled').checked = info.status !== 'off';
  document.getElementById('btn-copy-cloud').disabled = !info.message;
  document.getElementById('cloud-install').classList.toggle('hidden', info.installed);
  document.getElementById('cloud-status-text').textContent = info.error
    ? `○ ${info.error}`
    : { off: '○ 未开启', starting: '正在连接 Cloudflare…', ready: '● 已开启，云端 AI 可以连接' }[info.status];
}
window.flowAPI.onCloudChanged(showCloudInfo);
document.getElementById('cfg-cloud-enabled').addEventListener('change', async (e) => showCloudInfo(await window.flowAPI.setCloud(e.target.checked)));
document.getElementById('btn-copy-cloud').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(cloudMessage);
    showToast('已复制，发给 Muse 就行。里面有口令，不要发给别人');
  } catch (err) {
    showToast(`复制失败：${err.message}`, true);
  }
});

// 本地路径转 file:// 地址（Windows 的 C:\ 和 Mac 的 / 开头都适用）
function toFileUrl(p) {
  const s = String(p || '').replace(/\\/g, '/');
  return 'file://' + (s.startsWith('/') ? '' : '/') + s.split('/').map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
}

init();


// 下拉菜单（details.menu）：点菜单项或点别处时自动收起
document.addEventListener('click', (e) => {
  document.querySelectorAll('details.menu[open]').forEach((d) => {
    const inPop = e.target.closest('.menu-pop');
    if (!d.contains(e.target) || (inPop && d.contains(inPop))) d.removeAttribute('open');
  });
});

// 顶部状态胶囊同步（空闲就绪 / 任务运行中）
function updateTitlebarStatus() {
  const pill = document.getElementById('titlebar-status');
  const txt = document.getElementById('titlebar-status-text');
  if (!pill || !txt) return;
  const names = [state.isRunning && 'Flow', state.geminiRunning && 'Gemini', state.gptRunning && 'GPT'].filter(Boolean);
  pill.classList.toggle('running', names.length > 0);
  if (names.length > 1) txt.textContent = `${names.join(' + ')} 运行中`;
  else if (names.length === 1) txt.textContent = `${names[0]} 出图中`;
  else txt.textContent = '空闲就绪';
}
