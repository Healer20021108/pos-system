//! 金額計算與防呆驗證。
//!
//! 前端畫面也會即時計算金額，但入帳時一律以這裡的結果為準。

use std::collections::HashMap;

use crate::boxes::{self, Unit};
use crate::error::{PosError, Result};
use crate::model::{
    box_deal_applies, BoxResult, BoxRules, OrderDraft, Packing, PaymentPart, TxnLine,
};

/// 計算盒裝優惠所需的商品資訊。
#[derive(Debug, Clone, Default)]
pub struct PricingContext {
    pub rules: BoxRules,
    /// 可裝盒的商品：品號 → 是否為原味。
    pub boxable: HashMap<i64, bool>,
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
    let box_deal = box_deal_applies(&draft.channel);
    let packing = if box_deal {
        draft.packing.clone()
    } else {
        Packing::default()
    };
    let mut units = Vec::new();
    for l in lines.iter().filter(|_| box_deal) {
        let Some(&plain) = ctx.boxable.get(&l.product_id) else {
            continue;
        };
        if l.is_comp || l.discount > 0 || l.combo_size > 0 {
            continue;
        }
        for _ in 0..l.qty {
            units.push(Unit {
                product_id: l.product_id,
                name: l.name.clone(),
                price: l.unit_price,
                plain,
            });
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
    let plan = boxes::plan(&units, &ctx.rules, &packing, three_boxes)?;
    let box_discount = plan.discount;
    let after_lines = subtotal - line_discount - box_discount;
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
        order_discount: draft.order_discount,
        discount_total: line_discount + box_discount + draft.order_discount,
        total,
        item_qty,
        packing,
        boxes: plan.boxes,
        payment,
        payments,
    })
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
        }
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
