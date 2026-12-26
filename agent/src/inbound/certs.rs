use crate::transport::atomic;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    net::IpAddr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::Duration,
};
use x509_parser::{extensions::GeneralName, parse_x509_certificate, time::ASN1Time};
use zeroize::Zeroizing;

fn paths(dir: &Path, tag: &str) -> [PathBuf; 2] {
    let name = tag
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let path = dir.join("certs").join(name);
    [path.with_extension("crt"), path.with_extension("key")]
}

pub fn remove(dir: &Path, tag: &str) -> Result<()> {
    for path in paths(dir, tag) {
        if let Err(err) = fs::remove_file(path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            return Err(err.into());
        }
    }
    Ok(())
}

fn reusable(crt: &Path, key: &Path, sni: &str) -> Result<(String, Zeroizing<String>)> {
    let certificate = fs::read_to_string(crt)?;
    let pem = pem::parse(&certificate)?;
    let (_, cert) = parse_x509_certificate(pem.contents())
        .map_err(|_| anyhow::anyhow!("invalid certificate"))?;
    let validity = cert.validity();
    ensure!(
        validity.is_valid()
            && validity.not_after.timestamp() - ASN1Time::now().timestamp() >= 30 * 86400
    );
    let names = cert.subject_alternative_name()?.context("missing SAN")?;
    ensure!(names.value.general_names.iter().any(|n| match n {
        GeneralName::DNSName(name) => name.eq_ignore_ascii_case(sni),
        GeneralName::IPAddress(raw) => match sni.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => *raw == ip.octets(),
            Ok(IpAddr::V6(ip)) => *raw == ip.octets(),
            _ => false,
        },
        _ => false,
    }));
    let secret = Zeroizing::new(fs::read_to_string(key)?);
    let private = pem::parse(secret.as_bytes())?;
    let pair = rcgen::KeyPair::try_from(private.contents())?;
    ensure!(
        pair.algorithm() == &rcgen::PKCS_ECDSA_P256_SHA256
            && pair.public_key_raw() == cert.public_key().subject_public_key.data.as_ref()
    );
    Ok((certificate, secret))
}

pub enum Change {
    Keep,
    Remove,
    Save(String, Zeroizing<String>),
    Secure,
}
impl Change {
    pub fn apply(self, dir: &Path, tag: &str) -> Result<()> {
        let [crt, key] = paths(dir, tag);
        match self {
            Self::Keep => (),
            Self::Remove => remove(dir, tag)?,
            Self::Secure => fs::set_permissions(key, fs::Permissions::from_mode(0o600))?,
            Self::Save(cert, secret) => {
                fs::create_dir_all(dir.join("certs"))?;
                atomic(&key, secret.as_bytes())?;
                atomic(&crt, cert.as_bytes())?;
            }
        }
        Ok(())
    }
}

pub(super) fn issue(dir: &Path, tag: &str, sni: &str) -> Result<(Value, Change)> {
    ensure!(dir.is_absolute());
    let [crt, key] = paths(dir, tag);
    let lines = |cert: &str, secret: &str| json!({"certificate":cert.lines().collect::<Vec<_>>(),"key":secret.lines().collect::<Vec<_>>()});
    if let Ok((cert, secret)) = reusable(&crt, &key, sni) {
        return Ok((lines(&cert, &secret), Change::Secure));
    }
    let pair = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
    let mut params = rcgen::CertificateParams::new(vec![sni.to_owned()])?;
    let now = ASN1Time::now().to_datetime();
    params.not_before = now - Duration::from_secs(300);
    params.not_after = now
        .replace_year(now.year() + 10)
        .unwrap_or_else(|_| now + Duration::from_secs(3652 * 86400));
    let cert = params.self_signed(&pair)?;
    let secret = Zeroizing::new(pem::encode(&pem::Pem::new(
        "PRIVATE KEY",
        pair.serialize_der(),
    )));
    let certificate = pem::encode(&pem::Pem::new("CERTIFICATE", cert.der().as_ref()));
    Ok((
        lines(&certificate, &secret),
        Change::Save(certificate, secret),
    ))
}

#[test]
fn renew_on_san_change_or_corruption() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let issue_for = |sni| -> Result<Value> {
        let (value, change) = issue(dir.path(), "a/b", sni)?;
        change.apply(dir.path(), "a/b")?;
        Ok(value)
    };
    let issued = issue_for("demo.invalid")?;
    let [crt, key] = paths(dir.path(), "a/b");
    assert_eq!(fs::metadata(&crt)?.permissions().mode() & 0o777, 0o600);
    for (path, field) in [(&crt, "certificate"), (&key, "key")] {
        assert!(json!(fs::read_to_string(path)?.lines().collect::<Vec<_>>()) == issued[field]);
    }
    assert!(key.ends_with("certs/612f62.key"));
    assert_eq!(fs::metadata(&key)?.permissions().mode() & 0o777, 0o600);
    let original = fs::read(&crt)?;
    assert!(issue_for("demo.invalid")? == issued);
    assert_eq!(fs::read(&crt)?, original);
    issue_for("new.invalid")?;
    assert_ne!(fs::read(&crt)?, original);
    fs::write(&crt, "broken")?;
    issue_for("new.invalid")?;
    reusable(&crt, &key, "new.invalid")?;
    remove(dir.path(), "a/b")?;
    assert!(!crt.exists() && !key.exists());
    Ok(())
}
