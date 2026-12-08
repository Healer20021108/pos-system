package core

// 盒裝計價：依「盒子用了幾個」計算最優惠價格。
//
// 規則（金額可在設定中調整）：
//   - 綜合盒（例：6 入 $260、12 入 $460）以基準價（$47）計；高於基準價的品項補差價，
//     低於基準價的品項（例：原味 $42）視同基準價。
//   - 全原味盒（例：6 入 $220、12 入 $400）：盒內全部是原味才適用。
//   - 任何一盒若比散裝還貴，就以散裝價計。
//   - 三入盒不打折：每個三入盒保留 3 顆以散裝價計（盒子費用由「三入盒」商品另計）。
//
// 自動模式找出總價最低、且盒數最少的裝法；指定模式依指定的盒數計算，其餘散裝。
// 前端 ui/js/boxes.js 使用完全相同的演算法（以共用測試案例 testdata/box_cases.json 確保一致）。

import "sort"

// Unit 一顆可裝盒的品項。
type Unit struct {
	ProductID int64  `json:"productId"`
	Name      string `json:"name"`
	Price     int64  `json:"price"`
	Plain     bool   `json:"plain"`
}

type boxType struct {
	size       int
	price      int64
	plainPrice int64
}

// sortUnits 排序：散裝價（不超過基準價的部分）高的在前，再依售價、品號。
func sortUnits(units []Unit, tier int64) {
	sort.SliceStable(units, func(i, j int) bool {
		a, b := units[i], units[j]
		if x, y := min(a.Price, tier), min(b.Price, tier); x != y {
			return x > y
		}
		if a.Price != b.Price {
			return a.Price > b.Price
		}
		return a.ProductID < b.ProductID
	})
}

func sumPrice(units []Unit) int64 {
	var s int64
	for _, u := range units {
		s += u.Price
	}
	return s
}

func excess(units []Unit, tier int64) int64 {
	var s int64
	for _, u := range units {
		s += max(u.Price-tier, 0)
	}
	return s
}

func mixedCost(units []Unit, t boxType, tier int64) int64 {
	return min(t.price+excess(units, tier), sumPrice(units))
}

func plainCost(units []Unit, t boxType) int64 {
	return min(t.plainPrice, sumPrice(units))
}

// forEachCombo 列舉 0..=caps[i] 的所有組合（字典序，前面的類型變動最慢）。
func forEachCombo(caps []int, f func([]int)) {
	cur := make([]int, 0, len(caps))
	var rec func()
	rec = func() {
		if len(cur) == len(caps) {
			f(cur)
			return
		}
		for v := 0; v <= caps[len(cur)]; v++ {
			cur = append(cur, v)
			rec()
			cur = cur[:len(cur)-1]
		}
	}
	rec()
}

type candidate struct {
	cost        int64
	boxes       int
	plainCounts []int
	mixedCounts []int
	ascending   bool
}

func sumInts(xs []int) int {
	s := 0
	for _, x := range xs {
		s += x
	}
	return s
}

func concatUnits(a, b []Unit) []Unit {
	out := make([]Unit, 0, len(a)+len(b))
	out = append(out, a...)
	return append(out, b...)
}

// boxOrder 綜合盒的裝盒順序：由大到小，或由小到大。
func boxOrder(n int, ascending bool) []int {
	order := make([]int, n)
	for i := range order {
		if ascending {
			order[i] = n - 1 - i
		} else {
			order[i] = i
		}
	}
	return order
}

