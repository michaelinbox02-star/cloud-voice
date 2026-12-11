//! Vast.ai GPU rental.
//!
//! The API key lives in Windows Credential Manager and every call happens in
//! Rust, so the key never enters the webview.
//!
//! Two rental kinds:
//! * Container (default): any GPU, boots in minutes. Docker cannot run inside
//!   a container, so the worker installs its native runtime there.
//! * VM: slower to boot and consumer GPUs only, but runs the Docker engines.
//!
//! A guard thread watches the rental the app is using: it stops the machine
//! after a chosen idle time or once its spend passes a budget.

use crate::{app_data_dir, harden_command, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const API_V0: &str = "https://console.vast.ai/api/v0";
const API_V1: &str = "https://console.vast.ai/api/v1";
const KEY_SERVICE: &str = "cloud-voice-studio-provider";
const KEY_ACCOUNT: &str = "vast.ai";
/// Every instance this app rents carries this label so the list can tell them apart.
pub const LABEL: &str = "cloud-voice-studio";
/// Vast's Ubuntu VM image. Docker and systemd work inside it.
const VM_IMAGE: &str = "docker.io/vastai/kvm:ubuntu_terminal";
/// Vast's own base image: usually cached on hosts, ships git, curl and SSH.
/// The worker brings its own CUDA-enabled PyTorch, so only the host driver
/// matters, and CUDA 12.4 drivers are near universal on the marketplace.
const CONTAINER_IMAGE: &str = "vastai/base-image:cuda-12.4.1-auto";
/// Brings the worker back after the instance restarts (containers have no
/// service manager). Harmless before the worker is installed.
const CONTAINER_ONSTART: &str =
    "bash -c 'if [ -x /root/cloud-voice-runtime/start.sh ]; then /root/cloud-voice-runtime/start.sh; fi'";
/// Vast's CLI sends this for `--ssh --direct`: a direct port with the proxy as
/// fallback. ("ssh_direct" is not a value Vast recognises.)
const RUNTYPE: &str = "ssh_direc ssh_proxy";
/// Engines, model weights and a voice library comfortably fit here.
const MIN_DISK_GB: u32 = 80;

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|error| error.to_string())
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, KEY_ACCOUNT)
        .map_err(|error| format!("Could not open the OS credential store: {error}"))
}

/// reqwest's top-level message ("error sending request") hides the cause;
/// walk the source chain so DNS, TLS and proxy failures say what they are.
fn describe(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

fn api_key() -> Result<String, String> {
    entry()?
        .get_password()
        .map_err(|_| "No Vast.ai API key is linked. Add one on the Rent GPU page.".to_string())
}

fn valid_key(key: &str) -> bool {
    (20..=256).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// One API call with the backoff Vast asks for: it answers 429 without a
/// Retry-After header, so the client has to space retries itself.
fn call(key: &str, method: reqwest::Method, url: &str, body: Option<&Value>) -> Result<Value, String> {
    let client = client()?;
    let mut delay = Duration::from_millis(1200);
    for attempt in 0..4 {
        let mut request = client.request(method.clone(), url).bearer_auth(key);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().map_err(|error| format!("Could not reach Vast.ai: {}", describe(&error)))?;
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS && attempt < 3 {
            std::thread::sleep(delay);
            delay *= 2;
            continue;
        }
        let text = response.text().unwrap_or_default();
        let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if status == reqwest::StatusCode::UNAUTHORIZED || text.contains("Invalid user key") {
            return Err("Vast.ai rejected the API key. Create a new one at cloud.vast.ai/manage-keys and link it again.".into());
        }
        if !status.is_success() || value.get("success") == Some(&Value::Bool(false)) {
            let detail = ["msg", "message", "error"]
                .iter()
                .find_map(|field| value.get(*field).and_then(Value::as_str))
                .map(str::to_owned)
                .unwrap_or_else(|| text.chars().take(300).collect());
            return Err(format!("Vast.ai: {detail} (HTTP {status})"));
        }
        return Ok(value);
    }
    Err("Vast.ai is rate limiting requests. Wait a few seconds and try again.".into())
}

fn number(value: &Value, field: &str) -> Option<f64> {
    value.get(field).and_then(Value::as_f64)
}

fn text(value: &Value, field: &str) -> Option<String> {
    value.get(field).and_then(Value::as_str).map(str::to_owned)
}

#[derive(Serialize)]
pub struct Account {
    linked: bool,
    /// Prepaid credit available to spend, in USD.
    credit: Option<f64>,
    balance: Option<f64>,
}

fn account_for(key: &str) -> Result<Account, String> {
    let user = call(key, reqwest::Method::GET, &format!("{API_V0}/users/current/"), None)?;
    Ok(Account {
        linked: true,
        credit: number(&user, "credit"),
        balance: number(&user, "balance"),
    })
}

/// Check the key against Vast before saving it, so a typo fails here and not
/// halfway through a rental.
#[tauri::command(async)]
pub fn vast_link_key(key: String) -> Result<Account, String> {
    let key = key.trim().to_string();
    if !valid_key(&key) {
        return Err("That does not look like a Vast.ai API key.".into());
    }
    let account = account_for(&key)?;
    entry()?
        .set_password(&key)
        .map_err(|error| format!("Could not save the API key: {error}"))?;
    Ok(account)
}

#[tauri::command(async)]
pub fn vast_unlink_key() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!("Could not remove the API key: {error}")),
    }
}

