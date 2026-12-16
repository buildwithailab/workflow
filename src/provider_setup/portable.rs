//! Windows portable CLIs. Only trusted release coordinates live here. The UI
//! supplies a provider name, never a URL, command, checksum or output path.
use super::windows;
use crate::{
    core::{external_path, safe_path},
    provider_network,
};
use anyhow::{bail, ensure, Context, Result};
use reqwest::{
    blocking::{Client, Response},
    redirect::Policy,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;
use uuid::Uuid;

const INVALID: &str = "Resmî CLI paketi veya doğrulama bilgisi geçersiz.";
const NETWORK: &str = "CLI paketi indirilemedi. Ağ ve proxy ayarlarını kontrol et.";
const INTEGRITY: &str = "Paket boyutu veya SHA-256 değeri eşleşmedi. Kurulum durduruldu.";
const WRITE: &str = "CLI paketi yazılamadı. Disk alanını ve klasör izinlerini kontrol et.";
const UNSAFE: &str = "CLI arşivinin içeriği güvenli biçimde açılamadı.";
const MAX_DOWNLOAD: u64 = 600 * 1024 * 1024;
const MAX_EXPANDED: u64 = 1200 * 1024 * 1024;
const CLAUDE: &str = "https://downloads.claude.ai/claude-code-releases";

pub(super) fn source(provider: &str) -> Option<&'static str> {
    if !cfg!(target_arch = "x86_64") {
        return None;
    }
    Some(match provider {
        "claude" => CLAUDE,
        "copilot" => "github/copilot-cli",
        "codex" => "openai/codex",
        "gemini" => "google-gemini/gemini-cli",
        _ => return None,
    })
}

struct Package {
    url: String,
    version: String,
    sha256: String,
    size: u64,
    entry: &'static str,
}

fn allowed(url: &Url, origin: &str) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (host == origin
            || (origin == "github.com"
                && matches!(
                    host,
                    "release-assets.githubusercontent.com" | "objects.githubusercontent.com"
                )))
}

fn fetch(address: &str, metadata: bool) -> Result<Response> {
    let mut url = Url::parse(address).map_err(|_| anyhow::anyhow!(INVALID))?;
    let origin = url.host_str().context(INVALID)?.to_owned();
    ensure!(
        matches!(
            origin.as_str(),
            "github.com" | "api.github.com" | "downloads.claude.ai"
        ),
        INVALID
    );
    for _ in 0..5 {
        ensure!(allowed(&url, &origin), INVALID);
        let mut target = url.clone();
        target.set_query(None);
        let builder = Client::builder()
            .redirect(Policy::none())
            .user_agent(concat!("Workflow/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(if metadata { 40 } else { 300 }));
        let client = provider_network::system_http_client(builder, target.as_str())?
            .build()
            .map_err(|_| anyhow::anyhow!(NETWORK))?;
        let res = client
            .get(url.clone())
            .send()
            .map_err(|_| anyhow::anyhow!(NETWORK))?;
        match res.status().as_u16() {
            200 => return Ok(res),
            301 | 302 | 303 | 307 | 308 => {
                let location = res
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .context(INVALID)?;
                url = url.join(location).map_err(|_| anyhow::anyhow!(INVALID))?;
            }
            407 => {
                bail!("Proxy kimlik doğrulaması gerekli (407). Kurumun ağ ayarlarını kontrol et.")
            }
            403 | 429
                if origin == "api.github.com"
                    && res
                        .headers()
                        .get("x-ratelimit-remaining")
                        .is_some_and(|v| v == "0") =>
            {
                bail!("GitHub istek sınırına ulaşıldı. Daha sonra veya başka bir kurulum yöntemiyle dene.")
            }
            code => bail!("CLI paketi indirilemedi (HTTP {code})."),
        }
    }
    bail!(INVALID)
}

fn metadata(url: &str) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    fetch(url, true)?
        .take(2_097_153)
        .read_to_end(&mut data)
        .map_err(|_| anyhow::anyhow!(NETWORK))?;
    ensure!(data.len() <= 2_097_152, INVALID);
    Ok(data)
}

fn version(s: &str) -> Result<&str> {
    ensure!(
        s.len() <= 32
            && s.split('.').count() == 3
            && s.split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit())),
        INVALID
    );
    Ok(s)
}

