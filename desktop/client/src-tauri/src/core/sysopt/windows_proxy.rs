use anyhow::{Context as _, Result};
use parking_lot::Mutex;
use std::{
    collections::BTreeMap,
    io,
    mem::{size_of, size_of_val},
    ptr,
    sync::Arc,
    time::Duration,
};
use tokio::{sync::oneshot, task::JoinHandle};
use windows_sys::Win32::{
    Foundation::GlobalFree,
    NetworkManagement::Rras::{ERROR_BUFFER_TOO_SMALL, RASENTRYNAMEW, RasEnumEntriesW},
    Networking::WinInet::{
        INTERNET_OPTION_PER_CONNECTION_OPTION, INTERNET_OPTION_PROXY_SETTINGS_CHANGED, INTERNET_OPTION_REFRESH,
        INTERNET_PER_CONN_AUTOCONFIG_URL, INTERNET_PER_CONN_FLAGS, INTERNET_PER_CONN_FLAGS_UI,
        INTERNET_PER_CONN_OPTION_LISTW, INTERNET_PER_CONN_OPTIONW, INTERNET_PER_CONN_PROXY_BYPASS,
        INTERNET_PER_CONN_PROXY_SERVER, InternetQueryOptionW, InternetSetOptionW, PROXY_TYPE_AUTO_DETECT,
        PROXY_TYPE_AUTO_PROXY_URL, PROXY_TYPE_DIRECT, PROXY_TYPE_PROXY,
    },
};

type Connection = Vec<u16>;
const EXPLICIT: u32 = PROXY_TYPE_PROXY | PROXY_TYPE_AUTO_PROXY_URL;

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

#[derive(Clone, Eq, PartialEq)]
pub(super) enum Target {
    Manual(Vec<u16>, Vec<u16>),
    Pac(Vec<u16>),
}

impl Target {
    pub(super) fn manual(server: String, bypass: &str) -> Self {
        Self::Manual(wide(&server), wide(bypass))
    }

    pub(super) fn pac(url: String) -> Self {
        Self::Pac(wide(&url))
    }

    fn installed(&self, current: &Snapshot) -> Snapshot {
        let mut next = current.clone();
        match self {
            Self::Manual(server, bypass) => {
                next.flags = PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY;
                next.server.clone_from(server);
                next.bypass.clone_from(bypass);
            }
            Self::Pac(url) => {
                next.flags = PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_PROXY_URL | PROXY_TYPE_AUTO_DETECT;
                next.pac.clone_from(url);
            }
        }
        next
    }
}

// Preserve the raw UTF-16 proxy string, including separate http/https/socks entries.
#[derive(Clone, Eq, PartialEq)]
struct Snapshot {
    flags: u32,
    server: Vec<u16>,
    bypass: Vec<u16>,
    pac: Vec<u16>,
}

impl Snapshot {
    fn same_active_endpoint(&self, other: &Self) -> bool {
        let flags = self.flags & EXPLICIT;
        flags == other.flags & EXPLICIT
            && (flags & PROXY_TYPE_PROXY == 0 || self.server == other.server)
            && (flags & PROXY_TYPE_AUTO_PROXY_URL == 0 || self.pac == other.pac)
    }

    fn prior_with_external_edits(&self, installed: &Self, actual: &Self) -> Self {
        let changed = actual.flags ^ installed.flags;
        Self {
            flags: (self.flags & !changed) | (actual.flags & changed),
            server: if actual.server == installed.server {
                &self.server
            } else {
                &actual.server
            }
            .clone(),
            bypass: if actual.bypass == installed.bypass {
                &self.bypass
            } else {
                &actual.bypass
            }
            .clone(),
            pac: if actual.pac == installed.pac {
                &self.pac
            } else {
                &actual.pac
            }
            .clone(),
        }
    }
}

trait Settings {
    fn connections(&self) -> io::Result<Vec<Connection>>;
    fn read(&self, name: &Connection) -> io::Result<Snapshot>;
    fn write(&self, name: &Connection, settings: &Snapshot) -> io::Result<()>;
    fn notify(&self) -> io::Result<()>;
}

