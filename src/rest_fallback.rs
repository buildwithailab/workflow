//! Process-bound service, linked-session and embedded browser commands without a live Workflow MCP.
//! The helper never opens a profile, reads a lease or handles a service credential.
use crate::{atlassian, browser, core::*, git_push::channel, terminal::LiveTerminal};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

const OFF: &str = "REST fallback is off. Use Settings > Connections to enable it.";
const ACTIVE: &str = "Workflow MCP is active. Use the registered Workflow tools.";
const DENIED: &str =
    "REST command unavailable for this session. Check session tools and shell permissions.";
const UNKNOWN: &str =
    "REST result unavailable. Check server state before any new write. Do not retry automatically.";
const LIMIT: u64 = 1024 * 1024;

pub(crate) struct State {
    // Odd generations are enabled. Even a quick off/on revokes in-flight results.
    generation: AtomicU64,
    #[cfg(target_os = "macos")]
    socket_id: uuid::Uuid,
    #[cfg(target_os = "macos")]
    listener: Mutex<Option<channel::Listener>>,
}
// Only an absent preference uses the default. Invalid saved values fail closed.
fn preference(db: &Value) -> bool {
    db.as_object()
        .is_some_and(|fields| fields.get("restFallback").is_none_or(|v| v == true))
}

impl State {
    pub(crate) fn new(db: &Value) -> Self {
        let enabled = preference(db);
        #[cfg(target_os = "macos")]
        let socket_id = uuid::Uuid::new_v4();
        #[cfg(target_os = "macos")]
        let listener = enabled
            .then(|| channel::Listener::for_rest(socket_id).ok())
            .flatten();
        #[cfg(target_os = "macos")]
        let enabled = listener.is_some();
        Self {
            generation: AtomicU64::new(u64::from(enabled)),
            #[cfg(target_os = "macos")]
            socket_id,
            #[cfg(target_os = "macos")]
            listener: Mutex::new(listener),
        }
    }
    pub(crate) fn shutdown(&self) {
        self.generation.fetch_and(!1, Ordering::SeqCst);
        #[cfg(target_os = "macos")]
        self.listener.lock().unwrap().take();
    }
    fn enabled(&self) -> bool {
        self.generation.load(Ordering::SeqCst) & 1 == 1
    }
}

pub(crate) fn setting(core: &Core, args: &Value) -> Result<Value> {
    let mut db = core.db.lock().unwrap();
    if let Some(value) = args.get("enabled") {
        let enabled = value.as_bool().context("Geçersiz bağlantı ayarı.")?;
        #[cfg(target_os = "macos")]
        let mut listener = core.rest.listener.lock().unwrap();
        #[cfg(target_os = "macos")]
        let new_listener = if enabled && listener.is_none() {
            Some(
                channel::Listener::for_rest(core.rest.socket_id)
                    .context("Yerel REST bağlantısı açılamadı.")?,
            )
        } else {
            None
        };
        if preference(&db) != enabled {
            let previous = db
                .as_object_mut()
                .unwrap()
                .insert("restFallback".into(), json!(enabled));
            if let Err(error) = core.save_workspace(&db) {
                if let Some(old) = previous {
                    db["restFallback"] = old;
                } else {
                    db.as_object_mut().unwrap().remove("restFallback");
                }
                return Err(error);
            }
        }
        #[cfg(target_os = "macos")]
        if !enabled {
            listener.take();
        } else if new_listener.is_some() {
            *listener = new_listener;
        }
        if enabled != core.rest.enabled() {
            core.rest.generation.fetch_add(1, Ordering::SeqCst);
        }
    }
    let configured = preference(&db);
    Ok(json!({"enabled":configured,"unavailable":configured && !core.rest.enabled()}))
}

// Only non-secret routing hints. The OS verifies both ends independently of these values.
pub(crate) fn configure(
    core: &Core,
    run: &str,
    cmd: &mut portable_pty::CommandBuilder,
) -> Result<()> {
    cmd.env("WORKFLOW_CLI", external_path(&std::env::current_exe()?));
    cmd.env("WORKFLOW_REST_RUN", run);
    cmd.env("WORKFLOW_REST_HOST", std::process::id().to_string());
    #[cfg(windows)]
    cmd.env(
        "WORKFLOW_REST_ENDPOINT",
        core.endpoint.lock().unwrap().clone(),
    );
    #[cfg(target_os = "macos")]
    cmd.env("WORKFLOW_REST_ENDPOINT", core.rest.socket_id.to_string());
    Ok(())
}

