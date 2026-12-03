// 組合商品挑選（例如「綜合 6 入盒」需挑 6 件）。挑滿件數才能確定。

import { h } from './util.js';
import { openModal, btn } from './ui.js';
import { state, categoryById, productColor } from './store.js';
import { MAX_QTY } from './config.js';

/**
 * @param product 組合商品
 * @param opts.components 既有內容（修改時）
 * @param opts.qty 份數；opts.editing 為 true 時不顯示份數
 * @returns Promise<{components, qty} | null>
 */
export function openComboDialog(product, { components = [], qty = 1, editing = false } = {}) {
  const size = product.comboSize;
  const picked = new Map(components.map((c) => [c.productId, { ...c }]));
  let boxes = qty;

  const groups = product.comboCategoryIds
    .map((id) => categoryById(id))
    .filter((c) => c && c.active)
    .map((c) => ({
      cat: c,
      items: state.catalog.products.filter((p) => p.active && p.categoryId === c.id && !p.comboSize),
    }))
    .filter((g) => g.items.length);

  const count = () => [...picked.values()].reduce((s, c) => s + c.qty, 0);

  const progressBar = h('div', { class: 'combo-bar' }, h('div'));
  const countEl = h('div', { class: 'combo-count' });
  const msg = h('div', { class: 'error-text' });
  const grid = h('div', { class: 'combo-grid' });
  const pickedEl = h('div', { class: 'combo-picked' });
  const boxesEl = h('div');
  const okBtn = btn('確定', 'btn-primary', () => submit());

  function add(p, n = 1) {
    if (count() + n > size) {
      msg.textContent = `已選滿 ${size} 件，請先減少其他品項`;
      progressBar.classList.remove('shake');
      void progressBar.offsetWidth;
      progressBar.classList.add('shake');
      return;
    }
    const cur = picked.get(p.id) || { productId: p.id, name: p.name, qty: 0 };
    cur.qty += n;
    picked.set(p.id, cur);
    render();
  }
  function sub(id) {
    const cur = picked.get(id);
    if (!cur) return;
    cur.qty -= 1;
    if (cur.qty <= 0) picked.delete(id);
    render();
  }
  /** 剩餘件數全部補上同一品項 */
  function fill(p) {
    const left = size - count();
    if (left > 0) add(p, left);
  }

  function render() {
    const n = count();
    msg.textContent = n === size ? '' : msg.textContent;
    progressBar.firstChild.style.width = `${(n / size) * 100}%`;
    progressBar.classList.toggle('full', n === size);
    countEl.textContent = `已選 ${n} / ${size} 件`;
    okBtn.disabled = n !== size;

    grid.replaceChildren(...groups.flatMap((g) => [
      h('div', { class: 'combo-group-title' }, g.cat.name),
      ...g.items.map((p) => {
        const c = picked.get(p.id)?.qty;
        return h('button', {
          class: 'combo-item', style: { background: productColor(p) },
          onclick: () => add(p),
          oncontextmenu: (e) => { e.preventDefault(); fill(p); },
          title: '點一下加 1 件；按右鍵（或長按）補滿剩餘件數',
        }, p.name, c ? h('span', { class: 'cnt' }, c) : null);
      }),
    ]));
    if (!groups.length) grid.append(h('div', { class: 'products-empty' }, '沒有可挑選的品項，請到「商品設定」檢查此組合的可挑選分類'));

    pickedEl.replaceChildren(
      h('div', { class: 'field-label' }, '已挑選內容'),
      ...(picked.size ? [...picked.values()].map((c) =>
        h('div', { class: 'picked-row' },
          h('span', {}, c.name),
          h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('button', { onclick: () => sub(c.productId), 'aria-label': '減少' }, '－'),
            h('b', {}, `×${c.qty}`),
            h('button', { onclick: () => add({ id: c.productId, name: c.name }), 'aria-label': '增加' }, '＋'),
          ),
        )) : [h('div', { class: 'muted', style: { fontSize: '14px' } }, '點左側品項加入')]),
    );

    boxesEl.replaceChildren(editing ? '' : h('div', { class: 'field', style: { marginTop: '10px' } },
      h('div', { class: 'field-label' }, '份數（相同內容）'),
      h('div', { class: 'picked-row' },
        h('button', { onclick: () => { boxes = Math.max(1, boxes - 1); render(); } }, '－'),
        h('b', { style: { fontSize: '20px' } }, `${boxes} 份`),
        h('button', { onclick: () => { boxes = Math.min(MAX_QTY, boxes + 1); render(); } }, '＋'),
      ),
    ));
  }

  function submit() {
    if (count() !== size) {
      msg.textContent = `還差 ${size - count()} 件`;
      return;
    }
    m.close({ components: [...picked.values()], qty: boxes });
  }

  const m = openModal({
    title: `${product.name} — 請挑選 ${size} 件`,
    size: 'full',
    body: h('div', { class: 'combo-layout' },
      h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0 } },
        h('div', { class: 'combo-progress' }, countEl, progressBar),
        msg,
        h('div', { style: { overflow: 'auto', flex: 1, paddingTop: '6px' } }, grid),
      ),
      h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0 } }, pickedEl, boxesEl),
    ),
    actions: [
      btn('清除重選', 'btn-sm', () => { picked.clear(); msg.textContent = ''; render(); }),
      h('div', { style: { flex: 1 } }),
      btn('取消', '', () => m.close(null)),
      okBtn,
    ],
    onEnter: submit,
  });
  render();
  return m.promise.then((r) => r ?? null);
}
