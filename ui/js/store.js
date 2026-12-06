// 畫面狀態與購物車操作。每次變更都會存到 localStorage，
// 程式意外關閉後重新開啟，未結帳的內容會自動恢復。

import { MAX_QTY, CHANNELS, boxDealApplies } from './config.js';
import { uid } from './util.js';
import { computeCart, AUTO_PACKING } from './calc.js';
import { PAIR_DRINK_SIZE, drinkKey } from './pairdeal.js';

const CART_KEY = 'pos-cart-v1';
const HELD_KEY = 'pos-held-v1';
/** 最多可同時掛幾張單 */
export const MAX_HELD = 20;

export const state = {
  settings: { storeName: '', posNo: '', cashier: '' },
  catalog: { categories: [], products: [] },
  /** 盒裝價格規則（商品／系統設定 → 系統） */
  boxRules: { tierPrice: 47, boxes: [], threeBoxProductId: null },
  dataDir: '',
  activeCategoryId: null,
  lines: [],
  selected: null,
  orderDiscount: null,
  /** 裝盒設定：auto＝自動找最優惠；manual＝依指定的盒數 */
  packing: { ...AUTO_PACKING },
  channel: CHANNELS[0].code,
  lastPayment: localStorage.getItem('pos-last-payment') || 'cash',
  /** 正在修改的交易（null 表示一般結帳） */
  editing: null,
  lastTxn: null,
  /** 最近一次加入或更新的明細，用來閃爍提示 */
  flash: null,
};

const listeners = new Set();
export function subscribe(fn) { listeners.add(fn); }
export function emit() {
  persist();
  for (const fn of listeners) fn(state);
}

function persist() {
  const { lines, orderDiscount, packing, channel, editing } = state;
  if (!lines.length && !editing) localStorage.removeItem(CART_KEY);
  else localStorage.setItem(CART_KEY, JSON.stringify({ lines, orderDiscount, packing, channel, editing }));
}

/** 啟動時恢復上次未完成的交易，回傳是否有恢復 */
export function restoreCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(CART_KEY));
    if (!saved || (!saved.lines?.length && !saved.editing)) return false;
    Object.assign(state, {
      lines: saved.lines || [],
      orderDiscount: saved.orderDiscount || null,
      packing: saved.packing?.mode ? saved.packing : { ...AUTO_PACKING },
      channel: saved.channel || state.channel,
      editing: saved.editing || null,
    });
    state.selected = state.lines.at(-1)?.uid ?? null;
    return true;
  } catch {
    return false;
  }
}

export const selectedLine = () => state.lines.find((l) => l.uid === state.selected) || null;
export const productById = (id) => state.catalog.products.find((p) => p.id === id);
export const categoryById = (id) => state.catalog.categories.find((c) => c.id === id);
export const activeCategories = () => state.catalog.categories.filter((c) => c.active);
export const productsOf = (catId) =>
  state.catalog.products.filter((p) => p.active && p.categoryId === catId);
export const productColor = (p) => p.color || categoryById(p.categoryId)?.color || '#6b7280';

/** 盒裝與搭配優惠需要的商品資訊（與 Rust 端 Store::pricing_context 相同） */
export function pricingContext() {
  const cats = new Set(state.catalog.categories.filter((c) => c.boxable).map((c) => c.id));
  const boxable = new Map();
  const pairItems = new Set();
  const largeDrinks = new Set();
  const pairCat = state.boxRules.pairCategoryId;
  let plainPrice = null;
  for (const p of state.catalog.products) {
    for (const v of p.variants || []) if (v.size === PAIR_DRINK_SIZE) largeDrinks.add(drinkKey(p.id, variantName(p, v)));
    if (p.variants?.length || p.comboSize > 0) continue;
    if (pairCat != null && p.categoryId === pairCat) pairItems.add(p.id);
    if (!cats.has(p.categoryId)) continue;
    boxable.set(p.id, !!p.isPlain);
    if (p.isPlain && p.active && plainPrice == null) plainPrice = p.price;
  }
  return { rules: state.boxRules, boxable, plainPrice, pairItems, largeDrinks };
}

