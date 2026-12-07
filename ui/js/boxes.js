// 盒裝計價（與 Rust 端 crates/pos-core/src/boxes.rs 完全相同的演算法；入帳時以 Rust 端為準）。
//
// - 綜合盒（6 入 $260、12 入 $460）以基準價（$47）計，高於基準價的補差價，原味視同基準價
// - 全原味盒（6 入 $220、12 入 $400）
// - 任何一盒若比散裝貴，以散裝價計
// - 三入盒不打折：每個三入盒保留 3 顆以散裝價計
// 自動模式找出總價最低（同價時盒數最少）的裝法；指定模式依指定盒數計算，其餘散裝。
// 共用測試案例：crates/pos-core/tests/box_cases.json（ui/tests/boxes.test.mjs）

/** @typedef {{ productId: number, name: string, price: number, plain: boolean }} Unit */

function sortUnits(units, tier) {
  units.sort((a, b) =>
    Math.min(b.price, tier) - Math.min(a.price, tier) || b.price - a.price || a.productId - b.productId);
}

const sumPrice = (units) => units.reduce((s, u) => s + u.price, 0);
const excess = (units, tier) => units.reduce((s, u) => s + Math.max(0, u.price - tier), 0);
const mixedCost = (units, t, tier) => Math.min(t.price + excess(units, tier), sumPrice(units));
const plainCost = (units, t) => Math.min(t.plainPrice, sumPrice(units));

/** 列舉 0..=caps[i] 的所有組合（字典序） */
function forEachCombo(caps, f) {
  const cur = [];
  const rec = () => {
    if (cur.length === caps.length) { f(cur); return; }
    for (let v = 0; v <= caps[cur.length]; v++) {
      cur.push(v);
      rec();
      cur.pop();
    }
  };
  rec();
}

export class BoxError extends Error {}

/**
 * 計算盒裝方案。
 * @param {Unit[]} units 可裝盒的品項（每顆一筆）
 * @param rules { tierPrice, boxes: [{ size, price, plainPrice }] }
 * @param packing { mode: 'auto' | 'manual', counts: [{ size, count }] }
 * @param {number} threeBoxes 三入盒個數
 */
export function plan(units, rules, packing, threeBoxes = 0) {
  const tier = rules.tierPrice;
  const types = rules.boxes.filter((b) => b.size > 0)
    .map((b) => ({ size: b.size, price: b.price, plainPrice: b.plainPrice }))
    .sort((a, b) => b.size - a.size);

  const n = units.length;
  const plain = units.filter((u) => u.plain);
  const others = units.filter((u) => !u.plain);
  sortUnits(plain, tier);
  sortUnits(others, tier);

  const manual = packing?.mode === 'manual';
  const wanted = types.map((t) => (packing?.counts || [])
    .filter((c) => c.size === t.size).reduce((s, c) => s + Math.max(0, c.count), 0));
  const requestedThree = Math.max(0, threeBoxes) * 3;

  // 三入盒不論自動或指定，都不可超過可裝盒的顆數（避免按錯多收包材費）
  if (requestedThree > n) {
    throw new BoxError(`三入盒 ${threeBoxes} 盒需要 ${requestedThree} 顆，目前只有 ${n} 顆可裝盒，請減少三入盒`);
  }
  if (manual) {
    const need = types.reduce((s, t, i) => s + t.size * wanted[i], 0) + requestedThree;
    if (need > n) throw new BoxError(`裝盒設定需要 ${need} 顆，目前只有 ${n} 顆可裝盒，請調整盒數或改回自動`);
  }
  const reserve = Math.min(requestedThree, n);

  // 自動模式：若大盒的價格不高於等量的小盒，小盒最多用到「湊不滿一個大盒」的數量
  const caps = (plainMode) => types.map((t, i) => {
    let cap = Math.floor(n / t.size);
    for (const big of types.slice(0, i)) {
      if (big.size % t.size === 0) {
        const k = big.size / t.size;
        const [pb, ps] = plainMode ? [big.plainPrice, t.plainPrice] : [big.price, t.price];
        if (pb <= ps * k) cap = Math.min(cap, k - 1);
      }
    }
    return cap;
  });
  const plainCaps = manual ? wanted : caps(true);
  const mixedCaps = manual ? wanted : caps(false);

  let best = null;
  forEachCombo(plainCaps, (pb) => {
    const usedPlain = pb.reduce((s, c, i) => s + c * types[i].size, 0);
    if (usedPlain > plain.length) return;
    const pool = [...others, ...plain.slice(usedPlain)];
    sortUnits(pool, tier);

    let plainPart = 0;
    let at = 0;
    pb.forEach((c, i) => {
      for (let k = 0; k < c; k++) {
        plainPart += plainCost(plain.slice(at, at + types[i].size), types[i]);
        at += types[i].size;
      }
    });

    const tryMixed = (mb) => {
      const boxed = mb.reduce((s, c, i) => s + c * types[i].size, 0);
      if (usedPlain + boxed + reserve > n) return;
      for (const ascending of [false, true]) {
        let cost = plainPart;
        let pos = 0;
        const order = types.map((_, i) => i);
        if (ascending) order.reverse();
        for (const i of order) {
          for (let k = 0; k < mb[i]; k++) {
            cost += mixedCost(pool.slice(pos, pos + types[i].size), types[i], tier);
            pos += types[i].size;
          }
        }
        cost += sumPrice(pool.slice(pos));
        const boxes = pb.reduce((s, c) => s + c, 0) + mb.reduce((s, c) => s + c, 0);
        if (!best || cost < best.cost || (cost === best.cost && boxes < best.boxes)) {
          best = { cost, boxes, plainCounts: [...pb], mixedCounts: [...mb], ascending };
        }
      }
    };

    if (manual) tryMixed(wanted.map((w, i) => w - pb[i]));
    else forEachCombo(mixedCaps, tryMixed);
  });

  if (!best) throw new BoxError('無法計算裝盒方式');
  return buildPlan(best, types, plain, others, tier, reserve, Math.max(0, threeBoxes));
}

