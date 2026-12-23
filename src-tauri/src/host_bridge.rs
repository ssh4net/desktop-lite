use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::process_bridge::{find_in_path, resolve_system_git};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBootstrapInfo {
    pub platform: &'static str,
    pub arch: &'static str,
    pub release: String,
    pub eol: &'static str,
    pub homedir: String,
    pub tmpdir: String,
    pub user_data_dir: String,
    pub app_dir: String,
    pub cwd: String,
    pub git_path: String,
    pub env: HashMap<String, String>,
    pub argv: Vec<String>,
}

fn node_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

#[cfg(target_os = "windows")]
fn windows_os_release() -> Option<String> {
    #[repr(C)]
    struct OsVersionInfoW {
        dw_os_version_info_size: u32,
        dw_major_version: u32,
        dw_minor_version: u32,
        dw_build_number: u32,
        dw_platform_id: u32,
        sz_csd_version: [u16; 128],
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(lp_version_information: *mut OsVersionInfoW) -> i32;
    }

    let mut info = OsVersionInfoW {
        dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
        dw_major_version: 0,
        dw_minor_version: 0,
        dw_build_number: 0,
        dw_platform_id: 0,
        sz_csd_version: [0; 128],
    };
    // SAFETY: `info` is initialized with its exact byte size as required by `RtlGetVersion`.
    let status = unsafe { RtlGetVersion(&mut info) };
    if status == 0 {
        Some(format!(
            "{}.{}.{}",
            info.dw_major_version, info.dw_minor_version, info.dw_build_number
        ))
    } else {
        None
    }
}

fn os_release() -> String {
    #[cfg(target_os = "windows")]
    {
        if let Some(ver) = windows_os_release() {
            return ver;
        }
    }
    #[cfg(unix)]
    {
        if let Ok(out) = Command::new("uname").arg("-r").output() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    "0.0.0".to_string()
}

/// Optional environment variable to keep all app data in a custom directory.
const PORTABLE_DATA_ENV: &str = "GITHUB_DESKTOP_LITE_DATA_DIR";

/// Resolve a portable data directory if `--portable`, `GITHUB_DESKTOP_LITE_DATA_DIR`,
/// or a `portable-data` folder next to the executable is present.
pub fn resolve_portable_data_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var(PORTABLE_DATA_ENV) {
        if !explicit.is_empty() {
            let dir = PathBuf::from(explicit);
            let _ = fs::create_dir_all(&dir);
            return Some(dir);
        }
    }

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));

    let portable_flag = std::env::args().skip(1).any(|a| a == "--portable");
    if let Some(dir) = exe_dir {
        let candidate = dir.join("portable-data");
        if portable_flag || candidate.is_dir() {
            let _ = fs::create_dir_all(&candidate);
            return Some(candidate);
        }
    }

    None
}

pub fn user_data_dir() -> PathBuf {
    if let Some(portable) = resolve_portable_data_dir() {
        return portable;
    }
    let base = dirs::config_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("GitHub Desktop Lite");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn build_bootstrap_info() -> HostBootstrapInfo {
    let homedir = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .into_owned();
    let tmpdir = std::env::temp_dir().to_string_lossy().into_owned();
    let user_data = user_data_dir().to_string_lossy().into_owned();
    let app_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .into_owned();
    let cwd = std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .to_string_lossy()
        .into_owned();
    let env: HashMap<String, String> = std::env::vars().collect();
    let argv: Vec<String> = std::env::args().collect();

    HostBootstrapInfo {
        platform: node_platform(),
        arch: node_arch(),
        release: os_release(),
        eol: if cfg!(windows) { "\r\n" } else { "\n" },
        homedir,
        tmpdir,
        user_data_dir: user_data,
        app_dir,
        cwd,
        git_path: resolve_system_git(),
        env,
        argv,
    }
}

#[tauri::command]
pub fn host_get_path(kind: String) -> Result<String, String> {
    let path = match kind.as_str() {
        "home" => dirs::home_dir(),
        "appData" => dirs::config_dir(),
        "userData" | "sessionData" => Some(user_data_dir()),
        "temp" => Some(std::env::temp_dir()),
        "desktop" => dirs::desktop_dir(),
        "documents" => dirs::document_dir(),
        "downloads" => dirs::download_dir(),
        "music" => dirs::audio_dir(),
        "pictures" => dirs::picture_dir(),
        "videos" => dirs::video_dir(),
        "logs" => {
            let p = user_data_dir().join("logs");
            let _ = fs::create_dir_all(&p);
            Some(p)
        }
        "crashDumps" => {
            let p = user_data_dir().join("Crashpad");
            let _ = fs::create_dir_all(&p);
            Some(p)
        }
        "exe" | "module" => std::env::current_exe().ok(),
        _ => Some(user_data_dir()),
    };

    path.map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| format!("Unable to resolve path for '{kind}'"))
}

fn validate_external_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("URL contains invalid control characters".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
    {
        Ok(trimmed)
    } else {
        Err(
            "Blocked external URL with disallowed scheme (only http, https, mailto allowed)"
                .to_string(),
        )
    }
}

fn validate_local_path(path: &str) -> Result<&str, String> {
    if path.is_empty() {
        return Err("Path must not be empty".to_string());
    }
    if path.bytes().any(|b| b == 0) {
        return Err("Path contains invalid NUL byte".to_string());
    }
    Ok(path)
}

#[cfg(target_os = "windows")]
fn open_with_os_shell(target: &str) -> Result<bool, String> {
    use std::ffi::c_void;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let op: Vec<u16> = "open\0".encode_utf16().collect();
    let file: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `op` and `file` are valid NUL-terminated UTF-16 buffers that stay
    // alive for the duration of the `ShellExecuteW` call. Using `ShellExecuteW`
    // directly avoids `cmd.exe` shell metacharacter injection.
    let res = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    Ok(res > 32)
}

