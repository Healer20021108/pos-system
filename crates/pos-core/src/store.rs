//! SQLite 資料存取。
//!
//! - 交易「刪除」為軟刪除：標記為已刪除並保留內容，日報表不計入，可還原。
//! - 每次建立、修改、刪除、還原都寫入異動紀錄，並保存異動前的完整內容。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use chrono::{NaiveDate, NaiveDateTime};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::calc::{compute, Computed, PricingContext};
use crate::error::{PosError, Result};
use crate::model::*;
use crate::seed;

const TIME_FMT: &str = "%Y-%m-%d %H:%M:%S";

/// 依序執行的資料庫結構版本；新增欄位或資料表時只能在尾端追加。
const MIGRATIONS: &[&str] = &[
    r#"
CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE categories (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    color      TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active     INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE products (
    id                 INTEGER PRIMARY KEY,
    category_id        INTEGER NOT NULL REFERENCES categories(id),
    name               TEXT NOT NULL,
    price              INTEGER NOT NULL,
    color              TEXT,
    sort_order         INTEGER NOT NULL DEFAULT 0,
    active             INTEGER NOT NULL DEFAULT 1,
    combo_size         INTEGER NOT NULL DEFAULT 0,
    combo_category_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE transactions (
    id             INTEGER PRIMARY KEY,
    txn_no         TEXT NOT NULL UNIQUE,
    business_date  TEXT NOT NULL,
    seq            INTEGER NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    status         TEXT NOT NULL,
    channel        TEXT NOT NULL,
    payment        TEXT NOT NULL,
    ref_no         TEXT NOT NULL DEFAULT '',
    note           TEXT NOT NULL DEFAULT '',
    cashier        TEXT NOT NULL,
    pos_no         TEXT NOT NULL,
    subtotal       INTEGER NOT NULL,
    line_discount  INTEGER NOT NULL,
    order_discount INTEGER NOT NULL,
    discount_total INTEGER NOT NULL,
    total          INTEGER NOT NULL,
    item_qty       INTEGER NOT NULL,
    void_reason    TEXT NOT NULL DEFAULT '',
    edit_count     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_transactions_date ON transactions(business_date);
CREATE TABLE transaction_lines (
    txn_id          INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    line_no         INTEGER NOT NULL,
    product_id      INTEGER NOT NULL,
    name            TEXT NOT NULL,
    unit_price      INTEGER NOT NULL,
    qty             INTEGER NOT NULL,
    discount        INTEGER NOT NULL,
    is_comp         INTEGER NOT NULL,
    combo_size      INTEGER NOT NULL,
    components_json TEXT NOT NULL,
    gross           INTEGER NOT NULL,
    line_total      INTEGER NOT NULL,
    PRIMARY KEY (txn_id, line_no)
);
CREATE TABLE transaction_audit (
    id          INTEGER PRIMARY KEY,
    txn_id      INTEGER NOT NULL REFERENCES transactions(id),
    action      TEXT NOT NULL,
    reason      TEXT NOT NULL DEFAULT '',
    at          TEXT NOT NULL,
    cashier     TEXT NOT NULL,
    before_json TEXT
);
CREATE INDEX idx_audit_txn ON transaction_audit(txn_id);
"#,
    r#"
ALTER TABLE categories ADD COLUMN boxable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN is_plain INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN variants_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE transactions ADD COLUMN box_discount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN packing_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE transactions ADD COLUMN boxes_json TEXT NOT NULL DEFAULT '[]';
"#,
    r#"
ALTER TABLE products ADD COLUMN short_name TEXT NOT NULL DEFAULT '';
"#,
    // 原味改由程式固定：舊版若在設定中不小心取消了原味，升級時補回
    r#"
UPDATE products SET is_plain = 1
 WHERE name = '原味糖霜甜甜圈' AND NOT EXISTS (SELECT 1 FROM products WHERE is_plain = 1);
"#,
    // 一筆交易可用多種付款方式；舊交易視為單一付款方式付清
    r#"
ALTER TABLE transactions ADD COLUMN payments_json TEXT NOT NULL DEFAULT '[]';
UPDATE transactions SET payments_json = json_array(json_object('method', payment, 'amount', total));
"#,
    // 期間限定＋大杯飲品搭配優惠：交易加欄位；既有的盒裝設定指向「期間限定」分類、每組折 $15
    r#"
ALTER TABLE transactions ADD COLUMN pair_discount INTEGER NOT NULL DEFAULT 0;
UPDATE settings
   SET value = json_set(value,
       '$.pairCategoryId', (SELECT id FROM categories WHERE name = '期間限定' ORDER BY id LIMIT 1),
       '$.pairDiscount', 15)
 WHERE key = 'box_rules' AND json_type(value, '$.pairCategoryId') IS NULL;
"#,
];

pub struct Store {
    conn: Connection,
}

impl Store {
    /// 開啟（或建立）資料庫檔案。第一次建立時會放入範例商品。
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
        )?;
        let mut store = Store { conn };
        let previous = store.migrate()?;
        if previous == 0 {
            seed::insert_sample_catalog(&mut store)?;
        } else if previous < 2 && store.has_v01_sample_catalog()? {
            store.replace_v01_sample_catalog()?;
        }
        if previous < 3 {
            store.fill_default_short_names()?;
        }
        Ok(store)
    }

    /// v0.1 試用版的範例商品（分類名稱完全相同、且仍有「綜合6入盒」）。
    fn has_v01_sample_catalog(&self) -> Result<bool> {
        let mut stmt = self
            .conn
            .prepare("SELECT name FROM categories ORDER BY id")?;
        let names: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let combo: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM products WHERE name = '綜合6入盒' AND combo_size = 6)",
            [],
            |r| r.get(0),
        )?;
        Ok(combo && names == ["Ring", "Shell", "Cake", "Mini", "禮盒", "飲品"])
    }

    /// 從 v0.1 升級時，把未修改過的範例商品換成門市菜單。
    /// 沒有交易紀錄就直接刪除；已有交易則改為停用（保留商品編號，歷史紀錄不受影響）。
    fn replace_v01_sample_catalog(&mut self) -> Result<()> {
        let txns: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |r| r.get(0))?;
        if txns == 0 {
            self.conn
                .execute_batch("DELETE FROM products; DELETE FROM categories;")?;
        } else {
            self.conn.execute_batch(
                "UPDATE products SET active = 0; UPDATE categories SET active = 0, sort_order = sort_order + 100;",
            )?;
        }
        seed::insert_sample_catalog(self)
    }

    /// 門市菜單的商品填入預設簡稱（只填名稱相符、且尚未設定簡稱的商品）。
    fn fill_default_short_names(&mut self) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (name, short) in seed::SHORT_NAMES {
            tx.execute(
                "UPDATE products SET short_name = ?2 WHERE name = ?1 AND short_name = ''",
                params![name, short],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 回傳升級前的資料庫版本（0 表示全新的資料庫）。
    fn migrate(&mut self) -> Result<i64> {
        let version: i64 = self
            .conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let tx = self.conn.transaction()?;
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        }
        tx.commit()?;
        Ok(version)
    }

    /// 將整個資料庫備份成一個獨立檔案（可在使用中安全執行）。
    pub fn backup_to(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path.as_ref().to_string_lossy().to_string();
        self.conn.execute("VACUUM INTO ?1", [path])?;
        Ok(())
    }

    // ───────────────────────── 設定 ─────────────────────────

    pub fn settings(&self) -> Result<Settings> {
        let mut s = Settings::default();
        let mut stmt = self.conn.prepare("SELECT key, value FROM settings")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (k, v) = row?;
            match k.as_str() {
                "store_name" => s.store_name = v,
                "pos_no" => s.pos_no = v,
                "cashier" => s.cashier = v,
                "short_names" => s.short_names = v == "1",
                _ => {}
            }
        }
        Ok(s)
    }

    pub fn save_settings(&mut self, s: &Settings) -> Result<Settings> {
        let store_name = s.store_name.trim();
        let pos_no = s.pos_no.trim();
        let cashier = s.cashier.trim();
        if store_name.is_empty() || pos_no.is_empty() || cashier.is_empty() {
            return Err(PosError::invalid("門市名稱、機號、收銀員都必須填寫"));
        }
        let tx = self.conn.transaction()?;
        for (k, v) in [
            ("store_name", store_name),
            ("pos_no", pos_no),
            ("cashier", cashier),
            ("short_names", if s.short_names { "1" } else { "0" }),
        ] {
            tx.execute(
                "INSERT INTO settings(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )?;
        }
        tx.commit()?;
        self.settings()
    }

    /// 盒裝計價規則（未設定時使用預設值）。
    pub fn box_rules(&self) -> Result<BoxRules> {
        let json: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'box_rules'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match json {
            Some(j) => serde_json::from_str(&j)?,
            None => BoxRules::default(),
        })
    }

    pub fn save_box_rules(&mut self, rules: &BoxRules) -> Result<BoxRules> {
        if !(1..=crate::calc::MAX_PRICE).contains(&rules.tier_price) {
            return Err(PosError::invalid("基準價需大於 0"));
        }
        let mut sizes = Vec::new();
        for b in &rules.boxes {
            if !(2..=100).contains(&b.size) {
                return Err(PosError::invalid("盒子入數需介於 2 到 100"));
            }
            if sizes.contains(&b.size) {
                return Err(PosError::invalid(format!("{} 入盒重複設定", b.size)));
            }
            sizes.push(b.size);
            if !(0..=crate::calc::MAX_PRICE).contains(&b.price)
                || !(0..=crate::calc::MAX_PRICE).contains(&b.plain_price)
            {
                return Err(PosError::invalid(format!("{} 入盒價格不正確", b.size)));
            }
        }
        if let Some(id) = rules.three_box_product_id {
            let exists: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM products WHERE id = ?1)",
                [id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(PosError::invalid("找不到指定的三入盒商品"));
            }
        }
        if let Some(id) = rules.pair_category_id {
            let exists: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?1)",
                [id],
                |r| r.get(0),
            )?;
            if !exists {
                return Err(PosError::invalid("找不到搭配優惠的分類"));
            }
        }
        if !(0..=crate::calc::MAX_PRICE).contains(&rules.pair_discount) {
            return Err(PosError::invalid("搭配優惠金額不正確"));
        }
        let mut rules = rules.clone();
        rules.boxes.sort_by_key(|b| std::cmp::Reverse(b.size));
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES ('box_rules', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [serde_json::to_string(&rules)?],
        )?;
        self.box_rules()
    }

    /// 盒裝計價需要的商品資訊：可裝盒分類中、無規格的商品；搭配優惠的期間限定與大杯飲品。
    pub fn pricing_context(&self) -> Result<PricingContext> {
        let catalog = self.catalog()?;
        let boxable_cats: Vec<i64> = catalog
            .categories
            .iter()
            .filter(|c| c.boxable)
            .map(|c| c.id)
            .collect();
        let boxable = catalog
            .products
            .iter()
            .filter(|p| {
                boxable_cats.contains(&p.category_id) && p.variants.is_empty() && p.combo_size == 0
            })
            .map(|p| (p.id, p.is_plain))
            .collect();
        let rules = self.box_rules()?;
        let pair_items = catalog
            .products
            .iter()
            .filter(|p| {
                Some(p.category_id) == rules.pair_category_id
                    && p.variants.is_empty()
                    && p.combo_size == 0
            })
            .map(|p| p.id)
            .collect();
        let large_drinks = catalog
            .products
            .iter()
            .flat_map(|p| {
                p.variants
                    .iter()
                    .filter(|v| v.size == PAIR_DRINK_SIZE)
                    .map(|v| (p.id, variant_name(&p.name, v)))
            })
            .collect();
        Ok(PricingContext {
            rules,
            boxable,
            pair_items,
            large_drinks,
        })
    }

    // ───────────────────────── 商品 ─────────────────────────

    pub fn catalog(&self) -> Result<Catalog> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, color, sort_order, active, boxable FROM categories ORDER BY sort_order, id",
        )?;
        let categories = stmt
            .query_map([], |r| {
                Ok(Category {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    color: r.get(2)?,
                    sort_order: r.get(3)?,
                    active: r.get(4)?,
                    boxable: r.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut stmt = self.conn.prepare(
            "SELECT id, category_id, name, price, color, sort_order, active, combo_size, combo_category_ids,
                    is_plain, group_name, variants_json, short_name
             FROM products ORDER BY sort_order, id",
        )?;
        let products = stmt
            .query_map([], |r| {
                let ids: String = r.get(8)?;
                let variants: String = r.get(11)?;
                Ok(Product {
                    id: r.get(0)?,
                    category_id: r.get(1)?,
                    name: r.get(2)?,
                    price: r.get(3)?,
                    color: r.get(4)?,
                    sort_order: r.get(5)?,
                    active: r.get(6)?,
                    combo_size: r.get(7)?,
                    combo_category_ids: serde_json::from_str(&ids).unwrap_or_default(),
                    is_plain: r.get(9)?,
                    group: r.get(10)?,
                    variants: serde_json::from_str(&variants).unwrap_or_default(),
                    name_locked: seed::is_locked_name(&r.get::<_, String>(2)?),
                    short_name: r.get(12)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        Ok(Catalog {
            categories,
            products,
        })
    }

    pub fn save_category(&mut self, c: &CategoryInput) -> Result<Category> {
        let name = c.name.trim();
        if name.is_empty() {
            return Err(PosError::invalid("請輸入分類名稱"));
        }
        let color = normalize_color(&c.color)?;
        let id = match c.id {
            Some(id) => {
                let n = self.conn.execute(
                    "UPDATE categories SET name=?2, color=?3, sort_order=?4, active=?5, boxable=?6 WHERE id=?1",
                    params![id, name, color, c.sort_order, c.active, c.boxable],
                )?;
                if n == 0 {
                    return Err(PosError::NotFound("此分類".into()));
                }
                id
            }
            None => {
                self.conn.execute(
                    "INSERT INTO categories(name, color, sort_order, active, boxable) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![name, color, c.sort_order, c.active, c.boxable],
                )?;
                self.conn.last_insert_rowid()
            }
        };
        self.catalog()?
            .categories
            .into_iter()
            .find(|x| x.id == id)
            .ok_or_else(|| PosError::NotFound("此分類".into()))
    }

    pub fn save_product(&mut self, p: &ProductInput) -> Result<Product> {
        let name = p.name.trim();
        if name.is_empty() {
            return Err(PosError::invalid("請輸入商品名稱"));
        }
        if let Some(id) = p.id {
            let old: Option<String> = self
                .conn
                .query_row("SELECT name FROM products WHERE id = ?1", [id], |r| {
                    r.get(0)
                })
                .optional()?;
            if let Some(old) = old.filter(|o| seed::is_locked_name(o) && o != name) {
                return Err(PosError::invalid(format!(
                    "「{old}」是門市原有的商品，品名不能修改"
                )));
            }
        }
        if !(0..=crate::calc::MAX_PRICE).contains(&p.price) {
            return Err(PosError::invalid("售價需介於 0 到 1,000,000 元"));
        }
        let cat_exists: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?1)",
            [p.category_id],
            |r| r.get(0),
        )?;
        if !cat_exists {
            return Err(PosError::invalid("請選擇商品所屬分類"));
        }
        if !(0..=crate::calc::MAX_QTY).contains(&p.combo_size) {
            return Err(PosError::invalid("組合件數不正確"));
        }
        if p.combo_size > 0 && p.combo_category_ids.is_empty() {
            return Err(PosError::invalid("組合商品需至少選擇一個可挑選的分類"));
        }
        let color = match &p.color {
            Some(c) if !c.trim().is_empty() => Some(normalize_color(c)?),
            _ => None,
        };
        let combo_ids = if p.combo_size > 0 {
            serde_json::to_string(&p.combo_category_ids)?
        } else {
            "[]".to_string()
        };
        let group = p.group.trim();
        if group.chars().count() > 20 {
            return Err(PosError::invalid("小標題最多 20 個字"));
        }
        let short_name = p.short_name.trim();
        if short_name.chars().count() > 6 {
            return Err(PosError::invalid("簡稱最多 6 個字"));
        }
        let mut variants = Vec::new();
        for v in &p.variants {
            let (temp, size) = (v.temp.trim(), v.size.trim());
            if temp.chars().count() > 10 || size.chars().count() > 10 {
                return Err(PosError::invalid("規格名稱太長"));
            }
            if !(0..=crate::calc::MAX_PRICE).contains(&v.price) {
                return Err(PosError::invalid("規格售價不正確"));
            }
            if variants
                .iter()
                .any(|x: &Variant| x.temp == temp && x.size == size)
            {
                return Err(PosError::invalid(format!("規格「{temp}{size}」重複")));
            }
            variants.push(Variant {
                temp: temp.to_string(),
                size: size.to_string(),
                price: v.price,
            });
        }
        // 有規格時，商品售價顯示最低的規格價
        let price = variants.iter().map(|v| v.price).min().unwrap_or(p.price);
        let variants_json = serde_json::to_string(&variants)?;
        let id = match p.id {
            Some(id) => {
                let n = self.conn.execute(
                    "UPDATE products SET category_id=?2, name=?3, price=?4, color=?5, sort_order=?6,
                     active=?7, combo_size=?8, combo_category_ids=?9, group_name=?10,
                     variants_json=?11, short_name=?12 WHERE id=?1",
                    params![
                        id,
                        p.category_id,
                        name,
                        price,
                        color,
                        p.sort_order,
                        p.active,
                        p.combo_size,
                        combo_ids,
                        group,
                        variants_json,
                        short_name
                    ],
                )?;
                if n == 0 {
                    return Err(PosError::NotFound("此商品".into()));
                }
                id
            }
            None => {
                self.conn.execute(
                    "INSERT INTO products(category_id, name, price, color, sort_order, active, combo_size,
                        combo_category_ids, is_plain, group_name, variants_json, short_name)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        p.category_id,
                        name,
                        price,
                        color,
                        p.sort_order,
                        p.active,
                        p.combo_size,
                        combo_ids,
                        p.is_plain,
                        group,
                        variants_json,
                        short_name
                    ],
                )?;
                self.conn.last_insert_rowid()
            }
        };
        self.catalog()?
            .products
            .into_iter()
            .find(|x| x.id == id)
            .ok_or_else(|| PosError::NotFound("此商品".into()))
    }

    // ───────────────────────── 交易 ─────────────────────────

    /// 結帳：計算金額、編定交易序號並寫入資料庫。
    pub fn checkout(&mut self, draft: &OrderDraft, now: NaiveDateTime) -> Result<Transaction> {
        let c = compute(draft, &self.pricing_context()?)?;
        let settings = self.settings()?;
        let date = now.date();
        let business_date = date.format("%Y-%m-%d").to_string();
        let now_s = now.format(TIME_FMT).to_string();

        let tx = self.conn.transaction()?;
        let seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM transactions WHERE business_date = ?1",
            [&business_date],
            |r| r.get(0),
        )?;
        let txn_no = format!("{}-{:04}", date.format("%Y%m%d"), seq);
        tx.execute(
            "INSERT INTO transactions(txn_no, business_date, seq, created_at, updated_at, status,
                channel, payment, ref_no, note, cashier, pos_no,
                subtotal, line_discount, order_discount, discount_total, total, item_qty,
                box_discount, packing_json, boxes_json, payments_json, pair_discount)
             VALUES (?1, ?2, ?3, ?4, ?4, 'completed', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                ?17, ?18, ?19, ?20, ?21)",
            params![
                txn_no,
                business_date,
                seq,
                now_s,
                draft.channel.trim(),
                c.payment,
                draft.ref_no.trim(),
                draft.note.trim(),
                settings.cashier,
                settings.pos_no,
                c.subtotal,
                c.line_discount,
                c.order_discount,
                c.discount_total,
                c.total,
                c.item_qty,
                c.box_discount,
                serde_json::to_string(&c.packing)?,
                serde_json::to_string(&c.boxes)?,
                serde_json::to_string(&c.payments)?,
                c.pair_discount
            ],
        )?;
        let id = tx.last_insert_rowid();
        insert_lines(&tx, id, &c)?;
        insert_audit(&tx, id, "create", "", &now_s, &settings.cashier, None)?;
        tx.commit()?;
        self.get_transaction(id)
    }

    pub fn get_transaction(&self, id: i64) -> Result<Transaction> {
        let mut t = self
            .conn
            .query_row(
                &format!("SELECT {TXN_COLS} FROM transactions WHERE id = ?1"),
                [id],
                row_to_txn,
            )
            .optional()?
            .ok_or_else(|| PosError::NotFound("這筆交易".into()))?;
        t.lines = self.lines_of(id)?;
        Ok(t)
    }

    /// 列出某營業日的交易（新的在前）。
    pub fn list_transactions(
        &self,
        business_date: &str,
        include_voided: bool,
    ) -> Result<Vec<Transaction>> {
        self.list_transactions_between(business_date, business_date, include_voided)
    }

    /// 列出一段期間（含起訖日）的交易，新的在前。最多查詢 [`MAX_RANGE_DAYS`] 天。
    pub fn list_transactions_between(
        &self,
        from: &str,
        to: &str,
        include_voided: bool,
    ) -> Result<Vec<Transaction>> {
        check_range(from, to)?;
        let sql = format!(
            "SELECT {TXN_COLS} FROM transactions WHERE business_date BETWEEN ?1 AND ?2 {}
             ORDER BY business_date DESC, seq DESC",
            if include_voided {
                ""
            } else {
                "AND status = 'completed'"
            }
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let mut txns = stmt
            .query_map([from, to], row_to_txn)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        // 一次讀出整段期間的明細，避免每筆交易各查一次
        let mut lines = self.lines_between(from, to)?;
        for t in &mut txns {
            t.lines = lines.remove(&t.id).unwrap_or_default();
        }
        Ok(txns)
    }

    /// 交易紀錄的分頁查詢：篩選與搜尋都在資料庫中完成，只回傳一頁的交易，
    /// 避免長區間（例如一整年）把所有明細一次傳到畫面。
    pub fn query_transactions(&self, q: &TxnQuery) -> Result<TxnPage> {
        check_range(&q.from, &q.to)?;
        let limit = q.limit.clamp(1, 500);
        let offset = q.offset.max(0);

        // 條件一律用參數傳入（不把使用者輸入拼進 SQL）
        let mut wh = vec!["t.business_date BETWEEN ? AND ?".to_string()];
        let mut args: Vec<rusqlite::types::Value> =
            vec![q.from.clone().into(), q.to.clone().into()];
        if !q.include_voided {
            wh.push("t.status = 'completed'".into());
        }
        let list = |n: usize| vec!["?"; n].join(",");
        if !q.payments.is_empty() {
            wh.push(format!(
                "EXISTS (SELECT 1 FROM json_each(t.payments_json) p
                         WHERE json_extract(p.value, '$.method') IN ({}))",
                list(q.payments.len())
            ));
            args.extend(q.payments.iter().map(|x| x.clone().into()));
        }
        if !q.channels.is_empty() {
            wh.push(format!("t.channel IN ({})", list(q.channels.len())));
            args.extend(q.channels.iter().map(|x| x.clone().into()));
        }
        let products = list(q.products.len());
        if !q.products.is_empty() {
            wh.push(format!(
                "EXISTS (SELECT 1 FROM transaction_lines l WHERE l.txn_id = t.id AND (l.product_id IN ({products})
                   OR EXISTS (SELECT 1 FROM json_each(l.components_json) j
                              WHERE json_extract(j.value, '$.productId') IN ({products}))))"
            ));
            for _ in 0..2 {
                args.extend(q.products.iter().map(|&x| x.into()));
            }
        }
        let search = q.search.trim().to_lowercase();
        if !search.is_empty() {
            wh.push(
                "(instr(lower(t.txn_no), ?1s) > 0 OR instr(lower(t.ref_no), ?1s) > 0 OR instr(lower(t.note), ?1s) > 0
                  OR EXISTS (SELECT 1 FROM transaction_lines l WHERE l.txn_id = t.id AND instr(lower(l.name), ?1s) > 0))"
                    .replace("?1s", "?"),
            );
            for _ in 0..4 {
                args.push(search.clone().into());
            }
        }
        let wh = wh.join(" AND ");
        let p = rusqlite::params_from_iter(args.iter());

        let (total_count, amount): (i64, i64) = self.conn.query_row(
            &format!(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN t.status = 'completed' THEN t.total END), 0)
                 FROM transactions t WHERE {wh}"
            ),
            p,
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let mut hit_qty = 0;
        if !q.products.is_empty() {
            let ids: Vec<rusqlite::types::Value> = q.products.iter().map(|&x| x.into()).collect();
            let with = |extra: &[rusqlite::types::Value]| {
                let mut v = args.clone();
                v.extend_from_slice(extra);
                v
            };
            let direct: i64 = self.conn.query_row(
                &format!(
                    "SELECT COALESCE(SUM(l.qty), 0) FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id
                     WHERE {wh} AND t.status = 'completed' AND l.product_id IN ({products})"
                ),
                rusqlite::params_from_iter(with(&ids).iter()),
                |r| r.get(0),
            )?;
            let in_combo: i64 = self.conn.query_row(
                &format!(
                    "SELECT COALESCE(SUM(json_extract(j.value, '$.qty') * l.qty), 0)
                     FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id, json_each(l.components_json) j
                     WHERE {wh} AND t.status = 'completed' AND json_extract(j.value, '$.productId') IN ({products})"
                ),
                rusqlite::params_from_iter(with(&ids).iter()),
                |r| r.get(0),
            )?;
            hit_qty = direct + in_combo;
        }

        let mut page_args = args.clone();
        page_args.push(limit.into());
        page_args.push(offset.into());
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {TXN_COLS} FROM transactions t WHERE {wh}
             ORDER BY t.business_date DESC, t.seq DESC LIMIT ? OFFSET ?"
        ))?;
        let mut items = stmt
            .query_map(rusqlite::params_from_iter(page_args.iter()), row_to_txn)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for t in &mut items {
            t.lines = self.lines_of(t.id)?;
        }

        let facets = if q.with_facets {
            Some(self.txn_facets(&q.from, &q.to)?)
        } else {
            None
        };
        Ok(TxnPage {
            items,
            total_count,
            amount,
            hit_qty,
            offset,
            limit,
            facets,
        })
    }

    /// 查詢期間各品項售出數量、各付款／銷售方式筆數（不含已刪除的交易）。
    fn txn_facets(&self, from: &str, to: &str) -> Result<TxnFacets> {
        let mut products: BTreeMap<i64, FacetItem> = BTreeMap::new();
        let mut add = |id: i64, name: String, qty: i64| {
            products
                .entry(id)
                .or_insert(FacetItem {
                    product_id: id,
                    name,
                    qty: 0,
                })
                .qty += qty;
        };
        let mut stmt = self.conn.prepare(
            "SELECT l.product_id, MAX(l.name), SUM(CASE WHEN t.status = 'completed' THEN l.qty ELSE 0 END)
             FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id
             WHERE t.business_date BETWEEN ?1 AND ?2 GROUP BY l.product_id",
        )?;
        for row in stmt.query_map([from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))? {
            let (id, name, qty) = row?;
            add(id, name, qty);
        }
        let mut stmt = self.conn.prepare(
            "SELECT json_extract(j.value, '$.productId'), MAX(json_extract(j.value, '$.name')),
                    SUM(CASE WHEN t.status = 'completed' THEN json_extract(j.value, '$.qty') * l.qty ELSE 0 END)
             FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id, json_each(l.components_json) j
             WHERE t.business_date BETWEEN ?1 AND ?2 GROUP BY 1",
        )?;
        for row in stmt.query_map([from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))? {
            let (id, name, qty) = row?;
            add(id, name, qty);
        }
        let count_by = |col: &str| -> Result<Vec<FacetCount>> {
            let mut stmt = self.conn.prepare(&format!(
                "SELECT {col}, COUNT(*) FROM transactions
                 WHERE business_date BETWEEN ?1 AND ?2 AND status = 'completed' GROUP BY {col} ORDER BY {col}"
            ))?;
            let rows = stmt.query_map([from, to], |r| {
                Ok(FacetCount {
                    code: r.get(0)?,
                    count: r.get(1)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };
        // 付款方式：一筆交易用了幾種就各算一次
        let mut stmt = self.conn.prepare(
            "SELECT json_extract(p.value, '$.method') AS m, COUNT(DISTINCT t.id)
             FROM transactions t, json_each(t.payments_json) p
             WHERE t.business_date BETWEEN ?1 AND ?2 AND t.status = 'completed' GROUP BY m ORDER BY m",
        )?;
        let payments = stmt
            .query_map([from, to], |r| {
                Ok(FacetCount {
                    code: r.get(0)?,
                    count: r.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(TxnFacets {
            products: products.into_values().collect(),
            payments,
            channels: count_by("channel")?,
        })
    }

    /// 修改已記錄的交易內容。序號、建立時間不變，修改次數 +1。
    pub fn update_transaction(
        &mut self,
        id: i64,
        draft: &OrderDraft,
        reason: &str,
        now: NaiveDateTime,
    ) -> Result<Transaction> {
        let reason = require_reason(reason)?;
        let before = self.get_transaction(id)?;
        if before.status == TxnStatus::Voided {
            return Err(PosError::invalid("已刪除的交易不能修改，請先還原"));
        }
        let c = compute(draft, &self.pricing_context()?)?;
        let cashier = self.settings()?.cashier;
        let now_s = now.format(TIME_FMT).to_string();

        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE transactions SET updated_at=?2, channel=?3, payment=?4, ref_no=?5, note=?6,
                subtotal=?7, line_discount=?8, order_discount=?9, discount_total=?10, total=?11,
                item_qty=?12, box_discount=?13, packing_json=?14, boxes_json=?15, payments_json=?16,
                pair_discount=?17, edit_count = edit_count + 1
             WHERE id = ?1",
            params![
                id,
                now_s,
                draft.channel.trim(),
                c.payment,
                draft.ref_no.trim(),
                draft.note.trim(),
                c.subtotal,
                c.line_discount,
                c.order_discount,
                c.discount_total,
                c.total,
                c.item_qty,
                c.box_discount,
                serde_json::to_string(&c.packing)?,
                serde_json::to_string(&c.boxes)?,
                serde_json::to_string(&c.payments)?,
                c.pair_discount
            ],
        )?;
        tx.execute("DELETE FROM transaction_lines WHERE txn_id = ?1", [id])?;
        insert_lines(&tx, id, &c)?;
        insert_audit(&tx, id, "update", reason, &now_s, &cashier, Some(&before))?;
        tx.commit()?;
        self.get_transaction(id)
    }

    /// 刪除交易（軟刪除，保留紀錄）。
    pub fn void_transaction(
        &mut self,
        id: i64,
        reason: &str,
        now: NaiveDateTime,
    ) -> Result<Transaction> {
        let reason = require_reason(reason)?;
        let before = self.get_transaction(id)?;
        if before.status == TxnStatus::Voided {
            return Err(PosError::invalid("這筆交易已經刪除了"));
        }
        self.set_status(id, TxnStatus::Voided, reason, "void", now, &before)
    }

    /// 還原已刪除的交易。
    pub fn restore_transaction(&mut self, id: i64, now: NaiveDateTime) -> Result<Transaction> {
        let before = self.get_transaction(id)?;
        if before.status != TxnStatus::Voided {
            return Err(PosError::invalid("這筆交易沒有被刪除"));
        }
        self.set_status(id, TxnStatus::Completed, "", "restore", now, &before)
    }

    fn set_status(
        &mut self,
        id: i64,
        status: TxnStatus,
        reason: &str,
        action: &str,
        now: NaiveDateTime,
        before: &Transaction,
    ) -> Result<Transaction> {
        let cashier = self.settings()?.cashier;
        let now_s = now.format(TIME_FMT).to_string();
        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE transactions SET status=?2, void_reason=?3, updated_at=?4 WHERE id=?1",
            params![id, status.as_str(), reason, now_s],
        )?;
        insert_audit(&tx, id, action, reason, &now_s, &cashier, Some(before))?;
        tx.commit()?;
        self.get_transaction(id)
    }

    pub fn audit_log(&self, txn_id: i64) -> Result<Vec<AuditEntry>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, txn_id, action, reason, at, cashier, before_json
             FROM transaction_audit WHERE txn_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map([txn_id], |r| {
            Ok((
                AuditEntry {
                    id: r.get(0)?,
                    txn_id: r.get(1)?,
                    action: r.get(2)?,
                    reason: r.get(3)?,
                    at: r.get(4)?,
                    cashier: r.get(5)?,
                    before: None,
                },
                r.get::<_, Option<String>>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (mut entry, before) = row?;
            if let Some(json) = before {
                entry.before = Some(serde_json::from_str(&json)?);
            }
            out.push(entry);
        }
        Ok(out)
    }

    /// 日報表：只計入未刪除的交易。
    pub fn daily_summary(&self, business_date: &str) -> Result<DailySummary> {
        self.summary_between(business_date, business_date)
    }

    /// 期間報表（含起訖日）：只計入未刪除的交易；另附逐日的筆數與金額。
    pub fn summary_between(&self, from: &str, to: &str) -> Result<DailySummary> {
        let all = self.list_transactions_between(from, to, true)?;
        let mut s = DailySummary {
            business_date: from.to_string(),
            end_date: to.to_string(),
            ..Default::default()
        };
        let mut days: BTreeMap<String, SummaryBucket> = BTreeMap::new();
        let mut channels: BTreeMap<String, SummaryBucket> = BTreeMap::new();
        let mut payments: BTreeMap<String, SummaryBucket> = BTreeMap::new();
        let mut products: BTreeMap<(i64, String), ProductSales> = BTreeMap::new();
        let mut checkouts: BTreeMap<(String, String), CheckoutBucket> = BTreeMap::new();
        let mut hours: BTreeMap<i64, HourBucket> = BTreeMap::new();
        // 盒型依大到小、綜合在前；規則中的盒型都先列出（沒賣也是 0）
        let kind_order = |k: &str| match k {
            "mixed" => 0,
            "plain" => 1,
            _ => 2,
        };
        let mut box_usage: BTreeMap<(i64, i32), BoxSales> = BTreeMap::new();
        let box_entry = |size: i64, kind: &str| -> (i64, i32, BoxSales) {
            (
                -size,
                kind_order(kind),
                BoxSales {
                    key: format!("{size}-{kind}"),
                    size,
                    kind: kind.to_string(),
                    ..Default::default()
                },
            )
        };
        for b in self.box_rules()?.boxes {
            for kind in ["mixed", "plain"] {
                let (s1, s2, v) = box_entry(b.size, kind);
                box_usage.insert((s1, s2), v);
            }
        }

        for t in &all {
            if t.status == TxnStatus::Voided {
                s.voided_count += 1;
                continue;
            }
            s.txn_count += 1;
            let day = days
                .entry(t.business_date.clone())
                .or_insert_with(|| SummaryBucket {
                    key: t.business_date.clone(),
                    ..Default::default()
                });
            day.count += 1;
            day.amount += t.total;
            s.item_qty += t.item_qty;
            s.subtotal += t.subtotal;
            s.discount_total += t.discount_total;
            s.box_discount += t.box_discount;
            s.pair_discount += t.pair_discount;
            s.total += t.total;
            for b in &t.boxes {
                let (s1, s2, v) = box_entry(b.size, &b.kind);
                let u = box_usage.entry((s1, s2)).or_insert(v);
                u.count += 1;
                u.amount += b.price;
                u.discount += b.discount;
            }
            // 結帳方式與付款方式：一筆用多種付款時，金額依各方式拆開，筆數各算一次；
            // 外送平台再依平台分開
            for part in t.payment_parts() {
                let channel = if part.method == PLATFORM_PAYMENT {
                    t.channel.clone()
                } else {
                    String::new()
                };
                let c = checkouts
                    .entry((part.method.clone(), channel.clone()))
                    .or_insert_with(|| CheckoutBucket {
                        payment: part.method.clone(),
                        channel,
                        ..Default::default()
                    });
                c.count += 1;
                c.amount += part.amount;
                let b = payments
                    .entry(part.method.clone())
                    .or_insert_with(|| SummaryBucket {
                        key: part.method.clone(),
                        ..Default::default()
                    });
                b.count += 1;
                b.amount += part.amount;
            }
            // 時段帳：created_at 為「YYYY-MM-DD HH:MM:SS」
            if let Some(hour) = t.created_at.get(11..13).and_then(|x| x.parse::<i64>().ok()) {
                let hb = hours.entry(hour).or_insert_with(|| HourBucket {
                    hour,
                    ..Default::default()
                });
                hb.count += 1;
                hb.item_qty += t.item_qty;
                hb.amount += t.total;
            }
            let b = channels
                .entry(t.channel.clone())
                .or_insert_with(|| SummaryBucket {
                    key: t.channel.clone(),
                    ..Default::default()
                });
            b.count += 1;
            b.amount += t.total;
            for l in &t.lines {
                let p = products
                    .entry((l.product_id, l.name.clone()))
                    .or_insert_with(|| ProductSales {
                        product_id: l.product_id,
                        name: l.name.clone(),
                        ..Default::default()
                    });
                p.qty += l.qty;
                p.amount += l.line_total;
                if l.is_comp {
                    p.comp_qty += l.qty;
                    s.comp_qty += l.qty;
                }
            }
        }
        s.by_date = days.into_values().collect();
        s.by_channel = channels.into_values().collect();
        s.by_payment = payments.into_values().collect();
        let mut products: Vec<_> = products.into_values().collect();
        products.sort_by(|a, b| b.qty.cmp(&a.qty).then(b.amount.cmp(&a.amount)));
        s.products = products;
        s.box_usage = box_usage.into_values().collect();
        s.by_checkout = checkouts.into_values().collect();
        s.by_hour = hours.into_values().collect();
        Ok(s)
    }

    fn lines_of(&self, txn_id: i64) -> Result<Vec<TxnLine>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT txn_id, {LINE_COLS} FROM transaction_lines WHERE txn_id = ?1 ORDER BY line_no"
        ))?;
        let rows = stmt.query_map([txn_id], row_to_line)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(parse_line(row?)?.1);
        }
        Ok(out)
    }

    /// 一段期間內所有交易的明細，依交易編號分組。
    fn lines_between(&self, from: &str, to: &str) -> Result<HashMap<i64, Vec<TxnLine>>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT txn_id, {LINE_COLS} FROM transaction_lines
             WHERE txn_id IN (SELECT id FROM transactions WHERE business_date BETWEEN ?1 AND ?2)
             ORDER BY txn_id, line_no"
        ))?;
        let rows = stmt.query_map([from, to], row_to_line)?;
        let mut out: HashMap<i64, Vec<TxnLine>> = HashMap::new();
        for row in rows {
            let (txn_id, line) = parse_line(row?)?;
            out.entry(txn_id).or_default().push(line);
        }
        Ok(out)
    }
}

