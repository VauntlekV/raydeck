use crate::ledger::{Config, Inbound};
use crate::{Agent, Managed, inbound, ports, routing, xray};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, sync::Mutex, time::timeout};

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

fn finish_hook(
    result: Result<Outcome>,
    dir: &std::path::Path,
    pending: Option<&std::path::Path>,
    certificate: Option<(&str, inbound::certs::Change)>,
) -> Result<Outcome> {
    if matches!(result, Ok(Outcome::Applied)) {
        if let Some((tag, change)) = certificate {
            change.apply(dir, tag)?;
        }
    } else {
        ensure!(
            !dir.join("rollback.json").try_exists()?,
            "rollback recovery pending"
        );
        if let (Ok(Outcome::Rejected(_)), Some(path)) = (&result, pending) {
            fs::remove_file(path)?;
        }
    }
    result
}

#[test]
fn retain_intent_until_definitive_rejection() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let pending = dir.path().join("pending-specs.json");
    let rollback = dir.path().join("rollback.json");
    fs::write(&pending, "{}")?;
    let finish = |result| finish_hook(result, dir.path(), Some(&pending), None);
    assert!(finish(Err(anyhow::anyhow!("timeout"))).is_err());
    assert!(pending.exists());
    fs::write(&rollback, "{}")?;
    assert!(finish(Ok(Outcome::Rejected(String::new()))).is_err());
    assert!(pending.exists());
    fs::remove_file(rollback)?;
    finish(Ok(Outcome::Rejected(String::new())))?;
    assert!(!pending.exists());
    Ok(())
}

#[tokio::test]
async fn dynamic_inbound_publication_and_recovery() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let (dir, db, mut cfg, mut policy) = crate::tests::fixture()?;
    cfg.config_dir = dir.path().into();
    let mut restarted = cfg.clone();
    policy.tag = "ChunChuan".into();
    let mut root = json!({"api":{"tag":"control"},"inbounds":[]});
    assert!(approved_inbound(&cfg, &policy.tag, &root, false).is_err());
    for tag in ["control", "api", "raydeck-exit-in:foo", "bad tag"] {
        assert!(approved_inbound(&cfg, tag, &root, true).is_err());
    }
    let (index, allowed) = approved_inbound(&cfg, &policy.tag, &root, true)?;
    assert_eq!(index, None);
    let edit: inbound::Edit = serde_json::from_value(json!({
        "tag":policy.tag,"host":"demo.invalid","port":443,"protocol":"vmess"
    }))?;
    let mut unmanaged = json!({"inbounds":[{"tag":policy.tag,"protocol":"vmess","settings":{"clients":[{"id":"static"}]}}]});
    let original = unmanaged.clone();
    assert!(
        edit.patch(&mut unmanaged, &allowed, cfg.port, dir.path())
            .is_err()
    );
    assert_eq!(unmanaged, original);
    let (next, _) = edit.patch(&mut root, &allowed, cfg.port, dir.path())?;
    let body = serde_json::to_vec(&root)?;
    let script = dir.path().join("publish");
    fs::write(&script, "#!/bin/sh\ncat > \"${0%/*}/config.json\"\n")?;
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700))?;
    assert!(matches!(
        hook(script.to_str().unwrap(), 1, &body).await?,
        Outcome::Applied
    ));
    assert_eq!(fs::read(dir.path().join("config.json"))?, body);
    assert_eq!(root["inbounds"][0]["tag"], policy.tag);
    apply_spec(&db, &mut cfg, index, next.clone())?;
    assert_eq!(cfg.inbound(&policy)?, &next);
    let protocol: String = db.query_row(
        "SELECT protocol FROM inbound_specs WHERE tag=?",
        [&policy.tag],
        |r| r.get(0),
    )?;
    assert_eq!(protocol, "vmess");
    let mut recovered = restarted.clone();
    db.execute("DELETE FROM inbound_specs WHERE tag=?", [&policy.tag])?;
    let pending = dir.path().join("pending-specs.json");
    fs::write(
        &pending,
        serde_json::to_vec(&PendingSpecs {
            version: 1,
            config_sha256: config_hash(&body),
            changes: vec![next.clone()],
        })?,
    )?;
    reconcile_specs(&db, &mut recovered)?;
    assert!(!pending.exists());
    assert_eq!(recovered.inbound(&policy)?, &next);
    let mut root = reconcile_specs(&db, &mut restarted)?;
    assert_eq!(restarted.inbound(&policy)?, &next);
    assert!(inbound::remove(
        &mut root,
        &policy.tag,
        &restarted.inbounds
    )?);
    Ok(())
}

