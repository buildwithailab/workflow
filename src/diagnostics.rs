//! Bounded local diagnostics. Never serialize messages, arguments, URLs or data.
use anyhow::{bail, Result};
use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const MAX_FILE: u64 = 1024 * 1024;
const MAX_TOTAL: u64 = 20 * MAX_FILE;
const MAX_FILES: usize = 20;
const DAYS: i64 = 5;
const UNAVAILABLE: &str =
    "Hata günlüklerine erişilemedi. Klasör izinlerini ve boş alanı kontrol et.";
const BUSY: &str = "Günlük işlemi şu anda meşgul. Biraz sonra yeniden dene.";
static GLOBAL: OnceLock<Arc<Logger>> = OnceLock::new();

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    timestamp: String,
    version: &'static str,
    platform: &'static str,
    architecture: &'static str,
    process_id: u32,
    level: &'static str,
    event: &'static str,
    component: &'static str,
    operation: &'static str,
    error_kind: Option<&'static str>,
    reason_code: Option<&'static str>,
    os_code: Option<i32>,
    http_status: Option<u16>,
    provider: Option<&'static str>,
    provider_pid: Option<u32>,
    exit_code: Option<u32>,
    renderer_kind: Option<i32>,
    source_file: Option<String>,
    source_line: Option<u32>,
    source_column: Option<u32>,
    stack: Vec<String>,
    duration_ms: Option<u64>,
    update_stage: Option<&'static str>,
    update_host: Option<&'static str>,
    repeated: u64,
}
impl Entry {
    fn new(
        event: &'static str,
        level: &'static str,
        component: &'static str,
        operation: &'static str,
    ) -> Self {
        Self {
            timestamp: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            version: env!("CARGO_PKG_VERSION"),
            platform: std::env::consts::OS,
            architecture: std::env::consts::ARCH,
            process_id: std::process::id(),
            event,
            level,
            component,
            operation,
            error_kind: None,
            reason_code: None,
            os_code: None,
            http_status: None,
            provider: None,
            provider_pid: None,
            exit_code: None,
            renderer_kind: None,
            source_file: None,
            source_line: None,
            source_column: None,
            stack: Vec::new(),
            duration_ms: None,
            update_stage: None,
            update_host: None,
            repeated: 1,
        }
    }
    fn facts(&mut self, error: &(dyn std::error::Error + 'static)) {
        self.error_kind = Some("operation_failed");
        // Only predefined categories leave this classifier, never message text.
        let message = error.to_string();
        self.reason_code = if message.contains("taslağı doğrulanamadı") {
            Some("draft_not_verified")
        } else if message.contains("'$GIT_DIR' too big") {
            Some("git_dir_too_long")
        } else if message.contains("hazır değil") {
            Some("provider_not_ready")
        } else if message.contains("zaman aşım") {
            Some("deadline_exceeded")
        } else if message.contains("Database ayarı geçersiz") {
            Some("database_settings_invalid")
        } else if message.contains("Oturum bulunamadı") {
            Some("session_not_found")
        } else if message.contains("artık güncel değil") {
            Some("stale_request")
        } else if message.contains("zaten açık") {
            Some("profile_in_use")
        } else {
            None
        };
        let mut source = Some(error);
        for _ in 0..12 {
            let Some(current) = source else { break };
            if let Some(io) = current.downcast_ref::<std::io::Error>() {
                self.os_code = io.raw_os_error();
                self.error_kind = Some(match io.kind() {
                    std::io::ErrorKind::PermissionDenied => "access_denied",
                    std::io::ErrorKind::NotFound => "not_found",
                    std::io::ErrorKind::TimedOut => "timeout",
                    std::io::ErrorKind::ConnectionAborted => "connection_aborted",
                    std::io::ErrorKind::ConnectionRefused => "connection_refused",
                    std::io::ErrorKind::ConnectionReset => "connection_reset",
                    std::io::ErrorKind::UnexpectedEof => "unexpected_eof",
                    _ => "io",
                });
            }
            if let Some(http) = current.downcast_ref::<reqwest::Error>() {
                self.http_status = http.status().map(|s| s.as_u16());
                self.error_kind = Some(if http.is_timeout() {
                    "timeout"
                } else if http.is_connect() {
                    "connection"
                } else if http.is_redirect() {
                    "redirect"
                } else if http.is_decode() {
                    "decode"
                } else {
                    "http"
                });
            }
            if let Some(json) = current.downcast_ref::<serde_json::Error>() {
                self.error_kind = Some(match json.classify() {
                    serde_json::error::Category::Io => "io",
                    serde_json::error::Category::Syntax => "json_syntax",
                    serde_json::error::Category::Data => "json_data",
                    serde_json::error::Category::Eof => "unexpected_eof",
                });
            }
            source = current.source();
        }
    }
    fn fingerprint(&self) -> String {
        format!(
            "{}/{}/{}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}/{:?}",
            self.event,
            self.component,
            self.operation,
            self.error_kind,
            self.os_code,
            self.http_status,
            self.provider,
            self.provider_pid,
            self.source_file,
            self.source_line,
            self.reason_code,
            self.exit_code,
            self.renderer_kind,
            self.update_stage,
            self.update_host
        )
    }
}

fn component(value: &str) -> &'static str {
    match value {
        "app" => "app",
        "terminal" => "terminal",
        "provider_login" => "provider_login",
        "chat" => "chat",
        "models" => "models",
        "history" => "history",
        "browser" => "browser",
        "updates" => "updates",
        "files" => "files",
        "git" => "git",
        "atlassian" => "connections",
        "database" => "database",
        "verification" => "verification",
        "teams" => "teams",
        "preview" => "preview",
        "clipboard" => "clipboard",
        "record_delete" => "record_delete",
        "data_management" => "data_management",
        "diagnostics" => "diagnostics",
        "mcp" => "mcp",
        _ => "other",
    }
}
fn operation(value: &str) -> &'static str {
    match value {
        "start" => "start",
        "stop" => "stop",
        "attach" => "attach",
        "send" => "send",
        "reply" => "reply",
        "choice" => "choice",
        "interaction" => "interaction",
        "check" => "check",
        "download" => "download",
        "install" => "install",
        "status" => "status",
        "read" => "read",
        "write" => "write",
        "save" => "save",
        "remove" => "remove",
        "open" => "open",
        "external" => "external",
        "pick" => "pick",
        "action" => "action",
        "screenshot" => "screenshot",
        "list" => "list",
        "refresh" => "refresh",
        "initialize" => "initialize",
        "create_session" => "create_session",
        "resume" => "resume",
        "preferences" => "preferences",
        "preview" => "preview",
        "delete" => "delete",
        "request" => "request",
        "test" => "test",
        "recover_edit" => "recover_edit",
        "recover_save" => "recover_save",
        "recover_remove" => "recover_remove",
        "connection_request" => "connection_request",
        "database_schema" => "database_schema",
        "database_read" => "database_read",
        "database_sql" => "database_sql",
        "edit_read" => "edit_read",
        "edit_save" => "edit_save",
        "merge_target" => "merge_target",
        "prepare" => "prepare",
        "propose" => "propose",
        "report" => "report",
        "client_error" => "client_error",
        _ => {
            const TOOLS: &[&str] = &[
                "connection_capabilities",
                "jira_read_issue",
                "jira_search",
                "confluence_search",
                "confluence_read_page",
                "bitbucket_git_push",
                "bitbucket_list_repositories",
                "bitbucket_list_pull_requests",
                "bitbucket_read_pull_request",
                "bitbucket_pull_request_changes",
                "bitbucket_read_pull_request_diff",
                "fortify_list_versions",
                "fortify_read_issues",
                "fortify_read_issue",
                "sonarqube_list_projects",
                "sonarqube_read_issues",
                "sonarqube_quality_gate",
                "verification_request",
                "verification_propose",
                "verification_report",
                "teams_send",
                "teams_read",
                "browser_read",
                "browser_action",
            ];
            TOOLS
                .iter()
                .copied()
                .find(|known| *known == value)
                .unwrap_or("other")
        }
    }
}
fn provider(value: &str) -> Option<&'static str> {
    match value {
        "codex" => Some("codex"),
        "claude" => Some("claude"),
        "copilot" => Some("copilot"),
        "gemini" => Some("gemini"),
        _ => None,
    }
}

