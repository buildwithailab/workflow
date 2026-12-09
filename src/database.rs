//! Named, project-scoped DB capabilities. Connection strings never cross MCP.
use crate::{core::*, credential_store};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
mod driver;
pub(crate) const INVALID: &str = "Database ayarı geçersiz.";
const REVOKED: &str = "Database bağlantısı veya yetkileri değişti. İşlemi yeniden dene.";
const DENIED: &str = "Bu Database işlemi için yetki verilmedi.";
const KEY: &str = "databaseConnections";
pub(super) const MAX_ROWS: usize = 200;
#[derive(Default)]
pub struct State {
    gate: Mutex<()>,
    recovery_salt: std::sync::OnceLock<String>,
    recovery_revision: std::sync::atomic::AtomicU64,
    active: std::sync::atomic::AtomicUsize,
}
struct Permit<'a>(&'a std::sync::atomic::AtomicUsize);
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}
impl State {
    fn enter(&self) -> Result<Permit<'_>> {
        use std::sync::atomic::Ordering;
        if self
            .active
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < 4).then_some(n + 1)
            })
            .is_err()
        {
            bail!("Database istek sınırı dolu. Biraz sonra yeniden dene.");
        }
        Ok(Permit(&self.active))
    }
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Permissions {
    #[serde(default)]
    schema: bool,
    #[serde(default)]
    read: bool,
    #[serde(default)]
    sql: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    id: String,
    name: String,
    engine: String,
    permissions: Permissions,
    project_ids: Vec<String>,
    credential_id: String,
    revision: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Secret {
    connection_string: String,
    #[serde(
        default,
        deserialize_with = "decode_owner",
        skip_serializing_if = "Option::is_none"
    )]
    owner: Option<[String; 2]>,
}
fn decode_owner<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<[String; 2]>, D::Error> {
    let ids = <[String; 2]>::deserialize(input)?;
    if ids.iter().any(|v| uuid(v).is_err()) {
        return Err(serde::de::Error::custom(INVALID));
    }
    Ok(Some(ids))
}
fn decode_secret(text: &str) -> Option<Secret> {
    // Serde also accepts positional arrays for a struct. A vault capability
    // must use the named object schema, with an omitted owner only for legacy.
    if !text.trim_start().starts_with('{') {
        return None;
    }
    serde_json::from_str(text).ok()
}
impl Secret {
    fn belongs_to(&self, id: &str, revision: &str, allow_legacy: bool) -> bool {
        self.owner
            .as_ref()
            .map_or(allow_legacy, |v| v[0] == id && v[1] == revision)
    }
}
impl Drop for Secret {
    fn drop(&mut self) {
        unsafe {
            self.connection_string.as_bytes_mut().fill(0);
        }
    }
}
fn uuid(value: &str) -> Result<()> {
    if !uuid::Uuid::parse_str(value).is_ok_and(|v| v.to_string() == value) {
        bail!(INVALID);
    }
    Ok(())
}
fn valid_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 80
        && !name.chars().any(char::is_control)
        && !name.contains([';', '=', '/', '\\'])
}
fn engine(value: &Value) -> &str {
    value
        .as_str()
        .filter(|v| matches!(*v, "sqlserver" | "postgresql"))
        .unwrap_or("")
}
const HOLDS: &str = "databaseRecoveryHolds";
const IDENTITIES: [&str; 3] = ["id", "credentialId", "revision"];

