#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use std::fs;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

// AI 聊天（v0.2.0）：密钥存储 + 流式代理
mod ai_keystore;
mod ai_proxy;
/// v0.5.0：一次 agent 步骤的线格式（纯函数，可单测，不碰网络）。
mod ai_wire;

/// 实机验证：打真实供应商确认工具调用能被解析（默认 #[ignore]）。
#[cfg(test)]
mod ai_live_tests;

/// 本地诊断：看钥匙串里各 provider 槽位的 key 前缀（默认 #[ignore]）。
#[cfg(test)]
mod ai_key_slots;

/// 本地诊断：拉模型列表确认模型名（默认 #[ignore]）。
#[cfg(test)]
mod ai_model_list;

// 导出 DOCX / PDF
mod docx_export;
mod pdf_export;

// LaTeX 公式 → Word 原生公式（OMML）：vendor 的 tex2word-math（MIT），见 src/omml/
mod omml;

// WebDAV 云端存储（v0.3.0）
mod remote_cache;
mod webdav;
/// v0.5.0：读一个已知 URL 的正文（agent 的 `fetch_url` 工具，Rust 侧）。
mod web_fetch;

// 文档图片资产：粘贴图片落盘 / 未命名暂存 / 保存迁移（v0.4.3）
mod doc_assets;
use doc_assets::{
    adopt_staged_assets, cleanup_pasted_assets, import_image_file, save_file_with_assets,
    save_pasted_image, stage_pending_assets,
};

// 主题资产分层：内置只读 + 用户层（见 theme_layer.rs 模块头）
mod theme_layer;
use theme_layer::{
    get_theme_catalog, import_user_theme, list_themes, read_theme_css, read_theme_json,
    rename_theme, resolve_theme_update,
};

use ai_proxy::{ai_cancel, ai_clear_key, ai_has_key, ai_list_models, ai_set_key, ai_step, ai_verify_key};
use remote_cache::{ensure_remote_assets_readme, webdav_cache_lookup, webdav_open, webdav_save, webdav_sync_cache};
use webdav::{
    webdav_clear_credentials, webdav_delete, webdav_get_username, webdav_has_credentials,
    webdav_list, webdav_mkdir, webdav_move, webdav_read_conditional, webdav_set_credentials,
    webdav_stat, webdav_test_connection,
};



// ===== 文件操作命令 =====

#[derive(Debug, Serialize, Deserialize)]
struct FileReadResult {
    content: String,
    path: String,
}

#[tauri::command]
fn read_file(path: String) -> Result<FileReadResult, String> {
    match fs::read_to_string(&path) {
        Ok(content) => Ok(FileReadResult {
            content,
            path: path.clone(),
        }),
        Err(e) => Err(format!("Failed to read file: {}", e)),
    }
}

#[tauri::command]
fn read_binary_file(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let data = fs::read(&path).map_err(|e| format!("Failed to read file: {}", e))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(data))
}

#[tauri::command]
fn save_file(path: String, content: String) -> Result<(), String> {
    match fs::write(&path, &content) {
        Ok(_) => Ok(()),
        Err(e) => Err(format!("Failed to save file: {}", e)),
    }
}

/// 写入二进制文件（PPTX 导出）。前端把 `ArrayBuffer` 转成 base64 传过来 ——
/// 走字符串而不是 `Vec<u8>`：Tauri 的 IPC 对数字数组序列化开销远大于 base64 字符串
/// （几 MB 的 PPTX 会差一个数量级），而 base64 只多 33% 体积。
#[tauri::command]
fn save_binary_file(path: String, base64: String) -> Result<(), String> {
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD
        .decode(base64.trim())
        .map_err(|e| format!("Invalid base64: {}", e))?;
    fs::write(&path, &data).map_err(|e| format!("Failed to save file: {}", e))
}

/// LaTeX → OMML（`<m:oMath>…</m:oMath>`），供 PPTX 导出注入原生可编辑公式。
/// 与 DOCX 导出同源（`docx_export::omml_of`），失败时前端回退成纯文本。
#[tauri::command]
fn latex_to_omml(tex: String) -> Result<String, String> {
    docx_export::omml_of(&tex).ok_or_else(|| "Failed to convert LaTeX to OMML".to_string())
}

/// SVG → PNG（PPTX 里的 Mermaid 图）。复用 DOCX 侧那套 `resvg`（含系统字体库），
/// 返回 data URL 与 SVG 固有尺寸 —— 前端用它保持宽高比。
#[derive(Serialize)]
struct RasterizedSvg {
    data_url: String,
    width: f64,
    height: f64,
}

#[tauri::command]
fn rasterize_svg(svg: String) -> Result<RasterizedSvg, String> {
    use base64::Engine as _;
    let (png, width, height) =
        docx_export::svg_to_png(svg.as_bytes()).ok_or_else(|| "Failed to rasterize SVG".to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(png);
    Ok(RasterizedSvg {
        data_url: format!("data:image/png;base64,{}", b64),
        width,
        height,
    })
}

#[tauri::command]
async fn save_file_dialog(app: tauri::AppHandle, file_name: Option<String>, extensions: Option<Vec<String>>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    // blocking_save_file 绝不能在主线程调用（同步命令跑在主线程，会死锁卡死整个应用，
    // 典型症状：保存面板弹出后冻结、光标转圈无法保存）。必须在阻塞线程池执行。
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file();
        let dialog = dialog.set_file_name(file_name.unwrap_or_else(|| "untitled.md".to_string()));
        let dialog = if let Some(exts) = extensions {
            if exts.is_empty() {
                dialog
            } else {
                let ext_list: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
                dialog.add_filter("指定格式", &ext_list)
            }
        } else {
            dialog
                .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn"])
                .add_filter("Text", &["txt"])
        };
        match dialog.blocking_save_file() {
            Some(path) => Ok(Some(path.into_path().map_err(|e| e.to_string())?.to_string_lossy().to_string())),
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    path: String,
    is_folder: bool,
}

#[tauri::command]
fn read_directory(path: String) -> Result<Vec<DirEntry>, String> {
    let dir_path = Path::new(&path);
    if !dir_path.is_dir() {
        return Err(format!("Not a directory: {}", path));
    }

    let mut entries = Vec::new();
    match fs::read_dir(dir_path) {
        Ok(read_dir) => {
            for entry in read_dir.flatten() {
                let file_type = entry.file_type().ok();
                let is_folder = file_type.as_ref().map(|ft| ft.is_dir()).unwrap_or(false);

                entries.push(DirEntry {
                    name: entry.file_name().to_string_lossy().to_string(),
                    path: entry.path().to_string_lossy().to_string(),
                    is_folder,
                });
            }
            entries.sort_by(|a, b| {
                match (a.is_folder, b.is_folder) {
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                    _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
                }
            });
            Ok(entries)
        }
        Err(e) => Err(format!("Failed to read directory: {}", e)),
    }
}

// ===== 本地文件管理命令（侧栏右键菜单 v0.3.4）=====

/// 新建文件夹（单层：父目录必须已存在；已存在同名目录时报错）
#[tauri::command]
fn create_directory(path: String) -> Result<(), String> {
    fs::create_dir(&path).map_err(|e| format!("Failed to create directory: {}", e))
}

/// 重命名（同盘符内移动；前端保证 to 与 from 同父目录）
#[tauri::command]
fn rename_path(from: String, to: String) -> Result<(), String> {
    fs::rename(&from, &to).map_err(|e| format!("Failed to rename: {}", e))
}

/// 删除到系统回收站（不直接销毁，可在回收站还原）
#[tauri::command]
fn delete_to_trash(path: String) -> Result<(), String> {
    trash::delete(&path).map_err(|e| format!("Failed to move to trash: {}", e))
}

/// 用系统默认程序打开文件（导出完成后点「打开」）
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    if !Path::new(&path).is_file() {
        return Err(format!("File not found: {}", path));
    }
    open::that(&path).map_err(|e| format!("Failed to open file: {}", e))
}

/// 在系统文件管理器中显示并选中该文件（Windows 资源管理器 / macOS Finder）
#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    return Command::new("explorer")
        .arg(format!("/select,{}", path))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open explorer: {}", e));

    #[cfg(target_os = "macos")]
    return Command::new("open")
        .args(["-R", &path])
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open Finder: {}", e));

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let parent = Path::new(&path).parent().unwrap_or_else(|| Path::new("."));
        open::that(parent).map_err(|e| format!("Failed to open: {}", e))
    }
}

// ===== 系统字体 =====

#[cfg(target_os = "windows")]
fn collect_system_fonts() -> Result<Vec<String>, String> {
    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
         [System.Reflection.Assembly]::LoadWithPartialName('System.Drawing') | Out-Null; \
         (New-Object System.Drawing.Text.InstalledFontCollection).Families | \
         ForEach-Object { $_.Name } | Sort-Object"
    ]);
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = cmd.output()
        .map_err(|e| format!("Failed to execute PowerShell: {}", e))?;

    if !output.status.success() {
        return Err(format!("PowerShell error: {}", String::from_utf8_lossy(&output.stderr)));
    }

    let fonts: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();

    Ok(fonts)
}

#[cfg(target_os = "macos")]
fn collect_system_fonts() -> Result<Vec<String>, String> {
    // 首选 NSFontManager（CoreText）：只取已安装字体家族，通常几十毫秒。
    // 旧实现走 `system_profiler SPFontsDataType -json`，要枚举每个字体文件，macOS 上常要数秒，
    // 这正是「进入编辑器设置就卡住」的主因之一。JXA 不可用 / 解析失败时再回退。
    let script = "ObjC.import('AppKit'); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies));";
    if let Ok(output) = Command::new("osascript")
        .args(["-l", "JavaScript", "-e", script])
        .output()
    {
        if output.status.success() {
            if let Ok(mut fonts) = serde_json::from_slice::<Vec<String>>(&output.stdout) {
                fonts.retain(|f| !f.trim().is_empty());
                if !fonts.is_empty() {
                    fonts.sort();
                    fonts.dedup();
                    return Ok(fonts);
                }
            }
        }
    }

    // 回退：system_profiler（慢，但兼容性最好）
    let output = Command::new("system_profiler")
        .args(["SPFontsDataType", "-json"])
        .output()
        .map_err(|e| format!("Failed to execute system_profiler: {}", e))?;

    if !output.status.success() {
        return Err(format!("system_profiler error: {}", String::from_utf8_lossy(&output.stderr)));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(&stdout)
        .map_err(|e| format!("Failed to parse fonts: {}", e))?;

    let mut fonts: Vec<String> = Vec::new();
    if let Some(items) = parsed.get("SPFontsDataType").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(name) = item.get("_name").and_then(|v| v.as_str()) {
                fonts.push(name.to_string());
            }
        }
    }
    fonts.sort();
    fonts.dedup();
    Ok(fonts)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn collect_system_fonts() -> Result<Vec<String>, String> {
    // Linux 等平台：用 fontconfig 的 fc-list
    let output = Command::new("fc-list")
        .arg(": family")
        .output()
        .map_err(|e| format!("Failed to execute fc-list: {}", e))?;

    let mut fonts: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.split(':').next().unwrap_or("").trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    fonts.sort();
    fonts.dedup();
    Ok(fonts)
}

#[tauri::command]
fn get_system_fonts() -> Result<Vec<String>, String> {
    collect_system_fonts()
}

// ===== 文件选择对话框 =====

#[tauri::command]
async fn pick_and_read_file(app: tauri::AppHandle) -> Result<FileReadResult, String> {
    use tauri_plugin_dialog::DialogExt;

    // 同 save_file_dialog：blocking_pick_file 不能在主线程调用
    tauri::async_runtime::spawn_blocking(move || {
        let result = app.dialog()
            .file()
            .add_filter("Markdown / EPUB", &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "txt", "epub"])
            .blocking_pick_file()
            .ok_or_else(|| "User cancelled".to_string())?;

        let file_path = result.into_path()
            .map_err(|e| format!("Invalid file path: {}", e))?
            .to_string_lossy()
            .to_string();
        // EPUB 是二进制容器，不在 Rust 侧解成字符串；前端走 read_binary_file。
        let content = if file_path.to_lowercase().ends_with(".epub") {
            String::new()
        } else {
            fs::read_to_string(&file_path)
                .map_err(|e| format!("Failed to read file: {}", e))?
        };

        Ok(FileReadResult { content, path: file_path })
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?
}

#[tauri::command]
async fn pick_image_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // 同 save_file_dialog：blocking_pick_file 不能在主线程调用
    tauri::async_runtime::spawn_blocking(move || {
        let result = app.dialog()
            .file()
            .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().to_string());

        Ok(result)
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?
}

/// 选择 CSS 主题文件并复制到用户主题目录 `custom/`，返回最终主题 id。
#[tauri::command]
async fn import_theme_dialog(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .add_filter("CSS Theme", &["css"])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok());
        let Some(path) = picked else {
            return Ok(None);
        };
        theme_layer::import_user_theme(path.to_string_lossy().to_string()).map(Some)
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?
}

