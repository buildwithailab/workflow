use super::{npm_command, npm_for_install, terminal, WINGET_FLAGS};
use crate::provider_network;
use anyhow::{bail, ensure, Context, Result};
use std::{
    io::Read,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

const CONFIG: &str = "npm kayıt sunucusu okunamadı. npm ayarlarını kontrol et.";
const START: &str = "Kurulum programı başlatılamadı.";
const TIMEOUT: &str = "Kurulum zaman aşımına uğradı.";
const PROXY: &str = "Proxy kimlik doğrulaması gerekli (407). Kurumun ağ ayarlarını kontrol et.";
const TLS: &str = "Kurulum sunucusunun sertifikası doğrulanamadı.";
const NETWORK: &str = "Kurulum sunucusuna ulaşılamadı. Ağ ve proxy ayarlarını kontrol et.";

// Keep tool output private. Drain both pipes so a chatty installer cannot
// stall, and retain only bounded diagnostics for local classification.
struct CommandResult {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn execute(cmd: &mut Command, seconds: u64) -> Result<CommandResult> {
    let mut child = cmd
        .creation_flags(0x08000000)
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| anyhow::anyhow!(START))?;
    let job = terminal::Job::new(child.id()).map_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
        anyhow::anyhow!(START)
    })?;
    fn drain(mut stream: impl Read + Send + 'static) -> mpsc::Receiver<Vec<u8>> {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = (&mut stream).take(32769).read_to_end(&mut bytes);
            let _ = std::io::copy(&mut stream, &mut std::io::sink());
            let _ = tx.send(bytes);
        });
        rx
    }
    let stdout = drain(child.stdout.take().context(START)?);
    let stderr = drain(child.stderr.take().context(START)?);
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let status = loop {
        if let Some(status) = child.try_wait().context(START)? {
            break status;
        }
        if Instant::now() >= deadline {
            drop(job);
            let _ = child.kill();
            let _ = child.wait();
            bail!(TIMEOUT);
        }
        thread::sleep(Duration::from_millis(30));
    };
    drop(job);
    let read = |rx: mpsc::Receiver<Vec<u8>>| {
        rx.recv_timeout(Duration::from_secs(2))
            .map_err(|_| anyhow::anyhow!(TIMEOUT))
    };
    Ok(CommandResult {
        status,
        stdout: read(stdout)?,
        stderr: read(stderr)?,
    })
}

fn run(cmd: &mut Command, seconds: u64) -> Result<String> {
    checked(execute(cmd, seconds)?)
}

fn checked(output: CommandResult) -> Result<String> {
    let CommandResult {
        status,
        stdout: bytes,
        stderr,
    } = output;
    if !status.success() {
        let error = String::from_utf8_lossy(&stderr).to_ascii_uppercase();
        if error.contains("E407") || error.contains("407 PROXY") {
            bail!(PROXY);
        }
        if [
            "CERT_",
            "SELF_SIGNED",
            "UNABLE_TO_VERIFY",
            "UNABLE_TO_GET_ISSUER",
        ]
        .iter()
        .any(|s| error.contains(s))
        {
            bail!(TLS);
        }
        if [
            "ENOTFOUND",
            "ECONNRESET",
            "ETIMEDOUT",
            "ECONNREFUSED",
            "EAI_AGAIN",
        ]
        .iter()
        .any(|s| error.contains(s))
        {
            bail!(NETWORK);
        }
        bail!("Kurulum tamamlanamadı ({status}).");
    }
    Ok(String::from_utf8_lossy(&bytes).trim().to_owned())
}

pub(super) fn supported_node() -> Option<PathBuf> {
    let node = terminal::node_exe()?;
    let version = run(
        Command::new(&node)
            .current_dir(std::env::temp_dir())
            .arg("--version"),
        5,
    )
    .ok()?;
    (version
        .trim_start_matches('v')
        .split('.')
        .next()?
        .parse::<u32>()
        .ok()?
        >= 22)
        .then_some(node)
}

static PREFIX_CACHE: Mutex<Option<(Instant, Option<PathBuf>)>> = Mutex::new(None);

pub(crate) fn npm_prefix() -> Option<PathBuf> {
    // Missing providers share one npm invocation. Look for the actual files
    // on every scan so an installation is visible immediately.
    let mut cache = PREFIX_CACHE.lock().ok()?;
    if let Some((at, path)) = &*cache {
        if at.elapsed() < Duration::from_secs(10) {
            return path.clone();
        }
    }
    let result = query_prefix();
    *cache = Some((Instant::now(), result.clone()));
    result
}

