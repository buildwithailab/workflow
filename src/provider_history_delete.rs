//! Deletes only the explicitly bound local CLI conversation. No account-wide
//! purge, inferred conversation, source-project deletion, or retention promise.
use crate::{accounts::{Profile, DEFAULT}, core::{is_link, string, Core}, models::{Rpc,ThreadLookupError}};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, BTreeSet}, fs,
    path::{Path, PathBuf}, time::{Duration, Instant}};

const ERROR: &str = "Sağlayıcının yerel konuşma geçmişi güvenle silinemedi. Kayıt korundu; CLI sürümünü ve dosya erişimini kontrol edip yeniden dene.";
const SHARED: &str = "Bu konuşmayı seçilmeyen başka bir Workflow oturumu kullanıyor. Konuşmayı kullanan oturumları birlikte seç.";
#[derive(Debug)]
struct SharedConversation;
impl std::fmt::Display for SharedConversation {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {f.write_str(SHARED)}
}
impl std::error::Error for SharedConversation {}
pub(crate) fn shared_rejection()->anyhow::Error {SharedConversation.into()}
pub(crate) fn is_shared_rejection(e:&anyhow::Error)->bool {e.is::<SharedConversation>()}
const LIMIT: usize = 5000;
const TIME: Duration = Duration::from_secs(60);

fn account(session: &Value) -> &str { session["accountId"].as_str().unwrap_or(DEFAULT) }
fn uuid(value: &str) -> Result<()> {
    if !uuid::Uuid::parse_str(value).is_ok_and(|id| id.to_string()==value) { bail!(ERROR); }
    Ok(())
}
fn remaining(deadline: Instant) -> Result<()> {
    if Instant::now() >= deadline { bail!(ERROR); }
    Ok(())
}

// Every child component is inspected before traversal; directory links and
// Windows junctions are rejected even when they currently point inside the root.
fn checked(root: &Path, path: &Path) -> Result<bool> {
    let relative=path.strip_prefix(root).context(ERROR)?;
    if relative.components().any(|part| !matches!(part,std::path::Component::Normal(_))) {bail!(ERROR);}
    let mut current=root.to_path_buf();
    for part in std::iter::once(None).chain(relative.components().map(Some)) {
        if let Some(part)=part { current.push(part.as_os_str()); }
        match fs::symlink_metadata(&current) {
            Ok(m) if is_link(&m) => bail!(ERROR),
            Ok(m) if !m.is_dir() && current!=path => bail!(ERROR),
            Ok(_) => (),
            Err(e) if e.kind()==std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => bail!(ERROR),
        }
    }
    Ok(true)
}
fn root(profile: &Profile, core: &Core) -> Result<Option<PathBuf>> {
    let path=profile.config_dir();
    if !path.is_absolute() { bail!(ERROR); }
    // Named account parents are owned by Workflow; do not cross a replaced
    // accounts bucket into a different user's configuration.
    if (profile.directory.is_some() || path.starts_with(&core.directory)) && !checked(&core.directory,&path)? { return Ok(None); }
    let meta=match fs::symlink_metadata(&path) {
        Ok(m)=>m, Err(e) if e.kind()==std::io::ErrorKind::NotFound=>return Ok(None),
        Err(_)=>bail!(ERROR),
    };
    if is_link(&meta) || !meta.is_dir() { bail!(ERROR); }
    Ok(Some(dunce::canonicalize(path).context(ERROR)?))
}

#[derive(Clone)]
struct Binding { session: Value, provider: String, root: PathBuf, configured_root: PathBuf, thread: String }
fn shared(db: &Value, selected: &BTreeSet<String>, binding: &Binding,
    conversations: &BTreeSet<String>) -> Result<()> {
    for other in db["sessions"].as_array().context(ERROR)? {
        if selected.contains(other["id"].as_str().unwrap_or_default())
            || other["provider"]!=binding.provider
            || !other["conversationId"].as_str().is_some_and(|id|conversations.contains(id)) {continue;}
        if account(other)==account(&binding.session) { return Err(shared_rejection()); }
    }
    Ok(())
}

