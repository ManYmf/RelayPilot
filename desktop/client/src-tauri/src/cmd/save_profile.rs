use super::CmdResult;
use crate::{
    cmd::StringifyErr as _,
    cmd::validate::{ValidationNoticeTarget, handle_validation_notice},
    config::{
        Config,
        profiles::{ProfileFileChange, commit_profile_file},
    },
    core::{
        auto_backup::{AutoBackupManager, AutoBackupTrigger},
        validate::ValidationOutcome,
    },
};
use smartstring::alias::String;

/// 保存profiles的配置
#[tauri::command]
#[specta::specta]
pub async fn save_profile_file(
    index: std::string::String,
    file_data: Option<std::string::String>,
    expected_file_data: Option<std::string::String>,
    expected_profile_uid: Option<std::string::String>,
    expected_profile_file: Option<std::string::String>,
) -> CmdResult<ValidationOutcome> {
    let index: String = index.into();
    let file_data = file_data.map(String::from);
    let file_data = match file_data {
        Some(d) => d,
        None => return Ok(ValidationOutcome::Valid),
    };

    let backup_trigger = match index.as_str() {
        "Merge" => Some(AutoBackupTrigger::GlobalMerge),
        "Script" => Some(AutoBackupTrigger::GlobalScript),
        _ => None,
    };

    let outcome = commit_profile_file(
        &index,
        &file_data,
        ProfileFileChange::Edit {
            expected_data: expected_file_data.as_deref(),
            expected_profile: expected_profile_uid.as_deref(),
            expected_base_file: expected_profile_file.as_deref(),
        },
    )
    .await
    .stringify_err()?;
    if outcome.is_valid() {
        if let Some(trigger) = backup_trigger {
            AutoBackupManager::trigger_backup(trigger);
        }
    } else if expected_file_data.is_none() {
        // The import dialog reports its own sanitized validation failure. The raw core
        // message can include subscription URLs, provider credentials or config lines.
        let profiles = Config::profiles().await.data_arc();
        let (target, label) = match profiles.get_item(&index).ok().and_then(|item| item.itype.as_deref()) {
            Some("script") => (ValidationNoticeTarget::Script, "Script"),
            Some("merge") => (ValidationNoticeTarget::Merge, "Merge"),
            _ => (ValidationNoticeTarget::Runtime, "Profile"),
        };
        handle_validation_notice(&outcome, target, label);
    }
    Ok(outcome)
}
