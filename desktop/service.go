// Package desktop 桌面殼：把 core 的功能包成畫面可呼叫的指令。
//
// 畫面端（ui/js/api.js）一律以「指令名稱 + 參數」呼叫 Service.Invoke，
// 指令名稱與參數和舊版 Tauri 相同，畫面不需要知道後端用什麼語言寫成。
package desktop

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/healer20021108/pos-system/core"
)

// SaveDialog 開啟存檔視窗；使用者取消時回傳空字串。
type SaveDialog func(title, defaultDir, defaultName string) (string, error)

type Service struct {
	mu      sync.Mutex
	store   *core.Store
	dataDir string
	dialog  SaveDialog
	now     func() time.Time

	// 使用者在存檔視窗選好的匯出位置（只在後端保存，畫面無法指定任意路徑）
	exportMu   sync.Mutex
	exportPath string
}

// New 開啟資料位置下的資料庫，並在每天第一次開啟時備份。
func New(dataDir string, dialog SaveDialog) (*Service, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	store, err := core.Open(filepath.Join(dataDir, "pos.sqlite3"))
	if err != nil {
		return nil, err
	}
	s := &Service{store: store, dataDir: dataDir, dialog: dialog, now: time.Now}
	if err := dailyBackup(store, dataDir, s.now()); err != nil {
		fmt.Fprintln(os.Stderr, "備份失敗：", err)
	}
	return s, nil
}

func (s *Service) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.store.Close()
}

func withStore[T any](s *Service, f func(*core.Store) (T, error)) (T, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return f(s.store)
}

type bootstrap struct {
	Settings core.Settings `json:"settings"`
	Catalog  core.Catalog  `json:"catalog"`
	BoxRules core.BoxRules `json:"boxRules"`
	Today    string        `json:"today"`
	DataDir  string        `json:"dataDir"`
}

// args 各指令的參數（欄位名稱與畫面端相同）。
type args struct {
	Settings      core.Settings     `json:"settings"`
	Rules         core.BoxRules     `json:"rules"`
	Input         json.RawMessage   `json:"input"` // 分類或商品，依指令解析
	Draft         core.OrderDraft   `json:"draft"`
	Date          string            `json:"date"`
	From          string            `json:"from"`
	To            string            `json:"to"`
	IncludeVoided bool              `json:"includeVoided"`
	Query         core.TxnQuery     `json:"query"`
	ID            int64             `json:"id"`
	Reason        string            `json:"reason"`
	Labels        core.ExportLabels `json:"labels"`
}

// Invoke 執行畫面送來的指令，回傳 JSON 結果；錯誤訊息直接顯示給門市人員。
func (s *Service) Invoke(cmd string, raw json.RawMessage) (json.RawMessage, error) {
	var a args
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, fmt.Errorf("資料格式錯誤：%v", err)
		}
	}
	result, err := s.dispatch(cmd, &a)
	if err != nil {
		return nil, err
	}
	out, err := core.MarshalJSON(result)
	if err != nil {
		return nil, fmt.Errorf("資料格式錯誤：%v", err)
	}
	return out, nil
}

