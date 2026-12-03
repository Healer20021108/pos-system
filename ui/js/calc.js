// 前端即時計算金額（與 Rust 端 pos-core/src/calc.rs 規則一致；入帳時以 Rust 端為準）。
//
// 折扣以「規則」保存：{ kind: 'amount', value: 元 } 或 { kind: 'rate', value: 90 }（= 9 折）。
// 這樣數量改變時，打折金額會跟著重算。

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

/** 計算單一明細 */
export function computeLine(line) {
  const gross = line.unitPrice * line.qty;
  const discount = line.isComp ? gross : discountAmount(line.discount, gross);
  return { gross, discount, lineTotal: gross - discount };
}

/** 計算整筆交易 */
export function computeCart(lines, orderDiscountSpec) {
  const computed = lines.map((l) => ({ ...l, ...computeLine(l) }));
  const subtotal = computed.reduce((s, l) => s + l.gross, 0);
  const lineDiscount = computed.reduce((s, l) => s + l.discount, 0);
  const afterLines = subtotal - lineDiscount;
  const orderDiscount = discountAmount(orderDiscountSpec, afterLines);
  return {
    lines: computed,
    subtotal,
    lineDiscount,
    orderDiscount,
    discountTotal: lineDiscount + orderDiscount,
    total: afterLines - orderDiscount,
    itemQty: computed.reduce((s, l) => s + l.qty, 0),
  };
}

/** 轉成送往 Rust 的 OrderDraft */
export function toDraft(lines, orderDiscountSpec, meta) {
  const c = computeCart(lines, orderDiscountSpec);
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
    channel: meta.channel,
    payment: meta.payment,
    refNo: meta.refNo || '',
    note: meta.note || '',
  };
}
