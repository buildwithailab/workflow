//! Collect content-addressed rollback objects, never workspace or project files.
//! No reference counter to repair after a crash. Both physical slot trees and
//! undo journals are authoritative, including slots kept by a reversible reset.
use crate::core::{filesystem_identity, hash, is_link, now, safe_path, string, Core};
use anyhow::{ensure, Context, Result};
use chrono::{Local, NaiveDate, NaiveTime};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, SystemTime},
};

const CHANGED: &str = "Yedekler değişti. Yeniden dene.";
const INVALID: &str = "Yedek kayıtları doğrulanamadı. Temizlik durduruldu.";
const BUSY: &str = "Yedek işlemi sürüyor. Biraz sonra yeniden dene.";
const DEFAULT_TIME: &str = "21:00";

#[derive(Default)]
struct Gate {
    writers: usize,
    generation: u64,
    closed: bool,
}
#[derive(Default)]
pub(crate) struct State {
    gate: Mutex<Gate>,
    job: Mutex<()>,
}
pub(crate) struct Writer<'a>(&'a State);
impl Drop for Writer<'_> {
    fn drop(&mut self) {
        self.0.gate.lock().unwrap().writers -= 1;
    }
}
impl State {
    // Writers never wait for a scan. Enter before storing even the first object,
    // including when a new session reuses a previously unreferenced digest.
    pub(crate) fn writing(&self) -> Writer<'_> {
        let mut gate = self.gate.lock().unwrap();
        gate.generation += 1;
        gate.writers += 1;
        Writer(self)
    }
    pub(crate) fn shutdown(&self) {
        self.gate.lock().unwrap().closed = true;
    }
    fn begin(&self) -> Result<u64> {
        let gate = self.gate.lock().unwrap();
        ensure!(!gate.closed && gate.writers == 0, BUSY);
        Ok(gate.generation)
    }
    fn check(&self, generation: u64) -> Result<MutexGuard<'_, Gate>> {
        let gate = self.gate.lock().unwrap();
        ensure!(
            !gate.closed && gate.generation == generation && gate.writers == 0,
            CHANGED
        );
        Ok(gate)
    }
}

fn clock(value: &str) -> Option<NaiveTime> {
    if value.len() != 5
        || value.as_bytes()[2] != b':'
        || !value
            .bytes()
            .enumerate()
            .all(|(i, b)| i == 2 || b.is_ascii_digit())
    {
        return None;
    }
    NaiveTime::parse_from_str(value, "%H:%M").ok()
}
pub(crate) fn validate_preferences(args: &Value) -> Result<()> {
    ensure!(
        args.get("autoBackupCleanup").is_none_or(Value::is_boolean)
            && args
                .get("backupCleanupTime")
                .is_none_or(|v| v.as_str().and_then(clock).is_some()),
        "Yedek temizleme ayarı geçersiz."
    );
    Ok(())
}
fn due(db: &Value, day: NaiveDate, time: NaiveTime) -> bool {
    let p = &db["preferences"];
    if validate_preferences(p).is_err() || p["autoBackupCleanup"] == false {
        return false;
    }
    let Some(at) = clock(p["backupCleanupTime"].as_str().unwrap_or(DEFAULT_TIME)) else {
        return false;
    };
    let last = &db["dataManagement"]["backupCleanup"]["lastAutoDay"];
    time >= at
        && (last.is_null()
            || last
                .as_str()
                .and_then(|s| s.parse::<NaiveDate>().ok())
                .is_some_and(|date| date < day))
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s)
}
fn entries(path: &Path) -> Result<impl Iterator<Item = std::io::Result<fs::DirEntry>>> {
    let dir = match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_dir() && !is_link(&meta), INVALID);
            Some(fs::read_dir(path)?)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    Ok(dir.into_iter().flatten())
}
fn metadata(path: &Path) -> Result<fs::Metadata> {
    let m = fs::symlink_metadata(path)?;
    ensure!(!is_link(&m) && m.is_file(), INVALID);
    Ok(m)
}

