//! Local worker: the same engines on this PC's own NVIDIA GPU, two ways.
//!
//! * Native (default): every engine runs in its own Python environment on
//!   Windows itself, all under one folder the user picks (any drive, external
//!   ones included). No WSL, no Docker.
//! * WSL2: `scripts/bootstrap.sh` installs Docker and the engine containers in
//!   an Ubuntu 24.04 distribution, which can be moved to the chosen drive.
//!
//! Either way the API listens on 127.0.0.1:8765 and the app connects directly,
//! without SSH.

use crate::worker::Connection;
use crate::{app_data_dir, harden_command, load_token, store_token, valid_repository, AppState, Target, WORKER_RELEASE};
use serde::{Deserialize, Serialize};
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
fn windows_script(linux_script_path: &str, systemd_script_path: &str, location: Option<&str>) -> String {
    // Moving is only attempted right after a fresh install, so an existing
    // distribution (and whatever else lives in it) is never relocated.
    let relocate = location
        .map(|folder| {
            let folder = folder.replace('\'', "''");
            format!(
                r#"  Write-Output "==> Moving $distro to {folder}"
  try {{ Invoke-Wsl --terminate $distro; New-Item -ItemType Directory -Force -Path '{folder}' | Out-Null; Invoke-Wsl --manage $distro --move '{folder}' }}
  catch {{ Write-Output "Note: could not move $distro ($_). It stays on the system drive; update WSL with 'wsl --update' to enable moving." }}
"#
            )
        })
        .unwrap_or_default();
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
{relocate}}}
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
    location: Option<String>,
) -> Result<(), String> {
    if !valid_repository(&repository) {
        return Err("Enter the GitHub repository URL first, such as https://github.com/owner/repo.".into());
    }
    let location = location
        .filter(|folder| !folder.trim().is_empty())
        .map(|folder| validate_root(&folder).map(|root| root.join("wsl").to_string_lossy().into_owned()))
        .transpose()?;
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
    fs::write(
        &windows_path,
        windows_script(&wsl_path(&linux_path)?, &wsl_path(&systemd_path)?, location.as_deref()),
    )
    .map_err(|error| error.to_string())?;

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

/// Connect to the local worker in whichever mode it was installed.
#[tauri::command(async)]
pub fn local_connect(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<Value, String> {
    let settings = read_settings(&app);
    if settings.mode != "wsl" {
        return native_connect(&state, &settings);
    }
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
    *state.active_rental.lock().unwrap() = None;
    Ok(summary)
}

// ------------------------------------------------------------------ native

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalSettings {
    /// "native" (default) or "wsl".
    pub mode: String,
    /// Install folder for native mode, and the drive WSL is moved to.
    pub root: Option<String>,
    /// Stop the native worker when the app quits, freeing the GPU.
    pub stop_on_exit: bool,
}

impl Default for LocalSettings {
    fn default() -> Self {
        Self { mode: "native".into(), root: None, stop_on_exit: true }
    }
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("local.json"))
}

pub(crate) fn read_settings(app: &tauri::AppHandle) -> LocalSettings {
    settings_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn local_settings_get(app: tauri::AppHandle) -> Result<LocalSettings, String> {
    Ok(read_settings(&app))
}

#[tauri::command(async)]
pub fn local_settings_set(app: tauri::AppHandle, settings: LocalSettings) -> Result<LocalSettings, String> {
    if settings.mode != "native" && settings.mode != "wsl" {
        return Err("Mode must be native or wsl.".into());
    }
    let mut settings = settings;
    if let Some(root) = settings.root.as_deref().filter(|root| !root.trim().is_empty()) {
        settings.root = Some(validate_root(root)?.to_string_lossy().into_owned());
    } else {
        settings.root = None;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    fs::write(settings_path(&app)?, text).map_err(|error| error.to_string())?;
    Ok(settings)
}

/// An install folder must be a plain absolute Windows path: the PowerShell
/// installer embeds it in single quotes, and system folders are off limits.
pub(crate) fn validate_root(raw: &str) -> Result<PathBuf, String> {
    let text = raw.trim().trim_end_matches(['\\', '/']);
    let bytes = text.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return Err("Choose a folder on a drive, such as D:\\CloudVoice.".into());
    }
    if text.len() > 100 {
        return Err("Choose a shorter folder path (100 characters at most); deep paths break some Python packages on Windows.".into());
    }
    if text.chars().any(|character| matches!(character, '\'' | '"' | '`' | '$' | '%' | ';' | '&' | '|' | '<' | '>' | '\n' | '\r' | '\t')) {
        return Err("The folder path contains a character the installer cannot use (' \" ` $ % ; & | < >).".into());
    }
    let mut path = PathBuf::from(text.replace('/', "\\"));
    if text.len() <= 2 {
        // A bare drive: give the install its own folder.
        path = PathBuf::from(format!("{}\\CloudVoice", &text[..2]));
    }
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let rest = lower.get(2..).unwrap_or("");
    if ["\\windows", "\\program files", "\\programdata", "\\$recycle.bin", "\\system volume information"]
        .iter()
        .any(|blocked| rest == *blocked || rest.starts_with(&format!("{blocked}\\")))
    {
        return Err("Choose a folder outside Windows system folders.".into());
    }
    Ok(path)
}

fn configured_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    read_settings(app)
        .root
        .map(PathBuf::from)
        .ok_or_else(|| "Choose an install folder first.".to_string())
}

fn native_python(root: &Path) -> PathBuf {
    root.join("envs").join("api").join("Scripts").join("python.exe")
}

fn native_installed(root: &Path) -> bool {
    root.join("runtime.json").is_file() && native_python(root).is_file() && root.join("bin").join("supervisor.py").is_file()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    letter: String,
    label: String,
    file_system: String,
    drive_type: String,
    bus_type: String,
    size_bytes: u64,
    free_bytes: u64,
}

const DRIVES_SCRIPT: &str = r#"$ErrorActionPreference = 'SilentlyContinue'
$volumes = Get-Volume | Where-Object { $_.DriveLetter -and $_.Size -gt 0 }
$out = foreach ($v in $volumes) {
  $bus = ''
  try { $bus = [string](Get-Partition -DriveLetter $v.DriveLetter -ErrorAction Stop | Get-Disk -ErrorAction Stop).BusType } catch {}
  [pscustomobject]@{
    letter = [string]$v.DriveLetter; label = [string]$v.FileSystemLabel; fileSystem = [string]$v.FileSystem
    driveType = [string]$v.DriveType; busType = $bus; sizeBytes = [uint64]$v.Size; freeBytes = [uint64]$v.SizeRemaining
  }
}
ConvertTo-Json -InputObject @($out) -Compress
"#;

/// Drives an install could go on, with free space and whether they are USB.
#[tauri::command(async)]
pub fn local_drives(app: tauri::AppHandle) -> Result<Vec<Drive>, String> {
    let script = app_data_dir(&app)?.join("local").join("drives.ps1");
    fs::create_dir_all(script.parent().unwrap()).map_err(|error| error.to_string())?;
    fs::write(&script, DRIVES_SCRIPT).map_err(|error| error.to_string())?;
    let mut command = Command::new("powershell");
    command.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(&script);
    harden_command(&mut command);
    let output = command.output().map_err(|error| format!("Could not list drives: {error}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut drives: Vec<Drive> = serde_json::from_str(text.trim()).map_err(|_| "Could not read the drive list.".to_string())?;
    drives.retain(|drive| matches!(drive.drive_type.as_str(), "Fixed" | "Removable"));
    drives.sort_by(|left, right| left.letter.cmp(&right.letter));
    Ok(drives)
}

/// `https://github.com/owner/name` → its source archive at one commit.
fn archive_url(repository: &str, release: &str) -> Result<String, String> {
    if !valid_repository(repository) {
        return Err("The worker repository must be a GitHub URL such as https://github.com/owner/repo.".into());
    }
    let path = repository.trim_start_matches("https://github.com/").trim_end_matches(".git");
    Ok(format!("https://codeload.github.com/{path}/zip/{release}"))
}

fn native_install_script(root: &Path, url: &str, release: &str) -> String {
    let root = root.to_string_lossy().replace('\'', "''");
    format!(
        r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = '{root}'
New-Item -ItemType Directory -Force -Path $root | Out-Null
$python = Join-Path $root 'envs\api\Scripts\python.exe'
$supervisor = Join-Path $root 'bin\supervisor.py'
if ((Test-Path $python) -and (Test-Path $supervisor)) {{
  Write-Output "==> Stopping the running worker so its files can be updated"
  & $python $supervisor --root $root --stop
}}
$src = Join-Path $root 'src'
$marker = Join-Path $src '.cloud-voice-release'
if (-not (Test-Path $marker) -or ((Get-Content $marker -Raw).Trim() -ne '{release}')) {{
  Write-Output "==> Downloading worker revision {short}"
  $zip = Join-Path $root 'worker-source.zip'
  for ($attempt = 1; $attempt -le 4; $attempt++) {{
    try {{ Invoke-WebRequest -UseBasicParsing -Uri '{url}' -OutFile $zip; break }}
    catch {{ if ($attempt -eq 4) {{ throw "Could not download the worker source: $_. Is this revision pushed to GitHub?" }}; Start-Sleep -Seconds (3 * $attempt) }}
  }}
  $stage = Join-Path $root ('src-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  Expand-Archive -Path $zip -DestinationPath $stage -Force
  $top = Get-ChildItem -Path $stage -Directory | Select-Object -First 1
  if (Test-Path $src) {{ Remove-Item -Recurse -Force $src }}
  Move-Item -Path $top.FullName -Destination $src
  Remove-Item -Recurse -Force $stage
  Remove-Item -Force $zip
  Set-Content -Path $marker -Value '{release}'
}}
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $src 'scripts\native-install.ps1') -Root $root
exit $LASTEXITCODE
"#,
        short = &release[..release.len().min(8)],
    )
}

/// Install (or update) the native worker into the chosen folder.
#[tauri::command(async)]
pub fn local_native_install_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    repository: String,
) -> Result<(), String> {
    let root = configured_root(&app)?;
    let url = archive_url(&repository, WORKER_RELEASE)?;
    let mut guard = state.local_install.lock().unwrap();
    if let Some(process) = guard.as_mut() {
        if matches!(process.child.try_wait(), Ok(None)) {
            return Err("An installer is already running.".into());
        }
    }
    fs::create_dir_all(&root).map_err(|error| format!("Could not create {}: {error}", root.display()))?;
    let directory = app_data_dir(&app)?.join("local");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let script_path = directory.join("install-native.ps1");
    fs::write(&script_path, native_install_script(&root, &url, WORKER_RELEASE)).map_err(|error| error.to_string())?;
    let log_path = directory.join("install.log");
    let log = File::create(&log_path).map_err(|error| error.to_string())?;
    let log_errors = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new("powershell");
    command
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_errors));
    harden_command(&mut command);
    let child = command
        .spawn()
        .map_err(|error| format!("Could not start the installer: {error}"))?;
    *guard = Some(InstallProcess { child, log_path });
    Ok(())
}

