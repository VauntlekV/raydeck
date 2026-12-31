use super::*;
use std::io::Write;
fn fixture() -> Result<(tempfile::TempDir, Core)> {
    // PrivateTmp hides the caller's /tmp from the transient service.
    let dir = if sandbox_available() {
        tempfile::tempdir_in("/opt")?
    } else {
        tempfile::tempdir()?
    };
    let root = dir.path();
    fs::set_permissions(root, fs::Permissions::from_mode(0o711))?;
    let private = root.join("core");
    fs::create_dir(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    let config = private.join("config.json");
    fs::write(&config, "{}")?;
    let bin = root.join("xray");
    fs::write(&bin, "#!/bin/sh\nexit 0\n")?;
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755))?;
    let core = Core {
        bin,
        config,
        assets: root.into(),
        reload: String::new(),
        local: serde_json::from_str(r#"{"port":1,"inbounds":[]}"#)?,
    };
    Ok((dir, core))
}
#[test]
fn upgrade_requires_newer_release() -> Result<()> {
    for (tag, ok) in [("v26.10.0", true), ("v26.9.1", false), ("v26.8.2", false)] {
        let release = format!(r#"{{"tag_name":"{tag}"}}"#);
        assert_eq!(upgrade_tag(tag, &[], "26.9.1").is_ok(), ok);
        assert_eq!(
            upgrade_tag("latest", release.as_bytes(), "26.9.1").is_ok(),
            ok
        );
    }
    for current in ["", "unknown"] {
        assert_eq!(upgrade_tag("v1.0.0", &[], current)?, "v1.0.0");
    }
    assert!(upgrade_tag("latest", br#"{"tag_name":"invalid"}"#, "").is_err());
    Ok(())
}

#[test]
fn sandbox_passes_private_config_as_credential() {
    let bin = Path::new("/opt/agent/.core-test");
    let config = Path::new("/opt/agent/core/config.json");
    for sandbox in [false, true] {
        let cmd = config_command(bin, config, bin.parent().unwrap(), sandbox);
        let args: Vec<_> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_str().unwrap())
            .collect();
        if sandbox {
            assert_eq!(cmd.as_std().get_program(), "systemd-run");
            for arg in [
                "DynamicUser=yes",
                "ProtectSystem=strict",
                "PrivateTmp=yes",
                "NoNewPrivileges=yes",
                "ProtectHome=yes",
                "RuntimeMaxSec=30s",
                "LoadCredential=config.json:/opt/agent/core/config.json",
                "--setenv=XRAY_LOCATION_ASSET=/opt/agent",
                "/opt/agent/.core-test",
            ] {
                assert!(args.contains(&arg));
            }
            assert!(!args.contains(&config.to_str().unwrap()));
        } else {
            assert_eq!(cmd.as_std().get_program(), bin);
            assert_eq!(args, ["run", "-test", "-config", config.to_str().unwrap()]);
        }
    }
}

#[test]
fn hashes_and_diagnostic() -> Result<()> {
    let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    for (dgst, s) in [
        (true, format!("SHA2-256(xray)= {hash}\r\n")),
        (true, format!("SHA2-256= {}", hash.to_uppercase())),
        (false, format!("{hash}  geoip.dat")),
    ] {
        let want = expected_hash(dgst, &s)?;
        verify(want, b"abc")?;
        assert!(verify(want, b"bad").is_err());
    }
    assert!(expected_hash(true, hash).is_err());
    for key in [
        "privateKey",
        "PRIVATE_KEY",
        "pass",
        "password",
        "token",
        "uuid",
        "shortIds",
        "decryption",
        "encryption",
    ] {
        let s = diagnostic(format!("invalid {key}: secret\n{{\"a\":1}}\n\"config\"").as_bytes());
        assert_eq!(s, format!("invalid {key}: [redacted]"));
    }
    let mut data = "长".repeat(900).into_bytes();
    data.extend_from_slice(b"\xffinvalid outbound");
    let msg = diagnostic(&data);
    assert!(msg.len() <= 1536 && msg.ends_with("invalid outbound"));
    Ok(())
}
fn archive(name: &str, data: &[u8]) -> Result<Vec<u8>> {
    let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
    z.start_file(name, zip::write::SimpleFileOptions::default())?;
    z.write_all(data)?;
    Ok(z.finish()?.into_inner())
}
#[tokio::test]
async fn config_retries_busy_executable() -> Result<()> {
    let (_dir, c) = fixture()?;
    let writer = fs::OpenOptions::new().write(true).open(&c.bin)?;
    // Force the first spawn to see ETXTBSY, then release the writer before the retry.
    let (result, ()) =
        tokio::join!(biased; test_config(&c.bin, &c.config, &c.assets), async { drop(writer) });
    result
}

#[tokio::test]
async fn upgrade_safe_staging_and_rollback() -> Result<()> {
    let (_dir, c) = fixture()?;
    let old = fs::read(&c.bin)?;
    let mut bomb = archive("xray", b"a")?;
    let off = bomb.windows(4).position(|p| p == b"PK\x01\x02").unwrap() + 24;
    bomb[off..off + 4].copy_from_slice(&(MAX_BIN as u32 + 1).to_le_bytes());
    for data in [
        archive("dir/xray", b"missing")?,
        archive("xray", b"")?,
        bomb,
    ] {
        assert!(unpack(c.bin.clone(), data.into()).is_err())
    }
    let bad = b"#!/bin/sh\necho 'invalid privateKey: secret' >&2\nexit 23\n";
    let mut staged = [unpack(c.bin.clone(), archive("xray", bad)?.into())?];
    let err = c
        .commit(&mut staged, true, async |_| panic!())
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("exit status 23") && err.contains("[redacted]") && !err.contains("secret"),
        "{err}"
    );
    assert_eq!(fs::read(&c.bin)?, old);
    let mut staged = [stage(
        c.bin.clone(),
        &b"#!/bin/sh\nexit 0\n# new"[..],
        0o755,
    )?];
    let mut calls = 0;
    let err = c
        .commit(&mut staged, true, async |step| {
            if matches!(step, Step::Reload) {
                calls += 1;
                if calls == 1 {
                    bail!("reload")
                }
            }
            Ok(())
        })
        .await
        .unwrap_err();
    assert_eq!(calls, 2);
    assert!(err.to_string().contains("已回滚"));
    assert_eq!(fs::read(&c.bin)?, old);
    Ok(())
}
#[tokio::test]
async fn geo_pair_and_existing_backup() -> Result<()> {
    let (_dir, c) = fixture()?;
    let ip = c.assets.join("geoip.dat");
    let site = c.assets.join("geosite.dat");
    let backup = c.assets.join("geosite.dat.bak");
    fs::write(&ip, "original")?;
    fs::write(&backup, "keep")?;
    let files = || -> Result<_> {
        Ok([
            stage(ip.clone(), &b"ip"[..], 0o644)?,
            stage(site.clone(), &b"site"[..], 0o644)?,
        ])
    };
    assert!(
        c.commit(&mut files()?, false, async |_| Ok(()))
            .await
            .is_err()
    );
    assert_eq!(fs::read(&backup)?, b"keep");
    assert_eq!(fs::read(&ip)?, b"original");
    fs::remove_file(backup)?;
    assert!(
        c.commit(&mut files()?, false, async |step| {
            ensure!(!matches!(step, Step::Reload) || !site.exists());
            Ok(())
        })
        .await
        .is_err()
    );
    assert_eq!(fs::read(&ip)?, b"original");
    assert!(!site.exists());
    c.commit(&mut files()?, false, async |_| Ok(())).await?;
    assert_eq!(fs::read(ip)?, b"ip");
    assert_eq!(fs::read(site)?, b"site");
    assert!(!c.assets.join("geoip.dat.bak").exists());
    Ok(())
}
