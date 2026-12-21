use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::host_bridge::{resolve_portable_data_dir, user_data_dir};

/// Tauri event emitted when an OAuth / `openrepo` deep-link URL arrives.
pub const DEEP_LINK_EVENT: &str = "app-deep-link";

/// Protocol scheme used by GitHub Desktop's dev OAuth client (`devClientId`).
/// Distinct from official GitHub Desktop's `x-github-client` /
/// `x-github-desktop-auth`, so registering it never collides with an official
/// installation on the same machine.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub const OAUTH_PROTOCOL_SCHEME: &str = "x-github-desktop-dev-auth";

/// Protocol scheme used by GitHub.com's "Open with GitHub Desktop" links.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub const BROWSER_PROTOCOL_SCHEME: &str = "x-github-client";

static INITIAL_DEEP_LINK: Mutex<Option<String>> = Mutex::new(None);
static INITIAL_DEEP_LINK_CONSUMED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserIntegrationBackup {
    previous_command: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserIntegrationStatus {
    pub registered_by: String,
    pub current_command: Option<String>,
    pub expected_command: String,
    pub can_restore: bool,
    pub backup_command: Option<String>,
    pub supported: bool,
}

fn ipc_port_file() -> PathBuf {
    user_data_dir().join(".ipc-port")
}

fn browser_backup_file() -> PathBuf {
    user_data_dir().join("browser-integration-backup.json")
}

/// Capture any deep-link URL passed on cold start so the frontend can consume
/// it once its `url-action` listener is attached.
pub fn capture_initial_deep_link() {
    if let Some(url) = deep_link_from_args() {
        if let Ok(mut guard) = INITIAL_DEEP_LINK.lock() {
            *guard = Some(url);
        }
    }
}

/// Consume the initial cold-start deep-link URL (at most once).
#[tauri::command]
pub fn host_take_initial_deep_link() -> Option<String> {
    INITIAL_DEEP_LINK_CONSUMED.store(true, Ordering::SeqCst);
    INITIAL_DEEP_LINK
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

/// Check whether a URL uses one of the deep-link schemes handled by GitHub
/// Desktop Lite.
pub fn is_supported_deep_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("x-github-desktop-dev-auth://")
        || lower.starts_with("x-github-client://")
        || lower.starts_with("x-github-desktop-auth://")
}

/// Handle a deep-link URL delivered directly by the OS (e.g. macOS
/// `RunEvent::Opened`). Buffers the URL if the frontend has not consumed the
/// initial deep link yet, or emits immediately if the UI is already listening.
#[cfg(target_os = "macos")]
pub fn handle_os_deep_link(app: &AppHandle, url: &str) {
    if !is_supported_deep_link(url) {
        return;
    }

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }

    if INITIAL_DEEP_LINK_CONSUMED.load(Ordering::SeqCst) {
        let _ = app.emit(DEEP_LINK_EVENT, url.to_string());
    } else if let Ok(mut guard) = INITIAL_DEEP_LINK.lock() {
        *guard = Some(url.to_string());
    }
}

/// Extract a supported deep-link URL (`x-github-desktop-dev-auth://...` or
/// `x-github-client://...`) from process arguments.
pub fn deep_link_from_args() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|arg| is_supported_deep_link(arg))
}

/// If another instance of GitHub Desktop Lite is already running and this
/// invocation received a deep-link URL (e.g. from the browser after GitHub
/// OAuth), forward the URL to the running instance and return `true` so this
/// helper process can exit immediately.
pub fn try_forward_deep_link_to_running_instance() -> bool {
    let Some(url) = deep_link_from_args() else {
        return false;
    };

    let Ok(contents) = fs::read_to_string(ipc_port_file()) else {
        return false;
    };
    let mut parts = contents.split_whitespace();
    let Some(port_str) = parts.next() else {
        return false;
    };
    let Some(token) = parts.next() else {
        return false;
    };
    let Ok(port) = port_str.parse::<u16>() else {
        return false;
    };

    let addr = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect(&addr) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));

    if writeln!(stream, "{token} {url}").is_err() {
        return false;
    }
    let _ = stream.flush();

    let mut ack = String::new();
    let mut reader = BufReader::new(stream);
    let _ = reader.read_line(&mut ack);
    ack.trim() == "OK"
}

/// Start a local authenticated loopback listener so OAuth redirect launches can
/// hand their URL directly to the running window.
pub fn start_deep_link_listener(app: AppHandle) {
    let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
        return;
    };
    let Ok(addr) = listener.local_addr() else {
        return;
    };
    let token = Uuid::new_v4().to_string();
    let port_path = ipc_port_file();
    if fs::write(&port_path, format!("{} {token}\n", addr.port())).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&port_path, fs::Permissions::from_mode(0o600));
    }

    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let trimmed = line.trim();
            let Some((recv_token, url)) = trimmed.split_once(' ') else {
                continue;
            };
            if recv_token != token || url.is_empty() {
                continue;
            }

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
            let _ = app.emit(DEEP_LINK_EVENT, url.to_string());

            let mut stream = reader.into_inner();
            let _ = writeln!(stream, "OK");
            let _ = stream.flush();
        }
    });
}

