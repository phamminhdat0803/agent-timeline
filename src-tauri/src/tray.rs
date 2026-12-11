//! Icon khay hệ thống đổi màu theo trạng thái agent, kèm số đếm (SPEC §5.7):
//! - xanh: có phiên đang chạy (số = số phiên đang làm việc);
//! - cam: có phiên im lặng ≥ `WAITING_MINUTES` phút, thường là agent đang chờ bạn (số = số phiên đó);
//! - đỏ: máy chủ nhận dữ liệu không chạy, thao tác của agent đang bị mất ("!");
//! - không có phiên nào: icon app bình thường.
//!
//! Menu khay: Mở Agent Timeline · Màn hình Live · Thoát. Bấm trái vào icon thì mở cửa sổ chính.

use std::sync::Mutex;

use chrono::Utc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::commands::{AppState, ServerStatus};
use crate::queries::{self, WAITING_MINUTES};
use crate::settings;

pub const TRAY_ID: &str = "main";
/// Nhãn cửa sổ "Màn hình Live"; giao diện dựa vào nhãn này để chỉ vẽ màn Live.
pub const LIVE_LABEL: &str = "live";
/// Cạnh icon khay (px). Windows tự thu về 16px ở tỉ lệ 100%.
const SIZE: u32 = 32;
/// Windows cắt tooltip khay ở 128 ký tự.
const TOOLTIP_MAX: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Idle,
    Running,
    Waiting,
    Alert,
}