#[derive(Clone)]
struct Owned {
    prior: Snapshot,
    installed: Snapshot,
    target: Target,
}

#[derive(Clone, Default)]
struct Session {
    // None marks an external takeover until the user switches proxy mode off.
    connections: BTreeMap<Connection, Option<Owned>>,
}

impl Session {
    fn apply(&mut self, store: &impl Settings, target: Option<&Target>) -> Result<()> {
        if target.is_none() && self.connections.values().all(Option::is_none) {
            self.connections.clear();
            return Ok(());
        }
        let mut next = self.clone();
        let mut writes = Vec::new();
        let connections = store.connections()?;
        next.connections.retain(|name, _| connections.contains(name));
        for name in connections {
            let previous = self.connections.get(&name);
            if matches!(previous, Some(None)) || (previous.is_none() && target.is_none()) {
                continue;
            }
            let current = store.read(&name)?;
            let prior = if let Some(Some(owned)) = previous {
                if !current.same_active_endpoint(&owned.installed) {
                    next.connections.insert(name, None);
                    continue;
                }
                if target == Some(&owned.target) {
                    continue;
                }
                owned.prior.prior_with_external_edits(&owned.installed, &current)
            } else {
                current.clone()
            };
            let desired = if let Some(target) = target {
                let installed = target.installed(&current);
                if previous.is_none() && installed == current {
                    next.connections.insert(name, None);
                    continue;
                }
                next.connections.insert(
                    name.clone(),
                    Some(Owned {
                        prior,
                        installed: installed.clone(),
                        target: target.clone(),
                    }),
                );
                installed
            } else {
                next.connections.remove(&name);
                prior
            };
            if desired != current {
                writes.push((name, current, desired));
            }
        }
        let mut attempted = Vec::new();
        let commit = (|| -> io::Result<()> {
            for (name, before, desired) in &writes {
                // Recheck after planning all connections; a concurrent control-panel edit wins.
                if &store.read(name)? != before {
                    next.connections.insert(name.clone(), None);
                    continue;
                }
                attempted.push((name, before, desired));
                store.write(name, desired)?;
                if let Some(Some(lease)) = next.connections.get_mut(name) {
                    let actual = store.read(name)?;
                    if actual.same_active_endpoint(desired) {
                        // WinINet may normalize the inactive string options it returns.
                        lease.installed = actual;
                    } else {
                        next.connections.insert(name.clone(), None);
                    }
                }
            }
            if !attempted.is_empty() {
                store.notify()?;
            }
            Ok(())
        })();
        if let Err(error) = commit {
            for (name, before, desired) in attempted.iter().rev().copied() {
                match store.read(name) {
                    Ok(actual) if actual == *before => continue,
                    Ok(actual) if actual.same_active_endpoint(desired) => {
                        let rollback = before.prior_with_external_edits(desired, &actual);
                        if store.write(name, &rollback).is_ok() {
                            continue;
                        }
                    }
                    Ok(_) => {
                        self.connections.insert(name.clone(), None);
                        continue;
                    }
                    Err(_) => {}
                }
                if let Some(lease) = next.connections.get(name) {
                    self.connections.insert(name.clone(), lease.clone());
                }
            }
            if !attempted.is_empty() {
                let _ = store.notify();
            }
            return Err(error).context("Windows proxy update failed");
        }
        if target.is_none() {
            next.connections.clear();
        }
        *self = next;
        Ok(())
    }

    fn guard(&mut self, store: &impl Settings) -> Result<()> {
        for (name, entry) in &mut self.connections {
            let Some(owned) = entry else { continue };
            let current = store.read(name)?;
            if current.same_active_endpoint(&owned.installed) {
                continue;
            }
            // An opted-in guard may repair a disabled, retained endpoint. A new proxy, PAC
            // or auto-discovery selection belongs to the program or person who changed it.
            if current.flags & (EXPLICIT | PROXY_TYPE_AUTO_DETECT) == 0
                && current.server == owned.installed.server
                && current.pac == owned.installed.pac
            {
                if store.read(name)? == current {
                    let mut repaired = current;
                    repaired.flags = owned.installed.flags;
                    store.write(name, &repaired)?;
                    store.notify()?;
                }
            } else {
                *entry = None;
            }
        }
        Ok(())
    }
}

