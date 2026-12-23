mod deep_link;
mod desktop_import;
mod fs_bridge;
mod host_bridge;
mod menu_bridge;
mod process_bridge;

use std::sync::Arc;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::host_bridge::{build_bootstrap_info, resolve_portable_data_dir};
use crate::process_bridge::ProcessManager;

/// Environment variable that logs the rendered page text whenever it changes.
const DOM_TRACE_ENV: &str = "GITHUB_DESKTOP_TRACE_DOM";

/// Environment variable that forwards renderer console errors and exceptions to stderr.
const CONSOLE_TRACE_ENV: &str = "GITHUB_DESKTOP_TRACE_CONSOLE";

const DOM_TRACE_SCRIPT: &str = r#"
window.addEventListener('load', () => {
  let last = null;
  setInterval(() => {
    const text = document.body ? document.body.innerText.replace(/\s+/g, ' ').trim() : '';
    if (text !== last) {
      last = text;
      window.__TAURI__.core.invoke('trace_dom', { text });
    }
  }, 1000);
});
"#;

const CONSOLE_TRACE_SCRIPT: &str = r#"
(() => {
  const send = (level, parts) => {
    try {
      const text = parts.map(p => {
        if (p instanceof Error) return p.stack || p.message;
        if (typeof p === 'string') return p;
        try { return JSON.stringify(p); } catch { return String(p); }
      }).join(' ');
      window.__TAURI__.core.invoke('trace_console', { level, text });
    } catch {}
  };
  for (const level of ['error', 'warn']) {
    const orig = console[level];
    console[level] = (...args) => {
      send(level, args);
      return orig.apply(console, args);
    };
  }
  window.addEventListener('error', ev => {
    send('uncaught', [ev.message, ev.filename + ':' + ev.lineno, ev.error]);
  });
  window.addEventListener('unhandledrejection', ev => {
    send('unhandledrejection', [ev.reason]);
  });
})();
"#;

fn tracing_dom() -> bool {
    std::env::var_os(DOM_TRACE_ENV).is_some()
}

fn tracing_console() -> bool {
    cfg!(debug_assertions) || std::env::var_os(CONSOLE_TRACE_ENV).is_some()
}