pub(crate) fn api_error(
    domain: &str,
    action: &str,
    error: &(dyn std::error::Error + 'static),
    duration: Duration,
) {
    let mut entry = Entry::new("api_error", "error", component(domain), operation(action));
    entry.facts(error);
    entry.duration_ms = Some(duration.as_millis().min(86_400_000) as u64);
    record(entry);
}
pub(crate) fn startup_error(error: &(dyn std::error::Error + 'static)) {
    let mut entry = Entry::new("startup_error", "error", "app", "initialize");
    entry.facts(error);
    record(entry);
}
pub(crate) fn ready() {
    record(Entry::new("startup_ready", "info", "app", "initialize"));
}
pub(crate) fn provider_event(name: &str, pid: u32, exit: Option<u32>, stopping: bool) {
    let event = if stopping {
        "provider_stop_requested"
    } else if exit.is_some() {
        "provider_exited"
    } else {
        "provider_started"
    };
    let mut e = Entry::new(
        event,
        if exit.is_some_and(|v| v != 0) {
            "warn"
        } else {
            "info"
        },
        "terminal",
        if stopping {
            "stop"
        } else if exit.is_some() {
            "exit"
        } else {
            "start"
        },
    );
    e.provider = provider(name);
    e.provider_pid = Some(pid);
    e.exit_code = exit;
    record(e);
}
pub(crate) fn renderer_terminated(kind: i32, exit: Option<i32>) {
    let mut e = Entry::new("renderer_terminated", "error", "browser", "process");
    e.renderer_kind = (0..=64).contains(&kind).then_some(kind);
    e.os_code = exit;
    record(e);
}
#[cfg(windows)]
pub(crate) fn memory_pressure() {
    record(Entry::new("memory_pressure", "warning", "app", "clear_memory"));
}

#[cfg(windows)]
pub(crate) fn install_webview(view: &tauri::Webview, on_exit: impl Fn() + Send + Sync + 'static) {
    let on_exit = Arc::new(on_exit);
    let result = view.with_webview(move |native| unsafe {
        use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
        use windows::core::Interface;
        let result = (|| -> windows::core::Result<()> {
            let web = native.controller().CoreWebView2()?;
            let callback = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
                    let _ = args.ProcessFailedKind(&mut kind);
                    let exit = args
                        .cast::<ICoreWebView2ProcessFailedEventArgs2>()
                        .ok()
                        .and_then(|v| {
                            let mut exit = 0;
                            v.ExitCode(&mut exit).ok().map(|_| exit)
                        });
                    renderer_terminated(kind.0, exit);
                    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                        let handler = on_exit.clone();
                        tauri::async_runtime::spawn_blocking(move || handler());
                    }
                }
                Ok(())
            }));
            let mut token = 0;
            web.add_ProcessFailed(&callback, &mut token)?;
            Ok(())
        })();
        if let Err(error) = result {
            api_error("diagnostics", "initialize", &error, Duration::ZERO);
        }
    });
    if let Err(error) = result {
        api_error("diagnostics", "initialize", &error, Duration::ZERO);
    }
}
pub(crate) fn update_failure(value: &Value) {
    let mut e = Entry::new("update_error", "error", "updates", "request");
    e.error_kind = Some(match value["kind"].as_str() {
        Some("timeout") => "timeout",
        Some("tls") => "tls",
        Some("network") => "connection",
        Some("untrusted") => "untrusted",
        Some("access_denied") => "access_denied",
        Some("rate_limited") => "rate_limited",
        Some("server") => "server",
        Some("storage") => "io",
        Some("not_published") => "not_found",
        _ => "operation_failed",
    });
    e.http_status = value["http_status"]
        .as_u64()
        .filter(|v| (100..=599).contains(v))
        .map(|v| v as u16);
    e.os_code = value["native_code"].as_str().and_then(|s| {
        if let Some(hex) = s.strip_prefix("0x").filter(|v| v.len() == 8) {
            u32::from_str_radix(hex, 16).ok().map(|v| v as i32)
        } else {
            s.parse::<i32>().ok()
        }
    });
    e.update_stage = match value["stage"].as_str() {
        Some("proxy") => Some("proxy"),
        Some("request") => Some("request"),
        Some("response") => Some("response"),
        Some("body") => Some("body"),
        Some("verify") => Some("verify"),
        _ => None,
    };
    e.update_host = match value["host"].as_str() {
        Some("github.com") => Some("github.com"),
        Some("release-assets.githubusercontent.com") => {
            Some("release-assets.githubusercontent.com")
        }
        Some("objects.githubusercontent.com") => Some("objects.githubusercontent.com"),
        Some("buildwithailab.github.io") => Some("buildwithailab.github.io"),
        _ => None,
    };
    record(e);
}

