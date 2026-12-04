// 主畫面：訂單（左：明細、金額、數字鍵、結帳）、點單區（右）。

import { h, money, dollars, componentsText, weekday, todayStr, tint } from './util.js';
import { api, isDemo } from './api.js';
import { discountLabel, parseRate, boxHint } from './calc.js';
import { boxLabel } from './boxes.js';
import { CHANNELS, MAX_QTY } from './config.js';
import { toast, confirmDialog, numberDialog, hasModal, alertDialog, openModal, btn } from './ui.js';
import { icon, hydrateIcons } from './icons.js';
import {
  state, subscribe, emit, restoreCart, selectedLine, activeCategories, productsOf, productColor,
  addProduct, select, moveSelection, setQty, changeQty, removeSelected, undoRemove, toggleComp, setChannel,
  resetCart, loadForEdit, currentCart, pricingContext, threeBoxQty, setLineDiscount, splitSelected,
} from './store.js';
import { openDiscountDialog } from './discount.js';
import { openPackingDialog } from './packing.js';
import { openVariantDialog, tempTag } from './variant.js';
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

function lineEl(l, i) {
  const selected = l.uid === state.selected;
  const tags = [];
  if (l.isComp) tags.push(h('span', { class: 'tag tag-comp' }, '招待'));
  else if (l.discount) tags.push(h('span', { class: 'tag tag-disc' }, discountLabel(state.lines[i].discount)));
  if (l.comboSize) tags.push(h('span', { class: 'tag' }, `${l.comboSize} 件組合`));
  return h('div', {
    class: ['line', selected ? 'selected' : '', l.uid === state.flash ? 'flash' : ''].join(' '),
    onclick: () => { if (!selected) { select(l.uid); emit(); } },
  },
    h('div', { class: 'line-row' },
      h('div', { class: 'line-main' },
        h('div', { class: 'line-name' }, h('span', {}, l.name), tags),
        h('div', { class: 'line-meta' }, `${l.qty} × ${dollars(l.unitPrice)}`,
          l.comboSize ? ` · ${componentsText(l.components)}` : ''),
      ),
      h('div', { class: 'line-amt' },
        h('b', {}, dollars(l.lineTotal)),
        l.discount ? h('s', {}, dollars(l.gross)) : null),
    ),
    selected ? lineActions(l) : null,
  );
}

/** 選取品項下方的操作列 */
function lineActions(l) {
  const qtyDelta = (d) => { const e = changeQty(d); if (e) toast(e, 'warn'); };
  return h('div', { class: 'line-actions', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'stepper-sm' },
      h('button', { id: 'btn-minus', disabled: l.qty <= 1, onclick: () => qtyDelta(-1), 'aria-label': '數量減一' }, icon('minus', 18)),
      h('button', { class: 'qty-val', onclick: onQtyKey, title: '輸入數量' }, l.qty),
      h('button', { id: 'btn-plus', disabled: l.qty >= MAX_QTY, onclick: () => qtyDelta(1), 'aria-label': '數量加一' }, icon('plus', 18))),
    h('div', { class: 'spacer' }),
    h('button', { class: 'act', onclick: () => openDiscountDialog() }, icon('percent', 17), '折扣'),
    h('button', { class: `act ${l.isComp ? 'on' : ''}`, id: 'fn-comp', onclick: onComp }, icon('gift', 17), l.isComp ? '取消招待' : '招待'),
    h('button', { class: 'act danger', id: 'fn-remove', onclick: onRemove }, icon('trash', 17), '移除'),
  );
}

/** 盒裝優惠列（點一下開啟裝盒設定） */
function boxSection(c) {
  const rows = [];
  if (c.boxError) {
    rows.push(h('div', { class: 'box-line box-error', onclick: onPacking },
      h('span', { class: 'box-icon' }, icon('alert', 18)),
      h('div', { class: 'line-main' }, h('div', { class: 'line-name' }, '裝盒設定需要調整'), h('div', { class: 'line-meta' }, c.boxError))));
  }
  for (const b of c.boxes.filter((x) => x.kind !== 'three')) {
    rows.push(h('div', { class: 'box-line', onclick: onPacking, title: '點一下調整裝盒方式' },
      h('span', { class: 'box-icon' }, icon('box', 18)),
      h('div', { class: 'line-main' },
        h('div', { class: 'line-name' }, boxLabel(b), h('span', { class: 'box-price' }, boxPriceText(b))),
        h('div', { class: 'line-meta' }, componentsText(b.items))),
      h('div', { class: 'line-amt save' }, b.discount ? `−${dollars(b.discount)}` : '')));
  }
  const three = c.boxes.filter((x) => x.kind === 'three');
  if (three.length) {
    const qty = three.reduce((s, b) => s + b.items.reduce((t, i) => t + i.qty, 0), 0);
    rows.push(h('div', { class: 'box-line', onclick: onPacking, title: '點一下調整裝盒方式' },
      h('span', { class: 'box-icon' }, icon('box', 18)),
      h('div', { class: 'line-main' },
        h('div', { class: 'line-name' }, `三入盒 × ${three.length}`),
        h('div', { class: 'line-meta' }, `${qty} 顆以原價計，盒費見「三入盒」品項`))));
  }
  return rows.length ? h('div', { class: 'box-group' }, rows) : null;
}

