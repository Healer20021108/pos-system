// 購物車依盒子分段顯示（不含畫面，方便測試）。
//
// 盒裝方案只記錄每一盒裝了哪些商品（商品編號＋顆數），這裡把它對應回購物車的品項列：
// 同一盒的品項排在一起成為一段；一個品項跨盒或部分散裝時拆成多列（各自的顆數）；
// 沒裝盒的部分（含打折、招待、組合等不能裝盒的品項）放在最後。

/** 能放進盒裝計價的品項（與 calc.js 的 boxUnits 相同條件；可裝盒的商品才會出現在盒子裡） */
const boxEligible = (l) => !l.isComp && !(l.discount > 0) && !(l.comboSize > 0);

/**
 * @param lines 已計算的品項（computeCart 的 lines，需有 uid、productId、qty）
 * @param boxes 盒裝方案的盒子（computeCart 的 boxes，含 items: [{ productId, qty }]）
 * @returns {{ segments: { box, rows: { line, qty }[] }[], loose: { line, qty, partial: boolean }[] }}
 */
export function segmentCart(lines, boxes) {
  const left = new Map(lines.map((l) => [l.uid, l.qty]));
  const order = new Map(lines.map((l, i) => [l.uid, i]));
  const segments = [];
  for (const box of boxes) {
    const rows = [];
    for (const item of box.items || []) {
      let need = item.qty;
      for (const l of lines) {
        if (need <= 0) break;
        if (l.productId !== item.productId || !boxEligible(l)) continue;
        const take = Math.min(need, left.get(l.uid));
        if (take <= 0) continue;
        left.set(l.uid, left.get(l.uid) - take);
        need -= take;
        const same = rows.find((r) => r.line.uid === l.uid);
        if (same) same.qty += take;
        else rows.push({ line: l, qty: take });
      }
    }
    rows.sort((a, b) => order.get(a.line.uid) - order.get(b.line.uid));
    segments.push({ box, rows });
  }
  // 各段依第一個品項在購物車的順序排列，畫面順序與點選順序接近
  const first = (s) => (s.rows.length ? order.get(s.rows[0].line.uid) : Infinity);
  segments.sort((a, b) => first(a) - first(b));
  const loose = lines
    .filter((l) => left.get(l.uid) > 0)
    .map((l) => ({ line: l, qty: left.get(l.uid), partial: left.get(l.uid) < l.qty }));
  return { segments, loose };
}
