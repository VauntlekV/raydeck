use crate::ledger::Inbound;
use anyhow::{Context, Result, ensure};
use base64::{
    Engine, alphabet,
    engine::general_purpose::{GeneralPurpose, NO_PAD, STANDARD, URL_SAFE_NO_PAD},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{net::IpAddr, path::Path};
use zeroize::Zeroizing;
pub mod certs;
pub const PLACEHOLDER: &str = "__raydeck_placeholder__@local.invalid";

pub fn key_size(method: &str) -> Option<usize> {
    match method {
        "2022-blake3-aes-128-gcm" => Some(16),
        "2022-blake3-aes-256-gcm" => Some(32),
        _ => None,
    }
}
pub fn cipher(method: &str) -> Option<i32> {
    match method {
        "aes-128-gcm" => Some(5),
        "aes-256-gcm" => Some(6),
        "chacha20-ietf-poly1305" => Some(7),
        "xchacha20-ietf-poly1305" => Some(8),
        _ => None,
    }
}
pub fn account_field(name: &str) -> bool {
    let name = name.replace('ſ', "s");
    ["clients", "users", "accounts"]
        .iter()
        .any(|k| name.eq_ignore_ascii_case(k))
}
fn managed(target: &Value) -> Result<()> {
    ensure!(matches!(
        target["protocol"].as_str(),
        Some("vless" | "vmess" | "trojan" | "hysteria" | "shadowsocks")
    ));
    for (field, settings) in target.as_object().context("invalid inbound")? {
        if !field.replace('ſ', "s").eq_ignore_ascii_case("settings") {
            continue;
        }
        for (name, value) in settings.as_object().context("invalid settings")? {
            if !account_field(name) {
                continue;
            }
            let list = value.as_array().context("invalid accounts")?;
            if list.is_empty() {
                continue;
            }
            ensure!(
                field == "settings"
                    && name == "clients"
                    && target["protocol"] == "shadowsocks"
                    && list.len() == 1
                    && list[0]["email"] == PLACEHOLDER
                    && list[0]["level"] == 0
                    && list[0].as_object().is_some_and(|o| o.len() == 3)
                    && settings["method"]
                        .as_str()
                        .and_then(key_size)
                        .is_some_and(|n| list[0]["password"]
                            .as_str()
                            .is_some_and(|p| standard_key(p, n)))
            );
        }
    }
    Ok(())
}
fn token(s: &str, max: usize) -> bool {
    s.len() <= max && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}
fn domain(s: &str) -> bool {
    hostname(s)
        && s.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
}
fn valid_time(s: &str) -> bool {
    let Some(range) = s.strip_suffix('s') else {
        return false;
    };
    let (a, b) = range.split_once('-').unwrap_or((range, range));
    let uint = |v: &str| {
        v.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| v.parse::<u64>().ok())
            .flatten()
    };
    matches!((uint(a),uint(b)), (Some(a),Some(b)) if a<=b)
}

fn encryption(s: &str, server: bool) -> Result<(&str, Vec<Zeroizing<Vec<u8>>>)> {
    let mut parts = s.split('.');
    ensure!(token(s, 4096) && parts.next() == Some("mlkem768x25519plus"));
    let mode = parts.next().context("missing mode")?;
    ensure!(matches!(mode, "native" | "xorpub" | "random"));
    let time = parts.next().context("missing time")?;
    ensure!(if server {
        valid_time(time)
    } else {
        matches!(time, "0rtt" | "1rtt")
    });
    let mut keys = Vec::new();
    for part in parts {
        let bytes = Zeroizing::new(URL_SAFE_NO_PAD.decode(part)?);
        ensure!(bytes.len() == 32 || bytes.len() == if server { 64 } else { 1184 });
        keys.push(bytes);
    }
    ensure!(!keys.is_empty());
    Ok((mode, keys))
}