struct WinInet;

pub(crate) fn default_proxy_targets() -> io::Result<(Option<String>, Option<String>, bool)> {
    let snapshot = WinInet.read(&Vec::new())?;
    let text = |raw: &[u16]| String::from_utf16_lossy(raw.strip_suffix(&[0]).unwrap_or(raw));
    Ok((
        (snapshot.flags & PROXY_TYPE_PROXY != 0).then(|| text(&snapshot.server)),
        (snapshot.flags & PROXY_TYPE_AUTO_PROXY_URL != 0).then(|| text(&snapshot.pac)),
        snapshot.flags & PROXY_TYPE_AUTO_DETECT != 0,
    ))
}

impl Settings for WinInet {
    fn connections(&self) -> io::Result<Vec<Connection>> {
        let mut rows = vec![RASENTRYNAMEW {
            dwSize: size_of::<RASENTRYNAMEW>() as u32,
            ..Default::default()
        }];
        loop {
            let mut bytes = size_of_val(rows.as_slice()) as u32;
            let mut count = 0;
            let result = unsafe {
                RasEnumEntriesW(
                    ptr::null(),
                    ptr::null(),
                    rows.as_mut_ptr(),
                    &raw mut bytes,
                    &raw mut count,
                )
            };
            if result == ERROR_BUFFER_TOO_SMALL {
                rows.resize(
                    (bytes as usize).div_ceil(size_of::<RASENTRYNAMEW>()),
                    RASENTRYNAMEW::default(),
                );
                continue;
            }
            if result != 0 {
                return Err(io::Error::from_raw_os_error(result as i32));
            }
            let mut names = vec![Vec::new()];
            for row in rows.iter().take(count as usize) {
                if let Some(end) = row.szEntryName.iter().position(|c| *c == 0) {
                    names.push(row.szEntryName[..=end].to_vec());
                }
            }
            names.sort();
            names.dedup();
            return Ok(names);
        }
    }

    fn read(&self, name: &Connection) -> io::Result<Snapshot> {
        let mut opts = options(INTERNET_PER_CONN_FLAGS_UI);
        let mut list = option_list(name, &mut opts);
        let mut size = list.dwSize;
        let ok = unsafe {
            InternetQueryOptionW(
                ptr::null(),
                INTERNET_OPTION_PER_CONNECTION_OPTION,
                (&raw mut list).cast(),
                &raw mut size,
            )
        };
        let failure = (ok == 0).then(io::Error::last_os_error);
        let flags = unsafe { opts[0].Value.dwValue };
        // WinINet allocates output strings. Free any filled fields even on a partial failure.
        let mut take_string = |i: usize| {
            let value = unsafe { opts[i].Value.pszValue };
            if value.is_null() {
                return vec![0];
            }
            unsafe {
                let mut end = 0;
                while *value.add(end) != 0 {
                    end += 1;
                }
                let text = std::slice::from_raw_parts(value, end + 1).to_vec();
                GlobalFree(value.cast());
                opts[i].Value.pszValue = ptr::null_mut();
                text
            }
        };
        let snapshot = Snapshot {
            flags,
            server: take_string(1),
            bypass: take_string(2),
            pac: take_string(3),
        };
        failure.map_or(Ok(snapshot), Err)
    }

