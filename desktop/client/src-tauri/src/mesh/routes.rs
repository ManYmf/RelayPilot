use super::client::{MeshDevice, mesh_ip};
use crate::network::coordination;
pub(super) use crate::network::coordination::Plan;
use serde::Deserialize;
use serde_yaml_ng::Mapping;
use std::collections::HashMap;

#[derive(Deserialize, Default)]
pub(super) struct Observation {
    pub campus: crate::network::CampusRoute,
    pub ssh: String,
    pub recovery: String,
    pub paths: HashMap<String, String>,
    pub prefixes: Vec<String>,
    pub verified: bool,
}

#[cfg(windows)]
pub(super) async fn observe(local: Option<&MeshDevice>, peer: Option<&MeshDevice>) -> Option<Observation> {
    let ips = |d: Option<&MeshDevice>| d.map(|d| d.ips.join(",")).unwrap_or_default();
    crate::network::observe(include_str!("observe.ps1"), 12, &ips(local), &ips(peer)).await
}

#[cfg(not(windows))]
pub(super) async fn observe(_: Option<&MeshDevice>, _: Option<&MeshDevice>) -> Option<Observation> {
    None
}

pub(super) fn daemon_path() -> Option<String> {
    #[cfg(windows)]
    {
        let exe = crate::components::paths::tailscale_daemon().ok()?;
        if exe.is_file() && !exe.to_str()?.contains(',') {
            return Some(exe.to_str()?.to_owned());
        }
    }
    None
}

pub(super) fn plan(peer: &MeshDevice, observation: &Observation, fake_ranges: &[String]) -> Plan {
    coordination::plan(
        peer.ips.iter().filter_map(|ip| mesh_ip(ip)),
        observation.verified,
        &observation.paths,
        &observation.prefixes,
        fake_ranges,
    )
}

pub(super) fn merge(config: &mut Mapping, targets: &[String], daemon: Option<&str>) -> anyhow::Result<()> {
    let addresses = targets.iter().filter_map(|cidr| mesh_ip(cidr.split_once('/')?.0));
    coordination::merge(config, addresses, daemon)
}
