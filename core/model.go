// Package core 是 POS 核心邏輯：金額計算、資料庫、交易紀錄，與介面無關，可被桌面版或其他工具共用。
//
// 所有金額單位皆為「新台幣元」，以整數儲存，避免浮點誤差。
// 與前端交換的 JSON 一律使用 camelCase 欄位名稱。
package core

import (
	"encoding/json"
	"slices"
	"strings"
)

// Settings 系統設定（門市名稱、機號、收銀員）。
type Settings struct {
	StoreName string `json:"storeName"`
	PosNo     string `json:"posNo"`
	Cashier   string `json:"cashier"`
	// 商品按鍵以簡稱顯示（只影響點單區按鍵；訂單、交易紀錄與報表仍用全名）。
	ShortNames bool `json:"shortNames"`
}

func DefaultSettings() Settings {
	return Settings{StoreName: "我的門市", PosNo: "01", Cashier: "收銀員"}
}

// Category 商品分類（點單區上方的分類按鍵）。
type Category struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color"`
	SortOrder int64  `json:"sortOrder"`
	// 停用的分類不會出現在點單區，但歷史交易仍可查詢。
	Active bool `json:"active"`
	// 此分類的品項可套用 6 入／12 入盒價（甜甜圈、夾心貝、蛋糕、期間限定）。
	Boxable bool `json:"boxable"`
}

// CategoryInput 新增或修改分類時前端送來的資料；ID 為 nil 表示新增。
type CategoryInput struct {
	ID        *int64 `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color"`
	SortOrder int64  `json:"sortOrder"`
	Active    bool   `json:"active"`
	Boxable   bool   `json:"boxable"`
}

// Product 商品（點單區下方的品項按鍵）。
type Product struct {
	ID         int64  `json:"id"`
	CategoryID int64  `json:"categoryId"`
	Name       string `json:"name"`
	Price      int64  `json:"price"`
	// 按鍵顏色；nil 時沿用分類顏色。
	Color     *string `json:"color"`
	SortOrder int64   `json:"sortOrder"`
	Active    bool    `json:"active"`
	// 組合商品（例如「綜合 6 入盒」）每一份要挑選的件數；0 表示一般商品。
	ComboSize int64 `json:"comboSize"`
	// 組合商品可挑選的品項來源分類。
	ComboCategoryIDs []int64 `json:"comboCategoryIds"`
	// 原味：可使用「全原味盒」價格。
	IsPlain bool `json:"isPlain"`
	// 分類內的小標題，例如飲品的「咖啡」「茶類」。
	Group string `json:"group"`
	// 規格（冰熱、大小杯）。有規格時點選商品會先選規格，售價以規格為準。
	Variants []Variant `json:"variants"`
	// 簡稱，例如「繽巧」；空白時按鍵顯示全名。
	ShortName string `json:"shortName"`
	// 門市原有的甜甜圈、夾心貝、蛋糕（Donuts／Shells／Cakes）品名固定，不能修改。
	NameLocked bool `json:"nameLocked"`
}

// Variant 商品規格，例如「冰 L $90」。溫度或尺寸可留空。
type Variant struct {
	Temp  string `json:"temp"`
	Size  string `json:"size"`
	Price int64  `json:"price"`
}

// ProductInput 新增或修改商品時前端送來的資料；ID 為 nil 表示新增。
type ProductInput struct {
	ID               *int64  `json:"id"`
	CategoryID       int64   `json:"categoryId"`
	Name             string  `json:"name"`
	Price            int64   `json:"price"`
	Color            *string `json:"color"`
	SortOrder        int64   `json:"sortOrder"`
	Active           bool    `json:"active"`
	ComboSize        int64   `json:"comboSize"`
	ComboCategoryIDs []int64 `json:"comboCategoryIds"`
	// 原味（可裝全原味盒）只由程式設定（範例商品的「原味糖霜甜甜圈」），
	// 前端送來的值一律忽略，修改商品時也保留原本的設定，避免不小心關掉。
	IsPlain   bool      `json:"-"`
	Group     string    `json:"group"`
	Variants  []Variant `json:"variants"`
	ShortName string    `json:"shortName"`
}

