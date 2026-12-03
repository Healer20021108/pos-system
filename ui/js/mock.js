// 瀏覽器試用模式的假後端：資料存在 localStorage，規則與 Rust 端相同。
// 正式使用請執行桌面程式，資料會存在本機 SQLite 資料庫。

import { todayStr } from './util.js';

const KEY = 'pos-demo-db-v1';
const MAX_QTY = 999;

function seed() {
  const cats = [
    ['Ring', '#c0504d'], ['Shell', '#c0504d'], ['Cake', '#c0504d'],
    ['Mini', '#8064a2'], ['禮盒', '#d17a22'], ['飲品', '#4f81bd'],
  ].map(([name, color], i) => ({ id: i + 1, name, color, sortOrder: i, active: true }));
  const [ring, shell, cake, mini, gift, drink] = cats.map((c) => c.id);
  const rows = [
    [ring, '原味糖霜', 45], [ring, '巧克力', 50], [ring, '草莓', 50], [ring, '抹茶', 55], [ring, '肉桂糖', 45],
    [shell, '卡士達', 55], [shell, '巧克力奶油', 55], [shell, '覆盆子果醬', 55],
    [cake, '經典蛋糕', 50], [cake, '藍莓蛋糕', 55],
    [mini, '迷你原味', 25], [mini, '迷你巧克力', 28],
    [gift, '原味6入盒', 240], [gift, '綜合6入盒', 300, 6, [ring, shell, cake]],
    [gift, '綜合12入盒', 560, 12, [ring, shell, cake]], [gift, '迷你12入盒', 280, 12, [mini]],
    [drink, '美式咖啡', 60], [drink, '拿鐵', 80],
  ];
  const products = rows.map(([categoryId, name, price, comboSize = 0, ids = []], i) => ({
    id: i + 1, categoryId, name, price, color: null, sortOrder: i, active: true,
    comboSize, comboCategoryIds: ids,
  }));
  return {
    settings: { storeName: '我的門市', posNo: '01', cashier: '收銀員' },
    categories: cats, products, transactions: [], audit: [], nextId: 1000,
  };
}

