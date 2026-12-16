use crate::{config::Config, singleton, utils::dirs};
use anyhow::{Context as _, Result};
use chrono::Utc;
use clash_verge_logging::{Type, logging};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use sha2::{Digest as _, Sha256};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};
use tauri_plugin_updater::{Update, UpdaterExt as _};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub version: String,
    pub body: Option<String>,
    pub available: bool,
    pub signed: bool,
}

pub struct SilentUpdater {
    update_ready: AtomicBool,
    manual_cancel: Mutex<Option<CancellationToken>>,
    background_cancel: Mutex<Option<CancellationToken>>,
}

singleton!(SilentUpdater, SILENT_UPDATER);

impl SilentUpdater {
    const fn new() -> Self {
        Self {
            update_ready: AtomicBool::new(false),
            manual_cancel: Mutex::new(None),
            background_cancel: Mutex::new(None),
        }
    }

    pub fn is_update_ready(&self) -> bool {
        self.update_ready.load(Ordering::Acquire)
    }
}

#[derive(Serialize, Deserialize, specta::Type)]
struct UpdateCacheMeta {
    version: String,
    downloaded_at: String,
    #[cfg(windows)]
    #[serde(default)]
    manifest: serde_json::Value,
    #[cfg(windows)]
    #[serde(default)]
    manual: bool,
    #[cfg(windows)]
    #[serde(default)]
    github_sha256: Option<String>,
}

impl SilentUpdater {
    fn cache_dir() -> Result<PathBuf> {
        Ok(dirs::app_home_dir()?.join("update_cache"))
    }

    fn write_cache(bytes: &[u8], update: &Update, _manual: bool) -> Result<()> {
        let version = &update.version;
        let cache_dir = Self::cache_dir()?;
        std::fs::create_dir_all(&cache_dir)
            .with_context(|| format!("failed to create update cache directory {}", cache_dir.display()))?;

        let bin_path = cache_dir.join("pending_update.bin");
        std::fs::write(&bin_path, bytes)
            .with_context(|| format!("failed to write update cache {}", bin_path.display()))?;

        let meta = UpdateCacheMeta {
            version: version.to_string(),
            downloaded_at: Utc::now().to_rfc3339(),
            #[cfg(windows)]
            manifest: update.raw_json.clone(),
            #[cfg(windows)]
            manual: _manual,
            #[cfg(windows)]
            github_sha256: None,
        };
        let meta_path = cache_dir.join("pending_update.json");
        std::fs::write(&meta_path, serde_json::to_string_pretty(&meta)?)
            .with_context(|| format!("failed to write update metadata {}", meta_path.display()))?;

        logging!(
            info,
            Type::System,
            "Update cache written: version={}, size={} bytes",
            version,
            bytes.len()
        );
        Ok(())
    }

    #[cfg(windows)]
    fn write_github_cache(bytes: &[u8], version: &str, sha256: &str) -> Result<()> {
        let cache_dir = Self::cache_dir()?;
        std::fs::create_dir_all(&cache_dir)
            .with_context(|| format!("failed to create update cache directory {}", cache_dir.display()))?;

        let bin_path = cache_dir.join("pending_update.bin");
        std::fs::write(&bin_path, bytes)
            .with_context(|| format!("failed to write update cache {}", bin_path.display()))?;

        let meta = UpdateCacheMeta {
            version: version.to_owned(),
            downloaded_at: Utc::now().to_rfc3339(),
            manifest: serde_json::Value::Null,
            manual: true,
            github_sha256: Some(sha256.to_owned()),
        };
        let meta_path = cache_dir.join("pending_update.json");
        std::fs::write(&meta_path, serde_json::to_string_pretty(&meta)?)
            .with_context(|| format!("failed to write update metadata {}", meta_path.display()))?;

        logging!(
            info,
            Type::System,
            "GitHub release update cache written: version={}, size={} bytes",
            version,
            bytes.len()
        );
        Ok(())
    }

    fn read_cache_bytes() -> Result<Vec<u8>> {
        let bin_path = Self::cache_dir()?.join("pending_update.bin");
        std::fs::read(&bin_path).with_context(|| format!("failed to read update cache {}", bin_path.display()))
    }

    fn read_cache_meta() -> Result<UpdateCacheMeta> {
        let meta_path = Self::cache_dir()?.join("pending_update.json");
        let content = std::fs::read_to_string(meta_path)?;
        Ok(serde_json::from_str(&content)?)
    }

    fn delete_cache() {
        if let Ok(cache_dir) = Self::cache_dir()
            && cache_dir.exists()
        {
            if let Err(e) = std::fs::remove_dir_all(&cache_dir) {
                logging!(
                    warn,
                    Type::System,
                    "Failed to delete update cache {}: {e}",
                    cache_dir.display()
                );
            } else {
                logging!(info, Type::System, "Update cache deleted");
            }
        }
    }

    fn verified_cache(update: &Update) -> Option<Vec<u8>> {
        let meta = Self::read_cache_meta().ok()?;
        let bytes = if meta.version == update.version {
            Self::read_cache_bytes().and_then(|bytes| {
                update.verify(&bytes)?;
                Ok(bytes)
            })
        } else {
            Err(anyhow::anyhow!("server offers v{}", update.version))
        };
        match bytes {
            Ok(bytes) => Some(bytes),
            Err(e) => {
                logging!(info, Type::System, "Update cache v{} is unusable: {e:#}", meta.version);
                None
            }
        }
    }
}

#[cfg(not(windows))]
pub fn is_build_to_stable(current: &str, remote: &str) -> bool {
    let Some((base, build)) = current.trim_start_matches('v').split_once('+') else {
        return false;
    };
    !build.is_empty() && !base.contains('-') && base == remote.trim_start_matches('v')
}

