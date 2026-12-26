use crate::{
    core::{home, id, now, string, Core},
    history,
    terminal_notifications::{CodexStatus, Signal},
};
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
#[cfg(not(target_os = "macos"))]
use portable_pty::ChildKiller;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

// Limit only the display replay. The complete transcript remains on disk.
const MAX_TERMINAL_REPLAY: usize = 512 * 1024;
const TERMINAL_PREVIEW: usize = 32 * 1024;
const DISPLAY_HISTORY_BYTES: usize = 128 * 1024;
const DISPLAY_HISTORY_ROWS: usize = 2000;
// One anchor plus room for a multi-line CSI scroll. Never keep thousands
// of native cell grids per provider just to restore a renderer.
const SCROLL_CAPTURE_ROWS: usize = 33;
const MAX_OSC_BYTES: usize = 16 * 1024;
const INITIAL_ROWS: u16 = 36;
const INITIAL_COLS: u16 = 120;
const MAX_GEOMETRY_CHANGES: usize = 1024;

#[derive(Default)]
enum OscState {
    #[default]
    Text,
    Escape,
    Intermediate,
    Payload(usize),
    Discard,
}

// Shared display bytes for vt100, xterm and login polling. Replacements keep
// their original byte offsets, so acknowledgements also address the disk log.
#[derive(Default)]
struct OscGuard {
    state: OscState,
    pending_c2: bool,
}

impl OscGuard {
    fn byte(&mut self, byte: u8) -> u8 {
        use OscState::*;
        match (&mut self.state, byte) {
            (_, 0x1b) => self.state = Escape,
            (Discard, 0x07 | 0x18 | 0x1a) => { self.state = Text; return 0; }
            (Discard, _) => return 0,
            (_, 0x18 | 0x1a) | (Payload(_), 0x07) => self.state = Text,
            (Payload(count), _) if *count >= MAX_OSC_BYTES => {
                self.state = Discard;
                return 0x18; // Cancel the open string before either parser can grow it.
            }
            (Payload(count), _) => *count += 1,
            (Escape, b']') => self.state = Payload(0),
            (Escape, 0x20..=0x2f) => self.state = Intermediate,
            (Escape | Intermediate, 0x30..=0x7e) => self.state = Text,
            // C0 (except CAN/SUB), DEL and high bytes do not dispatch an ESC
            // final in vte. ESC intermediates do not introduce OSC on ']'.
            _ => {}
        }
        byte
    }

    fn filter(&mut self, input: &[u8], finished: bool, out: &mut Vec<u8>) {
        out.clear();
        for &byte in input {
            if self.pending_c2 {
                self.pending_c2 = false;
                // xterm recognizes UTF-8-encoded OSC/ST. Represent these two
                // codepoints by their equal-length 7-bit forms for both parsers.
                if matches!(byte, 0x9d | 0x9c) {
                    out.push(self.byte(0x1b));
                    out.push(self.byte(if byte == 0x9d { b']' } else { b'\\' }));
                    continue;
                }
                out.push(self.byte(0xc2));
            }
            if byte == 0xc2 { self.pending_c2 = true; }
            else { out.push(self.byte(byte)); }
        }
        if finished && self.pending_c2 {
            self.pending_c2 = false;
            out.push(self.byte(0xc2));
        }
    }
}

// Separate from the byte replay: a normalized frame has a complete viewport
// but no history. Keep only text that actually scrolled off the normal grid.
#[derive(Default)]
struct DisplayHistory {
    lines: VecDeque<String>,
    bytes: usize,
    total: u64,
}

impl DisplayHistory {
    fn append(&mut self, mut line: String) {
        line.retain(|c| !c.is_control());
        self.bytes += line.len() + 2;
        self.total += 1;
        self.lines.push_back(line);
        while self.bytes > DISPLAY_HISTORY_BYTES || self.lines.len() > DISPLAY_HISTORY_ROWS {
            self.bytes -= self.lines.pop_front().unwrap().len() + 2;
        }
    }

    // While processing a read under the screen lock, anchor one row behind
    // the live grid. vt100 advances a nonzero offset exactly when rows leave
    // the grid, including implicit wraps. Drawing and cursor reports still
    // use the live grid. Restore offset zero before any prompt inspection.
    fn process(&mut self, parser: &mut vt100::Parser, bytes: &[u8], mut observe: impl FnMut(u8, &vt100::Screen)) {
        let mut was_alt = parser.screen().alternate_screen();
        parser.screen_mut().set_scrollback(1);
        for &byte in bytes {
            parser.process(&[byte]);
            let screen = parser.screen_mut();
            let alt = screen.alternate_screen();
            if !alt {
                if was_alt {
                    // Entering the alternate grid clears the normal offset.
                    screen.set_scrollback(1);
                } else if screen.scrollback() != 1 {
                    let count = if screen.scrollback() == 0 {
                        // No anchor until the very first physical scroll.
                        screen.set_scrollback(SCROLL_CAPTURE_ROWS);
                        screen.scrollback()
                    } else {
                        screen.scrollback() - 1
                    };
                    let mut left = count;
                    while left > 0 {
                        screen.set_scrollback(left);
                        let batch = left.min(usize::from(screen.size().0));
                        for line in screen.rows(0, u16::MAX).take(batch) {
                            self.append(line);
                        }
                        left -= batch;
                    }
                    if count > 0 { screen.set_scrollback(1); }
                }
            }
            was_alt = alt;
            observe(byte, screen);
        }
        parser.screen_mut().set_scrollback(0);
    }

    fn pending(&self, sent: &mut u64) -> String {
        let count = self.total.saturating_sub(*sent).min(self.lines.len() as u64) as usize;
        *sent = self.total;
        let mut text = String::new();
        for line in self.lines.iter().skip(self.lines.len() - count) {
            text.push_str(line);
            text.push_str("\r\n");
        }
        text
    }
}

#[derive(Default)]
struct DisplayStream {
    sent_rows: u64,
    subscription: String,
    pending: Option<u64>,
    acknowledged: u64,
    screen_only: bool,
    frame: u64,
    dirty: bool,
}
impl DisplayStream {
    fn acknowledge(&mut self, subscription: &str, seq: u64, frame: u64) -> bool {
        if self.subscription.is_empty() || self.subscription != subscription
            || self.pending != Some(seq) || self.frame != frame { return false; }
        self.pending = None;
        self.acknowledged = seq;
        true
    }
}

fn replay_tail(bytes: &[u8], truncated: bool) -> &[u8] {
    if !truncated {
        return bytes;
    }
    // A seek may land inside UTF-8 or an ANSI command. Discard that partial row.
    bytes.iter().position(|byte| *byte == b'\n').map_or(&[], |end| &bytes[end + 1..])
}

fn saved_terminal_replay(path: &Path) -> Result<Value> {
    saved_terminal_tail(path, MAX_TERMINAL_REPLAY)
}

fn saved_terminal_tail(path: &Path, limit: usize) -> Result<Value> {
    saved_terminal_window(path, limit, None)
}

// At the smallest supported width (20 columns), allow for a wide glyph
// wrapping one cell early. Keep headroom in the 2,000-row display buffer.
fn history_page(bytes: &[u8]) -> &[u8] {
    let mut rows = 0;
    let mut start = bytes.len();
    for line in bytes.split_inclusive(|b| *b == b'\n').rev() {
        let cells = line.len() + 7 * line.iter().filter(|b| **b == b'\t').count();
        rows += cells.div_ceil(19).max(1);
        if rows > 1800 {
            if start < bytes.len() { break; }
            return history_text_tail(line).unwrap_or(line);
        }
        start -= line.len();
    }
    &bytes[start..]
}

// A long text row can have no LF boundary. Walk back over whole UTF-8
// characters and SGR spans. Other control streams retain screen semantics.
fn history_text_tail(line: &[u8]) -> Option<&[u8]> {
    let mut cells = 0;
    let mut start = line.len();
    while start > 0 {
        let mut next = start - 1;
        if line[next] == b'm' {
            let mut i = next;
            while i > 0 && matches!(line[i-1], b'0'..=b'9' | b';' | b':') { i -= 1; }
            if i >= 2 && &line[i-2..i] == b"\x1b[" {
                start = i - 2;
                continue;
            }
        }
        while next > 0 && line[next] & 0xc0 == 0x80 { next -= 1; }
        if next == 0 && line[next] & 0xc0 == 0x80 { break; }
        let ch = std::str::from_utf8(&line[next..start]).ok()?.chars().next()?;
        cells += match ch {
            '\t' => 8,
            '\r' | '\n' => 1,
            c if c.is_control() => return None,
            _ => start - next,
        };
        if cells > 1800 * 19 { break; }
        start = next;
    }
    (start < line.len()).then_some(&line[start..])
}

fn saved_terminal_window(path: &Path, limit: usize, before: Option<u64>) -> Result<Value> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({"data":"","exited":true,"seq":0,"truncated":false}));
        }
        Err(error) => return Err(error.into()),
    };
    let length = file.metadata()?.len();
    let end = before.unwrap_or(length).min(length);
    let start = end.saturating_sub(limit as u64);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::with_capacity((end - start) as usize);
    file.take(end - start).read_to_end(&mut bytes)?;
    let tail = replay_tail(&bytes, start != 0);
    let partial = start != 0 && tail.is_empty();
    let paged = before.is_some() || limit == TERMINAL_PREVIEW;
    let text_tail = if paged && partial { history_text_tail(&bytes) } else { None };
    let screen_only = partial && text_tail.is_none();
    // Backward paging uses byte offsets into the original file, never a
    // growing concatenation. Leave room for wrapped lines in xterm's buffer.
    let replay = if partial { text_tail.unwrap_or(&bytes) }
        else if paged { history_page(tail) } else { tail };
    let offset = start + (bytes.len() - replay.len()) as u64;
    let mut display = Vec::with_capacity(replay.len());
    OscGuard::default().filter(replay, true, &mut display);
    if screen_only {
        // Some TUIs redraw only with CR/CSI. Keep their final viewport instead
        // of treating the entire bounded tail as one disposable partial row.
        let mut parser = vt100::Parser::new(36,120,0);
        parser.process(&display);
        return Ok(json!({"data":B64.encode(parser.screen().state_formatted()),"rows":36,"cols":120,
            "exited":true,"seq":0,"truncated":true,"offset":offset,"end":end}));
    }
    Ok(json!({"data":B64.encode(display),"exited":true,
        "seq":0,"truncated":offset != 0,"offset":offset,"end":end}))
}

pub struct LiveTerminal {
    pub run_id: String,
    pub pid: u32,
    pub(crate) rest_writes: crate::rest_fallback::Writes,
    pub(crate) browser_revocations: std::sync::atomic::AtomicU64,
    pub exited: AtomicBool,
    pub history: Mutex<Vec<u8>>,
    pub seq: Mutex<u64>,
    display: Mutex<DisplayStream>,
    display_history: Mutex<DisplayHistory>,
    // Byte positions tie viewport changes to the output that used that size.
    geometry: Mutex<VecDeque<(u64, u16, u16)>>,
    // A fit request owns its new size even when it equals a temporary redraw.
    viewport_revision: std::sync::atomic::AtomicU64,
    submitted: std::sync::atomic::AtomicU64,
    prompt_answers: std::sync::atomic::AtomicU64,
    unbound_finished: std::sync::atomic::AtomicU64,
    codex_status: Mutex<CodexStatus>,
    input: Mutex<TerminalInput>,
    chat_thread: Mutex<Option<String>>,
    provider: String,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    screen: Mutex<vt100::Parser>,
    #[cfg(not(target_os = "macos"))]
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    #[cfg(windows)]
    job: Mutex<Option<Job>>,
    #[cfg(target_os = "macos")]
    group: Mutex<Option<crate::platform::macos::process::Group>>,
}

struct TerminalInput {
    writer: Box<dyn Write + Send>,
    revision: u64,
    chat_pasting: bool,
    chat_pending: bool,
    terminal_slash: bool,
    thread_uncertain: bool,
    answered_prompt: Option<AnsweredPrompt>,
    // The input revision advances before the provider draws its new selection.
    pending_command_navigation: Option<String>,
    ordinary_draft: bool,
    ordinary_chars: usize,
    ordinary_clear_revision: Option<u64>,
    // Only a timed-out Chat paste can be submitted without a new paste.
    // Never retain the message itself or persist this across runs.
    recoverable_draft: Option<[u8; 32]>,
    verification_draft: Option<VerificationDraft>,
}

struct VerificationDraft { operation: String, revision: u64 }

#[derive(Debug)]
struct VerificationDeliveryUnconfirmed;
impl std::fmt::Display for VerificationDeliveryUnconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("Doğrulama mesajının teslimi henüz teyit edilmedi.") }
}
impl std::error::Error for VerificationDeliveryUnconfirmed {}

pub(crate) enum VerificationDelivery { Submitted, Unconfirmed }

struct AnsweredPrompt {
    key: String,
    question_context: Option<String>,
    custom_choice: Option<usize>,
}

impl AnsweredPrompt {
    fn matches(&self, prompt: &TerminalPrompt) -> bool {
        prompt
            .menu
            .as_ref()
            .is_some_and(|menu| menu.key == self.key)
            || (prompt.command.is_some() && prompt.menu.is_none() && self.key == prompt_keyboard_key(prompt))
            || self.question_context.as_ref().is_some_and(|context| {
                prompt.kind == "question"
                    && custom_prompt_context(&prompt.text, self.custom_choice) == *context
            })
    }
}

impl TerminalInput {
    fn reconcile_ordinary_draft(&mut self, screen: &vt100::Screen, provider: &str) {
        // An editor can clear a displayed draft with Ctrl+W, Ctrl+K or history
        // navigation without reducing the key count. A subsequent input cancels
        // that edit's acknowledgement, including an old empty redraw in flight.
        if self.ordinary_draft
            && self.ordinary_clear_revision==Some(self.revision)
            && native_prompt_ready(screen,provider)
            && terminal_prompt(screen, provider).is_none()
            && wrapped_question_preview(screen, provider).is_none()
        {
            self.ordinary_draft = false;
            self.ordinary_chars = 0;
            self.ordinary_clear_revision = None;
            // Up and slash arm the command guard. A confirmed deletion of
            // that visible draft ends it, but never clears thread_uncertain.
            self.terminal_slash = false;
        }
    }

    fn records_message_submission(&mut self, screen: &vt100::Screen, provider: &str, data: &[u8]) -> bool {
        let deleting=matches!(data,b"\x08"|b"\x7f"|b"\x1b[3~"|b"\x15"|b"\x17"|b"\x0b"|b"\x1b[A"|b"\x1b[B");
        self.ordinary_clear_revision=if self.ordinary_draft && deleting
            && terminal_composer_draft(screen,provider)
                .is_some_and(|text| !text.trim().is_empty() && text.trim()!=CODEX_EMPTY_PROMPT)
        {Some(self.revision+1)} else {None};
        if self.ordinary_draft && self.ordinary_chars == 0 {
            self.ordinary_chars = terminal_composer_draft(screen,provider)
                .filter(|text| text.trim() != CODEX_EMPTY_PROMPT)
                .map_or(0,|text| text.chars().count());
        }
        let pasted = data.strip_prefix(b"\x1b[200~").and_then(|data| data.strip_suffix(b"\x1b[201~"));
        let payload = pasted.unwrap_or(data);
        let text_input = !payload.contains(&0x1b) && std::str::from_utf8(payload)
            .is_ok_and(|text| text.chars().any(|ch| !ch.is_control()));
        if native_prompt_ready(screen,provider) && terminal_prompt(screen,provider).is_none()
            && wrapped_question_preview(screen,provider).is_none()
        {
            // Input provenance is essential: an unnumbered selected menu option
            // can otherwise look identical to a Codex draft at the cursor.
            if text_input { self.ordinary_draft = true; }
            if data == b"\x1b[A" { self.ordinary_draft = true; self.ordinary_chars = 1; }
        }
        if self.ordinary_draft && text_input {
            self.ordinary_chars = self.ordinary_chars.saturating_add(std::str::from_utf8(payload)
                .map_or(0,|text| text.chars().filter(|ch| !ch.is_control()).count()));
        }
        if matches!(data,b"\x08"|b"\x7f"|b"\x1b[3~") {
            self.ordinary_chars = self.ordinary_chars.saturating_sub(1);
        } else if data == b"\x15" {
            self.ordinary_chars = 0;
        }
        let submitted = terminal_submits_message(screen,provider,data,self.ordinary_draft,self.ordinary_chars);
        if pasted.is_none() && (data.iter().any(|byte| matches!(byte,b'\r'|b'\n'))
            || matches!(data,b"\x1b"|b"\x03")) { self.ordinary_draft = false; self.ordinary_chars = 0; self.ordinary_clear_revision=None; }
        submitted
    }
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.recoverable_draft = None;
        self.revision += 1;
        self.write_bytes(data)
    }

    fn write_bytes(&mut self, data: &[u8]) -> Result<()> {
        self.writer.write_all(data)?;
        self.writer.flush()?;
        Ok(())
    }

    fn write_from_terminal(
        &mut self,
        mut data: &[u8],
        composer_empty: bool,
        visible_draft: Option<&str>,
    ) -> Result<()> {
        let original = data;
        let bracketed = data.starts_with(b"\x1b[200~") && data.ends_with(b"\x1b[201~");
        if bracketed {
            data = &data[6..data.len() - 6];
        }
        if composer_empty
            && (data.iter().copied().find(|c| !c.is_ascii_whitespace()) == Some(b'/')
                || data == b"\x1b[A")
        {
            self.terminal_slash = true;
        }
        if data == b"\x1b" || data == b"\x03" {
            self.terminal_slash = false;
        }
        if !bracketed && data.iter().any(|byte| matches!(byte, b'\r' | b'\n')) {
            let typed_command = std::str::from_utf8(data)
                .ok()
                .map(str::trim_start)
                .filter(|text| text.starts_with('/'));
            let maybe_switch = match typed_command.or(visible_draft) {
                Some(text) if text.starts_with('/') => !matches!(
                    text.split_whitespace().next(),
                    Some("/status" | "/help" | "/diff" | "/model" | "/permissions" | "/effort")
                ),
                Some(text) if !text.is_empty() && text != CODEX_EMPTY_PROMPT => false,
                _ => self.terminal_slash,
            };
            self.thread_uncertain |= maybe_switch;
            self.terminal_slash = false;
        }
        self.write(original)
    }
}
#[cfg(windows)]
pub(crate) struct Job(windows::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for Job {}
#[cfg(windows)]
unsafe impl Sync for Job {}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}
#[cfg(windows)]
impl Job {
    pub(crate) fn new(pid: u32) -> Result<Self> {
        unsafe {
            use windows::Win32::{
                Foundation::CloseHandle,
                System::{JobObjects::*, Threading::*},
            };
            let h = CreateJobObjectW(None, None)?;
            let job = Self(h);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            )?;
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)?;
            let result = AssignProcessToJobObject(h, process);
            let _ = CloseHandle(process);
            result?;
            Ok(job)
        }
    }

    pub(crate) fn owns(&self, pid: u32) -> bool {
        use windows::Win32::{
            Foundation::CloseHandle,
            System::{
                JobObjects::IsProcessInJob,
                Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
            },
        };
        unsafe {
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut member = windows::core::BOOL(0);
            let result = IsProcessInJob(process, Some(self.0), &mut member);
            let _ = CloseHandle(process);
            result.is_ok() && member.as_bool()
        }
    }
}
impl LiveTerminal {
    pub(crate) fn owns_helper(&self, pid: u32) -> bool {
        #[cfg(windows)]
        let owner = &self.job;
        #[cfg(target_os = "macos")]
        let owner = &self.group;
        owner.lock().unwrap().as_ref().is_some_and(|g| g.owns(pid))
    }

    pub fn stop(&self) {
        if self.exited.load(Ordering::SeqCst) {
            return;
        }
        crate::diagnostics::provider_event(&self.provider,self.pid,None,true);
        #[cfg(windows)]
        {
            self.job.lock().unwrap().take();
        }
        #[cfg(target_os = "macos")]
        {
            self.group.lock().unwrap().take();
            return;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = self.killer.lock().unwrap().kill();
    }
    pub fn write(&self, data: &[u8]) -> Result<()> {
        if self.exited.load(Ordering::SeqCst) {
            bail!("Oturum kapalı")
        };
        self.input.lock().unwrap().write(data)
    }
    // Caller holds seq, as do output reads and resizes. A bounded history of
    // size changes is enough to replay raw bytes without guessing their width.
    fn remember_geometry(&self, seq: u64, rows: u16, cols: u16) {
        let mut geometry = self.geometry.lock().unwrap();
        if geometry.back().is_some_and(|entry| entry.0 == seq) { geometry.pop_back(); }
        geometry.push_back((seq, rows, cols));
        while geometry.len() > MAX_GEOMETRY_CHANGES { geometry.pop_front(); }
    }

    fn with_geometry(&self, mut packet: Value, start: u64, end: u64) -> Value {
        let geometry = self.geometry.lock().unwrap();
        let (_, rows, cols) = geometry.iter().rev().find(|entry| entry.0 <= start)
            .expect("raw terminal replay requires a geometry checkpoint");
        packet["rows"] = json!(rows);
        packet["cols"] = json!(cols);
        packet["geometry"] = json!(true);
        packet["resizes"] = json!(geometry.iter().filter(|entry| entry.0 > start && entry.0 <= end)
            .map(|&(seq, rows, cols)| json!({"offset":seq-start,"rows":rows,"cols":cols})).collect::<Vec<_>>());
        packet
    }

    pub fn snapshot(&self) -> Value {
        let seq = self.seq.lock().unwrap();
        let history = self.history.lock().unwrap();
        let truncated = *seq > history.len() as u64 || self.geometry.lock().unwrap().front().is_none_or(|entry| entry.0 != 0);
        if truncated {
            drop(history);
            return self.snapshot_screen(*seq);
        }
        self.with_geometry(json!({"runId":self.run_id,"pid":self.pid,"seq":*seq,"data":B64.encode(&*history),
            "exited":self.exited.load(Ordering::SeqCst),"truncated":false}), 0, *seq)
    }

    fn screen_snapshot(&self) -> Value {
        // The reader uses this same order so the screen and byte sequence agree.
        let seq = self.seq.lock().unwrap();
        self.snapshot_screen(*seq)
    }

    fn login_snapshot(&self, since: u64) -> Value {
        let seq = self.seq.lock().unwrap();
        let history = self.history.lock().unwrap();
        let mut display = self.display.lock().unwrap();
        if since > *seq || since < seq.saturating_sub(history.len() as u64)
            || self.geometry.lock().unwrap().front().is_none_or(|entry| since < entry.0) {
            display.screen_only = true;
        }
        if display.screen_only && (display.dirty || since != *seq) {
            display.dirty = false;
            drop(history);
            let mut frame = self.snapshot_screen(*seq);
            frame["reset"] = json!(true);
            return frame;
        }
        let count = seq.saturating_sub(since) as usize;
        self.with_geometry(json!({"seq":*seq,"data":B64.encode(&history[history.len()-count..]),
            "exited":self.exited.load(Ordering::SeqCst)}), since, *seq)
    }

    fn snapshot_screen(&self, seq: u64) -> Value {
        let parser = self.screen.lock().unwrap();
        let screen = parser.screen();
        let (rows, cols) = screen.size();
        let mut data = if screen.alternate_screen() { b"\x1b[?1049h".to_vec() } else { b"\x1b[?1049l".to_vec() };
        data.extend(screen.state_formatted());
        json!({"runId":self.run_id,"pid":self.pid,"seq":seq,"data":B64.encode(data),
            "rows":rows,"cols":cols,"screen":true,"exited":self.exited.load(Ordering::SeqCst),"truncated":true})
    }

    fn display_screen(&self, seq: u64, sent: &mut u64) -> Value {
        let mut frame = self.snapshot_screen(seq);
        // A display subscription alone may receive history. Never include it
        // in screen-only probes used by chat, approvals or provider login.
        if !self.screen.lock().unwrap().screen().alternate_screen() {
            let lines = self.display_history.lock().unwrap().pending(sent);
            if !lines.is_empty() { frame["scrollback"] = json!(B64.encode(lines)); }
        }
        frame
    }

    fn subscribe(&self, screen_only: bool) -> Value {
        let seq = self.seq.lock().unwrap();
        let history = self.history.lock().unwrap();
        let screen_only = screen_only || *seq > history.len() as u64
            || self.geometry.lock().unwrap().front().is_none_or(|entry| entry.0 != 0);
        let mut sent_rows = 0;
        let mut snapshot = if screen_only {
            drop(history);
            self.display_screen(*seq, &mut sent_rows)
        } else {
            self.with_geometry(json!({"runId":self.run_id,"pid":self.pid,"seq":*seq,"data":B64.encode(&*history),
                "exited":self.exited.load(Ordering::SeqCst),"truncated":false}), 0, *seq)
        };
        let subscription = id();
        *self.display.lock().unwrap() = DisplayStream {
            subscription: subscription.clone(), pending: Some(*seq), acknowledged: *seq, screen_only,
            frame: 0, dirty: false, sent_rows,
        };
        snapshot["subscription"] = json!(subscription);
        snapshot["frame"] = json!(0);
        snapshot
    }

    // Call only while holding seq. At most one native IPC packet can be in flight
    // for this renderer; only its matching post-parse acknowledgement advances it.
    fn display_packet(&self, seq: u64) -> Option<Value> {
        let mut stream = self.display.lock().unwrap();
        if stream.subscription.is_empty() || stream.pending.is_some() || (stream.acknowledged >= seq && !stream.dirty) { return None; }
        let history = self.history.lock().unwrap();
        let first = seq.saturating_sub(history.len() as u64);
        if stream.acknowledged < first
            || self.geometry.lock().unwrap().front().is_none_or(|entry| stream.acknowledged < entry.0) {
            stream.screen_only = true;
        }
        let mut packet = if stream.screen_only {
            drop(history);
            let mut packet = self.display_screen(seq, &mut stream.sent_rows);
            // A normalized snapshot is always followed by normalized frames.
            // Never append raw bytes to an incomplete UTF-8/CSI snapshot state.
            packet["reset"] = json!(true);
            packet
        } else {
            let offset = (stream.acknowledged - first) as usize;
            let length = (history.len() - offset).min(16 * 1024);
            self.with_geometry(json!({"runId":self.run_id,"seq":stream.acknowledged + length as u64,
                "data":B64.encode(&history[offset..offset+length])}), stream.acknowledged, stream.acknowledged + length as u64)
        };
        stream.pending = packet["seq"].as_u64();
        stream.frame += 1;
        stream.dirty = false;
        packet["subscription"] = json!(stream.subscription);
        packet["frame"] = json!(stream.frame);
        Some(packet)
    }
}
pub fn executable(provider: &str, custom: Option<&str>) -> Option<PathBuf> {
    // Old preferences may still point at VS Code's installation prompt.
    if let Some(custom) = custom.filter(|p| !is_editor_bootstrap(Path::new(p))) {
        let p = PathBuf::from(custom);
        #[cfg(windows)]
        if provider == "gemini" && p.ends_with("gemini.js") && node_exe().is_none() {
            return None;
        }
        return executable_file(&p).then_some(p);
    }
    let mut folders =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect::<Vec<_>>();
    folders.push(home().join(".local/bin"));
    #[cfg(windows)]
    folders.push(
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home().join("AppData/Roaming"))
            .join("npm"),
    );
    #[cfg(target_os = "macos")]
    folders.extend(crate::platform::macos::cli_directories());
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        folders.extend([
            local.join("Microsoft/WinGet/Links"),
            local.join("Microsoft/WindowsApps"),
        ]);
    }
    if let Some(path) = folders
        .iter()
        .find_map(|folder| executable_in(folder, provider))
    {
        return Some(path);
    }
    #[cfg(windows)]
    if matches!(provider, "copilot" | "gemini" | "codex" | "claude") {
        if let Some(path) = crate::provider_setup::native_candidates(provider)
            .into_iter().find(|p| executable_file(p) && !is_editor_bootstrap(p)) {
            return Some(path);
        }
        return crate::provider_setup::npm_prefix()
            .and_then(|prefix| executable_in(&prefix, provider));
    }
    None
}

// This directory contains the Copilot Chat extension's install/forward scripts.
// Check both the spelling and the target of a link. npm's own shims are valid.
pub(crate) fn is_editor_bootstrap(path: &Path) -> bool {
    fn under_extension(path: &Path) -> bool {
        let normalized = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        normalized.contains("/github.copilot-chat/copilotcli/")
            || normalized.contains("/bin/copilot-shim/")
            || normalized.ends_with("/copilotclishim.ps1")
    }
    if under_extension(path) || dunce::canonicalize(path).is_ok_and(|p| under_extension(&p)) {
        return true;
    }
    // Also recognize a copied bootstrap outside globalStorage. Never run the
    // script to determine its type, and leave normal npm launchers alone.
    if !uses_windows_script(path) || !path.file_stem().is_some_and(|v| v.eq_ignore_ascii_case("copilot")) {
        return false;
    }
    let mut prefix = Vec::new();
    if fs::File::open(path).and_then(|f| f.take(32 * 1024).read_to_end(&mut prefix)).is_err() {
        return false;
    }
    let text = String::from_utf8_lossy(&prefix).to_ascii_lowercase();
    (text.contains("find-realcopilot") && text.contains("install-copilotcli"))
        || text.replace('\\', "/").contains("github.copilot-chat/copilotcli/")
}

#[cfg(windows)]
pub(crate) fn node_exe() -> Option<PathBuf> {
    executable("node", None).filter(|p| p.is_absolute() &&
        p.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")))
}

pub(crate) fn executable_in(folder: &Path, program: &str) -> Option<PathBuf> {
    let extensions: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ".ps1", ""]
    } else {
        &[""]
    };
    extensions
        .iter()
        .map(|ext| folder.join(format!("{program}{ext}")))
        .find(|path| executable_file(path) && !is_editor_bootstrap(path))
}

pub(crate) fn executable_file(path: &Path) -> bool {
    if !path.is_file() { return false; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return path.metadata().is_ok_and(|m| m.permissions().mode() & 0o111 != 0);
    }
    #[cfg(not(unix))]
    true
}

pub(crate) fn uses_windows_script(exe: &Path) -> bool {
    cfg!(windows)
        && exe
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                ["cmd", "bat", "ps1"]
                    .iter()
                    .any(|kind| extension.eq_ignore_ascii_case(kind))
            })
}

