// 結帳對話框（修改交易時共用，並要求填寫修改原因）。
//
// 銷售方式在主畫面就已選好；外送平台不必開這個視窗（直接以平台付款記錄）。
// 付款的按法見 paysplit.js：先輸入金額再點付款方式＝用它付這個金額；
// 不輸入直接點＝剩下的全部用它付。總金額結清才能確認結帳。

import { h, money, minus, dollars, componentsText } from './util.js';
import { boxLabel } from './boxes.js';
import { openModal, btn } from './ui.js';
import { icon } from './icons.js';
import { api } from './api.js';
import { toDraft } from './calc.js';
import { CHANNELS, PAYMENTS, EDIT_REASONS, label, paymentParts } from './config.js';
import { state, currentCart } from './store.js';
import { createSplit, pick, removePart, remainingOf, settled, mainMethod } from './paysplit.js';

/** 結帳視窗可選的付款方式（外送平台由主畫面的銷售方式決定，不在這裡選） */
const METHODS = PAYMENTS.filter((p) => p.code !== 'platform');
const selectable = (code) => METHODS.some((p) => p.code === code);
const MAX_DIGITS = 7;

/** 外送平台等已固定付款方式的銷售方式：新交易不必開結帳視窗 */
export function directPayment() {
  if (state.editing) return null;
  return CHANNELS.find((x) => x.code === state.channel)?.payment || null;
}

/** 直接以目前銷售方式記錄交易（付款方式用該平台），回傳已記錄的交易 */
export function quickCheckout() {
  const draft = toDraft(currentCart(), state.packing, {
    channel: state.channel, payment: directPayment(), refNo: '', note: '',
  });
  return api.checkout(draft);
}