/// 查詢區間最多幾天（含起訖日）。
pub const MAX_RANGE_DAYS: i64 = 366;

/// 檢查查詢區間：日期格式 YYYY-MM-DD、開始不晚於結束、最多 [`MAX_RANGE_DAYS`] 天。
fn check_range(from: &str, to: &str) -> Result<()> {
    // 營業日以字串比較，必須是補零的 YYYY-MM-DD（例如 2026-12-01，不接受 2026-12-1）
    let parse = |d: &str| {
        NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .ok()
            .filter(|x| x.format("%Y-%m-%d").to_string() == d)
            .ok_or_else(|| PosError::invalid(format!("日期格式不正確：{d}")))
    };
    let (a, b) = (parse(from)?, parse(to)?);
    if a > b {
        return Err(PosError::invalid("開始日期不可晚於結束日期"));
    }
    if (b - a).num_days() + 1 > MAX_RANGE_DAYS {
        return Err(PosError::invalid(format!(
            "查詢區間最多 {MAX_RANGE_DAYS} 天"
        )));
    }
    Ok(())
}

const LINE_COLS: &str = "product_id, name, unit_price, qty, discount, is_comp, combo_size,
    components_json, gross, line_total";

type LineRow = (i64, TxnLine, String);

/// 明細列（第 0 欄為交易編號，其餘依 [`LINE_COLS`]）；組合內容另外以 [`parse_line`] 解析。
fn row_to_line(r: &Row<'_>) -> rusqlite::Result<LineRow> {
    Ok((
        r.get(0)?,
        TxnLine {
            product_id: r.get(1)?,
            name: r.get(2)?,
            unit_price: r.get(3)?,
            qty: r.get(4)?,
            discount: r.get(5)?,
            is_comp: r.get(6)?,
            combo_size: r.get(7)?,
            components: vec![],
            gross: r.get(9)?,
            line_total: r.get(10)?,
        },
        r.get(8)?,
    ))
}