pub fn command(exe: &Path, args: &[String]) -> CommandBuilder {
    #[cfg(windows)]
    if exe.ends_with("gemini.js") {
        // Keep JS arguments out of cmd.exe, including MCP configuration.
        if let Some(node) = node_exe() {
            let mut cmd = CommandBuilder::new(node);
            cmd.arg(exe);
            cmd.args(args);
            return cmd;
        }
    }
    if uses_windows_script(exe) {
        let mut cmd = CommandBuilder::new("powershell.exe");
        cmd.args(["-NoLogo", "-NoProfile", "-Command"]);
        let literal = |s: &str| format!("'{}'", s.replace('\'', "''"));
        cmd.arg(format!(
            "& {} {}; exit $LASTEXITCODE",
            literal(&exe.to_string_lossy()),
            args.iter()
                .map(|a| literal(a))
                .collect::<Vec<_>>()
                .join(" ")
        ));
        return cmd;
    }
    let mut cmd = CommandBuilder::new(exe);
    cmd.args(args);
    #[cfg(target_os = "macos")]
    if let Ok(path) = crate::platform::macos::child_path(exe) { cmd.env("PATH", path); }
    cmd
}
pub(crate) fn codex_config_string(value: &str, windows_script: bool) -> String {
    if !windows_script {
        return json!(value).to_string();
    }
    // Preserve TOML quotes through PowerShell and encode batch-shim metacharacters.
    use std::fmt::Write as _;
    let mut quoted = String::from(r#"\""#);
    for c in value.chars() {
        if c.is_ascii_alphanumeric() || "-_./:".contains(c) {
            quoted.push(c);
        } else if (c as u32) <= 0xffff {
            let _ = write!(quoted, "\\u{:04x}", c as u32);
        } else {
            let _ = write!(quoted, "\\U{:08x}", c as u32);
        }
    }
    quoted.push_str(r#"\""#);
    quoted
}
pub fn internal_variable(key: &str) -> bool {
    [
        "GEMINI_CLI_IN_SHELL",
        "GEMINI_CLI_NESTED_SESSION",
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_SSE_PORT",
        "CLAUDE_CODE_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_SESSION_ID",
        "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
        "CODEX_APP_RUNTIME_CLI_PATH",
        "CODEX_APP_TOOLS_PIPE_PATH",
        "CODEX_PERMISSION_PROFILE",
        "CODEX_SANDBOX_NETWORK_DISABLED",
        "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY",
        "CODEX_CI",
        "CODEX_SHELL",
        "CODEX_TOOL_CALL_ID",
        "ELECTRON_RUN_AS_NODE",
        "NODE_OPTIONS",
    ]
    .contains(&key)
}
fn provider_arguments(session: &Value, conversation: Option<&str>) -> Result<Vec<String>> {
    let provider = string(session, "provider")?;
    let session_id = string(session, "id")?;
    if session["login"] == true {
        return Ok(login_arguments(provider));
    }
    let mut args = vec![];
    if let Some(conversation) = conversation {
        args = if provider == "codex" {
            vec!["resume".into(), conversation.to_string()]
        } else {
            vec!["--resume".into(), conversation.to_string()]
        };
    } else if matches!(provider, "claude" | "copilot" | "gemini") {
        args.extend(["--session-id".into(), session_id.to_string()]);
    }
    if let Some(model) = session["model"].as_str().filter(|s| !s.is_empty()) {
        args.extend(["--model".into(), model.to_string()]);
    }
    if let Some(effort) = session["effort"].as_str().filter(|s| !s.is_empty()) {
        if provider == "codex" {
            args.extend(["-c".into(), format!("model_reasoning_effort='{effort}'")]);
        } else if matches!(provider, "claude" | "copilot") && ["low", "medium", "high", "xhigh", "max"].contains(&effort) {
            args.extend(["--effort".into(), effort.to_string()]);
        }
    }
    match (provider, session["approvalMode"].as_str()) {
        ("gemini", Some(mode @ ("manual" | "edits" | "plan"))) => {
            let value = match mode { "edits" => "auto_edit", "plan" => "plan", _ => "default" };
            args.extend(["--approval-mode".into(), value.into()]);
        }
        ("codex", Some(mode @ ("manual" | "auto"))) => {
            let reviewer = if mode == "auto" {
                "auto_review"
            } else {
                "user"
            };
            args.extend([
                "-a".into(),
                "on-request".into(),
                "-c".into(),
                format!("approvals_reviewer='{reviewer}'"),
            ]);
        }
        ("claude", Some(mode @ ("manual" | "auto" | "edits" | "plan"))) => {
            let value = match mode {
                "manual" => "default",
                "edits" => "acceptEdits",
                _ => mode,
            };
            args.extend(["--permission-mode".into(), value.into()]);
        }
        _ => {}
    }
    Ok(args)
}

fn codex_mcp_bootstrap_failed(core: &Core, session: &Value, session_id: &str) -> bool {
    if session["exitCode"] != 1 || session["tools"] == false {
        return false;
    }
    let path = core
        .directory
        .join("transcripts")
        .join(format!("{session_id}.ansi"));
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).is_ok() && is_codex_mcp_bootstrap_error(&bytes)
}

fn is_codex_mcp_bootstrap_error(bytes: &[u8]) -> bool {
    if bytes.len() > 8192 {
        return false;
    }
    let mut parser = vt100::Parser::new(100, 500, 0);
    parser.process(bytes);
    let screen = parser.screen().contents();
    let output = screen.trim();
    output.starts_with(r#"Error: invalid type: string "[mcp,"#)
        && output.ends_with("expected a sequence\nin `mcp_servers.workflow.args`")
}

// Session-local Claude Code overrides. Never edit a provider profile or
// override FORCE_PROMPT_CACHING_5M. A request is not proof of a cache hit.
fn configure_prompt_cache(cmd: &mut CommandBuilder, session: &Value, preferences: &Value) -> Option<Value> {
    if session["provider"] != "claude" || session["login"] == true { return None; }
    let mut requested = json!({});
    for (key, name, scope) in [
        ("claudePromptCacheTtl", "CLAUDE_CODE_PROMPT_CACHE_TTL", "main"),
        ("claudeSubagentPromptCacheTtl", "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", "subagent"),
    ] {
        let ttl = match preferences[key].as_str() {
            Some(ttl @ ("5m" | "1h")) => {
                cmd.env(name, ttl);
                ttl
            }
            _ => "default",
        };
        requested[scope] = json!(ttl);
    }
    Some(requested)
}

fn start(core: &Arc<Core>, session_id: &str, review: Option<(&str, bool)>, size: (u16, u16)) -> Result<Value> {
    let initial = core.session(session_id)?;
    if let Some(t) = core.terms.lock().unwrap().get(session_id) {
        if !t.exited.load(Ordering::SeqCst) { return Ok(t.snapshot()); }
    }
    let initial_profile = crate::accounts::Profile::get(core, string(&initial,"provider")?, &initial["accountId"])?;
    let network = crate::provider_network::prepare(string(&initial,"provider")?, &initial_profile)?;
    let directory = PathBuf::from(string(&initial, "directory")?);
    let repository = core.repository_operations.lock(&[directory.clone()])?;
    repository.validate(&[directory])?;
    let _guard = core.operations.lock().unwrap();
    let session = core.session(session_id)?;
    if session["workspaceCleanupPending"]==true || session["workspaceFilesRemoved"]==true {
        bail!("Bu ayrı çalışma alanı temizlendi veya temizliği yarım kaldı. Veri yönetiminden işlemi tamamla ya da yeni bir oturum oluştur.");
    }
    if ["directory","provider","accountId"].iter().any(|key| session[key] != initial[key]) {
        bail!(crate::repository_operations::CHANGED);
    }
    if session["archived"] == true {
        bail!("Arşivlenmiş oturumu önce geri getir.");
    }
    if let Some(t) = core.terms.lock().unwrap().get(session_id) {
        if !t.exited.load(Ordering::SeqCst) {
            return Ok(t.snapshot());
        }
    }
    if let Some((ticket, remember)) = review {
        crate::sharing::reviews::validate(core, &session, ticket)?;
        let _ = remember;
    }
    let provider = string(&session, "provider")?;
    let profile = crate::accounts::Profile::get(core, provider, &session["accountId"])?;
    if profile.directory.is_some()
        && core
            .login_terminal
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|login| {
                login.provider == provider
                    && login.account_id == profile.id
                    && !login.terminal.exited.load(Ordering::SeqCst)
            })
    {
        bail!("Bu hesap için açık olan giriş işlemini tamamla.");
    }
    if session["login"] != true {
        crate::usage::require_account(core, provider, &profile)?;
    }
    let directory = PathBuf::from(string(&session, "directory")?);
    let custom = core.db.lock().unwrap()["providers"][provider]["executable"]
        .as_str()
        .map(str::to_string);
    let fixture = std::env::var("WORKFLOW_TEST_PROVIDER")
        .ok()
        .filter(|_| std::env::var("WORKFLOW_TEST_MODE").ok().as_deref() == Some("1"));
    let exe = if let Some(p) = fixture.as_ref() {
        PathBuf::from(p)
    } else {
        executable(provider, custom.as_deref())
            .context("Sağlayıcının CLI kurulumu bulunamadı. Üstteki Sağlayıcılar düğmesini aç.")?
    };
    let mut conversation = session["conversationId"].as_str().map(str::to_string);
    if conversation.is_none()
        && !session["lastUsedAt"].is_null()
        && session["login"] != true
        && fixture.is_none()
    {
        conversation = history::discover(core, session_id)?;
        if let Some(thread) = &conversation {
            core.update_session(session_id, json!({"conversationId":thread}))?;
        } else if !codex_mcp_bootstrap_failed(core, &session, session_id) {
            bail!("Bu kartın konuşma kaydı henüz doğrulanmadı. ⋯ menüsünden Konuşma seç ile kaydı bağla; yeni konuşma otomatik açılmadı.")
        }
    }
    let instructions = crate::instructions::prepare(core, &session, &directory, &exe, &profile)?;
    let mut args = provider_arguments(&session, conversation.as_deref())?;
    let run_id = id();
    let tools = session["tools"] != false && session["login"] != true;
    let tool_args = if tools {
        crate::mcp::configuration(core, &session, &run_id, &exe)?
    } else {
        vec![]
    };
    if fixture.is_some() {
        args = vec!["--fixture".into(), provider.to_string()];
    }
    if tools {
        args.extend(tool_args);
    }
    args.extend(instructions.arguments);
    let openspec_path = if session["workspaceKind"] != "direct"
        && session["addons"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == "openspec"))
    {
        let bin = crate::addons::openspec_directory(core)?;
        let mut paths = vec![bin];
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        Some(std::env::join_paths(paths)?)
    } else {
        None
    };
    crate::addons::prepare(core, &session)?;
    let mut cmd = command(&exe, &args);
    profile.apply_pty(&mut cmd);
    network.apply_pty(&mut cmd);
    let cache_request = configure_prompt_cache(&mut cmd, &session, &core.db.lock().unwrap()["preferences"]);
    cmd.cwd(&directory);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "workflow");
    if provider == "gemini" {
        crate::mcp::gemini_profile(core, &mut cmd, tools.then_some(session_id))?;
    }
    if tools {
        crate::rest_fallback::configure(core, &run_id, &mut cmd)?;
    }
    if let Some(directories) = instructions.copilot_directories {
        cmd.env(crate::instructions::COPILOT_DIRECTORIES, directories);
    }
    if let Some(path) = openspec_path {
        cmd.env("PATH", path);
    }
    let folder = core.directory.join("transcripts");
    fs::create_dir_all(&folder)?;
    let log = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(folder.join(format!("{session_id}.ansi")))?;
    if let Some((ticket, remember)) = review {
        crate::sharing::reviews::accept(core, &session, ticket, remember)?;
    }
    let (t, mut child, reader) = spawn_terminal(cmd, run_id.clone(), provider, size)?;
    *t.chat_thread.lock().unwrap() = conversation.clone().or_else(|| {
        (provider != "codex" && session["login"] != true).then(|| session_id.to_owned())
    });
    core.terms
        .lock()
        .unwrap()
        .insert(session_id.into(), t.clone());
    let mut patch = json!({"runId":run_id,"lastUsedAt":now(),"state":"running"});
    if let Some(requested) = cache_request { patch["requestedPromptCache"] = requested; }
    if provider != "codex" && session["login"] != true && session["conversationId"].is_null() {
        patch["conversationId"] = json!(session_id)
    };
    if let Err(error) = core.update_session(session_id, patch) {
        core.terms.lock().unwrap().remove(session_id);
        t.stop();
        drop(reader);
        drop(t);
        let _ = child.wait();
        return Err(error);
    }
    if let Some((ticket, remember)) = review {
        crate::sharing::reviews::remember(core, session_id, ticket, remember);
    }
    crate::diagnostics::provider_event(provider,t.pid,None,false);
    let output_reader = read_terminal(
        core.clone(),
        t.clone(),
        reader,
        Some((session_id.into(), log)),
    );
    let c = core.clone();
    let tt = t.clone();
    let sid = session_id.to_string();
    let rid = run_id.clone();
    std::thread::spawn(move || {
        let status = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        crate::diagnostics::provider_event(&tt.provider,tt.pid,Some(status),false);
        #[cfg(windows)]
        tt.job.lock().unwrap().take();
        #[cfg(target_os = "macos")]
        tt.group.lock().unwrap().take();
        // Preserve every final transcript byte before releasing the native PTY,
        // parser and history. Hundreds of closed sessions must not retain them.
        drop(tt.master.lock().unwrap().take());
        let _ = output_reader.join();
        let _guard = c.operations.lock().unwrap();
        tt.exited.store(true, Ordering::SeqCst);
        {
            let mut terminals = c.terms.lock().unwrap();
            if terminals.get(&sid).is_some_and(|current| Arc::ptr_eq(current, &tt)) {
                terminals.remove(&sid);
            }
        }
        if c.session(&sid).ok().is_some_and(|session| session["runId"] == rid) {
            let _ = c.update_session(&sid, json!({"state":"stopped","exitCode":status}));
        }
        c.emit("terminal", json!({"id":sid,"runId":rid,"exitCode":status}));
    });
    if provider == "codex"
        && session["login"] != true
        && session["workspaceKind"] != "direct"
        && fixture.is_none()
    {
        let c = core.clone();
        let sid = session_id.to_string();
        let terminal = t.clone();
        std::thread::spawn(move || {
            for _ in 0..30 {
                std::thread::sleep(std::time::Duration::from_secs(2));
                if c.session(&sid)
                    .ok()
                    .is_some_and(|s| s["runId"] == run_id && s["conversationId"].is_null())
                {
                    if let Ok(Some(thread)) = history::discover(&c, &sid) {
                        let _guard = c.operations.lock().unwrap();
                        if c.session(&sid)
                            .ok()
                            .is_some_and(|s| s["runId"] == run_id && s["conversationId"].is_null())
                        {
                            let mut bound = terminal.chat_thread.lock().unwrap();
                            if c.update_session(&sid, json!({"conversationId":thread}))
                                .is_ok()
                            {
                                *bound = Some(thread);
                                drop(bound);
                                let _ = crate::verification::bind_first_conversation(&c, &sid, &run_id);
                            }
                        }
                        break;
                    }
                } else {
                    break;
                }
            }
        });
    }
    Ok(t.snapshot())
}

fn login_arguments(provider: &str) -> Vec<String> {
    match provider {
        "gemini" => Vec::new(),
        "claude" => vec!["auth".into(), "login".into()],
        _ => vec!["login".into()],
    }
}

pub(crate) fn usage_probe(core:&Arc<Core>,provider:&str,profile:&crate::accounts::Profile,exe:&Path,directory:&Path,query:&str,reserved:&crate::custom_usage::Registration<'_>)->Result<String> {
    let probe_id=crate::custom_usage::conversation_id();
    let mut args=if matches!(provider,"claude"|"copilot"){vec!["--session-id".into(),probe_id.clone()]}else{Vec::new()};
    let fixture=std::env::var_os("WORKFLOW_TEST_PROVIDER").filter(|_|std::env::var("WORKFLOW_TEST_MODE").as_deref()==Ok("1"));
    let exe=if let Some(fixture)=fixture {args=vec!["--quota-fixture".into(),provider.into(),"--session-id".into(),probe_id];PathBuf::from(fixture)}else{exe.to_path_buf()};
    let mut command=command(&exe,&args);
    profile.apply_pty(&mut command);crate::provider_network::prepare(provider,profile)?.apply_pty(&mut command);
    command.cwd(crate::core::external_path(directory));command.env("TERM","xterm-256color");
    if provider=="claude" {command.env("CLAUDE_CODE_SKIP_PROMPT_HISTORY","1");}
    reserved.check()?;
    let(terminal,mut child,reader)=spawn_terminal(command,id(),provider,(INITIAL_ROWS, INITIAL_COLS))?;
    if let Err(error)=reserved.attach(terminal.clone()){let _=child.wait();return Err(error);}
    let output=read_terminal(core.clone(),terminal.clone(),reader,None);
    let result=(||->Result<String>{
        let start=Instant::now();let(mut sent,mut sent_at)=(false,0);
        let mut command_started=None;
        let mut stable: Option<(Value,Instant)> = None;
        let mut response = vt100::Parser::new(36,120,0);
        let mut response_offset = 0;
        let mut initial_quota = None;
        let mut measurement_changed = false;
        loop {
            if usage_probe_expired(provider,start,command_started,Instant::now()){bail!(if sent {crate::custom_usage::COMMAND_TIMED_OUT} else {crate::custom_usage::READY_TIMED_OUT});}
            let seq=terminal.seq.lock().unwrap();
            if *seq>crate::custom_usage::LIMIT as u64 {bail!("Özel kota sorgusu çıktısı çok büyük.");}
            let parser=terminal.screen.lock().unwrap();
            if terminal_prompt(parser.screen(),provider).is_some(){bail!("Özel kota komutu giriş veya onay bekliyor. Sağlayıcıdaki durumu kontrol et.");}
            if sent && *seq>sent_at {
                // Parse only bytes received after the command, into a blank
                // response screen. Cursor redraws cannot turn startup values into
                // a fresh result; an identical but newly printed result is valid.
                let history=terminal.history.lock().unwrap();
                let end=*seq as usize;
                response.process(history.get(response_offset..end).context("Özel kota sorgusu çıktısı okunamadı.")?);
                response_offset=end;
            }
            if probe_prompt_ready(parser.screen(), provider) {
                if !sent {
                    let(rows,cols)=parser.screen().size();
                    response=vt100::Parser::new(rows,cols,0);
                    let(row,col)=parser.screen().cursor_position();
                    response.process(format!("\x1b[{};{}H",row+1,col+1).as_bytes());
                    response_offset=*seq as usize;
                    initial_quota=crate::custom_usage::terminal_payload(&screen_text(parser.screen(),0))
                        .ok().and_then(|payload|crate::custom_usage::parse(&payload).ok());
                    terminal.input.lock().unwrap().write_bytes(format!("{query}\r").as_bytes())?;
                    command_started=Some(Instant::now());
                    sent=true;sent_at=*seq;
                } else if *seq>sent_at {
                    let current=crate::custom_usage::terminal_payload(&screen_text(parser.screen(),0));
                    if current.as_ref().ok().and_then(|payload|crate::custom_usage::parse(payload).ok())
                        .is_some_and(|value|Some(value)!=initial_quota) {measurement_changed=true;}
                    // A TUI may update only the digits of a measurement. Changed
                    // values on the real screen also prove fresh output; unchanged
                    // startup values still require a newly printed complete result.
                    let payload=if measurement_changed {current} else {
                        crate::custom_usage::terminal_payload(&screen_text(response.screen(),0))
                    };
                    if let Ok(payload)=payload {
                        let value=crate::custom_usage::parse(&payload)?;
                        // Cursor visibility, spinner and status-line redraws can continue forever
                        // on a POSIX PTY. Settle actual measured values, not the raw byte stream.
                        if stable.as_ref().is_some_and(|(previous,at)| previous==&value && at.elapsed()>Duration::from_millis(650)) {return Ok(payload);}
                        if stable.as_ref().is_none_or(|(previous,_)|previous!=&value) {stable=Some((value,Instant::now()));}
                    } else {stable=None;}
                }
            } else {stable=None;}
            drop(parser);drop(seq);
            if child.try_wait()?.is_some(){bail!("Özel kota sorgusu başarısız. Komutu ve sağlayıcı girişini kontrol et.");}
            std::thread::sleep(Duration::from_millis(30));
        }
    })();
    terminal.stop();let _=child.wait();
    let master=terminal.master.lock().unwrap().take();drop(master);
    let _=output.join();result
}

fn probe_prompt_ready(screen: &vt100::Screen, provider: &str) -> bool {
    if provider_prompt_ready(screen, provider) {
        return true;
    }
    // Some ConPTY versions drop SGR 2 from Claude's startup suggestion.
    // Only the private quota PTY has no user input. Reuse the normal frame,
    // footer and overlay checks, including when the hint returns after a query.
    provider == "claude"
        && terminal_composer_draft(screen, provider).is_some_and(|draft| {
            draft.strip_prefix("Try \"").and_then(|s| s.strip_suffix('"'))
                .is_some_and(|hint| !hint.trim().is_empty() && !hint.contains(['\n', '"']))
        })
        && terminal_prompt(screen, provider).is_none()
}

fn usage_probe_expired(provider: &str, start: Instant, command_started: Option<Instant>, now: Instant) -> bool {
    // Claude can take longer to load project plugins before the first prompt.
    let readiness = Duration::from_secs(if provider == "claude" { 45 } else { 25 });
    let response = Duration::from_secs(25);
    match command_started {
        None => now.duration_since(start) > readiness,
        Some(sent) => now.duration_since(sent) > response || now.duration_since(start) > readiness + response,
    }
}

type SpawnedTerminal = (
    Arc<LiveTerminal>,
    Box<dyn portable_pty::Child + Send + Sync>,
    Box<dyn Read + Send>,
);

fn spawn_terminal(
    mut cmd: CommandBuilder,
    run_id: String,
    provider: &str,
    (rows, cols): (u16, u16),
) -> Result<SpawnedTerminal> {
    for key in std::env::vars_os().map(|(k, _)| k) {
        let k = key.to_string_lossy();
        if internal_variable(&k) {
            cmd.env_remove(&*k);
        }
    }
    let pair = native_pty_system().openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut child = pair.slave.spawn_command(cmd)?;
    let pid = child
        .process_id()
        .context("Terminal işlem kimliği alınamadı")?;
    drop(pair.slave);
    #[cfg(windows)]
    let job = match Job::new(pid) {
        Ok(j) => j,
        Err(e) => {
            let _ = child.kill();
            bail!("Terminal süreç grubu oluşturulamadı: {e}")
        }
    };
    #[cfg(target_os = "macos")]
    let group = match crate::platform::macos::process::Group::new(pid, true) {
        Ok(group) => group,
        Err(error) => { let _ = child.kill(); let _ = child.wait(); return Err(error); }
    };
    let io: Result<_> = (|| Ok((pair.master.take_writer()?, pair.master.try_clone_reader()?)))();
    let (writer, reader) = match io {
        Ok(io) => io,
        Err(error) => {
            #[cfg(windows)]
            drop(job);
            #[cfg(target_os = "macos")]
            drop(group);
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    let t = Arc::new(LiveTerminal {
        run_id,
        pid,
        rest_writes: Default::default(),
        browser_revocations: Default::default(),
        exited: AtomicBool::new(false),
        submitted: std::sync::atomic::AtomicU64::new(0),
        prompt_answers: std::sync::atomic::AtomicU64::new(0),
        unbound_finished: std::sync::atomic::AtomicU64::new(0),
        codex_status: Mutex::new(CodexStatus::default()),
        history: Mutex::new(vec![]),
        seq: Mutex::new(0),
        display: Mutex::new(DisplayStream::default()),
        geometry: Mutex::new(VecDeque::from([(0, rows, cols)])),
        viewport_revision: Default::default(),
        input: Mutex::new(TerminalInput {
            writer,
            revision: 0,
            chat_pasting: false,
            chat_pending: false,
            terminal_slash: false,
            thread_uncertain: false,
            answered_prompt: None,
            pending_command_navigation: None,
            ordinary_draft: false,
            ordinary_chars: 0,
            ordinary_clear_revision: None,
            recoverable_draft: None,
            verification_draft: None,
        }),
        chat_thread: Mutex::new(None),
        provider: provider.to_owned(),
        master: Mutex::new(Some(pair.master)),
        screen: Mutex::new(vt100::Parser::new(rows, cols, SCROLL_CAPTURE_ROWS)),
        display_history: Mutex::default(),
        #[cfg(not(target_os = "macos"))]
        killer: Mutex::new(child.clone_killer()),
        #[cfg(windows)]
        job: Mutex::new(Some(job)),
        #[cfg(target_os = "macos")]
        group: Mutex::new(Some(group)),
    });
    Ok((t, child, reader))
}

fn read_terminal(
    core: Arc<Core>,
    tt: Arc<LiveTerminal>,
    mut reader: Box<dyn Read + Send>,
    transcript: Option<(String, fs::File)>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let (session_id, mut log) = match transcript {
            Some((id, file)) => (Some(id), Some(file)),
            None => (None, None),
        };
        let mut buffer = [0u8; 16384];
        let mut display = Vec::with_capacity(buffer.len()+1);
        let mut guard = OscGuard::default();
        let mut query = Vec::<u8>::new();
        let mut completion = CodexCompletion::default();
        let mut last_redraw: Option<(u64, Instant)> = None;
        loop {
            let received = reader.read(&mut buffer).unwrap_or(0);
            if received > 0 {
                if let Some(f) = log.as_mut() {
                    let _ = f.write_all(&buffer[..received]);
                }
            }
            guard.filter(&buffer[..received], received == 0, &mut display);
            let n = display.len();
            if n > 0 {
                let buffer = &display;
                let mut seq = tt.seq.lock().unwrap();
                {
                    let mut parser = tt.screen.lock().unwrap();
                    let mut observe = |byte: u8, screen: &vt100::Screen| {
                        query.push(byte);
                        if query.len() > 16 {
                            query.remove(0);
                        }
                        if query.ends_with(b"\x1b[6n") {
                            let (row, col) = screen.cursor_position();
                            let _ = tt.input.lock().unwrap().write_bytes(
                                format!("\x1b[{};{}R", row + 1, col + 1).as_bytes(),
                            );
                            query.clear();
                        } else if query.ends_with(b"\x1b[c") || query.ends_with(b"\x1b[0c") {
                            let _ = tt.input.lock().unwrap().write_bytes(b"\x1b[?1;2c");
                            query.clear();
                        } else if query.ends_with(b"\x1b[>c") {
                            let _ = tt.input.lock().unwrap().write_bytes(b"\x1b[>0;1;0c");
                            query.clear();
                        }
                    };
                    if session_id.is_some() {
                        tt.display_history.lock().unwrap().process(&mut parser, buffer, observe);
                    } else {
                        for &byte in buffer {
                            parser.process(&[byte]);
                            observe(byte, parser.screen());
                        }
                    }
                    // A fast turn can redraw straight from the verified draft to the empty composer.
                    let mut input = tt.input.lock().unwrap();
                    let submitted = tt.submitted.load(Ordering::Relaxed);
                    if tt.provider == "codex" && !input.thread_uncertain {
                        tt.codex_status
                            .lock()
                            .unwrap()
                            .observe(&buffer[..n], submitted);
                    }
                    if tt.provider == "codex"
                        && submitted > tt.unbound_finished.load(Ordering::Relaxed)
                        && !input.thread_uncertain
                        && tt.chat_thread.lock().unwrap().is_none()
                        && completion.observe(submitted, &buffer[..n], parser.screen())
                    {
                        tt.unbound_finished.store(submitted, Ordering::Relaxed);
                    }
                    input.chat_pending = false;
                    input.reconcile_ordinary_draft(parser.screen(),&tt.provider);
                    if let Some(sid) = &session_id {
                        if cfg!(windows) && tt.provider == "claude" && !input.chat_pasting
                            && last_redraw.is_none_or(|(rev, at)| rev != input.revision && at.elapsed() >= Duration::from_secs(3))
                            && damaged_editor(parser.screen())
                        {
                            last_redraw = Some((input.revision, Instant::now()));
                            schedule_editor_redraw(&tt, &core, sid, *seq + n as u64, input.revision, parser.screen().size());
                        }
                    }
                    if let Some(previous) = &input.pending_command_navigation {
                        if terminal_prompt(parser.screen(), &tt.provider).is_some_and(|p|
                            (p.command.is_some() || p.menu.is_some()) && prompt_keyboard_key(&p) != *previous)
                            || provider_prompt_ready(parser.screen(), &tt.provider)
                        {
                            input.pending_command_navigation = None;
                        }
                    }
                    if let Some(answered) = &input.answered_prompt {
                        let different_menu = !input.chat_pasting
                            && terminal_prompt(parser.screen(), &tt.provider).is_some_and(
                                |prompt| (prompt.menu.is_some() || prompt.command.is_some()) && !answered.matches(&prompt),
                            );
                        if different_menu
                            || provider_prompt_ready(parser.screen(), &tt.provider)
                        {
                            input.answered_prompt = None;
                        }
                    }
                }
                *seq += n as u64;
                {
                    let mut h = tt.history.lock().unwrap();
                    h.extend_from_slice(&buffer[..n]);
                    if h.len() > MAX_TERMINAL_REPLAY {
                        let drain = h.len() - MAX_TERMINAL_REPLAY * 3 / 4;
                        h.drain(..drain);
                    }
                }
                if let Some(sid) = &session_id {
                    if let Some(mut packet) = tt.display_packet(*seq) {
                        packet["id"] = json!(sid);
                        core.emit("terminal",packet);
                    }
                }
            }
            if received == 0 { break; }
        }
    })
}

pub struct LoginTerminal {
    provider: String,
    account_id: String,
    pub terminal: Arc<LiveTerminal>,
}

impl LoginTerminal {
    pub(crate) fn running(&self) -> bool { !self.terminal.exited.load(Ordering::SeqCst) }
    pub(crate) fn uses_account(&self, provider: &str, account_id: &str) -> bool {
        self.provider == provider
            && self.account_id == account_id
            && !self.terminal.exited.load(Ordering::SeqCst)
    }
}

pub fn login(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    // Resolve outside application/login locks, so a slow PAC lookup cannot
    // block unrelated projects or prevent closing a running login window.
    let network = if action == "start" {
        let provider=string(args,"provider")?;
        let profile=crate::accounts::Profile::get(core,provider,&args["accountId"])?;
        crate::provider_network::prepare(provider,&profile)?
    } else {crate::provider_network::Plan::default()};
    let _guard = (action == "start").then(|| core.operations.lock().unwrap());
    let mut current = core.login_terminal.lock().unwrap();
    if action == "start" {
        let provider = string(args, "provider")?;
        if !["codex", "claude", "copilot", "gemini"].contains(&provider) {
            bail!("Sağlayıcı geçersiz")
        }
        if current
            .as_ref()
            .is_some_and(|login| !login.terminal.exited.load(Ordering::SeqCst))
        {
            bail!("Bir hesap girişi zaten açık")
        }
        let mut arguments = login_arguments(provider);
        let profile = crate::accounts::Profile::get(core, provider, &args["accountId"])?;
        if let Some(directory) = &profile.directory {
            let db = core.db.lock().unwrap();
            let terms = core.terms.lock().unwrap();
            let running = db["sessions"].as_array().into_iter().flatten().any(|s| {
                s["provider"] == provider
                    && s["accountId"] == profile.id
                    && s["id"]
                        .as_str()
                        .and_then(|id| terms.get(id))
                        .is_some_and(|t| !t.exited.load(Ordering::SeqCst))
            });
            if running {
                bail!("Yeniden giriş yapmadan önce bu hesaba bağlı oturumları durdur.");
            }
            fs::create_dir_all(directory)?;
        }
        let fixture = std::env::var_os("WORKFLOW_TEST_PROVIDER")
            .filter(|_| std::env::var("WORKFLOW_TEST_MODE").ok().as_deref() == Some("1"));
        let exe = if let Some(fixture) = fixture {
            arguments = vec!["--login-fixture".into(), provider.into()];
            PathBuf::from(fixture)
        } else {
            crate::usage::executable(core, provider)
                .context("Sağlayıcının CLI kurulumu bulunamadı")?
        };
        let mut cmd = command(&exe, &arguments);
        profile.apply_pty(&mut cmd);
        network.apply_pty(&mut cmd);
        if provider == "gemini" {
            crate::mcp::gemini_profile(core, &mut cmd, None)?;
            let login = crate::core::safe_path(&core.directory,"login/gemini")?;
            fs::create_dir_all(&login)?;
            cmd.cwd(crate::core::external_path(&login));
        } else { cmd.cwd(&core.directory); }
        cmd.env("TERM", "xterm-256color");
        let (terminal, mut child, reader) = spawn_terminal(cmd, id(), provider, (INITIAL_ROWS, INITIAL_COLS))?;
        crate::diagnostics::provider_event(provider,terminal.pid,None,false);
        let output = read_terminal(core.clone(), terminal.clone(), reader, None);
        let finished = terminal.clone();
        std::thread::spawn(move || {
            let status=child.wait().map(|s|s.exit_code()).unwrap_or(1);
            crate::diagnostics::provider_event(&finished.provider,finished.pid,Some(status),false);
            #[cfg(windows)]
            finished.job.lock().unwrap().take();
            #[cfg(target_os = "macos")]
            finished.group.lock().unwrap().take();
            // Closing the master lets the reader drain the final output and exit.
            let master = finished.master.lock().unwrap().take();
            drop(master);
            let _ = output.join();
            finished.exited.store(true, Ordering::SeqCst);
        });
        let run = json!({"runId":terminal.run_id});
        *current = Some(LoginTerminal {
            provider: provider.into(),
            account_id: profile.id,
            terminal,
        });
        return Ok(run);
    }

    let run_id = string(args, "runId")?;
    let Some(terminal) = current
        .as_ref()
        .map(|login| &login.terminal)
        .filter(|t| t.run_id == run_id)
    else {
        if action == "close" {
            return Ok(json!(true));
        }
        bail!("Hesap girişi kapalı")
    };
    match action {
        "poll" => Ok(terminal.login_snapshot(args["since"].as_u64().unwrap_or(0))),
        "write" => {
            terminal.write(string(args, "data")?.as_bytes())?;
            Ok(json!(true))
        }
        "resize" => resize_terminal(terminal, args),
        "close" => {
            terminal.stop();
            *current = None;
            Ok(json!(true))
        }
        _ => bail!("Geçersiz hesap girişi işlemi"),
    }
}

pub fn get(core: &Core, args: &Value) -> Result<Arc<LiveTerminal>> {
    let s = string(args, "id")?;
    let t = core
        .terms
        .lock()
        .unwrap()
        .get(s)
        .cloned()
        .context("Terminal çalışmıyor")?;
    if args["runId"].as_str().is_some_and(|v| v != t.run_id) {
        bail!("Oturum çalıştırması değişti")
    };
    Ok(t)
}
// vt100 0.16.2 truncates a row without clearing a wide glyph's first
// cell. The next overwrite then indexes a missing continuation and panics
// while the PTY reader owns both the screen and the stream lock.
fn resize_screen(screen: &mut vt100::Screen, rows: u16, cols: u16) {
    let (height, width) = screen.size();
    if cols < width {
        // Use a scratch decoder, never the PTY stream. Its UTF-8/CSI decoder
        // may be midway through a sequence. DEC 47 switches grids without
        // clearing them or overwriting the provider's saved cursor (1049).
        let mut local = vt100::Parser::new(1, 1, 0);
        std::mem::swap(screen, local.screen_mut());
        for _ in 0..2 {
            let (y, x) = local.screen().cursor_position();
            let mut touched = false;
            for row in 0..height.min(rows) {
                if local.screen().cell(row, cols - 1).is_some_and(|c| c.is_wide()) {
                    // Absolute row/column addressing also works with a scroll region.
                    local.process(format!("\x1b[{}d\x1b[{cols}G\x1b[X", row + 1).as_bytes());
                    touched = true;
                }
            }
            if touched {
                local.process(format!("\x1b[{}d\x1b[{}G", y + 1, x + 1).as_bytes());
            }
            local.process(if local.screen().alternate_screen() { b"\x1b[?47l" } else { b"\x1b[?47h" });
        }
        std::mem::swap(screen, local.screen_mut());
    }
    screen.set_size(rows, cols);
}

fn terminal_size(args: &Value) -> (u16, u16) {
    let rows = args["rows"].as_u64().unwrap_or(INITIAL_ROWS.into()).clamp(5, 300);
    let cols = args["cols"].as_u64().unwrap_or(INITIAL_COLS.into()).clamp(20, 500);
    (rows as u16, cols as u16)
}

fn resize_terminal(t: &LiveTerminal, args: &Value) -> Result<Value> {
    let seq = t.seq.lock().unwrap();
    apply_resize(t, &seq, terminal_size(args))?;
    t.viewport_revision.fetch_add(1, Ordering::Relaxed);
    Ok(json!(true))
}

fn apply_resize(t: &LiveTerminal, seq: &std::sync::MutexGuard<'_, u64>, (rows, cols): (u16,u16)) -> Result<()> {
    if t.screen.lock().unwrap().screen().size() == (rows,cols) { return Ok(()); }
    t.master
        .lock()
        .unwrap()
        .as_ref()
        .context("Terminal kapalı")?
        .resize(PtySize {
            cols,
            rows,
            pixel_width: 0,
            pixel_height: 0,
        })?;
    resize_screen(t.screen.lock().unwrap().screen_mut(), rows, cols);
    t.remember_geometry(**seq, rows, cols);
    t.display.lock().unwrap().dirty = true;
    Ok(())
}

const CODEX_EMPTY_PROMPT: &str = "Ask Codex to do anything";

fn codex_composer_text(screen: &vt100::Screen) -> Option<String> {
    screen
        .rows(0, screen.size().1)
        .nth(screen.cursor_position().0 as usize)
        .and_then(|line| {
            line.trim_start()
                .strip_prefix(['›', '❯', '>'])
                .map(|input| input.trim().to_owned())
        })
}

fn empty_codex_prompt(screen: &vt100::Screen) -> bool {
    // Confirm the empty composer at the cursor, not a prompt quoted in scrollback.
    screen.bracketed_paste()
        && screen.cursor_position().1 <= 6
        && codex_composer_text(screen).as_deref() == Some(CODEX_EMPTY_PROMPT)
}

fn codex_prompt_ready(screen: &vt100::Screen) -> bool {
    empty_codex_prompt(screen) && codex_composer_unblocked(screen)
}

fn menu_block(screen:&vt100::Screen,rows:&[String],at:usize)->Option<(usize,usize)> {
    let part=|row:usize|menu_line(&rows[row]).is_some() || (!rows[row].trim().is_empty()
        && (rows[row].starts_with("  ") || (row>0 && screen.row_wrapped((row-1) as u16))));
    if at>=rows.len() || !part(at) {return None;}
    let mut first=at;
    while first>0 && part(first-1) {first-=1;}
    let mut end=at+1;
    while end<rows.len() && part(end) {end+=1;}
    Some((first,end))
}

