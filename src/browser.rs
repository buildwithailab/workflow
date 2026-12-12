use crate::core::*;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl};
use tungstenite::{stream::MaybeTlsStream, Message, WebSocket};

#[cfg(windows)]
pub(crate) mod resources;

pub struct Remote {
    socket: Option<WebSocket<MaybeTlsStream<TcpStream>>>,
    socket_url: String,
    sequence: u64,
}
impl Remote {
    fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let retry=matches!(method,"DOM.getDocument"|"DOM.describeNode"|"DOM.getBoxModel"|"Runtime.getProperties"|"Page.captureScreenshot"|"Page.getNavigationHistory"|"Browser.getVersion");
        for attempt in 0..=1 {
            match self.call_once(method,params.clone()) {
                Ok(value)=>return Ok(value),
                Err(error) if error.downcast_ref::<tungstenite::Error>().is_some()=>{
                    self.socket=None;
                    if retry&&attempt==0{continue;}
                    bail!("Chrome bağlantısı kesildi. Yenile ile tekrar bağlan. İşlemin sonucu doğrulanamadı.");
                }
                Err(error)=>return Err(error),
            }
        }
        unreachable!()
    }
    fn call_once(&mut self, method:&str,params:Value)->Result<Value> {
        if self.socket.is_none(){
            let endpoint=url::Url::parse(&self.socket_url)?;
            if endpoint.scheme()!="ws"||endpoint.host_str()!=Some("127.0.0.1")||endpoint.port().is_none(){bail!("Chrome bağlantısı yerel değil");}
            let (mut socket,_)=tungstenite::connect(self.socket_url.as_str())?;
            if let MaybeTlsStream::Plain(stream)=socket.get_mut(){
                stream.set_read_timeout(Some(Duration::from_secs(12)))?;
                stream.set_write_timeout(Some(Duration::from_secs(12)))?;
            }
            self.socket=Some(socket);
        }
        self.sequence += 1;
        let id = self.sequence;
        let socket=self.socket.as_mut().unwrap();
        socket.send(Message::Text(
            json!({"id":id,"method":method,"params":params})
                .to_string()
                .into(),
        ))?;
        loop {
            let message = socket.read()?;
            if let Message::Text(text) = message {
                let v: Value = serde_json::from_str(text.as_str())?;
                if v["id"] == id {
                    if v["error"].is_object() {
                        bail!("Chrome: {}", v["error"])
                    }
                    return Ok(v["result"].clone());
                }
            }
        }
    }
}
#[derive(Clone)]
pub struct Page {
    pub id: String,
    pub session: String,
    pub label: String,
    pub mode: String,
    pub url: String,
    pub title: String,
    pub picked: Option<Value>,
    pub node: Option<i64>,
    pub picking: bool,
    pub pick_epoch: u64,
    #[cfg(windows)]
    resources: Arc<resources::Tab>,
    pub poll_gate: Arc<tokio::sync::Mutex<()>>,
    pub revision: u64,
    pub remote: Option<Arc<Mutex<Remote>>>,
    #[cfg(target_os = "macos")]
    load_error: Arc<Mutex<Option<&'static str>>>,
    #[cfg(target_os = "macos")]
    load_notice: Arc<Mutex<Option<&'static str>>>,
}
impl Page {
    fn load_error(&self) -> Option<&'static str> {
        #[cfg(windows)]
        if self.resources.failed.load(std::sync::atomic::Ordering::Acquire) {
            return Some("Tarayıcı sekmesi kapandı. Sayfayı geri getirmek için Yenile’ye bas.");
        }
        #[cfg(target_os = "macos")]
        { *self.load_error.lock().unwrap() }
        #[cfg(not(target_os = "macos"))]
        { None }
    }
    fn load_notice(&self) -> Option<&'static str> {
        #[cfg(target_os = "macos")]
        { *self.load_notice.lock().unwrap() }
        #[cfg(not(target_os = "macos"))]
        { None }
    }
    pub fn public(&self) -> Value {
        json!({"id":self.id,"sessionId":self.session,"mode":self.mode,"url":self.url,"title":self.title,"picked":self.picked,"picking":self.picking,"revision":self.revision,"loadError":self.load_error(),"loadNotice":self.load_notice()})
    }
}
#[derive(Default)]
pub struct BrowserState {
    pub pages: HashMap<String, Page>,
    pub active: HashMap<String, String>,
    pub chrome: HashMap<String, String>,
    visible: Option<String>,
    viewport_generation: u64,
    traces: HashMap<String, TraceHistory>,
    trace_order: VecDeque<String>,
    #[cfg(target_os = "macos")]
    popup_opening: HashMap<String, usize>,
}
const TRACE_CACHE_SESSIONS: usize = 16;
const TRACE_IMAGE_BUDGET: usize = 16 * 1024 * 1024;
const TRACE_FILE_LIMIT: u64 = 4 * 1024 * 1024;
#[cfg(all(target_os = "macos", feature = "desktop-tests", debug_assertions))]
static TEST_POPUP_REQUESTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct OpenReservation(Arc<Core>);
impl OpenReservation {
    fn new(core:&Arc<Core>) -> Self {
        let _operation=core.operations.lock().unwrap();
        core.browser_opening.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
        Self(core.clone())
    }
}
impl Drop for OpenReservation {
    fn drop(&mut self) { self.0.browser_opening.fetch_sub(1,std::sync::atomic::Ordering::SeqCst); }
}
#[derive(Default, Deserialize, Serialize)]
struct TraceHistory {
    steps: VecDeque<TraceStep>,
    passed: u64,
    failed: u64,
    total: u64,
}
impl TraceHistory {
    fn record(&mut self, step: TraceStep) {
        self.total += 1;
        if step.details["kind"] == "assert" {
            if step.details["passed"] == true {
                self.passed += 1;
            } else {
                self.failed += 1;
            }
        }
        self.steps.push_back(step);
        while self.steps.len() > 100 {
            self.steps.pop_front();
        }
        for step in self
            .steps
            .iter_mut()
            .rev()
            .filter(|step| step.image.is_some())
            .skip(4)
        {
            step.image = None;
        }
    }
}
#[derive(Deserialize, Serialize)]
struct TraceStep {
    details: Value,
    #[serde(skip)]
    image: Option<String>,
}
impl TraceStep {
    fn public(&self) -> Value {
        let mut details = self.details.clone();
        if let Some(fields) = details.as_object_mut() {
            fields.insert("hasImage".into(), json!(self.image.is_some()));
        }
        details
    }
}
fn trace_path(core: &Core, sid: &str) -> PathBuf {
    core.directory
        .join("browser-traces")
        .join(format!("{}.json", hash(sid.as_bytes())))
}
fn trace_history<'a>(
    core: &Core,
    sid: &str,
    browser: &'a mut BrowserState,
) -> Result<&'a mut TraceHistory> {
    use std::collections::hash_map::Entry;
    browser.touch_trace(sid);
    Ok(match browser.traces.entry(sid.to_owned()) {
        Entry::Occupied(entry) => entry.into_mut(),
        Entry::Vacant(entry) => {
            let path = trace_path(core, sid);
            let file = match fs::File::open(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    fs::File::open(path.with_extension("previous"))
                }
                result => result,
            };
            let history:TraceHistory = match file {
                Ok(file) => {
                    use std::io::Read;
                    if file.metadata()?.len()>TRACE_FILE_LIMIT { bail!("Tarayıcı kaydı boyut sınırını aşıyor; dosya korundu"); }
                    serde_json::from_reader(std::io::BufReader::with_capacity(64*1024,file.take(TRACE_FILE_LIMIT+1))).context("Tarayıcı kaydı okunamadı")?
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => TraceHistory::default(),
                Err(e) => return Err(e.into()),
            };
            if history.steps.len()>100 { bail!("Tarayıcı kaydı adım sınırını aşıyor; dosya korundu"); }
            entry.insert(history)
        }
    })
}
fn save_trace(core: &Core, sid: &str, history: &TraceHistory) -> Result<()> {
    atomic(&trace_path(core, sid), &serde_json::to_vec(history)?)
}
impl BrowserState {
    fn request_viewport(&mut self) -> u64 {
        self.viewport_generation = self.viewport_generation.wrapping_add(1);
        self.viewport_generation
    }
    pub(crate) fn clear_trace_cache(&mut self) { self.traces.clear(); self.trace_order.clear(); }
    fn touch_trace(&mut self,sid:&str) {
        self.trace_order.retain(|id|id!=sid);
        if !self.traces.contains_key(sid) {
            while self.traces.len()>=TRACE_CACHE_SESSIONS {
                let old=self.trace_order.pop_front().or_else(||self.traces.keys().next().cloned());
                if let Some(old)=old { self.traces.remove(&old); } else { break; }
            }
        }
        self.trace_order.push_back(sid.into());
    }
    fn limit_trace_images(&mut self) {
        let mut bytes:usize=self.traces.values().flat_map(|history|&history.steps).filter_map(|step|step.image.as_ref()).map(String::len).sum();
        for id in &self.trace_order {
            if bytes<=TRACE_IMAGE_BUDGET { break; }
            if let Some(history)=self.traces.get_mut(id) {
                for step in &mut history.steps {
                    if bytes<=TRACE_IMAGE_BUDGET { break; }
                    if let Some(image)=step.image.take() { bytes-=image.len(); }
                }
            }
        }
    }
    pub fn close(&mut self) {
        for p in self.pages.values() {
            if let Some(r) = &p.remote {
                if let Some(socket)=r.lock().unwrap().socket.as_mut(){let _=socket.close(None);}
            }
        }
    }
}
fn update_existing_page(core:&Core,p:&Page) -> Result<()> {
    let mut browser=core.browsers.lock().unwrap();
    let current=browser.pages.get_mut(&p.id).context("Tarayıcı sekmesi kapandı")?;
    *current=p.clone();
    Ok(())
}
pub fn url(value: &str) -> Result<url::Url> {
    let raw = value.trim();
    let normalized = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let u = url::Url::parse(&normalized)?;
    if !["http", "https"].contains(&u.scheme())
        || !u.username().is_empty()
        || u.password().is_some()
    {
        bail!("HTTP veya HTTPS web adresi gir")
    };
    Ok(u)
}
fn get(core: &Core, args: &Value) -> Result<Page> {
    let id = if let Some(id) = args["pageId"].as_str() {
        id.to_string()
    } else {
        core.browsers
            .lock()
            .unwrap()
            .active
            .get(string(args, "sessionId")?)
            .cloned()
            .context("Önce bir tarayıcı sekmesi aç")?
    };
    let b = core.browsers.lock().unwrap();
    let p = b.pages.get(&id).context("Tarayıcı sekmesi kapalı")?;
    if args["sessionId"].as_str().is_some_and(|s| s != p.session) {
        bail!("Sekme başka bir oturuma ait")
    };
    Ok(p.clone())
}
fn changed(core: &Core, p: &Page) {
    core.emit("browser", p.public());
}

