package core

import "testing"

func line(price, qty int64) DraftLine {
	return DraftLine{ProductID: 1, Name: "原味", UnitPrice: price, Qty: qty}
}

func draft(lines ...DraftLine) OrderDraft {
	return OrderDraft{Lines: lines, Channel: "takeout", Payment: "cash"}
}

func boxCtx() PricingContext {
	rules := DefaultBoxRules()
	three := int64(99)
	rules.ThreeBoxProductID = &three
	// 1 = $47 甜甜圈、2 = 原味
	return PricingContext{Rules: rules, Boxable: map[int64]bool{1: false, 2: true}}
}

func mustCompute(t *testing.T, d OrderDraft, ctx PricingContext) Computed {
	t.Helper()
	c, err := Compute(d, ctx)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestBoxDiscountAppliesAndExcludesDiscountedLines(t *testing.T) {
	// 6 顆 $47 → 6 入 $260（優惠 22）
	c := mustCompute(t, draft(line(47, 6)), boxCtx())
	if c.BoxDiscount != 22 || c.Total != 260 || len(c.Boxes) != 1 {
		t.Fatalf("6 入盒：%+v", c)
	}

	// 其中 1 顆另外打折 → 只剩 5 顆可裝盒，不成盒
	d1 := line(47, 1)
	d1.Discount = 14
	c = mustCompute(t, draft(line(47, 5), d1), boxCtx())
	if c.BoxDiscount != 0 || c.Total != 47*6-14 {
		t.Fatalf("打折品項不裝盒：%+v", c)
	}

	// 招待的品項也不計入
	comp := line(47, 1)
	comp.IsComp = true
	if c = mustCompute(t, draft(line(47, 5), comp), boxCtx()); c.BoxDiscount != 0 {
		t.Fatalf("招待品項不裝盒：%+v", c)
	}

	// 兩個三入盒（包材 $20）→ 6 顆保留散裝
	three := line(20, 2)
	three.ProductID = 99
	three.Name = "三入盒"
	c = mustCompute(t, draft(line(47, 6), three), boxCtx())
	if c.BoxDiscount != 0 || c.Total != 282+40 {
		t.Fatalf("三入盒：%+v", c)
	}

	// 整筆折扣在盒裝優惠之後計算，不可超過
	d := draft(line(47, 6))
	d.OrderDiscount = 261
	if _, err := Compute(d, boxCtx()); err == nil {
		t.Fatal("整筆折扣超過應收金額應回報錯誤")
	}
	d.OrderDiscount = 60
	if c = mustCompute(t, d, boxCtx()); c.Total != 200 {
		t.Fatalf("整筆折扣：%d", c.Total)
	}

	// 指定盒數不足 → 錯誤
	d = draft(line(47, 5))
	d.Packing = Packing{Mode: PackingManual, Counts: []BoxCount{{Size: 6, Count: 1}}}
	if _, err := Compute(d, boxCtx()); err == nil {
		t.Fatal("指定盒數不足應回報錯誤")
	}
}

func TestTotalsWithLineAndOrderDiscount(t *testing.T) {
	a := line(50, 3) // 150
	a.Discount = 15
	b := line(45, 2) // 90, 招待
	b.IsComp = true
	b.Discount = 1 // 招待時忽略輸入的折扣
	d := draft(a, b, line(30, 1))
	d.OrderDiscount = 5
	c := mustCompute(t, d, PricingContext{})
	if c.Subtotal != 270 || c.LineDiscount != 15+90 || c.DiscountTotal != 110 || c.Total != 160 || c.ItemQty != 6 {
		t.Fatalf("金額不正確：%+v", c)
	}
	if c.Lines[1].LineTotal != 0 {
		t.Fatalf("招待金額應為 0：%+v", c.Lines[1])
	}
}

func TestRejectsBadInput(t *testing.T) {
	bad := []OrderDraft{
		draft(),
		draft(line(50, 0)),
		draft(line(50, MaxQty+1)),
		draft(line(-1, 1)),
	}
	l := line(50, 1)
	l.Discount = 51
	bad = append(bad, draft(l))
	d := draft(line(50, 1))
	d.OrderDiscount = 51
	bad = append(bad, d)
	d = draft(line(50, 1))
	d.Channel = " "
	bad = append(bad, d)
	for i, d := range bad {
		if _, err := Compute(d, PricingContext{}); err == nil {
			t.Errorf("第 %d 個應回報錯誤", i+1)
		}
	}
}

func TestComboMustBeComplete(t *testing.T) {
	l := line(300, 1)
	l.ComboSize = 6
	l.Components = []ComboComponent{{ProductID: 2, Name: "巧克力", Qty: 5}}
	if _, err := Compute(draft(l), PricingContext{}); err == nil {
		t.Fatal("組合未選滿應回報錯誤")
	}
	l.Components[0].Qty = 6
	if c := mustCompute(t, draft(l), PricingContext{}); c.Total != 300 {
		t.Fatalf("組合金額：%d", c.Total)
	}

	plain := line(50, 1)
	plain.Components = []ComboComponent{{ProductID: 2, Name: "x", Qty: 1}}
	if _, err := Compute(draft(plain), PricingContext{}); err == nil {
		t.Fatal("一般商品不可有組合內容")
	}
}
