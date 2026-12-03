//! Private, indexed metadata. Large transcripts and attachments remain separate.
//! DELETE journals deliberately preserve atomic commits across the four stores.
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::Path,
    time::Duration,
};

const APPLICATION_ID: i64 = 0x57464d44;
const FILES: [(&str, &str); 4] = [
    ("main", "catalog.sqlite3"),
    ("projects", "projects.sqlite3"),
    ("sessions", "sessions.sqlite3"),
    ("verifications", "verifications.sqlite3"),
];
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Key {
    schema: &'static str,
    category: String,
    id: String,
}
#[derive(Clone, PartialEq, Eq)]
struct Stamp {
    digest: Vec<u8>,
    position: i64,
}
struct Record<'a> {
    value: &'a Value,
    stamp: Stamp,
}
#[derive(Default)]
struct Fingerprint(Sha256);
impl Write for Fingerprint {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn fingerprint(value: &Value) -> Result<Vec<u8>> {
    let mut out = Fingerprint::default();
    serde_json::to_writer(&mut out, value)?;
    Ok(out.0.finalize().to_vec())
}
fn validate(value: &Value) -> Result<()> {
    if !value.is_object()
        || ["projects", "sessions", "links", "jobs"]
            .iter()
            .any(|key| !value[key].is_array())
    {
        bail!("Çalışma alanı kayıtları geçersiz; dosyalar korundu.");
    }
    Ok(())
}
fn records(value: &Value) -> Result<BTreeMap<Key, Record<'_>>> {
    validate(value)?;
    let mut out = BTreeMap::new();
    let mut insert = |schema, category: &str, id: String, position, value| -> Result<()> {
        let key = Key {
            schema,
            category: category.into(),
            id,
        };
        if out
            .insert(
                key,
                Record {
                    value,
                    stamp: Stamp {
                        digest: fingerprint(value)?,
                        position,
                    },
                },
            )
            .is_some()
        {
            bail!("Yinelenen çalışma alanı kaydı; dosyalar korundu.");
        }
        Ok(())
    };
    for (name, field) in value.as_object().unwrap() {
        if ["projects", "sessions", "links", "jobs"].contains(&name.as_str()) {
            insert("main", "array", name.clone(), 0, &Value::Null)?;
            let schema = match name.as_str() {
                "projects" => "projects",
                "sessions" => "sessions",
                _ => "main",
            };
            for (index, item) in field.as_array().unwrap().iter().enumerate() {
                let id = if matches!(name.as_str(), "projects" | "sessions") {
                    item["id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .context("Çalışma alanı kimliği geçersiz; dosyalar korundu.")?
                        .to_owned()
                } else {
                    item["id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("#{index}"))
                };
                insert(schema, name, id, index as i64, item)?;
            }
        } else if name == "verifications" && field.is_object() {
            insert("main", "object", name.clone(), 0, &Value::Null)?;
            for (id, state) in field.as_object().unwrap() {
                insert("verifications", "verifications", id.clone(), 0, state)?;
            }
        } else {
            insert("main", "root", name.clone(), 0, field)?;
        }
    }
    Ok(out)
}

pub struct Store {
    connection: Connection,
    index: BTreeMap<Key, Stamp>,
    committed: bool,
}
impl Store {
    pub fn exists(directory: &Path) -> bool {
        directory.join("workspace-store/catalog.sqlite3").is_file()
    }
    pub fn open(directory: &Path) -> Result<Self> {
        let root = crate::core::safe_path(directory, "workspace-store")?;
        fs::create_dir_all(&root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        }
        let mut paths = Vec::new();
        for (_, name) in FILES {
            let path = crate::core::safe_path(&root, name)?;
            if fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink() || !m.is_file())
            {
                bail!("Metadata dosyası gerçek bir dosya olmalı.");
            }
            let nonempty = fs::metadata(&path).is_ok_and(|m| m.len() > 0);
            paths.push((path, nonempty));
        }
        if paths[0].1 && paths.iter().any(|(_, nonempty)| !nonempty) {
            let catalog =
                Connection::open_with_flags(&paths[0].0, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let table: bool = catalog.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata')",
                [],
                |row| row.get(0),
            )?;
            if table
                && catalog.query_row(
                    "SELECT EXISTS(SELECT 1 FROM metadata WHERE version=1)",
                    [],
                    |row| row.get::<_, bool>(0),
                )?
            {
                bail!("Metadata deposunun bir dosyası eksik; diğer kayıtlar korundu. Yedekten geri yükle.");
            }
        }
        let connection = Connection::open_with_flags(
            &paths[0].0,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        connection.busy_timeout(Duration::from_secs(5))?;
        for (index, (schema, _)) in FILES.iter().enumerate() {
            if index > 0 {
                connection.execute(
                    &format!("ATTACH DATABASE ?1 AS {schema}"),
                    [paths[index]
                        .0
                        .to_str()
                        .context("Metadata yolu okunamadı.")?],
                )?;
            }
            let application: i64 =
                connection.query_row(&format!("PRAGMA {schema}.application_id"), [], |row| {
                    row.get(0)
                })?;
            let version: i64 =
                connection.query_row(&format!("PRAGMA {schema}.user_version"), [], |row| {
                    row.get(0)
                })?;
            if (paths[index].1 && application != APPLICATION_ID) || version > 1 {
                bail!("Metadata biçimi bu sürümle açılamıyor; dosyalar korundu.");
            }
        }
        for (index, (schema, _)) in FILES.iter().enumerate() {
            connection.execute_batch(&format!("PRAGMA {schema}.journal_mode=DELETE;PRAGMA {schema}.synchronous=FULL;PRAGMA {schema}.application_id={APPLICATION_ID};PRAGMA {schema}.user_version=1;
                CREATE TABLE IF NOT EXISTS {schema}.records(category TEXT NOT NULL,id TEXT NOT NULL,ordinal INTEGER NOT NULL,data TEXT NOT NULL,digest BLOB NOT NULL,project_id TEXT,folder_id TEXT,archived INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(category,id));
                CREATE INDEX IF NOT EXISTS {schema}.records_project ON records(project_id,archived,folder_id,ordinal);"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&paths[index].0, fs::Permissions::from_mode(0o600))?;
            }
            #[cfg(not(unix))]
            let _ = index;
        }
        connection.execute_batch("CREATE TABLE IF NOT EXISTS main.metadata(version INTEGER PRIMARY KEY,revision INTEGER NOT NULL);")?;
        Ok(Self {
            connection,
            index: BTreeMap::new(),
            committed: false,
        })
    }
    pub fn load(&mut self) -> Result<Option<Value>> {
        let revision: Option<i64> = self
            .connection
            .query_row(
                "SELECT revision FROM main.metadata WHERE version=1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if revision.is_none() {
            return Ok(None);
        }
        let mut root = json!({});
        let mut loaded = Vec::new();
        let mut index = BTreeMap::new();
        for (schema, _) in FILES {
            let mut statement=self.connection.prepare(&format!("SELECT category,id,ordinal,data,digest FROM {schema}.records ORDER BY category,ordinal,id"))?;
            let rows = statement.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                ))
            })?;
            for row in rows {
                let (category, id, position, data, digest) = row?;
                if position < 0 || Sha256::digest(data.as_bytes()).as_slice() != digest {
                    bail!("Metadata doğrulanamadı; dosyalar korundu.");
                }
                let value: Value =
                    serde_json::from_str(&data).context("Metadata okunamadı; dosyalar korundu.")?;
                match category.as_str() {
                    "root" => root[&id] = value,
                    "array" => root[&id] = json!([]),
                    "object" => root[&id] = json!({}),
                    _ => loaded.push((category.clone(), id.clone(), value)),
                }
                index.insert(
                    Key {
                        schema,
                        category,
                        id,
                    },
                    Stamp { digest, position },
                );
            }
        }
        for (category, id, value) in loaded {
            if category == "verifications" {
                root[&category][&id] = value;
            } else {
                root[&category]
                    .as_array_mut()
                    .context("Metadata indeksi geçersiz; dosyalar korundu.")?
                    .push(value);
            }
        }
        validate(&root)?;
        self.index = index;
        self.committed = true;
        Ok(Some(root))
    }
    pub fn load_or_import(&mut self, directory: &Path) -> Result<Value> {
        if let Some(value) = self.load()? {
            return Ok(value);
        }
        let mut saved = None;
        for name in ["workspace.json", "workspace.previous"] {
            match fs::read(directory.join(name)) {
                Ok(bytes) => {
                    saved = Some(bytes);
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        let value = match saved {
            Some(bytes) => {
                serde_json::from_slice(&bytes).context("Çalışma alanı okunamadı; dosya korundu")?
            }
            None => {
                json!({"version":1,"projects":[],"sessions":[],"links":[],"jobs":[],"preferences":{},"providers":{}})
            }
        };
        self.save(&value)?;
        Ok(value)
    }
    pub fn save(&mut self, value: &Value) -> Result<usize> {
        let desired = records(value)?;
        let removed: Vec<_> = self
            .index
            .keys()
            .filter(|key| !desired.contains_key(*key))
            .cloned()
            .collect();
        let changed: Vec<_> = desired
            .iter()
            .filter(|(key, record)| self.index.get(*key) != Some(&record.stamp))
            .collect();
        if self.committed && removed.is_empty() && changed.is_empty() {
            return Ok(0);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for key in &removed {
            transaction.execute(
                &format!(
                    "DELETE FROM {}.records WHERE category=?1 AND id=?2",
                    key.schema
                ),
                params![key.category, key.id],
            )?;
        }
        for (key, record) in &changed {
            let data = serde_json::to_string(record.value)?;
            transaction.execute(&format!("INSERT INTO {}.records(category,id,ordinal,data,digest,project_id,folder_id,archived) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                ON CONFLICT(category,id) DO UPDATE SET ordinal=excluded.ordinal,data=excluded.data,digest=excluded.digest,project_id=excluded.project_id,folder_id=excluded.folder_id,archived=excluded.archived",key.schema),
                params![key.category,key.id,record.stamp.position,data,record.stamp.digest,record.value["projectId"].as_str(),record.value["folderId"].as_str(),record.value["archived"]==true])?;
        }
        transaction.execute("INSERT INTO main.metadata(version,revision) VALUES(1,1) ON CONFLICT(version) DO UPDATE SET revision=revision+1",[])?;
        transaction.commit()?;
        let count = changed.len() + removed.len();
        self.index = desired
            .into_iter()
            .map(|(key, record)| (key, record.stamp))
            .collect();
        self.committed = true;
        Ok(count)
    }
    pub fn save_session(&mut self, id: &str, position: usize, value: &Value) -> Result<()> {
        let key = Key {
            schema: "sessions",
            category: "sessions".into(),
            id: id.into(),
        };
        if !self.committed || value["id"] != id || !self.index.contains_key(&key) {
            bail!("Oturum kaydı güncel değil; yeniden aç.");
        }
        let stamp = Stamp {
            digest: fingerprint(value)?,
            position: position as i64,
        };
        if self.index.get(&key) == Some(&stamp) {
            return Ok(());
        }
        let data = serde_json::to_string(value)?;
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let count=transaction.execute("UPDATE sessions.records SET ordinal=?1,data=?2,digest=?3,project_id=?4,folder_id=?5,archived=?6 WHERE category='sessions' AND id=?7",params![stamp.position,data,stamp.digest,value["projectId"].as_str(),value["folderId"].as_str(),value["archived"]==true,id])?;
        if count != 1 {
            bail!("Oturum kaydı eksik; dosyalar korundu.");
        }
        transaction.execute(
            "UPDATE main.metadata SET revision=revision+1 WHERE version=1",
            [],
        )?;
        transaction.commit()?;
        self.index.insert(key, stamp);
        Ok(())
    }
}
pub fn bytes(directory: &Path) -> u64 {
    FILES
        .iter()
        .map(|(_, name)| {
            fs::metadata(directory.join("workspace-store").join(name)).map_or(0, |m| m.len())
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    fn profile() -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("workflow-indexed-test-{}", crate::core::id()));
        fs::create_dir(&path).unwrap();
        path
    }
    fn empty() -> Value {
        json!({"version":1,"projects":[],"sessions":[],"links":[],"jobs":[],"preferences":{},"providers":{}})
    }
    #[test]
    fn legacy_import_keeps_original_bytes_and_separates_records() {
        let directory = profile();
        let mut original = empty();
        original["projects"] = json!([{"id":"generated-project"}]);
        original["sessions"] = json!([{"id":"generated-session","projectId":"generated-project"}]);
        original["verifications"] = json!({"generated-session":{"phase":"reported"}});
        let bytes = serde_json::to_vec_pretty(&original).unwrap();
        fs::write(directory.join("workspace.json"), &bytes).unwrap();
        let mut store = Store::open(&directory).unwrap();
        assert_eq!(store.load_or_import(&directory).unwrap(), original);
        assert_eq!(fs::read(directory.join("workspace.json")).unwrap(), bytes);
        assert!(FILES
            .iter()
            .all(|(_, name)| directory.join("workspace-store").join(name).is_file()));
        drop(store);
        assert_eq!(
            Store::open(&directory).unwrap().load().unwrap().unwrap(),
            original
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn ten_thousand_sessions_update_only_one_record_and_keep_order() {
        let directory = profile();
        let mut value = empty();
        value["sessions"]=json!((0..10_000).map(|i|json!({"id":format!("generated-{i}"),"projectId":"generated","archived":i%2==0,"name":format!("Session {i}")})).collect::<Vec<_>>());
        let mut store = Store::open(&directory).unwrap();
        store.save(&value).unwrap();
        assert_eq!(store.save(&value).unwrap(), 0);
        value["sessions"][6000]["name"] = json!("Changed generated session");
        let start = std::time::Instant::now();
        store
            .save_session("generated-6000", 6000, &value["sessions"][6000])
            .unwrap();
        println!(
            "10,000-session direct metadata update: {} ms; one record",
            start.elapsed().as_millis()
        );
        assert_eq!(store.save(&value).unwrap(), 0);
        drop(store);
        assert_eq!(
            Store::open(&directory).unwrap().load().unwrap().unwrap(),
            value
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn failure_rolls_back_every_store_and_the_cached_index() {
        let directory = profile();
        let mut before = empty();
        before["projects"] = json!([{"id":"generated","name":"before"}]);
        before["sessions"] = json!([{"id":"generated","name":"before"}]);
        let mut store = Store::open(&directory).unwrap();
        store.save(&before).unwrap();
        store.connection.execute_batch("CREATE TRIGGER sessions.reject_change BEFORE UPDATE ON records BEGIN SELECT RAISE(ABORT,'generated failure'); END;").unwrap();
        let mut after = before.clone();
        after["projects"][0]["name"] = json!("after");
        after["sessions"][0]["name"] = json!("after");
        assert!(store.save(&after).is_err());
        assert_eq!(store.load().unwrap().unwrap(), before);
        store
            .connection
            .execute_batch("DROP TRIGGER sessions.reject_change;")
            .unwrap();
        assert_eq!(store.save(&after).unwrap(), 2);
        drop(store);
        assert_eq!(
            Store::open(&directory).unwrap().load().unwrap().unwrap(),
            after
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn foreign_files_and_invalid_legacy_data_are_never_replaced() {
        let directory = profile();
        fs::create_dir(directory.join("workspace-store")).unwrap();
        let file = directory.join("workspace-store/catalog.sqlite3");
        let original = b"generated foreign file";
        fs::write(&file, original).unwrap();
        assert!(Store::open(&directory).is_err());
        assert_eq!(fs::read(&file).unwrap(), original);
        fs::remove_dir_all(directory).unwrap();
        let directory = profile();
        let file = directory.join("workspace.json");
        fs::write(&file, b"generated invalid legacy JSON").unwrap();
        let mut store = Store::open(&directory).unwrap();
        assert!(store.load_or_import(&directory).is_err());
        assert!(store.load().unwrap().is_none());
        drop(store);
        assert_eq!(fs::read(&file).unwrap(), b"generated invalid legacy JSON");
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn missing_committed_store_is_not_silently_recreated() {
        let directory = profile();
        let mut store = Store::open(&directory).unwrap();
        store.save(&empty()).unwrap();
        drop(store);
        let file = directory.join("workspace-store/sessions.sqlite3");
        let backup = directory.join("held-sessions.sqlite3");
        fs::rename(&file, &backup).unwrap();
        assert!(Store::open(&directory).is_err());
        assert!(!file.exists());
        fs::rename(&backup, &file).unwrap();
        assert_eq!(
            Store::open(&directory).unwrap().load().unwrap(),
            Some(empty())
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn interruption_worker() {
        let Some(directory) = std::env::var_os("WORKFLOW_STORE_INTERRUPTION_TEST") else {
            return;
        };
        let directory = PathBuf::from(directory);
        let store = Store::open(&directory).unwrap();
        store.connection.execute_batch("PRAGMA main.cache_size=1;PRAGMA projects.cache_size=1;PRAGMA sessions.cache_size=1;PRAGMA verifications.cache_size=1;BEGIN IMMEDIATE;UPDATE main.records SET data=printf('%0200000d',0);UPDATE projects.records SET data=printf('%0200000d',0);UPDATE sessions.records SET data=printf('%0200000d',0);UPDATE verifications.records SET data=printf('%0200000d',0);").unwrap();
        fs::write(directory.join("transaction-ready"), b"ready").unwrap();
        loop {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    #[test]
    fn process_interruption_rolls_back_all_four_files() {
        let directory = profile();
        let mut value = empty();
        value["projects"] = json!([{"id":"generated-project"}]);
        value["sessions"] = json!([{"id":"generated-session"}]);
        value["verifications"] = json!({"generated-session":{"phase":"reported"}});
        let mut store = Store::open(&directory).unwrap();
        store.save(&value).unwrap();
        drop(store);
        let before: Vec<_> = FILES
            .iter()
            .map(|(_, file)| fs::read(directory.join("workspace-store").join(file)).unwrap())
            .collect();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "workspace_store::tests::interruption_worker",
                "--nocapture",
            ])
            .env("WORKFLOW_STORE_INTERRUPTION_TEST", &directory)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let limit = std::time::Instant::now() + Duration::from_secs(10);
        while !directory.join("transaction-ready").exists() && std::time::Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(10));
        }
        let ready = directory.join("transaction-ready").exists();
        let _ = child.kill();
        let _ = child.wait();
        assert!(ready, "child transaction must begin");
        for (index, (_, file)) in FILES.iter().enumerate() {
            assert_ne!(
                fs::read(directory.join("workspace-store").join(file)).unwrap(),
                before[index],
                "dirty pages must reach disk before the interruption"
            );
            assert!(directory
                .join("workspace-store")
                .join(format!("{file}-journal"))
                .exists());
        }
        assert_eq!(
            Store::open(&directory).unwrap().load().unwrap(),
            Some(value)
        );
        fs::remove_dir_all(directory).unwrap();
    }
}
