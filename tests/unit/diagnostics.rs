use super::*;
struct FixtureDir(PathBuf);
impl FixtureDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("workflow-diagnostics-{}", crate::core::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for FixtureDir {
    fn drop(&mut self) {
        let parent = std::env::temp_dir().canonicalize().unwrap();
        if self.0.parent().and_then(|p| p.canonicalize().ok()).as_ref() == Some(&parent) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

fn fixture() -> (FixtureDir, Writer) {
    let temp = FixtureDir::new();
    let writer = Writer::new(temp.path().join("diagnostics"), Arc::new(Shared::default()));
    (temp, writer)
}
fn text(writer: &Writer) -> String {
    fs::read_dir(writer.directory.join("logs"))
        .unwrap()
        .map(|e| fs::read_to_string(e.unwrap().path()).unwrap())
        .collect::<Vec<_>>()
        .join("")
}
#[test]
fn typed_errors_and_frontend_data_do_not_store_dynamic_text() {
    let generated = crate::core::id();
    let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, generated.clone());
    let mut entry = Entry::new(
        "api_error",
        "error",
        component(&generated),
        operation(&generated),
    );
    entry.facts(&error);
    let encoded = serde_json::to_string(&entry).unwrap();
    assert!(!encoded.contains(&generated));
    assert!(encoded.contains("access_denied"));
    let mut worktree = Entry::new("api_error", "error", "app", "create_session");
    worktree.facts(&std::io::Error::other(format!("{generated}\nfatal: '$GIT_DIR' too big")));
    assert_eq!(worktree.reason_code, Some("git_dir_too_long"));
    assert!(!serde_json::to_string(&worktree).unwrap().contains(&generated));
    let ui = ui_entry(
        &json!({"kind":generated,"message":generated,"stack":generated,"asset":format!("https://{}.invalid/app.js?{}",generated,generated),"line":8,"column":4}),
    );
    let encoded = serde_json::to_string(&ui).unwrap();
    assert!(!encoded.contains(&generated));
    assert_eq!(ui.source_file.as_deref(), Some("app.js"));
    assert_eq!(ui.source_line, Some(8));
}
#[test]
fn rotation_limits_total_files_bytes_and_retains_recent_records() {
    let (_temp, mut writer) = fixture();
    writer.limits = Limits {
        file: 256,
        total: 768,
        files: 3,
    };
    let now = Utc::now();
    for index in 0..50 {
        let line = format!("{index:03}{}\n", "x".repeat(196));
        writer.write_line(line.as_bytes(), now).unwrap();
    }
    let files = fs::read_dir(writer.directory.join("logs"))
        .unwrap()
        .collect::<Vec<_>>();
    assert_eq!(files.len(), 3);
    let mut bytes = 0;
    for file in files {
        let size = file.unwrap().metadata().unwrap().len();
        assert!(size <= 256);
        bytes += size;
    }
    assert!(bytes <= 768);
    let output = text(&writer);
    assert!(output.contains("049"));
    assert!(!output.contains("001"));
    assert!(writer.write_line(&vec![0; 257], now).is_err());
}
#[test]
fn retention_is_five_calendar_dates_and_preserves_foreign_files() {
    let (_temp, mut writer) = fixture();
    writer.prepare().unwrap();
    let now = Utc::now();
    let logs = writer.directory.join("logs");
    for offset in -1..7 {
        let date = now - chrono::Duration::days(offset);
        fs::write(
            logs.join(format!(
                "workflow-{}T00-00-00.000Z-000.jsonl",
                date.format("%Y-%m-%d")
            )),
            b"{}\n",
        )
        .unwrap();
    }
    fs::write(logs.join("unrelated.txt"), b"preserve").unwrap();
    writer.maintenance(now).unwrap();
    assert_eq!(writer.shared.stats.lock().unwrap().files, 5);
    assert!(logs.join("unrelated.txt").is_file());
}
#[test]
fn default_disable_reopen_and_unclean_marker_behave_independently() {
    let (_temp, mut writer) = fixture();
    writer.initialize();
    assert!(writer.shared.enabled.load(Ordering::SeqCst));
    let directory = writer.directory.clone();
    writer.configure(false).unwrap();
    let before = text(&writer);
    writer.event(Entry::new("hidden", "error", "app", "test"));
    assert_eq!(text(&writer), before);
    assert!(!directory.join("running.json").exists());
    drop(writer);
    let mut reopened = Writer::new(directory.clone(), Arc::new(Shared::default()));
    reopened.initialize();
    assert!(!reopened.shared.enabled.load(Ordering::SeqCst));
    reopened.configure(true).unwrap();
    drop(reopened); // Simulate death without a clean shutdown.
    let mut recovered = Writer::new(directory, Arc::new(Shared::default()));
    recovered.initialize();
    assert!(text(&recovered).contains("previous_unclean_shutdown"));
    recovered.close_clean().unwrap();
    assert!(!recovered.directory.join("running.json").exists());
}
#[test]
fn bad_settings_are_preserved_and_fail_closed_without_breaking_app() {
    let (_temp, mut writer) = fixture();
    writer.prepare().unwrap();
    let file = writer.directory.join("settings.json");
    let generated = crate::core::id();
    fs::write(&file, &generated).unwrap();
    writer.initialize();
    assert!(!writer.shared.enabled.load(Ordering::SeqCst));
    assert!(writer.shared.stats.lock().unwrap().storage_error);
    assert_eq!(fs::read_to_string(file).unwrap(), generated);
}
#[test]
fn panic_child() {
    let Some(profile) = std::env::var_os("WORKFLOW_DIAGNOSTICS_PANIC_CHILD") else {
        return;
    };
    initialize(Path::new(&profile));
    install_panic_hook();
    let generated = std::env::var("WORKFLOW_DIAGNOSTICS_SENTINEL").unwrap();
    panic!("{} {}", generated, Path::new(&profile).display());
}
#[test]
fn real_panic_redacts_both_streams_and_logs_for_enabled_and_disabled_profiles() {
    for enabled in [true, false] {
        let temp = FixtureDir::new();
        let generated = crate::core::id();
        let mut writer = Writer::new(temp.path().join("diagnostics"), Arc::new(Shared::default()));
        if !enabled {
            writer.prepare().unwrap();
            writer.configure(false).unwrap();
        }
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "diagnostics::tests::panic_child", "--nocapture"])
            .env("WORKFLOW_DIAGNOSTICS_PANIC_CHILD", temp.path())
            .env("WORKFLOW_DIAGNOSTICS_SENTINEL", &generated)
            .env("RUST_BACKTRACE", "full")
            .output()
            .unwrap();
        assert!(!result.status.success());
        let stdout = String::from_utf8_lossy(&result.stdout);
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert!(
            stderr.contains("WF-RUST-PANIC"),
            "missing safe panic marker"
        );
        let records = text(&writer);
        for output in [stdout.as_ref(), stderr.as_ref(), records.as_str()] {
            for private in [
                generated.as_str(),
                temp.path().to_str().unwrap(),
                env!("CARGO_MANIFEST_DIR"),
            ] {
                assert!(
                    !output
                        .replace('\\', "/")
                        .contains(&private.replace('\\', "/")),
                    "private value leaked"
                );
            }
        }
        if enabled {
            assert!(records.contains("rust_panic"));
            writer.initialize();
            assert!(text(&writer).contains("previous_unclean_shutdown"));
            writer.close_clean().unwrap();
        } else {
            assert!(records.is_empty());
            assert!(!writer.directory.join("running.json").exists());
        }
    }
}
fn pause_writer(logger: &Logger) -> mpsc::Sender<()> {
    let (ready, started) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    logger
        .queue
        .lock()
        .events
        .push_back(Command::Pause(ready, wait));
    logger.queue.wake.notify_one();
    started.recv_timeout(Duration::from_secs(3)).unwrap();
    resume
}
#[test]
fn full_event_queue_reserves_shutdown_and_cancels_unstarted_preference() {
    let temp = FixtureDir::new();
    let logger = Logger::new(temp.path());
    let resume = pause_writer(&logger);
    for _ in 0..=EVENT_CAPACITY {
        logger.record(Entry::new("flood", "error", "app", "test"));
    }
    assert_eq!(logger.queue.lock().events.len(), EVENT_CAPACITY);
    assert_eq!(logger.shared.dropped.load(Ordering::SeqCst), 1);
    assert!(logger
        .configure_with_timeout(false, Duration::from_millis(10))
        .is_err());
    assert!(!logger.shared.configuring.load(Ordering::SeqCst));
    // The rejected request must never be applied, including after wake-up.
    resume.send(()).unwrap();
    logger.flush(Duration::from_secs(3)).unwrap();
    assert!(logger.shared.enabled.load(Ordering::SeqCst));
    assert!(!logger.directory.join("settings.json").exists());
    let resume = pause_writer(&logger);
    for _ in 0..EVENT_CAPACITY {
        logger.record(Entry::new("flood", "error", "app", "test"));
    }
    let finisher = logger.clone();
    let quit = std::thread::spawn(move || finisher.finish());
    let deadline = Instant::now() + Duration::from_secs(2);
    while !logger.queue.lock().closing {
        assert!(Instant::now() < deadline);
        std::thread::yield_now();
    }
    resume.send(()).unwrap();
    quit.join().unwrap();
    assert!(!logger.directory.join("running.json").exists());
    let mut reopened = Writer::new(logger.directory.clone(), Arc::new(Shared::default()));
    reopened.initialize();
    assert!(!text(&reopened).contains("previous_unclean_shutdown"));
    reopened.close_clean().unwrap();
}
#[test]
fn worker_skips_an_expired_request_even_if_its_caller_has_not_cancelled_yet() {
    let temp = FixtureDir::new();
    let logger = Logger::new(temp.path());
    let resume = pause_writer(&logger);
    let (reply, receive) = mpsc::channel();
    logger.shared.configuring.store(true, Ordering::SeqCst);
    logger.queue.lock().configure = Some(Arc::new(Configuration {
        enabled: false,
        deadline: Instant::now(),
        started: AtomicBool::new(false),
        reply,
    }));
    resume.send(()).unwrap();
    assert_eq!(
        receive.recv_timeout(Duration::from_secs(3)).unwrap(),
        Err(BUSY)
    );
    assert!(logger.shared.enabled.load(Ordering::SeqCst));
    assert!(!logger.directory.join("settings.json").exists());
    logger.finish();
}
#[test]
fn started_preference_reports_in_progress_until_its_durable_write_finishes() {
    let temp = FixtureDir::new();
    let logger = Logger::new(temp.path());
    logger.flush(Duration::from_secs(3)).unwrap();
    // Hold only the final statistics update, after this opt-out has been claimed.
    let guard = logger.shared.stats.lock().unwrap();
    logger
        .configure_with_timeout(false, Duration::from_secs(1))
        .unwrap();
    assert!(logger.shared.configuring.load(Ordering::SeqCst));
    assert!(!logger.shared.enabled.load(Ordering::SeqCst));
    assert!(logger.set_enabled(true).is_err());
    drop(guard);
    logger.flush(Duration::from_secs(3)).unwrap();
    let settled = logger.status();
    assert_eq!(settled["configuring"], false);
    assert_eq!(settled["enabled"], false);
    assert_eq!(
        small_json(&logger.directory.join("settings.json"))
            .unwrap()
            .unwrap()["enabled"],
        false
    );
    logger.finish();
}
#[test]
fn async_writer_is_bounded_and_disabled_ack_stops_new_records() {
    let temp = FixtureDir::new();
    let logger = Logger::new(temp.path());
    logger.flush(Duration::from_secs(2)).unwrap();
    for _ in 0..1000 {
        logger.record(Entry::new("same", "error", "app", "test"));
    }
    logger
        .flush(Duration::from_secs(3))
        .or_else(|_| {
            std::thread::sleep(Duration::from_millis(100));
            logger.flush(Duration::from_secs(3))
        })
        .unwrap();
    assert!(
        logger.shared.suppressed.load(Ordering::Relaxed) > 0
            || logger.shared.dropped.load(Ordering::Relaxed) > 0
    );
    logger.set_enabled(false).unwrap();
    let writer = Writer::new(logger.directory.clone(), logger.shared.clone());
    let before = text(&writer);
    logger.record(Entry::new("disabled", "fatal", "app", "test"));
    logger.flush(Duration::from_secs(2)).unwrap();
    assert_eq!(text(&writer), before);
    logger.finish();
}
#[cfg(unix)]
#[test]
fn permissions_and_symlink_targets_are_protected() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let (temp, mut writer) = fixture();
    writer.initialize();
    assert_eq!(
        fs::metadata(&writer.directory)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    let active = &writer.active.as_ref().unwrap().path;
    assert_eq!(
        fs::metadata(active).unwrap().permissions().mode() & 0o777,
        0o600
    );
    writer.close_clean().unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::remove_dir_all(writer.directory.join("logs")).unwrap();
    symlink(&outside, writer.directory.join("logs")).unwrap();
    assert!(writer.prepare().is_err());
    assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
}
