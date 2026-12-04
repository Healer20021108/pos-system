// 裝盒設定：預設自動找最優惠；客人要求特定裝法時（例如 12 顆拆成兩盒 6 入、改用三入盒）改為指定盒數。

import { h, money, dollars, componentsText } from './util.js';
import { openModal, btn } from './ui.js';
import { plan, boxLabel, BoxError } from './boxes.js';
import { AUTO_PACKING } from './calc.js';
import { state, currentCart, pricingContext, productById, threeBoxQty, setPacking } from './store.js';
import { MAX_QTY } from './config.js';

/** 回傳 true 表示已套用 */
export function openPackingDialog() {
  const ctx = pricingContext();
  const rules = ctx.rules;
  const c = currentCart();
  const units = c.units;
  const sizes = [...rules.boxes].sort((a, b) => b.size - a.size).map((b) => b.size);
  const threeProduct = productById(rules.threeBoxProductId);
  const autoPlan = (three) => { try { return plan(units, rules, AUTO_PACKING, three); } catch { return null; } };
  const countsOf = (p) => sizes.map((size) => ({
    size, count: p ? p.boxes.filter((b) => b.size === size && b.kind !== 'three').length : 0,
  }));

  const ui = {
    mode: state.packing.mode,
    counts: state.packing.mode === 'manual'
      ? sizes.map((size) => ({ size, count: state.packing.counts.find((x) => x.size === size)?.count || 0 }))
      : countsOf(c.boxPlan),
    three: threeBoxQty(),
  };

  const content = h('div');
  const err = h('div', { class: 'error-text' });
  const okBtn = btn('確定', 'btn-primary', () => submit());

  const packing = () => (ui.mode === 'manual' ? { mode: 'manual', counts: ui.counts } : AUTO_PACKING);
  function preview() {
    try { return { p: plan(units, rules, packing(), ui.three) }; } catch (e) {
      if (e instanceof BoxError) return { error: e.message };
      throw e;
    }
  }

  function setCount(size, delta) {
    if (ui.mode !== 'manual') {
      // 在自動模式下調整盒數＝改為指定，從目前的自動結果開始調整
      ui.mode = 'manual';
      ui.counts = countsOf(autoPlan(ui.three));
    }
    const x = ui.counts.find((y) => y.size === size);
    x.count = Math.max(0, Math.min(99, x.count + delta));
    render();
  }
  function setThree(delta) {
    ui.three = Math.max(0, Math.min(MAX_QTY, ui.three + delta));
    if (ui.mode === 'auto') ui.counts = countsOf(autoPlan(ui.three));
    render();
  }
  function setMode(mode) {
    ui.mode = mode;
    if (mode === 'auto') ui.counts = countsOf(autoPlan(ui.three));
    render();
  }

  function submit() {
    const r = preview();
    if (r.error) return;
    const e = setPacking(packing(), ui.three);
    if (e) { err.textContent = e; return; }
    m.close(true);
  }

  const stepper = (label, sub, value, onMinus, onPlus, { dim = false, over = false } = {}) =>
    h('div', { class: `stepper ${dim ? 'dim' : ''} ${over ? 'over' : ''}` },
      h('div', { class: 'stepper-label' }, label, sub ? h('small', {}, sub) : null),
      h('button', { class: 'step-btn', onclick: onMinus, disabled: value <= 0, 'aria-label': `${label} 減一` }, '－'),
      h('b', { class: 'step-value' }, value),
      h('button', { class: 'step-btn', onclick: onPlus, 'aria-label': `${label} 加一` }, '＋'));

  function render() {
    const r = preview();
    const auto = autoPlan(ui.three);
    const fee = threeProduct ? threeProduct.price * ui.three : 0;
    okBtn.disabled = !!r.error;
    err.textContent = r.error || '';

    const boxRows = r.p ? r.p.boxes.map((b) => h('div', { class: 'pv-row' },
      h('div', {}, h('b', {}, boxLabel(b)),
        h('small', {}, b.items.length ? componentsText(b.items) : '（無品項）')),
      h('div', { class: 'pv-num' },
        b.kind === 'three' ? dollars(b.price) : h('span', {}, dollars(b.price),
          b.discount > 0 ? h('small', { class: 'pv-save' }, `省 ${money(b.discount)}`) : h('small', {}, '以散裝價計'))),
    )) : [];
    const diff = r.p && auto ? r.p.charged - auto.charged : 0;
    // 超過顆數時標出是哪個盒數按錯：三入盒超過就標三入盒，否則標有指定數量的盒子
    const threeOver = ui.three * 3 > units.length;
    const sizeOver = !!r.error && !threeOver;

    content.replaceChildren(h('div', { class: 'packing' },
      h('div', {},
        h('div', { class: 'field' },
          h('div', { class: 'field-label' }, '裝盒方式'),
          h('div', { class: 'seg' },
            h('button', { class: ui.mode === 'auto' ? 'on' : '', onclick: () => setMode('auto') }, '自動（最優惠）'),
            h('button', { class: ui.mode === 'manual' ? 'on' : '', onclick: () => setMode('manual') }, '指定盒數')),
          h('div', { class: 'help' }, ui.mode === 'auto'
            ? '系統會自動找出最便宜的裝法；客人要求特定裝法時，直接按下方的 ＋／－'
            : '依指定的盒數計價，其餘以散裝計；裝盒內容不限口味'),
        ),
        h('div', { class: 'field' },
          h('div', { class: 'field-label' }, `盒數（可裝盒品項共 ${units.length} 顆）`),
          sizes.map((size) => {
            const rule = rules.boxes.find((b) => b.size === size);
            const v = ui.counts.find((x) => x.size === size)?.count || 0;
            return stepper(`${size} 入盒`, `綜合 ${dollars(rule.price)}・全原味 ${dollars(rule.plainPrice)}`, v,
              () => setCount(size, -1), () => setCount(size, 1), { dim: ui.mode === 'auto', over: sizeOver && v > 0 });
          }),
          stepper('三入盒', threeProduct ? `原價計，每盒加收 ${dollars(threeProduct.price)}（包材）` : '尚未設定三入盒商品',
            ui.three, () => setThree(-1), () => setThree(1), { over: threeOver }),
        ),
      ),
      h('div', { class: 'pv' },
        h('div', { class: 'pv-title' }, '試算'),
        r.p ? [
          boxRows.length ? boxRows : h('div', { class: 'pv-empty' }, units.length ? '目前沒有成盒（全部散裝）' : '目前沒有可裝盒的品項'),
          r.p.looseQty ? h('div', { class: 'pv-row' }, h('div', {}, h('b', {}, `散裝 ${r.p.looseQty} 顆`)), h('div', { class: 'pv-num' }, '原價')) : null,
          ui.three ? h('div', { class: 'pv-row' }, h('div', {}, h('b', {}, `三入盒 × ${ui.three}`), h('small', {}, '包材')), h('div', { class: 'pv-num' }, `+${dollars(fee)}`)) : null,
          h('div', { class: 'pv-total' },
            h('span', {}, `原價 ${dollars(r.p.original + fee)}`),
            h('span', {}, '小計 ', h('b', {}, dollars(r.p.charged + fee)))),
          ui.mode === 'manual' && auto
            ? h('div', { class: `pv-compare ${diff > 0 ? 'worse' : ''}` },
              diff > 0 ? `比自動最優惠（${dollars(auto.charged + fee)}）多 ${dollars(diff)}`
                : diff < 0 ? `比自動少 ${dollars(-diff)}` : '與自動最優惠相同')
            : null,
        ] : h('div', { class: 'pv-error' }, r.error),
      ),
    ));
  }

  const m = openModal({
    title: '裝盒設定',
    size: 'lg',
    body: content,
    actions: [
      btn('恢復自動', 'btn-sm', () => setMode('auto')),
      err,
      btn('取消', '', () => m.close(false)),
      okBtn,
    ],
    onEnter: submit,
  });
  render();
  return m.promise.then((r) => !!r);
}
