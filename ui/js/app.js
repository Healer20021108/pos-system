// 主畫面：訂單（左：明細、金額、數字鍵、結帳）、點單區（右）。

import { h, money, dollars, componentsText, weekday, todayStr, tint } from './util.js';
import { api, isDemo } from './api.js';
import { discountLabel, parseRate } from './calc.js';
import { boxLabel } from './boxes.js';
import { CHANNELS, channelOptions, MAX_QTY, boxDealApplies } from './config.js';
import { toast, confirmDialog, numberDialog, hasModal, alertDialog, openModal, btn } from './ui.js';
import { icon, hydrateIcons } from './icons.js';
import {
  state, subscribe, emit, restoreCart, selectedLine, activeCategories, productsOf, productColor,
  addProduct, select, moveSelection, setQty, changeQty, removeSelected, undoRemove, toggleComp, setChannel,
  resetCart, loadForEdit, currentCart, threeBoxQty, pieceCount, heldOrders, holdCart, holdError, takeHeld, loadHeld, setLineDiscount, splitSelected,
} from './store.js';
import { openDiscountDialog } from './discount.js';
import { segmentCart } from './cartsegs.js';
import { openPackingDialog } from './packing.js';
import { openVariantDialog, tempTag } from './variant.js';
import { openCheckoutDialog, quickCheckout, directPayment } from './checkout.js';
import { openHistory } from './history.js';
import { openRecallDialog, openHoldDialog, dueReminders, heldName } from './held.js';
import { openSettings } from './settings.js';

const $ = (id) => document.getElementById(id);

/** 數字鍵輸入中的數字 */
let buffer = '';

// ───────────────────────── 繪製 ─────────────────────────

function render() {
  const s = state.settings;
  $('store-name').textContent = s.storeName;
  $('pos-no').textContent = s.posNo;
  $('cashier').textContent = s.cashier;
  $('demo-badge').hidden = !isDemo;

  // 修改模式
  const ed = state.editing;
  $('edit-banner').hidden = !ed;
  if (ed) {
    $('edit-txn-no').textContent = ed.txnNo;
    $('edit-orig-total').textContent = dollars(ed.total);
  }

  renderChannels();
  renderCart();
  renderCatalog();
  renderNumpad();
}

function renderChannels() {
  $('channels').replaceChildren(...channelOptions(state.channel).map((c) => h('button', {
    class: state.channel === c.code ? 'on' : '',
    role: 'radio', 'aria-checked': String(state.channel === c.code),
    onclick: () => setChannel(c.code),
  }, c.label)));
}

/** 盒子的價格說明，例如「$460 ＋差價 $10」 */
function boxPriceText(b) {
  if (b.discount <= 0) return '盒裝較貴，以散裝價計';
  const rule = state.boxRules.boxes.find((x) => x.size === b.size);
  const base = b.kind === 'plain' ? rule?.plainPrice : rule?.price;
  const extra = base != null ? b.price - base : 0;
  return `${dollars(b.price - extra)}${extra > 0 ? ` ＋差價 ${dollars(extra)}` : ''}`;
}

/** 訂單明細一列：品名（標籤）｜數量｜單價｜金額 */
/**
 * 一列品項。qty 有值時表示只顯示這個品項的一部分（裝在某一盒或剩下散裝的顆數），
 * 金額為單價×顆數（可裝盒的品項都沒有折扣）。
 */
/** 數量欄的－／＋：直接調整該品項數量（數量 1 時－停用，要刪除請按「移除」） */
function qtyBtn(l, delta, disabled) {
  return h('button', {
    class: 'qty-btn', type: 'button', disabled,
    'aria-label': `${l.name} 數量${delta > 0 ? '加' : '減'} 1`,
    title: delta > 0 ? '數量＋1' : '數量－1（數量為 1 時請按「移除」）',
    onclick: (e) => {
      e.stopPropagation();
      select(l.uid);
      const er = changeQty(delta);
      if (er) toast(er, 'warn');
    },
  }, delta > 0 ? '+' : '−');
}

