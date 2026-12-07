// 交易查詢：依日期或日期區間瀏覽、搜尋與篩選（品項／付款方式／銷售方式）、查看明細、修改、刪除／還原、異動紀錄，以及報表。

import { h, money, minus, dollars, todayStr, weekday, componentsText } from './util.js';
import { openModal, btn, reasonDialog, confirmDialog, toast } from './ui.js';
import { api } from './api.js';
import { CHANNELS, PAYMENTS, VOID_REASONS, label, paymentText } from './config.js';
import { boxLabel, boxKeyLabel } from './boxes.js';
import { icon } from './icons.js';
import { state } from './store.js';
import { presets, presetLabel, shiftRange, rangeError, rangeText, dayCount, shortDate } from './range.js';

const ACTION_TEXT = { create: '建立', update: '修改', void: '刪除', restore: '還原' };
/** 交易明細每頁筆數：篩選與搜尋在資料庫完成，畫面一次只載入一頁 */
const PAGE_SIZE = 100;

const itemsText = (t) => t.lines.map((l) => `${l.name}×${l.qty}`).join('、');
const timeOf = (s) => s.slice(11, 16);

/**
 * @param opts.onEdit(t) 按下「修改」時呼叫；回傳 true 代表已載入購物車，查詢視窗會關閉
 * @param opts.tab 'list' | 'report'
 */
