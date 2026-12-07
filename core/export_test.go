package core

import (
	"archive/zip"
	"bytes"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
)

func at30(d, h int) time.Time {
	return time.Date(2026, 12, d, h, 30, 0, 0, time.Local)
}

func exportDraft(t *testing.T, s *Store, payment string, items ...any) OrderDraft {
	c := must(s.Catalog())
	d := OrderDraft{Channel: "takeout", Payment: payment}
	for i := 0; i < len(items); i += 2 {
		p := findProduct(t, c, items[i].(string))
		d.Lines = append(d.Lines, DraftLine{ProductID: p.ID, Name: p.Name, UnitPrice: p.Price, Qty: int64(items[i+1].(int))})
	}
	return d
}

func labels() ExportLabels {
	return ExportLabels{
		Channels: map[string]string{"takeout": "外帶"},
		Payments: map[string]string{"cash": "現金", "card": "信用卡"},
	}
}

func sample(t *testing.T) *Store {
	s := openMem(t)
	// 12/01：原味 ×6（全原味 6 入 $220），現金
	must(s.Checkout(exportDraft(t, s, "cash", "原味糖霜甜甜圈", 6), at30(1, 10)))
	// 12/03：海鹽焦糖 ×1 + 原味 ×1，信用卡，整筆折 $9
	d := exportDraft(t, s, "card", "海鹽焦糖甜甜圈", 1, "原味糖霜甜甜圈", 1)
	d.OrderDiscount = 9
	d.Note = "預訂"
	must(s.Checkout(d, at30(3, 15)))
	// 12/03：已刪除
	tx := must(s.Checkout(exportDraft(t, s, "epay", "抹茶甜甜圈", 2), at30(3, 16)))
	must(s.VoidTransaction(tx.ID, "客人取消", at30(3, 17)))
	return s
}

func TestSplitPaymentText(t *testing.T) {
	s := openMem(t)
	d := exportDraft(t, s, "", "原味糖霜甜甜圈", 2)
	d.Payments = []PaymentPart{{Method: "mall", Amount: 20}, {Method: "cash", Amount: 42*2 - 20}}
	tx := must(s.Checkout(d, at30(1, 10)))
	l := labels()
	l.Payments["mall"] = "點數"
	if got := l.paymentsText(&tx); got != "點數 $20、現金 $64" {
		t.Fatalf("多種付款：%s", got)
	}
	one := must(s.Checkout(exportDraft(t, s, "card", "原味糖霜甜甜圈", 1), at30(1, 11)))
	if got := l.paymentsText(&one); got != "信用卡" {
		t.Fatalf("單一付款：%s", got)
	}
}

func TestReportTables(t *testing.T) {
	s := sample(t)
	r := must(BuildReport(s, "2026-12-01", "2026-12-03", labels(), at30(4, 9)))
	if r.Info[2].Value != "2026-12-01（二） ～ 2026-12-03（四），共 3 天" || r.Info[3].Value != "2026-12-04 09:30" {
		t.Fatalf("基本資料：%+v", r.Info)
	}
	ov := map[string]Cell{}
	for _, x := range r.Overview {
		ov[x.Label] = x.Value
	}
	checks := map[string]Cell{
		"交易筆數":       num(2),
		"原價合計":       money(42*7 + 47),
		"盒裝優惠":       money(-(42*6 - 220)),
		"整筆折扣":       money(-9),
		"銷售金額":       money(220 + 47 + 42 - 9),
		"已刪除筆數（不計入）": num(1),
	}
	for k, want := range checks {
		if ov[k] != want {
			t.Errorf("%s：%+v，應為 %+v", k, ov[k], want)
		}
	}

	// 依日期列出每一天，沒有交易的 12/02 為 0
	if len(r.ByDate.Rows) != 3 || r.ByDate.Rows[1][1] != text("三") || r.ByDate.Rows[1][2] != num(0) ||
		r.ByDate.Rows[2][6] != money(47+42-9) {
		t.Fatalf("依日期：%+v", r.ByDate.Rows)
	}

	// 銷售方式、付款方式使用畫面端的名稱，沒有對應時顯示代碼
	if len(r.ByPayment.Rows) != 2 {
		t.Fatalf("付款方式：%+v", r.ByPayment.Rows)
	}
	found := false
	for _, row := range r.ByPayment.Rows {
		found = found || row[0] == text("信用卡")
	}
	if !found {
		t.Fatalf("付款方式：%+v", r.ByPayment.Rows)
	}
	// 盒裝銷售：規則中的盒型都列出，金額為盒價、優惠為負數
	box := r.BoxUsage.Rows
	if len(box) != 4 || box[0][0] != text("12入盒（綜合）") || box[0][1] != num(0) ||
		!slices.Equal(box[3], []Cell{text("6入盒（全原味）"), num(1), money(220), money(-(42*6 - 220))}) {
		t.Fatalf("盒裝銷售：%+v", box)
	}
	// 結帳方式與時段帳（已刪除的 16 點不列）
	if len(r.ByCheckout.Rows) != 2 || r.ByCheckout.Rows[0][0] != text("信用卡") {
		t.Fatalf("結帳方式：%+v", r.ByCheckout.Rows)
	}
	var hours []Cell
	for _, row := range r.ByHour.Rows {
		hours = append(hours, row[0])
	}
	if !slices.Equal(hours, []Cell{text("10:00–10:59"), text("15:00–15:59")}) || r.ByHour.Rows[0][2] != num(6) {
		t.Fatalf("時段帳：%+v", r.ByHour.Rows)
	}

	// 商品銷售附分類
	if p := r.Products.Rows[0]; p[1] != text("甜甜圈") || p[2] != text(PlainDonut) || p[3] != num(7) {
		t.Fatalf("商品銷售：%+v", p)
	}

	// 交易明細含已刪除（由舊到新），品項明細不含
	tx := r.Txns.Rows
	if len(tx) != 3 || tx[0][0] != text("20261201-0001") || tx[2][3] != text("已刪除") || tx[2][5] != text("epay") ||
		tx[2][19] != text("客人取消") || tx[1][15] != text("預訂") {
		t.Fatalf("交易明細：%+v", tx)
	}
	if len(r.Lines.Rows) != 3 {
		t.Fatalf("品項明細：%d 列", len(r.Lines.Rows))
	}
	for _, row := range r.Lines.Rows {
		if row[6] == text("抹茶甜甜圈") {
			t.Fatal("品項明細不應含已刪除交易")
		}
	}
	if r.Lines.Rows[0][1] != dateCell(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("日期：%+v", r.Lines.Rows[0][1])
	}
}

