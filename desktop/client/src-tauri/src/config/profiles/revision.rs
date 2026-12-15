use super::{Config, IProfiles, PROFILE_WRITE_LOCK, PrfItem, PrfOption, restore_selected_nodes};
use crate::{
    core::{
        CoreManager, handle,
        manager::ConfigUpdateGuard,
        validate::{CoreConfigValidator, ValidationOutcome},
    },
    utils::{dirs, help},
};
use anyhow::{Context as _, Result, ensure};
use clash_verge_logging::{Type, logging};
use smartstring::alias::String;
use std::path::{Path, PathBuf};
use tokio::{fs, io::AsyncWriteExt as _};

pub(crate) enum ProfileFileChange<'a> {
    Edit {
        expected_data: Option<&'a str>,
        expected_profile: Option<&'a str>,
        expected_base_file: Option<&'a str>,
    },
    Refresh {
        source: &'a PrfItem,
        downloaded: &'a PrfItem,
    },
}

fn uses_file(profile: &PrfItem, index: &str) -> bool {
    profile.uid.as_deref() == Some(index)
        || matches!(index, "Merge" | "Script")
        || [
            profile.current_merge().map_or("Merge", String::as_str),
            profile.current_script().map_or("Script", String::as_str),
            profile.current_rules().map_or("Rules", String::as_str),
            profile.current_proxies().map_or("Proxies", String::as_str),
            profile.current_groups().map_or("Groups", String::as_str),
        ]
        .contains(&index)
}

fn refresh_metadata(current: &mut PrfItem, source: &PrfItem, downloaded: &PrfItem) -> Result<()> {
    ensure!(
        current.itype.as_deref() == Some("remote")
            && current.url == source.url
            && current.file == source.file
            && current.option == source.option,
        "The subscription changed during download. Refresh it again."
    );
    current.extra = downloaded.extra;
    current.updated = downloaded.updated;
    current.home = downloaded.home.clone();
    current.option = PrfOption::merge(current.option.as_ref(), downloaded.option.as_ref());
    Ok(())
}

// profiles.yaml keeps pointing to the last committed bytes across a crash or a failed apply.
struct RevisionFile {
    name: String,
    path: PathBuf,
    published: bool,
}

impl RevisionFile {
    async fn write(directory: &Path, extension: &str, data: &str) -> Result<Self> {
        let name: String = format!("{}.{}", help::get_uid("revision-"), extension).into();
        Self::create(directory, name, data).await
    }

    async fn create(directory: &Path, name: String, data: &str) -> Result<Self> {
        let path = directory.join(name.as_str());
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&path).await?;
        let revision = Self {
            name,
            path,
            published: false,
        };
        let result = async {
            file.write_all(data.as_bytes()).await?;
            file.sync_all().await
        }
        .await;
        drop(file);
        result?;
        Ok(revision)
    }
}

