//! Resource policy for Workflow's embedded tabs only. Never evict a document
//! or navigate on wake: a hidden page can contain unsaved form data.
use super::{Core, Page};
use anyhow::{Context, Result};
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
use std::time::{Duration, Instant};
use tauri::Manager;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, TrySuspendCompletedHandler};
use windows::core::{BOOL, Interface};

const IDLE: Duration = Duration::from_secs(60);

pub(super) struct Tab {
    last_use: Mutex<Instant>,
    gate: tokio::sync::RwLock<()>,
    reduced: AtomicBool,
    suspended: AtomicBool,
    pub(super) failed: AtomicBool,
}

impl Default for Tab {
    fn default() -> Self {
        Self {
            last_use: Mutex::new(Instant::now()),
            gate: Default::default(),
            reduced: AtomicBool::new(false),
            suspended: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        }
    }
}

impl Tab {
    pub(super) fn touch(&self) {
        *self.last_use.lock().unwrap() = Instant::now();
    }

    fn idle(&self, delay: Duration) -> bool {
        !self.suspended.load(Ordering::Acquire) && !self.failed.load(Ordering::Acquire)
            && self.last_use.lock().unwrap().elapsed() >= delay
    }

    // Keep the read guard for the entire command. Neither a visible tab nor
    // an agent operating on a hidden document may be suspended mid-command.
    pub(super) async fn enter(&self, view: &tauri::Webview) -> Result<tokio::sync::RwLockReadGuard<'_, ()>> {
        self.touch();
        let guard = self.gate.read().await;
        if self.reduced.load(Ordering::Acquire) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            view.with_webview(move |native| unsafe {
                let result = (|| -> windows::core::Result<()> {
                    let web = native.controller().CoreWebView2()?;
                    if let Ok(memory) = web.cast::<ICoreWebView2_19>() {
                        let _ = memory.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                    }
                    web.cast::<ICoreWebView2_3>()?.Resume()
                })();
                let _ = tx.send(result);
            })?;
            tokio::time::timeout(Duration::from_secs(3), rx).await.context("Tarayıcı yanıtı gecikti")???;
            self.reduced.store(false, Ordering::Release);
            self.suspended.store(false, Ordering::Release);
        }
        Ok(guard)
    }

    async fn park(self: &Arc<Self>, view: &tauri::Webview, delay: Duration) {
        let Ok(_exclusive) = self.gate.try_write() else { return };
        if !self.idle(delay) { return; }
        let tab = self.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let result = view.with_webview(move |native| unsafe {
            if !tab.idle(delay) { return; }
            let controller = native.controller();
            let mut visible = BOOL::default();
            if controller.IsVisible(&mut visible).is_err() || visible.as_bool() { return; }
            let Ok(web) = controller.CoreWebView2() else { return };
            if let Ok(audio) = web.cast::<ICoreWebView2_8>() {
                let mut playing = BOOL::default();
                if audio.IsDocumentPlayingAudio(&mut playing).is_err() || playing.as_bool() { return; }
            }
            let Ok(control) = web.cast::<ICoreWebView2_3>() else { return };
            if let Ok(memory) = web.cast::<ICoreWebView2_19>() {
                let _ = memory.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
            // Set before calling COM, so even a timed-out completion will
            // cause Resume before the next CDP command.
            tab.reduced.store(true, Ordering::Release);
            let done = TrySuspendCompletedHandler::create(Box::new(move |status, suspended| {
                let _ = tx.send(status.is_ok() && suspended);
                Ok(())
            }));
            if control.TrySuspend(&done).is_err() { tab.touch(); }
        });
        if result.is_ok() {
            // A refusal/timeout still needs Resume to restore the memory target.
            // Only a confirmed suspension can skip all future idle sweeps.
            if let Ok(Ok(true)) = tokio::time::timeout(Duration::from_secs(2), rx).await {
                self.suspended.store(true, Ordering::Release);
            } else if self.reduced.load(Ordering::Acquire) {
                self.touch();
            }
        }
    }
}

fn low_memory() -> bool {
    use windows::Win32::{Foundation::CloseHandle, System::Memory::*};
    unsafe {
        let Ok(handle) = CreateMemoryResourceNotification(LowMemoryResourceNotification) else { return false };
        let mut low = BOOL::default();
        let ok = QueryMemoryResourceNotification(handle, &mut low).is_ok();
        let _ = CloseHandle(handle);
        ok && low.as_bool()
    }
}

fn eligible(page: &Page, visible: Option<&str>, delay: Duration) -> bool {
    page.remote.is_none() && visible != Some(page.id.as_str()) && !page.picking
        && page.node.is_none() && page.resources.idle(delay)
}

async fn sweep(core: &Arc<Core>, delay: Duration) {
    let candidates = {
        let state = core.browsers.lock().unwrap();
        state.pages.values().filter(|p| eligible(p, state.visible.as_deref(), delay))
            .map(|p| (p.label.clone(), p.resources.clone())).collect::<Vec<_>>()
    };
    for (label, tab) in candidates {
        if let Some(view) = core.app.get_webview(&label) {
            tab.park(&view, delay).await;
        }
    }
}

pub(crate) fn start(core: &Arc<Core>) {
    let weak = Arc::downgrade(core);
    tauri::async_runtime::spawn(async move {
        let mut last_trim = None::<Instant>;
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let Some(core) = weak.upgrade() else { break };
            let low = low_memory();
            if low && last_trim.is_none_or(|last| last.elapsed() >= IDLE) {
                last_trim = Some(Instant::now());
                let trim = core.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    crate::diagnostics::memory_pressure();
                    crate::data_management::clear_memory(&trim);
                }).await;
            }
            sweep(&core, if low { Duration::from_secs(5) } else { IDLE }).await;
        }
    });
}

#[cfg(all(feature = "desktop-tests", debug_assertions))]
pub(super) async fn test_sweep(core: &Arc<Core>, page: &Page) -> Result<bool> {
    sweep(core, Duration::ZERO).await;
    let view = core.app.get_webview(&page.label).context("Missing test view")?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |native| unsafe {
        let mut suspended = BOOL::default();
        let ok = native.controller().CoreWebView2()
            .and_then(|web| web.cast::<ICoreWebView2_3>())
            .and_then(|control| control.IsSuspended(&mut suspended));
        let _ = tx.send(ok.map(|_| suspended.as_bool()));
    })?;
    Ok(tokio::time::timeout(Duration::from_secs(3), rx).await???)
}