fn codex_editable_composer(screen: &vt100::Screen) -> bool {
    if !screen.bracketed_paste() || !codex_composer_unblocked(screen) {return false;}
    let rows=screen.rows(0,screen.size().1).collect::<Vec<_>>();
    let mut first=usize::from(screen.cursor_position().0);
    // Codex indents hard line breaks; soft wraps are recorded by the VT parser.
    // Follow only those continuations back to the editable prompt at the caret.
    while first>0 && (screen.row_wrapped((first-1) as u16)
        || (!rows[first].trim_start().starts_with(['›','❯','>']) && rows[first].starts_with("  "))) {
        first-=1;
    }
    let Some(draft)=rows[first].trim_start().strip_prefix(['›','❯','>']) else {return false;};
    if menu_line(draft.trim()).is_some() {
        // An incomplete approval can have both choices before its footer arrives.
        let (start,end)=menu_block(screen,&rows,first).unwrap_or((first,first+1));
        let choices=rows[start..end].iter().filter_map(|row|menu_line(row).map(|(_,text,_)|text.to_ascii_lowercase())).collect::<Vec<_>>();
        if choices.iter().any(|text|text.starts_with("yes")||text.starts_with("allow"))
            && choices.iter().any(|text|text.starts_with("no")||text.starts_with("deny")) {return false;}
    }
    true
}

// Status observes the same current-screen prompts as Chat, without reading
// transcripts or granting permission to send input.
fn terminal_activity(screen: &vt100::Screen, provider: &str) -> (Option<&'static str>, bool, bool) {
    let prompt = terminal_prompt(screen, provider)
        .or_else(|| wrapped_question_preview(screen, provider));
    let ready = prompt.is_none() && native_prompt_ready(screen, provider);
    let review = prompt.as_ref().and_then(|p| p.command.as_ref()).is_some_and(|c| c.review_required);
    (prompt.map(|prompt| prompt.kind), ready, review)
}

fn provider_prompt_ready(screen: &vt100::Screen, provider: &str) -> bool {
    native_prompt_ready(screen, provider) && terminal_prompt(screen, provider).is_none()
}

// Permission menus are not ordinary messages, even when a new CLI version or
// locale uses an overlay that our question parser does not yet recognize.
// Require a positive editable composer and actual draft text, never merely
// "not an empty composer". Wrapped Codex drafts still count as new requests.
fn terminal_submits_message(screen: &vt100::Screen, provider: &str, data: &[u8], entered_in_composer: bool, pending_chars: usize) -> bool {
    if data.contains(&0x1b) || !data.iter().any(|byte| matches!(byte,b'\r'|b'\n'))
        || terminal_prompt(screen,provider).is_some()
        || wrapped_question_preview(screen,provider).is_some()
    { return false; }
    if !entered_in_composer { return false; }
    if native_prompt_ready(screen,provider) {
        return pending_chars > 0;
    }
    terminal_composer_draft(screen,provider).is_some_and(|draft| {
        let text = draft.trim();
        !text.is_empty() && text != CODEX_EMPTY_PROMPT
    })
}

// Gemini draws a hollow editor between block borders. The cursor must still
// belong to that editor. Its placeholder also appears during generation.
fn gemini_draft(screen: &vt100::Screen) -> Option<String> {
    gemini_composer_frame(screen).map(|(draft, _)| draft)
}

fn gemini_composer_frame(screen: &vt100::Screen) -> Option<(String, usize)> {
    if !screen.bracketed_paste() { return None; }
    let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    let (row, col) = screen.cursor_position();
    let (height, width) = screen.size();
    // After resume ConPTY can park the hardware cursor in the bottom
    // right cell. Gemini then draws a single inverse cell as its caret.
    // Only accept it inside the bottom editor frame, never in scrollback.
    let (cursor, col) = if row + 1 == height && col + 1 == width {
        let bottom = rows.iter().rposition(|line| {
            let line = line.trim_start();
            line.starts_with("▀▀▀▀▀") || line.starts_with("─────")
        })?;
        let top = rows[..bottom].iter().rposition(|line| {
            let line = line.trim_start();
            line.starts_with("▄▄▄▄▄") || line.starts_with("─────")
        })?;
        let mut caret = None;
        for y in top + 1..bottom {
            for x in 0..width {
                if screen.cell(y as u16, x).is_some_and(|cell| cell.inverse())
                    && caret.replace((y, x)).is_some()
                { return None; }
            }
        }
        caret?
    } else {
        (usize::from(row), col)
    };
    // ConPTY also represents the high-contrast block frame as horizontal rules.
    let start = (0..cursor).rev().find(|&i| {
        let line = rows[i].trim_start();
        line.starts_with("▄▄▄▄▄") || line.starts_with("─────")
    })? + 1;
    let bottom = if rows[start-1].trim_start().starts_with("▄▄▄▄▄") { "▀▀▀▀▀" } else { "─────" };
    let end = (cursor+1..rows.len()).find(|&i| rows[i].trim_start().starts_with(bottom))?;
    let footer = rows[end+1..].join(" ").to_ascii_lowercase();
    let activity = rows[start.saturating_sub(5)..start].join(" ").to_ascii_lowercase();
    if !(footer.contains("/model") || footer.contains("sandbox") && footer.contains("/directory"))
        || question_overlay(&footer) || ["esc to cancel","esc to interrupt","waiting for","enter to confirm"]
            .iter().any(|s| activity.contains(s) || footer.contains(s)) { return None; }
    let first = rows[start].trim_start().strip_prefix('>')?;
    let mut text = first.trim().to_owned();
    for row in &rows[start+1..end] { text.push('\n'); text.push_str(row.trim()); }
    if col <= 4 && start == cursor && end == start+1
        && text == "Type your message or @path/to/file" { text.clear(); }
    Some((text, end))
}

fn submitted_draft(screen: &vt100::Screen, provider: &str) -> Option<String> {
    match provider {
        "codex" => codex_composer_text(screen),
        "gemini" => gemini_draft(screen),
        _ => provider_composer(screen).map(|(text, _)| text.trim().to_owned()),
    }
}

const CLAUDE_COMPOSER_TAGS: &[&str] =
    &["for shortcuts", "/effort", "mode on", "accept edits on", "shift+tab to cycle"];

// In a narrow Copilot terminal the approval mode disappears. Only accept the
// compact two-column status on the Current tab, below the framed input. Never
// infer the active permissions mode from this abbreviated footer.
fn copilot_compact_footer(screen: &vt100::Screen, end: usize) -> bool {
    let mut rows = screen.rows(0, screen.size().1);
    let Some(header) = rows.next() else { return false; };
    if !header.split_whitespace().take(2).eq(["[Current]", "Sessions"]) { return false; }
    let mut tail = rows.skip(end).filter(|line| !line.trim().is_empty());
    let Some(status) = tail.next() else { return false; };
    let Some(model) = status.trim().strip_prefix("Interactive  ") else { return false; };
    let model = model.trim();
    tail.next().is_none() && !model.is_empty() && model.chars().all(|ch|
        ch.is_ascii_alphanumeric() || "-_./:+[]…".contains(ch))
}

fn terminal_composer_draft(screen: &vt100::Screen, provider: &str) -> Option<String> {
    if provider == "gemini" { return gemini_draft(screen); }
    if provider == "codex" {
        if !screen.bracketed_paste() || !codex_composer_unblocked(screen) { return None; }
        let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
        let mut first = screen.cursor_position().0 as usize;
        let mut last = first;
        while first > 0 && screen.row_wrapped((first-1) as u16) { first -= 1; }
        while last+1 < rows.len() && screen.row_wrapped(last as u16) { last += 1; }
        rows[first..=last].join("").trim_start().strip_prefix(['›','❯','>']).map(str::to_owned)
    } else {
        let (draft, footer, end) = provider_composer_frame(screen)?;
        let recognized = match provider {
            "claude" => CLAUDE_COMPOSER_TAGS.iter().any(|tag| footer.contains(tag)),
            "copilot" => footer.contains("manual approval") || footer.contains("assisted approval")
                || copilot_compact_footer(screen, end),
            _ => false,
        };
        recognized.then_some(draft)
    }
}

fn native_prompt_ready(screen: &vt100::Screen, provider: &str) -> bool {
    if provider == "gemini" { return gemini_draft(screen).is_some_and(|d| d.is_empty()); }
    if provider == "codex" {
        return codex_prompt_ready(screen);
    }
    terminal_composer_draft(screen, provider).is_some_and(|draft| draft.trim().is_empty())
}

fn screen_text(screen: &vt100::Screen, start: usize) -> String {
    let mut text = String::new();
    for (index, row) in screen.rows(0, screen.size().1).enumerate().skip(start) {
        text.push_str(&row);
        if !screen.row_wrapped(index as u16) {
            text.push('\n');
        }
    }
    text
}

fn question_overlay(text: &str) -> bool {
    (text.contains("↑/↓ navigate") && text.contains("enter select")) ||
    ["enter to select", "enter to submit", "to submit answer", "to submit all", "to navigate questions",
        "tab/arrow keys to navigate", "tab/arrow keys to switch"]
        .iter().any(|hint| text.contains(hint))
}

fn dim_composer_hint(screen: &vt100::Screen, start: usize, end: usize, left: u16, width: u16, text: &str) -> bool {
    // A plain or merely gray draft is never inferred to be empty. Only a known
    // suggested-input prefix with every rendered text cell explicitly dim counts.
    // Readiness still requires a framed composer, a provider footer and no overlay.
    if !text.starts_with("Try ") || text.len() > 512 { return false; }
    let mut count = 0;
    for row in start..end {
        for col in left..left.saturating_add(width).min(screen.size().1) {
            let Some(cell) = screen.cell(row as u16, col) else {continue;};
            let contents = cell.contents();
            if contents.trim().is_empty() || (row == start && contents == "❯") {continue;}
            if !cell.dim() {return false;}
            count += 1;
        }
    }
    count > 4
}

// A ConPTY repaint may straddle a resize and leave the prompt between
// fragments of a wider divider, or draw two copies of the same mode footer.
// Inspect only the last composer, never arbitrary matching words in history.
fn torn_claude_frame(lines: &[String], width: usize) -> bool {
    if width < 20 { return false; }
    let Some(end) = lines.iter().rposition(|l| !l.trim().is_empty()) else { return false; };
    let tail = &lines[end.saturating_sub(11)..=end];
    let Some(prompt) = tail.iter().rposition(|line| line.trim_start().starts_with('❯')) else { return false; };
    let Some(bottom) = (prompt+1..tail.len()).find(|&i| tail[i].trim().starts_with("────────")) else { return false; };
    let footer = &tail[bottom+1..];
    let mode = |line: &str| line.contains("shift+tab to cycle") || line.contains("mode on")
        || line.contains("accept edits on") || line.contains("for shortcuts") || line.contains("/effort");
    if !footer.iter().any(|s| mode(s)) { return false; }
    let rule = |s: &str| !s.is_empty() && s.chars().all(|c| c == '─');
    let full = |s: &str| s.ends_with("────────") && s.chars().count() >= width.saturating_sub(3);
    let split = |i: usize| {
        i > 0 && tail.get(i).is_some_and(|s| rule(s.trim()) && s.trim().chars().count() < width / 2)
            && full(tail[i-1].trim())
    };
    if prompt > 0 && split(prompt-1) && split(bottom+1) { return true; }
    let duplicate = footer.windows(2).any(|pair| mode(pair[0].trim())
        && pair[0].trim() == pair[1].trim());
    duplicate && tail[..prompt].iter().any(|s| s.trim_start().starts_with('❯'))
        && (prompt == 0 || !full(tail[prompt-1].trim()))
}

fn damaged_editor(screen: &vt100::Screen) -> bool {
    if !screen.bracketed_paste() || screen.alternate_screen() { return false; }
    // A newly opened terminal may have many blank rows below its prompt.
    // Avoid materializing long output when there is no prompt on this screen.
    if !(0..screen.size().0).any(|row| (0..4).any(|col| {
        screen.cell(row, col).is_some_and(|cell| cell.contents() == "❯")
    })) { return false; }
    let cols = screen.size().1;
    let lines = screen.rows(0, cols).collect::<Vec<_>>();
    torn_claude_frame(&lines, usize::from(cols))
}

// Coalesce partial frames. At most one resize pulse per input revision, and
// only for the same quiet, still-damaged live editor. Never synthesize keys.
fn schedule_editor_redraw(t: &Arc<LiveTerminal>, core: &Arc<Core>, sid: &str, mut seq: u64, mut revision: u64, size: (u16, u16)) {
    let owner = Arc::downgrade(core);
    let sid = sid.to_owned();
    let weak = Arc::downgrade(t);
    let _ = std::thread::Builder::new().name("terminal-redraw".into()).spawn(move || {
        let Some(expanded) = redraw_size(size) else { return; };
        for _ in 0..5 {
            std::thread::sleep(Duration::from_millis(450));
            let Some(t) = weak.upgrade() else { return; };
            let current = t.seq.lock().unwrap();
            if t.exited.load(Ordering::SeqCst) { return; }
            if *current != seq {
                seq = *current;
                revision = t.input.lock().unwrap().revision;
                continue;
            }
            {
                let parser = t.screen.lock().unwrap();
                let screen = parser.screen();
                let input = t.input.lock().unwrap();
                if input.revision != revision || input.chat_pasting || input.chat_pending
                    || input.terminal_slash || input.thread_uncertain
                    || screen.size() != size || !damaged_editor(screen)
                    || terminal_prompt(screen, "claude").is_some()
                    || wrapped_question_preview(screen, "claude").is_some()
                { return; }
            }
            if apply_resize(&t, &current, expanded).is_err() { return; }
            let viewport_revision = t.viewport_revision.load(Ordering::Relaxed);
            drop(current);
            let restore = ChatDraftGeometry { terminal: t.clone(), original: size, expanded, viewport_revision };
            std::thread::sleep(Duration::from_millis(180));
            drop(restore);
            let Some(core) = owner.upgrade() else { return; };
            let latest = t.seq.lock().unwrap();
            if let Some(mut packet) = t.display_packet(*latest) {
                packet["id"] = json!(sid);
                core.emit("terminal", packet);
            }
            break;
        }
    });
}

fn redraw_size((rows, cols): (u16, u16)) -> Option<(u16, u16)> {
    if cols < 500 { Some((rows, cols + 1)) }
    else if rows < 300 { Some((rows + 1, cols)) }
    else { None }
}

fn provider_composer(screen: &vt100::Screen) -> Option<(String, String)> {
    provider_composer_frame(screen).map(|(text,footer,_)|(text,footer))
}