fn run_supervisor(root: &Path, extra: &[&str]) -> Result<std::process::Output, String> {
    let mut command = Command::new(native_python(root));
    command
        .arg(root.join("bin").join("supervisor.py"))
        .arg("--root")
        .arg(root)
        .args(extra)
        .stdin(Stdio::null());
    harden_command(&mut command);
    command.output().map_err(|error| format!("Could not run the worker supervisor: {error}"))
}

/// Start the native worker in the background; harmless when it already runs.
pub(crate) fn native_start(root: &Path) -> Result<(), String> {
    if !native_installed(root) {
        return Err("The local worker is not installed in this folder yet.".into());
    }
    if supervisor_state(root).is_some() {
        return Ok(());
    }
    fs::create_dir_all(root.join("logs")).map_err(|error| error.to_string())?;
    let output = File::options()
        .create(true)
        .append(true)
        .open(root.join("logs").join("supervisor.out"))
        .map_err(|error| error.to_string())?;
    let errors = output.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new(native_python(root));
    command
        .arg(root.join("bin").join("supervisor.py"))
        .arg("--root")
        .arg(root)
        .stdin(Stdio::null())
        .stdout(Stdio::from(output))
        .stderr(Stdio::from(errors));
    harden_command(&mut command);
    command.spawn().map_err(|error| format!("Could not start the local worker: {error}"))?;
    Ok(())
}

