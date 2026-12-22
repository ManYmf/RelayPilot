use crate::{cmd::CmdResult, config::Config};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

#[derive(Clone, Copy, Deserialize, Serialize, specta::Type, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub enum SplitState {
    #[default]
    Missing,
    OtherProfile,
    Starting,
    Idle,
    Active,
    Retry,
    Paused,
    Stale,
}

#[derive(Default, Deserialize, Serialize, specta::Type)]
#[serde(default)]
pub struct SplitCounters {
    switches: u32,
    recoveries: u32,
    failed_switches: u32,
    resource_refreshes: u32,
}

#[derive(Default, Deserialize, Serialize, specta::Type)]
#[serde(default)]
pub struct CampusSplit {
    state: SplitState,
    routes: u32,
    monitored: u32,
    providers: u32,
    unresolved: u32,
    windows_unresolved: u32,
    campus_unresolved: u32,
    pending: bool,
    campus_pending: u32,
    logs_available: bool,
    campus_online: bool,
    counters: SplitCounters,
    controllable: bool,
    observed: u64,
}

#[derive(Deserialize)]
struct Binding {
    profile: String,
    script: String,
}

#[derive(Deserialize, Default)]
struct Heartbeat {
    #[serde(default)]
    protocol: u32,
    session: Option<String>,
    ack: Option<Ack>,
    #[serde(flatten)]
    summary: CampusSplit,
}

#[derive(Deserialize)]
struct Ack {
    token: String,
    ok: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum SplitAction {
    Pause,
    Resume,
    Fixed,
}

fn home() -> Option<PathBuf> {
    if !cfg!(windows) || cfg!(feature = "verge-dev") {
        return None;
    }
    dirs::data_local_dir().map(|path| path.join("RelayPilot/NJU-Split"))
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Option<(T, SystemTime)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 16384 {
        return None;
    }
    Some((
        serde_json::from_slice(&fs::read(path).ok()?).ok()?,
        meta.modified().ok()?,
    ))
}

fn validated(mut beat: Heartbeat, modified: SystemTime, now: SystemTime) -> Heartbeat {
    let fresh = now
        .duration_since(modified)
        .is_ok_and(|age| age < Duration::from_secs(90));
    if !fresh {
        beat.summary = CampusSplit {
            state: SplitState::Stale,
            ..Default::default()
        };
    }
    beat.summary.observed = modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    beat.summary.controllable = beat.protocol == 2
        && matches!(beat.summary.state, SplitState::Active | SplitState::Paused)
        && beat
            .session
            .as_ref()
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    beat
}

async fn inspect(root: &Path) -> Option<(Binding, Heartbeat)> {
    let (binding, _) = read::<Binding>(&root.join("binding.json"))?;
    let profiles = Config::profiles().await.data_arc();
    let current = profiles.current.as_deref();
    if current != Some(binding.profile.as_str())
        || profiles
            .get_item(&binding.profile)
            .ok()
            .and_then(|p| p.current_script())
            .map(|s| s.as_str())
            != Some(binding.script.as_str())
    {
        let mut beat = Heartbeat::default();
        beat.summary.state = SplitState::OtherProfile;
        return Some((binding, beat));
    }
    let (beat, modified) = read::<Heartbeat>(&root.join("status.json"))?;
    Some((binding, validated(beat, modified, SystemTime::now())))
}

#[tauri::command]
#[specta::specta]
pub async fn get_campus_split() -> CampusSplit {
    let Some(root) = home() else {
        return CampusSplit::default();
    };
    inspect(&root).await.map(|(_, beat)| beat.summary).unwrap_or_default()
}

static REQUEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// Only the guard owns the DNS providers. Never start a second writer, execute a local script,
// or report completion on the basis of a successfully written request.
#[tauri::command]
#[specta::specta]
pub async fn control_campus_split(profile: String, action: SplitAction) -> CmdResult<CampusSplit> {
    let _request = REQUEST.try_lock().map_err(|_| "A campus request is pending")?;
    let root = home().ok_or("Campus integration unavailable")?;
    let (bound, beat) = inspect(&root).await.ok_or("Campus guard unavailable")?;
    if !beat.summary.controllable
        || profile != bound.profile
        || (action == SplitAction::Resume) != (beat.summary.state == SplitState::Paused)
    {
        return Err("Campus status has changed".into());
    }
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| "Request ID unavailable")?;
    let token = format!("{:032x}", u128::from_be_bytes(random));
    let request = serde_json::json!({
        "session": beat.session, "token": token, "profile": profile, "action": action,
        "issued": chrono::Utc::now().timestamp()
    });
    let path = root.join("control-v2.json");
    let mut output = fs::File::create_new(path).map_err(|_| "Pending campus request")?;
    output
        .write_all(request.to_string().as_bytes())
        .map_err(|_| "Could not request campus change")?;
    drop(output);
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let Some((latest, current)) = inspect(&root).await else {
            break;
        };
        if latest.profile != profile || current.session != beat.session {
            break;
        }
        if let Some(ack) = current.ack.filter(|ack| ack.token == token) {
            if ack.ok
                && current.summary.state
                    == if action == SplitAction::Resume {
                        SplitState::Active
                    } else {
                        SplitState::Paused
                    }
            {
                return Ok(current.summary);
            }
            break;
        }
    }
    Err("Campus change unverified. Refresh the status before retrying.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_and_expired_heartbeats_are_read_only() {
        let now = SystemTime::now();
        let legacy = serde_json::from_str(r#"{"state":"active","pid":123,"providers":1,"controllable":true}"#).unwrap();
        let report = validated(legacy, now, now).summary;
        assert_eq!(report.providers, 1);
        assert!(!report.controllable);
        let beat = || {
            serde_json::from_str(
                r#"{"protocol":2,"session":"1234567890abcdef1234567890abcdef","state":"active","routes":200}"#,
            )
            .unwrap()
        };
        assert!(validated(beat(), now, now).summary.controllable);
        let expired = validated(beat(), now, now + Duration::from_secs(90)).summary;
        assert_eq!(expired.state, SplitState::Stale);
        assert_eq!(expired.routes, 0);
        assert!(!expired.controllable);
        assert!(
            !validated(beat(), now + Duration::from_secs(1), now)
                .summary
                .controllable
        );
    }
}
