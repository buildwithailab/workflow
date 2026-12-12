//! Native, session-bound Git pushes. Credentials are delivered only to the
//! authenticated Git HTTP transport, never to provider environments or tools.
use crate::core::*;
use anyhow::{bail,Context,Result};
use serde::{Deserialize,Serialize};
use serde_json::{json,Value};
use std::{io::{Read,Write},path::{Path,PathBuf},process::{Command,Stdio},sync::{Arc,Mutex,Weak,atomic::{AtomicBool,AtomicUsize,Ordering}},time::{Duration,Instant}};
use url::Url;
#[cfg(windows)] #[path="git_push/channel_windows.rs"] pub(crate) mod channel;
#[cfg(target_os="macos")] #[path="git_push/channel_macos.rs"] pub(crate) mod channel;

const FAILED:&str="Git gönderimi tamamlanamadı. Yetkiyi, hedef dalı ve sunucu durumunu kontrol et; sonucu doğrulamadan yeniden gönderme.";
const CHANGED:&str="Oturum, bağlantı veya Git hedefi değişti. Gönderim durduruldu; uzak dalı kontrol et.";
const DENIED:&str="Bu istek için kayıtlı Git kimlik bilgisi kullanılamaz.";
const DEADLINE:Duration=Duration::from_secs(90);
const TIMED_OUT:&str="Git süre sınırı aşıldı. Yeniden göndermeden önce uzak dalın durumunu kontrol et.";
thread_local!{
    static SELECTED_GIT:std::cell::RefCell<Option<PathBuf>>=const{std::cell::RefCell::new(None)};
    static OPERATION_DEADLINE:std::cell::Cell<Option<Instant>>=const{std::cell::Cell::new(None)};
}
// One budget includes discovery, lock wait, checks and transport. A caller
// timeout must never be followed by a newly started push.
struct Budget(Instant);
impl Budget{fn new()->Self{let end=Instant::now()+DEADLINE;OPERATION_DEADLINE.with(|v|v.set(Some(end)));Self(end)}}
impl Drop for Budget{fn drop(&mut self){OPERATION_DEADLINE.with(|v|v.set(None));}}
fn check_deadline()->Result<()>{if OPERATION_DEADLINE.with(|v|v.get().is_some_and(|end|Instant::now()>=end)){bail!(TIMED_OUT)}Ok(())}
struct GitSelection;
impl Drop for GitSelection{fn drop(&mut self){SELECTED_GIT.with(|v|*v.borrow_mut()=None);}}
impl GitSelection {
    fn new(directory:&Path)->Result<Self>{
        let selection=Self;
        let mut candidates=std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .filter(|p|p.is_absolute()).map(|p|p.join(if cfg!(windows){"git.exe"}else{"git"})).collect::<Vec<_>>();
        #[cfg(target_os="macos")]{
            candidates.extend([PathBuf::from("/opt/homebrew/bin/git"),PathBuf::from("/usr/local/bin/git")]);
            if let Some(system)=crate::platform::macos::git_executable(){candidates.push(system);}
        }
        #[cfg(windows)]if let Some(path)=crate::terminal::executable("git",None){candidates.push(path);}
        let mut seen=std::collections::HashSet::new();let mut tried=0;
        for path in candidates {
            check_deadline()?;
            if !crate::terminal::executable_file(&path){continue}
            let Ok(path)=dunce::canonicalize(path)else{continue};if !seen.insert(path.clone()){continue}
            #[cfg(target_os="macos")]
            if path==Path::new("/usr/bin/git")&&crate::platform::macos::git_executable().and_then(|p|p.canonicalize().ok()).as_deref()!=Some(Path::new("/usr/bin/git")){continue}
            tried+=1;if tried>8{break}
            SELECTED_GIT.with(|v|*v.borrow_mut()=Some(path));
            if inspect(directory,&["credential","capability"]).is_ok_and(|v|v.lines().any(|s|s=="capability authtype")){return Ok(selection)}
        }
        check_deadline()?;
        bail!("Güvenli token ile Git gönderimi Git 2.46 veya üstünü gerektirir. Git'i güncelle.")
    }
}