fn parse_line((txn_id, mut line, json): LineRow) -> Result<(i64, TxnLine)> {
    line.components = serde_json::from_str(&json)?;
    Ok((txn_id, line))
}

const TXN_COLS: &str =
    "id, txn_no, business_date, created_at, updated_at, status, channel, payment,
    ref_no, note, cashier, pos_no, subtotal, line_discount, order_discount, discount_total, total,
    item_qty, void_reason, edit_count, box_discount, packing_json, boxes_json, payments_json,
    pair_discount";

fn row_to_txn(r: &Row<'_>) -> rusqlite::Result<Transaction> {
    Ok(Transaction {
        id: r.get(0)?,
        txn_no: r.get(1)?,
        business_date: r.get(2)?,
        created_at: r.get(3)?,
        updated_at: r.get(4)?,
        status: TxnStatus::parse(&r.get::<_, String>(5)?),
        channel: r.get(6)?,
        payment: r.get(7)?,
        ref_no: r.get(8)?,
        note: r.get(9)?,
        cashier: r.get(10)?,
        pos_no: r.get(11)?,
        subtotal: r.get(12)?,
        line_discount: r.get(13)?,
        order_discount: r.get(14)?,
        discount_total: r.get(15)?,
        total: r.get(16)?,
        item_qty: r.get(17)?,
        lines: vec![],
        void_reason: r.get(18)?,
        edit_count: r.get(19)?,
        box_discount: r.get(20)?,
        packing: serde_json::from_str(&r.get::<_, String>(21)?).unwrap_or_default(),
        boxes: serde_json::from_str(&r.get::<_, String>(22)?).unwrap_or_default(),
        payments: serde_json::from_str(&r.get::<_, String>(23)?).unwrap_or_default(),
        pair_discount: r.get(24)?,
    })
}

