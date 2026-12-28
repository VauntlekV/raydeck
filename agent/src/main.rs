mod core;
mod exits;
mod firewall;
mod geo;
mod inbound;
mod ledger;
mod netip;
mod ports;
mod publish;
mod routing;
mod self_update;
mod sni;
mod trace;
mod transport;
mod wire;
mod xray;
use anyhow::{Result, bail, ensure};
use ledger::{Config, Policy};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{Mutex, watch},
    time::{interval, sleep},
};
use transport::Client;

pub const VERSION: &str = match option_env!("RAYDECK_AGENT_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => "dev",
};
pub const GITHUB_REPO: &str = match option_env!("RAYDECK_GITHUB_REPO") {
    Some(v) if !v.is_empty() => v,
    _ => "VauntlekV/raydeck",
};
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
#[derive(Default)]
struct Args {
    managed: String,
    publisher: String,
    candidate: String,
    join: bool,
    probe: bool,
    ports: bool,
    major: i64,
}
fn args(input: impl Iterator<Item = String>) -> Result<Args> {
    let mut args = Args {
        major: 1,
        ..Default::default()
    };
    let mut input = input.peekable();
    while let Some(arg) = input.next() {
        ensure!(arg.starts_with('-'));
        let flag = arg.trim_start_matches('-');
        let (name, val) = flag
            .split_once('=')
            .map_or((flag, None), |(k, v)| (k, Some(v.to_string())));
        let mut value = || {
            val.clone()
                .or_else(|| input.next())
                .ok_or_else(|| anyhow::anyhow!("missing argument"))
        };
        match name {
            "managed-xray" => args.managed = value()?,
            "major" => args.major = value()?.parse()?,
            "config-publisher" => args.publisher = value()?,
            "check-config-ports" => args.candidate = value()?,
            "enroll" | "check-ports" | "check-xray" => {
                let v = val
                    .or_else(|| {
                        if input
                            .peek()
                            .is_some_and(|s| matches!(s.as_str(), "true" | "false"))
                        {
                            input.next()
                        } else {
                            None
                        }
                    })
                    .map(|s| s.parse())
                    .transpose()?
                    .unwrap_or(true);
                match name {
                    "enroll" => args.join = v,
                    "check-ports" => args.ports = v,
                    _ => args.probe = v,
                }
            }
            _ => bail!("unsupported option"),
        }
    }
    Ok(args)
}
struct Managed {
    cfg: Config,
    runtime: xray::Runtime,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    #[serde(flatten)]
    ips: Option<netip::Addresses>,
    agent_version: &'static str,
    major: i64,
    minor: i64,
    capabilities: Vec<&'static str>,
    config_version: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    region: String,
}

impl Hello {
    async fn exchange(
        &mut self,
        large_hello: &std::cell::Cell<bool>,
        mut send: impl AsyncFnMut(Vec<u8>) -> Result<hyper::body::Bytes>,
    ) -> Result<Value> {
        let full = serde_json::to_vec(&self)?;
        let large = full.len() > 3800;
        let compact = large && !large_hello.get();
        let body = if compact {
            self.compact()?
        } else {
            full.clone()
        };
        let mut rejected = false;
        let reply = match send(body).await {
            Err(e) if large && !compact && e.is::<transport::HelloTooLarge>() => {
                rejected = true;
                large_hello.set(false);
                send(self.compact()?).await?
            }
            result => result?,
        };
        let mut reply: Value = serde_json::from_slice(&reply)?;
        let supports = reply["capabilities"].as_array().is_some_and(|caps| {
            caps.iter()
                .any(|v| v == "exit-v1" || v == "firewall-whitelist-v1")
        });
        large_hello.set(supports && !rejected);
        if compact && supports {
            match send(full).await {
                Ok(data) => reply = serde_json::from_slice(&data)?,
                Err(e) if e.is::<transport::HelloTooLarge>() => large_hello.set(false),
                Err(e) => return Err(e),
            }
        }
        Ok(reply)
    }

