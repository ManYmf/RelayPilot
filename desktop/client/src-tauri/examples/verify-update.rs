// Verify a release with the same updater and public key as the desktop client.
// No windows, system configuration, application data or installer entry points are used.
use anyhow::{Context as _, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri_plugin_updater::UpdaterExt as _;

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let dir = PathBuf::from(args.next().context("supply the release directory")?);
    let (mut channel, mut online) = (false, false);
    let mut from = None;
    for arg in args {
        match arg.to_str() {
            Some("--channel") => channel = true,
            Some("--online") => online = true,
            Some(value) if value.starts_with("--from=") && from.is_none() => {
                from = Some(value["--from=".len()..].parse()?);
            }
            _ => anyhow::bail!("expected --channel, --online or --from=X.Y.Z"),
        }
    }
    let manifest: Value = serde_json::from_slice(&fs::read(dir.join("latest.json"))?)?;
    let version = manifest["version"].as_str().context("missing version")?;
    // A manual release can carry an older, signed update. Signing still requires an exact build match.
    ensure!(channel || version == env!("CARGO_PKG_VERSION"), "wrong build version");
    let config: Value = serde_json::from_str(include_str!("../tauri.windows.conf.json"))?;
    let mut context = mock_context(noop_assets());
    // The test context defaults to 0.1.0. Use a real source version to exercise
    // the updater's own eligibility check without launching an old installation.
    if let Some(version) = from {
        context.package_info_mut().version = version;
    }
    let installed = context.package_info().version.clone();
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), config["plugins"]["updater"].clone());
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)?;
    let updater = app.handle().updater()?;
    let update = updater.restore_update(manifest.clone())?.context("missing update")?;
    ensure!(update.version == version, "noncanonical update version");
    let asset = format!("RelayPilot_{version}_x64-setup.exe");
    let url = format!("https://github.com/ManYmf/RelayPilot/releases/download/v{version}/{asset}");
    ensure!(update.download_url.as_str() == url);
    ensure!(update.signature == fs::read_to_string(dir.join(format!("{asset}.sig")))?.trim());
    let mut bytes = fs::read(dir.join(asset))?;
    update.verify(&bytes)?;
    let mut changed = manifest.clone();
    changed["version"] = json!("9999.0.0");
    let forged = updater.restore_update(changed)?.context("missing forged update")?;
    ensure!(forged.verify(&bytes).is_err(), "version substitution accepted");
    bytes[0] ^= 1;
    ensure!(update.verify(&bytes).is_err(), "modified installer accepted");
    if online {
        tauri::async_runtime::block_on(async {
            let remote = updater.check().await?.context("no release from GitHub")?;
            ensure!(remote.raw_json == manifest, "published update manifest differs");
            let downloaded = remote.download(|_, _| {}, || {}).await?;
            bytes[0] ^= 1;
            ensure!(downloaded == bytes, "published update payload differs");
            Ok::<(), anyhow::Error>(())
        })?;
        println!("Public update endpoint and download verified");
    }
    println!("Verified {installed} -> v{version}, rejected modified installer and substituted version");
    Ok(())
}
