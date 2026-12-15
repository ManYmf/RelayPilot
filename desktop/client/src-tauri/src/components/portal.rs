use super::{paths, updates};
use crate::cmd::CmdResult;
use reqwest::{Client, Response, StatusCode, Url, header, redirect};
use std::{
    fs,
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::{AsyncWriteExt as _, BufWriter};

// Windows download action at https://vpn.nju.edu.cn/portal/#/down_client_new.
const HOST: &str = "vpn.nju.edu.cn";
const PORTAL_DNS: &str = "https://dns.alidns.com/resolve?name=vpn.nju.edu.cn&type=A";
const INSTALLER: &str = "https://vpn.nju.edu.cn/resource/client/windows/aTrustInstaller.exe?upgradeType=gray";
const MANIFEST: &str = "https://vpn.nju.edu.cn/resource/client/getCdnConfig?detect=1&clientType=SDPBrowserClient&platform=Windows&lang=zh-CN";
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const CONNECT_ERROR: &str = "无法安全连接南大 VPN 门户。请在校外网络重试，或选择学校提供的本地安装包。";
const NOT_PACKAGE: &str = "南大门户未返回可用的 Windows 安装包。请在校外重试，或选择学校提供的本地安装包。";
const STORAGE_ERROR: &str = "无法保存 aTrust 临时安装包，请检查本机存储空间和权限。";
const INCOMPLETE: &str = "aTrust 下载中断或文件不完整，请重试。";

pub(super) struct Download {
    file: PathBuf,
    pub(super) expected: Option<String>,
}

impl Download {
    pub(super) fn path(&self) -> &Path {
        &self.file
    }

    fn new(root: &Path) -> CmdResult<Self> {
        if !paths::local(root) {
            return Err(STORAGE_ERROR.into());
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| STORAGE_ERROR)?;
        let directory = root.join(format!("RelayPilot-NJU-{:032x}", u128::from_be_bytes(random)));
        fs::create_dir(&directory).map_err(|_| STORAGE_ERROR)?;
        Ok(Self {
            file: directory.join("aTrustInstaller.exe"),
            expected: None,
        })
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        // Never recursively delete anything created by another process.
        let _ = fs::remove_file(&self.file);
        if let Some(parent) = self.file.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
}

fn redirect_target(base: &Url, location: &str) -> Option<Url> {
    let url = base.join(location).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some(HOST)
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.path().starts_with("/resource/client/windows/")
        && !url.path().contains('%'))
    .then_some(url)
}

fn client() -> reqwest::ClientBuilder {
    Client::builder()
        .https_only(true)
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(40))
}

const fn synthetic(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => matches!(ip.octets(), [198, 18..=19, ..]),
        IpAddr::V6(ip) => matches!(ip.segments(), [0x2001, 2, 0, ..]),
    }
}

fn portal_address(reply: &serde_json::Value) -> Option<Ipv4Addr> {
    if reply["Status"] != 0 || reply["TC"] != false {
        return None;
    }
    reply["Answer"].as_array()?.iter().find_map(|answer| {
        if answer["type"] != 1 || answer["name"] != "vpn.nju.edu.cn." {
            return None;
        }
        let ip = answer["data"].as_str()?.parse::<Ipv4Addr>().ok()?;
        let reserved = matches!(
            ip.octets(),
            [0 | 127 | 224.., ..] | [100, 64..=127, ..] | [192, 0, 0, _] | [192, 88, 99, _]
        );
        (!reserved && !ip.is_private() && !ip.is_link_local() && !ip.is_documentation() && !synthetic(ip.into()))
            .then_some(ip)
    })
}

// A TUN can return only synthetic addresses even with the HTTP proxy disabled.
// Resolve just the public portal for this connection and retain its TLS identity.
async fn alternate_client(normal: &Client) -> Option<Client> {
    let mut addresses = tokio::net::lookup_host((HOST, 443)).await.ok()?.peekable();
    if addresses.peek().is_none() || !addresses.all(|addr| synthetic(addr.ip())) {
        return None;
    }
    let reply = updates::fetch(normal, PORTAL_DNS).await?;
    let ip = portal_address(&reply)?;
    client().no_proxy().resolve(HOST, (ip, 443).into()).build().ok()
}