/// Compares numeric version components after stripping version suffixes.
#[cfg(not(windows))]
fn version_lte(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("0")
            .split('.')
            .filter_map(|part| part.parse::<u64>().ok())
            .collect()
    };

    let a_parts = parse(a);
    let b_parts = parse(b);
    let len = a_parts.len().max(b_parts.len());

    for i in 0..len {
        let av = a_parts.get(i).copied().unwrap_or(0);
        let bv = b_parts.get(i).copied().unwrap_or(0);
        if av < bv {
            return true;
        }
        if av > bv {
            return false;
        }
    }
    true // equal
}

/// Same wire shape as the updater plugin's JS `DownloadEvent`.
#[derive(Clone, Serialize, specta::Type)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

#[cfg(not(windows))]
const MIRRORS: [&str; 2] = ["https://update.hwdns.net/", "https://gh-proxy.org/"];
/// A source delivering less than this per window is dropped for the next one.
const MIN_PROGRESS: u64 = 1024 * 1024;
const PROGRESS_WINDOW: Duration = Duration::from_secs(30);

/// The manifest's URL, then the other mirror, then GitHub itself.
#[cfg(not(windows))]
fn download_sources(url: &tauri::Url) -> Vec<tauri::Url> {
    let origin = MIRRORS
        .iter()
        .find_map(|mirror| url.as_str().strip_prefix(mirror))
        .unwrap_or(url.as_str());
    let mut sources = vec![url.clone()];
    if origin.starts_with("https://github.com/") {
        let candidates = MIRRORS.iter().map(|mirror| format!("{mirror}{origin}"));
        for candidate in candidates.chain([origin.to_owned()]) {
            if let Ok(candidate) = tauri::Url::parse(&candidate)
                && !sources.contains(&candidate)
            {
                sources.push(candidate);
            }
        }
    }
    sources
}

/// Tries every source with a throughput floor, then again stopping only on a stall, so a link
/// that is slow everywhere still finishes.
async fn download(update: &Update, on_event: impl Fn(DownloadEvent) + Sync) -> Result<Vec<u8>> {
    #[cfg(windows)]
    let sources = [update.download_url.clone()];
    #[cfg(not(windows))]
    let sources = download_sources(&update.download_url);
    let mut last_error = None;
    for floor in [MIN_PROGRESS, 1] {
        for url in &sources {
            logging!(info, Type::System, "Downloading update v{} from {url}", update.version);
            match download_from(update, url, floor, &on_event).await {
                Ok(bytes) => {
                    on_event(DownloadEvent::Finished);
                    return Ok(bytes);
                }
                Err(e) => {
                    logging!(warn, Type::System, "Update download from {url} failed: {e:#}");
                    last_error = Some(e);
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("no update download source")))
}

async fn download_from(
    update: &Update,
    url: &tauri::Url,
    floor: u64,
    on_event: &(impl Fn(DownloadEvent) + Sync),
) -> Result<Vec<u8>> {
    let mut source = update.clone();
    source.download_url = url.clone();
    let received = AtomicU64::new(0);
    let mut started = false;
    let fetch = source.download(
        |chunk_length, content_length| {
            if !std::mem::replace(&mut started, true) {
                on_event(DownloadEvent::Started { content_length });
            }
            received.fetch_add(chunk_length as u64, Ordering::Relaxed);
            on_event(DownloadEvent::Progress { chunk_length });
        },
        || {},
    );
    tokio::pin!(fetch);
    let mut seen = 0;
    loop {
        tokio::select! {
            result = &mut fetch => return Ok(result?),
            () = tokio::time::sleep(PROGRESS_WINDOW) => {
                let total = received.load(Ordering::Relaxed);
                anyhow::ensure!(total - seen >= floor, "only {} bytes in {PROGRESS_WINDOW:?}", total - seen);
                seen = total;
            }
        }
    }
}

#[cfg(windows)]
const GITHUB_REPO: &str = "ManYmf/RelayPilot";
#[cfg(windows)]
const GITHUB_LATEST_API: &str = "https://api.github.com/repos/ManYmf/RelayPilot/releases/latest";
#[cfg(windows)]
const ALLOWED_GITHUB_HOSTS: [&str; 4] = [
    "api.github.com",
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];
#[cfg(windows)]
const MAX_INSTALLER_BYTES: usize = 512 * 1024 * 1024;
#[cfg(windows)]
const MAX_CHECKSUMS_BYTES: usize = 256 * 1024;

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct GitHubReleaseCandidate {
    version: String,
    body: Option<String>,
    installer_name: String,
    installer_url: String,
    checksums_url: Option<String>,
}

#[cfg(windows)]
enum PreparedWindowsInstall {
    Signed {
        update: Box<Update>,
        bytes: Vec<u8>,
    },
    GitHubRelease {
        version: String,
        bytes: Vec<u8>,
        sha256: String,
    },
}

#[cfg(windows)]
enum PendingWindowsInstall {
    Signed { update: Box<Update>, bytes: Vec<u8> },
    GitHubRelease { version: String, bytes: Vec<u8> },
}

#[cfg(windows)]
fn parse_stable_version(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let version = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut parts = version.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if [major, minor, patch]
        .iter()
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some((major.parse().ok()?, minor.parse().ok()?, patch.parse().ok()?))
}

#[cfg(windows)]
fn parse_base_version(raw: &str) -> Option<(u64, u64, u64)> {
    let base = raw.trim().split(['-', '+']).next()?;
    parse_stable_version(base)
}

#[cfg(windows)]
fn is_newer_stable(candidate: &str, current: &str) -> bool {
    let Some(remote) = parse_stable_version(candidate) else {
        return false;
    };
    let Some(local) = parse_base_version(current) else {
        return false;
    };
    remote > local
}

#[cfg(windows)]
fn expected_installer_name(version: &str) -> String {
    format!("RelayPilot_{version}_x64-setup.exe")
}

#[cfg(windows)]
fn expected_release_asset_url(version: &str, name: &str) -> String {
    format!("https://github.com/{GITHUB_REPO}/releases/download/v{version}/{name}")
}

#[cfg(windows)]
fn is_allowed_github_url(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && url.host_str().is_some_and(|host| ALLOWED_GITHUB_HOSTS.contains(&host))
}

#[cfg(windows)]
fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(windows)]
fn parse_sha256sums(text: &str, asset_name: &str) -> Result<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(rest) = parts.next() else {
            continue;
        };
        let filename = rest.trim_start().trim_start_matches('*');
        if filename == asset_name {
            anyhow::ensure!(
                hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid SHA-256 entry for {asset_name} in SHA256SUMS.txt"
            );
            return Ok(hash.to_ascii_lowercase());
        }
    }
    anyhow::bail!("missing SHA-256 entry for {asset_name} in SHA256SUMS.txt")
}

