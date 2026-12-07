//! Explicit deletion of Workflow records and their own files. Never accepts a
//! filesystem path from the UI and never deletes a source project or Git branch.
use crate::{core::{hash, safe_path, string, Core}, workspace_cleanup};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::atomic::Ordering};

struct Selection { project: Value, sessions: Vec<Value>, scope: String, folder: Value }
impl Selection {
    fn ids(&self) -> BTreeSet<String> {
        self.sessions.iter().filter_map(|s| s["id"].as_str().map(str::to_owned)).collect()
    }
    fn revision(&self) -> Result<String> {
        // Process shutdown changes run/timing fields. Scope, conversation and
        // workspace identities must still match the user's confirmation.
        let identities: Vec<_> = self.sessions.iter().map(|s| json!([
            s["id"],s["projectId"],s["folderId"],s["name"],s["directory"],s["workspaceKind"],
            s["archived"],s["archivedFromDirectory"],s["conversationId"],s["provider"],s["accountId"]
        ])).collect();
        Ok(hash(&serde_json::to_vec(&json!([self.scope,self.folder,self.project["id"],
            self.project["name"],self.project["directory"],identities]))?))
    }
}

fn select(db: &Value, args: &Value) -> Result<Selection> {
    let scope = string(args,"scope")?;
    if !matches!(scope,"session"|"folder"|"project") { bail!("Silme kapsamı geçersiz."); }
    let project = db["projects"].as_array().context("Proje kayıtları geçersiz.")?.iter()
        .find(|p| p["id"]==args["projectId"]).context("Proje bulunamadı")?.clone();
    let folder = if scope=="folder" {
        crate::session_folders::folder_id(&project,args.get("folderId").context("Oturum klasörü seç.")?)?
    } else { Value::Null };
    let sessions: Vec<_> = db["sessions"].as_array().context("Oturum kayıtları geçersiz.")?.iter()
        .filter(|s| s["projectId"]==project["id"] && match scope {
            "session" => s["id"]==args["id"],
            "folder" => s["folderId"]==folder,
            _ => true,
        }).cloned().collect();
    if scope=="session" && sessions.len()!=1 { bail!("Oturum bulunamadı"); }
    for value in std::iter::once(&project).chain(sessions.iter()) {
        let key=string(value,"id")?;
        if !uuid::Uuid::parse_str(key).is_ok_and(|id|id.to_string()==key) { bail!("Kayıt kimliği geçersiz."); }
    }
    Ok(Selection {project,sessions,scope:scope.into(),folder})
}

fn idle(core: &Core, ids: &BTreeSet<String>, admission: bool) -> Result<()> {
    // An exited terminal may still be flushing its transcript. Do not unlink
    // files until the drain has left the terminal registry too.
    if core.terms.lock().unwrap().keys().any(|id|ids.contains(id)) {
        bail!("Önce seçili oturumları durdur ve terminal kapanışının tamamlanmasını bekle.");
    }
    #[cfg(any(windows,target_os="macos"))]
    if ids.iter().any(|id|core.previews.running(id)) { bail!("Önce seçili önizlemeleri durdur."); }
    if admission && core.browser_opening.load(Ordering::SeqCst)!=0 {
        bail!("Tarayıcı işleminin bitmesini bekle ve yeniden dene.");
    }
    if core.browsers.lock().unwrap().pages.values().any(|p|ids.contains(&p.session)) {
        bail!("Önce seçili oturumların tarayıcı sekmelerini kapat.");
    }
    Ok(())
}

