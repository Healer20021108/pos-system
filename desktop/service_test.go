package desktop

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newService(t *testing.T, dialog SaveDialog) *Service {
	t.Helper()
	s, err := New(t.TempDir(), dialog)
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return time.Date(2026, 12, 3, 10, 0, 0, 0, time.Local) }
	t.Cleanup(func() { s.Close() })
	return s
}

func call(t *testing.T, s *Service, cmd, args string) map[string]any {
	t.Helper()
	out, err := s.Invoke(cmd, json.RawMessage(args))
	if err != nil {
		t.Fatalf("%s：%v", cmd, err)
	}
	var v any
	if err := json.Unmarshal(out, &v); err != nil {
		t.Fatal(err)
	}
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{"value": v}
}

func TestBootstrapAndCheckoutLikeTheUI(t *testing.T) {
	s := newService(t, nil)
	b := call(t, s, "bootstrap", `{}`)
	if b["today"] != "2026-12-03" || b["dataDir"] != s.dataDir {
		t.Fatalf("bootstrap：%v %v", b["today"], b["dataDir"])
	}
	settings := b["settings"].(map[string]any)
	if settings["storeName"] != "我的門市" || settings["shortNames"] != false {
		t.Fatalf("設定：%v", settings)
	}
	products := b["catalog"].(map[string]any)["products"].([]any)
	first := products[0].(map[string]any)
	if first["name"] != "原味糖霜甜甜圈" || first["color"] != nil || first["variants"] == nil || first["nameLocked"] != true {
		t.Fatalf("商品：%v", first)
	}
	if b["boxRules"].(map[string]any)["threeBoxProductId"] == nil {
		t.Fatal("缺少三入盒商品")
	}

	// 與 ui/js/calc.js toDraft() 送出的格式相同
	draft := fmt.Sprintf(`{"draft":{"lines":[{"productId":%v,"name":"原味糖霜甜甜圈","unitPrice":42,"qty":6,"discount":0,"isComp":false,"comboSize":0,"components":[]}],
		"orderDiscount":0,"packing":{"mode":"auto","counts":[]},"channel":"takeout","payment":"cash","refNo":"","note":""}}`, first["id"])
	txn := call(t, s, "checkout", draft)
	if txn["txnNo"] != "20261203-0001" || txn["total"] != float64(220) || txn["status"] != "completed" {
		t.Fatalf("結帳：%v", txn)
	}
	id := txn["id"]

	// 修改交易：指定兩盒 6 入
	edit := strings.Replace(draft, `{"draft":`, fmt.Sprintf(`{"id":%v,"reason":"客人要分裝","draft":`, id), 1)
	edit = strings.Replace(edit, `{"mode":"auto","counts":[]}`, `{"mode":"manual","counts":[{"size":6,"count":1}]}`, 1)
	edited := call(t, s, "update_transaction", edit)
	if edited["editCount"] != float64(1) || edited["packing"].(map[string]any)["mode"] != "manual" || edited["txnNo"] != "20261203-0001" {
		t.Fatalf("修改：%v", edited)
	}

	page := call(t, s, "query_transactions", `{"query":{"from":"2026-12-01","to":"2026-12-03","withFacets":true}}`)
	if page["totalCount"] != float64(1) || page["limit"] != float64(100) || page["facets"] == nil {
		t.Fatalf("查詢：%v", page)
	}

	if _, err := s.Invoke("void_transaction", json.RawMessage(fmt.Sprintf(`{"id":%v,"reason":""}`, id))); err == nil || err.Error() != "請選擇或輸入原因" {
		t.Fatalf("刪除沒有原因：%v", err)
	}
	call(t, s, "void_transaction", fmt.Sprintf(`{"id":%v,"reason":"客人取消"}`, id))
	sum := call(t, s, "daily_summary", `{"date":"2026-12-03"}`)
	if sum["txnCount"] != float64(0) || sum["voidedCount"] != float64(1) {
		t.Fatalf("日報表：%v", sum)
	}
	log := call(t, s, "audit_log", fmt.Sprintf(`{"id":%v}`, id))["value"].([]any)
	if len(log) != 3 || log[0].(map[string]any)["before"] != nil {
		t.Fatalf("異動紀錄：%v", log)
	}
	list := call(t, s, "list_transactions_range", `{"from":"2026-12-03","to":"2026-12-03","includeVoided":true}`)["value"].([]any)
	if len(list) != 1 {
		t.Fatalf("清單：%v", list)
	}
	call(t, s, "restore_transaction", fmt.Sprintf(`{"id":%v}`, id))
	if call(t, s, "summary_range", `{"from":"2026-12-01","to":"2026-12-03"}`)["txnCount"] != float64(1) {
		t.Fatal("還原後應計入報表")
	}
}

