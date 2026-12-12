//! Cloud Voice Studio desktop backend.
//!
//! The desktop never runs ML code. It provisions a GPU worker over SSH, then
//! reaches the worker API through an SSH tunnel so the management port is
//! never exposed publicly and the worker credential never enters the webview.

mod local;
mod tray;
mod vast;
mod virtualmic;
mod worker;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use worker::{Connection, Tunnel};

/// Worker revision the installer checks out. Bump after every worker change.
pub(crate) const WORKER_RELEASE: &str = "dc9a916d4d2f4b86e4ac462de2a0ce341be3d8a7";

const KEYRING_SERVICE: &str = "cloud-voice-studio";

/// Where the connected worker lives, remembered so a dead tunnel can be reopened.
#[derive(Clone)]
pub(crate) enum Target {
    Ssh(ServerInput),
    /// A worker installed in WSL2 on this machine; reached on loopback.
    Local,
}

#[derive(Default)]
pub(crate) struct AppState {
    /// Set once at startup so a dead tunnel can be reopened without an app handle.
    data_dir: Mutex<Option<PathBuf>>,
    /// Remembered from the last successful connect, which is what auto-reconnect needs.
    last_target: Mutex<Option<Target>>,
    /// Shared so a long upload does not hold the lock: every other command
    /// clones the `Arc` and runs concurrently instead of queueing behind it.
    connection: Mutex<Option<Arc<Connection>>>,
    /// The running local (WSL2) installer, if any.
    local_install: Mutex<Option<local::InstallProcess>>,
    /// Keeps WSL running while the app is connected to the local worker.
    local_keepalive: Mutex<Option<local::KeepAlive>>,
    /// The SSH installation being followed, if any.
    deploy: Mutex<Option<DeployProcess>>,
    /// The Vast.ai rental the app is working with, watched by the cost guard.
    pub(crate) active_rental: Mutex<Option<u64>>,
    /// This app's rentals that were running at the last check; quitting with
    /// any of them still billing asks the user first.
    pub(crate) running_rentals: Mutex<Vec<u64>>,
    /// When the quit warning was last shown; a second close goes through.
    close_prompted: Mutex<Option<std::time::Instant>>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerInput {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub key_path: String,
    pub repository: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerResult {
    log: String,
    release: Option<String>,
}

fn valid_host(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

fn valid_username(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

pub(crate) fn valid_repository(value: &str) -> bool {
    let Some(path) = value.strip_prefix("https://github.com/") else {
        return false;
    };
    let parts: Vec<_> = path.trim_end_matches(".git").split('/').collect();
    parts.len() == 2
        && parts.iter().all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        })
}

fn validate(input: &ServerInput) -> Result<(), String> {
    if !valid_host(&input.host) || !valid_username(&input.username) || input.port == 0 {
        return Err("Enter a valid SSH host, port, and username.".into());
    }
    if !Path::new(&input.key_path).is_file() {
        return Err("The SSH private key file does not exist or is not readable.".into());
    }
    if !valid_repository(&input.repository) {
        return Err("Enter a GitHub repository URL such as https://github.com/owner/repo.".into());
    }
    Ok(())
}

/// Hide the console window for helper processes on Windows.
#[cfg(windows)]
pub(crate) fn harden_command(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub(crate) fn harden_command(_: &mut Command) {}

pub(crate) fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&data_dir).map_err(|error| error.to_string())?;
    Ok(data_dir)
}

pub(crate) fn ssh_command_for(input: &ServerInput, data_dir: &Path) -> Result<Command, String> {
    validate(input)?;
    let known_hosts = data_dir.join("known_hosts");
    let mut command = Command::new("ssh");
    command
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ConnectTimeout=12")
        .arg("-o")
        .arg("StrictHostKeyChecking=accept-new")
        .arg("-o")
        .arg(format!("UserKnownHostsFile={}", known_hosts.display()))
        .arg("-i")
        .arg(&input.key_path)
        .arg("-p")
        .arg(input.port.to_string());
    Ok(command)
}

fn ssh_run(app: &tauri::AppHandle, input: &ServerInput, remote_command: &str) -> Result<String, String> {
    let mut command = ssh_command_for(input, &app_data_dir(app)?)?;
    let output = command
        .arg(format!("{}@{}", input.username, input.host))
        .arg(remote_command)
        .output()
        .map_err(|error| format!("Could not start SSH: {error}"))?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        return Err(format!("SSH command failed: {}", message.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Credential-store account for one worker. Rented GPUs share a public IP
/// between many machines and tell them apart by port, so the host alone would
/// hand one rental's credential to the next.
pub(crate) fn token_account(input: &ServerInput) -> String {
    format!("{}@{}:{}", input.username, input.host, input.port)
}

pub(crate) fn store_token(account: &str, token: &str) -> Result<(), String> {
    keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|error| format!("Could not open the OS credential store: {error}"))?
        .set_password(token)
        .map_err(|error| format!("Could not save the worker credential: {error}"))
}

pub(crate) fn load_token(account: &str) -> Result<String, String> {
    keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|error| format!("Could not open the OS credential store: {error}"))?
        .get_password()
        .map_err(|_| "No worker credential is stored for this host. Install the worker first.".to_string())
}

#[tauri::command(async)]
fn probe_server(app: tauri::AppHandle, input: ServerInput) -> Result<ServerResult, String> {
    let command = "set -eu; . /etc/os-release; printf 'OS: %s %s\\n' \"$NAME\" \"$VERSION_ID\"; \
printf 'GPU: '; nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader; \
printf 'Docker: '; docker --version; \
printf 'NVIDIA container toolkit: '; nvidia-container-cli --version | head -1; \
sudo -n true; printf 'Sudo: available\\n'; df -h / | tail -1";
    Ok(ServerResult {
        log: ssh_run(&app, &input, command).map_err(explain_ssh_error)?,
        release: None,
    })
}

/// Follows the server-side install log until the installer writes its exit
/// code, then exits with it. Safe to run again after a dropped connection.
const FOLLOW_INSTALL: &str = "log=\"$HOME/cloud-voice-install.log\"; done_file=\"$HOME/cloud-voice-install.exit\"; pid_file=\"$HOME/cloud-voice-install.pid\"; \
if [ ! -f \"$log\" ]; then echo 'No installation has been started on this server.' >&2; exit 3; fi; \
tail -n +1 -F \"$log\" 2>/dev/null & follower=$!; \
while [ ! -f \"$done_file\" ]; do \
if ! kill -0 \"$(cat \"$pid_file\" 2>/dev/null || echo none)\" 2>/dev/null; then sleep 2; [ -f \"$done_file\" ] && break; \
kill $follower 2>/dev/null; echo 'The installer stopped without a result (was the server restarted?). Install again.' >&2; exit 4; fi; \
sleep 2; done; sleep 1; kill $follower 2>/dev/null; exit \"$(cat \"$done_file\")\"";

/// A running install, followed over ssh. The installer itself runs under
/// nohup on the server, so losing this process does not stop the build.
pub(crate) struct DeployProcess {
    child: std::process::Child,
    log_path: PathBuf,
    input: ServerInput,
    finished: Option<Result<(), String>>,
}

fn spawn_follow(app: &tauri::AppHandle, input: &ServerInput, remote: &str, append: bool) -> Result<(std::process::Child, PathBuf), String> {
    let data_dir = app_data_dir(app)?;
    let log_path = data_dir.join("deploy.log");
    let log = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&log_path)
        .map_err(|error| error.to_string())?;
    let errors = log.try_clone().map_err(|error| error.to_string())?;
    let mut command = ssh_command_for(input, &data_dir)?;
    command
        .arg("-o")
        .arg("ServerAliveInterval=20")
        .arg(format!("{}@{}", input.username, input.host))
        .arg(remote)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(log))
        .stderr(std::process::Stdio::from(errors));
    harden_command(&mut command);
    let child = command.spawn().map_err(|error| format!("Could not start SSH: {error}"))?;
    Ok((child, log_path))
}