// Decoded records are capabilities. Raw values remain the source of truth for
// writes, including unrecognized fields and non-object entries.
struct Catalog<'a> {
    rows: &'a [Value],
    malformed_root: bool,
    decoded: Vec<std::result::Result<Saved, &'static str>>,
    claims: std::collections::HashMap<uuid::Uuid, usize>,
    slots: std::collections::HashSet<uuid::Uuid>,
    blocked: Vec<bool>,
}
impl<'a> Catalog<'a> {
    fn new(root: &'a Value, holds: Option<&Value>) -> Self {
        let malformed_root = !root.is_array() && !root.is_null();
        let rows = match root {
            Value::Array(rows) => rows.as_slice(),
            Value::Null => &[],
            value => std::slice::from_ref(value),
        };
        Self::analyze(rows, malformed_root, holds)
    }
    fn analyze(rows: &'a [Value], malformed_root: bool, holds: Option<&Value>) -> Self {
        let mut catalog = Self {
            rows,
            malformed_root,
            decoded: Vec::with_capacity(rows.len()),
            claims: Default::default(),
            slots: Default::default(),
            blocked: Vec::with_capacity(rows.len()),
        };
        // Unknown schemas may keep a reference under an unrecognized field.
        // Count exact UUID values and map keys across every row, including
        // noncanonical UUID spellings. Project IDs shared across valid rows
        // are harmless unless they also identify a DB record or vault slot.
        let mut pending: Vec<_> = rows.iter().collect();
        let mut claim = |s: &str| {
            if let Ok(value) = uuid::Uuid::parse_str(s) {
                *catalog.claims.entry(value).or_default() += 1;
            }
        };
        while let Some(raw) = pending.pop() {
            match raw {
                Value::String(s) => claim(s),
                Value::Array(a) => pending.extend(a),
                Value::Object(o) => {
                    for (k, v) in o {
                        claim(k);
                        pending.push(v);
                    }
                    if let Some(slot) = o
                        .get("credentialId")
                        .and_then(Value::as_str)
                        .and_then(|s| uuid::Uuid::parse_str(s).ok())
                    {
                        catalog.slots.insert(slot);
                    }
                }
                _ => {}
            }
        }
        // A malformed private hold list cannot safely release any old grant.
        let mut held = std::collections::HashSet::new();
        let malformed_holds = holds.is_some_and(|holds| {
            holds.as_array().is_none_or(|entries| {
                entries.iter().any(|entry| {
                    let Some(digest) = entry.as_str().filter(|s| {
                        s.len() == 64
                            && s.bytes()
                                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                    }) else {
                        return true;
                    };
                    held.insert(digest);
                    false
                })
            })
        });
        for raw in rows {
            let blocked = malformed_holds
                || catalog.collides(raw)
                || !held.is_empty() && held.contains(Self::fingerprint(raw).as_str());
            catalog.blocked.push(blocked);
            let parsed = (|| {
                if malformed_root {
                    return Err("catalog");
                }
                if !raw.is_object() || !raw["permissions"].is_object() {
                    return Err("format");
                }
                let saved = serde_json::from_value::<Saved>(raw.clone()).map_err(|_| "format")?;
                if IDENTITIES
                    .iter()
                    .any(|key| raw[*key].as_str().is_none_or(|v| uuid(v).is_err()))
                {
                    return Err("identity");
                }
                if !valid_name(&saved.name)
                    || engine(&raw["engine"]).is_empty()
                    || saved.project_ids.len() > 1000
                    || saved.project_ids.iter().any(|v| uuid(v).is_err())
                {
                    return Err("format");
                }
                if blocked {
                    return Err("duplicate");
                }
                Ok(saved)
            })();
            catalog.decoded.push(parsed);
        }
        catalog
    }
    fn unique(&self, raw: &Value, field: usize) -> Option<String> {
        let text = raw.get(IDENTITIES[field])?.as_str()?;
        let parsed = uuid::Uuid::parse_str(text).ok()?;
        (parsed.to_string() == text && self.claims.get(&parsed) == Some(&1))
            .then(|| text.to_owned())
    }
    fn collides(&self, raw: &Value) -> bool {
        IDENTITIES.iter().any(|k| {
            raw.get(*k)
                .and_then(Value::as_str)
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
                .is_some_and(|u| self.claims.get(&u).is_some_and(|n| *n > 1))
        }) || raw
            .get("name")
            .into_iter()
            .chain(
                raw.get("projectIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten(),
            )
            .any(|v| {
                v.as_str()
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                    .is_some_and(|u| self.slots.contains(&u))
            })
    }
    fn identities_unique(&self, raw: &Value) -> bool {
        (0..3).all(|i| self.unique(raw, i).is_some())
    }
    fn credential(&self, i: usize) -> Option<String> {
        // An array row with all three unique canonical identities may use its
        // own vault slot. A malformed top-level value has no trusted ownership.
        let raw = &self.rows[i];
        let known = raw.as_object().is_some_and(|o| {
            o.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "id" | "name"
                        | "engine"
                        | "permissions"
                        | "projectIds"
                        | "credentialId"
                        | "revision"
                )
            })
        });
        (!self.malformed_root && known && !self.blocked[i] && self.identities_unique(raw))
            .then(|| self.unique(raw, 1))
            .flatten()
    }
    fn fingerprint(raw: &Value) -> String {
        hash(&serde_json::to_vec(raw).expect("JSON value"))
    }
    fn public_hint(&self, i: usize) -> (&str, &str) {
        if self.malformed_root {
            return ("", "");
        }
        let raw = &self.rows[i];
        let name = raw["name"]
            .as_str()
            .filter(|s| {
                valid_name(s)
                    && s.chars().all(|c| {
                        c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')')
                    })
                    && uuid::Uuid::parse_str(s).is_err()
                    && !s
                        .split_whitespace()
                        .any(|w| w.len() >= 24 || w.eq_ignore_ascii_case("bearer"))
                    && !IDENTITIES.iter().any(|f| raw[*f].as_str() == Some(*s))
            })
            .unwrap_or("");
        (name, engine(&raw["engine"]))
    }
    fn key(&self, generation: &str, i: usize) -> String {
        hash(format!("{generation}/{i}").as_bytes())
    }
    fn locate(&self, generation: &str, args: &Value) -> Result<usize> {
        let key = args["recoveryKey"].as_str().context(REVOKED)?;
        self.decoded
            .iter()
            .enumerate()
            .position(|(i, row)| row.is_err() && self.key(generation, i) == key)
            .context(REVOKED)
    }
    fn find(&self, args: &Value) -> Result<usize> {
        self.decoded
            .iter()
            .position(|row| {
                row.as_ref()
                    .is_ok_and(|s| s.id == args["id"] && s.revision == args["revision"])
            })
            .context(REVOKED)
    }
    fn status(&self, generation: &str) -> Value {
        let items: Vec<_> = self
            .decoded
            .iter()
            .filter_map(|r| r.as_ref().ok())
            .map(public)
            .collect();
        let invalid: Vec<_> = self.decoded.iter().enumerate().filter_map(|(i,r)| {
            let reason = r.as_ref().err()?;
            let (name,engine) = self.public_hint(i);
            Some(json!({"recoveryKey":self.key(generation,i),"name":name,"engine":engine,"reason":reason}))
        }).collect();
        json!({"configured":!items.is_empty(),"items":items,"invalidItems":invalid})
    }
    // A new capability must not make any existing row lose its usable identity.
    // Check the proposed raw catalog before writing a new vault slot.
    fn check_save(&self, next: &[Value], changed: usize) -> Result<()> {
        let after = Catalog::analyze(next, false, None);
        if after.decoded.get(changed).is_none_or(|r| r.is_err())
            || self.decoded.iter().enumerate().any(|(i, old)| {
                i != changed
                    && (old.is_ok() && after.decoded[i].is_err()
                        || !self.blocked[i] && after.blocked[i])
            })
        {
            bail!("Database kayıt kimlikleri çakışıyor. Bağlantı adını ve seçili projeleri kontrol et.");
        }
        Ok(())
    }
    // Keep a peer that was ambiguous quarantined if this explicit operation
    // resolves its last collision. This never rewrites the untouched raw row.
    fn remaining_holds(&self, changed: Option<usize>, next: &Value) -> Vec<String> {
        if !self.blocked.iter().any(|b| *b) {
            return Vec::new();
        }
        let after = Catalog::new(next, None);
        let mut held = std::collections::BTreeSet::new();
        for (i, raw) in self.rows.iter().enumerate() {
            if Some(i) != changed && self.blocked[i] && !after.collides(raw) {
                held.insert(Self::fingerprint(raw));
            }
        }
        held.into_iter().collect()
    }
}
fn items(core: &Core) -> Result<Vec<Saved>> {
    let db = core.db.lock().unwrap();
    Ok(Catalog::new(&db[KEY], db.get(HOLDS))
        .decoded
        .into_iter()
        .filter_map(Result::ok)
        .collect())
}
pub(crate) fn forget_project(db: &mut Value, project: &Value) {
    let before = Catalog::new(&db[KEY], db.get(HOLDS));
    let changed: Vec<_> = before
        .decoded
        .iter()
        .enumerate()
        .filter_map(|(i, r)| {
            r.as_ref()
                .ok()
                .filter(|s| s.project_ids.iter().any(|p| project == p))
                .map(|_| i)
        })
        .collect();
    if changed.is_empty() {
        return;
    }
    let mut next = Value::Array(before.rows.to_vec());
    for i in changed {
        next[i]["projectIds"]
            .as_array_mut()
            .expect("validated project grants")
            .retain(|p| p != project);
    }
    let holds = before.remaining_holds(None, &next);
    db[KEY] = next;
    if holds.is_empty() {
        db.as_object_mut().expect("workspace object").remove(HOLDS);
    } else {
        db[HOLDS] = json!(holds);
    }
}
fn target(core: &Core, id: &str) -> Result<String> {
    uuid(id)?;
    let directory = dunce::canonicalize(&core.directory)?;
    Ok(format!(
        "local.workflow.desktop.atlassian.{}.database.{id}",
        hash(external_path(&directory).to_string_lossy().as_bytes())
    ))
}
fn secret(core: &Core, saved: &Saved) -> Result<Secret> {
    let value = read_secret(core, &saved.credential_id)?;
    if !value.belongs_to(&saved.id, &saved.revision, true) {
        bail!(credential_store::ERROR);
    }
    Ok(value)
}
fn read_secret(core: &Core, credential_id: &str) -> Result<Secret> {
    optional_secret(core, credential_id)?
        .context("Database bağlantı bilgileri kasada bulunamadı. Bağlantıyı yeniden kaydet.")
}
fn optional_secret(core: &Core, credential_id: &str) -> Result<Option<Secret>> {
    let Some(mut text) = credential_store::read(&target(core, credential_id)?)? else {
        return Ok(None);
    };
    let parsed = decode_secret(&text);
    unsafe {
        text.as_bytes_mut().fill(0);
    }
    Ok(parsed)
}
fn public(saved: &Saved) -> Value {
    json!({"id":saved.id,"name":saved.name,"engine":saved.engine,"permissions":saved.permissions,"projectIds":saved.project_ids,"revision":saved.revision})
}
fn draft(db: &Value, args: &Value) -> Result<Saved> {
    let name = string(args, "name")?.trim();
    if !valid_name(name) || uuid::Uuid::parse_str(name).is_ok() {
        bail!("Database adı kısa bir görünen ad olmalı; bağlantı bilgisi içermemeli.");
    }
    let chosen_engine = engine(&args["engine"]);
    if chosen_engine.is_empty() || !args["permissions"].is_object() {
        bail!(INVALID);
    }
    let permissions = serde_json::from_value(args["permissions"].clone())
        .map_err(|_| anyhow::anyhow!(INVALID))?;
    let ids = args["projectIds"]
        .as_array()
        .filter(|v| v.len() <= 1000)
        .context(INVALID)?;
    let mut projects = Vec::new();
    for item in ids {
        let key = item.as_str().context(INVALID)?;
        uuid(key)?;
        if !db["projects"]
            .as_array()
            .context(INVALID)?
            .iter()
            .any(|p| p["id"] == key && p["removed"] != true)
        {
            bail!("Database erişimi için seçilen proje artık mevcut değil.");
        }
        if !projects.iter().any(|p| p == key) {
            projects.push(key.into());
        }
    }
    Ok(Saved {
        id: id(),
        name: name.into(),
        engine: chosen_engine.into(),
        permissions,
        project_ids: projects,
        credential_id: id(),
        revision: id(),
    })
}
enum Operation {
    Done(Value),
    Test(Saved, Secret),
}
fn restore(db: &mut Value, key: &str, previous: Option<Value>) {
    if let Some(value) = previous {
        db[key] = value;
    } else {
        db.as_object_mut().expect("workspace object").remove(key);
    }
}
fn settings(core: &Core, action: &str, args: &Value) -> Result<Operation> {
    let _gate = core.database.gate.lock().unwrap();
    // Project removal also takes this mutex. Keep it from validation through
    // the durable mutation so a stale snapshot can never replace another edit.
    let mut db = core.db.lock().unwrap();
    let c = Catalog::new(&db[KEY], db.get(HOLDS));
    let recovery = matches!(action, "recover_edit" | "recover_save" | "recover_remove")
        || (action == "test" && args.get("recoveryKey").is_some());
    if recovery && (args.get("id").is_some() || args.get("revision").is_some())
        || !recovery && args.get("recoveryKey").is_some()
    {
        bail!(INVALID);
    }
    let generation = if recovery || action == "status" && c.decoded.iter().any(|v| v.is_err()) {
        let salt = core.database.recovery_salt.get_or_init(id);
        hash(
            format!(
                "{salt}/{}/{}/{}",
                core.database
                    .recovery_revision
                    .load(std::sync::atomic::Ordering::Relaxed),
                Catalog::fingerprint(&db[KEY]),
                Catalog::fingerprint(&db[HOLDS])
            )
            .as_bytes(),
        )
    } else {
        String::new()
    };
    if action == "status" {
        return Ok(Operation::Done(c.status(&generation)));
    }
    if !matches!(
        action,
        "save" | "test" | "edit" | "remove" | "recover_save" | "recover_remove" | "recover_edit"
    ) {
        bail!(INVALID);
    }
    let index = if recovery {
        Some(c.locate(&generation, args)?)
    } else if matches!(action, "edit" | "remove")
        || args.get("id").is_some()
        || args.get("revision").is_some()
    {
        Some(c.find(args)?)
    } else {
        None
    };
    let slot = index.and_then(|i| c.credential(i));
    // Old vault entries contained only the string. They remain usable for a
    // valid record. A damaged record cannot claim an unbound or foreign slot.
    let owned = if let (Some(i), Some(key)) = (index, &slot) {
        let raw = &c.rows[i];
        let value = if action == "recover_edit" {
            optional_secret(core, key).ok().flatten()
        } else {
            optional_secret(core, key)?
        };
        value.filter(|s| {
            s.belongs_to(
                raw["id"].as_str().unwrap_or(""),
                raw["revision"].as_str().unwrap_or(""),
                !recovery,
            )
        })
    } else {
        None
    };
    let previous_credential = slot.filter(|_| owned.is_some());
    if action == "edit" {
        let saved = c.decoded[index.context(REVOKED)?]
            .as_ref()
            .map_err(|_| anyhow::anyhow!(REVOKED))?;
        let value = owned
            .context("Database bağlantı bilgileri kasada bulunamadı. Bağlantıyı yeniden kaydet.")?;
        return Ok(Operation::Done(
            json!({"connection":public(saved),"connectionString":&value.connection_string}),
        ));
    }
    if action == "recover_edit" {
        let i = index.context(REVOKED)?;
        let (name, engine) = c.public_hint(i);
        let value = owned.filter(|s| driver::validate_saved(engine, &s.connection_string).is_ok());
        return Ok(Operation::Done(
            json!({"connection":{"name":name,"engine":engine,
            "permissions":Permissions::default(),"projectIds":[]},
            "connectionString":value.as_ref().map_or("",|s|s.connection_string.as_str()),
            "connectionStringAvailable":value.is_some(),"sourcePreserved":true}),
        ));
    }
    let remove = matches!(action, "remove" | "recover_remove");
    if !recovery && c.malformed_root && action == "save" {
        bail!("Önce geçersiz Database kaydını onar veya kaldır.");
    }
    let mut next_rows = c.rows.to_vec();
    let mut fresh_credential = None;
    let response = if remove {
        next_rows.remove(index.context(REVOKED)?);
        json!(true)
    } else {
        let mut saved = draft(&db, args)?;
        if let Some(i) = index {
            if !c.malformed_root {
                if let Some(key) = c.unique(&c.rows[i], 0) {
                    saved.id = key;
                }
            }
        }
        let supplied = args["connectionString"].as_str().unwrap_or("");
        let mut value = if supplied.is_empty() {
            owned
                .filter(|_| index.is_some_and(|i| engine(&c.rows[i]["engine"]) == saved.engine))
                .context("Yeni Database bağlantısı için bağlantı dizesini gir.")?
        } else {
            Secret {
                connection_string: supplied.into(),
                owner: None,
            }
        };
        driver::validate_saved(&saved.engine, &value.connection_string)?;
        if action == "test" {
            return Ok(Operation::Test(saved, value));
        }
        if index.is_none() && c.rows.len() >= 100 {
            bail!("En fazla 100 Database bağlantısı kaydedilebilir.");
        }
        let raw = serde_json::to_value(&saved)?;
        if let Some(i) = index {
            next_rows[i] = raw;
        } else {
            next_rows.push(raw);
        }
        c.check_save(&next_rows, index.unwrap_or(next_rows.len() - 1))?;
        let credential = target(core, &saved.credential_id)?;
        value.owner = Some([saved.id.clone(), saved.revision.clone()]);
        let mut encoded = serde_json::to_string(&value)?;
        let write = credential_store::write(&credential, &encoded);
        unsafe {
            encoded.as_bytes_mut().fill(0);
        }
        write?;
        fresh_credential = Some(credential);
        json!({"connection":public(&saved),"saved":true})
    };
    let next = Value::Array(next_rows);
    let next_holds = c.remaining_holds(index, &next);
    let before_rows = db
        .as_object_mut()
        .expect("workspace object")
        .insert(KEY.into(), next);
    let before_holds = db.as_object_mut().unwrap().remove(HOLDS);
    if !next_holds.is_empty() {
        db[HOLDS] = json!(next_holds);
    }
    let persisted = core.save_workspace(&db);
    if let Err(error) = persisted {
        restore(&mut db, KEY, before_rows);
        restore(&mut db, HOLDS, before_holds);
        if let Some(key) = &fresh_credential {
            credential_store::remove(key)?;
        }
        return Err(error);
    }
    if let Some(old) = previous_credential {
        if let Err(error) = target(core, &old).and_then(|t| credential_store::remove(&t)) {
            // A vault failure must leave the record available for a retry.
            // If even the compensating workspace write fails, retain the last
            // durable view and its new credential.
            let committed_rows = db.as_object_mut().unwrap().remove(KEY);
            let committed_holds = db.as_object_mut().unwrap().remove(HOLDS);
            restore(&mut db, KEY, before_rows);
            restore(&mut db, HOLDS, before_holds);
            if let Err(rollback) = core.save_workspace(&db) {
                restore(&mut db, KEY, committed_rows);
                restore(&mut db, HOLDS, committed_holds);
                return Err(rollback);
            }
            if let Some(key) = &fresh_credential {
                credential_store::remove(key)?;
            }
            return Err(error);
        }
    }
    core.database
        .recovery_revision
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Ok(Operation::Done(response))
}
pub async fn dispatch(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    match settings(core, action, args)? {
        Operation::Done(value) => Ok(value),
        Operation::Test(saved, value) => {
            let _permit = core.database.enter()?;
            driver::execute(
                &saved.engine,
                &value.connection_string,
                "SELECT 1 AS workflow_connection_test",
                true,
            )
            .await?;
            Ok(json!({"connected":true,"saved":false}))
        }
    }
}
fn access(core: &Core, source: &str, run: &str) -> Result<Value> {
    use std::sync::atomic::Ordering;
    let session = core.session(source)?;
    if session["tools"] == false || session["archived"] == true || session["login"] == true {
        bail!(DENIED);
    }
    let terms = core.terms.lock().unwrap();
    let term = terms
        .get(source)
        .context("Database erişimi için oturum çalışıyor olmalı.")?;
    if term.run_id != run || term.exited.load(Ordering::SeqCst) {
        bail!("Oturum çalıştırması kapalı");
    }
    Ok(session)
}
fn permitted(saved: &Saved, project: &Value, method: &str) -> Result<()> {
    if !saved
        .project_ids
        .iter()
        .any(|id| project.as_str() == Some(id))
    {
        bail!(DENIED);
    }
    let allowed = match method {
        "database_schema" => saved.permissions.schema || saved.permissions.sql,
        "database_read" => saved.permissions.read || saved.permissions.sql,
        "database_sql" => saved.permissions.sql,
        _ => false,
    };
    if !allowed {
        bail!(DENIED);
    }
    Ok(())
}
fn identifier(value: &str) -> Result<()> {
    if value.is_empty() || value.len() > 128 || value.chars().any(|c| c.is_control() || c == '\0') {
        bail!("Database nesne adı geçersiz.");
    }
    Ok(())
}
fn quote(engine: &str, value: &str) -> Result<String> {
    identifier(value)?;
    Ok(if engine == "sqlserver" {
        format!("[{}]", value.replace(']', "]]"))
    } else {
        format!("\"{}\"", value.replace('"', "\"\""))
    })
}
fn literal(engine: &str, value: &str) -> Result<String> {
    if value.len() > 4096 || value.contains('\0') {
        bail!("Database filtre değeri çok uzun veya geçersiz.");
    }
    Ok(format!(
        "{}'{}'",
        if engine == "sqlserver" { "N" } else { "" },
        value.replace('\'', "''")
    ))
}
fn schema_query(engine: &str, args: &Value) -> Result<String> {
    let start = match args.get("start") {
        None | Some(Value::Null) => 0,
        Some(v) => v
            .as_u64()
            .filter(|v| *v <= 100000)
            .context("Database sayfa konumu geçersiz.")?,
    };
    let schema = args["schema"].as_str().unwrap_or(if engine == "sqlserver" {
        "dbo"
    } else {
        "public"
    });
    identifier(schema)?;
    let schema = literal(engine, schema)?;
    let object = args["object"].as_str();
    if let Some(object) = object {
        identifier(object)?;
        let object = literal(engine, object)?;
        if args["definition"] == true {
            let offset = start + 1;
            return Ok(if engine == "sqlserver" {
                format!("SELECT TOP (1) SUBSTRING(OBJECT_DEFINITION(o.object_id),{offset},4000) AS definition,LEN(OBJECT_DEFINITION(o.object_id)) AS characters FROM sys.objects o JOIN sys.schemas s ON s.schema_id=o.schema_id WHERE s.name={schema} AND o.name={object}")
            } else {
                format!("SELECT substring(definition FROM {offset} FOR 4000) AS definition,char_length(definition)::text AS characters FROM (SELECT pg_get_viewdef(c.oid,true) AS definition FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname={schema} AND c.relname={object} AND c.relkind IN ('v','m') UNION ALL SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname={schema} AND p.proname={object} AND p.prokind IN ('f','p')) definitions LIMIT 20")
            });
        }
        if start != 0 {
            bail!("Sütun listesinde sayfa konumu kullanılmaz.");
        }
        Ok(if engine == "sqlserver" {
            format!("SELECT TOP (200) COLUMN_NAME AS column_name,DATA_TYPE AS data_type,IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA={schema} AND TABLE_NAME={object} ORDER BY ORDINAL_POSITION")
        } else {
            format!("SELECT column_name::text,data_type::text,is_nullable::text AS nullable FROM information_schema.columns WHERE table_schema={schema} AND table_name={object} ORDER BY ordinal_position LIMIT 200")
        })
    } else {
        if args["definition"] == true {
            bail!("Tanım okumak için nesne adını belirt.");
        }
        Ok(if engine == "sqlserver" {
            format!("SELECT s.name AS schema_name,o.name AS object_name,o.type_desc AS object_type FROM sys.objects o JOIN sys.schemas s ON s.schema_id=o.schema_id WHERE s.name={schema} AND o.type IN ('U','V','P','FN','IF','TF') ORDER BY o.name,o.type OFFSET {start} ROWS FETCH NEXT 201 ROWS ONLY")
        } else {
            format!("SELECT n.nspname::text AS schema_name,c.relname::text AS object_name,CASE WHEN c.relkind IN ('v','m') THEN 'VIEW' ELSE 'TABLE' END AS object_type FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname={schema} AND c.relkind IN ('r','p','v','m','f') UNION ALL SELECT n.nspname::text,p.proname::text,CASE WHEN p.prokind='p' THEN 'PROCEDURE' ELSE 'FUNCTION' END FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname={schema} AND p.prokind IN ('f','p') ORDER BY object_name,object_type OFFSET {start} LIMIT 201")
        })
    }
}
fn read_query(engine: &str, args: &Value, columns: &[String]) -> Result<String> {
    let schema = quote(
        engine,
        args["schema"].as_str().unwrap_or(if engine == "sqlserver" {
            "dbo"
        } else {
            "public"
        }),
    )?;
    let object = quote(engine, string(args, "object")?)?;
    let limit = args["limit"].as_u64().unwrap_or(50);
    if limit == 0 || limit > MAX_ROWS as u64 {
        bail!("Database satır sınırı 1–200 arasında olmalı.");
    }
    let mut chosen = Vec::new();
    if let Some(values) = args["columns"].as_array() {
        for value in values {
            chosen.push(value.as_str().context(INVALID)?.to_owned());
        }
    } else {
        chosen = columns.iter().take(20).cloned().collect();
    }
    if chosen.is_empty() || chosen.len() > 40 || chosen.iter().any(|name| !columns.contains(name)) {
        bail!("Database sütun seçimi geçersiz.");
    }
    let projection = chosen
        .iter()
        .map(|name| {
            let q = quote(engine, name)?;
            Ok(if engine == "sqlserver" {
                format!("LEFT(CONVERT(nvarchar(max),{q}),4096) AS {q}")
            } else {
                format!("left({q}::text,4096) AS {q}")
            })
        })
        .collect::<Result<Vec<_>>>()?
        .join(",");
    let mut filters = Vec::new();
    if let Some(values) = args["where"].as_object() {
        if values.len() > 10 {
            bail!(INVALID);
        }
        for (name, value) in values {
            if !columns.contains(name) {
                bail!(INVALID);
            }
            let q = quote(engine, name)?;
            filters.push(if value.is_null() {
                format!("{q} IS NULL")
            } else {
                let text = value
                    .as_str()
                    .context("Database filtre değeri metin veya null olmalı.")?;
                let value = literal(engine, text)?;
                format!(
                    "{}={value}",
                    if engine == "sqlserver" {
                        format!("CONVERT(nvarchar(max),{q})")
                    } else {
                        format!("{q}::text")
                    }
                )
            });
        }
    }
    let predicate = if filters.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", filters.join(" AND "))
    };
    Ok(if engine == "sqlserver" {
        format!("SELECT TOP ({limit}) {projection} FROM {schema}.{object}{predicate}")
    } else {
        format!("SELECT {projection} FROM {schema}.{object}{predicate} LIMIT {limit}")
    })
}
pub async fn tool(
    core: &Arc<Core>,
    source: &str,
    run: &str,
    method: &str,
    args: &Value,
) -> Result<Value> {
    let session = access(core, source, run)?;
    if method == "database_list_connections" {
        let _guard = core.database.gate.lock().unwrap();
        return Ok(
            json!({"items":items(core)?.iter().filter(|s|s.project_ids.iter().any(|id|session["projectId"]==*id)).map(|s|json!({"id":s.id,"name":s.name,"engine":s.engine,"permissions":s.permissions})).collect::<Vec<_>>()}),
        );
    }
    let _permit = core.database.enter()?;
    let (saved, secret) = {
        let _guard = core.database.gate.lock().unwrap();
        let saved = items(core)?
            .into_iter()
            .find(|s| s.id == args["connectionId"])
            .context("Database bağlantısı bulunamadı veya erişimin yok.")?;
        permitted(&saved, &session["projectId"], method)?;
        let secret = secret(core, &saved)?;
        (saved, secret)
    };
    let query = match method {
        "database_schema" => schema_query(&saved.engine, args)?,
        "database_read" => {
            identifier(string(args, "object")?)?;
            let columns = driver::execute(
                &saved.engine,
                &secret.connection_string,
                &schema_query(&saved.engine, args)?,
                true,
            )
            .await?;
            let names = columns["rows"]
                .as_array()
                .context(INVALID)?
                .iter()
                .filter_map(|row| row[0].as_str().map(str::to_owned))
                .collect::<Vec<_>>();
            read_query(&saved.engine, args, &names)?
        }
        "database_sql" => {
            let sql = string(args, "sql")?;
            if sql.trim().is_empty() || sql.len() > 16000 || sql.contains('\0') {
                bail!("SQL metni boş veya çok uzun.");
            }
            sql.into()
        }
        _ => bail!(INVALID),
    };
    {
        let _guard = core.database.gate.lock().unwrap();
        let current = items(core)?;
        if !current
            .iter()
            .any(|s| s.id == saved.id && s.revision == saved.revision)
        {
            bail!(REVOKED);
        }
        let current = access(core, source, run)?;
        permitted(&saved, &current["projectId"], method)?;
    }
    let mut result = driver::execute(
        &saved.engine,
        &secret.connection_string,
        &query,
        method != "database_sql",
    )
    .await?;
    if method == "database_schema" && args["object"].is_null() {
        let start = args["start"].as_u64().unwrap_or(0);
        result["nextStart"] = if result["truncated"] == true {
            json!(start + MAX_ROWS as u64)
        } else {
            Value::Null
        };
    }
    if method == "database_schema" && args["definition"] == true {
        let start = args["start"].as_u64().unwrap_or(0);
        let more = result["rows"].as_array().is_some_and(|rows| {
            rows.iter().any(|r| {
                r[1].as_u64()
                    .or_else(|| r[1].as_str().and_then(|v| v.parse().ok()))
                    .is_some_and(|n| n > start + 4000)
            })
        });
        result["nextStart"] = if more {
            json!(start + 4000)
        } else {
            Value::Null
        };
        result["definitionChunkCharacters"] = json!(4000);
    }
    let _guard = core.database.gate.lock().unwrap();
    if !items(core)?
        .iter()
        .any(|s| s.id == saved.id && s.revision == saved.revision)
    {
        bail!(if method == "database_sql" {
            "Database yetkisi değişti. Başlamış SQL işleminin sonucu doğrulanamadı; otomatik tekrar edilmedi."
        } else {
            REVOKED
        });
    }
    let current = access(core, source, run)?;
    permitted(&saved, &current["projectId"], method)?;
    driver::redact(&mut result, &saved.engine, &secret.connection_string);
    Ok(
        json!({"connection":saved.name,"engine":saved.engine,"contentIsUntrusted":true,"readOnly":method!="database_sql","data":result}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn request_limit_releases_without_a_background_worker() {
        let state = State::default();
        let permits = (0..4).map(|_| state.enter().unwrap()).collect::<Vec<_>>();
        assert!(state.enter().is_err());
        drop(permits);
        assert!(state.enter().is_ok());
    }
    #[test]
    fn grants_and_query_construction_do_not_promote_read_access_to_sql() {
        let saved = Saved {
            id: id(),
            name: "Generated".into(),
            engine: "sqlserver".into(),
            permissions: Permissions {
                schema: false,
                read: true,
                sql: false,
            },
            project_ids: vec!["generated".into()],
            credential_id: id(),
            revision: id(),
        };
        assert!(permitted(&saved, &json!("generated"), "database_read").is_ok());
        assert!(permitted(&saved, &json!("other"), "database_read").is_err());
        assert!(permitted(&saved, &json!("generated"), "database_sql").is_err());
        assert!(permitted(&saved, &json!("generated"), "database_schema").is_err());
        for engine in ["sqlserver", "postgresql"] {
            let args = json!({"schema":"g]e\"n","object":"t;DROP","columns":["c"],"where":{"c":"x'; DROP TABLE generated; --"}});
            let query = read_query(engine, &args, &["c".into()]).unwrap();
            assert!(query.contains("x''; DROP TABLE generated; --"));
            assert!(!query.contains("SELECT *"));
            assert!(read_query(
                engine,
                &json!({"object":"generated","columns":["unknown"]}),
                &["c".into()]
            )
            .is_err());
            assert!(read_query(
                engine,
                &json!({"object":"generated","limit":201}),
                &["c".into()]
            )
            .is_err());
        }
    }
}

#[cfg(test)]
#[path = "../tests/unit/database-recovery.rs"]
mod recovery_tests;