function renderCart() {
  const c = currentCart();
  const body = $('cart-body');
  body.replaceChildren(...c.lines.map(lineEl), ...[boxSection(c)].filter(Boolean));
  const flashed = state.flash;
  state.flash = null;
  $('cart-empty').hidden = state.lines.length > 0;

  // 金額
  $('t-qty').textContent = c.itemQty ? `${state.lines.length} 項 · ${money(c.itemQty)} 件` : '';
  $('t-sub').textContent = dollars(c.subtotal);
  // 沒有任何優惠時小計＝應收，不重複顯示
  $('sum-sub').hidden = !(c.boxDiscount || c.lineDiscount || c.orderDiscount);
  const discRow = (label, amount, cls = '') => h('div', { class: `sum-row ${cls}` }, h('span', {}, label), h('span', {}, `−${dollars(amount)}`));
  $('sum-discounts').replaceChildren(...[
    c.boxDiscount ? discRow('盒裝優惠', c.boxDiscount, 'save') : null,
    c.lineDiscount ? discRow('品項折扣／招待', c.lineDiscount) : null,
    c.orderDiscount ? discRow(`整筆 ${discountLabel(state.orderDiscount)}`, c.orderDiscount) : null,
  ].filter(Boolean));
  $('t-total').textContent = dollars(c.total);

  const manual = state.packing.mode === 'manual';
  const ptag = $('packing-tag');
  ptag.hidden = !manual;
  if (manual) {
    const txt = state.packing.counts.map((x) => `${x.size}入×${x.count}`).join('、') || '全部散裝';
    ptag.replaceChildren(h('span', {}, icon('box', 16), `指定裝盒：${txt}`), h('span', { class: 'link' }, '調整'));
  }
  // 沒有優惠也沒有指定裝盒時不顯示小計區
  $('summary').hidden = $('sum-sub').hidden && ptag.hidden;

  const hint = boxHint(c, pricingContext(), state.packing);
  const hintEl = $('box-hint');
  hintEl.hidden = !hint;
  if (hint) {
    const what = hint.plain ? '原味' : ` ${dollars(hint.unitPrice)} 口味`;
    const box = `${hint.size} 入${hint.kind === 'plain' ? '全原味' : ''}盒`;
    const cost = hint.extra > 0 ? `只多 ${dollars(hint.extra)}`
      : hint.extra === 0 ? '總價不變' : `總價反而少 ${dollars(-hint.extra)}`;
    hintEl.replaceChildren(icon('sparkle', 18), h('span', {}, `再加 ${hint.qty} 顆${what}湊成 ${box}，${cost}`));
    hintEl.title = `單買 ${hint.qty} 顆要 ${dollars(hint.qty * hint.unitPrice)}`;
    hintEl.classList.toggle('strong', hint.extra <= 0);
  }

  const empty = !state.lines.length;
  const clear = $('fn-clear');
  clear.disabled = empty && !state.editing;
  clear.querySelector('span').textContent = state.editing ? '取消修改' : '清除';
  const box = $('fn-box');
  box.disabled = !c.units.length && !manual && !threeBoxQty();
  box.classList.toggle('on', manual || !!c.boxError);

  const co = $('fn-checkout');
  co.disabled = empty;
  co.classList.toggle('editing', !!state.editing);
  $('checkout-label').textContent = state.editing ? '儲存修改' : '結帳';

  // 版面（湊盒提示、小計列）都更新完才捲動，否則清單高度還會再變
  // 剛加入的品項在最後一列時捲到底，讓下方的盒裝優惠也看得到
  if (flashed && flashed === state.lines.at(-1)?.uid) $('cart-wrap').scrollTop = $('cart-wrap').scrollHeight;
  else body.querySelector('.line.selected')?.scrollIntoView({ block: 'nearest' });
  markScrolled();
}

/** 清單往下捲時，上緣淡出，避免被切一半的品項看起來像畫面錯誤 */
function markScrolled() {
  const wrap = $('cart-wrap');
  wrap.classList.toggle('scrolled', wrap.scrollTop > 2);
}

function renderCatalog() {
  const cats = activeCategories();
  if (!cats.some((c) => c.id === state.activeCategoryId)) state.activeCategoryId = cats[0]?.id ?? null;

  $('categories').replaceChildren(...cats.map((c) => h('button', {
    class: `cat ${c.id === state.activeCategoryId ? 'on' : ''}`,
    style: { '--c': c.color },
    onclick: () => { state.activeCategoryId = c.id; renderCatalog(); },
  }, h('span', { class: 'cat-dot' }), c.name)));

  // 每個商品在目前訂單中的數量（顯示在按鍵右上角）
  const inCart = new Map();
  for (const l of state.lines) inCart.set(l.productId, (inCart.get(l.productId) || 0) + l.qty);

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
    const n = inCart.get(p.id);
    const color = productColor(p);
    // 按鍵底色為商品（分類）顏色的淡色
    return h('button', {
      class: `prod ${n ? 'has' : ''}`,
      style: { '--c': color, '--c-bg': tint(color, 0.07), '--c-deco': tint(color, 0.13), '--c-press': tint(color, 0.15) },
      onclick: () => onProduct(p),
    },
      h('span', { class: 'prod-name' }, nameWithBreak(p.name)),
      tag ? h('span', { class: 'prod-tag' }, tag) : null,
      n ? h('span', { class: 'prod-count' }, n) : null,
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
  $('cart-wrap').addEventListener('scroll', markScrolled, { passive: true });
  $('num-keys').addEventListener('click', (e) => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (k) onNumKey(k);
  });
  $('fn-history').onclick = () => openHistory({ onEdit: onEditTxn }).then(refreshStatus);
  $('btn-report').onclick = () => openHistory({ onEdit: onEditTxn, tab: 'report' }).then(refreshStatus);
  $('fn-clear').onclick = onClear;
  $('fn-discount').onclick = onDiscountKey;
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