fn release(provider: &str, mut load: impl FnMut(&str) -> Result<Vec<u8>>) -> Result<Package> {
    let repo = source(provider).context(INVALID)?;
    let package = if provider == "claude" {
        let latest = load(&format!("{CLAUDE}/latest"))?;
        let ver = version(
            std::str::from_utf8(&latest)
                .map_err(|_| anyhow::anyhow!(INVALID))?
                .trim(),
        )?;
        let manifest: Value =
            serde_json::from_slice(&load(&format!("{CLAUDE}/{ver}/manifest.json"))?)
                .map_err(|_| anyhow::anyhow!(INVALID))?;
        let file = &manifest["platforms"]["win32-x64"];
        ensure!(file["binary"] == "claude.exe", INVALID);
        Package {
            url: format!("{CLAUDE}/{ver}/win32-x64/claude.exe"),
            version: ver.into(),
            sha256: file["checksum"].as_str().context(INVALID)?.into(),
            size: file["size"].as_u64().context(INVALID)?,
            entry: "claude.exe",
        }
    } else {
        let (asset, entry, prefix) = match provider {
            "copilot" => ("copilot-win32-x64.zip", "copilot.exe", "v"),
            "codex" => (
                "codex-x86_64-pc-windows-msvc.exe.zip",
                "codex-x86_64-pc-windows-msvc.exe",
                "rust-v",
            ),
            "gemini" => ("gemini-cli-bundle.zip", "gemini.js", "v"),
            _ => bail!(INVALID),
        };
        let data = load(&format!(
            "https://api.github.com/repos/{repo}/releases/latest"
        ))?;
        let info: Value = serde_json::from_slice(&data).map_err(|_| anyhow::anyhow!(INVALID))?;
        ensure!(
            info["draft"] == false && info["prerelease"] == false,
            INVALID
        );
        let tag = info["tag_name"].as_str().context(INVALID)?;
        let ver = version(tag.strip_prefix(prefix).context(INVALID)?)?;
        let mut files = info["assets"]
            .as_array()
            .context(INVALID)?
            .iter()
            .filter(|v| v["name"] == asset);
        let file = files.next().context(INVALID)?;
        let url = format!("https://github.com/{repo}/releases/download/{tag}/{asset}");
        ensure!(
            files.next().is_none() && file["browser_download_url"] == url,
            INVALID
        );
        Package {
            url,
            version: ver.into(),
            entry,
            sha256: file["digest"]
                .as_str()
                .and_then(|v| v.strip_prefix("sha256:"))
                .context(INVALID)?
                .into(),
            size: file["size"].as_u64().context(INVALID)?,
        }
    };
    ensure!(
        (1..=MAX_DOWNLOAD).contains(&package.size)
            && package.sha256.len() == 64
            && package.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        INVALID
    );
    Ok(package)
}

fn copy_verified(
    mut reader: impl Read,
    path: &Path,
    package: &Package,
    progress: impl Fn(u64),
) -> Result<()> {
    let mut file = File::create_new(path).map_err(|_| anyhow::anyhow!(WRITE))?;
    let mut sha = Sha256::new();
    let mut buf = [0; 64 * 1024];
    let mut count = 0;
    let mut last = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|_| anyhow::anyhow!(NETWORK))?;
        if n == 0 {
            break;
        }
        count += n as u64;
        ensure!(count <= package.size, INTEGRITY);
        sha.update(&buf[..n]);
        let percent = count * 100 / package.size;
        if percent > last {
            progress(percent);
            last = percent;
        }
        file.write_all(&buf[..n])
            .map_err(|_| anyhow::anyhow!(WRITE))?;
    }
    ensure!(
        count == package.size
            && format!("{:x}", sha.finalize()).eq_ignore_ascii_case(&package.sha256),
        INTEGRITY
    );
    file.sync_all().map_err(|_| anyhow::anyhow!(WRITE))?;
    Ok(())
}

fn valid_name(name: &str) -> bool {
    name.len() <= 240
        && name
            .strip_suffix('/')
            .unwrap_or(name)
            .split('/')
            .all(|part| {
                let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
                !part.is_empty()
                    && !part.ends_with('.')
                    && !part.eq_ignore_ascii_case(".git")
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                    && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                    && !(stem.len() == 4
                        && (stem.starts_with("COM") || stem.starts_with("LPT"))
                        && stem.as_bytes()[3].is_ascii_digit())
            })
}

fn unpack(archive: &Path, dir: &Path) -> Result<()> {
    let mut zip = zip::ZipArchive::new(File::open(archive)?)?;
    ensure!(zip.len() <= 4096, UNSAFE);
    let mut remaining = MAX_EXPANDED;
    for index in 0..zip.len() {
        let mut item = zip.by_index(index)?;
        let name = item.name();
        ensure!(
            valid_name(name) && !item.is_symlink() && item.size() <= remaining,
            UNSAFE
        );
        let path = safe_path(dir, name)?;
        if item.is_dir() {
            fs::create_dir_all(path)?;
            continue;
        }
        fs::create_dir_all(path.parent().context(UNSAFE)?)?;
        let mut file = File::create_new(path)?;
        let size = item.size();
        ensure!(
            std::io::copy(&mut (&mut item).take(size + 1), &mut file)? == size,
            UNSAFE
        );
        remaining -= size;
    }
    Ok(())
}

// Only freshly created, unselected directories are rolled back on failure.
pub(super) struct Installed {
    directory: PathBuf,
    pub(super) program: PathBuf,
    keep: bool,
}
impl Installed {
    pub(super) fn keep(mut self) {
        self.keep = true;
    }
}
impl Drop for Installed {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }
}

pub(super) fn download(root: &Path, provider: &str, progress: impl Fn(u64)) -> Result<Installed> {
    if provider == "gemini" {
        windows::supported_node().context("Node.js 22+ gerekli.")?;
    }
    let package = release(provider, metadata)?;
    let response = fetch(&package.url, false)?;
    ensure!(
        response.content_length().is_none_or(|v| v == package.size),
        INTEGRITY
    );
    prepare(root, provider, &package, response, progress)
}

