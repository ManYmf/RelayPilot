pub(crate) mod control;
pub(crate) mod coordination;
pub(crate) mod diagnostics;
pub(crate) mod trace;
pub(crate) mod visual;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) const DISPLAY_TTL: Duration = Duration::from_secs(15);
pub(crate) const OVERVIEW_TTL: Duration = Duration::from_secs(60);

pub(crate) struct Sample<T> {
    started: Instant,
    pub(crate) value: T,
    pub(crate) observed_at: f64,
}

impl<T> Sample<T> {
    pub(crate) fn new(started: Instant, value: T) -> Self {
        Self {
            started,
            value,
            observed_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs_f64(),
        }
    }

    pub(crate) fn recent(&self, ttl: Duration) -> bool {
        self.started.elapsed() < ttl
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum CampusRoute {
    Connected,
    Conflict,
    Inactive,
    #[default]
    Unknown,
}

impl CampusRoute {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::Conflict => "conflict",
            Self::Inactive => "inactive",
            Self::Unknown => "unknown",
        }
    }
}

static CAMPUS: RwLock<Option<Sample<CampusRoute>>> = RwLock::new(None);
static READING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn publish(latest: &mut Option<Sample<CampusRoute>>, sample: Sample<CampusRoute>) -> CampusRoute {
    // Slow off-campus checks can complete after a more recent local route observation.
    if let Some(current) = latest.as_ref().filter(|current| current.started > sample.started) {
        return current.value;
    }
    let route = sample.value;
    *latest = Some(sample);
    route
}

pub(crate) fn record_campus(started: Instant, route: CampusRoute) -> CampusRoute {
    publish(&mut CAMPUS.write(), Sample::new(started, route))
}

pub(crate) fn recent_campus() -> Option<CampusRoute> {
    CAMPUS
        .read()
        .as_ref()
        .filter(|s| s.recent(DISPLAY_TTL))
        .map(|s| s.value)
}

#[cfg(windows)]
pub(crate) async fn observe<T: serde::de::DeserializeOwned>(
    script: &str,
    seconds: u64,
    local: &str,
    remote: &str,
) -> Option<T> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let source = format!("{}\n{script}", include_str!("observe.ps1"));
    let encoded = STANDARD.encode(source.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let output = tokio::time::timeout(
        Duration::from_secs(seconds),
        tokio::process::Command::new(crate::components::paths::powershell().ok()?)
            .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
            .env("RELAY_MESH_LOCAL", local)
            .env("RELAY_MESH_REMOTE", remote)
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    output
        .status
        .success()
        .then(|| serde_json::from_slice(&output.stdout).ok())
        .flatten()
}

#[tauri::command]
#[specta::specta]
pub async fn get_campus_route(refresh: Option<bool>) -> CampusRoute {
    let _read = READING.lock().await;
    if refresh != Some(true)
        && let Some(route) = recent_campus()
    {
        return route;
    }
    let started = Instant::now();
    #[cfg(windows)]
    let route = observe("$campusState | ConvertTo-Json -Compress", 12, "", "")
        .await
        .unwrap_or(CampusRoute::Unknown);
    #[cfg(not(windows))]
    let route = CampusRoute::Unknown;
    record_campus(started, route)
}

pub(crate) struct MeshSummary {
    pub(crate) online: u32,
    pub(crate) state: String,
    pub(crate) route: String,
    pub(crate) observed_at: f64,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NetworkOverview {
    campus_enabled: bool,
    campus: Option<CampusRoute>,
    mesh_enabled: bool,
    mesh_state: Option<String>,
    mesh_route: Option<String>,
    mesh_online: Option<u32>,
    mesh_observed_at: Option<f64>,
    campus_observed_at: Option<f64>,
    observed_at: Option<f64>,
}

#[tauri::command]
#[specta::specta]
pub fn get_network_overview() -> NetworkOverview {
    let (mesh_enabled, mesh) = crate::mesh::overview();
    let campus_enabled = crate::campus::enabled();
    let sample = CAMPUS
        .read()
        .as_ref()
        .filter(|s| s.recent(OVERVIEW_TTL))
        .map(|s| (s.value, s.observed_at));
    NetworkOverview {
        campus_enabled,
        campus: sample.map(|(value, _)| value),
        mesh_enabled,
        mesh_online: mesh.as_ref().map(|s| s.online),
        mesh_observed_at: mesh.as_ref().map(|s| s.observed_at),
        campus_observed_at: sample.map(|(_, time)| time),
        observed_at: sample
            .map(|(_, time)| time)
            .into_iter()
            .chain(mesh.as_ref().map(|m| m.observed_at))
            .reduce(f64::max),
        mesh_state: mesh.as_ref().map(|m| m.state.clone()),
        mesh_route: mesh.map(|m| m.route),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_observation_cannot_replace_a_new_route_conflict() {
        let now = Instant::now();
        let mut latest = None;
        publish(&mut latest, Sample::new(now, CampusRoute::Conflict));
        assert_eq!(
            publish(
                &mut latest,
                Sample::new(now - Duration::from_secs(2), CampusRoute::Connected)
            ),
            CampusRoute::Conflict
        );
        assert_eq!(latest.map(|s| s.value), Some(CampusRoute::Conflict));
    }

    #[test]
    fn display_and_overview_have_separate_expiry() {
        let now = Instant::now();
        let sample = Sample::new(now - DISPLAY_TTL, CampusRoute::Connected);
        assert!(!sample.recent(DISPLAY_TTL));
        assert!(sample.recent(OVERVIEW_TTL));
        assert!(!Sample::new(now - OVERVIEW_TTL, CampusRoute::Connected).recent(OVERVIEW_TTL));
    }
}