pub fn cleanup_deep_link_listener() {
    let _ = fs::remove_file(ipc_port_file());
}

/// Register the `x-github-desktop-dev-auth://` custom URL protocol for the
/// current user so GitHub OAuth sign-in redirects back to this executable
/// without touching official GitHub Desktop's `x-github-client://` handler.
#[tauri::command]
pub fn host_register_oauth_protocol() -> Result<(), String> {
    let exe =
        std::env::current_exe().map_err(|e| format!("Unable to locate current executable: {e}"))?;
    let exe_str = exe.to_string_lossy().into_owned();
    let portable_arg = if resolve_portable_data_dir().is_some() {
        " --portable"
    } else {
        ""
    };

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let base_key = format!(r"HKCU\Software\Classes\{OAUTH_PROTOCOL_SCHEME}");
        let cmd_key = format!(r"{base_key}\shell\open\command");
        let cmd_value = format!("\"{exe_str}\"{portable_arg} \"%1\"");

        let commands: [Vec<String>; 3] = [
            vec![
                "add".into(),
                base_key.clone(),
                "/ve".into(),
                "/t".into(),
                "REG_SZ".into(),
                "/d".into(),
                "URL:GitHub Desktop Lite OAuth Protocol".into(),
                "/f".into(),
            ],
            vec![
                "add".into(),
                base_key,
                "/v".into(),
                "URL Protocol".into(),
                "/t".into(),
                "REG_SZ".into(),
                "/d".into(),
                String::new(),
                "/f".into(),
            ],
            vec![
                "add".into(),
                cmd_key,
                "/ve".into(),
                "/t".into(),
                "REG_SZ".into(),
                "/d".into(),
                cmd_value,
                "/f".into(),
            ],
        ];

        for args in commands {
            let status = Command::new("reg")
                .args(&args)
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| format!("Failed to run reg.exe: {e}"))?;
            if !status.success() {
                return Err("Failed to register OAuth protocol handler in HKCU".to_string());
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let apps_dir = dirs::data_local_dir()
            .unwrap_or_else(user_data_dir)
            .join("applications");
        let _ = fs::create_dir_all(&apps_dir);
        let desktop_file = apps_dir.join("github-desktop-lite-oauth.desktop");
        let entry = format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name=GitHub Desktop Lite\n\
             Exec=\"{exe_str}\"{portable_arg} %u\n\
             NoDisplay=true\n\
             MimeType=x-scheme-handler/{OAUTH_PROTOCOL_SCHEME};\n"
        );
        fs::write(&desktop_file, entry).map_err(|e| e.to_string())?;
        let _ = Command::new("xdg-mime")
            .args([
                "default",
                "github-desktop-lite-oauth.desktop",
                &format!("x-scheme-handler/{OAUTH_PROTOCOL_SCHEME}"),
            ])
            .status();
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = (exe_str, portable_arg);
        Ok(())
    }
}