#[cfg(not(target_os = "windows"))]
fn open_with_os_shell(target: &str) -> Result<bool, String> {
    let status = if cfg!(target_os = "macos") {
        Command::new("open").arg(target).status()
    } else {
        Command::new("xdg-open").arg(target).status()
    };

    match status {
        Ok(s) => Ok(s.success()),
        Err(e) => Err(format!("Failed to open '{target}': {e}")),
    }
}

#[tauri::command]
pub fn host_open_external(url: String) -> Result<bool, String> {
    let valid_url = validate_external_url(&url)?;
    if valid_url.contains("/login/oauth/authorize") {
        let _ = crate::deep_link::host_register_oauth_protocol();
    }
    open_with_os_shell(valid_url)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

fn validate_oauth_token_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.contains(['\r', '\n', '\0'])
        || !trimmed.to_ascii_lowercase().starts_with("https://")
    {
        return Err("OAuth token endpoint must be an HTTPS URL".to_string());
    }
    let without_scheme = &trimmed["https://".len()..];
    let Some(path_start) = without_scheme.find('/') else {
        return Err("OAuth token URL is missing path".to_string());
    };
    let path = &without_scheme[path_start..];
    if path.contains(['?', '#']) || !path.ends_with("/login/oauth/access_token") {
        return Err("URL is not a valid OAuth access_token endpoint".to_string());
    }
    Ok(trimmed)
}

fn parse_curl_http_response(raw: &[u8]) -> Result<OAuthHttpResponse, String> {
    let mut rest = raw;
    let mut final_header_block: Option<&[u8]> = None;

    loop {
        let split = rest
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|p| (p, 4usize))
            .or_else(|| {
                rest.windows(2)
                    .position(|w| w == b"\n\n")
                    .map(|p| (p, 2usize))
            });

        let Some((pos, sep_len)) = split else {
            break;
        };
        let block = &rest[..pos];
        if !block.starts_with(b"HTTP/") {
            break;
        }
        final_header_block = Some(block);
        rest = &rest[pos + sep_len..];
        if !rest.starts_with(b"HTTP/") {
            break;
        }
    }

    let header_block = final_header_block
        .ok_or_else(|| "Missing HTTP response headers from OAuth endpoint".to_string())?;
    let header_text = String::from_utf8_lossy(header_block);
    let mut lines = header_text.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "Missing HTTP status line".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("Invalid HTTP status line: {status_line}"))?;

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }

    Ok(OAuthHttpResponse {
        status,
        headers,
        body: String::from_utf8_lossy(rest).into_owned(),
    })
}

fn resolve_curl_binary() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(sys_root) = std::env::var_os("SystemRoot") {
            let sys32_curl = PathBuf::from(sys_root).join("System32").join("curl.exe");
            if sys32_curl.is_file() {
                return sys32_curl;
            }
        }
    }
    if let Some(found) = crate::process_bridge::find_in_path("curl") {
        return found;
    }
    PathBuf::from("curl")
}

/// Perform an HTTPS POST to a GitHub/GHE `/login/oauth/access_token` endpoint
/// natively from Rust so WebView CORS policies (origin `http://tauri.localhost`)
/// cannot block OAuth token exchange or refresh. The JSON body (containing
/// `client_secret`, `code`, or `refresh_token`) is passed strictly over stdin.
#[tauri::command]
pub async fn host_oauth_post(
    url: String,
    body: String,
    user_agent: String,
) -> Result<OAuthHttpResponse, String> {
    let valid_url = validate_oauth_token_url(&url)?.to_string();
    let safe_ua: String = user_agent
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect();

    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        use std::process::Stdio;

        let curl = resolve_curl_binary();
        let mut cmd = Command::new(&curl);
        cmd.args([
            "-sS",
            "--max-time",
            "30",
            "-X",
            "POST",
            "-H",
            "Accept: application/json",
            "-H",
            "Content-Type: application/json",
            "-H",
            &format!("User-Agent: {safe_ua}"),
            "--data-binary",
            "@-",
            "-D",
            "-",
            "--",
            &valid_url,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn curl for OAuth token exchange: {e}"))?;

        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(body.as_bytes())
                .map_err(|e| format!("Failed writing OAuth payload: {e}"))?;
        }

        let output = child
            .wait_with_output()
            .map_err(|e| format!("OAuth token request failed: {e}"))?;

        if !output.status.success() {
            let err_msg = String::from_utf8_lossy(&output.stderr);
            return Err(format!("OAuth HTTP request failed: {}", err_msg.trim()));
        }

        parse_curl_http_response(&output.stdout)
    })
    .await
    .map_err(|e| format!("OAuth task join error: {e}"))?
}

#[tauri::command]
pub fn host_open_path(path: String) -> Result<String, String> {
    let valid_path = validate_local_path(&path)?;
    if !Path::new(valid_path).exists() {
        return Ok(format!("Path does not exist: {valid_path}"));
    }
    match open_with_os_shell(valid_path) {
        Ok(true) => Ok(String::new()),
        Ok(false) => Ok("Failed to open path".to_string()),
        Err(e) => Ok(e),
    }
}

#[tauri::command]
pub fn host_show_item_in_folder(path: String) -> Result<(), String> {
    let valid_path = validate_local_path(&path)?;
    let target = PathBuf::from(valid_path);
    let dir = if target.is_dir() {
        target
    } else {
        target.parent().map(|p| p.to_path_buf()).unwrap_or(target)
    };

    if cfg!(target_os = "macos") {
        let _ = Command::new("open").args(["-R", valid_path]).spawn();
    } else if cfg!(target_os = "windows") {
        let _ = Command::new("explorer")
            .arg(format!("/select,{valid_path}"))
            .spawn();
    } else {
        let _ = Command::new("xdg-open").arg(dir).spawn();
    }
    Ok(())
}