export function openHistory({ onEdit, tab = 'list' } = {}) {
  const ui = {
    tab,
    from: todayStr(), // 查詢區間（含起訖日）；單日時 from = to
    to: todayStr(),
    draft: null, // 自訂區間編輯中的 { from, to, error }
    includeVoided: true,
    search: '',
    page: { items: [], totalCount: 0, amount: 0, hitQty: 0 }, // 目前這一頁（只含這一頁的交易）
    offset: 0, // 目前頁的第一筆（0 起算）
    facets: null, // 查詢期間的品項售出數量、各付款／銷售方式筆數（篩選選單用）
    listSeq: 0, // 只採用最新一次查詢的結果
    exporting: null, // 匯出中：{ started, timer }
    summary: null,
    selectedId: null,
    audit: [],
    popover: null, // 目前展開的選單：'dates' | 'products' | 'payments' | 'channels'
    popCat: null, // 品項篩選目前顯示的分類
  };
  // 篩選條件（多選）：同一類為「任一符合」，不同類之間為「同時符合」；換日期區間時保留
  const F = { products: new Set(), payments: new Set(), channels: new Set() };

  const root = h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, position: 'relative' } });
  const busyEl = h('div', { class: 'busy-overlay', hidden: true });
  const searchInput = h('input', { class: 'input', type: 'search', placeholder: '搜尋序號／品名／單號／備註' });
  let searchTimer = 0;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { ui.search = searchInput.value.trim(); ui.offset = 0; reloadList(); }, 250);
  });
  const searchBox = h('label', { class: 'search-box' }, icon('search', 18), searchInput);
  const voidToggle = h('input', { type: 'checkbox', checked: ui.includeVoided });
  voidToggle.addEventListener('change', () => { ui.includeVoided = voidToggle.checked; ui.offset = 0; reloadList(); });
  const voidLabel = h('label', { class: 'toggle', id: 'void-toggle' }, voidToggle, '顯示已刪除');
  const exportBtn = h('button', {
    class: 'btn btn-sm export-btn', id: 'export-btn', onclick: exportExcel,
    title: '匯出目前日期區間的報表、交易明細與品項明細',
  }, icon('download', 18), '匯出 Excel');

  const tabsEl = h('div', { class: 'tabs' });
  const dateBox = h('div', { class: 'date-box' });
  const statsEl = h('div', { class: 'stat-row' });
  const mainEl = h('div', { style: { flex: 1, minHeight: 0 } });

  root.append(
    h('div', { class: 'hist-toolbar' },
      tabsEl,
      dateBox,
      voidLabel,
      searchBox,
      exportBtn,
    ),
    statsEl,
    mainEl,
    busyEl,
  );

  function setRange(from, to) {
    const err = rangeError(from, to);
    if (err) { toast(err, 'warn'); return; }
    ui.from = from;
    ui.to = to;
    ui.popover = null;
    ui.draft = null;
    ui.selectedId = null;
    ui.offset = 0;
    load();
  }

  async function load() {
    try {
      const [summary] = await Promise.all([api.rangeSummary(ui.from, ui.to), fetchList(true)]);
      ui.summary = summary;
      render();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  /** 目前的查詢條件 */
  const query = (withFacets) => ({
    from: ui.from, to: ui.to, includeVoided: ui.includeVoided, search: ui.search,
    products: [...F.products], payments: [...F.payments], channels: [...F.channels],
    offset: ui.offset, limit: PAGE_SIZE, withFacets,
  });

  /** 讀取目前這一頁；回傳 false 表示已有更新的查詢（結果不採用） */
  async function fetchList(withFacets) {
    const seq = ++ui.listSeq;
    const page = await api.queryTransactions(query(withFacets));
    if (seq !== ui.listSeq) return false;
    // 刪除或篩選後頁數變少：退回最後一頁
    if (!page.items.length && ui.offset > 0 && page.totalCount > 0) {
      ui.offset = Math.floor((page.totalCount - 1) / PAGE_SIZE) * PAGE_SIZE;
      return fetchList(withFacets);
    }
    ui.page = page;
    if (page.facets) ui.facets = page.facets;
    if (ui.selectedId && !page.items.some((t) => t.id === ui.selectedId)) ui.selectedId = null;
    if (ui.selectedId) ui.audit = await api.auditLog(ui.selectedId);
    return true;
  }

  /** 篩選、搜尋或換頁後重新讀取清單（日期區間與統計不變） */
  async function reloadList() {
    try {
      if (await fetchList(false)) renderMain();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // 匯出 Excel：先選存檔位置（取消時不顯示訊息），再產生檔案；資料多時需要數秒，期間顯示「匯出中」
  async function exportExcel() {
    if (exportBtn.disabled) return;
    exportBtn.disabled = true;
    try {
      const target = await api.pickExportPath(ui.from, ui.to);
      if (!target) return;
      setExporting(true);
      const names = (list) => Object.fromEntries(list.map((x) => [x.code, x.label]));
      const path = await api.exportReport(ui.from, ui.to, { channels: names(CHANNELS), payments: names(PAYMENTS) });
      toast(`已匯出：${path}`, 'ok', { ms: 6000 });
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setExporting(false);
      exportBtn.disabled = false;
    }
  }

  function setExporting(on) {
    clearInterval(ui.exporting?.timer);
    ui.exporting = null;
    exportBtn.classList.toggle('busy', on);
    exportBtn.replaceChildren(...(on ? [h('span', { class: 'spinner spinner-sm' }), '匯出中…'] : [icon('download', 18), '匯出 Excel']));
    busyEl.hidden = !on;
    if (!on) return;
    const days = dayCount(ui.from, ui.to);
    const text = h('div', { class: 'busy-sub' });
    const started = Date.now();
    const tick = () => {
      const sec = Math.floor((Date.now() - started) / 1000);
      text.textContent = `${days > 1 ? `共 ${days} 天的資料，` : ''}資料較多時需要數秒，請稍候${sec ? `（已 ${sec} 秒）` : ''}`;
    };
    tick();
    ui.exporting = { timer: setInterval(tick, 1000) };
    busyEl.replaceChildren(h('div', { class: 'busy-card', role: 'status', 'aria-live': 'polite' },
      h('span', { class: 'spinner' }), h('div', {}, h('div', { class: 'busy-title' }, '正在匯出 Excel…'), text)));
  }

  async function selectTxn(id) {
    ui.selectedId = id;
    try { ui.audit = await api.auditLog(id); } catch { ui.audit = []; }
    renderMain();
  }

  function render() {
    tabsEl.replaceChildren(
      h('button', { class: ui.tab === 'list' ? 'on' : '', onclick: () => { ui.tab = 'list'; render(); } }, '交易明細'),
      h('button', { class: ui.tab === 'report' ? 'on' : '', onclick: () => { ui.tab = 'report'; render(); } }, '報表'),
    );
    renderDateBox();
    searchBox.hidden = ui.tab !== 'list';
    voidLabel.hidden = ui.tab !== 'list';
    exportBtn.hidden = ui.tab !== 'report';
    if (ui.tab !== 'list' && ui.popover !== 'dates') ui.popover = null;
    const s = ui.summary;
    statsEl.replaceChildren(
      stat(ui.from === ui.to ? '交易筆數' : `交易筆數（${dayCount(ui.from, ui.to)} 天）`, money(s.txnCount)),
      stat('銷售件數', money(s.itemQty)),
      stat('折扣／招待', minus(s.discountTotal)),
      stat('已刪除筆數', money(s.voidedCount)),
      stat('銷售金額', dollars(s.total), true),
    );
    renderMain();
  }

  // ───── 日期區間 ─────
  function closePopover() { ui.popover = null; ui.draft = null; renderDateBox(); renderMain(); }

  function renderDateBox() {
    const today = todayStr();
    const prev = shiftRange(ui, -1, today);
    const next = shiftRange(ui, 1, today);
    const preset = presetLabel(ui.from, ui.to, today);
    const open = ui.popover === 'dates';
    const unit = ui.from === ui.to ? '天' : '段';
    dateBox.classList.toggle('open', open);
    dateBox.replaceChildren(...[
      open ? h('div', { class: 'pop-backdrop', onclick: closePopover }) : null,
      btn(icon('chevronLeft', 18), 'btn-sm btn-icon', () => prev && setRange(prev.from, prev.to),
        { title: `前一${unit}`, 'aria-label': `前一${unit}`, disabled: !prev }),
      h('div', { class: 'filter-wrap' },
        h('button', {
          class: `range-btn ${open ? 'open' : ''}`, id: 'range-btn',
          onclick: () => {
            ui.popover = open ? null : 'dates';
            ui.draft = open ? null : { from: ui.from, to: ui.to, error: '' };
            renderDateBox(); renderMain();
          },
        },
          icon('calendar', 18),
          preset ? h('b', {}, preset) : null,
          h('span', {}, rangeText(ui.from, ui.to, today)),
          icon('chevronDown', 16)),
        open ? datePopover(today) : null),
      btn(icon('chevronRight', 18), 'btn-sm btn-icon', () => next && setRange(next.from, next.to),
        { title: `後一${unit}`, 'aria-label': `後一${unit}`, disabled: !next }),
    ].filter(Boolean));
  }

  function datePopover(today) {
    const d = ui.draft;
    const input = (key) => {
      const el = h('input', { class: 'input', type: 'date', value: d[key], max: today, 'data-range': key });
      el.addEventListener('change', () => { d[key] = el.value; d.error = ''; renderDateBox(); });
      return el;
    };
    const apply = () => {
      const err = rangeError(d.from, d.to, today);
      if (err) { d.error = err; renderDateBox(); return; }
      setRange(d.from, d.to);
    };
    return h('div', { class: 'popover popover-dates' },
      h('div', { class: 'chips' }, presets(today).map((p) => h('button', {
        class: `chip chip-center ${p.from === ui.from && p.to === ui.to ? 'on' : ''}`,
        onclick: () => setRange(p.from, p.to),
      }, p.label))),
      h('div', { class: 'range-custom' },
        h('label', {}, h('span', {}, '開始日期'), input('from')),
        h('span', { class: 'range-sep' }, '～'),
        h('label', {}, h('span', {}, '結束日期'), input('to'))),
      h('div', { class: 'pop-foot' },
        d.error ? h('span', { class: 'error-text' }, d.error)
          : h('span', {}, d.from && d.to && d.from <= d.to ? `共 ${dayCount(d.from, d.to)} 天（最多一年）` : ''),
        h('div', { class: 'spacer' }),
        btn('套用', 'btn-primary btn-sm', apply)));
  }

  function renderMain() {
    if (ui.tab === 'report') { mainEl.replaceChildren(renderReport(ui.summary)); return; }
    const list = ui.page.items;
    const narrowed = filtering() || ui.search;

    const rows = list.map((t) => h('tr', {
      class: [t.id === ui.selectedId ? 'selected' : '', t.status === 'voided' ? 'voided' : ''].join(' '),
      onclick: () => selectTxn(t.id),
    },
      h('td', {}, t.txnNo.slice(-4), h('span', { class: 'items-sum' },
        ui.from === ui.to ? timeOf(t.createdAt) : `${t.businessDate.slice(5).replace('-', '/')} ${timeOf(t.createdAt)}`)),
      h('td', {}, itemsCell(t),
        h('span', { class: 'items-sum' }, `${label(CHANNELS, t.channel)}・${paymentText(t, { amounts: false })}`)),
      h('td', { class: 'num' }, money(t.itemQty)),
      h('td', { class: 'num' }, dollars(t.total)),
      h('td', { class: 'keep' },
        t.status === 'voided' ? h('span', { class: 'badge badge-disc' }, '已刪除') : null,
        t.editCount > 0 ? h('span', { class: 'badge badge-warn' }, `已修改${t.editCount}次`) : null),
    ));

    const listEl = h('div', { class: 'hist-list' },
      h('table', { class: 'list-table' },
        h('thead', {}, h('tr', {}, h('th', {}, '序號'), h('th', {}, '品項'), h('th', { class: 'num' }, '件數'), h('th', { class: 'num' }, '金額'), h('th', {}, '狀態'))),
        h('tbody', {}, rows)),
      list.length ? null : h('div', { class: 'placeholder' },
        narrowed ? '沒有符合條件的交易' : ui.from === ui.to ? '這一天沒有交易' : '這段期間沒有交易'),
    );
    // 被篩選掉的交易不顯示明細，避免看到的明細不在左側清單中
    const t = list.find((x) => x.id === ui.selectedId);
    mainEl.replaceChildren(h('div', { class: 'hist' },
      h('div', { class: 'hist-left' }, filterBar(), resultLine(), listEl, pager()),
      renderDetail(t)));
  }

  // ───── 篩選 ─────
  const filtering = () => F.products.size + F.payments.size + F.channels.size > 0;
  /** 明細是否含所選品項（組合商品的內容也算） */
  const hitLine = (l) => F.products.has(l.productId) || l.components.some((c) => F.products.has(c.productId));
  /** 明細中所選品項的數量 */
  const hitQty = (l) => (F.products.has(l.productId) ? l.qty : 0) +
    l.components.reduce((s, c) => s + (F.products.has(c.productId) ? c.qty * l.qty : 0), 0);

  /** 品項欄：篩選品項時，符合的品項排在前面並標示 */
  function itemsCell(t) {
    const lines = F.products.size ? [...t.lines].sort((a, b) => hitLine(b) - hitLine(a)) : t.lines;
    const parts = [];
    lines.forEach((l, i) => {
      if (i) parts.push('、');
      const txt = `${l.name}×${l.qty}`;
      parts.push(F.products.size && hitLine(l) ? h('mark', { class: 'hit' }, txt) : txt);
    });
    return h('span', { class: 'items-text' }, parts);
  }

  function resultLine() {
    const { totalCount, amount, hitQty } = ui.page;
    const narrowed = filtering() || ui.search;
    const parts = [
      narrowed ? `符合 ${money(totalCount)} 筆` : `共 ${money(totalCount)} 筆`,
      `金額 ${dollars(amount)}`,
      F.products.size ? `所選品項共 ${money(hitQty)} 個` : null,
    ].filter(Boolean);
    return h('div', { class: 'hist-result' },
      h('span', {}, parts.join('　·　')),
      narrowed ? h('button', { class: 'link', id: 'clear-filters', onclick: clearFilters }, '清除篩選') : null);
  }

  /** 分頁：超過一頁時顯示在清單下方 */
  function pager() {
    const total = ui.page.totalCount;
    if (total <= PAGE_SIZE) return null;
    const pages = Math.ceil(total / PAGE_SIZE);
    const cur = Math.floor(ui.offset / PAGE_SIZE) + 1;
    const go = (p) => { ui.offset = (Math.min(Math.max(p, 1), pages) - 1) * PAGE_SIZE; ui.selectedId = null; reloadList(); };
    const first = ui.offset + 1;
    const last = Math.min(ui.offset + PAGE_SIZE, total);
    return h('div', { class: 'pager', id: 'pager' },
      btn(icon('chevronsLeft', 18), 'btn-sm btn-icon', () => go(1), { title: '第一頁', 'aria-label': '第一頁', disabled: cur === 1 }),
      btn([icon('chevronLeft', 18), '上一頁'], 'btn-sm', () => go(cur - 1), { disabled: cur === 1 }),
      h('span', { class: 'pager-text' }, h('b', {}, `第 ${cur} / ${pages} 頁`), h('small', {}, `${money(first)}–${money(last)} 筆`)),
      btn(['下一頁', icon('chevronRight', 18)], 'btn-sm', () => go(cur + 1), { disabled: cur === pages }),
      btn(icon('chevronsRight', 18), 'btn-sm btn-icon', () => go(pages), { title: '最後一頁', 'aria-label': '最後一頁', disabled: cur === pages }));
  }

  function clearFilters() {
    F.products.clear(); F.payments.clear(); F.channels.clear();
    ui.search = ''; searchInput.value = '';
    ui.popover = null;
    ui.offset = 0;
    reloadList();
  }

  function toggle(set, key) {
    if (set.has(key)) set.delete(key); else set.add(key);
    ui.offset = 0;
    reloadList();
  }

  /** 查詢期間各品項的售出數量（不含已刪除的交易；由資料庫統計） */
  const soldQty = () => new Map((ui.facets?.products || []).map((p) => [p.productId, p.qty]));

  /** 品項選項：依分類分組；停用的商品只在查詢期間有賣出或已選取時列出 */
  function productGroups(sold) {
    const { categories, products } = state.catalog;
    const known = new Set(products.map((p) => p.id));
    const groups = categories.map((c) => ({
      key: `c${c.id}`, name: c.name,
      items: products.filter((p) => p.categoryId === c.id && (p.active || sold.has(p.id) || F.products.has(p.id)))
        .map((p) => ({ id: p.id, name: p.name })),
    }));
    // 已從商品設定中刪除、但交易中仍有的品項
    const gone = new Map();
    for (const p of ui.facets?.products || []) if (!known.has(p.productId)) gone.set(p.productId, p.name);
    groups.push({ key: 'gone', name: '其他', items: [...gone].map(([id, name]) => ({ id, name })) });
    return groups.filter((g) => g.items.length);
  }

  /** 查詢期間各付款／銷售方式的筆數（不含已刪除的交易） */
  const countBy = (key) => new Map((ui.facets?.[key === 'payment' ? 'payments' : 'channels'] || []).map((c) => [c.code, c.count]));

  function filterBar() {
    const sold = soldQty();
    const groups = productGroups(sold);
    const productName = (id) => groups.flatMap((g) => g.items).find((p) => p.id === id)?.name ?? '';
    const fbtn = (key, title, set, nameOf) => {
      const n = set.size;
      const text = n === 0 ? title : n === 1 ? `${title}：${nameOf([...set][0])}` : `${title}（${n}）`;
      return h('button', {
        class: ['filter-btn', n ? 'on' : '', ui.popover === key ? 'open' : ''].join(' '),
        'data-filter': key,
        onclick: () => { ui.popover = ui.popover === key ? null : key; renderMain(); },
      }, h('span', {}, text), icon('chevronDown', 16));
    };
    const wrap = (key, button, pop) => h('div', { class: 'filter-wrap' }, button, ui.popover === key ? pop() : null);

    return h('div', { class: 'filter-bar' },
      ui.popover ? h('div', { class: 'pop-backdrop', onclick: closePopover }) : null,
      icon('filter', 18),
      wrap('products', fbtn('products', '品項', F.products, productName), () => productPopover(groups, sold)),
      wrap('payments', fbtn('payments', '付款方式', F.payments, (c) => label(PAYMENTS, c)),
        () => optionPopover(PAYMENTS, F.payments, countBy('payment'))),
      wrap('channels', fbtn('channels', '銷售方式', F.channels, (c) => label(CHANNELS, c)),
        () => {
          // 不再使用的銷售方式（例如內用）只在期間內有交易時列出
          const counts = countBy('channel');
          return optionPopover(CHANNELS.filter((c) => !c.retired || counts.get(c.code)), F.channels, counts);
        }),
    );
  }

  const chip = (text, count, on, onclick, unit = '') => h('button', {
    class: ['chip', on ? 'on' : '', count ? '' : 'zero'].join(' '), onclick, 'aria-pressed': on ? 'true' : 'false',
  }, h('span', {}, text), h('small', {}, `${money(count)}${unit}`));

  const popFoot = (set, unit) => h('div', { class: 'pop-foot' },
    h('span', {}, set.size ? `已選 ${set.size} ${unit}` : '可複選；未選＝全部'),
    set.size ? h('button', { class: 'link', onclick: () => { set.clear(); ui.offset = 0; reloadList(); } }, '清除') : null,
    h('div', { class: 'spacer' }),
    btn('完成', 'btn-primary btn-sm', closePopover));

  function productPopover(groups, sold) {
    if (!groups.length) return h('div', { class: 'popover' }, h('div', { class: 'pop-empty' }, '尚未建立商品'));
    if (!groups.some((g) => g.key === ui.popCat)) ui.popCat = groups[0].key;
    const g = groups.find((x) => x.key === ui.popCat);
    return h('div', { class: 'popover popover-wide' },
      h('div', { class: 'pop-tabs' }, groups.map((x) => h('button', {
        class: x.key === ui.popCat ? 'on' : '',
        onclick: () => { ui.popCat = x.key; renderMain(); },
      }, x.name, x.items.some((p) => F.products.has(p.id)) ? h('i', { class: 'pop-dot' }) : null))),
      h('div', { class: 'chips' }, g.items.map((p) =>
        chip(p.name, sold.get(p.id) || 0, F.products.has(p.id), () => toggle(F.products, p.id), ' 個'))),
      popFoot(F.products, '項'));
  }

  function optionPopover(options, set, counts) {
    return h('div', { class: 'popover' },
      h('div', { class: 'chips chips-col' }, options.map((o) =>
        chip(o.label, counts.get(o.code) || 0, set.has(o.code), () => toggle(set, o.code), ' 筆'))),
      popFoot(set, '種'));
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
          h('span', {}, '付款方式'), h('div', {}, paymentText(t)),
          h('span', {}, '收銀員'), h('div', {}, `${t.cashier}（機號 ${t.posNo}）`),
          t.refNo ? [h('span', {}, '百貨單號'), h('div', {}, t.refNo)] : null,
          t.note ? [h('span', {}, '備註'), h('div', {}, t.note)] : null,
        ),
        linesTable(t, F.products.size ? hitLine : null),
        boxesTable(t),
        h('div', { class: 'detail-total' },
          h('span', {}, `原價 ${money(t.subtotal)}`),
          t.discountTotal ? h('span', { style: { color: 'var(--danger)' } }, `折扣 -${money(t.discountTotal)}`) : null,
          t.boxDiscount ? h('span', { class: 'muted' }, `（含盒裝優惠 ${money(t.boxDiscount)}）`) : null,
          t.pairDiscount ? h('span', { class: 'muted' }, `（含期間限定搭配優惠 ${money(t.pairDiscount)}）`) : null,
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
              ? h('div', { class: 'audit-before' }, `修改前：${itemsText(a.before)}　應收 ${dollars(a.before.total)}・${paymentText(a.before)}`)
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

  const m = openModal({
    title: '交易查詢', size: 'full', body: root,
    // 篩選選單展開時，Esc 先收起選單，不關閉整個交易查詢
    onKey: (e) => {
      if (e.key === 'Escape' && ui.popover) { closePopover(); return true; }
      return false;
    },
  });
  load();
  return m.promise;
}

function stat(name, value, hl = false) {
  return h('div', { class: `stat ${hl ? 'hl' : ''}` }, h('span', {}, name), h('b', {}, value));
}

function linesTable(t, isHit) {
  return h('table', { class: 'detail-lines' },
    h('thead', {}, h('tr', {}, h('th', {}, '品名'), h('th', { class: 'num' }, '數量'), h('th', { class: 'num' }, '單價'), h('th', { class: 'num' }, '折扣'), h('th', { class: 'num' }, '小計'))),
    h('tbody', {}, t.lines.map((l) => h('tr', { class: isHit?.(l) ? 'hit' : '' },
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
  const none = (n) => h('tr', {}, h('td', { colspan: n, class: 'muted' }, '無資料'));
  const table = (heads, rows, foot) => h('table', { class: 'detail-lines' },
    h('thead', {}, h('tr', {}, heads.map((x, i) => h('th', { class: i ? 'num' : '' }, x)))),
    h('tbody', {}, rows.length ? rows : none(heads.length)),
    rows.length && foot ? h('tfoot', {}, h('tr', {}, foot.map((x, i) => h('td', { class: i ? 'num' : '' }, x)))) : null,
  );
  const pct = (n) => (s.total > 0 ? `${Math.round((n / s.total) * 1000) / 10}%` : '');
  const card = (title, ...body) => h('div', { class: 'report-card' }, h('h4', {}, title), ...body);

  // 結帳方式：依付款方式的順序；外送平台依平台分開
  const order = (b) => PAYMENTS.findIndex((p) => p.code === b.payment) * 100 + Math.max(0, CHANNELS.findIndex((c) => c.code === b.channel));
  const checkout = [...(s.byCheckout || [])].sort((a, b) => order(a) - order(b));
  const checkoutCard = card('結帳方式',
    table(['結帳方式', '筆數', '金額', '占比'],
      checkout.map((b) => h('tr', {},
        h('td', {}, b.channel ? label(CHANNELS, b.channel) : label(PAYMENTS, b.payment)),
        h('td', { class: 'num' }, money(b.count)), h('td', { class: 'num' }, dollars(b.amount)), h('td', { class: 'num muted' }, pct(b.amount)))),
      ['合計', money(s.txnCount), dollars(s.total), s.total > 0 ? '100%' : '']));

  // 盒裝銷售：6 入／12 入 × 綜合／全原味（沒賣也列出）
  const boxes = s.boxUsage || [];
  const boxCard = card('盒裝銷售',
    table(['盒型', '盒數', '金額', '優惠'],
      boxes.map((b) => h('tr', {},
        h('td', {}, boxKeyLabel(b.key)), h('td', { class: 'num' }, money(b.count)),
        h('td', { class: 'num' }, dollars(b.amount)), h('td', { class: 'num save' }, b.discount ? `−${dollars(b.discount)}` : ''))),
      ['合計', money(boxes.reduce((n, b) => n + b.count, 0)), dollars(boxes.reduce((n, b) => n + b.amount, 0)), s.boxDiscount ? `−${dollars(s.boxDiscount)}` : '']),
    s.pairDiscount ? h('div', { class: 'pair-note' }, h('span', {}, '期間限定＋大杯飲品搭配優惠'), h('b', { class: 'save' }, `−${dollars(s.pairDiscount)}`)) : null,
    h('div', { class: 'help', style: { marginTop: '8px' } }, '金額為盒內品項實收（盒價）；三入盒的盒費記在「包材 → 三入盒」品項中'));

  // 時段帳：每小時結了幾筆、細項總個數、結帳總金額
  const p2 = (n) => String(n).padStart(2, '0');
  const hours = s.byHour || [];
  const hourCard = card(s.endDate && s.endDate !== s.businessDate ? '時段帳（各天同一時段合計）' : '時段帳',
    table(['時段', '筆數', '件數', '金額'],
      hours.map((b) => h('tr', {},
        h('td', {}, `${p2(b.hour)}:00–${p2(b.hour)}:59`), h('td', { class: 'num' }, money(b.count)),
        h('td', { class: 'num' }, money(b.itemQty)), h('td', { class: 'num' }, dollars(b.amount)))),
      ['合計', money(s.txnCount), money(s.itemQty), dollars(s.total)]));

  // 多天的報表另列逐日筆數與金額（只列有交易的日期）
  const multiDay = s.endDate && s.endDate !== s.businessDate;
  const dateCard = multiDay ? card('依日期',
    table(['日期', '筆數', '金額'],
      s.byDate.map((b) => h('tr', {}, h('td', {}, shortDate(b.key)), h('td', { class: 'num' }, money(b.count)), h('td', { class: 'num' }, dollars(b.amount)))))) : null;

  // 品項銷售數量：依分類（點單區的順序）分組，各分類有小計
  const products = new Map(state.catalog.products.map((p) => [p.id, p]));
  const cats = [...state.catalog.categories].sort((a, b) => a.sortOrder - b.sortOrder);
  const groups = new Map();
  for (const p of s.products) {
    const catId = products.get(p.productId)?.categoryId;
    const key = cats.some((c) => c.id === catId) ? catId : 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const sortKey = (p) => products.get(p.productId)?.sortOrder ?? 1e9;
  const itemRows = [...cats.map((c) => [c.id, c.name]), ['other', '其他']]
    .filter(([id]) => groups.has(id))
    .flatMap(([id, name]) => {
      const list = groups.get(id).sort((a, b) => sortKey(a) - sortKey(b) || a.name.localeCompare(b.name));
      return [
        h('tr', { class: 'group-row' },
          h('td', {}, name), h('td', { class: 'num' }, money(list.reduce((n, p) => n + p.qty, 0))),
          h('td', { class: 'num' }, ''), h('td', { class: 'num' }, dollars(list.reduce((n, p) => n + p.amount, 0)))),
        ...list.map((p) => h('tr', {},
          h('td', { class: 'indent' }, p.name), h('td', { class: 'num' }, money(p.qty)),
          h('td', { class: 'num muted' }, p.compQty || ''), h('td', { class: 'num' }, dollars(p.amount)))),
      ];
    });
  const itemCard = card('品項銷售數量',
    table(['品名', '數量', '招待', '金額'], itemRows,
      ['合計', money(s.products.reduce((n, p) => n + p.qty, 0)), s.compQty || '', dollars(s.products.reduce((n, p) => n + p.amount, 0))]),
    h('div', { class: 'help', style: { marginTop: '8px' } }, '金額為品項折扣後金額，未扣除盒裝優惠與整筆折扣'));

  const col = (...cards) => h('div', { class: 'report-col' }, ...cards);
  return h('div', { class: 'report' }, col(checkoutCard, boxCard), col(hourCard, dateCard), col(itemCard));
}