#[tauri::command(async)]
pub fn vast_account() -> Result<Account, String> {
    match api_key() {
        Ok(key) => account_for(&key),
        Err(_) => Ok(Account {
            linked: false,
            credit: None,
            balance: None,
        }),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OfferFilters {
    gpu_name: Option<String>,
    min_gpu_ram_gb: Option<f64>,
    max_price_per_hour: Option<f64>,
    min_reliability: Option<f64>,
    min_download_mbps: Option<f64>,
    min_disk_gb: Option<f64>,
    limit: Option<u32>,
    /// "container" (default) or "vm".
    mode: Option<String>,
}

fn is_vm(mode: Option<&str>) -> bool {
    mode == Some("vm")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    id: u64,
    gpu_name: String,
    num_gpus: u32,
    gpu_ram_gb: f64,
    price_per_hour: f64,
    reliability: Option<f64>,
    download_mbps: Option<f64>,
    upload_mbps: Option<f64>,
    disk_gb: Option<f64>,
    cuda_max: Option<f64>,
    location: Option<String>,
    dlperf: Option<f64>,
    /// Deep-learning performance per dollar, Vast's own value measure.
    dlperf_per_dollar: Option<f64>,
    compute_cap: Option<f64>,
    driver_version: Option<String>,
    cpu_ram_gb: Option<f64>,
    /// USD per GB per month while the machine exists, stopped or not.
    storage_cost: Option<f64>,
    /// USD per GB downloaded; a first install pulls tens of GB.
    download_cost: Option<f64>,
    direct_ports: Option<u64>,
    static_ip: Option<bool>,
}

fn offer_query(filters: &OfferFilters, order_type: &str) -> Value {
    let min_cuda = if is_vm(filters.mode.as_deref()) { 12.1 } else { 12.4 };
    let mut query = json!({
        "verified": {"eq": true},
        "rentable": {"eq": true},
        "rented": {"eq": false},
        "num_gpus": {"eq": 1},
        // Containers use a CUDA 12.4 base image; VMs need 12.1 for the Docker
        // engines. The installer checks again (12.8 for Blackwell).
        "cuda_max_good": {"gte": min_cuda},
        "reliability": {"gte": filters.min_reliability.unwrap_or(0.97)},
        "disk_space": {"gte": filters.min_disk_gb.unwrap_or(MIN_DISK_GB as f64)},
        "inet_down": {"gte": filters.min_download_mbps.unwrap_or(200.0)},
        "order": [["dph_total", "asc"]],
        "type": order_type,
        "limit": filters.limit.unwrap_or(40).clamp(1, 100),
    });
    if is_vm(filters.mode.as_deref()) {
        // Only machines that can host a VM can run the worker's Docker engines.
        query["vms_enabled"] = json!({"eq": true});
    }
    if let Some(name) = filters.gpu_name.as_deref().map(str::trim).filter(|name| !name.is_empty()) {
        query["gpu_name"] = json!({"eq": name});
    }
    if let Some(gigabytes) = filters.min_gpu_ram_gb {
        // The API measures GPU memory in MB.
        query["gpu_ram"] = json!({"gte": gigabytes * 1024.0});
    }
    if let Some(price) = filters.max_price_per_hour {
        query["dph_total"] = json!({"lte": price});
    }
    query
}

#[tauri::command(async)]
pub fn vast_search_offers(filters: Option<OfferFilters>) -> Result<Vec<Offer>, String> {
    let key = api_key()?;
    let filters = filters.unwrap_or_default();
    let url = format!("{API_V0}/bundles/");
    // The CLI sends "on-demand"; older documentation spells it "ondemand".
    let result = call(&key, reqwest::Method::POST, &url, Some(&offer_query(&filters, "on-demand")))
        .or_else(|_| call(&key, reqwest::Method::POST, &url, Some(&offer_query(&filters, "ondemand"))))?;
    let offers = result
        .get("offers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(offers
        .iter()
        .filter_map(|offer| {
            Some(Offer {
                id: offer.get("id")?.as_u64()?,
                gpu_name: text(offer, "gpu_name").unwrap_or_else(|| "GPU".into()),
                num_gpus: offer.get("num_gpus").and_then(Value::as_u64).unwrap_or(1) as u32,
                gpu_ram_gb: number(offer, "gpu_ram").unwrap_or(0.0) / 1024.0,
                price_per_hour: number(offer, "dph_total")?,
                reliability: number(offer, "reliability2").or_else(|| number(offer, "reliability")),
                download_mbps: number(offer, "inet_down"),
                upload_mbps: number(offer, "inet_up"),
                disk_gb: number(offer, "disk_space"),
                cuda_max: number(offer, "cuda_max_good"),
                location: text(offer, "geolocation"),
                dlperf: number(offer, "dlperf"),
                dlperf_per_dollar: number(offer, "dlperf_per_dphtotal"),
                compute_cap: number(offer, "compute_cap").map(|cap| if cap >= 100.0 { cap / 100.0 } else { cap }),
                driver_version: text(offer, "driver_version"),
                cpu_ram_gb: number(offer, "cpu_ram").map(|megabytes| megabytes / 1024.0),
                storage_cost: number(offer, "storage_cost"),
                download_cost: number(offer, "inet_down_cost"),
                direct_ports: offer.get("direct_port_count").and_then(Value::as_u64),
                static_ip: offer.get("static_ip").and_then(Value::as_bool),
            })
        })
        .collect())
}

/// The app's own key pair for rented machines, created on first use. It is
/// separate from the user's personal keys so it can be registered with Vast
/// without exposing anything else.
fn ensure_ssh_key(data_dir: &Path) -> Result<(PathBuf, String), String> {
    let directory = data_dir.join("ssh");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let private = directory.join("vast_ed25519");
    let public = directory.join("vast_ed25519.pub");
    if !private.is_file() || !public.is_file() {
        let _ = fs::remove_file(&private);
        let _ = fs::remove_file(&public);
        let mut command = Command::new("ssh-keygen");
        command
            .args(["-q", "-t", "ed25519", "-C", "cloud-voice-studio", "-N", ""])
            .arg("-f")
            .arg(&private);
        harden_command(&mut command);
        let output = command
            .output()
            .map_err(|error| format!("Could not start ssh-keygen (Windows OpenSSH client): {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "Could not create the SSH key: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
    }
    let public_key = fs::read_to_string(&public).map_err(|error| error.to_string())?.trim().to_string();
    Ok((private, public_key))
}

/// Compare keys by type and body only; the comment may differ.
fn same_key(left: &str, right: &str) -> bool {
    let core = |key: &str| key.split_whitespace().take(2).collect::<Vec<_>>().join(" ");
    core(left) == core(right)
}

/// VM instances only accept keys that were on the account before they were
/// created, so register the app key first.
fn register_ssh_key(key: &str, public_key: &str) -> Result<(), String> {
    let existing = call(key, reqwest::Method::GET, &format!("{API_V0}/ssh/"), None).unwrap_or(Value::Null);
    let keys: Vec<Value> = existing
        .as_array()
        .cloned()
        .or_else(|| existing.get("keys").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    let present = keys.iter().any(|entry| {
        entry
            .get("public_key")
            .or_else(|| entry.get("ssh_key"))
            .and_then(Value::as_str)
            .is_some_and(|candidate| same_key(candidate, public_key))
    });
    if present {
        return Ok(());
    }
    call(
        key,
        reqwest::Method::POST,
        &format!("{API_V0}/ssh/"),
        Some(&json!({ "ssh_key": public_key })),
    )
    .map(|_| ())
    .or_else(|error| {
        // A duplicate is success for our purposes.
        if error.to_lowercase().contains("already") {
            Ok(())
        } else {
            Err(format!("Could not register the app's SSH key with Vast.ai: {error}"))
        }
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rental {
    instance_id: u64,
    key_path: String,
    mode: String,
}

/// Rent one offer. This starts billing; the interface confirms the price with
/// the user before calling it.
#[tauri::command(async)]
pub fn vast_rent(app: tauri::AppHandle, offer_id: u64, disk_gb: Option<u32>, mode: Option<String>) -> Result<Rental, String> {
    let key = api_key()?;
    let data_dir = app_data_dir(&app)?;
    let (private_key, public_key) = ensure_ssh_key(&data_dir)?;
    // Keys on the account are copied into instances when they are created.
    register_ssh_key(&key, &public_key)?;

    let vm = is_vm(mode.as_deref());
    let disk = disk_gb.unwrap_or(MIN_DISK_GB).max(MIN_DISK_GB);
    let body = if vm {
        json!({
            "client_id": "me",
            "image": VM_IMAGE,
            "vm": true,
            "runtype": RUNTYPE,
            "disk": disk,
            "label": LABEL,
            "cancel_unavail": true,
        })
    } else {
        json!({
            "client_id": "me",
            "image": CONTAINER_IMAGE,
            "runtype": RUNTYPE,
            "onstart": CONTAINER_ONSTART,
            "disk": disk,
            "label": LABEL,
            "cancel_unavail": true,
        })
    };
    let result = call(&key, reqwest::Method::PUT, &format!("{API_V0}/asks/{offer_id}/"), Some(&body))?;
    let instance_id = result
        .get("new_contract")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Vast.ai accepted the rental but did not return an instance id. Check the console.".to_string())?;
    // Belt and braces: attach the key to the instance itself as well. It can
    // fail while the instance is still being placed; the launch flow retries.
    let _ = attach_key(&key, instance_id, &public_key);
    Ok(Rental {
        instance_id,
        key_path: private_key.to_string_lossy().into_owned(),
        mode: if vm { "vm" } else { "container" }.into(),
    })
}

fn attach_key(key: &str, instance_id: u64, public_key: &str) -> Result<(), String> {
    call(
        key,
        reqwest::Method::POST,
        &format!("{API_V0}/instances/{instance_id}/ssh/"),
        Some(&json!({ "ssh_key": public_key })),
    )
    .map(|_| ())
    .or_else(|error| if error.to_lowercase().contains("already") { Ok(()) } else { Err(error) })
}

/// Make sure the app key is on an instance (for example one rented before
/// this app existed, or while Vast was still placing it).
#[tauri::command(async)]
pub fn vast_attach_key(app: tauri::AppHandle, instance_id: u64) -> Result<String, String> {
    let key = api_key()?;
    let (private_key, public_key) = ensure_ssh_key(&app_data_dir(&app)?)?;
    attach_key(&key, instance_id, &public_key)?;
    Ok(private_key.to_string_lossy().into_owned())
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    host: String,
    port: u16,
    /// "direct" (the machine's own address) or "proxy" (Vast's relay).
    kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    id: u64,
    label: Option<String>,
    ours: bool,
    status: String,
    /// What the instance is heading for ("running" or "stopped").
    intended_status: Option<String>,
    status_message: Option<String>,
    gpu_name: Option<String>,
    num_gpus: u32,
    gpu_ram_gb: Option<f64>,
    price_per_hour: Option<f64>,
    /// Unix seconds when the current run began.
    start_date: Option<f64>,
    disk_gb: Option<f64>,
    gpu_utilization: Option<f64>,
    location: Option<String>,
    image: Option<String>,
    is_vm: bool,
    /// Best first.
    endpoints: Vec<Endpoint>,
    ssh_host: Option<String>,
    ssh_port: Option<u16>,
    /// The app key, when this is one of the app's rentals.
    key_path: Option<String>,
}

fn port_value(value: &Value) -> Option<u16> {
    value
        .as_str()
        .and_then(|text| text.trim().parse::<u16>().ok())
        .or_else(|| value.as_u64().and_then(|port| u16::try_from(port).ok()))
}

/// Every way in, direct port first: the proxy adds a hop and is what failed
/// with "Connection to UNKNOWN port -1" while the machine was still booting.
fn ssh_endpoints(instance: &Value) -> Vec<Endpoint> {
    let mut endpoints = Vec::new();
    let public_ip = text(instance, "public_ipaddr").map(|ip| ip.trim().to_string()).filter(|ip| !ip.is_empty());
    let direct_port = instance
        .get("ports")
        .and_then(|ports| ports.get("22/tcp"))
        .and_then(Value::as_array)
        .and_then(|mappings| mappings.iter().find_map(|mapping| mapping.get("HostPort").and_then(port_value)));
    if let (Some(ip), Some(port)) = (public_ip, direct_port) {
        endpoints.push(Endpoint { host: ip, port, kind: "direct".into() });
    }
    if let (Some(host), Some(port)) = (
        text(instance, "ssh_host").filter(|host| !host.trim().is_empty()),
        instance.get("ssh_port").and_then(port_value),
    ) {
        endpoints.push(Endpoint { host: host.trim().to_string(), port, kind: "proxy".into() });
    }
    endpoints
}

fn list_instances(key: &str) -> Result<Vec<Value>, String> {
    let listed = call(key, reqwest::Method::GET, &format!("{API_V1}/instances/?limit=25"), None)
        .or_else(|_| call(key, reqwest::Method::GET, &format!("{API_V0}/instances/?owner=me"), None))?;
    Ok(listed
        .get("instances")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn instance_from(instance: &Value, app_key: &Path) -> Option<Instance> {
    let label = text(instance, "label");
    let ours = label.as_deref() == Some(LABEL);
    let endpoints = ssh_endpoints(instance);
    let image = text(instance, "image_uuid").or_else(|| text(instance, "image"));
    Some(Instance {
        id: instance.get("id")?.as_u64()?,
        ours,
        status: text(instance, "actual_status")
            .or_else(|| text(instance, "cur_state"))
            .unwrap_or_else(|| "provisioning".into()),
        intended_status: text(instance, "intended_status").or_else(|| text(instance, "next_state")),
        status_message: text(instance, "status_msg").map(|message| message.trim().chars().take(240).collect()),
        gpu_name: text(instance, "gpu_name"),
        num_gpus: instance.get("num_gpus").and_then(Value::as_u64).unwrap_or(1) as u32,
        gpu_ram_gb: number(instance, "gpu_ram").map(|megabytes| megabytes / 1024.0),
        price_per_hour: number(instance, "dph_total"),
        start_date: number(instance, "start_date"),
        disk_gb: number(instance, "disk_space"),
        gpu_utilization: number(instance, "gpu_util"),
        location: text(instance, "geolocation"),
        is_vm: image.as_deref().is_some_and(|image| image.contains("vastai/kvm")),
        image,
        ssh_host: endpoints.first().map(|endpoint| endpoint.host.clone()),
        ssh_port: endpoints.first().map(|endpoint| endpoint.port),
        endpoints,
        key_path: (ours && app_key.is_file()).then(|| app_key.to_string_lossy().into_owned()),
        label,
    })
}

#[tauri::command(async)]
pub fn vast_instances(app: tauri::AppHandle) -> Result<Vec<Instance>, String> {
    let key = api_key()?;
    let app_key = app_data_dir(&app)?.join("ssh").join("vast_ed25519");
    let instances: Vec<Instance> = list_instances(&key)?
        .iter()
        .filter_map(|instance| instance_from(instance, &app_key))
        .collect();
    remember_running(&app, &instances);
    Ok(instances)
}

fn remember_running(app: &tauri::AppHandle, instances: &[Instance]) {
    let running = instances
        .iter()
        .filter(|instance| instance.ours && instance.status != "exited" && instance.status != "stopped")
        .map(|instance| instance.id)
        .collect();
    *app.state::<AppState>().running_rentals.lock().unwrap() = running;
}

/// Start, stop or destroy. Stopping ends GPU billing but keeps paying for disk;
/// destroying ends both and deletes the machine, voice library included.
#[tauri::command(async)]
pub fn vast_instance_action(app: tauri::AppHandle, instance_id: u64, action: String) -> Result<(), String> {
    let key = api_key()?;
    instance_action(&key, instance_id, &action)?;
    if action != "start" {
        let state = app.state::<AppState>();
        state.running_rentals.lock().unwrap().retain(|id| *id != instance_id);
        let mut active = state.active_rental.lock().unwrap();
        if *active == Some(instance_id) {
            *active = None;
        }
    }
    Ok(())
}

fn instance_action(key: &str, instance_id: u64, action: &str) -> Result<(), String> {
    let url = format!("{API_V0}/instances/{instance_id}/");
    match action {
        "start" => call(key, reqwest::Method::PUT, &url, Some(&json!({"state": "running"}))).map(|_| ()),
        "stop" => call(key, reqwest::Method::PUT, &url, Some(&json!({"state": "stopped"}))).map(|_| ()),
        "destroy" => call(key, reqwest::Method::DELETE, &url, Some(&json!({}))).map(|_| ()),
        _ => Err("Unknown instance action.".into()),
    }
}

/// The instance's own boot log, which says why a machine is stuck loading.
#[tauri::command(async)]
pub fn vast_instance_logs(instance_id: u64) -> Result<String, String> {
    let key = api_key()?;
    let requested = call(
        &key,
        reqwest::Method::PUT,
        &format!("{API_V0}/instances/request_logs/{instance_id}/"),
        Some(&json!({"tail": "300"})),
    )?;
    let url = text(&requested, "result_url").ok_or_else(|| {
        text(&requested, "msg").unwrap_or_else(|| "Vast.ai did not return a log location.".into())
    })?;
    if !url.starts_with("https://") {
        return Err("Vast.ai returned an unexpected log location.".into());
    }
    let client = client()?;
    // The log is written asynchronously; Vast's CLI polls for it the same way.
    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(700));
        if let Ok(response) = client.get(&url).send() {
            if response.status().is_success() {
                let body = response.text().unwrap_or_default();
                let start = body.len().saturating_sub(24 * 1024);
                let start = (start..body.len()).find(|index| body.is_char_boundary(*index)).unwrap_or(body.len());
                return Ok(body[start..].to_string());
            }
        }
    }
    Err("The instance log is not available yet. Try again in a moment.".into())
}

// ------------------------------------------------------------- cost guard

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GuardSettings {
    /// Stop the rental after this many idle minutes; 0 turns it off.
    idle_minutes: u32,
    /// Stop the rental once it has cost this much since it started; 0 is off.
    budget_usd: f64,
}

fn guard_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("vast-guard.json"))
}

fn read_guard(app: &tauri::AppHandle) -> GuardSettings {
    guard_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(GuardSettings { idle_minutes: 30, budget_usd: 0.0 })
}

#[tauri::command(async)]
pub fn vast_guard_get(app: tauri::AppHandle) -> Result<GuardSettings, String> {
    Ok(read_guard(&app))
}

#[tauri::command(async)]
pub fn vast_guard_set(app: tauri::AppHandle, settings: GuardSettings) -> Result<(), String> {
    if settings.idle_minutes > 24 * 60 || !(0.0..=10_000.0).contains(&settings.budget_usd) {
        return Err("Idle time must be at most 24 hours and the budget at most $10,000.".into());
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    fs::write(guard_path(&app)?, text).map_err(|error| error.to_string())
}

/// Tell the guard which rental the app is working with (None when it stops).
#[tauri::command(async)]
pub fn vast_set_active(app: tauri::AppHandle, instance_id: Option<u64>) -> Result<(), String> {
    let state = app.state::<AppState>();
    *state.active_rental.lock().unwrap() = instance_id;
    if let Some(id) = instance_id {
        let mut running = state.running_rentals.lock().unwrap();
        if !running.contains(&id) {
            running.push(id);
        }
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct GuardEvent {
    instance_id: u64,
    reason: String,
}

fn now_seconds() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs_f64()).unwrap_or(0.0)
}

/// Spend since the instance last started, from its hourly price.
pub(crate) fn spend_since_start(price_per_hour: Option<f64>, start_date: Option<f64>, now: f64) -> Option<f64> {
    let (price, start) = (price_per_hour?, start_date?);
    (start > 0.0 && now > start).then(|| price * (now - start) / 3600.0)
}

/// Decide whether the guard should stop the rental, and why.
pub(crate) fn guard_verdict(settings: &GuardSettings, spend: Option<f64>, idle_seconds: Option<f64>) -> Option<String> {
    if settings.budget_usd > 0.0 {
        if let Some(spend) = spend.filter(|spend| *spend >= settings.budget_usd) {
            return Some(format!(
                "it reached your ${:.2} budget (about ${spend:.2} spent)",
                settings.budget_usd
            ));
        }
    }
    if settings.idle_minutes > 0 {
        if let Some(idle) = idle_seconds.filter(|idle| *idle >= f64::from(settings.idle_minutes) * 60.0) {
            return Some(format!("it was idle for {} minutes", (idle / 60.0).round()));
        }
    }
    None
}

fn guard_tick(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let Some(instance_id) = *state.active_rental.lock().unwrap() else {
        return Ok(());
    };
    let settings = read_guard(app);
    if settings.idle_minutes == 0 && settings.budget_usd <= 0.0 {
        return Ok(());
    }
    let key = api_key()?;
    let app_key = app_data_dir(app)?.join("ssh").join("vast_ed25519");
    let instances: Vec<Instance> = list_instances(&key)?
        .iter()
        .filter_map(|instance| instance_from(instance, &app_key))
        .collect();
    remember_running(app, &instances);
    let Some(instance) = instances.iter().find(|instance| instance.id == instance_id) else {
        *state.active_rental.lock().unwrap() = None;
        return Ok(());
    };
    if instance.status != "running" {
        return Ok(());
    }
    let spend = spend_since_start(instance.price_per_hour, instance.start_date, now_seconds());
    let idle = if settings.idle_minutes > 0 {
        crate::current_worker_request(&state, "/v1/activity")
            .ok()
            .and_then(|activity| activity.get("idle_seconds").and_then(Value::as_f64))
    } else {
        None
    };
    if let Some(reason) = guard_verdict(&settings, spend, idle) {
        instance_action(&key, instance_id, "stop")?;
        *state.active_rental.lock().unwrap() = None;
        state.running_rentals.lock().unwrap().retain(|id| *id != instance_id);
        crate::drop_connection(&state);
        let _ = app.emit("rental-guard", GuardEvent { instance_id, reason });
    }
    Ok(())
}

/// Runs for the life of the app; checks once a minute.
pub fn start_guard(app: tauri::AppHandle) {
    std::thread::Builder::new()
        .name("rental-guard".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(60));
            if let Err(error) = guard_tick(&app) {
                eprintln!("rental guard: {error}");
            }
        })
        .expect("could not start the rental guard");
}

/// Stop every running rental of this app; used when quitting.
pub(crate) fn stop_all_running(app: &tauri::AppHandle) -> Result<usize, String> {
    let key = api_key()?;
    let ids: Vec<u64> = app.state::<AppState>().running_rentals.lock().unwrap().clone();
    for id in &ids {
        instance_action(&key, *id, "stop")?;
    }
    Ok(ids.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_direct_port_before_proxy() {
        let instance = json!({
            "public_ipaddr": "77.104.167.148\n",
            "ports": {"22/tcp": [{"HostIp": "0.0.0.0", "HostPort": "42407"}]},
            "ssh_host": "ssh4.vast.ai",
            "ssh_port": 31234
        });
        let endpoints = ssh_endpoints(&instance);
        assert_eq!(endpoints.len(), 2);
        assert_eq!((endpoints[0].host.as_str(), endpoints[0].port, endpoints[0].kind.as_str()), ("77.104.167.148", 42407, "direct"));
        assert_eq!((endpoints[1].host.as_str(), endpoints[1].port, endpoints[1].kind.as_str()), ("ssh4.vast.ai", 31234, "proxy"));
    }

    #[test]
    fn falls_back_to_proxy() {
        let instance = json!({"ssh_host": "ssh4.vast.ai", "ssh_port": "31234"});
        let endpoints = ssh_endpoints(&instance);
        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0].kind, "proxy");
        assert!(ssh_endpoints(&json!({})).is_empty());
    }

    #[test]
    fn guard_stops_on_budget_or_idle_only() {
        let settings = GuardSettings { idle_minutes: 30, budget_usd: 2.0 };
        assert!(guard_verdict(&settings, Some(1.0), Some(60.0)).is_none());
        assert!(guard_verdict(&settings, Some(2.5), None).unwrap().contains("budget"));
        assert!(guard_verdict(&settings, None, Some(1800.0)).unwrap().contains("idle"));
        let off = GuardSettings { idle_minutes: 0, budget_usd: 0.0 };
        assert!(guard_verdict(&off, Some(99.0), Some(99_999.0)).is_none());
    }

    #[test]
    fn spend_uses_hourly_price() {
        let spend = spend_since_start(Some(0.5), Some(1000.0), 1000.0 + 7200.0).unwrap();
        assert!((spend - 1.0).abs() < 1e-9);
        assert!(spend_since_start(None, Some(1.0), 2.0).is_none());
    }

    #[test]
    fn query_converts_gpu_memory_to_megabytes() {
        let filters = OfferFilters {
            min_gpu_ram_gb: Some(24.0),
            gpu_name: Some("RTX 4090".into()),
            ..Default::default()
        };
        let query = offer_query(&filters, "on-demand");
        assert_eq!(query["gpu_ram"]["gte"], json!(24576.0));
        assert_eq!(query["gpu_name"]["eq"], json!("RTX 4090"));
        assert!(query.get("vms_enabled").is_none());
        let vm = offer_query(&OfferFilters { mode: Some("vm".into()), ..Default::default() }, "on-demand");
        assert_eq!(vm["vms_enabled"]["eq"], json!(true));
    }

    #[test]
    fn keys_compare_without_comment() {
        assert!(same_key("ssh-ed25519 AAAA one", "ssh-ed25519 AAAA two"));
        assert!(!same_key("ssh-ed25519 AAAA", "ssh-ed25519 BBBB"));
    }

    /// Real HTTPS round trip: a dummy key must come back as a clear rejection,
    /// which proves TLS, DNS and the endpoint path all work.
    #[test]
    #[ignore = "needs internet access"]
    fn live_https_reaches_vast() {
        let error = account_for("0000000000000000000000000000000000000000").err().expect("dummy key must be rejected");
        assert!(error.contains("rejected the API key"), "{error}");
    }

    #[test]
    fn rejects_malformed_keys() {
        assert!(!valid_key("short"));
        assert!(!valid_key("has spaces in it which is not a key at all"));
        assert!(valid_key("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"));
    }
}