#[derive(Default)]
struct References {
    live: HashSet<String>,
    required: HashSet<String>,
    // Start with physical objects only. A comparison-only index can have
    // 100k entries and no physical backups at all.
    unused: HashSet<String>,
}
impl References {
    fn sessions(&mut self, db: &Value) -> Result<()> {
        ensure!(!db["dataManagement"]["pendingCleanup"].is_object(), BUSY);
        for s in db["sessions"].as_array().context(INVALID)? {
            let id = string(s, "id")?;
            ensure!(uuid(id) && self.live.insert(id.into()), INVALID);
            ensure!(s["workspaceCleanupPending"] != true, BUSY);
            if s["rollbackBackup"] != false && s["login"] != true {
                self.required.insert(id.into());
            }
        }
        Ok(())
    }
    fn mark(&mut self, key: &Value) -> Result<()> {
        if !key.is_null() {
            let name = key.as_str().context(INVALID)?;
            ensure!(digest(name), INVALID);
            self.unused.remove(name);
        }
        Ok(())
    }
    fn journal(&mut self, v: &Value, transfer: bool) -> Result<()> {
        ensure!(v.is_object(), INVALID);
        let live = match v.get("sessionId") {
            None => true, // Keep legacy undo entries without a session binding.
            Some(id) => {
                let id = id.as_str().context(INVALID)?;
                ensure!(uuid(id), INVALID);
                self.live.contains(id)
            }
        };
        let mut step = |item: &Value| -> Result<()> {
            self.mark(item.get("before").context(INVALID)?)?;
            self.mark(item.get("after").context(INVALID)?)
        };
        if transfer {
            match string(v, "state")? {
                "undone" | "rolled_back" => return Ok(()),
                "applied" if !live => return Ok(()),
                "prepared" | "reverting" | "applied" => {}
                _ => anyhow::bail!(INVALID),
            }
            for item in v["steps"].as_array().context(INVALID)? {
                step(item)?;
            }
        } else if live {
            step(v)?;
        }
        Ok(())
    }
    fn load(&mut self, data: &Path, check: impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            entries(&safe_path(data, "archive-transactions")?)?
                .next()
                .is_none(),
            BUSY
        );
        for bucket in ["workspaces", "archive"] {
            for entry in entries(&safe_path(data, bucket)?)? {
                check()?;
                let entry = entry?;
                let id = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!(INVALID))?;
                if id == ".DS_Store" && entry.file_type()?.is_file() {
                    continue;
                }
                let slot = entry.path();
                let meta = fs::symlink_metadata(&slot)?;
                ensure!(uuid(&id) && meta.is_dir() && !is_link(&meta), INVALID);
                self.live.insert(id.clone());
                // Comparison-only indexes have no rollback blobs. Preserve any
                // matching shared blobs too, since MCP can consult their content.
                for index in ["baseline.json", "comparison.json"] {
                    let file = slot.join(index);
                    if matches!(fs::symlink_metadata(&file), Err(e) if e.kind()==std::io::ErrorKind::NotFound)
                    {
                        continue;
                    }
                    let map: HashMap<String, String> = serde_json::from_slice(&read_index(&file)?)?;
                    for name in map.into_values() {
                        ensure!(digest(&name), INVALID);
                        self.unused.remove(&name);
                    }
                    if index == "baseline.json" {
                        self.required.remove(&id);
                    }
                }
            }
        }
        ensure!(self.required.is_empty(), INVALID);
        for bucket in ["undo", "transfers"] {
            for entry in entries(&safe_path(data, bucket)?)? {
                check()?;
                let path = entry?.path();
                if path.file_name().is_some_and(|s| s == ".DS_Store") && metadata(&path).is_ok() {
                    continue;
                }
                ensure!(
                    path.extension().is_some_and(|s| s == "json")
                        && path.file_stem().and_then(|s| s.to_str()).is_some_and(uuid),
                    INVALID
                );
                self.journal(
                    &serde_json::from_slice(&read_index(&path)?)?,
                    bucket == "transfers",
                )?;
            }
        }
        Ok(())
    }
}

fn read_index(path: &Path) -> Result<Vec<u8>> {
    const LIMIT: u64 = 64 * 1024 * 1024;
    let len = metadata(path)?.len();
    ensure!(len <= LIMIT, INVALID);
    let mut buf = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut buf)?;
    ensure!(buf.len() as u64 == len, INVALID);
    Ok(buf)
}

#[derive(PartialEq, Eq)]
struct Candidate {
    name: String,
    len: u64,
    changed: SystemTime,
    identity: (u64, u128),
}
#[derive(Default)]
struct Plan {
    candidates: Vec<Candidate>,
    bytes: u64,
    total: u64,
    revision: String,
}

