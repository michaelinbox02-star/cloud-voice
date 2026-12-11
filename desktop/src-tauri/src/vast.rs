//! Vast.ai GPU rental.
//!
//! The API key lives in Windows Credential Manager and every call happens in
//! Rust, so the key never enters the webview. Rentals use Vast's VM instances:
//! the worker runs its engines as Docker containers, and a Vast *container*
//! instance cannot run Docker inside itself, while a VM can. The rented VM is
//! then provisioned by the same SSH installer as any other server.

use crate::{app_data_dir, harden_command};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const API_V0: &str = "https://console.vast.ai/api/v0";
const API_V1: &str = "https://console.vast.ai/api/v1";
const KEY_SERVICE: &str = "cloud-voice-studio-provider";
const KEY_ACCOUNT: &str = "vast.ai";
/// Every instance this app rents carries this label so the list can tell them apart.
pub const LABEL: &str = "cloud-voice-studio";
/// Vast's Ubuntu VM image. Docker and systemd work inside it, which the
/// worker installer needs.
const VM_IMAGE: &str = "docker.io/vastai/kvm:ubuntu_terminal";
/// Engine images, model weights and a voice library comfortably fit here.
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
}

fn offer_query(filters: &OfferFilters, order_type: &str) -> Value {
    let mut query = json!({
        "verified": {"eq": true},
        "rentable": {"eq": true},
        "rented": {"eq": false},
        "num_gpus": {"eq": 1},
        // The worker needs CUDA 12.1 or newer (12.8 for Blackwell, checked again by the installer).
        "cuda_max_good": {"gte": 12.1},
        // Only machines that can host a VM can run the worker's Docker engines.
        "vms_enabled": {"eq": true},
        "reliability": {"gte": filters.min_reliability.unwrap_or(0.97)},
        "disk_space": {"gte": filters.min_disk_gb.unwrap_or(MIN_DISK_GB as f64)},
        "inet_down": {"gte": filters.min_download_mbps.unwrap_or(200.0)},
        "order": [["dph_total", "asc"]],
        "type": order_type,
        "limit": filters.limit.unwrap_or(40).clamp(1, 100),
    });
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
    // Vast's own documentation spells the on-demand type two ways; accept either.
    let result = call(&key, reqwest::Method::POST, &url, Some(&offer_query(&filters, "ondemand")))
        .or_else(|_| call(&key, reqwest::Method::POST, &url, Some(&offer_query(&filters, "on-demand"))))?;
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
}