function lineEl(l, i, { qty = null, cls = '', seg = null } = {}) {
  const selected = l.uid === state.selected;
  const tags = [];
  if (l.isComp) tags.push(h('span', { class: 'tag tag-comp' }, '招待'));
  else if (l.discount) tags.push(h('span', { class: 'tag tag-disc' }, discountLabel(state.lines[i].discount)));
  if (l.comboSize) tags.push(h('span', { class: 'tag' }, `${l.comboSize} 件組合`));
  return h('tr', {
    class: ['line', selected ? 'selected' : '', l.uid === state.flash ? 'flash' : '', cls].join(' '),
    'data-uid': l.uid,
    'data-seg': seg ?? '',
    title: l.comboSize ? `${l.name}：${componentsText(l.components)}` : l.name,
    onclick: () => { if (!selected) { select(l.uid); emit(); } },
  },
    h('td', {}, h('div', { class: 'cell-name' }, h('span', { class: 'line-name' }, l.name), tags)),
    h('td', { class: 'qty', title: qty != null ? `此品項共 ${l.qty}（＋／−調整整個品項）` : null },
      h('div', { class: 'qty-cell' },
        qtyBtn(l, -1, l.qty <= 1),
        h('span', { class: 'qty-num' }, money(qty ?? l.qty)),
        qtyBtn(l, 1, l.qty >= MAX_QTY))),
    h('td', { class: 'num' }, dollars(l.unitPrice)),
    h('td', { class: 'num line-amt' }, dollars(qty != null ? l.unitPrice * qty : l.lineTotal)),
  );
}

/**
 * 有裝盒時依盒子分段：同一盒的品項排在一起，最後一列是該盒的盒型與優惠，
 * 各段深灰／淺灰交替；沒裝盒的品項（白底）排在最後。
 */
function segmentedRows(c) {
  const { segments, loose } = segmentCart(c.lines, c.boxes);
  const idx = new Map(c.lines.map((l, i) => [l.uid, i]));
  const rows = [];
  segments.forEach(({ box, rows: items }, n) => {
    const tone = n % 2 ? 'seg-light' : 'seg-dark';
    for (const r of items) rows.push(lineEl(r.line, idx.get(r.line.uid), { qty: r.qty, cls: tone, seg: n }));
    const three = box.kind === 'three';
    rows.push(h('tr', {
      class: `box-line seg-end ${tone}`, 'data-seg': n, onclick: onPacking,
      title: three ? '三入盒的甜甜圈以原價計，盒費見「三入盒」品項（點一下調整裝盒方式）'
        : `${boxPriceText(box)}：${componentsText(box.items)}\n（點一下調整裝盒方式）`,
    },
      h('td', {}, h('div', { class: 'cell-name' }, icon('box', 16), h('span', { class: 'line-name' }, three ? '三入盒（原價）' : boxLabel(box)))),
      h('td', { class: 'num' }),
      h('td', { class: 'num' }),
      h('td', { class: 'num line-amt save' }, box.discount ? `−${dollars(box.discount)}` : '')));
  });
  for (const r of loose) rows.push(lineEl(r.line, idx.get(r.line.uid), r.partial ? { qty: r.qty } : {}));
  return rows;
}

/** 盒裝優惠：接在品項下方，相同盒型合併成一列（點一下開啟裝盒設定；內容放在滑鼠提示） */
function boxRows(c) {
  const rows = [];
  const row = (attrs, iconName, name, qty = '', amt = '', amtClass = '') => h('tr', { class: 'box-line', onclick: onPacking, ...attrs },
    h('td', {}, h('div', { class: 'cell-name' }, icon(iconName, 16), h('span', { class: 'line-name' }, name))),
    h('td', { class: 'num' }, qty),
    h('td', { class: 'num' }),
    h('td', { class: `num line-amt ${amtClass}` }, amt));
  if (c.boxError) {
    rows.push(h('tr', { class: 'box-line box-error', onclick: onPacking, title: c.boxError },
      h('td', { colspan: '4' }, h('div', { class: 'cell-name' }, icon('alert', 16),
        h('span', { class: 'line-name' }, `裝盒設定需要調整：${c.boxError}`)))));
  }
  const groups = new Map();
  for (const b of c.boxes.filter((x) => x.kind !== 'three')) {
    const key = `${b.size}-${b.kind}`;
    const g = groups.get(key) || { box: b, count: 0, discount: 0, tips: [] };
    g.count += 1;
    g.discount += b.discount;
    g.tips.push(`${boxPriceText(b)}：${componentsText(b.items)}`);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    rows.push(row({ title: `${g.tips.join('\n')}\n（點一下調整裝盒方式）` }, 'box', boxLabel(g.box),
      String(g.count), g.discount ? `−${dollars(g.discount)}` : '', 'save'));
  }
  const three = c.boxes.filter((x) => x.kind === 'three');
  if (three.length) {
    rows.push(row({ title: '三入盒的甜甜圈以原價計，盒費見「三入盒」品項（點一下調整裝盒方式）' }, 'box', '三入盒（原價）',
      String(three.length)));
  }
  return rows;
}