fn protect_shared(core:&Core,db:&Value,selected:&BTreeSet<String>,binding:&Binding,ids:&BTreeSet<String>)->Result<()> {
    shared(db,selected,binding,ids)?;
    let profile=Profile::for_history(core,&binding.provider,&binding.session["accountId"])?;
    if root(&profile,core)?.as_ref()!=Some(&binding.root) {bail!(ERROR);}
    for other in db["sessions"].as_array().context(ERROR)? {
        if selected.contains(other["id"].as_str().unwrap_or_default()) || other["provider"]!=binding.provider
            || !other["conversationId"].as_str().is_some_and(|id|ids.contains(id)) {continue;}
        let profile=Profile::for_history(core,&binding.provider,&other["accountId"])?;
        if root(&profile,core)?.as_ref()==Some(&binding.root) {return Err(shared_rejection());}
    }
    Ok(())
}

// Publish the exact cascade while holding the metadata mutex. Core's binding
// admission checks this durable marker, closing the last-check/RPC race without
// keeping a global lock across the provider process.
fn mark_cascade(data:&Path,db:&mut Value,selected:&BTreeSet<String>,binding:&Binding,ids:&BTreeSet<String>)->Result<bool> {
    crate::record_delete::check_shared_conversations(data,db,selected,&binding.session,ids)?;
    for id in ids {uuid(id)?;}
    let session=db["sessions"].as_array_mut().context(ERROR)?.iter_mut()
        .find(|s|s["id"]==binding.session["id"]).context(ERROR)?;
    if session["workspaceCleanupPending"]!=true || session["provider"]!=binding.provider
        || account(session)!=account(&binding.session) || session["conversationId"]!=binding.thread {bail!(ERROR);}
    let mut protected=ids.clone();
    if let Some(previous)=session["providerHistoryDeleteIds"].as_array() {
        for id in previous {let id=id.as_str().context(ERROR)?;uuid(id)?;protected.insert(id.to_owned());}
    }
    let value=json!(protected.into_iter().collect::<Vec<_>>());
    let changed=session["providerHistoryDeleteIds"]!=value;
    session["providerHistoryDeleteIds"]=value;Ok(changed)
}

// Refuse oversized/unrecognized directory trees before unlinking anything.
// Filesystem deletion itself never follows links and only uses paths derived
// from a validated UUID under the already pinned account root.
fn tree(root: &Path, path: &Path, deadline: Instant, count: &mut usize) -> Result<()> {
    walk_tree(root,path,deadline,count,0)
}
fn walk_tree(root: &Path, path: &Path, deadline: Instant, count: &mut usize, depth: usize) -> Result<()> {
    if depth>32 {bail!(ERROR);}
    remaining(deadline)?;
    if !checked(root,path)? {return Ok(());}
    *count+=1;if *count>LIMIT {bail!(ERROR);}
    let m=fs::symlink_metadata(path).context(ERROR)?;
    if m.is_file() {return Ok(());}
    if !m.is_dir() {bail!(ERROR);}
    for item in fs::read_dir(path).context(ERROR)? {
        walk_tree(root,&item.context(ERROR)?.path(),deadline,count,depth+1)?;
    }
    Ok(())
}
fn remove_tree(root:&Path,path:&Path,deadline:Instant,_count:&mut usize)->Result<()> {
    remaining(deadline)?;
    if !checked(root,path)? {return Ok(());}
    // std's directory remover does not traverse encountered directory links.
    // Revalidate the complete UUID subtree immediately before entering it.
    tree(root,path,deadline,&mut 0)?;
    fs::remove_dir_all(path).context(ERROR)?;
    Ok(())
}
fn validate_log(binding:&Binding,path:&Path)->Result<()> {
    if !checked(&binding.root,path)? {return Ok(());}
    if !fs::symlink_metadata(path).context(ERROR)?.is_file()
        || !crate::history::matches_bound_log(path,&binding.session,&binding.thread) {bail!(ERROR);}
    Ok(())
}

