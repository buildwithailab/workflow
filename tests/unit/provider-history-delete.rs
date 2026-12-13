use super::*;
use std::sync::atomic::{AtomicUsize,Ordering};
struct Fixture { root:PathBuf, binding:Binding }
impl Fixture {
    fn new(provider:&str)->Self {
        let root=std::env::temp_dir().join(format!("workflow-history-delete-{}",uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();let root=dunce::canonicalize(root).unwrap();
        let project=root.join("project");fs::create_dir(&project).unwrap();
        let thread=uuid::Uuid::new_v4().to_string();
        let session=json!({"id":uuid::Uuid::new_v4().to_string(),"provider":provider,"accountId":null,
            "conversationId":thread,"directory":project,"workspaceKind":"direct"});
        Self{root:root.clone(),binding:Binding{session,provider:provider.into(),configured_root:root.clone(),root,thread}}
    }
    fn log(&self,thread:&str)->PathBuf {
        let file=match self.binding.provider.as_str() {
            "codex"=>self.root.join("sessions/2026/12/07").join(format!("rollout-generated-{thread}.jsonl")),
            "claude"=>self.root.join("projects/generated-project").join(format!("{thread}.jsonl")),
            _=>self.root.join("session-state").join(thread).join("events.jsonl"),
        };
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let cwd=self.binding.session["directory"].clone();
        let row=match self.binding.provider.as_str() {
            "codex"=>json!({"type":"session_meta","payload":{"id":thread,"cwd":cwd,"timestamp":"2026-12-07T00:00:00Z"}}),
            "claude"=>json!({"type":"user","sessionId":thread,"cwd":cwd}),
            _=>json!({"type":"session.start","data":{"sessionId":thread,"context":{"cwd":cwd}}}),
        };
        fs::write(&file,format!("{row}\n")).unwrap();file
    }
}
impl Drop for Fixture {fn drop(&mut self){let _=fs::remove_dir_all(&self.root);}}
struct Fake<F:FnMut(&str,Value)->Result<Value>>(F);
impl<F:FnMut(&str,Value)->Result<Value>> Requests for Fake<F> {
    fn call(&mut self,method:&str,params:Value)->Result<Value>{self.0(method,params)}
}
fn deadline()->Instant{Instant::now()+TIME}

#[test]
fn gemini_history_requires_unique_id_and_matching_project() {
    let f = Fixture::new("gemini");
    let chats = f.root.join("tmp/generated/chats");
    fs::create_dir_all(&chats).unwrap();
    let marker = chats.parent().unwrap().join(".project_root");
    let id = &f.binding.thread;
    let short = &id[..8];
    let file = chats.join(format!("session-one-{short}.jsonl"));
    let other = chats.join(format!("session-two-{short}.jsonl"));
    let row = |key: &str| json!({"kind":"main","sessionId":key}).to_string();
    assert!(gemini_log(&f.binding, deadline()).unwrap().is_none());
    fs::write(&file, row(id)).unwrap();
    assert!(gemini_log(&f.binding, deadline()).is_err());
    fs::write(&marker, f.root.to_str().unwrap()).unwrap();
    assert!(gemini_log(&f.binding, deadline()).is_err());
    fs::write(&marker, f.binding.session["directory"].as_str().unwrap()).unwrap();
    fs::copy(&file, &other).unwrap();
    assert!(gemini_log(&f.binding, deadline()).is_err());
    fs::write(&other, "{").unwrap();
    assert!(gemini_log(&f.binding, deadline()).is_err());
    let peer = format!("{}{}", short, &uuid::Uuid::new_v4().to_string()[8..]);
    fs::write(&other, row(&peer)).unwrap();
    assert_eq!(gemini_log(&f.binding, deadline()).unwrap().as_ref(), Some(&file));
    assert!(gemini_log(&f.binding, Instant::now()).is_err());
    assert!(file.exists() && other.exists());
}

#[test]
fn claude_exact_jsonl_subagents_peer_and_retry() {
    let f=Fixture::new("claude");let file=f.log(&f.binding.thread);
    let peer=f.log(&uuid::Uuid::new_v4().to_string());let bytes=fs::read(&peer).unwrap();
    let sub=file.parent().unwrap().join(&f.binding.thread);fs::create_dir_all(sub.join("subagents")).unwrap();
    fs::write(sub.join("subagents/agent-generated.jsonl"),"Generated").unwrap();
    claude(&f.binding,deadline()).unwrap();assert!(!file.exists()&&!sub.exists());assert_eq!(fs::read(peer).unwrap(),bytes);
    claude(&f.binding,deadline()).unwrap();
}
#[test]
fn claude_mismatched_binding_and_ambiguous_uuid_preserve_files() {
    let f=Fixture::new("claude");let file=f.log(&f.binding.thread);
    let other=f.root.join("projects/other").join(format!("{}.jsonl",f.binding.thread));
    fs::create_dir_all(other.parent().unwrap()).unwrap();fs::copy(&file,&other).unwrap();
    assert!(claude(&f.binding,deadline()).is_err());assert!(file.exists()&&other.exists());
    fs::remove_file(other).unwrap();fs::write(&file,json!({"sessionId":f.binding.thread,"cwd":"different-generated-project"}).to_string()).unwrap();
    assert!(claude(&f.binding,deadline()).is_err());assert!(file.exists());
}
#[test]
fn copilot_supported_delete_removes_target_and_preserves_peer_and_retry() {
    let f=Fixture::new("copilot");let file=f.log(&f.binding.thread);
    let peer_id=uuid::Uuid::new_v4().to_string();let peer=f.log(&peer_id);
    fs::write(file.parent().unwrap().join("workspace.yaml"),"Generated").unwrap();
    let calls=AtomicUsize::new(0);
    let mut rpc=Fake(|method:&str,params:Value|->Result<Value>{
        if method=="session.delete" {assert_eq!(params["sessionId"],f.binding.thread);calls.fetch_add(1,Ordering::SeqCst);fs::remove_dir_all(file.parent().unwrap())?;Ok(json!({"success":true}))}
        else {assert_eq!(method,"session.list");Ok(json!({"sessions":[{"sessionId":peer_id}]}))}
    });
    copilot(&mut rpc,&f.binding,deadline()).unwrap();copilot(&mut rpc,&f.binding,deadline()).unwrap();
    assert_eq!(calls.load(Ordering::SeqCst),1);assert!(!file.exists()&&peer.exists());
}
#[test]
fn copilot_failure_keeps_target_and_success_with_files_remaining_is_rejected() {
    let f=Fixture::new("copilot");let file=f.log(&f.binding.thread);
    let mut rpc=Fake(|_,_|Ok(json!({"success":false})));
    assert!(copilot(&mut rpc,&f.binding,deadline()).is_err());assert!(file.exists());
    let mut rpc=Fake(|_,_|Ok(json!({"success":true})));
    assert!(copilot(&mut rpc,&f.binding,deadline()).is_err());assert!(file.exists());
}
#[test]
fn codex_large_profile_targeted_delete_and_retry_leave_6000_unrelated_rows_unchanged() {
    use std::cell::RefCell;
    let f=Fixture::new("codex");let file=f.log(&f.binding.thread);let peer=f.log(&uuid::Uuid::new_v4().to_string());
    let mut rows=(0..6000).map(|_|uuid::Uuid::new_v4().to_string()).collect::<Vec<_>>();
    let original=rows.clone();let id=&f.binding.thread;rows.insert(0,id.clone());
    let calls=AtomicUsize::new(0);let receipts=RefCell::new(Rollouts::new());
    let mut rpc=Fake(|method:&str,params:Value|->Result<Value>{
        Ok(match method {
            "thread/list" => {
                assert_eq!(params["ancestorThreadId"],*id);assert_eq!(params["sourceKinds"],json!(["subAgentThreadSpawn"]));
                assert!(params.as_object().unwrap().keys().all(|k|["ancestorThreadId","archived","cursor","limit","modelProviders","sourceKinds"].contains(&k.as_str())));
                json!({"data":[],"nextCursor":null})
            }
            "thread/read" => {
                assert_eq!(params,json!({"threadId":id,"includeTurns":false}));
                if !rows.contains(id) {return Err(missing(method,id));}
                json!({"thread":{"id":id,"path":file,"ephemeral":false}})
            }
            "thread/goal/get" => {assert_eq!(params,json!({"threadId":id}));assert!(!rows.contains(id));return Err(missing(method,id));}
            "thread/delete" => {
                assert_eq!(params,json!({"threadId":id}));assert_eq!(receipts.borrow().get(id),Some(&file.strip_prefix(&f.root)?.to_owned()));
                calls.fetch_add(1,Ordering::SeqCst);fs::remove_file(&file)?;rows.retain(|entry|entry!=id);json!({})
            }
            _=>panic!("Unexpected provider method"),
        })
    });
    codex(&mut rpc,&f.binding,deadline(),|_,paths|{if let Some(paths)=paths {*receipts.borrow_mut()=paths.clone();}Ok(())}).unwrap();
    let mut retry=f.binding.clone();retry.session["providerHistoryDeletePaths"]=json!(*receipts.borrow());
    // A new process reads the durable witness and never lists or walks peer history.
    fs::write(f.root.join("archived_sessions"),"Generated unrelated inaccessible tree").unwrap();
    codex(&mut rpc,&retry,deadline(),|_,_|Ok(())).unwrap();
    assert_eq!(rows,original);assert_eq!(calls.load(Ordering::SeqCst),1);assert!(!file.exists()&&peer.exists());
}
fn missing(method:&str,id:&str)->anyhow::Error {
    let prefix=if method=="thread/read" {"thread not loaded: "} else {"thread not found: "};
    crate::models::provider_response_error(method,Some(id),&json!({"code":-32600,"message":format!("{prefix}{id}")}))
}
#[test]
fn codex_cascade_cannot_delete_a_protected_descendant() {
    let f=Fixture::new("codex");let file=f.log(&f.binding.thread);let child=uuid::Uuid::new_v4().to_string();
    let mut rpc=Fake(|method:&str,_:Value|->Result<Value>{assert_eq!(method,"thread/list");Ok(json!({"data":[{"id":child,"parentThreadId":f.binding.thread}],"nextCursor":null}))});
    assert!(codex(&mut rpc,&f.binding,deadline(),|ids,_|{assert!(ids.contains(&child));Err(shared_rejection())}).is_err());assert!(file.exists());
}
#[test]
fn shared_binding_null_default_and_account_separation() {
    let f=Fixture::new("codex");let mut other=f.binding.session.clone();other["id"]=json!(uuid::Uuid::new_v4().to_string());other["accountId"]=json!("default");
    let ids=BTreeSet::from([f.binding.thread.clone()]);let selected=BTreeSet::from([string(&f.binding.session,"id").unwrap().to_owned()]);
    assert!(shared(&json!({"sessions":[other.clone()]}),&selected,&f.binding,&ids).is_err());
    other["accountId"]=json!(uuid::Uuid::new_v4().to_string());
    assert!(shared(&json!({"sessions":[other]}),&selected,&f.binding,&ids).is_ok());
}
#[test]
fn path_escape_and_expired_budget_never_delete() {
    let f=Fixture::new("claude");let file=f.log(&f.binding.thread);
    assert!(checked(&f.root,&f.root.join("../outside")).is_err());
    assert!(claude(&f.binding,Instant::now()-Duration::from_secs(1)).is_err());assert!(file.exists());
    assert!(uuid("../generated").is_err());
}
#[cfg(any(windows,unix))]
#[test]
fn linked_claude_subagent_and_copilot_directory_preserve_outside_data() {
    fn link(source:&Path,target:PathBuf)->std::io::Result<()> {
        #[cfg(unix)]
        {std::os::unix::fs::symlink(source,target)}
        #[cfg(windows)]
        {
            let output=std::process::Command::new("cmd").args(["/D","/C","mklink","/J"]).arg(target.to_string_lossy().replace('/',"\\")).arg(source.to_string_lossy().replace('/',"\\")).output()?;
            if output.status.success() {Ok(())} else {Err(std::io::Error::other("Generated test junction creation failed"))}
        }
    }
    let f=Fixture::new("claude");let file=f.log(&f.binding.thread);let outside=Fixture::new("claude");
    let marker=outside.root.join("keep.txt");fs::write(&marker,"Generated outside").unwrap();
    link(&outside.root,file.parent().unwrap().join(&f.binding.thread)).unwrap();
    assert!(claude(&f.binding,deadline()).is_err());assert!(file.exists()&&marker.exists());
    let c=Fixture::new("copilot");fs::create_dir(c.root.join("session-state")).unwrap();link(&outside.root,c.root.join("session-state").join(&c.binding.thread)).unwrap();
    let mut rpc=Fake(|_,_|->Result<Value>{panic!("linked history must never reach a delete RPC")});
    assert!(copilot(&mut rpc,&c.binding,deadline()).is_err());assert!(marker.exists());
}

#[test]
fn codex_cascade_marker_is_pending_scoped_durable_input_and_monotonic() {
    let f=Fixture::new("codex");let selected=BTreeSet::from([f.binding.session["id"].as_str().unwrap().to_owned()]);
    let child=uuid::Uuid::new_v4().to_string();let ids=BTreeSet::from([f.binding.thread.clone(),child.clone()]);
    let mut db=json!({"sessions":[f.binding.session.clone()]});let original=db.clone();
    assert!(mark_cascade(&f.root,&mut db,&selected,&f.binding,&ids).is_err());assert_eq!(db,original);
    db["sessions"][0]["workspaceCleanupPending"]=json!(true);
    assert!(mark_cascade(&f.root,&mut db,&selected,&f.binding,&ids).unwrap());
    assert!(db["sessions"][0]["providerHistoryDeleteIds"].as_array().unwrap().contains(&json!(child)));
    assert!(!mark_cascade(&f.root,&mut db,&selected,&f.binding,&BTreeSet::from([f.binding.thread.clone()])).unwrap());
    assert!(db["sessions"][0]["providerHistoryDeleteIds"].as_array().unwrap().contains(&json!(child)));
}
#[test]
fn codex_cascade_marker_rechecks_shared_children_under_same_metadata_lock() {
    let f=Fixture::new("codex");let selected=BTreeSet::from([f.binding.session["id"].as_str().unwrap().to_owned()]);
    let child=uuid::Uuid::new_v4().to_string();let mut parent=f.binding.session.clone();parent["workspaceCleanupPending"]=json!(true);
    let mut peer=f.binding.session.clone();peer["id"]=json!(uuid::Uuid::new_v4().to_string());peer["conversationId"]=json!(child);
    let mut db=json!({"sessions":[parent,peer]});let before=db.clone();
    assert!(mark_cascade(&f.root,&mut db,&selected,&f.binding,&BTreeSet::from([f.binding.thread.clone(),child])).is_err());assert_eq!(db,before);
}

#[test]
fn codex_missing_requires_both_exact_provider_replies_and_no_rollout() {
    let f=Fixture::new("codex");let id=&f.binding.thread;
    for method in ["thread/read","thread/goal/get"] {
        let expected=if method=="thread/read" {"thread not loaded: "}else{"thread not found: "};
        for (code,message) in [(-32601,format!("{expected}{id}")),(-32600,format!("{expected}{}",uuid::Uuid::new_v4())),
            (-32600,format!("private generated text {expected}{id}")),(-32000,format!("{expected}{id}"))] {
            let mut rpc=Fake(|m:&str,_|->Result<Value>{
                if m=="thread/read" && method!="thread/read" {return Err(missing(m,id));}
                assert_eq!(m,method);
                let e=crate::models::provider_response_error(m,Some(id),&json!({"code":code,"message":message}));
                assert!(!format!("{e:?}").contains(&message));Err(e)
            });
            assert!(read_codex(&mut rpc,id,deadline()).is_err());
        }
    }
    for response in [Some(json!({"goal":null})),None] {
        let mut rpc=Fake(|m:&str,_|->Result<Value>{
            if m=="thread/read" {return Err(missing(m,id));}
            if let Some(v)=&response {return Ok(v.clone());}bail!("generated transient transport failure")
        });
        assert!(read_codex(&mut rpc,id,deadline()).is_err());
    }
    let mut rpc=Fake(|m:&str,_|->Result<Value>{
        if m=="thread/list" {return Ok(json!({"data":[],"nextCursor":null}));}
        assert!(["thread/read","thread/goal/get"].contains(&m));Err(missing(m,id))
    });
    let file=f.log(id);assert!(codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).is_err());
    assert!(file.exists());fs::remove_file(&file).unwrap();
    codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).unwrap();
}
#[test]
fn codex_lost_delete_reply_retries_from_verified_paths_and_checks_prior_children() {
    use std::cell::RefCell;
    let f=Fixture::new("codex");let id=&f.binding.thread;let child=uuid::Uuid::new_v4().to_string();
    let file=f.log(id);let sub=f.log(&child);let receipts=RefCell::new(Rollouts::new());
    let mut child_meta:Value=serde_json::from_str(&fs::read_to_string(&sub).unwrap()).unwrap();
    child_meta["payload"]["cwd"]=json!(f.root.join("different-child-workspace"));
    fs::write(&sub,child_meta.to_string()).unwrap();
    let mut rpc=Fake(|m:&str,p:Value|->Result<Value>{
        match m {
            "thread/list" => Ok(json!({"data":if file.exists() && p["archived"]==false {vec![json!({"id":child,"parentThreadId":id})]}else{vec![]},"nextCursor":null})),
            "thread/read" if file.exists() => Ok(json!({"thread":{"id":p["threadId"],"path":if p["threadId"]==*id {&file}else{&sub},"ephemeral":false}})),
            "thread/read"|"thread/goal/get"=>Err(missing(m,p["threadId"].as_str().unwrap())),
            "thread/delete"=>{fs::remove_file(&file)?;bail!("Generated lost reply");}
            _=>panic!("Unexpected provider method"),
        }
    });
    assert!(codex(&mut rpc,&f.binding,deadline(),|_,paths|{if let Some(v)=paths {*receipts.borrow_mut()=v.clone();}Ok(())}).is_err());
    let mut retry=f.binding.clone();
    retry.session["providerHistoryDeleteIds"]=json!([id,child]);
    retry.session["providerHistoryDeletePaths"]=json!(*receipts.borrow());
    assert!(codex(&mut rpc,&retry,deadline(),|_,_|Ok(())).is_err());assert!(sub.exists());
    fs::remove_file(&sub).unwrap();codex(&mut rpc,&retry,deadline(),|_,_|Ok(())).unwrap();
}
#[test]
fn codex_child_lookup_repeated_cursor_fails_without_deleting_history() {
    let f=Fixture::new("codex");let file=f.log(&f.binding.thread);
    let mut rpc=Fake(|_,_|Ok(json!({"data":[],"nextCursor":"generated-repeated"})));
    assert!(child_threads(&mut rpc,&f.binding.thread,deadline()).is_err());assert!(file.exists());
}
#[test]
fn all_providers_match_only_recorded_missing_working_directories() {
    for provider in ["codex","claude","copilot"] {
        let f=Fixture::new(provider);let file=f.log(&f.binding.thread);
        let old=f.root.join("project");fs::remove_dir(&old).unwrap();
        for field in ["directory","previousDirectory","archivedFromDirectory"] {
            let mut s=f.binding.session.clone();s["directory"]=json!(f.root.join("absent-peer"));s[field]=json!(old);
            assert!(crate::history::matches_bound_log(&file,&s,&f.binding.thread));
            s[field]=json!(f.root.join("PROJECT").to_string_lossy().replace('\\',"/"));
            assert_eq!(crate::history::matches_bound_log(&file,&s,&f.binding.thread),cfg!(windows));
            s[field]=json!(f.root.join("peer/../project"));
            assert!(!crate::history::matches_bound_log(&file,&s,&f.binding.thread));
            s[field]=json!(f.root.join("absent-peer"));assert!(!crate::history::matches_bound_log(&file,&s,&f.binding.thread));
        }
        let leaf=f.root.join("non-directory");fs::write(&leaf,"Generated").unwrap();
        let mut s=f.binding.clone();s.session["directory"]=json!(leaf.join("child"));
        let row=fs::read_to_string(&file).unwrap();let from=json!(old).to_string();let to=json!(leaf.join("child")).to_string();
        fs::write(&file,row.replace(&from,&to)).unwrap();assert!(validate_log(&s,&file).is_err());
    }
}