/// The last log line that explains a failure: skips blank lines and the
/// banner some hosts print on every SSH login.
fn last_meaningful_line(log_path: &Path) -> Option<String> {
    let text = fs::read_to_string(log_path).ok()?;
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.starts_with("Welcome to vast.ai")
                && !line.starts_with("Have fun")
                && !line.contains("double check your ssh key")
        })
        .map(|line| line.chars().take(400).collect())
}

/// Server-side install: check out the pinned revision, start the installer
/// under nohup (once), then follow its log.
fn deploy_script(repository: &str, release: &str, runtime: &str) -> String {
    format!(
        "set -eu; if ! command -v git >/dev/null 2>&1; then echo 'Installing git...'; \
if [ \"$(id -u)\" -eq 0 ]; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ca-certificates curl >/dev/null; \
else sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ca-certificates curl >/dev/null; fi; fi; \
if [ ! -d \"$HOME/cloud-voice/.git\" ]; then git clone --quiet '{repository}' \"$HOME/cloud-voice\"; fi; \
cd \"$HOME/cloud-voice\"; git fetch --quiet origin; \
if ! git cat-file -e '{release}^{{commit}}' 2>/dev/null; then echo 'Worker revision {release} is not on {repository} yet. Push this version of Cloud Voice Studio to GitHub, then install again.' >&2; exit 12; fi; \
git checkout --quiet --force --detach {release}; \
if [ ! -f \"$HOME/cloud-voice-install.exit\" ] && kill -0 \"$(cat \"$HOME/cloud-voice-install.pid\" 2>/dev/null || echo none)\" 2>/dev/null; then echo 'An installation is already running on this server; following it.'; else \
rm -f \"$HOME/cloud-voice-install.exit\"; echo \"Worker revision $(git rev-parse --short HEAD)\" > \"$HOME/cloud-voice-install.log\"; \
nohup bash -c 'echo $$ > \"$HOME/cloud-voice-install.pid\"; cd \"$HOME/cloud-voice\" && CLOUD_VOICE_RUNTIME={runtime} bash scripts/bootstrap.sh; echo $? > \"$HOME/cloud-voice-install.exit\"' >> \"$HOME/cloud-voice-install.log\" 2>&1 < /dev/null & sleep 1; fi; \
{FOLLOW_INSTALL}",
        repository = repository,
        release = release,
        runtime = runtime,
    )
}

/// "docker" or "native" force a runtime; anything else lets bootstrap.sh
/// decide (native inside containers, Docker elsewhere).
fn runtime_choice(runtime: Option<&str>) -> &'static str {
    match runtime {
        Some("docker") => "docker",
        Some("native") => "native",
        _ => "auto",
    }
}