fn query_prefix() -> Option<PathBuf> {
    let npm = terminal::executable("npm", None).filter(|p| p.is_absolute())?;
    let prefix = run(
        npm_command(&npm, "prefix -g")?.current_dir(std::env::temp_dir()),
        3,
    )
    .ok()?;
    let path = PathBuf::from(&prefix);
    (prefix.len() <= 32768 && prefix.lines().count() == 1 && path.is_absolute()).then_some(path)
}

fn registry(settings: &str, scope: &str) -> Result<Option<String>> {
    ensure!(settings.len() <= 32768, CONFIG);
    let get = |key: &str| {
        settings
            .lines()
            .filter_map(|line| line.split_once('='))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case(key))
            .map(|(_, v)| v.trim())
            .filter(|v| !matches!(*v, "" | "null" | "undefined"))
    };
    if get("https-proxy").is_some() || get("proxy").is_some() {
        return Ok(None);
    }
    let raw = get(&format!("{scope}:registry"))
        .or_else(|| get("registry"))
        .context(CONFIG)?;
    // Never put query strings, authentication or fragments in proxy cache keys.
    let mut url = url::Url::parse(raw).map_err(|_| anyhow::anyhow!(CONFIG))?;
    ensure!(
        matches!(url.scheme(), "https" | "http") && url.host_str().is_some(),
        CONFIG
    );
    url.set_query(None);
    url.set_fragment(None);
    url.set_password(None)
        .map_err(|_| anyhow::anyhow!(CONFIG))?;
    url.set_username("").map_err(|_| anyhow::anyhow!(CONFIG))?;
    Ok(Some(url.into()))
}

pub(super) fn winget_id(provider: &str) -> Option<&'static str> {
    match provider {
        "copilot" => Some("GitHub.Copilot"),
        "codex" => Some("OpenAI.Codex"),
        "claude" => Some("Anthropic.ClaudeCode"),
        _ => None,
    }
}

// Include native installations whose aliases or PATH changes are not yet
// visible to this process. Only look for known files in provider-specific
// locations, never recursively search user folders or launch during discovery.
pub(crate) fn native_candidates(provider: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let Some(id) = winget_id(provider) else {
        return paths;
    };
    for (env, relative) in [
        ("LOCALAPPDATA", r"Microsoft\WinGet"),
        ("ProgramFiles", "WinGet"),
    ] {
        let Some(root) = std::env::var_os(env)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        else {
            continue;
        };
        let base = root.join(relative);
        let name = format!("{provider}.exe");
        paths.push(base.join("Links").join(&name));
        let package = base
            .join("Packages")
            .join(format!("{id}_Microsoft.Winget.Source_8wekyb3d8bbwe"));
        paths.push(package.join(&name));
        if provider == "codex" {
            let arch = if cfg!(target_arch = "aarch64") {
                "aarch64"
            } else {
                "x86_64"
            };
            paths.push(package.join(format!("codex-{arch}-pc-windows-msvc.exe")));
        }
        if provider == "copilot" {
            for dir in [
                "GitHubCopilotCLI",
                "GitHub Copilot CLI",
                "GitHub",
                r"Programs\GitHub Copilot CLI",
            ] {
                paths.push(root.join(dir).join(&name));
            }
        }
    }
    paths
}

fn existing_install(code: Option<i32>) -> bool {
    // WinGet HRESULTs UPDATE_NOT_APPLICABLE and PACKAGE_ALREADY_INSTALLED.
    matches!(code.map(|n| n as u32), Some(0x8A15002B | 0x8A150061))
}

fn check_install(output: CommandResult, method: &str) -> Result<bool> {
    let code = output.status.code();
    if method == "winget" {
        if existing_install(code) {
            return Ok(true);
        }
        match code.map(|c| c as u32) {
            Some(0x8A15003A) => bail!(
                "Kurum ilkesi WinGet kurulumuna izin vermiyor. BT ekibine başvur (0x8A15003A)."
            ),
            Some(0x8A150008) => {
                bail!("WinGet paketi indiremedi. Ağ ve proxy ayarlarını kontrol et (0x8A150008).")
            }
            Some(0x8A150011) => {
                bail!("WinGet paket bütünlüğünü doğrulayamadı. Kurulum durduruldu (0x8A150011).")
            }
            _ => {}
        }
    }
    checked(output)?;
    Ok(false)
}

