use crate::{Agent, Config, now, xray};
use anyhow::{Context, Result, bail, ensure};
use regex_lite::Regex;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::watch,
    time::{Instant, interval_at, timeout},
};
#[cfg(test)]
mod tests;
mod update;
pub(crate) use update::{spawn_staged, verify};

pub struct Core {
    bin: PathBuf,
    config: PathBuf,
    reload: String,
    assets: PathBuf,
    local: Config,
}
#[derive(Default, serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Job {
    id: String,
    action: String,
    version: String,
    service: String,
    lines: i64,
}

impl Core {
    pub fn load(local: &Config, dir: &Path) -> Option<Self> {
        let bin = PathBuf::from(env::var_os("RAYDECK_XRAY_BIN")?);
        let reload = env::var("RAYDECK_RELOAD").unwrap_or_default();
        if bin.as_os_str().is_empty() || reload.is_empty() && dir.as_os_str().is_empty() {
            return None;
        }
        let assets = env::var_os("XRAY_LOCATION_ASSET")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| bin.parent().unwrap_or(Path::new(".")).into());
        let config = if dir.as_os_str().is_empty() {
            Path::new("core")
        } else {
            dir
        }
        .join("config.json");
        Some(Self {
            bin,
            config,
            reload,
            assets,
            local: local.clone(),
        })
    }
    async fn healthy(&self) -> bool {
        matches!(
            timeout(Duration::from_secs(5), xray::probe(&self.local)).await,
            Ok(Ok(()))
        )
    }
    async fn version(&self) -> String {
        let version = output(Command::new(&self.bin).arg("version")).await;
        Regex::new(r"\b[0-9]+\.[0-9]+\.[0-9]+\b")
            .unwrap()
            .find(&version)
            .map_or_else(String::new, |m| m.as_str().to_owned())
    }
    async fn inspect(&self, a: &Agent) -> Value {
        let version = self.version().await;
        let (state, started) = timeout(Duration::from_secs(5), system_state())
            .await
            .unwrap_or(("unknown".into(), 0));
        let healthy = self.healthy().await;
        let stat = |name| {
            fs::metadata(self.assets.join(name))
                .map(|m| (m.len(), m.mtime() * 1000 + m.mtime_nsec() / 1_000_000))
                .unwrap_or_default()
        };
        let (ip, ip_time) = stat("geoip.dat");
        let (site, site_time) = stat("geosite.dat");
        let arch = match env::consts::ARCH {
            "x86_64" => "amd64",
            "aarch64" => "arm64",
            other => other,
        };
        json!({"xrayBinary":self.bin.to_string_lossy(),"xrayVersion":version,"xrayState":state,"xrayStartedAt":started,"xrayHealthy":healthy,"agentVersion":crate::VERSION,"arch":arch,"geoipSize":ip,"geoipUpdatedAt":ip_time,"geositeSize":site,"geositeUpdatedAt":site_time,"capabilities":a.capabilities(),"reportedAt":now()})
    }
    async fn execute(&self, a: &Agent, j: &Job) -> Result<Value> {
        let mut out = json!({"id":j.id,"success":true});
        match j.action.as_str() {
            "fetch_logs" => out["logs"] = logs(j).await?.into(),
            "fetch_config" => out["configBody"] = config_body(&self.config)?.into(),
            "inspect" | "restart_xray" | "upgrade_xray" | "update_geodata" => {
                if j.action != "inspect" {
                    out["message"] = self.change(a, j).await?.into()
                }
                out["status"] = self.inspect(a).await;
            }
            _ => bail!("未知核心任务"),
        }
        Ok(out)
    }
}