    fn write(&self, name: &Connection, settings: &Snapshot) -> io::Result<()> {
        let mut opts = options(INTERNET_PER_CONN_FLAGS);
        opts[0].Value.dwValue = settings.flags;
        opts[1].Value.pszValue = settings.server.as_ptr().cast_mut();
        opts[2].Value.pszValue = settings.bypass.as_ptr().cast_mut();
        opts[3].Value.pszValue = settings.pac.as_ptr().cast_mut();
        let list = option_list(name, &mut opts);
        let ok = unsafe {
            InternetSetOptionW(
                ptr::null(),
                INTERNET_OPTION_PER_CONNECTION_OPTION,
                (&raw const list).cast(),
                list.dwSize,
            )
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn notify(&self) -> io::Result<()> {
        for option in [INTERNET_OPTION_PROXY_SETTINGS_CHANGED, INTERNET_OPTION_REFRESH] {
            if unsafe { InternetSetOptionW(ptr::null(), option, ptr::null(), 0) } == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }
}

fn options(flags: u32) -> [INTERNET_PER_CONN_OPTIONW; 4] {
    [
        flags,
        INTERNET_PER_CONN_PROXY_SERVER,
        INTERNET_PER_CONN_PROXY_BYPASS,
        INTERNET_PER_CONN_AUTOCONFIG_URL,
    ]
    .map(|dw_option| INTERNET_PER_CONN_OPTIONW {
        dwOption: dw_option,
        ..Default::default()
    })
}

const fn option_list(name: &Connection, opts: &mut [INTERNET_PER_CONN_OPTIONW]) -> INTERNET_PER_CONN_OPTION_LISTW {
    INTERNET_PER_CONN_OPTION_LISTW {
        dwSize: size_of::<INTERNET_PER_CONN_OPTION_LISTW>() as u32,
        pszConnection: if name.is_empty() {
            ptr::null_mut()
        } else {
            name.as_ptr().cast_mut()
        },
        dwOptionCount: opts.len() as u32,
        dwOptionError: 0,
        pOptions: opts.as_mut_ptr(),
    }
}

#[derive(Default)]
pub(super) struct Controller {
    session: Arc<Mutex<Session>>,
    guard: Mutex<Option<(oneshot::Sender<()>, JoinHandle<()>)>>,
}

impl Controller {
    pub(super) async fn apply(&self, target: Option<Target>) -> Result<()> {
        let session = Arc::clone(&self.session);
        tokio::task::spawn_blocking(move || session.lock().apply(&WinInet, target.as_ref())).await?
    }

    pub(super) fn start_guard(&self, interval: Duration) {
        let session = Arc::clone(&self.session);
        let (stop, mut stopped) = oneshot::channel();
        let handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stopped => break,
                    _ = tokio::time::sleep(interval) => {
                        let session = Arc::clone(&session);
                        if !matches!(tokio::task::spawn_blocking(move || session.lock().guard(&WinInet)).await, Ok(Ok(()))) {
                            tracing::warn!("Could not verify Windows proxy ownership");
                        }
                    }
                }
            }
        });
        *self.guard.lock() = Some((stop, handle));
    }

    pub(super) async fn stop_guard(&self) {
        let worker = self.guard.lock().take();
        if let Some((stop, handle)) = worker {
            let _ = stop.send(());
            let _ = handle.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[derive(Default)]
    struct Mock {
        state: RefCell<BTreeMap<Connection, Snapshot>>,
        enumerations: Cell<usize>,
        writes: Cell<usize>,
        fail_write: Cell<Option<usize>>,
    }

    impl Settings for Mock {
        fn connections(&self) -> io::Result<Vec<Connection>> {
            self.enumerations.set(self.enumerations.get() + 1);
            Ok(self.state.borrow().keys().cloned().collect())
        }
        fn read(&self, name: &Connection) -> io::Result<Snapshot> {
            self.state
                .borrow()
                .get(name)
                .cloned()
                .ok_or_else(|| io::ErrorKind::NotFound.into())
        }
        fn write(&self, name: &Connection, settings: &Snapshot) -> io::Result<()> {
            let count = self.writes.get() + 1;
            self.writes.set(count);
            if self.fail_write.get() == Some(count) {
                return Err(io::Error::other("simulated refusal"));
            }
            self.state.borrow_mut().insert(name.clone(), settings.clone());
            Ok(())
        }
        fn notify(&self) -> io::Result<()> {
            Ok(())
        }
    }

    fn external() -> Snapshot {
        Snapshot {
            flags: PROXY_TYPE_DIRECT | EXPLICIT | PROXY_TYPE_AUTO_DETECT,
            server: wide("http=one.example:3128;https=two.example:443;socks=three.example:1080"),
            bypass: wide("corp.example;<local>"),
            pac: wide("https://corp.example/pac"),
        }
    }

    #[test]
    fn untouched_start_and_quit_make_no_os_calls() -> Result<()> {
        let store = Mock::default();
        let mut state = Session::default();
        state.apply(&store, None)?;
        state.apply(&store, None)?;
        assert_eq!(store.enumerations.get(), 0);
        assert_eq!(store.writes.get(), 0);
        Ok(())
    }

    #[test]
    fn mode_changes_restore_distinct_lan_and_ras_settings() -> Result<()> {
        let store = Mock::default();
        let lan = Vec::new();
        let ras = wide("拨号");
        store.state.borrow_mut().insert(lan.clone(), external());
        let mut dialup = external();
        dialup.flags = PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_DETECT;
        dialup.server = wide("");
        store.state.borrow_mut().insert(ras.clone(), dialup.clone());
        let mut state = Session::default();
        let manual = Target::manual("127.0.0.1:7897".into(), "localhost");
        state.apply(&store, Some(&manual))?;
        state.apply(&store, Some(&manual))?;
        assert_eq!(store.writes.get(), 2);
        state.apply(&store, Some(&Target::pac("http://127.0.0.1/pac".into())))?;
        state.apply(&store, None)?;
        assert!(store.read(&lan)? == external());
        assert!(store.read(&ras)? == dialup);
        Ok(())
    }

    #[test]
    fn takeover_stays_external_during_guard_refresh_and_quit() -> Result<()> {
        let store = Mock::default();
        let lan = Vec::new();
        store.state.borrow_mut().insert(lan.clone(), external());
        let mut state = Session::default();
        let target = Target::manual("127.0.0.1:7897".into(), "localhost");
        state.apply(&store, Some(&target))?;
        store.state.borrow_mut().insert(lan.clone(), external());
        state.guard(&store)?;
        state.apply(&store, Some(&target))?;
        state.apply(&store, None)?;
        assert_eq!(store.writes.get(), 1);
        assert!(store.read(&lan)? == external());
        Ok(())
    }

    #[test]
    fn guard_repairs_disabled_retained_endpoint_and_yields_to_wpad() -> Result<()> {
        let store = Mock::default();
        let lan = Vec::new();
        store.state.borrow_mut().insert(lan.clone(), external());
        let mut state = Session::default();
        state.apply(&store, Some(&Target::manual("127.0.0.1:7897".into(), "localhost")))?;
        let mut disabled = store.read(&lan)?;
        disabled.flags = PROXY_TYPE_DIRECT;
        store.state.borrow_mut().insert(lan.clone(), disabled.clone());
        state.guard(&store)?;
        assert_eq!(store.read(&lan)?.flags, PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY);
        disabled.flags |= PROXY_TYPE_AUTO_DETECT;
        store.state.borrow_mut().insert(lan.clone(), disabled.clone());
        state.guard(&store)?;
        state.apply(&store, None)?;
        assert!(store.read(&lan)? == disabled);
        Ok(())
    }

    #[test]
    fn a_changed_bypass_survives_restoration_of_the_prior_endpoint() -> Result<()> {
        let store = Mock::default();
        let lan = Vec::new();
        store.state.borrow_mut().insert(lan.clone(), external());
        let mut state = Session::default();
        state.apply(&store, Some(&Target::manual("127.0.0.1:7897".into(), "localhost")))?;
        let mut current = store.read(&lan)?;
        current.bypass = wide("external-edit");
        store.state.borrow_mut().insert(lan.clone(), current);
        state.apply(&store, None)?;
        let mut expected = external();
        expected.bypass = wide("external-edit");
        assert!(store.read(&lan)? == expected);
        Ok(())
    }

    #[test]
    fn a_failed_second_connection_rolls_back_the_first() {
        let store = Mock::default();
        let mut state = Session::default();
        for name in [Vec::new(), wide("RAS")] {
            store.state.borrow_mut().insert(name, external());
        }
        store.fail_write.set(Some(2));
        assert!(
            state
                .apply(&store, Some(&Target::pac("http://127.0.0.1/pac".into())))
                .is_err()
        );
        assert!(store.state.borrow().values().all(|value| *value == external()));
        assert!(state.connections.is_empty());
    }
}
