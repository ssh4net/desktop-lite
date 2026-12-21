#[cfg(not(target_os = "windows"))]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Emitter, Wry,
};

#[cfg(not(target_os = "windows"))]
pub const NATIVE_MENU_EVENT: &str = "native-menu-event";

/// Build a native OS menu bar on Linux and macOS.
///
/// Windows renders GitHub Desktop's full React `<AppMenuBar />` inside the
/// window title bar, so no separate native menu bar is attached on Windows.
#[cfg(not(target_os = "windows"))]
pub fn build_native_menu(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let item =
        |id: &str, label: &str, accel: Option<&str>| MenuItem::with_id(app, id, label, true, accel);

    #[cfg(target_os = "macos")]
    let app_menu = Submenu::with_items(
        app,
        "GitHub Desktop Lite",
        true,
        &[
            &item("show-about", "About GitHub Desktop Lite", None)?,
            &PredefinedMenuItem::separator(app)?,
            &item("show-preferences", "Settings…", Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit GitHub Desktop Lite"))?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &item("create-repository", "New Repository…", Some("CmdOrCtrl+N"))?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "add-local-repository",
                "Add Local Repository…",
                Some("CmdOrCtrl+O"),
            )?,
            &item(
                "clone-repository",
                "Clone Repository…",
                Some("CmdOrCtrl+Shift+O"),
            )?,
            &item(
                "import-desktop-repositories",
                "Import from GitHub Desktop…",
                None,
            )?,
        ],
    )?;

    #[cfg(not(target_os = "macos"))]
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &item("create-repository", "New Repository…", Some("CmdOrCtrl+N"))?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "add-local-repository",
                "Add Local Repository…",
                Some("CmdOrCtrl+O"),
            )?,
            &item(
                "clone-repository",
                "Clone Repository…",
                Some("CmdOrCtrl+Shift+O"),
            )?,
            &item(
                "import-desktop-repositories",
                "Import from GitHub Desktop…",
                None,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &item("show-preferences", "Options…", Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit GitHub Desktop Lite"))?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &item("find-text", "Find", Some("CmdOrCtrl+F"))?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &item("show-changes", "Changes", Some("CmdOrCtrl+1"))?,
            &item("show-history", "History", Some("CmdOrCtrl+2"))?,
            &item("choose-repository", "Repository List", Some("CmdOrCtrl+T"))?,
            &item("show-branches", "Branches List", Some("CmdOrCtrl+B"))?,
            &PredefinedMenuItem::separator(app)?,
            &item("go-to-commit-message", "Go to Summary", Some("CmdOrCtrl+G"))?,
            &item(
                "toggle-changes-filter",
                "Toggle Changes Filter",
                Some("CmdOrCtrl+L"),
            )?,
            &item(
                "show-sync-activity",
                "Background Activity & Queue…",
                Some("CmdOrCtrl+Shift+L"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    let repository_menu = Submenu::with_items(
        app,
        "Repository",
        true,
        &[
            &item("push", "Push", Some("CmdOrCtrl+P"))?,
            &item("pull", "Pull", Some("CmdOrCtrl+Shift+P"))?,
            &item("fetch", "Fetch", Some("CmdOrCtrl+Shift+T"))?,
            &item("toggle-favorite-repository", "Add/Remove Favorite", None)?,
            &item("remove-repository", "Remove…", None)?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "view-repository-on-github",
                "View on GitHub",
                Some("CmdOrCtrl+Shift+G"),
            )?,
            &item("open-in-shell", "Open in Terminal", Some("CmdOrCtrl+`"))?,
            &item(
                "open-working-directory",
                if cfg!(target_os = "macos") {
                    "Show in Finder"
                } else {
                    "Show in File Manager"
                },
                Some("CmdOrCtrl+Shift+F"),
            )?,
            &item(
                "open-external-editor",
                "Open in External Editor",
                Some("CmdOrCtrl+Shift+A"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &item("show-repository-settings", "Repository Settings…", None)?,
        ],
    )?;

    let branch_menu = Submenu::with_items(
        app,
        "Branch",
        true,
        &[
            &item("create-branch", "New Branch…", Some("CmdOrCtrl+Shift+N"))?,
            &item("rename-branch", "Rename…", None)?,
            &item("delete-branch", "Delete…", None)?,
            &PredefinedMenuItem::separator(app)?,
            &item("discard-all-changes", "Discard All Changes…", None)?,
            &item("stash-all-changes", "Stash All Changes…", None)?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "update-branch-with-contribution-target-branch",
                "Update from Default Branch",
                Some("CmdOrCtrl+Shift+U"),
            )?,
            &item(
                "compare-to-branch",
                "Compare to Branch",
                Some("CmdOrCtrl+Shift+B"),
            )?,
            &item(
                "merge-branch",
                "Merge into Current Branch…",
                Some("CmdOrCtrl+Shift+M"),
            )?,
            &item(
                "squash-and-merge-branch",
                "Squash and Merge into Current Branch…",
                Some("CmdOrCtrl+Shift+H"),
            )?,
            &item("rebase-branch", "Rebase Current Branch…", None)?,
            &PredefinedMenuItem::separator(app)?,
            &item(
                "compare-on-github",
                "Compare on GitHub",
                Some("CmdOrCtrl+Shift+C"),
            )?,
            &item("branch-on-github", "View Branch on GitHub", None)?,
            &item(
                "open-pull-request",
                "Create Pull Request",
                Some("CmdOrCtrl+R"),
            )?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let help_menu = Submenu::with_items(
        app,
        "Help",
        true,
        &[&item("show-about", "About GitHub Desktop Lite", None)?],
    )?;

    #[cfg(target_os = "macos")]
    {
        Menu::with_items(
            app,
            &[
                &app_menu,
                &file_menu,
                &edit_menu,
                &view_menu,
                &repository_menu,
                &branch_menu,
                &window_menu,
                &help_menu,
            ],
        )
    }

    #[cfg(not(target_os = "macos"))]
    {
        Menu::with_items(
            app,
            &[
                &file_menu,
                &edit_menu,
                &view_menu,
                &repository_menu,
                &branch_menu,
                &help_menu,
            ],
        )
    }
}

#[cfg(not(target_os = "windows"))]
pub fn handle_native_menu_event(app: &AppHandle<Wry>, id: &str) {
    let _ = app.emit(NATIVE_MENU_EVENT, id.to_string());
}