pub(super) fn install(provider: &str, method: &str) -> Result<PathBuf> {
    let (scope, package) = match provider {
        "copilot" => ("@github", "@github/copilot"),
        "codex" => ("@openai", "@openai/codex"),
        "claude" => ("@anthropic-ai", "@anthropic-ai/claude-code"),
        "gemini" => ("@google", "@google/gemini-cli"),
        _ => bail!("Sağlayıcı desteklenmiyor."),
    };
    let mut cmd = match method {
        "npm" => {
            let npm = npm_for_install().context("npm ve Node.js 22+ gerekli.")?;
            let make = |args: &str| npm_command(&npm, args).context("PowerShell bulunamadı.");
            let mut config = make(&format!(
                "config get '{scope}:registry' registry proxy https-proxy -g"
            ))?;
            let settings = run(config.current_dir(std::env::temp_dir()), 12)
                .map_err(|_| anyhow::anyhow!(CONFIG))?;
            let mut cmd = make(&format!("install -g '{package}'"))?;
            if let Some(address) = registry(&settings, scope)? {
                provider_network::system_plan(&address)?.apply(&mut cmd);
            }
            cmd
        }
        "winget" => {
            let winget = winget_id(provider).context("Kurulum yöntemi geçersiz.")?;
            let exe = terminal::executable("winget", None)
                .filter(|p| p.is_absolute())
                .context("WinGet bulunamadı.")?;
            let mut cmd = Command::new(exe);
            cmd.args(["install", "--exact", "--source", "winget", "--id", winget])
                .args(WINGET_FLAGS);
            provider_network::configure_winget(&mut cmd, provider)?;
            cmd
        }
        _ => bail!("Kurulum yöntemi geçersiz."),
    };
    let output = execute(cmd.current_dir(std::env::temp_dir()), 300)?;
    let existing = check_install(output, method)?;
    // Prefer this installer's files over an unrelated copy earlier on PATH.
    let paths = if method == "npm" {
        let prefix = query_prefix();
        if let Ok(mut cache) = PREFIX_CACHE.lock() {
            *cache = Some((Instant::now(), prefix.clone()));
        }
        prefix
            .and_then(|dir| terminal::executable_in(&dir, provider))
            .into_iter()
            .collect()
    } else {
        let mut paths = native_candidates(provider);
        if let Some(path) = terminal::executable(provider, None) {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
        paths
    };
    let sandbox = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&sandbox).context(START)?;
    let installed = paths.into_iter().find(|p| {
        p.is_absolute()
            && terminal::executable_file(p)
            && !terminal::is_editor_bootstrap(p)
            && verify(p, &sandbox, provider, None).is_ok()
    });
    let _ = std::fs::remove_dir_all(sandbox);
    installed.context(if existing {
        "WinGet paketi kurulu görüyor ancak çalışan CLI doğrulanamadı. Program seç ile gerçek CLI dosyasını göster."
    } else {
        "Kurulum bitti ancak CLI çalıştırılamadı veya sürümü doğrulanamadı. Program seç ile dosyayı göster."
    })
}

pub(super) fn verify(
    exe: &Path,
    home: &Path,
    provider: &str,
    expected: Option<&str>,
) -> Result<()> {
    let mut cmd = if exe.ends_with("gemini.js") {
        let mut cmd = Command::new(supported_node().context("Node.js 22+ gerekli.")?);
        cmd.arg(exe);
        cmd
    } else if terminal::uses_windows_script(exe) {
        npm_command(exe, "--version").context(START)?
    } else {
        Command::new(exe)
    };
    // Verification must not touch any of the user's CLI profiles.
    cmd.env_clear().current_dir(home);
    if terminal::uses_windows_script(exe) {
        cmd.env("WORKFLOW_NPM_PROGRAM", exe);
    } else {
        cmd.arg("--version");
    }
    let mut search = Vec::new();
    if terminal::uses_windows_script(exe) {
        if let Some(node) = terminal::node_exe() {
            if let Some(dir) = node.parent() {
                search.push(dir.to_path_buf());
            }
        }
    }
    if let Some(root) = std::env::var_os("SystemRoot") {
        search.push(PathBuf::from(root).join("System32"));
    }
    cmd.env("PATH", std::env::join_paths(search).context(START)?);
    for name in [
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Some(v) = std::env::var_os(name) {
            cmd.env(name, v);
        }
    }
    for name in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "COPILOT_HOME",
        "CLAUDE_CONFIG_DIR",
        "GEMINI_CLI_HOME",
        "CODEX_HOME",
    ] {
        cmd.env(name, home);
    }
    let output = run(&mut cmd, if expected.is_some() { 30 } else { 12 })?;
    ensure!(
        matches_version(&output, provider, expected),
        "İndirilen CLI sürümü doğrulanamadı."
    );
    Ok(())
}

