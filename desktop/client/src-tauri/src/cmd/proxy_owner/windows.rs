use super::{RelayProxyOwner, targets};
use crate::core::{CoreManager, listener::windows_listener_pids, manager::RunningMode, sysopt::default_proxy_targets};
use crate::utils::{dirs, server};
use network_interface::{NetworkInterface, NetworkInterfaceConfig as _};
use std::{
    collections::BTreeSet,
    ffi::OsString,
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    os::windows::{
        ffi::OsStringExt as _,
        fs::OpenOptionsExt as _,
        io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle},
    },
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::{FILETIME, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
        },
        Pipes::GetNamedPipeServerProcessId,
        Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW},
    },
};

struct Image {
    _handle: OwnedHandle,
    path: PathBuf,
    created: u64,
}

fn image(pid: u32) -> Option<Image> {
    // Retain the handle so the PID cannot be recycled during inspection.
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return None;
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut buffer = vec![0_u16; 32768];
    let mut count = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(raw, 0, buffer.as_mut_ptr(), &raw mut count) } == 0 {
        return None;
    }
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    if unsafe { GetProcessTimes(raw, &raw mut created, &raw mut exit, &raw mut kernel, &raw mut user) } == 0 {
        return None;
    }
    Some(Image {
        _handle: handle,
        path: PathBuf::from(OsString::from_wide(&buffer[..count as usize])),
        created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    })
}

fn parent_pid(child: u32) -> Option<u32> {
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return None;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut row = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut ok = unsafe { Process32FirstW(snapshot.as_raw_handle(), &raw mut row) };
    while ok != 0 {
        if row.th32ProcessID == child {
            return Some(row.th32ParentProcessID);
        }
        ok = unsafe { Process32NextW(snapshot.as_raw_handle(), &raw mut row) };
    }
    None
}

fn legacy_layout(core: &Path, launcher: &Path) -> bool {
    let Some(root) = launcher.parent() else {
        return false;
    };
    launcher
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("RelayPilot.exe"))
        && core
            .as_os_str()
            .eq_ignore_ascii_case(root.join("runtime").join("mihomo.exe").as_os_str())
}

fn pipe_server_pid(path: &Path) -> Option<u32> {
    let pipe = std::fs::File::options().access_mode(0).open(path).ok()?;
    let mut pid = 0;
    (unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &raw mut pid) } != 0).then_some(pid)
}

fn managed_core_pid() -> Option<u32> {
    let manager = CoreManager::global();
    match *manager.get_running_mode() {
        RunningMode::Sidecar => manager.get_running_sidecar_pid(),
        RunningMode::Service => {
            // Windows attributes the private service-core controller to its serving process.
            pipe_server_pid(&dirs::ipc_path().ok()?)
        }
        RunningMode::NotRunning => None,
    }
}

fn managed_listener(pid: u32, port: u16, mixed: u16, core_pid: Option<u32>) -> Option<RelayProxyOwner> {
    (core_pid == Some(pid)).then_some(if port == mixed {
        RelayProxyOwner::Merged
    } else {
        RelayProxyOwner::Unknown
    })
}

fn classify_process(
    pid: u32,
    port: u16,
    pac: bool,
    expected_pac: bool,
    mixed: u16,
    core_pid: Option<u32>,
) -> RelayProxyOwner {
    use RelayProxyOwner::*;
    if pac {
        return if expected_pac && pid == std::process::id() {
            Merged
        } else {
            Other
        };
    }
    if let Some(owner) = managed_listener(pid, port, mixed, core_pid) {
        return owner;
    }
    let Some(child) = image(pid) else {
        return Unknown;
    };
    let Some(name) = child.path.file_name() else {
        return Unknown;
    };
    if !name.eq_ignore_ascii_case("mihomo.exe") {
        return if (name.eq_ignore_ascii_case("verge-mihomo.exe") || name.eq_ignore_ascii_case("verge-mihomo-alpha.exe"))
            && core_pid.is_none()
        {
            Unknown
        } else {
            Other
        };
    }
    let Some(parent) = parent_pid(pid).and_then(image) else {
        return Unknown;
    };
    if parent.created > child.created {
        return Unknown;
    }
    if legacy_layout(&child.path, &parent.path) {
        Legacy
    } else {
        Other
    }
}