/// Start the worker installer on the server and follow its log.
#[tauri::command(async)]
fn deploy_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    input: ServerInput,
    runtime: Option<String>,
) -> Result<(), String> {
    validate(&input)?;
    let mut guard = state.deploy.lock().unwrap();
    if let Some(process) = guard.as_mut() {
        if matches!(process.child.try_wait(), Ok(None)) {
            return Err("An installation is already running.".into());
        }
    }
    let remote = deploy_script(&input.repository, WORKER_RELEASE, runtime_choice(runtime.as_deref()));
    let (child, log_path) = spawn_follow(&app, &input, &remote, false)?;
    *guard = Some(DeployProcess { child, log_path, input, finished: None });
    Ok(())
}

/// Follow an installation that is still running on the server, for example
/// after the app was closed or the network dropped.
#[tauri::command(async)]
fn deploy_reattach(app: tauri::AppHandle, state: tauri::State<'_, AppState>, input: ServerInput) -> Result<(), String> {
    validate(&input)?;
    let mut guard = state.deploy.lock().unwrap();
    if let Some(process) = guard.as_mut() {
        let _ = process.child.kill();
    }
    let (child, log_path) = spawn_follow(&app, &input, FOLLOW_INSTALL, false)?;
    *guard = Some(DeployProcess { child, log_path, input, finished: None });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeployStatus {
    running: bool,
    succeeded: Option<bool>,
    message: Option<String>,
    log: String,
    release: String,
}

#[tauri::command(async)]
fn deploy_status(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> Result<Option<DeployStatus>, String> {
    let mut guard = state.deploy.lock().unwrap();
    let Some(process) = guard.as_mut() else {
        return Ok(None);
    };
    let exit = process.child.try_wait().map_err(|error| error.to_string())?;
    if let (Some(status), None) = (exit, &process.finished) {
        process.finished = Some(match status.code() {
            Some(0) => {
                // Store the worker credential exactly once, when the install succeeds.
                ssh_run(&app, &process.input, "sed -n 's/^CLOUD_VOICE_API_TOKEN=//p' \"$HOME/cloud-voice/.env\"")
                    .and_then(|token| {
                        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                            return Err("Worker deployed, but its API credential could not be read.".to_string());
                        }
                        store_token(&token_account(&process.input), &token)
                    })
            }
            Some(255) => Err(
                "The SSH connection dropped. The installer keeps running on the server; press Reattach to follow it.".into(),
            ),
            Some(code) => Err(match last_meaningful_line(&process.log_path) {
                Some(line) => format!("The installer failed (exit code {code}): {line}"),
                None => format!("The installer failed with exit code {code}. Read the log for the cause."),
            }),
            None => Err("The SSH session was stopped. The installer keeps running on the server; press Reattach.".into()),
        });
    }
    let log = fs::read(&process.log_path)
        .map(|bytes| {
            let start = bytes.len().saturating_sub(48 * 1024);
            String::from_utf8_lossy(&bytes[start..]).into_owned()
        })
        .unwrap_or_default();
    Ok(Some(DeployStatus {
        running: exit.is_none(),
        succeeded: process.finished.as_ref().map(Result::is_ok),
        message: match &process.finished {
            Some(Err(message)) => Some(explain_ssh_error(message.clone())),
            _ => None,
        },
        log,
        release: WORKER_RELEASE.into(),
    }))
}

/// Is SSH actually answering? A rented machine can show "running" minutes
/// before its SSH daemon (or Vast's relay to it) accepts connections.
#[tauri::command(async)]
fn probe_ssh(app: tauri::AppHandle, input: ServerInput) -> Result<String, String> {
    ssh_run(
        &app,
        &input,
        "echo ready; uname -sm; (nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null | head -1) || true",
    )
    .map_err(explain_ssh_error)
}

/// What is on the server already: "missing" (never installed), "running" (the
/// API answers) or "stopped" (installed but not answering; restart attempted
/// for the native runtime).
#[tauri::command(async)]
fn worker_remote_state(app: tauri::AppHandle, input: ServerInput) -> Result<String, String> {
    let script = "if ! grep -q '^CLOUD_VOICE_API_TOKEN=.' \"$HOME/cloud-voice/.env\" 2>/dev/null; then echo missing; exit 0; fi; \
code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:8765/v1/health || true); \
if [ \"$code\" = 401 ] || [ \"$code\" = 200 ]; then echo running; exit 0; fi; \
if [ -x \"$HOME/cloud-voice-runtime/start.sh\" ]; then \"$HOME/cloud-voice-runtime/start.sh\"; \
for i in $(seq 1 30); do code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' http://127.0.0.1:8765/v1/health || true); \
if [ \"$code\" = 401 ] || [ \"$code\" = 200 ]; then echo running; exit 0; fi; sleep 2; done; fi; echo stopped";
    let output = ssh_run(&app, &input, script).map_err(explain_ssh_error)?;
    Ok(output.lines().last().unwrap_or("missing").trim().to_string())
}

#[tauri::command(async)]
fn connect_worker(app: tauri::AppHandle, state: tauri::State<'_, AppState>, input: ServerInput) -> Result<Value, String> {
    validate(&input)?;
    let account = token_account(&input);
    // A worker provisioned outside this app (or before the credential was
    // stored) still has to be reachable: fetch the token over the same SSH key
    // and remember it rather than making the user reinstall.
    let fetch_token = || -> Result<String, String> {
        let fetched = ssh_run(
            &app,
            &input,
            "sed -n 's/^CLOUD_VOICE_API_TOKEN=//p' \"$HOME/cloud-voice/.env\"",
        )
        .map_err(explain_ssh_error)?;
        if fetched.len() != 64 || !fetched.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(
                "No credential is stored for this worker, and it has no API token yet. Use Install on GPU first."
                    .into(),
            );
        }
        store_token(&account, &fetched)?;
        Ok(fetched)
    };
    let token = match load_token(&account) {
        Ok(token) => token,
        Err(_) => fetch_token()?,
    };

    // Drop any previous tunnel before opening a new one.
    if let Some(connection) = state.connection.lock().unwrap().take() {
        connection.shutdown();
    }

    let data_dir = app_data_dir(&app)?;
    let connection = match Connection::new(Tunnel::open(&input, &data_dir).map_err(explain_ssh_error)?, token) {
        Ok(connection) => connection,
        // A reinstall rotates the token, and a rented machine at a reused
        // address is a different worker: refresh the credential once.
        Err(error) if error.contains("HTTP 401") => {
            let token = fetch_token()?;
            Connection::new(Tunnel::open(&input, &data_dir).map_err(explain_ssh_error)?, token)?
        }
        Err(error) => return Err(error),
    };
    let summary = connection.request("GET", "/v1/system", None, None)?;
    // Builds before December 2026 stored the credential under the bare host,
    // which collides between rentals. Remove that entry now it is replaced.
    if let Ok(legacy) = keyring::Entry::new(KEYRING_SERVICE, &input.host) {
        let _ = legacy.delete_credential();
    }
    *state.last_target.lock().unwrap() = Some(Target::Ssh(input));
    *state.local_keepalive.lock().unwrap() = None;
    // The caller marks a rental active again after connecting to one.
    *state.active_rental.lock().unwrap() = None;
    *state.connection.lock().unwrap() = Some(Arc::new(connection));
    Ok(summary)
}

