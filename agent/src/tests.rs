use super::*;
use ledger::Sample;

#[test]
fn hello_region_is_optional() {
    let mut hello = Hello {
        ips: None,
        agent_version: VERSION,
        major: 1,
        minor: 4,
        capabilities: vec!["heartbeat"],
        config_version: 0,
        region: String::new(),
    };
    assert_eq!(
        json!(hello),
        json!({"agentVersion":VERSION,"major":1,"minor":4,"capabilities":["heartbeat"],"configVersion":0})
    );
    hello.region = "日本东京".into();
    assert_eq!(json!(hello)["region"], "日本东京");
}

pub(super) fn fixture() -> Result<(tempfile::TempDir, Connection, Config, Policy)> {
    let dir = tempfile::tempdir()?;
    let db = ledger::open(dir.path().join("test.db").to_str().unwrap())?;
    let c = serde_json::from_str(include_str!("../../configs/managed-xray.example.json"))?;
    let p = Policy {
        assignment: "demo".into(),
        tag: "demo-in".into(),
        exit: "direct".into(),
        version: 1,
        opened: 1000,
        expires: 5_000_000_000,
        quota: 100,
        ip_limit: 1,
        ..Default::default()
    };
    Ok((dir, db, c, p))
}
#[tokio::test]
async fn removed_inbound_requires_live_xray_verification() -> Result<()> {
    let (dir, db, mut c, mut p) = fixture()?;
    c.config_dir = dir.path().to_owned();
    let path = dir.path().join("config.json");
    std::fs::write(&path, br#"{"inbounds":[]}"#)?;
    let mut runtime = xray::Runtime::default();
    let results = runtime.apply(&db, &c, std::slice::from_ref(&p), 4).await?;
    assert_eq!(results[0]["applied"], false);
    assert!(runtime.tick(&db, &c).await.1.is_err());
    // Without live Xray confirmation, even a revoked policy must NOT be ACKed.
    p.version += 1;
    p.revoked = true;
    let results = runtime.apply(&db, &c, std::slice::from_ref(&p), 4).await?;
    assert_eq!(results[0]["applied"], false);
    assert!(runtime.tick(&db, &c).await.1.is_err());
    assert!(xray::Runtime::inbound_present(&c, &p.tag).await.is_err());
    assert_eq!(ledger::bindings(&db, &c)?[0].policy, p);
    std::fs::write(path, b"invalid")?;
    assert!(runtime.tick(&db, &c).await.1.is_err());
    Ok(())
}

#[test]
fn cli_and_versions() -> Result<()> {
    let a = args(
        [
            "-major=2",
            "-managed-xray",
            "file",
            "-enroll=false",
            "-check-ports",
            "true",
        ]
        .into_iter()
        .map(String::from),
    )?;
    assert!(a.ports && !a.join && a.major == 2 && a.managed == "file");
    let v = json!({"major":1,"minor":4,"capabilities":["managed-v1"]});
    assert_eq!(negotiate(&v, 1, true)?, 4);
    assert!(negotiate(&v, 2, true).is_err());
    assert!(negotiate(&json!({"major":1,"minor":4}), 1, true).is_err());
    Ok(())
}
#[test]
fn duplicate_and_revocation() -> Result<()> {
    let (_dir, db, c, mut p) = fixture()?;
    p.install(&db, &c)?;
    let key = ledger::bindings(&db, &c)?[0].uuid.clone();
    p.install(&db, &c)?;
    p.paused = true;
    assert!(p.install(&db, &c).is_err());
    p.version += 1;
    p.install(&db, &c)?;
    assert!(!p.enabled(&db, 2000, &[])?);
    assert_eq!(ledger::bindings(&db, &c)?[0].uuid, key);
    p.revoked = true;
    p.version += 1;
    p.install(&db, &c)?;
    p.assignment = "unseen".into();
    p.install(&db, &c)?;
    p.install(&db, &c)?;
    p.revoked = false;
    p.version += 1;
    assert!(p.install(&db, &c).is_err());
    p.assignment = "demo".into();
    assert!(p.install(&db, &c).is_err());
    Ok(())
}
#[test]
fn unlimited_policy() -> Result<()> {
    let (_dir, db, c, mut p) = fixture()?;
    p.expires = 0;
    p.quota = 0;
    p.install(&db, &c)?;
    p.record(
        &db,
        &Sample {
            at: 1200,
            generation: "a".into(),
            counts: Some((60, 40)),
            ips: vec![],
        },
        &mut HashMap::new(),
    )?;
    assert!(p.enabled(&db, 1500, &[])?);
    assert!(p.enabled(&db, 6_000_000_000, &[])?);
    assert_eq!(
        db.query_row(
            "SELECT upload+download FROM totals WHERE review=0",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        100
    );
    for (quota, limit, allowed) in [
        (0, 0, false),
        (0, 100, false),
        (0, 101, true),
        (50, -1, true),
        (50, 0, false),
    ] {
        p.version += 1;
        p.quota = quota;
        p.override_start = p.opened;
        p.override_bytes = limit;
        p.install(&db, &c)?;
        assert_eq!(p.enabled(&db, 1500, &[])?, allowed);
        assert!(p.enabled(&db, 3_000_000_000, &[])?);
    }
    p.version += 1;
    p.override_bytes = -2;
    assert!(p.install(&db, &c).is_err());
    p.override_start = 0;
    p.override_bytes = -1;
    assert!(p.install(&db, &c).is_err());
    p.override_bytes = 0;
    p.opened = 2000;
    assert!(p.install(&db, &c).is_err());
    p.opened = 1000;
    p.expires = 3000;
    p.install(&db, &c)?;
    assert!(!p.enabled(&db, 3000, &[])?);
    p.version += 1;
    p.expires = 0;
    p.quota = 0;
    p.install(&db, &c)?;
    assert!(p.enabled(&db, 3000, &[])?);
    Ok(())
}

#[test]
fn combined_restrictions() -> Result<()> {
    let (_dir, db, c, mut p) = fixture()?;
    p.install(&db, &c)?;
    let addr = "127.0.0.1".parse()?;
    assert!(p.enabled(&db, 2000, &[addr, "::ffff:127.0.0.1".parse()?])?);
    assert!(!p.enabled(&db, 3000, &["127.0.0.2".parse()?])?);
    p.version += 1;
    p.ip_limit = 0;
    p.install(&db, &c)?;
    assert!(!p.enabled(&db, 302999, &[])?);
    assert!(p.enabled(&db, 303000, &[])?);
    assert!(!p.enabled(&db, p.expires, &[])?);
    p.version += 1;
    p.override_start = p.opened;
    p.install(&db, &c)?;
    assert!(!p.enabled(&db, 303001, &[])?);
    Ok(())
}
#[test]
fn cumulative_and_restart() -> Result<()> {
    let (_dir, db, c, p) = fixture()?;
    p.install(&db, &c)?;
    let mut idle = HashMap::new();
    let mut record = |at, g: &str, counts| {
        p.record(
            &db,
            &Sample {
                at,
                generation: g.into(),
                counts,
                ips: vec![],
            },
            &mut idle,
        )
    };
    record(1100, "a", Some((20, 50)))?;
    record(1200, "a", Some((20, 50)))?;
    assert_eq!(
        db.query_row("SELECT sampled FROM counters", [], |r| r.get::<_, i64>(0))?,
        1100
    );
    assert_eq!(
        record(1150, "a", Some((30, 50))).unwrap_err().to_string(),
        "stale sample"
    );
    assert!(record(1300, "a", None).is_err());
    record(1400, "a", Some((3, 55)))?;
    record(1500, "b", Some((21, 1)))?;
    assert_eq!(
        db.query_row(
            "SELECT upload,download,review,seq,ack FROM totals",
            [],
            |r| Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?
            ))
        )?,
        (44, 56, false, 3, 0)
    );
    assert!(!p.enabled(&db, 1600, &[])?);
    assert!(p.enabled(&db, 3_000_000_000, &[])?);
    Ok(())
}
#[test]
fn zero_delta_only_updates_counters() -> Result<()> {
    let (_dir, db, c, p) = fixture()?;
    p.install(&db, &c)?;
    let mut idle = HashMap::new();
    let mut record = |at, epoch: &str, up| {
        p.record(
            &db,
            &Sample {
                at,
                generation: epoch.into(),
                counts: Some((up, 0)),
                ips: vec![],
            },
            &mut idle,
        )
    };
    record(1100, "a", 0)?;
    record(1200, "b", 0)?;
    record(1300, "b", 0)?;
    assert!(db.query_row(
        "SELECT sampled=1200 AND generation='b' AND NOT EXISTS(SELECT 1 FROM totals) FROM counters",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    record(1400, "b", 5)?;
    record(1500, "c", 0)?;
    record(1600, "c", 3)?;
    assert!(db.query_row(
        "SELECT upload=8 AND download=0 AND seq=2 AND review=0 FROM totals",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[test]
fn period_and_expiry_boundaries_keep_counting() -> Result<()> {
    let (_dir, db, c, p) = fixture()?;
    p.install(&db, &c)?;
    let mut idle = HashMap::new();
    for (at, up) in [(1100, 2), (3_000_000_000, 5), (p.expires, 9)] {
        p.record(
            &db,
            &Sample {
                at,
                generation: "a".into(),
                counts: Some((up, 0)),
                ips: vec![],
            },
            &mut idle,
        )?;
    }
    assert!(db.query_row(
        "SELECT count(*)=2 AND sum(upload)=9 AND max(seq)=2 AND max(review)=0 FROM totals",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}
#[test]
fn leap_month_anchor() -> Result<()> {
    let (_dir, db, c, mut p) = fixture()?;
    let ms = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .unwrap()
            .timestamp_millis()
    };
    p.opened = ms("2024-01-31T19:00:00+08:00");
    p.expires = ms("2024-04-30T00:00:00+08:00");
    p.override_start = ms("2024-02-29T00:00:00+08:00");
    p.install(&db, &c)?;
    assert!(p.enabled(&db, p.override_start - 1, &[])?);
    assert!(!p.enabled(&db, p.override_start, &[])?);
    assert!(!p.enabled(&db, ms("2024-03-30T23:59:59+08:00"), &[])?);
    assert!(p.enabled(&db, ms("2024-03-31T00:00:00+08:00"), &[])?);
    Ok(())
}

#[test]
fn restore_client_only_tag_in_publisher_mode() -> Result<()> {
    let (dir, db, mut cfg, p) = fixture()?;
    p.install(&db, &cfg)?;
    cfg.inbounds.clear();
    publish::store_spec(
        &db,
        &ledger::Inbound {
            tag: "other".into(),
            ..Default::default()
        },
    )?;
    publish::reconcile_specs(&db, &mut cfg)?;
    assert!(cfg.inbounds.is_empty());
    cfg.config_dir = dir.path().to_owned();
    publish::reconcile_specs(&db, &mut cfg)?;
    assert_eq!(cfg.inbounds.len(), 2);
    assert_eq!(cfg.inbound(&p)?.protocol, "vless");
    Ok(())
}

#[test]
fn recover_pending_specs_without_applied() -> Result<()> {
    let (dir, db, mut cfg, p) = fixture()?;
    cfg.config_dir = dir.path().to_owned();
    p.install(&db, &cfg)?;
    let pending = dir.path().join("pending-specs.json");
    let rollback = dir.path().join("rollback.json");
    for (proto, method, flow) in [
        ("shadowsocks", "aes-128-gcm", ""),
        ("shadowsocks", "aes-256-gcm", ""),
        ("shadowsocks", "aes-128-gcm", ""),
        ("vless", "", "xtls-rprx-vision"),
    ] {
        let body = serde_json::to_vec(
            &json!({"inbounds":[{"tag":p.tag,"protocol":proto,"settings":{"clients":[]}}]}),
        )?;
        let mut next = cfg.inbounds[0].clone();
        next.protocol = proto.into();
        next.method = method.into();
        next.flow = flow.into();
        let hash: String = ring::digest::digest(&ring::digest::SHA256, &body)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let mut intent = json!({"version":42,"config_sha256":hash,"changes":[next]});
        std::fs::write(&pending, intent.to_string())?;
        std::fs::write(dir.path().join("config.json"), body)?;
        std::fs::write(&rollback, "{}")?;
        publish::reconcile_specs(&db, &mut cfg)?;
        assert!(pending.exists());
        std::fs::remove_file(&rollback)?;
        publish::reconcile_specs(&db, &mut cfg)?;
        assert!(!pending.exists());
        assert_eq!(cfg.inbounds[0], next);
        assert_eq!(ledger::bindings(&db, &cfg)?[0].inbound, next);
        intent["config_sha256"] = json!("stale");
        intent["changes"][0]["method"] = json!("chacha20-ietf-poly1305");
        std::fs::write(&pending, intent.to_string())?;
        publish::reconcile_specs(&db, &mut cfg)?;
        assert!(!pending.exists());
        assert_eq!(cfg.inbounds[0], next);
    }
    Ok(())
}
#[test]
fn restore_protocol_after_upgrade() -> Result<()> {
    let (dir, db, mut cfg, p) = fixture()?;
    p.install(&db, &cfg)?;
    let id = ledger::bindings(&db, &cfg)?[0].uuid.clone();
    cfg.config_dir = dir.path().to_owned();
    let path = dir.path().join("config.json");
    std::fs::write(&path,br#"{"inbounds":[{"tag":"demo-in","protocol":"shadowsocks","settings":{"method":"2022-blake3-aes-128-gcm"}}]}"#)?;
    publish::reconcile_specs(&db, &mut cfg)?;
    assert_eq!(cfg.inbounds[0].method, "2022-blake3-aes-128-gcm");
    assert_eq!(ledger::bindings(&db, &cfg)?[0].uuid, id);
    cfg.inbounds[0].protocol = "trojan".into();
    cfg.inbounds[0].method.clear();
    publish::store_spec(&db, &cfg.inbounds[0])?;
    cfg.inbounds[0].protocol.clear();
    publish::reconcile_specs(&db, &mut cfg)?;
    let b = &ledger::bindings(&db, &cfg)?[0];
    assert_eq!(b.inbound.protocol, "shadowsocks");
    assert_eq!(b.inbound.method, "2022-blake3-aes-128-gcm");
    assert_eq!(
        db.query_row(
            "SELECT method FROM inbound_specs WHERE tag=?",
            [&p.tag],
            |r| r.get::<_, String>(0)
        )?,
        b.inbound.method
    );
    cfg.inbounds[0].flow = "xtls-rprx-vision".into();
    publish::store_spec(&db, &cfg.inbounds[0])?;
    std::fs::write(
        &path,
        br#"{"inbounds":[{"tag":"demo-in","protocol":"vless","streamSettings":{"network":"ws"}}]}"#,
    )?;
    publish::reconcile_specs(&db, &mut cfg)?;
    let b = &ledger::bindings(&db, &cfg)?[0];
    assert_eq!(b.inbound.protocol, "vless");
    assert!(b.inbound.flow.is_empty() && b.inbound.method.is_empty());
    assert_eq!(b.uuid, id);
    Ok(())
}
#[tokio::test]
async fn interrupted_reload_recovers_and_exhaustion_signals_once() -> Result<()> {
    use http_body_util::{BodyExt, Full};
    use hyper::{Response, body::Bytes, server::conn::http2, service::service_fn};
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use prost::Message;
    use std::sync::{Arc, Mutex as StdMutex};
    use wire::{Add, Alter, Counter, Counters, Remove, TrojanAccount, Users};
    let (dir, db, mut cfg, mut p) = fixture()?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    cfg.port = listener.local_addr()?.port();
    cfg.config_dir = dir.path().to_owned();
    let old = &mut cfg.inbounds[0];
    old.protocol = "vless".into();
    old.flow = "xtls-rprx-vision".into();
    publish::store_spec(&db, old)?;
    p.opened = now() - 60_000;
    p.expires = now() + 60_000;
    p.install(&db, &cfg)?;
    let uuid = ledger::bindings(&db, &cfg)?[0].uuid.clone();
    // The publisher reloaded successfully but the ledger write failed.
    std::fs::write(
        dir.path().join("config.json"),
        br#"{"inbounds":[{"tag":"demo-in","protocol":"trojan"}]}"#,
    )?;
    db.execute_batch("CREATE TRIGGER fail_spec BEFORE UPDATE ON inbound_specs BEGIN SELECT RAISE(ABORT,'injected'); END;")?;
    assert!(publish::reconcile_specs(&db, &mut cfg).is_err());
    assert_eq!(ledger::bindings(&db, &cfg)?[0].inbound.protocol, "vless");
    db.execute_batch("DROP TRIGGER fail_spec")?;
    publish::reconcile_specs(&db, &mut cfg)?;
    let b = &ledger::bindings(&db, &cfg)?[0];
    assert_eq!(b.inbound.protocol, "trojan");
    assert!(b.inbound.flow.is_empty());
    let users = Arc::new(StdMutex::new(Users::default()));
    let reads = Arc::new(StdMutex::new(0));
    let server_reads = reads.clone();
    let server_users = users.clone();
    let traffic = Arc::new(StdMutex::new(0));
    let server_traffic = traffic.clone();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let service = service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
            let users = server_users.clone();
            let reads = server_reads.clone();
            let traffic = server_traffic.clone();
            async move {
                let (head, body) = req.into_parts();
                let data = body.collect().await.unwrap().to_bytes();
                let mut users = users.lock().unwrap();
                let payload = match head.uri.path().rsplit('/').next().unwrap() {
                    "GetInboundUsers" => {
                        *reads.lock().unwrap() += 1;
                        users.encode_to_vec()
                    }
                    "AlterInbound" => {
                        let op = Alter::decode(&data[5..]).unwrap().operation.unwrap();
                        if op.r#type.ends_with("RemoveUserOperation") {
                            let remove = Remove::decode(&op.value[..]).unwrap();
                            users.users.retain(|u| u.email != remove.email);
                        } else {
                            assert!(op.r#type.ends_with("AddUserOperation"));
                            users
                                .users
                                .push(Add::decode(&op.value[..]).unwrap().user.unwrap());
                        }
                        vec![]
                    }
                    "QueryStats" => Counters {
                        stat: [("uplink", 0), ("downlink", *traffic.lock().unwrap())]
                            .map(|(direction, value)| Counter {
                                name: format!(
                                    "user>>>raydeck-demo@local.invalid>>>traffic>>>{direction}"
                                ),
                                value,
                            })
                            .into(),
                    }
                    .encode_to_vec(),
                    "GetUsersStats" => vec![],
                    _ => panic!("unexpected RPC"),
                };
                let mut data = vec![0];
                data.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                data.extend(payload);
                Response::builder()
                    .header("content-type", "application/grpc")
                    .header("grpc-status", "0")
                    .body(Full::new(Bytes::from(data)))
            }
        });
        http2::Builder::new(TokioExecutor::new())
            .serve_connection(TokioIo::new(socket), service)
            .await
            .unwrap();
    });
    let mut runtime = xray::Runtime::default();
    assert!(matches!(runtime.tick(&db, &cfg).await, (false, Ok(()))));
    let snapshot_reads = cfg.inbounds.len();
    assert_eq!(*reads.lock().unwrap(), snapshot_reads + 1);
    assert!(matches!(runtime.tick(&db, &cfg).await, (false, Ok(()))));
    assert_eq!(*reads.lock().unwrap(), 2 * snapshot_reads + 1);
    {
        let users = users.lock().unwrap();
        assert_eq!(users.users.len(), 1);
        let account = users.users[0].account.as_ref().unwrap();
        assert_eq!(account.r#type, "xray.proxy.trojan.Account");
        assert_eq!(TrojanAccount::decode(&account.value[..])?.password, uuid);
    }
    *traffic.lock().unwrap() = p.quota;
    tokio::time::sleep(Duration::from_millis(2)).await;
    let mut other = p.clone();
    other.assignment = "other".into();
    other.install(&db, &cfg)?;
    db.execute_batch("CREATE TRIGGER fail_sample BEFORE INSERT ON counters WHEN NEW.assignment='other' BEGIN SELECT RAISE(ABORT,'injected'); END;")?;
    let (disabled, result) = runtime.tick(&db, &cfg).await;
    assert!(disabled);
    assert_eq!(*reads.lock().unwrap(), 3 * snapshot_reads + 2);
    assert_eq!(result.unwrap_err().to_string(), "incomplete reconciliation");
    db.execute_batch("DROP TRIGGER fail_sample")?;
    assert!(users.lock().unwrap().users.is_empty());
    assert!(matches!(runtime.tick(&db, &cfg).await, (false, Ok(()))));
    server.abort();
    Ok(())
}

#[test]
fn durable_flow_switch() -> Result<()> {
    let (_dir, db, mut cfg, p) = fixture()?;
    p.install(&db, &cfg)?;
    let original = ledger::bindings(&db, &cfg)?[0].uuid.clone();
    for flow in ["xtls-rprx-vision", ""] {
        cfg.inbounds[0].flow = flow.into();
        publish::store_spec(&db, &cfg.inbounds[0])?;
        let saved = ledger::bindings(&db, &cfg)?;
        assert_eq!(saved[0].uuid, original);
        assert_eq!(saved[0].inbound.flow, flow);
        assert_eq!(
            db.query_row(
                "SELECT flow FROM inbound_flows WHERE tag=?",
                [&p.tag],
                |r| r.get::<_, String>(0)
            )?,
            flow
        );
    }
    Ok(())
}
