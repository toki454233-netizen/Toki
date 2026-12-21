const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/**
 * 极简纯 Node ZIP Central Directory 读取器（零第三方依赖），用于读取 .xlsx 内的 XML 文件
 */
function extractZipEntries(zipBuffer, matchFn) {
  const out = {};

  // 从末尾查找 End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 .xlsx 压缩格式');

  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (pos < cdEnd && pos + 46 <= zipBuffer.length) {
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = zipBuffer.readUInt16LE(pos + 10);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(pos + 42);
    const fileName = zipBuffer.slice(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    pos += 46 + nameLen + extraLen + commentLen;

    if (!matchFn(fileName)) continue;
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compressed = zipBuffer.slice(dataStart, dataStart + compSize);

    if (method === 0) {
      out[fileName] = compressed.toString('utf8');
    } else if (method === 8) {
      out[fileName] = zlib.inflateRawSync(compressed, { maxOutputLength: 200 * 1024 * 1024 }).toString('utf8'); // 防压缩炸弹：单个表格最多解出 200MB
    }
  }
  return out;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

function colRefToIndex(ref) {
  const letters = (ref || '').replace(/\d+/g, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const siRegex = /<(?:[\w-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?si>/g;
  let m;
  while ((m = siRegex.exec(xml)) !== null) {
    const inner = m[1];
    const parts = [];
    const tRegex = /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g;
    let tm;
    while ((tm = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    strings.push(parts.join(''));
  }
  return strings;
}

function parseSheetRows(sheetXml, sharedStrings) {
  if (!sheetXml) return [];
  const rows = [];
  const rowRegex = /<(?:[\w-]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?row>/g;
  let rm;
  while ((rm = rowRegex.exec(sheetXml)) !== null) {
    const rowInner = rm[1];
    const rowCells = [];
    const cellRegex = /<(?:[\w-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?c>)/g;
    let cm;
    while ((cm = cellRegex.exec(rowInner)) !== null) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      if (!body) continue;
      const refMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;
      const cellType = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr' || /<(?:[\w-]+:)?is\b/i.test(body)) {
        const parts = [];
        const tRegex = /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g;
        let tm;
        while ((tm = tRegex.exec(body)) !== null) {
          parts.push(decodeXmlEntities(tm[1]));
        }
        val = parts.join('');
      } else {
        const vm = body.match(/<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/);
        const rawV = vm ? vm[1] : '';
        if (cellType === 's') {
          const idx = Number(rawV);
          val = Number.isFinite(idx) ? (sharedStrings[idx] ?? '') : '';
        } else {
          val = decodeXmlEntities(rawV);
        }
      }
      rowCells[colIdx] = String(val).trim();
    }
    if (rowCells.some((c) => c && c.length > 0)) {
      rows.push(rowCells.map((c) => c || ''));
    }
  }
  return rows;
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') { cell += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === delimiter) { row.push(cell.trim()); cell = ''; }
      else if (ch === '\r' && next === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; i += 1; }
      else if (ch === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.length > 0));
}

function rowsToPromptItems(rows) {
  if (!rows || rows.length === 0) return [];

  // 在前 10 行中查找真正的表头行（跳过顶部大标题/说明行）
  let headerIdx = -1;
  const headerKeywordRe = /^(编号|序号|场景|文件名|名称|提示词|英文提示词|中文提示词|生图提示词|完整中文生图提示词|prompt|内容|seq|title|描述|镜头|分镜)$/i;
  const scanLimit = Math.min(rows.length - 1, 10);
  for (let i = 0; i < scanLimit; i++) {
    const cells = rows[i].map((c) => String(c || '').trim());
    const matchCount = cells.filter((c) => headerKeywordRe.test(c) || /提示词|prompt|编号|序号|场景/i.test(c)).length;
    if (matchCount >= 2 || (cells.length === 1 && headerKeywordRe.test(cells[0]))) {
      headerIdx = i;
      break;
    }
  }

  const hasHeader = headerIdx >= 0;
  const headerRow = hasHeader ? rows[headerIdx].map((c) => String(c || '').toLowerCase().trim()) : [];
  const dataRows = hasHeader ? rows.slice(headerIdx + 1) : rows;
  if (dataRows.length === 0) return [];

  // 智能识别哪一列是提示词（优先按表头匹配，否则取平均字数最长的一列）
  const maxCols = Math.max(...dataRows.map((r) => r.length));
  let promptCol = -1;
  let numCol = -1;
  let nameCol = -1;

  if (hasHeader) {
    const pIdx = headerRow.findIndex((c) => /提示词|prompt|内容|描述|生图|画面|文案|指令/.test(c));
    const nIdx = headerRow.findIndex((c) => /编号|序号|seq/.test(c));
    const sIdx = headerRow.findIndex((c) => /文件名|场景|名称|title|镜头|分镜/.test(c));
    if (pIdx >= 0) promptCol = pIdx;
    if (nIdx >= 0 && nIdx !== promptCol) numCol = nIdx;
    if (sIdx >= 0 && sIdx !== promptCol && sIdx !== numCol) nameCol = sIdx;
  }

  if (promptCol < 0) {
    promptCol = 0;
    if (maxCols > 1) {
      let bestLen = -1;
      for (let c = 0; c < maxCols; c++) {
        const avg = dataRows.reduce((acc, r) => acc + String(r[c] || '').length, 0) / dataRows.length;
        if (avg > bestLen) {
          bestLen = avg;
          promptCol = c;
        }
      }
      if (numCol < 0 && nameCol < 0) nameCol = promptCol === 0 ? 1 : 0;
    }
  }

  const items = [];
  dataRows.forEach((r) => {
    const prompt = String(r[promptCol] || '').trim();
    if (!prompt) return;
    // 兜底过滤纯表头文字
    if (headerKeywordRe.test(prompt)) return;
    const numVal = numCol >= 0 ? String(r[numCol] || '').trim() : '';
    const nameVal = nameCol >= 0 ? String(r[nameCol] || '').trim() : '';
    let seq = '';
    if (numVal && nameVal) seq = `${numVal}_${nameVal}`;
    else seq = nameVal || numVal;
    if (!seq) seq = `词_${String(items.length + 1).padStart(2, '0')}`;
    items.push({ seq, prompt });
  });
  return items;
}


// 多列提示词表（每行一条、每列一个版本，如「AI 描述1 … AI 描述10」）：找出所有提示词列，供用户勾选
function cleanHeader(h, idx) {
  const t = String(h || '').replace(/^\s*\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}\s*/, '').replace(/\s+/g, ' ').trim();
  return t || `第${idx + 1}列`;
}
function seqFromTag(text) {
  const m = String(text || '').match(/^\s*【([^】]{1,400})】/);
  if (!m) return '';
  const tokens = m[1].split(/[｜|·]/).map((x) => x.split(/[：:]/)[0].trim()).filter(Boolean);
  if (tokens.length === 0) return '';
  const num = (tokens[0].match(/第\s*(\d+)\s*条/) || [])[1];
  const head = num ? num.padStart(2, '0') : tokens[0].slice(0, 12);
  return [head, ...tokens.slice(1, 3).map((x) => x.slice(0, 10))].join('_');
}
function extractPromptColumns(rows) {
  if (!rows || rows.length < 2) return [];
  let headerIdx = -1;
  for (let i = 0; i < Math.min(5, rows.length - 1); i++) {
    const cells = rows[i].map((c) => String(c || ''));
    if (cells.some((c) => /描述|提示词|prompt|画面|参考图|编号|序号|场景|文件名|文案/i.test(c)) && cells.every((c) => c.length < 120)) {
      headerIdx = i;
      break;
    }
  }
  const data = rows.slice(headerIdx + 1);
  const nc = Math.max(...rows.map((r) => r.length));
  const columns = [];
  for (let c = 0; c < nc; c++) {
    const vals = data.map((r, ri) => ({ ri, v: String(r[c] || '').trim() })).filter((x) => x.v);
    if (vals.length === 0) continue;
    const avg = vals.reduce((a, x) => a + x.v.length, 0) / vals.length;
    const header = cleanHeader(headerIdx >= 0 ? rows[headerIdx][c] : '', c);
    const promptHeader = /描述|提示词|prompt|画面|生图/i.test(header) && !/参考图/.test(header);
    if (!(avg >= 300 || (promptHeader && avg >= 30))) continue;
    const shortHeader = header.replace(/[｜|].*$/, '').replace(/\s+/g, '').slice(0, 12);
    const items = vals.map(({ ri, v }) => ({
      row: ri,
      seq: seqFromTag(v) || `${String(ri + 1).padStart(2, '0')}_${shortHeader}`,
      prompt: v
    }));
    columns.push({ index: c, header, count: items.length, avgLen: Math.round(avg), items });
  }
  return columns;
}

function readSpreadsheetFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('找不到表格文件');
  }
  const ext = path.extname(filePath).toLowerCase();
  const groupName = path.basename(filePath, ext);
  let items = [];
  let usedRows = [];

  if (ext === '.xlsx') {
    const buf = fs.readFileSync(filePath);
    const entries = extractZipEntries(buf, (name) =>
      name.endsWith('sharedstrings.xml') || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
    );
    const sharedKey = Object.keys(entries).find((k) => k.endsWith('sharedstrings.xml'));
    const sharedStrings = parseSharedStrings(sharedKey ? entries[sharedKey] : '');
    const sheetKeys = Object.keys(entries)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number((a.match(/sheet(\d+)\.xml/) || [])[1] || 0);
        const nb = Number((b.match(/sheet(\d+)\.xml/) || [])[1] || 0);
        return na - nb;
      });
    if (sheetKeys.length === 0) throw new Error('未能读取 .xlsx 中的工作表数据');
    for (const sk of sheetKeys) {
      const rows = parseSheetRows(entries[sk], sharedStrings);
      const parsed = rowsToPromptItems(rows);
      if (parsed.length > items.length) { items = parsed; usedRows = rows; }
    }
  } else if (ext === '.csv') {
    usedRows = parseDelimitedRows(fs.readFileSync(filePath, 'utf8'), ',');
    items = rowsToPromptItems(usedRows);
  } else if (ext === '.tsv' || ext === '.txt') {
    usedRows = parseDelimitedRows(fs.readFileSync(filePath, 'utf8'), '\t');
    items = rowsToPromptItems(usedRows);
  } else {
    throw new Error('仅支持 .xlsx / .csv / .tsv 格式表格');
  }

  return { groupName, items, columns: extractPromptColumns(usedRows) };
}

module.exports = { readSpreadsheetFile, rowsToPromptItems, parseDelimitedRows, extractPromptColumns };
