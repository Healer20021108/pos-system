// 結帳的付款明細（不含畫面，方便測試）。
//
// 按法：
// - 先輸入金額再點付款方式：用這個方式付這個金額（可重複，付款方式數量不限）
// - 不輸入金額直接點付款方式：剩下的金額全部用它付（還沒付過就是全額）
// - 已經結清後再直接點另一種方式：把最後那筆「付清剩下」換成新的方式（點錯重選）
// - 同一種付款方式合併成一行
// - 現金收超過未付金額：只記未付的部分，另外算出找零

/** 建立付款明細；parts 為已有的付款（例如修改交易時原本的拆分） */
export function createSplit(total, parts = []) {
  return { total, parts: parts.map((p) => ({ method: p.method, amount: p.amount })), last: null, change: 0, tendered: 0 };
}

export const paidOf = (s) => s.parts.reduce((a, p) => a + p.amount, 0);
export const remainingOf = (s) => s.total - paidOf(s);
/** 應收 0 元時點過付款方式也算結清 */
export const settled = (s) => remainingOf(s) === 0 && (s.total > 0 || s.parts.length > 0);

function addTo(s, method, amount) {
  const same = s.parts.find((p) => p.method === method);
  if (same) same.amount += amount;
  else s.parts.push({ method, amount });
}

function takeFrom(s, method, amount) {
  const i = s.parts.findIndex((p) => p.method === method);
  if (i < 0) return;
  s.parts[i].amount -= amount;
  if (s.parts[i].amount <= 0) s.parts.splice(i, 1);
}

/**
 * 點付款方式。amount 為輸入的金額（0 表示沒輸入）。
 * 成功回傳 null，不能這樣付時回傳錯誤訊息（明細不變）。
 */
export function pick(s, method, amount, { name = method } = {}) {
  const remaining = remainingOf(s);
  if (amount > 0) {
    if (remaining <= 0) return '已經結清了；要改金額請先按 × 移除付款';
    let pay = amount;
    s.change = 0;
    s.tendered = 0;
    if (amount > remaining) {
      if (method !== 'cash') return `${name} $${amount} 超過未結的 $${remaining}`;
      pay = remaining; // 現金收多少、找多少
      s.change = amount - remaining;
      s.tendered = amount;
    }
    addTo(s, method, pay);
    s.last = null;
    return null;
  }
  if (remaining > 0) {
    addTo(s, method, remaining);
    s.last = { method, amount: remaining };
    s.change = 0;
    s.tendered = 0;
    return null;
  }
  if (s.total === 0 && s.parts.length === 0) {
    s.parts.push({ method, amount: 0 });
    s.last = { method, amount: 0 };
    return null;
  }
  // 已結清：把最後那筆「付清剩下」換成新的方式
  if (s.last) {
    if (s.last.method === method) return null;
    takeFrom(s, s.last.method, s.last.amount);
    if (s.total === 0) s.parts = [];
    addTo(s, method, s.last.amount);
    s.last = { method, amount: s.last.amount };
    return null;
  }
  return '已經結清了；要改付款方式請先按 × 移除付款';
}

/** 移除一行付款 */
export function removePart(s, i) {
  const [p] = s.parts.splice(i, 1);
  if (p && s.last?.method === p.method) s.last = null;
  s.change = 0;
  s.tendered = 0;
}

/** 金額最大的付款方式（相同時取先付的） */
export function mainMethod(parts) {
  let best = null;
  for (const p of parts) if (!best || p.amount > best.amount) best = p;
  return best?.method ?? '';
}
