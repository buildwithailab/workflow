//! Public WKWebView/AppKit APIs; no WebKit inspector or private CDP endpoint.
use anyhow::{bail, Context, Result};
use block2::RcBlock;
use objc2::{rc::autoreleasepool, runtime::AnyObject, ClassType, MainThreadMarker};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSEventModifierFlags as Flags, NSEventType, NSImage};
use objc2_foundation::{NSDictionary, NSError, NSPoint, NSRect, NSSize, NSString, NSRange, NSNotFound};
use objc2_web_kit::{WKContentWorld, WKSnapshotConfiguration, WKWebView};
use serde_json::{json, Value};
use std::{sync::{Arc, Mutex}, time::Duration};

#[derive(Clone)]
pub(crate) enum NavigationEvent {
    Started,
    Finished,
    Failed(&'static str),
}

// WKWebView keeps its delegate weakly. Retain this observer on the webview,
// but keep the original delegate weak: Wry's delegate can itself retain the view.
// All policy, authentication and other optional methods still go to Wry.
mod navigation_observer {
    use super::*;
    use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadOnly};
    use objc2::rc::{Retained, Weak};
    use objc2::runtime::{NSObject, Sel};
    use objc2_foundation::NSObjectProtocol;
    use objc2_web_kit::{WKNavigation, WKNavigationDelegate};
    use std::{cell::Cell, sync::atomic::{AtomicUsize, Ordering}};

