// Ẩn cửa sổ console ở bản phát hành trên Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    agent_timeline_lib::run()
}
