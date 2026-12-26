use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
};
fn main() -> io::Result<()> {
    if env::args().nth(1).as_deref()==Some("--quota-fixture") {
        return chat_terminal(&env::args().nth(2).unwrap());
    }
    if let Some(root)=env::var_os("WORKFLOW_DATA_DIR").map(PathBuf::from) {
        if let Ok(expected)=fs::read_to_string(root.join("network-expected-proxy.txt")) {
            let actual=env::var("HTTPS_PROXY").unwrap_or_default();
            assert!(actual == if expected=="DIRECT" {""}else{&expected}, "Synthetic child proxy mismatch");
            if expected!="DIRECT" { assert!(env::var("NO_PROXY").unwrap_or_default().contains("localhost"), "Synthetic loopback bypass missing"); }
            if env::args().nth(1).as_deref()!=Some("--version") {println!("Automatic proxy environment verified");}
        }
    }
    if env::args().nth(1).as_deref() == Some("--version") {
        let path=env::current_exe()?;
        match path.file_stem().and_then(|s|s.to_str()) {
            Some("codex-x86_64-pc-windows-msvc"|"codex")=>println!("codex-cli 1.2.3"),
            Some("copilot")=>println!("GitHub Copilot CLI 1.2.3."),
            Some("gemini")=>println!("1.2.3"),
            _=>println!("2.1.265 (Claude Code)"),
        }
        return Ok(());
    }
    let login = env::args().nth(1).as_deref() == Some("--login-fixture");
    let provider = env::args().nth(2).unwrap_or_else(|| "codex".into());
    if env::var_os("WORKFLOW_TEST_CACHE_OVERRIDE").is_some() && !login {
        let requested = provider == "claude";
        for (key, expected) in [("CLAUDE_CODE_PROMPT_CACHE_TTL", "1h"), ("CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL", "5m")] {
            assert!(env::var(key).ok().as_deref() == requested.then_some(expected), "unexpected cache override");
        }
        println!("Cache scope verified");
    }
    if env::current_dir()?.join("terminal-layout-fixture").is_file() {
        return layout_terminal(&provider);
    }
    #[cfg(any(windows, unix))]
    if env::current_dir()?.join("chat-terminal-fixture").is_file() {
        return chat_terminal(&provider);
    }
    let variable = match provider.as_str() {
        "codex" => "CODEX_HOME",
        "claude" => "CLAUDE_CONFIG_DIR",
        "gemini" => "GEMINI_CLI_HOME",
        _ => "COPILOT_HOME",
    };
    let profile = env::var_os(variable).map(PathBuf::from).filter(|p| {
        p.starts_with(PathBuf::from(env::var_os("WORKFLOW_DATA_DIR").unwrap()).join("accounts"))
    });
    let mut updating =
        provider == "codex" && env::current_dir()?.join("model-startup-fixture").is_file();
    println!(
        "Workflow terminal test · {} · PID {}",
        provider,
        std::process::id()
    );
    if let Some(profile) = &profile {
        println!(
            "Account: {}",
            profile.file_name().unwrap().to_string_lossy()
        );
    }
    if !login {
        if let Ok(client) = fs::read_to_string(env::current_dir()?.join("provider-mcp-client-fixture")) {
            let status = std::process::Command::new("node")
                .arg(client.trim()).args(env::args().skip(1)).status()?;
            assert!(status.success(), "Provider MCP startup discovery failed");
            println!("Workflow MCP discovery and saved connections verified.");
        }
        let instructions = match provider.as_str() {
            "claude" => {
                let snapshot = env::args()
                    .skip_while(|arg| arg != "--system-prompt-snapshot")
                    .nth(1);
                if snapshot.as_deref() == Some("off") {
                    println!("Claude reloads the current instructions.");
                    env::args()
                        .skip_while(|arg| arg != "--append-system-prompt-file")
                        .nth(1)
                        .and_then(|path| fs::read_to_string(path).ok())
                } else {
                    None
                }
            }
            "copilot" => env::var("COPILOT_CUSTOM_INSTRUCTIONS_DIRS")
                .ok()
                .and_then(|paths| {
                    let directory = PathBuf::from(paths.rsplit(',').next()?);
                    fs::read_to_string(directory.join("workflow.instructions.md")).ok()
                }),
            "gemini" => env::args()
                .skip_while(|arg| arg != "--include-directories")
                .nth(1)
                .and_then(|dir| fs::read_to_string(PathBuf::from(dir).join("GEMINI.md")).ok()),
            _ => env::args().find_map(|arg| {
                arg.strip_prefix("developer_instructions=")
                    .map(str::to_owned)
            }),
        };
        if let Some(instructions) = instructions {
            if provider == "codex" && instructions.contains("Read the complete local instructions file at")
                && instructions.contains("project.md")
            {
                println!("Codex received the external project file reference.");
            }
            if instructions.contains("Workflow integration tools:") {
                println!("Workflow MCP usage instructions are available.");
            }
            if instructions.contains("Run the project checks.")
                || instructions.contains("Verify changes before committing.")
            {
                println!("Workflow shared instructions are present at process startup.");
            }
            if instructions.contains("Run the updated project checks.") {
                println!("Updated Workflow instructions are present at process startup.");
            }
            if provider == "codex" && instructions.contains("Existing Codex test instruction.") {
                println!("Codex custom instructions were preserved.");
            }
        }
    }
    if env::current_dir()?.join("terminal-memory-fixture").is_file() {
        // Generated pressure only: never store captured user/provider output.
        let row = "synthetic terminal output ".repeat(12);
        for _ in 0..4096 {
            println!("{row}");
        }
        for item in 1..=160 {
            println!("{item}. generated scroll item");
        }
    }
    if updating {
        print!("\r\nCheck execution permissions\r\nUpdate available\r\n1. Update now\r\n2. Skip\r\n3. Skip until next version\r\nenter continue · esc skip");
    } else {
        print!("\r\nReady > ");
    }
    io::stdout().flush()?;
    for line in io::stdin().lock().lines() {
        let line = line?;
        if login {
            if line.trim() == "connect" {
                if let Some(profile) = &profile {
                    let id = profile.file_name().unwrap().to_string_lossy();
                    fs::write(
                        profile.join("auth-status.json"),
                        format!(
                            r#"{{"login":"{id}","email":"{id}@localhost","loggedIn":true,"authMethod":"claude.ai","orgId":"fixture"}}"#
                        ),
                    )?;
                    if provider == "claude" {
                        let token = env::var("WORKFLOW_TEST_MANAGED_CREDENTIAL")
                            .expect("Missing generated test credential");
                        fs::write(
                            profile.join(".credentials.json"),
                            format!(
                                r#"{{"claudeAiOauth":{{"accessToken":"{token}","expiresAt":2200000000000}}}}"#
                            ),
                        )?;
                    }
                    break;
                }
            }
            if line.trim() == "connect" && provider == "claude" {
                let folder = PathBuf::from(env::var_os("WORKFLOW_TEST_USAGE_DIR").unwrap());
                fs::write(
                    folder.join("auth-status.json"),
                    br#"{"loggedIn":true,"authMethod":"claude.ai"}"#,
                )?;
                break;
            }
            continue;
        }
        if let Some(folder) = env::var_os("WORKFLOW_TEST_INPUT_DIR") {
            let folder = PathBuf::from(folder);
            fs::create_dir_all(&folder)?;
            let mut file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(folder.join(format!("{provider}.txt")))?;
            writeln!(file, "{line}")?;
        }
        if line.trim() == "exit" {
            break;
        }
        if line.trim() == "write-workspace-marker" {
            fs::write("direct-session-marker.txt", "direct workspace\n")?;
        }
        if updating && line.trim().trim_start_matches('\x1b') == "skip-update" {
            updating = false;
            print!(
                "\x1b[2J\x1b[H/permissions - choose permissions\r\nAsk Codex to do anything\r\n"
            );
            io::stdout().flush()?;
            continue;
        }
        println!("\r\nReceived: {line}\r\nReady > ");
        io::stdout().flush()?;
    }
    Ok(())
}

