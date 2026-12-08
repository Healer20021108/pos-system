package core

// 報表匯出成 Excel（.xlsx）。
//
// 先用 BuildReport 整理成表格資料（方便測試），再由 WriteXLSX 寫成活頁簿。
// 工作表：報表（總覽、依銷售方式、依付款方式、盒裝使用）、依日期、商品銷售、交易明細、品項明細。

import (
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/xuri/excelize/v2"
)

// ExportLabels 銷售方式、付款方式的顯示名稱，由畫面端的設定傳入；沒有對應時直接顯示代碼。
type ExportLabels struct {
	Channels map[string]string `json:"channels"`
	Payments map[string]string `json:"payments"`
}

func (l ExportLabels) channel(code string) string {
	if v, ok := l.Channels[code]; ok {
		return v
	}
	return code
}

func (l ExportLabels) payment(code string) string {
	if v, ok := l.Payments[code]; ok {
		return v
	}
	return code
}

// paymentsText 付款方式文字：單一種只寫名稱，多種時寫出各自金額，例如「百貨禮券／點數 $20、現金 $80」。
func (l ExportLabels) paymentsText(t *Transaction) string {
	parts := t.PaymentParts()
	if len(parts) == 1 {
		return l.payment(parts[0].Method)
	}
	out := make([]string, len(parts))
	for i, p := range parts {
		out[i] = fmt.Sprintf("%s $%d", l.payment(p.Method), p.Amount)
	}
	return strings.Join(out, "、")
}

type CellKind uint8

const (
	CellEmpty CellKind = iota
	CellText
	CellNum
	// CellMoney 金額為整數（元），折扣以負數表示，加總後就是應收金額。
	CellMoney
	CellDate
	// CellPct 百分比（0.25 = 25%）。
	CellPct
)

// Cell 一個儲存格。日期以 Excel 日期序號存在 Num（一整年的明細有數百萬格，結構越小越省記憶體）。
type Cell struct {
	Kind CellKind
	Text string
	Num  int64
	Pct  float64
}

func text(s string) Cell        { return Cell{Kind: CellText, Text: s} }
func num(n int64) Cell          { return Cell{Kind: CellNum, Num: n} }
func money(n int64) Cell        { return Cell{Kind: CellMoney, Num: n} }
func dateCell(d time.Time) Cell { return Cell{Kind: CellDate, Num: excelDate(d)} }
func pct(p float64) Cell        { return Cell{Kind: CellPct, Pct: p} }
func (c Cell) numeric() bool    { return c.Kind == CellNum || c.Kind == CellMoney || c.Kind == CellPct }

type Column struct {
	Name string
	// Excel 欄寬（字元數）。
	Width float64
}

// Table 一張表格：標題列、資料列，以及可有可無的合計列（nil 表示沒有）。
type Table struct {
	Columns []Column
	Rows    [][]Cell
	Total   []Cell
}

type LabeledText struct {
	Label string
	Value string
}

type LabeledCell struct {
	Label string
	Value Cell
}

type Report struct {
	// 門市、機號、期間、匯出時間。
	Info []LabeledText
	// 總覽：項目與數值。
	Overview   []LabeledCell
	ByCheckout Table
	ByHour     Table
	ByChannel  Table
	ByPayment  Table
	BoxUsage   Table
	ByDate     Table
	Products   Table
	Txns       Table
	Lines      Table
}

var week = [7]string{"日", "一", "二", "三", "四", "五", "六"}

func weekday(d time.Time) string { return week[d.Weekday()] }

func dateText(d time.Time) string {
	return fmt.Sprintf("%s（%s）", d.Format(dateFmt), weekday(d))
}

// BoxLabel 盒型名稱，例如「12入盒（綜合）」（與畫面端 boxLabel 相同）。
func BoxLabel(size int64, kind string) string {
	switch kind {
	case "three":
		return "三入盒（原價）"
	case "plain":
		return fmt.Sprintf("%d入盒（全原味）", size)
	default:
		return fmt.Sprintf("%d入盒（綜合）", size)
	}
}