#[derive(Default)]
pub(crate) struct State {closing:AtomicBool,active:AtomicUsize,owners:Mutex<Vec<Weak<Owner>>>}
impl State {
    pub(crate) fn shutdown(&self){self.closing.store(true,Ordering::SeqCst);for owner in self.owners.lock().unwrap().iter().filter_map(Weak::upgrade){owner.stop();}}
}
struct Permit<'a>(&'a State);
impl Drop for Permit<'_>{fn drop(&mut self){self.0.active.fetch_sub(1,Ordering::SeqCst);}}
struct Owner {
    #[cfg(windows)] group:Mutex<Option<crate::terminal::Job>>,
    #[cfg(target_os="macos")] group:Mutex<Option<crate::platform::macos::process::Group>>,
}
impl Owner {
    fn new(pid:u32)->Result<Arc<Self>>{
        #[cfg(windows)] let group=crate::terminal::Job::new(pid)?;
        #[cfg(target_os="macos")] let group=crate::platform::macos::process::Group::new(pid,false)?;
        Ok(Arc::new(Self{group:Mutex::new(Some(group))}))
    }
    fn owns(&self,pid:u32)->bool{self.group.lock().unwrap().as_ref().is_some_and(|g|g.owns(pid))}
    fn stop(&self){self.group.lock().unwrap().take();}
}
impl Drop for Owner{fn drop(&mut self){self.stop();}}