#[cfg(windows)]
fn parse_github_release(payload: &serde_json::Value, current_version: &str) -> Option<GitHubReleaseCandidate> {
    if payload["draft"].as_bool() == Some(true) || payload["prerelease"].as_bool() == Some(true) {
        return None;
    }
    let tag_name = payload["tag_name"].as_str()?;
    let (major, minor, patch) = parse_stable_version(tag_name)?;
    let version = format!("{major}.{minor}.{patch}");
    if !is_newer_stable(&version, current_version) {
        return None;
    }
    let installer_name = expected_installer_name(&version);
    let expected_url = expected_release_asset_url(&version, &installer_name);
    let expected_sums_url = expected_release_asset_url(&version, "SHA256SUMS.txt");
    let assets = payload["assets"].as_array()?;

    let mut has_installer = false;
    let mut checksums_url = None;
    for asset in assets {
        let Some(name) = asset["name"].as_str() else {
            continue;
        };
        let Some(url) = asset["browser_download_url"].as_str() else {
            continue;
        };
        if name == installer_name && url == expected_url {
            has_installer = true;
        } else if name == "SHA256SUMS.txt" && url == expected_sums_url {
            checksums_url = Some(expected_sums_url.clone());
        }
    }
    if !has_installer {
        return None;
    }

    let body = payload["body"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);

    Some(GitHubReleaseCandidate {
        version,
        body,
        installer_name,
        installer_url: expected_url,
        checksums_url,
    })
}

#[cfg(windows)]
fn choose_preferred_update(signed: Option<AppUpdateInfo>, github: Option<AppUpdateInfo>) -> Option<AppUpdateInfo> {
    match (signed, github) {
        (Some(s), Some(g)) => {
            let s_ver = parse_stable_version(&s.version);
            let g_ver = parse_stable_version(&g.version);
            if s_ver >= g_ver { Some(s) } else { Some(g) }
        }
        (Some(s), None) => Some(s),
        (None, Some(g)) => Some(g),
        (None, None) => None,
    }
}

#[cfg(windows)]
fn build_github_tls_config() -> Result<rustls::ClientConfig> {
    let root_store = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut config =
        rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(root_store)
            .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(config)
}

#[cfg(windows)]
async fn github_proxy_candidates() -> Vec<Option<String>> {
    let mut candidates: Vec<Option<String>> = Vec::with_capacity(3);
    if let Ok(sys @ sysproxy::Sysproxy { enable: true, .. }) = sysproxy::Sysproxy::get_system_proxy() {
        let host = sys.host.trim();
        if !host.is_empty() && sys.port > 0 {
            candidates.push(Some(format!("http://{host}:{}", sys.port)));
        }
    }
    let mixed_port = crate::config::MixedPort::desired().await;
    if mixed_port > 0 {
        let local = format!("http://127.0.0.1:{mixed_port}");
        if !candidates.iter().any(|item| item.as_deref() == Some(local.as_str())) {
            candidates.push(Some(local));
        }
    }
    candidates.push(None);
    candidates
}

#[cfg(windows)]
fn build_github_client(proxy_url: Option<&str>, read_timeout: Duration) -> Result<reqwest::Client> {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::USER_AGENT,
        reqwest::header::HeaderValue::from_str(&format!("RelayPilot/v{}", env!("CARGO_PKG_VERSION")))?,
    );
    let redirect = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 8 {
            return attempt.error("too many redirects");
        }
        if is_allowed_github_url(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("blocked redirect outside GitHub release hosts")
        }
    });
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .tls_backend_preconfigured(build_github_tls_config()?)
        .redirect(redirect)
        .default_headers(headers)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(read_timeout);
    if let Some(proxy) = proxy_url {
        builder = builder.proxy(reqwest::Proxy::all(proxy)?);
    } else {
        builder = builder.no_proxy();
    }
    Ok(builder.build()?)
}