// FileName 預設檔名，例如「銷售報表_我的門市_20261201-20261204.xlsx」；單日只寫一個日期。
func FileName(storeName, from, to string) string {
	store := strings.TrimSpace(strings.Map(func(r rune) rune {
		if strings.ContainsRune(`\/:*?"<>|`, r) || unicode.IsControl(r) {
			return -1
		}
		return r
	}, storeName))
	dates := strings.ReplaceAll(from, "-", "")
	if from != to {
		dates += "-" + strings.ReplaceAll(to, "-", "")
	}
	if store == "" {
		return fmt.Sprintf("銷售報表_%s.xlsx", dates)
	}
	return fmt.Sprintf("銷售報表_%s_%s.xlsx", store, dates)
}

func cols(pairs ...any) []Column {
	out := make([]Column, 0, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		out = append(out, Column{Name: pairs[i].(string), Width: pairs[i+1].(float64)})
	}
	return out
}

func joinItems(n int, item func(int) string) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = item(i)
	}
	return strings.Join(parts, "、")
}

// BuildReport 整理一段期間（含起訖日）的報表資料。
func BuildReport(s *Store, from, to string, labels ExportLabels, now time.Time) (Report, error) {
	txns, err := s.ListTransactionsBetween(from, to, true)
	if err != nil {
		return Report{}, err
	}
	rules, err := s.BoxRules()
	if err != nil {
		return Report{}, err
	}
	summary := summarize(from, to, txns, rules)
	// 由舊到新
	for i, j := 0, len(txns)-1; i < j; i, j = i+1, j-1 {
		txns[i], txns[j] = txns[j], txns[i]
	}
	settings, err := s.Settings()
	if err != nil {
		return Report{}, err
	}
	catalog, err := s.Catalog()
	if err != nil {
		return Report{}, err
	}
	catName := map[int64]string{}
	for _, c := range catalog.Categories {
		catName[c.ID] = c.Name
	}
	productCat := map[int64]string{}
	for _, p := range catalog.Products {
		productCat[p.ID] = catName[p.CategoryID]
	}
	var done []Transaction
	for _, t := range txns {
		if t.Status == StatusCompleted {
			done = append(done, t)
		}
	}
	dFrom, err := parseDate(from)
	if err != nil {
		return Report{}, err
	}
	dTo, err := parseDate(to)
	if err != nil {
		return Report{}, err
	}
	days := daysBetween(dFrom, dTo) + 1

	// ── 報表 ──
	period := dateText(dFrom)
	if from != to {
		period = fmt.Sprintf("%s ～ %s，共 %d 天", dateText(dFrom), dateText(dTo), days)
	}
	info := []LabeledText{
		{"門市", settings.StoreName},
		{"機號", settings.PosNo},
		{"期間", period},
		{"匯出時間", now.Format("2006-01-02 15:04")},
	}
	var lineDiscount, orderDiscount int64
	for _, t := range done {
		lineDiscount += t.LineDiscount
		orderDiscount += t.OrderDiscount
	}
	overview := []LabeledCell{
		{"交易筆數", num(summary.TxnCount)},
		{"銷售件數", num(summary.ItemQty)},
		{"原價合計", money(summary.Subtotal)},
		{"品項折扣／招待", money(-lineDiscount)},
		{"盒裝優惠", money(-summary.BoxDiscount)},
		{"搭配優惠（期間限定＋大杯飲品）", money(-summary.PairDiscount)},
		{"整筆折扣", money(-orderDiscount)},
		{"銷售金額", money(summary.Total)},
		{"招待件數", num(summary.CompQty)},
		{"已刪除筆數（不計入）", num(summary.VoidedCount)},
	}
	share := func(amount int64) Cell {
		if summary.Total > 0 {
			return pct(float64(amount) / float64(summary.Total))
		}
		return Cell{}
	}
	bucketTable := func(first string, rows [][]Cell) Table {
		totalShare := Cell{}
		if summary.Total > 0 {
			totalShare = pct(1)
		}
		return Table{
			Columns: cols(first, 22.0, "筆數", 10.0, "金額", 14.0, "占比", 10.0),
			Rows:    rows,
			Total:   []Cell{text("合計"), num(summary.TxnCount), money(summary.Total), totalShare},
		}
	}
	bucketRows := func(buckets []SummaryBucket, label func(string) string) [][]Cell {
		rows := make([][]Cell, 0, len(buckets))
		for _, b := range buckets {
			rows = append(rows, []Cell{text(label(b.Key)), num(b.Count), money(b.Amount), share(b.Amount)})
		}
		return rows
	}
	byChannel := bucketTable("銷售方式", bucketRows(summary.ByChannel, labels.channel))
	byPayment := bucketTable("付款方式", bucketRows(summary.ByPayment, labels.payment))

	// 結帳方式：外送平台依平台分開（例如 Uber Eats、foodpanda）
	checkoutRows := make([][]Cell, 0, len(summary.ByCheckout))
	for _, b := range summary.ByCheckout {
		name := labels.channel(b.Channel)
		if b.Channel == "" {
			name = labels.payment(b.Payment)
		}
		checkoutRows = append(checkoutRows, []Cell{text(name), num(b.Count), money(b.Amount), share(b.Amount)})
	}
	byCheckout := bucketTable("結帳方式", checkoutRows)

	// 時段帳：每小時的結帳筆數、件數與金額
	hourRows := make([][]Cell, 0, len(summary.ByHour))
	for _, b := range summary.ByHour {
		hourRows = append(hourRows, []Cell{text(fmt.Sprintf("%02d:00–%02d:59", b.Hour, b.Hour)), num(b.Count), num(b.ItemQty), money(b.Amount)})
	}
	byHour := Table{
		Columns: cols("時段", 22.0, "筆數", 10.0, "件數", 14.0, "金額", 10.0),
		Rows:    hourRows,
		Total:   []Cell{text("合計"), num(summary.TxnCount), num(summary.ItemQty), money(summary.Total)},
	}

	var boxCount, boxAmount int64
	boxRows := make([][]Cell, 0, len(summary.BoxUsage))
	for _, b := range summary.BoxUsage {
		boxRows = append(boxRows, []Cell{text(BoxLabel(b.Size, b.Kind)), num(b.Count), money(b.Amount), money(-b.Discount)})
		boxCount += b.Count
		boxAmount += b.Amount
	}
	boxUsage := Table{
		Columns: cols("盒型", 22.0, "盒數", 10.0, "金額", 14.0, "優惠", 10.0),
		Rows:    boxRows,
		Total:   []Cell{text("合計"), num(boxCount), money(boxAmount), money(-summary.BoxDiscount)},
	}

	// ── 依日期：列出期間內每一天（沒有交易的日子為 0） ──
	perDay := map[string]*[5]int64{}
	for _, t := range done {
		d, ok := perDay[t.BusinessDate]
		if !ok {
			d = &[5]int64{}
			perDay[t.BusinessDate] = d
		}
		d[0]++
		d[1] += t.ItemQty
		d[2] += t.Subtotal
		d[3] += t.DiscountTotal
		d[4] += t.Total
	}
	dayRows := make([][]Cell, 0, days)
	for d := dFrom; !d.After(dTo); d = d.AddDate(0, 0, 1) {
		v := [5]int64{}
		if x, ok := perDay[d.Format(dateFmt)]; ok {
			v = *x
		}
		dayRows = append(dayRows, []Cell{dateCell(d), text(weekday(d)), num(v[0]), num(v[1]), money(v[2]), money(-v[3]), money(v[4])})
	}
	byDate := Table{
		Columns: cols("日期", 13.0, "星期", 6.0, "筆數", 8.0, "件數", 8.0, "原價", 12.0, "折扣", 12.0, "銷售金額", 13.0),
		Rows:    dayRows,
		Total: []Cell{text("合計"), {}, num(summary.TxnCount), num(summary.ItemQty),
			money(summary.Subtotal), money(-summary.DiscountTotal), money(summary.Total)},
	}

	// ── 商品銷售 ──
	var prodQty, prodAmount int64
	prodRows := make([][]Cell, 0, len(summary.Products))
	for i, p := range summary.Products {
		comp := Cell{}
		if p.CompQty > 0 {
			comp = num(p.CompQty)
		}
		prodRows = append(prodRows, []Cell{num(int64(i + 1)), text(productCat[p.ProductID]), text(p.Name), num(p.Qty), comp, money(p.Amount)})
		prodQty += p.Qty
		prodAmount += p.Amount
	}
	products := Table{
		Columns: cols("排名", 6.0, "分類", 12.0, "品名", 26.0, "數量", 8.0, "招待", 8.0, "金額", 12.0),
		Rows:    prodRows,
		Total:   []Cell{text("合計"), {}, {}, num(prodQty), num(summary.CompQty), money(prodAmount)},
	}

	// ── 交易明細（含已刪除） ──
	timeOf := func(t Transaction) string {
		if len(t.CreatedAt) >= 16 {
			return t.CreatedAt[11:16]
		}
		return ""
	}
	dateOf := func(t Transaction) Cell {
		if d, err := parseDate(t.BusinessDate); err == nil {
			return dateCell(d)
		}
		return text(t.BusinessDate)
	}
	txnRows := make([][]Cell, 0, len(txns))
	for _, t := range txns {
		items := joinItems(len(t.Lines), func(i int) string { return fmt.Sprintf("%s×%d", t.Lines[i].Name, t.Lines[i].Qty) })
		status := "已完成"
		if t.Status == StatusVoided {
			status = "已刪除"
		}
		edits := Cell{}
		if t.EditCount > 0 {
			edits = num(t.EditCount)
		}
		txnRows = append(txnRows, []Cell{
			text(t.TxnNo), dateOf(t), text(timeOf(t)), text(status),
			text(labels.channel(t.Channel)), text(labels.paymentsText(&t)), text(items),
			num(t.ItemQty), money(t.Subtotal), money(-t.LineDiscount), money(-t.BoxDiscount), money(-t.PairDiscount),
			money(-t.OrderDiscount), money(t.Total),
			text(t.RefNo), text(t.Note), text(t.Cashier), text(t.PosNo), edits, text(t.VoidReason),
		})
	}
	txnsTable := Table{
		Columns: cols("交易序號", 16.0, "日期", 14.0, "時間", 7.0, "狀態", 8.0, "銷售方式", 11.0, "付款方式", 17.0,
			"品項", 48.0, "件數", 7.0, "原價", 10.0, "品項折扣", 10.0, "盒裝優惠", 10.0, "搭配優惠", 10.0, "整筆折扣", 10.0,
			"應收", 10.0,
			"百貨單號", 16.0, "備註", 20.0, "收銀員", 10.0, "機號", 6.0, "修改次數", 9.0, "刪除原因", 14.0),
		Rows: txnRows,
	}

	// ── 品項明細（不含已刪除） ──
	var lineRows [][]Cell
	for _, t := range done {
		for _, l := range t.Lines {
			combo := joinItems(len(l.Components), func(i int) string {
				return fmt.Sprintf("%s×%d", l.Components[i].Name, l.Components[i].Qty)
			})
			comp := ""
			if l.IsComp {
				comp = "是"
			}
			lineRows = append(lineRows, []Cell{
				text(t.TxnNo), dateOf(t), text(timeOf(t)), text(labels.channel(t.Channel)), text(labels.paymentsText(&t)),
				text(productCat[l.ProductID]), text(l.Name), money(l.UnitPrice), num(l.Qty), money(-l.Discount),
				text(comp), money(l.LineTotal), text(combo),
			})
		}
	}
	lines := Table{
		Columns: cols("交易序號", 16.0, "日期", 14.0, "時間", 7.0, "銷售方式", 11.0, "付款方式", 17.0, "分類", 10.0,
			"品名", 24.0, "單價", 9.0, "數量", 7.0, "折扣", 9.0, "招待", 6.0, "小計", 10.0, "組合內容", 30.0),
		Rows: lineRows,
	}

	return Report{
		Info:       info,
		Overview:   overview,
		ByCheckout: byCheckout,
		ByHour:     byHour,
		ByChannel:  byChannel,
		ByPayment:  byPayment,
		BoxUsage:   boxUsage,
		ByDate:     byDate,
		Products:   products,
		Txns:       txnsTable,
		Lines:      lines,
	}, nil
}

