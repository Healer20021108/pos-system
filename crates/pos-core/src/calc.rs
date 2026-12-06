//! 金額計算與防呆驗證。
//!
//! 前端畫面也會即時計算金額，但入帳時一律以這裡的結果為準。

use std::collections::{HashMap, HashSet};

use crate::boxes::{self, Unit};
use crate::error::{PosError, Result};
use crate::model::{
    box_deal_applies, BoxResult, BoxRules, OrderDraft, PackPlan, Packing, PaymentPart, TxnLine,
};

/// 計算盒裝優惠所需的商品資訊。
#[derive(Debug, Clone, Default)]
pub struct PricingContext {
    pub rules: BoxRules,
    /// 可裝盒的商品：品號 → 是否為原味。
    pub boxable: HashMap<i64, bool>,
    /// 搭配優惠分類（期間限定）中的商品。
    pub pair_items: HashSet<i64>,
    /// 大杯飲品：（品號, 規格品名），例如 (拿鐵, 「拿鐵（冰・L）」)。
    pub large_drinks: HashSet<(i64, String)>,
}

/// 單一品項數量上限，防止誤按造成異常數量（例如 1111）。
pub const MAX_QTY: i64 = 999;
/// 單價上限。
pub const MAX_PRICE: i64 = 1_000_000;
/// 一筆交易最多的明細數。
pub const MAX_LINES: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Computed {
    pub lines: Vec<TxnLine>,
    pub subtotal: i64,
    pub line_discount: i64,
    pub box_discount: i64,
    /// 搭配優惠（期間限定＋大杯飲品）。
    pub pair_discount: i64,
    /// 搭配成功的組數。
    pub pair_count: i64,
    pub order_discount: i64,
    pub discount_total: i64,
    pub total: i64,
    pub item_qty: i64,
    pub packing: Packing,
    pub boxes: Vec<BoxResult>,
    /// 主要付款方式（金額最大的一種）。
    pub payment: String,
    pub payments: Vec<PaymentPart>,
}