fn ui_entry(args: &Value) -> Entry {
    let mut e = Entry::new(
        "frontend_error",
        "error",
        "ui",
        if args["unhandled"] == true {
            "unhandled"
        } else {
            "handled"
        },
    );
    e.error_kind = Some(match args["kind"].as_str() {
        Some("TypeError") => "TypeError",
        Some("RangeError") => "RangeError",
        Some("ReferenceError") => "ReferenceError",
        Some("SyntaxError") => "SyntaxError",
        Some("URIError") => "URIError",
        Some("EvalError") => "EvalError",
        Some("AggregateError") => "AggregateError",
        Some("AbortError") => "AbortError",
        Some("NetworkError") => "NetworkError",
        Some("TimeoutError") => "TimeoutError",
        _ => "Error",
    });
    let asset = args["asset"]
        .as_str()
        .and_then(|s| s.split(['?', '#']).next())
        .and_then(|s| s.rsplit('/').next());
    e.source_file = match asset {
        Some(
            s @ ("app.js" | "chat.js" | "verification.js" | "session-usage.js" | "notifications.js"
            | "data-management.js" | "sidebar-tools.js" | "database.js" | "atlassian.js"
            | "i18n.js" | "diff.js" | "diagnostics.js" | "xterm.js" | "addon-fit.js"),
        ) => Some(s.into()),
        _ => None,
    };
    e.source_line = args["line"]
        .as_u64()
        .filter(|v| *v <= 10_000_000)
        .map(|v| v as u32);
    e.source_column = args["column"]
        .as_u64()
        .filter(|v| *v <= 10_000_000)
        .map(|v| v as u32);
    e
}
fn panic_entry(info: &std::panic::PanicHookInfo<'_>) -> Entry {
    let mut e = Entry::new("rust_panic", "fatal", "app", "panic");
    if let Some(location) = info.location() {
        let path = location.file().replace('\\', "/");
        if let Some(index) = path.rfind("src/") {
            let relative = &path[index..];
            if relative.len() <= 160
                && !relative.contains("..")
                && relative
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-/ .".contains(&c))
            {
                e.source_file = Some(relative.into());
                e.source_line = Some(location.line());
                e.source_column = Some(location.column());
            }
        }
    }
    // Capture application symbols only, never the panic payload, raw addresses,
    // source paths, or a memory dump. Release builds can have no symbols.
    let stack = std::backtrace::Backtrace::force_capture().to_string();
    for line in stack.lines() {
        if let Some(index) = line.find("workflow::") {
            let name = line[index..].trim();
            if name.len() <= 180
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_:<>${}.()-".contains(&c))
            {
                e.stack.push(name.into());
                if e.stack.len() == 12 {
                    break;
                }
            }
        }
    }
    e
}
pub(crate) fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        // stderr may be redirected or collected. Never invoke the default hook,
        // which formats the original payload, source path and raw backtrace.
        let _ = std::io::stderr().write_all(b"WF-RUST-PANIC\n");
        if std::thread::current().name() == Some("workflow-diagnostics") {
            return; // The writer cannot acknowledge its own failure.
        }
        if let Some(logger) = GLOBAL.get().filter(|logger| {
            !logger.shared.initialized.load(Ordering::SeqCst)
                || logger.shared.enabled.load(Ordering::SeqCst)
        }) {
            logger.panic(panic_entry(info));
        }
    }));
}
fn record(entry: Entry) {
    if let Some(logger) = GLOBAL.get() {
        logger.record(entry);
    }
}
pub(crate) fn initialize(profile: &Path) {
    GLOBAL.get_or_init(|| Logger::new(profile));
}
pub(crate) fn finish() {
    if let Some(logger) = GLOBAL.get() {
        logger.finish();
    }
}