async fn get(client: &Client, url: &Url) -> Result<Response, reqwest::Error> {
    client
        .get(url.clone())
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::REFERER, "https://vpn.nju.edu.cn/portal/")
        .send()
        .await
}

async fn connect(url: &Url) -> CmdResult<(Client, Response)> {
    let mut client = client().build().map_err(|_| CONNECT_ERROR)?;
    let response = match get(&client, url).await {
        Ok(response) => response,
        Err(error) if error.is_connect() => {
            client = tokio::time::timeout(Duration::from_secs(10), alternate_client(&client))
                .await
                .ok()
                .flatten()
                .ok_or(CONNECT_ERROR)?;
            get(&client, url).await.map_err(|_| CONNECT_ERROR)?
        }
        Err(_) => return Err(CONNECT_ERROR.into()),
    };
    Ok((client, response))
}

// The Windows package version has a fourth numeric revision. System.Version
// treats a missing revision as zero in the installer verifier.
fn number(version: &str) -> Option<[i32; 4]> {
    let mut parts = version.split('.');
    let mut result = [0; 4];
    for (index, field) in result.iter_mut().enumerate() {
        let part = match parts.next() {
            None if index == 3 => break,
            next => next?,
        };
        if part.len() > 10 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *field = part.parse().ok()?;
    }
    parts.next().is_none().then_some(result)
}

#[derive(Debug)]
pub(super) struct Release {
    pub(super) version: String,
    number: [i32; 4],
    target: Url,
}

fn stable_release(data: &serde_json::Value) -> Option<Release> {
    if data["code"] != 0 {
        return None;
    }
    let mut stable = data["data"]["packages"]["windows"]
        .as_array()?
        .iter()
        .filter(|p| p["name"] == "aTrust_windows" && p["isStable"] == 1);
    let package = stable.next()?;
    if stable.next().is_some() {
        return None;
    }
    let version = package["version"].as_str()?;
    let number = number(version)?;
    // Only accept the version identifier from the feed, never a new host or executable.
    let mut target = Url::parse(INSTALLER).ok()?;
    target.set_query(Some(&format!("targetVersion={version}")));
    let path = target.as_str().strip_prefix("https://vpn.nju.edu.cn")?;
    if !package["arch"]
        .as_array()?
        .iter()
        .any(|arch| arch["name"] == "windows" && arch["devPath"] == path)
    {
        return None;
    }
    Some(Release {
        version: version.to_owned(),
        number,
        target,
    })
}

async fn metadata(response: Response) -> Option<Release> {
    let kind = response.headers().get(header::CONTENT_TYPE)?.to_str().ok()?;
    if response.status() != StatusCode::OK || !kind.split(';').next()?.trim().eq_ignore_ascii_case("application/json") {
        return None;
    }
    let data = updates::read_json(response).await?;
    stable_release(&data)
}

pub(super) async fn latest() -> Option<Release> {
    tokio::time::timeout(Duration::from_secs(12), async {
        let (_, response) = connect(&Url::parse(MANIFEST).ok()?).await.ok()?;
        metadata(response).await
    })
    .await
    .ok()
    .flatten()
}

pub(super) async fn check_update(current: Option<&str>) -> CmdResult<Option<Release>> {
    let installed = current
        .and_then(number)
        .ok_or("无法读取 aTrust 本机版本，已停止自动更新。请刷新或选择本地安装包。")?;
    let release = latest()
        .await
        .ok_or("无法确认南大门户的 aTrust 稳定版本，未下载安装包。请在校外重试或选择本地安装包。")?;
    Ok((release.number > installed).then_some(release))
}

