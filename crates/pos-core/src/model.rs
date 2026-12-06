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
    /// 商品按鍵以簡稱顯示（只影響點單區按鍵；訂單、交易紀錄與報表仍用全名）。
    #[serde(default)]
    pub short_names: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            store_name: "我的門市".into(),
            pos_no: "01".into(),
            cashier: "收銀員".into(),
            short_names: false,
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
    /// 此分類的品項可套用 6 入／12 入盒價（甜甜圈、夾心貝、蛋糕、期間限定）。
    #[serde(default)]
    pub boxable: bool,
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
    #[serde(default)]
    pub boxable: bool,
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
    /// 原味：可使用「全原味盒」價格。
    #[serde(default)]
    pub is_plain: bool,
    /// 分類內的小標題，例如飲品的「咖啡」「茶類」。
    #[serde(default)]
    pub group: String,
    /// 規格（冰熱、大小杯）。有規格時點選商品會先選規格，售價以規格為準。
    #[serde(default)]
    pub variants: Vec<Variant>,
    /// 簡稱，例如「繽巧」；空白時按鍵顯示全名。
    #[serde(default)]
    pub short_name: String,
    /// 門市原有的甜甜圈、夾心貝、蛋糕（seed::DONUTS／SHELLS／CAKES）品名固定，不能修改。
    #[serde(default)]
    pub name_locked: bool,
}

/// 商品規格，例如「冰 L $90」。溫度或尺寸可留空。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Variant {
    #[serde(default)]
    pub temp: String,
    #[serde(default)]
    pub size: String,
    pub price: i64,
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
    /// 原味（可裝全原味盒）只由程式設定（範例商品的「原味糖霜甜甜圈」），
    /// 前端送來的值一律忽略，修改商品時也保留原本的設定，避免不小心關掉。
    #[serde(skip)]
    pub is_plain: bool,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub variants: Vec<Variant>,
    #[serde(default)]
    pub short_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub categories: Vec<Category>,
    pub products: Vec<Product>,
}

/// 一種盒子的價格，例如 6 入：綜合 $260、全原味 $220。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxPrice {
    pub size: i64,
    /// 綜合盒價格（以基準價計，高於基準價的品項補差價）。
    pub price: i64,
    /// 全原味盒價格。
    pub plain_price: i64,
}

/// 盒裝計價規則（可在「系統設定」調整）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxRules {
    /// 基準價：綜合盒以此價格計算，高於此價的品項補差價。
    pub tier_price: i64,
    pub boxes: Vec<BoxPrice>,
    /// 代表「三入盒」的包材商品；購物車中的數量＝三入盒個數。
    #[serde(default)]
    pub three_box_product_id: Option<i64>,
    /// 搭配優惠的分類（期間限定）：每顆可搭一杯大杯飲品折抵 `pair_discount` 元，無上限。
    /// 與盒裝優惠不疊加（系統自動選對客人較划算的組合）。`None` 表示不使用。
    #[serde(default)]
    pub pair_category_id: Option<i64>,
    #[serde(default = "default_pair_discount")]
    pub pair_discount: i64,
}

fn default_pair_discount() -> i64 {
    15
}