// Plan 計算盒裝方案。
//
//   - units：可裝盒的品項（每顆一筆）
//   - threeBoxes：三入盒個數，每個保留 3 顆以散裝價計
func Plan(units []Unit, rules BoxRules, packing Packing, threeBoxes int64) (PackPlan, error) {
	tier := rules.TierPrice
	var types []boxType
	for _, b := range rules.Boxes {
		if b.Size > 0 {
			types = append(types, boxType{size: int(b.Size), price: b.Price, plainPrice: b.PlainPrice})
		}
	}
	sort.SliceStable(types, func(i, j int) bool { return types[i].size > types[j].size })

	n := len(units)
	var plain, others []Unit
	for _, u := range units {
		if u.Plain {
			plain = append(plain, u)
		} else {
			others = append(others, u)
		}
	}
	sortUnits(plain, tier)
	sortUnits(others, tier)

	manual := packing.Mode == PackingManual
	wanted := make([]int, len(types))
	for i, t := range types {
		for _, c := range packing.Counts {
			if int(c.Size) == t.size {
				wanted[i] += int(max(c.Count, 0))
			}
		}
	}
	requestedThree := int(max(threeBoxes, 0)) * 3

	// 三入盒不論自動或指定，都不可超過可裝盒的顆數（避免按錯多收包材費）
	if requestedThree > n {
		return PackPlan{}, invalid("三入盒 %d 盒需要 %d 顆，目前只有 %d 顆可裝盒，請減少三入盒", threeBoxes, requestedThree, n)
	}
	if manual {
		need := requestedThree
		for i, t := range types {
			need += t.size * wanted[i]
		}
		if need > n {
			return PackPlan{}, invalid("裝盒設定需要 %d 顆，目前只有 %d 顆可裝盒，請調整盒數或改回自動", need, n)
		}
	}
	reserve := min(requestedThree, n)

	// 自動模式：若大盒的價格不高於等量的小盒，小盒最多用到「湊不滿一個大盒」的數量
	caps := func(plainMode bool) []int {
		out := make([]int, len(types))
		for i, t := range types {
			c := n / t.size
			for _, big := range types[:i] {
				if big.size%t.size == 0 {
					k := big.size / t.size
					pb, ps := big.price, t.price
					if plainMode {
						pb, ps = big.plainPrice, t.plainPrice
					}
					if pb <= ps*int64(k) {
						c = min(c, k-1)
					}
				}
			}
			out[i] = c
		}
		return out
	}
	var plainCaps, mixedCaps []int
	if manual {
		plainCaps, mixedCaps = wanted, wanted
	} else {
		plainCaps, mixedCaps = caps(true), caps(false)
	}

	var best *candidate
	forEachCombo(plainCaps, func(pb []int) {
		usedPlain := 0
		for i, c := range pb {
			usedPlain += c * types[i].size
		}
		if usedPlain > len(plain) {
			return
		}
		pool := concatUnits(others, plain[usedPlain:])
		sortUnits(pool, tier)

		var plainPart int64
		at := 0
		for i, c := range pb {
			t := types[i]
			for k := 0; k < c; k++ {
				plainPart += plainCost(plain[at:at+t.size], t)
				at += t.size
			}
		}

		tryMixed := func(mb []int) {
			boxed := 0
			for i, c := range mb {
				boxed += c * types[i].size
			}
			if usedPlain+boxed+reserve > n {
				return
			}
			for _, ascending := range []bool{false, true} {
				cost := plainPart
				pos := 0
				for _, i := range boxOrder(len(types), ascending) {
					t := types[i]
					for k := 0; k < mb[i]; k++ {
						cost += mixedCost(pool[pos:pos+t.size], t, tier)
						pos += t.size
					}
				}
				cost += sumPrice(pool[pos:])
				boxes := sumInts(pb) + sumInts(mb)
				if best == nil || cost < best.cost || (cost == best.cost && boxes < best.boxes) {
					best = &candidate{
						cost:        cost,
						boxes:       boxes,
						plainCounts: append([]int(nil), pb...),
						mixedCounts: append([]int(nil), mb...),
						ascending:   ascending,
					}
				}
			}
		}

		if manual {
			mb := make([]int, len(wanted))
			for i := range wanted {
				mb[i] = wanted[i] - pb[i]
			}
			tryMixed(mb)
		} else {
			forEachCombo(mixedCaps, tryMixed)
		}
	})

	if best == nil {
		return PackPlan{}, invalid("無法計算裝盒方式")
	}
	return buildPlan(best, types, plain, others, tier, reserve, max(threeBoxes, 0)), nil
}

func aggregate(units []Unit) []ComboComponent {
	items := []ComboComponent{}
	for _, u := range units {
		found := false
		for i := range items {
			if items[i].ProductID == u.ProductID && items[i].Name == u.Name {
				items[i].Qty++
				found = true
				break
			}
		}
		if !found {
			items = append(items, ComboComponent{ProductID: u.ProductID, Name: u.Name, Qty: 1})
		}
	}
	return items
}

func boxResult(size int, kind string, units []Unit, price int64) BoxResult {
	original := sumPrice(units)
	return BoxResult{
		Size:     int64(size),
		Kind:     kind,
		Price:    price,
		Original: original,
		Discount: original - price,
		Items:    aggregate(units),
	}
}

func buildPlan(best *candidate, types []boxType, plain, others []Unit, tier int64, reserve int, threeBoxes int64) PackPlan {
	boxes := []BoxResult{}
	at := 0
	for i, c := range best.plainCounts {
		t := types[i]
		for k := 0; k < c; k++ {
			u := plain[at : at+t.size]
			boxes = append(boxes, boxResult(t.size, "plain", u, plainCost(u, t)))
			at += t.size
		}
	}
	pool := concatUnits(others, plain[at:])
	sortUnits(pool, tier)
	pos := 0
	for _, i := range boxOrder(len(types), best.ascending) {
		t := types[i]
		for k := 0; k < best.mixedCounts[i]; k++ {
			u := pool[pos : pos+t.size]
			boxes = append(boxes, boxResult(t.size, "mixed", u, mixedCost(u, t, tier)))
			pos += t.size
		}
	}
	// 三入盒保留剩餘品項的最後幾顆（以散裝價計）
	rest := pool[pos:]
	reserved := rest[len(rest)-reserve:]
	for k := 0; k < int(threeBoxes); k++ {
		from := min(k*3, len(reserved))
		to := min((k+1)*3, len(reserved))
		u := reserved[from:to]
		boxes = append(boxes, boxResult(3, "three", u, sumPrice(u)))
	}
	loose := rest[:len(rest)-reserve]

	original := sumPrice(plain) + sumPrice(others)
	return PackPlan{
		Boxes:       boxes,
		LooseQty:    int64(len(loose)),
		EligibleQty: int64(len(plain) + len(others)),
		Original:    original,
		Charged:     best.cost,
		Discount:    original - best.cost,
	}
}
