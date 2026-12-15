use super::{ComponentAction, ComponentState, ExternalComponent, ExternalComponentId};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Plan {
    Package,
    Extension,
    CampusInstaller,
    CampusUninstaller,
    Capability,
    WindowsUpdate,
}

// Treat the renderer as untrusted. Re-evaluate the operation against a fresh
// inventory, and never infer that an unknown installation can be replaced.
pub(super) fn plan(
    inventory: &[ExternalComponent],
    id: ExternalComponentId,
    action: ComponentAction,
) -> Result<Plan, &'static str> {
    use ComponentAction::*;
    use ExternalComponentId::*;

    let row = inventory.iter().find(|row| row.id == id).ok_or("无法确认组件状态。")?;
    if row.standalone {
        return Err("独立版 OpenSSH 服务端由配对管理，请在虚拟内网页处理。");
    }
    let expected = if action == Install {
        ComponentState::Missing
    } else {
        ComponentState::Installed
    };
    if row.state != expected {
        return Err("组件状态已变化或无法确认，请刷新后重试。");
    }
    match (id, action) {
        (Tailscale, Install) => Err("请使用受校验的 Tailscale 安装流程。"),
        (Tailscale | Code, _) => Ok(Plan::Package),
        (Extension, _) => {
            if !inventory
                .iter()
                .any(|item| item.id == Code && item.state == ComponentState::Installed)
            {
                return Err("请先安装 VS Code，再管理 Remote - SSH 扩展。");
            }
            Ok(Plan::Extension)
        }
        (Campus, Uninstall) => Ok(Plan::CampusUninstaller),
        (Campus, _) => Ok(Plan::CampusInstaller),
        (SshClient | SshServer, Update) => Ok(Plan::WindowsUpdate),
        (SshServer, Uninstall) if row.running != Some(false) => Err("请先确认 OpenSSH 服务端已停止并且没有活动连接。"),
        (SshClient | SshServer, _) => Ok(Plan::Capability),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ComponentAction::*;
    use ComponentState::*;
    use ExternalComponentId::*;

    fn row(id: ExternalComponentId, state: ComponentState) -> ExternalComponent {
        ExternalComponent {
            id,
            state,
            running: None,
            version: None,
            standalone: false,
        }
    }

    #[test]
    fn reject_stale_and_incomplete_actions() {
        for id in [SshClient, SshServer, Code, Extension, Tailscale, Campus] {
            for action in [Install, Update, Uninstall] {
                for state in [Unknown, Partial] {
                    assert!(plan(&[row(id, state)], id, action).is_err());
                }
            }
            assert!(plan(&[row(id, Installed)], id, Install).is_err());
            assert!(plan(&[row(id, Missing)], id, Uninstall).is_err());
        }
        assert!(plan(&[row(Tailscale, Missing)], Tailscale, Install).is_err());
        assert!(serde_json::from_str::<ComponentAction>(r#""arbitrary""#).is_err());
    }

    #[test]
    fn restrict_installer_and_extension_targets() {
        assert_eq!(plan(&[row(Code, Missing)], Code, Install), Ok(Plan::Package));
        assert_eq!(plan(&[row(Tailscale, Installed)], Tailscale, Update), Ok(Plan::Package));
        assert_eq!(
            plan(&[row(Campus, Installed)], Campus, Uninstall),
            Ok(Plan::CampusUninstaller)
        );
        assert_eq!(
            plan(&[row(Campus, Missing)], Campus, Install),
            Ok(Plan::CampusInstaller)
        );
        assert!(plan(&[row(Extension, Missing)], Extension, Install).is_err());
        assert_eq!(
            plan(&[row(Code, Installed), row(Extension, Missing)], Extension, Install),
            Ok(Plan::Extension)
        );
    }

    #[test]
    fn never_remove_a_standalone_or_busy_service() {
        let mut server = row(SshServer, Installed);
        for running in [None, Some(true)] {
            server.running = running;
            assert!(plan(std::slice::from_ref(&server), SshServer, Uninstall).is_err());
        }
        server.running = Some(false);
        assert_eq!(
            plan(std::slice::from_ref(&server), SshServer, Uninstall),
            Ok(Plan::Capability)
        );
        assert_eq!(
            plan(std::slice::from_ref(&server), SshServer, Update),
            Ok(Plan::WindowsUpdate)
        );
        server.standalone = true;
        assert!(plan(&[server], SshServer, Uninstall).is_err());
    }
}
