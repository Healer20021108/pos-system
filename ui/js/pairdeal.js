// 期間限定＋大杯飲品搭配優惠（與 Go 端 core/calc.go 的 planWithPairs 相同規則）。
//
// - 期間限定每顆可搭一杯大杯飲品折抵（預設 $15），無上限；組數取兩者較少的一方
// - 只算未打折、非招待、非組合的品項；外送平台不適用（呼叫端不傳 ctx）
// - 不與盒裝優惠疊加：系統逐一比較「幾顆拿去搭配、其餘裝盒」，取合計折扣最多的（相同時多搭配）

import { plan, BoxError } from './boxes.js';

/** 搭配優惠的飲品尺寸（大杯） */
export const PAIR_DRINK_SIZE = 'L';

/** 大杯飲品的識別鍵（商品編號＋規格品名） */
export const drinkKey = (productId, name) => `${productId}|${name}`;

const eligible = (l) => !l.isComp && !(l.discount > 0) && !(l.comboSize > 0);

/**
 * 把品項分成盒裝計價需要的幾類。
 * @param ctx { boxable: Map<商品編號, 是否原味>, pairItems: Set<商品編號>, largeDrinks: Set<drinkKey> }
 * @returns {{ units, pairUnits, pairLoose: number, drinks: number }}
 *   units：可裝盒的一般品項；pairUnits：可裝盒的期間限定；pairLoose：不可裝盒的期間限定顆數；drinks：大杯飲品杯數
 */
export function collectUnits(lines, ctx) {
  const units = [];
  const pairUnits = [];
  let pairLoose = 0;
  let drinks = 0;
  const pairItems = ctx.pairItems || new Set();
  const largeDrinks = ctx.largeDrinks || new Set();
  for (const l of lines) {
    if (!eligible(l)) continue;
    if (largeDrinks.has(drinkKey(l.productId, l.name))) drinks += l.qty;
    const pairable = pairItems.has(l.productId);
    if (!ctx.boxable.has(l.productId)) {
      if (pairable) pairLoose += l.qty;
      continue;
    }
    for (let i = 0; i < l.qty; i++) {
      const u = { productId: l.productId, name: l.name, price: l.unitPrice, plain: ctx.boxable.get(l.productId) };
      (pairable ? pairUnits : units).push(u);
    }
  }
  return { units, pairUnits, pairLoose, drinks };
}

/**
 * 盒裝方案＋搭配組數。盒數湊不齊（指定裝盒）的組合略過；全部不行時丟出原本（不搭配）的 BoxError。
 * @returns {{ plan, pairs: number }}
 */
export function planWithPairs({ units, pairUnits, pairLoose, drinks }, rules, packing, threeBoxes) {
  const amount = rules.pairCategoryId == null ? 0 : Math.max(0, rules.pairDiscount ?? 15);
  const tier = rules.tierPrice;
  const sorted = [...pairUnits].sort((a, b) =>
    Math.min(a.price, tier) - Math.min(b.price, tier) || a.price - b.price || b.productId - a.productId);
  const maxPairs = amount > 0 ? Math.max(0, Math.min(drinks, pairLoose + sorted.length)) : 0;
  const free = Math.min(pairLoose, maxPairs);
  const movable = maxPairs - free;
  let best = null;
  let firstErr = null;
  for (let j = 0; j <= movable; j++) {
    try {
      const p = plan(units.concat(sorted.slice(j)), rules, packing, threeBoxes);
      const pairs = free + j;
      const saved = p.discount + pairs * amount;
      if (!best || saved >= best.saved) best = { saved, plan: p, pairs };
    } catch (e) {
      if (!(e instanceof BoxError)) throw e;
      firstErr ??= e;
    }
  }
  if (!best) throw firstErr || new BoxError('無法計算裝盒方式');
  return { plan: best.plan, pairs: best.pairs, amount };
}
