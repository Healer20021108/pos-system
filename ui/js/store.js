// 畫面狀態與購物車操作。每次變更都會存到 localStorage，
// 程式意外關閉後重新開啟，未結帳的內容會自動恢復。

import { MAX_QTY, CHANNELS } from './config.js';
import { uid } from './util.js';

const CART_KEY = 'pos-cart-v1';

export const state = {
  settings: { storeName: '', posNo: '', cashier: '' },
  catalog: { categories: [], products: [] },
  dataDir: '',
  activeCategoryId: null,
  lines: [],
  selected: null,
  orderDiscount: null,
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
  const { lines, orderDiscount, channel, editing } = state;
  if (!lines.length && !editing) localStorage.removeItem(CART_KEY);
  else localStorage.setItem(CART_KEY, JSON.stringify({ lines, orderDiscount, channel, editing }));
}

/** 啟動時恢復上次未完成的交易，回傳是否有恢復 */
export function restoreCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(CART_KEY));
    if (!saved || (!saved.lines?.length && !saved.editing)) return false;
    Object.assign(state, {
      lines: saved.lines || [],
      orderDiscount: saved.orderDiscount || null,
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

function clampQty(q) { return Math.max(1, Math.min(MAX_QTY, q)); }

/** 加入一般商品。相同商品（無折扣、非招待）會合併數量。回傳錯誤訊息或 null。 */
export function addProduct(p, qty = 1) {
  const same = state.lines.find((l) =>
    l.productId === p.id && !l.comboSize && !l.isComp && !l.discount && l.unitPrice === p.price);
  if (same) {
    if (same.qty + qty > MAX_QTY) return `數量不可超過 ${MAX_QTY}`;
    same.qty += qty;
    select(same.uid, true);
  } else {
    const line = { uid: uid(), productId: p.id, name: p.name, unitPrice: p.price, qty: clampQty(qty),
      discount: null, isComp: false, comboSize: 0, components: [] };
    state.lines.push(line);
    select(line.uid, true);
  }
  emit();
  return null;
}

/** 加入組合商品（已挑好內容） */
export function addCombo(p, components, qty = 1) {
  const line = { uid: uid(), productId: p.id, name: p.name, unitPrice: p.price, qty: clampQty(qty),
    discount: null, isComp: false, comboSize: p.comboSize, components };
  state.lines.push(line);
  select(line.uid, true);
  emit();
}

export function setComponents(lineUid, components) {
  const l = state.lines.find((x) => x.uid === lineUid);
  if (!l) return;
  l.components = components;
  select(l.uid, true);
  emit();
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
  if (!state.lines.length) state.orderDiscount = null;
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
  state.editing = null;
  state.channel = CHANNELS[0].code;
  emit();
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
  state.channel = t.channel;
  state.editing = { id: t.id, txnNo: t.txnNo, total: t.total, payment: t.payment, refNo: t.refNo, note: t.note };
  state.selected = state.lines[0]?.uid ?? null;
  emit();
}