    type Handler = Arc<dyn Fn(NavigationEvent) + Send + Sync>;
    static KEY: u8 = 0;
    static LIVE: AtomicUsize = AtomicUsize::new(0);
    #[link(name = "objc")]
    extern "C" {
        fn objc_setAssociatedObject(object: *mut AnyObject, key: *const std::ffi::c_void, value: *mut AnyObject, policy: usize);
    }
    pub(super) struct Ivars {
        original: Weak<AnyObject>,
        current: Cell<usize>,
        handler: Handler,
    }
    impl Drop for Ivars {
        fn drop(&mut self) { LIVE.fetch_sub(1, Ordering::SeqCst); }
    }
    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "WorkflowNavigationObserver"]
        #[thread_kind = MainThreadOnly]
        #[ivars = Ivars]
        struct Observer;
        unsafe impl NSObjectProtocol for Observer {}
        impl Observer {
            #[unsafe(method(respondsToSelector:))]
            fn responds(&self, selector: Sel) -> bool {
                let own: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
                own || self.supports(selector)
            }
            #[unsafe(method_id(forwardingTargetForSelector:))]
            fn forward(&self, _: Sel) -> Option<Retained<AnyObject>> { self.ivars().original.load() }
        }
        unsafe impl WKNavigationDelegate for Observer {
            #[unsafe(method(webView:didStartProvisionalNavigation:))]
            fn started(&self, view: &WKWebView, navigation: Option<&WKNavigation>) {
                if let Some(navigation) = navigation {
                    self.ivars().current.set(Self::token(Some(navigation)));
                    (self.ivars().handler)(NavigationEvent::Started);
                }
                if let Some(original) = self.original(sel!(webView:didStartProvisionalNavigation:)) {
                    let _: () = unsafe { msg_send![&*original, webView: view, didStartProvisionalNavigation: navigation] };
                }
            }
            #[unsafe(method(webView:didFinishNavigation:))]
            fn finished(&self, view: &WKWebView, navigation: &WKNavigation) {
                if self.ivars().current.get() == Self::token(Some(navigation)) {
                    self.ivars().current.set(0);
                    (self.ivars().handler)(NavigationEvent::Finished);
                }
                if let Some(original) = self.original(sel!(webView:didFinishNavigation:)) {
                    let _: () = unsafe { msg_send![&*original, webView: view, didFinishNavigation: navigation] };
                }
            }
            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            fn failed_provisional(&self, view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
                if let Some(original) = self.original(sel!(webView:didFailProvisionalNavigation:withError:)) {
                    let _: () = unsafe { msg_send![&*original, webView: view, didFailProvisionalNavigation: navigation, withError: error] };
                }
                self.failed(navigation, error);
            }
            #[unsafe(method(webView:didFailNavigation:withError:))]
            fn navigation_failed(&self, view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
                if let Some(original) = self.original(sel!(webView:didFailNavigation:withError:)) {
                    let _: () = unsafe { msg_send![&*original, webView: view, didFailNavigation: navigation, withError: error] };
                }
                self.failed(navigation, error);
            }
            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            fn terminated(&self, view: &WKWebView) {
                if let Some(original) = self.original(sel!(webViewWebContentProcessDidTerminate:)) {
                    let _: () = unsafe { msg_send![&*original, webViewWebContentProcessDidTerminate: view] };
                }
                self.ivars().current.set(0);
                (self.ivars().handler)(NavigationEvent::Failed("Tarayıcı sayfası kapandı. Sayfayı yeniden yükle."));
            }
        }
    );
    impl Observer {
        fn token(navigation: Option<&WKNavigation>) -> usize { navigation.map_or(0, |n| n as *const _ as usize) }
        fn supports(&self, selector: Sel) -> bool { self.original(selector).is_some() }
        fn original(&self, selector: Sel) -> Option<Retained<AnyObject>> {
            self.ivars().original.load().filter(|object| unsafe { msg_send![&**object, respondsToSelector: selector] })
        }
        fn failed(&self, navigation: Option<&WKNavigation>, error: &NSError) {
            if self.ivars().current.get() == 0 || self.ivars().current.get() != Self::token(navigation) { return; }
            self.ivars().current.set(0);
            let domain = error.domain().to_string();
            let code = error.code();
            if domain == "NSURLErrorDomain" && code == -999 { return; } // superseded/cancelled navigation
            let message = if domain == "NSURLErrorDomain" {
                match code {
                    -1001 => "Sayfa yüklenemedi. Bağlantı zaman aşımına uğradı.",
                    -1206..=-1200 => "Sayfanın sertifikası doğrulanamadı. Güvenli bağlantıyı kontrol et.",
                    -1022 => "Bu sayfanın yüklenmesi macOS ağ güvenliği tarafından engellendi.",
                    _ => "Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et.",
                }
            } else { "Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et." };
            (self.ivars().handler)(NavigationEvent::Failed(message));
        }
    }
    pub(super) fn install(view: &WKWebView, handler: Handler) -> Result<()> {
        let original: *mut AnyObject = unsafe { msg_send![view, navigationDelegate] };
        let original = unsafe { Retained::retain(original) }.context("Tarayıcı gezinmesi izlenemedi.")?;
        LIVE.fetch_add(1, Ordering::SeqCst);
        let observer = Observer::alloc(MainThreadMarker::new().expect("Tauri main thread")).set_ivars(Ivars {
            original: Weak::from_retained(&original), current: Cell::new(0), handler,
        });
        let observer: Retained<Observer> = unsafe { msg_send![super(observer), init] };
        unsafe {
            objc_setAssociatedObject(view as *const _ as *mut AnyObject, &KEY as *const _ as *const _, Retained::as_ptr(&observer) as *mut AnyObject, 1);
            let _: () = msg_send![view, setNavigationDelegate: &*observer];
        }
        Ok(())
    }
    pub(super) fn count() -> usize { LIVE.load(Ordering::SeqCst) }
}

pub(crate) fn navigation_observer_count() -> usize { navigation_observer::count() }

pub(crate) async fn observe_navigation(view: &tauri::Webview, handler: Arc<dyn Fn(NavigationEvent) + Send + Sync>) -> Result<()> {
    let (send, receive) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| {
        let web = unsafe { &*platform.inner().cast::<WKWebView>() };
        let _ = send.send(navigation_observer::install(web, handler));
    })?;
    receive.await.context("Tarayıcı kapandı")?
}