function renderCart() {
  const c = currentCart();
  const body = $('cart-body');
  body.replaceChildren(...(c.boxes.length && !c.boxError ? segmentedRows(c) : [...c.lines.map((l, i) => lineEl(l, i)), ...boxRows(c)]));
  $('cart-table').hidden = !body.childElementCount;
  const flashed = state.flash;
  state.flash = null;
  $('cart-empty').hidden = state.lines.length > 0;

  // 金額
  $('t-sub').textContent = dollars(c.subtotal);
  // 沒有任何優惠時小計＝應收，不重複顯示
  $('sum-sub').hidden = !(c.boxDiscount || c.pairDiscount || c.lineDiscount || c.orderDiscount);
  const discRow = (label, amount, cls = '') => h('div', { class: `sum-row ${cls}` }, h('span', {}, label), h('span', {}, `−${dollars(amount)}`));
  $('sum-discounts').replaceChildren(...[
    c.boxDiscount ? discRow('盒裝優惠', c.boxDiscount, 'save') : null,
    c.pairDiscount ? discRow(`期間限定＋大杯飲品 ×${c.pairCount}`, c.pairDiscount, 'save') : null,
    c.lineDiscount ? discRow('折扣／招待', c.lineDiscount) : null,
    c.orderDiscount ? discRow(`整筆 ${discountLabel(state.orderDiscount)}`, c.orderDiscount) : null,
  ].filter(Boolean));
  const amt = $('t-total');
  amt.textContent = dollars(c.total);
  amt.classList.toggle('long', amt.textContent.length > 6); // $10,000 以上縮小字體以免超出按鍵

  // 外送平台不適用盒裝優惠：指定裝盒不生效，改顯示提示
  const boxDeal = boxDealApplies(state.channel);
  const manual = boxDeal && state.packing.mode === 'manual';
  const ptag = $('packing-tag');
  const platformNote = !boxDeal && pieceCount().total > 0;
  ptag.hidden = !manual && !platformNote;
  ptag.classList.toggle('note', platformNote);
  if (platformNote) {
    const ch = CHANNELS.find((x) => x.code === state.channel)?.label;
    ptag.replaceChildren(h('span', {}, icon('box', 16), `${ch} 不適用盒裝優惠，一律以單點價計算`));
  } else if (manual) {
    const three = threeBoxQty();
    const txt = [...state.packing.counts.map((x) => `${x.size}入×${x.count}`), three ? `三入×${three}` : null]
      .filter(Boolean).join('、') || '全部散裝';
    ptag.replaceChildren(h('span', {}, icon('box', 16), `指定裝盒：${txt}`), h('span', { class: 'link' }, '調整'));
  }
  // 總顆數（甜甜圈、夾心貝、蛋糕、期間限定），滑鼠提示列出各分類
  const pieces = pieceCount();
  const pr = $('sum-pieces');
  pr.hidden = !pieces.total;
  $('t-pieces').textContent = `${money(pieces.total)} 顆`;
  pr.title = pieces.byCat.map(([n, q]) => `${n} ${q} 顆`).join('、');
  // 沒有顆數、優惠也沒有指定裝盒時不顯示小計區
  $('summary').hidden = pr.hidden && $('sum-sub').hidden && ptag.hidden;

  const empty = !state.lines.length;
  const clear = $('fn-clear');
  clear.disabled = empty && !state.editing;
  clear.querySelector('span').textContent = state.editing ? '取消修改' : '清除';
  const box = $('fn-box');
  box.disabled = !boxDeal || (!c.units.length && !manual && !threeBoxQty());
  box.title = boxDeal ? '裝盒設定（自動計算最優惠／指定盒數）' : '外送平台不適用盒裝優惠';
  box.classList.toggle('on', manual || !!c.boxError);

  const co = $('fn-checkout');
  co.disabled = empty;
  co.classList.toggle('editing', !!state.editing);
  const direct = directPayment() && CHANNELS.find((x) => x.code === state.channel);
  // 按鍵只有一欄寬：外送平台只顯示平台名稱，件數放在滑鼠提示
  $('checkout-label').textContent = state.editing ? '儲存修改' : direct ? direct.label : '結帳';
  const qty = c.itemQty ? `（${state.lines.length} 項 · ${money(c.itemQty)} 件）` : '';
  co.title = (direct ? `直接記錄為 ${direct.label} 訂單` : state.editing ? '儲存修改' : '結帳') + qty + '（Enter）';

  // 更多：掛單／提單
  const held = heldOrders().length;
  const badge = $('held-badge');
  badge.hidden = !held;
  badge.textContent = held;
  $('fn-hold').disabled = empty || !!state.editing;
  $('fn-recall').disabled = !held || !!state.editing;
  $('recall-hint').textContent = held ? `取回掛著的交易（${held} 張）` : '目前沒有掛單';
  renderReminders();

  // 版面（小計列）都更新完才捲動，否則清單高度還會再變
  // 剛加入的品項在最後一列時捲到底，讓下方的盒裝優惠也看得到
  // 有分段時剛加入的品項可能在某一盒裡：先讓該盒的盒型列、再讓品項本身出現在畫面上
  const flashRow = flashed ? body.querySelector(`.line[data-uid="${flashed}"]`) : null;
  if (flashRow?.dataset.seg) {
    body.querySelector(`.seg-end[data-seg="${flashRow.dataset.seg}"]`)?.scrollIntoView({ block: 'nearest' });
    flashRow.scrollIntoView({ block: 'nearest' });
  } else if (flashed && flashed === state.lines.at(-1)?.uid) $('cart-wrap').scrollTop = $('cart-wrap').scrollHeight;
  else body.querySelector('.line.selected')?.scrollIntoView({ block: 'nearest' });
}