/// The supervisor's status file, if it is fresh (the supervisor rewrites it
/// every two seconds, so an old file means it is not running).
fn supervisor_state(root: &Path) -> Option<Value> {
    let path = root.join("supervisor.json");
    let modified = fs::metadata(&path).ok()?.modified().ok()?;
    if modified.elapsed().map(|age| age > Duration::from_secs(10)).unwrap_or(true) {
        return None;
    }
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    root: Option<String>,
    installed: bool,
    running: bool,
    engines: Value,
    cuda: Option<String>,
}

#[tauri::command(async)]
pub fn local_native_status(app: tauri::AppHandle) -> Result<NativeStatus, String> {
    let Some(root) = read_settings(&app).root.map(PathBuf::from) else {
        return Ok(NativeStatus { root: None, installed: false, running: false, engines: Value::Null, cuda: None });
    };
    let state = supervisor_state(&root);
    let cuda = fs::read_to_string(root.join("runtime.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|runtime| runtime.get("cuda").and_then(Value::as_str).map(str::to_owned));
    Ok(NativeStatus {
        installed: native_installed(&root),
        running: state.is_some(),
        engines: state.and_then(|state| state.get("engines").cloned()).unwrap_or(Value::Null),
        cuda,
        root: Some(root.to_string_lossy().into_owned()),
    })
}

#[tauri::command(async)]
pub fn local_native_start(app: tauri::AppHandle) -> Result<(), String> {
    native_start(&configured_root(&app)?)
}

#[tauri::command(async)]
pub fn local_native_stop(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let root = configured_root(&app)?;
    if matches!(*state.last_target.lock().unwrap(), Some(Target::Local)) {
        crate::drop_connection(&state);
    }
    let output = run_supervisor(&root, &["--stop"])?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Stop the native worker when the app exits, if the user wants that.
pub(crate) fn stop_on_exit(app: &tauri::AppHandle) {
    let settings = read_settings(app);
    if settings.mode == "native" && settings.stop_on_exit {
        if let Some(root) = settings.root.map(PathBuf::from) {
            if native_installed(&root) && supervisor_state(&root).is_some() {
                let _ = run_supervisor(&root, &["--stop"]);
            }
        }
    }
}

fn native_connect(state: &tauri::State<'_, AppState>, settings: &LocalSettings) -> Result<Value, String> {
    let root = settings
        .root
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| "Choose an install folder and install the local worker first.".to_string())?;
    native_start(&root)?;
    let env = fs::read_to_string(root.join("worker.env")).map_err(|_| "The local worker has no access token yet; install it again.".to_string())?;
    let token = env
        .lines()
        .find_map(|line| line.strip_prefix("CLOUD_VOICE_API_TOKEN="))
        .map(str::trim)
        .filter(|token| token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| "The local worker's access token is missing; install it again.".to_string())?
        .to_string();
    store_token(TOKEN_ACCOUNT, &token)?;
    if let Some(previous) = state.connection.lock().unwrap().take() {
        previous.shutdown();
    }
    // The API starts within seconds; allow for a cold Python start on a slow drive.
    let deadline = Instant::now() + Duration::from_secs(150);
    let connection = loop {
        match Connection::direct(token.clone()) {
            Ok(connection) => break connection,
            Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_secs(2)),
            Err(error) => {
                return Err(format!(
                    "The local worker did not answer on 127.0.0.1:{LOCAL_API_PORT}. Its logs are in {}. {error}",
                    root.join("logs").display()
                ))
            }
        }
    };
    let summary = connection.request("GET", "/v1/system", None, None)?;
    *state.last_target.lock().unwrap() = Some(Target::Local);
    *state.connection.lock().unwrap() = Some(Arc::new(connection));
    *state.local_keepalive.lock().unwrap() = None;
    *state.active_rental.lock().unwrap() = None;
    Ok(summary)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageItem {
    key: String,
    label: String,
    path: String,
    bytes: u64,
    /// Safe to delete: it is downloaded again when needed.
    clearable: bool,
}

fn folder_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| match entry.file_type() {
            // Do not follow links out of the install folder.
            Ok(kind) if kind.is_symlink() => 0,
            Ok(kind) if kind.is_dir() => folder_size(&entry.path()),
            _ => entry.metadata().map(|meta| meta.len()).unwrap_or(0),
        })
        .sum()
}

