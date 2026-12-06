//! 報表匯出成 Excel（.xlsx）。
//!
//! 先用 [`build_report`] 整理成表格資料（方便測試），再由 [`write_xlsx`] 寫成活頁簿。
//! 工作表：報表（總覽、依銷售方式、依付款方式、盒裝使用）、依日期、商品銷售、交易明細、品項明細。

use std::collections::HashMap;

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime};
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Workbook, Worksheet};
use serde::Deserialize;

use crate::error::{PosError, Result};
use crate::model::{Transaction, TxnStatus};
use crate::store::Store;

/// 銷售方式、付款方式的顯示名稱，由畫面端的設定傳入；沒有對應時直接顯示代碼。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLabels {
    #[serde(default)]
    pub channels: HashMap<String, String>,
    #[serde(default)]
    pub payments: HashMap<String, String>,
}

impl ExportLabels {
    fn channel(&self, code: &str) -> String {
        self.channels
            .get(code)
            .cloned()
            .unwrap_or_else(|| code.to_string())
    }
    fn payment(&self, code: &str) -> String {
        self.payments
            .get(code)
            .cloned()
            .unwrap_or_else(|| code.to_string())
    }
    /// 付款方式文字：單一種只寫名稱，多種時寫出各自金額，例如「百貨禮券／點數 $20、現金 $80」。
    fn payments_text(&self, t: &Transaction) -> String {
        let parts = t.payment_parts();
        if parts.len() == 1 {
            return self.payment(&parts[0].method);
        }
        parts
            .iter()
            .map(|p| format!("{} ${}", self.payment(&p.method), p.amount))
            .collect::<Vec<_>>()
            .join("、")
    }
}

/// 一個儲存格。金額為整數（元），折扣以負數表示，加總後就是應收金額。
#[derive(Debug, Clone, PartialEq)]
pub enum Cell {
    Text(String),
    Num(i64),
    Money(i64),
    Date(NaiveDate),
    /// 百分比（0.25 = 25%）。
    Pct(f64),
    Empty,
}

fn text(s: impl Into<String>) -> Cell {
    Cell::Text(s.into())
}

#[derive(Debug, Clone, PartialEq)]
pub struct Column {
    pub name: &'static str,
    /// Excel 欄寬（字元數）。
    pub width: f64,
}

const fn col(name: &'static str, width: f64) -> Column {
    Column { name, width }
}

/// 一張表格：標題列、資料列，以及可有可無的合計列。
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Cell>>,
    pub total: Option<Vec<Cell>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    /// 門市、機號、期間、匯出時間。
    pub info: Vec<(&'static str, String)>,
    /// 總覽：項目與數值。
    pub overview: Vec<(&'static str, Cell)>,
    pub by_checkout: Table,
    pub by_hour: Table,
    pub by_channel: Table,
    pub by_payment: Table,
    pub box_usage: Table,
    pub by_date: Table,
    pub products: Table,
    pub txns: Table,
    pub lines: Table,
}

const WEEK: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];

fn weekday(d: NaiveDate) -> &'static str {
    WEEK[d.weekday().num_days_from_monday() as usize]
}

fn date_text(d: NaiveDate) -> String {
    format!("{}（{}）", d.format("%Y-%m-%d"), weekday(d))
}

fn parse_date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .map_err(|_| PosError::invalid(format!("日期格式不正確：{s}")))
}

/// 盒型名稱，例如 `12入盒（綜合）`（與畫面端 `boxLabel` 相同）。
pub fn box_label(size: i64, kind: &str) -> String {
    match kind {
        "three" => "三入盒（原價）".to_string(),
        "plain" => format!("{size}入盒（全原味）"),
        _ => format!("{size}入盒（綜合）"),
    }
}

