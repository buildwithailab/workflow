#[cfg(not(windows))]
use crate::core::run;
use crate::{
    core::{string, Core},
    terminal,
};
#[cfg(target_os = "macos")]
use anyhow::Context;
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
#[cfg(windows)]
mod portable;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use std::process::Command;
#[cfg(windows)]
pub(crate) use windows::npm_prefix;

#[cfg(windows)]
const WINGET: &str = "winget install --exact --source winget --id ";
#[cfg(windows)]
const WINGET_FLAGS: [&str; 3] = [
    "--disable-interactivity",
    "--accept-source-agreements",
    "--accept-package-agreements",
];

#[cfg(windows)]
fn npm_for_install() -> Option<PathBuf> {
    windows::supported_node()?;
    terminal::executable("npm", None).filter(|p| p.is_absolute())
}

#[cfg(not(windows))]
fn npm_for_install() -> Option<PathBuf> {
    if !cfg!(any(windows, target_os = "macos")) {
        return None;
    }
    let npm = terminal::executable("npm", None).filter(|path| path.is_absolute())?;
    terminal::executable("node", None)
        .is_some_and(|exe| {
            run(
                &std::env::temp_dir(),
                &exe.to_string_lossy(),
                &["--version".into()],
            )
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| {
                String::from_utf8_lossy(&out.stdout)
                    .trim()
                    .trim_start_matches('v')
                    .split('.')
                    .next()?
                    .parse::<u32>()
                    .ok()
            })
            .is_some_and(|major| major >= 22)
        })
        .then_some(npm)
}

#[cfg(windows)]
fn npm_command(npm: &Path, arguments: &str) -> Option<Command> {
    let powershell = PathBuf::from(std::env::var_os("SystemRoot")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = Command::new(powershell);
    command
        .env("WORKFLOW_NPM_PROGRAM", npm)
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!(
            "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & $env:WORKFLOW_NPM_PROGRAM {arguments}; exit $LASTEXITCODE"
        ));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    Some(command)
}

#[cfg(windows)]
fn winget_option(package: &str, available: bool) -> Value {
    json!({"id":"winget","command":format!("{WINGET}{package} {}", WINGET_FLAGS.join(" ")),"available":available})
}

pub fn options() -> Value {
    #[cfg(windows)]
    let winget = cfg!(windows) && terminal::executable("winget", None).is_some();
    #[cfg(not(windows))]
    let npm = npm_for_install().is_some();
    #[cfg(target_os = "macos")]
    return json!({
        "codex":[{"id":"npm","command":"npm install --global --prefix ~/.local @openai/codex","available":npm}],
        "claude":[{"id":"npm","command":"npm install --global --prefix ~/.local @anthropic-ai/claude-code","available":npm}],
        "gemini":[{"id":"npm","command":"npm install --global --prefix ~/.local @google/gemini-cli","available":npm}],
        "copilot":[{"id":"npm","command":"npm install --global --prefix ~/.local @github/copilot","available":npm}]
    });
    #[cfg(windows)]
    {
        let node = windows::supported_node().is_some();
        let npm = node && terminal::executable("npm", None).is_some_and(|p| p.is_absolute());
        let mut methods = json!({
            "codex":[winget_option("OpenAI.Codex", winget)],
            "claude":[winget_option("Anthropic.ClaudeCode", winget)],
            "copilot":[winget_option("GitHub.Copilot", winget)],
            "gemini":[]
        });
        for (id, package) in [
            ("codex", "@openai/codex"),
            ("claude", "@anthropic-ai/claude-code"),
            ("copilot", "@github/copilot"),
            ("gemini", "@google/gemini-cli"),
        ] {
            let list = methods[id].as_array_mut().unwrap();
            list.insert(0,json!({"id":"npm","command":format!("npm.cmd install -g {package}"),"available":npm}));
            if let Some(source) = portable::source(id) {
                list.push(
                    json!({"id":"portable", "source":source, "available":id!="gemini"||node}),
                );
            }
        }
        methods
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = npm;
        json!({})
    }
}

// Serialize only installation and program changes, never terminal operations.
static SETUP: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn lock_setup() -> Result<std::sync::MutexGuard<'static, ()>> {
    SETUP
        .try_lock()
        .map_err(|_| anyhow::anyhow!("Bir kurulum zaten devam ediyor."))
}
pub fn select(core: &Core, args: &Value) -> Result<Value> {
    let _guard = lock_setup()?;
    let provider = string(args, "provider")?;
    if !matches!(provider, "codex" | "claude" | "copilot" | "gemini") {
        bail!("Sağlayıcı geçersiz");
    }
    let exe = Path::new(string(args, "path")?);
    if !exe.is_absolute() || !terminal::executable_file(exe) {
        bail!("Program dosyası bulunamadı");
    }
    if terminal::is_editor_bootstrap(exe) {
        bail!("Bu dosya VS Code yardımcı betiği. Gerçek CLI programını seç.");
    }
    save_selection(core, provider, exe)?;
    Ok(json!(true))
}
fn save_selection(core: &Core, provider: &str, exe: &Path) -> Result<()> {
    let mut db = core.db.lock().unwrap();
    let previous = db["providers"].clone();
    db["providers"][provider]["executable"] = json!(crate::core::external_path(exe));
    if let Err(err) = core.save_workspace(&db) {
        db["providers"] = previous;
        return Err(err);
    }
    Ok(())
}

pub fn install(core: &Core, args: &Value) -> Result<Value> {
    let provider = string(args, "provider")?;
    let method = string(args, "method")?;
    if !cfg!(any(windows, target_os = "macos")) || args["confirmed"] != true {
        bail!("Kurulum komutunu önce onayla.");
    }
    let _guard = lock_setup()?;
    #[cfg(target_os = "macos")]
    {
        if method != "npm" {
            bail!("Kurulum yöntemi geçersiz.");
        }
        let package = match provider {
            "codex" => "@openai/codex",
            "claude" => "@anthropic-ai/claude-code",
            "copilot" => "@github/copilot",
            "gemini" => "@google/gemini-cli",
            _ => bail!("Sağlayıcı desteklenmiyor."),
        };
        crate::platform::macos::install_provider(
            &npm_for_install().context("npm ve Node.js 22+ gerekli.")?,
            package,
        )?;
        return Ok(json!(true));
    }
    #[cfg(windows)]
    {
        if method == "portable" {
            let package = portable::download(&core.directory, provider, |percent| {
                core.emit(
                    "provider-download",
                    json!({"provider":provider,"percent":percent}),
                );
            })?;
            save_selection(core, provider, &package.program)?;
            package.keep();
        } else {
            windows::install(provider, method)?;
            // Use the package just installed even when another CLI occurs
            // earlier on PATH. WinGet's aliases may require a new shell.
            let installed = if method == "npm" {
                npm_prefix().and_then(|prefix| terminal::executable_in(&prefix, provider))
            } else {
                terminal::executable(provider, None)
            };
            if let Some(path) = installed {
                save_selection(core, provider, &path)?;
            } else {
                bail!("Kurulum bitti ancak CLI bulunamadı. Program seç ile dosyayı göster.");
            }
        }
        Ok(json!(true))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        bail!("Kurulum yöntemi geçersiz.")
    }
}
