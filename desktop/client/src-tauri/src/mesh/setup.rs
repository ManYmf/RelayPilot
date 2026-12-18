use super::{OPERATION, WAKE};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::time::Instant;
use tokio::sync::mpsc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum MeshSetupPhase {
    Preflight,
    Elevation,
    Checking,
    Client,
    Server,
    Standalone,
    Keys,
    Routes,
    Verification,
    Network,
    WaitingPeer,
    WaitingSsh,
    Opening,
    Recovery,
    Rollback,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum MeshOperation {
    Managed,
    Pair,
    Start,
    Undo,
    ConnectSsh,
    EnableRecovery,
    DisableRecovery,
}

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MeshSetupStatus {
    operation: MeshOperation,
    stage: String,
    phase: Option<MeshSetupPhase>,
    percent: Option<u8>,
    elapsed_secs: u32,
    peer_id: Option<String>,
    code: Option<String>,
    remote_user: Option<String>,
    error: Option<String>,
    warning: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Decision {
    Cancel,
    Confirm,
}

struct Setup {
    snapshot: MeshSetupStatus,
    started: Option<Instant>,
    channel: Option<mpsc::UnboundedSender<Decision>>,
}

impl Setup {
    const fn idle() -> Self {
        Self {
            snapshot: MeshSetupStatus {
                operation: MeshOperation::Managed,
                stage: String::new(),
                phase: None,
                percent: None,
                elapsed_secs: 0,
                peer_id: None,
                code: None,
                remote_user: None,
                error: None,
                warning: None,
            },
            started: None,
            channel: None,
        }
    }

    fn update_elapsed(&mut self) {
        if let Some(started) = self.started {
            self.snapshot.elapsed_secs = started.elapsed().as_secs().try_into().unwrap_or(u32::MAX);
        }
    }

    fn set_phase(&mut self, phase: Option<MeshSetupPhase>, percent: Option<u8>) {
        self.snapshot.phase = phase;
        self.snapshot.percent = percent.filter(|p| *p <= 100 && phase.is_some());
    }

    fn decide(&mut self, action: &str, id: Option<&str>, code: Option<&str>) -> Result<(), String> {
        let status = &mut self.snapshot;
        let decision = match action {
            "confirm"
                if status.stage == "verify"
                    && id.is_some()
                    && id == status.peer_id.as_deref()
                    && code.is_some()
                    && code == status.code.as_deref() =>
            {
                Decision::Confirm
            }
            "cancel"
                if matches!(
                    status.stage.as_str(),
                    "waiting" | "verify" | "confirming" | "connecting"
                ) =>
            {
                Decision::Cancel
            }
            _ => return Err("配对请求已过期，请重新核对两台设备上的号码。".into()),
        };
        self.channel
            .as_ref()
            .ok_or("没有进行中的配对。")?
            .send(decision)
            .map_err(|_| "当前配对已经结束。")?;
        if decision == Decision::Confirm {
            status.stage = "confirming".into();
        }
        Ok(())
    }
}

static JOB: Mutex<Setup> = Mutex::new(Setup::idle());

pub(super) fn busy() -> bool {
    JOB.lock().channel.is_some()
}

#[cfg(windows)]
pub(super) fn phase(phase: MeshSetupPhase, percent: Option<u8>) {
    let mut job = JOB.lock();
    if job.channel.is_some() {
        job.set_phase(Some(phase), percent);
    }
}

#[cfg(windows)]
pub(super) fn warn(message: String) {
    JOB.lock().snapshot.warning = Some(message);
}

#[cfg(windows)]
pub(super) fn progress(stage: &str, verification: Option<(String, String)>) {
    let mut job = JOB.lock();
    job.set_phase(None, None);
    job.snapshot.stage = stage.into();
    if let Some((user, code)) = verification {
        job.snapshot.remote_user = Some(user);
        job.snapshot.code = Some(code);
    } else {
        job.snapshot.code = None;
    }
}

pub(super) fn managed() -> bool {
    #[cfg(windows)]
    {
        use winreg::{RegKey, enums::HKEY_LOCAL_MACHINE};
        let registry = RegKey::predef(HKEY_LOCAL_MACHINE);
        if registry
            .open_subkey(r"SOFTWARE\RelayPilot")
            .and_then(|key| key.get_value::<String, _>("MeshSSH"))
            .is_ok_and(|s| matches!(s.as_str(), "installed" | "prepared"))
        {
            return true;
        }
        // The first preview predates the registry marker.
        registry
            .open_subkey(r"SYSTEM\CurrentControlSet\Services\sshd")
            .and_then(|key| key.get_value::<String, _>("ImagePath"))
            .is_ok_and(|s| s.to_lowercase().ends_with("\\relaypilotmeshssh\\sshd_config\""))
    }
    #[cfg(not(windows))]
    false
}

pub(super) fn local_user() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;
        let mut name = [0u16; 257];
        let mut size = name.len() as u32;
        // SAFETY: size describes the writable buffer, including the trailing NUL.
        if unsafe { GetUserNameW(name.as_mut_ptr(), &mut size) } != 0 && size > 0 {
            return String::from_utf16_lossy(&name[..size as usize - 1]).to_ascii_lowercase();
        }
    }
    String::new()
}