async fn request(mut url: Url) -> CmdResult<Response> {
    let (client, mut response) = connect(&url).await?;
    for hop in 0..=3 {
        match response.status() {
            StatusCode::OK => return Ok(response),
            StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
                if hop < 3 =>
            {
                let location = response
                    .headers()
                    .get(header::LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or(NOT_PACKAGE)?;
                url = redirect_target(&url, location).ok_or(NOT_PACKAGE)?;
                response = get(&client, &url).await.map_err(|_| CONNECT_ERROR)?;
            }
            _ => return Err(NOT_PACKAGE.into()),
        }
    }
    Err(NOT_PACKAGE.into())
}

fn valid_length(size: u64) -> bool {
    (1024..=MAX_BYTES).contains(&size)
}

async fn save(mut response: Response, root: &Path) -> CmdResult<Download> {
    let declared = response.content_length();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if response.status() != StatusCode::OK
        || declared.is_some_and(|length| !valid_length(length))
        || content_type.starts_with("text/")
        || content_type.contains("json")
        || content_type.contains("xml")
        || response.headers().contains_key(header::CONTENT_RANGE)
    {
        return Err(NOT_PACKAGE.into());
    }
    let download = Download::new(root)?;
    let output = tokio::fs::File::create_new(download.path())
        .await
        .map_err(|_| STORAGE_ERROR)?;
    let mut writer = BufWriter::with_capacity(256 * 1024, output);
    let mut size = 0_u64;
    let mut prefix = Vec::with_capacity(2);
    while let Some(bytes) = response.chunk().await.map_err(|_| INCOMPLETE)? {
        size += bytes.len() as u64;
        if size > MAX_BYTES || declared.is_some_and(|length| size > length) {
            return Err(INCOMPLETE.into());
        }
        if prefix.len() < 2 {
            prefix.extend_from_slice(&bytes[..bytes.len().min(2 - prefix.len())]);
            if !b"MZ".starts_with(&prefix) {
                return Err(NOT_PACKAGE.into());
            }
        }
        writer.write_all(&bytes).await.map_err(|_| STORAGE_ERROR)?;
    }
    if !valid_length(size) || declared.is_some_and(|length| size != length) {
        return Err(INCOMPLETE.into());
    }
    writer.flush().await.map_err(|_| STORAGE_ERROR)?;
    // The MZ prefix just filters out login and error pages. campus.ps1 must
    // authenticate the staged copy and check the product before any launch.
    Ok(download)
}

pub(super) async fn download(release: Option<Release>) -> CmdResult<Download> {
    let root = dirs::data_local_dir().ok_or(STORAGE_ERROR)?;
    let (target, expected) = match release {
        Some(release) => (release.target, Some(release.version)),
        None => (Url::parse(INSTALLER).map_err(|_| CONNECT_ERROR)?, None),
    };
    tokio::time::timeout(Duration::from_secs(600), async {
        let mut package = save(request(target).await?, &root).await?;
        package.expected = expected;
        Ok(package)
    })
    .await
    .map_err(|_| "南大门户下载超时，请重试或选择本地安装包。")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_follow_production_portal_windows_resources() {
        let base = Url::parse(INSTALLER).unwrap();
        assert_eq!(redirect_target(&base, INSTALLER), Some(base.clone()));
        assert!(redirect_target(&base, "2.5/aTrust.exe?variant=stable").is_some());
        for redirect in [
            "http://vpn.nju.edu.cn/resource/client/windows/t.exe",
            "https://vpn.nju.edu.cn:444/resource/client/windows/t.exe",
            "//ztna.nju.edu.cn/resource/client/windows/t.exe",
            "//vpn.nju.edu.cn.example.org/resource/client/windows/t.exe",
            "//user@vpn.nju.edu.cn/resource/client/windows/t.exe",
            "/portal/login",
            "../other.exe",
            "%2e%2e/test.exe",
            "data:text/plain,abc",
        ] {
            assert!(redirect_target(&base, redirect).is_none(), "{redirect}");
        }
        assert!(!valid_length(0));
        assert!(valid_length(MAX_BYTES));
        assert!(!valid_length(MAX_BYTES + 1));
    }

    #[test]
    fn only_accept_public_portal_addresses_for_tun_recovery() {
        assert!(synthetic("198.18.0.7".parse().unwrap()));
        assert!(synthetic("2001:2::7".parse().unwrap()));
        assert!(!synthetic("2001:db8::1".parse().unwrap()));
        let mut reply = serde_json::json!({"Status":0,"TC":false,"Answer":[
            {"name":"vpn.nju.edu.cn.","type":1,"data":"1.2.3.4"}
        ]});
        assert_eq!(portal_address(&reply), Some(Ipv4Addr::new(1, 2, 3, 4)));
        reply["Answer"][0]["name"] = "other.example.".into();
        assert!(portal_address(&reply).is_none());
        reply["Answer"][0]["name"] = "vpn.nju.edu.cn.".into();
        for address in [
            "127.0.0.1",
            "100.64.0.1",
            "10.0.0.1",
            "169.254.1.1",
            "198.18.0.7",
            "224.0.1.1",
            "::1",
        ] {
            reply["Answer"][0]["data"] = address.into();
            assert!(portal_address(&reply).is_none(), "{address}");
        }
    }

    #[test]
    fn compare_campus_revisions_as_numbers() {
        assert_eq!(number("2.5.16"), number("2.5.16.0"));
        assert!(number("2.5.16.30").unwrap() > number("2.5.16.9").unwrap());
        for malformed in [
            "",
            "1.2",
            "1..3",
            "1.2.3.",
            "1.2.3.4.5",
            "v1.2.3",
            "1.2.3+1",
            "2.5.16.2147483648",
            "1.2.3&target=4",
        ] {
            assert!(number(malformed).is_none(), "{malformed}");
        }
    }

    #[tokio::test]
    async fn require_one_matching_stable_windows_package_and_bounded_json() {
        use serde_json::json;
        let package = json!({
            "name":"aTrust_windows", "version":"2.5.16.31", "isStable":1,
            "arch":[{"name":"windows","devPath":"/resource/client/windows/aTrustInstaller.exe?targetVersion=2.5.16.31"}]
        });
        let feed = |p: serde_json::Value| {
            json!({"code":0, "data":{"packages":{"windows":[
                {"name":"aTrust_windows","version":"3.0.0.0","isStable":0},p
            ]}}})
        };
        let valid = feed(package.clone());
        let release = metadata(response(
            200,
            "application/json; charset=utf-8",
            valid.to_string().into_bytes(),
        ))
        .await
        .unwrap();
        assert_eq!(release.version, "2.5.16.31");
        assert_eq!(
            release.target.as_str(),
            "https://vpn.nju.edu.cn/resource/client/windows/aTrustInstaller.exe?targetVersion=2.5.16.31"
        );
        let mut ambiguous = valid.clone();
        ambiguous["data"]["packages"]["windows"][0] = package.clone();
        assert!(stable_release(&ambiguous).is_none());
        for (field, value) in [
            ("name", json!("aTrust_mac")),
            ("version", json!("3.0.0")),
            ("isStable", json!(0)),
            (
                "arch",
                json!([{"name":"windows","devPath":"https://example.org/aTrustInstaller.exe"}]),
            ),
        ] {
            let mut bad = package.clone();
            bad[field] = value;
            assert!(stable_release(&feed(bad)).is_none());
        }
        for (status, kind, data) in [
            (302, "application/json", valid.to_string().into_bytes()),
            (200, "text/html", valid.to_string().into_bytes()),
            (200, "application/octet-stream", vec![0; 8192]),
            (
                200,
                "application/json",
                format!("{}{}", " ".repeat(65536), valid).into_bytes(),
            ),
        ] {
            assert!(metadata(response(status, kind, data)).await.is_none());
        }
        assert!(check_update(None).await.is_err());
        assert!(check_update(Some("bad")).await.is_err());
    }

    fn response(status: u16, kind: &str, data: Vec<u8>) -> Response {
        tauri::http::Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, kind)
            .body(reqwest::Body::from(data))
            .unwrap()
            .into()
    }

    #[tokio::test]
    async fn reject_login_pages_partial_and_non_windows_bodies() {
        let root = std::env::temp_dir();
        for (status, kind, bytes) in [
            (200, "text/html", vec![0; 4096]),
            (200, "application/json", vec![0; 4096]),
            (206, "application/octet-stream", vec![0; 4096]),
            (200, "application/octet-stream", vec![0; 4096]),
            (200, "application/octet-stream", b"MZ".to_vec()),
        ] {
            assert!(save(response(status, kind, bytes), &root).await.is_err());
        }
    }

    #[tokio::test]
    async fn stages_only_until_verification_and_cleans_up_on_drop() {
        let mut data = vec![0; 4096];
        data[..2].copy_from_slice(b"MZ");
        let staged = save(
            response(200, "application/octet-stream", data.clone()),
            &std::env::temp_dir(),
        )
        .await
        .unwrap();
        let path = staged.path().to_owned();
        assert_eq!(fs::read(&path).unwrap(), data);
        drop(staged);
        assert!(!path.exists());
        assert!(!path.parent().unwrap().exists());
    }
}