fn artifact_paths(core: &Core, selection: &Selection) -> Result<Vec<String>> {
    let mut paths=Vec::new();
    for session in &selection.sessions {
        let id=string(session,"id")?;
        for relative in [format!("transcripts/{id}.ansi"),format!("attachments/{id}"),
            format!("leases/{id}.json"),format!("leases/{id}-mcp.json"),format!("leases/{id}.mcp-status.json"),
            format!("browser-traces/{}.json",hash(id.as_bytes())),format!("browser-traces/{}.previous",hash(id.as_bytes()))] {
            paths.push(relative);
        }
        if session["workspaceKind"]=="direct" {
            let relative=format!("workspaces/{id}");
            // A direct session's app slot contains baseline/instruction data,
            // never its source tree. Unexpected workspace files are preserved.
            if safe_path(&core.directory,&format!("{relative}/files"))?.try_exists()? {
                bail!("Doğrudan oturumun veri klasöründe beklenmeyen proje dosyaları var. Dosyalar korundu.");
            }
            paths.push(relative);
        }
    }
    if selection.scope=="project" { paths.push(format!("project-instructions/{}.md",string(&selection.project,"id")?)); }
    Ok(paths)
}

fn forget(db: &mut Value, selected: &Selection) {
    let ids=selected.ids();
    db["sessions"].as_array_mut().unwrap().retain(|s|!s["id"].as_str().is_some_and(|id|ids.contains(id)));
    for key in ["links","jobs"] {
        if let Some(items)=db[key].as_array_mut() {
            items.retain(|item|!["source","target"].iter().any(|field|item[*field].as_str().is_some_and(|id|ids.contains(id))));
        }
    }
    if let Some(items)=db["verifications"].as_object_mut() { items.retain(|id,_|!ids.contains(id)); }
    if selected.scope=="project" {
        db["projects"].as_array_mut().unwrap().retain(|p|p["id"]!=selected.project["id"]);
        if let Some(items)=db["databaseConnections"].as_array_mut() {
            for item in items { if let Some(projects)=item["projectIds"].as_array_mut() {projects.retain(|p|*p!=selected.project["id"]);} }
        }
    } else if selected.scope=="folder" {
        if let Some(project)=db["projects"].as_array_mut().unwrap().iter_mut().find(|p|p["id"]==selected.project["id"]) {
            if selected.folder.is_null() {project["generalFolderHidden"]=json!(true);}
            else if let Some(folders)=project["sessionFolders"].as_array_mut() {folders.retain(|f|f["id"]!=selected.folder);}
        }
    }
}

// Called under the DB mutex when a binding changes. A long provider RPC must
// not hold the global operations lock, but no new view may bind to a conversation
// whose deletion has already been admitted durably.
fn account(session:&Value)->&str {session["accountId"].as_str().unwrap_or(crate::accounts::DEFAULT)}

fn physical_location(path:&std::path::Path)->Result<std::path::PathBuf> {
    if !path.is_absolute() {bail!("Sağlayıcı hesap konumu doğrulanamadı.");}
    match dunce::canonicalize(path) {
        Ok(path)=>Ok(path),
        Err(error) if error.kind()==std::io::ErrorKind::NotFound=>{
            let parent=path.parent().context("Sağlayıcı hesap konumu doğrulanamadı.")?;
            let name=path.file_name().context("Sağlayıcı hesap konumu doğrulanamadı.")?;
            Ok(physical_location(parent)?.join(name))
        }
        Err(error)=>Err(error).context("Sağlayıcı hesap konumu doğrulanamadı."),
    }
}
fn same_profile(data:&std::path::Path,db:&Value,left:&Value,right:&Value)->Result<bool> {
    if account(left)==account(right) {return Ok(true);}
    let provider=string(left,"provider")?;
    let location=|session:&Value|->Result<std::path::PathBuf> {
        let profile=crate::accounts::Profile::for_history_in(data,db,provider,&session["accountId"])?;
        physical_location(&profile.config_dir())
    };
    Ok(location(left)?==location(right)?)
}
fn check_binding_with(db:&Value,previous:&Value,next:&Value,same:impl Fn(&Value,&Value)->Result<bool>)->Result<()> {
    if ["provider","accountId","conversationId"].iter().all(|key|previous[*key]==next[*key]) {return Ok(());}
    if previous["workspaceCleanupPending"]==true {bail!("Oturum silme işlemi tamamlanmadı. Önce silme işlemini tamamla.");}
    let Some(thread)=next["conversationId"].as_str().filter(|id|!id.is_empty()) else {return Ok(());};
    for pending in db["sessions"].as_array().context("Oturum kayıtları geçersiz.")? {
        if pending["workspaceCleanupPending"]!=true || pending["provider"]!=next["provider"] {continue;}
        let protected=pending["conversationId"]==thread || pending["providerHistoryDeleteIds"].as_array().is_some_and(|ids|ids.iter().any(|id|id==thread));
        if protected && same(pending,next)? {bail!("Bu konuşmanın silme işlemi sürüyor. Başka bir oturuma bağlanamaz.");}
    }
    Ok(())
}
pub(crate) fn check_binding(data:&std::path::Path,db:&Value,previous:&Value,next:&Value)->Result<()> {
    check_binding_with(db,previous,next,|a,b|same_profile(data,db,a,b))
}
pub(crate) fn check_shared_conversations(data:&std::path::Path,db:&Value,selected:&BTreeSet<String>,session:&Value,threads:&BTreeSet<String>)->Result<()> {
    for other in db["sessions"].as_array().context("Oturum kayıtları geçersiz.")? {
        if selected.contains(other["id"].as_str().unwrap_or_default()) || other["provider"]!=session["provider"] {continue;}
        if other["conversationId"].as_str().is_some_and(|id|threads.contains(id)) && same_profile(data,db,session,other)? {
            return Err(crate::provider_history_delete::shared_rejection());
        }
    }
    Ok(())
}

