use super::{CmdResult, StringifyErr as _};
use crate::utils::help;
use anyhow::Result;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{
    collections::VecDeque,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tokio::sync::Mutex;

const LIMIT: usize = 100;
static HISTORY: LazyLock<Mutex<History>> = LazyLock::new(|| Mutex::new(History::default()));

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SwitchReason {
    Failover,
    Improvement,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProbeEvidence {
    pub initial_ms: Option<u32>,
    pub confirm_ms: Option<u32>,
    pub failure_rate: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwitchEvent {
    pub profile: String,
    pub profile_name: Option<String>,
    pub group: String,
    pub from: String,
    pub to: String,
    pub reason: SwitchReason,
    pub previous: ProbeEvidence,
    pub selected: ProbeEvidence,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwitchRecord {
    id: String,
    timestamp_ms: i64,
    event: SwitchEvent,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwitchHistoryPage {
    records: Vec<SwitchRecord>,
    total: u32,
    storage_ok: bool,
}

#[derive(Default)]
struct History {
    records: VecDeque<SwitchRecord>,
    loaded: bool,
    dirty: bool,
}

impl History {
    fn push(&mut self, event: SwitchEvent) {
        self.records.push_front(SwitchRecord {
            id: nanoid::nanoid!(),
            timestamp_ms: Utc::now().timestamp_millis(),
            event,
        });
        self.records.truncate(LIMIT);
        self.dirty = true;
    }

    async fn synchronize(&mut self, path: &Path) -> Result<()> {
        if !self.loaded {
            match tokio::fs::read(path).await {
                Ok(bytes) => self
                    .records
                    .extend(serde_json::from_slice::<Vec<SwitchRecord>>(&bytes)?),
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            self.records.truncate(LIMIT);
            self.loaded = true;
        }
        if self.dirty {
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            // The existing same-directory atomic replacement accepts pre-serialized text.
            help::save_yaml_str(path, &serde_json::to_string(&self.records)?).await?;
            self.dirty = false;
        }
        Ok(())
    }

    fn page(&self, limit: u8, storage_ok: bool) -> SwitchHistoryPage {
        SwitchHistoryPage {
            records: self.records.iter().take(usize::from(limit)).cloned().collect(),
            total: self.records.len() as u32,
            storage_ok,
        }
    }
}

fn history_path() -> Result<PathBuf> {
    #[cfg(test)]
    {
        std::env::var_os("RELAYPILOT_TEST_SWITCH_HISTORY_FILE")
            .map(PathBuf::from)
            .ok_or_else(|| anyhow::anyhow!("Set the isolated switch history fixture path"))
    }
    #[cfg(not(test))]
    {
        Ok(crate::utils::dirs::app_home_dir()?.join("relay-switch-history.json"))
    }
}

pub async fn record_switch(event: SwitchEvent) {
    let mut history = HISTORY.lock().await;
    history.push(event);
    if let Ok(path) = history_path() {
        let _ = history.synchronize(&path).await;
    }
    drop(history);
}

#[tauri::command]
#[specta::specta]
pub async fn get_relay_switch_history(limit: u8) -> CmdResult<SwitchHistoryPage> {
    let path = history_path().stringify_err()?;
    let mut history = HISTORY.lock().await;
    let storage_ok = history.synchronize(&path).await.is_ok();
    Ok(history.page(limit, storage_ok))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(i: u32) -> SwitchEvent {
        SwitchEvent {
            profile: "fixture".into(),
            profile_name: Some("Local profile".into()),
            group: "Test group".into(),
            from: format!("node{i}"),
            to: format!("node{}", i + 1),
            reason: SwitchReason::Failover,
            previous: ProbeEvidence::default(),
            selected: ProbeEvidence {
                initial_ms: Some(90),
                confirm_ms: Some(98),
                failure_rate: Some(0.0),
            },
        }
    }

    #[tokio::test]
    async fn bounded_history_survives_restart_and_retains_unknown_measurements() -> Result<()> {
        let root = std::env::temp_dir().join(nanoid::nanoid!());
        let path = root.join("history.json");
        let mut history = History::default();
        history.synchronize(&path).await?;
        assert!(!path.exists());
        for index in 0..105 {
            history.push(event(index));
        }
        history.synchronize(&path).await?;
        let mut restored = History::default();
        restored.synchronize(&path).await?;
        let page = restored.page(1, true);
        assert_eq!(page.total, 100);
        assert_eq!(page.records.len(), 1);
        assert_eq!(page.records[0].event.from, "node104");
        assert_eq!(restored.records.back().unwrap().event.from, "node5");
        let wire = serde_json::to_value(&page.records[0])?;
        assert!(wire["event"]["previous"]["initialMs"].is_null());
        assert_eq!(wire["event"]["selected"]["confirmMs"], 98);
        assert_eq!(wire["event"]["reason"], "failover");
        assert_eq!(wire["event"]["selected"]["failureRate"], 0.0);
        tokio::fs::remove_file(path).await?;
        tokio::fs::remove_dir(root).await?;
        Ok(())
    }

    #[tokio::test]
    async fn preserves_failed_load_and_retries_pending_event_without_overwriting() -> Result<()> {
        let root = std::env::temp_dir().join(nanoid::nanoid!());
        tokio::fs::create_dir(&root).await?;
        let path = root.join("history.json");
        tokio::fs::write(&path, b"unreadable").await?;
        let mut history = History::default();
        history.push(event(1));
        assert!(history.synchronize(&path).await.is_err());
        assert_eq!(tokio::fs::read(&path).await?, b"unreadable");
        assert_eq!(history.page(1, false).records.len(), 1);
        tokio::fs::write(&path, b"[]").await?;
        history.synchronize(&path).await?;
        history.synchronize(&path).await?;
        let persisted: Vec<SwitchRecord> = serde_json::from_slice(&tokio::fs::read(&path).await?)?;
        assert_eq!(persisted.len(), 1);
        tokio::fs::remove_file(path).await?;
        tokio::fs::remove_dir(root).await?;
        Ok(())
    }
}
