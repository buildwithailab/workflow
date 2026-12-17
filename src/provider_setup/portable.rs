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
const DIGEST: &str =
    "Resmî sürümde paket için tek bir SHA-256 değeri doğrulanamadı. İndirme durduruldu.";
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
    size: Option<u64>,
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

fn request(url: &Url, metadata: bool) -> Result<Response> {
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
        200 | 301 | 302 | 303 | 307 | 308 => Ok(res),
        407 => bail!("Proxy kimlik doğrulaması gerekli (407). Kurumun ağ ayarlarını kontrol et."),
        429 => bail!(
            "İndirme sunucusu istekleri geçici olarak sınırladı (429). Daha sonra tekrar dene."
        ),
        code => bail!("CLI paketi indirilemedi (HTTP {code})."),
    }
}

fn redirect(url: &Url, res: &Response) -> Result<Url> {
    let location = res
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .context(INVALID)?;
    url.join(location).map_err(|_| anyhow::anyhow!(INVALID))
}

fn fetch(address: &str, metadata: bool) -> Result<Response> {
    let mut url = Url::parse(address).map_err(|_| anyhow::anyhow!(INVALID))?;
    let origin = url.host_str().context(INVALID)?.to_owned();
    ensure!(
        matches!(origin.as_str(), "github.com" | "downloads.claude.ai"),
        INVALID
    );
    for _ in 0..5 {
        ensure!(allowed(&url, &origin), INVALID);
        let res = request(&url, metadata)?;
        if res.status().as_u16() == 200 {
            return Ok(res);
        }
        url = redirect(&url, &res)?;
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

pub(super) fn version(s: &str) -> Result<&str> {
    ensure!(
        s.len() <= 32
            && s.split('.').count() == 3
            && s.split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit())),
        INVALID
    );
    Ok(s)
}

// Resolve once. Pin the checksum and payload to the same release even
// when the publisher cuts another release while downloading.
fn latest(repo: &str) -> Result<String> {
    let url = Url::parse(&format!("https://github.com/{repo}/releases/latest"))?;
    let res = request(&url, true)?;
    ensure!(res.status().is_redirection(), INVALID);
    Ok(redirect(&url, &res)?.into())
}

fn single_digest<'a>(mut values: impl Iterator<Item = &'a str>) -> Result<String> {
    let value = values.next().context(DIGEST)?;
    ensure!(
        values.next().is_none()
            && value.len() == 64
            && value.bytes().all(|b| b.is_ascii_hexdigit()),
        DIGEST
    );
    Ok(value.to_ascii_lowercase())
}

fn checksum_file(data: &[u8], asset: &str) -> Result<String> {
    let text = std::str::from_utf8(data).context(DIGEST)?;
    single_digest(text.lines().filter_map(|line| {
        let mut columns = line.split_ascii_whitespace();
        let hash = columns.next()?;
        let file = columns.next()?;
        (file.strip_prefix('*').unwrap_or(file) == asset && columns.next().is_none())
            .then_some(hash)
    }))
}

// Codex and Gemini don't publish checksum files for these ZIPs. Match
// GitHub's generated asset row, never user-authored release notes. Do not
// follow links or infer a checksum from a neighbouring asset.
fn asset_digest(data: &[u8], path: &str) -> Result<String> {
    let text = std::str::from_utf8(data).context(DIGEST)?;
    let href = format!(" href=\"{path}\"");
    let mut rows = text
        .split("<li ")
        .skip(1)
        .filter_map(|s| s.split_once("</li>").map(|(row, _)| row))
        .filter(|row| row.contains(&href));
    let row = rows.next().context(DIGEST)?;
    ensure!(
        rows.next().is_none() && row.matches(" href=\"").count() == 1,
        DIGEST
    );
    single_digest(
        row.split(">sha256:")
            .skip(1)
            .map(|s| s.split('<').next().unwrap_or_default()),
    )
}

fn github_asset(provider: &str) -> Result<(&'static str, &'static str, &'static str)> {
    Ok(match provider {
        "copilot" => ("copilot-win32-x64.zip", "copilot.exe", "v"),
        "codex" => (
            "codex-x86_64-pc-windows-msvc.exe.zip",
            "codex-x86_64-pc-windows-msvc.exe",
            "rust-v",
        ),
        "gemini" => ("gemini-cli-bundle.zip", "gemini.js", "v"),
        _ => bail!(INVALID),
    })
}

// Manual links use the same asset names as the verified installer. No request
// is made while listing options, even for Claude's versioned executable.
pub(super) fn github_download_url(provider: &str) -> Option<String> {
    let repo = source(provider)?;
    let (asset, _, _) = github_asset(provider).ok()?;
    Some(format!(
        "https://github.com/{repo}/releases/latest/download/{asset}"
    ))
}

