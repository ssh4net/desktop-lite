use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

/// Environment variable to override the system `git` executable path.
const GIT_BINARY_ENV: &str = "GITHUB_DESKTOP_GIT";

/// Locate the system `git` binary without shipping a bundled copy.
///
/// On Windows, prefers `...\Git\mingw64\bin\git.exe` over the `cmd\git.exe`
/// wrapper when both exist so every Git invocation avoids an extra wrapper
/// process spawn.
pub fn resolve_system_git() -> String {
    if let Ok(explicit) = std::env::var(GIT_BINARY_ENV) {
        if !explicit.is_empty() {
            return explicit;
        }
    }

    if let Some(found) = find_in_path("git") {
        #[cfg(windows)]
        {
            if let Some(direct) = resolve_windows_direct_git(&found) {
                return direct.to_string_lossy().into_owned();
            }
        }
        return found.to_string_lossy().into_owned();
    }

    "git".to_string()
}

#[cfg(windows)]
fn resolve_windows_direct_git(found: &std::path::Path) -> Option<PathBuf> {
    let parent = found.parent()?;
    if parent
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("cmd"))
        .unwrap_or(false)
    {
        let root = parent.parent()?;
        for candidate in [
            root.join("mingw64").join("bin").join("git.exe"),
            root.join("mingw32").join("bin").join("git.exe"),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
mod process_tree {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// RAII Windows Job Object that guarantees every child and grandchild
    /// process (`mingw64\bin\git.exe`, `git-remote-https.exe`, `ssh.exe`,
    /// credential helpers) terminates atomically on timeout, cancel, or drop.
    pub struct ProcessJob {
        handle: HANDLE,
    }

    // SAFETY: Win32 job object handles are kernel handles safe to send/close
    // across threads.
    unsafe impl Send for ProcessJob {}
    unsafe impl Sync for ProcessJob {}

    impl ProcessJob {
        pub fn attach(child: &Child) -> Option<Self> {
            // SAFETY: Passing `None` security attributes and null name creates
            // an anonymous job object owned by this process.
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }.ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: `info` matches `JobObjectExtendedLimitInformation`.
            let _ = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            let proc_handle = HANDLE(child.as_raw_handle());
            // SAFETY: `proc_handle` is borrowed from the live `Child`.
            if unsafe { AssignProcessToJobObject(handle, proc_handle) }.is_err() {
                let _ = unsafe { CloseHandle(handle) };
                return None;
            }
            Some(Self { handle })
        }

        pub fn terminate(&self) {
            // SAFETY: `self.handle` remains valid until `Drop`.
            let _ = unsafe { TerminateJobObject(self.handle, 1) };
        }
    }

    impl Drop for ProcessJob {
        fn drop(&mut self) {
            // SAFETY: `self.handle` is owned exclusively by `self`.
            let _ = unsafe { CloseHandle(self.handle) };
        }
    }

    pub fn kill_tree(child: &mut Child, job: Option<&ProcessJob>) {
        if let Some(j) = job {
            j.terminate();
        } else {
            // Fallback if job assignment was unavailable: terminate tree via taskkill.
            let pid = child.id().to_string();
            let _ = Command::new("taskkill")
                .args(["/PID", &pid, "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
        let _ = child.kill();
    }
}

#[cfg(not(windows))]
mod process_tree {
    use std::process::{Child, Command};

    pub struct ProcessJob;

    impl ProcessJob {
        pub fn attach(_child: &Child) -> Option<Self> {
            Some(Self)
        }
    }

    pub fn kill_tree(child: &mut Child, _job: Option<&ProcessJob>) {
        let pid = child.id().to_string();
        let _ = Command::new("pkill").args(["-9", "-P", &pid]).status();
        let _ = child.kill();
    }
}

/// Pure-Rust PATH lookup (replaces the `which` Node package).
pub fn find_in_path(cmd: &str) -> Option<PathBuf> {
    let candidate = PathBuf::from(cmd);
    if candidate.components().count() > 1 {
        if is_executable(&candidate) {
            return Some(candidate);
        }
        return None;
    }

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let full = dir.join(cmd);
        if is_executable(&full) {
            return Some(full);
        }
        #[cfg(windows)]
        {
            for ext in &[".exe", ".cmd", ".bat"] {
                let with_ext = dir.join(format!("{cmd}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }

    None
}

fn is_executable(path: &PathBuf) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[derive(Debug, Serialize)]
pub struct ProcError {
    pub code: String,
    pub message: String,
}

impl ProcError {
    fn from_io(err: io::Error, program: &str) -> Self {
        let code = match err.kind() {
            io::ErrorKind::NotFound => "ENOENT",
            io::ErrorKind::PermissionDenied => "EACCES",
            _ => "EUNKNOWN",
        };
        Self {
            code: code.to_string(),
            message: format!("{code}: Failed to run '{program}': {err}"),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcExecRequest {
    pub program: Option<String>,
    pub is_git: Option<bool>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// `None` values remove the variable from the child environment.
    pub env: Option<HashMap<String, Option<String>>>,
    pub stdin_b64: Option<String>,
    /// When true (and `stdin_b64` is None), bind stdin to `Stdio::null()` so
    /// subprocesses (e.g. `ssh.exe` during background `git fetch`) immediately
    /// receive EOF instead of blocking forever waiting for interactive input.
    pub null_stdin: Option<bool>,
    pub max_buffer: Option<usize>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcExecResult {
    pub exit_code: Option<i32>,
    pub stdout_b64: String,
    pub stderr_b64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcChunkEvent {
    id: u64,
    stream: &'static str,
    data_b64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcExitEvent {
    id: u64,
    exit_code: Option<i32>,
    error_code: Option<String>,
    error_message: Option<String>,
}

struct ActiveProcess {
    id: u64,
    app: AppHandle,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Child>,
    job: Option<process_tree::ProcessJob>,
    exit_emitted: Arc<AtomicBool>,
    done_signal: Arc<(Mutex<bool>, Condvar)>,
}

impl ActiveProcess {
    fn kill_tree(&self) {
        if let Ok(mut child) = self.child.lock() {
            process_tree::kill_tree(&mut child, self.job.as_ref());
        }
    }

    fn emit_exit_once(&self, mgr: &ProcessManager, event: ProcExitEvent) {
        if self
            .exit_emitted
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            if let Ok(mut map) = mgr.active.lock() {
                map.remove(&self.id);
            }
            let _ = self.app.emit("proc-exit", event);
        }
    }

    fn wait_done_for(&self, duration: Duration) -> bool {
        let (lock, cvar) = &*self.done_signal;
        let Ok(guard) = lock.lock() else {
            return true;
        };
        match cvar.wait_timeout_while(guard, duration, |done| !*done) {
            Ok((done, _)) => *done,
            Err(_) => true,
        }
    }
}

pub struct ProcessManager {
    next_id: AtomicU64,
    active: Mutex<HashMap<u64, Arc<ActiveProcess>>>,
}

impl ProcessManager {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        }
    }

    pub fn kill_all(&self) {
        let procs: Vec<Arc<ActiveProcess>> = match self.active.lock() {
            Ok(mut map) => map.drain().map(|(_, p)| p).collect(),
            Err(_) => return,
        };
        for proc_handle in procs {
            proc_handle.kill_tree();
            if let Ok(mut child) = proc_handle.child.lock() {
                let _ = child.wait();
            }
        }
    }
}

/// Strip Electron-only `desktop-trampoline` / `process-proxy` entries from
/// `GIT_CONFIG_PARAMETERS` so system `git` uses the host's configured
/// credential helper (e.g. Git Credential Manager) and runs repo hooks directly.
fn sanitize_git_config_parameters(raw: &str) -> String {
    let mut kept = Vec::new();
    let mut chars = raw.chars().peekable();

    while let Some(&ch) = chars.peek() {
        if ch.is_whitespace() {
            chars.next();
            continue;
        }
        let mut token = String::new();
        if ch == '\'' {
            if let Some(quote) = chars.next() {
                token.push(quote);
            }
            for c in chars.by_ref() {
                token.push(c);
                if c == '\'' {
                    break;
                }
            }
        } else {
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                if let Some(next_ch) = chars.next() {
                    token.push(next_ch);
                }
            }
        }

        let unquoted = token.trim_matches('\'');
        let is_electron_helper = unquoted == "credential.helper="
            || unquoted == "credential.helper=desktop"
            || (unquoted.starts_with("core.hooksPath=") && unquoted.contains("desktop-git-hooks-"));

        if !is_electron_helper && !token.is_empty() {
            kept.push(token);
        }
    }

    kept.join(" ")
}

fn build_command(req: &ProcExecRequest) -> (String, Command) {
    let is_git = req.is_git.unwrap_or(false);
    let program = if is_git {
        resolve_system_git()
    } else {
        req.program.clone().unwrap_or_else(resolve_system_git)
    };

    let mut cmd = Command::new(&program);
    cmd.args(&req.args);

    if let Some(cwd) = &req.cwd {
        if !cwd.is_empty() {
            // Repo-less git commands (e.g. `git config --global`) pass `__dirname`
            // (`/__app__` or `\__app__`), which is a virtual asset root rather than
            // a real directory on disk.
            if crate::fs_bridge::strip_virtual_app_prefix(cwd).is_some() {
                cmd.current_dir(crate::host_bridge::user_data_dir());
            } else {
                cmd.current_dir(cwd);
            }
        }
    }

    if let Some(env_map) = &req.env {
        for (k, v) in env_map {
            if is_git {
                // Never allow Electron/dugite bundled-git or trampoline overrides
                // to break system git, system credential helpers, or repo hooks.
                if matches!(
                    k.as_str(),
                    "LOCAL_GIT_DIRECTORY"
                        | "GIT_EXEC_PATH"
                        | "DESKTOP_PORT"
                        | "DESKTOP_TRAMPOLINE_TOKEN"
                        | "PROCESS_PROXY_PORT"
                        | "PROCESS_PROXY_TOKEN"
                ) {
                    cmd.env_remove(k);
                    continue;
                }

                // Strip empty GIT_ASKPASS or virtual-path SSH_ASKPASS overrides
                // that came from Electron's desktop-trampoline.
                if k == "GIT_ASKPASS" && v.as_deref().unwrap_or("").is_empty() {
                    cmd.env_remove(k);
                    continue;
                }
                if k == "SSH_ASKPASS" || k == "SSH_ASKPASS_REQUIRE" {
                    let is_trampoline = v
                        .as_deref()
                        .map(|val| {
                            val.contains("desktop-trampoline")
                                || crate::fs_bridge::strip_virtual_app_prefix(val).is_some()
                        })
                        .unwrap_or(false);
                    if is_trampoline || k == "SSH_ASKPASS_REQUIRE" {
                        cmd.env_remove(k);
                        continue;
                    }
                }

                if k == "GIT_CONFIG_PARAMETERS" {
                    match v {
                        Some(val) => {
                            let cleaned = sanitize_git_config_parameters(val);
                            if cleaned.is_empty() {
                                cmd.env_remove(k);
                            } else {
                                cmd.env(k, cleaned);
                            }
                        }
                        None => {
                            cmd.env_remove(k);
                        }
                    }
                    continue;
                }
            }

            match v {
                Some(val) => {
                    cmd.env(k, val);
                }
                None => {
                    cmd.env_remove(k);
                }
            }
        }
    }

    if is_git {
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    }

    #[cfg(windows)]
    {
        if is_git {
            if let Some(bin_dir) = std::path::Path::new(&program).parent() {
                if let Some(mingw_dir) = bin_dir.parent() {
                    if let Some(git_root) = mingw_dir.parent() {
                        let usr_bin = git_root.join("usr").join("bin");
                        if usr_bin.is_dir() {
                            let existing_path = req
                                .env
                                .as_ref()
                                .and_then(|m| m.get("PATH").or_else(|| m.get("Path")))
                                .and_then(|v| v.as_deref())
                                .map(std::ffi::OsString::from)
                                .or_else(|| std::env::var_os("PATH"))
                                .unwrap_or_default();
                            let mut dirs: Vec<PathBuf> =
                                std::env::split_paths(&existing_path).collect();
                            for extra in [bin_dir.to_path_buf(), usr_bin] {
                                let lower_extra = extra.to_string_lossy().to_ascii_lowercase();
                                if !dirs.iter().any(|d| {
                                    d.to_string_lossy().to_ascii_lowercase() == lower_extra
                                }) {
                                    dirs.push(extra);
                                }
                            }
                            if let Ok(joined) = std::env::join_paths(dirs) {
                                cmd.env("PATH", joined);
                            }
                        }
                    }
                }
            }
        }
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    (program, cmd)
}

fn read_capped<R: Read>(mut reader: R, cap: Option<usize>) -> Result<Vec<u8>, bool> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => return Ok(out),
            Ok(n) => {
                if let Some(limit) = cap {
                    if out.len().saturating_add(n) > limit {
                        out.extend_from_slice(&chunk[..limit.saturating_sub(out.len())]);
                        return Err(true);
                    }
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(_) => return Ok(out),
        }
    }
}

fn validate_exec_request(req: &ProcExecRequest) -> Result<(), ProcError> {
    if let Some(program) = &req.program {
        if program.bytes().any(|b| b == 0) {
            return Err(ProcError {
                code: "EINVAL".to_string(),
                message: "Program path contains NUL byte".to_string(),
            });
        }
    }
    if let Some(cwd) = &req.cwd {
        if cwd.bytes().any(|b| b == 0) {
            return Err(ProcError {
                code: "EINVAL".to_string(),
                message: "Working directory contains NUL byte".to_string(),
            });
        }
    }
    if req.args.iter().any(|arg| arg.bytes().any(|b| b == 0)) {
        return Err(ProcError {
            code: "EINVAL".to_string(),
            message: "Process argument contains NUL byte".to_string(),
        });
    }
    Ok(())
}

/// Fast one-shot process execution (no event-bus round trips).
#[tauri::command]
pub async fn proc_exec(req: ProcExecRequest) -> Result<ProcExecResult, ProcError> {
    validate_exec_request(&req)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (program, mut cmd) = build_command(&req);
        cmd.stdin(if req.stdin_b64.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| ProcError::from_io(e, &program))?;
        let job = process_tree::ProcessJob::attach(&child);

        if let Some(stdin_b64) = req.stdin_b64 {
            let bytes = BASE64.decode(stdin_b64.as_bytes()).map_err(|e| ProcError {
                code: "EINVAL".to_string(),
                message: format!("Invalid stdin base64: {e}"),
            })?;
            if let Some(mut stdin) = child.stdin.take() {
                thread::spawn(move || {
                    let _ = stdin.write_all(&bytes);
                });
            }
        }

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let cap = req.max_buffer;

        let stdout_thread = thread::spawn(move || match stdout_pipe {
            Some(pipe) => read_capped(pipe, cap),
            None => Ok(Vec::new()),
        });
        let stderr_thread = thread::spawn(move || match stderr_pipe {
            Some(pipe) => read_capped(pipe, cap),
            None => Ok(Vec::new()),
        });

        let timeout_ms = req.timeout_ms.filter(|&ms| ms > 0);
        let status = if let Some(ms) = timeout_ms {
            let deadline = Instant::now() + Duration::from_millis(ms);
            loop {
                match child.try_wait() {
                    Ok(Some(st)) => break st,
                    Ok(None) => {
                        if Instant::now() >= deadline {
                            process_tree::kill_tree(&mut child, job.as_ref());
                            let _ = child.wait();
                            return Err(ProcError {
                                code: "ETIMEDOUT".to_string(),
                                message: format!("Process '{program}' timed out after {ms}ms"),
                            });
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                    Err(e) => return Err(ProcError::from_io(e, &program)),
                }
            }
        } else {
            child.wait().map_err(|e| ProcError::from_io(e, &program))?
        };

        let stdout_res = stdout_thread.join().unwrap_or(Ok(Vec::new()));
        let stderr_res = stderr_thread.join().unwrap_or(Ok(Vec::new()));

        if stdout_res.is_err() || stderr_res.is_err() {
            return Err(ProcError {
                code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER".to_string(),
                message: format!("stdout/stderr maxBuffer exceeded for '{program}'"),
            });
        }

        let stdout_bytes = stdout_res.unwrap_or_default();
        let stderr_bytes = stderr_res.unwrap_or_default();

        Ok(ProcExecResult {
            exit_code: status.code(),
            stdout_b64: BASE64.encode(stdout_bytes),
            stderr_b64: BASE64.encode(stderr_bytes),
        })
    })
    .await
    .map_err(|e| ProcError {
        code: "EUNKNOWN".to_string(),
        message: format!("Task join error: {e}"),
    })?
}

/// Streaming process execution (supports stdin chunks, live stdout/stderr, and kill).
#[tauri::command]
pub fn proc_spawn(
    app: AppHandle,
    manager: State<'_, Arc<ProcessManager>>,
    req: ProcExecRequest,
) -> Result<u64, ProcError> {
    validate_exec_request(&req)?;
    let (program, mut cmd) = build_command(&req);
    let use_null_stdin = req.stdin_b64.is_none() && req.null_stdin.unwrap_or(false);
    cmd.stdin(if use_null_stdin {
        Stdio::null()
    } else {
        Stdio::piped()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| ProcError::from_io(e, &program))?;
    let job = process_tree::ProcessJob::attach(&child);

    let id = manager.next_id.fetch_add(1, Ordering::Relaxed);
    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Some(stdin_b64) = req.stdin_b64 {
        if let Ok(bytes) = BASE64.decode(stdin_b64.as_bytes()) {
            if let Some(mut s) = stdin.take() {
                thread::spawn(move || {
                    let _ = s.write_all(&bytes);
                });
            }
        }
    }

    let exit_emitted = Arc::new(AtomicBool::new(false));
    let done_signal = Arc::new((Mutex::new(false), Condvar::new()));

    let handle = Arc::new(ActiveProcess {
        id,
        app: app.clone(),
        stdin: Mutex::new(stdin),
        child: Mutex::new(child),
        job,
        exit_emitted: Arc::clone(&exit_emitted),
        done_signal: Arc::clone(&done_signal),
    });

    if let Ok(mut map) = manager.active.lock() {
        map.insert(id, Arc::clone(&handle));
    }

    let stdout_app = app.clone();
    let stdout_exited = Arc::clone(&exit_emitted);
    let stdout_join = thread::spawn(move || {
        if let Some(mut pipe) = stdout {
            let mut buf = [0u8; 32 * 1024];
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if stdout_exited.load(Ordering::Relaxed) {
                            break;
                        }
                        let _ = stdout_app.emit(
                            "proc-chunk",
                            ProcChunkEvent {
                                id,
                                stream: "stdout",
                                data_b64: BASE64.encode(&buf[..n]),
                            },
                        );
                    }
                }
            }
        }
    });

    let stderr_app = app.clone();
    let stderr_exited = Arc::clone(&exit_emitted);
    let stderr_join = thread::spawn(move || {
        if let Some(mut pipe) = stderr {
            let mut buf = [0u8; 32 * 1024];
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if stderr_exited.load(Ordering::Relaxed) {
                            break;
                        }
                        let _ = stderr_app.emit(
                            "proc-chunk",
                            ProcChunkEvent {
                                id,
                                stream: "stderr",
                                data_b64: BASE64.encode(&buf[..n]),
                            },
                        );
                    }
                }
            }
        }
    });

    let timeout_ms = req.timeout_ms.filter(|&ms| ms > 0);
    let timed_out = Arc::new(AtomicBool::new(false));

    if let Some(ms) = timeout_ms {
        let wd_handle = Arc::clone(&handle);
        let wd_mgr = Arc::clone(&manager);
        let wd_timed_out = Arc::clone(&timed_out);
        let wd_program = program.clone();
        thread::spawn(move || {
            if !wd_handle.wait_done_for(Duration::from_millis(ms)) {
                wd_timed_out.store(true, Ordering::SeqCst);
                wd_handle.kill_tree();
                // Give the normal waiter thread a brief grace window to drain
                // pipes after process termination. If an orphaned grandchild
                // still holds a stdout/stderr handle open, emit ETIMEDOUT
                // immediately so JS promises and scheduler slots can never wedge.
                if !wd_handle.wait_done_for(Duration::from_millis(250)) {
                    wd_handle.emit_exit_once(
                        &wd_mgr,
                        ProcExitEvent {
                            id,
                            exit_code: None,
                            error_code: Some("ETIMEDOUT".to_string()),
                            error_message: Some(format!(
                                "Process '{wd_program}' timed out after {ms}ms"
                            )),
                        },
                    );
                }
            }
        });
    }

    let mgr = Arc::clone(&manager);
    let wait_handle = Arc::clone(&handle);
    let wait_timed_out = Arc::clone(&timed_out);
    let program_for_err = program.clone();
    thread::spawn(move || {
        let _ = stdout_join.join();
        let _ = stderr_join.join();

        let exit_res = wait_handle
            .child
            .lock()
            .map_err(|_| io::Error::other("lock poisoned"))
            .and_then(|mut c| c.wait());

        {
            let (lock, cvar) = &*wait_handle.done_signal;
            if let Ok(mut done) = lock.lock() {
                *done = true;
                cvar.notify_all();
            }
        }

        let event = if wait_timed_out.load(Ordering::SeqCst) {
            ProcExitEvent {
                id,
                exit_code: None,
                error_code: Some("ETIMEDOUT".to_string()),
                error_message: Some(format!(
                    "Process '{}' timed out after {}ms",
                    program_for_err,
                    timeout_ms.unwrap_or(0)
                )),
            }
        } else {
            match exit_res {
                Ok(status) => ProcExitEvent {
                    id,
                    exit_code: status.code(),
                    error_code: None,
                    error_message: None,
                },
                Err(err) => ProcExitEvent {
                    id,
                    exit_code: None,
                    error_code: Some("EUNKNOWN".to_string()),
                    error_message: Some(err.to_string()),
                },
            }
        };
        wait_handle.emit_exit_once(&mgr, event);
    });

    Ok(id)
}

#[tauri::command]
pub fn proc_stdin(
    manager: State<'_, Arc<ProcessManager>>,
    id: u64,
    data_b64: Option<String>,
    close: Option<bool>,
) -> Result<(), ProcError> {
    let handle = manager
        .active
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());

    let Some(handle) = handle else {
        return Ok(());
    };

    let mut stdin_guard = handle.stdin.lock().map_err(|_| ProcError {
        code: "EUNKNOWN".to_string(),
        message: "stdin lock poisoned".to_string(),
    })?;

    if let Some(b64) = data_b64 {
        let bytes = BASE64.decode(b64.as_bytes()).map_err(|e| ProcError {
            code: "EINVAL".to_string(),
            message: format!("Invalid base64: {e}"),
        })?;
        if let Some(stdin) = stdin_guard.as_mut() {
            let _ = stdin.write_all(&bytes);
            let _ = stdin.flush();
        }
    }

    if close.unwrap_or(false) {
        stdin_guard.take();
    }

    Ok(())
}

#[tauri::command]
pub fn proc_kill(manager: State<'_, Arc<ProcessManager>>, id: u64) -> Result<(), ProcError> {
    let handle = manager
        .active
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());

    if let Some(handle) = handle {
        handle.kill_tree();
        // Guarantee a `proc-exit` event even if an orphaned grandchild still
        // holds stdout/stderr pipe handles open after termination.
        let mgr = Arc::clone(&manager);
        thread::spawn(move || {
            if !handle.wait_done_for(Duration::from_millis(500)) {
                handle.emit_exit_once(
                    &mgr,
                    ProcExitEvent {
                        id,
                        exit_code: Some(1),
                        error_code: None,
                        error_message: None,
                    },
                );
            }
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::sanitize_git_config_parameters;

    #[test]
    fn strips_electron_credential_and_hook_overrides() {
        assert_eq!(
            sanitize_git_config_parameters("'credential.helper=' 'credential.helper=desktop'"),
            ""
        );
        assert_eq!(
            sanitize_git_config_parameters(
                "'http.extraHeader=foo' 'credential.helper=' 'credential.helper=desktop' 'core.hooksPath=/tmp/desktop-git-hooks-123'"
            ),
            "'http.extraHeader=foo'"
        );
    }
}