#[cfg(windows)]
async fn fetch_github_latest_release() -> Result<Option<GitHubReleaseCandidate>> {
    let proxies = github_proxy_candidates().await;
    let mut last_error = None;
    for proxy in proxies {
        let client = match build_github_client(proxy.as_deref(), Duration::from_secs(20)) {
            Ok(client) => client,
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        };
        let response = tokio::time::timeout(
            Duration::from_secs(20),
            client
                .get(GITHUB_LATEST_API)
                .header(reqwest::header::ACCEPT, "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .send(),
        )
        .await;
        match response {
            Ok(Ok(resp)) if resp.status().is_success() => {
                let payload: serde_json::Value = resp.json().await?;
                return Ok(parse_github_release(&payload, env!("CARGO_PKG_VERSION")));
            }
            Ok(Ok(resp)) if resp.status() == reqwest::StatusCode::NOT_FOUND => return Ok(None),
            Ok(Ok(resp)) => {
                last_error = Some(anyhow::anyhow!("GitHub latest release returned HTTP {}", resp.status()));
            }
            Ok(Err(err)) => last_error = Some(anyhow::Error::new(err.without_url())),
            Err(_) => last_error = Some(anyhow::anyhow!("GitHub latest release check timed out")),
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("failed to reach GitHub releases")))
}

#[cfg(windows)]
async fn fetch_github_text(url: &str, max_bytes: usize) -> Result<String> {
    let parsed = reqwest::Url::parse(url)?;
    anyhow::ensure!(is_allowed_github_url(&parsed), "disallowed GitHub asset URL");
    let proxies = github_proxy_candidates().await;
    let mut last_error = None;
    for proxy in proxies {
        let client = match build_github_client(proxy.as_deref(), Duration::from_secs(20)) {
            Ok(client) => client,
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        };
        match tokio::time::timeout(Duration::from_secs(20), client.get(parsed.clone()).send()).await {
            Ok(Ok(mut resp)) if resp.status().is_success() => {
                let mut bytes = Vec::new();
                while let Some(chunk) = resp.chunk().await? {
                    anyhow::ensure!(
                        bytes.len() + chunk.len() <= max_bytes,
                        "checksums file exceeds size limit"
                    );
                    bytes.extend_from_slice(&chunk);
                }
                return Ok(String::from_utf8(bytes)?);
            }
            Ok(Ok(resp)) => {
                last_error = Some(anyhow::anyhow!("checksum download returned HTTP {}", resp.status()));
            }
            Ok(Err(err)) => last_error = Some(anyhow::Error::new(err.without_url())),
            Err(_) => last_error = Some(anyhow::anyhow!("checksum download timed out")),
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("failed to download SHA256SUMS.txt")))
}

#[cfg(windows)]
async fn download_github_bytes(url: &str, on_event: &(impl Fn(DownloadEvent) + Sync)) -> Result<Vec<u8>> {
    let parsed = reqwest::Url::parse(url)?;
    anyhow::ensure!(is_allowed_github_url(&parsed), "disallowed GitHub download URL");
    let proxies = github_proxy_candidates().await;
    let mut last_error = None;
    for proxy in proxies {
        let client = match build_github_client(proxy.as_deref(), PROGRESS_WINDOW) {
            Ok(client) => client,
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        };
        let mut resp = match client.get(parsed.clone()).send().await {
            Ok(resp) if resp.status().is_success() => resp,
            Ok(resp) => {
                last_error = Some(anyhow::anyhow!("installer download returned HTTP {}", resp.status()));
                continue;
            }
            Err(err) => {
                last_error = Some(anyhow::Error::new(err.without_url()));
                continue;
            }
        };
        let content_length = resp.content_length();
        if let Some(len) = content_length {
            anyhow::ensure!(len <= MAX_INSTALLER_BYTES as u64, "installer exceeds size limit");
        }
        on_event(DownloadEvent::Started { content_length });
        let mut body = Vec::new();
        let mut read_err = None;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    anyhow::ensure!(
                        body.len() + chunk.len() <= MAX_INSTALLER_BYTES,
                        "installer exceeds size limit"
                    );
                    body.extend_from_slice(&chunk);
                    on_event(DownloadEvent::Progress {
                        chunk_length: chunk.len(),
                    });
                }
                Ok(None) => break,
                Err(err) => {
                    read_err = Some(anyhow::Error::new(err.without_url()));
                    break;
                }
            }
        }
        if let Some(err) = read_err {
            last_error = Some(err);
            continue;
        }
        if let Some(expected_len) = content_length
            && body.len() as u64 != expected_len
        {
            last_error = Some(anyhow::anyhow!("installer download truncated"));
            continue;
        }
        on_event(DownloadEvent::Finished);
        return Ok(body);
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("failed to download GitHub release installer")))
}

#[cfg(windows)]
fn install_windows_nsis_installer(version: &str, bytes: &[u8]) -> Result<()> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::{Win32::UI::Shell::ShellExecuteW, w};

    const SW_SHOW: i32 = 5;

    anyhow::ensure!(
        bytes.starts_with(b"MZ"),
        "downloaded file is not a valid Windows executable"
    );

    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("failed to generate installer staging nonce"))?;
    let stage_dir = std::env::temp_dir().join(format!(
        "RelayPilot-{version}-update-{:032x}",
        u128::from_be_bytes(random)
    ));
    std::fs::create_dir_all(&stage_dir)?;
    let installer_path = stage_dir.join(expected_installer_name(version));
    std::fs::write(&installer_path, bytes)?;

    let file: Vec<u16> = installer_path.as_os_str().encode_wide().chain([0]).collect();
    let params = w!("/P /UPDATE /R");

    // SAFETY: `file` and `params` are valid null-terminated UTF-16 buffers outliving the call.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            w!("open"),
            file.as_ptr(),
            params,
            std::ptr::null(),
            SW_SHOW,
        )
    };
    if result as isize <= 32 {
        let _ = std::fs::remove_file(&installer_path);
        let _ = std::fs::remove_dir(&stage_dir);
        anyhow::bail!(
            "无法启动安装程序（错误码 {}），请确认 UAC 提示或手动下载安装。",
            result as isize
        );
    }

    std::process::exit(0);
}

#[cfg(windows)]
fn validate_release(version: &str, url: &str) -> Result<()> {
    let expected =
        format!("https://github.com/ManYmf/RelayPilot/releases/download/v{version}/RelayPilot_{version}_x64-setup.exe");
    anyhow::ensure!(url == expected, "unexpected RelayPilot release URL");
    Ok(())
}

impl SilentUpdater {
    async fn auto_enabled() -> bool {
        let verge = Config::verge().await.latest_arc();
        #[cfg(windows)]
        return verge.relay_auto_update.unwrap_or(true);
        #[cfg(not(windows))]
        return verge.auto_check_update.unwrap_or(true);
    }

    async fn check(app_handle: &tauri::AppHandle) -> Result<Option<Update>> {
        let updater = app_handle.updater()?;
        let result = tokio::time::timeout(Duration::from_secs(20), updater.check()).await??;
        #[cfg(windows)]
        if let Some(update) = &result {
            validate_release(&update.version, update.download_url.as_str())?;
        }
        Ok(result)
    }

