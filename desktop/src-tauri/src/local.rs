//! Local worker: the same engines, run in WSL2 on this PC's own NVIDIA GPU.
//!
//! WSL2 passes the Windows NVIDIA driver through to Linux, so the existing
//! `scripts/bootstrap.sh` installs Docker, the NVIDIA container toolkit and the
//! engine containers inside an Ubuntu 24.04 distribution exactly as it does on
//! a rented server. WSL2 forwards Linux loopback ports to Windows, so the app
//! then reaches the API on 127.0.0.1 directly, without SSH.

use crate::worker::Connection;
use crate::{app_data_dir, harden_command, load_token, store_token, valid_repository, AppState, Target, WORKER_RELEASE};
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const DISTRO: &str = "Ubuntu-24.04";
pub const TOKEN_ACCOUNT: &str = "local@wsl";
const LOCAL_API_PORT: u16 = 8765;

pub struct InstallProcess {
    child: Child,
    log_path: PathBuf,
}

/// Holds the WSL VM open. WSL shuts an idle distribution down within about a
/// minute of the last Linux process a Windows client started, and the engine
/// containers go with it, so a connected app keeps one sleeping process alive.
pub struct KeepAlive(Child);

impl Drop for KeepAlive {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wsl() -> Command {
    let mut command = Command::new("wsl.exe");
    // Without this wsl.exe prints UTF-16, which reads as text full of NULs.
    command.env("WSL_UTF8", "1");
    harden_command(&mut command);
    command
}

fn capture(mut command: Command) -> Option<(bool, String)> {
    let output = command.output().ok()?;
    let mut text = String::from_utf8_lossy(&output.stdout).replace('\0', "");
    text.push_str(&String::from_utf8_lossy(&output.stderr).replace('\0', ""));
    Some((output.status.success(), text.trim().to_string()))
}

fn in_distro(script: &str) -> Option<(bool, String)> {
    let mut command = wsl();
    command.args(["-d", DISTRO, "-u", "root", "--", "bash", "-c", script]);
    capture(command)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalProbe {
    /// "RTX 4070, 572.83, 12282 MiB" from the Windows driver, if any.
    windows_gpu: Option<String>,
    wsl_installed: bool,
    distro_installed: bool,
    systemd: bool,
    docker: bool,
    docker_desktop: bool,
    gpu_in_wsl: bool,
    worker_installed: bool,
    worker_listening: bool,
    notes: Vec<String>,
}

#[tauri::command(async)]
pub fn local_probe() -> Result<LocalProbe, String> {
    let mut probe = LocalProbe::default();

    let mut smi = Command::new("nvidia-smi");
    smi.args(["--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"]);
    harden_command(&mut smi);
    match capture(smi) {
        Some((true, text)) if !text.is_empty() => probe.windows_gpu = text.lines().next().map(str::to_owned),
        _ => probe
            .notes
            .push("No NVIDIA GPU was detected. Local mode needs an NVIDIA GPU with a current Windows driver.".into()),
    }

    let mut status = wsl();
    status.arg("--status");
    probe.wsl_installed = matches!(capture(status), Some((true, _)));
    if !probe.wsl_installed {
        probe.notes.push(
            "WSL2 is not installed. Run `wsl --install --no-distribution` in an administrator PowerShell, then restart Windows."
                .into(),
        );
        return Ok(probe);
    }

    let mut list = wsl();
    list.args(["-l", "-q"]);
    probe.distro_installed = capture(list)
        .map(|(_, text)| text.lines().any(|line| line.trim() == DISTRO))
        .unwrap_or(false);
    if !probe.distro_installed {
        probe.notes.push(format!("{DISTRO} is not installed yet; the installer adds it."));
        return Ok(probe);
    }

    let checks = "echo systemd=$([ -d /run/systemd/system ] && echo 1 || echo 0); \
echo docker=$(command -v docker >/dev/null && echo 1 || echo 0); \
echo desktop=$(docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -qi 'docker desktop' && echo 1 || echo 0); \
echo gpu=$(/usr/lib/wsl/lib/nvidia-smi -L >/dev/null 2>&1 && echo 1 || echo 0); \
echo worker=$([ -f /root/cloud-voice/.env ] && echo 1 || echo 0)";
    if let Some((_, text)) = in_distro(checks) {
        let flag = |name: &str| text.lines().any(|line| line.trim() == format!("{name}=1"));
        probe.systemd = flag("systemd");
        probe.docker = flag("docker");
        probe.docker_desktop = flag("desktop");
        probe.gpu_in_wsl = flag("gpu");
        probe.worker_installed = flag("worker");
    }
    if probe.docker_desktop {
        probe.notes.push(
            "Docker Desktop's WSL integration is active in this distribution. Its host network is a separate VM, so realtime signalling would be unreachable. Turn off WSL integration for Ubuntu-24.04 in Docker Desktop settings before installing."
                .into(),
        );
    }
    if !probe.gpu_in_wsl {
        probe
            .notes
            .push("WSL cannot see the GPU yet. Update the NVIDIA Windows driver; no Linux driver should be installed inside WSL.".into());
    }
    probe.worker_listening = TcpStream::connect_timeout(
        &format!("127.0.0.1:{LOCAL_API_PORT}").parse().unwrap(),
        Duration::from_millis(400),
    )
    .is_ok();
    Ok(probe)
}

/// `C:\Users\Me\AppData\...` as WSL mounts it: `/mnt/c/Users/Me/AppData/...`.
fn wsl_path(path: &Path) -> Result<String, String> {
    let text = path.to_string_lossy().replace('\\', "/");
    let mut characters = text.chars();
    match (characters.next(), characters.next()) {
        (Some(drive), Some(':')) if drive.is_ascii_alphabetic() => {
            Ok(format!("/mnt/{}{}", drive.to_ascii_lowercase(), characters.as_str()))
        }
        _ => Err(format!("Cannot map {} into WSL.", path.display())),
    }
}

/// Linux half of the install, run as root inside the distribution.
fn linux_script(repository: &str) -> String {
    format!(
        r#"#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH="/usr/lib/wsl/lib:$PATH"
echo "==> Installing git and certificates"
apt-get update -qq
apt-get install -y -qq git curl ca-certificates openssl >/dev/null
if [ ! -d /root/cloud-voice/.git ]; then
  echo "==> Cloning {repository}"
  git clone --quiet '{repository}' /root/cloud-voice
fi
cd /root/cloud-voice
git fetch --quiet origin
git checkout --quiet --detach {WORKER_RELEASE}
echo "==> Worker revision $(git rev-parse --short HEAD)"
echo "==> Running the worker installer (first run downloads and builds several gigabytes)"
bash scripts/bootstrap.sh
echo "==> Local worker installed"
"#
    )
}

/// Windows half: add the distribution, turn on systemd (Docker needs it), then
/// hand over to the Linux script.
const SYSTEMD_SCRIPT: &str = r#"import configparser
path = "/etc/wsl.conf"
config = configparser.ConfigParser()
config.read(path)
if config.get("boot", "systemd", fallback="false").lower() != "true":
    if not config.has_section("boot"):
        config.add_section("boot")
    config.set("boot", "systemd", "true")
    with open(path, "w") as handle:
        config.write(handle)
    print("changed")
"#;

/// Arguments go to wsl.exe as plain paths: Windows PowerShell 5.1 mangles
/// quotes inside inline arguments, so no script text is passed on the command line.
fn windows_script(linux_script_path: &str, systemd_script_path: &str) -> String {
    format!(
        r#"$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'
$distro = '{DISTRO}'
function Invoke-Wsl {{ & wsl.exe @args; if ($LASTEXITCODE -ne 0) {{ throw "wsl.exe $args failed with exit code $LASTEXITCODE" }} }}
$installed = @(wsl.exe -l -q | ForEach-Object {{ $_.Trim() }}) -contains $distro
if (-not $installed) {{
  Write-Output "==> Installing $distro in WSL2"
  Invoke-Wsl --install -d $distro --no-launch
  try {{ Invoke-Wsl -d $distro -u root -- true }} catch {{
    throw "Ubuntu was added but has not finished its first-run setup. Open 'Ubuntu 24.04' from the Start menu once, create a user, close it, then run this installer again."
  }}
}}
Write-Output "==> Enabling systemd in $distro"
$changed = wsl.exe -d $distro -u root -- python3 '{systemd_script_path}'
if ($changed -match 'changed') {{
  Write-Output "==> Restarting $distro so systemd starts"
  Invoke-Wsl --terminate $distro
}}
Invoke-Wsl -d $distro -u root -- bash '{linux_script_path}'
"#
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStatus {
    running: bool,
    exit_code: Option<i32>,
    log: String,
}

/// Start the installer in the background. Its output goes to a log file the
/// interface tails, because a first install takes far longer than any request
/// should block.
#[tauri::command(async)]
pub fn local_install_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    repository: String,
) -> Result<(), String> {
    if !valid_repository(&repository) {
        return Err("Enter the GitHub repository URL first, such as https://github.com/owner/repo.".into());
    }
    let mut guard = state.local_install.lock().unwrap();
    if let Some(process) = guard.as_mut() {
        if matches!(process.child.try_wait(), Ok(None)) {
            return Err("The local installer is already running.".into());
        }
    }
    let directory = app_data_dir(&app)?.join("local");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let linux_path = directory.join("install-worker.sh");
    let windows_path = directory.join("install-worker.ps1");
    let systemd_path = directory.join("enable-systemd.py");
    fs::write(&systemd_path, SYSTEMD_SCRIPT).map_err(|error| error.to_string())?;
    let log_path = directory.join("install.log");
    fs::write(&linux_path, linux_script(&repository)).map_err(|error| error.to_string())?;
    fs::write(&windows_path, windows_script(&wsl_path(&linux_path)?, &wsl_path(&systemd_path)?)).map_err(|error| error.to_string())?;

    let log = File::create(&log_path).map_err(|error| error.to_string())?;
    let log_errors = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new("powershell");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&windows_path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_errors));
    harden_command(&mut command);
    let child = command
        .spawn()
        .map_err(|error| format!("Could not start the local installer: {error}"))?;
    *guard = Some(InstallProcess { child, log_path });
    Ok(())
}

fn tail(path: &Path, bytes: u64) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let length = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(length.saturating_sub(bytes)));
    let mut buffer = Vec::new();
    let _ = file.read_to_end(&mut buffer);
    String::from_utf8_lossy(&buffer).replace('\0', "")
}