fn check_vless_pair(enc: &str, dec: &str) -> Result<()> {
    use ml_kem::{DecapsulationKey768, KeyExport};
    let (mode, public) = encryption(enc, false)?;
    let (server, secrets) = encryption(dec, true)?;
    ensure!(mode == server && public.len() == secrets.len());
    for (expected, secret) in public.iter().zip(secrets) {
        if secret.len() == 32 {
            let derived = x25519_dalek::x25519(
                secret.as_slice().try_into()?,
                x25519_dalek::X25519_BASEPOINT_BYTES,
            );
            ensure!(expected.as_slice() == derived);
        } else {
            let seed = Zeroizing::new(ml_kem::Seed::try_from(secret.as_slice())?);
            let key = DecapsulationKey768::from_seed(*seed);
            ensure!(expected.as_slice() == key.encapsulation_key().to_bytes().as_slice());
        }
    }
    Ok(())
}
fn path(s: &str) -> bool {
    s.starts_with('/') && !s.contains(['\0', '\r', '\n']) && !s.split('/').any(|p| p == "..")
}
fn standard_key(s: &str, n: usize) -> bool {
    STANDARD
        .decode(s)
        .is_ok_and(|v| Zeroizing::new(v).len() == n)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Edit {
    protocol: String,
    vless_encryption: String,
    tls_cert_mode: String,
    tls_cert_file: String,
    tls_key_file: String,
    tls_insecure: bool,
    grpc_service_name: String,
    grpc_authority: String,
    grpc_multi_mode: bool,
    ss_method: String,
    ss_server_key: String,
    hy_obfs_password: String,
    hy_up_mbps: i64,
    hy_down_mbps: i64,
    hy_masq_url: String,
    vless_decryption: String,
    pub tag: String,
    host: String,
    port: i64,
    transport: String,
    client_flow: String,
    x_path: String,
    x_host: String,
    x_mode: String,
    sni: String,
    public_key: String,
    short_id: String,
    private_key: String,
    listen: String,
    server_port: i64,
}
pub fn valid_tag(tag: &str, root: &Value) -> bool {
    !tag.trim().is_empty()
        && tag == tag.trim()
        && tag.len() <= 128
        && !tag
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '>')
        && tag != "api"
        && root["api"]["tag"] != tag
        && !tag.starts_with("raydeck-exit-in:")
}

pub fn remove(root: &mut Value, tag: &str, allowed: &[Inbound]) -> Result<bool> {
    ensure!(valid_tag(tag, root), "invalid inbound tag");
    let list = root
        .get_mut("inbounds")
        .and_then(Value::as_array_mut)
        .context("missing inbounds")?;
    let mut matches = list.iter().enumerate().filter(|(_, i)| i["tag"] == tag);
    let Some((index, target)) = matches.next() else {
        return Ok(false);
    };
    ensure!(allowed.iter().any(|i| i.tag == tag), "unapproved inbound");
    ensure!(matches.next().is_none());
    managed(target)?;
    list.remove(index);
    Ok(true)
}