/// 注册 .md 文件关联的默认图标（仅写 HKCU，无需管理员权限）
/// Tauri MSI 不会自动设置自定义文件图标，需要手动写入 DefaultIcon
#[cfg(target_os = "windows")]
fn register_md_file_icon() {
    use winreg::enums::*;
    use winreg::RegKey;

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_default();
    let icon_path = exe_dir.join("md-icon.ico");
    let icon_value = if icon_path.exists() {
        format!("{},0", icon_path.display())
    } else {
        return;
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // 写入 ProgId DefaultIcon
    if let Ok(defaulticon_key) = hkcu.create_subkey(r"Software\Classes\YiziMarkdown.md\DefaultIcon").map(|(k, _)| k) {
        let _ = defaulticon_key.set_value("", &icon_value.as_str());
    }

    // 写入 ProgId Description
    if let Ok(progid_key) = hkcu.create_subkey(r"Software\Classes\YiziMarkdown.md").map(|(k, _)| k) {
        let _ = progid_key.set_value("", &"Markdown File");
    }

    // 写入 shell\open\command
    let exe_path = std::env::current_exe().unwrap_or_default();
    let command = format!("\u{0022}{}\u{0022} \u{0022}%1\u{0022}", exe_path.display());
    if let Ok(cmd_key) = hkcu.create_subkey(r"Software\Classes\YiziMarkdown.md\shell\open\command").map(|(k, _)| k) {
        let _ = cmd_key.set_value("", &command.as_str());
    }

    // 写入 .md 扩展名关联到 ProgId
    if let Ok(ext_key) = hkcu.create_subkey(r"Software\Classes\.md").map(|(k, _)| k) {
        let _ = ext_key.set_value("", &"YiziMarkdown.md");
    }

    // 通知 Shell 刷新
    unsafe {
        extern "system" {
            fn SHChangeNotify(wEventId: u32, uFlags: u32, dwItem1: *const std::ffi::c_void, dwItem2: *const std::ffi::c_void);
        }
        SHChangeNotify(0x08000000, 0, std::ptr::null(), std::ptr::null());
    }
}

// ===== 应用目录（exe 同级）=====

/// 安装版的**只读资源目录**，由 `app.path().resource_dir()` 在 setup 里写入一次。
///
/// Tauri 的 Linux 打包把 `bundle.resources` 放在 `usr/lib/<productName>/`，与可执行文件
/// 不同级（deb 是 `/usr/lib/YiziMarkdown`，AppImage 是 `AppDir/usr/lib/YiziMarkdown`）。
/// 如果沿用「exe 同级」，安装版的内置主题 / 技能 / 模板 / 文档全部找不到 —— AppImage
/// 实测日志：`Failed to read .../usr/bin/themes/builtin.json: 没有那个文件或目录`。
/// dev 下 `resource_dir()` 就是 cargo 输出目录（Tauri 自己识别 `target/`），行为与改动前一致。
static RESOURCE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 去掉 Windows 逐字路径（verbatim path）的 `\\?\` 前缀。
///
/// Tauri 的 `resource_dir()` 内部会对 exe 路径做 `canonicalize()`，Windows 上 Rust 的
/// `canonicalize` 返回逐字路径 `\\?\D:\Program Files\YiziMarkdown`。文件读写完全正常，
/// 但会原样显示在「设置 → 配置目录 → 程序运行位置」，看起来像一串乱码。
/// 这里统一还原成普通路径；UNC 形式 `\\?\UNC\server\share` 还原成 `\\server\share`。
/// 非 Windows 路径不会命中任何前缀，原样返回。
fn strip_windows_verbatim_prefix(text: &str) -> Option<String> {
    // `\\?\UNC\` 必须排在 `\\?\` 前面判断，否则会把 "UNC\" 当成路径的一部分
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        Some(format!("\\\\{}", rest))
    } else {
        text.strip_prefix("\\\\?\\").map(|rest| rest.to_string())
    }
}

/// 把资源目录还原成用户可读的普通路径（只影响展示与日志，不改变指向）。
fn normalize_app_path(path: PathBuf) -> PathBuf {
    match strip_windows_verbatim_prefix(&path.to_string_lossy()) {
        Some(clean) => PathBuf::from(clean),
        None => path,
    }
}

/// 获取应用根目录（资源所在目录）。
///
/// 打包版 = Tauri 解析出的资源目录；dev / 未初始化时回落 exe 同级（macOS bundle 下为
/// Contents/Resources），保留启动早期（setup 之前）调用的可用性。
fn get_app_root() -> Result<PathBuf, String> {
    if let Some(dir) = RESOURCE_DIR.get() {
        return Ok(dir.clone());
    }

    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to get exe path: {}", e))?;

    // macOS .app bundle：exe 位于 Contents/MacOS，资源位于 Contents/Resources
    #[cfg(target_os = "macos")]
    {
        if let Some(parent) = exe.parent() {
            if parent.file_name().and_then(|n| n.to_str()) == Some("MacOS") {
                if let Some(contents) = parent.parent() {
                    let resources = contents.join("Resources");
                    if resources.is_dir() {
                        return Ok(resources);
                    }
                }
            }
        }
    }

    Ok(normalize_app_path(
        exe.parent().unwrap_or(Path::new(".")).to_path_buf(),
    ))
}

/// 获取用户文档中的配置目录：`<用户文档>/yizimarkdown/`（含 skills / templates / themes / assets）
/// Windows: C:\Users\<user>\Documents\yizimarkdown\
/// macOS:   /Users/<user>/Documents/yizimarkdown\
/// Linux:   XDG 文档目录（`~/.config/user-dirs.dirs` 的 `XDG_DOCUMENTS_DIR`，通常 `~/Documents`）
///          该目录**不存在**时兜底 `$XDG_DATA_HOME/yizimarkdown`（默认 `~/.local/share/yizimarkdown`）
///
/// Linux 分支必须存在：缺了会回落到 exe 所在目录 —— deb 是 `/usr/bin`（普通用户不可写），
/// AppImage 是解包临时目录（退出即丢），用户配置根本无法持久化。
pub(crate) fn get_user_config_dir() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return Ok(PathBuf::from(profile).join("Documents").join("yizimarkdown"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return Ok(PathBuf::from(home).join("Documents").join("yizimarkdown"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        // ① XDG 文档目录（只认**已存在**的，不替用户创建 ~/Documents —— 有些桌面环境
        //    故意不建文档目录）；② 兜底 XDG 数据目录。
        if let Some(docs) = dirs::document_dir().filter(|d| d.is_dir()) {
            return Ok(docs.join("yizimarkdown"));
        }
        let data_home = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
            .ok_or_else(|| {
                "Linux: 无法解析用户数据目录（HOME 与 XDG_DATA_HOME 都缺失）".to_string()
            })?;
        return Ok(data_home.join("yizimarkdown"));
    }
    // fallback：应用根目录（理论上走不到，上面每个平台都已 return）
    #[allow(unreachable_code)]
    get_app_root()
}

/// 获取用户文档中的 skills 目录：~/Documents/yizimarkdown/skills/
fn get_user_skills_dir() -> Result<PathBuf, String> {
    Ok(get_user_config_dir()?.join("skills"))
}

/// 获取用户文档中的模板目录：~/Documents/yizimarkdown/templates/
/// 与 skills 同理——放在用户文档下，卸载/重装不会丢用户模板
fn get_user_templates_dir() -> Result<PathBuf, String> {
    Ok(get_user_config_dir()?.join("templates"))
}

/// dev 模式（exe 位于 <project>/src-tauri/target/...，含 target/debug/deps 的测试二进制）
/// 下返回项目根目录；安装版返回 None
pub(crate) fn get_dev_project_root() -> Option<PathBuf> {
    let mut cur = get_app_root().ok()?;
    for _ in 0..4 {
        if cur.file_name().and_then(|n| n.to_str()) == Some("target") {
            let src_tauri = cur.parent()?;
            if src_tauri.file_name().and_then(|n| n.to_str()) == Some("src-tauri") {
                return src_tauri.parent().map(Path::to_path_buf);
            }
        }
        cur = cur.parent()?.to_path_buf();
    }
    None
}

/// 内置模板来源目录：dev 用项目里的 src-tauri/templates（exe 旁的 templates 只是空壳），
/// 安装版用应用目录下的 templates（由 tauri 把 templates/ 作为资源打包进来）
fn get_builtin_templates_dir() -> Result<PathBuf, String> {
    if let Some(project) = get_dev_project_root() {
        let dev = project.join("src-tauri").join("templates");
        if dev.is_dir() {
            return Ok(dev);
        }
    }
    Ok(get_app_root()?.join("templates"))
}

/// 获取用户文档中的主题目录：~/Documents/yizimarkdown/themes/
fn get_user_themes_dir() -> Result<PathBuf, String> {
    Ok(get_user_config_dir()?.join("themes"))
}

/// 用户自定义 CSS：~/Documents/yizimarkdown/user.css
/// 不再放安装目录 —— 安装目录在 `C:\Program Files` 下非提权不可写，且升级会被覆盖。
fn get_user_css_path() -> Result<PathBuf, String> {
    Ok(get_user_config_dir()?.join("user.css"))
}

/// 用户快捷键：~/Documents/yizimarkdown/keybindings.json
fn get_keybindings_path() -> Result<PathBuf, String> {
    Ok(get_user_config_dir()?.join("keybindings.json"))
}

/// 确保用户层目录和默认文件存在。
///
/// 注意：这里**只写用户文档目录**，不再触碰安装目录（skills / templates / themes / user.css /
/// keybindings.json 都已迁到 `~/Documents/yizimarkdown/`）。`_root` 仅保留签名兼容。
fn ensure_app_structure(_root: &Path) -> Result<(), String> {
    let themes_dir = get_user_themes_dir()?;
    for dir in [themes_dir.join("custom"), themes_dir.join("overrides")] {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create {}: {}", dir.display(), e))?;
    }

    // 默认 user.css
    let user_css = get_user_css_path()?;
    if !user_css.exists() {
        fs::write(&user_css, DEFAULT_USER_CSS)
            .map_err(|e| format!("Failed to create user.css: {}", e))?;
    }

    // 默认 keybindings.json
    let kb = get_keybindings_path()?;
    if !kb.exists() {
        fs::write(&kb, DEFAULT_KEYBINDINGS)
            .map_err(|e| format!("Failed to create keybindings.json: {}", e))?;
    }

    Ok(())
}

/// 把旧版安装目录里的 `user.css` / `keybindings.json` 导入用户层。
///
/// 来源优先级：NSIS 预安装钩子的 `legacy-import/`（升级前备份）→ 应用目录（dev / 手动升级）。
/// 规则：**只在用户层文件仍是默认内容、且备份确实不同于默认内容时才写入**，绝不覆盖用户层；
/// 处理完删除一次性备份目录。
///
/// `legacy-import/` 只会在升级瞬间出现，读到就说明该迁；应用目录回落只允许在**首次迁移**
/// （用户层 `themes.user.json` 还不存在）时使用 —— 否则用户以后把 user.css 恢复成默认，
/// 安装目录里遗留的旧副本又会被当成「用户内容」重新导入，等于迁移不是一次性的。
fn sync_legacy_user_files(first_run: bool) -> Result<(), String> {
    sync_legacy_user_files_at(
        &get_user_config_dir()?,
        &theme_layer::get_legacy_import_dir()?,
        &get_app_root()?,
        first_run,
    )
}

/// `sync_legacy_user_files` 的路径可注入版本：单测用临时目录，避免污染真实 `~/Documents`。
fn sync_legacy_user_files_at(
    user_root: &Path,
    legacy_dir: &Path,
    app_root: &Path,
    allow_app_fallback: bool,
) -> Result<(), String> {
    for (name, default_content) in [
        ("user.css", DEFAULT_USER_CSS),
        ("keybindings.json", DEFAULT_KEYBINDINGS),
    ] {
        let target = user_root.join(name);
        let candidate = if legacy_dir.join(name).is_file() {
            Some(legacy_dir.join(name))
        } else if allow_app_fallback && app_root.join(name).is_file() {
            Some(app_root.join(name))
        } else {
            None
        };
        let Some(src) = candidate else { continue };

        let src_text = fs::read_to_string(&src).unwrap_or_default();
        let target_text = fs::read_to_string(&target).unwrap_or_default();
        let untouched = target_text.trim().is_empty() || target_text == default_content;
        let is_user_content = !src_text.trim().is_empty() && src_text != default_content;
        if untouched && is_user_content {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
            }
            fs::write(&target, &src_text)
                .map_err(|e| format!("Failed to migrate {}: {}", name, e))?;
        }
    }

    // 一次性备份：主题迁移与本函数都已读取完毕，删除目录
    let _ = fs::remove_dir_all(legacy_dir);
    Ok(())
}

/// 技能提示词文件名只允许 basename，且必须是 Markdown 文件。
fn safe_skill_file_name(name: &str) -> Result<String, String> {
    let clean = Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| "Invalid skill file name".to_string())?;
    if clean.is_empty() || clean.starts_with('.') {
        return Err("Invalid skill file name".to_string());
    }
    if !(clean.ends_with(".md") || clean.ends_with(".markdown")) {
        return Err("Skill file must end with .md or .markdown".to_string());
    }
    Ok(clean)
}

/// 校验技能清单（纯 JSON，便于单测；不读写文件系统）。
fn validate_skills_manifest(value: &serde_json::Value) -> Result<(), String> {
    let skills = value
        .get("skills")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "skills 必须是数组".to_string())?;
    let mut ids: HashSet<String> = HashSet::new();
    let mut files: HashSet<String> = HashSet::new();
    for (i, skill) in skills.iter().enumerate() {
        let id = skill
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("第 {} 个技能缺少 id", i + 1))?;
        if !ids.insert(id.to_string()) {
            return Err(format!("技能 ID 重复：{id}"));
        }
        let name = skill
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("技能「{id}」缺少名称"))?;
        let file = skill
            .get("file")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("技能「{name}」缺少提示词文件"))?;
        let clean = safe_skill_file_name(file)?;
        if clean != file.trim() {
            return Err(format!("提示词文件名不能包含路径分隔符：{file}"));
        }
        if !files.insert(clean.clone()) {
            return Err(format!("提示词文件被多个技能重复引用：{clean}"));
        }
    }
    if let Some(hidden) = value.get("hiddenIds") {
        let ids = hidden
            .as_array()
            .ok_or_else(|| "hiddenIds 必须是数组".to_string())?;
        if ids.iter().any(|v| !v.is_string()) {
            return Err("hiddenIds 只能包含字符串".to_string());
        }
    }
    Ok(())
}

/// 合并内置技能与用户技能清单。
///
/// 规则：
/// - `hiddenIds` 里的内置技能不再恢复（用户删除 / 改 ID 后生效）；
/// - `customized: true` 的同 ID 条目保留用户版本，且不复制内置 `.md`；
/// - 其余内置技能用新版覆盖，与旧行为一致；
/// - 用户自建（id 不在内置列表）的技能原样保留。
///
/// 返回 `(合并后的清单, 需要从内置目录复制的提示词文件)`。
fn merge_skill_manifests(
    builtin: &serde_json::Value,
    user: &serde_json::Value,
) -> (serde_json::Value, Vec<String>) {
    let hidden: Vec<&str> = user
        .get("hiddenIds")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let user_skills = user
        .get("skills")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let builtin_skills = builtin
        .get("skills")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let builtin_ids: HashSet<String> = builtin_skills
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(String::from))
        .collect();

    let mut merged_skills: Vec<serde_json::Value> = Vec::new();
    let mut copy_files: Vec<String> = Vec::new();

    for builtin_skill in &builtin_skills {
        let id = builtin_skill
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if hidden.contains(&id) {
            continue;
        }
        let customized = user_skills.iter().find(|s| {
            s.get("id").and_then(|v| v.as_str()) == Some(id)
                && s.get("customized").and_then(|v| v.as_bool()) == Some(true)
        });
        if let Some(custom) = customized {
            merged_skills.push(custom.clone());
            continue;
        }
        merged_skills.push(builtin_skill.clone());
        if let Some(file) = builtin_skill.get("file").and_then(|v| v.as_str()) {
            copy_files.push(file.to_string());
        }
    }

    for skill in &user_skills {
        let id = skill.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if hidden.contains(&id) || builtin_ids.contains(id) {
            continue;
        }
        merged_skills.push(skill.clone());
    }

    let mut merged = builtin.clone();
    merged["skills"] = serde_json::Value::Array(merged_skills);
    merged["hiddenIds"] = user
        .get("hiddenIds")
        .cloned()
        .unwrap_or_else(|| serde_json::json!([]));
    (merged, copy_files)
}

/// 将内置技能从应用目录同步到用户文档目录。
/// - 首次运行：全量复制
/// - 版本更新：覆盖未被用户改过的内置技能，合并 manifest（保留用户改动）
fn sync_builtin_skills() -> Result<(), String> {
    let app_root = get_app_root()?;
    let builtin_dir = app_root.join("skills");
    let user_dir = get_user_skills_dir()?;

    if !builtin_dir.exists() {
        return Ok(()); // 开发模式或资源未解包，跳过
    }

    fs::create_dir_all(&user_dir)
        .map_err(|e| format!("Failed to create user skills dir: {}", e))?;

    let builtin_manifest_path = builtin_dir.join("skills.json");
    if !builtin_manifest_path.exists() {
        return Ok(());
    }

    let builtin_manifest_str = fs::read_to_string(&builtin_manifest_path)
        .map_err(|e| format!("Failed to read builtin skills.json: {}", e))?;
    let builtin_manifest: serde_json::Value = serde_json::from_str(&builtin_manifest_str)
        .map_err(|e| format!("Failed to parse builtin skills.json: {}", e))?;
    let builtin_version = builtin_manifest["version"].as_i64().unwrap_or(0);

    let user_manifest_path = user_dir.join("skills.json");
    if !user_manifest_path.exists() {
        // 首次安装：复制所有内置技能文件 + manifest
        if let Ok(entries) = fs::read_dir(&builtin_dir) {
            for entry in entries.flatten() {
                let file_name = entry.file_name();
                let _ = fs::copy(entry.path(), user_dir.join(&file_name));
            }
        }
        return Ok(());
    }

    // 已有用户目录：比较版本号
    let user_manifest_str = fs::read_to_string(&user_manifest_path)
        .map_err(|e| format!("Failed to read user skills.json: {}", e))?;
    let user_manifest: serde_json::Value = serde_json::from_str(&user_manifest_str)
        .map_err(|e| format!("Failed to parse user skills.json: {}", e))?;
    let user_version = user_manifest["version"].as_i64().unwrap_or(0);

    if builtin_version == user_version {
        return Ok(()); // 版本一致，无需同步
    }

    let (merged, copy_files) = merge_skill_manifests(&builtin_manifest, &user_manifest);

    // 只覆盖未被用户改过、且未被隐藏的内置技能文件
    for file in copy_files {
        let src = builtin_dir.join(&file);
        let dst = user_dir.join(&file);
        if src.exists() {
            let _ = fs::copy(&src, &dst);
        }
    }

    fs::write(
        &user_manifest_path,
        serde_json::to_string_pretty(&merged).unwrap_or_default(),
    )
    .map_err(|e| format!("Failed to write merged skills.json: {}", e))?;

    Ok(())
}

/// 递归复制：只写目标中不存在的文件，绝不覆盖用户已有/已修改的内容
/// 递归复制内置模板；**同名文件覆盖**。
/// 策略变更（2026-11-04）：内置模板随应用更新覆盖用户目录中的同名副本，
/// 避免旧版示例长期残留；用户自建的其他文件名不受影响。
fn copy_builtin_templates(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Failed to create {}: {}", dst.display(), e))?;
    let entries = fs::read_dir(src).map_err(|e| format!("Failed to read {}: {}", src.display(), e))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let target = dst.join(entry.file_name());
        if path.is_dir() {
            copy_builtin_templates(&path, &target)?;
        } else {
            fs::copy(&path, &target)
                .map_err(|e| format!("Failed to copy {}: {}", path.display(), e))?;
        }
    }
    Ok(())
}

/// 内置模板树指纹：文件相对路径 + 内容一起哈希。
/// 版本号不变但模板内容更新时也能触发同步（例如本版 Slide-Template 改名重写）。
fn template_tree_fingerprint(dir: &Path) -> Result<String, String> {
    fn walk(dir: &Path, base: &Path, hasher: &mut Sha256) -> Result<(), String> {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .map_err(|e| format!("Failed to read {}: {}", dir.display(), e))?
            .flatten()
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let rel = path.strip_prefix(base).unwrap_or(&path);
            if path.is_dir() {
                walk(&path, base, hasher)?;
            } else {
                hasher.update(b"F");
                hasher.update(rel.to_string_lossy().as_bytes());
                let bytes = fs::read(&path)
                    .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
                hasher.update((bytes.len() as u64).to_le_bytes());
                hasher.update(bytes);
            }
        }
        Ok(())
    }

    let mut hasher = Sha256::new();
    walk(dir, dir, &mut hasher)?;
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect())
}

/// 将内置模板同步到用户文档目录（~/Documents/yizimarkdown/templates/），
/// 使模板与 skills 一样不受卸载/重装影响。
/// - 首次运行、应用版本变化、或**内置模板内容变化**时同步（用 templates.json 记录版本 + 指纹）
/// - 同名内置模板**覆盖**用户副本；用户自建的其他文件名保留
/// - 旧版内置模板（`Slide-Template-new.md`）在同步时删除
fn sync_builtin_templates() -> Result<(), String> {
    let builtin_dir = get_builtin_templates_dir()?;
    if !builtin_dir.is_dir() {
        return Ok(()); // 资源未解包（如未打包运行），跳过
    }
    let user_dir = get_user_templates_dir()?;
    fs::create_dir_all(&user_dir)
        .map_err(|e| format!("Failed to create user templates dir: {}", e))?;

    let current = env!("CARGO_PKG_VERSION");
    let fingerprint = template_tree_fingerprint(&builtin_dir)?;
    let marker = user_dir.join("templates.json");
    let saved = fs::read_to_string(&marker)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let synced_version = saved
        .as_ref()
        .and_then(|v| v["syncedVersion"].as_str());
    let synced_hash = saved.as_ref().and_then(|v| v["templateHash"].as_str());
    if synced_version == Some(current) && synced_hash == Some(fingerprint.as_str()) {
        return Ok(()); // 本版本且模板未变化
    }

    copy_builtin_templates(&builtin_dir, &user_dir)?;

    // 旧版内置模板：改名前的 `Slide-Template-new.md`，不再随包发布。
    let legacy = user_dir.join("Slide-Template-new.md");
    if legacy.is_file() {
        let _ = fs::remove_file(&legacy);
    }

    let _ = fs::write(
        &marker,
        serde_json::to_string_pretty(&serde_json::json!({
            "syncedVersion": current,
            "templateHash": fingerprint,
        }))
        .unwrap_or_default(),
    );
    Ok(())
}

const DEFAULT_USER_CSS: &str = r#"/* YiziMarkdown 用户自定义样式 */
/* 此文件中的样式会加载在所有主题之后，优先级最高 */
/* 你可以在这里微调字号、行距、隐藏元素等 */

/* 示例：调整预览区行距 */
/* .editor-content p { line-height: 2.0; } */
"#;

const DEFAULT_KEYBINDINGS: &str = r#"{
  "ctrl+n": "newFile",
  "ctrl+o": "openFile",
  "ctrl+s": "save",
  "ctrl+shift+s": "saveAs",
  "ctrl+w": "closeTab",
  "ctrl+h": "exportHtml",
  "ctrl+m": "exportMd",
  "ctrl+z": "undo",
  "ctrl+y": "redo",
  "ctrl+f": "search",
  "ctrl+\\": "toggleSidebar",
  "ctrl+b": "bold",
  "ctrl+i": "italic",
  "ctrl+-": "strikethrough",
  "ctrl++": "inlineCode",
  "ctrl+1": "heading1",
  "ctrl+2": "heading2",
  "ctrl+3": "heading3",
  "ctrl+.": "unorderedList",
  "ctrl+0": "orderedList",
  "ctrl+'": "blockquote",
  "ctrl+k": "link",
  "ctrl+`": "codeBlock",
  "ctrl+t": "table",
  "ctrl+l": "horizontalRule",
  "f1": "toggleTheme",
  "f2": "viewCycle",
  "f12": "toggleDevtools"
}"#;

