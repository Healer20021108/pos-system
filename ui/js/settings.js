// 商品／分類／系統設定。

import { h, dollars } from './util.js';
import { priceRange } from './variant.js';
import { icon } from './icons.js';
import { openModal, btn, confirmDialog, toast } from './ui.js';
import { api, isDemo } from './api.js';
import { COLORS } from './config.js';
import { state } from './store.js';

/** @param opts.reload 儲存後重新載入資料的函式 */
export function openSettings({ reload }) {
  const ui = { tab: 'products', filterCat: null, sel: null, dirty: false };
  const root = h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: '12px' } });
  const tabsEl = h('div', { class: 'tabs', style: { alignSelf: 'flex-start' } });
  const mainEl = h('div', { style: { flex: 1, minHeight: 0 } });
  root.append(tabsEl, mainEl);

  const cats = () => state.catalog.categories;
  const prods = () => state.catalog.products;
  const catName = (id) => cats().find((c) => c.id === id)?.name ?? '（未知分類）';
  const catColor = (id) => cats().find((c) => c.id === id)?.color ?? '#6b7280';

  async function guard() {
    if (!ui.dirty) return true;
    const ok = await confirmDialog('目前的修改尚未儲存，要放棄嗎？', { ok: '放棄修改', danger: true });
    if (ok) ui.dirty = false;
    return ok;
  }
  const markDirty = () => { ui.dirty = true; };

  function render() {
    tabsEl.replaceChildren(...[['products', '商品'], ['categories', '分類'], ['system', '系統']].map(([k, t]) =>
      h('button', { class: ui.tab === k ? 'on' : '', onclick: async () => { if (ui.tab !== k && await guard()) { ui.tab = k; ui.sel = null; render(); } } }, t)));
    if (ui.tab === 'products') mainEl.replaceChildren(productsView());
    else if (ui.tab === 'categories') mainEl.replaceChildren(categoriesView());
    else mainEl.replaceChildren(systemView());
  }

  async function choose(sel) {
    if (await guard()) { ui.sel = sel; ui.dirty = false; render(); }
  }

  // ───── 商品 ─────
  function productsView() {
    const list = prods().filter((p) => ui.filterCat == null || p.categoryId === ui.filterCat);
    const filter = h('div', { class: 'seg seg-sm', style: { padding: '10px' } },
      h('button', { class: ui.filterCat == null ? 'on' : '', onclick: () => { ui.filterCat = null; render(); } }, '全部'),
      cats().map((c) => h('button', { class: ui.filterCat === c.id ? 'on' : '', onclick: () => { ui.filterCat = c.id; render(); } }, c.name)));
    const table = h('table', { class: 'list-table' },
      h('thead', {}, h('tr', {}, h('th', {}, '品名'), h('th', {}, '分類'), h('th', { class: 'num' }, '售價'), h('th', {}, '狀態'))),
      h('tbody', {}, list.map((p) => h('tr', {
        class: ui.sel?.id === p.id ? 'selected' : '',
        onclick: () => choose({ ...p }),
      },
        h('td', {}, h('span', { class: 'dot', style: { background: p.color || catColor(p.categoryId) } }), p.name,
          p.shortName ? h('span', { class: 'badge' }, `簡稱 ${p.shortName}`) : null,
          p.variants?.length ? h('span', { class: 'badge badge-warn' }, `${p.variants.length} 種規格`) : null,
          p.comboSize ? h('span', { class: 'badge badge-combo' }, `組合 ${p.comboSize} 件`) : null),
        h('td', {}, catName(p.categoryId), p.group ? h('span', { class: 'items-sum' }, p.group) : null),
        h('td', { class: 'num' }, priceRange(p)),
        h('td', {}, p.active ? '使用中' : h('span', { class: 'badge badge-disc' }, '停用')),
      ))));
    const addBtn = btn('＋ 新增商品', 'btn-blue btn-sm', () => choose({
      id: null, name: '', price: 0, categoryId: ui.filterCat ?? cats()[0]?.id, color: null,
      sortOrder: (prods().at(-1)?.sortOrder ?? 0) + 1, active: true, comboSize: 0, comboCategoryIds: [],
      group: '', variants: [], shortName: '',
    }));
    return h('div', { class: 'settings' },
      h('div', { class: 'settings-list' }, h('div', { class: 'list-head' }, filter, addBtn), table),
      h('div', { class: 'settings-form' }, ui.sel ? productForm(ui.sel) : h('div', { class: 'placeholder' }, '點選左側商品進行修改，或按「新增商品」')),
    );
  }

  function productForm(p) {
    p.variants = (p.variants || []).map((v) => ({ ...v }));
    const err = h('div', { class: 'error-text' });
    // 門市原有的甜甜圈品名固定（後端同樣會拒絕修改）
    const name = h('input', {
      class: 'input', value: p.name, maxlength: 30, oninput: markDirty,
      disabled: !!p.nameLocked, title: p.nameLocked ? '門市原有的商品，品名不能修改' : null,
    });
    const price = h('input', { class: 'input', value: String(p.price), inputmode: 'numeric', maxlength: 7, oninput: markDirty });
    const sort = h('input', { class: 'input', value: String(p.sortOrder), inputmode: 'numeric', maxlength: 5, oninput: markDirty });
    const group = h('input', { class: 'input', value: p.group || '', maxlength: 20, placeholder: '選填，例如：咖啡、茶類', oninput: markDirty });
    const shortName = h('input', { class: 'input', value: p.shortName || '', maxlength: 6, placeholder: '選填，例如：繽巧', oninput: markDirty });
    const active = h('input', { type: 'checkbox', checked: p.active, onchange: markDirty });
    const catSeg = h('div', { class: 'seg' });
    const colorBox = h('div', { class: 'swatches' });
    const variantBox = h('div');

    const renderCats = () => catSeg.replaceChildren(...cats().map((c) =>
      h('button', { class: p.categoryId === c.id ? 'on' : '', onclick: () => { p.categoryId = c.id; markDirty(); renderCats(); renderColors(); } }, c.name)));
    const renderColors = () => colorBox.replaceChildren(
      h('button', { class: `swatch inherit ${p.color ? '' : 'on'}`, onclick: () => { p.color = null; markDirty(); renderColors(); } }, '同分類'),
      ...COLORS.map((c) => h('button', { class: `swatch ${p.color === c ? 'on' : ''}`, style: { background: c }, onclick: () => { p.color = c; markDirty(); renderColors(); }, 'aria-label': c })));
    const renderVariants = () => {
      price.disabled = p.variants.length > 0;
      variantBox.replaceChildren(...[
        p.variants.length ? h('table', { class: 'variant-table' },
          h('thead', {}, h('tr', {}, h('th', {}, '溫度'), h('th', {}, '大小'), h('th', {}, '售價'), h('th', {}, ''))),
          h('tbody', {}, p.variants.map((v, i) => h('tr', {},
            h('td', {}, h('div', { class: 'seg seg-sm' }, ['', '熱', '冰'].map((t) =>
              h('button', { class: v.temp === t ? 'on' : '', onclick: () => { v.temp = t; markDirty(); renderVariants(); } }, t || '不分')))),
            h('td', {}, h('input', { class: 'input input-sm', value: v.size, maxlength: 10, placeholder: '例：M',
              oninput: (e) => { v.size = e.target.value.trim(); markDirty(); } })),
            h('td', {}, h('input', { class: 'input input-sm', value: String(v.price), inputmode: 'numeric', maxlength: 7,
              oninput: (e) => { v.price = e.target.value.trim(); markDirty(); } })),
            h('td', {}, btn('刪除', 'btn-sm', () => { p.variants.splice(i, 1); markDirty(); renderVariants(); })),
          )))) : null,
        btn('＋ 新增規格', 'btn-sm', () => {
          const last = p.variants.at(-1);
          p.variants.push({ temp: last?.temp ?? '', size: '', price: last?.price ?? (Number(price.value) || 0) });
          markDirty();
          renderVariants();
        }),
        h('div', { class: 'help', style: { marginTop: '6px' } },
          '有規格的商品（例如飲品）點選後會請收銀員選溫度與大小；只會顯示有設定的組合。有規格的商品不列入盒裝。'),
      ].filter(Boolean)); // replaceChildren 會把 null 變成文字
    };
    renderCats(); renderColors(); renderVariants();

    async function save() {
      const priceN = Number(price.value);
      const sortN = Number(sort.value || 0);
      if (!name.value.trim()) { err.textContent = '請輸入商品名稱'; name.focus(); return; }
      const variants = p.variants.map((v) => ({ temp: v.temp, size: String(v.size).trim(), price: Number(v.price) }));
      if (!variants.length && (!Number.isInteger(priceN) || priceN < 0)) { err.textContent = '售價請輸入 0 以上的整數'; price.focus(); return; }
      if (variants.some((v) => !Number.isInteger(v.price) || v.price < 0)) { err.textContent = '規格售價請輸入 0 以上的整數'; return; }
      const keys = variants.map((v) => `${v.temp}|${v.size}`);
      if (new Set(keys).size !== keys.length) { err.textContent = '有重複的規格（溫度與大小相同）'; return; }
      if (!Number.isInteger(sortN)) { err.textContent = '排序請輸入整數'; return; }
      try {
        const saved = await api.saveProduct({
          id: p.id, categoryId: p.categoryId, name: name.value.trim(), price: variants.length ? 0 : priceN, color: p.color,
          sortOrder: sortN, active: active.checked, comboSize: p.comboSize || 0, comboCategoryIds: p.comboCategoryIds || [],
          group: group.value.trim(), variants, shortName: shortName.value.trim(),
        });
        ui.dirty = false;
        await reload();
        ui.sel = { ...saved };
        toast(`已儲存「${saved.name}」`, 'ok');
        render();
      } catch (e) { err.textContent = e.message; }
    }

    return h('div', {},
      h('h3', { style: { marginTop: 0 } }, p.id ? `修改商品：${p.name}` : '新增商品'),
      h('div', { class: 'row' },
        h('div', { class: 'field', style: { flex: 2 } }, h('label', {}, p.nameLocked ? '品名（固定）' : '品名'), name),
        h('div', { class: 'field' }, h('label', {}, '簡稱（按鍵用）'), shortName),
        h('div', { class: 'field' }, h('label', {}, '售價（元）'), price)),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '分類'), catSeg),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, '小標題（點單區分組顯示）'), group),
        h('div', { class: 'field' }, h('label', {}, '排序（數字小的在前）'), sort)),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '按鍵顏色'), colorBox),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '規格（溫度／大小）'), variantBox),
      h('div', { class: 'field' },
        h('label', { class: 'switch' }, active, '使用中（取消勾選＝停用，點單區不顯示）')),
      err,
      h('div', { style: { display: 'flex', gap: '10px', justifyContent: 'flex-end' } },
        btn('取消', '', () => { ui.dirty = false; ui.sel = null; render(); }),
        btn('儲存', 'btn-primary', save)),
    );
  }

  // ───── 分類 ─────
  function categoriesView() {
    const table = h('table', { class: 'list-table' },
      h('thead', {}, h('tr', {}, h('th', {}, '分類'), h('th', { class: 'num' }, '商品數'), h('th', { class: 'num' }, '排序'), h('th', {}, '狀態'))),
      h('tbody', {}, cats().map((c) => h('tr', { class: ui.sel?.id === c.id ? 'selected' : '', onclick: () => choose({ ...c }) },
        h('td', {}, h('span', { class: 'dot', style: { background: c.color } }), c.name,
          c.boxable ? h('span', { class: 'badge badge-combo' }, '可裝盒') : null),
        h('td', { class: 'num' }, prods().filter((p) => p.categoryId === c.id).length),
        h('td', { class: 'num' }, c.sortOrder),
        h('td', {}, c.active ? '使用中' : h('span', { class: 'badge badge-disc' }, '停用')),
      ))));
    const addBtn = btn('＋ 新增分類', 'btn-blue btn-sm', () => choose({
      id: null, name: '', color: COLORS[0], sortOrder: (cats().at(-1)?.sortOrder ?? 0) + 1, active: true, boxable: false,
    }));
    return h('div', { class: 'settings' },
      h('div', { class: 'settings-list' }, h('div', { style: { display: 'flex', justifyContent: 'flex-end', padding: '10px' } }, addBtn), table),
      h('div', { class: 'settings-form' }, ui.sel ? categoryForm(ui.sel) : h('div', { class: 'placeholder' }, '點選左側分類進行修改，或按「新增分類」')),
    );
  }

  function categoryForm(c) {
    const err = h('div', { class: 'error-text' });
    const name = h('input', { class: 'input', value: c.name, maxlength: 20, oninput: markDirty });
    const sort = h('input', { class: 'input', value: String(c.sortOrder), inputmode: 'numeric', maxlength: 5, oninput: markDirty });
    const active = h('input', { type: 'checkbox', checked: c.active, onchange: markDirty });
    const boxable = h('input', { type: 'checkbox', checked: !!c.boxable, onchange: markDirty });
    const colorBox = h('div', { class: 'swatches' });
    const renderColors = () => colorBox.replaceChildren(...COLORS.map((col) =>
      h('button', { class: `swatch ${c.color === col ? 'on' : ''}`, style: { background: col }, onclick: () => { c.color = col; markDirty(); renderColors(); }, 'aria-label': col })));
    renderColors();

    async function save() {
      const sortN = Number(sort.value || 0);
      if (!name.value.trim()) { err.textContent = '請輸入分類名稱'; name.focus(); return; }
      if (!Number.isInteger(sortN)) { err.textContent = '排序請輸入整數'; return; }
      if (c.id && !active.checked && prods().some((p) => p.categoryId === c.id && p.active)) {
        const ok = await confirmDialog('停用此分類後，分類內的商品也不會出現在點單區。確定要停用嗎？', { ok: '停用' });
        if (!ok) return;
      }
      try {
        const saved = await api.saveCategory({ id: c.id, name: name.value.trim(), color: c.color, sortOrder: sortN, active: active.checked, boxable: boxable.checked });
        ui.dirty = false;
        await reload();
        ui.sel = { ...saved };
        toast(`已儲存分類「${saved.name}」`, 'ok');
        render();
      } catch (e) { err.textContent = e.message; }
    }

    return h('div', {},
      h('h3', { style: { marginTop: 0 } }, c.id ? `修改分類：${c.name}` : '新增分類'),
      h('div', { class: 'field' }, h('label', {}, '分類名稱'), name),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '按鍵顏色'), colorBox),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, '排序（數字小的在前）'), sort),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, '狀態'), h('label', { class: 'switch' }, active, '使用中'))),
      h('div', { class: 'field' }, h('label', { class: 'switch' }, boxable, '可裝盒（此分類的商品自動計算 6 入／12 入盒裝優惠）')),
      h('div', { class: 'help', style: { marginBottom: '10px' } }, '分類不會被刪除（避免影響歷史交易），不再使用請改為停用。'),
      err,
      h('div', { style: { display: 'flex', gap: '10px', justifyContent: 'flex-end' } },
        btn('取消', '', () => { ui.dirty = false; ui.sel = null; render(); }),
        btn('儲存', 'btn-primary', save)),
    );
  }

  // ───── 系統 ─────
  function systemView() {
    const s = state.settings;
    const err = h('div', { class: 'error-text' });
    const store = h('input', { class: 'input', value: s.storeName, maxlength: 40, oninput: markDirty });
    const pos = h('input', { class: 'input', value: s.posNo, maxlength: 10, oninput: markDirty });
    const cashier = h('input', { class: 'input', value: s.cashier, maxlength: 20, oninput: markDirty });
    const shortNames = h('input', { type: 'checkbox', checked: !!s.shortNames, onchange: markDirty });
    async function save() {
      try {
        await api.saveSettings({ storeName: store.value, posNo: pos.value, cashier: cashier.value, shortNames: shortNames.checked });
        ui.dirty = false;
        await reload();
        toast('系統設定已儲存', 'ok');
        render();
      } catch (e) { err.textContent = e.message; }
    }
    return h('div', { class: 'settings' }, h('div', { class: 'settings-form' },
      h('h3', { style: { marginTop: 0 } }, '門市資料'),
      h('div', { class: 'field' }, h('label', {}, '門市名稱'), store),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, '機號'), pos),
        h('div', { class: 'field' }, h('label', {}, '目前收銀員'), cashier)),
      h('div', { class: 'help', style: { marginBottom: '10px' } }, '收銀員會記錄在每筆交易與異動紀錄中，換班時請修改。'),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, '點單畫面'),
        h('label', { class: 'switch' }, shortNames, '商品按鍵以簡稱顯示'),
        h('div', { class: 'help' }, '簡稱在「商品」分頁設定；沒有簡稱的商品仍顯示全名。訂單、交易紀錄與報表一律顯示全名。')),
      err,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, btn('儲存', 'btn-primary', save)),
      h('hr', { style: { border: 0, borderTop: '1px solid var(--line)', margin: '18px 0' } }),
      h('div', { class: 'kv' },
        h('span', {}, '資料位置'), h('div', { style: { wordBreak: 'break-all' } }, state.dataDir),
        h('span', {}, '自動備份'), h('div', {}, isDemo ? '試用模式不備份' : '每天第一次開啟時自動備份，保留最近 30 天（資料位置下的 backups 資料夾）'),
        h('span', {}, '版本'), h('div', {}, 'v0.2.0'),
      ),
    ), h('div', { class: 'settings-form' }, boxRulesForm()));
  }

  function boxRulesForm() {
    const r = state.boxRules;
    const err = h('div', { class: 'error-text' });
    const num = (v) => h('input', { class: 'input', value: String(v), inputmode: 'numeric', maxlength: 7, oninput: markDirty });
    const tier = num(r.tierPrice);
    const rows = r.boxes.map((b) => ({ size: b.size, price: num(b.price), plain: num(b.plainPrice) }));
    const three = h('select', { class: 'input', onchange: markDirty },
      h('option', { value: '' }, '（不使用）'),
      prods().filter((p) => !p.variants?.length).map((p) =>
        h('option', { value: String(p.id), selected: p.id === r.threeBoxProductId }, `${catName(p.categoryId)}｜${p.name}（${dollars(p.price)}）`)));
    const pairCat = h('select', { class: 'input', onchange: markDirty },
      h('option', { value: '' }, '（不使用）'),
      state.catalog.categories.map((c) => h('option', { value: String(c.id), selected: c.id === r.pairCategoryId }, c.name)));
    const pairAmt = num(r.pairDiscount ?? 15);
    async function save() {
      const n = (el) => Number(el.value);
      const bad = [tier, ...rows.flatMap((x) => [x.price, x.plain]), pairAmt].find((el) => !Number.isInteger(n(el)) || n(el) < 0 || el.value.trim() === '');
      if (bad) { err.textContent = '價格請輸入 0 以上的整數'; bad.focus(); return; }
      try {
        await api.saveBoxRules({
          tierPrice: n(tier),
          boxes: rows.map((x) => ({ size: x.size, price: n(x.price), plainPrice: n(x.plain) })),
          threeBoxProductId: three.value ? Number(three.value) : null,
          pairCategoryId: pairCat.value ? Number(pairCat.value) : null,
          pairDiscount: n(pairAmt),
        });
        ui.dirty = false;
        await reload();
        toast('盒裝價格與搭配優惠已儲存', 'ok');
        render();
      } catch (e) { err.textContent = e.message; }
    }
    return h('div', {},
      h('h3', { style: { marginTop: 0 } }, '盒裝價格與搭配優惠'),
      h('div', { class: 'help', style: { marginBottom: '10px' } },
        '「可裝盒」分類的商品會自動套用最優惠的盒裝價格。綜合盒以基準價計，高於基準價的品項補差價、原味視同基準價；盒內全是原味時適用全原味價。'),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, '基準價（元）'), tier),
        h('div', { class: 'field', style: { flex: 2 } }, h('label', {}, '三入盒商品（裝盒設定選三入盒時自動加入）'), three)),
      rows.map((x) => h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', {}, `${x.size} 入盒：綜合價`), x.price),
        h('div', { class: 'field' }, h('label', {}, `${x.size} 入盒：全原味價`), x.plain))),
      h('div', { class: 'row' },
        h('div', { class: 'field', style: { flex: 2 } }, h('label', {}, '搭配優惠：此分類每顆可搭一杯大杯飲品折抵'), pairCat),
        h('div', { class: 'field' }, h('label', {}, '每組折抵（元）'), pairAmt)),
      h('div', { class: 'help', style: { marginBottom: '10px' } },
        '例如期間限定配大杯（L）飲品，每組折 $15，無上限。與盒裝優惠不疊加，系統自動選對客人較划算的組合；打折、招待的品項與外送平台訂單不適用。'),
      err,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, btn('儲存盒裝價格與搭配優惠', 'btn-primary', save)),
    );
  }

  let m;
  m = openModal({
    title: '商品／系統設定',
    size: 'full',
    body: root,
    closable: true,
    onKey: (e) => {
      if (e.key === 'Escape' && ui.dirty) {
        guard().then((ok) => ok && m.close());
        return true;
      }
      return false;
    },
  });
  // 關閉按鈕也要檢查未儲存的修改
  const x = m.el.querySelector('.modal-x');
  x.replaceWith(h('button', { class: 'modal-x', 'aria-label': '關閉', onclick: async () => { if (await guard()) m.close(); } }, icon('x')));
  render();
  return m.promise;
}
