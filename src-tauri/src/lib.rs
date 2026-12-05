//! 桌面殼：把 `pos-core` 的功能包成前端可呼叫的指令。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Local;
use pos_core::export::{self, ExportLabels};
use pos_core::{
    AuditEntry, BoxRules, Catalog, Category, CategoryInput, DailySummary, OrderDraft, Product,
    ProductInput, Settings, Store, Transaction, TxnPage, TxnQuery,
};
use serde::Serialize;
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

/// 保留的每日備份份數。
const KEEP_BACKUPS: usize = 30;

struct AppState {
    store: Mutex<Store>,
    data_dir: PathBuf,
    /// 使用者在存檔視窗選好的匯出位置（只在 Rust 端保存，畫面無法指定任意路徑）
    export_path: Mutex<Option<PathBuf>>,
}

type CmdResult<T> = Result<T, String>;

fn with_store<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&mut Store) -> pos_core::Result<T>,
) -> CmdResult<T> {
    let mut store = state
        .store
        .lock()
        .map_err(|_| "系統忙碌中，請重新開啟程式".to_string())?;
    f(&mut store).map_err(|e| e.to_string())
}

fn now() -> chrono::NaiveDateTime {
    Local::now().naive_local()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    settings: Settings,
    catalog: Catalog,
    box_rules: BoxRules,
    today: String,
    data_dir: String,
}

#[tauri::command]
fn bootstrap(state: State<'_, AppState>) -> CmdResult<Bootstrap> {
    let data_dir = state.data_dir.to_string_lossy().to_string();
    with_store(&state, |s| {
        Ok(Bootstrap {
            settings: s.settings()?,
            catalog: s.catalog()?,
            box_rules: s.box_rules()?,
            today: Local::now().format("%Y-%m-%d").to_string(),
            data_dir,
        })
    })
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: Settings) -> CmdResult<Settings> {
    with_store(&state, |s| s.save_settings(&settings))
}

#[tauri::command]
fn save_box_rules(state: State<'_, AppState>, rules: BoxRules) -> CmdResult<BoxRules> {
    with_store(&state, |s| s.save_box_rules(&rules))
}

#[tauri::command]
fn save_category(state: State<'_, AppState>, input: CategoryInput) -> CmdResult<Category> {
    with_store(&state, |s| s.save_category(&input))
}

#[tauri::command]
fn save_product(state: State<'_, AppState>, input: ProductInput) -> CmdResult<Product> {
    with_store(&state, |s| s.save_product(&input))
}

#[tauri::command]
fn checkout(state: State<'_, AppState>, draft: OrderDraft) -> CmdResult<Transaction> {
    with_store(&state, |s| s.checkout(&draft, now()))
}

#[tauri::command]
fn list_transactions(
    state: State<'_, AppState>,
    date: String,
    include_voided: bool,
) -> CmdResult<Vec<Transaction>> {
    with_store(&state, |s| s.list_transactions(&date, include_voided))
}

#[tauri::command]
fn list_transactions_range(
    state: State<'_, AppState>,
    from: String,
    to: String,
    include_voided: bool,
) -> CmdResult<Vec<Transaction>> {
    with_store(&state, |s| {
        s.list_transactions_between(&from, &to, include_voided)
    })
}

/// 交易紀錄的分頁查詢（篩選、搜尋在資料庫中完成，只回傳一頁）。
#[tauri::command]
async fn query_transactions(state: State<'_, AppState>, query: TxnQuery) -> CmdResult<TxnPage> {
    with_store(&state, |s| s.query_transactions(&query))
}

#[tauri::command]
fn update_transaction(
    state: State<'_, AppState>,
    id: i64,
    draft: OrderDraft,
    reason: String,
) -> CmdResult<Transaction> {
    with_store(&state, |s| s.update_transaction(id, &draft, &reason, now()))
}

#[tauri::command]
fn void_transaction(state: State<'_, AppState>, id: i64, reason: String) -> CmdResult<Transaction> {
    with_store(&state, |s| s.void_transaction(id, &reason, now()))
}

#[tauri::command]
fn restore_transaction(state: State<'_, AppState>, id: i64) -> CmdResult<Transaction> {
    with_store(&state, |s| s.restore_transaction(id, now()))
}

#[tauri::command]
fn audit_log(state: State<'_, AppState>, id: i64) -> CmdResult<Vec<AuditEntry>> {
    with_store(&state, |s| s.audit_log(id))
}

