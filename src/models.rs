use crate::{accounts::Profile, core::*, terminal, usage};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant, UNIX_EPOCH},
};

const CATALOG_TTL: Duration = Duration::from_secs(120);
#[derive(Debug)]
struct ContextChanged;
impl std::fmt::Display for ContextChanged {fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result{f.write_str("Model listesi değişti; listeyi yeniden aç.")}}
impl std::error::Error for ContextChanged {}
const EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

#[derive(Default)]
struct CachedCatalog {
    loaded: Option<Instant>,
    models: Vec<Value>,
}

#[derive(Default)]
pub(crate) struct CatalogCache(Mutex<HashMap<String, Arc<Mutex<CachedCatalog>>>>);

impl CatalogCache {
    fn invalidate(&self,key:&str){let slot=self.0.lock().unwrap().get(key).cloned();if let Some(slot)=slot{let mut slot=slot.lock().unwrap();slot.loaded=None;slot.models.clear();}}
    pub(crate) fn clear_idle(&self) {
        self.0.lock().unwrap().retain(|_, entry| Arc::strong_count(entry) > 1);
    }
    fn load(
        &self,
        key: &str,
        force: bool,
        fetch: impl FnOnce() -> Result<Vec<Value>>,
    ) -> Result<Vec<Value>> {
        let slot = {
            let mut entries = self.0.lock().unwrap();
            if !entries.contains_key(key) && entries.len() >= 64 {
                entries.retain(|_, value| Arc::strong_count(value) > 1);
            }
            entries.entry(key.into()).or_default().clone()
        };
        // Coalesce requests for this context without blocking other accounts or projects.
        let mut entry = slot.lock().unwrap();
        if !force && entry.loaded.is_some_and(|at| at.elapsed() < CATALOG_TTL) {
            return Ok(entry.models.clone());
        }
        entry.loaded = None;
        entry.models.clear();
        let models = fetch()?;
        if models.is_empty() {
            bail!("Bu hesap için seçilebilir model bulunamadı");
        }
        entry.models = models.clone();
        entry.loaded = Some(Instant::now());
        Ok(models)
    }
}

fn file_stamp(path: &Path) -> Value {
    std::fs::metadata(path)
        .ok()
        .map(|m| {
            let time = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
            json!([m.len(), time.map(|t| (t.as_secs(), t.subsec_nanos()))])
        })
        .unwrap_or(Value::Null)
}

fn configuration_stamp(path: &Path) -> Result<Value> {
    const ERROR: &str = "Sağlayıcı ayarları güvenle okunamadı. Dosya erişimini ve yapılandırmayı kontrol et.";
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => bail!(ERROR),
    };
    let mut bytes = Vec::new();
    file.take(1024 * 1024 + 1).read_to_end(&mut bytes).map_err(|_| anyhow::anyhow!(ERROR))?;
    if bytes.len() > 1024 * 1024 { bail!(ERROR); }
    // Providers can atomically rewrite unchanged settings during startup.
    // Retain only a bounded content digest, never account/configuration contents.
    Ok(json!([bytes.len(), hash(&bytes)]))
}

fn catalog_context(core: &Core, s: &Value, profile: &Profile) -> Result<(PathBuf, String)> {
    let provider = string(s, "provider")?;
    let custom = core.db.lock().unwrap()["providers"][provider]["executable"]
        .as_str()
        .map(str::to_string);
    let exe = if std::env::var("WORKFLOW_TEST_MODE").as_deref() == Ok("1") {
        std::env::var_os("WORKFLOW_TEST_RPC_EXE")
            .map(PathBuf::from)
            .or_else(|| terminal::executable(provider, custom.as_deref()))
    } else {
        terminal::executable(provider, custom.as_deref())
    }
    .context("CLI kurulumu bulunamadı")?;
    let directory = profile.config_dir();
    // Content digests ignore timestamp-only rewrites. Account contents never
    // enter this in-memory cache; the executable still uses a metadata stamp.
    let stamps: Vec<_> = [
        "auth.json",
        "auth-status.json",
        ".credentials.json",
        "config.toml",
        "settings.json",
        "config.json",
    ]
    .iter()
    .map(|name| configuration_stamp(&directory.join(name)))
    .collect::<Result<_>>()?;
    let project = Path::new(string(s, "directory")?);
    let project_stamps: Vec<_> = [
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".codex/config.toml",
    ]
    .iter()
    .map(|name| configuration_stamp(&project.join(name)))
    .collect::<Result<_>>()?;
    let identity = core.db.lock().unwrap()["providers"][provider]["accounts"][&profile.id]
        ["identity"]
        .as_str()
        .map(|value| hash(value.as_bytes()));
    let key = json!([
        provider,
        profile.id,
        directory,
        s["directory"],
        exe,
        file_stamp(&exe),
        stamps,
        project_stamps,
        identity
    ])
    .to_string();
    Ok((exe, key))
}