// Only count actual managed copies. Do not follow links, inspect source projects
// or walk large workspaces during the daily job.
fn storage(dir: &Path, budget: &mut usize, depth: usize) -> Result<u64> {
    ensure!(depth < 128, INVALID);
    let mut bytes = 0u64;
    for entry in entries(dir)? {
        *budget = budget.checked_sub(1).context(INVALID)?;
        let p = entry?.path();
        let meta = fs::symlink_metadata(&p)?;
        if is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            bytes += storage(&p, budget, depth + 1)?;
        } else if meta.is_file() {
            bytes += meta.len();
        }
    }
    Ok(bytes)
}
fn candidate(path: &Path, name: String) -> Result<Candidate> {
    let meta = metadata(path)?;
    let (identity, _) = filesystem_identity(path).context(INVALID)?;
    Ok(Candidate {
        name,
        len: meta.len(),
        changed: meta.modified()?,
        identity,
    })
}

fn inventory(
    data: &Path,
    mut refs: References,
    check: impl Fn() -> Result<()> + Copy,
) -> Result<Plan> {
    let mut plan = Plan::default();
    let root = safe_path(data, "objects")?;
    let mut buffer = vec![0u8; 128 * 1024];
    for (i, entry) in entries(&root)?.enumerate() {
        if i % 128 == 0 {
            check()?;
            thread::sleep(Duration::from_millis(1));
        }
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !digest(&name) {
            continue;
        }
        plan.total += metadata(&entry.path())?.len();
        refs.unused.insert(name);
    }
    if !refs.unused.is_empty() {
        refs.load(data, check)?;
    }
    for (i, name) in refs.unused.into_iter().enumerate() {
        if i % 128 == 0 {
            check()?;
            thread::sleep(Duration::from_millis(1));
        }
        let path = root.join(&name);
        // Unrecognized files are never deleted, even if their names look like
        // object IDs. Verify by streaming, not by loading project files in RAM.
        let c = candidate(&path, name)?;
        let mut file = fs::File::open(&path)?;
        let mut sha = Sha256::new();
        let mut bytes = 0;
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            sha.update(&buffer[..n]);
            bytes += n as u64;
            if bytes % (8 * 1024 * 1024) == 0 {
                check()?;
                thread::sleep(Duration::from_millis(1));
            }
        }
        ensure!(
            bytes == c.len && format!("{:x}", sha.finalize()) == c.name,
            INVALID
        );
        plan.bytes += c.len;
        plan.candidates.push(c);
    }
    plan.candidates.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    let mut sha = Sha256::new();
    for c in &plan.candidates {
        sha.update(c.name.as_bytes());
    }
    plan.revision = format!("{:x}", sha.finalize());
    check()?;
    Ok(plan)
}

fn sweep(data: &Path, state: &State, generation: u64, plan: &Plan) -> Result<()> {
    for (i, c) in plan.candidates.iter().enumerate() {
        if i % 64 == 0 {
            thread::sleep(Duration::from_millis(2));
        }
        let path = safe_path(data, &format!("objects/{}", c.name))?;
        ensure!(candidate(&path, c.name.clone())? == *c, CHANGED);
        // The only filesystem operation serialized with a writer is a single
        // unlink. A new snapshot or journal invalidates the rest of this scan.
        let _guard = state.check(generation)?;
        fs::remove_file(path)?;
    }
    Ok(())
}

fn run(core: &Core, generation: u64, preview: bool, expected: Option<&str>) -> Result<Value> {
    let state = &core.backup_cleanup;
    let data = &core.directory;
    let check = || state.check(generation).map(drop);
    check()?;
    ensure!(!is_link(&fs::symlink_metadata(data)?), INVALID);
    let objects = safe_path(data, "objects")?;
    let plan = if objects.try_exists()? {
        crate::workspace_cleanup::protect_backup_store(core, &objects)?;
        let mut refs = References::default();
        refs.sessions(&core.db.lock().unwrap())?;
        inventory(data, refs, check)?
    } else {
        Plan {
            revision: hash(b""),
            ..Plan::default()
        }
    };
    let mut report = json!({"bytes":plan.bytes,"count":plan.candidates.len(),"total":plan.total,"revision":plan.revision});
    if preview {
        for bucket in ["workspaces", "archive"] {
            report[bucket] = json!(storage(&safe_path(data, bucket)?, &mut 1_000_000, 0).ok());
        }
        check()?;
    } else {
        if let Some(expected) = expected {
            ensure!(expected == plan.revision, CHANGED);
        }
        if !plan.candidates.is_empty() {
            crate::workspace_cleanup::protect_backup_store(core, &objects)?;
            // Re-read all roots after the potentially slow object hash pass.
            // An externally repaired index may have brought a digest back.
            let mut current = References::default();
            current
                .unused
                .extend(plan.candidates.iter().map(|c| c.name.clone()));
            current.sessions(&core.db.lock().unwrap())?;
            current.load(data, check)?;
            ensure!(current.unused.len() == plan.candidates.len(), CHANGED);
            sweep(data, state, generation, &plan)?;
        }
    }
    Ok(report)
}