fn claude_version(latest: &[u8]) -> Result<&str> {
    let text = std::str::from_utf8(latest).map_err(|_| anyhow::anyhow!(INVALID))?;
    version(text.trim())
}

fn claude_binary(ver: &str) -> String {
    format!("{CLAUDE}/{ver}/win32-x64/claude.exe")
}

pub(crate) fn claude_download_url(manual: Option<&str>) -> Result<String> {
    source("claude").context(INVALID)?;
    match manual {
        Some(ver) => Ok(claude_binary(version(ver.trim())?)),
        None => {
            let latest = metadata(&format!("{CLAUDE}/latest"))?;
            Ok(claude_binary(claude_version(&latest)?))
        }
    }
}

fn release(
    provider: &str,
    resolve: impl FnOnce(&str) -> Result<String>,
    mut load: impl FnMut(&str) -> Result<Vec<u8>>,
) -> Result<Package> {
    let repo = source(provider).context(INVALID)?;
    let package = if provider == "claude" {
        let latest = load(&format!("{CLAUDE}/latest"))?;
        let ver = claude_version(&latest)?;
        let manifest: Value =
            serde_json::from_slice(&load(&format!("{CLAUDE}/{ver}/manifest.json"))?)
                .map_err(|_| anyhow::anyhow!(INVALID))?;
        let file = &manifest["platforms"]["win32-x64"];
        ensure!(file["binary"] == "claude.exe", INVALID);
        Package {
            url: claude_binary(ver),
            version: ver.into(),
            sha256: file["checksum"].as_str().context(INVALID)?.into(),
            size: Some(file["size"].as_u64().context(INVALID)?),
            entry: "claude.exe",
        }
    } else {
        let (asset, entry, prefix) = github_asset(provider)?;
        let location = resolve(repo)?;
        let tag = location
            .strip_prefix(&format!("https://github.com/{repo}/releases/tag/"))
            .context(INVALID)?;
        let ver = version(tag.strip_prefix(prefix).context(INVALID)?)?;
        let base = format!("/{repo}/releases/download/{tag}");
        let path = format!("{base}/{asset}");
        let sha256 = if provider == "copilot" {
            checksum_file(
                &load(&format!("https://github.com{base}/SHA256SUMS.txt"))?,
                asset,
            )?
        } else {
            asset_digest(
                &load(&format!(
                    "https://github.com/{repo}/releases/expanded_assets/{tag}"
                ))?,
                &path,
            )?
        };
        Package {
            url: format!("https://github.com{path}"),
            version: ver.into(),
            entry,
            sha256,
            size: None,
        }
    };
    ensure!(
        package.size.is_none_or(|n| (1..=MAX_DOWNLOAD).contains(&n))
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
        ensure!(count <= package.size.unwrap_or(MAX_DOWNLOAD), INTEGRITY);
        sha.update(&buf[..n]);
        let percent = package.size.map_or(0, |size| count * 100 / size);
        if percent > last {
            progress(percent);
            last = percent;
        }
        file.write_all(&buf[..n])
            .map_err(|_| anyhow::anyhow!(WRITE))?;
    }
    ensure!(
        count > 0
            && package.size.is_none_or(|size| count == size)
            && format!("{:x}", sha.finalize()).eq_ignore_ascii_case(&package.sha256),
        INTEGRITY
    );
    file.sync_all().map_err(|_| anyhow::anyhow!(WRITE))?;
    if last != 100 {
        progress(100);
    }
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
    let mut package = release(provider, latest, metadata)?;
    let response = fetch(&package.url, false)?;
    // Some proxies use chunked transfer. Always enforce the streaming cap
    // and publisher digest, even when Content-Length isn't available.
    if let Some(length) = response.content_length() {
        ensure!(
            (1..=MAX_DOWNLOAD).contains(&length) && package.size.is_none_or(|size| size == length),
            INTEGRITY
        );
        package.size = Some(length);
    }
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
        external_path(&sandbox),
        provider,
        Some(&package.version),
    )
    .map_err(|_| anyhow::anyhow!("İndirilen CLI sürümü doğrulanamadı."))?;
    fs::remove_dir_all(&sandbox).map_err(|_| anyhow::anyhow!(WRITE))?;
    Ok(installed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_downloads_use_fixed_official_assets() {
        for (id, repo, asset) in [
            ("codex", "openai/codex", "codex-x86_64-pc-windows-msvc.exe.zip"),
            ("copilot", "github/copilot-cli", "copilot-win32-x64.zip"),
            ("gemini", "google-gemini/gemini-cli", "gemini-cli-bundle.zip"),
        ] {
            assert_eq!(
                github_download_url(id).unwrap(),
                format!("https://github.com/{repo}/releases/latest/download/{asset}")
            );
        }
        assert!(github_download_url("claude").is_none());
        assert!(github_download_url("other").is_none());
        assert_eq!(claude_version(b"1.2.3\n").unwrap(), "1.2.3");
        assert_eq!(
            claude_download_url(Some(" 1.2.3 ")).unwrap(),
            "https://downloads.claude.ai/claude-code-releases/1.2.3/win32-x64/claude.exe"
        );
        for bad in ["", "latest", "1.2", "../1.2.3", "https://invalid.test", "1.2.3?x=1"] {
            assert!(claude_download_url(Some(bad)).is_err());
            assert!(claude_version(bad.as_bytes()).is_err());
        }
    }

    #[test]
    fn github_uses_one_pinned_release_and_exact_digest() {
        let sha = "a".repeat(64);
        for (id, tag, asset) in [
            ("copilot", "v1.2.3", "copilot-win32-x64.zip"),
            (
                "codex",
                "rust-v1.2.3",
                "codex-x86_64-pc-windows-msvc.exe.zip",
            ),
            ("gemini", "v1.2.3", "gemini-cli-bundle.zip"),
        ] {
            let repo = source(id).unwrap();
            let path = format!("/{repo}/releases/download/{tag}/{asset}");
            let location = format!("https://github.com/{repo}/releases/tag/{tag}");
            let load = |text: &str| {
                release(
                    id,
                    |_| Ok(location.clone()),
                    |url| {
                        let expected = if id == "copilot" {
                            format!(
                                "https://github.com/{repo}/releases/download/{tag}/SHA256SUMS.txt"
                            )
                        } else {
                            format!("https://github.com/{repo}/releases/expanded_assets/{tag}")
                        };
                        assert_eq!(url, expected);
                        Ok(text.as_bytes().to_vec())
                    },
                )
            };
            let record = if id == "copilot" {
                format!("{sha}  {asset}\n")
            } else {
                format!("<li class=\"item\"><a href=\"{path}\"></a><span>sha256:{sha}</span></li>")
            };
            let package = load(&record).unwrap();
            assert_eq!(package.url, format!("https://github.com{path}"));
            assert_eq!(package.version, "1.2.3");
            assert_eq!(package.sha256, sha);
            for bad in [
                record.repeat(2),
                record.replace(&sha, "bad"),
                record.replace(asset, "other.zip"),
                String::new(),
            ] {
                assert!(load(&bad).is_err());
            }
            for invalid in [
                location.replace(repo, "other/repo"),
                location.replace("github.com", "github.com.invalid"),
                format!("{location}-rc"),
                format!("{location}?v=1"),
            ] {
                assert!(release(id, |_| Ok(invalid), |_| panic!()).is_err());
            }
        }
    }
    #[test]
    fn claude_uses_only_its_manifest_and_bounds_the_size() {
        for size in [0, 123, MAX_DOWNLOAD + 1] {
            let result = release(
                "claude",
                |_| panic!(),
                |url| {
                    if url == format!("{CLAUDE}/latest") {
                        return Ok(b"1.2.3".to_vec());
                    }
                    assert_eq!(url, format!("{CLAUDE}/1.2.3/manifest.json"));
                    Ok(serde_json::to_vec(
                        &serde_json::json!({"platforms":{"win32-x64":{"binary":"claude.exe","checksum":"a".repeat(64),"size":size}}}),
                    )?)
                },
            );
            assert_eq!(result.is_ok(), size == 123);
        }
    }
    #[test]
    fn never_uses_the_digest_of_an_adjacent_asset() {
        let wrong = "b".repeat(64);
        let other =
            format!(r#"<li class="row"><a href="/other"></a><span>sha256:{wrong}</span></li>"#);
        let missing = r#"<li class="row"><a href="/wanted"></a></li>"#;
        for rows in [format!("{other}{missing}"), format!("{missing}{other}")] {
            assert!(asset_digest(rows.as_bytes(), "/wanted").is_err());
        }
    }
    #[test]
    fn chunked_download_still_requires_exact_digest() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let data = b"complete";
        let p = Package {
            url: String::new(),
            version: "1.2.3".into(),
            entry: "tool.exe",
            size: None,
            sha256: format!("{:x}", Sha256::digest(data)),
        };
        assert!(copy_verified(&data[..3], &dir.join("truncated"), &p, |_| {}).is_err());
        let progress = std::cell::Cell::new(0);
        copy_verified(&data[..], &dir.join("whole"), &p, |n| progress.set(n)).unwrap();
        assert_eq!(progress.get(), 100);
        fs::remove_dir_all(dir).unwrap();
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
        assert!(release("other", |_| panic!(), |_| panic!()).is_err());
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
                size: Some(bytes.len() as u64),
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