    async fn install(update: Update, bytes: Vec<u8>) -> Result<()> {
        Ok(tokio::task::spawn_blocking(move || update.install(&bytes)).await??)
    }

    pub async fn check_app_update(&self, app_handle: &tauri::AppHandle) -> Result<Option<AppUpdateInfo>> {
        #[cfg(windows)]
        {
            let signed_res = Self::check(app_handle).await;
            let github_res = fetch_github_latest_release().await;

            let signed_info = match &signed_res {
                Ok(Some(update)) => Some(AppUpdateInfo {
                    version: update.version.clone(),
                    body: update.body.clone(),
                    available: true,
                    signed: true,
                }),
                Ok(None) => None,
                Err(err) => {
                    logging!(warn, Type::System, "Signed update check failed: {err:#}");
                    None
                }
            };

            let github_info = match &github_res {
                Ok(Some(release)) => Some(AppUpdateInfo {
                    version: release.version.clone(),
                    body: release.body.clone(),
                    available: true,
                    signed: false,
                }),
                Ok(None) => None,
                Err(err) => {
                    logging!(warn, Type::System, "GitHub release check failed: {err:#}");
                    None
                }
            };

            if let Some(preferred) = choose_preferred_update(signed_info, github_info) {
                return Ok(Some(preferred));
            }
            github_res?;
            Ok(None)
        }
        #[cfg(not(windows))]
        {
            let update = Self::check(app_handle).await?;
            Ok(update.map(|u| AppUpdateInfo {
                version: u.version,
                body: u.body,
                available: true,
                signed: true,
            }))
        }
    }

    // The Windows plugin exits immediately after launching NSIS. Run before the core
    // and tray start, without depending on GitHub or an already running proxy.
    #[cfg(windows)]
    pub async fn apply_pending(&self, app_handle: &tauri::AppHandle) -> Result<()> {
        if !Self::cache_dir()?.exists() {
            return Ok(());
        }
        let auto = Self::auto_enabled().await;
        let pending = (|| -> Result<Option<PendingWindowsInstall>> {
            let meta = Self::read_cache_meta()?;
            if !auto && !meta.manual {
                return Ok(None);
            }
            if let Some(expected_sha256) = meta.github_sha256 {
                if !meta.manual || !is_newer_stable(&meta.version, env!("CARGO_PKG_VERSION")) {
                    return Ok(None);
                }
                let bytes = Self::read_cache_bytes()?;
                anyhow::ensure!(
                    bytes.starts_with(b"MZ"),
                    "cached installer is not a valid Windows executable"
                );
                anyhow::ensure!(
                    sha256_hex(&bytes) == expected_sha256.to_ascii_lowercase(),
                    "cached installer SHA-256 verification failed"
                );
                return Ok(Some(PendingWindowsInstall::GitHubRelease {
                    version: meta.version,
                    bytes,
                }));
            }
            let Some(update) = app_handle.updater()?.restore_update(meta.manifest)? else {
                return Ok(None);
            };
            validate_release(&update.version, update.download_url.as_str())?;
            let bytes = Self::read_cache_bytes()?;
            update.verify(&bytes)?;
            Ok(Some(PendingWindowsInstall::Signed {
                update: Box::new(update),
                bytes,
            }))
        })();
        // Consume once, including stale or invalid data and an eventual UAC cancellation.
        Self::delete_cache();
        match pending? {
            Some(PendingWindowsInstall::Signed { update, bytes }) => {
                logging!(info, Type::System, "Installing verified RelayPilot v{}", update.version);
                Self::install(*update, bytes).await?;
            }
            Some(PendingWindowsInstall::GitHubRelease { version, bytes }) => {
                logging!(info, Type::System, "Installing GitHub release RelayPilot v{version}");
                tokio::task::spawn_blocking(move || install_windows_nsis_installer(&version, &bytes)).await??;
            }
            None => {}
        }
        Ok(())
    }

