use super::*;
use crate::core::{atomic_json, id};
use std::path::PathBuf;

struct TestFolder(PathBuf);
impl TestFolder {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("workflow-backups-{}", id()));
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("objects")).unwrap();
        Self(p)
    }
    fn store(&self, bytes: &[u8]) -> String {
        let key = hash(bytes);
        fs::write(self.0.join("objects").join(&key), bytes).unwrap();
        key
    }
    fn baseline(&self, bucket: &str, value: &Value) -> PathBuf {
        let path = self.0.join(bucket).join(id()).join("baseline.json");
        atomic_json(&path, value).unwrap();
        path
    }
    fn scan(&self) -> Result<Plan> {
        inventory(&self.0, References::default(), || Ok(()))
    }
}
impl Drop for TestFolder {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn daily_clock_is_local_validated_and_survives_restart() {
    let day = NaiveDate::from_ymd_opt(2026, 1, 2).unwrap();
    let mut db = json!({"preferences":{}});
    let ready = |db: &Value, t: &str| due(db, day, clock(t).unwrap());
    assert!(!ready(&db, "20:59"));
    assert!(ready(&db, "21:00") && ready(&db, "23:59"));
    db["preferences"] = json!({"autoBackupCleanup":false,"backupCleanupTime":"00:00"});
    assert!(!ready(&db, "23:59"));
    db["preferences"] = json!({"autoBackupCleanup":true,"backupCleanupTime":"07:33"});
    assert!(!ready(&db, "07:32") && ready(&db, "07:33"));
    db["dataManagement"]["backupCleanup"]["lastAutoDay"] = json!(day);
    let reopened: Value = serde_json::from_str(&db.to_string()).unwrap();
    assert!(!ready(&reopened, "23:59"));
    assert!(due(
        &reopened,
        day.succ_opt().unwrap(),
        clock("07:33").unwrap()
    ));
    assert!(!due(
        &reopened,
        day.pred_opt().unwrap(),
        clock("23:59").unwrap()
    ));
    for t in ["7:00", "24:00", "1:234", "11:60", "17:00:00", "12: 1", ""] {
        let p = json!({"backupCleanupTime":t});
        assert!(validate_preferences(&p).is_err());
        assert!(!ready(&json!({"preferences":p}), "23:59"));
    }
    assert!(validate_preferences(&json!({"autoBackupCleanup":1})).is_err());
}

#[test]
fn archived_and_reset_slots_and_undo_journals_keep_shared_content() {
    let root = TestFolder::new();
    let key = root.store(b"first");
    let shared = root.store(b"shared");
    let original = root.store(b"before");
    let result = root.store(b"after");
    let deleted = root.store(b"unused");
    root.baseline("workspaces", &json!({"a":key,"b":shared}));
    root.baseline("archive", &json!({"b":shared}));
    atomic_json(
        &root.0.join("undo").join(format!("{}.json", id())),
        &json!({"before":original,"after":null}),
    )
    .unwrap();
    atomic_json(
        &root.0.join("transfers").join(format!("{}.json", id())),
        &json!({"sessionId":id(),"state":"reverting","steps":[{"before":null,"after":result}]}),
    )
    .unwrap();
    let plan = root.scan().unwrap();
    assert_eq!(plan.candidates.len(), 1);
    assert_eq!(plan.candidates[0].name, deleted);
    let state = State::default();
    sweep(&root.0, &state, state.begin().unwrap(), &plan).unwrap();
    assert_eq!(root.scan().unwrap().candidates.len(), 0);
    assert_eq!(fs::read_dir(root.0.join("objects")).unwrap().count(), 4);
}

#[test]
fn malformed_missing_and_unverified_objects_prevent_sweep() {
    let root = TestFolder::new();
    let key = root.store(b"keep");
    let file = root.baseline("archive", &json!({"a":"bad"}));
    assert!(root.scan().is_err());
    fs::write(&file, b"{").unwrap();
    assert!(root.scan().is_err());
    fs::remove_file(file).unwrap();
    let mut refs = References::default();
    refs.sessions(&json!({"sessions":[{"id":id()}]})).unwrap();
    assert!(refs.load(&root.0, || Ok(())).is_err());
    fs::write(root.0.join("objects").join(&key), b"different").unwrap();
    assert!(root.scan().is_err());
    assert!(root.0.join("objects").join(key).exists());
}

#[test]
fn foreground_writes_and_replaced_files_cancel_cleanup() {
    let root = TestFolder::new();
    let key = root.store(b"temp");
    let path = root.0.join("objects").join(&key);
    let state = State::default();
    let before = state.begin().unwrap();
    let plan = root.scan().unwrap();
    {
        let _writer = state.writing();
        assert!(state.begin().is_err());
    }
    assert!(sweep(&root.0, &state, before, &plan).is_err());
    assert!(path.exists());
    fs::write(&path, b"changed bytes").unwrap();
    assert!(sweep(&root.0, &state, state.begin().unwrap(), &plan).is_err());
    assert_eq!(fs::read(path).unwrap(), b"changed bytes");
    state.shutdown();
    assert!(state.begin().is_err());
}

#[test]
fn session_indexes_only_mark_physical_objects_and_incomplete_transfers_survive() {
    let root = TestFolder::new();
    let one = root.store(b"one");
    let two = root.store(b"two");
    let idle = root.store(b"idle");
    let index = root.baseline(
        "workspaces",
        &json!({"first":one,"another":hash(b"external")}),
    );
    let mut refs = References::default();
    refs.unused.extend([one, two.clone(), idle.clone()]);
    let step = json!({"before":two,"after":null});
    let mut record = json!({"sessionId":id(),"state":"prepared","steps":[step]});
    refs.journal(&record, true).unwrap();
    refs.load(&root.0, || Ok(())).unwrap();
    assert_eq!(refs.unused, HashSet::from([idle]));
    record["state"] = json!("unknown");
    assert!(refs.journal(&record, true).is_err());
    assert!(index.exists());
    assert!(refs
        .sessions(&json!({"sessions":[],"dataManagement":{"pendingCleanup":{}}}))
        .is_err());
}

#[test]
fn linked_object_directory_cannot_redirect_sweep() {
    let root = TestFolder::new();
    let other = TestFolder::new();
    let key = other.store(b"outside");
    let link = root.0.join("objects");
    fs::remove_dir(&link).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&link)
        .arg(other.0.join("objects"))
        .output()
        .unwrap()
        .status
        .success());
    #[cfg(unix)]
    std::os::unix::fs::symlink(other.0.join("objects"), &link).unwrap();
    assert!(root.scan().is_err());
    assert!(other.0.join("objects").join(key).is_file());
    #[cfg(windows)]
    fs::remove_dir(link).unwrap();
    #[cfg(unix)]
    fs::remove_file(link).unwrap();
}
