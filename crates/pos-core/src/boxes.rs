//! 盒裝計價：依「盒子用了幾個」計算最優惠價格。
//!
//! 規則（金額可在設定中調整）：
//! - 綜合盒（例：6 入 $260、12 入 $460）以基準價（$47）計；高於基準價的品項補差價，
//!   低於基準價的品項（例：原味 $42）視同基準價。
//! - 全原味盒（例：6 入 $220、12 入 $400）：盒內全部是原味才適用。
//! - 任何一盒若比散裝還貴，就以散裝價計。
//! - 三入盒不打折：每個三入盒保留 3 顆以散裝價計（盒子費用由「三入盒」商品另計）。
//!
//! 自動模式找出總價最低、且盒數最少的裝法；指定模式依指定的盒數計算，其餘散裝。
//! 前端 `ui/js/boxes.js` 使用完全相同的演算法（以共用測試案例確保一致）。

use serde::{Deserialize, Serialize};

use crate::error::{PosError, Result};
use crate::model::{BoxResult, BoxRules, ComboComponent, PackPlan, Packing, PackingMode};

/// 一顆可裝盒的品項。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unit {
    pub product_id: i64,
    pub name: String,
    pub price: i64,
    pub plain: bool,
}

#[derive(Clone, Copy)]
struct BoxType {
    size: usize,
    price: i64,
    plain_price: i64,
}

/// 排序：散裝價（不超過基準價的部分）高的在前，再依售價、品號。
fn sort_units(units: &mut [Unit], tier: i64) {
    units.sort_by(|a, b| {
        b.price
            .min(tier)
            .cmp(&a.price.min(tier))
            .then(b.price.cmp(&a.price))
            .then(a.product_id.cmp(&b.product_id))
    });
}

fn sum_price(units: &[Unit]) -> i64 {
    units.iter().map(|u| u.price).sum()
}

fn excess(units: &[Unit], tier: i64) -> i64 {
    units.iter().map(|u| (u.price - tier).max(0)).sum()
}

fn mixed_cost(units: &[Unit], t: BoxType, tier: i64) -> i64 {
    (t.price + excess(units, tier)).min(sum_price(units))
}

fn plain_cost(units: &[Unit], t: BoxType) -> i64 {
    t.plain_price.min(sum_price(units))
}

/// 列舉 0..=caps[i] 的所有組合（字典序，前面的類型先變動最慢）。
fn for_each_combo(caps: &[usize], f: &mut dyn FnMut(&[usize])) {
    fn rec(caps: &[usize], cur: &mut Vec<usize>, f: &mut dyn FnMut(&[usize])) {
        if cur.len() == caps.len() {
            f(cur);
            return;
        }
        for v in 0..=caps[cur.len()] {
            cur.push(v);
            rec(caps, cur, f);
            cur.pop();
        }
    }
    rec(caps, &mut Vec::with_capacity(caps.len()), f);
}

struct Candidate {
    cost: i64,
    boxes: usize,
    plain_counts: Vec<usize>,
    mixed_counts: Vec<usize>,
    ascending: bool,
}

