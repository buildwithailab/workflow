//! Explicit, bounded SonarQube Server read APIs. No arbitrary URLs or POSTs.
use super::*;
pub(super) fn verify(saved: &ServiceRead<'_>) -> Result<()> {
    if get(saved, "api/authentication/validate", &[])?["valid"] != true {
        bail!("Token geçersiz veya süresi dolmuş. Bağlantıyı yeniden kaydet.");
    }
    Ok(())
}
fn argument(args: &Value, key: &str) -> Result<String> {
    let value = string(args, key)?;
    if value.trim().is_empty() || value.len() > 400 || value.chars().any(char::is_control) {
        bail!("SonarQube sorgu değeri geçersiz.");
    }
    Ok(value.into())
}
pub(super) fn read(saved: &ServiceRead<'_>, method: &str, args: &Value) -> Result<Value> {
    let start = page_number(&args["start"])?;
    if start % 20 != 0 {
        bail!("SonarQube sayfa konumu geçersiz.");
    }
    let page = start / 20 + 1;
    let mut query = vec![("p", page.to_string()), ("ps", "20".into())];
    if let Some(branch) = args.get("branch").filter(|v| !v.is_null()) {
        let _ = branch;
        query.push(("branch", argument(args, "branch")?));
    }
    match method {
        "sonarqube_list_projects" => {
            query.push(("qualifiers", "TRK".into()));
            if args.get("query").is_some_and(|v| !v.is_null()) {
                query.push(("q", argument(args, "query")?));
            }
            let value = get(saved, "api/components/search", &query)?;
            let rows = page_list(&value, "components")?;
            Ok(
                json!({"items":rows.iter().map(|v|json!({"key":text(&v["key"],400),"name":text(&v["name"],400)})).collect::<Vec<_>>(),"nextStart":(value["paging"]["total"].as_u64().is_some_and(|n|n>start+rows.len() as u64)).then_some(start+20)}),
            )
        }
        "sonarqube_read_issues" => {
            query.push(("componentKeys", argument(args, "project")?));
            let value = get(saved, "api/issues/search", &query)?;
            let rows = page_list(&value, "issues")?;
            Ok(
                json!({"items":rows.iter().map(|v|json!({"key":text(&v["key"],160),"rule":text(&v["rule"],160),"severity":text(&v["severity"],40),"status":text(&v["status"],40),"message":text(&v["message"],2000),"component":text(&v["component"],600),"line":v["line"].as_u64()})).collect::<Vec<_>>(),"nextStart":(value["paging"]["total"].as_u64().is_some_and(|n|n>start+rows.len() as u64)).then_some(start+20)}),
            )
        }
        "sonarqube_quality_gate" => {
            let mut query = vec![("projectKey", argument(args, "project")?)];
            if args.get("branch").is_some_and(|v| !v.is_null()) {
                query.push(("branch", argument(args, "branch")?));
            }
            let value = get(saved, "api/qualitygates/project_status", &query)?;
            let gate = &value["projectStatus"];
            if !gate["status"].is_string() {
                bail!(RESPONSE);
            }
            let rows = gate["conditions"]
                .as_array()
                .filter(|r| r.len() <= 100)
                .context(RESPONSE)?;
            Ok(
                json!({"status":text(&gate["status"],40),"conditions":rows.iter().map(|v|json!({"status":text(&v["status"],40),"metric":text(&v["metricKey"],160),"actual":text(&v["actualValue"],80),"threshold":text(&v["errorThreshold"],80),"comparator":text(&v["comparator"],16)})).collect::<Vec<_>>()}),
            )
        }
        _ => bail!(INVALID),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parameters_are_values_not_authenticated_urls() {
        assert!(argument(&json!({"project":""}), "project").is_err());
        assert!(argument(&json!({"project":"line\nbreak"}), "project").is_err());
        assert_eq!(
            argument(&json!({"project":"group:generated/name"}), "project").unwrap(),
            "group:generated/name"
        );
        let saved = Connection {
            base: "https://server.example.invalid/sonar/".into(),
            token: crate::core::id(),
            revision: crate::core::id(),
        };
        let saved = ServiceRead { connection: &saved, before_send: &|| Ok(()) };
        assert!(read(
            &saved,
            "sonarqube_read_issues",
            &json!({"start":1,"project":"generated"})
        )
        .is_err());
        assert!(read(&saved, "unrecognized", &json!({})).is_err());
    }
}