fn normalized_codex_model(model: &Value) -> Option<Value> {
    if model["hidden"] == true || model["show_in_picker"] == false {
        return None;
    }
    let id = model["model"].as_str().or_else(|| model["id"].as_str())?;
    let supported = model
        .get("supportedReasoningEfforts")
        .or_else(|| model.get("supported_reasoning_efforts"));
    let mut efforts = Vec::new();
    for option in supported.and_then(Value::as_array).into_iter().flatten() {
        let level = option
            .as_str()
            .or_else(|| option["reasoningEffort"].as_str())
            .or_else(|| option["effort"].as_str())
            .or_else(|| option["reasoning_effort"].as_str());
        if let Some(level) = level.filter(|level| EFFORTS.contains(level)) {
            if !efforts
                .iter()
                .any(|entry: &Value| entry["reasoningEffort"] == level)
            {
                efforts.push(json!({"reasoningEffort":level}));
            }
        }
    }
    let default = model
        .get("defaultReasoningEffort")
        .or_else(|| model.get("default_reasoning_effort"))
        .and_then(Value::as_str)
        .filter(|level| EFFORTS.contains(level));
    if let Some(level) = default {
        if !efforts
            .iter()
            .any(|entry| entry["reasoningEffort"] == level)
        {
            efforts.push(json!({"reasoningEffort":level}));
        }
    }
    Some(
        json!({"id":id,"name":model.get("displayName").or_else(|| model.get("display_name")).and_then(Value::as_str).unwrap_or(id),
        "default":model["isDefault"] == true || model["is_default"] == true,
        "efforts":efforts,"defaultEffort":default}),
    )
}