func TestSettingsAndCatalogCommands(t *testing.T) {
	s := newService(t, nil)
	got := call(t, s, "save_settings", `{"settings":{"storeName":"台北店","posNo":"02","cashier":"小明","shortNames":true}}`)
	if got["storeName"] != "台北店" || got["shortNames"] != true {
		t.Fatalf("設定：%v", got)
	}
	cat := call(t, s, "save_category", `{"input":{"id":null,"name":"季節","color":"#AABBCC","sortOrder":20,"active":true,"boxable":false}}`)
	if cat["color"] != "#aabbcc" {
		t.Fatalf("分類：%v", cat)
	}
	p := call(t, s, "save_product", fmt.Sprintf(`{"input":{"id":null,"categoryId":%v,"name":"冬季限定","price":60,"color":null,
		"sortOrder":1,"active":true,"comboSize":0,"comboCategoryIds":[],"isPlain":true,"group":"","variants":[],"shortName":"冬"}}`, cat["id"]))
	if p["isPlain"] != false || p["shortName"] != "冬" {
		t.Fatalf("商品（前端送來的原味一律忽略）：%v", p)
	}
	rules := call(t, s, "bootstrap", `{}`)["boxRules"]
	raw, _ := json.Marshal(map[string]any{"rules": rules})
	if r := call(t, s, "save_box_rules", string(raw)); r["tierPrice"] != float64(47) {
		t.Fatalf("盒裝規則：%v", r)
	}
	if _, err := s.Invoke("no_such_command", nil); err == nil {
		t.Fatal("不認得的指令應回報錯誤")
	}
}

func TestExportFlow(t *testing.T) {
	dir := t.TempDir()
	var picked string
	s := newService(t, func(title, defaultDir, name string) (string, error) {
		if title != "匯出 Excel" || name != "銷售報表_我的門市_20261201-20261203.xlsx" {
			return "", fmt.Errorf("存檔視窗參數不正確：%s %s", title, name)
		}
		return picked, nil
	})

	// 還沒選位置
	if _, err := s.Invoke("export_report", json.RawMessage(`{"from":"2026-12-01","to":"2026-12-03","labels":{}}`)); err == nil {
		t.Fatal("沒有選擇存檔位置應回報錯誤")
	}
	// 使用者取消
	out, err := s.Invoke("pick_export_path", json.RawMessage(`{"from":"2026-12-01","to":"2026-12-03"}`))
	if err != nil || string(out) != "null" {
		t.Fatalf("取消：%s %v", out, err)
	}
	// 沒有副檔名時自動補上 .xlsx
	picked = filepath.Join(dir, "報表")
	if got := call(t, s, "pick_export_path", `{"from":"2026-12-01","to":"2026-12-03"}`)["value"]; got != picked+".xlsx" {
		t.Fatalf("存檔位置：%v", got)
	}
	got := call(t, s, "export_report", `{"from":"2026-12-01","to":"2026-12-03","labels":{"channels":{"takeout":"外帶"},"payments":{"cash":"現金"}}}`)["value"]
	if got != picked+".xlsx" {
		t.Fatalf("匯出路徑：%v", got)
	}
	b, err := os.ReadFile(picked + ".xlsx")
	if err != nil || !strings.HasPrefix(string(b), "PK") {
		t.Fatalf("匯出檔：%v", err)
	}
	// 位置只能用一次
	if _, err := s.Invoke("export_report", json.RawMessage(`{"from":"2026-12-01","to":"2026-12-03","labels":{}}`)); err == nil {
		t.Fatal("每次匯出都要重新選擇位置")
	}
}