    #[cfg(not(windows))]
    /// Installs a newer cached update before normal startup, if the user confirms.
    pub async fn try_install_on_startup(&self, app_handle: &tauri::AppHandle) -> bool {
        if !Config::verge().await.latest_arc().auto_check_update.unwrap_or(true) {
            Self::delete_cache();
            return false;
        }

        let current_version = env!("CARGO_PKG_VERSION");

        let meta = match Self::read_cache_meta() {
            Ok(meta) => meta,
            Err(_) => return false, // No cache, nothing to do
        };

        let cached_version = &meta.version;

        if !is_build_to_stable(current_version, cached_version) && version_lte(cached_version, current_version) {
            logging!(
                info,
                Type::System,
                "Update cache version ({}) <= current ({}), cleaning up",
                cached_version,
                current_version
            );
            Self::delete_cache();
            return false;
        }

        logging!(
            info,
            Type::System,
            "Update cache version ({}) > current ({}), asking user to install",
            cached_version,
            current_version
        );

        // Preserve the cache when skipped so the next launch asks again.
        if !Self::ask_user_to_install(app_handle, cached_version).await {
            logging!(info, Type::System, "User skipped update install, starting normally");
            return false;
        }

        let update = match Self::check(app_handle).await {
            Ok(Some(u)) => u,
            Ok(None) => {
                logging!(
                    info,
                    Type::System,
                    "No update available from server, cache may be stale, cleaning up"
                );
                Self::delete_cache();
                return false;
            }
            Err(e) => {
                logging!(
                    warn,
                    Type::System,
                    "Failed to check for update at startup: {e:#}, will retry next launch"
                );
                return false; // Keep cache for next attempt
            }
        };

        let Some(bytes) = Self::verified_cache(&update) else {
            return false;
        };

        let version = update.version.clone();
        logging!(info, Type::System, "Installing cached update v{version} at startup...");

        Self::show_update_splash(app_handle, &version);

        // `install()` may hang (#2558); on Windows NSIS can take over without returning.
        let install = tokio::time::timeout(std::time::Duration::from_secs(30), Self::install(update, bytes));
        match install
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("install timed out (30s)")))
        {
            Ok(()) => {
                logging!(info, Type::System, "Update v{version} install triggered at startup");
                Self::delete_cache();
                true
            }
            Err(e) => {
                logging!(
                    warn,
                    Type::System,
                    "Startup install failed: {e:#}, will retry next launch"
                );
                Self::close_update_splash(app_handle);
                false
            }
        }
    }

    /// Installs `version` for the update dialog, reusing the cache when it holds that version;
    /// `false` when cancelled before the installer starts.
    pub async fn install_update(
        &self,
        app_handle: &tauri::AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<bool> {
        let cancel = CancellationToken::new();
        *self.manual_cancel.lock() = Some(cancel.clone());
        #[cfg(windows)]
        let prepared = tokio::select! {
            prepared = Self::prepare_windows_install(app_handle, version, &on_event) => Some(prepared),
            () = cancel.cancelled() => None,
        };
        #[cfg(not(windows))]
        let prepared = tokio::select! {
            prepared = Self::prepare_install(app_handle, version, on_event) => Some(prepared),
            () = cancel.cancelled() => None,
        };
        // `cancel_download` cancels under the lock, so once the token is taken back its state is
        // final; a cancel during the last synchronous poll of `prepare_install` still wins.
        self.manual_cancel.lock().take();
        let Some(prepared) = prepared.filter(|_| !cancel.is_cancelled()).transpose()? else {
            logging!(info, Type::System, "Update v{version} cancelled");
            return Ok(false);
        };

        #[cfg(windows)]
        {
            // The dialog requests a normal restart after this command succeeds.
            let _config_write = Config::lock_config_write().await;
            let background = self.background_cancel.lock().take();
            if let Some(background) = background {
                background.cancel();
            }
            match prepared {
                PreparedWindowsInstall::Signed { update, bytes } => {
                    Self::write_cache(&bytes, &update, true)?;
                }
                PreparedWindowsInstall::GitHubRelease {
                    version: release_version,
                    bytes,
                    sha256,
                } => {
                    Self::write_github_cache(&bytes, &release_version, &sha256)?;
                }
            }
            self.update_ready.store(true, Ordering::Release);
        }
        #[cfg(not(windows))]
        {
            let (update, bytes) = prepared;
            Self::install(update, bytes).await?;
            Self::delete_cache();
        }
        Ok(true)
    }

    #[cfg(windows)]
    async fn prepare_windows_install(
        app_handle: &tauri::AppHandle,
        version: &str,
        on_event: &(impl Fn(DownloadEvent) + Sync),
    ) -> Result<PreparedWindowsInstall> {
        if let Ok(Some(update)) = Self::check(app_handle).await
            && update.version == version
        {
            let bytes = match Self::verified_cache(&update) {
                Some(bytes) => bytes,
                None => download(&update, on_event).await?,
            };
            return Ok(PreparedWindowsInstall::Signed {
                update: Box::new(update),
                bytes,
            });
        }

        let release = fetch_github_latest_release()
            .await?
            .filter(|candidate| candidate.version == version)
            .with_context(|| format!("v{version} is no longer offered"))?;
        validate_release(&release.version, &release.installer_url)?;

        let expected_sha256 = if let Some(checksums_url) = &release.checksums_url {
            let text = fetch_github_text(checksums_url, MAX_CHECKSUMS_BYTES).await?;
            Some(parse_sha256sums(&text, &release.installer_name)?)
        } else {
            None
        };

        let bytes = download_github_bytes(&release.installer_url, on_event).await?;
        anyhow::ensure!(
            bytes.starts_with(b"MZ"),
            "downloaded installer is not a valid Windows executable"
        );
        let actual_sha256 = sha256_hex(&bytes);
        if let Some(expected) = expected_sha256 {
            anyhow::ensure!(actual_sha256 == expected, "安装包 SHA-256 校验失败，请重试下载。");
        }
        Ok(PreparedWindowsInstall::GitHubRelease {
            version: release.version,
            bytes,
            sha256: actual_sha256,
        })
    }

    #[cfg(not(windows))]
    async fn prepare_install(
        app_handle: &tauri::AppHandle,
        version: &str,
        on_event: impl Fn(DownloadEvent) + Sync,
    ) -> Result<(Update, Vec<u8>)> {
        let update = Self::check(app_handle)
            .await?
            .filter(|update| update.version == version)
            .with_context(|| format!("v{version} is no longer offered"))?;
        let bytes = match Self::verified_cache(&update) {
            Some(bytes) => bytes,
            None => download(&update, on_event).await?,
        };
        Ok((update, bytes))
    }

    pub fn cancel_download(&self) {
        let mut slot = self.manual_cancel.lock();
        if let Some(cancel) = slot.take() {
            cancel.cancel();
        }
    }

    /// Drops the downloaded update and aborts a background download in flight.
    pub fn discard_pending(&self) {
        let cancel = self.background_cancel.lock().take();
        if let Some(cancel) = cancel {
            cancel.cancel();
        }
        self.update_ready.store(false, Ordering::Release);
        Self::delete_cache();
    }
}

impl SilentUpdater {
    #[cfg(not(windows))]
    async fn ask_user_to_install(app_handle: &tauri::AppHandle, version: &str) -> bool {
        use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};

        let title = clash_verge_i18n::t!("notifications.updateReady.title");
        let body = clash_verge_i18n::t!("notifications.updateReady.body").replace("{version}", version);
        let install_now = clash_verge_i18n::t!("notifications.updateReady.installNow").into_owned();
        let later = clash_verge_i18n::t!("notifications.updateReady.later").into_owned();

        let (tx, rx) = tokio::sync::oneshot::channel();