/**
 * 甜甜圈、夾心貝、蛋糕、期間限定（即「可裝盒」的分類）共幾顆，含打折與招待的品項。
 * 回傳 { total, byCat: [[分類名稱, 顆數], ...] }，分類依排序。
 */
export function pieceCount(lines = state.lines) {
  const cats = state.catalog.categories.filter((c) => c.boxable).sort((a, b) => a.sortOrder - b.sortOrder);
  const by = new Map();
  for (const l of lines) {
    const p = productById(l.productId);
    if (!p || p.comboSize > 0 || !cats.some((c) => c.id === p.categoryId)) continue;
    by.set(p.categoryId, (by.get(p.categoryId) || 0) + l.qty);
  }
  const byCat = cats.filter((c) => by.has(c.id)).map((c) => [c.name, by.get(c.id)]);
  return { total: byCat.reduce((s, [, n]) => s + n, 0), byCat };
}

/** 盒裝計價資訊；外送平台不適用盒裝優惠時為 null（全部以單點價計算） */
const boxContext = (channel) => (boxDealApplies(channel) ? pricingContext() : null);

/** 依目前狀態計算整筆金額（含盒裝優惠） */
export const currentCart = (orderDiscount = state.orderDiscount) =>
  computeCart(state.lines, orderDiscount, { packing: state.packing, ctx: boxContext(state.channel) });

/** 飲品規格的品名，例如「拿鐵（冰・L）」 */
export function variantName(p, v) {
  const spec = [v.temp, v.size].filter(Boolean).join('・');
  return spec ? `${p.name}（${spec}）` : p.name;
}

function clampQty(q) { return Math.max(1, Math.min(MAX_QTY, q)); }

/** 加入商品（飲品需指定規格）。相同品項（無折扣、非招待）會合併數量。回傳錯誤訊息或 null。 */
export function addProduct(p, qty = 1, variant = null) {
  const name = variant ? variantName(p, variant) : p.name;
  const price = variant ? variant.price : p.price;
  const same = state.lines.find((l) => l.productId === p.id && l.name === name && l.unitPrice === price &&
    !l.comboSize && !l.isComp && !l.discount);
  if (same) {
    if (same.qty + qty > MAX_QTY) return `數量不可超過 ${MAX_QTY}`;
    same.qty += qty;
    select(same.uid, true);
  } else {
    const line = { uid: uid(), productId: p.id, name, unitPrice: price, qty: clampQty(qty),
      discount: null, isComp: false, comboSize: 0, components: [] };
    state.lines.push(line);
    select(line.uid, true);
  }
  emit();
  return null;
}

/** 目前「包材 → 三入盒」的總數 */
export function threeBoxQty() {
  const id = state.boxRules.threeBoxProductId;
  return state.lines.filter((l) => l.productId === id).reduce((s, l) => s + l.qty, 0);
}

/** 設定裝盒方式；三入盒的數量會同步到「包材 → 三入盒」品項。回傳錯誤訊息或 null。 */
export function setPacking(packing, threeBoxes = threeBoxQty()) {
  const id = state.boxRules.threeBoxProductId;
  const current = threeBoxQty();
  if (threeBoxes !== current) {
    const p = productById(id);
    if (!p) return '尚未設定三入盒商品，請到「商品／系統設定 → 系統」設定';
    // 只調整一般的三入盒明細（招待或打折的保持不變）
    let line = state.lines.find((l) => l.productId === id && !l.isComp && !l.discount);
    const others = current - (line?.qty ?? 0);
    const target = threeBoxes - others;
    if (target > MAX_QTY) return `數量不可超過 ${MAX_QTY}`;
    if (target <= 0) {
      if (line) state.lines.splice(state.lines.indexOf(line), 1);
    } else if (line) {
      line.qty = target;
    } else {
      line = { uid: uid(), productId: p.id, name: p.name, unitPrice: p.price, qty: target,
        discount: null, isComp: false, comboSize: 0, components: [] };
      state.lines.push(line);
    }
    if (line && target > 0) select(line.uid, true);
  }
  state.packing = packing.mode === 'manual'
    ? { mode: 'manual', counts: packing.counts.filter((c) => c.count > 0).map((c) => ({ size: c.size, count: c.count })) }
    : { ...AUTO_PACKING };
  emit();
  return null;
}