/// 計算盒裝方案。
///
/// - `units`：可裝盒的品項（每顆一筆）
/// - `three_boxes`：三入盒個數，每個保留 3 顆以散裝價計
pub fn plan(
    units: &[Unit],
    rules: &BoxRules,
    packing: &Packing,
    three_boxes: i64,
) -> Result<PackPlan> {
    let tier = rules.tier_price;
    let mut types: Vec<BoxType> = rules
        .boxes
        .iter()
        .filter(|b| b.size > 0)
        .map(|b| BoxType {
            size: b.size as usize,
            price: b.price,
            plain_price: b.plain_price,
        })
        .collect();
    types.sort_by_key(|t| std::cmp::Reverse(t.size));

    let n = units.len();
    let mut plain: Vec<Unit> = units.iter().filter(|u| u.plain).cloned().collect();
    let mut others: Vec<Unit> = units.iter().filter(|u| !u.plain).cloned().collect();
    sort_units(&mut plain, tier);
    sort_units(&mut others, tier);

    let manual = packing.mode == PackingMode::Manual;
    let wanted: Vec<usize> = types
        .iter()
        .map(|t| {
            packing
                .counts
                .iter()
                .filter(|c| c.size as usize == t.size)
                .map(|c| c.count.max(0) as usize)
                .sum()
        })
        .collect();
    let requested_three = (three_boxes.max(0) as usize).saturating_mul(3);

    // 三入盒不論自動或指定，都不可超過可裝盒的顆數（避免按錯多收包材費）
    if requested_three > n {
        return Err(PosError::invalid(format!(
            "三入盒 {three_boxes} 盒需要 {requested_three} 顆，目前只有 {n} 顆可裝盒，請減少三入盒"
        )));
    }
    if manual {
        let need: usize = types
            .iter()
            .zip(&wanted)
            .map(|(t, w)| t.size * w)
            .sum::<usize>()
            + requested_three;
        if need > n {
            return Err(PosError::invalid(format!(
                "裝盒設定需要 {need} 顆，目前只有 {n} 顆可裝盒，請調整盒數或改回自動"
            )));
        }
    }
    let reserve = requested_three.min(n);

    // 自動模式：若大盒的價格不高於等量的小盒，小盒最多用到「湊不滿一個大盒」的數量
    let caps = |plain_mode: bool| -> Vec<usize> {
        types
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let mut cap = n / t.size;
                for big in &types[..i] {
                    if big.size % t.size == 0 {
                        let k = big.size / t.size;
                        let (pb, ps) = if plain_mode {
                            (big.plain_price, t.plain_price)
                        } else {
                            (big.price, t.price)
                        };
                        if pb <= ps * k as i64 {
                            cap = cap.min(k - 1);
                        }
                    }
                }
                cap
            })
            .collect()
    };
    let (plain_caps, mixed_caps) = if manual {
        (wanted.clone(), wanted.clone())
    } else {
        (caps(true), caps(false))
    };

    let mut best: Option<Candidate> = None;
    for_each_combo(&plain_caps, &mut |pb: &[usize]| {
        let used_plain: usize = pb.iter().zip(&types).map(|(c, t)| c * t.size).sum();
        if used_plain > plain.len() {
            return;
        }
        let mut pool: Vec<Unit> = others.iter().chain(&plain[used_plain..]).cloned().collect();
        sort_units(&mut pool, tier);

        let mut plain_part = 0;
        let mut at = 0;
        for (c, t) in pb.iter().zip(&types) {
            for _ in 0..*c {
                plain_part += plain_cost(&plain[at..at + t.size], *t);
                at += t.size;
            }
        }

        let mut try_mixed = |mb: &[usize]| {
            let boxed: usize = mb.iter().zip(&types).map(|(c, t)| c * t.size).sum();
            if used_plain + boxed + reserve > n {
                return;
            }
            for ascending in [false, true] {
                let mut cost = plain_part;
                let mut pos = 0;
                let order: Vec<usize> = if ascending {
                    (0..types.len()).rev().collect()
                } else {
                    (0..types.len()).collect()
                };
                for &i in &order {
                    for _ in 0..mb[i] {
                        cost += mixed_cost(&pool[pos..pos + types[i].size], types[i], tier);
                        pos += types[i].size;
                    }
                }
                cost += sum_price(&pool[pos..]);
                let boxes = pb.iter().sum::<usize>() + mb.iter().sum::<usize>();
                let better = match &best {
                    None => true,
                    Some(b) => (cost, boxes) < (b.cost, b.boxes),
                };
                if better {
                    best = Some(Candidate {
                        cost,
                        boxes,
                        plain_counts: pb.to_vec(),
                        mixed_counts: mb.to_vec(),
                        ascending,
                    });
                }
            }
        };

        if manual {
            let mb: Vec<usize> = wanted.iter().zip(pb).map(|(w, p)| w - p).collect();
            try_mixed(&mb);
        } else {
            for_each_combo(&mixed_caps, &mut |mb: &[usize]| try_mixed(mb));
        }
    });

    let best = best.ok_or_else(|| PosError::invalid("無法計算裝盒方式"))?;
    Ok(build_plan(
        &best,
        &types,
        &plain,
        &others,
        tier,
        reserve,
        three_boxes.max(0),
    ))
}

fn aggregate(units: &[Unit]) -> Vec<ComboComponent> {
    let mut items: Vec<ComboComponent> = Vec::new();
    for u in units {
        match items
            .iter_mut()
            .find(|c| c.product_id == u.product_id && c.name == u.name)
        {
            Some(c) => c.qty += 1,
            None => items.push(ComboComponent {
                product_id: u.product_id,
                name: u.name.clone(),
                qty: 1,
            }),
        }
    }
    items
}

fn box_result(size: usize, kind: &str, units: &[Unit], price: i64) -> BoxResult {
    let original = sum_price(units);
    BoxResult {
        size: size as i64,
        kind: kind.to_string(),
        price,
        original,
        discount: original - price,
        items: aggregate(units),
    }
}