        app_handle
            .dialog()
            .message(body)
            .title(title)
            .buttons(MessageDialogButtons::OkCancelCustom(install_now, later))
            .kind(MessageDialogKind::Info)
            .show(move |confirmed| {
                let _ = tx.send(confirmed);
            });

        rx.await.unwrap_or(false)
    }
}

impl SilentUpdater {
    /// Uses injected HTML so the splash has no bundled-file dependency.
    #[cfg(not(windows))]
    fn show_update_splash(app_handle: &tauri::AppHandle, version: &str) {
        use tauri::{WebviewUrl, WebviewWindowBuilder};

        let window = match WebviewWindowBuilder::new(app_handle, "update-splash", WebviewUrl::App("index.html".into()))
            .title("Clash Verge - Updating")
            .inner_size(300.0, 180.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .closable(false)
            .decorations(false)
            .center()
            .always_on_top(true)
            .visible(true)
            .build()
        {
            Ok(w) => w,
            Err(e) => {
                logging!(warn, Type::System, "Failed to create update splash: {e}");
                return;
            }
        };

        let js = format!(
            r#"
            document.documentElement.innerHTML = `
            <head><meta charset="utf-8"/><style>
              *{{margin:0;padding:0;box-sizing:border-box}}
              html,body{{height:100%;overflow:hidden;user-select:none;-webkit-user-select:none;
                font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}}
              body{{display:flex;flex-direction:column;align-items:center;justify-content:center;
                background:#1e1e2e;color:#cdd6f4}}
              @media(prefers-color-scheme:light){{
                body{{background:#eff1f5;color:#4c4f69}}
                .bar{{background:#dce0e8}}.fill{{background:#1e66f5}}.sub{{color:#6c6f85}}
              }}
              .icon{{width:48px;height:48px;margin-bottom:16px;animation:pulse 2s ease-in-out infinite}}
              .title{{font-size:16px;font-weight:600;margin-bottom:6px}}
              .sub{{font-size:13px;color:#a6adc8;margin-bottom:20px}}
              .bar{{width:200px;height:4px;background:#313244;border-radius:2px;overflow:hidden}}
              .fill{{height:100%;width:30%;background:#89b4fa;border-radius:2px;animation:ind 1.5s ease-in-out infinite}}
              @keyframes ind{{0%{{width:0;margin-left:0}}50%{{width:40%;margin-left:30%}}100%{{width:0;margin-left:100%}}}}
              @keyframes pulse{{0%,100%{{opacity:1}}50%{{opacity:.6}}}}
            </style></head>
            <body>
              <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
              <div class="title">Installing Update...</div>
              <div class="sub">v{version}</div>
              <div class="bar"><div class="fill"></div></div>
            </body>`;
            "#
        );

        // The new webview may not accept evaluation immediately.
        std::thread::spawn(move || {
            use crate::utils::retry::{RetryError, RetryPolicy, retry_sync};
            let _ = retry_sync(
                RetryPolicy::fixed(std::num::NonZeroUsize::MIN.saturating_add(9), std::time::Duration::ZERO),
                |index| {
                    std::thread::sleep(std::time::Duration::from_millis(100 * (index as u64 + 1)));
                    window.eval(&js).map_err(RetryError::Retry)
                },
            );
        });

        logging!(info, Type::System, "Update splash window shown");
    }

    #[cfg(not(windows))]
    fn close_update_splash(app_handle: &tauri::AppHandle) {
        use tauri::Manager as _;
        if let Some(window) = app_handle.get_webview_window("update-splash") {
            let _ = window.close();
            logging!(info, Type::System, "Update splash window closed");
        }
    }
}

impl SilentUpdater {
    async fn check_and_download(&self, app_handle: &tauri::AppHandle) -> Result<()> {
        // Registered before reading the switch, so `discard_pending` either cancels it or ran first.
        let cancel = CancellationToken::new();
        *self.background_cancel.lock() = Some(cancel.clone());
        let auto_check = Self::auto_enabled().await;
        if !auto_check {
            logging!(debug, Type::System, "Silent update is disabled");
            return Ok(());
        }

        if self.is_update_ready() {
            logging!(debug, Type::System, "Silent update skipped: update already pending");
            return Ok(());
        }

        logging!(info, Type::System, "Silent updater: checking for updates...");

        let update = match Self::check(app_handle).await {
            Ok(Some(update)) => update,
            Ok(None) => {
                logging!(info, Type::System, "Silent updater: no update available");
                return Ok(());
            }
            Err(e) => {
                logging!(warn, Type::System, "Silent updater: check failed: {e}");
                return Err(e);
            }
        };

        let version = update.version.clone();
        logging!(info, Type::System, "Silent updater: update available: v{version}");

        if let Some(body) = &update.body
            && body.to_lowercase().contains("break change")
        {
            logging!(
                info,
                Type::System,
                "Silent updater: breaking change detected in v{version}, notifying frontend"
            );
            super::handle::Handle::notice(
                super::notify::NoticeStatus::Info,
                format!("New version v{version} contains breaking changes. Please update manually."),
            );
            return Ok(());
        }

        let bytes = tokio::select! {
            bytes = download(&update, |_| {}) => bytes?,
            () = cancel.cancelled() => return Ok(()),
        };

        // Serialize publication with disabling auto-update and explicit installs.
        let _config_write = Config::lock_config_write().await;
        if cancel.is_cancelled() || !Self::auto_enabled().await {
            return Ok(());
        }
        Self::write_cache(&bytes, &update, false)?;
        self.update_ready.store(true, Ordering::Release);

        logging!(
            info,
            Type::System,
            "Silent updater: v{version} ready for startup install on next launch"
        );
        Ok(())
    }