fn prepare(
    root: &Path,
    provider: &str,
    package: &Package,
    reader: impl Read,
    progress: impl Fn(u64),
) -> Result<Installed> {
    let parent = safe_path(root, "portable-cli")?;
    fs::create_dir_all(&parent).map_err(|_| anyhow::anyhow!(WRITE))?;
    let directory = parent.join(format!("{provider}-{}-{}", package.version, Uuid::new_v4()));
    fs::create_dir(&directory).map_err(|_| anyhow::anyhow!(WRITE))?;
    let mut installed = Installed {
        program: directory.join(package.entry),
        directory,
        keep: false,
    };
    let dir = &installed.directory;
    if provider == "claude" {
        copy_verified(reader, &installed.program, package, progress)?;
    } else {
        let zip = dir.join("package.zip");
        copy_verified(reader, &zip, package, progress)?;
        unpack(&zip, dir).map_err(|_| anyhow::anyhow!(UNSAFE))?;
        fs::remove_file(zip).map_err(|_| anyhow::anyhow!(WRITE))?;
    }
    ensure!(installed.program.is_file(), INVALID);
    if provider == "codex" {
        let exe = dir.join("codex.exe");
        ensure!(!exe.exists(), INVALID);
        fs::rename(&installed.program, &exe).map_err(|_| anyhow::anyhow!(WRITE))?;
        installed.program = exe;
    }
    let sandbox = dir.join(".version-check");
    fs::create_dir(&sandbox).map_err(|_| anyhow::anyhow!(WRITE))?;
    windows::verify(
        external_path(&installed.program),
        &package.version,
        external_path(&sandbox),
    )
    .map_err(|_| anyhow::anyhow!("İndirilen CLI sürümü doğrulanamadı."))?;
    fs::remove_dir_all(&sandbox).map_err(|_| anyhow::anyhow!(WRITE))?;
    Ok(installed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_cannot_redirect_install_or_omit_integrity_checks() {
        let mut info = serde_json::json!({
            "tag_name":"v1.2.3","draft":false,"prerelease":false,
            "assets":[{"name":"copilot-win32-x64.zip","size":10,
              "digest":format!("sha256:{}","a".repeat(64)),
              "browser_download_url":"https://github.com/github/copilot-cli/releases/download/v1.2.3/copilot-win32-x64.zip"}]
        });
        let load = |data: &Value| release("copilot", |_| Ok(serde_json::to_vec(data)?));
        assert!(load(&info).is_ok());
        for key in ["digest", "size", "browser_download_url", "name"] {
            let mut invalid = info.clone();
            invalid["assets"][0][key] = Value::Null;
            assert!(load(&invalid).is_err());
        }
        info["prerelease"] = Value::Bool(true);
        assert!(load(&info).is_err());
    }
    #[test]
    fn rejects_untrusted_downloads_and_paths() {
        for bad in [
            "http://github.com/x",
            "https://github.com.evil.invalid/",
            "https://localhost/",
            "https://github.com:8080/a",
            "file:///x",
            "https://release-assets.githubusercontent.com.evil.invalid/a",
        ] {
            assert!(!allowed(&Url::parse(bad).unwrap(), "github.com"));
        }
        for bad in [
            "a/../bin",
            "NUL.txt",
            "a\\bin",
            "C:/file",
            "/abs",
            "a/b:ads",
            "COM1",
            "dir./a",
            "x//b",
            "../",
            "a/.git/config",
        ] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert!(valid_name("bin/tool-v1.2.exe"));
        for raw in ["../v", "2/2.1.2", "1.2", "1.0.3-beta", ".."] {
            assert!(version(raw).is_err());
        }
        assert!(release("other", |_| panic!()).is_err());
    }
    #[test]
    fn rollback_partial_and_corrupt_packages() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let bytes = b"invalid";
        for id in ["copilot", "codex", "claude", "gemini"] {
            let mut p = Package {
                url: String::new(),
                version: "1.0.0".into(),
                sha256: format!("{:x}", Sha256::digest(bytes)),
                size: bytes.len() as u64,
                entry: "test.exe",
            };
            for data in [&bytes[..1], &bytes[..], b"invalid!" as &[u8]] {
                assert!(prepare(&root, id, &p, data, |_| {}).is_err());
            }
            p.sha256 = "0".repeat(64);
            assert!(prepare(&root, id, &p, &bytes[..], |_| {}).is_err());
            assert_eq!(fs::read_dir(root.join("portable-cli")).unwrap().count(), 0);
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    #[ignore = "Downloads and version-checks official Windows x64 packages in a disposable profile"]
    fn live_portable_packages() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let mut failed = Vec::new();
        for id in ["gemini", "copilot", "codex", "claude"] {
            match download(&root, id, |_| {}) {
                Ok(program) => {
                    assert!(program.program.is_file());
                    println!("{id} verified");
                }
                Err(e) => {
                    println!("{id}: {e}");
                    failed.push(id);
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
        assert!(failed.is_empty(), "{failed:?}");
    }
}
