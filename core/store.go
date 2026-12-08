package core

// SQLite 資料存取。
//
//   - 交易「刪除」為軟刪除：標記為已刪除並保留內容，日報表不計入，可還原。
//   - 每次建立、修改、刪除、還原都寫入異動紀錄，並保存異動前的完整內容。
//
// Store 不是並行安全的：同一時間只能有一個呼叫者使用（桌面殼以互斥鎖保護）。
// 資料庫只開一條連線，因此讀取結果必須先讀完並關閉，才能再下一個查詢。

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

const timeFmt = "2006-01-02 15:04:05"
const dateFmt = "2006-01-02"

// migrations 依序執行的資料庫結構版本；新增欄位或資料表時只能在尾端追加。
var migrations = []string{
	`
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
`,
	`
ALTER TABLE categories ADD COLUMN boxable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN is_plain INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN variants_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE transactions ADD COLUMN box_discount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN packing_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE transactions ADD COLUMN boxes_json TEXT NOT NULL DEFAULT '[]';
`,
	`
ALTER TABLE products ADD COLUMN short_name TEXT NOT NULL DEFAULT '';
`,
	// 原味改由程式固定：舊版若在設定中不小心取消了原味，升級時補回
	`
UPDATE products SET is_plain = 1
 WHERE name = '原味糖霜甜甜圈' AND NOT EXISTS (SELECT 1 FROM products WHERE is_plain = 1);
`,
	// 一筆交易可用多種付款方式；舊交易視為單一付款方式付清
	`
ALTER TABLE transactions ADD COLUMN payments_json TEXT NOT NULL DEFAULT '[]';
UPDATE transactions SET payments_json = json_array(json_object('method', payment, 'amount', total));
`,
	// 期間限定＋大杯飲品搭配優惠：交易加欄位；既有的盒裝設定指向「期間限定」分類、每組折 $15
	`
ALTER TABLE transactions ADD COLUMN pair_discount INTEGER NOT NULL DEFAULT 0;
UPDATE settings
   SET value = json_set(value,
       '$.pairCategoryId', (SELECT id FROM categories WHERE name = '期間限定' ORDER BY id LIMIT 1),
       '$.pairDiscount', 15)
 WHERE key = 'box_rules' AND json_type(value, '$.pairCategoryId') IS NULL;
`,
}

type Store struct {
	db *sql.DB
}

// queryer 為 *sql.DB 與 *sql.Tx 共用的查詢介面。
type queryer interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

const pragmas = "?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)"

// Open 開啟（或建立）資料庫檔案。第一次建立時會放入門市菜單。
func Open(path string) (*Store, error) {
	return openDSN(path + pragmas)
}

// OpenInMemory 開啟只存在記憶體中的資料庫（測試用）。
func OpenInMemory() (*Store, error) {
	return openDSN(":memory:" + pragmas)
}

func openDSN(dsn string) (*Store, error) {
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, dbErr(err)
	}
	// 只用一條連線：與單一 SQLite 連線的行為相同（記憶體資料庫也才不會分成多個）
	db.SetMaxOpenConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)
	s, err := initStore(db)
	if err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func initStore(db *sql.DB) (*Store, error) {
	s := &Store{db: db}
	previous, err := s.migrate()
	if err != nil {
		return nil, err
	}
	if previous == 0 {
		if err := insertSampleCatalog(s); err != nil {
			return nil, err
		}
	} else if previous < 2 {
		v01, err := s.hasV01SampleCatalog()
		if err != nil {
			return nil, err
		}
		if v01 {
			if err := s.replaceV01SampleCatalog(); err != nil {
				return nil, err
			}
		}
	}
	if previous < 3 {
		if err := s.fillDefaultShortNames(); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

// hasV01SampleCatalog v0.1 試用版的範例商品（分類名稱完全相同、且仍有「綜合6入盒」）。
func (s *Store) hasV01SampleCatalog() (bool, error) {
	names, err := queryList(s.db, "SELECT name FROM categories ORDER BY id", nil, func(r *sql.Rows) (string, error) {
		var n string
		return n, r.Scan(&n)
	})
	if err != nil {
		return false, err
	}
	var combo bool
	if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM products WHERE name = '綜合6入盒' AND combo_size = 6)").Scan(&combo); err != nil {
		return false, dbErr(err)
	}
	return combo && slices.Equal(names, []string{"Ring", "Shell", "Cake", "Mini", "禮盒", "飲品"}), nil
}

// replaceV01SampleCatalog 從 v0.1 升級時，把未修改過的範例商品換成門市菜單。
// 沒有交易紀錄就直接刪除；已有交易則改為停用（保留商品編號，歷史紀錄不受影響）。
func (s *Store) replaceV01SampleCatalog() error {
	var txns int64
	if err := s.db.QueryRow("SELECT COUNT(*) FROM transactions").Scan(&txns); err != nil {
		return dbErr(err)
	}
	sqlText := "UPDATE products SET active = 0; UPDATE categories SET active = 0, sort_order = sort_order + 100;"
	if txns == 0 {
		sqlText = "DELETE FROM products; DELETE FROM categories;"
	}
	if _, err := s.db.Exec(sqlText); err != nil {
		return dbErr(err)
	}
	return insertSampleCatalog(s)
}

// fillDefaultShortNames 門市菜單的商品填入預設簡稱（只填名稱相符、且尚未設定簡稱的商品）。
func (s *Store) fillDefaultShortNames() error {
	return s.inTx(func(tx *sql.Tx) error {
		for _, p := range ShortNames {
			if _, err := tx.Exec("UPDATE products SET short_name = ?2 WHERE name = ?1 AND short_name = ''", p[0], p[1]); err != nil {
				return err
			}
		}
		return nil
	})
}

// migrate 回傳升級前的資料庫版本（0 表示全新的資料庫）。
func (s *Store) migrate() (int, error) {
	var version int
	if err := s.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return 0, dbErr(err)
	}
	err := s.inTx(func(tx *sql.Tx) error {
		for i := version; i < len(migrations); i++ {
			if _, err := tx.Exec(migrations[i]); err != nil {
				return err
			}
			if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", i+1)); err != nil {
				return err
			}
		}
		return nil
	})
	return version, err
}