/// 驗證並計算一筆交易的金額。
pub fn compute(draft: &OrderDraft, ctx: &PricingContext) -> Result<Computed> {
    if draft.lines.is_empty() {
        return Err(PosError::invalid("交易內容是空的，請先點選商品"));
    }
    if draft.lines.len() > MAX_LINES {
        return Err(PosError::invalid(format!(
            "一筆交易最多 {MAX_LINES} 個品項，請分開結帳"
        )));
    }
    if draft.channel.trim().is_empty() {
        return Err(PosError::invalid("請選擇銷售方式"));
    }
    if draft.payment.trim().is_empty() && draft.payments.is_empty() {
        return Err(PosError::invalid("請選擇付款方式"));
    }

    let mut lines = Vec::with_capacity(draft.lines.len());
    for (i, l) in draft.lines.iter().enumerate() {
        let no = i + 1;
        let name = l.name.trim();
        if name.is_empty() {
            return Err(PosError::invalid(format!("第 {no} 項缺少品名")));
        }
        if !(1..=MAX_QTY).contains(&l.qty) {
            return Err(PosError::invalid(format!(
                "「{name}」數量需介於 1 到 {MAX_QTY}"
            )));
        }
        if !(0..=MAX_PRICE).contains(&l.unit_price) {
            return Err(PosError::invalid(format!("「{name}」單價不正確")));
        }
        let gross = l.unit_price * l.qty;
        let discount = if l.is_comp {
            gross
        } else {
            if l.discount < 0 {
                return Err(PosError::invalid(format!("「{name}」折扣不可為負數")));
            }
            if l.discount > gross {
                return Err(PosError::invalid(format!(
                    "「{name}」折扣 {} 元超過金額 {gross} 元",
                    l.discount
                )));
            }
            l.discount
        };

        if l.combo_size > 0 {
            if l.components.iter().any(|c| c.qty <= 0) {
                return Err(PosError::invalid(format!("「{name}」組合內容數量不正確")));
            }
            let picked: i64 = l.components.iter().map(|c| c.qty).sum();
            if picked != l.combo_size {
                return Err(PosError::invalid(format!(
                    "「{name}」需挑選 {} 件，目前選了 {picked} 件",
                    l.combo_size
                )));
            }
        } else if l.combo_size < 0 || !l.components.is_empty() {
            return Err(PosError::invalid(format!("「{name}」不是組合商品")));
        }

        lines.push(TxnLine {
            product_id: l.product_id,
            name: name.to_string(),
            unit_price: l.unit_price,
            qty: l.qty,
            discount,
            is_comp: l.is_comp,
            combo_size: l.combo_size,
            components: l.components.clone(),
            gross,
            line_total: gross - discount,
        });
    }

    let subtotal: i64 = lines.iter().map(|l| l.gross).sum();
    let line_discount: i64 = lines.iter().map(|l| l.discount).sum();

    // 盒裝優惠：可裝盒、未打折、非招待的品項才計入；外送平台不適用盒裝優惠（一律單點價）
    // 搭配優惠：期間限定每顆可搭一杯大杯飲品折抵，不與盒裝疊加（同樣只算未打折、非招待的品項）
    let box_deal = box_deal_applies(&draft.channel);
    let packing = if box_deal {
        draft.packing.clone()
    } else {
        Packing::default()
    };
    let mut units = Vec::new();
    let mut pair_units = Vec::new(); // 可裝盒的期間限定
    let mut pair_loose = 0; // 不可裝盒的期間限定（搭配不影響盒裝）
    let mut drinks = 0;
    for l in lines.iter().filter(|_| box_deal) {
        if l.is_comp || l.discount > 0 || l.combo_size > 0 {
            continue;
        }
        if ctx.large_drinks.contains(&(l.product_id, l.name.clone())) {
            drinks += l.qty;
        }
        let pairable = ctx.pair_items.contains(&l.product_id);
        let Some(&plain) = ctx.boxable.get(&l.product_id) else {
            if pairable {
                pair_loose += l.qty;
            }
            continue;
        };
        for _ in 0..l.qty {
            let u = Unit {
                product_id: l.product_id,
                name: l.name.clone(),
                price: l.unit_price,
                plain,
            };
            if pairable {
                pair_units.push(u);
            } else {
                units.push(u);
            }
        }
    }
    let three_boxes: i64 = match ctx.rules.three_box_product_id {
        Some(id) if box_deal => lines
            .iter()
            .filter(|l| l.product_id == id)
            .map(|l| l.qty)
            .sum(),
        _ => 0,
    };
    let pair_amount = if ctx.rules.pair_category_id.is_some() {
        ctx.rules.pair_discount.max(0)
    } else {
        0
    };
    let (plan, pair_count) = plan_with_pairs(
        units,
        pair_units,
        pair_loose,
        if pair_amount > 0 { drinks } else { 0 },
        pair_amount,
        &ctx.rules,
        &packing,
        three_boxes,
    )?;
    let box_discount = plan.discount;
    let pair_discount = pair_count * pair_amount;
    let after_lines = subtotal - line_discount - box_discount - pair_discount;
    if draft.order_discount < 0 {
        return Err(PosError::invalid("整筆折扣不可為負數"));
    }
    if draft.order_discount > after_lines {
        return Err(PosError::invalid(format!(
            "整筆折扣 {} 元超過應收金額 {after_lines} 元",
            draft.order_discount
        )));
    }
    let item_qty = lines.iter().map(|l| l.qty).sum();
    let total = after_lines - draft.order_discount;
    let payments = split_payments(draft, total)?;
    let payment = main_payment(&payments);

    Ok(Computed {
        lines,
        subtotal,
        line_discount,
        box_discount,
        pair_discount,
        pair_count,
        order_discount: draft.order_discount,
        discount_total: line_discount + box_discount + pair_discount + draft.order_discount,
        total,
        item_qty,
        packing,
        boxes: plan.boxes,
        payment,
        payments,
    })
}