func TestDailyBackupKeepsLatest30(t *testing.T) {
	dir := t.TempDir()
	backups := filepath.Join(dir, "backups")
	os.MkdirAll(backups, 0o755)
	for d := 1; d <= 35; d++ {
		os.WriteFile(filepath.Join(backups, fmt.Sprintf("pos-202610%02d.sqlite3", d%31+1)), nil, 0o644)
	}
	os.WriteFile(filepath.Join(backups, "readme.txt"), nil, 0o644)
	s, err := New(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	today := filepath.Join(backups, "pos-"+time.Now().Format("20060102")+".sqlite3")
	if _, err := os.Stat(today); err != nil {
		t.Fatalf("今天的備份：%v", err)
	}
	entries, _ := os.ReadDir(backups)
	n := 0
	for _, e := range entries {
		if filepath.Ext(e.Name()) == ".sqlite3" {
			n++
		}
	}
	if n != keepBackups {
		t.Fatalf("備份份數：%d", n)
	}
	if _, err := os.Stat(filepath.Join(backups, "readme.txt")); err != nil {
		t.Fatal("其他檔案不應被刪除")
	}
}

func TestSplitPaymentAndPairDealLikeTheUI(t *testing.T) {
	s := newService(t, nil)
	b := call(t, s, "bootstrap", `{}`)
	if r := b["boxRules"].(map[string]any); r["pairCategoryId"] == nil || r["pairDiscount"] != float64(15) {
		t.Fatalf("搭配優惠設定：%v", r)
	}
	var lim, latte map[string]any
	for _, p := range b["catalog"].(map[string]any)["products"].([]any) {
		switch p := p.(map[string]any); p["name"] {
		case "焦糖麋鹿":
			lim = p
		case "拿鐵":
			latte = p
		}
	}
	var big map[string]any
	for _, v := range latte["variants"].([]any) {
		if v := v.(map[string]any); v["temp"] == "冰" && v["size"] == "L" {
			big = v
		}
	}
	total := 2*lim["price"].(float64) + 2*big["price"].(float64) - 30
	// 與 ui/js/calc.js toDraft() 相同格式：結帳頁的付款明細送 payments，payment 為空
	draft := fmt.Sprintf(`{"draft":{"lines":[
		{"productId":%v,"name":"焦糖麋鹿","unitPrice":%v,"qty":2,"discount":0,"isComp":false,"comboSize":0,"components":[]},
		{"productId":%v,"name":"拿鐵（冰・L）","unitPrice":%v,"qty":2,"discount":0,"isComp":false,"comboSize":0,"components":[]}],
		"orderDiscount":0,"packing":{"mode":"auto","counts":[]},"channel":"takeout","payment":"",
		"payments":[{"method":"mall","amount":20},{"method":"cash","amount":%v}],"refNo":"","note":""}}`,
		lim["id"], lim["price"], latte["id"], big["price"], total-20)
	tx := call(t, s, "checkout", draft)
	if tx["pairDiscount"] != float64(30) || tx["total"] != total || tx["payment"] != "cash" {
		t.Fatalf("結帳：%v", tx)
	}
	if p := tx["payments"].([]any); len(p) != 2 || p[0].(map[string]any)["method"] != "mall" {
		t.Fatalf("付款明細：%v", p)
	}

	sum := call(t, s, "daily_summary", `{"date":"2026-12-03"}`)
	if sum["pairDiscount"] != float64(30) || len(sum["byCheckout"].([]any)) != 2 || len(sum["byHour"].([]any)) != 1 ||
		len(sum["boxUsage"].([]any)) != 4 {
		t.Fatalf("報表：%v", sum)
	}

	// 合計不符時拒絕，錯誤訊息原樣顯示在畫面
	bad := strings.Replace(draft, fmt.Sprintf(`"amount":%v}`, total-20), fmt.Sprintf(`"amount":%v}`, total), 1)
	if _, err := s.Invoke("checkout", json.RawMessage(bad)); err == nil || !strings.Contains(err.Error(), "與應收金額") {
		t.Fatalf("應拒絕：%v", err)
	}
}