/// 預設檔名，例如 `銷售報表_我的門市_20261201-20261204.xlsx`；單日只寫一個日期。
pub fn file_name(store_name: &str, from: &str, to: &str) -> String {
    let store: String = store_name
        .chars()
        .filter(|c| !r#"\/:*?"<>|"#.contains(*c) && !c.is_control())
        .collect();
    let store = store.trim();
    let dates = if from == to {
        from.replace('-', "")
    } else {
        format!("{}-{}", from.replace('-', ""), to.replace('-', ""))
    };
    if store.is_empty() {
        format!("銷售報表_{dates}.xlsx")
    } else {
        format!("銷售報表_{store}_{dates}.xlsx")
    }
}

/// 整理一段期間（含起訖日）的報表資料。
pub fn build_report(
    store: &Store,
    from: &str,
    to: &str,
    labels: &ExportLabels,
    now: NaiveDateTime,
) -> Result<Report> {
    let summary = store.summary_between(from, to)?;
    let mut txns = store.list_transactions_between(from, to, true)?;
    txns.reverse(); // 由舊到新
    let settings = store.settings()?;
    let catalog = store.catalog()?;
    let cat_name: HashMap<i64, &str> = catalog
        .categories
        .iter()
        .map(|c| (c.id, c.name.as_str()))
        .collect();
    let product_cat: HashMap<i64, String> = catalog
        .products
        .iter()
        .map(|p| {
            let name = cat_name.get(&p.category_id).copied().unwrap_or_default();
            (p.id, name.to_string())
        })
        .collect();
    let category_of = |id: i64| product_cat.get(&id).cloned().unwrap_or_default();
    let done: Vec<&Transaction> = txns
        .iter()
        .filter(|t| t.status == TxnStatus::Completed)
        .collect();
    let (d_from, d_to) = (parse_date(from)?, parse_date(to)?);
    let days = (d_to - d_from).num_days() + 1;

    // ── 報表 ──
    let info = vec![
        ("門市", settings.store_name.clone()),
        ("機號", settings.pos_no.clone()),
        (
            "期間",
            if from == to {
                date_text(d_from)
            } else {
                format!("{} ～ {}，共 {days} 天", date_text(d_from), date_text(d_to))
            },
        ),
        ("匯出時間", now.format("%Y-%m-%d %H:%M").to_string()),
    ];
    let sum = |f: fn(&Transaction) -> i64| done.iter().map(|t| f(t)).sum::<i64>();
    let overview = vec![
        ("交易筆數", Cell::Num(summary.txn_count)),
        ("銷售件數", Cell::Num(summary.item_qty)),
        ("原價合計", Cell::Money(summary.subtotal)),
        ("品項折扣／招待", Cell::Money(-sum(|t| t.line_discount))),
        ("盒裝優惠", Cell::Money(-summary.box_discount)),
        (
            "搭配優惠（期間限定＋大杯飲品）",
            Cell::Money(-summary.pair_discount),
        ),
        ("整筆折扣", Cell::Money(-sum(|t| t.order_discount))),
        ("銷售金額", Cell::Money(summary.total)),
        ("招待件數", Cell::Num(summary.comp_qty)),
        ("已刪除筆數（不計入）", Cell::Num(summary.voided_count)),
    ];
    let share = |amount: i64| {
        if summary.total > 0 {
            Cell::Pct(amount as f64 / summary.total as f64)
        } else {
            Cell::Empty
        }
    };
    let bucket_table = |first: &'static str, rows: Vec<Vec<Cell>>| Table {
        columns: vec![
            col(first, 22.0),
            col("筆數", 10.0),
            col("金額", 14.0),
            col("占比", 10.0),
        ],
        total: Some(vec![
            text("合計"),
            Cell::Num(summary.txn_count),
            Cell::Money(summary.total),
            if summary.total > 0 {
                Cell::Pct(1.0)
            } else {
                Cell::Empty
            },
        ]),
        rows,
    };
    let by_channel = bucket_table(
        "銷售方式",
        summary
            .by_channel
            .iter()
            .map(|b| {
                vec![
                    text(labels.channel(&b.key)),
                    Cell::Num(b.count),
                    Cell::Money(b.amount),
                    share(b.amount),
                ]
            })
            .collect(),
    );
    let by_payment = bucket_table(
        "付款方式",
        summary
            .by_payment
            .iter()
            .map(|b| {
                vec![
                    text(labels.payment(&b.key)),
                    Cell::Num(b.count),
                    Cell::Money(b.amount),
                    share(b.amount),
                ]
            })
            .collect(),
    );
    // 結帳方式：外送平台依平台分開（例如 Uber Eats、foodpanda）
    let by_checkout = bucket_table(
        "結帳方式",
        summary
            .by_checkout
            .iter()
            .map(|b| {
                vec![
                    text(if b.channel.is_empty() {
                        labels.payment(&b.payment)
                    } else {
                        labels.channel(&b.channel)
                    }),
                    Cell::Num(b.count),
                    Cell::Money(b.amount),
                    share(b.amount),
                ]
            })
            .collect(),
    );
    // 時段帳：每小時的結帳筆數、件數與金額
    let by_hour = Table {
        columns: vec![
            col("時段", 22.0),
            col("筆數", 10.0),
            col("件數", 14.0),
            col("金額", 10.0),
        ],
        rows: summary
            .by_hour
            .iter()
            .map(|b| {
                vec![
                    text(format!("{:02}:00–{:02}:59", b.hour, b.hour)),
                    Cell::Num(b.count),
                    Cell::Num(b.item_qty),
                    Cell::Money(b.amount),
                ]
            })
            .collect(),
        total: Some(vec![
            text("合計"),
            Cell::Num(summary.txn_count),
            Cell::Num(summary.item_qty),
            Cell::Money(summary.total),
        ]),
    };
    let box_usage = Table {
        columns: vec![
            col("盒型", 22.0),
            col("盒數", 10.0),
            col("金額", 14.0),
            col("優惠", 10.0),
        ],
        rows: summary
            .box_usage
            .iter()
            .map(|b| {
                vec![
                    text(box_label(b.size, &b.kind)),
                    Cell::Num(b.count),
                    Cell::Money(b.amount),
                    Cell::Money(-b.discount),
                ]
            })
            .collect(),
        total: Some(vec![
            text("合計"),
            Cell::Num(summary.box_usage.iter().map(|b| b.count).sum()),
            Cell::Money(summary.box_usage.iter().map(|b| b.amount).sum()),
            Cell::Money(-summary.box_discount),
        ]),
    };

    // ── 依日期：列出期間內每一天（沒有交易的日子為 0） ──
    let mut per_day: HashMap<&str, [i64; 5]> = HashMap::new();
    for t in &done {
        let d = per_day.entry(t.business_date.as_str()).or_default();
        d[0] += 1;
        d[1] += t.item_qty;
        d[2] += t.subtotal;
        d[3] += t.discount_total;
        d[4] += t.total;
    }
    let mut day_rows = Vec::new();
    let mut d = d_from;
    while d <= d_to {
        let key = d.format("%Y-%m-%d").to_string();
        let [n, qty, sub, disc, total] = per_day.get(key.as_str()).copied().unwrap_or_default();
        day_rows.push(vec![
            Cell::Date(d),
            text(weekday(d)),
            Cell::Num(n),
            Cell::Num(qty),
            Cell::Money(sub),
            Cell::Money(-disc),
            Cell::Money(total),
        ]);
        d += Duration::days(1);
    }
    let by_date = Table {
        columns: vec![
            col("日期", 13.0),
            col("星期", 6.0),
            col("筆數", 8.0),
            col("件數", 8.0),
            col("原價", 12.0),
            col("折扣", 12.0),
            col("銷售金額", 13.0),
        ],
        rows: day_rows,
        total: Some(vec![
            text("合計"),
            Cell::Empty,
            Cell::Num(summary.txn_count),
            Cell::Num(summary.item_qty),
            Cell::Money(summary.subtotal),
            Cell::Money(-summary.discount_total),
            Cell::Money(summary.total),
        ]),
    };

    // ── 商品銷售 ──
    let products = Table {
        columns: vec![
            col("排名", 6.0),
            col("分類", 12.0),
            col("品名", 26.0),
            col("數量", 8.0),
            col("招待", 8.0),
            col("金額", 12.0),
        ],
        rows: summary
            .products
            .iter()
            .enumerate()
            .map(|(i, p)| {
                vec![
                    Cell::Num(i as i64 + 1),
                    text(category_of(p.product_id)),
                    text(&p.name),
                    Cell::Num(p.qty),
                    if p.comp_qty > 0 {
                        Cell::Num(p.comp_qty)
                    } else {
                        Cell::Empty
                    },
                    Cell::Money(p.amount),
                ]
            })
            .collect(),
        total: Some(vec![
            text("合計"),
            Cell::Empty,
            Cell::Empty,
            Cell::Num(summary.products.iter().map(|p| p.qty).sum()),
            Cell::Num(summary.comp_qty),
            Cell::Money(summary.products.iter().map(|p| p.amount).sum()),
        ]),
    };

    // ── 交易明細（含已刪除） ──
    let time_of = |t: &Transaction| t.created_at.get(11..16).unwrap_or("").to_string();
    let date_of = |t: &Transaction| {
        parse_date(&t.business_date)
            .map(Cell::Date)
            .unwrap_or_else(|_| text(&t.business_date))
    };
    let txn_rows = txns
        .iter()
        .map(|t| {
            let items = t
                .lines
                .iter()
                .map(|l| format!("{}×{}", l.name, l.qty))
                .collect::<Vec<_>>()
                .join("、");
            vec![
                text(&t.txn_no),
                date_of(t),
                text(time_of(t)),
                text(match t.status {
                    TxnStatus::Completed => "已完成",
                    TxnStatus::Voided => "已刪除",
                }),
                text(labels.channel(&t.channel)),
                text(labels.payments_text(t)),
                text(items),
                Cell::Num(t.item_qty),
                Cell::Money(t.subtotal),
                Cell::Money(-t.line_discount),
                Cell::Money(-t.box_discount),
                Cell::Money(-t.pair_discount),
                Cell::Money(-t.order_discount),
                Cell::Money(t.total),
                text(&t.ref_no),
                text(&t.note),
                text(&t.cashier),
                text(&t.pos_no),
                if t.edit_count > 0 {
                    Cell::Num(t.edit_count)
                } else {
                    Cell::Empty
                },
                text(&t.void_reason),
            ]
        })
        .collect();
    let txns_table = Table {
        columns: vec![
            col("交易序號", 16.0),
            col("日期", 14.0),
            col("時間", 7.0),
            col("狀態", 8.0),
            col("銷售方式", 11.0),
            col("付款方式", 17.0),
            col("品項", 48.0),
            col("件數", 7.0),
            col("原價", 10.0),
            col("品項折扣", 10.0),
            col("盒裝優惠", 10.0),
            col("搭配優惠", 10.0),
            col("整筆折扣", 10.0),
            col("應收", 10.0),
            col("百貨單號", 16.0),
            col("備註", 20.0),
            col("收銀員", 10.0),
            col("機號", 6.0),
            col("修改次數", 9.0),
            col("刪除原因", 14.0),
        ],
        rows: txn_rows,
        total: None,
    };

    // ── 品項明細（不含已刪除） ──
    let mut line_rows = Vec::new();
    for t in &done {
        for l in &t.lines {
            let combo = l
                .components
                .iter()
                .map(|c| format!("{}×{}", c.name, c.qty))
                .collect::<Vec<_>>()
                .join("、");
            line_rows.push(vec![
                text(&t.txn_no),
                date_of(t),
                text(time_of(t)),
                text(labels.channel(&t.channel)),
                text(labels.payments_text(t)),
                text(category_of(l.product_id)),
                text(&l.name),
                Cell::Money(l.unit_price),
                Cell::Num(l.qty),
                Cell::Money(-l.discount),
                text(if l.is_comp { "是" } else { "" }),
                Cell::Money(l.line_total),
                text(combo),
            ]);
        }
    }
    let lines = Table {
        columns: vec![
            col("交易序號", 16.0),
            col("日期", 14.0),
            col("時間", 7.0),
            col("銷售方式", 11.0),
            col("付款方式", 17.0),
            col("分類", 10.0),
            col("品名", 24.0),
            col("單價", 9.0),
            col("數量", 7.0),
            col("折扣", 9.0),
            col("招待", 6.0),
            col("小計", 10.0),
            col("組合內容", 30.0),
        ],
        rows: line_rows,
        total: None,
    };

    Ok(Report {
        info,
        overview,
        by_checkout,
        by_hour,
        by_channel,
        by_payment,
        box_usage,
        by_date,
        products,
        txns: txns_table,
        lines,
    })
}