#[tauri::command]
fn daily_summary(state: State<'_, AppState>, date: String) -> CmdResult<DailySummary> {
    with_store(&state, |s| s.daily_summary(&date))
}

#[tauri::command]
fn summary_range(state: State<'_, AppState>, from: String, to: String) -> CmdResult<DailySummary> {
    with_store(&state, |s| s.summary_between(&from, &to))
}

/// 把期間報表匯出成 Excel：先產生檔案內容，再讓使用者選擇存檔位置。
/// 回傳存檔路徑；使用者取消時回傳 `None`。
///
/// 匯出第一步：開啟存檔視窗選擇位置。存檔視窗會等待使用者操作，因此用 async 指令（不在主執行緒上執行）。
/// 回傳選好的檔名（取消時為 None）；實際路徑留在 Rust 端，第二步 [`export_report`] 才寫檔。
#[tauri::command]
async fn pick_export_path(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> CmdResult<Option<String>> {
    let name = with_store(&state, |s| {
        Ok(export::file_name(&s.settings()?.store_name, &from, &to))
    })?;
    let mut dialog = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("匯出 Excel")
        .add_filter("Excel 活頁簿", &["xlsx"])
        .set_file_name(&name);
    // 預設存到「下載」資料夾；找不到時改用家目錄
    if let Ok(dir) = app.path().download_dir().or_else(|_| app.path().home_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let mut path = picked
        .into_path()
        .map_err(|_| "無法使用這個存檔位置，請改選其他資料夾".to_string())?;
    if !path
        .extension()
        .is_some_and(|x| x.eq_ignore_ascii_case("xlsx"))
    {
        path.as_mut_os_string().push(".xlsx");
    }
    let shown = path.to_string_lossy().to_string();
    *state.export_path.lock().map_err(|e| e.to_string())? = Some(path);
    Ok(Some(shown))
}

/// 匯出第二步：產生報表並寫到第一步選好的位置。資料多時需要數秒，畫面會顯示「匯出中」。
/// 只在讀取資料時鎖住資料庫，產生 Excel 檔的時間不影響其他操作。
#[tauri::command]
async fn export_report(
    state: State<'_, AppState>,
    from: String,
    to: String,
    labels: ExportLabels,
) -> CmdResult<String> {
    let path = state
        .export_path
        .lock()
        .map_err(|e| e.to_string())?
        .take()
        .ok_or_else(|| "請先選擇存檔位置".to_string())?;
    let report = with_store(&state, |s| {
        export::build_report(s, &from, &to, &labels, now())
    })?;
    let bytes = export::write_xlsx(&report).map_err(|e| e.to_string())?;
    std::fs::write(&path, bytes)
        .map_err(|e| format!("無法儲存檔案：{e}。如果檔案正在 Excel 中開啟，請先關閉後再匯出"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 每天第一次開啟時備份資料庫，並只保留最近 `KEEP_BACKUPS` 份。
fn daily_backup(store: &Store, data_dir: &Path) -> std::io::Result<()> {
    let dir = data_dir.join("backups");
    std::fs::create_dir_all(&dir)?;
    let target = dir.join(format!("pos-{}.sqlite3", Local::now().format("%Y%m%d")));
    if !target.exists() {
        if let Err(e) = store.backup_to(&target) {
            eprintln!("備份失敗：{e}");
        }
    }
    let mut files: Vec<_> = std::fs::read_dir(&dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "sqlite3"))
        .collect();
    files.sort();
    if files.len() > KEEP_BACKUPS {
        for old in &files[..files.len() - KEEP_BACKUPS] {
            let _ = std::fs::remove_file(old);
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let store = Store::open(data_dir.join("pos.sqlite3"))?;
            if let Err(e) = daily_backup(&store, &data_dir) {
                eprintln!("備份失敗：{e}");
            }
            app.manage(AppState {
                store: Mutex::new(store),
                data_dir,
                export_path: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            save_settings,
            save_box_rules,
            save_category,
            save_product,
            checkout,
            list_transactions,
            list_transactions_range,
            query_transactions,
            update_transaction,
            void_transaction,
            restore_transaction,
            audit_log,
            daily_summary,
            summary_range,
            pick_export_path,
            export_report,
        ])
        .run(tauri::generate_context!())
        .expect("無法啟動 POS 程式");
}
