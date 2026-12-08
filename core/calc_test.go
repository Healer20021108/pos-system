package core

import (
	"slices"
	"testing"
)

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

// 5 = $60 期間限定（可裝盒、可搭配）；6 = 拿鐵，大杯為「拿鐵（冰・L）」
func pairCtx() PricingContext {
	rules := DefaultBoxRules()
	cat := int64(4)
	rules.PairCategoryID = &cat
	return PricingContext{
		Rules:       rules,
		Boxable:     map[int64]bool{1: false, 2: true, 5: false},
		PairItems:   map[int64]bool{5: true},
		LargeDrinks: map[DrinkKey]bool{{6, "拿鐵（冰・L）"}: true},
	}
}

func limited(qty int64) DraftLine {
	l := line(60, qty)
	l.ProductID = 5
	l.Name = "焦糖麋鹿"
	return l
}

func latte(size string, qty int64) DraftLine {
	l := line(110, qty)
	l.ProductID = 6
	l.Name = "拿鐵（冰・" + size + "）"
	return l
}

func TestLimitedWithLargeDrinkGetsPairDiscount(t *testing.T) {
	ctx := pairCtx()
	run := func(lines ...DraftLine) Computed { return mustCompute(t, draft(lines...), ctx) }

	// 一顆配一杯，無上限；組數取兩者較少的一方
	if c := run(limited(1), latte("L", 1)); c.PairCount != 1 || c.PairDiscount != 15 || c.Total != 60+110-15 {
		t.Fatalf("一組：%+v", c)
	}
	if c := run(limited(3), latte("L", 2)); c.PairCount != 2 {
		t.Fatalf("3 顆 2 杯：%d", c.PairCount)
	}
	if c := run(limited(2), latte("L", 5)); c.PairCount != 2 {
		t.Fatalf("2 顆 5 杯：%d", c.PairCount)
	}

	// 中杯不算；打折或招待的飲品不算
	if c := run(limited(1), latte("M", 1)); c.PairDiscount != 0 {
		t.Fatal("中杯不適用")
	}
	d := latte("L", 1)
	d.Discount = 10
	if c := run(limited(1), d); c.PairDiscount != 0 {
		t.Fatal("打折的飲品不適用")
	}

	// 不與盒裝疊加，選划算的：6 顆期間限定裝盒只省 $22，搭 6 杯省 $90
	if c := run(limited(6), latte("L", 6)); c.PairCount != 6 || c.BoxDiscount != 0 || len(c.Boxes) != 0 || c.DiscountTotal != 90 {
		t.Fatalf("搭配較划算：%+v", c)
	}

	// 5 顆甜甜圈＋1 顆期間限定湊成 6 入盒（省 $22）比搭配（省 $15）划算
	if c := run(line(47, 5), limited(1), latte("L", 1)); c.PairCount != 0 || c.BoxDiscount != 22 {
		t.Fatalf("裝盒較划算：%+v", c)
	}

	// 外送平台不適用
	dr := draft(limited(1), latte("L", 1))
	dr.Channel = "ubereats"
	if c := mustCompute(t, dr, ctx); c.PairDiscount != 0 {
		t.Fatal("外送平台不適用")
	}

	// 未設定搭配分類時不使用
	if c := mustCompute(t, draft(limited(1), latte("L", 1)), boxCtx()); c.PairDiscount != 0 {
		t.Fatal("未設定搭配分類")
	}
}

func TestDeliveryPlatformsGetNoBoxDeal(t *testing.T) {
	for _, channel := range []string{"ubereats", "foodpanda"} {
		// 12 顆（含三入盒）也一律單點價；指定裝盒不生效
		three := line(20, 1)
		three.ProductID = 99
		d := draft(line(47, 12), three)
		d.Channel = channel
		d.Packing = Packing{Mode: PackingManual, Counts: []BoxCount{{Size: 6, Count: 2}}}
		c := mustCompute(t, d, boxCtx())
		if c.BoxDiscount != 0 || len(c.Boxes) != 0 || c.Packing.Mode == PackingManual || len(c.Packing.Counts) != 0 ||
			c.Total != 47*12+20 {
			t.Fatalf("%s：%+v", channel, c)
		}
	}
	// 外帶照常有盒裝優惠
	if c := mustCompute(t, draft(line(47, 12)), boxCtx()); c.BoxDiscount <= 0 {
		t.Fatal("外帶應有盒裝優惠")
	}
}

func TestSplitPaymentsMustMatchTotal(t *testing.T) {
	pay := func(m string, a int64) PaymentPart { return PaymentPart{Method: m, Amount: a} }
	ctx := PricingContext{}
	d := draft(line(50, 2)) // 100
	c := mustCompute(t, d, ctx)
	if !slices.Equal(c.Payments, []PaymentPart{pay("cash", 100)}) || c.Payment != "cash" {
		t.Fatalf("單一付款：%+v", c.Payments)
	}

	// 點數 20 + 現金 80；同一種合併；主要付款方式為金額最大者
	d.Payment = ""
	d.Payments = []PaymentPart{pay("mall", 20), pay("cash", 50), pay(" cash ", 30)}
	c = mustCompute(t, d, ctx)
	if !slices.Equal(c.Payments, []PaymentPart{pay("mall", 20), pay("cash", 80)}) || c.Payment != "cash" {
		t.Fatalf("多種付款：%+v %s", c.Payments, c.Payment)
	}

	// 合計不符、金額為 0 或負數、沒填付款方式 → 錯誤
	for _, bad := range [][]PaymentPart{
		{pay("mall", 20), pay("cash", 70)},
		{pay("mall", 0), pay("cash", 100)},
		{pay("mall", -10), pay("cash", 110)},
		{pay(" ", 100)},
		nil,
	} {
		d.Payments = bad
		if _, err := Compute(d, ctx); err == nil {
			t.Fatalf("應拒絕：%+v", bad)
		}
	}

	// 全部招待（應收 0）
	comp := line(50, 1)
	comp.IsComp = true
	d = draft(comp)
	if c := mustCompute(t, d, ctx); !slices.Equal(c.Payments, []PaymentPart{pay("cash", 0)}) {
		t.Fatalf("招待：%+v", c.Payments)
	}
	d.Payments = []PaymentPart{pay("card", 0)}
	if c := mustCompute(t, d, ctx); c.Payment != "card" {
		t.Fatalf("招待指定付款：%s", c.Payment)
	}
}
