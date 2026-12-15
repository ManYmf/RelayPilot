use super::{CmdResult, CommandFailure};
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum SiteMeterStatus {
    Ok,
    Offline,
    Unsupported,
    Unavailable,
}

#[derive(Serialize, Deserialize, Type)]
pub struct SiteUsageRow {
    site: String,
    count: u64,
    last_seen: f64,
    direct_up: Option<u64>,
    direct_down: Option<u64>,
    proxy_up: Option<u64>,
    proxy_down: Option<u64>,
}

#[derive(Serialize, Deserialize, Type)]
pub struct SiteUsagePage {
    month: String,
    month_upload: u64,
    month_download: u64,
    lifetime_upload: u64,
    lifetime_download: u64,
    meter: SiteMeterStatus,
    rows: Vec<SiteUsageRow>,
    total: u64,
}

#[cfg(windows)]
mod windows {
    use super::SiteUsagePage;
    use crate::{
        core::{CoreManager, manager::RunningMode},
        utils::dirs,
    };
    use anyhow::{Context as _, Result, anyhow, bail};
    use serde_json::{Value, json};
    use std::{process::Stdio, sync::Once, time::Duration};
    use tokio::{
        io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader},
        process::{Child, ChildStdin, ChildStdout, Command},
        sync::{Mutex, Notify},
        time::{sleep, timeout},
    };

    struct Worker {
        _child: Child,
        input: ChildStdin,
        output: BufReader<ChildStdout>,
    }

    impl Worker {
        fn launch() -> Result<Self> {
            let path = dirs::app_resources_dir()?.join("relay-usage").join("relay-usage.exe");
            let mut child = Command::new(path)
                .arg(dirs::app_home_dir()?)
                .creation_flags(0x0800_0000)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .context("starting usage worker")?;
            Ok(Self {
                input: child.stdin.take().context("opening usage input")?,
                output: BufReader::new(child.stdout.take().context("opening usage output")?),
                _child: child,
            })
        }

        async fn call(&mut self, req: &Value) -> Result<Value> {
            let mut body = serde_json::to_vec(req)?;
            body.push(b'\n');
            self.input.write_all(&body).await?;
            self.input.flush().await?;
            let mut line = String::new();
            if self.output.read_line(&mut line).await? == 0 {
                bail!("usage worker exited");
            }
            let mut response: Value = serde_json::from_str(&line)?;
            if let Some(error) = response.get("error").and_then(Value::as_str) {
                bail!("usage worker: {error}");
            }
            response
                .get_mut("ok")
                .map(Value::take)
                .ok_or_else(|| anyhow!("invalid usage response"))
        }
    }

    static WORKER: Mutex<Option<Worker>> = Mutex::const_new(None);
    static STATUS: parking_lot::Mutex<&str> = parking_lot::Mutex::new("offline");
    static WAKE: Notify = Notify::const_new();

    fn running() -> bool {
        !matches!(*CoreManager::global().get_running_mode(), RunningMode::NotRunning)
    }

    pub fn wake() {
        // The single sampler may still be between the mode check and its wait.
        WAKE.notify_one();
    }

    async fn rpc(req: Value) -> Result<Value> {
        let mut slot = WORKER.lock().await;
        let mut worker = match slot.take() {
            Some(worker) => worker,
            None => Worker::launch()?,
        };
        // If the helper stops responding or this future is cancelled, drop the
        // private child and discard its stream before the next request.
        let result = timeout(Duration::from_secs(8), worker.call(&req)).await??;
        *slot = Some(worker);
        drop(slot);
        if !running() {
            wake();
        }
        Ok(result)
    }

    async fn sample() -> Result<()> {
        let path = match *CoreManager::global().get_running_mode() {
            RunningMode::Service => dirs::ipc_path()?,
            RunningMode::Sidecar => dirs::sidecar_ipc_path()?,
            RunningMode::NotRunning => {
                *STATUS.lock() = "offline";
                return Ok(());
            }
        };
        let result = rpc(json!({"op": "sample", "pipe":path})).await;
        *STATUS.lock() = match &result {
            Ok(value) if value == "ok" => "ok",
            Ok(value) if value == "unsupported" => "unsupported",
            _ => "unavailable",
        };
        result.map(|_| ())
    }

    async fn idle() {
        *STATUS.lock() = "offline";
        // Offline history refreshes every five seconds and shares this worker.
        let has_worker = WORKER.lock().await.is_some();
        if !has_worker {
            WAKE.notified().await;
        } else if timeout(Duration::from_secs(15), WAKE.notified()).await.is_err()
            && let Ok(mut slot) = WORKER.try_lock()
            && !running()
        {
            *slot = None;
        }
    }

    pub fn start() {
        static STARTED: Once = Once::new();
        STARTED.call_once(|| {
            crate::process::AsyncHandler::spawn(|| async {
                loop {
                    if !running() {
                        idle().await;
                        continue;
                    }
                    let _ = sample().await;
                    sleep(Duration::from_secs(1)).await;
                }
            });
        });
    }

    pub async fn drain() {
        // An outstanding replay can hide one newer batch. Bound shutdown even
        // when the core, disk or private worker is already unavailable.
        let _ = timeout(Duration::from_millis(1500), async {
            if sample().await.is_ok() {
                let _ = sample().await;
            }
        })
        .await;
    }

    pub(super) async fn page(period: &str, offset: u32) -> Result<SiteUsagePage> {
        let mut page = rpc(json!({"op":"query","period":period,"offset":offset})).await?;
        page["meter"] = Value::from(*STATUS.lock());
        Ok(serde_json::from_value(page)?)
    }
}

#[cfg(windows)]
pub use windows::{drain, start, wake};

#[tauri::command]
#[specta::specta]
pub async fn get_relay_site_usage(period: String, offset: u32) -> CmdResult<SiteUsagePage> {
    if !matches!(period.as_str(), "month" | "lifetime") {
        return Err(CommandFailure::plain("Unsupported site usage period"));
    }
    #[cfg(windows)]
    {
        windows::page(&period, offset).await.map_err(CommandFailure::plain)
    }
    #[cfg(not(windows))]
    {
        let _ = offset;
        Err(CommandFailure::plain("Site usage is available on Windows"))
    }
}
