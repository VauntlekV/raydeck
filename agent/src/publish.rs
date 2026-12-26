use crate::{Agent, Managed, inbound, ports, routing, xray};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex, time::timeout};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Release {
    version: i64,
    body: String,
    probe_requested: bool,
    carrier_trace_requested: bool,
    sni_probe_requested: bool,
    sni_probe_requested_at: i64,
    firewall_takeovers: Vec<crate::firewall::Takeover>,
    firewall_policies: Vec<crate::firewall::PortPolicy>,
    inbound: Option<inbound::Edit>,
    remove_inbound: Option<String>,
    routing: Option<routing::Sync>,
    exit_sync: Option<crate::exits::Sync>,
}
// Only terminal outcomes get a receipt. An error leaves the version pending.
enum Outcome {
    Applied,
    Rejected(String),
}
fn published_work(
    result: &Result<Outcome>,
    previous: Option<crate::firewall::Work>,
    work: crate::firewall::Work,
) -> Option<crate::firewall::Work> {
    if matches!(result, Ok(Outcome::Applied)) {
        Some(work)
    } else {
        previous
    }
}

#[test]
fn failed_publication_keeps_previous_policy() {
    use crate::firewall::{Trigger, Work};
    let trigger = Trigger::default();
    let work = |restricted| Work {
        policies: serde_json::from_value(
            json!([{"port":443,"protocol":"tcp","restricted":restricted}]),
        )
        .unwrap(),
        ..Default::default()
    };
    trigger.set(Some(work(true)));
    for result in [
        Ok(Outcome::Rejected(String::new())),
        Err(anyhow::anyhow!("error")),
        Ok(Outcome::Applied),
    ] {
        let previous = trigger.pause();
        assert!(previous == Some(work(true)));
        trigger.set(published_work(&result, previous, work(false)));
    }
    assert!(trigger.pause() == Some(work(false)));
}