fn provider_composer_frame(screen: &vt100::Screen) -> Option<(String, String, usize)> {
    if !screen.bracketed_paste() {
        return None;
    }
    // These renderers draw a cursor independently from the terminal's hardware cursor.
    // Identify their composer by its framing lines and provider-specific footer.
    let lines = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    if torn_claude_frame(&lines, usize::from(screen.size().1)) { return None; }
    let divider = |line: &str| line.trim_start().starts_with("─────");
    (1..lines.len()).rev().find_map(|start| {
        lines[start].trim_start().strip_prefix('❯')?;
        if !divider(&lines[start - 1]) {
            return None;
        }
        let end = (start + 1..lines.len()).find(|&index| divider(&lines[index]))?;
        let footer = screen_text(screen, end + 1)
            .split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
        if question_overlay(&footer) {
            return None;
        }
        if [
            "esc to cancel",
            "sign in to continue",
            "cancel with esc",
            "enter to confirm",
            "esc to interrupt",
            "ctrl+c to interrupt",
            "ctrl-c to interrupt",
        ]
        .iter()
        .any(|tag| footer.contains(tag))
        {
            return None;
        }
        // Cells beyond the drawn frame can still hold an earlier, wider render.
        let frame_start = lines[start - 1].chars().take_while(|ch| ch.is_whitespace()).count() as u16;
        let frame_width = lines[start - 1].trim_start().chars().take_while(|&ch| ch == '─').count();
        let width = if frame_width >= 20 {
            frame_width as u16
        } else {
            screen.size().1.saturating_sub(frame_start)
        };
        let mut text = screen
            .rows(frame_start, width)
            .skip(start)
            .take(end - start)
            .enumerate()
            .map(|(index, line)| {
                let line = line.trim();
                if index == 0 {
                    line.strip_prefix('❯').unwrap_or(line).trim().to_owned()
                } else {
                    line.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        if dim_composer_hint(screen,start,end,frame_start,width,&text) {text.clear();}
        Some((text, footer, end))
    })
}

fn codex_composer_unblocked(screen: &vt100::Screen) -> bool {
    let cursor_row = screen.cursor_position().0 as usize;
    let footer = screen_text(screen, cursor_row + 1).replace('\n', " ").to_ascii_lowercase();
    if question_overlay(&footer) {
        return false;
    }
    // Codex can render its running indicator immediately above the composer.
    // Match the status line itself so plain history text cannot block input.
    let running_above = screen
        .rows(0, screen.size().1)
        .take(cursor_row)
        .any(|line| {
            let line = line.trim_start();
            let Some(status) = line.strip_prefix("• ") else {
                return false;
            };
            (status.starts_with("Working (") || status.starts_with("Working…"))
                && status.contains("esc to interrupt")
        });
    if running_above {
        return false;
    }
    ![
        "enter to confirm",
        "esc to cancel",
        "cancel with esc",
        "esc to reject",
        "esc to interrupt",
        "ctrl+c to interrupt",
        "ctrl-c to interrupt",
        "working (",
        "working…",
        "do you want to proceed",
        "do you trust",
        "do you want to make this edit",
        "this command requires approval",
        "would you like to run the following",
        "approve for this session",
        "allow for this session",
        "update available",
    ]
    .iter()
    .any(|text| footer.contains(text))
}

fn chat_thread_matches(terminal: &LiveTerminal, session: &Value) -> bool {
    terminal.chat_thread.lock().unwrap().as_deref() == session["conversationId"].as_str()
}

pub(crate) fn usage_binding_matches(core:&Core,session:&Value)->bool {
    let terminal=core.terms.lock().unwrap().get(session["id"].as_str().unwrap_or_default()).cloned();
    let Some(terminal)=terminal else {return true;};
    terminal.exited.load(Ordering::SeqCst) || (session["runId"]==terminal.run_id && session["provider"]==terminal.provider
        && !terminal.input.lock().unwrap().thread_uncertain && chat_thread_matches(&terminal,session))
}

#[derive(serde::Serialize)]
pub(crate) struct TerminalPrompt {
    kind: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    menu: Option<TerminalMenu>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<CopilotCommand>,
    #[serde(skip)]
    first_row: usize,
    #[serde(skip)]
    end_row: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalMenu {
    key: String,
    selected: usize,
    choices: Vec<String>,
    descriptions: Vec<String>,
    question: String,
    custom_choice: Option<usize>,
    #[serde(skip)]
    context: String,
    input_revision: u64,
}

fn question_context(text: &str) -> String {
    text.lines()
        .take_while(|line| {
            !(line.trim_start().starts_with('›') && menu_line(line).is_none())
                && !question_footer(line)
        })
        .filter(|line| {
            !line.trim().is_empty() && !line.trim().chars().all(|ch| "─│╭╮╰╯".contains(ch))
        })
        .map(|line| {
            if let Some((number, label, _)) = menu_line(line) {
                format!("{number}. {label}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn question_counter(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("question ") else {
        return false;
    };
    let Some((index, rest)) = rest.split_once('/') else {
        return false;
    };
    let total = rest.split_whitespace().next().unwrap_or("");
    !index.is_empty()
        && index.bytes().all(|b| b.is_ascii_digit())
        && !total.is_empty()
        && total.bytes().all(|b| b.is_ascii_digit())
        && (rest == total || rest[total.len()..].trim().starts_with('('))
}

fn question_footer(line: &str) -> bool {
    let line = line
        .trim_start_matches(|ch: char| ch.is_whitespace() || ch == '│')
        .to_ascii_lowercase();
    [
        "enter to ",
        "press enter to ",
        "tab to ",
        "tab/arrow keys to ",
        "tab or esc to ",
        "esc to ",
        "escape to ",
        "↑/↓ to navigate",
        "↑↓ to navigate",
        "use ↑",
    ]
    .iter()
    .any(|prefix| line.starts_with(prefix))
}

fn custom_prompt_context(text: &str, custom: Option<usize>) -> String {
    if let Some(custom) = custom {
        return inline_question_context(text, custom).0;
    }
    let rows = text.lines().collect::<Vec<_>>();
    let frames = rows
        .iter()
        .enumerate()
        .filter(|(_, line)| frame_line(line))
        .map(|(row, _)| row)
        .collect::<Vec<_>>();
    if frames.len() >= 2 {
        question_context(&rows[..frames[frames.len() - 2]].join("\n"))
    } else {
        question_context(text)
    }
}

fn frame_line(line: &str) -> bool {
    let line = line.trim();
    line.chars().count() >= 5 && line.chars().all(|ch| "─╭╮╰╯".contains(ch))
}

fn inline_question_context(text: &str, custom_choice: usize) -> (String, Option<(String, bool)>) {
    let mut context = Vec::new();
    let mut draft: Option<(String, bool)> = None;
    let mut in_input = false;
    for line in text.lines().take_while(|line| !question_footer(line)) {
        if let Some((number, label, focused)) = menu_line(line) {
            in_input = number == custom_choice;
            if in_input {
                if draft.is_some() {
                    return (String::new(), None);
                }
                draft = Some((label.to_owned(), focused));
                context.push(format!("{number}. <custom>"));
            } else {
                context.push(format!("{number}. {label}"));
            }
        } else if !line.trim().is_empty() && !line.trim().chars().all(|ch| "─│╭╮╰╯".contains(ch))
        {
            if in_input {
                if let Some((draft, _)) = &mut draft {
                    draft.push_str(line.trim());
                }
            } else {
                context.push(line.to_owned());
            }
        }
    }
    (context.join("\n"), draft)
}

fn custom_question_placeholder(provider: &str, label: &str) -> bool {
    match provider {
        "codex" => label == "None of the above",
        "claude" => matches!(label, "Type something." | "Type something"),
        "copilot" => matches!(
            label,
            "Other (type your answer)" | "Other (type to respond)"
        ),
        _ => false,
    }
}

fn menu_line(line: &str) -> Option<(usize, &str, bool)> {
    let line = line.trim_matches(|ch: char| ch.is_whitespace() || ch == '│');
    let mut selected = false;
    let line = if let Some(rest) = line.strip_prefix(['›', '❯', '>', '▸']) {
        selected = true;
        rest.trim_start()
    } else {
        line
    };
    let number = usize::from(*line.as_bytes().first()?).checked_sub(usize::from(b'0'))?;
    if !(1..=9).contains(&number) {
        return None;
    }
    let text = [". ", ") ", " - ", " – ", " — "]
        .iter()
        .find_map(|separator| line[1..].strip_prefix(separator))?
        .trim();
    (!text.is_empty()).then_some((number, text, selected))
}

fn terminal_menu(lines: &[&str], footer: &str, kind: &str, provider: &str) -> Option<TerminalMenu> {
    // Require an identifiable keyboard menu. Leave notes, multi-select, custom
    // submit bindings, and incomplete or ambiguous lists to the native view.
    let enter_hint = |action: &str| {
        let hint = format!("enter to {action}");
        footer.split(['|', '·', '│']).any(|part| {
            let part = part.trim();
            part.strip_prefix("press ")
                .unwrap_or(part)
                .starts_with(&hint)
        })
    };
    let supported = match (kind, provider) {
        ("question", "codex") => {
            footer.contains("tab to add notes")
                && (enter_hint("submit answer") || enter_hint("submit all"))
        }
        ("question", "claude") => {
            footer.contains("tab/arrow keys to navigate") || enter_hint("select")
        }
        ("question", "copilot") => enter_hint("select"),
        ("approval", "claude") => enter_hint("confirm") || enter_hint("select") || footer.contains("esc to cancel"),
        ("approval", "copilot") => enter_hint("confirm") || enter_hint("select") || footer.contains("(esc)") || footer.contains("esc to cancel"),
        ("approval", _) => enter_hint("confirm"),
        _ => false,
    };
    if !supported
        || [
            "space to toggle",
            "select all that apply",
            "select multiple",
            "clear notes",
            "ctrl+enter",
            "⌃enter",
            "shift+enter",
            "alt+enter",
        ]
        .iter()
        .any(|hint| footer.contains(hint))
    {
        return None;
    }
    let mut choices = Vec::new();
    let mut selected = None;
    let mut identity = String::new();
    let mut previous_number = 0;
    let mut options_ended = false;
    for line in lines {
        if let Some((number, text, focused)) = menu_line(line) {
            if number != previous_number + 1 || (focused && selected.replace(number).is_some()) {
                return None;
            }
            previous_number = number;
            if provider == "claude"
                && kind == "question"
                && matches!(
                    text,
                    "Chat about this" | "Skip interview and plan immediately"
                )
            {
                options_ended = true;
            } else if options_ended {
                return None;
            } else {
                choices.push(text.to_owned());
            }
            identity.push_str(&format!("{number}. {text}"));
        } else {
            identity.push_str(line);
        }
        identity.push('\n');
    }
    (choices.len() >= 2).then_some(())?;
    let selected = selected.filter(|number| *number <= choices.len())?;
    let first = lines.iter().position(|line| menu_line(line).is_some())?;
    let mut descriptions = vec![String::new(); choices.len()];
    let mut current = None;
    for line in &lines[first..] {
        if let Some((number, _, _)) = menu_line(line) {
            if number > choices.len() {
                break;
            }
            current = Some(number - 1);
        } else if !line.trim().is_empty() {
            let lower = line.to_ascii_lowercase();
            if question_footer(&lower) {
                break;
            }
            if let Some(index) = current {
                if !descriptions[index].is_empty() {
                    descriptions[index].push(' ');
                }
                descriptions[index].push_str(line.trim());
            }
        }
    }
    let question = lines[..first]
        .iter()
        .filter(|line| {
            let line = line.trim().to_ascii_lowercase();
            !line.is_empty() && !question_counter(&line)
        })
        .copied()
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned();
    if kind == "question" && question.is_empty() {
        return None;
    }
    let custom_choice = if kind == "question" {
        choices
            .iter()
            .position(|label| custom_question_placeholder(provider, label))
            .map(|index| index + 1)
    } else {
        None
    };
    let context = if let Some(custom) = custom_choice.filter(|_| provider != "codex") {
        inline_question_context(&lines.join("\n"), custom).0
    } else {
        question_context(&lines.join("\n"))
    };
    Some(TerminalMenu {
        key: format!("{:x}", Sha256::digest(identity.as_bytes())),
        selected,
        choices,
        descriptions,
        question,
        custom_choice,
        context,
        input_revision: 0,
    })
}

fn mcp_tool_heading(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("allow the ") else { return false; };
    let Some((server, tool)) = rest.split_once(" mcp server to run tool ") else { return false; };
    let Some(tool) = tool.strip_prefix('"').and_then(|text| text.strip_suffix("\"?")) else { return false; };
    !server.trim().is_empty() && !server.contains(['…','\n','\r']) && !server.contains("...")
        && !tool.is_empty() && !tool.contains("...")
        && tool.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_./:-".contains(&byte))
}

// Codex renders MCP tool approval as a one-field elicitation, not its command
// approval modal. Keep this protocol separate: "submit" and "confirm" have
// different meanings, and accepting a multi-field form would be unsafe.
fn codex_mcp_prompt(screen: &vt100::Screen, rows: &[String], start: usize, end: usize) -> Option<TerminalPrompt> {
    let header = (start..end).rev().find(|&row| rows[row].trim_start().to_ascii_lowercase().starts_with("allow the "))?;
    let mut heading = String::new();
    let mut header_end = header;
    let mut complete_heading = false;
    for (row, line) in rows.iter().enumerate().take(end.min(header+4)).skip(header) {
        if row > header && (line.trim().is_empty() || menu_line(line).is_some()) { break; }
        if !heading.is_empty() && !screen.row_wrapped((row-1) as u16) { heading.push(' '); }
        heading.push_str(line.trim());
        header_end = row+1;
        if mcp_tool_heading(&heading) { complete_heading = true; break; }
    }
    if !heading.to_ascii_lowercase().contains("mcp server") { return None; }
    let first = (header_end..end).find(|&row| menu_line(&rows[row]).is_some());
    // The screen may contain a completed dialog above the current composer.
    if let Some(first) = first {
        let cursor = screen.cursor_position().0 as usize;
        if cursor > first && codex_editable_composer(screen)
            && rows[first..cursor].iter().any(|line| line.to_ascii_lowercase().contains("enter to submit"))
        { return None; }
    }
    let field = rows[start..header].iter().rev().find(|line| !line.trim().is_empty());
    let single_field = field.is_some_and(|line| {
        let lower = line.trim().to_ascii_lowercase();
        lower == "field 1/1" || lower.starts_with("field 1/1 (")
    });
    let last_option = (header_end..end).rfind(|&row| menu_line(&rows[row]).is_some());
    let footer_rows = &rows[last_option.map_or(end,|row| row+1)..end];
    let footer = footer_rows.join(" ").to_ascii_lowercase();
    let submit = footer_rows.iter().any(|line| {
        line.to_ascii_lowercase().split(['|','·','│','•']).any(|part| {
            part.trim().strip_prefix("press ").unwrap_or(part.trim()) == "enter to submit"
        })
    });
    let mut choices = Vec::new();
    let mut descriptions = Vec::<String>::new();
    let mut selected = None;
    let mut identity = String::new();
    let mut valid = complete_heading && single_field && submit && footer.contains("esc to cancel");
    let mut ended = false;
    for line in &rows[header..end] {
        if line.contains('…') || line.contains("...") { valid = false; }
        if let Some((number, text, focused)) = menu_line(line) {
            if ended || number != choices.len()+1 || (focused && selected.replace(number).is_some()) { valid = false; }
            let parsed = ["Allow for this session","Always allow","Allow","Cancel"]
                .iter().find_map(|label| text.strip_prefix(label)
                    .filter(|rest| rest.is_empty() || rest.starts_with("  ") || rest.starts_with('\t'))
                    .map(|rest| ((*label).to_owned(), rest.trim().to_owned())));
            if let Some((label,description)) = parsed {
                choices.push(label);
                descriptions.push(description);
            } else { valid = false; }
            identity.push_str(&format!("{number}. {text}\n"));
        } else {
            identity.push_str(line);
            identity.push('\n');
            if !choices.is_empty() {
                if line.to_ascii_lowercase().contains("enter to submit") { ended = true; }
                else if !line.trim().is_empty() && !ended {
                    if let Some(description) = descriptions.last_mut() {
                        if !description.is_empty() { description.push(' '); }
                        description.push_str(line.trim());
                    }
                }
            }
        }
    }
    valid &= choices.first().is_some_and(|label| label=="Allow")
        && choices.last().is_some_and(|label| label=="Cancel")
        && (2..=4).contains(&choices.len())
        && choices.iter().collect::<std::collections::HashSet<_>>().len() == choices.len()
        && selected.is_some_and(|number| number<=choices.len());
    for (label,description) in choices.iter().zip(&descriptions) {
        let expected = match label.as_str() {
            "Allow" => "Run the tool and continue",
            "Allow for this session" => "Run the tool and remember this choice for this session",
            "Always allow" => "Run the tool and remember this choice for future requests",
            "Cancel" => "Cancel this tool call",
            _ => { valid = false; continue; },
        };
        let normalized = description.split_whitespace().collect::<Vec<_>>().join(" ");
        if !normalized.is_empty() && !normalized.trim_end_matches('.').eq_ignore_ascii_case(expected) {
            valid = false;
        }
    }
    let question_end = first.unwrap_or(end);
    let menu = valid.then(|| TerminalMenu {
        key: crate::core::hash(identity.as_bytes()), selected:selected.unwrap_or(1), choices, descriptions,
        question: rows[header..question_end].join("\n").trim().to_owned(), custom_choice:None,
        context: question_context(&rows[header..end].join("\n")), input_revision:0,
    });
    Some(TerminalPrompt {command:None,kind:"approval",text:rows[header..end].join("\n").trim().to_owned(),menu,first_row:header,end_row:end})
}

fn native_approval_heading(line:&str,provider:&str)->bool {
        let line=line.trim_matches(|c:char|c.is_whitespace()||"│╭╮╰╯".contains(c)).to_ascii_lowercase();
        match provider {
            "claude"=>line=="do you want to proceed?" || line=="do you want to make this edit?"
                || (line.starts_with("do you want to make this edit to ") && line.ends_with('?'))
                || (line.starts_with("do you want to create ") && line.ends_with('?'))
                || line=="would you like to run the following command?"
                || line=="permission request" || line=="approval required",
            "copilot"=>line=="approval required" || line=="this command requires approval" || line=="permission request"
                || line=="do you want to proceed?" || line=="would you like to run the following command?"
                || line=="do you want to run this command?"
                || line=="do you want to approve this tool?" || line=="do you want to allow this tool?",
            _=>false,
        }
}

fn native_approval_menu(screen:&vt100::Screen,provider:&str,rows:&[String],start:usize,end:usize)->Option<TerminalMenu> {
    if !matches!(provider,"claude"|"copilot") || !screen.bracketed_paste() {return None;}
    let lines=rows.get(start..end)?.iter().map(String::as_str).collect::<Vec<_>>();
    let heading=|line:&str|native_approval_heading(line,provider);
    let header=lines.iter().rposition(|line|heading(line))?;
    let first=header+1+lines[header+1..].iter().position(|line|menu_line(line).is_some())?;
    let section_title=|line:&str| {
        let line=line.trim_matches(|c:char|c.is_whitespace()||"│╭╮╰╯".contains(c)).to_ascii_lowercase();
        ["bash command","shell command","powershell command","read file","edit file","update file","create file","write file","delete file","mcp tool","tool:"]
            .iter().any(|title|line==*title || line.strip_prefix(title).is_some_and(|tail|tail.starts_with([' ',':'])))
            || line.ends_with("(mcp)")
            || ["bash(","read(","edit(","update(","create(","write(","delete(","webfetch("].iter().any(|prefix|line.starts_with(prefix))
    };
    let section=lines[..header].iter().enumerate()
        .find(|(index,line)|section_title(line)
            && !lines[*index..header].iter().any(|line|menu_line(line).is_some()||question_footer(line)))
        .map(|(index,_)|index);
    let commands=lines[..header].iter().enumerate().filter(|(_,line)|line.trim_start().starts_with("$ ")).map(|(index,_)|index).collect::<Vec<_>>();
    let inline_target=lines[header].trim().to_ascii_lowercase();
    let inline_target=(inline_target.starts_with("do you want to make this edit to ") || inline_target.starts_with("do you want to create "))
        && inline_target.ends_with('?');
    let scope_start=if inline_target {0}
        else if let Some(section)=section {section}
        else if commands.len()==1 && !lines[commands[0]..header].iter().any(|line|menu_line(line).is_some()||question_footer(line)) {commands[0]}
        else {header};
    let scope=&lines[scope_start..];
    if scope.iter().any(|line|line.contains('…')||line.contains("...")) {return None;}
    let section_body=section.is_some_and(|section|lines[section+1..header].iter().any(|line|!heading(line)&&!section_title(line)&&line.chars().any(|c|c.is_alphanumeric())));
    let explicit_target=lines[scope_start..first].iter().any(|line| {
        let line=line.trim_matches(|c:char|c.is_whitespace()||"│╭╮╰╯".contains(c));
        let lower=line.to_ascii_lowercase();
        ["$ ","tool: ","file: ","path: "].iter().any(|prefix|lower.strip_prefix(prefix).is_some_and(|value|!value.trim().is_empty()))
            || ["bash(","read(","edit(","update(","create(","write(","delete(","webfetch("].iter().any(|prefix|lower.starts_with(prefix)&&lower.ends_with(')')&&lower.len()>prefix.len()+1)
    });
    if !inline_target && !section_body && !explicit_target {return None;}
    let last_option=lines[first..].iter().rposition(|line|menu_line(line).is_some())?+first;
    let tail=&lines[last_option..];
    if tail.iter().any(|line| {
        let lower=line.to_ascii_lowercase();
        ["esc to interrupt","ctrl+c to interrupt","ctrl-c to interrupt","working…","working ("].iter().any(|hint|lower.contains(hint))
    }) {return None;}
    let footer_end=tail.iter().position(|line|question_footer(line)||line.to_ascii_lowercase().contains("(esc)"))?;
    if tail[footer_end+1..].iter().any(|line|!line.trim().chars().all(|c|"─│╭╮╰╯ ".contains(c))) {return None;}
    let footer=lines[lines.len().saturating_sub(5)..].join(" | ").to_ascii_lowercase();
    let mut menu=terminal_menu(&lines[first..],&footer,"approval",provider)?;
    menu.question=lines[scope_start..first].join("\n").trim().to_owned();
    menu.key=format!("{:x}",Sha256::digest(format!("{}\n{}",menu.question,menu.key).as_bytes()));
    let decision=|label:&str| {
        let label=label.to_ascii_lowercase();
        ["yes","no","allow","deny","cancel"].iter().any(|prefix|label==*prefix
            || label.strip_prefix(prefix).is_some_and(|tail|tail.starts_with([',',' ','.','('])))
    };
    if !menu.choices.iter().all(|label|decision(label))
        || !menu.choices.iter().any(|label|{let l=label.to_ascii_lowercase();l.starts_with("yes")||l.starts_with("allow")})
        || !menu.choices.iter().any(|label|{let l=label.to_ascii_lowercase();l.starts_with("no")||l.starts_with("deny")||l.starts_with("cancel")})
    {return None;}
    Some(menu)
}

fn approval_heading(line:&str,provider:&str)->bool {
    let line=line.trim_start_matches(|ch:char|ch.is_whitespace()||"│›❯>●•▸".contains(ch)).trim_end().to_ascii_lowercase();
    ["would you like to run","would you like to make","would you like to grant",
        "would you like to send input to","do you want to approve","do you want to proceed",
        "do you want to make this edit","do you trust","this command requires approval",
        "permission request","approval required"].iter().any(|prefix|line.starts_with(prefix))
        || native_approval_heading(&line,provider) || line.ends_with("needs your approval.")
}

fn current_question_scope(screen:&vt100::Screen,rows:&[String],start:usize,end:usize)->Option<(usize,String)> {
    // Anchor to the latest complete menu, not a fixed tail of a long question.
    let one=(start..end).rfind(|&row|(row==0 || !screen.row_wrapped((row-1) as u16))
        && menu_line(&rows[row]).is_some_and(|(number,_,_)|number==1))?;
    let boundary=(start..one).rfind(|&row|question_footer(&rows[row])).map_or(start,|row|row+1);
    let counter=(boundary..one).rfind(|&row|question_counter(&rows[row]));
    let first=counter.unwrap_or(boundary);
    let text=screen_text(screen,first).trim_end().to_owned();
    Some((first,text))
}

fn full_native_question(screen:&vt100::Screen,provider:&str,rows:&[String],start:usize,end:usize)->Option<TerminalPrompt> {
    let (first,text)=current_question_scope(screen,rows,start,end)?;
    let lines=text.lines().collect::<Vec<_>>();
    if lines.iter().any(|line|approval_heading(line,provider)) {return None;}
    // Claude can omit both a question counter and a custom-answer choice.
    // The complete numbered menu and native footer remain mandatory below.
    let mut footer_start=end.saturating_sub(5).max(first);
    while footer_start>first && screen.row_wrapped((footer_start-1) as u16) {footer_start-=1;}
    let footer=screen_text(screen,footer_start).trim_end().lines().map(str::trim).collect::<Vec<_>>().join(" | ").to_ascii_lowercase();
    let menu=terminal_menu(&lines,&footer,"question",provider)?;
    Some(TerminalPrompt {command:None,kind:"question",text,menu:Some(menu),first_row:first,end_row:end})
}

// Copilot draws the queue count outside the dialog and drops it on the last
// request. In compact mode only the highlighted choice is rendered. A paged
// command must be reviewed in the CLI itself, one user gesture per page.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CopilotCommand {
    body: String,
    options: String,
    pageable: bool,
    review_required: bool,
    disabled_keys: Vec<&'static str>,
}

fn copilot_review_complete(status: &str) -> bool {
    // Only the final status *outside* the command box indicates completion.
    // Missing, mixed or half-painted hints must keep confirmation disabled.
    let words = status.split_whitespace().collect::<Vec<_>>();
    matches!(words.as_slice(),
        ["↑", count, "line" | "lines", "above", "·", "pgup", "to", "scroll", "up"]
        if count.parse::<usize>().is_ok_and(|n| n > 0))
}

fn copilot_command_permission(rows: &[String], start: usize, end: usize) -> Option<TerminalPrompt> {
    let visible = rows.get(start..end)?;
    let edge = |line: &str, left: char, right: char| {
        line.trim().strip_prefix(left).and_then(|s| s.strip_suffix(right))
            .is_some_and(|s| !s.is_empty() && s.chars().all(|c| c == '─'))
    };
    if !edge(visible.last()?, '╰', '╯') { return None; }
    let top = visible.iter().rposition(|line| edge(line, '╭', '╮'));
    // A short viewport can scroll the outer top border off the screen. Only
    // recover explicitly paginated frames, never infer a one-click approval.
    let frame_start = top.map_or(0, |i| i + 1);
    let frame = visible[frame_start..visible.len()-1].iter()
        .map(|line| line.trim().strip_prefix('│')?.strip_suffix('│').map(str::trim))
        .collect::<Option<Vec<_>>>()?;
    let heading = frame.iter().rposition(|line| line.eq_ignore_ascii_case("Do you want to run this command?")
        || line.eq_ignore_ascii_case("Do you want to allow this?"))?;
    if frame[heading].eq_ignore_ascii_case("Do you want to allow this?") && top.is_some()
        && !frame[..heading].iter().any(|s| s.eq_ignore_ascii_case("Allow path access"))
    { return None; }
    let footer = frame[heading+1..].iter().position(|line| line.starts_with("↑/↓ "))? + heading + 1;
    let hints = frame[footer..].join(" ").to_ascii_lowercase();
    let keys = hints.split('·').map(str::trim).collect::<Vec<_>>();
    if !matches!(keys.first(), Some(&"↑/↓ to navigate" | &"↑/↓ navigate"))
        || !matches!(keys.as_slice(), [.., "enter to select", "esc to cancel"] | [.., "enter select", "esc cancel"])
    { return None; }
    let items = &frame[heading+1..footer];
    if items.iter().filter(|line| menu_line(line).is_some_and(|(_,_,focus)| focus)).count() != 1 {
        return None;
    }
    let content = &frame[..heading];
    let first = content.iter().position(|line| line.starts_with('│') || edge(line, '╭', '╮'))?;
    // Read review status only outside the command frame, including narrow wrapped hints.
    let last_code = content.iter().rposition(|s| s.starts_with('│') || edge(s, '╰', '╯'))?;
    let status = content[last_code+1..].join(" ").trim().to_ascii_lowercase();
    let pageable = hints.contains("pgup/pgdn") || status.contains("pgdn/space") || status.contains("pgup");
    let review_required = pageable && !copilot_review_complete(&status);
    let (number, label, _) = items.iter().filter_map(|line| menu_line(line)).find(|item| item.2)?;
    // Do not wait for a redraw from a navigation key that cannot move.
    let mut disabled_keys = Vec::new();
    if number == 1 { disabled_keys.push("up"); }
    // Path access can offer a fourth, persistent grant *after* No. Keep
    // navigation available to every visible row, without assuming its scope.
    let next_visible = items.iter().any(|line| menu_line(line).is_some_and(|(n,_,_)| n > number));
    if !next_visible && (label == "No" || label.starts_with("No ") || label.starts_with("No,")
        || label.starts_with("Yes, always allow access to this folder"))
    { disabled_keys.push("down"); }
    if pageable && status.starts_with('↓') { disabled_keys.push("pageUp"); }
    if pageable && !review_required { disabled_keys.push("pageDown"); }
    if review_required { disabled_keys.push("confirm"); }
    if top.is_none() && !pageable { return None; }
    let counter = top.and_then(|t| t.checked_sub(1)).map(|i| visible[i].trim())
        .filter(|s| s.starts_with("Permission request (") && s.ends_with(" remaining)"));
    let offset = top.unwrap_or(0) - usize::from(counter.is_some());
    let mut body = Vec::new();
    body.extend(counter);
    body.extend(content[..first].iter().copied().filter(|s| !s.is_empty() && !s.chars().all(|c| c == '─')));
    for &line in &content[first..] {
        if edge(line, '╭', '╮') || edge(line, '╰', '╯') || line.is_empty() { continue; }
        body.push(line.strip_prefix('│').and_then(|s| s.strip_suffix('│'))
            .map(|s| s.strip_prefix(' ').unwrap_or(s).trim_end()).unwrap_or(line));
    }
    let text = visible[offset..].join("\n");
    let body = body.join("\n");
    let options = items.iter().copied().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
    // Never infer missing choices or attach a one-click decision to a partial
    // command. A scoped key event remains available for the actual live menu.
    let menu = if !pageable && edge(content[first], '╭', '╮')
        && content[first+1..].iter().any(|s| s.starts_with('│') && s.ends_with('│') && !s.trim_matches('│').trim().is_empty())
        && content[first+1..].iter().any(|s| edge(s, '╰', '╯'))
        && !text.contains('…') && !text.contains("...")
    {
        terminal_menu(items, &hints, "approval", "copilot").filter(|menu| {
            menu.choices.first().is_some_and(|s| s == "Yes")
                && menu.choices[1..menu.choices.len()-1].iter().all(|s| s.starts_with("Yes,"))
                && menu.choices.last().is_some_and(|s| s.starts_with("No"))
        }).map(|mut menu| {
            menu.key = crate::core::hash(format!("{}\n{}", visible[offset..frame_start+heading].join("\n"), menu.key).as_bytes());
            menu.question = body.clone();
            menu
        })
    } else { None };
    Some(TerminalPrompt {
        kind: "approval", text, menu, first_row: start + offset, end_row: end,
        command: Some(CopilotCommand { body, options, pageable, review_required, disabled_keys }),
    })
}

fn copilot_path_permission(screen:&vt100::Screen,rows:&[String],start:usize,end:usize)->Option<TerminalPrompt> {
    if !screen.bracketed_paste(){return None;}
    let clean=|line:&str|line.trim_matches(|c:char|c.is_whitespace()||"│┃|╭╮╰╯".contains(c)).to_owned();
    let header=(start..end).rfind(|&i|clean(&rows[i]).eq_ignore_ascii_case("Do you want to allow this?"))?;
    let labels=["Yes","Yes, and remember this path for this session","Yes, allow Copilot to read files in the listed directory for this session","No (Esc)"];
    let mut next=0;
    for line in &rows[header+1..end] {
        let text=clean(line);
        let text=text.trim_start_matches(|c:char|c.is_whitespace()||"○◯◉●❯›>".contains(c));
        if text.is_empty()||text.chars().all(|c|"─━│┃|╭╮╰╯".contains(c)){continue;}
        if text!=*labels.get(next)?{return None;}
        next+=1;
    }
    if next!=labels.len(){return None;}
    let scope_start=(start..header).rev().find(|&i|{
        let text=clean(&rows[i]);
        text.starts_with('/')||text.starts_with("\\\\")||(text.as_bytes().get(1)==Some(&b':')&&text.as_bytes().get(2).is_some_and(|c|matches!(c,b'\\'|b'/')))
    })?;
    let scope=rows[scope_start..end].join("\n");
    if scope.contains('…')||scope.contains("..."){return None;}
    Some(TerminalPrompt{command:None,kind:"approval",text:scope,menu:None,first_row:scope_start,end_row:end})
}

fn terminal_prompt(screen: &vt100::Screen, provider: &str) -> Option<TerminalPrompt> {
    let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    let end = rows.iter().rposition(|line| !line.trim().is_empty())? + 1;
    // A clipped MCP form can leave the caret on an indented option before its
    // footer arrives. Attribute that caret to the form only inside its actual
    // option block; historical MCP wording must not override an ordinary draft.
    if provider == "codex" {
        if let Some(prompt)=codex_mcp_prompt(screen,&rows,0,end) {
            let cursor=usize::from(screen.cursor_position().0);
            let form_cursor=menu_block(screen,&rows,cursor).is_some_and(|(first,last)| {
                let options=rows[first..last].iter().filter_map(|row|menu_line(row)).collect::<Vec<_>>();
                let field=rows[..prompt.first_row].iter().rfind(|row|!row.trim().is_empty())
                    .and_then(|row|row.trim().strip_prefix("Field "))
                    .and_then(|text|text.split_whitespace().next()).and_then(|text|text.split_once('/'))
                    .is_some_and(|(current,total)|current.parse::<usize>().is_ok_and(|n|n>0)
                        && total.parse::<usize>().is_ok_and(|n|n>0));
                let known=!options.is_empty() && options.iter().all(|(_,text,_)| {
                    ["Allow for this session","Always allow","Allow","Cancel"].iter().any(|label|
                        text.strip_prefix(label).is_some_and(|rest|rest.is_empty()||rest.starts_with("  ")||rest.starts_with('\t')))
                });
                first>prompt.first_row && !options.is_empty() && (field||known)
                    && options.windows(2).all(|pair|pair[1].0==pair[0].0+1)
                    && options.iter().any(|(_,_,selected)|*selected)
                    && !rows[prompt.first_row+1..first].iter().any(|row|
                        row.trim_start().starts_with(['›','❯','>']) && menu_line(row).is_none())
            });
            if form_cursor || !codex_editable_composer(screen) {return Some(prompt);}
        }
    }
    let mut display_start = 0;
    // A completed dialog stays historical after a paste too. Readiness requires
    // an empty composer; prompt scoping requires a positively identified editable
    // composer, whether empty or filled. Otherwise pasting reactivates old menus.
    if provider == "codex" && codex_editable_composer(screen) {
        display_start = usize::from(screen.cursor_position().0) + 1;
    } else if provider == "gemini" {
        if let Some((_, frame_end)) = gemini_composer_frame(screen) {
            display_start = frame_end + 1;
        }
    } else if provider != "codex" && terminal_composer_draft(screen, provider).is_some() {
        // Ignore old dialogs above the input while still checking for overlays
        // drawn below an otherwise recognizable native composer.
        if let Some((_,_,frame_end)) = provider_composer_frame(screen) {
            display_start = frame_end + 1;
        }
    }
    if provider == "codex" {
        if let Some(prompt) = codex_mcp_prompt(screen,&rows,display_start,end) { return Some(prompt); }
    }
    if provider=="copilot" {
        if let Some(prompt) = copilot_command_permission(&rows, display_start, end) { return Some(prompt); }
        if let Some(prompt)=copilot_path_permission(screen,&rows,display_start,end){return Some(prompt);}
        // A partially drawn paged dialog must not fall through to generic
        // keyboard controls that lack the command review guard.
        if let Some(lines) = rows.get(display_start..end) {
            if incomplete_command_review(lines.iter().map(String::as_str)) {
                return Some(TerminalPrompt { kind:"approval", text:lines.join("\n"),
                    first_row:display_start, end_row:end, menu:None, command:None });
            }
        }
    }
    if let Some(prompt)=full_native_question(screen,provider,&rows,display_start,end) {return Some(prompt);}
    let visible = rows.get(display_start.max(end.saturating_sub(30))..end)?;
    let cues = visible
        .iter()
        .map(|line| {
            line.trim_start_matches(|ch: char| ch.is_whitespace() || "│›❯>●•▸".contains(ch))
                .trim_end()
                .to_ascii_lowercase()
        })
        .collect::<Vec<_>>();
    let mut footer_start = display_start.max(end.saturating_sub(5));
    while footer_start > display_start && screen.row_wrapped((footer_start-1) as u16) {footer_start-=1;}
    let logical_footer = screen_text(screen,footer_start);
    let menu_footer = logical_footer.trim_end().lines().map(str::trim).collect::<Vec<_>>().join(" | ").to_ascii_lowercase();
    let footer = menu_footer.replace(" | "," ");
    let cancel = ["esc to cancel", "cancel with esc", "esc to reject"]
        .iter()
        .any(|hint| footer.contains(hint));
    let confirm = footer.contains("to confirm") && footer.contains("to cancel");
    let approval_header = cues.iter().rposition(|line| approval_heading(line,provider));
    let decisions = cues
        .iter()
        .filter_map(|line| menu_line(line).map(|(_, text, _)| text))
        .collect::<Vec<_>>();
    let yes_no = decisions
        .iter()
        .any(|line| line.starts_with("yes") || line.starts_with("allow"))
        && decisions
            .iter()
            .any(|line| line.starts_with("no") || line.starts_with("deny"));
    let selected_option = visible.iter().zip(&cues).any(|(line, cue)| {
        line.trim_start().starts_with(['›', '❯', '>', '▸']) && menu_line(cue).is_some()
    });
    let question_header = cues.iter().rposition(|line| question_counter(line));
    let has_question_footer = [
        "to submit answer",
        "to submit all",
        "to navigate questions",
        "tab/arrow keys to navigate",
        "tab/arrow keys to switch",
        "enter to select",
    ]
    .iter()
    .any(|hint| footer.contains(hint));

    let (kind, first) =
        if approval_header.is_some() && (cancel || confirm || (yes_no && selected_option)) {
            ("approval", 0)
        } else if has_question_footer
            && (question_header.is_some()
                || !decisions.is_empty()
                || footer.contains("to submit answer"))
        {
            (
                "question",
                question_header.unwrap_or(visible.len().saturating_sub(18)),
            )
        } else if yes_no && (cancel || confirm) {
            ("approval", 0)
        } else {
            return None;
        };
    let lines = visible[first..].iter().map(String::as_str).collect::<Vec<_>>();
    // Generic approvals may describe their target above the visible question.
    // Only offer action buttons when a recognized heading frames a visible target.
    let can_choose = kind == "question"
        || approval_header.is_some_and(|header| {
            let heading = &cues[header];
            let target = cues[header + 1..]
                .iter()
                .take_while(|line| menu_line(line).is_none());
            provider == "codex"
                && heading == "would you like to run the following command?"
                && target.clone().any(|line| {
                    line.strip_prefix("$ ")
                        .is_some_and(|cmd| !cmd.trim().is_empty())
                })
                && !target.clone().any(|line| line.contains('…'))
        });
    let menu=if kind=="approval" && provider!="codex" {
        native_approval_menu(screen,provider,&rows,display_start,end)
    } else {
        can_choose.then(||terminal_menu(&lines,&menu_footer,kind,provider)).flatten()
    };
    let scope=if kind=="question" {current_question_scope(screen,&rows,display_start,end)} else {None};
    Some(TerminalPrompt {
        command: None,
        kind,
        text: if kind == "approval" {
            rows[display_start..end].join("\n")
        } else {
            scope.as_ref().map(|(_,text)|text.clone()).unwrap_or_else(||lines.join("\n"))
        }
        .trim()
        .to_owned(),
        menu,
        first_row: if kind == "approval" {
            display_start
        } else {
            scope.as_ref().map_or(display_start.max(end.saturating_sub(30)) + first,|(row,_)|*row)
        },
        end_row: end,
    })
}

// A wrapped or unfamiliar question may be visible without being safely actionable.
// Display it read-only; only terminal_prompt's strict parser can offer choices.
fn wrapped_question_preview(screen: &vt100::Screen, provider: &str) -> Option<TerminalPrompt> {
    if native_prompt_ready(screen, provider) {
        return None;
    }
    let text = screen_text(screen, 0);
    if !question_overlay(&text.replace('\n', " ").to_ascii_lowercase()) {
        return None;
    }
    Some(TerminalPrompt {
        command: None,
        kind: "question",
        text: text.trim().to_owned(),
        menu: None,
        first_row: 0,
        end_row: screen.size().0 as usize,
    })
}

#[derive(Default)]
pub(crate) struct ChatTerminalState {
    pub blocked: Option<&'static str>,
    pub ticket: Value,
    pub recovery_ticket: Value,
    pub mismatch: bool,
    pub approval_mode: Option<&'static str>,
    pub prompt: Option<TerminalPrompt>,
    pub control: Option<Value>,
    pub output: Option<String>,
    pub run_id: Option<String>,
}

// A shared PTY screen is authoritative even when its WebView card was never mounted.
// Keep the change token internal; terminal text never leaves this observer.
pub(crate) struct NoticeScreen {
    pub semantic: Option<Signal>,
    pub prompt: Option<(&'static str, String)>,
    pub ready: bool,
    pub submitted: u64,
    pub answered: u64,
    pub finished_submission: u64,
}

#[derive(Default)]
struct CodexCompletion {
    submission: u64,
    matched: usize,
    marker_written: bool,
}

impl CodexCompletion {
    fn observe(&mut self, submitted: u64, packet: &[u8], screen: &vt100::Screen) -> bool {
        if self.submission != submitted {
            *self = Self {
                submission: submitted,
                ..Self::default()
            };
        }
        // Keep only a count when the PTY splits a freshly written footer.
        // A marker already in scrollback cannot complete the next submission.
        const PREFIX: &[u8] = b"Worked for ";
        for &byte in packet {
            if byte == PREFIX[self.matched] {
                self.matched += 1;
            } else {
                self.matched = usize::from(byte == PREFIX[0]);
            }
            if self.matched == PREFIX.len() {
                self.matched = 0;
                self.marker_written = true;
            }
        }
        if !self.marker_written || !codex_prompt_ready(screen) {
            return false;
        }
        let mut finished = false;
        for row in screen
            .rows(0, screen.size().1)
            .take(screen.cursor_position().0 as usize)
        {
            let line = row.trim();
            if line.starts_with(['›', '❯', '>']) || line.contains("Conversation interrupted") {
                finished = false;
            } else if let Some(rest) = line.strip_prefix('─').or_else(|| line.strip_prefix('•'))
            {
                if rest
                    .trim_start_matches(['─', ' '])
                    .strip_prefix("Worked for ")
                    .is_some_and(|duration| duration.starts_with(|c: char| c.is_ascii_digit()))
                {
                    finished = true;
                }
            }
        }
        finished
    }
}

pub(crate) fn notice_screen(terminal: &LiveTerminal, session: &Value) -> Option<NoticeScreen> {
    if terminal.exited.load(Ordering::SeqCst) || !chat_thread_matches(terminal, session) {
        return None;
    }
    let screen = terminal.screen.lock().unwrap();
    let input = terminal.input.lock().unwrap();
    if input.thread_uncertain {
        return None;
    }
    let screen = screen.screen();
    let prompt = terminal_prompt(screen, &terminal.provider);
    let resolved = prompt.as_ref().is_some_and(|prompt| {
        input
            .answered_prompt
            .as_ref()
            .is_some_and(|answer| answer.matches(prompt))
    });
    let ready = prompt.is_none() && native_prompt_ready(screen, &terminal.provider);
    let prompt = prompt.filter(|_| !resolved).map(|prompt| {
        // Some provider menus can only be answered in the terminal. Their mere
        // presence is enough. Never key an alert on text/cursor movement in them.
        let key = prompt.menu.map(|menu| menu.key).unwrap_or_default();
        (prompt.kind, key)
    });
    Some(NoticeScreen {
        semantic: terminal.codex_status.lock().unwrap().last,
        prompt,
        ready: ready || resolved,
        submitted: terminal.submitted.load(Ordering::Relaxed),
        answered: terminal.prompt_answers.load(Ordering::Relaxed),
        finished_submission: terminal.unbound_finished.load(Ordering::Relaxed),
    })
}

fn chat_is_bound(session: &Value) -> bool {
    session["workspaceKind"] != "direct" || !session["conversationId"].is_null()
}

pub(crate) fn chat_state(core: &Core, session: &Value, include_output: bool) -> ChatTerminalState {
    let mut state = ChatTerminalState::default();
    let Ok(terminal) = get(core, &json!({"id":session["id"]})) else {
        return state;
    };
    if terminal.exited.load(Ordering::SeqCst) {
        return state;
    }
    if !chat_thread_matches(&terminal, session) {
        state.mismatch = true;
        return state;
    }
    let screen = terminal.screen.lock().unwrap();
    let input = terminal.input.lock().unwrap();
    if input.thread_uncertain {
        state.mismatch = true;
        return state;
    }
    state.run_id = Some(terminal.run_id.clone());
    state.prompt = terminal_prompt(screen.screen(), &terminal.provider)
        .or_else(|| wrapped_question_preview(screen.screen(), &terminal.provider));
    let raw_prompt_visible = state.prompt.is_some();
    if state.prompt.as_ref().is_some_and(|prompt| input.answered_prompt.as_ref()
        .is_some_and(|answered| answered.matches(prompt))) {
        state.prompt = None;
    }
    if let Some(prompt) = &mut state.prompt {
        if !chat_is_bound(session)
            || input.chat_pasting
        {
            prompt.menu = None;
        } else if let Some(menu) = &mut prompt.menu {
            menu.input_revision = input.revision;
        } else if prompt.command.is_some() {
            let key = prompt_keyboard_key(prompt);
            state.control = Some(json!({"key":key,"inputRevision":input.revision,
                "awaitingRedraw": input.pending_command_navigation.as_ref() == Some(&key)}));
        } else if !unverified_command(prompt, &terminal.provider) && terminal_prompt(screen.screen(),&terminal.provider).is_some() {
            let native=screen.screen();let (rows,cols)=native.size();
            let mut bytes=if native.alternate_screen(){b"\x1b[?1049h".to_vec()}else{b"\x1b[?1049l".to_vec()};
            bytes.extend(native.state_formatted());
            state.control=Some(json!({"key":prompt_keyboard_key(prompt),"inputRevision":input.revision,
                "screen":{"rows":rows,"cols":cols,"data":B64.encode(bytes),"screen":true}}));
        }
    }
    if include_output && state.prompt.is_none() {
        let mut rows = screen
            .screen()
            .rows(0, screen.screen().size().1)
            .collect::<Vec<_>>();
        rows.truncate(
            rows.iter()
                .rposition(|line| !line.trim().is_empty())
                .map_or(0, |row| row + 1),
        );
        state.output = Some(rows.join("\n"));
    }
    state.approval_mode = if terminal.provider == "copilot" {
        provider_composer(screen.screen()).and_then(|(_, footer)| {
            if footer.contains("assisted approval") {
                Some("auto")
            } else if footer.contains("manual approval") {
                Some("manual")
            } else {
                None
            }
        })
    } else {
        None
    };
    if chat_is_bound(session)
        && !input.chat_pasting
        && !input.chat_pending
        && !input.terminal_slash
        && !input.ordinary_draft
        && !raw_prompt_visible
        && native_prompt_ready(screen.screen(), &terminal.provider)
    {
        state.ticket = json!({"runId":terminal.run_id,"inputRevision":input.revision});
    } else if !raw_prompt_visible && chat_is_bound(session)
        && recoverable_composer(&input, screen.screen(), &terminal.provider)
    {
        state.recovery_ticket = json!({"runId":terminal.run_id,"inputRevision":input.revision});
    } else if !raw_prompt_visible {
        state.blocked = Some(if !chat_is_bound(session) {
            "unbound"
        } else if input.chat_pasting || input.chat_pending {
            "pending"
        } else if input.terminal_slash {
            "command"
        } else if input.ordinary_draft {
            "draft"
        } else {
            "composer"
        });
    }
    state
}

fn prompt_keyboard_key(prompt:&TerminalPrompt)->String {
    format!("keyboard:{:x}",Sha256::digest(format!("{}\n{}",prompt.kind,prompt.text).as_bytes()))
}

fn incomplete_command_review<'a>(lines: impl Iterator<Item=&'a str>) -> bool {
    let mut dialog = false;
    let mut paged = false;
    for line in lines {
        let line = line.trim_matches(|c:char| c.is_whitespace() || c == '│');
        dialog |= line.eq_ignore_ascii_case("Do you want to run this command?")
            || line.eq_ignore_ascii_case("Do you want to allow this?")
            || line.contains("enter to select") || line.contains("enter select") || menu_line(line).is_some();
        paged |= line.contains("pgup/pgdn") || line.contains("pgdn/space") || line.contains("pgup to scroll up");
    }
    dialog && paged
}

fn unverified_command(prompt:&TerminalPrompt, provider:&str) -> bool {
    provider == "copilot" && prompt.command.is_none() && incomplete_command_review(prompt.text.lines())
}

pub(crate) fn chat_prompt_key(core:&Core,args:&Value)->Result<Value> {
    let key_press = string(args, "keyPress")?;
    let _guard=core.operations.lock().unwrap();
    let session=core.session(string(args,"id")?)?;
    let _=string(args,"runId")?;
    let terminal=get(core,args)?;
    if !chat_is_bound(&session)||!chat_thread_matches(&terminal,&session){bail!("Soru değişti. Güncel seçeneklerden birini seç.");}
    let screen=terminal.screen.lock().unwrap();let mut input=terminal.input.lock().unwrap();
    let prompt=terminal_prompt(screen.screen(),&terminal.provider).context("Soru değişti. Güncel seçeneklerden birini seç.")?;
    let key=prompt_keyboard_key(&prompt);
    if prompt.menu.is_some()||unverified_command(&prompt,&terminal.provider)||string(args,"key")?!=key||args["inputRevision"].as_u64()!=Some(input.revision)
        ||input.thread_uncertain||input.chat_pasting||input.chat_pending||input.terminal_slash
        ||input.answered_prompt.as_ref().is_some_and(|answered|answered.matches(&prompt))
        ||terminal.exited.load(Ordering::SeqCst)||session["archived"]==true||session["login"]==true {
        bail!("Soru değişti. Güncel seçeneklerden birini seç.");
    }
    let command = prompt.command.as_ref();
    let pageable = command.is_some_and(|c| c.pageable);
    if key_press != "cancel" && input.pending_command_navigation.as_ref() == Some(&key) {
        bail!("Soru değişti. Güncel seçeneklerden birini seç.");
    }
    if key_press != "confirm" && command.is_some_and(|c| c.disabled_keys.contains(&key_press)) {
        bail!("Geçersiz seçim.");
    }
    let data: &[u8] = match key_press {
        "up" => b"\x1b[A",
        "down" => b"\x1b[B",
        "pageUp" if pageable => b"\x1b[5~",
        "pageDown" if pageable => b"\x1b[6~",
        "confirm" if command.is_some_and(|c| c.review_required) => bail!("Onaylamadan önce komutun kalan satırlarını görüntüle."),
        "confirm" => b"\r",
        "cancel" => b"\x1b",
        _ => bail!("Geçersiz seçim."),
    };
    input.write(data)?;
    if command.is_some() && matches!(key_press, "up" | "down" | "pageUp" | "pageDown") {
        input.pending_command_navigation = Some(key.clone());
    }
    if matches!(data,b"\r"|b"\x1b") {
        if command.is_some() {
            input.answered_prompt = Some(AnsweredPrompt { key, question_context: None, custom_choice: None });
        }
        terminal.prompt_answers.fetch_add(1,Ordering::Relaxed);
    }
    Ok(json!(true))
}

pub(crate) fn answer_chat_prompt(core: &Core, args: &Value) -> Result<Value> {
    let id = string(args, "id")?;
    let _ = string(args, "runId")?;
    let key = string(args, "key")?;
    let mut revision = args["inputRevision"]
        .as_u64()
        .context("Seçim güncel değil.")?;
    let mut selected = args["selected"].as_u64().context("Seçim güncel değil.")? as usize;
    let text = args["text"]
        .as_str()
        .map(custom_question_text)
        .transpose()?;
    if text.is_some() && !args["choice"].is_null() {
        bail!("Geçersiz seçim.");
    }
    let choice = if text.is_some() {
        0
    } else {
        args["choice"]
            .as_u64()
            .filter(|n| (1..=9).contains(n))
            .context("Geçersiz seçim.")? as usize
    };
    let mut awaiting = None;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        {
            let _guard = core.operations.lock().unwrap();
            let session = core.session(id)?;
            let terminal = get(core, args)?;
            let screen = terminal.screen.lock().unwrap();
            let mut input = terminal.input.lock().unwrap();
            if input
                .answered_prompt
                .as_ref()
                .is_some_and(|answered| answered.key == key)
                || input.revision != revision
                || input.thread_uncertain
                || input.chat_pasting
                || input.terminal_slash
                || terminal.exited.load(Ordering::SeqCst)
                || session["archived"] == true
                || session["login"] == true
                || !chat_is_bound(&session)
                || !chat_thread_matches(&terminal, &session)
            {
                bail!("Soru değişti. Güncel seçeneklerden birini seç.");
            }
            let prompt = terminal_prompt(screen.screen(), &terminal.provider);
            if prompt.as_ref().is_some_and(|prompt| {
                input
                    .answered_prompt
                    .as_ref()
                    .is_some_and(|answered| answered.matches(prompt))
            }) {
                bail!("Soru değişti. Güncel seçeneklerden birini seç.");
            }
            let menu = prompt.and_then(|prompt| prompt.menu);
            if let Some(menu) = menu {
                let choice = if text.is_some() {
                    menu.custom_choice
                        .context("Bu soru için özel yanıtı Terminalde yaz.")?
                } else {
                    choice
                };
                if awaiting == Some(menu.selected) {
                    selected = menu.selected;
                    awaiting = None;
                }
                if menu.key != key || selected != menu.selected || choice > menu.choices.len() {
                    bail!("Soru değişti. Güncel seçeneklerden birini seç.");
                }
                if awaiting.is_none() {
                    if selected == choice {
                        if let Some(text) = &text {
                            input.chat_pasting = true;
                            let opened = if terminal.provider == "codex" {
                                input.write(b"\t")
                            } else {
                                Ok(())
                            };
                            let revision = input.revision;
                            drop(input);
                            drop(screen);
                            drop(_guard);
                            let result = opened.and_then(|()| {
                                submit_question_text(core, args, text, &menu, revision)
                            });
                            terminal.input.lock().unwrap().chat_pasting = false;
                            return result;
                        }
                        input.answered_prompt = Some(AnsweredPrompt {
                            key: menu.key,
                            question_context: None,
                            custom_choice: None,
                        });
                        input.write(b"\r")?;
                        terminal.prompt_answers.fetch_add(1, Ordering::Relaxed);
                        return Ok(json!(true));
                    }
                    // Move one row at a time and verify the provider highlights
                    // the requested option before sending Enter.
                    let (key, next): (&[u8], usize) = if choice > selected {
                        (b"\x1b[B", selected + 1)
                    } else {
                        (b"\x1b[A", selected - 1)
                    };
                    input.write(key)?;
                    revision = input.revision;
                    awaiting = Some(next);
                }
            } else if awaiting.is_none() {
                bail!("Soru değişti. Güncel seçeneklerden birini seç.");
            }
        }
        if Instant::now() >= deadline {
            bail!("Sağlayıcı seçimi doğrulamadı. Terminali kontrol et.");
        }
        std::thread::sleep(Duration::from_millis(35));
    }
}

fn custom_question_text(text: &str) -> Result<String> {
    let text = text.trim();
    if text.is_empty()
        || text.len() > 8000
        || text.chars().count() > 4000
        || text.chars().any(char::is_control)
    {
        bail!("Özel yanıt boş, çok uzun veya birden fazla satır içeriyor.");
    }
    Ok(text.to_owned())
}

fn question_notes(screen: &vt100::Screen, context: &str) -> Option<String> {
    let prompt = terminal_prompt(screen, "codex")?;
    if prompt.kind != "question" || custom_prompt_context(&prompt.text, None) != context {
        return None;
    }
    let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    let footer = (prompt.first_row..prompt.end_row).rfind(|&row| {
        rows[row]
            .trim()
            .to_ascii_lowercase()
            .starts_with("tab or esc to clear notes")
    })?;
    let bottom = (prompt.first_row..footer).rfind(|&row| frame_line(&rows[row]))?;
    let top = (prompt.first_row..bottom).rfind(|&row| frame_line(&rows[row]))?;
    let row = top + 1;
    let line = rows.get(row)?.trim_start();
    let value = line.strip_prefix("› ")?;
    let column = rows[row].len() - value.len();
    let column = rows[row][..column].chars().count();
    verified_question_field(
        screen,
        row,
        column,
        bottom,
        &["Add notes", "Type your answer (optional)"],
    )
}

fn verified_question_field(
    screen: &vt100::Screen,
    row: usize,
    column: usize,
    end: usize,
    placeholders: &[&str],
) -> Option<String> {
    if !screen.bracketed_paste() || screen.hide_cursor() {
        return None;
    }
    let (cursor_row, cursor_col) = screen.cursor_position();
    let cursor_row = usize::from(cursor_row);
    let cursor_col = usize::from(cursor_col);
    let width = usize::from(screen.size().1);
    if !(row..end).contains(&cursor_row)
        || column > width
        || (cursor_row == row && cursor_col < column)
        || (row..cursor_row).any(|previous| !screen.row_wrapped(previous as u16))
    {
        return None;
    }
    let mut draft = String::new();
    for index in row..=cursor_row {
        let start = if index == row { column } else { 0 };
        let limit = if index == cursor_row {
            cursor_col
        } else {
            width
        };
        for col in start..limit {
            let cell = screen.cell(index as u16, col as u16)?;
            if !cell.is_wide_continuation() {
                if cell.contents().is_empty() {
                    draft.push(' ');
                } else {
                    draft.push_str(cell.contents());
                }
            }
        }
    }
    let tail = screen
        .rows(cursor_col as u16, (width - cursor_col) as u16)
        .nth(cursor_row)?;
    let later_empty = screen
        .rows(0, width as u16)
        .skip(cursor_row + 1)
        .take(end.saturating_sub(cursor_row + 1))
        .all(|line| line.trim().is_empty());
    if !later_empty {
        return None;
    }
    if tail.trim().is_empty() {
        return Some(draft);
    }
    // A placeholder is only empty when the visible native caret is at the
    // beginning and the provider renders the remaining text as a placeholder.
    let placeholder_style = screen
        .cell(row as u16, column as u16)
        .is_some_and(|cell| cell.dim() || cell.fgcolor() == vt100::Color::Idx(8));
    (draft.is_empty() && placeholder_style && placeholders.contains(&tail.trim())).then_some(draft)
}

fn inline_question_input(
    screen: &vt100::Screen,
    provider: &str,
    menu: &TerminalMenu,
) -> Option<String> {
    let custom = menu.custom_choice?;
    let prompt = terminal_prompt(screen, provider)?;
    if prompt.kind != "question" {
        return None;
    }
    let (context, input) = inline_question_context(&prompt.text, custom);
    let (_, focused) = input?;
    if context != menu.context || !focused {
        return None;
    }
    let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    let row = rows
        .iter()
        .enumerate()
        .take(prompt.end_row)
        .skip(prompt.first_row)
        .find_map(|(index, line)| {
            menu_line(line)
                .filter(|(number, _, selected)| *number == custom && *selected)
                .map(|_| index)
        })?;
    let end = rows
        .iter()
        .enumerate()
        .skip(row + 1)
        .find_map(|(index, line)| {
            (menu_line(line).is_some() || question_footer(line)).then_some(index)
        })
        .unwrap_or(prompt.end_row)
        .min(prompt.end_row);
    let line = rows[row].trim_start_matches(|ch: char| ch.is_whitespace() || ch == '│');
    let rest = line.strip_prefix(['›', '❯', '>', '▸'])?.trim_start();
    let rest = &rest[1..];
    let value = [". ", ") ", " - ", " – ", " — "]
        .iter()
        .find_map(|separator| rest.strip_prefix(separator))?;
    let column = rows[row][..rows[row].len() - value.len()].chars().count();
    let placeholder = menu.choices.get(custom - 1)?;
    verified_question_field(screen, row, column, end, &[placeholder])
}

fn submit_question_text(
    core: &Core,
    args: &Value,
    text: &str,
    menu: &TerminalMenu,
    mut revision: u64,
) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut pasted = false;
    loop {
        {
            let _guard = core.operations.lock().unwrap();
            let session = core.session(string(args, "id")?)?;
            let terminal = get(core, args)?;
            let screen = terminal.screen.lock().unwrap();
            let mut input = terminal.input.lock().unwrap();
            if terminal.exited.load(Ordering::SeqCst)
                || input.revision != revision
                || input.thread_uncertain
                || !chat_is_bound(&session)
                || !chat_thread_matches(&terminal, &session)
                || session["archived"] == true
            {
                bail!("Soru değişti. Güncel seçeneklerden birini seç.");
            }
            let draft = if terminal.provider == "codex" {
                question_notes(screen.screen(), &menu.context)
            } else {
                inline_question_input(screen.screen(), &terminal.provider, menu)
            };
            if let Some(draft) = draft {
                let empty = draft.is_empty();
                if !pasted && empty {
                    input.write(format!("\x1b[200~{text}\x1b[201~").as_bytes())?;
                    revision = input.revision;
                    pasted = true;
                } else if pasted && draft == text {
                    input.answered_prompt = Some(AnsweredPrompt {
                        key: string(args, "key")?.to_owned(),
                        question_context: Some(menu.context.clone()),
                        custom_choice: if terminal.provider == "codex" {
                            None
                        } else {
                            menu.custom_choice
                        },
                    });
                    input.write(b"\r")?;
                    terminal.prompt_answers.fetch_add(1, Ordering::Relaxed);
                    return Ok(json!(true));
                } else if !(pasted && (empty || text.starts_with(&draft))) {
                    bail!("Özel yanıt alanı doğrulanamadı. Terminali kontrol et.");
                }
            } else if terminal_prompt(screen.screen(), &terminal.provider).is_some_and(|prompt| {
                let current = if terminal.provider == "codex" {
                    custom_prompt_context(&prompt.text, None)
                } else {
                    inline_question_context(&prompt.text, menu.custom_choice.unwrap_or(0)).0
                };
                current != menu.context
            }) {
                bail!("Soru değişti. Güncel seçeneklerden birini seç.");
            }
        }
        if Instant::now() >= deadline {
            bail!("Özel yanıt alanı doğrulanamadı. Terminali kontrol et.");
        }
        std::thread::sleep(Duration::from_millis(80));
    }
}

fn chat_input(text: &str) -> Result<String> {
    chat_input_for(text, "codex")
}

fn chat_input_for(text: &str, provider: &str) -> Result<String> {
    let text = text.replace("\r\n", "\n");
    if text.trim().is_empty() || text.len() > 32 * 1024 || text.chars().count() > 16_000 {
        bail!("Sohbet mesajı boş veya çok uzun.");
    }
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        bail!("Sohbet mesajında terminal denetim karakterleri var.");
    }
    if text.trim_start().starts_with(['/', '!']) || (provider == "copilot" && text.trim() == "$") {
        bail!("Codex ve kabuk komutlarını Terminal görünümünde çalıştır.");
    }
    // ConPTY decodes these Windows input records as Shift+Enter key down and up.
    // The Codex composer drops pasted CR/LF in this mode.
    #[cfg(windows)]
    const NEWLINE: &str = "\x1b[201~\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_\x1b[200~";
    #[cfg(not(windows))]
    const NEWLINE: &str = "\n";
    let text = text
        .trim_end()
        .replace('\n', if provider == "codex" { NEWLINE } else { "\r" });
    Ok(format!("\x1b[200~{text}\x1b[201~"))
}

fn codex_draft_visible(screen: &vt100::Screen, text: &str, indent: usize) -> bool {
    if !screen.bracketed_paste() || empty_codex_prompt(screen) || !codex_composer_unblocked(screen)
    {
        return false;
    }
    let first_line = text.trim_start().lines().next().unwrap_or_default();
    let excerpt: String = first_line
        .chars()
        .take_while(|&c| c != '\t')
        .take(12)
        .collect();
    let placeholder = format!("[Pasted Content {} chars]", first_line.chars().count());
    let (cursor_row, cursor_col) = screen.cursor_position();
    let mut last_line_start = cursor_row;
    while last_line_start > 0 && screen.row_wrapped(last_line_start - 1) {
        last_line_start -= 1;
    }
    let cursor_text = screen.contents_between(last_line_start, 0, cursor_row, cursor_col);
    let cursor_text = cursor_text.trim_end();
    let last_line = text.trim_end().lines().last().unwrap_or_default();
    let last_placeholder = format!("[Pasted Content {} chars]", last_line.chars().count());
    let suffix: String = last_line
        .chars()
        .rev()
        .take(8)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if !cursor_text.ends_with(&suffix) && !cursor_text.ends_with(&last_placeholder) {
        return false;
    }
    screen
        .rows(0, screen.size().1)
        .take(cursor_row as usize + 1)
        .filter_map(|line| {
            let trimmed = line.trim_start();
            if line.len() - trimmed.len() != indent {
                return None;
            }
            trimmed
                .strip_prefix(['›', '❯', '>'])
                .map(|text| text.trim().to_owned())
        })
        .last()
        .is_some_and(|draft| draft.starts_with(&excerpt) || draft.starts_with(&placeholder))
}

fn claude_paste_can_expand(screen: &vt100::Screen, text: &str) -> bool {
    let text=text.trim_end();
    let lines=text.split('\n').count();
    if text.encode_utf16().count()<=800 && lines<=3 {return false;}
    let Some((draft,footer))=provider_composer(screen) else {return false;};
    if !footer.contains("paste again to expand") {return false;}
    let draft=draft.chars().filter(|ch|!ch.is_whitespace()).collect::<String>();
    let Some(marker)=draft.strip_prefix("[Pastedtext#") else {return false;};
    let Some(marker)=marker.strip_suffix("lines]").or_else(||marker.strip_suffix("line]")) else {return false;};
    let Some((number,count))=marker.split_once('+') else {return false;};
    if number.is_empty() || count.is_empty() || !number.bytes().all(|b|b.is_ascii_digit()) || !count.bytes().all(|b|b.is_ascii_digit()) {return false;}
    number.parse::<u64>().is_ok_and(|id|id>0)
        && count.parse::<usize>().is_ok_and(|count|count==lines || (lines>1 && count==lines-1))
}

pub(crate) fn send_chat(core: &Core, args: &Value) -> Result<Value> {
    send_chat_for(core, args, None)
}

fn draft_digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.trim().as_bytes()).into()
}

fn recoverable_composer(input: &TerminalInput, screen: &vt100::Screen, provider: &str) -> bool {
    let Some(digest) = input.recoverable_draft else { return false };
    input.ordinary_draft && !input.chat_pasting && !input.chat_pending && !input.terminal_slash
        && !input.thread_uncertain && input.verification_draft.is_none()
        && (provider != "codex" || codex_editable_composer(screen))
        && !native_prompt_ready(screen, provider)
        && terminal_composer_draft(screen, provider).is_some_and(|draft| {
            !draft.trim().is_empty() && draft_digest(&draft) == digest
        })
}

// Explicit user action only. Re-read the live editor under the input lock;
// a stale UI ticket is never permission to paste, clear, or send new text.
pub(crate) fn submit_recovered_draft(core: &Core, args: &Value) -> Result<Value> {
    let _guard = core.operations.lock().unwrap();
    let id = string(args, "id")?;
    let text = string(args, "text")?;
    let session = core.session(id)?;
    let _ = string(args, "runId")?;
    let terminal = get(core, args)?;
    let screen = terminal.screen.lock().unwrap();
    let mut input = terminal.input.lock().unwrap();
    if session["login"] == true || session["archived"] == true
        || terminal.exited.load(Ordering::SeqCst)
        || !chat_is_bound(&session) || !chat_thread_matches(&terminal, &session)
        || args["inputRevision"].as_u64() != Some(input.revision)
        || input.recoverable_draft != Some(draft_digest(text))
        || !recoverable_composer(&input, screen.screen(), &terminal.provider)
        || terminal_prompt(screen.screen(), &terminal.provider).is_some()
        || wrapped_question_preview(screen.screen(), &terminal.provider).is_some()
    {
        bail!("Terminal değişti. Göndermeden önce terminaldeki taslağı kontrol et.");
    }
    crate::verification::invalidate(core, id, "newMessage")?;
    submit_verified_draft(&terminal, &mut input)?;
    Ok(json!(true))
}

fn submit_verified_draft(terminal: &LiveTerminal, input: &mut TerminalInput) -> Result<u64> {
    input.write(b"\r")?;
    input.verification_draft = None;
    input.ordinary_draft = false;
    input.ordinary_chars = 0;
    input.ordinary_clear_revision = None;
    terminal.submitted.fetch_add(1, Ordering::Relaxed);
    input.chat_pending = true;
    Ok(input.revision)
}

pub(crate) fn send_verification(core: &Core, args: &Value, operation: &str) -> Result<VerificationDelivery> {
    match send_chat_for(core, args, Some(operation)) {
        Ok(_) => Ok(VerificationDelivery::Submitted),
        Err(error) if error.is::<VerificationDeliveryUnconfirmed>() => Ok(VerificationDelivery::Unconfirmed),
        Err(error) => Err(error),
    }
}

// A run-authenticated getter proves that the provider consumed this request.
// Called with core.operations held; never writes input or starts a provider.
pub(crate) fn acknowledge_verification(core: &Core, sid: &str, run: &str, operation: &str) {
    let terminal=core.terms.lock().unwrap().get(sid).cloned();
    if let Some(terminal)=terminal.filter(|terminal|terminal.run_id==run) {
        let mut input=terminal.input.lock().unwrap();
        if input.verification_draft.as_ref().is_some_and(|draft|draft.operation==operation) {
            if input.verification_draft.as_ref().is_some_and(|draft|draft.revision==input.revision) {
                input.ordinary_draft=false;
                input.ordinary_chars=0;
                input.ordinary_clear_revision=None;
            }
            input.verification_draft=None;
            terminal.submitted.fetch_add(1,Ordering::Relaxed);
        }
    }
}

fn send_chat_for(core: &Core, args: &Value, operation: Option<&str>) -> Result<Value> {
    let text = string(args, "text")?;
    let terminal = get(core, args)?;
    let input = if terminal.provider == "codex" {
        chat_input(text)?
    } else {
        chat_input_for(text, &terminal.provider)?
    };
    submit_chat_input(core, args, text, &input, operation, |_, _| Ok(()))?;
    Ok(json!(true))
}

pub(crate) fn apply_chat_model(
    core: &Core,
    args: &Value,
    model: &str,
    effort: Option<&str>,
) -> Result<()> {
    let mut command = format!("/model {model}");
    if let Some(effort) = effort {
        command.push_str(&format!(" --reasoning={effort}"));
    }
    let confirmation = format!("• Model changed to {model} ");
    let terminal = get(core, args)?;
    let confirmations_before = codex_model_confirmations(
        terminal.screen.lock().unwrap().screen(),
        &confirmation,
        effort,
    );
    submit_chat_input(core, args, &command, &command, None, |terminal, revision| {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            {
                let screen = terminal.screen.lock().unwrap();
                let input = terminal.input.lock().unwrap();
                if terminal.exited.load(Ordering::SeqCst) || input.revision != revision {
                    bail!("Terminal değişti; ajan hazır olunca yeniden seç");
                }
                let screen = screen.screen();
                if empty_codex_prompt(screen)
                    && codex_model_confirmations(screen, &confirmation, effort)
                        > confirmations_before
                {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                bail!("Codex model değişikliğini doğrulamadı. Terminali kontrol et.");
            }
            std::thread::sleep(Duration::from_millis(35));
        }
    })
}

pub(crate) fn apply_copilot_approval(core: &Core, args: &Value, mode: &str) -> Result<()> {
    let (option, label) = if mode == "auto" {
        ("assisted", "assisted approval")
    } else {
        ("default", "manual approval")
    };
    let command = format!("/permissions {option}");
    submit_chat_input(core, args, &command, &command, None, |terminal, revision| {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            {
                let parser = terminal.screen.lock().unwrap();
                let input = terminal.input.lock().unwrap();
                if terminal.exited.load(Ordering::SeqCst) || input.revision != revision {
                    bail!("Terminal değişti; ajan hazır olunca yeniden seç");
                }
                let screen = parser.screen();
                if provider_composer(screen).is_some_and(|(draft, footer)| {
                    draft.trim().is_empty() && footer.contains(label)
                }) {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                bail!("Sağlayıcı onay değişikliğini doğrulamadı.");
            }
            std::thread::sleep(Duration::from_millis(35));
        }
    })
}

fn codex_model_confirmations(screen: &vt100::Screen, prefix: &str, effort: Option<&str>) -> usize {
    let rows = screen.rows(0, screen.size().1).collect::<Vec<_>>();
    let matches = |line: &str| {
        line.trim()
            .strip_prefix(prefix)
            .and_then(|text| text.strip_suffix(" for this session only"))
            .is_some_and(|value| effort.is_none_or(|expected| value == expected))
    };
    rows.iter()
        .enumerate()
        .filter(|(index, line)| {
            matches(line)
                || (line.trim_start().starts_with("• Model changed to ")
                    && rows
                        .get(index + 1)
                        .is_some_and(|next| matches(&format!("{} {}", line.trim(), next.trim()))))
        })
        .count()
}

fn submit_chat_input(
    core: &Core,
    args: &Value,
    text: &str,
    data: &str,
    operation: Option<&str>,
    confirm: impl FnOnce(&LiveTerminal, u64) -> Result<()>,
) -> Result<()> {
    let guard = core.operations.lock().unwrap();
    let id = string(args, "id")?;
    let s = core.session(id)?;
    if s["login"] == true || s["archived"] == true {
        bail!("Sohbet bu oturumda kullanılamıyor.");
    }
    let _ = string(args, "runId")?;
    let terminal = get(core, args)?;
    if !chat_thread_matches(&terminal, &s) || !chat_is_bound(&s) {
        bail!("Bu konuşmayı Terminal görünümünde bağlayıp yeniden başlat.");
    }
    // A stale Chat ticket must not resize a provider that has moved on to
    // another prompt. Revalidate after expansion since the PTY can repaint.
    let can_paste = |screen: &vt100::Screen, input: &TerminalInput| {
        !terminal.exited.load(Ordering::SeqCst)
            && !input.chat_pasting && !input.chat_pending && !input.terminal_slash
            && !input.thread_uncertain && !input.ordinary_draft
            && args["inputRevision"].as_u64() == Some(input.revision)
            && provider_prompt_ready(screen, &terminal.provider)
    };
    let original = terminal.screen.lock().unwrap().screen().size();
    let _geometry = if let Some(expanded) = chat_draft_geometry(original, text)? {
        {
            let screen = terminal.screen.lock().unwrap();
            if !can_paste(screen.screen(), &terminal.input.lock().unwrap()) {
                bail!("Sağlayıcı hazır değil. Terminalde onay veya taslak olup olmadığına bak.");
            }
        }
        Some(ChatDraftGeometry::expand(&terminal, original, expanded)?
            .context("Terminal değişti. Göndermeden önce terminaldeki taslağı kontrol et.")?)
    } else { None };
    let pasted_sequence = *terminal.seq.lock().unwrap();
    let screen = terminal.screen.lock().unwrap();
    let mut input = terminal.input.lock().unwrap();
    if !can_paste(screen.screen(), &input) {
        bail!("Sağlayıcı hazır değil. Terminalde onay veya taslak olup olmadığına bak.");
    }
    if let Some(operation) = operation {
        crate::verification::authorize_delivery(core, id, &terminal.run_id, operation)?;
    } else {
        crate::verification::invalidate(core, id, "newMessage")?;
    }
    let composer_row = screen.screen().cursor_position().0 as usize;
    let indent = screen
        .screen()
        .rows(0, screen.screen().size().1)
        .nth(composer_row)
        .map_or(0, |line| line.len() - line.trim_start().len());
    // Retain ownership even if no echo arrives or a write only partly succeeds.
    // An old empty screen must not authorize a second paste over pending input.
    input.ordinary_draft = true;
    input.ordinary_chars = text.chars().filter(|ch|!ch.is_control()).count();
    input.ordinary_clear_revision = None;
    input.verification_draft=operation.map(|operation|VerificationDraft {operation:operation.to_owned(),revision:input.revision+1});
    // write_all/flush can fail after some bytes reached the provider. Never
    // classify a write attempt as proof that no request was delivered.
    if let Err(error)=input.write(data.as_bytes()) {
        return Err(if operation.is_some() {error.context(VerificationDeliveryUnconfirmed)} else {error});
    }
    input.chat_pasting = true;
    let pasted_revision = input.revision;
    drop(input);
    drop(screen);
    drop(guard);

    let result = submit_chat_draft(core, args, id, text, data, indent, pasted_revision, pasted_sequence, operation)
        .and_then(|revision| confirm(&terminal, revision));
    terminal.input.lock().unwrap().chat_pasting = false;
    result.map_err(|error|if operation.is_some() {error.context(VerificationDeliveryUnconfirmed)} else {error})
}

// A chat draft must be visible to the existing verifier. A small hidden card's
// PTY can crop it even though the provider received every byte. Reserve a bounded
// surface for this send, then restore only geometry still owned by this request.
struct ChatDraftGeometry {
    terminal: Arc<LiveTerminal>,
    original: (u16,u16),
    expanded: (u16,u16),
    viewport_revision: u64,
}
fn chat_draft_geometry(original:(u16,u16),text:&str)->Result<Option<(u16,u16)>> {
    let rows=|columns:u16|text.split('\n').map(|line| {
        // Keep the input width stable unless the full draft would exceed
        // the row limit. Allow for the provider's indent and wrap margin.
        let cells = line.chars().map(|ch| if ch == '\t' { 8 } else {
            unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0)
        }).sum::<usize>();
        cells.div_ceil(usize::from(columns.saturating_sub(6).max(1))).max(1)
    }).sum::<usize>().saturating_add(12);
    let current = rows(original.1);
    if current <= usize::from(original.0) {return Ok(None);}
    let columns = if current > 300 { original.1.max(240) } else { original.1 };
    let needed=rows(columns);
    if needed>300 {bail!("Mesaj sağlayıcı girişinde bütünüyle doğrulanamayacak kadar uzun. Metni kısalt veya dosya olarak ekle.");}
    Ok(Some((needed.saturating_mul(2).max(usize::from(original.0)).min(300) as u16,columns)))
}
impl ChatDraftGeometry {
    fn expand(terminal:&Arc<LiveTerminal>,original:(u16,u16),expanded:(u16,u16))->Result<Option<Self>> {
        let seq = terminal.seq.lock().unwrap();
        if terminal.screen.lock().unwrap().screen().size() != original { return Ok(None); }
        apply_resize(terminal, &seq, expanded)?;
        Ok(Some(Self {terminal:terminal.clone(), original, expanded,
            viewport_revision: terminal.viewport_revision.load(Ordering::Relaxed)}))
    }

