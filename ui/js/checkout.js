// 結帳對話框（修改交易時共用，並要求填寫修改原因）。
//
// 銷售方式在主畫面就已選好；外送平台不必開這個視窗（直接以平台付款記錄）。
// 一筆交易可用多種付款方式：左側數字鍵輸入金額 → 點右側付款方式，記為一筆；
// 沒輸入金額直接點付款方式，表示剩下的餘額都用它付。

import { h, money, minus, dollars } from './util.js';
import { openModal, btn } from './ui.js';
import { icon } from './icons.js';
import { api } from './api.js';
import { toDraft } from './calc.js';
import { CHANNELS, PAYMENTS, EDIT_REASONS, label, paymentParts } from './config.js';
import { state, rememberPayment, currentCart } from './store.js';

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

/**
 * 付款明細的計算（不含畫面），方便測試。
 * entries：已指定金額的付款；rest：餘額用的付款方式。
 */
export function payPlan(total, entries, rest) {
  const paid = entries.reduce((s, p) => s + p.amount, 0);
  const remaining = total - paid;
  const parts = entries.map((p) => ({ ...p }));
  if (remaining > 0 || parts.length === 0) {
    const same = parts.find((p) => p.method === rest);
    if (same) same.amount += remaining;
    else parts.push({ method: rest, amount: remaining });
  }
  let main = parts[0];
  for (const p of parts) if (p.amount > main.amount) main = p;
  return { paid, remaining, parts, main: main.method };
}