type Catalog struct {
	Categories []Category `json:"categories"`
	Products   []Product  `json:"products"`
}

// BoxPrice 一種盒子的價格，例如 6 入：綜合 $260、全原味 $220。
type BoxPrice struct {
	Size int64 `json:"size"`
	// 綜合盒價格（以基準價計，高於基準價的品項補差價）。
	Price int64 `json:"price"`
	// 全原味盒價格。
	PlainPrice int64 `json:"plainPrice"`
}

// BoxRules 盒裝計價規則（可在「系統設定」調整）。
type BoxRules struct {
	// 基準價：綜合盒以此價格計算，高於此價的品項補差價。
	TierPrice int64      `json:"tierPrice"`
	Boxes     []BoxPrice `json:"boxes"`
	// 代表「三入盒」的包材商品；購物車中的數量＝三入盒個數。
	ThreeBoxProductID *int64 `json:"threeBoxProductId"`
	// 搭配優惠的分類（期間限定）：每顆可搭一杯大杯飲品折抵 PairDiscount 元，無上限。
	// 與盒裝優惠不疊加（系統自動選對客人較划算的組合）。nil 表示不使用。
	PairCategoryID *int64 `json:"pairCategoryId"`
	PairDiscount   int64  `json:"pairDiscount"`
}

// DefaultPairDiscount 搭配優惠每組折抵金額的預設值。
const DefaultPairDiscount = 15

func DefaultBoxRules() BoxRules {
	return BoxRules{
		TierPrice: 47,
		Boxes: []BoxPrice{
			{Size: 12, Price: 460, PlainPrice: 400},
			{Size: 6, Price: 260, PlainPrice: 220},
		},
		PairDiscount: DefaultPairDiscount,
	}
}

// UnmarshalJSON 沒有 pairDiscount 的舊設定視為預設金額。
func (r *BoxRules) UnmarshalJSON(b []byte) error {
	type plain BoxRules
	v := plain{PairDiscount: DefaultPairDiscount}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	*r = BoxRules(v)
	return nil
}

// PackingMode 裝盒模式：auto 自動找出最優惠的裝法；manual 依指定的盒數計算，其餘散裝。
type PackingMode string

const (
	PackingAuto   PackingMode = "auto"
	PackingManual PackingMode = "manual"
)

// MarshalJSON 未設定（或不認得）的模式一律視為自動。
func (m PackingMode) MarshalJSON() ([]byte, error) {
	if m == PackingManual {
		return []byte(`"manual"`), nil
	}
	return []byte(`"auto"`), nil
}

type BoxCount struct {
	Size  int64 `json:"size"`
	Count int64 `json:"count"`
}

// Packing 裝盒方式。三入盒個數不在這裡，以購物車中「三入盒」包材的數量為準。
type Packing struct {
	Mode   PackingMode `json:"mode"`
	Counts []BoxCount  `json:"counts"`
}

// BoxResult 一個盒子的計價結果。
type BoxResult struct {
	Size int64 `json:"size"`
	// mixed 綜合、plain 全原味、three 三入盒（散裝價）。
	Kind string `json:"kind"`
	// 盒內品項實收金額。
	Price int64 `json:"price"`
	// 盒內品項原價合計。
	Original int64            `json:"original"`
	Discount int64            `json:"discount"`
	Items    []ComboComponent `json:"items"`
}

// PackPlan 整筆交易的盒裝計價結果。
type PackPlan struct {
	Boxes       []BoxResult `json:"boxes"`
	LooseQty    int64       `json:"looseQty"`
	EligibleQty int64       `json:"eligibleQty"`
	Original    int64       `json:"original"`
	Charged     int64       `json:"charged"`
	Discount    int64       `json:"discount"`
}

