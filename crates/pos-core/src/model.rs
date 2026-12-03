//! 資料模型。所有金額單位皆為「新台幣元」，以整數儲存，避免浮點誤差。
//!
//! 與前端交換的 JSON 一律使用 camelCase 欄位名稱。

use serde::{Deserialize, Serialize};

/// 系統設定（門市名稱、機號、收銀員）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub store_name: String,
    pub pos_no: String,
    pub cashier: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            store_name: "我的門市".into(),
            pos_no: "01".into(),
            cashier: "收銀員".into(),
        }
    }
}

/// 商品分類（點單區上方的分類按鍵）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: i64,
    pub name: String,
    /// 按鍵顏色，例如 `#c0504d`。
    pub color: String,
    pub sort_order: i64,
    /// 停用的分類不會出現在點單區，但歷史交易仍可查詢。
    pub active: bool,
}

/// 新增或修改分類時前端送來的資料；`id` 為 `None` 表示新增。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryInput {
    pub id: Option<i64>,
    pub name: String,
    pub color: String,
    pub sort_order: i64,
    pub active: bool,
}

/// 商品（點單區下方的品項按鍵）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Product {
    pub id: i64,
    pub category_id: i64,
    pub name: String,
    pub price: i64,
    /// 按鍵顏色；`None` 時沿用分類顏色。
    pub color: Option<String>,
    pub sort_order: i64,
    pub active: bool,
    /// 組合商品（例如「綜合 6 入盒」）每一份要挑選的件數；0 表示一般商品。
    pub combo_size: i64,
    /// 組合商品可挑選的品項來源分類。
    pub combo_category_ids: Vec<i64>,
}

/// 新增或修改商品時前端送來的資料；`id` 為 `None` 表示新增。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductInput {
    pub id: Option<i64>,
    pub category_id: i64,
    pub name: String,
    pub price: i64,
    pub color: Option<String>,
    pub sort_order: i64,
    pub active: bool,
    pub combo_size: i64,
    pub combo_category_ids: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub categories: Vec<Category>,
    pub products: Vec<Product>,
}

/// 組合商品內挑選的單一品項（每一份的內容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboComponent {
    pub product_id: i64,
    pub name: String,
    pub qty: i64,
}

/// 尚未入帳的明細（由前端購物車送出）。
///
/// 名稱與單價為點選當下的快照，日後商品改價也不會影響已記錄的交易。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftLine {
    pub product_id: i64,
    pub name: String,
    pub unit_price: i64,
    pub qty: i64,
    /// 本項折扣金額（元）。招待品項會被忽略並視為全額折扣。
    #[serde(default)]
    pub discount: i64,
    /// 招待（免費贈送）。
    #[serde(default)]
    pub is_comp: bool,
    #[serde(default)]
    pub combo_size: i64,
    #[serde(default)]
    pub components: Vec<ComboComponent>,
}

/// 一筆待結帳（或待修改）的交易內容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderDraft {
    pub lines: Vec<DraftLine>,
    /// 整筆折扣金額（元），在各項小計之後扣除。
    #[serde(default)]
    pub order_discount: i64,
    /// 銷售方式代碼，例如 `takeout`、`ubereats`、`foodpanda`。
    pub channel: String,
    /// 付款方式代碼，例如 `cash`、`card`、`mall`。
    pub payment: String,
    /// 對應的百貨 POS 單號（選填，方便對帳）。
    #[serde(default)]
    pub ref_no: String,
    #[serde(default)]
    pub note: String,
}

/// 已計算金額的明細。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxnLine {
    pub product_id: i64,
    pub name: String,
    pub unit_price: i64,
    pub qty: i64,
    /// 實際折扣金額（招待時等於原價）。
    pub discount: i64,
    pub is_comp: bool,
    pub combo_size: i64,
    pub components: Vec<ComboComponent>,
    /// 原價小計 = 單價 × 數量。
    pub gross: i64,
    /// 折扣後小計。
    pub line_total: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TxnStatus {
    Completed,
    Voided,
}

impl TxnStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TxnStatus::Completed => "completed",
            TxnStatus::Voided => "voided",
        }
    }

    pub fn parse(s: &str) -> Self {
        if s == "voided" {
            TxnStatus::Voided
        } else {
            TxnStatus::Completed
        }
    }
}

/// 一筆已記錄的交易。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transaction {
    pub id: i64,
    /// 交易序號，例如 `20261203-0007`。
    pub txn_no: String,
    /// 營業日 `YYYY-MM-DD`。
    pub business_date: String,
    pub created_at: String,
    pub updated_at: String,
    pub status: TxnStatus,
    pub channel: String,
    pub payment: String,
    pub ref_no: String,
    pub note: String,
    pub cashier: String,
    pub pos_no: String,
    /// 原價合計。
    pub subtotal: i64,
    /// 各項折扣與招待合計（不含整筆折扣）。
    pub line_discount: i64,
    pub order_discount: i64,
    /// 全部折扣 = 各項折扣 + 整筆折扣。
    pub discount_total: i64,
    /// 應收金額。
    pub total: i64,
    pub item_qty: i64,
    pub lines: Vec<TxnLine>,
    pub void_reason: String,
    pub edit_count: i64,
}

/// 交易異動紀錄（建立、修改、刪除、還原）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub id: i64,
    pub txn_id: i64,
    /// `create`、`update`、`void`、`restore`。
    pub action: String,
    pub reason: String,
    pub at: String,
    pub cashier: String,
    /// 異動前的交易內容（`create` 時為 `None`）。
    pub before: Option<Transaction>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryBucket {
    pub key: String,
    pub count: i64,
    pub amount: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductSales {
    pub product_id: i64,
    pub name: String,
    pub qty: i64,
    pub comp_qty: i64,
    pub amount: i64,
}

/// 日報表（不含已刪除交易）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailySummary {
    pub business_date: String,
    pub txn_count: i64,
    pub voided_count: i64,
    pub item_qty: i64,
    pub subtotal: i64,
    pub discount_total: i64,
    pub total: i64,
    pub comp_qty: i64,
    pub by_channel: Vec<SummaryBucket>,
    pub by_payment: Vec<SummaryBucket>,
    pub products: Vec<ProductSales>,
    /// 組合商品內挑選的品項數量（例如 6 入盒裡各口味的件數），金額為 0。
    pub combo_items: Vec<ProductSales>,
}