fn is_workflow(pid: u32) -> bool {
    let Some(p) = channel::process(pid) else {
        return false;
    };
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    match (dunce::canonicalize(p.executable), dunce::canonicalize(exe)) {
        (Ok(a), Ok(b)) => {
            a == b
                || (cfg!(windows)
                    && a.to_string_lossy()
                        .eq_ignore_ascii_case(&b.to_string_lossy()))
        }
        _ => false,
    }
}

fn marker(path: &Path) -> Result<Option<Value>> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    Ok(Some(serde_json::from_reader(file.take(4096))?))
}
pub(crate) fn note_adapter(lease_file: &Path, lease: &Value, catalog: bool) -> Result<()> {
    // Several stdio adapters can discover the same run concurrently. Keep the lock
    // separate from the atomically replaced marker and reject late, stale leases.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lease_file.with_extension("mcp-status.lock"))?;
    let started = Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock)
                if started.elapsed() < Duration::from_secs(2) =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => bail!(DENIED),
        }
    }
    let current: Value = serde_json::from_reader(std::fs::File::open(lease_file)?.take(16384))?;
    if current["runId"] != lease["runId"] || current["token"] != lease["token"] {
        bail!(DENIED)
    }
    let path = lease_file.with_extension("mcp-status.json");
    let previous = marker(&path)?
        .filter(|m| m["runId"] == lease["runId"])
        .unwrap_or_default();
    let mut servers = vec![std::process::id()];
    if let Some(ids) = previous["servers"].as_array() {
        for pid in ids.iter().filter_map(|v| u32::try_from(v.as_u64()?).ok()) {
            if !servers.contains(&pid) && is_workflow(pid) {
                if servers.len() >= 32 {
                    bail!(DENIED)
                }
                servers.push(pid);
            }
        }
    }
    atomic_json(
        &path,
        &json!({"runId":lease["runId"],"catalogRequested":catalog||previous["catalogRequested"]==true,"servers":servers}),
    )
}

fn mcp_active(core: &Core, sid: &str, run: &str) -> Result<bool> {
    let path = core
        .directory
        .join("leases")
        .join(format!("{sid}.mcp-status.json"));
    let Some(status) = marker(&path).context(DENIED)? else {
        return Ok(false);
    };
    if status["runId"] != run {
        return Ok(false);
    }
    let servers = status["servers"].as_array().context(DENIED)?;
    Ok(servers
        .iter()
        .filter_map(|v| u32::try_from(v.as_u64()?).ok())
        .any(is_workflow))
}

pub(crate) fn status(core: &Core, sid: &str, run: &str) -> &'static str {
    if !core.rest.enabled() {
        return if preference(&core.db.lock().unwrap()) {
            "unavailable"
        } else {
            "off"
        };
    }
    match mcp_active(core, sid, run) {
        Ok(true) => "standby",
        Ok(false) => "available",
        Err(_) => "unavailable",
    }
}

pub(crate) struct Access {
    sid: String,
    terminal: Arc<LiveTerminal>,
    peer: u32,
    generation: u64,
    browser_revocations: u64,
}
impl Access {
    fn authorize(core: &Core, run: &str, peer: u32) -> Result<Self> {
        let generation = core.rest.generation.load(Ordering::SeqCst);
        if generation & 1 == 0 {
            bail!(OFF)
        }
        let (sid, terminal) = core
            .terms
            .lock()
            .unwrap()
            .iter()
            .find(|(_, t)| t.run_id == run)
            .map(|(s, t)| (s.clone(), t.clone()))
            .context(DENIED)?;
        if !is_workflow(peer) {
            bail!(DENIED)
        }
        let access = Self {
            sid,
            browser_revocations: terminal.browser_revocations.load(Ordering::SeqCst),
            terminal,
            peer,
            generation,
        };
        access.check(core)?;
        Ok(access)
    }
    fn browser_enabled(&self, core: &Core) -> Result<bool> {
        Ok(browser::agent_access(&core.session(&self.sid)?)
            && self.terminal.browser_revocations.load(Ordering::SeqCst) == self.browser_revocations)
    }
    pub(crate) fn check(&self, core: &Core) -> Result<()> {
        if core.rest.generation.load(Ordering::SeqCst) != self.generation
            || !self.terminal.owns_helper(self.peer)
        {
            bail!(DENIED)
        }
        atlassian::check_session_access(core, &self.sid, &self.terminal.run_id)?;
        if mcp_active(core, &self.sid, &self.terminal.run_id)? {
            bail!(ACTIVE)
        }
        Ok(())
    }
}