func (s *Service) dispatch(cmd string, a *args) (any, error) {
	switch cmd {
	case "bootstrap":
		return withStore(s, func(st *core.Store) (any, error) {
			settings, err := st.Settings()
			if err != nil {
				return nil, err
			}
			catalog, err := st.Catalog()
			if err != nil {
				return nil, err
			}
			rules, err := st.BoxRules()
			if err != nil {
				return nil, err
			}
			return bootstrap{Settings: settings, Catalog: catalog, BoxRules: rules, Today: s.now().Format("2006-01-02"), DataDir: s.dataDir}, nil
		})
	case "save_settings":
		return withStore(s, func(st *core.Store) (any, error) { return st.SaveSettings(a.Settings) })
	case "save_box_rules":
		return withStore(s, func(st *core.Store) (any, error) { return st.SaveBoxRules(a.Rules) })
	case "save_category":
		var in core.CategoryInput
		if err := decodeInput(a.Input, &in); err != nil {
			return nil, err
		}
		return withStore(s, func(st *core.Store) (any, error) { return st.SaveCategory(in) })
	case "save_product":
		var in core.ProductInput
		if err := decodeInput(a.Input, &in); err != nil {
			return nil, err
		}
		return withStore(s, func(st *core.Store) (any, error) { return st.SaveProduct(in) })
	case "checkout":
		return withStore(s, func(st *core.Store) (any, error) { return st.Checkout(a.Draft, s.now()) })
	case "list_transactions":
		return withStore(s, func(st *core.Store) (any, error) { return st.ListTransactions(a.Date, a.IncludeVoided) })
	case "list_transactions_range":
		return withStore(s, func(st *core.Store) (any, error) {
			return st.ListTransactionsBetween(a.From, a.To, a.IncludeVoided)
		})
	case "query_transactions":
		return withStore(s, func(st *core.Store) (any, error) { return st.QueryTransactions(a.Query) })
	case "update_transaction":
		return withStore(s, func(st *core.Store) (any, error) {
			return st.UpdateTransaction(a.ID, a.Draft, a.Reason, s.now())
		})
	case "void_transaction":
		return withStore(s, func(st *core.Store) (any, error) { return st.VoidTransaction(a.ID, a.Reason, s.now()) })
	case "restore_transaction":
		return withStore(s, func(st *core.Store) (any, error) { return st.RestoreTransaction(a.ID, s.now()) })
	case "audit_log":
		return withStore(s, func(st *core.Store) (any, error) { return st.AuditLog(a.ID) })
	case "daily_summary":
		return withStore(s, func(st *core.Store) (any, error) { return st.DailySummary(a.Date) })
	case "summary_range":
		return withStore(s, func(st *core.Store) (any, error) { return st.SummaryBetween(a.From, a.To) })
	case "pick_export_path":
		return s.pickExportPath(a.From, a.To)
	case "export_report":
		return s.exportReport(a.From, a.To, a.Labels)
	default:
		return nil, fmt.Errorf("不支援的指令：%s", cmd)
	}
}

func decodeInput(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return errors.New("資料格式錯誤：缺少 input")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return fmt.Errorf("資料格式錯誤：%v", err)
	}
	return nil
}

// pickExportPath 匯出第一步：開啟存檔視窗選擇位置。回傳選好的檔名（取消時為 nil）；
// 實際路徑留在後端，第二步 exportReport 才寫檔。
func (s *Service) pickExportPath(from, to string) (*string, error) {
	name, err := withStore(s, func(st *core.Store) (string, error) {
		settings, err := st.Settings()
		return core.FileName(settings.StoreName, from, to), err
	})
	if err != nil {
		return nil, err
	}
	picked, err := s.dialog("匯出 Excel", downloadDir(), name)
	if err != nil {
		return nil, fmt.Errorf("無法使用這個存檔位置，請改選其他資料夾（%v）", err)
	}
	if picked == "" {
		return nil, nil
	}
	if !strings.EqualFold(filepath.Ext(picked), ".xlsx") {
		picked += ".xlsx"
	}
	s.exportMu.Lock()
	s.exportPath = picked
	s.exportMu.Unlock()
	return &picked, nil
}

// exportReport 匯出第二步：產生報表並寫到第一步選好的位置。資料多時需要數秒，畫面會顯示「匯出中」。
// 只在讀取資料時鎖住資料庫，產生 Excel 檔的時間不影響其他操作。
func (s *Service) exportReport(from, to string, labels core.ExportLabels) (string, error) {
	s.exportMu.Lock()
	path := s.exportPath
	s.exportPath = ""
	s.exportMu.Unlock()
	if path == "" {
		return "", errors.New("請先選擇存檔位置")
	}
	report, err := withStore(s, func(st *core.Store) (core.Report, error) {
		return core.BuildReport(st, from, to, labels, s.now())
	})
	if err != nil {
		return "", err
	}
	b, err := core.WriteXLSX(report)
	// 一整年的報表會暫時用到數百 MB，寫完就還給系統，收銀時不必一直占著
	defer debug.FreeOSMemory()
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(path, b, 0o644); err != nil {
		return "", fmt.Errorf("無法儲存檔案：%v。如果檔案正在 Excel 中開啟，請先關閉後再匯出", err)
	}
	return path, nil
}