#[tauri::command]
pub async fn host_move_to_trash(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let script = r#"set targetPath to system attribute "GHDL_TARGET_PATH"
tell application "Finder" to delete (POSIX file targetPath)"#;
            if let Ok(status) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_TARGET_PATH", &path)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(status) = Command::new("gio").args(["trash", &path]).status() {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = r#"
Add-Type -AssemblyName Microsoft.VisualBasic
$p = $env:GITHUB_DESKTOP_TARGET_PATH
if (Test-Path -LiteralPath $p -PathType Container) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
} elseif (Test-Path -LiteralPath $p) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
"#;
            if let Ok(status) = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .env("GITHUB_DESKTOP_TARGET_PATH", &path)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            fs::remove_dir_all(&path).map_err(|e| e.to_string())
        } else {
            fs::remove_file(&path).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn host_clipboard_write(text: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("pbcopy");
    #[cfg(target_os = "windows")]
    let mut cmd = Command::new("clip");
    #[cfg(target_os = "linux")]
    let mut cmd = if find_in_path("wl-copy").is_some() {
        Command::new("wl-copy")
    } else if find_in_path("xclip").is_some() {
        let mut c = Command::new("xclip");
        c.args(["-selection", "clipboard"]);
        c
    } else {
        let mut c = Command::new("xsel");
        c.args(["--clipboard", "--input"]);
        c
    };

    if let Ok(mut child) = cmd.stdin(std::process::Stdio::piped()).spawn() {
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let _ = stdin.write_all(text.as_bytes());
        }
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
pub fn host_guid_get() -> Result<String, String> {
    let guid_file = user_data_dir().join(".guid");
    match fs::read_to_string(&guid_file) {
        Ok(s) => Ok(s.trim().to_string()),
        Err(_) => Ok(String::new()),
    }
}

#[tauri::command]
pub fn host_guid_save(guid: String) -> Result<(), String> {
    let guid_file = user_data_dir().join(".guid");
    fs::write(&guid_file, guid).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn host_window_action(app: AppHandle, action: String) -> Result<serde_json::Value, String> {
    let Some(win) = app.get_webview_window("main") else {
        return Ok(serde_json::Value::Null);
    };

    match action.as_str() {
        "minimize" => {
            let _ = win.minimize();
            Ok(serde_json::Value::Null)
        }
        "maximize" => {
            let _ = win.maximize();
            Ok(serde_json::Value::Null)
        }
        "unmaximize" => {
            let _ = win.unmaximize();
            Ok(serde_json::Value::Null)
        }
        "close" => {
            let _ = win.close();
            Ok(serde_json::Value::Null)
        }
        "focus" => {
            let _ = win.set_focus();
            Ok(serde_json::Value::Null)
        }
        "is_focused" => Ok(serde_json::Value::Bool(win.is_focused().unwrap_or(true))),
        "is_maximized" => Ok(serde_json::Value::Bool(win.is_maximized().unwrap_or(false))),
        "get_state" => {
            let state = if win.is_fullscreen().unwrap_or(false) {
                "full-screen"
            } else if win.is_maximized().unwrap_or(false) {
                "maximized"
            } else if win.is_minimized().unwrap_or(false) {
                "minimized"
            } else {
                "normal"
            };
            Ok(serde_json::Value::String(state.to_string()))
        }
        _ => Ok(serde_json::Value::Null),
    }
}

#[tauri::command]
pub fn host_which(command: String) -> Option<String> {
    find_in_path(&command).map(|p| p.to_string_lossy().into_owned())
}

#[cfg(target_os = "windows")]
struct ComStaGuard(bool);

#[cfg(target_os = "windows")]
impl ComStaGuard {
    fn init() -> Self {
        use windows::Win32::System::Com::{
            CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };
        // SAFETY: Initializing COM on this dedicated `spawn_blocking` worker thread.
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        Self(hr.is_ok())
    }
}

#[cfg(target_os = "windows")]
impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: Paired with a successful `CoInitializeEx` on this same thread.
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

#[cfg(target_os = "windows")]
fn shell_item_to_path(item: &windows::Win32::UI::Shell::IShellItem) -> Option<String> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::SIGDN_FILESYSPATH;

    // SAFETY: `item` is a valid COM `IShellItem`; returned `PWSTR` is freed via `CoTaskMemFree`.
    let pwstr = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }.ok()?;
    let path = unsafe { pwstr.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(pwstr.as_ptr() as *const core::ffi::c_void)) };
    path.filter(|s| !s.is_empty())
}

#[cfg(target_os = "windows")]
fn windows_open_dialog(
    title: Option<&str>,
    default_path: Option<&str>,
    directory: bool,
) -> Option<String> {
    use windows::core::HSTRING;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS,
    };

    let _com = ComStaGuard::init();
    // SAFETY: COM is initialized; `FileOpenDialog` is the standard Vista+ Explorer dialog CLSID.
    let dialog: IFileOpenDialog =
        unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER) }.ok()?;

    // SAFETY: Standard COM calls on the newly created `IFileOpenDialog` instance.
    unsafe {
        let mut opts = dialog.GetOptions().ok()?;
        opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
        if directory {
            opts |= FOS_PICKFOLDERS;
        }
        let _ = dialog.SetOptions(opts);

        if let Some(t) = title {
            if !t.is_empty() {
                let _ = dialog.SetTitle(&HSTRING::from(t));
            }
        }

        if let Some(dp) = default_path {
            let candidate = Path::new(dp);
            let folder_path = if candidate.is_dir() {
                Some(candidate)
            } else {
                candidate.parent().filter(|p| p.is_dir())
            };
            if let Some(dir) = folder_path {
                let dir_str = dir.to_string_lossy();
                if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(
                    &HSTRING::from(dir_str.as_ref()),
                    None,
                ) {
                    let _ = dialog.SetFolder(&folder_item);
                }
            }
        }

        if dialog.Show(None).is_err() {
            return None;
        }

        let item = dialog.GetResult().ok()?;
        shell_item_to_path(&item)
    }
}

