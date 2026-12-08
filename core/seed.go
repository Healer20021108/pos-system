package core

// 第一次啟動時建立的商品資料（依門市菜單）。之後可在「商品設定」修改。

type namePrice struct {
	Name  string
	Price int64
}

// PlainDonut 唯一可裝「全原味盒」的商品（原味由程式固定，設定畫面不能更改）。
const PlainDonut = "原味糖霜甜甜圈"

// Donuts 門市原有的甜甜圈與預設售價。甜甜圈、夾心貝、蛋糕的品名固定，設定畫面不能修改。
var Donuts = []namePrice{
	{PlainDonut, 42},
	{"繽紛巧克力甜甜圈", 47},
	{"繽紛草莓甜甜圈", 47},
	{"海鹽焦糖甜甜圈", 47},
	{"杏仁白巧克力甜甜圈", 47},
	{"花生糖霜甜甜圈", 47},
	{"抹茶甜甜圈", 47},
	{"草莓糖霜甜甜圈", 47},
	{"巧克力糖霜甜甜圈", 47},
	{"肉桂糖甜甜圈", 47},
	{"可可餅乾甜甜圈", 57},
	{"榛果脆脆甜甜圈", 57},
}

// Shells 門市原有的夾心貝與預設售價（品名固定）。
var Shells = []namePrice{
	{"微笑檸檬夾心貝", 57},
	{"紐約起士夾心貝", 57},
	{"糖霜草莓夾心貝", 57},
}

// Cakes 門市原有的蛋糕與預設售價（品名固定）。
var Cakes = []namePrice{
	{"香草糖霜蛋糕", 47},
	{"醇黑巧克力糖霜蛋糕", 57},
	{"核桃巧克力蛋糕", 57},
	{"靜岡抹茶蛋糕", 57},
}

// IsLockedName 品名是否固定不能修改（門市原有的甜甜圈、夾心貝、蛋糕）。
func IsLockedName(name string) bool {
	for _, list := range [][]namePrice{Donuts, Shells, Cakes} {
		for _, p := range list {
			if p.Name == name {
				return true
			}
		}
	}
	return false
}

// ShortNames 門市菜單的預設簡稱（商品按鍵可改用簡稱顯示）。
var ShortNames = [][2]string{
	{"原味糖霜甜甜圈", "原味"},
	{"巧克力糖霜甜甜圈", "巧O"},
	{"抹茶甜甜圈", "抹O"},
	{"草莓糖霜甜甜圈", "草O"},
	{"繽紛巧克力甜甜圈", "繽巧"},
	{"繽紛草莓甜甜圈", "繽草"},
	{"杏仁白巧克力甜甜圈", "杏仁"},
	{"花生糖霜甜甜圈", "花生"},
	{"海鹽焦糖甜甜圈", "海鹽"},
	{"榛果脆脆甜甜圈", "脆脆"},
	{"可可餅乾甜甜圈", "可可"},
	{"肉桂糖甜甜圈", "肉桂"},
	{"微笑檸檬夾心貝", "檸檬"},
	{"紐約起士夾心貝", "起士"},
	{"糖霜草莓夾心貝", "草貝"},
	{"香草糖霜蛋糕", "香草"},
	{"醇黑巧克力糖霜蛋糕", "巧蛋"},
	{"核桃巧克力蛋糕", "核桃"},
	{"靜岡抹茶蛋糕", "抹蛋"},
}

// 飲品規格：(溫度, 尺寸, 價格)
func v(temp, size string, price int64) Variant {
	return Variant{Temp: temp, Size: size, Price: price}
}

func hotIced(m, l int64) []Variant {
	return []Variant{v("熱", "M", m), v("熱", "L", l), v("冰", "M", m), v("冰", "L", l)}
}

