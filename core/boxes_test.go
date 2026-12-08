package core

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"
)

type boxCase struct {
	Name  string `json:"name"`
	Units []struct {
		Price int64 `json:"price"`
		Qty   int   `json:"qty"`
		Plain bool  `json:"plain"`
	} `json:"units"`
	ThreeBoxes int64       `json:"threeBoxes"`
	Manual     *[]BoxCount `json:"manual"`
	Expect     struct {
		Charged *int64   `json:"charged"`
		Boxes   []string `json:"boxes"`
		Error   bool     `json:"error"`
	} `json:"expect"`
}

// 與前端共用的測試案例（ui/tests/boxes.test.mjs 也會讀取同一份檔案）
func TestBoxSharedCases(t *testing.T) {
	raw, err := os.ReadFile("testdata/box_cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []boxCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	rules := DefaultBoxRules()
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			var units []Unit
			for i, g := range c.Units {
				for k := 0; k < g.Qty; k++ {
					units = append(units, Unit{ProductID: int64(i + 1), Name: fmt.Sprintf("品項%d", i+1), Price: g.Price, Plain: g.Plain})
				}
			}
			packing := Packing{}
			if c.Manual != nil {
				packing = Packing{Mode: PackingManual, Counts: *c.Manual}
			}
			p, err := Plan(units, rules, packing, c.ThreeBoxes)
			if c.Expect.Error {
				if err == nil {
					t.Fatal("應該要回報錯誤")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if c.Expect.Charged != nil && p.Charged != *c.Expect.Charged {
				t.Errorf("金額 %d，應為 %d", p.Charged, *c.Expect.Charged)
			}
			got := []string{}
			for _, b := range p.Boxes {
				got = append(got, fmt.Sprintf("%d%c", b.Size, b.Kind[0]))
				// 每盒都不會比散裝貴
				if b.Discount < 0 {
					t.Errorf("盒子比散裝貴：%+v", b)
				}
			}
			want := append([]string{}, c.Expect.Boxes...)
			slices.Sort(got)
			slices.Sort(want)
			if !slices.Equal(got, want) {
				t.Errorf("盒子 %v，應為 %v", got, want)
			}
			if p.Discount != p.Original-p.Charged {
				t.Errorf("優惠金額不一致")
			}
		})
	}
}

func TestBoxLargeOrdersAreFast(t *testing.T) {
	units := make([]Unit, 600)
	for i := range units {
		units[i] = Unit{ProductID: int64(i % 7), Name: "x", Price: []int64{42, 47, 57, 60}[i%4], Plain: i%4 == 0}
	}
	start := time.Now()
	p, err := Plan(units, DefaultBoxRules(), Packing{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if p.Charged >= p.Original {
		t.Errorf("應有盒裝優惠：%+v", p)
	}
	if time.Since(start) > 2*time.Second {
		t.Errorf("計算太慢：%v", time.Since(start))
	}
}
