// 飲品規格選擇：先點飲品，再選溫度與大小（只顯示有供應的組合）。

import { h, dollars } from './util.js';
import { openModal, btn } from './ui.js';

const TEMP_CLASS = { 熱: 'hot', 冰: 'iced' };

/** 取得規格的排列：溫度為列、大小為欄 */
export function variantGrid(variants) {
  const temps = [...new Set(variants.map((v) => v.temp))];
  const sizes = [...new Set(variants.map((v) => v.size))];
  return { temps, sizes };
}

/** 飲品按鍵上顯示的價格，例如「$75～$90」 */
export function priceRange(p) {
  if (!p.variants?.length) return dollars(p.price);
  const prices = p.variants.map((v) => v.price);
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? dollars(lo) : `${dollars(lo)}～${dollars(hi)}`;
}

/** 飲品按鍵上的溫度提示，例如「熱／冰」「限熱」「限冰」 */
export function tempTag(p) {
  const temps = [...new Set((p.variants || []).map((v) => v.temp).filter(Boolean))];
  if (!temps.length) return '';
  if (temps.length === 1) return `限${temps[0]}`;
  return temps.join('／');
}

/** 回傳選取的規格，取消則回傳 null */
export function openVariantDialog(p, { qty = 1 } = {}) {
  const { temps, sizes } = variantGrid(p.variants);
  const find = (t, s) => p.variants.find((v) => v.temp === t && v.size === s);
  let m;
  const body = h('div', { class: 'variant-grid', style: { gridTemplateColumns: `repeat(${sizes.length}, 1fr)` } },
    temps.map((t) => sizes.map((s) => {
      const v = find(t, s);
      if (!v) return h('div', { class: 'variant-none' }, `${t}${s ? ` ${s}` : ''}`, h('small', {}, '無供應'));
      return h('button', {
        class: `variant ${TEMP_CLASS[t] || ''}`,
        onclick: () => m.close(v),
      },
        h('span', { class: 'variant-name' }, [t, s].filter(Boolean).join(' ') || '單一規格'),
        h('span', { class: 'variant-price' }, dollars(v.price)));
    })));
  m = openModal({
    title: `${p.name}${qty > 1 ? `（× ${qty}）` : ''}　請選擇規格`,
    body,
    actions: [btn('取消', '', () => m.close(null))],
  });
  return m.promise.then((v) => v ?? null);
}
