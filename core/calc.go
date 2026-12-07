package core

// 金額計算與防呆驗證。前端畫面也會即時計算金額，但入帳時一律以這裡的結果為準。

import "strings"

// PricingContext 計算盒裝優惠所需的商品資訊。
type PricingContext struct {
	Rules BoxRules
	// 可裝盒的商品：品號 → 是否為原味。
	Boxable map[int64]bool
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
	Lines         []TxnLine
	Subtotal      int64
	LineDiscount  int64
	BoxDiscount   int64
	OrderDiscount int64
	DiscountTotal int64
	Total         int64
	ItemQty       int64
	Packing       Packing
	Boxes         []BoxResult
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
	if strings.TrimSpace(draft.Payment) == "" {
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

	// 盒裝優惠：可裝盒、未打折、非招待的品項才計入
	var units []Unit
	for _, l := range lines {
		plain, ok := ctx.Boxable[l.ProductID]
		if !ok || l.IsComp || l.Discount > 0 || l.ComboSize > 0 {
			continue
		}
		for k := int64(0); k < l.Qty; k++ {
			units = append(units, Unit{ProductID: l.ProductID, Name: l.Name, Price: l.UnitPrice, Plain: plain})
		}
	}
	var threeBoxes int64
	if id := ctx.Rules.ThreeBoxProductID; id != nil {
		for _, l := range lines {
			if l.ProductID == *id {
				threeBoxes += l.Qty
			}
		}
	}
	plan, err := Plan(units, ctx.Rules, draft.Packing, threeBoxes)
	if err != nil {
		return Computed{}, err
	}
	boxDiscount := plan.Discount
	afterLines := subtotal - lineDiscount - boxDiscount
	if draft.OrderDiscount < 0 {
		return Computed{}, invalid("整筆折扣不可為負數")
	}
	if draft.OrderDiscount > afterLines {
		return Computed{}, invalid("整筆折扣 %d 元超過應收金額 %d 元", draft.OrderDiscount, afterLines)
	}

	return Computed{
		Lines:         lines,
		Subtotal:      subtotal,
		LineDiscount:  lineDiscount,
		BoxDiscount:   boxDiscount,
		OrderDiscount: draft.OrderDiscount,
		DiscountTotal: lineDiscount + boxDiscount + draft.OrderDiscount,
		Total:         afterLines - draft.OrderDiscount,
		ItemQty:       itemQty,
		Packing:       draft.Packing,
		Boxes:         plan.Boxes,
	}, nil
}