/// 获取应用目录结构路径（供前端调用）
#[tauri::command]
fn get_config_dir() -> Result<serde_json::Value, String> {
    let root = get_app_root()?;
    ensure_app_structure(&root)?;

    serde_json::json!({
        "appDir": root.to_string_lossy(),
        "userConfigDir": get_user_config_dir()?.to_string_lossy(),
        // 用户主题层：自建主题放 custom/，改过的内置主题放 overrides/
        "themesDir": get_user_themes_dir()?.to_string_lossy(),
        "builtinThemesDir": theme_layer::get_builtin_themes_dir()?.to_string_lossy(),
        // 模板已迁到用户文档目录（模板内的相对图片路径以此为基准）
        "templatesDir": get_user_templates_dir()?.to_string_lossy(),
        "userCssPath": get_user_css_path()?.to_string_lossy(),
        "keybindingsPath": get_keybindings_path()?.to_string_lossy(),
    })
    .to_string()
    .parse::<serde_json::Value>()
    .map_err(|e| e.to_string())
}

// ===== 主题管理 =====
// 主题命令实现见 theme_layer.rs（内置只读 + 用户层合并、hash 比对、一次性迁移）。
// 这里保留旧命令名以兼容前端：list_themes / read_theme_css / read_theme_json。

// ===== user.css =====

#[tauri::command]
fn read_user_css() -> Result<String, String> {
    let path = get_user_css_path()?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read user.css: {}", e))
}

#[tauri::command]
fn write_user_css(content: String) -> Result<(), String> {
    let path = get_user_css_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create user.css dir: {}", e))?;
    }
    fs::write(&path, &content)
        .map_err(|e| format!("Failed to write user.css: {}", e))
}


// ===== welcome.md =====

#[tauri::command]
fn read_welcome() -> Result<String, String> {
    let root = get_app_root()?;
    let path = root.join("welcome.md");
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read welcome.md: {}", e))
}

// ===== readme.md =====

#[tauri::command]
fn read_readme() -> Result<String, String> {
    let root = get_app_root()?;
    let path = root.join("readme.md");
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read readme.md: {}", e))
}


// ===== help.md =====

#[tauri::command]
fn read_help() -> Result<String, String> {
    let root = get_app_root()?;
    let path = root.join("help.md");
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read help.md: {}", e))
}

/// 获取应用版本号
#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

// ===== 手动更新检查（macOS / 便携版）=====
//
// 为什么需要单独一条命令：官方 updater 只能「查 + 下 + 装」，而 macOS 与便携版
// 恰恰**装不了**（清单里没有 darwin 资源；便携版没有安装目录可覆盖）。但它们仍然
// 应该知道「有新版本了」——用户自己下载替换就行。
//
// 这里只读 latest.json 的 version / notes / pub_date 三个字段，**不碰**平台资源、
// 不做签名校验、不下载任何东西。请求放 Rust 而不是前端 fetch：
//   · 抓的是 GitHub Release 资源，跨域头不受我们控制；Rust 侧没有 CORS 问题
//   · 端点直接读 tauri.conf.json 的 plugins.updater.endpoints，与自动更新同源，
//     不会出现「自动更新指向 A、手动检查指向 B」

/// 清单端点兜底：配置缺失时也能提示（GitHub Release 的固定入口）
const UPDATE_MANIFEST_FALLBACK: &str =
    "https://github.com/laoduu/YiziMarkdown/releases/latest/download/latest.json";

/// 清单里与「手动更新提示」相关的字段。刻意不含 platforms：
/// 我们不给这些平台装包，拿到资源地址只会诱使界面画一个装不了的按钮。
#[derive(Debug, Clone, Serialize, PartialEq)]
struct ManualUpdateInfo {
    version: String,
    notes: String,
    date: Option<String>,
}

/// 解析 latest.json → 提示所需字段（纯函数，便于单测）
fn manual_update_from_manifest(value: &serde_json::Value) -> Result<ManualUpdateInfo, String> {
    let version = value
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "manifest: missing version".to_string())?;
    // 清单允许写 "v1.0.0"，界面统一按不带 v 的形态展示与比较（与 lib/update.ts 一致）
    let version = version
        .strip_prefix('v')
        .or_else(|| version.strip_prefix('V'))
        .unwrap_or(version)
        .to_string();
    Ok(ManualUpdateInfo {
        version,
        notes: value
            .get("notes")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        date: value
            .get("pub_date")
            .and_then(|v| v.as_str())
            .map(str::to_string),
    })
}

/// 自动更新用的清单地址（plugins.updater.endpoints 的第一项）
fn updater_endpoint(app: &tauri::AppHandle) -> String {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.as_array())
        .and_then(|list| list.iter().find_map(|v| v.as_str()))
        .map(str::to_string)
        .unwrap_or_else(|| UPDATE_MANIFEST_FALLBACK.to_string())
}