// inTx 在交易中執行 f；f 回傳錯誤時整個交易取消。
func (s *Store) inTx(f func(tx *sql.Tx) error) error {
	tx, err := s.db.Begin()
	if err != nil {
		return dbErr(err)
	}
	if err := f(tx); err != nil {
		tx.Rollback()
		return dbErr(err)
	}
	return dbErr(tx.Commit())
}

// queryList 執行查詢並讀出全部結果（讀完才釋放連線）。
func queryList[T any](q queryer, query string, args []any, scan func(*sql.Rows) (T, error)) ([]T, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, dbErr(err)
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, dbErr(err)
		}
		out = append(out, v)
	}
	return out, dbErr(rows.Err())
}

// BackupTo 將整個資料庫備份成一個獨立檔案（可在使用中安全執行）。
func (s *Store) BackupTo(path string) error {
	_, err := s.db.Exec("VACUUM INTO ?", path)
	return dbErr(err)
}

// ───────────────────────── 設定 ─────────────────────────

func (s *Store) Settings() (Settings, error) {
	st := DefaultSettings()
	type kv struct{ k, v string }
	rows, err := queryList(s.db, "SELECT key, value FROM settings", nil, func(r *sql.Rows) (kv, error) {
		var x kv
		return x, r.Scan(&x.k, &x.v)
	})
	if err != nil {
		return st, err
	}
	for _, x := range rows {
		switch x.k {
		case "store_name":
			st.StoreName = x.v
		case "pos_no":
			st.PosNo = x.v
		case "cashier":
			st.Cashier = x.v
		case "short_names":
			st.ShortNames = x.v == "1"
		}
	}
	return st, nil
}

func (s *Store) SaveSettings(in Settings) (Settings, error) {
	storeName := strings.TrimSpace(in.StoreName)
	posNo := strings.TrimSpace(in.PosNo)
	cashier := strings.TrimSpace(in.Cashier)
	if storeName == "" || posNo == "" || cashier == "" {
		return Settings{}, invalid("門市名稱、機號、收銀員都必須填寫")
	}
	short := "0"
	if in.ShortNames {
		short = "1"
	}
	err := s.inTx(func(tx *sql.Tx) error {
		for _, kv := range [][2]string{{"store_name", storeName}, {"pos_no", posNo}, {"cashier", cashier}, {"short_names", short}} {
			if _, err := tx.Exec(`INSERT INTO settings(key, value) VALUES (?1, ?2)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`, kv[0], kv[1]); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Settings{}, err
	}
	return s.Settings()
}

// BoxRules 盒裝計價規則（未設定時使用預設值）。
func (s *Store) BoxRules() (BoxRules, error) {
	var j string
	err := s.db.QueryRow("SELECT value FROM settings WHERE key = 'box_rules'").Scan(&j)
	if errors.Is(err, sql.ErrNoRows) {
		return DefaultBoxRules(), nil
	}
	if err != nil {
		return BoxRules{}, dbErr(err)
	}
	var r BoxRules
	if err := json.Unmarshal([]byte(j), &r); err != nil {
		return BoxRules{}, jsonErr(err)
	}
	return r, nil
}

func (s *Store) SaveBoxRules(rules BoxRules) (BoxRules, error) {
	if rules.TierPrice < 1 || rules.TierPrice > MaxPrice {
		return BoxRules{}, invalid("基準價需大於 0")
	}
	var sizes []int64
	for _, b := range rules.Boxes {
		if b.Size < 2 || b.Size > 100 {
			return BoxRules{}, invalid("盒子入數需介於 2 到 100")
		}
		if slices.Contains(sizes, b.Size) {
			return BoxRules{}, invalid("%d 入盒重複設定", b.Size)
		}
		sizes = append(sizes, b.Size)
		if b.Price < 0 || b.Price > MaxPrice || b.PlainPrice < 0 || b.PlainPrice > MaxPrice {
			return BoxRules{}, invalid("%d 入盒價格不正確", b.Size)
		}
	}
	if id := rules.ThreeBoxProductID; id != nil {
		var exists bool
		if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM products WHERE id = ?)", *id).Scan(&exists); err != nil {
			return BoxRules{}, dbErr(err)
		}
		if !exists {
			return BoxRules{}, invalid("找不到指定的三入盒商品")
		}
	}
	if id := rules.PairCategoryID; id != nil {
		var exists bool
		if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?)", *id).Scan(&exists); err != nil {
			return BoxRules{}, dbErr(err)
		}
		if !exists {
			return BoxRules{}, invalid("找不到搭配優惠的分類")
		}
	}
	if rules.PairDiscount < 0 || rules.PairDiscount > MaxPrice {
		return BoxRules{}, invalid("搭配優惠金額不正確")
	}
	rules.Boxes = slices.Clone(rules.Boxes)
	sort.SliceStable(rules.Boxes, func(i, j int) bool { return rules.Boxes[i].Size > rules.Boxes[j].Size })
	j, err := toJSON(rules)
	if err != nil {
		return BoxRules{}, err
	}
	if _, err := s.db.Exec(`INSERT INTO settings(key, value) VALUES ('box_rules', ?1)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`, j); err != nil {
		return BoxRules{}, dbErr(err)
	}
	return s.BoxRules()
}

// PricingContext 盒裝計價需要的商品資訊：可裝盒分類中、無規格的商品；搭配優惠的期間限定與大杯飲品。
func (s *Store) PricingContext() (PricingContext, error) {
	catalog, err := s.Catalog()
	if err != nil {
		return PricingContext{}, err
	}
	boxableCats := map[int64]bool{}
	for _, c := range catalog.Categories {
		if c.Boxable {
			boxableCats[c.ID] = true
		}
	}
	boxable := map[int64]bool{}
	for _, p := range catalog.Products {
		if boxableCats[p.CategoryID] && len(p.Variants) == 0 && p.ComboSize == 0 {
			boxable[p.ID] = p.IsPlain
		}
	}
	rules, err := s.BoxRules()
	if err != nil {
		return PricingContext{}, err
	}
	pairItems := map[int64]bool{}
	largeDrinks := map[DrinkKey]bool{}
	for _, p := range catalog.Products {
		if rules.PairCategoryID != nil && p.CategoryID == *rules.PairCategoryID && len(p.Variants) == 0 && p.ComboSize == 0 {
			pairItems[p.ID] = true
		}
		for _, v := range p.Variants {
			if v.Size == PairDrinkSize {
				largeDrinks[DrinkKey{p.ID, VariantName(p.Name, v)}] = true
			}
		}
	}
	return PricingContext{Rules: rules, Boxable: boxable, PairItems: pairItems, LargeDrinks: largeDrinks}, nil
}

