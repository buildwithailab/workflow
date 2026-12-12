//! Fortify SSC: fixed read endpoints, bounded results, no scan/upload/audit actions.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
pub(super) fn normalize_token(value: &str) -> String {
    if uuid::Uuid::parse_str(value).is_ok() {
        STANDARD.encode(value)
    } else {
        value.into()
    }
}
pub(super) fn reflects_decoded_token(bytes: &[u8], token: &str) -> bool {
    STANDARD.decode(token).is_ok_and(|decoded| {
        !decoded.is_empty() && bytes.windows(decoded.len()).any(|part| part == decoded)
    })
}
pub(super) fn redact_token(value: &mut Value, token: &str) {
    if let Ok(decoded) = STANDARD.decode(token) {
        if let Ok(decoded) = std::str::from_utf8(&decoded) {
            if !decoded.is_empty() {
                redact(value, decoded);
            }
        }
    }
}
fn request(saved: &ServiceRead<'_>, endpoint: &str, query: &[(&str, String)]) -> Result<Value> {
    get_authorized(saved, endpoint, query, "FortifyToken")
}
pub(super) fn verify(saved: &ServiceRead<'_>) -> Result<()> {
    let value = request(
        saved,
        "api/v1/projectVersions",
        &[
            ("limit", "1".into()),
            ("start", "0".into()),
            ("fields", "id".into()),
        ],
    )?;
    if !value["data"].is_array() || value["data"].as_array().unwrap().len() > 1 {
        bail!(RESPONSE);
    }
    Ok(())
}
fn number(args: &Value, key: &str) -> Result<u64> {
    args[key]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .context("Fortify kimliği geçersiz.")
}
fn page(value: &Value, start: u64, map: fn(&Value) -> Value) -> Result<Value> {
    let rows = page_list(value, "data")?;
    let next = value["count"]
        .as_u64()
        .map_or(rows.len() == 20, |n| n > start + rows.len() as u64);
    Ok(
        json!({"items":rows.iter().map(map).collect::<Vec<_>>(),"nextStart":next.then_some(start+20)}),
    )
}
fn issue(value: &Value) -> Value {
    json!({"id":value["id"].as_u64(),"instance":text(&value["issueInstanceId"],160),"name":text(&value["issueName"],800),"file":text(&value["fullFileName"],1000),"line":value["lineNumber"].as_u64(),"severity":value["severity"].as_f64(),"priority":text(&value["friority"],80),"kingdom":text(&value["kingdom"],160),"analyzer":text(&value["analyzer"],160),"suppressed":value["suppressed"].as_bool(),"removed":value["removed"].as_bool()})
}
pub(super) fn read(saved: &ServiceRead<'_>, method: &str, args: &Value) -> Result<Value> {
    match method {
        "fortify_list_versions" => {
            let start = page_number(&args["start"])?;
            let mut query = vec![
                ("start", start.to_string()),
                ("limit", "20".into()),
                ("fields", "id,name,project".into()),
            ];
            if args.get("query").is_some_and(|v| !v.is_null()) {
                query.push(("q", search_query(args, "query")?));
            }
            page(
                &request(saved, "api/v1/projectVersions", &query)?,
                start,
                |v| json!({"id":v["id"].as_u64(),"name":text(&v["name"],400),"application":text(&v["project"]["name"],400),"applicationId":v["project"]["id"].as_u64()}),
            )
        }
        "fortify_read_issues" => {
            let id = number(args, "versionId")?;
            let start = page_number(&args["start"])?;
            page(
                &request(
                    saved,
                    &format!("api/v1/projectVersions/{id}/issues"),
                    &[("start", start.to_string()), ("limit", "20".into())],
                )?,
                start,
                issue,
            )
        }
        "fortify_read_issue" => {
            let id = number(args, "issueId")?;
            let value = request(saved, &format!("api/v1/issueDetails/{id}"), &[])?;
            let item = value["data"].as_object().context(RESPONSE)?;
            let item = Value::Object(item.clone());
            let mut result = issue(&item);
            result["id"] = json!(id);
            result["description"] = json!(plain_html(item["detail"].as_str().unwrap_or("")));
            result["recommendation"] = json!(plain_html(item["tips"].as_str().unwrap_or("")));
            Ok(result)
        }
        _ => bail!(INVALID),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn token_formats_and_references_are_bounded() {
        let raw = crate::core::id();
        let encoded = normalize_token(&raw);
        assert_eq!(STANDARD.decode(&encoded).unwrap(), raw.as_bytes());
        assert_eq!(normalize_token(&encoded), encoded);
        let mut reflected = json!({"text":raw, (raw.clone()): "example"});
        let binary = [b"\xff".as_slice(), raw.as_bytes(), b"\0"].concat();
        assert!(reflects_decoded_token(&binary, &encoded));
        assert!(!reflects_decoded_token(b"ordinary data", &encoded));
        redact_token(&mut reflected, &encoded);
        assert_eq!(reflected["text"], "[redacted]");
        assert!(!reflected.to_string().contains(&raw));
        for v in [json!(-1), json!(0), json!("../other"), json!(u64::MAX)] {
            assert!(number(&json!({"issueId":v}), "issueId").is_err());
        }
    }
}