#[derive(Default)]
struct Stats {
    files: usize,
    bytes: u64,
    storage_error: bool,
}
struct Shared {
    enabled: AtomicBool,
    initialized: AtomicBool,
    configuring: AtomicBool,
    configure_error: AtomicBool,
    running: AtomicBool,
    dropped: AtomicU64,
    suppressed: AtomicU64,
    stats: Mutex<Stats>,
}
impl Default for Shared {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            initialized: AtomicBool::new(false),
            configuring: AtomicBool::new(false),
            configure_error: AtomicBool::new(false),
            running: AtomicBool::new(true),
            dropped: AtomicU64::new(0),
            suppressed: AtomicU64::new(0),
            stats: Mutex::new(Stats::default()),
        }
    }
}
type Reply = mpsc::Sender<std::result::Result<(), ()>>;
struct RunningGuard(Arc<Shared>);
impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.0.running.store(false, Ordering::SeqCst);
    }
}
const EVENT_CAPACITY: usize = 256;
struct Configuration {
    enabled: bool,
    deadline: Instant,
    started: AtomicBool,
    reply: mpsc::Sender<std::result::Result<(), &'static str>>,
}
enum Command {
    Event(Entry),
    Configure(Arc<Configuration>),
    Panic(Entry, Reply),
    Shutdown(Reply),
    #[cfg(test)]
    Flush(Reply),
    #[cfg(test)]
    Pause(mpsc::Sender<()>, mpsc::Receiver<()>),
}
#[derive(Default)]
struct Pending {
    events: VecDeque<Command>,
    configure: Option<Arc<Configuration>>,
    panic: Option<(Entry, Reply)>,
    shutdown: Option<Reply>,
    closing: bool,
}
impl Pending {
    fn empty(&self) -> bool {
        self.events.is_empty()
            && self.configure.is_none()
            && self.panic.is_none()
            && self.shutdown.is_none()
    }
}
#[derive(Default)]
struct Queue {
    pending: Mutex<Pending>,
    wake: Condvar,
}
impl Queue {
    fn lock(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(|p| p.into_inner())
    }
    fn next(&self) -> Option<Command> {
        let (mut pending, _) = self
            .wake
            .wait_timeout_while(self.lock(), Duration::from_secs(30), |p| p.empty())
            .unwrap_or_else(|p| p.into_inner());
        if let Some((entry, reply)) = pending.panic.take() {
            return Some(Command::Panic(entry, reply));
        }
        if let Some(reply) = pending.shutdown.take() {
            return Some(Command::Shutdown(reply));
        }
        if let Some(request) = pending.configure.take() {
            // Claim under the same lock used to cancel. A delayed caller or
            // scheduler cannot allow an expired, unstarted write to slip through.
            request
                .started
                .store(Instant::now() < request.deadline, Ordering::SeqCst);
            return Some(Command::Configure(request));
        }
        pending.events.pop_front()
    }
}
struct Logger {
    directory: PathBuf,
    queue: Arc<Queue>,
    shared: Arc<Shared>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}