#[cfg(target_os = "macos")]
fn popup_target(address: &url::Url) -> bool {
    matches!(address.scheme(), "http" | "https") && address.username().is_empty() && address.password().is_none()
}

#[cfg(target_os = "macos")]
fn queue_popup(core: Arc<Core>, opener: String, address: url::Url, pending: Arc<std::sync::atomic::AtomicBool>) {
    use std::sync::atomic::Ordering;
    if pending.swap(true, Ordering::SeqCst) { return; }
    struct Pending(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for Pending { fn drop(&mut self) { self.0.store(false, Ordering::SeqCst); } }
    struct Reservation { core: Arc<Core>, session: String }
    impl Drop for Reservation {
        fn drop(&mut self) {
            let mut browser = self.core.browsers.lock().unwrap();
            if let Some(count) = browser.popup_opening.get_mut(&self.session) {
                *count -= 1;
                if *count == 0 { browser.popup_opening.remove(&self.session); }
            }
            self.core.browser_opening.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let task: std::pin::Pin<Box<dyn std::future::Future<Output=()> + Send>> = Box::pin(async move {
        let _pending = Pending(pending);
        let admitted = (|| -> Result<(String, Reservation)> {
            let _operation = core.operations.lock().unwrap();
            let mut browser = core.browsers.lock().unwrap();
            let parent = browser.pages.get(&opener).context("Tarayıcı sekmesi kapandı")?;
            let session = parent.session.clone();
            // Automatic new-window requests cannot create an unbounded set of tabs.
            // Count registered pages and reservations from every opener of this session.
            if browser.pages.len() + browser.popup_opening.values().sum::<usize>() >= 64
                || browser.pages.values().filter(|p|p.session == session).count()
                    + browser.popup_opening.get(&session).copied().unwrap_or(0) >= 16 {
                bail!("Yeni sekme açılamadı. Birkaç sekmeyi kapatıp yeniden dene.");
            }
            *browser.popup_opening.entry(session.clone()).or_default() += 1;
            core.browser_opening.fetch_add(1, Ordering::SeqCst);
            Ok((session.clone(), Reservation { core: core.clone(), session }))
        })();
        let result = async {
            let (sid, _reservation) = admitted?;
            #[cfg(all(feature = "desktop-tests", debug_assertions))]
            if std::env::var("WORKFLOW_TEST_MODE").as_deref() == Ok("1") {
                let start = Instant::now();
                while core.directory.join("popup-admission-test-hold").is_file() && start.elapsed() < Duration::from_secs(5) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
            core.session(&sid)?;
            let page = native_page(&core, &sid, address).await?;
            let owned = core.browsers.lock().unwrap().pages.get(&opener).is_some_and(|p|p.session == sid);
            if !owned || core.session(&sid).is_err() {
                if let Some(view) = core.app.get_webview(&page.label) { let _ = view.close(); }
                core.browsers.lock().unwrap().pages.remove(&page.id);
                return Ok::<_,anyhow::Error>(());
            }
            core.browsers.lock().unwrap().active.insert(sid, page.id.clone());
            if let Some(parent) = core.browsers.lock().unwrap().pages.get(&opener) {
                *parent.load_notice.lock().unwrap() = None;
                changed(&core, parent);
            }
            changed(&core, &page);
            Ok(())
        }.await;
        if result.is_err() {
            if let Some(parent) = core.browsers.lock().unwrap().pages.get(&opener) {
                *parent.load_notice.lock().unwrap() = Some("Yeni sekme açılamadı. Birkaç sekmeyi kapatıp yeniden dene.");
                changed(&core, parent);
            }
        }
    });
    tauri::async_runtime::spawn(task);
}

async fn cdp(core: &Arc<Core>, p: &Page, method: &str, params: Value) -> Result<Value> {
    if let Some(remote) = p.remote.clone() {
        let method = method.to_string();
        return tauri::async_runtime::spawn_blocking(move || {
            remote.lock().unwrap().call(&method, params)
        })
        .await?;
    }
    let w = core
        .app
        .get_webview(&p.label)
        .context("Tarayıcı görünümü kapalı")?;
    #[cfg(windows)]
    {
        let _use = p.resources.enter(&w).await?;
        return webview_cdp(&w, method, params).await;
    }
    #[cfg(target_os = "macos")]
    return crate::platform::macos::webview::protocol(&w, method, params).await;
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (w, method, params);
        bail!("Bu platformda otomasyon için Chrome modunu kullan")
    }
}

#[cfg(windows)]
pub(crate) async fn webview_cdp(w: &tauri::Webview, method: &str, params: Value) -> Result<Value> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::PCWSTR;
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let method = method.to_string();
    let params = params.to_string();
    w.with_webview(move |platform| {
        let result = (|| -> Result<()> {
            unsafe {
                let web = platform.controller().CoreWebView2()?;
                let m = method.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
                let a = params.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
                let t = tx.clone();
                let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |error, result| {
                        let value = error
                            .map_err(|w| anyhow!(w))
                            .and_then(|_| serde_json::from_str(&result).map_err(Into::into));
                        if let Some(tx) = t.lock().unwrap().take() {
                            let _ = tx.send(value);
                        }
                        Ok(())
                    },
                ));
                web.CallDevToolsProtocolMethod(PCWSTR(m.as_ptr()), PCWSTR(a.as_ptr()), &callback)?;
            }
            Ok(())
        })();
        if let Err(w) = result {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(Err(w));
            }
        }
    })?;
    tokio::time::timeout(Duration::from_secs(15), rx)
        .await
        .context("Tarayıcı yanıtı gecikti")?
        .context("Tarayıcı kapandı")?
}
#[cfg(target_os = "macos")]
pub(crate) async fn webview_cdp(w: &tauri::Webview, method: &str, params: Value) -> Result<Value> {
    crate::platform::macos::webview::protocol(w, method, params).await
}
async fn eval(core: &Arc<Core>, p: &Page, script: &str) -> Result<Value> {
    let r = cdp(
        core,
        p,
        "Runtime.evaluate",
        json!({"expression":script,"returnByValue":true,"awaitPromise":true,"userGesture":true}),
    )
    .await?;
    if !r["exceptionDetails"].is_null() {
        bail!("Sayfa işlemi başarısız: {}", r["exceptionDetails"]["text"])
    }
    Ok(r["result"]["value"].clone())
}
#[cfg(windows)]
fn install_events(core: &Arc<Core>, p: &Page) -> Result<()> {
    use webview2_com::DevToolsProtocolEventReceivedEventHandler;
    use windows::core::PCWSTR;
    let c = core.clone();
    let pid = p.id.clone();
    let w = core.app.get_webview(&p.label).context("Tarayıcı kapalı")?;
    let weak = Arc::downgrade(core);
    let page_id = p.id.clone();
    crate::diagnostics::install_webview(&w, move || {
        let Some(core) = weak.upgrade() else { return };
        // Never retry POSTs, browser actions or provider input after a crash.
        let mut state = core.browsers.lock().unwrap();
        if let Some(page) = state.pages.get_mut(&page_id) {
            page.resources.failed.store(true, std::sync::atomic::Ordering::Release);
            page.picking = false;
            page.picked = None;
            page.node = None;
            page.pick_epoch += 1;
            page.revision += 1;
            changed(&core, page);
        }
    });
    w.with_webview(move |platform| unsafe {
        let Ok(web) = platform.controller().CoreWebView2() else {
            return;
        };
        for event in [
            "Overlay.inspectNodeRequested",
            "Overlay.inspectModeCanceled",
            "Page.frameNavigated",
        ] {
            let event_name = event.to_string();
            let wide = event.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let Ok(receiver) = web.GetDevToolsProtocolEventReceiver(PCWSTR(wide.as_ptr())) else {
                continue;
            };
            let c = c.clone();
            let pid = pid.clone();
            let callback =
                DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut raw = windows::core::PWSTR::null();
                        args.ParameterObjectAsJson(&mut raw)?;
                        let text = webview2_com::CoTaskMemPWSTR::from(raw).to_string();
                        if let Ok(v) = serde_json::from_str::<Value>(&text) {
                            let mut b = c.browsers.lock().unwrap();
                            if let Some(p) = b.pages.get_mut(&pid) {
                                if event_name.starts_with("Overlay") {
                                    p.node = v["backendNodeId"].as_i64();
                                    p.picking = false;
                                    p.pick_epoch += 1;
                                } else if v["frame"]["parentId"].is_null() {
                                    p.revision += 1;
                                    p.resources.failed.store(false, std::sync::atomic::Ordering::Release);
                                    p.resources.touch();
                                    p.picking = false;
                                    p.pick_epoch += 1;
                                    p.picked = None;
                                    p.node = None;
                                    p.url = v["frame"]["url"].as_str().unwrap_or("").to_string();
                                }
                                changed(&c, p);
                            }
                        }
                    }
                    Ok(())
                }));
            let mut token = 0i64;
            let _ = receiver.add_DevToolsProtocolEventReceived(&callback, &mut token);
        }
    })?;
    Ok(())
}
async fn native_page(core: &Arc<Core>, sid: &str, address: url::Url) -> Result<Page> {
    let pid = id();
    let label = format!("page-{pid}");
    let p = Page {
        id: pid.clone(),
        session: sid.into(),
        label: label.clone(),
        mode: "embedded".into(),
        url: address.to_string(),
        title: address.host_str().unwrap_or("Sayfa").into(),
        picked: None,
        node: None,
        picking: false,
        pick_epoch: 0,
        #[cfg(windows)]
        resources: Arc::default(),
        poll_gate: Arc::new(tokio::sync::Mutex::new(())),
        revision: 0,
        remote: None,
        #[cfg(target_os = "macos")]
        load_error: Arc::new(Mutex::new(None)),
        #[cfg(target_os = "macos")]
        load_notice: Arc::new(Mutex::new(None)),
    };
    let (window, app) = (
        core.app
            .get_window("main")
            .context("Uygulama penceresi yok")?,
        core.app.clone(),
    );
    let directory = core.directory.join("browser-profiles").join(sid);
    fs::create_dir_all(&directory)?;
    // Observe native navigation failures before starting even a very fast request.
    #[cfg(target_os = "macos")]
    let initial = url::Url::parse("about:blank")?;
    #[cfg(not(target_os = "macos"))]
    let initial = address.clone();
    let builder=tauri::webview::WebviewBuilder::new(&label,WebviewUrl::External(initial)).data_directory(directory).initialization_script("if(/json|text\\/plain/.test(document.contentType)){addEventListener('DOMContentLoaded',()=>{document.documentElement.style.background='#f8fafc';document.documentElement.style.color='#17202a';document.body.style.color='#17202a';});}");
    #[cfg(target_os = "macos")]
    let builder = {
        let c = core.clone();
        let page_id = p.id.clone();
        let popup_core = Arc::downgrade(core);
        let opener = p.id.clone();
        let pending = Arc::new(std::sync::atomic::AtomicBool::new(false));
        builder.data_store_identifier(crate::platform::macos::data_store(&core.directory, &format!("browser:{sid}")))
            .on_new_window(move |address, _| {
                #[cfg(all(feature = "desktop-tests", debug_assertions))]
                TEST_POPUP_REQUESTS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if popup_target(&address) {
                    if let Some(core) = popup_core.upgrade() { queue_popup(core, opener.clone(), address, pending.clone()); }
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .on_page_load(move |_, payload| {
                if payload.url().as_str() == "about:blank" { return; } // initial observer bootstrap
                if let Some(page) = c.browsers.lock().unwrap().pages.get_mut(&page_id) {
                    page.revision += 1;
                    page.pick_epoch += 1;
                    page.picking = false;
                    page.picked = None;
                    page.node = None;
                    page.url = payload.url().to_string();
                    changed(&c,page);
                }
            })
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    core.app.run_on_main_thread(move || {
        let r = window
            .add_child(
                builder,
                LogicalPosition::new(0., 0.),
                LogicalSize::new(900., 650.),
            )
            .map_err(|w| anyhow!(w));
        if let Ok(w) = &r {
            let _ = w.hide();
        }
        let _ = tx.send(r.map(|_| ()));
        let _ = app;
    })?;
    rx.await??;
    core.browsers.lock().unwrap().pages.insert(pid, p.clone());
    #[cfg(target_os = "macos")]
    {
        use crate::platform::macos::webview::{observe_navigation, NavigationEvent};
        let view = core.app.get_webview(&p.label).context("Tarayıcı görünümü kapalı")?;
        let weak = Arc::downgrade(core);
        let page_id = p.id.clone();
        let callback = Arc::new(move |event| {
            if let Some(core) = weak.upgrade() {
                if let Some(page) = core.browsers.lock().unwrap().pages.get_mut(&page_id) {
                    *page.load_error.lock().unwrap() = match event { NavigationEvent::Failed(message) => Some(message), _ => None };
                    *page.load_notice.lock().unwrap() = None;
                    page.revision += 1;
                    page.pick_epoch += 1;
                    page.picked = None;
                    page.node = None;
                    page.picking = false;
                    changed(&core, page);
                }
            }
        });
        let result = async {
            observe_navigation(&view, callback).await?;
            view.navigate(address).map_err(|_|anyhow!("Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et."))
        }.await;
        if let Err(error) = result {
            let _ = view.close();
            core.browsers.lock().unwrap().pages.remove(&p.id);
            return Err(error);
        }
    }
    #[cfg(windows)]
    {
        install_events(core, &p)?;
        cdp(core, &p, "Page.enable", json!({})).await?;
    }
    Ok(p)
}
fn http_json(port: u16, path: &str) -> Result<Value> {
    use std::io::{BufRead, BufReader};
    let mut s = TcpStream::connect(("127.0.0.1", port))?;
    s.set_read_timeout(Some(Duration::from_secs(3)))?;
    write!(
        s,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )?;
    let mut reader = BufReader::new(s);
    let mut status = String::new();
    reader.read_line(&mut status)?;
    if !status.contains(" 200 ") {
        bail!("Chrome yerel bağlantısı yanıt vermedi")
    }
    let mut length = None;
    let mut header_size = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line)?;
        header_size += line.len();
        if header_size > 16384 {
            bail!("Chrome başlık sınırı aşıldı")
        };
        if line == "\r\n" || line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("Content-Length") {
                length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let length = length
        .filter(|n| *n <= 2 * 1024 * 1024)
        .context("Chrome yanıt uzunluğu geçersiz")?;
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}
fn chrome_exe() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    return [PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), home().join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome")].into_iter().find(|p| crate::terminal::executable_file(p));
    #[cfg(not(target_os = "macos"))]
    [
        PathBuf::from("C:/Program Files/Google/Chrome/Application/chrome.exe"),
        PathBuf::from("C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"),
        home().join("AppData/Local/Google/Chrome/Application/chrome.exe"),
    ]
    .into_iter()
    .find(|p| p.is_file())
}
async fn chrome_page(core: &Arc<Core>, sid: &str, address: url::Url) -> Result<Page> {
    let c = core.clone();
    let sid = sid.to_string();
    let address = address.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = c.directory.join("chrome-profiles").join(&sid);
        fs::create_dir_all(&dir)?;
        let active = dir.join("DevToolsActivePort");
        let existing = || -> Result<u16> {
            let text = fs::read_to_string(&active)?;
            let port = text
                .lines()
                .next()
                .context("Chrome portu yok")?
                .parse::<u16>()?;
            http_json(port, "/json/version")?;
            Ok(port)
        };
        let port = match existing() {
            Ok(p) => p,
            Err(_) => {
                let _ = fs::remove_file(&active);
                let mut command=std::process::Command::new(chrome_exe().context("Google Chrome kurulu değil")?);
                command.args([
                        "--remote-debugging-address=127.0.0.1",
                        "--remote-debugging-port=0",
                        "--no-first-run",
                        "--no-default-browser-check",
                        &format!("--user-data-dir={}", dir.display()),
                    ]);
                // Let CDP create the requested page. A native startup window
                // otherwise leaves an unrelated blank tab on macOS.
                #[cfg(target_os = "macos")]
                command.arg("--no-startup-window");
                #[cfg(not(target_os = "macos"))]
                command.arg("about:blank");
                command
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()?;
                let mut port = None;
                for _ in 0..100 {
                    std::thread::sleep(Duration::from_millis(150));
                    if let Ok(p) = existing() {
                        port = Some(p);
                        break;
                    }
                }
                port.context("Chrome bağlantısı kurulamadı")?
            }
        };
        let info = http_json(port, "/json/version")?;
        let socket_url = string(&info, "webSocketDebuggerUrl")?;
        let u = url::Url::parse(socket_url)?;
        if u.scheme() != "ws" || u.host_str() != Some("127.0.0.1") || u.port() != Some(port) {
            bail!("Chrome bağlantısı yerel değil")
        }
        let (mut socket, _) = tungstenite::connect(socket_url)?;
        if let MaybeTlsStream::Plain(stream) = socket.get_mut() {
            stream.set_read_timeout(Some(Duration::from_secs(12)))?;
        }
        let mut browser = Remote {
            socket:Some(socket),socket_url:socket_url.into(),
            sequence: 0,
        };
        let target = browser.call("Target.createTarget", json!({"url":address}))?;
        let tid = string(&target, "targetId")?;
        #[cfg(target_os = "macos")]
        browser.call("Target.activateTarget", json!({"targetId":tid}))?;
        let targets = http_json(port, "/json/list")?;
        let target = targets
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .context("Chrome sekmesi bulunamadı")?;
        let es = string(target, "webSocketDebuggerUrl")?;
        let (mut socket, _) = tungstenite::connect(es)?;
        if let MaybeTlsStream::Plain(stream) = socket.get_mut() {
            stream.set_read_timeout(Some(Duration::from_secs(12)))?;
        }
        let p = Page {
            id: id(),
            session: sid.clone(),
            label: tid.into(),
            mode: "chrome".into(),
            url: address,
            title: "Chrome".into(),
            picked: None,
            node: None,
            picking: false,
            pick_epoch: 0,
            #[cfg(windows)]
            resources: Arc::default(),
            poll_gate: Arc::new(tokio::sync::Mutex::new(())),
            revision: 0,
            remote: Some(Arc::new(Mutex::new(Remote {
                socket:Some(socket),socket_url:es.into(),
                sequence: 0,
            }))),
            #[cfg(target_os = "macos")]
            load_error: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "macos")]
            load_notice: Arc::new(Mutex::new(None)),
        };
        c.browsers
            .lock()
            .unwrap()
            .chrome
            .insert(sid, port.to_string());
        c.browsers
            .lock()
            .unwrap()
            .pages
            .insert(p.id.clone(), p.clone());
        Ok(p)
    })
    .await?
}
// All new child views start hidden. Only one embedded page owns the viewport.
fn hide_previous(core: &Core, browser: &mut BrowserState, next: Option<&str>) {
    if browser.visible.as_deref() == next { return; }
    if let Some(p) = browser.visible.take().and_then(|id| browser.pages.get(&id)) {
        #[cfg(windows)]
        p.resources.touch();
        if let Some(w) = core.app.get_webview(&p.label) { let _ = w.hide(); }
    }
}