    pub async fn start_background_check(&self, app_handle: tauri::AppHandle) {
        // Permanent watcher: daily update cycles for the lifetime of the app.
        logging!(info, Type::System, "Silent updater: background task started");

        tokio::time::sleep(std::time::Duration::from_secs(10)).await;

        loop {
            if let Err(e) = self.check_and_download(&app_handle).await {
                logging!(warn, Type::System, "Silent updater: cycle error: {e}");
            }

            tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
        }
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_windows_release_can_be_downloaded() -> Result<()> {
        let version = env!("CARGO_PKG_VERSION");
        let config: serde_json::Value = serde_json::from_str(include_str!("../../tauri.windows.conf.json"))?;
        let channel: tauri_plugin_updater::Config = serde_json::from_value(config["plugins"]["updater"].clone())?;
        assert!(channel.require_signed_version && !channel.allow_downgrades);
        assert_eq!(channel.endpoints.len(), 1);
        assert_eq!(
            channel.endpoints[0].as_str(),
            "https://github.com/ManYmf/RelayPilot/releases/latest/download/latest.json"
        );
        let asset = format!(
            "https://github.com/ManYmf/RelayPilot/releases/download/v{version}/RelayPilot_{version}_x64-setup.exe"
        );
        validate_release(version, &asset)?;
        for wrong in [
            asset.replace("https:", "http:"),
            asset.replace("ManYmf", "other"),
            asset.replace(version, "0.0.1"),
        ] {
            assert!(validate_release(version, &wrong).is_err());
        }
        Ok(())
    }

    #[test]
    fn parses_stable_versions_and_compares_strictly() {
        assert_eq!(parse_stable_version("v3.1.0"), Some((3, 1, 0)));
        assert_eq!(parse_stable_version("3.2.10"), Some((3, 2, 10)));
        assert_eq!(parse_stable_version("v3.2.0-beta.1"), None);
        assert_eq!(parse_stable_version("3.2"), None);
        assert!(is_newer_stable("3.2.0", "3.1.0"));
        assert!(is_newer_stable("v3.1.1", "3.1.0+autobuild.1"));
        assert!(!is_newer_stable("3.1.0", "3.1.0"));
        assert!(!is_newer_stable("3.0.9", "3.1.0"));
    }

    #[test]
    fn parses_github_release_and_enforces_exact_asset_urls() {
        let payload = serde_json::json!({
            "tag_name": "v3.2.0",
            "draft": false,
            "prerelease": false,
            "body": "Release notes for 3.2.0",
            "assets": [
                {
                    "name": "RelayPilot_3.2.0_x64-setup.exe",
                    "browser_download_url": "https://github.com/ManYmf/RelayPilot/releases/download/v3.2.0/RelayPilot_3.2.0_x64-setup.exe"
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://github.com/ManYmf/RelayPilot/releases/download/v3.2.0/SHA256SUMS.txt"
                }
            ]
        });
        let candidate = parse_github_release(&payload, "3.1.0");
        assert_eq!(
            candidate,
            Some(GitHubReleaseCandidate {
                version: "3.2.0".into(),
                body: Some("Release notes for 3.2.0".into()),
                installer_name: "RelayPilot_3.2.0_x64-setup.exe".into(),
                installer_url:
                    "https://github.com/ManYmf/RelayPilot/releases/download/v3.2.0/RelayPilot_3.2.0_x64-setup.exe"
                        .into(),
                checksums_url: Some(
                    "https://github.com/ManYmf/RelayPilot/releases/download/v3.2.0/SHA256SUMS.txt".into()
                ),
            })
        );
        assert_eq!(parse_github_release(&payload, "3.2.0"), None);

        let mut spoofed = payload.clone();
        spoofed["assets"][0]["browser_download_url"] =
            serde_json::json!("https://evil.example/RelayPilot_3.2.0_x64-setup.exe");
        assert_eq!(parse_github_release(&spoofed, "3.1.0"), None);

        let mut prerelease = payload;
        prerelease["prerelease"] = serde_json::json!(true);
        assert_eq!(parse_github_release(&prerelease, "3.1.0"), None);
    }

    #[test]
    fn parses_sha256sums_and_rejects_invalid_entries() -> Result<()> {
        let valid_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let text = format!(
            "# comment\n{}  other.zip\n{} *RelayPilot_3.2.0_x64-setup.exe\n",
            "f".repeat(64),
            valid_hash.to_ascii_uppercase(),
        );
        assert_eq!(parse_sha256sums(&text, "RelayPilot_3.2.0_x64-setup.exe")?, valid_hash);
        assert!(parse_sha256sums(&text, "missing.exe").is_err());
        assert!(
            parse_sha256sums(
                "not-a-hash  RelayPilot_3.2.0_x64-setup.exe",
                "RelayPilot_3.2.0_x64-setup.exe"
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn restricts_github_download_redirects_and_prefers_newer_channel() -> Result<()> {
        assert!(is_allowed_github_url(&reqwest::Url::parse(
            "https://objects.githubusercontent.com/github-production-release-asset/foo"
        )?));
        assert!(!is_allowed_github_url(&reqwest::Url::parse(
            "http://github.com/ManYmf/RelayPilot/releases/download/v3.2.0/RelayPilot_3.2.0_x64-setup.exe"
        )?));
        assert!(!is_allowed_github_url(&reqwest::Url::parse(
            "https://evil.example/RelayPilot_3.2.0_x64-setup.exe"
        )?));

        let signed = AppUpdateInfo {
            version: "3.1.0".into(),
            body: None,
            available: true,
            signed: true,
        };
        let github_newer = AppUpdateInfo {
            version: "3.2.0".into(),
            body: None,
            available: true,
            signed: false,
        };
        let github_same = AppUpdateInfo {
            version: "3.1.0".into(),
            body: None,
            available: true,
            signed: false,
        };
        assert_eq!(
            choose_preferred_update(Some(signed.clone()), Some(github_newer.clone())),
            Some(github_newer)
        );
        assert_eq!(
            choose_preferred_update(Some(signed.clone()), Some(github_same)),
            Some(signed)
        );
        Ok(())
    }
}
