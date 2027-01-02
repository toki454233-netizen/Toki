// 批量导入账号：把粘贴或文件里的文字拆成一条条账号。只负责看懂文字，不读写配置。
// Cookie 导入：每个账号一段 Cookie JSON，前面可以带备注和冷却小时；也认 Toki 自己导出的表格。
// 账号导入：每行一个「邮箱 分隔符 密码」，密码可以不写。

function splitLines(text) {
  return String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
}

// Excel 复制出来的格子有时外面多一层引号
function unquote(s) {
  const t = String(s || '').trim();
  return /^".*"$/s.test(t) && t.length > 1 ? t.slice(1, -1).replace(/""/g, '"') : t;
}

function toCookies(json) {
  let data;
  try { data = JSON.parse(json); } catch { return null; }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.cookies) ? data.cookies : null;
  const good = (list || []).filter((c) => c && typeof c === 'object' && c.name && c.domain);
  return good.length ? good : null;
}

// 从 start 处的 [ 或 { 找到配对的结尾；引号里的括号不算
function jsonEnd(s, start) {
  let depth = 0, quoted = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '\\') i += 1;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '[' || c === '{') depth += 1;
    else if ((c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return -1;
}

const START = /(^|\||\t|-{3,}|[:：])\s*"?\s*([[{])/;

/** @returns {{rows: {name, cooldownHours, cookies, tail}[], bad: number[]}} bad 是看不懂的行号 */
function parseCookieText(text) {
  const lines = splitLines(text);
  const rows = [];
  const bad = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = line.match(START);
    const at = m ? m.index + m[0].length - 1 : -1;
    const head = (m ? line.slice(0, m.index) : line).split(/\t|\||-{3,}/).map(unquote);
    // 分类那一列（Flow / GPT）不用管，数字就是冷却小时
    const row = { name: head[0] || '', cooldownHours: Number(head.slice(1).find((x) => /^\d{1,3}$/.test(x))) || 24, cookies: null, tail: [] };
    if (!m) {
      // Toki 导出的表格里，没登录的账号 Cookie 是空的，但有账号编号
      row.tail = line.split('\t').map(unquote);
      if (/^(acc|gpt|gemini|arena)_[\d_]+$/.test(row.tail[4] || '')) rows.push(row);
      else bad.push(i + 1);
      continue;
    }
    // Cookie 插件导出的 JSON 常常是很多行，一直接到括号配对为止
    let body = line.slice(at), used = i, end = -1, cookies = null;
    if (/"\s*$/.test(line.slice(0, at)) && body.includes('""')) body = body.replace(/""/g, '"');
    end = jsonEnd(body, 0);
    if (end < 0) {
      const rest = [body, ...lines.slice(i + 1, i + 2001)].join('\n');
      const e = jsonEnd(rest, 0);
      if (e > 0 && toCookies(rest.slice(0, e))) {
        used = i + rest.slice(0, e).split('\n').length - 1;
        end = e;
        body = rest;
      }
    }
    if (end > 0) cookies = toCookies(body.slice(0, end));
    if (!cookies) {
      bad.push(i + 1);
      continue;
    }
    row.cookies = cookies;
    row.tail = ['', '', '', '', ...body.slice(end).split('\n')[0].split('\t').map(unquote).filter((x) => x && x !== '"')];
    rows.push(row);
    i = used;
  }
  return { rows, bad };
}

/** @returns {{rows: {email, password}[], bad: number[]}} */
function parseAccountText(text) {
  const rows = [];
  const bad = [];
  splitLines(text).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    // 邮箱后面跟着什么符号，就按什么符号分；第三列以后（辅助邮箱之类）不用也不保存
    const m = line.match(/^"?([^\s@|,;:"]+@[^\s@|,;:"]+?\.[a-z]{2,})"?(?:\s*(-{3,}|\t|\||,|，|;|:|：)\s*(.*)|\s+(.*))?$/i);
    if (!m) {
      if (!(i === 0 && /账号|邮箱|密码|email|account|password/i.test(line))) bad.push(i + 1); // 第一行可能是表头
      return;
    }
    const sep = m[2] ? (m[2].startsWith('---') ? /-{3,}/ : m[2]) : /\s+/;
    rows.push({ email: m[1], password: unquote(String(m[3] || m[4] || '').split(sep)[0]) });
  });
  return { rows, bad };
}

module.exports = { parseCookieText, parseAccountText };