pub async fn dispatch(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    let _reservation=OpenReservation::new(core);
    #[cfg(all(target_os = "macos", feature = "desktop-tests", debug_assertions))]
    if action == "test_navigation_observers" && std::env::var("WORKFLOW_TEST_MODE").as_deref()==Ok("1") {
        return Ok(json!({"count":crate::platform::macos::webview::navigation_observer_count(),"popupRequests":TEST_POPUP_REQUESTS.load(std::sync::atomic::Ordering::SeqCst),"popupOpening":core.browsers.lock().unwrap().popup_opening.values().sum::<usize>()}));
    }
    #[cfg(all(target_os = "macos", feature = "desktop-tests", debug_assertions))]
    if action == "test_popup" && std::env::var("WORKFLOW_TEST_MODE").as_deref()==Ok("1") {
        let parent = get(core,args)?;
        let address = url::Url::parse(string(args,"url")?)?;
        if !popup_target(&address) { bail!("Yeni sekme hedefi geçersiz."); }
        queue_popup(core.clone(), parent.id, address, Arc::new(std::sync::atomic::AtomicBool::new(false)));
        return Ok(json!(true));
    }
    if let Some(sid)=args["sessionId"].as_str() {
        let session=core.session(sid)?;
        if matches!(action,"open"|"external") && session["workspaceCleanupPending"]==true {
            bail!("Oturum silme işlemi tamamlanmadı. Önce silme işlemini tamamla.");
        }
    }
    #[cfg(all(windows, feature = "desktop-tests", debug_assertions))]
    if action == "test_idle_tabs" && std::env::var("WORKFLOW_TEST_MODE").as_deref() == Ok("1") {
        let page = get(core, args)?;
        return Ok(json!(resources::test_sweep(core, &page).await?));
    }
    if action == "external" {
        core.session(string(args,"sessionId")?)?;
        if args["browser"] != "safari" { bail!("Geçersiz dış tarayıcı"); }
        let address=url(string(args,"url")?)?;
        #[cfg(target_os = "macos")]
        {
            let destination=address.to_string();
            tauri::async_runtime::spawn_blocking(move || -> Result<()> {
                let status=std::process::Command::new("/usr/bin/open")
                    .args(["-b","com.apple.Safari",destination.as_str()])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()?;
                if !status.success() {bail!("Safari açılamadı. Safari kurulumunu kontrol et.");}
                Ok(())
            }).await??;
            return Ok(json!({"external":true,"browser":"safari","url":address.as_str(),"automationSupported":false}));
        }
        #[cfg(not(target_os = "macos"))]
        { let _=address; bail!("Safari yalnızca macOS’ta kullanılabilir"); }
    }
    if matches!(
        action,
        "trace" | "trace_summary" | "trace_image" | "trace_clear"
    ) {
        let sid = string(args, "sessionId")?;
        core.session(sid)?;
        let mut browser = core.browsers.lock().unwrap();
        if action == "trace_clear" {
            save_trace(core, sid, &TraceHistory::default())?;
            browser.traces.remove(sid);
            drop(browser);
            core.emit("browser-trace", json!({"sessionId":sid}));
            return Ok(json!([]));
        }
        let history = trace_history(core, sid, &mut browser)?;
        let steps = history.steps.iter();
        if action == "trace_image" {
            return Ok(json!(steps
                .filter(|step| step.details["id"] == args["stepId"])
                .find_map(|step| step.image.as_deref())));
        }
        let steps = steps.map(TraceStep::public).collect::<Vec<_>>();
        if action == "trace_summary" {
            return Ok(json!({
                "steps":steps,"passed":history.passed,"failed":history.failed,"total":history.total
            }));
        }
        return Ok(json!(steps));
    }
    if action == "tabs" {
        let b = core.browsers.lock().unwrap();
        return Ok(
            json!({"tabs":b.pages.values().filter(|p|args["sessionId"].as_str().is_none_or(|s|s==p.session)).map(Page::public).collect::<Vec<_>>(),"active":b.active.get(args["sessionId"].as_str().unwrap_or(""))}),
        );
    }
    if action == "open" {
        let sid = string(args, "sessionId")?;
        core.session(sid)?;
        let address = url(string(args, "url")?)?;
        let mode = args["mode"].as_str().unwrap_or("embedded");
        if !["embedded","chrome"].contains(&mode) {bail!("Geçersiz tarayıcı türü");}
        let p = if args["newTab"] == false {
            match get(core, args) {
                Ok(mut p) if p.mode == mode => {
                    cdp(core, &p, "Page.navigate", json!({"url":address.as_str()})).await?;
                    p.url = address.to_string();
                    p.picked = None;
                    p.revision += 1;
                    update_existing_page(core,&p)?;
                    p
                }
                _ => {
                    if mode == "chrome" {
                        chrome_page(core, sid, address).await?
                    } else {
                        native_page(core, sid, address).await?
                    }
                }
            }
        } else if mode == "chrome" {
            chrome_page(core, sid, address).await?
        } else {
            native_page(core, sid, address).await?
        };
        {
            let mut browser=core.browsers.lock().unwrap();
            if !browser.pages.contains_key(&p.id) { bail!("Tarayıcı sekmesi kapandı"); }
            browser.active.insert(sid.into(),p.id.clone());
        }
        changed(core, &p);
        return Ok(p.public());
    }
    if action == "hide" {
        let mut browser = core.browsers.lock().unwrap();
        browser.request_viewport();
        hide_previous(core, &mut browser, None);
        return Ok(json!(true));
    }
    let mut p = get(core, args)?;
    if matches!(action,"read"|"response"|"screenshot"|"action"|"assert"|"pick") {
        if let Some(message) = p.load_error() { bail!(message); }
    }
    #[cfg(windows)]
    if action == "reload" && p.load_error().is_some() {
        let w = core.app.get_webview(&p.label).context("Tarayıcı kapalı")?;
        let _use = p.resources.enter(&w).await?;
        w.reload()?;
        return Ok(json!(true));
    }
    match action{
        "activate"=>{core.browsers.lock().unwrap().active.insert(p.session.clone(),p.id.clone());Ok(p.public())},
        "viewport" => {
            // Waking a suspended document may await the UI thread. A newer hide
            // or viewport must win, even when nothing was visible at hide time.
            let request = core.browsers.lock().unwrap().request_viewport();
            let show = args["visible"] != false && p.remote.is_none();
            let view = core.app.get_webview(&p.label);
            #[cfg(windows)]
            let _use = match &view {
                Some(w) if show => Some(p.resources.enter(w).await?),
                _ => None,
            };
            let mut browser = core.browsers.lock().unwrap();
            if browser.viewport_generation != request { return Ok(json!(false)); }
            if !browser.pages.contains_key(&p.id) { bail!("Tarayıcı sekmesi kapandı"); }
            hide_previous(core, &mut browser, show.then_some(p.id.as_str()));
            if let Some(w) = view.filter(|_| show) {
                let x = args["x"].as_f64().unwrap_or(0.).max(0.);
                let y = args["y"].as_f64().unwrap_or(0.).max(0.);
                let width = args["width"].as_f64().unwrap_or(10.).max(1.);
                let height = args["height"].as_f64().unwrap_or(10.).max(1.);
                w.set_bounds(tauri::Rect {position:LogicalPosition::new(x,y).into(),size:LogicalSize::new(width,height).into()})?;
                w.show()?;
                browser.visible = Some(p.id.clone());
            }
            Ok(json!(true))
        },
        "close"=>{if let Some(w)=core.app.get_webview(&p.label){w.close()?}else{cdp(core,&p,"Page.close",json!({})).await?;}let mut b=core.browsers.lock().unwrap();b.pages.remove(&p.id);if b.visible.as_deref()==Some(&p.id){b.visible=None;}
        if b.active.get(&p.session)==Some(&p.id){let next=b.pages.values().find(|x|x.session==p.session).map(|x|x.id.clone());if let Some(next)=next{b.active.insert(p.session.clone(),next);}else{b.active.remove(&p.session);}}Ok(json!(true))},
        "reload"=>cdp(core,&p,"Page.reload",json!({})).await,
        "back"|"forward"=>{#[cfg(target_os = "macos")] if p.remote.is_none(){let w=core.app.get_webview(&p.label).context("Tarayıcı kapalı")?;return crate::platform::macos::webview::navigate(&w,action).await;}let h=cdp(core,&p,"Page.getNavigationHistory",json!({})).await?;let idx=h["currentIndex"].as_i64().unwrap_or(0)+if action=="back"{-1}else{1};if idx>=0{if let Some(w)=h["entries"].as_array().and_then(|a|a.get(idx as usize)){cdp(core,&p,"Page.navigateToHistoryEntry",json!({"entryId":w["id"]})).await?;}}Ok(json!(true))},
        "pick"=>{
            if p.picking { cancel_picker(core, &mut p).await?; }
            else {
                if p.mode=="chrome" || cfg!(target_os = "macos") { eval(core,&p,PICK_SCRIPT).await?; }
                else {
                    eval(core,&p,PICK_ESCAPE_SCRIPT).await?;
                    cdp(core,&p,"DOM.enable",json!({})).await?;
                    cdp(core,&p,"Overlay.enable",json!({})).await?;
                    cdp(core,&p,"Overlay.setInspectMode",json!({"mode":"searchForNode","highlightConfig":{"showInfo":true,"contentColor":{"r":160,"g":210,"b":90,"a":0.3},"borderColor":{"r":180,"g":240,"b":120,"a":0.9}}})).await?;
                }
                p.picking=true; p.node=None; p.pick_epoch+=1;
            }
            update_existing_page(core,&p)?; changed(core,&p); Ok(p.public())
        },
        "cancel_pick"=>{cancel_picker(core,&mut p).await?;update_existing_page(core,&p)?;changed(core,&p);Ok(p.public())},
        "clear_pick"=>{
            if args["pickId"].as_str()!=p.picked.as_ref().and_then(|v|v["id"].as_str()){bail!("Seçim değişti")};
            cancel_picker(core,&mut p).await?;
            let _=eval(core,&p,"window.__workflowPick=null").await;
            p.picked=None; update_existing_page(core,&p)?;changed(core,&p);Ok(p.public())
        },
        "poll"=>{
            // UI and agent polling must not consume the same pending selection twice.
            let poll_gate=p.poll_gate.clone(); let _poll_guard=poll_gate.lock().await;
            p=get(core,args)?;
            if p.load_error().is_some() { return Ok(p.public()); }
            let observed_epoch=p.pick_epoch; let observed_node=p.node;
            let state=eval(core,&p,"({url:location.href,title:document.title,pick:window.__workflowPick||null,picking:window.__workflowPicking===true,cancelPick:window.__workflowPickEscape===true})").await?;let address=state["url"].as_str().unwrap_or(&p.url).to_string();if address!=p.url{p.revision+=1;p.picked=None;}p.url=address;p.title=state["title"].as_str().unwrap_or("").into();
            if p.mode=="chrome" || cfg!(target_os = "macos") {p.picking=state["picking"]==true;}
            else if p.picking && state["cancelPick"]==true {cancel_picker(core,&mut p).await?;}
            if let Some(node)=p.node.take(){
                cdp(core,&p,"Overlay.setInspectMode",json!({"mode":"none","highlightConfig":{}})).await?;
                let _=cdp(core,&p,"Overlay.hideHighlight",json!({})).await;
                let _=eval(core,&p,"window.__workflowCancelEscape?.();window.__workflowPickEscape=false").await;
                let resolved=cdp(core,&p,"DOM.resolveNode",json!({"backendNodeId":node})).await?;let object=string(&resolved["object"],"objectId")?;let capture=format!("function(){{return ({EXTRACT_SCRIPT})(this)}}");let r=cdp(core,&p,"Runtime.callFunctionOn",json!({"objectId":object,"functionDeclaration":capture,"returnByValue":true})).await?;let _=cdp(core,&p,"Runtime.releaseObject",json!({"objectId":object})).await;if !r["result"]["value"].is_null(){p.picked=Some(save_pick(core,&p,r["result"]["value"].clone()).await?);}}
            else if !state["pick"].is_null(){let _=eval(core,&p,"window.__workflowPick=null").await;p.picked=Some(save_pick(core,&p,state["pick"].clone()).await?);p.picking=false;}
            {let mut b=core.browsers.lock().unwrap();let current=b.pages.get(&p.id).context("Tarayıcı sekmesi kapandı")?;{if current.revision>p.revision{p.revision=current.revision;p.picked=None;}
                if current.pick_epoch!=observed_epoch {p.pick_epoch=current.pick_epoch;p.picking=current.picking;p.picked=current.picked.clone();p.node=current.node;}
                else if current.node!=observed_node {p.node=current.node;p.picking=current.picking;}}b.pages.insert(p.id.clone(),p.clone());}Ok(p.public())},
        "response"=>eval(core,&p,"(()=>{const text=document.querySelector('pre')?.textContent||document.body?.innerText||'';let data=null;try{data=JSON.parse(text)}catch{}return {text,json:data};})()").await,
        "read"=>{let script=format!("({READ_SCRIPT})({})",json!(id()));let content=eval(core,&p,&script).await?;let mut result=json!({"pageId":p.id,"url":content["url"],"title":content["title"],"text":content["text"],"elements":content["elements"],"documentId":content["documentId"],"json":content["json"]});if args["screenshot"]==true{result["screenshot"]=screenshot(core,&p).await?;}Ok(result)},
        "screenshot"=>Ok(json!({"pageId":p.id,"data":screenshot(core,&p).await?})),
        "attachment"=>{let pick=p.picked.context("Bir öğe seç")?;if args["pickId"]!=pick["id"]{bail!("Seçim değişti")};Ok(pick)},
        "action"=>perform(core,&p,args).await,
        "assert"=>assert_page(core,&p,args).await,
        _=>bail!("Tarayıcı işlemi desteklenmiyor")
    }
}

async fn assert_page(core: &Arc<Core>, page: &Page, args: &Value) -> Result<Value> {
    let check = string(args, "check")?;
    let text = string(args, "expected")?;
    if text.trim().is_empty() || text.len() > 1000 {
        bail!("Doğrulanacak metin boş olamaz ve 1000 karakteri aşamaz.")
    }
    let script = match check {
        "text_contains" => format!("(document.body?.innerText || '').includes({})", json!(text)),
        "text_absent" => format!(
            "!!document.body && !document.body.innerText.includes({})",
            json!(text)
        ),
        "url_contains" => format!("location.href.includes({})", json!(text)),
        _ => bail!("Bilinmeyen tarayıcı doğrulaması."),
    };
    let timeout = Duration::from_millis(args["timeoutMs"].as_u64().unwrap_or(3000).min(8000));
    let started = Instant::now();
    loop {
        if eval(core, page, &script).await? == true {
            return Ok(json!({"pageId":page.id,"passed":true}));
        }
        if started.elapsed() >= timeout {
            return Ok(
                json!({"pageId":page.id,"passed":false,"message":"Beklenen koşul süre içinde sağlanmadı."}),
            );
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

pub(crate) fn agent_access(session: &Value) -> bool {
    session.get("browserAccess").is_none_or(|value| value == true)
}

pub(crate) fn agent_method(method: &str) -> Option<&'static str> {
    match method {
        "browser_open" => Some("open"),
        "browser_read" => Some("read"),
        "browser_action" => Some("action"),
        "browser_assert" => Some("assert"),
        _ => None,
    }
}

pub(crate) enum AgentRoute {
    Mcp,
    EmbeddedFallback,
}

pub(crate) async fn agent_tool(
    core: &Arc<Core>,
    sid: &str,
    method: &str,
    mut args: Value,
    route: AgentRoute,
) -> Result<Value> {
    let action = agent_method(method).context("Tarayıcı aracı bulunamadı")?;
    if !agent_access(&core.session(sid)?) {
        bail!("Bu oturumun tarayıcı erişimi kapalı");
    }
    if !args.is_object() {
        args = json!({});
    }
    if action == "open" && args["newTab"].is_null() {
        args["newTab"] = json!(true);
    }
    if matches!(route, AgentRoute::EmbeddedFallback) {
        if args.get("sessionId").is_some() || args.get("runId").is_some()
            || args.get("mode").is_some_and(|mode| mode != "embedded")
            || args.get("pageId").is_some_and(|id| !id.is_string())
            || args.get("newTab").is_some_and(|v| !v.is_boolean())
        {
            bail!("Yalnızca bu oturumun dahili tarayıcısı kullanılabilir.");
        }
        args["sessionId"] = json!(sid);
        // Resolve the implicit active tab once. A concurrent tab switch cannot
        // redirect a validated operation into Chrome or another session.
        if action == "open" && args["newTab"] == false && args.get("pageId").is_none()
            && !core.browsers.lock().unwrap().active.contains_key(sid)
        {
            args["newTab"] = json!(true);
        }
        if action != "open" || args.get("pageId").is_some() || args["newTab"] == false {
            let page = get(core, &args)?;
            if page.mode != "embedded" || page.remote.is_some() {
                bail!("Yalnızca dahili tarayıcı sekmeleri kullanılabilir.");
            }
            args["pageId"] = json!(page.id);
            if action == "read" && args["screenshot"] == true {
                // A hidden WebView may produce no frame. Preserve the text and
                // element references without changing focus or repeating a read.
                args["screenshot"] = json!(false);
                let mut result = agent_action(core, sid, action, &args).await?;
                match tokio::time::timeout(Duration::from_secs(3), screenshot(core, &page)).await {
                    Ok(Ok(data)) if data.as_str().is_some_and(|s| s.len() <= 4 * 1024 * 1024) => {
                        result["screenshot"] = data;
                    }
                    _ => result["screenshotUnavailable"] = json!(true),
                }
                return Ok(result);
            }
        }
    } else {
        args["sessionId"] = json!(sid);
    }
    agent_action(core, sid, action, &args).await
}

async fn agent_action(
    core: &Arc<Core>,
    sid: &str,
    action: &str,
    args: &Value,
) -> Result<Value> {
    let _reservation=OpenReservation::new(core);
    core.session(sid)?;
    if action == "read" {
        return dispatch(core, action, args).await;
    }
    let started = Instant::now();
    let time = now();
    let previous = (action != "open").then(|| get(core, args).ok()).flatten();
    let result = dispatch(core, action, args).await;
    let output = result.as_ref().ok();
    let passed =
        result.is_ok() && (action != "assert" || output.is_some_and(|out| out["passed"] == true));
    let page = if action == "open" {
        output.and_then(|out| get(core, &json!({"sessionId":sid,"pageId":out["id"]})).ok())
    } else {
        previous
    };
    let elapsed = started.elapsed().as_millis() as u64;
    let image = if !passed {
        match &page {
            Some(p) => tokio::time::timeout(Duration::from_secs(3), screenshot(core, p))
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|value| {
                    let data = value.as_str()?;
                    (data.len() <= 2 * 1024 * 1024).then(|| data.to_owned())
                }),
            None => None,
        }
    } else {
        None
    };
    let address = page
        .as_ref()
        .and_then(|p| url::Url::parse(&p.url).ok())
        .map(|mut address| {
            address.set_query(None);
            address.set_fragment(None);
            let _ = address.set_password(None);
            let _ = address.set_username("");
            address.to_string().chars().take(250).collect::<String>()
        });
    let operation = match action {
        "assert" => args["check"].as_str(),
        "action" => args["action"].as_str(),
        _ => Some("open"),
    };
    let detail = if action == "assert" {
        args["label"].as_str()
    } else {
        output
            .and_then(|out| out["target"].as_str())
            .or_else(|| args["ref"].as_str())
    };
    let clean = |text: &str| {
        text.chars()
            .filter(|c| !c.is_control())
            .take(100)
            .collect::<String>()
    };
    let step = TraceStep {
        details: json!({
            "id":id(),"time":time,"kind":action,"operation":operation.map(clean),"passed":passed,
            "durationMs":elapsed,"url":address,"detail":detail.map(clean)
        }),
        image,
    };
    let saved = (|| {
        let mut browser = core.browsers.lock().unwrap();
        let history = trace_history(core, sid, &mut browser)?;
        history.record(step);
        let result=save_trace(core, sid, history);
        browser.limit_trace_images();
        result
    })();
    if let Err(error) = saved {
        eprintln!("Tarayıcı kaydı saklanamadı: {error}");
    }
    core.emit("browser-trace", json!({"sessionId":sid}));
    result
}
async fn cancel_picker(core: &Arc<Core>, p: &mut Page) -> Result<()> {
    if p.mode == "chrome" || cfg!(target_os = "macos") {
        eval(core,p,"(()=>{window.__workflowCancelPick?.();window.__workflowPicking=false;window.__workflowPick=null;return true})()").await?;
    } else {
        if p.picking || p.node.is_some() {
            cdp(
                core,
                p,
                "Overlay.setInspectMode",
                json!({"mode":"none","highlightConfig":{}}),
            )
            .await?;
        }
        let _ = cdp(core, p, "Overlay.hideHighlight", json!({})).await;
        eval(
            core,
            p,
            "window.__workflowCancelEscape?.();window.__workflowPickEscape=false",
        )
        .await?;
    }
    p.picking = false;
    p.node = None;
    p.pick_epoch += 1;
    Ok(())
}
async fn screenshot(core: &Arc<Core>, p: &Page) -> Result<Value> {
    let r = cdp(
        core,
        p,
        "Page.captureScreenshot",
        json!({"format":"png","captureBeyondViewport":false}),
    )
    .await?;
    Ok(json!(format!(
        "data:image/png;base64,{}",
        string(&r, "data")?
    )))
}
async fn save_pick(core: &Arc<Core>, p: &Page, mut value: Value) -> Result<Value> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let pid = id();
    let folder = core.directory.join("browser-picks").join(&pid);
    fs::create_dir_all(&folder)?;
    let bounds = &value["bounds"];
    let clip = json!({"x":bounds["x"].as_f64().unwrap_or(0.).max(0.),"y":bounds["y"].as_f64().unwrap_or(0.).max(0.),"width":bounds["width"].as_f64().unwrap_or(1.).max(1.),"height":bounds["height"].as_f64().unwrap_or(1.).max(1.),"scale":1});
    let image = cdp(
        core,
        p,
        "Page.captureScreenshot",
        json!({"format":"png","captureBeyondViewport":false,"clip":clip}),
    )
    .await?;
    let bytes = STANDARD.decode(string(&image, "data")?)?;
    atomic(&folder.join("element.png"), &bytes)?;
    value["id"] = json!(pid);
    value["url"] = json!(p.url);
    value["pageId"] = json!(p.id);
    value["screenshot"] = json!(folder.join("element.png"));
    atomic(
        &folder.join("context.json"),
        &serde_json::to_vec_pretty(&value)?,
    )?;
    value["contextFile"] = json!(folder.join("context.json"));
    Ok(value)
}
async fn perform(core: &Arc<Core>, p: &Page, args: &Value) -> Result<Value> {
    let action = string(args, "action")?;
    if let Some(reference) = args["ref"].as_str() {
        let document = string(args, "documentId")?;
        // A hidden WebView2 controller does not deliver pointer input. A DOM
        // activation still works for an explicitly resolved button or link.
        let background_click = action == "click"
            && p.mode == "embedded"
            && core.browsers.lock().unwrap().visible.as_deref() != Some(&p.id);
        let value = if action == "check" {
            &args["checked"]
        } else {
            &args["text"]
        };
        let script = format!(
            r#"(() => {{
                const w = window.__workflowElements?.[{reference}];
                if (window.__workflowDocument !== {document} || !w?.isConnected)
                    throw Error('Sayfa veya öğe değişti; tekrar oku');
                const target = (w.getAttribute('aria-label') || w.labels?.[0]?.innerText ||
                    w.innerText || w.tagName).trim().slice(0, 100);
                if ({background_click}) {{
                    if (typeof w.click !== 'function' || w.matches(':disabled') || !w.getClientRects().length)
                        throw Error('Öğe tıklanamıyor');
                    w.click();
                    return {{target}};
                }}
                w.scrollIntoView({{block:'center', inline:'nearest'}});
                const action = {action};
                const value = {value};
                if (action === 'check') {{
                    if (!(w instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(w.type) ||
                        typeof value !== 'boolean' || w.matches(':disabled'))
                        throw Error('Öğe işaretlenemiyor');
                    if (w.checked !== value) w.click();
                    if (w.checked !== value) throw Error('İşaret değiştirilemedi');
                    return {{target}};
                }}
                if (action === 'fill' || action === 'select') {{
                    if (typeof value !== 'string' || w.matches(':disabled, [readonly]'))
                        throw Error('Öğe yazılabilir değil');
                    if (action === 'select') {{
                        if (!(w instanceof HTMLSelectElement) || !Array.from(w.options).some(o => o.value === value))
                            throw Error('Seçenek bulunamadı');
                        w.value = value;
                    }} else if (w instanceof HTMLInputElement || w instanceof HTMLTextAreaElement) {{
                        const proto = w instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
                        Object.getOwnPropertyDescriptor(proto, 'value').set.call(w, value);
                    }} else if (w.isContentEditable) {{
                        w.textContent = value;
                    }} else {{
                        throw Error('Öğe yazılabilir değil');
                    }}
                    w.dispatchEvent(new Event('input', {{bubbles:true}}));
                    w.dispatchEvent(new Event('change', {{bubbles:true}}));
                    return {{target}};
                }}
                if (action === 'type' || action === 'key') {{
                    w.focus?.({{preventScroll:true}});
                    const focused = w.getRootNode().activeElement;
                    if (!focused || !w.contains(focused) || !w.isConnected)
                        throw Error('Öğe odaklanamıyor');
                }}
                const r = w.getBoundingClientRect();
                return {{x:r.x+r.width/2, y:r.y+r.height/2, target}};
            }})()"#,
            document = json!(document),
            reference = json!(reference),
            action = json!(action),
        );
        let point = eval(core, p, &script).await?;
        if background_click || matches!(action, "fill" | "select" | "check") {
            return Ok(json!({"pageId":p.id,"done":true,"target":point["target"]}));
        }
        let mut a = args.clone();
        a.as_object_mut().unwrap().remove("ref");
        a["x"] = point["x"].clone();
        a["y"] = point["y"].clone();
        let mut result = Box::pin(perform(core, p, &a)).await?;
        result["target"] = point["target"].clone();
        return Ok(result);
    }
    match action {
        "click" | "double_click" | "right_click" | "hover" => {
            let x = args["x"].as_f64().context("X koordinatı gerekli")?;
            let y = args["y"].as_f64().context("Y koordinatı gerekli")?;
            if !x.is_finite() || !y.is_finite() || x < 0. || y < 0. {
                bail!("Koordinat geçersiz")
            };
            cdp(
                core,
                p,
                "Input.dispatchMouseEvent",
                json!({"type":"mouseMoved","x":x,"y":y}),
            )
            .await?;
            if action != "hover" {
                let button = if action == "right_click" {
                    "right"
                } else {
                    "left"
                };
                let count = if action == "double_click" { 2 } else { 1 };
                for i in 1..=count {
                    cdp(
                        core,
                        p,
                        "Input.dispatchMouseEvent",
                        json!({"type":"mousePressed","x":x,"y":y,"button":button,"clickCount":i}),
                    )
                    .await?;
                    cdp(
                        core,
                        p,
                        "Input.dispatchMouseEvent",
                        json!({"type":"mouseReleased","x":x,"y":y,"button":button,"clickCount":i}),
                    )
                    .await?;
                }
            }
        }
        "type" => {
            cdp(
                core,
                p,
                "Input.insertText",
                json!({"text":string(args,"text")?}),
            )
            .await?;
        }
        "key" => {
            let chord = string(args, "key")?;
            let parts = chord.split('+').collect::<Vec<_>>();
            let key = *parts.last().context("Tuş gerekli")?;
            let modifiers = parts[..parts.len() - 1].iter().fold(0, |m, k| {
                m | match k.to_ascii_lowercase().as_str() {
                    "alt" => 1,
                    "ctrl" | "control" => 2,
                    "meta" | "cmd" | "command" => 4,
                    "shift" => 8,
                    _ => 0,
                }
            });
            let code = match key {
                "Enter" => 13,
                "Tab" => 9,
                "Escape" => 27,
                "Backspace" => 8,
                "ArrowLeft" => 37,
                "ArrowUp" => 38,
                "ArrowRight" => 39,
                "ArrowDown" => 40,
                "Delete" => 46,
                "Home" => 36,
                "End" => 35,
                "PageUp" => 33,
                "PageDown" => 34,
                "Space" => 32,
                _ => {
                    if key.len() == 1 {
                        key.to_ascii_uppercase().as_bytes()[0] as i32
                    } else if let Some(f) =
                        key.strip_prefix('F').and_then(|f| f.parse::<i32>().ok())
                    {
                        111 + f.clamp(1, 24)
                    } else {
                        0
                    }
                }
            };
            for t in ["keyDown", "keyUp"] {
                cdp(core,p,"Input.dispatchKeyEvent",json!({"type":t,"key":if key=="Space"{" "}else{key},"modifiers":modifiers,"windowsVirtualKeyCode":code,"text":if t=="keyDown"&&key=="Enter"&&modifiers==0{"\r"}else{""}})).await?;
            }
        }
        "scroll" => {
            cdp(core,p,"Input.dispatchMouseEvent",json!({"type":"mouseWheel","x":args["x"].as_f64().unwrap_or(100.),"y":args["y"].as_f64().unwrap_or(100.),"deltaX":args["deltaX"].as_f64().unwrap_or(0.),"deltaY":args["deltaY"].as_f64().unwrap_or(400.)})).await?;
        }
        "drag" => {
            let x = args["x"].as_f64().context("X gerekli")?;
            let y = args["y"].as_f64().context("Y gerekli")?;
            let tx = args["toX"].as_f64().context("Hedef X gerekli")?;
            let ty = args["toY"].as_f64().context("Hedef Y gerekli")?;
            cdp(
                core,
                p,
                "Input.dispatchMouseEvent",
                json!({"type":"mousePressed","x":x,"y":y,"button":"left","clickCount":1}),
            )
            .await?;
            for i in 1..=10 {
                cdp(core,p,"Input.dispatchMouseEvent",json!({"type":"mouseMoved","x":x+(tx-x)*i as f64/10.,"y":y+(ty-y)*i as f64/10.,"button":"left","buttons":1})).await?;
            }
            cdp(
                core,
                p,
                "Input.dispatchMouseEvent",
                json!({"type":"mouseReleased","x":tx,"y":ty,"button":"left","clickCount":1}),
            )
            .await?;
        }
        "wait" => {
            tokio::time::sleep(Duration::from_millis(
                args["ms"].as_u64().unwrap_or(500).min(5000),
            ))
            .await
        }
        _ => bail!("Geçersiz fare/klavye işlemi"),
    }
    Ok(json!({"pageId":p.id,"done":true}))
}

