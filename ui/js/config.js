// 可依門市需求調整的選項。代碼（code）會存進資料庫，請勿任意更改已使用的代碼。

/**
 * 銷售方式。retired：不再提供選擇，只保留名稱讓舊交易正常顯示（代碼仍在資料庫中）。
 */
export const CHANNELS = [
  { code: 'takeout', label: '外帶' },
  { code: 'dinein', label: '內用', retired: true },
  { code: 'ubereats', label: 'Uber Eats', payment: 'platform', boxDeal: false },
  { code: 'foodpanda', label: 'foodpanda', payment: 'platform', boxDeal: false },
];

/**
 * 這個銷售方式是否適用盒裝優惠。外送平台（boxDeal: false）不論幾顆都以單點價計算，
 * 與 Rust 端 model::NO_BOX_DEAL_CHANNELS 相同。
 */
export const boxDealApplies = (channel) => CHANNELS.find((c) => c.code === channel)?.boxDeal !== false;

/** 點單時可選的銷售方式；修改舊交易時保留它原本的銷售方式 */
export const channelOptions = (current) => CHANNELS.filter((c) => !c.retired || c.code === current);

/** 付款方式（僅作紀錄，實際收款由百貨 POS 處理） */
export const PAYMENTS = [
  { code: 'cash', label: '現金' },
  { code: 'card', label: '信用卡' },
  { code: 'epay', label: '電子支付' },
  { code: 'mall', label: '百貨禮券／點數' },
  { code: 'platform', label: '外送平台' },
  { code: 'other', label: '其他' },
];

export const EDIT_REASONS = ['數量輸錯', '品項輸錯', '折扣輸錯', '付款／銷售方式輸錯', '客人加點或退換'];
export const VOID_REASONS = ['客人取消', '重複輸入', '輸入錯誤需重打', '測試交易'];

/** 按鍵顏色選擇 */
export const COLORS = [
  '#c0504d', '#a8322a', '#d17a22', '#b8860b', '#6a8f2f', '#2e8b57',
  '#2a9d8f', '#4f81bd', '#3a5ba0', '#8064a2', '#b0507f', '#6b7280',
];

/** 數量上限，與 Rust 端 calc::MAX_QTY 一致 */
export const MAX_QTY = 999;

export const label = (list, code) => list.find((x) => x.code === code)?.label ?? code;

/** 一筆交易的付款方式；舊資料沒有拆分時視為單一付款方式付清 */
export const paymentParts = (t) => (t.payments?.length ? t.payments : [{ method: t.payment, amount: t.total }]);

/**
 * 付款方式文字。多種付款時：amounts 為 true 寫出各自金額（「百貨禮券／點數 $20、現金 $80」），
 * 否則只列名稱（「百貨禮券／點數＋現金」）。
 */
export function paymentText(t, { amounts = true } = {}) {
  const parts = paymentParts(t);
  if (parts.length === 1) return label(PAYMENTS, parts[0].method);
  return amounts
    ? parts.map((p) => `${label(PAYMENTS, p.method)} $${p.amount.toLocaleString('en-US')}`).join('、')
    : parts.map((p) => label(PAYMENTS, p.method)).join('＋');
}