// ComboComponent 組合商品內挑選的單一品項（每一份的內容）。
type ComboComponent struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	Qty       int64  `json:"qty"`
}

// DraftLine 尚未入帳的明細（由前端購物車送出）。
//
// 名稱與單價為點選當下的快照，日後商品改價也不會影響已記錄的交易。
type DraftLine struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	UnitPrice int64  `json:"unitPrice"`
	Qty       int64  `json:"qty"`
	// 本項折扣金額（元）。招待品項會被忽略並視為全額折扣。
	Discount int64 `json:"discount"`
	// 招待（免費贈送）。
	IsComp     bool             `json:"isComp"`
	ComboSize  int64            `json:"comboSize"`
	Components []ComboComponent `json:"components"`
}

// OrderDraft 一筆待結帳（或待修改）的交易內容。
type OrderDraft struct {
	Lines []DraftLine `json:"lines"`
	// 整筆折扣金額（元），在各項小計與盒裝優惠之後扣除。
	OrderDiscount int64   `json:"orderDiscount"`
	Packing       Packing `json:"packing"`
	// 銷售方式代碼，例如 takeout、ubereats、foodpanda。
	Channel string `json:"channel"`
	// 付款方式代碼，例如 cash、card、mall。只用一種付款方式時填這個即可。
	Payment string `json:"payment"`
	// 多種付款方式（例如點數折抵 20 + 現金 80）。有填時以這裡為準，各筆合計需等於應收金額。
	Payments []PaymentPart `json:"payments"`
	// 對應的百貨 POS 單號（選填，方便對帳）。
	RefNo string `json:"refNo"`
	Note  string `json:"note"`
}

// PaymentPart 一筆交易中的一種付款方式與金額。
type PaymentPart struct {
	Method string `json:"method"`
	Amount int64  `json:"amount"`
}

// TxnLine 已計算金額的明細。
type TxnLine struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	UnitPrice int64  `json:"unitPrice"`
	Qty       int64  `json:"qty"`
	// 實際折扣金額（招待時等於原價）。
	Discount   int64            `json:"discount"`
	IsComp     bool             `json:"isComp"`
	ComboSize  int64            `json:"comboSize"`
	Components []ComboComponent `json:"components"`
	// 原價小計 = 單價 × 數量。
	Gross int64 `json:"gross"`
	// 折扣後小計。
	LineTotal int64 `json:"lineTotal"`
}

type TxnStatus string

const (
	StatusCompleted TxnStatus = "completed"
	StatusVoided    TxnStatus = "voided"
)

func parseStatus(s string) TxnStatus {
	if s == string(StatusVoided) {
		return StatusVoided
	}
	return StatusCompleted
}

// Transaction 一筆已記錄的交易。
type Transaction struct {
	ID int64 `json:"id"`
	// 交易序號，例如 20261203-0007。
	TxnNo string `json:"txnNo"`
	// 營業日 YYYY-MM-DD。
	BusinessDate string    `json:"businessDate"`
	CreatedAt    string    `json:"createdAt"`
	UpdatedAt    string    `json:"updatedAt"`
	Status       TxnStatus `json:"status"`
	Channel      string    `json:"channel"`
	// 主要付款方式（金額最大的一種）。
	Payment string `json:"payment"`
	// 各付款方式與金額，合計等於應收金額。
	Payments []PaymentPart `json:"payments"`
	RefNo    string        `json:"refNo"`
	Note     string        `json:"note"`
	Cashier  string        `json:"cashier"`
	PosNo    string        `json:"posNo"`
	// 原價合計。
	Subtotal int64 `json:"subtotal"`
	// 各項折扣與招待合計（不含整筆折扣）。
	LineDiscount int64 `json:"lineDiscount"`
	// 盒裝優惠合計。
	BoxDiscount int64 `json:"boxDiscount"`
	// 搭配優惠（期間限定＋大杯飲品）合計。
	PairDiscount  int64 `json:"pairDiscount"`
	OrderDiscount int64 `json:"orderDiscount"`
	// 全部折扣 = 各項折扣 + 盒裝優惠 + 搭配優惠 + 整筆折扣。
	DiscountTotal int64 `json:"discountTotal"`
	// 應收金額。
	Total      int64       `json:"total"`
	ItemQty    int64       `json:"itemQty"`
	Lines      []TxnLine   `json:"lines"`
	Packing    Packing     `json:"packing"`
	Boxes      []BoxResult `json:"boxes"`
	VoidReason string      `json:"voidReason"`
	EditCount  int64       `json:"editCount"`
}