// ExportReport 整理報表並寫成 .xlsx 檔內容。
func ExportReport(s *Store, from, to string, labels ExportLabels, now time.Time) ([]byte, error) {
	r, err := BuildReport(s, from, to, labels, now)
	if err != nil {
		return nil, err
	}
	return WriteXLSX(r)
}

type formats struct {
	title, label, section, header, headerNum, text, num, money, date, pct, note,
	totalText, totalNum, totalMoney, totalPct, strongMoney int
}

func newFormats(f *excelize.File) (formats, error) {
	const font = "Microsoft JhengHei"
	numFmt, moneyFmt, pctFmt, dateFmtX := "#,##0", "$#,##0;[Red]-$#,##0", "0.0%", "yyyy-mm-dd"
	type spec struct {
		bold     bool
		size     float64
		color    string
		left     bool // 文字靠左並內縮一格，避免緊貼在左邊靠右對齊的數字後面
		right    bool
		numFmt   string
		header   bool
		totalTop bool
	}
	gray := "A1A1AA"
	mk := func(sp spec) (int, error) {
		size := sp.size
		if size == 0 {
			size = 11
		}
		st := &excelize.Style{Font: &excelize.Font{Family: font, Size: size, Bold: sp.bold, Color: sp.color}}
		if sp.left {
			st.Alignment = &excelize.Alignment{Horizontal: "left", Indent: 1}
		}
		if sp.right {
			st.Alignment = &excelize.Alignment{Horizontal: "right"}
		}
		if sp.numFmt != "" {
			nf := sp.numFmt
			st.CustomNumFmt = &nf
		}
		if sp.header {
			st.Fill = excelize.Fill{Type: "pattern", Pattern: 1, Color: []string{"F4F4F5"}}
			st.Border = []excelize.Border{{Type: "bottom", Color: gray, Style: 1}}
		}
		if sp.totalTop {
			st.Border = []excelize.Border{{Type: "top", Color: gray, Style: 1}}
		}
		return f.NewStyle(st)
	}
	var fm formats
	specs := []struct {
		dst *int
		sp  spec
	}{
		{&fm.title, spec{bold: true, size: 16}},
		{&fm.section, spec{bold: true, size: 12}},
		{&fm.header, spec{bold: true, left: true, header: true}},
		{&fm.headerNum, spec{bold: true, right: true, header: true}},
		{&fm.label, spec{left: true, color: "71717A"}},
		{&fm.text, spec{left: true}},
		{&fm.date, spec{left: true, numFmt: dateFmtX}},
		{&fm.note, spec{color: "71717A"}},
		{&fm.num, spec{numFmt: numFmt}},
		{&fm.money, spec{numFmt: moneyFmt}},
		{&fm.pct, spec{numFmt: pctFmt}},
		{&fm.totalText, spec{bold: true, left: true, totalTop: true}},
		{&fm.totalNum, spec{bold: true, numFmt: numFmt, totalTop: true}},
		{&fm.totalMoney, spec{bold: true, numFmt: moneyFmt, totalTop: true}},
		{&fm.totalPct, spec{bold: true, numFmt: pctFmt, totalTop: true}},
		{&fm.strongMoney, spec{bold: true, size: 14, numFmt: moneyFmt}},
	}
	for _, s := range specs {
		id, err := mk(s.sp)
		if err != nil {
			return fm, err
		}
		*s.dst = id
	}
	return fm, nil
}