#[test]
fn all_providers_delete_bound_history_after_source_removal_and_keep_peer() {
    for provider in ["codex","claude","copilot"] {
        let f=Fixture::new(provider);let id=&f.binding.thread;let file=f.log(id);
        let peer=f.log(&uuid::Uuid::new_v4().to_string());let original=fs::read(&peer).unwrap();
        fs::remove_dir(f.root.join("project")).unwrap();
        let mut rpc=Fake(|method:&str,p:Value|->Result<Value>{
            match method {
                "thread/list"=>Ok(json!({"data":[],"nextCursor":null})),
                "thread/read" if file.exists()=>Ok(json!({"thread":{"id":id,"path":file,"ephemeral":false}})),
                "thread/read"|"thread/goal/get"=>Err(missing(method,id)),
                "thread/delete"=>{assert_eq!(p["threadId"],*id);fs::remove_file(&file)?;Ok(json!({}))}
                "session.delete"=>{assert_eq!(p["sessionId"],*id);fs::remove_dir_all(file.parent().unwrap())?;Ok(json!({"success":true}))}
                "session.list"=>Ok(json!({"sessions":[]})),
                _=>panic!("Unexpected generated method"),
            }
        });
        match provider {
            "codex"=>codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).unwrap(),
            "claude"=>claude(&f.binding,deadline()).unwrap(),
            _=>copilot(&mut rpc,&f.binding,deadline()).unwrap(),
        }
        assert!(!file.exists());assert_eq!(fs::read(peer).unwrap(),original);assert!(!f.root.join("project").exists());
    }
}