// PaymentParts 各付款方式與金額；舊資料沒有拆分時視為單一付款方式付清。
func (t *Transaction) PaymentParts() []PaymentPart {
	if len(t.Payments) == 0 {
		return []PaymentPart{{Method: t.Payment, Amount: t.Total}}
	}
	return t.Payments
}

// AuditEntry 交易異動紀錄（建立、修改、刪除、還原）。
type AuditEntry struct {
	ID    int64 `json:"id"`
	TxnID int64 `json:"txnId"`
	// create、update、void、restore。
	Action  string `json:"action"`
	Reason  string `json:"reason"`
	At      string `json:"at"`
	Cashier string `json:"cashier"`
	// 異動前的交易內容（create 時為 nil）。
	Before *Transaction `json:"before"`
}

type SummaryBucket struct {
	Key    string `json:"key"`
	Count  int64  `json:"count"`
	Amount int64  `json:"amount"`
}

type ProductSales struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	Qty       int64  `json:"qty"`
	CompQty   int64  `json:"compQty"`
	Amount    int64  `json:"amount"`
}

// PlatformPayment 付款方式代碼「外送平台」（與 ui/js/config.js 的 PAYMENTS 相同）。
const PlatformPayment = "platform"

// NoBoxDealChannels 不適用盒裝優惠的銷售方式（外送平台）：不論幾顆都以單點價計算。
var NoBoxDealChannels = []string{"ubereats", "foodpanda"}

// BoxDealApplies 這個銷售方式是否適用盒裝優惠（與期間限定搭配優惠）。
func BoxDealApplies(channel string) bool {
	return !slices.Contains(NoBoxDealChannels, strings.TrimSpace(channel))
}

// PairDrinkSize 搭配優惠的飲品尺寸（大杯）。
const PairDrinkSize = "L"

// VariantName 飲品規格的品名，例如「拿鐵（冰・L）」（與前端 store.js 的 variantName 相同）。
func VariantName(name string, v Variant) string {
	var spec []string
	for _, x := range []string{v.Temp, v.Size} {
		if x != "" {
			spec = append(spec, x)
		}
	}
	if len(spec) == 0 {
		return name
	}
	return name + "（" + strings.Join(spec, "・") + "）"
}

// BoxSales 盒裝銷售統計。
type BoxSales struct {
	// 例如 12-mixed、6-plain、3-three。
	Key  string `json:"key"`
	Size int64  `json:"size"`
	// mixed 綜合、plain 全原味、three 三入盒。
	Kind string `json:"kind"`
	// 盒數。
	Count int64 `json:"count"`
	// 盒內品項實收金額（盒價）。
	Amount int64 `json:"amount"`
	// 盒裝優惠金額。
	Discount int64 `json:"discount"`
}

// CheckoutBucket 結帳方式統計：Channel 只在外送平台時有值（例如 ubereats）。
type CheckoutBucket struct {
	Payment string `json:"payment"`
	Channel string `json:"channel"`
	Count   int64  `json:"count"`
	Amount  int64  `json:"amount"`
}

// HourBucket 時段帳：Hour 為 0–23（例如 14 表示 14:00–14:59）。
type HourBucket struct {
	Hour int64 `json:"hour"`
	// 結帳筆數。
	Count int64 `json:"count"`
	// 細項總個數（件數）。
	ItemQty int64 `json:"itemQty"`
	Amount  int64 `json:"amount"`
}