function renderCatalog() {
  const cats = activeCategories();
  if (!cats.some((c) => c.id === state.activeCategoryId)) state.activeCategoryId = cats[0]?.id ?? null;

  $('categories').replaceChildren(...cats.map((c) => h('button', {
    class: `cat ${c.id === state.activeCategoryId ? 'on' : ''}`,
    style: { '--c': c.color },
    onclick: () => { state.activeCategoryId = c.id; renderCatalog(); },
  }, h('span', { class: 'cat-dot' }), c.name)));

  const prods = state.activeCategoryId == null ? [] : productsOf(state.activeCategoryId);
  // 依小標題分組（例如飲品的咖啡／冰沙／茶類／其他）
  const groups = [];
  for (const p of prods) {
    const name = p.group || '';
    let g = groups.find((x) => x.name === name);
    if (!g) groups.push((g = { name, items: [] }));
    g.items.push(p);
  }
  // 設定「商品按鍵以簡稱顯示」時用簡稱；滑鼠提示仍為全名
  const useShort = !!state.settings?.shortNames;
  const label = (p) => (useShort && p.shortName ? p.shortName : nameWithBreak(p.name));
  const button = (p) => {
    const tag = p.variants?.length ? tempTag(p) : ''; // 只有飲品顯示冰熱標籤
    const color = productColor(p);
    // 按鍵底色為商品（分類）顏色的淡色
    return h('button', {
      class: `prod ${useShort && p.shortName ? 'prod-short' : ''}`,
      title: p.name,
      style: { '--c': color, '--c-bg': tint(color, 0.07), '--c-deco': tint(color, 0.13), '--c-press': tint(color, 0.15) },
      onclick: () => onProduct(p),
    },
      h('span', { class: 'prod-name' }, label(p)),
      tag ? h('span', { class: 'prod-tag' }, tag) : null,
    );
  };
  $('products').replaceChildren(...(prods.length
    ? groups.flatMap((g) => [...(g.name ? [h('div', { class: 'prod-group' }, g.name)] : []), ...g.items.map(button)])
    : [h('div', { class: 'products-empty' }, cats.length ? '此分類沒有商品，可到「設定」新增' : '尚未建立分類，請到「設定」新增')]));
}