// Keep opener's default link behavior in trusted app/Teams windows, while
// external browser pages use their owned native navigation and popup handler.
// This is installed only on macOS, alongside opener's unchanged IPC handlers.
const SCOPED_OPENER_SCRIPT: &str = r#"(()=>{
const runtime=window.__TAURI_INTERNALS__;
const label=runtime?.metadata?.currentWebview?.label;
if(!label||label.startsWith('page-'))return;
window.addEventListener('click',event=>{
 if(event.defaultPrevented||event.button!==0||event.metaKey||event.altKey)return;
 const anchor=event.composedPath().find(node=>node?.nodeType===1&&node.tagName?.toUpperCase()==='A');
 if(!anchor?.href||(anchor.target!=='_blank'&&!event.ctrlKey&&!event.shiftKey))return;
 let address;try{address=new URL(anchor.href);}catch{return;}
 if(!['http:','https:','mailto:','tel:'].includes(address.protocol))return;
 event.preventDefault();
 runtime.invoke('plugin:opener|open_url',{url:address.href});
});
})()"#;

pub(crate) fn scoped_opener_links() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("workflow-external-links").js_init_script(SCOPED_OPENER_SCRIPT.to_owned()).build()
}

pub(crate) async fn evaluate(view: &tauri::Webview, script: &str) -> Result<Value> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let send = Arc::new(Mutex::new(Some(send)));
    let body = format!("return JSON.stringify(await ({script}));");
    view.with_webview(move |platform| unsafe {
        let web = &*platform.inner().cast::<WKWebView>();
        // An evaluation in a document being replaced can lose its completion
        // callback in WebKit. Let callers retry after navigation finishes.
        if web.isLoading() {
            if let Some(send)=send.lock().unwrap().take(){let _=send.send(Err(anyhow::anyhow!("Sayfa yükleniyor; yeniden oku")));}
            return;
        }
        let callback = RcBlock::new(move |object: *mut AnyObject, error: *mut NSError| {
            let result = autoreleasepool(|_| {
                if !error.is_null() { bail!("WebKit sayfa işlemi tamamlanamadı"); }
                if object.is_null() { return Ok(Value::Null); }
                let is_string: bool = objc2::msg_send![object, isKindOfClass: NSString::class()];
                if !is_string { bail!("WebKit yanıt biçimi geçersiz"); }
                let text = &*object.cast::<NSString>();
                Ok(serde_json::from_str(&text.to_string())?)
            });
            if let Some(send) = send.lock().unwrap().take() { let _ = send.send(result); }
        });
        web.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
            &NSString::from_str(&body), None, None, &WKContentWorld::pageWorld(MainThreadMarker::new().expect("Tauri main thread")), Some(&callback));
    })?;
    tokio::time::timeout(Duration::from_secs(15), receive).await.context("WebKit yanıtı gecikti")?.context("Tarayıcı kapandı")?
}

pub(crate) async fn navigate(view: &tauri::Webview, action: &str) -> Result<Value> {
    let action = action.to_owned();
    let (send, receive) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| unsafe {
        let web = &*platform.inner().cast::<WKWebView>();
        match action.as_str() { "back" => { web.goBack(); }, "forward" => { web.goForward(); }, _ => { web.reload(); } }
        let _ = send.send(json!(true));
    })?;
    Ok(receive.await?)
}