// History display tolerates unreadable entries and truncates large scans.
// Deletion must distinguish a missing log from an incomplete or ambiguous scan.
fn gemini_log(binding: &Binding, deadline: Instant) -> Result<Option<PathBuf>> {
    uuid(&binding.thread)?;
    let tmp = binding.root.join("tmp");
    if !checked(&binding.root, &tmp)? { return Ok(None); }
    let suffix = format!("-{}.jsonl", &binding.thread[..8]);
    let mut found = None;
    for bucket in fs::read_dir(&tmp).context(ERROR)? {
        remaining(deadline)?;
        let dir = bucket.context(ERROR)?.path();
        if !checked(&binding.root, &dir)? { bail!(ERROR); }
        if !fs::symlink_metadata(&dir).context(ERROR)?.is_dir() { continue; }
        let chats = dir.join("chats");
        if !checked(&binding.root, &chats)? { continue; }
        for entry in fs::read_dir(chats).context(ERROR)? {
            remaining(deadline)?;
            let file = entry.context(ERROR)?.path();
            let name = file.file_name().and_then(|n| n.to_str()).context(ERROR)?;
            if !name.starts_with("session-") || !name.ends_with(&suffix) { continue; }
            if !checked(&binding.root, &file)? || !fs::symlink_metadata(&file).context(ERROR)?.is_file() {
                bail!(ERROR);
            }
            // Two distinct UUIDs can share a short filename suffix.
            let id = crate::history::gemini_log_id(&file).context(ERROR)?;
            if id != binding.thread { continue; }
            validate_log(binding, &file)?;
            if found.replace(file).is_some() { bail!(ERROR); }
        }
    }
    Ok(found)
}

// Claude's official delete_session contract removes exactly this JSONL and
// sibling UUID directory. It does not purge the project or file-history tree.
fn claude(binding:&Binding,deadline:Instant)->Result<()> {
    let projects=binding.root.join("projects");
    if !checked(&binding.root,&projects)? {return Ok(());}
    let mut found=None;
    let mut count=0;
    for entry in fs::read_dir(&projects).context(ERROR)? {
        remaining(deadline)?;count+=1;if count>LIMIT {bail!(ERROR);}
        let directory=entry.context(ERROR)?.path();
        if !checked(&binding.root,&directory)? {continue;}
        if !fs::symlink_metadata(&directory).context(ERROR)?.is_dir() {continue;}
        let file=directory.join(format!("{}.jsonl",binding.thread));
        let subagents=directory.join(&binding.thread);
        if !checked(&binding.root,&file)? {
            // A retry may follow a successful JSONL unlink and interrupted
            // subagent removal. Only a matching project's bucket may be retried.
            if checked(&binding.root,&subagents)? {bail!(ERROR);}
            continue;
        }
        validate_log(binding,&file)?;
        if found.replace((file,subagents)).is_some() {bail!(ERROR);}
    }
    let Some((file,subagents))=found else{return Ok(());};
    tree(&binding.root,&subagents,deadline,&mut 0)?;
    validate_log(binding,&file)?;
    // Remove descendants first so an interrupted attempt retains the identity
    // evidence required for a safe retry. The final result matches SDK semantics.
    remove_tree(&binding.root,&subagents,deadline,&mut 0)?;
    validate_log(binding,&file)?;
    if checked(&binding.root,&file)? {fs::remove_file(file).context(ERROR)?;}
    Ok(())
}