// 品名只在品類字尾前換行（「繽紛巧克力／甜甜圈」），避免從字中間斷開
const NAME_SUFFIXES = ['甜甜圈', '夾心貝', '蛋糕', '冰沙'];
function nameWithBreak(name) {
  const suffix = NAME_SUFFIXES.find((x) => name.length > x.length && name.endsWith(x));
  return suffix ? [name.slice(0, -suffix.length), h('wbr'), suffix] : name;
}

function renderNumpad() {
  const sel = selectedLine();
  // 功能鍵作用在選取的品項
  for (const id of ['fn-qty', 'fn-comp', 'fn-remove']) $(id).disabled = !sel;
  $('fn-discount').disabled = !state.lines.length;
  const comp = $('fn-comp');
  comp.classList.toggle('on', !!sel?.isComp);
  comp.querySelector('span').textContent = sel?.isComp ? '取消招待' : '招待';
  $('num-value').textContent = buffer;
  $('num-display').classList.toggle('active', !!buffer);
  const rate = parseRate(buffer);
  $('num-hint').textContent = buffer
    ? [`點商品＝加入 ${buffer} 個`, sel ? `數量＝改為 ${buffer}` : '', sel && rate ? `折扣＝${discountLabel({ kind: 'rate', value: rate })}` : '']
      .filter(Boolean).join(' · ')
    : '輸入數字後點商品＝加入多個；按折扣＝打折（70＝7 折）';
}

function renderClock() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  $('clock-date').textContent = `${p(d.getMonth() + 1)}/${p(d.getDate())}（${weekday(todayStr(d))}）`;
  $('clock').textContent = `${p(d.getHours())}:${p(d.getMinutes())}`;
  renderReminders(); // 過了午夜，隔天的提醒要出現
}

async function refreshStatus() {
  try {
    const s = await api.dailySummary(todayStr());
    $('status-today').textContent = `${s.txnCount} 筆 · ${dollars(s.total)}`;
  } catch { /* 狀態列失敗不影響操作 */ }
  $('status-last-wrap').hidden = !state.lastTxn;
  $('status-last').textContent = state.lastTxn
    ? `#${state.lastTxn.txnNo.slice(-4)} ${dollars(state.lastTxn.total)}`
    : '';
}

// ───────────────────────── 操作 ─────────────────────────

function takeBuffer() {
  const n = Number(buffer || 1);
  buffer = '';
  return n;
}

async function onProduct(p) {
  const qty = takeBuffer();
  if (qty < 1 || qty > MAX_QTY) { toast(`數量需介於 1 到 ${MAX_QTY}`, 'warn'); renderNumpad(); return; }
  if (p.comboSize > 0) {
    renderNumpad();
    toast('組合商品已改為自動裝盒計價，請直接點選品項', 'warn');
    return;
  }
  let variant = null;
  if (p.variants?.length) {
    renderNumpad();
    variant = p.variants.length === 1 ? p.variants[0] : await openVariantDialog(p, { qty });
    if (!variant) return;
  }
  const err = addProduct(p, qty, variant);
  if (err) toast(err, 'warn');
}

function onQtyKey() {
  const sel = selectedLine();
  if (!sel) { toast('請先點選要修改數量的品項', 'warn'); return; }
  if (buffer) {
    const err = setQty(takeBuffer());
    if (err) toast(err, 'warn');
    renderNumpad();
    return;
  }
  numberDialog({ title: `修改數量：${sel.name}`, initial: sel.qty, min: 1, max: MAX_QTY, hint: `目前 ${sel.qty}` })
    .then((n) => { if (n != null) { const err = setQty(n); if (err) toast(err, 'warn'); } });
}

