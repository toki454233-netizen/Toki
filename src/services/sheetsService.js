const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const CACHE_FILE = path.join(process.env.TOKI_DATA_DIR || path.resolve(__dirname, '../../data'), 'sheet_cache.json');

function runGsheets(args) {
  return new Promise((resolve, reject) => {
    const bin = process.platform === 'win32' ? 'gsheets.cmd' : 'gsheets';
    execFile(bin, args, { maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr || err.message || 'gsheets 不可用'));
      }
      resolve(stdout);
    });
  });
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        i += 1;
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

async function fetchPublicCsv(spreadsheetId, sheetName) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(spreadsheetId || ''))) {
    throw new Error('无效的 Google 表格 ID');
  }
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.trim().startsWith('<')) throw new Error('表格未开启链接公开可读');
    const rows = parseCsvRows(text);
    if (rows.length < 2) throw new Error('CSV 数据为空');
    return rows;
  } finally {
    clearTimeout(timer);
  }
}

function detectGender(typeText = '') {
  if (typeText.includes('女')) return '女';
  if (typeText.includes('男')) return '男';
  return '未知';
}

async function loadRawRows({ spreadsheetId, sheetName }) {
  // 1. 尝试直接在线拉取公开 CSV
  try {
    return await fetchPublicCsv(spreadsheetId, sheetName);
  } catch {
    // ignore and fallback
  }

  // 2. 尝试本机 gsheets CLI
  try {
    const range = `${sheetName}!A1:H10000`;
    const raw = await runGsheets(['readonly', 'read', spreadsheetId, range, '--json']);
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length >= 2) {
      fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(parsed), 'utf-8');
      return parsed;
    }
  } catch {
    // ignore and fallback
  }

  // 3. 回退本地缓存文件
  if (fs.existsSync(CACHE_FILE)) {
    const cachedText = fs.readFileSync(CACHE_FILE, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(cachedText);
    if (Array.isArray(parsed) && parsed.length >= 2) {
      return parsed;
    }
  }

  throw new Error('无法在线读取表格且本地无缓存，请确认表格已开启“知道链接的任何人可查看”');
}

async function fetchSheetTasks({ spreadsheetId, sheetName, assignee = 'toki21', groupSize = 20 }) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(spreadsheetId || ''))) {
    throw new Error('无效的 Google 表格 ID');
  }
  const rows = await loadRawRows({ spreadsheetId, sheetName });
  if (!Array.isArray(rows) || rows.length < 2) {
    return { totalMatched: 0, groups: [] };
  }

  const matched = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const seq = String(r[0] || '').trim();
    const type = String(r[1] || '').trim();
    const prompt = String(r[2] || '').trim();
    const owner = String(r[3] || '').trim();
    const charId = String(r[4] || '').trim();
    const link = String(r[5] || '').trim();
    const doneTime = String(r[6] || '').trim();

    if (!seq || !prompt) continue;
    if (assignee && owner !== assignee.trim()) continue;

    matched.push({
      rowNumber: i + 1,
      seq,
      type,
      gender: detectGender(type),
      prompt,
      owner,
      charId,
      link,
      doneTime,
      hasDone: Boolean(link || doneTime)
    });
  }

  const reversed = [...matched].reverse();
  const groups = [];
  for (let i = 0; i < reversed.length; i += groupSize) {
    const slice = reversed.slice(i, i + groupSize).reverse();
    const groupIdx = Math.floor(i / groupSize) + 1;
    const firstSeq = slice[0]?.seq || '';
    const lastSeq = slice[slice.length - 1]?.seq || '';
    const genderCounts = { 男: 0, 女: 0 };
    slice.forEach((item) => {
      if (item.gender === '男') genderCounts.男 += 1;
      if (item.gender === '女') genderCounts.女 += 1;
    });
    const gender = genderCounts.女 >= genderCounts.男 ? '女' : '男';
    const doneCount = slice.filter((x) => x.hasDone).length;

    groups.push({
      id: `G${groupIdx}_${firstSeq}-${lastSeq}`,
      groupIndex: groupIdx,
      gender,
      rangeLabel: `${firstSeq} ~ ${lastSeq}`,
      count: slice.length,
      doneCount,
      items: slice
    });
  }

  return {
    totalMatched: matched.length,
    groups
  };
}

module.exports = {
  fetchSheetTasks
};
