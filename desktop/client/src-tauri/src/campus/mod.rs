use crate::cmd::{CmdResult, StringifyErr as _};
use parking_lot::Mutex;
use serde::Serialize;
use specta::Type;
use std::sync::LazyLock;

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
    stage: CampusStage,
}

#[derive(serde::Deserialize)]
#[serde(tag = "state", content = "network", rename_all = "lowercase")]
enum Observation {
    Unknown,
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
    fn new(enabled: bool) -> Self {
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

    fn snapshot(&self) -> CampusStatus {
        CampusStatus {
            enabled: self.status != CampusStage::Disabled,
            stage: self.status,
        }
    }

    fn configure(&mut self, enabled: bool) {
        let generation = self.generation.wrapping_add(1);
        *self = Self::new(enabled);
        self.generation = generation;
    }

    #[cfg(any(windows, test))]
    fn accept(&mut self, observation: Observation, launch: impl FnOnce() -> bool) {
        if self.status == CampusStage::Disabled {
            return;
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
            Observation::Unknown => {
                self.previous = None;
                CampusStage::Waiting
            }
            Observation::Off(key) => {
                if let Some((network, status)) = &self.attempted
                    && network == &key
                {
                    self.previous = None;
                    *status
                } else if self.previous.as_ref() == Some(&key) {
                    let status = if launch() {
                        CampusStage::Launched
                    } else {
                        CampusStage::MissingClient
                    };
                    self.attempted = Some((key, status));
                    self.previous = None;
                    status
                } else {
                    self.previous = Some(key);
                    CampusStage::Confirming
                }
            }
        };
    }
}

fn marker() -> anyhow::Result<std::path::PathBuf> {
    Ok(crate::utils::dirs::app_home_dir()?.join("campus-atrust.enabled"))
}

static MONITOR: LazyLock<Mutex<Monitor>> =
    LazyLock::new(|| Mutex::new(Monitor::new(cfg!(windows) && marker().is_ok_and(|path| path.is_file()))));
static CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();

#[tauri::command]
#[specta::specta]
pub fn get_campus_status() -> CampusStatus {
    MONITOR.lock().snapshot()
}

#[tauri::command]
#[specta::specta]
pub async fn set_campus_enabled(enabled: bool) -> CmdResult<CampusStatus> {
    if !cfg!(windows) && enabled {
        return Err("aTrust integration requires Windows".into());
    }
    let mut monitor = MONITOR.lock();
    if monitor.snapshot().enabled != enabled {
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
    Ok(monitor.snapshot())
}

#[cfg(windows)]
async fn observe() -> Option<Observation> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::{path::PathBuf, time::Duration};
    static SCRIPT: LazyLock<String> = LazyLock::new(|| {
        let utf16: Vec<u8> = include_str!("observation.ps1")
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        STANDARD.encode(utf16)
    });
    let powershell =
        PathBuf::from(std::env::var_os("SystemRoot")?).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = tokio::time::timeout(
        Duration::from_secs(45),
        tokio::process::Command::new(powershell)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &SCRIPT])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(windows)]
fn launch_atrust() -> bool {
    let Some(root) = std::env::var_os("ProgramData") else {
        return false;
    };
    let shortcut =
        std::path::PathBuf::from(root).join("Microsoft/Windows/Start Menu/Programs/南京大学/启动南京大学.lnk");
    shortcut.is_file() && open::that(shortcut).is_ok()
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
                (monitor.snapshot().enabled, monitor.generation)
            };
            if !enabled {
                CHANGED.notified().await;
                continue;
            }
            let observation = tokio::select! {
                () = CHANGED.notified() => continue,
                result = observe() => result.unwrap_or(Observation::Unknown),
            };
            let delay = {
                let mut monitor = MONITOR.lock();
                if monitor.generation != generation || Handle::global().is_exiting() {
                    continue;
                }
                monitor.accept(observation, launch_atrust);
                if monitor.status == CampusStage::Confirming {
                    4
                } else {
                    30
                }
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
        for observation in [off("a"), Observation::Unknown, off("a"), off("b")] {
            monitor.accept(observation, || panic!("unconfirmed network"));
        }
        monitor.accept(off("b"), || true);
        assert_eq!(monitor.status, CampusStage::Launched);
        for observation in [off("b"), Observation::Unknown, off("b")] {
            monitor.accept(observation, || panic!("already attempted"));
        }
        monitor.accept(Observation::Vpn, || panic!("already connected"));
        assert_eq!(monitor.status, CampusStage::Connected);
        monitor.accept(off("b"), || panic!("first observation"));
        monitor.accept(off("b"), || false);
        assert_eq!(monitor.status, CampusStage::MissingClient);
        monitor.accept(off("b"), || panic!("failed launches are also deduplicated"));
    }

    #[test]
    fn toggling_or_reaching_campus_clears_an_unconfirmed_network() {
        let mut monitor = Monitor::new(true);
        monitor.accept(off("a"), || panic!("first observation"));
        let generation = monitor.generation;
        monitor.configure(false);
        monitor.accept(off("a"), || panic!("disabled"));
        assert_eq!(monitor.status, CampusStage::Disabled);
        monitor.configure(true);
        assert_ne!(monitor.generation, generation);
        monitor.accept(off("a"), || panic!("previous generation"));
        monitor.accept(Observation::Campus, || panic!("on campus"));
        assert_eq!(monitor.status, CampusStage::Campus);
        monitor.accept(off("a"), || panic!("first observation after campus"));
        assert_eq!(monitor.status, CampusStage::Confirming);
    }
}
