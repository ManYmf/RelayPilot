use std::path::{Component, Path, PathBuf, Prefix};
use winreg::{
    RegKey,
    enums::{HKEY_CLASSES_ROOT, HKEY_LOCAL_MACHINE},
};

pub(super) fn local(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
}

fn machine_directory(key: &str, value: &str) -> Result<PathBuf, String> {
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(key)
        .and_then(|key| key.get_value::<String, _>(value))
        .ok()
        .map(PathBuf::from)
        .filter(|path| local(path))
        .ok_or_else(|| "Windows installation directory unavailable".into())
}

pub(crate) fn windows_dir() -> Result<PathBuf, String> {
    machine_directory(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "SystemRoot")
}

fn program_files() -> Result<PathBuf, String> {
    machine_directory(r"SOFTWARE\Microsoft\Windows\CurrentVersion", "ProgramFilesDir")
}

pub(crate) fn tailscale() -> Result<PathBuf, String> {
    Ok(program_files()?.join(r"Tailscale\tailscale.exe"))
}

pub(crate) fn tailscale_daemon() -> Result<PathBuf, String> {
    Ok(tailscale()?.with_file_name("tailscaled.exe"))
}

pub(crate) fn system_dir() -> Result<PathBuf, String> {
    Ok(windows_dir()?.join("System32"))
}

pub(crate) fn powershell() -> Result<PathBuf, String> {
    Ok(system_dir()?.join(r"WindowsPowerShell\v1.0\powershell.exe"))
}

pub(crate) fn ssh_dir() -> Result<PathBuf, String> {
    Ok(system_dir()?.join("OpenSSH"))
}

pub(crate) fn ssh() -> Result<PathBuf, String> {
    Ok(ssh_dir()?.join("ssh.exe"))
}

pub(crate) fn ssh_keygen() -> Result<PathBuf, String> {
    Ok(ssh_dir()?.join("ssh-keygen.exe"))
}

pub(super) fn standalone_dir() -> Result<PathBuf, String> {
    Ok(program_files()?.join("RelayPilotMeshOpenSSH-10.4.0.0p1"))
}

pub(crate) fn atrust() -> Option<PathBuf> {
    // Only the machine-installed tray executable is eligible for launch.
    ["ProgramFilesDir (x86)", "ProgramFilesDir"]
        .into_iter()
        .filter_map(|name| machine_directory(r"SOFTWARE\Microsoft\Windows\CurrentVersion", name).ok())
        .map(|root| root.join(r"Sangfor\aTrust\aTrustTray\aTrustTray.exe"))
        .find(|exe| exe.is_file())
}

pub(crate) fn vscode() -> Option<PathBuf> {
    let registered = RegKey::predef(HKEY_CLASSES_ROOT)
        .open_subkey(r"vscode\shell\open\command")
        .and_then(|key| key.get_value::<String, _>(""))
        .ok()
        .and_then(|s| s.strip_prefix('"')?.split_once('"').map(|(exe, _)| PathBuf::from(exe)));
    [
        registered,
        program_files().ok().map(|p| p.join(r"Microsoft VS Code\Code.exe")),
        dirs::data_local_dir().map(|p| p.join(r"Programs\Microsoft VS Code\Code.exe")),
    ]
    .into_iter()
    .flatten()
    .find(|path| {
        local(path)
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("Code.exe"))
            && path.is_file()
    })
}

pub(super) fn extensions() -> Option<PathBuf> {
    dirs::home_dir()
        .filter(|p| local(p))
        .map(|p| p.join(r".vscode\extensions"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installation_paths_require_local_absolute_drives() {
        assert!(local(Path::new(r"C:\Program Files\Microsoft VS Code\Code.exe")));
        for path in [
            r"Code.exe",
            r"C:Code.exe",
            r"\Programs\Code.exe",
            r"\\server\share\Code.exe",
            r"\\?\C:\Code.exe",
        ] {
            assert!(!local(Path::new(path)));
        }
    }

    #[test]
    fn inventory_tracks_the_pinned_standalone_ssh_directory() {
        let directory = standalone_dir().unwrap();
        let name = directory.file_name().unwrap().to_str().unwrap();
        assert!(include_str!("../mesh/managed.ps1").contains(&format!("'{name}'")));
    }
}
