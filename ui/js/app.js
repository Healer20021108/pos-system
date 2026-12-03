// 主畫面：購物車、數字鍵、功能鍵、點單區。

import { h, money, dollars, componentsText, weekday, todayStr } from './util.js';
import { api, isDemo } from './api.js';
import { discountLabel, parseRate, boxHint } from './calc.js';
import { boxLabel } from './boxes.js';
import { CHANNELS, MAX_QTY } from './config.js';
import { toast, confirmDialog, numberDialog, hasModal, alertDialog, openModal, btn } from './ui.js';
import {
  state, subscribe, emit, restoreCart, selectedLine, activeCategories, productsOf, productColor,
  addProduct, select, moveSelection, setQty, changeQty, removeSelected, undoRemove, toggleComp, setChannel,
  resetCart, loadForEdit, currentCart, pricingContext, threeBoxQty, setLineDiscount, splitSelected,
} from './store.js';
import { openDiscountDialog } from './discount.js';
import { openPackingDialog } from './packing.js';
import { openVariantDialog, priceRange, tempTag } from './variant.js';
import { openCheckoutDialog } from './checkout.js';
import { openHistory } from './history.js';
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
  $('channels').replaceChildren(...CHANNELS.map((c) => h('button', {
    class: `chip ${state.channel === c.code ? 'on' : ''}`,
    role: 'radio', 'aria-checked': String(state.channel === c.code),
    onclick: () => setChannel(c.code),
  }, c.label)));
}

/** 盒子在購物車中的說明，例如「12入盒（綜合）$460＋補差價 $10」 */
function boxTitle(b) {
  if (b.discount <= 0) return `${boxLabel(b)}　以散裝價計`;
  const rule = state.boxRules.boxes.find((x) => x.size === b.size);
  const base = b.kind === 'plain' ? rule?.plainPrice : rule?.price;
  const extra = base != null ? b.price - base : 0;
  return `${boxLabel(b)} ${dollars(b.price - extra)}${extra > 0 ? `＋差價 ${dollars(extra)}` : ''}`;
}

function boxRows(c) {
  const rows = [];
  const open = () => onPacking();
  if (c.boxError) {
    rows.push(h('tr', { class: 'box-row box-error', onclick: open },
      h('td', { class: 'no' }, '⚠'), h('td', { class: 'name', colspan: 5 }, c.boxError)));
  }
  for (const b of c.boxes.filter((x) => x.kind !== 'three')) {
    rows.push(h('tr', { class: 'box-row', onclick: open, title: '點一下調整裝盒方式' },
      h('td', { class: 'no' }, '📦'),
      h('td', { class: 'name' }, boxTitle(b), h('span', { class: 'line-sub' }, componentsText(b.items))),
      h('td', { class: 'qty' }, ''),
      h('td', {}, ''),
      h('td', { class: 'disc' }, b.discount ? `-${money(b.discount)}` : ''),
      h('td', { class: 'sub' }, ''),
    ));
  }
  const three = c.boxes.filter((x) => x.kind === 'three');
  if (three.length) {
    const qty = three.reduce((s, b) => s + b.items.reduce((t, i) => t + i.qty, 0), 0);
    rows.push(h('tr', { class: 'box-row', onclick: open, title: '點一下調整裝盒方式' },
      h('td', { class: 'no' }, '📦'),
      h('td', { class: 'name', colspan: 5 }, `三入盒 × ${three.length}：${qty} 顆以原價計（盒費見「三入盒」品項）`)));
  }
  return rows;
}