#[test]
fn codex_rejects_delete_ack_if_provider_retains_metadata() {
    use std::cell::Cell;
    let f=Fixture::new("codex");let id=&f.binding.thread;let file=f.log(id);
    let indexed=Cell::new(true);let deletes=Cell::new(0);
    let mut rpc=Fake(|method:&str,_|->Result<Value>{
        match method {
            "thread/list"=>Ok(json!({"data":[],"nextCursor":null})),
            "thread/read" if file.exists()=>Ok(json!({"thread":{"id":id,"path":file,"ephemeral":false}})),
            "thread/goal/get" if indexed.get()=>Ok(json!({"goal":null})),
            "thread/read"|"thread/goal/get"=>Err(missing(method,id)),
            "thread/delete"=>{fs::remove_file(&file)?;deletes.set(deletes.get()+1);Ok(json!({}))}
            _=>panic!("Unexpected generated method"),
        }
    });
    assert!(codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).is_err());assert!(!file.exists());
    assert!(codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).is_err());assert_eq!(deletes.get(),1);
    indexed.set(false);codex(&mut rpc,&f.binding,deadline(),|_,_|Ok(())).unwrap();assert_eq!(deletes.get(),1);
}

#[test]
fn codex_child_pointing_at_a_peer_or_the_parent_never_reaches_delete() {
    let f=Fixture::new("codex");let id=&f.binding.thread;let parent=f.log(id);
    let child=uuid::Uuid::new_v4().to_string();let own=f.log(&child);
    let peer=f.log(&uuid::Uuid::new_v4().to_string());let peer_bytes=fs::read(&peer).unwrap();
    for wrong in [&parent,&peer] {
        let mut rpc=Fake(|method:&str,p:Value|->Result<Value>{
            match method {
                "thread/list"=>Ok(json!({"data":if p["archived"]==false {vec![json!({"id":child,"parentThreadId":id})]}else{vec![]},"nextCursor":null})),
                "thread/read"=>Ok(json!({"thread":{"id":p["threadId"],"ephemeral":false,"path":if p["threadId"]==*id {&parent}else{wrong}}})),
                _=>panic!("Unverified child must never reach a delete RPC"),
            }
        });
        assert!(codex(&mut rpc,&f.binding,deadline(),|_,paths|{assert!(paths.is_none());Ok(())}).is_err());
        assert!(parent.exists()&&own.exists());assert_eq!(fs::read(&peer).unwrap(),peer_bytes);
    }
}
#[test]
fn shared_refusal_is_read_only_only_before_the_first_provider_may_have_mutated() {
    for blocked in [0,1] {
        let mut applied=Vec::new();
        let error=run_bindings(0..3,|index|{
            if index==blocked {return Err(shared_rejection());}
            applied.push(index);Ok(())
        }).unwrap_err();
        assert_eq!(applied.len(),blocked);
        assert_eq!(is_shared_rejection(&error),blocked==0);
    }
}