async fn output(cmd: &mut Command) -> String {
    match timeout(Duration::from_secs(5), cmd.kill_on_drop(true).output()).await {
        Ok(Ok(o)) if o.status.success() => String::from_utf8_lossy(&o.stdout).into_owned(),
        _ => String::new(),
    }
}
async fn reset_xray_limit(mut systemctl: Command, budget: Duration) {
    let _ = timeout(
        budget,
        systemctl
            .args(["reset-failed", "raydeck-xray.service"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status(),
    )
    .await;
}

pub(crate) async fn xray_hook(script: &str) -> Command {
    // Binary-only upgrades retain the original systemd unit and reload script.
    if matches!(
        script,
        "/opt/raydeck-agent/publish" | "/opt/raydeck-agent/reload"
    ) && Path::new("/etc/systemd/system/raydeck-xray.service").is_file()
        && Path::new("/run/systemd/system").is_dir()
    {
        reset_xray_limit(Command::new("systemctl"), Duration::from_secs(2)).await;
    }
    Command::new(script)
}

async fn system_state() -> (String, i64) {
    let mut state = "unknown";
    let mut started = 0;
    let data = output(Command::new("systemctl").args([
        "show",
        "-p",
        "ActiveState",
        "-p",
        "ActiveEnterTimestampUSec",
        "--value",
        "raydeck-xray.service",
    ]))
    .await;
    for s in data.trim().lines() {
        match s {
            "active" | "inactive" | "failed" | "reloading" | "activating" | "deactivating"
            | "maintenance" | "refreshing" => state = s,
            _ => {
                if let Ok(n) = s.parse::<i64>() {
                    started = n / 1000
                }
            }
        }
    }
    if state == "active" && started == 0 {
        let stamp = output(
            Command::new("systemctl")
                .args([
                    "show",
                    "-p",
                    "ActiveEnterTimestamp",
                    "--value",
                    "raydeck-xray.service",
                ])
                .env("LC_ALL", "C")
                .env("TZ", "UTC"),
        )
        .await;
        if let Ok(t) = chrono::NaiveDateTime::parse_from_str(stamp.trim(), "%a %F %T UTC") {
            started = t.and_utc().timestamp_millis()
        }
    }
    (state.into(), started)
}
fn valid_tail(data: &[u8], n: usize) -> String {
    data[data.len().saturating_sub(n)..]
        .utf8_chunks()
        .map(|c| c.valid())
        .collect()
}
async fn logs(j: &Job) -> Result<String> {
    journal(j, Command::new("journalctl")).await
}
async fn journal(j: &Job, mut cmd: Command) -> Result<String> {
    let unit = if j.service == "agent" {
        "raydeck-agent.service"
    } else {
        "raydeck-xray.service"
    };
    let n = if j.lines == 0 {
        80
    } else {
        j.lines.clamp(10, 200)
    };
    timeout(Duration::from_secs(10), async {
        let mut child = cmd
            .args([
                "-u",
                unit,
                "-n",
                &n.to_string(),
                "--no-pager",
                "-o",
                "short-iso",
            ])
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut pipe = child.stdout.take().unwrap();
        let mut buf = [0; 8192];
        let mut tail = Vec::new();
        loop {
            let n = pipe.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&buf[..n]);
            tail.drain(..tail.len().saturating_sub(32 << 10));
        }
        let s = child.wait().await?;
        ensure!(s.success(), "{s}");
        Ok(valid_tail(&tail, 32 << 10))
    })
    .await?
}

const LIMIT: usize = 256 << 10;
const INVALID: &str = "invalid local Xray binding configuration";
fn sensitive_field(key: &str, value: &str) -> bool {
    let name = key.replace('ſ', "s").replace('K', "k").to_ascii_lowercase();
    match name.as_str() {
        "clients" | "users" | "accounts" => !value
            .strip_prefix('[')
            .is_some_and(|v| v.trim_start().starts_with(']')),
        "decryption" | "encryption" => !serde_json::Deserializer::from_str(value)
            .into_iter::<String>()
            .next()
            .is_some_and(|v| matches!(v.as_deref(), Ok("none"))),
        "secrets" | "seed" | "headers" => true,
        "privatekey" | "echserverkeys" | "mldsa65seed" | "key" | "secretkey" | "presharedkey"
        | "password" | "pass" | "user" | "username" | "id" | "uuid" | "email" | "credential"
        | "auth" | "token" | "secret" | "psk" | "shortid" | "shortids" => true,
        _ => false,
    }
}

fn config_body(path: &Path) -> Result<String> {
    let mut s = String::new();
    fs::File::open(path)?
        .take(LIMIT as u64 + 1)
        .read_to_string(&mut s)?;
    ensure!(
        s.len() <= LIMIT
            && s.trim_start().starts_with('{')
            && serde_json::from_str::<serde::de::IgnoredAny>(&s).is_ok(),
        INVALID
    );
    // JSON 已验证。按原始 token 排版，保留重复键、数字和转义，检查每个账户字段。
    let mut input = s.trim_start();
    let mut out = String::new();
    let mut depth = 0;
    let mut prev = b' ';
    let mut redact_next = false;
    let mut hidden = None;
    let mut pem_lines = None;
    while !input.is_empty() {
        let b = input.as_bytes()[0];
        let mut redact = prev == b':' && std::mem::take(&mut redact_next);
        let len = match b {
            b'"' => {
                let mut stream = serde_json::Deserializer::from_str(input).into_iter::<String>();
                let key = stream.next().context(INVALID)??;
                let end = stream.byte_offset();
                if hidden.is_none() {
                    let pem = key.contains("-----BEGIN ") && key.contains("PRIVATE KEY-----");
                    redact |= pem || pem_lines.is_some();
                    if let Some(value) = input[end..].trim_start().strip_prefix(':') {
                        redact_next = redact || sensitive_field(&key, value.trim_start());
                    } else if pem && prev != b':' && pem_lines.is_none() {
                        // Xray also accepts PEM as an array of individual lines.
                        pem_lines = Some(depth);
                    }
                }
                end
            }
            b'{' | b'}' | b'[' | b']' | b',' | b':' => 1,
            _ => input
                .find([',', ']', '}', ' ', '\n', '\r', '\t'])
                .unwrap_or(input.len()),
        };
        let close = matches!(b, b']' | b'}');
        let open = matches!(prev, b'[' | b'{');
        if close {
            if pem_lines == Some(depth) {
                pem_lines = None;
            }
            depth -= 1;
        }
        // Still parse every hidden token to enforce depth and validate string escapes.
        if let Some(parent) = hidden {
            if close && depth == parent {
                hidden = None;
            }
        } else {
            if (open && !close) || (!open && close) || prev == b',' {
                out.push('\n');
                out.push_str(&"  ".repeat(depth));
            }
            if redact {
                out.push_str(r#""[REDACTED]""#);
                if matches!(b, b'[' | b'{') {
                    hidden = Some(depth);
                }
            } else {
                out.push_str(&input[..len]);
            }
            if b == b':' {
                out.push(' ')
            }
            ensure!(out.len() <= LIMIT, INVALID);
        }
        if matches!(b, b'[' | b'{') {
            depth += 1;
            ensure!(depth <= 128, INVALID);
        }
        prev = b;
        input = &input[len..];
        if depth == 0 {
            // 与 json.Indent 一致，保留根对象后的空白。
            ensure!(out.len() + input.len() <= LIMIT, INVALID);
            out.push_str(input);
            break;
        }
        input = input.trim_start();
    }
    Ok(out)
}

async fn deliver(
    pending: &mut Option<Vec<u8>>,
    send: impl AsyncFnOnce(Vec<u8>) -> Result<()>,
) -> Result<()> {
    if let Some(body) = pending {
        if let Err(err) = send(body.clone()).await {
            if !err.is::<crate::transport::CoreJobExpired>() {
                return Err(err);
            }
            eprintln!("核心任务回执已过期，跳过重试");
        }
        *pending = None;
    }
    Ok(())
}
impl Agent {
    pub async fn core_loop(&self, mut ready: watch::Receiver<Option<i64>>) {
        let Some(core) = &self.core else { return };
        let mut jobs = ready.clone();
        tokio::join!(
            async {
                let period = Duration::from_secs(120);
                let mut timer = interval_at(Instant::now() + period, period);
                let mut connected = None;
                loop {
                    tokio::select! {
                        _ = ready.changed() => {
                            let current = *ready.borrow_and_update();
                            if connected == current { continue }
                            connected = current;
                            timer.reset();
                        },
                        _=timer.tick()=>{}
                    }
                    if ready.borrow().is_some() {
                        let status = core.inspect(self).await;
                        if ready.borrow().is_some()
                            && self
                                .client
                                .post("core/status", status.to_string().into_bytes(), 204)
                                .await
                                .is_err()
                        {
                            eprintln!("核心状态上报失败");
                        }
                    }
                }
            },
            async {
                let mut pending = None;
                while jobs.changed().await.is_ok() {
                    while jobs.borrow().is_some() {
                        if deliver(&mut pending, async |data| {
                            self.client.post("core/jobs", data, 204).await?;
                            Ok(())
                        })
                        .await
                        .is_err()
                        {
                            eprintln!("核心回执上报失败");
                            break;
                        }
                        if jobs.borrow().is_none() {
                            break;
                        }
                        let Ok(j) = self
                            .client
                            .core_job()
                            .await
                            .and_then(|b| Ok(serde_json::from_slice::<Job>(&b)?))
                        else {
                            eprintln!("核心任务拉取失败");
                            break;
                        };
                        // GET 已把任务置为 running，断线时仍须执行并保留回执。
                        if j.id.is_empty() {
                            break;
                        }
                        let out = core.execute(self, &j).await.unwrap_or_else(
                            |e| json!({"id":j.id,"success":false,"error":e.to_string()}),
                        );
                        pending = Some(out.to_string().into_bytes());
                    }
                }
            }
        );
    }
}