/// What the native install uses on disk, folder by folder.
#[tauri::command(async)]
pub fn local_storage(app: tauri::AppHandle) -> Result<Vec<StorageItem>, String> {
    let root = configured_root(&app)?;
    let item = |key: &str, label: &str, path: PathBuf, clearable: bool| StorageItem {
        key: key.into(),
        label: label.into(),
        bytes: folder_size(&path),
        path: path.to_string_lossy().into_owned(),
        clearable,
    };
    let engines = root.join("engines");
    Ok(vec![
        item("models-seed", "Seed-VC models", engines.join("seed").join("checkpoints"), false),
        item("models-realtime", "Realtime models", engines.join("realtime").join("checkpoints"), false),
        item("models-rvc", "RVC models and trained voices", engines.join("rvc").join("assets"), false),
        item("models-other", "Text to speech and shared caches", root.join("models"), false),
        item("envs", "Python environments", root.join("envs"), false),
        item("python", "Python interpreters", root.join("python"), false),
        item("data", "Your voices, jobs and outputs", root.join("data"), false),
        item("cache", "Download cache", root.join("cache"), true),
        item("logs", "Logs", root.join("logs"), true),
    ])
}

/// Delete something the installer can download again.
#[tauri::command(async)]
pub fn local_storage_clear(app: tauri::AppHandle, key: String) -> Result<(), String> {
    let root = configured_root(&app)?;
    let target = match key.as_str() {
        "cache" => root.join("cache"),
        "logs" => root.join("logs"),
        _ => return Err("Only the download cache and logs can be cleared here.".into()),
    };
    if key == "logs" && supervisor_state(&root).is_some() {
        return Err("Stop the local worker before clearing its logs.".into());
    }
    if target.is_dir() {
        fs::remove_dir_all(&target).map_err(|error| format!("Could not clear {}: {error}", target.display()))?;
    }
    fs::create_dir_all(&target).map_err(|error| error.to_string())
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
    fn install_folders_are_validated() {
        assert_eq!(validate_root("D:").unwrap(), PathBuf::from("D:\\CloudVoice"));
        assert_eq!(validate_root("E:\\AI\\Cloud Voice\\").unwrap(), PathBuf::from("E:\\AI\\Cloud Voice"));
        assert!(validate_root("relative\\path").is_err());
        assert!(validate_root("C:\\Windows\\System32").is_err());
        assert!(validate_root("C:\\Program Files\\x").is_err());
        assert!(validate_root("D:\\it's").is_err());
        assert!(validate_root("D:\\$env").is_err());
        assert!(validate_root("C:\\Windowsy").is_ok());
    }

    #[test]
    fn archive_url_comes_from_github() {
        assert_eq!(
            archive_url("https://github.com/owner/repo.git", "abc").unwrap(),
            "https://codeload.github.com/owner/repo/zip/abc"
        );
        assert!(archive_url("https://gitlab.com/owner/repo", "abc").is_err());
    }

    #[test]
    fn native_script_quotes_the_root() {
        let script = native_install_script(Path::new("D:\\Cloud Voice"), "https://codeload.github.com/o/r/zip/abc", "abc");
        assert!(script.contains("$root = 'D:\\Cloud Voice'"));
        assert!(script.contains("scripts\\native-install.ps1"));
    }

    #[test]
    fn linux_script_pins_the_release() {
        let script = linux_script("https://github.com/owner/repo");
        assert!(script.contains(WORKER_RELEASE));
        assert!(script.contains("bash scripts/bootstrap.sh"));
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    #[test]
    #[ignore = "needs PowerShell"]
    fn drive_listing_parses() {
        let script = std::env::temp_dir().join(format!("cv-drives-{}.ps1", std::process::id()));
        fs::write(&script, DRIVES_SCRIPT).unwrap();
        let output = Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .output()
            .unwrap();
        let _ = fs::remove_file(&script);
        let drives: Vec<Drive> = serde_json::from_slice(&output.stdout).expect("drive JSON");
        assert!(drives.iter().any(|drive| drive.letter == "C" && drive.size_bytes > 0), "{drives:?}");
    }

    /// Runs the real installer script against a commit that is on GitHub but
    /// predates the native runtime: the download and unpack must succeed, and
    /// the hand-over must then fail because that commit has no native installer.
    #[test]
    #[ignore = "needs internet access and PowerShell"]
    fn native_installer_downloads_and_unpacks() {
        let release = "3f65899";
        let root = std::env::temp_dir().join(format!("cv-native-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let script = root.with_extension("ps1");
        let url = archive_url("https://github.com/michaelinbox02-star/cloud-voice", release).unwrap();
        fs::write(&script, native_install_script(&root, &url, release)).unwrap();
        let output = Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr);
        let unpacked = root.join("src").join("scripts").join("bootstrap.sh").is_file();
        let marker = fs::read_to_string(root.join("src").join(".cloud-voice-release")).unwrap_or_default();
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_file(&script);
        assert!(unpacked, "{text}");
        assert_eq!(marker.trim(), release);
        assert!(!output.status.success(), "the old commit has no native installer: {text}");
    }
}