/// 只查版本、不安装：给 macOS / 便携版启动时的「有新版本，请手动下载」用。
#[tauri::command]
async fn check_manual_update(app: tauri::AppHandle) -> Result<ManualUpdateInfo, String> {
    let url = updater_endpoint(&app);
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        // GitHub 对没有 UA 的匿名请求越来越挑剔，带上产品名与版本便于排查
        .user_agent(concat!("YiziMarkdown/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("read response failed: {e}"))?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("parse manifest failed: {e}"))?;
    manual_update_from_manifest(&value)
}

/// 获取当前运行形态，决定这个 exe 能不能走官方 updater
///
/// - `nsis`：NSIS 安装版 —— updater 唯一支持的目标（安装包会装回同一目录）
/// - `msi`：MSI 安装版 —— MSI 线已废弃，**必须单独识别出来**：NSIS 安装包按用户级装到
///   `%LOCALAPPDATA%`，若对 MSI 版放行，用户会被装成第二份而不是被更新
/// - `portable`：便携版或无法确认 —— 不在卸载注册表里，无法被覆盖更新
///
/// 判定不只看注册表有没有键，还要**当前 exe 确实跑在那个安装目录里**：同一台机器可能既装
/// 过安装版、又跑着别处的便携版副本，只认注册表就会更新错目标。
///
/// **判定顺序：MSI 优先于 NSIS**（详见 `detect_windows_install_kind` 里的说明）——
/// 「双记录」机器上两条记录指向同一目录，先判 NSIS 会让 MSI 版被装出第二份。
#[tauri::command]
fn get_install_kind() -> String {
    #[cfg(target_os = "windows")]
    {
        detect_windows_install_kind()
    }
    #[cfg(not(target_os = "windows"))]
    {
        // macOS 只发 dmg，清单里也没有 darwin 键，一律按不可自动更新对待
        String::from("portable")
    }
}

#[cfg(target_os = "windows")]
fn detect_windows_install_kind() -> String {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    const PRODUCT_NAME: &str = "YiziMarkdown";

    // 注册表里的 InstallLocation 常带引号（"D:\Program Files\YiziMarkdown"）或尾部分隔符
    fn norm_dir(s: &str) -> String {
        s.trim()
            .trim_matches('"')
            .trim_end_matches(|c| c == '\\' || c == '/')
            .to_lowercase()
    }

    let Ok(exe) = std::env::current_exe() else {
        return String::from("portable");
    };
    let Some(parent) = exe.parent() else {
        return String::from("portable");
    };
    let exe_dir = norm_dir(&parent.to_string_lossy());

    // 1) MSI 安装版：卸载项是 GUID 键，DisplayName 才是 productName，卸载走 msiexec
    //
    // **必须先判 MSI，不能先判 NSIS**：同一台机器可能同时留着 NSIS 卸载项（旧版装的）与
    // MSI 卸载项（后来用 MSI 覆盖装过），两者的 InstallLocation 都指向同一个目录 ——
    // 谁先判谁赢。这种「双记录」机器上，目录里正在跑的副本大概率是后装的 MSI；若判成 nsis，
    // NSIS 安装包会把它装成 `%LOCALAPPDATA%` 下的**第二份**（正是本判定存在的意义）。
    // 反向误判（真 NSIS 被判成 msi）只是少提示一次更新、要求手动安装 —— 代价小得多。
    // 实测：开发机上就是这种状态（HKLM 是 MSI 0.3.3，HKCU 是 NSIS 0.3.1 的遗留）。
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        let Ok(uninstall) = RegKey::predef(hive).open_subkey_with_flags(UNINSTALL, KEY_READ) else {
            continue;
        };
        for name in uninstall.enum_keys().flatten() {
            let Ok(entry) = uninstall.open_subkey_with_flags(&name, KEY_READ) else {
                continue;
            };
            let display: String = entry.get_value("DisplayName").unwrap_or_default();
            if display != PRODUCT_NAME {
                continue;
            }
            let uninst: String = entry.get_value("UninstallString").unwrap_or_default();
            let loc: String = entry.get_value("InstallLocation").unwrap_or_default();
            if uninst.to_lowercase().contains("msiexec")
                && !loc.is_empty()
                && norm_dir(&loc) == exe_dir
            {
                return String::from("msi");
            }
        }
    }

    // 2) NSIS 安装版：卸载项的键名就是 productName，卸载器是 uninstall.exe
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let path = format!(r"{UNINSTALL}\{PRODUCT_NAME}");
        let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(&path, KEY_READ) else {
            continue;
        };
        let uninstall: String = key.get_value("UninstallString").unwrap_or_default();
        let loc: String = key.get_value("InstallLocation").unwrap_or_default();
        if uninstall.to_lowercase().contains("uninstall.exe")
            && !loc.is_empty()
            && norm_dir(&loc) == exe_dir
        {
            return String::from("nsis");
        }
    }

    String::from("portable")
}

/// 切换窗口最大化/全屏：macOS 用原生全屏，其他平台用最大化
/// 返回切换后是否处于全屏/最大化状态
#[tauri::command]
fn toggle_window_size(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let is_fs = window.is_fullscreen().map_err(|e| e.to_string())?;
        window.set_fullscreen(!is_fs).map_err(|e| e.to_string())?;
        return Ok(!is_fs);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let is_max = window.is_maximized().map_err(|e| e.to_string())?;
        if is_max {
            window.unmaximize().map_err(|e| e.to_string())?;
        } else {
            window.maximize().map_err(|e| e.to_string())?;
        }
        return Ok(!is_max);
    }
}

/// 获取当前操作系统平台（windows / macos / linux / other）
#[tauri::command]
fn get_platform() -> String {
    match std::env::consts::OS {
        "windows" => "windows".to_string(),
        "macos" => "macos".to_string(),
        "linux" => "linux".to_string(),
        other => other.to_string(),
    }
}

/// Linux 窗口图标（RGBA，≤256×256）。
///
/// 不能直接拿 `app.default_window_icon()`：`bundle.icon` 里第一个 `.png` 是
/// `icons/icon.png`（512×512），而 GDK 会把过大的窗口图标**直接丢弃** —— 实测 512×512
/// 交给 `set_icon` 后，窗口属性里根本没有 `_NET_WM_ICON`（任务栏 / 窗口切换器只看得到
/// 系统兜底图标），256 及以下则正常写入。所以这里先把源图缩到 256 以内。
///
/// 设置时机无碍：`set_icon` 走 GTK 的 `gtk_window_set_icon`，在窗口 realize 之前调用也会
/// 被记进 icon_list、realize 时写进属性（实测在 setup 阶段设置即可）。
#[cfg(target_os = "linux")]
fn linux_window_icon() -> Option<tauri::image::Image<'static>> {
    /// 窗口图标边长上限（超过这个尺寸 GDK 会丢弃）
    const MAX: u32 = 256;
    const PNG: &[u8] = include_bytes!("../icons/icon.png");

    let img = image::load_from_memory(PNG).ok()?.to_rgba8();
    let (w, h) = (img.width(), img.height());
    if w <= MAX && h <= MAX {
        return Some(tauri::image::Image::new_owned(img.into_raw(), w, h));
    }

    let scale = MAX as f32 / w.max(h) as f32;
    let tw = ((w as f32 * scale).round() as u32).max(1);
    let th = ((h as f32 * scale).round() as u32).max(1);
    let rgba = image::imageops::resize(&img, tw, th, image::imageops::FilterType::Lanczos3);
    Some(tauri::image::Image::new_owned(rgba.into_raw(), tw, th))
}

/// 在新窗口中用 YiziMarkdown 自身打开指定文件
#[tauri::command]
fn open_in_app(file_path: String) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to get exe path: {}", e))?;
    Command::new(&exe)
        .arg(&file_path)
        .spawn()
        .map_err(|e| format!("Failed to launch: {}", e))?;
    Ok(())
}

/// 在系统默认浏览器中打开 URL
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    open::that(&url).map_err(|e| format!("Failed to open URL: {}", e))
}

// ===== 模板管理 =====

/// 只接受文件名，防止路径穿越
fn safe_file_name(name: &str) -> Result<String, String> {
    let clean = Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| "Invalid template name".to_string())?;
    if clean.is_empty() || clean.starts_with('.') {
        return Err("Invalid template name".to_string());
    }
    Ok(clean)
}

/// 列出模板：用户文档目录优先（卸载/重装后仍保留），缺失时回退到内置模板目录
#[tauri::command]
fn list_templates() -> Result<Vec<String>, String> {
    let user_dir = get_user_templates_dir()?;
    let dir = if user_dir.is_dir() {
        user_dir
    } else {
        get_builtin_templates_dir()?
    };
    if !dir.is_dir() {
        return Ok(vec![]);
    }

    // 模板取常见的 Markdown 扩展名（与文件关联 / 打开对话框保持同一份清单）
    let md_suffixes: Vec<String> = MD_EXTENSIONS.iter().map(|e| format!(".{}", e)).collect();
    let mut templates: Vec<String> = fs::read_dir(&dir)
        .map_err(|e| format!("Failed to read templates dir: {}", e))?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| {
            let lower = n.to_lowercase();
            md_suffixes.iter().any(|suffix| lower.ends_with(suffix.as_str()))
        })
        .collect();
    templates.sort();
    Ok(templates)
}

#[tauri::command]
fn read_template(name: String) -> Result<String, String> {
    let clean = safe_file_name(&name)?;
    for dir in [get_user_templates_dir()?, get_builtin_templates_dir()?] {
        let path = dir.join(&clean);
        if path.is_file() {
            return fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read template: {}", e));
        }
    }
    Err(format!("Template not found: {}", clean))
}

/// 新建/编辑模板：一律写入用户文档目录（卸载重装不丢），不再写安装目录
#[tauri::command]
fn write_template(name: String, content: String) -> Result<(), String> {
    let clean = safe_file_name(&name)?;
    let dir = get_user_templates_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create templates dir: {}", e))?;
    fs::write(dir.join(&clean), content).map_err(|e| format!("Failed to write template: {}", e))
}

/// 删除用户模板。只作用于用户文档目录，内置模板资源本身不动；
/// 若同名内置模板仍存在，下次同步可能重新生成用户副本（避免改坏安装目录）。
#[tauri::command]
fn delete_template(name: String) -> Result<(), String> {
    let clean = safe_file_name(&name)?;
    let dir = get_user_templates_dir()?;
    let path = dir.join(&clean);
    if !path.is_file() {
        return Err(format!("Template not found: {}", clean));
    }
    fs::remove_file(&path).map_err(|e| format!("Failed to delete template: {}", e))
}

// ===== AI Skills 技能 =====

/// 读取 skills/skills.json（技能清单），原样返回 JSON 字符串。
/// 优先从用户文档目录读取，dev 模式 fallback 到项目根目录。
#[tauri::command]
fn list_skills() -> Result<String, String> {
    // 主路径：用户文档目录
    if let Ok(user_dir) = get_user_skills_dir() {
        let path = user_dir.join("skills.json");
        if path.exists() {
            return fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read skills.json: {}", e));
        }
    }
    // 开发模式 fallback：技能文件在项目根目录
    if let Some(project_root) = get_dev_project_root() {
        let dev_path = project_root.join("skills").join("skills.json");
        if dev_path.exists() {
            return fs::read_to_string(&dev_path)
                .map_err(|e| format!("Failed to read skills.json: {}", e));
        }
    }
    Ok(r#"{"version":1,"skills":[]}"#.to_string())
}

/// 读取 skills/ 目录下的技能文件（.md 提示词等）。
/// 优先从用户文档目录读取，dev 模式 fallback 到项目根目录。
#[tauri::command]
fn read_skill_file(file_name: String) -> Result<String, String> {
    // 仅允许文件名，防止路径穿越
    let clean = Path::new(&file_name)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| "Invalid skill file name".to_string())?;

    // 主路径：用户文档目录
    if let Ok(user_dir) = get_user_skills_dir() {
        let path = user_dir.join(&clean);
        if path.exists() {
            return fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read skill file: {}", e));
        }
    }
    // 开发模式 fallback：技能文件在项目根目录
    if let Some(project_root) = get_dev_project_root() {
        let dev_path = project_root.join("skills").join(&clean);
        if dev_path.exists() {
            return fs::read_to_string(&dev_path)
                .map_err(|e| format!("Failed to read skill file: {}", e));
        }
    }
    Err(format!("Skill file not found: {}", clean))
}

/// 写回技能清单（用户文档目录）。前端负责合并内容，后端只做结构校验与落盘。
#[tauri::command]
fn write_skills_manifest(manifest: String) -> Result<(), String> {
    let value: serde_json::Value = serde_json::from_str(&manifest)
        .map_err(|e| format!("Failed to parse skills manifest: {}", e))?;
    validate_skills_manifest(&value)?;
    let dir = get_user_skills_dir()?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create user skills dir: {}", e))?;
    fs::write(
        dir.join("skills.json"),
        serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("Failed to write skills.json: {}", e))
}

/// 写入单个技能提示词正文（用户文档目录）。
#[tauri::command]
fn write_skill_file(file_name: String, content: String) -> Result<(), String> {
    let clean = safe_skill_file_name(&file_name)?;
    let dir = get_user_skills_dir()?;
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create user skills dir: {}", e))?;
    fs::write(dir.join(&clean), content)
        .map_err(|e| format!("Failed to write skill file: {}", e))
}

/// 删除用户目录中的技能提示词文件；文件已不存在视为成功。
#[tauri::command]
fn delete_skill_file(file_name: String) -> Result<(), String> {
    let clean = safe_skill_file_name(&file_name)?;
    let dir = get_user_skills_dir()?;
    let path = dir.join(&clean);
    if path.is_file() {
        fs::remove_file(&path)
            .map_err(|e| format!("Failed to delete skill file: {}", e))?;
    }
    Ok(())
}

/// 获取 skill-guide.md 的完整路径（供前端打开说明文档）
#[tauri::command]
fn get_skill_guide_path() -> Result<String, String> {
    let root = get_app_root()?;
    let path = root.join("skill-guide.md");
    if path.exists() {
        return Ok(path.to_string_lossy().to_string());
    }
    // 开发模式 fallback
    if let Some(project_root) = get_dev_project_root() {
        let dev_path = project_root.join("skill-guide.md");
        if dev_path.exists() {
            return Ok(dev_path.to_string_lossy().to_string());
        }
    }
    Err("skill-guide.md not found".to_string())
}

// ===== 快捷键配置 =====

#[tauri::command]
fn read_keybindings() -> Result<String, String> {
    let path = get_keybindings_path()?;
    if !path.exists() {
        return Ok(DEFAULT_KEYBINDINGS.to_string());
    }
    fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read keybindings: {}", e))
}

#[tauri::command]
fn write_keybindings(content: String) -> Result<(), String> {
    let path = get_keybindings_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create keybindings dir: {}", e))?;
    }
    fs::write(&path, &content)
        .map_err(|e| format!("Failed to write keybindings: {}", e))
}

// ===== 入口 =====


// ===== 文件关联 (.md) =====

/// Linux: 通过 xdg-mime 设置 / 取消默认处理器（见模块头注释）
#[cfg(target_os = "linux")]
mod linux_file_assoc;

/// macOS: 通过 LaunchServices 设置/取消 .md 默认处理器
#[cfg(target_os = "macos")]
mod macos_file_assoc {
    use std::ffi::c_char;

    const APP_BUNDLE_ID: &str = "com.yizimarkdown.editor";
    const MARKDOWN_UTI: &str = "net.daringfireball.markdown";
    const EPUB_UTI: &str = "org.idpf.epub-container";
    const TEXT_EDIT_BUNDLE_ID: &str = "com.apple.TextEdit";
    const BOOKS_BUNDLE_ID: &str = "com.apple.iBooksX";
    const KCF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const KLS_ROLES_ALL: u32 = 0xFFFF_FFFF;