/// Rented machines recycle addresses, so the host key saved for an earlier
/// rental makes ssh refuse the new one. Say so in words the user can act on.
pub(crate) fn explain_ssh_error(error: String) -> String {
    if error.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") || error.contains("Host key verification failed") {
        format!(
            "This address now belongs to a different machine than the one this app saw before (common with rented GPUs). \
Use Forget host key on the Server page if you just rented or reinstalled it. {error}"
        )
    } else {
        error
    }
}

/// Remove the saved host key for one host and port from the app's own
/// known_hosts file. The user's ~/.ssh/known_hosts is never touched.
pub(crate) fn forget_host_key_in(data_dir: &Path, host: &str, port: u16) -> Result<(), String> {
    if !valid_host(host) || port == 0 {
        return Err("Enter a valid host and port first.".into());
    }
    let known_hosts = data_dir.join("known_hosts");
    if !known_hosts.is_file() {
        return Ok(());
    }
    let entry = if port == 22 { host.to_string() } else { format!("[{host}]:{port}") };
    let mut command = Command::new("ssh-keygen");
    command.arg("-R").arg(&entry).arg("-f").arg(&known_hosts);
    harden_command(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("Could not start ssh-keygen: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Could not forget the host key: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

#[tauri::command(async)]
fn forget_host_key(app: tauri::AppHandle, host: String, port: u16) -> Result<(), String> {
    forget_host_key_in(&app_data_dir(&app)?, &host, port)
}

#[tauri::command(async)]
fn disconnect_worker(state: tauri::State<'_, AppState>) -> Result<(), String> {
    // Forget the target too, or the next command would silently reconnect.
    drop_connection(&state);
    *state.active_rental.lock().unwrap() = None;
    Ok(())
}

/// Close the tunnel and forget the target, without reconnecting.
pub(crate) fn drop_connection(state: &AppState) {
    *state.last_target.lock().unwrap() = None;
    *state.local_keepalive.lock().unwrap() = None;
    if let Some(connection) = state.connection.lock().unwrap().take() {
        connection.shutdown();
    }
}

/// One GET on the current connection, never reconnecting: background checks
/// must not reopen a tunnel the user closed.
pub(crate) fn current_worker_request(state: &AppState, path: &str) -> Result<Value, String> {
    let connection = state
        .connection
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Not connected.".to_string())?;
    if !connection.is_alive() {
        return Err("The connection is down.".into());
    }
    connection.request("GET", path, None, None)
}

/// Quit, optionally stopping rentals that are still billing first.
#[tauri::command(async)]
fn app_exit(app: tauri::AppHandle, stop_rentals: bool) -> Result<(), String> {
    if stop_rentals {
        vast::stop_all_running(&app)?;
    }
    app.exit(0);
    Ok(())
}

/// Reopen the tunnel if the ssh process died. A dropped tunnel is the usual
/// cause of "unexpected disconnect", and recovering automatically means a
/// network blip does not require the user to reconnect by hand.
fn ensure_connection(state: &tauri::State<'_, AppState>) -> Result<(), String> {
    {
        let guard = state.connection.lock().unwrap();
        if let Some(connection) = guard.as_ref() {
            if connection.is_alive() {
                return Ok(());
            }
        }
    }

    // Read the inputs without holding the connection lock, so late commands
    // cannot deadlock against connect_worker.
    let target = state
        .last_target
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Not connected to a GPU worker. Open Server and connect first.".to_string())?;

    let connection = match target {
        Target::Ssh(input) => {
            let data_dir = state
                .data_dir
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| "The application data directory is unavailable.".to_string())?;
            let token = load_token(&token_account(&input))?;
            let tunnel = Tunnel::open(&input, &data_dir).map_err(explain_ssh_error)?;
            Connection::new(tunnel, token)?
        }
        Target::Local => Connection::direct(load_token(local::TOKEN_ACCOUNT)?)?,
    };
    *state.connection.lock().unwrap() = Some(Arc::new(connection));
    Ok(())
}

fn with_connection<T>(
    state: &tauri::State<'_, AppState>,
    action: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    ensure_connection(state)?;
    // Clone the handle and release the lock before the request runs, so one
    // slow upload or download never stalls job polling and other commands.
    let connection = state
        .connection
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Not connected to a GPU worker. Open Server and connect first.".to_string())?;
    action(&connection)
}

#[tauri::command(async)]
fn worker_system(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    with_connection(&state, |connection| connection.request("GET", "/v1/system", None, None))
}

#[tauri::command(async)]
fn list_voices(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    with_connection(&state, |connection| connection.request("GET", "/v1/voices", None, None))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceDraft {
    name: String,
    engine: String,
    description: Option<String>,
    language: Option<String>,
    settings: Option<String>,
    reference_path: Option<String>,
}

#[tauri::command(async)]
fn create_voice(state: tauri::State<'_, AppState>, draft: VoiceDraft) -> Result<Value, String> {
    let settings = draft.settings.unwrap_or_else(|| "{}".to_string());
    let mut fields: Vec<(String, String)> = vec![
        ("name".into(), draft.name),
        ("engine".into(), draft.engine),
        ("settings".into(), settings),
    ];
    if let Some(description) = draft.description {
        fields.push(("description".into(), description));
    }
    if let Some(language) = draft.language {
        fields.push(("language".into(), language));
    }
    let reference = draft.reference_path.map(PathBuf::from);
    with_connection(&state, |connection| {
        let files = reference
            .filter(|path| path.is_file())
            .map(|path| vec![("reference".to_string(), path)])
            .unwrap_or_default();
        connection.request_multipart("/v1/voices", fields, files, 600)
    })
}

#[tauri::command(async)]
fn delete_voice(state: tauri::State<'_, AppState>, voice_id: String) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.request("DELETE", &format!("/v1/voices/{voice_id}"), None, None)
    })
}

#[tauri::command(async)]
fn list_jobs(state: tauri::State<'_, AppState>, limit: Option<u32>) -> Result<Value, String> {
    let limit = limit.unwrap_or(25).clamp(1, 200);
    with_connection(&state, |connection| {
        connection.request("GET", &format!("/v1/jobs?limit={limit}"), None, None)
    })
}

#[tauri::command(async)]
fn get_job(state: tauri::State<'_, AppState>, job_id: String) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.request("GET", &format!("/v1/jobs/{job_id}"), None, None)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversionDraft {
    voice_id: String,
    engine: String,
    source_path: String,
    params: Option<String>,
}

#[tauri::command(async)]
fn start_conversion(state: tauri::State<'_, AppState>, draft: ConversionDraft) -> Result<Value, String> {
    let source = PathBuf::from(&draft.source_path);
    if !source.is_file() {
        return Err("Choose a source audio file that exists.".into());
    }
    let fields = vec![
        ("voice_id".to_string(), draft.voice_id),
        ("engine".to_string(), draft.engine),
        ("params".to_string(), draft.params.unwrap_or_else(|| "{}".to_string())),
    ];
    with_connection(&state, |connection| {
        connection.request_multipart(
            "/v1/conversions",
            fields,
            vec![("source".to_string(), source)],
            3600,
        )
    })
}

/// One download command for every worker artifact: job audio or reference clip.
#[tauri::command(async)]
fn worker_download(
    state: tauri::State<'_, AppState>,
    path: String,
    destination_path: String,
) -> Result<String, String> {
    if !path.starts_with("/v1/") {
        return Err("Downloads are limited to worker API paths.".into());
    }
    let destination = PathBuf::from(&destination_path);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    with_connection(&state, |connection| {
        connection.download(&path, &destination)
    })?;
    Ok(destination.to_string_lossy().into_owned())
}

/// Fetch an artifact into the app cache for in-app playback. `file_name` only
/// supplies a sanitised label; callers cannot write outside the cache folder.
#[tauri::command(async)]
fn worker_fetch_artifact(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    path: String,
    file_name: String,
) -> Result<String, String> {
    if !path.starts_with("/v1/") {
        return Err("Downloads are limited to worker API paths.".into());
    }
    let safe_name: String = file_name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_'))
        .collect();
    if safe_name.is_empty() || safe_name.starts_with('.') {
        return Err("Choose a plain file name for the downloaded artifact.".into());
    }
    let directory = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("artifacts");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let destination = directory.join(safe_name);
    with_connection(&state, |connection| connection.download(&path, &destination))?;
    Ok(destination.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RealtimeDraft {
    voice_id: String,
    preset: String,
    diffusion_steps: Option<i64>,
    inference_cfg_rate: Option<f64>,
}

/// Ask the control plane for a short-lived realtime ticket. The ticket is what
/// authorises the media session, so the worker credential never leaves Rust.
#[tauri::command(async)]
fn realtime_begin(state: tauri::State<'_, AppState>, draft: RealtimeDraft) -> Result<Value, String> {
    let mut payload = serde_json::json!({
        "voice_id": draft.voice_id,
        "preset": draft.preset,
    });
    if let Some(steps) = draft.diffusion_steps {
        payload["diffusion_steps"] = serde_json::json!(steps);
    }
    if let Some(rate) = draft.inference_cfg_rate {
        payload["inference_cfg_rate"] = serde_json::json!(rate);
    }
    with_connection(&state, |connection| {
        let mut ticket =
            connection.request("POST", "/v1/realtime/sessions", Some(payload), Some(60))?;
        // The webview needs the loopback port to open its tunnelled audio socket.
        if let Some(object) = ticket.as_object_mut() {
            object.insert(
                "signaling_port".into(),
                serde_json::json!(connection.signaling_port()),
            );
        }
        Ok(ticket)
    })
}

#[tauri::command(async)]
fn realtime_offer(
    state: tauri::State<'_, AppState>,
    session_id: String,
    token: String,
    sdp: String,
    kind: String,
) -> Result<Value, String> {
    let payload = serde_json::json!({
        "session_id": session_id,
        "token": token,
        "sdp": sdp,
        "type": kind,
    });
    // The engine loads its model on first use, which can take a minute.
    with_connection(&state, |connection| {
        connection.signaling_request("POST", "/v1/offer", Some(payload), Some(900))
    })
}

/// Load the realtime model and voice before the tunnelled stream opens.
#[tauri::command(async)]
fn realtime_warmup(state: tauri::State<'_, AppState>, session_id: String, token: String) -> Result<Value, String> {
    let payload = serde_json::json!({ "session_id": session_id, "token": token });
    with_connection(&state, |connection| {
        connection.signaling_request("POST", "/v1/warmup", Some(payload), Some(900))
    })
}

#[tauri::command(async)]
fn realtime_stats(state: tauri::State<'_, AppState>, session_id: String) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.signaling_request(
            "GET",
            &format!("/v1/sessions/{session_id}/stats"),
            None,
            Some(15),
        )
    })
}