const EXTRACT_SCRIPT: &str = r#"(w)=>{const r=w.getBoundingClientRect(),s=getComputedStyle(w),styles={};for(const k of ['display','position','color','background-color','font-family','font-size','font-weight','padding','margin','border','border-radius','width','height','gap','align-items','justify-content'])styles[k]=s.getPropertyValue(k);return {selector:w.tagName.toLowerCase()+(w.id?'#'+w.id:''),html:w.outerHTML.slice(0,20000),text:w.innerText?.slice(0,4000)||'',styles,bounds:{x:r.x,y:r.y,width:r.width,height:r.height}}}"#;
const PICK_ESCAPE_SCRIPT: &str = r#"(()=>{window.__workflowCancelEscape?.();window.__workflowPickEscape=false;const cancel=()=>removeEventListener('keydown',key,true);const key=e=>{if(e.key==='Escape'){window.__workflowPickEscape=true;cancel()}};window.__workflowCancelEscape=cancel;addEventListener('keydown',key,true);return true})()"#;
const PICK_SCRIPT: &str = r#"(()=>{window.__workflowCancelPick?.();window.__workflowPicking=true;let old=null,outline='';const clear=()=>{if(old)old.style.outline=outline};const hover=w=>{clear();old=w.target;outline=old.style.outline;old.style.outline='2px solid #b7e88b'};const finish=w=>{w.preventDefault();w.stopImmediatePropagation();clear();const el=w.target,r=el.getBoundingClientRect(),s=getComputedStyle(el),styles={};for(const k of ['display','position','color','background-color','font-size','font-family','padding','margin','border','border-radius','width','height'])styles[k]=s.getPropertyValue(k);window.__workflowPick={selector:el.tagName.toLowerCase()+(el.id?'#'+el.id:''),html:el.outerHTML.slice(0,20000),styles,bounds:{x:r.x,y:r.y,width:r.width,height:r.height}};cancel()};const key=w=>{if(w.key==='Escape')cancel()};const cancel=()=>{window.__workflowPicking=false;clear();removeEventListener('pointermove',hover,true);removeEventListener('click',finish,true);removeEventListener('keydown',key,true)};window.__workflowCancelPick=cancel;addEventListener('pointermove',hover,true);addEventListener('click',finish,true);addEventListener('keydown',key,true);return true})()"#;
const READ_SCRIPT: &str = r#"documentId=>{window.__workflowDocument=documentId;window.__workflowElements={};let i=0;const elements=[];for(const w of document.querySelectorAll('button,a,input,textarea,select,[role=button],[contenteditable=true]')){const r=w.getBoundingClientRect();if(!r.width||!r.height||getComputedStyle(w).visibility==='hidden')continue;if(++i>800)break;const ref='w'+i;window.__workflowElements[ref]=w;elements.push({ref,tag:w.tagName.toLowerCase(),type:w.type||'',text:(w.innerText||w.getAttribute('aria-label')||w.placeholder||'').slice(0,200),value:w.type==='password'?'[hidden]':w.value||'',checked:w.checked,bounds:{x:r.x,y:r.y,width:r.width,height:r.height}})}const text=document.body?.innerText||'';let data=null;try{data=JSON.parse(document.querySelector('pre')?.textContent||text)}catch{}return {url:location.href,title:document.title,text:text.slice(0,60000),elements,documentId,json:data}}"#;

