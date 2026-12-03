// 主畫面：購物車、數字鍵、功能鍵、點單區。

import { h, money, dollars, componentsText, weekday, todayStr } from './util.js';
import { api, isDemo } from './api.js';
import { computeCart, discountLabel } from './calc.js';
import { CHANNELS, MAX_QTY } from './config.js';
import { toast, confirmDialog, numberDialog, hasModal, alertDialog } from './ui.js';
import {
  state, subscribe, emit, restoreCart, selectedLine, productById, activeCategories, productsOf, productColor,
  addProduct, addCombo, setComponents, select, moveSelection, setQty, changeQty, removeSelected, undoRemove,
  toggleComp, setChannel, resetCart, loadForEdit,
} from './store.js';
import { openDiscountDialog } from './discount.js';
import { openComboDialog } from './combo.js';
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

function renderCart() {
  const c = computeCart(state.lines, state.orderDiscount);
  const body = $('cart-body');
  body.replaceChildren(...c.lines.map((l, i) => {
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
  }));
  state.flash = null;
  $('cart-empty').hidden = state.lines.length > 0;
  body.querySelector('tr.selected')?.scrollIntoView({ block: 'nearest' });

  $('t-qty').textContent = money(c.itemQty);
  $('t-sub').textContent = money(c.subtotal);
  $('t-disc').textContent = c.discountTotal ? `-${money(c.discountTotal)}` : '0';
  $('t-total').textContent = dollars(c.total);

  const tag = $('order-discount-tag');
  tag.hidden = !state.orderDiscount;
  if (state.orderDiscount) tag.textContent = `整筆 ${discountLabel(state.orderDiscount)}（-${money(c.orderDiscount)}）`;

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
  $('fn-combo').disabled = !sel || !sel.comboSize;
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
  $('products').replaceChildren(...(prods.length ? prods.map((p) => h('button', {
    class: 'prod', style: { background: productColor(p) },
    onclick: () => onProduct(p),
  },
    p.comboSize ? h('span', { class: 'prod-tag' }, `選${p.comboSize}件`) : null,
    h('span', { class: 'prod-name' }, p.name),
    h('span', { class: 'prod-price' }, dollars(p.price)),
  )) : [h('div', { class: 'products-empty' }, cats.length ? '此分類沒有商品，可到「商品／系統設定」新增' : '尚未建立分類，請到「商品／系統設定」新增')]));
}

function renderNumpad() {
  const sel = selectedLine();
  $('num-value').textContent = buffer;
  $('num-display').classList.toggle('active', !!buffer);
  $('num-hint').textContent = buffer
    ? `點商品加入 ${buffer} 個${sel ? '，或按「數量」改選取品項' : ''}`
    : '先輸入數字再點商品＝一次加入多個';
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
    const r = await openComboDialog(p, { qty });
    if (r) addCombo(p, r.components, r.qty);
    return;
  }
  const err = addProduct(p, qty);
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
  const c = computeCart(state.lines, state.orderDiscount);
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

async function onCombo() {
  const l = selectedLine();
  if (!l || !l.comboSize) { toast('請先點選組合商品（例如綜合 6 入盒）', 'warn'); return; }
  const p = productById(l.productId);
  if (!p) { toast('此組合商品已不存在，無法修改內容', 'error'); return; }
  const r = await openComboDialog({ ...p, name: l.name, comboSize: l.comboSize }, { components: l.components, editing: true });
  if (r) setComponents(l.uid, r.components);
}

async function onCheckout() {
  if (!state.lines.length) { toast('請先點選商品', 'warn'); return; }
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
  const b = await api.bootstrap();
  state.settings = b.settings;
  state.catalog = b.catalog;
  state.dataDir = b.dataDir;
  emit();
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
  $('fn-discount').onclick = () => {
    if (!state.lines.length) { toast('請先點選商品', 'warn'); return; }
    openDiscountDialog();
  };
  $('fn-comp').onclick = onComp;
  $('fn-combo').onclick = onCombo;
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
    const b = await api.bootstrap();
    state.settings = b.settings;
    state.catalog = b.catalog;
    state.dataDir = b.dataDir;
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
