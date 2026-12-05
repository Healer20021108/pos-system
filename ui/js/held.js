// 掛單／提單對話框：掛單時可設定提醒日期與備註（例如預訂的取貨日），
// 到了當天在頂端列提醒；提單清單可提出、修改提醒或刪除。

import { h, money, dollars, todayStr } from './util.js';
import { openModal, btn, confirmDialog } from './ui.js';
import { CHANNELS, label } from './config.js';
import { shortDate } from './range.js';
import { heldOrders, heldSummary, deleteHeld, updateHeld } from './store.js';

const p2 = (x) => String(x).padStart(2, '0');
const NOTE_MAX = 40;

/** 掛單時間：今天只顯示時分，其他日期加上月日 */
export function heldTime(iso) {
  const d = new Date(iso);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return todayStr(d) === todayStr() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function addDays(d, n) {
  const x = new Date(`${d}T00:00:00`);
  x.setDate(x.getDate() + n);
  return todayStr(x);
}

/** 提醒狀態：null（沒設定）、overdue（已過）、today、future */
export function remindState(o, today = todayStr()) {
  if (!o.remindOn) return null;
  return o.remindOn < today ? 'overdue' : o.remindOn === today ? 'today' : 'future';
}

/** 提醒日期的文字，例如「今天」「明天 12/06（六）」「12/09（二）」 */
export function remindText(d, today = todayStr()) {
  const rel = { [today]: '今天', [addDays(today, 1)]: '明天', [addDays(today, 2)]: '後天' }[d];
  return rel ? `${rel} ${shortDate(d, today)}` : shortDate(d, today);
}

/** 今天到期與已過期的掛單（頂端列提醒用） */
export function dueReminders(today = todayStr()) {
  const orders = heldOrders();
  return {
    today: orders.filter((o) => remindState(o, today) === 'today'),
    overdue: orders.filter((o) => remindState(o, today) === 'overdue'),
  };
}

/** 掛單在提醒中的稱呼：有備註時加上備註 */
export const heldName = (o) => (o.note ? `掛單 ${o.no}（${o.note}）` : `掛單 ${o.no}`);

/**
 * 掛單（或修改掛單提醒）對話框。
 * @returns {Promise<{ remindOn: string|null, note: string } | null>} 取消則為 null
 */
export function openHoldDialog({ summary, initial = {}, title = '掛單', okText = '掛單' } = {}) {
  const today = todayStr();
  const form = { remindOn: initial.remindOn || null };
  const quick = [['不提醒', null], ['今天', today], ['明天', addDays(today, 1)], ['後天', addDays(today, 2)]];
  const seg = h('div', { class: 'seg' });
  const dateInput = h('input', { class: 'input remind-date', type: 'date', min: today, value: form.remindOn || '' });
  const noteInput = h('input', { class: 'input', maxlength: NOTE_MAX, value: initial.note || '', placeholder: '選填，例如：王小姐、下午 3 點取貨' });
  const err = h('div', { class: 'error-text' });

  function render() {
    seg.replaceChildren(...quick.map(([text, d]) => h('button', {
      class: form.remindOn === d ? 'on' : '',
      onclick: () => { form.remindOn = d; dateInput.value = d || ''; err.textContent = ''; render(); },
    }, text)), dateInput);
    dateInput.classList.toggle('on', !!form.remindOn && !quick.some(([, d]) => d === form.remindOn));
  }
  dateInput.addEventListener('change', () => { form.remindOn = dateInput.value || null; err.textContent = ''; render(); });

  function submit() {
    if (form.remindOn && form.remindOn < today) { err.textContent = '提醒日期不能早於今天'; return; }
    m.close({ remindOn: form.remindOn, note: noteInput.value.trim().slice(0, NOTE_MAX) });
  }

  const okBtn = btn(okText, 'btn-primary', submit);
  const m = openModal({
    title,
    body: [
      summary ? h('div', { class: 'hold-summary' }, summary) : null,
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '提醒日期'), seg,
        h('div', { class: 'help' }, '例如客人預訂的取貨日；當天會在畫面最上方提醒，避免忘記準備')),
      h('div', { class: 'field' }, h('label', {}, '備註'), noteInput),
    ],
    actions: [err, btn('取消', '', () => m.close(null)), okBtn],
    onEnter: submit,
  });
  render();
  queueMicrotask(() => okBtn.focus()); // 不自動聚焦輸入框，避免觸控螢幕跳出鍵盤
  return m.promise.then((r) => r ?? null);
}

/** 開啟提單清單；回傳選擇提出的掛單 id，取消則回傳 null */
export function openRecallDialog() {
  const list = h('div', { class: 'held-list' });

  function render() {
    const orders = heldOrders();
    if (!orders.length) { m.close(null); return; }
    const today = todayStr();
    list.replaceChildren(...orders.map((o) => {
      const s = heldSummary(o);
      const names = o.lines.map((l) => `${l.name}×${l.qty}`);
      const channel = o.channel && o.channel !== CHANNELS[0].code ? label(CHANNELS, o.channel) : '';
      const rs = remindState(o, today);
      return h('div', { class: `held-item ${rs === 'today' || rs === 'overdue' ? `due-${rs}` : ''}` },
        h('div', { class: 'held-head' },
          h('b', {}, `掛單 ${o.no}`),
          rs ? h('span', { class: `remind-tag ${rs}` }, rs === 'overdue' ? `已過提醒日 ${shortDate(o.remindOn, today)}` : `提醒 ${remindText(o.remindOn, today)}`) : null,
          h('span', { class: 'held-meta' }, [heldTime(o.at), channel, `${o.lines.length} 項 · ${money(s.itemQty)} 件`].filter(Boolean).join(' · ')),
        ),
        h('div', { class: 'held-total' }, dollars(s.total)),
        h('div', { class: 'held-items', title: names.join('、') },
          o.note ? h('span', { class: 'held-note' }, o.note) : null, names.join('、')),
        h('div', { class: 'held-actions' },
          btn('刪除', 'btn-sm btn-danger-soft', async () => {
            if (await confirmDialog(`要刪除掛單 ${o.no} 嗎？\n共 ${o.lines.length} 項、${dollars(s.total)}，刪除後無法復原。`, { ok: '刪除掛單', danger: true })) {
              deleteHeld(o.id);
              render();
            }
          }),
          btn('提醒', 'btn-sm', async () => {
            const r = await openHoldDialog({ initial: o, title: `修改提醒 — 掛單 ${o.no}`, okText: '儲存' });
            if (r) { updateHeld(o.id, r); render(); }
          }),
          btn('提出', 'btn-sm btn-primary', () => m.close(o.id)),
        ),
      );
    }));
  }

  const m = openModal({
    title: '提單',
    size: 'lg',
    body: [h('div', { class: 'help', style: { marginBottom: '10px' } }, '選擇要繼續結帳的掛單；金額以目前的價格與盒裝規則計算。'), list],
    actions: [btn('返回', '', () => m.close(null))],
  });
  render();
  return m.promise.then((id) => id ?? null);
}