#[cfg(windows)]
pub(super) async fn install() -> Result<(), String> {
    use super::admin::{Request, Worker};
    let _change = crate::components::begin_change().map_err(|err| err.to_string())?;
    let mut worker = Worker::open().await.map_err(|e| e.to_string())?;
    worker
        .request(Request::Install)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
pub(super) async fn install() -> Result<(), String> {
    Err("需要 Windows 10/11 x64。".into())
}

pub(super) async fn command(
    action: &str,
    id: Option<String>,
    user: Option<String>,
    recovery: bool,
    identity: Option<String>,
) -> Result<MeshSetupStatus, String> {
    if matches!(action, "status" | "confirm" | "cancel") {
        let mut job = JOB.lock();
        if action != "status" {
            job.decide(action, id.as_deref(), user.as_deref())?;
        }
        if job.snapshot.stage.is_empty() {
            job.snapshot.stage = "idle".into();
        }
        job.update_elapsed();
        return Ok(job.snapshot.clone());
    }
    if !cfg!(windows) {
        return Err("需要 Windows 10/11 x64。".into());
    }
    let _operation = OPERATION.lock().await;
    let selected = id.as_deref().is_some_and(|s| !s.is_empty());
    let local = id.is_none() && user.is_none() && !recovery && identity.is_none();
    let operation = match action {
        "pair" | "pairStandalone" if selected && user.is_some() && identity.is_none() => MeshOperation::Pair,
        "start" if local => MeshOperation::Start,
        "undo" if local => MeshOperation::Undo,
        "enableRecovery" if selected && user.is_none() && !recovery && identity.is_some() => {
            MeshOperation::EnableRecovery
        }
        "disableRecovery" if local => MeshOperation::DisableRecovery,
        "connectSsh" if selected && user.is_none() && !recovery && identity.is_some() => MeshOperation::ConnectSsh,
        _ => return Err("无效的 SSH 配置请求。".into()),
    };
    if let Some(binding) = &identity {
        let prefs = super::Preferences::read().map_err(|err| err.to_string())?;
        if binding.is_empty() || *binding != prefs.identity() || id != prefs.peer_id || prefs.credentials.is_none() {
            return Err("SSH 配对或账户已变化，请刷新后核对设备。".into());
        }
    }
    let (tx, rx) = mpsc::unbounded_channel();
    let snapshot = MeshSetupStatus {
        operation,
        stage: match operation {
            MeshOperation::ConnectSsh => "connecting",
            MeshOperation::Pair => "preparing",
            _ => "applying",
        }
        .into(),
        phase: id.as_ref().map(|_| MeshSetupPhase::Preflight),
        percent: None,
        elapsed_secs: 0,
        peer_id: id.clone(),
        code: None,
        remote_user: None,
        error: None,
        warning: None,
    };
    {
        let mut job = JOB.lock();
        if job.channel.is_some() {
            return Err("请等待当前操作完成。".into());
        }
        *job = Setup {
            started: Some(Instant::now()),
            channel: Some(tx),
            snapshot: snapshot.clone(),
        };
    }
    super::reset_display(None);
    let standalone = action == "pairStandalone";
    tokio::spawn(async move {
        #[cfg(windows)]
        let result = match operation {
            MeshOperation::ConnectSsh => super::quick::connect(identity.as_deref().unwrap_or_default(), rx).await,
            MeshOperation::EnableRecovery => super::quick::enable(identity.as_deref().unwrap_or_default(), rx).await,
            _ => super::provision::run(operation, id, user, standalone, recovery, rx).await,
        };
        #[cfg(not(windows))]
        let result: anyhow::Result<()> = {
            let _ = (operation, id, user, standalone, identity, rx);
            Err(anyhow::anyhow!("Windows only"))
        };
        let mut job = JOB.lock();
        job.update_elapsed();
        job.started = None;
        job.set_phase(None, None);
        job.snapshot.stage = if result.is_ok() { "done" } else { "error" }.into();
        job.snapshot.code = None;
        job.snapshot.error = result.err().map(|e| format!("{e:#}"));
        job.channel = None;
        drop(job);
        super::reset_display(None);
        WAKE.notify_one();
    });
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confirmation_is_single_use_and_bound_to_peer_and_displayed_code() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut job = Setup::idle();
        job.channel = Some(tx);
        job.snapshot.stage = "verify".into();
        job.snapshot.peer_id = Some("right".into());
        job.snapshot.code = Some("00339988".into());
        assert!(job.decide("confirm", Some("wrong"), Some("00339988")).is_err());
        assert!(job.decide("confirm", Some("right"), Some("12345678")).is_err());
        assert!(rx.try_recv().is_err());
        assert!(job.decide("confirm", Some("right"), Some("00339988")).is_ok());
        assert!(job.decide("confirm", Some("right"), Some("00339988")).is_err());
        assert_eq!(rx.try_recv().ok(), Some(Decision::Confirm));
        assert!(job.decide("cancel", None, None).is_ok());
        assert_eq!(rx.try_recv().ok(), Some(Decision::Cancel));
    }
}