    fn compact(&mut self) -> Result<Vec<u8>> {
        loop {
            let data = serde_json::to_vec(&self)?;
            if data.len() <= 3800 {
                return Ok(data);
            }
            // Preserve all public addresses for whitelist calculation.
            ensure!(
                self.ips
                    .as_mut()
                    .and_then(|ips| ips.local_ips.pop())
                    .is_some(),
                "hello too large"
            );
        }
    }
}

struct Agent {
    large_hello: std::cell::Cell<bool>,
    region: std::sync::Arc<std::sync::OnceLock<String>>,
    core: Option<core::Core>,
    db: Connection,
    client: Client,
    publisher: String,
    dir: std::path::PathBuf,
    major: i64,
    runtime: Option<Mutex<Managed>>,
    firewall_enabled: std::cell::Cell<bool>,
    whitelist_enabled: std::cell::Cell<bool>,
    firewall: firewall::Trigger,
    telemetry_enabled: std::cell::Cell<bool>,
    telemetry: Mutex<routing::OutboundTelemetry>,
    trace: trace::Trigger,
    sni: sni::Trigger,
    updater: self_update::Trigger,
    sending: Mutex<()>,
    usage_due: tokio::sync::Notify,
}
fn negotiate(reply: &Value, major: i64, managed: bool) -> Result<i64> {
    ensure!(reply["major"] == major, "协议主版本不兼容");
    let minor = reply["minor"].as_i64().unwrap_or(0);
    ensure!(
        !managed
            || minor >= 1
                && reply["capabilities"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "managed-v1")),
        "missing managed capability"
    );
    Ok(minor)
}
fn routing_interval(value: Option<&str>) -> Option<Duration> {
    let secs = value.and_then(|s| s.parse::<u32>().ok()).unwrap_or(30);
    (secs != 0).then(|| Duration::from_secs(secs.max(5).into()))
}

#[test]
fn routing_timer_settings() {
    for (input, secs) in [
        (None, 30),
        (Some("bad"), 30),
        (Some("1"), 5),
        (Some("45"), 45),
    ] {
        assert_eq!(routing_interval(input), Some(Duration::from_secs(secs)));
    }
    assert_eq!(routing_interval(Some("0")), None);
}