impl Level {
    fn color(self) -> Option<[u8; 3]> {
        match self {
            Level::Idle => None,
            Level::Running => Some([0x13, 0xA1, 0x0E]),
            Level::Waiting => Some([0xCA, 0x50, 0x10]),
            Level::Alert => Some([0xC4, 0x2B, 0x1C]),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayState {
    pub level: Level,
    /// Chữ trên huy hiệu: "1"…"9", "9+" hoặc "!".
    pub label: String,
    pub tooltip: String,
}

/// Trạng thái khay từ số phiên đang chạy (`running`, gồm cả phiên im lặng) và số phiên im lặng
/// (`waiting`). Thứ tự ưu tiên: đỏ > cam > xanh > bình thường.
pub fn compute(running: i64, waiting: i64, server: &ServerStatus) -> TrayState {
    let waiting = waiting.clamp(0, running.max(0));
    let active = running.max(0) - waiting;
    let count = |n: i64| if n > 9 { "9+".to_string() } else { n.to_string() };

    let mut lines = vec![];
    if let Some(err) = &server.error {
        lines.push(format!("API không chạy: {err}"));
    }
    if active > 0 {
        lines.push(format!("{active} phiên đang chạy"));
    }
    if waiting > 0 {
        lines.push(format!("{waiting} phiên im lặng ≥ {WAITING_MINUTES} phút, có thể đang chờ bạn"));
    }
    if active == 0 && waiting == 0 {
        lines.push("Không có agent nào đang chạy".into());
    }

    let (level, label) = if server.error.is_some() {
        (Level::Alert, "!".to_string())
    } else if waiting > 0 {
        (Level::Waiting, count(waiting))
    } else if active > 0 {
        (Level::Running, count(active))
    } else {
        (Level::Idle, String::new())
    };
    let tooltip = format!("Agent Timeline\n{}", lines.join("\n"));
    TrayState { level, label, tooltip: truncate(&tooltip, TOOLTIP_MAX) }
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max - 1).collect();
    out.push('…');
    out
}

// ---------------- Vẽ icon ----------------

/// Tâm và bán kính huy hiệu (px, hệ toạ độ 32×32), khe hở trong suốt quanh huy hiệu.
const CX: f32 = 21.5;
const CY: f32 = 21.5;
const R: f32 = 10.0;
const GAP: f32 = 1.5;
const FALLBACK: [u8; 3] = [0x0F, 0x6C, 0xBD];

/// Ảnh RGBA 32×32: icon app thu nhỏ, có huy hiệu tròn màu theo trạng thái ở góc dưới phải.
pub fn render(base: Option<(&[u8], u32, u32)>, state: &TrayState) -> Vec<u8> {
    let mut px = match base {
        Some((rgba, w, h)) if w > 0 && h > 0 && rgba.len() >= (w * h * 4) as usize => downscale(rgba, w, h, SIZE),
        _ => fallback(),
    };
    if let Some(color) = state.level.color() {
        badge(&mut px, color);
        draw_label(&mut px, &state.label);
    }
    px
}

/// Thu nhỏ bằng cách lấy mẫu đều trong mỗi ô (alpha nhân trước để viền không bị viền đen).
fn downscale(src: &[u8], w: u32, h: u32, size: u32) -> Vec<u8> {
    let mut out = vec![0u8; (size * size * 4) as usize];
    let k = (w.max(h) as f32 / size as f32).ceil().max(1.0) as u32;
    let n = (k * k) as f32;
    for ty in 0..size {
        for tx in 0..size {
            let mut acc = [0f32; 4];
            for sy in 0..k {
                for sx in 0..k {
                    let fx = (tx as f32 + (sx as f32 + 0.5) / k as f32) * w as f32 / size as f32;
                    let fy = (ty as f32 + (sy as f32 + 0.5) / k as f32) * h as f32 / size as f32;
                    let i = (((fy as u32).min(h - 1) * w + (fx as u32).min(w - 1)) * 4) as usize;
                    let a = src[i + 3] as f32 / 255.0;
                    for c in 0..3 {
                        acc[c] += src[i + c] as f32 * a;
                    }
                    acc[3] += a;
                }
            }
            let o = ((ty * size + tx) * 4) as usize;
            if acc[3] > 0.0 {
                for c in 0..3 {
                    out[o + c] = (acc[c] / acc[3]).round().clamp(0.0, 255.0) as u8;
                }
            }
            out[o + 3] = (acc[3] / n * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
    out
}

/// Không đọc được icon app: dùng hình tròn màu nhấn.
fn fallback() -> Vec<u8> {
    let mut px = vec![0u8; (SIZE * SIZE * 4) as usize];
    let c = SIZE as f32 / 2.0;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 + 0.5 - c).powi(2) + (y as f32 + 0.5 - c).powi(2)).sqrt();
            let cov = (c - 1.0 + 0.5 - d).clamp(0.0, 1.0);
            if cov > 0.0 {
                let i = ((y * SIZE + x) * 4) as usize;
                blend(&mut px[i..i + 4], FALLBACK, cov);
            }
        }
    }
    px
}

/// Đặt màu `c` với độ phủ `a` lên điểm ảnh `p` (alpha thẳng).
fn blend(p: &mut [u8], c: [u8; 3], a: f32) {
    let da = p[3] as f32 / 255.0;
    let oa = a + da * (1.0 - a);
    if oa <= 0.0 {
        return;
    }
    for k in 0..3 {
        p[k] = ((c[k] as f32 * a + p[k] as f32 * da * (1.0 - a)) / oa).round().clamp(0.0, 255.0) as u8;
    }
    p[3] = (oa * 255.0).round().clamp(0.0, 255.0) as u8;
}

/// Huy hiệu tròn khử răng cưa, khoét khe trong suốt quanh nó để tách khỏi icon.
fn badge(px: &mut [u8], color: [u8; 3]) {
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 + 0.5 - CX).powi(2) + (y as f32 + 0.5 - CY).powi(2)).sqrt();
            let i = ((y * SIZE + x) * 4) as usize;
            // Phía góc dưới phải, phần icon nằm ngoài huy hiệu (mép bo góc) bị xoá hẳn để không lòi ra.
            let corner = x as f32 + 0.5 >= CX && y as f32 + 0.5 >= CY;
            let cut = if corner { 1.0 } else { (R + GAP + 0.5 - d).clamp(0.0, 1.0) };
            px[i + 3] = (px[i + 3] as f32 * (1.0 - cut)).round() as u8;
            let cov = (R + 0.5 - d).clamp(0.0, 1.0);
            if cov > 0.0 {
                blend(&mut px[i..i + 4], color, cov);
            }
        }
    }
}