function onNumKey(k) {
  if (k === 'back') buffer = buffer.slice(0, -1);
  else if (k === 'clear') buffer = '';
  else if (k === 'qty') return onQtyKey();
  else {
    const next = (buffer + k).replace(/^0+/, '');
    if (next.length > String(MAX_QTY).length) { toast(`數量最多 ${MAX_QTY}`, 'warn'); return; }
    buffer = next;
  }
  renderNumpad();
}

function onRemove() {
  const r = removeSelected();
  if (!r) { toast('請先點選要移除的品項', 'warn'); return; }
  toast(`已移除「${r.removed.name}」`, '', { action: '復原', onAction: () => undoRemove(r) });
}

async function onClear() {
  if (state.editing) {
    if (await confirmDialog(`要取消修改交易 ${state.editing.txnNo} 嗎？\n原本的交易內容不會改變。`, { ok: '取消修改', cancel: '繼續修改' })) {
      resetCart();
      toast('已取消修改');
    }
    return;
  }
  if (!state.lines.length) return;
  const c = currentCart();
  if (await confirmDialog(`要清除目前的交易嗎？\n共 ${state.lines.length} 項、${dollars(c.total)}，清除後無法復原。`, { ok: '清除交易', danger: true })) {
    resetCart();
    toast('已清除目前交易');
  }
}

function onComp() {
  const l = toggleComp();
  if (!l) { toast('請先點選要招待的品項', 'warn'); return; }
  toast(l.isComp ? `「${l.name}」已設為招待（金額 0）` : `「${l.name}」已取消招待`, l.isComp ? 'ok' : '');
}

// ───────── 更多：掛單／提單 ─────────

function toggleMore(open = $('more-menu').hidden) {
  $('more-menu').hidden = !open;
  $('fn-more').setAttribute('aria-expanded', String(open));
}

async function onHold() {
  toggleMore(false);
  const error = holdError();
  if (error) { toast(error, 'warn'); return; }
  const c = currentCart();
  const opts = await openHoldDialog({ summary: `${state.lines.length} 項 · ${money(c.itemQty)} 件 · 應收 ${dollars(c.total)}` });
  if (!opts) return;
  const r = holdCart(opts);
  if (typeof r === 'string') { toast(r, 'warn'); return; }
  buffer = '';
  renderNumpad();
  const when = r.remindOn ? `，${r.remindOn === todayStr() ? '今天' : `${r.remindOn.slice(5).replace('-', '/')} `}會在上方提醒` : '';
  toast(`已掛單 ${r.no}（${dollars(c.total)}）${when}；可從「更多 → 提單」取回`, 'ok');
}

/** 頂端列的掛單提醒（提醒日期是今天或已過） */
function renderReminders() {
  const { today, overdue } = dueReminders();
  const pill = $('remind-pill');
  pill.hidden = !today.length && !overdue.length;
  if (pill.hidden) return;
  pill.classList.toggle('overdue', overdue.length > 0);
  const parts = [];
  // 已過期的較緊急，放在前面（文字太長被截斷時仍看得到）
  if (overdue.length) parts.push(`已過提醒日：${overdue.map(heldName).join('、')}`);
  if (today.length) parts.push(`今天要準備：${today.map(heldName).join('、')}`);
  $('remind-text').textContent = parts.join('　');
  pill.title = `${parts.join('\n')}\n（點一下開啟提單）`;
}

async function onRecall() {
  toggleMore(false);
  if (state.editing) { await alertDialog(`目前正在修改交易 ${state.editing.txnNo}，請先儲存或取消後再提單。`); return; }
  const id = await openRecallDialog();
  if (!id) return;
  if (state.lines.length) {
    const ok = await confirmDialog(`目前還有 ${state.lines.length} 項尚未結帳。\n要先把目前的交易掛單，再提出這張單嗎？`, { ok: '掛單並提出' });
    if (!ok) return;
  }
  const order = takeHeld(id); // 先取出，掛單數量已達上限時也能把目前的交易掛上去
  if (!order) { toast('這張掛單已不存在', 'warn'); return; }
  let swapped = null;
  if (state.lines.length) {
    swapped = holdCart();
    if (typeof swapped === 'string') { toast(swapped, 'error'); return; }
  }
  buffer = '';
  loadHeld(order);
  toast(swapped ? `已提出掛單 ${order.no}；原本的交易已掛為掛單 ${swapped.no}` : `已提出掛單 ${order.no}`, 'ok');
}

