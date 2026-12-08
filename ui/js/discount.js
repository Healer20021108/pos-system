// 折扣對話框：可對「選取品項」或「整筆交易」打折或折讓金額。

import { h, money, dollars } from './util.js';
import { openModal, btn } from './ui.js';
import { icon } from './icons.js';
import { computeLine, discountAmount, discountLabel, parseRate } from './calc.js';
import { boxDealApplies } from './config.js';
import { state, selectedLine, setLineDiscount, setOrderDiscount, currentCart, pricingContext } from './store.js';

const RATE_QUICK = [95, 90, 85, 80, 75, 70, 50];
const AMOUNT_QUICK = [5, 10, 20, 50, 100];

export function openDiscountDialog() {
  const line = selectedLine();
  const ui = {
    target: line ? 'line' : 'order',
    kind: 'rate',
    raw: '',
  };
  const existing = () => (ui.target === 'line' ? selectedLine()?.discount : state.orderDiscount);
  {
    const ex = existing();
    if (ex) { ui.kind = ex.kind; ui.raw = String(ex.value); }
  }

  const base = () => {
    if (ui.target === 'line') return computeLine({ ...selectedLine(), isComp: false, discount: null }).gross;
    // 整筆折扣以盒裝優惠後的金額計算
    return currentCart(null).total;
  };
  const spec = () => {
    if (ui.kind === 'rate') {
      const v = parseRate(ui.raw);
      return v ? { kind: 'rate', value: v } : null;
    }
    const v = Number(ui.raw);
    return ui.raw && Number.isInteger(v) && v > 0 ? { kind: 'amount', value: v } : null;
  };
  const error = () => {
    if (!ui.raw) return '';
    const s = spec();
    if (!s) return ui.kind === 'rate' ? '請輸入 1～99，例如 9 代表 9 折、85 代表 85 折' : '請輸入正整數金額';
    if (s.kind === 'amount' && s.value > base()) return `折讓金額不可超過 ${money(base())} 元`;
    return '';
  };

  let m;
  const content = h('div');
  const okBtn = btn('確定', 'btn-primary', () => submit());

  function submit() {
    const s = spec();
    if (!s || error()) return;
    apply(s);
  }
  function apply(s) {
    if (ui.target === 'line') setLineDiscount(s);
    else setOrderDiscount(s);
    m.close(true);
  }
  function press(k) {
    if (k === 'back') ui.raw = ui.raw.slice(0, -1);
    else if (k === 'clear') ui.raw = '';
    else if (ui.raw.length < (ui.kind === 'rate' ? 2 : 6)) ui.raw = (ui.raw + k).replace(/^0+/, '');
    render();
  }

  function render() {
    const sel = selectedLine();
    const b = base();
    const s = spec();
    const err = error();
    const amt = s && !err ? discountAmount(s, b) : 0;
    okBtn.disabled = !s || !!err;

    const segBtn = (on, text, onclick, disabled = false) =>
      h('button', { class: on ? 'on' : '', onclick, disabled }, text);

    content.replaceChildren(
      h('div', { class: 'field' },
        h('div', { class: 'field-label' }, '折扣對象'),
        h('div', { class: 'seg' },
          segBtn(ui.target === 'line', sel ? `選取品項：${sel.name}` : '選取品項（未選取）',
            () => { ui.target = 'line'; reset(); }, !sel),
          segBtn(ui.target === 'order', '整筆交易', () => { ui.target = 'order'; reset(); }),
        ),
        ui.target === 'line' && sel?.isComp
          ? h('div', { class: 'help', style: { color: 'var(--warn)' } }, '此品項目前是招待；設定折扣後會取消招待') : null,
        ui.target === 'line' && sel && boxDealApplies(state.channel) && pricingContext().boxable.has(sel.productId)
          ? h('div', { class: 'help' }, '打折的品項不列入盒裝優惠（以折扣後的價格單獨計算）') : null,
        ui.target === 'order' && currentCart(null).boxDiscount
          ? h('div', { class: 'help' }, '整筆折扣以盒裝優惠後的金額計算') : null,
      ),
      h('div', { class: 'field' },
        h('div', { class: 'field-label' }, '折扣方式'),
        h('div', { class: 'seg' },
          segBtn(ui.kind === 'rate', '打折（例：9 折）', () => { ui.kind = 'rate'; ui.raw = ''; render(); }),
          segBtn(ui.kind === 'amount', '折讓金額（元）', () => { ui.kind = 'amount'; ui.raw = ''; render(); }),
        ),
      ),
      h('div', { class: 'field' },
        h('div', { class: 'field-label' }, '快速選擇'),
        h('div', { class: 'seg' },
          (ui.kind === 'rate' ? RATE_QUICK : AMOUNT_QUICK).map((v) =>
            segBtn(ui.raw === String(v), ui.kind === 'rate' ? discountLabel({ kind: 'rate', value: v }) : `折 ${v} 元`,
              () => { ui.raw = String(v); render(); },
              ui.kind === 'amount' && v > b)),
        ),
      ),
      h('div', { class: 'row', style: { alignItems: 'stretch' } },
        h('div', {},
          h('div', { class: 'big-value' }, ui.raw ? (ui.kind === 'rate' ? `${ui.raw} 折` : `${ui.raw} 元`) : '—'),
          h('div', { class: 'error-text' }, err),
          h('div', { class: 'calc-rows' },
            h('div', {}, h('span', {}, '原價'), h('span', {}, dollars(b))),
            h('div', { class: amt ? 'neg' : '' }, h('span', {}, '折扣'), h('span', {}, amt ? `−${dollars(amt)}` : '—')),
            h('div', { class: 'calc-total' }, h('span', {}, '折後'), h('b', {}, dollars(b - amt))),
          ),
        ),
        h('div', { class: 'mini-pad' },
          ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'clear', '0', 'back'].map((k) =>
            h('button', { onclick: () => press(k) }, k === 'back' ? icon('backspace', 22) : k === 'clear' ? 'C' : k))),
      ),
    );
  }
  function reset() {
    const ex = existing();
    ui.kind = ex?.kind || ui.kind;
    ui.raw = ex ? String(ex.value) : '';
    render();
  }

  const clearBtn = btn('清除折扣', '', () => apply(null));
  m = openModal({
    title: '折扣',
    size: 'lg',
    body: content,
    actions: [clearBtn, btn('取消', '', () => m.close(false)), okBtn],
    onEnter: submit,
    onKey: (e) => {
      if (/^\d$/.test(e.key)) { press(e.key); return true; }
      if (e.key === 'Backspace') { press('back'); return true; }
      return false;
    },
  });
  render();
  return m.promise;
}