    fn redraw(terminal: &Arc<LiveTerminal>, (rows, cols): (u16, u16)) -> Option<Self> {
        // Request a fresh native render, without injecting a key into the editor.
        let expanded = redraw_size((rows, cols))?;
        Self::expand(terminal, (rows, cols), expanded).ok().flatten()
    }
}
impl Drop for ChatDraftGeometry {
    fn drop(&mut self) {
        let t = &self.terminal;
        let seq = t.seq.lock().unwrap();
        if !t.exited.load(Ordering::SeqCst)
            && t.viewport_revision.load(Ordering::Relaxed) == self.viewport_revision
            && t.screen.lock().unwrap().screen().size() == self.expanded
        {
            let _ = apply_resize(t, &seq, self.original);
        }
    }
}

fn submit_chat_draft(
    core: &Core,
    args: &Value,
    id: &str,
    text: &str,
    data: &str,
    indent: usize,
    mut pasted_revision: u64,
    mut pasted_sequence: u64,
    operation: Option<&str>,
) -> Result<u64> {
    // Codex may treat Enter as part of the paste burst until the draft is rendered.
    // Loaded desktop sessions can echo a complete draft later than two seconds.
    // Every provider gets the same bounded render budget, with the same exact
    // text/input ownership checks. Silence never authorizes submission.
    let started = Instant::now();
    let deadline = started + Duration::from_secs(15);
    let simple_message = operation.is_none() && data.starts_with("\x1b[200~")
        && !text.contains(['\r', '\n', '\t']);
    let mut redraw = None;
    let mut redraw_attempted = false;
    let mut expansion_attempted = false;
    std::thread::sleep(Duration::from_millis(150));
    loop {
        {
            let _guard = core.operations.lock().unwrap();
            let current = get(core, args)?;
            // Match read_terminal's seq -> screen -> input lock order.
            let sequence = *current.seq.lock().unwrap();
            let screen = current.screen.lock().unwrap();
            let mut input = current.input.lock().unwrap();
            if operation.is_some() && input.verification_draft.is_none() && input.revision==pasted_revision {
                return Ok(input.revision);
            }
            if current.exited.load(Ordering::SeqCst)
                || input.revision != pasted_revision
                || input.thread_uncertain
                || !chat_thread_matches(&current, &core.session(id)?)
            {
                bail!("Terminal değişti. Göndermeden önce terminaldeki taslağı kontrol et.");
            }
            let prompt = terminal_prompt(screen.screen(), &current.provider).is_some();
            let verified = if prompt {
                false
            } else if redraw.is_some() {
                sequence > pasted_sequence
                    && terminal_composer_draft(screen.screen(), &current.provider)
                        .is_some_and(|draft| draft.trim() == text.trim())
                    && wrapped_question_preview(screen.screen(), &current.provider).is_none()
            } else if current.provider == "gemini" {
                sequence > pasted_sequence && gemini_draft(screen.screen()).is_some_and(|draft|
                    draft.split_whitespace().eq(text.split_whitespace()))
            } else if current.provider == "codex" {
                codex_draft_visible(screen.screen(), text, indent)
            } else {
                provider_composer(screen.screen()).is_some_and(|(draft, _)| {
                    draft
                        .chars()
                        .filter(|c| !c.is_whitespace())
                        .eq(text.chars().filter(|c| !c.is_whitespace()))
                })
            };
            if verified {
                if let Some(operation) = operation {
                    crate::verification::authorize_delivery(core, id, &current.run_id, operation)?;
                }
                return submit_verified_draft(&current, &mut input);
            }
            if Instant::now() >= deadline {
                // Only offer an explicit, exact single-line late echo. Wrapped or
                // collapsed drafts that cannot be reconstructed stay blocked.
                if simple_message && !expansion_attempted {
                    input.recoverable_draft = Some(draft_digest(text));
                    bail!("Sağlayıcı taslağı doğrulanamadı. Mesaj gönderilmedi. Taslak doğrulanırsa Gönder yeniden etkinleşir.");
                }
                bail!("Sağlayıcı taslağı doğrulanamadı. Mesaj gönderilmedi; taslak Terminal’de kaldı.");
            }
            if current.provider=="claude" && !expansion_attempted && sequence>pasted_sequence
                && !prompt
                && claude_paste_can_expand(screen.screen(),text)
            {
                // Use only the CLI's explicit expansion affordance, once. A
                // placeholder is never accepted as proof of the message body.
                if let Some(operation)=operation {crate::verification::authorize_delivery(core,id,&current.run_id,operation)?;}
                expansion_attempted=true;
                input.write(data.as_bytes())?;
                pasted_revision=input.revision;
                pasted_sequence=sequence;
                if let Some(draft)=&mut input.verification_draft {draft.revision=pasted_revision;}
            } else if simple_message && current.provider == "claude" && !prompt
                && !redraw_attempted && !expansion_attempted && sequence > pasted_sequence
                && started.elapsed() >= Duration::from_secs(1)
                && text.chars().count() + 4 <= usize::from(screen.screen().size().1)
                && native_prompt_ready(screen.screen(), "claude")
            {
                // ConPTY may paint the echo above the editor. Never treat the
                // scrollback as proof. Ask for one redraw and verify again.
                let size = screen.screen().size();
                drop(input);
                drop(screen);
                redraw_attempted = true;
                pasted_sequence = sequence;
                redraw = ChatDraftGeometry::redraw(&current, size);
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

// Use vt100's scalar widths in every renderer, including Chat and replay.
// Only ship runs differing from the default one-cell width, once per WebView.
fn terminal_widths() -> &'static [[u32; 3]] {
    static WIDTHS: std::sync::OnceLock<Vec<[u32; 3]>> = std::sync::OnceLock::new();
    WIDTHS.get_or_init(|| {
        let mut ranges = Vec::new();
        let (mut start, mut width) = (0, 1);
        for cp in 0..=0x110000 {
            let next = char::from_u32(cp).map_or(1, |ch| {
                unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0) as u32
            });
            if next != width {
                if width != 1 {
                    ranges.push([start, cp, width]);
                }
                (start, width) = (cp, next);
            }
        }
        ranges
    })
}

pub fn dispatch(core: &Arc<Core>, action: &str, args: &Value) -> Result<Value> {
    match action {
        "widths" => Ok(json!(terminal_widths())),
        "mcp_status" => crate::mcp::status(core, string(args,"id")?),
        "activity" => {
            let _ = string(args, "runId")?;
            let terminal = get(core, args)?;
            let screen = terminal.screen.lock().unwrap();
            let (prompt, ready, review) = terminal_activity(screen.screen(), &terminal.provider);
            Ok(json!({"runId":terminal.run_id,"promptKind":prompt,"ready":ready,"reviewRequired":review,
                "exited":terminal.exited.load(Ordering::SeqCst)}))
        }
        "start" => {
            let review = args["sharingReview"].as_str().map(|ticket| (ticket, args["rememberReview"] == true));
            start(core, string(args, "id")?, review, terminal_size(args))
        },
        "ack" => {
            let terminal = get(core,args)?;
            let seq = terminal.seq.lock().unwrap();
            {
                let mut stream = terminal.display.lock().unwrap();
                let acknowledged = args["seq"].as_u64().context("Terminal çıktı sırası gerekli")?;
                let frame = args["frame"].as_u64().context("Terminal görüntü sırası gerekli")?;
                if !stream.acknowledge(string(args,"subscription")?,acknowledged,frame) {
                    return Ok(json!(false));
                }
            }
            if let Some(mut packet) = terminal.display_packet(*seq) {
                packet["id"] = args["id"].clone();
                core.emit("terminal",packet);
            }
            Ok(json!(true))
        }
        "detach" => {
            if let Ok(terminal) = get(core,args) {
                let _seq = terminal.seq.lock().unwrap();
                let mut stream = terminal.display.lock().unwrap();
                if stream.subscription == string(args,"subscription")? { *stream = DisplayStream::default(); }
            }
            Ok(json!(true))
        }
        "output_page" => {
            let sid = string(args, "id")?;
            core.session(sid)?;
            let _ = string(args, "runId")?;
            let terminal = get(core, args)?;
            let log = crate::core::safe_path(&core.directory, &format!("transcripts/{sid}.ansi"))?;
            let end = args["before"].as_u64().unwrap_or(u64::MAX);
            let mut page = saved_terminal_window(&log, MAX_TERMINAL_REPLAY, Some(end))?;
            page["runId"] = json!(terminal.run_id);
            Ok(page)
        }
        "attach" => {
            let sid=string(args,"id")?;
            core.session(sid)?;
            let t = core.terms.lock().unwrap().get(string(args, "id")?).cloned();
            if let Some(t) = t {
                Ok(if args["subscribe"] == true { t.subscribe(args["screenOnly"] == true) }
                    else if args["screenOnly"] == true { t.screen_snapshot() } else { t.snapshot() })
            } else {
                let log = crate::core::safe_path(&core.directory,&format!("transcripts/{sid}.ansi"))?;
                if args["preview"] == true || args["earlier"] == true {
                    let mut page = if args["preview"] == true {
                        saved_terminal_tail(&log, TERMINAL_PREVIEW)?
                    } else {
                        let end = args["before"].as_u64().unwrap_or(u64::MAX);
                        saved_terminal_window(&log, MAX_TERMINAL_REPLAY, Some(end))?
                    };
                    page["expandable"] = json!(page["truncated"] == true);
                    Ok(page)
                } else {
                    saved_terminal_replay(&log)
                }
            }
        }
        "write" => {
            let _guard = core.operations.lock().unwrap();
            let terminal = get(core, args)?;
            let data = string(args, "data")?.as_bytes();
            if matches!(terminal.provider.as_str(), "codex" | "claude" | "copilot" | "gemini") {
                let screen = terminal.screen.lock().unwrap();
                if terminal.exited.load(Ordering::SeqCst) {
                    bail!("Oturum kapalı");
                }
                // Focus reports are terminal protocol, not edits. In particular,
                // switching to Chat must not supersede a pending clear echo.
                if matches!(data, b"\x1b[I" | b"\x1b[O") {
                    terminal.input.lock().unwrap().write_bytes(data)?;
                    return Ok(json!(true));
                }
                let composer_empty = provider_prompt_ready(screen.screen(), &terminal.provider);
                let visible_draft = data
                    .iter()
                    .any(|byte| matches!(byte, b'\r' | b'\n'))
                    .then(|| submitted_draft(screen.screen(), &terminal.provider))
                    .flatten();
                let mut input = terminal.input.lock().unwrap();
                let owned_verification=input.verification_draft.as_ref().is_some_and(|draft|draft.revision==input.revision);
                let no_question=terminal_prompt(screen.screen(),&terminal.provider).is_none()
                    && wrapped_question_preview(screen.screen(),&terminal.provider).is_none();
                let payload=data.strip_prefix(b"\x1b[200~").and_then(|v|v.strip_suffix(b"\x1b[201~")).unwrap_or(data);
                let edits=!payload.contains(&0x1b) && std::str::from_utf8(payload).is_ok_and(|text|text.chars().any(|c|!c.is_control()))
                    || matches!(data,b"\x08"|b"\x7f"|b"\x1b[3~"|b"\x15"|b"\x17"|b"\x0b");
                if owned_verification && no_question && edits {
                    input.ordinary_draft=true;
                    input.ordinary_chars=terminal_composer_draft(screen.screen(),&terminal.provider).map_or(1,|draft|draft.chars().count().max(1));
                }
                if terminal.provider == "copilot"
                    && ((composer_empty && matches!(data, b"\x1b[D" | b"\t"))
                        || data.starts_with(b"\x1b[<0;"))
                {
                    input.thread_uncertain = true;
                }
                let verification_enter=matches!(data,b"\r"|b"\n")
                    && no_question
                    && input.verification_draft.as_ref().is_some_and(|draft| draft.revision==input.revision
                        && crate::verification::authorize_delivery(core,string(args,"id").unwrap_or(""),&terminal.run_id,&draft.operation).is_ok());
                if input.records_message_submission(screen.screen(), &terminal.provider, data) && !verification_enter {
                    crate::verification::invalidate(core, string(args, "id")?, "newMessage")?;
                }
                let navigation=owned_verification && no_question && matches!(data,b"\x1b[D"|b"\x1b[C"|b"\x1b[H"|b"\x1b[F"|b"\x1b[I"|b"\x1b[O");
                let mut retained=if navigation {input.verification_draft.take()} else {None};
                input.verification_draft=None;
                input.write_from_terminal(data, composer_empty, visible_draft.as_deref())?;
                if let Some(ref mut draft)=retained {draft.revision=input.revision;}
                input.verification_draft=retained;
                if matches!(data, b"\r" | b"\n" | b"\x1b" | b"\x03")
                    && terminal_prompt(screen.screen(), &terminal.provider).is_some_and(|p| {
                        !matches!(data, b"\r" | b"\n") || (!unverified_command(&p,&terminal.provider)
                            && !p.command.is_some_and(|c| c.review_required))
                    })
                {
                    terminal.prompt_answers.fetch_add(1, Ordering::Relaxed);
                }
                if verification_enter || (!data.starts_with(b"\x1b[200~")
                    && visible_draft.as_deref().is_some_and(|draft| {
                        !draft.is_empty() && draft != CODEX_EMPTY_PROMPT && !draft.starts_with('/')
                    })
                    && terminal_prompt(screen.screen(), &terminal.provider).is_none())
                {
                    terminal.submitted.fetch_add(1, Ordering::Relaxed);
                }
            } else {
                terminal.write(data)?;
            }
            Ok(json!(true))
        }
        "resize" => {
            let terminal = get(core,args)?;
            resize_terminal(&terminal,args)?;
            let seq = terminal.seq.lock().unwrap();
            if let Some(mut packet) = terminal.display_packet(*seq) {
                packet["id"] = args["id"].clone(); core.emit("terminal",packet);
            }
            Ok(json!(true))
        }
        "stop" => {
            let _guard = core.operations.lock().unwrap();
            let terminal = get(core, args)?;
            crate::verification::invalidate(core, string(args, "id")?, "stopped")?;
            terminal.stop();
            Ok(json!(true))
        }
        _ => bail!("Geçersiz terminal işlemi"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn editor_bootstraps_do_not_shadow_a_real_cli_or_npm_launcher() {
        let dir = std::env::temp_dir().join(id());
        fs::create_dir(&dir).unwrap();
        let helper=dir.join("copilot.ps1");
        fs::write(&helper, "function Find-RealCopilot {}\nfunction Install-CopilotCLI {}").unwrap();
        assert!(is_editor_bootstrap(&helper));
        assert!(is_editor_bootstrap(&dir.join("GitHub.Copilot-Chat/CopilotCLI/copilot.cmd")));
        assert!(is_editor_bootstrap(&dir.join("Microsoft VS Code/bin/copilot-shim/copilot.exe")));
        assert!(executable_in(&dir,"copilot").is_none());
        fs::write(&helper, "node $basedir/node_modules/@github/copilot/index.js").unwrap();
        assert_eq!(executable_in(&dir,"copilot").unwrap(),helper);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn long_sequential_native_questions_keep_the_entire_current_menu() {
        for provider in ["codex","claude","copilot"] {
            let mut parser=vt100::Parser::new(70,100,0);
            let hint=if provider=="codex" {"Tab to add notes · Enter to submit answer"} else {"Enter to select · Tab/Arrow keys to navigate · Esc to cancel"};
            let heading=if provider=="claude" {""} else {"Question 2/2\r\n"};
            let custom=match provider {"codex"=>"None of the above","claude"=>"Type something.",_=>"Other (type your answer)"};
            let descriptions=(0..24).map(|i|format!("     Generated detail {i} belongs to the first option.\r\n")).collect::<String>();
            let old="Question 1/2\r\nChoose a generated file?\r\n> 1. One file\r\n  2. All files\r\nEnter to select\r\n";
            parser.process(format!("\x1b[?2004h{old}{heading}Which generated behavior should continue?\r\n> 1. Continue this change\r\n{descriptions}  2. Wait for the other change\r\n  3. {custom}\r\n{}\r\n{hint}",if provider=="claude" {"────────────\r\n  4. Chat about this"} else {""}).as_bytes());
            let prompt=terminal_prompt(parser.screen(),provider).unwrap();
            assert_eq!(prompt.kind,"question");
            let menu=prompt.menu.unwrap();
            assert_eq!(menu.choices.len(),3,"{provider}");assert_eq!(menu.selected,1);
            assert!(menu.question.contains("Which generated behavior"));
            assert!(!menu.question.contains("Choose a generated file"));
            assert!(menu.descriptions[0].contains("Generated detail 23"));
            let mut ordinary=vt100::Parser::new(70,100,0);
            ordinary.process(format!("\x1b[?2004h{heading}Which generated behavior should continue?\r\n> 1. Continue this change\r\n{descriptions}  2. Wait for the other change\r\n{hint}").as_bytes());
            assert_eq!(terminal_prompt(ordinary.screen(),provider).unwrap().menu.unwrap().choices.len(),2);
            let mut cropped=vt100::Parser::new(70,100,0);
            cropped.process(format!("\x1b[?2004h{heading}Which generated behavior should continue?\r\n> 2. Wait for the other change\r\n  3. {custom}\r\n{hint}").as_bytes());
            assert!(terminal_prompt(cropped.screen(),provider).unwrap().menu.is_none(),"a missing first choice stays read-only");
            let mut approval=vt100::Parser::new(70,100,0);
            approval.process(format!("\x1b[?2004hPermission request\r\n$ echo generated\r\n> 1. Yes\r\n{descriptions}  2. No\r\nEnter to select · Esc to cancel").as_bytes());
            assert_ne!(terminal_prompt(approval.screen(),provider).unwrap().kind,"question","a long approval must not become a generic question");
        }
    }

    #[test]
    fn late_chat_submission_requires_the_unchanged_live_editor_and_input_owner() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            let mut input = terminal.input.lock().unwrap();
            let mut parser = vt100::Parser::new(24, 100, 0);
            let body = "Generated  two spaces";
            let display = |draft: &str| {
                let editor = if provider == "codex" {
                    format!("› {draft}")
                } else {
                    let footer = if provider == "claude" {"? for shortcuts"} else {"Manual Approval"};
                    format!("─────────\r\n❯ {draft}\r\n─────────\r\n{footer}")
                };
                format!("\x1b[?2004h\x1b[2J\x1b[H{body}\r\n{editor}")
            };
            input.ordinary_draft = true;
            input.recoverable_draft = Some(draft_digest(body));
            for other in ["", "Generated two spaces", "Generated  two spaces extra"] {
                parser.process(display(other).as_bytes());
                assert!(!recoverable_composer(&input, parser.screen(), provider), "{provider}");
            }
            parser.process(display(body).as_bytes());
            assert!(recoverable_composer(&input, parser.screen(), provider), "{provider}");
            input.write(b"x").unwrap();
            assert!(!recoverable_composer(&input, parser.screen(), provider), "{provider}");
        }
    }

    #[test]
    fn damaged_frames_block_chat_but_not_a_fresh_prompt_or_a_regular_wrapped_draft() {
        let rule = "─".repeat(64);
        let mode = "auto mode on (shift+tab to cycle)";
        let normal = format!("{rule}\r\n❯ \r\n{rule}\r\n{mode}");
        for broken in [
            format!("──draft{}\r\n───\r\n❯ \r\n{rule}\r\n───\r\n{mode}", "─".repeat(57)),
            format!("❯ prior\r\n❯ new\r\n  wrapped\r\n{rule}\r\n{mode}\r\n{mode}"),
        ] {
            let mut parser = vt100::Parser::new(18, 64, 0);
            parser.process(format!("\x1b[?2004h{broken}").as_bytes());
            assert!(damaged_editor(parser.screen()));
            assert!(!provider_prompt_ready(parser.screen(), "claude"));
            parser.process(format!("\r\n{normal}").as_bytes());
            assert!(!damaged_editor(parser.screen()));
            assert!(provider_prompt_ready(parser.screen(), "claude"));
        }
        let mut parser = vt100::Parser::new(18, 64, 0);
        parser.process(format!("\x1b[?2004h{rule}\r\n❯ draft\r\n  next\r\n{rule}\r\n{mode}").as_bytes());
        assert!(!damaged_editor(parser.screen()));
        assert!(!provider_prompt_ready(parser.screen(), "claude"));
    }

    #[test]
    fn narrowing_a_wide_cell_preserves_both_grids_cursor_and_partial_sequences() {
        for alternate in [false, true] {
            let mut parser = vt100::Parser::new(10, 40, SCROLL_CAPTURE_ROWS);
            parser.process("normal\x1b[1;20H界\x1b[2;2H\x1b7\x1b[3;4H\x1b[?47h".as_bytes());
            parser.process("other\x1b[1;20H🧪\x1b[4;5H".as_bytes());
            if !alternate { parser.process(b"\x1b[?47l"); }
            let position = parser.screen().cursor_position();
            parser.process(b"\x1b[1;");
            resize_screen(parser.screen_mut(), 8, 20);
            assert_eq!(parser.screen().alternate_screen(), alternate);
            assert_eq!(parser.screen().cursor_position(), position);
            for other in [false, true] {
                assert!(!parser.screen().cell(0, 19).unwrap().is_wide());
                parser.process(if other { b"\x1b[1;20Hx" } else { b"20Hx" });
                assert_eq!(parser.screen().cell(0, 19).unwrap().contents(), "x");
                if parser.screen().alternate_screen() {
                    assert!(parser.screen().contents().starts_with("other"));
                    parser.process(b"\x1b[?47l");
                } else {
                    assert!(parser.screen().contents().starts_with("normal"));
                    parser.process(b"\x1b8");
                    assert_eq!(parser.screen().cursor_position(), (1, 1));
                    parser.process(b"\x1b[?47h");
                }
            }
            parser.process(b"\x1b[2;1H\xe7\x95");
            resize_screen(parser.screen_mut(), 7, 19);
            parser.process(b"\x8c");
            assert_eq!(parser.screen().cell(1, 0).unwrap().contents(), "界");
        }
    }

    #[test]
    fn chat_geometry_expands_only_long_drafts_and_is_bounded() {
        assert_eq!(chat_draft_geometry((36,120),"Generated short input").unwrap(),None);
        let text=(0..27).map(|n|format!("Generated row {n} | value | result")).collect::<Vec<_>>().join("\n");
        let expanded=chat_draft_geometry((24,80),&text).unwrap().unwrap();
        assert!(expanded.0>27 && expanded.0<=300);assert_eq!(expanded.1,80);
        assert_eq!(chat_draft_geometry((24,80), &"ş".repeat(800)).unwrap(), None);
        assert_eq!(chat_draft_geometry((24,80), &"界".repeat(800)).unwrap().unwrap().1, 80);
        assert_eq!(chat_draft_geometry((16,40), &"x".repeat(11000)).unwrap().unwrap().1, 240);
        assert!(chat_draft_geometry((24,80),&"Generated\n".repeat(301)).is_err());
    }

    #[test]
    fn composer_clips_at_the_indented_frame_not_an_older_wider_render() {
        let text="x".repeat(44);
        let border="─".repeat(46);
        let mut parser=vt100::Parser::new(12,100,0);
        parser.process(format!("\x1b[?2004h  {border}old\r\n  ❯ {text}old\r\n  {border}old\r\n? for shortcuts").as_bytes());
        assert_eq!(provider_composer(parser.screen()).unwrap().0,text);
    }

    #[test]
    fn collapsed_claude_paste_is_only_an_expansion_hint_not_a_submission_proof() {
        let text=(0..5).map(|_|"Generated request with Türkçe and emoji 🌱").collect::<Vec<_>>().join("\n");
        let show=|draft:&str,footer:&str|format!("\x1b[?2004h\x1b[2J\x1b[H────────────────────────────────────────\r\n❯ {draft}\r\n────────────────────────────────────────\r\n? for shortcuts · {footer}");
        let mut parser=vt100::Parser::new(16,80,0);
        parser.process(show("[Pasted text #2 +5 lines]","paste again to expand").as_bytes());
        assert!(claude_paste_can_expand(parser.screen(),&text));
        assert!(!provider_composer(parser.screen()).unwrap().0.chars().filter(|c|!c.is_whitespace()).eq(text.chars().filter(|c|!c.is_whitespace())));
        for (draft,footer) in [("[Pasted text #2 +5 lines]","no expansion control"),("[Pasted text #2 +99 lines]","paste again to expand"),("prefix [Pasted text #2 +5 lines]","paste again to expand"),("[Pasted text #2 +5 lines][Pasted text #3 +5 lines]","paste again to expand")] {
            parser.process(show(draft,footer).as_bytes());assert!(!claude_paste_can_expand(parser.screen(),&text));
        }
        parser.process(show("[Pasted text #2 +5 lines]","paste again to expand · Esc to cancel").as_bytes());
        assert!(!claude_paste_can_expand(parser.screen(),&text));
    }

    #[test]
    fn usage_startup_and_result_have_separate_bounded_budgets() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        for (provider, ready) in [("claude", 45), ("codex", 25), ("copilot", 25)] {
            assert!(!usage_probe_expired(provider, start, None, at(ready)));
            assert!(usage_probe_expired(provider, start, None, at(ready + 1)));
            assert!(!usage_probe_expired(provider, start, Some(at(ready)), at(ready + 25)));
            assert!(usage_probe_expired(provider, start, Some(at(1)), at(27)));
            assert!(usage_probe_expired(provider, start, Some(at(ready + 1)), at(ready + 26)));
        }
    }
    #[cfg(not(target_os = "macos"))]
    #[derive(Debug)]
    struct TestKiller;
    #[cfg(not(target_os = "macos"))]
    impl ChildKiller for TestKiller {
        fn kill(&mut self) -> std::io::Result<()> { Ok(()) }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> { Box::new(Self) }
    }
    fn memory_terminal(provider: &str) -> LiveTerminal {
        LiveTerminal { rest_writes:Default::default(),browser_revocations:Default::default(),run_id:id(),pid:0,exited:AtomicBool::new(false),history:Mutex::new(Vec::new()),seq:Mutex::new(0),
            display:Mutex::new(DisplayStream::default()),geometry:Mutex::new(VecDeque::from([(0, INITIAL_ROWS, INITIAL_COLS)])),
            viewport_revision: Default::default(),
            submitted:Default::default(),prompt_answers:Default::default(),
            unbound_finished:Default::default(),codex_status:Mutex::new(CodexStatus::default()),
            input:Mutex::new(TerminalInput { writer:Box::new(std::io::sink()),revision:0,chat_pasting:false,chat_pending:false,
                terminal_slash:false,thread_uncertain:false,answered_prompt:None,pending_command_navigation:None,ordinary_draft:false,ordinary_chars:0,ordinary_clear_revision:None,recoverable_draft:None,verification_draft:None }),
            chat_thread:Mutex::new(None),provider:provider.into(),master:Mutex::new(None),screen:Mutex::new(vt100::Parser::new(36,120,SCROLL_CAPTURE_ROWS)),
            display_history:Mutex::default(),
            #[cfg(not(target_os = "macos"))] killer:Mutex::new(Box::new(TestKiller)),
            #[cfg(windows)] job:Mutex::new(None),
            #[cfg(target_os = "macos")] group:Mutex::new(None),
        }
    }
    fn feed_memory_terminal(terminal: &LiveTerminal, data: &[u8]) {
        let mut seq=terminal.seq.lock().unwrap();
        let mut parser=terminal.screen.lock().unwrap();
        terminal.display_history.lock().unwrap().process(&mut parser, data, |_,_| {});
        drop(parser);
        let mut history=terminal.history.lock().unwrap();
        history.extend_from_slice(data);
        if history.len()>MAX_TERMINAL_REPLAY { let discard=history.len()-MAX_TERMINAL_REPLAY; history.drain(..discard); }
        *seq+=data.len() as u64;
    }

    fn change_geometry(terminal: &LiveTerminal, rows: u16, cols: u16) {
        let seq = terminal.seq.lock().unwrap();
        terminal.screen.lock().unwrap().screen_mut().set_size(rows, cols);
        terminal.remember_geometry(*seq, rows, cols);
        terminal.display.lock().unwrap().dirty = true;
    }

    fn replay_geometry(parser: &mut vt100::Parser, packet: &Value) {
        parser.screen_mut().set_size(packet["rows"].as_u64().unwrap() as u16, packet["cols"].as_u64().unwrap() as u16);
        let bytes = B64.decode(packet["data"].as_str().unwrap()).unwrap();
        let mut offset = 0;
        for change in packet["resizes"].as_array().into_iter().flatten() {
            let end = change["offset"].as_u64().unwrap() as usize;
            parser.process(&bytes[offset..end]);
            parser.screen_mut().set_size(change["rows"].as_u64().unwrap() as u16, change["cols"].as_u64().unwrap() as u16);
            offset = end;
        }
        parser.process(&bytes[offset..]);
    }

    #[test]
    fn long_drafts_replay_with_their_original_geometry_for_all_providers() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            let draft = "generated long draft ".repeat(20);
            feed_memory_terminal(&terminal, draft.as_bytes());
            let initial = terminal.snapshot();
            assert_eq!((initial["rows"].as_u64(), initial["cols"].as_u64()), (Some(36), Some(120)));
            let mut wrong = vt100::Parser::new(24, 80, 0);
            wrong.process(draft.as_bytes());
            assert_ne!(wrong.screen().cursor_position(), terminal.screen.lock().unwrap().screen().cursor_position());
            feed_memory_terminal(&terminal, b"\xf0\x9f");
            change_geometry(&terminal, 12, 42);
            feed_memory_terminal(&terminal, b"\x98\x80\r\n");
            feed_memory_terminal(&terminal, "generated ".repeat(15).as_bytes());
            change_geometry(&terminal, 20, 94);
            feed_memory_terminal(&terminal, b"\x1b[2Dab");
            let snapshot = terminal.subscribe(false);
            let mut renderer = vt100::Parser::new(24, 80, 0);
            replay_geometry(&mut renderer, &snapshot);
            let native = terminal.screen.lock().unwrap();
            assert_eq!(renderer.screen().size(), native.screen().size());
            assert_eq!(renderer.screen().contents(), native.screen().contents());
            assert_eq!(renderer.screen().cursor_position(), native.screen().cursor_position());
            assert_eq!(terminal.input.lock().unwrap().revision, 0);
        }
    }

    #[test]
    fn native_resize_without_output_is_a_sequenced_acknowledged_frame() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            let initial = terminal.subscribe(false);
            let token = initial["subscription"].as_str().unwrap();
            assert!(terminal.display.lock().unwrap().acknowledge(token, 0, 0));
            change_geometry(&terminal, 17, 52);
            let frame = terminal.display_packet(0).unwrap();
            assert_eq!(frame["data"], "");
            assert_eq!(frame["seq"], 0);
            assert_eq!(frame["geometry"], true);
            assert_eq!((frame["rows"].as_u64(), frame["cols"].as_u64()), (Some(17), Some(52)));
            assert!(terminal.display_packet(0).is_none());
            assert!(terminal.display.lock().unwrap().acknowledge(token, 0, 1));
            assert!(!terminal.display.lock().unwrap().acknowledge(token, 0, 1));
            assert!(terminal.display_packet(0).is_none());
            feed_memory_terminal(&terminal, b"generated");
            let next = terminal.display_packet(9).unwrap();
            let mut renderer = vt100::Parser::new(36, 120, 0);
            replay_geometry(&mut renderer, &frame);
            replay_geometry(&mut renderer, &next);
            assert_eq!(renderer.screen().contents(), "generated");
        }
    }

    #[test]
    fn geometry_history_is_bounded_and_lost_checkpoints_use_complete_frames() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            for index in 0..MAX_GEOMETRY_CHANGES + 5 {
                feed_memory_terminal(&terminal, b"x");
                change_geometry(&terminal, 8, 40 + (index % 2) as u16);
            }
            assert_eq!(terminal.geometry.lock().unwrap().len(), MAX_GEOMETRY_CHANGES);
            let frame = terminal.snapshot();
            assert_eq!(frame["truncated"], true);
            let mut renderer = vt100::Parser::new(8, frame["cols"].as_u64().unwrap() as u16, 0);
            renderer.process(&B64.decode(frame["data"].as_str().unwrap()).unwrap());
            assert_eq!(renderer.screen().contents(), terminal.screen.lock().unwrap().screen().contents());
            assert_eq!(terminal.login_snapshot(0)["reset"], true);
        }
    }

    #[test]
    fn display_guard_preserves_short_controls_unicode_and_escape_intermediates() {
        let mut original = "📝\u{075d}\u{a0}\r\n".as_bytes().to_vec();
        original.extend_from_slice(b"\x1b[31mcolor\x1b[0m\x1b]7501;status=ready\x07");
        original.extend_from_slice(b"\x1b]0;title\x1b\\\x1b(]"); // ']' is an ESC final here.
        original.extend(std::iter::repeat_n(b'x', MAX_OSC_BYTES + 2));
        original.extend_from_slice(b"\x9d\xc2"); // A lone continuation and an incomplete last byte.
        for size in [1, 3, 16_384] {
            let mut guard = OscGuard::default();
            let mut output = Vec::new();
            let mut chunk = Vec::new();
            for bytes in original.chunks(size) {
                guard.filter(bytes, false, &mut chunk);
                output.extend_from_slice(&chunk);
            }
            guard.filter(&[], true, &mut chunk);
            output.extend_from_slice(&chunk);
            assert_eq!(output, original);
        }
    }

    #[test]
    fn oversized_display_strings_are_bounded_across_reads_and_recover_at_terminators() {
        for (opening, ending) in [
            (&b"\x1b\x01]"[..], &b"\x07"[..]),
            (&b"\x1b\x7f]"[..], &b"\x1b\\"[..]),
            (&b"\xc2\x9d"[..], &b"\xc2\x9c"[..]),
        ] {
            let mut guard = OscGuard::default();
            let mut chunk = Vec::new();
            let mut parser = vt100::Parser::new(12, 80, 0);
            for byte in opening {
                guard.filter(&[*byte], false, &mut chunk);
                parser.process(&chunk);
            }
            let body = vec![b'a'; 4096];
            for _ in 0..MAX_OSC_BYTES / body.len() {
                guard.filter(&body, false, &mut chunk);
                assert_eq!(chunk, body);
                parser.process(&chunk);
            }
            guard.filter(&body, false, &mut chunk);
            assert_eq!(chunk[0], 0x18);
            assert!(chunk[1..].iter().all(|byte| *byte == 0));
            parser.process(&chunk);
            for _ in 0..16 {
                guard.filter(&body, false, &mut chunk);
                assert!(chunk.iter().all(|byte| *byte == 0));
                parser.process(&chunk);
            }
            for byte in ending {
                guard.filter(&[*byte], false, &mut chunk);
                parser.process(&chunk);
            }
            guard.filter(b"ready", true, &mut chunk);
            parser.process(&chunk);
            assert_eq!(parser.screen().contents(), "ready");
        }
    }

    #[test]
    fn guarded_replay_and_raw_ack_packets_keep_transcript_offsets_for_all_providers() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            let initial = terminal.subscribe(false);
            let token = initial["subscription"].as_str().unwrap();
            assert!(terminal.display.lock().unwrap().acknowledge(token, 0, 0));
            let mut raw = b"\xc2\x9d0;".to_vec();
            raw.extend(std::iter::repeat_n(b'a', 4 * MAX_OSC_BYTES));
            raw.extend_from_slice(b"\xc2\x9c");
            raw.extend_from_slice(provider.as_bytes());
            let mut guard = OscGuard::default();
            let mut chunk = Vec::new();
            guard.filter(&raw[..1], false, &mut chunk);
            assert!(chunk.is_empty());
            for bytes in raw[1..].chunks(997) {
                guard.filter(bytes, false, &mut chunk);
                feed_memory_terminal(&terminal, &chunk);
            }
            let final_seq = *terminal.seq.lock().unwrap();
            assert_eq!(final_seq, raw.len() as u64);
            let mut rendered = Vec::new();
            while let Some(packet) = terminal.display_packet(final_seq) {
                rendered.extend(B64.decode(packet["data"].as_str().unwrap()).unwrap());
                let seq = packet["seq"].as_u64().unwrap();
                assert_eq!(seq, rendered.len() as u64);
                assert!(terminal.display.lock().unwrap().acknowledge(token, seq, packet["frame"].as_u64().unwrap()));
            }
            assert_eq!(rendered.len(), raw.len());
            assert_eq!(rendered[2 + MAX_OSC_BYTES], 0x18);
            assert!(rendered[3 + MAX_OSC_BYTES..raw.len() - provider.len() - 2].iter().all(|&byte| byte == 0));
            assert_eq!(terminal.screen.lock().unwrap().screen().contents(), provider);
            let reattached = terminal.subscribe(false);
            assert_eq!(B64.decode(reattached["data"].as_str().unwrap()).unwrap(), rendered);
            let path = std::env::temp_dir().join(format!("workflow-osc-test-{}", id()));
            fs::write(&path, &raw).unwrap();
            let replay = saved_terminal_replay(&path).unwrap();
            assert_eq!(B64.decode(replay["data"].as_str().unwrap()).unwrap(), rendered);
            assert_eq!(fs::read(&path).unwrap(), raw);
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn lagging_login_poll_uses_complete_frames_after_losing_raw_history() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            feed_memory_terminal(&terminal, b"login");
            let initial = terminal.login_snapshot(0);
            assert_eq!(B64.decode(initial["data"].as_str().unwrap()).unwrap(), b"login");
            assert!(initial["reset"].is_null());
            feed_memory_terminal(&terminal, &vec![0; MAX_TERMINAL_REPLAY + 8]);
            let mut since = 5;
            for bytes in [&b"\x1b[2J\x1b[Hready "[..], &b"\xf0\x9f"[..], &b"\x93\x9d"[..]] {
                feed_memory_terminal(&terminal, bytes);
                let frame = terminal.login_snapshot(since);
                assert_eq!(frame["reset"], true);
                assert_eq!((frame["rows"].as_u64(), frame["cols"].as_u64()), (Some(36), Some(120)));
                let mut renderer = vt100::Parser::new(36, 120, 0);
                renderer.process(&B64.decode(frame["data"].as_str().unwrap()).unwrap());
                assert_eq!(renderer.screen().contents(), terminal.screen.lock().unwrap().screen().contents());
                since = frame["seq"].as_u64().unwrap();
                assert_eq!(terminal.login_snapshot(since)["data"], "");
            }
        }
    }

    #[test]
    fn native_terminal_ipc_requires_exact_ack_and_non_subscribers_emit_nothing() {
        for provider in ["codex","claude","copilot"] {
            let terminal=memory_terminal(provider);
            feed_memory_terminal(&terminal,b"ready");
            assert!(terminal.display_packet(*terminal.seq.lock().unwrap()).is_none());
            let snapshot=terminal.subscribe(false);
            let token=snapshot["subscription"].as_str().unwrap();
            feed_memory_terminal(&terminal,b" first packet");
            assert!(terminal.display_packet(*terminal.seq.lock().unwrap()).is_none());
            {
                let mut display=terminal.display.lock().unwrap();
                assert!(!display.acknowledge("obsolete",5,0));
                assert!(!display.acknowledge(token,5,1));
                assert!(display.acknowledge(token,5,0));
            }
            let packet=terminal.display_packet(*terminal.seq.lock().unwrap()).unwrap();
            assert_eq!(B64.decode(packet["data"].as_str().unwrap()).unwrap(),b" first packet");
            feed_memory_terminal(&terminal,b" another packet");
            assert!(terminal.display_packet(*terminal.seq.lock().unwrap()).is_none());
            assert!(!terminal.display.lock().unwrap().acknowledge(token,5,0));
            assert!(terminal.display.lock().unwrap().acknowledge(token,packet["seq"].as_u64().unwrap(),1));
            assert!(terminal.display_packet(*terminal.seq.lock().unwrap()).is_some());
        }
    }

    #[test]
    fn display_history_tracks_only_scrolled_rows_and_never_changes_prompts() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            change_geometry(&terminal, 6, 40);
            let output = (0..80).map(|i| format!("\x1b[32m{i} · generated ✓\x1b[0m\r\n")).collect::<String>();
            for chunk in output.as_bytes().chunks(7) {
                feed_memory_terminal(&terminal, chunk);
                assert_eq!(terminal.screen.lock().unwrap().screen().scrollback(), 0);
            }
            let probe = terminal.screen_snapshot();
            assert!(probe.get("scrollback").is_none());
            let first = terminal.subscribe(true);
            assert_eq!(probe["data"], first["data"]);
            let rows = |packet: &Value| String::from_utf8(B64.decode(packet["scrollback"].as_str().unwrap()).unwrap()).unwrap();
            let expected = (0..75).map(|i| format!("{i} · generated ✓\r\n")).collect::<String>();
            assert_eq!(rows(&first), expected);
            let next = |prev: &Value, data: &[u8]| {
                feed_memory_terminal(&terminal, data);
                assert!(terminal.display.lock().unwrap().acknowledge(
                    first["subscription"].as_str().unwrap(), prev["seq"].as_u64().unwrap(), prev["frame"].as_u64().unwrap()));
                terminal.display_packet(*terminal.seq.lock().unwrap()).unwrap()
            };
            let repaint = next(&first, b"\rReady > ");
            assert!(repaint.get("scrollback").is_none());
            let update = next(&repaint, b"\r\nnew\r\n");
            assert_eq!(rows(&update), "75 · generated ✓\r\n76 · generated ✓\r\n");
            let alt = next(&update, b"\x1b[?1049hother\r\nother\r\nother\r\nother\r\nother\r\nother\r\nother");
            assert!(alt.get("scrollback").is_none());
            let back = next(&alt, b"\x1b[?1049l");
            assert!(back.get("scrollback").is_none());
            assert_eq!(rows(&terminal.subscribe(true)), expected + &rows(&update));
        }
    }

    #[test]
    fn normalized_subscriptions_restore_bounded_text_after_replay_overflow() {
        for provider in ["codex", "claude", "copilot"] {
            let terminal = memory_terminal(provider);
            feed_memory_terminal(&terminal, &vec![b'x'; MAX_TERMINAL_REPLAY+1]);
            feed_memory_terminal(&terminal, b"\r\n2. generated marker\r\n");
            feed_memory_terminal(&terminal, &b"later\r\n".repeat(90));
            let frame = terminal.subscribe(false);
            let text = B64.decode(frame["scrollback"].as_str().unwrap()).unwrap();
            assert!(text.len() <= DISPLAY_HISTORY_BYTES);
            assert_eq!(String::from_utf8(text).unwrap().matches("2. generated marker").count(), 1);
            assert!(terminal.snapshot().get("scrollback").is_none());
            assert!(terminal.login_snapshot(0).get("scrollback").is_none());
            feed_memory_terminal(&terminal, &b"newer\r\n".repeat(DISPLAY_HISTORY_ROWS + 100));
            let history = terminal.display_history.lock().unwrap();
            assert_eq!(history.lines.len(), DISPLAY_HISTORY_ROWS);
            assert!(history.lines.iter().all(|line| line == "newer"));
        }
    }

    #[test]
    fn slow_renderer_switches_to_independent_frames_and_retains_split_input_fidelity() {
        for provider in ["codex","claude","copilot"] {
            let terminal=memory_terminal(provider);
            let initial=terminal.subscribe(false);
            let token=initial["subscription"].as_str().unwrap();
            feed_memory_terminal(&terminal,&vec![b'x';MAX_TERMINAL_REPLAY+20]);
            assert!(terminal.display_packet(*terminal.seq.lock().unwrap()).is_none());
            assert!(terminal.display.lock().unwrap().acknowledge(token,0,0));
            let first=terminal.display_packet(*terminal.seq.lock().unwrap()).unwrap();
            assert_eq!(first["reset"],true);
            let mut frame=1;
            let mut acknowledged=first["seq"].as_u64().unwrap();
            for data in [b"\x1b[?1049h\x1b[Halt".as_slice(),b"\x1b[2",b"J\xf0\x9f",b"\x98\x80",b"\x1b[?1049l"] {
                feed_memory_terminal(&terminal,data);
                assert!(terminal.display.lock().unwrap().acknowledge(token,acknowledged,frame));
                let packet=terminal.display_packet(*terminal.seq.lock().unwrap()).unwrap();
                assert_eq!(packet["reset"],true);
                let mut renderer=vt100::Parser::new(36,120,0);
                renderer.process(&B64.decode(packet["data"].as_str().unwrap()).unwrap());
                assert_eq!(renderer.screen().contents(),terminal.screen.lock().unwrap().screen().contents());
                frame+=1; acknowledged=packet["seq"].as_u64().unwrap();
            }
        }
    }
    #[test]
    fn normalized_frames_switch_buffers_without_repeated_renderer_resets() {
        for provider in ["codex","claude","copilot"] {
            let terminal=memory_terminal(provider);
            let mut renderer=vt100::Parser::new(36,120,0);
            for data in [b"normal body".as_slice(),b"\x1b[?1049h\x1b[2J\x1b[Halternate body",b"\x1b[?1049l\r\nnormal again"] {
                feed_memory_terminal(&terminal,data);
                let frame=terminal.screen_snapshot();
                assert_eq!(frame["screen"],true);
                renderer.process(&B64.decode(frame["data"].as_str().unwrap()).unwrap());
                let native=terminal.screen.lock().unwrap();
                assert_eq!(renderer.screen().alternate_screen(),native.screen().alternate_screen());
                assert_eq!(renderer.screen().contents(),native.screen().contents());
                assert_eq!(renderer.screen().cursor_position(),native.screen().cursor_position());
            }
        }
    }

    #[test]
    fn saved_replay_reads_a_bounded_tail_and_preserves_full_transcripts_for_all_providers() {
        let directory = std::env::temp_dir().join(format!("workflow-replay-test-{}", id()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("terminal.ansi");
        for provider in ["codex", "claude", "copilot"] {
            let mut file = fs::File::create(&path).unwrap();
            file.write_all(b"retained original transcript\n").unwrap();
            file.set_len(96 * 1024 * 1024).unwrap();
            file.seek(SeekFrom::End(0)).unwrap();
            let suffix = format!("\r\n{provider} current prompt\r\n");
            file.write_all(suffix.as_bytes()).unwrap();
            let length = file.metadata().unwrap().len();
            drop(file);
            let replay = saved_terminal_replay(&path).unwrap();
            let bytes = B64.decode(replay["data"].as_str().unwrap()).unwrap();
            assert_eq!(replay["truncated"], true);
            assert!(bytes.len() <= MAX_TERMINAL_REPLAY);
            assert!(bytes.ends_with(suffix.trim_start_matches(['\r','\n']).as_bytes()));
            assert_eq!(fs::metadata(&path).unwrap().len(), length);
            let mut first = [0u8; 29];
            fs::File::open(&path).unwrap().read_exact(&mut first).unwrap();
            assert_eq!(&first, b"retained original transcript\n");
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn stopped_pages_preserve_wrapped_rows_at_minimum_width() {
        let path = std::env::temp_dir().join(id());
        let data = format!("{}\x1b[31m{}\x1b[0m\r\n", ("x".repeat(300) + "\r\n").repeat(1200), "ç界".repeat(25000));
        fs::write(&path, &data).unwrap();
        let mut end = data.len() as u64;
        let mut first = true;
        while end > 0 {
            let window = if first {
                saved_terminal_tail(&path, TERMINAL_PREVIEW).unwrap()
            } else {
                saved_terminal_window(&path, MAX_TERMINAL_REPLAY, Some(end)).unwrap()
            };
            first = false;
            let bytes = B64.decode(window["data"].as_str().unwrap()).unwrap();
            let start = window["offset"].as_u64().unwrap();
            assert!(start < end);
            assert_eq!(std::str::from_utf8(&bytes).unwrap(), &data[start as usize..end as usize]);
            let rows: usize = bytes.split_inclusive(|b| *b == b'\n').map(|line| line.len().div_ceil(19)).sum();
            assert!(rows <= 1801); // SGR spans occupy zero cells.
            end = start;
        }
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn stopped_preview_is_bounded_and_expansion_keeps_the_original_file() {
        let path = std::env::temp_dir().join(id());
        let mut data = b"earlier\r\n".to_vec();
        data.extend("generated \u{130}\r\n".repeat(5000).as_bytes());
        data.extend(b"last\r\n");
        fs::write(&path, &data).unwrap();
        let preview = saved_terminal_tail(&path, TERMINAL_PREVIEW).unwrap();
        let tail = B64.decode(preview["data"].as_str().unwrap()).unwrap();
        assert_eq!(preview["truncated"], true);
        assert!(tail.len() <= TERMINAL_PREVIEW && tail.ends_with(b"last\r\n"));
        assert!(std::str::from_utf8(&tail).unwrap().starts_with("generated"));
        let expanded = saved_terminal_replay(&path).unwrap();
        assert_eq!(B64.decode(expanded["data"].as_str().unwrap()).unwrap(), data);
        let mut before = preview["offset"].as_u64().unwrap();
        let mut restored = tail;
        while before > 0 {
            let page = saved_terminal_window(&path, 4096, Some(before)).unwrap();
            let mut bytes = B64.decode(page["data"].as_str().unwrap()).unwrap();
            assert!(bytes.len() <= 4096);
            bytes.extend(restored);
            restored = bytes;
            let next = page["offset"].as_u64().unwrap();
            assert!(next < before);
            before = next;
        }
        assert_eq!(restored, data);
        assert_eq!(fs::read(&path).unwrap(), data);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn replay_skips_partial_rows_without_splitting_utf8_and_keeps_small_logs() {
        assert_eq!(replay_tail(b"\x9f\x92\x1b[3\nready\r\n", true), b"ready\r\n");
        assert!(replay_tail(b"unfinished partial row", true).is_empty());
        let text = "Türkçe 😀\r\nready".as_bytes();
        assert_eq!(replay_tail(text, false), text);
        assert!(saved_terminal_replay(&std::env::temp_dir().join(id())).unwrap()["data"] == "");
    }

    #[test]
    fn copilot_command_queue_preserves_scope_and_identifies_the_final_request() {
        let draw = |queue: &str, target: &str, selected: usize| {
            let mut parser = vt100::Parser::new(26, 110, 0);
            let mut frame = format!("{queue}\r\n╭──────╮\r\n│ Run sample │\r\n│ ───── │\r\n│ ╭────╮ │\r\n│ │ {target} │ │\r\n│ ╰────╯ │\r\n│ Do you want to run this command? │\r\n");
            for (i, label) in ["Yes", "Yes, and remember this scope", "No (Esc)"].iter().enumerate() {
                let marker = if i + 1 == selected { '❯' } else { ' ' };
                frame.push_str(&format!("│ {marker} {}. {label} │\r\n", i + 1));
                if i == 1 { frame.push_str("│    for the sample only │\r\n"); }
            }
            frame.push_str("│ ↑/↓ to navigate · enter to select · esc to cancel │\r\n╰──────╯");
            parser.process(frame.as_bytes());
            let prompt = terminal_prompt(parser.screen(), "copilot").unwrap();
            assert_eq!(prompt.kind, "approval");
            assert!(!prompt.command.unwrap().pageable);
            let menu = prompt.menu.unwrap();
            assert_eq!(menu.selected, selected);
            assert!(menu.question.contains(target));
            assert_eq!(menu.descriptions[1], "for the sample only");
            menu.key
        };
        let remaining = "Permission request (1 remaining)";
        let first = draw(remaining, "echo one", 1);
        assert_eq!(first, draw(remaining, "echo one", 2));
        assert_ne!(first, draw(remaining, "echo two", 1));
        assert_ne!(first, draw("", "echo one", 1));
    }

    #[test]
    fn copilot_paged_approval_tracks_review_across_compact_and_wrapped_frames() {
        let mut parser = vt100::Parser::new(18, 90, 0);
        let mut previous = None;
        for (status, required) in [
            ("↓ 5 more lines below · pgdn/space to view before approving", true),
            ("↑ 4 above · ↓ 1 more line below · pgdn/space to view before approving", true),
            ("↑ 5 lines above · pgup to scroll up", false),
        ] {
            let frame = format!("\x1b[2J\x1b[H╭──────╮\r\n│ Test │\r\n│ │ echo example │ │\r\n│ {status} │\r\n│ Do you want to run this command? │\r\n│ ❯ 2. Yes, for this example │\r\n│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select · esc to │\r\n│ cancel │\r\n╰──────╯");
            parser.process(frame.as_bytes());
            assert_eq!(terminal_activity(parser.screen(), "copilot"), (Some("approval"), false, required));
            let prompt = terminal_prompt(parser.screen(), "copilot").unwrap();
            assert!(prompt.menu.is_none());
            let command = prompt.command.as_ref().unwrap();
            assert!(command.pageable && command.options.contains("❯ 2."));
            let key = prompt_keyboard_key(&prompt);
            assert_ne!(previous.replace(key.clone()), Some(key));
            for provider in ["claude", "codex", "gemini"] {
                assert!(terminal_prompt(parser.screen(), provider).is_none_or(|p| p.command.is_none()));
            }
        }
        parser.process(b"\r\nordinary output");
        assert!(terminal_prompt(parser.screen(), "copilot").is_none_or(|p| p.command.is_none()));
    }

    #[test]
    fn copilot_path_review_recognizes_compact_keys_and_keeps_unread_pages_locked() {
        let mut parser = vt100::Parser::new(24, 102, 0);
        let draw = |status:&str| format!(
            "\x1b[?2004h\x1b[2J\x1b[H[Current]  Sessions   Issues\r\n╭───────────╮\r\n\
             │ Allow path access │\r\n│ ────── │\r\n│ Command summary (automatic) │\r\n\
             │ ╭───────╮ │\r\n│ │ echo generated │ │\r\n│ │ ↑ 5 lines above · pgup to scroll up │ │\r\n\
             │ {status} │\r\n│  │\r\n│ Do you want to allow this? │\r\n│ 1. Yes │\r\n\
             │ ❯ 2. Yes, and remember these paths for this session │\r\n│ 3. No (Esc) │\r\n\
             │ ↑/↓ navigate · pgup/pgdn scroll · ctrl+e explain · enter select · esc cancel │\r\n╰───────────╯");
        for (status, required) in [
            ("↓ 10 more lines below · pgdn/space to view before approving", true),
            ("↑ 5 above · ↓ 5 more lines below · pgdn/space to view before approving", true),
            ("↑ 10 lines above · pgup to scroll up", false),
            ("↑ 10 lines above · pgup to scroll", true),
            ("↑ unrecognized · pgup to scroll up", true),
            ("", true),
        ] {
            parser.process(draw(status).as_bytes());
            assert_eq!(terminal_activity(parser.screen(),"copilot"), (Some("approval"),false,required));
            let prompt = terminal_prompt(parser.screen(),"copilot").unwrap();
            let command = prompt.command.unwrap();
            assert!(prompt.menu.is_none() && command.pageable);
            assert_eq!(command.disabled_keys.contains(&"confirm"),required);
            assert!(command.options.contains("❯ 2.") && command.body.contains("echo generated"));
        }
        let four = draw("↑ 10 lines above · pgup to scroll up")
            .replace("❯ 2.", "2.").replace("│ 3. No (Esc) │",
                "│ ❯ 3. No (Esc) │\r\n│ 4. Yes, always allow access to this folder in this directory │");
        parser.process(four.as_bytes());
        assert!(!terminal_prompt(parser.screen(),"copilot").unwrap().command.unwrap().disabled_keys.contains(&"down"));
        parser.process(four.replace("❯ 3.", "3.").replace("│ 4.", "│ ❯ 4.").as_bytes());
        assert!(terminal_prompt(parser.screen(),"copilot").unwrap().command.unwrap().disabled_keys.contains(&"down"));
        for partial in [
            draw("").replace("enter select", "enter explain"),
            draw("").replace("❯ 2.", "2."),
            draw("").replace("│ 1.", "│ ❯ 1."),
            draw("").replace("╰───────────╯",""),
        ] {
            parser.process(partial.as_bytes());
            let p = terminal_prompt(parser.screen(),"copilot").unwrap();
            assert!(p.menu.is_none() && unverified_command(&p, "copilot"));
        }
        parser.process("\r\n────────────\r\n❯ \r\n────────────\r\nInteractive · Manual Approval".as_bytes());
        assert!(provider_prompt_ready(parser.screen(),"copilot"));
    }

    #[test]
    fn copilot_clipped_review_cannot_offer_generic_confirmation() {
        let mut parser = vt100::Parser::new(12, 100, 0);
        let tail = "│ ↓ 1 more line below · pgdn/space to view before approving │\r\n│ Do you want to run this command? │\r\n│ ❯ 1. Yes │\r\n│ 2. No │\r\n│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select · esc to cancel │\r\n╰──────╯";
        parser.process(format!("│ │ echo generated │ │\r\n{tail}").as_bytes());
        let prompt = terminal_prompt(parser.screen(), "copilot").unwrap();
        assert!(prompt.menu.is_none());
        assert!(prompt.command.is_some_and(|c| c.pageable && c.review_required));
        parser.process(format!("\x1b[2J\x1b[H{tail}").as_bytes());
        let clipped = terminal_prompt(parser.screen(), "copilot").unwrap();
        assert!(clipped.menu.is_none() && unverified_command(&clipped, "copilot"));
        let mut tiny = vt100::Parser::new(5, 100, 0);
        tiny.process(tail.replace("│ 2. No", "│ 2. Yes, for this session │\r\n│ 3. No").as_bytes());
        let options_only = terminal_prompt(tiny.screen(), "copilot").unwrap();
        assert!(!options_only.text.contains("Do you want"));
        assert!(options_only.menu.is_none() && unverified_command(&options_only, "copilot"));
    }

    #[test]
    fn copilot_radio_path_permissions_remain_visible_without_guessing_a_selected_scope() {
        let mut parser=vt100::Parser::new(30,120,0);
        let dialog="\x1b[?2004h\x1b[2J\x1b[H╭─────────────────────────╮\r\n│ C:\\generated\\attachments\\sample\r\n╰─────────────────────────╯\r\nDo you want to allow this?\r\n○ Yes\r\n○ Yes, and remember this path for this session\r\n○ Yes, allow Copilot to read files in the listed directory for this session\r\n○ No (Esc)";
        parser.process(dialog.as_bytes());
        let prompt=terminal_prompt(parser.screen(),"copilot").unwrap();
        assert_eq!(prompt.kind,"approval");assert!(prompt.menu.is_none());
        assert!(prompt.text.contains("C:\\generated\\attachments\\sample"));
        let first=prompt_keyboard_key(&prompt);
        parser.process(dialog.replace("sample","next-scope").as_bytes());
        assert_ne!(first,prompt_keyboard_key(&terminal_prompt(parser.screen(),"copilot").unwrap()));
        for broken in [dialog.replace("sample","…"),dialog.replace("○ No (Esc)",""),dialog.replace("○ Yes\r\n","○ Unknown grant\r\n")] {
            parser.process(broken.as_bytes());
            let rows=parser.screen().rows(0,120).collect::<Vec<_>>();
            assert!(copilot_path_permission(parser.screen(),&rows,0,30).is_none());
        }
    }

    #[test]
    fn codex_single_field_mcp_approval_is_actionable_without_widening_scope() {
        let mut parser=vt100::Parser::new(30,140,0);
        let header="Allow the workflow MCP server to run tool \"verification_request\"?";
        let show=|parser:&mut vt100::Parser,selected:usize,arg:&str,field:&str,heading:&str| {
            let options=[("Allow","Run the tool and continue."),
                ("Allow for this session","Run the tool and remember this choice for this session."),
                ("Always allow","Run the tool and remember this choice for future requests."),
                ("Cancel","Cancel this tool call")];
            let body=options.iter().enumerate().map(|(index,(label,description))|
                format!("{} {}. {label}  {description}",if selected==index+1 {"›"}else{" "},index+1))
                .collect::<Vec<_>>().join("\r\n");
            parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H{field}\r\n{heading}\r\n\r\noperation: {arg}\r\n\r\n{body}\r\nenter to submit | esc to cancel").as_bytes());
            terminal_prompt(parser.screen(),"codex").unwrap()
        };
        let first=show(&mut parser,1,"sample-A","Field 1/1",header);
        assert_eq!(first.kind,"approval");
        let a=first.menu.unwrap();
        assert_eq!(a.choices,["Allow","Allow for this session","Always allow","Cancel"]);
        assert_eq!(a.descriptions[0],"Run the tool and continue.");
        assert!(a.question.contains("sample-A"));
        let moved=show(&mut parser,2,"sample-A","Field 1/1",header).menu.unwrap();
        assert_eq!(moved.key,a.key,"selection moves keep the same exact request identity");
        assert_ne!(show(&mut parser,1,"sample-B","Field 1/1",header).menu.unwrap().key,a.key);
        assert!(show(&mut parser,1,"sample-A","Field 1/2",header).menu.is_none());
        assert!(show(&mut parser,1,"sample-A","",header).menu.is_none());
        assert!(show(&mut parser,1,"sample…","Field 1/1",header).menu.is_none());
        let wrapped="Allow the workflow MCP server to\r\nrun tool \"verification_request\"?";
        assert!(show(&mut parser,1,"sample-A","Field 1/1",wrapped).menu.is_some());
        show(&mut parser,1,"sample-A","Field 1/1",header);
        let original=parser.screen().contents();
        for altered in [
            original.replace("Allow for this session","Allow for this project"),
            original.replace("1. Allow  ","1. Allow permanently  "),
            original.replace("1. Allow  ","1. Allow\n  permanently  "),
            original.replace("enter to submit | esc to cancel","")
                .replace("operation: sample-A","operation: sample-A\nenter to submit | esc to cancel"),
        ] {
            parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H{}",altered.replace('\n',"\r\n")).as_bytes());
            assert!(terminal_prompt(parser.screen(),"codex").unwrap().menu.is_none(),"unknown scopes and argument text never authorize a shortcut");
        }
        show(&mut parser,1,"sample-A","Field 1/1",header);
        parser.process("\r\n› Ask Codex to do anything\x1b[14;3H".as_bytes());
        // Re-render a returned ordinary composer at a deterministic row.
        parser.process(b"\x1b[20;1H\x1b[J");
        parser.process("› Ask Codex to do anything\x1b[20;3H".as_bytes());
        assert!(terminal_prompt(parser.screen(),"codex").is_none());
    }
    #[test]
    fn cropped_mcp_approval_still_appears_but_never_guesses_missing_options() {
        let mut parser=vt100::Parser::new(12,100,0);
        parser.process("\x1b[?2004hField 1/1\r\nAllow the workflow MCP server to run tool \"verification_request\"?\r\n\r\noperation: sample\r\n› 1. Allow  Run the tool and continue.\r\n  2. Allow for this session".as_bytes());
        let prompt=terminal_prompt(parser.screen(),"codex").unwrap();
        assert_eq!(prompt.kind,"approval");
        assert!(prompt.text.contains("verification_request"));
        assert!(prompt.menu.is_none());
    }
    #[test]
    fn historical_mcp_wording_does_not_override_a_current_codex_composer() {
        let heading="Allow the workflow MCP server to run tool \"verification_request\"?";
        for draft in [CODEX_EMPTY_PROMPT,"Generated next request","1. Generated numbered request","Generated first line\r\n  Quoted MCP wording:","Generated first line\r\n  Allow the workflow MCP server to run tool \"verification_request\"?","1. Generated request\r\n  2. Generated continuation"] {
            let mut parser=vt100::Parser::new(24,120,0);
            parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H{heading}\r\nPrevious response finished.\r\n› {draft}").as_bytes());
            assert!(terminal_prompt(parser.screen(),"codex").is_none(),"historical or quoted MCP text must not become a live form");
            if draft==CODEX_EMPTY_PROMPT {
                parser.process(b"\x1b[3;3H");
                assert!(provider_prompt_ready(parser.screen(),"codex"));
            }
        }
        for last_choice in ["Allow for this session","Allow for this project"] {
            let mut parser=vt100::Parser::new(12,100,0);
            parser.process(format!("\x1b[?2004hField 1/1\r\n{heading}\r\noperation: generated\r\n  1. Allow\r\n› 2. {last_choice}").as_bytes());
            let prompt=terminal_prompt(parser.screen(),"codex").unwrap();
            assert_eq!(prompt.kind,"approval");
            assert!(prompt.menu.is_none(),"clipped or unfamiliar current MCP forms remain read-only");
        }
    }
    #[test]
    fn unknown_tool_approval_enter_is_not_a_new_development_message_for_any_provider() {
        for provider in ["codex","claude","copilot"] {
            let mut parser = vt100::Parser::new(24,80,0);
            parser.process("\x1b[?2004hWorkflow tool: verification_propose\r\n› 1. Allow once\r\n  2. Deny\r\nConfirm selection\x1b[2;5H".as_bytes());
            // No known English permission heading/footer. This was previously
            // mistaken for ordinary input solely because the composer wasn't empty.
            assert!(terminal_prompt(parser.screen(),provider).is_none());
            for input in [b"\r".as_slice(),b"1\r",b"\x1b[6n",b"\x1b[I"] {
                assert!(!terminal_submits_message(parser.screen(),provider,input,false,0),"{provider}");
            }
        }
    }
    #[test]
    fn only_actual_composer_submissions_revoke_verification() {
        for provider in ["codex","claude","copilot"] {
            let mut parser=vt100::Parser::new(24,80,0);
            if provider=="codex" {
                parser.process(b"\x1b[?2004h\x1b[2J\x1b[H> Change the API");
            } else {
                let footer=if provider=="claude" {"? for shortcuts"} else {"Interactive · Manual Approval"};
                parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H─────────\r\n❯ Change the API\r\n─────────\r\n{footer}").as_bytes());
            }
            assert!(terminal_submits_message(parser.screen(),provider,b"\r",true,1),"{provider}");
            assert!(!terminal_submits_message(parser.screen(),provider,b"\x1b[200~notes\x1b[201~",true,1));
        }
        let mut wrapped=vt100::Parser::new(24,24,0);
        wrapped.process("\x1b[?2004h› Change the API and its regression tests".as_bytes());
        assert!(terminal_submits_message(wrapped.screen(),"codex",b"\r",true,1));
    }
    #[test]
    fn menu_text_never_supplies_input_provenance_and_numbered_messages_remain_messages() {
        for provider in ["codex","claude","copilot"] {
            let mut input=TerminalInput {writer:Box::new(Vec::<u8>::new()),revision:0,
                chat_pasting:false,chat_pending:false,terminal_slash:false,thread_uncertain:false,
                answered_prompt:None,pending_command_navigation:None,ordinary_draft:false,ordinary_chars:0,ordinary_clear_revision:None,recoverable_draft:None,verification_draft:None};
            for choice in ["Allow once","Yalnızca bu kez izin ver","1. Allow once"] {
                let mut menu=vt100::Parser::new(24,80,0);
                menu.process(format!("\x1b[?2004hWorkflow tool\r\n› {choice}\r\nConfirm selection\x1b[2;5H").as_bytes());
                assert!(!input.records_message_submission(menu.screen(),provider,b"\r"),"{provider}: {choice}");
            }
            let show = |draft:&str| if provider=="codex" {
                format!("\x1b[?2004h\x1b[2J\x1b[H› {}{}",if draft.is_empty(){CODEX_EMPTY_PROMPT}else{draft},if draft.is_empty(){"\x1b[1;3H"}else{""})
            } else {
                let footer=if provider=="claude" {"? for shortcuts"}else{"Interactive · Manual Approval"};
                format!("\x1b[?2004h\x1b[2J\x1b[H─────────\r\n❯ {draft}\r\n─────────\r\n{footer}")
            };
            let mut composer=vt100::Parser::new(24,80,0);
            composer.process(show("").as_bytes());
            assert!(!input.records_message_submission(composer.screen(),provider,b"1. Update the API"));
            composer.process(show("1. Update the API").as_bytes());
            assert!(input.records_message_submission(composer.screen(),provider,b"\r"),"{provider}");
            assert!(!input.ordinary_draft);
            composer.process(show("").as_bytes());
            assert!(!input.records_message_submission(composer.screen(),provider,b"\x1b[A"));
            composer.process(show("Recalled development request").as_bytes());
            assert!(input.records_message_submission(composer.screen(),provider,b"\r"),"{provider} history recall");
            for erase in [b"\x08".as_slice(), b"\x15"] {
                composer.process(show("").as_bytes());
                assert!(!input.records_message_submission(composer.screen(),provider,b"x"));
                composer.process(show("x").as_bytes());
                assert!(!input.records_message_submission(composer.screen(),provider,erase));
                composer.process(show("").as_bytes());
                assert!(!input.records_message_submission(composer.screen(),provider,b"\r"),"{provider} erased draft");
            }
            for erase in [b"\x1b[3~".as_slice(),b"\x15"] {
                composer.process(show("").as_bytes());
                input.records_message_submission(composer.screen(),provider,b"x");
                composer.process(show("x").as_bytes());
                input.records_message_submission(composer.screen(),provider,erase);
                // Delete can be a no-op at the end; Ctrl-U may leave a suffix.
                composer.process(show("x").as_bytes());
                assert!(input.records_message_submission(composer.screen(),provider,b"\r"),"{provider} remaining draft");
            }
        }
    }
    #[test]
    fn gemini_login_new_and_resume_are_non_prompting() {
        let sid = id();
        let old = id();
        let session = json!({"id":sid,"provider":"gemini","model":"flash","approvalMode":"plan"});
        assert_eq!(provider_arguments(&session, None).unwrap(),
            ["--session-id",&sid,"--model","flash","--approval-mode","plan"]);
        assert_eq!(provider_arguments(&session,Some(&old)).unwrap(),
            ["--resume",&old,"--model","flash","--approval-mode","plan"]);
        assert!(login_arguments("gemini").is_empty());
    }

    #[test]
    fn gemini_resume_uses_a_single_visual_caret_when_conpty_parks_cursor() {
        let caret = "\x1b[7m \x1b[27m";
        for (status, input, ready) in [
            ("Shift+Tab to accept edits", format!("{caret} Type your message or @path/to/file"), true),
            ("", "  Type your message or @path/to/file".into(), false),
            ("", format!("{caret}{caret} Type your message or @path/to/file"), false),
            ("", format!("draft{caret}"), false),
            ("Thinking... (esc to cancel)", format!("{caret} Type your message or @path/to/file"), false),
        ] {
            let mut parser = vt100::Parser::new(36,120,0);
            parser.process(format!("\x1b[?2004h{status}\r\n──────────\r\n > {input}\r\n──────────\r\nworkspace (/directory) sandbox /model\x1b[36;120H").as_bytes());
            assert_eq!(provider_prompt_ready(parser.screen(), "gemini"), ready);
        }
    }

    #[test]
    fn gemini_requires_editor_focus_and_rejects_busy_or_overlaid_prompts() {
        let placeholder = "  Type your message or @path/to/file";
        for (status, draft, position, ready) in [
            ("Shift+Tab to accept edits",placeholder,"3;4",true),
            ("Thinking... (esc to cancel, 4s)",placeholder,"3;4",false),
            ("",placeholder,"7;1",false),
            ("", "existing draft","3;15",false),
            ("","Type your message or @path/to/file","3;40",false),
        ] {
            for (top,bottom) in [("▄▄▄▄▄▄▄▄▄","▀▀▀▀▀▀▀▀▀"),("─────────","─────────")] {
            let mut parser = vt100::Parser::new(24,100,0);
            parser.process(format!("\x1b[?2004h{status}\r\n{top}\r\n > {draft}\r\n{bottom}\r\nworkspace (/directory) sandbox /model\x1b[{position}H").as_bytes());
            assert_eq!(provider_prompt_ready(parser.screen(),"gemini"),ready);
            parser.process(b"\x1b[?2004l");
            assert!(!provider_prompt_ready(parser.screen(),"gemini"));
            }
        }
    }

    #[test]
    fn claude_effort_is_scoped_to_new_and_resumed_provider_processes() {
        let session = json!({"id":"sample","provider":"claude","model":"sample-model","effort":"high"});
        for conversation in [None, Some("sample-conversation")] {
            let args = provider_arguments(&session, conversation).unwrap();
            assert!(args.windows(2).any(|pair| pair == ["--effort", "high"]));
        }
        let default = provider_arguments(&json!({"id":"sample","provider":"claude"}), None).unwrap();
        assert!(!default.iter().any(|arg| arg == "--effort"));
    }
    #[test]
    fn copilot_effort_is_scoped_to_new_and_resumed_provider_processes() {
        let session = json!({"id":"sample","provider":"copilot","model":"sample-model","effort":"high"});
        for conversation in [None, Some("sample-conversation")] {
            let args = provider_arguments(&session, conversation).unwrap();
            assert!(args.windows(2).any(|pair| pair == ["--effort", "high"]));
            assert!(!args.iter().any(|arg| arg.starts_with("--allow-all")));
        }
        let default = provider_arguments(&json!({"id":"sample","provider":"copilot"}), None).unwrap();
        assert!(!default.iter().any(|arg| arg == "--effort"));
    }
    #[test]
    fn notifications_require_a_new_codex_footer_per_submission_even_when_durations_match() {
        let mut parser = vt100::Parser::new(12, 100, 0);
        let mut completion = CodexCompletion::default();
        parser.process(
            "\x1b[?2004h─ Worked for 1s ───\r\n› Ask Codex to do anything\x1b[2;3H".as_bytes(),
        );
        assert!(!completion.observe(1, b"cursor redraw", parser.screen()));
        assert!(!completion.observe(1, b"Work", parser.screen()));
        assert!(completion.observe(1, b"ed for 1s", parser.screen()));
        assert!(!completion.observe(2, b"cursor redraw", parser.screen()));
        assert!(completion.observe(2, b"Worked for 1s", parser.screen()));
        parser.process("\x1b[2J\x1b[H─ Worked for 1s ───\r\n› Next task\r\n› Ask Codex to do anything\x1b[3;3H".as_bytes());
        assert!(!completion.observe(3, b"Worked for 1s", parser.screen()));
    }
    #[test]
    fn chat_submission_frames_multiline_text_once_and_rejects_terminal_commands() {
        #[cfg(windows)]
        let expected = "\x1b[200~First\x1b[201~\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_\x1b[200~second\x1b[201~";
        #[cfg(not(windows))]
        let expected = "\x1b[200~First\nsecond\x1b[201~";
        assert_eq!(chat_input("First\r\nsecond").unwrap(), expected);
        for invalid in [
            "",
            " \n",
            " /model",
            "\t!dir",
            "injected\x1b[201~",
            "bypass\rnewline",
        ] {
            assert!(chat_input(invalid).is_err(), "{invalid:?}");
        }
    }
    #[test]
    fn chat_requires_an_idle_bracketed_codex_composer() {
        let mut parser = vt100::Parser::new(10, 100, 0);
        parser.process("› Ask Codex to do anything\x1b[1;3H".as_bytes());
        assert!(!codex_prompt_ready(parser.screen()));
        parser.process(b"\x1b[?2004h");
        assert!(codex_prompt_ready(parser.screen()));
        parser.process(b"\x1b[2;1HWorking (esc to interrupt)\x1b[1;3H");
        assert!(!codex_prompt_ready(parser.screen()));
        parser.process(
            "\x1b[2J\x1b[H• Working (3s · esc to interrupt)\r\n› Ask Codex to do anything\x1b[2;3H"
                .as_bytes(),
        );
        assert!(!codex_prompt_ready(parser.screen()));
        parser.process("\x1b[2J\x1b[H› /resume".as_bytes());
        assert_eq!(
            codex_composer_text(parser.screen()).as_deref(),
            Some("/resume")
        );
    }

    #[test]
    fn delayed_clear_frames_cannot_acknowledge_a_newer_terminal_key() {
        for provider in ["codex","claude","copilot"] {
            let terminal=memory_terminal(provider);
            let mut input=terminal.input.lock().unwrap();
            let mut parser=vt100::Parser::new(20,120,0);
            let show=|parser:&mut vt100::Parser,draft:&str| {
                let content=if provider=="codex" {
                    if draft.is_empty(){"› Ask Codex to do anything\x1b[1;3H".to_owned()}
                    else {format!("› {draft}")}
                } else {
                    let footer=if provider=="claude" {"shift+tab to cycle"} else {"Interactive · Manual Approval"};
                    format!("────────────────────────────────────────\r\n❯ {draft}\r\n────────────────────────────────────────\r\n{footer}")
                };
                parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H{content}").as_bytes());
            };
            let key=|input:&mut TerminalInput,screen:&vt100::Screen,data:&[u8]| {
                input.records_message_submission(screen,provider,data);
                input.write(data).unwrap();
            };
            show(&mut parser,"");
            key(&mut input,parser.screen(),b"x");
            key(&mut input,parser.screen(),b"\x1b[3~");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(input.ordinary_draft,"{provider} forward Delete cannot acknowledge a first echo that is still pending");
            show(&mut parser,"x");
            key(&mut input,parser.screen(),b"\x17");
            key(&mut input,parser.screen(),b"y");
            show(&mut parser,"");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(input.ordinary_draft,"{provider} an older empty frame cannot acknowledge y");
            show(&mut parser,"y");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(input.ordinary_draft);
            key(&mut input,parser.screen(),b"\x17");
            show(&mut parser,"");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(!input.ordinary_draft,"{provider} latest explicit clearing restores readiness");
            key(&mut input,parser.screen(),b"two words");
            show(&mut parser,"two words");
            key(&mut input,parser.screen(),b"\x17");
            show(&mut parser,"two ");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(input.ordinary_draft,"{provider} deleting only one word preserves the remaining draft");
            key(&mut input,parser.screen(),b"\x0b");
            show(&mut parser,"");
            input.reconcile_ordinary_draft(parser.screen(),provider);
            assert!(!input.ordinary_draft);
            for recall in [b"\x1b[A".as_slice(), b"/"] {
                input.records_message_submission(parser.screen(),provider,recall);
                input.write_from_terminal(recall,true,None).unwrap();
                assert!(input.terminal_slash);
                show(&mut parser,"/help");
                input.records_message_submission(parser.screen(),provider,b"\x15");
                input.write_from_terminal(b"\x15",false,Some("/help")).unwrap();
                input.reconcile_ordinary_draft(parser.screen(),provider);
                assert!(input.terminal_slash);
                show(&mut parser,"");
                input.reconcile_ordinary_draft(parser.screen(),provider);
                assert!(!input.terminal_slash && !input.ordinary_draft,"{provider}");
            }
        }
    }

    #[test]
    fn compact_copilot_editor_requires_current_tab_full_frame_and_no_overlay() {
        let make = |header:&str, draft:&str, footer:&str| {
            let mut p = vt100::Parser::new(16, 40, 0);
            let line = "─".repeat(38);
            p.process(format!("\x1b[?2004h{header}\r\n{line}\r\n❯ {draft}\r\n{line}\r\n{footer}").as_bytes());
            p
        };
        let current = "[Current]  Sessions   Issues  →";
        let footer = "Interactive               sample-model";
        let idle = make(current,"",footer);
        assert!(provider_prompt_ready(idle.screen(),"copilot"));
        for other in ["claude","gemini","codex"] {
            assert!(!provider_prompt_ready(idle.screen(),other));
        }
        let draft = make(current,"sample",footer);
        assert_eq!(terminal_composer_draft(draft.screen(),"copilot").as_deref(),Some("sample"));
        for screen in [draft, make("Current  [Sessions]  Issues", "", footer),
            make(current, "", "Interactive"), make(current, "", "Interactive  esc interrupt"),
            make(current, "", "Interactive  sample-model\r\nEnter to confirm"),
            make(current, "", "Interactive · Manual Approval\r\n↑/↓ navigate · enter select · esc cancel"),
        ] {
            assert!(!provider_prompt_ready(screen.screen(),"copilot"));
        }
    }

    #[test]
    fn copilot_padded_footer_still_requires_an_idle_empty_editor() {
        for (draft, extra, ready) in [("", "", true), ("a", "", false), ("", "Esc   to interrupt", false)] {
            let mut p = vt100::Parser::new(12, 80, 0);
            p.process(format!("\x1b[?2004h─────────\r\n❯ {draft}\r\n─────────\r\nInteractive · Manual   \u{a0}Approval {extra}").as_bytes());
            assert_eq!(native_prompt_ready(p.screen(), "copilot"), ready);
        }
    }

    #[test]
    fn only_claude_quota_accepts_a_plain_quoted_suggestion() {
        let show = |body: &str, footer: &str| {
            let mut parser = vt100::Parser::new(36, 120, 0);
            let rule = "─".repeat(40);
            parser.process(format!("\x1b[?2004h{rule}\x1b[m\r\n❯ {body}\x1b[K\r\n{rule}\r\n{footer}").as_bytes());
            parser
        };
        let footer = "⚠ Transcript saving is off — CLAUDE_CODE_SKIP_PROMPT_HISTORY is set\r\n⏵⏵ auto mode on (shift+tab to cycle)";
        let hint = r#"Try "fix lint errors""#;
        for body in [hint, r#"Try "explain this function""#] {
            let p = show(body, footer);
            assert!(probe_prompt_ready(p.screen(), "claude"));
            assert!(!provider_prompt_ready(p.screen(), "claude"));
            assert!(!native_prompt_ready(p.screen(), "claude"));
            assert_eq!(terminal_composer_draft(p.screen(), "claude").as_deref(), Some(body));
        }
        for body in [
            "merhaba", "Try a small change", "Try \"unfinished", "Try \"\"",
            "Try \"first\r\nsecond\"", "Try \"one\" and \"two\"", "Try \"one\" extra",
        ] {
            assert!(!probe_prompt_ready(show(body, footer).screen(), "claude"), "{body:?}");
        }
        for blocked in [
            "Esc to cancel", "Enter to confirm", "Sign in to continue", "Esc to interrupt",
            "Question 1/1\r\nChoose one?\r\n❯ 1. One\r\n  2. Two\r\nEnter to select",
            "Approval required\r\n❯ 1. Yes\r\n  2. No",
        ] {
            let p = show(hint, &format!("{footer}\r\n{blocked}"));
            assert!(!probe_prompt_ready(p.screen(), "claude"), "{blocked}");
        }
        assert!(!probe_prompt_ready(show(hint, "Loading").screen(), "claude"));
        for provider in ["codex", "copilot", "gemini"] {
            for body in [hint, "", "merhaba"] {
                let p = show(body, "Interactive · Manual Approval · shift+tab to cycle");
                assert_eq!(probe_prompt_ready(p.screen(), provider), provider_prompt_ready(p.screen(), provider), "{provider}");
            }
        }
    }

    #[test]
    fn native_input_hints_are_not_drafts_but_typed_text_and_overlays_still_block_input() {
        for (provider, footer) in [("claude","shift+tab to cycle"),("claude","? for shortcuts"),("copilot","Interactive · Manual Approval")] {
            let show=|body:&str,tail:&str|format!("\x1b[?2004h\x1b[2J\x1b[H────────────────────────────────────────\r\n❯ {body}\r\n────────────────────────────────────────\r\n{tail}");
            let mut parser=vt100::Parser::new(16,100,0);
            parser.process(show("\x1b[2mTry a small change\x1b[22m",footer).as_bytes());
            assert!(native_prompt_ready(parser.screen(),provider),"{provider} faint suggested input");
            assert_eq!(terminal_composer_draft(parser.screen(),provider).as_deref(),Some(""));
            let history="Would you like to run the following command?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel\r\n";
            let framed=show("\x1b[2mTry a small change\x1b[22m",footer);
            parser.process(framed.replace("\x1b[H",&format!("\x1b[H{history}")).as_bytes());
            assert!(provider_prompt_ready(parser.screen(),provider),"{provider} answered approval above a valid hinted composer");
            parser.process("\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\nEnter to confirm - Esc to cancel".as_bytes());
            assert!(!provider_prompt_ready(parser.screen(),provider));
            assert!(terminal_prompt(parser.screen(),provider).is_some(),"a real new approval below the hint remains visible");
            for draft in ["Try a small change","\x1b[90mTry a small change\x1b[39m","Try \x1b[2ma small change\x1b[22m","\x1b[2mActual typed request\x1b[22m"] {
                parser.process(show(draft,footer).as_bytes());
                assert!(!native_prompt_ready(parser.screen(),provider),"{provider} actual or ambiguous draft is preserved");
                assert!(terminal_composer_draft(parser.screen(),provider).is_some_and(|text|!text.is_empty()));
            }
            for blocked in ["Esc to cancel","esc to interrupt","Question 1/1 · Enter to select"] {
                parser.process(show("\x1b[2mTry a small change\x1b[22m",&format!("{footer} · {blocked}")).as_bytes());
                assert!(!native_prompt_ready(parser.screen(),provider),"{provider} blocked prompt");
            }
        }
    }

    #[test]
    fn answered_permission_history_does_not_become_live_again_while_pasting() {
        for provider in ["codex", "claude", "copilot"] {
            let history = "Would you like to run the following command?\r\n$ printf generated\r\n❯ 1. Yes, proceed\r\n  2. No\r\nEnter to confirm - Esc to cancel\r\n";
            for draft in ["Generated follow-up with Türkçe text", "1. Generated Türkçe note", "Generated first line\r\n  Türkçe second line"] {
                let composer = if provider == "codex" {
                    format!("› {draft}")
                } else {
                    format!("─────────\r\n❯ {draft}\r\n─────────\r\n{}", if provider == "claude" {"? for shortcuts"} else {"Interactive · Manual Approval"})
                };
                let mut parser = vt100::Parser::new(24, 120, 0);
                parser.process(format!("\x1b[?2004h\x1b[2J\x1b[H{history}{composer}").as_bytes());
                assert!(terminal_prompt(parser.screen(), provider).is_none(), "{provider}: answered history must stay historical after the composer receives a draft");
                parser.process("\r\nApproval required\r\n❯ 1. Yes\r\n  2. No\r\nEnter to confirm - Esc to cancel".as_bytes());
                assert!(terminal_prompt(parser.screen(), provider).is_some(), "{provider}: a new approval below the filled composer must still block submission");
            }
        }
    }

    #[test]
    fn live_permission_selection_is_not_a_numbered_composer() {
        for provider in ["codex","claude","copilot"] {
            for footer in ["", "Enter to confirm - Esc to cancel"] {
                for selected in [1,2] {
                    for row in [3,4] {
                        let mut parser=vt100::Parser::new(24,120,0);
                        let choices=if selected==1 {"› 1. Yes, proceed\r\n  2. No"} else {"  1. Yes, proceed\r\n› 2. No"};
                        parser.process(format!("\x1b[?2004h\x1b[2J\x1b[HWould you like to run the following command?\r\n$ printf generated\r\n{choices}\r\n{footer}\x1b[{row};18H").as_bytes());
                        assert!(terminal_prompt(parser.screen(),provider).is_some(),"{provider}: a caret on either selected approval option must not hide its question");
                        assert!(!provider_prompt_ready(parser.screen(),provider));
                    }
                }
            }
        }
    }

    #[test]
    fn footerless_permission_descriptions_and_wraps_keep_the_last_choice_visible() {
        for provider in ["codex","claude","copilot"] {
            for width in [44,120] {
                let mut parser=vt100::Parser::new(30,width,0);
                parser.process("\x1b[?2004h\x1b[2J\x1b[HWould you like to run the following command?\r\n$ printf generated\r\n  1. Yes, proceed\r\n     Run the generated command once.\r\n  2. Yes, and remember this generated command for the current session\r\n     Keep the selection limited to this session.\r\n› 3. No".as_bytes());
                assert!(terminal_prompt(parser.screen(),provider).is_some(),"{provider}: descriptions and VT wraps must not hide a selected No");
                assert!(!provider_prompt_ready(parser.screen(),provider));
            }
        }
    }

    #[test]
    fn chat_ignores_activity_phrases_in_history_and_drafts() {
        let mut parser = vt100::Parser::new(10, 100, 0);
        parser.process(
            "\x1b[?2004hThe message says update available\r\n› Ask Codex to do anything\x1b[2;3H"
                .as_bytes(),
        );
        assert!(codex_prompt_ready(parser.screen()));
        let draft = "Explain why it says do you trust";
        parser.process(format!("\x1b[2;1H\x1b[2K› {draft}").as_bytes());
        assert!(codex_draft_visible(parser.screen(), draft, 0));

        parser.process(
            format!("\x1b[2J\x1b[HAn update available\r\n─────────\r\n❯ {draft}\r\n─────────\r\nmanual approval")
                .as_bytes(),
        );
        assert!(provider_composer(parser.screen()).is_some_and(|(actual, _)| actual == draft));
        parser.process(b" \x1b[6;1HEsc to cancel");
        assert!(provider_composer(parser.screen()).is_none());
    }

    #[test]
    fn activity_ignores_help_and_history_words_but_keeps_live_requests() {
        for provider in ["codex", "claude", "copilot"] {
            let mut parser = vt100::Parser::new(24, 110, 0);
            let ready = match provider {
                "codex" => "› Ask Codex to do anything\x1b[5;3H",
                "claude" => "─────────\r\n❯ \r\n─────────\r\n? for shortcuts",
                _ => "─────────\r\n❯ \r\n─────────\r\nInteractive · Manual Approval",
            };
            parser.process(format!("\x1b[?2004h/permissions - configure permissions\r\nA reply discussing approval and izin.\r\nWorked for 1s\r\n\r\n{ready}").as_bytes());
            assert_eq!(terminal_activity(parser.screen(), provider), (None, true, false));
            parser.process(b"\x1b[2J\x1b[HWould you like to run the following command?\r\n$ printf synthetic\r\n> 1. Yes\r\n  2. No\r\nEnter to confirm - Esc to cancel");
            assert_eq!(terminal_activity(parser.screen(), provider), (Some("approval"), false, false));
            parser.process(b"\x1b[2J\x1b[HQuestion 1/1\r\nChoose a format\r\n> 1. CSV\r\n  2. JSON\r\nEnter to submit answer");
            assert_eq!(terminal_activity(parser.screen(), provider), (Some("question"), false, false));
        }
    }

    #[test]
    fn chat_distinguishes_live_requests_and_old_terminal_output() {
        for provider in ["codex", "claude", "copilot"] {
            let approval = "\x1b[?2004hWould you like to run the following command?\r\nRead build notes\r\n› 1. Yes\r\n  2. No\r\nEnter to confirm · Esc to cancel";
            let mut parser = vt100::Parser::new(14, 100, 0);
            parser.process(approval.as_bytes());
            let prompt = terminal_prompt(parser.screen(), provider).unwrap();
            assert_eq!(prompt.kind, "approval");
            assert!(prompt.text.contains("Read build notes"));
            let composer = match provider {
                "codex" => "\r\n› Ask Codex to do anything\x1b[6;3H",
                "claude" => "\r\n─────────\r\n❯ \r\n─────────\r\n? for shortcuts",
                _ => "\r\n─────────\r\n❯ \r\n─────────\r\nInteractive · Manual Approval",
            };
            parser.process(composer.as_bytes());
            assert!(terminal_prompt(parser.screen(), provider).is_none());
            assert!(provider_prompt_ready(parser.screen(), provider));

            parser.process("\x1b[2J\x1b[HQuestion 1/1 (1 unanswered)\r\nWhich format should we use?\r\n› 1. CSV\r\n  2. JSON\r\nEnter to submit answer · Esc to interrupt".as_bytes());
            let prompt = terminal_prompt(parser.screen(), provider).unwrap();
            assert_eq!(prompt.kind, "question");
            assert!(prompt.text.contains("Which format"));
            assert!(!provider_prompt_ready(parser.screen(), provider));

            parser.process("\x1b[2J\x1b[HThe guide says:\r\nWould you like to run a command?\r\n1. Yes\r\n2. No\r\nWorking…".as_bytes());
            assert!(terminal_prompt(parser.screen(), provider).is_none());
        }
    }

    #[test]
    fn wrapped_questions_remain_visible_without_guessing_choices_for_every_provider() {
        for provider in ["codex", "claude", "copilot"] {
            let mut parser = vt100::Parser::new(30, 24, 0);
            parser.process("\x1b[?2004hQuestion 1/1\r\nWhich change?\r\n❯ 1. Only one\r\n  2. Everything\r\nTab/arrow keys to navigate questions · Enter to select".as_bytes());
            assert!(!native_prompt_ready(parser.screen(), provider));
            let preview = wrapped_question_preview(parser.screen(), provider).unwrap();
            assert!(preview.text.contains("Which change?"));
            assert!(preview.menu.is_none());
            assert!(preview.text.contains("Enter to select"));
        }
    }

    #[test]
    fn question_overlays_block_empty_composers_for_every_provider() {
        for provider in ["codex", "claude", "copilot"] {
            let mut parser = vt100::Parser::new(30, 32, 0);
            let composer = match provider {
                "codex" => "› Ask Codex to do anything\r\n",
                "claude" => "─────────\r\n❯ \r\n─────────\r\n? for shortcuts\r\n",
                _ => "─────────\r\n❯ \r\n─────────\r\nInteractive · Manual Approval\r\n",
            };
            parser.process(format!("\x1b[?2004h{composer}Question 1/1\r\nChoose where?\r\n❯ 1. Only one\r\n  2. All\r\nTab/arrow keys to navigate questions · Enter to select").as_bytes());
            if provider == "codex" {
                parser.process(b"\x1b[1;3H");
            }
            assert!(!native_prompt_ready(parser.screen(), provider), "{provider}");
            assert!(wrapped_question_preview(parser.screen(), provider).is_some());
        }
    }

    #[test]
    fn approval_below_the_copilot_composer_prevents_chat_submission() {
        let mut parser = vt100::Parser::new(14, 100, 0);
        parser.process("\x1b[?2004h─────────\r\n❯ \r\n─────────\r\nInteractive · Manual Approval\r\nApproval required\r\n❯ 1. Yes\r\n  2. No".as_bytes());
        assert!(native_prompt_ready(parser.screen(), "copilot"));
        assert!(!provider_prompt_ready(parser.screen(), "copilot"));
        assert_eq!(
            terminal_prompt(parser.screen(), "copilot").unwrap().kind,
            "approval"
        );
    }

    #[test]
    fn approval_choices_require_a_recognized_visible_target() {
        let mut parser = vt100::Parser::new(38, 100, 0);
        let choices = "› 1. Yes\r\n  2. No\r\nEnter to confirm · Esc to cancel";
        let recognized = "Would you like to run the following command?";
        let mut show = |input: &str| {
            parser.process(format!("\x1b[2J\x1b[H{input}").as_bytes());
            terminal_prompt(parser.screen(), "codex").unwrap()
        };
        let generic = show(&format!(
            "Read sample A\r\nDo you want to proceed?\r\n{choices}"
        ));
        assert!(generic.text.contains("Read sample A"));
        assert!(generic.menu.is_none());
        let a = show(&format!("{recognized}\r\n$ echo sample A\r\n{choices}"));
        let b = show(&format!("{recognized}\r\n$ echo sample B\r\n{choices}"));
        assert_ne!(a.menu.unwrap().key, b.menu.unwrap().key);
        let a = show(&format!(
            "{recognized}\r\n$ echo sample\r\n  continuation\r\n{choices}"
        ));
        let b = show(&format!(
            "{recognized}\r\n$ echo sample\r\n continuation\r\n{choices}"
        ));
        assert_ne!(a.menu.unwrap().key, b.menu.unwrap().key);
        for incomplete in ["Reason: Read the notes", "────────", "$ echo sample…"]
        {
            assert!(show(&format!("{recognized}\r\n{incomplete}\r\n{choices}"))
                .menu
                .is_none());
        }
        let cropped = show(&format!(
            "{recognized}\r\n$ echo sample A\r\n{}Limited output\r\n{choices}",
            "more context\r\n".repeat(31)
        ));
        assert_eq!(cropped.kind, "approval");
        assert!(cropped.text.contains("$ echo sample A"));
        assert!(cropped.menu.is_none());

        assert!(!chat_is_bound(
            &json!({"workspaceKind":"direct","conversationId":null})
        ));
        assert!(chat_is_bound(
            &json!({"workspaceKind":"direct","conversationId":"fixture"})
        ));
    }

    #[test]
    fn native_approvals_preserve_visible_targets_scopes_and_live_selection() {
        for provider in ["claude","copilot"] {
            let choices="❯ 1. Yes\r\n  2. Yes, allow this tool for this session\r\n  3. No";
            let display=|target:&str,selected:usize| {
                let header=if provider=="claude" {format!("Bash command\r\n  {target}\r\nDo you want to proceed?")}
                    else {format!("Approval required\r\n$ {target}")};
                let menu=choices.replace("❯ 1.","  1.").replace(&format!("  {selected}."),&format!("❯ {selected}."));
                let hint=if provider=="claude" {"Esc to cancel"} else {"Enter to select · Esc to cancel"};
                format!("\x1b[?2004h\x1b[2J\x1b[HPrevious answer\r\n1. A previous choice\r\n2. Another choice\r\n{header}\r\n{menu}\r\n{hint}")
            };
            let mut screen=vt100::Parser::new(30,140,0);
            screen.process(display("echo sample",1).as_bytes());
            let first=terminal_prompt(screen.screen(),provider).unwrap().menu.unwrap();
            assert!(first.question.contains("echo sample"));
            assert!(!first.question.contains("Previous answer"));
            assert_eq!(first.choices[1],"Yes, allow this tool for this session");
            screen.process(display("echo sample",2).as_bytes());
            let moved=terminal_prompt(screen.screen(),provider).unwrap().menu.unwrap();
            assert_eq!(moved.key,first.key);assert_eq!(moved.selected,2);
            screen.process(display("echo changed-target",2).as_bytes());
            assert_ne!(terminal_prompt(screen.screen(),provider).unwrap().menu.unwrap().key,first.key);
            for bad in [
                format!("Bash command\r\nDo you want to proceed?\r\n{choices}\r\nEsc to cancel"),
                format!("MCP tool\r\nDo you want to proceed?\r\n{choices}\r\nEsc to cancel"),
                format!("Approval required\r\nRead the sample notes\r\n{choices}\r\nEsc to cancel"),
                format!("Previous answer\r\nApproval required\r\n{choices}\r\nEsc to cancel"),
                format!("Approval required\r\n$ echo sample…\r\n{choices}\r\nEsc to cancel"),
                format!("Approval required\r\n$ echo sample\r\n{}\r\nEsc to cancel",choices.replace("  2.","❯ 2.")),
                format!("Approval required\r\n$ echo sample\r\n{}\r\nEsc to cancel",choices.replace("  2.","  4.")),
                format!("Approval required\r\n$ echo sample\r\n{choices}\r\nSpace to toggle · Select multiple · Enter to confirm · Esc to cancel"),
            ] {
                screen.process(format!("\x1b[?2004h\x1b[2J\x1b[H{bad}").as_bytes());
                assert!(terminal_prompt(screen.screen(),provider).is_some_and(|prompt|prompt.menu.is_none()),"{provider} ambiguous approval");
            }
        }
    }

    #[test]
    fn native_inline_file_and_mcp_approvals_keep_the_actual_operation() {
        for (provider,body) in [
            ("claude","Do you want to make this edit to sample.rs?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel"),
            ("claude","Do you want to create sample.rs?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel"),
            ("copilot","MCP tool\r\nworkflow:verification_request\r\nPermission request\r\n❯ 1. Yes\r\n  2. No, and tell Copilot what to do differently (Esc)"),
        ] {
            let mut parser=vt100::Parser::new(30,140,0);
            parser.process(format!("\x1b[?2004h{body}").as_bytes());
            let menu=terminal_prompt(parser.screen(),provider).unwrap().menu.unwrap();
            assert!(!menu.question.is_empty());assert_eq!(menu.selected,1);
        }
    }

    #[test]
    fn old_native_approvals_cannot_submit_a_new_composer_and_all_commands_define_identity() {
        let choices="❯ 1. Yes\r\n  2. No\r\nEsc to cancel";
        for provider in ["claude","copilot"] {
            let header=if provider=="claude" {"Do you want to proceed?"} else {"Permission request"};
            let display=|first:&str|format!("\x1b[?2004h\x1b[2J\x1b[HBash command\r\n$ {first}\r\n$ echo second\r\n{header}\r\n{choices}");
            let mut parser=vt100::Parser::new(30,140,0);
            parser.process(display("echo first").as_bytes());
            let original=terminal_prompt(parser.screen(),provider).unwrap().menu.unwrap();
            assert!(original.question.contains("echo first")&&original.question.contains("echo second"));
            parser.process(display("echo different").as_bytes());
            assert_ne!(terminal_prompt(parser.screen(),provider).unwrap().menu.unwrap().key,original.key);
            let footer=if provider=="claude" {"? for shortcuts"} else {"Interactive · Manual Approval"};
            parser.process(format!("\r\n────────────\r\n❯ An unrelated draft\r\n────────────\r\n{footer}").as_bytes());
            assert!(terminal_prompt(parser.screen(),provider).is_none_or(|prompt|prompt.menu.is_none()));
            parser.process(display("echo first").as_bytes());
            parser.process(b"\r\nSearch files\r\n\xE2\x9D\xAF sample\r\nEsc to cancel");
            assert!(terminal_prompt(parser.screen(),provider).is_none_or(|prompt|prompt.menu.is_none()));
        }
        let mut parser=vt100::Parser::new(30,140,0);
        let show=|hunk:&str|format!("\x1b[?2004h\x1b[2J\x1b[H- old\r\n+ {hunk}\r\n $ echo sample\r\nDo you want to make this edit to sample.rs?\r\n{choices}");
        parser.process(show("proposed A").as_bytes());
        let first=terminal_prompt(parser.screen(),"claude").unwrap().menu.unwrap();
        assert!(first.question.contains("proposed A"));
        parser.process(show("proposed B").as_bytes());
        let second=terminal_prompt(parser.screen(),"claude").unwrap().menu.unwrap();
        assert!(second.question.contains("proposed B"));
        assert_ne!(first.key,second.key);
    }

    #[test]
    fn native_choice_menu_requires_numbered_options_and_one_highlight() {
        let initial = [
            "Which should I change?",
            "› 1 - Only one",
            "  2 - Both. Include tests.",
        ];
        let moved = [
            "Which should I change?",
            "  1 - Only one",
            "› 2 - Both. Include tests.",
        ];
        let footer = "tab to add notes | enter to submit answer";
        let first = terminal_menu(&initial, footer, "question", "codex").unwrap();
        let second = terminal_menu(&moved, footer, "question", "codex").unwrap();
        assert_eq!(first.key, second.key);
        assert_eq!(second.choices[1], "Both. Include tests.");
        assert_eq!((first.selected, second.selected), (1, 2));
        for footer in [
            "tab to add notes | ⌃enter to submit answer",
            "tab to add notes | enter to submit answer | select multiple",
        ] {
            assert!(terminal_menu(&initial, footer, "question", "codex").is_none());
        }
        assert!(terminal_menu(&["› 1. One", "› 2. Two"], footer, "question", "codex").is_none());
        assert!(terminal_menu(&["› 1. One", "  3. Three"], footer, "question", "codex").is_none());
    }

    #[test]
    fn custom_question_reply_requires_the_same_question_and_a_verified_note_field() {
        let question = "Question 1/1 (1 unanswered)\r\nWhat should I do instead?\r\n  1. Only one\r\n    Leave other files unchanged.\r\n  2. All of them\r\n    Apply to every file.\r\n› 3. None of the above\r\n    Optionally, add details in notes (tab)";
        let mut parser = vt100::Parser::new(25, 110, 0);
        parser.process(format!("\x1b[?2004h{question}\r\nTab to add notes · Enter to submit answer · Esc to interrupt").as_bytes());
        let menu = terminal_prompt(parser.screen(), "codex")
            .unwrap()
            .menu
            .unwrap();
        assert_eq!(menu.custom_choice, Some(3));
        assert_eq!(menu.question, "What should I do instead?");
        assert_eq!(menu.descriptions[0], "Leave other files unchanged.");
        for note in [
            "",
            "Change only the configuration file.",
            "1. Change one file",
            "a b",
            "Show me how to select a profile",
        ] {
            let visible = if note.is_empty() {
                "\x1b[2mAdd notes\x1b[22m"
            } else {
                note
            };
            parser.process(format!("\x1b[2J\x1b[H{question}\r\n────────\r\n› {visible}\r\n────────\r\nTab or Esc to clear notes · Enter to submit answer\x1b[10;{}H", 3 + note.chars().count()).as_bytes());
            assert_eq!(
                question_notes(parser.screen(), &menu.context).as_deref(),
                Some(note)
            );
            assert!(question_notes(parser.screen(), "different question").is_none());
            let prompt = terminal_prompt(parser.screen(), "codex").unwrap();
            let answered = AnsweredPrompt {
                key: menu.key.clone(),
                question_context: Some(menu.context.clone()),
                custom_choice: None,
            };
            assert!(answered.matches(&prompt));
            parser.process(b"\x1b[?25l");
            assert!(question_notes(parser.screen(), &menu.context).is_none());
            parser.process(b"\x1b[?25h");
        }
        for invalid in ["", "two\nlines", "unsafe\x1b", "control\ttext"] {
            assert!(custom_question_text(invalid).is_err());
        }
        assert_eq!(
            custom_question_text("   Kendi yanıtım  ").unwrap(),
            "Kendi yanıtım"
        );
    }

    #[test]
    fn provider_inline_question_inputs_preserve_the_question_and_require_a_text_cursor() {
        for (provider, placeholder) in [
            ("claude", "Type something."),
            ("copilot", "Other (type your answer)"),
        ] {
            let question = "Question 1/2\r\nWhich files should I change?\r\n  1. Only one\r\n    Keep the others unchanged.\r\n  2. All of them";
            let actions = if provider == "claude" {
                "\r\n  4. Chat about this"
            } else {
                ""
            };
            let footer = "\r\nEnter to select · ↑/↓ to navigate · Esc to cancel";
            let mut parser = vt100::Parser::new(20, 110, 0);
            let show = |parser: &mut vt100::Parser, draft: &str| {
                parser.process(
                    format!(
                        "\x1b[?2004h\x1b[2J\x1b[H{question}\r\n❯ 3. {}{actions}{footer}\x1b[6;{}H",
                        if draft.is_empty() {
                            format!("\x1b[2m{placeholder}\x1b[22m")
                        } else {
                            draft.to_owned()
                        },
                        6 + draft.chars().count()
                    )
                    .as_bytes(),
                );
            };
            show(&mut parser, "");
            let menu = terminal_prompt(parser.screen(), provider)
                .unwrap()
                .menu
                .unwrap();
            assert_eq!(menu.custom_choice, Some(3));
            assert_eq!(menu.choices.len(), 3);
            assert_eq!(
                inline_question_input(parser.screen(), provider, &menu).as_deref(),
                Some("")
            );
            let reply = "Yalnızca yapılandırma dosyasını güncelle.";
            show(&mut parser, reply);
            assert_eq!(
                inline_question_input(parser.screen(), provider, &menu).as_deref(),
                Some(reply)
            );
            let prompt = terminal_prompt(parser.screen(), provider).unwrap();
            let answered = AnsweredPrompt {
                key: menu.key.clone(),
                question_context: Some(menu.context.clone()),
                custom_choice: Some(3),
            };
            assert!(answered.matches(&prompt));
            for exact in [
                "a b",
                "ab",
                "1. One file",
                "Show me how to select a profile",
                "Other: keep the files",
                placeholder,
            ] {
                show(&mut parser, exact);
                assert_eq!(
                    inline_question_input(parser.screen(), provider, &menu).as_deref(),
                    Some(exact)
                );
            }
            show(&mut parser, reply);
            parser.process(b"\x1b[?25l");
            assert!(inline_question_input(parser.screen(), provider, &menu).is_none());
            parser.process(b"\x1b[?25h\x1b[?2004l");
            assert!(inline_question_input(parser.screen(), provider, &menu).is_none());
            show(&mut parser, reply);
            parser.process(b"\x1b[12;1H");
            assert!(inline_question_input(parser.screen(), provider, &menu).is_none());
            show(&mut parser, reply);
            parser.process(b"\x1b[2;1HWhich tests should I run?\x1b[K\x1b[6;6H");
            assert!(inline_question_input(parser.screen(), provider, &menu).is_none());
            parser.process(format!("\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n  3. {placeholder}\r\nEnter to confirm · Esc to cancel").as_bytes());
            assert!(terminal_prompt(parser.screen(), provider)
                .unwrap()
                .menu
                .is_none());
        }
    }

    #[test]
    fn chat_recognizes_a_screenshot_path_wrapped_before_the_cursor() {
        let mut parser = vt100::Parser::new(10, 30, 0);
        let draft = "Read the screenshot in \"file.png\"";
        parser.process(format!("\x1b[?2004h› {draft}").as_bytes());
        let (row, col) = parser.screen().cursor_position();
        assert_eq!(row, 1);
        assert!(col > 0 && col < 8);
        assert!(codex_draft_visible(parser.screen(), draft, 0));
    }
    #[test]
    fn terminal_navigation_invalidates_chat_when_thread_may_have_changed() {
        let mut input = TerminalInput {
            writer: Box::new(Vec::new()),
            revision: 0,
            chat_pasting: false,
            chat_pending: false,
            terminal_slash: false,
            thread_uncertain: false,
            answered_prompt: None,
            pending_command_navigation: None,
            ordinary_draft: false,
            ordinary_chars: 0,
            ordinary_clear_revision: None,
            recoverable_draft: None,
            verification_draft: None,
        };
        // An ordinary draft can become a command after Home + slash.
        let visible = |text: &str| {
            let mut parser = vt100::Parser::new(24, 100, 0);
            parser.process(format!("\x1b[?2004h──────────\r\n > {text}\r\n──────────\r\nworkspace (/directory) sandbox /model\x1b[2;5H").as_bytes());
            submitted_draft(parser.screen(), "gemini")
        };
        assert_eq!(visible("ordinary input").as_deref(), Some("ordinary input"));
        input.write_from_terminal(b"resume", true, None).unwrap();
        input.write_from_terminal(b"\x1b[H", false, None).unwrap();
        input.write_from_terminal(b"/", false, None).unwrap();
        assert!(!input.terminal_slash);
        input.write_from_terminal(b"\r", false, visible("/resume").as_deref()).unwrap();
        assert!(input.thread_uncertain);
        input.thread_uncertain = false;
        input.write_from_terminal(b"/", true, None).unwrap();
        input
            .write_from_terminal(b"\r", false, Some("/status"))
            .unwrap();
        assert!(!input.thread_uncertain);
        input.write_from_terminal(b"\x1b[A", true, None).unwrap();
        input
            .write_from_terminal(b"\r", false, Some("Recalled prompt"))
            .unwrap();
        assert!(!input.thread_uncertain);
        input.write_from_terminal(b"\x1b[A", true, None).unwrap();
        input
            .write_from_terminal(b"\r", false, Some("/resume"))
            .unwrap();
        assert!(input.thread_uncertain);
    }
    #[test]
    fn recognizes_mcp_config_failure_before_any_conversation_started() {
        let failure = b"\x1b[HError: \x1b[?25linvalid type: string \"[mcp,C:\\\\lease.json]\", expected a sequence\r\nin `mcp_servers.workflow.args`\x1b[5;1H";
        assert!(is_codex_mcp_bootstrap_error(failure));
        assert!(!is_codex_mcp_bootstrap_error(
            b"Error: authentication failed"
        ));
        assert!(!is_codex_mcp_bootstrap_error(
            &[
                b"Earlier conversation\r\n",
                failure.strip_prefix(b"\x1b[H").unwrap()
            ]
            .concat()
        ));
    }

    #[test]
    fn login_never_receives_conversation_options() {
        for provider in ["codex", "claude", "copilot"] {
            let session = json!({"id":"session-id","provider":provider,"login":true,"model":"chosen-model","effort":"high","approvalMode":"auto"});
            let expected = if provider == "claude" {
                vec!["auth", "login"]
            } else {
                vec!["login"]
            };
            assert_eq!(
                provider_arguments(&session, Some("old-conversation")).unwrap(),
                expected
            );
        }
    }
    #[test]
    fn initial_model_is_passed_once_on_start_and_resume_for_all_providers() {
        for provider in ["codex", "claude", "copilot", "gemini"] {
            let mut s = json!({"id":"fixture-session","provider":provider});
            assert!(!provider_arguments(&s, None).unwrap().iter().any(|a| a == "--model"));
            s["model"] = json!("fixture-model");
            for resume in [None, Some("fixture-thread")] {
                let args = provider_arguments(&s, resume).unwrap();
                assert_eq!(args.iter().filter(|a| *a == "--model").count(), 1);
                assert!(args.windows(2).any(|pair| pair == ["--model", "fixture-model"]));
                assert_eq!(args.iter().any(|a| a == "fixture-thread"), resume.is_some());
            }
        }
    }

    #[test]
    fn conversation_keeps_model_and_exact_resume_id() {
        let session = json!({"id":"session-id","provider":"codex","login":false,"model":"chosen-model","effort":"high"});
        assert_eq!(
            provider_arguments(&session, Some("exact-thread")).unwrap(),
            vec![
                "resume",
                "exact-thread",
                "--model",
                "chosen-model",
                "-c",
                "model_reasoning_effort='high'"
            ]
        );
        let session =
            json!({"id":"session-id","provider":"claude","login":false,"model":"chosen-model"});
        assert_eq!(
            provider_arguments(&session, None).unwrap(),
            vec!["--session-id", "session-id", "--model", "chosen-model"]
        );
    }

    #[test]
    fn launches_and_resumes_with_the_selected_approval_mode() {
        for resume in [None, Some("conversation")] {
            let codex = json!({"id":"session","provider":"codex","approvalMode":"auto"});
            let args = provider_arguments(&codex, resume).unwrap();
            assert!(args.ends_with(&[
                "-a".into(),
                "on-request".into(),
                "-c".into(),
                "approvals_reviewer='auto_review'".into(),
            ]));
            let codex = json!({"id":"session","provider":"codex","approvalMode":"manual"});
            let args = provider_arguments(&codex, resume).unwrap();
            assert!(args.ends_with(&[
                "-a".into(),
                "on-request".into(),
                "-c".into(),
                "approvals_reviewer='user'".into(),
            ]));
            for (mode, flag) in [
                ("edits", "acceptEdits"),
                ("manual", "default"),
                ("plan", "plan"),
                ("auto", "auto"),
            ] {
                let claude = json!({"id":"session","provider":"claude","approvalMode":mode});
                assert!(provider_arguments(&claude, resume)
                    .unwrap()
                    .ends_with(&["--permission-mode".into(), flag.into()]));
            }
            for provider in ["codex", "claude"] {
                let default = json!({"id":"session","provider":provider,"approvalMode":"default"});
                let args = provider_arguments(&default, resume).unwrap();
                assert!(!args
                    .iter()
                    .any(|arg| arg == "-a" || arg == "--permission-mode"));
            }
        }
    }
}
