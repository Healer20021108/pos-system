// 交易查詢的日期區間：node --test ui/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  presets, presetLabel, shiftRange, rangeError, dayCount, monthEnd, weekStart, shortDate, rangeText,
} from '../js/range.js';

const TODAY = '2026-12-04'; // 星期五

test('常用區間', () => {
  const p = Object.fromEntries(presets(TODAY).map((x) => [x.key, [x.from, x.to]]));
  assert.deepEqual(p, {
    today: ['2026-12-04', '2026-12-04'],
    yesterday: ['2026-12-03', '2026-12-03'],
    week: ['2026-11-30', '2026-12-04'],
    last7: ['2026-11-28', '2026-12-04'],
    month: ['2026-12-01', '2026-12-04'],
    lastMonth: ['2026-11-01', '2026-11-30'],
  });
  // 一月的「上個月」跨年；週一的「本週」只有一天
  const jan = presets('2026-01-15').find((x) => x.key === 'lastMonth');
  assert.deepEqual([jan.from, jan.to], ['2025-12-01', '2025-12-31']);
  assert.equal(weekStart('2026-11-30'), '2026-11-30');
  assert.equal(weekStart('2026-12-06'), '2026-11-30', '星期日屬於前一個週一開始的那週');
  assert.equal(presetLabel('2026-12-01', '2026-12-04', TODAY), '本月');
  assert.equal(presetLabel('2026-12-02', '2026-12-04', TODAY), null);
});

test('前後移動：單日、整月、整週、自訂天數，不超過今天', () => {
  const r = (from, to) => ({ from, to });
  assert.deepEqual(shiftRange(r(TODAY, TODAY), -1, TODAY), r('2026-12-03', '2026-12-03'));
  assert.equal(shiftRange(r(TODAY, TODAY), 1, TODAY), null, '不能移到未來');
  // 本月 → 上個月整月 → 再往後回到本月（到今天為止）
  assert.deepEqual(shiftRange(r('2026-12-01', TODAY), -1, TODAY), r('2026-11-01', '2026-11-30'));
  assert.deepEqual(shiftRange(r('2026-11-01', '2026-11-30'), 1, TODAY), r('2026-12-01', TODAY));
  assert.deepEqual(shiftRange(r('2026-03-01', '2026-03-31'), -1, TODAY), r('2026-02-01', '2026-02-28'));
  // 本週 → 上週整週
  assert.deepEqual(shiftRange(r('2026-11-30', TODAY), -1, TODAY), r('2026-11-23', '2026-11-29'));
  assert.deepEqual(shiftRange(r('2026-11-23', '2026-11-29'), 1, TODAY), r('2026-11-30', TODAY));
  // 自訂 3 天
  assert.deepEqual(shiftRange(r('2026-12-01', '2026-12-03'), -1, TODAY), r('2026-11-28', '2026-11-30'));
  assert.deepEqual(shiftRange(r('2026-12-01', '2026-12-03'), 1, TODAY), r(TODAY, TODAY));
});

test('自訂區間檢查', () => {
  assert.equal(rangeError('2026-12-04', '2026-12-01', TODAY), '開始日期不可晚於結束日期');
  assert.equal(rangeError('2026-12-01', '2026-12-05', TODAY), '不能選擇未來的日期');
  assert.equal(rangeError('', '2026-12-01', TODAY), '請選擇開始與結束日期');
  assert.equal(dayCount('2025-12-04', TODAY), 366);
  assert.equal(rangeError('2025-12-04', TODAY, TODAY), null, '最多 366 天');
  assert.match(rangeError('2025-12-03', TODAY, TODAY), /最多 366 天/);
  assert.equal(monthEnd('2028-02-10'), '2028-02-29');
});

test('顯示文字：今年省略年份', () => {
  assert.equal(shortDate('2026-12-04', TODAY), '12/04（五）');
  assert.equal(shortDate('2025-12-31', TODAY), '2025/12/31（三）');
  assert.equal(rangeText('2026-12-01', '2026-12-04', TODAY), '12/01（二）～12/04（五）');
  assert.equal(rangeText(TODAY, TODAY, TODAY), '12/04（五）');
});