impl Default for BoxRules {
    fn default() -> Self {
        Self {
            tier_price: 47,
            boxes: vec![
                BoxPrice {
                    size: 12,
                    price: 460,
                    plain_price: 400,
                },
                BoxPrice {
                    size: 6,
                    price: 260,
                    plain_price: 220,
                },
            ],
            three_box_product_id: None,
            pair_category_id: None,
            pair_discount: default_pair_discount(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackingMode {
    /// 自動找出最優惠的裝法。
    #[default]
    Auto,
    /// 依指定的盒數計算，其餘散裝。
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxCount {
    pub size: i64,
    pub count: i64,
}

/// 裝盒方式。三入盒個數不在這裡，以購物車中「三入盒」包材的數量為準。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Packing {
    #[serde(default)]
    pub mode: PackingMode,
    #[serde(default)]
    pub counts: Vec<BoxCount>,
}

/// 一個盒子的計價結果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxResult {
    pub size: i64,
    /// `mixed` 綜合、`plain` 全原味、`three` 三入盒（散裝價）。
    pub kind: String,
    /// 盒內品項實收金額。
    pub price: i64,
    /// 盒內品項原價合計。
    pub original: i64,
    pub discount: i64,
    pub items: Vec<ComboComponent>,
}

/// 整筆交易的盒裝計價結果。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackPlan {
    pub boxes: Vec<BoxResult>,
    pub loose_qty: i64,
    pub eligible_qty: i64,
    pub original: i64,
    pub charged: i64,
    pub discount: i64,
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
    /// 整筆折扣金額（元），在各項小計與盒裝優惠之後扣除。
    #[serde(default)]
    pub order_discount: i64,
    #[serde(default)]
    pub packing: Packing,
    /// 銷售方式代碼，例如 `takeout`、`ubereats`、`foodpanda`。
    pub channel: String,
    /// 付款方式代碼，例如 `cash`、`card`、`mall`。只用一種付款方式時填這個即可。
    #[serde(default)]
    pub payment: String,
    /// 多種付款方式（例如點數折抵 20 + 現金 80）。有填時以這裡為準，各筆合計需等於應收金額。
    #[serde(default)]
    pub payments: Vec<PaymentPart>,
    /// 對應的百貨 POS 單號（選填，方便對帳）。
    #[serde(default)]
    pub ref_no: String,
    #[serde(default)]
    pub note: String,
}

/// 一筆交易中的一種付款方式與金額。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentPart {
    pub method: String,
    pub amount: i64,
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
    /// 主要付款方式（金額最大的一種）。
    pub payment: String,
    /// 各付款方式與金額，合計等於應收金額。
    #[serde(default)]
    pub payments: Vec<PaymentPart>,
    pub ref_no: String,
    pub note: String,
    pub cashier: String,
    pub pos_no: String,
    /// 原價合計。
    pub subtotal: i64,
    /// 各項折扣與招待合計（不含整筆折扣）。
    pub line_discount: i64,
    /// 盒裝優惠合計。
    pub box_discount: i64,
    /// 搭配優惠（期間限定＋大杯飲品）合計。
    #[serde(default)]
    pub pair_discount: i64,
    pub order_discount: i64,
    /// 全部折扣 = 各項折扣 + 盒裝優惠 + 搭配優惠 + 整筆折扣。
    pub discount_total: i64,
    /// 應收金額。
    pub total: i64,
    pub item_qty: i64,
    pub lines: Vec<TxnLine>,
    pub packing: Packing,
    pub boxes: Vec<BoxResult>,
    pub void_reason: String,
    pub edit_count: i64,
}

impl Transaction {
    /// 各付款方式與金額；舊資料沒有拆分時視為單一付款方式付清。
    pub fn payment_parts(&self) -> Vec<PaymentPart> {
        if self.payments.is_empty() {
            vec![PaymentPart {
                method: self.payment.clone(),
                amount: self.total,
            }]
        } else {
            self.payments.clone()
        }
    }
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

/// 付款方式代碼「外送平台」（與 ui/js/config.js 的 PAYMENTS 相同）。
pub const PLATFORM_PAYMENT: &str = "platform";

/// 不適用盒裝優惠的銷售方式（外送平台）：不論幾顆都以單點價計算。
pub const NO_BOX_DEAL_CHANNELS: &[&str] = &["ubereats", "foodpanda"];

/// 這個銷售方式是否適用盒裝優惠（與期間限定搭配優惠）。
pub fn box_deal_applies(channel: &str) -> bool {
    !NO_BOX_DEAL_CHANNELS.contains(&channel.trim())
}

/// 搭配優惠的飲品尺寸（大杯）。
pub const PAIR_DRINK_SIZE: &str = "L";

/// 飲品規格的品名，例如「拿鐵（冰・L）」（與前端 store.js 的 variantName 相同）。
pub fn variant_name(name: &str, v: &Variant) -> String {
    let spec: Vec<&str> = [v.temp.as_str(), v.size.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    if spec.is_empty() {
        name.to_string()
    } else {
        format!("{name}（{}）", spec.join("・"))
    }
}

/// 盒裝銷售統計。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxSales {
    /// 例如 `12-mixed`、`6-plain`、`3-three`。
    pub key: String,
    pub size: i64,
    /// `mixed` 綜合、`plain` 全原味、`three` 三入盒。
    pub kind: String,
    /// 盒數。
    pub count: i64,
    /// 盒內品項實收金額（盒價）。
    pub amount: i64,
    /// 盒裝優惠金額。
    pub discount: i64,
}

/// 結帳方式統計：`channel` 只在外送平台時有值（例如 `ubereats`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBucket {
    pub payment: String,
    pub channel: String,
    pub count: i64,
    pub amount: i64,
}

/// 時段帳：`hour` 為 0–23（例如 14 表示 14:00–14:59）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HourBucket {
    pub hour: i64,
    /// 結帳筆數。
    pub count: i64,
    /// 細項總個數（件數）。
    pub item_qty: i64,
    pub amount: i64,
}

