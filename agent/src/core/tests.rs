use super::*;
#[test]
fn every_client_key_is_checked() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("config.json");
    for invalid in [
        r#"{"a":[{"clients":[{}],"clients":[]}]}"#,
        r#"{"cl\u0069ENTS":null}"#,
        r#"{"clientſ":false}"#,
        r#"{"clients":{},"ok":true}"#,
        r#"{"users":[{}]}"#,
        r#"{"Users":[{}],"Users":[]}"#,
        r#"{"clients":[],"uſers":[{}]}"#,
        r#"{"Accounts":[{}]}"#,
        r#"{"ECHserverKeys":"secret"}"#,
        r#"{"mLdSa65Seed":"secret"}"#,
        r#"{"inbounds":[{"streamSettings":{"realitySettings":{"privateKey":"secret"}}}]}"#,
        r#"{"PrIvAtEKeY":"none","privatekey":""}"#,
        r#"{"private\u004bey":"secret"}"#,
        r#"{"key":["-----BEGIN EC PRIVATE KEY-----"]}"#,
        r#"{"nested":[["prefix -----BEGIN RSA PRIVATE KEY-----\n..."]]}"#,
        r#"{"key":"-----BEGIN OPENSSH PRIVATE KEY-----"}"#,
        r#"{"tlsSettings":{"certificates":[{"key":["-----BEGIN PRIVATE KEY-----","secret","-----END PRIVATE KEY-----"]}]}}"#,
        r#"{"settings":{"decryption":"mlkem768x25519plus.native.600s.secret"}}"#,
        r#"{"clients":"#,
        "null",
        "[]",
        "{} {}",
    ] {
        fs::write(&path, invalid)?;
        assert!(config_body(&path).is_err(), "{invalid}");
    }
    fs::write(
        &path,
        r#"{"privateKey":"","decryption":"none","certificate":["-----BEGIN CERTIFICATE-----"]}"#,
    )?;
    config_body(&path)?;
    for (n, valid) in [(127, true), (128, false)] {
        fs::write(
            &path,
            format!("{{\"a\":{}1{}}}", "[".repeat(n), "]".repeat(n)),
        )?;
        assert_eq!(config_body(&path).is_ok(), valid);
    }
    fs::write(&path, format!("{{\"a\":[{}0]}}", "0,".repeat(50000)))?;
    assert!(config_body(&path).is_err());
    fs::write(&path, format!("{{}}{}", " ".repeat(LIMIT)))?;
    assert!(config_body(&path).is_err());
    fs::write(
        &path,
        r#"{"clients":[ ],"clients":[],"a":"clients","b":1e99}"#,
    )?;
    assert_eq!(
        config_body(&path)?,
        "{\n  \"clients\": [],\n  \"clients\": [],\n  \"a\": \"clients\",\n  \"b\": 1e99\n}"
    );
    Ok(())
}
#[tokio::test]
async fn journal_tail_and_units() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let script = dir.path().join("log");
    fs::write(&script, "head -c 40000 /dev/zero; echo \"$@\"")?;
    for (service, lines, unit, n) in [
        ("agent", -10, "agent", 10),
        ("other", 0, "xray", 80),
        ("xray", 500, "xray", 200),
    ] {
        let mut cmd = Command::new("sh");
        cmd.arg(&script);
        let out = journal(
            &Job {
                service: service.into(),
                lines,
                ..Default::default()
            },
            cmd,
        )
        .await?;
        assert_eq!(out.len(), 32768);
        assert!(out.ends_with(&format!(
            "-u raydeck-{unit}.service -n {n} --no-pager -o short-iso\n"
        )));
    }
    assert_eq!(valid_tail("长a".as_bytes(), 3), "a");
    Ok(())
}
#[tokio::test]
async fn only_expired_receipts_are_discarded() -> Result<()> {
    let mut pending = Some(b"result".to_vec());
    for err in [
        anyhow::anyhow!("core/jobs: 500"),
        std::io::Error::from(std::io::ErrorKind::ConnectionReset).into(),
    ] {
        assert!(
            deliver(&mut pending, async move |_| Err(err))
                .await
                .is_err()
        );
        assert_eq!(pending.as_deref(), Some(b"result".as_slice()));
    }
    deliver(&mut pending, async |_| {
        Err(crate::transport::CoreJobExpired.into())
    })
    .await?;
    assert!(pending.is_none());
    Ok(())
}

#[tokio::test]
async fn pending_is_retried_before_another_claim() -> Result<()> {
    let mut pending = Some(b"result".to_vec());
    let mut posts = Vec::new();
    assert!(
        deliver(&mut pending, async |v| {
            posts.push(v);
            bail!("503")
        })
        .await
        .is_err()
    );
    deliver(&mut pending, async |v| {
        posts.push(v);
        Ok(())
    })
    .await?;
    assert!(pending.is_none());
    assert_eq!(posts, [b"result", b"result"]);
    for bad in [r#"{"id":"x","extra":1}"#, "{} {}", r#"{"lines":"1"}"#] {
        assert!(serde_json::from_str::<Job>(bad).is_err())
    }
    Ok(())
}