async function onPacking() {
  if (!boxDealApplies(state.channel)) {
    toast(`${CHANNELS.find((x) => x.code === state.channel)?.label} 不適用盒裝優惠，一律以單點價計算`, 'warn');
    return;
  }
  if (await openPackingDialog()) {
    const p = state.packing;
    toast(p.mode === 'manual' ? '已套用指定的裝盒方式' : '已改回自動計算最優惠盒裝', 'ok');
  }
}

/** 「折扣」鍵：先輸入折數（例如 70）再按＝選取品項直接打折；沒輸入數字則開啟折扣視窗 */
async function onDiscountKey() {
  if (!state.lines.length) { toast('請先點選商品', 'warn'); return; }
  if (!buffer) { openDiscountDialog(); return; }
  const raw = buffer;
  buffer = '';
  renderNumpad();
  const sel = selectedLine();
  if (!sel) { toast('請先點選要打折的品項', 'warn'); return; }
  const rate = parseRate(raw);
  if (!rate) { toast(`「${raw}」不是有效的折數，例如 70＝7 折、85＝85 折`, 'warn'); return; }
  const spec = { kind: 'rate', value: rate };
  let target = sel;
  if (sel.qty > 1) {
    const n = await askDiscountQty(sel, spec);
    if (!n) return;
    target = splitSelected(n);
  }
  setLineDiscount(spec);
  toast(`「${target.name}」× ${target.qty} 打 ${discountLabel(spec)}`, 'ok');
}

/** 品項數量大於 1 時，詢問要全部打折還是只打 1 個 */
function askDiscountQty(line, spec) {
  let m;
  const choose = (n) => m.close(n);
  m = openModal({
    title: `${line.name} 打 ${discountLabel(spec)}`,
    body: h('div', { class: 'modal-message' }, `這個品項有 ${line.qty} 個，要全部打折嗎？`),
    actions: [
      btn('取消', '', () => choose(0)),
      btn('只打 1 個', 'btn-blue', () => choose(1)),
      btn(`全部 ${line.qty} 個`, 'btn-primary', () => choose(line.qty)),
    ],
    onEnter: () => choose(line.qty),
  });
  return m.promise.then((n) => n || 0);
}

let checkingOut = false; // 外送平台直接結帳時防止連按重複記錄

async function onCheckout() {
  if (checkingOut) return;
  if (!state.lines.length) { toast('請先點選商品', 'warn'); return; }
  const c = currentCart();
  if (c.boxError) {
    toast(`裝盒設定需要調整：${c.boxError}`, 'error', { ms: 4000 });
    onPacking();
    return;
  }
  const wasEditing = !!state.editing;
  let t;
  if (directPayment()) {
    // Uber Eats／foodpanda：付款方式固定為外送平台，按結帳直接記錄
    checkingOut = true;
    $('fn-checkout').disabled = true;
    try {
      t = await quickCheckout();
    } catch (e) {
      toast(e.message, 'error', { ms: 4000 });
      return;
    } finally {
      checkingOut = false;
      renderCart();
    }
  } else {
    t = await openCheckoutDialog();
  }
  if (!t) return;
  const via = CHANNELS.find((x) => x.code === t.channel && x.payment);
  resetCart();
  if (wasEditing) {
    toast(`交易 ${t.txnNo} 已修改，應收 ${dollars(t.total)}`, 'ok');
  } else {
    state.lastTxn = t;
    toast(`${via ? `${via.label} ` : ''}結帳完成：${t.txnNo}　${dollars(t.total)}`, 'ok');
  }
  refreshStatus();
}