// excelDate Excel 的日期序號（1899-12-30 起算的天數）。
func excelDate(d time.Time) int64 {
	base := time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC)
	day := time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, time.UTC)
	return int64(daysBetween(base, day))
}

// cellValue 回傳儲存格的值與格式；ok 為 false 表示不需要寫入（一般列的空白格）。
func cellValue(c Cell, fm formats, total bool) (value any, style int, ok bool) {
	pick := func(normal, tot int) int {
		if total {
			return tot
		}
		return normal
	}
	switch c.Kind {
	case CellText:
		// 空字串寫成空白格（保留格式），與 Excel 自己輸入時相同，COUNTA 等函數不會把它算進去
		if c.Text == "" {
			return nil, pick(fm.text, fm.totalText), true
		}
		return c.Text, pick(fm.text, fm.totalText), true
	case CellNum:
		return c.Num, pick(fm.num, fm.totalNum), true
	case CellMoney:
		return c.Num, pick(fm.money, fm.totalMoney), true
	case CellDate:
		return c.Num, pick(fm.date, fm.totalText), true
	case CellPct:
		return c.Pct, pick(fm.pct, fm.totalPct), true
	default:
		return nil, fm.totalText, total
	}
}

// rowWriter 寫入一列：一般工作表與串流工作表共用同一套表格寫法。
type rowWriter func(row int, cells []excelize.Cell) error

