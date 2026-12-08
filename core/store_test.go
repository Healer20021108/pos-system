package core

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func at(d, h int) time.Time {
	return time.Date(2026, 12, d, h, 0, 0, 0, time.Local)
}

// must 測試輔助：有錯誤就讓測試失敗（panic 會標出出錯的那一行）。
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func mustErr(t *testing.T, err error, msg string) {
	t.Helper()
	if err == nil {
		t.Fatal(msg)
	}
}

func openMem(t *testing.T) *Store {
	t.Helper()
	s := must(OpenInMemory())
	t.Cleanup(func() { s.Close() })
	return s
}

func rawMemDB(t *testing.T) *sql.DB {
	t.Helper()
	db := must(sql.Open("sqlite", ":memory:"+pragmas))
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return db
}

func exec(t *testing.T, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

// v01DB 建立一個 v0.1 格式、含範例商品的資料庫
func v01DB(t *testing.T, withTxn bool) *sql.DB {
	db := rawMemDB(t)
	exec(t, db, migrations[0])
	for i, name := range []string{"Ring", "Shell", "Cake", "Mini", "禮盒", "飲品"} {
		exec(t, db, "INSERT INTO categories(id, name, color, sort_order) VALUES (?1, ?2, '#c0504d', ?1)", i+1, name)
	}
	exec(t, db, `INSERT INTO products(id, category_id, name, price) VALUES (1, 1, '原味糖霜', 45);
		 INSERT INTO products(id, category_id, name, price, combo_size, combo_category_ids)
		   VALUES (2, 5, '綜合6入盒', 300, 6, '[1,2,3]');`)
	if withTxn {
		exec(t, db, `INSERT INTO transactions(id, txn_no, business_date, seq, created_at, updated_at, status,
			   channel, payment, cashier, pos_no, subtotal, line_discount, order_discount,
			   discount_total, total, item_qty)
			 VALUES (1, '20260101-0001', '2026-01-01', 1, '2026-01-01 10:00:00', '2026-01-01 10:00:00',
			   'completed', 'takeout', 'cash', 'A', '01', 45, 0, 0, 0, 45, 1);
			 INSERT INTO transaction_lines VALUES (1, 1, 1, '原味糖霜', 45, 1, 0, 0, 0, '[]', 45, 45);`)
	}
	exec(t, db, "PRAGMA user_version = 1")
	return db
}

func findProduct(t *testing.T, c Catalog, name string) Product {
	t.Helper()
	for _, p := range c.Products {
		if p.Name == name {
			return p
		}
	}
	t.Fatalf("找不到商品 %s", name)
	return Product{}
}

func TestUpgradeReplacesUntouchedV01SampleCatalog(t *testing.T) {
	// 沒有交易：舊範例直接換成門市菜單
	s := must(initStore(v01DB(t, false)))
	c := must(s.Catalog())
	if c.Categories[0].Name != "甜甜圈" {
		t.Fatalf("第一個分類：%s", c.Categories[0].Name)
	}
	for _, p := range c.Products {
		if p.Name == "綜合6入盒" {
			t.Fatal("舊範例商品應已移除")
		}
	}
	if must(s.BoxRules()).ThreeBoxProductID == nil {
		t.Fatal("應設定三入盒商品")
	}

	// 已有交易：舊範例停用、保留編號，新菜單排在前面
	s = must(initStore(v01DB(t, true)))
	c = must(s.Catalog())
	if old := findProduct(t, c, "綜合6入盒"); old.Active {
		t.Fatal("舊範例商品應停用")
	}
	var active []Category
	for _, x := range c.Categories {
		if x.Active {
			active = append(active, x)
		}
	}
	if active[0].Name != "甜甜圈" {
		t.Fatalf("啟用中的第一個分類：%s", active[0].Name)
	}
	for _, p := range c.Products {
		if p.Active && p.ID <= 2 {
			t.Fatalf("舊商品不應啟用：%+v", p)
		}
	}
	old := must(s.ListTransactions("2026-01-01", true))
	if len(old) != 1 {
		t.Fatalf("歷史交易：%d", len(old))
	}
	// 舊交易補上單一付款方式
	if !slices.Equal(old[0].Payments, []PaymentPart{{Method: old[0].Payment, Amount: old[0].Total}}) {
		t.Fatalf("舊交易付款方式：%+v", old[0].Payments)
	}

	// 店家改過的分類不會被替換
	db := v01DB(t, false)
	exec(t, db, "UPDATE categories SET name = '甜甜圈' WHERE id = 1")
	s = must(initStore(db))
	findProduct(t, must(s.Catalog()), "綜合6入盒")
}

func simpleDraft(t *testing.T, s *Store, qty int64) OrderDraft {
	t.Helper()
	for _, p := range must(s.Catalog()).Products {
		if len(p.Variants) == 0 {
			return OrderDraft{
				Lines:   []DraftLine{{ProductID: p.ID, Name: p.Name, UnitPrice: p.Price, Qty: qty}},
				Channel: "takeout",
				Payment: "cash",
			}
		}
	}
	t.Fatal("沒有可用的商品")
	return OrderDraft{}
}

func TestFreshDBHasSampleCatalogAndSettings(t *testing.T) {
	s := openMem(t)
	cat := must(s.Catalog())
	if len(cat.Categories) != 8 {
		t.Fatalf("分類數：%d", len(cat.Categories))
	}
	boxable, plain := 0, 0
	for _, c := range cat.Categories {
		if c.Boxable {
			boxable++
		}
	}
	for _, p := range cat.Products {
		if p.IsPlain {
			plain++
		}
	}
	if boxable != 4 || plain != 1 {
		t.Fatalf("可裝盒分類 %d、原味 %d", boxable, plain)
	}
	latte := findProduct(t, cat, "拿鐵")
	if len(latte.Variants) != 4 || latte.Price != 95 || latte.Group != "咖啡" {
		t.Fatalf("拿鐵（有規格時顯示最低價）：%+v", latte)
	}
	rules := must(s.BoxRules())
	three := findProduct(t, cat, "三入盒")
	if rules.ThreeBoxProductID == nil || *rules.ThreeBoxProductID != three.ID {
		t.Fatal("三入盒商品不正確")
	}
	if st := must(s.Settings()); st != DefaultSettings() {
		t.Fatalf("預設設定：%+v", st)
	}
}

func TestCheckoutNumbersResetPerDay(t *testing.T) {
	s := openMem(t)
	d := simpleDraft(t, s, 2)
	a := must(s.Checkout(d, at(3, 10)))
	b := must(s.Checkout(d, at(3, 11)))
	c := must(s.Checkout(d, at(4, 9)))
	if a.TxnNo != "20261203-0001" || b.TxnNo != "20261203-0002" || c.TxnNo != "20261204-0001" {
		t.Fatalf("序號：%s %s %s", a.TxnNo, b.TxnNo, c.TxnNo)
	}
	if len(a.Lines) != 1 || a.Total != a.Lines[0].UnitPrice*2 {
		t.Fatalf("交易內容：%+v", a)
	}
	if n := len(must(s.ListTransactions("2026-12-03", false))); n != 2 {
		t.Fatalf("當日筆數：%d", n)
	}
}

func TestRangeListingAndSummary(t *testing.T) {
	s := openMem(t)
	d := simpleDraft(t, s, 2)
	a := must(s.Checkout(d, at(1, 10)))
	must(s.Checkout(d, at(3, 10)))
	c := must(s.Checkout(d, at(3, 11)))
	must(s.Checkout(d, at(5, 9)))
	must(s.VoidTransaction(c.ID, "測試交易", at(3, 12)))

	// 依日期、序號由新到舊，明細一併帶出
	list := must(s.ListTransactionsBetween("2026-12-01", "2026-12-03", true))
	var nos []string
	for _, x := range list {
		nos = append(nos, x.TxnNo)
		if len(x.Lines) != 1 || x.Lines[0].Qty != 2 {
			t.Fatalf("明細：%+v", x.Lines)
		}
	}
	if !slices.Equal(nos, []string{"20261203-0002", "20261203-0001", "20261201-0001"}) {
		t.Fatalf("順序：%v", nos)
	}
	if n := len(must(s.ListTransactionsBetween("2026-12-01", "2026-12-03", false))); n != 2 {
		t.Fatalf("不含已刪除：%d", n)
	}

	// 期間報表：不含已刪除，附逐日統計
	sum := must(s.SummaryBetween("2026-12-01", "2026-12-05"))
	if sum.BusinessDate != "2026-12-01" || sum.EndDate != "2026-12-05" {
		t.Fatalf("期間：%s～%s", sum.BusinessDate, sum.EndDate)
	}
	if sum.TxnCount != 3 || sum.VoidedCount != 1 || sum.Total != a.Total*3 || sum.Products[0].Qty != 6 {
		t.Fatalf("報表：%+v", sum)
	}
	want := []SummaryBucket{{"2026-12-01", 1, a.Total}, {"2026-12-03", 1, a.Total}, {"2026-12-05", 1, a.Total}}
	if !slices.Equal(sum.ByDate, want) {
		t.Fatalf("逐日：%+v", sum.ByDate)
	}

	// 單日報表沿用同一套計算
	day := must(s.DailySummary("2026-12-03"))
	if day.EndDate != "2026-12-03" || day.TxnCount != 1 || day.VoidedCount != 1 {
		t.Fatalf("單日報表：%+v", day)
	}

	// 區間檢查
	_, err := s.ListTransactionsBetween("2026-12-05", "2026-12-01", true)
	mustErr(t, err, "開始晚於結束")
	_, err = s.ListTransactionsBetween("2026-12-1", "2026-12-05", true)
	mustErr(t, err, "日期未補零")
	_, err = s.SummaryBetween("2025-01-01", "2026-12-31")
	mustErr(t, err, "超過 366 天")
	must(s.SummaryBetween("2025-12-31", "2026-12-31")) // 366 天
}

func TestUpdateKeepsNumberAndRecordsAudit(t *testing.T) {
	s := openMem(t)
	tx := must(s.Checkout(simpleDraft(t, s, 1), at(3, 10)))
	d := simpleDraft(t, s, 3)
	d.Payment = "card"
	_, err := s.UpdateTransaction(tx.ID, d, "", at(3, 12))
	mustErr(t, err, "修改必須有原因")
	u := must(s.UpdateTransaction(tx.ID, d, "數量輸入錯誤", at(3, 12)))
	if u.TxnNo != tx.TxnNo || u.CreatedAt != tx.CreatedAt || u.ItemQty != 3 || u.Payment != "card" || u.EditCount != 1 {
		t.Fatalf("修改後：%+v", u)
	}
	log := must(s.AuditLog(tx.ID))
	if len(log) != 2 || log[1].Action != "update" || log[1].Reason != "數量輸入錯誤" || log[1].Before.ItemQty != 1 {
		t.Fatalf("異動紀錄：%+v", log)
	}
	if log[0].Before != nil {
		t.Fatal("建立時沒有異動前內容")
	}
}

func TestVoidExcludesFromSummaryAndCanRestore(t *testing.T) {
	s := openMem(t)
	a := must(s.Checkout(simpleDraft(t, s, 1), at(3, 10)))
	b := must(s.Checkout(simpleDraft(t, s, 2), at(3, 11)))
	_, err := s.VoidTransaction(a.ID, " ", at(3, 12))
	mustErr(t, err, "刪除必須有原因")
	v := must(s.VoidTransaction(a.ID, "客人取消", at(3, 12)))
	if v.Status != StatusVoided {
		t.Fatalf("狀態：%s", v.Status)
	}
	_, err = s.VoidTransaction(a.ID, "再刪一次", at(3, 12))
	mustErr(t, err, "不可重複刪除")
	_, err = s.UpdateTransaction(a.ID, simpleDraft(t, s, 1), "x", at(3, 12))
	mustErr(t, err, "已刪除的交易不能修改")

	sum := must(s.DailySummary("2026-12-03"))
	if sum.TxnCount != 1 || sum.VoidedCount != 1 || sum.Total != b.Total || sum.ByPayment[0].Key != "cash" {
		t.Fatalf("報表：%+v", sum)
	}
	if len(must(s.ListTransactions("2026-12-03", false))) != 1 || len(must(s.ListTransactions("2026-12-03", true))) != 2 {
		t.Fatal("清單筆數不正確")
	}
	r := must(s.RestoreTransaction(a.ID, at(3, 13)))
	if r.Status != StatusCompleted || must(s.DailySummary("2026-12-03")).TxnCount != 2 {
		t.Fatal("還原失敗")
	}
}

func lineOf(t *testing.T, s *Store, name string, qty int64) DraftLine {
	p := findProduct(t, must(s.Catalog()), name)
	return DraftLine{ProductID: p.ID, Name: p.Name, UnitPrice: p.Price, Qty: qty}
}

func TestCheckoutAppliesBoxPricingAndReportsUsage(t *testing.T) {
	s := openMem(t)
	d := simpleDraft(t, s, 1)
	// 6 原味 + 5 巧克力糖霜 + 1 可可餅乾 → 12 入綜合 $460 + 差價 $10
	d.Lines = []DraftLine{
		lineOf(t, s, "原味糖霜甜甜圈", 6),
		lineOf(t, s, "巧克力糖霜甜甜圈", 5),
		lineOf(t, s, "可可餅乾甜甜圈", 1),
		lineOf(t, s, "6入袋", 1),
	}
	tx := must(s.Checkout(d, at(3, 10)))
	if tx.Subtotal != 6*42+5*47+57+3 || tx.Total != 470+3 || tx.BoxDiscount != tx.Subtotal-3-470 ||
		len(tx.Boxes) != 1 || tx.Boxes[0].Size != 12 || tx.DiscountTotal != tx.BoxDiscount {
		t.Fatalf("盒裝計價：%+v", tx)
	}

	// 指定兩盒 6 入 → $220 + $270
	d.Packing = Packing{Mode: PackingManual, Counts: []BoxCount{{Size: 6, Count: 2}}}
	u := must(s.UpdateTransaction(tx.ID, d, "客人要分兩盒", at(3, 11)))
	if u.Total != 220+270+3 || u.Packing.Mode != PackingManual || len(must(s.GetTransaction(tx.ID)).Boxes) != 2 {
		t.Fatalf("指定盒數：%+v", u)
	}

	// 盒裝規則的盒型都列出（12 入、6 入 × 綜合、全原味），沒賣的為 0；
	// 金額為盒價（兩盒 $220 + $270），優惠合計等於盒裝優惠
	sum := must(s.DailySummary("2026-12-03"))
	var keys []string
	var count, amount, discount int64
	for _, b := range sum.BoxUsage {
		keys = append(keys, b.Key)
		count += b.Count
		amount += b.Amount
		discount += b.Discount
	}
	if !slices.Equal(keys, []string{"12-mixed", "12-plain", "6-mixed", "6-plain"}) || count != 2 ||
		amount != 220+270 || discount != u.BoxDiscount || sum.BoxDiscount != u.BoxDiscount {
		t.Fatalf("盒裝銷售：%+v", sum.BoxUsage)
	}

	// 飲品規格與包材不參與盒裝
	d2 := simpleDraft(t, s, 1)
	latte := lineOf(t, s, "拿鐵", 1)
	latte.Name = "拿鐵（冰）L"
	latte.UnitPrice = 110
	d2.Lines = []DraftLine{latte, lineOf(t, s, "巧克力糖霜甜甜圈", 5)}
	t2 := must(s.Checkout(d2, at(3, 12)))
	if t2.BoxDiscount != 0 || t2.Total != 110+235 {
		t.Fatalf("飲品不裝盒：%+v", t2)
	}
}

func TestBoxRulesValidation(t *testing.T) {
	s := openMem(t)
	r := must(s.BoxRules())
	r.Boxes[1].Price = 250
	if got := must(s.SaveBoxRules(r)); got.Boxes[1].Price != 250 {
		t.Fatalf("儲存後：%+v", got)
	}
	r.Boxes = append(r.Boxes, BoxPrice{Size: 6, Price: 1, PlainPrice: 1})
	_, err := s.SaveBoxRules(r)
	mustErr(t, err, "重複的入數")
	r.Boxes = r.Boxes[:len(r.Boxes)-1]
	missing := int64(99999)
	r.ThreeBoxProductID = &missing
	_, err = s.SaveBoxRules(r)
	mustErr(t, err, "三入盒商品不存在")
	r.ThreeBoxProductID = nil
	r.TierPrice = 0
	_, err = s.SaveBoxRules(r)
	mustErr(t, err, "基準價需大於 0")
}

func TestCatalogAndSettingsValidation(t *testing.T) {
	s := openMem(t)
	c := must(s.SaveCategory(CategoryInput{Name: " 季節限定 ", Color: "#AABBCC", SortOrder: 9, Active: true}))
	if c.Name != "季節限定" || c.Color != "#aabbcc" {
		t.Fatalf("分類：%+v", c)
	}
	p := ProductInput{CategoryID: c.ID, Name: "聖誕限定", Price: 60, Active: true, ShortName: " 聖誕 "}
	saved := must(s.SaveProduct(p))
	if saved.ShortName != "聖誕" {
		t.Fatalf("簡稱：%q", saved.ShortName)
	}
	p.ShortName = "一二三四五六七"
	_, err := s.SaveProduct(p)
	mustErr(t, err, "簡稱最多 6 個字")
	p.ShortName = "聖誕"
	p.ID = &saved.ID
	p.Price = -1
	_, err = s.SaveProduct(p)
	mustErr(t, err, "售價不可為負數")
	p.Price = 65
	p.ComboSize = 4
	_, err = s.SaveProduct(p)
	mustErr(t, err, "組合需指定來源分類")
	p.ComboCategoryIDs = []int64{c.ID}
	if got := must(s.SaveProduct(p)); got.ComboSize != 4 {
		t.Fatalf("組合件數：%d", got.ComboSize)
	}
	p.CategoryID = 9999
	_, err = s.SaveProduct(p)
	mustErr(t, err, "分類不存在")
	_, err = s.SaveCategory(CategoryInput{Name: "x", Color: "red"})
	mustErr(t, err, "顏色格式")

	st := must(s.Settings())
	if st.ShortNames {
		t.Fatal("預設以全名顯示")
	}
	st.Cashier = "林小明"
	st.ShortNames = true
	got := must(s.SaveSettings(st))
	if got.Cashier != "林小明" || !got.ShortNames {
		t.Fatalf("設定：%+v", got)
	}
	st.PosNo = ""
	_, err = s.SaveSettings(st)
	mustErr(t, err, "機號必填")
}

func TestSampleCatalogHasShortNames(t *testing.T) {
	s := openMem(t)
	c := must(s.Catalog())
	for name, want := range map[string]string{"繽紛巧克力甜甜圈": "繽巧", "草莓糖霜甜甜圈": "草O", "靜岡抹茶蛋糕": "抹蛋", "拿鐵": ""} {
		if got := findProduct(t, c, name).ShortName; got != want {
			t.Errorf("%s 簡稱 %q，應為 %q", name, got, want)
		}
	}
	named := 0
	for _, p := range c.Products {
		if p.ShortName != "" {
			named++
		}
	}
	if named != len(ShortNames) {
		t.Fatalf("有簡稱的商品 %d 個", named)
	}
}

func TestUpgradeFillsShortNamesWithoutOverwriting(t *testing.T) {
	// 模擬 v2 資料庫：門市菜單已存在（還沒有簡稱欄位），其中一項名稱被改過
	db := rawMemDB(t)
	s := &Store{db: db}
	must(s.migrate())
	if err := insertSampleCatalog(s); err != nil {
		t.Fatal(err)
	}
	exec(t, db, `UPDATE products SET name = '自訂甜甜圈' WHERE name = '抹茶甜甜圈';
		 ALTER TABLE products DROP COLUMN short_name;
		 ALTER TABLE transactions DROP COLUMN payments_json;
		 ALTER TABLE transactions DROP COLUMN pair_discount;`)
	exec(t, db, "PRAGMA user_version = 2")
	s = must(initStore(db))
	short := func(name string) string { return findProduct(t, must(s.Catalog()), name).ShortName }
	if short("原味糖霜甜甜圈") != "原味" {
		t.Fatal("升級時應填入預設簡稱")
	}
	if short("自訂甜甜圈") != "" {
		t.Fatal("改過名稱的商品不填")
	}
	// 已設定的簡稱不會被覆蓋
	exec(t, db, "UPDATE products SET short_name = '自己取' WHERE name = '花生糖霜甜甜圈'")
	if err := s.fillDefaultShortNames(); err != nil {
		t.Fatal(err)
	}
	if short("花生糖霜甜甜圈") != "自己取" {
		t.Fatal("已設定的簡稱不應被覆蓋")
	}
}

func TestPlainFlagIsFixedInCode(t *testing.T) {
	s := openMem(t)
	plainNames := func() []string {
		var out []string
		for _, p := range must(s.Catalog()).Products {
			if p.IsPlain {
				out = append(out, p.Name)
			}
		}
		return out
	}
	if !slices.Equal(plainNames(), []string{PlainDonut}) {
		t.Fatalf("原味：%v", plainNames())
	}
	// 前端送來的 isPlain 一律忽略：修改時保留原本設定，新增時不是原味
	input := func(p Product, plain bool) ProductInput {
		raw := fmt.Sprintf(`{"id": %d, "categoryId": %d, "name": %q, "price": %d, "color": null, "sortOrder": %d,
			"active": true, "comboSize": 0, "comboCategoryIds": [], "isPlain": %t, "group": %q,
			"variants": [], "shortName": %q}`, p.ID, p.CategoryID, p.Name, p.Price, p.SortOrder, plain, p.Group, p.ShortName)
		var in ProductInput
		if err := json.Unmarshal([]byte(raw), &in); err != nil {
			t.Fatal(err)
		}
		return in
	}
	c := must(s.Catalog())
	plain := findProduct(t, c, PlainDonut)
	other := findProduct(t, c, "抹茶甜甜圈")
	must(s.SaveProduct(input(plain, false)))
	must(s.SaveProduct(input(other, true)))
	n := input(other, true)
	n.ID = nil
	n.Name = "新口味甜甜圈"
	n.ShortName = ""
	must(s.SaveProduct(n))
	if !slices.Equal(plainNames(), []string{PlainDonut}) {
		t.Fatalf("原味：%v", plainNames())
	}

	// 舊版在設定中取消過原味：升級時補回
	exec(t, s.db, `UPDATE products SET is_plain = 0;
		 UPDATE settings SET value = json_remove(value, '$.pairCategoryId', '$.pairDiscount') WHERE key = 'box_rules';
		 ALTER TABLE transactions DROP COLUMN payments_json;
		 ALTER TABLE transactions DROP COLUMN pair_discount;`)
	exec(t, s.db, "PRAGMA user_version = 3")
	s = must(initStore(s.db))
	if !slices.Equal(plainNames(), []string{PlainDonut}) {
		t.Fatalf("升級後原味：%v", plainNames())
	}
	// 升級時搭配優惠指向「期間限定」、每組 $15
	rules := must(s.BoxRules())
	var limitedID int64
	for _, c := range must(s.Catalog()).Categories {
		if c.Name == "期間限定" {
			limitedID = c.ID
		}
	}
	if rules.PairCategoryID == nil || *rules.PairCategoryID != limitedID || rules.PairDiscount != 15 {
		t.Fatalf("升級後搭配優惠：%+v", rules)
	}
}

func TestPairDiscountIsStoredAndReported(t *testing.T) {
	s := openMem(t)
	catalog := must(s.Catalog())
	if len(must(s.PricingContext()).PairItems) == 0 {
		t.Fatal("應有搭配優惠的期間限定商品")
	}
	lim := findProduct(t, catalog, "焦糖麋鹿")
	latte := findProduct(t, catalog, "拿鐵")
	var big Variant
	for _, v := range latte.Variants {
		if v.Size == "L" && v.Temp == "冰" {
			big = v
		}
	}
	d := OrderDraft{
		Lines: []DraftLine{
			{ProductID: lim.ID, Name: lim.Name, UnitPrice: lim.Price, Qty: 2},
			{ProductID: latte.ID, Name: VariantName(latte.Name, big), UnitPrice: big.Price, Qty: 2},
		},
		Channel: "takeout",
		Payment: "cash",
	}
	tx := must(s.Checkout(d, at(3, 10)))
	if tx.PairDiscount != 30 || tx.Total != lim.Price*2+big.Price*2-30 {
		t.Fatalf("搭配優惠：%+v", tx)
	}
	if got := must(s.GetTransaction(tx.ID)); got.PairDiscount != 30 {
		t.Fatalf("讀回：%d", got.PairDiscount)
	}
	if sum := must(s.SummaryBetween(tx.BusinessDate, tx.BusinessDate)); sum.PairDiscount != 30 {
		t.Fatalf("報表：%d", sum.PairDiscount)
	}
}

func TestSummaryByCheckoutAndHour(t *testing.T) {
	s := openMem(t)
	order := func(channel, payment string, qty int64, h, m int) Transaction {
		d := simpleDraft(t, s, qty)
		d.Channel = channel
		d.Payment = payment
		return must(s.Checkout(d, time.Date(2026, 12, 5, h, m, 0, 0, time.Local)))
	}
	a := order("takeout", "cash", 1, 10, 5)
	b := order("takeout", "cash", 2, 10, 59)
	c := order("ubereats", "platform", 3, 11, 0)
	e := order("foodpanda", "platform", 1, 14, 30)
	f := order("takeout", "card", 1, 14, 45)
	// 已刪除的不計入
	v := order("takeout", "cash", 5, 14, 50)
	must(s.VoidTransaction(v.ID, "測試", at(5, 15)))

	sum := must(s.DailySummary("2026-12-05"))
	wantCo := []CheckoutBucket{
		{"card", "", 1, f.Total},
		{"cash", "", 2, a.Total + b.Total},
		{"platform", "foodpanda", 1, e.Total},
		{"platform", "ubereats", 1, c.Total},
	}
	if !slices.Equal(sum.ByCheckout, wantCo) {
		t.Fatalf("結帳方式：%+v", sum.ByCheckout)
	}
	wantHours := []HourBucket{
		{10, 2, 3, a.Total + b.Total},
		{11, 1, 3, c.Total},
		{14, 2, 2, e.Total + f.Total},
	}
	if !slices.Equal(sum.ByHour, wantHours) {
		t.Fatalf("時段帳：%+v", sum.ByHour)
	}
	var total int64
	for _, h := range sum.ByHour {
		total += h.Amount
	}
	if total != sum.Total {
		t.Fatalf("時段帳合計 %d ≠ %d", total, sum.Total)
	}
}

func TestSplitPaymentsAreStoredAndReportedPerMethod(t *testing.T) {
	s := openMem(t)
	pay := func(m string, a int64) PaymentPart { return PaymentPart{Method: m, Amount: a} }
	one := must(s.Checkout(simpleDraft(t, s, 1), at(5, 10)))
	d := simpleDraft(t, s, 2)
	total := one.Total * 2
	d.Payment = ""
	d.Payments = []PaymentPart{pay("mall", 20), pay("cash", total-20)}
	tx := must(s.Checkout(d, at(5, 11)))
	if tx.Payment != "cash" || !slices.Equal(tx.Payments, d.Payments) ||
		!slices.Equal(must(s.GetTransaction(tx.ID)).Payments, d.Payments) {
		t.Fatalf("多種付款：%+v", tx)
	}

	// 合計不符 → 不入帳
	d.Payments = []PaymentPart{pay("mall", 20), pay("cash", total)}
	if _, err := s.Checkout(d, at(5, 11)); err == nil {
		t.Fatal("合計不符應拒絕")
	}

	sum := must(s.DailySummary("2026-12-05"))
	if want := []SummaryBucket{{"cash", 2, one.Total + total - 20}, {"mall", 1, 20}}; !slices.Equal(sum.ByPayment, want) {
		t.Fatalf("付款方式：%+v", sum.ByPayment)
	}
	var co int64
	for _, b := range sum.ByCheckout {
		co += b.Amount
	}
	if co != sum.Total {
		t.Fatalf("結帳方式合計 %d ≠ %d", co, sum.Total)
	}

	// 篩選與統計：含任一所選付款方式
	q := func(payments ...string) TxnQuery {
		return TxnQuery{From: "2026-12-05", To: "2026-12-05", Payments: payments, Limit: 100, WithFacets: true}
	}
	page := must(s.QueryTransactions(q("mall")))
	if len(page.Items) != 1 || page.Items[0].ID != tx.ID {
		t.Fatalf("篩選 mall：%+v", page.Items)
	}
	if n := must(s.QueryTransactions(q("cash"))).TotalCount; n != 2 {
		t.Fatalf("篩選 cash：%d", n)
	}
	count := func(code string) int64 {
		for _, c := range page.Facets.Payments {
			if c.Code == code {
				return c.Count
			}
		}
		return -1
	}
	if count("cash") != 2 || count("mall") != 1 {
		t.Fatalf("付款方式統計：%+v", page.Facets.Payments)
	}

	// 修改成單一付款方式
	d = simpleDraft(t, s, 2)
	d.Payment = "card"
	u := must(s.UpdateTransaction(tx.ID, d, "付款方式輸入錯誤", at(5, 12)))
	if !slices.Equal(u.Payments, []PaymentPart{pay("card", total)}) {
		t.Fatalf("修改後：%+v", u.Payments)
	}
	if log := must(s.AuditLog(tx.ID)); len(log[1].Before.Payments) != 2 {
		t.Fatalf("異動紀錄應保留修改前的付款：%+v", log[1].Before.Payments)
	}
}

func TestDonutNamesAreLocked(t *testing.T) {
	s := openMem(t)
	products := must(s.Catalog()).Products
	var locked, fixed []string
	for _, p := range products {
		if p.NameLocked {
			locked = append(locked, p.Name)
		}
	}
	for _, list := range [][]namePrice{Donuts, Shells, Cakes} {
		for _, p := range list {
			fixed = append(fixed, p.Name)
		}
	}
	if !slices.Equal(locked, fixed) {
		t.Fatalf("鎖定品名：%v", locked)
	}
	input := func(p Product) ProductInput {
		return ProductInput{ID: &p.ID, CategoryID: p.CategoryID, Name: p.Name, Price: p.Price,
			SortOrder: p.SortOrder, Active: p.Active, Group: p.Group, ShortName: p.ShortName}
	}
	find := func(name string) Product { return findProduct(t, Catalog{Products: products}, name) }
	// 改品名：拒絕
	x := input(find("抹茶甜甜圈"))
	x.Name = "新抹茶甜甜圈"
	_, err := s.SaveProduct(x)
	if err == nil || !strings.Contains(err.Error(), "品名不能修改") {
		t.Fatalf("錯誤訊息：%v", err)
	}
	// 其他欄位照常可改（前後空白不算改名）
	x = input(find("抹茶甜甜圈"))
	x.Name = " 抹茶甜甜圈 "
	x.Price = 50
	x.ShortName = "抹"
	saved := must(s.SaveProduct(x))
	if saved.Price != 50 || saved.ShortName != "抹" || !saved.NameLocked {
		t.Fatalf("修改後：%+v", saved)
	}
	// 夾心貝、蛋糕也鎖住
	for _, n := range []string{"微笑檸檬夾心貝", "靜岡抹茶蛋糕"} {
		x := input(find(n))
		x.Name = "改名"
		_, err := s.SaveProduct(x)
		mustErr(t, err, n+" 應不能改名")
	}
	// 其他商品（期間限定、飲品、自己新增的）仍可改名
	x = input(find("焦糖麋鹿"))
	x.Name = "焦糖小鹿"
	saved = must(s.SaveProduct(x))
	if saved.Name != "焦糖小鹿" || saved.NameLocked {
		t.Fatalf("期間限定改名：%+v", saved)
	}
}

func TestQueryTransactionsMatchesFullFilter(t *testing.T) {
	s := openMem(t)
	var prods []Product
	for _, p := range must(s.Catalog()).Products {
		if len(p.Variants) == 0 && p.Price > 0 && len(prods) < 8 {
			prods = append(prods, p)
		}
	}
	line := func(p Product, qty int64) DraftLine {
		return DraftLine{ProductID: p.ID, Name: p.Name, UnitPrice: p.Price, Qty: qty}
	}
	chans := []string{"takeout", "ubereats", "foodpanda"}
	pays := []string{"cash", "card", "mall"}
	n := 0
	for d := 1; d <= 4; d++ {
		for k := 0; k < 15; k++ {
			n++
			lines := []DraftLine{line(prods[n%8], 1+int64(n%3))}
			if n%2 == 0 {
				lines = append(lines, line(prods[(n*3)%8], 2))
			}
			if n%7 == 0 {
				// 組合商品：內容含其他品項
				combo := line(prods[7], 1)
				combo.ComboSize = 3
				combo.Components = []ComboComponent{
					{ProductID: prods[1].ID, Name: prods[1].Name, Qty: 2},
					{ProductID: prods[2].ID, Name: prods[2].Name, Qty: 1},
				}
				lines = append(lines, combo)
			}
			dr := simpleDraft(t, s, 1)
			dr.Lines = lines
			dr.Channel = chans[n%3]
			dr.Payment = pays[(n/3)%3]
			if n%5 == 0 {
				dr.RefNo = fmt.Sprintf("AB-%d", n)
			}
			if n%11 == 0 {
				dr.Note = "Birthday 預訂"
			}
			tx := must(s.Checkout(dr, at(d, 9+k%10)))
			if n%9 == 0 {
				must(s.VoidTransaction(tx.ID, "測試", at(d, 20)))
			}
		}
	}
	all := must(s.ListTransactionsBetween("2026-12-01", "2026-12-04", true))
	hit := func(l TxnLine, ids []int64) bool {
		if slices.Contains(ids, l.ProductID) {
			return true
		}
		for _, c := range l.Components {
			if slices.Contains(ids, c.ProductID) {
				return true
			}
		}
		return false
	}
	hitQty := func(l TxnLine, ids []int64) int64 {
		var q int64
		if slices.Contains(ids, l.ProductID) {
			q += l.Qty
		}
		for _, c := range l.Components {
			if slices.Contains(ids, c.ProductID) {
				q += c.Qty * l.Qty
			}
		}
		return q
	}
	type query struct {
		inc      bool
		search   string
		products []int64
		payments []string
		channels []string
	}
	queries := []query{
		{inc: true},
		{inc: false},
		{inc: true, products: []int64{prods[1].ID}},
		{inc: true, products: []int64{prods[1].ID, prods[5].ID}, payments: []string{"cash"}},
		{inc: false, payments: []string{"card", "mall"}, channels: []string{"ubereats"}},
		{inc: true, search: "birthday"},
		{inc: true, search: "ab-1"},
		{inc: true, search: string([]rune(prods[3].Name)[:2])},
		{inc: true, search: "-0012"},
		{inc: true, search: "100%_"},
	}
	for _, qq := range queries {
		var want []Transaction
		for _, tx := range all {
			if !qq.inc && tx.Status != StatusCompleted {
				continue
			}
			if len(qq.payments) > 0 && !slices.Contains(qq.payments, tx.Payment) {
				continue
			}
			if len(qq.channels) > 0 && !slices.Contains(qq.channels, tx.Channel) {
				continue
			}
			if len(qq.products) > 0 && !slices.ContainsFunc(tx.Lines, func(l TxnLine) bool { return hit(l, qq.products) }) {
				continue
			}
			if q := strings.ToLower(qq.search); q != "" {
				fields := []string{tx.TxnNo, tx.RefNo, tx.Note}
				for _, l := range tx.Lines {
					fields = append(fields, l.Name)
				}
				if !slices.ContainsFunc(fields, func(x string) bool { return strings.Contains(strings.ToLower(x), q) }) {
					continue
				}
			}
			want = append(want, tx)
		}
		var amount, qty int64
		for _, tx := range want {
			if tx.Status == StatusCompleted {
				amount += tx.Total
				for _, l := range tx.Lines {
					qty += hitQty(l, qq.products)
				}
			}
		}
		q := TxnQuery{From: "2026-12-01", To: "2026-12-04", IncludeVoided: qq.inc, Search: qq.search,
			Products: qq.products, Payments: qq.payments, Channels: qq.channels, Limit: 7}
		var got []Transaction
		for {
			page := must(s.QueryTransactions(q))
			if int(page.TotalCount) != len(want) || page.Amount != amount || page.HitQty != qty {
				t.Fatalf("%+v：筆數 %d／%d、金額 %d／%d、數量 %d／%d", qq, page.TotalCount, len(want), page.Amount, amount, page.HitQty, qty)
			}
			if len(page.Items) == 0 {
				break
			}
			got = append(got, page.Items...)
			q.Offset += q.Limit
		}
		ids := func(ts []Transaction) (out []int64, lines int) {
			for _, x := range ts {
				out = append(out, x.ID)
				lines += len(x.Lines)
			}
			return
		}
		gotIDs, gotLines := ids(got)
		wantIDs, wantLines := ids(want)
		if !slices.Equal(gotIDs, wantIDs) || gotLines != wantLines {
			t.Fatalf("%+v：順序與內容不同", qq)
		}
	}

	// 篩選選單的統計：不含已刪除
	q := TxnQuery{From: "2026-12-01", To: "2026-12-04", IncludeVoided: true, Limit: 1, WithFacets: true}
	f := must(s.QueryTransactions(q)).Facets
	var done []Transaction
	for _, tx := range all {
		if tx.Status == StatusCompleted {
			done = append(done, tx)
		}
	}
	for _, item := range f.Products {
		var want int64
		for _, tx := range done {
			for _, l := range tx.Lines {
				want += hitQty(l, []int64{item.ProductID})
			}
		}
		if item.Qty != want {
			t.Fatalf("%s：%d／%d", item.Name, item.Qty, want)
		}
	}
	cash := 0
	for _, tx := range done {
		if tx.Payment == "cash" {
			cash++
		}
	}
	for _, c := range f.Payments {
		if c.Code == "cash" && int(c.Count) != cash {
			t.Fatalf("現金筆數 %d／%d", c.Count, cash)
		}
	}
	q.Limit = 0
	if got := must(s.QueryTransactions(q)).Limit; got != 1 {
		t.Fatalf("每頁至少 1 筆：%d", got)
	}
	q.To = "2027-12-31"
	_, err := s.QueryTransactions(q)
	mustErr(t, err, "超過一年")

	// JSON 沒有指定每頁筆數時預設 100 筆
	var def TxnQuery
	if err := json.Unmarshal([]byte(`{"from":"2026-12-01","to":"2026-12-04"}`), &def); err != nil || def.Limit != 100 {
		t.Fatalf("預設每頁筆數：%d（%v）", def.Limit, err)
	}
}

func TestReopeningFileKeepsData(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pos.sqlite3")
	s := must(Open(path))
	must(s.Checkout(simpleDraft(t, s, 1), at(3, 10)))
	s.Close()

	s = must(Open(path))
	defer s.Close()
	if n := len(must(s.ListTransactions("2026-12-03", true))); n != 1 {
		t.Fatalf("重新開啟後筆數：%d", n)
	}
	backup := filepath.Join(dir, "backup.sqlite3")
	if err := s.BackupTo(backup); err != nil {
		t.Fatal(err)
	}
	b := must(Open(backup))
	defer b.Close()
	if n := len(must(b.ListTransactions("2026-12-03", true))); n != 1 {
		t.Fatalf("備份檔筆數：%d", n)
	}
	// 重新開啟時不可重複放入範例商品
	if len(must(s.Catalog()).Categories) != len(must(openMem(t).Catalog()).Categories) {
		t.Fatal("範例商品重複放入")
	}
	if _, err := os.Stat(backup); err != nil {
		t.Fatal(err)
	}
}

// 寫進資料庫的 JSON 格式與舊版相同：空清單為 []，裝盒模式為 auto
func TestStoredJSONMatchesPreviousFormat(t *testing.T) {
	s := openMem(t)
	tx := must(s.Checkout(simpleDraft(t, s, 1), at(3, 10)))
	var comps, packing string
	if err := s.db.QueryRow("SELECT components_json FROM transaction_lines WHERE txn_id = ?", tx.ID).Scan(&comps); err != nil {
		t.Fatal(err)
	}
	if err := s.db.QueryRow("SELECT packing_json FROM transactions WHERE id = ?", tx.ID).Scan(&packing); err != nil {
		t.Fatal(err)
	}
	if comps != "[]" || packing != `{"mode":"auto","counts":[]}` {
		t.Fatalf("components_json=%s packing_json=%s", comps, packing)
	}
	b := must(MarshalJSON(tx))
	for _, want := range []string{`"components":[]`, `"boxes":[]`, `"status":"completed"`, `"txnNo":"20261203-0001"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("缺少 %s：%s", want, b)
		}
	}
}

func TestMarshalJSONFillsNilSlicesInsideMaps(t *testing.T) {
	inner := map[string]any{"before": &Transaction{}}
	b := must(MarshalJSON(map[string]any{"a": []any{inner}, "b": []int(nil)}))
	if strings.Contains(string(b), "null") {
		t.Fatalf("不應有 null：%s", b)
	}
	if _, ok := inner["before"].(*Transaction); !ok || inner["before"].(*Transaction).Payments != nil {
		t.Fatal("不應改動呼叫端的資料")
	}
}
