// 从「额度不足，明天 19:08 后会有更多额度可用」这类回复里读出恢复时间；读不出来返回 null
function parseResetTime(text, now = new Date()) {
  const s = String(text || '').replace(/\s+/g, ' ');
  let at = null;

  // 5 小时 30 分钟后 / in 5 hours 30 minutes
  const rel = s.match(/(?=\d)(?:(\d{1,3}) ?个?小时)? ?(?:(\d{1,3}) ?分钟?)? ?(?:之后|以后|后)/) || [];
  const relEn = s.match(/\bin (?=\d)(?:(\d{1,3}) ?h(?:ou)?rs?)?(?: and)? ?(?:(\d{1,3}) ?min(?:ute)?s?)?/i) || [];
  const [h, m] = rel[1] || rel[2] ? [rel[1], rel[2]] : [relEn[1], relEn[2]];
  if (h || m) at = new Date(now.getTime() + (Number(h || 0) * 60 + Number(m || 0)) * 60000);

  if (!at) {
    const clock = s.match(/(凌晨|早上|上午|中午|下午|晚上)? ?(\d{1,2})[:：](\d{2})(?: ?([ap])\.?m\b)?/i);
    if (!clock) return null;
    let hour = Number(clock[2]);
    const pm = /下午|晚上/.test(clock[1] || '') || /p/i.test(clock[4] || '') || (clock[1] === '中午' && hour < 11);
    const am = /凌晨|早上|上午/.test(clock[1] || '') || /a/i.test(clock[4] || '');
    if (pm && hour < 12) hour += 12;
    if (am && hour === 12) hour = 0;
    if (hour > 23 || Number(clock[3]) > 59) return null;
    at = new Date(now);
    at.setHours(hour, Number(clock[3]), 0, 0);
    const date = s.match(/(\d{1,2}) ?月 ?(\d{1,2}) ?[日号]/);
    if (date) {
      at.setMonth(Number(date[1]) - 1, Number(date[2]));
      if (at < now) at.setFullYear(at.getFullYear() + 1);
    } else if (/后天/.test(s)) at.setDate(at.getDate() + 2);
    else if (/明天|明日|tomorrow/i.test(s)) at.setDate(at.getDate() + 1);
    else if (at <= now) at.setDate(at.getDate() + 1); // 只写了几点，又已经过了，那就是明天
  }
  const wait = at.getTime() - now.getTime();
  return wait > 0 && wait < 8 * 24 * 3600 * 1000 ? at : null;
}

/** 额度用完：带上网页原话和恢复时间 */
function limitError(text) {
  const limitText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return Object.assign(new Error('GPT_LIMIT'), { limitText, resetAt: parseResetTime(limitText) });
}

/** 一个能用的号都没有时，说清楚为什么停、几点能再用。list 里的号要带 invalid / cooldownUntil */
function noAccountText(site, list, coolWord = '没额度') {
  if (list.length === 0) return `还没有添加 ${site} 账号，先去账号池添加并登录`;
  const now = Date.now();
  const invalid = list.filter((a) => a.invalid).length;
  const times = list.filter((a) => !a.invalid).map((a) => new Date(a.cooldownUntil || 0).getTime()).filter((t) => t > now);
  const other = list.length - invalid - times.length;
  let back = '';
  if (times.length) {
    const d = new Date(Math.min(...times));
    const day = d.toDateString() === new Date(now).toDateString() ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`;
    back = `最早 ${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 恢复`;
  }
  if (times.length === list.length) return `${site} 账号全都${coolWord}了，已停止出图，${back}`;
  const parts = [];
  if (times.length) parts.push(`${times.length} 个${coolWord}（${back}）`);
  if (invalid) parts.push(`${invalid} 个要重新登录`);
  if (other) parts.push(`${other} 个网页打不开`);
  return `没有能用的 ${site} 账号了，已停止出图：${parts.join('、')}`;
}

module.exports = { parseResetTime, limitError, noAccountText };
