// Windows 正式版不顯示命令列視窗
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    pos_desktop_lib::run()
}