/// 盒裝方案＋搭配優惠：不疊加，找出兩者合計折扣最多的組合（相同時多搭配）。
///
/// 不可裝盒的期間限定先拿去搭配；再依序把可裝盒的期間限定（散裝價低的先）移出盒裝改為搭配，
/// 逐一比較。指定裝盒時，盒數湊不齊的組合略過；全部都不行時回報原本（不搭配）的錯誤。
#[allow(clippy::too_many_arguments)]
fn plan_with_pairs(
    units: Vec<Unit>,
    mut pair_units: Vec<Unit>,
    pair_loose: i64,
    drinks: i64,
    amount: i64,
    rules: &BoxRules,
    packing: &Packing,
    three_boxes: i64,
) -> Result<(PackPlan, i64)> {
    let tier = rules.tier_price;
    pair_units.sort_by(|a, b| {
        a.price
            .min(tier)
            .cmp(&b.price.min(tier))
            .then(a.price.cmp(&b.price))
            .then(b.product_id.cmp(&a.product_id))
    });
    let max_pairs = drinks.min(pair_loose + pair_units.len() as i64).max(0);
    let free = pair_loose.min(max_pairs);
    let movable = (max_pairs - free) as usize;
    let mut best: Option<(i64, PackPlan, i64)> = None;
    let mut first_err = None;
    for j in 0..=movable {
        let mut pool = units.clone();
        pool.extend_from_slice(&pair_units[j..]);
        match boxes::plan(&pool, rules, packing, three_boxes) {
            Ok(p) => {
                let pairs = free + j as i64;
                let saved = p.discount + pairs * amount;
                if best.as_ref().is_none_or(|b| saved >= b.0) {
                    best = Some((saved, p, pairs));
                }
            }
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    match best {
        Some((_, p, pairs)) => Ok((p, pairs)),
        None => Err(first_err.unwrap_or_else(|| PosError::invalid("無法計算裝盒方式"))),
    }
}

/// 整理付款方式：同一種合併、去掉空白；各筆金額需大於 0 且合計等於應收金額。
fn split_payments(draft: &OrderDraft, total: i64) -> Result<Vec<PaymentPart>> {
    if draft.payments.is_empty() {
        return Ok(vec![PaymentPart {
            method: draft.payment.trim().to_string(),
            amount: total,
        }]);
    }
    let mut parts: Vec<PaymentPart> = Vec::new();
    for p in &draft.payments {
        let method = p.method.trim();
        if method.is_empty() {
            return Err(PosError::invalid("請選擇付款方式"));
        }
        if p.amount < 0 || (p.amount == 0 && total > 0) {
            return Err(PosError::invalid("付款金額需大於 0"));
        }
        match parts.iter_mut().find(|x| x.method == method) {
            Some(x) => x.amount += p.amount,
            None => parts.push(PaymentPart {
                method: method.to_string(),
                amount: p.amount,
            }),
        }
    }
    let paid: i64 = parts.iter().map(|p| p.amount).sum();
    if paid != total {
        return Err(PosError::invalid(format!(
            "付款金額合計 {paid} 元與應收金額 {total} 元不符"
        )));
    }
    if total == 0 {
        parts.truncate(1);
    }
    Ok(parts)
}

/// 金額最大的付款方式（相同時取先輸入的）。
pub fn main_payment(parts: &[PaymentPart]) -> String {
    let mut best: Option<&PaymentPart> = None;
    for p in parts {
        if best.is_none_or(|b| p.amount > b.amount) {
            best = Some(p);
        }
    }
    best.map(|p| p.method.clone()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ComboComponent, DraftLine};

    fn line(price: i64, qty: i64) -> DraftLine {
        DraftLine {
            product_id: 1,
            name: "原味".into(),
            unit_price: price,
            qty,
            discount: 0,
            is_comp: false,
            combo_size: 0,
            components: vec![],
        }
    }

    fn draft(lines: Vec<DraftLine>) -> OrderDraft {
        OrderDraft {
            lines,
            order_discount: 0,
            packing: Packing::default(),
            channel: "takeout".into(),
            payment: "cash".into(),
            payments: vec![],
            ref_no: String::new(),
            note: String::new(),
        }
    }

    fn box_ctx() -> PricingContext {
        PricingContext {
            rules: BoxRules {
                three_box_product_id: Some(99),
                ..BoxRules::default()
            },
            // 1 = $47 甜甜圈、2 = 原味
            boxable: HashMap::from([(1, false), (2, true)]),
            ..PricingContext::default()
        }
    }

    /// 5 = $60 期間限定（可裝盒、可搭配）；6 = 拿鐵，大杯為「拿鐵（冰・L）」
    fn pair_ctx() -> PricingContext {
        PricingContext {
            rules: BoxRules {
                pair_category_id: Some(4),
                ..BoxRules::default()
            },
            boxable: HashMap::from([(1, false), (2, true), (5, false)]),
            pair_items: HashSet::from([5]),
            large_drinks: HashSet::from([(6, "拿鐵（冰・L）".to_string())]),
        }
    }

    fn limited(qty: i64) -> DraftLine {
        DraftLine {
            product_id: 5,
            name: "焦糖麋鹿".into(),
            ..line(60, qty)
        }
    }

    fn latte(size: &str, qty: i64) -> DraftLine {
        DraftLine {
            product_id: 6,
            name: format!("拿鐵（冰・{size}）"),
            ..line(110, qty)
        }
    }

    #[test]
    fn limited_with_large_drink_gets_pair_discount() {
        let ctx = pair_ctx();
        let run = |lines: Vec<DraftLine>| compute(&draft(lines), &ctx).unwrap();

        // 一顆配一杯，無上限；組數取兩者較少的一方
        let c = run(vec![limited(1), latte("L", 1)]);
        assert_eq!(
            (c.pair_count, c.pair_discount, c.total),
            (1, 15, 60 + 110 - 15)
        );
        assert_eq!(run(vec![limited(3), latte("L", 2)]).pair_count, 2);
        assert_eq!(run(vec![limited(2), latte("L", 5)]).pair_count, 2);

        // 中杯不算；打折或招待的飲品不算
        assert_eq!(run(vec![limited(1), latte("M", 1)]).pair_discount, 0);
        let mut d = latte("L", 1);
        d.discount = 10;
        assert_eq!(run(vec![limited(1), d]).pair_discount, 0);

        // 不與盒裝疊加，選划算的：6 顆期間限定裝盒只省 $22，搭 6 杯省 $90
        let c = run(vec![limited(6), latte("L", 6)]);
        assert_eq!((c.pair_count, c.box_discount, c.boxes.len()), (6, 0, 0));
        assert_eq!(c.discount_total, 90);

        // 5 顆甜甜圈＋1 顆期間限定湊成 6 入盒（省 $22）比搭配（省 $15）划算
        let c = run(vec![line(47, 5), limited(1), latte("L", 1)]);
        assert_eq!((c.pair_count, c.box_discount), (0, 22));

        // 外送平台不適用
        let mut d = draft(vec![limited(1), latte("L", 1)]);
        d.channel = "ubereats".into();
        assert_eq!(compute(&d, &ctx).unwrap().pair_discount, 0);

        // 未設定搭配分類時不使用
        let c = compute(&draft(vec![limited(1), latte("L", 1)]), &box_ctx()).unwrap();
        assert_eq!(c.pair_discount, 0);
    }

    #[test]
    fn box_discount_applies_and_excludes_discounted_lines() {
        // 6 顆 $47 → 6 入 $260（優惠 22）
        let c = compute(&draft(vec![line(47, 6)]), &box_ctx()).unwrap();
        assert_eq!(c.box_discount, 22);
        assert_eq!(c.total, 260);
        assert_eq!(c.boxes.len(), 1);

        // 其中 1 顆另外打折 → 只剩 5 顆可裝盒，不成盒
        let mut d1 = line(47, 1);
        d1.discount = 14;
        let c = compute(&draft(vec![line(47, 5), d1]), &box_ctx()).unwrap();
        assert_eq!(c.box_discount, 0);
        assert_eq!(c.total, 47 * 6 - 14);

        // 招待的品項也不計入
        let mut comp = line(47, 1);
        comp.is_comp = true;
        let c = compute(&draft(vec![line(47, 5), comp]), &box_ctx()).unwrap();
        assert_eq!(c.box_discount, 0);

        // 兩個三入盒（包材 $20）→ 6 顆保留散裝
        let mut three = line(20, 2);
        three.product_id = 99;
        three.name = "三入盒".into();
        let c = compute(&draft(vec![line(47, 6), three]), &box_ctx()).unwrap();
        assert_eq!(c.box_discount, 0);
        assert_eq!(c.total, 282 + 40);

        // 整筆折扣在盒裝優惠之後計算，不可超過
        let mut d = draft(vec![line(47, 6)]);
        d.order_discount = 261;
        assert!(compute(&d, &box_ctx()).is_err());
        d.order_discount = 60;
        assert_eq!(compute(&d, &box_ctx()).unwrap().total, 200);

        // 指定盒數不足 → 錯誤
        let mut d = draft(vec![line(47, 5)]);
        d.packing = Packing {
            mode: crate::model::PackingMode::Manual,
            counts: vec![crate::model::BoxCount { size: 6, count: 1 }],
        };
        assert!(compute(&d, &box_ctx()).is_err());
    }

    #[test]
    fn delivery_platforms_get_no_box_deal() {
        for channel in ["ubereats", "foodpanda"] {
            // 12 顆（含三入盒）也一律單點價；指定裝盒不生效
            let mut three = line(20, 1);
            three.product_id = 99;
            let mut d = draft(vec![line(47, 12), three]);
            d.channel = channel.into();
            d.packing = Packing {
                mode: crate::model::PackingMode::Manual,
                counts: vec![crate::model::BoxCount { size: 6, count: 2 }],
            };
            let c = compute(&d, &box_ctx()).unwrap();
            assert_eq!(c.box_discount, 0, "{channel}");
            assert!(c.boxes.is_empty());
            assert_eq!(c.packing, Packing::default());
            assert_eq!(c.total, 47 * 12 + 20);
        }
        // 外帶照常有盒裝優惠
        let c = compute(&draft(vec![line(47, 12)]), &box_ctx()).unwrap();
        assert!(c.box_discount > 0);
    }

    #[test]
    fn totals_with_line_and_order_discount() {
        let mut a = line(50, 3); // 150
        a.discount = 15;
        let mut b = line(45, 2); // 90, 招待
        b.is_comp = true;
        b.discount = 1; // 招待時忽略輸入的折扣
        let mut d = draft(vec![a, b, line(30, 1)]);
        d.order_discount = 5;
        let c = compute(&d, &PricingContext::default()).unwrap();
        assert_eq!(c.subtotal, 270);
        assert_eq!(c.line_discount, 15 + 90);
        assert_eq!(c.discount_total, 110);
        assert_eq!(c.total, 160);
        assert_eq!(c.item_qty, 6);
        assert_eq!(c.lines[1].line_total, 0);
    }

    #[test]
    fn rejects_bad_input() {
        assert!(compute(&draft(vec![]), &PricingContext::default()).is_err());
        assert!(compute(&draft(vec![line(50, 0)]), &PricingContext::default()).is_err());
        assert!(compute(
            &draft(vec![line(50, MAX_QTY + 1)]),
            &PricingContext::default()
        )
        .is_err());
        assert!(compute(&draft(vec![line(-1, 1)]), &PricingContext::default()).is_err());
        let mut l = line(50, 1);
        l.discount = 51;
        assert!(compute(&draft(vec![l]), &PricingContext::default()).is_err());
        let mut d = draft(vec![line(50, 1)]);
        d.order_discount = 51;
        assert!(compute(&d, &PricingContext::default()).is_err());
        let mut d = draft(vec![line(50, 1)]);
        d.channel = " ".into();
        assert!(compute(&d, &PricingContext::default()).is_err());
    }

    #[test]
    fn split_payments_must_match_total() {
        let pay = |m: &str, a: i64| PaymentPart {
            method: m.into(),
            amount: a,
        };
        let mut d = draft(vec![line(50, 2)]); // 100
        let c = compute(&d, &PricingContext::default()).unwrap();
        assert_eq!(c.payments, vec![pay("cash", 100)]);
        assert_eq!(c.payment, "cash");

        // 點數 20 + 現金 80；同一種合併；主要付款方式為金額最大者
        d.payment = String::new();
        d.payments = vec![pay("mall", 20), pay("cash", 50), pay(" cash ", 30)];
        let c = compute(&d, &PricingContext::default()).unwrap();
        assert_eq!(c.payments, vec![pay("mall", 20), pay("cash", 80)]);
        assert_eq!(c.payment, "cash");

        // 合計不符、金額為 0 或負數、沒填付款方式 → 錯誤
        d.payments = vec![pay("mall", 20), pay("cash", 70)];
        assert!(compute(&d, &PricingContext::default()).is_err());
        d.payments = vec![pay("mall", 0), pay("cash", 100)];
        assert!(compute(&d, &PricingContext::default()).is_err());
        d.payments = vec![pay("mall", -10), pay("cash", 110)];
        assert!(compute(&d, &PricingContext::default()).is_err());
        d.payments = vec![pay(" ", 100)];
        assert!(compute(&d, &PricingContext::default()).is_err());
        d.payments = vec![];
        assert!(compute(&d, &PricingContext::default()).is_err());

        // 全部招待（應收 0）
        let mut comp = line(50, 1);
        comp.is_comp = true;
        let mut d = draft(vec![comp]);
        assert_eq!(
            compute(&d, &PricingContext::default()).unwrap().payments,
            vec![pay("cash", 0)]
        );
        d.payments = vec![pay("card", 0)];
        assert_eq!(
            compute(&d, &PricingContext::default()).unwrap().payment,
            "card"
        );
    }

    #[test]
    fn combo_must_be_complete() {
        let mut l = line(300, 1);
        l.combo_size = 6;
        l.components = vec![ComboComponent {
            product_id: 2,
            name: "巧克力".into(),
            qty: 5,
        }];
        assert!(compute(&draft(vec![l.clone()]), &PricingContext::default()).is_err());
        l.components[0].qty = 6;
        assert_eq!(
            compute(&draft(vec![l]), &PricingContext::default())
                .unwrap()
                .total,
            300
        );

        let mut plain = line(50, 1);
        plain.components = vec![ComboComponent {
            product_id: 2,
            name: "x".into(),
            qty: 1,
        }];
        assert!(compute(&draft(vec![plain]), &PricingContext::default()).is_err());
    }
}