pub(crate) async fn screenshot(view: &tauri::Webview, clip: Option<Value>) -> Result<Value> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let (send, receive) = tokio::sync::oneshot::channel();
    let send = Arc::new(Mutex::new(Some(send)));
    view.with_webview(move |platform| unsafe {
        let web = &*platform.inner().cast::<WKWebView>();
        let config = WKSnapshotConfiguration::new(MainThreadMarker::new().expect("Tauri main thread"));
        let bounds=web.bounds();
        let scale=web.window().map(|window|window.backingScaleFactor()).unwrap_or(2.);
        if !scale.is_finite() || scale<=0. || !crate::chat::valid_screen_dimensions((bounds.size.width*scale) as u32,(bounds.size.height*scale) as u32) {
            if let Some(send)=send.lock().unwrap().take(){let _=send.send(Err(anyhow::anyhow!("Tarayıcı görüntüsü çok büyük")));}return;
        }
        if let Some(clip) = clip {
            let values=["x","y","width","height"].map(|key|clip[key].as_f64().filter(|value|value.is_finite()));
            let [Some(x),Some(y),Some(width),Some(height)]=values else {
                if let Some(send)=send.lock().unwrap().take(){let _=send.send(Err(anyhow::anyhow!("Görüntü alanı geçersiz")));}return;
            };
            let x=x.max(0.);let y=y.max(0.);
            let width=width.min(bounds.size.width-x);let height=height.min(bounds.size.height-y);
            if width<=0. || height<=0. {
                if let Some(send)=send.lock().unwrap().take(){let _=send.send(Err(anyhow::anyhow!("Öğe görünür alanda değil")));}return;
            }
            config.setRect(NSRect::new(NSPoint::new(x,y),NSSize::new(width,height)));
        }
        let callback = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let result = autoreleasepool(|_| -> Result<Value> {
                if !error.is_null() || image.is_null() { bail!("Tarayıcı görüntüsü alınamadı"); }
                let data = (&*image).TIFFRepresentation().context("Tarayıcı görüntüsü boş")?;
                let bitmap = NSBitmapImageRep::imageRepWithData(&data).context("Tarayıcı görüntüsü okunamadı")?;
                let png = bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()).context("Tarayıcı görüntüsü dönüştürülemedi")?;
                if png.len()>crate::chat::MAX_SCREENSHOT_BYTES {bail!("Tarayıcı görüntüsü çok büyük");}
                Ok(json!({"data":STANDARD.encode(png.to_vec())}))
            });
            if let Some(send) = send.lock().unwrap().take() { let _ = send.send(result); }
        });
        web.takeSnapshotWithConfiguration_completionHandler(Some(&config), &callback);
    })?;
    tokio::time::timeout(Duration::from_secs(15), receive).await.context("Tarayıcı görüntüsü gecikti")?.context("Tarayıcı kapandı")?
}

fn flags(bits: u64) -> Flags {
    let mut flags = Flags::empty();
    for (mask, flag) in [(1, Flags::Option), (2, Flags::Control), (4, Flags::Command), (8, Flags::Shift)] {
        if bits & mask != 0 { flags |= flag; }
    }
    flags
}

fn key(value: &str) -> (String, u16) {
    let (text, code) = match value {
        "Enter" => ("\r", 36), "Tab" => ("\t", 48), "Escape" => ("\x1b", 53), "Backspace" => ("\x7f", 51),
        "Delete" => ("\u{f728}", 117), "ArrowLeft" => ("\u{f702}",123), "ArrowRight" => ("\u{f703}",124),
        "ArrowDown" => ("\u{f701}",125), "ArrowUp" => ("\u{f700}",126), "Home" => ("\u{f729}",115),
        "End" => ("\u{f72b}",119), "PageUp" => ("\u{f72c}",116), "PageDown" => ("\u{f72d}",121), _ => (value, 0),
    };
    (text.to_owned(), code)
}