impl Logger {
    fn new(profile: &Path) -> Arc<Self> {
        let directory = profile.join("diagnostics");
        let shared = Arc::new(Shared::default());
        let queue = Arc::new(Queue::default());
        let commands = queue.clone();
        let state = shared.clone();
        let root = directory.clone();
        let worker = std::thread::Builder::new()
            .name("workflow-diagnostics".into())
            .spawn(move || {
                let _running = RunningGuard(state.clone());
                let mut writer = Writer::new(root, state.clone());
                writer.initialize();
                loop {
                    match commands.next() {
                        Some(Command::Event(entry)) => writer.event(entry),
                        Some(Command::Configure(request)) => {
                            if !request.started.load(Ordering::SeqCst) {
                                state.configuring.store(false, Ordering::SeqCst);
                                let _ = request.reply.send(Err(BUSY));
                                continue;
                            }
                            let result = writer.configure(request.enabled);
                            writer.storage_error(result.is_err());
                            state
                                .configure_error
                                .store(result.is_err(), Ordering::SeqCst);
                            if !state.enabled.load(Ordering::SeqCst) {
                                commands
                                    .lock()
                                    .events
                                    .retain(|cmd| !matches!(cmd, Command::Event(_)));
                            }
                            state.configuring.store(false, Ordering::SeqCst);
                            let _ = request.reply.send(result.map_err(|_| UNAVAILABLE));
                        }
                        Some(Command::Panic(entry, reply)) => {
                            writer.event(entry); // Fatal entries sync their file before returning.
                            let _ = reply.send(Ok(()));
                        }
                        Some(Command::Shutdown(reply)) => {
                            // Keep recent accepted events on ordinary exits. A flood must
                            // never delay marker removal behind the entire backlog.
                            let until = Instant::now() + Duration::from_millis(100);
                            loop {
                                if Instant::now() >= until {
                                    break;
                                }
                                let next = commands.lock().events.pop_front();
                                match next {
                                    Some(Command::Event(entry)) => writer.event(entry),
                                    _ => break,
                                }
                            }
                            writer.event(Entry::new("shutdown", "info", "app", "exit"));
                            let result = writer.close_clean();
                            state.enabled.store(false, Ordering::SeqCst);
                            let _ = reply.send(result.map_err(|_| ()));
                            break;
                        }
                        #[cfg(test)]
                        Some(Command::Flush(reply)) => {
                            let _ = reply.send(writer.flush().map_err(|_| ()));
                        }
                        #[cfg(test)]
                        Some(Command::Pause(started, resume)) => {
                            let _ = started.send(());
                            let _ = resume.recv_timeout(Duration::from_secs(10));
                        }
                        None => {
                            if writer.maintenance(Utc::now()).is_err() {
                                writer.storage_error(true);
                            }
                        }
                    }
                }
            })
            .ok();
        if worker.is_none() {
            shared.running.store(false, Ordering::SeqCst);
            shared.initialized.store(true, Ordering::SeqCst);
            shared
                .stats
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .storage_error = true;
        }
        Arc::new(Self {
            directory,
            queue,
            shared,
            worker: Mutex::new(worker),
        })
    }
    fn record(&self, entry: Entry) {
        if self.shared.initialized.load(Ordering::SeqCst)
            && !self.shared.enabled.load(Ordering::SeqCst)
        {
            return;
        }
        let mut pending = self.queue.lock();
        if self.shared.initialized.load(Ordering::SeqCst)
            && !self.shared.enabled.load(Ordering::SeqCst)
        {
            return;
        }
        if pending.closing || pending.events.len() >= EVENT_CAPACITY {
            self.shared.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        pending.events.push_back(Command::Event(entry));
        self.queue.wake.notify_one();
    }
    fn panic(&self, entry: Entry) {
        let (reply, receive) = mpsc::channel();
        {
            let mut pending = self.queue.lock();
            if pending.closing || pending.panic.is_some() {
                return;
            }
            pending.panic = Some((entry, reply));
            self.queue.wake.notify_one();
        }
        let _ = receive.recv_timeout(Duration::from_millis(400));
    }
    #[cfg(test)]
    fn flush(&self, timeout: Duration) -> Result<()> {
        let (reply, receive) = mpsc::channel();
        self.queue.lock().events.push_back(Command::Flush(reply));
        self.queue.wake.notify_one();
        receive
            .recv_timeout(timeout)?
            .map_err(|_| anyhow::anyhow!(UNAVAILABLE))
    }
    fn set_enabled(&self, enabled: bool) -> Result<()> {
        self.configure_with_timeout(enabled, Duration::from_secs(3))
    }
    fn configure_with_timeout(&self, enabled: bool, timeout: Duration) -> Result<()> {
        let (reply, receive) = mpsc::channel();
        let request = Arc::new(Configuration {
            enabled,
            reply,
            deadline: Instant::now() + timeout,
            started: AtomicBool::new(false),
        });
        {
            let mut p = self.queue.lock();
            if !self.shared.running.load(Ordering::SeqCst) {
                bail!(UNAVAILABLE);
            }
            if p.closing || self.shared.configuring.swap(true, Ordering::SeqCst) {
                bail!(BUSY);
            }
            p.configure = Some(request.clone());
            self.queue.wake.notify_one();
        }
        match receive.recv_timeout(request.deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result.map_err(anyhow::Error::msg),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(anyhow::anyhow!(UNAVAILABLE)),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut p = self.queue.lock();
                if p.configure
                    .as_ref()
                    .is_some_and(|item| Arc::ptr_eq(item, &request))
                {
                    p.configure = None;
                    self.shared.configuring.store(false, Ordering::SeqCst);
                    bail!(BUSY);
                }
                if !request.started.load(Ordering::SeqCst) {
                    bail!(BUSY);
                }
                // Already started: the caller sees configuring=true and polls status.
                // If the write finished in the meantime, status is its final state.
                Ok(())
            }
        }
    }
    fn finish(&self) {
        let (reply, receive) = mpsc::channel();
        {
            let mut p = self.queue.lock();
            if p.closing || !self.shared.running.load(Ordering::SeqCst) {
                return;
            }
            p.closing = true;
            if let Some(request) = p.configure.take() {
                self.shared.configuring.store(false, Ordering::SeqCst);
                let _ = request.reply.send(Err(BUSY));
            }
            p.shutdown = Some(reply);
            self.queue.wake.notify_one();
        }
        let _ = receive.recv_timeout(Duration::from_secs(2));
        let mut worker = self.worker.lock().unwrap_or_else(|p| p.into_inner());
        if worker.as_ref().is_some_and(|w| w.is_finished()) {
            if let Some(worker) = worker.take() {
                let _ = worker.join();
            }
        }
    }
    fn status(&self) -> Value {
        let stats = self.shared.stats.lock().unwrap_or_else(|p| p.into_inner());
        // Observe completion before reading its published enabled state.
        let configuring = self.shared.configuring.load(Ordering::SeqCst)
            && self.shared.running.load(Ordering::SeqCst);
        json!({"enabled":self.shared.enabled.load(Ordering::SeqCst),"ready":self.shared.initialized.load(Ordering::SeqCst),
            "configuring":configuring,
            "available":self.shared.running.load(Ordering::SeqCst)&&!stats.storage_error&&!self.shared.configure_error.load(Ordering::SeqCst),
            "directory":self.directory.join("logs"),"retentionDays":DAYS,"maxFileBytes":MAX_FILE,"maxTotalBytes":MAX_TOTAL,
            "files":stats.files,"bytes":stats.bytes,"droppedEvents":self.shared.dropped.load(Ordering::Relaxed),"suppressedEvents":self.shared.suppressed.load(Ordering::Relaxed)})
    }
}