fn command(directory:&Path)->Command{
    #[cfg(windows)]let executable=crate::terminal::executable("git",None).unwrap_or_else(||PathBuf::from("git.exe"));
    #[cfg(target_os="macos")]let executable=crate::platform::macos::git_executable().unwrap_or_else(||PathBuf::from("/usr/bin/git"));
    let executable=SELECTED_GIT.with(|v|v.borrow().clone()).unwrap_or(executable);
    let mut cmd=Command::new(executable);cmd.current_dir(external_path(directory));
    #[cfg(target_os="macos")]if let Ok(path)=crate::platform::macos::child_path(Path::new("git")){cmd.env("PATH",path);}
    for (key,_) in std::env::vars_os(){let name=key.to_string_lossy().to_ascii_uppercase();if name.starts_with("GIT_")||name.starts_with("GCM_")||name.starts_with("WORKFLOW_")||matches!(name.as_str(),"SSH_ASKPASS"|"SSH_ASKPASS_REQUIRE"){cmd.env_remove(key);}}
    cmd.env("GIT_TERMINAL_PROMPT","0").env("GCM_INTERACTIVE","Never").env("GIT_TRACE_REDACT","1");
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]{use std::os::windows::process::CommandExt;cmd.creation_flags(0x08000000);}
    #[cfg(target_os="macos")]crate::platform::macos::process::configure(&mut cmd);
    cmd
}
fn read_git(directory:&Path,args:&[&str])->Result<(std::process::ExitStatus,String)>{
    check_deadline()?;
    let deadline=OPERATION_DEADLINE.with(|v|v.get()).map_or(Instant::now()+Duration::from_secs(8),|end|end.min(Instant::now()+Duration::from_secs(8)));
    let mut child=command(directory).args(args).spawn().map_err(|_|anyhow::anyhow!("Git kullanılamıyor."))?;
    let overflow=Arc::new(AtomicBool::new(false));let stdout=capture(child.stdout.take().unwrap(),overflow.clone());let stderr=capture(child.stderr.take().unwrap(),overflow.clone());
    let status=loop{match child.try_wait(){Ok(Some(s))=>break Some(s),Ok(None) if Instant::now()<deadline&&!overflow.load(Ordering::SeqCst)=>std::thread::sleep(Duration::from_millis(10)),_=>{let _=child.kill();let _=child.wait();break None}}};
    let mut out=stdout.join().map_err(|_|anyhow::anyhow!(FAILED))?;let _stderr=stderr.join().map_err(|_|anyhow::anyhow!(FAILED))?;
    if status.is_none()||overflow.load(Ordering::SeqCst){bail!("Git durumu okunamadı veya süre sınırı aşıldı.")}
    Ok((status.unwrap(),String::from_utf8(std::mem::take(&mut out.0)).map(|s|s.trim_end_matches(['\r','\n']).to_owned()).map_err(|_|anyhow::anyhow!(FAILED))?))
}
fn inspect(directory:&Path,args:&[&str])->Result<String>{
    let(status,text)=read_git(directory,args)?;if !status.success(){bail!("Git durumu okunamadı.")}Ok(text)
}
fn optional_config(directory:&Path,pattern:&str)->Result<Vec<String>>{
    config_names(directory,&[],pattern)
}
fn config_names(directory:&Path,scope:&[&str],pattern:&str)->Result<Vec<String>>{
    let mut args=vec!["config"];args.extend_from_slice(scope);args.extend(["--name-only","--get-regexp",pattern]);
    let(status,names)=read_git(directory,&args)?;
    if status.code()==Some(1){return Ok(vec![])}if !status.success()||names.len()>64*1024{bail!(FAILED)}
    if names.lines().any(|key|key.chars().any(char::is_control)||key.contains('@')){bail!("Git ayarında kimlik bilgisi içeren adres var. Kayıtlı bağlantıyı kullanmadan önce bu ayarı kontrol et.")}
    Ok(names.lines().map(str::to_owned).collect())
}
fn reject_repository_transport_overrides(directory:&Path)->Result<()> {
    let pattern=r"^(http\.(.*\.)?(proxy|proxyauthmethod|sslverify|sslcainfo|sslcapath|sslbackend|sslcert|sslkey|sslcertpasswordprotected|schannelusesslcainfo|pinnedpubkey|followredirects|curloptresolve)|remote\..*\.proxy)$";
    for scope in [["--local","--includes"],["--worktree","--includes"]]{
        if !config_names(directory,&scope,pattern)?.is_empty(){bail!("Depoya özel proxy, sertifika veya TLS yönlendirme ayarı var. Kayıtlı token için güvenli sistem bağlantısı gerekli; bu ayarı kontrol et.")}
    }
    Ok(())
}
#[derive(Clone,Debug,PartialEq)]
struct Target{remote:String,branch:String,head:String,url:String}
fn target(directory:&Path,base:&str,args:&Value)->Result<Target>{
    let remote=args["remote"].as_str().unwrap_or("origin");
    if remote.is_empty()||remote.len()>100||!remote.bytes().all(|c|c.is_ascii_alphanumeric()||b"._-".contains(&c))||remote.starts_with('-'){bail!("Git uzak depo adı geçersiz.")}
    let branch=string(args,"branch")?;let head=string(args,"expectedHead")?;
    if branch.is_empty()||branch.len()>240||branch.starts_with('-')||branch.chars().any(char::is_control)||!matches!(head.len(),40|64)||!head.bytes().all(|c|c.is_ascii_hexdigit()){bail!("Gönderilecek dal veya commit geçersiz.")}
    if args.as_object().is_none_or(|o|o.keys().any(|k|!matches!(k.as_str(),"remote"|"branch"|"expectedHead"))){bail!("Git gönderimi yalnız mevcut dal ve commit için kullanılabilir; force, silme ve ek seçenekler kabul edilmez.")}
    inspect(directory,&["check-ref-format","--branch",branch])?;
    if inspect(directory,&["symbolic-ref","--quiet","--short","HEAD"])?!=branch||inspect(directory,&["rev-parse","--verify","HEAD"])?!=head{bail!(CHANGED)}
    let urls=inspect(directory,&["remote","get-url","--push","--all",remote])?;
    if urls.lines().count()!=1{bail!("Git gönderimi için tek bir uzak hedef gerekli.")}
    let url=checked_url(base,&urls)?;
    if !optional_config(directory,r"^url\..*\.(insteadof|pushinsteadof)$")?.is_empty(){bail!("Git URL yönlendirme ayarı var; kayıtlı token ile hedef güvenle doğrulanamadı.")}
    if !optional_config(directory,r"^push\.pushoption$")?.is_empty(){bail!("Git push seçenekleri tanımlı; kayıtlı bağlantı ile yalnız standart dal gönderimi destekleniyor.")}
    if !optional_config(directory,&format!(r"^remote\.{}\.vcs$",regex::escape(remote)))?.is_empty(){bail!("Bu Git hedefinde özel taşıma yardımcısı tanımlı; kayıtlı token yalnız HTTPS Git taşımacısında kullanılabilir.")}
    Ok(Target{remote:remote.into(),branch:branch.into(),head:head.into(),url})
}
fn checked_url(base:&str,address:&str)->Result<String>{
    let b=Url::parse(base).map_err(|_|anyhow::anyhow!(DENIED))?;let mut u=Url::parse(address).map_err(|_|anyhow::anyhow!(DENIED))?;
    if u.origin()!=b.origin()||u.scheme()!=b.scheme()||u.password().is_some()||u.query().is_some()||u.fragment().is_some(){bail!("Git HTTPS hedefi kayıtlı Bitbucket sunucusuyla eşleşmiyor.")}
    if !u.username().bytes().all(|c|c.is_ascii_alphanumeric()||b"._-".contains(&c)){bail!(DENIED)}
    u.set_username("").map_err(|_|anyhow::anyhow!(DENIED))?;
    let prefix=format!("{}scm/",b.path());let rest=u.path().strip_prefix(&prefix).context("Git hedefi kayıtlı Bitbucket kapsamının dışında.")?;
    let parts=rest.trim_end_matches('/').split('/').collect::<Vec<_>>();
    if parts.len()!=2||parts.iter().any(|p|p.is_empty()||matches!(*p,"."|"..")||!p.bytes().all(|c|c.is_ascii_alphanumeric()||b"._~-".contains(&c))){bail!("Bitbucket Git depo adresi geçersiz.")}
    Ok(u.to_string())
}
fn quote(value:&str)->String{format!("'{}'",value.replace('\\',"/").replace('\'',"'\\''"))}