let db = load();
function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) || seed(); } catch { return seed(); }
}
const save = () => localStorage.setItem(KEY, JSON.stringify(db));
const clone = (x) => JSON.parse(JSON.stringify(x));
const nextId = () => ++db.nextId;
const pad = (n) => String(n).padStart(2, '0');
function nowStr() {
  const d = new Date();
  return `${todayStr(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const fail = (msg) => { throw msg; };
const sortByOrder = (a, b) => a.sortOrder - b.sortOrder || a.id - b.id;

function compute(d) {
  if (!d.lines?.length) fail('交易內容是空的，請先點選商品');
  if (!d.channel?.trim()) fail('請選擇銷售方式');
  if (!d.payment?.trim()) fail('請選擇付款方式');
  const lines = d.lines.map((l) => {
    const name = l.name.trim();
    if (!(l.qty >= 1 && l.qty <= MAX_QTY)) fail(`「${name}」數量需介於 1 到 ${MAX_QTY}`);
    const gross = l.unitPrice * l.qty;
    const discount = l.isComp ? gross : l.discount;
    if (discount < 0 || discount > gross) fail(`「${name}」折扣不正確`);
    if (l.comboSize > 0) {
      const picked = l.components.reduce((s, c) => s + c.qty, 0);
      if (picked !== l.comboSize) fail(`「${name}」需挑選 ${l.comboSize} 件，目前選了 ${picked} 件`);
    }
    return { ...l, name, discount, gross, lineTotal: gross - discount };
  });
  const subtotal = lines.reduce((s, l) => s + l.gross, 0);
  const lineDiscount = lines.reduce((s, l) => s + l.discount, 0);
  if (d.orderDiscount < 0 || d.orderDiscount > subtotal - lineDiscount) fail('整筆折扣不正確');
  return {
    lines, subtotal, lineDiscount, orderDiscount: d.orderDiscount,
    discountTotal: lineDiscount + d.orderDiscount,
    total: subtotal - lineDiscount - d.orderDiscount,
    itemQty: lines.reduce((s, l) => s + l.qty, 0),
  };
}

function audit(t, action, reason, before) {
  db.audit.push({ id: nextId(), txnId: t.id, action, reason, at: nowStr(), cashier: db.settings.cashier, before: before ? clone(before) : null });
}

function getTxn(id) {
  return db.transactions.find((t) => t.id === id) || fail('找不到這筆交易');
}

const handlers = {
  bootstrap: () => ({
    settings: db.settings,
    catalog: { categories: [...db.categories].sort(sortByOrder), products: [...db.products].sort(sortByOrder) },
    today: todayStr(),
    dataDir: '（瀏覽器試用模式：資料存在此瀏覽器）',
  }),
  save_settings: ({ settings }) => {
    const s = { storeName: settings.storeName.trim(), posNo: settings.posNo.trim(), cashier: settings.cashier.trim() };
    if (!s.storeName || !s.posNo || !s.cashier) fail('門市名稱、機號、收銀員都必須填寫');
    db.settings = s;
    return s;
  },
  save_category: ({ input }) => {
    const name = input.name.trim();
    if (!name) fail('請輸入分類名稱');
    const c = { ...input, name, color: input.color.toLowerCase() };
    if (input.id) {
      const i = db.categories.findIndex((x) => x.id === input.id);
      if (i < 0) fail('找不到此分類');
      db.categories[i] = c;
    } else {
      c.id = nextId();
      db.categories.push(c);
    }
    return c;
  },
  save_product: ({ input }) => {
    const name = input.name.trim();
    if (!name) fail('請輸入商品名稱');
    if (!(input.price >= 0 && input.price <= 1000000)) fail('售價需介於 0 到 1,000,000 元');
    if (!db.categories.some((c) => c.id === input.categoryId)) fail('請選擇商品所屬分類');
    if (input.comboSize > 0 && !input.comboCategoryIds.length) fail('組合商品需至少選擇一個可挑選的分類');
    const p = { ...input, name, comboCategoryIds: input.comboSize > 0 ? input.comboCategoryIds : [] };
    if (input.id) {
      const i = db.products.findIndex((x) => x.id === input.id);
      if (i < 0) fail('找不到此商品');
      db.products[i] = p;
    } else {
      p.id = nextId();
      db.products.push(p);
    }
    return p;
  },
  checkout: ({ draft }) => {
    const c = compute(draft);
    const now = nowStr();
    const date = now.slice(0, 10);
    const seq = Math.max(0, ...db.transactions.filter((t) => t.businessDate === date).map((t) => t.seq)) + 1;
    const t = {
      id: nextId(), seq, txnNo: `${date.replaceAll('-', '')}-${String(seq).padStart(4, '0')}`,
      businessDate: date, createdAt: now, updatedAt: now, status: 'completed',
      channel: draft.channel, payment: draft.payment, refNo: draft.refNo.trim(), note: draft.note.trim(),
      cashier: db.settings.cashier, posNo: db.settings.posNo, ...c, voidReason: '', editCount: 0,
    };
    db.transactions.push(t);
    audit(t, 'create', '', null);
    return t;
  },
  list_transactions: ({ date, includeVoided }) =>
    db.transactions
      .filter((t) => t.businessDate === date && (includeVoided || t.status === 'completed'))
      .sort((a, b) => b.seq - a.seq),
  update_transaction: ({ id, draft, reason }) => {
    if (!reason?.trim()) fail('請選擇或輸入原因');
    const t = getTxn(id);
    if (t.status === 'voided') fail('已刪除的交易不能修改，請先還原');
    const c = compute(draft);
    const before = clone(t);
    Object.assign(t, c, {
      channel: draft.channel, payment: draft.payment, refNo: draft.refNo.trim(), note: draft.note.trim(),
      updatedAt: nowStr(), editCount: t.editCount + 1,
    });
    audit(t, 'update', reason.trim(), before);
    return t;
  },
  void_transaction: ({ id, reason }) => {
    if (!reason?.trim()) fail('請選擇或輸入原因');
    const t = getTxn(id);
    if (t.status === 'voided') fail('這筆交易已經刪除了');
    const before = clone(t);
    Object.assign(t, { status: 'voided', voidReason: reason.trim(), updatedAt: nowStr() });
    audit(t, 'void', reason.trim(), before);
    return t;
  },
  restore_transaction: ({ id }) => {
    const t = getTxn(id);
    if (t.status !== 'voided') fail('這筆交易沒有被刪除');
    const before = clone(t);
    Object.assign(t, { status: 'completed', voidReason: '', updatedAt: nowStr() });
    audit(t, 'restore', '', before);
    return t;
  },
  audit_log: ({ id }) => db.audit.filter((a) => a.txnId === id),
  daily_summary: ({ date }) => {
    const all = db.transactions.filter((t) => t.businessDate === date);
    const ok = all.filter((t) => t.status === 'completed');
    const bucket = (key) => {
      const m = new Map();
      for (const t of ok) {
        const b = m.get(t[key]) || { key: t[key], count: 0, amount: 0 };
        b.count += 1; b.amount += t.total; m.set(t[key], b);
      }
      return [...m.values()].sort((a, b) => a.key.localeCompare(b.key));
    };
    const prods = new Map();
    const comboItems = new Map();
    let compQty = 0;
    for (const t of ok) for (const l of t.lines) {
      const k = `${l.productId}|${l.name}`;
      const p = prods.get(k) || { productId: l.productId, name: l.name, qty: 0, compQty: 0, amount: 0 };
      p.qty += l.qty; p.amount += l.lineTotal;
      if (l.isComp) { p.compQty += l.qty; compQty += l.qty; }
      prods.set(k, p);
      for (const c of l.components || []) {
        const ck = `${c.productId}|${c.name}`;
        const it = comboItems.get(ck) || { productId: c.productId, name: c.name, qty: 0, compQty: 0, amount: 0 };
        it.qty += c.qty * l.qty;
        if (l.isComp) it.compQty += c.qty * l.qty;
        comboItems.set(ck, it);
      }
    }
    const sum = (k) => ok.reduce((s, t) => s + t[k], 0);
    return {
      businessDate: date, txnCount: ok.length, voidedCount: all.length - ok.length,
      itemQty: sum('itemQty'), subtotal: sum('subtotal'), discountTotal: sum('discountTotal'), total: sum('total'),
      compQty, byChannel: bucket('channel'), byPayment: bucket('payment'),
      products: [...prods.values()].sort((a, b) => b.qty - a.qty || b.amount - a.amount),
      comboItems: [...comboItems.values()].sort((a, b) => b.qty - a.qty),
    };
  },
};

export async function invoke(cmd, args) {
  const fn = handlers[cmd];
  if (!fn) throw `未知指令：${cmd}`;
  const result = clone(fn(args || {}));
  save();
  return result;
}