// ───────────────────────── 商品 ─────────────────────────

func (s *Store) Catalog() (Catalog, error) {
	categories, err := queryList(s.db,
		"SELECT id, name, color, sort_order, active, boxable FROM categories ORDER BY sort_order, id", nil,
		func(r *sql.Rows) (Category, error) {
			var c Category
			return c, r.Scan(&c.ID, &c.Name, &c.Color, &c.SortOrder, &c.Active, &c.Boxable)
		})
	if err != nil {
		return Catalog{}, err
	}
	products, err := queryList(s.db,
		`SELECT id, category_id, name, price, color, sort_order, active, combo_size, combo_category_ids,
		        is_plain, group_name, variants_json, short_name
		 FROM products ORDER BY sort_order, id`, nil,
		func(r *sql.Rows) (Product, error) {
			var p Product
			var color sql.NullString
			var ids, variants string
			if err := r.Scan(&p.ID, &p.CategoryID, &p.Name, &p.Price, &color, &p.SortOrder, &p.Active,
				&p.ComboSize, &ids, &p.IsPlain, &p.Group, &variants, &p.ShortName); err != nil {
				return p, err
			}
			if color.Valid {
				p.Color = &color.String
			}
			if json.Unmarshal([]byte(ids), &p.ComboCategoryIDs) != nil {
				p.ComboCategoryIDs = nil
			}
			if json.Unmarshal([]byte(variants), &p.Variants) != nil {
				p.Variants = nil
			}
			p.NameLocked = IsLockedName(p.Name)
			return p, nil
		})
	if err != nil {
		return Catalog{}, err
	}
	return Catalog{Categories: categories, Products: products}, nil
}