fn plain(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !metadata.file_type().is_symlink()
}
fn directory(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() && plain(&m) => Ok(()),
        Ok(_) => Err(std::io::ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let builder = fs::DirBuilder::new();
            #[cfg(unix)]
            let mut builder = builder;
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(path)
        }
        Err(e) => Err(e),
    }
}
fn regular(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && plain(&m) => Ok(true),
        Ok(_) => Err(std::io::ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}
fn create_file(path: &Path) -> std::io::Result<fs::File> {
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    open.open(path)
}
fn small_json(path: &Path) -> std::io::Result<Option<Value>> {
    if !regular(path)? {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(4097).read_to_end(&mut bytes)?;
    if bytes.len() > 4096 {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| std::io::ErrorKind::InvalidData.into())
}
fn save_json(path: &Path, value: &Value) -> std::io::Result<()> {
    let _ = regular(path)?;
    let temporary = path.with_extension(format!("{}.tmp", crate::core::id()));
    let result = (|| {
        let mut file = create_file(&temporary)?;
        file.write_all(&serde_json::to_vec(value)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
struct Active {
    file: fs::File,
    path: PathBuf,
    bytes: u64,
    day: NaiveDate,
}
#[derive(Clone, Copy)]
struct Limits {
    file: u64,
    total: u64,
    files: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            file: MAX_FILE,
            total: MAX_TOTAL,
            files: MAX_FILES,
        }
    }
}
struct Writer {
    directory: PathBuf,
    shared: Arc<Shared>,
    active: Option<Active>,
    marker: Option<Value>,
    limits: Limits,
    sequence: u16,
    dedup: HashMap<String, (Instant, u64)>,
}
impl Writer {
    fn new(directory: PathBuf, shared: Arc<Shared>) -> Self {
        Self {
            directory,
            shared,
            active: None,
            marker: None,
            limits: Limits::default(),
            sequence: 0,
            dedup: HashMap::new(),
        }
    }
    fn storage_error(&self, error: bool) {
        self.shared
            .stats
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .storage_error = error;
    }
    fn prepare(&self) -> std::io::Result<()> {
        directory(&self.directory)?;
        directory(&self.directory.join("logs"))
    }
    fn initialize(&mut self) {
        let result = (|| -> std::io::Result<()> {
            self.prepare()?;
            let settings = small_json(&self.directory.join("settings.json"))?;
            let enabled = match settings {
                None => true,
                Some(v) if v["version"] == 1 => v["enabled"]
                    .as_bool()
                    .ok_or(std::io::ErrorKind::InvalidData)?,
                _ => return Err(std::io::ErrorKind::InvalidData.into()),
            };
            self.shared.enabled.store(enabled, Ordering::SeqCst);
            self.maintenance(Utc::now())?;
            if enabled {
                self.start_run()?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.shared.enabled.store(false, Ordering::SeqCst);
            self.storage_error(true);
        }
        self.shared.initialized.store(true, Ordering::SeqCst);
    }
    fn start_run(&mut self) -> std::io::Result<()> {
        let path = self.directory.join("running.json");
        if let Some(previous) = small_json(&path)? {
            if previous["version"] != 1
                || previous["pid"].as_u64().is_none()
                || previous["startedAt"].as_i64().is_none()
            {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            self.write_entry(Entry::new(
                "previous_unclean_shutdown",
                "warn",
                "app",
                "initialize",
            ))?;
        }
        let marker =
            json!({"version":1,"pid":std::process::id(),"startedAt":Utc::now().timestamp_millis()});
        save_json(&path, &marker)?;
        self.marker = Some(marker);
        self.write_entry(Entry::new("startup_begin", "info", "app", "initialize"))
    }
    fn configure(&mut self, enabled: bool) -> std::io::Result<()> {
        self.prepare()?;
        save_json(
            &self.directory.join("settings.json"),
            &json!({"version":1,"enabled":enabled}),
        )?;
        let was = self.shared.enabled.swap(enabled, Ordering::SeqCst);
        let result = if enabled && !was {
            self.start_run()
        } else if !enabled {
            self.close_clean()
        } else {
            Ok(())
        };
        if enabled && result.is_err() {
            self.shared.enabled.store(false, Ordering::SeqCst);
        }
        self.storage_error(result.is_err());
        result
    }
    fn flush(&mut self) -> std::io::Result<()> {
        if let Some(active) = &mut self.active {
            active.file.sync_data()?;
        }
        Ok(())
    }
    fn close_clean(&mut self) -> std::io::Result<()> {
        self.flush()?;
        self.active = None;
        if let Some(marker) = self.marker.as_ref() {
            let path = self.directory.join("running.json");
            if small_json(&path)?.as_ref() == Some(marker) {
                fs::remove_file(path)?;
            }
            self.marker = None;
        }
        self.maintenance(Utc::now())
    }
    fn event(&mut self, mut entry: Entry) {
        if !self.shared.enabled.load(Ordering::SeqCst) {
            return;
        }
        if matches!(entry.level, "error" | "warn") {
            let key = entry.fingerprint();
            if self.dedup.len() >= 128 && !self.dedup.contains_key(&key) {
                self.dedup.clear();
            }
            if let Some((at, count)) = self.dedup.get_mut(&key) {
                if at.elapsed() < Duration::from_secs(2) {
                    *count = count.saturating_add(1);
                    self.shared.suppressed.fetch_add(1, Ordering::Relaxed);
                    return;
                }
                entry.repeated = count.saturating_add(1);
                *at = Instant::now();
                *count = 0;
            } else {
                self.dedup.insert(key, (Instant::now(), 0));
            }
        }
        let fatal = entry.level == "fatal";
        let result = self
            .write_entry(entry)
            .and_then(|_| if fatal { self.flush() } else { Ok(()) });
        self.storage_error(result.is_err());
    }
    fn write_entry(&mut self, entry: Entry) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(&entry)?;
        line.push(b'\n');
        if line.len() > 8192 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        self.write_line(&line, Utc::now())
    }
    fn write_line(&mut self, line: &[u8], now: DateTime<Utc>) -> std::io::Result<()> {
        if line.len() as u64 > self.limits.file {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        self.prepare()?;
        self.maintenance(now)?;
        if self.active.as_ref().is_none_or(|file| {
            file.day != now.date_naive() || file.bytes + line.len() as u64 > self.limits.file
        }) {
            self.active = None;
            for _ in 0..1000 {
                let index = self.sequence;
                self.sequence = (self.sequence + 1) % 1000;
                let name = format!(
                    "workflow-{}-{index:03}.jsonl",
                    now.format("%Y-%m-%dT%H-%M-%S.%3fZ")
                );
                let path = self.directory.join("logs").join(name);
                match create_file(&path) {
                    Ok(file) => {
                        self.active = Some(Active {
                            file,
                            path,
                            bytes: 0,
                            day: now.date_naive(),
                        });
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e),
                }
            }
        }
        let file = self
            .active
            .as_mut()
            .ok_or(std::io::ErrorKind::AlreadyExists)?;
        file.file.write_all(line)?;
        file.bytes += line.len() as u64;
        self.maintenance(now)
    }
    fn maintenance(&mut self, now: DateTime<Utc>) -> std::io::Result<()> {
        self.prepare()?;
        let mut files = Vec::new();
        let min = now.date_naive() - chrono::Duration::days(DAYS - 1);
        static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
        let pattern = PATTERN.get_or_init(|| {
            regex::Regex::new(
                r"^workflow-(\d{4}-\d{2}-\d{2})T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d{3}\.jsonl$",
            )
            .unwrap()
        });
        for entry in fs::read_dir(self.directory.join("logs"))? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(capture) = pattern.captures(name) else {
                continue;
            };
            let Ok(day) = NaiveDate::parse_from_str(&capture[1], "%Y-%m-%d") else {
                continue;
            };
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            if !meta.is_file() || !plain(&meta) {
                continue;
            }
            if day < min || day > now.date_naive() || meta.len() > self.limits.file {
                if self
                    .active
                    .as_ref()
                    .is_some_and(|active| active.path == path)
                {
                    self.active = None;
                }
                fs::remove_file(path)?;
            } else {
                files.push((name.to_owned(), path, meta.len()));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        let mut bytes: u64 = files.iter().map(|v| v.2).sum();
        let mut count = files.len();
        for (_, path, size) in &files {
            if count <= self.limits.files && bytes <= self.limits.total {
                break;
            }
            if self
                .active
                .as_ref()
                .is_some_and(|active| &active.path == path)
            {
                continue;
            }
            fs::remove_file(path)?;
            count -= 1;
            bytes = bytes.saturating_sub(*size);
        }
        let mut stats = self.shared.stats.lock().unwrap_or_else(|p| p.into_inner());
        stats.files = count;
        stats.bytes = bytes;
        Ok(())
    }
}

pub(crate) fn dispatch(core: &Arc<crate::core::Core>, action: &str, args: &Value) -> Result<Value> {
    let logger = GLOBAL.get().ok_or_else(|| anyhow::anyhow!(UNAVAILABLE))?;
    if logger.directory != core.directory.join("diagnostics") {
        bail!(UNAVAILABLE);
    }
    match action {
        "status" => {}
        "enabled" => logger.set_enabled(
            args["enabled"]
                .as_bool()
                .ok_or_else(|| anyhow::anyhow!("Günlük tercihi geçersiz."))?,
        )?,
        "client_error" => {
            logger.record(ui_entry(args));
            return Ok(json!(true));
        }
        "open_folder" => {
            directory(&logger.directory).map_err(|_| anyhow::anyhow!(UNAVAILABLE))?;
            let path = logger.directory.join("logs");
            directory(&path).map_err(|_| anyhow::anyhow!(UNAVAILABLE))?;
            use tauri_plugin_opener::OpenerExt;
            core.app
                .opener()
                .open_path(path.to_string_lossy(), None::<&str>)?;
        }
        _ => bail!("Günlük işlemi bulunamadı."),
    }
    Ok(logger.status())
}

#[cfg(test)]
#[path = "../tests/unit/diagnostics.rs"]
mod tests;