fn insert_lines(tx: &rusqlite::Transaction<'_>, txn_id: i64, c: &Computed) -> Result<()> {
    let mut stmt = tx.prepare(
        "INSERT INTO transaction_lines(txn_id, line_no, product_id, name, unit_price, qty, discount,
            is_comp, combo_size, components_json, gross, line_total)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
    )?;
    for (i, l) in c.lines.iter().enumerate() {
        stmt.execute(params![
            txn_id,
            i as i64 + 1,
            l.product_id,
            l.name,
            l.unit_price,
            l.qty,
            l.discount,
            l.is_comp,
            l.combo_size,
            serde_json::to_string(&l.components)?,
            l.gross,
            l.line_total
        ])?;
    }
    Ok(())
}

fn insert_audit(
    tx: &rusqlite::Transaction<'_>,
    txn_id: i64,
    action: &str,
    reason: &str,
    at: &str,
    cashier: &str,
    before: Option<&Transaction>,
) -> Result<()> {
    let before_json = before.map(serde_json::to_string).transpose()?;
    tx.execute(
        "INSERT INTO transaction_audit(txn_id, action, reason, at, cashier, before_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![txn_id, action, reason, at, cashier, before_json],
    )?;
    Ok(())
}

fn require_reason(reason: &str) -> Result<&str> {
    let r = reason.trim();
    if r.is_empty() {
        Err(PosError::invalid("請選擇或輸入原因"))
    } else {
        Ok(r)
    }
}