/** 從交易查詢按「修改」 */
async function onEditTxn(t) {
  if (state.editing) {
    await alertDialog(`目前正在修改交易 ${state.editing.txnNo}，請先儲存或取消後再修改其他交易。`);
    return false;
  }
  if (state.lines.length) {
    const ok = await confirmDialog(`目前有 ${state.lines.length} 項尚未結帳的品項。\n要清除它們並改為修改交易 ${t.txnNo} 嗎？`, { ok: '清除並修改', danger: true });
    if (!ok) return false;
  }
  loadForEdit(t);
  toast(`已載入交易 ${t.txnNo}，修改後請按「儲存修改」`, 'warn');
  return true;
}

async function reload() {
  applyBootstrap(await api.bootstrap());
  emit();
}

function applyBootstrap(b) {
  state.settings = b.settings;
  state.catalog = b.catalog;
  state.boxRules = b.boxRules;
  state.dataDir = b.dataDir;
}

// ───────────────────────── 事件 ─────────────────────────

function wire() {
  $('num-keys').addEventListener('click', (e) => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (k) onNumKey(k);
  });
  $('fn-history').onclick = () => openHistory({ onEdit: onEditTxn }).then(refreshStatus);
  $('btn-report').onclick = () => openHistory({ onEdit: onEditTxn, tab: 'report' }).then(refreshStatus);
  $('fn-clear').onclick = onClear;
  $('fn-qty').onclick = onQtyKey;
  $('fn-discount').onclick = onDiscountKey;
  $('fn-comp').onclick = onComp;
  $('fn-remove').onclick = onRemove;
  $('fn-box').onclick = onPacking;
  $('fn-more').onclick = () => toggleMore();
  $('fn-hold').onclick = onHold;
  $('fn-recall').onclick = onRecall;
  $('remind-pill').onclick = onRecall;
  // 點選單外面只關閉選單，這一下不觸發底下的按鍵（避免誤加商品）
  let swallowClick = false;
  document.addEventListener('pointerdown', (e) => {
    if (!$('more-menu').hidden && !e.target.closest('.more-wrap')) {
      toggleMore(false);
      swallowClick = true;
    }
  }, true);
  document.addEventListener('click', (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  $('packing-tag').onclick = onPacking;
  $('fn-checkout').onclick = onCheckout;
  $('btn-cancel-edit').onclick = onClear;
  $('btn-settings').onclick = () => openSettings({ reload });

  // 實體鍵盤（對話框開啟時由對話框處理）
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || hasModal() || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key;
    if (!$('more-menu').hidden && k === 'Escape') { toggleMore(false); e.preventDefault(); return; }
    let handled = true;
    if (/^\d$/.test(k)) onNumKey(k);
    else if (k === 'Backspace') onNumKey('back');
    else if (k === 'Escape') onNumKey('clear');
    else if (k === '*') onNumKey('qty');
    else if (k === '/') onDiscountKey();
    else if (k === 'Enter') onCheckout();
    else if (k === 'ArrowUp') moveSelection(-1);
    else if (k === 'ArrowDown') moveSelection(1);
    else if (k === '+') { const er = changeQty(1); if (er) toast(er, 'warn'); }
    else if (k === '-') { const er = changeQty(-1); if (er) toast(er, 'warn'); }
    else if (k === 'Delete') onRemove();
    else if (k === 'F2') $('fn-history').click();
    else handled = false;
    if (handled) e.preventDefault();
  });

  // 避免觸控長按跳出選單、雙指縮放
  document.addEventListener('contextmenu', (e) => {
    if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
  });
}

async function init() {
  hydrateIcons();
  subscribe(render);
  wire();
  renderClock();
  setInterval(renderClock, 15000);
  try {
    applyBootstrap(await api.bootstrap());
  } catch (e) {
    await alertDialog(`無法讀取資料：${e.message}\n請關閉程式後重新開啟；若仍無法使用請聯絡管理人員。`, '啟動失敗');
  }
  const restored = restoreCart();
  render();
  refreshStatus();
  if (restored) {
    toast(state.editing ? `已恢復未完成的修改（交易 ${state.editing.txnNo}）` : '已恢復上次未結帳的品項', 'warn', { ms: 4000 });
  }
}

init();
