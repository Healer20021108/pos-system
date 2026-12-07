// 前端盒裝計價與 Rust 端使用同一份測試案例：node --test ui/tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { plan, boxCounts } from '../js/boxes.js';

const cases = JSON.parse(readFileSync(new URL('../../crates/pos-core/tests/box_cases.json', import.meta.url), 'utf8'));
const rules = {
  tierPrice: 47,
  boxes: [{ size: 12, price: 460, plainPrice: 400 }, { size: 6, price: 260, plainPrice: 220 }],
};

for (const c of cases) {
  test(c.name, () => {
    const units = c.units.flatMap((g, i) =>
      Array.from({ length: g.qty }, () => ({ productId: i + 1, name: `品項${i + 1}`, price: g.price, plain: !!g.plain })));
    const packing = c.manual ? { mode: 'manual', counts: c.manual } : { mode: 'auto', counts: [] };
    if (c.expect.error) {
      assert.throws(() => plan(units, rules, packing, c.threeBoxes || 0));
      return;
    }
    const p = plan(units, rules, packing, c.threeBoxes || 0);
    if (c.expect.charged != null) assert.equal(p.charged, c.expect.charged);
    const got = p.boxes.map((b) => `${b.size}${b.kind[0]}`).sort();
    assert.deepEqual(got, [...(c.expect.boxes || [])].sort());
    assert.ok(p.boxes.every((b) => b.discount >= 0));
    assert.equal(p.discount, p.original - p.charged);
  });
}

test('大量品項仍可快速計算', () => {
  const units = Array.from({ length: 600 }, (_, i) => ({
    productId: i % 7, name: 'x', price: [42, 47, 57, 60][i % 4], plain: i % 4 === 0,
  }));
  const start = Date.now();
  const p = plan(units, rules, { mode: 'auto', counts: [] }, 0);
  assert.ok(p.charged < p.original);
  assert.ok(Date.now() - start < 2000);
});


test('盒裝列的盒型文字：依盒型合併，順序固定', () => {
  const b = (size, kind) => ({ size, kind, items: [] });
  // 盒裝方案裡的順序不影響顯示順序：大盒在前、同尺寸綜合在前、三入盒最後
  assert.deepEqual(boxCounts([b(3, 'three'), b(6, 'plain'), b(12, 'mixed'), b(6, 'mixed'), b(3, 'three'), b(12, 'plain')]),
    ['12入綜合×1', '12入全原味×1', '6入綜合×1', '6入全原味×1', '三入盒×2']);
  assert.deepEqual(boxCounts([b(6, 'mixed'), b(6, 'mixed')]), ['6入綜合×2']);
  assert.deepEqual(boxCounts([]), []);
});