fn machine_target(configured: &str, hostname: &str, pac: bool, port: u16) -> Option<reqwest::Url> {
    // The settings picker offers "<computer>.local". Never resolve other names
    // through DNS or infer ownership from the .local suffix alone.
    if hostname.is_empty()
        || hostname.eq_ignore_ascii_case("localhost")
        || !hostname.bytes().all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        || !(configured.eq_ignore_ascii_case(hostname) || configured.eq_ignore_ascii_case(&format!("{hostname}.local")))
    {
        return None;
    }
    let path = if pac { "/commands/pac" } else { "/" };
    reqwest::Url::parse(&format!("http://{configured}:{port}{path}")).ok()
}

fn matches_machine_target(target: &reqwest::Url, current: &reqwest::Url, pac: bool) -> bool {
    target == current && pac == (target.path() == "/commands/pac")
}

fn local_addresses(host: &str, machine: bool) -> io::Result<Vec<IpAddr>> {
    if machine {
        // The app's PAC handler binds loopback. A LAN-enabled core can bind
        // an adapter instead. Reject ambiguous owners across all local binds.
        let mut addresses = BTreeSet::<IpAddr>::from([Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()]);
        for nic in NetworkInterface::show().map_err(io::Error::other)? {
            addresses.extend(nic.addr.iter().map(|address| address.ip()));
        }
        return Ok(addresses.into_iter().collect());
    }
    if host.eq_ignore_ascii_case("localhost") {
        return Ok(vec![Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()]);
    }
    // Unrecognized names remain unknown, including hosts-file aliases.
    let ip = host
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
        .map_err(io::Error::other)?;
    if ip.is_loopback() {
        return Ok(vec![ip]);
    }
    let adapters = NetworkInterface::show().map_err(io::Error::other)?;
    let local = adapters.iter().flat_map(|nic| &nic.addr).any(|a| a.ip() == ip);
    Ok(if local { vec![ip] } else { Vec::new() })
}

fn listener(addresses: &[IpAddr], port: u16) -> Option<u32> {
    let mut pids = BTreeSet::new();
    for address in addresses {
        pids.extend(windows_listener_pids(*address, port).ok()?);
    }
    if pids.len() == 1 { pids.first().copied() } else { None }
}

fn endpoint(url: &reqwest::Url, pac: bool, mixed: u16, machine_target: Option<&reqwest::Url>) -> RelayProxyOwner {
    use RelayProxyOwner::*;
    if url.scheme() == "file" && pac {
        return Other;
    }
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return Unknown;
    };
    if machine_target.is_some_and(|target| !matches_machine_target(target, url, pac)) {
        return Unknown;
    }
    let Ok(addresses) = local_addresses(host, machine_target.is_some()) else {
        return Unknown;
    };
    if addresses.is_empty() {
        return Other;
    }
    let Some(pid) = listener(&addresses, port) else {
        return Unknown;
    };
    let expected_pac = url.scheme() == "http"
        && url.path() == "/commands/pac"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && server::embedded_server_port().ok() == Some(port);
    let core_pid = if pac { None } else { managed_core_pid() };
    let owner = classify_process(pid, port, pac, expected_pac, mixed, core_pid);
    if listener(&addresses, port) == Some(pid) {
        owner
    } else {
        Unknown
    }
}