pub(crate) async fn input(view: &tauri::Webview, method: &str, args: Value) -> Result<Value> {
    if method == "Input.dispatchMouseEvent" && args["type"] == "mouseWheel" {
        return evaluate(view, &format!("(()=>{{const e=document.elementFromPoint({},{});let w=e;while(w&&w!==document.body&&w.scrollHeight<=w.clientHeight)w=w.parentElement;(w&&w!==document.body&&w!==document.documentElement?w:(document.scrollingElement||document.body)).scrollBy({},{});return true}})()",
            args["x"],args["y"],args["deltaX"],args["deltaY"])).await;
    }
    let method = method.to_owned();
    let (send, receive) = tokio::sync::oneshot::channel();
    view.with_webview(move |platform| unsafe {
        let result = autoreleasepool(|_| -> Result<Value> {
            let web = &*platform.inner().cast::<WKWebView>();
            let window = web.window().context("Tarayıcı penceresi kapalı")?;
            let modifiers = flags(args["modifiers"].as_u64().unwrap_or(0));
            if method == "Input.dispatchMouseEvent" {
                let x = args["x"].as_f64().context("X gerekli")?;
                let y = args["y"].as_f64().context("Y gerekli")?;
                if !x.is_finite() || !y.is_finite() || x < 0. || y < 0. { bail!("Koordinat geçersiz"); }
                let point = web.convertPoint_toView(NSPoint::new(x, if web.isFlipped() { y } else { web.bounds().size.height - y }), None);
                let right = args["button"] == "right";
                let kind = match args["type"].as_str() {
                    Some("mousePressed") => if right { NSEventType::RightMouseDown } else { NSEventType::LeftMouseDown },
                    Some("mouseReleased") => if right { NSEventType::RightMouseUp } else { NSEventType::LeftMouseUp },
                    Some("mouseMoved") => if args["buttons"] == 1 { NSEventType::LeftMouseDragged } else { NSEventType::MouseMoved },
                    _ => bail!("Fare işlemi desteklenmiyor"),
                };
                let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                    kind, point, modifiers, 0., window.windowNumber(), None, 0, args["clickCount"].as_i64().unwrap_or(1) as isize, 1.).context("Fare olayı oluşturulamadı")?;
                match kind {
                    NSEventType::LeftMouseDown => web.mouseDown(&event), NSEventType::LeftMouseUp => web.mouseUp(&event),
                    NSEventType::RightMouseDown => web.rightMouseDown(&event), NSEventType::RightMouseUp => web.rightMouseUp(&event),
                    NSEventType::LeftMouseDragged => web.mouseDragged(&event), _ => web.mouseMoved(&event),
                }
            } else {
                window.makeFirstResponder(Some(web));
                if method == "Input.insertText" {
                    let text = args["text"].as_str().context("Metin gerekli")?;
                    let responder = window.firstResponder().context("Tarayıcı metin alanı odaklanamadı")?;
                    let accepts: bool = objc2::msg_send![&*responder, respondsToSelector: objc2::sel!(insertText:replacementRange:)];
                    if !accepts { bail!("Tarayıcı metin alanına yazılamadı"); }
                    let _: () = objc2::msg_send![&*responder, insertText: &*NSString::from_str(text), replacementRange: NSRange::new(NSNotFound as usize, 0)];
                    return Ok(json!({}));
                }
                let (text, code) = key(args["key"].as_str().context("Tuş gerekli")?);
                let down = args["type"] != "keyUp";
                let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                    if down {NSEventType::KeyDown} else {NSEventType::KeyUp}, NSPoint::new(0.,0.), modifiers, 0., window.windowNumber(), None,
                    &NSString::from_str(&text), &NSString::from_str(&text), false, code).context("Klavye olayı oluşturulamadı")?;
                if down { web.keyDown(&event); } else { web.keyUp(&event); }
            }
            Ok(json!({}))
        });
        let _ = send.send(result);
    })?;
    receive.await?
}

pub(crate) async fn protocol(view: &tauri::Webview, method: &str, args: Value) -> Result<Value> {
    match method {
        "Runtime.evaluate" => Ok(json!({"result":{"value":evaluate(view, args["expression"].as_str().context("Sayfa işlemi boş")?).await?}})),
        "Page.navigate" => { view.navigate(crate::browser::url(args["url"].as_str().context("Adres gerekli")?)?)?; Ok(json!({})) },
        "Page.reload" => navigate(view,"reload").await,
        "Page.captureScreenshot" => screenshot(view, args.get("clip").cloned()).await,
        "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent" | "Input.insertText" => input(view, method, args).await,
        _ => bail!("WKWebView işlemi desteklenmiyor: {method}"),
    }
}