#[derive(Deserialize,Serialize)]
struct Request {nonce:String,protocol:String,host:String,path:String,authtype:bool}
fn credential_request(bytes:&[u8],nonce:&str)->Result<Request>{
    let text=std::str::from_utf8(bytes).map_err(|_|anyhow::anyhow!(DENIED))?;
    let mut request=Request{nonce:nonce.into(),protocol:String::new(),host:String::new(),path:String::new(),authtype:false};
    let mut fields=std::collections::HashSet::new();
    for line in text.lines().take_while(|l|!l.is_empty()){
        let(k,v)=line.split_once('=').context(DENIED)?;
        if matches!(k,"protocol"|"host"|"path")&&!fields.insert(k){bail!(DENIED)}
        match k{"protocol"=>request.protocol=v.into(),"host"=>request.host=v.into(),"path"=>request.path=v.into(),"capability[]" if v=="authtype"=>request.authtype=true,"password"|"credential"|"url"|"oauth_refresh_token"=>bail!(DENIED),_=>{}}
    }
    if !request.authtype||request.protocol.is_empty()||request.host.is_empty()||request.path.is_empty(){bail!(DENIED)}Ok(request)
}
pub(crate) fn credential_helper(args:&[String])->Result<()> {
    if args.len()!=5{bail!(DENIED)}
    match args[4].as_str(){"capability"=>{print!("version 0\ncapability authtype\n");return Ok(())},"get"=>{},"store"|"erase"=>return Ok(()),_=>bail!(DENIED)}
    let mut input=vec![];std::io::stdin().take(16*1024+1).read_to_end(&mut input)?;
    if input.len()>16*1024{bail!(DENIED)}
    let request=credential_request(&input,&args[3])?;
    let mut stream=channel::connect(&args[2])?;serde_json::to_writer(&mut stream,&request)?;stream.write_all(b"\n")?;
    let mut response=vec![];stream.take(4097).read_to_end(&mut response)?;
    if response.len()>4096||!response.starts_with(b"capability[]=authtype\nauthtype=Bearer\ncredential="){bail!(DENIED)}
    let result=std::io::stdout().write_all(&response);response.fill(0);result?;Ok(())
}
fn request_matches(request:&Request,nonce:&str,address:&str)->bool{
    if request.nonce!=nonce||!request.authtype||request.host.contains(['@','/','\\','?','#'])||request.path.starts_with('/'){return false}
    let Ok(u)=Url::parse(&format!("{}://{}/{}",request.protocol,request.host,request.path))else{return false};
    let Ok(expected)=Url::parse(address)else{return false};
    u.origin()==expected.origin()&&u.query().is_none()&&u.fragment().is_none()&&u.path().trim_end_matches('/')==expected.path().trim_end_matches('/')
}
fn same_file(a:&Path,b:&Path)->bool{match(dunce::canonicalize(a),dunce::canonicalize(b)){(Ok(a),Ok(b))=>if cfg!(windows){a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())}else{a==b},_=>false}}
fn peer_reason(peer:u32,root:u32,owner:&Owner,helper:&Path,http:&[PathBuf])->&'static str{
    if !owner.owns(peer){return "outside-owned-process-group"}
    let Some(p)=channel::process(peer)else{return "client-process-unavailable"};if !same_file(&p.executable,helper){return "unexpected-client-executable"}
    let Some(mut parent)=channel::process(p.parent)else{return "client-parent-unavailable"};
    let name=parent.executable.file_name().and_then(|s|s.to_str()).unwrap_or("").to_ascii_lowercase();
    if matches!(name.as_str(),"sh"|"sh.exe"|"bash"|"bash.exe"){
        if !owner.owns(p.parent){return "shell-outside-owned-group"}
        let Some(next)=channel::process(parent.parent)else{return "shell-parent-unavailable"};parent=next;
    }
    if !http.iter().any(|path|same_file(&parent.executable,path)){return "unexpected-http-transport"}
    if parent.parent==root{return "accepted"}
    // `git remote-https` and Windows' cmd/git.exe can retain forwarding Git
    // processes. Only this installation's exact Git
    // executables may appear in the short chain; arbitrary hook parents fail.
    {
        let Some(prefix)=http.first().and_then(|p|p.parent()?.parent()?.parent())else{return "http-transport-ancestry"};
        let mut allowed=vec![prefix.join(if cfg!(windows){"bin/git.exe"}else{"bin/git"}),prefix.join(if cfg!(windows){"libexec/git-core/git.exe"}else{"libexec/git-core/git"})];
        if let Some(selected)=SELECTED_GIT.with(|v|v.borrow().clone()){allowed.push(selected);}
        let mut pid=parent.parent;
        for _ in 0..4{
            if pid==root{return "accepted"}
            if !owner.owns(pid){break}
            let Some(wrapper)=channel::process(pid)else{break};
            if !allowed.iter().any(|p|same_file(&wrapper.executable,p)){break}
            pid=wrapper.parent;
        }
    }
    "http-transport-ancestry"
}
struct Captured(Vec<u8>);
impl Drop for Captured{fn drop(&mut self){self.0.fill(0)}}
fn capture(mut read:impl Read+Send+'static,overflow:Arc<AtomicBool>)->std::thread::JoinHandle<Captured>{std::thread::spawn(move||{
    let mut kept=vec![];let mut buf=[0;8192];loop{match read.read(&mut buf){Ok(0)|Err(_)=>break,Ok(n)=>{if kept.len()+n<=128*1024{kept.extend_from_slice(&buf[..n]);}else{overflow.store(true,Ordering::SeqCst);}}}}
    buf.fill(0);Captured(kept)
})}
pub(crate) fn tool(core:&Arc<Core>,source:&str,run:&str,args:&Value)->Result<Value>{
    let budget=Budget::new();
    crate::atlassian::check_session_access(core,source,run)?;
    if core.git_push.closing.load(Ordering::SeqCst){bail!(CHANGED)}
    if core.git_push.active.fetch_update(Ordering::SeqCst,Ordering::SeqCst,|n|(n<4).then_some(n+1)).is_err(){bail!("Çok sayıda Git gönderimi var; tamamlanmasını bekle.")}
    let _permit=Permit(&core.git_push);
    let session=core.session(source)?;let directory=PathBuf::from(string(&session,"directory")?);
    let _selection=GitSelection::new(&directory)?;
    let guard=core.repository_operations.lock(&[directory.clone()])?;guard.validate(&[directory.clone()])?;
    check_deadline()?;
    if core.git_push.closing.load(Ordering::SeqCst){bail!(CHANGED)}
    let saved=crate::atlassian::git_connection(core)?;let selected=target(&directory,saved.base(),args)?;
    reject_repository_transport_overrides(&directory)?;
    let caps=inspect(&directory,&["credential","capability"]).map_err(|_|anyhow::anyhow!("Güvenli token ile Git gönderimi Git 2.46 veya üstünü gerektirir. Git'i güncelle."))?;
    if !caps.lines().any(|s|s=="capability authtype"){bail!("Güvenli token ile Git gönderimi Git 2.46 veya üstünü gerektirir. Git'i güncelle.")}
    let helper=std::env::current_exe()?;let exec=PathBuf::from(inspect(&directory,&["--exec-path"])?);
    let http=[exec.join(if cfg!(windows){"git-remote-https.exe"}else{"git-remote-https"}),exec.join(if cfg!(windows){"git-remote-http.exe"}else{"git-remote-http"})];
    let listener=channel::Listener::new()?;let nonce=format!("{}{}",id(),id());
    let helper_cmd=format!("!exec {} --git-credential {} {}",quote(&helper.to_string_lossy()),quote(&listener.endpoint()),quote(&nonce));
    let mut cmd=command(&directory);
    for name in optional_config(&directory,r"^(credential\..*\.helper|http\..*\.(extraheader|cookiefile|savecookies|sslverify|followredirects|proactiveauth|emptyauth))$")?{
        let lower=name.to_ascii_lowercase();let value=if lower.ends_with(".sslverify"){"true"}else if lower.ends_with(".proactiveauth"){"auto"}else if lower.ends_with(".followredirects")||lower.ends_with(".savecookies")||lower.ends_with(".emptyauth"){"false"}else{""};cmd.args(["-c",&format!("{name}={value}")]);
    }
    for setting in ["credential.helper=".to_owned(),format!("credential.helper={helper_cmd}"),format!("credential.{}.helper=",selected.url),format!("credential.{}.helper={helper_cmd}",selected.url),format!("credential.{}.useHttpPath=true",selected.url),"credential.useHttpPath=true".into(),"credential.interactive=false".into(),"http.extraHeader=".into(),"http.cookieFile=".into(),"http.saveCookies=false".into(),"http.sslVerify=true".into(),"http.followRedirects=false".into(),"push.followTags=false".into(),format!("remote.{}.mirror=false",selected.remote)]{cmd.args(["-c",&setting]);}
    for setting in [format!("remote.{}.url=",selected.remote),format!("remote.{}.url={}",selected.remote,selected.url),format!("remote.{}.pushurl=",selected.remote),format!("remote.{}.pushurl={}",selected.remote,selected.url),format!("remote.{}.receivepack=git-receive-pack",selected.remote),"http.proactiveAuth=auto".into(),"http.emptyAuth=false".into()]{cmd.args(["-c",&setting]);}
    crate::provider_network::git_plan(&selected.url)?.apply(&mut cmd);
    cmd.args(["push","--porcelain","--no-follow-tags","--recurse-submodules=no","--",&selected.remote,&format!("{}:refs/heads/{}",selected.head,selected.branch)]);
    crate::atlassian::check_git_connection(core,saved.revision())?;crate::atlassian::check_session_access(core,source,run)?;
    if core.git_push.closing.load(Ordering::SeqCst){bail!(CHANGED)}
    check_deadline()?;
    let mut child=cmd.spawn().map_err(|_|anyhow::anyhow!(FAILED))?;
    let owner=match Owner::new(child.id()){Ok(owner)=>owner,Err(_)=>{let _=child.kill();let _=child.wait();bail!(FAILED)}};
    {let mut owners=core.git_push.owners.lock().unwrap();owners.retain(|o|o.strong_count()>0);owners.push(Arc::downgrade(&owner));}
    let overflow=Arc::new(AtomicBool::new(false));let stdout=capture(child.stdout.take().unwrap(),overflow.clone());let stderr=capture(child.stderr.take().unwrap(),overflow.clone());
    let deadline=budget.0;let mut checked=Instant::now();let mut delivered=0usize;let mut cancelled=false;
    let mut peer_seen=false;let mut peer_accepted=false;let mut path_matched=false;let mut last_peer_reason="not-seen";
    let status=loop{
        if core.git_push.closing.load(Ordering::SeqCst)||Instant::now()>=deadline||overflow.load(Ordering::SeqCst){cancelled=true;break None}
        if let Some(status)=child.try_wait()?{break Some(status)}
        if checked.elapsed()>=Duration::from_millis(250){
            checked=Instant::now();
            if crate::atlassian::check_session_access(core,source,run).is_err()||crate::atlassian::check_git_connection(core,saved.revision()).is_err()||core.session(source).ok().is_none_or(|s|s["directory"]!=session["directory"]){cancelled=true;break None}
        }
        match listener.accept(){
            Ok((mut stream,peer))=>{
                peer_seen=true;
                let accepted=(||->Result<()>{
                    last_peer_reason=peer_reason(peer,child.id(),&owner,&helper,&http);
                    // Proactive authentication supplies the transport before
                    // pre-push hooks run. Never issue a second credential to a
                    // later transport or retry within the same operation.
                    if delivered>=1||last_peer_reason!="accepted"{bail!(DENIED)}
                    peer_accepted=true;
                    let mut bytes=vec![];let mut byte=[0];while bytes.len()<8192{if stream.read(&mut byte)?==0{break}if byte[0]==b'\n'{break}bytes.push(byte[0]);}
                    let request:Request=serde_json::from_slice(&bytes).map_err(|_|anyhow::anyhow!(DENIED))?;
                    if !request_matches(&request,&nonce,&selected.url)||target(&directory,saved.base(),args)?!=selected{bail!(DENIED)}
                    path_matched=true;
                    reject_repository_transport_overrides(&directory)?;
                    crate::atlassian::check_session_access(core,source,run)?;crate::atlassian::check_git_connection(core,saved.revision())?;
                    if core.git_push.closing.load(Ordering::SeqCst){bail!(CHANGED)}
                    check_deadline()?;
                    saved.write_credential(core,&mut stream)?;delivered+=1;Ok(())
                })();
                if accepted.is_err(){let _=stream.write_all(b"quit=true\n\n");}
            },Err(e)if e.kind()==std::io::ErrorKind::WouldBlock=>{},Err(_)=>{cancelled=true;break None}
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    owner.stop();if status.is_none(){let _=child.kill();let _=child.wait();}
    let stdout=stdout.join().map_err(|_|anyhow::anyhow!(FAILED))?;let stderr=stderr.join().map_err(|_|anyhow::anyhow!(FAILED))?;
    // Windows can terminate an owned Job with exit code zero. Shutdown or
    // expiry must still win over that exit code, including the final race.
    cancelled|=core.git_push.closing.load(Ordering::SeqCst)||Instant::now()>=deadline;
    #[cfg(all(feature="desktop-tests",debug_assertions))]
    if std::env::var("WORKFLOW_TEST_MODE").as_deref()==Ok("1"){
        let text=String::from_utf8_lossy(&stderr.0).to_ascii_lowercase();
        let kind=if text.contains("could not read username"){"username-unavailable"}else if text.contains("could not read password"){"password-unavailable"}else if text.contains("authentication failed"){"authentication-failed"}else if text.contains("not a git repository"){"not-repository"}else if text.contains("cannot run")||text.contains("cannot exec"){"helper-launch"}else if text.contains("403"){"http-403"}else if text.contains("401"){"http-401"}else if text.contains("ssl")||text.contains("certificate"){"tls"}else if text.contains("connection")||text.contains("connect"){"network"}else if text.contains("protocol"){"protocol"}else{"other"};
        let flags=["proactive","ssl backend","ssl connection","certificate","resolve","empty","malformed","hostname","plaintext","encrypted","unsupported","invalid","credentials","helper"].iter().filter(|s|text.contains(**s)).copied().collect::<Vec<_>>();
        let _=atomic(&core.directory.join("git-push-diagnostic.json"),&serde_json::to_vec(&json!({"peerSeen":peer_seen,"peerAccepted":peer_accepted,"peerReason":last_peer_reason,"pathMatched":path_matched,"delivered":delivered,"exitCode":status.and_then(|s|s.code()),"failureKind":kind,"failureFlags":flags,"cancelled":cancelled})).unwrap());
    }
    if cancelled{bail!("Git gönderiminin sonucu doğrulanamadı; bağlantı değişmiş veya zaman aşımı oluşmuş olabilir. Yeniden göndermeden uzak dalı kontrol et.")}
    if !status.is_some_and(|s|s.success()){
        let message=String::from_utf8_lossy(&stderr.0);
        if message.contains("403"){bail!("Bitbucket Git gönderimini reddetti (HTTP 403). Token yazma yetkisini, hesap/depo erişimini ve hedef dal kısıtlarını kontrol et.")}
        if message.contains("401"){bail!("Bitbucket Git kimlik doğrulaması başarısız (HTTP 401). Kayıtlı token'ın geçerliliğini kontrol et.")}
        if String::from_utf8_lossy(&stdout.0).contains("non-fast-forward"){bail!("Uzak dal ilerlemiş; önce değişiklikleri alıp birleştir. Force-push yapılmadı.")}
        bail!(FAILED)
    }
    if delivered==0{bail!("Git işlemi tamamlandı ancak kayıtlı token'ın kullanımı doğrulanamadı. Uzak dalı kontrol et.")}
    Ok(json!({"pushed":true,"remote":selected.remote,"branch":selected.branch,"commit":selected.head,"authentication":"workflow-bitbucket","credentialsExposed":false}))
}

#[cfg(test)]mod tests{
    use super::*;
    #[test]fn expired_overall_budget_rejects_before_any_git_process_and_is_cleared(){
        let budget=Budget::new();
        assert!(check_deadline().is_ok());
        OPERATION_DEADLINE.with(|v|v.set(Some(Instant::now())));
        let error=read_git(Path::new("missing-generated-directory"),&["--version"]).unwrap_err();
        assert_eq!(error.to_string(),TIMED_OUT);
        drop(budget);assert!(OPERATION_DEADLINE.with(|v|v.get().is_none()));
    }
    #[test]fn authenticated_destination_cannot_escape_saved_service(){
        let base="https://code.example.invalid/bitbucket/";
        assert!(checked_url(base,"https://code.example.invalid/bitbucket/scm/DEMO/repo.git").is_ok());
        assert_eq!(checked_url(base,"https://user@code.example.invalid/bitbucket/scm/DEMO/repo.git").unwrap(),"https://code.example.invalid/bitbucket/scm/DEMO/repo.git");
        let with_password=format!("https://user:{}@code.example.invalid/bitbucket/scm/DEMO/repo.git",id());
        for address in ["http://code.example.invalid/bitbucket/scm/DEMO/repo.git","https://other.example.invalid/bitbucket/scm/DEMO/repo.git","https://code.example.invalid/scm/DEMO/repo.git",&with_password,"https://code.example.invalid/bitbucket/scm/DEMO/repo.git?next=x","https://code.example.invalid/bitbucket/scm/DEMO/extra/repo.git","https://code.example.invalid/bitbucket/scm/DEMO/a%2fb.git"]{assert!(checked_url(base,address).is_err())}
    }
    #[test]fn helper_requires_capability_and_exact_repository(){
        let nonce=id();let r=credential_request(b"capability[]=authtype\nprotocol=https\nhost=code.example.invalid\npath=scm/DEMO/repo.git\n\n",&nonce).unwrap();
        assert!(request_matches(&r,&nonce,"https://code.example.invalid/scm/DEMO/repo.git"));
        assert!(!request_matches(&r,&id(),"https://code.example.invalid/scm/DEMO/repo.git"));
        assert!(!request_matches(&r,&nonce,"https://code.example.invalid/scm/DEMO/other.git"));
        assert!(credential_request(b"protocol=https\nhost=code.example.invalid\npath=x\n",&nonce).is_err());
        assert!(credential_request(b"capability[]=authtype\nprotocol=https\nprotocol=http\nhost=code.example.invalid\npath=x\n",&nonce).is_err());
    }
}
