// 前端與 Rust 後端的介面。
// 在桌面程式（Tauri）中呼叫 Rust；直接用瀏覽器開啟時改用 mock.js 的試用資料。

import * as mock from './mock.js';

const tauri = window.__TAURI__?.core;
export const isDemo = !tauri;

async function call(cmd, args = {}) {
  try {
    return tauri ? await tauri.invoke(cmd, args) : await mock.invoke(cmd, args);
  } catch (e) {
    throw new Error(typeof e === 'string' ? e : e?.message || String(e));
  }
}

export const api = {
  bootstrap: () => call('bootstrap'),
  saveSettings: (settings) => call('save_settings', { settings }),
  saveBoxRules: (rules) => call('save_box_rules', { rules }),
  saveCategory: (input) => call('save_category', { input }),
  saveProduct: (input) => call('save_product', { input }),
  checkout: (draft) => call('checkout', { draft }),
  listTransactions: (date, includeVoided) => call('list_transactions', { date, includeVoided }),
  listTransactionsRange: (from, to, includeVoided) => call('list_transactions_range', { from, to, includeVoided }),
  queryTransactions: (query) => call('query_transactions', { query }),
  updateTransaction: (id, draft, reason) => call('update_transaction', { id, draft, reason }),
  voidTransaction: (id, reason) => call('void_transaction', { id, reason }),
  restoreTransaction: (id) => call('restore_transaction', { id }),
  auditLog: (id) => call('audit_log', { id }),
  dailySummary: (date) => call('daily_summary', { date }),
  rangeSummary: (from, to) => call('summary_range', { from, to }),
  /** 匯出期間報表成 Excel；回傳存檔路徑，使用者取消時為 null */
  pickExportPath: (from, to) => call('pick_export_path', { from, to }),
  exportReport: (from, to, labels) => call('export_report', { from, to, labels }),
};
