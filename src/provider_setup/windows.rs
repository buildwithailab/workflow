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
fn run(cmd: &mut Command, seconds: u64) -> Result<String> {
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
    let bytes = read(stdout)?;
    if !status.success() {
        let error = String::from_utf8_lossy(&read(stderr)?).to_ascii_uppercase();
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

pub(crate) fn npm_prefix() -> Option<PathBuf> {
    // Missing providers share one npm invocation. Look for the actual files
    // on every scan so an installation is visible immediately.
    static CACHE: Mutex<Option<(Instant, Option<PathBuf>)>> = Mutex::new(None);
    let mut cache = CACHE.lock().ok()?;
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

pub(super) fn install(provider: &str, method: &str) -> Result<()> {
    let (scope, package, winget) = match provider {
        "copilot" => ("@github", "@github/copilot", "GitHub.Copilot"),
        "codex" => ("@openai", "@openai/codex", "OpenAI.Codex"),
        "claude" => (
            "@anthropic-ai",
            "@anthropic-ai/claude-code",
            "Anthropic.ClaudeCode",
        ),
        "gemini" => ("@google", "@google/gemini-cli", ""),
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
        "winget" if !winget.is_empty() => {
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
    run(cmd.current_dir(std::env::temp_dir()), 300)?;
    Ok(())
}

pub(super) fn verify(exe: &Path, expected: &str, home: &Path) -> Result<()> {
    let mut cmd = if exe.ends_with("gemini.js") {
        let mut cmd = Command::new(supported_node().context("Node.js 22+ gerekli.")?);
        cmd.arg(exe);
        cmd
    } else {
        Command::new(exe)
    };
    // Verification must not touch any of the user's CLI profiles.
    cmd.env_clear().current_dir(home).arg("--version");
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
    let output = run(&mut cmd, 30)?;
    ensure!(
        matches_version(&output, expected),
        "İndirilen CLI sürümü doğrulanamadı."
    );
    Ok(())
}

fn matches_version(output: &str, expected: &str) -> bool {
    // Copilot ends its version line with a period. Ignore update notices.
    output
        .lines()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| {
            line.split_whitespace().any(|v| {
                let v = v.strip_prefix('v').unwrap_or(v);
                v.strip_suffix('.').unwrap_or(v) == expected
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_matches_exact_version_on_first_line() {
        for sample in [
            "GitHub Copilot CLI 1.2.3.\r\nUpdate available",
            "codex-cli 1.2.3",
            "1.2.3 (Claude Code)",
            "v1.2.3",
        ] {
            assert!(matches_version(sample, "1.2.3"));
        }
        for sample in ["1.2.30", "1.2.3-beta", "v1.2.4\nUpdate to 1.2.3", "1.2.3.."] {
            assert!(!matches_version(sample, "1.2.3"));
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