#[cfg(any(target_os = "windows", test))]
fn parse_reg_query_default_value(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        for marker in ["REG_EXPAND_SZ", "REG_SZ"] {
            if let Some(idx) = line.find(marker) {
                let value = line[idx + marker.len()..].trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn classify_protocol_command(current: Option<&str>, expected_exe_or_id: &str) -> &'static str {
    let Some(raw) = current.map(str::trim).filter(|s| !s.is_empty()) else {
        return "none";
    };
    let lower = raw.to_ascii_lowercase();
    let expected_lower = expected_exe_or_id.to_ascii_lowercase();
    if !expected_lower.is_empty() && lower.contains(&expected_lower) {
        return "lite";
    }
    if lower.contains("github-desktop-lite") {
        // Another copy/path of GitHub Desktop Lite — classify as "other" so
        // the user can re-register to the currently running executable.
        return "other";
    }
    if lower.contains("githubdesktop.exe")
        || lower.contains("github-desktop")
        || lower.contains("github desktop")
    {
        return "official";
    }
    "other"
}

fn read_browser_backup() -> Option<BrowserIntegrationBackup> {
    let data = fs::read_to_string(browser_backup_file()).ok()?;
    serde_json::from_str(&data).ok()
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn write_browser_backup(previous_command: Option<String>) {
    let backup = BrowserIntegrationBackup { previous_command };
    if let Ok(json) = serde_json::to_string_pretty(&backup) {
        let _ = fs::write(browser_backup_file(), json);
    }
}

fn current_exe_command_parts() -> Result<(String, String), String> {
    let exe =
        std::env::current_exe().map_err(|e| format!("Unable to locate current executable: {e}"))?;
    let exe_str = exe.to_string_lossy().into_owned();
    let portable_arg = if resolve_portable_data_dir().is_some() {
        " --portable".to_string()
    } else {
        String::new()
    };
    Ok((exe_str, portable_arg))
}

#[cfg(target_os = "windows")]
fn query_browser_protocol_handler() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let cmd_key = format!(r"HKCU\Software\Classes\{BROWSER_PROTOCOL_SCHEME}\shell\open\command");
    let output = Command::new("reg")
        .args(["query", &cmd_key, "/ve"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_reg_query_default_value(&stdout)
}

#[cfg(target_os = "windows")]
fn write_windows_browser_protocol(cmd_value: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let base_key = format!(r"HKCU\Software\Classes\{BROWSER_PROTOCOL_SCHEME}");
    let cmd_key = format!(r"{base_key}\shell\open\command");

    let commands: [Vec<String>; 3] = [
        vec![
            "add".into(),
            base_key.clone(),
            "/ve".into(),
            "/t".into(),
            "REG_SZ".into(),
            "/d".into(),
            "URL:GitHub Desktop Protocol".into(),
            "/f".into(),
        ],
        vec![
            "add".into(),
            base_key,
            "/v".into(),
            "URL Protocol".into(),
            "/t".into(),
            "REG_SZ".into(),
            "/d".into(),
            String::new(),
            "/f".into(),
        ],
        vec![
            "add".into(),
            cmd_key,
            "/ve".into(),
            "/t".into(),
            "REG_SZ".into(),
            "/d".into(),
            cmd_value.to_string(),
            "/f".into(),
        ],
    ];

    for args in commands {
        let status = Command::new("reg")
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to run reg.exe: {e}"))?;
        if !status.success() {
            return Err("Failed to update x-github-client protocol handler in HKCU".to_string());
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn delete_windows_browser_protocol() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let base_key = format!(r"HKCU\Software\Classes\{BROWSER_PROTOCOL_SCHEME}");
    let _ = Command::new("reg")
        .args(["delete", &base_key, "/f"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("Failed to run reg.exe: {e}"))?;
    Ok(())
}

#[cfg(target_os = "linux")]
const LINUX_BROWSER_DESKTOP_ID: &str = "github-desktop-lite-browser.desktop";

#[cfg(target_os = "linux")]
fn query_browser_protocol_handler() -> Option<String> {
    let output = Command::new("xdg-mime")
        .args([
            "query",
            "default",
            &format!("x-scheme-handler/{BROWSER_PROTOCOL_SCHEME}"),
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if val.is_empty() {
        None
    } else {
        Some(val)
    }
}

#[tauri::command]
pub fn host_get_browser_integration_status() -> Result<BrowserIntegrationStatus, String> {
    let (exe_str, portable_arg) = current_exe_command_parts()?;
    let backup = read_browser_backup();

    #[cfg(target_os = "windows")]
    {
        let expected_command = format!("\"{exe_str}\"{portable_arg} \"%1\"");
        let current_command = query_browser_protocol_handler();
        let registered_by = classify_protocol_command(current_command.as_deref(), &exe_str);
        Ok(BrowserIntegrationStatus {
            registered_by: registered_by.to_string(),
            current_command,
            expected_command,
            can_restore: backup.is_some(),
            backup_command: backup.and_then(|b| b.previous_command),
            supported: true,
        })
    }

    #[cfg(target_os = "linux")]
    {
        let expected_command = format!("\"{exe_str}\"{portable_arg} %u");
        let current_command = query_browser_protocol_handler();
        let registered_by =
            classify_protocol_command(current_command.as_deref(), LINUX_BROWSER_DESKTOP_ID);
        Ok(BrowserIntegrationStatus {
            registered_by: registered_by.to_string(),
            current_command,
            expected_command,
            can_restore: backup.is_some(),
            backup_command: backup.and_then(|b| b.previous_command),
            supported: true,
        })
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let expected_command = format!("\"{exe_str}\"{portable_arg}");
        Ok(BrowserIntegrationStatus {
            registered_by: "none".to_string(),
            current_command: None,
            expected_command,
            can_restore: backup.is_some(),
            backup_command: backup.and_then(|b| b.previous_command),
            supported: false,
        })
    }
}

#[tauri::command]
pub fn host_register_browser_integration() -> Result<BrowserIntegrationStatus, String> {
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Err("Browser protocol registration is controlled by macOS app bundle metadata.".to_string())
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        let (exe_str, portable_arg) = current_exe_command_parts()?;
        let status_before = host_get_browser_integration_status()?;

        // Preserve the prior non-Lite handler so the user can always restore
        // official GitHub Desktop (or remove the key if none existed before).
        if status_before.registered_by != "lite" {
            let should_write_backup = match read_browser_backup() {
                None => true,
                Some(existing) => {
                    existing.previous_command.is_none() && status_before.current_command.is_some()
                }
            };
            if should_write_backup {
                write_browser_backup(status_before.current_command.clone());
            }
        }

        #[cfg(target_os = "windows")]
        {
            let cmd_value = format!("\"{exe_str}\"{portable_arg} \"%1\"");
            write_windows_browser_protocol(&cmd_value)?;
        }

        #[cfg(target_os = "linux")]
        {
            let apps_dir = dirs::data_local_dir()
                .unwrap_or_else(user_data_dir)
                .join("applications");
            let _ = fs::create_dir_all(&apps_dir);
            let desktop_file = apps_dir.join(LINUX_BROWSER_DESKTOP_ID);
            let entry = format!(
                "[Desktop Entry]\n\
                 Type=Application\n\
                 Name=GitHub Desktop Lite\n\
                 Exec=\"{exe_str}\"{portable_arg} %u\n\
                 NoDisplay=true\n\
                 MimeType=x-scheme-handler/{BROWSER_PROTOCOL_SCHEME};\n"
            );
            fs::write(&desktop_file, entry).map_err(|e| e.to_string())?;
            let status = Command::new("xdg-mime")
                .args([
                    "default",
                    LINUX_BROWSER_DESKTOP_ID,
                    &format!("x-scheme-handler/{BROWSER_PROTOCOL_SCHEME}"),
                ])
                .status()
                .map_err(|e| format!("Failed to run xdg-mime: {e}"))?;
            if !status.success() {
                return Err("xdg-mime failed to register x-github-client handler".to_string());
            }
        }

        host_get_browser_integration_status()
    }
}

#[tauri::command]
pub fn host_restore_browser_integration() -> Result<BrowserIntegrationStatus, String> {
    let Some(backup) = read_browser_backup() else {
        return host_get_browser_integration_status();
    };

    #[cfg(target_os = "windows")]
    {
        if let Some(prev) = backup.previous_command.as_deref() {
            write_windows_browser_protocol(prev)?;
        } else {
            delete_windows_browser_protocol()?;
        }
    }

    #[cfg(target_os = "linux")]
    {
        let apps_dir = dirs::data_local_dir()
            .unwrap_or_else(user_data_dir)
            .join("applications");
        let _ = fs::remove_file(apps_dir.join(LINUX_BROWSER_DESKTOP_ID));
        if let Some(prev) = backup.previous_command.as_deref() {
            let _ = Command::new("xdg-mime")
                .args([
                    "default",
                    prev,
                    &format!("x-scheme-handler/{BROWSER_PROTOCOL_SCHEME}"),
                ])
                .status();
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = backup;
    }

    let _ = fs::remove_file(browser_backup_file());
    host_get_browser_integration_status()
}

#[cfg(test)]
mod tests {
    use super::{classify_protocol_command, parse_reg_query_default_value};

    #[test]
    fn parses_windows_reg_query_default_value() {
        let sample = "\r\nHKEY_CURRENT_USER\\Software\\Classes\\x-github-client\\shell\\open\\command\r\n    (Default)    REG_SZ    \"C:\\Users\\vlad\\AppData\\Local\\GitHubDesktop\\app-3.4.0\\GitHubDesktop.exe\" --protocol-launcher \"%1\"\r\n\r\n";
        assert_eq!(
            parse_reg_query_default_value(sample).as_deref(),
            Some(
                "\"C:\\Users\\vlad\\AppData\\Local\\GitHubDesktop\\app-3.4.0\\GitHubDesktop.exe\" --protocol-launcher \"%1\""
            )
        );
        assert_eq!(parse_reg_query_default_value(""), None);
    }

    #[test]
    fn classifies_protocol_handlers_accurately() {
        let exe = r"E:\GH\desktop\src-tauri\target\release\github-desktop-lite.exe";
        assert_eq!(classify_protocol_command(None, exe), "none");
        assert_eq!(
            classify_protocol_command(
                Some(r#""E:\GH\desktop\src-tauri\target\release\github-desktop-lite.exe" "%1""#),
                exe
            ),
            "lite"
        );
        assert_eq!(
            classify_protocol_command(
                Some(
                    r#""C:\Users\vlad\AppData\Local\GitHubDesktop\app-3.4.0\GitHubDesktop.exe" --protocol-launcher "%1""#
                ),
                exe
            ),
            "official"
        );
        assert_eq!(
            classify_protocol_command(Some(r#""D:\OldCopy\github-desktop-lite.exe" "%1""#), exe),
            "other"
        );
    }
}