#[cfg(any(windows, unix))]
fn redraw_terminal(provider: &str) -> io::Result<()> {
    let release = env::current_dir()?.join("redraw-release");
    print!("\x1b[2J\x1b[HGenerated redraw\r\n");
    let mut rendered = false;
    for frame in 0..5000 {
        if rendered { print!("\r\x1b[3A\x1b[J"); }
        let done = release.is_file();
        let draft = if done { "REDRAW-DONE".to_owned() } else { format!("frame {frame}") };
        let bar = "#".repeat(if done { 12 } else { frame % 12 + 1 });
        print!("> {draft}\r\n\x1b[47;30m{bar}\x1b[0m\r\nFTR {provider} {}\r\n", if done { "DONE".to_owned() } else { frame.to_string() });
        io::stdout().flush()?;
        rendered = true;
        if done {
            // Stay alive until the application explicitly stops this owned PTY.
            let mut input = [0; 1];
            while io::stdin().read(&mut input)? != 0 {}
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Err(io::Error::other("generated redraw fixture was not released"))
}

#[cfg(any(windows, unix))]
fn chat_terminal(provider: &str) -> io::Result<()> {
    #[cfg(windows)]
    {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(kind: u32) -> *mut c_void;
        fn GetConsoleMode(handle: *mut c_void, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: *mut c_void, mode: u32) -> i32;
    }
    let stdin = unsafe { GetStdHandle(-10_i32 as u32) };
    let mut mode = 0;
    if unsafe {
        GetConsoleMode(stdin, &mut mode) == 0 || SetConsoleMode(stdin, (mode & !7) | 0x200) == 0
    } {
        return Err(io::Error::last_os_error());
    }
    }
    #[cfg(unix)]
    if !std::process::Command::new("/bin/stty").args(["raw", "-echo"]).status()?.success() {
        return Err(io::Error::other("fixture raw input unavailable"));
    }
    if env::args().nth(1).as_deref()==Some("--quota-fixture") {return quota_terminal(provider);}
    if env::current_dir()?.join("notification-terminal-fixture").is_file() {
        return notification_terminal();
    }
    if env::current_dir()?.join("verification-terminal-fixture").is_file() {
        return verification_terminal(provider);
    }
    if env::current_dir()?.join("terminal-redraw-fixture").is_file() {
        return redraw_terminal(provider);
    }
    let native = provider != "codex";
    let dim_hint=provider=="claude" && env::current_dir()?.join("chat-hint-fixture").is_file();
    let draft_mode=fs::read_to_string(env::current_dir()?.join("chat-draft-mode.txt")).unwrap_or_default();
    let history=if draft_mode.starts_with("history") {"Would you like to run the following command?\r\n$ printf generated\r\n❯ 1. Yes, proceed\r\n  2. No\r\nEnter to confirm - Esc to cancel\r\n"}else{""};
    let ready = format!("\x1b[?2004h\x1b[2J\x1b[H{history}› Ask Codex to do anything\x1b[{};3H",history.lines().count()+1);
    let footer = if provider == "claude" {
        if dim_hint {"shift+tab to cycle"} else {"? for shortcuts"}
    } else {
        "Interactive · Manual Approval"
    };
    let show = |draft: &str, footer: &str| {
        if provider == "gemini" {
            let text = if draft.is_empty() { "  Type your message or @path/to/file" } else { draft };
            let row = 2 + draft.matches('\n').count();
            print!("\x1b[?2004h\x1b[2J\x1b[H▄▄▄▄▄▄▄▄▄▄\r\n > {text}\r\n▀▀▀▀▀▀▀▀▀▀\r\nworkspace (/directory) sandbox /model\x1b[{row};4H");
            return;
        }
        print!("\x1b[?2004h\x1b[2J\x1b[H{history}─────────\r\n❯ {draft}\r\n─────────\r\n{footer}");
    };
    if native {
        show(if dim_hint {"\x1b[2mTry a small change\x1b[22m"} else {""}, footer);
    } else {
        print!("{ready}");
    }
    io::stdout().flush()?;
    let mut input = io::stdin().lock();
    let mut bytes = Vec::new();
    let mut delayed_draft = false;
    let draft_directory=PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").unwrap());
    let mut paste_count=0;
    let mut packet = [0; 1024];
    loop {
        let size = input.read(&mut packet)?;
        if size == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&packet[..size]);
        if !draft_mode.is_empty() {
            fs::create_dir_all(&draft_directory)?;
            fs::write(draft_directory.join(format!("{provider}-draft-wire.bin")),&bytes)?;
        }
        let hold=env::current_dir()?.join("chat-delay-echo-fixture");
        if hold.is_file() && &packet[..size]==b"x" {
            let directory=PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").unwrap());
            fs::create_dir_all(&directory)?;
            fs::write(directory.join(format!("{provider}-delayed-echo.bin")),&packet[..size])?;
            while hold.is_file() {std::thread::sleep(std::time::Duration::from_millis(10));}
            if native {show("x",footer);} else {print!("\x1b[?2004h\x1b[2J\x1b[H› x");}
            io::stdout().flush()?;bytes.clear();delayed_draft=true;continue;
        }
        if delayed_draft && matches!(&packet[..size],b"\x15"|b"\x17") {
            if native {show("",footer);} else {print!("{ready}");}
            io::stdout().flush()?;bytes.clear();delayed_draft=false;
            let directory=PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").unwrap());
            fs::write(directory.join(format!("{provider}-delayed-echo-cleared")),b"")?;continue;
        }
        if native && bytes.starts_with(b"/permissions ") {
            if bytes.last() == Some(&13) {
                show(
                    "",
                    if bytes.starts_with(b"/permissions assisted") {
                        "Interactive · Assisted Approval"
                    } else {
                        footer
                    },
                );
                bytes.clear();
            } else {
                show(&String::from_utf8_lossy(&bytes), footer);
            }
            io::stdout().flush()?;
            continue;
        }
        if let Some(command) = bytes.strip_prefix(b"/model ").map(String::from_utf8_lossy) {
            if let Some(command) = command.strip_suffix('\r') {
                let (model, effort) = command
                    .split_once(" --reasoning=")
                    .unwrap_or((command, "medium"));
                print!("\x1b[2J\x1b[H• Model changed to {model} {effort} for this session only\r\n› Ask Codex to do anything\x1b[2;3H");
                bytes.clear();
            } else {
                print!("\x1b[2J\x1b[H› /model {command}");
            }
            io::stdout().flush()?;
            continue;
        }
        if bytes.ends_with(b"\x1b[201~\r") {
            break;
        }
        if bytes.ends_with(b"\x1b[201~") {
            paste_count+=1;
            let text = String::from_utf8_lossy(&bytes);
            let mut lines = text
                .split("\x1b[200~")
                .skip(1)
                .filter_map(|line| line.split_once("\x1b[201~").map(|(body, _)| body));
            if draft_mode.starts_with("misplaced") && paste_count==1 {
                let original=layout_terminal_size()?;
                let body=lines.next().unwrap_or("");
                print!("\x1b[?2004h\x1b[2J\x1b[HGenerated answer\r\n{body}\r\nCompleted\r\n─────────\r\n❯ \r\n─────────\r\n{footer}");
                io::stdout().flush()?;
                let deadline=std::time::Instant::now()+std::time::Duration::from_secs(4);
                while layout_terminal_size()?==original && std::time::Instant::now()<deadline {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                if layout_terminal_size()?!=original && draft_mode=="misplaced" {
                    show(body,footer);
                    io::stdout().flush()?;
                }
                continue;
            }
            if draft_mode=="no-echo" && paste_count==1 {
                fs::write(draft_directory.join(format!("{provider}-draft-held")),b"")?;
                let held=env::current_dir()?.join("chat-draft-hold-fixture");
                while held.is_file(){std::thread::sleep(std::time::Duration::from_millis(10));}
                let body=lines.next().unwrap_or("");
                if native {show(body,footer);} else {print!("\x1b[?2004h\x1b[2J\x1b[H› {body}");}
                io::stdout().flush()?;delayed_draft=true;continue;
            }
            if draft_mode=="delayed" && paste_count==1 {std::thread::sleep(std::time::Duration::from_secs(9));}
            if native {
                let pasted=lines.collect::<Vec<_>>();
                if provider=="claude" && !draft_mode.is_empty() && draft_mode!="normal" && draft_mode!="delayed" && !draft_mode.starts_with("history") && paste_count==1 {
                    let line_count=pasted[0].split('\r').count();
                    let marker=format!("[Pasted text #1 +{line_count} lines]");
                    let held=env::current_dir()?.join("chat-draft-hold-fixture");
                    let hint=if draft_mode=="no-hint"||held.is_file() {footer.to_owned()} else {format!("{footer} · paste again to expand")};
                    show(&marker,&hint);io::stdout().flush()?;
                    fs::write(draft_directory.join(format!("{provider}-draft-collapsed")),b"")?;
                    while held.is_file(){std::thread::sleep(std::time::Duration::from_millis(10));}
                    if draft_mode=="interrupted" {show(&marker,&format!("{footer} · paste again to expand"));}
                } else {
                    let content=if draft_mode=="duplicate" {pasted.join("\r\n")} else {pasted.last().unwrap_or(&"").to_string()};
                    show(&content.replace('\r',"\r\n"),footer);
                }
                io::stdout().flush()?;
            } else if let Some(first) = lines.next() {
                let mut first_lines = first.lines();
                print!("\x1b[2J\x1b[H{history}› {}", first_lines.next().unwrap_or(""));
                for line in first_lines.chain(lines) {
                    print!("\r\n  {line}");
                }
                io::stdout().flush()?;
            }
        }
        if bytes.len() > 64 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid fixture input",
            ));
        }
    }
    let folder = PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").unwrap());
    fs::create_dir_all(&folder)?;
    if env::current_dir()?.join("approval-permission-fixture").is_file() {
        drop(input);
        return approval_permission_terminal(provider, &folder);
    }
    let interaction = env::current_dir()?
        .join("chat-interaction-fixture")
        .is_file();
    let output = if interaction { "interaction" } else { "chat" };
    fs::write(folder.join(format!("{provider}-{output}.bin")), bytes)?;
    if interaction {
        let approval = match provider {
            "claude" => "Do you want to proceed?\r\n$ echo 'Read the sample notes'\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel",
            "copilot" => "Approval required\r\n$ echo 'Read the sample notes'\r\n❯ 1. Yes\r\n  2. No, and tell Copilot what to do differently (Esc)",
            _ => "Would you like to run the following command?\r\n$ echo 'Read the sample notes'\r\n› 1. Yes, proceed\r\n  2. No\r\nPress enter to confirm or esc to cancel",
        };
        let (heading, marker, hint) = match provider {
            "claude" => ("", '❯', "Enter to select · ↑/↓ to navigate · Esc to cancel"),
            "copilot" => ("Question 1/1\r\n", '❯', "Enter to select"),
            _ => (
                "Question 1/1 (1 unanswered)\r\n",
                '›',
                "Tab to add notes · Enter to submit answer · Esc to interrupt",
            ),
        };
        print!("\x1b[2J\x1b[H{approval}");
        io::stdout().flush()?;
        loop {
            let size = input.read(&mut packet)?;
            if size == 0 {
                return Ok(());
            }
            if packet[..size].contains(&b'\r') {
                break;
            }
        }
        let titles = [
            "Apply the change where?",
            "Apply the test where?",
            "What should I do instead?",
        ];
        for (index, title) in titles.iter().enumerate() {
            let mut selected: usize = 1;
            let mut keys = Vec::new();
            let custom = index == 2;
            let mut notes = false;
            let mut draft = String::new();
            let descriptions = "\r\n    Leave the remaining files unchanged.";
            loop {
                let first = if selected == 1 { marker } else { ' ' };
                let second = if selected == 2 { marker } else { ' ' };
                let other = if custom {
                    let label = match provider {
                        "claude" => {
                            if draft.is_empty() {
                                "Type something."
                            } else {
                                &draft
                            }
                        }
                        "copilot" => {
                            if draft.is_empty() {
                                "Other (type your answer)"
                            } else {
                                &draft
                            }
                        }
                        _ => "None of the above",
                    };
                    let description = match provider {
                        "claude" => "\r\n  4. Chat about this",
                        "copilot" => "",
                        _ => "\r\n    Optionally, add details in notes (tab)",
                    };
                    format!(
                        "\r\n{} 3. {label}{description}",
                        if selected == 3 { marker } else { ' ' }
                    )
                } else {
                    String::new()
                };
                let note = if notes && provider == "codex" {
                    format!("\r\n────────\r\n› {}\r\n────────\r\nTab or Esc to clear notes · Enter to submit answer", if draft.is_empty() { "\x1b[2mAdd notes\x1b[22m" } else { &draft })
                } else {
                    format!("\r\n{hint}")
                };
                let descriptions=if index>=1 && env::current_dir()?.join("long-question-fixture").is_file() {(0..if index==1 {16} else {10}).map(|n|format!("\r\n    Generated continuation detail {n} for the first choice.")).collect::<String>()} else {descriptions.to_owned()};
                let mut display = format!("{heading}{title}\r\n{first} 1 - Only one{descriptions}\r\n{second} 2 - All of them\r\n    Apply the change to every file.{other}{note}");
                if custom && selected == 3 && provider != "codex" && draft.is_empty() {
                    let placeholder = if provider == "claude" {
                        "Type something."
                    } else {
                        "Other (type your answer)"
                    };
                    display =
                        display.replace(placeholder, &format!("\x1b[2m{placeholder}\x1b[22m"));
                }
                print!("\x1b[2J\x1b[H{display}");
                if custom && selected == 3 && (provider != "codex" || notes) {
                    let row = display
                        .split("\r\n")
                        .enumerate()
                        .filter(|(_, line)| {
                            if provider == "codex" {
                                line.starts_with("› ")
                            } else {
                                line.contains("3. ")
                            }
                        })
                        .map(|(row, _)| row)
                        .last()
                        .unwrap()
                        + 1;
                    let col = (if provider == "codex" { 3 } else { 6 }) + draft.chars().count();
                    print!("\x1b[{row};{col}H");
                }
                io::stdout().flush()?;
                loop {
                    let size = input.read(&mut packet)?;
                    if size == 0 {
                        return Ok(());
                    }
                    keys.extend_from_slice(&packet[..size]);
                    if keys.ends_with(b"\x1b[B")
                        || keys.ends_with(b"\x1b[A")
                        || keys.ends_with(b"\r")
                        || keys.ends_with(b"\t")
                        || keys.ends_with(b"\x1b[201~")
                    {
                        break;
                    }
                }
                if keys.ends_with(b"\r") {
                    fs::write(
                        folder.join(format!("{provider}-choice-{index}.txt")),
                        selected.to_string(),
                    )?;
                    if notes {
                        fs::write(folder.join(format!("{provider}-custom.txt")), &draft)?;
                    }
                    // Keep the answered dialog visible during the provider's redraw delay.
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    break;
                }
                if keys.ends_with(b"\t") && custom {
                    notes = true;
                } else if notes && keys.starts_with(b"\x1b[200~") && keys.ends_with(b"\x1b[201~") {
                    draft = String::from_utf8_lossy(&keys[6..keys.len() - 6]).to_string();
                } else {
                    selected = if keys.ends_with(b"\x1b[B") {
                        (selected + 1).min(if custom { 3 } else { 2 })
                    } else {
                        selected.saturating_sub(1).max(1)
                    };
                    if custom && selected == 3 && provider != "codex" {
                        notes = true;
                    }
                }
                keys.clear();
                print!("\x1b[2J\x1b[H");
                io::stdout().flush()?;
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
        }
        {
            let screen = "Fixture interaction uses a different layout.";
            print!("\x1b[2J\x1b[H{screen}");
            io::stdout().flush()?;
            loop {
                let size = input.read(&mut packet)?;
                if size == 0 {
                    return Ok(());
                }
                if packet[..size].contains(&b'\r') {
                    break;
                }
            }
        }
        if native {
            show("", footer);
        } else {
            print!("{ready}");
        }
        io::stdout().flush()?;
        while input.read(&mut packet)? > 0 {}
        return Ok(());
    }
    print!("{ready}\x1b[2;1HWorking (test) · esc to interrupt\x1b[1;3H");
    io::stdout().flush()?;
    // Keep the same process available so the renderer can reattach to it.
    while input.read(&mut packet)? > 0 {}
    Ok(())
}

