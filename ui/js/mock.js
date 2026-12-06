// 瀏覽器試用模式的假後端：資料存在 localStorage，規則與 Rust 端相同。
// 正式使用請執行桌面程式，資料會存在本機 SQLite 資料庫。

import { todayStr } from './util.js';
import { BoxError } from './boxes.js';
import { collectUnits, planWithPairs, PAIR_DRINK_SIZE, drinkKey } from './pairdeal.js';

const KEY = 'pos-demo-db-v2';
const MAX_QTY = 999;

/** 門市菜單的預設簡稱（與 Rust 端 seed::SHORT_NAMES 相同） */
const SHORT_NAMES = {
  原味糖霜甜甜圈: '原味', 巧克力糖霜甜甜圈: '巧O', 抹茶甜甜圈: '抹O', 草莓糖霜甜甜圈: '草O',
  繽紛巧克力甜甜圈: '繽巧', 繽紛草莓甜甜圈: '繽草', 杏仁白巧克力甜甜圈: '杏仁', 花生糖霜甜甜圈: '花生',
  海鹽焦糖甜甜圈: '海鹽', 榛果脆脆甜甜圈: '脆脆', 可可餅乾甜甜圈: '可可', 肉桂糖甜甜圈: '肉桂',
  微笑檸檬夾心貝: '檸檬', 紐約起士夾心貝: '起士', 糖霜草莓夾心貝: '草貝',
  香草糖霜蛋糕: '香草', 醇黑巧克力糖霜蛋糕: '巧蛋', 核桃巧克力蛋糕: '核桃', 靜岡抹茶蛋糕: '抹蛋',
};

/** 門市原有的甜甜圈（與 Rust 端 seed::DONUTS 相同）：品名固定不能修改；第一項是唯一的原味 */
const DONUTS = [
  ['原味糖霜甜甜圈', 42], ['繽紛巧克力甜甜圈', 47], ['繽紛草莓甜甜圈', 47], ['海鹽焦糖甜甜圈', 47],
  ['杏仁白巧克力甜甜圈', 47], ['花生糖霜甜甜圈', 47], ['抹茶甜甜圈', 47], ['草莓糖霜甜甜圈', 47],
  ['巧克力糖霜甜甜圈', 47], ['肉桂糖甜甜圈', 47], ['可可餅乾甜甜圈', 57], ['榛果脆脆甜甜圈', 57],
];
const PLAIN_DONUT = DONUTS[0][0];
/** 門市原有的夾心貝、蛋糕（與 Rust 端 seed::SHELLS／CAKES 相同）：品名同樣固定 */
const SHELLS = [['微笑檸檬夾心貝', 57], ['紐約起士夾心貝', 57], ['糖霜草莓夾心貝', 57]];
const CAKES = [['香草糖霜蛋糕', 47], ['醇黑巧克力糖霜蛋糕', 57], ['核桃巧克力蛋糕', 57], ['靜岡抹茶蛋糕', 57]];
const isLockedName = (name) => [...DONUTS, ...SHELLS, ...CAKES].some(([n]) => n === name);