fn base_capabilities(managed: bool) -> Vec<&'static str> {
    let mut caps = vec!["heartbeat"];
    if managed {
        caps.extend(["managed-v1", "unlimited-v1", "telemetry-v1", sni::CAP]);
    }
    caps
}
#[test]
fn unlimited_requires_only_managed() {
    for managed in [false, true] {
        let caps = base_capabilities(managed);
        assert_eq!(caps.contains(&"unlimited-v1"), managed);
        assert!(!caps.contains(&"inbound-v2"));
    }
}
impl Agent {
    fn capabilities(&self) -> Vec<&'static str> {
        let mut caps = base_capabilities(self.runtime.is_some());
        if self.runtime.is_some() {
            if !self.dir.as_os_str().is_empty() {
                caps.push("routing-v1");
                caps.push("routing-default-outbound-v1");
                if !self.publisher.is_empty() {
                    caps.push("exit-v1");
                    caps.extend(["inbound-v1", "inbound-v2"]);
                    caps.push("inbound-remove-v1");
                    if std::env::var("RAYDECK_UFW_DISABLE").as_deref() != Ok("1") {
                        caps.push("firewall-v1");
                        caps.push("firewall-whitelist-v1");
                    }
                }
            }
            if self.updater.enabled {
                caps.push("agent-update-v1");
            }
            if !self.publisher.is_empty() {
                caps.push("config-v1");
            }
        }
        if self.core.is_some() {
            caps.push("core-v1");
        }
        caps
    }
    async fn hello(&self, ips: Option<netip::Addresses>) -> Result<(i64, bool)> {
        if let Some(runtime) = &self.runtime {
            let mut guard = runtime.lock().await;
            self.recover_rollback().await?;
            publish::reconcile_specs(&self.db, &mut guard.cfg)?;
            if self.client.enrolled {
                xray::probe(&guard.cfg).await?;
            }
        }
        let mut h = Hello {
            ips,
            agent_version: VERSION,
            major: self.major,
            minor: 4,
            capabilities: self.capabilities(),
            config_version: 0,
            region: self.region.get().cloned().unwrap_or_default(),
        };
        let reply = h
            .exchange(&self.large_hello, async |body| {
                self.client.post("hello", body, 200).await
            })
            .await?;
        let core = self.core.is_some()
            && reply["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "core-v1"));
        let minor = negotiate(&reply, self.major, self.runtime.is_some())?;
        if self.runtime.is_some() {
            self.trace.set_targets(&reply["carrierTraceTargets"]);
            self.sni.set(
                minor >= 4
                    && reply["capabilities"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|v| v == sni::CAP)),
            );
            if reply["sniProbeRequested"] == true {
                self.sni
                    .request(reply["sniProbeRequestedAt"].as_i64().unwrap_or_default());
            }
            self.updater.hello(&reply);
        }
        let firewall = h.capabilities.contains(&"firewall-v1")
            && reply["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "firewall-v1"));
        let whitelist = firewall
            && reply["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "firewall-whitelist-v1"));
        let changed = self.whitelist_enabled.replace(whitelist) != whitelist;
        if self.firewall_enabled.replace(firewall) != firewall || changed {
            // Wait for config before reconciling. An empty placeholder would open restricted ports.
            self.firewall.set(None);
        }
        self.telemetry_enabled.set(
            reply["capabilities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == "telemetry-v1")),
        );
        if self.runtime.is_some() && reply["carrierTraceRequested"] == true {
            self.trace.request();
        }
        self.db.execute(
            "INSERT OR REPLACE INTO registration VALUES(?,?,?)",
            (&self.client.id, minor, now()),
        )?;
        Ok((minor, core))
    }
    async fn tick(&self, managed: &mut Managed) -> Result<()> {
        let (disabled, result) = managed.runtime.tick(&self.db, &managed.cfg).await;
        if disabled {
            // Never wait for the network while holding the Xray lock.
            self.usage_due.notify_one();
        }
        result
    }
    async fn flush(&self) -> Result<()> {
        let _lock = self.sending.lock().await;
        #[derive(serde::Serialize)]
        struct Usage {
            assignment: String,
            period: i64,
            upload: i64,
            download: i64,
            sampled: i64,
            sequence: i64,
            review: bool,
        }
        let batch = self
            .db
            .prepare(
                "SELECT assignment,period,upload,download,sampled,seq,review
  FROM totals WHERE seq>ack ORDER BY assignment,period",
            )?
            .query_map([], |r| {
                Ok(Usage {
                    assignment: r.get(0)?,
                    period: r.get(1)?,
                    upload: r.get(2)?,
                    download: r.get(3)?,
                    sampled: r.get(4)?,
                    sequence: r.get(5)?,
                    review: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for chunk in batch.chunks(128) {
            self.client
                .post("usage", serde_json::to_vec(chunk)?, 204)
                .await?;
            let tx = self.db.unchecked_transaction()?;
            for s in chunk {
                let updated=tx.execute(
 "UPDATE totals SET ack=max(ack,?1) WHERE assignment=?2 AND period=?3 AND seq>=?1",
 params![s.sequence,s.assignment,s.period])?;
                ensure!(updated == 1, "invalid usage acknowledgement");
            }
            tx.commit()?;
        }
        Ok(())
    }
    async fn blocks(&self, acked: &mut HashMap<String, i64>) -> Result<()> {
        let at = now();
        acked.retain(|_, v| *v > at);
        let list=self.db.prepare(
 "SELECT assignment,opened,blocked_until FROM grants WHERE blocked_until>?1 AND (expires=0 OR expires>?1)"
)?.query_map([at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?)))?
.collect::<rusqlite::Result<Vec<_>>>()?;
        let pending: Vec<_> = list
            .into_iter()
            .filter(|(id, _, until)| acked.get(id).is_none_or(|v| v < until))
            .collect();
        for chunk in pending.chunks(128) {
            let out: Vec<_> = chunk
                .iter()
                .map(|(id, o, u)| json!({"assignment":id,"opened":o,"blockedUntil":u}))
                .collect();
            self.client
                .post("blocks", serde_json::to_vec(&out)?, 204)
                .await?;
            for (id, _, until) in chunk {
                acked.insert(id.clone(), *until);
            }
        }
        Ok(())
    }
    async fn session(
        &self,
        ready: &watch::Sender<Option<i64>>,
        core: &watch::Sender<Option<i64>>,
        ips: &mut watch::Receiver<Option<netip::Addresses>>,
    ) -> Result<()> {
        self.firewall_enabled.set(false);
        let mut routing_synced = false;
        loop {
            let reported = ips.borrow_and_update().clone();
            let (minor, enabled) = self.hello(reported).await?;
            let connected = (*core.borrow()).unwrap_or_else(now);
            core.send_replace(enabled.then_some(connected));
            let Some(lock) = &self.runtime else {
                sleep(Duration::from_secs(3)).await;
                continue;
            };
            if !routing_synced {
                routing_synced = self.report_routing(false).await.is_ok();
                if !routing_synced {
                    eprintln!("路由上报失败");
                }
            }
            if ready.borrow().is_none() {
                if self.client.enrolled {
                    transport::atomic("local/connected".as_ref(), b"ready")?;
                }
                self.flush().await?;
            }
            ready.send_if_modified(|v| {
                let changed = *v != Some(minor);
                *v = Some(minor);
                changed
            });
            if !self.publisher.is_empty() && self.sync_config(lock).await.is_err() {
                eprintln!("配置同步失败");
            }
            let data = tokio::select! {
            Ok(())=ips.changed()=>continue,
            result=self.client.post("policies", b"{}".to_vec(),200)=>result?,
            };
            let list: Vec<Policy> = serde_json::from_slice(&data)?;
            ensure!(list.len() <= 128);
            if list.is_empty() {
                continue;
            }
            let results = {
                let Managed { cfg, runtime } = &mut *lock.lock().await;
                runtime.apply(&self.db, cfg, &list, minor).await?
            };
            if minor >= 3 {
                self.flush().await?;
            }
            self.client
                .post("results", serde_json::to_vec(&results)?, 204)
                .await?;
            if results.iter().any(|r| r["applied"] != true) {
                sleep(Duration::from_secs(3)).await;
            }
        }
    }
    async fn run(&self) {
        let (tx, mut rx) = watch::channel(None);
        let (core_tx, core_rx) = watch::channel(None);
        let (ip_tx, mut ips) = watch::channel(None);
        let mut local = interval(Duration::from_secs(5));
        let mut blocks = interval(Duration::from_secs(2));
        let mut reports = interval(Duration::from_secs(900));
        let mut acked = HashMap::new();
        tokio::join!(
            netip::monitor(ip_tx),
            self.core_loop(core_rx),
            self.update_loop(),
            self.trace_loop(tx.subscribe()),
            self.sni_loop(),
            self.firewall_loop(),
            async {
                let Some(period) =
                    routing_interval(std::env::var("RAYDECK_ROUTING_PROBE_SECS").ok().as_deref())
                else {
                    return;
                };
                if self.publisher.is_empty()
                    || self.dir.as_os_str().is_empty()
                    || self.runtime.is_none()
                {
                    return;
                }
                let mut timer = interval(period);
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                timer.tick().await;
                loop {
                    timer.tick().await;
                    let online = tx.borrow().is_some();
                    if online
                        && self.telemetry_enabled.get()
                        && self.report_routing(true).await.is_err()
                    {
                        eprintln!("定时路由上报失败");
                    }
                }
            },
            async {
                loop {
                    if let Err(e) = self.session(&tx, &core_tx, &mut ips).await {
                        eprintln!("同步失败 {e}");
                    }
                    self.sni.set(false);
                    self.firewall.set(None);
                    core_tx.send_replace(None);
                    tx.send_replace(None);
                    sleep(Duration::from_secs(3)).await;
                }
            },
            async {
                if let Some(lock) = &self.runtime {
                    loop {
                        local.tick().await;
                        if self.tick(&mut *lock.lock().await).await.is_err() {
                            eprintln!("本机核对失败");
                        }
                    }
                }
            },
            async {
                loop {
                    tokio::select! {_=rx.changed()=>acked.clear(),_=blocks.tick()=>{}}
                    if rx.borrow().is_some_and(|m| m >= 4) && self.blocks(&mut acked).await.is_err()
                    {
                        eprintln!("封禁上报失败");
                    }
                }
            },
            async {
                loop {
                    tokio::select! {
                        _ = reports.tick() => {}
                        _ = self.usage_due.notified() => {}
                    }
                    if tx.borrow().is_some() && self.flush().await.is_err() {
                        eprintln!("用量上报失败");
                    }
                }
            },
            async {
                if self.client.enrolled {
                    loop {
                        if self.client.renew().await.is_err() {
                            eprintln!("续期失败");
                        }
                        sleep(Duration::from_secs(21600)).await;
                    }
                }
            }
        );
    }
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("-version" | "--version")
    ) {
        println!("{VERSION}");
        return Ok(());
    }
    let a = args(std::env::args().skip(1))?;
    if !a.candidate.is_empty() {
        if let Err(reason) = ports::check(&std::fs::read(a.candidate)?).await {
            print!("{reason}");
            std::process::exit(1)
        }
        return Ok(());
    }
    if a.ports {
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 19085))?;
        return Ok(());
    }
    if a.probe {
        return xray::probe(&Config::load(&a.managed)?).await;
    }
    if a.join {
        return transport::enroll().await;
    }
    let client = Client::load()?;
    let managed = !a.managed.is_empty();
    ensure!(managed || !client.enrolled, "managed config required");
    let db = ledger::open(if managed {
        "local/managed-agent.db"
    } else {
        "local/agent.db"
    })?;
    let cfg = if managed {
        let mut c = Config::load(&a.managed)?;
        publish::reconcile_specs(&db, &mut c)?;
        ledger::bindings(&db, &c)?;
        Some(c)
    } else {
        None
    };
    let dir: std::path::PathBuf = std::env::var_os("RAYDECK_CONFIG_DIR")
        .unwrap_or_default()
        .into();
    Agent {
        large_hello: Default::default(),
        region: geo::start(std::env::var("RAYDECK_GEO_DISABLE").as_deref().ok()),
        core: cfg.as_ref().and_then(|c| core::Core::load(c, &dir)),
        db,
        client,
        publisher: a.publisher,
        dir,
        major: a.major,
        runtime: cfg.map(|cfg| {
            Mutex::new(Managed {
                cfg,
                runtime: Default::default(),
            })
        }),
        firewall_enabled: Default::default(),
        whitelist_enabled: Default::default(),
        firewall: Default::default(),
        telemetry_enabled: Default::default(),
        telemetry: Default::default(),
        trace: Default::default(),
        sni: Default::default(),
        updater: self_update::Trigger::new(),
        sending: Default::default(),
        usage_due: Default::default(),
    }
    .run()
    .await;
    Ok(())
}
#[cfg(test)]
mod tests;