trait Requests { fn call(&mut self,method:&str,params:Value)->Result<Value>; }
impl Requests for Rpc { fn call(&mut self,method:&str,params:Value)->Result<Value>{self.request(method,params)} }
fn request(rpc:&mut impl Requests,deadline:Instant,method:&str,params:Value)->Result<Value> {
    remaining(deadline)?;
    rpc.call(method,params).map_err(|_|anyhow::anyhow!(ERROR))
}
fn child_threads(rpc:&mut impl Requests,ancestor:&str,deadline:Instant)->Result<BTreeMap<String,Value>> {
    let mut out=BTreeMap::new();
    for archived in [false,true] {
        let mut cursor=Value::Null;let mut seen=BTreeSet::new();
        loop {
            let result=request(rpc,deadline,"thread/list",json!({"archived":archived,"limit":100,
                "ancestorThreadId":ancestor,"sourceKinds":["subAgentThreadSpawn"],"modelProviders":[],"cursor":cursor}))?;
            for thread in result["data"].as_array().context(ERROR)? {
                let id=string(thread,"id")?;uuid(id)?;
                let mut thread=thread.clone();
                if thread["parentThreadId"].as_str().is_none() {
                    thread["parentThreadId"]=thread["source"]["subAgent"]["thread_spawn"]["parent_thread_id"].clone();
                }
                if thread["parentThreadId"].as_str().is_none() {bail!(ERROR);}
                out.insert(id.to_owned(),thread);if out.len()>LIMIT {bail!(ERROR);}
            }
            cursor=result.get("nextCursor").cloned().unwrap_or(Value::Null);
            if cursor.is_null() {break;}
            let key=cursor.as_str().context(ERROR)?.to_owned();
            if !seen.insert(key) || seen.len()>50 {bail!(ERROR);}
        }
    }
    Ok(out)
}
fn cascade(binding:&Binding,threads:&BTreeMap<String,Value>)->BTreeSet<String> {
    let mut ids=BTreeSet::from([binding.thread.clone()]);
    loop {
        let before=ids.len();
        for (id,thread) in threads {
            if thread["parentThreadId"].as_str().is_some_and(|parent|ids.contains(parent)) {ids.insert(id.clone());}
        }
        if before==ids.len() {return ids;}
    }
}
fn codex_present(binding:&Binding,id:&str,deadline:Instant)->Result<bool> {
    let mut pending=vec![(binding.root.join("sessions"),0),(binding.root.join("archived_sessions"),0)];
    // Only a record without a pre-delete path witness needs this conservative
    // fallback. Do not charge unrelated rollout files against the target limit.
    let suffix=format!("-{id}");
    while let Some((path,depth))=pending.pop() {
        remaining(deadline)?;
        if depth>12 {bail!(ERROR);}
        if !checked(&binding.root,&path)? {continue;}
        for entry in fs::read_dir(&path).context(ERROR)? {
            remaining(deadline)?;
            let entry=entry.context(ERROR)?;
            let kind=entry.file_type().context(ERROR)?;
            if kind.is_dir() || kind.is_symlink() {
                if pending.len()>=LIMIT {bail!(ERROR);}
                pending.push((entry.path(),depth+1));
            } else {
                let file=entry.path();
                if file.extension().is_some_and(|ext|ext=="jsonl") && file.file_stem().and_then(|s|s.to_str())
                    .is_some_and(|name|name==id || name.ends_with(&suffix)) {return Ok(true);}
            }
        }
    }
    Ok(false)
}
// A metadata read resolves persistent, unloaded rollouts. Its not-loaded error
// alone is ambiguous. Require independent, exact-ID absence from the goal lookup
// as well; a null goal returned for a known thread is still a successful lookup.
fn read_codex(rpc:&mut impl Requests,id:&str,deadline:Instant)->Result<Option<Value>> {
    remaining(deadline)?;
    match rpc.call("thread/read",json!({"threadId":id,"includeTurns":false})) {
        Ok(v) if v["thread"]["id"]==id => Ok(Some(v["thread"].clone())),
        Err(e) if e.downcast_ref()==Some(&ThreadLookupError::NotLoaded) => {
            remaining(deadline)?;
            match rpc.call("thread/goal/get",json!({"threadId":id})) {
                Err(e) if e.downcast_ref()==Some(&ThreadLookupError::NotFound) => Ok(None),
                _=>bail!(ERROR),
            }
        }
        _=>bail!(ERROR),
    }
}
type Rollouts=BTreeMap<String,PathBuf>;
fn checked_rollout(binding:&Binding,relative:&Path)->Result<bool> {
    if !["sessions","archived_sessions"].iter().any(|bucket|relative.starts_with(bucket)) {bail!(ERROR);}
    checked(&binding.root,&binding.root.join(relative))
}
fn validate_codex_rollout(binding:&Binding,id:&str,relative:&Path)->Result<()> {
    let path=binding.root.join(relative);
    if !checked_rollout(binding,relative)? || !fs::symlink_metadata(&path).context(ERROR)?.is_file() {bail!(ERROR);}
    let matched=if id==binding.thread {crate::history::matches_bound_log(&path,&binding.session,id)}
        else {crate::history::matches_codex_rollout_id(&path,id)};
    if !matched {bail!(ERROR);}
    Ok(())
}
fn require_removed_rollout(binding:&Binding,id:&str,saved:&Rollouts,deadline:Instant)->Result<()> {
    remaining(deadline)?;
    let present=if let Some(path)=saved.get(id) {checked_rollout(binding,path)?} else {
        // Legacy and externally removed history has no saved path. Refuse to
        // forget a rollout the provider cannot resolve.
        codex_present(binding,id,deadline)?
    };
    if present {bail!(ERROR);}
    Ok(())
}
fn codex(rpc:&mut impl Requests,binding:&Binding,deadline:Instant,
    protect:impl Fn(&BTreeSet<String>,Option<&Rollouts>)->Result<()>)->Result<()> {
    let threads=child_threads(rpc,&binding.thread,deadline)?;
    let ids=cascade(binding,&threads);
    // A disconnected row in a target-filtered result is not a proven child.
    if ids.len()!=threads.len()+1 {bail!(ERROR);}
    let mut protected=ids.clone();
    if let Some(previous)=binding.session["providerHistoryDeleteIds"].as_array() {
        for id in previous {let id=id.as_str().context(ERROR)?;uuid(id)?;protected.insert(id.to_owned());}
    }
    protect(&protected,None)?;
    let mut saved=Rollouts::new();
    if let Some(paths)=binding.session.get("providerHistoryDeletePaths") {
        for (id,path) in paths.as_object().context(ERROR)? {
            if !protected.contains(id) {bail!(ERROR);}
            let relative=PathBuf::from(path.as_str().context(ERROR)?);
            checked_rollout(binding,&relative)?;
            saved.insert(id.clone(),relative);
        }
    }
    let parent=read_codex(rpc,&binding.thread,deadline)?;
    if parent.is_none() {
        if ids.len()!=1 {bail!(ERROR);}
        for id in &protected {
            if id!=&binding.thread && read_codex(rpc,id,deadline)?.is_some() {bail!(ERROR);}
            require_removed_rollout(binding,id,&saved,deadline)?;
        }
        return Ok(());
    }
    let mut paths=Rollouts::new();let mut seen_paths=BTreeSet::new();
    for id in &ids {
        let thread=if id==&binding.thread {parent.as_ref().unwrap().clone()}
            else {read_codex(rpc,id,deadline)?.context(ERROR)?};
        if thread["id"]!=*id || thread["ephemeral"]!=false {bail!(ERROR);}
        let path=thread["path"].as_str().context(ERROR)?;
        let supplied=Path::new(path);
        // Preserve only the already verified profile alias (e.g. macOS /var).
        // Arbitrary aliases inside the provider history are never resolved.
        let relative=supplied.strip_prefix(&binding.root).or_else(|_|supplied.strip_prefix(&binding.configured_root)).context(ERROR)?;
        validate_codex_rollout(binding,id,relative)?;
        if !seen_paths.insert(dunce::canonicalize(binding.root.join(relative)).context(ERROR)?) {bail!(ERROR);}
        if saved.get(id).is_some_and(|old|old!=relative) {bail!(ERROR);}
        paths.insert(id.clone(),relative.to_owned());
    }
    // Re-list immediately before deletion; never act on a stale child closure.
    let now=child_threads(rpc,&binding.thread,deadline)?;
    if now.len()+1!=ids.len() || cascade(binding,&now)!=ids {bail!(ERROR);}
    for id in protected.difference(&ids) {
        if read_codex(rpc,id,deadline)?.is_some() {bail!(ERROR);}
        // Previously protected descendants cannot be silently forgotten.
        require_removed_rollout(binding,id,&saved,deadline)?;
    }
    // Persist the verified relative paths before entering the provider call.
    // A lost reply or a restart can verify the same files without scanning peers.
    for (id,path) in &paths {remaining(deadline)?;validate_codex_rollout(binding,id,path)?;}
    protect(&protected,Some(&paths))?;
    let result=request(rpc,deadline,"thread/delete",json!({"threadId":binding.thread}))?;
    if !result.is_object() {bail!(ERROR);}
    for (id,path) in &paths {
        if checked_rollout(binding,path)? || read_codex(rpc,id,deadline)?.is_some() {bail!(ERROR);}
    }
    Ok(())
}
fn copilot(rpc:&mut impl Requests,binding:&Binding,deadline:Instant)->Result<()> {
    let path=binding.root.join("session-state").join(&binding.thread);
    tree(&binding.root,&path,deadline,&mut 0)?;
    let events=path.join("events.jsonl");
    if checked(&binding.root,&events)? {validate_log(binding,&events)?;}
    if !checked(&binding.root,&path)? {
        let result=request(rpc,deadline,"session.list",json!({}))?;
        let rows=result["sessions"].as_array().context(ERROR)?;
        if !rows.iter().any(|row|row["sessionId"]==binding.thread||row["id"]==binding.thread) {return Ok(());}
    }
    let result=request(rpc,deadline,"session.delete",json!({"sessionId":binding.thread}))?;
    if result["success"]!=true {bail!(ERROR);}
    if checked(&binding.root,&path)? {bail!(ERROR);}
    let list=request(rpc,deadline,"session.list",json!({}))?;
    if list["sessions"].as_array().context(ERROR)?.iter().any(|row|row["sessionId"]==binding.thread||row["id"]==binding.thread) {bail!(ERROR);}
    Ok(())
}

