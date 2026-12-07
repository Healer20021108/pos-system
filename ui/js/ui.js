// 共用對話框與提示訊息。所有對話框都支援：Esc 關閉、Enter 執行主要動作。

import { h } from './util.js';
import { icon } from './icons.js';

const stack = [];

export const hasModal = () => stack.length > 0;

/**
 * 開啟對話框。
 * @returns {{ el, close(result?), body, promise }}
 */
export function openModal({ title, body, actions = [], size = '', closable = true, onEnter, onKey } = {}) {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const bodyEl = h('div', { class: 'modal-body' }, body);
  const foot = actions.length ? h('div', { class: 'modal-foot' }, actions) : null;
  const box = h('div', { class: `modal ${size}`, role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'modal-head' },
      h('div', { class: 'modal-title' }, title),
      closable ? h('button', { class: 'modal-x', 'aria-label': '關閉', onclick: () => close(undefined) }, icon('x')) : null,
    ),
    bodyEl,
    foot,
  );
  const backdrop = h('div', { class: 'modal-backdrop' }, box);
  // 點背景不關閉，避免誤觸丟失輸入內容
  document.getElementById('modal-root').append(backdrop);

  const entry = { closable, onEnter, onKey, close: (r) => close(r) };
  stack.push(entry);

  function close(result) {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    backdrop.remove();
    resolve(result);
  }

  // 自動聚焦第一個輸入框
  queueMicrotask(() => box.querySelector('input:not([type=checkbox]), textarea')?.focus());
  return { el: box, body: bodyEl, close, promise };
}

// 對話框的鍵盤操作
document.addEventListener('keydown', (e) => {
  const top = stack[stack.length - 1];
  if (!top) return;
  // 對話框處理過的按鍵不再往下傳，避免同一次 Enter 在對話框關閉後又觸發主畫面的結帳
  const consume = () => { e.preventDefault(); e.stopPropagation(); };
  if (top.onKey && top.onKey(e) === true) { consume(); return; }
  if (e.key === 'Escape' && top.closable) { consume(); top.close(undefined); }
  else if (e.key === 'Enter' && top.onEnter && !(e.target instanceof HTMLTextAreaElement)) {
    consume(); top.onEnter();
  }
}, true);

export function btn(text, cls, onclick, attrs = {}) {
  return h('button', { class: `btn ${cls || ''}`, onclick, ...attrs }, text);
}

/** 確認對話框，回傳 true / false */
export function confirmDialog(message, { title = '請確認', ok = '確定', cancel = '取消', danger = false } = {}) {
  let m;
  const okBtn = btn(ok, danger ? 'btn-danger' : 'btn-primary', () => m.close(true));
  m = openModal({
    title,
    body: h('div', { class: 'modal-message' }, message),
    actions: [btn(cancel, '', () => m.close(false)), okBtn],
    onEnter: () => m.close(true),
  });
  queueMicrotask(() => okBtn.focus());
  return m.promise.then((r) => r === true);
}

/** 只有一個按鈕的提示 */
export function alertDialog(message, title = '提示') {
  let m;
  m = openModal({
    title,
    body: h('div', { class: 'modal-message' }, message),
    actions: [btn('知道了', 'btn-blue', () => m.close(true))],
    onEnter: () => m.close(true),
  });
  return m.promise;
}

/**
 * 選擇原因（可點選常用原因或自行輸入）。回傳原因文字或 null（取消）。
 */
export function reasonDialog({ title, message, reasons, okText = '確定', danger = false, extra }) {
  let m;
  let chosen = '';
  const input = h('input', { class: 'input', placeholder: '或輸入其他原因', maxlength: 100 });
  const err = h('div', { class: 'error-text' });
  const seg = h('div', { class: 'seg' }, reasons.map((r) =>
    h('button', {
      onclick: (e) => {
        chosen = r; input.value = '';
        seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget));
        err.textContent = '';
      },
    }, r)));
  input.addEventListener('input', () => {
    chosen = '';
    seg.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
  });
  const submit = () => {
    const reason = (chosen || input.value).trim();
    if (!reason) { err.textContent = '請選擇或輸入原因'; return; }
    m.close(reason);
  };
  m = openModal({
    title,
    body: [
      message ? h('div', { class: 'modal-message', style: { marginBottom: '14px' } }, message) : null,
      extra || null,
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '原因（必填）'), seg, input, err),
    ],
    actions: [btn('取消', '', () => m.close(null)), btn(okText, danger ? 'btn-danger' : 'btn-primary', submit)],
    onEnter: submit,
  });
  return m.promise.then((r) => r ?? null);
}

/** 數字輸入對話框（附觸控數字鍵）。回傳數字或 null。 */
export function numberDialog({ title, hint = '', initial = '', min = 0, max = 999999, unit = '' }) {
  let m;
  let value = String(initial ?? '');
  const display = h('div', { class: 'big-value' });
  const err = h('div', { class: 'error-text' });
  const render = () => { display.textContent = (value || '0') + (unit ? ` ${unit}` : ''); err.textContent = ''; };
  const press = (k) => {
    if (k === 'back') value = value.slice(0, -1);
    else if (k === 'clear') value = '';
    else if (value.length < String(max).length) value = (value + k).replace(/^0+(?=\d)/, '');
    render();
  };
  const submit = () => {
    const n = Number(value || 0);
    if (!Number.isInteger(n) || n < min || n > max) { err.textContent = `請輸入 ${min} 到 ${max} 之間的數字`; return; }
    m.close(n);
  };
  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', 'clear', '0', 'back'];
  m = openModal({
    title,
    size: '',
    body: [
      hint ? h('div', { class: 'muted', style: { marginBottom: '8px' } }, hint) : null,
      display, err,
      h('div', { class: 'mini-pad' }, keys.map((k) =>
        h('button', { onclick: () => press(k) }, k === 'back' ? icon('backspace', 22) : k === 'clear' ? 'C' : k))),
    ],
    actions: [btn('取消', '', () => m.close(null)), btn('確定', 'btn-primary', submit)],
    onEnter: submit,
    onKey: (e) => {
      if (/^\d$/.test(e.key)) { press(e.key); return true; }
      if (e.key === 'Backspace') { press('back'); return true; }
      return false;
    },
  });
  render();
  return m.promise.then((r) => (r == null ? null : r));
}

/** 提示訊息（顯示在頂端列，只保留最新一則）。type: 'ok' | 'error' | 'warn' | ''；可附一個動作按鈕（例如「復原」）。 */
export function toast(message, type = '', { action, onAction, ms } = {}) {
  const root = document.getElementById('toast-root');
  const el = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status', title: message }, h('span', {}, message));
  if (action) {
    el.append(h('button', { onclick: () => { onAction?.(); el.remove(); } }, action));
  }
  // 頂端列只顯示最新的一則
  root.replaceChildren(el);
  setTimeout(() => el.remove(), ms ?? (type === 'error' ? 4500 : action ? 5000 : 2200));
}
