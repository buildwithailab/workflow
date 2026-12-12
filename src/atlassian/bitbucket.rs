//! Bounded, read-only Bitbucket Data Center requests through the saved connection.
use super::*;

fn segment(value: &Value) -> Result<&str> {
    let s = value.as_str().unwrap_or("");
    if s.is_empty()
        || s.len() > 128
        || s == "."
        || s == ".."
        || !s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-~".contains(&b))
    {
        bail!("Proje veya depo anahtarı geçersiz.");
    }
    Ok(s)
}
fn repository(args: &Value) -> Result<String> {
    Ok(format!(
        "rest/api/1.0/projects/{}/repos/{}",
        segment(&args["project"])?,
        segment(&args["repository"])?
    ))
}
fn pull_request(args: &Value) -> Result<String> {
    let id = args["pullRequestId"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .context("Birleştirme isteği kimliği geçersiz.")?;
    Ok(format!("{}/pull-requests/{id}", repository(args)?))
}
fn repo(v: &Value) -> Value {
    json!({"project":text(&v["project"]["key"],128),"repository":text(&v["slug"],128),"name":text(&v["name"],240)})
}
fn reference(v: &Value) -> Value {
    json!({"branch":text(&v["displayId"],240),"commit":text(&v["latestCommit"],80),"repository":repo(&v["repository"])})
}
fn pr(v: &Value) -> Value {
    json!({"id":v["id"].as_u64(),"version":v["version"].as_u64(),"title":text(&v["title"],1000),"state":text(&v["state"],40),"from":reference(&v["fromRef"]),"to":reference(&v["toRef"])})
}
fn page(v: &Value, start: u64, map: fn(&Value) -> Value) -> Result<Value> {
    let rows = page_list(v, "values")?;
    let last = v["isLastPage"].as_bool().context(RESPONSE)?;
    let next = if last {
        None
    } else {
        Some(
            v["nextPageStart"]
                .as_u64()
                .filter(|n| *n > start && *n <= 100000)
                .context(RESPONSE)?,
        )
    };
    Ok(json!({"items":rows.iter().map(map).collect::<Vec<_>>(),"nextStart":next}))
}
fn diff_path(value: &Value) -> Result<String> {
    let s = value.as_str().unwrap_or("");
    if s.is_empty()
        || s.len() > 1024
        || s.contains('\\')
        || s.contains(':')
        || s.chars().any(char::is_control)
        || s.split('/').any(|p| p.is_empty() || p == "." || p == "..")
        || crate::sharing::sensitive_name(std::path::Path::new(s))
    {
        bail!("Dosya yolu geçersiz veya hassas içerik kapsamı dışında.");
    }
    // Encode every segment: a path can never supply a query, fragment or destination.
    let mut url = Url::parse("https://encoding.invalid/").unwrap();
    {
        let mut parts = url.path_segments_mut().unwrap();
        parts.clear();
        parts.extend(s.split('/'));
    }
    Ok(url.path().trim_start_matches('/').to_owned())
}
pub(super) fn verify(saved: &ServiceRead<'_>) -> Result<()> {
    // Unlike public repository/application endpoints, /users requires authentication.
    // Do not retain or expose the returned directory entry.
    let v = get(saved, "rest/api/1.0/users", &[("limit", "1".into())])?;
    if !v["values"].is_array()
        || v["values"].as_array().unwrap().len() > 1
        || !v["isLastPage"].is_boolean()
    {
        bail!(RESPONSE);
    }
    Ok(())
}
pub(super) fn read(saved: &ServiceRead<'_>, method: &str, args: &Value) -> Result<Value> {
    let start = page_number(&args["start"])?;
    let pagination = [("start", start.to_string()), ("limit", "20".into())];
    match method {
        "bitbucket_list_repositories" => {
            let endpoint = if args["project"].is_null() {
                "rest/api/1.0/repos".to_owned()
            } else {
                format!("rest/api/1.0/projects/{}/repos", segment(&args["project"])?)
            };
            let mut query = pagination.to_vec();
            if !args["query"].is_null() {
                query.push(("name", search_query(args, "query")?));
            }
            page(&get(saved, &endpoint, &query)?, start, repo)
        }
        "bitbucket_list_pull_requests" => {
            let state = args["state"].as_str().unwrap_or("OPEN");
            if !matches!(state, "OPEN" | "MERGED" | "DECLINED" | "ALL") {
                bail!("Birleştirme isteği durumu geçersiz.");
            }
            let mut query = pagination.to_vec();
            query.push(("state", state.into()));
            page(
                &get(
                    saved,
                    &format!("{}/pull-requests", repository(args)?),
                    &query,
                )?,
                start,
                pr,
            )
        }
        "bitbucket_read_pull_request" => {
            let v = get(saved, &pull_request(args)?, &[])?;
            if v["id"] != args["pullRequestId"]
                || !v["fromRef"].is_object()
                || !v["toRef"].is_object()
            {
                bail!(RESPONSE);
            }
            let mut out = pr(&v);
            out["description"] = json!(text(&v["description"], 20000));
            out["author"] = person(&v["author"]["user"]);
            out["reviewers"]=json!(v["reviewers"].as_array().into_iter().flatten().take(30).map(|r|json!({"name":text(&r["user"]["displayName"],160),"status":text(&r["status"],40)})).collect::<Vec<_>>());
            Ok(out)
        }
        "bitbucket_pull_request_changes" => page(
            &get(
                saved,
                &format!("{}/changes", pull_request(args)?),
                &pagination,
            )?,
            start,
            |v| json!({"path":text(&v["path"]["toString"],1024),"sourcePath":text(&v["srcPath"]["toString"],1024),"type":text(&v["type"],40)}),
        ),
        "bitbucket_read_pull_request_diff" => {
            let path = diff_path(&args["path"])?;
            let v = get(
                saved,
                &format!("{}/diff/{path}", pull_request(args)?),
                &[("contextLines", "3".into())],
            )?;
            let diffs = v["diffs"]
                .as_array()
                .filter(|a| a.len() <= 2)
                .context(RESPONSE)?;
            // Keep only review text. Never forward arbitrary server properties or secret-looking hunks.
            let mut remaining = 20000usize;
            let mut truncated = v["truncated"] == true;
            let mut binary = false;
            let mut chunks = Vec::new();
            for diff in diffs {
                let source = diff["source"]["toString"].as_str();
                let destination = diff["destination"]["toString"].as_str();
                if source != args["path"].as_str() && destination != args["path"].as_str() {
                    bail!(RESPONSE);
                }
                for path in [source, destination].into_iter().flatten() {
                    diff_path(&json!(path))?;
                }
                binary |= diff["binary"] == true;
                truncated |= diff["truncated"] == true;
                truncated |= diff["hunks"].as_array().is_some_and(|a| a.len() > 100);
                for h in diff["hunks"].as_array().into_iter().flatten().take(100) {
                    truncated |= h["truncated"] == true;
                    truncated |= h["segments"].as_array().is_some_and(|a| a.len() > 100);
                    for seg in h["segments"].as_array().into_iter().flatten().take(100) {
                        for line in seg["lines"].as_array().into_iter().flatten() {
                            let raw = line["line"].as_str().unwrap_or("");
                            if crate::sharing::contains_credentials(raw.as_bytes()) {
                                bail!("Fark görünümü hassas veri içerebilir; içerik modele iletilmedi.");
                            }
                            let content = text(&line["line"], remaining);
                            let count = content.chars().count();
                            truncated |= count < raw.chars().count();
                            if remaining == 0 {
                                truncated = true;
                                break;
                            }
                            remaining -= count.max(1).min(remaining);
                            chunks.push(json!({"type":text(&seg["type"],40),"oldLine":line["source"].as_u64(),"newLine":line["destination"].as_u64(),"text":content}));
                        }
                    }
                }
            }
            Ok(json!({"path":args["path"],"lines":chunks,"truncated":truncated,"binary":binary}))
        }
        _ => bail!(INVALID),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destinations_and_pagination_are_bounded() {
        for bad in ["..", "../repo", "a?redirect=x", "a#fragment", "a%2fb", ""] {
            assert!(segment(&json!(bad)).is_err());
        }
        assert!(segment(&json!("~personal-user")).is_ok());
        for bad in [
            "../file",
            "/file",
            "a//b",
            ".env",
            "dir/credentials.json",
            "C:/file",
        ] {
            assert!(diff_path(&json!(bad)).is_err());
        }
        assert_eq!(
            diff_path(&json!("src/file name.rs")).unwrap(),
            "src/file%20name.rs"
        );
        let result = page(
            &json!({"values":[],"isLastPage":false,"nextPageStart":71}),
            20,
            repo,
        )
        .unwrap();
        assert_eq!(result["nextStart"], 71);
        for v in [
            json!({"values":[],"isLastPage":false,"nextPageStart":20}),
            json!({"values":[],"isLastPage":false}),
            json!({"values":[]}),
        ] {
            assert!(page(&v, 20, repo).is_err());
        }
    }
}
