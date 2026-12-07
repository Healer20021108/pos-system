package desktop

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/healer20021108/pos-system/core"
)

// AppID 資料夾名稱，與舊版（Tauri）相同，升級後沿用原本的資料。
const AppID = "com.healer20021108.pos"

// keepBackups 保留的每日備份份數。
const keepBackups = 30

// DataDir 資料存放位置：
//   - Windows：%APPDATA%\com.healer20021108.pos
//   - macOS：~/Library/Application Support/com.healer20021108.pos
//   - Linux：$XDG_DATA_HOME/com.healer20021108.pos（預設 ~/.local/share/…）
func DataDir() (string, error) {
	switch runtime.GOOS {
	case "windows", "darwin":
		dir, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(dir, AppID), nil
	default:
		if dir := os.Getenv("XDG_DATA_HOME"); filepath.IsAbs(dir) {
			return filepath.Join(dir, AppID), nil
		}
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, ".local", "share", AppID), nil
	}
}

// downloadDir 匯出時預設的資料夾：「下載」，找不到時改用家目錄。
func downloadDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	if runtime.GOOS == "linux" {
		if dir := xdgDownloadDir(home); dir != "" {
			return dir
		}
	}
	if dir := filepath.Join(home, "Downloads"); isDir(dir) {
		return dir
	}
	return home
}

// xdgDownloadDir 讀取 Linux 桌面的「下載」資料夾設定（可能是中文名稱）。
func xdgDownloadDir(home string) string {
	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		config = filepath.Join(home, ".config")
	}
	f, err := os.Open(filepath.Join(config, "user-dirs.dirs"))
	if err != nil {
		return ""
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		v, ok := strings.CutPrefix(strings.TrimSpace(sc.Text()), "XDG_DOWNLOAD_DIR=")
		if !ok {
			continue
		}
		v = strings.ReplaceAll(strings.Trim(v, `"`), "$HOME", home)
		if isDir(v) {
			return v
		}
	}
	return ""
}

func isDir(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// dailyBackup 每天第一次開啟時備份資料庫，並只保留最近 keepBackups 份。
func dailyBackup(store *core.Store, dataDir string, now time.Time) error {
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	target := filepath.Join(dir, fmt.Sprintf("pos-%s.sqlite3", now.Format("20060102")))
	if _, err := os.Stat(target); os.IsNotExist(err) {
		if err := store.BackupTo(target); err != nil {
			fmt.Fprintln(os.Stderr, "備份失敗：", err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".sqlite3" {
			files = append(files, filepath.Join(dir, e.Name()))
		}
	}
	sort.Strings(files)
	if len(files) > keepBackups {
		for _, old := range files[:len(files)-keepBackups] {
			os.Remove(old)
		}
	}
	return nil
}