export function select(lineUid, flash = false) {
  state.selected = lineUid;
  state.flash = flash ? lineUid : null;
}

export function moveSelection(delta) {
  if (!state.lines.length) return;
  const i = state.lines.findIndex((l) => l.uid === state.selected);
  const next = i < 0 ? (delta > 0 ? 0 : state.lines.length - 1)
    : Math.max(0, Math.min(state.lines.length - 1, i + delta));
  select(state.lines[next].uid);
  emit();
}

export function setQty(qty) {
  const l = selectedLine();
  if (!l) return '請先點選要修改的品項';
  if (!Number.isInteger(qty) || qty < 1) return '數量至少為 1；要刪除請按「移除品項」';
  if (qty > MAX_QTY) return `數量不可超過 ${MAX_QTY}`;
  l.qty = qty;
  select(l.uid, true);
  emit();
  return null;
}

export function changeQty(delta) {
  const l = selectedLine();
  if (!l) return '請先點選要修改的品項';
  const q = l.qty + delta;
  if (q < 1) return '數量已是 1；要刪除請按「移除品項」';
  return setQty(q);
}

/** 移除選取的品項，回傳被移除的明細與位置（供復原） */
export function removeSelected() {
  const i = state.lines.findIndex((l) => l.uid === state.selected);
  if (i < 0) return null;
  const [removed] = state.lines.splice(i, 1);
  const neighbour = state.lines[i] || state.lines[i - 1];
  state.selected = neighbour?.uid ?? null;
  if (!state.lines.length) {
    state.orderDiscount = null;
    state.packing = { ...AUTO_PACKING };
  }
  emit();
  return { removed, index: i };
}

export function undoRemove({ removed, index }) {
  state.lines.splice(Math.min(index, state.lines.length), 0, removed);
  select(removed.uid, true);
  emit();
}

export function toggleComp() {
  const l = selectedLine();
  if (!l) return null;
  l.isComp = !l.isComp;
  select(l.uid, true);
  emit();
  return l;
}

export function setLineDiscount(spec) {
  const l = selectedLine();
  if (!l) return;
  l.discount = spec;
  if (spec) l.isComp = false;
  select(l.uid, true);
  emit();
}

/** 只對選取品項中的 n 個打折：拆成另一筆明細。回傳新明細。 */
export function splitSelected(n) {
  const l = selectedLine();
  if (!l || n >= l.qty) return l;
  l.qty -= n;
  const part = { ...l, uid: uid(), qty: n, components: [...(l.components || [])] };
  state.lines.splice(state.lines.indexOf(l) + 1, 0, part);
  select(part.uid, true);
  return part;
}

export function setOrderDiscount(spec) {
  state.orderDiscount = spec;
  emit();
}

export function setChannel(code) {
  state.channel = code;
  emit();
}

export function rememberPayment(code) {
  state.lastPayment = code;
  localStorage.setItem('pos-last-payment', code);
}

/** 清空目前交易（也會離開修改模式） */
export function resetCart() {
  state.lines = [];
  state.selected = null;
  state.orderDiscount = null;
  state.packing = { ...AUTO_PACKING };
  state.editing = null;
  state.channel = CHANNELS[0].code;
  emit();
}

// ───────── 掛單／提單 ─────────
// 掛起的交易存在 localStorage（與未結帳的購物車相同），程式重開後仍在。

