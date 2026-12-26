use crate::ledger::Inbound;
use anyhow::{Context, Result, ensure};
use base64::{
    Engine, alphabet,
    engine::general_purpose::{GeneralPurpose, NO_PAD, URL_SAFE_NO_PAD},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::IpAddr;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Edit {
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
pub fn remove(root: &mut Value, tag: &str, allowed: &[Inbound]) -> Result<bool> {
    ensure!(!tag.trim().is_empty() && tag != "api" && root["api"]["tag"] != tag);
    let list = root
        .get_mut("inbounds")
        .and_then(Value::as_array_mut)
        .context("missing inbounds")?;
    let mut matches = list.iter().enumerate().filter(|(_, i)| i["tag"] == tag);
    let Some((index, target)) = matches.next() else {
        return Ok(false);
    };
    ensure!(allowed.iter().any(|i| i.tag == tag), "unapproved inbound");
    ensure!(matches.next().is_none() && target["protocol"] == "vless");
    if let Some(clients) = target["settings"].get("clients") {
        ensure!(clients.as_array().is_some_and(Vec::is_empty));
    }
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
fn key(raw: &str) -> Result<[u8; 32]> {
    // Match Go RawURLEncoding on input. The derived public key must still match exactly.
    const RAW: GeneralPurpose = GeneralPurpose::new(
        &alphabet::URL_SAFE,
        NO_PAD.with_decode_allow_trailing_bits(true),
    );
    let bytes = RAW.decode(raw.replace(['\r', '\n'], ""))?;
    bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid key length"))
}
impl Edit {
    fn validate(&self) -> Result<()> {
        ensure!(hostname(&self.host) || self.host.parse::<IpAddr>().is_ok());
        ensure!((1..=65535).contains(&self.port) && (0..=65535).contains(&self.server_port));
        ensure!(self.listen.is_empty() || self.listen.parse::<IpAddr>().is_ok());
        ensure!(self.sni.is_empty() || hostname(&self.sni));
        match self.transport.as_str() {
            "" | "tcp" => {
                ensure!(self.x_path.is_empty() && self.x_host.is_empty() && self.x_mode.is_empty());
                ensure!(
                    matches!(self.client_flow.as_str(), "" | "none")
                        || self.client_flow == "xtls-rprx-vision" && !self.sni.is_empty()
                );
            }
            "xhttp" => {
                ensure!(
                    self.client_flow == "none"
                        && self.x_path.starts_with('/')
                        && self.x_path.len() <= 2048
                        && !self.x_path.contains(['\r', '\n', '\0', ' ', '#'])
                );
                ensure!(self.x_host.is_empty() || hostname(&self.x_host));
                ensure!(matches!(
                    self.x_mode.as_str(),
                    "auto" | "packet-up" | "stream-up" | "stream-one"
                ));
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
        let public = x25519_dalek::x25519(key(private)?, x25519_dalek::X25519_BASEPOINT_BYTES);
        ensure!(URL_SAFE_NO_PAD.encode(public) == self.public_key);
        Ok(())
    }
    pub fn patch(&self, root: &mut Value, allowed: &Inbound, api: u16) -> Result<String> {
        self.validate()?;
        ensure!(self.tag == allowed.tag);
        let flow = match self.client_flow.as_str() {
            "" => &allowed.flow,
            "none" => "",
            v => v,
        };
        ensure!(flow.is_empty() || self.transport == "tcp" && !self.sni.is_empty());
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
                "listen": "127.0.0.1",
                "port": 0,
                "protocol": "vless",
                "settings": {"clients": [], "decryption": "none"},
                "sniffing": {"enabled": true, "destOverride": ["http", "tls", "quic"], "routeOnly": true}
            }));
            list.last_mut().unwrap()
        };
        ensure!(target["protocol"] == "vless");
        if let Some(clients) = target["settings"].get("clients") {
            ensure!(clients.as_array().is_some_and(Vec::is_empty));
        }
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
        stream.insert("network".into(), json!(self.transport));
        stream.remove("splithttpSettings");
        if self.transport == "xhttp" {
            let x = object(stream.entry("xhttpSettings").or_insert(Value::Null));
            x["path"] = json!(self.x_path);
            x["host"] = json!(self.x_host);
            x["mode"] = json!(self.x_mode);
        } else {
            stream.remove("xhttpSettings");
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
                let tls = stream.get_mut("tlsSettings").context("missing TLS")?;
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
        Ok(flow.to_owned())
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
    fn recreate_approved_after_remove() -> Result<()> {
        let (mut root, _, mut allowed) = fixture();
        assert!(remove(&mut root, "test", std::slice::from_ref(&allowed))?);
        let secret = [7u8; 32];
        let edit = Edit {
            tag: "test".into(),
            host: "demo.invalid".into(),
            port: 443,
            listen: "0.0.0.0".into(),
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
        assert_eq!(edit.patch(&mut root, &allowed, 19085)?, "xtls-rprx-vision");
        let created = &root["inbounds"][1];
        assert_eq!(created["tag"], "test");
        assert_eq!(created["listen"], "0.0.0.0");
        assert_eq!(created["port"], 443);
        assert_eq!(created["protocol"], "vless");
        assert_eq!(created["streamSettings"]["security"], "reality");
        // Locked pre-auth listener cannot be recreated from scratch.
        assert!(remove(&mut root, "test", std::slice::from_ref(&allowed))?);
        allowed.listen = "127.0.0.1:8181".into();
        assert!(edit.patch(&mut root, &allowed, 19085).is_err());
        Ok(())
    }
    #[test]
    fn merge() {
        let (mut root, edit, mut allowed) = fixture();
        assert_eq!(edit.patch(&mut root, &allowed, 19085).unwrap(), "");
        let first = root.clone();
        edit.patch(&mut root, &allowed, 19085).unwrap();
        assert_eq!(root, first);
        assert_eq!(root["inbounds"][0]["port"], 8100);
        let target = &root["inbounds"][1];
        assert_eq!(target["port"], 8443);
        assert_eq!(target["listen"], "127.0.0.1");
        let stream = &target["streamSettings"];
        assert_eq!(stream["security"], "tls");
        assert_eq!(stream["sockopt"]["mark"], 123);
        assert_eq!(stream["xhttpSettings"]["path"], "/demo");
        assert!(edit.patch(&mut root.clone(), &allowed, 8443).is_err());
        for pointer in [
            "/inbounds/1/settings/clients",
            "/inbounds/1/streamSettings/tlsSettings/certificates",
            "/inbounds/1/tag",
            "/inbounds/1/protocol",
        ] {
            let mut bad = root.clone();
            *bad.pointer_mut(pointer).unwrap() = Value::Null;
            assert!(edit.patch(&mut bad, &allowed, 19085).is_err());
        }
        root["inbounds"][0]["tag"] = json!("test");
        assert!(edit.patch(&mut root, &allowed, 19085).is_err());
        allowed.listen = "127.0.0.1:8181".into();
        assert!(edit.patch(&mut first.clone(), &allowed, 19085).is_err());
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
            edit.patch(&mut root, &allowed, 19085).unwrap(),
            "xtls-rprx-vision"
        );
        edit.private_key.clear();
        edit.patch(&mut root, &allowed, 19085).unwrap();
        assert_eq!(
            root["inbounds"][1]["streamSettings"]["realitySettings"]["target"],
            "demo.invalid:443"
        );
        edit.public_key = URL_SAFE_NO_PAD.encode([0; 32]);
        assert!(edit.patch(&mut root, &allowed, 19085).is_err());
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
