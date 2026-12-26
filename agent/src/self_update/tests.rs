use super::*;
use flate2::{Compression, write::GzEncoder};
use std::io::Write;

#[test]
fn versions_and_single_flight() {
    for bad in [
        "v1.2.3",
        "v01.02.003",
        "v1.2.2",
        "v1.2.4-rc",
        "v1.2",
        "1.2.4",
        "v1.2.4\n",
        "v1.2.4/",
        "v1.2.四",
        "v1.2.4.0",
    ] {
        assert!(!allowed("v1.2.3", bad), "{bad}");
    }
    assert!(allowed("v1.9.9", "v1.10.0"));
    assert!(allowed("dev", "v1.0.0"));
    let mut trigger = Trigger::default();
    trigger.connected.set(true);
    let reply = json!({"agentUpdateTarget":"v1.10.0"});
    trigger.hello(&reply);
    assert!(trigger.target.borrow().is_none());
    trigger.enabled = true;
    trigger.hello(&reply);
    trigger.hello(&reply);
    trigger.hello(&json!({"agentUpdateTarget":"v2.0.0"}));
    assert_eq!(trigger.target.take().as_deref(), Some("v1.10.0"));
}

#[test]
fn exact_asset_and_digest() -> Result<()> {
    let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let name = "agent-arm64.gz";
    let sums = format!("{hash}  agent-amd64.gz\n{hash} *{name}\n");
    let want = checksum(&sums, name)?;
    verify(want, b"abc")?;
    assert!(verify(want, b"bad").is_err());
    for bad in [
        format!("{hash}  {name}.bak"),
        format!("{sums}{sums}"),
        format!("{}  {name}", "z".repeat(64)),
        format!("abc  {name}"),
    ] {
        assert!(checksum(&bad, name).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn preflight_and_replace() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let exe = dir.path().join("agent.bin");
    fs::write(&exe, b"old")?;
    fs::write(backup(&exe), b"obsolete")?;
    assert!(unpack(dir.path(), b"not gzip").is_err());
    for (script, ok) in [
        ("#!/bin/sh\necho v1.0.0\n", false),
        ("#!/bin/sh\necho v2.0.0; exit 1\n", false),
        ("#!/bin/sh\n[ \"$1\" = -version ] && echo v2.0.0\n", true),
    ] {
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(script.as_bytes())?;
        let temp = unpack(dir.path(), &gz.finish()?)?;
        assert_eq!(preflight(&temp, "v2.0.0").await.is_ok(), ok);
        assert_eq!(fs::read(&exe)?, b"old");
        if ok {
            replace(&exe, temp)?;
            assert_eq!(fs::read(backup(&exe))?, b"old");
            assert_eq!(fs::read_to_string(&exe)?, script);
        }
    }
    assert_eq!(fs::read_dir(dir.path())?.count(), 2);
    Ok(())
}