/// 整理報表並寫成 .xlsx 檔內容。
pub fn export_report(
    store: &Store,
    from: &str,
    to: &str,
    labels: &ExportLabels,
    now: NaiveDateTime,
) -> Result<Vec<u8>> {
    write_xlsx(&build_report(store, from, to, labels, now)?)
}

struct Formats {
    title: Format,
    label: Format,
    section: Format,
    header: Format,
    header_num: Format,
    text: Format,
    num: Format,
    money: Format,
    date: Format,
    pct: Format,
    note: Format,
    total_text: Format,
    total_num: Format,
    total_money: Format,
    total_pct: Format,
    strong_money: Format,
}

impl Formats {
    fn new() -> Self {
        let base = Format::new()
            .set_font_name("Microsoft JhengHei")
            .set_font_size(11);
        // 文字靠左並內縮一格，避免緊貼在左邊靠右對齊的數字後面
        let left = base.clone().set_align(FormatAlign::Left).set_indent(1);
        let num = base.clone().set_num_format("#,##0");
        let money = base.clone().set_num_format("$#,##0;[Red]-$#,##0");
        let pct = base.clone().set_num_format("0.0%");
        let header = left
            .clone()
            .set_bold()
            .set_background_color(Color::RGB(0xF4F4F5))
            .set_border_bottom(FormatBorder::Thin)
            .set_border_bottom_color(Color::RGB(0xA1A1AA));
        let total = |f: &Format| {
            f.clone()
                .set_bold()
                .set_border_top(FormatBorder::Thin)
                .set_border_top_color(Color::RGB(0xA1A1AA))
        };
        Formats {
            title: base.clone().set_bold().set_font_size(16),
            section: base.clone().set_bold().set_font_size(12),
            header_num: header.clone().set_align(FormatAlign::Right).set_indent(0),
            header,
            label: left.clone().set_font_color(Color::RGB(0x71717A)),
            text: left.clone(),
            date: left.clone().set_num_format("yyyy-mm-dd"),
            note: base.clone().set_font_color(Color::RGB(0x71717A)),
            total_text: total(&left),
            total_num: total(&num),
            total_money: total(&money),
            total_pct: total(&pct),
            strong_money: money.clone().set_bold().set_font_size(14),
            num,
            money,
            pct,
        }
    }
}