#[cfg(target_os = "windows")]
fn windows_save_dialog(title: Option<&str>, default_path: Option<&str>) -> Option<String> {
    use windows::core::HSTRING;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_OVERWRITEPROMPT,
    };

    let _com = ComStaGuard::init();
    // SAFETY: COM is initialized; `FileSaveDialog` is the standard Vista+ Explorer Save dialog CLSID.
    let dialog: IFileSaveDialog =
        unsafe { CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER) }.ok()?;

    // SAFETY: Standard COM calls on the newly created `IFileSaveDialog` instance.
    unsafe {
        let mut opts = dialog.GetOptions().ok()?;
        opts |= FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT;
        let _ = dialog.SetOptions(opts);

        if let Some(t) = title {
            if !t.is_empty() {
                let _ = dialog.SetTitle(&HSTRING::from(t));
            }
        }

        if let Some(dp) = default_path {
            let p = Path::new(dp);
            if p.is_dir() {
                let dir_str = p.to_string_lossy();
                if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(
                    &HSTRING::from(dir_str.as_ref()),
                    None,
                ) {
                    let _ = dialog.SetFolder(&folder_item);
                }
            } else {
                if let Some(parent) = p.parent().filter(|parent| parent.is_dir()) {
                    let dir_str = parent.to_string_lossy();
                    if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(
                        &HSTRING::from(dir_str.as_ref()),
                        None,
                    ) {
                        let _ = dialog.SetFolder(&folder_item);
                    }
                }
                if let Some(file_name) = p.file_name() {
                    let name_str = file_name.to_string_lossy();
                    let _ = dialog.SetFileName(&HSTRING::from(name_str.as_ref()));
                }
            }
        }

        if dialog.Show(None).is_err() {
            return None;
        }

        let item = dialog.GetResult().ok()?;
        shell_item_to_path(&item)
    }
}