/** 與 Rust 端 crates/pos-core/src/seed.rs 相同的門市菜單 */
function seed() {
  const cats = [
    ['甜甜圈', '#c0504d', true], ['夾心貝', '#d17a22', true], ['蛋糕', '#b8860b', true], ['期間限定', '#2e8b57', true],
    ['飲品', '#4f81bd', false], ['包材', '#6b7280', false], ['物販品', '#8064a2', false], ['贈品', '#b0507f', false],
  ].map(([name, color, boxable], i) => ({ id: i + 1, name, color, sortOrder: i, active: true, boxable }));
  const [donut, shell, cake, limited, drink, pack, , gift] = cats.map((c) => c.id);
  const hotIced = (m, l) => [['熱', 'M', m], ['熱', 'L', l], ['冰', 'M', m], ['冰', 'L', l]];
  const rows = [
    ...DONUTS.map(([n, price]) => [donut, n, price, n === PLAIN_DONUT]),
    ...SHELLS.map(([n, price]) => [shell, n, price]),
    ...CAKES.map(([n, price]) => [cake, n, price]),
    ...['巧克力雪人', '莓好聖誕老人', '焦糖麋鹿', '開心果聖誕樹'].map((n) => [limited, n, 60]),
    [drink, '美式咖啡', 0, false, '咖啡', hotIced(75, 90)],
    [drink, '拿鐵', 0, false, '咖啡', hotIced(95, 110)],
    [drink, '焦糖瑪琪朵', 0, false, '咖啡', hotIced(110, 125)],
    [drink, '摩卡', 0, false, '咖啡', hotIced(110, 125)],
    [drink, '卡布奇諾', 0, false, '咖啡', [['熱', 'M', 95], ['熱', 'L', 110]]],
    [drink, '可可餅乾冰沙', 0, false, '冰沙', [['', 'M', 105], ['', 'L', 125]]],
    [drink, '綜合野莓冰沙', 0, false, '冰沙', [['', 'M', 105], ['', 'L', 125]]],
    [drink, '蜜香紅茶', 0, false, '茶類', [['熱', 'L', 85], ['冰', 'L', 85]]],
    [drink, '鮮奶茶', 0, false, '茶類', hotIced(105, 120)],
    [drink, '水果茶', 0, false, '茶類', [['熱', 'L', 100]]],
    [drink, '經典熱巧克力', 0, false, '其他', [['熱', 'M', 110], ['熱', 'L', 125]]],
    [drink, '牛奶', 0, false, '其他', [['熱', 'M', 90], ['冰', 'M', 90]]],
    [pack, '2入袋', 1], [pack, '6入袋', 3], [pack, '12入袋', 5], [pack, '單顆紙袋', 1], [pack, '三入盒', 20],
    [gift, 'Line禮物', 5], [gift, '第三方票券', 1],
  ];
  const products = rows.map(([categoryId, name, price, isPlain = false, group = '', vs = []], i) => {
    const variants = vs.map(([temp, size, p]) => ({ temp, size, price: p }));
    return {
      id: 100 + i, categoryId, name, price: variants.length ? Math.min(...variants.map((v) => v.price)) : price,
      color: null, sortOrder: i + 1, active: true, comboSize: 0, comboCategoryIds: [], isPlain, group, variants,
      shortName: SHORT_NAMES[name] || '', nameLocked: isLockedName(name),
    };
  });
  return {
    settings: { storeName: '我的門市', posNo: '01', cashier: '收銀員', shortNames: false },
    categories: cats,
    products,
    boxRules: {
      tierPrice: 47,
      boxes: [{ size: 12, price: 460, plainPrice: 400 }, { size: 6, price: 260, plainPrice: 220 }],
      threeBoxProductId: products.find((p) => p.name === '三入盒').id,
      pairCategoryId: cats.find((c) => c.name === '期間限定')?.id ?? null,
      pairDiscount: 15,
    },
    transactions: [], audit: [], nextId: 1000,
  };
}