/** 回傳已記錄的交易，取消則回傳 null */
export function openCheckoutDialog() {
  const editing = state.editing;
  const c = currentCart();
  const total = c.total;
  // 修改外送平台的交易：付款方式固定為平台
  const fixedPay = CHANNELS.find((x) => x.code === state.channel)?.payment || null;

  // 新交易不預選付款方式；修改時沿用原本的付款（金額已不合時清空重選）
  let split = createSplit(total);
  if (editing) {
    const before = paymentParts(editing).filter((p) => selectable(p.method));
    const sum = before.reduce((s, p) => s + p.amount, 0);
    if (before.length && sum === total) split = createSplit(total, before);
  }
  let typed = '';
  let reason = '';
  let busy = false;

  const err = h('div', { class: 'error-text' });
  const display = h('div', { class: 'big-value pay-typed' });
  const methodsEl = h('div', { class: 'pay-methods' });
  const listEl = h('div', { class: 'pay-list' });
  const reasonInput = h('input', { class: 'input', maxlength: 100, placeholder: '或輸入其他原因' });
  const reasonSeg = h('div', { class: 'seg seg-sm' });
  const okText = () => (editing ? '儲存修改' : `確認結帳　${dollars(total)}`);
  const okBtn = btn(okText(), editing ? 'btn-warn' : 'btn-primary', () => submit());

  function press(k) {
    if (k === 'back') typed = typed.slice(0, -1);
    else if (k === 'clear') typed = '';
    else if (typed.length < MAX_DIGITS) typed = (typed + k).replace(/^0+(?=\d)/, '');
    err.textContent = '';
    render();
  }

  function choose(code) {
    const msg = pick(split, code, Number(typed || 0), { name: label(PAYMENTS, code) });
    err.textContent = msg || '';
    if (!msg) typed = '';
    render();
  }

  function render() {
    display.textContent = typed ? dollars(Number(typed)) : '';
    display.classList.toggle('empty', !typed);
    const used = new Set(split.parts.map((p) => p.method));
    methodsEl.replaceChildren(...METHODS.map((p) => h('button', {
      class: `pay-method${used.has(p.code) ? ' used' : ''}`,
      onclick: () => choose(p.code),
    }, p.label)));

    const rows = split.parts.map((p, i) => h('div', { class: 'pay-row' },
      h('span', {}, label(PAYMENTS, p.method)),
      h('b', {}, dollars(p.amount)),
      h('button', { class: 'pay-del', title: '移除這筆付款', 'aria-label': '移除', onclick: () => { removePart(split, i); err.textContent = ''; render(); } }, icon('x', 16)),
    ));
    const remaining = remainingOf(split);
    const status = settled(split)
      ? h('div', { class: 'pay-status done' }, h('span', {}, '已結清'), h('b', {}, '✓'))
      : h('div', { class: 'pay-status' }, h('span', {}, split.parts.length ? '尚未結清' : '請點付款方式'), h('b', {}, dollars(remaining)));
    const changeRow = split.change > 0
      ? h('div', { class: 'pay-change' }, h('span', {}, `找零（收現金 ${dollars(split.tendered)}）`), h('b', {}, dollars(split.change)))
      : '';
    // 付款筆數多時只有明細區捲動，結清狀態與下方按鈕位置不變
    const rowsEl = h('div', { class: 'pay-rows' }, rows);
    listEl.replaceChildren(h('div', { class: 'pay-list-head' }, '付款明細'), rowsEl, status, changeRow);
    rowsEl.scrollTop = rowsEl.scrollHeight;

    reasonSeg.replaceChildren(...EDIT_REASONS.map((r) => h('button', {
      class: reason === r ? 'on' : '',
      onclick: () => { reason = r; reasonInput.value = ''; err.textContent = ''; render(); },
    }, r)));
  }
  reasonInput.addEventListener('input', () => { reason = ''; render(); });

  async function submit() {
    if (busy) return; // 防止連按造成重複結帳
    if (!fixedPay) {
      if (typed) { err.textContent = '輸入金額後請點付款方式'; return; }
      if (!settled(split)) {
        err.textContent = split.parts.length
          ? `還有 ${dollars(remainingOf(split))} 未結清，請點付款方式`
          : '請點付款方式';
        return;
      }
    }
    const why = (reason || reasonInput.value).trim();
    if (editing && !why) { err.textContent = '請選擇或輸入修改原因'; return; }
    const parts = fixedPay ? [{ method: fixedPay, amount: total }] : split.parts;
    busy = true;
    okBtn.disabled = true;
    okBtn.textContent = '處理中…';
    try {
      const draft = toDraft(c, state.packing, {
        channel: state.channel,
        payment: mainMethod(parts),
        payments: parts,
        refNo: editing?.refNo || '',
        note: editing?.note || '',
      });
      const t = editing
        ? await api.updateTransaction(editing.id, draft, why)
        : await api.checkout(draft);
      m.close(t);
    } catch (e) {
      err.textContent = e.message;
      busy = false;
      okBtn.disabled = false;
      okBtn.textContent = okText();
    }
  }

  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'clear', '0', 'back'];
  const reasonField = editing
    ? h('div', { class: 'field pay-reason' }, h('div', { class: 'field-label' }, '修改原因（必填）'), reasonSeg, reasonInput)
    : null;

  // 左欄：交易內容（核對用）
  const lineRow = (l) => h('div', { class: 'po-line' },
    h('div', { class: 'po-name' }, l.name,
      l.components?.length ? h('small', {}, componentsText(l.components)) : null,
      l.isComp ? h('span', { class: 'badge badge-comp' }, '招待')
        : l.discount ? h('span', { class: 'badge badge-disc' }, `折 ${money(l.discount)}`) : null),
    h('span', { class: 'po-qty' }, `×${l.qty}`),
    h('b', {}, dollars(l.lineTotal)),
  );
  const sumRow = (k, v, cls = '') => h('div', { class: `po-sum ${cls}` }, h('span', {}, k), h('b', {}, v));
  const orderCol = h('section', { class: 'pay-order' },
    h('div', { class: 'pay-col-head' }, '交易內容', h('span', {}, `${c.lines.length} 項・${money(c.itemQty)} 件`)),
    h('div', { class: 'po-lines' }, c.lines.map(lineRow)),
    h('div', { class: 'po-sums' },
      sumRow('原價合計', dollars(c.subtotal)),
      c.lineDiscount ? sumRow('品項折扣／招待', minus(c.lineDiscount), 'neg') : null,
      c.boxes.map((b) => sumRow(`盒裝優惠　${boxLabel(b)}`, minus(b.discount), 'neg')),
      c.pairDiscount ? sumRow(`期間限定＋大杯飲品 ×${c.pairCount}`, minus(c.pairDiscount), 'neg') : null,
      c.orderDiscount ? sumRow('整筆折扣', minus(c.orderDiscount), 'neg') : null,
      sumRow('應收', dollars(total), 'po-total'),
    ),
  );

  // 中欄：輸入金額（快速金額方便收現金找零）
  const padCol = fixedPay
    ? h('section', { class: 'pay-pad' }, reasonField)
    : h('section', { class: 'pay-pad' },
      h('div', { class: 'pay-col-head' }, '輸入金額'),
      display,
      h('div', { class: 'help pay-hint' }, '先輸入金額再點付款方式＝用它付這個金額；不輸入直接點＝剩下的全部用它付'),
      h('div', { class: 'pay-quick' }, [100, 500, 1000].map((v) =>
        h('button', { onclick: () => { typed = String(v); err.textContent = ''; render(); } }, dollars(v)))),
      h('div', { class: 'mini-pad' }, keys.map((k) =>
        h('button', { onclick: () => press(k) }, k === 'back' ? icon('arrowLeft', 22) : k === 'clear' ? 'C' : k))),
      reasonField,
    );

  // 右欄：應收、付款方式、付款明細、確認
  const payCol = h('section', { class: 'pay-side' },
    h('div', { class: 'pay-cell grand' },
      h('span', {}, editing ? `應收（原 ${dollars(editing.total)}）` : '應收金額'), h('b', {}, dollars(total))),
    fixedPay
      ? h('div', { class: 'pay-fixed' },
        `${label(CHANNELS, state.channel)}：${label(PAYMENTS, fixedPay)} ${dollars(total)}`,
        h('div', { class: 'help' }, '外送平台的付款方式固定；要改成店內付款，請先在主畫面切換銷售方式'))
      : [
        h('div', { class: 'pay-col-head' }, '付款方式'),
        methodsEl,
        listEl,
      ],
    h('div', { class: 'modal-foot pay-actions' }, err, btn('返回', '', () => m.close(null)), okBtn),
  );

  const m = openModal({
    title: editing ? `儲存修改 — 交易 ${editing.txnNo}` : `結帳 — ${label(CHANNELS, state.channel)}`,
    size: 'pay-modal',
    body: h('div', { class: `pay-screen${fixedPay ? ' fixed' : ''}` }, orderCol, padCol, payCol),
    onEnter: submit,
    onKey: (e) => {
      if (fixedPay || e.target instanceof HTMLInputElement) return false;
      if (/^\d$/.test(e.key)) { press(e.key); return true; }
      if (e.key === 'Backspace') { press('back'); return true; }
      if (e.key === 'Delete') { press('clear'); return true; }
      return false;
    },
  });
  render();
  // 不自動聚焦輸入框，避免觸控螢幕跳出鍵盤
  queueMicrotask(() => okBtn.focus());

  return m.promise.then((t) => t ?? null);
}