function renderCart() {
  const c = currentCart();
  const body = $('cart-body');
  const itemRows = c.lines.map((l, i) => {
    const tags = [];
    if (l.isComp) tags.push(h('span', { class: 'badge badge-comp' }, '招待'));
    else if (l.discount) tags.push(h('span', { class: 'badge badge-disc' }, discountLabel(state.lines[i].discount)));
    let sub = null;
    if (l.comboSize) {
      sub = h('span', { class: 'line-sub' }, h('span', { class: 'badge badge-combo', style: { marginLeft: 0, marginRight: '4px' } }, `${l.comboSize}件`), componentsText(l.components));
    }
    return h('tr', {
      class: [l.uid === state.selected ? 'selected' : '', l.uid === state.flash ? 'flash' : ''].join(' '),
      onclick: () => { select(l.uid); emit(); },
    },
      h('td', { class: 'no' }, i + 1),
      h('td', { class: 'name' }, l.name, tags, sub),
      h('td', { class: 'qty' }, l.qty),
      h('td', {}, money(l.unitPrice)),
      h('td', { class: 'disc' }, l.discount ? `-${money(l.discount)}` : ''),
      h('td', { class: 'sub' }, money(l.lineTotal)),
    );
  });
  body.replaceChildren(...itemRows, ...boxRows(c));
  const flashed = state.flash;
  state.flash = null;
  $('cart-empty').hidden = state.lines.length > 0;
  // 剛加入的品項在最後一列時捲到底，讓下方的盒裝優惠也看得到
  if (flashed && flashed === state.lines.at(-1)?.uid) $('cart-wrap').scrollTop = $('cart-wrap').scrollHeight;
  else body.querySelector('tr.selected')?.scrollIntoView({ block: 'nearest' });

  $('t-qty').textContent = money(c.itemQty);
  $('t-sub').textContent = money(c.subtotal);
  $('t-disc').textContent = c.discountTotal ? `-${money(c.discountTotal)}` : '0';
  $('t-total').textContent = dollars(c.total);

  const tag = $('order-discount-tag');
  tag.hidden = !state.orderDiscount;
  if (state.orderDiscount) tag.textContent = `整筆 ${discountLabel(state.orderDiscount)}（-${money(c.orderDiscount)}）`;

  const manual = state.packing.mode === 'manual';
  const ptag = $('packing-tag');
  ptag.hidden = !manual;
  if (manual) {
    const txt = state.packing.counts.map((x) => `${x.size}入×${x.count}`).join('、') || '全部散裝';
    ptag.textContent = `📦 指定：${txt}`;
  }

  const hint = boxHint(c, pricingContext(), state.packing);
  const hintEl = $('box-hint');
  hintEl.hidden = !hint;
  if (hint) {
    const what = hint.plain ? '原味' : ` ${dollars(hint.unitPrice)} 口味`;
    const box = `${hint.size} 入${hint.kind === 'plain' ? '全原味' : ''}盒`;
    const cost = hint.extra > 0 ? `只多 ${dollars(hint.extra)}（單買 ${dollars(hint.qty * hint.unitPrice)}）`
      : hint.extra === 0 ? '總價不變' : `總價反而少 ${dollars(-hint.extra)}`;
    hintEl.textContent = `💡 再加 ${hint.qty} 顆${what}可湊成 ${box}，${cost}`;
    hintEl.classList.toggle('strong', hint.extra <= 0);
  }

  const sel = selectedLine();
  const empty = !state.lines.length;
  $('btn-prev').disabled = empty;
  $('btn-next').disabled = empty;
  $('btn-minus').disabled = !sel || sel.qty <= 1;
  $('btn-plus').disabled = !sel || sel.qty >= MAX_QTY;
  $('fn-remove').disabled = !sel;
  $('fn-clear').disabled = empty && !state.editing;
  $('fn-discount').disabled = empty;
  $('fn-comp').disabled = !sel;
  const box = $('fn-box');
  box.disabled = !c.units.length && !manual && !threeBoxQty();
  box.classList.toggle('on', manual || !!c.boxError);
  $('fn-comp').lastChild.textContent = sel?.isComp ? '取消招待' : '招待';
  $('fn-clear').lastChild.textContent = state.editing ? '取消修改' : '清除交易';

  const co = $('fn-checkout');
  co.disabled = empty;
  co.classList.toggle('editing', !!state.editing);
  $('checkout-label').textContent = state.editing ? '儲存修改' : '結帳';
}