pub fn run() {
    // If launched by the OS to handle an OAuth or `openrepo` deep link while an
    // instance is already running, hand the URL off and exit right away.
    if deep_link::try_forward_deep_link_to_running_instance() {
        return;
    }

    // Otherwise capture any cold-start deep link so the renderer can consume it
    // once its `url-action` listener is ready.
    deep_link::capture_initial_deep_link();

    let process_manager = Arc::new(ProcessManager::new());

    let mut builder = tauri::Builder::default()
        .manage(Arc::clone(&process_manager))
        .setup(|app| {
            deep_link::start_deep_link_listener(app.handle().clone());

            #[cfg(not(target_os = "windows"))]
            {
                if let Ok(menu) = menu_bridge::build_native_menu(app.handle()) {
                    let _ = app.set_menu(menu);
                }
            }

            let bootstrap = build_bootstrap_info();
            let has_path_arg = bootstrap
                .argv
                .iter()
                .skip(1)
                .any(|a| a == "--path" || a.starts_with("--path="));
            let bootstrap_json = serde_json::to_string(&bootstrap)?;
            let skip_welcome = if has_path_arg {
                "try { localStorage.setItem('has-shown-welcome-flow', '1'); } catch {}\n"
            } else {
                ""
            };
            let bootstrap_script = format!(
                concat!(
                    "window.__TAURI_HOST_INFO__ = {};\n",
                    "{}",
                    "if (typeof window.setImmediate !== 'function') {{\n",
                    "  window.setImmediate = (fn, ...args) => window.setTimeout(fn, 0, ...args);\n",
                    "  window.clearImmediate = id => window.clearTimeout(id);\n",
                    "}}\n",
                    "if (typeof window.requestIdleCallback !== 'function') {{\n",
                    "  window.requestIdleCallback = cb => window.setTimeout(() => cb({{ didTimeout: false, timeRemaining: () => 50 }}), 1);\n",
                    "  window.cancelIdleCallback = id => window.clearTimeout(id);\n",
                    "}}\n"
                ),
                bootstrap_json, skip_welcome
            );

            let mut window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("GitHub Desktop Lite")
                    .inner_size(1100.0, 720.0)
                    .initialization_script(bootstrap_script);

            if let Some(portable_dir) = resolve_portable_data_dir() {
                let webview_dir = portable_dir.join("webview");
                let _ = std::fs::create_dir_all(&webview_dir);
                window = window.data_directory(webview_dir);
            }

            if tracing_console() {
                window = window.initialization_script(CONSOLE_TRACE_SCRIPT);
            }

            if tracing_dom() {
                window = window.initialization_script(DOM_TRACE_SCRIPT);
            }

            window.build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Filesystem bridge
            fs_bridge::fs_read_file,
            fs_bridge::fs_read_slice,
            fs_bridge::fs_write_file,
            fs_bridge::fs_readdir,
            fs_bridge::fs_stat,
            fs_bridge::fs_access,
            fs_bridge::fs_mkdir,
            fs_bridge::fs_mkdtemp,
            fs_bridge::fs_rm,
            fs_bridge::fs_rmdir,
            fs_bridge::fs_unlink,
            fs_bridge::fs_rename,
            fs_bridge::fs_copy_file,
            fs_bridge::fs_cp,
            fs_bridge::fs_chmod,
            fs_bridge::fs_readlink,
            fs_bridge::fs_symlink,
            fs_bridge::fs_realpath,
            fs_bridge::fs_utimes,
            fs_bridge::fs_paths_exist,
            // Process & system Git bridge
            process_bridge::proc_exec,
            process_bridge::proc_spawn,
            process_bridge::proc_stdin,
            process_bridge::proc_kill,
            // Host / OS / IPC bridge
            host_bridge::host_get_path,
            host_bridge::host_open_external,
            host_bridge::host_oauth_post,
            host_bridge::host_open_path,
            host_bridge::host_show_item_in_folder,
            host_bridge::host_move_to_trash,
            host_bridge::host_clipboard_write,
            host_bridge::host_guid_get,
            host_bridge::host_guid_save,
            host_bridge::host_window_action,
            host_bridge::host_which,
            host_bridge::host_app_path,
            host_bridge::host_open_dialog,
            host_bridge::host_save_dialog,
            host_bridge::host_show_notification,
            host_bridge::host_keyring_get,
            host_bridge::host_keyring_set,
            host_bridge::host_keyring_delete,
            host_bridge::host_classify_paths,
            host_bridge::host_perf_log_append,
            host_bridge::host_perf_log_info,
            host_bridge::host_perf_log_clear,
            host_bridge::host_log,
            host_bridge::trace_dom,
            host_bridge::trace_console,
            // OAuth / deep-link / browser integration
            deep_link::host_register_oauth_protocol,
            deep_link::host_take_initial_deep_link,
            deep_link::host_get_browser_integration_status,
            deep_link::host_register_browser_integration,
            deep_link::host_restore_browser_integration,
            // Official GitHub Desktop read-only repository scanner
            desktop_import::host_scan_official_desktop_repos,
        ]);

    #[cfg(not(target_os = "windows"))]
    {
        builder = builder.on_menu_event(|app, event| {
            menu_bridge::handle_native_menu_event(app, event.id().as_ref());
        });
    }

    builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::Focused(focused) = event {
            let _ = window.emit("window-focus", *focused);
        }
    });

    match builder.build(tauri::generate_context!()) {
        Ok(app) => {
            app.run(|app_handle, event| match event {
                tauri::RunEvent::Exit => {
                    deep_link::cleanup_deep_link_listener();
                    if let Some(mgr) = app_handle.try_state::<Arc<ProcessManager>>() {
                        mgr.kill_all();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    for url in urls {
                        deep_link::handle_os_deep_link(app_handle, url.as_str());
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } => {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
                _ => {}
            });
        }
        Err(err) => {
            eprintln!("Fatal error building GitHub Desktop Lite: {err}");
            std::process::exit(1);
        }
    }
}