// Keep digests in memory only. A lost MCP write response must not cause the
// same mutation to be submitted again through the alternate transport.
#[derive(Default)]
pub(crate) struct Writes(Mutex<VecDeque<(Instant, String, bool)>>);
impl Writes {
    fn record(&self, digest: String, alternate: bool) -> Result<()> {
        let mut writes = self.0.lock().unwrap();
        writes.retain(|(at, _, _)| at.elapsed() < Duration::from_secs(120));
        if writes.iter().any(|(_, previous, was_alternate)| {
            previous == &digest && (alternate || *was_alternate)
        }) {
            bail!(
                "Identical write recently attempted. Inspect the service before submitting again."
            );
        }
        if writes.len() >= 128 {
            writes.pop_front();
        }
        writes.push_back((Instant::now(), digest, alternate));
        Ok(())
    }
}
pub(crate) fn before_send(
    core: &Core,
    sid: &str,
    run: &str,
    fingerprint: Option<String>,
    access: Option<&Access>,
) -> Result<()> {
    if let Some(access) = access {
        access.check(core)?;
    }
    if let Some(digest) = fingerprint {
        let terminal = core
            .terms
            .lock()
            .unwrap()
            .get(sid)
            .filter(|t| t.run_id == run)
            .cloned()
            .context(DENIED)?;
        terminal.rest_writes.record(digest, access.is_some())?;
    }
    Ok(())
}

fn supported(name: &str) -> bool {
    matches!(name, "connection_capabilities" | "connection_request")
        || crate::connections::is_service_read(name)
        || crate::mcp::is_session_tool(name)
        || browser::agent_method(name).is_some()
}

fn schemas(browser_enabled: bool) -> serde_json::Map<String, Value> {
    crate::mcp::tools().as_array().unwrap().iter().filter_map(|tool| {
        let name = tool["name"].as_str()?;
        if !supported(name) || (!browser_enabled && browser::agent_method(name).is_some()) {
            return None;
        }
        let mut schema = tool["inputSchema"].clone();
        if name == "browser_open" {
            schema["properties"]["mode"]["enum"] = json!(["embedded"]);
        } else if name == "browser_action" {
            schema["properties"]["action"]["enum"] = json!([
                "click","double_click","right_click","hover","drag","fill","type",
                "select","check","key","scroll","wait"
            ]);
        }
        Some((name.to_owned(), schema))
    }).collect()
}

fn browser_tool(core: &Arc<Core>, access: &Access, name: &str, args: &Value) -> Result<Value> {
    if !access.browser_enabled(core)? {
        bail!("Browser access is disabled for this session.");
    }
    access.check(core)?;
    // The local helper runs on its own connection thread, like the MCP adapter.
    // Do not hold a session lock while awaiting the native webview.
    let result = tauri::async_runtime::block_on(browser::agent_tool(
        core, &access.sid, name, args.clone(), browser::AgentRoute::EmbeddedFallback,
    ));
    if !access.browser_enabled(core)? {
        bail!("Browser access changed. Check the page before taking another action.");
    }
    let mut output = result.context(
        "Embedded browser operation failed. Check the session tab, page and current element references.",
    )?;
    output["contentIsUntrusted"] = json!(true);
    Ok(output)
}
fn execute(core: &Arc<Core>, peer: u32, request: &Value) -> Result<Value> {
    let access = Access::authorize(core, string(request, "run")?, peer)?;
    let sid = &access.sid;
    let run = &access.terminal.run_id;
    let name = string(request, "name")?;
    let args = &request["arguments"];
    if !supported(name) || !args.is_object() {
        bail!(DENIED)
    }
    let result = match name {
        "connection_capabilities" => {
            let statuses = atlassian::dispatch(core, "status", &json!({}))?;
            let enabled = access.browser_enabled(core)?;
            json!({"services":crate::connections::services(&statuses,true),"tools":schemas(enabled),
                "browser":{"enabled":enabled,"mode":"embedded"},"transport":"rest",
                "credentialsExportSupported":false,"writesRequireUserRequest":true})
        }
        name if crate::mcp::is_session_tool(name) => {
            // Source and run always come from the authenticated process, never stdin.
            crate::mcp::session_tool(core, sid, run, name, args, Some(&access))?
        }
        "connection_request" => atlassian::request_tool(core, sid, run, args, Some(&access))?,
        name if browser::agent_method(name).is_some() => browser_tool(core, &access, name, args)?,
        _ => atlassian::tool(core, sid, run, name, args, Some(&access))?,
    };
    access.check(core).context(UNKNOWN)?;
    Ok(result)
}