    #[link(name = "CoreFoundation", kind = "framework")]
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const std::ffi::c_void,
            cstr: *const c_char,
            encoding: u32,
        ) -> *const std::ffi::c_void;
        fn CFStringGetLength(cf: *const std::ffi::c_void) -> isize;
        fn CFStringGetCString(
            cf: *const std::ffi::c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFRelease(cf: *const std::ffi::c_void);
        fn LSSetDefaultRoleHandlerForContentType(
            content_type: *const std::ffi::c_void,
            role: u32,
            handler_bundle_id: *const std::ffi::c_void,
        ) -> i32;
        fn LSCopyDefaultRoleHandlerForContentType(
            content_type: *const std::ffi::c_void,
            role: u32,
        ) -> *const std::ffi::c_void;
        fn LSCopyAllRoleHandlersForContentType(
            content_type: *const std::ffi::c_void,
            role: u32,
        ) -> *const std::ffi::c_void;
        fn CFArrayGetCount(array: *const std::ffi::c_void) -> isize;
        fn CFArrayGetValueAtIndex(array: *const std::ffi::c_void, index: isize) -> *const std::ffi::c_void;
    }

    fn cfstring(s: &str) -> Result<*const std::ffi::c_void, String> {
        let cstr = std::ffi::CString::new(s).map_err(|_| "invalid string".to_string())?;
        let ptr = unsafe {
            CFStringCreateWithCString(std::ptr::null(), cstr.as_ptr(), KCF_STRING_ENCODING_UTF8)
        };
        if ptr.is_null() {
            Err("CFStringCreateWithCString failed".to_string())
        } else {
            Ok(ptr)
        }
    }

    fn cfstring_to_string(cf: *const std::ffi::c_void) -> String {
        unsafe {
            let len = CFStringGetLength(cf);
            if len < 0 {
                return String::new();
            }
            let capacity = (len as usize) * 4 + 1;
            let mut buf = vec![0u8; capacity];
            let ok = CFStringGetCString(
                cf,
                buf.as_mut_ptr() as *mut c_char,
                capacity as isize,
                KCF_STRING_ENCODING_UTF8,
            );
            if ok == 0 {
                return String::new();
            }
            let cstr = std::ffi::CStr::from_ptr(buf.as_ptr() as *const c_char);
            cstr.to_string_lossy().into_owned()
        }
    }

    fn set_default_for(uti_str: &str, yes: bool, fallback: &str) -> Result<bool, String> {
        let uti = cfstring(uti_str)?;
        let handler = cfstring(if yes { APP_BUNDLE_ID } else { fallback })?;
        let status = unsafe { LSSetDefaultRoleHandlerForContentType(uti, KLS_ROLES_ALL, handler) };
        unsafe {
            CFRelease(uti);
            CFRelease(handler);
        }
        if status == 0 {
            Ok(true)
        } else {
            Err(format!("LSSetDefaultRoleHandlerForContentType failed: {}", status))
        }
    }

    fn is_default_for(uti_str: &str) -> Result<bool, String> {
        let uti = cfstring(uti_str)?;
        let handler = unsafe { LSCopyDefaultRoleHandlerForContentType(uti, KLS_ROLES_ALL) };
        unsafe { CFRelease(uti) };
        if handler.is_null() {
            return Ok(false);
        }
        let bundle_id = cfstring_to_string(handler);
        unsafe { CFRelease(handler) };
        Ok(bundle_id == APP_BUNDLE_ID)
    }

    /// 找一个不是本应用的处理器，用于取消 EPUB 关联时恢复系统默认。
    /// 优先恢复到关联到该 UTI 的其它应用（常见是 Apple Books）。
    fn other_epub_handler() -> Option<String> {
        let uti = cfstring(EPUB_UTI).ok()?;
        let handlers = unsafe { LSCopyAllRoleHandlersForContentType(uti, KLS_ROLES_ALL) };
        unsafe { CFRelease(uti) };
        if handlers.is_null() {
            return None;
        }
        let count = unsafe { CFArrayGetCount(handlers) };
        let mut found = None;
        for i in 0..count {
            let item = unsafe { CFArrayGetValueAtIndex(handlers, i) };
            if item.is_null() {
                continue;
            }
            let bundle_id = cfstring_to_string(item);
            if !bundle_id.is_empty() && bundle_id != APP_BUNDLE_ID {
                found = Some(bundle_id);
                break;
            }
        }
        unsafe { CFRelease(handlers) };
        found
    }

    pub fn set_default(yes: bool) -> Result<bool, String> {
        set_default_for(MARKDOWN_UTI, yes, TEXT_EDIT_BUNDLE_ID)
    }

    pub fn is_default() -> Result<bool, String> {
        is_default_for(MARKDOWN_UTI)
    }

    pub fn set_epub_default(yes: bool) -> Result<bool, String> {
        let fallback = if yes {
            BOOKS_BUNDLE_ID.to_string()
        } else {
            other_epub_handler().unwrap_or_else(|| BOOKS_BUNDLE_ID.to_string())
        };
        set_default_for(EPUB_UTI, yes, &fallback)
    }

    pub fn is_epub_default() -> Result<bool, String> {
        is_default_for(EPUB_UTI)
    }
}

/// 关联到「Markdown 编辑器」的扩展名。
///
/// · Windows：逐个写 `HKCU\Software\Classes\.<ext>`（本文件的注册代码用）
/// · macOS：进 `tauri.conf.json` 的 ext 列表 → Info.plist 的文档类型
/// · Linux：由 shared-mime-info 把 `.md/.markdown/.mkd` 映射到 `text/markdown`，
///   其余扩展名系统没有映射，声明了也不会生效（保留在列表里只为跨平台一致）
#[allow(dead_code)] // 仅 Windows 分支使用；其它平台编译时保留定义避免 cfg 噪音
const MD_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn"];

/// 注册 .md 文件关联到当前 exe（Windows 写注册表 / macOS 用 LaunchServices）
#[tauri::command]
fn associate_md_files() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("Failed to get exe path: {}", e))?;
        let exe_dir = exe_path.parent().unwrap_or(Path::new(".")).to_string_lossy().to_string();

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 1. 注册自定义类型 "YiziMarkdown.md"
        let (type_key, _) = hkcu.create_subkey(r"Software\Classes\YiziMarkdown.md")
            .map_err(|e| format!("Failed to create type key: {}", e))?;
        type_key.set_value("", &"Markdown File")
            .map_err(|e| format!("Failed to set type default: {}", e))?;
        type_key.set_value("DefaultIcon", &format!(r#"{}\md-icon.ico,0"#, exe_dir))
            .map_err(|e| format!("Failed to set icon: {}", e))?;

        // shell\open\command
        let (cmd_key, _) = type_key.create_subkey(r"shell\open\command")
            .map_err(|e| format!("Failed to create command key: {}", e))?;
        cmd_key.set_value("", &format!(r#""{}" "%1""#, exe_path.to_string_lossy()))
            .map_err(|e| format!("Failed to set command: {}", e))?;

        // 2. 将常见 Markdown 扩展名都指向同一个类型
        for ext in MD_EXTENSIONS {
            let (ext_key, _) = hkcu.create_subkey(format!(r"Software\Classes\.{}", ext))
                .map_err(|e| format!("Failed to create .{} key: {}", ext, e))?;
            ext_key.set_value("", &"YiziMarkdown.md")
                .map_err(|e| format!("Failed to set .{} handler: {}", ext, e))?;
        }

        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::set_default(true);
    }

    #[cfg(target_os = "linux")]
    {
        linux_file_assoc::set_default(true, linux_file_assoc::MD_MIMES)?;
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Err("File association is only supported on Windows, macOS and Linux".to_string());
    }
}

/// 取消 .md 文件关联（恢复系统默认）
#[tauri::command]
fn disassociate_md_files() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 删除自定义类型（递归）
        let _ = hkcu.delete_subkey_all(r"Software\Classes\YiziMarkdown.md");

        // 恢复所有 Markdown 扩展名为系统默认（删除 HKCU 中的覆盖即可）
        for ext in MD_EXTENSIONS {
            let _ = hkcu.delete_subkey(format!(r"Software\Classes\.{}", ext));
        }

        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::set_default(false);
    }

    #[cfg(target_os = "linux")]
    {
        linux_file_assoc::set_default(false, linux_file_assoc::MD_MIMES)?;
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Err("File association is only supported on Windows, macOS and Linux".to_string());
    }
}

/// 检查当前是否已注册为 .md 默认编辑器
#[tauri::command]
fn is_md_associated() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 1) 注册的命令必须仍指向当前 exe：便携版换目录 / 升级换文件名后这里会失败，
        //    前端据此在启动时重放一次关联（见 App.tsx 的 assocAppliedVersion 自愈）。
        let Ok(exe) = std::env::current_exe() else {
            return Ok(false);
        };
        let exe = exe.to_string_lossy().to_lowercase();
        let command_ok = hkcu
            .open_subkey(r"Software\Classes\YiziMarkdown.md\shell\open\command")
            .and_then(|k| k.get_value::<String, _>(""))
            .map(|v| v.to_lowercase().contains(&exe))
            .unwrap_or(false);
        if !command_ok {
            return Ok(false);
        }

        // 2) 常见 Markdown 扩展名必须全部指向本应用的类型
        for ext in MD_EXTENSIONS {
            let ok = hkcu
                .open_subkey(format!(r"Software\Classes\.{}", ext))
                .and_then(|k| k.get_value::<String, _>(""))
                .map(|v| v == "YiziMarkdown.md")
                .unwrap_or(false);
            if !ok {
                return Ok(false);
            }
        }

        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::is_default();
    }

    #[cfg(target_os = "linux")]
    {
        return Ok(linux_file_assoc::is_default(linux_file_assoc::MD_MIMES));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Ok(false);
    }
}




/// 注册 .epub 文件关联到当前 exe（Windows 写注册表 / macOS 用 LaunchServices）
#[tauri::command]
fn associate_epub_files() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("Failed to get exe path: {}", e))?;
        let exe_dir = exe_path.parent().unwrap_or(Path::new(".")).to_string_lossy().to_string();

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 先记住用户原有的 .epub 处理器，取消关联时原样恢复（不粗暴删除扩展名覆盖）
        let previous = hkcu
            .open_subkey(r"Software\Classes\.epub")
            .and_then(|k| k.get_value::<String, _>(""))
            .ok()
            .filter(|v| v != "YiziMarkdown.epub");
        if let Some(prev) = previous {
            if let Ok((state_key, _)) = hkcu.create_subkey(r"Software\YiziMarkdown\FileAssoc") {
                let _ = state_key.set_value("epubPrevious", &prev);
            }
        }

        let (type_key, _) = hkcu.create_subkey(r"Software\Classes\YiziMarkdown.epub")
            .map_err(|e| format!("Failed to create type key: {}", e))?;
        type_key.set_value("", &"EPUB Book")
            .map_err(|e| format!("Failed to set type default: {}", e))?;
        type_key.set_value("DefaultIcon", &format!(r#"{}\icon.ico,0"#, exe_dir))
            .map_err(|e| format!("Failed to set icon: {}", e))?;

        let (cmd_key, _) = type_key.create_subkey(r"shell\open\command")
            .map_err(|e| format!("Failed to create command key: {}", e))?;
        cmd_key.set_value("", &format!(r#""{}" "%1""#, exe_path.to_string_lossy()))
            .map_err(|e| format!("Failed to set command: {}", e))?;

        let (ext_key, _) = hkcu.create_subkey(r"Software\Classes\.epub")
            .map_err(|e| format!("Failed to create .epub key: {}", e))?;
        ext_key.set_value("", &"YiziMarkdown.epub")
            .map_err(|e| format!("Failed to set .epub handler: {}", e))?;

        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::set_epub_default(true);
    }

    #[cfg(target_os = "linux")]
    {
        linux_file_assoc::set_default(true, linux_file_assoc::EPUB_MIMES)?;
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Err("File association is only supported on Windows, macOS and Linux".to_string());
    }
}

/// 取消 .epub 文件关联（恢复系统默认阅读器）
#[tauri::command]
fn disassociate_epub_files() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 恢复关联前记录的原处理器；没有记录时才删除扩展名覆盖，回到系统默认
        let previous = hkcu
            .open_subkey(r"Software\YiziMarkdown\FileAssoc")
            .and_then(|k| k.get_value::<String, _>("epubPrevious"))
            .ok()
            .filter(|v| v != "YiziMarkdown.epub");
        match previous {
            Some(prev) => {
                if let Ok((ext_key, _)) = hkcu.create_subkey(r"Software\Classes\.epub") {
                    let _ = ext_key.set_value("", &prev);
                }
            }
            None => {
                let _ = hkcu.delete_subkey(r"Software\Classes\.epub");
            }
        }

        let _ = hkcu.delete_subkey_all(r"Software\Classes\YiziMarkdown.epub");
        let _ = hkcu.delete_subkey(r"Software\YiziMarkdown\FileAssoc");
        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::set_epub_default(false);
    }

    #[cfg(target_os = "linux")]
    {
        linux_file_assoc::set_default(false, linux_file_assoc::EPUB_MIMES)?;
        return Ok(true);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Err("File association is only supported on Windows, macOS and Linux".to_string());
    }
}

/// 检查当前是否已注册为 .epub 默认阅读器
#[tauri::command]
fn is_epub_associated() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);

        // 注册的命令必须仍指向当前 exe（便携版换目录后需要重新注册）
        let Ok(exe) = std::env::current_exe() else {
            return Ok(false);
        };
        let exe = exe.to_string_lossy().to_lowercase();
        let command_ok = hkcu
            .open_subkey(r"Software\Classes\YiziMarkdown.epub\shell\open\command")
            .and_then(|k| k.get_value::<String, _>(""))
            .map(|v| v.to_lowercase().contains(&exe))
            .unwrap_or(false);
        if !command_ok {
            return Ok(false);
        }

        if let Ok(ext_key) = hkcu.open_subkey(r"Software\Classes\.epub") {
            if let Ok(handler) = ext_key.get_value::<String, _>("") {
                return Ok(handler == "YiziMarkdown.epub");
            }
        }
        return Ok(false);
    }

    #[cfg(target_os = "macos")]
    {
        return macos_file_assoc::is_epub_default();
    }

    #[cfg(target_os = "linux")]
    {
        return Ok(linux_file_assoc::is_default(linux_file_assoc::EPUB_MIMES));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        return Ok(false);
    }
}

// ===== 命令行参数 =====

/// 应用启动状态，用于传递命令行打开的文件路径
#[derive(Default, serde::Deserialize)]
struct AppState {
    /// 命令行传入的待打开文件路径
    open_file: Option<String>,
}

/// 解析命令行参数，提取要打开的文件
fn parse_cli_args() -> Option<String> {
    std::env::args()
        .skip(1)
        .find_map(|arg| cli_arg_to_open_path(&arg))
}

/// 命令行/文件管理器传入的参数 → 本地文件路径。
///
/// 文件管理器大多按 `%F` 传本地路径，但 `%U` 或 `xdg-open` 可能传
/// `file:///home/me/文档.md` 这类 URI；这里统一解码百分号并去掉 `localhost`。
/// 以 `-` 开头的参数是应用自己的选项（如 `--no-sandbox`），不当作文件。
fn cli_arg_to_open_path(arg: &str) -> Option<String> {
    let trimmed = arg.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }

    #[allow(unused_mut)]
    let mut path = if let Some(rest) = trimmed.strip_prefix("file://") {
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        percent_decode(rest)
    } else if trimmed.contains("://") {
        // http(s) / custom scheme 不是本地文档
        return None;
    } else {
        trimmed.to_string()
    };

    // Windows 的 file URI 是 file:///C:/...，上面会得到 /C:/...；去掉多余的根斜杠。
    #[cfg(target_os = "windows")]
    if path.starts_with('/') && path.as_bytes().get(2) == Some(&b':') {
        path.remove(0);
    }

    let lower = path.to_lowercase();
    if lower.ends_with(".md")
        || lower.ends_with(".markdown")
        || lower.ends_with(".txt")
        || lower.ends_with(".epub")
    {
        Some(path)
    } else {
        None
    }
}