fn run_bindings<T>(bindings:impl IntoIterator<Item=T>,mut run:impl FnMut(T)->Result<()>)->Result<()> {
    for (index,binding) in bindings.into_iter().enumerate() {
        if let Err(e)=run(binding) {
            // Only the first binding can establish that the entire batch was
            // refused before any provider/file mutation. Keep later failures pending.
            if index!=0 && is_shared_rejection(&e) {bail!(ERROR);}
            return Err(e);
        }
    }
    Ok(())
}
pub(crate) fn remove(core:&Core,sessions:&[Value])->Result<()> {
    // No global operation/db/terminal lock is held over filesystem or CLI work.
    let selected=sessions.iter().map(|s|string(s,"id").map(str::to_owned)).collect::<Result<BTreeSet<_>>>()?;
    let db=core.db.lock().unwrap().clone();
    let mut bindings=BTreeMap::new();
    for session in sessions {
        let Some(thread)=session["conversationId"].as_str().filter(|s|!s.is_empty()) else{continue;};
        uuid(thread)?;
        let provider=string(session,"provider")?;if !["codex","claude","copilot","gemini"].contains(&provider){bail!(ERROR);}
        for other in db["sessions"].as_array().context(ERROR)? {
            if !selected.contains(other["id"].as_str().unwrap_or_default()) && other["provider"]==provider
                && account(other)==account(session) && other["conversationId"]==thread {return Err(shared_rejection());}
        }
        let profile=Profile::for_history(core,provider,&session["accountId"])?;
        let Some(root)=root(&profile,core)? else{continue;};
        let binding=Binding{session:session.clone(),provider:provider.into(),root:root.clone(),configured_root:profile.config_dir(),thread:thread.into()};
        protect_shared(core,&db,&selected,&binding,&BTreeSet::from([thread.into()]))?;
        bindings.entry((provider.to_owned(),root,thread.to_owned())).or_insert(binding);
    }
    run_bindings(bindings.values(),|binding| {
        let deadline=Instant::now()+TIME;
        let protect=|ids:&BTreeSet<String>,paths:Option<&Rollouts>|->Result<()> {
            let db=core.db.lock().unwrap().clone();protect_shared(core,&db,&selected,binding,ids)?;
            if binding.provider=="codex" {
                let mut db=core.db.lock().unwrap();let mut next=db.clone();
                let mut changed=mark_cascade(&core.directory,&mut next,&selected,binding,ids)?;
                if let Some(paths)=paths {
                    let session=next["sessions"].as_array_mut().context(ERROR)?.iter_mut()
                        .find(|s|s["id"]==binding.session["id"]).context(ERROR)?;
                    let mut value=session.get("providerHistoryDeletePaths").cloned().unwrap_or_else(||json!({}));
                    let table=value.as_object_mut().context(ERROR)?;
                    for (id,path) in paths {
                        let path=json!(path.to_str().context(ERROR)?);
                        if table.get(id).is_some_and(|old|old!=&path) {bail!(ERROR);}
                        table.insert(id.clone(),path);
                    }
                    changed|=session["providerHistoryDeletePaths"]!=value;
                    session["providerHistoryDeletePaths"]=value;
                }
                if changed {core.save_workspace(&next)?;*db=next;}
            }
            let active=core.terms.lock().unwrap();
            if db["sessions"].as_array().context(ERROR)?.iter().any(|s|s["provider"]==binding.provider
                && account(s)==account(&binding.session)
                && s["conversationId"].as_str().is_some_and(|id|ids.contains(id))
                && active.contains_key(s["id"].as_str().unwrap_or_default())) {bail!(ERROR);}
            Ok(())
        };
        protect(&BTreeSet::from([binding.thread.clone()]),None)?;
        if binding.provider=="claude" {return claude(binding,deadline);}
        if binding.provider=="gemini" {
            let Some(path) = gemini_log(binding, deadline)? else { return Ok(()); };
            protect(&BTreeSet::from([binding.thread.clone()]),None)?;
            remaining(deadline)?;
            validate_log(binding, &path)?;
            fs::remove_file(path).context(ERROR)?;
            return Ok(());
        }
        let profile=Profile::for_history(core,&binding.provider,&binding.session["accountId"])?;
        let custom=core.db.lock().unwrap()["providers"][&binding.provider]["executable"].as_str().map(str::to_owned);
        let exe=crate::terminal::executable(&binding.provider,custom.as_deref()).context(ERROR)?;
        // An existing account directory is the only cwd; a deleted/archived
        // workspace and its project hooks are never used to start the helper.
        let mut rpc=Rpc::new_tracked(core,&binding.provider,&exe,&binding.root,&profile).map_err(|_|anyhow::anyhow!(ERROR))?;
        if binding.provider=="codex" {
            request(&mut rpc,deadline,"initialize",json!({"clientInfo":{"name":"Workflow","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}))?;
            rpc.send(json!({"method":"initialized"})).map_err(|_|anyhow::anyhow!(ERROR))?;
            codex(&mut rpc,binding,deadline,protect)?;
        } else {
            request(&mut rpc,deadline,"connect",json!({"clientInfo":{"editorName":"Workflow","editorVersion":env!("CARGO_PKG_VERSION")}}))?;
            copilot(&mut rpc,binding,deadline)?;
        }
        Ok(())
    })
}

#[cfg(test)]
#[path="../tests/unit/provider-history-delete.rs"]
mod tests;