fn build_plan(
    best: &Candidate,
    types: &[BoxType],
    plain: &[Unit],
    others: &[Unit],
    tier: i64,
    reserve: usize,
    three_boxes: i64,
) -> PackPlan {
    let mut boxes = Vec::new();
    let mut at = 0;
    for (c, t) in best.plain_counts.iter().zip(types) {
        for _ in 0..*c {
            let u = &plain[at..at + t.size];
            boxes.push(box_result(t.size, "plain", u, plain_cost(u, *t)));
            at += t.size;
        }
    }
    let mut pool: Vec<Unit> = others.iter().chain(&plain[at..]).cloned().collect();
    sort_units(&mut pool, tier);
    let order: Vec<usize> = if best.ascending {
        (0..types.len()).rev().collect()
    } else {
        (0..types.len()).collect()
    };
    let mut pos = 0;
    for &i in &order {
        for _ in 0..best.mixed_counts[i] {
            let t = types[i];
            let u = &pool[pos..pos + t.size];
            boxes.push(box_result(t.size, "mixed", u, mixed_cost(u, t, tier)));
            pos += t.size;
        }
    }
    // 三入盒保留剩餘品項的最後幾顆（以散裝價計）
    let rest = &pool[pos..];
    let reserved = &rest[rest.len() - reserve..];
    for k in 0..three_boxes as usize {
        let from = (k * 3).min(reserved.len());
        let to = ((k + 1) * 3).min(reserved.len());
        let u = &reserved[from..to];
        boxes.push(box_result(3, "three", u, sum_price(u)));
    }
    let loose = &rest[..rest.len() - reserve];

    let original: i64 = sum_price(plain) + sum_price(others);
    let charged = best.cost;
    PackPlan {
        boxes,
        loose_qty: loose.len() as i64,
        eligible_qty: (plain.len() + others.len()) as i64,
        original,
        charged,
        discount: original - charged,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::BoxCount;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        units: Vec<CaseUnits>,
        #[serde(default)]
        three_boxes: i64,
        #[serde(default)]
        manual: Option<Vec<BoxCount>>,
        expect: Expect,
    }

    #[derive(Deserialize)]
    struct CaseUnits {
        price: i64,
        qty: usize,
        #[serde(default)]
        plain: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Expect {
        #[serde(default)]
        charged: Option<i64>,
        #[serde(default)]
        boxes: Vec<String>,
        #[serde(default)]
        error: bool,
    }

    /// 與前端共用的測試案例（ui/tests/boxes.test.mjs 也會讀取同一份檔案）
    #[test]
    fn shared_cases() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../tests/box_cases.json")).unwrap();
        let rules = BoxRules::default();
        for c in cases {
            let mut units = Vec::new();
            for (i, g) in c.units.iter().enumerate() {
                for _ in 0..g.qty {
                    units.push(Unit {
                        product_id: i as i64 + 1,
                        name: format!("品項{}", i + 1),
                        price: g.price,
                        plain: g.plain,
                    });
                }
            }
            let packing = match c.manual {
                Some(counts) => Packing {
                    mode: PackingMode::Manual,
                    counts,
                },
                None => Packing::default(),
            };
            let r = plan(&units, &rules, &packing, c.three_boxes);
            if c.expect.error {
                assert!(r.is_err(), "{}：應該要回報錯誤", c.name);
                continue;
            }
            let p = r.unwrap_or_else(|e| panic!("{}：{e}", c.name));
            if let Some(ch) = c.expect.charged {
                assert_eq!(p.charged, ch, "{}：金額", c.name);
            }
            let mut got: Vec<String> = p
                .boxes
                .iter()
                .map(|b| format!("{}{}", b.size, &b.kind[..1]))
                .collect();
            got.sort();
            let mut want = c.expect.boxes.clone();
            want.sort();
            assert_eq!(got, want, "{}：盒子", c.name);
            // 每盒都不會比散裝貴
            assert!(p.boxes.iter().all(|b| b.discount >= 0), "{}", c.name);
            assert_eq!(p.discount, p.original - p.charged);
        }
    }

    #[test]
    fn large_orders_are_fast() {
        let units: Vec<Unit> = (0..600)
            .map(|i| Unit {
                product_id: i % 7,
                name: "x".into(),
                price: [42, 47, 57, 60][i as usize % 4],
                plain: i % 4 == 0,
            })
            .collect();
        let start = std::time::Instant::now();
        let p = plan(&units, &BoxRules::default(), &Packing::default(), 0).unwrap();
        assert!(p.charged < p.original);
        assert!(start.elapsed().as_millis() < 2000);
    }
}