/// 解码 URI 里的 `%XX`（UTF-8）。非法转义原样保留，避免把一个正常路径改坏。
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2])) {
                out.push(high << 4 | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 获取启动时通过命令行传入的文件路径
#[tauri::command]
fn get_cli_open_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let state = app.state::<AppState>();
    Ok(state.open_file.clone())
}

// ===== 安装向导交接的界面语言 =====

/// 安装向导写入的一次性语言标记（NSIS installer.nsh 里的 YZ_LANG_REGKEY/VALUE 与此一致）。
/// 放在自己的子键里而不是 `Software\YiziMarkdown`：后者与 Tauri 模板的
/// `Software\<manufacturer>\<product>`（本产品 = Software\yizimarkdown）大小写不敏感地同名，
/// 卸载时的 /ifempty 清理会互相干扰。
#[cfg(target_os = "windows")]
const INSTALL_LANG_REGKEY: &str = r"Software\YiziMarkdown\Installer";
#[cfg(target_os = "windows")]
const INSTALL_LANG_REGVALUE: &str = "Language";

/// 应用支持的界面语言 —— 必须与 src/i18n/index.ts 的 LANGUAGES 逐个对齐。
/// 白名单不是多余的：注册表/命令行都是外部可写的，写进非法值会让设置面板
/// 语言下拉框选不中，不如直接忽略。
const APP_LANGUAGES: [&str; 16] = [
    "en", "zh", "zh-tw", "ja", "ko", "de", "fr", "es", "pt", "it", "pl", "nl", "tr", "sv", "uk", "ru",
];

/// 归一化到应用语言 id：忽略大小写，接受下划线与地区后缀（zh_CN / pt-BR 这类）
fn normalize_language(code: &str) -> Option<String> {
    let lowered = code.trim().to_lowercase().replace('_', "-");
    let mapped = match lowered.as_str() {
        "zh" | "zh-cn" | "zh-hans" | "zh-sg" | "cn" => "zh",
        "zh-tw" | "zh-hk" | "zh-mo" | "zh-hant" => "zh-tw",
        // 应用只有一种葡萄牙语；巴西/欧洲/无地区后缀都落到 pt
        "pt" | "pt-br" | "pt-pt" => "pt",
        // 俄语：命令行/外部脚本可能带地区后缀
        "ru" | "ru-ru" => "ru",
        // 简体中文是应用默认语言，系统语言给不出更具体信息时用它
        other => other,
    };
    APP_LANGUAGES
        .contains(&mapped)
        .then(|| mapped.to_string())
}

/// 命令行里的语言参数：`--lang ja` / `--lang=ja` / `/LANG=ja`
///
/// 支持的场景：安装器带着语言参数启动、脚本/快捷方式指定语言、手动排障。
/// 与注册表标记相比它的优先级更高（显式参数胜过安装器遗留）。
fn lang_from_args(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let lower = args[i].to_lowercase();
        if let Some(v) = lower
            .strip_prefix("--lang=")
            .or_else(|| lower.strip_prefix("/lang="))
        {
            return normalize_language(v);
        }
        if lower == "--lang" || lower == "-l" {
            if let Some(v) = args.get(i + 1) {
                return normalize_language(v);
            }
        }
        i += 1;
    }
    None
}

/// 读走 NSIS 写下的安装语言（读后即删：只影响「装完第一次启动」）
#[cfg(target_os = "windows")]
fn take_install_language_registry() -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(INSTALL_LANG_REGKEY, KEY_READ | KEY_WRITE)
        .ok()?;
    let raw: String = key.get_value(INSTALL_LANG_REGVALUE).ok()?;
    // 无论值是否合法都删掉：残留会让下一次启动再改一遍用户已经改过的语言
    let _ = key.delete_value(INSTALL_LANG_REGVALUE);
    normalize_language(&raw)
}

/// 安装时选定的界面语言（一次性）。
///
/// 前端在首帧渲染前调用，据此设置 settingsStore.language —— 装完第一次打开
/// 就是安装向导里选的语言，不是系统语言、也不是应用默认的简体中文。
/// 优先级：命令行 `--lang` → NSIS 注册表标记（读后删除）。
/// 非 Windows（macOS dmg / 便携包）没有安装向导，命令行参数仍然有效。
#[tauri::command]
fn take_install_language() -> Option<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(code) = lang_from_args(&args) {
        return Some(code);
    }
    #[cfg(target_os = "windows")]
    {
        take_install_language_registry()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}



/// 获取文件元信息（大小和修改时间）
#[tauri::command]
fn get_file_meta(path: String) -> Result<serde_json::Value, String> {
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let size = metadata.len();
    let modified = metadata.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    Ok(serde_json::json!({
        "size": size,
        "modified": modified
    }))
}

/// 读取本地图片文件并返回 base64 data URL
#[tauri::command]
fn read_image_base64(path: String) -> Result<String, String> {
    let data = std::fs::read(&path).map_err(|e| e.to_string())?;
    let ext = std::path::Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    };
    use std::io::Write;
    let mut buf = Vec::new();
    {
        let mut encoder = base64::write::EncoderWriter::new(&mut buf, &base64::engine::general_purpose::STANDARD);
        encoder.write_all(&data).map_err(|e| e.to_string())?;
        encoder.finish().map_err(|e| e.to_string())?;
    }
    let b64 = String::from_utf8(buf).map_err(|e| e.to_string())?;
    Ok(format!("data:{};base64,{}", mime, b64))
}

// ===== 导出 DOCX / PDF =====

/// 设置窗口 1px 系统边框颜色（Windows 11 `DWMWA_BORDER_COLOR`），跟随当前主题背景。
/// 非 Windows / 非法颜色 / Win10 及以下：静默忽略。
#[tauri::command]
fn set_window_border_color(window: tauri::WebviewWindow, color: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR};

        let hex = color.trim_start_matches('#');
        if hex.len() != 6 {
            return Ok(());
        }
        let r = u32::from_str_radix(&hex[0..2], 16).map_err(|_| "invalid color")?;
        let g = u32::from_str_radix(&hex[2..4], 16).map_err(|_| "invalid color")?;
        let b = u32::from_str_radix(&hex[4..6], 16).map_err(|_| "invalid color")?;
        // COLORREF 为 0x00BBGGRR（BGR 序）
        let colorref: u32 = (b << 16) | (g << 8) | r;
        let hwnd: HWND = window.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &colorref as *const u32 as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            )
            .map_err(|e| format!("DwmSetWindowAttribute failed: {}", e))?;
        }
    }
    Ok(())
}