func cellsOf(values []Cell, fm formats, total bool) []excelize.Cell {
	out := make([]excelize.Cell, len(values))
	for i, c := range values {
		if v, st, ok := cellValue(c, fm, total); ok {
			out[i] = excelize.Cell{StyleID: st, Value: v}
		}
	}
	return out
}

// writeTable 從 row（1 起算）開始寫一張表格，回傳下一個空白列與最後一列資料。
func writeTable(write rowWriter, row int, t Table, fm formats) (next int, err error) {
	header := make([]excelize.Cell, len(t.Columns))
	for c, column := range t.Columns {
		// 數字欄的標題靠右，與數字對齊
		numeric := c < len(t.Total) && t.Total[c].numeric()
		for _, r := range t.Rows {
			if numeric {
				break
			}
			numeric = c < len(r) && r[c].numeric()
		}
		st := fm.header
		if numeric {
			st = fm.headerNum
		}
		header[c] = excelize.Cell{StyleID: st, Value: column.Name}
	}
	if err := write(row, header); err != nil {
		return 0, err
	}
	r := row + 1
	for _, cells := range t.Rows {
		if err := write(r, cellsOf(cells, fm, false)); err != nil {
			return 0, err
		}
		r++
	}
	if len(t.Rows) == 0 {
		if err := write(r, []excelize.Cell{{StyleID: fm.note, Value: "（無資料）"}}); err != nil {
			return 0, err
		}
		r++
	}
	if t.Total != nil {
		if err := write(r, cellsOf(t.Total, fm, true)); err != nil {
			return 0, err
		}
		r++
	}
	return r, nil
}

