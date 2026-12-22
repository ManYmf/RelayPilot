use crate::cmd::{CmdResult, StringifyErr as _};
use parking_lot::Mutex;
use serde::Serialize;
use specta::Type;
use std::sync::LazyLock;

#[cfg(windows)]
mod client;
pub(crate) mod split;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CampusStage {
    Disabled,
    Checking,
    Confirming,
    Campus,
    Connected,
    Waiting,
    Launched,
    MissingClient,
}

#[derive(Serialize, Type)]
pub struct CampusStatus {
    enabled: bool,
    installed: bool,
    stage: CampusStage,
}

#[derive(serde::Deserialize)]
#[serde(tag = "state", content = "network", rename_all = "lowercase")]
enum Observation {
    Unknown,
    Conflict,
    Vpn,
    Campus,
    Off(String),
}

struct Monitor {
    status: CampusStage,
    generation: u64,
    previous: Option<String>,
    attempted: Option<(String, CampusStage)>,
}

impl Monitor {
    const fn new(enabled: bool) -> Self {
        Self {
            status: if enabled {
                CampusStage::Checking
            } else {
                CampusStage::Disabled
            },
            generation: 0,
            previous: None,
            attempted: None,
        }
    }

    fn snapshot(&self, installed: bool) -> CampusStatus {
        CampusStatus {
            enabled: self.status != CampusStage::Disabled,
            installed,
            stage: match self.status {
                CampusStage::MissingClient if installed && self.attempted.is_none() => CampusStage::Checking,
                CampusStage::Launched if !installed => CampusStage::MissingClient,
                stage => stage,
            },
        }
    }

    fn configure(&mut self, enabled: bool) {
        let generation = self.generation.wrapping_add(1);
        *self = Self::new(enabled);
        self.generation = generation;
    }

    #[cfg(any(windows, test))]
    fn accept(&mut self, observation: Observation, installed: bool) -> bool {
        if self.status == CampusStage::Disabled {
            return false;
        }
        if !installed {
            self.attempted = None;
        }
        self.status = match observation {
            Observation::Vpn | Observation::Campus => {
                self.previous = None;
                self.attempted = None;
                if matches!(observation, Observation::Vpn) {
                    CampusStage::Connected
                } else {
                    CampusStage::Campus
                }
            }
            Observation::Unknown | Observation::Conflict => {
                self.previous = None;
                CampusStage::Waiting
            }
            Observation::Off(key) => {
                if let Some((network, status)) = &self.attempted
                    && network == &key
                {
                    self.previous = None;
                    *status
                } else if self.previous.as_ref() != Some(&key) {
                    self.previous = Some(key);
                    CampusStage::Confirming
                } else if !installed {
                    CampusStage::MissingClient
                } else {
                    self.status = CampusStage::Checking;
                    return true;
                }
            }
        };
        false
    }

    #[cfg(any(windows, test))]
    fn record_launch(&mut self, success: bool) {
        if let Some(key) = self.previous.take() {
            self.status = if success {
                CampusStage::Launched
            } else {
                CampusStage::MissingClient
            };
            self.attempted = Some((key, self.status));
        } else if success && let Some((_, status)) = &mut self.attempted {
            *status = CampusStage::Launched;
            self.status = CampusStage::Launched;
        }
    }
}

fn marker() -> anyhow::Result<std::path::PathBuf> {
    Ok(crate::utils::dirs::app_home_dir()?.join("campus-atrust.enabled"))
}

static MONITOR: LazyLock<Mutex<Monitor>> =
    LazyLock::new(|| Mutex::new(Monitor::new(cfg!(windows) && marker().is_ok_and(|path| path.is_file()))));
static CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();

pub(crate) fn installed() -> bool {
    #[cfg(windows)]
    return client::path().is_some();
    #[cfg(not(windows))]
    false
}

#[tauri::command]
#[specta::specta]
pub fn get_campus_status() -> CampusStatus {
    let installed = installed();
    MONITOR.lock().snapshot(installed)
}

#[tauri::command]
#[specta::specta]
pub async fn open_campus_client() -> CmdResult<CampusStatus> {
    #[cfg(windows)]
    {
        let path = client::path().ok_or("未检测到南大 aTrust，请从南京大学官方入口安装。")?;
        client::launch(&path, None).await?;
        let mut monitor = MONITOR.lock();
        monitor.record_launch(true);
        Ok(monitor.snapshot(true))
    }
    #[cfg(not(windows))]
    Err("aTrust integration requires Windows".into())
}

#[tauri::command]
#[specta::specta]
pub async fn set_campus_enabled(enabled: bool) -> CmdResult<CampusStatus> {
    let _guard = crate::network::control::try_reserve()?;
    configure_automatic(enabled)
}

pub(crate) fn configure_automatic(enabled: bool) -> CmdResult<CampusStatus> {
    if !cfg!(windows) && enabled {
        return Err("aTrust integration requires Windows".into());
    }
    let installed = installed();
    let mut monitor = MONITOR.lock();
    if monitor.snapshot(installed).enabled != enabled {
        let path = marker().stringify_err()?;
        if enabled {
            std::fs::File::create(path).stringify_err()?;
        } else if let Err(error) = std::fs::remove_file(path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(crate::cmd::CommandFailure::plain(error));
        }
        monitor.configure(enabled);
        CHANGED.notify_one();
    }
    Ok(monitor.snapshot(installed))
}