/// 从图片二进制头部识别图片类型（与 docx_export::image_dimensions 支持的格式一致）
pub(crate) fn sniff_image_mime(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(b"\xFF\xD8\xFF") {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.starts_with(b"BM") {
        Some("image/bmp")
    } else if b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// 用 pulldown-cmark 解析出 md 中所有图片引用（去重，保持出现顺序）。
/// 相比手工扫描原始文本，这里天然覆盖引用式 `![a][id]`（解析后 dest_url 相同）、
/// 括号平衡（如 `File_(1).png`）与转义，且拿到的字符串与生成器解析结果逐字一致。
/// Markdown 语法图片与 HTML 标签图片（`<img src="…">`）都会收集。
pub(crate) fn collect_image_urls(md: &str) -> Vec<String> {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let mut urls: Vec<String> = Vec::new();
    for ev in Parser::new_ext(md, Options::all()) {
        let candidates: Vec<String> = match ev {
            Event::Start(Tag::Image { dest_url, .. }) => vec![dest_url.to_string()],
            Event::Html(h) | Event::InlineHtml(h) => docx_export::extract_img_srcs(&h),
            _ => Vec::new(),
        };
        for url in candidates {
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }
    urls
}

/// 只要网络图片 URL（供 DOCX 导出下载）。
fn collect_network_image_urls(md: &str) -> Vec<String> {
    collect_image_urls(md)
        .into_iter()
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .collect()
}

/// 下载单张网络图片并编码为 data URL。非图片响应（403/404 的 HTML 错误页等）返回 None。
async fn fetch_image_data_url(client: &reqwest::Client, url: &str) -> Option<String> {
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let bytes = resp.bytes().await.ok()?;
    // 优先文件头魔数：URL 无扩展名或服务端 MIME 不准时仍能正确识别
    let mime = sniff_image_mime(&bytes).map(str::to_string).or_else(|| {
        matches!(
            ctype.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/bmp" | "image/webp"
        )
        .then(|| ctype.clone())
    })?;
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:{};base64,{}", mime, b64))
}

/// 将 md 中的网络图片（http/https）下载为 data URL，供 DOCX 嵌入。
/// **不依赖 URL 扩展名**——大量图床/CDN 的图片 URL 无扩展名或带缩放查询参数；
/// 统一尝试下载，按响应内容判定真实类型，避免把错误页当图片嵌入。
/// 本地路径图保持原样，由 docx 生成器直接读取。
/// 下载 md 中所有网络图片，返回「URL → data URL」映射，供 DOCX 生成器查表嵌入。
/// **不依赖 URL 扩展名**——大量图床/CDN 的图片 URL 无扩展名或带缩放查询参数；
/// 统一尝试下载，按响应内容判定真实类型，避免把 403/404 的错误页当图片嵌入。
async fn download_remote_images(md: &str) -> docx_export::RemoteImages {
    use std::collections::HashMap;
    let urls = collect_network_image_urls(md);
    let mut map: HashMap<String, String> = HashMap::new();
    if urls.is_empty() {
        return map;
    }
    let client = match reqwest::Client::builder()
        // 部分图床/站点拒绝无 UA 的请求；带浏览器 UA 避免 403
        .user_agent(concat!(
            "Mozilla/5.0 (compatible; YiziMarkdown/",
            env!("CARGO_PKG_VERSION"),
            ")"
        ))
        .timeout(std::time::Duration::from_secs(20))
        .build()
    {
        Ok(c) => c,
        Err(_) => return map,
    };
    for url in urls {
        match fetch_image_data_url(&client, &url).await {
            Some(data_url) => {
                map.insert(url, data_url);
            }
            None => eprintln!("[docx_export] 网络图片下载失败或非图片，已跳过: {}", url),
        }
    }
    map
}

/// 生成并写入 .docx（前端已通过 save_file_dialog 选好路径）
#[tauri::command]
async fn export_docx(path: String, md: String, base_dir: Option<String>, theme: docx_export::DocxTheme) -> Result<(), String> {
    // 网络图片预先下载为 data URL 映射；本地图片由生成器按路径读取
    let remote = download_remote_images(&md).await;
    let base = base_dir.map(std::path::PathBuf::from);
    let bytes = docx_export::markdown_to_docx(&md, theme, base, remote)?;
    std::fs::write(&path, &bytes).map_err(|e| format!("Failed to write docx: {}", e))
}

/// 导出 PDF 用的 HTML 共享状态（自定义协议 yiziexport 按请求返回当前内容）
struct ExportHtmlState(pub std::sync::Mutex<String>);

/// 静默导出 .pdf（WebView2 PrintToPdf，Windows）
/// async：窗口创建/打印投递到主线程后立即返回，避免阻塞主线程导致死锁
#[tauri::command]
async fn export_pdf(app: tauri::AppHandle, html: String, path: String) -> Result<(), String> {
    eprintln!("[pdf_export] command start, html len={}", html.len());
    {
        let state = app.state::<ExportHtmlState>();
        *state.0.lock().unwrap() = html;
    }
    let rx = pdf_export::start_export(&app, path)?;
    match tokio::time::timeout(std::time::Duration::from_secs(30), rx).await {
        Ok(Ok(r)) => {
            eprintln!("[pdf_export] command done, ok={}", r.is_ok());
            r
        }
        Ok(Err(_)) => {
            let _ = app.get_webview_window("pdf-export").map(|w| w.close());
            Err("export window closed unexpectedly".to_string())
        }
        Err(_) => {
            eprintln!("[pdf_export] TIMED OUT: on_page_load 未触发或打印回调未到达");
            let _ = app.get_webview_window("pdf-export").map(|w| w.close());
            Err("PDF export timed out".to_string())
        }
    }
}

fn main() {
    // Linux 开发态与正式安装包必须能被桌面环境区分开：
    //   · 安装包自带的 YiziMarkdown.desktop 声明 StartupWMClass=yizimarkdown；
    //   · npm run dev:icon 写的 yizimarkdown-dev.desktop 也是同一个类，
    //     于是装完 deb 后窗口会被优先匹配到开发态条目，任务栏 / 进程列表显示
    //     「YiziMarkdown (Dev)」。
    // 这里在 GTK 初始化前把 GLib 程序名改成 yizimarkdown-dev（WM_CLASS 的 instance 部分），
    // 开发态于是只匹配 dev 条目；正式构建（--release）保持 yizimarkdown 不变。
    #[cfg(target_os = "linux")]
    if cfg!(debug_assertions) {
        glib::set_prgname(Some("yizimarkdown-dev"));
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // 系统剪贴板读写：前端 navigator.clipboard.readText 在 WebView2 里没有权限
        .plugin(tauri_plugin_clipboard_manager::init())
        // 在线更新（v0.3.4）：pubkey / endpoints / installMode 都在 tauri.conf.json 的 plugins.updater
        .plugin(tauri_plugin_updater::Builder::new().build())
        // PDF 导出：隐藏窗口通过 yiziexport 自定义协议加载内联 HTML（WebView2 不支持直接导航 data: URL）
        .manage(ExportHtmlState(std::sync::Mutex::new(String::new())))
        .register_uri_scheme_protocol("yiziexport", |ctx, _request| {
            let state = ctx.app_handle().state::<ExportHtmlState>();
            let html = state.0.lock().unwrap().clone();
            tauri::http::Response::builder()
                .header(tauri::http::header::CONTENT_TYPE, "text/html; charset=utf-8")
                .body(html.into_bytes())
                .unwrap()
        })
        .invoke_handler(tauri::generate_handler![
            read_file,
            read_binary_file,
            save_file,
            save_binary_file,
            latex_to_omml,
            rasterize_svg,
            save_file_dialog,
            read_directory,
            create_directory,
            rename_path,
            delete_to_trash,
            open_path,
            reveal_in_explorer,
            get_system_fonts,
            pick_and_read_file,
            pick_image_file,
            import_theme_dialog,
            get_config_dir,
            get_theme_catalog,
            list_themes,
            read_theme_css,
            read_theme_json,
            rename_theme,
            import_user_theme,
            resolve_theme_update,
            read_user_css,
            write_user_css,
            read_welcome,
            read_readme,
            read_help,
            get_app_version,
            check_manual_update,
            get_install_kind,
            toggle_window_size,
            get_platform,
            open_in_app,
            open_url,
            list_templates,
            read_template,
            write_template,
            delete_template,
            list_skills,
            read_skill_file,
            write_skills_manifest,
            write_skill_file,
            delete_skill_file,
            get_skill_guide_path,
            read_keybindings,
            write_keybindings,
            associate_md_files,
            disassociate_md_files,
            is_md_associated,
            associate_epub_files,
            disassociate_epub_files,
            is_epub_associated,
            get_cli_open_file, get_file_meta, read_image_base64,
            // 粘贴图片落盘 / 未命名暂存 / 保存迁移（v0.4.3）
            save_pasted_image, import_image_file, save_file_with_assets,
            stage_pending_assets, adopt_staged_assets, cleanup_pasted_assets,
            take_install_language,
            export_docx, export_pdf,
            set_window_border_color,
            ai_set_key,
            ai_has_key,
            ai_clear_key,
            ai_verify_key,
            ai_list_models,
            ai_step,
            ai_cancel,
            web_fetch::fetch_url,
            // WebDAV 云端存储（v0.3.0）
            webdav_set_credentials,
            webdav_has_credentials,
            webdav_get_username,
            webdav_clear_credentials,
            webdav_test_connection,
            webdav_list,
            webdav_stat,
            webdav_read_conditional,
            webdav_open,
            webdav_save,
            webdav_mkdir,
            webdav_delete,
            webdav_move,
            webdav_sync_cache,
            webdav_cache_lookup,
            ensure_remote_assets_readme,
        ])
                .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 从命令行参数中提取文件路径，通过 eval 直接调用前端全局函数
            let file_path = args
                .iter()
                .skip(1)
                .find_map(|a| cli_arg_to_open_path(a));

            if let Some(path) = file_path {
                // JSON 序列化路径，自动处理所有特殊字符转义
                let json_path = serde_json::to_string(&path).unwrap_or_else(|_| format!("\"{}\"", path));
                let js = format!(
                    r#"window.__singleInstanceOpenFile && window.__singleInstanceOpenFile({})"#,
                    json_path
                );
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.eval(&js);
                }
            }

            // 聚焦已有窗口：用always-on-top技巧强制置顶，再取消
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.set_always_on_top(true);
                // 延迟取消always-on-top，确保窗口已置顶
                let win_clone = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    let _ = win_clone.set_always_on_top(false);
                });
            }
        }))        .setup(|app| {
            // 先把 Tauri 解析出的**只读资源目录**记下来，之后的资源读取全部走它：
            // deb → /usr/lib/YiziMarkdown；AppImage → AppDir/usr/lib/YiziMarkdown；
            // dev → cargo 输出目录（与改动前一致）。详见 get_app_root()。
            //
            // 便携 tar 包直接运行 exe 时，Tauri 仍会返回 /usr/lib/YiziMarkdown，
            // 但这个目录并不存在；此时不要写入 RESOURCE_DIR，让 get_app_root()
            // 回落到 exe 同级，tar 包才能免安装运行。
            if let Ok(dir) = app.path().resource_dir() {
                let dir = normalize_app_path(dir);
                // 便携 tar：exe 同级自带 themes/，优先用它，避免系统里恰好装过一份
                // 旧版时误读 /usr/lib/YiziMarkdown 的资源。
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|p| p.to_path_buf()));
                let portable = exe_dir
                    .as_ref()
                    .map(|d| d.join("themes").is_dir())
                    .unwrap_or(false);
                if portable {
                    eprintln!("[resources] using executable directory");
                } else if dir.is_dir() {
                    let _ = RESOURCE_DIR.set(dir);
                } else {
                    eprintln!(
                        "[resources] {} not found, using executable directory",
                        dir.display()
                    );
                }
            }

            // 启动时确保目录结构完整（写到用户目录，不再是安装目录）
            let root = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.to_path_buf()))
                .unwrap_or(PathBuf::from("."));
            let _ = ensure_app_structure(&root);

            // 首次迁移判定必须在 sync_theme_layer 之前（它会写出 themes.user.json）
            let first_theme_run = theme_layer::user_layer_is_new().unwrap_or(false);

            // 主题层一次性迁移（旧 theme.json 改名 / 改过的内置 CSS / 自建主题 → 用户层）；
            // 迁移失败不阻塞启动，内置主题仍可正常读取
            let _ = theme_layer::sync_theme_layer();

            // 迁移旧版安装目录里的 user.css / keybindings.json，并清理一次性备份目录。
            // 应用目录回落只在首次迁移时启用（见函数注释）。
            let _ = sync_legacy_user_files(first_theme_run);

            // 将内置技能同步到用户文档目录（~/Documents/yizimarkdown/skills/）
            let _ = sync_builtin_skills();

            // 将内置模板同步到用户文档目录（~/Documents/yizimarkdown/templates/）
            let _ = sync_builtin_templates();

            // 历史用户回填：assets/ 已存在但缺少说明文件时补一份（没贴过图则不创建目录）
            if let Ok(config_dir) = get_user_config_dir() {
                doc_assets::ensure_user_assets_readme(&config_dir);
            }

            // 注册 .md 文件图标（覆盖MSI安装后缺失DefaultIcon的问题）
            #[cfg(target_os = "windows")]
            register_md_file_icon();

            // Linux / X11：窗口图标。
            // Tauri 只给 Windows 生成默认窗口图标（见 tauri-codegen 的 Target::Windows 分支），
            // Linux 上 `default_window_icon()` 有值却从没被调用过 set_icon —— 窗口因此没有
            // `_NET_WM_ICON`，任务栏 / 窗口切换器只能拿到系统兜底图标。
            // 图标尺寸必须 ≤256（见 linux_window_icon 的注释），不能直接甩默认的 512×512。
            #[cfg(target_os = "linux")]
            if let Some(icon) = linux_window_icon() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_icon(icon);
                }
            }

            // 解析命令行参数，传递待打开文件路径给前端
            let open_file = parse_cli_args();
            app.manage(AppState {
                open_file,
            });

            let _window = app.get_webview_window("main").unwrap();
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_user_files_without_overwriting_user_content() {
        let tmp = std::env::temp_dir().join(format!(
            "yizimd-legacy-user-files-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let user = tmp.join("user");
        let legacy = tmp.join("legacy");
        let app = tmp.join("app");
        for dir in [&user, &legacy, &app] {
            fs::create_dir_all(dir).unwrap();
        }

        // 场景 1：用户层还是默认内容 ⇒ 用备份里的用户改动替换
        fs::write(user.join("user.css"), DEFAULT_USER_CSS).unwrap();
        fs::write(user.join("keybindings.json"), DEFAULT_KEYBINDINGS).unwrap();
        fs::write(
            legacy.join("user.css"),
            ".editor-content p { line-height: 2 }",
        )
        .unwrap();
        fs::write(legacy.join("keybindings.json"), r#"{"ctrl+q":"closeTab"}"#).unwrap();

        sync_legacy_user_files_at(&user, &legacy, &app, true).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("user.css")).unwrap(),
            ".editor-content p { line-height: 2 }"
        );
        assert_eq!(
            fs::read_to_string(user.join("keybindings.json")).unwrap(),
            r#"{"ctrl+q":"closeTab"}"#
        );
        assert!(!legacy.exists(), "一次性备份应在迁移后删除");

        // 场景 2：用户层已有用户内容 ⇒ 旧备份绝不覆盖（备份仍会被清理）
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("user.css"), "stale-backup").unwrap();
        sync_legacy_user_files_at(&user, &legacy, &app, true).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("user.css")).unwrap(),
            ".editor-content p { line-height: 2 }"
        );
        assert!(!legacy.exists());

        // 场景 3：没有备份目录（dev / 手动升级）⇒ 回落到应用目录里的旧文件
        fs::write(app.join("keybindings.json"), r#"{"ctrl+r":"redo"}"#).unwrap();
        fs::write(user.join("keybindings.json"), DEFAULT_KEYBINDINGS).unwrap();
        sync_legacy_user_files_at(&user, &legacy, &app, true).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("keybindings.json")).unwrap(),
            r#"{"ctrl+r":"redo"}"#
        );

        // 场景 4：应用目录里只是默认内容 ⇒ 不写入（避免把「默认」当用户改动）
        fs::write(user.join("user.css"), DEFAULT_USER_CSS).unwrap();
        fs::write(app.join("user.css"), DEFAULT_USER_CSS).unwrap();
        sync_legacy_user_files_at(&user, &legacy, &app, true).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("user.css")).unwrap(),
            DEFAULT_USER_CSS
        );

        // 场景 5：非首次运行（用户层已存在 themes.user.json）⇒ 不再回落应用目录。
        // 否则用户把 user.css 恢复默认后，安装目录里遗留的旧副本会被二次导入，
        // 迁移就不再是「一次性」的了。此时只有 legacy-import/ 仍算数。
        fs::write(user.join("user.css"), DEFAULT_USER_CSS).unwrap();
        fs::write(
            app.join("user.css"),
            ".editor-content h1 { letter-spacing: 2px }",
        )
        .unwrap();
        sync_legacy_user_files_at(&user, &legacy, &app, false).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("user.css")).unwrap(),
            DEFAULT_USER_CSS,
            "非首次运行不得把应用目录旧副本当用户改动"
        );

        // 场景 6：非首次运行但备份目录在（真实升级）⇒ 仍然迁移
        fs::create_dir_all(&legacy).unwrap();
        fs::write(
            legacy.join("user.css"),
            ".editor-content h2 { letter-spacing: 1px }",
        )
        .unwrap();
        sync_legacy_user_files_at(&user, &legacy, &app, false).unwrap();
        assert_eq!(
            fs::read_to_string(user.join("user.css")).unwrap(),
            ".editor-content h2 { letter-spacing: 1px }"
        );
        assert!(!legacy.exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    // ---- 安装向导交接的界面语言（take_install_language 的两条输入路径）----

    #[test]
    fn normalizes_installer_language_codes() {
        // NSIS 侧写的是应用语言 id，命令行可能带地区后缀/下划线/大小写
        assert_eq!(normalize_language("zh"), Some("zh".into()));
        assert_eq!(normalize_language("zh_CN"), Some("zh".into()));
        assert_eq!(normalize_language("ZH-TW"), Some("zh-tw".into()));
        assert_eq!(normalize_language("zh-Hant"), Some("zh-tw".into()));
        assert_eq!(normalize_language("pt-BR"), Some("pt".into()));
        assert_eq!(normalize_language("ja"), Some("ja".into()));
        assert_eq!(normalize_language("ru-RU"), Some("ru".into()));
        // 白名单之外一律忽略：写进非法值设置面板语言下拉框会选不中
        assert_eq!(normalize_language("ar"), None);
        assert_eq!(normalize_language(""), None);
        assert_eq!(normalize_language("zh-cn-x"), None);
    }

    #[test]
    fn reads_language_from_cli_args() {
        let args = |s: &str| s.split(' ').filter(|a| !a.is_empty()).map(String::from).collect::<Vec<_>>();
        assert_eq!(lang_from_args(&args("--lang=ja")), Some("ja".into()));
        assert_eq!(lang_from_args(&args("--lang ja")), Some("ja".into()));
        assert_eq!(lang_from_args(&args("/LANG=de")), Some("de".into()));
        // 与文件参数混用时仍能找到语言
        assert_eq!(
            lang_from_args(&args(r"C:\notes\a.md --lang=fr")),
            Some("fr".into())
        );
        // 没给值 / 值非法 / 没这个参数 → None（落回注册表标记）
        assert_eq!(lang_from_args(&args("--lang")), None);
        assert_eq!(lang_from_args(&args("--lang=xx")), None);
        assert_eq!(lang_from_args(&args(r"C:\notes\a.md")), None);
    }

    // ---- 手动更新清单解析（macOS / 便携版启动提示）----

    #[test]
    fn parses_manual_update_manifest() {
        let json = serde_json::json!({
            "version": "v0.5.0",
            "notes": "## 新功能\n- 导出提速",
            "pub_date": "2026-11-01T00:00:00Z",
            "platforms": {}
        });
        let info = manual_update_from_manifest(&json).unwrap();
        // 前导 v 去掉，与 lib/update.ts 的 normalizeVersion 同口径
        assert_eq!(info.version, "0.5.0");
        assert_eq!(info.notes, "## 新功能\n- 导出提速");
        assert_eq!(info.date.as_deref(), Some("2026-11-01T00:00:00Z"));
    }

    #[test]
    fn manual_update_manifest_tolerates_missing_optional_fields() {
        let info = manual_update_from_manifest(&serde_json::json!({"version": "0.4.1"})).unwrap();
        assert_eq!(info.version, "0.4.1");
        assert_eq!(info.notes, "");
        assert_eq!(info.date, None);
    }

    #[test]
    fn manual_update_manifest_requires_version() {
        // 没有 version 既不能当「有新版本」，也不能当「已是最新」：
        // 报错让界面说「检查更新失败」，不要静默装作查过了
        assert!(manual_update_from_manifest(&serde_json::json!({})).is_err());
        assert!(manual_update_from_manifest(&serde_json::json!({"version": "   "})).is_err());
        assert!(manual_update_from_manifest(&serde_json::json!({"version": 42})).is_err());
    }

    #[test]
    fn sniffs_supported_image_headers() {        assert_eq!(sniff_image_mime(b"\x89PNG\r\n\x1a\n\x00\x00"), Some("image/png"));
        assert_eq!(sniff_image_mime(&[0xFFu8, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(sniff_image_mime(b"GIF89a...."), Some("image/gif"));
        assert_eq!(sniff_image_mime(b"BM\x00\x00"), Some("image/bmp"));
        let mut webp = b"RIFF\x00\x00\x00\x00WEBP".to_vec();
        webp.extend_from_slice(b"VP8 ");
        assert_eq!(sniff_image_mime(&webp), Some("image/webp"));
        // 非图片（403/404 的 HTML 错误页）不得被误识别为图片
        assert_eq!(sniff_image_mime(b"<!DOCTYPE html><html>"), None);
        assert_eq!(sniff_image_mime(b""), None);
    }

    #[test]
    fn sync_builtin_templates_overwrites_builtins_and_keeps_user_files() {
        // 用临时 USERPROFILE 重定向用户目录，避免污染真实的 ~/Documents
        let tmp = std::env::temp_dir().join("yizimd-templates-sync-test");
        let _ = fs::remove_dir_all(&tmp);
        std::env::set_var("USERPROFILE", &tmp);
        std::env::set_var("HOME", &tmp);

        let user_dir = get_user_templates_dir().unwrap();
        assert!(user_dir.starts_with(&tmp), "用户模板目录未指向临时目录: {:?}", user_dir);
        fs::create_dir_all(&user_dir).unwrap();

        // 模拟旧版内置模板残留：同步时应删除 `Slide-Template-new.md`
        write_template("Slide-Template-new.md".to_string(), "旧模板\n".to_string()).unwrap();

        // 首次同步：内置模板被复制到用户文档目录，旧 `-new` 文件被清理
        sync_builtin_templates().unwrap();
        let seeded = list_templates().unwrap();
        assert!(seeded.contains(&"default.md".to_string()), "内置模板未同步: {:?}", seeded);
        assert!(seeded.contains(&"Slide-Template.md".to_string()), "内置模板未同步: {:?}", seeded);
        assert!(!user_dir.join("Slide-Template-new.md").exists(), "旧版 -new 模板未被清理");
        // 子目录（模板内的相对图片 images/）也要一并复制，否则模板里的图渲染不出来
        let img_dir = user_dir.join("images");
        assert!(img_dir.is_dir(), "模板 images/ 子目录未复制");
        assert!(
            fs::read_dir(&img_dir).unwrap().flatten().next().is_some(),
            "模板 images/ 为空"
        );

        // 同一版本、同一模板指纹：不重复覆盖用户改过的内置模板
        let edited = "我的自定义内容\n";
        write_template("default.md".to_string(), edited.to_string()).unwrap();
        sync_builtin_templates().unwrap();
        assert_eq!(read_template("default.md".to_string()).unwrap(), edited, "未变化时覆盖了用户模板");

        // 模拟版本升级 / 模板内容变化：同名内置模板被新版覆盖
        fs::write(user_dir.join("templates.json"), r#"{"syncedVersion":"0.0.0"}"#).unwrap();
        sync_builtin_templates().unwrap();
        let builtin_default = fs::read_to_string(
            get_builtin_templates_dir().unwrap().join("default.md"),
        ).unwrap();
        assert_eq!(
            read_template("default.md".to_string()).unwrap(),
            builtin_default,
            "版本/模板变化后没有覆盖内置模板"
        );
        let builtin_slide = fs::read_to_string(
            get_builtin_templates_dir().unwrap().join("Slide-Template.md"),
        ).unwrap();
        assert_eq!(
            read_template("Slide-Template.md".to_string()).unwrap(),
            builtin_slide,
            "新版 Slide-Template 未覆盖旧文件"
        );

        // 用户自建模板始终保留
        write_template("mine.md".to_string(), "自定义\n".to_string()).unwrap();
        fs::write(user_dir.join("templates.json"), r#"{"syncedVersion":"0.0.0"}"#).unwrap();
        sync_builtin_templates().unwrap();
        assert_eq!(read_template("mine.md".to_string()).unwrap(), "自定义\n");

        // 路径穿越：`..` 被拒；`../evil.md` 收敛到模板目录内，不得逃逸
        assert!(write_template("..".to_string(), "x".to_string()).is_err());
        write_template("../evil.md".to_string(), "x".to_string()).unwrap();
        assert!(!tmp.join("evil.md").exists(), "路径穿越未被阻断");
        assert!(user_dir.join("evil.md").exists(), "文件名未收敛到模板目录");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn collects_inline_and_reference_style_network_images() {
        let md = concat!(
            "![a](https://cdn.example/a.png)\n\n",
            "![b][ref]\n\n",
            "[ref]: https://cdn.example/b.webp\n\n",
            "<img src=\"https://cdn.example/c.jpg\">\n\n",
            "![local](D:\\pics\\c.png)\n\n",
            "![dup](https://cdn.example/a.png)\n",
        );
        // 行内式 + 引用式 + HTML 标签都收集；本地路径排除；重复 URL 去重
        assert_eq!(
            collect_network_image_urls(md),
            vec![
                "https://cdn.example/a.png".to_string(),
                "https://cdn.example/b.webp".to_string(),
                "https://cdn.example/c.jpg".to_string(),
            ]
        );
    }

    #[tokio::test]
    #[ignore = "需要网络：真实下载无扩展名图床图片并落盘 docx"]
    async fn export_docx_embeds_network_images() {
        // 覆盖三种形态：无扩展名+缩放参数的行内式 URL、引用式图片、HTML <img> 标签
        let md = concat!(
            "![inline](https://images.unsplash.com/photo-1506744038136-46273834b3fb?w=800)\n\n",
            "![ref][pic]\n\n",
            "[pic]: https://raw.githubusercontent.com/github/explore/main/topics/rust/rust.png\n\n",
            "<img src=\"https://www.baidu.com/img/PCtm_d9c8750bed0b3c7d089fa7d55720d6cf.png\" alt=\"html\">\n",
        );
        let dir = std::env::temp_dir().join("yizimd-net-image-test");
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("net-image.docx");
        let _ = std::fs::remove_file(&out);

        export_docx(
            out.to_string_lossy().to_string(),
            md.to_string(),
            None,
            docx_export::DocxTheme {
                accent: "0066CC".into(),
                text: "333333".into(),
                font: "MiSans".into(),
                mono_font: "Consolas".into(),
                border: "D5E2FF".into(),
                surface: "F0F7FF".into(),
                font_size_px: Some(16.0),
                line_height: Some(1.8),
                code_highlights: docx_export::CodeHighlights::default(),
                toc_title: None,
                toc_frame: false,
                layout: None,
            },
        )
        .await
        .expect("export_docx");

        let bytes = std::fs::read(&out).expect("read docx");
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).expect("valid zip");
        let names: Vec<String> = (0..zip.len())
            .map(|i| zip.by_index(i).unwrap().name().to_string())
            .collect();
        let media = names.iter().filter(|n| n.starts_with("word/media/image")).count();
        assert_eq!(media, 3, "应嵌入 3 张网络图（行内式 + 引用式 + HTML 标签），包内条目: {:?}", names);
        let mut doc = String::new();
        use std::io::Read as _;
        zip.by_name("word/document.xml").unwrap().read_to_string(&mut doc).unwrap();
        assert_eq!(doc.matches("rIdImg").count(), 3, "document.xml 图片引用数不对: {}", doc);
    }

    /// 在线更新的配置发出去就改不了：公钥被编进 exe。这条测试把 tauri.conf.json 的
    /// plugins.updater 按**插件自己的 Config** 反序列化一遍 —— 能过就说明运行期不会因
    /// 配置缺字段而启动失败；再把 pubkey 解 base64、按 minisign 公钥结构验一遍，
    /// 挡住「把 .pub 原文又编码一次」这类错误（.pub 内容本身就是 base64）。
    #[test]
    fn updater_config_is_loadable_and_pubkey_is_minisign() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json 不是合法 JSON");
        let updater = conf
            .get("plugins")
            .and_then(|p| p.get("updater"))
            .cloned()
            .expect("缺少 plugins.updater（插件已注册，缺 pubkey 会导致启动失败）");

        // 用插件自己的 Config 反序列化，字段名/必需项由插件说了算，不靠我们猜
        let cfg: tauri_plugin_updater::Config =
            serde_json::from_value(updater).expect("plugins.updater 无法被插件解析");

        use base64::Engine as _;
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&cfg.pubkey)
            .expect("pubkey 不是合法 base64");
        let decoded = String::from_utf8(decoded).expect("pubkey 解 base64 后不是 UTF-8");
        assert!(
            decoded.starts_with("untrusted comment: minisign public key"),
            "pubkey 解 base64 后不是 minisign 公钥文本：{decoded:?}"
        );
        let lines: Vec<&str> = decoded.lines().collect();
        assert_eq!(lines.len(), 2, "minisign 公钥应为两行：{decoded:?}");
        assert_eq!(
            lines[1].len(),
            56,
            "minisign 公钥第二行应为 56 字符（2 字节算法 + 8 字节 key id + 32 字节密钥）"
        );

        assert!(
            !cfg.endpoints.is_empty(),
            "plugins.updater.endpoints 为空：用户永远检查不到更新"
        );
        for url in &cfg.endpoints {
            assert_eq!(url.scheme(), "https", "endpoints 必须是 https：{url}");
        }
    }

    #[test]
    fn strips_windows_verbatim_prefix_for_display() {
        // 安装版最常见的形态：Tauri canonicalize 后的驱动器路径 → 普通路径
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\D:\Program Files\YiziMarkdown").as_deref(),
            Some(r"D:\Program Files\YiziMarkdown")
        );
        // UNC 网络路径：\\?\UNC\ → \\
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\YiziMarkdown").as_deref(),
            Some(r"\\server\share\YiziMarkdown")
        );
        // 普通路径不命中，原样返回（由调用方回落到原 PathBuf）
        assert_eq!(strip_windows_verbatim_prefix(r"D:\Program Files\YiziMarkdown"), None);
        assert_eq!(strip_windows_verbatim_prefix("/usr/lib/YiziMarkdown"), None);
        assert_eq!(strip_windows_verbatim_prefix(r"\\server\share"), None);
    }

    #[test]
    fn normalize_app_path_keeps_platform_behavior() {
        assert_eq!(
            normalize_app_path(PathBuf::from(r"\\?\D:\Program Files\YiziMarkdown")),
            PathBuf::from(r"D:\Program Files\YiziMarkdown")
        );
        let plain = PathBuf::from("/usr/lib/YiziMarkdown");
        assert_eq!(normalize_app_path(plain.clone()), plain);
    }

    // ---- Skill 清单校验与升级合并 ----

    fn skill(id: &str, file: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "name": id,
            "summary": "",
            "description": "",
            "file": file,
            "needsDoc": false
        })
    }

    #[test]
    fn validates_skills_manifest_structure() {
        let ok = serde_json::json!({
            "version": 6,
            "skills": [skill("a", "a.md"), skill("b", "b.md")],
            "hiddenIds": ["c"]
        });
        assert!(validate_skills_manifest(&ok).is_ok());

        let duplicate_id = serde_json::json!({
            "skills": [skill("a", "a.md"), skill("a", "b.md")]
        });
        assert!(validate_skills_manifest(&duplicate_id).unwrap_err().contains("重复"));

        let duplicate_file = serde_json::json!({
            "skills": [skill("a", "same.md"), skill("b", "same.md")]
        });
        assert!(validate_skills_manifest(&duplicate_file).unwrap_err().contains("重复引用"));

        let unsafe_file = serde_json::json!({
            "skills": [skill("a", "../evil.md")]
        });
        assert!(validate_skills_manifest(&unsafe_file).is_err(), "路径穿越必须被拒绝");

        let missing_name = serde_json::json!({
            "skills": [{ "id": "a", "name": "", "file": "a.md" }]
        });
        assert!(validate_skills_manifest(&missing_name).is_err());

        let bad_hidden = serde_json::json!({
            "skills": [],
            "hiddenIds": [1]
        });
        assert!(validate_skills_manifest(&bad_hidden).is_err());
    }

    #[test]
    fn safe_skill_file_name_rejects_traversal_and_non_markdown() {
        assert_eq!(safe_skill_file_name("a.md").unwrap(), "a.md");
        assert_eq!(safe_skill_file_name("dir/a.md").unwrap(), "a.md");
        assert!(safe_skill_file_name("..").is_err());
        assert!(safe_skill_file_name(".hidden.md").is_err());
        assert!(safe_skill_file_name("a.txt").is_err());
        assert!(safe_skill_file_name("").is_err());
    }

    #[test]
    fn merge_keeps_user_customized_skill_and_skips_its_file_copy() {
        let builtin = serde_json::json!({
            "version": 2,
            "skills": [skill("builtin", "builtin.md"), skill("plain", "plain.md")]
        });
        let mut edited = skill("builtin", "builtin.md");
        edited["name"] = serde_json::json!("我的版本");
        edited["customized"] = serde_json::json!(true);
        let user = serde_json::json!({
            "version": 1,
            "skills": [edited],
            "hiddenIds": []
        });

        let (merged, copy) = merge_skill_manifests(&builtin, &user);
        let skills = merged["skills"].as_array().unwrap();
        assert_eq!(skills.len(), 2, "自定义条目不能重复");
        let custom = skills.iter().find(|s| s["id"] == "builtin").unwrap();
        assert_eq!(custom["name"], "我的版本");
        assert!(!copy.contains(&"builtin.md".to_string()), "自定义技能的正文不能被覆盖");
        assert!(copy.contains(&"plain.md".to_string()));
    }

    #[test]
    fn merge_respects_hidden_ids_and_appends_new_user_skills() {
        let builtin = serde_json::json!({
            "version": 2,
            "skills": [skill("gone", "gone.md"), skill("keep", "keep.md")]
        });
        let user = serde_json::json!({
            "version": 1,
            "skills": [skill("mine", "mine.md")],
            "hiddenIds": ["gone"]
        });

        let (merged, copy) = merge_skill_manifests(&builtin, &user);
        let skills = merged["skills"].as_array().unwrap();
        let ids: Vec<&str> = skills.iter().filter_map(|s| s["id"].as_str()).collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&"keep"));
        assert!(ids.contains(&"mine"));
        assert!(!ids.contains(&"gone"), "被删除的内置技能不能在升级后复活");
        assert!(!copy.contains(&"gone.md".to_string()));
        assert_eq!(merged["hiddenIds"], serde_json::json!(["gone"]));
    }

    #[test]
    fn cli_open_path_accepts_document_paths_and_skips_options() {
        assert_eq!(cli_arg_to_open_path("notes.md").as_deref(), Some("notes.md"));
        assert_eq!(
            cli_arg_to_open_path("C:\\docs\\book.epub").as_deref(),
            Some("C:\\docs\\book.epub")
        );
        assert_eq!(cli_arg_to_open_path("README.MD").as_deref(), Some("README.MD"));
        assert_eq!(cli_arg_to_open_path("--no-sandbox"), None);
        assert_eq!(cli_arg_to_open_path("photo.png"), None);
        assert_eq!(cli_arg_to_open_path(""), None);
    }

    #[test]
    fn cli_open_path_decodes_file_uris() {
        // 文件管理器用 %U / xdg-open 时可能传 URI，空格与中文都是百分号编码
        assert_eq!(
            cli_arg_to_open_path("file:///home/me/%E6%96%87%E6%A1%A3.md").as_deref(),
            Some("/home/me/文档.md")
        );
        assert_eq!(
            cli_arg_to_open_path("file://localhost/tmp/a%20b.md").as_deref(),
            Some("/tmp/a b.md")
        );
        // 非文件协议不参与文件关联
        assert_eq!(cli_arg_to_open_path("https://example.com/a.md"), None);
    }

    #[test]
    fn percent_decode_keeps_invalid_escapes() {
        assert_eq!(percent_decode("100%25"), "100%");
        assert_eq!(percent_decode("%ZZ"), "%ZZ");
        assert_eq!(percent_decode("%4"), "%4");
    }
}
