// 前端即時計算金額（與 Rust 端 pos-core/src/calc.rs 規則一致；入帳時以 Rust 端為準）。
//
// 折扣以「規則」保存：{ kind: 'amount', value: 元 } 或 { kind: 'rate', value: 90 }（= 9 折）。
// 這樣數量改變時，打折金額會跟著重算。

import { plan, BoxError } from './boxes.js';

export const AUTO_PACKING = Object.freeze({ mode: 'auto', counts: [] });

/** 依折扣規則計算折扣金額，不會超過 base。 */
export function discountAmount(spec, base) {
  if (!spec || base <= 0) return 0;
  let amt = 0;
  if (spec.kind === 'amount') amt = spec.value;
  else if (spec.kind === 'rate') amt = base - Math.round((base * spec.value) / 100);
  return Math.max(0, Math.min(base, Math.round(amt)));
}

/** 折扣規則的顯示文字 */
export function discountLabel(spec) {
  if (!spec) return '';
  if (spec.kind === 'amount') return `折 ${spec.value} 元`;
  const v = spec.value % 10 === 0 ? spec.value / 10 : spec.value;
  return `${v} 折`;
}

/** 輸入「7」或「70」都視為 7 折，「85」為 85 折；不合理的數字回傳 null */
export function parseRate(raw) {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n)) return null;
  if (n >= 1 && n <= 9) return n * 10;
  if (n >= 10 && n <= 99) return n;
  return null;
}

/** 計算單一明細 */
export function computeLine(line) {
  const gross = line.unitPrice * line.qty;
  const discount = line.isComp ? gross : discountAmount(line.discount, gross);
  return { gross, discount, lineTotal: gross - discount };
}

/** 可參與盒裝的品項（每顆一筆）：可裝盒、未打折、非招待 */
function boxUnits(lines, ctx) {
  const units = [];
  for (const l of lines) {
    if (!ctx.boxable.has(l.productId) || l.isComp || l.discount > 0 || l.comboSize > 0) continue;
    for (let i = 0; i < l.qty; i++) {
      units.push({ productId: l.productId, name: l.name, price: l.unitPrice, plain: ctx.boxable.get(l.productId) });
    }
  }
  return units;
}

/**
 * 計算整筆交易。
 * @param opts.packing 裝盒設定 { mode, counts }
 * @param opts.ctx 盒裝計價資訊 { rules, boxable: Map<商品編號, 是否原味>, plainPrice }
 */
export function computeCart(lines, orderDiscountSpec, { packing = AUTO_PACKING, ctx = null } = {}) {
  const computed = lines.map((l) => ({ ...l, ...computeLine(l) }));
  const subtotal = computed.reduce((s, l) => s + l.gross, 0);
  const lineDiscount = computed.reduce((s, l) => s + l.discount, 0);

  let units = [];
  let threeBoxes = 0;
  let boxPlan = null;
  let boxError = '';
  if (ctx) {
    units = boxUnits(computed, ctx);
    const threeId = ctx.rules.threeBoxProductId;
    threeBoxes = threeId == null ? 0
      : computed.filter((l) => l.productId === threeId).reduce((s, l) => s + l.qty, 0);
    try {
      boxPlan = plan(units, ctx.rules, packing, threeBoxes);
    } catch (e) {
      if (!(e instanceof BoxError)) throw e;
      boxError = e.message;
    }
  }
  const boxDiscount = boxPlan?.discount ?? 0;
  const afterLines = subtotal - lineDiscount - boxDiscount;
  const orderDiscount = discountAmount(orderDiscountSpec, afterLines);
  return {
    lines: computed,
    subtotal,
    lineDiscount,
    boxDiscount,
    boxes: boxPlan?.boxes ?? [],
    boxPlan,
    boxError,
    units,
    threeBoxes,
    orderDiscount,
    discountTotal: lineDiscount + boxDiscount + orderDiscount,
    total: afterLines - orderDiscount,
    itemQty: computed.reduce((s, l) => s + l.qty, 0),
  };
}

/**
 * 湊盒提示：再加 1～2 顆就能湊成一盒、比單買便宜時回傳提示。
 * @returns {{ qty, plain, unitPrice, extra, saving, size, kind } | null}
 */
export function boxHint(c, ctx, packing) {
  if (!ctx || packing?.mode === 'manual' || !c.boxPlan || !c.units.length) return null;
  const options = [{ plain: false, price: ctx.rules.tierPrice }];
  if (ctx.plainPrice != null) options.push({ plain: true, price: ctx.plainPrice });
  const count = (p) => {
    const m = new Map();
    for (const b of p.boxes) if (b.kind !== 'three') m.set(`${b.size}-${b.kind}`, (m.get(`${b.size}-${b.kind}`) || 0) + 1);
    return m;
  };
  const before = count(c.boxPlan);
  for (const qty of [1, 2]) {
    let best = null;
    for (const o of options) {
      const extra = Array.from({ length: qty }, () => ({ productId: -1, name: '', price: o.price, plain: o.plain }));
      const p = plan([...c.units, ...extra], ctx.rules, AUTO_PACKING, c.threeBoxes);
      const added = p.charged - c.boxPlan.charged;
      const saving = qty * o.price - added;
      if (saving <= 0 || (best && saving <= best.saving)) continue;
      // 找出多出來的盒子（取最大的）
      let box = null;
      for (const [key, n] of count(p)) {
        if (n > (before.get(key) || 0)) {
          const [size, kind] = key.split('-');
          if (!box || Number(size) > box.size) box = { size: Number(size), kind };
        }
      }
      if (box) best = { qty, plain: o.plain, unitPrice: o.price, extra: added, saving, ...box };
    }
    if (best) return best;
  }
  return null;
}

/** 轉成送往 Rust 的 OrderDraft（c 為 computeCart 的結果） */
export function toDraft(c, packing, meta) {
  return {
    lines: c.lines.map((l) => ({
      productId: l.productId,
      name: l.name,
      unitPrice: l.unitPrice,
      qty: l.qty,
      discount: l.isComp ? 0 : l.discount,
      isComp: !!l.isComp,
      comboSize: l.comboSize || 0,
      components: (l.components || []).map((x) => ({ productId: x.productId, name: x.name, qty: x.qty })),
    })),
    orderDiscount: c.orderDiscount,
    packing: {
      mode: packing?.mode === 'manual' ? 'manual' : 'auto',
      counts: packing?.mode === 'manual' ? packing.counts.filter((x) => x.count > 0) : [],
    },
    channel: meta.channel,
    payment: meta.payment,
    refNo: meta.refNo || '',
    note: meta.note || '',
  };
}