type XResult<T> = std::result::Result<T, rust_xlsxwriter::XlsxError>;

fn write_cell(
    ws: &mut Worksheet,
    row: u32,
    c: u16,
    cell: &Cell,
    f: &Formats,
    total: bool,
) -> XResult<()> {
    match cell {
        Cell::Text(s) => {
            ws.write_string_with_format(row, c, s, if total { &f.total_text } else { &f.text })?;
        }
        Cell::Num(n) => {
            ws.write_number_with_format(
                row,
                c,
                *n as f64,
                if total { &f.total_num } else { &f.num },
            )?;
        }
        Cell::Money(n) => {
            ws.write_number_with_format(
                row,
                c,
                *n as f64,
                if total { &f.total_money } else { &f.money },
            )?;
        }
        Cell::Date(d) => {
            ws.write_datetime_with_format(row, c, d, if total { &f.total_text } else { &f.date })?;
        }
        Cell::Pct(p) => {
            ws.write_number_with_format(row, c, *p, if total { &f.total_pct } else { &f.pct })?;
        }
        Cell::Empty => {
            if total {
                ws.write_blank(row, c, &f.total_text)?;
            }
        }
    }
    Ok(())
}

/// 從 `row` 開始寫一張表格，回傳下一個空白列。
fn write_table(ws: &mut Worksheet, row: u32, t: &Table, f: &Formats, filter: bool) -> XResult<u32> {
    for (c, column) in t.columns.iter().enumerate() {
        // 數字欄的標題靠右，與數字對齊
        let numeric = t
            .rows
            .iter()
            .chain(&t.total)
            .any(|r| matches!(r.get(c), Some(Cell::Num(_) | Cell::Money(_) | Cell::Pct(_))));
        let fmt = if numeric { &f.header_num } else { &f.header };
        ws.write_string_with_format(row, c as u16, column.name, fmt)?;
    }
    let mut r = row + 1;
    for cells in &t.rows {
        for (c, cell) in cells.iter().enumerate() {
            write_cell(ws, r, c as u16, cell, f, false)?;
        }
        r += 1;
    }
    if filter && !t.rows.is_empty() {
        ws.autofilter(row, 0, r - 1, t.columns.len() as u16 - 1)?;
    }
    if t.rows.is_empty() {
        ws.write_string_with_format(r, 0, "（無資料）", &f.note)?;
        r += 1;
    }
    if let Some(total) = &t.total {
        for (c, cell) in total.iter().enumerate() {
            write_cell(ws, r, c as u16, cell, f, true)?;
        }
        r += 1;
    }
    Ok(r)
}