function aggregate(units) {
  const items = [];
  for (const u of units) {
    const c = items.find((x) => x.productId === u.productId && x.name === u.name);
    if (c) c.qty += 1;
    else items.push({ productId: u.productId, name: u.name, qty: 1 });
  }
  return items;
}

function boxResult(size, kind, units, price) {
  const original = sumPrice(units);
  return { size, kind, price, original, discount: original - price, items: aggregate(units) };
}

function buildPlan(best, types, plain, others, tier, reserve, threeBoxes) {
  const boxes = [];
  let at = 0;
  best.plainCounts.forEach((c, i) => {
    for (let k = 0; k < c; k++) {
      const u = plain.slice(at, at + types[i].size);
      boxes.push(boxResult(types[i].size, 'plain', u, plainCost(u, types[i])));
      at += types[i].size;
    }
  });
  const pool = [...others, ...plain.slice(at)];
  sortUnits(pool, tier);
  const order = types.map((_, i) => i);
  if (best.ascending) order.reverse();
  let pos = 0;
  for (const i of order) {
    for (let k = 0; k < best.mixedCounts[i]; k++) {
      const u = pool.slice(pos, pos + types[i].size);
      boxes.push(boxResult(types[i].size, 'mixed', u, mixedCost(u, types[i], tier)));
      pos += types[i].size;
    }
  }
  // 三入盒保留剩餘品項的最後幾顆（以散裝價計）
  const rest = pool.slice(pos);
  const reserved = rest.slice(rest.length - reserve);
  for (let k = 0; k < threeBoxes; k++) {
    const u = reserved.slice(Math.min(k * 3, reserved.length), Math.min((k + 1) * 3, reserved.length));
    boxes.push(boxResult(3, 'three', u, sumPrice(u)));
  }
  const loose = rest.slice(0, rest.length - reserve);

  const original = sumPrice(plain) + sumPrice(others);
  return {
    boxes,
    looseQty: loose.length,
    eligibleQty: plain.length + others.length,
    original,
    charged: best.cost,
    discount: original - best.cost,
  };
}

/** 盒子的顯示名稱 */
export function boxLabel(b) {
  if (b.kind === 'three') return '三入盒（原價）';
  return `${b.size}入盒（${b.kind === 'plain' ? '全原味' : '綜合'}）`;
}

/** 盒子的簡短名稱，用在小計下方的「盒裝」列：12入綜合、6入全原味、三入盒 */
export function boxShortLabel(b) {
  if (b.kind === 'three') return '三入盒';
  return `${b.size}入${b.kind === 'plain' ? '全原味' : '綜合'}`;
}

/**
 * 依盒型合併計數，順序固定（大盒在前，同尺寸綜合在前，三入盒最後），
 * 例如 ['12入綜合×1', '6入全原味×1', '三入盒×2']；沒有盒子時為空陣列
 */
export function boxCounts(boxes) {
  const rank = (b) => (b.kind === 'three' ? 0 : b.size * 2 + (b.kind === 'plain' ? 0 : 1));
  const groups = new Map();
  for (const b of boxes) {
    const key = `${b.size}-${b.kind}`;
    const g = groups.get(key) || { box: b, count: 0 };
    g.count += 1;
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => rank(b.box) - rank(a.box))
    .map((g) => `${boxShortLabel(g.box)}×${g.count}`);
}

/** 日報表的盒子統計鍵值，例如 "12-mixed" */
export function boxKeyLabel(key) {
  const [size, kind] = key.split('-');
  return boxLabel({ size: Number(size), kind });
}