/// Chữ 3×5 điểm, mỗi hàng 3 bit (bit cao = cột trái).
fn glyph(c: char) -> Option<[u8; 5]> {
    Some(match c {
        '0' => [0b111, 0b101, 0b101, 0b101, 0b111],
        '1' => [0b010, 0b110, 0b010, 0b010, 0b111],
        '2' => [0b111, 0b001, 0b111, 0b100, 0b111],
        '3' => [0b111, 0b001, 0b111, 0b001, 0b111],
        '4' => [0b101, 0b101, 0b111, 0b001, 0b001],
        '5' => [0b111, 0b100, 0b111, 0b001, 0b111],
        '6' => [0b111, 0b100, 0b111, 0b101, 0b111],
        '7' => [0b111, 0b001, 0b001, 0b010, 0b010],
        '8' => [0b111, 0b101, 0b111, 0b101, 0b111],
        '9' => [0b111, 0b101, 0b111, 0b001, 0b111],
        '+' => [0b000, 0b010, 0b111, 0b010, 0b000],
        '!' => [0b010, 0b010, 0b010, 0b000, 0b010],
        _ => return None,
    })
}

/// Chữ trắng phóng ×2, căn giữa huy hiệu; cách nhau một cột.
fn draw_label(px: &mut [u8], label: &str) {
    const SCALE: i32 = 2;
    let glyphs: Vec<[u8; 5]> = label.chars().filter_map(glyph).collect();
    if glyphs.is_empty() {
        return;
    }
    let n = glyphs.len() as i32;
    let width = n * 3 * SCALE + (n - 1) * SCALE;
    let x0 = (CX - width as f32 / 2.0).round() as i32;
    let y0 = (CY - (5 * SCALE) as f32 / 2.0).round() as i32;
    for (gi, rows) in glyphs.iter().enumerate() {
        let gx = x0 + gi as i32 * 4 * SCALE;
        for (row, bits) in rows.iter().enumerate() {
            for col in 0..3 {
                if (bits >> (2 - col)) & 1 == 0 {
                    continue;
                }
                for dy in 0..SCALE {
                    for dx in 0..SCALE {
                        let (x, y) = (gx + col * SCALE + dx, y0 + row as i32 * SCALE + dy);
                        if (0..SIZE as i32).contains(&x) && (0..SIZE as i32).contains(&y) {
                            let i = ((y as u32 * SIZE + x as u32) * 4) as usize;
                            px[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
                        }
                    }
                }
            }
        }
    }
}

// ---------------- Khay và cửa sổ ----------------

/// Trạng thái đã vẽ lần trước, để không vẽ lại khi không có gì đổi (hook gửi thao tác dồn dập).
static LAST: Mutex<Option<TrayState>> = Mutex::new(None);

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Mở Agent Timeline", true, None::<&str>)?;
    let live = MenuItem::with_id(app, "live", "Màn hình Live", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &live, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Agent Timeline")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "live" => {
                // Tạo cửa sổ ngay trong trình xử lý sự kiện có thể treo trên Windows (WebView2).
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = open_live(&app) {
                        eprintln!("không mở được Màn hình Live: {e}");
                    }
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    refresh(app);
    Ok(())
}

/// Tính lại trạng thái và vẽ lại icon nếu có thay đổi. Gọi sau mỗi lần dữ liệu đổi và theo nhịp quét.
/// Không được gọi khi đang giữ khoá DB.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    let Some(state) = app.try_state::<AppState>() else { return };
    let server = state.server.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let counts = {
        let conn = state.db.conn();
        let now = Utc::now();
        settings::load(&conn)
            .and_then(|s| queries::live_counts(&conn, now, &queries::running_threshold(now, s.idle_minutes)))
    };
    let Ok((running, waiting)) = counts else { return };
    let next = compute(running, waiting, &server);
    {
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if last.as_ref() == Some(&next) {
            return;
        }
        *last = Some(next.clone());
    }
    let base = app.default_window_icon().map(|i| (i.rgba(), i.width(), i.height()));
    let rgba = render(base, &next);
    let _ = tray.set_icon(Some(Image::new_owned(rgba, SIZE, SIZE)));
    let _ = tray.set_tooltip(Some(&next.tooltip));
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Mở cửa sổ "Màn hình Live" (để kéo sang màn hình phụ), hoặc đưa nó lên trước nếu đã mở.
pub fn open_live(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(LIVE_LABEL) {
        w.unminimize()?;
        w.show()?;
        w.set_focus()?;
        return Ok(());
    }
    WebviewWindowBuilder::new(app, LIVE_LABEL, WebviewUrl::App("index.html".into()))
        .title("Agent Timeline — Live")
        .inner_size(1280.0, 800.0)
        .min_inner_size(720.0, 480.0)
        .build()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(error: Option<&str>) -> ServerStatus {
        ServerStatus { running: error.is_none(), error: error.map(str::to_string) }
    }

    fn pixel(px: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * SIZE + x) * 4) as usize;
        [px[i], px[i + 1], px[i + 2], px[i + 3]]
    }

    #[test]
    fn level_priority_and_labels() {
        let ok = server(None);
        assert_eq!(compute(0, 0, &ok).level, Level::Idle);
        assert_eq!(compute(0, 0, &ok).label, "");
        let s = compute(3, 0, &ok);
        assert_eq!((s.level, s.label.as_str()), (Level::Running, "3"));
        let s = compute(3, 1, &ok);
        assert_eq!((s.level, s.label.as_str()), (Level::Waiting, "1"), "cam ưu tiên hơn xanh, đếm phiên im lặng");
        assert!(s.tooltip.contains("2 phiên đang chạy") && s.tooltip.contains("1 phiên im lặng"));
        assert_eq!(compute(12, 0, &ok).label, "9+");
        let s = compute(3, 1, &server(Some("Cổng 47821 đang bị ứng dụng khác dùng")));
        assert_eq!((s.level, s.label.as_str()), (Level::Alert, "!"), "đỏ ưu tiên nhất");
        assert!(s.tooltip.contains("API không chạy"));
    }

    #[test]
    fn tooltip_fits_windows_limit() {
        let long = "x".repeat(400);
        let s = compute(1, 0, &server(Some(&long)));
        assert!(s.tooltip.chars().count() <= TOOLTIP_MAX);
        assert!(s.tooltip.ends_with('…'));
    }

    #[test]
    fn render_downscales_base_and_draws_badge() {
        // Icon gốc 64×64 xanh dương đặc.
        let base: Vec<u8> = [0x20, 0x40, 0x80, 0xFF].repeat(64 * 64);
        let idle = render(Some((&base, 64, 64)), &compute(0, 0, &server(None)));
        assert_eq!(idle.len(), (SIZE * SIZE * 4) as usize);
        assert_eq!(pixel(&idle, 22, 22), [0x20, 0x40, 0x80, 0xFF], "không có phiên: giữ nguyên icon");

        let running = render(Some((&base, 64, 64)), &compute(1, 0, &server(None)));
        assert_eq!(pixel(&running, 2, 2), [0x20, 0x40, 0x80, 0xFF], "góc trên trái vẫn là icon");
        assert_eq!(pixel(&running, 13, 22), [0x13, 0xA1, 0x0E, 0xFF], "trong huy hiệu là màu xanh");
        assert_eq!(pixel(&running, 22, 21), [255, 255, 255, 255], "nét chữ số 1 màu trắng");
        // Khe hở trong suốt giữa icon và huy hiệu: điểm ảnh có tâm cách tâm huy hiệu đúng 11px.
        assert_eq!(pixel(&running, 10, 21)[3], 0);
        assert_eq!(pixel(&running, 31, 31)[3], 0, "góc ngoài huy hiệu trong suốt");

        let alert = render(Some((&base, 64, 64)), &compute(0, 0, &server(Some("lỗi"))));
        assert_eq!(pixel(&alert, 13, 22), [0xC4, 0x2B, 0x1C, 0xFF]);
    }

    #[test]
    fn render_without_base_uses_fallback() {
        let px = render(None, &compute(0, 0, &server(None)));
        assert_eq!(pixel(&px, 16, 16), [0x0F, 0x6C, 0xBD, 0xFF]);
        assert_eq!(pixel(&px, 0, 0)[3], 0);
    }
}