#[tauri::command(async)]
fn realtime_end(
    state: tauri::State<'_, AppState>,
    session_id: String,
    voice_id: String,
) -> Result<(), String> {
    with_connection(&state, |connection| {
        let _ = connection.signaling_request(
            "POST",
            &format!("/v1/sessions/{session_id}/close"),
            None,
            Some(20),
        );
        let _ = connection.request(
            "DELETE",
            &format!("/v1/realtime/sessions/{session_id}"),
            None,
            Some(20),
        );
        let _ = voice_id;
        Ok(())
    })
}

#[tauri::command(async)]
fn realtime_health(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.signaling_request("GET", "/health", None, Some(15))
    })
}

/// Synthesis and training take a JSON body; only the dataset and model files
/// need multipart.
#[tauri::command(async)]
fn start_tts(state: tauri::State<'_, AppState>, draft: Value) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.request("POST", "/v1/tts", Some(draft), Some(300))
    })
}

/// Register a model that already sits on the worker, such as one it just
/// trained, so the file is not uploaded back over the network.
#[tauri::command(async)]
fn register_worker_voice(state: tauri::State<'_, AppState>, draft: Value) -> Result<Value, String> {
    with_connection(&state, |connection| {
        connection.request("POST", "/v1/rvc/voices/from-worker", Some(draft), Some(600))
    })
}