fn matches_version(output: &str, provider: &str, expected: Option<&str>) -> bool {
    // A different CLI, a bootstrap message or a version mentioned only in
    // an update notice must not turn a failed install into a success.
    let Some(line) = output.lines().map(str::trim).find(|s| !s.is_empty()) else {
        return false;
    };
    let value = match provider {
        "copilot" => line
            .strip_prefix("GitHub Copilot CLI ")
            .map(|s| s.strip_suffix('.').unwrap_or(s)),
        "claude" => line.strip_suffix(" (Claude Code)"),
        "codex" => line.strip_prefix("codex-cli "),
        "gemini" => Some(line),
        _ => None,
    };
    value.is_some_and(|v| {
        let v = v.strip_prefix('v').unwrap_or(v);
        super::portable::version(v).is_ok() && expected.is_none_or(|wanted| v == wanted)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_matches_exact_version_on_first_line() {
        for (id, sample) in [
            ("copilot", "GitHub Copilot CLI 1.2.3.\r\nUpdate available"),
            ("codex", "codex-cli 1.2.3"),
            ("claude", "1.2.3 (Claude Code)"),
            ("gemini", "v1.2.3"),
        ] {
            assert!(matches_version(sample, id, Some("1.2.3")));
            assert!(matches_version(sample, id, None));
            assert!(!matches_version(sample, id, Some("1.2.30")));
            for other in ["codex", "claude", "copilot", "gemini"] {
                if id != other {
                    assert!(!matches_version(sample, other, None));
                }
            }
        }
        for sample in ["1.2.30", "1.2.3-beta", "v1.2.4\nUpdate to 1.2.3", "1.2.3.."] {
            assert!(!matches_version(sample, "gemini", Some("1.2.3")));
        }
    }
    #[test]
    fn only_winget_existing_codes_allow_recovery() {
        for code in [0x8A15002Bu32, 0x8A150061] {
            assert!(existing_install(Some(code as i32)));
        }
        for code in [0u32, 1, 0x8A150011, 0x8A15003A, 0x8A150008] {
            assert!(!existing_install(Some(code as i32)));
        }
        assert!(!existing_install(None));
    }
    #[test]
    fn npm_never_accepts_winget_status_and_other_failures_stay_errors() {
        use std::os::windows::process::ExitStatusExt;
        let output = |code| CommandResult {
            status: std::process::ExitStatus::from_raw(code),
            stdout: vec![],
            stderr: vec![],
        };
        for code in [0x8A15002B, 0x8A150061] {
            assert!(check_install(output(code), "npm").is_err());
            assert!(check_install(output(code), "winget").unwrap());
        }
        for code in [0x8A15003A, 0x8A150008, 0x8A150011, 1] {
            assert!(check_install(output(code), "winget").is_err());
        }
    }
    #[test]
    fn registry_respects_scope_and_existing_proxy() {
        for scope in ["@openai", "@github", "@google", "@anthropic-ai"] {
            let base = "registry=https://registry.npmjs.org/\nproxy=null\nhttps-proxy=null\n";
            let scoped = format!(
                "{base}{scope}:registry=https://packages.invalid/npm/?path=ignored#section"
            );
            assert_eq!(
                registry(&scoped, scope).unwrap().unwrap(),
                "https://packages.invalid/npm/"
            );
            assert_eq!(
                registry(base, scope).unwrap().unwrap(),
                "https://registry.npmjs.org/"
            );
            assert!(registry("https-proxy=http://localhost/", scope)
                .unwrap()
                .is_none());
            assert!(registry("registry=file:///unused", scope).is_err());
        }
    }
}