pub(super) fn observe(mixed: u16, configured_host: Option<&str>, configured_pac: bool) -> RelayProxyOwner {
    let Ok((manual, pac, detect)) = default_proxy_targets() else {
        return RelayProxyOwner::Unknown;
    };
    let machine = configured_host.and_then(|host| {
        if host.eq_ignore_ascii_case("localhost") || host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok() {
            return None;
        }
        let port = if configured_pac {
            server::embedded_server_port().ok()?
        } else {
            mixed
        };
        machine_target(host, &crate::cmd::get_system_hostname(), configured_pac, port)
    });
    targets(manual.as_deref(), pac.as_deref(), detect, |url, is_pac| {
        endpoint(url, is_pac, mixed, machine.as_ref())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_hostname_matches_only_the_configured_machine_and_listener() -> anyhow::Result<()> {
        use RelayProxyOwner::*;
        let target = machine_target("LAB-PC.local", "Lab-PC", false, 7897)
            .ok_or_else(|| anyhow::anyhow!("missing machine target"))?;
        let observed = reqwest::Url::parse("http://lab-pc.LOCAL:7897")?;
        assert!(matches_machine_target(&target, &observed, false));
        assert!(!matches_machine_target(&target, &observed, true));
        for other in [
            "http://lab-pc:7897",
            "http://other.local:7897",
            "http://lab-pc.local:7898",
            "http://user@lab-pc.local:7897",
            "http://lab-pc.local:7897/path",
        ] {
            assert!(!matches_machine_target(&target, &reqwest::Url::parse(other)?, false));
        }
        assert!(machine_target("lab-pc", "Lab-PC", false, 7897).is_some());
        for other in [
            "unknown.local",
            "lab-pc.other.local",
            "lab-pc.local.example",
            "lab-pc.local.",
        ] {
            assert!(machine_target(other, "Lab-PC", false, 7897).is_none());
        }
        assert!(machine_target(".local", "", false, 7897).is_none());
        assert_eq!(managed_listener(42, 7897, 7897, Some(42)), Some(Merged));
        assert_eq!(managed_listener(42, 7898, 7897, Some(42)), Some(Unknown));
        assert_eq!(managed_listener(42, 7897, 7897, Some(43)), None);
        assert_eq!(managed_listener(42, 7897, 7897, None), None);
        Ok(())
    }

    #[test]
    fn local_hostname_pac_requires_our_exact_url_and_mode() -> anyhow::Result<()> {
        let target = machine_target("Lab-PC.local", "Lab-PC", true, 9123)
            .ok_or_else(|| anyhow::anyhow!("missing PAC target"))?;
        let pac = reqwest::Url::parse("http://lab-pc.local:9123/commands/pac")?;
        assert!(matches_machine_target(&target, &pac, true));
        assert!(!matches_machine_target(&target, &pac, false));
        for other in [
            "http://lab-pc.local:9123/commands/pac?old",
            "http://lab-pc.local:9123/pac",
            "http://lab-pc.local:9124/commands/pac",
            "http://other.local:9123/commands/pac",
            "https://lab-pc.local:9123/commands/pac",
        ] {
            assert!(!matches_machine_target(&target, &reqwest::Url::parse(other)?, true));
        }
        Ok(())
    }

    #[test]
    fn unresolved_names_cannot_be_attributed_to_another_process() {
        let alias = reqwest::Url::parse("http://workstation.example:3128").unwrap();
        assert_eq!(endpoint(&alias, false, 3128, None), RelayProxyOwner::Unknown);
        assert_eq!(endpoint(&alias, true, 3128, None), RelayProxyOwner::Unknown);
    }

    #[test]
    fn matching_port_requires_listener_pid_and_pac_requires_our_handler() -> io::Result<()> {
        use RelayProxyOwner::*;
        let socket = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let addr = socket.local_addr()?;
        let pid = std::process::id();
        assert_eq!(listener(&[addr.ip()], addr.port()), Some(pid));
        assert_eq!(
            classify_process(pid, addr.port(), false, false, addr.port(), Some(pid + 1)),
            Other
        );
        assert_eq!(
            classify_process(pid, addr.port(), false, false, addr.port(), Some(pid)),
            Merged
        );
        assert_eq!(classify_process(pid, addr.port(), true, true, 0, None), Merged);
        assert_eq!(classify_process(pid, addr.port(), true, false, 0, None), Other);
        assert_eq!(classify_process(pid + 1, addr.port(), true, true, 0, None), Other);
        Ok(())
    }

    #[test]
    fn observe_default_lan_read_only() -> io::Result<()> {
        let before = default_proxy_targets()?;
        println!("Observed Windows proxy owner: {:?}", observe(0, None, false));
        assert!(before == default_proxy_targets()?);
        Ok(())
    }

    #[tokio::test]
    async fn private_pipe_identifies_its_server_without_sending_data() -> io::Result<()> {
        let path = format!(r"\\.\pipe\relay-owner-test-{}", std::process::id());
        let _server = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .create(&path)?;
        assert_eq!(pipe_server_pid(Path::new(&path)), Some(std::process::id()));
        Ok(())
    }
    #[test]
    fn only_the_running_launchers_own_runtime_is_legacy() {
        let core = Path::new(r"C:\apps\RelayPilot\runtime\mihomo.exe");
        assert!(legacy_layout(core, Path::new(r"C:\apps\RelayPilot\RelayPilot.exe")));
        assert!(!legacy_layout(core, Path::new(r"C:\other\RelayPilot.exe")));
        assert!(!legacy_layout(core, Path::new(r"C:\apps\RelayPilot\proxy.exe")));
    }
}