fn quota_terminal(provider:&str)->io::Result<()> {
    let cwd=env::current_dir()?;
    let directory=env::var_os("WORKFLOW_TEST_QUOTA_DIR").map(PathBuf::from).unwrap_or_else(||cwd.clone());
    let thread=if provider=="codex" {fs::read_to_string(directory.join("quota-native-id.txt"))?} else {
        env::args().skip_while(|arg|arg!="--session-id").nth(1).expect("reserved query conversation")
    };
    let profile=PathBuf::from(env::var_os(match provider{"codex"=>"CODEX_HOME","claude"=>"CLAUDE_CONFIG_DIR",_=>"COPILOT_HOME"}).unwrap());
    let log=match provider{"codex"=>profile.join("sessions").join(format!("rollout-{thread}.jsonl")),"claude"=>profile.join("projects/quota-fixture").join(format!("{thread}.jsonl")),_=>profile.join("session-state").join(&thread).join("events.jsonl")};
    fs::create_dir_all(log.parent().unwrap())?;
    let escaped=cwd.to_string_lossy().replace('\\',"\\\\").replace('"',"\\\"");
    let timestamp=fs::read_to_string(directory.join("quota-timestamp.txt"))?;
    let record=match provider {
        "codex"=>format!(r#"{{"type":"session_meta","payload":{{"id":"{thread}","cwd":"{escaped}","timestamp":"{timestamp}"}}}}"#),
        "claude"=>format!(r#"{{"sessionId":"{thread}","cwd":"{escaped}","timestamp":"{timestamp}"}}"#),
        _=>format!(r#"{{"type":"session.start","data":{{"sessionId":"{thread}","context":{{"cwd":"{escaped}"}}}},"timestamp":"{timestamp}"}}"#),
    };
    fs::write(log,format!("{record}\n"))?;
    fs::write(directory.join(format!("quota-last-id-{provider}.txt")),&thread)?;
    fs::write(directory.join(format!("quota-cwd-{provider}.txt")),cwd.to_string_lossy().as_bytes())?;
    let ready=|text:&str|->io::Result<()> {
        if provider=="codex" {let row=if text.is_empty(){2}else{text.lines().count()+1};print!("\x1b[?2004h\x1b[2J\x1b[H{text}\r\n› Ask Codex to do anything\x1b[{row};3H");}
        else {
            let (hint, footer) = if provider == "claude" && directory.join("quota-plain-hint-fixture").is_file() {
                let hint = if text.is_empty() { "Try \"fix lint errors\"" } else { "Try \"explain the changes\"" };
                (hint, "⚠ Transcript saving is off — CLAUDE_CODE_SKIP_PROMPT_HISTORY is set\r\n⏵⏵ auto mode on (shift+tab to cycle)")
            } else if provider == "claude" && directory.join("quota-hint-fixture").is_file() {
                ("\x1b[2mTry a small change\x1b[22m", "shift+tab to cycle")
            } else if provider == "claude" {
                ("", "? for shortcuts")
            } else {
                ("", "Interactive · Manual Approval")
            };
            print!("\x1b[?2004h\x1b[2J\x1b[H{text}\r\n────────────────────────────────────────\r\n❯ {hint}\r\n────────────────────────────────────────\r\n{footer}");
        }
        io::stdout().flush()
    };
    fs::write(directory.join(format!("quota-process-{provider}.txt")),std::process::id().to_string())?;
    if directory.join("quota-delayed-fixture").is_file() {
        // Cross the legacy 25-second readiness limit only for Claude.
        std::thread::sleep(std::time::Duration::from_secs(if provider == "claude" { 27 } else { 22 }));
    }
    if directory.join("quota-stale-fixture").is_file() {
        let values=fs::read_to_string(directory.join("quota-values.txt"))?;
        let budget=values.lines().nth(1).unwrap();
        let spent=if directory.join("quota-identical-fixture").is_file(){values.lines().next().unwrap()}else{"0"};
        ready(&format!("Startup status\r\nSpend ${spent}\r\nBudget ${budget}"))?;
    } else {ready("")?;}
    let mut input=io::stdin().lock();let mut data=Vec::new();let mut buffer=[0;512];
    loop {
        let size=input.read(&mut buffer)?;if size==0{return Ok(());}
        data.extend_from_slice(&buffer[..size]);
        if !data.contains(&b'\r'){continue;}
        fs::OpenOptions::new().create(true).append(true).open(directory.join(format!("quota-input-{provider}.txt")))?.write_all(&data)?;
        if directory.join("quota-wait-fixture").is_file(){while input.read(&mut buffer)?>0{}return Ok(());}
        if directory.join("quota-stale-fixture").is_file() {
            for frame in 0..14 {
                print!("{}",if frame%2==0 {"\x1b[?25l"} else {"\x1b[?25h"});io::stdout().flush()?;
                std::thread::sleep(std::time::Duration::from_millis(75));
            }
        }
        if directory.join("quota-deny-fixture").is_file(){
            print!("\x1b[2J\x1b[HDo you want to allow this tool?\r\n› 1. Yes\r\n  2. No\r\nEnter to select");io::stdout().flush()?;
            while input.read(&mut buffer)?>0{}return Ok(());
        }
        if directory.join("quota-delayed-fixture").is_file() {
            std::thread::sleep(std::time::Duration::from_secs(4));
        }
        let values=fs::read_to_string(directory.join("quota-values.txt"))?;
        let mut values=values.lines();let spent=values.next().unwrap();let budget=values.next().unwrap();
        if directory.join("quota-partial-fixture").is_file(){print!("\x1b[2;8H{spent}\x1b[K");if provider=="codex"{print!("\x1b[4;3H");}io::stdout().flush()?;}
        else if directory.join("quota-json-fixture").is_file(){ready(&format!("Synthetic hook result\r\n{{\"spent\":{spent},\"budget\":{budget}}}"))?;}
        else {ready(&format!("Synthetic hook result\r\nPeriod runtime-month\r\nSpend ${spent}\r\nBudget ${budget}"))?;}
        if directory.join("quota-changing-fixture").is_file() {
            // A measured result must settle again when its actual values change.
            let total: f64=budget.parse().map_err(|_|io::Error::other("invalid synthetic quota budget"))?;
            for fraction in [0.5, 0.75] {
                std::thread::sleep(std::time::Duration::from_millis(400));
                let updated=total*fraction;
                ready(&format!("Synthetic hook result\r\nPeriod runtime-month\r\nSpend ${updated}\r\nBudget ${budget}"))?;
            }
        }
        if directory.join("quota-cursor-fixture").is_file() {
            // Keep actual PTY traffic flowing beyond the previous 25s deadline,
            // while leaving the ready composer and measured quota text intact.
            for frame in 0..400 {
                print!("{}",if frame%2==0 {"\x1b[?25l"} else {"\x1b[?25h"});io::stdout().flush()?;
                std::thread::sleep(std::time::Duration::from_millis(75));
            }
        }
        data.clear();
    }
}

#[cfg(any(windows, unix))]
fn approval_permission_terminal(provider: &str, directory: &std::path::Path) -> io::Result<()> {
    let inline_diff = env::current_dir()?.join("approval-inline-diff-fixture").is_file();
    let keyboard_fixture=env::current_dir()?.join("approval-keyboard-fixture").is_file();
    let path = |part: &str| directory.join(format!("{provider}-approval-{part}"));
    let wait_for = |name: &str| -> io::Result<()> {
        let signal = path(name);
        let start = std::time::Instant::now();
        while !signal.is_file() {
            if start.elapsed() > std::time::Duration::from_secs(45) {
                return Err(io::Error::other("approval fixture timed out waiting for test input"));
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        Ok(())
    };
    // Continue recording PTY bytes while the renderer deliberately withholds
    // a selection redraw. This exposes eager arrow/Enter writes to the test.
    let mut wire = fs::File::create(path("wire.bin"))?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buffer = [0; 64];
        while let Ok(size) = stdin.read(&mut buffer) {
            if size == 0 || wire.write_all(&buffer[..size]).is_err() { break; }
            for &byte in &buffer[..size] {
                if sender.send(byte).is_err() { return; }
            }
        }
    });
    let byte = || receiver.recv().map_err(|_| io::Error::other("fixture input closed"));
    let (labels, marker) = match provider {
        "codex" => (["Yes, proceed", "Yes, and don't ask again for commands that start with `echo`",
            "No, and tell Codex what to do differently"], '›'),
        "claude" => (["Yes", "Yes, and don't ask again for: echo", "No"], '❯'),
        "copilot" => (["Yes", "Yes, and approve `echo` for this session",
            "No, and tell Copilot what to do differently (Esc)"], '❯'),
        _ => return Err(io::Error::other("unsupported approval fixture provider")),
    };
    for round in 1..=4 {
        if round > 1 { wait_for(&format!("open-{round}"))?; }
        let mut selected = if round == 1 { 2 } else { 1 };
        let mut target = format!("echo sample-{round}");
        let keyboard=keyboard_fixture&&round>=3;
        let path_labels=["Yes","Yes, and remember this path for this session","Yes, allow Copilot to read files in the listed directory for this session","No (Esc)"];
        let current_labels:Vec<&str>=if keyboard&&provider=="copilot"{path_labels.to_vec()}else{labels.to_vec()};
        loop {
            print!("\x1b[?2004h\x1b[2J\x1b[H");
            if keyboard&&provider=="copilot" {
                let scope=directory.join(format!("generated-access-{round}"));
                print!("╭─────────────────────────╮\r\n│ {}\r\n╰─────────────────────────╯\r\nDo you want to allow this?\r\n",scope.display());
            } else {match (provider, inline_diff) {
                ("codex", true) => print!("Would you like to run the following command?\r\n$ echo fixed-sample\r\n- previous sample\r\n+ {target}\r\n"),
                ("claude", true) => print!("- previous sample\r\n+ {target}\r\nDo you want to make this edit to sample.rs?\r\n"),
                (_, true) => print!("Edit file\r\nsample.rs\r\n- previous sample\r\n+ {target}\r\nApproval required\r\n"),
                ("codex", false) => print!("Would you like to run the following command?\r\n$ {target}\r\n"),
                ("claude", false) => print!("Bash command\r\n  {target}\r\n\r\nDo you want to proceed?\r\n"),
                _ => print!("Approval required\r\n$ {target}\r\n"),
            }}
            for (index, label) in current_labels.iter().enumerate() {
                if keyboard {
                    let color=if selected==index+1 {"\x1b[7m"}else{""};
                    print!("{color}{} {label}\x1b[0m\r\n",if selected==index+1 {'●'}else{'○'});
                } else {
                    print!("{} {}. {label}\r\n", if selected == index + 1 { marker } else { ' ' }, index + 1);
                    if index==1 {print!("    Only this tool and the displayed scope.\r\n");}
                }
            }
            match provider {
                "codex" => print!("Enter to confirm · Esc to cancel"),
                "claude" => print!("Esc to cancel"),
                _ => {} // Copilot puts the Esc hint in its final decision.
            }
            io::stdout().flush()?;
            if round == 1 && env::current_dir()?.join("approval-activity-redraw-fixture").is_file()
                && !path("activity-redraw-done").is_file() {
                wait_for("activity-redraw-start")?;
                // Cursor-only packets must not clear the still-unanswered menu's status.
                for frame in 0..40 {
                    print!("{}", if frame % 2 == 0 { "\x1b[?25l" } else { "\x1b[?25h" });
                    io::stdout().flush()?;
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
                fs::write(path("activity-redraw-done"), "")?;
            }
            match byte()? {
                b'\r' => {
                    fs::write(path(&format!("decision-{round}")), selected.to_string())?;
                    break;
                }
                b'\x1b' => {
                    match receiver.recv_timeout(std::time::Duration::from_millis(50)) {
                        Ok(b'[')=>{},
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) if keyboard=>{
                            fs::write(path(&format!("decision-{round}")),"cancel")?;break;
                        }
                        _=>return Err(io::Error::other("invalid native escape input")),
                    }
                    selected = match byte()? {
                        b'A' if selected > 1 => selected - 1,
                        b'B' if selected < current_labels.len() => selected + 1,
                        _ => return Err(io::Error::other("invalid native selection movement")),
                    };
                    if round == 3 && selected == 2 && !keyboard { wait_for("release-redraw")?; }
                    if round == 4 && !keyboard { target = "echo changed-target".to_owned(); }
                }
                _ => return Err(io::Error::other("unexpected native approval input")),
            }
        }
        if provider == "codex" {
            print!("\x1b[2J\x1b[H› Ask Codex to do anything\x1b[1;3H");
        } else {
            let footer = if provider == "claude" { "? for shortcuts" } else { "Interactive · Manual Approval" };
            print!("\x1b[2J\x1b[H─────────\r\n❯ \r\n─────────\r\n{footer}");
        }
        io::stdout().flush()?;
    }
    if provider == "copilot" && env::current_dir()?.join("approval-queue-fixture").is_file() {
        wait_for("open-queue")?;
        // Consecutive permissions replace each other without an idle prompt.
        for round in 5..=8 {
            let mut page = 0;
            let mut choice = if round == 8 { 2 } else { 1 };
            loop {
                print!("\x1b[?2004h\x1b[2J\x1b[H");
                if round == 8 {
                    print!("[Current]  Sessions   Issues\r\n╭────────────────────────────╮\r\n│ Allow path access │\r\n│ ────────── │\r\n│ Command summary (automatic) │\r\n│ ╭────────╮ │\r\n");
                } else if round != 6 {
                    if round < 7 { print!("Permission request ({} remaining)\r\n", 7 - round); }
                    print!("╭────────────────────────────╮\r\n│ Sample {round} │\r\n│ ─────────── │\r\n");
                }
                if round == 5 {
                    print!("│ ╭────────╮ │\r\n│ │ echo sample-{round} │ │\r\n│ ╰────────╯ │\r\n");
                } else {
                    let status = if round == 8 && page == 0 {
                        "↓ 10 more lines below · pgdn/space to view before approving"
                    } else if round == 8 {
                        "↑ 10 lines above · pgup to scroll up"
                    } else if page == 0 {
                        "↓ 1 more line below · pgdn/space to view before approving"
                    } else { "↑ 1 line above · pgup to scroll up" };
                    print!("│ │ echo sample-{round}-{page} │ │\r\n│ {status} │\r\n");
                }
                let (question, remember) = if round == 8 {
                    ("Do you want to allow this?", "Yes, and remember these paths for this session")
                } else { ("Do you want to run this command?", "Yes, remember for this session") };
                print!("│ {question} │\r\n");
                for (i, label) in ["Yes", remember, "No (Esc)"].iter().enumerate() {
                    if round == 7 && choice != i + 1 { continue; }
                    let marker = if choice == i + 1 { '❯' } else { ' ' };
                    print!("│ {marker} {}. {label} │\r\n", i + 1);
                }
                let scroll = if round == 5 { "" } else { "pgup/pgdn to scroll · " };
                if round == 8 {
                    print!("│ ↑/↓ navigate · pgup/pgdn scroll · ctrl+e explain · enter select · esc cancel │\r\n");
                } else {
                    print!("│ ↑/↓ to navigate · {scroll}enter to select · esc to cancel │\r\n");
                }
                print!("╰────────────────────────────╯");
                io::stdout().flush()?;
                match byte()? {
                    b'\r' if round == 5 || page == 1 => {
                        fs::write(path(&format!("decision-{round}")), choice.to_string())?;
                        break;
                    }
                    b'\x1b' if byte()? == b'[' => match byte()? {
                        b'A' if choice > 1 => choice -= 1,
                        b'B' if choice < 3 => {
                            choice += 1;
                            if round == 7 && choice == 2 { wait_for("release-queue-redraw")?; }
                        },
                        b'5' if byte()? == b'~' => page = 0,
                        b'6' if byte()? == b'~' => page = 1,
                        _ => return Err(io::Error::other("unexpected approval navigation")),
                    },
                    _ => return Err(io::Error::other("unexpected input before command review")),
                }
            }
        }
        let editor = |draft: &str| {
            print!("\x1b[2J\x1b[H[Current]  Sessions   Issues  →\r\n──────────────────────────────────────\r\n❯ {draft}\r\n──────────────────────────────────────\r\nInteractive               sample-model");
            io::stdout().flush()
        };
        editor("")?;
        let mut paste = Vec::new();
        while !paste.ends_with(b"\x1b[201~") && paste.len() < 512 { paste.push(byte()?); }
        let message = paste.strip_prefix(b"\x1b[200~").and_then(|p| p.strip_suffix(b"\x1b[201~"))
            .ok_or_else(|| io::Error::other("expected a single follow-up paste"))?;
        editor(&String::from_utf8_lossy(message))?;
        if byte()? != b'\r' { return Err(io::Error::other("follow-up not submitted")); }
        editor("")?;
    }
    while receiver.recv().is_ok() {}
    Ok(())
}

#[cfg(any(windows, unix))]
fn verification_terminal(provider: &str) -> io::Result<()> {
    let show = |draft: &str| {
        if provider == "codex" {
            let text = if draft.is_empty() { "Ask Codex to do anything" } else { draft };
            print!("\x1b[?2004h\x1b[2J\x1b[H› {text}");
            if draft.is_empty() { print!("\x1b[1;3H"); }
        } else {
            let footer = if provider == "claude" { "? for shortcuts" } else { "Interactive · Manual Approval" };
            print!("\x1b[?2004h\x1b[2J\x1b[H─────────\r\n❯ {draft}\r\n─────────\r\n{footer}");
        }
        io::stdout().flush()
    };
    let directory = PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").unwrap());
    fs::create_dir_all(&directory)?;
    let mut input = io::stdin().lock();
    let mut packet = [0; 1024];
    let mut bytes = Vec::new();
    let mut sequence = 0;
    let delivery_fixture = env::current_dir()?.join("verification-delivery-fixture").is_file();
    let delivery_mode = directory.join(format!("{provider}-delivery-mode"));
    let mut awaiting_tool_approval = false;
    let native_mcp = provider == "codex" && env::current_dir()?.join("codex-mcp-permission-fixture").is_file();
    let mut approval_selection: usize = 1;
    let mut approval_operation = String::new();
    let mut approval_keys = Vec::new();
    let show_mcp = |selected:usize, operation:&str| -> io::Result<()> {
        print!("\x1b[?2004h\x1b[2J\x1b[HField 1/1\r\nAllow the workflow MCP server to run tool \"verification_request\"?\r\n\r\noperation: {operation}\r\n\r\n");
        for (index,(label,description)) in [("Allow","Run the tool and continue."),
            ("Allow for this session","Run the tool and remember this choice for this session."),
            ("Always allow","Run the tool and remember this choice for future requests."),
            ("Cancel","Cancel this tool call")].iter().enumerate() {
            print!("{} {}. {label}  {description}\r\n",if selected==index+1 {"›"}else{" "},index+1);
        }
        print!("enter to submit | esc to cancel");
        io::stdout().flush()
    };
    show("")?;
    loop {
        let size = input.read(&mut packet)?;
        if size == 0 { return Ok(()); }
        bytes.extend_from_slice(&packet[..size]);
        let mut submitted = bytes.last() == Some(&b'\r');
        if delivery_fixture {
            fs::OpenOptions::new().create(true).append(true)
                .open(directory.join(format!("{provider}-delivery-wire.bin")))?
                .write_all(&packet[..size])?;
            let mode = fs::read_to_string(&delivery_mode)?;
            if !submitted && mode != "normal" {
                if !bytes.ends_with(b"\x1b[201~") { continue; }
                match mode.as_str() {
                    // Consume the complete paste without echoing it in the composer.
                    "consume" => submitted = true,
                    // A real Enter from the Terminal view can submit the hidden draft.
                    "hidden" => continue,
                    // The test releases the echo after the application's observation deadline.
                    "delayed" => {
                        let start = std::time::Instant::now();
                        while fs::read_to_string(&delivery_mode)? == "delayed" {
                            if start.elapsed() > std::time::Duration::from_secs(30) {
                                return Err(io::Error::other("fixture echo was never released"));
                            }
                            std::thread::sleep(std::time::Duration::from_millis(20));
                        }
                    }
                    _ => return Err(io::Error::other("unknown delivery fixture mode")),
                }
            }
        }
        if awaiting_tool_approval {
            approval_keys.extend_from_slice(&packet[..size]);
            if submitted {
                fs::write(directory.join(format!("{provider}-tool-approval.bin")), &approval_keys)?;
                bytes.clear();
                awaiting_tool_approval = false;
                show("")?;
            } else if native_mcp {
                if bytes.ends_with(b"\x1b[B") { approval_selection=(approval_selection+1).min(4); }
                if bytes.ends_with(b"\x1b[A") { approval_selection=approval_selection.saturating_sub(1).max(1); }
                bytes.clear();
                show_mcp(approval_selection,&approval_operation)?;
            }
            continue;
        }
        let draft = String::from_utf8_lossy(&bytes).replace("\x1b[200~", "").replace("\x1b[201~", "");
        if submitted {
            sequence += 1;
            fs::write(directory.join(format!("{provider}-verification-{sequence}.bin")), &bytes)?;
            bytes.clear();
            if sequence == 1 && env::current_dir()?.join("verification-tool-approval-fixture").is_file()
                && !directory.join(format!("{provider}-tool-approval.bin")).is_file()
            {
                approval_operation = draft.split_once("operation ").and_then(|(_,tail)|tail.split_whitespace().next()).unwrap_or("sample").to_owned();
                if native_mcp {
                    show_mcp(approval_selection,&approval_operation)?;
                } else {
                    let (heading,footer)=if provider=="claude" {("Do you want to proceed?","Esc to cancel")} else {("Permission request","Enter to select · Esc to cancel")};
                    print!("\x1b[?2004h\x1b[2J\x1b[HMCP tool\r\nTool: workflow:verification_request\r\nArguments: operation={approval_operation}\r\n{heading}\r\n❯ 1. Allow once\r\n  2. Deny\r\n{footer}");
                    io::stdout().flush()?;
                }
                awaiting_tool_approval = true;
            } else { show("")?; }
        } else {
            show(&draft)?;
        }
        if bytes.len() > 64 * 1024 { return Err(io::Error::other("fixture input too large")); }
    }
}

fn notification_terminal() -> io::Result<()> {
    let signal = |kind: &str| print!("\x1b]7501;state={kind}:app=codex\x1b\\");
    let ready = || print!("\x1b[?2004h\x1b[2J\x1b[HDone.\r\n› Ask Codex to do anything\x1b[2;3H");
    signal("idle");
    ready();
    io::stdout().flush()?;
    let mut pending = false;
    let mut bytes = Vec::new();
    for byte in io::stdin().bytes() {
        let byte = byte?;
        if byte != b'\r' && byte != b'\n' {
            bytes.push(byte);
            continue;
        }
        let command = String::from_utf8_lossy(&bytes).replace("\x1b[200~", "").replace("\x1b[201~", "");
        bytes.clear();
        if command.trim().is_empty() { continue; }
        signal("working");
        print!("\x1b[2J\x1b[HWorking…");
        io::stdout().flush()?;
        std::thread::sleep(std::time::Duration::from_millis(1800));
        if !pending && matches!(command.trim(), "question" | "approval") {
            pending = true;
            if command.trim() == "question" {
                print!("\x1b]7501;state=blocked:app=codex:kind=question\x1b\\");
                print!("\x1b[2J\x1b[HQuestion 1/1 (1 unanswered)\r\nWhich files should I check?\r\n› 1. Only one\r\n  2. All files\r\nTab to add notes · Enter to submit answer · Esc to interrupt");
            } else {
                print!("\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\");
                print!("\x1b[2J\x1b[HWould you like to run the following command?\r\n$ echo fixture\r\n› 1. Yes, proceed\r\n  2. No\r\nPress enter to confirm or esc to cancel");
            }
        } else {
            pending = false;
            if command.trim() == "error" { signal("error"); } else { signal("done"); }
            ready();
        }
        io::stdout().flush()?;
    }
    Ok(())
}

// Controlled raw TUI: redraw on terminal resize and record submitted input exactly once.
fn layout_raw_mode() -> io::Result<()> {
    #[cfg(windows)] {
        use std::ffi::c_void;
        #[link(name="kernel32")] extern "system" {
            fn GetStdHandle(kind:u32)->*mut c_void;
            fn GetConsoleMode(h:*mut c_void,m:*mut u32)->i32;
            fn SetConsoleMode(h:*mut c_void,m:u32)->i32;
        }
        let input=unsafe{GetStdHandle(-10_i32 as u32)};let mut mode=0;
        if unsafe{GetConsoleMode(input,&mut mode)==0||SetConsoleMode(input,(mode&!7)|0x200)==0}{return Err(io::Error::last_os_error());}
    }
    #[cfg(unix)] if !std::process::Command::new("/bin/stty").args(["raw","-echo"]).status()?.success(){return Err(io::Error::other("fixture raw input unavailable"));}
    Ok(())
}
fn layout_terminal_size()->io::Result<(u16,u16)> {
    #[cfg(windows)] {
        use std::ffi::c_void;
        #[repr(C)] #[derive(Default)] struct Coord{x:i16,y:i16}
        #[repr(C)] #[derive(Default)] struct Rect{left:i16,top:i16,right:i16,bottom:i16}
        #[repr(C)] #[derive(Default)] struct Info{size:Coord,cursor:Coord,attributes:u16,window:Rect,maximum:Coord}
        #[link(name="kernel32")] extern "system"{fn GetStdHandle(kind:u32)->*mut c_void;fn GetConsoleScreenBufferInfo(h:*mut c_void,v:*mut Info)->i32;}
        let mut info=Info::default();if unsafe{GetConsoleScreenBufferInfo(GetStdHandle(-11_i32 as u32),&mut info)}==0{return Err(io::Error::last_os_error());}
        return Ok(((info.window.right-info.window.left+1).max(1)as u16,(info.window.bottom-info.window.top+1).max(1)as u16));
    }
    #[cfg(unix)] {
        #[repr(C)] #[derive(Default)] struct Size{rows:u16,cols:u16,x:u16,y:u16}
        extern "C"{fn ioctl(fd:std::os::raw::c_int,request:std::os::raw::c_ulong,...)->std::os::raw::c_int;}
        #[cfg(target_os="macos")] const REQUEST:std::os::raw::c_ulong=0x40087468;
        #[cfg(not(target_os="macos"))] const REQUEST:std::os::raw::c_ulong=0x5413;
        let mut size=Size::default();if unsafe{ioctl(0,REQUEST,&mut size)}!=0{return Err(io::Error::last_os_error());}
        return Ok((size.cols.max(1),size.rows.max(1)));
    }
    #[allow(unreachable_code)] Err(io::Error::other("fixture terminal size unavailable"))
}
fn layout_terminal(provider:&str)->io::Result<()> {
    layout_raw_mode()?;
    if env::current_dir()?.join("terminal-memory-fixture").is_file(){let row="synthetic terminal output ".repeat(12);for _ in 0..4096{println!("{row}");}}
    let(tx,rx)=std::sync::mpsc::sync_channel(8);
    std::thread::spawn(move||{let mut input=io::stdin().lock();loop{let mut packet=[0;1024];match input.read(&mut packet){Ok(0)=>break,Ok(n)=>if tx.send(packet[..n].to_vec()).is_err(){break},Err(e)if e.kind()==io::ErrorKind::Interrupted=>continue,Err(_)=>break}}});
    let mut draft=Vec::<u8>::new();let mut pending=Vec::<u8>::new();let mut previous=None;let mut dirty=true;
    let mut torn = false;
    loop {
        match rx.recv_timeout(std::time::Duration::from_millis(12)){
            Ok(bytes)=>{pending.extend(bytes);while !pending.is_empty(){
                if pending[0]==0x1b{
                    if pending.len()<6&&(b"\x1b[200~".starts_with(&pending)||b"\x1b[201~".starts_with(&pending)){break;}
                    if pending.starts_with(b"\x1b[200~")||pending.starts_with(b"\x1b[201~"){pending.drain(..6);continue;}
                    pending.remove(0);continue;
                }
                let byte=pending.remove(0);dirty=true;
                match byte {
                    b'\r'|b'\n'=>{
                        let line=std::str::from_utf8(&draft).map_err(|_|io::Error::other("fixture UTF8 incomplete"))?;
                        let folder=PathBuf::from(env::var_os("WORKFLOW_TEST_INPUT_DIR").ok_or_else(||io::Error::other("fixture input directory absent"))?);fs::create_dir_all(&folder)?;
                        let mut log=fs::OpenOptions::new().create(true).append(true).open(folder.join(format!("{provider}.txt")))?;writeln!(log,"{line}")?;
                        if line=="exit"{return Ok(());}draft.clear();
                    }
                    0x7f|0x08=>{if let Ok(text)=std::str::from_utf8(&draft){if let Some((offset,_))=text.char_indices().last(){draft.truncate(offset);}}}
                    0x20..=0xff=>{if draft.len()>=64*1024{return Err(io::Error::other("fixture input budget exceeded"));}draft.push(byte);}
                    _=>{}
                }
            }}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)=>return Ok(()),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)=>{}
        }
        let size=layout_terminal_size()?;
        if (dirty||previous!=Some(size))&&std::str::from_utf8(&draft).is_ok(){
            // Leave a torn composer on screen until the PTY requests a redraw.
            if cfg!(windows) && provider == "claude" && draft == b"start " && !torn {
                torn = true;
                let border = "─".repeat(size.0.into());
                let mode = "  auto mode on (shift+tab to cycle)";
                if env::current_dir()?.join("terminal-memory-fixture").is_file() {
                    print!("\x1b[?2004h\x1b[2J\x1b[HGenerated split\r\n❯ old\r\n❯ start \r\n{border}\r\n{mode}\r\n{mode}");
                } else {
                    print!("\x1b[?2004h\x1b[2J\x1b[HGenerated split\r\n{border}\r\n───\r\n❯ start \r\n{border}\r\n───\r\n{mode}");
                }
                io::stdout().flush()?;
                previous = Some(size);
                dirty = false;
                continue;
            }
            // A real raw TUI redraws on terminal resize; canonical echo does not.
            print!("\x1b[?2004h\x1b[2J\x1b[HReady > {}",std::str::from_utf8(&draft).unwrap());io::stdout().flush()?;previous=Some(size);dirty=false;
        }
    }
}