// DailySummary 日報表（不含已刪除交易）。
type DailySummary struct {
	// 開始日期（單日報表即為該日）。
	BusinessDate string `json:"businessDate"`
	// 結束日期（含）；單日報表與開始日期相同。
	EndDate       string `json:"endDate"`
	TxnCount      int64  `json:"txnCount"`
	VoidedCount   int64  `json:"voidedCount"`
	ItemQty       int64  `json:"itemQty"`
	Subtotal      int64  `json:"subtotal"`
	DiscountTotal int64  `json:"discountTotal"`
	Total         int64  `json:"total"`
	CompQty       int64  `json:"compQty"`
	BoxDiscount   int64  `json:"boxDiscount"`
	// 搭配優惠（期間限定＋大杯飲品）合計。
	PairDiscount int64 `json:"pairDiscount"`
	// 盒裝銷售：盒裝規則中每種盒型的綜合／全原味都會列出（沒賣也是 0），三入盒有用到才列。
	BoxUsage []BoxSales `json:"boxUsage"`
	// 結帳方式：依付款方式；外送平台再依平台（銷售方式）分開。
	ByCheckout []CheckoutBucket `json:"byCheckout"`
	// 時段帳：依結帳時間的小時（多天時各天同一小時合計），只列出有交易的時段。
	ByHour []HourBucket `json:"byHour"`
	// 逐日統計：key 為營業日（YYYY-MM-DD），只列出有交易的日期。
	ByDate    []SummaryBucket `json:"byDate"`
	ByChannel []SummaryBucket `json:"byChannel"`
	ByPayment []SummaryBucket `json:"byPayment"`
	Products  []ProductSales  `json:"products"`
}

// TxnQuery 交易查詢條件（交易紀錄的分頁清單）。篩選條件同一類為「任一符合」，不同類之間為「同時符合」。
type TxnQuery struct {
	From          string `json:"from"`
	To            string `json:"to"`
	IncludeVoided bool   `json:"includeVoided"`
	// 搜尋序號／品名／單號／備註（不分大小寫）。
	Search string `json:"search"`
	// 含任一所選品項（組合商品的內容也算）。
	Products []int64  `json:"products"`
	Payments []string `json:"payments"`
	Channels []string `json:"channels"`
	// 從第幾筆開始（0 起算）。
	Offset int64 `json:"offset"`
	// 每頁筆數（1～500，未指定時 100）。
	Limit int64 `json:"limit"`
	// 是否一併回傳篩選選單用的統計（換日期區間時才需要）。
	WithFacets bool `json:"withFacets"`
}

// UnmarshalJSON 沒有指定每頁筆數時預設 100 筆。
func (q *TxnQuery) UnmarshalJSON(b []byte) error {
	type plain TxnQuery
	p := plain{Limit: 100}
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*q = TxnQuery(p)
	return nil
}

// TxnPage 一頁交易，加上全部符合條件的筆數與金額。
type TxnPage struct {
	Items []Transaction `json:"items"`
	// 符合條件的筆數（含已刪除，若有勾選顯示已刪除）。
	TotalCount int64 `json:"totalCount"`
	// 符合條件且未刪除的交易金額合計。
	Amount int64 `json:"amount"`
	// 符合條件且未刪除的交易中，所選品項的數量合計。
	HitQty int64      `json:"hitQty"`
	Offset int64      `json:"offset"`
	Limit  int64      `json:"limit"`
	Facets *TxnFacets `json:"facets"`
}

// TxnFacets 查詢期間的統計（不受篩選條件影響），供篩選選單顯示數量。
type TxnFacets struct {
	// 期間內出現過的品項；數量只計未刪除的交易。
	Products []FacetItem  `json:"products"`
	Payments []FacetCount `json:"payments"`
	Channels []FacetCount `json:"channels"`
}

type FacetItem struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	Qty       int64  `json:"qty"`
}

type FacetCount struct {
	Code  string `json:"code"`
	Count int64  `json:"count"`
}