#[tauri::command(async)]
fn start_training(
    state: tauri::State<'_, AppState>,
    draft: Value,
    dataset_path: String,
) -> Result<Value, String> {
    let dataset = PathBuf::from(&dataset_path);
    if !dataset.is_file() {
        return Err("Choose a .zip archive of training audio.".into());
    }
    let fields: Vec<(String, String)> = draft
        .as_object()
        .ok_or_else(|| "Training settings were malformed.".to_string())?
        .iter()
        .map(|(key, value)| {
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            (key.clone(), text)
        })
        .collect();
    with_connection(&state, |connection| {
        connection.request_multipart(
            "/v1/training",
            fields,
            vec![("dataset".to_string(), dataset)],
            3600,
        )
    })
}

#[tauri::command(async)]
fn create_rvc_voice(
    state: tauri::State<'_, AppState>,
    draft: Value,
    model_path: String,
    index_path: Option<String>,
) -> Result<Value, String> {
    let model = PathBuf::from(&model_path);
    if !model.is_file() {
        return Err("Choose an RVC .pth model file.".into());
    }
    let object = draft
        .as_object()
        .ok_or_else(|| "Voice details were malformed.".to_string())?;
    let fields: Vec<(String, String)> = object
        .iter()
        .map(|(key, value)| {
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            (key.clone(), text)
        })
        .collect();

    let mut files = vec![("model".to_string(), model)];
    if let Some(path) = index_path.map(PathBuf::from).filter(|path| path.is_file()) {
        files.push(("index".to_string(), path));
    }
    with_connection(&state, |connection| {
        connection.request_multipart("/v1/rvc/voices", fields, files, 3600)
    })
}

#[tauri::command(async)]
fn download_backup(state: tauri::State<'_, AppState>, destination_path: String) -> Result<String, String> {
    let destination = PathBuf::from(&destination_path);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    with_connection(&state, |connection| connection.download("/v1/backup", &destination))?;
    Ok(destination.to_string_lossy().into_owned())
}

/// Back up the connected worker into the app's own folder, so destroying a
/// rental never loses the voice library. Returns the archive path.
#[tauri::command(async)]
fn auto_backup(app: tauri::AppHandle, state: tauri::State<'_, AppState>, tag: String) -> Result<String, String> {
    let safe: String = tag
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
        .take(40)
        .collect();
    let directory = app_data_dir(&app)?.join("backups");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    let destination = directory.join(format!("{stamp}-{}.tar.gz", if safe.is_empty() { "worker" } else { &safe }));
    let partial = destination.with_extension("part");
    with_connection(&state, |connection| connection.download("/v1/backup", &partial))?;
    fs::rename(&partial, &destination).map_err(|error| error.to_string())?;
    // Keep the ten newest; voice libraries can be large.
    let mut archives: Vec<PathBuf> = fs::read_dir(&directory)
        .map_err(|error| error.to_string())?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.to_string_lossy().ends_with(".tar.gz"))
        .collect();
    archives.sort();
    while archives.len() > 10 {
        let _ = fs::remove_file(archives.remove(0));
    }
    Ok(destination.to_string_lossy().into_owned())
}