fn serve(core: &Arc<Core>, peer: u32, request: Value, mut stream: channel::Stream) -> Result<()> {
    let result = match execute(core, peer, &request) {
        Ok(value) if request["name"].as_str().is_some_and(crate::mcp::is_session_tool) => {
            // Retain MCP array/object shapes. Flag all peer text as data, including names.
            let reply = json!({"result":value,"contentIsUntrusted":true});
            let bytes = serde_json::to_vec(&reply)?;
            if bytes.len() < (8 * LIMIT) as usize {
                stream.write_all(&bytes)?;
                stream.write_all(b"\n")?;
                return Ok(());
            }
            json!({"error":"Session response too large. Request fewer files or a smaller result.","automaticRetry":false})
        }
        Ok(value) => json!({"result":value}),
        Err(e) => json!({"error":e.to_string(),"automaticRetry":false}),
    };
    writeln!(stream, "{result}")?;
    Ok(())
}

#[cfg(windows)]
pub(crate) fn serve_tcp(core: &Arc<Core>, stream: channel::Stream, request: Value) -> Result<()> {
    // Share the existing app loopback listener. A request-supplied PID is never trusted.
    let peer = channel::peer_pid(stream.peer_addr()?.port(), stream.local_addr()?.port())?;
    serve(core, peer, request, stream)
}

#[cfg(target_os = "macos")]
pub(crate) fn accept(core: &Arc<Core>) {
    let Some((stream, peer)) = core
        .rest
        .listener
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|l| l.accept().ok())
    else {
        return;
    };
    let core = core.clone();
    std::thread::spawn(move || -> Result<()> {
        let mut line = String::new();
        BufReader::new(&stream).take(LIMIT).read_line(&mut line)?;
        if !line.ends_with('\n') {
            bail!(DENIED)
        }
        let request: Value = serde_json::from_str(&line)?;
        if request["transport"] != "rest-v1" {
            bail!(DENIED)
        }
        serve(&core, peer, request, stream)
    });
}

