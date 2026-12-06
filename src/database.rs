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
fn items(core: &Core) -> Result<Vec<Saved>> {
    let db = core.db.lock().unwrap();
    let value = db.get(KEY).cloned().unwrap_or(json!([]));
    let items: Vec<Saved> = serde_json::from_value(value).map_err(|_| anyhow::anyhow!(INVALID))?;
    for s in &items {
        uuid(&s.id)?;
        uuid(&s.credential_id)?;
        uuid(&s.revision)?;
    }
    Ok(items)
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
    let mut text = credential_store::read(&target(core, &saved.credential_id)?)?
        .context("Database bağlantı bilgileri kasada bulunamadı. Bağlantıyı yeniden kaydet.")?;
    let parsed = serde_json::from_str(&text).map_err(|_| anyhow::anyhow!(credential_store::ERROR));
    unsafe {
        text.as_bytes_mut().fill(0);
    }
    parsed
}
fn public(saved: &Saved) -> Value {
    json!({"id":saved.id,"name":saved.name,"engine":saved.engine,"permissions":saved.permissions,"projectIds":saved.project_ids,"revision":saved.revision})
}
fn write_items(core: &Core, next: &[Saved]) -> Result<()> {
    let mut db = core.db.lock().unwrap();
    let before = db.get(KEY).cloned();
    db[KEY] = serde_json::to_value(next)?;
    if let Err(error) = core.save_workspace(&db) {
        if let Some(before) = before {
            db[KEY] = before;
        } else {
            db.as_object_mut().unwrap().remove(KEY);
        }
        return Err(error);
    }
    Ok(())
}
fn draft(core: &Core, args: &Value, previous: Option<&Saved>) -> Result<Saved> {
    let name = string(args, "name")?.trim();
    if name.is_empty()
        || name.len() > 80
        || name.chars().any(char::is_control)
        || name.contains([';', '=', '/', '\\'])
    {
        bail!("Database adı kısa bir görünen ad olmalı; bağlantı bilgisi içermemeli.");
    }
    let engine = string(args, "engine")?;
    if !matches!(engine, "sqlserver" | "postgresql") {
        bail!(INVALID);
    }
    let permissions: Permissions = serde_json::from_value(args["permissions"].clone())
        .map_err(|_| anyhow::anyhow!(INVALID))?;
    let ids = args["projectIds"]
        .as_array()
        .filter(|v| v.len() <= 1000)
        .context(INVALID)?;
    let db = core.db.lock().unwrap();
    let mut projects = Vec::new();
    for item in ids {
        let id = item.as_str().context(INVALID)?;
        if !db["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == id && p["removed"] != true)
        {
            bail!("Database erişimi için seçilen proje artık mevcut değil.");
        }
        if !projects.iter().any(|p| p == id) {
            projects.push(id.into());
        }
    }
    Ok(Saved {
        id: previous.map(|s| s.id.clone()).unwrap_or_else(id),
        name: name.into(),
        engine: engine.into(),
        permissions,
        project_ids: projects,
        credential_id: id(),
        revision: id(),
    })
}
pub async fn dispatch(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    if action == "status" {
        let _guard = core.database.gate.lock().unwrap();
        let items = items(core)?;
        return Ok(
            json!({"configured":!items.is_empty(),"items":items.iter().map(public).collect::<Vec<_>>()}),
        );
    }
    if action == "edit" {
        // Explicit settings-editor access only; status and MCP keep public metadata.
        let _guard=core.database.gate.lock().unwrap();
        let all=items(core)?;
        let saved=all.iter().find(|s|s.id==args["id"] && s.revision==args["revision"]).context(REVOKED)?;
        let secret=secret(core,saved)?;
        return Ok(json!({"connection":public(saved),"connectionString":&secret.connection_string}));
    }
    if action == "remove" {
        let _guard = core.database.gate.lock().unwrap();
        let mut all = items(core)?;
        let id = string(args, "id")?;
        let index = all
            .iter()
            .position(|s| s.id == id && s.revision == args["revision"])
            .context(REVOKED)?;
        credential_store::remove(&target(core, &all[index].credential_id)?)?;
        all.remove(index);
        write_items(core, &all)?;
        return Ok(json!(true));
    }
    if !matches!(action, "save" | "test") {
        bail!(INVALID);
    }
    let (saved, secret, old_revision) = {
        let _guard = core.database.gate.lock().unwrap();
        let all = items(core)?;
        let previous = if let Some(id) = args["id"].as_str() {
            Some(
                all.iter()
                    .find(|s| s.id == id && s.revision == args["revision"])
                    .context(REVOKED)?,
            )
        } else {
            None
        };
        let saved = draft(core, args, previous)?;
        let supplied = args["connectionString"].as_str().unwrap_or("");
        let secret = if supplied.is_empty() {
            let old = previous
                .filter(|s| s.engine == saved.engine)
                .context("Yeni Database bağlantısı için bağlantı dizesini gir.")?;
            secret(core, old)?
        } else {
            Secret {
                connection_string: supplied.into(),
            }
        };
        // Saving is offline. Driver/TLS checks belong to Test and actual queries.
        driver::validate_saved(&saved.engine, &secret.connection_string)?;
        (saved, secret, previous.map(|s| s.revision.clone()))
    };
    if action == "test" {
        let _permit = core.database.enter()?;
        driver::execute(
            &saved.engine,
            &secret.connection_string,
            "SELECT 1 AS workflow_connection_test",
            true,
        )
        .await?;
        return Ok(json!({"connected":true,"saved":false}));
    }
    let _guard = core.database.gate.lock().unwrap();
    let mut all = items(core)?;
    if all.iter().find(|s| s.id == saved.id).map(|s| &s.revision) != old_revision.as_ref() {
        bail!(REVOKED);
    }
    if all.len() >= 100 && !all.iter().any(|s| s.id == saved.id) {
        bail!("En fazla 100 Database bağlantısı kaydedilebilir.");
    }
    let old = all.iter().find(|s| s.id == saved.id).cloned();
    let mut encoded = serde_json::to_string(&secret)?;
    let credential = target(core, &saved.credential_id)?;
    let result = credential_store::write(&credential, &encoded);
    unsafe {
        encoded.as_bytes_mut().fill(0);
    }
    result?;
    all.retain(|s| s.id != saved.id);
    all.push(saved.clone());
    if let Err(error) = write_items(core, &all) {
        let _ = credential_store::remove(&credential);
        return Err(error);
    }
    if let Some(old) = old {
        credential_store::remove(&target(core, &old.credential_id)?)?;
    }
    Ok(json!({"connection":public(&saved),"saved":true}))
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
