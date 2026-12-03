/** 建立 DOM 元素：h('button', { class: 'btn', onclick }, '文字', child) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** 金額格式：1234 → "1,234" */
export const money = (n) => Number(n || 0).toLocaleString('zh-TW');
/** 折扣顯示：0 → "0"，15 → "-15" */
export const minus = (n) => (n ? `-${money(n)}` : '0');
/** 帶錢號：$1,234 */
export const dollars = (n) => `$${money(n)}`;

export function todayStr(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return todayStr(new Date(y, m - 1, d + days));
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
export function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEK[new Date(y, m - 1, d).getDay()];
}

/** 組合內容文字：巧克力×2、草莓×4 */
export const componentsText = (components) =>
  components.map((c) => `${c.name}×${c.qty}`).join('、');

let uidSeq = 0;
export const uid = () => `l${Date.now().toString(36)}${(uidSeq++).toString(36)}`;
