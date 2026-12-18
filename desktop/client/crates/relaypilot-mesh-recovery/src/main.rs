#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() -> windows_service::Result<()> {
    recovery::dispatch()
}

#[cfg(windows)]
mod recovery {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use std::{
        ffi::OsString,
        io::{self, Write as _},
        os::windows::process::CommandExt as _,
        path::PathBuf,
        process::{Command, Stdio},
        sync::mpsc::{self, Receiver, RecvTimeoutError},
        time::{Duration, Instant},
    };
    use windows_service::{
        define_windows_service,
        service::{
            ServiceAccess, ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
            ServiceType,
        },
        service_control_handler::{self, ServiceControlHandlerResult},
        service_manager::{ServiceManager, ServiceManagerAccess},
    };
    use winreg::{RegKey, enums::HKEY_LOCAL_MACHINE};

    const NAME: &str = "RelayPilotMeshRecovery";
    const WORKER: &str = concat!(
        "$request = @{action='resume'}\n",
        include_str!("../../../src-tauri/src/mesh/standalone.ps1"),
        "\n",
        include_str!("../../../src-tauri/src/mesh/recovery.ps1"),
        "\n",
        include_str!("../../../src-tauri/src/mesh/managed.ps1")
    );

    define_windows_service!(entry, service_main);

    pub(super) fn dispatch() -> windows_service::Result<()> {
        windows_service::service_dispatcher::start(NAME, entry)
    }

    fn service_main(_args: Vec<OsString>) {
        let _ = run();
    }

    fn state(name: &str) -> Option<ServiceState> {
        ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
            .ok()?
            .open_service(name, ServiceAccess::QUERY_STATUS)
            .ok()?
            .query_status()
            .ok()
            .map(|status| status.current_state)
    }

    // The service accepts no jobs, file paths, scripts or keys from the desktop.
    // Feed the installed build's own fixed operation to the system interpreter.
    fn resume(stop: &Receiver<()>) -> io::Result<Option<bool>> {
        let root: String = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")?
            .get_value("SystemRoot")?;
        let system = PathBuf::from(root).join("System32");
        let mut child = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"))
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; $env:PSModulePath=$PSHOME+'\\Modules'; & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))"])
            .current_dir(&system)
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let start = Instant::now();
        let result = (|| {
            let mut input = child.stdin.take().ok_or_else(|| io::Error::other("No input stream"))?;
            std::thread::Builder::new().spawn(move || input.write_all(STANDARD.encode(WORKER).as_bytes()))?;
            loop {
                if let Some(code) = child.try_wait()? {
                    return Ok(Some(code.success()));
                }
                if start.elapsed() >= Duration::from_secs(60) {
                    return Ok(Some(false));
                }
                if !matches!(
                    stop.recv_timeout(Duration::from_millis(250)),
                    Err(RecvTimeoutError::Timeout)
                ) {
                    return Ok(None);
                }
            }
        })();
        if !matches!(result, Ok(Some(true))) {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }

    fn run() -> windows_service::Result<()> {
        let (tx, rx) = mpsc::channel();
        let handler = service_control_handler::register(NAME, move |control| match control {
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            ServiceControl::Shutdown | ServiceControl::Stop => {
                let _ = tx.send(());
                ServiceControlHandlerResult::NoError
            }
            _ => ServiceControlHandlerResult::NotImplemented,
        })?;
        let mut status = ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Running,
            controls_accepted: ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::ZERO,
            process_id: None,
        };
        handler.set_service_status(status.clone())?;
        let mut delay = 0;
        while matches!(
            rx.recv_timeout(Duration::from_secs(delay)),
            Err(RecvTimeoutError::Timeout)
        ) {
            if state("sshd") == Some(ServiceState::Stopped) && state("Tailscale") == Some(ServiceState::Running) {
                match resume(&rx) {
                    Ok(None) => break,
                    Ok(Some(true)) => {}
                    _ => {
                        delay = (delay * 2).clamp(5, 45);
                        continue;
                    }
                }
            }
            delay = 10;
        }
        status.current_state = ServiceState::Stopped;
        status.controls_accepted = ServiceControlAccept::empty();
        handler.set_service_status(status)
    }
}
