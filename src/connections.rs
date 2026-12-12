//! A common, credential-free capability description for every provider.
use crate::core::*;
use anyhow::Result;
use serde_json::{json, Value};
use std::sync::Arc;
const SERVICES: &[(&str, &[&str])] = &[
    ("jira", &["jira_read_issue", "jira_search"]),
    ("confluence", &["confluence_search", "confluence_read_page"]),
    (
        "bitbucket",
        &[
            "bitbucket_list_repositories",
            "bitbucket_list_pull_requests",
            "bitbucket_read_pull_request",
            "bitbucket_pull_request_changes",
            "bitbucket_read_pull_request_diff",
        ],
    ),
    (
        "sonarqube",
        &[
            "sonarqube_list_projects",
            "sonarqube_read_issues",
            "sonarqube_quality_gate",
        ],
    ),
    (
        "fortify",
        &[
            "fortify_list_versions",
            "fortify_read_issues",
            "fortify_read_issue",
        ],
    ),
];
pub(crate) fn is_service_read(name: &str) -> bool {
    SERVICES.iter().any(|(_, tools)| tools.contains(&name))
}
pub(crate) fn services(status: &Value, rest: bool) -> Vec<Value> {
    SERVICES.iter().map(|(name, tools)| {
        let mut tools = tools.to_vec();
        if !rest && *name == "bitbucket" {
            tools.push("bitbucket_git_push");
        }
        tools.push("connection_request");
        json!({
            "service":name,
            "configured":status[*name]["configured"]==true,
            "unavailable":status[*name]["unavailable"]==true,
            "tools":tools,
            "apiMethods":["GET","HEAD","POST","PUT","PATCH","DELETE"],
            "permissions":"The saved token's server permissions apply. Workflow does not impose a read-only role.",
            "authentication":"workflow-vault-only"
        })
    }).collect()
}
pub(crate) async fn capabilities(core: &Arc<Core>, source: &str, run: &str) -> Result<Value> {
    crate::atlassian::check_session_access(core, source, run)?;
    let status = crate::atlassian::dispatch(core, "status", &json!({}))?;
    let db =
        crate::database::tool(core, source, run, "database_list_connections", &json!({})).await?;
    let mut services = services(&status, false);
    services.push(json!({"service":"database","configured":db["items"].as_array().is_some_and(|items|!items.is_empty()),"tools":["database_list_connections","database_schema","database_read","database_sql"],"permissions":"Each connection is restricted to this project and its explicitly selected permissions.","authentication":"workflow-vault-only"}));
    crate::atlassian::check_session_access(core, source, run)?;
    Ok(
        json!({"services":services,"credentialsExportSupported":false,"cliAuthenticationInherited":false,"writesRequireUserRequest":true,"gitPush":"Use bitbucket_git_push for an explicitly requested push to the configured Bitbucket server; never extract a token or assume a saved API token also authenticates a raw git command."}),
    )
}