func (s *Store) SaveCategory(c CategoryInput) (Category, error) {
	name := strings.TrimSpace(c.Name)
	if name == "" {
		return Category{}, invalid("請輸入分類名稱")
	}
	color, err := normalizeColor(c.Color)
	if err != nil {
		return Category{}, err
	}
	var id int64
	if c.ID != nil {
		id = *c.ID
		res, err := s.db.Exec("UPDATE categories SET name=?2, color=?3, sort_order=?4, active=?5, boxable=?6 WHERE id=?1",
			id, name, color, c.SortOrder, c.Active, c.Boxable)
		if err != nil {
			return Category{}, dbErr(err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return Category{}, notFound("此分類")
		}
	} else {
		res, err := s.db.Exec("INSERT INTO categories(name, color, sort_order, active, boxable) VALUES (?1, ?2, ?3, ?4, ?5)",
			name, color, c.SortOrder, c.Active, c.Boxable)
		if err != nil {
			return Category{}, dbErr(err)
		}
		id, _ = res.LastInsertId()
	}
	catalog, err := s.Catalog()
	if err != nil {
		return Category{}, err
	}
	for _, x := range catalog.Categories {
		if x.ID == id {
			return x, nil
		}
	}
	return Category{}, notFound("此分類")
}

func (s *Store) SaveProduct(p ProductInput) (Product, error) {
	name := strings.TrimSpace(p.Name)
	if name == "" {
		return Product{}, invalid("請輸入商品名稱")
	}
	if p.ID != nil {
		var old string
		err := s.db.QueryRow("SELECT name FROM products WHERE id = ?", *p.ID).Scan(&old)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return Product{}, dbErr(err)
		}
		if err == nil && IsLockedName(old) && old != name {
			return Product{}, invalid("「%s」是門市原有的商品，品名不能修改", old)
		}
	}
	if p.Price < 0 || p.Price > MaxPrice {
		return Product{}, invalid("售價需介於 0 到 1,000,000 元")
	}
	var catExists bool
	if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?)", p.CategoryID).Scan(&catExists); err != nil {
		return Product{}, dbErr(err)
	}
	if !catExists {
		return Product{}, invalid("請選擇商品所屬分類")
	}
	if p.ComboSize < 0 || p.ComboSize > MaxQty {
		return Product{}, invalid("組合件數不正確")
	}
	if p.ComboSize > 0 && len(p.ComboCategoryIDs) == 0 {
		return Product{}, invalid("組合商品需至少選擇一個可挑選的分類")
	}
	var color *string
	if p.Color != nil && strings.TrimSpace(*p.Color) != "" {
		c, err := normalizeColor(*p.Color)
		if err != nil {
			return Product{}, err
		}
		color = &c
	}
	comboIDs := "[]"
	if p.ComboSize > 0 {
		j, err := toJSON(p.ComboCategoryIDs)
		if err != nil {
			return Product{}, err
		}
		comboIDs = j
	}
	group := strings.TrimSpace(p.Group)
	if utf8.RuneCountInString(group) > 20 {
		return Product{}, invalid("小標題最多 20 個字")
	}
	shortName := strings.TrimSpace(p.ShortName)
	if utf8.RuneCountInString(shortName) > 6 {
		return Product{}, invalid("簡稱最多 6 個字")
	}
	variants := []Variant{}
	for _, v := range p.Variants {
		temp, size := strings.TrimSpace(v.Temp), strings.TrimSpace(v.Size)
		if utf8.RuneCountInString(temp) > 10 || utf8.RuneCountInString(size) > 10 {
			return Product{}, invalid("規格名稱太長")
		}
		if v.Price < 0 || v.Price > MaxPrice {
			return Product{}, invalid("規格售價不正確")
		}
		for _, x := range variants {
			if x.Temp == temp && x.Size == size {
				return Product{}, invalid("規格「%s%s」重複", temp, size)
			}
		}
		variants = append(variants, Variant{Temp: temp, Size: size, Price: v.Price})
	}
	// 有規格時，商品售價顯示最低的規格價
	price := p.Price
	for i, v := range variants {
		if i == 0 || v.Price < price {
			price = v.Price
		}
	}
	variantsJSON, err := toJSON(variants)
	if err != nil {
		return Product{}, err
	}
	var id int64
	if p.ID != nil {
		id = *p.ID
		res, err := s.db.Exec(`UPDATE products SET category_id=?2, name=?3, price=?4, color=?5, sort_order=?6,
			 active=?7, combo_size=?8, combo_category_ids=?9, group_name=?10,
			 variants_json=?11, short_name=?12 WHERE id=?1`,
			id, p.CategoryID, name, price, color, p.SortOrder, p.Active, p.ComboSize, comboIDs, group, variantsJSON, shortName)
		if err != nil {
			return Product{}, dbErr(err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return Product{}, notFound("此商品")
		}
	} else {
		res, err := s.db.Exec(`INSERT INTO products(category_id, name, price, color, sort_order, active, combo_size,
				combo_category_ids, is_plain, group_name, variants_json, short_name)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
			p.CategoryID, name, price, color, p.SortOrder, p.Active, p.ComboSize, comboIDs, p.IsPlain, group, variantsJSON, shortName)
		if err != nil {
			return Product{}, dbErr(err)
		}
		id, _ = res.LastInsertId()
	}
	catalog, err := s.Catalog()
	if err != nil {
		return Product{}, err
	}
	for _, x := range catalog.Products {
		if x.ID == id {
			return x, nil
		}
	}
	return Product{}, notFound("此商品")
}

// ───────────────────────── 交易 ─────────────────────────

// Checkout 結帳：計算金額、編定交易序號並寫入資料庫。
func (s *Store) Checkout(draft OrderDraft, now time.Time) (Transaction, error) {
	ctx, err := s.PricingContext()
	if err != nil {
		return Transaction{}, err
	}
	c, err := Compute(draft, ctx)
	if err != nil {
		return Transaction{}, err
	}
	settings, err := s.Settings()
	if err != nil {
		return Transaction{}, err
	}
	businessDate := now.Format(dateFmt)
	nowS := now.Format(timeFmt)
	packingJSON, err := toJSON(c.Packing)
	if err != nil {
		return Transaction{}, err
	}
	boxesJSON, err := toJSON(c.Boxes)
	if err != nil {
		return Transaction{}, err
	}
	paymentsJSON, err := toJSON(c.Payments)
	if err != nil {
		return Transaction{}, err
	}

	var id int64
	err = s.inTx(func(tx *sql.Tx) error {
		var seq int64
		if err := tx.QueryRow("SELECT COALESCE(MAX(seq), 0) + 1 FROM transactions WHERE business_date = ?", businessDate).Scan(&seq); err != nil {
			return err
		}
		txnNo := fmt.Sprintf("%s-%04d", now.Format("20060102"), seq)
		res, err := tx.Exec(`INSERT INTO transactions(txn_no, business_date, seq, created_at, updated_at, status,
				channel, payment, ref_no, note, cashier, pos_no,
				subtotal, line_discount, order_discount, discount_total, total, item_qty,
				box_discount, packing_json, boxes_json, payments_json, pair_discount)
			 VALUES (?1, ?2, ?3, ?4, ?4, 'completed', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
				?17, ?18, ?19, ?20, ?21)`,
			txnNo, businessDate, seq, nowS,
			strings.TrimSpace(draft.Channel), c.Payment,
			strings.TrimSpace(draft.RefNo), strings.TrimSpace(draft.Note),
			settings.Cashier, settings.PosNo,
			c.Subtotal, c.LineDiscount, c.OrderDiscount, c.DiscountTotal, c.Total, c.ItemQty,
			c.BoxDiscount, packingJSON, boxesJSON, paymentsJSON, c.PairDiscount)
		if err != nil {
			return err
		}
		if id, err = res.LastInsertId(); err != nil {
			return err
		}
		if err := insertLines(tx, id, c); err != nil {
			return err
		}
		return insertAudit(tx, id, "create", "", nowS, settings.Cashier, nil)
	})
	if err != nil {
		return Transaction{}, err
	}
	return s.GetTransaction(id)
}

func (s *Store) GetTransaction(id int64) (Transaction, error) {
	txns, err := queryList(s.db, "SELECT "+txnCols+" FROM transactions WHERE id = ?", []any{id}, scanTxn)
	if err != nil {
		return Transaction{}, err
	}
	if len(txns) == 0 {
		return Transaction{}, notFound("這筆交易")
	}
	t := txns[0]
	if t.Lines, err = s.linesOf(id); err != nil {
		return Transaction{}, err
	}
	return t, nil
}

// ListTransactions 列出某營業日的交易（新的在前）。
func (s *Store) ListTransactions(businessDate string, includeVoided bool) ([]Transaction, error) {
	return s.ListTransactionsBetween(businessDate, businessDate, includeVoided)
}

// ListTransactionsBetween 列出一段期間（含起訖日）的交易，新的在前。最多查詢 MaxRangeDays 天。
func (s *Store) ListTransactionsBetween(from, to string, includeVoided bool) ([]Transaction, error) {
	if err := checkRange(from, to); err != nil {
		return nil, err
	}
	status := "AND status = 'completed'"
	if includeVoided {
		status = ""
	}
	txns, err := queryList(s.db, "SELECT "+txnCols+" FROM transactions WHERE business_date BETWEEN ?1 AND ?2 "+status+
		" ORDER BY business_date DESC, seq DESC", []any{from, to}, scanTxn)
	if err != nil {
		return nil, err
	}
	// 一次讀出整段期間的明細，避免每筆交易各查一次
	lines, err := s.linesBetween(from, to)
	if err != nil {
		return nil, err
	}
	for i := range txns {
		txns[i].Lines = lines[txns[i].ID]
	}
	return txns, nil
}

// QueryTransactions 交易紀錄的分頁查詢：篩選與搜尋都在資料庫中完成，只回傳一頁的交易，
// 避免長區間（例如一整年）把所有明細一次傳到畫面。
func (s *Store) QueryTransactions(q TxnQuery) (TxnPage, error) {
	if err := checkRange(q.From, q.To); err != nil {
		return TxnPage{}, err
	}
	limit := min(max(q.Limit, 1), 500)
	offset := max(q.Offset, 0)

	// 條件一律用參數傳入（不把使用者輸入拼進 SQL）
	wh := []string{"t.business_date BETWEEN ? AND ?"}
	args := []any{q.From, q.To}
	if !q.IncludeVoided {
		wh = append(wh, "t.status = 'completed'")
	}
	list := func(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }
	if len(q.Payments) > 0 {
		wh = append(wh, `EXISTS (SELECT 1 FROM json_each(t.payments_json) p
			WHERE json_extract(p.value, '$.method') IN (`+list(len(q.Payments))+"))")
		for _, x := range q.Payments {
			args = append(args, x)
		}
	}
	if len(q.Channels) > 0 {
		wh = append(wh, "t.channel IN ("+list(len(q.Channels))+")")
		for _, x := range q.Channels {
			args = append(args, x)
		}
	}
	products := list(len(q.Products))
	ids := make([]any, len(q.Products))
	for i, x := range q.Products {
		ids[i] = x
	}
	if len(q.Products) > 0 {
		wh = append(wh, `EXISTS (SELECT 1 FROM transaction_lines l WHERE l.txn_id = t.id AND (l.product_id IN (`+products+`)
			   OR EXISTS (SELECT 1 FROM json_each(l.components_json) j
			              WHERE json_extract(j.value, '$.productId') IN (`+products+`))))`)
		args = append(args, ids...)
		args = append(args, ids...)
	}
	if search := strings.ToLower(strings.TrimSpace(q.Search)); search != "" {
		wh = append(wh, `(instr(lower(t.txn_no), ?) > 0 OR instr(lower(t.ref_no), ?) > 0 OR instr(lower(t.note), ?) > 0
			  OR EXISTS (SELECT 1 FROM transaction_lines l WHERE l.txn_id = t.id AND instr(lower(l.name), ?) > 0))`)
		args = append(args, search, search, search, search)
	}
	where := strings.Join(wh, " AND ")
	with := func(extra ...any) []any { return append(slices.Clone(args), extra...) }

	page := TxnPage{Offset: offset, Limit: limit}
	if err := s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(CASE WHEN t.status = 'completed' THEN t.total END), 0)
		 FROM transactions t WHERE `+where, args...).Scan(&page.TotalCount, &page.Amount); err != nil {
		return TxnPage{}, dbErr(err)
	}

	if len(q.Products) > 0 {
		var direct, inCombo int64
		if err := s.db.QueryRow(`SELECT COALESCE(SUM(l.qty), 0) FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id
			 WHERE `+where+` AND t.status = 'completed' AND l.product_id IN (`+products+`)`, with(ids...)...).Scan(&direct); err != nil {
			return TxnPage{}, dbErr(err)
		}
		if err := s.db.QueryRow(`SELECT COALESCE(SUM(json_extract(j.value, '$.qty') * l.qty), 0)
			 FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id, json_each(l.components_json) j
			 WHERE `+where+` AND t.status = 'completed' AND json_extract(j.value, '$.productId') IN (`+products+`)`,
			with(ids...)...).Scan(&inCombo); err != nil {
			return TxnPage{}, dbErr(err)
		}
		page.HitQty = direct + inCombo
	}

	items, err := queryList(s.db, "SELECT "+txnCols+" FROM transactions t WHERE "+where+
		" ORDER BY t.business_date DESC, t.seq DESC LIMIT ? OFFSET ?", with(limit, offset), scanTxn)
	if err != nil {
		return TxnPage{}, err
	}
	for i := range items {
		if items[i].Lines, err = s.linesOf(items[i].ID); err != nil {
			return TxnPage{}, err
		}
	}
	page.Items = items

	if q.WithFacets {
		f, err := s.txnFacets(q.From, q.To)
		if err != nil {
			return TxnPage{}, err
		}
		page.Facets = &f
	}
	return page, nil
}

// txnFacets 查詢期間各品項售出數量、各付款／銷售方式筆數（不含已刪除的交易）。
func (s *Store) txnFacets(from, to string) (TxnFacets, error) {
	products := map[int64]*FacetItem{}
	scanItem := func(r *sql.Rows) (FacetItem, error) {
		var f FacetItem
		return f, r.Scan(&f.ProductID, &f.Name, &f.Qty)
	}
	direct, err := queryList(s.db, `SELECT l.product_id, MAX(l.name), SUM(CASE WHEN t.status = 'completed' THEN l.qty ELSE 0 END)
		 FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id
		 WHERE t.business_date BETWEEN ?1 AND ?2 GROUP BY l.product_id`, []any{from, to}, scanItem)
	if err != nil {
		return TxnFacets{}, err
	}
	inCombo, err := queryList(s.db, `SELECT json_extract(j.value, '$.productId'), MAX(json_extract(j.value, '$.name')),
		        SUM(CASE WHEN t.status = 'completed' THEN json_extract(j.value, '$.qty') * l.qty ELSE 0 END)
		 FROM transaction_lines l JOIN transactions t ON t.id = l.txn_id, json_each(l.components_json) j
		 WHERE t.business_date BETWEEN ?1 AND ?2 GROUP BY 1`, []any{from, to}, scanItem)
	if err != nil {
		return TxnFacets{}, err
	}
	for _, f := range append(direct, inCombo...) {
		if p, ok := products[f.ProductID]; ok {
			p.Qty += f.Qty
		} else {
			f := f
			products[f.ProductID] = &f
		}
	}
	items := make([]FacetItem, 0, len(products))
	for _, p := range products {
		items = append(items, *p)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ProductID < items[j].ProductID })

	countBy := func(col string) ([]FacetCount, error) {
		return queryList(s.db, "SELECT "+col+", COUNT(*) FROM transactions WHERE business_date BETWEEN ?1 AND ?2 AND status = 'completed' GROUP BY "+col+" ORDER BY "+col,
			[]any{from, to}, func(r *sql.Rows) (FacetCount, error) {
				var f FacetCount
				return f, r.Scan(&f.Code, &f.Count)
			})
	}
	// 付款方式：一筆交易用了幾種就各算一次
	payments, err := queryList(s.db, `SELECT json_extract(p.value, '$.method') AS m, COUNT(DISTINCT t.id)
		 FROM transactions t, json_each(t.payments_json) p
		 WHERE t.business_date BETWEEN ?1 AND ?2 AND t.status = 'completed' GROUP BY m ORDER BY m`,
		[]any{from, to}, func(r *sql.Rows) (FacetCount, error) {
			var f FacetCount
			return f, r.Scan(&f.Code, &f.Count)
		})
	if err != nil {
		return TxnFacets{}, err
	}
	channels, err := countBy("channel")
	if err != nil {
		return TxnFacets{}, err
	}
	return TxnFacets{Products: items, Payments: payments, Channels: channels}, nil
}

// UpdateTransaction 修改已記錄的交易內容。序號、建立時間不變，修改次數 +1。
func (s *Store) UpdateTransaction(id int64, draft OrderDraft, reason string, now time.Time) (Transaction, error) {
	reason, err := requireReason(reason)
	if err != nil {
		return Transaction{}, err
	}
	before, err := s.GetTransaction(id)
	if err != nil {
		return Transaction{}, err
	}
	if before.Status == StatusVoided {
		return Transaction{}, invalid("已刪除的交易不能修改，請先還原")
	}
	ctx, err := s.PricingContext()
	if err != nil {
		return Transaction{}, err
	}
	c, err := Compute(draft, ctx)
	if err != nil {
		return Transaction{}, err
	}
	settings, err := s.Settings()
	if err != nil {
		return Transaction{}, err
	}
	nowS := now.Format(timeFmt)
	packingJSON, err := toJSON(c.Packing)
	if err != nil {
		return Transaction{}, err
	}
	boxesJSON, err := toJSON(c.Boxes)
	if err != nil {
		return Transaction{}, err
	}
	paymentsJSON, err := toJSON(c.Payments)
	if err != nil {
		return Transaction{}, err
	}
	err = s.inTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE transactions SET updated_at=?2, channel=?3, payment=?4, ref_no=?5, note=?6,
				subtotal=?7, line_discount=?8, order_discount=?9, discount_total=?10, total=?11,
				item_qty=?12, box_discount=?13, packing_json=?14, boxes_json=?15, payments_json=?16,
				pair_discount=?17, edit_count = edit_count + 1
			 WHERE id = ?1`,
			id, nowS,
			strings.TrimSpace(draft.Channel), c.Payment,
			strings.TrimSpace(draft.RefNo), strings.TrimSpace(draft.Note),
			c.Subtotal, c.LineDiscount, c.OrderDiscount, c.DiscountTotal, c.Total,
			c.ItemQty, c.BoxDiscount, packingJSON, boxesJSON, paymentsJSON, c.PairDiscount); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM transaction_lines WHERE txn_id = ?", id); err != nil {
			return err
		}
		if err := insertLines(tx, id, c); err != nil {
			return err
		}
		return insertAudit(tx, id, "update", reason, nowS, settings.Cashier, &before)
	})
	if err != nil {
		return Transaction{}, err
	}
	return s.GetTransaction(id)
}

// VoidTransaction 刪除交易（軟刪除，保留紀錄）。
func (s *Store) VoidTransaction(id int64, reason string, now time.Time) (Transaction, error) {
	reason, err := requireReason(reason)
	if err != nil {
		return Transaction{}, err
	}
	before, err := s.GetTransaction(id)
	if err != nil {
		return Transaction{}, err
	}
	if before.Status == StatusVoided {
		return Transaction{}, invalid("這筆交易已經刪除了")
	}
	return s.setStatus(id, StatusVoided, reason, "void", now, &before)
}

// RestoreTransaction 還原已刪除的交易。
func (s *Store) RestoreTransaction(id int64, now time.Time) (Transaction, error) {
	before, err := s.GetTransaction(id)
	if err != nil {
		return Transaction{}, err
	}
	if before.Status != StatusVoided {
		return Transaction{}, invalid("這筆交易沒有被刪除")
	}
	return s.setStatus(id, StatusCompleted, "", "restore", now, &before)
}

func (s *Store) setStatus(id int64, status TxnStatus, reason, action string, now time.Time, before *Transaction) (Transaction, error) {
	settings, err := s.Settings()
	if err != nil {
		return Transaction{}, err
	}
	nowS := now.Format(timeFmt)
	err = s.inTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE transactions SET status=?2, void_reason=?3, updated_at=?4 WHERE id=?1",
			id, string(status), reason, nowS); err != nil {
			return err
		}
		return insertAudit(tx, id, action, reason, nowS, settings.Cashier, before)
	})
	if err != nil {
		return Transaction{}, err
	}
	return s.GetTransaction(id)
}

func (s *Store) AuditLog(txnID int64) ([]AuditEntry, error) {
	type row struct {
		e      AuditEntry
		before sql.NullString
	}
	rows, err := queryList(s.db, `SELECT id, txn_id, action, reason, at, cashier, before_json
		 FROM transaction_audit WHERE txn_id = ? ORDER BY id`, []any{txnID}, func(r *sql.Rows) (row, error) {
		var x row
		return x, r.Scan(&x.e.ID, &x.e.TxnID, &x.e.Action, &x.e.Reason, &x.e.At, &x.e.Cashier, &x.before)
	})
	if err != nil {
		return nil, err
	}
	out := make([]AuditEntry, 0, len(rows))
	for _, x := range rows {
		if x.before.Valid {
			var t Transaction
			if err := json.Unmarshal([]byte(x.before.String), &t); err != nil {
				return nil, jsonErr(err)
			}
			x.e.Before = &t
		}
		out = append(out, x.e)
	}
	return out, nil
}

// DailySummary 日報表：只計入未刪除的交易。
func (s *Store) DailySummary(businessDate string) (DailySummary, error) {
	return s.SummaryBetween(businessDate, businessDate)
}

// SummaryBetween 期間報表（含起訖日）：只計入未刪除的交易；另附逐日的筆數與金額。
func (s *Store) SummaryBetween(from, to string) (DailySummary, error) {
	all, err := s.ListTransactionsBetween(from, to, true)
	if err != nil {
		return DailySummary{}, err
	}
	rules, err := s.BoxRules()
	if err != nil {
		return DailySummary{}, err
	}
	return summarize(from, to, all, rules), nil
}

// summarize 由期間內的全部交易（含已刪除）整理出報表。
func summarize(from, to string, all []Transaction, rules BoxRules) DailySummary {
	sum := DailySummary{BusinessDate: from, EndDate: to}
	type productKey struct {
		id   int64
		name string
	}
	// 盒型依大到小、綜合在前；規則中的盒型都先列出（沒賣也是 0）
	type boxKey struct {
		negSize   int64
		kindOrder int
	}
	kindOrder := func(k string) int {
		switch k {
		case "mixed":
			return 0
		case "plain":
			return 1
		}
		return 2
	}
	type checkoutKey struct{ payment, channel string }
	days := map[string]*SummaryBucket{}
	channels := map[string]*SummaryBucket{}
	payments := map[string]*SummaryBucket{}
	products := map[productKey]*ProductSales{}
	checkouts := map[checkoutKey]*CheckoutBucket{}
	hours := map[int64]*HourBucket{}
	boxUsage := map[boxKey]*BoxSales{}
	boxEntry := func(size int64, kind string) *BoxSales {
		k := boxKey{-size, kindOrder(kind)}
		u, ok := boxUsage[k]
		if !ok {
			u = &BoxSales{Key: fmt.Sprintf("%d-%s", size, kind), Size: size, Kind: kind}
			boxUsage[k] = u
		}
		return u
	}
	for _, b := range rules.Boxes {
		boxEntry(b.Size, "mixed")
		boxEntry(b.Size, "plain")
	}
	bucket := func(m map[string]*SummaryBucket, key string) *SummaryBucket {
		b, ok := m[key]
		if !ok {
			b = &SummaryBucket{Key: key}
			m[key] = b
		}
		return b
	}

	for _, t := range all {
		if t.Status == StatusVoided {
			sum.VoidedCount++
			continue
		}
		sum.TxnCount++
		day := bucket(days, t.BusinessDate)
		day.Count++
		day.Amount += t.Total
		sum.ItemQty += t.ItemQty
		sum.Subtotal += t.Subtotal
		sum.DiscountTotal += t.DiscountTotal
		sum.BoxDiscount += t.BoxDiscount
		sum.PairDiscount += t.PairDiscount
		sum.Total += t.Total
		for _, b := range t.Boxes {
			u := boxEntry(b.Size, b.Kind)
			u.Count++
			u.Amount += b.Price
			u.Discount += b.Discount
		}
		// 結帳方式與付款方式：一筆用多種付款時，金額依各方式拆開，筆數各算一次；
		// 外送平台再依平台分開
		for _, part := range t.PaymentParts() {
			channel := ""
			if part.Method == PlatformPayment {
				channel = t.Channel
			}
			k := checkoutKey{part.Method, channel}
			c, ok := checkouts[k]
			if !ok {
				c = &CheckoutBucket{Payment: part.Method, Channel: channel}
				checkouts[k] = c
			}
			c.Count++
			c.Amount += part.Amount
			b := bucket(payments, part.Method)
			b.Count++
			b.Amount += part.Amount
		}
		// 時段帳：created_at 為「YYYY-MM-DD HH:MM:SS」
		if len(t.CreatedAt) >= 13 {
			if hour, err := strconv.ParseInt(t.CreatedAt[11:13], 10, 64); err == nil {
				h, ok := hours[hour]
				if !ok {
					h = &HourBucket{Hour: hour}
					hours[hour] = h
				}
				h.Count++
				h.ItemQty += t.ItemQty
				h.Amount += t.Total
			}
		}
		ch := bucket(channels, t.Channel)
		ch.Count++
		ch.Amount += t.Total
		for _, l := range t.Lines {
			k := productKey{l.ProductID, l.Name}
			p, ok := products[k]
			if !ok {
				p = &ProductSales{ProductID: l.ProductID, Name: l.Name}
				products[k] = p
			}
			p.Qty += l.Qty
			p.Amount += l.LineTotal
			if l.IsComp {
				p.CompQty += l.Qty
				sum.CompQty += l.Qty
			}
		}
	}
	sum.ByDate = sortedBuckets(days)
	sum.ByChannel = sortedBuckets(channels)
	sum.ByPayment = sortedBuckets(payments)

	keys := make([]productKey, 0, len(products))
	for k := range products {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].id != keys[j].id {
			return keys[i].id < keys[j].id
		}
		return keys[i].name < keys[j].name
	})
	sum.Products = make([]ProductSales, 0, len(keys))
	for _, k := range keys {
		sum.Products = append(sum.Products, *products[k])
	}
	sort.SliceStable(sum.Products, func(i, j int) bool {
		a, b := sum.Products[i], sum.Products[j]
		if a.Qty != b.Qty {
			return a.Qty > b.Qty
		}
		return a.Amount > b.Amount
	})

	boxKeys := make([]boxKey, 0, len(boxUsage))
	for k := range boxUsage {
		boxKeys = append(boxKeys, k)
	}
	sort.Slice(boxKeys, func(i, j int) bool {
		if boxKeys[i].negSize != boxKeys[j].negSize {
			return boxKeys[i].negSize < boxKeys[j].negSize
		}
		return boxKeys[i].kindOrder < boxKeys[j].kindOrder
	})
	sum.BoxUsage = make([]BoxSales, 0, len(boxKeys))
	for _, k := range boxKeys {
		sum.BoxUsage = append(sum.BoxUsage, *boxUsage[k])
	}

	ckKeys := make([]checkoutKey, 0, len(checkouts))
	for k := range checkouts {
		ckKeys = append(ckKeys, k)
	}
	sort.Slice(ckKeys, func(i, j int) bool {
		if ckKeys[i].payment != ckKeys[j].payment {
			return ckKeys[i].payment < ckKeys[j].payment
		}
		return ckKeys[i].channel < ckKeys[j].channel
	})
	sum.ByCheckout = make([]CheckoutBucket, 0, len(ckKeys))
	for _, k := range ckKeys {
		sum.ByCheckout = append(sum.ByCheckout, *checkouts[k])
	}

	hourKeys := make([]int64, 0, len(hours))
	for h := range hours {
		hourKeys = append(hourKeys, h)
	}
	slices.Sort(hourKeys)
	sum.ByHour = make([]HourBucket, 0, len(hourKeys))
	for _, h := range hourKeys {
		sum.ByHour = append(sum.ByHour, *hours[h])
	}
	return sum
}

func sortedBuckets(m map[string]*SummaryBucket) []SummaryBucket {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]SummaryBucket, 0, len(keys))
	for _, k := range keys {
		out = append(out, *m[k])
	}
	return out
}

func (s *Store) linesOf(txnID int64) ([]TxnLine, error) {
	rows, err := queryList(s.db, "SELECT txn_id, "+lineCols+" FROM transaction_lines WHERE txn_id = ? ORDER BY line_no",
		[]any{txnID}, scanLine)
	if err != nil {
		return nil, err
	}
	out := make([]TxnLine, len(rows))
	for i, r := range rows {
		out[i] = r.line
	}
	return out, nil
}

// linesBetween 一段期間內所有交易的明細，依交易編號分組。
func (s *Store) linesBetween(from, to string) (map[int64][]TxnLine, error) {
	rows, err := queryList(s.db, "SELECT txn_id, "+lineCols+` FROM transaction_lines
		 WHERE txn_id IN (SELECT id FROM transactions WHERE business_date BETWEEN ?1 AND ?2)
		 ORDER BY txn_id, line_no`, []any{from, to}, scanLine)
	if err != nil {
		return nil, err
	}
	out := map[int64][]TxnLine{}
	for _, r := range rows {
		out[r.txnID] = append(out[r.txnID], r.line)
	}
	return out, nil
}

// MaxRangeDays 查詢區間最多幾天（含起訖日）。
const MaxRangeDays = 366

// parseDate 營業日以字串比較，必須是補零的 YYYY-MM-DD（例如 2026-12-01，不接受 2026-12-1）。
func parseDate(d string) (time.Time, error) {
	t, err := time.Parse(dateFmt, d)
	if err != nil || t.Format(dateFmt) != d {
		return time.Time{}, invalid("日期格式不正確：%s", d)
	}
	return t, nil
}

// checkRange 檢查查詢區間：日期格式 YYYY-MM-DD、開始不晚於結束、最多 MaxRangeDays 天。
func checkRange(from, to string) error {
	a, err := parseDate(from)
	if err != nil {
		return err
	}
	b, err := parseDate(to)
	if err != nil {
		return err
	}
	if a.After(b) {
		return invalid("開始日期不可晚於結束日期")
	}
	if daysBetween(a, b)+1 > MaxRangeDays {
		return invalid("查詢區間最多 %d 天", MaxRangeDays)
	}
	return nil
}

func daysBetween(a, b time.Time) int {
	return int(b.Sub(a).Hours() / 24)
}

const lineCols = `product_id, name, unit_price, qty, discount, is_comp, combo_size,
    components_json, gross, line_total`

type lineRow struct {
	txnID int64
	line  TxnLine
}

// scanLine 明細列（第 0 欄為交易編號，其餘依 lineCols）。
func scanLine(r *sql.Rows) (lineRow, error) {
	var x lineRow
	var comps string
	l := &x.line
	if err := r.Scan(&x.txnID, &l.ProductID, &l.Name, &l.UnitPrice, &l.Qty, &l.Discount, &l.IsComp, &l.ComboSize,
		&comps, &l.Gross, &l.LineTotal); err != nil {
		return x, err
	}
	if err := json.Unmarshal([]byte(comps), &l.Components); err != nil {
		return x, jsonErr(err)
	}
	return x, nil
}

const txnCols = `id, txn_no, business_date, created_at, updated_at, status, channel, payment,
    ref_no, note, cashier, pos_no, subtotal, line_discount, order_discount, discount_total, total,
    item_qty, void_reason, edit_count, box_discount, packing_json, boxes_json, payments_json,
    pair_discount`

func scanTxn(r *sql.Rows) (Transaction, error) {
	var t Transaction
	var status, packing, boxes, payments string
	if err := r.Scan(&t.ID, &t.TxnNo, &t.BusinessDate, &t.CreatedAt, &t.UpdatedAt, &status, &t.Channel, &t.Payment,
		&t.RefNo, &t.Note, &t.Cashier, &t.PosNo, &t.Subtotal, &t.LineDiscount, &t.OrderDiscount, &t.DiscountTotal, &t.Total,
		&t.ItemQty, &t.VoidReason, &t.EditCount, &t.BoxDiscount, &packing, &boxes, &payments,
		&t.PairDiscount); err != nil {
		return t, err
	}
	t.Status = parseStatus(status)
	if json.Unmarshal([]byte(packing), &t.Packing) != nil {
		t.Packing = Packing{}
	}
	if json.Unmarshal([]byte(boxes), &t.Boxes) != nil {
		t.Boxes = nil
	}
	if json.Unmarshal([]byte(payments), &t.Payments) != nil {
		t.Payments = nil
	}
	return t, nil
}

func insertLines(tx *sql.Tx, txnID int64, c Computed) error {
	stmt, err := tx.Prepare(`INSERT INTO transaction_lines(txn_id, line_no, product_id, name, unit_price, qty, discount,
			is_comp, combo_size, components_json, gross, line_total)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for i, l := range c.Lines {
		comps, err := toJSON(l.Components)
		if err != nil {
			return err
		}
		if _, err := stmt.Exec(txnID, i+1, l.ProductID, l.Name, l.UnitPrice, l.Qty, l.Discount,
			l.IsComp, l.ComboSize, comps, l.Gross, l.LineTotal); err != nil {
			return err
		}
	}
	return nil
}

func insertAudit(tx *sql.Tx, txnID int64, action, reason, at, cashier string, before *Transaction) error {
	var beforeJSON *string
	if before != nil {
		j, err := toJSON(before)
		if err != nil {
			return err
		}
		beforeJSON = &j
	}
	_, err := tx.Exec(`INSERT INTO transaction_audit(txn_id, action, reason, at, cashier, before_json)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, txnID, action, reason, at, cashier, beforeJSON)
	return err
}

func requireReason(reason string) (string, error) {
	r := strings.TrimSpace(reason)
	if r == "" {
		return "", invalid("請選擇或輸入原因")
	}
	return r, nil
}

func normalizeColor(c string) (string, error) {
	c = strings.TrimSpace(c)
	ok := len(c) == 7 && c[0] == '#'
	if ok {
		for _, ch := range c[1:] {
			if !unicode.Is(unicode.ASCII_Hex_Digit, ch) {
				ok = false
				break
			}
		}
	}
	if !ok {
		return "", invalid("顏色格式不正確")
	}
	return strings.ToLower(c), nil
}