function renderCatalog() {
  const cats = activeCategories();
  if (!cats.some((c) => c.id === state.activeCategoryId)) state.activeCategoryId = cats[0]?.id ?? null;

  $('categories').replaceChildren(...cats.map((c) => h('button', {
    class: `cat ${c.id === state.activeCategoryId ? 'on' : ''}`,
    style: { background: c.color },
    onclick: () => { state.activeCategoryId = c.id; renderCatalog(); },
  }, c.name)));

  const prods = state.activeCategoryId == null ? [] : productsOf(state.activeCategoryId);
  // 依小標題分組（例如飲品的咖啡／冰沙／茶類／其他）
  const groups = [];
  for (const p of prods) {
    const name = p.group || '';
    let g = groups.find((x) => x.name === name);
    if (!g) groups.push((g = { name, items: [] }));
    g.items.push(p);
  }
  const button = (p) => {
    const tag = p.variants?.length ? tempTag(p) : p.isPlain ? '原味' : '';
    return h('button', {
      class: 'prod', style: { background: productColor(p) },
      onclick: () => onProduct(p),
    },
      tag ? h('span', { class: 'prod-tag' }, tag) : null,
      h('span', { class: 'prod-name' }, p.name),
      h('span', { class: 'prod-price' }, priceRange(p)),
    );
  };
  $('products').replaceChildren(...(prods.length
    ? groups.flatMap((g) => [...(g.name ? [h('div', { class: 'prod-group' }, g.name)] : []), ...g.items.map(button)])
    : [h('div', { class: 'products-empty' }, cats.length ? '此分類沒有商品，可到「商品／系統設定」新增' : '尚未建立分類，請到「商品／系統設定」新增')]));
}

function renderNumpad() {
  const sel = selectedLine();
  $('num-value').textContent = buffer;
  $('num-display').classList.toggle('active', !!buffer);
  const rate = parseRate(buffer);
  $('num-hint').replaceChildren(...(buffer
    ? [h('span', {}, `點商品＝加入 ${buffer} 個`),
      h('span', {}, sel ? [`「數量」＝改為 ${buffer}`, rate ? `・「折扣」＝打 ${discountLabel({ kind: 'rate', value: rate })}` : ''] : '')]
    : [h('span', {}, '數字＋商品＝一次加入多個'), h('span', {}, '數字＋「折扣」＝選取品項打折（70＝7 折）')]));
}

function renderClock() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  $('clock').textContent = `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}（${weekday(todayStr(d))}）${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function refreshStatus() {
  try {
    const s = await api.dailySummary(todayStr());
    $('status-today').textContent = `今日 ${s.txnCount} 筆・${money(s.itemQty)} 件・銷售 ${dollars(s.total)}`;
  } catch { /* 狀態列失敗不影響操作 */ }
  $('status-last').textContent = state.lastTxn
    ? `上一筆：${state.lastTxn.txnNo}　${dollars(state.lastTxn.total)}`
    : '尚未結帳';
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
  if (!sel) { toast('請先點選左側要修改數量的品項', 'warn'); return; }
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

async function onPacking() {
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
  if (!sel) { toast('請先點選左側要打折的品項', 'warn'); return; }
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

async function onCheckout() {
  if (!state.lines.length) { toast('請先點選商品', 'warn'); return; }
  const c = currentCart();
  if (c.boxError) {
    toast(`裝盒設定需要調整：${c.boxError}`, 'error', { ms: 4000 });
    onPacking();
    return;
  }
  const wasEditing = !!state.editing;
  const t = await openCheckoutDialog();
  if (!t) return;
  resetCart();
  if (wasEditing) {
    toast(`交易 ${t.txnNo} 已修改，應收 ${dollars(t.total)}`, 'ok');
  } else {
    state.lastTxn = t;
    toast(`結帳完成：${t.txnNo}　${dollars(t.total)}`, 'ok');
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
  $('btn-prev').onclick = () => moveSelection(-1);
  $('btn-next').onclick = () => moveSelection(1);
  $('btn-minus').onclick = () => { const e = changeQty(-1); if (e) toast(e, 'warn'); };
  $('btn-plus').onclick = () => { const e = changeQty(1); if (e) toast(e, 'warn'); };
  $('fn-history').onclick = () => openHistory({ onEdit: onEditTxn }).then(refreshStatus);
  $('btn-report').onclick = () => openHistory({ onEdit: onEditTxn, tab: 'report' }).then(refreshStatus);
  $('fn-remove').onclick = onRemove;
  $('fn-clear').onclick = onClear;
  $('fn-discount').onclick = onDiscountKey;
  $('fn-comp').onclick = onComp;
  $('fn-box').onclick = onPacking;
  $('packing-tag').onclick = onPacking;
  $('fn-checkout').onclick = onCheckout;
  $('btn-cancel-edit').onclick = onClear;
  $('btn-settings').onclick = () => openSettings({ reload });

  // 實體鍵盤（對話框開啟時由對話框處理）
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || hasModal() || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key;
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
  subscribe(render);
  wire();
  renderClock();
  setInterval(renderClock, 1000);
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
