use super::*;
#[test]
fn config_redacts_managed_credentials() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("config.json");
    fs::write(
        &path,
        r#"{
        "inbounds":[
            {"protocol":"vless","settings":{"clients":[{"id":"secret-id"}],"decryption":"mlkem768x25519plus.native.600s.secret"},"streamSettings":{"realitySettings":{"privateKey":"secret-reality","shortIds":["secret-short"]}}},
            {"protocol":"shadowsocks","settings":{"method":"2022-blake3-aes-256-gcm","password":"secret-server","clients":[{"email":"raydeck-ss2022-placeholder@local.invalid","password":"secret-client","level":0}]}},
            {"protocol":"trojan","settings":{"clients":[{"password":"secret-trojan"}]}},
            {"protocol":"vmess","settings":{"clients":[{"id":"secret-vmess"}]}},
            {"protocol":"hysteria","streamSettings":{"finalmask":{"udp":[{"type":"salamander","settings":{"password":"secret-obfs"}}]},"tlsSettings":{"certificates":[{"key":["-----BEGIN PRIVATE KEY-----","secret-pem","-----END PRIVATE KEY-----"]}]}}},
            {"protocol":"socks","settings":{"accounts":[{"user":"secret-name","pass":"secret-pass"}]}}
        ],
        "outbounds":[
            {"protocol":"vless","settings":{"id":"secret-exit","encryption":"none"}},
            {"protocol":"http","settings":{"user":"secret-user","pass":"secret-pass"}},
            {"protocol":"trojan","settings":{"password":"secret-out"}}
        ]
    }"#,
    )?;
    let body = config_body(&path)?;
    assert!(
        !body.contains("secret") && !body.contains("placeholder") && !body.contains("PRIVATE KEY")
    );
    let value: Value = serde_json::from_str(&body)?;
    assert_eq!(value["inbounds"][0]["settings"]["decryption"], "[REDACTED]");
    assert_eq!(
        value["inbounds"][1]["settings"]["method"],
        "2022-blake3-aes-256-gcm"
    );
    assert_eq!(
        value["inbounds"][4]["streamSettings"]["finalmask"]["udp"][0]["type"],
        "salamander"
    );
    assert_eq!(value["outbounds"][0]["settings"]["encryption"], "none");
    Ok(())
}

#[test]
fn config_redacts_every_occurrence() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("config.json");
    for input in [
        r#"{"lines":["-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----","secret",["-----BEGIN PRIVATE KEY-----","secret"],"secret"]}"#,
        r#"{"a":[{"clients":[{"nested":"secret"}],"clients":[]}]}"#,
        r#"{"cl\u0069ENTS":"secret","clientſ":{"x":"secret"},"uſers":[["secret"]]}"#,
        r#"{"Accounts":[{"unknown":"secret"}],"Users":["secret"],"Users":[]}"#,
        r#"{"ECHſerverKeys":["secret"],"mLdSa65Seed":"secret"}"#,
        r#"{"PrIvAtEKeY":"secret","privatekey":"","private\u004bey":"secret"}"#,
        r#"{"pa\u017fſword":"secret","pass":{"nested":["secret"]},"pass":"secret"}"#,
        r#"{"nested":[["prefix -----BEGIN RSA PRIVATE KEY-----\nsecret"]],"key":"secret"}"#,
        r#"{"x":"\u002d----BEGIN OPENSSH PRIVATE KEY-----\nsecret"}"#,
        r#"{"-----BEGIN EC PRIVATE KEY-----secret":"secret"}"#,
        r#"{"nested":[["-----BEGIN PRIVATE KEY-----","secret","-----END PRIVATE KEY-----"]]}"#,
    ] {
        fs::write(&path, input)?;
        let body = config_body(&path)?;
        assert!(body.contains("[REDACTED]") && !body.contains("PRIVATE KEY"));
        assert!(
            !serde_json::from_str::<Value>(&body)?
                .to_string()
                .contains("secret")
        );
        assert!(!body.contains("secret"));
    }
    Ok(())
}

#[test]
fn config_redacts_transport_and_scalar_credentials() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("config.json");
    fs::write(
        &path,
        r#"{
        "xdrive":{"secrets":["a",{"b":[1]}],"enabled":true},
        "wsSettings":{"h\u0065aderſ":{"Authorization":"a","Cookie":"b","X-API-Key":"c"},"path":"/ws"},
        "seed":123,"privateKey":false,"pass":null,"decryption":"n\u006fne","port":443
    }"#,
    )?;
    let value: Value = serde_json::from_str(&config_body(&path)?)?;
    assert_eq!(
        value,
        json!({
            "xdrive":{"secrets":"[REDACTED]","enabled":true},
            "wsSettings":{"headerſ":"[REDACTED]","path":"/ws"},
            "seed":"[REDACTED]","privateKey":"[REDACTED]","pass":"[REDACTED]",
            "decryption":"none","port":443
        })
    );
    Ok(())
}

#[test]
fn config_validation_and_formatting() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("config.json");
    for invalid in [
        r#"{"password":[1,]}"#,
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
    let value: Value = serde_json::from_str(&config_body(&path)?)?;
    assert_eq!(value["decryption"], "none");
    assert_eq!(value["certificate"][0], "-----BEGIN CERTIFICATE-----");
    fs::write(
        &path,
        format!("{{\"clients\":{}{}}}", "[".repeat(128), "]".repeat(128)),
    )?;
    assert!(config_body(&path).is_err());
    for (n, valid) in [(127, true), (128, false)] {
        fs::write(
            &path,
            format!("{{\"a\":{}1{}}}", "[".repeat(n), "]".repeat(n)),
        )?;
        assert_eq!(config_body(&path).is_ok(), valid);
    }
    fs::write(&path, format!("{{\"a\":[{}0]}}", "0,".repeat(50000)))?;
    assert!(config_body(&path).is_err());
    fs::write(&path, format!("{{}}{}", " ".repeat(LIMIT - 2)))?;
    assert_eq!(config_body(&path)?.len(), LIMIT);
    fs::write(&path, format!("{{}}{}", " ".repeat(LIMIT - 1)))?;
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
async fn legacy_xray_reset_is_best_effort() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut cmd = Command::new("sh");
    cmd.current_dir(dir.path())
        .args(["-c", r#"echo "$@" >> calls; exit 1"#, "systemctl"]);
    reset_xray_limit(cmd, Duration::from_secs(2)).await;
    assert_eq!(
        fs::read_to_string(dir.path().join("calls"))?,
        "reset-failed raydeck-xray.service\n"
    );
    reset_xray_limit(
        Command::new(dir.path().join("missing")),
        Duration::from_secs(2),
    )
    .await;
    Ok(())
}

#[tokio::test]
async fn reset_failed_timeout_kills_blocked_command() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut cmd = Command::new("sh");
    cmd.current_dir(dir.path())
        .args(["-c", "echo $$ > pid; exec sleep 10", "systemctl"]);
    timeout(
        Duration::from_secs(2),
        reset_xray_limit(cmd, Duration::from_millis(200)),
    )
    .await?;
    let pid: u32 = fs::read_to_string(dir.path().join("pid"))?.trim().parse()?;
    let process = PathBuf::from(format!("/proc/{pid}"));
    timeout(Duration::from_secs(2), async {
        while process.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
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