func insertSampleCatalog(s *Store) error {
	categories := []struct {
		name, color string
		boxable     bool
	}{
		{"甜甜圈", "#c0504d", true},
		{"夾心貝", "#d17a22", true},
		{"蛋糕", "#b8860b", true},
		{"期間限定", "#2e8b57", true},
		{"飲品", "#4f81bd", false},
		{"包材", "#6b7280", false},
		{"物販品", "#8064a2", false},
		{"贈品", "#b0507f", false},
	}
	ids := make([]int64, len(categories))
	for i, c := range categories {
		saved, err := s.SaveCategory(CategoryInput{
			Name: c.name, Color: c.color, SortOrder: int64(i), Active: true, Boxable: c.boxable,
		})
		if err != nil {
			return err
		}
		ids[i] = saved.ID
	}
	donut, shell, cake, limited, drink, pack, gift := ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[7]

	var order int64
	var firstErr error
	add := func(categoryID int64, name string, price int64, plain bool, group string, variants []Variant) Product {
		if firstErr != nil {
			return Product{}
		}
		order++
		p, err := s.SaveProduct(ProductInput{
			CategoryID: categoryID,
			Name:       name,
			Price:      price,
			SortOrder:  order,
			Active:     true,
			IsPlain:    plain,
			Group:      group,
			Variants:   variants,
		})
		firstErr = err
		return p
	}

	for _, d := range Donuts {
		add(donut, d.Name, d.Price, d.Name == PlainDonut, "", nil)
	}
	for _, d := range Shells {
		add(shell, d.Name, d.Price, false, "", nil)
	}
	for _, d := range Cakes {
		add(cake, d.Name, d.Price, false, "", nil)
	}
	for _, name := range []string{"巧克力雪人", "莓好聖誕老人", "焦糖麋鹿", "開心果聖誕樹"} {
		add(limited, name, 60, false, "", nil)
	}

	// 飲品
	add(drink, "美式咖啡", 0, false, "咖啡", hotIced(75, 90))
	add(drink, "拿鐵", 0, false, "咖啡", hotIced(95, 110))
	add(drink, "焦糖瑪琪朵", 0, false, "咖啡", hotIced(110, 125))
	add(drink, "摩卡", 0, false, "咖啡", hotIced(110, 125))
	add(drink, "卡布奇諾", 0, false, "咖啡", []Variant{v("熱", "M", 95), v("熱", "L", 110)})
	add(drink, "可可餅乾冰沙", 0, false, "冰沙", []Variant{v("", "M", 105), v("", "L", 125)})
	add(drink, "綜合野莓冰沙", 0, false, "冰沙", []Variant{v("", "M", 105), v("", "L", 125)})
	add(drink, "蜜香紅茶", 0, false, "茶類", []Variant{v("熱", "L", 85), v("冰", "L", 85)})
	add(drink, "鮮奶茶", 0, false, "茶類", hotIced(105, 120))
	add(drink, "水果茶", 0, false, "茶類", []Variant{v("熱", "L", 100)})
	add(drink, "經典熱巧克力", 0, false, "其他", []Variant{v("熱", "M", 110), v("熱", "L", 125)})
	add(drink, "牛奶", 0, false, "其他", []Variant{v("熱", "M", 90), v("冰", "M", 90)})

	// 包材
	add(pack, "2入袋", 1, false, "", nil)
	add(pack, "6入袋", 3, false, "", nil)
	add(pack, "12入袋", 5, false, "", nil)
	add(pack, "單顆紙袋", 1, false, "", nil)
	threeBox := add(pack, "三入盒", 20, false, "", nil)

	// 贈品
	add(gift, "Line禮物", 5, false, "", nil)
	add(gift, "第三方票券", 1, false, "", nil)

	if firstErr != nil {
		return firstErr
	}
	rules := DefaultBoxRules()
	rules.ThreeBoxProductID = &threeBox.ID
	rules.PairCategoryID = &limited
	_, err := s.SaveBoxRules(rules)
	return err
}
