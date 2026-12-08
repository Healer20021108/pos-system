package core

// 金額計算與防呆驗證。前端畫面也會即時計算金額，但入帳時一律以這裡的結果為準。

import (
	"sort"
	"strings"
)

// PricingContext 計算盒裝優惠所需的商品資訊。
type PricingContext struct {
	Rules BoxRules
	// 可裝盒的商品：品號 → 是否為原味。
	Boxable map[int64]bool
	// 搭配優惠分類（期間限定）中的商品。
	PairItems map[int64]bool
	// 大杯飲品：（品號, 規格品名），例如 (拿鐵, 「拿鐵（冰・L）」)。
	LargeDrinks map[DrinkKey]bool
}

// DrinkKey 飲品規格：品號與規格品名。
type DrinkKey struct {
	ProductID int64
	Name      string
}

const (
	// MaxQty 單一品項數量上限，防止誤按造成異常數量（例如 1111）。
	MaxQty int64 = 999
	// MaxPrice 單價上限。
	MaxPrice int64 = 1_000_000
	// MaxLines 一筆交易最多的明細數。
	MaxLines = 200
)

type Computed struct {
	Lines        []TxnLine
	Subtotal     int64
	LineDiscount int64
	BoxDiscount  int64
	// 搭配優惠（期間限定＋大杯飲品）。
	PairDiscount int64
	// 搭配成功的組數。
	PairCount     int64
	OrderDiscount int64
	DiscountTotal int64
	Total         int64
	ItemQty       int64
	Packing       Packing
	Boxes         []BoxResult
	// 主要付款方式（金額最大的一種）。
	Payment  string
	Payments []PaymentPart
}

// Compute 驗證並計算一筆交易的金額。
func Compute(draft OrderDraft, ctx PricingContext) (Computed, error) {
	if len(draft.Lines) == 0 {
		return Computed{}, invalid("交易內容是空的，請先點選商品")
	}
	if len(draft.Lines) > MaxLines {
		return Computed{}, invalid("一筆交易最多 %d 個品項，請分開結帳", MaxLines)
	}
	if strings.TrimSpace(draft.Channel) == "" {
		return Computed{}, invalid("請選擇銷售方式")
	}
	if strings.TrimSpace(draft.Payment) == "" && len(draft.Payments) == 0 {
		return Computed{}, invalid("請選擇付款方式")
	}

	lines := make([]TxnLine, 0, len(draft.Lines))
	for i, l := range draft.Lines {
		no := i + 1
		name := strings.TrimSpace(l.Name)
		if name == "" {
			return Computed{}, invalid("第 %d 項缺少品名", no)
		}
		if l.Qty < 1 || l.Qty > MaxQty {
			return Computed{}, invalid("「%s」數量需介於 1 到 %d", name, MaxQty)
		}
		if l.UnitPrice < 0 || l.UnitPrice > MaxPrice {
			return Computed{}, invalid("「%s」單價不正確", name)
		}
		gross := l.UnitPrice * l.Qty
		discount := gross
		if !l.IsComp {
			if l.Discount < 0 {
				return Computed{}, invalid("「%s」折扣不可為負數", name)
			}
			if l.Discount > gross {
				return Computed{}, invalid("「%s」折扣 %d 元超過金額 %d 元", name, l.Discount, gross)
			}
			discount = l.Discount
		}

		if l.ComboSize > 0 {
			var picked int64
			for _, c := range l.Components {
				if c.Qty <= 0 {
					return Computed{}, invalid("「%s」組合內容數量不正確", name)
				}
				picked += c.Qty
			}
			if picked != l.ComboSize {
				return Computed{}, invalid("「%s」需挑選 %d 件，目前選了 %d 件", name, l.ComboSize, picked)
			}
		} else if l.ComboSize < 0 || len(l.Components) > 0 {
			return Computed{}, invalid("「%s」不是組合商品", name)
		}

		lines = append(lines, TxnLine{
			ProductID:  l.ProductID,
			Name:       name,
			UnitPrice:  l.UnitPrice,
			Qty:        l.Qty,
			Discount:   discount,
			IsComp:     l.IsComp,
			ComboSize:  l.ComboSize,
			Components: append([]ComboComponent{}, l.Components...),
			Gross:      gross,
			LineTotal:  gross - discount,
		})
	}

	var subtotal, lineDiscount, itemQty int64
	for _, l := range lines {
		subtotal += l.Gross
		lineDiscount += l.Discount
		itemQty += l.Qty
	}

	// 盒裝優惠：可裝盒、未打折、非招待的品項才計入；外送平台不適用盒裝優惠（一律單點價）
	// 搭配優惠：期間限定每顆可搭一杯大杯飲品折抵，不與盒裝疊加（同樣只算未打折、非招待的品項）
	boxDeal := BoxDealApplies(draft.Channel)
	packing := Packing{}
	if boxDeal {
		packing = draft.Packing
	}
	var units, pairUnits []Unit // pairUnits：可裝盒的期間限定
	var pairLoose, drinks int64 // pairLoose：不可裝盒的期間限定（搭配不影響盒裝）
	for _, l := range lines {
		if !boxDeal || l.IsComp || l.Discount > 0 || l.ComboSize > 0 {
			continue
		}
		if ctx.LargeDrinks[DrinkKey{l.ProductID, l.Name}] {
			drinks += l.Qty
		}
		pairable := ctx.PairItems[l.ProductID]
		plain, ok := ctx.Boxable[l.ProductID]
		if !ok {
			if pairable {
				pairLoose += l.Qty
			}
			continue
		}
		for k := int64(0); k < l.Qty; k++ {
			u := Unit{ProductID: l.ProductID, Name: l.Name, Price: l.UnitPrice, Plain: plain}
			if pairable {
				pairUnits = append(pairUnits, u)
			} else {
				units = append(units, u)
			}
		}
	}
	var threeBoxes int64
	if id := ctx.Rules.ThreeBoxProductID; id != nil && boxDeal {
		for _, l := range lines {
			if l.ProductID == *id {
				threeBoxes += l.Qty
			}
		}
	}
	var pairAmount int64
	if ctx.Rules.PairCategoryID != nil {
		pairAmount = max(ctx.Rules.PairDiscount, 0)
	}
	if pairAmount == 0 {
		drinks = 0
	}
	plan, pairCount, err := planWithPairs(units, pairUnits, pairLoose, drinks, pairAmount, ctx.Rules, packing, threeBoxes)
	if err != nil {
		return Computed{}, err
	}
	boxDiscount := plan.Discount
	pairDiscount := pairCount * pairAmount
	afterLines := subtotal - lineDiscount - boxDiscount - pairDiscount
	if draft.OrderDiscount < 0 {
		return Computed{}, invalid("整筆折扣不可為負數")
	}
	if draft.OrderDiscount > afterLines {
		return Computed{}, invalid("整筆折扣 %d 元超過應收金額 %d 元", draft.OrderDiscount, afterLines)
	}
	total := afterLines - draft.OrderDiscount
	payments, err := splitPayments(draft, total)
	if err != nil {
		return Computed{}, err
	}

	return Computed{
		Lines:         lines,
		Subtotal:      subtotal,
		LineDiscount:  lineDiscount,
		BoxDiscount:   boxDiscount,
		PairDiscount:  pairDiscount,
		PairCount:     pairCount,
		OrderDiscount: draft.OrderDiscount,
		DiscountTotal: lineDiscount + boxDiscount + pairDiscount + draft.OrderDiscount,
		Total:         total,
		ItemQty:       itemQty,
		Packing:       packing,
		Boxes:         plan.Boxes,
		Payment:       MainPayment(payments),
		Payments:      payments,
	}, nil
}