fn normalize_color(c: &str) -> Result<String> {
    let c = c.trim();
    let ok = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit());
    if ok {
        Ok(c.to_ascii_lowercase())
    } else {
        Err(PosError::invalid("顏色格式不正確"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at(d: u32, h: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 12, d)
            .unwrap()
            .and_hms_opt(h, 0, 0)
            .unwrap()
    }

    /// 建立一個 v0.1 格式、含範例商品的資料庫
    fn v01_db(with_txn: bool) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATIONS[0]).unwrap();
        for (i, name) in ["Ring", "Shell", "Cake", "Mini", "禮盒", "飲品"]
            .iter()
            .enumerate()
        {
            conn.execute(
                "INSERT INTO categories(id, name, color, sort_order) VALUES (?1, ?2, '#c0504d', ?1)",
                rusqlite::params![i as i64 + 1, name],
            )
            .unwrap();
        }
        conn.execute_batch(
            "INSERT INTO products(id, category_id, name, price) VALUES (1, 1, '原味糖霜', 45);
             INSERT INTO products(id, category_id, name, price, combo_size, combo_category_ids)
               VALUES (2, 5, '綜合6入盒', 300, 6, '[1,2,3]');",
        )
        .unwrap();
        if with_txn {
            conn.execute_batch(
                "INSERT INTO transactions(id, txn_no, business_date, seq, created_at, updated_at, status,
                   channel, payment, cashier, pos_no, subtotal, line_discount, order_discount,
                   discount_total, total, item_qty)
                 VALUES (1, '20260101-0001', '2026-01-01', 1, '2026-01-01 10:00:00', '2026-01-01 10:00:00',
                   'completed', 'takeout', 'cash', 'A', '01', 45, 0, 0, 0, 45, 1);
                 INSERT INTO transaction_lines VALUES (1, 1, 1, '原味糖霜', 45, 1, 0, 0, 0, '[]', 45, 45);",
            )
            .unwrap();
        }
        conn.pragma_update(None, "user_version", 1).unwrap();
        conn
    }

    #[test]
    fn upgrade_replaces_untouched_v01_sample_catalog() {
        // 沒有交易：舊範例直接換成門市菜單
        let s = Store::init(v01_db(false)).unwrap();
        let c = s.catalog().unwrap();
        assert_eq!(c.categories[0].name, "甜甜圈");
        assert!(c.products.iter().all(|p| p.name != "綜合6入盒"));
        assert!(s.box_rules().unwrap().three_box_product_id.is_some());

        // 已有交易：舊範例停用、保留編號，新菜單排在前面
        let s = Store::init(v01_db(true)).unwrap();
        let c = s.catalog().unwrap();
        let old = c.products.iter().find(|p| p.name == "綜合6入盒").unwrap();
        assert!(!old.active);
        let active: Vec<_> = c.categories.iter().filter(|c| c.active).collect();
        assert_eq!(active[0].name, "甜甜圈");
        assert!(c.products.iter().filter(|p| p.active).all(|p| p.id > 2));
        let old_txns = s.list_transactions("2026-01-01", true).unwrap();
        assert_eq!(old_txns.len(), 1);
        // 舊交易補上單一付款方式
        assert_eq!(
            old_txns[0].payments,
            [PaymentPart {
                method: old_txns[0].payment.clone(),
                amount: old_txns[0].total,
            }]
        );

        // 店家改過的分類不會被替換
        let conn = v01_db(false);
        conn.execute("UPDATE categories SET name = '甜甜圈' WHERE id = 1", [])
            .unwrap();
        let s = Store::init(conn).unwrap();
        assert!(s
            .catalog()
            .unwrap()
            .products
            .iter()
            .any(|p| p.name == "綜合6入盒"));
    }

    fn simple_draft(store: &Store, qty: i64) -> OrderDraft {
        let p = store
            .catalog()
            .unwrap()
            .products
            .into_iter()
            .find(|p| p.variants.is_empty())
            .unwrap();
        OrderDraft {
            lines: vec![DraftLine {
                product_id: p.id,
                name: p.name,
                unit_price: p.price,
                qty,
                discount: 0,
                is_comp: false,
                combo_size: 0,
                components: vec![],
            }],
            order_discount: 0,
            packing: Packing::default(),
            channel: "takeout".into(),
            payment: "cash".into(),
            payments: vec![],
            ref_no: String::new(),
            note: String::new(),
        }
    }

    #[test]
    fn fresh_db_has_sample_catalog_and_settings() {
        let s = Store::open_in_memory().unwrap();
        let cat = s.catalog().unwrap();
        assert!(!cat.categories.is_empty());
        assert_eq!(cat.categories.len(), 8);
        assert_eq!(cat.categories.iter().filter(|c| c.boxable).count(), 4);
        assert_eq!(cat.products.iter().filter(|p| p.is_plain).count(), 1);
        let latte = cat.products.iter().find(|p| p.name == "拿鐵").unwrap();
        assert_eq!(latte.variants.len(), 4);
        assert_eq!(latte.price, 95, "有規格時顯示最低價");
        assert_eq!(latte.group, "咖啡");
        let rules = s.box_rules().unwrap();
        let three = cat.products.iter().find(|p| p.name == "三入盒").unwrap();
        assert_eq!(rules.three_box_product_id, Some(three.id));
        assert_eq!(s.settings().unwrap(), Settings::default());
    }

    #[test]
    fn checkout_numbers_reset_per_day() {
        let mut s = Store::open_in_memory().unwrap();
        let d = simple_draft(&s, 2);
        let a = s.checkout(&d, at(3, 10)).unwrap();
        let b = s.checkout(&d, at(3, 11)).unwrap();
        let c = s.checkout(&d, at(4, 9)).unwrap();
        assert_eq!(a.txn_no, "20261203-0001");
        assert_eq!(b.txn_no, "20261203-0002");
        assert_eq!(c.txn_no, "20261204-0001");
        assert_eq!(a.lines.len(), 1);
        assert_eq!(a.total, a.lines[0].unit_price * 2);
        assert_eq!(s.list_transactions("2026-12-03", false).unwrap().len(), 2);
    }

    #[test]
    fn range_listing_and_summary() {
        let mut s = Store::open_in_memory().unwrap();
        let d = simple_draft(&s, 2);
        let a = s.checkout(&d, at(1, 10)).unwrap();
        s.checkout(&d, at(3, 10)).unwrap();
        let c = s.checkout(&d, at(3, 11)).unwrap();
        s.checkout(&d, at(5, 9)).unwrap();
        s.void_transaction(c.id, "測試交易", at(3, 12)).unwrap();

        // 依日期、序號由新到舊，明細一併帶出
        let list = s
            .list_transactions_between("2026-12-01", "2026-12-03", true)
            .unwrap();
        let nos: Vec<_> = list.iter().map(|t| t.txn_no.as_str()).collect();
        assert_eq!(nos, ["20261203-0002", "20261203-0001", "20261201-0001"]);
        assert!(list
            .iter()
            .all(|t| t.lines.len() == 1 && t.lines[0].qty == 2));
        let ok = s
            .list_transactions_between("2026-12-01", "2026-12-03", false)
            .unwrap();
        assert_eq!(ok.len(), 2);

        // 期間報表：不含已刪除，附逐日統計
        let sum = s.summary_between("2026-12-01", "2026-12-05").unwrap();
        assert_eq!(
            (sum.business_date.as_str(), sum.end_date.as_str()),
            ("2026-12-01", "2026-12-05")
        );
        assert_eq!((sum.txn_count, sum.voided_count), (3, 1));
        assert_eq!(sum.total, a.total * 3);
        assert_eq!(sum.products[0].qty, 6);
        let days: Vec<_> = sum
            .by_date
            .iter()
            .map(|b| (b.key.as_str(), b.count, b.amount))
            .collect();
        assert_eq!(
            days,
            [
                ("2026-12-01", 1, a.total),
                ("2026-12-03", 1, a.total),
                ("2026-12-05", 1, a.total)
            ]
        );

        // 單日報表沿用同一套計算
        let day = s.daily_summary("2026-12-03").unwrap();
        assert_eq!(
            (day.end_date.as_str(), day.txn_count, day.voided_count),
            ("2026-12-03", 1, 1)
        );

        // 區間檢查
        assert!(s
            .list_transactions_between("2026-12-05", "2026-12-01", true)
            .is_err());
        assert!(s
            .list_transactions_between("2026-12-1", "2026-12-05", true)
            .is_err());
        assert!(s.summary_between("2025-01-01", "2026-12-31").is_err());
        assert!(
            s.summary_between("2025-12-31", "2026-12-31").is_ok(),
            "366 天"
        );
    }

    #[test]
    fn update_keeps_number_and_records_audit() {
        let mut s = Store::open_in_memory().unwrap();
        let t = s.checkout(&simple_draft(&s, 1), at(3, 10)).unwrap();
        let mut d = simple_draft(&s, 3);
        d.payment = "card".into();
        assert!(s.update_transaction(t.id, &d, "", at(3, 12)).is_err());
        let u = s
            .update_transaction(t.id, &d, "數量輸入錯誤", at(3, 12))
            .unwrap();
        assert_eq!(u.txn_no, t.txn_no);
        assert_eq!(u.created_at, t.created_at);
        assert_eq!(u.item_qty, 3);
        assert_eq!(u.payment, "card");
        assert_eq!(u.edit_count, 1);

        let log = s.audit_log(t.id).unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].action, "update");
        assert_eq!(log[1].reason, "數量輸入錯誤");
        assert_eq!(log[1].before.as_ref().unwrap().item_qty, 1);
    }

    #[test]
    fn void_excludes_from_summary_and_can_restore() {
        let mut s = Store::open_in_memory().unwrap();
        let a = s.checkout(&simple_draft(&s, 1), at(3, 10)).unwrap();
        let b = s.checkout(&simple_draft(&s, 2), at(3, 11)).unwrap();
        assert!(s.void_transaction(a.id, " ", at(3, 12)).is_err());
        let v = s.void_transaction(a.id, "客人取消", at(3, 12)).unwrap();
        assert_eq!(v.status, TxnStatus::Voided);
        assert!(s.void_transaction(a.id, "再刪一次", at(3, 12)).is_err());
        assert!(s
            .update_transaction(a.id, &simple_draft(&s, 1), "x", at(3, 12))
            .is_err());

        let sum = s.daily_summary("2026-12-03").unwrap();
        assert_eq!(sum.txn_count, 1);
        assert_eq!(sum.voided_count, 1);
        assert_eq!(sum.total, b.total);
        assert_eq!(sum.by_payment[0].key, "cash");
        assert_eq!(s.list_transactions("2026-12-03", false).unwrap().len(), 1);
        assert_eq!(s.list_transactions("2026-12-03", true).unwrap().len(), 2);

        let r = s.restore_transaction(a.id, at(3, 13)).unwrap();
        assert_eq!(r.status, TxnStatus::Completed);
        assert_eq!(s.daily_summary("2026-12-03").unwrap().txn_count, 2);
    }

    fn line_of(store: &Store, name: &str, qty: i64) -> DraftLine {
        let p = store
            .catalog()
            .unwrap()
            .products
            .into_iter()
            .find(|p| p.name == name)
            .unwrap();
        DraftLine {
            product_id: p.id,
            name: p.name,
            unit_price: p.price,
            qty,
            discount: 0,
            is_comp: false,
            combo_size: 0,
            components: vec![],
        }
    }

    #[test]
    fn checkout_applies_box_pricing_and_reports_usage() {
        let mut s = Store::open_in_memory().unwrap();
        let mut d = simple_draft(&s, 1);
        // 6 原味 + 5 巧克力糖霜 + 1 可可餅乾 → 12 入綜合 $460 + 差價 $10
        d.lines = vec![
            line_of(&s, "原味糖霜甜甜圈", 6),
            line_of(&s, "巧克力糖霜甜甜圈", 5),
            line_of(&s, "可可餅乾甜甜圈", 1),
            line_of(&s, "6入袋", 1),
        ];
        let t = s.checkout(&d, at(3, 10)).unwrap();
        assert_eq!(t.subtotal, 6 * 42 + 5 * 47 + 57 + 3);
        assert_eq!(t.total, 470 + 3);
        assert_eq!(t.box_discount, t.subtotal - 3 - 470);
        assert_eq!(t.boxes.len(), 1);
        assert_eq!(t.boxes[0].size, 12);
        assert_eq!(t.discount_total, t.box_discount);

        // 指定兩盒 6 入 → $220 + $270
        d.packing = Packing {
            mode: PackingMode::Manual,
            counts: vec![BoxCount { size: 6, count: 2 }],
        };
        let u = s
            .update_transaction(t.id, &d, "客人要分兩盒", at(3, 11))
            .unwrap();
        assert_eq!(u.total, 220 + 270 + 3);
        assert_eq!(u.packing.mode, PackingMode::Manual);
        assert_eq!(s.get_transaction(t.id).unwrap().boxes.len(), 2);

        let sum = s.daily_summary("2026-12-03").unwrap();
        // 盒裝規則的盒型都列出（12 入、6 入 × 綜合、全原味），沒賣的為 0
        let keys: Vec<&str> = sum.box_usage.iter().map(|b| b.key.as_str()).collect();
        assert_eq!(keys, ["12-mixed", "12-plain", "6-mixed", "6-plain"]);
        assert_eq!(sum.box_usage.iter().map(|b| b.count).sum::<i64>(), 2);
        // 金額為盒價（兩盒 $220 + $270），優惠合計等於盒裝優惠
        assert_eq!(
            sum.box_usage.iter().map(|b| b.amount).sum::<i64>(),
            220 + 270
        );
        assert_eq!(
            sum.box_usage.iter().map(|b| b.discount).sum::<i64>(),
            u.box_discount
        );
        assert_eq!(sum.box_discount, u.box_discount);

        // 飲品規格與包材不參與盒裝
        let mut d2 = simple_draft(&s, 1);
        let mut latte = line_of(&s, "拿鐵", 1);
        latte.name = "拿鐵（冰）L".into();
        latte.unit_price = 110;
        d2.lines = vec![latte, line_of(&s, "巧克力糖霜甜甜圈", 5)];
        let t2 = s.checkout(&d2, at(3, 12)).unwrap();
        assert_eq!(t2.box_discount, 0);
        assert_eq!(t2.total, 110 + 235);
    }

    #[test]
    fn box_rules_validation() {
        let mut s = Store::open_in_memory().unwrap();
        let mut r = s.box_rules().unwrap();
        r.boxes[1].price = 250;
        assert_eq!(s.save_box_rules(&r).unwrap().boxes[1].price, 250);
        r.boxes.push(BoxPrice {
            size: 6,
            price: 1,
            plain_price: 1,
        });
        assert!(s.save_box_rules(&r).is_err(), "重複的入數");
        r.boxes.pop();
        r.three_box_product_id = Some(99999);
        assert!(s.save_box_rules(&r).is_err());
        r.three_box_product_id = None;
        r.tier_price = 0;
        assert!(s.save_box_rules(&r).is_err());
    }

    #[test]
    fn catalog_and_settings_validation() {
        let mut s = Store::open_in_memory().unwrap();
        let c = s
            .save_category(&CategoryInput {
                id: None,
                name: " 季節限定 ".into(),
                color: "#AABBCC".into(),
                sort_order: 9,
                active: true,
                boxable: false,
            })
            .unwrap();
        assert_eq!(c.name, "季節限定");
        assert_eq!(c.color, "#aabbcc");
        let mut p = ProductInput {
            id: None,
            category_id: c.id,
            name: "聖誕限定".into(),
            price: 60,
            color: None,
            sort_order: 0,
            active: true,
            combo_size: 0,
            combo_category_ids: vec![],
            is_plain: false,
            group: String::new(),
            variants: vec![],
            short_name: " 聖誕 ".into(),
        };
        let saved = s.save_product(&p).unwrap();
        assert_eq!(saved.short_name, "聖誕");
        p.short_name = "一二三四五六七".into();
        assert!(s.save_product(&p).is_err(), "簡稱最多 6 個字");
        p.short_name = "聖誕".into();
        p.id = Some(saved.id);
        p.price = -1;
        assert!(s.save_product(&p).is_err());
        p.price = 65;
        p.combo_size = 4;
        assert!(s.save_product(&p).is_err(), "組合需指定來源分類");
        p.combo_category_ids = vec![c.id];
        assert_eq!(s.save_product(&p).unwrap().combo_size, 4);
        p.category_id = 9999;
        assert!(s.save_product(&p).is_err());

        let mut st = s.settings().unwrap();
        assert!(!st.short_names, "預設以全名顯示");
        st.cashier = "林小明".into();
        st.short_names = true;
        let saved = s.save_settings(&st).unwrap();
        assert_eq!(saved.cashier, "林小明");
        assert!(saved.short_names);
        st.pos_no = "".into();
        assert!(s.save_settings(&st).is_err());
    }

    #[test]
    fn sample_catalog_has_short_names() {
        let s = Store::open_in_memory().unwrap();
        let c = s.catalog().unwrap();
        let short = |name: &str| {
            c.products
                .iter()
                .find(|p| p.name == name)
                .map(|p| p.short_name.clone())
                .unwrap()
        };
        assert_eq!(short("繽紛巧克力甜甜圈"), "繽巧");
        assert_eq!(short("草莓糖霜甜甜圈"), "草O");
        assert_eq!(short("靜岡抹茶蛋糕"), "抹蛋");
        assert_eq!(short("拿鐵"), "", "飲品沒有簡稱");
        let named = c
            .products
            .iter()
            .filter(|p| !p.short_name.is_empty())
            .count();
        assert_eq!(named, seed::SHORT_NAMES.len());
    }

    #[test]
    fn upgrade_fills_short_names_without_overwriting() {
        // 模擬 v2 資料庫：門市菜單已存在（還沒有簡稱欄位），其中一項名稱被改過
        let conn = Connection::open_in_memory().unwrap();
        let mut s = Store { conn };
        s.migrate().unwrap();
        seed::insert_sample_catalog(&mut s).unwrap();
        s.conn
            .execute_batch(
                "UPDATE products SET name = '自訂甜甜圈' WHERE name = '抹茶甜甜圈';
                 ALTER TABLE products DROP COLUMN short_name;
                 ALTER TABLE transactions DROP COLUMN payments_json;
                 ALTER TABLE transactions DROP COLUMN pair_discount;",
            )
            .unwrap();
        s.conn.pragma_update(None, "user_version", 2).unwrap();
        let mut s = Store::init(s.conn).unwrap();
        let short = |s: &Store, name: &str| {
            s.catalog()
                .unwrap()
                .products
                .into_iter()
                .find(|p| p.name == name)
                .map(|p| p.short_name)
                .unwrap()
        };
        assert_eq!(short(&s, "原味糖霜甜甜圈"), "原味");
        assert_eq!(short(&s, "自訂甜甜圈"), "", "改過名稱的商品不填");
        // 已設定的簡稱不會被覆蓋
        s.conn
            .execute(
                "UPDATE products SET short_name = '自己取' WHERE name = '花生糖霜甜甜圈'",
                [],
            )
            .unwrap();
        s.fill_default_short_names().unwrap();
        assert_eq!(short(&s, "花生糖霜甜甜圈"), "自己取");
    }

    #[test]
    fn plain_flag_is_fixed_in_code() {
        let mut s = Store::open_in_memory().unwrap();
        let plain_names = |s: &Store| -> Vec<String> {
            s.catalog()
                .unwrap()
                .products
                .into_iter()
                .filter(|p| p.is_plain)
                .map(|p| p.name)
                .collect()
        };
        assert_eq!(plain_names(&s), ["原味糖霜甜甜圈"]);
        // 前端送來的 isPlain 一律忽略：修改時保留原本設定，新增時不是原味
        let input = |p: &Product, plain: bool| -> ProductInput {
            serde_json::from_value(serde_json::json!({
                "id": p.id, "categoryId": p.category_id, "name": p.name, "price": p.price,
                "color": null, "sortOrder": p.sort_order, "active": true, "comboSize": 0,
                "comboCategoryIds": [], "isPlain": plain, "group": p.group,
                "variants": [], "shortName": p.short_name,
            }))
            .unwrap()
        };
        let products = s.catalog().unwrap().products;
        let plain = products.iter().find(|p| p.is_plain).unwrap();
        let other = products.iter().find(|p| p.name == "抹茶甜甜圈").unwrap();
        s.save_product(&input(plain, false)).unwrap();
        s.save_product(&input(other, true)).unwrap();
        let mut new = input(other, true);
        new.id = None;
        new.name = "新口味甜甜圈".into();
        new.short_name = String::new();
        s.save_product(&new).unwrap();
        assert_eq!(plain_names(&s), ["原味糖霜甜甜圈"]);

        // 舊版在設定中取消過原味：升級時補回
        s.conn
            .execute_batch(
                "UPDATE products SET is_plain = 0;
                 UPDATE settings SET value = json_remove(value, '$.pairCategoryId', '$.pairDiscount')
                  WHERE key = 'box_rules';
                 ALTER TABLE transactions DROP COLUMN payments_json;
                 ALTER TABLE transactions DROP COLUMN pair_discount;",
            )
            .unwrap();
        s.conn.pragma_update(None, "user_version", 3).unwrap();
        let s = Store::init(s.conn).unwrap();
        assert_eq!(plain_names(&s), ["原味糖霜甜甜圈"]);
        // 升級時搭配優惠指向「期間限定」、每組 $15
        let rules = s.box_rules().unwrap();
        let limited = s
            .catalog()
            .unwrap()
            .categories
            .into_iter()
            .find(|c| c.name == "期間限定");
        assert_eq!(rules.pair_category_id, limited.map(|c| c.id));
        assert_eq!(rules.pair_discount, 15);
    }

    #[test]
    fn pair_discount_is_stored_and_reported() {
        let mut s = Store::open_in_memory().unwrap();
        let catalog = s.catalog().unwrap();
        let ctx = s.pricing_context().unwrap();
        assert!(!ctx.pair_items.is_empty());
        let lim = catalog
            .products
            .iter()
            .find(|p| p.name == "焦糖麋鹿")
            .unwrap();
        let latte = catalog.products.iter().find(|p| p.name == "拿鐵").unwrap();
        let big = latte
            .variants
            .iter()
            .find(|v| v.size == "L" && v.temp == "冰")
            .unwrap();
        let line = |id, name: String, price, qty| DraftLine {
            product_id: id,
            name,
            unit_price: price,
            qty,
            discount: 0,
            is_comp: false,
            combo_size: 0,
            components: vec![],
        };
        let draft = OrderDraft {
            lines: vec![
                line(lim.id, lim.name.clone(), lim.price, 2),
                line(latte.id, variant_name(&latte.name, big), big.price, 2),
            ],
            order_discount: 0,
            packing: Packing::default(),
            channel: "takeout".into(),
            payment: "cash".into(),
            payments: vec![],
            ref_no: String::new(),
            note: String::new(),
        };
        let t = s.checkout(&draft, at(3, 10)).unwrap();
        assert_eq!(t.pair_discount, 30);
        assert_eq!(t.total, lim.price * 2 + big.price * 2 - 30);
        let got = s.get_transaction(t.id).unwrap();
        assert_eq!(got.pair_discount, 30);
        let sum = s
            .summary_between(&t.business_date, &t.business_date)
            .unwrap();
        assert_eq!(sum.pair_discount, 30);
    }

    #[test]
    fn donut_names_are_locked() {
        let mut s = Store::open_in_memory().unwrap();
        let products = s.catalog().unwrap().products;
        let locked: Vec<&str> = products
            .iter()
            .filter(|p| p.name_locked)
            .map(|p| p.name.as_str())
            .collect();
        let fixed: Vec<&str> = [seed::DONUTS, seed::SHELLS, seed::CAKES]
            .concat()
            .iter()
            .map(|&(n, _)| n)
            .collect();
        assert_eq!(locked, fixed);
        let input = |p: &Product| ProductInput {
            id: Some(p.id),
            category_id: p.category_id,
            name: p.name.clone(),
            price: p.price,
            color: None,
            sort_order: p.sort_order,
            active: p.active,
            combo_size: 0,
            combo_category_ids: vec![],
            is_plain: false,
            group: p.group.clone(),
            variants: vec![],
            short_name: p.short_name.clone(),
        };
        let matcha = products.iter().find(|p| p.name == "抹茶甜甜圈").unwrap();
        // 改品名：拒絕
        let mut x = input(matcha);
        x.name = "新抹茶甜甜圈".into();
        let e = s.save_product(&x).unwrap_err().to_string();
        assert!(e.contains("品名不能修改"), "{e}");
        // 其他欄位照常可改（前後空白不算改名）
        let mut x = input(matcha);
        x.name = " 抹茶甜甜圈 ".into();
        x.price = 50;
        x.short_name = "抹".into();
        let saved = s.save_product(&x).unwrap();
        assert_eq!((saved.price, saved.short_name.as_str()), (50, "抹"));
        assert!(saved.name_locked);
        // 夾心貝、蛋糕也鎖住
        for n in ["微笑檸檬夾心貝", "靜岡抹茶蛋糕"] {
            let mut x = input(products.iter().find(|p| p.name == n).unwrap());
            x.name = "改名".into();
            assert!(s.save_product(&x).is_err(), "{n}");
        }
        // 其他商品（期間限定、飲品、自己新增的）仍可改名
        let limited = products.iter().find(|p| p.name == "焦糖麋鹿").unwrap();
        let mut x = input(limited);
        x.name = "焦糖小鹿".into();
        let saved = s.save_product(&x).unwrap();
        assert_eq!(saved.name, "焦糖小鹿");
        assert!(!saved.name_locked);
    }

    #[test]
    fn summary_by_checkout_and_hour() {
        let mut s = Store::open_in_memory().unwrap();
        let mut order = |channel: &str, payment: &str, qty: i64, h: u32, m: u32| {
            let mut d = simple_draft(&s, qty);
            d.channel = channel.into();
            d.payment = payment.into();
            let now = NaiveDate::from_ymd_opt(2026, 12, 5)
                .unwrap()
                .and_hms_opt(h, m, 0)
                .unwrap();
            s.checkout(&d, now).unwrap()
        };
        let a = order("takeout", "cash", 1, 10, 5);
        let b = order("takeout", "cash", 2, 10, 59);
        let c = order("ubereats", "platform", 3, 11, 0);
        let e = order("foodpanda", "platform", 1, 14, 30);
        let f = order("takeout", "card", 1, 14, 45);
        // 已刪除的不計入
        let v = order("takeout", "cash", 5, 14, 50);
        s.void_transaction(v.id, "測試", at(5, 15)).unwrap();

        let sum = s.daily_summary("2026-12-05").unwrap();
        let co: Vec<(&str, &str, i64, i64)> = sum
            .by_checkout
            .iter()
            .map(|x| (x.payment.as_str(), x.channel.as_str(), x.count, x.amount))
            .collect();
        assert_eq!(
            co,
            [
                ("card", "", 1, f.total),
                ("cash", "", 2, a.total + b.total),
                ("platform", "foodpanda", 1, e.total),
                ("platform", "ubereats", 1, c.total),
            ]
        );
        let hours: Vec<(i64, i64, i64, i64)> = sum
            .by_hour
            .iter()
            .map(|x| (x.hour, x.count, x.item_qty, x.amount))
            .collect();
        assert_eq!(
            hours,
            [
                (10, 2, 3, a.total + b.total),
                (11, 1, 3, c.total),
                (14, 2, 2, e.total + f.total),
            ]
        );
        assert_eq!(sum.by_hour.iter().map(|x| x.amount).sum::<i64>(), sum.total);
    }

    #[test]
    fn split_payments_are_stored_and_reported_per_method() {
        let mut s = Store::open_in_memory().unwrap();
        let pay = |m: &str, a: i64| PaymentPart {
            method: m.into(),
            amount: a,
        };
        let one = s.checkout(&simple_draft(&s, 1), at(5, 10)).unwrap();
        let mut d = simple_draft(&s, 2);
        let total = one.total * 2;
        d.payment = String::new();
        d.payments = vec![pay("mall", 20), pay("cash", total - 20)];
        let t = s.checkout(&d, at(5, 11)).unwrap();
        assert_eq!(t.payment, "cash");
        assert_eq!(t.payments, d.payments);
        assert_eq!(s.get_transaction(t.id).unwrap().payments, d.payments);

        // 合計不符 → 不入帳
        d.payments = vec![pay("mall", 20), pay("cash", total)];
        assert!(s.checkout(&d, at(5, 11)).is_err());

        let sum = s.daily_summary("2026-12-05").unwrap();
        let by: Vec<(&str, i64, i64)> = sum
            .by_payment
            .iter()
            .map(|b| (b.key.as_str(), b.count, b.amount))
            .collect();
        assert_eq!(by, [("cash", 2, one.total + total - 20), ("mall", 1, 20)]);
        assert_eq!(
            sum.by_checkout.iter().map(|b| b.amount).sum::<i64>(),
            sum.total
        );

        // 篩選與統計：含任一所選付款方式
        let q = |payments: &[&str]| TxnQuery {
            from: "2026-12-05".into(),
            to: "2026-12-05".into(),
            include_voided: false,
            search: String::new(),
            products: vec![],
            payments: payments.iter().map(|x| x.to_string()).collect(),
            channels: vec![],
            offset: 0,
            limit: 100,
            with_facets: true,
        };
        let page = s.query_transactions(&q(&["mall"])).unwrap();
        assert_eq!(page.items.iter().map(|t| t.id).collect::<Vec<_>>(), [t.id]);
        assert_eq!(s.query_transactions(&q(&["cash"])).unwrap().total_count, 2);
        let f = page.facets.unwrap();
        let count = |code: &str| f.payments.iter().find(|c| c.code == code).unwrap().count;
        assert_eq!((count("cash"), count("mall")), (2, 1));

        // 修改成單一付款方式
        let mut d = simple_draft(&s, 2);
        d.payment = "card".into();
        let u = s
            .update_transaction(t.id, &d, "付款方式輸入錯誤", at(5, 12))
            .unwrap();
        assert_eq!(u.payments, [pay("card", total)]);
        let log = s.audit_log(t.id).unwrap();
        assert_eq!(log[1].before.as_ref().unwrap().payments.len(), 2);
    }

    #[test]
    fn query_transactions_matches_full_filter() {
        let mut s = Store::open_in_memory().unwrap();
        let prods: Vec<Product> = s
            .catalog()
            .unwrap()
            .products
            .into_iter()
            .filter(|p| p.variants.is_empty() && p.price > 0)
            .take(8)
            .collect();
        let line = |p: &Product, qty: i64| DraftLine {
            product_id: p.id,
            name: p.name.clone(),
            unit_price: p.price,
            qty,
            discount: 0,
            is_comp: false,
            combo_size: 0,
            components: vec![],
        };
        let chans = ["takeout", "ubereats", "foodpanda"];
        let pays = ["cash", "card", "mall"];
        let mut n = 0u64;
        for d in 1..=4u32 {
            for k in 0..15u64 {
                n += 1;
                let mut lines = vec![line(&prods[(n % 8) as usize], 1 + (n % 3) as i64)];
                if n.is_multiple_of(2) {
                    lines.push(line(&prods[((n * 3) % 8) as usize], 2));
                }
                if n.is_multiple_of(7) {
                    // 組合商品：內容含其他品項
                    let mut combo = line(&prods[7], 1);
                    combo.combo_size = 3;
                    combo.components = vec![
                        ComboComponent {
                            product_id: prods[1].id,
                            name: prods[1].name.clone(),
                            qty: 2,
                        },
                        ComboComponent {
                            product_id: prods[2].id,
                            name: prods[2].name.clone(),
                            qty: 1,
                        },
                    ];
                    lines.push(combo);
                }
                let mut draft = simple_draft(&s, 1);
                draft.lines = lines;
                draft.channel = chans[(n % 3) as usize].into();
                draft.payment = pays[((n / 3) % 3) as usize].into();
                draft.ref_no = if n.is_multiple_of(5) {
                    format!("AB-{n}")
                } else {
                    String::new()
                };
                draft.note = if n.is_multiple_of(11) {
                    "Birthday 預訂".into()
                } else {
                    String::new()
                };
                let t = s.checkout(&draft, at(d, 9 + (k % 10) as u32)).unwrap();
                if n.is_multiple_of(9) {
                    s.void_transaction(t.id, "測試", at(d, 20)).unwrap();
                }
            }
        }
        let all = s
            .list_transactions_between("2026-12-01", "2026-12-04", true)
            .unwrap();
        let hit = |l: &TxnLine, ids: &[i64]| {
            ids.contains(&l.product_id) || l.components.iter().any(|c| ids.contains(&c.product_id))
        };
        let hit_qty = |l: &TxnLine, ids: &[i64]| {
            (if ids.contains(&l.product_id) {
                l.qty
            } else {
                0
            }) + l
                .components
                .iter()
                .filter(|c| ids.contains(&c.product_id))
                .map(|c| c.qty * l.qty)
                .sum::<i64>()
        };
        let queries = vec![
            (true, "", vec![], vec![], vec![]),
            (false, "", vec![], vec![], vec![]),
            (true, "", vec![prods[1].id], vec![], vec![]),
            (
                true,
                "",
                vec![prods[1].id, prods[5].id],
                vec!["cash".to_string()],
                vec![],
            ),
            (
                false,
                "",
                vec![],
                vec!["card".to_string(), "mall".to_string()],
                vec!["ubereats".to_string()],
            ),
            (true, "birthday", vec![], vec![], vec![]),
            (true, "ab-1", vec![], vec![], vec![]),
            (true, &prods[3].name[..6], vec![], vec![], vec![]),
            (true, "-0012", vec![], vec![], vec![]),
            (true, "100%_", vec![], vec![], vec![]),
        ];
        for (inc, search, products, payments, channels) in queries {
            let want: Vec<&Transaction> = all
                .iter()
                .filter(|t| inc || t.status == TxnStatus::Completed)
                .filter(|t| payments.is_empty() || payments.contains(&t.payment))
                .filter(|t| channels.is_empty() || channels.contains(&t.channel))
                .filter(|t| products.is_empty() || t.lines.iter().any(|l| hit(l, &products)))
                .filter(|t| {
                    let q = search.to_lowercase();
                    q.is_empty()
                        || [t.txn_no.as_str(), &t.ref_no, &t.note]
                            .iter()
                            .copied()
                            .chain(t.lines.iter().map(|l| l.name.as_str()))
                            .any(|x| x.to_lowercase().contains(&q))
                })
                .collect();
            let done = || want.iter().filter(|t| t.status == TxnStatus::Completed);
            let mut q = TxnQuery {
                from: "2026-12-01".into(),
                to: "2026-12-04".into(),
                include_voided: inc,
                search: search.into(),
                products: products.clone(),
                payments,
                channels,
                offset: 0,
                limit: 7,
                with_facets: false,
            };
            let mut got = Vec::new();
            loop {
                let page = s.query_transactions(&q).unwrap();
                assert_eq!(page.total_count as usize, want.len(), "{search}：筆數");
                assert_eq!(page.amount, done().map(|t| t.total).sum::<i64>());
                assert_eq!(
                    page.hit_qty,
                    done()
                        .flat_map(|t| &t.lines)
                        .map(|l| hit_qty(l, &products))
                        .sum::<i64>()
                );
                if page.items.is_empty() {
                    break;
                }
                got.extend(page.items);
                q.offset += q.limit;
            }
            let ids: Vec<i64> = got.iter().map(|t| t.id).collect();
            let want_ids: Vec<i64> = want.iter().map(|t| t.id).collect();
            assert_eq!(ids, want_ids, "{search}：順序與內容");
            assert_eq!(
                got.iter().map(|t| t.lines.len()).sum::<usize>(),
                want.iter().map(|t| t.lines.len()).sum::<usize>()
            );
        }

        // 篩選選單的統計：不含已刪除
        let mut q = TxnQuery {
            from: "2026-12-01".into(),
            to: "2026-12-04".into(),
            include_voided: true,
            search: String::new(),
            products: vec![],
            payments: vec![],
            channels: vec![],
            offset: 0,
            limit: 1,
            with_facets: true,
        };
        let f = s.query_transactions(&q).unwrap().facets.unwrap();
        let done: Vec<&Transaction> = all
            .iter()
            .filter(|t| t.status == TxnStatus::Completed)
            .collect();
        for item in &f.products {
            let want: i64 = done
                .iter()
                .flat_map(|t| &t.lines)
                .map(|l| hit_qty(l, &[item.product_id]))
                .sum();
            assert_eq!(item.qty, want, "{}", item.name);
        }
        let cash = f.payments.iter().find(|c| c.code == "cash").unwrap().count;
        assert_eq!(
            cash as usize,
            done.iter().filter(|t| t.payment == "cash").count()
        );
        q.limit = 0;
        assert_eq!(s.query_transactions(&q).unwrap().limit, 1, "每頁至少 1 筆");
        q.to = "2027-12-31".into();
        assert!(s.query_transactions(&q).is_err(), "超過一年");
    }

    #[test]
    fn reopening_file_keeps_data() {
        let dir = std::env::temp_dir().join(format!("pos-core-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("pos.sqlite3");
        let _ = std::fs::remove_file(&path);
        {
            let mut s = Store::open(&path).unwrap();
            let d = simple_draft(&s, 1);
            s.checkout(&d, at(3, 10)).unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.list_transactions("2026-12-03", true).unwrap().len(), 1);
        let backup = dir.join("backup.sqlite3");
        s.backup_to(&backup).unwrap();
        let b = Store::open(&backup).unwrap();
        assert_eq!(b.list_transactions("2026-12-03", true).unwrap().len(), 1);
        // 重新開啟時不可重複放入範例商品
        let n = s.catalog().unwrap().categories.len();
        assert_eq!(
            n,
            Store::open_in_memory()
                .unwrap()
                .catalog()
                .unwrap()
                .categories
                .len()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