/// Rent one offer as a VM. This starts billing; the interface confirms the
/// price with the user before calling it.
#[tauri::command(async)]
pub fn vast_rent(app: tauri::AppHandle, offer_id: u64, disk_gb: Option<u32>) -> Result<Rental, String> {
    let key = api_key()?;
    let data_dir = app_data_dir(&app)?;
    let (private_key, public_key) = ensure_ssh_key(&data_dir)?;
    register_ssh_key(&key, &public_key)?;

    let body = json!({
        "image": VM_IMAGE,
        "vm": true,
        "runtype": "ssh_direct",
        "disk": disk_gb.unwrap_or(MIN_DISK_GB).max(MIN_DISK_GB),
        "label": LABEL,
        "cancel_unavail": true,
    });
    let result = call(&key, reqwest::Method::PUT, &format!("{API_V0}/asks/{offer_id}/"), Some(&body))?;
    let instance_id = result
        .get("new_contract")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Vast.ai accepted the rental but did not return an instance id. Check the console.".to_string())?;
    Ok(Rental {
        instance_id,
        key_path: private_key.to_string_lossy().into_owned(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    id: u64,
    label: Option<String>,
    ours: bool,
    status: String,
    status_message: Option<String>,
    gpu_name: Option<String>,
    num_gpus: u32,
    price_per_hour: Option<f64>,
    ssh_host: Option<String>,
    ssh_port: Option<u16>,
    /// The app key, when this is one of the app's rentals.
    key_path: Option<String>,
}

/// Prefer the direct public port; fall back to Vast's SSH proxy.
fn ssh_endpoint(instance: &Value) -> (Option<String>, Option<u16>) {
    let direct_port = instance
        .get("ports")
        .and_then(|ports| ports.get("22/tcp"))
        .and_then(Value::as_array)
        .and_then(|mappings| mappings.first())
        .and_then(|mapping| mapping.get("HostPort"))
        .and_then(|port| port.as_str().and_then(|text| text.parse::<u16>().ok()).or_else(|| port.as_u64().map(|port| port as u16)));
    let public_ip = text(instance, "public_ipaddr").map(|ip| ip.trim().to_string()).filter(|ip| !ip.is_empty());
    if let (Some(ip), Some(port)) = (public_ip, direct_port) {
        return (Some(ip), Some(port));
    }
    let proxy_port = instance.get("ssh_port").and_then(Value::as_u64).map(|port| port as u16);
    (text(instance, "ssh_host"), proxy_port)
}

#[tauri::command(async)]
pub fn vast_instances(app: tauri::AppHandle) -> Result<Vec<Instance>, String> {
    let key = api_key()?;
    let listed = call(&key, reqwest::Method::GET, &format!("{API_V1}/instances/?limit=25"), None)
        .or_else(|_| call(&key, reqwest::Method::GET, &format!("{API_V0}/instances/?owner=me"), None))?;
    let instances = listed
        .get("instances")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let app_key = app_data_dir(&app)?.join("ssh").join("vast_ed25519");
    Ok(instances
        .iter()
        .filter_map(|instance| {
            let label = text(instance, "label");
            let ours = label.as_deref() == Some(LABEL);
            let (ssh_host, ssh_port) = ssh_endpoint(instance);
            Some(Instance {
                id: instance.get("id")?.as_u64()?,
                ours,
                status: text(instance, "actual_status")
                    .or_else(|| text(instance, "cur_state"))
                    .unwrap_or_else(|| "provisioning".into()),
                status_message: text(instance, "status_msg").map(|message| message.trim().chars().take(240).collect()),
                gpu_name: text(instance, "gpu_name"),
                num_gpus: instance.get("num_gpus").and_then(Value::as_u64).unwrap_or(1) as u32,
                price_per_hour: number(instance, "dph_total"),
                ssh_host,
                ssh_port,
                key_path: (ours && app_key.is_file()).then(|| app_key.to_string_lossy().into_owned()),
                label,
            })
        })
        .collect())
}

/// Start, stop or destroy. Stopping ends GPU billing but keeps paying for disk;
/// destroying ends both and deletes the machine, voice library included.
#[tauri::command(async)]
pub fn vast_instance_action(instance_id: u64, action: String) -> Result<(), String> {
    let key = api_key()?;
    let url = format!("{API_V0}/instances/{instance_id}/");
    match action.as_str() {
        "start" => call(&key, reqwest::Method::PUT, &url, Some(&json!({"state": "running"}))).map(|_| ()),
        "stop" => call(&key, reqwest::Method::PUT, &url, Some(&json!({"state": "stopped"}))).map(|_| ()),
        "destroy" => call(&key, reqwest::Method::DELETE, &url, None).map(|_| ()),
        _ => Err("Unknown instance action.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_direct_ssh_port() {
        let instance = json!({
            "public_ipaddr": "77.104.167.148\n",
            "ports": {"22/tcp": [{"HostIp": "0.0.0.0", "HostPort": "42407"}]},
            "ssh_host": "ssh4.vast.ai",
            "ssh_port": 31234
        });
        assert_eq!(ssh_endpoint(&instance), (Some("77.104.167.148".into()), Some(42407)));
    }

    #[test]
    fn falls_back_to_proxy() {
        let instance = json!({"ssh_host": "ssh4.vast.ai", "ssh_port": 31234});
        assert_eq!(ssh_endpoint(&instance), (Some("ssh4.vast.ai".into()), Some(31234)));
    }

    #[test]
    fn query_converts_gpu_memory_to_megabytes() {
        let filters = OfferFilters {
            min_gpu_ram_gb: Some(24.0),
            gpu_name: Some("RTX 4090".into()),
            ..Default::default()
        };
        let query = offer_query(&filters, "ondemand");
        assert_eq!(query["gpu_ram"]["gte"], json!(24576.0));
        assert_eq!(query["gpu_name"]["eq"], json!("RTX 4090"));
        assert_eq!(query["vms_enabled"]["eq"], json!(true));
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