func readZip(t *testing.T, b []byte, name string) string {
	t.Helper()
	z := must(zip.NewReader(bytes.NewReader(b), int64(len(b))))
	f := must(z.Open(name))
	defer f.Close()
	return string(must(io.ReadAll(f)))
}

func TestWritesXLSXWithAllSheets(t *testing.T) {
	s := sample(t)
	b := must(ExportReport(s, "2026-12-01", "2026-12-03", labels(), at30(4, 9)))
	if string(b[:2]) != "PK" {
		t.Fatal("不是 xlsx 檔")
	}
	f := must(excelize.OpenReader(bytes.NewReader(b)))
	defer f.Close()
	sheets := f.GetSheetList()
	if strings.Join(sheets, ",") != "報表,依日期,商品銷售,交易明細,品項明細" {
		t.Fatalf("工作表：%v", sheets)
	}
	if v := must(f.GetCellValue("報表", "A1")); v != "銷售報表" {
		t.Fatalf("標題：%s", v)
	}
	if v := must(f.GetCellValue("品項明細", "G2")); v != PlainDonut {
		t.Fatalf("品項明細第一列：%s", v)
	}
	if v := must(f.GetCellValue("交易明細", "F3")); v != "信用卡" {
		t.Fatalf("付款方式名稱：%s", v)
	}
	// 日期為 Excel 日期格式
	if v := must(f.GetCellValue("依日期", "A2")); v != "2026-12-01" {
		t.Fatalf("日期：%s", v)
	}
	if v := must(f.GetCellValue("依日期", "A2", excelize.Options{RawCellValue: true})); v != "46357" {
		t.Fatalf("日期序號：%s", v)
	}
	// 凍結標題列、篩選、列印設定
	sheet := readZip(t, b, "xl/worksheets/sheet4.xml")
	for _, want := range []string{`state="frozen"`, `<autoFilter ref="$A$1:$T$4"`, `fitToPage="true"`, `orientation="landscape"`, `fitToHeight="0"`} {
		if !strings.Contains(sheet, want) {
			t.Errorf("交易明細缺少 %s", want)
		}
	}
	wb := readZip(t, b, "xl/workbook.xml")
	if !strings.Contains(wb, "_xlnm.Print_Titles") {
		t.Error("缺少列印標題列")
	}

	// 沒有交易的期間也能匯出
	must(ExportReport(s, "2026-11-01", "2026-11-30", labels(), at30(4, 9)))
	// 不合理的區間
	_, err := ExportReport(s, "2026-12-03", "2026-12-01", labels(), at30(4, 9))
	mustErr(t, err, "開始晚於結束應回報錯誤")
}

func TestFileNames(t *testing.T) {
	for _, c := range [][4]string{
		{"我的門市", "2026-12-04", "2026-12-04", "銷售報表_我的門市_20261204.xlsx"},
		{"A/B:店", "2026-12-01", "2026-12-04", "銷售報表_AB店_20261201-20261204.xlsx"},
		{"  ", "2026-12-01", "2026-12-04", "銷售報表_20261201-20261204.xlsx"},
	} {
		if got := FileName(c[0], c[1], c[2]); got != c[3] {
			t.Errorf("%q：%s", c[0], got)
		}
	}
}
