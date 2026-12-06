//! Fresh, bounded connections per request. Never log/return native errors.
use super::*;
use futures_util::TryStreamExt;
use std::str::FromStr;
use tokio_util::compat::TokioAsyncWriteCompatExt;
const CONNECT:&str="Database bağlantısı kurulamadı. Ağ, TLS sertifikası ve hesap yetkilerini kontrol et. WF-DB-CONNECT";
const QUERY: &str =
    "Database sorgusu tamamlanamadı. Nesne ve hesap yetkilerini kontrol et. WF-DB-QUERY";
const TLS: &str = "Database bağlantısında TLS ve sertifika doğrulaması açık olmalı.";
fn pg_error(error: tokio_postgres::Error) -> anyhow::Error {
    if let Some(database) = error.as_db_error() {
        let code = database.code().code();
        if code.len() == 5
            && code
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return anyhow::anyhow!("{QUERY} · SQLSTATE {code}");
        }
    }
    anyhow::anyhow!(QUERY)
}
fn sql_error(error: tiberius::error::Error) -> anyhow::Error {
    if let tiberius::error::Error::Server(server) = error {
        return anyhow::anyhow!("{QUERY} · SQL Server {}", server.code());
    }
    anyhow::anyhow!(QUERY)
}
fn test_endpoint(value: &str) -> Option<url::Url> {
    if !(cfg!(test)
        || cfg!(all(feature = "desktop-tests", debug_assertions))
            && std::env::var("WORKFLOW_TEST_MODE").as_deref() == Ok("1"))
    {
        return None;
    }
    let parsed = url::Url::parse(value).ok()?;
    if parsed.scheme() == "workflow-test-db"
        && parsed.host_str() == Some("127.0.0.1")
        && parsed.port().is_some()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && uuid::Uuid::parse_str(parsed.path().trim_start_matches('/')).is_ok()
    {
        Some(parsed)
    } else {
        None
    }
}
fn sql_config(value: &str) -> Result<tiberius::Config> {
    let parsed =
        connection_string::AdoNetString::from_str(value).map_err(|_| anyhow::anyhow!(INVALID))?;
    if parsed
        .get("trustservercertificate")
        .is_some_and(|s| !matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "no" | "0"))
    {
        bail!(TLS);
    }
    if parsed
        .get("server")
        .or_else(|| parsed.get("data source"))
        .is_none_or(|s| s.trim().is_empty())
    {
        bail!(INVALID);
    }
    let mut config =
        tiberius::Config::from_ado_string(value).map_err(|_| anyhow::anyhow!(INVALID))?;
    config.encryption(tiberius::EncryptionLevel::Required);
    config.application_name("Workflow");
    Ok(config)
}
fn pg_config(value: &str) -> Result<tokio_postgres::Config> {
    let mut config =
        tokio_postgres::Config::from_str(value).map_err(|_| anyhow::anyhow!(INVALID))?;
    let local = local_pg_fixture(&config);
    if config.get_ssl_mode() == tokio_postgres::config::SslMode::Disable && !local {
        bail!(TLS);
    }
    if config.get_hosts().is_empty()
        || config.get_hosts().len() > 1
        || config.get_options().is_some()
    {
        bail!("PostgreSQL bağlantısı tek sunucu içermeli; başlangıç options ayarı kullanılmamalı.");
    }
    if !local {
        config.ssl_mode(tokio_postgres::config::SslMode::Require);
    }
    config.application_name("Workflow");
    config.connect_timeout(Duration::from_secs(5));
    Ok(config)
}
fn local_pg_fixture(config: &tokio_postgres::Config) -> bool {
    cfg!(all(feature = "desktop-tests", debug_assertions))
        && std::env::var("WORKFLOW_TEST_MODE").as_deref() == Ok("1")
        && config.get_ssl_mode() == tokio_postgres::config::SslMode::Disable
        && matches!(config.get_hosts(),[tokio_postgres::config::Host::Tcp(host)] if host=="127.0.0.1")
}
pub(super) fn validate_saved(engine: &str, value: &str) -> Result<()> {
    if !matches!(engine,"sqlserver"|"postgresql") || value.trim().is_empty() || value.len() > 1600 || value.contains('\0') {
        bail!("Database bağlantı dizesi boş, geçersiz veya çok uzun.");
    }
    Ok(())
}
pub(super) fn validate(engine: &str, value: &str) -> Result<()> {
    validate_saved(engine,value)?;
    if test_endpoint(value).is_some() {
        return Ok(());
    }
    match engine {
        "sqlserver" => {
            sql_config(value)?;
        }
        "postgresql" => {
            pg_config(value)?;
        }
        _ => bail!(INVALID),
    }
    Ok(())
}
fn cell(value: &str) -> Value {
    if value.chars().count() > 4096 {
        json!({"text":value.chars().take(4096).collect::<String>(),"truncated":true})
    } else {
        json!(value)
    }
}
struct BudgetSocket {
    socket: tokio::net::TcpStream,
    remaining: usize,
}
impl BudgetSocket {
    fn new(socket: tokio::net::TcpStream) -> Self {
        Self {
            socket,
            remaining: 4 * 1024 * 1024,
        }
    }
}
impl tokio::io::AsyncRead for BudgetSocket {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.remaining == 0 {
            return std::task::Poll::Ready(Err(std::io::Error::other(
                "Database response budget exceeded",
            )));
        }
        let limit = buf.remaining().min(self.remaining);
        let mut limited = tokio::io::ReadBuf::new(&mut buf.initialize_unfilled()[..limit]);
        let result = std::pin::Pin::new(&mut self.socket).poll_read(cx, &mut limited);
        let size = limited.filled().len();
        buf.advance(size);
        self.remaining -= size;
        result
    }
}
impl tokio::io::AsyncWrite for BudgetSocket {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        bytes: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.socket).poll_write(cx, bytes)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.socket).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}
struct Rows {
    sets: Vec<Value>,
    columns: Vec<String>,
    rows: Vec<Value>,
    affected: Option<u64>,
    size: usize,
    count: usize,
    truncated: bool,
}
impl Rows {
    fn new() -> Self {
        Self {
            sets: Vec::new(),
            columns: Vec::new(),
            rows: Vec::new(),
            affected: None,
            size: 0,
            count: 0,
            truncated: false,
        }
    }
    fn columns(&mut self, columns: Vec<String>) -> bool {
        if !self.columns.is_empty() || !self.rows.is_empty() {
            self.flush();
        }
        if columns.len() > 128 || self.sets.len() >= 4 {
            self.truncated = true;
            return false;
        }
        self.columns = columns
            .into_iter()
            .map(|s| s.chars().take(128).collect())
            .collect();
        true
    }
    fn row(&mut self, row: Vec<Value>) -> bool {
        let size = serde_json::to_vec(&row).map_or(usize::MAX, |v| v.len());
        if self.count >= MAX_ROWS || self.size.saturating_add(size) > 128 * 1024 {
            self.truncated = true;
            return false;
        }
        self.size += size;
        self.count += 1;
        self.rows.push(Value::Array(row));
        true
    }
    fn flush(&mut self) {
        self.sets.push(json!({"columns":std::mem::take(&mut self.columns),"rows":std::mem::take(&mut self.rows)}));
    }
    fn finish(mut self) -> Value {
        if !self.columns.is_empty() || !self.rows.is_empty() {
            self.flush();
        }
        let first = self
            .sets
            .first()
            .cloned()
            .unwrap_or(json!({"columns":[],"rows":[]}));
        json!({"columns":first["columns"],"rows":first["rows"],"resultSets":self.sets,"affectedRows":self.affected,"truncated":self.truncated,"rowLimit":MAX_ROWS,"cellCharacterLimit":4096})
    }
}
struct Abort(tokio::task::JoinHandle<()>);
impl Drop for Abort {
    fn drop(&mut self) {
        self.0.abort();
    }
}
async fn pg(value: &str, sql: &str, read_only: bool) -> Result<Value> {
    let mask = Secrets::new("postgresql", value);
    let config = pg_config(value)?;
    let connector = native_tls::TlsConnector::builder()
        .build()
        .map_err(|_| anyhow::anyhow!(CONNECT))?;
    let host = match config.get_hosts().first() {
        Some(tokio_postgres::config::Host::Tcp(host)) => host,
        _ => bail!("Database bağlantısında TCP sunucu adı kullan."),
    };
    let port = config.get_ports().first().copied().unwrap_or(5432);
    let address = config
        .get_hostaddrs()
        .first()
        .map(|v| v.to_string())
        .unwrap_or_else(|| host.clone());
    let socket = tokio::net::TcpStream::connect((address.as_str(), port))
        .await
        .map_err(|_| anyhow::anyhow!(CONNECT))?;
    let mut connector = postgres_native_tls::MakeTlsConnector::new(connector);
    let tls = <postgres_native_tls::MakeTlsConnector as tokio_postgres::tls::MakeTlsConnect<
        BudgetSocket,
    >>::make_tls_connect(&mut connector, host)
    .map_err(|_| anyhow::anyhow!(CONNECT))?;
    let client;
    let _connection;
    if local_pg_fixture(&config) {
        let (c, connection) = config
            .connect_raw(BudgetSocket::new(socket), tokio_postgres::NoTls)
            .await
            .map_err(|_| anyhow::anyhow!(CONNECT))?;
        client = c;
        _connection = Abort(tokio::spawn(async move {
            let _ = connection.await;
        }));
    } else {
        let (c, connection) = config
            .connect_raw(BudgetSocket::new(socket), tls)
            .await
            .map_err(|_| anyhow::anyhow!(CONNECT))?;
        client = c;
        _connection = Abort(tokio::spawn(async move {
            let _ = connection.await;
        }));
    }
    client
        .batch_execute(
            "SET statement_timeout=12000;SET lock_timeout=3000;SET standard_conforming_strings=on;",
        )
        .await
        .map_err(pg_error)?;
    if read_only {
        client
            .batch_execute("BEGIN READ ONLY")
            .await
            .map_err(pg_error)?;
    }
    let stream = client.simple_query_raw(sql).await.map_err(pg_error)?;
    let mut stream = Box::pin(stream);
    let mut out = Rows::new();
    while let Some(message) = stream.try_next().await.map_err(pg_error)? {
        match message {
            tokio_postgres::SimpleQueryMessage::RowDescription(columns) => {
                if !out.columns(columns.iter().map(|c| mask.text(c.name())).collect()) {
                    break;
                }
            }
            tokio_postgres::SimpleQueryMessage::Row(row) => {
                if !out.row(
                    (0..row.len())
                        .map(|i| row.get(i).map(|v| mask.cell(v)).unwrap_or(Value::Null))
                        .collect(),
                ) {
                    break;
                }
            }
            tokio_postgres::SimpleQueryMessage::CommandComplete(count) => {
                out.affected = Some(out.affected.unwrap_or(0).saturating_add(count));
            }
            _ => {}
        }
    }
    drop(stream);
    if read_only {
        client.batch_execute("ROLLBACK").await.map_err(pg_error)?;
    }
    Ok(out.finish())
}
fn sql_cell(value: tiberius::ColumnData<'_>, mask: &Secrets) -> Value {
    use tiberius::ColumnData::*;
    match value {
        String(v) => v.as_deref().map(|v| mask.cell(v)).unwrap_or(Value::Null),
        Bit(v) => json!(v),
        U8(v) => json!(v),
        I16(v) => json!(v),
        I32(v) => json!(v),
        I64(v) => json!(v.map(|v| v.to_string())),
        Numeric(v) => json!(v.map(|v| v.to_string())),
        Guid(v) => json!(v.map(|v| v.to_string())),
        Xml(v) => v
            .as_deref()
            .map(|v| mask.cell(&v.to_string()))
            .unwrap_or(Value::Null),
        DateTime(None) | SmallDateTime(None) | Time(None) | Date(None) | DateTime2(None)
        | DateTimeOffset(None) => Value::Null,
        F32(v) => json!(v),
        F64(v) => json!(v),
        Binary(v) => v
            .map(|v| {
                let text = format!(
                    "0x{}",
                    v.iter()
                        .take(2048)
                        .map(|b| format!("{b:02x}"))
                        .collect::<std::string::String>()
                );
                if v.len() > 2048 {
                    json!({"text":text,"truncated":true})
                } else {
                    json!(text)
                }
            })
            .unwrap_or(Value::Null),
        other => mask.cell(&format!("{other:?}")),
    }
}
async fn sql_server(value: &str, sql: &str, _read_only: bool) -> Result<Value> {
    let mask = Secrets::new("sqlserver", value);
    use tiberius::SqlBrowser;
    // ApplicationIntent chooses replica routing; it is not a permission guard.
    // Preserve the user's routing instead of changing the target for reads.
    let config = sql_config(value)?;
    let tcp = tokio::net::TcpStream::connect_named(&config)
        .await
        .map_err(|_| anyhow::anyhow!(CONNECT))?;
    tcp.set_nodelay(true)
        .map_err(|_| anyhow::anyhow!(CONNECT))?;
    let mut client = tiberius::Client::connect(config, BudgetSocket::new(tcp).compat_write())
        .await
        .map_err(|_| anyhow::anyhow!(CONNECT))?;
    client
        .simple_query("SET LOCK_TIMEOUT 3000;SET TEXTSIZE 16384;")
        .await
        .map_err(sql_error)?
        .into_results()
        .await
        .map_err(sql_error)?;
    let mut stream = client.simple_query(sql).await.map_err(sql_error)?;
    let mut out = Rows::new();
    while let Some(item) = stream.try_next().await.map_err(sql_error)? {
        match item {
            tiberius::QueryItem::Metadata(metadata) => {
                if !out.columns(
                    metadata
                        .columns()
                        .iter()
                        .map(|c| mask.text(c.name()))
                        .collect(),
                ) {
                    break;
                }
            }
            tiberius::QueryItem::Row(row) => {
                if !out.row(row.into_iter().map(|v| sql_cell(v, &mask)).collect()) {
                    break;
                }
            }
        }
    }
    Ok(out.finish())
}
pub(super) async fn execute(
    engine: &str,
    value: &str,
    sql: &str,
    read_only: bool,
) -> Result<Value> {
    execute_inner(engine,value,sql,read_only).await.map_err(|error|{
        if !read_only&&error.to_string().contains("WF-DB-QUERY"){
            anyhow::anyhow!("SQL isteği hata verdi. Önceki adımlar sunucuda tamamlanmış olabilir; otomatik tekrar edilmedi. {error}")
        }else{error}
    })
}
async fn execute_inner(engine: &str, value: &str, sql: &str, read_only: bool) -> Result<Value> {
    validate(engine, value)?;
    if let Some(endpoint) = test_endpoint(value) {
        let address = format!(
            "http://127.0.0.1:{}{}",
            endpoint.port().unwrap(),
            endpoint.path()
        );
        let (sql, engine) = (sql.to_owned(), engine.to_owned());
        return tokio::task::spawn_blocking(move || -> Result<Value> {
            use std::io::Read;
            let response = reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|_| anyhow::anyhow!(CONNECT))?
                .post(address)
                .json(&json!({"sql":sql,"engine":engine,"readOnly":read_only}))
                .send()
                .map_err(|_| anyhow::anyhow!(CONNECT))?;
            if !response.status().is_success() {
                bail!(QUERY);
            }
            let mut bytes = Vec::new();
            response
                .take(128 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| anyhow::anyhow!(QUERY))?;
            if bytes.len() > 128 * 1024 {
                bail!(QUERY);
            }
            serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!(QUERY))
        })
        .await
        .map_err(|_| anyhow::anyhow!(QUERY))?;
    }
    let future = async {
        if engine == "sqlserver" {
            sql_server(value, sql, read_only).await
        } else {
            pg(value, sql, read_only).await
        }
    };
    tokio::time::timeout(Duration::from_secs(16),future).await.map_err(|_|anyhow::anyhow!(if read_only{"Database sorgusu zaman aşımına uğradı. WF-DB-TIMEOUT"}else{"Database sorgusu zaman aşımına uğradı. İşlemin sunucuda tamamlanıp tamamlanmadığı doğrulanamadı; otomatik tekrar edilmedi. WF-DB-TIMEOUT"}))?
}
struct Secrets(Vec<String>);
impl Secrets {
    fn new(engine: &str, connection: &str) -> Self {
        let mut secrets = vec![connection.to_owned()];
        if let Some(endpoint) = test_endpoint(connection) {
            secrets.push(endpoint.path().trim_start_matches('/').into());
        }
        if engine == "postgresql" {
            if let Ok(config) = tokio_postgres::Config::from_str(connection) {
                if let Some(password) = config.get_password() {
                    if let Ok(password) = std::str::from_utf8(password) {
                        if !password.is_empty() {
                            secrets.push(password.into());
                        }
                    }
                }
            }
        } else if let Ok(config) = connection_string::AdoNetString::from_str(connection) {
            for key in ["password", "pwd"] {
                if let Some(password) = config.get(key).filter(|p| !p.is_empty()) {
                    secrets.push(password.clone());
                }
            }
        }
        secrets.sort_by_key(|v| std::cmp::Reverse(v.len()));
        Self(secrets)
    }
    fn text(&self, value: &str) -> String {
        let mut text = value.to_owned();
        for secret in &self.0 {
            text = text.replace(secret, "[redacted]");
        }
        text
    }
    fn cell(&self, value: &str) -> Value {
        cell(&self.text(value))
    }
}
impl Drop for Secrets {
    fn drop(&mut self) {
        for value in &mut self.0 {
            unsafe {
                value.as_bytes_mut().fill(0);
            }
        }
    }
}
pub(super) fn redact(value: &mut Value, engine: &str, connection: &str) {
    fn walk(value: &mut Value, secrets: &Secrets) {
        match value {
            Value::String(s) => *s = secrets.text(s),
            Value::Array(a) => {
                for v in a {
                    walk(v, secrets);
                }
            }
            Value::Object(o) => {
                for v in o.values_mut() {
                    walk(v, secrets);
                }
            }
            _ => {}
        }
    }
    walk(value, &Secrets::new(engine, connection));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_storage_does_not_require_driver_or_tls_acceptance() {
        for (engine,value) in [
            ("sqlserver","Server=server.example.invalid;Integrated Security=true;TrustServerCertificate=true"),
            ("postgresql","host=server.example.invalid dbname=generated sslmode=disable"),
        ] {
            assert!(validate_saved(engine,value).is_ok());
            assert!(validate(engine,value).is_err(),"runtime connection checks remain enforced");
        }
        for value in ["","  ","generated\0connection"] {assert!(validate_saved("sqlserver",value).is_err());}
        assert!(validate_saved("sqlserver",&"x".repeat(1601)).is_err());
        assert!(validate_saved("unknown","generated").is_err());
    }
    #[test]
    fn credentials_never_disable_tls_or_appear_in_validation_errors() {
        let generated = crate::core::id();
        let sql=format!("Server=server.example.invalid;User ID=generated;Password={generated};TrustServerCertificate=true");
        assert!(validate("sqlserver", &sql).is_err());
        assert!(!validate("sqlserver", &sql)
            .unwrap_err()
            .to_string()
            .contains(&generated));
        assert!(validate(
            "postgresql",
            &format!("host=server.example.invalid password={generated} sslmode=disable")
        )
        .is_err());
        let value = format!("host=server.example.invalid password={generated} sslmode=require");
        let mut reflected = json!({"v":generated,"dsn":value});
        redact(&mut reflected, "postgresql", &value);
        assert_eq!(reflected, json!({"v":"[redacted]","dsn":"[redacted]"}));
        for value in [
            "workflow-test-db://example.invalid:9/invalid",
            "not a connection",
        ] {
            assert!(validate("postgresql", value).is_err());
        }
    }
    #[test]
    fn result_limits_are_global_across_result_sets() {
        let mut out = Rows::new();
        assert!(out.columns(vec!["generated".into()]));
        for _ in 0..MAX_ROWS {
            assert!(out.row(vec![json!("generated")]));
        }
        assert!(!out.row(vec![Value::Null]));
        assert_eq!(out.finish()["truncated"], true);
        let mut out = Rows::new();
        assert!(!out.columns((0..129).map(|i| i.to_string()).collect()));
    }
    #[test]
    fn redaction_precedes_truncation_and_nulls_keep_their_type() {
        let password = crate::core::id();
        let dsn = format!("host=server.example.invalid password={password}");
        let secrets = Secrets::new("postgresql", &dsn);
        let long = format!("{}{} trailing", "x".repeat(4090), password);
        let value = secrets.cell(&long);
        assert_eq!(value["truncated"], true);
        assert!(!value["text"].as_str().unwrap().contains(&password[..6]));
        assert_eq!(
            sql_cell(tiberius::ColumnData::Numeric(None), &secrets),
            Value::Null
        );
        assert_eq!(
            sql_cell(tiberius::ColumnData::DateTime(None), &secrets),
            Value::Null
        );
    }
}
