// 結帳對話框（修改交易時共用，並要求填寫修改原因）。

import { h, money, minus, dollars } from './util.js';
import { openModal, btn } from './ui.js';
import { api } from './api.js';
import { toDraft } from './calc.js';
import { CHANNELS, PAYMENTS, EDIT_REASONS, channelOptions } from './config.js';
import { state, rememberPayment, setChannel, currentCart } from './store.js';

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
  const channelPay = CHANNELS.find((x) => x.code === state.channel)?.payment;
  const form = {
    channel: state.channel,
    payment: editing ? editing.payment : (channelPay || state.lastPayment),
    refNo: editing?.refNo || '',
    note: editing?.note || '',
    reason: '',
  };
  let busy = false;

  const err = h('div', { class: 'error-text' });
  const channelSeg = h('div', { class: 'seg' });
  const paySeg = h('div', { class: 'seg' });
  const refInput = h('input', { class: 'input', value: form.refNo, maxlength: 40, placeholder: '選填：百貨 POS 發票／交易號碼，方便對帳' });
  const noteInput = h('textarea', { class: 'input', maxlength: 200, placeholder: '選填：例如客人預訂、特殊需求' }, form.note);
  const reasonInput = h('input', { class: 'input', maxlength: 100, placeholder: '或輸入其他原因' });
  const reasonSeg = h('div', { class: 'seg' });
  const okBtn = btn(editing ? '儲存修改' : `確認結帳　${dollars(c.total)}`, editing ? 'btn-warn' : 'btn-primary', () => submit());
  okBtn.style.minWidth = '220px';

  function renderSegs() {
    channelSeg.replaceChildren(...channelOptions(state.channel).map((ch) => h('button', {
      class: form.channel === ch.code ? 'on' : '',
      onclick: () => {
        form.channel = ch.code;
        if (ch.payment) form.payment = ch.payment;
        renderSegs();
      },
    }, ch.label)));
    paySeg.replaceChildren(...PAYMENTS.map((p) => h('button', {
      class: form.payment === p.code ? 'on' : '',
      onclick: () => { form.payment = p.code; renderSegs(); },
    }, p.label)));
    reasonSeg.replaceChildren(...EDIT_REASONS.map((r) => h('button', {
      class: form.reason === r ? 'on' : '',
      onclick: () => { form.reason = r; reasonInput.value = ''; err.textContent = ''; renderSegs(); },
    }, r)));
  }
  reasonInput.addEventListener('input', () => { form.reason = ''; renderSegs(); });

  async function submit() {
    if (busy) return; // 防止連按造成重複結帳
    const reason = (form.reason || reasonInput.value).trim();
    if (editing && !reason) { err.textContent = '請選擇或輸入修改原因'; return; }
    busy = true;
    okBtn.disabled = true;
    okBtn.textContent = '處理中…';
    try {
      const draft = toDraft(c, state.packing, {
        channel: form.channel, payment: form.payment, refNo: refInput.value, note: noteInput.value,
      });
      const t = editing
        ? await api.updateTransaction(editing.id, draft, reason)
        : await api.checkout(draft);
      if (!editing) rememberPayment(form.payment);
      m.close(t);
    } catch (e) {
      err.textContent = e.message;
      busy = false;
      okBtn.disabled = false;
      okBtn.textContent = editing ? '儲存修改' : `確認結帳　${dollars(c.total)}`;
    }
  }

  const m = openModal({
    title: editing ? `儲存修改 — 交易 ${editing.txnNo}` : '結帳',
    size: 'lg',
    body: [
      h('div', { class: 'pay-summary' },
        h('div', { class: 'pay-cell' }, h('span', {}, '件數'), h('b', {}, money(c.itemQty))),
        h('div', { class: 'pay-cell' }, h('span', {}, '原價合計'), h('b', {}, money(c.subtotal))),
        h('div', { class: 'pay-cell' }, h('span', {}, '折扣／招待'), h('b', { style: { color: 'var(--danger)' } }, minus(c.discountTotal)),
          c.boxDiscount ? h('small', { class: 'pay-note' }, `含盒裝優惠 ${minus(c.boxDiscount)}`) : null),
        h('div', { class: 'pay-cell grand' }, h('span', {}, editing ? `應收（原 ${dollars(editing.total)}）` : '應收金額'), h('b', {}, dollars(c.total))),
      ),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '銷售方式'), channelSeg),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '付款方式'), paySeg,
        h('div', { class: 'help' }, '本系統僅作紀錄，實際收款請在百貨 POS 完成')),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, '百貨 POS 單號'), refInput),
        h('div', { class: 'field' }, h('label', {}, '備註'), noteInput),
      ),
      editing ? h('div', { class: 'field' }, h('div', { class: 'field-label' }, '修改原因（必填）'), reasonSeg, reasonInput) : null,
    ],
    actions: [err, btn('返回', '', () => m.close(null)), okBtn],
    onEnter: submit,
  });
  renderSegs();
  // 不自動聚焦輸入框，避免觸控螢幕跳出鍵盤；Enter 可直接結帳
  queueMicrotask(() => okBtn.focus());

  return m.promise.then((t) => {
    if (t && form.channel !== state.channel) setChannel(form.channel);
    return t ?? null;
  });
}