async fn hook(script: &str, version: i64, body: &[u8]) -> Result<Outcome> {
    let mut child = Command::new(script)
        .arg(version.to_string())
        .env(
            "RAYDECK_PORT_CHECK",
            format!("/proc/{}/exe", std::process::id()),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().context("missing publisher input")?;
    let (write, output) = tokio::join!(
        async move { input.write_all(body).await },
        child.wait_with_output()
    );
    let output = output?;
    if !output.status.success() {
        return Ok(Outcome::Rejected(
            String::from_utf8(output.stdout).unwrap_or_default(),
        ));
    }
    write?;
    Ok(Outcome::Applied)
}
pub(crate) fn store_flow(db: &Connection, tag: &str, flow: &str) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO inbound_flows VALUES(?,?) ON CONFLICT(tag) DO UPDATE SET flow=excluded.flow",
        (tag, flow),
    )?;
    tx.execute("UPDATE managed_clients SET inbound=json_set(inbound,'$.flow',?) WHERE json_extract(inbound,'$.tag')=?",(flow,tag))?;
    tx.commit()?;
    Ok(())
}
impl Agent {
    fn read_config(&self) -> Result<Value> {
        ensure!(!self.dir.as_os_str().is_empty());
        Ok(serde_json::from_slice(&fs::read(
            self.dir.join("config.json"),
        )?)?)
    }
    pub async fn report_routing(&self, periodic: bool) -> Result<()> {
        if self.publisher.is_empty() || self.dir.as_os_str().is_empty() {
            return Ok(());
        }
        let mut telemetry = self.telemetry.lock().await;
        let guard = self
            .runtime
            .as_ref()
            .context("missing runtime")?
            .lock()
            .await;
        let root = self.read_config()?;
        let custom = routing::has_custom(&root)?;
        if periodic && !custom {
            *telemetry = Default::default();
            return Ok(());
        }
        let enabled = self.telemetry_enabled.get();
        let counters = if custom && enabled {
            xray::Runtime::outbound_counters(&guard.cfg).await.ok()
        } else {
            None
        };
        drop(guard);
        let hash: String = self.db.query_row(
            "SELECT coalesce((SELECT applied_hash FROM managed_routing WHERE id=1),'')",
            [],
            |r| r.get(0),
        )?;
        let report = routing::inspect(
            &root,
            &hash,
            enabled.then_some(&mut *telemetry),
            counters.as_ref(),
        )
        .await?;
        drop(telemetry);
        self.client
            .post("routing-status", serde_json::to_vec(&report)?, 204)
            .await?;
        Ok(())
    }
    pub async fn recover_rollback(&self) -> Result<()> {
        if self.publisher.is_empty()
            || self.dir.as_os_str().is_empty()
            || !self.dir.join("rollback.json").try_exists()?
        {
            return Ok(());
        }
        self.firewall.set(None);
        let status = timeout(
            Duration::from_secs(30),
            Command::new(&self.publisher)
                .arg("recover")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await??;
        ensure!(status.success(), "rollback recovery failed");
        ensure!(
            !self.dir.join("rollback.json").try_exists()?,
            "rollback marker remained after recovery"
        );
        // The next config response supplies policies for the recovered listeners.
        Ok(())
    }
    async fn run_hook(&self, version: i64, body: &[u8]) -> Result<Outcome> {
        if matches!(self.dir.join("rollback.json").try_exists(), Ok(false))
            && let Err(reason) = ports::check(body).await
        {
            return Ok(Outcome::Rejected(reason));
        }
        self.firewall.set(None);
        hook(&self.publisher, version, body).await
    }
    async fn publish(&self, m: &mut Managed, v: &Release) -> Result<Outcome> {
        self.recover_rollback().await?;
        let db = &self.db;
        let previous: String = if v.routing.is_some() {
            db.query_row(
                "SELECT coalesce((SELECT outbound_tags FROM managed_routing WHERE id=1),'[]')",
                [],
                |r| r.get(0),
            )?
        } else {
            String::new()
        };
        let full = v.routing.is_none()
            && v.inbound.is_none()
            && v.remove_inbound.is_none()
            && v.exit_sync.is_none();
        let mut exit_tags = None;
        let mut root = if full {
            Value::Null
        } else {
            self.read_config()?
        };
        let mut change = None;
        let mut absent = false;
        let mut prepare = || -> Result<Vec<u8>> {
            if full {
                return Ok(v.body.as_bytes().to_vec());
            }
            ensure!(v.body.is_empty());
            if let Some(sync) = &v.exit_sync {
                ensure!(v.routing.is_none() && v.inbound.is_none() && v.remove_inbound.is_none());
                let (ins, outs, prev): (String, String, Option<String>) = db.query_row(
                    "SELECT coalesce(inbound_tags,'[]'),coalesce(outbound_tags,'[]'),prev_domain_strategy FROM (SELECT 1) LEFT JOIN managed_exits_state ON id=1",
                    [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
                )?;
                exit_tags = Some(sync.patch(
                    &mut root,
                    &serde_json::from_str::<Vec<String>>(&ins)?,
                    &serde_json::from_str::<Vec<String>>(&outs)?,
                    prev.as_deref(),
                )?);
            } else if let Some(tag) = &v.remove_inbound {
                ensure!(v.routing.is_none() && v.inbound.is_none());
                absent = !inbound::remove(&mut root, tag, &m.cfg.inbounds)?;
            } else if let Some(spec) = &v.routing {
                ensure!(v.inbound.is_none());
                let tags: Option<Vec<String>> = serde_json::from_str(&previous)?;
                spec.patch(&mut root, &tags.unwrap_or_default())?;
            } else if let Some(edit) = &v.inbound {
                let (index, allowed) = m
                    .cfg
                    .inbounds
                    .iter()
                    .enumerate()
                    .find(|(_, i)| i.tag == edit.tag)
                    .context("unapproved inbound")?;
                let flow = edit.patch(&mut root, allowed, m.cfg.port)?;
                if flow != allowed.flow {
                    change = Some((index, flow));
                }
            }
            Ok(serde_json::to_vec(&root)?)
        };
        let body = match prepare() {
            Ok(body) => body,
            Err(e) => {
                // Arbitrary configuration errors may include values from the submitted body.
                let reason = match e.to_string().as_str() {
                    "invalid exit credential" | "invalid SOCKS credential" => {
                        "invalid exit credential"
                    }
                    "invalid exit strategy" => "invalid exit strategy",
                    "invalid exit protocol" => "invalid exit protocol",
                    _ => "invalid configuration or local state",
                };
                eprintln!("configuration {} preparation failed: {reason}", v.version);
                return Ok(Outcome::Rejected(String::new()));
            }
        };
        m.runtime.tick(db, &m.cfg).await?;
        if absent && let Some(tag) = &v.remove_inbound {
            if !xray::Runtime::inbound_present(&m.cfg, tag).await? {
                return Ok(Outcome::Applied);
            }
            if !m.cfg.inbounds.iter().any(|i| i.tag == *tag) {
                return Ok(Outcome::Rejected(String::new()));
            }
        }
        let result = timeout(Duration::from_secs(30), self.run_hook(v.version, &body)).await;
        if !matches!(result, Ok(Ok(Outcome::Applied))) {
            if self.dir.join("rollback.json").try_exists()? {
                anyhow::bail!("rollback recovery pending");
            }
            let _ = m.runtime.tick(db, &m.cfg).await;
            return result?;
        }
        if let Some(tag) = &v.remove_inbound {
            ensure!(
                !xray::Runtime::inbound_present(&m.cfg, tag).await?,
                "inbound still running"
            );
        }
        if let Some(spec) = &v.routing {
            db.execute(
                "INSERT OR REPLACE INTO managed_routing VALUES(1,?,?)",
                (serde_json::to_string(&spec.tags())?, &spec.hash),
            )?;
        } else if let (Some(sync), Some((ins, outs, prev))) = (&v.exit_sync, exit_tags) {
            db.execute(
                "INSERT OR REPLACE INTO managed_exits_state VALUES(1,?,?,?,?)",
                (
                    serde_json::to_string(&ins)?,
                    serde_json::to_string(&outs)?,
                    &sync.hash,
                    prev,
                ),
            )?;
        } else if full {
            db.execute_batch("DELETE FROM managed_routing; DELETE FROM managed_exits_state;")?;
        }
        if let Some((index, flow)) = change {
            let tag = &m.cfg.inbounds[index].tag;
            xray::Runtime::stop_old(db, &m.cfg, tag).await?;
            store_flow(db, tag, &flow)?;
            m.cfg.inbounds[index].flow = flow;
        }
        m.runtime.tick(db, &m.cfg).await?;
        Ok(Outcome::Applied)
    }
    pub async fn sync_config(&self, lock: &Mutex<Managed>) -> Result<()> {
        let (body, errors) = self.client.config().await?;
        let mut v: Release = serde_json::from_slice(&body)?;
        let work = crate::firewall::Work {
            takeovers: std::mem::take(&mut v.firewall_takeovers),
            policies: if self.whitelist_enabled.get() {
                std::mem::take(&mut v.firewall_policies)
            } else {
                vec![]
            },
        };
        if v.sni_probe_requested {
            self.sni.request(v.sni_probe_requested_at);
        }
        if v.carrier_trace_requested {
            self.trace.request();
        }
        if v.version == 0 {
            if self.firewall_enabled.get() {
                self.firewall.set(Some(work));
            }
            if v.probe_requested {
                self.report_routing(false).await?;
            }
            return Ok(());
        }
        let previous = self.firewall.pause();
        let result = self.publish(&mut *lock.lock().await, &v).await;
        if self.firewall_enabled.get()
            && matches!(self.dir.join("rollback.json").try_exists(), Ok(false))
        {
            self.firewall.set(published_work(&result, previous, work));
        }
        let result = result?;
        let applied = matches!(result, Outcome::Applied);
        let mut receipt = json!({"version":v.version,"applied":applied});
        if errors
            && let Outcome::Rejected(reason) = result
            && ports::valid(&reason)
        {
            receipt["portError"] = json!(reason);
        }
        self.client
            .post("config", serde_json::to_vec(&receipt)?, 204)
            .await?;
        if applied || v.probe_requested {
            self.report_routing(false).await?;
        }
        ensure!(applied, "configuration rejected");
        Ok(())
    }
}
