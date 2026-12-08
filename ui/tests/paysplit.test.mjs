// 結帳的付款明細：node --test ui/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSplit, pick, removePart, remainingOf, settled, mainMethod } from '../js/paysplit.js';

const rows = (s) => s.parts.map((p) => [p.method, p.amount]);

test('直接點付款方式＝全額', () => {
  const s = createSplit(100);
  assert.equal(settled(s), false);
  assert.equal(pick(s, 'card', 0), null);
  assert.deepEqual(rows(s), [['card', 100]]);
  assert.equal(settled(s), true);
});

test('輸入金額再點＝付這個金額；最後直接點＝付清剩下', () => {
  const s = createSplit(100);
  assert.equal(pick(s, 'mall', 20), null);
  assert.equal(remainingOf(s), 80);
  assert.equal(settled(s), false);
  assert.equal(pick(s, 'epay', 30), null);
  assert.equal(pick(s, 'cash', 0), null);
  assert.deepEqual(rows(s), [['mall', 20], ['epay', 30], ['cash', 50]]);
  assert.equal(settled(s), true);
  assert.equal(mainMethod(s.parts), 'cash');
});

test('結清後再直接點另一種：換掉最後那筆', () => {
  const s = createSplit(100);
  pick(s, 'mall', 20);
  pick(s, 'cash', 0);
  assert.equal(pick(s, 'card', 0), null);
  assert.deepEqual(rows(s), [['mall', 20], ['card', 80]]);
  // 一開始就直接點：整筆換掉
  const t = createSplit(100);
  pick(t, 'cash', 0);
  pick(t, 'card', 0);
  assert.deepEqual(rows(t), [['card', 100]]);
  // 換成已用過的方式：合併成一行
  const u = createSplit(100);
  pick(u, 'mall', 20);
  pick(u, 'cash', 0);
  pick(u, 'mall', 0);
  assert.deepEqual(rows(u), [['mall', 100]]);
  // 全部用輸入金額付清：沒有「最後那筆」可換
  const v = createSplit(100);
  pick(v, 'mall', 40);
  pick(v, 'cash', 60);
  assert.match(pick(v, 'card', 0), /已經結清/);
  assert.deepEqual(rows(v), [['mall', 40], ['cash', 60]]);
});

test('同一種付款方式合併成一行', () => {
  const s = createSplit(100);
  pick(s, 'cash', 50);
  pick(s, 'mall', 20);
  pick(s, 'cash', 0);
  assert.deepEqual(rows(s), [['cash', 80], ['mall', 20]]);
  // 合併後再換方式：只移走「付清剩下」的部分
  pick(s, 'card', 0);
  assert.deepEqual(rows(s), [['cash', 50], ['mall', 20], ['card', 30]]);
});

test('超過未結金額：現金找零，其他方式不行', () => {
  const s = createSplit(80);
  pick(s, 'mall', 20);
  assert.match(pick(s, 'card', 100), /超過未結/);
  assert.deepEqual(rows(s), [['mall', 20]]);
  assert.equal(pick(s, 'cash', 100), null);
  assert.deepEqual(rows(s), [['mall', 20], ['cash', 60]]);
  assert.equal(s.change, 40);
  assert.equal(s.tendered, 100);
  assert.match(pick(s, 'cash', 5), /已經結清/);
});

test('移除付款', () => {
  const s = createSplit(100);
  pick(s, 'mall', 20);
  pick(s, 'cash', 0);
  removePart(s, 1);
  assert.deepEqual(rows(s), [['mall', 20]]);
  assert.equal(remainingOf(s), 80);
  pick(s, 'epay', 0);
  assert.deepEqual(rows(s), [['mall', 20], ['epay', 80]]);
});

test('修改交易沿用原本的付款；應收 0 元', () => {
  const s = createSplit(100, [{ method: 'mall', amount: 20 }, { method: 'cash', amount: 80 }]);
  assert.equal(settled(s), true);
  assert.match(pick(s, 'card', 0), /已經結清/);
  const z = createSplit(0);
  assert.equal(settled(z), false);
  pick(z, 'cash', 0);
  assert.deepEqual(rows(z), [['cash', 0]]);
  assert.equal(settled(z), true);
  pick(z, 'card', 0);
  assert.deepEqual(rows(z), [['card', 0]]);
});