#[cfg(test)]
mod tests {
    #[test]
    fn interrupted_chrome_links_reconnect_without_replaying_mutations(){
        use std::net::{TcpListener,Shutdown};
        for method in ["Browser.getVersion","Runtime.evaluate"] {
            let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();
            let endpoint=format!("ws://127.0.0.1:{}/devtools/page/generated",listener.local_addr().unwrap().port());
            let worker=std::thread::spawn(move||{
                let mut methods=Vec::new();
                for attempt in 0..2 {
                    let (stream,_)=listener.accept().unwrap();stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                    let mut socket=tungstenite::accept(stream).unwrap();
                    let message=socket.read().unwrap().into_text().unwrap();let request:Value=serde_json::from_str(&message).unwrap();
                    methods.push(request["method"].as_str().unwrap().to_owned());
                    if attempt==0 {socket.get_mut().shutdown(Shutdown::Both).unwrap();continue;}
                    socket.send(Message::Text(json!({"id":request["id"],"result":{"ok":true}}).to_string().into())).unwrap();
                }
                methods
            });
            let mut remote=Remote{socket:None,socket_url:endpoint,sequence:0};
            let result=remote.call(method,json!({}));
            if method=="Runtime.evaluate" {
                assert!(result.is_err());assert_eq!(remote.sequence,1,"an unconfirmed action is never replayed");
                assert_eq!(remote.call("Browser.getVersion",json!({})).unwrap()["ok"],true);
            }else{assert_eq!(result.unwrap()["ok"],true);}
            let methods=worker.join().unwrap();assert_eq!(methods.len(),2);
            assert_eq!(methods.iter().filter(|value|value.as_str()=="Runtime.evaluate").count(),usize::from(method=="Runtime.evaluate"));
        }
    }
    use super::*;
    #[test]
    fn hundreds_of_browser_histories_obey_global_cache_and_image_limits() {
        let mut browser=BrowserState::default();
        let image="x".repeat(512*1024);
        for index in 0..600 {
            let sid=format!("synthetic-{index}");
            browser.touch_trace(&sid);
            let history=browser.traces.entry(sid).or_default();
            for _ in 0..4 { history.record(TraceStep{details:json!({"kind":"assert","passed":false}),image:Some(image.clone())}); }
            browser.limit_trace_images();
            assert!(browser.traces.len()<=TRACE_CACHE_SESSIONS);
            let bytes:usize=browser.traces.values().flat_map(|history|&history.steps)
                .filter_map(|step|step.image.as_ref()).map(String::len).sum();
            assert!(bytes<=TRACE_IMAGE_BUDGET);
        }
        browser.clear_trace_cache();
        assert!(browser.traces.is_empty()&&browser.trace_order.is_empty());
    }
    #[test]
    fn validates_urls() {
        assert_eq!(
            url("localhost:5080/api").unwrap().as_str(),
            "http://localhost:5080/api"
        );
        assert!(url("file:///C:/secret").is_err());
        let mut with_credentials = url::Url::parse("https://example.com").unwrap();
        with_credentials.set_username("fixture").unwrap();
        with_credentials
            .set_password(Some(&uuid::Uuid::new_v4().to_string()))
            .unwrap();
        assert!(url(with_credentials.as_str()).is_err());
    }

    #[test]
    fn trace_totals_outlive_detail_limit_and_images_stay_in_memory() {
        let mut history = TraceHistory::default();
        for i in 0..105 {
            history.record(TraceStep {
                details: json!({"kind":"assert","passed":i % 2 == 0,"id":i}),
                image: (i % 2 == 1).then(|| "image".into()),
            });
        }
        assert_eq!(history.steps.len(), 100);
        assert_eq!(history.steps.front().unwrap().details["id"], 5);
        assert_eq!(
            history.steps.iter().filter(|s| s.image.is_some()).count(),
            4
        );
        let stored = serde_json::to_vec(&history).unwrap();
        let reopened: TraceHistory = serde_json::from_slice(&stored).unwrap();
        assert_eq!(
            (reopened.total, reopened.passed, reopened.failed),
            (105, 53, 52)
        );
        assert!(reopened
            .steps
            .iter()
            .all(|s| s.public()["hasImage"] == false));
    }
}