fn hostname(s: &str) -> bool {
    s.len() <= 253
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}
fn object(v: &mut Value) -> &mut Value {
    if !v.is_object() {
        *v = json!({})
    }
    v
}
fn key(raw: &str) -> Result<Zeroizing<[u8; 32]>> {
    // Match Go RawURLEncoding on input. The derived public key must still match exactly.
    const RAW: GeneralPurpose = GeneralPurpose::new(
        &alphabet::URL_SAFE,
        NO_PAD.with_decode_allow_trailing_bits(true),
    );
    let bytes =
        Zeroizing::new(RAW.decode(Zeroizing::new(raw.replace(['\r', '\n'], "")).as_bytes())?);
    Ok(Zeroizing::new(bytes.as_slice().try_into()?))
}
impl Edit {
    fn proto(&self) -> &str {
        if self.protocol.is_empty() {
            "vless"
        } else {
            &self.protocol
        }
    }
    fn settings(&self, old: &Value) -> Result<Value> {
        Ok(match self.proto() {
            "vless" => {
                let decryption = match self.vless_encryption.as_str() {
                    "" | "none" => "none",
                    _ if !self.vless_decryption.is_empty() => &self.vless_decryption,
                    _ => {
                        let local = old["decryption"].as_str().context("missing decryption")?;
                        check_vless_pair(&self.vless_encryption, local)?;
                        local
                    }
                };
                json!({"clients":[],"decryption":decryption})
            }
            "shadowsocks" => {
                if let Some(n) = key_size(&self.ss_method) {
                    // Xray selects the single-user server when clients is empty.
                    let placeholder = &old["clients"][0];
                    let password = if let Some(p) = placeholder["password"]
                        .as_str()
                        .filter(|s| placeholder["email"] == PLACEHOLDER && standard_key(s, n))
                    {
                        p.to_owned()
                    } else {
                        use ring::rand::{SecureRandom, SystemRandom};
                        let mut bytes = Zeroizing::new(vec![0; n]);
                        SystemRandom::new()
                            .fill(&mut bytes)
                            .map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
                        STANDARD.encode(bytes.as_slice())
                    };
                    json!({"method":self.ss_method,"password":self.ss_server_key,"network":"tcp,udp","clients":[{"email":PLACEHOLDER,"password":password,"level":0}]})
                } else {
                    json!({"network":"tcp,udp","clients":[]})
                }
            }
            "hysteria" => json!({"version":2,"clients":[]}),
            _ => json!({"clients":[]}),
        })
    }
    fn validate(&self) -> Result<()> {
        ensure!(hostname(&self.host) || self.host.parse::<IpAddr>().is_ok());
        ensure!((1..=65535).contains(&self.port) && (0..=65535).contains(&self.server_port));
        ensure!(self.listen.is_empty() || self.listen.parse::<IpAddr>().is_ok());
        ensure!(self.sni.is_empty() || domain(&self.sni));
        let proto = self.proto();
        let tcp = matches!(self.transport.as_str(), "" | "tcp");
        ensure!(
            self.public_key.is_empty()
                || tcp
                || matches!(self.transport.as_str(), "xhttp" | "grpc")
        );
        ensure!(self.transport != "xhttp" || proto == "vless");
        ensure!(
            matches!(self.client_flow.as_str(), "" | "none")
                || proto == "vless"
                    && tcp
                    && !self.sni.is_empty()
                    && self.client_flow == "xtls-rprx-vision"
        );
        let encrypted = !matches!(self.vless_encryption.as_str(), "" | "none");
        ensure!(!encrypted || proto == "vless");
        if !self.vless_decryption.is_empty() {
            ensure!(encrypted);
            check_vless_pair(&self.vless_encryption, &self.vless_decryption)?;
        } else if encrypted {
            encryption(&self.vless_encryption, false)?;
        }
        if self.sni.is_empty() || !self.public_key.is_empty() {
            ensure!(self.tls_cert_mode.is_empty() && !self.tls_insecure)
        }
        match self.tls_cert_mode.as_str() {
            "" | "self_signed" => {
                ensure!(self.tls_cert_file.is_empty() && self.tls_key_file.is_empty())
            }
            "files" => ensure!(path(&self.tls_cert_file) && path(&self.tls_key_file)),
            _ => anyhow::bail!("invalid certificate mode"),
        }
        if proto != "shadowsocks" {
            ensure!(self.ss_method.is_empty() && self.ss_server_key.is_empty())
        }
        if proto != "hysteria" {
            ensure!(
                self.hy_obfs_password.is_empty()
                    && self.hy_masq_url.is_empty()
                    && self.hy_up_mbps == 0
                    && self.hy_down_mbps == 0
            )
        }
        match proto {
            "shadowsocks" => {
                ensure!(tcp && self.sni.is_empty());
                if let Some(n) = key_size(&self.ss_method) {
                    ensure!(standard_key(&self.ss_server_key, n))
                } else {
                    ensure!(cipher(&self.ss_method).is_some() && self.ss_server_key.is_empty())
                }
            }
            "hysteria" => {
                ensure!(
                    self.transport == "hysteria"
                        && !self.sni.is_empty()
                        && self.public_key.is_empty()
                );
                ensure!(
                    (0..=10000).contains(&self.hy_up_mbps)
                        && (0..=10000).contains(&self.hy_down_mbps)
                );
                ensure!(
                    self.hy_obfs_password.chars().count() <= 256
                        && !self.hy_obfs_password.chars().any(char::is_control)
                );
                let url = &self.hy_masq_url;
                if !url.is_empty() {
                    ensure!(
                        token(url, 512)
                            && (url.starts_with("http://") || url.starts_with("https://"))
                    );
                    let uri = url.parse::<hyper::Uri>()?;
                    let host = uri.host().context("missing URL host")?;
                    ensure!(!host.is_empty());
                    let authority = uri
                        .authority()
                        .context("missing authority")?
                        .as_str()
                        .rsplit('@')
                        .next()
                        .unwrap_or_default();
                    ensure!(authority == host || uri.port_u16().is_some());
                }
            }
            "vmess" => ensure!(self.public_key.is_empty()),
            "vless" | "trojan" => {}
            _ => anyhow::bail!("invalid protocol"),
        }
        if self.transport != "grpc" {
            ensure!(
                self.grpc_service_name.is_empty()
                    && self.grpc_authority.is_empty()
                    && !self.grpc_multi_mode
            )
        }
        if self.transport != "xhttp" {
            ensure!(self.x_mode.is_empty())
        }
        match self.transport.as_str() {
            "xhttp" | "ws" | "httpupgrade" => {
                ensure!(
                    self.x_path.starts_with('/')
                        && token(&self.x_path, 2048)
                        && !self.x_path.contains('#')
                );
                ensure!(self.x_host.is_empty() || domain(&self.x_host));
                ensure!(
                    self.transport != "xhttp"
                        || matches!(
                            self.x_mode.as_str(),
                            "auto" | "packet-up" | "stream-up" | "stream-one"
                        )
                );
            }
            "" | "tcp" | "grpc" | "hysteria" => {
                ensure!(
                    self.x_path.is_empty()
                        && self.x_host.is_empty()
                        && (self.transport != "hysteria" || proto == "hysteria")
                );
                ensure!(
                    token(&self.grpc_service_name, 256)
                        && (self.grpc_authority.is_empty() || domain(&self.grpc_authority))
                );
            }
            _ => anyhow::bail!("unsupported transport"),
        }
        if self.public_key.is_empty() {
            ensure!(self.short_id.is_empty())
        } else {
            key(&self.public_key)?;
            ensure!(
                !self.sni.is_empty()
                    && self.short_id.len() <= 16
                    && self.short_id.len().is_multiple_of(2)
                    && self.short_id.bytes().all(|b| b.is_ascii_hexdigit())
            );
        }
        if !self.private_key.is_empty() {
            self.check_pair(&self.private_key)?;
        }
        Ok(())
    }
    fn check_pair(&self, private: &str) -> Result<()> {
        let public = x25519_dalek::x25519(*key(private)?, x25519_dalek::X25519_BASEPOINT_BYTES);
        ensure!(URL_SAFE_NO_PAD.encode(public) == self.public_key);
        Ok(())
    }
    pub fn patch(
        &self,
        root: &mut Value,
        allowed: &Inbound,
        api: u16,
        dir: &Path,
    ) -> Result<(Inbound, certs::Change)> {
        self.validate()?;
        ensure!(self.tag == allowed.tag);
        let transport = if self.transport.is_empty() {
            "tcp"
        } else {
            &self.transport
        };
        let flow = match self.client_flow.as_str() {
            "" if self.proto() == "vless" && transport == "tcp" => &allowed.flow,
            "" | "none" => "",
            v => v,
        };
        ensure!(flow.is_empty() || !self.sni.is_empty());
        let is_api_tag = self.tag == "api" || root["api"]["tag"] == self.tag;
        let list = root
            .get_mut("inbounds")
            .and_then(Value::as_array_mut)
            .context("missing inbounds")?;
        let mut matches = list.iter_mut().filter(|i| i["tag"] == self.tag);
        let target = if let Some(target) = matches.next() {
            ensure!(matches.next().is_none(), "duplicate inbound");
            target
        } else {
            ensure!(
                (allowed.listen.is_empty() || allowed.post_auth) && !is_api_tag,
                "unknown inbound"
            );
            list.push(json!({
                "tag": self.tag,
                "listen": "0.0.0.0",
                "port": 0,
                "protocol": "vless",
                "settings": {"clients": [], "decryption": "none"},
                "sniffing": {"enabled": true, "destOverride": ["http", "tls", "quic"], "routeOnly": true}
            }));
            list.last_mut().unwrap()
        };
        managed(target)?;
        target["settings"] = self.settings(&target["settings"])?;
        target["protocol"] = json!(self.proto());
        if !allowed.listen.is_empty() && !allowed.post_auth {
            ensure!(
                self.transport == "tcp"
                    && self.sni.is_empty()
                    && self.listen.is_empty()
                    && self.server_port == 0
            );
        } else {
            let port = if self.server_port == 0 {
                self.port
            } else {
                self.server_port
            };
            ensure!(port != i64::from(api));
            target["port"] = json!(port);
            if !self.listen.is_empty() {
                target["listen"] = json!(self.listen);
            }
        }
        let stream = object(&mut target["streamSettings"])
            .as_object_mut()
            .unwrap();
        stream.insert("network".into(), json!(transport));
        for name in [
            "xhttpSettings",
            "splithttpSettings",
            "wsSettings",
            "grpcSettings",
            "httpupgradeSettings",
            "hysteriaSettings",
        ] {
            stream.remove(name);
        }
        if stream
            .get("finalmask")
            .is_some_and(|v| v["udp"][0]["type"] == "salamander")
        {
            stream.remove("finalmask");
        }
        match transport {
            "xhttp" => {
                stream.insert(
                    "xhttpSettings".into(),
                    json!({"path":self.x_path,"host":self.x_host,"mode":self.x_mode}),
                );
            }
            "ws" | "httpupgrade" => {
                stream.insert(
                    format!("{transport}Settings"),
                    json!({"path":self.x_path,"host":self.x_host}),
                );
            }
            "grpc" => {
                stream.insert("grpcSettings".into(),json!({"serviceName":self.grpc_service_name,"authority":self.grpc_authority,"multiMode":self.grpc_multi_mode}));
            }
            "hysteria" => {
                let mut settings = json!({"version":2});
                if !self.hy_masq_url.is_empty() {
                    settings["masquerade"] = json!({"type":"proxy","url":self.hy_masq_url});
                }
                stream.insert("hysteriaSettings".into(), settings);
                if !self.hy_obfs_password.is_empty() {
                    stream.insert("finalmask".into(),json!({"udp":[{"type":"salamander","settings":{"password":self.hy_obfs_password}}]}));
                }
            }
            _ => {}
        }
        let mut change = certs::Change::Keep;
        if !self.public_key.is_empty() || self.sni.is_empty() {
            stream.retain(|k, _| !k.eq_ignore_ascii_case("tlsSettings"));
            change = certs::Change::Remove;
        }
        if !self.public_key.is_empty() {
            let r = object(stream.entry("realitySettings").or_insert(Value::Null));
            if self.private_key.is_empty() {
                self.check_pair(r["privateKey"].as_str().context("missing private key")?)?;
            } else {
                r["privateKey"] = json!(self.private_key);
            }
            r.as_object_mut().unwrap().remove("dest");
            r["target"] = json!(format!("{}:443", self.sni));
            r["serverNames"] = json!([self.sni]);
            r["shortIds"] = json!([self.short_id]);
            stream.insert("security".into(), json!("reality"));
        } else {
            stream.remove("realitySettings");
            let security = if self.sni.is_empty() {
                "none"
            } else {
                let tls = object(stream.entry("tlsSettings").or_insert(Value::Null));
                match self.tls_cert_mode.as_str() {
                    "files" => {
                        change = certs::Change::Remove;
                        tls.as_object_mut()
                            .unwrap()
                            .retain(|k, _| !k.eq_ignore_ascii_case("certificates"));
                        tls["certificates"] = json!([{"certificateFile":self.tls_cert_file,"keyFile":self.tls_key_file}])
                    }
                    "self_signed" => {
                        let (certificate, pending) = certs::issue(dir, &self.tag, &self.sni)?;
                        tls["certificates"] = json!([certificate]);
                        change = pending;
                    }
                    _ => {}
                }
                ensure!(
                    tls["certificates"]
                        .as_array()
                        .is_some_and(|v| !v.is_empty())
                );
                tls["serverName"] = json!(self.sni);
                "tls"
            };
            stream.insert("security".into(), json!(security));
        }
        Ok((
            Inbound {
                protocol: self.proto().to_owned(),
                method: self.ss_method.clone(),
                flow: flow.to_owned(),
                ..allowed.clone()
            },
            change,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Value, Edit, Inbound) {
        let root = json!({"inbounds":[{"tag":"other","port":8100},{"tag":"test","protocol":"vless","listen":"127.0.0.1","port":8181,"settings":{"clients":[]},"streamSettings":{"tlsSettings":{"certificates":[{"certificateFile":"fixture"}]},"sockopt":{"mark":123}}}],"routing":{"rules":[]}});
        let edit = Edit {
            tag: "test".into(),
            transport: "xhttp".into(),
            x_path: "/demo".into(),
            x_mode: "auto".into(),
            host: "demo.invalid".into(),
            port: 443,
            server_port: 8443,
            sni: "demo.invalid".into(),
            client_flow: "none".into(),
            ..Default::default()
        };
        (
            root,
            edit,
            Inbound {
                tag: "test".into(),
                ..Default::default()
            },
        )
    }
    #[test]
    fn reject_invalid_combinations_and_mixed_keys() -> Result<()> {
        use ml_kem::{DecapsulationKey768, KeyExport};
        let (_, mut edit, _) = fixture();
        for proto in ["vmess", "trojan"] {
            edit.protocol = proto.into();
            assert!(edit.validate().is_err());
        }
        edit.protocol = "vless".into();
        edit.public_key = URL_SAFE_NO_PAD.encode([3; 32]);
        edit.validate()?;
        edit.x_mode.clear();
        for transport in ["ws", "httpupgrade"] {
            edit.transport = transport.into();
            assert!(edit.validate().is_err());
        }
        edit.public_key.clear();
        for n in [32, 64] {
            let public = if n == 32 {
                x25519_dalek::x25519([7; 32], x25519_dalek::X25519_BASEPOINT_BYTES).to_vec()
            } else {
                DecapsulationKey768::from_seed([7; 64].into())
                    .encapsulation_key()
                    .to_bytes()
                    .to_vec()
            };
            edit.vless_encryption = format!(
                "mlkem768x25519plus.native.0rtt.{}",
                URL_SAFE_NO_PAD.encode(public)
            );
            for (bytes, valid) in [
                (vec![7; n], true),
                (vec![9; n], false),
                (vec![7; n - 1], false),
            ] {
                edit.vless_decryption = format!(
                    "mlkem768x25519plus.native.600s.{}",
                    URL_SAFE_NO_PAD.encode(bytes)
                );
                assert_eq!(edit.validate().is_ok(), valid);
            }
        }
        Ok(())
    }
    #[test]
    fn validate_all_segments_and_local_decryption() -> Result<()> {
        use ml_kem::{DecapsulationKey768, KeyExport};
        let (mut root, mut edit, allowed) = fixture();
        let secret = URL_SAFE_NO_PAD.encode([7; 32]);
        let seed = URL_SAFE_NO_PAD.encode([8; 64]);
        let x = URL_SAFE_NO_PAD.encode(x25519_dalek::x25519(
            [7; 32],
            x25519_dalek::X25519_BASEPOINT_BYTES,
        ));
        let kem = URL_SAFE_NO_PAD.encode(
            DecapsulationKey768::from_seed([8; 64].into())
                .encapsulation_key()
                .to_bytes(),
        );
        for mode in ["native", "xorpub", "random"] {
            let enc = format!("mlkem768x25519plus.{mode}.1rtt.{x}.{kem}");
            let dec = format!("mlkem768x25519plus.{mode}.0-600s.{secret}.{seed}");
            check_vless_pair(&enc, &dec)?;
            for bad in [
                "-1s", "2-1s", "1-2-3s", "s", "1", "1.5s", "+1s", "1-s", "abcS",
            ] {
                assert!(check_vless_pair(&enc, &dec.replace("0-600s", bad)).is_err());
            }
            for bad in [
                enc.replace(mode, "bad"),
                enc.replace("1rtt", "2rtt"),
                enc.replace(&x, "!"),
                enc.replace(&x, &format!("{x}=")),
                enc.replace(&x, &secret),
                enc.replace(&kem, &x),
                enc.replace(&format!(".{kem}"), ""),
            ] {
                assert!(check_vless_pair(&bad, &dec).is_err());
            }
            root["inbounds"][1]["settings"]["decryption"] = json!(dec);
            edit.vless_encryption = enc.clone();
            edit.patch(&mut root, &allowed, 19085, Path::new(""))?;
            edit.vless_encryption = enc.replace(&x, &secret);
            assert!(
                edit.patch(&mut root, &allowed, 19085, Path::new(""))
                    .is_err()
            );
            assert!(
                check_vless_pair(
                    &enc,
                    &dec.replace(mode, if mode == "native" { "random" } else { "native" })
                )
                .is_err()
            );
        }
        edit.vless_encryption.clear();
        for bad in ["bad..test", "a.-test", "test.", "x-.test"] {
            edit.sni = bad.into();
            assert!(edit.validate().is_err());
        }
        Ok(())
    }

    #[test]
    fn protect_all_account_fields() {
        let (mut root, edit, allowed) = fixture();
        for field in ["users", "Users", "CLIENTS", "Accounts", "clientſ"] {
            root["inbounds"][1]["settings"] = json!({"clients":[],(field):[{"email":PLACEHOLDER}]});
            assert!(
                edit.patch(&mut root.clone(), &allowed, 19085, Path::new(""))
                    .is_err()
            );
            assert!(remove(&mut root.clone(), "test", std::slice::from_ref(&allowed)).is_err());
        }
        let target = &mut root["inbounds"][1];
        target["protocol"] = json!("shadowsocks");
        target["settings"] = json!({"method":"2022-blake3-aes-128-gcm","clients":[{"email":PLACEHOLDER,"level":0,"password":STANDARD.encode([4;16])}]});
        assert!(managed(target).is_ok());
        target["settings"]["Users"] = json!([{}]);
        assert!(managed(target).is_err());
        target["settings"]["Users"] = json!([]);
        target["settings"]["clients"][0]["email"] = json!("real");
        assert!(managed(target).is_err());
    }

    #[test]
    fn switch_protocols() -> Result<()> {
        let (mut root, _, mut allowed) = fixture();
        allowed.flow = "xtls-rprx-vision".into();
        let dir = tempfile::tempdir()?;
        let mut edit = Edit {
            tag: "test".into(),
            host: "demo.invalid".into(),
            port: 443,
            protocol: "shadowsocks".into(),
            ss_method: "2022-blake3-aes-128-gcm".into(),
            ss_server_key: STANDARD.encode([1; 16]),
            ..Default::default()
        };
        let patch = |e: &Edit, r: &mut Value| e.patch(r, &allowed, 19085, dir.path());
        let (spec, _) = patch(&edit, &mut root)?;
        assert_eq!(
            (
                spec.protocol.as_str(),
                spec.method.as_str(),
                spec.flow.as_str()
            ),
            ("shadowsocks", edit.ss_method.as_str(), "")
        );
        let first = root.clone();
        patch(&edit, &mut root)?;
        assert_eq!(first, root);
        let settings = &root["inbounds"][1]["settings"];
        assert_eq!(settings["clients"][0]["email"], PLACEHOLDER);
        assert!(standard_key(
            settings["clients"][0]["password"].as_str().unwrap(),
            16
        ));
        assert!(remove(
            &mut root.clone(),
            "test",
            std::slice::from_ref(&allowed)
        )?);
        edit.ss_method = "2022-blake3-chacha20-poly1305".into();
        assert!(edit.validate().is_err());
        edit.ss_method = "aes-128-gcm".into();
        assert!(edit.validate().is_err());
        edit.ss_server_key.clear();
        patch(&edit, &mut root)?;
        assert_eq!(
            root["inbounds"][1]["settings"],
            json!({"clients":[],"network":"tcp,udp"})
        );
        edit.ss_method.clear();
        edit.protocol = "hysteria".into();
        edit.transport = "hysteria".into();
        edit.sni = "demo.invalid".into();
        edit.hy_obfs_password = "secret".into();
        edit.hy_masq_url = "https://demo.invalid/a".into();
        edit.tls_cert_mode = "self_signed".into();
        patch(&edit, &mut root)?;
        let stream = &root["inbounds"][1]["streamSettings"];
        let cert = &stream["tlsSettings"]["certificates"][0];
        assert!(cert.get("certificateFile").is_none() && cert.get("keyFile").is_none());
        for (field, label) in [("certificate", "CERTIFICATE"), ("key", "PRIVATE KEY")] {
            let lines = cert[field].as_array().unwrap();
            assert!(
                lines.len() > 2
                    && lines.first().unwrap() == &format!("-----BEGIN {label}-----")
                    && lines.last().unwrap() == &format!("-----END {label}-----")
            );
            assert!(
                lines
                    .iter()
                    .all(|line| !line.as_str().unwrap().contains(['\r', '\n']))
            );
        }
        assert_eq!(
            stream["finalmask"]["udp"][0]["settings"]["password"],
            "secret"
        );
        assert_eq!(
            stream["hysteriaSettings"]["masquerade"]["url"],
            edit.hy_masq_url
        );
        assert_eq!(root["inbounds"][1]["settings"]["version"], 2);
        edit.hy_masq_url.clear();
        edit.hy_obfs_password.clear();
        edit.protocol = "trojan".into();
        edit.transport = "grpc".into();
        edit.grpc_service_name = "demo".into();
        edit.grpc_multi_mode = true;
        edit.tls_cert_mode = "files".into();
        edit.tls_key_file = "/key".into();
        edit.tls_cert_file = "/../cert".into();
        assert!(edit.validate().is_err());
        edit.tls_cert_file = "/cert".into();
        patch(&edit, &mut root)?;
        let stream = &root["inbounds"][1]["streamSettings"];
        assert!(stream.get("finalmask").is_none() && stream.get("hysteriaSettings").is_none());
        assert_eq!(stream["grpcSettings"]["multiMode"], true);
        assert!(
            stream["tlsSettings"]["certificates"]
                == json!([{"certificateFile":"/cert","keyFile":"/key"}])
        );
        edit.protocol = "vmess".into();
        edit.grpc_service_name.clear();
        edit.grpc_multi_mode = false;
        edit.x_path = "/demo".into();
        for transport in ["ws", "httpupgrade"] {
            edit.transport = transport.into();
            patch(&edit, &mut root)?;
            let stream = &root["inbounds"][1]["streamSettings"];
            assert_eq!(stream[format!("{transport}Settings")]["path"], "/demo");
            assert!(stream.get("grpcSettings").is_none());
        }
        edit.protocol = "vless".into();
        let secret = [5; 32];
        edit.vless_encryption = format!(
            "mlkem768x25519plus.native.0rtt.{}",
            URL_SAFE_NO_PAD.encode(x25519_dalek::x25519(
                secret,
                x25519_dalek::X25519_BASEPOINT_BYTES
            ))
        );
        assert!(patch(&edit, &mut root).is_err());
        let decryption = format!(
            "mlkem768x25519plus.native.600s.{}",
            URL_SAFE_NO_PAD.encode(secret)
        );
        edit.vless_decryption = decryption.clone();
        patch(&edit, &mut root)?;
        edit.vless_decryption.clear();
        patch(&edit, &mut root)?;
        assert_eq!(root["inbounds"][1]["settings"]["decryption"], decryption);
        edit.vless_encryption.clear();
        patch(&edit, &mut root)?;
        assert_eq!(root["inbounds"][1]["settings"]["decryption"], "none");
        Ok(())
    }
    #[test]
    fn removal() -> Result<()> {
        let (mut root, _, allowed) = fixture();
        let allowed = [allowed];
        let other = root["inbounds"][0].clone();
        assert!(remove(&mut root, "other", &allowed).is_err());
        assert!(remove(&mut root, "test", &[]).is_err());
        assert!(!remove(&mut root, "missing", &[])?);
        let mut static_clients = root.clone();
        static_clients["inbounds"][1]["settings"]["clients"] = json!([{}]);
        assert!(remove(&mut static_clients, "test", &allowed).is_err());
        for (tag, protocol, api) in [
            ("api", "vless", "api"),
            ("test", "vless", "test"),
            ("test", "socks", "api"),
        ] {
            let mut target = allowed[0].clone();
            target.tag = tag.into();
            let mut cfg = json!({"api":{"tag":api},"inbounds":[{"tag":tag,"protocol":protocol}]});
            assert!(remove(&mut cfg, tag, &[target]).is_err());
            assert_eq!(cfg["inbounds"][0]["tag"], tag);
        }
        let mut duplicate = root.clone();
        duplicate["inbounds"][0]["tag"] = json!("test");
        assert!(remove(&mut duplicate, "test", &allowed).is_err());
        assert!(remove(&mut root, "test", &allowed)?);
        assert!(!remove(&mut root, "test", &allowed)?);
        assert_eq!(root["inbounds"], json!([other]));
        Ok(())
    }
    #[test]
    fn reject_reserved_and_invalid_tags() {
        let mut root = json!({"api":{"tag":"control"},"inbounds":[]});
        assert!(valid_tag(&"a".repeat(128), &root));
        for tag in [
            "",
            " ",
            "api",
            "control",
            "raydeck-exit-in:foo",
            " a",
            "a ",
            "a b",
            "a\u{3000}b",
            "a\u{80}b",
            "a>b",
            &"界".repeat(43),
        ] {
            assert!(!valid_tag(tag, &root));
            assert!(remove(&mut root, tag, &[]).is_err());
        }
    }

    #[test]
    fn recreate_approved_after_remove() -> Result<()> {
        let (mut root, _, mut allowed) = fixture();
        assert!(remove(&mut root, "test", std::slice::from_ref(&allowed))?);
        let secret = [7u8; 32];
        let mut edit = Edit {
            tag: "test".into(),
            host: "demo.invalid".into(),
            port: 443,
            transport: "tcp".into(),
            sni: "demo.invalid".into(),
            short_id: "01ab".into(),
            private_key: URL_SAFE_NO_PAD.encode(secret),
            public_key: URL_SAFE_NO_PAD.encode(x25519_dalek::x25519(
                secret,
                x25519_dalek::X25519_BASEPOINT_BYTES,
            )),
            client_flow: "xtls-rprx-vision".into(),
            ..Default::default()
        };
        assert_eq!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))?
                .0
                .flow,
            "xtls-rprx-vision"
        );
        let created = &root["inbounds"][1];
        assert_eq!(created["tag"], "test");
        assert_eq!(created["listen"], "0.0.0.0");
        assert_eq!(created["port"], 443);
        assert_eq!(created["protocol"], "vless");
        assert_eq!(created["streamSettings"]["security"], "reality");
        assert!(remove(&mut root, "test", std::slice::from_ref(&allowed))?);
        edit.listen = "127.0.0.1".into();
        edit.patch(&mut root, &allowed, 19085, Path::new(""))?;
        assert_eq!(root["inbounds"][1]["listen"], "127.0.0.1");
        edit.listen.clear();
        edit.patch(&mut root, &allowed, 19085, Path::new(""))?;
        assert_eq!(root["inbounds"][1]["listen"], "127.0.0.1");
        // Locked pre-auth listener cannot be recreated from scratch.
        assert!(remove(&mut root, "test", std::slice::from_ref(&allowed))?);
        allowed.listen = "127.0.0.1:8181".into();
        assert!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn merge() {
        let (mut root, edit, mut allowed) = fixture();
        assert_eq!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))
                .unwrap()
                .0
                .flow,
            ""
        );
        let first = root.clone();
        edit.patch(&mut root, &allowed, 19085, Path::new(""))
            .unwrap();
        assert_eq!(root, first);
        assert_eq!(root["inbounds"][0]["port"], 8100);
        let target = &root["inbounds"][1];
        assert_eq!(target["port"], 8443);
        assert_eq!(target["listen"], "127.0.0.1");
        let stream = &target["streamSettings"];
        assert_eq!(stream["security"], "tls");
        assert_eq!(stream["sockopt"]["mark"], 123);
        assert_eq!(stream["xhttpSettings"]["path"], "/demo");
        assert!(
            edit.patch(&mut root.clone(), &allowed, 8443, Path::new(""))
                .is_err()
        );
        for pointer in [
            "/inbounds/1/settings/clients",
            "/inbounds/1/streamSettings/tlsSettings/certificates",
            "/inbounds/1/tag",
            "/inbounds/1/protocol",
        ] {
            let mut bad = root.clone();
            *bad.pointer_mut(pointer).unwrap() = Value::Null;
            assert!(
                edit.patch(&mut bad, &allowed, 19085, Path::new(""))
                    .is_err()
            );
        }
        root["inbounds"][0]["tag"] = json!("test");
        assert!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))
                .is_err()
        );
        allowed.listen = "127.0.0.1:8181".into();
        assert!(
            edit.patch(&mut first.clone(), &allowed, 19085, Path::new(""))
                .is_err()
        );
    }
    #[test]
    fn reality() {
        let (mut root, _, allowed) = fixture();
        let secret = [3u8; 32];
        let mut edit = Edit {
            tag: "test".into(),
            host: "::1".into(),
            port: 443,
            transport: "tcp".into(),
            sni: "demo.invalid".into(),
            short_id: "01AF".into(),
            private_key: URL_SAFE_NO_PAD.encode(secret),
            public_key: URL_SAFE_NO_PAD.encode(x25519_dalek::x25519(
                secret,
                x25519_dalek::X25519_BASEPOINT_BYTES,
            )),
            client_flow: "xtls-rprx-vision".into(),
            ..Default::default()
        };
        assert_eq!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))
                .unwrap()
                .0
                .flow,
            "xtls-rprx-vision"
        );
        edit.private_key.clear();
        edit.patch(&mut root, &allowed, 19085, Path::new(""))
            .unwrap();
        assert_eq!(
            root["inbounds"][1]["streamSettings"]["realitySettings"]["target"],
            "demo.invalid:443"
        );
        edit.public_key = URL_SAFE_NO_PAD.encode([0; 32]);
        assert!(
            edit.patch(&mut root, &allowed, 19085, Path::new(""))
                .is_err()
        );
        for id in ["0", "zz", "012345678901234567"] {
            edit.short_id = id.into();
            assert!(edit.validate().is_err())
        }
        let (_, mut x, _) = fixture();
        for path in ["/bad path", "/a#b", "no", "/\n", "/\0"] {
            x.x_path = path.into();
            assert!(x.validate().is_err())
        }
        assert!(!hostname("-bad"));
        assert!(!hostname(&"a".repeat(254)));
    }
}