let db = load();
function load() {
  let d;
  try { d = JSON.parse(localStorage.getItem(KEY)); } catch { d = null; }
  if (!d) return seed();
  // 舊版試用資料沒有簡稱：名稱相符的商品補上預設簡稱（與 Rust 端升級相同）
  for (const p of d.products) if (p.shortName == null) p.shortName = SHORT_NAMES[p.name] || '';
  d.settings.shortNames = !!d.settings.shortNames;
  // 原味由程式固定（與 Rust 端升級相同）：不小心取消過的補回
  if (!d.products.some((p) => p.isPlain)) for (const p of d.products) if (p.name === PLAIN_DONUT) p.isPlain = true;
  for (const p of d.products) p.nameLocked = isLockedName(p.name);
  // 期間限定搭配優惠（與 Rust 端升級相同）
  if (d.boxRules.pairCategoryId === undefined) {
    d.boxRules.pairCategoryId = d.categories.find((c) => c.name === '期間限定')?.id ?? null;
    d.boxRules.pairDiscount = 15;
  }
  return d;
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

/** 查詢區間檢查（同 Rust 端）：YYYY-MM-DD、開始不晚於結束、最多 366 天 */
const MAX_RANGE_DAYS = 366;
function checkRange(from, to) {
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  if (!ok(from)) fail(`日期格式不正確：${from}`);
  if (!ok(to)) fail(`日期格式不正確：${to}`);
  if (from > to) fail('開始日期不可晚於結束日期');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
  if (days > MAX_RANGE_DAYS) fail(`查詢區間最多 ${MAX_RANGE_DAYS} 天`);
}
const sortByOrder = (a, b) => a.sortOrder - b.sortOrder || a.id - b.id;

/** 不適用盒裝優惠的銷售方式（同 Rust 端 model::NO_BOX_DEAL_CHANNELS） */
const NO_BOX_DEAL_CHANNELS = ['ubereats', 'foodpanda'];

function compute(d) {
  if (!d.lines?.length) fail('交易內容是空的，請先點選商品');
  if (!d.channel?.trim()) fail('請選擇銷售方式');
  if (!d.payment?.trim() && !d.payments?.length) fail('請選擇付款方式');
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

  // 盒裝優惠（與 Rust 端 calc.rs 相同）
  const boxCats = new Set(db.categories.filter((c) => c.boxable).map((c) => c.id));
  const boxable = new Map(db.products
    .filter((p) => boxCats.has(p.categoryId) && !p.variants?.length && !p.comboSize)
    .map((p) => [p.id, !!p.isPlain]));
  const pairCat = db.boxRules.pairCategoryId;
  const pairItems = new Set(db.products
    .filter((p) => pairCat != null && p.categoryId === pairCat && !p.variants?.length && !p.comboSize).map((p) => p.id));
  const largeDrinks = new Set(db.products.flatMap((p) => (p.variants || [])
    .filter((v) => v.size === PAIR_DRINK_SIZE)
    .map((v) => drinkKey(p.id, `${p.name}（${[v.temp, v.size].filter(Boolean).join('・')}）`))));
  const boxDeal = !NO_BOX_DEAL_CHANNELS.includes(d.channel); // 外送平台不適用盒裝與搭配優惠
  const groups = boxDeal ? collectUnits(lines, { boxable, pairItems, largeDrinks })
    : { units: [], pairUnits: [], pairLoose: 0, drinks: 0 };
  const threeId = db.boxRules.threeBoxProductId;
  const threeBoxes = !boxDeal ? 0 : lines.filter((l) => l.productId === threeId).reduce((s, l) => s + l.qty, 0);
  const packing = boxDeal && d.packing?.mode === 'manual' ? { mode: 'manual', counts: d.packing.counts || [] } : { mode: 'auto', counts: [] };
  let p;
  let pairDiscount = 0;
  try {
    const r = planWithPairs(groups, db.boxRules, packing, threeBoxes);
    p = r.plan;
    pairDiscount = r.pairs * r.amount;
  } catch (e) { fail(e instanceof BoxError ? e.message : String(e)); }

  const afterLines = subtotal - lineDiscount - p.discount - pairDiscount;
  if (d.orderDiscount < 0 || d.orderDiscount > afterLines) fail('整筆折扣不正確');
  const total = afterLines - d.orderDiscount;
  const payments = splitPayments(d, total);
  return {
    payment: mainPayment(payments), payments,
    lines, subtotal, lineDiscount, boxDiscount: p.discount, pairDiscount, orderDiscount: d.orderDiscount,
    discountTotal: lineDiscount + p.discount + pairDiscount + d.orderDiscount,
    total,
    itemQty: lines.reduce((s, l) => s + l.qty, 0),
    packing, boxes: p.boxes,
  };
}

/** 付款方式整理（同 Rust 端 calc.rs）：同一種合併；各筆大於 0 且合計等於應收金額 */
function splitPayments(d, total) {
  if (!d.payments?.length) return [{ method: d.payment.trim(), amount: total }];
  const parts = [];
  for (const p of d.payments) {
    const method = (p.method || '').trim();
    if (!method) fail('請選擇付款方式');
    if (!Number.isInteger(p.amount) || p.amount < 0 || (p.amount === 0 && total > 0)) fail('付款金額需大於 0');
    const x = parts.find((y) => y.method === method);
    if (x) x.amount += p.amount; else parts.push({ method, amount: p.amount });
  }
  const paid = parts.reduce((s, p) => s + p.amount, 0);
  if (paid !== total) fail(`付款金額合計 ${paid} 元與應收金額 ${total} 元不符`);
  return total === 0 ? parts.slice(0, 1) : parts;
}
const mainPayment = (parts) => parts.reduce((b, p) => (!b || p.amount > b.amount ? p : b), null)?.method || '';
/** 舊資料沒有拆分時視為單一付款方式付清 */
const partsOf = (t) => (t.payments?.length ? t.payments : [{ method: t.payment, amount: t.total }]);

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
    boxRules: db.boxRules,
    today: todayStr(),
    dataDir: '（瀏覽器試用模式：資料存在此瀏覽器）',
  }),
  save_settings: ({ settings }) => {
    const s = { storeName: settings.storeName.trim(), posNo: settings.posNo.trim(), cashier: settings.cashier.trim(), shortNames: !!settings.shortNames };
    if (!s.storeName || !s.posNo || !s.cashier) fail('門市名稱、機號、收銀員都必須填寫');
    db.settings = s;
    return s;
  },
  save_box_rules: ({ rules }) => {
    if (!(rules.tierPrice >= 1)) fail('基準價需大於 0');
    if (rules.threeBoxProductId != null && !db.products.some((p) => p.id === rules.threeBoxProductId)) fail('找不到指定的三入盒商品');
    if (rules.pairCategoryId != null && !db.categories.some((c) => c.id === rules.pairCategoryId)) fail('找不到搭配優惠的分類');
    if (!(Number.isInteger(rules.pairDiscount) && rules.pairDiscount >= 0)) fail('搭配優惠金額不正確');
    db.boxRules = { ...rules, boxes: [...rules.boxes].sort((a, b) => b.size - a.size) };
    return db.boxRules;
  },
  save_category: ({ input }) => {
    const name = input.name.trim();
    if (!name) fail('請輸入分類名稱');
    const c = { ...input, name, color: input.color.toLowerCase(), boxable: !!input.boxable };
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
    const variants = (input.variants || []).map((v) => ({ temp: v.temp.trim(), size: v.size.trim(), price: v.price }));
    if (variants.some((v) => !(v.price >= 0))) fail('規格售價不正確');
    if (new Set(variants.map((v) => `${v.temp}|${v.size}`)).size !== variants.length) fail('規格重複');
    const shortName = (input.shortName || '').trim();
    if ([...shortName].length > 6) fail('簡稱最多 6 個字');
    const p = {
      ...input, name, comboCategoryIds: input.comboSize > 0 ? input.comboCategoryIds : [],
      isPlain: false, group: (input.group || '').trim(), variants, shortName, nameLocked: isLockedName(name),
      price: variants.length ? Math.min(...variants.map((v) => v.price)) : input.price,
    };
    if (input.id) {
      const i = db.products.findIndex((x) => x.id === input.id);
      if (i < 0) fail('找不到此商品');
      const old = db.products[i].name;
      if (isLockedName(old) && old !== name) fail(`「${old}」是門市原有的商品，品名不能修改`);
      p.isPlain = !!db.products[i].isPlain; // 原味由程式固定，修改商品時保留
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
      channel: draft.channel, refNo: draft.refNo.trim(), note: draft.note.trim(),
      cashier: db.settings.cashier, posNo: db.settings.posNo, ...c, voidReason: '', editCount: 0,
    };
    db.transactions.push(t);
    audit(t, 'create', '', null);
    return t;
  },
  list_transactions: ({ date, includeVoided }) => handlers.list_transactions_range({ from: date, to: date, includeVoided }),
  list_transactions_range: ({ from, to, includeVoided }) => {
    checkRange(from, to);
    return db.transactions
      .filter((t) => t.businessDate >= from && t.businessDate <= to && (includeVoided || t.status === 'completed'))
      .sort((a, b) => b.businessDate.localeCompare(a.businessDate) || b.seq - a.seq);
  },
  /** 交易紀錄分頁查詢（與 Rust 端 Store::query_transactions 相同的規則） */
  query_transactions: ({ query: q }) => {
    checkRange(q.from, q.to);
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const offset = Math.max(q.offset ?? 0, 0);
    const ids = new Set(q.products || []);
    const hitQty = (l) => (ids.has(l.productId) ? l.qty : 0) +
      l.components.reduce((s, c) => s + (ids.has(c.productId) ? c.qty * l.qty : 0), 0);
    const search = (q.search || '').trim().toLowerCase();
    const inRange = db.transactions.filter((t) => t.businessDate >= q.from && t.businessDate <= q.to);
    const list = inRange
      .filter((t) => q.includeVoided || t.status === 'completed')
      .filter((t) => !q.payments?.length || partsOf(t).some((p) => q.payments.includes(p.method)))
      .filter((t) => !q.channels?.length || q.channels.includes(t.channel))
      .filter((t) => !ids.size || t.lines.some((l) => hitQty(l) > 0 || ids.has(l.productId)))
      .filter((t) => !search || [t.txnNo, t.refNo, t.note || '', ...t.lines.map((l) => l.name)].some((x) => x.toLowerCase().includes(search)))
      .sort((a, b) => b.businessDate.localeCompare(a.businessDate) || b.seq - a.seq);
    const done = list.filter((t) => t.status === 'completed');
    let facets = null;
    if (q.withFacets) {
      const products = new Map();
      const add = (id, name, n) => { const x = products.get(id) || { productId: id, name, qty: 0 }; x.qty += n; products.set(id, x); };
      const count = (keysOf) => {
        const m = new Map();
        for (const t of inRange) if (t.status === 'completed') for (const k of new Set(keysOf(t))) m.set(k, (m.get(k) || 0) + 1);
        return [...m].sort().map(([code, n]) => ({ code, count: n }));
      };
      for (const t of inRange) {
        const n = t.status === 'completed' ? 1 : 0;
        for (const l of t.lines) {
          add(l.productId, l.name, l.qty * n);
          for (const c of l.components) add(c.productId, c.name, c.qty * l.qty * n);
        }
      }
      facets = { products: [...products.values()].sort((a, b) => a.productId - b.productId), payments: count((t) => partsOf(t).map((p) => p.method)), channels: count((t) => [t.channel]) };
    }
    return {
      items: clone(list.slice(offset, offset + limit)),
      totalCount: list.length,
      amount: done.reduce((s, t) => s + t.total, 0),
      hitQty: ids.size ? done.reduce((s, t) => s + t.lines.reduce((a, l) => a + hitQty(l), 0), 0) : 0,
      offset, limit, facets,
    };
  },
  update_transaction: ({ id, draft, reason }) => {
    if (!reason?.trim()) fail('請選擇或輸入原因');
    const t = getTxn(id);
    if (t.status === 'voided') fail('已刪除的交易不能修改，請先還原');
    const c = compute(draft);
    const before = clone(t);
    Object.assign(t, c, {
      channel: draft.channel, refNo: draft.refNo.trim(), note: draft.note.trim(),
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
  pick_export_path: ({ from, to }) => {
    checkRange(from, to);
    throw '瀏覽器試用模式無法匯出 Excel，請使用桌面版';
  },
  export_report: ({ from, to }) => {
    checkRange(from, to);
    throw '瀏覽器試用模式無法匯出 Excel，請使用桌面版';
  },
  daily_summary: ({ date }) => handlers.summary_range({ from: date, to: date }),
  summary_range: ({ from, to }) => {
    checkRange(from, to);
    const all = db.transactions.filter((t) => t.businessDate >= from && t.businessDate <= to);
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
    // 盒裝銷售：規則中的盒型（大到小、綜合在前）都先列出，與 Rust 端相同
    const kindOrder = { mixed: 0, plain: 1 };
    const boxes = new Map();
    const boxOf = (size, kind) => {
      const key = `${size}-${kind}`;
      if (!boxes.has(key)) boxes.set(key, { key, size, kind, count: 0, amount: 0, discount: 0 });
      return boxes.get(key);
    };
    for (const r of [...db.boxRules.boxes].sort((a, b) => b.size - a.size)) { boxOf(r.size, 'mixed'); boxOf(r.size, 'plain'); }
    const checkouts = new Map();
    const byPayment = new Map();
    const hours = new Map();
    let compQty = 0;
    for (const t of ok) {
      // 結帳方式與付款方式：多種付款時金額依各方式拆開；外送平台依平台分開
      for (const part of partsOf(t)) {
        const channel = part.method === 'platform' ? t.channel : '';
        const ck = `${part.method}|${channel}`;
        const c = checkouts.get(ck) || { payment: part.method, channel, count: 0, amount: 0 };
        c.count += 1; c.amount += part.amount; checkouts.set(ck, c);
        const b = byPayment.get(part.method) || { key: part.method, count: 0, amount: 0 };
        b.count += 1; b.amount += part.amount; byPayment.set(part.method, b);
      }
      // 時段帳
      const hour = Number(t.createdAt.slice(11, 13));
      const hb = hours.get(hour) || { hour, count: 0, itemQty: 0, amount: 0 };
      hb.count += 1; hb.itemQty += t.itemQty; hb.amount += t.total; hours.set(hour, hb);
      for (const l of t.lines) {
        const k = `${l.productId}|${l.name}`;
        const p = prods.get(k) || { productId: l.productId, name: l.name, qty: 0, compQty: 0, amount: 0 };
        p.qty += l.qty; p.amount += l.lineTotal;
        if (l.isComp) { p.compQty += l.qty; compQty += l.qty; }
        prods.set(k, p);
      }
      for (const b of t.boxes || []) {
        const u = boxOf(b.size, b.kind);
        u.count += 1; u.amount += b.price; u.discount += b.discount;
      }
    }
    const sum = (k) => ok.reduce((s, t) => s + (t[k] || 0), 0);
    return {
      businessDate: from, endDate: to, txnCount: ok.length, voidedCount: all.length - ok.length,
      itemQty: sum('itemQty'), subtotal: sum('subtotal'), discountTotal: sum('discountTotal'), total: sum('total'),
      compQty, boxDiscount: sum('boxDiscount'), pairDiscount: sum('pairDiscount'), byDate: bucket('businessDate'), byChannel: bucket('channel'), byPayment: [...byPayment.values()].sort((a, b) => a.key.localeCompare(b.key)),
      boxUsage: [...boxes.values()].sort((a, b) => b.size - a.size || (kindOrder[a.kind] ?? 2) - (kindOrder[b.kind] ?? 2)),
      byCheckout: [...checkouts.values()].sort((a, b) => a.payment.localeCompare(b.payment) || a.channel.localeCompare(b.channel)),
      byHour: [...hours.values()].sort((a, b) => a.hour - b.hour),
      products: [...prods.values()].sort((a, b) => b.qty - a.qty || b.amount - a.amount),
    };
  },
};

export async function invoke(cmd, args) {
  const fn = handlers[cmd];
  if (!fn) throw `未知指令：${cmd}`;
  const result = clone(await fn(args || {}));
  save();
  return result;
}
