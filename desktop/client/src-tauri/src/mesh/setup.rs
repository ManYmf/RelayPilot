use super::{OPERATION, WAKE};
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::mpsc;

#[derive(Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MeshSetupStatus {
    stage: String,
    peer_id: Option<String>,
    code: Option<String>,
    remote_user: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Decision {
    Cancel,
    Confirm,
}

struct Setup {
    snapshot: MeshSetupStatus,
    channel: Option<mpsc::UnboundedSender<Decision>>,
}

impl Setup {
    const fn idle() -> Self {
        Self {
            snapshot: MeshSetupStatus {
                stage: String::new(),
                peer_id: None,
                code: None,
                remote_user: None,
                error: None,
            },
            channel: None,
        }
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
            "cancel" if matches!(status.stage.as_str(), "waiting" | "verify" | "confirming") => Decision::Cancel,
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
pub(super) fn progress(stage: &str, verification: Option<(String, String)>) {
    let mut job = JOB.lock();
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
        return registry
            .open_subkey(r"SYSTEM\CurrentControlSet\Services\sshd")
            .and_then(|key| key.get_value::<String, _>("ImagePath"))
            .is_ok_and(|s| s.to_lowercase().ends_with("\\relaypilotmeshssh\\sshd_config\""));
    }
    #[cfg(not(windows))]
    false
}

pub(super) fn local_user() -> String {
    std::env::var("USERNAME").unwrap_or_default().to_ascii_lowercase()
}

#[cfg(windows)]
pub(super) async fn install() -> Result<(), String> {
    use super::admin::{Request, Worker};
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

pub(super) async fn command(action: &str, id: Option<String>, user: Option<String>) -> Result<MeshSetupStatus, String> {
    if matches!(action, "status" | "confirm" | "cancel") {
        let mut job = JOB.lock();
        if action != "status" {
            job.decide(action, id.as_deref(), user.as_deref())?;
        }
        if job.snapshot.stage.is_empty() {
            job.snapshot.stage = "idle".into();
        }
        return Ok(job.snapshot.clone());
    }
    if !cfg!(windows) {
        return Err("需要 Windows 10/11 x64。".into());
    }
    let _operation = OPERATION.lock().await;
    match action {
        "pair" if id.as_deref().is_some_and(|s| !s.is_empty()) && user.is_some() => {}
        "start" | "undo" if id.is_none() && user.is_none() => {}
        _ => return Err("无效的 SSH 配置请求。".into()),
    }
    let (tx, rx) = mpsc::unbounded_channel();
    let snapshot = MeshSetupStatus {
        stage: if action == "pair" { "preparing" } else { "applying" }.into(),
        peer_id: id.clone(),
        code: None,
        remote_user: None,
        error: None,
    };
    {
        let mut job = JOB.lock();
        if job.channel.is_some() {
            return Err("请等待当前操作完成。".into());
        }
        *job = Setup {
            channel: Some(tx),
            snapshot: snapshot.clone(),
        };
    }
    let operation = action.to_owned();
    tokio::spawn(async move {
        #[cfg(windows)]
        let result = super::provision::run(&operation, id, user, rx).await;
        #[cfg(not(windows))]
        let result: anyhow::Result<()> = {
            let _ = (operation, id, user, rx);
            Err(anyhow::anyhow!("Windows only"))
        };
        let mut job = JOB.lock();
        job.snapshot.stage = if result.is_ok() { "done" } else { "error" }.into();
        job.snapshot.code = None;
        job.snapshot.error = result.err().map(|e| format!("{e:#}"));
        job.channel = None;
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