#[tokio::test]
async fn certificates_follow_hook_outcome() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let dir = dir.path();
    let crt = dir.join("certs/61.crt");
    let key = dir.join("certs/61.key");
    let allowed = Inbound {
        tag: "a".into(),
        ..Default::default()
    };
    let mut root = json!({"inbounds":[]});
    let mut spec = json!({"tag":"a","host":"demo.invalid","port":443,"sni":"demo.invalid","tlsCertMode":"self_signed"});
    let patch = |root: &mut Value, spec: &Value| -> Result<_> {
        serde_json::from_value::<inbound::Edit>(spec.clone())?.patch(root, &allowed, 19085, dir)
    };
    for mode in ["reality", "plain", "files", "shadowsocks"] {
        let (_, change) = patch(&mut root, &spec)?;
        assert!(!crt.exists() && !key.exists());
        change.apply(dir, "a")?;
        let old = [fs::read(&crt)?, fs::read(&key)?];
        spec["sni"] = json!("changed.invalid");
        let mut candidate = root.clone();
        let (_, renew) = patch(&mut candidate, &spec)?;
        let result = hook("/bin/false", 1, &serde_json::to_vec(&candidate)?).await;
        let rejected = finish_hook(result, dir, None, Some(("a", renew)))?;
        assert!(matches!(rejected, Outcome::Rejected(_)));
        assert!(old == [fs::read(&crt)?, fs::read(&key)?]);
        spec["sni"] = json!("demo.invalid");
        let mut next = json!({"tag":"a","host":"demo.invalid","port":443});
        match mode {
            "files" => {
                next["tlsCertMode"] = json!("files");
                next["sni"] = spec["sni"].clone();
                next["tlsCertFile"] = json!("/external.crt");
                next["tlsKeyFile"] = json!("/external.key");
            }
            "reality" => {
                use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
                next["sni"] = spec["sni"].clone();
                next["privateKey"] = json!(URL_SAFE_NO_PAD.encode([3; 32]));
                next["publicKey"] = json!(URL_SAFE_NO_PAD.encode(x25519_dalek::x25519(
                    [3; 32],
                    x25519_dalek::X25519_BASEPOINT_BYTES
                )));
            }
            "shadowsocks" => {
                next["protocol"] = json!("shadowsocks");
                next["ssMethod"] = json!("aes-128-gcm");
            }
            _ => (),
        }
        let (_, change) = patch(&mut root, &next)?;
        let stream = &root["inbounds"][0]["streamSettings"];
        if mode == "files" {
            assert_eq!(
                stream["tlsSettings"]["certificates"],
                json!([{"certificateFile":"/external.crt","keyFile":"/external.key"}])
            );
        } else {
            assert!(stream.get("tlsSettings").is_none());
        }
        assert!(!root.to_string().contains("PRIVATE KEY"));
        assert!(old == [fs::read(&crt)?, fs::read(&key)?]);
        finish_hook(Ok(Outcome::Applied), dir, None, Some(("a", change)))?;
        assert!(!crt.exists() && !key.exists());
    }
    Ok(())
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
    let mut child = crate::core::xray_hook(script)
        .await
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
fn from_config(i: &mut Inbound, root: &Value) {
    let Some(entry) = root["inbounds"]
        .as_array()
        .and_then(|list| list.iter().find(|v| v["tag"] == i.tag))
    else {
        return;
    };
    let Some(proto) = entry["protocol"].as_str() else {
        return;
    };
    // Legacy AEAD stores the cipher on each account, not in settings.method.
    if proto == "shadowsocks"
        && let Some(method) = entry["settings"]["method"]
            .as_str()
            .filter(|m| !m.is_empty())
    {
        i.method = method.to_owned();
    } else if proto != "shadowsocks" || i.protocol != proto || inbound::cipher(&i.method).is_none()
    {
        i.method.clear();
    }
    i.protocol = proto.to_owned();
    let network = entry["streamSettings"]["network"]
        .as_str()
        .unwrap_or_default();
    if proto != "vless" || !matches!(network, "" | "tcp" | "raw") {
        i.flow.clear();
    }
}