#[tauri::command(async)]
pub fn local_install_status(state: tauri::State<'_, AppState>) -> Result<Option<InstallStatus>, String> {
    let mut guard = state.local_install.lock().unwrap();
    let Some(process) = guard.as_mut() else {
        return Ok(None);
    };
    let exit = process.child.try_wait().map_err(|error| error.to_string())?;
    Ok(Some(InstallStatus {
        running: exit.is_none(),
        exit_code: exit.and_then(|status| status.code()),
        log: tail(&process.log_path, 24 * 1024),
    }))
}

#[tauri::command(async)]
pub fn local_install_cancel(state: tauri::State<'_, AppState>) -> Result<(), String> {
    if let Some(process) = state.local_install.lock().unwrap().as_mut() {
        let _ = process.child.kill();
    }
    Ok(())
}

/// Wake the distribution, wait for the engine containers Docker restarts on
/// boot, and connect over loopback.
#[tauri::command(async)]
pub fn local_connect(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    let mut keep = wsl();
    keep.args(["-d", DISTRO, "-u", "root", "--", "sleep", "infinity"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let keepalive = KeepAlive(
        keep.spawn()
            .map_err(|error| format!("Could not start WSL: {error}"))?,
    );

    let token = match in_distro("sed -n 's/^CLOUD_VOICE_API_TOKEN=//p' /root/cloud-voice/.env") {
        Some((true, token)) if token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()) => {
            store_token(TOKEN_ACCOUNT, &token)?;
            token
        }
        _ => load_token(TOKEN_ACCOUNT)
            .map_err(|_| "The local worker is not installed yet. Run the installer first.".to_string())?,
    };

    if let Some(previous) = state.connection.lock().unwrap().take() {
        previous.shutdown();
    }

    // Containers take a little while to come back after WSL boots.
    let deadline = Instant::now() + Duration::from_secs(120);
    let connection = loop {
        match Connection::direct(token.clone()) {
            Ok(connection) => break connection,
            Err(error) if Instant::now() < deadline => {
                let _ = error;
                std::thread::sleep(Duration::from_secs(3));
            }
            Err(error) => {
                return Err(format!(
                    "The local worker did not answer on 127.0.0.1:{LOCAL_API_PORT}. {error}"
                ))
            }
        }
    };
    let summary = connection.request("GET", "/v1/system", None, None)?;
    *state.last_target.lock().unwrap() = Some(Target::Local);
    *state.connection.lock().unwrap() = Some(Arc::new(connection));
    *state.local_keepalive.lock().unwrap() = Some(keepalive);
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_windows_paths_into_wsl() {
        let path = Path::new(r"C:\Users\Some One\AppData\Roaming\x\install.sh");
        assert_eq!(wsl_path(path).unwrap(), "/mnt/c/Users/Some One/AppData/Roaming/x/install.sh");
        assert!(wsl_path(Path::new("relative/path")).is_err());
    }

    #[test]
    fn linux_script_pins_the_release() {
        let script = linux_script("https://github.com/owner/repo");
        assert!(script.contains(WORKER_RELEASE));
        assert!(script.contains("bash scripts/bootstrap.sh"));
    }
}