/// 一張只有表格的工作表：凍結標題列、可篩選。
fn table_sheet(wb: &mut Workbook, name: &str, t: &Table, f: &Formats) -> XResult<()> {
    let ws = wb.add_worksheet();
    ws.set_name(name)?;
    for (c, column) in t.columns.iter().enumerate() {
        ws.set_column_width(c as u16, column.width)?;
    }
    ws.set_freeze_panes(1, 0)?;
    // 列印：A4、縮放成一頁寬，每頁重複標題列；欄位多的改橫印
    ws.set_paper_size(9).set_print_fit_to_pages(1, 0);
    if t.columns.len() > 8 {
        ws.set_landscape();
    }
    ws.set_repeat_rows(0, 0)?;
    write_table(ws, 0, t, f, true)?;
    Ok(())
}

/// 把報表寫成 .xlsx 檔內容。
pub fn write_xlsx(report: &Report) -> Result<Vec<u8>> {
    write_workbook(report).map_err(|e| PosError::invalid(format!("無法產生 Excel 檔：{e}")))
}

fn write_workbook(report: &Report) -> XResult<Vec<u8>> {
    let f = Formats::new();
    let mut wb = Workbook::new();

    // 報表：基本資料、總覽，以及依銷售方式／付款方式／盒裝使用
    let ws = wb.add_worksheet();
    ws.set_name("報表")?;
    ws.set_paper_size(9).set_print_fit_to_pages(1, 0);
    for (c, w) in [22.0, 16.0, 14.0, 10.0].into_iter().enumerate() {
        ws.set_column_width(c as u16, w)?;
    }
    ws.write_string_with_format(0, 0, "銷售報表", &f.title)?;
    let mut r = 1;
    for (label, value) in &report.info {
        ws.write_string_with_format(r, 0, *label, &f.label)?;
        ws.write_string_with_format(r, 1, value, &f.text)?;
        r += 1;
    }
    r += 1;
    ws.write_string_with_format(r, 0, "總覽", &f.section)?;
    r += 1;
    for (label, value) in &report.overview {
        ws.write_string_with_format(r, 0, *label, &f.text)?;
        if *label == "銷售金額" {
            if let Cell::Money(n) = value {
                ws.write_number_with_format(r, 1, *n as f64, &f.strong_money)?;
            }
        } else {
            write_cell(ws, r, 1, value, &f, false)?;
        }
        r += 1;
    }
    for (title, table) in [
        ("結帳方式", &report.by_checkout),
        ("盒裝銷售（6 入／12 入）", &report.box_usage),
        ("時段帳", &report.by_hour),
        ("依銷售方式", &report.by_channel),
        ("依付款方式", &report.by_payment),
    ] {
        r += 1;
        ws.write_string_with_format(r, 0, title, &f.section)?;
        r = write_table(ws, r + 1, table, &f, false)?;
    }
    r += 1;
    for note in [
        "※ 已刪除的交易不計入報表，只列在「交易明細」工作表（狀態為已刪除）。",
        "※ 折扣以負數表示；原價加上各項折扣即為銷售金額。",
        "※「商品銷售」與「品項明細」的金額為品項折扣後金額，未扣除盒裝優惠與整筆折扣。",
        "※ 盒裝銷售的金額為盒內品項實收金額（盒價）；時段帳依結帳時間，查詢多天時為各天同一時段的合計。",
    ] {
        ws.write_string_with_format(r, 0, note, &f.note)?;
        r += 1;
    }
    ws.set_active(true);

    table_sheet(&mut wb, "依日期", &report.by_date, &f)?;
    table_sheet(&mut wb, "商品銷售", &report.products, &f)?;
    table_sheet(&mut wb, "交易明細", &report.txns, &f)?;
    table_sheet(&mut wb, "品項明細", &report.lines, &f)?;
    wb.save_to_buffer()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{DraftLine, OrderDraft, Packing, PaymentPart};

    fn at(d: u32, h: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 12, d)
            .unwrap()
            .and_hms_opt(h, 30, 0)
            .unwrap()
    }

    fn draft(store: &Store, items: &[(&str, i64)], payment: &str) -> OrderDraft {
        let cat = store.catalog().unwrap();
        OrderDraft {
            lines: items
                .iter()
                .map(|(name, qty)| {
                    let p = cat.products.iter().find(|p| p.name == *name).unwrap();
                    DraftLine {
                        product_id: p.id,
                        name: p.name.clone(),
                        unit_price: p.price,
                        qty: *qty,
                        discount: 0,
                        is_comp: false,
                        combo_size: 0,
                        components: vec![],
                    }
                })
                .collect(),
            order_discount: 0,
            packing: Packing::default(),
            channel: "takeout".into(),
            payment: payment.into(),
            payments: vec![],
            ref_no: String::new(),
            note: String::new(),
        }
    }

    fn labels() -> ExportLabels {
        ExportLabels {
            channels: [("takeout".into(), "外帶".into())].into(),
            payments: [
                ("cash".into(), "現金".into()),
                ("card".into(), "信用卡".into()),
            ]
            .into(),
        }
    }

    fn sample() -> Store {
        let mut s = Store::open_in_memory().unwrap();
        // 12/01：原味 ×6（全原味 6 入 $220），現金
        let d = draft(&s, &[("原味糖霜甜甜圈", 6)], "cash");
        s.checkout(&d, at(1, 10)).unwrap();
        // 12/03：海鹽焦糖 ×1 + 原味 ×1，信用卡，整筆折 $9
        let mut d = draft(&s, &[("海鹽焦糖甜甜圈", 1), ("原味糖霜甜甜圈", 1)], "card");
        d.order_discount = 9;
        d.note = "預訂".into();
        s.checkout(&d, at(3, 15)).unwrap();
        // 12/03：已刪除
        let d = draft(&s, &[("抹茶甜甜圈", 2)], "epay");
        let t = s.checkout(&d, at(3, 16)).unwrap();
        s.void_transaction(t.id, "客人取消", at(3, 17)).unwrap();
        s
    }

    #[test]
    fn split_payment_text() {
        let mut s = Store::open_in_memory().unwrap();
        let mut d = draft(&s, &[("原味糖霜甜甜圈", 2)], "");
        d.payments = vec![
            PaymentPart {
                method: "mall".into(),
                amount: 20,
            },
            PaymentPart {
                method: "cash".into(),
                amount: 42 * 2 - 20,
            },
        ];
        let t = s.checkout(&d, at(1, 10)).unwrap();
        let mut l = labels();
        l.payments.insert("mall".into(), "點數".into());
        assert_eq!(l.payments_text(&t), "點數 $20、現金 $64");
        let one = s
            .checkout(&draft(&s, &[("原味糖霜甜甜圈", 1)], "card"), at(1, 11))
            .unwrap();
        assert_eq!(l.payments_text(&one), "信用卡");
    }

    #[test]
    fn report_tables() {
        let s = sample();
        let r = build_report(&s, "2026-12-01", "2026-12-03", &labels(), at(4, 9)).unwrap();
        assert_eq!(r.info[2].1, "2026-12-01（二） ～ 2026-12-03（四），共 3 天");
        assert_eq!(r.info[3].1, "2026-12-04 09:30");
        let ov: HashMap<_, _> = r.overview.iter().cloned().collect();
        assert_eq!(ov["交易筆數"], Cell::Num(2));
        assert_eq!(ov["原價合計"], Cell::Money(42 * 7 + 47));
        assert_eq!(ov["盒裝優惠"], Cell::Money(-(42 * 6 - 220)));
        assert_eq!(ov["整筆折扣"], Cell::Money(-9));
        assert_eq!(ov["銷售金額"], Cell::Money(220 + 47 + 42 - 9));
        assert_eq!(ov["已刪除筆數（不計入）"], Cell::Num(1));

        // 依日期列出每一天，沒有交易的 12/02 為 0
        assert_eq!(r.by_date.rows.len(), 3);
        assert_eq!(r.by_date.rows[1][1], text("三"));
        assert_eq!(r.by_date.rows[1][2], Cell::Num(0));
        assert_eq!(r.by_date.rows[2][6], Cell::Money(47 + 42 - 9));

        // 銷售方式、付款方式使用畫面端的名稱，沒有對應時顯示代碼
        assert_eq!(r.by_payment.rows.len(), 2);
        assert!(r.by_payment.rows.iter().any(|row| row[0] == text("信用卡")));
        // 盒裝銷售：規則中的盒型都列出，金額為盒價、優惠為負數
        assert_eq!(r.box_usage.rows.len(), 4);
        assert_eq!(r.box_usage.rows[0][0], text("12入盒（綜合）"));
        assert_eq!(r.box_usage.rows[0][1], Cell::Num(0));
        assert_eq!(
            r.box_usage.rows[3],
            vec![
                text("6入盒（全原味）"),
                Cell::Num(1),
                Cell::Money(220),
                Cell::Money(-(42 * 6 - 220))
            ]
        );
        // 結帳方式與時段帳（已刪除的 16 點不列）
        assert_eq!(r.by_checkout.rows.len(), 2);
        assert_eq!(r.by_checkout.rows[0][0], text("信用卡"));
        let hours: Vec<Cell> = r.by_hour.rows.iter().map(|row| row[0].clone()).collect();
        assert_eq!(hours, [text("10:00–10:59"), text("15:00–15:59")]);
        assert_eq!(r.by_hour.rows[0][2], Cell::Num(6));

        // 商品銷售附分類
        assert_eq!(r.products.rows[0][1], text("甜甜圈"));
        assert_eq!(r.products.rows[0][2], text("原味糖霜甜甜圈"));
        assert_eq!(r.products.rows[0][3], Cell::Num(7));

        // 交易明細含已刪除（由舊到新），品項明細不含
        assert_eq!(r.txns.rows.len(), 3);
        assert_eq!(r.txns.rows[0][0], text("20261201-0001"));
        assert_eq!(r.txns.rows[2][3], text("已刪除"));
        assert_eq!(r.txns.rows[2][5], text("epay"));
        assert_eq!(r.txns.rows[2][19], text("客人取消"));
        assert_eq!(r.txns.rows[1][15], text("預訂"));
        assert_eq!(r.lines.rows.len(), 3);
        assert!(r.lines.rows.iter().all(|row| row[6] != text("抹茶甜甜圈")));
        assert_eq!(
            r.lines.rows[0][1],
            Cell::Date(NaiveDate::from_ymd_opt(2026, 12, 1).unwrap())
        );
    }

    #[test]
    fn writes_xlsx_with_all_sheets() {
        let s = sample();
        let bytes = export_report(&s, "2026-12-01", "2026-12-03", &labels(), at(4, 9)).unwrap();
        assert_eq!(&bytes[..2], b"PK");
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let read = |zip: &mut zip::ZipArchive<_>, name: &str| {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(name).unwrap(), &mut s).unwrap();
            s
        };
        let wb = read(&mut zip, "xl/workbook.xml");
        for name in ["報表", "依日期", "商品銷售", "交易明細", "品項明細"] {
            assert!(
                wb.contains(&format!("name=\"{name}\"")),
                "缺少工作表 {name}"
            );
        }
        let strings = read(&mut zip, "xl/sharedStrings.xml");
        assert!(strings.contains("海鹽焦糖甜甜圈"));
        assert!(strings.contains("信用卡"));

        // 沒有交易的期間也能匯出
        assert!(export_report(&s, "2026-11-01", "2026-11-30", &labels(), at(4, 9)).is_ok());
        // 不合理的區間
        assert!(export_report(&s, "2026-12-03", "2026-12-01", &labels(), at(4, 9)).is_err());
    }

    #[test]
    fn file_names() {
        assert_eq!(
            file_name("我的門市", "2026-12-04", "2026-12-04"),
            "銷售報表_我的門市_20261204.xlsx"
        );
        assert_eq!(
            file_name("A/B:店", "2026-12-01", "2026-12-04"),
            "銷售報表_AB店_20261201-20261204.xlsx"
        );
        assert_eq!(
            file_name("  ", "2026-12-01", "2026-12-04"),
            "銷售報表_20261201-20261204.xlsx"
        );
    }
}