pub(crate) fn enabled() -> bool {
    MONITOR.lock().status != CampusStage::Disabled
}

#[cfg(windows)]
async fn observe() -> Option<Observation> {
    use crate::network::{self, CampusRoute};
    // Only positive VPN evidence can skip the endpoint probe. Off-campus launches
    // always need two independent samples, even when a page has just refreshed.
    if network::recent_campus() == Some(CampusRoute::Connected) {
        return Some(Observation::Vpn);
    }
    let started = std::time::Instant::now();
    let observation = network::observe(include_str!("observation.ps1"), 45, "", "").await;
    let route = match observation {
        Some(Observation::Vpn) => CampusRoute::Connected,
        Some(Observation::Conflict) => CampusRoute::Conflict,
        Some(Observation::Off(_) | Observation::Campus | Observation::Unknown) => CampusRoute::Inactive,
        None => CampusRoute::Unknown,
    };
    let current = network::record_campus(started, route);
    if current != route {
        return None;
    }
    observation
}

#[cfg(windows)]
pub fn start() {
    use crate::core::handle::Handle;
    use std::time::Duration;
    crate::process::AsyncHandler::spawn(|| async {
        loop {
            if Handle::global().is_exiting() {
                // A failed core stop can cancel an exit and return to the running application.
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            let (enabled, generation) = {
                let monitor = MONITOR.lock();
                (monitor.status != CampusStage::Disabled, monitor.generation)
            };
            if !enabled {
                CHANGED.notified().await;
                continue;
            }
            let observation = tokio::select! {
                () = CHANGED.notified() => continue,
                result = observe() => result.unwrap_or(Observation::Unknown),
            };
            let path = client::path();
            let launch = {
                let mut monitor = MONITOR.lock();
                if monitor.generation != generation || Handle::global().is_exiting() {
                    continue;
                }
                monitor.accept(observation, path.is_some())
            };
            if let Some(path) = path.filter(|_| launch) {
                let opened = client::launch(&path, Some(generation)).await.is_ok();
                let mut monitor = MONITOR.lock();
                if monitor.generation == generation {
                    monitor.record_launch(opened);
                }
            }
            let delay = if MONITOR.lock().status == CampusStage::Confirming {
                4
            } else {
                30
            };
            tokio::select! {
                () = CHANGED.notified() => {},
                () = tokio::time::sleep(Duration::from_secs(delay)) => {},
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn off(network: &str) -> Observation {
        Observation::Off(network.to_owned())
    }

    #[test]
    fn only_two_consecutive_confirmations_on_the_same_network_can_launch() {
        let mut monitor = Monitor::new(true);
        for observation in [
            off("a"),
            Observation::Unknown,
            off("a"),
            Observation::Conflict,
            off("a"),
            off("b"),
        ] {
            assert!(!monitor.accept(observation, true));
        }
        assert!(monitor.accept(off("b"), true));
        monitor.record_launch(true);
        assert_eq!(monitor.status, CampusStage::Launched);
        for observation in [off("b"), Observation::Unknown, off("b")] {
            assert!(!monitor.accept(observation, true));
        }
        assert!(!monitor.accept(Observation::Vpn, true));
        assert_eq!(monitor.status, CampusStage::Connected);
        assert!(!monitor.accept(off("b"), true));
        assert!(monitor.accept(off("b"), true));
        monitor.record_launch(false);
        assert_eq!(monitor.status, CampusStage::MissingClient);
        assert!(!monitor.accept(off("b"), true));
        monitor.record_launch(true);
        assert_eq!(monitor.status, CampusStage::Launched);
    }

    #[test]
    fn installing_on_the_same_network_unblocks_a_missing_client() {
        let mut monitor = Monitor::new(true);
        assert!(!monitor.accept(off("a"), false));
        assert!(!monitor.accept(off("a"), false));
        assert_eq!(monitor.snapshot(false).stage, CampusStage::MissingClient);
        assert_eq!(monitor.snapshot(true).stage, CampusStage::Checking);
        assert!(monitor.accept(off("a"), true));
        monitor.record_launch(true);
        assert!(!monitor.accept(off("a"), true));
        monitor.configure(false);
        monitor.record_launch(true);
        let snapshot = monitor.snapshot(true);
        assert!(snapshot.installed && !snapshot.enabled);
        assert_eq!(snapshot.stage, CampusStage::Disabled);
    }

    #[test]
    fn toggling_or_reaching_campus_clears_an_unconfirmed_network() {
        let mut monitor = Monitor::new(true);
        assert!(!monitor.accept(off("a"), true));
        let generation = monitor.generation;
        monitor.configure(false);
        assert!(!monitor.accept(off("a"), true));
        assert_eq!(monitor.status, CampusStage::Disabled);
        monitor.configure(true);
        assert_ne!(monitor.generation, generation);
        assert!(!monitor.accept(off("a"), true));
        assert!(!monitor.accept(Observation::Campus, true));
        assert_eq!(monitor.status, CampusStage::Campus);
        assert!(!monitor.accept(off("a"), true));
        assert_eq!(monitor.status, CampusStage::Confirming);
    }
}
