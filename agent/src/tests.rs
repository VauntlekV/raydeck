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

fn fixture() -> Result<(tempfile::TempDir, Connection, Config, Policy)> {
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
    assert!(runtime.tick(&db, &c).await.is_err());
    // Without live Xray confirmation, even a revoked policy must NOT be ACKed.
    p.version += 1;
    p.revoked = true;
    let results = runtime.apply(&db, &c, std::slice::from_ref(&p), 4).await?;
    assert_eq!(results[0]["applied"], false);
    assert!(runtime.tick(&db, &c).await.is_err());
    assert!(xray::Runtime::inbound_present(&c, &p.tag).await.is_err());
    assert_eq!(ledger::bindings(&db, &c)?[0].policy, p);
    std::fs::write(path, b"invalid")?;
    assert!(runtime.tick(&db, &c).await.is_err());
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
    assert!(record(1150, "a", Some((30, 50))).is_err());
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
        (44, 56, true, 3, 0)
    );
    assert!(!p.enabled(&db, 1600, &[])?);
    assert!(p.enabled(&db, 3_000_000_000, &[])?);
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
fn durable_flow_switch() -> Result<()> {
    let (_dir, db, mut cfg, p) = fixture()?;
    p.install(&db, &cfg)?;
    let original = ledger::bindings(&db, &cfg)?[0].uuid.clone();
    for flow in ["xtls-rprx-vision", ""] {
        publish::store_flow(&db, &p.tag, flow)?;
        cfg.inbounds[0].flow = flow.into();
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