fn normalized_claude_model(model: &Value) -> Option<Value> {
    let id = model["value"].as_str()?;
    let efforts: Vec<_> = model["supportedEffortLevels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|level| ["low", "medium", "high", "xhigh", "max"].contains(level))
        .filter(|_| model["supportsEffort"] != false)
        .map(|level| json!({"reasoningEffort":level}))
        .collect();
    Some(
        json!({"id":id,"name":model["displayName"].as_str().unwrap_or(id),"efforts":efforts,"defaultEffort":null}),
    )
}

fn normalized_copilot_model(model: &Value) -> Option<Value> {
    if model["hidden"] == true || model["policy"]["state"] == "disabled" {
        return None;
    }
    let id = model["id"].as_str()?;
    let supported = model["supportedReasoningEfforts"].as_array().or_else(|| {
        model
            .pointer("/capabilities/supports/reasoning_effort")
            .and_then(Value::as_array)
    });
    let efforts: Vec<_> = supported
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|level| ["low", "medium", "high", "xhigh", "max"].contains(level))
        .filter(|_| model.pointer("/capabilities/supports/reasoningEffort") != Some(&json!(false)))
        .map(|level| json!({"reasoningEffort":level}))
        .collect();
    let default = model["defaultReasoningEffort"].as_str().filter(|level| {
        efforts
            .iter()
            .any(|option| option["reasoningEffort"] == *level)
    });
    Some(
        json!({"id":id,"name":model["name"].as_str().unwrap_or(id),"efforts":efforts,"defaultEffort":default}),
    )
}
pub fn configured(provider: &str, profile: &Profile) -> Option<String> {
    let value = if provider == "codex" {
        let contents = std::fs::read_to_string(profile.config_dir().join("config.toml")).ok()?;
        contents
            .lines()
            .take_while(|l| !l.trim_start().starts_with('['))
            .find_map(|line| {
                let (k, v) = line.split_once('=')?;
                (k.trim() == "model").then(|| v.trim().trim_matches(['\'', '"']).to_string())
            })?
    } else {
        let path = profile.config_dir().join(if provider == "claude" {
            "settings.json"
        } else {
            "config.json"
        });
        let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        v["model"].as_str()?.to_string()
    };
    (!value.is_empty()
        && value.len() < 120
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:/-[]".contains(c)))
    .then_some(value)
}
trait RpcHelperStop: Send + Sync {
    fn stop(&self);
}
#[derive(Default)]
struct RpcHelperState {
    closed: bool,
    shutting_down: bool,
    shutdown_complete: bool,
    next: u64,
    owners: HashMap<u64, std::sync::Weak<dyn RpcHelperStop>>,
}
#[derive(Default)]
pub(crate) struct RpcHelpers {
    state: Arc<Mutex<RpcHelperState>>,
    starting: std::sync::RwLock<()>,
    stopped: std::sync::Condvar,
}
struct RpcHelperRegistration {
    state: Arc<Mutex<RpcHelperState>>,
    id: u64,
}
impl Drop for RpcHelperRegistration {
    fn drop(&mut self) {
        self.state.lock().unwrap().owners.remove(&self.id);
    }
}
impl RpcHelpers {
    fn admit(&self) -> Result<()> {
        let state=self.state.lock().unwrap();
        if state.closed || state.owners.len()>=32 {bail!("Sağlayıcı işlemi şu anda başlatılamıyor.");}
        Ok(())
    }
    fn register(&self, owner:Arc<dyn RpcHelperStop>) -> Result<RpcHelperRegistration> {
        let mut state=self.state.lock().unwrap();
        state.owners.retain(|_,owner|owner.strong_count()>0);
        if state.closed || state.owners.len()>=32 {bail!("Sağlayıcı işlemi şu anda başlatılamıyor.");}
        state.next=state.next.checked_add(1).context("Sağlayıcı işlem sınırı aşıldı.")?;
        let id=state.next;
        state.owners.insert(id,Arc::downgrade(&owner));
        Ok(RpcHelperRegistration{state:self.state.clone(),id})
    }
    pub(crate) fn shutdown(&self) {
        {
            let mut state=self.state.lock().unwrap();
            while state.shutting_down && !state.shutdown_complete {
                state=self.stopped.wait(state).unwrap();
            }
            if state.shutdown_complete {return;}
            state.closed=true;
            state.shutting_down=true;
        }
        // Close admission before waiting for an in-flight OS spawn to attach
        // its process owner or finish cancellation. No registry mutex is held.
        let creation=self.starting.write().unwrap();
        let owners={
            let mut state=self.state.lock().unwrap();
            std::mem::take(&mut state.owners).into_values().filter_map(|owner|owner.upgrade()).collect::<Vec<_>>()
        };
        drop(creation);
        for owner in owners {owner.stop();}
        let mut state=self.state.lock().unwrap();
        state.shutdown_complete=true;
        self.stopped.notify_all();
    }
}
#[derive(Default)]
struct RpcStopState { running:bool, complete:bool }
struct RpcProcessOwner {
    #[cfg(windows)]
    job:Mutex<Option<terminal::Job>>,
    #[cfg(target_os="macos")]
    group:crate::platform::macos::process::Group,
    state:Mutex<RpcStopState>,
    stopped:std::sync::Condvar,
}
impl RpcHelperStop for RpcProcessOwner {
    fn stop(&self) {
        {
            let mut state=self.state.lock().unwrap();
            while state.running && !state.complete {state=self.stopped.wait(state).unwrap();}
            if state.complete {return;}
            state.running=true;
        }
        // A competing Rpc::drop must wait for termination to finish; merely
        // observing that stop has begun would let Quit race the final SIGKILL.
        #[cfg(target_os="macos")]
        self.group.stop();
        #[cfg(windows)]
        {
            let job=self.job.lock().unwrap().take();
            drop(job);
        }
        let mut state=self.state.lock().unwrap();
        state.complete=true;
        self.stopped.notify_all();
    }
}
impl Drop for RpcProcessOwner {
    fn drop(&mut self) {self.stop();}
}

#[cfg(test)]
mod rpc_helper_lifecycle_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize,Ordering};
    struct StopCounter(AtomicUsize);
    impl RpcHelperStop for StopCounter {
        fn stop(&self) {self.0.fetch_add(1,Ordering::SeqCst);}
    }
    #[test]
    fn shutdown_stops_registered_helper_once_and_closes_admission() {
        let registry=RpcHelpers::default();
        let owner=Arc::new(StopCounter(AtomicUsize::new(0)));
        let registration=registry.register(owner.clone()).unwrap();
        registry.shutdown();registry.shutdown();
        assert_eq!(owner.0.load(Ordering::SeqCst),1);
        assert!(registry.admit().is_err());
        assert!(registry.register(owner.clone()).is_err());
        drop(registration);assert!(registry.state.lock().unwrap().owners.is_empty());
    }
    #[test]
    fn registry_is_weak_and_completed_registration_does_not_retain_a_process() {
        let registry=RpcHelpers::default();
        let owner=Arc::new(StopCounter(AtomicUsize::new(0)));
        let registration=registry.register(owner.clone()).unwrap();
        assert_eq!(Arc::strong_count(&owner),1);
        drop(registration);registry.shutdown();assert_eq!(owner.0.load(Ordering::SeqCst),0);
    }
    #[test]
    fn shutdown_waits_for_racing_spawn_to_cancel_before_returning() {
        let registry=Arc::new(RpcHelpers::default());let worker_registry=registry.clone();
        let owner=Arc::new(StopCounter(AtomicUsize::new(0)));let worker_owner=owner.clone();
        let (started,ready)=mpsc::channel();let (finish,finished)=mpsc::channel();
        let worker=std::thread::spawn(move||{
            let creation=worker_registry.starting.read().unwrap();worker_registry.admit().unwrap();started.send(()).unwrap();
            finished.recv_timeout(Duration::from_secs(2)).unwrap();
            assert!(worker_registry.register(worker_owner.clone()).is_err());
            worker_owner.stop();drop(creation);
        });
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        let stopped=Arc::new(std::sync::atomic::AtomicBool::new(false));let stopped_clone=stopped.clone();let closing=registry.clone();
        let shutdown=std::thread::spawn(move||{closing.shutdown();stopped_clone.store(true,Ordering::SeqCst);});
        let deadline=Instant::now()+Duration::from_secs(2);
        while !registry.state.lock().unwrap().closed && Instant::now()<deadline {std::thread::yield_now();}
        assert!(registry.state.lock().unwrap().closed);
        assert!(!stopped.load(Ordering::SeqCst));finish.send(()).unwrap();
        worker.join().unwrap();shutdown.join().unwrap();
        assert!(stopped.load(Ordering::SeqCst));assert_eq!(owner.0.load(Ordering::SeqCst),1);
    }
    #[test]
    fn simultaneous_shutdown_calls_wait_for_helper_stop_completion_without_state_lock() {
        struct HeldStop { entered:mpsc::SyncSender<()>, release:Mutex<mpsc::Receiver<()>> }
        impl RpcHelperStop for HeldStop {
            fn stop(&self) {self.entered.send(()).unwrap();self.release.lock().unwrap().recv_timeout(Duration::from_secs(2)).unwrap();}
        }
        let registry=Arc::new(RpcHelpers::default());let (entered,ready)=mpsc::sync_channel(1);let (release,held)=mpsc::channel();
        let owner=Arc::new(HeldStop{entered,release:Mutex::new(held)});let _registration=registry.register(owner.clone()).unwrap();
        let first=registry.clone();let a=std::thread::spawn(move||first.shutdown());ready.recv_timeout(Duration::from_secs(2)).unwrap();
        // Registry access remains available while stop performs blocking work.
        assert!(registry.admit().is_err());
        let second=registry.clone();let (done,wait)=mpsc::channel();
        let b=std::thread::spawn(move||{second.shutdown();done.send(()).unwrap();});
        assert!(wait.recv_timeout(Duration::from_millis(40)).is_err());release.send(()).unwrap();
        a.join().unwrap();b.join().unwrap();wait.recv_timeout(Duration::from_secs(2)).unwrap();
    }
    #[cfg(target_os="macos")]
    #[test]
    fn racing_process_owner_stops_wait_for_sigkill_and_preserve_another_process() {
        let mut unrelated=Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let mut command=Command::new("/bin/sh");command.args(["-c","trap '' TERM; sleep 30 & wait"]);
        crate::platform::macos::process::configure(&mut command);
        let mut child=command.spawn().unwrap();
        let owner=Arc::new(RpcProcessOwner{group:crate::platform::macos::process::Group::new(child.id(),false).unwrap(),
            state:Mutex::new(RpcStopState::default()),stopped:std::sync::Condvar::new()});
        std::thread::sleep(Duration::from_millis(40));
        let first=owner.clone();let a=std::thread::spawn(move||first.stop());
        std::thread::sleep(Duration::from_millis(40));owner.stop();a.join().unwrap();
        let _=child.wait().unwrap();assert!(owner.state.lock().unwrap().complete);
        assert!(unrelated.try_wait().unwrap().is_none());unrelated.kill().unwrap();unrelated.wait().unwrap();
    }
}