// planWithPairs 盒裝方案＋搭配優惠：不疊加，找出兩者合計折扣最多的組合（相同時多搭配）。
//
// 不可裝盒的期間限定先拿去搭配；再依序把可裝盒的期間限定（散裝價低的先）移出盒裝改為搭配，
// 逐一比較。指定裝盒時，盒數湊不齊的組合略過；全部都不行時回報原本（不搭配）的錯誤。
func planWithPairs(units, pairUnits []Unit, pairLoose, drinks, amount int64, rules BoxRules, packing Packing, threeBoxes int64) (PackPlan, int64, error) {
	tier := rules.TierPrice
	pairUnits = append([]Unit(nil), pairUnits...)
	sort.SliceStable(pairUnits, func(i, j int) bool {
		a, b := pairUnits[i], pairUnits[j]
		if x, y := min(a.Price, tier), min(b.Price, tier); x != y {
			return x < y
		}
		if a.Price != b.Price {
			return a.Price < b.Price
		}
		return a.ProductID > b.ProductID
	})
	maxPairs := max(min(drinks, pairLoose+int64(len(pairUnits))), 0)
	free := min(pairLoose, maxPairs)
	movable := int(maxPairs - free)

	var (
		best      PackPlan
		bestPairs int64
		bestSaved int64
		found     bool
		firstErr  error
	)
	for j := 0; j <= movable; j++ {
		pool := make([]Unit, 0, len(units)+len(pairUnits)-j)
		pool = append(pool, units...)
		pool = append(pool, pairUnits[j:]...)
		p, err := Plan(pool, rules, packing, threeBoxes)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		pairs := free + int64(j)
		saved := p.Discount + pairs*amount
		if !found || saved >= bestSaved {
			best, bestPairs, bestSaved, found = p, pairs, saved, true
		}
	}
	if !found {
		if firstErr == nil {
			firstErr = invalid("無法計算裝盒方式")
		}
		return PackPlan{}, 0, firstErr
	}
	return best, bestPairs, nil
}

// splitPayments 整理付款方式：同一種合併、去掉空白；各筆金額需大於 0 且合計等於應收金額。
func splitPayments(draft OrderDraft, total int64) ([]PaymentPart, error) {
	if len(draft.Payments) == 0 {
		return []PaymentPart{{Method: strings.TrimSpace(draft.Payment), Amount: total}}, nil
	}
	var parts []PaymentPart
	for _, p := range draft.Payments {
		method := strings.TrimSpace(p.Method)
		if method == "" {
			return nil, invalid("請選擇付款方式")
		}
		if p.Amount < 0 || (p.Amount == 0 && total > 0) {
			return nil, invalid("付款金額需大於 0")
		}
		merged := false
		for i := range parts {
			if parts[i].Method == method {
				parts[i].Amount += p.Amount
				merged = true
				break
			}
		}
		if !merged {
			parts = append(parts, PaymentPart{Method: method, Amount: p.Amount})
		}
	}
	var paid int64
	for _, p := range parts {
		paid += p.Amount
	}
	if paid != total {
		return nil, invalid("付款金額合計 %d 元與應收金額 %d 元不符", paid, total)
	}
	if total == 0 {
		parts = parts[:1]
	}
	return parts, nil
}

// MainPayment 金額最大的付款方式（相同時取先輸入的）。
func MainPayment(parts []PaymentPart) string {
	best := -1
	for i, p := range parts {
		if best < 0 || p.Amount > parts[best].Amount {
			best = i
		}
	}
	if best < 0 {
		return ""
	}
	return parts[best].Method
}
