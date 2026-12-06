//! frameless 窗口的系统级缩放：把 shim 捕获的边缘 mousedown 转成原生缩放循环。
//!
//! 无边框窗口里，WebKitGTK / WebView2 都不会替我们做「客户端区边缘 = 缩放命中」。
//! 原生可缩放边框只有 3~4px（Windows 实测 top 1-3px、left 1-4px 才是 HTTOP/HTLEFT），
//! 用户几乎瞄不中，于是渲染层留一圈更宽的边缘带（api-shim 的 installResizeRegions），
//! mousedown 时调本模块，让系统接管后续鼠标循环：
//! - Windows：`ReleaseCapture` + `WM_NCLBUTTONDOWN(HTxxx)`；
//! - Linux/GTK：`gdk_window_begin_resize_drag`。
//!
//! 这是 Tauri/wry 生态对 frameless 窗口的通行做法（等价于 tao 的 `drag_resize_window`）。

/// 缩放方向，与窗口边缘一一对应：`n|s|e|w|ne|nw|se|sw`。
pub fn is_valid_dir(dir: &str) -> bool {
    matches!(dir, "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw")
}

/// 让系统对 `window` 开始一次由 `dir` 指定的缩放。
pub fn start_resize(window: &tauri::Window, dir: &str) -> Result<(), String> {
    if !is_valid_dir(dir) {
        return Err(format!("未知缩放方向: {dir}"));
    }
    imp::start_resize(window, dir)
}

/// Windows：设置进程级 AppUserModelID（对齐 Electron `app.setAppUserModelId`，确保任务栏分组、图标与 Toast 通知关联）。
pub fn set_app_user_model_id(app_id: &str) {
    imp::set_app_user_model_id(app_id);
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
mod imp {
    use tauri::Window;

    const WM_NCLBUTTONDOWN: u32 = 0x00A1;
    const HT_LEFT: usize = 10;
    const HT_RIGHT: usize = 11;
    const HT_TOP: usize = 12;
    const HT_TOPLEFT: usize = 13;
    const HT_TOPRIGHT: usize = 14;
    const HT_BOTTOM: usize = 15;
    const HT_BOTTOMLEFT: usize = 16;
    const HT_BOTTOMRIGHT: usize = 17;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn ReleaseCapture() -> i32;
        fn GetCursorPos(lp_point: *mut Point) -> i32;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
    }

    pub fn set_app_user_model_id(app_id: &str) {
        let wide: Vec<u16> = app_id.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: `wide` 是以 NUL 结尾的 UTF-16 缓冲区，仅在调用期间借用。
        unsafe {
            let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
        }
    }

    fn hit_test_code(dir: &str) -> Option<usize> {
        Some(match dir {
            "w" => HT_LEFT,
            "e" => HT_RIGHT,
            "n" => HT_TOP,
            "nw" => HT_TOPLEFT,
            "ne" => HT_TOPRIGHT,
            "s" => HT_BOTTOM,
            "sw" => HT_BOTTOMLEFT,
            "se" => HT_BOTTOMRIGHT,
            _ => return None,
        })
    }

    pub fn start_resize(window: &Window, dir: &str) -> Result<(), String> {
        let code = hit_test_code(dir).ok_or_else(|| format!("未知缩放方向: {dir}"))?;
        let handle = window
            .hwnd()
            .map_err(|error| format!("取窗口句柄失败: {error}"))?;
        let hwnd = handle.0;
        window
            .run_on_main_thread(move || {
                let mut pt = Point { x: 0, y: 0 };
                // SAFETY: ReleaseCapture + GetCursorPos + PostMessageW(WM_NCLBUTTONDOWN) 在窗口所属 UI 线程执行，
                // 释放 WebView2 鼠标捕获并把当前屏幕坐标传给 Win32 缩放循环。
                unsafe {
                    ReleaseCapture();
                    let lparam = if GetCursorPos(&mut pt) != 0 {
                        ((pt.y as isize) << 16) | ((pt.x as i16 as u16) as isize)
                    } else {
                        0
                    };
                    PostMessageW(hwnd, WM_NCLBUTTONDOWN, code, lparam);
                }
            })
            .map_err(|error| format!("调度主线程缩放失败: {error}"))?;
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use gdk::prelude::*;
    use gtk::prelude::*;
    use tauri::Window;

    fn edge(dir: &str) -> Option<gdk::WindowEdge> {
        Some(match dir {
            "nw" => gdk::WindowEdge::NorthWest,
            "n" => gdk::WindowEdge::North,
            "ne" => gdk::WindowEdge::NorthEast,
            "w" => gdk::WindowEdge::West,
            "e" => gdk::WindowEdge::East,
            "sw" => gdk::WindowEdge::SouthWest,
            "s" => gdk::WindowEdge::South,
            "se" => gdk::WindowEdge::SouthEast,
            _ => return None,
        })
    }

    pub fn set_app_user_model_id(_app_id: &str) {}

    pub fn start_resize(window: &Window, dir: &str) -> Result<(), String> {
        let edge = edge(dir).ok_or_else(|| format!("未知缩放方向: {dir}"))?;
        let gtk_window = window
            .gtk_window()
            .map_err(|error| format!("取 GTK 窗口失败: {error}"))?;
        let gdk_window = gtk_window
            .window()
            .ok_or_else(|| "GTK 窗口尚未创建".to_string())?;
        // root 坐标传 -1：GDK 用当前指针位置；按钮 1 = 左键。
        gdk_window.begin_resize_drag(edge, 1, -1, -1, 0);
        Ok(())
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod imp {
    use tauri::Window;

    pub fn set_app_user_model_id(_app_id: &str) {}

    pub fn start_resize(_window: &Window, _dir: &str) -> Result<(), String> {
        Err("当前平台暂不支持窗口边缘缩放".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::is_valid_dir;

    #[test]
    fn accepts_all_eight_directions() {
        for dir in ["n", "s", "e", "w", "ne", "nw", "se", "sw"] {
            assert!(is_valid_dir(dir), "{dir} 应合法");
        }
    }

    #[test]
    fn rejects_unknown_directions() {
        for dir in ["", "x", "nn", "north", "NE "] {
            assert!(!is_valid_dir(dir), "{dir} 不应合法");
        }
    }
}
