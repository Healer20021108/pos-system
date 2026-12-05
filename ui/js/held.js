// 提單對話框：列出掛起的交易，可提出（載入購物車）或刪除。

import { h, money, dollars, todayStr } from './util.js';
import { openModal, btn, confirmDialog } from './ui.js';
import { CHANNELS, label } from './config.js';
import { heldOrders, heldSummary, deleteHeld } from './store.js';

const p2 = (x) => String(x).padStart(2, '0');

/** 掛單時間：今天只顯示時分，其他日期加上月日 */
export function heldTime(iso) {
  const d = new Date(iso);
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return todayStr(d) === todayStr() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 開啟提單清單；回傳選擇提出的掛單 id，取消則回傳 null */
export function openRecallDialog() {
  const list = h('div', { class: 'held-list' });

  function render() {
    const orders = heldOrders();
    if (!orders.length) { m.close(null); return; }
    list.replaceChildren(...orders.map((o) => {
      const s = heldSummary(o);
      const names = o.lines.map((l) => `${l.name}×${l.qty}`);
      const channel = o.channel && o.channel !== CHANNELS[0].code ? label(CHANNELS, o.channel) : '';
      return h('div', { class: 'held-item' },
        h('div', { class: 'held-head' },
          h('b', {}, `掛單 ${o.no}`),
          h('span', { class: 'held-meta' }, [heldTime(o.at), channel, `${o.lines.length} 項 · ${money(s.itemQty)} 件`].filter(Boolean).join(' · ')),
        ),
        h('div', { class: 'held-total' }, dollars(s.total)),
        h('div', { class: 'held-items', title: names.join('、') }, names.join('、')),
        h('div', { class: 'held-actions' },
          btn('刪除', 'btn-sm btn-danger-soft', async () => {
            if (await confirmDialog(`要刪除掛單 ${o.no} 嗎？\n共 ${o.lines.length} 項、${dollars(s.total)}，刪除後無法復原。`, { ok: '刪除掛單', danger: true })) {
              deleteHeld(o.id);
              render();
            }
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