/// The newest automatic backup, if any.
#[tauri::command(async)]
fn latest_auto_backup(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let directory = app_data_dir(&app)?.join("backups");
    let Ok(entries) = fs::read_dir(&directory) else {
        return Ok(None);
    };
    let mut archives: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.to_string_lossy().ends_with(".tar.gz"))
        .collect();
    archives.sort();
    Ok(archives.pop().map(|path| path.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
fn restore_backup(state: tauri::State<'_, AppState>, archive_path: String) -> Result<Value, String> {
    let archive = PathBuf::from(&archive_path);
    if !archive.is_file() {
        return Err("Choose a backup archive to restore.".into());
    }
    with_connection(&state, |connection| {
        connection.request_multipart(
            "/v1/restore",
            Vec::new(),
            vec![("archive".to_string(), archive)],
            3600,
        )
    })
}

#[tauri::command(async)]
fn virtual_microphone_status() -> Result<virtualmic::MicrophoneStatus, String> {
    virtualmic::status()
}

/// Rename the virtual cable's capture endpoint so app pickers show a clear name.
///
/// The write needs administrator rights, so it runs in an elevated PowerShell
/// window: the user sees exactly one UAC prompt, and nothing is written until
/// they approve it. The previous name is saved so the rename can be undone.
#[tauri::command(async)]
fn brand_virtual_microphone(
    app: tauri::AppHandle,
    name: Option<String>,
) -> Result<virtualmic::MicrophoneStatus, String> {
    let target = name.unwrap_or_else(|| virtualmic::BRANDED_NAME.to_string());
    let status = virtualmic::status()?;
    let endpoint = status
        .endpoint
        .clone()
        .ok_or_else(|| "No virtual audio cable was found to rename.".to_string())?;

    let data_dir = app_data_dir(&app)?;
    let backup_file = virtualmic::backup_path(&data_dir);
    if !backup_file.is_file() {
        // Remember what to restore before changing anything.
        let backup = virtualmic::Backup {
            endpoint: endpoint.clone(),
            original_name: status.current_name.clone().unwrap_or_default(),
        };
        fs::write(
            &backup_file,
            serde_json::to_string_pretty(&backup).map_err(|error| error.to_string())?,
        )
        .map_err(|error| format!("Could not record the previous microphone name: {error}"))?;
    }

    run_elevated(
        &data_dir,
        &virtualmic::branding_script(&endpoint, &target),
    )?;

    let updated = virtualmic::status()?;
    if updated.current_name.as_deref() != Some(target.as_str()) {
        return Err(format!(
            "Windows still reports this microphone as '{}'. The change may need the app restarted, or administrator approval was declined.",
            updated.current_name.unwrap_or_default()
        ));
    }
    Ok(updated)
}

#[tauri::command(async)]
fn restore_virtual_microphone(app: tauri::AppHandle) -> Result<virtualmic::MicrophoneStatus, String> {
    let data_dir = app_data_dir(&app)?;
    let backup_file = virtualmic::backup_path(&data_dir);
    let raw = fs::read_to_string(&backup_file)
        .map_err(|_| "There is no saved microphone name to restore.".to_string())?;
    let backup: virtualmic::Backup =
        serde_json::from_str(&raw).map_err(|error| format!("Saved name is unreadable: {error}"))?;

    run_elevated(
        &data_dir,
        &virtualmic::branding_script(&backup.endpoint, &backup.original_name),
    )?;
    let _ = fs::remove_file(&backup_file);
    virtualmic::status()
}

/// Run a PowerShell script with administrator rights and capture its output.
fn run_elevated(data_dir: &Path, script: &str) -> Result<String, String> {
    let script_path = data_dir.join("virtual-microphone.ps1");
    let log_path = data_dir.join("virtual-microphone.log");
    fs::write(&script_path, script).map_err(|error| error.to_string())?;
    let _ = fs::remove_file(&log_path);

    let outer = format!(
        "Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden \
-RedirectStandardOutput '{log}' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{script}'",
        log = log_path.display(),
        script = script_path.display()
    );
    let mut command = Command::new("powershell");
    command.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &outer]);
    harden_command(&mut command);

    let output = command
        .output()
        .map_err(|error| format!("Could not start the elevated helper: {error}"))?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Administrator approval was declined or the change failed: {}",
            message.trim()
        ));
    }
    Ok(fs::read_to_string(&log_path).unwrap_or_default())
}

#[tauri::command(async)]
fn reveal_path(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("That file is no longer on disk.".into());
    }
    #[cfg(windows)]
    {
        let mut command = Command::new("explorer");
        command.arg(format!("/select,{path}"));
        let _ = command.spawn();
    }
    Ok(())
}