// sheetWriter 一般工作表逐格寫入（報表工作表資料少，不需要串流）。
func sheetWriter(f *excelize.File, sheet string) rowWriter {
	return func(row int, cells []excelize.Cell) error {
		for i, c := range cells {
			if c.StyleID == 0 && c.Value == nil {
				continue
			}
			ref, err := excelize.CoordinatesToCellName(i+1, row)
			if err != nil {
				return err
			}
			if c.Value != nil {
				if err := f.SetCellValue(sheet, ref, c.Value); err != nil {
					return err
				}
			}
			if err := f.SetCellStyle(sheet, ref, ref, c.StyleID); err != nil {
				return err
			}
		}
		return nil
	}
}

func intPtr(v int) *int       { return &v }
func strPtr(v string) *string { return &v }
func boolPtr(v bool) *bool    { return &v }

// printSetup 列印：A4、縮放成一頁寬；欄位多的改橫印。
func printSetup(f *excelize.File, sheet string, landscape bool) error {
	layout := &excelize.PageLayoutOptions{Size: intPtr(9), FitToWidth: intPtr(1), FitToHeight: intPtr(0)}
	if landscape {
		layout.Orientation = strPtr("landscape")
	}
	if err := f.SetSheetProps(sheet, &excelize.SheetPropsOptions{FitToPage: boolPtr(true)}); err != nil {
		return err
	}
	return f.SetPageLayout(sheet, layout)
}

// tableSheet 一張只有表格的工作表：凍結標題列、可篩選、列印時每頁重複標題列。
func tableSheet(f *excelize.File, name string, t Table, fm formats) error {
	if _, err := f.NewSheet(name); err != nil {
		return err
	}
	// 篩選會重設工作表屬性，因此要在列印設定之前；串流寫入前設定的屬性會一併保留
	if len(t.Rows) > 0 {
		last, err := excelize.CoordinatesToCellName(len(t.Columns), len(t.Rows)+1)
		if err != nil {
			return err
		}
		if err := f.AutoFilter(name, "A1:"+last, nil); err != nil {
			return err
		}
	}
	if err := printSetup(f, name, len(t.Columns) > 8); err != nil {
		return err
	}
	if err := f.SetDefinedName(&excelize.DefinedName{
		Name: "_xlnm.Print_Titles", RefersTo: fmt.Sprintf("'%s'!$1:$1", name), Scope: name,
	}); err != nil {
		return err
	}
	sw, err := f.NewStreamWriter(name)
	if err != nil {
		return err
	}
	for c, column := range t.Columns {
		if err := sw.SetColWidth(c+1, c+1, column.Width); err != nil {
			return err
		}
	}
	if err := sw.SetPanes(&excelize.Panes{
		Freeze: true, YSplit: 1, TopLeftCell: "A2", ActivePane: "bottomLeft",
		Selection: []excelize.Selection{{SQRef: "A2", ActiveCell: "A2", Pane: "bottomLeft"}},
	}); err != nil {
		return err
	}
	write := func(row int, cells []excelize.Cell) error {
		values := make([]any, len(cells))
		for i, c := range cells {
			if c.StyleID != 0 || c.Value != nil {
				values[i] = c
			}
		}
		ref, err := excelize.CoordinatesToCellName(1, row)
		if err != nil {
			return err
		}
		return sw.SetRow(ref, values)
	}
	if _, err := writeTable(write, 1, t, fm); err != nil {
		return err
	}
	return sw.Flush()
}

