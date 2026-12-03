//! 金額計算與防呆驗證。
//!
//! 前端畫面也會即時計算金額，但入帳時一律以這裡的結果為準。

use crate::error::{PosError, Result};
use crate::model::{OrderDraft, TxnLine};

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
    pub order_discount: i64,
    pub discount_total: i64,
    pub total: i64,
    pub item_qty: i64,
}

/// 驗證並計算一筆交易的金額。
pub fn compute(draft: &OrderDraft) -> Result<Computed> {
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
    if draft.payment.trim().is_empty() {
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
    let after_lines = subtotal - line_discount;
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

    Ok(Computed {
        lines,
        subtotal,
        line_discount,
        order_discount: draft.order_discount,
        discount_total: line_discount + draft.order_discount,
        total: after_lines - draft.order_discount,
        item_qty,
    })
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
            channel: "takeout".into(),
            payment: "cash".into(),
            ref_no: String::new(),
            note: String::new(),
        }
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
        let c = compute(&d).unwrap();
        assert_eq!(c.subtotal, 270);
        assert_eq!(c.line_discount, 15 + 90);
        assert_eq!(c.discount_total, 110);
        assert_eq!(c.total, 160);
        assert_eq!(c.item_qty, 6);
        assert_eq!(c.lines[1].line_total, 0);
    }

    #[test]
    fn rejects_bad_input() {
        assert!(compute(&draft(vec![])).is_err());
        assert!(compute(&draft(vec![line(50, 0)])).is_err());
        assert!(compute(&draft(vec![line(50, MAX_QTY + 1)])).is_err());
        assert!(compute(&draft(vec![line(-1, 1)])).is_err());
        let mut l = line(50, 1);
        l.discount = 51;
        assert!(compute(&draft(vec![l])).is_err());
        let mut d = draft(vec![line(50, 1)]);
        d.order_discount = 51;
        assert!(compute(&d).is_err());
        let mut d = draft(vec![line(50, 1)]);
        d.channel = " ".into();
        assert!(compute(&d).is_err());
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
        assert!(compute(&draft(vec![l.clone()])).is_err());
        l.components[0].qty = 6;
        assert_eq!(compute(&draft(vec![l])).unwrap().total, 300);

        let mut plain = line(50, 1);
        plain.components = vec![ComboComponent {
            product_id: 2,
            name: "x".into(),
            qty: 1,
        }];
        assert!(compute(&draft(vec![plain])).is_err());
    }
}
