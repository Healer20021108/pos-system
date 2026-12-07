// 查詢日期區間：常用區間、前後移動、顯示文字。日期一律為 YYYY-MM-DD 字串（本地時間）。

import { todayStr, shiftDate, weekday } from './util.js';

/** 查詢區間最多幾天（同 Go 端 core.MaxRangeDays） */
export const MAX_RANGE_DAYS = 366;

const utc = (d) => { const [y, m, day] = d.split('-').map(Number); return Date.UTC(y, m - 1, day); };

/** 天數（含起訖日） */
export const dayCount = (from, to) => Math.round((utc(to) - utc(from)) / 86400000) + 1;
export const monthStart = (d) => `${d.slice(0, 7)}-01`;
export function monthEnd(d) {
  const [y, m] = d.split('-').map(Number);
  return todayStr(new Date(y, m, 0));
}
/** 往前／往後 n 個月的第一天 */
export function addMonths(d, n) {
  const [y, m] = d.split('-').map(Number);
  return todayStr(new Date(y, m - 1 + n, 1));
}
/** 該週的星期一 */
export function weekStart(d) {
  const [y, m, day] = d.split('-').map(Number);
  return shiftDate(d, -((new Date(y, m - 1, day).getDay() + 6) % 7));
}

/** 常用區間（結束日不超過今天） */
export function presets(today = todayStr()) {
  const yesterday = shiftDate(today, -1);
  const lastMonth = addMonths(today, -1);
  return [
    { key: 'today', label: '今天', from: today, to: today },
    { key: 'yesterday', label: '昨天', from: yesterday, to: yesterday },
    { key: 'week', label: '本週', from: weekStart(today), to: today },
    { key: 'last7', label: '近 7 天', from: shiftDate(today, -6), to: today },
    { key: 'month', label: '本月', from: monthStart(today), to: today },
    { key: 'lastMonth', label: '上個月', from: lastMonth, to: monthEnd(lastMonth) },
  ];
}

/** 符合的常用區間名稱（例如「本月」），沒有則為 null */
export function presetLabel(from, to, today = todayStr()) {
  return presets(today).find((p) => p.from === from && p.to === to)?.label ?? null;
}

// 整週（週一到週日，本週可到今天為止）、整月（本月可到今天為止）
const isWeek = (from, to, today) =>
  from === weekStart(from) && (to === shiftDate(from, 6) || (to === today && weekStart(today) === from));
const isMonth = (from, to, today) =>
  from === monthStart(from) && (to === monthEnd(from) || (to === today && monthStart(today) === from));

/**
 * 往前（dir = -1）或往後（dir = 1）移動一個區間：整月移一個月、整週移一週，其他移相同天數。
 * 結束日不超過今天；整段都在未來時回傳 null。
 */
export function shiftRange({ from, to }, dir, today = todayStr()) {
  let r;
  if (isMonth(from, to, today)) {
    const f = addMonths(from, dir);
    r = { from: f, to: monthEnd(f) };
  } else if (isWeek(from, to, today)) {
    const f = shiftDate(from, 7 * dir);
    r = { from: f, to: shiftDate(f, 6) };
  } else {
    const n = dayCount(from, to) * dir;
    r = { from: shiftDate(from, n), to: shiftDate(to, n) };
  }
  if (r.from > today) return null;
  if (r.to > today) r.to = today;
  return r;
}

/** 檢查自訂區間，回傳錯誤訊息或 null */
export function rangeError(from, to, today = todayStr()) {
  if (!from || !to) return '請選擇開始與結束日期';
  if (from > to) return '開始日期不可晚於結束日期';
  if (to > today) return '不能選擇未來的日期';
  if (dayCount(from, to) > MAX_RANGE_DAYS) return `查詢區間最多 ${MAX_RANGE_DAYS} 天`;
  return null;
}

/** 顯示用：今年省略年份，例如「12/04（五）」「2025/12/31（三）」 */
export function shortDate(d, today = todayStr()) {
  const md = `${d.slice(5, 7)}/${d.slice(8, 10)}（${weekday(d)}）`;
  return d.slice(0, 4) === today.slice(0, 4) ? md : `${d.slice(0, 4)}/${md}`;
}

/** 區間文字，例如「12/04（五）」「12/01（二）～12/04（五）」 */
export function rangeText(from, to, today = todayStr()) {
  return from === to ? shortDate(from, today) : `${shortDate(from, today)}～${shortDate(to, today)}`;
}