// WriteXLSX 把報表寫成 .xlsx 檔內容。
func WriteXLSX(r Report) ([]byte, error) {
	b, err := writeWorkbook(r)
	if err != nil {
		return nil, invalid("無法產生 Excel 檔：%v", err)
	}
	return b, nil
}

func writeWorkbook(r Report) ([]byte, error) {
	f := excelize.NewFile()
	defer f.Close()
	fm, err := newFormats(f)
	if err != nil {
		return nil, err
	}

	// 報表：基本資料、總覽，以及依銷售方式／付款方式／盒裝使用
	const sheet = "報表"
	if err := f.SetSheetName(f.GetSheetName(0), sheet); err != nil {
		return nil, err
	}
	if err := printSetup(f, sheet, false); err != nil {
		return nil, err
	}
	for c, w := range []float64{22, 16, 14, 10} {
		col, _ := excelize.ColumnNumberToName(c + 1)
		if err := f.SetColWidth(sheet, col, col, w); err != nil {
			return nil, err
		}
	}
	write := sheetWriter(f, sheet)
	put := func(row int, cells ...excelize.Cell) error { return write(row, cells) }
	if err := put(1, excelize.Cell{StyleID: fm.title, Value: "銷售報表"}); err != nil {
		return nil, err
	}
	row := 2
	for _, x := range r.Info {
		if err := put(row, excelize.Cell{StyleID: fm.label, Value: x.Label}, excelize.Cell{StyleID: fm.text, Value: x.Value}); err != nil {
			return nil, err
		}
		row++
	}
	row++
	if err := put(row, excelize.Cell{StyleID: fm.section, Value: "總覽"}); err != nil {
		return nil, err
	}
	row++
	for _, x := range r.Overview {
		label := excelize.Cell{StyleID: fm.text, Value: x.Label}
		value := cellsOf([]Cell{x.Value}, fm, false)[0]
		if x.Label == "銷售金額" && x.Value.Kind == CellMoney {
			value.StyleID = fm.strongMoney
		}
		if err := put(row, label, value); err != nil {
			return nil, err
		}
		row++
	}
	for _, sec := range []struct {
		title string
		table Table
	}{
		{"結帳方式", r.ByCheckout},
		{"盒裝銷售（6 入／12 入）", r.BoxUsage},
		{"時段帳", r.ByHour},
		{"依銷售方式", r.ByChannel},
		{"依付款方式", r.ByPayment},
	} {
		row++
		if err := put(row, excelize.Cell{StyleID: fm.section, Value: sec.title}); err != nil {
			return nil, err
		}
		if row, err = writeTable(write, row+1, sec.table, fm); err != nil {
			return nil, err
		}
	}
	row++
	for _, note := range []string{
		"※ 已刪除的交易不計入報表，只列在「交易明細」工作表（狀態為已刪除）。",
		"※ 折扣以負數表示；原價加上各項折扣即為銷售金額。",
		"※「商品銷售」與「品項明細」的金額為品項折扣後金額，未扣除盒裝優惠與整筆折扣。",
		"※ 盒裝銷售的金額為盒內品項實收金額（盒價）；時段帳依結帳時間，查詢多天時為各天同一時段的合計。",
	} {
		if err := put(row, excelize.Cell{StyleID: fm.note, Value: note}); err != nil {
			return nil, err
		}
		row++
	}

	for _, sec := range []struct {
		name  string
		table Table
	}{
		{"依日期", r.ByDate},
		{"商品銷售", r.Products},
		{"交易明細", r.Txns},
		{"品項明細", r.Lines},
	} {
		if err := tableSheet(f, sec.name, sec.table, fm); err != nil {
			return nil, err
		}
	}
	f.SetActiveSheet(0)
	buf, err := f.WriteToBuffer()
	if err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