/** 回傳已記錄的交易，取消則回傳 null */
export function openCheckoutDialog() {
  const editing = state.editing;
  const c = currentCart();
  const total = c.total;
  // 修改外送平台的交易：付款方式固定為平台
  const fixedPay = CHANNELS.find((x) => x.code === state.channel)?.payment || null;

  // 初始付款：新交易＝上次用的付款方式付清；修改＝沿用原本的拆分（金額已不合時改回單一付款）
  let rest = selectable(state.lastPayment) ? state.lastPayment : 'cash';
  let entries = [];
  if (editing) {
    const before = paymentParts(editing);
    if (selectable(editing.payment)) rest = editing.payment;
    entries = before.filter((p) => p.method !== rest && selectable(p.method) && p.amount > 0).map((p) => ({ ...p }));
    if (entries.reduce((s, p) => s + p.amount, 0) >= total) entries = [];
  }
  let typed = '';
  let change = 0; // 收現金超過未付金額時的找零（僅顯示）
  let tendered = 0;
  let reason = '';
  let busy = false;

  const err = h('div', { class: 'error-text' });
  const display = h('div', { class: 'big-value pay-typed' });
  const methodsEl = h('div', { class: 'pay-methods' });
  const listEl = h('div', { class: 'pay-list' });
  const reasonInput = h('input', { class: 'input', maxlength: 100, placeholder: '或輸入其他原因' });
  const reasonSeg = h('div', { class: 'seg' });
  const okText = () => (editing ? '儲存修改' : `確認結帳　${dollars(total)}`);
  const okBtn = btn(okText(), editing ? 'btn-warn' : 'btn-primary', () => submit());
  okBtn.style.minWidth = '220px';

  function press(k) {
    if (k === 'back') typed = typed.slice(0, -1);
    else if (k === 'clear') typed = '';
    else if (typed.length < MAX_DIGITS) typed = (typed + k).replace(/^0+(?=\d)/, '');
    err.textContent = '';
    render();
  }

  /** 點付款方式：有輸入金額就記一筆，沒有就指定為付清餘額的方式 */
  function pick(code) {
    err.textContent = '';
    const n = Number(typed || 0);
    const { remaining } = payPlan(total, entries, rest);
    if (n > 0) {
      if (remaining <= 0) { err.textContent = '已經付清了；要改金額請先移除付款項目'; return; }
      let amount = n;
      change = 0;
      if (n > remaining) {
        if (code !== 'cash') { err.textContent = `${label(PAYMENTS, code)} ${dollars(n)} 超過未付的 ${dollars(remaining)}`; return; }
        amount = remaining;
        change = n - remaining; // 現金收多少、找多少
        tendered = n;
      }
      const same = entries.find((p) => p.method === code);
      if (same) same.amount += amount;
      else entries.push({ method: code, amount });
      typed = '';
    } else {
      rest = code;
      change = 0;
    }
    render();
  }

  function removeEntry(i) {
    entries.splice(i, 1);
    change = 0;
    err.textContent = '';
    render();
  }

  function render() {
    display.textContent = typed ? dollars(Number(typed)) : '';
    display.classList.toggle('empty', !typed);
    const { remaining } = payPlan(total, entries, rest);
    methodsEl.replaceChildren(...METHODS.map((p) => h('button', {
      class: `pay-method${p.code === rest && remaining > 0 ? ' on' : ''}`,
      onclick: () => pick(p.code),
    }, p.label)));

    const rows = entries.map((p, i) => h('div', { class: 'pay-row' },
      h('span', {}, label(PAYMENTS, p.method)),
      h('b', {}, dollars(p.amount)),
      h('button', { class: 'pay-del', title: '移除這筆付款', 'aria-label': '移除', onclick: () => removeEntry(i) }, icon('x', 16)),
    ));
    if (remaining > 0 || entries.length === 0) {
      rows.push(h('div', { class: 'pay-row rest' },
        h('span', {}, label(PAYMENTS, rest), h('small', {}, entries.length ? '付清餘額' : '全額')),
        h('b', {}, dollars(remaining)),
        h('span', { class: 'pay-del-gap' }),
      ));
    }
    if (change > 0) rows.push(h('div', { class: 'pay-change' }, h('span', {}, `找零（收現金 ${dollars(tendered)}）`), h('b', {}, dollars(change))));
    listEl.replaceChildren(h('div', { class: 'pay-list-head' }, '付款明細'), ...rows);

    reasonSeg.replaceChildren(...EDIT_REASONS.map((r) => h('button', {
      class: reason === r ? 'on' : '',
      onclick: () => { reason = r; reasonInput.value = ''; err.textContent = ''; render(); },
    }, r)));
  }
  reasonInput.addEventListener('input', () => { reason = ''; render(); });

  async function submit() {
    if (busy) return; // 防止連按造成重複結帳
    if (typed && !fixedPay) { pick(rest); if (err.textContent) return; } // 輸入了金額直接按 Enter：用目前的付款方式
    const why = (reason || reasonInput.value).trim();
    if (editing && !why) { err.textContent = '請選擇或輸入修改原因'; return; }
    const plan = fixedPay
      ? { parts: [{ method: fixedPay, amount: total }], main: fixedPay }
      : payPlan(total, entries, rest);
    busy = true;
    okBtn.disabled = true;
    okBtn.textContent = '處理中…';
    try {
      const draft = toDraft(c, state.packing, {
        channel: state.channel,
        payment: plan.main,
        payments: plan.parts,
        refNo: editing?.refNo || '',
        note: editing?.note || '',
      });
      const t = editing
        ? await api.updateTransaction(editing.id, draft, why)
        : await api.checkout(draft);
      if (!fixedPay) rememberPayment(rest);
      m.close(t);
    } catch (e) {
      err.textContent = e.message;
      busy = false;
      okBtn.disabled = false;
      okBtn.textContent = okText();
    }
  }

  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'clear', '0', 'back'];
  const payArea = fixedPay
    ? h('div', { class: 'pay-fixed' },
      `${label(CHANNELS, state.channel)}：${label(PAYMENTS, fixedPay)} ${dollars(total)}`,
      h('div', { class: 'help' }, '外送平台的付款方式固定；要改成店內付款，請先在主畫面切換銷售方式'))
    : h('div', { class: 'pay-grid' },
      h('div', { class: 'pay-pad' },
        display,
        h('div', { class: 'mini-pad' }, keys.map((k) =>
          h('button', { onclick: () => press(k) }, k === 'back' ? icon('arrowLeft', 22) : k === 'clear' ? 'C' : k))),
      ),
      h('div', { class: 'pay-side' },
        h('div', { class: 'field-label' }, '付款方式'),
        methodsEl,
        h('div', { class: 'help' }, '多種付款：先輸入金額再點付款方式；不輸入金額直接點，表示餘額都用它付'),
        listEl,
      ),
    );

  const m = openModal({
    title: editing ? `儲存修改 — 交易 ${editing.txnNo}` : `結帳 — ${label(CHANNELS, state.channel)}`,
    size: 'lg',
    body: [
      h('div', { class: 'pay-summary' },
        h('div', { class: 'pay-cell' }, h('span', {}, '件數'), h('b', {}, money(c.itemQty))),
        h('div', { class: 'pay-cell' }, h('span', {}, '原價合計'), h('b', {}, money(c.subtotal))),
        h('div', { class: 'pay-cell' }, h('span', {}, '折扣／招待'), h('b', { style: { color: 'var(--danger)' } }, minus(c.discountTotal)),
          c.boxDiscount ? h('small', { class: 'pay-note' }, `含盒裝優惠 ${minus(c.boxDiscount)}`) : null),
        h('div', { class: 'pay-cell grand' }, h('span', {}, editing ? `應收（原 ${dollars(editing.total)}）` : '應收金額'), h('b', {}, dollars(total))),
      ),
      payArea,
      editing ? h('div', { class: 'field', style: { marginTop: '16px' } }, h('div', { class: 'field-label' }, '修改原因（必填）'), reasonSeg, reasonInput) : null,
    ],
    actions: [err, btn('返回', '', () => m.close(null)), okBtn],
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
  // 不自動聚焦輸入框，避免觸控螢幕跳出鍵盤；Enter 可直接結帳
  queueMicrotask(() => okBtn.focus());

  return m.promise.then((t) => t ?? null);
}