fn is_valid_macos_bundle_id(bundle_id: &str) -> bool {
    !bundle_id.is_empty()
        && bundle_id.len() <= 256
        && bundle_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

#[cfg(any(target_os = "macos", test))]
fn trim_posix_trailing_slash(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() > 1 {
        trimmed.trim_end_matches('/').to_string()
    } else {
        trimmed.to_string()
    }
}

/// Resolve a macOS application `.app` bundle path from its bundle identifier
/// (e.g. `com.microsoft.VSCode`), backing GitHub Desktop's `app-path` lookup
/// for auto-detecting external editors and terminals on macOS.
#[tauri::command]
pub async fn host_app_path(bundle_id: String) -> Result<Option<String>, String> {
    if !is_valid_macos_bundle_id(&bundle_id) {
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let query = format!("kMDItemCFBundleIdentifier == '{bundle_id}'");
            if let Ok(out) = Command::new("mdfind").arg(&query).output() {
                if out.status.success() {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    let mut matches: Vec<String> = stdout
                        .lines()
                        .map(trim_posix_trailing_slash)
                        .filter(|p| !p.is_empty() && Path::new(p).exists())
                        .collect();
                    matches.sort_by_key(|p| {
                        if p.starts_with("/Applications/") {
                            0u8
                        } else if p.starts_with("/System/Applications/") {
                            1u8
                        } else {
                            2u8
                        }
                    });
                    if let Some(best) = matches.into_iter().next() {
                        return Ok(Some(best));
                    }
                }
            }

            // Fallback when Spotlight indexing is disabled: query LaunchServices.
            let script = r#"set bid to system attribute "GHDL_BUNDLE_ID"
POSIX path of (path to application id bid)"#;
            if let Ok(out) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_BUNDLE_ID", &bundle_id)
                .output()
            {
                if out.status.success() {
                    let path = trim_posix_trailing_slash(&String::from_utf8_lossy(&out.stdout));
                    if !path.is_empty() && Path::new(&path).exists() {
                        return Ok(Some(path));
                    }
                }
            }

            Ok(None)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = bundle_id;
        Ok(None)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDialogRequest {
    pub title: Option<String>,
    pub default_path: Option<String>,
    pub directory: Option<bool>,
}

#[tauri::command]
pub async fn host_open_dialog(req: OpenDialogRequest) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let script = r#"set targetPath to system attribute "GHDL_TARGET_PATH"
tell application "Finder" to delete (POSIX file targetPath)"#;
            if let Ok(status) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_TARGET_PATH", &path)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            if find_in_path("zenity").is_some() {
                let mut cmd = Command::new("zenity");
                cmd.arg("--file-selection");
                if req.directory.unwrap_or(false) {
                    cmd.arg("--directory");
                }
                if let Some(title) = req.title {
                    cmd.arg(format!("--title={title}"));
                }
                if let Some(default_path) = req.default_path {
                    cmd.arg(format!("--filename={default_path}/"));
                }
                if let Ok(out) = cmd.output() {
                    if out.status.success() {
                        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !p.is_empty() {
                            return Ok(Some(p));
                        }
                    }
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            return Ok(windows_open_dialog(
                req.title.as_deref(),
                req.default_path.as_deref(),
                req.directory.unwrap_or(false),
            ));
        }
        #[cfg(target_os = "macos")]
        {
            let pick_dir = req.directory.unwrap_or(false);
            let prompt = req
                .title
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(if pick_dir {
                    "Choose a folder"
                } else {
                    "Choose a file"
                });
            let default_path = req
                .default_path
                .as_deref()
                .filter(|p| !p.is_empty() && Path::new(p).exists())
                .unwrap_or("");
            let script = r#"set dlgPrompt to system attribute "GHDL_DIALOG_PROMPT"
set defPath to system attribute "GHDL_DEFAULT_PATH"
set pickDir to system attribute "GHDL_PICK_DIR"
if pickDir is "1" then
  if defPath is not "" then
    POSIX path of (choose folder with prompt dlgPrompt default location (POSIX file defPath))
  else
    POSIX path of (choose folder with prompt dlgPrompt)
  end if
else
  if defPath is not "" then
    POSIX path of (choose file with prompt dlgPrompt default location (POSIX file defPath))
  else
    POSIX path of (choose file with prompt dlgPrompt)
  end if
end if"#;
            if let Ok(out) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_DIALOG_PROMPT", prompt)
                .env("GHDL_DEFAULT_PATH", default_path)
                .env("GHDL_PICK_DIR", if pick_dir { "1" } else { "0" })
                .output()
            {
                if out.status.success() {
                    let p = trim_posix_trailing_slash(&String::from_utf8_lossy(&out.stdout));
                    if !p.is_empty() {
                        return Ok(Some(p));
                    }
                }
            }
            return Ok(None);
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        let _ = req;
        #[allow(unreachable_code)]
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDialogRequest {
    pub title: Option<String>,
    pub default_path: Option<String>,
}

#[tauri::command]
pub async fn host_save_dialog(req: SaveDialogRequest) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let script = r#"set targetPath to system attribute "GHDL_TARGET_PATH"
tell application "Finder" to delete (POSIX file targetPath)"#;
            if let Ok(status) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_TARGET_PATH", &path)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            if find_in_path("zenity").is_some() {
                let mut cmd = Command::new("zenity");
                cmd.args(["--file-selection", "--save", "--confirm-overwrite"]);
                if let Some(title) = req.title {
                    cmd.arg(format!("--title={title}"));
                }
                if let Some(default_path) = req.default_path {
                    cmd.arg(format!("--filename={default_path}"));
                }
                if let Ok(out) = cmd.output() {
                    if out.status.success() {
                        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !p.is_empty() {
                            return Ok(Some(p));
                        }
                    }
                }
            } else if find_in_path("kdialog").is_some() {
                let mut cmd = Command::new("kdialog");
                cmd.arg("--getsavefilename");
                cmd.arg(req.default_path.unwrap_or_else(|| ".".to_string()));
                if let Ok(out) = cmd.output() {
                    if out.status.success() {
                        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !p.is_empty() {
                            return Ok(Some(p));
                        }
                    }
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            return Ok(windows_save_dialog(
                req.title.as_deref(),
                req.default_path.as_deref(),
            ));
        }
        #[cfg(target_os = "macos")]
        {
            let prompt = req
                .title
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("Save file");
            let default_path = req
                .default_path
                .as_deref()
                .filter(|p| !p.is_empty() && Path::new(p).exists())
                .unwrap_or("");
            let script = r#"set dlgPrompt to system attribute "GHDL_DIALOG_PROMPT"
set defPath to system attribute "GHDL_DEFAULT_PATH"
if defPath is not "" then
  POSIX path of (choose file name with prompt dlgPrompt default location (POSIX file defPath))
else
  POSIX path of (choose file name with prompt dlgPrompt)
end if"#;
            if let Ok(out) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_DIALOG_PROMPT", prompt)
                .env("GHDL_DEFAULT_PATH", default_path)
                .output()
            {
                if out.status.success() {
                    let p = trim_posix_trailing_slash(&String::from_utf8_lossy(&out.stdout));
                    if !p.is_empty() {
                        return Ok(Some(p));
                    }
                }
            }
        }
        #[allow(unreachable_code)]
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn host_show_notification(title: String, body: String) -> Result<Option<String>, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let return_id = id.clone();

    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let script = r#"set targetPath to system attribute "GHDL_TARGET_PATH"
tell application "Finder" to delete (POSIX file targetPath)"#;
            if let Ok(status) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_TARGET_PATH", &path)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            if find_in_path("notify-send").is_some() {
                let _ = Command::new("notify-send")
                    .args(["--app-name=GitHub Desktop Lite", &title, &body])
                    .spawn();
                return Ok(Some(return_id));
            }
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = r#"
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$t = [System.Security.SecurityElement]::Escape($env:GITHUB_DESKTOP_NOTIFY_TITLE)
$b = [System.Security.SecurityElement]::Escape($env:GITHUB_DESKTOP_NOTIFY_BODY)
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.github.GitHubDesktopLite').Show($toast)
"#;
            let _ = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .env("GITHUB_DESKTOP_NOTIFY_TITLE", &title)
                .env("GITHUB_DESKTOP_NOTIFY_BODY", &body)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
            return Ok(Some(return_id));
        }
        #[cfg(target_os = "macos")]
        {
            let script = r#"set nTitle to system attribute "GHDL_NOTIFY_TITLE"
set nBody to system attribute "GHDL_NOTIFY_BODY"
display notification nBody with title nTitle"#;
            let _ = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_NOTIFY_TITLE", &title)
                .env("GHDL_NOTIFY_BODY", &body)
                .spawn();
            return Ok(Some(return_id));
        }
        #[allow(unreachable_code)]
        {
            let _ = (title, body, return_id);
            Ok(None)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

fn keyring_store_path() -> PathBuf {
    user_data_dir().join(".credentials.json")
}

fn read_keyring_map() -> HashMap<String, String> {
    let path = keyring_store_path();
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_keyring_map(map: &HashMap<String, String>) -> Result<(), String> {
    let path = keyring_store_path();
    let json = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Namespace native OS keyring entries so GitHub Desktop Lite never touches or
/// overwrites official GitHub Desktop's stored credentials.
fn lite_keyring_service(service: &str) -> String {
    if service.starts_with("GitHub Desktop Lite") {
        service.to_string()
    } else {
        format!("GitHub Desktop Lite - {service}")
    }
}

fn use_native_keyring() -> bool {
    // Portable mode must leave zero entries in the host OS credential store.
    resolve_portable_data_dir().is_none()
}

#[tauri::command]
pub fn host_keyring_get(service: String, account: String) -> Option<String> {
    if use_native_keyring() {
        if let Ok(entry) = keyring::Entry::new(&lite_keyring_service(&service), &account) {
            match entry.get_password() {
                Ok(pw) => return Some(pw),
                Err(keyring::Error::NoEntry) => {}
                Err(_) => {}
            }
        }
    }
    let map = read_keyring_map();
    map.get(&format!("{service}\0{account}")).cloned()
}

#[tauri::command]
pub fn host_keyring_set(service: String, account: String, password: String) -> Result<(), String> {
    if use_native_keyring() {
        if let Ok(entry) = keyring::Entry::new(&lite_keyring_service(&service), &account) {
            if entry.set_password(&password).is_ok() {
                return Ok(());
            }
        }
    }
    let mut map = read_keyring_map();
    map.insert(format!("{service}\0{account}"), password);
    write_keyring_map(&map)
}

#[tauri::command]
pub fn host_keyring_delete(service: String, account: String) -> Result<bool, String> {
    let mut removed = false;
    if use_native_keyring() {
        if let Ok(entry) = keyring::Entry::new(&lite_keyring_service(&service), &account) {
            if entry.delete_credential().is_ok() {
                removed = true;
            }
        }
    }
    let mut map = read_keyring_map();
    if map.remove(&format!("{service}\0{account}")).is_some() {
        removed = true;
        write_keyring_map(&map)?;
    }
    Ok(removed)
}

const PERF_LOG_MAX_BYTES: u64 = 8 * 1024 * 1024;
static PERF_LOG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfLogInfo {
    pub log_path: String,
    pub log_dir: String,
    pub size_bytes: u64,
    pub line_count: u64,
    pub rotated_size_bytes: u64,
}

fn perf_log_paths_in(logs_dir: &Path) -> (PathBuf, PathBuf) {
    (
        logs_dir.join("perf-profile.jsonl"),
        logs_dir.join("perf-profile.1.jsonl"),
    )
}

fn append_perf_log_lines_to(
    logs_dir: &Path,
    lines: &[String],
    max_bytes: u64,
) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    fs::create_dir_all(logs_dir).map_err(|e| format!("Failed to create logs directory: {e}"))?;
    let (active_path, rotated_path) = perf_log_paths_in(logs_dir);

    let mut payload = String::new();
    for line in lines {
        let clean = line.replace(['\r', '\n'], " ");
        let trimmed = clean.trim();
        if !trimmed.is_empty() {
            payload.push_str(trimmed);
            payload.push('\n');
        }
    }
    if payload.is_empty() {
        return Ok(());
    }

    let existing_size = fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
    if existing_size > 0 && existing_size.saturating_add(payload.len() as u64) > max_bytes {
        let _ = fs::remove_file(&rotated_path);
        let _ = fs::rename(&active_path, &rotated_path);
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&active_path)
        .map_err(|e| format!("Failed to open performance log: {e}"))?;
    file.write_all(payload.as_bytes())
        .map_err(|e| format!("Failed to write performance log: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn host_perf_log_append(lines: Vec<String>) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = PERF_LOG_LOCK
            .lock()
            .map_err(|_| "Performance log lock poisoned".to_string())?;
        let logs_dir = user_data_dir().join("logs");
        append_perf_log_lines_to(&logs_dir, &lines, PERF_LOG_MAX_BYTES)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn host_perf_log_info() -> Result<PerfLogInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = PERF_LOG_LOCK
            .lock()
            .map_err(|_| "Performance log lock poisoned".to_string())?;
        let logs_dir = user_data_dir().join("logs");
        let (active_path, rotated_path) = perf_log_paths_in(&logs_dir);
        let size_bytes = fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
        let rotated_size_bytes = fs::metadata(&rotated_path).map(|m| m.len()).unwrap_or(0);
        let line_count = if size_bytes > 0 {
            fs::read(&active_path)
                .map(|bytes| bytes.iter().filter(|&&b| b == b'\n').count() as u64)
                .unwrap_or(0)
        } else {
            0
        };
        Ok(PerfLogInfo {
            log_path: active_path.to_string_lossy().into_owned(),
            log_dir: logs_dir.to_string_lossy().into_owned(),
            size_bytes,
            line_count,
            rotated_size_bytes,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn host_perf_log_clear() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = PERF_LOG_LOCK
            .lock()
            .map_err(|_| "Performance log lock poisoned".to_string())?;
        let logs_dir = user_data_dir().join("logs");
        let (active_path, rotated_path) = perf_log_paths_in(&logs_dir);
        let _ = fs::remove_file(&active_path);
        let _ = fs::remove_file(&rotated_path);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn host_log(level: String, message: String) {
    if std::env::var_os("GITHUB_DESKTOP_TRACE_LOG").is_some() || level == "error" {
        eprintln!("[renderer:{level}] {message}");
    }
}

#[tauri::command]
pub fn trace_dom(text: String) {
    eprintln!("window dom: {text}");
}

#[tauri::command]
pub fn trace_console(level: String, text: String) {
    eprintln!("window console.{level}: {text}");
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PathStorageInfo {
    pub path: String,
    /// "local" | "network" | "unknown"
    pub kind: String,
    /// Filesystem or OS drive type detail (e.g. "drive_remote", "cifs", "ext4")
    pub detail: String,
}

fn classify_fs_type(fs_type: &str) -> (&'static str, String) {
    let lower = fs_type.trim().to_ascii_lowercase();
    match lower.as_str() {
        "cifs" | "smb" | "smb2" | "smb3" | "smbfs" | "nfs" | "nfs4" | "fuse.sshfs" | "sshfs"
        | "fuse.rclone" | "fuse.gvfsd-fuse" | "davfs" | "webdav" | "afpfs" | "9p" | "afs"
        | "ceph" | "glusterfs" | "lustre" | "ncpfs" | "ocfs2" | "vmhgfs" | "vboxsf" => {
            ("network", lower)
        }
        "ext2" | "ext3" | "ext4" | "btrfs" | "xfs" | "zfs" | "f2fs" | "ntfs" | "ntfs3" | "vfat"
        | "exfat" | "apfs" | "hfs" | "tmpfs" | "overlay" | "reiserfs" | "jfs" => ("local", lower),
        // WSL `drvfs` can back either local Windows drives (C:) or mapped SMB
        // shares (W:), so leave it unknown to let user path rules decide.
        _ => ("unknown", lower),
    }
}

#[cfg(any(target_os = "linux", test))]
fn unescape_mountinfo_path(raw: &str) -> String {
    raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_mountinfo(contents: &str) -> Vec<(String, String)> {
    let mut mounts = Vec::new();
    for line in contents.lines() {
        let Some((left, right)) = line.split_once(" - ") else {
            continue;
        };
        let left_fields: Vec<&str> = left.split_whitespace().collect();
        let right_fields: Vec<&str> = right.split_whitespace().collect();
        if left_fields.len() < 5 || right_fields.is_empty() {
            continue;
        }
        let mount_point = unescape_mountinfo_path(left_fields[4]);
        let fs_type = right_fields[0].to_string();
        mounts.push((mount_point, fs_type));
    }
    mounts
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn classify_from_mount_table(path: &str, mounts: &[(String, String)]) -> PathStorageInfo {
    let normalized = path.trim_end_matches('/');
    let cmp_path = if normalized.is_empty() {
        "/"
    } else {
        normalized
    };

    let mut best: Option<(&str, &str)> = None;
    for (mp, fs_type) in mounts {
        let mp_norm = mp.trim_end_matches('/');
        let mp_cmp = if mp_norm.is_empty() { "/" } else { mp_norm };
        let matches = if mp_cmp == "/" {
            cmp_path.starts_with('/')
        } else {
            cmp_path == mp_cmp
                || (cmp_path.starts_with(mp_cmp)
                    && cmp_path.as_bytes().get(mp_cmp.len()) == Some(&b'/'))
        };
        if matches {
            let better = match best {
                None => true,
                Some((prev_mp, _)) => mp_cmp.len() > prev_mp.len(),
            };
            if better {
                best = Some((mp_cmp, fs_type.as_str()));
            }
        }
    }

    match best {
        Some((_, fs_type)) => {
            let (kind, detail) = classify_fs_type(fs_type);
            PathStorageInfo {
                path: path.to_string(),
                kind: kind.to_string(),
                detail,
            }
        }
        None => PathStorageInfo {
            path: path.to_string(),
            kind: "unknown".to_string(),
            detail: "unmatched".to_string(),
        },
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_mount_output(contents: &str) -> Vec<(String, String)> {
    // Format: "<device> on <mount_point> (<fstype>, opt1, opt2)"
    let mut mounts = Vec::new();
    for line in contents.lines() {
        let Some((_, rest)) = line.split_once(" on ") else {
            continue;
        };
        let Some((mount_point, paren)) = rest.rsplit_once(" (") else {
            continue;
        };
        let fs_type = paren
            .trim_end_matches(')')
            .split(',')
            .next()
            .unwrap_or("")
            .trim();
        if !mount_point.is_empty() && !fs_type.is_empty() {
            mounts.push((mount_point.to_string(), fs_type.to_string()));
        }
    }
    mounts
}

#[cfg(target_os = "windows")]
fn classify_windows_path(path: &str) -> PathStorageInfo {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(lp_root_path_name: *const u16) -> u32;
    }

    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const DRIVE_REMOTE: u32 = 4;
    const DRIVE_CDROM: u32 = 5;
    const DRIVE_RAMDISK: u32 = 6;

    let trimmed = path.trim();
    if trimmed.starts_with(r"\\?\UNC\") || trimmed.starts_with(r"\\") {
        // Note: `\\?\C:\...` is a local extended-length path, not UNC.
        if !trimmed.starts_with(r"\\?\") || trimmed.starts_with(r"\\?\UNC\") {
            return PathStorageInfo {
                path: path.to_string(),
                kind: "network".to_string(),
                detail: "unc".to_string(),
            };
        }
    }

    let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    let bytes = stripped.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let root_utf16: Vec<u16> = format!("{drive}:\\\0").encode_utf16().collect();
        // SAFETY: `root_utf16` is a valid NUL-terminated UTF-16 string.
        let drive_type = unsafe { GetDriveTypeW(root_utf16.as_ptr()) };
        let (kind, detail) = match drive_type {
            DRIVE_REMOTE => ("network", "drive_remote"),
            DRIVE_FIXED => ("local", "drive_fixed"),
            DRIVE_RAMDISK => ("local", "drive_ramdisk"),
            DRIVE_REMOVABLE => ("local", "drive_removable"),
            DRIVE_CDROM => ("local", "drive_cdrom"),
            _ => ("unknown", "drive_unknown"),
        };
        return PathStorageInfo {
            path: path.to_string(),
            kind: kind.to_string(),
            detail: detail.to_string(),
        };
    }

    PathStorageInfo {
        path: path.to_string(),
        kind: "unknown".to_string(),
        detail: "unrecognized".to_string(),
    }
}

/// Non-root OS heuristic to classify repository paths as local vs network/SMB.
#[tauri::command]
pub async fn host_classify_paths(paths: Vec<String>) -> Result<Vec<PathStorageInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            Ok(paths.iter().map(|p| classify_windows_path(p)).collect())
        }
        #[cfg(target_os = "macos")]
        {
            let script = r#"set targetPath to system attribute "GHDL_TARGET_PATH"
tell application "Finder" to delete (POSIX file targetPath)"#;
            if let Ok(status) = Command::new("osascript")
                .args(["-e", script])
                .env("GHDL_TARGET_PATH", &path)
                .status()
            {
                if status.success() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            let mounts = fs::read_to_string("/proc/self/mountinfo")
                .map(|s| parse_linux_mountinfo(&s))
                .unwrap_or_default();
            Ok(paths
                .iter()
                .map(|p| classify_from_mount_table(p, &mounts))
                .collect())
        }
        #[cfg(target_os = "macos")]
        {
            let mounts = Command::new("mount")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| parse_macos_mount_output(&String::from_utf8_lossy(&o.stdout)))
                .unwrap_or_default();
            Ok(paths
                .iter()
                .map(|p| classify_from_mount_table(p, &mounts))
                .collect())
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
        {
            Ok(paths
                .into_iter()
                .map(|path| PathStorageInfo {
                    path,
                    kind: "unknown".to_string(),
                    detail: "unsupported".to_string(),
                })
                .collect())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{
        append_perf_log_lines_to, classify_from_mount_table, is_valid_macos_bundle_id,
        parse_curl_http_response, parse_linux_mountinfo, parse_macos_mount_output,
        perf_log_paths_in, trim_posix_trailing_slash, validate_external_url,
        validate_oauth_token_url,
    };

    #[test]
    fn validates_and_parses_oauth_http_responses() {
        assert!(validate_oauth_token_url("https://github.com/login/oauth/access_token").is_ok());
        assert!(
            validate_oauth_token_url("https://ghe.example.com/login/oauth/access_token").is_ok()
        );
        assert!(validate_oauth_token_url("http://github.com/login/oauth/access_token").is_err());
        assert!(validate_oauth_token_url("https://github.com/other/path").is_err());
        assert!(
            validate_oauth_token_url("https://github.com/login/oauth/access_token?foo=1").is_err()
        );

        let raw = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200 \r\nContent-Type: application/json\r\nX-RateLimit-Remaining: 59\r\n\r\n{\"access_token\":\"tok\",\"token_type\":\"bearer\"}";
        let parsed = parse_curl_http_response(raw);
        assert!(parsed.is_ok());
        if let Ok(resp) = parsed {
            assert_eq!(resp.status, 200);
            assert_eq!(
                resp.headers.get("x-ratelimit-remaining").map(String::as_str),
                Some("59")
            );
            assert_eq!(
                resp.body,
                r#"{"access_token":"tok","token_type":"bearer"}"#
            );
        }
    }

    #[test]
    fn appends_and_rotates_perf_log() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("ghdl-perf-log-test-{nanos}"));
        let (active, rotated) = perf_log_paths_in(&dir);

        assert!(
            append_perf_log_lines_to(&dir, &[r#"{"type":"git-cmd","ms":12}"#.to_string()], 64)
                .is_ok()
        );
        assert!(active.is_file());
        assert!(!rotated.exists());

        // Trigger rotation past 64 bytes
        assert!(append_perf_log_lines_to(
            &dir,
            &[r#"{"type":"sync-job","repo":"PHOTONIA","totalMs":1234}"#.to_string()],
            64
        )
        .is_ok());
        assert!(active.is_file());
        assert!(rotated.is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_macos_bundle_ids_and_paths() {
        assert!(is_valid_macos_bundle_id("com.microsoft.VSCode"));
        assert!(is_valid_macos_bundle_id("dev.zed.Zed-Preview"));
        assert!(!is_valid_macos_bundle_id(""));
        assert!(!is_valid_macos_bundle_id("com.bad' || true"));
        assert!(!is_valid_macos_bundle_id("com.bad space"));
        assert_eq!(
            trim_posix_trailing_slash("/Applications/Visual Studio Code.app/\n"),
            "/Applications/Visual Studio Code.app"
        );
        assert_eq!(trim_posix_trailing_slash("/"), "/");
    }

    #[test]
    fn validates_external_url_schemes() {
        assert!(validate_external_url("https://github.com/owner/repo?a=1&b=2").is_ok());
        assert!(validate_external_url("http://localhost:3000").is_ok());
        assert!(validate_external_url("mailto:user@example.com").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("ms-msdt:/id").is_err());
        assert!(validate_external_url("https://github.com/a\nb").is_err());
        assert!(validate_external_url("").is_err());
    }

    #[test]
    fn classifies_linux_mountinfo_entries() {
        let sample = "\
22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw
54 22 0:42 / /mnt/nas/work rw,relatime - cifs //nas/work rw
55 22 0:43 / /mnt/e rw,noatime - drvfs E:\\ rw
";
        let mounts = parse_linux_mountinfo(sample);
        assert_eq!(
            classify_from_mount_table("/home/vlad/repo", &mounts).kind,
            "local"
        );
        assert_eq!(
            classify_from_mount_table("/mnt/nas/work/proj", &mounts).kind,
            "network"
        );
        assert_eq!(
            classify_from_mount_table("/mnt/e/GH/desktop", &mounts).kind,
            "unknown"
        );
    }

    #[test]
    fn classifies_macos_mount_output() {
        let sample = "\
/dev/disk3s1 on / (apfs, sealed, local, read-only)
//vlad@nas/code on /Volumes/Code Share (smbfs, nodev, nosuid)
";
        let mounts = parse_macos_mount_output(sample);
        assert_eq!(
            classify_from_mount_table("/Users/vlad/repo", &mounts).kind,
            "local"
        );
        assert_eq!(
            classify_from_mount_table("/Volumes/Code Share/Photonia", &mounts).kind,
            "network"
        );
    }
}
