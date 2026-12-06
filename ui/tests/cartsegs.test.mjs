// 購物車依盒子分段：node --test ui/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { segmentCart } from '../js/cartsegs.js';

const line = (uid, productId, qty, extra = {}) => ({ uid, productId, name: `p${productId}`, qty, unitPrice: 42, ...extra });
const box = (size, kind, items) => ({ size, kind, discount: 0, items: items.map(([productId, qty]) => ({ productId, name: `p${productId}`, qty })) });
const view = ({ segments, loose }) => ({
  segments: segments.map((s) => [s.box.kind, s.rows.map((r) => [r.line.uid, r.qty])]),
  loose: loose.map((r) => [r.line.uid, r.qty, r.partial]),
});

test('部分裝盒：同一品項拆成盒內與散裝兩列', () => {
  const lines = [line('a', 1, 8), line('b', 9, 1)];
  assert.deepEqual(view(segmentCart(lines, [box(6, 'plain', [[1, 6]])])), {
    segments: [['plain', [['a', 6]]]],
    loose: [['a', 2, true], ['b', 1, false]],
  });
});

test('跨兩盒；各段依品項在購物車的順序排列', () => {
  const lines = [line('x', 2, 3), line('a', 1, 9), line('y', 3, 3)];
  // 盒裝方案先全原味盒再綜合盒；畫面上綜合盒（含第一個品項 x）排前面
  const boxes = [box(6, 'plain', [[1, 6]]), box(6, 'mixed', [[2, 3], [1, 3]]), box(3, 'three', [[3, 3]])];
  assert.deepEqual(view(segmentCart(lines, boxes)), {
    segments: [['mixed', [['x', 3], ['a', 3]]], ['plain', [['a', 6]]], ['three', [['y', 3]]]],
    loose: [],
  });
});

test('打折、招待、組合不放進盒子；同一商品的其他列照常分配', () => {
  const lines = [
    line('d', 1, 1, { discount: 5 }),
    line('c', 1, 1, { isComp: true }),
    line('k', 1, 1, { comboSize: 6 }),
    line('a', 1, 4),
    line('b', 1, 2),
  ];
  assert.deepEqual(view(segmentCart(lines, [box(6, 'plain', [[1, 6]])])), {
    segments: [['plain', [['a', 4], ['b', 2]]]],
    loose: [['d', 1, false], ['c', 1, false], ['k', 1, false]],
  });
});

test('沒有盒子：全部散裝', () => {
  const lines = [line('a', 1, 2)];
  assert.deepEqual(view(segmentCart(lines, [])), { segments: [], loose: [['a', 2, false]] });
});
