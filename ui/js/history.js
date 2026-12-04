// 交易查詢：依日期瀏覽、搜尋、查看明細、修改、刪除／還原、異動紀錄，以及日報表。

import { h, money, minus, dollars, todayStr, shiftDate, weekday, componentsText } from './util.js';
import { openModal, btn, reasonDialog, confirmDialog, toast } from './ui.js';
import { api } from './api.js';
import { CHANNELS, PAYMENTS, VOID_REASONS, label } from './config.js';
import { boxLabel, boxKeyLabel } from './boxes.js';
import { icon } from './icons.js';

const ACTION_TEXT = { create: '建立', update: '修改', void: '刪除', restore: '還原' };

const itemsText = (t) => t.lines.map((l) => `${l.name}×${l.qty}`).join('、');
const timeOf = (s) => s.slice(11, 16);

/**
 * @param opts.onEdit(t) 按下「修改」時呼叫；回傳 true 代表已載入購物車，查詢視窗會關閉
 * @param opts.tab 'list' | 'report'
 */
export function openHistory({ onEdit, tab = 'list' } = {}) {
  const ui = {
    tab,
    date: todayStr(),
    includeVoided: true,
    search: '',
    txns: [],
    summary: null,
    selectedId: null,
    audit: [],
  };

  const root = h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } });
  const dateInput = h('input', { class: 'input', type: 'date', value: ui.date, max: todayStr() });
  dateInput.addEventListener('change', () => { if (dateInput.value) setDate(dateInput.value); });
  const searchInput = h('input', { class: 'input', placeholder: '搜尋序號／品名／單號', style: { width: '220px' } });
  searchInput.addEventListener('input', () => { ui.search = searchInput.value.trim(); renderMain(); });
  const voidToggle = h('input', { type: 'checkbox', checked: ui.includeVoided });
  voidToggle.addEventListener('change', () => { ui.includeVoided = voidToggle.checked; renderMain(); });

  const tabsEl = h('div', { class: 'tabs' });
  const statsEl = h('div', { class: 'stat-row' });
  const mainEl = h('div', { style: { flex: 1, minHeight: 0 } });

  root.append(
    h('div', { class: 'hist-toolbar' },
      tabsEl,
      h('div', { class: 'date-box' },
        btn(icon('chevronLeft', 18), 'btn-sm btn-icon', () => setDate(shiftDate(ui.date, -1)), { title: '前一天', 'aria-label': '前一天' }),
        dateInput,
        btn(icon('chevronRight', 18), 'btn-sm btn-icon', () => setDate(shiftDate(ui.date, 1)), { title: '後一天', 'aria-label': '後一天' }),
        btn('今天', 'btn-sm', () => setDate(todayStr())),
      ),
      h('label', { class: 'toggle', id: 'void-toggle' }, voidToggle, '顯示已刪除'),
      searchInput,
    ),
    statsEl,
    mainEl,
  );

  function setDate(d) {
    if (d > todayStr()) { toast('不能選擇未來的日期', 'warn'); return; }
    ui.date = d;
    dateInput.value = d;
    ui.selectedId = null;
    load();
  }

  async function load() {
    try {
      const [txns, summary] = await Promise.all([
        api.listTransactions(ui.date, true),
        api.dailySummary(ui.date),
      ]);
      ui.txns = txns;
      ui.summary = summary;
      if (ui.selectedId && !txns.some((t) => t.id === ui.selectedId)) ui.selectedId = null;
      if (ui.selectedId) ui.audit = await api.auditLog(ui.selectedId);
      render();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function selectTxn(id) {
    ui.selectedId = id;
    try { ui.audit = await api.auditLog(id); } catch { ui.audit = []; }
    renderMain();
  }

  function render() {
    tabsEl.replaceChildren(
      h('button', { class: ui.tab === 'list' ? 'on' : '', onclick: () => { ui.tab = 'list'; render(); } }, '交易明細'),
      h('button', { class: ui.tab === 'report' ? 'on' : '', onclick: () => { ui.tab = 'report'; render(); } }, '日報表'),
    );
    root.querySelector('#void-toggle').hidden = ui.tab !== 'list';
    searchInput.hidden = ui.tab !== 'list';
    const s = ui.summary;
    statsEl.replaceChildren(
      stat(`${ui.date}（${weekday(ui.date)}）交易筆數`, money(s.txnCount)),
      stat('銷售件數', money(s.itemQty)),
      stat('折扣／招待', minus(s.discountTotal)),
      stat('已刪除筆數', money(s.voidedCount)),
      stat('銷售金額', dollars(s.total), true),
    );
    renderMain();
  }

  function renderMain() {
    if (ui.tab === 'report') { mainEl.replaceChildren(renderReport(ui.summary)); return; }
    const q = ui.search.toLowerCase();
    const list = ui.txns.filter((t) =>
      (ui.includeVoided || t.status === 'completed') &&
      (!q || t.txnNo.toLowerCase().includes(q) || t.refNo.toLowerCase().includes(q) ||
        t.lines.some((l) => l.name.toLowerCase().includes(q))));

    const rows = list.map((t) => {
      const items = itemsText(t);
      return h('tr', {
      class: [t.id === ui.selectedId ? 'selected' : '', t.status === 'voided' ? 'voided' : ''].join(' '),
      onclick: () => selectTxn(t.id),
    },
      h('td', {}, t.txnNo.slice(-4), h('span', { class: 'items-sum' }, timeOf(t.createdAt))),
      h('td', {}, items.length > 40 ? `${items.slice(0, 40)}…` : items,
        h('span', { class: 'items-sum' }, `${label(CHANNELS, t.channel)}・${label(PAYMENTS, t.payment)}`)),
      h('td', { class: 'num' }, money(t.itemQty)),
      h('td', { class: 'num' }, dollars(t.total)),
      h('td', { class: 'keep' },
        t.status === 'voided' ? h('span', { class: 'badge badge-disc' }, '已刪除') : null,
        t.editCount > 0 ? h('span', { class: 'badge badge-warn' }, `已修改${t.editCount}次`) : null),
    );
    });

    const listEl = h('div', { class: 'hist-list' },
      h('table', { class: 'list-table' },
        h('thead', {}, h('tr', {}, h('th', {}, '序號'), h('th', {}, '品項'), h('th', { class: 'num' }, '件數'), h('th', { class: 'num' }, '金額'), h('th', {}, '狀態'))),
        h('tbody', {}, rows)),
      list.length ? null : h('div', { class: 'placeholder' }, ui.txns.length ? '沒有符合條件的交易' : '這一天沒有交易'),
    );
    const t = ui.txns.find((x) => x.id === ui.selectedId);
    mainEl.replaceChildren(h('div', { class: 'hist' }, listEl, renderDetail(t)));
  }

  function renderDetail(t) {
    if (!t) return h('div', { class: 'hist-detail' }, h('div', { class: 'placeholder' }, '點選左側交易查看明細'));
    const voided = t.status === 'voided';
    return h('div', { class: 'hist-detail' },
      h('div', { class: 'detail-body' },
        h('div', { class: 'detail-head' },
          h('div', { class: 'detail-no' }, t.txnNo),
          h('div', { class: 'muted' }, t.createdAt),
        ),
        voided ? h('div', { class: 'voided-box' }, `此交易已刪除（原因：${t.voidReason}），不計入日報表`) : null,
        h('div', { class: 'kv' },
          h('span', {}, '銷售方式'), h('div', {}, label(CHANNELS, t.channel)),
          h('span', {}, '付款方式'), h('div', {}, label(PAYMENTS, t.payment)),
          h('span', {}, '收銀員'), h('div', {}, `${t.cashier}（機號 ${t.posNo}）`),
          t.refNo ? [h('span', {}, '百貨單號'), h('div', {}, t.refNo)] : null,
          t.note ? [h('span', {}, '備註'), h('div', {}, t.note)] : null,
        ),
        linesTable(t),
        boxesTable(t),
        h('div', { class: 'detail-total' },
          h('span', {}, `原價 ${money(t.subtotal)}`),
          t.discountTotal ? h('span', { style: { color: 'var(--danger)' } }, `折扣 -${money(t.discountTotal)}`) : null,
          t.boxDiscount ? h('span', { class: 'muted' }, `（含盒裝優惠 ${money(t.boxDiscount)}）`) : null,
          t.orderDiscount ? h('span', { class: 'muted' }, `（含整筆折扣 ${money(t.orderDiscount)}）`) : null,
          h('span', {}, '應收 ', h('b', {}, dollars(t.total))),
        ),
        h('div', { class: 'audit' },
          h('h4', {}, '異動紀錄'),
          ui.audit.map((a) => h('div', { class: 'audit-item' },
            h('span', { class: 'when' }, a.at),
            h('b', {}, ACTION_TEXT[a.action] || a.action),
            `　${a.cashier}`,
            a.reason ? `　原因：${a.reason}` : '',
            a.action === 'update' && a.before
              ? h('div', { class: 'audit-before' }, `修改前：${itemsText(a.before)}　應收 ${dollars(a.before.total)}・${label(PAYMENTS, a.before.payment)}`)
              : null,
          )),
        ),
      ),
      h('div', { class: 'detail-foot' },
        voided
          ? btn('還原交易', 'btn-blue', () => restore(t))
          : [btn('修改', 'btn-primary', () => edit(t)), btn('刪除交易', 'btn-danger-soft', () => voidTxn(t))],
      ),
    );
  }

  async function edit(t) {
    const ok = await onEdit?.(t);
    if (ok) m.close(true);
  }

  async function voidTxn(t) {
    const reason = await reasonDialog({
      title: `刪除交易 ${t.txnNo}`,
      message: `確定要刪除這筆 ${dollars(t.total)} 的交易嗎？\n刪除後不計入日報表，但會保留紀錄，必要時可以還原。`,
      reasons: VOID_REASONS,
      okText: '確認刪除',
      danger: true,
    });
    if (!reason) return;
    try {
      await api.voidTransaction(t.id, reason);
      toast(`交易 ${t.txnNo} 已刪除`, 'ok');
      await load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function restore(t) {
    if (!(await confirmDialog(`要還原交易 ${t.txnNo}（${dollars(t.total)}）嗎？\n還原後會重新計入日報表。`, { ok: '還原' }))) return;
    try {
      await api.restoreTransaction(t.id);
      toast(`交易 ${t.txnNo} 已還原`, 'ok');
      await load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  const m = openModal({ title: '交易查詢', size: 'full', body: root });
  load();
  return m.promise;
}

function stat(name, value, hl = false) {
  return h('div', { class: `stat ${hl ? 'hl' : ''}` }, h('span', {}, name), h('b', {}, value));
}

function linesTable(t) {
  return h('table', { class: 'detail-lines' },
    h('thead', {}, h('tr', {}, h('th', {}, '品名'), h('th', { class: 'num' }, '數量'), h('th', { class: 'num' }, '單價'), h('th', { class: 'num' }, '折扣'), h('th', { class: 'num' }, '小計'))),
    h('tbody', {}, t.lines.map((l) => h('tr', {},
      h('td', {}, l.name,
        l.isComp ? h('span', { class: 'badge badge-comp' }, '招待') : null,
        l.components.length ? h('span', { class: 'items-sum' }, componentsText(l.components)) : null),
      h('td', { class: 'num' }, l.qty),
      h('td', { class: 'num' }, money(l.unitPrice)),
      h('td', { class: 'num', style: { color: 'var(--danger)' } }, l.discount ? `-${money(l.discount)}` : ''),
      h('td', { class: 'num' }, money(l.lineTotal)),
    ))),
  );
}

function boxesTable(t) {
  if (!t.boxes?.length) return null;
  return h('table', { class: 'detail-lines' },
    h('thead', {}, h('tr', {},
      h('th', {}, t.packing?.mode === 'manual' ? '盒裝（指定盒數）' : '盒裝（自動最優惠）'),
      h('th', { class: 'num' }, '盒價'), h('th', { class: 'num' }, '優惠'))),
    h('tbody', {}, t.boxes.map((b) => h('tr', {},
      h('td', {}, boxLabel(b), h('span', { class: 'items-sum' }, componentsText(b.items))),
      h('td', { class: 'num' }, money(b.price)),
      h('td', { class: 'num', style: { color: 'var(--danger)' } }, b.discount ? `-${money(b.discount)}` : ''),
    ))),
  );
}

function renderReport(s) {
  const bucketTable = (rows, list) => h('table', { class: 'detail-lines' },
    h('thead', {}, h('tr', {}, h('th', {}, '項目'), h('th', { class: 'num' }, '筆數'), h('th', { class: 'num' }, '金額'))),
    h('tbody', {}, rows.length ? rows.map((b) => h('tr', {},
      h('td', {}, label(list, b.key)), h('td', { class: 'num' }, b.count), h('td', { class: 'num' }, dollars(b.amount)),
    )) : h('tr', {}, h('td', { colspan: 3, class: 'muted' }, '無資料'))),
  );
  return h('div', { class: 'report' },
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      h('div', { class: 'report-card' }, h('h4', {}, '依銷售方式'), bucketTable(s.byChannel, CHANNELS)),
      h('div', { class: 'report-card' }, h('h4', {}, '依付款方式'), bucketTable(s.byPayment, PAYMENTS))),
    h('div', { class: 'report-card' },
      h('h4', {}, `盒裝使用（盒裝優惠共 ${dollars(s.boxDiscount)}）`),
      h('table', { class: 'detail-lines' },
        h('thead', {}, h('tr', {}, h('th', {}, '盒型'), h('th', { class: 'num' }, '盒數'), h('th', { class: 'num' }, '優惠金額'))),
        h('tbody', {}, s.boxUsage.length ? s.boxUsage.map((b) => h('tr', {},
          h('td', {}, boxKeyLabel(b.key)), h('td', { class: 'num' }, b.count), h('td', { class: 'num' }, dollars(b.amount)),
        )) : h('tr', {}, h('td', { colspan: 3, class: 'muted' }, '無資料'))),
      ),
      h('div', { class: 'help', style: { marginTop: '8px' } }, '三入盒的盒費記在「包材 → 三入盒」品項中')),
    h('div', { class: 'report-card' },
      h('h4', {}, `商品銷售排行（招待共 ${s.compQty} 件）`),
      h('table', { class: 'detail-lines' },
        h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, '品名'), h('th', { class: 'num' }, '數量'), h('th', { class: 'num' }, '招待'), h('th', { class: 'num' }, '金額'))),
        h('tbody', {}, s.products.length ? s.products.map((p, i) => h('tr', {},
          h('td', { class: 'muted' }, i + 1), h('td', {}, p.name), h('td', { class: 'num' }, p.qty),
          h('td', { class: 'num' }, p.compQty || ''), h('td', { class: 'num' }, dollars(p.amount)),
        )) : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, '無資料'))),
      ),
    ),
  );
}