impl Drop for RevisionFile {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

async fn validate_inactive(profiles: &IProfiles, uid: &String) -> Result<ValidationOutcome> {
    let mut preview = profiles.clone();
    preview.current = Some(uid.clone());
    let runtime = match Config::build_runtime(&preview).await {
        Ok(runtime) => runtime,
        Err(error) => return Ok(ValidationOutcome::invalid_from_message(error.to_string())),
    };
    let config = runtime.config.context("no generated profile")?;
    let yaml = serde_yaml_ng::to_string(&config)?;
    CoreConfigValidator::global().validate_config_outcome_with(&yaml).await
}

type ProfileCommit = std::result::Result<Option<ConfigUpdateGuard<'static>>, ValidationOutcome>;

async fn validate_and_commit(candidate: &IProfiles, original: &IProfiles, owners: &[String]) -> Result<ProfileCommit> {
    for uid in owners.iter().filter(|uid| Some(*uid) != candidate.current.as_ref()) {
        let outcome = validate_inactive(candidate, uid).await?;
        if !outcome.is_valid() {
            return Ok(Err(match outcome {
                ValidationOutcome::Invalid { kind, message } => {
                    ValidationOutcome::invalid(kind, format!("Profile {uid}: {message}"))
                }
                other => other,
            }));
        }
    }
    if candidate.current.as_ref().is_some_and(|uid| owners.contains(uid)) {
        Ok(CoreManager::global()
            .update_config_forced_with_profiles(candidate, original)
            .await?
            .map(Some))
    } else {
        candidate.save_file().await?;
        Ok(Ok(None))
    }
}

async fn publish_runtime(guard: Option<ConfigUpdateGuard<'static>>) {
    if guard.is_some() {
        restore_selected_nodes().await;
        handle::Handle::refresh_clash();
    }
    drop(guard);
}

pub(crate) async fn install_profile(mut item: PrfItem, activate: Option<bool>) -> Result<String> {
    let uid = item.uid.clone().context("missing imported profile uid")?;
    let mut additions = item.new_overlays();
    additions.push(item);
    let _profile_write = PROFILE_WRITE_LOCK.lock().await;
    let directory = dirs::app_profiles_dir()?;
    let profiles = Config::profiles().await;
    let (uid, guard) = profiles
        .with_data_modify(|original| async move {
            let mut candidate = original.clone();
            let mut files = Vec::with_capacity(additions.len());
            for mut entry in additions {
                let name = entry.file.clone().context("missing imported filename")?;
                IProfiles::validate_profile_file(&name)?;
                let data = entry.file_data.take().context("missing imported content")?;
                files.push(RevisionFile::create(&directory, name, &data).await?);
                candidate.items.get_or_insert_with(Vec::new).push(entry);
            }
            if activate.unwrap_or_else(|| original.current.is_none()) {
                candidate.current = Some(uid.clone());
            }
            let guard = validate_and_commit(&candidate, &original, std::slice::from_ref(&uid))
                .await?
                .map_err(|outcome| anyhow::anyhow!("{outcome}"))?;
            for file in &mut files {
                file.published = true;
            }
            Ok((candidate, (uid, guard)))
        })
        .await?;
    publish_runtime(guard).await;
    Ok(uid)
}

pub(crate) async fn commit_profile_file(
    index: &str,
    data: &str,
    change: ProfileFileChange<'_>,
) -> Result<ValidationOutcome> {
    let _profile_write = PROFILE_WRITE_LOCK.lock().await;
    let directory = dirs::app_profiles_dir()?;
    let profiles = Config::profiles().await;
    let result = profiles
        .with_data_modify(|original| async move {
            let old = original.get_item(index)?;
            let old_file = old.file.as_deref().context("missing profile filename")?;
            IProfiles::validate_profile_file(old_file)?;
            let mut candidate = original.clone();
            let item = candidate
                .items
                .iter_mut()
                .flatten()
                .find(|item| item.uid.as_deref() == Some(index))
                .context("missing profile")?;
            let is_edit = matches!(change, ProfileFileChange::Edit { .. });
            match change {
                ProfileFileChange::Refresh { source, downloaded } => refresh_metadata(item, source, downloaded)?,
                ProfileFileChange::Edit {
                    expected_data,
                    expected_profile,
                    expected_base_file,
                } => {
                    if let Some(uid) = expected_profile {
                        ensure!(
                            original.current.as_deref() == Some(uid) && uses_file(original.get_item(uid)?, index),
                            "The active subscription changed. Preview the import again."
                        );
                    }
                    if let Some(file) = expected_base_file {
                        let current = original.current.as_deref().context("no active subscription")?;
                        ensure!(
                            original.get_item(current)?.file.as_deref() == Some(file),
                            "The subscription was refreshed. Preview the import again."
                        );
                    }
                    if let Some(expected) = expected_data {
                        let actual = match fs::read_to_string(directory.join(old_file)).await {
                            Ok(content) => content,
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Default::default(),
                            Err(error) => return Err(error.into()),
                        };
                        ensure!(actual == expected, "The profile was edited. Preview the import again.");
                    }
                }
            }
            let script = old.itype.as_deref() == Some("script") || old_file.ends_with(".js");
            let mut revision = RevisionFile::write(&directory, if script { "js" } else { "yaml" }, data).await?;
            item.file = Some(revision.name.clone());

            if is_edit {
                let syntax_only = matches!(
                    old.itype.as_deref(),
                    Some("local" | "remote" | "merge" | "rules" | "proxies" | "groups")
                );
                let outcome = CoreConfigValidator::validate_config_file_outcome(
                    dirs::path_to_str(&revision.path)?,
                    Some(syntax_only),
                )
                .await?;
                if !outcome.is_valid() {
                    return Ok((original, Err(outcome)));
                }
            }
            let owners = candidate
                .items
                .iter()
                .flatten()
                .filter(|owner| matches!(owner.itype.as_deref(), Some("local" | "remote")) && uses_file(owner, index))
                .filter_map(|owner| owner.uid.clone())
                .collect::<Vec<_>>();
            let guard = match validate_and_commit(&candidate, &original, &owners).await? {
                Ok(guard) => guard,
                Err(outcome) => return Ok((original, Err(outcome))),
            };
            revision.published = true;
            let unreferenced = !candidate.items.iter().flatten().any(|entry| {
                entry
                    .file
                    .as_deref()
                    .is_some_and(|file| file.eq_ignore_ascii_case(old_file))
            });
            let cleanup = unreferenced.then(|| directory.join(old_file));
            Ok((candidate, Ok((guard, cleanup))))
        })
        .await?;
    let (guard, cleanup) = match result {
        Ok(result) => result,
        Err(outcome) => return Ok(outcome),
    };
    publish_runtime(guard).await;
    if let Some(path) = cleanup
        && let Err(error) = fs::remove_file(&path).await
        && error.kind() != std::io::ErrorKind::NotFound
    {
        logging!(
            warn,
            Type::Config,
            "Could not remove replaced profile file {}: {error}",
            path.display()
        );
    }
    Ok(ValidationOutcome::Valid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn committing_profile_switch_preserves_profiles_added_during_preview() -> Result<()> {
        let local = |uid: &str| PrfItem {
            uid: Some(uid.into()),
            itype: Some("local".into()),
            ..Default::default()
        };
        let profiles = clash_verge_draft::Draft::new(IProfiles {
            current: Some("a".into()),
            items: Some(vec![local("a"), local("b")]),
        });
        let target = profiles.data_arc().get_item("b")?.uid.clone();
        profiles
            .with_data_modify(|mut committed| async {
                committed.items.get_or_insert_with(Vec::new).push(local("new"));
                Ok((committed, ()))
            })
            .await?;
        profiles
            .with_data_modify(|mut committed| async move {
                committed.select_profile(target.as_ref())?;
                Ok((committed, ()))
            })
            .await?;
        let committed = profiles.data_arc();
        assert_eq!(committed.current.as_deref(), Some("b"));
        assert!(committed.get_item("new").is_ok());
        Ok(())
    }

    #[test]
    fn global_edits_also_affect_profiles_with_private_overlays() {
        let profile = PrfItem {
            uid: Some("subscription".into()),
            option: Some(PrfOption {
                merge: Some("private-merge".into()),
                script: Some("private-script".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(uses_file(&profile, "Merge"));
        assert!(uses_file(&profile, "Script"));
        assert!(uses_file(&profile, "private-merge"));
        assert!(!uses_file(&profile, "another-merge"));
    }

    #[test]
    fn late_download_cannot_replace_a_newer_revision_or_reset_selected_nodes() -> Result<()> {
        let source = PrfItem {
            itype: Some("remote".into()),
            file: Some("old.yaml".into()),
            ..Default::default()
        };
        let download = PrfItem {
            updated: Some(2),
            ..Default::default()
        };
        let mut current = source.clone();
        let selection = crate::config::PrfSelected {
            name: Some("group".into()),
            now: Some("new selection".into()),
        };
        current.selected = Some(vec![selection.clone()]);
        refresh_metadata(&mut current, &source, &download)?;
        assert_eq!(current.selected, Some(vec![selection]));
        current.file = Some("new.yaml".into());
        current.updated = Some(3);
        assert!(refresh_metadata(&mut current, &source, &download).is_err());
        assert_eq!(current.updated, Some(3));
        Ok(())
    }

    #[tokio::test]
    async fn rejected_revision_leaves_restart_manifest_and_original_bytes_intact() -> Result<()> {
        let directory = std::env::temp_dir().join(help::get_uid("policy-revision-test-"));
        fs::create_dir(&directory).await?;
        let manifest = directory.join("profiles.yaml");
        let original = IProfiles {
            current: Some("subscription".into()),
            items: Some(vec![PrfItem {
                uid: Some("subscription".into()),
                file: Some("working.yaml".into()),
                ..Default::default()
            }]),
        };
        fs::write(&manifest, serde_yaml_ng::to_string(&original)?).await?;
        fs::write(directory.join("working.yaml"), "working bytes").await?;
        let rejected = RevisionFile::write(&directory, "yaml", "unverified bytes").await?;
        let staged_path = rejected.path.clone();
        let load_working = async || -> Result<std::string::String> {
            let saved: IProfiles = serde_yaml_ng::from_str(&fs::read_to_string(&manifest).await?)?;
            let file = saved
                .get_item("subscription")?
                .file
                .as_deref()
                .context("missing file")?;
            Ok(fs::read_to_string(directory.join(file)).await?)
        };
        assert_eq!(load_working().await?, "working bytes");
        drop(rejected);
        assert_eq!(load_working().await?, "working bytes");
        assert!(!fs::try_exists(staged_path).await?);
        fs::remove_dir_all(directory).await?;
        Ok(())
    }
}