#[derive(serde::Serialize, Deserialize)]
struct PendingSpecs {
    version: i64,
    config_sha256: String,
    changes: Vec<Inbound>,
}

fn config_hash(body: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, body)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn dynamic_inbound(tag: String) -> Inbound {
    Inbound {
        tag,
        exit: "direct".into(),
        ..Default::default()
    }
}

fn approved_inbound(
    c: &Config,
    tag: &str,
    root: &Value,
    dynamic: bool,
) -> Result<(Option<usize>, Inbound)> {
    if let Some(index) = c.inbounds.iter().position(|i| i.tag == tag) {
        return Ok((Some(index), c.inbounds[index].clone()));
    }
    ensure!(dynamic, "unapproved inbound");
    ensure!(inbound::valid_tag(tag, root), "invalid inbound tag");
    Ok((None, dynamic_inbound(tag.into())))
}

fn apply_spec(db: &Connection, c: &mut Config, index: Option<usize>, next: Inbound) -> Result<()> {
    store_spec(db, &next)?;
    if let Some(index) = index.or_else(|| c.inbounds.iter().position(|i| i.tag == next.tag)) {
        c.inbounds[index] = next;
    } else {
        c.inbounds.push(next);
    }
    Ok(())
}

pub fn reconcile_specs(db: &Connection, c: &mut Config) -> Result<Value> {
    let dir = &c.config_dir;
    let mut root = Value::Null;
    if !dir.as_os_str().is_empty() && !dir.join("rollback.json").try_exists()? {
        let path = dir.join("config.json");
        let pending = dir.join("pending-specs.json");
        let bytes = path.try_exists()?.then(|| fs::read(path)).transpose()?;
        if let Some(body) = &bytes {
            root = serde_json::from_slice(body)?;
        }
        if pending.try_exists()? {
            if let Some(body) = &bytes {
                let intent: PendingSpecs = serde_json::from_slice(&fs::read(&pending)?)?;
                if intent.config_sha256 == config_hash(body) {
                    for next in intent.changes {
                        store_spec(db, &next)?;
                    }
                }
            }
            fs::remove_file(pending)?;
        }
    }
    if !dir.as_os_str().is_empty() {
        let mut tags = db.prepare(
            "SELECT tag FROM inbound_specs UNION
             SELECT DISTINCT json_extract(inbound,'$.tag') FROM managed_clients
             WHERE json_extract(inbound,'$.tag') IS NOT NULL ORDER BY 1",
        )?;
        for tag in tags.query_map([], |row| row.get::<_, String>(0))? {
            let tag = tag?;
            if inbound::valid_tag(&tag, &root) && !c.inbounds.iter().any(|i| i.tag == tag) {
                c.inbounds.push(dynamic_inbound(tag));
            }
        }
    }
    let mut specs = db.prepare(
        "SELECT s.protocol,s.method,f.flow FROM (SELECT ? AS tag) t
        LEFT JOIN inbound_specs s USING(tag) LEFT JOIN inbound_flows f USING(tag)",
    )?;
    for i in &mut c.inbounds {
        let (protocol, method, flow): (Option<String>, Option<String>, Option<String>) =
            specs.query_row([&i.tag], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        let mut next = i.clone();
        if let Some(p) = &protocol {
            next.protocol.clone_from(p);
        }
        if let Some(m) = &method {
            next.method.clone_from(m);
        }
        if let Some(f) = &flow {
            next.flow.clone_from(f);
        }
        from_config(&mut next, &root);
        if next.protocol.is_empty() {
            next.protocol = "vless".into();
        }
        if protocol.as_ref() != Some(&next.protocol)
            || method.as_ref() != Some(&next.method)
            || flow.as_ref() != Some(&next.flow)
        {
            store_spec(db, &next)?;
        }
        *i = next;
    }
    Ok(root)
}
pub(crate) fn store_spec(db: &Connection, i: &Inbound) -> Result<()> {
    let (tag, flow) = (&i.tag, &i.flow);
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO inbound_flows VALUES(?,?) ON CONFLICT(tag) DO UPDATE SET flow=excluded.flow",
        (tag, flow),
    )?;
    tx.execute("INSERT INTO inbound_specs VALUES(?,?,?) ON CONFLICT(tag) DO UPDATE SET protocol=excluded.protocol,method=excluded.method",(tag,&i.protocol,&i.method))?;
    tx.execute("UPDATE managed_clients SET inbound=json_set(inbound,'$.flow',?,'$.protocol',?,'$.method',?) WHERE json_extract(inbound,'$.tag')=?",(flow,&i.protocol,&i.method,tag))?;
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
        let status = timeout(Duration::from_secs(30), async {
            crate::core::xray_hook(&self.publisher)
                .await
                .arg("recover")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status()
                .await
        })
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
        let mut root = reconcile_specs(db, &mut m.cfg)?;
        let mut routing_prev = None;
        let full = v.routing.is_none()
            && v.inbound.is_none()
            && v.remove_inbound.is_none()
            && v.exit_sync.is_none();
        let mut exit_tags = None;
        if !full {
            ensure!(!root.is_null(), "missing configuration");
        }
        let mut changes = Vec::new();
        let mut certificate = None;
        let mut absent = false;
        let mut prepare = || -> Result<Vec<u8>> {
            if full {
                let config: Value = serde_json::from_str(&v.body)?;
                for (index, allowed) in m.cfg.inbounds.iter().enumerate() {
                    let mut next = allowed.clone();
                    from_config(&mut next, &config);
                    if &next != allowed {
                        changes.push((Some(index), next));
                    }
                }
                return Ok(v.body.as_bytes().to_vec());
            }
            ensure!(v.body.is_empty());
            if let Some(sync) = &v.exit_sync {
                ensure!(v.routing.is_none() && v.inbound.is_none() && v.remove_inbound.is_none());
                let (ins, outs, prev, routing): (String, String, Option<String>, Option<String>) = db.query_row(
                    "SELECT coalesce(inbound_tags,'[]'),coalesce(outbound_tags,'[]'),prev_domain_strategy,(SELECT prev_domain_strategy FROM managed_routing WHERE id=1) FROM (SELECT 1) LEFT JOIN managed_exits_state ON id=1",
                    [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
                )?;
                exit_tags = Some(sync.patch(
                    &mut root,
                    &serde_json::from_str::<Vec<String>>(&ins)?,
                    &serde_json::from_str::<Vec<String>>(&outs)?,
                    prev.as_deref(),
                    routing.as_deref(),
                )?);
            } else if let Some(tag) = &v.remove_inbound {
                ensure!(v.routing.is_none() && v.inbound.is_none());
                absent = !inbound::remove(&mut root, tag, &m.cfg.inbounds)?;
            } else if let Some(spec) = &v.routing {
                ensure!(v.inbound.is_none());
                let (previous, prev, exits): (String, Option<String>, Option<String>) = db.query_row(
                    "SELECT coalesce(outbound_tags,'[]'),prev_domain_strategy,(SELECT prev_domain_strategy FROM managed_exits_state WHERE id=1) FROM (SELECT 1) LEFT JOIN managed_routing ON id=1",
                    [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
                )?;
                let tags: Option<Vec<String>> = serde_json::from_str(&previous)?;
                routing_prev = spec.patch(
                    &mut root,
                    &tags.unwrap_or_default(),
                    prev.as_deref(),
                    exits.as_deref(),
                )?;
            } else if let Some(edit) = &v.inbound {
                let (index, allowed) = approved_inbound(
                    &m.cfg,
                    &edit.tag,
                    &root,
                    !self.dir.as_os_str().is_empty() && !self.publisher.is_empty(),
                )?;
                let (next, change) = edit.patch(&mut root, &allowed, m.cfg.port, &self.dir)?;
                certificate = Some((edit.tag.as_str(), change));
                if index.is_none() || next != allowed {
                    changes.push((index, next));
                }
            }
            Ok(serde_json::to_vec(&root)?)
        };
        let body = match prepare() {
            Ok(body) => body,
            Err(e) => {
                // Arbitrary configuration errors may include values from the submitted body.
                let message = e.to_string();
                let reason = match message.as_str() {
                    "invalid exit credential" | "invalid SOCKS credential" => {
                        "invalid exit credential"
                    }
                    reason @ ("invalid exit strategy"
                    | "invalid exit protocol"
                    | "unapproved inbound"
                    | "invalid inbound tag"
                    | "missing private key"
                    | "missing decryption"
                    | "duplicate inbound"
                    | "unknown inbound") => reason,
                    _ => "invalid configuration or local state",
                };
                eprintln!("configuration {} preparation failed: {reason}", v.version);
                return Ok(Outcome::Rejected(String::new()));
            }
        };
        // A retried, already applied release also restores per-user AEAD methods and VLESS flow.
        if v.inbound.is_some()
            && !changes.is_empty()
            && fs::read_to_string(self.dir.join("applied"))
                .is_ok_and(|s| s.trim() == v.version.to_string())
            && fs::read(self.dir.join("config.json"))? == body
        {
            for (index, next) in changes.drain(..) {
                apply_spec(db, &mut m.cfg, index, next)?;
            }
        }
        self.tick(m).await?;
        if absent && let Some(tag) = &v.remove_inbound {
            if !xray::Runtime::inbound_present(&m.cfg, tag).await? {
                if m.cfg.inbounds.iter().any(|i| i.tag == *tag) {
                    inbound::certs::remove(&self.dir, tag)?;
                }
                return Ok(Outcome::Applied);
            }
            if !m.cfg.inbounds.iter().any(|i| i.tag == *tag) {
                return Ok(Outcome::Rejected(String::new()));
            }
        }
        let pending = self.dir.join("pending-specs.json");
        let staged = !changes.is_empty();
        if staged {
            let intent = PendingSpecs {
                version: v.version,
                config_sha256: config_hash(&body),
                changes: changes.iter().map(|(_, i)| i.clone()).collect(),
            };
            crate::transport::atomic(&pending, &serde_json::to_vec(&intent)?)?;
        }
        let result = timeout(Duration::from_secs(30), self.run_hook(v.version, &body))
            .await
            .unwrap_or_else(|e| Err(e.into()));
        let applied = matches!(result, Ok(Outcome::Applied));
        let outcome = finish_hook(
            result,
            &self.dir,
            staged.then_some(pending.as_path()),
            certificate,
        );
        if !applied {
            if !self.dir.join("rollback.json").try_exists()? {
                let _ = self.tick(m).await;
            }
            return outcome;
        }
        outcome?;
        if let Some(tag) = &v.remove_inbound {
            ensure!(
                !xray::Runtime::inbound_present(&m.cfg, tag).await?,
                "inbound still running"
            );
            inbound::certs::remove(&self.dir, tag)?;
        }
        if let Some(spec) = &v.routing {
            db.execute(
                "INSERT OR REPLACE INTO managed_routing VALUES(1,?,?,?)",
                (
                    serde_json::to_string(&spec.tags())?,
                    &spec.hash,
                    routing_prev,
                ),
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
        for (index, next) in changes {
            xray::Runtime::stop_old(db, &m.cfg, &next.tag).await?;
            apply_spec(db, &mut m.cfg, index, next)?;
        }
        if staged {
            fs::remove_file(pending)?;
        }
        self.tick(m).await?;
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