/** 目前掛著的單，依掛單先後排列 */
export function heldOrders() {
  try {
    const list = JSON.parse(localStorage.getItem(HELD_KEY));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveHeld(list) {
  if (list.length) localStorage.setItem(HELD_KEY, JSON.stringify(list));
  else localStorage.removeItem(HELD_KEY);
}

/** 還能不能掛單；可以時回傳 null，否則回傳原因 */
export function holdError() {
  if (state.editing) return '修改交易時不能掛單，請先儲存或取消修改';
  if (!state.lines.length) return '目前沒有品項可以掛單';
  if (heldOrders().length >= MAX_HELD) return `最多只能掛 ${MAX_HELD} 張單，請先提單或刪除不要的掛單`;
  return null;
}

/**
 * 掛單：暫存目前的交易並清空購物車。成功回傳掛起的單，失敗回傳錯誤訊息字串。
 * remindOn：提醒日期（YYYY-MM-DD，可省略）；note：備註（例如客人姓名、取貨時間）
 */
export function holdCart({ remindOn = null, note = '' } = {}) {
  const error = holdError();
  if (error) return error;
  const list = heldOrders();
  const order = {
    id: uid(),
    no: Math.max(0, ...list.map((x) => x.no || 0)) + 1, // 全部提完後從 1 重新編號
    at: new Date().toISOString(),
    lines: state.lines,
    orderDiscount: state.orderDiscount,
    packing: state.packing,
    channel: state.channel,
    remindOn: remindOn || null,
    note: note || '',
  };
  saveHeld([...list, order]);
  resetCart();
  return order;
}

/** 從掛單清單取出（並移除）一張單 */
export function takeHeld(id) {
  const list = heldOrders();
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const [order] = list.splice(i, 1);
  saveHeld(list);
  return order;
}

/** 修改掛單的提醒日期與備註 */
export function updateHeld(id, { remindOn, note }) {
  const list = heldOrders();
  const o = list.find((x) => x.id === id);
  if (!o) return;
  o.remindOn = remindOn || null;
  o.note = note || '';
  saveHeld(list);
  emit();
}

/** 刪除掛單（不載入） */
export function deleteHeld(id) {
  takeHeld(id);
  emit();
}

/** 把取出的掛單載入購物車（目前的購物車需已清空或已掛單） */
export function loadHeld(order) {
  Object.assign(state, {
    lines: order.lines || [],
    orderDiscount: order.orderDiscount || null,
    packing: order.packing?.mode ? order.packing : { ...AUTO_PACKING },
    channel: order.channel || CHANNELS[0].code,
    editing: null,
  });
  state.selected = state.lines.at(-1)?.uid ?? null;
  emit();
}

/** 掛單的金額與件數（以目前的價格規則計算） */
export function heldSummary(order) {
  const c = computeCart(order.lines || [], order.orderDiscount, {
    packing: order.packing?.mode ? order.packing : { ...AUTO_PACKING }, ctx: boxContext(order.channel || CHANNELS[0].code),
  });
  return { total: c.total, itemQty: c.itemQty };
}

/** 把已記錄的交易載入購物車進行修改 */
export function loadForEdit(t) {
  state.lines = t.lines.map((l) => ({
    uid: uid(),
    productId: l.productId,
    name: l.name,
    unitPrice: l.unitPrice,
    qty: l.qty,
    discount: !l.isComp && l.discount > 0 ? { kind: 'amount', value: l.discount } : null,
    isComp: l.isComp,
    comboSize: l.comboSize,
    components: l.components,
  }));
  state.orderDiscount = t.orderDiscount > 0 ? { kind: 'amount', value: t.orderDiscount } : null;
  state.packing = t.packing?.mode === 'manual'
    ? { mode: 'manual', counts: (t.packing.counts || []).map((c) => ({ ...c })) }
    : { ...AUTO_PACKING };
  state.channel = t.channel;
  state.editing = { id: t.id, txnNo: t.txnNo, total: t.total, payment: t.payment, payments: t.payments || [], refNo: t.refNo, note: t.note };
  state.selected = state.lines[0]?.uid ?? null;
  emit();
}