/// 日報表（不含已刪除交易）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailySummary {
    /// 開始日期（單日報表即為該日）。
    pub business_date: String,
    /// 結束日期（含）；單日報表與開始日期相同。
    #[serde(default)]
    pub end_date: String,
    pub txn_count: i64,
    pub voided_count: i64,
    pub item_qty: i64,
    pub subtotal: i64,
    pub discount_total: i64,
    pub total: i64,
    pub comp_qty: i64,
    pub box_discount: i64,
    /// 搭配優惠（期間限定＋大杯飲品）合計。
    #[serde(default)]
    pub pair_discount: i64,
    /// 盒裝銷售：盒裝規則中每種盒型的綜合／全原味都會列出（沒賣也是 0），三入盒有用到才列。
    pub box_usage: Vec<BoxSales>,
    /// 結帳方式：依付款方式；外送平台再依平台（銷售方式）分開。
    #[serde(default)]
    pub by_checkout: Vec<CheckoutBucket>,
    /// 時段帳：依結帳時間的小時（多天時各天同一小時合計），只列出有交易的時段。
    #[serde(default)]
    pub by_hour: Vec<HourBucket>,
    /// 逐日統計：key 為營業日（YYYY-MM-DD），只列出有交易的日期。
    #[serde(default)]
    pub by_date: Vec<SummaryBucket>,
    pub by_channel: Vec<SummaryBucket>,
    pub by_payment: Vec<SummaryBucket>,
    pub products: Vec<ProductSales>,
}

/// 交易查詢條件（交易紀錄的分頁清單）。篩選條件同一類為「任一符合」，不同類之間為「同時符合」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxnQuery {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub include_voided: bool,
    /// 搜尋序號／品名／單號／備註（不分大小寫）。
    #[serde(default)]
    pub search: String,
    /// 含任一所選品項（組合商品的內容也算）。
    #[serde(default)]
    pub products: Vec<i64>,
    #[serde(default)]
    pub payments: Vec<String>,
    #[serde(default)]
    pub channels: Vec<String>,
    /// 從第幾筆開始（0 起算）。
    #[serde(default)]
    pub offset: i64,
    /// 每頁筆數（1～500）。
    #[serde(default = "default_page_size")]
    pub limit: i64,
    /// 是否一併回傳篩選選單用的統計（換日期區間時才需要）。
    #[serde(default)]
    pub with_facets: bool,
}

fn default_page_size() -> i64 {
    100
}

/// 一頁交易，加上全部符合條件的筆數與金額。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxnPage {
    pub items: Vec<Transaction>,
    /// 符合條件的筆數（含已刪除，若有勾選顯示已刪除）。
    pub total_count: i64,
    /// 符合條件且未刪除的交易金額合計。
    pub amount: i64,
    /// 符合條件且未刪除的交易中，所選品項的數量合計。
    pub hit_qty: i64,
    pub offset: i64,
    pub limit: i64,
    pub facets: Option<TxnFacets>,
}

/// 查詢期間的統計（不受篩選條件影響），供篩選選單顯示數量。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TxnFacets {
    /// 期間內出現過的品項；數量只計未刪除的交易。
    pub products: Vec<FacetItem>,
    pub payments: Vec<FacetCount>,
    pub channels: Vec<FacetCount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacetItem {
    pub product_id: i64,
    pub name: String,
    pub qty: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacetCount {
    pub code: String,
    pub count: i64,
}