pub(crate) fn dispatch(core: &Core, action: &str, args: &Value) -> Result<Value> {
    let selection=select(&core.db.lock().unwrap(),args)?;
    let ids=selection.ids();
    if action=="preview" {
        let active=core.terms.lock().unwrap();
        return Ok(json!({"revision":selection.revision()?,"sessions":selection.sessions.iter().map(|s|json!({"id":s["id"],"name":s["name"]})).collect::<Vec<_>>(),
            "isolated":selection.sessions.iter().filter(|s|matches!(s["workspaceKind"].as_str(),Some("copy"|"worktree"))).count(),
            "running":ids.iter().filter(|id|active.contains_key(*id)).count()}));
    }
    if action!="delete" || args["confirmation"]!="DELETE" {bail!("Kalıcı silme onayı gerekli.");}
    if args["revision"]!=selection.revision()? {bail!("Silinecek kayıtlar değişti. Listeyi yeniden aç ve onayla.");}
    let progress=|stage: &str| core.emit("record-delete",json!({"revision":args["revision"],"stage":stage}));
    progress("Silinecek dosyalar kontrol ediliyor…");
    let plan=workspace_cleanup::plan_selected(core,&ids)?;
    let mut roots=plan.roots();
    roots.push(std::path::PathBuf::from(string(&selection.project,"directory")?));
    progress("Depo işlemleri kontrol ediliyor…");
    let repository=core.repository_operations.try_lock(&roots)?;
    let artifacts=workspace_cleanup::artifacts(core,&plan,&artifact_paths(core,&selection)?)?;
    let _operation=core.operations.lock().unwrap();
    repository.validate(&roots)?;
    let current=select(&core.db.lock().unwrap(),args)?;
    if current.revision()?!=selection.revision()? {bail!("Silinecek kayıtlar değişti. Listeyi yeniden aç ve onayla.");}
    idle(core,&ids,true)?;
    let selection={
        let mut db=core.db.lock().unwrap();
        let current=select(&db,args)?;
        if current.revision()?!=selection.revision()? {bail!("Silinecek kayıtlar değişti. Listeyi yeniden aç ve onayla.");}
        // Validate all known bindings atomically before publishing deletion state.
        // A shared-history refusal is read-only and must leave the session usable.
        for session in &current.sessions {
            if let Some(thread)=session["conversationId"].as_str().filter(|id|!id.is_empty()) {
                check_shared_conversations(&core.directory,&db,&ids,session,&BTreeSet::from([thread.to_owned()]))?;
            }
        }
        let mut pending=db.clone();
        for session in pending["sessions"].as_array_mut().unwrap() {
            if session["id"].as_str().is_some_and(|id|ids.contains(id)) {session["workspaceCleanupPending"]=json!(true);}
        }
        // If disk removal is interrupted, preserve discoverable records and
        // prevent a terminal from reopening a partially removed workspace.
        core.save_workspace(&pending)?; *db=pending;
        current
    };
    for id in &ids {core.sharing_reviews.lock().unwrap().invalidate(id);}
    // Traversal and physical removal may be slow. Only this repository stays
    // locked; terminals and saves in unrelated projects must remain usable.
    drop(_operation);
    let removed=(|| -> Result<()> {
        progress("Sağlayıcı konuşma geçmişi siliniyor…");
        if let Err(error)=crate::provider_history_delete::remove(core,&selection.sessions) {
            // Typed shared rejection is returned only before any provider
            // mutation. Preserve older interrupted attempts and their receipts.
            if crate::provider_history_delete::is_shared_rejection(&error) {
                let _operation=core.operations.lock().unwrap();let mut db=core.db.lock().unwrap();
                if select(&db,args)?.revision()?==selection.revision()? {
                    let mut next=db.clone();
                    for original in selection.sessions.iter().filter(|s|s["workspaceCleanupPending"]!=true) {
                        if let Some(current)=next["sessions"].as_array_mut().unwrap().iter_mut().find(|s|s["id"]==original["id"]) {
                            for key in ["workspaceCleanupPending","providerHistoryDeleteIds","providerHistoryDeletePaths"] {
                                match original.get(key) {Some(value)=>{current[key]=value.clone();},None=>{current.as_object_mut().unwrap().remove(key);}}
                            }
                        }
                    }
                    core.save_workspace(&next)?;*db=next;
                }
            }
            return Err(error);
        }
        progress("Oturum dosyaları siliniyor…");
        workspace_cleanup::remove_selected(core,&plan,&ids)?;
        workspace_cleanup::remove_artifacts(core,&plan,&artifacts)?;
        let _operation=core.operations.lock().unwrap();
        // Pending sessions cannot admit browser opens after the first barrier.
        // An unrelated project's browser request must not fail a completed delete.
        idle(core,&ids,false)?;
        if select(&core.db.lock().unwrap(),args)?.revision()?!=selection.revision()? {
            bail!("Silinecek kayıtlar değişti. Listeyi yeniden aç ve onayla.");
        }
        progress("Workflow kayıtları kaldırılıyor…");
        let mut db=core.db.lock().unwrap();let mut next=db.clone();
        forget(&mut next,&selection);core.save_workspace(&next)?;*db=next;Ok(())
    })();
    *core.chat_log.lock().unwrap()=crate::chat::LogCache::default();
    core.session_usage.lock().unwrap().clear();
    core.browsers.lock().unwrap().clear_trace_cache();
    crate::notifications::forget_sessions(core,&ids);
    core.emit("workspace",core.snapshot());
    removed.map_err(|error|anyhow::anyhow!("Silme tamamlanamadı. Kayıtlar yeniden denemek için korundu; bazı oturum dosyaları kaldırılmış olabilir. {error:#}"))?;
    Ok(json!({"deleted":ids.len(),"state":core.snapshot()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check_binding(db:&Value,previous:&Value,next:&Value)->Result<()> {
        check_binding_with(db,previous,next,|a,b|Ok(account(a)==account(b)))
    }
    #[test]
    fn physical_profile_aliases_block_root_and_child_bindings_for_all_providers() {
        for provider in ["codex","claude","copilot"] {
            let root=std::env::temp_dir().join(format!("workflow-delete-alias-{}",crate::core::id()));fs_create(&root);
            let shared=physical_location(&root).unwrap();let thread=crate::core::id();let child=crate::core::id();
            let named=crate::core::id();let other=crate::core::id();
            let pending=json!({"id":crate::core::id(),"provider":provider,"accountId":null,"conversationId":thread,"providerHistoryDeleteIds":[child],"workspaceCleanupPending":true});
            let previous=json!({"id":crate::core::id(),"provider":provider,"accountId":named});let mut next=previous.clone();
            let db=json!({"sessions":[pending]});
            let same=|a:&Value,b:&Value|->Result<bool> {
                let resolve=|s:&Value|if account(s)==other {shared.join("different")}else{shared.clone()};
                Ok(physical_location(&resolve(a))?==physical_location(&resolve(b))?)
            };
            for id in [&thread,&child] {next["conversationId"]=json!(id);assert!(check_binding_with(&db,&previous,&next,&same).is_err());}
            next["accountId"]=json!(other);assert!(check_binding_with(&db,&previous,&next,&same).is_ok());
            std::fs::remove_dir(&root).unwrap();
        }
    }
    fn fs_create(path:&std::path::Path) {std::fs::create_dir(path).unwrap();}
    fn sample()->Value {
        let project=crate::core::id();let folder=crate::core::id();
        json!({"projects":[{"id":project,"directory":"generated","sessionFolders":[{"id":folder,"name":"Generated"}]}],
            "sessions":[{"id":crate::core::id(),"projectId":project,"folderId":null},{"id":crate::core::id(),"projectId":project,"folderId":folder,"archived":true}],"links":[],"jobs":[]})
    }
    #[test]
    fn folder_delete_includes_archived_sessions_and_hides_general() {
        let mut db=sample();let p=db["projects"][0]["id"].clone();
        let selected=select(&db,&json!({"scope":"folder","projectId":p,"folderId":null})).unwrap();
        assert_eq!(selected.sessions.len(),1);forget(&mut db,&selected);
        assert_eq!(db["sessions"].as_array().unwrap().len(),1);assert_eq!(db["projects"][0]["generalFolderHidden"],true);
        let selected=select(&db,&json!({"scope":"folder","projectId":p,"folderId":db["projects"][0]["sessionFolders"][0]["id"]})).unwrap();
        assert_eq!(selected.sessions[0]["archived"],true);forget(&mut db,&selected);
        assert!(db["sessions"].as_array().unwrap().is_empty());assert!(db["projects"][0]["sessionFolders"].as_array().unwrap().is_empty());
    }
    #[test]
    fn pending_delete_blocks_new_shared_bindings_without_locking_other_conversations() {
        for provider in ["codex","claude","copilot"] {
            let thread=crate::core::id();let id=crate::core::id();
            let pending=json!({"id":id,"provider":provider,"conversationId":thread,"workspaceCleanupPending":true});
            let db=json!({"sessions":[pending]});
            let previous=json!({"id":crate::core::id(),"provider":provider,"accountId":"default"});
            let mut next=previous.clone();next["conversationId"]=json!(thread);
            assert!(check_binding(&db,&previous,&next).is_err());
            next["conversationId"]=json!(crate::core::id());assert!(check_binding(&db,&previous,&next).is_ok());
            next["conversationId"]=json!(thread);next["accountId"]=json!(crate::core::id());assert!(check_binding(&db,&previous,&next).is_ok());
            let mut changed=db["sessions"][0].clone();changed["conversationId"]=json!(crate::core::id());
            assert!(check_binding(&db,&db["sessions"][0],&changed).is_err());
            assert!(check_binding(&db,&db["sessions"][0],&db["sessions"][0]).is_ok());
            let child=crate::core::id();let mut cascade=db.clone();
            cascade["sessions"][0]["providerHistoryDeleteIds"]=json!([child]);
            next["accountId"]=json!("default");next["conversationId"]=json!(child);
            assert!(check_binding(&cascade,&previous,&next).is_err());
            next["conversationId"]=json!(crate::core::id());assert!(check_binding(&cascade,&previous,&next).is_ok());
        }
    }
    #[test]
    fn confirmation_changes_with_membership_but_not_terminal_shutdown() {
        let mut db=sample();let args=json!({"scope":"project","projectId":db["projects"][0]["id"]});
        let before=select(&db,&args).unwrap().revision().unwrap();
        db["sessions"][0]["runId"]=json!(crate::core::id());db["sessions"][0]["workspaceCleanupPending"]=json!(true);
        assert_eq!(select(&db,&args).unwrap().revision().unwrap(),before);
        db["sessions"][0]["conversationId"]=json!(crate::core::id());
        assert_ne!(select(&db,&args).unwrap().revision().unwrap(),before);
    }
}