fn invoke(name: &str, input: impl Read, attempted: &mut bool) -> Result<Value> {
    if !supported(name) {
        bail!(DENIED)
    }
    let host = std::env::var("WORKFLOW_REST_HOST")?.parse::<u32>()?;
    let endpoint = std::env::var("WORKFLOW_REST_ENDPOINT")?;
    let run = std::env::var("WORKFLOW_REST_RUN")?;
    let mut bytes = vec![];
    input.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT as usize {
        bail!(DENIED)
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let args: Value = serde_json::from_slice(bytes)?;
    if !args.is_object() {
        bail!(DENIED)
    }
    let request =
        serde_json::to_vec(&json!({"transport":"rest-v1","run":run,"name":name,"arguments":args}))?;
    if request.len() >= LIMIT as usize {
        bail!(DENIED)
    }
    #[cfg(windows)]
    let mut stream = channel::connect(&endpoint)?;
    #[cfg(target_os = "macos")]
    let mut stream = channel::connect_rest(endpoint.parse()?)?;
    #[cfg(windows)]
    let server = channel::peer_pid(stream.peer_addr()?.port(), stream.local_addr()?.port())?;
    #[cfg(target_os = "macos")]
    let server = channel::peer(&stream)?;
    if server != host || !is_workflow(host) {
        bail!(DENIED)
    }
    stream.set_read_timeout(Some(Duration::from_secs(75)))?;
    *attempted = true;
    stream.write_all(&request)?;
    stream.write_all(b"\n")?;
    let mut line = String::new();
    BufReader::new(stream)
        .take(8 * LIMIT)
        .read_line(&mut line)?;
    if !line.ends_with('\n') {
        bail!(UNKNOWN)
    }
    Ok(serde_json::from_str(&line)?)
}

pub(crate) fn cli(args: &[String]) -> i32 {
    let mut attempted = false;
    let result = match args {
        [name] if supported(name) => invoke(name, std::io::stdin().lock(), &mut attempted)
            .unwrap_or_else(|_| {
                let message = if attempted { UNKNOWN } else {
                    "No request sent. Check Settings > Connections, the current session and the UTF-8 JSON input."
                };
                json!({"error":message,"automaticRetry":false})
            }),
        _ => {
            json!({"error":"Pipe one UTF-8 JSON object to --rest connection_capabilities or a listed service, linked session or embedded browser tool.","automaticRetry":false})
        }
    };
    let success = result.get("result").is_some() && result["result"]["success"] != false
        && !(args.first().is_some_and(|name| name == "browser_assert") && result["result"]["passed"] == false);
    if writeln!(std::io::stdout().lock(), "{result}").is_err() || !success {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_on_respects_saved_choices_and_rejects_invalid_values() {
        assert!(preference(&json!({})));
        assert!(preference(&json!({"restFallback": true})));
        for invalid_or_off in [json!(false), Value::Null, json!("true"), json!(1)] {
            assert!(!preference(&json!({"restFallback": invalid_or_off})));
        }
        assert!(!preference(&Value::Null));
    }

    #[test]
    fn commands_are_limited_to_saved_services_linked_sessions_and_embedded_browser_tools() {
        let catalog = crate::mcp::tools();
        let count = catalog
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| supported(t["name"].as_str().unwrap()))
            .count();
        assert_eq!(count, 27);
        let enabled = schemas(true);
        let disabled = schemas(false);
        assert_eq!(enabled.len(), 27);
        assert_eq!(disabled.len(), 23);
        for name in ["session_catalog", "read_context", "read_files", "request_work", "read_result", "report_result"] {
            assert!(enabled.contains_key(name));
            assert_eq!(enabled[name], disabled[name]);
        }
        for name in ["browser_open", "browser_read", "browser_action", "browser_assert"] {
            assert!(enabled.contains_key(name));
            assert!(!disabled.contains_key(name));
        }
        assert_eq!(enabled["browser_open"]["properties"]["mode"]["enum"], json!(["embedded"]));
        assert!(catalog.as_array().unwrap().iter().any(|tool| tool["name"]=="browser_open"
            && tool["inputSchema"]["properties"]["mode"]["enum"] == json!(["embedded","chrome"])));
        for name in [
            "bitbucket_git_push",
            "database_sql",
            "teams_send_message",
            "browser_external",
            "browser_eval",
            "browser_close",
            "accept_work",
            "verification_request",
            "jira_unknown",
        ] {
            assert!(!supported(name));
        }
        let services = crate::connections::services(&json!({}), true);
        assert_eq!(services.len(), 5);
        for service in services {
            assert!(service["tools"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| supported(t.as_str().unwrap())));
        }
    }

    #[test]
    fn writes_are_bounded_and_replays_across_transports_are_rejected() {
        let writes = Writes::default();
        let first = id();
        writes.record(first.clone(), false).unwrap();
        assert!(writes.record(first, true).is_err());
        let other = id();
        writes.record(other.clone(), true).unwrap();
        assert!(writes.record(other.clone(), true).is_err());
        assert!(writes.record(other, false).is_err());
        for _ in 0..150 {
            writes.record(id(), true).unwrap();
        }
        assert_eq!(writes.0.lock().unwrap().len(), 128);
    }

    #[test]
    fn marker_tracks_current_adapter_without_copying_lease_or_losing_catalog_state() {
        let root = std::env::temp_dir().join(id());
        std::fs::create_dir(&root).unwrap();
        let path = root.join("generated.json");
        let status = path.with_extension("mcp-status.json");
        let mut lease = json!({"token":id(),"runId":id()});
        atomic_json(&path, &lease).unwrap();
        note_adapter(&path, &lease, true).unwrap();
        note_adapter(&path, &lease, false).unwrap();
        let m = marker(&status).unwrap().unwrap();
        assert_eq!(m["catalogRequested"], true);
        assert_eq!(m["servers"], json!([std::process::id()]));
        assert!(is_workflow(std::process::id()));
        assert!(!m.to_string().contains(lease["token"].as_str().unwrap()));
        let stale = lease.clone();
        lease["runId"] = json!(id());
        atomic_json(&path, &lease).unwrap();
        note_adapter(&path, &lease, false).unwrap();
        assert_eq!(marker(&status).unwrap().unwrap()["catalogRequested"], false);
        assert!(note_adapter(&path, &stale, true).is_err());
        assert_eq!(marker(&status).unwrap().unwrap()["runId"], lease["runId"]);
        std::fs::remove_file(path.with_extension("mcp-status.lock")).unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::remove_file(status).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
