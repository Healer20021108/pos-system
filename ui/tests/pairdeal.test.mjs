// 期間限定＋大杯飲品搭配優惠（與 Go 端 core/calc_test.go 的測試相同情境）：node --test ui/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCart } from '../js/calc.js';
import { drinkKey } from '../js/pairdeal.js';

const rules = {
  tierPrice: 47,
  boxes: [{ size: 12, price: 460, plainPrice: 400 }, { size: 6, price: 260, plainPrice: 220 }],
  pairCategoryId: 4,
  pairDiscount: 15,
};
// 1 = $47 甜甜圈；5 = $60 期間限定；6 = 拿鐵
const ctx = {
  rules,
  boxable: new Map([[1, false], [5, false]]),
  pairItems: new Set([5]),
  largeDrinks: new Set([drinkKey(6, '拿鐵（冰・L）')]),
};
let n = 0;
const line = (productId, name, unitPrice, qty, extra = {}) =>
  ({ uid: `u${n++}`, productId, name, unitPrice, qty, discount: null, isComp: false, comboSize: 0, components: [], ...extra });
const donut = (q) => line(1, '巧克力', 47, q);
const limited = (q) => line(5, '焦糖麋鹿', 60, q);
const latte = (size, q, extra) => line(6, `拿鐵（冰・${size}）`, 110, q, extra);
const run = (lines, c = ctx) => computeCart(lines, null, { ctx: c });

test('一顆期間限定配一杯大杯，無上限；組數取較少的一方', () => {
  const c = run([limited(1), latte('L', 1)]);
  assert.deepEqual([c.pairCount, c.pairDiscount, c.total], [1, 15, 60 + 110 - 15]);
  assert.equal(run([limited(3), latte('L', 2)]).pairCount, 2);
  assert.equal(run([limited(2), latte('L', 5)]).pairCount, 2);
});

test('中杯、打折或招待的飲品不算', () => {
  assert.equal(run([limited(1), latte('M', 1)]).pairDiscount, 0);
  assert.equal(run([limited(1), latte('L', 1, { discount: { kind: 'amount', value: 10 } })]).pairDiscount, 0);
  assert.equal(run([limited(1), latte('L', 1, { isComp: true })]).pairDiscount, 0);
});

test('不與盒裝疊加，自動選划算的', () => {
  // 6 顆期間限定裝盒只省 $22，搭 6 杯省 $90
  const a = run([limited(6), latte('L', 6)]);
  assert.deepEqual([a.pairCount, a.boxDiscount, a.boxes.length], [6, 0, 0]);
  // 5 顆甜甜圈＋1 顆期間限定湊成 6 入盒（省 $22）比搭配（省 $15）划算
  const b = run([donut(5), limited(1), latte('L', 1)]);
  assert.deepEqual([b.pairCount, b.boxDiscount], [0, 22]);
  // 11 顆甜甜圈＋2 顆期間限定＋1 杯：1 顆湊 12 入盒、另 1 顆搭配
  const c = run([donut(11), limited(2), latte('L', 1)]);
  assert.equal(c.pairCount, 1);
  assert.equal(c.boxes.length, 1);
});

test('外送平台（ctx 為 null）與未設定分類時不使用', () => {
  assert.equal(run([limited(1), latte('L', 1)], null).pairDiscount, 0);
  assert.equal(run([limited(1), latte('L', 1)], { ...ctx, rules: { ...rules, pairCategoryId: null } }).pairDiscount, 0);
});
