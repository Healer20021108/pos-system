// POS 門市紀錄系統（桌面版）：以 Wails 開啟 ui/ 畫面，後端功能由 desktop 套件提供。
package main

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/healer20021108/pos-system/desktop"
)

//go:embed ui/index.html ui/css ui/js
var assets embed.FS

// App 是畫面唯一可呼叫的物件：window.go.main.App.Invoke(cmd, args)。
type App struct {
	svc *desktop.Service
}

// Invoke 執行畫面送來的指令（指令名稱與參數見 ui/js/api.js）。
func (a *App) Invoke(cmd string, args json.RawMessage) (json.RawMessage, error) {
	return a.svc.Invoke(cmd, args)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "無法啟動 POS 程式：", err)
		os.Exit(1)
	}
}

func run() error {
	ui, err := fs.Sub(assets, "ui")
	if err != nil {
		return err
	}
	dataDir, err := desktop.DataDir()
	if err != nil {
		return err
	}

	var ctx context.Context
	dialog := func(title, dir, name string) (string, error) {
		return runtime.SaveFileDialog(ctx, runtime.SaveDialogOptions{
			Title:                title,
			DefaultDirectory:     dir,
			DefaultFilename:      name,
			Filters:              []runtime.FileFilter{{DisplayName: "Excel 活頁簿 (*.xlsx)", Pattern: "*.xlsx"}},
			CanCreateDirectories: true,
		})
	}
	svc, err := desktop.New(dataDir, dialog)
	if err != nil {
		return err
	}
	defer svc.Close()

	return wails.Run(&options.App{
		Title:            "POS 門市紀錄系統",
		Width:            1366,
		Height:           768,
		MinWidth:         1024,
		MinHeight:        640,
		WindowStartState: options.Maximised,
		AssetServer:      &assetserver.Options{Assets: ui},
		OnStartup:        func(c context.Context) { ctx = c },
		Bind:             []any{&App{svc: svc}},
	})
}