pub(crate) struct Rpc {
    child: Child,
    owner: Arc<RpcProcessOwner>,
    tracking: Option<RpcHelperRegistration>,
    input: ChildStdin,
    rx: mpsc::Receiver<Value>,
    next: u64,
    framing: String,
}
impl Drop for Rpc {
    fn drop(&mut self) {
        self.owner.stop();
        self.tracking.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Rpc {
    pub(crate) fn new(
        provider: &str,
        exe: &std::path::Path,
        directory: &std::path::Path,
        profile: &Profile,
    ) -> Result<Self> {
        Self::new_inner(provider,exe,directory,profile,None)
    }
    pub(crate) fn new_tracked(
        core: &Core,
        provider: &str,
        exe: &std::path::Path,
        directory: &std::path::Path,
        profile: &Profile,
    ) -> Result<Self> {
        Self::new_inner(provider,exe,directory,profile,Some(&core.rpc_helpers))
    }
    fn new_inner(
        provider: &str,
        exe: &std::path::Path,
        directory: &std::path::Path,
        profile: &Profile,
        helpers: Option<&RpcHelpers>,
    ) -> Result<Self> {
        let network = crate::provider_network::prepare(provider, profile)?;
        let mut args: Vec<String> = match provider {
            "codex" => vec!["app-server", "--listen", "stdio://"],
            "claude" => vec![
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--no-session-persistence",
            ],
            _ => vec!["--headless", "--no-auto-update", "--stdio"],
        }
        .into_iter()
        .map(str::to_string)
        .collect();
        if std::env::var("WORKFLOW_TEST_MODE").ok().as_deref() == Some("1")
            && std::env::var_os("WORKFLOW_TEST_RPC_EXE").is_some()
        {
            args = vec!["--rpc-fixture".into(), provider.into()]
        }
        let mut c;
        if cfg!(windows)
            && exe
                .extension()
                .is_some_and(|s| s == "cmd" || s == "bat" || s == "ps1")
        {
            let q = |v: &str| format!("'{}'", v.replace('\'', "''"));
            c = Command::new("powershell.exe");
            c.args([
                "-NoLogo",
                "-NoProfile",
                "-Command",
                &format!(
                    "& {} {};exit $LASTEXITCODE",
                    q(&exe.to_string_lossy()),
                    args.iter().map(|s| q(s)).collect::<Vec<_>>().join(" ")
                ),
            ]);
        } else {
            c = Command::new(exe);
            c.args(args);
        }
        c.current_dir(directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (k, _) in std::env::vars() {
            if terminal::internal_variable(&k) {
                c.env_remove(k);
            }
        }
        profile.apply(&mut c);
        network.apply(&mut c);
        #[cfg(target_os = "macos")]
        c.env("PATH", crate::platform::macos::child_path(exe)?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x08000000);
        }
        #[cfg(target_os = "macos")]
        crate::platform::macos::process::configure(&mut c);
        let creation=helpers.map(|helpers|helpers.starting.read().unwrap());
        if let Some(helpers)=helpers {helpers.admit()?;}
        let mut child = c.spawn()?;
        #[cfg(windows)]
        let job=match terminal::Job::new(child.id()){Ok(job)=>job,Err(error)=>{let _=child.kill();let _=child.wait();return Err(error);}};
        #[cfg(target_os = "macos")]
        let group = match crate::platform::macos::process::Group::new(child.id(), false) {
            Ok(group) => group,
            Err(error) => { let _ = child.kill(); let _ = child.wait(); return Err(error); }
        };
        let owner=Arc::new(RpcProcessOwner {
            #[cfg(windows)]
            job:Mutex::new(Some(job)),
            #[cfg(target_os="macos")]
            group,
            state:Mutex::new(RpcStopState::default()),
            stopped:std::sync::Condvar::new(),
        });
        let tracking=if let Some(helpers)=helpers {
            match helpers.register(owner.clone()) {
                Ok(registration)=>Some(registration),
                Err(error)=>{owner.stop();let _=child.kill();let _=child.wait();return Err(error);}
            }
        } else {None};
        drop(creation);
        let input = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let framing = if provider == "copilot" {
            "headers"
        } else if provider == "claude" {
            "claude"
        } else {
            "lines"
        };
        let f = framing.to_string();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).ok().unwrap_or(0) == 0 {
                    break;
                }
                if f == "headers" {
                    let Some(length) = line
                        .trim()
                        .strip_prefix("Content-Length:")
                        .and_then(|s| s.trim().parse::<usize>().ok())
                    else {
                        continue;
                    };
                    if length > 4 * 1024 * 1024 {
                        break;
                    }
                    let mut empty = String::new();
                    if reader.read_line(&mut empty).is_err() {
                        break;
                    }
                    let mut body = vec![0; length];
                    if reader.read_exact(&mut body).is_err() {
                        break;
                    }
                    if let Ok(v) = serde_json::from_slice::<Value>(&body) {
                        let _ = tx.send(v);
                    }
                } else if let Ok(mut v) = serde_json::from_str::<Value>(&line) {
                    if f == "claude" {
                        if v["type"] != "control_response" {
                            continue;
                        }
                        v = json!({"id":v["response"]["request_id"].as_str().and_then(|s|s.parse::<u64>().ok()),"result":v["response"]["response"],"error":if v["response"]["subtype"]=="success"{Value::Null}else{json!(true)}});
                    }
                    let _ = tx.send(v);
                }
            }
        });
        Ok(Self {
            child,
            owner,
            tracking,
            input,
            rx,
            next: 0,
            framing: framing.into(),
        })
    }
    pub(crate) fn send(&mut self, v: Value) -> Result<()> {
        let body = serde_json::to_string(&v)?;
        if self.framing == "headers" {
            write!(self.input, "Content-Length: {}\r\n\r\n{}", body.len(), body)?
        } else {
            writeln!(self.input, "{body}")?
        }
        self.input.flush()?;
        Ok(())
    }
    pub(crate) fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next += 1;
        let id = self.next;
        let thread = params["threadId"].as_str().map(str::to_owned);
        let msg = if self.framing == "claude" {
            let mut request = params;
            request["subtype"] = json!(method);
            json!({"type":"control_request","request_id":id.to_string(),"request":request})
        } else {
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        };
        self.send(msg)?;
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            let v = self
                .rx
                .recv_timeout(remaining)
                .context("CLI yanıtı alınamadı; girişini ve sürümünü kontrol et")?;
            if v["id"] == id {
                if !v["error"].is_null() {
                    return Err(provider_response_error(method, thread.as_deref(), &v["error"]));
                }
                return Ok(v["result"].clone());
            }
        }
    }
}
// Discard provider text at the protocol boundary. Only these exact, request-bound
// Codex replies carry information for a deletion retry. Neither variant stores an ID.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ThreadLookupError { NotLoaded, NotFound }
impl std::fmt::Display for ThreadLookupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sağlayıcı konuşmayı döndürmedi")
    }
}
impl std::error::Error for ThreadLookupError {}
pub(crate) fn provider_response_error(method: &str, thread: Option<&str>, error: &Value) -> anyhow::Error {
    if error["code"].as_i64() == Some(-32600) {
        if let (Some(id), Some(message)) = (thread, error["message"].as_str()) {
            if method == "thread/read" && message.strip_prefix("thread not loaded: ") == Some(id) {
                return ThreadLookupError::NotLoaded.into();
            }
            if method == "thread/goal/get" && message.strip_prefix("thread not found: ") == Some(id) {
                return ThreadLookupError::NotFound.into();
            }
        }
    }
    anyhow::anyhow!("Sağlayıcı model listesini döndürmedi")
}
fn fetch_catalog(
    core: &Core, provider: &str, exe: &Path, directory: &Path, profile: &Profile,
) -> Result<Vec<Value>> {
    usage::require_account(core, provider, profile)?;
    if provider == "gemini" {
        // Stable CLI routing aliases, not a claim of account entitlements.
        return Ok([("auto","Auto"),("pro","Pro"),("flash","Flash"),("flash-lite","Flash Lite")]
            .into_iter().map(|(id,name)| json!({"id":id,"name":name,"efforts":[],"defaultEffort":null})).collect());
    }
    let mut rpc = Rpc::new(provider, exe, directory, profile)?;
    let models = match provider {
        "codex" => {
            rpc.request("initialize",json!({"clientInfo":{"name":"workflow","version":"0.1.0"},"capabilities":{"experimentalApi":false}}))?;
            rpc.send(json!({"method":"initialized"}))?;
            let r = rpc.request("model/list", json!({"limit":100,"includeHidden":false}))?;
            r["data"].as_array().into_iter().flatten().filter_map(normalized_codex_model).collect::<Vec<_>>()
        }
        "claude" => {
            let r = rpc.request("initialize", json!({}))?;
            r["models"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(normalized_claude_model)
                .collect()
        }
        _ => {
            rpc.request(
                "connect",
                json!({"clientInfo":{"editorName":"Workflow","editorVersion":"0.1.0"}}),
            )?;
            let r = rpc.request("models.list", json!({}))?;
            r["models"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(normalized_copilot_model)
                .collect()
        }
    };
    Ok(models)
}

fn valid_model_id(model: &str) -> bool {
    !model.is_empty() && model.len() <= 120
        && model.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-[]".contains(c))
}

// Both new and existing sessions use the same CLI, cache and account checks.
// Only an existing session gets a pending live-model selection.
fn load_catalog(
    core: &Core,
    scope: &Value,
    refresh: bool,
    resolve_profile: impl Fn() -> Result<Profile>,
) -> Result<(String, Vec<Value>)> {
    let provider = string(scope, "provider")?;
    let directory = Path::new(string(scope, "directory")?);
    let current = || -> Result<_> {
        let profile = resolve_profile()?;
        let (exe, key) = catalog_context(core, scope, &profile)?;
        Ok((profile, exe, key))
    };
    // A first read may create defaults or refresh account files. Retry once
    // without following a switch to a different project, provider or account.
    for attempt in 0..2 {
        let (profile, exe, context) = current()?;
        let result = core.model_catalog.load(&context, attempt > 0 || refresh, || {
            let models = fetch_catalog(core, provider, &exe, directory, &profile)?;
            if current()?.2 != context {
                return Err(ContextChanged.into());
            }
            Ok(models)
        });
        let models = match result {
            Err(error) if error.is::<ContextChanged>() => continue,
            other => other?,
        };
        if current()?.2 == context {
            return Ok((context, models));
        }
        core.model_catalog.invalidate(&context);
    }
    Err(ContextChanged.into())
}

fn project_models(core: &Core, project: &Value, args: &Value, refresh: bool) -> Result<Vec<Value>> {
    // Resolve the path from Workflow's project, never from a client-supplied directory.
    let scope = json!({"provider": args["provider"], "accountId": args["accountId"], "directory": project["directory"]});
    let (_, mut models) = load_catalog(core, &scope, refresh, || {
        crate::validate_session_inputs(core, project, args)
    })?;
    models.retain(|m| m["id"].as_str().is_some_and(valid_model_id));
    Ok(models)
}

fn validate_effort(model: &Value, value: &Value) -> Result<()> {
    if value.is_null() { return Ok(()); }
    let valid = value.as_str().is_some_and(|level| {
        ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].contains(&level)
            && (model["defaultEffort"] == level || model["efforts"].as_array().is_some_and(|options| {
                options.iter().any(|option| option["reasoningEffort"] == level)
            }))
    });
    if !valid { bail!("Düşünme seviyesi geçersiz"); }
    Ok(())
}

pub(crate) fn validate_initial_model(core: &Core, project: &Value, args: &Value) -> Result<()> {
    let provider = string(args, "provider")?;
    if !args["approvalMode"].is_null()
        && !args["approvalMode"].as_str().is_some_and(|mode| crate::chat::valid_approval(provider, mode)) {
        bail!("Onay seviyesi geçersiz.");
    }
    if args["model"].is_null() {
        if !args["effort"].is_null() { bail!("Düşünme seviyesi geçersiz"); }
        return Ok(());
    }
    let model = string(args, "model")?;
    if !valid_model_id(model) {
        bail!("Model kimliği geçersiz");
    }
    let models = project_models(core, project, args, false)?;
    let selected = models.iter().find(|m| m["id"] == model).context("Model bu hesapta listelenmedi")?;
    validate_effort(selected, &args["effort"])
}

pub fn dispatch(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    if action == "for_project" {
        let project = core.project(string(args, "projectId")?)?;
        return Ok(json!(project_models(core, &project, args, args["refresh"] == true)?));
    }
    let sid = string(args, "id")?;
    let s = core.session(sid)?;
    let provider = string(&s, "provider")?;
    if action == "list" {
        let key = format!("models:{sid}");
        let result = load_catalog(core, &s, args["refresh"] == true, || {
            let current = core.session(sid)?;
            if ["provider", "accountId", "directory"].iter().any(|key| current[key] != s[key]) {
                bail!("Model listesi değişti; listeyi yeniden aç.");
            }
            Profile::get(core, provider, &s["accountId"])
        });
        let (context, models) = result.inspect_err(|_| {
            core.pending.lock().unwrap().remove(&key);
        })?;
        core.pending.lock().unwrap().insert(key, json!({"context":context,"models":models}));
        return Ok(json!(models));
    }
    if action == "apply" {
        let model = string(args, "model")?;
        if !valid_model_id(model) {
            bail!("Model kimliği geçersiz")
        };
        let cached = core
            .pending
            .lock()
            .unwrap()
            .get(&format!("models:{sid}"))
            .cloned()
            .context("Önce model listesini aç")?;
        let profile = Profile::get(core, provider, &s["accountId"])?;
        if cached["context"].as_str() != Some(catalog_context(core, &s, &profile)?.1.as_str()) {
            bail!("Model listesi değişti; listeyi yeniden aç.");
        }
        let model_info = cached["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == model)
            .context("Model bu hesapta listelenmedi")?;
        let effort = args["effort"].as_str();
        validate_effort(model_info, &args["effort"])?;
        let live = core
            .terms
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .filter(|t| !t.exited.load(std::sync::atomic::Ordering::SeqCst));
        if provider == "gemini" {
            // Interactive /model opens a picker in some versions. Never type into a live draft.
            if s["login"] == true || s["archived"] == true { bail!("Sohbet bu oturumda kullanılamıyor."); }
            return core.update_session(sid, json!({"model":model,"effort":null}));
        }
        if args["surface"] == "chat" {
            if provider != "codex" || s["login"] == true || s["archived"] == true {
                bail!("Sohbet bu oturumda kullanılamıyor.");
            }
            if live.is_some() {
                terminal::apply_chat_model(core, args, model, effort)?;
            } else if !args["runId"].is_null() {
                bail!("Terminal değişti; ajan hazır olunca yeniden seç");
            }
            return core.update_session(sid, json!({"model":model,"effort":effort}));
        }
        if let Some(live) = live {
            if args["runId"] != live.run_id
                || args["seq"].as_u64() != Some(*live.seq.lock().unwrap())
            {
                bail!("Terminal değişti; ajan hazır olunca yeniden seç")
            };
            let command = if provider == "codex" {
                if let Some(effort) = effort {
                    format!("/model {model} --reasoning={effort}\r")
                } else {
                    format!("/model {model}\r")
                }
            } else if provider == "copilot" {
                format!("/model --session {model}\r")
            } else {
                format!("/model {model}\r")
            };
            live.write(command.as_bytes())?;
        }
        return core.update_session(sid, json!({"model":model,"effort":args["effort"]}));
    }
    bail!("Model işlemi geçersiz")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn configuration_context_ignores_identical_rewrites_but_detects_same_size_edits() {
        let directory = std::env::temp_dir().join(format!("workflow-model-context-{}",id()));
        std::fs::create_dir(&directory).unwrap();
        let file=directory.join("settings.json");
        assert!(configuration_stamp(&file).unwrap().is_null());
        std::fs::write(&file,b"{\"model\":\"a\"}").unwrap();
        let original=configuration_stamp(&file).unwrap();
        crate::core::atomic(&file,b"{\"model\":\"a\"}").unwrap();
        assert_eq!(configuration_stamp(&file).unwrap(),original);
        let modified=std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file,b"{\"model\":\"b\"}").unwrap();
        let opened=std::fs::OpenOptions::new().write(true).open(&file).unwrap();
        opened.set_times(std::fs::FileTimes::new().set_modified(modified)).unwrap();
        drop(opened);
        assert_ne!(configuration_stamp(&file).unwrap(),original);
        std::fs::remove_file(file).unwrap();std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn unreadable_and_oversized_configuration_is_never_accepted_as_missing() {
        let directory = std::env::temp_dir().join(format!("workflow-model-limit-{}",id()));
        std::fs::create_dir(&directory).unwrap();
        assert!(configuration_stamp(&directory).is_err());
        let file=directory.join("settings.json");
        std::fs::write(&file,vec![b' ';1024*1024+1]).unwrap();
        let error=configuration_stamp(&file).unwrap_err().to_string();
        assert!(!error.contains(directory.to_str().unwrap()));
        std::fs::remove_file(file).unwrap();std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn catalogs_reuse_success_but_refresh_and_context_changes_fetch_again() {
        let cache = CatalogCache::default();
        let calls = AtomicUsize::new(0);
        let fetch = || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(vec![json!({"id":"sample-model"})])
        };
        cache.load("account-a/project-a", false, fetch).unwrap();
        cache.load("account-a/project-a", false, fetch).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cache.load("account-a/project-a", true, fetch).unwrap();
        cache.load("account-b/project-a", false, fetch).unwrap();
        cache.load("account-a/project-b", false, fetch).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        let slot = cache.0.lock().unwrap()["account-a/project-a"].clone();
        slot.lock().unwrap().loaded = Some(Instant::now() - CATALOG_TTL);
        cache.load("account-a/project-a", false, fetch).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        assert!(cache
            .load("account-a/project-a", true, || bail!("unavailable"))
            .is_err());
        cache.load("account-a/project-a", false, fetch).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 6);
    }
    #[test]
    fn a_catalog_rejected_during_context_change_never_enters_the_old_slot() {
        let cache=CatalogCache::default();let calls=AtomicUsize::new(0);
        let unstable=cache.load("context-a",false,|| {calls.fetch_add(1,Ordering::SeqCst);Err(ContextChanged.into())});
        assert!(unstable.is_err());
        cache.load("context-b",false,||Ok(vec![json!({"id":"model-b"})])).unwrap();
        let returned=cache.load("context-a",false,|| {calls.fetch_add(1,Ordering::SeqCst);Ok(vec![json!({"id":"model-a"})])}).unwrap();
        assert_eq!(returned[0]["id"],"model-a");assert_eq!(calls.load(Ordering::SeqCst),2);
    }

    #[test]
    fn concurrent_catalogs_coalesce_without_locking_another_context() {
        let cache = Arc::new(CatalogCache::default());
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let first_cache = cache.clone();
        let first = std::thread::spawn(move || {
            first_cache
                .load("first", false, || {
                    started_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(vec![json!({"id":"first-model"})])
                })
                .unwrap()
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let second_cache = cache.clone();
        let coalesced = std::thread::spawn(move || {
            second_cache
                .load("first", false, || panic!("duplicate CLI request"))
                .unwrap()
        });
        cache
            .load("independent", false, || {
                Ok(vec![json!({"id":"independent-model"})])
            })
            .unwrap();
        release_tx.send(()).unwrap();
        assert_eq!(first.join().unwrap(), coalesced.join().unwrap());
    }

    #[test]
    fn effort_metadata_accepts_reported_shapes_without_inventing_capabilities() {
        let legacy = normalized_codex_model(&json!({"model":"sample","supported_reasoning_efforts":[{"effort":"high"},"medium",{"reasoningEffort":"unknown"}],"default_reasoning_effort":"high"})).unwrap();
        assert_eq!(
            legacy["efforts"],
            json!([{"reasoningEffort":"high"},{"reasoningEffort":"medium"}])
        );
        let claude = normalized_claude_model(&json!({"value":"sample","supportsEffort":true,"supportedEffortLevels":["low","high","xhigh","max","invalid"]})).unwrap();
        assert_eq!(claude["efforts"].as_array().unwrap().len(), 4);
        for model in [
            json!({"value":"sample"}),
            json!({"value":"sample","supportsEffort":false,"supportedEffortLevels":["high"]}),
        ] {
            assert!(normalized_claude_model(&model).unwrap()["efforts"]
                .as_array()
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn copilot_efforts_follow_reported_capabilities_and_model_policy() {
        let model = normalized_copilot_model(&json!({"id":"sample-model","supportedReasoningEfforts":["low","medium","high","invalid"],"defaultReasoningEffort":"medium"})).unwrap();
        assert_eq!(model["efforts"].as_array().unwrap().len(), 3);
        assert_eq!(model["defaultEffort"], "medium");
        let legacy = normalized_copilot_model(&json!({"id":"sample-model","capabilities":{"supports":{"reasoning_effort":["high","max"]}},"defaultReasoningEffort":"low"})).unwrap();
        assert_eq!(legacy["efforts"].as_array().unwrap().len(), 2);
        assert!(legacy["defaultEffort"].is_null());
        assert!(normalized_copilot_model(
            &json!({"id":"sample-model","policy":{"state":"disabled"}})
        )
        .is_none());
        assert!(normalized_copilot_model(&json!({"id":"sample-model","hidden":true})).is_none());
        assert!(
            normalized_copilot_model(&json!({"id":"sample-model"})).unwrap()["efforts"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
}