fn remember(core: &Core, day: Option<NaiveDate>, result: Option<&Value>) -> Result<()> {
    let mut db = core.db.lock().unwrap();
    let old = db.get("dataManagement").cloned();
    ensure!(
        old.as_ref().is_none_or(|v| v.is_object() || v.is_null()),
        INVALID
    );
    ensure!(
        db["dataManagement"]["backupCleanup"].is_null()
            || db["dataManagement"]["backupCleanup"].is_object(),
        INVALID
    );
    let status = &mut db["dataManagement"]["backupCleanup"];
    if let Some(date) = day {
        status["lastAutoDay"] = json!(date);
    }
    status["checkedAt"] = json!(now());
    status["failed"] = json!(result.is_none());
    status["bytes"] = json!(result.map(|r| &r["bytes"]));
    status["count"] = json!(result.map(|r| &r["count"]));
    if let Err(e) = core.save_workspace(&db) {
        if let Some(v) = old {
            db["dataManagement"] = v;
        } else {
            db.as_object_mut().unwrap().remove("dataManagement");
        }
        return Err(e);
    }
    Ok(())
}

pub(crate) fn manual(core: &Core, action: &str, args: &Value) -> Result<Value> {
    let state = &core.backup_cleanup;
    let _job = state.job.try_lock().map_err(|_| anyhow::anyhow!(BUSY))?;
    let generation = state.begin()?;
    let preview = action == "backup_preview";
    let expected = if preview {
        None
    } else {
        ensure!(
            action == "backup_clean" && args["confirmation"] == "CLEAN",
            "Temizlik onayı gerekli."
        );
        Some(string(args, "revision")?)
    };
    let result = run(core, generation, preview, expected);
    if !preview {
        if let Ok(report) = &result {
            remember(core, None, Some(report))?;
        }
    }
    result.map_err(|e| {
        if [BUSY, CHANGED].contains(&e.to_string().as_str()) {
            e
        } else {
            anyhow::anyhow!(INVALID)
        }
    })
}

fn scheduled(core: &Core, checked_day: &mut Option<NaiveDate>) {
    let state = &core.backup_cleanup;
    let Ok(_job) = state.job.try_lock() else {
        return;
    };
    let Ok(generation) = state.begin() else {
        return;
    };
    let local = Local::now();
    let day = local.date_naive();
    if checked_day.is_some_and(|last| last >= day)
        || !due(&core.db.lock().unwrap(), day, local.time())
    {
        return;
    }
    let result = run(core, generation, false, None);
    // Interrupted by a foreground operation: retry when idle, without blocking
    // it. A bad manifest instead records a failed daily check and stops here.
    if result.is_err() && state.check(generation).is_err() {
        return;
    }
    // If the local store cannot save the date, don't start a new full scan
    // every 20 seconds for the rest of this process's day.
    *checked_day = Some(day);
    let _ = remember(core, Some(day), result.as_ref().ok());
}
pub(crate) fn start(core: &Arc<Core>) -> Result<()> {
    let weak = Arc::downgrade(core);
    thread::Builder::new()
        .name("backup-cleanup".into())
        .spawn(move || {
            #[cfg(windows)]
            unsafe {
                use windows::Win32::System::Threading::{
                    GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
                };
                let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
            }
            #[cfg(target_os = "macos")]
            unsafe {
                // Darwin's per-thread background priority also limits disk I/O.
                let _ = libc::setpriority(libc::PRIO_DARWIN_THREAD, 0, libc::PRIO_DARWIN_BG);
            }
            let mut checked_day = None;
            loop {
                thread::sleep(Duration::from_secs(20));
                let Some(core) = weak.upgrade() else { break };
                if core.backup_cleanup.gate.lock().unwrap().closed {
                    break;
                }
                scheduled(&core, &mut checked_day);
            }
        })?;
    Ok(())
}

#[cfg(test)]
#[path = "../tests/unit/backup_cleanup.rs"]
mod tests;