/// Copy a user-selected file into the app cache so the UI can render a
/// waveform and play it back through the asset protocol. The original path is
/// what gets uploaded, so large media is never duplicated on the worker.
#[tauri::command(async)]
fn stage_preview(app: tauri::AppHandle, source_path: String) -> Result<String, String> {
    let source = PathBuf::from(&source_path);
    if !source.is_file() {
        return Err("That file no longer exists.".into());
    }
    let directory = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("preview");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let name = source
        .file_name()
        .ok_or_else(|| "That path has no file name.".to_string())?;
    // Two files called take1.wav in different folders must not overwrite each other.
    let digest = {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        source.hash(&mut hasher);
        hasher.finish()
    };
    let destination = directory.join(format!("{:08x}-{}", digest as u32, name.to_string_lossy()));
    fs::copy(&source, &destination).map_err(|error| error.to_string())?;
    Ok(destination.to_string_lossy().into_owned())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            let directory = app.path().app_data_dir()?;
            fs::create_dir_all(&directory)?;
            worker::remove_stale_logs(&directory);
            let state = app.state::<AppState>();
            *state.data_dir.lock().unwrap() = Some(directory);
            vast::start_guard(app.handle().clone());
            if let Err(error) = tray::create(app.handle()) {
                // A missing tray is cosmetic; never block startup on it.
                eprintln!("tray icon unavailable: {error}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window while a rental bills would quietly cost money:
            // ask once. A second close within 20 seconds always goes through,
            // so a broken page can never trap the user.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                let billing = !state.running_rentals.lock().unwrap().is_empty();
                let mut prompted = state.close_prompted.lock().unwrap();
                let recently = prompted.is_some_and(|at| at.elapsed() < std::time::Duration::from_secs(20));
                if billing && !recently {
                    *prompted = Some(std::time::Instant::now());
                    api.prevent_close();
                    let _ = window.emit("confirm-close", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            probe_server,
            deploy_start,
            deploy_reattach,
            deploy_status,
            connect_worker,
            disconnect_worker,
            worker_system,
            list_voices,
            create_voice,
            delete_voice,
            list_jobs,
            get_job,
            start_conversion,
            worker_download,
            worker_fetch_artifact,
            reveal_path,
            stage_preview,
            realtime_begin,
            realtime_offer,
            realtime_warmup,
            realtime_stats,
            realtime_end,
            realtime_health,
            start_tts,
            register_worker_voice,
            start_training,
            create_rvc_voice,
            download_backup,
            restore_backup,
            virtual_microphone_status,
            brand_virtual_microphone,
            restore_virtual_microphone,
            forget_host_key,
            probe_ssh,
            worker_remote_state,
            auto_backup,
            latest_auto_backup,
            app_exit,
            vast::vast_link_key,
            vast::vast_unlink_key,
            vast::vast_account,
            vast::vast_search_offers,
            vast::vast_rent,
            vast::vast_instances,
            vast::vast_instance_action,
            vast::vast_instance_logs,
            vast::vast_attach_key,
            vast::vast_guard_get,
            vast::vast_guard_set,
            vast::vast_set_active,
            local::local_probe,
            local::local_install_start,
            local::local_install_status,
            local::local_install_cancel,
            local::local_connect,
            local::local_settings_get,
            local::local_settings_set,
            local::local_drives,
            local::local_native_install_start,
            local::local_native_status,
            local::local_native_start,
            local::local_native_stop,
            local::local_storage,
            local::local_storage_clear,
            tray::tray_update,
        ])
        .build(tauri::generate_context!())
        .expect("Cloud Voice Studio failed to start")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Free the GPU: a local worker the user did not ask to keep
                // running stops with the app.
                local::stop_on_exit(app);
            }
        });
}

#[cfg(test)]
mod deploy_tests {
    use super::*;

    /// Runs the real install and follow scripts in Bash against a fake
    /// repository whose installer prints, sleeps and exits with a chosen code.
    fn run(exit_code: u8) -> (i32, String) {
        run_with(exit_code, true)
    }

    fn run_with(exit_code: u8, release_published: bool) -> (i32, String) {
        let home = std::env::temp_dir().join(format!("cv-deploy-{}-{exit_code}-{release_published}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let repo = home.join("cloud-voice");
        fs::create_dir_all(repo.join("scripts")).unwrap();
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(
            repo.join("scripts/bootstrap.sh"),
            format!("echo building; sleep 3; echo built; exit {exit_code}\n"),
        )
        .unwrap();
        // git is stubbed: the clone exists and fetch/checkout succeed.
        let script = deploy_script("https://github.com/owner/repo", "abc123", "auto");
        let cat_file = if release_published { 0 } else { 1 };
        let wrapped = format!(
            "git() {{ case \"$1\" in rev-parse) echo abc123;; cat-file) return {cat_file};; *) return 0;; esac; }}; export -f git; {script}"
        );
        let output = Command::new("bash")
            .arg("-c")
            .arg(&wrapped)
            .env("HOME", &home)
            .output()
            .expect("bash should be available");
        let text = String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr);
        let _ = fs::remove_dir_all(&home);
        (output.status.code().unwrap_or(-1), text)
    }

    #[test]
    #[ignore = "needs bash (Git Bash on Windows)"]
    fn install_succeeds_and_streams_the_log() {
        let (code, text) = run(0);
        assert_eq!(code, 0, "{text}");
        assert!(text.contains("building") && text.contains("built"), "{text}");
    }

    #[test]
    #[ignore = "needs bash (Git Bash on Windows)"]
    fn installer_failure_is_reported() {
        let (code, text) = run(7);
        assert_eq!(code, 7, "{text}");
    }

    #[test]
    #[ignore = "needs bash (Git Bash on Windows)"]
    fn unpublished_release_says_to_push() {
        let (code, text) = run_with(0, false);
        assert_eq!(code, 12, "{text}");
        assert!(text.contains("is not on https://github.com/owner/repo yet"), "{text}");
    }
}
